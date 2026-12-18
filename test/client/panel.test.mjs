import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { EcpanCloudPanel, grantNeedsAttention } from '../../src/client/panel.mjs';
import { en, translator, zh } from '../../src/client/locales.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const GRANT = Object.freeze({
  grantId: 'grant-1', callerId: 'iface:test', providerId: 'bot-1', botId: 'bot-1',
  cloudSubject: 'u-alpha', accountEpoch: 1, scopes: ['drive.read'],
  resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
  revision: 1, expiresAt: null, notBefore: null, enabled: true, migrationState: null,
});

function baseConfig(overrides = {}) {
  return {
    providerId: 'bot-1', enabled: false,
    domains: { drive: false, groups: false, collaboration: false, knowledge: false },
    personal: { mode: 'directOnly' }, groups: { authorizedGroupIds: [] }, ...overrides,
  };
}

function fakeRemote({ grants = [GRANT], account = {}, config = baseConfig(), providers, methods = {} } = {}) {
  const calls = [];
  const state = {
    config: structuredClone(config),
    grants: structuredClone(grants),
    account: {
      providerId: 'bot-1', botId: 'bot-1', cloudSubject: 'u-alpha', displayName: 'Account A', mobile: null,
      accountEpoch: 1, accountGeneration: 1, ready: true, error: null, ...account,
    },
  };
  const providerList = providers ?? [{ providerId: 'bot-1', connected: true, ready: state.account.ready }];
  const snapshot = (providerId = 'bot-1') => ({
    providerId, config: structuredClone(state.config), grants: structuredClone(state.grants),
    account: { ...state.account, providerId, botId: providerId },
  });
  const direct = {
    async status() {
      calls.push(['status']);
      return {
        contractVersion: 1, available: true,
        connection: { count: providerList.length, ready: providerList.filter((p) => p.ready).length, bots: providerList },
        transport: { available: true }, providers: providerList,
      };
    },
    async settingsGet(providerId) { calls.push(['settingsGet', providerId]); return snapshot(providerId); },
    async settingsSet(providerId, value) {
      calls.push(['settingsSet', providerId, value]); state.config = structuredClone(value); return snapshot(providerId);
    },
    async grantsCreate(providerId, value) {
      calls.push(['grantsCreate', providerId, value]);
      const grant = {
        ...value, grantId: 'grant-new', providerId, botId: providerId, cloudSubject: 'u-alpha', accountEpoch: 1,
        revision: 1, notBefore: null, enabled: false, migrationState: null,
      };
      state.grants.push(grant); return grant;
    },
    async grantsUpdate(providerId, grantId, patch, expectedRevision) {
      calls.push(['grantsUpdate', providerId, grantId, patch, expectedRevision]);
      const index = state.grants.findIndex((grant) => grant.grantId === grantId);
      const updated = { ...state.grants[index], ...patch, revision: state.grants[index].revision + 1 };
      state.grants[index] = updated; return updated;
    },
    async grantsRevoke(providerId, grantId, expectedRevision) {
      calls.push(['grantsRevoke', providerId, grantId, expectedRevision]);
      const index = state.grants.findIndex((grant) => grant.grantId === grantId);
      state.grants[index] = { ...state.grants[index], enabled: false, revision: state.grants[index].revision + 1 };
      return state.grants[index];
    },
    async grantsConfirm(providerId, grantId, expectedRevision, allowProviderMapping) {
      calls.push(['grantsConfirm', providerId, grantId, expectedRevision, allowProviderMapping]);
      const index = state.grants.findIndex((grant) => grant.grantId === grantId);
      const from = state.grants[index].providerId;
      const grant = {
        ...state.grants[index], providerId, botId: providerId, cloudSubject: 'u-alpha', accountEpoch: 1,
        enabled: true, migrationState: null, revision: state.grants[index].revision + 1,
      };
      state.grants[index] = grant;
      return { grant, providerMapping: from === providerId ? null : { from, to: providerId } };
    },
    // The two methods the removed 授权群 picker used. They stay on the Host (other
    // callers may use them); the panel must simply never call them again.
    async groupsSearch(providerId, keyword) {
      calls.push(['groupsSearch', providerId, keyword]);
      return { items: [{ userId: '456', groupId: '456', kind: 'group', name: `研发-${keyword}`, base: `研发-${keyword}`, label: `研发-${keyword}`, memberCount: 8, deptName: '8 人' }], hasMore: false };
    },
    async groupsResolve(providerId, ids) {
      calls.push(['groupsResolve', providerId, ids]);
      return ids.map((id) => ({ userId: id, groupId: id, kind: 'group', name: `群-${id}`, base: `群-${id}`, label: `群-${id}`, memberCount: null, deptName: null }));
    },
    ...methods,
  };
  // Match official ClientRemote: every unary endpoint resolves to RemoteResult,
  // and a Host business refusal is {ok:false,error}, not a rejected Promise.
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
  t.after(async () => {
    await TestRenderer.act(async () => { tree.unmount(); });
  });
  return tree;
}

