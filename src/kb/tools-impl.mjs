/**
 * The business half of `kb_search` / `kb_read` / `kb_index`.
 *
 * `./tools.mjs` owns *whether* a call may run — visibility, refusal, the re-check
 * in the body — and takes the two bodies as injected functions. This file is the
 * thing it delegates to, so it owns the two questions a tool body actually
 * answers: **which hits may a model see**, and **may this citation still be read**.
 *
 * Every collaborator is injected (`searchKnowledge`, `readIndex`, `runIndex`,
 * `authorizedGroupIds`, `decode`, `verdict`, `readKnowledge`, the clock). That is
 * partly so this file can be exercised without a Host and partly because the call
 * sites live in modules that are being rewritten in parallel: a body that reached
 * for a module global would make two files change together.
 *
 * Two measured facts shape the search side:
 *
 * 1. **The provider does not scope a search.** `docs/knowledge-base/p0-search-endpoint.md`
 *    §3-Q3 measured `disk:searchIndex` returning the *same* 16 hits for
 *    `parentId:-2`, `parentId:"750780"` and `parentId:"517025"`, and the hits
 *    belonged to four different group spaces. `parentId` is an ignored parameter,
 *    not a range filter (DESIGN §7.1/§10 item 2; the summary line is
 *    `parentIdHonored = "ignored"`). Delegating scope to the request would
 *    therefore hand a model the file names of spaces it was never granted.
 * 2. **A dropped hit is not a hint.** An out-of-scope entry is removed *here*: not
 *    in the list, not counted in the hit count, not reflected in coverage, and its
 *    `fileName` never becomes a string in the conversation. "Tell the model not to
 *    look" is not a policy — by then the name is already in its context.
 *
 * The read side is the other half of the same argument: a citation token proves
 * *authorship*, not *currentness* (DESIGN §7.2), so `kb_read` re-verifies
 * (`decode` → `parserVersion` → `verdict`) before a byte of the body is fetched.
 */

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

/** No hit may reach the model as an empty success; this is the named outcome. */
export const KB_NO_EVIDENCE = 'NO_EVIDENCE';

/**
 * A citation whose `revision.parserVersion` is absent is refused, not repaired.
 *
 * DESIGN §7.4 step 1: `parserVersion` is optional at mint time (so a token can be
 * produced before the index knows which parser built the body) but **required** at
 * consume time. Accepting a token without it would make "forgot to carry the
 * parser version" indistinguishable from "same parser as before", and a parser
 * upgrade (a repaired PDF text layer is the canonical example) would then silently
 * reuse old evidence.
 */
export const CITATION_MISSING_PARSER_VERSION = 'CITATION_MISSING_PARSER_VERSION';

const KB_INVALID_ARGUMENT = 'KB_INVALID_ARGUMENT';
const KB_SCOPE_UNAVAILABLE = 'KB_SCOPE_UNAVAILABLE';
const KB_UPSTREAM_INVALID = 'KB_UPSTREAM_INVALID';
const KB_READ_EMPTY = 'KB_READ_EMPTY';

/**
 * The named refusal of a **session scope that cannot be honoured**.
 *
 * The `/kb spaces …` selection is a host-side narrowing, not a model argument, so a
 * call can legitimately arrive with a selection that authorizes nothing (every chosen
 * space was revoked, or the model asked for a root outside the selection). Answering
 * that as `NO_EVIDENCE` would say "the corpus has no match", which is false; this code
 * says "nothing was searched, and here is why". It never widens the search — an empty
 * intersection must not degrade to "all authorized roots".
 */
export const KB_SELECTION_UNAVAILABLE = 'KB_SELECTION_UNAVAILABLE';

/**
 * A `documentId` read was asked for where no resolver exists.
 *
 * `citationId` is the token the *Host* holds; the model only sees a `documentId`
 * (`../kb/tools.mjs` strips the token from the model-visible text), so reading the
 * current body of a hit goes through `readLatest`. That resolver performs the
 * authorization re-check on the live cloud, so it can only be injected by the Host;
 * a body that guessed at a document would be an authorization bypass. Missing
 * resolver is therefore a named refusal, never a best-effort read.
 */
export const KB_READ_LATEST_UNAVAILABLE = 'KB_READ_LATEST_UNAVAILABLE';

/**
 * A `kb_index({ paths })` path the local index does not know.
 *
 * `paths` is the one argument whose value a *model* composes from what it was
 * shown (a hit's `path`), so it can legitimately be stale, hand-edited or wrong.
 * The refusal is therefore named rather than silent: indexing the whole space
 * instead would spend hundreds of requests on a request to repair one file, and a
 * quietly empty result would read as "that file is already fine". The message
 * carries a count and at most three samples — never a resolved cloud id, because
 * the whole point of the resolution is that the id is the Host's knowledge, not
 * the model's.
 */
export const KB_INDEX_PATH_UNKNOWN = 'KB_INDEX_PATH_UNKNOWN';

/** The codes this file raises itself. Passthrough codes are listed below. */
export const KB_IMPL_ERROR_CODES = Object.freeze([
  KB_NO_EVIDENCE,
  KB_SELECTION_UNAVAILABLE,
  CITATION_MISSING_PARSER_VERSION,
  KB_INVALID_ARGUMENT,
  KB_SCOPE_UNAVAILABLE,
  KB_UPSTREAM_INVALID,
  KB_READ_EMPTY,
  KB_READ_LATEST_UNAVAILABLE,
  KB_INDEX_PATH_UNKNOWN,
]);

/** DESIGN §7.3/§9: three states, and `true` is never the default. */
export const KB_COVERAGE_VALUES = Object.freeze([true, false, 'unknown']);

/** `limit` follows the tool schema: default 6 (DESIGN §7.3). */
export const KB_SEARCH_LIMIT_DEFAULT = 6;

/**
 * How long a `kb_search` waits for the **cloud** metadata pass by default.
 *
 * The local FTS mirror answers in milliseconds (measured 1–13 ms over the 137k-chunk
 * index), while the provider walk behind the metadata pass is an HTTP round trip that
 * took ~30 s per call in the field. Waiting for it on every search turned a single
 * question into a 22-minute turn, so the default is a bounded wait: past the budget the
 * local hits are returned and `coverage.complete` stays `'unknown'` — never `true` —
 * which is the honest reading of "the corpus was not re-consulted". A caller that needs
 * the live pass asks for it explicitly with `live: true`.
 */
export const KB_SEARCH_LIVE_BUDGET_MS = 2_000;

/**
 * Retired: how long a search the local mirror already answered used to wait for the
 * cloud pass.
 *
 * Kept only so a caller that imported it keeps compiling; `createKbSearch` no longer
 * reads it. Field measurement of the build that used it (grace = 300 ms) showed the
 * wait was pure cost — local-hit calls took 352–416 ms warm and 1 278 ms cold, and the
 * walk cannot be cancelled, so the 300 ms window never made a call cheaper than simply
 * not starting the walk. The local pass now decides first (see `createKbSearch`), and
 * `live: true` is the only path that consults the provider when the mirror answered.
 *
 * @deprecated the search path never waits on a cancelable-looking timer; kept only so
 * a caller that imported it keeps compiling.
 */
export const KB_SEARCH_LIVE_GRACE_MS = 300;

/** Unique sentinel: `undefined` is a legal envelope value, so the race needs its own. */
const KB_SEARCH_BUDGET_EXPIRED = Symbol('kb-search-budget-expired');
export const KB_SEARCH_LIMIT_MAX = 50;

/** DESIGN §8: 摘录 ≤ 4KB, `kb_read` 单次正文 ≤ `maxChars` (default 6KB, safe top 13KB, 转义后 ≤ 13KB). */
export const KB_EXCERPT_MAX_CHARS = 4_096;
/**
 * 默认一次 `kb_read` 取多少字。
 *
 * 现场测量（三轮真实会话的 `kb_read` 结果与落盘文件对照）：13 618 字的工具结果**没有**
 * 触发 spill，49 931 字的结果触发了——框架把完整结果落盘，模型只拿到首尾 + 文件路径，
 * 于是又多走一步去二次读。6 000 字远低于实测的 13 618 字上界，留足余量给 JSON 包装与
 * 中文 token 估算。
 */
export const KB_READ_DEFAULT_MAX_CHARS = 6_000;
/**
 * 一次 `kb_read` 正文的**安全上限**：无论 `maxChars` 传多大，模型拿到的正文都不超过它。
 *
 * 取值依据与默认值同源、同一台机器同一条路径的实测：13 618 字的工具结果**没有**落盘，
 * 49 931 字的落盘了。取 13 000 = 低于实测安全线 13 618，并留约 600 字给结果外壳
 * （documentId / textLength / title / revision 等字段）的 JSON 开销。
 *
 * 上限之所以必须是**硬的**：0.7.32 上两个会话的模型都自己显式传了大值
 * （`maxChars: 60000` 与 `120000`），拿到 49 931 字，照样落盘——默认值拦不住一个
 * "知道自己想要更多"的调用方，只有工具层拒绝给出更大的单次正文才拦得住。要读更多正文
 * 不是加大这个数，而是用 `offset` 分段（每段 ≤ 本上限）。
 */
export const KB_READ_SAFE_MAX_CHARS = 13_000;
/**
 * 一次 `kb_read` 正文在**落盘判定**里的安全长度：正文在 JSON 字符串里**转义之后**的长度上限。
 *
 * 为什么字符上限不够（verifier 在 0.7.32 + `KB_READ_SAFE_MAX_CHARS` 上实测出的漏洞）：框架
 * 落盘看的是渲染后的 JSON 文本长度，而 `JSON.stringify` 会把 `"`、`\\`、换行、制表符各写
 * 成两个字符、把其它控制符写成 `\u00XX` 六个。一篇 13 000 字**全是引号**的正文，渲染后是
 * 26 204 字符 —— 字符上限 13 000 完全拦不住，照样落盘。CJK 正文基本 1:1，所以第一版
 * （13 261 字符的 payload）没暴露这一点；xlsx/docx 导出的文本里引号、反斜杠、换行很常见。
 *
 * 取值与字符上限同源：同一台机器、同一条落盘路径实测 13 618 字不落盘 / 49 931 字落盘。
 * 取 13 000，把约 600 字的余量留给结果外壳（documentId / textLength / title / revision
 * 等字段，实测约 263 字）。两个上限是**与**关系：页长 ≤ 字符上限，且转义后 ≤ 本上限，
 * 超了就继续缩短正文（见 `readWindowOf`），绝不抛错。
 */
export const KB_READ_SPILL_SAFE_CHARS = 13_000;
/**
 * 内部真上限：一次读取最多从存储/下载里取回多少字（分段读的取回窗口也受它约束）。
 *
 * 不是对外可达的正文上限——对外是 {@link KB_READ_SAFE_MAX_CHARS}。保留它是因为读取本身
 * 需要一个上界（下载、SQLite 正文拷贝都不能无界），但那个上界与"给模型多少"是两件事。
 */
export const KB_READ_MAX_CHARS = 120_000;

/** Same bound `index-store.mjs` uses, so a query accepted here is indexable. */
const KB_QUERY_MAX_CHARS = 1_024;

/**
 * The one route a card row may link to: `GET /plugins/ecpan-kb/open/:citationId`
 * (`./open.mjs:47`). Spelled out rather than imported so this module keeps its
 * "every collaborator is injected, no sibling import" property.
 */
const OPEN_ROUTE_PREFIX = '/plugins/ecpan-kb/open/';

const CITATION_ID_MAX_CHARS = 8_192;
const IDENTIFIER_MAX_CHARS = 512;
const PATH_MAX_CHARS = 1_024;
const TITLE_MAX_CHARS = 512;
const ROOTS_MAX = 20;
const LINK_MAX_CHARS = 4_096;

