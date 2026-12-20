import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';

import { installEcpanCloud } from '../src/index.mjs';
import { createEcpanCloudManagement } from '../src/cloud/management.mjs';
import { ECPAN_CLOUD_REMOTE_METHODS } from '../src/remote.mjs';
import { TYPERT_REMOTE } from '../src/client/remote-contribution.mjs';
import {
  KB_FULL_SYNC_UNAVAILABLE,
  KB_WEEKLY_SYNC_CODE,
  KB_WEEKLY_SYNC_MS,
  KbFullSyncError,
  createKbFullSync,
  kbWeeklySyncEnabled,
  startKbWeeklySync,
  summarizeFullRun,
} from '../src/kb/full-sync.mjs';
import {
  createFakeClient,
  createFakeCtx,
  disposeCtx,
  removeDir,
  tempDir,
} from './helpers.mjs';

/**
 * A fake host clock.
 *
 * The whole point of injecting the timer facility is that "every seven days" must be
 * provable without waiting, and without a real `setInterval` keeping `node --test`
 * alive for a week. `advance()` fires each live interval once per elapsed period and
 * **awaits whatever the callback returns**, so "the tick ran" is an observation rather
 * than a race against a microtask.
 */
function createFakeTimers({ start = 0 } = {}) {
  let clock = start;
  const intervals = [];
  let nextId = 1;
  const timers = {
    now: () => clock,
    intervals,
    setInterval(fn, ms) {
      const handle = {
        id: nextId, fn, ms, due: clock + ms, cleared: false, unrefed: false,
        unref() { handle.unrefed = true; },
      };
      nextId += 1;
      intervals.push(handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle !== null && typeof handle === 'object') handle.cleared = true;
    },
    /** Advance the clock by `ms`, firing every due interval. Returns how many fired. */
    async advance(ms) {
      const target = clock + ms;
      const fired = [];
      for (;;) {
        const due = intervals
          .filter((handle) => handle.cleared !== true && handle.due <= target)
          .sort((left, right) => left.due - right.due);
        if (due.length === 0) break;
        const handle = due[0];
        clock = handle.due;
        handle.due += handle.ms;
        fired.push(Promise.resolve().then(() => handle.fn()));
      }
      clock = target;
      await Promise.all(fired);
      // One macrotask so the ticks' own continuations settle before the test reads them.
      await new Promise((resolve) => setImmediate(resolve));
      return fired.length;
    },
  };
  return timers;
}

/** A crawl envelope as `ingestGrantedRoots` builds it. */
function envelope(...results) {
  return { results: results.map((result, index) => ({ rootId: `group-disk-${index + 1}`, result })) };
}

/** One root's ingest result, with the fields the summary reads. */
function rootResult({ documents = 0, failures = [], filesSeen = 0, truncated = false } = {}) {
  return { documents, filesSeen, bytesRead: 0, skipped: { unchanged: 0 }, truncated, failures };
}

/** A logger that keeps every `(message, code)` pair for assertions. */
function recordingLogger() {
  const entries = [];
  return {
    entries,
    info: (message, code) => { entries.push({ level: 'info', message, code }); },
    warn: (message, code) => { entries.push({ level: 'warn', message, code }); },
    error: (message, code) => { entries.push({ level: 'error', message, code }); },
  };
}

/* -------------------------------------------------------------------------- */
/* the period itself                                                           */
/* -------------------------------------------------------------------------- */

test('the exported period is exactly seven days', () => {
  assert.equal(KB_WEEKLY_SYNC_MS, 7 * 24 * 3600 * 1000);
  assert.equal(KB_WEEKLY_SYNC_MS, 604_800_000);
  // A week must still fit a signed 32-bit timer, or a Host would fire it immediately.
  assert.ok(KB_WEEKLY_SYNC_MS < 2 ** 31 - 1);
});

/* -------------------------------------------------------------------------- */
/* 每周：推进 7 天 → 索引一次，且是 mode:'full'                                 */
/* -------------------------------------------------------------------------- */

