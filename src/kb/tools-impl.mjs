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

/**
 * `kb_read` 的锚点在**没有块标记**的正文里（docx / 图片 / 纯文本；xlsx 的 sheet、pptx 的
 * slide、两种 PDF 的页都各走整块），命中位置**前后各**留多少字。
 *
 * 为什么是 3 000：真机案例《资产盘点-现网.xlsx》（110 255 字）的答案不是一个点，
 * 而是「风险防控智慧监督平台」那张表的若干行虚拟机记录（每行约 350 字，三行 ~1 200 字）。
 * 前后各 3 000 合起来 6 000 字，比一行表宽一个量级，既有整张表也有它上面一行的表头；
 * 同时仍远低于一次读取的安全上限（{@link KB_READ_SAFE_MAX_CHARS} 13 000），
 * 两端加 `…` 也不会把结果推到落盘线上。
 */
export const KB_READ_ANCHOR_LEAD_CHARS = 3_000;

/**
 * 用几个查询词锚点定位（与 `./snippet.mjs` 的 `KB_SNIPPET_NEEDLE_MAX` 同值）。
 *
 * 定位规则与 snippet 一致：整句优先，然后是按空白切开的词；单字词丢弃；
 * **最长锚点优先**。最后一条是关键：模型很可能把整句问题当 query 传进来
 * （"风险防控智慧监督平台 部署 IP"），整句在正文里必然不存在，只能靠词；
 * 而"部署"这类短词在长文档里往往先在无关段落出现，用最早出现的短词定位会把答案挡在块外。
 */
export const KB_READ_ANCHOR_NEEDLE_MAX = 8;

/** 用作锚点最短的词：单字中文太泛，单独出现几乎必然命中无关段落。 */
const ANCHOR_NEEDLE_MIN_LENGTH = 2;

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
  // `kb_read` 的定位事实：命中在全文里的字符偏移（`anchoredAt`）、命中所在的块名
  // （`block`：sheet 名 / `Slide 2` / `Page 3 OCR`）与这个锚点的来源（`anchorSource`：
  // `'explicit'` 是模型自己传的 `query`，`'recent-search'` 是工具从本会话最近一次
  // `kb_search` 里取的）。不带这三个字段，模型就分不清"这是全文开头"和"这是我要的那张表"，
  // 也分不清那块是它点名要的还是工具替它猜的——0.7.33 的真机失败正是它在同一段 12 950 字上反复重读。
  'anchoredAt', 'block', 'anchorSource',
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
 * @param {(context: object, query: string) => void} [options.recordSearch]
 *   the session's "last search word" sink (`createSearchAnchorLog().record`): it feeds
 *   `kb_read`'s automatic anchor. Called only for a search that produced hits, and a
 *   throwing sink is swallowed — bookkeeping must never cost a successful search.
 * @param {() => number} [options.now]
 * @returns {(args: object, context?: object) => Promise<object>}
 *   Accepts `{ query, rootIds?, limit?, maxDepth?, maxItemsPerRoot?, strictFreshness? }`
 *   — exactly the parameters `./tools.mjs` publishes for `kb_search`.
 * @throws {@link KbToolImplError} `NO_EVIDENCE` when nothing survives filtering;
 *   `KB_SELECTION_UNAVAILABLE` when the session scope leaves nothing to search (that
 *   is *not* a miss and must never read as "the corpus has no answer").
 */
