import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { kbIndexPath, openKbIndex, spaceKeyOf } from '../src/kb/index-store.mjs';
import { ingestKnowledgeRoot } from '../src/kb/ingest.mjs';
import {
  KB_EXTRACT_LIMITS,
  TEXT_EXTENSIONS,
  extractText,
  isIndexableName,
} from '../src/kb/extract.mjs';

/**
 * The crawl → extract → index pipeline, asserted end to end against a **real**
 * index and a **fake** cloud.
 *
 * Two deliberate choices:
 *
 * - `openKbIndex` is the real one, on a real SQLite file under the isolated
 *   volume. A pipeline test that stubs the index proves only that the glue calls
 *   methods; the question this suite exists for is "after ingesting, can a Chinese
 *   word be found?" — and that answer lives in FTS5 and the bigram cutting rule.
 * - The cloud is a fake `fetchGroupList` that speaks the verified
 *   `{ code, var: { resultList, recordCount, pageCount } }` envelope, so the walk
 *   is the real `walkGroupDisk` (pagination, depth, failures) and only the bytes
 *   are made up.
 *
 * Temporary directories live under `N:\pi-tmp\r15-ingest` (the isolated volume;
 * see the project's temp-file rule). They are **not** removed: this task's brief
 * forbids delete operations outright, so a run leaves a few small directories
 * behind rather than take the risk. Index handles are still closed in `t.after`,
 * because a leaked SQLite handle is a lock, not a file.
 */

const TEST_BASE = process.env.ECPAN_KB_INGEST_TEST_DIR ?? join('N:\\', 'pi-tmp', 'r15-ingest');

const GROUP = '750780';
const CREATOR_USN = 10054994;

const SPACE = Object.freeze({
  providerId: 'ecpan',
  cloudSubject: 'u-alpha',
  accountEpoch: 1,
  rootId: GROUP,
});

async function ensureBase() {
  try {
    await mkdir(TEST_BASE, { recursive: true });
  } catch (error) {
    throw new Error(`The isolated temp volume is not available at ${TEST_BASE}: ${error.message}`);
  }
  return TEST_BASE;
}

/** A real index in its own data directory, closed when the test ends. */
async function tempIndex(t) {
  const dataDir = await mkdtemp(join(await ensureBase(), 'index-'));
  const index = openKbIndex({ dataDir, spaceKey: spaceKeyOf(SPACE) });
  t.after(() => index.close());
  return { index, dataDir };
}

/** Counts the two index calls a resume probe is made of. */
function countingIndex(index) {
  const counts = { upsert: 0, hasDocument: 0, hasBody: 0 };
  return {
    counts,
    handle: {
      upsertDocument(input) {
        counts.upsert += 1;
        return index.upsertDocument(input);
      },
      hasDocument(input) {
        counts.hasDocument += 1;
        return index.hasDocument(input);
      },
      hasBody(documentId) {
        counts.hasBody += 1;
        return index.hasBody(documentId);
      },
    },
  };
}

/**
 * 把几个文档的**可读正文**从真索引里删掉，模拟 `bodies` 表引入之前建出来的索引。
 *
 * 这是真机缺陷的真实形状：`documents` 里行齐全、revision 也没动，但 `bodies` 缺行。
 * `upsertDocument` 永远会顺手写正文，所以「行在、正文不在」这个状态只能直接落到
 * SQLite 文件上造出来——用假 store 造它只会测到假件，测不到真探针。
 */
function dropBodies(dataDir, documentIds) {
  const db = new DatabaseSync(kbIndexPath({ dataDir, spaceKey: spaceKeyOf(SPACE) }));
  try {
    const remove = db.prepare('DELETE FROM bodies WHERE documentId = ?');
    for (const id of documentIds) remove.run(id);
  } finally {
    db.close();
  }
}

/** 真索引里现在有正文的文档数（按 `hasBody` 数，不读正文）。 */
function bodyCount(index, documentIds) {
  return documentIds.filter((id) => index.hasBody(id) === true).length;
}

function fakeMd5(seed) {
  return createHash('md5').update(String(seed)).digest('hex');
}

/** One upstream record in the exact shape `group:groupList` returns. */
function diskItem({ id, name, type = 2, size = null, md5 = null, modifyDate = '2026-12-01 10:00:00', path = null }) {
  return {
    appFileId: id,
    fileName: name,
    fileType: type,
    fileSize: size,
    fileMd5: md5 ?? (type === 2 ? fakeMd5(id) : null),
    modifyDate,
    filePath: path,
  };
}

function diskDirectory({ id, name, modifyDate = '2026-12-01 10:00:00' }) {
  return diskItem({ id, name, type: 1, modifyDate });
}

/**
 * A fake cloud keyed by `parentId`.
 *
 * A value of `Error` makes that directory's listing fail, which is how the walk's
 * per-directory failure path is exercised without a network.
 */
function fakeDisk(layout) {
  const requests = [];
  const fetchGroupList = async (body) => {
    requests.push({ parentId: body.parentId, page: body.reqPage, pageSize: body.pageSize });
    const entry = layout[body.parentId];
    if (entry instanceof Error) throw entry;
    const items = Array.isArray(entry) ? entry : [];
    const page = Number(body.reqPage);
    const size = body.pageSize;
    const start = (page - 1) * size;
    const slice = items.slice(start, start + size);
    return {
      code: 'S_OK',
      var: {
        resultList: slice,
        recordCount: items.length,
        pageCount: Math.max(1, Math.ceil(items.length / size)),
      },
    };
  };
  return { fetchGroupList, requests };
}

