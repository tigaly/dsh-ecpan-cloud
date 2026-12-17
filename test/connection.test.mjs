import test from 'node:test';
import assert from 'node:assert/strict';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudConnection, createSharedClientPort } from '../src/cloud/connection.mjs';
import { createFakeChannel, createFakeClient, tempDir, removeDir } from './helpers.mjs';

async function connectionFor(t, { client, verifyIdentity = true, prefix = 'conn-' } = {}) {
  const dir = await tempDir(prefix);
  t.after(() => removeDir(dir));
  const epochStore = new AccountEpochStore({ dataDir: dir });
  await epochStore.load();
  const connection = new CloudConnection({ client, epochStore, verifyIdentity });
  return { connection, epochStore, dir };
}

function botA(channel = createFakeChannel({ accountId: 'u-alpha' })) {
  return {
    botId: 'bot-1',
    satoriId: 'satori-1',
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel,
    ready: true,
  };
}

test('a missing ctx.ecpanClient is reported, never replaced by a connection', async (t) => {
  const port = createSharedClientPort(undefined);
  assert.equal(port.available, false);
  assert.equal(port.reason, 'ecpan-client-absent');
  const { connection } = await connectionFor(t, { client: undefined });
  assert.equal(connection.available, false);
  await assert.rejects(() => connection.resolve({ providerId: 'bot-1' }),
    (error) => error.code === 'ecpan-cloud-unavailable' && error.reason === 'ecpan-client-absent');
});

test('a partial client object is treated as unavailable, not probed blindly', async (t) => {
  const port = createSharedClientPort({ list: () => [] });
  assert.equal(port.available, false);
  assert.equal(port.reason, 'ecpan-client-incomplete');
});

test('no connected bot is an explicit unavailability with a reason', async (t) => {
  const { connection } = await connectionFor(t, { client: createFakeClient({ bots: [] }) });
  await assert.rejects(() => connection.resolve({ providerId: 'bot-1' }),
    (error) => error.code === 'ecpan-cloud-unavailable' && error.reason === 'no-connected-bot');
});

test('an unknown provider binding is refused by name', async (t) => {
  const { connection } = await connectionFor(t, { client: createFakeClient({ bots: [botA()] }) });
  await assert.rejects(() => connection.resolve({ providerId: 'bot-unknown' }),
    (error) => error.code === 'ecpan-cloud-provider-unknown');
  await assert.rejects(() => connection.resolve({ providerId: 'not a valid id' }),
    (error) => error.code === 'INVALID_ARGUMENT');
});

test('two connected bots must be named explicitly', async (t) => {
  const client = createFakeClient({
    bots: [botA(), {
      botId: 'bot-2',
      satoriId: 'satori-2',
      identity: { accountId: 'u-beta', displayName: 'Account B' },
      channel: createFakeChannel({ accountId: 'u-beta' }),
      ready: true,
    }],
  });
  const { connection } = await connectionFor(t, { client });
  await assert.rejects(() => connection.resolve({}),
    (error) => error.code === 'ecpan-cloud-provider-ambiguous');
  const handle = await connection.resolve({ providerId: 'bot-2' });
  assert.equal(handle.cloudSubject, 'u-beta');
});

test('a single connected bot resolves without an explicit id and yields the verified account', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  const client = createFakeClient({ bots: [botA(channel)] });
  const { connection } = await connectionFor(t, { client });
  const handle = await connection.resolve({});
  assert.equal(handle.providerId, 'bot-1');
  assert.equal(handle.botId, 'bot-1');
  assert.equal(handle.cloudSubject, 'u-alpha');
  assert.equal(handle.displayName, 'Account A');
  assert.equal(handle.accountEpoch, 1);
  assert.equal(handle.connectionGeneration, 1);
  assert.equal(Object.isFrozen(handle), true);
  assert.equal(Object.isFrozen(handle.identity), true);
});

test('a cached handle is reused and does not advance the connection generation', async (t) => {
  const client = createFakeClient({ bots: [botA()] });
  const { connection, epochStore } = await connectionFor(t, { client });
  const first = await connection.resolve({});
  const second = await connection.resolve({});
  assert.equal(first, second, 'the same live connection yields the same handle');
  assert.equal(epochStore.connectionGeneration, 1, 'connection freshness advances per connect, not per call');
  assert.equal(epochStore.accountEpoch, 1);
});

test('a reconnect (new channel object) rebuilds the handle and advances freshness only', async (t) => {
  const client = createFakeClient({ bots: [botA()] });
  const { connection, epochStore } = await connectionFor(t, { client });
  const first = await connection.resolve({});
  client.setBot('bot-1', { channel: createFakeChannel({ accountId: 'u-alpha' }) });
  const second = await connection.resolve({});
  assert.notEqual(first, second);
  assert.equal(second.accountEpoch, 1, 'R1: the same account keeps its epoch');
  assert.equal(epochStore.connectionGeneration, 2);
});

