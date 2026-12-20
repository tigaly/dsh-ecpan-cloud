import { open as openFile, stat as statFile } from 'node:fs/promises';

import { GROUP_DISK_LIMITS, walkGroupDisk } from '../cloud/group-disk-lister.mjs';
import {
  KB_EXTRACT_LIMITS,
  KB_EXTRACT_UNSUPPORTED_KIND,
  extractText,
  isIndexableName,
  toByteView,
} from './extract.mjs';
import { KB_PARSER_VERSION } from './index-store.mjs';

/**
 * The ingest pipeline: walk a cloud-disk group space, extract text, feed the
 * local index.
 *
 * ## Why this module had to exist
 * `src/kb/index-store.mjs` builds a real FTS5 index and `service.knowledge.search`
 * answers from file **names** only. Between them there was nothing: the index was
 * correct, tested, and permanently empty. Body search is not something the cloud
 * can provide a local index for (`disk:searchIndex` compares file names), so the
 * only way "find the document about X" can work is if something actually reads
 * the documents and stores their text. This is that something, and it is kept
 * separate from both ends: it takes a walker (`walkGroupDisk`), a byte reader and
 * an index handle, so a test can run the whole pipeline against a fake disk and a
 * real on-disk index with no Host, no account and no network.
 *
 * ## The walk is read-only and the read is injected
 * `walkGroupDisk` enumerates one space within `GROUP_DISK_LIMITS` (page size,
 * pages, depth) and reports the bounds it hit instead of shortening a list. The
 * bytes come from an injected `readFile(item, { maxBytes })`:
 *
 * - return a `Buffer` / `Uint8Array` / `ArrayBuffer` / `DataView`, or
 * - return `{ bytes }` with one of those, or
 * - return `{ path }` pointing at a local file — `knowledge.read` hands back a
 *   lease with `artifact.path`, and reading a 2 MiB prefix of that file is the
 *   only way a 100 MB attachment does not have to be materialized in memory just
 *   to be truncated.
 *
 * Anything else is a per-file failure with the code `KB_INGEST_READ_FAILED`, not
 * a crash: one unreadable attachment in a five-hundred-file scan must not throw
 * away the other four hundred and ninety-nine.
 *
 * ## Resume is a probe on (documentId, revision), not a re-download
 * `index.hasDocument({ documentId, revision })` is asked **before** the bytes are
 * read. A second ingest of an unchanged root therefore downloads nothing at all —
 * see case 3 of `test/kb-ingest.test.mjs`, which asserts the reader is never
 * called. The revision is the provider's identity for the bytes:
 * `{ md5: fileMd5, version, parserVersion }` with whichever parts exist. When the
 * lister reports neither an md5 nor a version nor a modification time, the
 * document is still indexed but the revision is stamped with this run's clock, so
 * it is re-read next time instead of being reported unchanged — the safe
 * direction. A stale hit is a citation to text that no longer exists; a redundant
 * read is only a read.
 *
 * **Known limit of this probe, and the two ways out.** An `index-store` revision is
 * canonicalized from `md5`/`version` only, while the stored `parserVersion` lives in
 * its own column and is compared on upsert, not by `hasDocument` (which takes no
 * parser argument and exposes no getter for it). A bump of `KB_PARSER_VERSION` is
 * therefore *invisible* to this probe: unchanged documents keep their old cut until
 * the index is rebuilt. `force: true` is the per-run escape hatch — it skips the
 * probe, re-reads the bytes and marks the write `rewrite` so the store cannot take
 * its own no-op path either (see `index-store.mjs` `upsertDocument`); that is how an
 * old index gets its `bodies` rows back instead of staying token soup.
 *
 * ## `backfill` is a third question, and it is the one that can finish
 * `hasDocument` compares a provider revision; it cannot see that a row's **readable
 * body** is missing (`bodies` is a later table, and those rows carry a revision that
 * never moved). So a repair run built on `force` re-reads the *same* prefix of the
 * corpus on every call: with a byte ceiling below the whole space, each call stops at
 * the same file, `unchanged` stays 0 and the index never advances — measured on a
 * real space as `documents 1799 / bodies 543`, forever.
 *
 * `backfill: true` asks the other question (`index.hasBody(id)`), so a document that
 * already has a body counts as `unchanged` **without being re-read**, and every call
 * spends its budget on documents that still need one. Repeated calls therefore walk
 * forward and terminate. It is deliberately a *separate* option from `force`, which
 * keeps its old meaning (unconditional re-read) for rebuilds and debugging; when
 * `force` is set it wins and `backfill` is not consulted.
 *
 * ## Narrowing a run to a few files
 * `onlyFileNames` is a `Set` of file **display names**: when it is given, every other
 * file the walk meets is not even considered (it is never downloaded, extracted or
 * counted). It exists for `kb_index({ paths })`, where the caller named a handful of
 * documents out of a space and the crawl still has to start from a *directory* —
 * `(startParentId, onlyFileNames)` together are "only these files in that folder".
 * Both it and `force` default to "off", so an existing caller's run is unchanged.
 *
 * ## Two water levels, one meaning
 * `maxFiles` and `maxBytes` bound a run so an ingest can never be unbounded work
 * or unbounded memory. Both are checked *before* the next file is read, so
 * hitting one stops the run with `truncated: true` and a `stopReason` of
 * `'max-files'` / `'max-bytes'`. `bytesRead` counts the bytes this run actually
 * decoded (capped per file at the text ceiling), which is what makes the byte
 * level a real bound rather than a property of what the provider claims. One
 * file may overshoot the byte level — the check is "do not start another read",
 * not a mid-read abort — and that overshoot is bounded by the 2 MiB ceiling.
 *
 * `maxFiles` counts documents *accounted for* (freshly indexed **and** already
 * unchanged), not downloads: a resumed run over an unchanged corpus must be
 * allowed to cover the same 500 documents as the first run, and coverage is what
 * the number is for. A file that is skipped (unsupported kind) costs nothing and
 * does not consume the document budget.
 *
 * ## Cancellation is not a partial success
 * `signal` is checked before every candidate, before every read and after every
 * await, and an abort **throws** (`signal.reason`, or an `AbortError`) — it never
 * returns a shortened result a caller could mistake for a complete one. An
 * ingest stopped by its own budgets is different: it *does* return, with
 * `truncated: true`, because the caller asked for those bounds.
 *
 * ## The address travels beside the entry, never inside it
 * A cloud-disk entry carries no `dirId`, but every read needs one: the provider
 * locates a file by the directory it was *listed in*. `walkGroupDisk` already
 * knows that id — it reports it as the callback's `parentId` — so the candidate
 * keeps `{ item, dirId }` and the address is handed to the index at upsert.
 * Deliberately a second field rather than a property added to `item`: `item` is
 * the raw provider record that `readFile(item)` receives, and writing a field
 * into it would be inventing a provider shape that the transport owner also
 * inspects. Without this the walker's knowledge died at the callback and every
 * body-only hit on a nested file was searchable but unopenable.
 */

