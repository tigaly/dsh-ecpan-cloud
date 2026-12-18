import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { kbIndexPath, openKbIndex, spaceKeyOf } from '../src/kb/index-store.mjs';
import { createKbSearch } from '../src/kb/tools-impl.mjs';

/**
 * What `kb_search` costs, and what the two passes cost when they stop queueing.
 *
 * The search is two independent reads folded into one answer:
 *
 * 1. the **metadata pass** (`searchKnowledge`) — a provider walk over HTTP, tens to
 *    hundreds of ms;
 * 2. the **body pass** (`readIndex`) — the local SQLite FTS5 mirror, a few ms.
 *
 * They share no input and no result: the fold takes metadata hits first, then body
 * hits, and merges duplicates in favour of the metadata row. So the old
 * `await metadata; await local` ordering bought nothing but a queue: `a + b` of
 * wall time for `max(a, b)` of work.
 *
 * ## The two orderings
 *
 * `after` is `createKbSearch` as shipped (both passes started together). `before`
 * is the same body over the same collaborators with the local pass gated on the
 * cloud walk — exactly the old ordering (`await metadata`, then the local read),
 * not a reimplementation of the fold. Reimplementing the fold here would be a
 * second copy that can drift; a gate cannot.
 *
 * ## Why the cloud stand-in is a yielded deadline, not `setTimeout`
 *
 * Its job is to look like a network walk from inside the process: the event loop
 * is free for 120 ms, and the answer arrives at the end. `setTimeout` on Windows
 * fires with ~8 ms granularity — larger than the effect being measured (a few-ms
 * local read next to a 120 ms walk) — so it cannot resolve this difference at all.
 * `walkDelay()` below waits on the monotonic clock, yielding through
 * `setImmediate`, which keeps the event loop free (that is the property under
 * test) while making the delay exact. The test also *proves* the event loop stays
 * free: in the concurrent version the local pass must finish before the walk
 * returns, and in the serial version it must start only after.
 *
 * ## What this suite does not claim
 *
 * The brief's example threshold — "the gap is at least 50% of the fixed cloud
 * delay" — is arithmetically impossible here, and the numbers show why: with
 * `a = 120 ms` and `b ≈ 2 ms`, the concurrent total is `max(a, b) = a`, so the
 * saving is `b` (the local read), never `a`. The saving is therefore asserted as
 * "at least half of the local pass", which is the quantity this change actually
 * removes from the critical path. It grows with the local read and with every
 * extra space the Host holds.
 *
 * ## The local side is real
 *
 * `openKbIndex` on a real SQLite file, real FTS5, `DOCUMENTS` real documents (the
 * brief's floor is 200). A fake index would prove only that the glue calls two
 * functions.
 *
 * Temporary directories live under `N:\pi-tmp` (the isolated volume) and are not
 * removed, exactly like `test/kb-ingest.test.mjs`: this suite never deletes.
 */

const TEST_BASE = process.env.ECPAN_KB_LATENCY_TEST_DIR ?? join('N:\\', 'pi-tmp', 'kb-search-latency');

const GROUP = '750780';
const UNAUTHORIZED_GROUP = '517025';
/** The brief's floor is 200 real documents. */
const DOCUMENTS = 200;
/** The cloud stand-in's fixed cost, in ms (a realistic provider walk). */
const CLOUD_DELAY_MS = 120;
/** Samples per version. Odd count so p50 is an observed sample; 25 so p95 is not the max. */
const SAMPLES = 25;
/** A query whose bigrams every document carries, so the local pass really ranks the corpus. */
const QUERY = '规划排期';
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
 * unaffected by the journal mode (local pass p50 measured at 1.3-2.1 ms either
 * way), so the measurement still runs against a stock FTS5 index.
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
/* The cloud stand-in and the two orderings                                     */
/* -------------------------------------------------------------------------- */