function byTestId(tree, id) {
  // Composite Button and its native <button> receive the same props; interact
  // with the actual DOM-equivalent host node only.
  return tree.root.findAll((node) => typeof node.type === 'string' && node.props?.['data-testid'] === id);
}

function one(tree, id) {
  const matches = byTestId(tree, id);
  assert.equal(matches.length, 1, `expected one ${id}, got ${matches.length}`);
  return matches[0];
}

async function act(task) {
  await TestRenderer.act(async () => { await task(); });
  await TestRenderer.act(async () => { await Promise.resolve(); });
}

function panel(remote, locale = 'zh') {
  return React.createElement(EcpanCloudPanel, { remote, locale });
}

/** Text of a rendered node, without walking React's own (circular) fibers. */
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
}

test('Remote 缺失时只显示明确错误，不渲染配置或 Grant 假数据', async (t) => {
  const tree = await render(t, panel({}));
  assert.equal(one(tree, 'remote-missing').props.role, 'alert');
  assert.match(JSON.stringify(tree.toJSON()), /Host 未暴露云内容管理 Remote/u);
  assert.equal(byTestId(tree, 'config-enabled').length, 0);
  assert.equal(byTestId(tree, 'grant-add').length, 0);
});

test('mounted=false 时不读取会拒绝未授权访问的 Remote 属性', async (t) => {
  const remote = {};
  Object.defineProperty(remote, 'ecpanCloud', {
    get() { throw new Error('cannot get property "remote.ecpanCloud" without inject'); },
  });
  const tree = await render(t, React.createElement(EcpanCloudPanel, { remote, mounted: false, locale: 'zh' }));
  assert.equal(one(tree, 'remote-missing').props.role, 'alert');
  assert.match(JSON.stringify(tree.toJSON()), /Host 未暴露云内容管理 Remote/u);
});

test('面板加载账号与 Grant 的精确资源/修改次数', async (t) => {
  const { remote } = fakeRemote();
  const tree = await render(t, panel(remote));
  assert.equal(one(tree, 'account-name').children.join(''), 'Account A');
  assert.equal(one(tree, 'grant-row-grant-1').props['data-enabled'], true);
  const text = JSON.stringify(tree.toJSON());
  assert.match(text, /drive\.read/u);
  assert.match(text, /parentId：-2/u);
  assert.match(text, /修改次数/u);
});

/**
 * 「授权群」与「云盘群组空间」两个分区退场：前者只在策略面板里授权，后者就是
 * 「知识库来源」本身（`sourcesAdd` 在后台写同一份白名单）。总开关与四个内容域开关
 * 必须留下——它们是用户唯一能"关掉云访问"的路径。
 */
test('授权群与云盘空间白名单不再渲染，也不调用授权群搜索；总开关与四个内容域开关仍在', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  for (const id of ['group-query', 'group-disks', 'group-disk-input', 'group-disk-pick', 'group-disk-add',
    'groups-empty', 'group-feedback']) {
    assert.equal(byTestId(tree, id).length, 0, `${id} 必须不再出现`);
  }
  assert.equal(one(tree, 'config-enabled').props.checked, false);
  for (const domain of ['drive', 'groups', 'collaboration', 'knowledge']) {
    assert.equal(byTestId(tree, `config-domain-${domain}`).length, 1, `${domain} 域开关必须仍在`);
  }
  assert.equal(calls.some((call) => call[0] === 'groupsSearch' || call[0] === 'groupsResolve'), false);
  assert.equal(calls.some((call) => call[0] === 'settingsSet'), false, '不拨开关就不该写配置');
  // 账号卡、来源面板与开关卡片仍然在：删掉的是两个分区，不是这一页。
  assert.equal(byTestId(tree, 'account-card').length, 1);
  assert.equal(byTestId(tree, 'sources-panel').length, 1);
  assert.equal(byTestId(tree, 'config-form').length, 1);
});

