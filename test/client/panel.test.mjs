import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { EcpanCloudPanel } from '../../src/client/panel.mjs';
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

async function typeGroup(tree, value) {
  await act(() => one(tree, 'group-query').props.onChange({ target: { value } }));
}

function groupSearchCalls(calls) {
  return calls.filter((call) => call[0] === 'groupsSearch');
}

function styleText(tree) {
  return tree.root.findAll((node) => node.type === 'style')[0]?.props?.children ?? '';
}

function cssRule(css, selector) {
  const found = [...css.matchAll(/([^{}]+)\{([^}]*)\}/gu)].find(([, selectors]) => (
    selectors.split(',').some((part) => part.trim() === selector)
  ));
  assert.ok(found, `缺少 CSS 规则 ${selector}`);
  return found[2];
}

function cssDeclaration(body, name) {
  const declaration = body.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}:`));
  return declaration?.slice(name.length + 1).trim();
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

test('面板加载账号、四个内容域与 Grant 的精确资源/修改次数', async (t) => {
  const { remote } = fakeRemote();
  const tree = await render(t, panel(remote));
  assert.equal(one(tree, 'account-name').children.join(''), 'Account A');
  assert.equal(one(tree, 'config-enabled').props.checked, false);
  for (const domain of ['drive', 'groups', 'collaboration', 'knowledge']) assert.equal(byTestId(tree, `config-domain-${domain}`).length, 1);
  assert.equal(one(tree, 'grant-row-grant-1').props['data-enabled'], true);
  const text = JSON.stringify(tree.toJSON());
  assert.match(text, /drive\.read/u);
  assert.match(text, /parentId：-2/u);
  assert.match(text, /修改次数/u);
});

test('多 provider 切换会读取所选 provider 的快照', async (t) => {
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
  assert.equal(byTestId(tree, 'config-feedback').length, 0);
  assert.equal(attemptedUpdates.length, 1, '切换后不能再次提交旧草稿');
  assert.equal(byTestId(tree, 'grant-row-grant-bot-2').length, 1);
  await act(() => one(tree, 'grant-add').props.onClick());
  assert.equal(one(tree, 'grant-caller').props.value, '', '新建编辑器也不能继承旧 caller');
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
  assert.match(JSON.stringify(tree.toJSON()), /云内容与授权群设置已保存/u);
});

test('云盘群组空间白名单：手输数字 id 进 groupDisks，g 前缀被拒，IM 群列表保持独立', async (t) => {
  // 这条覆盖一个真实缺口：面板曾经能在 Grant 里选 group-disk 资源，却没有任何地方授权那个
  // 空间，于是 evaluateCloudAccess 永远答 GROUP_NOT_AUTHORIZED；客户端 normalizer 也不认识
  // groupDisks，面板一保存就把手改的授权抹掉。两者叠加等于"Grant 建得再对也读不到一个字"。
  const { remote, calls } = fakeRemote({
    config: baseConfig({
      enabled: true,
      domains: { drive: false, groups: false, collaboration: false, knowledge: true },
    }),
  });
  const tree = await render(t, panel(remote));

  assert.equal(byTestId(tree, 'group-disks-empty').length, 1, '默认是空列表，且要说明留空=不授权任何空间');
  // `g750780` 是 IM 群 id 的写法：同一个数字在这条线上不是云盘空间，必须被拒而不是归一。
  await act(() => one(tree, 'group-disk-input').props.onChange({ target: { value: 'g750780' } }));
  await act(() => one(tree, 'group-disk-add').props.onClick());
  assert.equal(byTestId(tree, 'group-disk-remove-750780').length, 0, 'g 前缀不得被接受');

  await act(() => one(tree, 'group-disk-input').props.onChange({ target: { value: ' 750780 ' } }));
  await act(() => one(tree, 'group-disk-add').props.onClick());
  assert.equal(one(tree, 'group-disk-remove-750780').props['aria-label'], '移除空间 750780');

  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  const saved = calls.find((call) => call[0] === 'settingsSet');
  assert.deepEqual(saved[2].groupDisks, { authorizedSpaceIds: ['750780'] },
    '空间授权必须真的提交上去，否则 Grant 永远过不了 GROUP_NOT_AUTHORIZED');
  assert.deepEqual(saved[2].groups, { authorizedGroupIds: [] }, 'IM 群白名单与空间白名单互不影响');
});

test('授权群输入即搜、结果添加、名称解析与移除，不再渲染搜索/添加按钮组', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  assert.equal(byTestId(tree, 'group-search').length, 0);
  assert.equal(byTestId(tree, 'group-add-id').length, 0);
  await typeGroup(tree, '  云  ');
  assert.equal(groupSearchCalls(calls).length, 0, '输入事件不应绕过 300ms 防抖立即发搜索');
  await waitFor(() => groupSearchCalls(calls).length === 1);
  await waitFor(() => byTestId(tree, 'group-hit-456').length === 1);
  assert.deepEqual(groupSearchCalls(calls)[0], ['groupsSearch', 'bot-1', '云']);
  assert.equal(byTestId(tree, 'group-hit-456').length, 1);
  await act(() => one(tree, 'group-hit-456').props.onClick());
  assert.equal(one(tree, 'group-remove-456').props['aria-label'], '移除授权群 研发-云');
  await act(() => one(tree, 'group-remove-456').props.onClick());
  assert.equal(byTestId(tree, 'groups-empty').length, 1);
});

test('授权群搜索框为白色语义层、灰色容器底衬并带 1px 清晰边框', async (t) => {
  const { remote } = fakeRemote();
  const tree = await render(t, panel(remote));
  const css = styleText(tree);
  const chips = cssRule(css, '.ecpan-cloud__chips');
  const input = cssRule(css, '.ecpan-cloud__search .ecpan-cloud__input');
  assert.equal(cssDeclaration(chips, 'background'), 'var(--dsw-alias-bg-module-platform)');
  assert.equal(cssDeclaration(input, 'background'), 'var(--dsw-alias-bg-layer-1)');
  assert.equal(cssDeclaration(input, 'border'), '1px solid var(--dsw-alias-border-l2)');
  assert.equal(cssDeclaration(cssRule(css, '.ecpan-cloud__chip'), 'background'), 'var(--dsw-alias-bg-layer-1)');
});

test('授权群连续键入按 300ms 防抖合并，清空/纯空白不搜索且立即清结果', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  await typeGroup(tree, '云');
  await typeGroup(tree, '云空');
  await typeGroup(tree, '  云空间  ');
  await settle(150);
  assert.equal(groupSearchCalls(calls).length, 0);
  await waitFor(() => groupSearchCalls(calls).length === 1);
  await settle(400);
  assert.equal(groupSearchCalls(calls).length, 1, '快速键入只应搜索最终关键字一次');
  assert.equal(groupSearchCalls(calls)[0][2], '云空间');
  assert.equal(byTestId(tree, 'group-hit-456').length, 1);

  await typeGroup(tree, '');
  assert.equal(byTestId(tree, 'group-hit-456').length, 0);
  await typeGroup(tree, '   ');
  await settle(400);
  assert.equal(groupSearchCalls(calls).length, 1, '空/纯空白输入不应再发搜索');
  assert.equal(byTestId(tree, 'group-feedback').length, 0, '空输入不应刷请先输入警告');
});

test('授权群乱序响应不会用旧关键字覆盖新结果，搜索中输入仍可编辑', async (t) => {
  const pending = new Map();
  const { remote } = fakeRemote({
    methods: {
      groupsSearch(providerId, keyword) {
        return new Promise((resolve) => { pending.set(keyword, resolve); });
      },
    },
  });
  const tree = await render(t, panel(remote));
  await typeGroup(tree, '旧');
  await waitFor(() => pending.has('旧'));
  assert.equal(one(tree, 'group-query').props.disabled, false);
  assert.equal(one(tree, 'group-query').props['aria-busy'], true);
  await typeGroup(tree, '新');
  await waitFor(() => pending.has('新'));

  pending.get('新')({ items: [{ userId: '456', base: '新群' }] });
  await settle();
  pending.get('旧')({ items: [{ userId: '999', base: '旧群' }] });
  await settle(50);
  assert.equal(byTestId(tree, 'group-hit-456').length, 1);
  assert.equal(byTestId(tree, 'group-hit-999').length, 0);
  assert.equal(one(tree, 'group-query').props['aria-busy'], undefined);
});

test('授权群中文输入法组合期不搜索，组合结束只搜索最终文本', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  const input = one(tree, 'group-query');
  await act(() => input.props.onCompositionStart({}));
  await typeGroup(tree, 'yun');
  await settle(400);
  assert.equal(groupSearchCalls(calls).length, 0);
  await act(() => input.props.onCompositionEnd({ target: { value: '云' } }));
  await waitFor(() => groupSearchCalls(calls).length === 1);
  assert.equal(groupSearchCalls(calls)[0][2], '云');
});

test('授权群保留 combobox 与 ↓/Enter/Escape，选择后清空不触发空搜索', async (t) => {
  const { remote, calls } = fakeRemote();
  const tree = await render(t, panel(remote));
  const input = one(tree, 'group-query');
  assert.equal(input.props.role, 'combobox');
  assert.equal(input.props['aria-autocomplete'], 'list');
  await typeGroup(tree, '云');
  await waitFor(() => byTestId(tree, 'group-hit-456').length === 1);
  await act(() => one(tree, 'group-query').props.onKeyDown({ key: 'Escape', preventDefault() {} }));
  assert.equal(byTestId(tree, 'group-hit-456').length, 0);

  await typeGroup(tree, '云');
  await waitFor(() => byTestId(tree, 'group-hit-456').length === 1);
  await act(() => one(tree, 'group-query').props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  await act(() => one(tree, 'group-query').props.onKeyDown({ key: 'Enter', preventDefault() {} }));
  assert.equal(byTestId(tree, 'group-remove-456').length, 1);
  assert.equal(one(tree, 'group-query').props.value, '');
  await settle(400);
  assert.equal(groupSearchCalls(calls).length, 2, '选择后的清空不应触发空搜索');
});

test('授权群只保留单输入框，裸 ID 不能绕过真实搜索命中添加', async (t) => {
  const { remote } = fakeRemote();
  const tree = await render(t, panel(remote));
  const searchRow = tree.root.findAll((node) => node.props?.className === 'ecpan-cloud__search')[0];
  assert.equal(searchRow.findAll((node) => node.type === 'input').length, 1);
  assert.equal(searchRow.findAll((node) => node.type === 'button').length, 0);
  assert.equal(one(tree, 'group-query').props.placeholder, '输入群名搜索');

  await typeGroup(tree, 'g123');
  await waitFor(() => byTestId(tree, 'group-hit-456').length === 1);
  await act(() => one(tree, 'group-query').props.onKeyDown({ key: 'Enter', preventDefault() {} }));
  assert.equal(byTestId(tree, 'group-remove-123').length, 0, '输入裸 ID 不得直接写入授权群');
  assert.equal(byTestId(tree, 'group-remove-456').length, 1, 'Enter 只能选择目录返回的真实命中');
});

test('仅缩小群边界不需开启确认，保存时发送完整授权群列表', async (t) => {
  const { remote, calls } = fakeRemote({ config: baseConfig({ enabled: true, groups: { authorizedGroupIds: ['123'] } }) });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'group-remove-123').props.onClick());
  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  const saved = calls.find((call) => call[0] === 'settingsSet');
  assert.deepEqual(saved[2].groups.authorizedGroupIds, []);
  assert.equal(byTestId(tree, 'config-confirm').length, 0);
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
  assert.equal(translator('zh-CN')('title'), '云空间内容与访问授权');
  assert.equal(translator('en-US')('title'), 'Cloud Space content and Grants');
  assert.equal(translator('fr')('title'), '云空间内容与访问授权');
  assert.equal(translator('zh')('revision', { revision: 7 }), '修改次数 7');
});
