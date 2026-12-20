import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Context } from '@deepseek-ai/cordis';
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway';
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client';
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol';
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';

import { EcpanCloudPanel } from '../src/client/panel.mjs';
import { TYPERT_REMOTE } from '../src/client/remote-contribution.mjs';
import { ECPAN_CLOUD_REMOTE_METHODS } from '../src/remote.mjs';
import { createFakeChannel, createFakeClient, removeDir, tempDir } from './helpers.mjs';

const cloudPlugin = process.env.ECPAN_CLOUD_TEST_BUILT === '1'
  ? await import('../lib/index.js')
  : await import('../src/index.mjs');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function bot(id, channel) {
  return {
    botId: id, satoriId: `satori-${id}`, ready: true,
    identity: { accountId: 'u-alpha', displayName: 'Account A' }, channel,
  };
}

function connectedClient() {
  const first = createFakeChannel({ accountId: 'u-alpha' });
  first.searchGroups = async (keyword) => ({
    groups: [{ groupId: '456', name: `研发-${keyword}`, memberCount: 8 }], hasMore: false,
  });
  first.groupInfo = async (id) => ({ groupId: id, name: `群-${id}` });
  return createFakeClient({ bots: [bot('bot-1', first), bot('bot-2', createFakeChannel({ accountId: 'u-alpha' }))] });
}

function draft(overrides = {}) {
  return {
    callerId: 'iface:e2e', scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }], enabled: false,
    ...overrides,
  };
}

/**
 * Real Cordis + TypertRegistry + TypertGatewayService + ClientRemote. The only
 * adapter is an in-process Connection that invokes the Gateway's own /api RPC
 * interceptor, so parameter codecs, RemoteError projection and result envelopes
 * are the production implementations rather than test reimplementations.
 */
async function createRemoteHarness(t) {
  const dir = await tempDir('remote-e2e-');
  const host = new Context();
  const client = new Context();
  const ecpanClient = connectedClient();
  t.after(async () => {
    await client.fiber.dispose();
    await host.fiber.dispose();
    await removeDir(dir);
  });

  new TypertRegistry(host);
  host.provide('ecpanClient', ecpanClient);
  host.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) });
  let dispatch;
  host.provide('connection', {
    rpc: {
      intercept(route, claims, handler) {
        assert.equal(route, '/api');
        dispatch = (endpoint, payload, signal, peer) => {
          assert.equal(claims(endpoint), true);
          return handler(endpoint, payload, signal, peer);
        };
        return () => {};
      },
    },
  });
  new TypertGatewayService(host, {
    websocketHeartbeatIntervalMs: 2000,
    streamInboxBytes: 262144,
    streamOutboxBytes: 1048576,
    websocketCompression: 'deflate',
  });
  await host.plugin(cloudPlugin, { dataDir: dir, watchConnection: false });
  for (let turn = 0; dispatch === undefined && turn < 20; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(typeof dispatch, 'function');

  const peerLifetime = new AbortController();
  t.after(() => { peerLifetime.abort(); });
  const peer = Object.freeze({ principal: Object.freeze({ kind: 'owner' }), signal: peerLifetime.signal, interactions: 'none' });

  new TypertRegistry(client);
  client.provide('connection', {
    interactions: 'none', isLoopback: true, generation: { getSnapshot: () => undefined },
    rpc: {
      call(route, endpoint, payload, signal) {
        assert.equal(route, '/api');
        return dispatch(endpoint, payload, signal, peer);
      },
      open() { throw new Error('This test must not open a Remote stream.'); },
    },
    openWebSocket() { throw new Error('This test must not open a WebSocket.'); },
  });
  await client.plugin(clientGateway);
  await client.remote.$mount(TYPERT_REMOTE);
  return { host, client, remote: client.remote, ecpanClient };
}

function success(result) {
  assert.equal(result?.ok, true, result?.error?.message);
  return result.value;
}

function byTestId(tree, id) {
  return tree.root.findAll((node) => typeof node.type === 'string' && node.props?.['data-testid'] === id);
}

function one(tree, id) {
  const found = byTestId(tree, id);
  assert.equal(found.length, 1, `expected one ${id}, got ${found.length}`);
  return found[0];
}

