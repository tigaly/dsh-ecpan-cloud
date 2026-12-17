/**
 * The **producer** side of a knowledge citation: `hit → citationId`.
 *
 * `./citation.mjs` owns the token format (what a citation *is*) and `./tools-impl.mjs`
 * owns the consume side (may this token still be read). Neither of them decides
 * *when a hit becomes citable* — until now nothing did, so `createCitation` had no
 * production caller at all and a model could never receive a `citationId`. This
 * file is that missing gate, kept as a pure unit so it can be exercised without a
 * Host: no `ctx`, no I/O, no secret of its own.
 *
 * ## Why a mint boundary rather than a call to `createCitation` at the tool site
 * A citation is the only durable handle a hit may take into a session (DESIGN §7.2),
 * so the three ways a mint can quietly produce a *weak* reference are worth
 * refusing in one place instead of at every call site:
 *
 * 1. **A key the Host did not really choose.** {@link requireCitationSecret} reads
 *    `config.citationSecret`, then `ECPAN_CITATION_SECRET`, and otherwise refuses
 *    by name. It never derives a key from a hostname, a session id or the clock, and
 *    never shortens its floor to make a call succeed: a temporary key would make
 *    every citation of one process verifiable to that process only, which reads as
 *    "signed" while proving nothing.
 * 2. **A revision that cannot name its version.** A token that carries neither
 *    `revision.md5` nor `revision.version` cannot be re-verified against fresh
 *    metadata (`knowledge.read` step 3), so it would be a signature over "some
 *    file, at some point" — worse than no citation, because it *looks* checkable.
 *    Refused here, before a token exists.
 * 3. **A body whose parser is unknown.** `revision.parserVersion` is optional in
 *    `citation.mjs` (a token shape is not a policy) and **required** on the consume
 *    side (`CITATION_MISSING_PARSER_VERSION` in `./tools-impl.mjs`). Minting one
 *    without it would only move the refusal one hop later, after the model has
 *    already been handed a citation it cannot read — so the mint is where the
 *    requirement bites.
 *
 * ## Why the payload is built from an allowlist and never spread
 * The hit's shape is fixed ({@link KB_MINT_HIT_FIELDS}) and an unknown key is a
 * **refusal**, not something to drop. The same reasoning as `citation.mjs`: a
 * silently dropped field is how "the tool meant X but the token says Y" stays
 * invisible. It is also what keeps an identity out of a signed body: `actor` is the
 * Host's to state (`input.actor`, checked in `#execute`), and a hit that carries one
 * would otherwise be one spread away from a token asserting who is reading it.
 */
import { CITATION_DEFAULT_TTL_MS, createCitation } from './citation.mjs';
import { CITATION_MISSING_PARSER_VERSION } from './tools-impl.mjs';

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The minting floor for a citation secret, in characters.
 *
 * Deliberately **stricter** than `CITATION_SECRET_MIN_LENGTH` in `./citation.mjs`
 * (16): that floor is shared with the decode path, which must keep accepting
 * tokens already sitting in sessions, while a *minted* token is a fresh
 * capability and nothing forces the producer to be lenient. 32 characters is the
 * lowest length that still carries real entropy when a Host spells a secret as a
 * hex digest (32 hex = 128 bits) or as a 256-bit key in its compact form — the two
 * spellings a deployment actually uses. Nothing here ever *shortens* the floor to
 * make a call pass: a short key is refused by name.
 */
export const KB_CITATION_SECRET_MIN_LENGTH = 32;

/** The env var a deployment may set instead of `config.citationSecret`. */
export const KB_SECRET_ENV_NAME = 'ECPAN_CITATION_SECRET';

/** Where a secret may come from, in precedence order (`config` wins). */
export const KB_SECRET_SOURCES = Object.freeze(['config', 'env']);

/**
 * The fields a hit may offer to a mint — the payload's own vocabulary plus the two
 * personal-drive addressing values. Anything else is refused (see the module note).
 *
 * `groupId` is listed even though a personal-drive hit has no group: the citation
 * payload requires `groupId` on *every* payload (`citation.mjs`), and a drive hit
 * states its own space sentinel (`-2`) rather than omitting the field.
 */
export const KB_MINT_HIT_FIELDS = Object.freeze([
  'documentId', 'revision', 'rootId', 'kind', 'groupId', 'dirId', 'rootUsn', 'parentId',
]);

/**
 * The condition names a mint raises.
 *
 * Only the two `KB_SECRET_*` codes are new, and both are the ones an operator sees
 * in a log line. The citation-level conditions reuse the codes that already own
 * them — `CITATION_INVALID_PAYLOAD` (payload shape) and
 * `CITATION_MISSING_PARSER_VERSION` (body with no parser version) — so the same
 * defect is never called two different things on the two sides of the wire.
 */
export const KB_MINT_ERROR_CODES = Object.freeze([
  'KB_SECRET_MISSING',
  'KB_SECRET_TOO_WEAK',
  'CITATION_INVALID_PAYLOAD',
  CITATION_MISSING_PARSER_VERSION,
]);

