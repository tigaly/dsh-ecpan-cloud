import test from 'node:test';
import assert from 'node:assert/strict';

import { createCitation, decodeCitation } from '../src/kb/citation.mjs';
import {
  CITATION_MISSING_PARSER_VERSION,
  KB_COVERAGE_VALUES,
  KB_NO_EVIDENCE,
  KB_READ_MAX_CHARS,
  KB_SEARCH_LIMIT_DEFAULT,
  KbToolImplError,
  createKbRead,
  createKbSearch,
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

  const result = await kbSearch({ query: '规划' });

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

  const result = await kbSearch({ query: '规划', limit: 6 });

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
  const both = await twoSources({ query: '规划' });
  assert.deepEqual(both.hits.map((candidate) => candidate.documentId), ['doc-a', 'doc-b']);

  // `limit` cuts after filtering and de-duplication, so a dropped or merged hit
  // never consumes one of the requested slots.
  const { kbSearch: limited } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' }), metadataHit({ documentId: 'doc-2' })],
    indexHits: [bodyHit({ documentId: 'doc-1' }), bodyHit({ documentId: 'doc-3' })],
  });
  const page = await limited({ query: '规划', limit: 2 });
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
  const walked = await kbSearch({ query: '规划' });
  assert.equal(triState(walked.coverage), 'unknown');
  assert.equal(walked.coverage.scannedCount, 382);

  // The guard, not a re-derivation: an upstream that *claims* `true` for a group
  // root cannot make this module agree with it (DESIGN §9, "群空间遍历完 → unknown").
  const { kbSearch: optimistic } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: true, scannedCount: 382 },
    roots: [`group-disk-${AUTHORIZED}`],
  });
  assert.equal(triState((await optimistic({ query: '规划' })).coverage), 'unknown');

  // And the other direction: a cursor-backed drive root keeps its `true`, so the
  // guard is precise instead of blanket pessimism.
  const { kbSearch: drive } = createSearch({
    metadataHits: [{ documentId: 'doc-drive', kind: 'drive-root', rootId: 'drive-12', fileName: '预算.xlsx', score: 2 }],
    metadataCoverage: { complete: true, scannedCount: 69 },
    roots: ['drive-12'],
    indexHits: [],
  });
  const complete = await drive({ query: '预算' });
  assert.equal(triState(complete.coverage), true);
  assert.deepEqual([...complete.roots], ['drive-12']);

  // A known-incomplete scan stays false.
  const { kbSearch: truncated } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: false, scannedCount: 2_000 },
  });
  assert.equal(triState((await truncated({ query: '规划' })).coverage), false);

  // Losing the local index narrows recall, so completeness cannot be claimed even
  // when the metadata pass thinks it saw everything.
  const { kbSearch: noIndex } = createSearch({
    metadataHits: [metadataHit({ documentId: 'doc-1' })],
    metadataCoverage: { complete: true, scannedCount: 69 },
    roots: ['drive-12'],
    indexError: new Error('index closed'),
  });
  const degraded = await noIndex({ query: '规划' });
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
  const labelled = await freshness({ query: '规划' });
  assert.deepEqual(
    labelled.hits.map((candidate) => [candidate.documentId, candidate.evidenceState]),
    [['doc-fresh', 'fresh'], ['doc-stale', 'stale'], ['doc-mirror', undefined]],
    'by default a stale hit is returned and labelled, never silently dropped',
  );
  const strict = await freshness({ query: '规划', strictFreshness: true });
  assert.deepEqual(strict.hits.map((candidate) => candidate.documentId), ['doc-fresh'],
    'strict means proven fresh: stale and unproven hits are dropped, not merely labelled');
  await assert.rejects(
    freshness({ query: '规划', strictFreshness: 'yes' }),
    rejection((error) => error.code === 'KB_INVALID_ARGUMENT'),
  );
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
  assert.equal(whole.maxChars, 40_000, 'the default ceiling is DESIGN §8’s 40KB');
  assert.equal(whole.url, '/plugins/ecpan-kb/open/abc', 'a stable link is a legitimate field');
  assert.deepEqual({ ...whole.revision }, { md5: 'a'.repeat(32), version: 3, parserVersion: 2 },
    'the citation revision is reported when the reader does not supply one');

  // The hard top is a clamp, not an error; a non-positive or fractional bound is.
  const clamped = await short({ citationId: token, maxChars: 999_999 });
  assert.equal(clamped.maxChars, KB_READ_MAX_CHARS);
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
