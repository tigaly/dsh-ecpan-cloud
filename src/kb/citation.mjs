import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Citation tokens (`citationId`).
 *
 * A citation is the only durable handle a knowledge hit may take into a session
 * (DESIGN §7.2, §7.5). It is deliberately **not** a URL: a cloud download address
 * is a short-lived signed URL, so it must never reach a session, a log line, a
 * model prompt or a response header (DESIGN §10 item 2). What travels instead is a
 * local, stable, self-describing identifier that the Host re-verifies on every
 * click and only then exchanges — server-side — for a fresh signed address.
 *
 * Wire format: `base64url(JSON head) '.' base64url(HMAC-SHA256(secret, head))`
 *
 * - the head is `{ v, iat, exp, documentId, revision, rootId, kind, groupId,
 *   dirId?, providerId, accountEpoch, grantId, rootUsn?, parentId? }` with
 *   base64url and **no** `=` padding, so the token is safe in a path segment and
 *   in a link;
 * - the MAC covers the *encoded* head string exactly as it appears on the wire,
 *   so a re-encoded (but semantically identical) head does not verify;
 * - the payload is an explicit whitelist: a token can only ever carry the fields
 *   below, which is what keeps `v/iat/exp` from being overwritten through the
 *   payload spread.
 *
 * Everything here is a pure function over its arguments (plus an injected clock
 * and secret): no `ctx`, no I/O, no globals. That is what makes the rejection
 * paths testable without a Host.
 */

export const CITATION_VERSION = 1;

/** DESIGN §7.5: "TTL 默认 8h". */
export const CITATION_DEFAULT_TTL_MS = 8 * 60 * 60 * 1000;

/**
 * The floor for a citation secret. A citation is a bearer-ish capability for one
 * document, so a short secret turns "hard to guess" into "worth guessing".
 */
export const CITATION_SECRET_MIN_LENGTH = 16;

const TOKEN_SEGMENT = /^[A-Za-z0-9_-]+$/u;
const TOKEN_MAX_LENGTH = 8_192;
const FIELD_MAX_LENGTH = 512;
const IDENTIFIER_MAX_LENGTH = 128;
// C0 controls, DEL: no token may smuggle a header break or a log line break.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const KIND_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const DIGITS = /^\d{1,20}$/u;

/** The only fields a citation payload may carry. */
export const CITATION_PAYLOAD_FIELDS = Object.freeze([
  'documentId', 'revision', 'rootId', 'kind', 'groupId', 'dirId', 'providerId',
  'accountEpoch', 'grantId',
  // Provider-side addressing that a *personal-drive* read needs. `kb_read` takes
  // only a `citationId`, so these two values have nowhere else to travel: the
  // vendored `drive.info` refuses a request without `rootUsn` (the space creator's
  // USN) and `parentId` (the file's folder) — `vendor/ecpan-cloud/adapter/src/drive.js:55`.
  // They are not authorization axes (`citationMatches` does not compare them) and
  // they are optional on every payload: an IM or group-disk citation omits both.
  'rootUsn', 'parentId',
]);

/** The fields `citationMatches` compares; each is an authorization axis. */
export const CITATION_MATCH_FIELDS = Object.freeze([
  'providerId', 'accountEpoch', 'grantId', 'rootId', 'documentId',
]);

/** The rejection vocabulary of `decodeCitation`. */
export const CITATION_DECODE_ERROR_CODES = Object.freeze([
  'CITATION_MALFORMED', 'CITATION_BAD_SIGNATURE', 'CITATION_EXPIRED',
]);

export const CITATION_ERROR_CODES = Object.freeze([
  ...CITATION_DECODE_ERROR_CODES,
  'CITATION_SECRET_TOO_WEAK', 'CITATION_INVALID_PAYLOAD', 'CITATION_INVALID_TTL',
]);

const ERROR_MESSAGES = Object.freeze({
  CITATION_SECRET_TOO_WEAK: `A citation secret of at least ${CITATION_SECRET_MIN_LENGTH} characters is required.`,
  CITATION_INVALID_PAYLOAD: 'The citation payload is invalid.',
  CITATION_INVALID_TTL: 'The citation TTL must be a positive safe integer.',
  CITATION_MALFORMED: 'The citation token is malformed.',
  CITATION_BAD_SIGNATURE: 'The citation token signature does not verify.',
  CITATION_EXPIRED: 'The citation token has expired.',
});

