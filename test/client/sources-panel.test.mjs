import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { EcpanCloudPanel } from '../../src/client/panel.mjs';
import { SourcesPanel } from '../../src/client/sources-panel.mjs';
import { translator } from '../../src/client/locales.mjs';
import { TYPERT_REMOTE } from '../../src/client/remote-contribution.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 「知识库来源」这一屏的用户面契约。
 *
 * 用户的原话是："Grant 是什么，用户怎么知道要配置这个？下面还有选 id 的环节，用户
 * 怎么能知道 id 代表的意思？"所以这里钉住的不是渲染细节，而是四件"用户不需要懂后台"
 * 的事：
 *   1. 列表把 spaceId 解成名字（解不出来才退回「未知空间」并保留 id 在 title 里）；
 *   2. 添加只按名字选，提交给 Host 的是 `{ spaceId }`（固定空间根，不带 dirId）；
 *   3. 移除必须二次确认——第一次点击只能出现确认态，不能已经发出撤销；
 *   4. 总开关没开时先警告，且"一并开启"写回的是**完整配置**，不能把 groupDisks/groups
 *      之类的既有字段清掉（`settingsSet` 是整份替换）。
 *
 * 另外单独钉住离线态：`sourcesList` 报 `ecpan-cloud-unavailable` 时必须显示具名错误、
 * 禁用添加，而不是把异常抛到渲染层让整页白屏。
 *
 * harness 与 `panel-space-picker.test.mjs` 同形（拷最小版，不改那个文件）：
 * `fakeRemote` 把每个方法包成 `{ok, value}` / `{ok:false, error}`，`methods` 最后展开，
 * 让每个用例能只替换自己关心的一两个端点。
 */

const PROVIDER = 'bot-1';

function baseConfig(overrides = {}) {
  return {
    providerId: PROVIDER,
    enabled: false,
    domains: { drive: false, groups: false, collaboration: false, knowledge: false },
    personal: { mode: 'directOnly' },
    groups: { authorizedGroupIds: [] },
    groupDisks: { authorizedSpaceIds: [] },
    ...overrides,
  };
}

function fakeRemote({ sources = [], spaces = [], config = baseConfig(), methods = {} } = {}) {
  const calls = [];
  const state = { config: structuredClone(config), sources: structuredClone(sources) };
  const snapshot = (providerId = PROVIDER) => ({
    providerId,
    config: structuredClone(state.config),
    grants: [],
    account: {
      providerId, botId: providerId, cloudSubject: 'u-alpha', displayName: 'Account A', mobile: null,
      accountEpoch: 1, accountGeneration: 1, ready: true, error: null,
    },
  });
  const providers = [{ providerId: PROVIDER, connected: true, ready: true }];
  const direct = {
    async status() {
      calls.push(['status']);
      return {
        contractVersion: 1, available: true,
        connection: { count: 1, ready: 1, bots: providers },
        transport: { available: true }, providers,
      };
    },
    async settingsGet(providerId) { calls.push(['settingsGet', providerId]); return snapshot(providerId); },
    async settingsSet(providerId, value) {
      calls.push(['settingsSet', providerId, value]);
      state.config = structuredClone(value);
      return snapshot(providerId);
    },
    async groupDisksList(providerId) { calls.push(['groupDisksList', providerId]); return spaces; },
    async sourcesList(providerId) { calls.push(['sourcesList', providerId]); return structuredClone(state.sources); },
    async sourcesAdd(providerId, source) {
      calls.push(['sourcesAdd', providerId, source]);
      const row = { sourceId: 'source-new', spaceId: source.spaceId, dirId: null, enabled: true, grantId: 'grant-new' };
      state.sources.push(row);
      return { ...row, created: true };
    },
    async sourcesRemove(providerId, sourceId) {
      calls.push(['sourcesRemove', providerId, sourceId]);
      state.sources = state.sources.filter((row) => row.sourceId !== sourceId);
      return { removed: true };
    },
    ...methods,
  };
  const cloud = Object.fromEntries(Object.entries(direct).map(([name, method]) => [name, async (...args) => {
    try { return { ok: true, value: await method(...args) }; }
    catch (error) { return { ok: false, error }; }
  }]));
  return { remote: { ecpanCloud: cloud }, calls, state };
}

