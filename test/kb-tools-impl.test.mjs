import test from 'node:test';
import assert from 'node:assert/strict';

import { createCitation, decodeCitation } from '../src/kb/citation.mjs';
import {
  CITATION_MISSING_PARSER_VERSION,
  KB_COVERAGE_VALUES,
  KB_INDEX_CHUNK_DEFAULT,
  KB_INDEX_CHUNK_MAX,
  KB_INDEX_MODES,
  KB_INDEX_PATH_UNKNOWN,
  KB_INDEX_PATHS_MAX,
  KB_NO_EVIDENCE,
  KB_READ_ANCHOR_LEAD_CHARS,
  KB_READ_DEFAULT_MAX_CHARS,
  KB_READ_MAX_CHARS,
  KB_READ_SPILL_SAFE_CHARS,
  KB_READ_SAFE_MAX_CHARS,
  KB_SEARCH_LIMIT_DEFAULT,
  KbToolImplError,
  createKbIndex,
  createKbRead,
  createKbSearch,
  createSearchAnchorLog,
  kbIndexPathsUnknown,
  kbModelView,
} from '../src/kb/tools-impl.mjs';

/**
 * Fixtures for the two tool bodies.
 *
 * Everything the bodies touch is injected, so these tests never need a Host, a
 * cloud or an index file. The citation tests below are the exception on purpose:
 * they mint and decode with the **real** `citation.mjs`, because the one thing
 * worth proving there is that the real wire format and the real rejection codes
 * reach this module's ordering unchanged.
 */

const AUTHORIZED = '750780';
const UNAUTHORIZED = '517025';
const SECRET = 'k'.repeat(32); // ≥ CITATION_SECRET_MIN_LENGTH
const CLOCK = 1_700_000_000_000;

/** A metadata hit, in the shape `knowledge.search` produces (with extra fields a
 *  provider hands out liberally — `rootUsn` is here so a leak would be visible). */
function metadataHit({
  documentId,
  groupId = AUTHORIZED,
  fileName = '2027 规划',
  parentPath = '数智能力开发组管理总控表/2027',
  score = 1.5,
  citationId,
  evidenceState = 'fresh',
  bodyIndexed = true,
  extra = {},
} = {}) {
  return {
    documentId,
    citationId: citationId ?? `citation-${documentId}`,
    rootId: `group-disk-${groupId}`,
    kind: 'group-disk',
    groupId,
    appFileId: `file-${documentId}`,
    fileName,
    parentPath,
    fileSize: 4_096,
    fileMd5: 'a'.repeat(32),
    version: 3,
    evidenceState,
    bodyIndexed,
    score,
    resource: { kind: 'group-disk', id: `file-${documentId}`, groupId, dirId: groupId, diskType: 2 },
    // Never allowed to reach a model (DESIGN §10 item 2).
    rootUsn: 10054994,
    groupToken: 'group-token-should-never-surface',
    signedUrl: 'https://x.cos.ap-beijing.myqcloud.com/a.pdf?sign=leak',
    ...extra,
  };
}

/** A body hit: what `index-store.mjs` `search()` returns, plus the root it belongs to. */
function bodyHit({ documentId, groupId = AUTHORIZED, title = '2027 规划', score = 4.25 } = {}) {
  return {
    documentId,
    revision: { md5: 'a'.repeat(32), version: 3, parserVersion: 2 },
    title,
    path: '数智能力开发组管理总控表/2027',
    score,
    rootId: `group-disk-${groupId}`,
  };
}

function createSearch({
  metadataHits = [],
  metadataCoverage = { complete: 'unknown', scannedCount: 16 },
  roots = [`group-disk-${AUTHORIZED}`],
  indexHits = [],
  indexError,
  authorized = [AUTHORIZED],
  allowlistThrows = false,
  recordSearch,
} = {}) {
  const calls = { searchKnowledge: [], readIndex: [], allowlist: 0 };
  const kbSearch = createKbSearch({
    searchKnowledge: async (input) => {
      calls.searchKnowledge.push(input);
      return { hits: metadataHits, coverage: metadataCoverage, roots };
    },
    readIndex: async (input) => {
      calls.readIndex.push(input);
      if (indexError !== undefined) throw indexError;
      return indexHits;
    },
    authorizedGroupIds: () => {
      calls.allowlist += 1;
      if (allowlistThrows) throw new Error('grant store unavailable');
      return authorized;
    },
    ...(recordSearch === undefined ? {} : { recordSearch }),
    now: () => CLOCK,
  });
  return { kbSearch, calls };
}

function rejection(predicate) {
  return (error) => {
    assert.ok(error instanceof KbToolImplError, `expected KbToolImplError, got ${String(error)}`);
    return predicate(error);
  };
}

/* -------------------------------------------------------------------------- */
/* 1. the local authorization filter                                           */
/* -------------------------------------------------------------------------- */

test('an unauthorized space is dropped before it becomes a hit: absent from the list, the count, coverage and roots', async () => {
  const { kbSearch, calls } = createSearch({
    // The provider is not a range filter (p0-search-endpoint §3-Q3): its hits may
    // belong to any space, so one of these is out of scope and must disappear.
    metadataHits: [
      metadataHit({
        documentId: 'doc-denied',
        groupId: UNAUTHORIZED,
        fileName: '薪资表.xlsx',
        parentPath: '别的空间/人事',
      }),
    ],
    // The local pass returns an in-scope document: it must survive untouched.
    indexHits: [bodyHit({ documentId: 'doc-allowed' })],
    metadataCoverage: { complete: false, scannedCount: 16 },
    roots: [`group-disk-${AUTHORIZED}`, `group-disk-${UNAUTHORIZED}`],
  });

  // live:true: this case is about the provider pass's scope filter, which only runs
  // when the corpus is consulted (the default answers from the mirror when it can).
  const result = await kbSearch({ query: '规划', live: true });

  assert.equal(result.hits.length, 1, 'exactly one authorized hit may be returned');
  assert.equal(result.hits[0].documentId, 'doc-allowed');
  assert.equal(result.hits[0].groupId, AUTHORIZED);
  assert.equal(result.truncated, false);

  // The denied space may not be named anywhere in the answer — not as a hit, not
  // as a path, not as a root, not as a count. Serializing the whole result is the
  // only assertion that covers every field at once.
  const serialized = JSON.stringify(result);
  for (const leak of ['doc-denied', '薪资表', '别的空间', UNAUTHORIZED, 'group-token-should-never-surface', '10054994']) {
    assert.equal(serialized.includes(leak), false, `the result must not carry ${leak}`);
  }

  // Not counted: one metadata hit arrived, one body hit arrived, and the hit count
  // is 1 — the dropped one bought nothing.
  assert.equal(result.coverage.scannedCount, 16, 'coverage is the scan the provider reported, unchanged');
  assert.equal(result.coverage.complete, false, 'a truncated scan stays truncated, drops or no drops');
  assert.deepEqual([...result.roots], [`group-disk-${AUTHORIZED}`], 'an unauthorized root may not name itself either');

  // The allowlist is read on the call, not cached at construction: revoking a space
  // must take effect on the next search.
  assert.ok(calls.allowlist >= 1);
  assert.equal(calls.searchKnowledge.length, 1);
  assert.equal(calls.readIndex.length, 1);
  assert.equal(calls.searchKnowledge[0].query, '规划');
  assert.equal(calls.searchKnowledge[0].limit, KB_SEARCH_LIMIT_DEFAULT);
  assert.equal(calls.readIndex[0].limit, KB_SEARCH_LIMIT_DEFAULT);

  // The published schema's scan controls are forwarded, not swallowed: a body that
  // ignored `maxDepth` would make the definition it is registered under a lie.
  const forwarded = createSearch({ metadataHits: [metadataHit({ documentId: 'doc-1' })], indexHits: [] });
  await forwarded.kbSearch({ query: '规划', maxDepth: 3, maxItemsPerRoot: 500 });
  assert.equal(forwarded.calls.searchKnowledge[0].maxDepth, 3);
  assert.equal(forwarded.calls.searchKnowledge[0].maxItemsPerRoot, 500);
  await assert.rejects(
    forwarded.kbSearch({ query: '规划', maxDepth: 0 }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );

  // An unreadable allowlist is a refusal, never "allow everything".
  const { kbSearch: blind } = createSearch({ metadataHits: [metadataHit({ documentId: 'doc-1' })], allowlistThrows: true });
  await assert.rejects(blind({ query: '规划' }), rejection((error) => error.code === 'KB_SCOPE_UNAVAILABLE'));

  // A group-scoped hit whose space cannot be proven is dropped, not assumed: an
  // unprovable scope is not an authorized scope.
  const { kbSearch: unprovable } = createSearch({
    metadataHits: [{ documentId: 'doc-x', kind: 'group-disk', fileName: '无根命中.pdf', score: 1 }],
    indexHits: [],
    roots: [],
  });
  await assert.rejects(
    unprovable({ query: '规划' }),
    rejection((error) => error.code === KB_NO_EVIDENCE),
  );
});

/* -------------------------------------------------------------------------- */
/* 2. merge + dedupe                                                          */
/* -------------------------------------------------------------------------- */

test('the same document from metadata and body appears once, keeping the higher score and the metadata-only fields', async () => {
  const { kbSearch } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1', score: 1.5 })],
    indexHits: [bodyHit({ documentId: 'doc-1', score: 4.25 })],
  });

  const result = await kbSearch({ query: '规划', limit: 6, live: true });

  assert.equal(result.hits.length, 1, 'one document is one hit, not one per source');
  const [hit] = result.hits;
  assert.equal(hit.documentId, 'doc-1');
  assert.equal(hit.score, 4.25, 'the surviving hit keeps the higher score, not the first');
  assert.equal(hit.citationId, 'citation-doc-1', 'the metadata pass carries citationId and it must survive the merge');
  assert.equal(hit.evidenceState, 'fresh');
  assert.equal(hit.source, 'metadata');
  assert.equal(result.hits.filter((candidate) => candidate.documentId === 'doc-1').length, 1);

  // The body pass fills a field the metadata pass did not have, and the allowlist
  // still holds after two passes have written into the same object.
  const serialized = JSON.stringify(hit);
  assert.equal(serialized.includes('10054994'), false, 'rootUsn must not survive the merge');
  assert.equal(serialized.includes('group-token-should-never-surface'), false);
  assert.equal(serialized.includes('sign=leak'), false, 'a signed address must not reach a hit at all');

  // Two distinct documents stay two hits, in first-seen order (the passes' scores
  // are not comparable, so this file never re-ranks across sources).
  const { kbSearch: twoSources } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-a', score: 9 })],
    indexHits: [bodyHit({ documentId: 'doc-b', score: 0.1 })],
  });
  const both = await twoSources({ query: '规划', live: true });
  assert.deepEqual(both.hits.map((candidate) => candidate.documentId), ['doc-a', 'doc-b']);

  // `limit` cuts after filtering and de-duplication, so a dropped or merged hit
  // never consumes one of the requested slots.
  const { kbSearch: limited } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' }), metadataHit({ documentId: 'doc-2' })],
    indexHits: [bodyHit({ documentId: 'doc-1' }), bodyHit({ documentId: 'doc-3' })],
  });
  const page = await limited({ query: '规划', limit: 2, live: true });
  assert.deepEqual(page.hits.map((candidate) => candidate.documentId), ['doc-1', 'doc-2']);
  assert.equal(page.truncated, true, 'a cut result must say so');
});

/* -------------------------------------------------------------------------- */
/* 3. NO_EVIDENCE                                                             */
/* -------------------------------------------------------------------------- */

test('no surviving hit is NO_EVIDENCE — never an empty success, and never a quiet []', async () => {
  const { kbSearch, calls } = createSearch({ metadataHits: [], indexHits: [] });

  await assert.rejects(
    kbSearch({ query: '不存在的主题' }),
    rejection((error) => {
      assert.equal(error.code, KB_NO_EVIDENCE);
      assert.equal(error.reason, 'no-authorized-hit');
      assert.equal(error.details.coverage.complete, 'unknown',
        'the refusal carries coverage so the caller can say "未在已扫描范围内找到"');
      return true;
    }),
  );
  assert.equal(calls.searchKnowledge.length, 1, 'both passes are still attempted before giving up');
  assert.equal(calls.readIndex.length, 1);

  // Hits that exist but are all out of scope are not "found": the model must not
  // be able to tell a denied corpus from an empty one.
  const { kbSearch: denied } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-denied', groupId: UNAUTHORIZED })],
    indexHits: [bodyHit({ documentId: 'doc-denied-2', groupId: UNAUTHORIZED })],
    roots: [],
  });
  await assert.rejects(
    denied({ query: '规划' }),
    rejection((error) => error.code === KB_NO_EVIDENCE),
  );

  // An empty allowlist is closed, not open.
  const { kbSearch: noScope } = createSearch({ metadataHits: [metadataHit({ documentId: 'doc-1' })], authorized: [] });
  await assert.rejects(
    noScope({ query: '规划' }),
    rejection((error) => error.code === KB_NO_EVIDENCE),
  );

  // A malformed upstream envelope is an error, not an empty result.
  const kbSearchBroken = createKbSearch({
    searchKnowledge: async () => ({ hits: 'not-an-array' }),
    readIndex: async () => [],
    authorizedGroupIds: () => [AUTHORIZED],
  });
  await assert.rejects(
    kbSearchBroken({ query: '规划' }),
    rejection((error) => error.code === 'KB_UPSTREAM_INVALID'),
  );
});

/* -------------------------------------------------------------------------- */
/* 4. coverage is never optimistically upgraded                               */
/* -------------------------------------------------------------------------- */

