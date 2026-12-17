/**
 * Result cards for `kb_search` / `kb_read`, registered on `tool.call.toolview`
 * (kind `keyed`, `key` = the **wire** tool name), again as pure descriptions.
 *
 * Three rules in this file exist because each fixes a way the card could lie:
 *
 * 1. **Coverage is never hidden.** `coverage.complete !== true` renders
 *    「覆盖不完整（已扫描 N）」 on its own line. A group-space walk has no
 *    completeness proof (`../kb/tools-impl.mjs` keeps `complete` at `'unknown'`
 *    whenever a group root was covered), so an empty-looking result is often an
 *    *incomplete* scan rather than a small corpus. Silently rendering "0 hits"
 *    would read as evidence of absence.
 * 2. **`evidenceState: 'stale'` survives to the UI as `stale: true`.** The design
 *    keeps stale excerpts in the result set and forbids using them as current
 *    evidence; the card is where that distinction becomes visible, so it must not
 *    be flattened into the label.
 * 3. **No href is never a link.** A hit carries a `citationId`, not a URL: cloud
 *    download addresses are short-lived signed URLs and never reach a session
 *    (`../kb/citation.mjs`). An empty `url` therefore renders as text, and a
 *    non-http/relative URL (`javascript:`, `data:`, …) is refused as well — a
 *    synthesised or hostile href is worse than no link at all.
 * 4. **A single document is not a hit list.** `kb_read` returns one body
 *    (`{ citationId, text, title, path, revision, truncated }`), so feeding it to
 *    the hit renderer would print 「没有命中」 for a *successful* read — a false
 *    miss, which reads as evidence of absence. `meta.document`
 *    (`KB_OUTPUT.presentationMeta` in `../kb/tools.mjs`, computed from the
 *    `kb_read` value) is rendered by its own branch, and a raw flat read body is
 *    accepted as that same branch so a Host that forwards the result instead of
 *    the meta still cannot produce the lie.
 *
 * Where the meta comes from: `render(meta)` is handed the kernel's persisted
 * `output.presentationMeta(args, value)` for this call (`block.meta` on the result
 * node — see `./index.mjs`). The model-visible text is `KB_OUTPUT.render`'s **stripped**
 * view (`../kb/tools.mjs`): it never carries `citationId`, `score` or the route, which
 * is why this file has no business parsing that text — and why a row's link and score
 * can only ever come from the meta it was handed.
 *
 * The Host adapts these descriptions to React `h()` or the DOM; this file imports
 * nothing, holds no state, and never touches `window`.
 */

/** The wire tool names these views are keyed by. Order is display order. */
export const KB_CARD_TOOL_NAMES = Object.freeze(['kb_search', 'kb_read']);

/**
 * Only an absolute http(s) address or a Host-relative path may become an anchor.
 * Everything else is rendered as plain text with `hrefRejected: true`.
 */
const SAFE_HREF = /^(?:https?:\/\/|\/)/iu;
/** Whitespace and C0 controls in a URL: a split link and a log/header injection risk. */
const UNSAFE_HREF_CHARS = /[\s\u0000-\u001f\u007f]/u;

const COPY = Object.freeze({
  zh: Object.freeze({
    searchTitle: '知识库检索结果',
    readTitle: '知识库读取结果',
    subtitle: '命中 {count} 条',
    documentSubtitle: '正文 {count} 篇',
    empty: '没有命中',
    coverageComplete: '覆盖完整（已扫描 {scanned}）',
    coverageIncomplete: '覆盖不完整（已扫描 {scanned}）',
    coverageUnknown: '，完整度无法确认（群空间无精确完整性证明）',
    coverageFailures: '；{count} 组根读取失败',
    staleBadge: '摘录可能过期',
    truncatedNotice: '正文已截断，仅展示部分正文',
    revisionLine: '版本：{value}',
    indexLine: '索引：{state}',
    untitled: '未命名条目',
  }),
  en: Object.freeze({
    searchTitle: 'Knowledge base search results',
    readTitle: 'Knowledge base read',
    subtitle: '{count} hit(s)',
    documentSubtitle: '{count} document(s)',
    empty: 'No hits',
    coverageComplete: 'Coverage complete ({scanned} scanned)',
    coverageIncomplete: 'Coverage incomplete ({scanned} scanned)',
    coverageUnknown: '; completeness cannot be confirmed (group spaces carry no completeness proof)',
    coverageFailures: '; {count} root(s) failed',
    staleBadge: 'excerpt may be stale',
    truncatedNotice: 'the body is truncated; only part of it is shown',
    revisionLine: 'Revision: {value}',
    indexLine: 'Index: {state}',
    untitled: 'Untitled hit',
  }),
});

