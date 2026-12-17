import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve, sep } from 'node:path';

import {
  KB_CHUNK,
  KB_INDEX_DIR,
  KbIndexError,
  openKbIndex,
  kbIndexPath,
  spaceKeyOf,
  toSearchTokens,
  chunkDocumentText,
  flattenDocumentText,
} from '../src/kb/index-store.mjs';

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