/**
 * The injected byte reader, recording every call.
 *
 * `files[id]` is `{ text }`, `{ bytes }`, `{ path }`, an `Error` (throw it) or
 * `null` (answer nothing), so a test can put a failure in the middle of a run
 * without inventing a second reader.
 */
function readerFor(files) {
  const calls = [];
  const readFile = async (item) => {
    calls.push(item.id);
    const entry = files[item.id];
    if (entry instanceof Error) throw entry;
    if (entry === undefined) throw new Error(`no fixture bytes for ${item.id}`);
    // A reader that answered nothing at all, which the ingest must record as a
    // per-file read failure rather than crash on.
    if (entry === null) return null;
    if (entry.path !== undefined) return { path: entry.path };
    if (entry.bytes !== undefined) return { bytes: entry.bytes };
    return { bytes: Buffer.from(entry.text, 'utf8') };
  };
  return { readFile, calls };
}

function ingest(index, {
  layout, files, root = GROUP, limits, signal, extract, onlyFileNames, force, backfill,
}) {
  const disk = fakeDisk(layout);
  const reader = readerFor(files);
  const run = () => ingestKnowledgeRoot({
    root,
    fetchGroupList: disk.fetchGroupList,
    createdByUsn: CREATOR_USN,
    readFile: reader.readFile,
    index,
    ...(limits === undefined ? {} : { limits }),
    ...(signal === undefined ? {} : { signal }),
    ...(extract === undefined ? {} : { extract }),
    ...(onlyFileNames === undefined ? {} : { onlyFileNames }),
    ...(force === undefined ? {} : { force }),
    ...(backfill === undefined ? {} : { backfill }),
  });
  return { run, disk, reader };
}

// ---------------------------------------------------------------------------
// Case 1: the whole reason the pipeline exists.
// ---------------------------------------------------------------------------

test('入库后能用正文里的中文词搜到（真实 openKbIndex + 真实 FTS5）', async (t) => {
  const { index } = await tempIndex(t);
  const { run } = ingest(index, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-1', name: '操作规程.txt' }),
        diskItem({ id: 'f-2', name: '值班日志.md' }),
      ],
    },
    files: {
      'f-1': { text: '第七号机房在冬季进行量子隧穿补偿器的低温漂移标定，标定周期为两周一次。' },
      'f-2': { text: '值班记录：夜间巡检未发现异常，空调温度稳定。' },
    },
  });

  const result = await run();
  assert.equal(result.documents, 2);
  assert.equal(result.filesSeen, 2);
  assert.equal(result.bytesRead > 0, true);
  assert.equal(result.truncated, false);
  assert.equal(result.stopReason, null);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.skipped, { unsupported: 0, tooLarge: 0, unchanged: 0 });

  // The one assertion that proves the pipeline works rather than merely runs.
  const hits = index.search({ query: '隧穿补偿' });
  assert.equal(hits.length, 1, '正文里的「隧穿补偿」必须命中');
  assert.equal(hits[0].documentId, 'f-1');
  assert.equal(hits[0].title, '操作规程.txt');

  // Negative control: a word the corpus does not contain must answer 0, not 1.
  assert.deepEqual(index.search({ query: '光合作用' }), []);
  assert.equal(index.progress().documents, 2);
});

// ---------------------------------------------------------------------------
// Case 2: a hit comes from the body, never from the name.
// ---------------------------------------------------------------------------

test('命中只来自正文：文件名里的词搜不到，正文里的词搜得到', async (t) => {
  const { index } = await tempIndex(t);
  const { run } = ingest(index, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-1', name: '量子隧穿补偿方案.txt', path: '/750780/量子隧穿补偿方案.txt' }),
      ],
    },
    files: {
      'f-1': { text: '潮汐锁定与中微子振荡的联合观测记录，观测站位于高原。' },
    },
  });
  assert.equal((await run()).documents, 1);

  // `index-store` stores the body only (`title`/`path` are display columns), so a
  // word that lives in the file *name* is deliberately not searchable...
  assert.deepEqual(index.search({ query: '量子隧穿' }), []);
  // ...while a word from the body is.
  const hits = index.search({ query: '潮汐锁定' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].documentId, 'f-1');
  assert.equal(hits[0].title, '量子隧穿补偿方案.txt', '命中仍要能报出文档标题');
});

// ---------------------------------------------------------------------------
// The address the walk already knows: the directory each entry was listed in.
// ---------------------------------------------------------------------------

test('upsert 收到的是文件所在的目录 parentId：根目录是 groupId，子目录是子目录 id', async (t) => {
  const { index } = await tempIndex(t);
  // The real index plus a thin recorder: "what did the update actually receive?"
  // is invisible from the store's own answer, and it is the fact this case is about.
  const upserts = [];
  const recording = {
    upsertDocument(input) {
      upserts.push(input);
      return index.upsertDocument(input);
    },
    hasDocument(input) {
      return index.hasDocument(input);
    },
  };

  const { run } = ingest(recording, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-root', name: '根目录.txt' }),
        diskDirectory({ id: 'dir-a', name: '研发' }),
      ],
      'dir-a': [
        diskItem({ id: 'f-nested', name: '子目录.txt' }),
        diskDirectory({ id: 'dir-b', name: '更深处' }),
      ],
      'dir-b': [diskItem({ id: 'f-deep', name: '深处.txt' })],
    },
    files: {
      'f-root': { text: '根目录正文：台风路径复盘。' },
      'f-nested': { text: '子目录正文：雨季施工安排。' },
      'f-deep': { text: '深处正文：退火温度曲线。' },
    },
  });

  const result = await run();
  assert.equal(result.documents, 3);
  assert.equal(result.filesSeen, 3, '目录不算文件');
  assert.deepEqual(result.failures, []);

  // The walker's `parentId` is the id a cloud-disk read needs. A root-level file is
  // not "no directory": the space root is its own id, and a read that falls back to
  // the Grant's directory is exactly what makes nested hits unopenable.
  const directoryOf = new Map(upserts.map((input) => [input.documentId, input.dirId]));
  assert.equal(directoryOf.get('f-root'), GROUP);
  assert.equal(directoryOf.get('f-nested'), 'dir-a');
  assert.equal(directoryOf.get('f-deep'), 'dir-b');

  // ...and the address reaches the index itself, so the search can republish it.
  assert.equal(index.search({ query: '雨季施工' })[0].dirId, 'dir-a');
  assert.equal(index.search({ query: '退火温度' })[0].dirId, 'dir-b');
});