test('开启总开关必须先确认，确认后才发送 settingsSet', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'config-enabled').props.onChange({ target: { checked: true } }));
  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  assert.equal(byTestId(tree, 'config-confirm').length, 1);
  assert.equal(calls.some((call) => call[0] === 'settingsSet'), false);
  await act(() => one(tree, 'config-confirm-save').props.onClick());
  const saved = calls.find((call) => call[0] === 'settingsSet');
  assert.equal(saved[2].enabled, true);
  assert.equal(saved[2].personal.mode, 'directOnly');
  assert.match(textOf(one(tree, 'config-feedback')), /云内容开关已保存/u);
});

test('只缩小范围不需确认；保存时原样带回授权群与云盘空间白名单', async (t) => {
  const { remote, calls } = fakeRemote({
    config: baseConfig({
      enabled: true,
      domains: { drive: false, groups: false, collaboration: false, knowledge: true },
      groups: { authorizedGroupIds: ['123'] },
      groupDisks: { authorizedSpaceIds: ['750780'] },
    }),
  });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'config-domain-knowledge').props.onChange({ target: { checked: false } }));
  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  assert.equal(byTestId(tree, 'config-confirm').length, 0, '从开到关是缩小范围，不需要确认');
  const saved = calls.find((call) => call[0] === 'settingsSet');
  assert.equal(saved[2].domains.knowledge, false);
  assert.equal(saved[2].enabled, true);
  // 分区删了，数据不能丢：两个白名单都原样写回。
  assert.deepEqual(saved[2].groups, { authorizedGroupIds: ['123'] });
  assert.deepEqual(saved[2].groupDisks, { authorizedSpaceIds: ['750780'] });
});

test('配置保存成功反馈在切换 provider 后不会残留到新页面', async (t) => {
  const { remote } = fakeRemote({
    providers: [
      { providerId: 'bot-1', connected: true, ready: true },
      { providerId: 'bot-2', connected: true, ready: true },
    ],
  });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'config-enabled').props.onChange({ target: { checked: true } }));
  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  await act(() => one(tree, 'config-confirm-save').props.onClick());
  assert.equal(byTestId(tree, 'config-feedback').length, 1);
  await act(() => one(tree, 'grant-edit-grant-1').props.onClick());
  await act(() => one(tree, 'provider-select').props.onChange({ target: { value: 'bot-2' } }));
  assert.equal(byTestId(tree, 'grant-editor').length, 0);
  assert.equal(byTestId(tree, 'config-feedback').length, 0);
});

test('Grant 区在默认折叠的排障区里，摘要给出条数', async (t) => {
  const { remote } = fakeRemote({ grants: [GRANT, { ...GRANT, grantId: 'grant-2', callerId: 'iface:two' }] });
  const tree = await render(t, panel(remote));
  const details = one(tree, 'grants-advanced');
  assert.equal(details.type, 'details', '排障区必须是原生 details，键盘可直接展开');
  assert.equal(details.props.open, undefined, '默认折叠');
  const summary = details.findAll((node) => node.type === 'summary')[0];
  assert.match(textOf(summary), /高级 \/ 排障/u);
  assert.match(textOf(summary), /插件访问授权（2 条）/u);
  // 没有待处理项时不出现徽标。
  assert.equal(byTestId(tree, 'grants-attention').length, 0);
  // 折叠不影响内容存在：授权行、编辑器入口都还在树里。
  assert.equal(byTestId(tree, 'grant-row-grant-1').length, 1);
  assert.equal(byTestId(tree, 'grant-add').length, 1);
});