async function render(t, element) {
  let tree;
  await TestRenderer.act(async () => { tree = TestRenderer.create(element); });
  await TestRenderer.act(async () => { await Promise.resolve(); });
  await settle();
  t.after(async () => {
    await TestRenderer.act(async () => { tree.unmount(); });
  });
  return tree;
}

function byTestId(tree, id) {
  return tree.root.findAll((node) => typeof node.type === 'string' && node.props?.['data-testid'] === id);
}

function one(tree, id) {
  const matches = byTestId(tree, id);
  assert.equal(matches.length, 1, `expected one ${id}, got ${matches.length}`);
  return matches[0];
}

function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return textOf(node.children);
}

async function act(task) {
  await TestRenderer.act(async () => { await task(); });
  await TestRenderer.act(async () => { await Promise.resolve(); });
}

async function settle(ms = 0) {
  await act(() => new Promise((resolve) => { setTimeout(resolve, ms); }));
}

async function waitFor(predicate, { timeout = 2500, step = 25 } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeout) {
    if (predicate()) return true;
    await settle(step);
  }
  return Boolean(predicate());
}

function panel(remote) {
  return React.createElement(EcpanCloudPanel, { remote, locale: 'zh' });
}

function callsOf(calls, name) {
  return calls.filter((call) => call[0] === name);
}

const ACTIVE_ROW = Object.freeze({
  sourceId: 'source-1', spaceId: '750780', dirId: null, enabled: true, grantId: 'grant-1',
});

test('来源列表显示空间名字与目录，而不是让用户面对裸 id', async (t) => {
  const { remote } = fakeRemote({
    sources: [ACTIVE_ROW, { sourceId: 'source-2', spaceId: '750781', dirId: 'abc123', enabled: false, grantId: 'grant-2' }],
    spaces: [{ spaceId: '750780', name: '研发空间' }, { spaceId: '750781', name: '测试空间' }],
  });
  const tree = await render(t, panel(remote));

  const rendered = JSON.stringify(tree.toJSON());
  assert.match(rendered, /研发空间/u, '必须把 spaceId 解成名字');
  assert.match(rendered, /测试空间/u);
  assert.doesNotMatch(rendered, /未知空间/u, '名字能解出来时不能退化成未知空间');

  // 每行都带状态：生效 / 已失效需重新添加，而不是让用户自己去猜。
  assert.equal(one(tree, 'source-status-source-1').props['data-tone'], 'success');
  assert.match(textOf(one(tree, 'source-status-source-1')), /生效/u);
  assert.equal(one(tree, 'source-status-source-2').props['data-tone'], 'warning');
  assert.match(textOf(one(tree, 'source-status-source-2')), /失效/u);

  // 目录：根空间写"整个空间"，有目录就显示目录本身。
  assert.match(textOf(one(tree, 'source-row-source-1')), /整个空间/u);
  assert.match(textOf(one(tree, 'source-row-source-2')), /abc123/u);

  // 名字旁边保留 spaceId 在 title 里，用户仍能和别处的记录对上。
  const named = one(tree, 'source-row-source-2').findAllByType('span')
    .find((node) => node.props.title?.includes('750781'));
  assert.ok(named, 'title 必须保留 spaceId');
});

test('添加来源：按名字选中空间，确认后恰好调用一次 sourcesAdd({ spaceId })', async (t) => {
  const { remote, calls } = fakeRemote({
    spaces: [{ spaceId: '750780', name: '研发空间' }, { spaceId: '750781', name: '测试空间' }],
  });
  const tree = await render(t, panel(remote));

  await act(() => one(tree, 'sources-add').props.onClick());
  assert.equal(byTestId(tree, 'sources-add-form').length, 1);
  // 添加前必须先选中：确认按钮在未选中时不可用。
  assert.equal(one(tree, 'sources-add-confirm').props.disabled, true);

  // 搜索过滤按名字和 id 都生效。
  await act(() => one(tree, 'sources-add-query').props.onChange({ target: { value: '测试' } }));
  assert.equal(byTestId(tree, 'sources-option-750781').length, 1);
  assert.equal(byTestId(tree, 'sources-option-750780').length, 0);

  await act(() => one(tree, 'sources-option-750781').props.onClick());
  assert.equal(one(tree, 'sources-option-750781').props['data-selected'], true);
  assert.equal(one(tree, 'sources-add-confirm').props.disabled, false);

  await act(() => one(tree, 'sources-add-confirm').props.onClick());
  await settle();

  const adds = callsOf(calls, 'sourcesAdd');
  assert.equal(adds.length, 1, '一次确认只发一次添加');
  // 固定空间根：只传 spaceId，绝不夹带 dirId 或任何后台字段。
  assert.deepEqual(adds[0], ['sourcesAdd', PROVIDER, { spaceId: '750781' }]);
  assert.equal(byTestId(tree, 'sources-add-form').length, 0, '成功后收起表单');
  // 列表刷新后能看到新来源（用名字显示）。
  assert.equal(byTestId(tree, 'source-row-source-new').length, 1);
  assert.match(textOf(one(tree, 'sources-feedback')), /测试空间/u);
});