/** No token, title or path may smuggle a header break or a log line break. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/** A stable code: upper snake case, short enough to log. */
const STABLE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/u;

/**
 * Root ids the provider can be asked to list, and the two forms that name a group.
 * `knowledgeRootId()` is the producer (`knowledge.mjs:30-41`), so parsing it back
 * is reading a format this repository defines, not guessing at a provider field.
 */
const GROUP_DISK_ROOT = /^group-disk-([0-9]{1,32})(?:-[0-9A-Za-z]{1,128})?$/u;
const IM_GROUP_ROOT = /^group-([0-9]{1,32})(?:-[0-9A-Za-z]{1,128})?$/u;

/**
 * Kinds that are scoped by a group. A hit that claims one of these but carries no
 * resolvable group id cannot be proven authorized, so it is dropped rather than
 * assumed to be in scope (see `scopeIdsAllow`).
 */
const GROUP_SCOPED_KINDS = Object.freeze([
  'group',
  'group-file',
  'group-file-dir',
  'group-space',
  'group-disk',
  'group-disk-file',
]);

const ERROR_MESSAGES = Object.freeze({
  [KB_NO_EVIDENCE]: '在已授权范围内没有找到可引用的内容（这是"本次未命中"，不是"不存在"）。',
  [KB_SELECTION_UNAVAILABLE]:
    '本会话限定的检索空间没有可搜索的内容：选中的空间已撤销或不在授权内，因此本次没有检索任何空间（不会放宽为搜索全部空间）。',
  [CITATION_MISSING_PARSER_VERSION]:
    '引用缺少 revision.parserVersion：解析器版本不明的旧引用一律拒绝（fail-closed）。',
  [KB_INVALID_ARGUMENT]: 'kb 工具参数不合法。',
  [KB_SCOPE_UNAVAILABLE]: '授权空间白名单读取失败，检索拒绝执行。',
  [KB_UPSTREAM_INVALID]: '检索/读取依赖返回了不可用的结果形状。',
  [KB_READ_EMPTY]: '该引用没有可返回的正文。',
  [KB_READ_LATEST_UNAVAILABLE]: 'Host 未提供按 documentId 读取最新版本的能力（该能力必须由 Host 注入，用于重验授权）。',
  [KB_INDEX_PATH_UNKNOWN]:
    'paths 里有本地索引不认识的路径：只有 kb_search 命中过的 path 才能定向重建。先用增量模式把索引建起来，再挑命中里的 path。',
});

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * A refusal raised by a tool body.
 *
 * `code` is stable and safe to log, and `details` carries only values this module
 * produced (a coverage object, a count) — never a signed address or a token, so an
 * error that is rendered, logged or audited cannot disclose a document. `reason` is
 * a short fixed diagnostic for the Host, the same convention `decodeCitation` uses.
 *
 * `message` is normally omitted, and the fixed text per code then applies. The one
 * exception is a refusal whose *diagnostic* has to be countable — a
 * `KB_INDEX_PATH_UNKNOWN` answer must say how many paths failed and show a few, or
 * the caller cannot fix its own input. The rule for that override is narrow and
 * enforced by its only producer ({@link kbIndexPathsUnknown}): numbers plus strings
 * the caller itself passed in (`paths`), never provider text, a resolved id, a title
 * or a byte of the corpus.
 *
 * The constructor checks the **shape** of a code, not membership in
 * {@link KB_IMPL_ERROR_CODES}: decode failures (`CITATION_MALFORMED`,
 * `CITATION_EXPIRED`, …) and verdict failures (`SCOPE_NOT_GRANTED`,
 * `GRANT_ACCOUNT_CHANGED`) belong to `citation.mjs` and the verifier. Re-vetting
 * somebody else's vocabulary here would turn their stable code into a `TypeError`
 * at the worst possible moment, which is why only this file's own codes are listed.
 */
export class KbToolImplError extends Error {
  #code;

  #reason;

  #details;

  constructor(code, reason, details, message) {
    if (typeof code !== 'string' || !STABLE_CODE.test(code)) {
      throw new TypeError(`Unknown kb tool impl error code: ${String(code)}`);
    }
    super(typeof message === 'string' && message ? message : (ERROR_MESSAGES[code] ?? code));
    this.name = 'KbToolImplError';
    this.#code = code;
    this.#reason = typeof reason === 'string' && reason ? reason : undefined;
    this.#details = isObjectLike(details) ? Object.freeze({ ...details }) : undefined;
  }

  get code() { return this.#code; }

  get reason() { return this.#reason; }

  get details() { return this.#details; }

  toJSON() {
    return {
      name: 'KbToolImplError',
      code: this.#code,
      ...(this.#reason === undefined ? {} : { reason: this.#reason }),
      ...(this.#details === undefined ? {} : { details: this.#details }),
      // `this.message`, not the table: a refusal built with an explicit diagnostic
      // (`KB_INDEX_PATH_UNKNOWN` carries a count) must survive serialization intact.
      message: this.message,
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Small shared helpers                                                        */
/* -------------------------------------------------------------------------- */

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function assertFunction(value, field) {
  if (typeof value !== 'function') {
    throw new TypeError(`kb tool impl requires ${field} to be a function`);
  }
}

/** A one-line bounded string, or `undefined`. Never a coerced `[object Object]`. */
function textOf(value, max = IDENTIFIER_MAX_CHARS) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > max) return undefined;
  if (CONTROL_CHARACTER.test(text)) return undefined;
  return text;
}

/** A cloud id may arrive as a number (the provider does it) or as a string. */
function idOf(value, max = IDENTIFIER_MAX_CHARS) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return textOf(value, max);
}

/** The stable code of anything thrown, without trusting its shape. */
function codeOf(error, fallback = KB_UPSTREAM_INVALID) {
  const code = error?.code;
  if (typeof code === 'string' && STABLE_CODE.test(code)) return code;
  return fallback;
}

function noEvidence(details) {
  return new KbToolImplError(KB_NO_EVIDENCE, 'no-authorized-hit', details);
}

/* -------------------------------------------------------------------------- */
/* kb_search                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Normalize one group id for comparison: the provider, the Grant and the config
 * disagree about the `g` prefix and about number-vs-string, so both sides of the
 * allowlist comparison go through this function. Only the documented `g` form is
 * stripped (`config.mjs` does the same); everything else stays opaque.
 */
function normalizeGroupId(value) {
  let text;
  if (Number.isSafeInteger(value) && value >= 0) text = String(value);
  else if (typeof value === 'string') text = value.trim();
  else return undefined;
  if (!text || text.length > 128 || CONTROL_CHARACTER.test(text)) return undefined;
  if (/^[gG][0-9]{1,64}$/u.test(text)) text = text.slice(1);
  return text;
}

/** A space id recoverable from a root id this repository minted, if any. */
function groupIdFromRootId(rootId) {
  if (typeof rootId !== 'string') return undefined;
  const disk = GROUP_DISK_ROOT.exec(rootId);
  if (disk) return disk[1];
  const im = IM_GROUP_ROOT.exec(rootId);
  if (im) return im[1];
  return undefined;
}

function isGroupScoped(kind, rootId) {
  if (typeof kind === 'string' && GROUP_SCOPED_KINDS.includes(kind)) return true;
  if (typeof rootId !== 'string') return false;
  return rootId.startsWith('group-');
}

/**
 * Every group id this hit *claims*, whether it says so or only implies it
 * through the root it came from.
 *
 * All of them must be authorized. A hit that names an authorized group in one
 * field and an unauthorized one in another is contradictory, and a contradiction
 * is not evidence: dropping it costs a hit, keeping it costs a disclosure.
 */
function scopeIdsOf(raw, rootId) {
  const ids = new Set();
  const add = (value) => {
    const id = normalizeGroupId(value);
    if (id !== undefined) ids.add(id);
  };
  add(raw?.groupId);
  add(raw?.resource?.groupId);
  add(groupIdFromRootId(rootId));
  add(groupIdFromRootId(raw?.resource?.rootId));
  return ids;
}

/**
 * Is this hit inside the granted scope?
 *
 * Fail-closed twice: an explicitly named but ungranted group drops the hit, and a
 * group-scoped hit whose group cannot be determined at all drops too ("we could
 * not check it" must never read as "it matched" — the same rule
 * `citationMatches` follows).
 */
function scopeIdsAllow(scopeIds, scope, groupScoped) {
  for (const id of scopeIds) {
    if (!scope.has(id)) return false;
  }
  if (scopeIds.size === 0 && groupScoped) return false;
  return true;
}

/** Read the allowlist. An unreadable allowlist is a refusal, never "allow all". */
function readScope(authorizedGroupIds) {
  let listed;
  try {
    listed = authorizedGroupIds();
  } catch (error) {
    throw new KbToolImplError(KB_SCOPE_UNAVAILABLE, 'allowlist-threw', { cause: codeOf(error) });
  }
  if (!Array.isArray(listed)) {
    throw new KbToolImplError(KB_SCOPE_UNAVAILABLE, 'allowlist-not-an-array');
  }
  const scope = new Set();
  for (const entry of listed) {
    const id = normalizeGroupId(entry);
    if (id !== undefined) scope.add(id);
  }
  return scope;
}

function queryOf(value) {
  if (typeof value !== 'string') throw new KbToolImplError(KB_INVALID_ARGUMENT, 'query-not-a-string');
  const text = value.trim();
  if (!text) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'query-empty');
  if (text.length > KB_QUERY_MAX_CHARS) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'query-too-long');
  if (CONTROL_CHARACTER.test(value)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'query-control-character');
  return text;
}

function rootIdsOf(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'rootIds-not-an-array');
  const ids = [];
  for (const entry of value) {
    const id = textOf(entry);
    if (id === undefined) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'rootIds-entry-not-a-root-id');
    if (!ids.includes(id)) ids.push(id);
  }
  // An explicitly empty list means "no constraint": the roots a call may reach are
  // decided by the Grant inside the caller, never by this argument.
  return ids.length > 0 ? Object.freeze(ids) : undefined;
}

/**
 * The **session scope** the Host resolved for this call, or `undefined` for "no
 * narrowing".
 *
 * The scope is not a tool argument: the model cannot ask for it and cannot widen it.
 * It comes from the `/kb spaces` fold in the Session log (`./state.mjs`), which is the
 * only reason this function takes a *context* rather than the model's arguments. A
 * Host that wires no `rootsFor` keeps the previous behaviour (every authorized root),
 * which is exactly "no narrowing".
 */
function selectionOf(rootsFor, context) {
  if (typeof rootsFor !== 'function') return undefined;
  const value = rootsFor(context);
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'selection-not-an-array');
  const ids = [];
  for (const entry of value) {
    const id = textOf(entry);
    if (id === undefined) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'selection-entry-not-a-root-id');
    if (!ids.includes(id)) ids.push(id);
  }
  return ids.length > 0 ? Object.freeze(ids) : undefined;
}

/**
 * The roots one call may actually reach: the model's request intersected with the
 * session scope.
 *
 * The direction is the security property. A model may narrow within the selection but
 * can never widen past it, and an intersection that becomes empty is returned as an
 * empty array (the caller refuses) rather than as `undefined`, because `undefined`
 * means "no constraint" and would silently turn "search these two spaces" into
 * "search everything authorized".
 */
function narrowRoots(requested, selection) {
  if (selection === undefined) return requested;
  if (requested === undefined) return selection;
  return Object.freeze(requested.filter((id) => selection.includes(id)));
}

function limitOf(value) {
  if (value === undefined || value === null) return KB_SEARCH_LIMIT_DEFAULT;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'limit-not-a-positive-integer');
  }
  return Math.min(value, KB_SEARCH_LIMIT_MAX);
}

