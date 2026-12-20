import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * The local full-text index for the group-disk knowledge corpus.
 *
 * ## Why a local index exists at all
 * A cloud-disk group space has **no server-side body search**. The provider's
 * `disk:searchIndex` compares file *names* only, and in the measured run its
 * `contents` field came back empty for 16 of 16 hits. So "find the document that
 * talks about X" cannot be delegated to the cloud: if the plugin does not build an
 * index over the extracted text, that capability does not exist.
 *
 * ## Why the tokenizer cannot be trusted (the core trap)
 * Node 24.22.3 ships `node:sqlite` with FTS5 available and no flag. But FTS5's
 * default `unicode61` tokenizer has no notion of Chinese words: it treats a run of
 * CJK ideographs as **one** token. Storing `数智能力开发组管理总控表` and searching
 * `数智` returns 0 rows; only searching the entire 12-character string again
 * matches. A Chinese query is essentially never the whole string that was stored,
 * so a naive FTS5 index is silently useless — it answers 0 for everything, which
 * looks like "no document" rather than "the index cannot see".
 *
 * The fix is applied on **both** sides of the index: text is pre-cut into
 * overlapping CJK bigrams (`数智 智能 能力 力开 …`) before it is written, and a
 * query is cut by the *same* function before it reaches `MATCH`. Two characters
 * are the smallest unit that carries meaning in Chinese and the overlap makes any
 * two adjacent characters in the source a single stored token, so every 2-character
 * query is exact. {@link toSearchTokens} is that function; it is exported so the
 * cutting rule can be asserted directly, and `test/kb-index-store.test.mjs` keeps a
 * deliberately *un*-cut control table that proves the 0-hit baseline.
 *
 * ## Scope
 * Pure index layer: no `ctx`, no network, no cloud. The caller owns extraction and
 * feeds plain text in; this module owns the on-disk shape, the cutting rule and the
 * ranking. Everything is derived from the arguments plus an injected clock, so a
 * test can build a real index on disk without a Host or an account.
 *
 * ## Isolation is a filename, not a filter
 * Every index lives in its own SQLite file named after `sha256(spaceKey)`. One
 * database can therefore never answer for another space: there is no `WHERE
 * spaceKey = ?` that a forgotten clause could drop. `spaceKey` is
 * `providerId:cloudSubject:accountEpoch:rootId` and an incomplete key is a hard
 * error ({@link KB_INDEX_SPACE_KEY_INCOMPLETE}) — falling back to a default would
 * merge two accounts (or two generations of one account) into one index, and a
 * knowledge hit would then cite a document the caller cannot open.
 *
 * ## The address is part of a row, not decoration
 * A cloud-disk read needs the provider directory a file is **listed in**
 * (`resource.dirId`), and the read refuses to guess: with no declared directory it
 * falls back to the Grant's directory, so a file in a subdirectory answers
 * `RESOURCE_NOT_FOUND` (measured end to end: a body-only hit was searchable and
 * permanently unopenable). `title`/`path` cannot stand in for that — `path` is the
 * provider's breadcrumb string, not an id, and the lister's breadcrumb is absent
 * for exactly the entries this plane reports loosely. So `documents.dirId` stores
 * the walker's `parentId` and {@link openKbIndex}'s `search()` republishes it when
 * it is known. That is why {@link KB_INDEX_VERSION} moved: see its note.
 */

/**
 * On-disk schema revision, stored in SQLite's own `PRAGMA user_version`.
 *
 * 2 — `documents.dirId`. A version 1 file is **refused**, not upgraded in place:
 * the stored address is part of what a row means, so a v1 row would keep answering
 * searches with a document its reader cannot locate. Admission by `PRAGMA
 * user_version` is what forces the rebuild, and a rebuild is the correct repair
 * (the chunks do not change; only the missing address does).
 */
export const KB_INDEX_VERSION = 2;

/**
 * Revision of the text-preparation rules (chunking + {@link toSearchTokens}).
 * A document indexed under another parser revision is re-cut, because its stored
 * tokens no longer mean what this module means by a token. Bumped independently of
 * {@link KB_INDEX_VERSION}: the file layout can stay while the cutting rule changes.
 */
export const KB_PARSER_VERSION = 1;

/** Chunk window: 512 characters with a 50-character overlap. */
export const KB_CHUNK = Object.freeze({ size: 512, overlap: 50 });

/** Subdirectory of `dataDir` that holds one SQLite file per space. */
export const KB_INDEX_DIR = 'kb-index';

/** Filename extension of one space's index. */
export const KB_INDEX_FILE_EXT = '.sqlite';

/** How many hex characters of `sha256(spaceKey)` name the file (64 bits). */
export const KB_INDEX_KEY_PREFIX = 16;

/**
 * The most matching chunks the SQL layer ranks for one query.
 *
 * `bm25()` may not be evaluated inside an aggregate (SQLite refuses it with
 * "unable to use function bm25 in the requested context"), so the ranking is done
 * in an inner `LIMIT`-ed subquery and the per-document reduction happens outside.
 * That inner `LIMIT` is therefore both a correctness requirement (it stops the
 * planner from flattening the subquery, which is what makes bm25 legal there) and
 * the work bound of one query.
 */
const SEARCH_SCAN_MIN = 256;
const SEARCH_SCAN_MAX = 8_192;
const SEARCH_SCAN_FACTOR = 32;

/** Search result ceiling: a caller cannot ask for an unbounded result set. */
const SEARCH_LIMIT_MAX = 200;

const IDENTIFIER_MAX_LENGTH = 512;
const SPACE_KEY_MAX_LENGTH = 1_024;
const TITLE_MAX_LENGTH = 512;
const PATH_MAX_LENGTH = 4_096;
const DIR_ID_MAX_LENGTH = 200;
const QUERY_MAX_LENGTH = 1_024;
const REVISION_TEXT_MAX_LENGTH = 512;

/** C0/C1 controls, DEL, line/paragraph separators, BOM and the zero-width set. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/gu;

/**
 * The same class without `g`.
 *
 * `RegExp.prototype.test` on a `g` regex is stateful (`lastIndex` advances), so a
 * `.test()` that throws before resetting would make the *next* check on an
 * unrelated string skip its first characters. Every "does this contain a control
 * character" question uses this non-global copy; the `g` copy is only ever used
 * with `String.prototype.replace`.
 */