test('移除来源必须二次确认：第一次点击只出现确认态，不调用 sourcesRemove', async (t) => {
  const { remote, calls } = fakeRemote({
    sources: [ACTIVE_ROW],
    spaces: [{ spaceId: '750780', name: '研发空间' }],
  });
  const tree = await render(t, panel(remote));

  await act(() => one(tree, 'sources-remove-source-1').props.onClick());
  assert.equal(callsOf(calls, 'sourcesRemove').length, 0, '第一次点击不得撤销');
  assert.equal(byTestId(tree, 'sources-remove-confirm-source-1').length, 1, '必须出现确认态');
  assert.match(textOf(one(tree, 'sources-remove-confirm-source-1')), /确认移除/u);

  // 取消不产生任何调用。
  await act(() => one(tree, 'sources-remove-cancel-source-1').props.onClick());
  assert.equal(callsOf(calls, 'sourcesRemove').length, 0);
  assert.equal(byTestId(tree, 'sources-remove-confirm-source-1').length, 0);

  await act(() => one(tree, 'sources-remove-source-1').props.onClick());
  await act(() => one(tree, 'sources-remove-confirm-source-1').props.onClick());
  await settle();

  const removals = callsOf(calls, 'sourcesRemove');
  assert.equal(removals.length, 1, '确认后只撤销一次');
  assert.deepEqual(removals[0], ['sourcesRemove', PROVIDER, 'source-1']);
  assert.equal(byTestId(tree, 'source-row-source-1').length, 0, '移除后行必须消失');
});

test('总开关关闭时先警告，「一并开启」写回完整配置且不清掉其它字段', async (t) => {
  const config = baseConfig({
    enabled: false,
    groups: { authorizedGroupIds: ['123'] },
    groupDisks: { authorizedSpaceIds: ['750780'] },
  });
  const { remote, calls } = fakeRemote({ config, spaces: [{ spaceId: '750780', name: '研发空间' }] });
  const tree = await render(t, panel(remote));

  assert.equal(byTestId(tree, 'sources-knowledge-warning').length, 1, '未开启时必须先警告');
  assert.equal(byTestId(tree, 'sources-turn-on-knowledge').length, 1);

  await act(() => one(tree, 'sources-turn-on-knowledge').props.onClick());
  await settle();

  const saves = callsOf(calls, 'settingsSet');
  assert.equal(saves.length, 1, '只写一次配置');
  const saved = saves[0][2];
  assert.equal(saved.enabled, true);
  assert.equal(saved.domains.knowledge, true);
  // 这条是重点：整份写回时其它字段一个都不能丢。
  assert.deepEqual(saved.groups, { authorizedGroupIds: ['123'] });
  assert.deepEqual(saved.groupDisks, { authorizedSpaceIds: ['750780'] });
  assert.equal(saved.personal.mode, 'directOnly');
  assert.equal(saved.domains.drive, false, '未被要求打开的内容开关保持原值');
  // 保存后警告消失。
  assert.equal(byTestId(tree, 'sources-knowledge-warning').length, 0);
});

