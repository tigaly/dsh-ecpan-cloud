/**
 * The wiring between one cloud-disk group space and its local index.
 *
 * ## Why this module exists
 * `./ingest.mjs` can walk a space and fill an index, `./index-store.mjs` can open
 * and query one, and `./tools-impl.mjs` `createKbSearch` already takes a
 * `readIndex` collaborator — but nothing in the Host ever called the first two
 * with the third. `kb_search` therefore answered from file **names** only, and a
 * body hit was impossible. This module is the one place that decides *which* index
 * a space reads, *when* it is opened, and what a hit carries.
 *
 * ## The space key is derived, never defaulted
 * One index file per space, named `sha256(providerId:cloudSubject:accountEpoch:rootId)`
 * (`index-store.mjs` `spaceKeyOf`). The four axes are exactly the ones a Grant is
 * authorized under plus the root it names, so an index built while account A was
 * signed in can never answer a search made under account B, nor a reuse of A's id
 * in a later generation. Every part must be stated: a missing one is
 * `KB_INDEX_SPACE_KEY_INCOMPLETE` **before** any file is created, because a default
 * here would silently merge two corpora — and a merged corpus cites documents the
 * caller cannot open.
 *
 * ## Lazy open, explicit crawl
 * Constructing the service touches nothing: no directory, no SQLite handle, no
 * request. The index is opened by the first `ingest()` or the first `search()`, so
 * a Host that installs the tools pays nothing until a Session asks a question.
 * `search()` additionally refuses to *create* an index: an unbuilt space answers
 * `KB_INDEX_UNAVAILABLE` instead of pretending "no document matched", because a
 * silent empty result is indistinguishable from an index that can never answer.
 * The crawl itself is never triggered by a search: it runs only when a caller
 * explicitly asks for `ingest()` (a search must not fire hundreds of requests).
 *
 * A crawl can also be *stepped*: `ingest({ chunk })` bounds one call to `chunk`
 * documents beyond what the index already holds, so a corpus larger than one run is
 * built by repeated calls that each advance instead of re-counting the same prefix.
 * Why the baseline cannot be 0 is recorded on {@link limitsWithChunk} — `maxFiles`
 * counts *unchanged* documents too (that is the coverage measure), so a fixed
 * budget would freeze on the first chunk and every later run would report a clean
 * `truncated` result over a corpus that can never finish.
 *
 * ## Two narrower runs: a few files, or a forced re-read
 * `ingest({ onlyFileNames })` reads a named subset of one directory, and
 * `ingest({ force: true })` re-reads documents the resume probe would call
 * unchanged. Both exist for the same field problem: the index grows for months, then
 * one document has to be repaired (a body that was stored as search tokens because
 * the `bodies` table did not exist yet, or a cut from an older parser). A whole-space
 * re-walk to fix one file spends the user's account and time on documents that are
 * already correct, so the caller names the files (`kb_index({ paths })`) and this
 * service turns each name back into an address it can walk from. The address comes
 * from the index itself ({@link documentsAtPaths}), never from the caller: a model
 * can only name a document by what a hit showed it, and the hit's `path` is display
 * text until this module resolves it to `(rootId, dirId, title)`.
 *
 * ## Bytes: the reader's shapes, and the one it may not answer
 * `readFile({ appFileId, dirId, ... })` is injected by the Host (it is the thing
 * that holds a Grant and can fetch a lease). It may answer the bytes directly, or
 * an artifact `{ path }` — the cloud service leases a hash-checked local file, and
 * reading a 2 MiB prefix of it is how a 100 MB attachment is indexed without being
 * materialized. A reader that answers neither is `KB_READ_BYTES_UNAVAILABLE`: a
 * *named* refusal for that one file, which the ingest records in `failures` and
 * carries on from.
 *
 * ## Excerpts, snippets, and why the excerpt needs its own little store
 * `index-store.mjs` stores tokenized chunks (space-separated CJK bigrams) and its
 * `search()` returns no body text at all — by design, the body is searched, never
 * re-published. A result without an excerpt still cites a document nothing can
 * vouch for, so each indexed document keeps a bounded preview (first
 * {@link KB_INDEX_SERVICE_LIMITS.excerptSourceChars} characters, flattened to one
 * line) in a subtitle file beside the index, keyed by `documentId`. On search the
 * best 200-character window around the query is cut from it — and **only** from it:
 * a term that sits deeper than the preview in a long document yields the head of the
 * preview, which is still a true snapshot of a document that matched. The preview is
 * a *decoration*: a store that cannot be read narrows nothing, it only leaves
 * `excerpt` out, and a write failure there never fails an index write.
 *
 * A 200-character head window is enough for a card and **not** enough for a model:
 * the field case (`资产盘点-现网.xlsx`, 110 255 characters, answer in the second
 * sheet) put every hit's answer past the preview, and the model had to `kb_read` the
 * whole workbook. So a hit also gets a `snippet` (see {@link snippetFor}): the raw
 * `bodies.text` around the query, up to {@link KB_SNIPPET_MAX_CHARS}. That read is
 * bounded (only the returned hits, at most `snippetScanChars` each) and it is a read
 * of text already on disk — never a re-crawl, so the subsystem's "a search fires no
 * provider requests" rule still holds.
 *
 * Deliberately separate from `index-store.mjs`: that file owns the searchable
 * corpus and its schema, and a preview column would have made every future index
 * migration carry display text it never searches.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { open as openFile, stat as statFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { resolveCreatorUsn } from '../cloud/group-disk-lister.mjs';
import { KB_EXTRACT_LIMITS, extractText, toByteView } from './extract.mjs';
import { KB_INGEST_LIMITS, ingestKnowledgeRoot } from './ingest.mjs';
import { kbIndexPath, openKbIndex, spaceKeyOf } from './index-store.mjs';
import { KB_SNIPPET_MAX_CHARS, needlesOf, snippetWindowOf } from './snippet.mjs';

/** The failure vocabulary of this module. */
export const KB_INDEX_SERVICE_ERROR_CODES = Object.freeze([
  'KB_INDEX_SPACE_KEY_INCOMPLETE',
  'KB_INDEX_UNAVAILABLE',
  'KB_READ_BYTES_UNAVAILABLE',
  'KB_INDEX_SERVICE_INVALID_ARGUMENT',
  'KB_INGEST_CRAWLER_UNAVAILABLE',
  'KB_INGEST_ROOT_NOT_GRANTED',
  'KB_INDEX_SERVICE_CLOSED',
]);