// ---------------------------------------------------------------------------
// Case 3: resume is a probe, not a re-download.
// ---------------------------------------------------------------------------

test('续跑不重复下载：第二次 ingest 的 readFile 调用次数为 0，unchanged 等于文件数', async (t) => {
  const { index } = await tempIndex(t);
  const counted = countingIndex(index);
  const { run, reader } = ingest(counted.handle, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-1', name: '甲.txt' }),
        diskItem({ id: 'f-2', name: '乙.md' }),
        diskItem({ id: 'f-3', name: '丙.csv' }),
      ],
    },
    files: {
      'f-1': { text: '第一份文档：索引管线的第一次入库。' },
      'f-2': { text: '第二份文档：抽取失败的隔离。' },
      'f-3': { text: '第三份文档：双水位的边界。' },
    },
  });

  const first = await run();
  assert.equal(first.documents, 3);
  assert.equal(reader.calls.length, 3, '第一轮必须真的下载三个文件');
  assert.equal(counted.counts.upsert, 3);

  const second = await run();
  assert.equal(reader.calls.length, 3, '第二次 ingest 不得下载任何文件（readFile 调用次数保持 3）');
  assert.equal(second.skipped.unchanged, 3, '三个文件都必须命中续跑探针');
  assert.equal(second.bytesRead, 0, '续跑不得产生任何字节读取');
  assert.equal(second.documents, 3);
  assert.equal(counted.counts.upsert, 3, '续跑不得重复入库（upsertDocument 未被调用）');
  assert.equal(index.progress().documents, 3, '索引里仍只有三个文档，没有第二次写入');
  assert.equal(second.truncated, false);
});

// ---------------------------------------------------------------------------
// Case 3b: `onlyFileNames` — a run narrowed to the files a caller named.
// ---------------------------------------------------------------------------

test('onlyFileNames 只读指定文件：其余文件的 reader 不被调用、不入库', async (t) => {
  const { index } = await tempIndex(t);
  const layout = {
    [GROUP]: [
      diskItem({ id: 'f-1', name: '甲.txt' }),
      diskItem({ id: 'f-2', name: '乙.md' }),
      diskItem({ id: 'f-3', name: '丙.csv' }),
      diskDirectory({ id: 'dir-a', name: '研发' }),
    ],
    'dir-a': [diskItem({ id: 'f-4', name: '丁.txt' })],
  };
  const files = {
    'f-1': { text: '甲正文：行政审批流程。' },
    'f-2': { text: '乙正文：预算科目调整。' },
    'f-3': { text: '丙正文：值班排班表。' },
    'f-4': { text: '丁正文：设备台账。' },
  };

  const { run, reader } = ingest(index, { layout, files, onlyFileNames: new Set(['乙.md']) });
  const result = await run();

  // The filter is a *read* filter, not a walk filter: the run still reports what the
  // walk met (4 files, the directory is not one), and it adds exactly the named file.
  assert.equal(result.filesSeen, 4, 'filesSeen 仍描述遍历看到的文件数');
  assert.equal(result.documents, 1);
  assert.deepEqual(result.skipped, { unsupported: 0, tooLarge: 0, unchanged: 0 });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(reader.calls, ['f-2'], '其余三个文件的 reader 一次都不能被调用');
  assert.equal(result.bytesRead > 0, true, '被选中的文件是真的读了');

  assert.equal(index.progress().documents, 1);
  assert.equal(index.search({ query: '预算科目' }).length, 1);
  assert.deepEqual(index.search({ query: '行政审批' }), [], '没被选中的文件不得入库');
  assert.deepEqual(index.search({ query: '设备台账' }), []);

  // An empty Set means "no file matches", which is *not* the same as "no filter": the
  // one reading a caller cannot have meant is a full crawl behind an empty list.
  const empty = ingest(index, { layout, files, onlyFileNames: new Set() });
  const nothing = await empty.run();
  assert.equal(nothing.documents, 0);
  assert.equal(nothing.filesSeen, 4);
  assert.deepEqual(empty.reader.calls, []);
  assert.equal(index.progress().documents, 1, '空集合不得新建任何文档');

  // A non-Set is refused before anything is read: an array would silently match
  // nothing (Set.has vs Array.includes), i.e. a clean run that reads nothing.
  const refused = ingest(index, { layout, files, onlyFileNames: ['乙.md'] });
  await assert.rejects(refused.run, (error) => {
    assert.equal(error.code, 'KB_INGEST_INVALID_ARGUMENT');
    assert.equal(error.reason, 'invalid-only-file-names');
    return true;
  });
  assert.deepEqual(refused.reader.calls, [], '被拒的参数不得开始下载');
  assert.equal(refused.disk.requests.length, 0, '被拒的参数不得发起列表请求');
});