/**
 * Fixed messages per code.
 *
 * Never interpolated from the payload, the hit or the secret, so a refusal that
 * reaches a log line cannot carry a key, a file name or a document id.
 */
const MINT_MESSAGES = Object.freeze({
  KB_SECRET_MISSING:
    `A citation secret is required: pass config.citationSecret or set ${KB_SECRET_ENV_NAME}.`,
  KB_SECRET_TOO_WEAK:
    `A citation secret of at least ${KB_CITATION_SECRET_MIN_LENGTH} characters is required.`,
  CITATION_INVALID_PAYLOAD: 'The citation payload is invalid.',
  [CITATION_MISSING_PARSER_VERSION]:
    'A citation revision must carry the parser version that produced its body.',
});

/**
 * A mint refusal with a stable, non-secret code and an optional short `reason`.
 *
 * `reason` is a bounded diagnostic for the Host (mirroring `decodeCitation`'s
 * `{ ok: false, code, reason }`); it is never a response-body field. Anything the
 * citation layer itself refuses still surfaces unchanged as a `CitationError`, so
 * a caller that already handles token errors keeps working.
 */
export class KbMintError extends Error {
  #code;
  #reason;

  constructor(code, reason) {
    if (!KB_MINT_ERROR_CODES.includes(code)) {
      throw new TypeError(`Unknown knowledge-mint error code: ${String(code)}`);
    }
    super(MINT_MESSAGES[code]);
    this.name = 'KbMintError';
    this.#code = code;
    this.#reason = typeof reason === 'string' && reason ? reason : undefined;
  }