/**
 * The two scan controls the tool schema declares (`./tools.mjs:141-142`).
 *
 * They describe how far the *metadata* pass may walk, so this body does not
 * implement them — it validates them and forwards them, because silently ignoring
 * a documented parameter would make the published schema a lie (`maxDepth: 1`
 * would then behave like `maxDepth: 6`). The pass that owns the walk also owns the
 * clamp; inventing a second ceiling here would be two policies for one knob.
 */
function scanControlsOf(args) {
  const controls = {};
  for (const field of ['maxDepth', 'maxItemsPerRoot']) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new KbToolImplError(KB_INVALID_ARGUMENT, `${field}-not-a-positive-integer`);
    }
    controls[field] = value;
  }
  return controls;
}

/**
 * `strictFreshness` is the one search control this body *can* honour, because it is
 * a filter over its own result set (DESIGN §7.4: "或按参数 strictFreshness:true 直接剔除").
 *
 * Strict means **proven fresh**, not "not known to be stale": a hit without an
 * `evidenceState` (a local-index hit, which is a mirror of the last walk) has no
 * freshness proof and is dropped too. The default keeps it and lets the label speak,
 * which is the reviewed behaviour ("摘录仍然返回但禁止作为当前答案的证据").
 */
function strictFreshnessOf(value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'strictFreshness-not-a-boolean');
  }
  return value;
}

/**
 * `live` asks the search to wait for the cloud metadata pass instead of bounding it.
 *
 * Default `false`: bounded wait (KB_SEARCH_LIVE_BUDGET_MS). A search that answered from
 * the local mirror in milliseconds must not spend half a minute on an HTTP walk nobody
 * asked for; a caller that wants the live corpus says so.
 */
function liveOf(value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'live-not-a-boolean');
  }
  return value;
}

/**
 * Build the model-visible hit from an untrusted one.
 *
 * Deliberately an **allowlist**: `{ documentId, citationId, rootId, kind, groupId,
 * dirId, diskType, title, path, resource, fileSize, fileMd5, version, modifiedAt,
 * evidenceState, bodyIndexed, excerpt, snippet, score, source }` and nothing else.
 * DESIGN §10 item 2 keeps `rootUsn`/`creatorUsn`, `groupToken`, signed addresses and
 * local absolute paths out of a result; a spread of the provider object would put
 * each of them one field away from the prompt.
 *
 * @returns {object|null} `null` when the hit has no stable identity — an uncitable
 *   hit cannot be handed to a model, because `kb_read` would have nothing to take.
 */
function normalizeHit(raw) {
  if (!isObjectLike(raw)) return null;
  const documentId = idOf(raw.documentId) ?? idOf(raw.resource?.id) ?? idOf(raw.appFileId) ?? idOf(raw.fileId);
  if (documentId === undefined) return null;

  const rootId = idOf(raw.rootId) ?? idOf(raw.resource?.rootId);
  const kind = idOf(raw.kind) ?? idOf(raw.resource?.kind);
  const scopeIds = scopeIdsOf(raw, rootId);
  const hit = { documentId };

  const title = textOf(raw.title, TITLE_MAX_CHARS) ?? textOf(raw.fileName, TITLE_MAX_CHARS) ?? textOf(raw.name, TITLE_MAX_CHARS);
  if (title !== undefined) hit.title = title;
  const path = textOf(raw.path, PATH_MAX_CHARS) ?? textOf(raw.parentPath, PATH_MAX_CHARS);
  if (path !== undefined) hit.path = path;
  const citationId = textOf(raw.citationId, CITATION_ID_MAX_CHARS);
  if (citationId !== undefined) hit.citationId = citationId;
  if (rootId !== undefined) hit.rootId = rootId;
  if (kind !== undefined) hit.kind = kind;
  const dirId = idOf(raw.dirId) ?? idOf(raw.resource?.dirId);
  if (dirId !== undefined) hit.dirId = dirId;
  // Prefer the id the provider stated over one inferred from the root id; both are
  // authorized here, because `scopeIdsAllow` already required that of all of them.
  const groupId = normalizeGroupId(raw.groupId) ?? normalizeGroupId(raw.resource?.groupId) ?? [...scopeIds][0];
  if (groupId !== undefined) hit.groupId = groupId;
  if (Number.isSafeInteger(raw.diskType) && raw.diskType >= 0) hit.diskType = raw.diskType;

  if (kind !== undefined) {
    const resource = { kind, id: idOf(raw.resource?.id) ?? idOf(raw.appFileId) ?? idOf(raw.fileId) ?? documentId };
    if (groupId !== undefined) resource.groupId = groupId;
    if (dirId !== undefined) resource.dirId = dirId;
    if (Number.isSafeInteger(raw.diskType) && raw.diskType >= 0) resource.diskType = raw.diskType;
    hit.resource = resource;
  }

  if (Number.isSafeInteger(raw.fileSize) && raw.fileSize >= 0) hit.fileSize = raw.fileSize;
  const md5 = textOf(raw.fileMd5, 128);
  if (md5 !== undefined) hit.fileMd5 = md5;
  if (Number.isSafeInteger(raw.version) && raw.version >= 0) hit.version = raw.version;
  else {
    const version = textOf(raw.version, 128);
    if (version !== undefined) hit.version = version;
  }
  if (Number.isSafeInteger(raw.modifiedAt) && raw.modifiedAt >= 0) hit.modifiedAt = raw.modifiedAt;
  if (raw.evidenceState === 'fresh' || raw.evidenceState === 'stale') hit.evidenceState = raw.evidenceState;
  if (typeof raw.bodyIndexed === 'boolean') hit.bodyIndexed = raw.bodyIndexed;
  // `excerpt` and `snippet` are two different facts and must stay two fields:
  // - `excerpt` is the card-sized preview cut from the document **head** (200 chars);
  // - `snippet` is the raw text **around the match** (`./snippet.mjs`, up to
  //   `KB_SNIPPET_MAX_CHARS` = 1 200).
  // The old fallback (`raw.excerpt ?? raw.snippet`) silently replaced the located
  // window with the head preview whenever both were present, which is exactly the
  // field bug that made `kb_search` unable to show an answer buried in a long
  // workbook: the model saw the first sheet and had to `kb_read` the whole file.
  const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt : undefined;
  const snippet = typeof raw.snippet === 'string' ? raw.snippet : undefined;
  if (excerpt !== undefined) {
    hit.excerpt = excerpt.length > KB_EXCERPT_MAX_CHARS ? excerpt.slice(0, KB_EXCERPT_MAX_CHARS) : excerpt;
  } else if (snippet !== undefined) {
    // No card-sized preview at all: the located window is the only preview this hit
    // has, and the Client card reads `excerpt`. Keeping it here costs nothing and
    // stops a body hit from rendering an empty card.
    hit.excerpt = snippet.length > KB_EXCERPT_MAX_CHARS ? snippet.slice(0, KB_EXCERPT_MAX_CHARS) : snippet;
  }
  if (snippet !== undefined) {
    hit.snippet = snippet.length > KB_EXCERPT_MAX_CHARS ? snippet.slice(0, KB_EXCERPT_MAX_CHARS) : snippet;
    // "窗口外还有内容"是 snippet 自己的事实，必须原样带上：模型据此决定是直接
    // 引用，还是这个表格确实被截短了。
    if (raw.snippetTruncated === true) hit.snippetTruncated = true;
  }
  hit.score = Number.isFinite(raw.score) ? raw.score : 0;

  return { hit, scopeIds, groupScoped: isGroupScoped(kind, rootId) };
}

/**
 * Fold a second hit for the same document into the first.
 *
 * The two passes produce incomparable scores (BM25 over the local index vs. the
 * provider's own ordering), so this file never re-ranks across sources — it keeps
 * the first-seen position, takes the **higher** score, and lets the later hit fill
 * in fields the earlier one did not have. Metadata arrives first on purpose: it is
 * the pass that carries `citationId` and `evidenceState`, which a body hit cannot.
 */
function mergeHit(existing, incoming) {
  if (incoming.score > existing.score) existing.score = incoming.score;
  for (const [key, value] of Object.entries(incoming)) {
    if (existing[key] === undefined) existing[key] = value;
  }
}

/**
 * Root ids from the metadata pass, bounded, de-duplicated, and **scoped**.
 *
 * A root id names a space (`group-disk-<groupId>`), so an unauthorized space must
 * not get to name itself in a result either: it is the same disclosure as a file
 * name, one level up. Roots this file cannot parse are kept only when they are not
 * group-scoped, which is the same fail-closed rule the hits follow.
 */
function rootsOf(raw, scope) {
  if (!Array.isArray(raw)) return undefined;
  const roots = [];
  for (const entry of raw) {
    const value = typeof entry === 'string' ? entry : entry?.rootId;
    const rootId = textOf(value, 256);
    if (rootId === undefined || roots.includes(rootId)) continue;
    const groupId = groupIdFromRootId(rootId);
    if (groupId === undefined) {
      if (rootId.startsWith('group-')) continue; // unprovable scope is not authorized scope
    } else if (!scope.has(groupId)) continue;
    roots.push(rootId);
    if (roots.length >= ROOTS_MAX) break;
  }
  return roots.length > 0 ? Object.freeze(roots) : undefined;
}

/**
 * Coverage of the answer as a whole.
 *
 * `true` is only ever *repeated*, never invented, and it has two vetoes:
 *
 * 1. **A group root was covered.** The group-space endpoints have no completeness
 *    cursor (`recordCount`/`pageCount` describe one folder's page), so a fully
 *    walked space is still `'unknown'` — the verdict `scanGroupDiskRoot` already
 *    reaches internally (DESIGN §9: "群空间遍历完 → coverage.complete='unknown'").
 *    This is a guard, not a re-derivation: a caller that optimistically upgraded
 *    the value cannot make this file agree with it.
 * 2. **The body pass failed.** Losing the local index narrows recall; claiming
 *    complete while a corpus was never consulted would be the same lie in the
 *    other direction.
 */
function coverageOf(rawCoverage, roots, bodyIndex, liveState) {
  const source = isObjectLike(rawCoverage) ? rawCoverage : {};
  let complete = source.complete;
  if (!KB_COVERAGE_VALUES.includes(complete)) complete = 'unknown';
  if (complete === true) {
    const coveredGroupRoot = Array.isArray(roots)
      && roots.some((rootId) => typeof rootId === 'string' && rootId.startsWith('group-'));
    if (coveredGroupRoot || bodyIndex?.ok !== true) complete = 'unknown';
  }
  // A bounded wait that expired means the corpus was NOT re-consulted: `complete`
  // may not stay `true` (that would claim a live scan that never finished), and the
  // caller must be able to see why the answer came back fast.
  if (liveState === 'timed-out') complete = 'unknown';
  const coverage = { complete };
  if (liveState !== undefined) coverage.live = liveState === 'waited';
  if (Number.isSafeInteger(source.scannedCount) && source.scannedCount >= 0) {
    coverage.scannedCount = source.scannedCount;
  }
  // Failures are reduced to their **stable codes** before they reach the model:
  // "one root failed" is the diagnostic a caller needs, while a failure's
  // `resource.id` is a space identifier that must not become a visible field (the
  // same rule the hit allowlist follows). One code per failure keeps the count
  // exact, which is all the card renders ("N 组根读取失败").
  if (Array.isArray(source.failures) && source.failures.length > 0) {
    coverage.failures = source.failures.slice(0, 1_000).map((failure) => {
      const code = failure?.code;
      return typeof code === 'string' && STABLE_CODE.test(code) ? code : KB_UPSTREAM_INVALID;
    });
  }
  return coverage;
}

/**
 * The Host-built open route for one citation token.
 *
 * A hit never carries a URL: the only address a session may hold is the
 * auth-required route that re-verifies the Grant on every click (DESIGN §7.5), so
 * the Host derives it here from the token it just minted. The token is encoded as
 * one path segment — a token can contain neither `/` nor anything that escapes the
 * route — and a hit without a token yields no `href` at all, which is what makes
 * the card render plain text instead of a link that would 404.
 *
 * @param {unknown} citationId
 * @returns {string|undefined}
 */