// ---------------------------------------------------------------------------
// Case 3c: `force` — a re-read the resume probe would have skipped.
// ---------------------------------------------------------------------------

test('force 跳过续跑探针：unchanged 文档被重读并真正重写（bodies 回填的关键）', async (t) => {
  const { index } = await tempIndex(t);
  // The provider revision is the fixture's md5, which is derived from the file *id*
  // only — so the second version of this document has the same revision while its
  // bytes differ. That is exactly the state a forced re-read exists for.
  const layout = { [GROUP]: [diskItem({ id: 'f-1', name: '热处理规程.txt' })] };
  const first = ingest(index, { layout, files: { 'f-1': { text: '第一版正文：退火温度 420 摄氏度，保温 30 分钟。' } } });
  assert.equal((await first.run()).documents, 1);
  assert.equal(index.search({ query: '退火温度' }).length, 1);

  const files = { 'f-1': { text: '第二版正文：淬火介质改为液氮，冷速提高。' } };

  // Without `force` the probe answers "unchanged" — the stored text stays the old one
  // and nothing is downloaded. This half proves the probe still works as before.
  const incremental = ingest(index, { layout, files });
  const skipped = await incremental.run();
  assert.equal(skipped.skipped.unchanged, 1);
  assert.equal(skipped.documents, 1, 'unchanged 计入覆盖数，与既有语义一致');
  assert.deepEqual(incremental.reader.calls, [], '未 force 时 unchanged 文档不下载');
  assert.deepEqual(index.search({ query: '液氮' }), [], '旧正文仍在库里');

  // With `force` the bytes are read and the row is rewritten — including `bodies`,
  // which the store's own no-op fast path would have skipped.
  const forced = ingest(index, { layout, files, force: true });
  const reread = await forced.run();
  assert.deepEqual(forced.reader.calls, ['f-1'], 'force 必须真的重读这一份');
  assert.equal(reread.skipped.unchanged, 0, 'force 不得把任何文档算成 unchanged');
  assert.equal(reread.documents, 1);
  assert.equal(reread.bytesRead > 0, true);
  assert.deepEqual(reread.failures, []);

  assert.equal(index.search({ query: '液氮' }).length, 1, '新正文必须可搜');
  assert.deepEqual(index.search({ query: '退火温度' }), [],
    'force 必须重写 chunks，而不是被 store 的 no-op 快路径吞掉');
  assert.match(index.bodyFor('f-1').text, /液氮/u, '可读正文（bodies）也必须换成新的');
  assert.equal(index.bodyFor('f-1').degraded, false, '重写后不再是检索词汤');
  assert.equal(index.progress().documents, 1, '重写不新增文档');

  // A force run over an unchanged corpus still rewrites and still reports one document:
  // "forced" is a statement about the read, not about the bytes having moved.
  const again = ingest(index, { layout, files, force: true });
  const third = await again.run();
  assert.equal(third.skipped.unchanged, 0);
  assert.deepEqual(again.reader.calls, ['f-1']);
  assert.equal(index.search({ query: '液氮' }).length, 1);

  // A non-boolean `force` is a named refusal, not a truthy read.
  const refused = ingest(index, { layout, files, force: 'yes' });
  await assert.rejects(refused.run, (error) => {
    assert.equal(error.code, 'KB_INGEST_INVALID_ARGUMENT');
    assert.equal(error.reason, 'invalid-force');
    return true;
  });
  assert.deepEqual(refused.reader.calls, []);
});

// ---------------------------------------------------------------------------
// Case 3d: `backfill` — the repair probe that can actually finish.
// ---------------------------------------------------------------------------

/**
 * A store double shaped like a real one: every id in `indexed` already has a row, and
 * only the ids in `bodiesWithText` have a readable body.
 *
 * `hasDocument` answers **true for every indexed id** — that is not a convenience, it
 * is the defect: a row that predates the `bodies` table carries the current revision,
 * so the resume probe says "indexed, skip" about a document nobody can read.
 */
function fakeIndexedStore({ indexed, bodiesWithText }) {
  const counts = { upsert: 0, hasDocument: 0, hasBody: 0 };
  const handle = {
    upsertDocument() {
      counts.upsert += 1;
      return { changed: true, indexed: true, chunks: 1 };
    },
    hasDocument(input) {
      counts.hasDocument += 1;
      return indexed.has(String(input?.documentId)) === true;
    },
    hasBody(documentId) {
      counts.hasBody += 1;
      return bodiesWithText.has(String(documentId));
    },
  };
  return { counts, handle };
}

