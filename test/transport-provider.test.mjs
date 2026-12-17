import test from 'node:test';
import assert from 'node:assert/strict';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudConnection } from '../src/cloud/connection.mjs';
import { EcpanCloudTransportProvider } from '../src/cloud/transport-provider.mjs';
import { createFakeChannel, createFakeClient, removeDir, tempDir } from './helpers.mjs';

function handle({
  providerId = 'bot-1', accountId = 'u-alpha', channel = createFakeChannel({ accountId }), generation = 1,
} = {}) {
  return {
    providerId,
    botId: providerId,
    cloudSubject: accountId,
    connectionGeneration: generation,
    channel,
  };
}

function providerFixture({
  resolve,
  adapterOverrides = {},
  portalAccount = 'u-alpha',
  factoryError = null,
} = {}) {
  const pools = [];
  const adapters = [];
  const calls = [];
  const resolverCalls = [];
  const defaultHandle = handle();
  const provider = new EcpanCloudTransportProvider({
    connection: { resolve: resolve ?? (async () => defaultHandle) },
    poolFactory(options) {
      const pool = { options, closed: 0, async close() { this.closed += 1; } };
      pools.push(pool);
      return pool;
    },
    adapterFactory(options) {
      if (factoryError) throw factoryError;
      const adapter = {
        options,
        closed: 0,
        async close() { this.closed += 1; },
        drive: {
          list: async (input) => { calls.push(['drive.list', input]); return { items: [], complete: true }; },
          getFileInfo: async (input) => { calls.push(['drive.getFileInfo', input]); return input; },
          getParents: async (input) => { calls.push(['drive.getParents', input]); return []; },
          capacity: async () => { calls.push(['drive.capacity']); return { quotaBytes: 1 }; },
          downloadFile: async (reference, options) => {
            calls.push(['drive.downloadFile', reference, options]);
            return { metadata: reference, artifact: {} };
          },
          ...adapterOverrides.drive,
        },
        groups: {
          list: async (input) => { calls.push(['groups.list', input]); return { items: [] }; },
          listDirectories: async (input) => { calls.push(['groups.listDirectories', input]); return { items: [] }; },
          getPath: async (input) => { calls.push(['groups.getPath', input]); return []; },
          getFile: async (input) => { calls.push(['groups.getFile', input]); return input; },
          downloadFile: async (reference, options) => { calls.push(['groups.downloadFile', reference, options]); return {}; },
          ...adapterOverrides.groups,
        },
        collaboration: {
          list: async (input) => { calls.push(['collaboration.list', input]); return { items: [] }; },
          getPermissions: async (input) => { calls.push(['collaboration.getPermissions', input]); return input; },
          getFileInfo: async (input) => { calls.push(['collaboration.getFileInfo', input]); return input; },
          downloadFile: async (reference, options) => { calls.push(['collaboration.downloadFile', reference, options]); return {}; },
          ...adapterOverrides.collaboration,
        },
        wps: {
          readWord: async (input) => { calls.push(['wps.readWord', input]); return { text: '' }; },
          listExcelSheets: async (input) => { calls.push(['wps.listExcelSheets', input]); return { items: [] }; },
          readExcel: async (input) => { calls.push(['wps.readExcel', input]); return { value: 1 }; },
          waitForPersistence: async (input) => { calls.push(['wps.waitForPersistence', input]); return { verified: true }; },
          ...adapterOverrides.wps,
        },
      };
      adapters.push(adapter);
      return adapter;
    },
    portalAccountResolver: async (target, evaluate) => {
      resolverCalls.push([target, evaluate]);
      return { accountId: portalAccount };
    },
  });
  return { provider, pools, adapters, calls, resolverCalls };
}

function bot({ botId = 'bot-1', accountId = 'u-alpha', channel = createFakeChannel({ accountId }), identity = true } = {}) {
  return {
    botId,
    identity: identity ? { accountId, displayName: accountId } : null,
    channel,
    ready: true,
  };
}

async function realConnection(t, client) {
  const dataDir = await tempDir('transport-provider-connection-');
  t.after(() => removeDir(dataDir));
  const epochStore = new AccountEpochStore({ dataDir });
  await epochStore.load();
  return new CloudConnection({ client, epochStore });
}

test('constructing the provider creates no pool and no connection', () => {
  let resolves = 0;
  const { provider, pools } = providerFixture({ resolve: async () => { resolves += 1; return handle(); } });
  assert.equal(pools.length, 0);
  assert.equal(resolves, 0);
  assert.equal(provider.service.status().available, true);
});

test('the first read lazily creates one pool and subsequent reads reuse it', async () => {
  const { provider, pools, adapters, calls } = providerFixture();
  await provider.service.drive.list({ providerId: 'bot-1', parentId: -2 });
  await provider.service.drive.list({ providerId: 'bot-1', parentId: 42 });
  assert.equal(pools.length, 1);
  assert.equal(adapters.length, 1);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0][1], { parentId: -2 });
  assert.equal('providerId' in calls[0][1], false);
  assert.equal(pools[0].options.origin, 'http://127.0.0.1:9222');
});