function openHrefOf(citationId) {
  const token = textOf(citationId, CITATION_ID_MAX_CHARS);
  if (token === undefined) return undefined;
  return `${OPEN_ROUTE_PREFIX}${encodeURIComponent(token)}`;
}

/**
 * One card row for a hit — the render contract, not a second copy of the result.
 *
 * Only the fields a card draws are carried. `href` is the Host-built route (the
 * hit itself still holds the token, never an address), and `score`/`excerpt` are
 * what the card needs to rank and preview without re-reading the whole result.
 *
 * @param {object} hit a normalized hit (already scoped and allowlisted)
 * @returns {object}
 */
function presentationHitOf(hit) {
  const row = {};
  if (hit.title !== undefined) row.title = hit.title;
  if (hit.path !== undefined) row.path = hit.path;
  if (hit.citationId !== undefined) row.citationId = hit.citationId;
  const href = openHrefOf(hit.citationId);
  if (href !== undefined) row.href = href;
  row.score = Number.isFinite(hit.score) ? hit.score : 0;
  if (hit.excerpt !== undefined) row.excerpt = hit.excerpt;
  if (hit.evidenceState !== undefined) row.evidenceState = hit.evidenceState;
  return row;
}

/**
 * Coverage as the card shows it — a projection of the value's own `coverage`.
 *
 * `failures` is already a list of stable codes by the time it is here
 * (`coverageOf` reduces it), so this only normalizes the two numbers and keeps the
 * optional list. It never invents a failure and never upgrades `complete`.
 *
 * @param {unknown} coverage the value's coverage block
 * @returns {{complete: true|false|'unknown', scannedCount: number, failures?: string[]}}
 */
function presentationCoverageOf(coverage) {
  const source = isObjectLike(coverage) ? coverage : {};
  const output = {
    complete: KB_COVERAGE_VALUES.includes(source.complete) ? source.complete : 'unknown',
    scannedCount: Number.isSafeInteger(source.scannedCount) && source.scannedCount >= 0
      ? source.scannedCount
      : 0,
  };
  if (Array.isArray(source.failures) && source.failures.length > 0) {
    output.failures = source.failures
      .slice(0, 1_000)
      .map((code) => (typeof code === 'string' && STABLE_CODE.test(code) ? code : KB_UPSTREAM_INVALID));
  }
  return output;
}

/**
 * The presentation meta for one tool result — the **`output.presentationMeta`**
 * hook's implementation (`./tools.mjs` `KB_OUTPUT`).
 *
 * It is a pure function of the tool's own return value, and that is the point: the
 * kernel persists this object on the tool result node (`block.meta`) for the Client
 * card, while `render()` prints only the value. So no UI field is duplicated into
 * the model-visible text — `href` in particular exists **only** here, because a
 * session must never hold a link it could be tricked into trusting (`./open.mjs`).
 *
 * Two shapes, because the two tools answer two different questions:
 * - `kb_search` → `{ hits, coverage }` (the hits that survived filtering).
 * - `kb_read`   → `{ document, truncated }` (one body: title/path/revision head).
 *
 * @param {unknown} value a tool result value (`kb_search`'s hit list envelope or
 *   `kb_read`'s flat document body)
 * @returns {object|undefined} `undefined` for anything else, so the hook never
 *   fabricates meta for a shape it does not own
 */
export function kbPresentationMeta(value) {
  if (!isObjectLike(value)) return undefined;

  if (Array.isArray(value.hits)) {
    return Object.freeze({
      hits: Object.freeze(value.hits.filter(isObjectLike).map(presentationHitOf)),
      coverage: Object.freeze(presentationCoverageOf(value.coverage)),
    });
  }

  // A document read is recognized by its body, not by its token: a
  // `documentId` + `mode:'latest'` read has no `citationId` at all (the Host builds
  // the open route from a token only when it has one).
  const looksLikeDocument = value.citationId !== undefined
    || typeof value.text === 'string'
    || Number.isSafeInteger(value.textLength);
  if (!looksLikeDocument) return undefined;

  // `kb_read`: a card that reused the hit shape would print 「没有命中」 for a
  // successful read. The body itself is deliberately left out — the card shows a
  // head (title/path/revision) plus a truncation notice, never a second copy of up
  // to 40KB of text.
  const document = {};
  const citationId = textOf(value.citationId, CITATION_ID_MAX_CHARS);
  if (citationId !== undefined) document.citationId = citationId;
  const documentId = textOf(value.documentId, IDENTIFIER_MAX_CHARS);
  if (documentId !== undefined) document.documentId = documentId;
  const title = textOf(value.title, TITLE_MAX_CHARS);
  if (title !== undefined) document.title = title;
  const path = textOf(value.path, PATH_MAX_CHARS);
  if (path !== undefined) document.path = path;
  const revision = revisionOf(value.revision);
  if (revision !== undefined) document.revision = revision;
  // The one address a session may hold, and it is built here — never copied out of
  // the value (the value's `url` is model-visible and deliberately not a link).
  const href = openHrefOf(citationId);
  if (href !== undefined) document.href = href;
  return Object.freeze({
    document: Object.freeze(document),
    truncated: value.truncated === true,
  });
}

/**
 * The fields a tool result may put in front of the model — an **allowlist**.
 *
 * The direction is the contract. A denylist only states what someone remembered to
 * name, so every *future* result field would default to **visible**: the one failure
 * this boundary exists to prevent is a newly added field quietly reaching a prompt.
 * With an allowlist an unnamed field is invisible until somebody adds it here on
 * purpose, and the failure mode becomes "a field the model wanted is missing" —
 * loud, reviewable, and fixed by one line.
 *
 * The eight answer fields the reviewed contract starts from — `documentId`, `title`,
 * `path`, `evidenceState`, `excerpt`, `coverage`, `truncated`, `document` — are what
 * a caller acts on, and they cannot stand alone: the envelope that carries them
 * (`hits`, `query`, `roots`, …) and `kb_read`'s body (`text`, `textLength`,
 * `maxChars`, and the paging fields `offset`/`returnedChars`/`hasMore`/`nextOffset`)
 * are the same answer. The two bodies already publish exactly the
 * evidence a model may reason over — `normalizeHit` is itself an allowlist — so this
 * list is complete on purpose: it names every field the two tools are allowed to
 * publish, at every nesting depth, and nothing else.
 *
 * Deliberately absent:
 * - `citationId` — the signed handle the card needs and a model must never hold;
 * - `score` — already expressed by the result order (this file does not re-rank
 *   across sources), so the number adds nothing a model can act on;
 * - `href` — the Host-built open route, UI only;
 * - `url`/`linkWithheld` — the read body's stable-link verdict; a signed address is
 *   never model-visible (`stableLinkOf`);
 * - `pageIconPath`/`pageIcon` — pure decoration.
 *
 * @type {readonly string[]}
 */
export const MODEL_VISIBLE_FIELDS = Object.freeze([
  // The eight reviewed answer fields.
  'documentId', 'title', 'path', 'evidenceState', 'excerpt', 'coverage', 'truncated', 'document',
  // `kb_search`'s envelope: what was asked, when, and how complete the answer is.
  'query', 'limit', 'rootIds', 'observedAt', 'hits', 'roots', 'bodyIndex',
  // A hit's address (`rootId`/`kind`/`dirId`/`groupId`/`diskType`/`resource`), its
  // revision (`fileSize`/`fileMd5`/`version`/`modifiedAt`, `revision`) and provenance.
  'rootId', 'kind', 'dirId', 'groupId', 'diskType', 'resource', 'id',
  'fileSize', 'fileMd5', 'version', 'revision', 'md5', 'parserVersion',
  'modifiedAt', 'bodyIndexed', 'source',
  // 命中附近原文（`./snippet.mjs`）：定位到就带，定位不到就没有这个字段。
  // `snippetTruncated` 表示窗口之外还有内容（定位窗口被切，或回退成正文头部预览被截断）。
  'snippet', 'snippetTruncated',
  // `kb_read`'s body: the text itself and its paging/truncation accounting.
  // `offset`/`returnedChars`/`hasMore`/`nextOffset` are what make a multi-page read
  // possible at all (the page size is capped, so "read more" means "read the next
  // page"); `notice` is the honest answer when a page cannot be produced (e.g. an
  // `offset` past the end). Leaving any of them off this list would hide exactly the
  // facts this contract exists to publish.
  'text', 'textLength', 'maxChars', 'offset', 'returnedChars', 'hasMore', 'nextOffset', 'notice',
  // `kb_index`'s answer: the chunk it honoured, the per-root crawl receipts
  // (`documents`/`filesSeen`/`bytesRead`/`skipped`/`stopReason`) and whether another
  // call continues the same corpus. Every one of these numbers is the pipeline's.
  'chunk', 'totals', 'continues', 'documents', 'filesSeen', 'bytesRead',
  'skipped', 'stopReason', 'unsupported', 'tooLarge', 'unchanged',
  // `coverage`/`bodyIndex` detail (stable codes only, never a provider message).
  // `live` says whether the cloud pass was actually consulted; the prompt refers to
  // it, and without it in this list the projection silently dropped the one signal a
  // model needs to tell "mirror only" from "corpus re-consulted".
  'complete', 'live', 'scannedCount', 'failures', 'ok', 'code',
]);

/**
 * Project one value onto {@link MODEL_VISIBLE_FIELDS}, recursively.
 *
 * Recursive on purpose: an unknown field nested inside `resource`, `revision` or a
 * hit is the same disclosure as one at the top level. Arrays keep their shape, and
 * `hits` still drops non-objects — a malformed hit becomes inert rather than half
 * rendered.
 */
function modelVisibleProjection(value) {
  if (Array.isArray(value)) return value.map((item) => modelVisibleProjection(item));
  if (!isObjectLike(value)) return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (!MODEL_VISIBLE_FIELDS.includes(key)) continue;
    output[key] = key === 'hits' && Array.isArray(item)
      ? item.filter(isObjectLike).map((hit) => modelVisibleProjection(hit))
      : modelVisibleProjection(item);
  }
  return output;
}

/**
 * The value as the **model** may see it: the same result with every field outside
 * {@link MODEL_VISIBLE_FIELDS} removed from the envelope, from every hit and from
 * every nested object.
 *
 * `KB_OUTPUT.render` prints exactly this, while `presentationMeta(args, value)` gets
 * the untouched value — the hook needs the token to build `href`, and the model must
 * never receive it. Keeping the split in one exported function is what stops the two
 * from drifting: they are projections of the same result, not two copies of it.
 *
 * @param {unknown} value a tool result value
 * @returns {unknown} a copy holding only the allowlisted fields; non-objects and
 *   top-level arrays are returned as-is
 */
export function kbModelView(value) {
  if (!isObjectLike(value) || Array.isArray(value)) return value;
  return modelVisibleProjection(value);
}

/**
 * 把一个结果值规范化成"可无损 JSON 化"的形状。
 *
 * 为什么需要：内核校验工具返回值时必须无损往返（`JSON.parse(JSON.stringify(v))` 与 `v`
 * 深度相等）。上游（web 通道的搜索结果）会出现 `undefined` 属性、`NaN`/`Infinity`、`Date`
 * 或带自定义原型的对象，这些一过这条校验就让**整个工具调用失败**——实测 `kb_search` 就是
 * 以 `value is not lossless JSON` 挂掉的，而索引与命中都正常。把一个畸形字段变成一次
 * "工具不可用"是最差的表现：模型看到的是工具坏了，不是某条数据怪。
 *
 * 规则（保守，不发明数据）：
 * - `undefined` 的对象属性 → **丢弃**（JSON 也表达不了）；
 * - `undefined` 的数组元素 → `null`（保长度、保下标语义）；
 * - `NaN` / `±Infinity` → `null`（JSON 没有这些值）；
 * - `Date` → ISO 字符串；其他带 `toJSON` 的对象 → 其 `toJSON()` 结果；
 * - 其余对象/数组 → 递归复制成普通对象，丢掉自定义原型。
 */
