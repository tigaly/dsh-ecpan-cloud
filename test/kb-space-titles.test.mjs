import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SPACE_TITLE_RETRY_MS,
  SPACE_TITLE_TTL_MS,
  SPACE_TITLE_WAIT_MS,
  createSpaceTitleCache,
} from '../src/kb/space-titles.mjs';

/**
 * The space-name cache is the one part of the picker that talks to the provider while
 * the UI is merely rendering. These cases pin the three properties that make that
 * acceptable: a warm answer is free, a cold answer is bounded, and a failing lookup is
 * a missing *name*, never a failed status read.
 */

test('a warm cache answers by id without calling the provider again', async () => {
  let calls = 0;
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      calls += 1;
      return [{ spaceId: '750780', name: '数智能力开发组' }, { spaceId: 517025, name: '研发二组' }];
    },
    now: () => 0,
  });

  await cache.ensure();
  assert.equal(calls, 1);
  assert.equal(cache.titleOf('750780'), '数智能力开发组');
  assert.equal(cache.titleOf(517025), '研发二组', 'a numeric provider id must resolve too');
  assert.equal(cache.titleOf('750780'), '数智能力开发组');

  await cache.ensure();
  assert.equal(calls, 1, 'a fresh list is reused, not re-fetched per read');
  assert.deepEqual(cache.snapshot(), { size: 2, fetchedAt: 0, lastError: null });
});

test('concurrent reads share one refresh (single-flight)', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      calls += 1;
      await gate;
      return [{ spaceId: '1', name: '一组' }];
    },
    now: () => 0,
    waitMs: 5_000,
  });

  const first = cache.ensure();
  const second = cache.ensure();
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1, 'two reads in the same tick must not start two provider walks');
  assert.equal(cache.titleOf('1'), '一组');
});

test('a failing lookup is a missing name, not a thrown read', async () => {
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      throw Object.assign(new Error('no account'), { code: 'ecpan-cloud-unavailable' });
    },
    now: () => 0,
  });

  await assert.doesNotReject(() => cache.ensure());
  assert.equal(cache.titleOf('750780'), undefined, 'no name means the caller uses its own fallback title');
  assert.deepEqual(cache.snapshot(), { size: 0, fetchedAt: null, lastError: 'ecpan-cloud-unavailable' });
});

test('a hung provider is bounded by the refresh timeout and keeps the previous names', async () => {
  let calls = 0;
  let now = 0;
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      calls += 1;
      if (calls === 1) return [{ spaceId: '1', name: '一组' }];
      return new Promise(() => {}); // never settles
    },
    now: () => now,
    ttlMs: SPACE_TITLE_TTL_MS,
    waitMs: 50,
    refreshTimeoutMs: 5,
  });

  await cache.ensure();
  assert.equal(cache.titleOf('1'), '一组');

  now = SPACE_TITLE_TTL_MS + 1; // the cached list is stale now
  await cache.ensure(); // now stale, and the provider hangs
  assert.equal(cache.titleOf('1'), '一组', 'a timed-out refresh must not erase known names');
  assert.equal(cache.snapshot().lastError, 'SPACE_LIST_TIMEOUT');
});

test('the wait budget is honoured: waitMs 0 never blocks on a cold cache', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      await gate;
      return [{ spaceId: '1', name: '一组' }];
    },
    now: () => 0,
    waitMs: 0,
  });

  // Resolves immediately even though the provider promise is still pending.
  await cache.ensure();
  assert.equal(cache.titleOf('1'), undefined);
  release();
});

test('a stale list is refreshed once the ttl passes, and clear() drops everything', async () => {
  let now = 0;
  let calls = 0;
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      calls += 1;
      return [{ spaceId: '1', name: `一组-${calls}` }];
    },
    now: () => now,
    ttlMs: 1_000,
  });

  await cache.ensure();
  assert.equal(cache.titleOf('1'), '一组-1');

  now += 999;
  await cache.ensure();
  assert.equal(calls, 1, 'a nearly-fresh list is not re-read');

  now += 2;
  await cache.ensure();
  assert.equal(cache.titleOf('1'), '一组-2', 'a stale list is replaced by the new names');

  cache.clear();
  assert.equal(cache.titleOf('1'), undefined);
  assert.deepEqual(cache.snapshot(), { size: 0, fetchedAt: null, lastError: null });
});

test('malformed entries are skipped instead of becoming a blank label', async () => {
  const cache = createSpaceTitleCache({
    listSpaces: async () => [
      { spaceId: '1', name: '一组' },
      { spaceId: '2', name: '   ' },
      { spaceId: '', name: '空 id' },
      { name: '缺 id' },
      { spaceId: '1', name: '重复一组' },
      null,
      'not-an-object',
    ],
    now: () => 0,
  });

  await cache.ensure();
  assert.equal(cache.titleOf('1'), '一组', 'the first entry for an id wins');
  assert.equal(cache.titleOf('2'), undefined);
  assert.equal(cache.snapshot().size, 1);
});

test('a failed refresh backs off: a broken provider is not retried on every read', async () => {
  let calls = 0;
  let now = 0;
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      calls += 1;
      throw Object.assign(new Error('no account'), { code: 'ecpan-cloud-unavailable' });
    },
    now: () => now,
    retryMs: 30_000,
  });

  await cache.ensure();
  assert.equal(calls, 1);
  assert.equal(cache.snapshot().lastError, 'ecpan-cloud-unavailable');

  // Inside the backoff window the read answers immediately from the (empty) cache.
  await cache.ensure();
  assert.equal(calls, 1, '一次失败不能变成每次渲染都打一次上游');

  now = 30_001;
  await cache.ensure();
  assert.equal(calls, 2, '退避窗口过后才重试');
});

test('the documented defaults stay sane', () => {
  assert.ok(SPACE_TITLE_TTL_MS >= 60_000, 'names may not be re-read every few seconds');
  assert.ok(SPACE_TITLE_WAIT_MS > 0 && SPACE_TITLE_WAIT_MS <= 2_000,
    'the pill may not wait longer than the interaction it decorates');
  assert.ok(SPACE_TITLE_RETRY_MS > 0, 'a broken provider must not be retried on every read');
});

test('慢于超时的列表结果仍会被采纳：超时只决定这次读等多久，不决定结果要不要（否则 107 个空间永远命名不了）', async () => {
  // 真机证据：探针在 16:37 写出了 107 条带真实名称的空间，说明 provider 调用成功；但弹层
  // 一直显示「云盘群组空间 750780」。原因是 refresh() 让列表与 2s 超时赛跑，超时赢就 return
  // （丢弃结果）并设 30s 退避 —— 慢但可用的列表被当成失败，名字永远进不了缓存。
  let calls = 0;
  const cache = createSpaceTitleCache({
    listSpaces: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return [{ spaceId: '750780', name: '数智能力开发组管理总控表' }];
    },
    waitMs: 5,
    refreshTimeoutMs: 5,
    ttlMs: 60_000,
    retryMs: 60_000,
  });

  await cache.ensure();
  assert.equal(cache.titleOf('750780'), undefined, '超时先到时这一次读还没有名字');

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(cache.titleOf('750780'), '数智能力开发组管理总控表', '迟到结果必须被采纳');
  assert.equal(calls, 1, '不应为一次冷缓存再打第二次 provider 调用');
  assert.equal(cache.snapshot().lastError, null);
});