test('backfill 只补缺正文：只有 1 篇有正文 → reader 只被调 2 次、那 1 篇计 unchanged', async () => {
  const layout = {
    [GROUP]: [
      diskItem({ id: 'f-1', name: '甲.txt' }),
      diskItem({ id: 'f-2', name: '乙.txt' }),
      diskItem({ id: 'f-3', name: '丙.txt' }),
    ],
  };
  const files = {
    'f-1': { text: '甲正文：正文已存在的文档。' },
    'f-2': { text: '乙正文：缺正文的文档之一。' },
    'f-3': { text: '丙正文：缺正文的文档之二。' },
  };
  const store = fakeIndexedStore({
    indexed: new Set(['f-1', 'f-2', 'f-3']),
    // 三篇都已索引，只有 f-1 有可读正文。
    bodiesWithText: new Set(['f-1']),
  });

  const { run, reader } = ingest(store.handle, { layout, files, backfill: true });
  const result = await run();

  assert.deepEqual(reader.calls, ['f-2', 'f-3'], '只重读缺正文的两篇，f-1 不得被下载');
  assert.equal(result.skipped.unchanged, 1, '已有正文的那篇必须计 unchanged');
  assert.equal(result.documents, 3, 'unchanged 仍计入覆盖数（与既有语义一致）');
  assert.equal(result.bytesRead > 0, true, '两篇缺正文的真的读了');
  assert.equal(store.counts.upsert, 2, '回填写入两篇');
  assert.equal(store.counts.hasBody, 3, '每篇都要问一次正文在不在');
  // 关键：回填路径**不能**退回 `hasDocument`。它对这 3 篇全答「已索引」，
  // 一退回去就变成 0 次读取，也就是真机上那个「永远补不完」。
  assert.equal(store.counts.hasDocument, 0, '回填时不得再问 hasDocument');
  assert.deepEqual(result.failures, []);
});

test('backfill 在没有 hasBody 的假件上降级到续跑探针，而不是抛', async () => {
  // 注入的索引可能只实现了 hasDocument/upsertDocument（历史契约）。回填必须按
  // `typeof index.hasBody === 'function'` 降级，不能因为少一个方法就把整个抓取打断。
  const counts = { hasDocument: 0, upsert: 0 };
  const bareIndex = {
    hasDocument(input) {
      counts.hasDocument += 1;
      return ['f-1', 'f-2', 'f-3'].includes(String(input?.documentId));
    },
    upsertDocument() {
      counts.upsert += 1;
      return { changed: true, indexed: true, chunks: 1 };
    },
  };
  const { run, reader } = ingest(bareIndex, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-1', name: '甲.txt' }),
        diskItem({ id: 'f-2', name: '乙.txt' }),
        diskItem({ id: 'f-3', name: '丙.txt' }),
      ],
    },
    files: {
      'f-1': { text: '甲正文' },
      'f-2': { text: '乙正文' },
      'f-3': { text: '丙正文' },
    },
    backfill: true,
  });

  const result = await run();
  assert.equal(result.skipped.unchanged, 3, '没有 hasBody 时退回续跑探针，三篇都算 unchanged');
  assert.deepEqual(reader.calls, [], '降级路径不得凭空重读');
  assert.equal(counts.hasDocument, 3);
  assert.equal(counts.upsert, 0);

  // 非布尔的 backfill 是具名拒绝，不是"读成真"。
  const refused = ingest(bareIndex, { layout: { [GROUP]: [] }, files: {}, backfill: 'yes' });
  await assert.rejects(refused.run, (error) => {
    assert.equal(error.code, 'KB_INGEST_INVALID_ARGUMENT');
    assert.equal(error.reason, 'invalid-backfill');
    return true;
  });
});

test('backfill 可续跑：真索引 + 上限截断，连续两次调用读到不重叠的文档、bodies 严格增长', async (t) => {
  const { index, dataDir } = await tempIndex(t);
  const ids = ['f-1', 'f-2', 'f-3', 'f-4', 'f-5', 'f-6'];
  const layout = {
    [GROUP]: ids.map((id, position) => diskItem({ id, name: `文档${position + 1}.txt` })),
  };
  // 每篇都超过单次字节上限，所以一次调用只读得动一篇 —— 这是真机
  // `documents 541 / bytesRead 268MB / continues true` 的缩影。
  const files = Object.fromEntries(ids.map((id, position) => [id, {
    text: `文档编号第${position + 1}号：` + 'b'.repeat(900),
  }]));
  const limits = { maxBytes: 900 };

  // 1) 先建出一份"行齐全"的索引（六篇都有正文）。
  assert.equal((await ingest(index, { layout, files }).run()).documents, 6);
  assert.equal(bodyCount(index, ids), 6, '前置：六篇此时都有正文');

  // 2) 把前三篇的正文删掉 —— `bodies` 表引入之前建的索引就是这个形状。
  dropBodies(dataDir, ['f-1', 'f-2', 'f-3']);
  assert.equal(bodyCount(index, ids), 3, '前置：只剩三篇有正文');

  // 3) 每次调用只推进一篇，正文行数必须逐次 +1，且读到的是**新**文档。
  const runs = [];
  let previousBodies = bodyCount(index, ids);
  for (let round = 0; round < 3; round += 1) {
    const attempt = ingest(index, { layout, files, backfill: true, limits });
    const outcome = await attempt.run();
    const bodies = bodyCount(index, ids);
    runs.push({ calls: [...attempt.reader.calls], documents: outcome.documents, bodies, truncated: outcome.truncated });
    assert.ok(bodies > previousBodies,
      `第 ${round + 1} 次调用后正文数必须严格增长：${previousBodies} → ${bodies}`);
    previousBodies = bodies;
  }

  // 两次调用读到的是**不同**文档：这就是"再点一次继续推进"，而不是重做同一批。
  assert.deepEqual(runs[0].calls, ['f-1'], '第一次只读第一篇（每次只够读一篇）');
  assert.deepEqual(runs[1].calls, ['f-2'], '第二次从下一篇继续，而不是再读一遍 f-1');
  assert.deepEqual(runs[2].calls, ['f-3']);
  assert.deepEqual(runs[0].calls.filter((id) => runs[1].calls.includes(id)), [],
    '两次读到的文档集合不得重叠');
  assert.deepEqual(runs.map((entry) => entry.bodies), [4, 5, 6], '正文行数逐次 +1');
  assert.deepEqual(runs.map((entry) => entry.documents), [1, 2, 3],
    'documents 是覆盖数：本次读到第几篇（含 unchanged）');
  assert.equal(runs[0].truncated, true, '单次上限内没走完 → 仍然报 continues');

  // 4) 缺正文的都补齐之后再跑一次：一篇都不读、不再截断 —— 这才是"跑完了"。
  const settled = ingest(index, { layout, files, backfill: true, limits });
  const done = await settled.run();
  assert.deepEqual(settled.reader.calls, [], '全部有正文时回填不得再读任何文件');
  assert.equal(done.truncated, false, '没有待回填的文档时不再截断');
  assert.equal(done.documents, 6, '六篇全部计入覆盖数');
  assert.equal(bodyCount(index, ids), 6, '六篇正文全部补齐');
});