export function toLosslessJson(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'bigint') return String(value);
  if (type !== 'object') return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Array.isArray(value)) return value.map((item) => {
    const converted = toLosslessJson(item);
    return converted === undefined ? null : converted;
  });
  if (typeof value.toJSON === 'function') {
    const converted = toLosslessJson(value.toJSON());
    return converted === undefined ? null : converted;
  }
  const copy = {};
  for (const key of Object.keys(value)) {
    const converted = toLosslessJson(value[key]);
    if (converted !== undefined) copy[key] = converted;
  }
  return copy;
}

/**
 * Build `kb_search`.
 *
 * @param {object} options
 * @param {(input: {query: string, rootIds?: string[], limit: number, maxDepth?: number, maxItemsPerRoot?: number}) => Promise<object>} options.searchKnowledge
 *   the metadata pass (a thin wrapper over `knowledge.search`); must resolve to
 *   `{ hits, coverage, roots }`. The scan controls are forwarded, not applied: the
 *   pass that owns the walk owns the clamp.
 * @param {(input: {rootIds?: string[], query: string, limit: number}) => Promise<object[]>} options.readIndex
 *   the local full-text pass (`index-store.mjs` `search`); resolves to
 *   `[{ documentId, revision, title, path, score }]`. It is started *together with*
 *   the metadata pass and only consumed after it: the two share no input, so the
 *   local read must not queue behind a network walk.
 * @param {() => string[]} options.authorizedGroupIds
 *   the *current* grant whitelist. Read on every call, never cached: revoking a
 *   space must take effect on the next search, not on the next restart.
 * @param {(context: object) => string[] | undefined} [options.rootsFor]
 *   the **session scope** (`/kb spaces`) resolved against the Session behind this
 *   call: the root ids the user limited the knowledge base to, or `undefined` for
 *   "every authorized root". It is host-side input, never a tool argument.
 * @param {() => number} [options.now]
 * @returns {(args: object, context?: object) => Promise<object>}
 *   Accepts `{ query, rootIds?, limit?, maxDepth?, maxItemsPerRoot?, strictFreshness? }`
 *   — exactly the parameters `./tools.mjs` publishes for `kb_search`.
 * @throws {@link KbToolImplError} `NO_EVIDENCE` when nothing survives filtering;
 *   `KB_SELECTION_UNAVAILABLE` when the session scope leaves nothing to search (that
 *   is *not* a miss and must never read as "the corpus has no answer").
 */
export function createKbSearch({
  searchKnowledge, readIndex, authorizedGroupIds, rootsFor, now = Date.now,
} = {}) {
  assertFunction(searchKnowledge, 'searchKnowledge');
  assertFunction(readIndex, 'readIndex');
  assertFunction(authorizedGroupIds, 'authorizedGroupIds');
  assertFunction(now, 'now');
  if (rootsFor !== undefined && typeof rootsFor !== 'function') {
    throw new TypeError('createKbSearch rootsFor must be a function when given');
  }

  return async function kbSearch(args = {}, context = {}) {
    if (!isObjectLike(args)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'arguments-not-an-object');
    const query = queryOf(args.query);
    const rootIds = rootIdsOf(args.rootIds);
    // Read the scope before the request, like the authorization whitelist below: a
    // selection that leaves nothing to search must refuse, not return an empty answer.
    const selection = selectionOf(rootsFor, context);
    const scopedRoots = narrowRoots(rootIds, selection);
    if (Array.isArray(scopedRoots) && scopedRoots.length === 0) {
      throw new KbToolImplError(KB_SELECTION_UNAVAILABLE, 'requested-roots-outside-selection');
    }
    const limit = limitOf(args.limit);
    const scanControls = scanControlsOf(args);
    const strictFreshness = strictFreshnessOf(args.strictFreshness);
    const live = liveOf(args.live);
    // Read before the first request: a search that cannot judge its own results
    // must not make them in the first place.
    const scope = readScope(authorizedGroupIds);

    // ## Why the local pass is awaited *before* the cloud pass is started
    // The cloud walk cannot be cancelled: once `searchKnowledge` has fired its HTTP
    // requests, a short timer only stops *waiting* for them, not the walk itself, and
    // the call still pays the local read plus that wait. Field measurement of a
    // `KB_SEARCH_LIVE_GRACE_MS = 300` build: local-hit calls took 352/355/358/416 ms
    // (first, cold index open: 1 278 ms) while local-miss calls took ~2 050 ms (the
    // full budget). So the "short grace window" was a promise to stop waiting for
    // work that should never have started.
    //
    // The order is now: read the mirror (cheap, decides everything), and only when
    // the mirror has **nothing** does the provider get asked — then with the full
    // budget, because it is the only source. `live: true` is unchanged: it always
    // consults the provider and waits for it.
    const readLocal = () => Promise.resolve()
      .then(() => readIndex({
        rootIds: scopedRoots,
        ...(selection === undefined ? {} : { selection }),
        query,
        limit,
      }))
      // A local failure is captured rather than thrown here: it may be consumed by the
      // metadata outcome below, and an unhandled rejection would crash instead of
      // returning the error the caller used to get.
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));

    /** @type {{hits: object[], roots?: string[], coverage?: object}} */
    let metadata;
    let liveState;
    let bodySettled;
    if (live === true) {
      // Explicit live corpus: both passes run, the provider result is awaited, and
      // its hits merge with the mirror exactly as they always have.
      liveState = 'waited';
      const metadataPass = searchKnowledge({
        query,
        rootIds: scopedRoots,
        ...(selection === undefined ? {} : { selection }),
        limit,
        ...scanControls,
      });
      bodySettled = readLocal();
      metadata = await metadataPass;
    } else {
      const local = await readLocal();
      bodySettled = Promise.resolve(local);
      const localAnswered = local.ok === true
        && Array.isArray(local.value) && local.value.length > 0;
      if (localAnswered) {
        // The mirror answered: the provider is not asked at all. Its hits could only
        // add citations to an answer that is already citable, and that is not worth a
        // 1.2~1.5 s walk per call. The honest way to say "the corpus was not
        // re-consulted" is `live: false` with `complete: 'unknown'` (coverageOf).
        liveState = 'skipped';
        metadata = { hits: [] };
      } else {
        liveState = 'waited';
        const metadataPass = searchKnowledge({
          query,
          rootIds: scopedRoots,
          ...(selection === undefined ? {} : { selection }),
          limit,
          ...scanControls,
        });
        // The cloud pass is bounded (see KB_SEARCH_LIVE_BUDGET_MS): without a local
        // answer it is the only source, but a call must still return. A walk that
        // outlives the budget is reported as `timed-out` (live:false).
        let timer;
        const budget = new Promise((resolve) => {
          timer = setTimeout(() => resolve(KB_SEARCH_BUDGET_EXPIRED), KB_SEARCH_LIVE_BUDGET_MS);
          if (typeof timer?.unref === 'function') timer.unref();
        });
        try {
          metadata = await Promise.race([metadataPass, budget]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (metadata === KB_SEARCH_BUDGET_EXPIRED) {
          // The walk keeps running; its result is not needed and must not surface as
          // an unhandled rejection later.
          Promise.resolve(metadataPass).catch(() => {});
          metadata = { hits: [] };
          liveState = 'timed-out';
        }
      }
    }
    if (!isObjectLike(metadata) || !Array.isArray(metadata.hits)) {
      throw new KbToolImplError(KB_UPSTREAM_INVALID, 'search-knowledge-envelope');
    }

    /** @type {Map<string, object>} insertion order == result order */
    const byDocumentId = new Map();

    function admit(raw, source) {
      const normalized = normalizeHit(raw);
      if (normalized === null) return;
      if (!scopeIdsAllow(normalized.scopeIds, scope, normalized.groupScoped)) return;
      // Dropped before it can be counted, merged or ranked: "not proven fresh" and
      // "stale" are the same answer to `strictFreshness: true`.
      if (strictFreshness && normalized.hit.evidenceState !== 'fresh') return;
      normalized.hit.source = source;
      const existing = byDocumentId.get(normalized.hit.documentId);
      if (existing === undefined) {
        byDocumentId.set(normalized.hit.documentId, normalized.hit);
        return;
      }
      mergeHit(existing, normalized.hit);
      if (existing.source !== source) existing.source = 'metadata';
    }

    for (const raw of metadata.hits) admit(raw, 'metadata');

    // Admitted only now, after every metadata hit: the merge keeps first-seen
    // position and lets a later hit fill blanks only, so admitting a fast local hit
    // earlier would reorder the answer and change which source labels a duplicate.
    let bodyIndex;
    const body = await bodySettled;
    if (body.ok && Array.isArray(body.value)) {
      for (const raw of body.value) admit(raw, 'body');
      bodyIndex = Object.freeze({ ok: true, hits: body.value.length });
    } else {
      // The index is an accelerator over a mirror, not the source of truth: losing
      // it narrows recall, so the answer is still served and the loss is reported.
      // `coverageOf` downgrades completeness for exactly this case. A malformed
      // return is this module's own `KB_UPSTREAM_INVALID`, not the caller's code.
      const error = body.ok ? new KbToolImplError(KB_UPSTREAM_INVALID, 'read-index-return') : body.error;
      bodyIndex = Object.freeze({ ok: false, code: codeOf(error) });
    }

    const roots = rootsOf(metadata.roots, scope);
    const coverage = coverageOf(metadata.coverage, roots, bodyIndex, liveState);
    const matched = [...byDocumentId.values()];
    // Cut *after* filtering: an unauthorized or duplicated hit must not consume one
    // of the slots the caller asked for.
    const hits = matched.slice(0, limit);
    const truncated = matched.length > hits.length;

    if (hits.length === 0) {
      throw noEvidence({ coverage, scannedCount: coverage.scannedCount ?? null });
    }

    return deepFreeze({
      query,
      limit,
      rootIds,
      observedAt: now(),
      hits,
      truncated,
      coverage,
      roots,
      bodyIndex,
    });
  };
}

/* -------------------------------------------------------------------------- */
/* kb_index                                                                    */
/* -------------------------------------------------------------------------- */

/** The default `chunk`: how many new documents one call may add. */
export const KB_INDEX_CHUNK_DEFAULT = 120;

/**
 * The hard ceiling on `chunk`.
 *
 * A crawl is measured in hundreds of provider requests (a listing walk plus one
 * download per text file), so the caller declares how much work one call may do.
 * A value above the ceiling is **refused**, not clamped: a caller that asked for
 * 5 000 and silently got 500 would believe a much larger slice of the corpus was
 * indexed than really was.
 */
export const KB_INDEX_CHUNK_MAX = 500;

function chunkOf(value) {
  if (value === undefined || value === null) return KB_INDEX_CHUNK_DEFAULT;
  if (!Number.isSafeInteger(value) || value < 1 || value > KB_INDEX_CHUNK_MAX) {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'chunk-not-an-integer-in-range');
  }
  return value;
}

/**
 * The two modes `kb_index` accepts, and the reason `mode` is a mode at all.
 *
 * `'incremental'` (default) is today's behaviour: the resume probe skips documents
 * whose `(documentId, revision)` the index already holds. `'full'` skips that probe
 * and forces the write through, which is the only way to repair a document whose
 * provider revision did not change while its *stored* copy is wrong — a body saved
 * as search-token soup before the `bodies` table existed, or a cut made by an older
 * parser. The names are the argument's, and an unknown one is refused rather than
 * read as "incremental": a caller that asked to force a re-read must not get a run
 * that silently does not.
 */