async function act(task) {
  await TestRenderer.act(async () => {
    await task();
    // Initial load is status → settingsGet; mutations then refresh a snapshot.
    // Give each real in-process RPC/filesystem step a macrotask boundary.
    for (let turn = 0; turn < 5; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
}

async function waitUntil(probe, message) {
  for (let turn = 0; turn < 50; turn += 1) {
    if (probe()) return;
    await TestRenderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  assert.fail(message());
}

// 端点数量会随面板能力增长，标题不写死数字：这类计数一旦过期，测试名字就开始撒谎。
test('真实 Typert/Gateway：全部端点可调，管理读写到达 Host store', async (t) => {
  const { host, remote } = await createRemoteHarness(t);
  assert.deepEqual(remoteMethods(host.ecpanCloud).map((marker) => marker.method), ECPAN_CLOUD_REMOTE_METHODS);
  assert.ok(remoteMethods(host.ecpanCloud).every((marker) => marker.invocation.kind === 'direct'));

  const status = success(await remote.ecpanCloud.status());
  assert.equal(status.providers.filter((provider) => provider.ready).length, 2);
  assert.equal(success(await remote.ecpanCloud.settingsGet('bot-1')).config.enabled, false);
  assert.equal(success(await remote.ecpanCloud.account('bot-1')).cloudSubject, 'u-alpha');
  const configured = success(await remote.ecpanCloud.settingsSet('bot-1', {
    enabled: true,
    domains: { drive: true, groups: true },
    groups: { authorizedGroupIds: ['g456'] },
    // `groupDisks` 必须在结果 codec 里声明：否则它会在浏览器侧被剥掉，面板下一次
    // 保存配置就会把 `sourcesAdd` 写入的授权空间静默清空。
    groupDisks: { authorizedSpaceIds: ['750780'] },
  }));
  assert.equal(configured.config.enabled, true);
  assert.deepEqual(configured.config.groups.authorizedGroupIds, ['456']);
  assert.deepEqual(configured.config.groupDisks.authorizedSpaceIds, ['750780']);
  assert.equal(host.ecpanCloud.settings.get('bot-1').domains.drive, true);

  const grant = success(await remote.ecpanCloud.grantsCreate('bot-1', draft()));
  assert.equal(grant.enabled, false);
  assert.equal(host.ecpanCloud.grants.get(grant.grantId).cloudSubject, 'u-alpha');
  const enabled = success(await remote.ecpanCloud.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 1));
  assert.equal(enabled.revision, 2);
  assert.equal(success(await remote.ecpanCloud.grantsList('bot-1')).grants[0].enabled, true);
  const revoked = success(await remote.ecpanCloud.grantsRevoke('bot-1', grant.grantId, 2));
  assert.equal(revoked.enabled, false);
  const confirmed = success(await remote.ecpanCloud.grantsConfirm('bot-1', grant.grantId, 3, false));
  assert.equal(confirmed.grant.enabled, true);
  assert.equal(confirmed.providerMapping, null);

  const found = success(await remote.ecpanCloud.groupsSearch('bot-1', '云'));
  assert.equal(found.items[0].userId, '456');
  const resolved = success(await remote.ecpanCloud.groupsResolve('bot-1', ['456']));
  assert.equal(resolved[0].name, '群-456');

  // 「知识库来源」：一次调用 = 白名单 + 后台 Grant + 启用；列表只投影坐标与生效状态；
  // 删除只撤本插件那张 Grant，并在空间无其它来源时收回白名单条目。
  const addedSource = success(await remote.ecpanCloud.sourcesAdd('bot-1', { spaceId: '750781' }));
  assert.equal(addedSource.created, true);
  assert.equal(addedSource.spaceId, '750781');
  assert.equal(addedSource.dirId, null);
  assert.equal(addedSource.sourceId, addedSource.grantId);
  assert.equal(host.ecpanCloud.grants.get(addedSource.grantId).callerId, 'iface:ecpan-cloud:kb');
  assert.equal(host.ecpanCloud.grants.get(addedSource.grantId).enabled, true);
  assert.deepEqual(host.ecpanCloud.settings.get('bot-1').groupDisks.authorizedSpaceIds,
    ['750780', '750781']);
  const listedSources = success(await remote.ecpanCloud.sourcesList('bot-1'));
  assert.deepEqual(listedSources.map((source) => [source.spaceId, source.dirId, source.enabled]),
    [['750781', null, true]]);
  const removedSource = success(await remote.ecpanCloud.sourcesRemove('bot-1', addedSource.sourceId));
  assert.equal(removedSource.removed, true);
  assert.equal(removedSource.spaceUnlisted, true);
  assert.equal(host.ecpanCloud.grants.get(addedSource.grantId).enabled, false);
  assert.deepEqual(host.ecpanCloud.settings.get('bot-1').groupDisks.authorizedSpaceIds, ['750780']);

  // 面板的「手工全量」按钮：这是一个**真的会被点**的入口，所以它的失败必须是可读的码，
  // 而不是 `gateway/internal`。这个 Host 没有任何云盘群组空间的 Grant，抓取在发起网络
  // 请求之前就按名拒绝——正好用来证明 `KB_*` 码穿过 Gateway 仍然是码。
  const fullSync = await remote.ecpanCloud.kbIndexFull({});
  assert.equal(fullSync.ok, false, 'a full sync with nothing granted must not report success');
  assert.equal(fullSync.error.code, 'KB_INDEX_ROOT_UNAVAILABLE');
});

test('真实 Gateway 保留 revision/provider/账号/兼容业务码，Host 本地仍抛 CloudError', async (t) => {
  const { host, remote, ecpanClient } = await createRemoteHarness(t);
  const grant = success(await remote.ecpanCloud.grantsCreate('bot-1', draft()));

  const conflict = await remote.ecpanCloud.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 99);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'GRANT_REVISION_MISMATCH');
  assert.notEqual(conflict.error.code, 'gateway/internal');

  const crossProvider = await remote.ecpanCloud.grantsUpdate('bot-2', grant.grantId, { enabled: true }, 1);
  assert.equal(crossProvider.ok, false);
  assert.equal(crossProvider.error.code, 'GRANT_PROVIDER_MISMATCH');
  assert.equal(crossProvider.error.details.reason, 'provider-mismatch');

  const rebind = await remote.ecpanCloud.grantsConfirm('bot-2', grant.grantId, 1, true);
  assert.equal(rebind.ok, false);
  assert.equal(rebind.error.code, 'GRANT_PROVIDER_IMMUTABLE');
  assert.equal(rebind.error.details.reason, 'provider-rebind-forbidden');

  const incompatible = await remote.ecpanCloud.grantsCreate('bot-1', draft({ scopes: ['groups.read'] }));
  assert.equal(incompatible.ok, false);
  assert.equal(incompatible.error.code, 'INVALID_GRANT');
  assert.equal(incompatible.error.details.reason, 'SCOPE_RESOURCE_MISMATCH');

  ecpanClient.setBot('bot-1', {
    identity: { accountId: 'u-beta', displayName: 'Account B' },
    channel: createFakeChannel({ accountId: 'u-beta' }),
  });
  success(await remote.ecpanCloud.account('bot-1'));
  ecpanClient.setBot('bot-1', {
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel: createFakeChannel({ accountId: 'u-alpha' }),
  });
  const stale = await remote.ecpanCloud.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 1);
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'GRANT_ACCOUNT_CHANGED');
  assert.equal(stale.error.details.reason, 'account-epoch-changed');
  assert.equal(host.ecpanCloud.grants.get(grant.grantId).enabled, false);
  assert.equal(host.ecpanCloud.grants.get(grant.grantId).revision, 1);

  await assert.rejects(
    host.ecpanCloud.grantsUpdate('bot-1', grant.grantId, { enabled: false }, 99),
    (error) => error.code === 'GRANT_REVISION_MISMATCH'
      && error.name === 'CloudError' && error.isDSHRemoteError !== true,
  );
});