test('force 旧语义不变：全部已有正文也照样全部重读，而 backfill 一篇都不读', async (t) => {
  const { index } = await tempIndex(t);
  const ids = ['f-1', 'f-2', 'f-3'];
  const layout = { [GROUP]: ids.map((id, position) => diskItem({ id, name: `保留${position + 1}.txt` })) };
  const files = Object.fromEntries(ids.map((id, position) => [id, { text: `保留正文第${position + 1}号` }]));

  assert.equal((await ingest(index, { layout, files }).run()).documents, 3);
  assert.equal(bodyCount(index, ids), 3, '前置：三篇都有正文');

  // 同一份状态、两个指令，行为必须相反 —— 这就是"force 没被这次改动顺手改掉"。
  const backfilled = ingest(index, { layout, files, backfill: true });
  const skipped = await backfilled.run();
  assert.deepEqual(backfilled.reader.calls, [], 'backfill：全部已有正文 → 一篇都不重读');
  assert.equal(skipped.skipped.unchanged, 3);

  const forced = ingest(index, { layout, files, force: true });
  const reread = await forced.run();
  assert.deepEqual(forced.reader.calls, ids, 'force：无条件重读全部，与正文在不在无关');
  assert.equal(reread.skipped.unchanged, 0, 'force 不得把任何文档算成 unchanged');
  assert.equal(reread.bytesRead > 0, true);

  // force 与 backfill 同时给出时 force 赢（重建优先于回填）。
  const both = ingest(index, { layout, files, force: true, backfill: true });
  await both.run();
  assert.deepEqual(both.reader.calls, ids, 'force 与 backfill 同时给出时按 force 全读');
});

// ---------------------------------------------------------------------------
// Case 4: the file water level.
// ---------------------------------------------------------------------------

test('maxFiles 触顶：限额 2、五个文件 → truncated、stopReason=max-files、只入库 2 个', async (t) => {
  const { index } = await tempIndex(t);
  const { run, reader } = ingest(index, {
    layout: {
      [GROUP]: Array.from({ length: 5 }, (_, position) => diskItem({
        id: `f-${position + 1}`,
        name: `文件${position + 1}.txt`,
      })),
    },
    files: {
      'f-1': { text: '文件编号第1号 内容甲' },
      'f-2': { text: '文件编号第2号 内容乙' },
      'f-3': { text: '文件编号第3号 内容丙' },
      'f-4': { text: '文件编号第4号 内容丁' },
      'f-5': { text: '文件编号第5号 内容戊' },
    },
    limits: { maxFiles: 2 },
  });

  const result = await run();
  assert.equal(result.filesSeen, 5, '遍历仍看见了全部 5 个文件');
  assert.equal(result.documents, 2, '只有 2 个文件进入索引');
  assert.equal(result.truncated, true);
  assert.equal(result.stopReason, 'max-files');
  assert.equal(result.skipped.unsupported, 0);
  assert.deepEqual(result.failures, []);
  assert.equal(reader.calls.length, 2, '触顶之后不得再下载第 3 个文件');
  assert.equal(index.progress().documents, 2);
  assert.equal(index.search({ query: '文件编号' }).length, 2);
});

// ---------------------------------------------------------------------------
// Case 5: the byte water level.
// ---------------------------------------------------------------------------

test('maxBytes 触顶：限额 900 字节、五个 400 字节文件 → truncated、stopReason=max-bytes', async (t) => {
  const { index } = await tempIndex(t);
  // Exactly 400 bytes each: a prefix in Chinese and an ASCII filler, so UTF-8 byte
  // length is a number this test can predict.
  const padded = (position) => {
    const head = `文件编号第${position}号 `;
    return head + 'a'.repeat(400 - Buffer.byteLength(head));
  };
  const layout = Array.from({ length: 5 }, (_, position) => diskItem({
    id: `f-${position + 1}`,
    name: `大${position + 1}.txt`,
    size: 400,
  }));
  const files = Object.fromEntries(
    Array.from({ length: 5 }, (_, position) => [`f-${position + 1}`, { text: padded(position + 1) }]),
  );

  const { run, reader } = ingest(index, { layout: { [GROUP]: layout }, files, limits: { maxBytes: 900 } });
  const result = await run();

  assert.equal(result.bytesRead, 1200, '字节数按实际读取累计：3 × 400');
  assert.equal(result.documents, 3, '第 4 个文件不再开始读取');
  assert.equal(result.truncated, true);
  assert.equal(result.stopReason, 'max-bytes');
  assert.equal(result.filesSeen, 5);
  assert.equal(reader.calls.length, 3);
  assert.equal(index.search({ query: '文件编号' }).length, 3);
});

// ---------------------------------------------------------------------------
// Case 6: a kind that is not text is skipped, and nothing else changes.
// ---------------------------------------------------------------------------

