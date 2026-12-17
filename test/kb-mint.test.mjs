import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CITATION_DEFAULT_TTL_MS,
  CITATION_VERSION,
  createCitation,
  decodeCitation,
} from '../src/kb/citation.mjs';
import {
  KB_CITATION_SECRET_MIN_LENGTH,
  KB_SECRET_ENV_NAME,
  KbMintError,
  mintKnowledgeCitation,
  requireCitationSecret,
} from '../src/kb/mint.mjs';
import { CITATION_MISSING_PARSER_VERSION } from '../src/kb/tools-impl.mjs';

/**
 * The **producer** half of a citation: `hit → citationId`.
 *
 * ## The defect these tests exist for
 * `createCitation` had no production caller: only tests minted tokens. So a model
 * could never receive a `citationId`, `kb_read` had nothing to take, and the two
 * new personal-drive fields (`rootUsn`, `parentId`) were never written into a token
 * — the fields existed in the payload whitelist and nowhere else.
 *
 * These cases pin the four properties a mint must have before it is wired to a tool
 * body, and each one is a way a mint could look fine while producing a citation
 * that is unusable or unverifiable:
 *
 * 1. what it mints is what `decodeCitation` (and therefore `knowledge.read`) reads
 *    back, field for field, and the payload carries nothing but the citation
 *    vocabulary — an identity smuggled into a signed body would be a reference
 *    asserting who is reading it;
 * 2. a revision that cannot name a version is refused: the token's whole job is to
 *    be re-verified against fresh metadata, and an unversioned token has nothing
 *    left to check;
 * 3. a key the Host did not choose is refused by name — never shortened, never
 *    derived, never replaced by a process-local temporary;
 * 4. personal-drive addressing travels *inside* the token when the hit has it, and
 *    is simply absent on a plane that has no such address (a group-disk hit), so
 *    the optional fields never fail a mint that does not need them.
 */

const SECRET = 'test-citation-secret-0123456789abcdef';
/** Below the minting floor, yet long enough for `citation.mjs`'s own 16-char floor. */
const SHORT_SECRET = 'x'.repeat(KB_CITATION_SECRET_MIN_LENGTH - 1);
const MD5 = '900150983cd24fb0d6963f7d28e17f72';
const HEX_256 = '0123456789abcdef0123456789abcdef';

/** A fixed clock: `iat`/`exp` must be reproducible, not sampled. */
const NOW = 1_700_000_000_000;

const CONTEXT = Object.freeze({
  providerId: 'bot-1',
  accountEpoch: 3,
  grantId: 'grant_1',
});

// ---------------------------------------------------------------- fixtures

function driveHit(overrides = {}) {
  return {
    documentId: 'f1',
    revision: { md5: MD5, version: 7, parserVersion: 2 },
    rootId: 'drive--2-recursive',
    kind: 'drive-file',
    groupId: '-2',
    ...overrides,
  };
}

function groupDiskHit(overrides = {}) {
  return {
    documentId: '86591',
    revision: { md5: MD5, version: 12, parserVersion: 2 },
    rootId: 'group-disk-1234',
    kind: 'group-disk-file',
    groupId: '1234',
    dirId: '88',
    ...overrides,
  };
}

/** Mint with the fixture's fixed clock so the token is stable across a case. */
function mint({ hit, secret = SECRET, context = CONTEXT, ttlMs } = {}) {
  return mintKnowledgeCitation({
    hit, secret, secretSource: 'config', context, now: () => NOW, ...(ttlMs === undefined ? {} : { ttlMs }),
  });
}

function decode(citationId, { secret = SECRET, now = () => NOW } = {}) {
  return decodeCitation({ token: citationId, secret, now });
}

/** The payload `createCitation` accepts, for asserting what the *mint* adds. */
function rawPayload(overrides = {}) {
  return {
    documentId: 'f1',
    revision: { md5: MD5 },
    rootId: 'drive--2-recursive',
    kind: 'drive-file',
    groupId: '-2',
    providerId: CONTEXT.providerId,
    accountEpoch: CONTEXT.accountEpoch,
    grantId: CONTEXT.grantId,
    ...overrides,
  };
}

const has = (object, key) => Object.hasOwn(object, key);

// ------------------------------------------------------------------- cases