const ERROR_MESSAGES = Object.freeze({
  KB_INDEX_SPACE_KEY_INCOMPLETE:
    'A knowledge index service needs providerId, cloudSubject, accountEpoch and rootId; no default is used.',
  KB_INDEX_UNAVAILABLE: 'The local knowledge index for this space has not been built yet.',
  KB_READ_BYTES_UNAVAILABLE: 'The document bytes could not be read, and no local artifact path was offered.',
  KB_INDEX_SERVICE_INVALID_ARGUMENT: 'The knowledge index service arguments are invalid.',
  KB_INGEST_CRAWLER_UNAVAILABLE: 'An ingest needs a group-space root, a page transport and a byte reader.',
  KB_INGEST_ROOT_NOT_GRANTED: 'No enabled Service Grant authorizes the knowledge root that was named.',
  KB_INDEX_SERVICE_CLOSED: 'The knowledge index service is closed.',
});

/** The excerpt window: what a card shows, and how much text it is cut from. */
export const KB_INDEX_SERVICE_LIMITS = Object.freeze({
  excerptChars: 200,
  excerptSourceChars: 2_048,
  // 定位 snippet 时最多扫多少存储正文：110k 字的 xlsx 远在界内；更大的文档先读前
  // 400k，超出部分定位不到就如实返回 `undefined`，由调用方回退到正文头部预览。
  snippetScanChars: 400_000,
});

/**
 * The largest `ingest({ chunk })` this service accepts.
 *
 * 500 is deliberately the default file level of one ingest run
 * (`KB_INGEST_LIMITS.maxFiles`): "one chunk" is spelled in those same units, so a
 * larger number would be a run whose budget exceeds the default and whose name no
 * longer means anything. A caller that wants a byte or depth bound of its own
 * passes `limits` instead; `chunk` only ever moves the file level.
 */
const INGEST_CHUNK_MAX = 500;

/** How much stored body one `kb_read` gets when the caller names no `maxChars`. */
const KB_BODY_FOR_DEFAULT_MAX_CHARS = 20_000;

const MAX_REASON_LENGTH = 64;

/** A failure with a stable, non-secret code; messages never carry corpus text. */
export class KbIndexServiceError extends Error {
  #code;
  #reason;

  constructor(code, reason, message) {
    if (!KB_INDEX_SERVICE_ERROR_CODES.includes(code)) {
      throw new TypeError(`Unknown knowledge index service error code: ${String(code)}`);
    }
    super(typeof message === 'string' && message ? message : ERROR_MESSAGES[code]);
    this.name = 'KbIndexServiceError';
    this.#code = code;
    this.#reason = typeof reason === 'string' && reason ? reason.slice(0, MAX_REASON_LENGTH) : null;
  }