const CONTROL_CHARACTER_TEST = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/u;

/** Everything that separates tokens in the source text. */
const SEPARATOR_RUN = /[\u0000-\u001f\u007f-\u009f\u00a0\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]+/gu;

/**
 * Code points that are written without spaces between words and therefore must be
 * cut into bigrams: CJK ideographs (BMP + Ext A + compatibility), kana, Hangul
 * syllables, the two ideographic iteration marks, and the astral CJK planes.
 */
const CJK_CHARACTER = /[\u3005\u3006\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]|[\u{20000}-\u{3ffff}]/u;

/**
 * Punctuation that stays *inside* a Latin token when it sits between two word
 * characters, so `v1.2`, `node-sqlite`, `c#` and `a_b` survive as one token.
 * Note that this is harmless for matching even though FTS5 will re-split them:
 * the index body and the query both go through the same tokenizer, so `v1.2`
 * becomes the adjacent pair `v1 2` on both sides.
 */
const INTRA_WORD_JOINERS = new Set(['.', '_', '-', '+', '#', '@', '&', "'", '\u2019']);

/** A word character in any script (`\p{L}`/`\p{N}`), tested per code point. */
const WORD_CHARACTER = /^[\p{L}\p{N}]$/u;

const DIGITS = /^\d{1,20}$/u;

/** The error vocabulary of this module. */
export const KB_INDEX_ERROR_CODES = Object.freeze([
  'KB_INDEX_SPACE_KEY_INCOMPLETE',
  'KB_INDEX_DATA_DIR_INVALID',
  'KB_INDEX_SCHEMA_VERSION',
  'KB_INDEX_CLOSED',
  'KB_INDEX_DOCUMENT_INVALID',
  'KB_INDEX_REVISION_INVALID',
  'KB_INDEX_TEXT_INVALID',
  'KB_INDEX_QUERY_INVALID',
  'KB_INDEX_CLOCK_INVALID',
]);

const ERROR_MESSAGES = Object.freeze({
  KB_INDEX_SPACE_KEY_INCOMPLETE:
    'A knowledge index space key must carry providerId, cloudSubject, accountEpoch and rootId.',
  KB_INDEX_DATA_DIR_INVALID: 'A knowledge index needs a data directory.',
  KB_INDEX_SCHEMA_VERSION: 'The knowledge index file was written under another schema revision.',
  KB_INDEX_CLOSED: 'The knowledge index is closed.',
  KB_INDEX_DOCUMENT_INVALID: 'The knowledge document is invalid.',
  KB_INDEX_REVISION_INVALID: 'The knowledge document revision is invalid.',
  KB_INDEX_TEXT_INVALID: 'The knowledge document text must be a string.',
  KB_INDEX_QUERY_INVALID: 'The knowledge query must be a string.',
  KB_INDEX_CLOCK_INVALID: 'now() must return a non-negative safe integer of epoch milliseconds.',
});

/**
 * A knowledge-index failure with a stable, non-secret code.
 *
 * Messages are fixed per code (never interpolated from document text or a path),
 * so nothing that reaches a log can carry corpus content.
 */
export class KbIndexError extends Error {
  #code;

  constructor(code, message) {
    if (!KB_INDEX_ERROR_CODES.includes(code)) {
      throw new TypeError(`Unknown knowledge index error code: ${String(code)}`);
    }
    super(typeof message === 'string' && message ? message : ERROR_MESSAGES[code]);
    this.name = 'KbIndexError';
    this.#code = code;
  }