test('sourcesList 报云空间不可用时显示具名错误、禁用添加，且渲染不崩', async (t) => {
  const { remote, calls } = fakeRemote({
    spaces: [{ spaceId: '750780', name: '研发空间' }],
    methods: {
      sourcesList(providerId) {
        calls.push(['sourcesList', providerId]);
        throw Object.assign(new Error('client said: socket closed'), { code: 'ecpan-cloud-unavailable' });
      },
    },
  });
  const tree = await render(t, panel(remote));

  const failure = one(tree, 'sources-load-error');
  assert.equal(failure.props.role, 'alert');
  const rendered = JSON.stringify(tree.toJSON());
  assert.match(rendered, /ECPAN-CLOUD-UNAVAILABLE/u, '必须露出稳定 code');
  assert.doesNotMatch(rendered, /socket closed/u, '原始消息不得贴进面板');
  assert.equal(one(tree, 'sources-add').props.disabled, true, '离线时不能添加来源');
  assert.equal(byTestId(tree, 'sources-retry').length, 1, '必须能重试');

  // 添加动作本身报同一个 code：同样要落到具名错误并禁用添加，而不是只在表单里留一行。
  const addDown = fakeRemote({
    spaces: [{ spaceId: '750780', name: '研发空间' }],
    methods: {
      sourcesAdd() { throw Object.assign(new Error('socket closed'), { code: 'ecpan-cloud-unavailable' }); },
    },
  });
  const addTree = await render(t, panel(addDown.remote));
  await act(() => one(addTree, 'sources-add').props.onClick());
  await act(() => one(addTree, 'sources-option-750780').props.onClick());
  await act(() => one(addTree, 'sources-add-confirm').props.onClick());
  await settle();
  assert.match(textOf(one(addTree, 'sources-add-error')), /ECPAN-CLOUD-UNAVAILABLE/u);
  assert.match(textOf(one(addTree, 'sources-unavailable')), /ECPAN-CLOUD-UNAVAILABLE/u);
  assert.equal(one(addTree, 'sources-add').props.disabled, true);
});

test('未知空间与缺失的列表方法都退化成可读状态，而不是抛错', async (t) => {
  // 空间列表读不出来：来源行仍要显示，只是名字退化成「未知空间」。
  const { remote: namesDown } = fakeRemote({
    sources: [{ sourceId: 'source-9', spaceId: '750999', dirId: null, enabled: true, grantId: 'grant-9' }],
    methods: {
      groupDisksList() { throw Object.assign(new Error('nope'), { code: 'ecpan-cloud-transport-unavailable' }); },
    },
  });
  const tree = await render(t, panel(namesDown));
  assert.equal(byTestId(tree, 'source-row-source-9').length, 1);
  assert.match(textOf(one(tree, 'source-row-source-9')), /未知空间/u);
  // 解不出名字时 spaceId 必须保留在 title 里，否则用户完全不知道这是哪个空间。
  const unnamed = one(tree, 'source-row-source-9').findAllByType('span')
    .find((node) => node.props.title?.includes('750999'));
  assert.ok(unnamed, '未知空间行必须把 spaceId 留在 title 里');
  assert.equal(byTestId(tree, 'sources-names-error').length, 1);

  // 老 Host 没有 sourcesList：落到具名错误，而不是一个 TypeError。
  const { remote: withoutMethod } = fakeRemote();
  delete withoutMethod.ecpanCloud.sourcesList;
  const legacyTree = await render(t, panel(withoutMethod));
  assert.match(textOf(one(legacyTree, 'sources-load-error')), /ECPAN_CLOUD_REMOTE_METHOD_MISSING/u);
});

test('SourcesPanel 自包含：只给命名空间、providerId、config、t 也能独立渲染', async (t) => {
  // 这条钉的是"可嵌入"：不经过 EcpanCloudPanel，也不要求 Remote 的 `{ok,value}` 信封。
  const namespace = {
    async sourcesList() {
      return [{ sourceId: 'source-7', spaceId: '750780', dirId: null, enabled: true, grantId: 'grant-7' }];
    },
    async groupDisksList() { return [{ spaceId: '750780', name: '研发空间' }]; },
    async sourcesAdd() { throw new Error('not expected'); },
    async sourcesRemove() { throw new Error('not expected'); },
  };
  const config = baseConfig({ enabled: true, domains: { drive: false, groups: false, collaboration: false, knowledge: true } });
  const tree = await render(t, React.createElement(SourcesPanel, {
    remote: namespace, providerId: PROVIDER, config, t: translator('zh'), onTurnOnKnowledge: async () => undefined,
  }));

  assert.equal(byTestId(tree, 'sources-panel').length, 1, '必须能独立挂载');
  assert.match(textOf(one(tree, 'source-row-source-7')), /研发空间/u);
  assert.equal(byTestId(tree, 'sources-knowledge-warning').length, 0, '两个开关都开时不显示前置警告');
  // 排障折叠已经上移到页面底部（Grant 区），来源面板里不再留一个指向它的空折叠。
  assert.equal(byTestId(tree, 'sources-advanced').length, 0);
});

