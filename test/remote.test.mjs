import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';
import { Context } from '@deepseek-ai/cordis';
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client';
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol';
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';

import { installEcpanCloud } from '../src/index.mjs';
import { ECPAN_CLOUD_REMOTE_METHODS } from '../src/remote.mjs';
import { apply as applyClient, BUNDLE, inject as clientInject } from '../src/client/index.mjs';
import { TYPERT_REMOTE } from '../src/client/remote-contribution.mjs';
import {
  createFakeChannel, createFakeClient, createFakeCtx, disposeCtx, removeDir, tempDir,
} from './helpers.mjs';

function fakeClient() {
  return createFakeClient({
    bots: [{
      botId: 'bot-1', satoriId: 'satori-1', ready: true,
      identity: { accountId: 'u-alpha', displayName: 'Account A' },
      channel: createFakeChannel({ accountId: 'u-alpha' }),
    }],
  });
}

function draft() {
  return {
    callerId: 'iface:remote', scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }], enabled: false,
  };
}

test('Host Remote 标记与 Client Remote 产物逐一对应', () => {
  const descriptors = [...TYPERT_REMOTE.descriptors];
  assert.equal(TYPERT_REMOTE.package, '@tigaly/dsh-ecpan-cloud');
  assert.deepEqual(descriptors.map((entry) => entry.method).sort(), [...ECPAN_CLOUD_REMOTE_METHODS].sort());
  assert.ok(descriptors.every((entry) => entry.namespace === 'ecpanCloud'));
  assert.ok(descriptors.every((entry) => entry.invocation.kind === 'direct'));
  const update = descriptors.find((entry) => entry.method === 'grantsUpdate');
  assert.deepEqual(update.parameters.map((entry) => entry.name), ['providerId', 'grantId', 'patch', 'expectedRevision']);
  assert.ok(update.parameters.every((entry) => typeof entry.codec.create === 'function'));
});

test('Remote 参数 codec 拒绝非法 provider 与夹带身份字段的草稿', () => {
  const descriptors = [...TYPERT_REMOTE.descriptors];
  const account = descriptors.find((entry) => entry.method === 'account');
  const providerSchema = account.parameters[0].codec.create();
  assert.equal(providerSchema.parse('bot-1'), 'bot-1');
  assert.throws(() => providerSchema.parse('bad provider'));
  const create = descriptors.find((entry) => entry.method === 'grantsCreate');
  const draftSchema = create.parameters[1].codec.create();
  assert.throws(() => draftSchema.parse({ ...draft(), cloudSubject: 'u-attacker' }));
  assert.equal(draftSchema.parse(draft()).enabled, false);
});

test('真实 Cordis Host 注册 Remote，同时保留完整云读取门面与管理读写', async (t) => {
  const dir = await tempDir('remote-host-');
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await removeDir(dir); });
  ctx.provide('ecpanClient', fakeClient());
  const installed = await installEcpanCloud(ctx, { config: { dataDir: dir, watchConnection: false } });
  assert.equal(installed.remoteMounted, true);
  // Cordis exposes a reflective service proxy, so reference equality with the
  // controller returned by the constructor is intentionally not required.
  assert.equal(ctx.ecpanCloud.typertRemote.namespace, 'ecpanCloud');
  assert.deepEqual(remoteMethods(ctx.ecpanCloud).map((entry) => entry.method), ECPAN_CLOUD_REMOTE_METHODS);
  assert.equal(typeof ctx.ecpanCloud.drive.list, 'function');
  assert.equal(typeof ctx.ecpanCloud.grants.create, 'function');
  assert.equal((await ctx.ecpanCloud.account({})).cloudSubject, 'u-alpha', '原 Host account({}) 调用不变');
  const snapshot = await ctx.ecpanCloud.settingsSet('bot-1', {
    enabled: true, domains: { drive: true }, groups: { authorizedGroupIds: ['g1'] },
  });
  assert.equal(snapshot.config.domains.drive, true);
  assert.deepEqual(snapshot.config.groups.authorizedGroupIds, ['1']);
  const grant = await ctx.ecpanCloud.grantsCreate('bot-1', draft());
  assert.equal(grant.enabled, false);
  const enabled = await ctx.ecpanCloud.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 1);
  assert.equal(enabled.enabled, true);
  const revoked = await ctx.ecpanCloud.grantsRevoke('bot-1', grant.grantId, 2);
  assert.equal(revoked.enabled, false);
  assert.equal((await ctx.ecpanCloud.grantsList('bot-1')).grants.length, 1);
});