/**
 * A citation failure with a stable, non-secret code.
 *
 * Messages are fixed per code (never interpolated from the token or the secret),
 * so nothing that reaches a log can carry a payload value or a key material.
 */
export class CitationError extends Error {
  #code;

  constructor(code, message) {
    if (!CITATION_ERROR_CODES.includes(code)) {
      throw new TypeError(`Unknown citation error code: ${String(code)}`);
    }
    super(typeof message === 'string' && message ? message : ERROR_MESSAGES[code]);
    this.name = 'CitationError';
    this.#code = code;
  }

  get code() { return this.#code; }

  toJSON() {
    return { name: 'CitationError', code: this.#code, message: ERROR_MESSAGES[this.#code] };
  }
}

function invalidPayload(message) {
  return new CitationError('CITATION_INVALID_PAYLOAD', message);
}

/** A key buffer, or `CITATION_SECRET_TOO_WEAK` — never a silent weak-key fallback. */
function secretBuffer(secret) {
  if (typeof secret !== 'string') {
    throw new CitationError('CITATION_SECRET_TOO_WEAK', 'The citation secret must be a string.');
  }
  if (secret.length < CITATION_SECRET_MIN_LENGTH) {
    throw new CitationError('CITATION_SECRET_TOO_WEAK',
      `A citation secret of at least ${CITATION_SECRET_MIN_LENGTH} characters is required.`);
  }
  return Buffer.from(secret, 'utf8');
}

/** Wrap an injected clock so a bad clock fails loudly instead of minting a bad TTL. */
function clockOf(now) {
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  return () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError('now() must return a non-negative safe integer of epoch milliseconds');
    }
    return value;
  };
}

function textField(value, field, max = FIELD_MAX_LENGTH) {
  if (typeof value !== 'string') throw invalidPayload(`${field} must be a string.`);
  if (!value) throw invalidPayload(`${field} must not be empty.`);
  if (value !== value.trim()) throw invalidPayload(`${field} must not have surrounding whitespace.`);
  if (value.length > max) throw invalidPayload(`${field} is too long.`);
  if (CONTROL_CHARACTER.test(value)) throw invalidPayload(`${field} must be a single line.`);
  return value;
}

/**
 * A cloud id: opaque, so a numeric id stays numeric (round-trip fidelity beats a
 * cosmetic cast) and everything else must be a bounded single-line string.
 */
function cloudId(value, field, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return undefined;
    throw invalidPayload(`${field} is required.`);
  }
  if (Number.isSafeInteger(value) && value >= 0) return value;
  return textField(value, field, IDENTIFIER_MAX_LENGTH);
}

/**
 * A provider parent id.
 *
 * `cloudId` cannot be reused: it rejects negative integers, and `-2` is exactly the
 * provider's personal-drive root sentinel. Both spellings reach here (`-2` as a
 * number and `"517025"` as a string), so both must round-trip unchanged — the MAC
 * covers the encoded head, so re-typing a value would rewrite the token.
 */
function parentIdValue(value) {
  if (value === undefined || value === null) return undefined;
  if (Number.isSafeInteger(value)) return value;
  return textField(value, 'parentId', IDENTIFIER_MAX_LENGTH);
}

/** Mirrors `grants.mjs` `epoch()`: a numeric string is accepted, junk is not. */
function epochValue(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && DIGITS.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw invalidPayload('accountEpoch must be a non-negative safe integer.');
}

function revisionValue(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidPayload('revision must be an object.');
  }
  const revision = {};
  for (const key of Object.keys(value)) {
    // `parserVersion` 必须进引用：DESIGN §7.2 要求 revision 级引用能表达"用哪个解析器
    // 版本抽的正文"。少了它，解析器升级后旧引用仍会被当成有效证据——文档内容没变、
    // 但抽取结果可能已经不同（例如 PDF 文本层修复）。
    if (key !== 'md5' && key !== 'version' && key !== 'parserVersion') {
      throw invalidPayload(`revision.${key} is not a citation revision field.`);
    }
  }
  if (value.md5 !== undefined && value.md5 !== null) {
    revision.md5 = textField(value.md5, 'revision.md5', IDENTIFIER_MAX_LENGTH);
  }
  if (value.parserVersion !== undefined && value.parserVersion !== null) {
    if (!Number.isSafeInteger(value.parserVersion) || value.parserVersion < 0) {
      throw invalidPayload('revision.parserVersion must be a non-negative safe integer.');
    }
    revision.parserVersion = value.parserVersion;
  }
  if (value.version !== undefined && value.version !== null) {
    revision.version = Number.isSafeInteger(value.version) && value.version >= 0
      ? value.version
      : textField(value.version, 'revision.version', IDENTIFIER_MAX_LENGTH);
  }
  if (revision.md5 === undefined && revision.version === undefined) {
    throw invalidPayload('revision must carry md5 or version.');
  }
  return Object.freeze(revision);
}

