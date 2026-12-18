import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { KB_TOGGLE_SLOT, apply, registerKbSurfaces } from '../../src/client/index.mjs';
import {
  KB_COMMAND_OFF,
  KB_COMMAND_ON,
  KB_TOGGLE_ID,
  KB_TOGGLE_ORDER,
  kbToggleCommand,
  createKbToggle,
} from '../../src/client/kb-toggle.mjs';
import { KB_CARD_TOOL_NAMES, createKbCardViews } from '../../src/client/kb-card.mjs';

/**
 * A Remote facade that records every property it is asked for.
 *
 * The point is not the call log but the *absence* of everything else: the pill may
 * read `commands` and call `execute`, and any write, define, delete or extra read
 * is a contract violation that throws here instead of corrupting a projection.
 */
function guardedRemote(extra = {}) {
  const calls = [];
  const touched = [];
  const target = {
    commands: {
      execute(agent, command) {
        touched.push('execute');
        calls.push({ agent, command });
        return Promise.resolve({ ok: true });
      },
    },
    // Extra members a caller needs (the pill case adds `$mount` and the mounted
    // namespace). Spread last so a case can replace a member it wants to control.
    ...extra,
  };
  const remote = new Proxy(target, {
    get(object, key, receiver) {
      touched.push(key);
      return Reflect.get(object, key, receiver);
    },
    set(_object, key) {
      throw new Error(`the pill must not write remote.${String(key)}`);
    },
    defineProperty(_object, key) {
      throw new Error(`the pill must not define remote.${String(key)}`);
    },
    deleteProperty(_object, key) {
      throw new Error(`the pill must not delete remote.${String(key)}`);
    },
  });
  return { remote, calls, touched };
}

/** A comparable projection of a descriptor (functions compare by type, not by identity). */
function shapeOf(descriptor) {
  return { ...descriptor, onClick: typeof descriptor.onClick };
}

function searchMeta(overrides = {}) {
  return {
    hits: [
      {
        title: '季度经营分析', path: '/知识库/经营/季度报告.docx', url: 'https://ecpan.example.test/f/1',
        score: 0.82, evidenceState: 'fresh', citationId: 'c1', documentId: 'd1',
      },
    ],
    coverage: { complete: true, scannedCount: 128 },
    ...overrides,
  };
}

test('知识库药丸三态：开 / 关 / 未知，未知必须禁用并标 data-kb-status', () => {
  const { remote } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh' });
  assert.equal(toggle.id, KB_TOGGLE_ID);
  assert.equal(toggle.order, KB_TOGGLE_ORDER);

  const on = toggle.render({ enabled: true, durability: 'confirmed' });
  assert.equal(on.text, '知识库 开');
  assert.equal(on.ariaPressed, true);
  assert.equal(on.status, 'on');
  assert.equal(on.disabled, false, '一个已知为开的药丸必须可点');
  assert.equal(on.attrs['data-kb-status'], 'on');

  const off = toggle.render({ enabled: false, durability: 'confirmed' });
  assert.equal(off.text, '知识库 关');
  assert.equal(off.ariaPressed, false);
  assert.equal(off.status, 'off');
  assert.equal(off.disabled, false);
  assert.equal(off.attrs['data-kb-status'], 'off');

  // `undefined` (never fetched) and the explicit sentinel both read as unknown:
  // refusing to invent a switch position is the whole point of this state.
  for (const enabled of ['unknown', undefined]) {
    const unknown = toggle.render({ enabled, durability: 'confirmed' });
    assert.equal(unknown.text, '知识库 ?');
    assert.equal(unknown.disabled, true, '未知状态必须禁用，不能假装可切换');
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.ariaPressed, 'mixed');
    assert.equal(unknown.attrs['data-kb-status'], 'unknown');
    assert.match(unknown.title, /未取到状态/u);
  }
});