export const KB_INDEX_MODES = Object.freeze(['incremental', 'full']);

function modeOf(value) {
  if (value === undefined || value === null) return 'incremental';
  if (!KB_INDEX_MODES.includes(value)) {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'mode-not-incremental-or-full');
  }
  return value;
}

/**
 * The ceiling on `paths`, for the same reason `chunk` has one.
 *
 * Each path resolves to a directory crawl, so an unbounded list is an unbounded
 * number of provider walks hidden behind one tool call. 200 is far above the real
 * use ("repair these documents I just saw"), and a caller that needs more should
 * narrow with `rootIds` and call again — refusing is clearer than a silent prefix.
 */
export const KB_INDEX_PATHS_MAX = 200;

/**
 * Validate `paths`, or `undefined` when the caller named none.
 *
 * An empty list means "no narrowing", exactly as an empty `rootIds` does: the one
 * reading a caller cannot have meant is "re-index nothing and report success".
 * Values are trimmed and de-duplicated (a path is a lookup key, not a list entry),
 * and a control character is refused because a path is printed into an error
 * message.
 */
function pathsOf(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'paths-not-an-array');
  }
  if (value.length > KB_INDEX_PATHS_MAX) {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'paths-too-many');
  }
  const paths = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new KbToolImplError(KB_INVALID_ARGUMENT, 'paths-entry-not-a-string');
    }
    const path = entry.trim();
    if (path === '' || path.length > PATH_MAX_CHARS) {
      throw new KbToolImplError(KB_INVALID_ARGUMENT, 'paths-entry-not-a-usable-path');
    }
    if (CONTROL_CHARACTER.test(path)) {
      throw new KbToolImplError(KB_INVALID_ARGUMENT, 'paths-entry-control-character');
    }
    if (!paths.includes(path)) paths.push(path);
  }
  return paths.length > 0 ? Object.freeze(paths) : undefined;
}

/**
 * The named refusal of paths the local index does not know.
 *
 * Produced by this module (the owner of the code) and called by the Host, which is
 * the only layer that can resolve a path against an index. `count` and up to three
 * samples are all the message says: a caller needs to recognise its own input, and
 * an id it did not type must never appear, because the resolution that failed is
 * precisely the step that would have produced one.
 *
 * @param {string[]} unknown the paths that could not be resolved
 * @returns {KbToolImplError}
 */
export function kbIndexPathsUnknown(unknown) {
  const list = [];
  for (const entry of Array.isArray(unknown) ? unknown : []) {
    const path = typeof entry === 'string' ? entry.trim() : '';
    if (path === '' || list.includes(path)) continue;
    list.push(path);
  }
  const samples = Object.freeze(list.slice(0, 3));
  const count = list.length;
  const detail = samples.length === 0
    ? ''
    : `（前 ${samples.length} 个：${samples.join('；')}）`;
  return new KbToolImplError(
    KB_INDEX_PATH_UNKNOWN,
    'paths-unknown-to-local-index',
    { count, samples },
    `${ERROR_MESSAGES[KB_INDEX_PATH_UNKNOWN]}本次无法解析 ${count} 个 path${detail}`,
  );
}

/**
 * One counter the pipeline reported, or a named refusal.
 *
 * Deliberately not `?? 0`: a count this file invented would read to a model as
 * "the crawl indexed nothing", which is a different answer from "the crawl did
 * not say". Every number in a `kb_index` result is either reported by the run or
 * the exact sum of reported numbers.
 */
function reportedCount(value, reason) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new KbToolImplError(KB_UPSTREAM_INVALID, reason);
  }
  return value;
}

/** The skip buckets `ingest.mjs` reports; a phone-book of other keys is not forwarded. */
const SKIP_BUCKETS = Object.freeze(['unsupported', 'tooLarge', 'unchanged']);

/**
 * The `skipped` figure(s), forwarded exactly as the pipeline reported them: a
 * plain count for a caller-supplied pipeline, or the ingest helper's
 * `{ unsupported, tooLarge, unchanged }` buckets. Absent stays absent rather than
 * becoming a confident `0`.
 */
function skippedOf(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (!isObjectLike(value)) return undefined;
  const buckets = {};
  for (const field of SKIP_BUCKETS) {
    const count = value[field];
    if (Number.isSafeInteger(count) && count >= 0) buckets[field] = count;
  }
  return Object.keys(buckets).length > 0 ? Object.freeze(buckets) : undefined;
}

/**
 * The stable codes of one root's failures — the same reduction `coverageOf` does
 * for a search's `coverage.failures`.
 *
 * `id` and `name` are a space/file identifier and a file name (`ingest.mjs`
 * `failureOf`), so only the code survives: a failure list is a diagnostic, not a
 * second way to leak a corpus. The list is kept whole (no cap) so it stays
 * consistent with the exact count in `totals.failures`.
 */
function failureCodesOf(value) {
  if (!Array.isArray(value)) {
    throw new KbToolImplError(KB_UPSTREAM_INVALID, 'index-run-result-failures');
  }
  return Object.freeze(value.map((failure) => {
    const code = failure?.code;
    return typeof code === 'string' && STABLE_CODE.test(code) ? code : KB_UPSTREAM_INVALID;
  }));
}

/**
 * 每份失败的**去重原因**（最多 8 条），与 `failures` 的码并列返回。
 *
 * 为什么必须单独留一份：`failures` 为了稳定和体积只保留码，而"503 份文件都是
 * KB_EXTRACT_EXTRACTOR_FAILED"这句话对排障毫无用处——真正要看的是 reason
 * （`BadZipFile` / `UnicodeDecodeError` / `input-too-large` …）。它同样来自我们自己的
 * 提取器、是短枚举串，不含语料、路径或签名。
 */
function failureReasonsOf(value) {
  if (!Array.isArray(value)) return Object.freeze([]);
  const seen = new Set();
  for (const failure of value) {
    const reason = failure?.reason;
    if (typeof reason !== 'string' || reason === '') continue;
    seen.add(reason.slice(0, 80));
    if (seen.size >= 8) break;
  }
  return Object.freeze([...seen]);
}

/**
 * One root's crawl result, in the shape this tool publishes.
 *
 * The input is `src/kb/ingest.mjs`'s own result
 * (`{ documents, filesSeen, bytesRead, skipped, truncated, stopReason, failures }`),
 * which `src/index.mjs` `ingestKnowledgeRootOnce` returns verbatim. Nothing here
 * is re-derived except `skipped` (forwarded) and `failures` (reduced to codes).
 *
 * @throws {@link KbToolImplError} `KB_UPSTREAM_INVALID` when a documented field is
 *   missing or malformed — a shape this file cannot read is not a zero.
 */
function indexedRootOf(entry) {
  if (!isObjectLike(entry)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'index-run-result-entry');
  const rootId = textOf(entry.rootId, 256);
  if (rootId === undefined) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'index-run-result-root-id');
  const result = entry.result;
  if (!isObjectLike(result)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'index-run-result');
  if (typeof result.truncated !== 'boolean') {
    // `continues` is decided by this flag alone, so guessing here would either stop
    // a half-built index or promise work that will never be done.
    throw new KbToolImplError(KB_UPSTREAM_INVALID, 'index-run-result-truncated');
  }
  const skipped = skippedOf(result.skipped);
  const stopReason = result.stopReason === undefined || result.stopReason === null
    ? null
    : textOf(result.stopReason, 128);
  if (stopReason === undefined) {
    throw new KbToolImplError(KB_UPSTREAM_INVALID, 'index-run-result-stop-reason');
  }
  return Object.freeze({
    rootId,
    documents: reportedCount(result.documents, 'index-run-result-documents'),
    filesSeen: reportedCount(result.filesSeen, 'index-run-result-files-seen'),
    bytesRead: reportedCount(result.bytesRead, 'index-run-result-bytes-read'),
    ...(skipped === undefined ? {} : { skipped }),
    truncated: result.truncated,
    stopReason,
    failures: failureCodesOf(result.failures),
    // 与 failures 并列的去重原因：排障时"503 份都是 EXTRACTOR_FAILED"没有信息量，
    // 要看的是 reason（BadZipFile / UnicodeDecodeError / input-too-large …）。
    ...(failureReasonsOf(result.failures).length === 0 ? {} : { failureReasons: failureReasonsOf(result.failures) }),
  });
}

/**
 * Build `kb_index` — the **explicit, bounded, resumable** index trigger.
 *
 * ## Why a tool and not a side effect
 * Filling the index walks an authorized space and downloads every text file in it:
 * hundreds of provider requests. Nothing in this plugin may do that on its own — a
 * crawl started from a search would spend the user's quota and time without being
 * asked, and a Host stuck crawling looks exactly like a broken Host. So the crawl
 * is only ever reached through this tool, with a `chunk` bound and a `continues`
 * flag the caller can act on.
 *
 * ## Contract (the Host must provide `runIndex`)
 * `runIndex({ rootIds, chunk })` resolves to
 * `{ results: [{ rootId, result }] }`, where `result` is `src/kb/ingest.mjs`'s own
 * crawl result: `{ documents, filesSeen, bytesRead, skipped, truncated,
 * stopReason, failures }`. `src/index.mjs`'s `ingestKnowledgeRootOnce` already
 * returns exactly that shape, so a Host wraps it once per requested root. A root
 * that could not be crawled at all belongs in `failures` (or the call throws) —
 * this file never turns a missing root into a silent zero.
 *
 * This file re-shapes nothing it was handed: the counts in the result are the
 * pipeline's own counts, and `totals` is their exact sum.
 *
 * @param {object} options
 * @param {(input: {rootIds?: string[], selection?: string[], chunk: number,
 *   paths?: string[], mode?: 'full'}) => Promise<object>} options.runIndex
 *   the injected crawl entry point (the Host owns grants, transport and the index).
 * @param {(context: object) => string[] | undefined} [options.rootsFor]
 *   the session scope (`/kb spaces`), the same host-side input `kb_search` takes: a
 *   crawl is bounded by it, so "index these two spaces" cannot quietly become "index
 *   every authorized space".
 * @param {() => number} [options.now]
 * @returns {(args: object, context?: object) => Promise<object>}
 *   Accepts `{ rootIds?, chunk?, paths?, mode? }` — exactly the parameters
 *   `./tools.mjs` publishes for `kb_index` — and resolves to
 *   `{ observedAt, chunk, roots, totals, continues }`:
 *   - `roots`: one `{ rootId, documents, filesSeen, bytesRead, skipped, truncated,
 *     stopReason, failures }` per crawled root (`failures` = stable codes);
 *   - `totals`: `{ documents, filesSeen, bytesRead, failures }`, exact sums;
 *   - `continues`: `true` when any root reported `truncated` — calling again with a
 *     fresh `chunk` keeps advancing the same corpus.
 *
 * ## `paths` and `mode`
 * `paths` names the documents to re-index, so `runIndex` receives it **and**
 * `rootIds` when both are given: the paths decide *which files*, `rootIds` still
 * constrains *which spaces* may be walked, and neither is silently dropped (the
 * session selection narrows both). This body cannot resolve a path — only the Host
 * holds the index — so an unresolvable one comes back as the Host's
 * `KB_INDEX_PATH_UNKNOWN` and is re-raised as-is (see the catch below).
 *
 * `mode:'full'` is forwarded as **just** `mode:'full'`. It no longer carries
 * `force:true`: `full` means *backfill* (re-read only the documents still missing a
 * readable body, count the rest as `unchanged`), while `force` still means
 * *unconditional re-read*. Sending both made every call redo the same prefix up to the
 * byte ceiling, so `unchanged` stayed 0 and the index never advanced — the defect this
 * forward is now written around. The default mode writes neither field: sending
 * `mode:'incremental'` on every call would make a default look like a caller's
 * decision.
 */