/**
 * Validate and freeze the *carried* part of a citation.
 *
 * Strict on purpose: an unknown key is rejected rather than dropped, because a
 * silently dropped field is how a "the token says X but the verifier checked Y"
 * gap becomes invisible. `v` is pinned, so a shape change must bump it.
 */
export function normalizeCitationPayload(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw invalidPayload('payload must be an object.');
  }
  for (const key of Object.keys(payload)) {
    if (!CITATION_PAYLOAD_FIELDS.includes(key)) {
      throw invalidPayload(`payload.${key} is not a citation field.`);
    }
  }
  const kind = textField(payload.kind, 'kind', 64);
  if (!KIND_PATTERN.test(kind)) throw invalidPayload('kind must be a lower-case resource kind.');
  const dirId = cloudId(payload.dirId, 'dirId', { optional: true });
  // Personal-drive addressing is optional per payload: only a drive hit needs it,
  // and a missing value must never fail the mint (the group planes never have one).
  const rootUsn = payload.rootUsn === undefined || payload.rootUsn === null
    ? undefined
    : textField(payload.rootUsn, 'rootUsn', IDENTIFIER_MAX_LENGTH);
  const parentId = parentIdValue(payload.parentId);
  return Object.freeze({
    documentId: textField(payload.documentId, 'documentId'),
    revision: revisionValue(payload.revision),
    rootId: textField(payload.rootId, 'rootId'),
    kind,
    groupId: cloudId(payload.groupId, 'groupId'),
    ...(dirId === undefined ? {} : { dirId }),
    providerId: textField(payload.providerId, 'providerId', IDENTIFIER_MAX_LENGTH),
    accountEpoch: epochValue(payload.accountEpoch),
    grantId: textField(payload.grantId, 'grantId', IDENTIFIER_MAX_LENGTH),
    ...(rootUsn === undefined ? {} : { rootUsn }),
    ...(parentId === undefined ? {} : { parentId }),
  });
}

function sign(key, head) {
  return createHmac('sha256', key).update(head, 'utf8').digest();
}

/**
 * Constant-time byte comparison.
 *
 * `===` on MACs is a timing oracle: it returns at the first differing byte, which
 * lets an attacker recover a valid tag one byte at a time. The length check below
 * is safe to do early because the expected length (32 bytes for SHA-256) is public.
 */
function constantTimeEquals(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return false;
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Canonical base64url → bytes, or `null`.
 *
 * The round-trip check rejects `=` padding and non-canonical trailing bits, so
 * there is exactly one accepted spelling of every head. That matters because the
 * MAC covers the encoded string: two spellings of one body would be two tokens.
 */
function canonicalBytes(segment) {
  if (typeof segment !== 'string' || !TOKEN_SEGMENT.test(segment)) return null;
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.byteLength === 0) return null;
  if (bytes.toString('base64url') !== segment) return null;
  return bytes;
}

/**
 * Mint a citation token.
 *
 * @param {object} options
 * @param {object} options.payload see `CITATION_PAYLOAD_FIELDS`
 * @param {string} options.secret at least {@link CITATION_SECRET_MIN_LENGTH} characters
 * @param {() => number} [options.now] injected clock (epoch ms)
 * @param {number} [options.ttlMs] lifetime; defaults to 8h
 * @returns {string} `head.signature`, both base64url without padding
 */