/** The default bounds of one ingest run. */
export const KB_INGEST_LIMITS = Object.freeze({
  // 一轮最多认领多少个文件。500 统计的是**枚举到的文件**，而每次抓取都从头重走，预算几乎
  // 全花在已索引的文件上——实测每轮只新增二三十篇，看起来像"快抓完了"。真正的护栏是
  // 页请求数与限流退避（都已放宽/保留），这里放到 5000，让一轮能覆盖整棵树。
  maxFiles: 5000,
  maxBytes: 256 * 1024 * 1024,
  // 与云盘 lister 的上限保持一致：实测这个空间比 6 层深，默认 6 会让 347 个文件
  // 永远进不了索引，而 `stopReason` 仍报 max-depth——看起来像抓完了。
  maxDepth: 40,
});

/** The failure vocabulary of this module. */
export const KB_INGEST_ERROR_CODES = Object.freeze([
  'KB_INGEST_INVALID_ARGUMENT',
  'KB_INGEST_READ_FAILED',
  'KB_INGEST_EXTRACT_FAILED',
  'KB_INGEST_INDEX_FAILED',
]);

const ERROR_MESSAGES = Object.freeze({
  KB_INGEST_INVALID_ARGUMENT: 'The ingest arguments are invalid.',
  KB_INGEST_READ_FAILED: 'The document bytes could not be read.',
  KB_INGEST_EXTRACT_FAILED: 'The document text could not be extracted.',
  KB_INGEST_INDEX_FAILED: 'The extracted document could not be stored in the index.',
});

