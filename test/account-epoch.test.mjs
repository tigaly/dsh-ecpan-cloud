import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AccountEpochStore, ACCOUNT_EPOCH_FILENAME } from '../src/cloud/account-epoch.mjs';
import { tempDir, removeDir } from './helpers.mjs';

test('the first observation establishes an epoch of 1 and records the baseline', async (t) => {
  const dir = await tempDir('epoch-first-');
  t.after(() => removeDir(dir));
  const store = new AccountEpochStore({ dataDir: dir });
  await store.load();
  const observed = await store.observe('u-alpha');
  assert.equal(observed.accountEpoch, 1);
  assert.equal(observed.epochAccountId, 'u-alpha');
  assert.equal(observed.changed, true);
  assert.equal(observed.reason, 'baseline-created');
  assert.equal(observed.connectionGeneration, 1);
  assert.equal(store.accountEpoch, 1);
  assert.equal(store.epochAccountId, 'u-alpha');
});

test('a same-account reconnect keeps the epoch and only advances connectionGeneration', async (t) => {
  const dir = await tempDir('epoch-reconnect-');
  t.after(() => removeDir(dir));
  const store = new AccountEpochStore({ dataDir: dir });
  await store.load();
  const first = await store.observe('u-alpha');
  const second = await store.observe('u-alpha');
  const third = await store.observe('u-alpha');
  assert.equal(first.accountEpoch, 1);
  assert.equal(second.accountEpoch, 1, 'R1: a reconnect must not invalidate stored grants');
  assert.equal(third.accountEpoch, 1);
  assert.equal(second.changed, false);
  assert.equal(second.reason, 'account-unchanged');
  assert.equal(third.connectionGeneration, 3, 'connection freshness still advances per connect');
});

test('A→B→A increments globally twice and never reuses A\'s first epoch', async (t) => {
  const dir = await tempDir('epoch-aba-');
  t.after(() => removeDir(dir));
  const store = new AccountEpochStore({ dataDir: dir });
  await store.load();
  const a1 = await store.observe('u-alpha');
  const b = await store.observe('u-beta');
  const a2 = await store.observe('u-alpha');
  assert.deepEqual([a1.accountEpoch, b.accountEpoch, a2.accountEpoch], [1, 2, 3]);
  assert.equal(a2.epochAccountId, 'u-alpha');
  assert.equal(a2.reason, 'account-changed');
  // The pair is global, not keyed by account: that is what prevents A's original
  // epoch from coming back.
  assert.notEqual(a2.accountEpoch, a1.accountEpoch);
});

test('the epoch and its baseline survive a reload (cross-process monotonicity)', async (t) => {
  const dir = await tempDir('epoch-reload-');
  t.after(() => removeDir(dir));
  const first = new AccountEpochStore({ dataDir: dir });
  await first.load();
  await first.observe('u-alpha');
  await first.observe('u-beta');
  await first.close();

  const second = new AccountEpochStore({ dataDir: dir });
  await second.load();
  assert.equal(second.accountEpoch, 2);
  assert.equal(second.epochAccountId, 'u-beta');
  const observed = await second.observe('u-beta');
  assert.equal(observed.accountEpoch, 2, 'a restart of the same account must not bump');
  assert.equal(observed.connectionGeneration, 1, 'connectionGeneration is per process');
});

test('an account switch that happened while the process was down is detected on start', async (t) => {
  const dir = await tempDir('epoch-offline-switch-');
  t.after(() => removeDir(dir));
  const first = new AccountEpochStore({ dataDir: dir });
  await first.load();
  await first.observe('u-alpha');
  await first.close();

  const second = new AccountEpochStore({ dataDir: dir });
  await second.load();
  const observed = await second.observe('u-gamma');
  assert.equal(observed.accountEpoch, 2);
  assert.equal(observed.reason, 'account-changed');
  assert.equal(observed.changed, true);
});

test('a torn baseline (epoch without an owner) advances instead of assuming sameness', async (t) => {
  const dir = await tempDir('epoch-torn-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, ACCOUNT_EPOCH_FILENAME), `${JSON.stringify({
    version: 1, accountEpoch: 5, epochAccountId: null, updatedAt: '2026-12-14T00:00:00.000Z',
  }, null, 2)}\n`, 'utf8');
  const store = new AccountEpochStore({ dataDir: dir });
  await store.load();
  const observed = await store.observe('u-alpha');
  assert.equal(observed.accountEpoch, 6);
  assert.equal(observed.reason, 'baseline-missing');
});

test('a baseline whose epoch is 0 is repaired to a usable first epoch', async (t) => {
  const dir = await tempDir('epoch-zero-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, ACCOUNT_EPOCH_FILENAME), `${JSON.stringify({
    version: 1, accountEpoch: 0, epochAccountId: 'u-alpha', updatedAt: null,
  }, null, 2)}\n`, 'utf8');
  const store = new AccountEpochStore({ dataDir: dir });
  await store.load();
  const observed = await store.observe('u-alpha');
  assert.equal(observed.accountEpoch, 1);
  assert.equal(observed.reason, 'baseline-epoch-invalid');
});

test('the persisted file holds exactly the {accountEpoch, epochAccountId} pair', async (t) => {
  const dir = await tempDir('epoch-shape-');
  t.after(() => removeDir(dir));
  const store = new AccountEpochStore({ dataDir: dir });
  await store.load();
  await store.observe('u-alpha');
  const raw = JSON.parse(await readFile(join(dir, ACCOUNT_EPOCH_FILENAME), 'utf8'));
  assert.deepEqual(Object.keys(raw).sort(), ['accountEpoch', 'epochAccountId', 'updatedAt', 'version']);
  assert.equal(raw.accountEpoch, 1);
  assert.equal(raw.epochAccountId, 'u-alpha');
  // connectionGeneration must never be persisted: it is connection freshness only.
  assert.equal('connectionGeneration' in raw, false);
});

test('concurrent observations are serialised and never lose a bump', async (t) => {
  const dir = await tempDir('epoch-concurrent-');
  t.after(() => removeDir(dir));
  const store = new AccountEpochStore({ dataDir: dir });
  await store.load();
  const results = await Promise.all([
    store.observe('u-alpha'),
    store.observe('u-beta'),
    store.observe('u-gamma'),
  ]);
  const epochs = results.map((result) => result.accountEpoch);
  assert.equal(new Set(epochs).size, 3, `every observation must get its own epoch, saw ${epochs}`);
  assert.deepEqual([...epochs].sort((left, right) => left - right), [1, 2, 3]);
  assert.equal(store.accountEpoch, 3);
});

test('a damaged epoch file is reported, not silently treated as a fresh install', async (t) => {
  const dir = await tempDir('epoch-corrupt-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, ACCOUNT_EPOCH_FILENAME), '{ not json', 'utf8');
  const store = new AccountEpochStore({ dataDir: dir });
  await assert.rejects(() => store.load(), (error) => error.code === 'ecpan-cloud-epoch-store-corrupt');
});

test('an epoch without a baseline is rejected at load time when the baseline is not a string', async (t) => {
  const dir = await tempDir('epoch-invalid-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, ACCOUNT_EPOCH_FILENAME), `${JSON.stringify({
    version: 1, accountEpoch: 3, epochAccountId: 42, updatedAt: null,
  })}\n`, 'utf8');
  const store = new AccountEpochStore({ dataDir: dir });
  await assert.rejects(() => store.load(), (error) => error.code === 'ecpan-cloud-epoch-store-corrupt');
});