  get code() { return this.#code; }

  toJSON() {
    return { name: 'KbIndexError', code: this.#code, message: ERROR_MESSAGES[this.#code] };
  }
}

function spaceKeyError(message) {
  return new KbIndexError('KB_INDEX_SPACE_KEY_INCOMPLETE', message);
}

function invalidDocument(message) {
  return new KbIndexError('KB_INDEX_DOCUMENT_INVALID', message);
}

function invalidRevision(message) {
  return new KbIndexError('KB_INDEX_REVISION_INVALID', message);
}

/**
 * Pre-cut text into the tokens this index stores and searches.
 *
 * Cutting rules, in order:
 *
 * 1. **NFKC-normalize, then lower-case.** Full-width `ＡＢＣ１２` becomes `abc12`,
 *    so a query typed with a Chinese IME matches the same text written with a
 *    Latin one. Lower-casing is redundant with `unicode61` (which folds ASCII
 *    case itself) but keeps the *stored token strings* stable, which is what the
 *    assertions in the test read.
 * 2. **Control characters and zero-width characters become separators** — they
 *    carry no searchable meaning and would otherwise glue two runs together.
 * 3. **A CJK run of n ≥ 2 characters becomes its n-1 overlapping bigrams**; a run
 *    of exactly 1 character is kept as itself (a lone `第` is still a token).
 *    Bigrams only — no unigram expansion and no whole-run token: `数智能力` →
 *    `数智 智能 能力`. The overlap is what makes the *query* side exact, because
 *    every 2-character query is itself one stored token.
 * 4. **A run of letters/digits of any other script stays one token**, with
 *    `. _ - + # @ & '` kept inside it when they sit between two word characters:
 *    `v1.2` stays `v1.2`, `node-sqlite` stays `node-sqlite`, `D:\盘\a.docx`
 *    splits at the separators into `d` `盘` `a.docx`.
 * 5. **Everything else separates tokens**: whitespace, punctuation, `:`/`/`/`\`,
 *    emoji, and any joiner that is not flanked by word characters on both sides
 *    (`v1.` → `v1`).
 *
 * A single Chinese character is therefore *not* findable on its own (the token
 * table holds only bigrams); that is the deliberate cost of an index that is small
 * enough to build locally, and it is why {@link openKbIndex} documents 2-character
 * queries as the supported unit.
 *
 * @param {string} text
 * @returns {string} space-separated tokens, `''` when nothing is left
 */
export function toSearchTokens(text) {
  return toSearchTokenList(text).join(' ');
}

/**
 * {@link toSearchTokens} without the final `join`, for callers (and tests) that
 * want the tokens themselves.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function toSearchTokenList(text) {
  if (typeof text !== 'string') throw new TypeError('toSearchTokens requires a string');

  const codePoints = Array.from(
    text.normalize('NFKC').toLowerCase().replace(CONTROL_CHARACTER, ' '),
  );
  const tokens = [];

  // One run of same-class characters at a time; a run is flushed as soon as the
  // class changes, so `第3版` flushes `第` | `3` | `版` instead of merging them.
  let word = '';
  let cjk = [];

  const flushWord = () => {
    if (!word) return;
    tokens.push(word);
    word = '';
  };

  const flushCjk = () => {
    if (cjk.length === 0) return;
    if (cjk.length === 1) {
      tokens.push(cjk[0]);
    } else {
      for (let index = 0; index + 1 < cjk.length; index += 1) {
        tokens.push(cjk[index] + cjk[index + 1]);
      }
    }
    cjk = [];
  };

  for (let index = 0; index < codePoints.length; index += 1) {
    const character = codePoints[index];
    if (CJK_CHARACTER.test(character)) {
      flushWord();
      cjk.push(character);
      continue;
    }
    if (WORD_CHARACTER.test(character)) {
      flushCjk();
      word += character;
      continue;
    }
    // A joiner is part of the current Latin token only when it is *inside* one:
    // there must be a word character on both sides.
    if (INTRA_WORD_JOINERS.has(character) && word) {
      const next = codePoints[index + 1];
      if (next !== undefined && WORD_CHARACTER.test(next)) {
        word += character;
        continue;
      }
    }
    flushWord();
    flushCjk();
  }
  flushWord();
  flushCjk();

  return tokens;
}

/**
 * Flatten document text into the single-line form that is chunked.
 *
 * Extraction hands back arbitrary layout: CRLF, tabs, page breaks, runs of spaces
 * and stray zero-width characters. They are not content, and any of them could
 * otherwise split a bigram across a chunk boundary for no reason.
 *
 * @param {string} text
 * @returns {string}
 */
export function flattenDocumentText(text) {
  if (typeof text !== 'string') {
    throw new KbIndexError('KB_INDEX_TEXT_INVALID');
  }
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(SEPARATOR_RUN, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Cut flattened text into overlapping character windows.
 *
 * A window is measured in characters, not tokens: the overlap then covers the
 * *source*, so a bigram that straddles one window's edge is still a contiguous
 * bigram inside the next one.
 *
 * @param {string} text a value already passed through {@link flattenDocumentText}
 * @returns {string[]} raw (not yet cut into tokens) chunks
 */
export function chunkDocumentText(text) {
  const { size, overlap } = KB_CHUNK;
  const step = Math.max(1, size - overlap);
  const chunks = [];
  for (let start = 0; start < text.length; start += step) {
    chunks.push(text.slice(start, start + size));
    if (start + size >= text.length) break;
  }
  return chunks;
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function singleLine(value, field, max) {
  if (typeof value !== 'string') throw spaceKeyError(`${field} must be a string.`);
  if (!value) throw spaceKeyError(`${field} must not be empty.`);
  if (value.length > max) throw spaceKeyError(`${field} is too long.`);
  if (value !== value.trim()) throw spaceKeyError(`${field} must not have surrounding whitespace.`);
  if (CONTROL_CHARACTER_TEST.test(value)) throw spaceKeyError(`${field} must be a single line.`);
  if (value.includes(':')) throw spaceKeyError(`${field} must not contain ':' (it is the key separator).`);
  return value;
}

function epochTextOf(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && DIGITS.test(value)) return value;
  throw spaceKeyError('accountEpoch must be a non-negative safe integer.');
}

/**
 * Build the canonical space key from its four parts.
 *
 * The key is `providerId:cloudSubject:accountEpoch:rootId` and it is the *only*
 * thing that decides which index file a space reads. It is built here rather than
 * by callers string-concatenating four values, so no part may contain the
 * separator: the key is injective by construction, and two different spaces can
 * never hash to the same file by accident.
 *
 * @param {object} parts
 * @param {string} parts.providerId the transport provider that owns the space
 * @param {string} parts.cloudSubject the signed-in cloud account subject
 * @param {number|string} parts.accountEpoch the account generation (see `account-epoch.mjs`)
 * @param {string} parts.rootId the disk root / group space being indexed
 * @returns {string}
 */
export function spaceKeyOf({ providerId, cloudSubject, accountEpoch, rootId } = {}) {
  if (providerId === undefined || cloudSubject === undefined
    || accountEpoch === undefined || rootId === undefined) {
    throw spaceKeyError('spaceKeyOf requires providerId, cloudSubject, accountEpoch and rootId.');
  }
  return [
    singleLine(providerId, 'providerId', 128),
    singleLine(cloudSubject, 'cloudSubject', 256),
    epochTextOf(accountEpoch),
    singleLine(rootId, 'rootId', 256),
  ].join(':');
}

/**
 * Accept a space key as either the built string or its four parts, and return the
 * canonical string. Anything incomplete is `KB_INDEX_SPACE_KEY_INCOMPLETE`: there
 * is deliberately no default, because a default would silently let two accounts
 * share one index.
 */
function normalizeSpaceKey(spaceKey) {
  if (spaceKey === undefined || spaceKey === null) {
    throw spaceKeyError('A knowledge index requires a space key.');
  }
  if (typeof spaceKey === 'object' && !Array.isArray(spaceKey)) {
    return spaceKeyOf(spaceKey);
  }
  if (typeof spaceKey !== 'string') {
    throw spaceKeyError('A space key must be a string or its four parts.');
  }
  if (!spaceKey) throw spaceKeyError('A space key must not be empty.');
  if (spaceKey.length > SPACE_KEY_MAX_LENGTH) throw spaceKeyError('A space key is too long.');
  // Split first, then validate each part: an empty part is the failure a naive
  // `spaceKey.split(':').length !== 4` would miss (`p::1:r` has four parts).
  const parts = spaceKey.split(':');
  if (parts.length !== 4) {
    throw spaceKeyError('A space key must have exactly providerId:cloudSubject:accountEpoch:rootId.');
  }
  const [providerId, cloudSubject, accountEpoch, rootId] = parts;
  return spaceKeyOf({ providerId, cloudSubject, accountEpoch, rootId });
}

function dataDirOf(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir || dataDir !== dataDir.trim()) {
    throw new KbIndexError('KB_INDEX_DATA_DIR_INVALID');
  }
  return dataDir;
}

function clockOf(now) {
  if (typeof now !== 'function') {
    throw new TypeError('now must be a function');
  }
  return () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new KbIndexError('KB_INDEX_CLOCK_INVALID');
    }
    return value;
  };
}

function documentIdOf(documentId) {
  if (Number.isSafeInteger(documentId) && documentId >= 0) return String(documentId);
  if (typeof documentId !== 'string') {
    throw invalidDocument('documentId must be a string or a non-negative safe integer.');
  }
  if (!documentId) throw invalidDocument('documentId must not be empty.');
  if (documentId.length > IDENTIFIER_MAX_LENGTH) throw invalidDocument('documentId is too long.');
  if (CONTROL_CHARACTER_TEST.test(documentId)) throw invalidDocument('documentId must be a single line.');
  return documentId;
}

function labelOf(value, field, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalidDocument(`${field} must be a string.`);
  if (value.length > max) throw invalidDocument(`${field} is too long.`);
  return value.replace(CONTROL_CHARACTER, ' ');
}

/**
 * Canonicalize the provider directory a document was *listed in*.
 *
 * `''` means "this caller did not state it", never "the space root". That
 * distinction is the whole point of the column: a real directory id is what a
 * cloud-disk read needs, and substituting the root here is precisely the defect
 * this field exists to close. An omitted value therefore keeps whatever is stored
 * (see `upsertDocument`), while a stated one always overwrites — the escalation
 * from "unknown" to "known" has to be able to happen on a row whose body never
 * changed, because a document does not get re-extracted just because it moved.
 *
 * Trimmed because the id arrives from a provider page and a padded id names a
 * directory that does not exist; bounded at 200 because every id this plane
 * returns is numeric or a short opaque token, so a longer value is a caller bug
 * that would otherwise sit in the index as an unusable address.
 */
function dirIdOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalidDocument('dirId must be a string.');
  const text = value.trim();
  if (text.length > DIR_ID_MAX_LENGTH) throw invalidDocument('dirId is too long.');
  return text;
}