  get code() { return this.#code; }

  get reason() { return this.#reason; }

  toJSON() {
    return {
      name: 'KbIndexServiceError',
      code: this.#code,
      reason: this.#reason,
      message: ERROR_MESSAGES[this.#code],
    };
  }
}

function invalidArgument(reason, message) {
  return new KbIndexServiceError('KB_INDEX_SERVICE_INVALID_ARGUMENT', reason, message);
}

/** A provider id (`string` or non-negative integer), or `undefined`. */
function optionalId(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
}

function requireId(value, field) {
  const id = optionalId(value);
  if (id === undefined) throw invalidArgument(`invalid-${field}`, `${field} must be a non-empty id.`);
  return id;
}

/**
 * Validate `ingest({ chunk })`, or `undefined` when the caller did not ask for one.
 *
 * Refused as an argument error rather than clamped: a chunk of 0 or 10000 is a
 * caller mistake about the unit, and silently reading it as 1 or 500 would build
 * an index that is "chunked" in a way nobody asked for — the failure mode this
 * option exists to remove is a caller that cannot tell why the crawl stalls.
 */
function chunkOf(chunk) {
  if (chunk === undefined || chunk === null) return undefined;
  if (!Number.isSafeInteger(chunk) || chunk < 1 || chunk > INGEST_CHUNK_MAX) {
    throw invalidArgument('invalid-chunk', `chunk must be an integer between 1 and ${INGEST_CHUNK_MAX}.`);
  }
  return chunk;
}

/**
 * Fold `chunk` into the run's file level.
 *
 * The trap this exists for: `ingest.mjs` counts `unchanged` documents towards
 * `maxFiles`, because that number measures **coverage**, not work done (a resumed
 * run over an unchanged corpus must be allowed to cover the same 500 documents as
 * the first run). That is right for the counter and fatal for a chunked build: a
 * caller that passes `maxFiles: 500` on a 2000-file corpus indexes the first 500,
 * and the second call counts those same 500 as unchanged, hits the level and
 * breaks — file 501 is never reached, so the index stays permanently incomplete
 * while every run reports a clean `truncated` result.
 *
 * So the baseline is **`progress().documents`, not 0**: the rows this space's
 * index already holds are exactly the prefix a resumed run will re-meet as
 * `unchanged`, and starting the budget above them leaves room for `chunk` *new*
 * documents on every call. The level therefore advances monotonically, and a
 * resumed run's `documents` is legitimately larger than `chunk` (coverage again,
 * not work). `progress()` is read from the same handle this run writes to, so the
 * baseline is this space's own file — never another space's, and never a number
 * the caller had to maintain.
 *
 * `chunk` overrides `limits.maxFiles` when both are given: they are the same knob,
 * and the one that is relative to the stored prefix has to be the one that wins.
 */
function limitsWithChunk(limits, chunk, documents) {
  return { ...limits, maxFiles: documents + chunk };
}

/**
 * Validate `ingest({ onlyFileNames })`, or `undefined` when the caller gave none.
 *
 * Refused rather than coerced: a `Set` is the shape the run needs (a membership test
 * per walk entry), and an array or a bare string would silently match nothing — a
 * crawl that reads no file while reporting a clean run is the failure mode this
 * option exists to remove.
 */
function onlyFileNamesOf(value) {
  if (value === undefined || value === null) return undefined;
  if (!(value instanceof Set)) {
    throw invalidArgument('invalid-only-file-names', 'onlyFileNames must be a Set of file names.');
  }
  const names = new Set();
  for (const entry of value) {
    const name = typeof entry === 'string' ? entry.trim() : '';
    if (name === '') {
      throw invalidArgument('invalid-only-file-names', 'onlyFileNames entries must be non-empty file names.');
    }
    names.add(name);
  }
  return names;
}

/** Validate `ingest({ force })`: absent is `false`, anything non-boolean is refused. */
function forceOf(value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw invalidArgument('invalid-force', 'force must be a boolean.');
  }
  return value;
}

/**
 * Validate `ingest({ backfill })`: absent is `false`, anything non-boolean is refused.
 *
 * The same rule as `force`, for the same reason: reading `'yes'` as `true` would turn
 * a typo into "re-read the whole corpus", and reading it as `false` would silently
 * keep the index incomplete while every call reports a clean run.
 */
function backfillOf(value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw invalidArgument('invalid-backfill', 'backfill must be a boolean.');
  }
  return value;
}

/** `group-disk-<groupId>[-<dirId>]`, the root id `cloud/knowledge.mjs` mints. */
const GROUP_DISK_ROOT_ID = /^group-disk-([0-9]{1,32})(?:-(.+))?$/u;
const GROUP_SPACE_ROOT_ID = /^group-([0-9]{1,32})(?:-(.+))?$/u;
const DIGITS = /^[0-9]{1,20}$/u;

/**
 * Normalize the `root` argument into the three facts this service needs.
 *
 * Accepted spellings, because the callers that exist have different things in
 * hand:
 * - `{ rootId, resource: { kind, groupId, dirId } }` — a Grant root, the shape
 *   `knowledgeRootsFromGrant` produces (what `src/index.mjs` passes);
 * - `{ kind, groupId, dirId }` — the resource alone;
 * - `{ groupId, startParentId }` / a bare group id — what `ingest.mjs` accepts.
 *
 * `rootId` is part of the space key, so it is never invented from the signed-in
 * account: it is stated, or derived from the resource the caller named.
 *
 * @returns {{rootId: string, kind: string|undefined, groupId: string|undefined,
 *   startParentId: string|undefined}}
 */
function rootOf(root) {
  if (root === null || root === undefined) {
    throw invalidArgument('missing-root', 'A group-space root is required.');
  }
  if (typeof root === 'string' || typeof root === 'number') {
    const rootId = requireId(root, 'root');
    const disk = GROUP_DISK_ROOT_ID.exec(rootId);
    if (disk) {
      return {
        rootId,
        kind: 'group-disk',
        groupId: disk[1],
        startParentId: disk[2] === undefined ? undefined : requireId(disk[2], 'root.startParentId'),
      };
    }
    const space = GROUP_SPACE_ROOT_ID.exec(rootId);
    if (space) {
      return {
        rootId,
        kind: 'group-space',
        groupId: space[1],
        startParentId: space[2] === undefined ? undefined : requireId(space[2], 'root.startParentId'),
      };
    }
    // A bare id is the group id itself: `ingest.mjs` accepts that spelling, and the
    // index key then reads `<providerId>:<subject>:<epoch>:<groupId>`. The Host path
    // always names the full root id, so the two never disagree inside one install.
    return {
      rootId,
      kind: DIGITS.test(rootId) ? 'group-disk' : undefined,
      groupId: DIGITS.test(rootId) ? rootId : undefined,
      startParentId: undefined,
    };
  }
  if (typeof root !== 'object' || Array.isArray(root)) {
    throw invalidArgument('invalid-root', 'The root must be a group-space id or an object naming one.');
  }
  const resource = root.resource !== null && typeof root.resource === 'object' ? root.resource : root;
  const kind = typeof resource.kind === 'string' ? resource.kind : undefined;
  const groupId = optionalId(resource.groupId ?? root.groupId);
  const startId = optionalId(resource.dirId ?? root.startParentId ?? root.dirId);
  const stated = optionalId(root.rootId);
  let rootId = stated;
  if (rootId === undefined) {
    if (kind === 'group-disk' && groupId !== undefined) {
      rootId = `group-disk-${groupId}${startId === undefined ? '' : `-${startId}`}`;
    } else if (kind === 'group-space' && groupId !== undefined && startId !== undefined) {
      rootId = `group-${groupId}-${startId}`;
    } else if (groupId !== undefined) {
      rootId = groupId;
    }
  }
  if (rootId === undefined) {
    throw invalidArgument('missing-root-id', 'The root carries no rootId and no group space to derive one from.');
  }
  return { rootId, kind, groupId, startParentId: startId };
}

/**
 * The four space-key parts, from an explicit `space` object or the flat options.
 *
 * Missing parts are collected (not filled in) so the refusal can name every one of
 * them: a caller that forgot `accountEpoch` should not have to discover the second
 * missing axis on the next run.
 */
function spacePartsOf({ space, providerId, cloudSubject, accountEpoch } = {}) {
  const source = space !== null && typeof space === 'object' ? space : {};
  const parts = {
    providerId: optionalId(source.providerId) ?? optionalId(providerId),
    cloudSubject: optionalId(source.cloudSubject) ?? optionalId(cloudSubject),
    accountEpoch: source.accountEpoch ?? accountEpoch,
  };
  const missing = [];
  if (parts.providerId === undefined) missing.push('providerId');
  if (parts.cloudSubject === undefined) missing.push('cloudSubject');
  const epoch = parts.accountEpoch;
  const epochUsable = (Number.isSafeInteger(epoch) && epoch >= 0)
    || (typeof epoch === 'string' && DIGITS.test(epoch));
  if (!epochUsable) missing.push('accountEpoch');
  if (missing.length > 0) {
    throw new KbIndexServiceError('KB_INDEX_SPACE_KEY_INCOMPLETE', `missing-${missing.join('-')}`);
  }
  return parts;
}

/** Read at most `length + 1` bytes from the start of a local artifact. */
async function readBytesAtFile(path, maxBytes) {
  const ceiling = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : KB_EXTRACT_LIMITS.maxTextBytes;
  try {
    const info = await statFile(path);
    const length = Math.min(info.size, ceiling + 1);
    if (length <= 0) return Buffer.alloc(0);
    const handle = await openFile(path, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const result = await handle.read(buffer, 0, length, 0);
      return result.bytesRead === length ? buffer : buffer.subarray(0, result.bytesRead);
    } finally {
      await handle.close();
    }
  } catch (error) {
    // The artifact path came from a lease the Host already verified; a failure to read
    // it is still this file's problem, so it stays the named per-file refusal.
    throw new KbIndexServiceError(
      'KB_READ_BYTES_UNAVAILABLE',
      typeof error?.code === 'string' ? error.code : 'artifact-path-unreadable',
    );
  }
}

/**
 * Normalize what the injected reader answered into bytes.
 *
 * Those are the shapes a Host naturally produces: bytes, `{ bytes }`, or the leased
 * `{ path }` of a downloaded artifact. Anything else is the named refusal.
 */
async function bytesOfAnswer(answer, maxBytes) {
  if (answer === null || answer === undefined) {
    throw new KbIndexServiceError('KB_READ_BYTES_UNAVAILABLE', 'read-answered-nothing');
  }
  if (answer instanceof Uint8Array || answer instanceof ArrayBuffer || ArrayBuffer.isView(answer)) {
    return toByteView(answer);
  }
  if (typeof answer === 'object') {
    if (answer.bytes !== undefined && answer.bytes !== null) return bytesOfAnswer(answer.bytes, maxBytes);
    if (typeof answer.path === 'string' && answer.path !== '') return readBytesAtFile(answer.path, maxBytes);
  }
  throw new KbIndexServiceError('KB_READ_BYTES_UNAVAILABLE', 'unsupported-read-result');
}

/** One line, bounded: what an excerpt is cut from. */
function excerptSourceOf(text) {
  if (typeof text !== 'string' || text === '') return '';
  const flattened = text.replace(/\s+/gu, ' ').trim();
  const max = KB_INDEX_SERVICE_LIMITS.excerptSourceChars;
  return flattened.length > max ? flattened.slice(0, max) : flattened;
}

/**
 * Cut the window of `excerptChars` around the first needle found.
 *
 * No need configured? The query is an AND over every token, so the full phrase is
 * the first thing to look for; a phrase that is present always yields a window
 * containing it. A query whose phrase is absent (the index matched its tokens in a
 * different order) falls back to the head of the document, which is still a true
 * preview of a document that matched.
 */
function excerptOf(source, query) {
  const max = KB_INDEX_SERVICE_LIMITS.excerptChars;
  if (typeof source !== 'string' || source === '') return '';
  const haystack = source.toLowerCase();
  let at = -1;
  for (const needle of needlesOf(query)) {
    const found = haystack.indexOf(needle);
    if (found === -1) continue;
    if (at === -1 || found < at) at = found;
  }
  const start = at > 40 ? at - 40 : 0;
  const slice = source.slice(start, start + max);
  return start > 0 ? `…${slice.slice(0, max - 1)}` : slice;
}

const EXCERPT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS excerpts (
  documentId TEXT PRIMARY KEY NOT NULL,
  excerpt TEXT NOT NULL,
  updatedAt INTEGER NOT NULL
);
`;

/** The preview file belonging to one index: `<hash>.excerpts.sqlite` beside it. */
function excerptPathOf(indexFilePath) {
  return indexFilePath.endsWith('.sqlite')
    ? `${indexFilePath.slice(0, -'.sqlite'.length)}.excerpts.sqlite`
    : `${indexFilePath}.excerpts.sqlite`;
}

/**
 * Turn the paths a caller named into the crawls that repair them.
 *
 * The input is one result set per granted space: the rows
 * {@link documentsAtPaths} answered, each carrying its `rootId` (added by the
 * caller, because a service only knows its own root). The output is the **minimum
 * work** that covers those documents:
 *
 * - one plan per `(rootId, dirId)`, because `startParentId` / `dirId` is the only
 *   handle a crawl has for "do not walk the whole space". Grouping is what turns
 *   "re-index 3 files in one folder" into one page request instead of a full walk;
 * - `onlyFileNames` is the file names inside that directory, so the walk skips every
 *   other file in it without downloading it (`ingest.mjs` filters on the name);
 * - a row whose `dirId` is empty (an index written before addresses were stored)
 *   yields a plan with no `dirId`: the caller then walks from the root with the same
 *   name filter. That is slower but stays correct, while guessing a directory would
 *   read the wrong file.
 *
 * `unknown` is the honest half of the answer: a path no row matches cannot be
 * re-read, and the caller must refuse by name (`KB_INDEX_PATH_UNKNOWN`) rather than
 * quietly index something else. A row without a `title` is treated the same way — a
 * file the index cannot name cannot be selected by name, and a crawl that ignores the
 * filter would re-read the entire folder the caller did not ask about.
 *
 * Deliberately pure and total: no clock, no I/O, no throwing, so the grouping rule is
 * testable on its own and the caller decides what a refusal looks like.
 *
 * @param {object} input
 * @param {string[]} [input.paths] the paths the caller named (duplicates collapse)
 * @param {{rootId?: string, path?: string, dirId?: string, title?: string}[]} [input.resolved]
 *   the rows the index answered, from every granted space
 * @returns {{plans: readonly {rootId?: string, dirId?: string,
 *   onlyFileNames: readonly string[]}[], unknown: readonly string[],
 *   matched: number}}
 */
export function planPathIngest({ paths, resolved } = {}) {
  const requested = [];
  for (const entry of Array.isArray(paths) ? paths : []) {
    const path = typeof entry === 'string' ? entry : '';
    if (path === '' || requested.includes(path)) continue;
    requested.push(path);
  }

  const byPath = new Map();
  for (const row of Array.isArray(resolved) ? resolved : []) {
    if (row === null || typeof row !== 'object') continue;
    const path = typeof row.path === 'string' ? row.path : '';
    if (path === '') continue;
    const bucket = byPath.get(path);
    if (bucket === undefined) byPath.set(path, [row]);
    else bucket.push(row);
  }

  /** @type {Map<string, {rootId?: string, dirId?: string, names: string[]}>} */
  const grouped = new Map();
  const unknown = [];
  for (const path of requested) {
    const usable = (byPath.get(path) ?? []).filter((row) => typeof row.title === 'string' && row.title !== '');
    if (usable.length === 0) {
      unknown.push(path);
      continue;
    }
    for (const row of usable) {
      const rootId = typeof row.rootId === 'string' && row.rootId !== '' ? row.rootId : undefined;
      const dirId = typeof row.dirId === 'string' && row.dirId !== '' ? row.dirId : undefined;
      // `\u0000` cannot occur in a provider id (it is a control character), so this
      // key is injective: two different (root, dir) pairs never merge.
      const key = `${rootId ?? ''}\u0000${dirId ?? ''}`;
      let plan = grouped.get(key);
      if (plan === undefined) {
        plan = { rootId, dirId, names: [] };
        grouped.set(key, plan);
      }
      if (!plan.names.includes(row.title)) plan.names.push(row.title);
    }
  }

  return Object.freeze({
    plans: Object.freeze([...grouped.values()].map((plan) => Object.freeze({
      ...(plan.rootId === undefined ? {} : { rootId: plan.rootId }),
      ...(plan.dirId === undefined ? {} : { dirId: plan.dirId }),
      onlyFileNames: Object.freeze([...plan.names]),
    }))),
    unknown: Object.freeze(unknown),
    matched: requested.length - unknown.length,
  });
}

/**
 * Open (or create) one group space's index service.
 *
 * Nothing is opened or crawled here: construction only validates the address
 * (space key, root, data directory) and computes the index path, so the returned
 * object is the same value whether or not the space was ever ingested. The work
 * starts at `ingest()` (build) or `search()` (query an existing index).
 *
 * @param {object} options
 * @param {string|number|object} options.root the group space (or `{ groupId, startParentId }`)
 * @param {string} options.dataDir the plugin data directory
 * @param {object} [options.space] `{ providerId, cloudSubject, accountEpoch }`
 * @param {string} [options.providerId] flat spelling of `space.providerId`
 * @param {string} [options.cloudSubject] flat spelling of `space.cloudSubject`
 * @param {number|string} [options.accountEpoch] flat spelling of `space.accountEpoch`
 * @param {(body: object) => Promise<object>} [options.fetchGroupList] page transport
 * @param {string|number} [options.createdByUsn] the **space creator's** USN
 * @param {(input: {appFileId: string, dirId: string|undefined, name?: string,
 *   fileSize?: number|null, fileMd5?: string|null, maxBytes?: number}) =>
 *   (Promise<object>|object)} [options.readFile]
 * @param {{maxFiles?: number, maxBytes?: number, maxDepth?: number}} [options.limits]
 * @param {(input: object) => object} [options.extract] defaults to `extractText`
 * @param {AbortSignal} [options.signal]
 * @param {() => number} [options.now] injected clock (epoch ms)
 * @returns {Promise<object>} `{ spaceKey, rootId, filePath, index, ingest, search,
 *   documentsAtPaths, bodyFor, progress, close }`
 */
export async function openKnowledgeIndexForRoot({
  root,
  dataDir,
  space,
  providerId,
  cloudSubject,
  accountEpoch,
  fetchGroupList,
  createdByUsn,
  readFile,
  limits = KB_INGEST_LIMITS,
  extract = extractText,
  admit = null,
  readLimitOf = null,
  signal,
  now = Date.now,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir === '' || dataDir !== dataDir.trim()) {
    throw invalidArgument('invalid-data-dir', 'dataDir must be a non-empty path string.');
  }
  if (typeof now !== 'function') throw invalidArgument('invalid-now', 'now must be a function.');

  const target = rootOf(root);
  const parts = spacePartsOf({ space, providerId, cloudSubject, accountEpoch });
  const spaceKey = spaceKeyOf({
    providerId: parts.providerId,
    cloudSubject: parts.cloudSubject,
    accountEpoch: parts.accountEpoch,
    rootId: target.rootId,
  });
  const filePath = kbIndexPath({ dataDir, spaceKey });

  let indexHandle = null;
  let excerptStore = null;
  let closed = false;

  function assertOpen() {
    if (closed) throw new KbIndexServiceError('KB_INDEX_SERVICE_CLOSED');
  }

  function clock() {
    try {
      const value = now();
      return Number.isSafeInteger(value) && value >= 0 ? value : Date.now();
    } catch {
      return Date.now();
    }
  }

  /**
   * Open the index — but only when someone actually needs it.
   *
   * `create: false` (search) refuses to bring the file into being: "the space was
   * never crawled" is a fact a caller must be able to see, and an empty SQLite file
   * on disk would erase it.
   */
  function openIndex({ create }) {
    assertOpen();
    if (indexHandle !== null) return indexHandle;
    if (!create && !existsSync(filePath)) {
      throw new KbIndexServiceError('KB_INDEX_UNAVAILABLE', 'index-not-built');
    }
    indexHandle = openKbIndex({ dataDir, spaceKey, now });
    return indexHandle;
  }

  /** The preview store, opened on demand; `null` only for a read of a missing file. */
  function openExcerpts({ create }) {
    if (excerptStore !== null) return excerptStore;
    const excerptPath = excerptPathOf(indexHandle === null ? filePath : indexHandle.filePath);
    if (!create && !existsSync(excerptPath)) return null;
    mkdirSync(dirname(excerptPath), { recursive: true });
    const db = new DatabaseSync(excerptPath);
    try {
      db.exec(EXCERPT_SCHEMA_SQL);
    } catch (error) {
      try {
        db.close();
      } catch {
        // The open failure is the one worth reporting.
      }
      throw error;
    }
    excerptStore = {
      db,
      read: db.prepare('SELECT excerpt FROM excerpts WHERE documentId = ?'),
      write: db.prepare(`
        INSERT INTO excerpts (documentId, excerpt, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(documentId) DO UPDATE SET excerpt = excluded.excerpt, updatedAt = excluded.updatedAt
      `),
    };
    return excerptStore;
  }

  /** Remember one document's preview. Never fails the index write it follows. */
  function rememberExcerpt(documentId, text) {
    try {
      const store = openExcerpts({ create: true });
      if (store === null) return;
      store.write.run(String(documentId), excerptSourceOf(text), clock());
    } catch {
      // The preview is decoration for a card; the searchable corpus is the product.
    }
  }

  function excerptFor(documentId, query) {
    let store;
    try {
      store = openExcerpts({ create: false });
    } catch {
      return undefined;
    }
    if (store === null) return undefined;
    try {
      const row = store.read.get(String(documentId));
      return row === undefined || row === null ? undefined : excerptOf(row.excerpt, query);
    } catch {
      return undefined;
    }
  }

  /**
   * The query-located window of one document's stored body, or `undefined`.
   *
   * Read from `bodies` (the raw text), never from `chunks`: chunks hold the
   * bigram token soup (`数智 智化 化能 …`) that FTS5 matches, which would be
   * unreadable to a model and would look like corrupted text. A document whose row
   * predates the `bodies` table answers `degraded: true`; it gets no snippet rather
   * than a token soup presented as prose.
   *
   * The whole read is best-effort: a store failure must not fail the search (the
   * hit is still a hit), and a body larger than the scan bound simply does not
   * locate — the caller falls back to the head preview it already had.
   *
   * `truncated` is the window's own fact, not the document's: `true` means text was
   * cut off on at least one side. The caller republishes it so a model can tell "this
   * is the whole relevant passage" from "the table continues".
   */
  function snippetFor(active, documentId, query) {
    try {
      const body = active.bodyFor(String(documentId), KB_INDEX_SERVICE_LIMITS.snippetScanChars);
      if (body === undefined || body === null || body.degraded === true) return undefined;
      return snippetWindowOf(body.text, query, { maxChars: KB_SNIPPET_MAX_CHARS });
    } catch {
      return undefined;
    }
  }

  /**
   * The directory→file map learned from the walk's own requests.
   *
   * `ingest.mjs` calls `readFile(item)` with the lister's entry, which carries no
   * `dirId`; a cloud-disk read needs the directory the file lives in (the provider's
   * `parentId`), and every listing the walk performs names that `parentId` in its
   * request body. Recording `appFileId → parentId` from the responses costs no extra
   * request and is the only way a nested file can be read at all.
   *
   * Best effort by design: a response shape this does not recognize leaves the map
   * empty, and the read then falls back to the directory the Grant names.
   */
  function trackDirectories(fetchGroupList) {
    const directoryOfFile = new Map();
    const tracked = async (body) => {
      const response = await fetchGroupList(body);
      try {
        const parentId = typeof body?.parentId === 'string' ? body.parentId : '';
        const list = response?.var?.resultList;
        if (parentId !== '' && Array.isArray(list)) {
          for (const entry of list) {
            const id = entry?.appFileId;
            if (Number.isSafeInteger(id)) directoryOfFile.set(String(id), parentId);
            else if (typeof id === 'string' && id !== '') directoryOfFile.set(id, parentId);
          }
        }
      } catch {
        // Tracking must never turn a good listing into a failed one.
      }
      return response;
    };
    return { tracked, directoryOfFile };
  }

  /**
   * Walk the space and fill the index. The result is `ingest.mjs`'s own, verbatim:
   * `{ documents, filesSeen, bytesRead, skipped, truncated, stopReason, failures }`.
   *
   * `options.chunk` turns one call into one *step* of a chunked build: the run's
   * file level becomes `progress().documents + chunk` (see {@link limitsWithChunk}
   * for why the baseline is that number rather than 0), so repeated calls advance
   * through a corpus larger than one run instead of re-reading the same prefix.
   * Omitted, the limits are used exactly as given — today's behaviour.
   *
   * `options.onlyFileNames` narrows the run to those file display names (the address
   * is still the walk's: this service is already bound to one root), and
   * `options.force` re-reads documents the resume probe would call unchanged. Both
   * are validated **before** the index is opened, on the same rule as `chunk`: a
   * refused argument must not leave a file behind that a later search reads as
   * "built but empty".
   *
   * `options.backfill` is the third request: re-read **only** the documents whose
   * readable body is still missing, so repeated runs advance through a corpus bigger
   * than one run's budget instead of re-reading the same prefix (see `ingest.mjs`).
   * It is what `mode:'full'` means; `force` keeps its own meaning (unconditional
   * re-read for a rebuild).
   *
   * @param {{chunk?: number, onlyFileNames?: Set<string>, force?: boolean,
   *   backfill?: boolean, signal?: AbortSignal}} [options]
   */
  async function ingest(options = {}) {
    assertOpen();
    // Validated before the index is opened: a bad argument must not leave a file
    // behind that a later search would then read as "built but empty".
    const chunk = chunkOf(options?.chunk);
    const onlyFileNames = onlyFileNamesOf(options?.onlyFileNames);
    const force = forceOf(options?.force);
    const backfill = backfillOf(options?.backfill);
    if (target.kind !== undefined && target.kind !== 'group-disk') {
      throw new KbIndexServiceError('KB_INGEST_CRAWLER_UNAVAILABLE', 'unsupported-root-kind');
    }
    if (target.groupId === undefined) {
      throw new KbIndexServiceError('KB_INGEST_CRAWLER_UNAVAILABLE', 'missing-group-id');
    }
    if (typeof fetchGroupList !== 'function') {
      throw new KbIndexServiceError('KB_INGEST_CRAWLER_UNAVAILABLE', 'missing-fetch-group-list');
    }
    if (typeof readFile !== 'function') {
      throw new KbIndexServiceError('KB_INGEST_CRAWLER_UNAVAILABLE', 'missing-read-file');
    }
    const active = openIndex({ create: true });
    // The baseline is this space's own row count, read from the handle the run will
    // write to. Taken before the walk starts, so a run that stops halfway still
    // leaves the next call a level above everything it accounted for.
    const runLimits = chunk === undefined
      ? limits
      : limitsWithChunk(limits, chunk, active.progress().documents);
    const { tracked, directoryOfFile } = trackDirectories(fetchGroupList);
    const creatorUsn = createdByUsn === undefined || createdByUsn === null
      ? await resolveCreatorUsn({ fetchGroupList: tracked, groupId: target.groupId })
      : createdByUsn;
    const runSignal = options?.signal ?? signal;

    // The read adapter is the only place a lister entry becomes a document address:
    // `appFileId` is the id the provider lists, `dirId` the directory it was listed in.
    const readDocument = async (item, context = {}) => {
      const appFileId = requireId(item?.id, 'item.id');
      const maxBytes = Number.isSafeInteger(context?.maxBytes) && context.maxBytes > 0
        ? context.maxBytes
        : KB_EXTRACT_LIMITS.maxTextBytes;
      const answer = await readFile({
        appFileId,
        dirId: item?.dirId ?? directoryOfFile.get(appFileId),
        name: typeof item?.name === 'string' ? item.name : undefined,
        fileSize: Number.isSafeInteger(item?.fileSize) ? item.fileSize : undefined,
        fileMd5: typeof item?.fileMd5 === 'string' ? item.fileMd5 : undefined,
        maxBytes,
      });
      const bytes = await bytesOfAnswer(answer, maxBytes);
      return typeof answer?.name === 'string' && answer.name !== '' ? { name: answer.name, bytes } : { bytes };
    };

    return ingestKnowledgeRoot({
      root: { groupId: target.groupId, startParentId: target.startParentId },
      fetchGroupList: tracked,
      createdByUsn: creatorUsn,
      readFile: readDocument,
      index: {
        hasDocument: (input) => active.hasDocument(input),
        // 回填探针：真 store 上一定存在，但这里仍按 `typeof` 转发而不是无条件挂上去，
        // 因为「索引表面可以是任何实现了 hasDocument/upsertDocument 的对象」是这个
        // 服务的既有约定，回填不该成为第一个破坏它的调用方。
        ...(typeof active.hasBody === 'function'
          ? { hasBody: (documentId) => active.hasBody(documentId) }
          : {}),
        upsertDocument: (input) => {
          // `input` is forwarded verbatim, and that includes the `dirId` the ingest
          // learned from the walk: this wrapper may decorate the store's answer with
          // a preview, but it must not narrow the row it writes. A wrapper that
          // rebuilt the input from named fields would drop exactly the address whose
          // absence made body hits unopenable.
          const written = active.upsertDocument(input);
          // Only a document the store actually rewrote is worth remembering: the
          // resume path (`hasDocument` true) never reaches here, and its preview is
          // already on disk from the run that stored it.
          if (written?.indexed === true) rememberExcerpt(input.documentId, input.text);
          return written;
        },
      },
      extract,
      ...(admit === null ? {} : { admit }),
      ...(readLimitOf === null ? {} : { readLimitOf }),
      ...(onlyFileNames === undefined ? {} : { onlyFileNames }),
      ...(force ? { force: true } : {}),
      ...(backfill ? { backfill: true } : {}),
      limits: runLimits,
      ...(runSignal === undefined || runSignal === null ? {} : { signal: runSignal }),
      now,
    });
  }

  /**
   * Query the index of this space.
   *
   * Hits carry exactly what `createKbSearch` needs to accept one: `documentId`,
   * `title`, `path`, `score`, `excerpt`, plus the address (`rootId`, `groupId`,
   * `kind`) its scope filter re-checks. A hit whose index row knows the provider
   * directory also carries `dirId`: that is the only address a cloud-disk read can
   * locate a nested file by, and it is republished here unchanged so the read path
   * never has to guess the Grant's directory. A row indexed before the address was
   * known has no `dirId` field at all, which is a fact the reader can see rather
   * than an empty string it might mistake for one. `excerpt` is the 200-character
   * window around the query *within the stored preview* (see the module note: a
   * match deeper than the preview falls back to its head). `KB_INDEX_UNAVAILABLE`
   * when the space has never been indexed — never `[]`, which would claim "the
   * corpus says no".
   *
   * A hit additionally carries `snippet` when the query can be **located in the
   * stored body** (`./snippet.mjs`): the raw text around the anchor, up to
   * {@link KB_SNIPPET_MAX_CHARS}, plus `snippetTruncated` when the window was cut.
   * This is what makes a deep hit answerable without `kb_read` on the whole
   * document — `excerpt` is a 200-character card preview cut from the document
   * *head*, and the field case (`资产盘点-现网.xlsx`, 110 255 characters, answer in
   * the second sheet at ~102 000) shows a head preview cannot carry it. The two
   * fields are deliberately independent: `excerpt` stays card-sized and
   * head-anchored, `snippet` is locator-sized and match-anchored, and a hit whose
   * text is only token soup (`degraded`) gets no `snippet` at all rather than
   * unreadable tokens.
   *
   * @param {{query: string, limit?: number, rootIds?: string[], mode?: 'all'|'any'}} input
   */
  async function search({ query, limit, rootIds, mode } = {}) {
    assertOpen();
    if (Array.isArray(rootIds) && rootIds.length > 0) {
      const ids = rootIds.map(String);
      if (!ids.includes(target.rootId)) return [];
    }
    if (mode !== undefined && mode !== 'all' && mode !== 'any') {
      throw new KbIndexServiceError('KB_INDEX_SERVICE_INVALID_ARGUMENT', 'invalid-mode');
    }
    const active = openIndex({ create: false });
    const rows = active.search({
      query,
      ...(limit === undefined ? {} : { limit }),
      ...(mode === undefined ? {} : { mode }),
    });
    const hits = [];
    for (const row of rows) {
      const hit = {
        documentId: row.documentId,
        title: row.title,
        path: row.path,
        score: row.score,
        rootId: target.rootId,
        bodyIndexed: true,
      };
      if (target.kind !== undefined) hit.kind = target.kind;
      if (target.groupId !== undefined) hit.groupId = target.groupId;
      if (typeof row.dirId === 'string' && row.dirId !== '') hit.dirId = row.dirId;
      // The revision the index stored is what lets the Host mint a citation for a
      // body-only hit. Without it, a local answer carries no `citationId`, so the
      // Client card has no open route and `kb_read(citationId)` cannot name it — the
      // exact regression the "local answer, no cloud walk" change would otherwise
      // introduce.
      if (row.revision !== undefined) hit.revision = row.revision;
      const excerpt = excerptFor(row.documentId, query);
      if (excerpt !== undefined) hit.excerpt = excerpt;
      const snippet = snippetFor(active, row.documentId, query);
      if (snippet !== undefined) {
        hit.snippet = snippet.text;
        if (snippet.truncated) hit.snippetTruncated = true;
      }
      hits.push(hit);
    }
    return hits;
  }

  function progress() {
    return indexHandle === null ? null : indexHandle.progress();
  }

  /**
   * The documents of this space whose stored `path` is one of `paths`.
   *
   * This is the only way a *path* (display text a hit showed a model) becomes an
   * address a crawl can start from: `(documentId, dirId, title)`. The caller groups
   * the answers by `(rootId, dirId)` and walks each directory once — see
   * {@link planPathIngest}.
   *
   * Three deliberate properties:
   *
   * - It **never creates** the index (`KB_INDEX_UNAVAILABLE` when this space was
   *   never crawled). "Nothing here knows that path" is a fact the caller reports as
   *   `KB_INDEX_PATH_UNKNOWN`; an empty SQLite file would erase it.
   * - `dirId` is republished even when it is `''`, so the caller can tell "the row
   *   never learned its directory" from "the directory is the space root" and fall
   *   back to a name-filtered walk instead of aiming at the wrong folder.
   * - A path may match more than one row (paths are not keys); every row is returned
   *   so the caller can re-read each of them rather than pick one.
   *
   * @param {string[]} paths stored display paths, matched exactly
   * @returns {readonly {documentId: string, path: string, dirId: string, title: string}[]}
   */
  function documentsAtPaths(paths) {
    assertOpen();
    if (!Array.isArray(paths)) {
      throw invalidArgument('invalid-paths', 'paths must be an array of strings.');
    }
    const active = openIndex({ create: false });
    const documents = [];
    const seen = new Set();
    for (const entry of paths) {
      const path = typeof entry === 'string' ? entry : '';
      if (path === '') continue;
      for (const row of active.documentsAtPath(path)) {
        // `documentId` is the identity: the same document is reachable from exactly
        // one stored row, and a path that repeats must not duplicate the crawl.
        if (seen.has(row.documentId)) continue;
        seen.add(row.documentId);
        documents.push(Object.freeze({
          documentId: row.documentId,
          path: row.path,
          dirId: row.dirId,
          title: row.title,
        }));
      }
    }
    return Object.freeze(documents);
  }

  /**
   * The stored body of one indexed document, up to `maxChars`.
   *
   * This is what makes `kb_read` work on a file the cloud read cannot hand back: the
   * field case was `资产盘点-现网.xlsx`, indexed with 215 chunks, whose `kb_read` answered
   * "该引用没有可返回的正文" because the read path only ever asked the provider — so the
   * model downloaded the workbook and opened it with Python instead.
   *
   * Returns `undefined` when the document is not in this index (a metadata-only hit), so
   * the caller can fall back to the provider rather than reporting an empty document.
   *
   * @param {string} documentId
   * @param {number} [maxChars]
   * @returns {{text: string, revision?: any, title?: string, path?: string, truncated: boolean}|undefined}
   */
  function bodyFor(documentId, maxChars = KB_BODY_FOR_DEFAULT_MAX_CHARS) {
    const id = typeof documentId === 'string' ? documentId.trim() : '';
    if (id === '') return undefined;
    // `undefined` rather than an empty string: "not in this index" is the caller's
    // cue to fall back to the provider, while an empty document is a different answer.
    const active = openIndex({ create: false });
    const doc = active.documentFor(id);
    if (doc === undefined || doc === null) return undefined;
    const body = active.bodyFor(id, maxChars);
    if (body === undefined) return undefined;
    return {
      ...body,
      ...(doc.revision === undefined ? {} : { revision: doc.revision }),
      ...(typeof doc.title === 'string' ? { title: doc.title } : {}),
      ...(typeof doc.path === 'string' ? { path: doc.path } : {}),
    };
  }
  /** Really close both handles: a caller that is done must release the file locks. */
  function close() {
    closed = true;
    if (excerptStore !== null) {
      try {
        excerptStore.db.close();
      } catch {
        // A store that is already gone is unusable, which is all close promises.
      }
      excerptStore = null;
    }
    if (indexHandle !== null) {
      try {
        indexHandle.close();
      } catch {
        // ditto
      }
      indexHandle = null;
    }
  }

  return Object.freeze({
    get spaceKey() { return spaceKey; },
    get rootId() { return target.rootId; },
    get filePath() { return filePath; },
    /** The open handle, or `null` before the first ingest/search. Never opens by itself. */
    get index() { return indexHandle; },
    ingest,
    search,
    bodyFor,
    documentsAtPaths,
    progress,
    close,
  });
}