test('all three target kinds get the same expected account and dual resolver', async () => {
  const { provider, adapters } = providerFixture();
  await provider.service.drive.list({ providerId: 'bot-1' });
  const { targetOptions } = adapters[0].options;
  assert.deepEqual(Object.keys(targetOptions), ['im', 'portal', 'wps']);
  for (const kind of Object.keys(targetOptions)) {
    assert.equal(targetOptions[kind].expectedAccount, 'u-alpha');
    assert.equal(typeof targetOptions[kind].accountResolver, 'function');
  }
});

test('accountResolver accepts only matching portal evidence and live IM identity', async () => {
  const { provider, adapters, resolverCalls } = providerFixture();
  await provider.service.drive.list({ providerId: 'bot-1' });
  const resolver = adapters[0].options.targetOptions.portal.accountResolver;
  const evaluate = async () => null;
  const result = await resolver({ url: 'https://www.ecpan.cn/portal/' }, evaluate);
  assert.deepEqual(result, { accountId: 'u-alpha' });
  assert.equal(resolverCalls.length, 1);
});

test('accountResolver rejects mismatched portal evidence', async () => {
  const { provider, adapters } = providerFixture({ portalAccount: 'u-other' });
  await provider.service.drive.list({ providerId: 'bot-1' });
  const resolver = adapters[0].options.targetOptions.portal.accountResolver;
  await assert.rejects(() => resolver({}, async () => null),
    (error) => error.code === 'ACCOUNT_MISMATCH' && error.reason === 'cloud-target-account-mismatch');
});

test('accountResolver rejects a changed live IM identity', async () => {
  const channel = createFakeChannel({ accountId: 'u-alpha', identitySequence: ['u-alpha', 'u-beta'] });
  const { provider, adapters } = providerFixture({ resolve: async () => handle({ channel }) });
  // The transport provider itself does not pre-read identity in this fake connection;
  // the resolver's first live read therefore observes the changed second sequence value.
  channel.readIdentity();
  await provider.service.drive.list({ providerId: 'bot-1' });
  const resolver = adapters[0].options.targetOptions.portal.accountResolver;
  await assert.rejects(() => resolver({}, async () => null), (error) => error.code === 'ACCOUNT_MISMATCH');
});

test('a missing portal cookie identity is refused', async () => {
  const { provider, adapters } = providerFixture({ portalAccount: '' });
  await provider.service.drive.list({ providerId: 'bot-1' });
  const resolver = adapters[0].options.targetOptions.im.accountResolver;
  await assert.rejects(() => resolver({}, async () => null), (error) => error.code === 'ACCOUNT_MISMATCH');
});

test('no connected bot is a named refusal and never creates a cloud pool', async (t) => {
  const connection = await realConnection(t, createFakeClient({ bots: [] }));
  const { provider, pools } = providerFixture({ resolve: (options) => connection.resolve(options) });
  await assert.rejects(() => provider.service.drive.list({ providerId: 'bot-1' }),
    (error) => error.code === 'ecpan-cloud-unavailable' && error.reason === 'no-connected-bot');
  assert.equal(pools.length, 0);
});

test('an unverified provider identity is refused before pool creation', async (t) => {
  const client = createFakeClient({ bots: [bot({ identity: false })] });
  const connection = await realConnection(t, client);
  const { provider, pools } = providerFixture({ resolve: (options) => connection.resolve(options) });
  await assert.rejects(() => provider.service.drive.list({ providerId: 'bot-1' }),
    (error) => error.code === 'ecpan-cloud-unavailable' && error.reason === 'identity-unverified');
  assert.equal(pools.length, 0);
  assert.deepEqual(client.forbidden, []);
});

test('multiple bots require an explicit provider id', async (t) => {
  const client = createFakeClient({ bots: [bot(), bot({ botId: 'bot-2', accountId: 'u-beta' })] });
  const connection = await realConnection(t, client);
  const { provider, pools } = providerFixture({ resolve: (options) => connection.resolve(options) });
  await assert.rejects(() => provider.service.drive.list({}),
    (error) => error.code === 'ecpan-cloud-provider-ambiguous' && error.reason === 'multiple-providers');
  assert.equal(pools.length, 0);
});

test('an explicit provider id selects the matching account among multiple bots', async (t) => {
  const client = createFakeClient({ bots: [bot(), bot({ botId: 'bot-2', accountId: 'u-beta' })] });
  const connection = await realConnection(t, client);
  const { provider, adapters, calls } = providerFixture({ resolve: (options) => connection.resolve(options) });
  await provider.service.drive.list({ providerId: 'bot-2' });
  assert.equal(adapters.length, 1);
  assert.equal(adapters[0].options.targetOptions.portal.expectedAccount, 'u-beta');
  assert.equal(calls.length, 1);
  assert.deepEqual(client.forbidden, []);
});