/**
 * 添加来源只做"加一个来源"这一件事：不替用户拨任何开关。
 *
 * 「启用云内容」与四个内容域开关是用户唯一能关掉云访问的路径，所以它们只能由用户
 * 自己拨（云内容开关卡片，或这里的「一并开启」按钮）。来源增删之后面板必须刷新快照，
 * 否则下一次保存开关会用旧草稿把 Host 刚写进白名单的空间抹掉（`settingsSet` 是整份替换）。
 */
test('添加来源不替用户拨开关，但会刷新快照让开关草稿跟上白名单', async (t) => {
  const config = baseConfig({
    enabled: false,
    groups: { authorizedGroupIds: ['123'] },
    groupDisks: { authorizedSpaceIds: ['750780'] },
  });
  const { remote, calls, state } = fakeRemote({
    config,
    spaces: [{ spaceId: '750780', name: '研发空间' }, { spaceId: '750781', name: '测试空间' }],
    methods: {
      // 与真实 Host 同形：`sourcesAdd` 自己把空间写进白名单（`cloud/management.mjs`）。
      async sourcesAdd(providerId, source) {
        calls.push(['sourcesAdd', providerId, source]);
        state.config.groupDisks.authorizedSpaceIds.push(source.spaceId);
        const row = { sourceId: 'source-new', spaceId: source.spaceId, dirId: null, enabled: true, grantId: 'grant-new' };
        state.sources.push(row);
        return { ...row, created: true };
      },
    },
  });
  const tree = await render(t, panel(remote));

  await act(() => one(tree, 'sources-add').props.onClick());
  await act(() => one(tree, 'sources-option-750781').props.onClick());
  await act(() => one(tree, 'sources-add-confirm').props.onClick());
  await waitFor(() => callsOf(calls, 'sourcesAdd').length === 1 && byTestId(tree, 'source-row-source-new').length === 1);

  assert.equal(callsOf(calls, 'settingsSet').length, 0, '添加来源不得自己写配置');
  assert.equal(byTestId(tree, 'sources-knowledge-warning').length, 1, '开关仍关着，警告仍在');
  assert.equal(one(tree, 'config-enabled').props.checked, false);
  // 快照刷新后，云内容开关卡片上的草稿必须已经包含 Host 写进白名单的新空间：
  // 此时用户再拨任何一个开关并保存，都不会把 750781 抹掉。
  await act(() => one(tree, 'config-domain-drive').props.onChange({ target: { checked: true } }));
  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  await act(() => one(tree, 'config-confirm-save').props.onClick());
  await waitFor(() => callsOf(calls, 'settingsSet').length === 1);
  const saved = callsOf(calls, 'settingsSet')[0][2];
  assert.deepEqual(saved.groupDisks, { authorizedSpaceIds: ['750780', '750781'] });
  assert.deepEqual(saved.groups, { authorizedGroupIds: ['123'] });
  assert.equal(saved.enabled, false, '只开了用户拨的那一个');
  assert.equal(saved.domains.drive, true);
});

test('添加表单只有"按名字选"：页面上不存在任何空间 ID 手输框', async (t) => {
  const { remote } = fakeRemote({ spaces: [{ spaceId: '750780', name: '研发空间' }] });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'sources-add').props.onClick());
  await waitFor(() => byTestId(tree, 'sources-option-750780').length === 1);
  assert.equal(byTestId(tree, 'sources-add-manual').length, 0);
  assert.equal(byTestId(tree, 'group-disk-input').length, 0);
  assert.equal(byTestId(tree, 'group-disk-pick').length, 0);
  // 列表读不出来时也一样：给具名错误与重试，而不是退回到一个用户看不懂的手输框。
  const { remote: namesDown } = fakeRemote({
    methods: { groupDisksList() { throw Object.assign(new Error('nope'), { code: 'ecpan-cloud-transport-unavailable' }); } },
  });
  const downTree = await render(t, panel(namesDown));
  await act(() => one(downTree, 'sources-add').props.onClick());
  await waitFor(() => byTestId(downTree, 'sources-names-error').length === 1);
  assert.equal(byTestId(downTree, 'sources-add-manual').length, 0);
  assert.equal(byTestId(downTree, 'sources-retry').length, 1);
});

