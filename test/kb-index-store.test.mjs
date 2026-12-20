import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve, sep } from 'node:path';

import {
  KB_CHUNK,
  KB_INDEX_DIR,
  KB_INDEX_VERSION,
  KbIndexError,
  openKbIndex,
  kbIndexPath,
  spaceKeyOf,
  toSearchTokens,
  chunkDocumentText,
  flattenDocumentText,
} from '../src/kb/index-store.mjs';
import {
  KB_READ_DEFAULT_MAX_CHARS,
  KB_READ_MAX_CHARS,
  KB_READ_SPILL_SAFE_CHARS,
  KB_READ_SAFE_MAX_CHARS,
  createKbRead,
  kbModelView,
} from '../src/kb/tools-impl.mjs';

/**
 * The local knowledge index, asserted against the five gates that matter.
 *
 * Two things are deliberately *not* asserted. First, no hard-coded bm25 number:
 * `bm25()` is normalized by corpus size and by each term's inverse document
 * frequency, and SQLite clamps a non-positive IDF to a tiny epsilon, so an absolute
 * score means nothing outside the corpus that produced it. What is asserted is the
 * contract a caller depends on — which documents come back, that `score` is a
 * comparable number, that the list descends, and that the heavier document wins.
 * Second, no absolute file path: the index file name is a hash, so the tests assert
 * the *relationship* between two files (different, existing, distinct) instead.
 *
 * Temporary directories live under `N:\pi-tmp\t3-index` (the isolated volume; see
 * the project's temp-file rule). Each fixture registers exactly one `after` hook
 * that closes every handle it opened and only then removes the `mkdtemp` child this
 * file itself created — a single hook, because `node:test` runs `after` hooks in
 * registration order and a close registered *after* the removal would fail on
 * Windows with `EBUSY`.
 */

const TEST_BASE = process.env.ECPAN_KB_INDEX_TEST_DIR ?? join('N:\\', 'pi-tmp', 't3-index');

async function tempDir(prefix) {
  try {
    await mkdir(TEST_BASE, { recursive: true });
  } catch (error) {
    throw new Error(`The isolated temp volume is not available at ${TEST_BASE}: ${error.message}`);
  }
  return mkdtemp(join(TEST_BASE, prefix));
}

/**
 * Remove one directory this test created.
 *
 * Guarded on purpose: the project forbids deleting anything outside the temp tree it
 * owns, and a mistaken `path` here would be the one way to break that rule.
 */
async function removeOwnDir(path) {
  const base = resolve(TEST_BASE) + sep;
  const target = resolve(path) + sep;
  if (!target.startsWith(base)) {
    throw new Error(`refusing to remove a directory outside ${TEST_BASE}: ${path}`);
  }
  await rm(path, { recursive: true, force: true, maxRetries: 5 });
}

/** A clock that advances one second per read, so `updatedAt` is observable. */
function tickingClock(start = 1_700_000_000_000) {
  let value = start;
  return () => {
    value += 1_000;
    return value;
  };
}

/**
 * One temp directory plus every handle opened in it, torn down in order.
 *
 * `open` and `track` both register their closer with the fixture, so a test can
 * close an index early (or open a raw `DatabaseSync` on the same file to inspect it)
 * without having to think about teardown order.
 */
async function fixture(t, prefix) {
  const dir = await tempDir(prefix);
  const closers = [];
  t.after(async () => {
    for (const close of [...closers].reverse()) {
      try {
        close();
      } catch {
        // A handle that is already closed (or failed to open) needs no second
        // failure; the directory removal below is what teardown must complete.
      }
    }
    await removeOwnDir(dir);
  });
  return {
    dir,
    open(options = {}) {
      const index = openKbIndex({ dataDir: dir, now: tickingClock(), ...options });
      closers.push(() => index.close());
      return index;
    },
    track(close) {
      closers.push(close);
      return close;
    },
  };
}

const SPACE = Object.freeze({
  providerId: 'ecpan',
  cloudSubject: 'u-alpha',
  accountEpoch: 1,
  rootId: '750780',
});

function spaceKey(overrides = {}) {
  return spaceKeyOf({ ...SPACE, ...overrides });
}

// ---------------------------------------------------------------------------
// Case 1: the whole reason the index exists.
// ---------------------------------------------------------------------------