test('Remote 在非 Cordis/协议不可用环境降级为原 Host 服务，安装不失效', async (t) => {
  const dir = await tempDir('remote-fallback-');
  t.after(() => removeDir(dir));
  const ctx = createFakeCtx({ services: { ecpanClient: fakeClient() } });
  const installed = await installEcpanCloud(ctx, { config: { dataDir: dir, watchConnection: false } });
  assert.equal(installed.remoteMounted, false);
  assert.equal(installed.publishedService, installed.service);
  assert.equal(ctx.get('ecpanCloud'), installed.service);
  assert.equal(ctx.get('ecpanCloud').status().available, true);
  assert.ok(ctx.warnings.some((entry) => String(entry[0]).includes('Remote registration failed')));
  await disposeCtx(ctx);
});

function clientContext({ failMount = false } = {}) {
  const effects = [];
  const registrations = [];
  const mounts = [];
  const warnings = [];
  const injections = [];
  const ctx = {
    effects, registrations, mounts, warnings, injections,
    locale: { register: () => () => { registrations.push('locale-disposed'); } },
    remote: {
      async $mount(info) {
        mounts.push(info);
        if (failMount) throw new Error('missing gateway');
        ctx.remote.ecpanCloud = { status: async () => ({}) };
        return () => { registrations.push('remote-disposed'); };
      },
    },
    slots: {
      inject(name, factory) { assert.equal(name, 'plugins.bundle.config'); factory(); },
      register(options, component) { registrations.push({ options, component }); return () => undefined; },
    },
    async inject(names, callback) {
      injections.push(names);
      const scoped = Object.create(ctx);
      scoped.get = (name) => name === 'remote.ecpanCloud' ? ctx.remote.ecpanCloud : undefined;
      await callback(scoped);
    },
    effect(factory) { effects.push(factory()); },
    logger: { warn: (...args) => warnings.push(args) },
  };
  return ctx;
}

test('Client 按实际包名注册 keyed slot，并登记 locale/Remote 清理函数', async () => {
  const ctx = clientContext();
  await applyClient(ctx);
  assert.equal(ctx.mounts[0], TYPERT_REMOTE);
  const slot = ctx.registrations.find((entry) => entry?.options?.key);
  assert.equal(slot.options.key, BUNDLE);
  assert.equal(slot.options.key, '@tigaly/dsh-ecpan-cloud');
  assert.equal(slot.options.name, 'plugins.bundle.config');
  assert.equal(slot.options.locale, 'ecpanCloud');
  assert.equal(slot.options.inject().mounted, true);
  assert.deepEqual(ctx.injections, [['remote.ecpanCloud', 'slots']]);
  assert.equal(slot.options.inject().remote.ecpanCloud, ctx.remote.ecpanCloud);
  assert.equal(typeof slot.component, 'function');
  assert.ok(ctx.effects.every((effect) => typeof effect === 'function'));
});

test('Client Remote 挂载失败仍注册降级面板，不白屏且不假装已挂载', async () => {
  const ctx = clientContext({ failMount: true });
  await assert.doesNotReject(() => applyClient(ctx));
  const slot = ctx.registrations.find((entry) => entry?.options?.key);
  assert.ok(slot);
  assert.equal(slot.options.inject().mounted, false);
  assert.deepEqual(slot.options.inject().remote, {});
  assert.equal(ctx.warnings.length, 1);
});

test('真实 Cordis Client Context：嵌套 Remote 已授权且面板可渲染', async () => {
  const client = new Context();
  const registrations = [];
  let tree;
  try {
    new TypertRegistry(client);
    client.provide('connection', {
      interactions: 'none', isLoopback: true, generation: { getSnapshot: () => undefined },
      rpc: {
        async call() { return { ok: false, error: { code: 'test-unavailable', message: 'test' } }; },
        open() { throw new Error('no stream expected'); },
      },
      openWebSocket() { throw new Error('no WebSocket expected'); },
    });
    client.provide('slots', {
      inject(name, factory) { assert.equal(name, 'plugins.bundle.config'); factory(); },
      register(options, component) { registrations.push({ options, component }); return () => {}; },
    });
    client.provide('locale', { register: () => () => {} });
    await client.plugin(clientGateway);
    await client.plugin({ inject: clientInject, apply: applyClient });

    const slot = registrations.find((entry) => entry?.options?.key);
    assert.equal(slot.options.key, BUNDLE);
    assert.equal(slot.options.inject().mounted, true);
    await TestRenderer.act(async () => {
      tree = TestRenderer.create(React.createElement(slot.component, {
        ...slot.options.inject(), locale: 'zh', view: 'page',
      }));
      await new Promise((resolve) => setImmediate(resolve));
    });
    const text = JSON.stringify(tree.toJSON());
    assert.match(text, /云空间内容与访问授权/u);
    assert.doesNotMatch(text, /Host 未暴露云内容管理 Remote/u);
  } finally {
    if (tree) await TestRenderer.act(async () => { tree.unmount(); });
    await client.fiber.dispose();
  }
});