export function createKbIndex({ runIndex, rootsFor, now = Date.now } = {}) {
  assertFunction(runIndex, 'runIndex');
  assertFunction(now, 'now');
  if (rootsFor !== undefined && typeof rootsFor !== 'function') {
    throw new TypeError('createKbIndex rootsFor must be a function when given');
  }

  return async function kbIndex(args = {}, context = {}) {
    if (!isObjectLike(args)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'arguments-not-an-object');
    const rootIds = rootIdsOf(args.rootIds);
    const chunk = chunkOf(args.chunk);
    const paths = pathsOf(args.paths);
    const mode = modeOf(args.mode);
    const selection = selectionOf(rootsFor, context);
    const scopedRoots = narrowRoots(rootIds, selection);
    if (Array.isArray(scopedRoots) && scopedRoots.length === 0) {
      throw new KbToolImplError(KB_SELECTION_UNAVAILABLE, 'requested-roots-outside-selection');
    }

    let envelope;
    try {
      envelope = await runIndex({
        rootIds: scopedRoots,
        ...(selection === undefined ? {} : { selection }),
        chunk,
        ...(paths === undefined ? {} : { paths }),
        ...(mode === 'full' ? { mode } : {}),
      });
    } catch (error) {
      // The pipeline's stable code is kept (`KB_INGEST_CRAWLER_UNAVAILABLE`,
      // `KB_INDEX_SERVICE_INVALID_ARGUMENT`, …); its message is not, because a
      // provider message can carry a path, an id or a signed address.
      //
      // 但**我们自己的** `KbIndexServiceError` 的 reason 不是 provider 文本，而是一个
      // 写死的枚举（`missing-fetch-group-list` / `missing-group-id` / …）。把它丢掉等于
      // 让人只看到 `KB_INGEST_CRAWLER_UNAVAILABLE` 却无法知道哪根线没接——这条错误码
      // 存在的全部意义就是排障。所以：自己人留 reason，别人的错误仍然只留 code。
      //
      // 本模块自己的 `KbToolImplError` 更近一层：它的码、reason、details 和消息**全部**
      // 由本模块产生（`kbIndexPathsUnknown` 的样本是调用方自己传进来的 path），所以原样
      // 抛出即可——重新包一遍只会把"3 个 path 解析不了"降级成"抓取失败"。
      if (error?.name === 'KbToolImplError'
        && typeof error?.code === 'string' && STABLE_CODE.test(error.code)) {
        throw error;
      }
      throw new KbToolImplError(
        codeOf(error),
        error?.name === 'KbIndexServiceError'
          && typeof error?.reason === 'string' && STABLE_CODE.test(error.reason)
          ? error.reason
          : 'index-run-threw',
      );
    }
    if (!isObjectLike(envelope) || !Array.isArray(envelope.results)) {
      throw new KbToolImplError(KB_UPSTREAM_INVALID, 'index-run-envelope');
    }

    const roots = envelope.results.map(indexedRootOf);
    const totals = { documents: 0, filesSeen: 0, bytesRead: 0, failures: 0 };
    for (const root of roots) {
      totals.documents += root.documents;
      totals.filesSeen += root.filesSeen;
      totals.bytesRead += root.bytesRead;
      totals.failures += root.failures.length;
    }

    return deepFreeze({
      observedAt: now(),
      chunk,
      roots,
      totals,
      // Decided by the pipeline's own flag and nothing else: an optimistic "probably
      // finished" would leave a caller with a half-built index and no way to know.
      continues: roots.some((root) => root.truncated === true),
    });
  };
}

/* -------------------------------------------------------------------------- */
/* kb_read                                                                     */
/* -------------------------------------------------------------------------- */

/** A stable link, or nothing — a signed address must never leave this file. */
const SIGNED_PARAMETER = /(?:^|[?&])(?:sign|signature|sig|se|sv|sp|sk|token|auth|authorization|expires|expiry|credential|sas|policy|q-signature|q-ak|q-sign-time|q-key-time|ossaccesskeyid|x-cos-signature|x-cos-security-token|x-amz-[a-z-]+)=/iu;
const OBJECT_STORAGE_HOST = /(?:^|\.)(?:myqcloud\.com|aliyuncs\.com|amazonaws\.com|core\.windows\.net|storage\.googleapis\.com)$/iu;
const OBJECT_STORAGE_LABEL = /^(?:cos|oss|obs|s3)(?:[-.][a-z0-9-]+)*$/iu;
const LINK_BASE_ORIGIN = 'http://localhost';

/**
 * Screen a link before it becomes a field of a result.
 *
 * DESIGN §7.5/§10 item 2: the only address a session may hold is the
 * auth-required `citationId` route; a cloud download address is a short-lived
 * signed URL and must never reach a prompt, a log or a response. The caller hands
 * a stable link in, so this is defence in depth rather than the primary control —
 * a hostile or careless collaborator cannot turn `kb_read` into a URL leak.
 *
 * @returns {{url: string}|{linkWithheld: string}}
 */
function stableLinkOf(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'string') return { linkWithheld: 'not-a-link' };
  const link = value.trim();
  if (!link) return { linkWithheld: 'not-a-link' };
  if (link.length > LINK_MAX_CHARS || CONTROL_CHARACTER.test(link)) return { linkWithheld: 'not-a-link' };
  let parsed;
  try {
    // A relative path is a legitimate (and preferred) stable link form.
    parsed = new URL(link, LINK_BASE_ORIGIN);
  } catch {
    return { linkWithheld: 'not-a-link' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { linkWithheld: 'not-a-link' };
  if (SIGNED_PARAMETER.test(parsed.search)) return { linkWithheld: 'signed-url' };
  const host = parsed.hostname.toLowerCase();
  if (OBJECT_STORAGE_HOST.test(host)) return { linkWithheld: 'signed-url' };
  if (OBJECT_STORAGE_LABEL.test(host.split('.')[0] ?? '')) return { linkWithheld: 'signed-url' };
  return { url: link };
}

function citationIdOf(value) {
  if (typeof value !== 'string') throw new KbToolImplError(KB_INVALID_ARGUMENT, 'citationId-not-a-string');
  const text = value.trim();
  if (!text) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'citationId-empty');
  if (text.length > CITATION_ID_MAX_CHARS) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'citationId-too-long');
  if (text !== value) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'citationId-surrounding-whitespace');
  if (CONTROL_CHARACTER.test(text)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'citationId-control-character');
  return text;
}

function maxCharsOf(value) {
  if (value === undefined || value === null) return KB_READ_DEFAULT_MAX_CHARS;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'maxChars-not-a-positive-integer');
  }
  // A hard top, not an error: DESIGN §8 fixes the ceiling, and a caller asking for
  // more is asking for a bound this plugin will not break. `KB_READ_SAFE_MAX_CHARS`
  // is that ceiling — a caller that legitimately wants more pages it with `offset`,
  // because the framework spills one oversized result into a temp file and the model
  // then reads *less* than it asked for, one extra step later.
  return Math.min(value, KB_READ_SAFE_MAX_CHARS);
}

/**
 * `offset`: where this page starts, counted in characters from the body's first one.
 *
 * Zero is the default and a legal value; only a negative or fractional cursor is
 * refused (`KB_INVALID_ARGUMENT`), never silently clamped — a wrong cursor that reads
 * as "the start" would make a paging loop spin on page one forever.
 */
function offsetOf(value) {
  if (value === undefined || value === null) return 0;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'offset-not-a-non-negative-integer');
  }
  return value;
}

/**
 * How many characters the reader is asked to fetch so the requested page is inside the
 * returned text: `offset + maxChars`, capped by the internal ceiling
 * ({@link KB_READ_MAX_CHARS}).
 *
 * Never below `maxChars`, so `offset: 0` asks for exactly the old bound and every
 * existing reader keeps its behaviour.
 */
function fetchCharsOf({ offset, maxChars }) {
  return Math.min(offset + maxChars, KB_READ_MAX_CHARS);
}

/** The citation's revision, allowlisted — the same three fields minter accepts. */
function revisionOf(payloadRevision, fresh) {
  const source = isObjectLike(fresh) ? fresh : payloadRevision;
  if (!isObjectLike(source)) return undefined;
  const revision = {};
  const md5 = textOf(source.md5, 128);
  if (md5 !== undefined) revision.md5 = md5;
  if (Number.isSafeInteger(source.version) && source.version >= 0) revision.version = source.version;
  else {
    const version = textOf(source.version, 128);
    if (version !== undefined) revision.version = version;
  }
  if (Number.isSafeInteger(source.parserVersion) && source.parserVersion >= 0) {
    revision.parserVersion = source.parserVersion;
  }
  return Object.keys(revision).length > 0 ? revision : undefined;
}

/**
 * How many characters `text` occupies **inside a JSON string** — exactly the body
 * `JSON.stringify` would write, without the surrounding quotes.
 *
 * This is the number the framework's spill decision is really made from, and it is not
 * `text.length`: `"` and `\` cost two characters each, a newline costs two, and other
 * control characters cost six. Delegating to `JSON.stringify` keeps this identical to
 * the escaping the tool result actually goes through — a hand-written table would be a
 * second, drifting definition of the same rule.
 */
function escapedLengthOf(text) {
  return JSON.stringify(text).length - 2;
}

/**
 * The longest prefix of `page` whose escaped length fits `budget`.
 *
 * Escaped length grows by at least one per added character, so it is monotone and a
 * binary search finds the longest fitting prefix exactly. The common case (CJK or ASCII
 * without escapable characters) is one comparison and returns the page untouched, which
 * is why a normal read still returns exactly the character cap.
 *
 * Truncation here is not a failure: the caller reports the shorter page through
 * `returnedChars` / `hasMore` / `nextOffset`, and paging continues from where it stopped.
 */
function escapedPrefixOf(page, budget) {
  if (page.length === 0) return page;
  if (escapedLengthOf(page) <= budget) return page;
  let fits = 0;
  let tooLong = page.length;
  while (fits + 1 < tooLong) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (escapedLengthOf(page.slice(0, middle)) <= budget) fits = middle;
    else tooLong = middle;
  }
  return page.slice(0, fits);
}

/**
 * The page of `text` this call may return, and the facts that let a caller ask for the
 * next one.
 *
 * `offset` is the cursor (0-based characters from the document's first one) and
 * `maxChars` the page size, already clamped to {@link KB_READ_SAFE_MAX_CHARS}.
 *
 * `hasMore` — not a length — is the fact worth publishing: it says "there is text after
 * this page", which is the only question a paging caller is asking. `nextOffset` is
 * `offset + returnedChars`, so the caller does not have to recompute it (and cannot get
 * it wrong when a reader returns a short page).
 *
 * A cursor the body cannot reach is **not** an error. Two different facts live behind
 * that shape, and each gets its own `notice`:
 *
 * - `offset >= totalChars` — past the end of the document. `hasMore: false`, so a
 *   paging loop terminates instead of retrying the same empty page forever.
 * - `offset < totalChars` but past the prefix the reader handed back. A reader may
 *   legally return fewer than `totalChars` characters (a provider download is bounded,
 *   a local body is bounded by the fetch window), so this read cannot reach there. Also
 *   `hasMore: false` for the same reason: there is no next page *this tool* can serve,
 *   and a `true` here would be a promise the caller would immediately break.
 *
 * Throwing instead — the shape's first idea — is what pushes a model back to shelling
 * out (`grep` the spill file, open the workbook with Python): refusing a request the
 * tool *can* answer with data is a worse answer than an empty page that says why.
 *
 * The page is then cut **again** to fit {@link KB_READ_SPILL_SAFE_CHARS} once escaped
 * into JSON (`escapedPrefixOf`): the character cap and the escaped cap are an **AND**.
 * A quote-dense page (13 000 characters of `"` renders as 26 204) is shortened until it
 * fits, and `returnedChars` reports the shorter page — `hasMore` stays true because the
 * text after it is still there. That is the whole contract: never spill, never throw,
 * always say where the next page starts.
 *
 * @returns {{text: string, hasMore: boolean, nextOffset?: number, notice?: string}}
 */