test('unready 降级读数不得渲染成“关”：unknown + disabled，且两种 unknown 的 title 可区分', () => {
  const { remote } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh' });

  // The exact Host degraded row (`src/remote.mjs`): `enabled: false` is a
  // placeholder, not an observed switch position. Reporting "关" here is the bug.
  const unready = toggle.render({
    enabled: false, durability: 'unconfirmed', pending: false, roots: 0, unready: true,
  });
  assert.equal(unready.status, 'unknown');
  assert.equal(unready.text, '知识库 ?');
  assert.ok(!unready.text.includes('关'), `未就绪读数不得出现“关”：${unready.text}`);
  assert.notEqual(unready.ariaPressed, false, '未就绪读数不得把自己当成明确的关');
  assert.equal(unready.ariaPressed, 'mixed');
  assert.equal(unready.disabled, true, '未就绪读数必须禁用');
  assert.equal(unready.attrs['data-kb-status'], 'unknown');
  assert.equal(unready.attrs['data-kb-unready'], 'true');
  // Both unknowns share "知识库 ?", so the title is the only place telling them
  // apart: "not ready yet" (Host has no projection handle) vs "not fetched".
  assert.match(unready.title, /未就绪/u);
  assert.doesNotMatch(unready.title, /未取到状态/u);
  // The degraded row's `durability: 'unconfirmed'` is a placeholder as well; it
  // must not turn into "已生效，持久化未确认" prose about a state nobody read.
  assert.doesNotMatch(unready.title, /已生效/u);

  const notFetched = toggle.render({ enabled: 'unknown', durability: 'confirmed' });
  assert.match(notFetched.title, /未取到状态/u);
  assert.doesNotMatch(notFetched.title, /未就绪/u);
  assert.equal(notFetched.attrs['data-kb-unready'], 'false');

  // The flag is authoritative, never overridden by a stray `enabled: true`.
  assert.equal(toggle.render({ enabled: true, unready: true }).status, 'unknown');
  // And a healthy row (no `unready` key at all) still reads normally.
  assert.equal(toggle.render({ enabled: false, durability: 'confirmed' }).status, 'off');
});

test('点击药丸只发 /kb 命令，不产生任何本地状态写入', () => {
  const { remote, calls, touched } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh', agent: { id: 'agent-1' } });
  // Frozen so an in-place mutation of the input cannot go unnoticed.
  const state = Object.freeze({ enabled: true, durability: 'confirmed' });
  const before = { ...state };
  const rendered = toggle.render(state);

  rendered.onClick();
  assert.deepEqual(calls, [{ agent: { id: 'agent-1' }, command: KB_COMMAND_OFF }],
    'enabled=true 时点击必须执行 /kb off');

  // A second click after the switch moved: the descriptor is re-rendered, so the
  // command is the inverse of the *new* reading. The old descriptor is not reused.
  toggle.render({ enabled: false, durability: 'confirmed' }).onClick();
  assert.deepEqual(calls.map((call) => call.command), [KB_COMMAND_OFF, KB_COMMAND_ON]);

  // The remote was only read for `commands` and written through `execute`; no
  // other property was read, and nothing was set, defined or deleted.
  assert.deepEqual(touched, ['commands', 'execute', 'commands', 'execute']);
  // The input state is untouched, and re-rendering it yields the same description:
  // a click cannot move the pill, only the Session log can.
  assert.deepEqual({ ...state }, before);
  assert.deepEqual(shapeOf(toggle.render(state)), shapeOf(rendered));
  // The pill object itself exposes no mutable field to write into.
  assert.deepEqual(Object.keys(toggle).sort(), ['id', 'label', 'order', 'render']);
  // Unknown has no correct inverse, so its click dispatches nothing.
  assert.equal(kbToggleCommand('unknown'), null);
  toggle.render({ enabled: 'unknown' }).onClick();
  assert.equal(calls.length, 2, '未知状态的点击不得猜测发一条命令');
});

