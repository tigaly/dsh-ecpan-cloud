import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { EcpanCloudPanel } from '../../src/client/panel.mjs';
import { TYPERT_REMOTE } from '../../src/client/remote-contribution.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 「从列表选择云盘群组空间」这一条交互。
 *
 * 为什么单独一个文件：`panel.test.mjs` 的 440 条基线已经覆盖了 Grant/配置/授权群，
 * 而这里要钉住的是一个此前根本不存在的入口——云盘群组空间只能手敲数字 id。没有列表时，
 * 真实用户不知道那个数字，功能等于不可用。所以这些断言都围绕"列表真的被读到、选中真的
 * 进了白名单、重复点击真的不重复、失败真的只露 code"这四件事，而不是渲染细节。
 *
 * harness 与 `panel.test.mjs` 的 `fakeRemote`/`render`/`byTestId`/`one` 保持同形（拷最小
 * 版而不是改基线文件）：`fakeRemote` 里 `methods` 最后展开，`groupDisksList` 由本文件注入。
 */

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
    personal: { mode: 'directOnly' }, groups: { authorizedGroupIds: [] },
    groupDisks: { authorizedSpaceIds: [] }, ...overrides,
  };
}

function fakeRemote({ grants = [GRANT], config = baseConfig(), methods = {} } = {}) {
  const calls = [];
  const state = {
    config: structuredClone(config),
    grants: structuredClone(grants),
  };
  const snapshot = (providerId = 'bot-1') => ({
    providerId, config: structuredClone(state.config), grants: structuredClone(state.grants),
    account: {
      providerId, botId: providerId, cloudSubject: 'u-alpha', displayName: 'Account A', mobile: null,
      accountEpoch: 1, accountGeneration: 1, ready: true, error: null,
    },
  });
  const providerList = [{ providerId: 'bot-1', connected: true, ready: true }];
  const direct = {
    async status() {
      calls.push(['status']);
      return {
        contractVersion: 1, available: true,
        connection: { count: 1, ready: 1, bots: providerList },
        transport: { available: true }, providers: providerList,
      };
    },
    async settingsGet(providerId) { calls.push(['settingsGet', providerId]); return snapshot(providerId); },
    async settingsSet(providerId, value) {
      calls.push(['settingsSet', providerId, value]);
      state.config = structuredClone(value); return snapshot(providerId);
    },
    ...methods,
  };
  // 与官方 ClientRemote 同形：每个 unary 端点返回 RemoteResult，Host 业务拒绝是
  // {ok:false,error}，而不是 reject 的 Promise。
  const cloud = Object.fromEntries(Object.entries(direct).map(([name, method]) => [name, async (...args) => {
    try { return { ok: true, value: await method(...args) }; }
    catch (error) { return { ok: false, error }; }
  }]));
  return { remote: { ecpanCloud: cloud }, calls };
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

async function settle(ms = 0) {
  await act(() => new Promise((resolve) => { setTimeout(resolve, ms); }));
}

function panel(remote) {
  return React.createElement(EcpanCloudPanel, { remote, locale: 'zh' });
}

function spaceCalls(calls) {
  return calls.filter((call) => call[0] === 'groupDisksList');
}

test('点击「从列表选择」只调一次 groupDisksList，并按「名称 · id」展示列表', async (t) => {
  let release;
  const { remote, calls } = fakeRemote({
    methods: {
      groupDisksList: (providerId) => {
        calls.push(['groupDisksList', providerId]);
        return new Promise((resolve) => { release = resolve; });
      },
    },
  });
  const tree = await render(t, panel(remote));
  assert.equal(byTestId(tree, 'group-disk-pick').length, 1, '必须存在「从列表选择」入口');

  await act(() => one(tree, 'group-disk-pick').props.onClick());
  assert.equal(spaceCalls(calls).length, 1, '一次点击只发一次列表读取');
  assert.deepEqual(spaceCalls(calls)[0], ['groupDisksList', 'bot-1']);
  // 读取中必须有可见状态：否则 108 个空间的一次枚举看起来像"点了没反应"。
  assert.equal(one(tree, 'group-disk-picker-loading').props.role, 'status');
  assert.equal(one(tree, 'group-disk-pick').props['aria-busy'], true);

  release([{ spaceId: '750780', name: '研发空间' }, { spaceId: '750781', name: '测试空间' }]);
  await settle();
  assert.equal(byTestId(tree, 'group-disk-picker-loading').length, 0);
  for (const id of ['750780', '750781']) assert.equal(byTestId(tree, `group-disk-option-${id}`).length, 1);
  const text = JSON.stringify(tree.toJSON());
  assert.match(text, /研发空间 · /u);
  assert.match(text, /750780/u);
  assert.match(text, /测试空间 · /u);
});

test('选择一项后白名单多出该 id，再点同一项只提示重复且不重复添加', async (t) => {
  const { remote, calls } = fakeRemote({
    methods: {
      groupDisksList: async (providerId) => {
        calls.push(['groupDisksList', providerId]);
        return [{ spaceId: '750780', name: '研发空间' }];
      },
    },
  });
  const tree = await render(t, panel(remote));
  assert.equal(byTestId(tree, 'group-disks-empty').length, 1);

  await act(() => one(tree, 'group-disk-pick').props.onClick());
  await settle();
  await act(() => one(tree, 'group-disk-option-750780').props.onClick());
  assert.equal(one(tree, 'group-disk-remove-750780').props['aria-label'], '移除空间 750780');
  assert.equal(byTestId(tree, 'group-disk-note').length, 0, '成功添加不刷提示');

  await act(() => one(tree, 'group-disk-option-750780').props.onClick());
  assert.equal(byTestId(tree, 'group-disk-remove-750780').length, 1, '同一空间只能出现一次');
  assert.equal(one(tree, 'group-disk-note').props['data-tone'], 'warning');
  assert.match(JSON.stringify(one(tree, 'group-disk-note').children), /已添加/u);

  // 白名单必须真的提交上去，否则 Grant 依旧过不了 GROUP_NOT_AUTHORIZED。
  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  const saved = calls.find((call) => call[0] === 'settingsSet');
  assert.deepEqual(saved[2].groupDisks, { authorizedSpaceIds: ['750780'] });
});

test('列表读取失败只显示稳定 code，不贴原始消息，白名单保持不变', async (t) => {
  const { remote, calls } = fakeRemote({
    methods: {
      groupDisksList: async (providerId) => {
        calls.push(['groupDisksList', providerId]);
        throw Object.assign(new Error('portal said: user 10055007 is not allowed here'), {
          code: 'ecpan-cloud-transport-unavailable',
        });
      },
    },
  });
  const tree = await render(t, panel(remote));
  await act(() => one(tree, 'group-disk-pick').props.onClick());
  await settle();

  const failure = one(tree, 'group-disk-picker-error');
  assert.equal(failure.props.role, 'alert');
  const rendered = JSON.stringify(tree.toJSON());
  assert.match(rendered, /ECPAN-CLOUD-TRANSPORT-UNAVAILABLE/u, '失败必须露出稳定 code');
  assert.doesNotMatch(rendered, /portal said/u, '原始消息不得贴进面板');
  assert.equal(byTestId(tree, 'group-disks-empty').length, 1, '失败不能改动白名单');
  assert.equal(calls.some((call) => call[0] === 'settingsSet'), false);
  // 手输框仍在：列表读不出来时，知道 id 的人必须还能授权。
  assert.equal(byTestId(tree, 'group-disk-input').length, 1);
});

test('列表为空与 Host 没有该方法时都有可见状态，不是静默无声', async (t) => {
  const { remote: withEmpty } = fakeRemote({ methods: { groupDisksList: async () => [] } });
  const emptyTree = await render(t, panel(withEmpty));
  await act(() => one(emptyTree, 'group-disk-pick').props.onClick());
  await settle();
  assert.equal(byTestId(emptyTree, 'group-disk-picker-empty').length, 1);

  // 老 Host 没有 groupDisksList：点开要落到具名失败（稳定 code），而不是静默无声。
  const { remote: withoutMethod } = fakeRemote();
  const tree = await render(t, panel(withoutMethod));
  await act(() => one(tree, 'group-disk-pick').props.onClick());
  await settle();
  assert.equal(one(tree, 'group-disk-picker-error').props.role, 'alert');
  assert.match(JSON.stringify(tree.toJSON()), /ECPAN_CLOUD_REMOTE_METHOD_MISSING/u);
});

/**
 * Host 的实际返回值必须能通过**声明的** Client codec。
 *
 * 上面三条用的是假 remote，绕过了 Gateway 的 codec；而真实链路上，`management.mjs`
 * 返回的形状要由 `remote-contribution.mjs` 里的 `groupDisksList` result codec 解出来。
 * 两边任何一边单方面改变（多一个字段、少一个 `.array()`）都会在这里断掉，而不是等到
 * 用户在面板上看到 `ok:false`。
 */
test('Host 返回的白名单形状通过声明的 Client codec，非法形状被拒', () => {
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