test('advancing seven days runs the crawl exactly once, with mode:"full"', async () => {
  const timers = createFakeTimers();
  const calls = [];
  const logger = recordingLogger();
  const sync = createKbFullSync({
    index: async (input) => {
      calls.push(input);
      return envelope(rootResult({ documents: 2, filesSeen: 5, failures: [{ code: 'EXTRACT_FAILED' }] }));
    },
  });
  const weekly = startKbWeeklySync({ run: () => sync.runFullIndex(), timers, logger });

  assert.equal(weekly.enabled, true);
  assert.equal(weekly.intervalMs, KB_WEEKLY_SYNC_MS);
  // Registration is inert: one timer, no crawl, no provider request.
  assert.equal(timers.intervals.length, 1);
  assert.equal(timers.intervals[0].ms, KB_WEEKLY_SYNC_MS);
  assert.equal(timers.intervals[0].unrefed, true, 'a background refresh must not hold the process open');
  assert.equal(calls.length, 0, 'installing the schedule must not crawl anything');

  const fired = await timers.advance(KB_WEEKLY_SYNC_MS);
  assert.equal(fired, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, 'full', 'the automatic pass is the full one, not an incremental one');
  assert.equal(calls[0].rootIds, undefined, 'no narrowing means every granted root');
  assert.ok(logger.entries.every((entry) => entry.code === KB_WEEKLY_SYNC_CODE),
    'every trigger is recorded under the stable code');
  assert.ok(logger.entries.some((entry) => entry.level === 'info' && /finished/u.test(entry.message)));

  // The next week is a second pass, not a second timer.
  assert.equal(await timers.advance(KB_WEEKLY_SYNC_MS), 1);
  assert.equal(calls.length, 2);
  assert.equal(timers.intervals.length, 1);
  weekly.dispose();
});

test('advancing less than a week runs nothing', async () => {
  const timers = createFakeTimers();
  let runs = 0;
  const sync = createKbFullSync({ index: async () => { runs += 1; return envelope(rootResult()); } });
  const weekly = startKbWeeklySync({ run: () => sync.runFullIndex(), timers });
  assert.equal(await timers.advance(KB_WEEKLY_SYNC_MS - 1), 0);
  assert.equal(runs, 0);
  weekly.dispose();
});

/* -------------------------------------------------------------------------- */
/* 不重复启动                                                                   */
/* -------------------------------------------------------------------------- */

test('a second call while a full run is in flight answers { busy: true } and does not stack', async () => {
  const calls = [];
  let release;
  const sync = createKbFullSync({
    index: (input) => {
      calls.push(input);
      return new Promise((resolve) => { release = () => resolve(envelope(rootResult({ documents: 4, truncated: true }))); });
    },
  });

  const first = sync.runFullIndex();
  // Let the runner reach its `await` so the flag is observably taken.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sync.isRunning(), true);

  const second = await sync.runFullIndex();
  assert.deepEqual(second, { busy: true });
  assert.deepEqual(await sync.runFullIndex({ rootIds: ['group-disk-1'] }), { busy: true });
  assert.equal(calls.length, 1, 'the second request must not start a second crawl');

  release();
  assert.deepEqual(await first, { documents: 4, failures: 0, continues: true });
  assert.equal(sync.isRunning(), false);
  // After it settled, the next call runs again (the guard is not a one-shot latch).
  const after = sync.runFullIndex();
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.deepEqual(await after, { documents: 4, failures: 0, continues: true });
  assert.equal(calls.length, 2);
});

test('a weekly tick that lands during a manual run stands down instead of crawling twice', async () => {
  const timers = createFakeTimers();
  const calls = [];
  const logger = recordingLogger();
  let release;
  const sync = createKbFullSync({
    index: (input) => {
      calls.push(input);
      return new Promise((resolve) => { release = () => resolve(envelope(rootResult({ documents: 1 }))); });
    },
  });
  const weekly = startKbWeeklySync({ run: () => sync.runFullIndex(), timers, logger });

  const manual = sync.runFullIndex();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);

  await timers.advance(KB_WEEKLY_SYNC_MS);
  assert.equal(calls.length, 1, 'the timer must not start a second crawl beside the manual one');
  assert.ok(logger.entries.some((entry) => entry.code === KB_WEEKLY_SYNC_CODE && /already running/u.test(entry.message)));

  release();
  await manual;
  weekly.dispose();
});

/* -------------------------------------------------------------------------- */
/* 可关                                                                        */
/* -------------------------------------------------------------------------- */