export function createKbSearch({
  searchKnowledge, readIndex, authorizedGroupIds, rootsFor, recordSearch, now = Date.now,
} = {}) {
  assertFunction(searchKnowledge, 'searchKnowledge');
  assertFunction(readIndex, 'readIndex');
  assertFunction(authorizedGroupIds, 'authorizedGroupIds');
  assertFunction(now, 'now');
  if (rootsFor !== undefined && typeof rootsFor !== 'function') {
    throw new TypeError('createKbSearch rootsFor must be a function when given');
  }
  if (recordSearch !== undefined && typeof recordSearch !== 'function') {
    throw new TypeError('createKbSearch recordSearch must be a function when given');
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

    // 记下这次的检索词，作为本会话下一次 `kb_read` 的自动锚点（见
    // {@link createSearchAnchorLog}）。位置在 `NO_EVIDENCE` 之后是刻意的：一个什么都没
    // 找到的词不该被用来锚定下一次读取。记账失败也绝不能拖垮一次成功的检索。
    if (typeof recordSearch === 'function') {
      try {
        recordSearch(context, query);
      } catch {
        // 记账是加速器的输入，不是检索结果的一部分。
      }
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

/* -------------------------------------------------------------------------- */
/* kb_read({ query }): 一次就拿到答案所在的那一块                              */
/* -------------------------------------------------------------------------- */

/**
 * 查询 → 定位锚点：整句在前，然后是按空白切开的词；去重，丢弃单字，长词优先。
 *
 * 语义与 `./snippet.mjs` 的 `needlesOf` 相同（同一批真机问题孵化的同一条规则），
 * 但这里不能 import 它：本文件"每个协作者都注入、不引同级模块"的性质是为了让
 * 调用点和测试互不牵连，一条纯函数也不值得破坏它。
 *
 * @param {string} query 已经过 `queryOf` 校验的查询串
 * @returns {readonly string[]} 可用的锚点，长度为 0 表示无法定位
 */
function anchorNeedlesOf(query) {
  const whole = typeof query === 'string' ? query.trim() : '';
  if (whole === '') return Object.freeze([]);
  const needles = [];
  const add = (candidate) => {
    if (typeof candidate !== 'string') return;
    const text = candidate.trim();
    if (text.length < ANCHOR_NEEDLE_MIN_LENGTH) return;
    if (needles.some((seen) => seen.toLowerCase() === text.toLowerCase())) return;
    needles.push(text);
  };
  add(whole);
  for (const word of whole.split(/\s+/u)) add(word);
  // 最长锚点优先：越长的词越具体，短词先出现也不许把答案挡在块外。
  return Object.freeze(needles.slice(0, KB_READ_ANCHOR_NEEDLE_MAX)
    .sort((left, right) => right.length - left.length));
}

/** `/[.*+?^${}()|[\]\\]/`：把锚点变成一个"只按字面量匹配"的正则。 */
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/gu;

/**
 * 大小写不敏感的首次出现位置，返回值是**原文**里的下标。
 *
 * 不能写成 `text.toLowerCase().indexOf(needle.toLowerCase())`：Unicode 大小写折叠
 * 会改变长度（`İ` 折成两个码元），那样算出的偏移在长文档里会把锚点挪到别的 sheet。
 * 用带 `iu` 标志的正则直接在原文上匹配，偏移天然是原文偏移（中文正文下与 `indexOf`
 * 完全等价，只是多了 ASCII 大小写不敏感）。
 *
 * @returns {number} 下标，-1 表示没有出现
 */
function caseInsensitiveIndexOf(text, needle) {
  const pattern = new RegExp(needle.replace(REGEXP_SPECIAL, '\\$&'), 'iu');
  const match = pattern.exec(text);
  return match === null ? -1 : match.index;
}

/** 最长锚点优先的第一个命中：`{ at, needle }`，定位不到就是 `undefined`。 */
function firstHitOf(text, needles) {
  for (const needle of needles) {
    const at = caseInsensitiveIndexOf(text, needle);
    if (at !== -1) return { at, needle };
  }
  return undefined;
}

/**
 * 本会话最近一次 `kb_search` 的检索词——`kb_read` 自动锚点的唯一来源。
 *
 * 为什么要有它（0.7.34 两轮真机）：`kb_read` 的 `query` 参数是 0.7.33 加上的，可官方
 * （39 s）与公司（234 s）两条会话里模型**一次也没传**（参数全是 `query=-`）——靠提示词
 * 让模型传参不成立，只能由工具自己把锚点定好。所以 `kb_search` 成功时把查询记在本会话
 * 名下（`record`），`kb_read` 没拿到显式 `query` 时取回来（`recentQueryOf`）当锚点。
 *
 * 三条硬规矩：
 *
 * 1. **按会话隔离**：键是 Session 对象本身（`WeakMap`，不持有 Session、不泄漏），与
 *    `./state.mjs` 的耐久性见证同一个做法。`run()` 构造的上下文里 `session` 是
 *    `{ agent, session, exec, … }`，但 `session` 也可能只挂在 `agent.session` 或
 *    `exec.session` 上，所以三处都记、三处都查（同一对象去重）。
 * 2. **取不到就是没有**：会话里没检索过就返回 `undefined`，`kb_read` 因此走原来那套
 *    `offset` 分段——**降级路径不得报错**，这是本次最容易被实现搞坏的契约。
 * 3. **只记成功的检索**：`NO_EVIDENCE`（一个命中都没有）的查询不记——拿一个什么都没
 *    找到的词去锚定下一次读取，只会让那一页退回窗口并多一条 `notice`。
 *
 * 记的是**最近一次**（覆盖，不是队列）：同一 turn 内是它，跨 turn 也还是它——"同一 turn
 * 内优先"因此天然成立，不需要额外发明一个 turn 概念。
 *
 * @returns {{record: (context: object, query: string) => void,
 *   recentQueryOf: (context: object) => string|undefined}} 两个纯记账函数
 */
export function createSearchAnchorLog() {
  const bySession = new WeakMap();
  // 没有 Session 对象时（程序化调用）退化成一份共享记录：只影响锚点，不影响读取本身。
  // 生产路径上 `run()` 保证 Session 存在（`resolveSession` 会先拒绝），所以这条是兜底。
  const shared = { query: undefined };

  function record(context, query) {
    const text = typeof query === 'string' ? query.trim() : '';
    if (text === '') return;
    const entry = Object.freeze({ query: text });
    const sessions = sessionObjectsOf(context);
    if (sessions.length === 0) {
      shared.query = text;
      return;
    }
    for (const session of sessions) bySession.set(session, entry);
  }

  function recentQueryOf(context) {
    const sessions = sessionObjectsOf(context);
    if (sessions.length === 0) return shared.query;
    for (const session of sessions) {
      const entry = bySession.get(session);
      if (entry !== undefined) return entry.query;
    }
    return undefined;
  }

  return Object.freeze({ record, recentQueryOf });
}

/** 上下文里所有可能是"这个会话"的对象，去重、保持优先顺序。 */
function sessionObjectsOf(context) {
  const sessions = [];
  const push = (value) => {
    if (!isObjectLike(value) || sessions.includes(value)) return;
    sessions.push(value);
  };
  if (isObjectLike(context)) {
    push(context.session);
    push(context.agent?.session);
    push(context.exec?.session);
  }
  return sessions;
}

/**
 * 自动锚点：取本会话最近一次检索词，**任何异常都当作"没有锚点"**。
 *
 * 与显式 `query` 的区别只有一条，但它是契约：显式传一个单字词是具名拒绝
 * （`query-anchor-too-short`），自动取到的单字词则**降级**成普通分段读——模型并没有要求
 * 锚定，把一次本该成功的读取变成报错是最差的结果。宿主的 `recentQueryOf` 抛错同理。
 *
 * @returns {string|undefined} 可用的锚点词
 */
function autoAnchorOf(recentQueryOf, context) {
  if (typeof recentQueryOf !== 'function') return undefined;
  let recorded;
  try {
    recorded = recentQueryOf(context);
  } catch {
    return undefined;
  }
  if (typeof recorded !== 'string') return undefined;
  let query;
  try {
    query = queryOf(recorded);
  } catch {
    return undefined;
  }
  if (anchorNeedlesOf(query).length === 0) return undefined;
  return query;
}

/**
 * 正文里的**块标记**（提取器写进正文的，不是这里编的），解析成"块"的区间。
 *
 * 四种标记，全部按**行首**匹配（`^` + `m`），因为它们都独占一行：
 *
 * - **xlsx** —— `scripts/extract/sheet.py:71`：
 *   `_SHEET_HEADER = "\n=== Sheet: %s ===\n"`，每个 worksheet 一行标题、随后是
 *   ` | ` 连接的表格行、行间 `\n`；名称经过 `_squash`（折叠空白），所以标题永远只占
 *   一行。真数据（0.7.32/0.7.33 两轮实测的同一份 110 255 字正文）长这样：
 *
 *   ```text
 *
 *   === Sheet: 数智化能力平台 ===
 *   业务拓扑 | 池-拓扑资源池 | 所属可用区名称 | ... | 内网IP
 *   ...
 *
 *   === Sheet: 风险防控智慧监督平台 ===
 *   部署服务 | 内网IP | 主机名称 | ...
 *   智慧风控流程引擎 | 10.153.244.141 | SZIDC-thinkrisk-001 | ...
 *   ```
 *
 * - **pptx** —— `scripts/extract/ooxml.py` `_iter_pptx_lines`：每一页先写一个空行，再写
 *   `--- Slide N ---`，所以"第 N 页"就是从这行到下一个标记行。
 * - **扫描件 PDF 的 OCR** —— `scripts/extract/image.py` `_ocr_sources`：把每一页的 OCR
 *   结果拼成 `--- Page N OCR ---` + 该页正文（N 是 PDF 的真实页号，只有含位图的页才有
 *   标记）。
 * - **原生文本 PDF** —— `scripts/extract/pdf.py:78` `PAGE_SEPARATOR = "\n--- Page N ---\n"`，
 *   由 `_assemble` 只插在页与页**之间**（第 1 页前没有），所以第一个 `--- Page N ---`
 *   之前的那一段**就是第 1 页**：见下面的补块规则。
 *
 * docx / 图片的正文**没有**标记，它们继续走命中窗口那条路（见 `anchoredReadOf`）。
 *
 * 按**行首**匹配而不是全文找 `=== Sheet:`：Excel 的 sheet 名允许含 `=`，名字里出现
 * `===` 时非贪婪的全文匹配会切错位置；行首 + 贪婪 `(.+)` 取到行内最后一个 ` ===`
 * 对这种名字也正确。`\r?` 兼容 CRLF 正文。
 *
 * @param {string} text 正文
 * @returns {readonly {start: number, end: number, kind: string, name: string}[]}
 *   按出现顺序的块区间：`start` 是标记行首，`end` 是下一个标记行首或文本末尾，
 *   `kind` 是 `'sheet' | 'slide' | 'page-ocr' | 'page'`（只用于说明文字），`name` 就是
 *   `block` 的值。原生文本 PDF 的第 1 页没有标记，会按"首个标记之前 = 第 1 页"补成块。
 */
const BLOCK_MARKER_SOURCE = [
  '^(?:',
  '=== Sheet: (.+) ===',
  '|--- Slide (\\d+) ---',
  '|--- Page (\\d+) OCR ---',
  '|--- Page (\\d+) ---',
  ')\\r?$',
].join('');

function blocksOf(text) {
  // 每次调用新建：`/g` 正则带 `lastIndex` 状态，模块级共享会让两次读取互相影响。
  // 正则源按分支拼（`BLOCK_MARKER_SOURCE`）：分支之间的 `|` 紧跟在 ` ---` 后面，整条写成
  // 一个字面量时那一格空格太容易丢——丢了以后 `--- Slide N ---` 会悄悄变成"N 后无空格"，
  // 而所有 sheet 用例照样绿（它就是那样漏过一次）。
  const marker = new RegExp(BLOCK_MARKER_SOURCE, 'gmu');
  const blocks = [];
  let previous;
  for (;;) {
    const match = marker.exec(text);
    if (match === null) break;
    if (previous !== undefined) {
      previous.end = match.index;
      blocks.push(previous);
    }
    previous = { start: match.index, end: text.length, ...blockNameOf(match) };
  }
  if (previous !== undefined) blocks.push(previous);
  // 原生文本 PDF 的第 1 页没有 `--- Page 1 ---`（`pdf.py` 的 `_assemble` 只在页与页之间
  // 插标记），所以第一个标记之前的那一段就是第 1 页：不补这一块，"命中在第 1 页"会退回
  // 整篇的命中窗口，而扫描件（有 `--- Page 1 OCR ---`）却能拿到整页——同一个问题在两种
  // PDF 上给出两种形状，那正是要补的空洞。
  //
  // 只认"第一个标记是文本型 PDF 的页标记"：xlsx/pptx 若真有一段前言（真实提取器里没有），
  // 它仍然是前言、不是"第 0 张表"，不给它编名字。
  const first = blocks[0];
  if (first !== undefined && first.kind === 'page' && first.start > 0) {
    blocks.unshift({
      start: 0,
      end: first.start,
      kind: 'page',
      name: `Page ${Math.max(1, first.number - 1)}`,
    });
  }
  return blocks;
}

/**
 * 一个标记匹配 → `{kind, name}`。
 *
 * `name` 是给模型看的块名，形状就是提取器里那个名字：sheet 名原样、`Slide 2`、
 * `Page 3 OCR`、`Page 2`。`kind` 只用来把 `notice` 写得像人话（见 {@link blockWhereOf}）。
 */
function blockNameOf(match) {
  const [, sheetName, slide, ocrPage, textPage] = match;
  if (sheetName !== undefined) return { kind: 'sheet', name: sheetName.trim() };
  if (slide !== undefined) return { kind: 'slide', name: `Slide ${slide}` };
  if (ocrPage !== undefined) return { kind: 'page-ocr', name: `Page ${ocrPage} OCR` };
  // `number` 只服务于"首个标记之前补第 1 页"那条规则：`--- Page 2 ---` 前面就是第 1 页。
  return { kind: 'page', name: `Page ${textPage}`, number: Number(textPage) };
}

/**
 * 命中落在哪个块里。
 *
 * `undefined` 只有两种可能：正文里一个标记都没有（docx/图片/纯文本），或者命中落在
 * 第一个标记之前而那个标记不是文本型 PDF 的页标记——xlsx/pptx 的前言不是"第 0 块"，
 * 这时照旧走命中窗口。原生 PDF 的"首个标记之前"已在 `blocksOf` 里补成第 1 页。
 */
function blockOf(blocks, at) {
  for (const block of blocks) {
    if (block.start <= at && at < block.end) return block;
  }
  return undefined;
}

/** 一句话说清"这是哪一块"，只出现在 `notice` 里（模型读得懂的人话，不是契约）。 */
function blockWhereOf(block) {
  if (block === undefined) return '命中窗口';
  if (block.kind === 'sheet') return `sheet「${block.name}」`;
  if (block.kind === 'slide') return `幻灯片「${block.name}」`;
  if (block.kind === 'page-ocr') return `OCR 页「${block.name}」`;
  return `PDF 页「${block.name}」`;
}

/**
 * `kb_read` 的锚定正文：定位命中，然后返回**包含它的结构块**。锚点词来自显式 `query`，
 * 或者（模型不传时）本会话最近一次 `kb_search` 的检索词——{@link createSearchAnchorLog}。
 *
 * 为什么要有它（两轮真机实测，0.7.32/0.7.33）：让模型自己跟 `nextOffset` 翻页这条路
 * 不成立——同一份 110k 字的 xlsx，官网跑 18 步、公司跑 9 步，其中 6~7 次 `kb_read`
 * 都是 `offset:0`，每次都拿到同一段 `hasMore:true`，模型从不跟游标。所以正确的做法是
 * 一次就把它要的那块给它，并且在**整块给完**时明确说 `hasMore:false`：那是它停下来的
 * 唯一信号。
 *
 * 三种路径：
 *
 * 1. **命中在块标记之内**（xlsx 的 `=== Sheet: 名称 ===`、pptx 的 `--- Slide N ---`、
 *    扫描件 PDF 的 `--- Page N OCR ---`、原生文本 PDF 的 `--- Page N ---`，见
 *    {@link blocksOf}）→ 返回**那一整块**（含它自己的标记行，不含任何别的块）。原生 PDF
 *    的第 1 页没有标记，按"首个标记之前 = 第 1 页"给（块名 `Page 1`）；命中在哪一页就只给
 *    那一页，**不**为了拼跨页表格去扩块——跨页内容本来就该分两次读。块内还有没给完的正文
 *    （超过字符上限或转义安全线）时 `hasMore:true` 且 `nextOffset` 是**块内**偏移，继续读
 *    时把同一个 `query` 和这个偏移一起传回来。
 * 2. **正文没有块标记**（docx/图片/纯文本）→ 返回命中**前后各**
 *    {@link KB_READ_ANCHOR_LEAD_CHARS} 字的窗口，两端被截断处加 `…`。
 * 3. **本次可读正文里定位不到该词**（读者的取回窗口只有前 12 万字，或词写错了）→
 *    退回普通分段读，并用 `notice` 说明"query 未命中"，绝不假装锚定成功。
 *
 * `offset` 在这里的语义是**锚定块内偏移**（不是全文偏移）：块从它的标记行算起，
 * 窗口从窗口起点算起。`anchoredAt` 才是这个词在**全文**里的字符偏移，两者都如实报告。
 *
 * 越界的 `offset` 不是错误（既有契约）：返回空正文、`hasMore:false`、正确的
 * `textLength`，并在 `notice` 里说明越的是哪个块的界——分页循环因此必然终止。
 *
 * @returns {{text: string, hasMore: boolean, nextOffset?: number, notice?: string,
 *   anchoredAt?: number, block?: string}}
 */
function anchoredReadOf({
  text, totalChars, query, maxChars, offset,
}) {
  const needles = anchorNeedlesOf(query);
  if (needles.length === 0) {
    // 单字词是唯一走得到的入口（调用方已经挡掉了空串与控制字符）：单字定位太泛，
    // 宁可具名拒绝，也不拿"第一个出现的那个字"当答案所在。
    throw new KbToolImplError(KB_INVALID_ARGUMENT, 'query-anchor-too-short');
  }
  const hit = firstHitOf(text, needles);
  if (hit === undefined) {
    const page = readWindowOf({
      text, totalChars, maxChars, offset,
    });
    const notice = `query「${query}」在本次可读正文（前 ${text.length} 字）里没有命中，`
      + `全文 ${totalChars} 字：本次按普通分段读返回。可以换一个更短、更具体的词，或用 offset 继续。`;
    return { ...page, notice: page.notice === undefined ? notice : `${notice} ${page.notice}` };
  }

  const block = blockOf(blocksOf(text), hit.at);
  const lead = Math.min(KB_READ_ANCHOR_LEAD_CHARS, Math.max(0, Math.floor(maxChars / 2)));
  const regionStart = block === undefined ? Math.max(0, hit.at - lead) : block.start;
  const regionEnd = block === undefined ? Math.min(text.length, hit.at + lead) : block.end;
  const region = text.slice(regionStart, regionEnd);
  const anchored = { anchoredAt: hit.at, ...(block === undefined ? {} : { block: block.name }) };
  const where = blockWhereOf(block);

  if (offset >= region.length) {
    return {
      text: '',
      hasMore: false,
      ...anchored,
      notice: `offset 超出${where}的长度：offset=${offset}，该块 ${region.length} 字`
        + `（全文 ${totalChars} 字），本次没有可返回的正文。`,
    };
  }

  const requested = region.slice(offset, offset + maxChars);
  if (block !== undefined) {
    // 整块返回原文本身：不加省略号，模型拿到的就是可以直接引用的那张表 / 那一页。
    const page = escapedPrefixOf(requested, KB_READ_SPILL_SAFE_CHARS);
    const consumed = offset + page.length;
    const hasMore = consumed < region.length;
    return {
      text: page,
      hasMore,
      ...anchored,
      ...(hasMore ? { nextOffset: consumed } : {}),
    };
  }

  // 窗口两端用 `…` 标明"这里被截断了"，但省略号本身也要住在转义安全线里：先从预算里
  // 扣掉两个字符，正文就一定能落在安全线内；再按需要切一次，并据实重算块内游标。
  const head = regionStart + offset > 0 ? '…' : '';
  const body = escapedPrefixOf(requested, KB_READ_SPILL_SAFE_CHARS - head.length - 1);
  const tail = regionStart + offset + body.length < text.length ? '…' : '';
  const framed = head + body + tail;
  const page = escapedLengthOf(framed) <= KB_READ_SPILL_SAFE_CHARS
    ? framed
    : escapedPrefixOf(framed, KB_READ_SPILL_SAFE_CHARS);
  // 真正交出去的正文可能比 `body` 短（上面的上限把尾巴切掉了）：游标以交出去的长度为准，
  // 否则 `nextOffset` 会跳过一个从未返回的片段。
  const keepTail = tail !== '' && page.endsWith(tail);
  const delivered = page.slice(head.length, keepTail ? page.length - tail.length : page.length);
  const consumed = offset + delivered.length;
  // `hasMore` 只说"这个锚定区域还没给完"，不是"全文后面还有字"：窗口后面当然还有正文，
  // 但那不是模型要的那一块，说 true 会把它再次送进翻页循环。
  const hasMore = consumed < region.length || page.length < framed.length;
  return {
    text: page,
    hasMore,
    ...anchored,
    ...(hasMore ? { nextOffset: consumed } : {}),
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
 *
 * 带锚点的那条路（{@link anchoredReadOf}）里，同一组字段回答的是**锚定块**的问题：
 * `offset` / `nextOffset` 是块内偏移，`hasMore` 是"这一块还没给完"（整块给全时它必须
 * 是 false，这是模型停下来的信号），另加 `anchoredAt`（命中在全文中的偏移）、
 * `block`（命中的块名：sheet 名 / `Slide 2` / `Page 3 OCR`）与 `anchorSource`
 * （这个锚点是谁给的：`'explicit'` 是模型自己传的 `query`，`'recent-search'` 是工具从本
 * 会话最近一次 `kb_search` 里取的）。`textLength` 仍然是**全文**长度，不受块大小影响。
 */
function finishRead({
  body, maxChars, offset, now, citationId, documentId, payloadRevision, query, anchorSource,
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
  // 两个入口，一条分水岭：给了 `query` 就按命中定位（{@link anchoredReadOf}），
  // 没给就是原来那套 offset 分段（{@link readWindowOf}）——后者是既有契约，一个字都不动。
  const page = query === undefined
    ? readWindowOf({
      text, totalChars, maxChars, offset,
    })
    : anchoredReadOf({
      text, totalChars, query, maxChars, offset,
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
  // 定位过就必须说出定位在哪：`anchoredAt` 是命中在**全文**里的字符偏移，`block` 是
  // 命中所在那一块的名称（只在命中真的落在带标记的块里时才有）。没有这两个字段，
  // 模型无法判断拿到的是"全文开头"还是"我要的那块"，而这正是两轮真机里它反复重读的原因。
  if (page.anchoredAt !== undefined) result.anchoredAt = page.anchoredAt;
  if (page.block !== undefined) result.block = page.block;
  // 锚点是谁给的同样要说：`'recent-search'` 时模型并没有传 `query`，它必须知道这块是
  // "工具按我上一句检索词猜的"，而不是"我点名要的"。定位没命中时也照报——notice 会说没找到。
  if (anchorSource !== undefined) result.anchorSource = anchorSource;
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
 * `query` is orthogonal to both inputs: it does not change *which* document or revision
 * is read, only *which part of it* comes back (see `anchoredReadOf`). It is therefore
 * validated here, before either path, so a malformed anchor never costs a fetch.
 *
 * 没有显式 `query` 时**自动定锚点**（0.7.34 的真机结论：模型不会传这个参数，所以工具
 * 自己取本会话最近一次 `kb_search` 的检索词，`recentQueryOf`）。三条边界：
 * 显式值永远优先；取不到（会话里没检索过、或取到的是单字词）就当没有锚点、走原来那套
 * `offset` 分段；`anchorSource` 如实说出这块是 `'explicit'` 还是 `'recent-search'` 给的。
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
 *   the returned text; with `query` it is `KB_READ_MAX_CHARS` outright, because the
 *   anchor may sit anywhere in the document. The body it resolves must still be a prefix
 *   of the document starting at character 0, with `totalChars` when the reader knows the
 *   real length — this layer slices the page and reports the paging facts.
 * @param {(context: object) => string|undefined} [options.recentQueryOf]
 *   本会话最近一次成功 `kb_search` 的检索词（`createSearchAnchorLog().recentQueryOf`）。
 *   省略时 `kb_read` 只有在模型显式传 `query` 时才锚定。
 * @param {() => number} [options.now]
 * @param {string} [options.secret] the citation secret, forwarded to `decode` when
 *   `decode` is the raw `decodeCitation`; omit when `decode` is already bound.
 * @returns {(args: object, context?: object) => Promise<object>}
 */
export function createKbRead({
  readKnowledge, decode, verdict, readLatest, recentQueryOf, now = Date.now, secret,
} = {}) {
  assertFunction(readKnowledge, 'readKnowledge');
  assertFunction(decode, 'decode');
  assertFunction(verdict, 'verdict');
  assertFunction(now, 'now');
  if (readLatest !== undefined && typeof readLatest !== 'function') {
    throw new TypeError('kb tool impl requires readLatest to be a function when given');
  }
  if (recentQueryOf !== undefined && typeof recentQueryOf !== 'function') {
    throw new TypeError('kb tool impl requires recentQueryOf to be a function when given');
  }
  if (secret !== undefined && typeof secret !== 'string') {
    throw new TypeError('kb tool impl requires secret to be a string when given');
  }

  return async function kbRead(args = {}, context = {}) {
    if (!isObjectLike(args)) throw new KbToolImplError(KB_INVALID_ARGUMENT, 'arguments-not-an-object');
    const maxChars = maxCharsOf(args.maxChars);
    const offset = offsetOf(args.offset);
    // `query` 是可选的第三种输入：给了它，本页不再"从 offset 开始的那一段"，而是
    // "命中所在的那一块"（见 `anchoredReadOf`）。空串/非字符串/控制字符是具名拒绝，
    // 与 `kb_search` 的 query 用同一套校验，免得两个工具的"合法查询"定义分家。
    const explicitQuery = args.query === undefined || args.query === null
      ? undefined
      : queryOf(args.query);
    // 没显式给就自动取：模型实测从不传 `query`（0.7.34 两条真机会话，参数全是 `query=-`），
    // 与其继续在提示词里求它，不如由工具定锚点。取不到就是 `undefined`，一切照旧。
    const autoQuery = explicitQuery === undefined ? autoAnchorOf(recentQueryOf, context) : undefined;
    const query = explicitQuery ?? autoQuery;
    const anchorSource = explicitQuery !== undefined
      ? 'explicit'
      : (autoQuery === undefined ? undefined : 'recent-search');
    // 带 `query` 时的默认页长是**安全上限**而不是 6 000：锚定的目的是一次就给全，
    // 一张 8 000 字的 sheet 若按默认 6 000 切掉尾巴，`hasMore:true` 就把模型送回了
    // 它接不住的翻页循环。调用方显式给了 `maxChars` 就仍按显式值（上限照样压得住）。
    const pageMaxChars = query !== undefined && (args.maxChars === undefined || args.maxChars === null)
      ? KB_READ_SAFE_MAX_CHARS
      : maxChars;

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
      // With `query` the anchor can be anywhere in the document, so the fetch window is
      // the whole internal ceiling ({@link KB_READ_MAX_CHARS}) — a 110k-character
      // workbook whose answer sits at ~102 000 is exactly the field case this serves.
      const body = await readLatest({
        documentId,
        maxChars: query === undefined ? fetchCharsOf({ offset, maxChars }) : KB_READ_MAX_CHARS,
        now,
      });
      if (!isObjectLike(body)) throw new KbToolImplError(KB_UPSTREAM_INVALID, 'read-latest-return');
      return deepFreeze(finishRead({
        body, maxChars: pageMaxChars, offset, now, documentId, query, anchorSource,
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
      maxChars: pageMaxChars,
      offset,
      now,
      citationId,
      documentId: payload.documentId,
      payloadRevision: payload.revision,
      query,
      anchorSource,
    }));
  };
}