test('a minted citation decodes back to the hit and carries only citation fields', () => {
  const { citationId } = mint({ hit: driveHit() });

  // The return is a token and nothing else: a hit's excerpt, title and path belong
  // to the tool result, never to the citation.
  assert.equal(typeof citationId, 'string');
  assert.deepEqual(Object.keys(mint({ hit: driveHit() })), ['citationId']);

  // Wire shape: two canonical base64url segments, no `=` padding (DESIGN §7.2), and
  // no secret material anywhere in the token.
  const segments = citationId.split('.');
  assert.equal(segments.length, 2, 'a citation is head.signature');
  for (const segment of segments) assert.match(segment, /^[A-Za-z0-9_-]+$/u);
  assert.equal(citationId.includes('='), false, 'base64url without padding');
  assert.equal(citationId.includes(SECRET), false, 'the key never travels in the token');

  const decoded = decode(citationId);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.payload.v, CITATION_VERSION);
  assert.equal(decoded.payload.iat, NOW, 'iat comes from the injected clock');
  assert.equal(decoded.payload.exp, NOW + CITATION_DEFAULT_TTL_MS, 'exp is iat + the default 8h TTL');
  assert.equal(decoded.payload.documentId, 'f1');
  assert.equal(decoded.payload.rootId, 'drive--2-recursive');
  assert.equal(decoded.payload.kind, 'drive-file');
  assert.equal(decoded.payload.groupId, '-2');
  assert.equal(decoded.payload.providerId, 'bot-1');
  assert.equal(decoded.payload.accountEpoch, 3);
  assert.equal(decoded.payload.grantId, 'grant_1');
  assert.deepEqual(decoded.payload.revision, { md5: MD5, version: 7, parserVersion: 2 });

  // The payload is an *allowlist*, so nothing else can arrive from the hit side —
  // an identity in a signed body would be a reference claiming to be someone else.
  assert.throws(() => mint({ hit: driveHit({ actor: 'u-alpha' }) }), (error) => {
    assert.ok(error instanceof KbMintError);
    assert.equal(error.code, 'CITATION_INVALID_PAYLOAD');
    assert.equal(error.reason, 'hit.actor-not-a-citation-field');
    return true;
  });
  assert.throws(() => mint({ hit: driveHit({ fileMd5: MD5 }) }), (error) => {
    assert.equal(error.code, 'CITATION_INVALID_PAYLOAD');
    assert.equal(error.reason, 'hit.fileMd5-not-a-citation-field');
    return true;
  });
});

test('a hit without a parser version is refused instead of minting weak evidence', () => {
  const { parserVersion: _omitted, ...unversionedParser } = driveHit().revision;

  // 2a. Missing parserVersion: the consume side would refuse it anyway
  //     (`CITATION_MISSING_PARSER_VERSION`), so the mint refuses the same condition
  //     with the same code — one name for one defect on both sides of the wire.
  assert.throws(() => mint({ hit: driveHit({ revision: unversionedParser }) }), (error) => {
    assert.ok(error instanceof KbMintError);
    assert.equal(error.code, CITATION_MISSING_PARSER_VERSION);
    assert.equal(error.reason, 'parser-version-missing');
    return true;
  });

  // 2b. A parser version that is not a non-negative integer is the same refusal
  //     (exactly the predicate `knowledge.read` applies to a decoded token).
  for (const bad of ['2', -1, 2.5, null]) {
    assert.throws(() => mint({ hit: driveHit({ revision: { ...unversionedParser, parserVersion: bad } }) }), (error) => {
      assert.equal(error.code, CITATION_MISSING_PARSER_VERSION);
      assert.ok(error.reason === 'parser-version-invalid' || error.reason === 'parser-version-missing');
      return true;
    });
  }

  // 2c. Why the mint is the enforcing layer: `citation.mjs` treats parserVersion as
  //     optional, so the same payload mints fine one level down. Left to the tool
  //     body, a hit could produce a citation `kb_read` then refuses to read.
  assert.doesNotThrow(() => createCitation({ payload: rawPayload(), secret: SECRET, now: () => NOW }));

  // 2d. An unversioned revision cannot be re-verified at all, so it is not citable.
  assert.throws(() => mint({ hit: driveHit({ revision: { parserVersion: 2 } }) }), (error) => {
    assert.equal(error.code, 'CITATION_INVALID_PAYLOAD');
    assert.equal(error.reason, 'revision-without-md5-or-version');
    return true;
  });
  assert.throws(() => mint({ hit: driveHit({ revision: { md5: MD5 } }) }), (error) => {
    assert.equal(error.code, CITATION_MISSING_PARSER_VERSION);
    return true;
  });
  // A revision that names only `version` is expressible, so it mints.
  const versionOnly = decode(mint({ hit: driveHit({ revision: { version: 7, parserVersion: 2 } }) }).citationId);
  assert.deepEqual(versionOnly.payload.revision, { version: 7, parserVersion: 2 });
});