/**
 * Host 的实际返回值必须能通过**声明的** Client codec。
 *
 * 上面几条用的是假 remote，绕过了 Gateway 的 codec；而真实链路上，`management.mjs`
 * 返回的形状要由 `remote-contribution.mjs` 里的 `groupDisksList` result codec 解出来。
 * 两边任何一边单方面改变（多一个字段、少一个 `.array()`）都会在这里断掉，而不是等到
 * 用户在面板上看到 `ok:false`。
 */
test('Host 返回的空间列表形状通过声明的 Client codec，非法形状被拒', () => {
  const descriptor = [...TYPERT_REMOTE.descriptors]
    .find((entry) => entry.namespace === 'ecpanCloud' && entry.method === 'groupDisksList');
  assert.ok(descriptor, 'must declare ecpanCloud/groupDisksList');
  assert.deepEqual(descriptor.parameters.map((entry) => entry.name), ['providerId']);

  const result = descriptor.result.create();
  // 真实 Host 输出：只有 spaceId 与 name。
  assert.deepEqual(result.parse([{ spaceId: '750780', name: '研发空间' }]),
    [{ spaceId: '750780', name: '研发空间' }]);
  // 上游多余字段即使漏出来也会被剥掉，而不是原样过桥。
  assert.deepEqual(result.parse([{ spaceId: '750781', name: '测试空间', createdByUsn: 10054994 }]),
    [{ spaceId: '750781', name: '测试空间' }]);
  // `g` 前缀是 IM 群 id，不属于这个命名空间；空名称也不是可展示的选项。
  assert.throws(() => result.parse([{ spaceId: 'g750780', name: '研发空间' }]));
  assert.throws(() => result.parse([{ spaceId: '750780', name: '' }]));
});

/**
 * 解析能力必须真的到达浏览器。
 *
 * Host 在安装时探测外部 Python 与 openpyxl / python-docx / python-pptx / pypdf / Pillow
 * 在不在，把读数放在 `kbStatus.extractDeps` 与 `status().extractDeps` 上。但 Client 侧的
 * 结果 codec 会**剥掉**未声明的键——"Host 说了、用户看不到"正是这一轮要修的病。所以这里
 * 直接对着**声明的** codec 解一遍，而不是相信 Host 会自己过桥。
 */
test('extractDeps 经 codec 不被剥掉：kbStatus 与 status 两个读面都保留该字段（旧 Host 缺字段也能解）', () => {
  const reading = {
    ok: false,
    missing: ['openpyxl', 'docx'],
    installHint: 'python -m pip install openpyxl python-docx',
  };
  const descriptorOf = (method) => [...TYPERT_REMOTE.descriptors]
    .find((entry) => entry.namespace === 'ecpanCloud' && entry.method === method);

  const kb = descriptorOf('kbStatus').result.create();
  const kbRow = {
    enabled: true,
    durability: 'confirmed',
    pending: false,
    roots: 0,
    selectedRoots: [],
    authorizedRoots: [],
    extractDeps: reading,
  };
  assert.deepEqual(kb.parse(kbRow).extractDeps, reading, 'kbStatus.extractDeps 被 codec 剥掉了');
  // `ok` 是**三值**：`null`（还没测完）必须能过——否则"刚装好、探测还没落地"那一瞬间会
  // 被读成"依赖齐全"，或者让整次读取失败；自由文本必须被拒。
  assert.equal(kb.parse({ ...kbRow, extractDeps: { ...reading, ok: null } }).extractDeps.ok, null);
  assert.throws(() => kb.parse({ ...kbRow, extractDeps: { ...reading, ok: 'unknown' } }));
  // 旧 Host（不带这个字段）不能因为缺字段而解挂整次读取。
  const legacyKbRow = { ...kbRow };
  delete legacyKbRow.extractDeps;
  assert.equal('extractDeps' in kb.parse(legacyKbRow), false, '缺字段是旧 Host，不是错误');

  // 云空间页读的是 `status()`（root-scope 面板没有 Session，喂不了 kbStatus(agent)）。
  const status = descriptorOf('status').result.create();
  const statusRow = {
    contractVersion: 1,
    available: true,
    connection: { count: 1, ready: 1, bots: [] },
    transport: { available: true },
    providers: [],
    extractDeps: reading,
  };
  assert.deepEqual(status.parse(statusRow).extractDeps, reading, 'status().extractDeps 被 codec 剥掉了');
  const legacyStatusRow = { ...statusRow };
  delete legacyStatusRow.extractDeps;
  assert.equal('extractDeps' in status.parse(legacyStatusRow), false);
});