test('coverage never gets upgraded: a group walk is unknown, only a cursor-backed root may say true', async () => {
  const triState = (coverage) => {
    assert.ok(KB_COVERAGE_VALUES.includes(coverage.complete), 'coverage.complete must be true, false, or "unknown"');
    return coverage.complete;
  };

  // The group-space endpoints have no completeness cursor: even a fully walked
  // space is 'unknown', and a single search must not turn that into 'true'.
  const { kbSearch } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: 'unknown', scannedCount: 382 },
    roots: [`group-disk-${AUTHORIZED}`],
  });
  const walked = await kbSearch({ query: '规划', live: true });
  assert.equal(triState(walked.coverage), 'unknown');
  assert.equal(walked.coverage.scannedCount, 382);

  // The guard, not a re-derivation: an upstream that *claims* `true` for a group
  // root cannot make this module agree with it (DESIGN §9, "群空间遍历完 → unknown").
  const { kbSearch: optimistic } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: true, scannedCount: 382 },
    roots: [`group-disk-${AUTHORIZED}`],
  });
  assert.equal(triState((await optimistic({ query: '规划', live: true })).coverage), 'unknown');

  // And the other direction: a cursor-backed drive root keeps its `true`, so the
  // guard is precise instead of blanket pessimism.
  const { kbSearch: drive } = createSearch({
    metadataHits: [{ documentId: 'doc-drive', kind: 'drive-root', rootId: 'drive-12', fileName: '预算.xlsx', score: 2 }],
    metadataCoverage: { complete: true, scannedCount: 69 },
    roots: ['drive-12'],
    indexHits: [],
  });
  const complete = await drive({ query: '预算', live: true });
  assert.equal(triState(complete.coverage), true);
  assert.deepEqual([...complete.roots], ['drive-12']);

  // A known-incomplete scan stays false.
  const { kbSearch: truncated } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: false, scannedCount: 2_000 },
  });
  assert.equal(triState((await truncated({ query: '规划', live: true })).coverage), false);

  // Losing the local index narrows recall, so completeness cannot be claimed even
  // when the metadata pass thinks it saw everything.
  const { kbSearch: noIndex } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: true, scannedCount: 69 },
    roots: ['drive-12'],
    indexError: new Error('index closed'),
  });
  const degraded = await noIndex({ query: '规划', live: true });
  assert.equal(triState(degraded.coverage), 'unknown', 'a failed body pass cannot be "complete"');
  assert.equal(degraded.bodyIndex.ok, false);
  assert.equal(degraded.hits.length, 1, 'the metadata pass still answers — narrow, but reported');

  // `strictFreshness` is a filter over this body's own result set: only *proven*
  // fresh hits survive it. A stale hit and a hit with no freshness proof (a local
  // index hit) both go, and the label is what the default keeps.
  const { kbSearch: freshness } = createSearch({
    metadataHits: [
      metadataHit({ documentId: 'doc-fresh', evidenceState: 'fresh' }),
      metadataHit({ documentId: 'doc-stale', evidenceState: 'stale' }),
    ],
    indexHits: [bodyHit({ documentId: 'doc-mirror' })],
  });
  const labelled = await freshness({ query: '规划', live: true });
  assert.deepEqual(
    labelled.hits.map((candidate) => [candidate.documentId, candidate.evidenceState]),
    [['doc-fresh', 'fresh'], ['doc-stale', 'stale'], ['doc-mirror', undefined]],
    'by default a stale hit is returned and labelled, never silently dropped',
  );
  const strict = await freshness({ query: '规划', strictFreshness: true, live: true });
  assert.deepEqual(strict.hits.map((candidate) => candidate.documentId), ['doc-fresh'],
    'strict means proven fresh: stale and unproven hits are dropped, not merely labelled');
  await assert.rejects(
    freshness({ query: '规划', strictFreshness: 'yes' }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );
});

/* -------------------------------------------------------------------------- */
/* 4b. the local pass decides first, without changing the answer              */
/* -------------------------------------------------------------------------- */

/**
 * The local pass now runs *before* the cloud walk starts, because the walk cannot be
 * cancelled and a local answer makes it pure cost (see `createKbSearch`). These cases
 * pin what that must and must not change: the allowlist is still read first, a local
 * hit produces **zero** provider requests, `live: true` still runs both passes and
 * keeps the merge order, and the same failure still decides the call.
 */

test('kb_read 默认 maxChars 不再溢出：默认结果低于实测落盘阈值，且 truncated 时仍报全文长度', async () => {
  // 实测方法：对照三轮真实会话的 `kb_read` 结果与 C:\...\Temp\dsh-spill-*\*.txt 落盘文件——
  // 13 618 字的工具结果**没有**落盘，49 931 字的结果落盘了（框架把完整结果存成文件，
  // 模型只拿到首尾 + 路径，于是又多走一步二次读）。默认值必须明显低于这个上界。
  const EMPIRICAL_SPILL_BOUND_CHARS = 13_618;
  assert.equal(KB_READ_DEFAULT_MAX_CHARS, 6_000, '默认值必须钉死在被验证过的值上');
  assert.ok(
    KB_READ_DEFAULT_MAX_CHARS < EMPIRICAL_SPILL_BOUND_CHARS,
    `默认 ${KB_READ_DEFAULT_MAX_CHARS} 必须低于实测落盘阈值 ${EMPIRICAL_SPILL_BOUND_CHARS}`,
  );

  const big = createKbRead({
    decode: async () => ({ ok: true, payload: {} }),
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: '' }),
    now: () => CLOCK,
    // What the local body reader returns for the field workbook: 6 000 chars served,
    // 110 255 chars known.
    readLatest: async ({ maxChars }) => ({ text: '数'.repeat(maxChars), totalChars: 110_255 }),
  });
  const result = await big({ documentId: 'doc-big', mode: 'latest' });
  const payloadLength = JSON.stringify(result).length;
  assert.equal(result.maxChars, KB_READ_DEFAULT_MAX_CHARS);
  assert.equal(result.text.length, KB_READ_DEFAULT_MAX_CHARS, '默认只服务 6 000 字');
  assert.equal(result.truncated, true, '正文比默认值长时必须标 truncated');
  assert.equal(result.textLength, 110_255, 'truncated 时仍报告全文长度');
  assert.ok(
    payloadLength < EMPIRICAL_SPILL_BOUND_CHARS,
    `默认结果 ${payloadLength} 字必须低于实测落盘阈值 ${EMPIRICAL_SPILL_BOUND_CHARS}`,
  );
});

test('本地命中不得发起云端请求：只读镜像、0 次云端调用、<100ms 返回、如实标注 live:false', async () => {
  const events = [];
  let cloudCalls = 0;
  const search = createKbSearch({
    searchKnowledge: async () => {
      cloudCalls += 1;
      events.push('cloud:start');
      // If this ever runs, it must fail the test rather than hang: a local hit means
      // the walk is never started at all.
      throw new Error('the cloud pass must not start when the local mirror answered');
    },
    readIndex: async () => {
      events.push('body:start');
      events.push('body:end');
      return [bodyHit({ documentId: 'doc-body' })];
    },
    authorizedGroupIds: () => {
      events.push('allowlist');
      return [AUTHORIZED];
    },
    now: () => CLOCK,
  });

  const started = Date.now();
  const result = await search({ query: '规划' });
  const elapsed = Date.now() - started;

  assert.deepEqual(events, ['allowlist', 'body:start', 'body:end'],
    'a local answer must not start the cloud walk (it cannot be cancelled once started)');
  assert.equal(cloudCalls, 0, '本地命中不得发起云端请求');
  assert.ok(elapsed < 100, `本地命中必须在 100ms 内返回，实际 ${elapsed}ms`);
  assert.deepEqual(result.hits.map((hit) => hit.documentId), ['doc-body']);
  assert.equal(result.hits[0].source, 'body');
  assert.equal(result.coverage.live, false, '没有走云端时必须标注 live:false');
  assert.equal(result.coverage.complete, 'unknown', '只查了镜像时 complete 不能声称完整');
  assert.deepEqual({ ...result.bodyIndex }, { ok: true, hits: 1 });
});

test('live:true 时两路都跑，合并结果与哪一路先完成无关', async () => {
  const sleep = (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); });
  const metadataHits = () => [
    metadataHit({ documentId: 'doc-1', score: 1.5 }),
    metadataHit({ documentId: 'doc-2' }),
  ];
  const indexHits = () => [
    bodyHit({ documentId: 'doc-1', score: 4.25 }),
    bodyHit({ documentId: 'doc-3' }),
    bodyHit({ documentId: 'doc-denied', groupId: UNAUTHORIZED }),
  ];
  const build = ({ cloudDelay, localDelay }) => createKbSearch({
    searchKnowledge: async () => {
      await sleep(cloudDelay);
      return {
        hits: metadataHits(),
        coverage: { complete: false, scannedCount: 16 },
        roots: [`group-disk-${AUTHORIZED}`],
      };
    },
    readIndex: async () => {
      await sleep(localDelay);
      return indexHits();
    },
    authorizedGroupIds: () => [AUTHORIZED],
    now: () => CLOCK,
  });

  // `live:true` is the explicit "consult the provider too" path, so it is the one
  // whose merge order still has to be completion-independent.
  const localFirst = await build({ cloudDelay: 20, localDelay: 0 })({ query: '规划', live: true });
  const cloudFirst = await build({ cloudDelay: 0, localDelay: 20 })({ query: '规划', live: true });
  assert.deepEqual(localFirst, cloudFirst, 'the answer may not depend on which pass settles first');
  assert.deepEqual(
    localFirst.hits.map((hit) => hit.documentId),
    ['doc-1', 'doc-2', 'doc-3'],
    'metadata order first, then body-only hits; the unauthorized body hit is still dropped',
  );

  const [merged] = localFirst.hits;
  assert.equal(merged.score, 4.25, 'the higher score wins even when the body hit arrived first');
  assert.equal(merged.citationId, 'citation-doc-1', 'metadata-only fields survive an earlier body hit');
  assert.equal(merged.evidenceState, 'fresh');
  assert.equal(merged.source, 'metadata', 'a duplicate is labelled by the pass that was admitted first');
  assert.equal(JSON.stringify(localFirst).includes(UNAUTHORIZED), false);
  assert.equal(localFirst.coverage.live, true, 'live:true 表示这次确实等到了云端');
});

test('concurrency does not change error precedence: a cloud failure still throws, a local failure still only degrades', async () => {
  // Both reject: the cloud failure is the one that decides the call, exactly as
  // when it was awaited first. The local rejection is consumed in the body, so it
  // must not surface as an unhandled rejection either.
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const cloudError = new KbToolImplError('KB_UPSTREAM_INVALID', 'cloud-walk-failed');
  try {
    const bothFail = createKbSearch({
      searchKnowledge: async () => { throw cloudError; },
      readIndex: async () => { throw new Error('index closed'); },
      authorizedGroupIds: () => [AUTHORIZED],
    });
    await assert.rejects(bothFail({ query: '规划' }), (error) => error === cloudError);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'an early cloud throw must still consume the in-flight local rejection');

  // A malformed envelope still wins over a failing local pass.
  const invalid = createKbSearch({
    searchKnowledge: async () => ({ hits: 'not-an-array' }),
    readIndex: async () => { throw new Error('index closed'); },
    authorizedGroupIds: () => [AUTHORIZED],
  });
  await assert.rejects(
    invalid({ query: '规划' }),
    rejection((error) => error.code === 'KB_UPSTREAM_INVALID'),
  );

  // A local failure alone still answers from metadata, with the local code intact
  // and completeness downgraded — the exact degraded shape `KB_INDEX_UNAVAILABLE`
  // produced before the two passes were started together.
  const indexUnavailable = Object.assign(new Error('no local index'), { code: 'KB_INDEX_UNAVAILABLE' });
  const { kbSearch, calls } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: true, scannedCount: 69 },
    roots: ['drive-12'],
    indexError: indexUnavailable,
  });
  const degraded = await kbSearch({ query: '预算' });
  assert.equal(degraded.hits.length, 1, 'the metadata pass still answers');
  assert.equal(degraded.hits[0].source, 'metadata');
  assert.deepEqual({ ...degraded.bodyIndex }, { ok: false, code: 'KB_INDEX_UNAVAILABLE' });
  assert.equal(degraded.coverage.complete, 'unknown', 'a failed local pass cannot leave completeness at true');
  assert.equal(calls.searchKnowledge.length, 1);
  assert.equal(calls.readIndex.length, 1);

  // A non-array local return is this module's own code, not the caller's.
  const malformed = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    indexHits: { not: 'an array' },
  });
  const served = await malformed.kbSearch({ query: '规划' });
  assert.deepEqual({ ...served.bodyIndex }, { ok: false, code: 'KB_UPSTREAM_INVALID' });
  assert.equal(served.hits.length, 1);
});

/* -------------------------------------------------------------------------- */
/* 5. parserVersion is refused before anything remote                         */
/* -------------------------------------------------------------------------- */

test('a citation without revision.parserVersion is refused before any authorization call or body fetch', async () => {
  const payload = (revision) => ({
    documentId: 'doc-1',
    revision,
    rootId: `group-disk-${AUTHORIZED}`,
    kind: 'group-disk',
    groupId: AUTHORIZED,
    providerId: 'ecpan',
    accountEpoch: 7,
    grantId: 'grant-1',
  });
  const mint = (revision, ttlMs) => createCitation({
    payload: payload(revision),
    secret: SECRET,
    now: () => CLOCK,
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
  const decode = ({ token, now, secret }) => decodeCitation({ token, secret, now });

  const calls = { read: [], verdict: [] };
  const make = (verdictOutcome = { ok: true }) => createKbRead({
    decode,
    secret: SECRET,
    now: () => CLOCK + 1_000,
    verdict: async (input) => {
      calls.verdict.push(input);
      return verdictOutcome;
    },
    readKnowledge: async (input) => {
      calls.read.push(input);
      return { text: '正文', title: '2027 规划', path: '总控表', revision: { md5: 'a'.repeat(32), version: 3, parserVersion: 2 }, url: '/plugins/ecpan-kb/open/x' };
    },
  });

  // The minter accepts md5+version alone (DESIGN §7.4 step 1) — the token decodes
  // fine. The consumer must still refuse it: a body of unknown parser provenance is
  // not evidence about the current text.
  const legacy = mint({ md5: 'a'.repeat(32), version: 3 });
  assert.equal(decodeCitation({ token: legacy, secret: SECRET, now: () => CLOCK + 1_000 }).ok, true,
    'the token really is valid: the rejection below is about parserVersion, not the signature');

  await assert.rejects(
    make()({ citationId: legacy }),
    rejection((error) => {
      assert.equal(error.code, CITATION_MISSING_PARSER_VERSION);
      assert.equal(error.reason, 'revision-parser-version-missing');
      return true;
    }),
  );
  assert.equal(calls.read.length, 0, 'a citation refused on its payload must never cause a body fetch');
  assert.equal(calls.verdict.length, 0, 'and it must not spend an authorization round-trip either');

  // With parserVersion present, the very same shape reads — proving the refusal is
  // caused by the missing field and nothing else.
  const current = mint({ md5: 'a'.repeat(32), version: 3, parserVersion: 2 });
  const read = await make()({ citationId: current });
  assert.equal(read.text, '正文');
  assert.equal(calls.verdict.length, 1);
  assert.equal(calls.read.length, 1);
  assert.equal(calls.read[0].citationId, current, 'the reader gets the token it must re-verify against');
  assert.equal(calls.read[0].documentId, 'doc-1');
  assert.deepEqual({ ...calls.read[0].revision }, { md5: 'a'.repeat(32), version: 3, parserVersion: 2 });

  // The verdict's own codes pass through unchanged (`SCOPE_NOT_GRANTED`,
  // `GRANT_ACCOUNT_CHANGED`, …) — and a failed verdict also blocks the fetch.
  const denied = createKbRead({
    decode,
    secret: SECRET,
    now: () => CLOCK + 1_000,
    verdict: async () => ({ ok: false, code: 'SCOPE_NOT_GRANTED', reason: 'root-ancestry' }),
    readKnowledge: async () => {
      calls.read.push('must-not-happen');
      return { text: '正文' };
    },
  });
  await assert.rejects(
    denied({ citationId: current }),
    rejection((error) => {
      assert.equal(error.code, 'SCOPE_NOT_GRANTED');
      assert.equal(error.reason, 'root-ancestry');
      return true;
    }),
  );
  assert.equal(calls.read.length, 1, 'the denied read never reached readKnowledge');

  // A decode failure passes through its stable code, with no extra explanation.
  const expiredToken = createCitation({ payload: payload({ md5: 'a'.repeat(32), version: 3, parserVersion: 2 }), secret: SECRET, now: () => CLOCK, ttlMs: 1_000 });
  const late = createKbRead({
    decode,
    secret: SECRET,
    now: () => CLOCK + 60_000,
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: 'never' }),
  });
  await assert.rejects(
    late({ citationId: expiredToken }),
    rejection((error) => {
      assert.equal(error.code, 'CITATION_EXPIRED');
      return true;
    }),
  );

  // A citation that was never a citation is an argument error, not a provider call.
  await assert.rejects(
    make()({}),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );
});