test('unready 时点击是 noop：remote.commands.execute 调用次数为 0', () => {
  const { remote, calls, touched } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh', agent: { id: 'agent-1' } });
  const rendered = toggle.render({
    enabled: false, durability: 'unconfirmed', pending: false, roots: 0, unready: true,
  });

  assert.equal(rendered.onClick(), undefined, '未就绪时点击必须没有返回值');
  assert.deepEqual(calls, [], '未就绪时点击不得发出 /kb on（enabled:false 是占位值，不是读到过“关”）');
  assert.equal(calls.filter((call) => call.command === KB_COMMAND_ON).length, 0);
  assert.deepEqual(touched, [], '未就绪时点击连 remote.commands 都不该碰');

  // Repeated clicks stay inert: nothing escalates into a guessed inverse.
  rendered.onClick();
  rendered.onClick();
  assert.equal(calls.length, 0);

  // The noop is about the unready reading, not a broken Remote: a healthy row on
  // the same facade still dispatches exactly one command.
  toggle.render({ enabled: false, durability: 'confirmed' }).onClick();
  assert.deepEqual(calls, [{ agent: { id: 'agent-1' }, command: KB_COMMAND_ON }]);
});

test('durability=unconfirmed 时 title 追加“持久化未确认”', () => {
  const { remote } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh' });
  const confirmed = toggle.render({ enabled: true, durability: 'confirmed' });
  const unconfirmed = toggle.render({ enabled: true, durability: 'unconfirmed' });
  assert.ok(!confirmed.title.includes('持久化未确认'));
  assert.match(unconfirmed.title, /持久化未确认/u);
  assert.match(unconfirmed.title, /已生效/u);
  assert.equal(unconfirmed.text, '知识库 开', '措辞变化只进 title，不改变开关文案');
  assert.equal(unconfirmed.attrs['data-kb-durability'], 'unconfirmed');
  // A missing durability field is the confirmed reading, not the warning one.
  assert.equal(toggle.render({ enabled: true }).attrs['data-kb-durability'], 'confirmed');
});

test('coverage 不是 true 时必须渲染“覆盖不完整（已扫描 N）”，不得隐藏', () => {
  const { views } = createKbCardViews();
  const search = views.find((view) => view.key === 'kb_search');

  const incomplete = search.render(searchMeta({ coverage: { complete: false, scannedCount: 12, failures: ['g1'] } }));
  assert.match(incomplete.coverageText, /覆盖不完整（已扫描 12）/u);
  assert.equal(incomplete.coverage.tone, 'warning');
  assert.ok(incomplete.lines.includes(incomplete.coverageText), '覆盖度必须在 lines 里，不能被省略');
  assert.match(incomplete.text, /覆盖不完整/u);
  assert.match(incomplete.text, /1 组根读取失败/u);

  // 'unknown' is the group-space reading and must render the same warning.
  const unknown = search.render(searchMeta({ coverage: { complete: 'unknown', scannedCount: 0 } }));
  assert.match(unknown.text, /覆盖不完整/u);
  assert.match(unknown.coverageText, /已扫描 0/u);
  assert.equal(unknown.coverage.complete, 'unknown');

  // Anything that is not literally `true` is unknown, including a missing block.
  const missing = search.render({ hits: [] });
  assert.match(missing.text, /覆盖不完整/u);
  assert.equal(missing.coverage.complete, 'unknown');

  // Only a proven complete scan may claim completeness.
  const complete = search.render(searchMeta());
  assert.match(complete.coverageText, /覆盖完整（已扫描 128）/u);
  assert.ok(!complete.text.includes('覆盖不完整'));
});