test('真实 ClientRemote 面板：配置、新建、启用、冲突失败与撤权均写回 Host', async (t) => {
  const { host, remote } = await createRemoteHarness(t);
  let tree;
  await act(() => { tree = TestRenderer.create(React.createElement(EcpanCloudPanel, { remote, locale: 'zh' })); });
  t.after(async () => { await TestRenderer.act(async () => { tree.unmount(); }); });
  assert.equal(byTestId(tree, 'remote-missing').length, 0);
  await waitUntil(() => byTestId(tree, 'grants-empty').length === 1 || byTestId(tree, 'cloud-load-error').length === 1,
    () => `initial load timed out: ${JSON.stringify(tree.toJSON())}`);
  assert.equal(byTestId(tree, 'grants-empty').length, 1, JSON.stringify(tree.toJSON()));

  await act(() => one(tree, 'config-enabled').props.onChange({ target: { checked: true } }));
  await act(() => one(tree, 'config-form').props.onSubmit({ preventDefault() {} }));
  await act(() => one(tree, 'config-confirm-save').props.onClick());
  await waitUntil(() => host.ecpanCloud.settings.get('bot-1').enabled === true || byTestId(tree, 'config-feedback').length === 1,
    () => `config save timed out: ${JSON.stringify(tree.toJSON())}`);
  assert.equal(host.ecpanCloud.settings.get('bot-1').enabled, true, JSON.stringify(tree.toJSON()));

  await act(() => one(tree, 'grant-add').props.onClick());
  await act(() => one(tree, 'grant-caller').props.onChange({ target: { value: 'iface:e2e' } }));
  await act(() => one(tree, 'grant-scope-drive.read').props.onChange({ target: { checked: true } }));
  await act(() => one(tree, 'grant-resource-0-parent').props.onChange({ target: { value: '-2' } }));
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));
  await waitUntil(() => host.ecpanCloud.grants.list().length === 1 || byTestId(tree, 'grant-editor-error').length === 1,
    () => `Grant create timed out: ${JSON.stringify(tree.toJSON())}`);
  const [created] = host.ecpanCloud.grants.list();
  assert.equal(created.callerId, 'iface:e2e');
  assert.equal(created.enabled, false);
  assert.equal(byTestId(tree, `grant-row-${created.grantId}`).length, 1);

  await act(() => one(tree, `grant-toggle-${created.grantId}`).props.onClick());
  await act(() => one(tree, `grant-confirm-toggle-${created.grantId}`).props.onClick());
  await waitUntil(() => host.ecpanCloud.grants.get(created.grantId).revision >= 2 || byTestId(tree, 'cloud-failure').length === 1,
    () => `Grant enable timed out: ${JSON.stringify(tree.toJSON())}`);
  assert.equal(host.ecpanCloud.grants.get(created.grantId).enabled, true);
  assert.equal(host.ecpanCloud.grants.get(created.grantId).revision, 2);

  await act(() => one(tree, `grant-edit-${created.grantId}`).props.onClick());
  // A separate Host operation advances the revision after the editor opened.
  await host.ecpanCloud.grants.update(created.grantId, { expiresAt: null }, { expectedRevision: 2 });
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));
  await waitUntil(() => byTestId(tree, 'grant-editor-error').length === 1,
    () => `Grant conflict was not shown: ${JSON.stringify(tree.toJSON())}`);
  assert.equal(byTestId(tree, 'grant-editor-error').length, 1);
  assert.match(JSON.stringify(tree.toJSON()), /修改次数不一致/u);
  assert.equal(byTestId(tree, 'grant-feedback').length, 0, 'ok:false 不能显示保存成功');
  assert.equal(host.ecpanCloud.grants.get(created.grantId).revision, 3);

  await act(() => one(tree, 'grant-editor-refresh').props.onClick());
  await waitUntil(() => byTestId(tree, 'grant-editor').length === 0 && byTestId(tree, 'cloud-failure').length === 0,
    () => `Conflict refresh timed out: ${JSON.stringify(tree.toJSON())}`);
  await act(() => one(tree, `grant-toggle-${created.grantId}`).props.onClick());
  await act(() => one(tree, `grant-confirm-toggle-${created.grantId}`).props.onClick());
  await waitUntil(() => host.ecpanCloud.grants.get(created.grantId).revision >= 4 || byTestId(tree, 'cloud-failure').length === 1,
    () => `Grant revoke timed out: ${JSON.stringify(tree.toJSON())}`);
  assert.equal(host.ecpanCloud.grants.get(created.grantId).enabled, false);
  assert.equal(host.ecpanCloud.grants.get(created.grantId).revision, 4);
});

