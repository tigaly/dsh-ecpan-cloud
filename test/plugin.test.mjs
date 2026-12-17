import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';

import { installEcpanCloud, name, inject } from '../src/index.mjs';
import { apply } from '../src/index.mjs';
import {
  createFakeChannel,
  createFakeClient,
  createFakeTransport,
  createFakeCtx,
  disposeCtx,
  removeDir,
  serviceCall,
  tempDir,
} from './helpers.mjs';

function bot() {
  return {
    botId: 'bot-1',
    satoriId: 'satori-1',
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel: createFakeChannel({ accountId: 'u-alpha' }),
    ready: true,
  };
}

function ctxWith({ transport = createFakeTransport() } = {}) {
  const client = createFakeClient({ bots: [bot()] });
  const ctx = createFakeCtx({
    services: {
      ecpanClient: client,
      ...(transport ? { ecpanCloudTransport: transport } : {}),
    },
  });
  return { ctx, client, transport };
}

test('the plugin declares no hard injection, so a missing shared client cannot stop it loading', () => {
  assert.equal(name, 'ecpan-cloud');
  // 2026-12-17 契约变更（实测驱动）：原来写的是 ['ecpanClient']，结果是上游 IM 连接器
  // 没起来时整个插件 `pending`，连不依赖云连接的知识库开关/面板/卡片/工具注册也一起消失。
  // 现在改为零硬依赖：插件总能加载，云调用时才惰性 `ctx.get('ecpanClient')`，
  // 拿不到就返回具名 `ecpan-cloud-transport-unavailable`。
  assert.deepEqual(inject, []);
});

test('installing publishes ctx.ecpanCloud and creates only its own files', async (t) => {
  const dataDir = await tempDir('plugin-install-');
  t.after(() => removeDir(dataDir));
  const { ctx, client } = ctxWith();
  const installed = await installEcpanCloud(ctx, { config: { dataDir } });
  assert.equal(installed.created, true);
  assert.equal(ctx.provided.has('ecpanCloud'), true);
  assert.equal(ctx.effects.length, 1);
  assert.equal(installed.dataDir, dataDir);
  // A store only writes when there is something to write: installing must not
  // leave empty documents behind that a later reader could mistake for data.
  const afterInstall = await readdir(dataDir).catch(() => []);
  assert.deepEqual(afterInstall, []);
  await installed.service.grants.create({
    callerId: 'iface:test',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
  });
  assert.deepEqual((await readdir(dataDir)).sort(), ['account-epoch.json', 'grants.json'].sort());

  // The plugin used the client's read surface and never a lifecycle member.
  assert.deepEqual(client.forbidden, []);
  assert.ok(client.calls.some((call) => call === 'list' || call.startsWith('get:')) || client.calls.length === 0);

  await disposeCtx(ctx);
  assert.equal(ctx.provided.get('ecpanCloud').status().available, false);
});

test('a second install reuses the published service instead of opening a second store set', async (t) => {
  const dataDir = await tempDir('plugin-twice-');
  t.after(() => removeDir(dataDir));
  const { ctx } = ctxWith();
  const first = await installEcpanCloud(ctx, { config: { dataDir } });
  const second = await installEcpanCloud(ctx, { config: { dataDir } });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.service, first.service);
  assert.equal(ctx.effects.length, 1, 'a second load must not register a second disposer');
});

test('without ctx.ecpanClient the plugin still loads and degrades with a named code', async (t) => {
  const dataDir = await tempDir('plugin-degraded-');
  t.after(() => removeDir(dataDir));
  const ctx = createFakeCtx({ services: {} });
  const installed = await installEcpanCloud(ctx, { config: { dataDir } });
  assert.equal(installed.created, true);
  assert.equal(ctx.warnings.length >= 1, true, 'the degradation is logged');
  const report = installed.service.capabilityReport();
  assert.equal(report.connection.available, false);
  assert.equal(report.connection.reason, 'ecpan-client-absent');
  await assert.rejects(() => installed.service.grants.create({
    callerId: 'iface:test',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
  }), (error) => error.code === 'ecpan-cloud-unavailable');
});

test('the own transport is published at load and a later replacement is picked up', async (t) => {
  const dataDir = await tempDir('plugin-late-transport-');
  t.after(() => removeDir(dataDir));
  const client = createFakeClient({ bots: [bot()] });
  const ctx = createFakeCtx({ services: { ecpanClient: client } });
  const installed = await installEcpanCloud(ctx, { config: { dataDir } });
  assert.equal(installed.service.capabilityReport().transport.available, true);
  assert.equal(installed.transportProvider.service.status().cachedAccounts, 0,
    'publishing the transport does not create a cloud pool');

  ctx.provided.set('ecpanCloudTransport', createFakeTransport({
    drivePages: { '-2': [[{ appFileId: 'f1', fileName: 'later.txt', fileType: 2 }]] },
  }));
  assert.equal(installed.service.capabilityReport().transport.available, true);

  const draft = {
    callerId: 'iface:test',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
  };
  const grant = await installed.service.grants.create(draft);
  await installed.service._internals.configStore.save('bot-1', {
    enabled: true, domains: { drive: true },
  });
  const envelope = await installed.service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  });
  assert.equal(envelope.data.items[0].fileName, 'later.txt');
});

test('installing without a watchable client does not subscribe anything', async (t) => {
  const dataDir = await tempDir('plugin-nowatch-');
  t.after(() => removeDir(dataDir));
  const { ctx, client } = ctxWith();
  await installEcpanCloud(ctx, { config: { dataDir, watchConnection: false } });
  assert.equal(client.calls.includes('subscribe:bot-1'), false);
  await disposeCtx(ctx);
});

test('the watcher is installed only when the client exposes subscribe', async (t) => {
  const dataDir = await tempDir('plugin-watch-');
  t.after(() => removeDir(dataDir));
  const { ctx, client } = ctxWith();
  await installEcpanCloud(ctx, { config: { dataDir } });
  assert.equal(client.calls.includes('subscribe:bot-1'), true);
  await disposeCtx(ctx);
  assert.equal(client.calls.some((call) => call === 'unsubscribe:bot-1'), true);
});

test('install requires a real context', async () => {
  await assert.rejects(() => installEcpanCloud({}), /Cordis-like context/u);
});

  test('apply returns nothing so Cordis does not mistake the install for a disposer', async (t) => {
    const dataDir = await tempDir('plugin-apply-');
    t.after(() => removeDir(dataDir));
    const { ctx } = ctxWith();
    // Cordis reads apply's return value as an effect: an object fails the row with
    // `Invalid effect`. The install registers its own teardown, so apply must not
    // hand back the inspection object.
    const returned = await apply(ctx, { dataDir, watchConnection: false });
    assert.equal(returned, undefined);
    assert.equal(typeof ctx.get('ecpanCloud'), 'object');
    await disposeCtx(ctx);
  });