test('evidenceState=stale 的命中带 stale 标记，其余不带', () => {
  const { views } = createKbCardViews();
  const search = views.find((view) => view.key === 'kb_search');
  const card = search.render(searchMeta({
    hits: [
      { title: '旧版制度', path: '/知识库/制度.docx', url: 'https://ecpan.example.test/f/old', evidenceState: 'stale' },
      { title: '新版制度', path: '/知识库/制度-新.docx', url: 'https://ecpan.example.test/f/new', evidenceState: 'fresh' },
      { title: '无状态命中', path: '/知识库/其他.docx' },
    ],
  }));
  assert.equal(card.rows[0].stale, true, 'stale 命中必须在 UI 层可弱化');
  assert.match(card.rows[0].badge, /过期/u);
  assert.equal(card.rows[1].stale, false);
  assert.equal(card.rows[2].stale, false);
  assert.equal(card.rows[1].badge, undefined);
});

test('url 为空或不可信时不得渲染成可点击链接（无 href）', () => {
  const { views } = createKbCardViews();
  const search = views.find((view) => view.key === 'kb_search');
  const card = search.render(searchMeta({
    hits: [
      { title: '没有地址', path: '/知识库/a.docx', url: '' },
      { title: '字段缺失', path: '/知识库/b.docx' },
      { title: '空白地址', path: '/知识库/c.docx', url: '   ' },
      { title: '危险协议', path: '/知识库/d.docx', url: 'javascript:alert(1)' },
      { title: '正常地址', path: '/知识库/e.docx', url: 'https://ecpan.example.test/f/e' },
      { title: '宿主相对路径', path: '/知识库/f.docx', url: '/plugins/ecpan-kb/open/citation-1' },
    ],
  }));

  for (const row of card.rows.slice(0, 3)) {
    assert.equal(row.href, undefined, `空 url 不得产生 href：${row.label}`);
    assert.ok(!('href' in row), '空 url 的 row 连 href 键都不应有，避免 href="" 被当成链接');
    assert.ok(!row.hrefRejected, '空 url 不是被拒绝的链接，只是没有链接');
  }
  assert.equal(card.rows[3].href, undefined, 'javascript: 地址不得成为链接');
  assert.equal(card.rows[3].hrefRejected, true);
  assert.equal(card.rows[4].href, 'https://ecpan.example.test/f/e');
  assert.equal(card.rows[5].href, '/plugins/ecpan-kb/open/citation-1');

  // `kb_read` is keyed on the same wire name and renders the same contract.
  assert.deepEqual([...KB_CARD_TOOL_NAMES], ['kb_search', 'kb_read']);
  const read = views.find((view) => view.key === 'kb_read');
  const readCard = read.render({ document: { title: '季度经营分析', path: '/知识库/经营/季度报告.docx', url: '' }, coverage: { complete: true, scannedCount: 1 } });
  assert.equal(readCard.key, 'kb_read');
  assert.equal(readCard.rows.length, 1);
  assert.equal(readCard.rows[0].href, undefined);
  assert.match(readCard.text, /知识库读取结果/u);
});

/* -------------------------------------------------------------------------- */
/* 7. the pill's reading — the wiring bug these cases exist to keep fixed      */
/* -------------------------------------------------------------------------- */

/**
 * The reported bug, in one sentence: `apply()` registered the pill **without**
 * `readKbStatus`, so `KbPill`'s effect returned early, `observed` stayed
 * `undefined`, and `toggle.render(undefined)` produced the permanent
 * 「知识库 ?」+`disabled`. The cases below therefore drive the **real** wiring —
 * `apply()` → `registerKbSurfaces()` → the registered `KbPill` → the Remote's
 * `kbStatus(agent)` — instead of hand-feeding a row to `render()`, which is what
 * the cases above already cover and which cannot catch a missing prop.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The smallest faithful Client context for `apply()`.
 *
 * `slots.inject(name, factory)` runs the factory and returns its result (the
 * `register()` disposer), `slots.register()` keeps the component so a test can
 * mount it, and `get()` is the inject-free service lookup a real Cordis Context
 * mixes in (`reflect.get`) — the namespace is only reachable through it, exactly
 * as in production, because this Context declares `inject = ['remote']` and a
 * proxy read of an undeclared nested service throws.
 */