  get code() { return this.#code; }

  get reason() { return this.#reason; }

  toJSON() {
    return {
      name: 'KbMintError',
      code: this.#code,
      message: MINT_MESSAGES[this.#code],
      ...(this.#reason === undefined ? {} : { reason: this.#reason }),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Secret                                                                      */
/* -------------------------------------------------------------------------- */

function weakSecret(reason) {
  return new KbMintError('KB_SECRET_TOO_WEAK', reason);
}

/** A usable key string, or `null` for "this source did not supply one". */
function suppliedSecret(value) {
  return typeof value === 'string' && value ? value : null;
}

/**
 * Enforce the minting floor on one key.
 *
 * The floor is checked here rather than delegated to `createCitation` because that
 * check is shared with the decode path and therefore set at 16; a producer must be
 * able to demand more without narrowing what an already-issued token may be
 * verified against.
 */
function assertMintableSecret(secret) {
  if (typeof secret !== 'string') throw weakSecret('secret-not-a-string');
  if (secret.length < KB_CITATION_SECRET_MIN_LENGTH) throw weakSecret('secret-below-min-length');
  return secret;
}

/**
 * Resolve the citation secret the Host is willing to sign with.
 *
 * Order is `config.citationSecret` → `env.ECPAN_CITATION_SECRET` (the same env name
 * `EcpanCloudService` reads). An empty string counts as *absent*, not as a
 * one-character key, so a deployment that clears the setting gets the named
 * `KB_SECRET_MISSING` instead of a silent weakness.
 *
 * @param {object} [options]
 * @param {{ citationSecret?: string }|null} [options.config]
 * @param {Record<string, string|undefined>|null} [options.env]
 * @returns {{ secret: string, source: 'config'|'env' }}
 * @throws {KbMintError} `KB_SECRET_MISSING` when neither source supplies a key,
 *   `KB_SECRET_TOO_WEAK` when the supplied key is below the minting floor
 */
export function requireCitationSecret({ config, env } = {}) {
  const fromConfig = suppliedSecret(config?.citationSecret);
  if (fromConfig !== null) {
    return Object.freeze({ secret: assertMintableSecret(fromConfig), source: 'config' });
  }
  const fromEnv = suppliedSecret(env?.[KB_SECRET_ENV_NAME]);
  if (fromEnv !== null) {
    return Object.freeze({ secret: assertMintableSecret(fromEnv), source: 'env' });
  }
  throw new KbMintError('KB_SECRET_MISSING', 'citation-secret-absent');
}

/* -------------------------------------------------------------------------- */
/* Mint                                                                        */
/* -------------------------------------------------------------------------- */

function invalidHit(reason) {
  return new KbMintError('CITATION_INVALID_PAYLOAD', reason);
}

function isObjectLike(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function revisionOf(value) {
  if (!isObjectLike(value)) throw invalidHit('revision-not-an-object');
  return value;
}

/**
 * Why an unversioned hit must be refused rather than minted "best effort".
 *
 * `knowledge.read` re-verifies a citation by comparing its `revision` with the
 * *fresh* metadata of the file it now finds (step 3, `#assertCitationRevision`). A
 * revision that names neither `md5` nor `version` gives that comparison nothing to
 * compare, so the token would sail through the check that exists to notice a
 * changed document: signed, decodable, and unverifiable. "The file is the same one"
 * is exactly the claim the token is supposed to *prove*, not assume — so a hit that
 * cannot express a version is not citable, and the caller must re-read the metadata
 * (or re-search) instead.
 */
function requireVersionedRevision(revision) {
  const hasMd5 = revision.md5 !== undefined && revision.md5 !== null;
  const hasVersion = revision.version !== undefined && revision.version !== null;
  if (!hasMd5 && !hasVersion) throw invalidHit('revision-without-md5-or-version');
  return revision;
}

/** A parser version the consume side would accept, or the same refusal it would raise. */
function requireParserVersion(revision) {
  const value = revision.parserVersion;
  if (value === undefined || value === null) {
    throw new KbMintError(CITATION_MISSING_PARSER_VERSION, 'parser-version-missing');
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new KbMintError(CITATION_MISSING_PARSER_VERSION, 'parser-version-invalid');
  }
  return value;
}

function rejectUnknownHitField(hit) {
  for (const key of Object.keys(hit)) {
    if (!KB_MINT_HIT_FIELDS.includes(key)) throw invalidHit(`hit.${key}-not-a-citation-field`);
  }
}

/**
 * Personal-drive addressing, written only when the hit actually has it.
 *
 * `rootUsn`/`parentId` are optional on **every** payload: a group-space or
 * group-disk hit has neither, and an absent value must not fail a mint (the group
 * planes would then become uncitable). `''` is treated as absent for `rootUsn`
 * (the same rule `#readDriveKnowledge` applies when it builds the drive reference),
 * because the provider's "no USN" spelling is not an address.
 */
function addressingOf(hit) {
  const addressing = {};
  const rootUsn = hit.rootUsn;
  if (rootUsn !== undefined && rootUsn !== null && rootUsn !== '') addressing.rootUsn = rootUsn;
  const parentId = hit.parentId;
  if (parentId !== undefined && parentId !== null) addressing.parentId = parentId;
  return addressing;
}

/**
 * Turn one hit into a `citationId`.
 *
 * @param {object} options
 * @param {object} options.hit
 *   `{ documentId, revision: { md5?, version?, parserVersion }, rootId, kind,
 *      groupId, dirId?, rootUsn?, parentId? }` — see {@link KB_MINT_HIT_FIELDS}.
 *   `revision` must name `md5` or `version`, and always `parserVersion`.
 * @param {string} options.secret the same secret `decodeCitation` will use
 * @param {'config'|'env'} [options.secretSource] where the caller got `secret`;
 *   recorded as the provenance of the key (and validated, so "somehow obtained"
 *   cannot pass as a source)
 * @param {{ providerId: string, accountEpoch: number|string, grantId: string }} options.context
 *   the authorization axes the citation is bound to; `knowledge.read` compares
 *   all three before anything is fetched
 * @param {() => number} [options.now] injected clock (epoch ms)
 * @param {number} [options.ttlMs] lifetime; defaults to
 *   {@link CITATION_DEFAULT_TTL_MS} (8h, DESIGN §7.5)
 * @returns {{ citationId: string }} the token, and nothing else: a hit's excerpt,
 *   title and path belong to the tool result, never to the citation
 * @throws {KbMintError} on a key below the minting floor, an unversioned revision,
 *   a missing/invalid parser version, or an unknown hit field
 * @throws {import('./citation.mjs').CitationError} when the rest of the payload is
 *   refused by the citation layer itself (missing `documentId`, a bad `kind`, …)
 */
export function mintKnowledgeCitation({
  hit,
  secret,
  secretSource,
  context,
  now = Date.now,
  ttlMs = CITATION_DEFAULT_TTL_MS,
} = {}) {
  // The key first: nothing about a hit should be inspected before we know the
  // signature can mean anything.
  assertMintableSecret(secret);
  if (secretSource !== undefined && !KB_SECRET_SOURCES.includes(secretSource)) {
    throw new TypeError(`secretSource must be one of ${KB_SECRET_SOURCES.join(', ')}`);
  }
  if (!isObjectLike(hit)) throw invalidHit('hit-not-an-object');
  rejectUnknownHitField(hit);
  if (!isObjectLike(context)) throw invalidHit('context-not-an-object');

  const revision = requireVersionedRevision(revisionOf(hit.revision));
  const parserVersion = requireParserVersion(revision);

  const payload = {
    documentId: hit.documentId,
    revision: {
      ...(revision.md5 === undefined || revision.md5 === null ? {} : { md5: revision.md5 }),
      ...(revision.version === undefined || revision.version === null ? {} : { version: revision.version }),
      parserVersion,
    },
    rootId: hit.rootId,
    kind: hit.kind,
    // Required by the payload shape on every plane (a drive hit states its own
    // space sentinel); a missing value is refused by `citation.mjs`, not invented.
    groupId: hit.groupId,
    ...(hit.dirId === undefined || hit.dirId === null ? {} : { dirId: hit.dirId }),
    providerId: context.providerId,
    accountEpoch: context.accountEpoch,
    grantId: context.grantId,
    ...addressingOf(hit),
  };

  const citationId = createCitation({ payload, secret, now, ttlMs });
  return Object.freeze({ citationId });
}