test('折叠状态下也直接标出需要处理的授权（旧账号 / 待确认）', async (t) => {
  const legacy = { ...GRANT, grantId: 'grant-old', cloudSubject: null, enabled: false, migrationState: 'needs-account-confirmation' };
  const stale = { ...GRANT, grantId: 'grant-stale', accountEpoch: 0 };
  const { remote } = fakeRemote({ grants: [GRANT, legacy, stale] });
  const tree = await render(t, panel(remote));
  const badge = one(tree, 'grants-attention');
  assert.equal(badge.props['data-tone'], 'warning');
  assert.match(textOf(badge), /2 条需要处理/u);

  assert.equal(grantNeedsAttention(GRANT, { ready: true, providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1 }), false);
  assert.equal(grantNeedsAttention(legacy, { ready: true, providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1 }), true);
  assert.equal(grantNeedsAttention(stale, { ready: true, providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1 }), true);
  // 账号没就绪时不能把任何一条判成"旧账号"：那时没有可比对的当前批次。
  assert.equal(grantNeedsAttention(stale, { ready: false }), false);
});

test('只有一个账号时不渲染账号下拉；多 provider 时可切换并读取所选快照', async (t) => {
  const single = fakeRemote();
  const singleTree = await render(t, panel(single.remote));
  assert.equal(byTestId(singleTree, 'provider-select').length, 0, '只有一项的 select 只是噪音');
  assert.match(textOf(one(singleTree, 'account-card')), /bot-1/u, '账号标识仍在技术信息里');

  const { remote, calls } = fakeRemote({
    providers: [
      { providerId: 'bot-1', connected: true, ready: true },
      { providerId: 'bot-2', connected: true, ready: true },
    ],
  });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'provider-select').props.onChange({ target: { value: 'bot-2' } }));
  assert.equal(one(tree, 'provider-select').props.value, 'bot-2');
  assert.equal(calls.filter((call) => call[0] === 'settingsGet').at(-1)[1], 'bot-2');
});

test('编辑与冲突反馈中切换 provider：旧编辑器和提交入口不再出现', async (t) => {
  const first = { ...GRANT, grantId: 'grant-bot-1', callerId: 'iface:bot-1' };
  const second = { ...GRANT, grantId: 'grant-bot-2', callerId: 'iface:bot-2', providerId: 'bot-2', botId: 'bot-2' };
  const snapshots = Object.fromEntries(['bot-1', 'bot-2'].map((providerId) => [providerId, {
    providerId,
    config: baseConfig({ providerId }),
    grants: [providerId === 'bot-1' ? first : second],
    account: {
      providerId, botId: providerId, cloudSubject: 'u-alpha', displayName: `Account ${providerId}`,
      mobile: null, accountEpoch: 1, accountGeneration: 1, ready: true, error: null,
    },
  }]));
  const attemptedUpdates = [];
  const { remote } = fakeRemote({
    providers: [
      { providerId: 'bot-1', connected: true, ready: true },
      { providerId: 'bot-2', connected: true, ready: true },
    ],
    methods: {
      async settingsGet(providerId) { return snapshots[providerId]; },
      async grantsUpdate(...args) {
        attemptedUpdates.push(args);
        throw Object.assign(new Error('stale'), { code: 'GRANT_REVISION_MISMATCH' });
      },
    },
  });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-edit-grant-bot-1').props.onClick());
  assert.equal(one(tree, 'grant-caller').props.value, 'iface:bot-1');
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));
  assert.equal(byTestId(tree, 'cloud-failure').length, 1);
  assert.equal(byTestId(tree, 'grant-editor-error').length, 1);

  await act(() => one(tree, 'provider-select').props.onChange({ target: { value: 'bot-2' } }));
  assert.equal(one(tree, 'provider-select').props.value, 'bot-2');
  assert.equal(byTestId(tree, 'grant-editor').length, 0);
  assert.equal(byTestId(tree, 'grant-caller').length, 0);
  assert.equal(byTestId(tree, 'grant-submit').length, 0);
  assert.equal(byTestId(tree, 'grant-editor-error').length, 0);
  assert.equal(byTestId(tree, 'cloud-failure').length, 0);
  assert.equal(byTestId(tree, 'grant-feedback').length, 0);
  assert.equal(attemptedUpdates.length, 1, '切换后不能再次提交旧草稿');
  assert.equal(byTestId(tree, 'grant-row-grant-bot-2').length, 1);
  await act(() => one(tree, 'grant-add').props.onClick());
  assert.equal(one(tree, 'grant-caller').props.value, '', '新建编辑器也不能继承旧 caller');
});