test('a channel without live identity reading fails with the transport reason', async () => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  channel.readIdentity = undefined;
  const { provider, pools } = providerFixture({ resolve: async () => handle({ channel }) });
  await assert.rejects(() => provider.service.drive.list({ providerId: 'bot-1' }),
    (error) => error.code === 'ecpan-cloud-transport-unavailable' && error.reason === 'identity-check-unavailable');
  assert.equal(pools.length, 0);
});

test('every call re-resolves the handle and a new channel retires the old pool', async () => {
  const first = handle({ generation: 1 });
  const second = handle({ generation: 2, channel: createFakeChannel({ accountId: 'u-alpha' }) });
  const handles = [first, second];
  let resolves = 0;
  const { provider, pools, adapters } = providerFixture({ resolve: async () => { resolves += 1; return handles[Math.min(resolves - 1, 1)]; } });
  await provider.service.drive.list({ providerId: 'bot-1' });
  await provider.service.groups.list({ providerId: 'bot-1', groupId: 'g1' });
  assert.equal(resolves, 2);
  assert.equal(pools.length, 2);
  assert.equal(pools[0].closed, 1);
  assert.equal(adapters[0].closed, 1);
  assert.equal(pools[1].closed, 0);
});

test('close releases adapter and pool exactly once and is idempotent', async () => {
  const { provider, pools, adapters } = providerFixture();
  await provider.service.drive.list({ providerId: 'bot-1' });
  await provider.close();
  await provider.close();
  assert.equal(adapters[0].closed, 1);
  assert.equal(pools[0].closed, 1);
  assert.equal(provider.service.status().closed, true);
});

test('calls after close fail by name without recreating a pool', async () => {
  const { provider, pools } = providerFixture();
  await provider.service.drive.list({ providerId: 'bot-1' });
  await provider.close();
  await assert.rejects(() => provider.service.drive.list({ providerId: 'bot-1' }),
    (error) => error.code === 'ecpan-cloud-transport-unavailable' && error.reason === 'transport-provider-closed');
  assert.equal(pools.length, 1);
});

test('groups.list is a real read operation through the vendored group adapter seam', async () => {
  const { provider, calls } = providerFixture();
  await provider.service.groups.list({ providerId: 'bot-1', groupId: 'g1', dirId: 0 });
  assert.deepEqual(calls, [['groups.list', { groupId: 'g1', dirId: 0 }]]);
});

test('drive.downloadFile forwards only the reference and download options', async () => {
  const { provider, calls } = providerFixture();
  await provider.service.drive.downloadFile(
    { providerId: 'bot-1', appFileId: 'f1', parentId: '-2' },
    { providerId: 'bot-1', allowedHosts: ['files.example.test'], maxBytes: 10 },
  );
  assert.deepEqual(calls[0], [
    'drive.downloadFile',
    { appFileId: 'f1', parentId: '-2' },
    { allowedHosts: ['files.example.test'], maxBytes: 10 },
  ]);
});

test('collaboration and WPS read methods route through their own adapters', async () => {
  const { provider, calls } = providerFixture();
  await provider.service.collaboration.getPermissions({ providerId: 'bot-1', appFileId: 'f1' });
  await provider.service.wps.readWord({ providerId: 'bot-1', appFileId: 'f1', title: 'doc' });
  await provider.service.wps.readExcel({ providerId: 'bot-1', appFileId: 'f1', title: 'sheet', range: 'A1' });
  assert.deepEqual(calls.map((call) => call[0]), [
    'collaboration.getPermissions', 'wps.readWord', 'wps.readExcel',
  ]);
});

test('a missing adapter method is an explicit transport-method-missing failure', async () => {
  const { provider } = providerFixture({ adapterOverrides: { drive: { list: null } } });
  await assert.rejects(() => provider.service.drive.list({ providerId: 'bot-1' }),
    (error) => error.code === 'ecpan-cloud-transport-unavailable' && error.reason === 'transport-method-missing');
});

test('an adapter construction failure closes the just-created pool', async () => {
  const { provider, pools } = providerFixture({ factoryError: new Error('factory failed') });
  await assert.rejects(() => provider.service.drive.list({ providerId: 'bot-1' }), /factory failed/u);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pools.length, 1);
  assert.equal(pools[0].closed, 1);
});

test('the published transport exposes no page evaluate, credentials or lifecycle owner', () => {
  const { provider } = providerFixture();
  assert.equal('evaluate' in provider.service, false);
  assert.equal('pool' in provider.service, false);
  assert.equal('connect' in provider.service, false);
  assert.equal('addBinding' in provider.service, false);
});
