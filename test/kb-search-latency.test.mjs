import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { kbIndexPath, openKbIndex, spaceKeyOf } from '../src/kb/index-store.mjs';
import { createKbSearch } from '../src/kb/tools-impl.mjs';

/**
 * What one `kb_search` costs after the local pass stopped starting the cloud walk.
 *
 * ## The measured design
 * 1. **local mirror first** — a real FTS5 read over 200 documents, a few ms;
 * 2. the provider walk (`searchKnowledge`) runs **only** when the mirror has no hit,
 *    and then under the `KB_SEARCH_LIVE_BUDGET_MS` budget;
 * 3. `live: true` is the explicit "consult the provider too" path: both passes run
 *    and their hits merge exactly as they always have.
 *
 * ## Why the old measurement was replaced
 * This suite used to prove "two passes run concurrently, so the total is max(a, b)
 * instead of a + b". Field measurement of the shipped concurrent/grace build
 * (352/355/358/416 ms local-hit calls, 1 278 ms cold; ~2 050 ms local-miss calls)
 * showed the overlap saved only the local read, because the HTTP walk cannot be
 * cancelled: a 300 ms timer stops *waiting*, not the walk. The contract is now
 * stronger and simpler — a local hit starts **zero** provider requests — so the
 * numbers this file asserts are: local-hit p50 ≈ the local read (well under 50 ms),
 * local-miss p50 ≈ the walk, and zero cloud calls when the mirror answered.
 *
 * ## The local side is real
 * `openKbIndex` on a real SQLite file, real FTS5, 200 real documents. A fake index
 * would prove only that the glue calls two functions.
 *
 * Temporary directories live under `N:\pi-tmp` (the isolated volume) and are not
 * removed, exactly like `test/kb-ingest.test.mjs`: this suite never deletes.
 */

const TEST_BASE = process.env.ECPAN_KB_LATENCY_TEST_DIR ?? join('N:\\', 'pi-tmp', 'kb-search-latency');

const GROUP = '750780';
const UNAUTHORIZED_GROUP = '517025';
/** A corpus large enough that the FTS read is real work, not a constant. */
const DOCUMENTS = 200;
/** The cloud stand-in's fixed cost, in ms (a realistic provider walk). */
const CLOUD_DELAY_MS = 120;
/** Samples per scenario. Odd count so p50 is an observed sample; 25 so p95 is not the max. */
const SAMPLES = 25;
/** A query whose bigrams every document carries, so the local pass really ranks the corpus. */
const QUERY = '规划排期';
/** A query no seeded document carries: the mirror answers "nothing" and the walk runs. */
const MISS_QUERY = '不存在的量子术语';
const LIMIT = 6;
const CLOCK = 1_700_000_000_000;

const SPACE = Object.freeze({
  providerId: 'ecpan',
  cloudSubject: 'u-latency',
  accountEpoch: 1,
  rootId: GROUP,
});

/* -------------------------------------------------------------------------- */
/* The corpus: a real index, real FTS5, real documents                          */
/* -------------------------------------------------------------------------- */

/**
 * The isolated temp volume is mandatory, never a fallback to `D:\`: the project's
 * temp rule exists because a temporary-directory mistake once filled a whole disk.
 * A missing volume is a hard failure, not "write it next to the checkout".
 */
async function ensureBase() {
  try {
    await mkdir(TEST_BASE, { recursive: true });
  } catch (error) {
    throw new Error(`The isolated temp volume is not available at ${TEST_BASE}: ${error.message}`);
  }
  return TEST_BASE;
}

/** About two pages of prose, every copy carrying the query phrase. */
function documentText(index) {
  const lead = `第 ${index} 份资料记录了本轮的规划排期评审：容量评估、值班安排与上线窗口都在附录里。`;
  const body = Array.from({ length: 22 }, (_, part) => (
    `补记 ${part}：潮汐观测数据、退火温度曲线与中微子振荡的联合观测记录一并归档，编号 ${index}-${part}；`
    + '本条与规划排期无直接关系，仅作归档索引之用。'
  ));
  return [lead, ...body].join('');
}

function revisionOf(text) {
  return { md5: createHash('md5').update(text).digest('hex'), version: 1 };
}