test('the secret must be the Host\'s: weak keys and absent keys are refused by name', () => {
  // 3a. Weak, from `config`: refused, never shortened.
  assert.throws(
    () => requireCitationSecret({ config: { citationSecret: SHORT_SECRET }, env: {} }),
    (error) => {
      assert.ok(error instanceof KbMintError);
      assert.equal(error.code, 'KB_SECRET_TOO_WEAK');
      assert.equal(error.reason, 'secret-below-min-length');
      return true;
    },
  );
  // 3b. Weak, from `env`: the same code, whichever source supplied it.
  assert.throws(
    () => requireCitationSecret({ config: {}, env: { [KB_SECRET_ENV_NAME]: SHORT_SECRET } }),
    (error) => {
      assert.equal(error.code, 'KB_SECRET_TOO_WEAK');
      return true;
    },
  );
  // 3c. Absent everywhere: a named refusal, not a generated temporary key.
  assert.throws(() => requireCitationSecret({ config: {}, env: {} }), (error) => {
    assert.equal(error.code, 'KB_SECRET_MISSING');
    assert.equal(error.reason, 'citation-secret-absent');
    return true;
  });
  assert.throws(() => requireCitationSecret(), (error) => {
    assert.equal(error.code, 'KB_SECRET_MISSING');
    return true;
  });

  // 3d. Source resolution: `config` wins, an empty `config` value is *absent* (so it
  //     falls back to env instead of becoming a one-character key), and the source
  //     is reported back to the caller.
  const fromConfig = requireCitationSecret({
    config: { citationSecret: SECRET }, env: { [KB_SECRET_ENV_NAME]: HEX_256 },
  });
  assert.deepEqual({ ...fromConfig }, { secret: SECRET, source: 'config' });
  assert.equal(Object.isFrozen(fromConfig), true);
  const fromEnv = requireCitationSecret({ config: { citationSecret: '' }, env: { [KB_SECRET_ENV_NAME]: SECRET } });
  assert.deepEqual({ ...fromEnv }, { secret: SECRET, source: 'env' });
  assert.equal(requireCitationSecret({ env: { [KB_SECRET_ENV_NAME]: SECRET } }).source, 'env');

  // 3e. The mint enforces the floor itself, so a caller cannot skip the resolver.
  //     `citation.mjs`'s own floor is 16, which is why this key mints one level down.
  assert.doesNotThrow(() => createCitation({ payload: rawPayload(), secret: SHORT_SECRET, now: () => NOW }));
  assert.throws(() => mint({ hit: driveHit(), secret: SHORT_SECRET }), (error) => {
    assert.equal(error.code, 'KB_SECRET_TOO_WEAK');
    return true;
  });
  assert.throws(() => mintKnowledgeCitation({
    hit: driveHit(), secret: undefined, context: CONTEXT, now: () => NOW,
  }), (error) => {
    assert.equal(error.code, 'KB_SECRET_TOO_WEAK');
    assert.equal(error.reason, 'secret-not-a-string');
    return true;
  });

  // 3f. "Somehow obtained" is not a provenance: an unknown source is a programmer
  //     error, not a mint.
  assert.throws(() => mintKnowledgeCitation({
    hit: driveHit(), secret: SECRET, secretSource: 'generated', context: CONTEXT, now: () => NOW,
  }), TypeError);
});

test('personal-drive addressing travels in the token, and is absent where it does not exist', () => {
  const ROOT_USN = '10054994';

  // 4a. A personal-drive hit that has the provider's address writes both values into
  //     the signed payload — `kb_read` takes only a citationId, so this is their only
  //     route to the provider.
  const withAddressing = decode(mint({
    hit: driveHit({ rootUsn: ROOT_USN, parentId: '517025' }),
  }).citationId);
  assert.equal(withAddressing.ok, true);
  assert.equal(withAddressing.payload.rootUsn, ROOT_USN);
  assert.equal(withAddressing.payload.parentId, '517025', 'a string folder id round-trips as a string');

  // 4b. The provider also spells a folder id as a number, so a safe integer must stay
  //     a number instead of being re-typed into a different token.
  const numeric = decode(mint({ hit: driveHit({ rootUsn: ROOT_USN, parentId: 517025 }) }).citationId);
  assert.equal(numeric.payload.parentId, 517025);
  assert.equal(typeof numeric.payload.parentId, 'number');

  // 4c. An empty `rootUsn` is "no address", not an address: it is omitted rather
  //     than written, matching what `knowledge.read` treats as absent.
  const emptyUsn = decode(mint({ hit: driveHit({ rootUsn: '', parentId: 517025 }) }).citationId);
  assert.equal(has(emptyUsn.payload, 'rootUsn'), false);

  // 4d. A group-disk hit has no drive address, so neither key appears — the optional
  //     fields must never block a plane that does not have them.
  const groupDisk = decode(mint({ hit: groupDiskHit() }).citationId);
  assert.equal(groupDisk.ok, true);
  assert.equal(has(groupDisk.payload, 'rootUsn'), false, 'a group-disk citation has no rootUsn');
  assert.equal(has(groupDisk.payload, 'parentId'), false, 'a group-disk citation has no parentId');
  assert.equal(groupDisk.payload.dirId, '88', 'the cloud-disk directory does travel');
  assert.equal(groupDisk.payload.groupId, '1234');
  assert.equal(groupDisk.payload.kind, 'group-disk-file');
});