test('新建 Grant 编辑 caller/scope/资源后提交，始终 enabled=false', async (t) => {
  const { remote, calls } = fakeRemote({ grants: [] });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-add').props.onClick());
  await act(() => one(tree, 'grant-caller').props.onChange({ target: { value: 'plugin:new' } }));
  await act(() => one(tree, 'grant-scope-drive.read').props.onChange({ target: { checked: true } }));
  await act(() => one(tree, 'grant-resource-0-parent').props.onChange({ target: { value: 'folder-1' } }));
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));
  const created = calls.find((call) => call[0] === 'grantsCreate');
  assert.deepEqual(created, ['grantsCreate', 'bot-1', {
    callerId: 'plugin:new', scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: 'folder-1', recursive: false }], expiresAt: null, enabled: false,
  }]);
  assert.match(JSON.stringify(tree.toJSON()), /当前为停用状态/u);
});

test('新建时缺 scope 在浏览器侧拒绝，不发 Remote 写请求', async (t) => {
  const { remote, calls } = fakeRemote({ grants: [] });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-add').props.onClick());
  await act(() => one(tree, 'grant-caller').props.onChange({ target: { value: 'plugin:new' } }));
  await act(() => one(tree, 'grant-resource-0-parent').props.onChange({ target: { value: 'folder-1' } }));
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));
  assert.equal(calls.some((call) => call[0] === 'grantsCreate'), false);
  assert.match(JSON.stringify(tree.toJSON()), /请至少选择一项/u);
});

test('编辑 Grant 只发送白名单 patch 与 expectedRevision，不回写 caller/身份', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-edit-grant-1').props.onClick());
  assert.equal(one(tree, 'grant-caller').props.readOnly, true);
  await act(() => one(tree, 'grant-resource-0-parent').props.onChange({ target: { value: 'folder-new' } }));
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));
  const updated = calls.find((call) => call[0] === 'grantsUpdate');
  assert.deepEqual(updated, ['grantsUpdate', 'bot-1', 'grant-1', {
    scopes: ['drive.read'], resources: [{ kind: 'drive-root', parentId: 'folder-new', recursive: false }],
    expiresAt: null, enabled: true,
  }, 1]);
  assert.equal('callerId' in updated[3], false);
  assert.equal('cloudSubject' in updated[3], false);
});

test('revision 冲突显示专用文案，刷新后关闭旧编辑器并重新拉取', async (t) => {
  const { remote, calls } = fakeRemote({
    methods: {
      async grantsUpdate() { throw Object.assign(new Error('conflict'), { code: 'GRANT_REVISION_MISMATCH' }); },
    },
  });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-edit-grant-1').props.onClick());
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));
  assert.match(JSON.stringify(tree.toJSON()), /修改次数不一致/u);
  const before = calls.filter((call) => call[0] === 'settingsGet').length;
  await act(() => one(tree, 'grant-editor-refresh').props.onClick());
  assert.equal(byTestId(tree, 'grant-editor').length, 0);
  assert.equal(calls.filter((call) => call[0] === 'settingsGet').length > before, true);
});

test('停用撤权需要二次确认，并调用 grantsRevoke 携带当前 revision', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-toggle-grant-1').props.onClick());
  assert.equal(calls.some((call) => call[0] === 'grantsRevoke'), false);
  await act(() => one(tree, 'grant-confirm-toggle-grant-1').props.onClick());
  assert.deepEqual(calls.find((call) => call[0] === 'grantsRevoke'), ['grantsRevoke', 'bot-1', 'grant-1', 1]);
  assert.match(JSON.stringify(tree.toJSON()), /已停用撤权，修改次数 2/u);
});

test('启用已停用 Grant 通过 grantsUpdate(enabled:true) 并重新拉取', async (t) => {
  const { remote, calls } = fakeRemote({ grants: [{ ...GRANT, enabled: false }] });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-toggle-grant-1').props.onClick());
  await act(() => one(tree, 'grant-confirm-toggle-grant-1').props.onClick());
  assert.deepEqual(calls.find((call) => call[0] === 'grantsUpdate'), ['grantsUpdate', 'bot-1', 'grant-1', { enabled: true }, 1]);
  assert.equal(calls.filter((call) => call[0] === 'settingsGet').length >= 2, true);
});