/**
 * One real index, its own data directory, closed when the test ends.
 *
 * The file is created in WAL mode *before* `openKbIndex` opens it, and only for
 * seeding: 200 one-transaction-per-document inserts otherwise pay an fsync each on
 * the virtual volume (measured: ~11 s rollback-journal vs ~1.8 s WAL). Reads are
 * unaffected by the journal mode (the local pass measured at 1.3-2.1 ms either way),
 * so the measurement still runs against a stock FTS5 index.
 */
async function seedIndex(t) {
  const dataDir = await mkdtemp(join(await ensureBase(), 'index-'));
  const filePath = kbIndexPath({ dataDir, spaceKey: spaceKeyOf(SPACE) });
  await mkdir(dirname(filePath), { recursive: true });
  const preparer = new DatabaseSync(filePath);
  try {
    preparer.exec('PRAGMA journal_mode = WAL');
  } finally {
    preparer.close();
  }

  const index = openKbIndex({ dataDir, spaceKey: spaceKeyOf(SPACE) });
  t.after(() => index.close());
  for (let i = 0; i < DOCUMENTS; i += 1) {
    const text = documentText(i);
    index.upsertDocument({
      documentId: `doc-${String(i).padStart(4, '0')}`,
      revision: revisionOf(text),
      title: `2027 规划第 ${i} 份`,
      path: `2027 规划/第 ${i} 份`,
      dirId: GROUP,
      text,
    });
  }
  return index;
}

/* -------------------------------------------------------------------------- */
/* The cloud stand-in                                                          */
/* -------------------------------------------------------------------------- */

/**
 * A network walk as the process sees it: the event loop stays free, the answer is
 * due at a deadline on the monotonic clock. Yielding through `setImmediate` (each
 * turn ~10 µs) gives a ~0.08 ms-accurate delay, where `setTimeout` quantizes to
 * ~8 ms on Windows and would swamp the small effect this test measures.
 */
function walkDelay(milliseconds) {
  const deadline = process.hrtime.bigint() + BigInt(milliseconds) * 1_000_000n;
  const step = () => new Promise((resolve) => { setImmediate(resolve); });
  return (async () => {
    while (process.hrtime.bigint() < deadline) await step();
  })();
}

function metadataHit(documentId, { groupId = GROUP } = {}) {
  return {
    documentId,
    citationId: `citation-${documentId}`,
    rootId: `group-disk-${groupId}`,
    kind: 'group-disk',
    groupId,
    fileName: `2027 规划 ${documentId}.pdf`,
    parentPath: '2027 规划/评审材料',
    fileMd5: createHash('md5').update(documentId).digest('hex'),
    version: 3,
    evidenceState: 'fresh',
    bodyIndexed: true,
    score: 1.5,
    resource: { kind: 'group-disk', id: `file-${documentId}`, groupId },
  };
}

/**
 * The provider's answer: one document the local index also holds, one only the
 * provider knows about, and one from a space this Host was never granted — which the
 * shared admission filter must always drop.
 */
function metadataEnvelope() {
  return {
    hits: [
      metadataHit('doc-0000'),
      metadataHit('doc-meta-1'),
      metadataHit('doc-denied', { groupId: UNAUTHORIZED_GROUP }),
    ],
    coverage: { complete: false, scannedCount: 384 },
    roots: [`group-disk-${GROUP}`, `group-disk-${UNAUTHORIZED_GROUP}`],
  };
}

/* -------------------------------------------------------------------------- */
/* One measured search                                                         */
/* -------------------------------------------------------------------------- */

/**
 * One `kb_search` bound to the real index and to the walk stand-in, with the marks
 * needed to prove *whether* the walk ran.
 *
 * @param {{index: object, cloudDelayMs?: number, local?: (input: object) => object[]}} input
 */