function clientContext(remote) {
  const cells = new Map();
  const warnings = [];
  const ctx = {
    cells,
    warnings,
    locale: { register: () => () => {} },
    remote,
    get(name) {
      return name === 'remote.ecpanCloud' ? ctx.remote.ecpanCloud : undefined;
    },
    slots: {
      inject(name, factory) {
        if (typeof factory !== 'function') throw new TypeError('slots.inject needs a factory');
        return factory();
      },
      register(options, component) {
        const list = cells.get(options?.name) ?? [];
        list.push({ options, component });
        cells.set(options?.name, list);
        return () => {
          const live = cells.get(options?.name) ?? [];
          cells.set(options?.name, live.filter((cell) => cell.component !== component));
        };
      },
    },
    async inject(names, callback) {
      const scoped = Object.create(ctx);
      scoped.get = ctx.get;
      await callback(scoped);
      return { dispose() {} };
    },
    effect(factory) {
      factory();
    },
    logger: {
      warn: (...args) => warnings.push(args),
      info: (...args) => warnings.push(args),
    },
  };
  return ctx;
}

/**
 * A fake Client Remote with the cloud namespace mounted, in the shape `apply()`
 * resolves it: `remote.ecpanCloud.kbStatus(sessionId)`.
 *
 * `mounted: false` omits the namespace. That is not a hypothetical: these
 * surfaces are registered *before* `$mount()`, so the first frames of a real
 * Client look exactly like this and the pill has to survive them.
 */
function pillRemote({ kbStatus, mounted = true } = {}) {
  const seen = [];
  const { remote, calls } = guardedRemote({
    // `apply()` mounts the Remote; a fake that cannot mount would take the
    // knowledge-base surfaces down with it and hide the thing under test.
    async $mount() { return () => {}; },
    ...(mounted
      ? {
        ecpanCloud: {
          kbStatus(sessionId) {
            seen.push(sessionId);
            return kbStatus(sessionId);
          },
        },
      }
      : {}),
  });
  return { remote, calls, seen };
}

/**
 * Mount the pill `apply()` actually registered and drain its projection effect.
 * `update(sessionId)` re-renders it as the Composer would when the user switches
 * Session, which is the only legitimate reason to read the switch again.
 */
async function mountPill(ctx, sessionId = 'session-1') {
  const cell = (ctx.cells.get(KB_TOGGLE_SLOT) ?? [])[0];
  assert.ok(cell, 'conversation.input.left 必须已注册药丸');
  let renderer;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(cell.component, { sessionId }));
    await settle();
  });
  const update = async (nextSessionId) => {
    await TestRenderer.act(async () => {
      renderer.update(React.createElement(cell.component, { sessionId: nextSessionId }));
      await settle();
    });
    return renderer.toJSON();
  };
  return { Component: cell.component, renderer, node: renderer.toJSON(), update };
}