test('an account switch advances the epoch and drops the cached handle', async (t) => {
  const client = createFakeClient({ bots: [botA()] });
  const { connection } = await connectionFor(t, { client });
  const first = await connection.resolve({});
  client.setBot('bot-1', {
    identity: { accountId: 'u-beta', displayName: 'Account B' },
    channel: createFakeChannel({ accountId: 'u-beta' }),
  });
  const second = await connection.resolve({});
  assert.equal(first.cloudSubject, 'u-alpha');
  assert.equal(second.cloudSubject, 'u-beta');
  assert.equal(second.accountEpoch, 2);
});

test('a disagreement between the provider identity and the live page is ACCOUNT_MISMATCH', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-beta' });
  const client = createFakeClient({ bots: [botA(channel)] }); // provider says u-alpha
  const { connection } = await connectionFor(t, { client });
  await assert.rejects(() => connection.resolve({}),
    (error) => error.code === 'ACCOUNT_MISMATCH' && error.reason === 'identity-double-check');
});

test('a failing identity re-read is reported as unavailability, not as success', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  channel.readIdentity = async () => { throw Object.assign(new Error('cdp gone'), { code: 'CDP_METHOD_TIMEOUT' }); };
  const client = createFakeClient({ bots: [botA(channel)] });
  const { connection } = await connectionFor(t, { client });
  await assert.rejects(() => connection.resolve({}),
    (error) => error.code === 'ecpan-cloud-unavailable' && error.reason === 'identity-check-failed');
});

test('a channel without readIdentity still resolves (the connector verified it at connect)', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  delete channel.readIdentity;
  const client = createFakeClient({ bots: [botA(channel)] });
  const { connection } = await connectionFor(t, { client });
  const handle = await connection.resolve({});
  assert.equal(handle.cloudSubject, 'u-alpha');
});

test('a not-ready connection is refused instead of served from the cache', async (t) => {
  const client = createFakeClient({ bots: [botA()] });
  const { connection } = await connectionFor(t, { client });
  await connection.resolve({});
  client.setBot('bot-1', { ready: false });
  await assert.rejects(() => connection.resolve({}),
    (error) => error.code === 'ecpan-cloud-unavailable' && error.reason === 'not-ready');
});

test('a provider published without a verified identity is refused', async (t) => {
  const bot = botA();
  bot.identity = null;
  const client = createFakeClient({ bots: [bot] });
  const { connection } = await connectionFor(t, { client });
  await assert.rejects(() => connection.resolve({}),
    (error) => error.code === 'ecpan-cloud-unavailable' && error.reason === 'identity-unverified');
});

test('resolving never touches a lifecycle member of the client or the channel', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  const client = createFakeClient({ bots: [botA(channel)] });
  const { connection } = await connectionFor(t, { client });
  await connection.resolve({});
  assert.deepEqual(client.forbidden, [], 'no connect/start/stop/close/onMessage/addBinding on the client');
  assert.deepEqual(channel.forbidden, [], 'no connect/start/stop/close/onMessage/addBinding on the channel');
  assert.equal(client.calls.includes('subscribe:bot-1'), false, 'resolving alone does not subscribe');
});

test('the reconnect watcher invalidates the cached handle after the channel is replaced', async (t) => {
  const client = createFakeClient({ bots: [botA()] });
  const { connection } = await connectionFor(t, { client });
  const seen = [];
  const unwatch = connection.watch({ onReconnect: (event) => seen.push(event) });
  await connection.resolve({});
  assert.equal(connection.cache.size, 1);
  client.setBot('bot-1', { channel: createFakeChannel({ accountId: 'u-alpha' }) });
  const replacement = client.get('bot-1').channel;
  client.setBot('bot-1', { channel: replacement });
  // Emit on the new channel: the watcher compares the cached channel with the live one.
  client.emit('bot-1', { text: 'ping' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].reason, 'channel-replaced');
  assert.equal(connection.cache.size, 0, 'the stale handle is dropped');
  unwatch();
});

test('invalidate() drops one provider or everything', async (t) => {
  const client = createFakeClient({ bots: [botA()] });
  const { connection } = await connectionFor(t, { client });
  await connection.resolve({});
  assert.equal(connection.cache.size, 1);
  connection.invalidate('bot-1');
  assert.equal(connection.cache.size, 0);
  await connection.resolve({});
  connection.invalidate();
  assert.equal(connection.cache.size, 0);
});