test('非文本被跳过：一个 .pdf 不下载、不抽取、不入库，整轮仍成功', async (t) => {
  const { index } = await tempIndex(t);
  let extractCalls = 0;
  const extract = (input) => {
    extractCalls += 1;
    return extractText(input);
  };
  const { run, reader } = ingest(index, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-txt', name: '周报.txt' }),
        diskItem({ id: 'f-pdf', name: '手册.pdf', size: 1024 }),
      ],
    },
    files: {
      'f-txt': { text: '本季度的工作周报正文，包含里程碑与风险项。' },
      'f-pdf': { bytes: Buffer.from('%PDF-1.7 binary-ish payload', 'utf8') },
    },
    extract,
  });

  const result = await run();
  assert.equal(result.documents, 1);
  assert.equal(result.filesSeen, 2);
  assert.equal(result.skipped.unsupported, 1, '.pdf 计入 unsupported');
  assert.equal(result.skipped.tooLarge, 0);
  assert.equal(result.skipped.unchanged, 0);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.failures, [], '跳过不是失败');
  assert.equal(extractCalls, 1, 'extract 只被调用于那个 .txt');
  assert.deepEqual(reader.calls, ['f-txt'], '.pdf 根本不该被下载');
  assert.equal(index.search({ query: '里程碑' }).length, 1);
  assert.equal(index.progress().documents, 1);
});

// ---------------------------------------------------------------------------
// Case 7: one bad file does not cost the round.
// ---------------------------------------------------------------------------

test('中间失败继续：第 2 个文件读失败 → 其余仍入库，failures 有记录', async (t) => {
  const { index } = await tempIndex(t);
  const { run } = ingest(index, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-1', name: '正常一.txt' }),
        diskItem({ id: 'f-2', name: '坏掉.txt' }),
        diskItem({ id: 'f-3', name: '正常二.txt' }),
        diskItem({ id: 'f-4', name: '空响应.txt' }),
      ],
    },
    files: {
      'f-1': { text: '第一份正常文档，包含可检索词条：氦氖激光器。' },
      'f-2': new Error('download exploded'),
      'f-3': { text: '第三份正常文档，包含可检索词条：超导磁悬浮。' },
      'f-4': null,
    },
  });

  const result = await run();
  assert.equal(result.documents, 2, '两个正常文件仍然入库');
  assert.equal(result.filesSeen, 4);
  assert.equal(result.failures.length, 2, '两个失败都被记录，不是一个也不是三个');
  assert.equal(result.failures[0].id, 'f-2');
  assert.equal(result.failures[0].name, '坏掉.txt');
  assert.equal(result.failures[0].stage, 'read');
  assert.equal(result.failures[0].code, 'KB_INGEST_READ_FAILED');
  assert.equal(result.failures[1].id, 'f-4', 'readFile 返回 null 也算读失败');
  assert.equal(result.failures[1].code, 'KB_INGEST_READ_FAILED');
  assert.equal(result.failures[1].reason, 'no-bytes');
  assert.equal(result.truncated, false, '失败不是截断');
  assert.equal(index.search({ query: '氦氖激光器' }).length, 1);
  assert.equal(index.search({ query: '超导磁悬浮' }).length, 1);
  assert.equal(index.progress().documents, 2);
});

// ---------------------------------------------------------------------------
// Cancellation: a signal throws, it never returns a shorter answer.
// ---------------------------------------------------------------------------

test('signal 中止立即抛：遍历前中止不发起请求，读盘中止不吞掉部分结果', async (t) => {
  const { index } = await tempIndex(t);

  const before = new AbortController();
  const beforeReason = new Error('cancelled before the walk');
  before.abort(beforeReason);
  const frozen = ingest(index, {
    layout: { [GROUP]: [diskItem({ id: 'f-1', name: '甲.txt' })] },
    files: { 'f-1': { text: '正文' } },
    signal: before.signal,
  });
  await assert.rejects(frozen.run, (error) => error === beforeReason);
  assert.equal(frozen.disk.requests.length, 0, '已中止的 signal 不得发起任何列表请求');
  assert.equal(frozen.reader.calls.length, 0);

  // Aborted from inside the reader: the abort must surface after that await, so the
  // caller never receives `{ documents: 1 }` for a cancelled scan.
  const during = new AbortController();
  const duringReason = new Error('cancelled during the read');
  const layout = { [GROUP]: [diskItem({ id: 'f-1', name: '甲.txt' }), diskItem({ id: 'f-2', name: '乙.txt' })] };
  const disk = fakeDisk(layout);
  await assert.rejects(
    () => ingestKnowledgeRoot({
      root: GROUP,
      fetchGroupList: disk.fetchGroupList,
      createdByUsn: CREATOR_USN,
      signal: during.signal,
      readFile: async (item) => {
        during.abort(duringReason);
        return { bytes: Buffer.from(`正文 ${item.id}`, 'utf8') };
      },
      index,
    }),
    (error) => error === duringReason,
  );
  assert.equal(index.progress().documents, 0, '中止的这轮不得留下任何文档');
});

// ---------------------------------------------------------------------------
// A dead directory is reported, not fatal.
// ---------------------------------------------------------------------------