test('接线：kbStatus 读到“开”→ data-kb-status="on"、可点击，点击执行 /kb off', async () => {
  // `session-1` is the row the brief names; `session-2` is the shape the Remote
  // itself declares (`remote-contribution.mjs` KB_STATUS). Both must read.
  const rows = {
    'session-1': { enabled: true, durability: 'storage', pending: 0, roots: ['group-disk-750780'] },
    'session-2': { enabled: false, durability: 'confirmed', pending: false, roots: 0 },
  };
  const { remote, calls, seen } = pillRemote({ kbStatus: (sessionId) => rows[sessionId] });
  const ctx = clientContext(remote);
  await apply(ctx);
  const pill = await mountPill(ctx);

  assert.equal(pill.node.props['data-kb-status'], 'on');
  assert.equal(pill.node.props['data-kb-unready'], 'false');
  assert.equal(pill.node.props['aria-pressed'], true);
  assert.equal(pill.node.props.disabled, false, '读到“开”的药丸必须可点，不能是禁用态');
  assert.equal(pill.node.children.join(''), '知识库 开');
  // The Session the pill is mounted in, not the `agent` option: this is the
  // argument that becomes the wire field `agentId`.
  assert.deepEqual(seen, ['session-1']);

  // A click is one `/kb` command and nothing else.
  await TestRenderer.act(async () => { pill.node.props.onClick(); });
  assert.deepEqual(calls, [{ agent: 'session-1', command: KB_COMMAND_OFF }],
    'enabled=true 时点击必须执行 /kb off');

  // A projection, not a cache: switching Session reads the switch again.
  const off = await pill.update('session-2');
  assert.deepEqual(seen, ['session-1', 'session-2'], '换会话必须重新读一次，不能复用上一次的读数');
  assert.equal(off.props['data-kb-status'], 'off');
  assert.equal(off.props.disabled, false);
  assert.equal(off.children.join(''), '知识库 关');
  await TestRenderer.act(async () => { off.props.onClick(); });
  assert.deepEqual(calls.map((call) => call.command), [KB_COMMAND_OFF, KB_COMMAND_ON]);
  assert.deepEqual(calls.map((call) => call.agent), ['session-1', 'session-2']);

  assert.deepEqual(ctx.warnings, [], '一次成功的读数不得产生任何降级日志');
  await TestRenderer.act(async () => { pill.renderer.unmount(); });
});

test('接线：kbStatus 回 unready → data-kb-status="unknown" 且 disabled，点击不产生命令', async () => {
  const { remote, calls } = pillRemote({ kbStatus: () => ({ unready: true }) });
  const ctx = clientContext(remote);
  await apply(ctx);
  const pill = await mountPill(ctx);

  assert.equal(pill.node.props['data-kb-status'], 'unknown');
  assert.equal(pill.node.props['data-kb-unready'], 'true');
  assert.equal(pill.node.props['aria-pressed'], 'mixed');
  assert.equal(pill.node.props.disabled, true, '读不到状态的药丸必须禁用');
  assert.equal(pill.node.children.join(''), '知识库 ?');
  assert.equal(pill.node.props.onClick, undefined, '未知读数不得挂点击处理');
  // Both unknowns render 「知识库 ?」, so the title is what tells a reviewer which
  // one it is: this is "Host 尚未就绪", not "从来没人读过".
  assert.match(pill.node.props.title, /未就绪/u);
  assert.deepEqual(calls, []);

  assert.deepEqual(ctx.warnings, []);
  await TestRenderer.act(async () => { pill.renderer.unmount(); });
});

test('接线：kbStatus 抛错/拒绝/给非对象 → 仍是 unknown + disabled，且异常不进渲染层', async () => {
  const failing = [
    { name: '同步抛错', kbStatus: () => { throw new Error('kbStatus blew up'); } },
    { name: '异步拒绝', kbStatus: () => Promise.reject(new Error('kbStatus rejected')) },
    { name: '非对象', kbStatus: () => undefined },
    { name: 'null', kbStatus: () => null },
  ];

  for (const { name, kbStatus } of failing) {
    const { remote, calls } = pillRemote({ kbStatus });
    const ctx = clientContext(remote);
    await apply(ctx);
    // A throw inside the projection must not reach the render layer: `mountPill`
    // runs under `TestRenderer.act`, which rethrows anything the component raises.
    const pill = await mountPill(ctx);

    assert.equal(pill.node.props['data-kb-status'], 'unknown', `${name} 必须读成 unknown`);
    assert.equal(pill.node.props['data-kb-unready'], 'true', `${name} 必须标 unready`);
    assert.equal(pill.node.props.disabled, true, `${name} 必须禁用`);
    assert.equal(pill.node.children.join(''), '知识库 ?', `${name} 不得伪造“关”`);
    assert.notEqual(pill.node.children.join(''), '知识库 关', `${name} 不得把失败读成 off`);
    assert.equal(pill.node.props.onClick, undefined);
    assert.deepEqual(calls, [], `${name} 时点击不得发出任何 /kb 命令`);
    // The failure is reported as a reading, not as a warning storm.
    assert.deepEqual(ctx.warnings, [], `${name} 不得往日志里打降级警告`);
    await TestRenderer.act(async () => { pill.renderer.unmount(); });
  }
});