test('a document is found by its body even though neither its title nor its path carries the query', async (t) => {
  const { open } = await fixture(t, 'case-1-');
  const index = open({ spaceKey: spaceKey() });

  // Six documents, because bm25's IDF is only meaningful when the query term is in
  // fewer than half the corpus (`索引` is in 2 of these 6).
  index.upsertDocument({
    documentId: 'doc-hit',
    revision: { md5: 'md5-hit', version: 3 },
    title: '2026 年第二季度工作汇报.docx',
    path: '/groups/750780/files/organization/q2-report.docx',
    text: '本季度完成云盘群组空间的正文离线索引能力落地。离线索引覆盖全部附件与会议纪要，'
      + '离线索引的增量更新在十分钟内完成。为保证可复用，离线索引的抽取结果按块落盘。',
  });
  index.upsertDocument({
    documentId: 'doc-light',
    revision: { md5: 'md5-light' },
    title: '会议纪要说明.docx',
    path: '/groups/750780/files/minutes/notes.docx',
    text: '附件与统计口径的说明如下：正文索引采用按块切分的方式，块与块之间保留重叠。'
      + '其余内容为流程说明，与检索无关。',
  });
  index.upsertDocument({
    documentId: 'doc-plain-1',
    revision: 'v1',
    title: '研发投入统计.docx',
    path: '/groups/750780/files/plain/one.docx',
    text: '研发投入与排期的统计口径，按项目汇总后上报。',
  });
  index.upsertDocument({
    documentId: 'doc-plain-2',
    revision: 'v1',
    title: '组织架构调整.docx',
    path: '/groups/750780/files/plain/two.docx',
    text: '组织架构调整的通知，涉及三个小组的职责划分。',
  });
  index.upsertDocument({
    documentId: 'doc-plain-3',
    revision: 'v1',
    title: '培训计划.docx',
    path: '/groups/750780/files/plain/three.docx',
    text: '培训计划与考试安排，覆盖新手入职的前两周。',
  });
  index.upsertDocument({
    documentId: 'doc-plain-4',
    revision: 'v1',
    title: '差旅报销流程.docx',
    path: '/groups/750780/files/plain/four.docx',
    text: '差旅报销的流程说明，附件需包含发票与审批单。',
  });

  const report = index.progress();
  assert.equal(report.documents, 6);
  assert.equal(report.chunks, 6);
  assert.ok(Number.isSafeInteger(report.updatedAt), 'updatedAt must be an epoch-millisecond number');

  // The hit: the query words appear in the body only. A filename search — the only
  // search the cloud offers — could never answer this.
  const hits = index.search({ query: '离线索引' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].documentId, 'doc-hit');
  assert.equal(hits[0].title, '2026 年第二季度工作汇报.docx');
  assert.equal(hits[0].path, '/groups/750780/files/organization/q2-report.docx');
  assert.deepEqual(hits[0].revision, { md5: 'md5-hit', version: 3 });
  assert.ok(Number.isFinite(hits[0].score), 'score must be a comparable number');
  assert.ok(hits[0].score > 0, 'a real hit must score above zero');

  // A single bigram query returns every document that contains it, and orders the
  // heavier, shorter one first: `doc-hit` has the term four times in ~90 characters,
  // `doc-light` has it once in a body of the same size.
  const broad = index.search({ query: '索引' });
  assert.deepEqual(broad.map((hit) => hit.documentId), ['doc-hit', 'doc-light']);
  assert.ok(broad[0].score > broad[1].score, 'the heavier document must rank strictly higher');
  for (let position = 1; position < broad.length; position += 1) {
    assert.ok(broad[position - 1].score >= broad[position].score, 'results descend by score');
  }

  // The title is display metadata, not searchable text: `汇报` is in the hit's
  // title and in no body, so it must find nothing. That asymmetry is the point of
  // body indexing, and it is why a caller must not expect a filename to match.
  assert.deepEqual(index.search({ query: '汇报' }), []);

  // A query with nothing cut out of it is an empty result, not an error.
  assert.deepEqual(index.search({ query: '   ！？  ' }), []);

  // The limit is honoured and capped rather than trusted.
  assert.equal(index.search({ query: '索引', limit: 1 }).length, 1);
});

// ---------------------------------------------------------------------------
// Case 2: Chinese is answered by bigrams, on both sides of the index.
// ---------------------------------------------------------------------------

test('a two-character Chinese query hits the bigram index, and the cutting rule is the documented one', async (t) => {
  const { open } = await fixture(t, 'case-2-');

  // The cutting rule itself, so a regression in it fails here rather than as a
  // mysterious empty result later.
  assert.equal(toSearchTokens('数智能力'), '数智 智能 能力');
  assert.equal(toSearchTokens('数智能力开发组管理总控表'), '数智 智能 能力 力开 开发 发组 组管 管理 理总 总控 控表');
  // Latin/digit runs keep their shape; CJK runs are cut; a space separates the two.
  assert.equal(toSearchTokens('v1.2 版本'), 'v1.2 版本');
  assert.equal(toSearchTokens('第3版 v1.2'), '第 3 版 v1.2');
  // A lone CJK character is kept (there is no bigram to cut it into).
  assert.equal(toSearchTokens('第'), '第');
  // Full-width input is normalized first, so a query typed with a Chinese IME matches.
  assert.equal(toSearchTokens('Ｖ１.２'), 'v1.2');
  // Punctuation is a hard boundary: the cross-punctuation pair `力开` does not exist,
  // and the query side is cut the same way, so both sides agree.
  assert.equal(toSearchTokens('数智能力，开发组！'), '数智 智能 能力 开发 发组');
  // A joiner survives only *inside* a Latin token.
  assert.equal(toSearchTokens('v1.'), 'v1');
  assert.equal(toSearchTokens('node-sqlite'), 'node-sqlite');

  const index = open({ spaceKey: spaceKey() });
  index.upsertDocument({
    documentId: 'doc-table',
    revision: { md5: 'md5-table' },
    title: 'quarterly.xlsx',
    path: '/groups/750780/files/quarterly.xlsx',
    text: '数智能力开发组管理总控表用于统计研发投入与交付节奏。',
  });

  // The brief's experiment: store `数智能力开发组管理总控表`, search the two-character
  // word `数智`. Without pre-cutting this returns nothing (case 5 proves that); with
  // it, the word is one stored token and the query is exact.
  const twoChar = index.search({ query: '数智' });
  assert.equal(twoChar.length, 1);
  assert.equal(twoChar[0].documentId, 'doc-table');

  // A pair that sits *inside* the stored string rather than at its start works too,
  // because every adjacent pair was stored, not just the first.
  assert.deepEqual(index.search({ query: '控表' }).map((hit) => hit.documentId), ['doc-table']);
  // A longer Chinese query is the AND of its bigrams, all of which are present.
  assert.deepEqual(index.search({ query: '数智能力' }).map((hit) => hit.documentId), ['doc-table']);
  // A pair that is not in the text at all is not a hit, and the default mode says so
  // rather than quietly widening the query to the one bigram it does contain.
  assert.deepEqual(index.search({ query: '能力总' }), []);
  // The recall side is explicit, never implicit: `any` is what returns the document
  // for a query the default refuses.
  assert.deepEqual(
    index.search({ query: '能力总', mode: 'any' }).map((hit) => hit.documentId),
    ['doc-table'],
  );
  // An unknown mode is a rejected query, not a silent default.
  assert.throws(
    () => index.search({ query: '数智', mode: 'some' }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_QUERY_INVALID',
  );

  // The stored chunk body really is the pre-cut form — this is what the FTS table
  // indexes, and reading it back is the cheapest way to prove it.
  index.close();
  const stored = new DatabaseSync(index.filePath);
  const bodies = stored.prepare('SELECT body FROM chunks WHERE documentId = ? ORDER BY seq').all('doc-table');
  stored.close();
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].body.startsWith('数智 智能 能力 力开'), 'chunks.body must hold space-separated bigrams');
  assert.ok(!bodies[0].body.includes('数智能力开发'), 'the raw run must not be stored as one token');
});