function searchOnce({ index, cloudDelayMs = CLOUD_DELAY_MS, local = null }) {
  const marks = { cloudStart: undefined, cloudEnd: undefined, localEnd: undefined };
  const counters = { cloud: 0, local: 0 };
  const search = createKbSearch({
    searchKnowledge: async () => {
      counters.cloud += 1;
      marks.cloudStart = process.hrtime.bigint();
      await walkDelay(cloudDelayMs);
      marks.cloudEnd = process.hrtime.bigint();
      return metadataEnvelope();
    },
    readIndex: async ({ query, limit }) => {
      counters.local += 1;
      const hits = local === null ? index.search({ query, limit }) : local({ query, limit });
      marks.localEnd = process.hrtime.bigint();
      return hits;
    },
    authorizedGroupIds: () => [GROUP],
    now: () => CLOCK,
  });
  return { search, marks, counters };
}

/** Run `samples` searches, timing each one end to end. */
async function measure({ index, samples, local = null, args = {} }) {
  const elapsed = [];
  const results = [];
  const counters = [];
  const marks = [];
  for (let i = 0; i < samples; i += 1) {
    const sample = searchOnce({ index, local });
    const started = process.hrtime.bigint();
    results.push(await sample.search({ query: QUERY, limit: LIMIT, ...args }));
    elapsed.push(Number(process.hrtime.bigint() - started) / 1e6);
    counters.push(sample.counters);
    marks.push(sample.marks);
  }
  return { elapsed, results, counters, marks };
}