test('the weekly pass is on by default and off by config or environment', () => {
  assert.equal(kbWeeklySyncEnabled({ config: {} }), true);
  assert.equal(kbWeeklySyncEnabled({ config: { kbWeeklySync: true } }), true);
  assert.equal(kbWeeklySyncEnabled({ config: { kbWeeklySync: false } }), false);
  for (const value of ['0', 'false', 'off', 'no', ' OFF ']) {
    assert.equal(kbWeeklySyncEnabled({ config: {}, env: { ECPAN_KB_WEEKLY_SYNC: value } }), false, value);
  }
  assert.equal(kbWeeklySyncEnabled({ config: {}, env: { ECPAN_KB_WEEKLY_SYNC: '1' } }), true);
  // The config switch wins over nothing else, and an unreadable value means "on".
  assert.equal(kbWeeklySyncEnabled({ config: { kbWeeklySync: 'no' } }), true);
});

test('a disabled schedule registers no timer, so advancing seven days crawls nothing', async () => {
  const timers = createFakeTimers();
  let runs = 0;
  const sync = createKbFullSync({ index: async () => { runs += 1; return envelope(rootResult()); } });
  const weekly = startKbWeeklySync({
    run: () => sync.runFullIndex(),
    enabled: kbWeeklySyncEnabled({ config: { kbWeeklySync: false } }),
    timers,
  });
  assert.equal(weekly.enabled, false);
  assert.equal(timers.intervals.length, 0);
  assert.equal(await timers.advance(KB_WEEKLY_SYNC_MS), 0);
  assert.equal(runs, 0);
  weekly.dispose();
});

/* -------------------------------------------------------------------------- */
/* 失败：稳定错误码，不透出 provider 原文                                       */
/* -------------------------------------------------------------------------- */

test('a failure crosses by stable code only — never the provider text', async () => {
  const sync = createKbFullSync({
    index: async () => {
      const error = new Error('provider 503 at C:\\Users\\someone\\secret.docx?sign=abc');
      error.code = 'UPSTREAM_REJECTED';
      throw error;
    },
  });
  await assert.rejects(sync.runFullIndex(), (error) => {
    assert.equal(error.name, 'KbFullSyncError');
    assert.equal(error.code, 'UPSTREAM_REJECTED');
    assert.match(error.message, /^knowledge base full sync failed: UPSTREAM_REJECTED$/u);
    assert.equal(/secret\.docx|sign=|C:\\/u.test(error.message), false, 'no path and no signed address');
    assert.ok(error.cause instanceof Error, 'the provider error is kept in-process');
    return true;
  });
});

test('an unnamed failure falls back to KB_INDEX_UNAVAILABLE, keeping only an enum reason', async () => {
  const sync = createKbFullSync({
    index: async () => {
      const error = new Error('fetch failed: https://example.invalid/x?sig=1');
      error.reason = 'missing-fetch-group-list';
      throw error;
    },
  });
  await assert.rejects(sync.runFullIndex(), (error) => {
    assert.equal(error.code, KB_FULL_SYNC_UNAVAILABLE);
    assert.equal(error.code, 'KB_INDEX_UNAVAILABLE');
    assert.equal(error.reason, 'missing-fetch-group-list');
    assert.equal(/example\.invalid|sig=/u.test(error.message), false);
    return true;
  });

  // A non-enum reason is dropped rather than forwarded as if it were a contract.
  const noisy = createKbFullSync({
    index: async () => { throw Object.assign(new Error('x'), { reason: 'Provider said: token expired' }); },
  });
  await assert.rejects(noisy.runFullIndex(), (error) => {
    assert.equal(error.code, 'KB_INDEX_UNAVAILABLE');
    assert.equal(error.reason, undefined);
    return true;
  });
});

test('a malformed rootIds list is refused by name before any crawl starts', async () => {
  let calls = 0;
  const sync = createKbFullSync({ index: async () => { calls += 1; return envelope(rootResult()); } });
  await assert.rejects(sync.runFullIndex({ rootIds: [42] }), (error) => error.code === 'KB_INDEX_UNAVAILABLE');
  await assert.rejects(sync.runFullIndex({ rootIds: 'group-disk-1' }), (error) => error.code === 'KB_INDEX_UNAVAILABLE');
  assert.equal(calls, 0);
  assert.equal(sync.isRunning(), false, 'a refused request must not leave the runner looking busy');
});

/* -------------------------------------------------------------------------- */
/* 一次运行的总量                                                              */
/* -------------------------------------------------------------------------- */