/**
 * A network walk as the process sees it: the event loop stays free, the answer is
 * due at a deadline on the monotonic clock. Yielding through `setImmediate` (each
 * turn ~10 µs) gives a ~0.08 ms-accurate delay, where `setTimeout` quantizes to
 * ~8 ms on Windows and would swamp the few-ms effect this test exists to measure.
 *
 * It also gives the local pass somewhere to run, which is the point: the same
 * wait allows it to start immediately in the concurrent ordering.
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
 * The provider's answer: two documents the local index also holds (so the merge
 * path is exercised), two only the provider knows about, and one from a space this
 * Host was never granted — which the shared admission filter must drop in both
 * versions.
 *
 * A fresh envelope per call: the merge mutates the normalized hits, and a shared
 * fixture would make the second sample depend on the first.
 */
function metadataEnvelope() {
  return {
    hits: [
      metadataHit('doc-0000'),
      metadataHit('doc-0001'),
      metadataHit('doc-meta-1'),
      metadataHit('doc-meta-2'),
      metadataHit('doc-denied', { groupId: UNAUTHORIZED_GROUP }),
    ],
    coverage: { complete: false, scannedCount: 384 },
    roots: [`group-disk-${GROUP}`, `group-disk-${UNAUTHORIZED_GROUP}`],
  };
}

/**
 * One `kb_search` of one ordering, with the marks needed to prove *when* each pass
 * ran (all on the monotonic clock, so the comparisons are exact and jitter-free).
 *
 * `serial: true` is the **before** half: `readIndex` is called immediately (as the
 * shipped body does) but its work waits for `release`, which the cloud stand-in
 * fires once its envelope exists. Wall time is therefore `walk + local`, which is
 * exactly what the old `await metadata; await local` body spent. The fold, the
 * admission order and the error handling are the shipped ones.
 */
function searchOnce({ index, serial }) {
  const marks = { cloudEnd: undefined, localStart: undefined, localEnd: undefined };
  let release;
  const metadataSettled = serial ? new Promise((resolve) => { release = resolve; }) : undefined;
  const search = createKbSearch({
    searchKnowledge: async () => {
      await walkDelay(CLOUD_DELAY_MS);
      marks.cloudEnd = process.hrtime.bigint();
      if (release !== undefined) release();
      return metadataEnvelope();
    },
    readIndex: async ({ query, limit }) => {
      if (metadataSettled !== undefined) await metadataSettled;
      marks.localStart = process.hrtime.bigint();
      const hits = index.search({ query, limit });
      marks.localEnd = process.hrtime.bigint();
      return hits;
    },
    authorizedGroupIds: () => [GROUP],
    now: () => CLOCK,
  });
  return { search, marks };
}

/** Run `samples` searches of one ordering, timing each one end to end. */
async function measure({ index, serial, samples }) {
  const elapsed = [];
  const results = [];
  const marks = [];
  for (let i = 0; i < samples; i += 1) {
    const sample = searchOnce({ index, serial });
    const started = process.hrtime.bigint();
    results.push(await sample.search({ query: QUERY, limit: LIMIT }));
    elapsed.push(Number(process.hrtime.bigint() - started) / 1e6);
    marks.push(sample.marks);
  }
  return { elapsed, results, marks };
}

/** The local pass alone, on the same handle and query: the time an ordering can save. */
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
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    mean: sum / values.length,
    sum,
  };
}

const ms = (value) => `${value.toFixed(2)} ms`;

/* -------------------------------------------------------------------------- */
/* The measurement                                                              */
/* -------------------------------------------------------------------------- */