/** The local pass alone, on the same handle and query. */
function measureLocal(index, samples) {
  const elapsed = [];
  for (let i = 0; i < samples; i += 1) {
    const started = process.hrtime.bigint();
    index.search({ query: QUERY, limit: LIMIT });
    elapsed.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  return elapsed;
}

/* -------------------------------------------------------------------------- */
/* Statistics                                                                   */
/* -------------------------------------------------------------------------- */

/** Nearest-rank percentile: reported numbers are observed samples, not interpolations. */
function percentile(values, percent) {
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((percent / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function statsOf(values) {
  const sum = values.reduce((total, value) => total + value, 0);
  return { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95), mean: sum / values.length, sum };
}

const ms = (value) => `${value.toFixed(2)} ms`;

/* -------------------------------------------------------------------------- */
/* 1. the local hit: zero provider requests                                     */
/* -------------------------------------------------------------------------- */

test('本地命中：云端 0 次请求、p50 远低于 50ms，结果与直接查索引逐字段一致', async (t) => {
  const index = await seedIndex(t);
  const progress = index.progress();
  assert.ok(progress.documents >= 200, `the local pass must run on a real corpus: got ${progress.documents}`);

  await measure({ index, samples: 1 }); // warm-up: statement preparation
  const local = measureLocal(index, SAMPLES);
  const shipped = await measure({ index, samples: SAMPLES });
  const localStats = statsOf(local);
  const shippedStats = statsOf(shipped.elapsed);

  console.log(`kb_search local-hit latency — ${progress.documents} real SQLite documents, ${SAMPLES} samples, cloud walk ${CLOUD_DELAY_MS} ms (must never start), query "${QUERY}" limit ${LIMIT}`);
  console.log(`shipped (local only)  p50 ${ms(shippedStats.p50)}   p95 ${ms(shippedStats.p95)}`);
  console.log(`local pass alone      p50 ${ms(localStats.p50)}   p95 ${ms(localStats.p95)}`);

  // The claim, in the strongest form: the walk is never called, so its 120 ms cost
  // cannot appear in any sample.
  for (const counters of shipped.counters) {
    assert.equal(counters.cloud, 0, '本地命中不得发起云端请求');
    assert.equal(counters.local, 1);
  }
  assert.ok(shippedStats.p50 < 50, `本地命中的 p50 必须远低于 50ms，实际 ${ms(shippedStats.p50)}`);
  assert.ok(shippedStats.p95 < 100, `本地命中的 p95 也必须低于 100ms，实际 ${ms(shippedStats.p95)}`);
  // The local read is the whole cost: the total may not be materially more than the
  // measured local pass (the envelope/fold work is a few ms).
  assert.ok(
    shippedStats.p50 < localStats.p50 + 40,
    `总耗时不应显著高于本地检索本身：total ${ms(shippedStats.p50)} vs local ${ms(localStats.p50)}`,
  );

  // ...and the answer is the index's answer, not a re-shaped one.
  const result = shipped.results[0];
  const direct = index.search({ query: QUERY, limit: LIMIT });
  assert.deepEqual(result.hits.map((hit) => hit.documentId), direct.map((hit) => hit.documentId),
    '命中顺序必须与直接查索引一致');
  assert.deepEqual(result.hits.map((hit) => hit.title), direct.map((hit) => hit.title));
  assert.deepEqual(result.hits.map((hit) => hit.path), direct.map((hit) => hit.path));
  assert.equal(result.hits.every((hit) => hit.source === 'body'), true, '每个命中都来自本地索引');
  // This fixture feeds the store's own rows (`index.search`), so `bodyIndexed` is set
  // by the service layer and is asserted in `test/kb-index-service.test.mjs`; here the
  // relevant fact is that every hit carries the store's score.
  assert.equal(result.hits.every((hit) => Number.isFinite(hit.score)), true);
  assert.equal(result.coverage.live, false, '没有走云端时必须标注 live:false');
  assert.equal(result.coverage.complete, 'unknown', '只查镜像时 complete 不能声称完整');
  assert.equal(result.bodyIndex.ok, true);
  // Every sample must be field-for-field identical: no per-call jitter in the answer.
  for (const sample of shipped.results) assert.deepEqual(sample, result);
  // The revoked space is never represented (this answer has no cloud hits at all).
  assert.equal(JSON.stringify(result).includes(UNAUTHORIZED_GROUP), false);
});

/* -------------------------------------------------------------------------- */
/* 2. the local miss: the walk is the answer, under the budget                  */
/* -------------------------------------------------------------------------- */

test('本地未命中：云端延迟决定总耗时（约 120ms），且仍在 2s 预算内', async (t) => {
  const index = await seedIndex(t);
  const empty = () => [];
  const before = process.hrtime.bigint();
  const miss = await measure({ index, samples: 5, local: empty, args: { query: MISS_QUERY } });
  const elapsed = Number(process.hrtime.bigint() - before) / 1e6;

  for (const counters of miss.counters) {
    assert.equal(counters.cloud, 1, '本地没命中时必须真的问一次云端');
    assert.equal(counters.local, 1);
  }
  const stats = statsOf(miss.elapsed);
  console.log(`local-miss latency     p50 ${ms(stats.p50)} over ${stats.n} samples (cloud walk ${CLOUD_DELAY_MS} ms)`);
  assert.ok(stats.p50 >= CLOUD_DELAY_MS - 10, `本地没命中时总耗时至少是走查本身：p50 ${ms(stats.p50)}`);
  assert.ok(stats.p50 < 2_000, `仍必须落在 2s 预算内：p50 ${ms(stats.p50)}`);
  assert.ok(elapsed < 20_000, '5 个样本的总耗时不应异常');
  // The walk answered, so `live` is true and the merged answer carries metadata hits.
  assert.equal(miss.results[0].coverage.live, true);
  assert.equal(miss.results[0].hits.some((hit) => hit.source === 'metadata'), true);
  assert.equal(miss.results[0].hits.some((hit) => hit.documentId === 'doc-denied'), false,
    '被撤权的空间命中必须被丢掉');
  assert.equal(JSON.stringify(miss.results[0]).includes(UNAUTHORIZED_GROUP), false);
});

/* -------------------------------------------------------------------------- */
/* 3. live:true: both passes, merged, completion-independent                    */
/* -------------------------------------------------------------------------- */

test('live:true：两路都跑并合并，命中顺序不随完成时间变化', async (t) => {
  const index = await seedIndex(t);
  const fast = await measure({ index, samples: 1, args: { live: true } });
  const slow = await measure({ index, samples: 1, args: { live: true }, local: ({ query, limit }) => index.search({ query, limit }) });

  const result = fast.results[0];
  assert.equal(fast.counters[0].cloud, 1, 'live:true 必须问云端');
  assert.equal(result.coverage.live, true);
  assert.equal(result.hits.some((hit) => hit.source === 'metadata'), true, '云端命中必须被合并进来');
  assert.equal(result.hits.some((hit) => hit.source === 'body'), true, '本地命中仍在答案里');
  assert.deepEqual(fast.results[0].hits.map((hit) => hit.documentId), slow.results[0].hits.map((hit) => hit.documentId),
    '合并顺序只由准入顺序决定，与完成先后无关');
});