test('the three totals are summed over the roots, and only truncated continues', () => {
  const summary = summarizeFullRun(envelope(
    rootResult({ documents: 3, filesSeen: 9, failures: [{ code: 'A' }, { code: 'B' }] }),
    rootResult({ documents: 2, filesSeen: 4, failures: [], truncated: false }),
  ));
  assert.deepEqual(summary, { documents: 5, failures: 2, continues: false });

  const truncated = summarizeFullRun(envelope(rootResult({ documents: 1, truncated: true })));
  assert.deepEqual(truncated, { documents: 1, failures: 0, continues: true });

  assert.throws(() => summarizeFullRun({}), (error) => error instanceof KbFullSyncError);
  assert.throws(() => summarizeFullRun({ results: [] }), (error) => error.code === 'KB_INDEX_UNAVAILABLE');
});

test('rootIds are trimmed and de-duplicated before they reach the crawl', async () => {
  const calls = [];
  const sync = createKbFullSync({
    index: async (input) => { calls.push(input); return envelope(rootResult()); },
  });
  await sync.runFullIndex({ rootIds: [' group-disk-1 ', 'group-disk-1', '', 'group-disk-2'] });
  assert.deepEqual(calls[0].rootIds, ['group-disk-1', 'group-disk-2']);
  assert.equal(calls[0].mode, 'full');
  await sync.runFullIndex({ rootIds: [] });
  assert.equal(calls[1].rootIds, undefined, 'an empty list means every granted root, as in kb_index');
});

/* -------------------------------------------------------------------------- */
/* dispose                                                                     */
/* -------------------------------------------------------------------------- */

test('disposal clears the host timer and a tick after it does nothing', async () => {
  const timers = createFakeTimers();
  let runs = 0;
  const sync = createKbFullSync({ index: async () => { runs += 1; return envelope(rootResult()); } });
  const weekly = startKbWeeklySync({ run: () => sync.runFullIndex(), timers });
  weekly.dispose();
  assert.equal(timers.intervals[0].cleared, true);
  assert.equal(await timers.advance(KB_WEEKLY_SYNC_MS), 0);
  assert.equal(runs, 0);
  // Disposing twice is not a second failure.
  weekly.dispose();
  assert.equal(await weekly.tick(), undefined);
});

/* -------------------------------------------------------------------------- */
/* the install wiring                                                          */
/* -------------------------------------------------------------------------- */

test('the install registers one weekly timer and crawls nothing at install time', async (t) => {
  const dir = await tempDir('kb-weekly-install-');
  const ctx = createFakeCtx({ services: { ecpanClient: createFakeClient() } });
  const timers = createFakeTimers();
  t.after(async () => { await removeDir(dir); });

  const installed = await installEcpanCloud(ctx, {
    config: { dataDir: dir, watchConnection: false },
    timers,
  });
  t.after(async () => { await installed.close(); await disposeCtx(ctx); });

  assert.equal(installed.weeklySync?.enabled, true);
  assert.equal(timers.intervals.length, 1, 'exactly one schedule per install');
  assert.equal(timers.intervals[0].ms, KB_WEEKLY_SYNC_MS);
  assert.equal(installed.fullSync?.isRunning?.(), false);

  // Nothing was crawled at install: the first tick is the first request.
  assert.equal(ctx.warnings.some((entry) => entry[1] === KB_WEEKLY_SYNC_CODE), false);

  // Seven days later the pass really runs through the install's own crawl path. This
  // Host has no Grant, so `ingestGrantedRoots` refuses immediately — by name, and before
  // any provider request — which is exactly what proves the timer reaches it.
  await timers.advance(KB_WEEKLY_SYNC_MS);
  const failure = ctx.warnings.find((entry) => entry[1] === KB_WEEKLY_SYNC_CODE);
  assert.ok(failure, 'a failed weekly pass must be logged under its stable code');
  assert.match(String(failure[0]), /weekly knowledge-base full sync failed: KB_/u);
});

test('the install registers no timer when the weekly pass is switched off', async (t) => {
  const dir = await tempDir('kb-weekly-off-');
  const ctx = createFakeCtx({ services: { ecpanClient: createFakeClient() } });
  const timers = createFakeTimers();
  t.after(async () => { await removeDir(dir); });

  const installed = await installEcpanCloud(ctx, {
    config: { dataDir: dir, watchConnection: false, kbWeeklySync: false },
    timers,
  });
  t.after(async () => { await installed.close(); await disposeCtx(ctx); });

  assert.equal(installed.weeklySync?.enabled, false);
  assert.equal(timers.intervals.length, 0);
  assert.equal(await timers.advance(KB_WEEKLY_SYNC_MS), 0);
});