test('接线：Remote 尚未挂载（命名空间不存在）时也是 unknown + disabled，不炸面板', async () => {
  const { remote, calls } = pillRemote({ mounted: false, kbStatus: () => ({ enabled: true, durability: 'confirmed', pending: false, roots: 0 }) });
  const ctx = clientContext(remote);
  // `$mount()` below still resolves: the namespace is simply absent, which is the
  // ordering these surfaces are registered under.
  await apply(ctx);
  const pill = await mountPill(ctx);

  assert.equal(pill.node.props['data-kb-status'], 'unknown');
  assert.equal(pill.node.props.disabled, true);
  assert.deepEqual(calls, [], '没有命名空间时连命令面都不该被碰');
  // The pill is still registered and still renders: a missing namespace costs the
  // reading, not the composer.
  assert.equal(pill.node.type, 'button');
  assert.deepEqual(ctx.warnings, [], '命名空间缺失是正常时序，不是要升级的警告');
  await TestRenderer.act(async () => { pill.renderer.unmount(); });
});

test('接线：Gateway 应答信封 { ok, value } 解包；{ ok: false } 读成 unknown 而不是一次读数', async () => {
  // The browser facade does **not** throw for a failed Remote method: it resolves
  // `{ ok: false, error }` (`dsh-api-gateway/client` `invoke()`, decoded by
  // `model.mjs` `unwrapRemote`). A reader that only catches therefore hands the
  // envelope to `render()`, which reads it as "no enabled field" — an unknown pill
  // whose `data-kb-unready` claims the reading was fine. Both halves are pinned
  // here, and the real-Cordis probe that found this is why the case exists.
  const row = { enabled: true, durability: 'confirmed', pending: false, roots: 2 };
  const envelopes = [
    { name: '成功信封', answer: { ok: true, value: row }, status: 'on', unready: 'false', text: '知识库 开' },
    {
      name: '失败信封',
      answer: { ok: false, error: { code: 'test-unavailable', message: 'no gateway' } },
      status: 'unknown',
      unready: 'true',
      text: '知识库 ?',
    },
    { name: '成功但无 value', answer: { ok: true }, status: 'unknown', unready: 'true', text: '知识库 ?' },
    { name: '成功但 value 不是对象', answer: { ok: true, value: 7 }, status: 'unknown', unready: 'true', text: '知识库 ?' },
  ];

  for (const { name, answer, status, unready, text } of envelopes) {
    const { remote, calls } = pillRemote({ kbStatus: () => answer });
    const ctx = clientContext(remote);
    await apply(ctx);
    const pill = await mountPill(ctx);

    assert.equal(pill.node.props['data-kb-status'], status, `${name}: data-kb-status`);
    assert.equal(pill.node.props['data-kb-unready'], unready, `${name}: data-kb-unready`);
    assert.equal(pill.node.props.disabled, status === 'unknown', `${name}: disabled 与读数一致`);
    assert.equal(pill.node.children.join(''), text, `${name}: 文案`);
    if (status === 'on') {
      await TestRenderer.act(async () => { pill.node.props.onClick(); });
      assert.deepEqual(calls, [{ agent: 'session-1', command: KB_COMMAND_OFF }],
        `${name}: 解包成功的读数必须可切换`);
    } else {
      assert.equal(pill.node.props.onClick, undefined, `${name}: 没有读数就没有反操作`);
      assert.deepEqual(calls, [], `${name}: 失败不得变成一条 /kb 命令`);
    }
    assert.deepEqual(ctx.warnings, [], `${name}: 信封里的失败是读数，不是要打日志的异常`);
    await TestRenderer.act(async () => { pill.renderer.unmount(); });
  }
});