test('账号未就绪时新建/编辑禁用，但既有 Grant 的停用撤权仍可用', async (t) => {
  const { remote, calls } = fakeRemote({
    account: { ready: false, cloudSubject: null, displayName: null, accountEpoch: null, error: { code: 'ecpan-cloud-unavailable', reason: 'not-ready' } },
    providers: [{ providerId: 'bot-1', connected: true, ready: false }],
  });
  const tree = await render(t, panel(remote));
  assert.equal(one(tree, 'grant-add').props.disabled, true);
  assert.equal(one(tree, 'grant-edit-grant-1').props.disabled, true);
  await act(() => one(tree, 'grant-toggle-grant-1').props.onClick());
  await act(() => one(tree, 'grant-confirm-toggle-grant-1').props.onClick());
  assert.equal(calls.some((call) => call[0] === 'grantsRevoke'), true);
});

test('旧登录批次不能编辑或启用，只能撤权并显示原因', async (t) => {
  const { remote } = fakeRemote({ account: { accountEpoch: 2, accountGeneration: 2 } });
  const tree = await render(t, panel(remote));
  assert.equal(one(tree, 'grant-edit-grant-1').props.disabled, true);
  assert.equal(one(tree, 'grant-toggle-grant-1').props.disabled, false, '当前 enabled=true 时按钮是撤权');
  assert.match(JSON.stringify(tree.toJSON()), /旧账号或旧登录批次/u);
});

test('过期 Grant 的启用按钮禁用并提示先延长有效期', async (t) => {
  const { remote } = fakeRemote({ grants: [{ ...GRANT, enabled: false, expiresAt: '2020-01-01T00:00:00.000Z' }] });
  const tree = await render(t, panel(remote));
  assert.equal(one(tree, 'grant-toggle-grant-1').props.disabled, true);
  assert.match(JSON.stringify(tree.toJSON()), /已过期的授权不能直接启用/u);
});

test('旧 Grant 跨 provider 确认必须显式勾选映射，调用 grantsConfirm', async (t) => {
  const legacy = {
    ...GRANT, grantId: 'grant-old', callerId: 'iface:legacy', providerId: 'ecpan_old', botId: 'ecpan_old',
    cloudSubject: null, enabled: false, migrationState: 'needs-account-confirmation',
  };
  const { remote, calls } = fakeRemote({ grants: [legacy] });
  const tree = await render(t, panel(remote));
  assert.equal(one(tree, 'grant-confirm-grant-old').props.disabled, true);
  await act(() => one(tree, 'grant-confirm-mapping-grant-old').props.onChange({ target: { checked: true } }));
  await act(() => one(tree, 'grant-confirm-grant-old').props.onClick());
  assert.deepEqual(calls.find((call) => call[0] === 'grantsConfirm'), ['grantsConfirm', 'bot-1', 'grant-old', 1, true]);
  assert.match(JSON.stringify(tree.toJSON()), /已确认到当前账号/u);
});

test('RemoteResult ok:false 的 GRANT_ACCOUNT_CHANGED 显示专用错误而非保存成功', async (t) => {
  const { remote } = fakeRemote({
    grants: [{ ...GRANT, enabled: false }],
    methods: { async grantsUpdate() { throw Object.assign(new Error('denied'), { code: 'GRANT_ACCOUNT_CHANGED' }); } },
  });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'grant-toggle-grant-1').props.onClick());
  await act(() => one(tree, 'grant-confirm-toggle-grant-1').props.onClick());
  assert.match(JSON.stringify(tree.toJSON()), /属于其他账号或旧登录批次/u);
  assert.equal(byTestId(tree, 'grant-feedback').length, 0);
  assert.equal(translator('zh')('errorProviderMismatch').includes('provider/机器人'), true);
});

test('中英文 UI 字典键完全一致，未知语言回落中文', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.equal(translator('zh-CN')('spacePageTitle'), '云空间');
  assert.equal(translator('en-US')('spacePageTitle'), 'Cloud Space');
  assert.equal(translator('fr')('spacePageTitle'), '云空间');
  assert.equal(translator('zh')('revision', { revision: 7 }), '修改次数 7');
  // 已删除的分区文案不得留在字典里：它们是没人渲染的翻译面。
  for (const removed of ['groupsTitle', 'groupDisksTitle', 'groupSearchLabel', 'sourcesAdvanced', 'title', 'description']) {
    assert.equal(Object.hasOwn(zh, removed), false, `${removed} 应随表单一起删除`);
    assert.equal(Object.hasOwn(en, removed), false, `${removed} 应随表单一起删除`);
  }
});
