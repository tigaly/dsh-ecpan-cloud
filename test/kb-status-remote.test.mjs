import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';

import { installEcpanCloud } from '../src/index.mjs';
import { ECPAN_CLOUD_REMOTE_METHODS, createKbStatusReader } from '../src/remote.mjs';
import { createKbProjection, installKbCommand } from '../src/kb/state.mjs';
import { createSpaceTitleCache } from '../src/kb/space-titles.mjs';
import { TYPERT_REMOTE } from '../src/client/remote-contribution.mjs';
import { createFakeClient, removeDir, tempDir } from './helpers.mjs';

/**
 * `kbStatus` is the read face of the `/kb` switch, so these cases are built the
 * way the running Host builds the switch: a **real** projection fold over
 * `command/run` … `command/done` and the real durability witness from
 * `installKbCommand`. Only the Session, the Agent and the Grant facade are
 * doubles.
 *
 * The alternative — a fake `stateOf` that returns `{ enabled: true }` by fiat —
 * would pass even if `kbStatus` stopped consulting the projection at all, and it
 * could never produce `durability: 'confirmed'`, which is a *witness* recorded by
 * a successful `flush()`, not a field a caller may set.
 */

const SESSION_ID = 'session-kb-status';

/** One Session log, its projection unit, and the Agent that owns them. */
function createSwitch() {
  const projection = createKbProjection();
  const header = Object.freeze({ id: SESSION_ID, version: 1, createdAt: 0, isSeeded: false });
  let state = projection.init(header, 0);
  let seq = 0;
  let commands = 0;
  const listeners = new Set();
  const session = Object.freeze({ id: SESSION_ID, header, inheritedEventCount: 0 });
  const projectionHandle = {
    stateOf(target) {
      if (target !== session) throw new Error('the projection handle was asked about another Session');
      return state;
    },
  };
  const ctx = {
    commands: { register: () => () => undefined },
    on(name, listener) {
      if (name !== 'session/event') return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  /** Commit one event: fold it into the cell first, then notify listeners. */
  function commit(type, data) {
    const event = Object.freeze({ type, seq: seq++, time: 0, data: Object.freeze({ ...data }) });
    state = projection.apply(state, event);
    for (const listener of [...listeners]) listener(session, event);
    return event;
  }

  /** `command/run` only: the run whose settle never lands. */
  function start(rawInput) {
    commands += 1;
    commit('command/run', { commandId: `cmd-${commands}`, name: 'kb', args: rawInput });
    return `cmd-${commands}`;
  }

  /** `command/run` + a successful `command/done`, exactly as `/kb on` writes them. */
  function toggle(rawInput) {
    const commandId = start(rawInput);
    commit('command/done', { commandId, kind: 'success' });
  }

  return {
    agent: Object.freeze({ id: SESSION_ID, session }),
    projectionHandle,
    session,
    ctx,
    start,
    toggle,
    /** Register the `/kb` handler *and* the flush witness the durability field reports. */
    durability: () => installKbCommand({ ctx, projectionHandle, flush: async () => true }),
  };
}

/** Let the witness' async `flush()` land before the next read. */
function settle() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/**
 * Two enabled knowledge Grants authorizing two distinct roots, one root repeated
 * across Grants, one disabled Grant and one Grant without `knowledge.read`.
 * `roots` must therefore be 2, not 5.
 */
const GRANTS = {
  list: () => [
    {
      enabled: true,
      scopes: ['knowledge.read', 'drive.read'],
      resources: [
        { kind: 'group-space', groupId: '101', dirId: '202' },
        { kind: 'drive-root', parentId: '-2', recursive: true },
      ],
    },
    {
      enabled: true,
      scopes: ['knowledge.read'],
      resources: [{ kind: 'drive-root', parentId: '-2', recursive: true }],
    },
    {
      enabled: false,
      scopes: ['knowledge.read'],
      resources: [{ kind: 'group-space', groupId: '303', dirId: '404' }],
    },
    {
      enabled: true,
      scopes: ['drive.read'],
      resources: [{ kind: 'drive-root', parentId: '-9', recursive: false }],
    },
  ],
};

function readerFor(projectionHandle, { grants = GRANTS, agentResolver } = {}) {
  return createKbStatusReader({ projectionHandle, grants, agentResolver });
}

/**
 * The wire contract of the endpoint, asserted once instead of assumed.
 *
 * A Host parameter literally named `agent` is a Typert *lookup* parameter: the
 * Gateway derives the descriptor from the method signature, matches it against
 * the kernel's `agent` lookup (wire `agentId`), and the Client declaration must
 * name the same wire field or every browser call is rejected as an unexpected
 * argument.
 */
function assertWireContract() {
  assert.ok(ECPAN_CLOUD_REMOTE_METHODS.includes('kbStatus'), 'Host Remote marker list must carry kbStatus');
  const descriptor = [...TYPERT_REMOTE.descriptors].find((entry) => entry.method === 'kbStatus');
  assert.ok(descriptor, 'the Client Remote contribution must declare kbStatus');
  assert.equal(descriptor.namespace, 'ecpanCloud');
  assert.equal(descriptor.invocation.kind, 'direct');
  assert.deepEqual(
    descriptor.parameters.map(({ name, wire, source, lookup }) => ({ name, wire, source, lookup })),
    [{ name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent' }],
  );
  const parse = descriptor.result.create();
  const scope = {
    selectedRoots: ['group-disk-750780'],
    authorizedRoots: [{ rootId: 'group-disk-750780', title: '数智能力开发组' }],
    unavailableRoots: [],
  };
  assert.deepEqual(
    parse.parse({ enabled: true, durability: 'confirmed', pending: false, roots: 2, ...scope }),
    { enabled: true, durability: 'confirmed', pending: false, roots: 2, ...scope },
  );
  assert.equal(parse.parse({
    enabled: false,
    durability: 'unconfirmed',
    pending: false,
    roots: 0,
    selectedRoots: [],
    authorizedRoots: [],
    unready: true,
  }).unready, true, 'the degraded reading must survive the Client codec');
  assert.throws(() => parse.parse({ enabled: true, durability: 'maybe', pending: false, roots: 0 }),
    'durability is a two-value witness, not free text');
  // The scope is part of the wire contract, not decoration: a Host answer without it
  // would leave the picker unable to tell "all roots" from "the field was dropped".
  assert.throws(() => parse.parse({ enabled: true, durability: 'confirmed', pending: false, roots: 0 }),
    'selectedRoots/authorizedRoots are required fields of kbStatus');
}

test('开启态：投影 stateOf 返回 { enabled: true } 时 kbStatus 返回 enabled:true 且 durability:confirmed', async (t) => {
  assertWireContract();

  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();

  assert.deepEqual(readerFor(toggled.projectionHandle)(toggled.agent), {
    enabled: true,
    durability: 'confirmed',
    pending: false,
    roots: 2,
    selectedRoots: [],
    authorizedRoots: [
      { rootId: 'drive--2-recursive', title: '个人云盘（递归）' },
      { rootId: 'group-101-202', title: '群文件 101' },
    ],
    unavailableRoots: [],
  });
  assert.equal(toggled.session.id, SESSION_ID, 'the Agent still names its own Session');

  // The same reading through the published Host service: `options.kb.projectionHandle`
  // must reach the Remote factory and the method must exist on the service, otherwise
  // the pill can never leave `unknown`.
  const dir = await tempDir('kb-status-remote-');
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await removeDir(dir); });
  ctx.provide('ecpanClient', createFakeClient({ bots: [] }));
  const installed = await installEcpanCloud(ctx, {
    config: { dataDir: dir, watchConnection: false },
    kb: { projectionHandle: toggled.projectionHandle },
  });
  assert.equal(installed.remoteMounted, true);
  assert.equal(typeof ctx.ecpanCloud.kbStatus, 'function');
  // `roots` here comes from the real (empty) Grant store, not the fake facade.
  //
  // `extractDeps` 是这一轮新增的读取面字段（缺 openpyxl 等解析依赖时，xlsx/docx 永远
  // 不会进索引，面板必须能显示"解析能力缺失"）。这里按**契约**断言：其余字段与本条
  // 用例原本钉住的完全一致，新字段单独校验形状——它的 `ok` 取决于本机装没装那些包，
  // 把它写进 deepEqual 会让这条用例变成"机器相关"的。
  const published = await ctx.ecpanCloud.kbStatus(toggled.agent);
  const { extractDeps, ...reading } = published;
  assert.deepEqual(reading, {
    enabled: true,
    durability: 'confirmed',
    pending: false,
    roots: 0,
    selectedRoots: [],
    authorizedRoots: [],
    unavailableRoots: [],
  });
  assert.ok(extractDeps, 'kbStatus 必须带上解析依赖读数（extractDeps）');
  assert.equal(extractDeps.ok === true || extractDeps.ok === false || extractDeps.ok === null, true,
    'extractDeps.ok 只能是 true/false/null（null = 还没测完，不能冒充"齐全"）');
  assert.ok(Array.isArray(extractDeps.missing), 'extractDeps.missing 必须是数组');
  assert.equal(typeof extractDeps.installHint, 'string', 'extractDeps.installHint 必须是可粘贴的命令或空串');
});

test('关闭态：{ enabled: false } 时 kbStatus 返回 enabled:false', async () => {
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();
  toggled.toggle(' off');
  await settle();

  const status = readerFor(toggled.projectionHandle)(toggled.agent);
  assert.equal(status.enabled, false);
  assert.equal(status.durability, 'confirmed', '/kb off 的 done 已落盘');
  assert.equal(status.pending, false);
  assert.equal(status.roots, 2);
  assert.equal(status.unready, undefined, 'a readable switch is never reported as unready');

  // A Grant facade that throws degrades `roots` to 0 — it must not fail the read.
  const degraded = readerFor(toggled.projectionHandle, {
    grants: { list() { throw new Error('grant store is offline'); } },
  })(toggled.agent);
  assert.equal(degraded.enabled, false);
  assert.equal(degraded.roots, 0);
  assert.equal(degraded.unready, undefined);
});

test('pending:true（有 run 无 done）时 durability:unconfirmed 且 pending:true', async () => {
  const toggled = createSwitch();
  await toggled.durability();
  toggled.start(' on');

  const status = readerFor(toggled.projectionHandle)(toggled.agent);
  assert.equal(status.pending, true);
  assert.equal(status.durability, 'unconfirmed', '没有 done 就没有可确认的 settledSeq');
  assert.equal(status.enabled, false, '未落地的切换不得显示为已开启');
});

test('未就绪降级：projectionHandle 为 undefined 时返回 unready:true 且不抛', async () => {
  const agent = { id: 'agent-1', session: { id: SESSION_ID } };
  const reader = readerFor(undefined);

  assert.doesNotThrow(() => reader(agent));
  assert.deepEqual(reader(agent), {
    enabled: false,
    durability: 'unconfirmed',
    pending: false,
    roots: 0,
    selectedRoots: [],
    authorizedRoots: [],
    unavailableRoots: [],
    unready: true,
  });

  // A lazy getter that has not seen the registration yet is the same answer.
  const lazy = readerFor(() => { throw new Error('the projection is not registered yet'); });
  assert.equal(lazy(agent).unready, true);
  assert.equal(lazy({}).unready, true, 'an Agent without a Session is unready, not an error');

  // A handle whose state this unit cannot read is also unready.
  const unreadable = readerFor({ stateOf: () => ({ nope: true }) });
  assert.doesNotThrow(() => unreadable(agent));
  assert.equal(unreadable(agent).unready, true);
});

/* -------------------------------------------------------------------------- */
/* the scope half of the reading (`/kb spaces …`)                              */
/* -------------------------------------------------------------------------- */

test('selectedRoots 来自同一条日志折叠：/kb spaces 后可见，/kb spaces all 后回到空', async () => {
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  toggled.toggle(' spaces group-101-202');
  await settle();

  const narrowed = readerFor(toggled.projectionHandle)(toggled.agent);
  assert.deepEqual(narrowed.selectedRoots, ['group-101-202']);
  assert.deepEqual(narrowed.unavailableRoots, [], 'the selected root is still granted');
  assert.equal(narrowed.enabled, true, '限定范围不移动开关');

  toggled.toggle(' spaces all');
  await settle();
  assert.deepEqual(readerFor(toggled.projectionHandle)(toggled.agent).selectedRoots, [],
    '空数组是"未限定"，不是"选了零个"');
});

test('选中但已撤销的根如实出现在 unavailableRoots，而不是被悄悄丢掉', async () => {
  // "Selected, then revoked": the Grant list is mutable so the same Session is read on
  // both sides of the revocation. A snapshot of "selected but never granted" would
  // test the arithmetic and miss the lifecycle this field exists for.
  let listed = [
    {
      enabled: true,
      scopes: ['knowledge.read'],
      resources: [{ kind: 'group-space', groupId: '101', dirId: '202' }],
    },
    {
      enabled: true,
      scopes: ['knowledge.read'],
      resources: [{ kind: 'group-disk', groupId: '404404', diskType: 2 }],
    },
  ];
  const grants = { list: () => listed };
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  toggled.toggle(' spaces group-101-202,group-disk-404404');
  await settle();

  const before = createKbStatusReader({ projectionHandle: toggled.projectionHandle, grants })(toggled.agent);
  assert.deepEqual(before.unavailableRoots, [], 'both selected roots are still granted');

  // The user revokes the cloud-disk source only: its own Grant is disabled, the
  // unrelated group-space Grant stays live.
  listed = [listed[0], { ...listed[1], enabled: false }];
  const status = createKbStatusReader({ projectionHandle: toggled.projectionHandle, grants })(toggled.agent);
  assert.deepEqual(status.selectedRoots, ['group-101-202', 'group-disk-404404'],
    'the user\'s choice is reported verbatim');
  assert.deepEqual(status.unavailableRoots, ['group-disk-404404'],
    'a revoked space is named as unavailable, never silently dropped');
  assert.deepEqual(status.authorizedRoots.map((root) => root.rootId), ['group-101-202']);
  // The set is the user's selection MINUS the live Grants. An id that is neither
  // selected nor authorized must never appear here — this field explains "why no
  // results", it is not a second way to enumerate spaces the caller cannot see.
  assert.equal(status.unavailableRoots.includes('group-101-202'), false, '授权中的根不进 unavailableRoots');
  assert.equal(status.unavailableRoots.includes('group-disk-999999'), false, '未授权且未选过的 id 绝不出现');
  assert.equal(status.unavailableRoots.every((rootId) => status.selectedRoots.includes(rootId)), true,
    'unavailableRoots 只能来自 selectedRoots，不得泄漏任何未授权空间 id');
});

test('authorizedRoots 的 title 使用空间名缓存，缺名时回退为可读标签', async () => {
  const grants = {
    list: () => [
      {
        enabled: true,
        scopes: ['knowledge.read'],
        resources: [
          { kind: 'group-disk', groupId: '750780', diskType: 2 },
          { kind: 'group-disk', groupId: '517025', diskType: 2 },
        ],
      },
    ],
  };
  const titles = { titleOf: (spaceId) => (String(spaceId) === '750780' ? '数智能力开发组' : undefined) };
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();

  const status = createKbStatusReader({
    projectionHandle: toggled.projectionHandle,
    grants,
    spaceTitles: titles,
  })(toggled.agent);

  assert.deepEqual(status.authorizedRoots, [
    { rootId: 'group-disk-517025', title: '云盘群组空间 517025' },
    { rootId: 'group-disk-750780', title: '数智能力开发组' },
  ].sort((left, right) => left.title.localeCompare(right.title, 'zh-Hans-CN')));
  assert.equal(status.authorizedRoots.every((root) => typeof root.title === 'string' && root.title !== ''), true,
    'every root must carry a non-empty title: a blank label reads as a broken picker');
});

test('取名缓存抛错时 kbStatus 仍然成功，title 退化成 <id> 标签', async () => {
  const grants = {
    list: () => [
      { enabled: true, scopes: ['knowledge.read'], resources: [{ kind: 'group-disk', groupId: '750780', diskType: 2 }] },
    ],
  };
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();

  // A cache whose read throws is the worst case the picker can meet: the provider is
  // broken *and* the caller asks for a name. The status read must survive it.
  const broken = { titleOf() { throw new Error('space list unavailable'); } };
  let status;
  assert.doesNotThrow(() => {
    status = createKbStatusReader({
      projectionHandle: toggled.projectionHandle,
      grants,
      spaceTitles: broken,
    })(toggled.agent);
  });
  assert.equal(status.enabled, true, '取名失败不得让 kbStatus 失败，更不得把开关读成关闭');
  assert.deepEqual(status.authorizedRoots, [{ rootId: 'group-disk-750780', title: '云盘群组空间 750780' }]);
});

test('provider 取名失败：kbStatus 经 Remote 仍成功返回，只是 title 退化', async (t) => {
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();

  // A real cache whose provider call fails: `ensure()` must swallow it, and the read
  // that follows must still be a successful status with a fallback title.
  const failingTitles = createSpaceTitleCache({
    listSpaces: async () => {
      throw Object.assign(new Error('space list is offline'), { code: 'ecpan-cloud-unavailable' });
    },
  });

  const dir = await tempDir('kb-status-titles-fail-');
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await removeDir(dir); });
  ctx.provide('ecpanClient', createFakeClient({ bots: [] }));
  const installed = await installEcpanCloud(ctx, {
    config: { dataDir: dir, watchConnection: false },
    kb: { projectionHandle: toggled.projectionHandle, spaceTitles: failingTitles },
  });
  assert.equal(installed.remoteMounted, true);

  const status = await ctx.ecpanCloud.kbStatus(toggled.agent);
  assert.equal(status.enabled, true, 'provider 取名失败不得让 kbStatus 抛错或读成关闭');
  assert.deepEqual(status.authorizedRoots, [], 'this Host has no Grant, so no root to title');
  assert.equal(failingTitles.snapshot().lastError, 'ecpan-cloud-unavailable');
});