function copyFor(locale) {
  return String(locale ?? '').toLowerCase().startsWith('en') ? COPY.en : COPY.zh;
}

/** Fill `{name}` placeholders; an unknown placeholder is left verbatim. */
function format(template, variables) {
  return String(template).replace(/\{([A-Za-z]+)\}/gu, (match, name) => (
    Object.hasOwn(variables, name) ? String(variables[name]) : match
  ));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textOf(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/**
 * The hits to render.
 *
 * `kb_search` returns `{ hits, … }`; a single hit may also arrive as `hit`/`doc`
 * from a Host that forwards one row. A malformed `meta` yields no rows instead of
 * throwing: a card that throws blanks the whole tool result, while an empty card
 * still shows coverage.
 */
function hitsOf(meta) {
  if (!isObject(meta)) return [];
  if (Array.isArray(meta.hits)) return meta.hits.filter(isObject);
  if (isObject(meta.document)) return []; // the single-document branch owns it
  const single = meta.hit ?? meta.doc;
  return isObject(single) ? [single] : [];
}

/**
 * The single-document branch, when this meta describes one document.
 *
 * Two accepted shapes, in order:
 *
 * 1. `meta.document` — what `kb_read`'s presentation hook emits
 *    (`KB_OUTPUT.presentationMeta` in `../kb/tools.mjs`).
 * 2. a flat `kb_read` body (`{ citationId, title, path, text | textLength, … }`) —
 *    so a Host that forwards the raw result instead of the meta still gets a card
 *    instead of a false 「没有命中」.
 *
 * @returns {object|undefined} `undefined` for a hit list (or an empty meta).
 */
function documentOf(meta) {
  if (!isObject(meta)) return undefined;
  if (isObject(meta.document)) {
    const document = { ...meta.document };
    // `truncated` is a sibling of `document` in the tool's meta; accept it inside
    // the document too, so either placement is legible as a cut.
    if (typeof document.truncated !== 'boolean' && typeof meta.truncated === 'boolean') {
      document.truncated = meta.truncated;
    }
    return document;
  }
  if (Array.isArray(meta.hits)) return undefined;
  const isBody = typeof meta.text === 'string' || Number.isSafeInteger(meta.textLength);
  if (!isBody) return undefined;
  const document = { citationId: meta.citationId, title: meta.title, path: meta.path, href: meta.href };
  if (isObject(meta.revision)) document.revision = meta.revision;
  if (typeof meta.truncated === 'boolean') document.truncated = meta.truncated;
  return document;
}

/** The version a document head shows: the revision's `version`, else its parser. */
function revisionValueOf(document) {
  const revision = isObject(document?.revision) ? document.revision : undefined;
  if (revision === undefined) return undefined;
  return textOf(revision.version) ?? textOf(revision.parserVersion);
}

/**
 * Decide one row, including whether its `url` may become a link.
 *
 * `href` is only present when the address is real and safe; the key is omitted (not
 * set to `''`) so a Host that does `row.href && h('a', …)` cannot be fooled by an
 * empty string, and so a "renders as text" path is the default rather than a
 * special case.
 *
 * `hit.href` is the Host-built open route (`/plugins/ecpan-kb/open/<token>`);
 * `hit.url` is the legacy field. Both go through the same screen — a route the
 * Host built is not automatically trusted just because it came from the Host.
 */
function rowOf(hit, index, copy) {
  const title = textOf(hit.title);
  const path = textOf(hit.path);
  const label = title ?? path ?? textOf(hit.documentId) ?? copy.untitled;
  const secondary = path !== undefined && path !== label ? path : undefined;
  const rawUrl = textOf(hit.href) ?? textOf(hit.url);

  const row = { label, stale: hit.evidenceState === 'stale' || hit.stale === true };
  if (secondary !== undefined) row.secondary = secondary;
  if (row.stale) row.badge = copy.staleBadge;
  if (rawUrl !== undefined) {
    if (SAFE_HREF.test(rawUrl) && !UNSAFE_HREF_CHARS.test(rawUrl)) row.href = rawUrl;
    else row.hrefRejected = true;
  }
  const excerpt = textOf(hit.excerpt);
  if (excerpt !== undefined) row.excerpt = excerpt;
  // The durable handle a Host can turn into the open route itself; never a URL.
  const citationId = textOf(hit.citationId);
  if (citationId !== undefined) row.citationId = citationId;
  if (typeof hit.score === 'number' && Number.isFinite(hit.score)) row.score = hit.score;
  row.index = index;
  return row;
}

/**
 * The one coverage line, always rendered.
 *
 * `complete` is only ever `true`, `false` or `'unknown'` (`KB_COVERAGE_VALUES` in
 * `../kb/tools-impl.mjs`); anything else is treated as unknown, which is the
 * non-committal-but-honest reading.
 */
function coverageOf(meta, copy) {
  const raw = isObject(meta?.coverage) ? meta.coverage : {};
  const complete = raw.complete === true ? true : raw.complete === false ? false : 'unknown';
  const scanned = Number.isSafeInteger(raw.scannedCount) && raw.scannedCount >= 0 ? raw.scannedCount : 0;
  const failures = Array.isArray(raw.failures) ? raw.failures.length : 0;

  let text = format(complete === true ? copy.coverageComplete : copy.coverageIncomplete, { scanned });
  if (complete === 'unknown') text += copy.coverageUnknown;
  else if (complete === false && failures > 0) text += format(copy.coverageFailures, { count: failures });

  return Object.freeze({
    complete,
    scannedCount: scanned,
    failures,
    tone: complete === true ? 'success' : 'warning',
    text,
  });
}

/** `index?: { state }` from the search body, or a bare string. */
function indexLineOf(meta, copy) {
  const index = meta?.index;
  const state = textOf(index?.state) ?? textOf(index);
  return state === undefined ? undefined : format(copy.indexLine, { state });
}

/**
 * Render one card.
 *
 * `text` is the complete visible text (title, subtitle, every row, the coverage
 * line). It exists so a Host has an honest plain-text fallback and so a test can
 * assert the visible content without a DOM or a React tree.
 */
function renderCard(key, meta, copy) {
  const document = documentOf(meta);
  const hits = document === undefined ? hitsOf(meta) : [];
  const rows = document === undefined
    ? hits.map((hit, index) => rowOf(hit, index, copy))
    : [rowOf(document, 0, copy)];
  const title = key === 'kb_read' ? copy.readTitle : copy.searchTitle;
  const subtitle = document === undefined
    ? format(copy.subtitle, { count: rows.length })
    : format(copy.documentSubtitle, { count: rows.length });
  const indexLine = indexLineOf(meta, copy);
  const revisionValue = document === undefined ? undefined : revisionValueOf(document);
  const truncated = document !== undefined && document.truncated === true;

  // Coverage describes a *scan*. A read performs none, so a read without a coverage
  // block reports `coverage: null` rather than a fabricated 「已扫描 0」 — the latter
  // would describe a scan that never happened. A Host that does supply one keeps the
  // existing rule unchanged (`complete !== true` must still be said out loud).
  const coverageApplies = document === undefined || isObject(meta?.coverage);
  const coverage = coverageApplies ? coverageOf(meta, copy) : null;

  const lines = coverage === null ? [] : [coverage.text];
  if (indexLine !== undefined) lines.push(indexLine);
  if (revisionValue !== undefined) lines.push(format(copy.revisionLine, { value: revisionValue }));
  if (truncated) lines.push(copy.truncatedNotice);
  if (rows.length === 0) lines.push(copy.empty);

  const textParts = [title, subtitle];
  for (const row of rows) {
    textParts.push([row.label, row.secondary, row.badge].filter(Boolean).join(' · '));
  }
  textParts.push(...lines);

  const card = {
    kind: 'card',
    key,
    title,
    subtitle,
    count: rows.length,
    empty: rows.length === 0,
    rows,
    coverage,
    coverageText: coverage === null ? '' : coverage.text,
    lines,
    text: textParts.join('\n'),
  };
  if (document !== undefined) {
    // A Host needs one flag to tell the two layouts apart; the fields a card draws
    // stay in `rows`, so there is exactly one place a row's label/link comes from.
    card.document = true;
    card.truncated = truncated;
    if (revisionValue !== undefined) card.revision = revisionValue;
  }
  return card;
}

/**
 * Build the two keyed tool views.
 *
 * @param {{ locale?: string }} [options] `zh` (default) or `en`.
 * @returns {{ views: ReadonlyArray<{ key: string, render: (meta?: object) => object }> }}
 */
export function createKbCardViews({ locale = 'zh' } = {}) {
  const copy = copyFor(locale);
  return Object.freeze({
    views: Object.freeze(KB_CARD_TOOL_NAMES.map((key) => Object.freeze({
      key,
      render: (meta) => renderCard(key, meta, copy),
    }))),
  });
}

export default createKbCardViews;