/** `status()` 的真实形状（`cloud/management.mjs` + `remote.mjs` 的合并结果）。 */
function statusRow(extractDeps) {
  return {
    contractVersion: 1,
    available: true,
    connection: {
      count: 1, ready: 1,
      bots: [{ providerId: PROVIDER, ready: true, connectionState: 'connected' }],
    },
    transport: { available: true },
    providers: [{ providerId: PROVIDER, connected: true, ready: true }],
    ...(extractDeps === undefined ? {} : { extractDeps }),
  };
}

/**
 * 「解析能力缺失」是这条链路上唯一能告诉用户的信号，所以它必须出现在页面上；反过来，
 * `ok: null`（还没测完）/`ok: true`/没有字段（旧 Host）时一个字都不能出现——不能把
 * "没测"当"缺失"吓人，也不能给一个健康的机器发安装命令。
 */
test('面板显示缺失依赖：ok:false 时给出模块名与可粘贴的安装命令，ok:null/true/缺失时都不显示', async (t) => {
  const failing = {
    ok: false,
    missing: ['openpyxl', 'docx'],
    installHint: 'C:\\Python\\python.exe -m pip install openpyxl python-docx',
  };
  const rendered = async (extractDeps) => {
    const { remote } = fakeRemote({ methods: { status: async () => statusRow(extractDeps) } });
    const tree = await render(t, panel(remote));
    return tree;
  };

  // 1) 缺依赖：模块名 + 可粘贴命令都要在页面上，且只出现一次。
  const broken = await rendered(failing);
  assert.equal(byTestId(broken, 'extract-deps-hint').length, 1, '缺依赖时必须在知识库卡片上方给出提示');
  const hintText = textOf(one(broken, 'extract-deps-hint'));
  assert.match(hintText, /openpyxl/u, '必须点名缺的是哪个模块');
  assert.match(hintText, /docx/u);
  assert.match(hintText, /文档解析能力缺失/u, '文案走字典（zh）');
  assert.equal(textOf(one(broken, 'extract-deps-command')), failing.installHint,
    '安装命令必须是 Host 给的那一串，前端不得自己拼');
  // 提示不影响这一页的其它功能：账号卡与开关照常。
  assert.equal(byTestId(broken, 'account-card').length, 1);
  assert.equal(byTestId(broken, 'config-form').length, 1);

  // 2) 依赖齐全：不显示。
  assert.equal(byTestId(await rendered({ ok: true, missing: [], installHint: '' }), 'extract-deps-hint').length, 0,
    'ok:true 时不得出现任何提示');
  // 3) 还没测完：不显示（`null` 不是"缺失"）。
  assert.equal(byTestId(await rendered({ ok: null, missing: [], installHint: '' }), 'extract-deps-hint').length, 0,
    'ok:null 是"还没测完"，不能拿来吓用户');
  // 4) 旧 Host：整条字段缺失，页面照常。
  const legacy = await rendered(undefined);
  assert.equal(byTestId(legacy, 'extract-deps-hint').length, 0);
  assert.equal(byTestId(legacy, 'account-card').length, 1, '旧 Host 的页面照常渲染');

  // 5) 缺解释器（Host 给不出模块清单）时同样要把话说出来，只是没有名单。
  const noList = await rendered({ ok: false, missing: [], installHint: 'DSH_PYTHON' });
  assert.equal(byTestId(noList, 'extract-deps-hint').length, 1);
  assert.doesNotMatch(textOf(one(noList, 'extract-deps-hint')), /\{modules\}/u, '占位符必须有值，不能漏在页面上');
});