test('真实取名缓存接上读取路径后，title 必须是空间真名（而不是 <id> 兜底）', async () => {
  // 这条是本轮事故的回归钉：读取路径只用 `titleOf`（同步、只能读已预热的表），而
  // 生产里**没有任何地方调用 ensure()**——于是整个缓存模块在真实路径上是死代码，
  // 每个根都退化成 `云盘群组空间 <id>`，而单测全绿（它们注入的是假的同步 titleOf）。
  const grants = {
    list: () => [
      { enabled: true, scopes: ['knowledge.read'], resources: [{ kind: 'group-disk', groupId: '750780', diskType: 2 }] },
    ],
  };
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();

  let listCalls = 0;
  const titles = createSpaceTitleCache({
    listSpaces: async () => {
      listCalls += 1;
      return [{ spaceId: '750780', name: '数智能力开发组管理总控表' }];
    },
  });
  const read = createKbStatusReader({
    projectionHandle: toggled.projectionHandle,
    grants,
    spaceTitles: titles,
  });

  // 冷读：不得抛错，退化成 <id> 标签，并且**读取本身**必须已经发起了一次刷新——
  // 生产里没有别的调用者，所以这条断言就是"预热接上了读取路径"的证明。
  const cold = read(toggled.agent);
  assert.equal(cold.authorizedRoots[0].title, '云盘群组空间 750780');
  await settle();
  assert.equal(listCalls, 1, 'the read itself must start the warm-up (nothing else does)');
  await titles.ensure();

  const warm = read(toggled.agent);
  assert.equal(warm.authorizedRoots[0].title, '数智能力开发组管理总控表',
    '预热后必须给出真名——否则说明读取路径根本没接上缓存');
  assert.equal(listCalls, 1, 'single-flight：预热后不得重复拉空间列表');
});