function readWindowOf({
  text, totalChars, maxChars, offset,
}) {
  if (offset >= totalChars) {
    return {
      text: '',
      hasMore: false,
      notice: `offset 超出全文长度：offset=${offset}，textLength=${totalChars}，本次没有可返回的正文。`,
    };
  }
  const requested = text.slice(offset, offset + maxChars);
  if (requested.length === 0) {
    return {
      text: '',
      hasMore: false,
      notice: `offset 超出本次可读正文：本次只读到前 ${text.length} 字（全文 ${totalChars} 字），`
        + `offset=${offset} 落在可读窗口之外。`,
    };
  }
  const page = escapedPrefixOf(requested, KB_READ_SPILL_SAFE_CHARS);
  if (page.length === 0) {
    // 走不到：一个字符最多转义成 6 个字符（`\u00XX`），安全线 13 000。仍然不返回
    // 空正文 + hasMore:true —— 那会让分页循环原地打转。
    return {
      text: '',
      hasMore: false,
      notice: '正文转义后超过单次安全长度，本次没有可返回的正文。',
    };
  }
  const hasMore = offset + page.length < totalChars;
  return {
    text: page,
    hasMore,
    ...(hasMore ? { nextOffset: offset + page.length } : {}),
  };
}

/**
 * The one result shape both read inputs produce.
 *
 * `citationId` is present only when the call presented a token: a
 * `documentId` + `mode:'latest'` read has none, and synthesising one would hand the
 * model a handle it was explicitly kept from seeing.
 *
 * Paging accounting (all five fields, on every read): `offset` (where this page
 * starts), `returnedChars` (how much it carries), `textLength` (the **document's** own
 * length, so a cut stays legible as a cut), `hasMore` (whether text follows this page)
 * and `nextOffset` (where to continue, present exactly when `hasMore` is true).
 * `truncated` is kept as the same boolean as `hasMore`: with `offset: 0` that is exactly
 * the old contract (`totalChars > maxChars`), and on a later page it answers the only
 * question left — "is there more?" — instead of the misleading "is the document longer
 * than one page?" (always true, even on the last page).
 */
function finishRead({
  body, maxChars, offset, now, citationId, documentId, payloadRevision,
}) {
  const text = typeof body.text === 'string' ? body.text : '';
  if (text.length === 0) throw new KbToolImplError(KB_READ_EMPTY, 'body-without-text');

  // `totalChars` is the document's own length when the reader knows it (the local
  // index always does). Without it, `text.length` is the best a provider-only read can
  // say — and when the reader already cut the text, that fallback under-reports, which
  // is exactly why the local body reader now reports `totalChars` instead of slicing
  // before this function sees it.
  const totalChars = Number.isSafeInteger(body.totalChars) && body.totalChars >= text.length
    ? body.totalChars
    : text.length;
  const page = readWindowOf({
    text, totalChars, maxChars, offset,
  });
  const result = {
    ...(citationId === undefined ? {} : { citationId }),
    documentId,
    observedAt: now(),
    // The full length is reported so a truncated answer is legible as truncated
    // rather than as a short document (DESIGN §8).
    textLength: totalChars,
    maxChars,
    offset,
    returnedChars: page.text.length,
    truncated: page.hasMore,
    hasMore: page.hasMore,
    text: page.text,
    ...stableLinkOf(body.url),
  };
  if (page.nextOffset !== undefined) result.nextOffset = page.nextOffset;
  if (page.notice !== undefined) result.notice = page.notice;
  const title = textOf(body.title, TITLE_MAX_CHARS);
  if (title !== undefined) result.title = title;
  const path = textOf(body.path, PATH_MAX_CHARS);
  if (path !== undefined) result.path = path;
  const revision = revisionOf(payloadRevision, body.revision);
  if (revision !== undefined) result.revision = revision;
  return result;
}

/**
 * Build `kb_read`.
 *
 * Two inputs, one order. The **citation** path is the precise one and keeps the
 * reviewed order (`cheap-and-local before remote`):
 *
 * 1. `decode` — format, then signature, then expiry (owned by `citation.mjs`). Its
 *    code is passed through untouched, so a caller never learns *why* a token
 *    failed beyond the stable code it already owns.
 * 2. `parserVersion` — required here even though minting makes it optional
 *    (DESIGN §7.4 step 1). Missing → `CITATION_MISSING_PARSER_VERSION`.
 * 3. `verdict` — the authorization re-check (grant, account epoch, root ancestry).
 *    Its code is passed through (`SCOPE_NOT_GRANTED`, `GRANT_ACCOUNT_CHANGED`, …).
 * 4. `readKnowledge` — and only now, so a citation this file already knows it must
 *    refuse never causes a download, a decryption, or a provider call.
 *
 * Step 2 cannot leak anything an attacker does not already hold: the token verified
 * in step 1, so it is one of ours, and the caller is the party that presented it.
 *
 * The **document** path (`documentId` + `mode:'latest'`) is what the *model* can
 * use: `./tools.mjs` keeps `citationId` out of the model-visible text, so a hit's
 * token is not something a model can pass. It delegates to `readLatest`, which owns
 * the same authorization re-check on the live cloud — this file must not resolve a
 * document itself, and a missing resolver is a named refusal
 * (`KB_READ_LATEST_UNAVAILABLE`), never a best-effort read.
 *
 * @param {object} options
 * @param {(input: {citationId: string, payload: object, documentId: string, revision: object}) => Promise<object>} options.readKnowledge
 *   the body fetch; resolves to `{ text, title, path, revision, url }`.
 * @param {(input: {token: string, now: () => number, secret?: string}) => object} options.decode
 *   `decodeCitation` itself, or a wrapper that supplies the secret. Called with an
 *   object (never a bare string) and with the **clock function**, because
 *   `decodeCitation` takes `now` as a function — "expired" is decided against the
 *   time the decode runs, not against a timestamp captured earlier.
 * @param {(input: {payload: object, now: number}) => Promise<object>} options.verdict
 *   the authorization re-check; resolves to `{ ok: true }` or `{ ok: false, code }`.
 * @param {(input: {documentId: string, maxChars: number, now: () => number}) => Promise<object>} [options.readLatest]
 *   the Host's `documentId` → current body resolver, including its own
 *   authorization re-check; resolves to the same body shape as `readKnowledge`.
 *   Omitted until the Host wires it, and then `documentId` reads fail closed.
 *   `maxChars` is a **fetch** bound, not the page size: it is
 *   `offset + page` (capped by `KB_READ_MAX_CHARS`), so an `offset` page is inside
 *   the returned text. The body it resolves must still be a prefix of the document
 *   starting at character 0, with `totalChars` when the reader knows the real length —
 *   this layer slices the page and reports the paging facts.
 * @param {() => number} [options.now]
 * @param {string} [options.secret] the citation secret, forwarded to `decode` when
 *   `decode` is the raw `decodeCitation`; omit when `decode` is already bound.
 * @returns {(args: object) => Promise<object>}
 */
export function createKbRead({
  readKnowledge, decode, verdict, readLatest, now = Date.now, secret,
} = {}) {
  assertFunction(readKnowledge, 'readKnowledge');
  assertFunction(decode, 'decode');
  assertFunction(verdict, 'verdict');
  assertFunction(now, 'now');
  if (readLatest !== undefined && typeof readLatest !== 'function') {
    throw new TypeError('kb tool impl requires readLatest to be a function when given');
  }
  if (secret !== undefined && typeof secret !== 'string') {
    throw new TypeError('kb tool impl requires secret to be a string when given');
  }

  return async function kbRead(args = {}) {
    if (!isObjectLike(args)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'arguments-not-an-object');
    const maxChars = maxCharsOf(args.maxChars);
    const offset = offsetOf(args.offset);

    // Exactly one input. Both would be ambiguous ("which revision did you mean?"),
    // and silence about both would be a guess; neither is a valid read.
    const byCitation = args.citationId !== undefined && args.citationId !== null;
    const byDocument = args.documentId !== undefined && args.documentId !== null;
    if (byCitation && byDocument) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'citation-and-document');
    if (!byCitation && !byDocument) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'citation-or-document-required');
    if (args.mode !== undefined && args.mode !== 'latest') {
      throw new KbToolImplError(KB_INVALID_ARGUMENT, 'mode-not-latest');
    }

    if (byDocument) {
      // `mode:'latest'` is required: a document id alone does not name a revision,
      // and serving "whatever is current" implicitly would make an old reference
      // silently resolve to new text.
      if (args.mode !== 'latest') {
        throw new KbToolImplError(KB_INVALID_ARGUMENT, 'document-read-requires-mode-latest');
      }
      const documentId = idOf(args.documentId, IDENTIFIER_MAX_CHARS);
      if (documentId === undefined) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'documentId-unusable');
      if (typeof readLatest !== 'function') {
        throw new KbToolImplError(KB_READ_LATEST_UNAVAILABLE, 'host-provided-read-latest-missing');
      }
      // The reader is asked for the *fetch* window, not the page: with `offset` this
      // has to reach `offset + maxChars` or the page would be sliced out of thin air.
      const body = await readLatest({
        documentId,
        maxChars: fetchCharsOf({ offset, maxChars }),
        now,
      });
      if (!isObjectLike(body)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'read-latest-return');
      return deepFreeze(finishRead({
        body, maxChars, offset, now, documentId,
      }));
    }

    const citationId = citationIdOf(args.citationId);

    // 1. decode — format → signature → expiry, in that order, inside citation.mjs.
    //    The clock itself is forwarded: `decodeCitation` validates it (`clockOf`),
    //    so a bad clock fails loudly there instead of silently clamping a TTL here.
    const decoded = await decode({ token: citationId, now, ...(secret === undefined ? {} : { secret }) });
    if (!isObjectLike(decoded)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'decode-return');
    if (decoded.ok !== true) {
      throw new KbToolImplError(codeOf(decoded, 'CITATION_MALFORMED'), textOf(decoded.reason, 128));
    }
    const payload = decoded.payload;
    if (!isObjectLike(payload)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'decode-payload');

    // 2. fail-closed on the parser version — before any authorization call, before
    //    any fetch. A token that cannot say which parser produced its body is not
    //    evidence about the current text.
    const parserVersion = payload.revision?.parserVersion;
    if (!Number.isSafeInteger(parserVersion) || parserVersion < 0) {
      throw new KbToolImplError(CITATION_MISSING_PARSER_VERSION, 'revision-parser-version-missing');
    }

    // 3. the authorization re-check, on every call (DESIGN §10 item 3).
    const checked = await verdict({ payload, now: now() });
    if (!isObjectLike(checked)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'verdict-return');
    if (checked.ok !== true) {
      throw new KbToolImplError(codeOf(checked, 'SCOPE_NOT_GRANTED'), textOf(checked.reason, 128));
    }

    // 4. only now may anything be fetched.
    const body = await readKnowledge({
      citationId,
      payload,
      documentId: payload.documentId,
      revision: payload.revision,
    });
    if (!isObjectLike(body)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'read-knowledge-return');

    // The card's single-document meta is derived from this value by the
    // `output.presentationMeta` hook (`kbPresentationMeta` above), not stored here:
    // the value is what `render()` prints to the model (minus the UI-only fields),
    // and a UI head (title, path, revision, open-route href) must not become part of it.
    return deepFreeze(finishRead({
      body,
      maxChars,
      offset,
      now,
      citationId,
      documentId: payload.documentId,
      payloadRevision: payload.revision,
    }));
  };
}