test('the management boundary implements kbIndexFull: whitelist, delegation, named refusal', async () => {
  const calls = [];
  const management = createEcpanCloudManagement({
    grants: { get: () => null, list: () => [], create: () => {}, update: () => {}, revoke: () => {}, confirm: () => {} },
    settings: { get: () => ({ domains: {}, groups: { authorizedGroupIds: [] }, groupDisks: { authorizedSpaceIds: [] } }), set: () => {}, list: () => [] },
    account: async () => ({ providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1 }),
    status: () => ({ connection: { bots: [] } }),
    _internals: { ready: Promise.resolve() },
  }, {
    fullIndex: async (input) => {
      calls.push(input);
      return { documents: 7, failures: 0, continues: false };
    },
  });

  assert.deepEqual(await management.kbIndexFull({}), { documents: 7, failures: 0, continues: false });
  assert.deepEqual(calls, [{}]);
  assert.deepEqual(await management.kbIndexFull({ rootIds: ['group-disk-1'] }),
    { documents: 7, failures: 0, continues: false });
  assert.deepEqual(calls[1], { rootIds: ['group-disk-1'] });
  // The Host, not the browser, is the last word on the payload: an extra key is refused
  // here even if a future client codec were loosened.
  await assert.rejects(management.kbIndexFull({ callerId: 'iface:someone' }),
    (error) => error.code === 'INVALID_ARGUMENT');
  await assert.rejects(management.kbIndexFull('rootIds'), (error) => error.code === 'INVALID_ARGUMENT');
  assert.equal(calls.length, 2);

  // A Host that never wired a runner still answers **by name**: "0 documents" from a
  // method that did nothing would read as a finished sync of an empty space.
  const unwired = createEcpanCloudManagement({
    grants: { get: () => null, list: () => [] },
    settings: { get: () => ({}) },
    account: async () => ({}),
    _internals: { ready: Promise.resolve() },
  });
  await assert.rejects(unwired.kbIndexFull({}), (error) => {
    assert.equal(error.name, 'KbFullSyncError');
    assert.equal(error.code, 'KB_INDEX_UNAVAILABLE');
    assert.equal(error.reason, 'full-sync-not-wired');
    return true;
  });
});

test('kbIndexFull is declared on both sides of the wire and refuses by name without a Grant', async (t) => {
  assert.ok(ECPAN_CLOUD_REMOTE_METHODS.includes('kbIndexFull'));

  const descriptor = [...TYPERT_REMOTE.descriptors].find((entry) => entry.method === 'kbIndexFull');
  assert.ok(descriptor, 'the client contract must declare ecpanCloud/kbIndexFull');
  assert.equal(descriptor.namespace, 'ecpanCloud');
  assert.deepEqual(descriptor.parameters.map((entry) => entry.name), ['options']);
  // `{}` is the documented call (`remote.ecpanCloud.kbIndexFull({})`); a smuggled key is
  // refused at the browser boundary rather than travelling to the Host.
  const input = descriptor.parameters[0].codec.create();
  assert.deepEqual(input.parse({}), {});
  assert.deepEqual(input.parse({ rootIds: ['group-disk-1'] }), { rootIds: ['group-disk-1'] });
  assert.throws(() => input.parse({ callerId: 'iface:someone' }));
  // The two result shapes are distinguishable: "one is already running" can never be
  // read as "a run finished with zero documents".
  const result = descriptor.result.create();
  assert.deepEqual(result.parse({ busy: true }), { busy: true });
  assert.deepEqual(result.parse({ documents: 3, failures: 1, continues: false }),
    { documents: 3, failures: 1, continues: false });
  assert.throws(() => result.parse({ documents: 3 }));

  const dir = await tempDir('kb-weekly-remote-');
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await removeDir(dir); });
  ctx.provide('ecpanClient', createFakeClient({
    bots: [{ botId: 'bot-1', satoriId: 'satori-1', ready: true, identity: { accountId: 'u-alpha', displayName: 'A' } }],
  }));
  const installed = await installEcpanCloud(ctx, { config: { dataDir: dir, watchConnection: false } });
  assert.equal(installed.remoteMounted, true);
  assert.equal(typeof ctx.ecpanCloud.kbIndexFull, 'function');
  // No Grant in this Host: the crawl refuses before it can reach a provider, which is
  // the whole truth a caller needs from the button ("there is nothing to index here").
  await assert.rejects(ctx.ecpanCloud.kbIndexFull({}), (error) => {
    assert.equal(error.code, 'KB_INDEX_ROOT_UNAVAILABLE');
    assert.equal(/ecpan|provider|token/iu.test(error.message), false);
    return true;
  });
});