test('目录列表失败：记进 failures、其余目录仍入库、整轮不抛', async (t) => {
  const { index } = await tempIndex(t);
  const listingError = Object.assign(new Error('listing failed'), {
    code: 'UPSTREAM_REJECTED',
    reason: 'listing-failed',
  });
  const { run } = ingest(index, {
    layout: {
      [GROUP]: [
        diskItem({ id: 'f-1', name: '根目录甲.txt' }),
        diskDirectory({ id: 'dir-x', name: '打不开的目录' }),
        diskItem({ id: 'f-2', name: '根目录乙.txt' }),
      ],
      'dir-x': listingError,
    },
    files: {
      'f-1': { text: '根目录第一份文档：台风路径复盘。' },
      'f-2': { text: '根目录第二份文档：雨季施工安排。' },
    },
  });

  const result = await run();
  assert.equal(result.documents, 2);
  assert.equal(result.filesSeen, 2, '目录不算文件');
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].stage, 'walk');
  assert.equal(result.failures[0].id, 'dir-x');
  assert.equal(result.failures[0].code, 'UPSTREAM_REJECTED');
  assert.equal(result.failures[0].reason, 'listing-failed');
  assert.equal(result.truncated, false, '一个目录失败不是访问量截断');
  assert.equal(index.search({ query: '台风路径' }).length, 1);
});

// ---------------------------------------------------------------------------
// The other read shape: a local path (what `knowledge.read` leases).
// ---------------------------------------------------------------------------

test('readFile 可返回本地路径（artifact.path）：只读前缀即可入库', async (t) => {
  const { index, dataDir } = await tempIndex(t);
  const payloadDir = join(dataDir, 'payload');
  await mkdir(payloadDir, { recursive: true });
  const payloadPath = join(payloadDir, '纪要.md');
  await writeFile(payloadPath, '# 会议纪要\n\n本次讨论了引力波探测的噪声抑制。\n', 'utf8');

  const { run } = ingest(index, {
    layout: { [GROUP]: [diskItem({ id: 'f-1', name: '纪要.md' })] },
    files: { 'f-1': { path: payloadPath } },
  });

  const result = await run();
  assert.equal(result.documents, 1);
  assert.equal(result.bytesRead > 0, true);
  assert.equal(index.search({ query: '噪声抑制' }).length, 1, '从磁盘前缀读出的正文必须可搜');
});

// ---------------------------------------------------------------------------
// extractText itself: the four rules that keep the text path honest.
// ---------------------------------------------------------------------------

test('extractText：UTF-8 BOM 被去掉，不留下首字符', () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('索引正文', 'utf8')]);
  const result = extractText({ name: 'a.txt', bytes });
  assert.equal(result.ok, true);
  assert.equal(result.text, '索引正文');
  assert.equal(result.truncated, false);
});

test('extractText：无效 UTF-8 字节变成替换字符，绝不抛', () => {
  const result = extractText({ name: 'broken.log', bytes: Buffer.from([0x41, 0xe4, 0xb8, 0xff, 0x42]) });
  assert.equal(result.ok, true);
  assert.equal(result.text.startsWith('A'), true);
  assert.equal(result.text.endsWith('B'), true);
  assert.equal(result.text.includes('\uFFFD'), true, '坏字节用 U+FFFD 顶替');
});

test('extractText：白名单外具名拒绝，2 MiB 上限截断而不拒绝', () => {
  const pdf = extractText({ name: '手册.PDF', bytes: Buffer.from('%PDF-1.7', 'utf8') });
  assert.equal(pdf.ok, false);
  assert.equal(pdf.code, 'KB_EXTRACT_UNSUPPORTED_KIND');
  assert.equal(pdf.reason, 'extension:pdf', '大写扩展名归一为小写');

  assert.equal(extractText({ name: 'NOTES.TXT', bytes: Buffer.from('x', 'utf8') }).ok, true);
  assert.equal(extractText({ name: 'Makefile', bytes: Buffer.from('x', 'utf8') }).reason, 'extension:none');
  assert.equal(extractText({ name: '.gitignore', bytes: Buffer.from('x', 'utf8') }).reason, 'extension:none');

  const big = Buffer.alloc(KB_EXTRACT_LIMITS.maxTextBytes + 10, 0x61);
  const truncated = extractText({ name: 'big.log', bytes: big });
  assert.equal(truncated.ok, true, '超限不拒绝');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.text.length, KB_EXTRACT_LIMITS.maxTextBytes);
});

test('extractText：白名单扩展名下其实是二进制 → 具名拒绝；UTF-16 文本不算二进制', () => {
  const binary = extractText({
    name: 'fake.txt',
    bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x61]),
  });
  assert.equal(binary.ok, false);
  assert.equal(binary.code, 'KB_EXTRACT_UNSUPPORTED_KIND');
  assert.equal(binary.reason, 'binary-content');

  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('中文', 'utf16le')]);
  const decoded = extractText({ name: 'windows.txt', bytes: utf16 });
  assert.equal(decoded.ok, true);
  assert.equal(decoded.text, '中文', '带 BOM 的 UTF-16 必须按 UTF-16 解码，否则中文全是替换字符');
});

test('isIndexableName 与 TEXT_EXTENSIONS 完全一致', () => {
  for (const extension of TEXT_EXTENSIONS) {
    assert.equal(isIndexableName(`a.${extension}`), true, `${extension} 应在白名单内`);
    assert.equal(isIndexableName(`目录/子目录/a.${extension.toUpperCase()}`), true, '判定不区分大小写');
  }
  for (const name of ['a.pdf', 'a.docx', 'a.xlsx', 'a.zip', 'Makefile', '.gitignore', '', '无扩展名', null]) {
    assert.equal(isIndexableName(name), false, `${String(name)} 不得被判定为可索引`);
  }
  assert.equal(Object.isFrozen(TEXT_EXTENSIONS), true);
});