export function createCitation({ payload, secret, now = Date.now, ttlMs = CITATION_DEFAULT_TTL_MS } = {}) {
  const key = secretBuffer(secret);
  const clock = clockOf(now);
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
    throw new CitationError('CITATION_INVALID_TTL');
  }
  const fields = normalizeCitationPayload(payload);
  const issuedAt = clock();
  const head = Buffer.from(JSON.stringify({
    v: CITATION_VERSION,
    iat: issuedAt,
    exp: issuedAt + ttlMs,
    ...fields,
  }), 'utf8').toString('base64url');
  return `${head}.${sign(key, head).toString('base64url')}`;
}

/**
 * Verify a citation token.
 *
 * Order is load-bearing: **format → signature → expiry**. Nothing from the head is
 * used to make a decision before the HMAC verifies, so a forged body cannot steer
 * the check (e.g. by claiming a version that skips verification), and an attacker
 * with a valid-but-expired token still cannot learn anything from the payload.
 *
 * @param {object} options
 * @param {string} options.token the value from the route segment
 * @param {string} options.secret the same secret that minted it
 * @param {() => number} [options.now] injected clock (epoch ms)
 * @returns {{ok: true, payload: object}
 *   | {ok: false, code: string, reason: string}} `reason` is a short stable
 *   diagnostic for the Host; it is never a response body field.
 */
export function decodeCitation({ token, secret, now = Date.now } = {}) {
  const key = secretBuffer(secret);
  const clock = clockOf(now);

  const malformed = (reason) => ({ ok: false, code: 'CITATION_MALFORMED', reason });
  if (typeof token !== 'string') return malformed('token-not-a-string');
  if (!token || token.length > TOKEN_MAX_LENGTH) return malformed('token-length');
  const segments = token.split('.');
  if (segments.length !== 2) return malformed('token-segments');
  const [head, signature] = segments;

  const headBytes = canonicalBytes(head);
  if (!headBytes) return malformed('head-not-base64url');
  const signatureBytes = canonicalBytes(signature);
  if (!signatureBytes) return malformed('signature-not-base64url');

  let body;
  try {
    body = JSON.parse(headBytes.toString('utf8'));
  } catch {
    return malformed('head-not-json');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return malformed('head-not-an-object');
  }

  // Signature before *any* semantic reading of the body: a forged head must not be
  // able to steer which check runs next (for example by claiming a version whose
  // rules would skip one).
  if (!constantTimeEquals(sign(key, head), signatureBytes)) {
    return { ok: false, code: 'CITATION_BAD_SIGNATURE', reason: 'signature-mismatch' };
  }

  if (body.v !== CITATION_VERSION) return malformed('unsupported-version');

  const { iat, exp } = body;
  if (!Number.isSafeInteger(iat) || iat < 0
    || !Number.isSafeInteger(exp) || exp <= iat) {
    return malformed('invalid-timestamps');
  }
  if (clock() >= exp) {
    return { ok: false, code: 'CITATION_EXPIRED', reason: 'expired' };
  }

  let payload;
  try {
    const { v: _v, iat: _iat, exp: _exp, ...fields } = body;
    payload = normalizeCitationPayload(fields);
  } catch {
    // The signature already verified, so this is our own shape drift, not a forgery.
    // It is still a rejection: a caller must never act on a payload it cannot read.
    return malformed('invalid-payload');
  }

  return {
    ok: true,
    payload: Object.freeze({ v: CITATION_VERSION, iat, exp, ...payload }),
  };
}

function comparableEpoch(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && DIGITS.test(value)) return Number(value);
  return null;
}

/**
 * Compare the authorization axes of a citation with the current truth.
 *
 * Any missing field on either side is a mismatch: "we did not check it" must never
 * read as "it matched". This is the cheap, pure half of the re-verification; the
 * Grant/root/ancestor/revision half needs the cloud and lives in the verifier.
 */
export function citationMatches({ payload, expected } = {}) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) return false;
  for (const field of CITATION_MATCH_FIELDS) {
    const left = payload[field];
    const right = expected[field];
    if (left === undefined || left === null || right === undefined || right === null) return false;
    if (field === 'accountEpoch') {
      if (comparableEpoch(left) === null || comparableEpoch(left) !== comparableEpoch(right)) return false;
      continue;
    }
    if (typeof left === 'object' || typeof right === 'object') return false;
    if (typeof left !== 'string' && typeof left !== 'number') return false;
    if (String(left) !== String(right)) return false;
  }
  return true;
}