/* -------------------------------------------------------------------------- */
/* 6. truncation + the link rule                                              */
/* -------------------------------------------------------------------------- */

test('kb_read truncates to maxChars, reports the full length, and never returns a signed address', async () => {
  const token = createCitation({
    payload: {
      documentId: 'doc-1',
      revision: { md5: 'a'.repeat(32), version: 3, parserVersion: 2 },
      rootId: `group-disk-${AUTHORIZED}`,
      kind: 'group-disk',
      groupId: AUTHORIZED,
      providerId: 'ecpan',
      accountEpoch: 7,
      grantId: 'grant-1',
    },
    secret: SECRET,
    now: () => CLOCK,
  });
  const text = '数'.repeat(100);
  const reads = [];

  const kbRead = createKbRead({
    decode: ({ token: value, now, secret }) => decodeCitation({ token: value, secret, now }),
    secret: SECRET,
    now: () => CLOCK + 1_000,
    verdict: async () => ({ ok: true }),
    readKnowledge: async (input) => {
      reads.push(input);
      return {
        text,
        title: '2027 规划',
        path: '数智能力开发组管理总控表/2027',
        revision: { md5: 'a'.repeat(32), version: 3, parserVersion: 2 },
        // What a provider's download address actually looks like.
        url: 'https://x.cos.ap-beijing.myqcloud.com/a.pdf?sign=deadbeef&q-ak=AKID',
      };
    },
  });

  const result = await kbRead({ citationId: token, maxChars: 10 });
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 10, 'the body is cut to at most maxChars');
  assert.equal(result.text, '数'.repeat(10));
  assert.equal(result.textLength, 100, 'the full length is reported so a cut is legible as a cut');
  assert.equal(result.maxChars, 10);
  assert.equal(result.documentId, 'doc-1');
  assert.equal(result.title, '2027 规划');
  assert.equal('url' in result, false, 'a signed address must not be a field of a result');
  assert.equal(result.linkWithheld, 'signed-url');

  // A short body is returned whole and not flagged.
  const short = createKbRead({
    decode: ({ token: value, now, secret }) => decodeCitation({ token: value, secret, now }),
    secret: SECRET,
    now: () => CLOCK + 1_000,
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: '短文', url: '/plugins/ecpan-kb/open/abc' }),
  });
  const whole = await short({ citationId: token });
  assert.equal(whole.truncated, false);
  assert.equal(whole.text, '短文');
  assert.equal(whole.maxChars, 6_000, '默认 maxChars 压在大结果落盘阈值（实测 13 618 字未落盘）以下');
  assert.equal(whole.url, '/plugins/ecpan-kb/open/abc', 'a stable link is a legitimate field');
  assert.deepEqual({ ...whole.revision }, { md5: 'a'.repeat(32), version: 3, parserVersion: 2 },
    'the citation revision is reported when the reader does not supply one');

  // A body reader that already cut the text must still report the document's real
  // length: `totalChars` is the fact the reader knows, and `textLength` has to be
  // that, not the served slice. The field bug: a 110 255-character workbook answered
  // `textLength: 60000, truncated: false` because the reader sliced before this layer
  // could see the full document.
  const preCut = createKbRead({
    decode: ({ token: value, now, secret }) => decodeCitation({ token: value, secret, now }),
    secret: SECRET,
    now: () => CLOCK + 1_000,
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: '数'.repeat(6_000), totalChars: 110_255 }),
  });
  const cut = await preCut({ citationId: token });
  assert.equal(cut.truncated, true, '正文比 maxChars 长时必须标 truncated');
  assert.equal(cut.textLength, 110_255, 'truncated 时仍要报告全文长度');
  assert.equal(cut.text.length, 6_000, '服务出去的是完整默认上限');
  assert.equal(cut.maxChars, 6_000);

  // The ceiling is a clamp, not an error; a non-positive or fractional bound is.
  // 999 999 is pulled down to the **safe** cap: 120 000 stays the internal fetch ceiling
  // and is no longer reachable from a call. The field bug this pins: on 0.7.32 the model
  // read "硬顶 120000" in this very description, passed 60 000/120 000 explicitly, got a
  // 49 931-character result, the framework spilled it to a temp file, and the turn ended
  // up grepping the file (147 s on one API, 37 s on the other).
  const clamped = await short({ citationId: token, maxChars: 999_999 });
  assert.ok(KB_READ_SAFE_MAX_CHARS < KB_READ_MAX_CHARS, '安全上限必须真的低于内部真上限');
  assert.equal(clamped.maxChars, KB_READ_SAFE_MAX_CHARS);
  assert.equal(clamped.truncated, false);
  await assert.rejects(
    short({ citationId: token, maxChars: 0 }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );
  await assert.rejects(
    short({ citationId: token, maxChars: 1.5 }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );

  // An empty body is a refusal: a read that returns nothing must not read as success.
  const empty = createKbRead({
    decode: ({ token: value, now, secret }) => decodeCitation({ token: value, secret, now }),
    secret: SECRET,
    now: () => CLOCK + 1_000,
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: '' }),
  });
  await assert.rejects(
    empty({ citationId: token }),
    rejection((error) => error.code === 'KB_READ_EMPTY'),
  );

  // Nothing reached readKnowledge for any of the refused calls above.
  assert.equal(reads.length, 1, 'exactly one body fetch: the truncated read');
});

/* -------------------------------------------------------------------------- */
/* 6b. 正文安全上限 + offset 分段：显式大值也压得住，长文档靠游标读完        */
/* -------------------------------------------------------------------------- */

/**
 * A body long enough to need several pages, with unique head/tail markers.
 *
 * The markers matter: a length assertion cannot tell page one from page two, and "did
 * the model get the *tail*" is the question paging exists to answer.
 */
function pagedBody(chars = 24_000) {
  const head = '首段特征词-HEAD';
  const tail = '末段特征词-TAIL';
  return head + '数'.repeat(Math.max(0, chars - head.length - tail.length)) + tail;
}

/**
 * A `kb_read` whose reader behaves like the real one.
 *
 * `readLatest` is handed a **fetch** bound (`offset + page`, see `fetchCharsOf`) and
 * returns that many characters from the document's start, plus the document's real
 * length — exactly what `localBodyOf` does with a stored body.
 */
function pagedReadOf(text, reads = [], { recentQueryOf } = {}) {
  return createKbRead({
    decode: async () => ({ ok: true, payload: {} }),
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text, totalChars: text.length }),
    readLatest: async ({ documentId, maxChars }) => {
      reads.push({ documentId, maxChars });
      return { text: text.slice(0, maxChars), totalChars: text.length };
    },
    ...(recentQueryOf === undefined ? {} : { recentQueryOf }),
    now: () => CLOCK,
  });
}

test('kb_read 显式 maxChars:120000 也超不过安全上限：正文 ≤ 13000、truncated、hasMore、全文长度', async () => {
  // 取值依据：同一台机器、同一条落盘路径下实测 13 618 字不落盘 / 49 931 字落盘，
  // 安全上限取 13 000（低于安全线，留约 600 字给结果外壳的 JSON 开销）。
  assert.equal(KB_READ_SAFE_MAX_CHARS, 13_000, '安全上限必须钉死在被验证过的值上');
  assert.ok(KB_READ_SAFE_MAX_CHARS < 13_618, '安全上限必须低于实测落盘线 13 618');

  const text = pagedBody(24_000);
  const reads = [];
  const read = pagedReadOf(text, reads);
  const result = await read({ documentId: 'doc-long', mode: 'latest', maxChars: 120_000 });

  assert.equal(result.maxChars, KB_READ_SAFE_MAX_CHARS, '显式大值被压到安全上限，而不是报错');
  assert.equal(result.text.length, KB_READ_SAFE_MAX_CHARS, '返回的正文最多就这么长');
  assert.equal(result.returnedChars, KB_READ_SAFE_MAX_CHARS);
  assert.equal(result.offset, 0);
  assert.equal(result.truncated, true, '还有没返回的正文');
  assert.equal(result.hasMore, true);
  assert.equal(result.textLength, text.length, 'textLength 是全文长度，不是这一段的长度');
  assert.equal(result.nextOffset, KB_READ_SAFE_MAX_CHARS, '下一段从上一段结尾开始');
  const payloadLength = JSON.stringify(kbModelView(result)).length;
  assert.ok(payloadLength < 13_618,
    `显式 120000 的请求实际给出 ${payloadLength} 字的 payload，必须仍低于落盘线`);

  // 读取器被要求取回的正是 offset + 本页上限，所以分页时那一段真的在取回窗口里。
  assert.deepEqual(reads, [{ documentId: 'doc-long', maxChars: KB_READ_SAFE_MAX_CHARS }]);

  // maxChars 仍可调小（安全上限只是天花板，不是唯一的取值）。
  const smaller = await read({ documentId: 'doc-long', mode: 'latest', maxChars: 2_000 });
  assert.equal(smaller.maxChars, 2_000);
  assert.equal(smaller.text.length, 2_000);
  assert.equal(smaller.hasMore, true);

  // 引用入口与 documentId 入口共用同一个上限：两条路都不能是绕过口。
  const byCitation = createKbRead({
    decode: async () => ({ ok: true, payload: { documentId: 'doc-long', revision: { parserVersion: 2 } } }),
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text, totalChars: text.length }),
    now: () => CLOCK,
  });
  const cited = await byCitation({ citationId: 'citation-1', maxChars: 120_000 });
  assert.equal(cited.maxChars, KB_READ_SAFE_MAX_CHARS);
  assert.equal(cited.text.length, KB_READ_SAFE_MAX_CHARS);
  assert.equal(cited.hasMore, true);
  assert.equal(cited.textLength, text.length);
});

test('kb_read offset 分段读：两段拼接含首尾特征词、第二段不同，从头翻到尾就是全文', async () => {
  const text = pagedBody(24_000);
  const read = pagedReadOf(text);

  const first = await read({ documentId: 'doc-long', mode: 'latest', maxChars: 120_000 });
  const second = await read({
    documentId: 'doc-long', mode: 'latest', maxChars: 120_000, offset: first.returnedChars,
  });
  assert.equal(first.offset, 0);
  assert.equal(second.offset, first.returnedChars);
  assert.notEqual(second.text, first.text, '第二段必须是另一段正文，不能重复第一段');
  assert.equal(second.text, text.slice(first.returnedChars, first.returnedChars * 2));

  const joined = first.text + second.text;
  assert.ok(joined.startsWith('首段特征词-HEAD'), '两段拼起来仍从原文第一段开始');
  assert.equal(joined, text.slice(0, 2 * KB_READ_SAFE_MAX_CHARS), '两段是相邻的两段');

  // 用默认页长从头翻到尾：nextOffset 一路接下去，最后一页给出尾部的特征词。
  let cursor = 0;
  let pages = 0;
  let whole = '';
  for (;;) {
    const page = await read({ documentId: 'doc-long', mode: 'latest', offset: cursor });
    pages += 1;
    assert.equal(page.offset, cursor);
    assert.equal(page.textLength, text.length, '每一页都报全文长度');
    whole += page.text;
    if (!page.hasMore) break;
    assert.equal(page.truncated, true);
    assert.equal(page.nextOffset, cursor + page.returnedChars, 'nextOffset = offset + returnedChars');
    cursor = page.nextOffset;
    assert.ok(pages < 50, '分页必须终止');
  }
  assert.equal(pages, Math.ceil(text.length / KB_READ_DEFAULT_MAX_CHARS), '按默认页长正好这么多页');
  assert.equal(whole, text, '从 0 一路翻到尾拿到的就是全文');
  assert.ok(whole.startsWith('首段特征词-HEAD'));
  assert.ok(whole.endsWith('末段特征词-TAIL'), '最后一段读到了尾部特征词');
});

test('kb_read offset 越界不抛错：空正文 + hasMore:false + textLength 仍正确', async () => {
  const text = pagedBody(3_000);
  const read = pagedReadOf(text);

  const over = await read({ documentId: 'doc-long', mode: 'latest', offset: text.length + 5_000 });
  assert.equal(over.text, '', '越界时正文为空，但调用本身成功');
  assert.equal(over.returnedChars, 0);
  assert.equal(over.hasMore, false, '越界不能声称还有下一页，否则分页循环停不下来');
  assert.equal(over.truncated, false);
  assert.equal(over.offset, text.length + 5_000);
  assert.equal(over.textLength, text.length, '越界时 textLength 仍是全文长度');
  assert.match(over.notice, /offset 超出全文长度/u, '必须明确写出越界原因');
  assert.equal('nextOffset' in over, false, '没有下一页时不报 nextOffset');

  // offset 恰好等于全文长度也没有字符可返回：同样不抛错。
  const edge = await read({ documentId: 'doc-long', mode: 'latest', offset: text.length });
  assert.equal(edge.text, '');
  assert.equal(edge.hasMore, false);
  assert.equal(edge.textLength, text.length);

  // 读取器只给回前 2 000 字、但知道全文 3 000 字：offset 落在可读窗口之后，
  // 这是另一种"读不到"，原因不同（不是越界），照样不抛错、不循环。
  const prefixOnly = createKbRead({
    decode: async () => ({ ok: true, payload: {} }),
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: text.slice(0, 2_000), totalChars: text.length }),
    readLatest: async () => ({ text: text.slice(0, 2_000), totalChars: text.length }),
    now: () => CLOCK,
  });
  const unreachable = await prefixOnly({ documentId: 'doc-long', mode: 'latest', offset: 2_500 });
  assert.equal(unreachable.text, '');
  assert.equal(unreachable.hasMore, false);
  assert.equal(unreachable.textLength, text.length);
  assert.match(unreachable.notice, /offset 超出本次可读正文/u);

  // 非法游标是具名拒绝，绝不静默归零：归零会让分页循环在第一页打转。
  await assert.rejects(
    read({ documentId: 'doc-long', mode: 'latest', offset: -1 }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );
  await assert.rejects(
    read({ documentId: 'doc-long', mode: 'latest', offset: 1.5 }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );
});

test('kb_read 默认参数下不落盘：模型看到的 payload 低于实测安全线，分页字段都在白名单里', async () => {
  const text = pagedBody(24_000);
  const read = pagedReadOf(text);
  const result = await read({ documentId: 'doc-long', mode: 'latest' });

  assert.equal(result.maxChars, KB_READ_DEFAULT_MAX_CHARS);
  assert.equal(result.text.length, KB_READ_DEFAULT_MAX_CHARS);
  assert.equal(result.hasMore, true);

  const view = kbModelView(result);
  for (const field of ['offset', 'returnedChars', 'hasMore', 'nextOffset', 'textLength', 'maxChars']) {
    assert.ok(field in view, `模型必须看得到 ${field}，否则分段读无从下手`);
  }
  const payloadLength = JSON.stringify(view).length;
  assert.ok(payloadLength < 13_000,
    `默认结果 ${payloadLength} 字必须低于安全线 13 000（实测落盘线 13 618）`);
});