test('两路并发把总耗时从 a+b 降到 max(a,b)，且命中结果逐字段一致', async (t) => {
  const index = await seedIndex(t);
  const progress = index.progress();
  assert.ok(
    progress.documents >= 200,
    `the local pass must run on a real corpus: got ${progress.documents} documents`,
  );

  // Warm-up, discarded: the first FTS call pays statement preparation, and the
  // first walk pays the runtime's `setImmediate` warm-up.
  await measure({ index, serial: false, samples: 1 });
  await measure({ index, serial: true, samples: 1 });

  const local = measureLocal(index, SAMPLES);
  const before = await measure({ index, serial: true, samples: SAMPLES });
  const after = await measure({ index, serial: false, samples: SAMPLES });

  const beforeStats = statsOf(before.elapsed);
  const afterStats = statsOf(after.elapsed);
  const localStats = statsOf(local);

  // The comparable pair of lines a reviewer needs to check the claim.
  console.log(`kb_search latency — ${progress.documents} real SQLite documents, ${SAMPLES} samples each, cloud walk ${CLOUD_DELAY_MS} ms, local query "${QUERY}" limit ${LIMIT}`);
  console.log(`before  serial (cloud then local)    p50 ${ms(beforeStats.p50)}   p95 ${ms(beforeStats.p95)}`);
  console.log(`after   concurrent (max of the two)  p50 ${ms(afterStats.p50)}   p95 ${ms(afterStats.p95)}`);
  console.log(`local pass alone                     p50 ${ms(localStats.p50)}   p95 ${ms(localStats.p95)}   (the most a reordering can save)`);
  console.log(`gain (before.p50 - after.p50)        ${ms(beforeStats.p50 - afterStats.p50)}`);

  /* ---- correctness first: the whole answer, not just the hit list ---- */

  const baseline = before.results[0];
  assert.ok(baseline.hits.length > 0, 'the fixture must produce an answer, not NO_EVIDENCE');
  for (const result of [...before.results, ...after.results]) {
    // Serializing whole results covers every field at once: hit order, merged
    // fields, `source`, `bodyIndex`, `coverage`, `roots`, `truncated`.
    assert.deepEqual(result, baseline, '串行与并发必须产出逐字段相同的结果');
  }

  const serialized = JSON.stringify(baseline);
  assert.equal(
    baseline.hits.some((hit) => hit.source === 'metadata'),
    true,
    'the metadata pass must be represented (otherwise this measures nothing)',
  );
  assert.equal(
    baseline.hits.some((hit) => hit.source === 'body'),
    true,
    'the local pass must contribute a body-only hit (otherwise nothing was saved)',
  );
  assert.equal(
    baseline.hits.some((hit) => hit.documentId === 'doc-denied'),
    false,
    'an unauthorized hit stays dropped in both orderings',
  );
  assert.equal(
    serialized.includes(UNAUTHORIZED_GROUP),
    false,
    'the unauthorized space may not name itself in the answer either',
  );

  /* ---- and the ordering itself: what ran when, on the monotonic clock ---- */

  for (const sample of after.marks) {
    // The proof that the two passes really overlap: in the concurrent version the
    // local pass is finished before the cloud walk has even returned.
    assert.ok(
      sample.localEnd < sample.cloudEnd,
      '并发版本的本地检索必须在云端返回前跑完（而不是排在它后面）',
    );
  }
  for (const sample of before.marks) {
    // ...and in the serial version it starts only after, which is the old path.
    assert.ok(
      sample.localStart >= sample.cloudEnd,
      '串行版本的本地检索只能排在云端返回之后（旧路径的时序）',
    );
  }

  /* ---- then the claim: the local pass no longer queues behind the cloud ---- */

  assert.ok(
    afterStats.p50 < beforeStats.p50,
    `并发版 p50 必须低于串行：after ${ms(afterStats.p50)} vs before ${ms(beforeStats.p50)}`,
  );
  const recovered = beforeStats.p50 - afterStats.p50;
  assert.ok(
    recovered >= 0.5 * localStats.p50,
    `省下的时间必须覆盖本地那一趟的至少一半：recovered ${ms(recovered)} vs local p50 ${ms(localStats.p50)}`,
  );
  // ...and the total over all samples moves the same way; a median can hide a
  // bimodal jitter, a sum cannot (each sample saves exactly one local pass).
  assert.ok(
    afterStats.sum < beforeStats.sum,
    `并发版总耗时必须低于串行：after ${ms(afterStats.sum)} vs before ${ms(beforeStats.sum)}`,
  );
  // The honest bound, asserted so the report cannot overclaim: the concurrent
  // version cannot beat the cloud walk it must wait for.
  assert.ok(
    afterStats.p50 >= CLOUD_DELAY_MS,
    `并发版不可能快过它必须等的云端：after p50 ${ms(afterStats.p50)} < ${CLOUD_DELAY_MS} ms`,
  );
});