/** A failure with a stable, non-secret code; messages never carry corpus text. */
export class KbIngestError extends Error {
  #code;
  #reason;

  constructor(code, reason, message) {
    if (!KB_INGEST_ERROR_CODES.includes(code)) {
      throw new TypeError(`Unknown knowledge ingest error code: ${String(code)}`);
    }
    super(typeof message === 'string' && message ? message : ERROR_MESSAGES[code]);
    this.name = 'KbIngestError';
    this.#code = code;
    this.#reason = typeof reason === 'string' && reason ? reason.slice(0, 240) : null;
  }

  get code() { return this.#code; }

  get reason() { return this.#reason; }

  toJSON() {
    return { name: 'KbIngestError', code: this.#code, reason: this.#reason, message: ERROR_MESSAGES[this.#code] };
  }
}

function invalidArgument(reason, message) {
  return new KbIngestError('KB_INGEST_INVALID_ARGUMENT', reason, message);
}

/**
 * Abort check with the same contract as `group-disk-lister.mjs` /`knowledge.mjs`:
 * throw the caller's own reason when it has one, so a caller's `AbortController`
 * reason survives the trip through this module.
 *
 * @param {AbortSignal} [signal]
 */
function throwIfAborted(signal) {
  if (!signal || signal.aborted !== true) return;
  const reason = signal.reason;
  if (reason !== undefined && reason !== null) throw reason;
  const error = new Error('The knowledge ingest was aborted.');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

function requireFunction(value, field) {
  if (typeof value !== 'function') {
    throw invalidArgument(`missing-${field}`, `${field} must be a function.`);
  }
}

function requireIndex(index) {
  if (index === null || typeof index !== 'object') {
    throw invalidArgument('missing-index', 'A knowledge index handle is required.');
  }
  for (const method of ['upsertDocument', 'hasDocument']) {
    if (typeof index[method] !== 'function') {
      throw invalidArgument(`invalid-index-${method}`, `The knowledge index must expose ${method}().`);
    }
  }
}

/** A single-line, bounded identifier out of a provider id. */
function identifierOf(value, field) {
  let text;
  if (typeof value === 'string') {
    text = value.trim();
  } else if (Number.isSafeInteger(value) && value >= 0) {
    text = String(value);
  } else {
    text = '';
  }
  if (!text || text.length > 128) {
    throw invalidArgument(`invalid-${field}`, `${field} must be a non-empty id of at most 128 characters.`);
  }
  return text;
}

/**
 * Normalize the `root` argument.
 *
 * Both spellings a caller plausibly has are accepted: the bare space id, or a
 * `{ groupId, startParentId }` address (a directory-scoped Grant starts at a
 * subdirectory, exactly as `walkGroupDisk` allows). Nothing is defaulted from the
 * signed-in account: the space id is the caller's to state.
 *
 * @param {string|number|{groupId?: string|number, id?: string|number,
 *   startParentId?: string|number, dirId?: string|number}} root
 * @returns {{groupId: string, startParentId: string|undefined}}
 */
function rootOf(root) {
  if (root === null || root === undefined) {
    throw invalidArgument('missing-root', 'A group space root is required.');
  }
  if (typeof root === 'string' || typeof root === 'number') {
    return { groupId: identifierOf(root, 'root'), startParentId: undefined };
  }
  if (typeof root !== 'object' || Array.isArray(root)) {
    throw invalidArgument('invalid-root', 'The root must be a group space id or an object carrying groupId.');
  }
  const groupId = identifierOf(root.groupId ?? root.id, 'root.groupId');
  const startRaw = root.startParentId ?? root.dirId;
  const startParentId = startRaw === undefined || startRaw === null
    ? undefined
    : identifierOf(startRaw, 'root.startParentId');
  return { groupId, startParentId };
}

/** Merge and validate the run bounds. */
function limitsOf(limits) {
  const merged = { ...KB_INGEST_LIMITS, ...(limits === null || limits === undefined ? {} : limits) };
  const { maxFiles, maxBytes, maxDepth } = merged;
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) {
    throw invalidArgument('invalid-max-files', 'maxFiles must be a positive safe integer.');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw invalidArgument('invalid-max-bytes', 'maxBytes must be a non-negative safe integer.');
  }
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > GROUP_DISK_LIMITS.maxDepth) {
    throw invalidArgument(
      'invalid-max-depth',
      `maxDepth must be an integer between 0 and ${GROUP_DISK_LIMITS.maxDepth}.`,
    );
  }
  return { maxFiles, maxBytes, maxDepth };
}

/**
 * Build the revision of one file from whatever the lister reports.
 *
 * Precedence `md5` → `version` → `modifiedAt` → this run's stamp. The first three
 * are the provider's own identity for the bytes and are stable across runs, which
 * is what makes the resume probe work. `fileMd5` is by far the usual case (the
 * lister normalizes it to 32 lower-case hex characters).
 *
 * @param {object} item
 * @param {string} runStamp used only when the provider offers no revision at all
 * @returns {{md5?: string, version?: string|number, parserVersion: number}}
 */
function revisionOf(item, runStamp) {
  const revision = {};
  const md5 = typeof item.fileMd5 === 'string' && item.fileMd5 !== '' ? item.fileMd5 : null;
  if (md5 !== null) revision.md5 = md5;
  const version = item.version ?? item.modifiedAt;
  if (version !== undefined && version !== null && version !== '') {
    revision.version = version;
  }
  if (revision.md5 === undefined && revision.version === undefined) revision.version = runStamp;
  revision.parserVersion = KB_PARSER_VERSION;
  return revision;
}

/**
 * Read at most `length` bytes from the start of a local file.
 *
 * The read length is `min(size, ceiling + 1)`: one byte past the ceiling so the
 * extractor can *prove* truncation instead of assuming it, and no more, so a
 * 100 MB attachment costs a 2 MiB read.
 *
 * @param {string} path
 * @returns {Promise<Buffer>}
 */
async function readPrefix(path) {
  const { maxTextBytes } = KB_EXTRACT_LIMITS;
  const info = await statFile(path);
  const length = Math.min(info.size, maxTextBytes + 1);
  if (length <= 0) return Buffer.alloc(0);
  const handle = await openFile(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const result = await handle.read(buffer, 0, length, 0);
    return result.bytesRead === length ? buffer : buffer.subarray(0, result.bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Normalize what `readFile` answered into a byte view.
 *
 * The accepted shapes are the ones a Node reader naturally produces plus the one
 * the cloud service hands back (`artifact.path`). Anything else fails this file
 * with `KB_INGEST_READ_FAILED` rather than guessing.
 *
 * @param {unknown} value
 * @returns {Promise<Uint8Array>}
 */
async function bytesOf(value) {
  if (value === null || value === undefined) {
    throw new KbIngestError('KB_INGEST_READ_FAILED', 'no-bytes');
  }
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return toByteView(value);
  }
  if (typeof value === 'object') {
    if (value.bytes !== undefined && value.bytes !== null) return bytesOf(value.bytes);
    if (typeof value.path === 'string' && value.path !== '') return readPrefix(value.path);
  }
  throw new KbIngestError('KB_INGEST_READ_FAILED', 'unsupported-read-result');
}

function failureOf(item, stage, error) {
  const code = typeof error?.code === 'string' ? error.code.slice(0, 120) : `KB_INGEST_${stage.toUpperCase()}_FAILED`;
  const reason = typeof error?.reason === 'string' ? error.reason.slice(0, 240) : null;
  return {
    id: typeof item?.id === 'string' ? item.id : String(item?.id ?? ''),
    name: typeof item?.name === 'string' ? item.name : '',
    stage,
    code,
    reason,
  };
}

/**
 * 限流不是失败：它是"慢一点"。云盘对连续下载有明显节流，第一版抓取不加退避，结果
 * 一次抓取里 950 条 `RATE_LIMITED`、`documents` 一个没涨——读取全部被拒，字节数为 0。
 *
 * 退避策略刻意保守：只对 `RATE_LIMITED` 重试，最多 3 次，间隔 400ms / 1200ms，并尊重
 * 中止信号。别的错误（不存在、无权限、SCOPE_NOT_GRANTED）立刻失败——重试它们只是把
 * "确定性拒绝"拖成三倍耗时。
 */
const RATE_LIMIT_RETRY_DELAYS = Object.freeze([400, 1200]);

function isRateLimited(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const reason = typeof error?.reason === 'string' ? error.reason : '';
  return code === 'RATE_LIMITED' || reason === 'rate-limited' || reason === 'RATE_LIMITED';
}

function delay(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      if (signal !== undefined) signal.removeEventListener?.('abort', onAbort);
      resolvePromise(undefined);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
    };
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function readWithBackoff(readFile, item, options, signal) {
  let attempt = 0;
  for (;;) {
    try {
      return await readFile(item, options);
    } catch (error) {
      if (!isRateLimited(error) || attempt >= RATE_LIMIT_RETRY_DELAYS.length) throw error;
      await delay(RATE_LIMIT_RETRY_DELAYS[attempt], signal);
      attempt += 1;
    }
  }
}

/**
 * The provider directory from a walker callback context, or `undefined`.
 *
 * `walkGroupDisk` always reports `parentId` (the space root's own id for a
 * root-level file), so `undefined` here can only come from a foreign walker. It
 * stays `undefined` rather than becoming `''`-means-root: the index treats an
 * omitted address as "keep what is stored", which is the safe direction, while a
 * substituted root would point a nested file at the wrong directory.
 *
 * @param {{parentId?: unknown, depth?: unknown}|undefined} context
 * @returns {string|undefined}
 */
function directoryIdOf(context) {
  const value = context?.parentId;
  if (typeof value === 'string') return value === '' ? undefined : value;
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

/**
 * Walk one group space and feed every text document into the local index.
 *
 * @param {object} options
 * @param {string|number|object} options.root the group space (or `{ groupId, startParentId }`)
 * @param {(body: object) => Promise<object>} options.fetchGroupList page transport
 * @param {string|number} options.createdByUsn the **space creator's** USN
 * @param {(item: object, context?: {maxBytes: number}) =>
 *   (Promise<Uint8Array|ArrayBuffer|{bytes: unknown}|{path: string}>|Uint8Array|{bytes: unknown}|{path: string})} options.readFile
 * @param {{upsertDocument: Function, hasDocument: Function}} options.index
 *   an `openKbIndex` handle
 * @param {(input: object) => object} [options.extract] defaults to `extractText`
 * @param {(item: object) => boolean} [options.admit] which file names this Host can turn
 *   into text; defaults to the bundled text whitelist (`isIndexableName`)
 * @param {(item: object) => number} [options.readLimitOf] how many bytes to read for one
 *   file; defaults to the 2 MiB text ceiling, which is wrong for a zip container
 * @param {{maxFiles?: number, maxBytes?: number, maxDepth?: number}} [options.limits]
 * @param {Set<string>} [options.onlyFileNames] read only these file display names;
 *   omitted means every file the walk meets
 * @param {boolean} [options.force] skip the `hasDocument` probe and push the write
 *   through the store's no-op fast path (a genuine re-read; defaults to `false`)
 * @param {boolean} [options.backfill] re-read **only** the documents whose readable
 *   body (`bodies` row) is missing; a document that already has one is counted as
 *   `unchanged` and not re-read (defaults to `false`)
 * @param {AbortSignal} [options.signal]
 * @param {() => number} [options.now] injected clock (epoch ms)
 * @returns {Promise<{documents: number, filesSeen: number, bytesRead: number,
 *   skipped: {unsupported: number, tooLarge: number, unchanged: number},
 *   truncated: boolean, stopReason: string|null, failures: object[]}>}
 */
export async function ingestKnowledgeRoot({
  root,
  fetchGroupList,
  createdByUsn,
  readFile,
  index,
  extract = extractText,
  admit = null,
  readLimitOf = null,
  limits = KB_INGEST_LIMITS,
  onlyFileNames,
  force,
  backfill,
  signal,
  now = Date.now,
} = {}) {
  const target = rootOf(root);
  requireFunction(fetchGroupList, 'fetchGroupList');
  requireFunction(readFile, 'readFile');
  requireFunction(extract, 'extract');
  if (admit !== null && typeof admit !== 'function') throw invalidArgument('invalid-admit', 'admit must be a function.');
  if (readLimitOf !== null && typeof readLimitOf !== 'function') {
    throw invalidArgument('invalid-read-limit', 'readLimitOf must be a function.');
  }
  if (onlyFileNames !== undefined && onlyFileNames !== null && !(onlyFileNames instanceof Set)) {
    throw invalidArgument('invalid-only-file-names', 'onlyFileNames must be a Set of file names.');
  }
  if (force !== undefined && force !== null && typeof force !== 'boolean') {
    throw invalidArgument('invalid-force', 'force must be a boolean.');
  }
  if (backfill !== undefined && backfill !== null && typeof backfill !== 'boolean') {
    throw invalidArgument('invalid-backfill', 'backfill must be a boolean.');
  }
  // `null` and `undefined` both mean "no name filter". An empty Set is *not* the same
  // thing: it means "no file matches", which is a legitimate and cheap answer.
  const wantedNames = onlyFileNames instanceof Set ? onlyFileNames : null;
  const forced = force === true;
  const backfilling = backfill === true;
  const readLimitFor = typeof readLimitOf === 'function'
    ? (item) => readLimitOf(item)
    : () => KB_EXTRACT_LIMITS.maxTextBytes;
  requireIndex(index);
  if (typeof now !== 'function') throw invalidArgument('invalid-now', 'now must be a function.');
  const budget = limitsOf(limits);
  throwIfAborted(signal);

  const stamp = now();
  if (!Number.isSafeInteger(stamp) || stamp < 0) {
    throw invalidArgument('invalid-now', 'now() must return a non-negative safe integer of epoch milliseconds.');
  }
  // Only used for a file the provider gave no revision at all; a value that moves
  // every run is exactly what makes such a file be re-read instead of going stale.
  const runStamp = `unpinned-${stamp}`;

  // Phase 1 — enumerate. The walker's own budgets (pages, depth, requests) bound
  // this, and its failures are surfaced rather than swallowed.
  const candidates = [];
  let filesSeen = 0;
  const walk = await walkGroupDisk({
    fetchGroupList,
    groupId: target.groupId,
    createdByUsn,
    maxDepth: budget.maxDepth,
    signal,
    startParentId: target.startParentId,
    onItem(item, context) {
      // Directories are the walker's business; only files become documents. This
      // is a filter, not a decision about kind: an unreadable kind is counted as
      // `unsupported` during phase 2, where the caller can see it.
      if (!item || item.isDirectory === true) return;
      filesSeen += 1;
      // A name filter is applied here, before the candidate is even kept: a run
      // narrowed to three files must not pay a page of memory (or a `maxFiles` slot)
      // for the other five hundred. `filesSeen` still counts them because that number
      // describes what the walk met, not what this run chose to read.
      if (wantedNames !== null && !wantedNames.has(item.name)) return;
      // The directory is kept *beside* the entry (see the module note) and is the
      // only place it can be learned without a second walk: the listing that
      // produced this entry named its `parentId` in the request that fetched it.
      candidates.push({ item, dirId: directoryIdOf(context) });
    },
  });
  throwIfAborted(signal);

  // Phase 2 — read, extract, store. Every failure is per file: the loop records it
  // and continues, because "one attachment is a PDF" must not cost the rest.
  const failures = walk.failures.map((failure) => ({
    id: typeof failure?.parentId === 'string' ? failure.parentId : String(failure?.parentId ?? ''),
    name: '',
    stage: 'walk',
    code: typeof failure?.code === 'string' ? failure.code : 'UNKNOWN',
    reason: typeof failure?.reason === 'string' ? failure.reason : null,
  }));

  const skipped = { unsupported: 0, tooLarge: 0, unchanged: 0 };
  let documents = 0;
  let bytesRead = 0;
  let truncated = walk.truncated === true;
  let stopReason = truncated ? (walk.stopReason ?? null) : null;

  for (const candidate of candidates) {
    const item = candidate.item;
    throwIfAborted(signal);
    if (documents >= budget.maxFiles) {
      truncated = true;
      stopReason = stopReason ?? 'max-files';
      break;
    }
    if (bytesRead >= budget.maxBytes) {
      truncated = true;
      stopReason = stopReason ?? 'max-bytes';
      break;
    }

    // A kind that cannot be turned into text is refused before the download: the
    // predicate is the same one the extractor applies, so a `.zip` is never read just to
    // be skipped. `admit` is the caller's answer to "can this Host extract this kind" —
    // with an external extractor configured it also admits docx/pptx/xlsx/pdf/images,
    // and without one it stays the bundled text whitelist (so an unconfigured Host keeps
    // reporting a truthful `unsupported` count instead of 1226 failures).
    const admitted = typeof admit === 'function' ? admit(item) === true : isIndexableName(item.name);
    if (!admitted) {
      skipped.unsupported += 1;
      continue;
    }

    const revision = revisionOf(item, runStamp);
    // 两个探针，二选一，**不是叠加**——顺序就是语义：
    //
    // 1. `force` —— 调用方说"库里存着的那份是错的"，所以 provider 的 revision 与已存
    //    的正文都不许用来跳过这次读。这是调试/重建用的旧含义，**不得**改。
    // 2. 否则：`backfill` 在且索引真的能回答时用**回填探针**（`bodies` 行在不在），
    //    其余情况才退回原来的续跑探针（`hasDocument`，比 revision）。
    //
    // 为什么是二选一而不是"先问正文、再问 revision"：`hasDocument` 对缺正文的文档
    // 一定答「已索引」（行在，revision 也没动），把它留在回填路径里就等于一篇都不读
    // ——那正是真机上的缺陷本身。注入的假件可能只有 `hasDocument`/`upsertDocument`，
    // 所以这里按 `typeof` 降级：没有 `hasBody` 时退回续跑探针，而不是直接抛。
    if (!forced) {
      if (backfilling && typeof index.hasBody === 'function') {
        if (index.hasBody(item.id) === true) {
          skipped.unchanged += 1;
          documents += 1;
          continue;
        }
        // 缺正文：落到下面的读取。绝不能在这里再问 `hasDocument`。
      } else if (index.hasDocument({ documentId: item.id, revision }) === true) {
        skipped.unchanged += 1;
        documents += 1;
        continue;
      }
    }

    let bytes;
    try {
      // 读入上限：纯文本按 2 MiB 的正文上限读，二进制容器（docx/xlsx/pdf）必须整份读，
      // 否则解出来的只会是损坏的 zip。`readLimitOf` 是调用方对这个事实的回答。
      bytes = await bytesOf(await readWithBackoff(readFile, item, { maxBytes: readLimitFor(item) }, signal));
    } catch (error) {
      throwIfAborted(signal);
      failures.push(failureOf(item, 'read', error));
      continue;
    }
    throwIfAborted(signal);
    // Counted as what this run decoded, capped like the extractor caps it, so the
    // byte level measures real work rather than a provider's claim.
    bytesRead += Math.min(bytes.byteLength, KB_EXTRACT_LIMITS.maxTextBytes);

    let extracted;
    try {
      // `await` covers both shapes: the bundled text extractor is synchronous and an
      // external one is not, and the loop is already async.
      extracted = await extract({ name: item.name, mimeType: item.mimeType, bytes });
    } catch (error) {
      throwIfAborted(signal);
      failures.push(failureOf(item, 'extract', error));
      continue;
    }
    if (extracted === null || typeof extracted !== 'object' || extracted.ok !== true) {
      if (extracted?.code === KB_EXTRACT_UNSUPPORTED_KIND) {
        skipped.unsupported += 1;
        // 「不支持」是宿主的准入判断，不是一次失败，所以只计桶。
      } else if (extracted?.code === 'KB_EXTRACT_EXTRACTOR_FAILED' && extracted?.reason === 'input-too-large') {
        skipped.tooLarge += 1;
      } else {
        // 其余拒绝**必须进 failures**，否则排障时只看到一个 `tooLarge` 数字，而原因
        // （超时 / 桥崩 / 编码）全被抹平——实测就是这样：492 份文件提取失败，却没有任何
        // 一条告诉我为什么。code 保留提取器给的稳定码，reason 保留它给的短原因。
        failures.push({
          id: typeof item?.id === 'string' ? item.id : String(item?.id ?? ''),
          name: typeof item?.name === 'string' ? item.name : '',
          stage: 'extract',
          code: typeof extracted?.code === 'string' ? extracted.code.slice(0, 120) : 'KB_INGEST_EXTRACT_FAILED',
          reason: typeof extracted?.reason === 'string' ? extracted.reason.slice(0, 240) : null,
        });
      }
      continue;
    }
    // `extracted.truncated` (a file whose tail was dropped at the 2 MiB ceiling) is
    // deliberately not folded into `skipped`: the document *is* indexed and *is*
    // searchable, so counting it as skipped would understate coverage. It stays a
    // per-extraction flag, and a caller that needs the count passes an `extract`
    // wrapper that records it — this result keeps exactly the documented shape.

    try {
      index.upsertDocument({
        documentId: item.id,
        revision,
        title: item.name,
        path: typeof item.path === 'string' && item.path !== '' ? item.path : '',
        // The directory this file was listed in; `undefined` when a foreign walker
        // reported none, which the index reads as "keep the stored address".
        dirId: candidate.dirId,
        text: extracted.text,
        parserVersion: KB_PARSER_VERSION,
        // The store's second guard: its `(revision, parserVersion)` no-op path would
        // otherwise throw this fresh text away, which is exactly the repair `force`
        // was asked to perform.
        //
        // `backfill` needs it for the *same* reason, and forgetting it is a silent
        // half-fix: the document it re-reads has an unchanged revision (that is why
        // the resume probe would have skipped it) and a current parserVersion, so the
        // store's fast path would accept the write as "nothing changed" and never
        // touch `bodies` — the re-download would cost bytes and leave the index
        // exactly as unreadable as before. Asserted by "bodies 严格增长" in
        // `test/kb-ingest.test.mjs`.
        ...(forced || backfilling ? { rewrite: true } : {}),
      });
    } catch (error) {
      throwIfAborted(signal);
      failures.push(failureOf(item, 'index', error));
      continue;
    }
    documents += 1;
  }

  return {
    documents,
    filesSeen,
    bytesRead,
    skipped,
    truncated,
    stopReason,
    failures,
  };
}