test('kb_read 引号/反斜杠密集的正文也不得超过落盘安全线：按 JSON 转义后的长度再卡一次', async () => {
  // verifier 在 0.7.32 + 字符上限上实测的漏洞：13 000 字**全由引号**组成的正文，渲染后是
  // 26 204 字符 > 实测落盘线 13 618，照样落盘。字符上限看不出转义膨胀（CJK 基本 1:1），
  // 而 xlsx/docx 导出的文本里引号、反斜杠、换行都很常见，所以还需要一层按转义长度卡的。
  assert.equal(KB_READ_SPILL_SAFE_CHARS, 13_000, '转义安全线钉死在被验证过的值上');
  assert.ok(KB_READ_SPILL_SAFE_CHARS < 13_618, '安全线必须低于实测落盘线 13 618');

  const text = '"\\'.repeat(10_000); // 20 000 字，每个字符 JSON 里都占两个
  assert.equal(text.length, 20_000);
  const read = pagedReadOf(text);
  const result = await read({ documentId: 'doc-quotes', mode: 'latest', maxChars: 120_000 });

  const escaped = JSON.stringify(result.text).length - 2;
  assert.ok(escaped <= KB_READ_SPILL_SAFE_CHARS,
    `引号密集正文转义后 ${escaped} 字必须 ≤ 安全线 ${KB_READ_SPILL_SAFE_CHARS}`);
  assert.ok(JSON.stringify(result.text).length <= KB_READ_SPILL_SAFE_CHARS + 2,
    '连 JSON 的两个引号一起算也在安全线内');
  assert.equal(result.maxChars, KB_READ_SAFE_MAX_CHARS, '字符上限本身不变');
  assert.ok(result.returnedChars <= KB_READ_SAFE_MAX_CHARS);
  assert.ok(result.returnedChars < KB_READ_SAFE_MAX_CHARS, '转义密集时必须真的缩短，而不是照发 13 000');
  assert.equal(result.returnedChars, Math.floor(KB_READ_SPILL_SAFE_CHARS / 2), '每字占两个字符：正好一半');
  assert.equal(result.text.length, result.returnedChars);
  assert.equal(result.truncated, true, '被安全线截断仍如实报 truncated');
  assert.equal(result.hasMore, true);
  assert.equal(result.textLength, text.length, 'textLength 仍是全文长度');
  assert.equal(result.nextOffset, result.returnedChars, '下一段从这一段的结尾开始');
  const renderedPayload = JSON.stringify(kbModelView(result)).length;
  assert.ok(renderedPayload < 13_618,
    `模型看到的整段 payload ${renderedPayload} 字必须低于落盘线 13 618`);

  // 默认页长 6 000 本来就是安全的（转义后 12 000），不缩：安全线只在需要时才动正文。
  const byDefault = await read({ documentId: 'doc-quotes', mode: 'latest' });
  assert.equal(byDefault.returnedChars, KB_READ_DEFAULT_MAX_CHARS);
  assert.equal(JSON.stringify(byDefault.text).length - 2, 2 * KB_READ_DEFAULT_MAX_CHARS);
});

test('kb_read 引号密集的正文可以用 offset 翻页读完：每段都在安全线内，拼起来覆盖首尾', async () => {
  const head = '首段特征词-HEAD';
  const tail = '末段特征词-TAIL';
  const text = head + '"\\'.repeat(9_000) + tail; // 18 000 字引号/反斜杠 + 首尾特征词
  const read = pagedReadOf(text);

  let cursor = 0;
  let pages = 0;
  let whole = '';
  const pageTexts = [];
  for (;;) {
    const page = await read({ documentId: 'doc-quotes', mode: 'latest', offset: cursor });
    pages += 1;
    assert.ok(JSON.stringify(page.text).length - 2 <= KB_READ_SPILL_SAFE_CHARS,
      `第 ${pages} 段转义后必须仍在安全线内`);
    assert.ok(page.returnedChars > 0, '分页不能返回空段，否则循环原地打转');
    assert.equal(page.textLength, text.length);
    whole += page.text;
    pageTexts.push(page.text);
    if (!page.hasMore) break;
    assert.equal(page.nextOffset, cursor + page.returnedChars);
    cursor = page.nextOffset;
    assert.ok(pages < 40, '分页必须终止');
  }
  assert.ok(pages > 1, '引号密集的正文确实需要多段');
  assert.notEqual(pageTexts[0], pageTexts[1], '第二段必须是另一段正文');
  assert.equal(whole.length, text.length, '各段拼起来就是全文');
  assert.ok(whole.startsWith(head), '覆盖首段特征词');
  assert.ok(whole.endsWith(tail), '覆盖末段特征词');
  assert.ok(whole.includes(tail));
});

/* -------------------------------------------------------------------------- */
/* 6c. kb_read({ query })：一次就拿到答案所在的那一块                          */
/* -------------------------------------------------------------------------- */

/**
 * 一个 worksheet 块，按生产者 `scripts/extract/sheet.py:71` 的原样写：
 * `"\n=== Sheet: %s ===\n"` + 每行以 `\n` 结束、行内单元格用 ` | ` 连接。
 *
 * 真数据（0.7.32/0.7.33 两轮实测的同一份 110 255 字正文）就是这种形状，
 * 所以这里的 fixture 不是"类似"而是"同一种"：解析方式只在真形状上才值得信任。
 */
function sheetBlockOf(name, lines) {
  return `\n=== Sheet: ${name} ===\n${lines.map((line) => `${line}\n`).join('')}`;
}