function parserVersionOf(value) {
  if (value === undefined || value === null) return KB_PARSER_VERSION;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidDocument('parserVersion must be a non-negative safe integer.');
  }
  return value;
}

/**
 * Canonicalize a document revision into the exact text that is stored and compared.
 *
 * Two shapes are accepted, matching `kb/citation.mjs` and the disk lister:
 * a plain provider version string, or `{ md5?, version? }` with at least one of the
 * two (a `fileMd5` that changed means the bytes changed; a `version` that changed
 * means the provider says so). Comparison is exact equality of the canonical JSON,
 * so `version: 3` and `version: '3'` are *different* revisions — an index that
 * re-reads one document too many is the safe direction, a stale hit is not.
 *
 * @param {string|{md5?: string, version?: number|string}} revision
 * @returns {string} JSON text (`"…"` for a version string, `{…}` for the parts)
 */
function canonicalRevision(revision) {
  if (revision === undefined || revision === null) {
    throw invalidRevision('A document revision is required.');
  }
  if (typeof revision === 'string') {
    const text = revision.trim();
    if (!text) throw invalidRevision('A revision string must not be empty.');
    if (text.length > REVISION_TEXT_MAX_LENGTH) throw invalidRevision('A revision string is too long.');
    if (CONTROL_CHARACTER_TEST.test(text)) throw invalidRevision('A revision string must be a single line.');
    return JSON.stringify(text);
  }
  if (typeof revision !== 'object' || Array.isArray(revision)) {
    throw invalidRevision('A revision must be a string or an object carrying md5 or version.');
  }
  const normalized = {};
  for (const key of Object.keys(revision)) {
    // `parserVersion` 必须被接受：`kb/citation.mjs` 的 revision 现在带它（DESIGN §7.2），
    // 接入方会**原样**把 citation 的 revision 传进来。若这里拒绝，正常路径会直接
    // KB_INDEX_REVISION_INVALID——两个模块各自绿、拼起来就断。
    // 它不参与 revision 规范化文本（规范化只看 md5/version，决定"要不要重切"），
    // 而是作为独立列存进 documents.parserVersion（见 parserVersionOf）。
    if (key !== 'md5' && key !== 'version' && key !== 'parserVersion') {
      throw invalidRevision(`revision.${key} is not a knowledge revision field.`);
    }
  }
  if (revision.md5 !== undefined && revision.md5 !== null) {
    if (typeof revision.md5 !== 'string' || !revision.md5) {
      throw invalidRevision('revision.md5 must be a non-empty string.');
    }
    if (revision.md5.length > REVISION_TEXT_MAX_LENGTH) throw invalidRevision('revision.md5 is too long.');
    if (CONTROL_CHARACTER_TEST.test(revision.md5)) throw invalidRevision('revision.md5 must be a single line.');
    normalized.md5 = revision.md5;
  }
  if (revision.version !== undefined && revision.version !== null) {
    if (Number.isSafeInteger(revision.version) && revision.version >= 0) {
      normalized.version = revision.version;
    } else if (typeof revision.version === 'string' && revision.version) {
      if (revision.version.length > REVISION_TEXT_MAX_LENGTH) throw invalidRevision('revision.version is too long.');
      if (CONTROL_CHARACTER_TEST.test(revision.version)) throw invalidRevision('revision.version must be a single line.');
      normalized.version = revision.version;
    } else {
      throw invalidRevision('revision.version must be a non-negative safe integer or a non-empty string.');
    }
  }
  if (normalized.md5 === undefined && normalized.version === undefined) {
    throw invalidRevision('A revision object must carry md5 or version.');
  }
  // Fixed key order (`md5` before `version`) makes the stored text deterministic.
  return JSON.stringify(normalized);
}

/** A stored revision, back in the shape the caller handed in. */
function revisionFromStored(stored) {
  let parsed;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return stored;
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return Object.freeze({ ...parsed });
  }
  return parsed;
}

function limitOf(limit) {
  if (limit === undefined || limit === null) return 20;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new KbIndexError('KB_INDEX_QUERY_INVALID', 'limit must be a positive safe integer.');
  }
  return Math.min(limit, SEARCH_LIMIT_MAX);
}