// ---------------------------------------------------------------------------
// Case 3: resuming an interrupted scan.
// ---------------------------------------------------------------------------

test('hasDocument answers the resume question for the exact revision, and an unchanged upsert writes no chunks', async (t) => {
  const { open, dir } = await fixture(t, 'case-3-');

  const index = open({ spaceKey: spaceKey() });

  const first = index.upsertDocument({
    documentId: 'doc-1',
    revision: { md5: 'md5-a', version: 3 },
    title: '甲文档.docx',
    path: '/groups/750780/files/doc-1.docx',
    text: '第一版正文，讲的是排期与交付。',
  });
  assert.deepEqual(first, { documentId: 'doc-1', changed: true, indexed: true, chunks: 1 });

  // Indexed at this exact revision ⇒ skip.
  assert.equal(index.hasDocument({ documentId: 'doc-1', revision: { md5: 'md5-a', version: 3 } }), true);
  // Any other revision ⇒ re-read. A narrower revision is a different revision: the
  // comparison is exact, never "same md5 so probably fine".
  assert.equal(index.hasDocument({ documentId: 'doc-1', revision: { md5: 'md5-a', version: 4 } }), false);
  assert.equal(index.hasDocument({ documentId: 'doc-1', revision: { md5: 'md5-a' } }), false);
  assert.equal(index.hasDocument({ documentId: 'doc-1', revision: { md5: 'md5-b', version: 3 } }), false);
  assert.equal(index.hasDocument({ documentId: 'doc-1', revision: 'v3' }), false);
  // An unknown document is never indexed, whatever revision is asked about.
  assert.equal(index.hasDocument({ documentId: 'doc-missing', revision: { md5: 'md5-a', version: 3 } }), false);
  // A string revision round-trips as a string.
  index.upsertDocument({ documentId: 'doc-str', revision: 'v7', title: '乙', path: '/p/b', text: '排期说明。' });
  assert.equal(index.hasDocument({ documentId: 'doc-str', revision: 'v7' }), true);
  assert.equal(index.hasDocument({ documentId: 'doc-str', revision: 'V7' }), false);

  // Re-running the same upsert is idempotent: no new chunks, and an honest `false`.
  const before = index.progress();
  const again = index.upsertDocument({
    documentId: 'doc-1',
    revision: { md5: 'md5-a', version: 3 },
    title: '甲文档（改名）.docx',
    path: '/groups/750780/files/doc-1.docx',
    text: '第一版正文，讲的是排期与交付。',
  });
  assert.deepEqual(again, { documentId: 'doc-1', changed: false, indexed: false, chunks: 1 });
  const after = index.progress();
  assert.equal(after.chunks, before.chunks, 'a repeated upsert must not add chunks');
  assert.equal(after.documents, before.documents);
  // Title/path still refresh on the cheap path: a rename is not a re-index, but the
  // displayed name must not go stale either.
  const renamed = index.search({ query: '排期' }).find((hit) => hit.documentId === 'doc-1');
  assert.equal(renamed.title, '甲文档（改名）.docx');

  // A real revision change replaces the chunks: the old text stops being findable.
  const multiChunk = `${'甲'.repeat(400)} 开头标记 甲 ${'乙'.repeat(200)} 结尾标记词`;
  assert.ok(chunkDocumentText(flattenDocumentText(multiChunk)).length >= 2, 'the fixture must span two chunks');
  const grown = index.upsertDocument({
    documentId: 'doc-long',
    revision: 'v1',
    title: '长文档.docx',
    path: '/groups/750780/files/long.docx',
    text: multiChunk,
  });
  assert.ok(grown.chunks >= 2, `a ${KB_CHUNK.size}-character window must split this text`);
  assert.deepEqual(index.search({ query: '结尾' }).map((hit) => hit.documentId), ['doc-long']);

  const shrunk = index.upsertDocument({
    documentId: 'doc-long',
    revision: 'v2',
    title: '长文档.docx',
    path: '/groups/750780/files/long.docx',
    text: '第二版只剩一句话：排期已确认。',
  });
  assert.equal(shrunk.chunks, 1);
  assert.deepEqual(index.search({ query: '结尾' }), [], 'the old revision must leave the index');
  assert.deepEqual(index.search({ query: '排期已确认' }).map((hit) => hit.documentId), ['doc-long']);

  // `close()` must release the connection, so a second open of the same space sees
  // exactly what the first one committed. (On Windows a leaked handle would keep the
  // file locked, which is also why the fixture removes the directory only after this.)
  const expected = { ...index.progress() };
  index.close();
  assert.throws(
    () => index.search({ query: '排期' }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_CLOSED',
  );
  assert.throws(
    () => index.upsertDocument({ documentId: 'x', revision: 'v1', text: '' }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_CLOSED',
  );
  // Closing twice is not a failure: a disposer may run after an explicit close.
  index.close();
  assert.ok(existsSync(index.filePath), 'close must not remove the index file');

  const reopened = open({ spaceKey: spaceKey() });
  assert.deepEqual({ ...reopened.progress() }, expected);
  assert.equal(reopened.hasDocument({ documentId: 'doc-1', revision: { md5: 'md5-a', version: 3 } }), true);
  assert.equal(reopened.search({ query: '离线索引' }).length, 0);
  // The second handle points at the same file, so the "reopen" is real and not a
  // second, empty index next to the first.
  assert.equal(reopened.filePath, index.filePath);
  assert.equal(kbIndexPath({ dataDir: dir, spaceKey: spaceKey() }), index.filePath);

  // An index written under another schema revision is refused, not read with the
  // wrong layout. The failed open must also release its handle — the next `rm` of the
  // directory would otherwise fail on Windows.
  reopened.close();
  const tamper = new DatabaseSync(index.filePath);
  tamper.exec('PRAGMA user_version = 99');
  tamper.close();
  assert.throws(
    () => openKbIndex({ dataDir: dir, spaceKey: spaceKey() }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_SCHEMA_VERSION',
  );
});

// ---------------------------------------------------------------------------
// Case 4: one index file per account generation, never a shared table.
// ---------------------------------------------------------------------------

test('two account generations get separate index files and never see each other documents', async (t) => {
  const { open, dir } = await fixture(t, 'case-4-');

  const keyA = spaceKey({ accountEpoch: 1 });
  const keyB = spaceKey({ accountEpoch: 2 });
  assert.notEqual(keyA, keyB);

  const indexA = open({ spaceKey: keyA });
  const indexB = open({ spaceKey: keyB });

  // Isolation is a filename, so there is no `WHERE spaceKey = ?` that a forgotten
  // clause could drop.
  assert.notEqual(indexA.filePath, indexB.filePath);
  assert.ok(indexA.filePath.endsWith('.sqlite'));
  assert.ok(indexB.filePath.endsWith('.sqlite'));
  assert.ok(indexA.filePath.includes(`${sep}${KB_INDEX_DIR}${sep}`));
  assert.ok(existsSync(indexA.filePath), 'the first index file must exist on disk');
  assert.ok(existsSync(indexB.filePath), 'the second index file must exist on disk');
  assert.equal(kbIndexPath({ dataDir: dir, spaceKey: keyA }), indexA.filePath);

  // Same document id, same body, different account generation: the two must stay
  // apart even though everything except the key is identical.
  const text = '同一个云盘文档，两个账号代际各存一份。离线索引与正文检索。';
  indexA.upsertDocument({ documentId: 'doc-shared', revision: 'v1', title: 'A 代际的文档.docx', path: '/a/doc.docx', text });
  indexB.upsertDocument({ documentId: 'doc-shared', revision: 'v1', title: 'B 代际的文档.docx', path: '/b/doc.docx', text });

  const fromA = indexA.search({ query: '离线索引' });
  const fromB = indexB.search({ query: '离线索引' });
  assert.equal(fromA.length, 1);
  assert.equal(fromB.length, 1);
  assert.equal(fromA[0].title, 'A 代际的文档.docx');
  assert.equal(fromB[0].title, 'B 代际的文档.docx');
  assert.ok(!fromA.some((hit) => hit.title === 'B 代际的文档.docx'));
  assert.ok(!fromB.some((hit) => hit.title === 'A 代际的文档.docx'));
  assert.equal(indexA.progress().documents, 1);
  assert.equal(indexB.progress().documents, 1);
  // Same revision, different space: the second space still had to index it itself.
  assert.equal(indexA.hasDocument({ documentId: 'doc-shared', revision: 'v1' }), true);
  assert.equal(indexB.hasDocument({ documentId: 'doc-shared', revision: 'v1' }), true);

  // A third space with a different root is a third file even in the same account.
  const indexC = open({ spaceKey: spaceKey({ rootId: '750781' }) });
  assert.notEqual(indexC.filePath, indexA.filePath);
  assert.deepEqual(indexC.search({ query: '离线索引' }), []);
  assert.equal(indexC.progress().documents, 0);

  // The key is required and must be complete: a default would merge accounts, so an
  // incomplete key is a hard error carrying a stable code, never a fallback.
  const incomplete = [
    undefined,
    null,
    '',
    '   ',
    'ecpan:u-alpha:1',
    'ecpan::1:750780',
    'ecpan:u-alpha::750780',
    'ecpan:u-alpha:x:750780',
    'ecpan:u-alpha:1:750780:extra',
    { providerId: 'ecpan', cloudSubject: 'u-alpha', accountEpoch: 1 },
    { providerId: '', cloudSubject: 'u-alpha', accountEpoch: 1, rootId: '750780' },
    { providerId: 'ecpan', cloudSubject: 'u:alpha', accountEpoch: 1, rootId: '750780' },
  ];
  for (const candidate of incomplete) {
    assert.throws(
      () => openKbIndex({ dataDir: dir, spaceKey: candidate }),
      (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_SPACE_KEY_INCOMPLETE',
      `space key ${JSON.stringify(candidate)} must be refused`,
    );
  }
  // A data directory is required for the same reason: no implicit default path.
  assert.throws(
    () => openKbIndex({ dataDir: '', spaceKey: keyA }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_DATA_DIR_INVALID',
  );
  // The four-part object form and the built string name the same file.
  assert.equal(kbIndexPath({ dataDir: dir, spaceKey: SPACE }), indexA.filePath);
  assert.equal(spaceKeyOf(SPACE), 'ecpan:u-alpha:1:750780');
});

// ---------------------------------------------------------------------------
// Case 5: the falsification — what the default tokenizer cannot do.
// ---------------------------------------------------------------------------

test('the default tokenizer cannot answer a two-character query on the same text, which is why it is pre-cut', async (t) => {
  const { open, track } = await fixture(t, 'case-5-');

  const RAW = '数智能力开发组管理总控表用于统计研发投入与交付节奏。';

  // The control: a plain FTS5 table with the default tokenizer and the *uncut* text,
  // exactly what a naive implementation would build.
  const naive = new DatabaseSync(':memory:');
  track(() => naive.close());
  naive.exec("CREATE VIRTUAL TABLE naive_fts USING fts5(body, tokenize='unicode61')");
  naive.prepare('INSERT INTO naive_fts (body) VALUES (?)').run(RAW);

  const countOf = (query) => naive.prepare('SELECT count(*) AS n FROM naive_fts WHERE naive_fts MATCH ?').get(query).n;

  // Every realistic Chinese query is 0 against it...
  assert.equal(countOf('数智'), 0, 'the default tokenizer cannot find a two-character word');
  assert.equal(countOf('控表'), 0);
  assert.equal(countOf('管理'), 0);
  assert.equal(countOf('"数智"'), 0);
  assert.equal(countOf('数智 智能 能力'), 0);
  // ...while the text looks present, because `unicode61` treats the whole CJK run as
  // *one* token. Only the entire run matches: the bareword query tokenizes into the
  // same single token, and a quoted *prefix* of it matches nothing, which is the
  // proof that the token is the run and not its opening characters.
  assert.equal(countOf(RAW), 1, 'the uncut run is stored, as one token');
  assert.equal(countOf('"数智能力开发组管理总控表"'), 0, 'no prefix of the run is a token');

  // The same text through this module: cut into bigrams before it is stored.
  const index = open({ spaceKey: spaceKey() });
  index.upsertDocument({
    documentId: 'doc-raw',
    revision: { md5: 'md5-raw' },
    title: '总控表.xlsx',
    path: '/groups/750780/files/control-table.xlsx',
    text: RAW,
  });
  assert.equal(index.search({ query: '数智' }).length, 1);
  assert.equal(index.search({ query: '控表' }).length, 1);
  assert.equal(index.search({ query: '管理' }).length, 1);
  index.close();

  // The same SQLite build, the same text, the same query — only the cutting differs,
  // so the 0 above is a property of the tokenizer and not of the fixture.
  const cut = new DatabaseSync(index.filePath);
  track(() => cut.close());
  assert.equal(cut.prepare('SELECT count(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?').get('"数智"').n, 1);
  assert.equal(cut.prepare('SELECT body FROM chunks WHERE documentId = ?').get('doc-raw').body.includes('数智 智能'), true);
  // And the naive table still answers 0 for the very query that now returns a hit.
  assert.equal(countOf('数智'), 0);
});

// ---------------------------------------------------------------------------
// Case 6: the address a body hit could not otherwise be opened by.
// ---------------------------------------------------------------------------

test('the directory a document was listed in round-trips, and an address nobody stated stays absent', async (t) => {
  const { open, track } = await fixture(t, 'case-6-');

  const index = open({ spaceKey: spaceKey() });
  index.upsertDocument({
    documentId: 'doc-nested',
    revision: { md5: 'md5-nested' },
    title: '嵌套文档.txt',
    path: '群组空间/研发/嵌套文档.txt',
    dirId: '2000',
    text: '嵌套目录里的正文，讲的是低温泵压力复测。',
  });
  index.upsertDocument({
    documentId: 'doc-root',
    revision: { md5: 'md5-root' },
    title: '根目录文档.txt',
    path: '群组空间/根目录文档.txt',
    text: '根目录里的正文，讲的是退火温度曲线。',
  });

  const nested = index.search({ query: '低温泵' });
  assert.equal(nested.length, 1);
  assert.equal(nested[0].dirId, '2000', '命中必须带上文档被列出时所在的目录');

  // A row whose directory was never reported carries no `dirId` key at all: absent
  // is the fact "the walk did not say", while `''` would read like an id.
  const root = index.search({ query: '退火温度' });
  assert.equal(root.length, 1);
  assert.equal(Object.hasOwn(root[0], 'dirId'), false, '没有地址时不得出现空字符串 dirId');

  // Trimmed, because a padded provider id names a directory that does not exist.
  index.upsertDocument({
    documentId: 'doc-padded',
    revision: 'v1',
    title: '空白目录.txt',
    dirId: '  2001  ',
    text: '空白目录的正文，讲的是台风路径复盘。',
  });
  assert.equal(index.search({ query: '台风路径' })[0].dirId, '2001');

  // An illegal address is refused by name instead of being stored unusable.
  assert.throws(
    () => index.upsertDocument({ documentId: 'doc-bad', revision: 'v1', dirId: 42, text: '非法目录。' }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_DOCUMENT_INVALID',
  );
  assert.throws(
    () => index.upsertDocument({ documentId: 'doc-bad', revision: 'v1', dirId: 'x'.repeat(201), text: '非法目录。' }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_DOCUMENT_INVALID',
  );
  // ...and no half-written row was left behind by either refusal.
  assert.deepEqual(index.search({ query: '非法目录' }), []);

  // A file that moved between folders does not get re-extracted (its bytes, hence
  // its revision, are unchanged), but its address must still follow: keeping the
  // old directory on the cheap path is the same unopenable hit in slow motion.
  const moved = index.upsertDocument({
    documentId: 'doc-nested',
    revision: { md5: 'md5-nested' },
    title: '嵌套文档.txt',
    path: '群组空间/研发/嵌套文档.txt',
    dirId: '2002',
    text: '嵌套目录里的正文，讲的是低温泵压力复测。',
  });
  assert.deepEqual(moved, { documentId: 'doc-nested', changed: false, indexed: false, chunks: 1 });
  assert.equal(index.search({ query: '低温泵' })[0].dirId, '2002', '内容没变不等于地址没变：快路径必须刷新 dirId');

  // An upsert that omits the address keeps the known one, exactly as an omitted
  // title keeps the stored name: a re-index that cannot learn the directory must
  // not blank it, or the document goes back to being unopenable.
  index.upsertDocument({
    documentId: 'doc-nested',
    revision: { md5: 'md5-nested-v2' },
    title: '嵌套文档.txt',
    text: '第二版正文，仍然在讲低温泵压力。',
  });
  assert.equal(index.search({ query: '低温泵' })[0].dirId, '2002', '没有声明地址的重切不得抹掉已知地址');

  // The column itself, because the search result could in principle be assembled
  // from anywhere: the address is stored on the row, and the file is schema 2.
  index.close();
  const raw = new DatabaseSync(index.filePath);
  track(() => raw.close());
  assert.equal(raw.prepare('SELECT dirId FROM documents WHERE documentId = ?').get('doc-nested').dirId, '2002');
  assert.equal(raw.prepare('SELECT dirId FROM documents WHERE documentId = ?').get('doc-root').dirId, '');
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version, KB_INDEX_VERSION);
});

// ---------------------------------------------------------------------------
// Case 7: an index written before the address existed is refused, not read.
// ---------------------------------------------------------------------------

test('a version 1 index file is refused by KB_INDEX_SCHEMA_VERSION and left untouched', async (t) => {
  const { dir, track } = await fixture(t, 'case-7-');
  // The directory is normally created by the first open; here the file has to exist
  // *before* one, because the point is a file this module never wrote.
  await mkdir(join(dir, KB_INDEX_DIR), { recursive: true });
  const filePath = kbIndexPath({ dataDir: dir, spaceKey: spaceKey() });

  // The real v1 layout: `documents` without `dirId`. No chunk is needed, because
  // the refusal happens on `PRAGMA user_version` before any statement reads a table.
  const legacy = new DatabaseSync(filePath);
  track(() => legacy.close());
  legacy.exec(`
    CREATE TABLE documents (
      documentId TEXT PRIMARY KEY NOT NULL,
      revision TEXT NOT NULL,
      title TEXT NOT NULL,
      path TEXT NOT NULL,
      parserVersion INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    PRAGMA user_version = 1;
  `);
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 1);
  assert.ok(KB_INDEX_VERSION > 1, 'current revision must be above 1, otherwise this case proves nothing');

  assert.throws(
    () => openKbIndex({ dataDir: dir, spaceKey: spaceKey() }),
    (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_SCHEMA_VERSION',
  );
  // The refused open changed nothing: an in-place "upgrade" would keep answering
  // searches with rows whose address can never be learned.
  assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(
    legacy.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('documents') WHERE name = 'dirId'").get().n,
    0,
  );
});

test('索引把「可读正文」和「检索词」分开存：chunk 里是 bigram，bodies 里是原文', async (t) => {
  // 现场证据：kb_read 对一份已索引的 .xlsx 返回「数智 智化 化能 能力 力平 平台」——
  // 因为 upsertDocument 把 toSearchTokens() 的结果当成了 chunk 正文存进库。
  const { open } = await fixture(t, 'body-split-');
  const index = open({ spaceKey: spaceKey() });
  const readable = '数智化能力平台 磐基 2.0 运行面 10.153.244.141';
  index.upsertDocument({
    documentId: 'doc-1',
    revision: { md5: 'a'.repeat(32), version: 1, parserVersion: 1 },
    title: '资产盘点-现网.xlsx',
    path: 'a/b.xlsx',
    dirId: 'dir-1',
    text: readable,
    parserVersion: 1,
  });

  const body = index.bodyFor('doc-1');
  assert.ok(body, 'a freshly indexed document must have a body');
  assert.equal(body.degraded, false, 'new rows carry readable text');
  assert.match(body.text, /数智化能力平台/u, '可读正文必须保留原样');
  assert.ok(!/\S \S \S \S/u.test(body.text.slice(0, 40)), '不能是两字窗拼起来的词汤');
  assert.ok(index.search({ query: '能力平台' }).length > 0, '检索仍然命中');
});

test('documentsAtPath 按 path 反查（path 不是键）；rewrite:true 绕过 (revision, parserVersion) 的 no-op 快路径', async (t) => {
  // 这两条是 `kb_index({ paths, mode:'full' })` 在存储层的两个前提：能按命中里的
  // path 找回地址，且"强制重读"真的会重写 bodies/chunks，而不是被快路径吞掉。
  const { open } = await fixture(t, 'path-lookup-');
  const index = open({ spaceKey: spaceKey() });
  const path = '群组空间\\研发\\甲.txt';

  index.upsertDocument({
    documentId: 'doc-a',
    revision: { md5: 'md5-a' },
    title: '甲.txt',
    path,
    dirId: 'dir-a',
    text: '第一版正文：退火温度 420 摄氏度。',
  });
  index.upsertDocument({
    documentId: 'doc-b',
    revision: { md5: 'md5-b' },
    title: '乙.txt',
    path: '群组空间\\研发\\乙.txt',
    dirId: 'dir-a',
    text: '乙正文：值班排班。',
  });

  const rows = index.documentsAtPath(path);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].documentId, 'doc-a');
  assert.equal(rows[0].dirId, 'dir-a', 'dirId 是重走时要用的起点');
  assert.equal(rows[0].title, '甲.txt');
  assert.equal(rows[0].path, path);

  // 同一个 path 可以有多行（历史行、搬迁过的文件）：返回列表，由调用方逐条重读，
  // 而不是赌一行、把另一个文件悄悄改错。
  index.upsertDocument({
    documentId: 'doc-c',
    revision: { md5: 'md5-c' },
    title: '甲.txt',
    path,
    dirId: 'dir-old',
    text: '旧路径上的同名文档。',
  });
  const shared = index.documentsAtPath(path);
  assert.equal(shared.length, 2);
  assert.deepEqual(shared.map((row) => row.documentId).sort(), ['doc-a', 'doc-c']);

  // 认不出的 path 是空列表，不是错误：这一层没有"拒绝"的语义，报告由调用方负责。
  assert.deepEqual(index.documentsAtPath('群组空间\\研发\\不存在.txt'), []);

  for (const bad of [null, 42, '', 'x'.repeat(5_000), 'a\nb']) {
    assert.throws(
      () => index.documentsAtPath(bad),
      (error) => error instanceof KbIndexError && error.code === 'KB_INDEX_QUERY_INVALID',
      `documentsAtPath(${JSON.stringify(bad)}) 必须具名拒绝`,
    );
  }

  // 同一个 revision 的第二次写入走快路径：不重写任何 chunk/body。这正是
  // `mode:'full'` 必须能绕开的东西——否则重新下载的正文会被丢掉，bodies 永远补不上。
  const skipped = index.upsertDocument({
    documentId: 'doc-a',
    revision: { md5: 'md5-a' },
    title: '甲.txt',
    path,
    dirId: 'dir-a',
    text: '第二版正文：液氮冷速标定。',
  });
  assert.equal(skipped.indexed, false, '同 revision 默认走 no-op 快路径');
  assert.match(index.bodyFor('doc-a').text, /退火温度/u, '快路径不重写正文');

  const rewritten = index.upsertDocument({
    documentId: 'doc-a',
    revision: { md5: 'md5-a' },
    title: '甲.txt',
    path,
    dirId: 'dir-a',
    text: '第二版正文：液氮冷速标定。',
    rewrite: true,
  });
  assert.equal(rewritten.indexed, true, 'rewrite:true 必须真的重写');
  assert.equal(rewritten.changed, true);
  assert.match(index.bodyFor('doc-a').text, /液氮冷速/u, 'bodies 跟着换成新正文');
  assert.deepEqual(index.search({ query: '退火温度' }), [], '旧正文必须从检索词里消失');
  assert.equal(index.search({ query: '液氮冷速' }).length, 1);
});

// ---------------------------------------------------------------------------
// Case 8: kb_read over the **real** store — the safe cap and offset paging.
// ---------------------------------------------------------------------------

/**
 * `src/index.mjs`'s `localBodyOf` hands the store a fixed 120 000-character fetch bound
 * (`KB_READ_FETCH_MAX_CHARS`) whatever `maxChars` the model asked for: the *fetch* window
 * and the *page* are different things, and the store's own `totalChars` is what keeps a
 * cut legible. This double keeps that split honest on a real index file.
 */
function localReadLatestOf(index, fetchChars = 120_000) {
  return async ({ documentId }) => index.bodyFor(documentId, fetchChars);
}

test('真索引上 kb_read 的单次正文不超过安全上限，offset 能把整篇读完（含尾部）', async (t) => {
  const { open } = await fixture(t, 'read-cap-');
  const index = open({ spaceKey: spaceKey() });

  // The field workbook that produced the spill: ~110 000 characters of readable text
  // (215 chunks in the local index), with a head and a tail a test can look for.
  // 100 000 characters of source is deliberate: the chunked body this store serves is
  // ~11% longer, and it must stay under the 120 000-character **fetch** ceiling
  // (`KB_READ_FETCH_MAX_CHARS`) — that ceiling is why `readWindowOf` has a "past the
  // readable window" branch at all, and it is asserted separately in `kb-tools-impl`.
  const head = '标题：资产盘点-现网';
  const tail = '末行：合计 237 台';
  const source = head + '数'.repeat(100_000 - head.length - tail.length) + tail;
  index.upsertDocument({
    documentId: 'doc-long',
    revision: { md5: 'c'.repeat(32), version: 4, parserVersion: 1 },
    title: '资产盘点-现网.xlsx',
    path: '数智能力开发组管理总控表/资产盘点-现网.xlsx',
    dirId: 'dir-1',
    text: source,
    parserVersion: 1,
  });
  // The body this store serves is the chunked text joined with `\n\n` (512-character
  // chunks with 50 characters of overlap), so it is a little longer than the source —
  // and it is the *stored* body, not the source, that `kb_read` pages through.
  const body = index.bodyFor('doc-long', 1_000_000).text;
  const characterCount = body.length;
  assert.ok(characterCount > 100_000, '正文足够长，远超声明的安全上限');
  assert.ok(characterCount < 120_000, '正文在单次取回窗口之内，尾段可读');
  assert.equal(index.bodyFor('doc-long').totalChars, characterCount, '索引知道全文长度');
  assert.ok(body.startsWith(head), '存下来的正文保留首行');
  assert.ok(body.endsWith(tail), '存下来的正文保留尾行');

  const read = createKbRead({
    decode: async () => ({ ok: false, code: 'CITATION_MALFORMED' }),
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: '' }),
    readLatest: localReadLatestOf(index),
    now: () => 1_700_000_000_000,
  });

  // Explicit 120 000 — exactly what the model passed on 0.7.32 — is clamped, and the
  // result stays under the measured spill line (13 618 characters).
  const explicit = await read({ documentId: 'doc-long', mode: 'latest', maxChars: 120_000 });
  assert.equal(explicit.maxChars, KB_READ_SAFE_MAX_CHARS, '显式 120000 被压到安全上限');
  assert.ok(KB_READ_MAX_CHARS > KB_READ_SAFE_MAX_CHARS, '120000 仍是内部真上限');
  // 存下来的正文用 `\n\n` 连接 chunk，而换行在 JSON 里占两个字符，所以这一页会比字符上限
  // 略短——这正是转义安全线在工作（纯 CJK 无转义时仍是整整 13 000 字，见 kb-tools-impl）。
  assert.ok(explicit.returnedChars <= KB_READ_SAFE_MAX_CHARS);
  assert.ok(explicit.returnedChars >= KB_READ_SAFE_MAX_CHARS - 100, '只有换行的转义开销，不该缩很多');
  assert.equal(explicit.text.length, explicit.returnedChars);
  assert.ok(JSON.stringify(explicit.text).length - 2 <= KB_READ_SPILL_SAFE_CHARS,
    '这一页转义后也必须落在落盘安全线内');
  assert.equal(explicit.text.slice(0, 40), body.slice(0, 40), '首页从正文第一字开始');
  assert.equal(explicit.textLength, characterCount, 'textLength 是全文长度');
  assert.equal(explicit.truncated, true);
  assert.equal(explicit.hasMore, true);
  assert.equal(explicit.nextOffset, explicit.returnedChars);
  const explicitPayload = JSON.stringify(kbModelView(explicit)).length;
  assert.ok(explicitPayload < 13_618,
    `显式 120000 的请求实际给出 ${explicitPayload} 字 payload，必须低于实测落盘线`);

  // The default page, followed through `nextOffset`, reconstructs the document exactly —
  // including the tail an answer about "一共几台" actually needs.
  let cursor = 0;
  let pages = 0;
  let whole = '';
  for (;;) {
    const page = await read({ documentId: 'doc-long', mode: 'latest', offset: cursor });
    pages += 1;
    assert.equal(page.textLength, characterCount);
    whole += page.text;
    if (!page.hasMore) break;
    assert.equal(page.nextOffset, cursor + page.returnedChars);
    cursor = page.nextOffset;
    assert.ok(pages < 40, '分页必须终止');
  }
  assert.equal(whole.length, characterCount, '从头翻到尾的长度就是全文长度');
  assert.ok(whole.startsWith(head));
  assert.ok(whole.endsWith(tail), '最后一段确实读到了尾行');
  assert.equal(whole.slice(10_000, 10_040), body.slice(10_000, 10_040), '中段也逐字一致');
  assert.equal(pages, Math.ceil(characterCount / KB_READ_DEFAULT_MAX_CHARS));

  // Past the end: an empty page that says why, not a thrown error (a throw is what sent
  // the model to `grep` the spill file and open the workbook with Python).
  const over = await read({ documentId: 'doc-long', mode: 'latest', offset: characterCount + 1 });
  assert.equal(over.text, '');
  assert.equal(over.hasMore, false);
  assert.equal(over.textLength, characterCount);
  assert.match(over.notice, /offset 超出全文长度/u);
});