/** 表格行：一行五列，够长（≈55 字）以便把 sheet 堆到需要的大小。 */
function assetRows(prefix, count) {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i} | 专属云 | 华东-1 | 10.153.244.${100 + (i % 100)} | SZIDC-node-${i}`);
}

test('kb_read 带 query：命中在第 3 个 sheet 中部时只返回那一张，整张给完 hasMore:false', async () => {
  const SHEET_ONE = sheetBlockOf('数智化能力平台', [
    '业务拓扑 | 池-拓扑资源池 | 所属可用区名称 | 内网IP',
    ...assetRows('数智化能力平台', 130),
  ]);
  const SHEET_TWO = sheetBlockOf('项目管理平台', [
    '业务拓扑 | 池-拓扑资源池 | 所属可用区名称 | 内网IP',
    ...assetRows('项目管理平台', 130),
  ]);
  // 命中词只在第三张表的中部出现一次：上一行就是部署服务，下一行是 IP 与主机名。
  const SHEET_THREE = sheetBlockOf('风险防控智慧监督平台', [
    '部署服务 | 内网IP | 主机名称 | 系统类型 | 负责人',
    ...assetRows('风控网关', 20),
    '智慧风控流程引擎',
    '10.153.244.141 | SZIDC-thinkrisk-001 | Linux | 张三',
    ...assetRows('风控采集', 20),
  ]);
  const text = `${SHEET_ONE}${SHEET_TWO}${SHEET_THREE}`;
  // 头部预览（默认 6 000 字）到不了第三张表：这正是 0.7.32/0.7.33 上模型反复 kb_read 的原因。
  assert.ok(text.indexOf('智慧风控流程引擎') > KB_READ_DEFAULT_MAX_CHARS,
    '正文要够长，默认那一段头部读到不了命中的位置');

  const read = pagedReadOf(text);
  const result = await read({ documentId: 'doc-assets', mode: 'latest', query: '智慧风控流程引擎' });

  assert.equal(result.block, '风险防控智慧监督平台', 'block 必须是命中所在的那张 sheet 名');
  assert.ok(result.text.includes('智慧风控流程引擎'), '命中的词本身必须在返回的正文里');
  assert.ok(result.text.includes('10.153.244.141'), '命中下一行的内容也必须在（那张表整张给回）');
  assert.equal(result.text.includes('=== Sheet: 数智化能力平台 ==='), false,
    '不能把第 1 个 sheet 的标志串带回来');
  assert.equal(result.text.includes('=== Sheet: 项目管理平台 ==='), false,
    '也不能带别的 sheet：只要命中所在的那一张');
  assert.ok(result.text.startsWith('=== Sheet: 风险防控智慧监督平台 ==='),
    '返回的是那张 sheet 的原文，从它自己的标题行开始');
  assert.equal(result.text, text.slice(text.indexOf('=== Sheet: 风险防控智慧监督平台 ===')),
    '整张 sheet = 从它的标记行到全文末尾（它是最后一张）');

  const markerAt = text.indexOf('=== Sheet: 风险防控智慧监督平台 ===');
  assert.equal(result.anchoredAt, text.indexOf('智慧风控流程引擎'), 'anchoredAt 是命中在全文里的字符偏移');
  assert.ok(result.anchoredAt > markerAt, '命中确实在这张表的中部，而不是被标题行"碰巧"定位到');

  assert.equal(result.hasMore, false, '整张 sheet 都给了，hasMore 必须是 false（这是模型停下来的信号）');
  assert.equal(result.truncated, false);
  assert.equal('nextOffset' in result, false, '没有下一页时不报 nextOffset');
  assert.equal(result.returnedChars, result.text.length);
  assert.equal(result.textLength, text.length, 'textLength 仍是全文长度');
  assert.equal(result.maxChars, KB_READ_SAFE_MAX_CHARS,
    '带 query 的默认页长是安全上限，不是 6 000——否则 8 000 字的表也会被切掉尾巴');

  // 模型真的看得到这两个字段：白名单不出现在这里，定位事实就等于没给。
  const view = kbModelView(result);
  assert.equal(view.anchoredAt, result.anchoredAt);
  assert.equal(view.block, '风险防控智慧监督平台');
});

test('kb_read 带 query：query 就是那张 sheet 的名字时同样锚定到它自己', async () => {
  // 真机上模型问的就是「风险防控智慧监督平台部署在哪些 ip 上」，正文里这个词的第一次出现
  // 正是那张表的标记行——命中在块首，返回的仍然是整张表，不是"从标记行开始的一段"。
  const ONE = sheetBlockOf('封面', assetRows('封面', 40));
  const TWO = sheetBlockOf('风险防控智慧监督平台', [
    '部署服务 | 内网IP | 主机名称',
    ...assetRows('智慧风控流程引擎', 30),
  ]);
  const text = `${ONE}${TWO}`;
  const result = await pagedReadOf(text)({
    documentId: 'doc-assets', mode: 'latest', query: '风险防控智慧监督平台 部署 IP',
  });

  assert.equal(result.block, '风险防控智慧监督平台');
  assert.equal(result.anchoredAt, text.indexOf('风险防控智慧监督平台'),
    '最长锚点优先：整句不存在，退到 sheet 名，命中就在标题行首');
  assert.ok(result.text.includes('SZIDC-node-7'), '整张表都在');
  assert.equal(result.hasMore, false);
});

test('kb_read 带 query：正文没有 sheet 标记时返回命中前后各 3000 字的窗口，两端有 …', async () => {
  const HIT = '目标命中词';
  const text = `${'甲'.repeat(15_000)}${HIT}${'乙'.repeat(4_997)}`;
  assert.equal(text.length, 20_002);
  assert.equal(text.indexOf(HIT), 15_000, 'fixture：命中正好在 15 000 处');

  const result = await pagedReadOf(text)({ documentId: 'doc-notes', mode: 'latest', query: HIT });

  assert.equal(result.anchoredAt, 15_000, 'anchoredAt 必须是命中在全文里的字符偏移');
  assert.equal('block' in result, false, '没有 sheet 标记就没有 block');
  assert.equal(result.text.startsWith('…'), true, '窗口前面还有正文，必须用省略号如实标注');
  assert.equal(result.text.endsWith('…'), true, '窗口后面还有正文，同样标注');
  assert.ok(result.text.includes(HIT), '窗口必须包含命中');
  const body = result.text.slice(1, -1);
  assert.equal(body, text.slice(15_000 - KB_READ_ANCHOR_LEAD_CHARS, 15_000 + KB_READ_ANCHOR_LEAD_CHARS),
    '窗口就是命中前后各 3 000 字的原文，一个字不改');
  assert.equal(body.length, 2 * KB_READ_ANCHOR_LEAD_CHARS);
  assert.equal(result.hasMore, false, '锚定窗口整段给完了，不要再把模型送回翻页循环');
  assert.equal(result.truncated, false);
  assert.equal(result.textLength, text.length);
});

test('kb_read 带 query：命中 sheet 有 30 000 字时安全上限仍然生效，truncated:true 且 hasMore:true', async () => {
  // 一张 30 000 字的表：上限必须继续是"与"关系（字符上限 + JSON 转义上限），
  // 而且没全给就必须说 hasMore:true——否则模型会拿着半张表当作全部。
  const lines = ['部署服务 | 内网IP | 主机名称'];
  lines.push(`智慧风控流程引擎 | ${'表'.repeat(14_900)}`);
  lines.push(`尾部行 | ${'格'.repeat(16_000)}`);
  const text = sheetBlockOf('超长资产表', lines);
  assert.ok(text.length > 30_000, `fixture 要超过 30 000 字，实际 ${text.length}`);

  const read = pagedReadOf(text);
  const first = await read({ documentId: 'doc-huge', mode: 'latest', query: '智慧风控流程引擎' });
  assert.equal(first.block, '超长资产表');
  assert.ok(first.returnedChars <= KB_READ_SAFE_MAX_CHARS, '字符上限仍然生效');
  assert.ok(JSON.stringify(first.text).length - 2 <= KB_READ_SPILL_SAFE_CHARS,
    '转义安全线也仍然生效');
  // 这一页里每个换行在 JSON 里占两个字符，所以转义安全线会再压掉两三个字——
  // 真实的返回长度以 returnedChars 为准（描述里也是这么写的）。
  assert.ok(first.returnedChars > KB_READ_DEFAULT_MAX_CHARS,
    `一张 30 000 字的表必须给到接近字符上限，而不是停在 6 000（实际 ${first.returnedChars}）`);
  assert.equal(first.text, text.slice(text.indexOf('=== Sheet: 超长资产表 ===')).slice(0, first.returnedChars),
    '返回的是这张表从标题行开始的一段原文');
  assert.equal(first.truncated, true, '没全给就必须如实说 truncated');
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, first.returnedChars, 'nextOffset 是块内偏移');
  assert.equal(first.textLength, text.length);
  assert.ok(JSON.stringify(kbModelView(first)).length < 13_618,
    `整段 payload ${JSON.stringify(kbModelView(first)).length} 仍低于实测落盘线`);

  // 显式传更大的 maxChars 也只是被压到安全上限（既有契约不变）。
  const clamped = await read({
    documentId: 'doc-huge', mode: 'latest', query: '智慧风控流程引擎', maxChars: 120_000,
  });
  assert.equal(clamped.maxChars, KB_READ_SAFE_MAX_CHARS);
  assert.equal(clamped.text, first.text);

  // 带同一张表的 query + 块内偏移，一路翻到 hasMore:false 就拼回整张表。
  const blockText = text.slice(text.indexOf('=== Sheet: 超长资产表 ==='));
  let cursor = 0;
  let whole = '';
  let pages = 0;
  for (;;) {
    const page = await read({
      documentId: 'doc-huge', mode: 'latest', query: '智慧风控流程引擎', offset: cursor,
    });
    pages += 1;
    assert.equal(page.block, '超长资产表', '每页都还在同一张表里');
    assert.equal(page.anchoredAt, first.anchoredAt, 'anchoredAt 不随 cursor 变化');
    assert.ok(JSON.stringify(page.text).length - 2 <= KB_READ_SPILL_SAFE_CHARS);
    whole += page.text;
    if (!page.hasMore) break;
    assert.equal(page.truncated, true);
    assert.equal(page.nextOffset, cursor + page.returnedChars);
    cursor = page.nextOffset;
    assert.ok(pages < 10, '分页必须终止');
  }
  assert.ok(pages > 1, '30 000 字的表确实需要多段');
  assert.equal(whole, blockText, '各段拼起来就是整张表');
});

test('kb_read 带 query + offset：offset 是块内偏移，越界不抛错且仍报 anchoredAt', async () => {
  const text = sheetBlockOf('资产表', [
    '部署服务 | 内网IP',
    '智慧风控流程引擎 | 10.153.244.141',
    ...assetRows('填充', 400),
  ]);
  const blockText = text.slice(text.indexOf('=== Sheet: 资产表 ==='));
  assert.ok(blockText.length > 16_000);

  const read = pagedReadOf(text);
  const skipped = await read({
    documentId: 'doc-a', mode: 'latest', query: '智慧风控流程引擎', offset: 5_000,
  });
  assert.equal(skipped.offset, 5_000);
  assert.equal(skipped.text, blockText.slice(5_000, 5_000 + skipped.returnedChars),
    'offset 从块的第一个字符（=== Sheet）算起，不是全文偏移');
  assert.equal(skipped.hasMore, true);
  assert.equal(skipped.nextOffset, 5_000 + skipped.returnedChars);
  assert.ok(skipped.text.length > KB_READ_DEFAULT_MAX_CHARS,
    '块内偏移之后仍有整页可用（不是缩成一小段）');

  // 越界：空正文 + hasMore:false（否则循环停不下来），但定位事实照旧如实报告。
  const over = await read({
    documentId: 'doc-a', mode: 'latest', query: '智慧风控流程引擎', offset: blockText.length + 10,
  });
  assert.equal(over.text, '');
  assert.equal(over.returnedChars, 0);
  assert.equal(over.hasMore, false);
  assert.equal(over.truncated, false);
  assert.equal(over.anchoredAt, text.indexOf('智慧风控流程引擎'));
  assert.equal(over.block, '资产表');
  assert.match(over.notice, /offset 超出/u, '越界原因必须写出来');
  assert.equal('nextOffset' in over, false);
});

test('kb_read 带 query：在本次可读正文里定位不到时退回普通分段读，并用 notice 说明', async () => {
  const text = `没有关键词的一篇长文：${'丙'.repeat(20_000)}`;
  // 读者的取回窗口只到前 2 000 字，命中在窗口之外 —— 这就是真实里"定位不到"的两种来源之一。
  const read = createKbRead({
    decode: async () => ({ ok: true, payload: {} }),
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({ text: text.slice(0, 2_000), totalChars: text.length }),
    readLatest: async () => ({ text: text.slice(0, 2_000), totalChars: text.length }),
    now: () => CLOCK,
  });
  const missed = await read({ documentId: 'doc-x', mode: 'latest', query: '量子隧穿' });
  assert.equal('anchoredAt' in missed, false, '定位不到就不能假装锚定成功');
  assert.equal('block' in missed, false);
  assert.match(missed.notice, /没有命中/u);
  assert.match(missed.notice, /普通分段读/u);
  assert.equal(missed.textLength, text.length, 'textLength 仍是全文长度');
  assert.equal(missed.text, text.slice(0, 2_000), '退回的仍是可读正文的头部');
  // 读者只交回前 2 000 字、但知道全文 20 000 字：hasMore 照既有契约说 true，
  // notice 已经说明"本次只读到前 N 字"。
  assert.equal(missed.hasMore, true);
});

test('kb_read 带 query：query 的校验与 kb_search 同一套，单字拒绝而不是"随便挑一个位置"', async () => {
  const read = pagedReadOf('一段普通正文，用来测参数校验。');
  for (const query of ['甲', '', '   ', 42]) {
    await assert.rejects(
      read({ documentId: 'doc-v', mode: 'latest', query }),
      rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
      `query=${JSON.stringify(query)} 必须是具名拒绝`,
    );
  }
  await assert.rejects(
    read({ documentId: 'doc-v', mode: 'latest', query: '命中\t词' }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
    '控制字符与 kb_search 的 query 一样拒绝',
  );
  // 两字即可（"IP" 这种是真实会用的词）。
  const ok = await read({ documentId: 'doc-v', mode: 'latest', query: '普通' });
  assert.equal(ok.anchoredAt, '一段普通正文，用来测参数校验。'.indexOf('普通'));
});

test('kb_read 带 query：取回窗口是内部真上限（锚点可能在 12 万字之后），而不是 offset+页长', async () => {
  const reads = [];
  const text = sheetBlockOf('资产表', ['命中词 | 1', ...assetRows('填充', 400)]);
  const read = pagedReadOf(text, reads);
  await read({ documentId: 'doc-fetch', mode: 'latest', query: '命中词' });
  assert.deepEqual(reads, [{ documentId: 'doc-fetch', maxChars: KB_READ_MAX_CHARS }],
    '带 query 时读者必须被要求取回整个内部上限，否则 11 万字文档的锚点永远定位不到');

  // 不给 query 时取回窗口仍是 offset + 页长（既有契约不变）。
  const plainReads = [];
  const plain = pagedReadOf(text, plainReads);
  await plain({ documentId: 'doc-fetch', mode: 'latest' });
  assert.deepEqual(plainReads, [{ documentId: 'doc-fetch', maxChars: KB_READ_DEFAULT_MAX_CHARS }]);
});

test('kb_read 带 query：sheet 名里含 === 或正文是 CRLF 时仍按行首切块', async () => {
  // Excel 的 sheet 名允许含 '='；非贪婪的全文匹配会把 '=== Sheet: A === B ===' 切成 'A'。
  // 行首 + 贪婪 + \r? 对这两种形状都正确。
  const text = '\n=== Sheet: 封面 ===\r\n甲\r\n\r\n=== Sheet: A === B ===\r\n命中词X | 1\r\n尾部 | 2\r\n';
  const result = await pagedReadOf(text)({ documentId: 'doc-crlf', mode: 'latest', query: '命中词X' });
  assert.equal(result.block, 'A === B', 'sheet 名里的 === 不能被切掉');
  assert.equal(result.text.includes('命中词X'), true);
  assert.equal(result.text.includes('尾部 | 2'), true);
  assert.equal(result.text.includes('=== Sheet: 封面 ==='), false);
  assert.equal(result.hasMore, false);
});

test('kb_read 带 query：转义安全线也管命中窗口，切短时 nextOffset 与 returnedChars 仍然自洽', async () => {
  // 无 sheet 标记的正文里，窗口是 6 000 字上下；只有"每个字符在 JSON 里都很贵"时才可能顶到
  // 13 000 的转义安全线（孤立的代理项一个要占 6 个字符）。这条路径平时走不到，但它一旦
  // 走错，模型就会拿到一段被悄悄截短、却还写着 hasMore:false 的正文。
  const LONE = '\ud800';
  const HIT = '命中词';
  const text = `${LONE.repeat(12_000)}${HIT}${LONE.repeat(12_000)}`;
  const regionStart = 12_000 - KB_READ_ANCHOR_LEAD_CHARS;
  const regionEnd = 12_000 + KB_READ_ANCHOR_LEAD_CHARS;
  const region = text.slice(regionStart, regionEnd);
  assert.ok(JSON.stringify(region).length - 2 > KB_READ_SPILL_SAFE_CHARS, 'fixture：整个窗口转义后超线');

  const read = pagedReadOf(text);
  const stripped = (page) => page.replace(/^…/u, '').replace(/…$/u, '');
  let cursor = 0;
  let joined = '';
  let pages = 0;
  for (;;) {
    const page = await read({
      documentId: 'doc-lone', mode: 'latest', query: HIT, offset: cursor,
    });
    pages += 1;
    assert.equal(page.anchoredAt, 12_000);
    assert.ok(JSON.stringify(page.text).length - 2 <= KB_READ_SPILL_SAFE_CHARS,
      `第 ${pages} 页转义后必须仍在安全线内（实际 ${JSON.stringify(page.text).length - 2}）`);
    assert.ok(page.text.startsWith('…'), '窗口前面还有正文');
    assert.equal(page.offset, cursor);
    joined += stripped(page.text);
    if (!page.hasMore) break;
    assert.equal(page.truncated, true);
    assert.equal(page.nextOffset, cursor + stripped(page.text).length,
      'nextOffset 必须是真正交出去的字数，不能跳过一个没返回的片段');
    cursor = page.nextOffset;
    assert.ok(pages < 20, '分页必须终止');
  }
  assert.ok(pages > 1, '6 000 字的窗口转义后超线，确实要多段');
  assert.equal(joined, region, '各段拼起来正好是命中窗口的原文');
  assert.ok(joined.includes(HIT));
});

/* -------------------------------------------------------------------------- */
/* 6d. kb_read 自动锚定：锚点来自本会话最近一次 kb_search，块标记三种         */
/* -------------------------------------------------------------------------- */

/**
 * 一次真实的 `kb_search` → `kb_read`：两者共用同一份锚点账本。
 *
 * 这正是 `src/index.mjs` 的接线方式（`recordSearch` 与 `recentQueryOf` 来自同一个
 * `createSearchAnchorLog()`），只是这里没有 Host。用真组合而不是手写一个"最近检索词"
 * 字符串，是因为要证明的恰恰是"检索真的把词记下来了"这一步。
 */
function anchorPairOf(text, { documentId = 'doc-auto' } = {}) {
  const anchors = createSearchAnchorLog();
  const { kbSearch } = createSearch({
    metadataHits: [metadataHit({ documentId })],
    recordSearch: anchors.record,
  });
  const read = pagedReadOf(text, [], { recentQueryOf: anchors.recentQueryOf });
  return { anchors, kbSearch, read };
}

/**
 * 一份 pptx 正文，按生产者 `scripts/extract/ooxml.py` `_iter_pptx_lines` 的原样写：
 * 每一页先写一个空行再写 `--- Slide N ---`（同一个 sink 会把第 1 页前那个空行吃掉），
 * 所以"第 N 页"就是从它的标记行到下一个标记行。
 */
function pptxTextOf(slides) {
  return slides
    .map((lines, index) => `${index === 0 ? '' : '\n'}--- Slide ${index + 1} ---\n${lines}\n`)
    .join('');
}

/**
 * 一份扫描件 PDF 的 OCR 正文，按 `scripts/extract/image.py` `_ocr_sources` 的原样写：
 * 每页一行 `--- Page N OCR ---`、正文紧随，页与页之间一个 `\n`。
 */
function ocrPdfTextOf(pages) {
  return pages.map((lines, index) => `--- Page ${index + 1} OCR ---\n${lines}`).join('\n');
}

/**
 * 一份**原生文本** PDF 的正文，按 `scripts/extract/pdf.py` `_assemble` 的原样写：
 * 页与页之间插 `\n--- Page N ---\n`，**第 1 页前不加**（这条是真的：同一个模块的 selftest
 * 断言 `--- Page 1 ---` 不出现），所以第 1 页只能靠"首个标记之前的那一段"认出来。
 */
function textPdfTextOf(pages) {
  return pages
    .map((lines, index) => `${index === 0 ? '' : `\n--- Page ${index + 1} ---\n`}${lines}`)
    .join('');
}

test('kb_read 自动锚定：xlsx 第 3 张表 —— 不传 query 也只返回命中那一张，整张给完 hasMore:false', async () => {
  const ONE = sheetBlockOf('数智化能力平台', assetRows('数智化能力平台', 60));
  const TWO = sheetBlockOf('项目管理平台', assetRows('项目管理平台', 60));
  // 命中词只在第三张表的中部出现一次：上一行是表头，下一行是 IP 与主机名。
  const THREE = sheetBlockOf('风险防控智慧监督平台', [
    '部署服务 | 内网IP | 主机名称 | 系统类型 | 负责人',
    ...assetRows('风控网关', 10),
    '智慧风控流程引擎',
    '10.153.244.141 | SZIDC-thinkrisk-001 | Linux | 张三',
    ...assetRows('风控采集', 10),
  ]);
  const text = `${ONE}${TWO}${THREE}`;
  assert.ok(text.indexOf('智慧风控流程引擎') > KB_READ_DEFAULT_MAX_CHARS,
    'fixture：默认那一段头部读到不了命中的位置');

  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-assets' });
  const session = {};
  await kbSearch({ query: '智慧风控流程引擎' }, { session });

  // 模型这一次**什么锚点参数都没传**——0.7.34 真机里的调用形状（参数全是 `query=-`）。
  const result = await read({ documentId: 'doc-assets', mode: 'latest' }, { session });

  assert.equal(result.block, '风险防控智慧监督平台', 'block 必须是命中所在的那张 sheet 名');
  assert.equal(result.anchorSource, 'recent-search', '锚点来自本会话最近一次检索词，必须如实标注');
  assert.ok(result.text.includes('10.153.244.141'), '命中下一行的内容也必须在（整张表给回）');
  assert.equal(result.text.includes('=== Sheet: 数智化能力平台 ==='), false, '不能把第 1 个 sheet 带回来');
  assert.equal(result.text.includes('=== Sheet: 项目管理平台 ==='), false, '也不能带别的 sheet');
  assert.equal(result.text, text.slice(text.indexOf('=== Sheet: 风险防控智慧监督平台 ===')),
    '整张 sheet = 从它自己的标记行到全文末尾（它是最后一张）');
  assert.equal(result.anchoredAt, text.indexOf('智慧风控流程引擎'));
  assert.equal(result.hasMore, false, '整张 sheet 都给了，hasMore 必须是 false（模型停下来的信号）');
  assert.equal(result.truncated, false);
  assert.equal('nextOffset' in result, false);
  assert.equal(result.maxChars, KB_READ_SAFE_MAX_CHARS,
    '自动锚定与显式锚点走同一条路：默认页长取安全上限，不是 6 000');
  assert.equal(result.textLength, text.length, 'textLength 仍是全文长度');

  // 模型真的看得到这三个字段：白名单里没有它们，定位事实就等于没给。
  const view = kbModelView(result);
  assert.equal(view.block, '风险防控智慧监督平台');
  assert.equal(view.anchoredAt, result.anchoredAt);
  assert.equal(view.anchorSource, 'recent-search', 'anchorSource 必须在模型可见白名单里');
});

test('kb_read 自动锚定：pptx 第 2 页 —— 命中在第 2 页就返回整页 Slide 2，不含第 1/3 页', async () => {
  const HIT = '第二页的预算结论';
  const text = pptxTextOf([
    '封面 | 2027 规划',
    `本页结论 | ${HIT}\n说明 | 只在这一页`,
    '附页 | 名词表',
  ]);

  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-deck' });
  const session = {};
  await kbSearch({ query: HIT }, { session });
  const result = await read({ documentId: 'doc-deck', mode: 'latest' }, { session });

  assert.equal(result.block, 'Slide 2', 'pptx 的块名是 Slide N');
  assert.equal(result.anchorSource, 'recent-search');
  assert.ok(result.text.includes(HIT), '命中的词本身必须在返回的正文里');
  assert.ok(result.text.includes('说明 | 只在这一页'), '同一页的其它内容也要在（整页给回）');
  assert.equal(result.text.includes('--- Slide 1 ---'), false, '不能把第 1 页的标志串带回来');
  assert.equal(result.text.includes('--- Slide 3 ---'), false, '也不能带第 3 页');
  assert.ok(result.text.startsWith('--- Slide 2 ---'), '返回的是那一页的原文，从它自己的标记行开始');
  assert.equal(result.text, text.slice(text.indexOf('--- Slide 2 ---'), text.indexOf('--- Slide 3 ---')),
    '整页 = 从第 2 页标记行到第 3 页标记行');
  assert.equal(result.anchoredAt, text.indexOf(HIT));
  assert.equal(result.hasMore, false, '整页给全了，hasMore 必须是 false');
  assert.equal(result.textLength, text.length, 'textLength 仍是全文长度');
});

test('kb_read 自动锚定：扫描 PDF 第 3 页 OCR —— 命中在第 3 页就返回整页 Page 3 OCR', async () => {
  const HIT = '扫描件第三页的审批意见';
  const text = ocrPdfTextOf([
    '第一页 | 封面 OCR',
    '第二页 | 目录 OCR',
    `第三页 | ${HIT}\n签署 | 张三`,
  ]);

  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-scan' });
  const session = {};
  await kbSearch({ query: HIT }, { session });
  const result = await read({ documentId: 'doc-scan', mode: 'latest' }, { session });

  assert.equal(result.block, 'Page 3 OCR', 'OCR 页的块名是 Page N OCR');
  assert.equal(result.anchorSource, 'recent-search');
  assert.ok(result.text.includes(HIT));
  assert.ok(result.text.includes('签署 | 张三'), '同一页的其它内容也要在');
  assert.equal(result.text.includes('--- Page 1 OCR ---'), false, '不能把第 1 页带回来');
  assert.equal(result.text.includes('--- Page 2 OCR ---'), false, '也不能带第 2 页');
  assert.ok(result.text.startsWith('--- Page 3 OCR ---'), '从第 3 页自己的标记行开始');
  assert.equal(result.text, text.slice(text.indexOf('--- Page 3 OCR ---')), '整页 = 标记行到全文末尾（它是最后一页）');
  assert.equal(result.anchoredAt, text.indexOf(HIT));
  assert.equal(result.hasMore, false);
  assert.equal(result.textLength, text.length);
});

test('kb_read 自动锚定：文本型 PDF 第 3 页 —— 命中在第 3 页就返回整页 Page 3，不含第 1 页', async () => {
  const HIT = '第三页的验收结论';
  const text = textPdfTextOf([
    '第一页 | 封面\n第一页第二行',
    '第二页 | 目录\n第二页第二行',
    `第三页 | ${HIT}\n第三页第二行`,
  ]);
  // fixture 就是真形状：`_assemble` 只在页与页之间插标记，第 1 页前没有。
  assert.equal(text.includes('--- Page 1 ---'), false, 'fixture：原生 PDF 不会有 `--- Page 1 ---`');
  assert.ok(text.indexOf('--- Page 2 ---') > 0, 'fixture：首个标记之前确实还有第 1 页正文');

  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-pdf' });
  const session = {};
  await kbSearch({ query: HIT }, { session });
  const result = await read({ documentId: 'doc-pdf', mode: 'latest' }, { session });

  assert.equal(result.block, 'Page 3', '文本型 PDF 的块名是 Page N');
  assert.equal(result.anchorSource, 'recent-search');
  assert.ok(result.text.includes(HIT));
  assert.ok(result.text.includes('第三页第二行'), '同一页的其它内容也要在（整页给回）');
  assert.equal(result.text.includes('第一页 | 封面'), false, '不能把第 1 页的正文带回来');
  assert.equal(result.text.includes('--- Page 2 ---'), false, '也不能带第 2 页的标记');
  assert.ok(result.text.startsWith('--- Page 3 ---'), '从第 3 页自己的标记行开始');
  assert.equal(result.text, text.slice(text.indexOf('--- Page 3 ---')),
    '整页 = 第 3 页标记行到全文末尾（它是最后一页），不跨页拼接');
  assert.equal(result.anchoredAt, text.indexOf(HIT));
  assert.equal(result.hasMore, false);
  assert.equal(result.truncated, false);
  assert.equal(result.textLength, text.length);
});

test('kb_read 自动锚定：文本型 PDF 第 1 页 —— 首个标记之前那一段就是 Page 1，不是整篇头部窗口', async () => {
  const HIT = '第一页的签署意见';
  const text = textPdfTextOf([
    `第一页 | ${HIT}\n第一页第二行`,
    '第二页 | 目录',
    '第三页 | 附录',
  ]);
  assert.equal(text.indexOf('--- Page 2 ---'), text.indexOf('\n--- Page 2 ---') + 1, 'fixture：标记紧跟第 1 页');

  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-pdf-first' });
  const session = {};
  await kbSearch({ query: HIT }, { session });
  const result = await read({ documentId: 'doc-pdf-first', mode: 'latest' }, { session });

  // 命中的词在第 0 段（首个标记之前）：那一段就是第 1 页。
  assert.equal(result.block, 'Page 1', '首个标记之前的那一段必须被认成 Page 1');
  assert.equal(result.anchorSource, 'recent-search');
  assert.equal(result.anchoredAt, text.indexOf(HIT));
  assert.ok(result.text.startsWith('第一页 |'), '第 1 页从正文第 0 个字开始，不是被裁过的窗口');
  assert.equal(result.text, text.slice(0, text.indexOf('--- Page 2 ---')),
    '整页 = 第 0 段（到第 2 页标记之前），既不丢也只有一个 `…`-free 原文片段');
  assert.equal(result.text.startsWith('…'), false, '整页给全时不许带省略号（那是窗口的标记）');
  assert.equal(result.text.includes('第二页 | 目录'), false, '不能带第 2 页的正文');
  assert.equal(result.text.includes('--- Page 2 ---'), false, '也不能带第 2 页的标记');
  assert.equal(result.hasMore, false);
  assert.equal(result.offset, 0);
  assert.equal(result.textLength, text.length, 'textLength 仍是全文长度');

  // 反向对照：同一份正文里命中在第 2 页时拿到的是第 2 页整页——第 1 页与第 2 页各归各，
  // 跨页内容不会被拼进同一个块里。
  const second = await read({ documentId: 'doc-pdf-first', mode: 'latest', query: '第二页 | 目录' }, { session });
  assert.equal(second.block, 'Page 2');
  assert.equal(second.text, text.slice(text.indexOf('--- Page 2 ---'), text.indexOf('--- Page 3 ---')),
    '第 2 页 = 它自己的标记到第 3 页标记，不许为了跨页去扩块');
  assert.equal(second.text.includes('第一页 |'), false);
});

test('kb_read 自动锚定：docx 命中窗口 —— 无标记的 20 000 字给命中前后各 3 000 字，且与显式 query 逐字相同', async () => {
  const HIT = '目标命中词';
  const text = `${'甲'.repeat(15_000)}${HIT}${'乙'.repeat(4_997)}`;
  assert.equal(text.length, 20_002);
  assert.equal(text.indexOf(HIT), 15_000, 'fixture：命中正好在 15 000 处');

  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-notes' });
  const session = {};
  await kbSearch({ query: HIT }, { session });
  const auto = await read({ documentId: 'doc-notes', mode: 'latest' }, { session });
  const explicit = await read({ documentId: 'doc-notes', mode: 'latest', query: HIT }, { session });

  assert.equal(auto.anchoredAt, 15_000, 'anchoredAt 必须是命中在全文里的字符偏移');
  assert.equal('block' in auto, false, '没有块标记就没有 block');
  assert.equal(auto.text.startsWith('…'), true, '窗口前面还有正文，必须用省略号如实标注');
  assert.equal(auto.text.endsWith('…'), true, '窗口后面还有正文，同样标注');
  assert.equal(auto.text.slice(1, -1),
    text.slice(15_000 - KB_READ_ANCHOR_LEAD_CHARS, 15_000 + KB_READ_ANCHOR_LEAD_CHARS),
    '窗口就是命中前后各 3 000 字的原文，一个字不改');
  assert.equal(auto.hasMore, false, '锚定窗口整段给完了，不要再把模型送回翻页循环');

  assert.equal(auto.anchorSource, 'recent-search');
  assert.equal(explicit.anchorSource, 'explicit', '显式传的 query 必须标成 explicit');
  // 逐字相同：自动锚点只是"替模型填了同一个参数"，不许因此改变返回的正文。
  const withoutSource = ({ anchorSource, ...rest }) => rest;
  assert.deepEqual(withoutSource(auto), withoutSource(explicit),
    '自动锚定与显式 query 的结果必须逐字相同，只有 anchorSource 不同');
});

test('kb_read 自动锚定：会话里没检索过 —— 走默认分段读、不报错、不出现 anchorSource', async () => {
  const text = pagedBody(24_000);
  const anchors = createSearchAnchorLog();
  const read = pagedReadOf(text, [], { recentQueryOf: anchors.recentQueryOf });
  const session = {};

  const result = await read({ documentId: 'doc-quiet', mode: 'latest' }, { session });
  assert.equal(result.text, text.slice(0, KB_READ_DEFAULT_MAX_CHARS), '默认页长仍然是 6 000，一个字不差');
  assert.equal(result.maxChars, KB_READ_DEFAULT_MAX_CHARS);
  assert.equal('anchorSource' in result, false, '没有锚点就没有来源字段');
  assert.equal('anchoredAt' in result, false);
  assert.equal('block' in result, false);
  assert.equal(result.hasMore, true);
  assert.equal(result.nextOffset, KB_READ_DEFAULT_MAX_CHARS);

  // 分段读也照旧：同一个会话继续翻页不受"没有锚点"影响。
  const second = await read({ documentId: 'doc-quiet', mode: 'latest', offset: result.nextOffset }, { session });
  assert.equal(second.offset, KB_READ_DEFAULT_MAX_CHARS);
  assert.equal('anchorSource' in second, false);

  // 宿主钩子坏掉也不能让 kb_read 挂掉：自动锚点是加速器，不是依赖。
  const broken = pagedReadOf(text, [], {
    recentQueryOf: () => {
      throw new Error('host hook down');
    },
  });
  const survived = await broken({ documentId: 'doc-quiet', mode: 'latest' }, { session });
  assert.equal(survived.text, text.slice(0, KB_READ_DEFAULT_MAX_CHARS));
  assert.equal('anchorSource' in survived, false);

  // 没接锚点账本的宿主（省略 recentQueryOf）仍然完全是老行为。
  const unwired = await pagedReadOf(text)({ documentId: 'doc-quiet', mode: 'latest' });
  assert.deepEqual(withoutTokens(unwired), withoutTokens(result),
    '省略 recentQueryOf 时的结果与"会话里没检索过"必须一模一样');

  function withoutTokens(value) {
    const { observedAt, ...rest } = value;
    return rest;
  }
});

test('kb_read 自动锚定：显式 query 永远优先 —— 账本里另有检索词时仍按模型点名的词定位', async () => {
  const ONE = sheetBlockOf('旧检索词所在的表', assetRows('旧检索词', 30));
  const TWO = sheetBlockOf('这次点名要的表', ['目标行 | 值', ...assetRows('新', 5)]);
  const text = `${ONE}${TWO}`;

  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-two' });
  const session = {};
  await kbSearch({ query: '旧检索词' }, { session });
  const result = await read({ documentId: 'doc-two', mode: 'latest', query: '目标行' }, { session });

  assert.equal(result.block, '这次点名要的表', '显式 query 压过账本里的旧检索词');
  assert.equal(result.anchorSource, 'explicit');
  assert.equal(result.anchoredAt, text.indexOf('目标行'));
});

test('kb_read 自动锚定：账本里的检索词只有一个字时降级，不把一次读取变成报错', async () => {
  const text = `${'甲'.repeat(500)}${'乙'.repeat(20_000)}`;
  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-short' });
  const session = {};
  await kbSearch({ query: '甲' }, { session });

  const result = await read({ documentId: 'doc-short', mode: 'latest' }, { session });
  assert.equal('anchorSource' in result, false, '单字词没有可用锚点：降级成普通分段读');
  assert.equal(result.text, text.slice(0, KB_READ_DEFAULT_MAX_CHARS));
  assert.equal(result.maxChars, KB_READ_DEFAULT_MAX_CHARS);

  // 显式传单字词仍然是具名拒绝：既有契约一个字都没动。
  await assert.rejects(
    read({ documentId: 'doc-short', mode: 'latest', query: '甲' }, { session }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT' && error.reason === 'query-anchor-too-short'),
  );
});

test('kb_read 自动锚定：锚点按会话隔离，另一个会话捡不到别人的检索词', async () => {
  const HIT = '智慧风控流程引擎';
  const text = sheetBlockOf('会话 A 的表', ['部署服务 | 内网IP', `${HIT} | 10.153.244.141`, ...assetRows('填充', 10)]);
  const { kbSearch, read } = anchorPairOf(text, { documentId: 'doc-scope' });
  const sessionA = {};
  const sessionB = {};
  // 记录时 Session 只挂在 `exec.session` 上（Host 真实的上下文可能有三种挂法，
  // `createSearchAnchorLog` 三处都要认）。
  await kbSearch({ query: HIT }, { exec: { session: sessionA } });

  const inB = await read({ documentId: 'doc-scope', mode: 'latest' }, { session: sessionB });
  assert.equal('anchorSource' in inB, false, '会话 B 不能捡到会话 A 的检索词');
  const inA = await read({ documentId: 'doc-scope', mode: 'latest' }, { session: sessionA });
  assert.equal(inA.anchorSource, 'recent-search', '同一个会话（哪怕 Session 挂在别处）必须取得到');
  assert.equal(inA.block, '会话 A 的表');
});

test('kb_read 自动锚定：没有命中的检索（NO_EVIDENCE）不记账', async () => {
  const anchors = createSearchAnchorLog();
  const { kbSearch } = createSearch({ recordSearch: anchors.record });
  const session = {};
  await assert.rejects(
    kbSearch({ query: '量子隧穿' }, { session }),
    rejection((error) => error.code === KB_NO_EVIDENCE),
  );
  assert.equal(anchors.recentQueryOf({ session }), undefined,
    '一个什么都没找到的词不该被拿去锚定下一次读取');
});

test('锚点账本的两个注入点都只接受函数：写错的接线当场报错，而不是悄悄失效', () => {
  assert.throws(
    () => createKbSearch({
      searchKnowledge: async () => ({}),
      readIndex: async () => [],
      authorizedGroupIds: () => [AUTHORIZED],
      recordSearch: 'not-a-function',
    }),
    /recordSearch/u,
  );
  assert.throws(
    () => createKbRead({
      readKnowledge: async () => ({}),
      decode: async () => ({}),
      verdict: async () => ({ ok: true }),
      recentQueryOf: 'not-a-function',
    }),
    /recentQueryOf/u,
  );
});

/* -------------------------------------------------------------------------- */
/* 7. kb_index: a bounded receipt, never a re-computation                     */
/* -------------------------------------------------------------------------- */

/**
 * One root's crawl result, in `src/kb/ingest.mjs`'s own shape.
 *
 * Every number here is written down by the test rather than produced by a crawl:
 * the one property worth proving about `createKbIndex` is that it **forwards** the
 * pipeline's counts, and a number the body computed itself could not prove that.
 */
function crawlResult(overrides = {}) {
  return {
    documents: 3,
    filesSeen: 5,
    bytesRead: 1_024,
    skipped: { unsupported: 1, tooLarge: 0, unchanged: 1 },
    truncated: false,
    stopReason: null,
    failures: [],
    ...overrides,
  };
}

/** `createKbIndex` plus a `runIndex` double that records what it was handed. */
function createIndex({ results = [], now = () => CLOCK, runIndex } = {}) {
  const calls = [];
  const kbIndex = createKbIndex({
    runIndex: runIndex ?? (async (input) => {
      calls.push(input);
      return { results };
    }),
    now,
  });
  return { kbIndex, calls };
}

/** A named refusal: the stable code, plus the fixed diagnostic reason. */
function indexRejection(code, reason) {
  return rejection((error) => {
    assert.equal(error.code, code);
    if (reason !== undefined) assert.equal(error.reason, reason);
    return true;
  });
}

test('kb_index 原样透传 {rootIds, chunk}：缺省 chunk=120，1 与 500 两端都收', async () => {
  const { kbIndex, calls } = createIndex({ results: [{ rootId: 'group-disk-750780', result: crawlResult() }] });

  const result = await kbIndex({ rootIds: ['group-disk-750780'], chunk: 500 });
  assert.deepEqual({ ...calls[0] }, { rootIds: ['group-disk-750780'], chunk: 500 },
    'rootIds 与 chunk 必须原样到达 runIndex：夹紧或改写会让“本次处理了 N 个”变成谎话');
  assert.equal(result.chunk, 500, '回答里回显的是真的用的那个 chunk');
  assert.equal(result.observedAt, CLOCK);
  assert.equal(calls.length, 1);

  await kbIndex({});
  // The Host maps an absent `rootIds` to "every granted root"; this body must hand
  // that absence through instead of inventing a list.
  assert.equal(Object.hasOwn(calls[1], 'rootIds'), true);
  assert.equal(calls[1].rootIds, undefined, '不传 rootIds 时透传 undefined，不自行展开成“全部根”');
  assert.equal(calls[1].chunk, KB_INDEX_CHUNK_DEFAULT, '缺省 chunk 是文档里的 120');
  assert.equal(KB_INDEX_CHUNK_DEFAULT, 120);

  // Both ends of the accepted range, because a test that only feeds invalid values
  // cannot tell "refuses 0 and 501" from "refuses everything".
  await kbIndex({ chunk: 1 });
  await kbIndex({ chunk: KB_INDEX_CHUNK_MAX });
  assert.equal(calls[2].chunk, 1);
  assert.equal(calls[3].chunk, KB_INDEX_CHUNK_MAX);
  assert.equal(KB_INDEX_CHUNK_MAX, 500);
});

test('chunk 0/501/2.5/"2" 全部具名拒绝：拒绝发生在任何抓取之前，不夹紧、不猜', async () => {
  for (const chunk of [0, 501, 2.5, '2', -1, 1.5]) {
    const { kbIndex, calls } = createIndex({ results: [{ rootId: 'r', result: crawlResult() }] });
    await assert.rejects(
      kbIndex({ chunk }),
      indexRejection('KB_INVALID_ARGUMENT', 'chunk-not-an-integer-in-range'),
      `chunk=${JSON.stringify(chunk)} 必须是 KB_INVALID_ARGUMENT`,
    );
    // Refused *before* the crawl: a clamped 501→500 would make a caller believe nine
    // times more of the corpus was indexed than really was.
    assert.equal(calls.length, 0, `chunk=${JSON.stringify(chunk)} 必须在 runIndex 之前被拒`);
  }
});

test('两个根一个 truncated：continues 只由 truncated 决定，totals 是各根的精确求和', async () => {
  const { kbIndex } = createIndex({
    results: [
      {
        rootId: 'group-disk-750780',
        result: crawlResult({ documents: 2, filesSeen: 5, bytesRead: 100, truncated: true, stopReason: 'max-files' }),
      },
      {
        rootId: 'group-disk-517025',
        result: crawlResult({
          documents: 4,
          filesSeen: 9,
          bytesRead: 900,
          skipped: 7,
          truncated: false,
          stopReason: null,
          failures: [{ code: 'READ_FAILED' }],
        }),
      },
    ],
  });

  const result = await kbIndex({});
  assert.equal(result.continues, true, '任一根 truncated 就说明还有没入库的文件');
  assert.deepEqual({ ...result.totals }, { documents: 6, filesSeen: 14, bytesRead: 1_000, failures: 1 },
    'totals 是各根精确求和，不是任何单一根的数字');
  assert.deepEqual(result.roots.map((root) => root.rootId), ['group-disk-750780', 'group-disk-517025'],
    '每根一条回执，顺序与 runIndex 给的一致');
  assert.deepEqual({ ...result.roots[0].skipped }, { unsupported: 1, tooLarge: 0, unchanged: 1 },
    'ingest 的 skipped 桶原样转发');
  assert.equal(result.roots[1].skipped, 7, '普通计数也原样转发，不被拆成三个桶');
  assert.equal(result.roots[0].truncated, true);
  assert.equal(result.roots[0].stopReason, 'max-files');
  assert.equal(result.roots[1].stopReason, null);

  // `stopReason` and `failures` do NOT decide `continues`: a root that stopped for a
  // reason but reported no truncation is finished, and one that failed a file while
  // finishing is finished too.
  const finished = createIndex({
    results: [{
      rootId: 'r1',
      result: crawlResult({ truncated: false, stopReason: 'max-files', failures: [{ code: 'READ_FAILED' }] }),
    }],
  });
  assert.equal((await finished.kbIndex({})).continues, false, 'stopReason 与 failures 都不决定 continues');

  const both = createIndex({
    results: [
      { rootId: 'r1', result: crawlResult({ truncated: true }) },
      { rootId: 'r2', result: crawlResult({ truncated: true }) },
    ],
  });
  assert.equal((await both.kbIndex({})).continues, true);

  // A pipeline that said nothing about skips must not become a confident 0.
  const absent = createIndex({ results: [{ rootId: 'r', result: crawlResult({ skipped: undefined }) }] });
  const noSkips = await absent.kbIndex({});
  assert.equal('skipped' in noSkips.roots[0], false, '管线没说就是没说，不能变成确定的 0');
});

test('runIndex 抛稳定 code 时原样保留（不是 UPSTREAM_REJECTED），消息不进入错误', async () => {
  const kbIndex = createKbIndex({
    runIndex: async () => {
      const error = new Error('crawl failed at C:\\Users\\someone\\云空间\\薪资表.xlsx');
      error.code = 'KB_INGEST_CRAWLER_UNAVAILABLE';
      throw error;
    },
  });
  await assert.rejects(kbIndex({}), (error) => {
    assert.ok(error instanceof KbToolImplError, `expected KbToolImplError, got ${String(error)}`);
    // The pipeline's own vocabulary survives: an operator needs to know the crawler
    // was unavailable, not that "something upstream was invalid".
    assert.equal(error.code, 'KB_INGEST_CRAWLER_UNAVAILABLE');
    assert.equal(error.reason, 'index-run-threw');
    // A provider message can carry a path or a file name, so the message is this
    // module's fixed text, never the thrown one.
    assert.equal(error.message.includes('薪资表'), false, '处理器消息里的路径/文件名不得进入错误');
    return true;
  });

  // No usable code: fall back by name rather than trusting an arbitrary string.
  const noCode = createKbIndex({ runIndex: async () => { throw new Error('boom'); } });
  await assert.rejects(noCode({}), indexRejection('KB_UPSTREAM_INVALID', 'index-run-threw'));
});

test('result 缺 documents 或 truncated 不是布尔：KB_UPSTREAM_INVALID，不当成 0、不猜', async () => {
  const cases = [
    ['documents 缺失', { documents: undefined }, 'index-run-result-documents'],
    ['documents 为负', { documents: -1 }, 'index-run-result-documents'],
    ['documents 是小数', { documents: 1.5 }, 'index-run-result-documents'],
    ['filesSeen 缺失', { filesSeen: undefined }, 'index-run-result-files-seen'],
    ['bytesRead 缺失', { bytesRead: undefined }, 'index-run-result-bytes-read'],
    ['truncated 缺失', { truncated: undefined }, 'index-run-result-truncated'],
    ['truncated 是字符串', { truncated: 'yes' }, 'index-run-result-truncated'],
    ['truncated 是 0', { truncated: 0 }, 'index-run-result-truncated'],
    ['failures 不是数组', { failures: undefined }, 'index-run-result-failures'],
    ['stopReason 不是字符串', { stopReason: 42 }, 'index-run-result-stop-reason'],
  ];
  for (const [label, patch, reason] of cases) {
    const { kbIndex } = createIndex({ results: [{ rootId: 'group-disk-750780', result: crawlResult(patch) }] });
    await assert.rejects(kbIndex({}), indexRejection('KB_UPSTREAM_INVALID', reason), label);
  }

  // The envelope and the entry itself get the same treatment: a shape this file cannot
  // read is a refusal, and the reason names which level was unreadable.
  const envelope = createKbIndex({ runIndex: async () => ({ results: 'not-an-array' }) });
  await assert.rejects(envelope({}), indexRejection('KB_UPSTREAM_INVALID', 'index-run-envelope'));

  const noRootId = createIndex({ results: [{ rootId: '', result: crawlResult() }] });
  await assert.rejects(noRootId.kbIndex({}), indexRejection('KB_UPSTREAM_INVALID', 'index-run-result-root-id'));

  const noResult = createIndex({ results: [{ rootId: 'r' }] });
  await assert.rejects(noResult.kbIndex({}), indexRejection('KB_UPSTREAM_INVALID', 'index-run-result'));
});

test('failures 只留 code：id/name/stage 一律不进结果，数量仍与 totals 一致', async () => {
  const failure = {
    id: 'file-9001',
    name: '薪资表.xlsx',
    stage: 'extract',
    code: 'EXTRACT_FAILED',
    message: '内部路径',
  };
  const { kbIndex } = createIndex({
    results: [{
      rootId: 'group-disk-750780',
      result: crawlResult({ failures: [failure, { code: 'READ_FAILED' }] }),
    }],
  });

  const result = await kbIndex({});
  assert.deepEqual([...result.roots[0].failures], ['EXTRACT_FAILED', 'READ_FAILED'],
    '只保留稳定 code，顺序不变');
  assert.equal(result.totals.failures, 2, '总数与 failures 的条数一致，列表不被截断');

  // A failure list is a diagnostic, not a second way to leak a corpus: the space/file
  // identifier, the file name and the stage are all gone.
  const serialized = JSON.stringify(result);
  for (const leak of ['file-9001', '薪资表', '"stage"', '内部路径']) {
    assert.equal(serialized.includes(leak), false, `failures 不得携带 ${leak}`);
  }

  // A value that merely looks like a code is not forwarded either: an unstable code is
  // replaced by the stable placeholder, and the count stays honest.
  const unstable = createIndex({
    results: [{
      rootId: 'r',
      result: crawlResult({ failures: [{ code: 'read failed' }, { code: 'ok_but has space' }, {}, null] }),
    }],
  });
  const replaced = await unstable.kbIndex({});
  assert.deepEqual([...replaced.roots[0].failures],
    ['KB_UPSTREAM_INVALID', 'KB_UPSTREAM_INVALID', 'KB_UPSTREAM_INVALID', 'KB_UPSTREAM_INVALID']);
  assert.equal(replaced.totals.failures, 4, '被替换的条目仍计入总数，不能悄悄少报');
});

/* -------------------------------------------------------------------------- */
/* 7b. kb_index's two new arguments: `mode:'full'` and `paths`                */
/* -------------------------------------------------------------------------- */

test('kb_index mode:"full" 只以 {mode:"full"} 传给 runIndex，绝不带 force:true；缺省 incremental 不写这两个字段', async () => {
  const { kbIndex, calls } = createIndex({ results: [{ rootId: 'group-disk-750780', result: crawlResult() }] });

  await kbIndex({ rootIds: ['group-disk-750780'], chunk: 10, mode: 'full' });
  assert.equal(calls[0].mode, 'full', 'mode 必须原样到达 runIndex');
  // 这条是缺陷的回归线：`full` 以前同时送 `force:true`，于是抓取层每次从头无条件重读，
  // `unchanged` 恒为 0、索引永远推进不了（真机：documents 1799 / bodies 543）。
  // `force` 是无条件重读（重建/调试用），`full` 是只补缺正文的回填——两个不同的指令，
  // 所以 full 这一路**不许**再带上 force。
  assert.equal(Object.hasOwn(calls[0], 'force'), false,
    'mode:"full" 不得翻译成 force:true —— 那会让每次调用重做同一批');
  assert.equal(calls[0].chunk, 10);
  assert.deepEqual([...KB_INDEX_MODES], ['incremental', 'full']);

  // The default mode writes *neither* field: forwarding `mode:'incremental'` on every
  // call would make a default look like a caller's decision (and would change the
  // documented `{rootIds, chunk}` contract for every existing caller).
  await kbIndex({ chunk: 10 });
  assert.equal(Object.hasOwn(calls[1], 'mode'), false);
  assert.equal(Object.hasOwn(calls[1], 'force'), false);

  // An explicit `incremental` behaves exactly like the default.
  await kbIndex({ chunk: 10, mode: 'incremental' });
  assert.equal(Object.hasOwn(calls[2], 'mode'), false);
  assert.equal(Object.hasOwn(calls[2], 'force'), false);

  // Anything else is refused *before* the crawl: reading an unknown mode as
  // "incremental" would silently not force the re-read the caller asked for.
  for (const mode of ['FULL', 'full ', 'all', 1, false, {}, ['full']]) {
    const refused = createIndex({ results: [{ rootId: 'r', result: crawlResult() }] });
    await assert.rejects(
      () => refused.kbIndex({ mode }),
      indexRejection('KB_INVALID_ARGUMENT', 'mode-not-incremental-or-full'),
      `mode=${JSON.stringify(mode)} 必须是 KB_INVALID_ARGUMENT`,
    );
    assert.equal(refused.calls.length, 0, `mode=${JSON.stringify(mode)} 必须在 runIndex 之前被拒`);
  }
});

test('kb_index paths 原样透传给 runIndex（含与 rootIds 同时给出）', async () => {
  const { kbIndex, calls } = createIndex({ results: [{ rootId: 'group-disk-750780', result: crawlResult() }] });
  const paths = [
    '群组空间\\数智能力开发组管理总控表\\05 运维管理 -- 孙莹\\06 资源管理\\CMDB拓扑调整',
    '群组空间\\数智能力开发组管理总控表\\02 项目管理\\年度计划',
  ];

  await kbIndex({ paths, rootIds: ['group-disk-750780'], chunk: 1 });
  assert.deepEqual([...calls[0].paths], paths, 'path 必须逐字到达 Host —— 它是索引里的查询键');
  assert.deepEqual(calls[0].rootIds, ['group-disk-750780'],
    'paths 与 rootIds 同时给出时两者都要到：paths 决定文件，rootIds 仍限定空间，不能静默丢掉一个');
  assert.equal(Object.hasOwn(calls[0], 'force'), false, 'incremental + paths 不带 force');

  // Duplicates collapse and surrounding whitespace goes: a path is a lookup key, and
  // the same key twice would just crawl the same directory twice.
  await kbIndex({ paths: [`  ${paths[0]}  `, paths[0], paths[1]] });
  assert.deepEqual([...calls[1].paths], paths);

  // An empty list is "no narrowing", exactly as an empty `rootIds` is.
  await kbIndex({ paths: [] });
  assert.equal(Object.hasOwn(calls[2], 'paths'), false);

  // An unbounded list would be an unbounded number of provider walks behind one call,
  // so the ceiling is refused (never truncated to a prefix).
  const tooMany = Array.from({ length: KB_INDEX_PATHS_MAX + 1 }, (_, index) => `p${index}`);
  for (const value of ['a/b', [1], [''], ['   '], [null], tooMany]) {
    const refused = createIndex({ results: [{ rootId: 'r', result: crawlResult() }] });
    await assert.rejects(
      () => refused.kbIndex({ paths: value }),
      (error) => error.code === 'KB_INVALID_ARGUMENT',
      `paths=${JSON.stringify(value)} 必须是 KB_INVALID_ARGUMENT`,
    );
    assert.equal(refused.calls.length, 0, `paths=${JSON.stringify(value)} 必须在 runIndex 之前被拒`);
  }
});

test('paths 无法解析：KB_INDEX_PATH_UNKNOWN 具名拒绝，消息只带数量与前 3 个 path，不含云端 id', async () => {
  const unknown = [
    '群组空间\\研发\\a.txt',
    '群组空间\\研发\\b.txt',
    '群组空间\\研发\\c.txt',
    '群组空间\\研发\\d.txt',
  ];

  // The Host raises this refusal (only it holds the index), and the constructor lives
  // here so the code, the count and the sample rule stay in one vocabulary.
  const raised = kbIndexPathsUnknown(unknown);
  assert.ok(raised instanceof KbToolImplError);
  assert.equal(raised.code, KB_INDEX_PATH_UNKNOWN);
  assert.equal(KB_INDEX_PATH_UNKNOWN, 'KB_INDEX_PATH_UNKNOWN');
  assert.equal(raised.reason, 'paths-unknown-to-local-index');
  assert.equal(raised.details.count, 4, '数量是全部无法解析的 path 数');
  assert.deepEqual([...raised.details.samples], unknown.slice(0, 3), '样本最多 3 个');
  assert.match(raised.message, /4/u, '消息必须带数量');
  assert.match(raised.message, /a\.txt/u);
  assert.match(raised.message, /c\.txt/u);
  assert.equal(raised.message.includes('d.txt'), false, '第 4 个不能被塞进消息');
  // Not one cloud id: the resolution that failed is exactly the step that would have
  // produced an `appFileId`/`dirId`, so inventing or leaking one is the whole risk.
  for (const leak of ['group-disk-', '750780', 'appFileId', 'dirId']) {
    assert.equal(raised.message.includes(leak), false, `消息不得携带 ${leak}`);
  }

  // Through the tool: the code survives and the message is the Host's diagnostic —
  // raised by this module, so it is re-thrown as-is rather than re-wrapped (a re-wrap
  // would degrade "4 paths are unknown" into "the crawl failed").
  const runCalls = [];
  const kbIndex = createKbIndex({
    runIndex: async (input) => {
      runCalls.push(input);
      throw kbIndexPathsUnknown(unknown);
    },
  });
  await assert.rejects(
    () => kbIndex({ paths: unknown }),
    (error) => {
      assert.ok(error instanceof KbToolImplError, `expected KbToolImplError, got ${String(error)}`);
      assert.equal(error.code, KB_INDEX_PATH_UNKNOWN);
      assert.equal(error.details.count, 4);
      assert.match(error.message, /4/u);
      assert.equal(JSON.stringify(error).includes('750780'), false, '序列化后同样不得出现云端 id');
      return true;
    },
  );
  assert.equal(runCalls.length, 1, '解析失败发生在 Host 内部，runIndex 只被调用一次');
  assert.deepEqual([...runCalls[0].paths], unknown);
});

test('paths 与 selection 冲突时按 selection 拒绝，且一次抓取都不发起', async () => {
  const runCalls = [];
  const kbIndex = createKbIndex({
    runIndex: async (input) => {
      runCalls.push(input);
      return {
        results: [{
          rootId: SCOPE_B,
          result: {
            documents: 1, filesSeen: 1, bytesRead: 10,
            skipped: { unsupported: 0, tooLarge: 0, unchanged: 0 },
            truncated: false, stopReason: null, failures: [],
          },
        }],
      };
    },
    rootsFor: () => [SCOPE_B],
    now: () => CLOCK,
  });
  const paths = ['群组空间\\运维\\a.txt'];

  // The model named a root the session scope excludes. `paths` cannot widen that: a
  // path is only resolvable inside a space the session may search at all.
  await assert.rejects(
    () => kbIndex({ paths, rootIds: [SCOPE_A] }, { session: { id: 's-1' } }),
    indexRejection('KB_SELECTION_UNAVAILABLE', 'requested-roots-outside-selection'),
  );
  assert.equal(runCalls.length, 0, '越权的调用不得触发一次爬取');

  // Inside the selection both arguments reach the Host: `paths` decides the files,
  // the narrowed selection still decides the spaces.
  await kbIndex({ paths, rootIds: [SCOPE_B] }, { session: { id: 's-1' } });
  assert.deepEqual(runCalls[0].paths, paths);
  assert.deepEqual(runCalls[0].rootIds, [SCOPE_B]);
  assert.deepEqual(runCalls[0].selection, [SCOPE_B]);
});

/* -------------------------------------------------------------------------- */
/* 8. kbModelView's projection of a kb_index result                           */
/* -------------------------------------------------------------------------- */

test('kbModelView 投影 kb_index 结果：抓取回执全在，非白名单字段（含嵌套）被隐藏', async () => {
  const { kbIndex } = createIndex({
    results: [{
      rootId: 'group-disk-750780',
      result: crawlResult({
        documents: 1,
        filesSeen: 2,
        bytesRead: 3,
        truncated: true,
        stopReason: 'chunk-limit',
        failures: [{ code: 'READ_FAILED' }],
      }),
    }],
  });
  const value = await kbIndex({ rootIds: ['group-disk-750780'] });

  // A copy that carries extra fields, so the allowlist is exercised on the fields it
  // must remove instead of only on a value that happened to be clean.
  const withExtras = {
    ...value,
    crawlTimeMs: 12_345,
    roots: value.roots.map((root) => ({
      ...root,
      absolutePath: 'C:\\Users\\someone\\薪资表.xlsx',
      nested: { deeper: 1 },
    })),
    totals: { ...value.totals, providerQuota: 'leaked' },
  };
  const view = kbModelView(withExtras);

  // Every field this tool publishes must be publishable: a receipt missing `continues`
  // or `totals` would tell the model a different story than the pipeline did.
  assert.deepEqual(view, { ...value });
  assert.equal('crawlTimeMs' in view, false);
  assert.equal('absolutePath' in view.roots[0], false, '嵌套在 roots[] 里的未知字段同样要藏');
  assert.equal('nested' in view.roots[0], false);
  assert.equal('providerQuota' in view.totals, false);
  assert.equal(JSON.stringify(view).includes('薪资表'), false);
});

/* -------------------------------------------------------------------------- */
/* the session search scope (`/kb spaces …`) — the body half                   */
/* -------------------------------------------------------------------------- */

const SCOPE_A = `group-disk-${AUTHORIZED}`;
const SCOPE_B = 'group-disk-517025-dir-b';

test('未显式给 rootIds 时，kb_search 默认只搜会话选中的空间', async () => {
  const calls = { searchKnowledge: [], readIndex: [] };
  const kbSearch = createKbSearch({
    searchKnowledge: async (input) => {
      calls.searchKnowledge.push(input);
      return { hits: [metadataHit({ documentId: 'doc-a' })], coverage: { complete: 'unknown', scannedCount: 1 }, roots: [SCOPE_B] };
    },
    readIndex: async (input) => {
      calls.readIndex.push(input);
      return [];
    },
    authorizedGroupIds: () => [AUTHORIZED, '517025'],
    rootsFor: () => [SCOPE_B],
    now: () => CLOCK,
  });

  const result = await kbSearch({ query: '规划' }, { session: { id: 's-1' } });
  assert.deepEqual(calls.searchKnowledge[0].rootIds, [SCOPE_B], '默认 rootIds 必须是会话选中的空间');
  assert.deepEqual(calls.searchKnowledge[0].selection, [SCOPE_B]);
  assert.deepEqual(calls.readIndex[0].rootIds, [SCOPE_B], '本地正文检索同样只能查选中的空间');
  assert.equal(result.hits.length, 1);
});

test('显式 rootIds 越出会话范围时拒绝，且不发起任何检索', async () => {
  const calls = { searchKnowledge: [], readIndex: [] };
  const kbSearch = createKbSearch({
    searchKnowledge: async (input) => {
      calls.searchKnowledge.push(input);
      return { hits: [], coverage: { complete: 'unknown', scannedCount: 0 }, roots: [] };
    },
    readIndex: async (input) => {
      calls.readIndex.push(input);
      return [];
    },
    authorizedGroupIds: () => [AUTHORIZED, '517025'],
    rootsFor: () => [SCOPE_B],
    now: () => CLOCK,
  });

  await assert.rejects(
    () => kbSearch({ query: '规划', rootIds: [SCOPE_A] }, { session: { id: 's-1' } }),
    rejection((error) => {
      assert.equal(error.code, 'KB_SELECTION_UNAVAILABLE');
      assert.equal(error.reason, 'requested-roots-outside-selection');
      return true;
    }),
  );
  assert.deepEqual(calls.searchKnowledge, [], '越权的 rootIds 不得被送去扫描');
  assert.deepEqual(calls.readIndex, []);
});

test('kb_index 同样按会话范围收窄，且越权 rootIds 被拒绝', async () => {
  const runCalls = [];
  const kbIndex = createKbIndex({
    runIndex: async (input) => {
      runCalls.push(input);
      return {
        results: [{
          rootId: SCOPE_B,
          result: {
            documents: 1, filesSeen: 1, bytesRead: 10,
            skipped: { unsupported: 0, tooLarge: 0, unchanged: 0 },
            truncated: false, stopReason: null, failures: [],
          },
        }],
      };
    },
    rootsFor: () => [SCOPE_B],
    now: () => CLOCK,
  });

  await kbIndex({}, { session: { id: 's-1' } });
  assert.deepEqual(runCalls[0].rootIds, [SCOPE_B], '未指定根时默认只给选中的空间建索引');
  assert.deepEqual(runCalls[0].selection, [SCOPE_B]);

  await assert.rejects(
    () => kbIndex({ rootIds: [SCOPE_A] }, { session: { id: 's-1' } }),
    rejection((error) => error.code === 'KB_SELECTION_UNAVAILABLE'),
  );
  assert.equal(runCalls.length, 1, '被拒的调用不得触发一次爬取');
});

test('本地未命中 + 云端很慢 → 仍在 2s 预算内返回，live:false / complete:"unknown"', async () => {
  // 本地命中时根本不发云端请求（下一个用例），所以 2s 预算分支只剩"本地没命中"这一条
  // 路径。这条用例把那条路径钉住：没有它，预算就变成无测试保护的行为。
  let cloudCalls = 0;
  const slow = createKbSearch({
    searchKnowledge: () => {
      cloudCalls += 1;
      return new Promise(() => {});
    },
    readIndex: async () => [],
    authorizedGroupIds: () => [AUTHORIZED],
    now: () => CLOCK,
  });

  const started = Date.now();
  let error;
  try {
    await slow({ query: '库里没有的词' }, {});
  } catch (thrown) {
    error = thrown;
  }
  const elapsed = Date.now() - started;

  assert.equal(cloudCalls, 1, '本地没命中时云端必须被问一次');
  assert.ok(elapsed >= 1_900, `必须真的等过预算，实际 ${elapsed}ms`);
  assert.ok(elapsed < 4_000, `默认必须在预算内返回，实际 ${elapsed}ms`);
  // 预算到点、云端没有答案：这是"本次未命中"，不是"知识库里不存在"。
  assert.equal(error?.code, 'NO_EVIDENCE');
  assert.equal(error?.details?.coverage?.live, false, '超时必须如实标注 live:false');
  assert.equal(error?.details?.coverage?.complete, 'unknown', '没有重新走过语料时 complete 不能是 true');
});

test('live:true 时仍然等云端跑完（需要实时语料时不受预算限制）', async () => {
  const search = createKbSearch({
    searchKnowledge: async () => ({
      hits: [metadataHit({ documentId: 'doc-cloud' })],
      roots: [`group-disk-${AUTHORIZED}`],
      coverage: { complete: false },
    }),
    readIndex: async () => [],
    authorizedGroupIds: () => [AUTHORIZED],
    now: () => CLOCK,
  });
  const result = await search({ query: 'x', live: true }, {});
  assert.deepEqual(result.hits.map((h) => h.documentId), ['doc-cloud']);
  assert.equal(result.coverage.live, true);
});

test('本地已命中时云端请求计数为 0：改写自"只给很短宽限"的旧断言', async () => {
  // 旧断言（本文件历史版本）：本地命中时云端只等 300ms，「慢云端不能把答案拖到秒级」。
  // 真机实测否掉了那个设计——300ms 宽限下本地命中的调用仍是 352/355/358/416ms
  // （首次冷开索引 1 278ms），因为 HTTP 一旦发出就不可取消。所以契约改成更严格的一句：
  // 本地命中时**一次请求都不发**。旧的"短宽限"不再存在，这条断言因此不是被删掉，而是
  // 被"计数为 0"替代。
  let cloudCalls = 0;
  let localCalled = 0;
  const search = createKbSearch({
    searchKnowledge: async () => {
      cloudCalls += 1;
      return { hits: [metadataHit({ documentId: 'doc-cloud' })] };
    },
    readIndex: async () => {
      localCalled += 1;
      return [bodyHit({ documentId: 'doc-local' })];
    },
    authorizedGroupIds: () => [AUTHORIZED],
    now: () => CLOCK,
  });
  const started = Date.now();
  const result = await search({ query: '风险防控' }, {});
  const elapsed = Date.now() - started;
  assert.equal(localCalled, 1);
  assert.equal(cloudCalls, 0, '本地命中不得发起云端请求');
  assert.ok(elapsed < 100, `本地命中必须在 100ms 内返回，实际 ${elapsed}ms`);
  assert.deepEqual(result.hits.map((hit) => hit.documentId), ['doc-local'], '只返回本地命中');
  assert.equal(result.coverage.live, false, '没有走云端时必须如实标注 live:false');
});