/**
 * Build a `MATCH` expression out of pre-cut tokens.
 *
 * Every token is wrapped in double quotes, which is what turns each one into a
 * literal phrase instead of FTS5 syntax: a token can never be read as `AND`, `OR`,
 * `NOT`, `NEAR`, a column filter (`body:`) or a prefix wildcard, so a hostile
 * query string cannot reshape the query. Quoting is also what makes a token that
 * the FTS tokenizer splits (`v1.2` → `v1 2`) match as an adjacent pair.
 */
function matchExpression(tokens, operator) {
  return tokens
    .map((token) => `"${token.replace(/"/gu, '""')}"`)
    .join(` ${operator} `);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS documents (
  documentId TEXT PRIMARY KEY NOT NULL,
  revision TEXT NOT NULL,
  title TEXT NOT NULL,
  path TEXT NOT NULL,
  dirId TEXT NOT NULL DEFAULT '',
  parserVersion INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
-- The readable text of one document, kept apart from 'chunks': a chunk body is
-- space-separated search tokens (CJK bigrams), which is what FTS5 matches but not
-- what a reader can read. Serving the token soup as the document body is why
-- kb_read on an indexed .xlsx came back as "数智 智化 化能 能力".
CREATE TABLE IF NOT EXISTS bodies (
  documentId TEXT PRIMARY KEY NOT NULL,
  text TEXT NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  documentId TEXT NOT NULL,
  seq INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (documentId, seq)
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  body,
  content='chunks',
  content_rowid='rowid',
  tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
END;
CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  INSERT INTO chunks_fts(rowid, body) VALUES (new.rowid, new.body);
END;
`;

/**
 * Why external content + triggers instead of a contentless FTS table.
 *
 * - `content='chunks'` keeps **one** copy of the text. A contentless table would
 *   store none, but then the `'delete'` command has to be handed the *exact* old
 *   tokens by the caller, and every delete becomes a correctness problem this
 *   module would have to solve by re-reading the row anyway. External content
 *   reads the old row through the trigger, so delete/update are correct by
 *   construction even when something else touches `chunks`.
 * - Triggers make the FTS table follow `chunks` under *any* writer, including a
 *   plain `DELETE FROM chunks` issued by a future maintenance path. Measured while
 *   building this module: after the trigger-driven delete the term count drops to
 *   0, and case 3 of the test suite relies on it (a document whose text shrank must
 *   stop being findable).
 * - `bm25()` may not be evaluated inside an aggregate, nor when the FTS table is
 *   joined away: SQLite answers "unable to use function bm25 in the requested
 *   context". That is why {@link SEARCH_SQL} ranks inside a subquery whose own
 *   `LIMIT` stops the planner from flattening it, and only reduces per document on
 *   the outside. Materializing the subquery (`AS MATERIALIZED`) is not enough, and
 *   it is not valid syntax in this position.
 * - The one structural requirement is the rowid link: `chunks` has a composite
 *   `PRIMARY KEY (documentId, seq)`, which is *not* a rowid alias, so the table
 *   keeps its own hidden rowid and `chunks_fts.rowid` points at it. A `MATCH`
 *   query therefore has to join back (`JOIN chunks ON chunks.rowid =
 *   chunks_fts.rowid`) to read any column.
 */
const SEARCH_SQL = `
  SELECT
    chunks.documentId AS documentId,
    documents.revision AS revision,
    documents.title AS title,
    documents.path AS path,
    documents.dirId AS dirId,
    MIN(ranked.rank) AS rank
  FROM (
    SELECT rowid AS rid, bm25(chunks_fts) AS rank
    FROM chunks_fts
    WHERE chunks_fts MATCH ?
    ORDER BY rank ASC
    LIMIT ?
  ) AS ranked
  JOIN chunks ON chunks.rowid = ranked.rid
  JOIN documents ON documents.documentId = chunks.documentId
  GROUP BY chunks.documentId
  ORDER BY rank ASC
  LIMIT ?
`;

/**
 * Open (or create) the index of exactly one space.
 *
 * @param {object} options
 * @param {string} options.dataDir the plugin data directory; the index lives in
 *   `<dataDir>/kb-index/<sha256(spaceKey)│16>.sqlite`
 * @param {string|object} options.spaceKey `providerId:cloudSubject:accountEpoch:rootId`
 *   (the four parts are accepted too). Required: see {@link spaceKeyOf}.
 * @param {() => number} [options.now] injected clock (epoch ms)
 * @returns {{
 *   filePath: string,
 *   spaceKey: string,
 *   upsertDocument: (input: object) => {documentId: string, changed: boolean, indexed: boolean, chunks: number},
 *   search: (input: object) => {documentId: string, revision: any, title: string, path: string, dirId?: string, score: number}[],
 *   hasDocument: (input: object) => boolean,
 *   hasBody: (documentId: string|number) => boolean,
 *   documentsAtPath: (path: string) => object[],
 *   progress: () => {documents: number, chunks: number, updatedAt: number|null},
 *   close: () => void,
 * }}
 */
export function openKbIndex({ dataDir, spaceKey, now = Date.now } = {}) {
  const directory = dataDirOf(dataDir);
  const key = normalizeSpaceKey(spaceKey);
  const clock = clockOf(now);

  const indexDir = join(directory, KB_INDEX_DIR);
  mkdirSync(indexDir, { recursive: true });
  const filePath = join(indexDir, `${sha256Hex(key).slice(0, KB_INDEX_KEY_PREFIX)}${KB_INDEX_FILE_EXT}`);

  const db = new DatabaseSync(filePath);
  let closed = false;

  const closeHandle = () => {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {
      // A handle that is already gone (a double close, a failed init) needs no
      // second failure: the caller only cares that it is not usable.
    }
  };

  try {
    const version = db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
    if (version !== 0 && version !== KB_INDEX_VERSION) {
      throw new KbIndexError('KB_INDEX_SCHEMA_VERSION');
    }
    db.exec(SCHEMA_SQL);
    if (version !== KB_INDEX_VERSION) {
      // A fresh file (0) is claimed by this revision; anything else already matched.
      db.exec(`PRAGMA user_version = ${KB_INDEX_VERSION}`);
    }
  } catch (error) {
    closeHandle();
    throw error;
  }

  const DOCUMENT_COLUMNS = 'documentId, revision, title, path, dirId, parserVersion, updatedAt';

  const statements = {
    getDocument: db.prepare(
      `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE documentId = ?`,
    ),
    // 按 path 反查：path 是命中的显示路径（provider 的面包屑），也是 `kb_index paths`
    // 唯一能从"命中里看到的值"反解出地址的字段。它不唯一（两份同名同路径的历史行可能
    // 共存），所以这里返回**列表**，让调用方按目录分组而不是赌一行。
    getDocumentsByPath: db.prepare(
      `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE path = ? ORDER BY updatedAt DESC`,
    ),
    touchDocument: db.prepare(
      'UPDATE documents SET title = ?, path = ?, dirId = ?, updatedAt = ? WHERE documentId = ?',
    ),
    upsertDocument: db.prepare(`
      INSERT INTO documents (documentId, revision, title, path, dirId, parserVersion, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(documentId) DO UPDATE SET
        revision = excluded.revision,
        title = excluded.title,
        path = excluded.path,
        dirId = excluded.dirId,
        parserVersion = excluded.parserVersion,
        updatedAt = excluded.updatedAt
    `),
    countChunks: db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE documentId = ?'),
    // The body of one document, in the order the parser emitted it. `seq` is the
    // ordering the ingest assigned, so a join here reproduces the extracted text.
    chunksOf: db.prepare('SELECT body FROM chunks WHERE documentId = ? ORDER BY seq ASC'),
    getBody: db.prepare('SELECT text, updatedAt FROM bodies WHERE documentId = ?'),
    // 只问"这行在不在"，不取正文：回填探针要为每一篇已索引文档问一次，把 20 万字的
    // 正文搬进内存只为判一个布尔值是纯浪费（`SELECT 1 … LIMIT 1` 走主键索引即返回）。
    hasBody: db.prepare('SELECT 1 AS present FROM bodies WHERE documentId = ? LIMIT 1'),
    deleteBody: db.prepare('DELETE FROM bodies WHERE documentId = ?'),
    upsertBody: db.prepare(`
      INSERT INTO bodies (documentId, text, updatedAt) VALUES (?, ?, ?)
      ON CONFLICT(documentId) DO UPDATE SET text = excluded.text, updatedAt = excluded.updatedAt
    `),
    deleteChunks: db.prepare('DELETE FROM chunks WHERE documentId = ?'),
    insertChunk: db.prepare('INSERT INTO chunks (documentId, seq, body) VALUES (?, ?, ?)'),
    search: db.prepare(SEARCH_SQL),
    countDocuments: db.prepare('SELECT COUNT(*) AS n FROM documents'),
    countAllChunks: db.prepare('SELECT COUNT(*) AS n FROM chunks'),
    lastUpdatedAt: db.prepare('SELECT MAX(updatedAt) AS at FROM documents'),
    begin: db.prepare('BEGIN IMMEDIATE'),
    commit: db.prepare('COMMIT'),
    rollback: db.prepare('ROLLBACK'),
  };

  const assertOpen = () => {
    if (closed) throw new KbIndexError('KB_INDEX_CLOSED');
  };

  const runRanking = (expression, limit) => {
    const scanCap = Math.min(
      Math.max(limit * SEARCH_SCAN_FACTOR, SEARCH_SCAN_MIN),
      SEARCH_SCAN_MAX,
    );
    return statements.search.all(expression, scanCap, limit);
  };

  /**
   * Insert or refresh one document.
   *
   * Idempotency is the resume path of a scan that was interrupted: a caller that
   * already fetched the bytes can ask {@link hasDocument} first, and a caller that
   * did not gets the cheap path here — the same `(documentId, revision,
   * parserVersion)` only refreshes the title/path/`updatedAt` columns and rewrites
   * **no** chunks, so re-running a whole scan costs no index growth.
   *
   * A changed revision (or a changed parser revision, which means the cutting rule
   * moved) deletes the old chunks first — inside one transaction, so the FTS
   * triggers keep the index consistent and a failure leaves the previous revision
   * searchable rather than a half-rewritten document.
   *
   * @param {object} input
   * @param {string|number} input.documentId cloud document id (numeric ids are kept as text)
   * @param {string|{md5?: string, version?: number|string}} input.revision
   * @param {string} [input.title] display title (not searched: the corpus is searched by body)
   * @param {string} [input.path] display path inside the space (not searched)
   * @param {string} [input.dirId] the provider directory the file is listed in;
   *   omit it to keep whatever was stored, state it to move the row's address
   * @param {string} input.text the extracted plain text
   * @param {number} [input.parserVersion] defaults to {@link KB_PARSER_VERSION}
   * @param {boolean} [input.rewrite] force the full write even when
   *   `(revision, parserVersion)` is unchanged — see the note below
   * @returns {{documentId: string, changed: boolean, indexed: boolean, chunks: number}}
   */
  function upsertDocument({ documentId, revision, title, path, dirId, text, parserVersion, rewrite } = {}) {
    assertOpen();
    const id = documentIdOf(documentId);
    const canonical = canonicalRevision(revision);
    const version = parserVersionOf(parserVersion);
    const label = labelOf(title, 'title', TITLE_MAX_LENGTH);
    const location = labelOf(path, 'path', PATH_MAX_LENGTH);
    const directory = dirIdOf(dirId);
    let textValue = '';
    if (typeof text === 'string') {
      textValue = text;
    } else if (text !== undefined && text !== null) {
      throw new KbIndexError('KB_INDEX_TEXT_INVALID');
    }
    const stamp = clock();

    const existing = statements.getDocument.get(id);

    // The no-op fast path is checked *before* the text is cut, so a full re-scan
    // of an unchanged corpus does no string work at all.
    //
    // `rewrite: true` is the one exception, and it exists because the fast path is
    // otherwise unfalsifiable: an index built before the `bodies` table existed holds
    // rows whose `(revision, parserVersion)` is already current, so a forced re-read
    // (`kb_index` `mode:'full'`) would re-download the document and then throw the
    // fresh text away — the body would stay token soup forever. A caller that says
    // "rewrite" is saying the *stored* copy is what is wrong, so nothing about the
    // provider revision can be trusted to skip the write.
    if (rewrite !== true && existing && existing.revision === canonical && existing.parserVersion === version) {
      // The address is refreshed here even though nothing else changed, and that is
      // deliberate: a document whose *content* did not move but whose directory did
      // (a file moved between folders, or the same bytes listed under another
      // `parentId`) must not keep pointing at the old directory. `unchanged` is a
      // statement about the bytes, not about where they live — leaving the old
      // `dirId` here would reproduce the unopenable-hit defect on the one path that
      // is easiest to hit, the daily re-scan of an unchanged corpus.
      statements.touchDocument.run(
        label || existing.title,
        location || existing.path,
        directory || existing.dirId || '',
        stamp,
        id,
      );
      return Object.freeze({
        documentId: id,
        changed: false,
        indexed: false,
        chunks: statements.countChunks.get(id).n,
      });
    }

    const bodies = chunkDocumentText(flattenDocumentText(textValue))
      .map(toSearchTokens)
      .filter((body) => body.length > 0);

    statements.begin.run();
    try {
      // Unconditional: a document row that vanished while its chunks survived
      // would otherwise keep answering searches with text no one can cite.
      statements.deleteChunks.run(id);
      // Replaced with the chunk rows: a body that outlived its text would answer a
      // read with content the search no longer reflects.
      statements.deleteBody.run(id);
      // An omitted label keeps the previous one, on this path exactly as on the
      // no-op path: a re-index that forgets the title must not blank the display
      // name of a document the panel is still listing.
      statements.upsertDocument.run(
        id,
        canonical,
        label || existing?.title || '',
        location || existing?.path || '',
        // Same rule as the labels: an omitted address keeps the previous one, so a
        // re-index that cannot learn the directory cannot blank the one already
        // known. A stated address always wins, including over a stored one.
        directory || existing?.dirId || '',
        version,
        stamp,
      );
      statements.upsertBody.run(id, chunkDocumentText(flattenDocumentText(textValue)).join('\n\n'), stamp);
      for (let seq = 0; seq < bodies.length; seq += 1) {
        statements.insertChunk.run(id, seq, bodies[seq]);
      }
      statements.commit.run();
    } catch (error) {
      try {
        statements.rollback.run();
      } catch {
        // A rollback that itself fails leaves the transaction to SQLite's own
        // recovery; the caller still gets the original failure.
      }
      throw error;
    }

    return Object.freeze({
      documentId: id,
      changed: true,
      indexed: true,
      chunks: bodies.length,
    });
  }

  /**
   * Rank documents by body relevance.
   *
   * The query is cut with {@link toSearchTokens}, so a Chinese query is searched as
   * its bigrams exactly the way the body was stored.
   *
   * `mode` decides how those tokens combine, and there is deliberately **no hidden
   * two-phase fallback**: a search whose answer quietly widens is a search whose
   * answer cannot be trusted, and "nothing in the knowledge base" is an answer a
   * caller has to be able to get.
   *
   * - `'all'` (default) — every bigram must be present. The overlap in
   *   {@link toSearchTokens} means any phrase that *is* in a document produces all of
   *   its bigrams, so this is exact for a phrase and still tolerates a phrase whose
   *   words appear in a different order. An empty result means "not here".
   * - `'any'` — at least one bigram must be present, ranked by `bm25()`. This is the
   *   recall side, and its natural caller is a long natural-language query where
   *   requiring all of 15 bigrams would answer nothing. It is a caller's explicit
   *   choice precisely because it can return a document that shares one common word.
   *
   * `score` is `-bm25()`, so **higher is better** and the list is returned in
   * descending `score` order. FTS5 returns bm25 as a negative number with the more
   * negative meaning more relevant; negating it keeps "sort descending by score"
   * literally true, which is what a caller and a test both expect. Note that bm25
   * clamps a term's IDF to a tiny epsilon when the term is in more than half the
   * corpus, so in a very small index every score collapses towards zero: the order
   * is meaningful, the magnitude is not.
   *
   * A hit carries the document's stored address as `dirId` **only when one is
   * known**: the field is absent rather than `''` so a caller can tell "the walk
   * never reported the directory" from "the directory is the empty id", and so a
   * reader that is given the hit does not mistake a blank field for an address.
   *
   * @param {object} input
   * @param {string} input.query
   * @param {number} [input.limit] default 20, capped at 200
   * @param {'all'|'any'} [input.mode] default `'all'`
   * @returns {{documentId: string, revision: any, title: string, path: string,
   *   dirId?: string, score: number}[]}
   */
  function search({ query, limit, mode = 'all' } = {}) {
    assertOpen();
    if (typeof query !== 'string') {
      throw new KbIndexError('KB_INDEX_QUERY_INVALID');
    }
    if (mode !== 'all' && mode !== 'any') {
      throw new KbIndexError('KB_INDEX_QUERY_INVALID', "mode must be 'all' or 'any'.");
    }
    const max = limitOf(limit);
    if (query.length > QUERY_MAX_LENGTH) {
      throw new KbIndexError('KB_INDEX_QUERY_INVALID', 'The knowledge query is too long.');
    }
    // Repeating a token buys nothing in an AND/OR query and only makes the
    // expression longer, so the query side is de-duplicated (the stored side is
    // not: term frequency is what bm25 ranks by).
    const tokens = [...new Set(toSearchTokenList(query))];
    if (tokens.length === 0) return [];

    const rows = runRanking(matchExpression(tokens, mode === 'any' ? 'OR' : 'AND'), max);

    const results = rows.map((row) => {
      const rank = typeof row.rank === 'number' && Number.isFinite(row.rank) ? row.rank : 0;
      const score = rank === 0 ? 0 : -rank;
      const hit = {
        documentId: row.documentId,
        revision: revisionFromStored(row.revision),
        title: row.title,
        path: row.path,
        score,
      };
      if (typeof row.dirId === 'string' && row.dirId !== '') hit.dirId = row.dirId;
      return hit;
    });
    // The SQL already sorts, but the contract is the return value: sorting here
    // keeps "descending score" true even if a future SQL change reorders rows.
    results.sort((left, right) => right.score - left.score);
    return results;
  }

  /**
   * The resume probe of a scan: is *this* revision of this document already
   * indexed? A different revision is `false` (the bytes moved on), which makes the
   * caller re-read exactly the documents that changed.
   *
   * A missing `revision` asks "is any revision of this document indexed?" and is
   * the only weaker question this method answers.
   */
  function hasDocument({ documentId, revision } = {}) {
    assertOpen();
    const id = documentIdOf(documentId);
    const row = statements.getDocument.get(id);
    if (!row) return false;
    if (revision === undefined || revision === null) return true;
    return row.revision === canonicalRevision(revision);
  }

  /**
   * 回填探针：这个文档的**可读正文**（`bodies` 行）在不在？
   *
   * 它和 {@link hasDocument} 回答的是**两个不同的问题**，而 `mode:'full'` 以前拿后者
   * 回答前者。`hasDocument` 只比较 provider 的 revision，它对「行在、但正文是空的或
   * 不存在的」这种状态**无从判断**：
   *
   * - `bodies` 表是后加的，早于它的索引只有检索词汤（`bodyFor` 的 `degraded: true`），
   *   这些行的 revision 与刚抓回来的一模一样；
   * - 于是"把缺正文的文档补上"这个动作一旦用 `hasDocument` 当探针，答案永远是
   *   「不用读」——这正是真机上 1799 篇文档只有 543 篇有正文、`bodies` 再也长不上去
   *   的那一半原因（另一半是 `force` 让每次调用都从头重读同一批）。
   *
   * 因此回填必须问这一行在不在，而不是问 revision 变没变。
   *
   * @param {string|number} documentId cloud document id
   * @returns {boolean} `bodies` 表里有这一行
   */
  function hasBody(documentId) {
    assertOpen();
    const id = documentIdOf(documentId);
    return statements.hasBody.get(id) !== undefined;
  }

  /** Index size and the last write, for a panel or a progress line. */
  function progress() {
    assertOpen();
    return Object.freeze({
      documents: statements.countDocuments.get().n,
      chunks: statements.countAllChunks.get().n,
      updatedAt: statements.lastUpdatedAt.get().at ?? null,
    });
  }

  /**
   * One indexed document's metadata, or `undefined` when the id is not in this index.
   *
   * Paired with {@link chunksOf} so `kb_read` can serve a document the provider read
   * cannot hand back (the field case: an .xlsx indexed with 215 chunks whose
   * `kb_read` answered "该引用没有可返回的正文").
   */
  function documentFor(documentId) {
    assertOpen();
    const id = documentIdOf(documentId);
    const row = statements.getDocument.get(id);
    return row ? Object.freeze({ ...row }) : undefined;
  }

  /**
   * The readable body of one document, or `undefined` when it is not in this index.
   *
   * `degraded: true` means the row predates the `bodies` table, so the only text on
   * disk is the search-token soup; callers should say so rather than presenting
   * "数智 智化 化能 能力" as the document.
   */
  function bodyFor(documentId, maxChars = 20_000) {
    assertOpen();
    const id = documentIdOf(documentId);
    const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : 20_000;
    const row = statements.getBody.get(id);
    if (row && typeof row.text === 'string' && row.text !== '') {
      // The full length is reported even when the text is cut: `kb_read` has to be
      // able to say "this is 110 255 characters, you got the first 6 000" instead of
      // reporting the served slice as if it were the document (the field bug where a
      // 60 000-character read claimed `textLength: 60000, truncated: false` for a
      // 110 255-character workbook).
      const totalChars = row.text.length;
      const truncated = totalChars > limit;
      return Object.freeze({
        text: truncated ? row.text.slice(0, limit) : row.text, truncated, degraded: false, totalChars,
      });
    }
    const tokens = statements.chunksOf.all(id).map((entry) => entry.body).join('\n\n');
    if (tokens === '') return undefined;
    const truncated = tokens.length > limit;
    return Object.freeze({
      text: truncated ? tokens.slice(0, limit) : tokens, truncated, degraded: true, totalChars: tokens.length,
    });
  }

  /**
   * Every indexed document whose stored `path` is exactly `path`.
   *
   * This is the read side of `kb_index`'s `paths` argument: a model can only name a
   * document by what a hit showed it, and the hit's `path` is this column. The
   * answer is a **list** because `path` is display text, not a key — two rows may
   * share it (a file moved between directories, an old row whose address was never
   * learned), and picking one arbitrarily would silently re-index the wrong file.
   *
   * A path that is not here is simply absent from the result: "unknown to this
   * index" is the caller's fact to report, not an error of this layer.
   *
   * @param {string} path the stored display path, matched exactly
   * @returns {{documentId: string, revision: any, title: string, path: string,
   *   dirId: string, parserVersion: number, updatedAt: number}[]}
   */
  function documentsAtPath(path) {
    assertOpen();
    if (typeof path !== 'string') {
      throw new KbIndexError('KB_INDEX_QUERY_INVALID', 'path must be a string.');
    }
    if (path.length === 0) {
      throw new KbIndexError('KB_INDEX_QUERY_INVALID', 'path must not be empty.');
    }
    if (path.length > PATH_MAX_LENGTH) {
      throw new KbIndexError('KB_INDEX_QUERY_INVALID', 'The knowledge path is too long.');
    }
    if (CONTROL_CHARACTER_TEST.test(path)) {
      throw new KbIndexError('KB_INDEX_QUERY_INVALID', 'path must be a single line.');
    }
    return statements.getDocumentsByPath.all(path).map((row) => Object.freeze({ ...row }));
  }

  /** The stored chunk bodies of one document, in parser order. */
  function chunksOf(documentId) {
    assertOpen();
    const id = documentIdOf(documentId);
    return statements.chunksOf.all(id).map((row) => row.body);
  }

  return Object.freeze({
    filePath,
    spaceKey: key,
    upsertDocument,
    search,
    hasDocument,
    hasBody,
    documentFor,
    documentsAtPath,
    bodyFor,
    chunksOf,
    progress,
    close: closeHandle,
  });
}

/**
 * Where the index of a space would live, without opening it. Used by an operator
 * or a test that needs to see the file, and by the panel that shows the size.
 *
 * @param {{dataDir: string, spaceKey: string|object}} options
 * @returns {string}
 */
export function kbIndexPath({ dataDir, spaceKey } = {}) {
  const directory = dataDirOf(dataDir);
  const key = normalizeSpaceKey(spaceKey);
  return join(directory, KB_INDEX_DIR, `${sha256Hex(key).slice(0, KB_INDEX_KEY_PREFIX)}${KB_INDEX_FILE_EXT}`);
}