test('真实 ClientRemote 面板：编辑中切换 provider 会关闭旧草稿且不能提交', async (t) => {
  const { host, remote } = await createRemoteHarness(t);
  const grant = success(await remote.ecpanCloud.grantsCreate('bot-1', draft()));
  let tree;
  await act(() => { tree = TestRenderer.create(React.createElement(EcpanCloudPanel, { remote, locale: 'zh' })); });
  t.after(async () => { await TestRenderer.act(async () => { tree.unmount(); }); });
  await waitUntil(() => byTestId(tree, `grant-edit-${grant.grantId}`).length === 1 || byTestId(tree, 'cloud-load-error').length === 1,
    () => `initial Grant load timed out: ${JSON.stringify(tree.toJSON())}`);
  await act(() => one(tree, `grant-edit-${grant.grantId}`).props.onClick());
  assert.equal(one(tree, 'grant-caller').props.value, 'iface:e2e');

  await act(() => one(tree, 'provider-select').props.onChange({ target: { value: 'bot-2' } }));
  await waitUntil(() => one(tree, 'provider-select').props.value === 'bot-2' && byTestId(tree, 'grant-add').length === 1,
    () => `provider switch timed out: ${JSON.stringify(tree.toJSON())}`);
  assert.equal(byTestId(tree, 'grant-editor').length, 0);
  assert.equal(byTestId(tree, 'grant-caller').length, 0);
  assert.equal(byTestId(tree, 'grant-submit').length, 0);
  assert.equal(byTestId(tree, 'cloud-failure').length, 0);
  assert.equal(host.ecpanCloud.grants.get(grant.grantId).revision, 1);
  assert.equal(host.ecpanCloud.grants.get(grant.grantId).providerId, 'bot-1');
});
