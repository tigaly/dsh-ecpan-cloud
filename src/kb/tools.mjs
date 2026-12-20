/**
 * Knowledge-base tool visibility, refusal and delegation.
 *
 * The switch itself lives in the Session log (`./state.mjs`). This module is the
 * three layers that make a closed switch mean *closed*, and the only file that
 * knows how a `kb_*` call reaches its implementation:
 *
 * 1. **Visibility** — `agent.ctx.tools.restrict({ deny })` masks the inherited
 *    registrations, so a *new* model step is offered no `kb_*` schema at all.
 * 2. **Refusal** — `agent.ctx.tools.guard(...)` is the monotonic, synchronous
 *    denial point after `tools/pre-execute`, so a call declared in an earlier
 *    step of the same turn cannot slip through the gap between the two.
 * 3. **Re-check** — the tool body asks again before it delegates. This is the
 *    only layer that also covers a program (PTC) call and a call that arrives
 *    with no Agent at all, and it is the layer that keeps a stale restriction
 *    from ever reading as permission.
 *
 * Kernel facts shaping the code (read from the running 0.3.0-rc.2 install):
 *
 * - `restrict()` must be called on a **scoped** context (`agent.ctx`); an
 *   unscoped call throws, and `deny` accepts a name nothing registers yet
 *   (`dsh-tools/src/index.ts:273-295`) — which is exactly this tool's situation
 *   before its definition is registered.
 * - `restrict()` and `guard()` both return the exact disposer
 *   (`index.ts:295`, `:583`), so the pair is lifted by disposing it, never by
 *   "installing nothing".
 * - `command/done` carries no command name (`docs/knowledge-base/DESIGN.md:320-322`),
 *   so a settle is matched by recomputing the projection, never by a name.
 * - The live `Agent` exposes `session` and an Agent-scoped `ctx`
 *   (`dsh-agent/src/runtime-types.ts:190-203`), which is why an Agent — not a
 *   Session — is what a gate entry is keyed by.
 *
 * Everything is injected: no cordis context, no clock, no filesystem, so the
 * whole file is exercised with fakes.
 */

// The one thing this layer does not own: the *shape* of a hit's presentation. The
// body module owns that shape (`./tools-impl.mjs`), so the output hook delegates to
// it instead of carrying a second copy that could drift.
import {
  KB_READ_ANCHOR_LEAD_CHARS,
  KB_READ_DEFAULT_MAX_CHARS,
  KB_READ_SAFE_MAX_CHARS,
  kbModelView,
  kbPresentationMeta,
  toLosslessJson,
} from './tools-impl.mjs';

/**
 * The three tool names this switch owns. Frozen because it doubles as the deny
 * mask: a mask that a caller could append to would silently widen the gate.
 *
 * `kb_index` is a tool and not a hidden side effect on purpose: filling the index
 * costs hundreds of provider requests, so the crawl is only ever reached when the
 * model (or the user, via `/kb index`) asks for it — and it is gated by the same
 * switch as the two read tools.
 */
export const KB_TOOL_NAMES = Object.freeze(['kb_search', 'kb_read', 'kb_index']);

/** The stable code every closed-switch refusal carries. */
export const KB_DISABLED = 'KB_DISABLED';

/** Codes {@link KbToolError} may carry. */
export const KB_TOOL_ERROR_CODES = Object.freeze([
  KB_DISABLED,
  'KB_AGENT_REQUIRED',
  'KB_SESSION_REQUIRED',
]);

const ERROR_MESSAGES = Object.freeze({
  [KB_DISABLED]: '本会话知识库未开启',
  KB_AGENT_REQUIRED: 'The call carries no Agent, so the per-Session knowledge switch cannot be read.',
  KB_SESSION_REQUIRED: 'The Agent exposes no Session, so the knowledge switch cannot be read.',
});

/**
 * A refusal raised by this module.
 *
 * `code` is stable and safe to log; the message is fixed per code and never
 * interpolates document text, so nothing here can leak a file name into a log.
 */
export class KbToolError extends Error {
  #code;

  constructor(code, message) {
    if (!KB_TOOL_ERROR_CODES.includes(code)) {
      throw new TypeError(`Unknown KB tool error code: ${String(code)}`);
    }
    super(typeof message === 'string' && message ? message : ERROR_MESSAGES[code]);
    this.name = 'KbToolError';
    this.#code = code;
  }

  get code() { return this.#code; }

  toJSON() {
    return { name: 'KbToolError', code: this.#code, message: ERROR_MESSAGES[this.#code] };
  }
}

/**
 * The one refusal text a closed switch produces.
 *
 * It names the switch, never the registry: the historical bug this replaces
 * told users the tool "does not exist" when the real cause was that the
 * knowledge base was not switched on for the Session.
 */
function disabledReason(toolName) {
  return `知识库未开启：本会话的 /kb 开关处于关闭状态，${toolName} 不可用（需要时请先执行 /kb on）。`;
}

/** A projection read may be a boolean or the record `readKbEnabled` returns. */
function enabledFrom(value) {
  if (value === true) return true;
  return value !== null && typeof value === 'object' && value.enabled === true;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function assertFunction(value, field) {
  if (typeof value !== 'function') {
    throw new TypeError(`createKbToolDefinitions requires ${field} to be a function`);
  }
}

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

/* -------------------------------------------------------------------------- */
/* Layer 3: the definitions                                                    */
/* -------------------------------------------------------------------------- */

/**
 * `kb_search` arguments. Keywords are limited to the subset
 * `assertSupportedJsonSchema` accepts — adding `minimum`/`format` here would
 * make the definition fail registration in the real host.
 */
const KB_SEARCH_PARAMETERS = deepFreeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      type: 'string',
      description: '要检索的内容：文件名、标题、正文关键词或空间名。',
    },
    rootIds: {
      type: 'array',
      items: { type: 'string' },
      description: '限定在哪些已授权根内检索；省略表示全部已授权根。',
    },
    limit: { type: 'integer', description: '返回命中数，默认 6。' },
    maxDepth: { type: 'integer', description: '目录递归深度上限，默认 6。' },
    maxItemsPerRoot: { type: 'integer', description: '每个根的扫描条目上限，默认 2000。' },
    strictFreshness: {
      type: 'boolean',
      description: '为 true 时直接剔除 evidenceState 为 stale 的命中；默认保留并标注。',
    },
    live: {
      type: 'boolean',
      description: '为 true 时等到云端元数据检索跑完（云端走一次 HTTP，实测可达数十秒）；'
        + '默认只等一个很短的预算（约 2 秒），超时就用本地索引的结果并标注 complete: "unknown"。',
    },
  },
  required: ['query'],
});

const KB_READ_PARAMETERS = deepFreeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    documentId: {
      type: 'string',
      description: 'kb_search 命中里的 documentId；必须与 mode:"latest" 一起用，读取该文档的最新版本。',
    },
    mode: {
      type: 'string',
      enum: ['latest'],
      description: '用 documentId 读取最新版本时传 "latest"；documentId 与 citationId 都不要同时给。',
    },
    citationId: {
      type: 'string',
      description: '可选：宿主侧引用句柄（kb_search 命中由宿主换成它）。'
        + '模型通常拿不到它；只有宿主显式提供时才用它精确取回旧版本，与 documentId 二选一。',
    },
    maxChars: {
      type: 'integer',
      // 这两个数字从实现里取，不写死：它们曾经以 `硬顶 120000` 的形式写在描述里，而模型
      // 恰好照着它显式传了 60000/120000，拿到 49 931 字，超过落盘阈值被框架存成临时文件，
      // 只好去 grep 文件。描述与实现同源，是这类"文档诱导出的 bug"的唯一长期解法。
      description: `单次返回的正文上限，默认 ${KB_READ_DEFAULT_MAX_CHARS}，安全上限 ${KB_READ_SAFE_MAX_CHARS}。`
        + `传更大的值只会被压到 ${KB_READ_SAFE_MAX_CHARS}，不会报错——单次结果超过这个长度会被框架落盘成文件，`
        + '模型只能看到首尾，反而更慢。要多读正文请用 offset 分段，不要加大这个值；'
        + '正文里引号、反斜杠、换行多时实际返回的字数会更少（以 returnedChars 为准）：那是为了连同转义一起算，'
        + '保证整段结果不被落盘；'
        + 'truncated 为 true 时 textLength 仍是全文长度，可据此判断还差多少。',
    },
    offset: {
      type: 'integer',
      description: '从正文第 offset 个字符（0 起算）开始返回，默认 0。'
        + '长文档分段读：第一段用 offset:0，之后把上一次结果里的 nextOffset（= offset + returnedChars）'
        + '原样传回来，直到 hasMore 为 false。'
        + '带 query 时 offset 是**命中块内**的偏移（不是全文偏移）：只有 hasMore 为 true 才需要它。'
        + 'offset 超过全文长度不报错：返回空正文、hasMore:false、正确的 textLength，并在 notice 里说明。',
    },
    query: {
      // 这个参数就是"快"的来源：0.7.32/0.7.33 两轮真机都证明模型接不住 offset 翻页
      // （6~7 次 kb_read 全是 offset:0，反复拿同一段 12 950 字）。所以定位交给工具，
      // 模型只需要把"它检索时用的词"带进来。
      //
      // 0.7.34 又证了一次：即使提示词要求传，模型也**一次都没传**（官方 39 s / 公司 234 s
      // 两条会话，参数全是 `query=-`）。所以不传时工具自己取本会话最近一次 kb_search 的
      // 检索词当锚点，这个参数降级为"有多个检索词时点名用哪一个"。
      type: 'string',
      description: '可选：你检索这个文档用的词（例如"风险防控智慧监督平台"）。'
        + '**通常不用传**：不给时工具自动用本会话最近一次 kb_search 的检索词定位'
        + '（结果里 anchorSource 为 "recent-search"）；显式给了就以你给的词为准（anchorSource 为 "explicit"）。'
        + '有锚点就一次返回**命中所在的那一块**，而不是从正文开头的一段：'
        + 'xlsx 正文按 `=== Sheet: 名称 ===` 分块，命中在某张 sheet 里就返回该表全文；'
        + 'pptx 按 `--- Slide N ---` 分页、PDF 按 `--- Page N ---` 分页（第 1 页没有标记，'
        + '它前面的那一段就是 Page 1）、扫描件 PDF 按 `--- Page N OCR ---` 分页，命中在哪一页就给哪一整页；'
        + `这些标记都没有的文档返回命中前后各 ${KB_READ_ANCHOR_LEAD_CHARS} 字的窗口（两端用 … 标明截断）。`
        + '结果里的 anchoredAt 是命中在全文中的字符偏移，block 是命中所在的块名（sheet 名 / Slide 2 / Page 3 / Page 3 OCR）。'
        + '整块已经给全时 hasMore 为 false，**不要再读**；只有 hasMore 为 true 时才用 offset 继续，'
        + '此时 offset 与 nextOffset 都是块内偏移（把同一个 query 一起传回来）。'
        + 'query 至少 2 个字符；整句问题先拆成词（单字词不作锚点）。定位不到时照常分段读，并在 notice 里说明。',
    },
  },
  required: [],
});

/**
 * `kb_index` arguments.
 *
 * The bounds live in the descriptions, not in `minimum`/`maximum`: the same
 * supported-keyword subset the two other schemas are limited to applies here, and
 * the body enforces the range itself (`chunk` 1..500), which is the place that can
 * refuse rather than silently clamp.
 */
const KB_INDEX_PARAMETERS = deepFreeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    rootIds: {
      type: 'array',
      items: { type: 'string' },
      description: '限定在哪些已授权根内建索引；省略表示全部已授权根。',
    },
    chunk: {
      type: 'integer',
      description: '本次最多新增多少个文档；已入库的不重复下载，省略默认 120（上限 500）。',
    },
    paths: {
      type: 'array',
      items: { type: 'string' },
      description: '只重建这些文件：元素必须是 kb_search 命中里出现过的 path（原样照抄，不要自己拼）。'
        + '给了 paths 就只重新索引这些文件（按 (空间, 目录) 分组，每组只走那一个目录），'
        + '而不是整棵树；解析不到的 path 会以 KB_INDEX_PATH_UNKNOWN 具名拒绝。'
        + '与 rootIds 同时给出时 paths 决定"哪些文件"，rootIds 仍限定"哪些空间"，两者都不会被忽略；'
        + '本会话用 /kb spaces 限定的范围同样生效。',
    },
    mode: {
      type: 'string',
      enum: ['incremental', 'full'],
      description: 'incremental（默认）：已入库且 revision 未变的文档不再下载。'
        + 'full：回填——只重新下载"还缺可读正文"的文档（老索引只有检索词、没有可读原文的那批），'
        + '已经有正文的文档算 unchanged、不再重读。一次跑不完时 continues 为 true，'
        + '下一次运行会从未处理的部分继续，所以对同一批文档重复调用是推进而不是重做；'
        + '与 paths 一起用时只回填指定的那几个文件。',
    },
  },
  required: [],
});

/**
 * The canonical output contract every definition declares.
 *
 * Deliberately permissive (`additionalProperties: true`): the hit/receipt shape
 * belongs to the search and read implementations, and a strict schema here
 * would either reject their fields or force this file to own their contract.
 * `render` is the only thing a body cannot own, because the kernel requires it
 * on the definition.
 *
 * `presentationMeta` is the kernel's optional **presentation** hook
 * (`ToolOutputDefinition.presentationMeta?(args, value)`): the Host stores its
 * return value on the tool result node (`block.meta`) for the Client card, while
 * `render` stays the only thing the *model* sees. That split is why the card's
 * fields — the open-route `href` above all — never reach the conversation: passing
 * them through the value would put a UI link in the model's context.
 */
const KB_OUTPUT = Object.freeze({
  schema: deepFreeze({ type: 'object', additionalProperties: true }),
  /**
   * What the **model** reads.
   *
   * Prints `kbModelView(value)` — the result **projected onto an allowlist**
   * (`MODEL_VISIBLE_FIELDS` in `tools-impl.mjs`) — not the raw value. The direction is
   * the contract: a denylist only names what someone remembered to exclude, so every
   * future result field would default to visible, while an allowlist keeps an unnamed
   * field invisible until it is added on purpose. The fields left out are the ones the
   * card owns: `citationId` (a signed handle in the model's context is a handle it can
   * be talked into repeating), `score` (already expressed by the result order), the
   * open route `href`, the read body's stable-link verdict and the icon paths. The
   * model keeps what it can act on: `documentId`, title, path, revision,
   * `evidenceState`, `coverage`, `excerpt`, and `kb_read`'s text.
   */
  render(_args, value) {
    const view = kbModelView(value);
    let text;
    try {
      text = JSON.stringify(view, null, 2);
    } catch {
      text = undefined;
    }
    return [{ type: 'text', text: typeof text === 'string' ? text : String(view) }];
  },
  presentationMeta(_args, value) {
    // `null` is the honest "this shape has no presentation" answer; a thrown hook
    // would blank the card, and an empty `{ hits: [] }` would render as "no matches".
    return kbPresentationMeta(value) ?? null;
  },
});

/**
 * The output keys this module declares, by name, derived from {@link KB_OUTPUT}.
 *
 * Exists so a check or an operator can answer "is the presentation hook actually
 * declared?" without calling it and without trusting a hardcoded string: the list is
 * computed from the same object the kernel reads, so it cannot claim a hook that is
 * not there (and `JSON.stringify` of this module is the witness).
 */
export const KB_OUTPUT_HOOKS = Object.freeze(Object.keys(KB_OUTPUT));

/**
 * Best-effort root hint for the search description.
 *
 * Called with no arguments exactly once, at definition time: a probe that needs
 * a Session throws and simply contributes nothing, which keeps the description
 * static (the kernel projects it per registration) instead of lying about a
 * per-Session root list.
 */
function rootsHint(describeRoots) {
  if (typeof describeRoots !== 'function') return '';
  let described;
  try {
    described = describeRoots();
  } catch {
    return '';
  }
  const candidates = Array.isArray(described) ? described : [described];
  const roots = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const text = candidate.trim();
    if (text && !roots.includes(text)) roots.push(text);
  }
  // "authorized", not "searchable": a Session scope (`/kb spaces`) may narrow what this
  // call actually searches, and this hint is projected once per registration, so it
  // cannot know that scope. Claiming "currently searchable" would be a static lie.
  return roots.length > 0 ? ` 已授权根（本会话可用 /kb spaces 收窄）：${roots.join('；')}。` : '';
}

/**
 * Resolve the Agent a call runs for.
 *
 * The body needs the Agent before anything else: the switch is per Session and
 * a native root lets a call arrive with no Agent at all, so "no Agent" is a
 * refusal, never an implicit allow.
 */
function resolveAgent({ exec, agentResolver }) {
  if (isObjectLike(exec?.agent)) return exec.agent;
  if (typeof agentResolver === 'function') {
    const resolved = agentResolver(exec);
    if (isObjectLike(resolved)) return resolved;
  }
  throw new KbToolError('KB_AGENT_REQUIRED');
}

function resolveSession({ agent, exec }) {
  if (isObjectLike(agent?.session)) return agent.session;
  if (isObjectLike(exec?.session)) return exec.session;
  throw new KbToolError('KB_SESSION_REQUIRED');
}

/**
 * Build the three tool definitions.
 *
 * Each `execute` runs the three-step body order: **Agent → switch → delegate**.
 * The switch is read again here even though the gate already refused, because a
 * tool body is also reachable from a program call and from a call dispatched
 * against a declaration captured before the switch moved.
 *
 * @param {object} options
 * @param {(args: object, context: object) => Promise<unknown>} options.search
 * @param {(args: object, context: object) => Promise<unknown>} options.read
 * @param {(args: object, context: object) => Promise<unknown>} options.index
 *   the index trigger (`createKbIndex`'s body). Required for the same reason the
 *   other two are: a declared tool with no body behind it is a schema the model can
 *   call and nothing can serve.
 * @param {(session?: object) => string | readonly string[]} [options.describeRoots]
 * @param {(session: object) => boolean | { enabled: boolean }} options.isEnabledForSession
 *   the same probe the prompt section uses; required, because a definition
 *   without it would be a fail-open body.
 * @param {(exec: object) => object | undefined} [options.agentResolver]
 *   fallback for a call whose `exec.agent` is absent (for example a test double).
 * @returns {readonly object[]} one definition per name in {@link KB_TOOL_NAMES}.
 */
export function createKbToolDefinitions({
  search,
  read,
  index,
  describeRoots,
  isEnabledForSession,
  agentResolver,
} = {}) {
  assertFunction(search, 'search');
  assertFunction(read, 'read');
  assertFunction(index, 'index');
  assertFunction(isEnabledForSession, 'isEnabledForSession');
  if (describeRoots !== undefined && typeof describeRoots !== 'function') {
    throw new TypeError('createKbToolDefinitions describeRoots must be a function when given');
  }
  if (agentResolver !== undefined && typeof agentResolver !== 'function') {
    throw new TypeError('createKbToolDefinitions agentResolver must be a function when given');
  }

  /**
   * One accepted call: resolve the Agent, re-read the switch, then delegate.
   * The context handed to the implementation is frozen so a body cannot rewrite
   * the identity it was admitted under.
   */
  async function run(toolName, handler, args, exec) {
    const agent = resolveAgent({ exec, agentResolver });
    const session = resolveSession({ agent, exec });
    let enabled = false;
    try {
      enabled = enabledFrom(isEnabledForSession(session));
    } catch {
      // An unreadable switch is a closed switch: refusing is recoverable, a
      // wrong read is a disclosure.
      enabled = false;
    }
    if (!enabled) {
      throw new KbToolError(KB_DISABLED, disabledReason(toolName));
    }
    const context = Object.freeze({ agent, session, exec, describeRoots });
    // 内核要求工具返回值可无损 JSON 化；上游搜索结果的畸形字段（`undefined`/`NaN`/
    // `Date`）曾让 `kb_search` 以 `value is not lossless JSON` 整体失败。在唯一的出口
    // 处规范化一次，模型拿到的是可用结果，而不是"这个工具坏了"。
    return toLosslessJson(await handler(args ?? {}, context));
  }

  const hint = rootsHint(describeRoots);

  return Object.freeze([
    Object.freeze({
      name: 'kb_search',
      description: '在本会话授权范围内的群组空间/云盘群组空间里检索内部资料，命中带 documentId（用 kb_read 读正文）；'
        + '若本会话用 /kb spaces 限定了检索空间，只在这些空间内检索（rootIds 只能在限定范围内再收窄，不能放宽）；'
        + '结果里的 coverage 描述实际扫描覆盖度，evidenceState 描述摘录新鲜度。'
        + `${hint}`,
      parameters: KB_SEARCH_PARAMETERS,
      output: KB_OUTPUT,
      execute(args, exec) {
        return run('kb_search', search, args, exec);
      },
    }),
    Object.freeze({
      name: 'kb_read',
      description: '用 kb_search 命中里的 documentId + mode:"latest" 取回该文档的最新正文；'
        + '若宿主提供了引用句柄，也可用 citationId 精确取回那一版（模型通常拿不到它）。'
        + '调用前会重新校验授权、祖先链与 revision。'
        + '读长文档**不用你传 query**：工具会自动用本会话最近一次 kb_search 的检索词定位，'
        + '直接返回命中所在的那一块'
        + '（xlsx 按 `=== Sheet: 名称 ===` 给整张表、pptx 按 `--- Slide N ---` 给整页、'
        + 'PDF 按 `--- Page N ---` 给整页（第 1 页无标记，它前面那一段就是 Page 1）、'
        + '扫描件 PDF 按 `--- Page N OCR ---` 给整页；这些标记都没有的文档给命中前后各 '
        + `${KB_READ_ANCHOR_LEAD_CHARS} 字的窗口），整块给全时 hasMore 为 false，不必再翻页；`
        + '结果里的 anchorSource 说明这块锚点是自动取的（"recent-search"）还是你显式传的（"explicit"）。'
        + `单次只返回一段正文（≤ ${KB_READ_SAFE_MAX_CHARS} 字，整段结果不进落盘）：`
        + '更长文档用 offset 接着读，结果里的 offset / returnedChars / hasMore / nextOffset 说明这一段在哪、下一段从哪开始。',
      parameters: KB_READ_PARAMETERS,
      output: KB_OUTPUT,
      execute(args, exec) {
        return run('kb_read', read, args, exec);
      },
    }),
    Object.freeze({
      name: 'kb_index',
      description: '把本会话已授权根里的资料抓成本地正文索引（显式触发、有上限、可续跑）。'
        + '若本会话用 /kb spaces 限定了检索空间，只给这些空间建索引；'
        + '当 kb_search 返回的 bodyIndex.ok 为 false（本地索引还没建）或结果被 truncated 时，调用它把正文索引建起来；'
        + '单次最多新增 chunk 个文档（默认 120，上限 500），未跑完时结果里的 continues 为 true，'
        + '按 chunk 再调用几次即可继续推进同一批资料。'
        + '只更新命中里的某几个文件时传 paths（照抄命中的 path），不必整棵树重走；'
        + '需要回填已入库但还没有可读正文的文档（例如老索引只能用检索词拼出来）时传 mode:"full"：'
        + '它只重读缺正文的那批，已有正文的算 unchanged，所以重复调用会一路推进而不是反复重做同一批。'
        + '它会真实下载并解析文件，比检索昂贵得多，索引已建好且结果未被截断时不要反复调用。'
        + `${hint}`,
      parameters: KB_INDEX_PARAMETERS,
      output: KB_OUTPUT,
      execute(args, exec) {
        return run('kb_index', index, args, exec);
      },
    }),
  ]);
}

/* -------------------------------------------------------------------------- */
/* Layers 1 + 2: visibility and refusal                                        */
/* -------------------------------------------------------------------------- */

/**
 * The monotonic guard installed while the switch is closed.
 *
 * Synchronous and stateless: it cannot consult the projection (guards are
 * synchronous by contract), and it must not need to — the pair that installs it
 * is only present while the switch reads closed, and every event that can move
 * the switch replaces the pair.
 *
 * It only refuses the names it owns, so an Agent whose knowledge base is off
 * keeps every other tool.
 */
function kbToolGuard(execution) {
  const name = execution?.name;
  if (typeof name !== 'string' || !KB_TOOL_NAMES.includes(name)) return undefined;
  return Object.freeze({
    reason: disabledReason(name),
    info: Object.freeze({ name: 'KbToolError', code: KB_DISABLED }),
  });
}

/**
 * Build the per-Agent gate.
 *
 * @param {object} options
 * @param {(session: object) => boolean | { enabled: boolean }} options.readEnabled
 *   the projection read; a throw reads as closed.
 * @param {{ tools?: object, agents?: { list: () => object[] } }} [options.registries]
 *   fallbacks for a context that is not an Agent scope (tests, or a host that
 *   publishes the same services elsewhere); used only when `agent.ctx.tools` is
 *   absent.
 * @returns {{
 *   applyTo(agent: object): void,
 *   forget(agent: object): void,
 *   disposeAll(): void,
 *   onSessionEvent(session: object, event: object): void,
 * }}
 */
export function createKbToolGate({ readEnabled, registries } = {}) {
  if (typeof readEnabled !== 'function') {
    throw new TypeError('createKbToolGate requires readEnabled(session); the switch is read from the Session projection, never cached here');
  }
  if (registries !== undefined && !isObjectLike(registries)) {
    throw new TypeError('createKbToolGate registries must be an object when given');
  }
  const fallbackTools = registries?.tools;
  const agentRegistry = registries?.agents;

  /**
   * One entry per Agent: the shape it currently wears plus the exact disposers
   * that produce it. Keyed by the Agent object so a repeated `applyTo` can be
   * made a no-op without ever stacking a second restriction, and so `forget()`
   * releases the pair of an Agent that is going away.
   */
  const entries = new Map();

  function toolsFor(agent) {
    /**
     * The Agent's scoped registry, injected **or** looked up.
     *
     * This package declares no `inject`, so `agent.ctx.tools` is not a readable
     * property in a real Host; a gate that only read the property threw, was caught
     * by the caller's warn path, and left every knowledge tool visible while the
     * switch was closed. The tool bodies still refuse (`KB_DISABLED`), so nothing
     * leaked — but "the tool disappears when you turn the knowledge base off" is the
     * behaviour this layer exists for, and it has to survive the real context shape.
     */
    let tools;
    try {
      tools = agent?.ctx?.tools;
    } catch {
      tools = undefined;
    }
    if (!isObjectLike(tools)) {
      try {
        const looked = typeof agent?.ctx?.get === 'function' ? agent.ctx.get('tools') : undefined;
        if (isObjectLike(looked)) tools = looked;
      } catch {
        tools = undefined;
      }
    }
    tools ??= fallbackTools;
    if (!tools || typeof tools.restrict !== 'function' || typeof tools.guard !== 'function') {
      throw new TypeError('createKbToolGate needs an Agent whose ctx.tools provides restrict() and guard()');
    }
    return tools;
  }

  function sessionOf(agent) {
    try {
      return agent?.session;
    } catch {
      return undefined;
    }
  }

  /** The switch as this Agent's Session currently reports it; a throw is closed. */
  function enabledFor(agent) {
    const session = sessionOf(agent);
    if (!isObjectLike(session)) return false;
    try {
      return enabledFrom(readEnabled(session));
    } catch {
      return false;
    }
  }

  function releaseDisposers(disposers) {
    let failure;
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try {
        disposers[index]();
      } catch (error) {
        if (failure === undefined) failure = error;
      }
    }
    if (failure !== undefined) throw failure;
  }

  function install(entry, tools) {
    const disposers = [];
    try {
      const disposeRestrict = tools.restrict({ deny: [...KB_TOOL_NAMES] });
      if (typeof disposeRestrict !== 'function') {
        throw new TypeError('tools.restrict() must return a disposer');
      }
      disposers.push(disposeRestrict);
      const disposeGuard = tools.guard(kbToolGuard);
      if (typeof disposeGuard !== 'function') {
        throw new TypeError('tools.guard() must return a disposer');
      }
      disposers.push(disposeGuard);
    } catch (error) {
      // A half-installed pair is worse than none: undo whatever landed, then
      // report the failure that actually happened.
      try {
        releaseDisposers(disposers);
      } catch {
        // The install failure is the one worth reporting.
      }
      throw error;
    }
    entry.installed = true;
    entry.disposers = disposers;
  }

  function release(entry) {
    const disposers = entry.disposers;
    entry.installed = false;
    entry.disposers = [];
    releaseDisposers(disposers);
  }

  /**
   * Put one Agent in the shape its switch asks for.
   *
   * The early return is the idempotency rule: while the wanted shape equals the
   * shape already worn, nothing is installed and no disposer is created, so a
   * repeated `applyTo` cannot leak. Changing shape always goes through the pair:
   * closing installs restrict *and* guard together, opening disposes both.
   */
  function applyTo(agent) {
    if (!isObjectLike(agent)) throw new TypeError('applyTo requires an Agent');
    const tools = toolsFor(agent);
    const denial = enabledFor(agent) !== true;
    let entry = entries.get(agent);
    if (entry === undefined) {
      entry = { installed: false, disposers: [] };
      entries.set(agent, entry);
    }
    if (entry.installed === denial) return;
    release(entry);
    if (denial) install(entry, tools);
  }

  /** Release one Agent's pair and stop tracking it (`agent/disposed`). */
  function forget(agent) {
    const entry = entries.get(agent);
    if (entry === undefined) return;
    entries.delete(agent);
    release(entry);
  }

  /** Release every tracked pair; safe to call twice, and on a fresh gate. */
  function disposeAll() {
    const tracked = [...entries.values()];
    entries.clear();
    let failure;
    for (const entry of tracked) {
      try {
        release(entry);
      } catch (error) {
        if (failure === undefined) failure = error;
      }
    }
    if (failure !== undefined) throw failure;
  }

  function sameSession(agent, session) {
    const own = sessionOf(agent);
    if (own === session) return true;
    const id = session?.id;
    if (id === undefined || id === null) return false;
    return own?.id === id || agent?.id === id;
  }

  /**
   * Every Agent the gate should look at for one Session: the tracked ones, plus
   * `ctx.agents.list()` when the host publishes it — the latter catches an Agent
   * whose creation notice this gate never saw.
   */
  function agentsOf(session) {
    const found = [];
    for (const agent of entries.keys()) {
      if (sameSession(agent, session)) found.push(agent);
    }
    const list = typeof agentRegistry?.list === 'function' ? agentRegistry.list() : undefined;
    if (Array.isArray(list)) {
      for (const agent of list) {
        if (!isObjectLike(agent) || found.includes(agent)) continue;
        if (sameSession(agent, session)) found.push(agent);
      }
    }
    return found;
  }

  /**
   * React to a committed Session event.
   *
   * Only `command/run` and `command/done` can move the switch, and `command/done`
   * carries no command name, so the pair is handled by recomputation instead of
   * by name. Everything else returns before touching state: an unrelated event
   * must cost one property check, not a projection read.
   *
   * The method itself never writes a switch value — it only asks `readEnabled`
   * again and lets `applyTo` compare that value with the shape already worn.
   */
  function onSessionEvent(session, event) {
    const type = event?.type;
    if (type !== 'command/run' && type !== 'command/done') return;
    if (!isObjectLike(session)) return;
    for (const agent of agentsOf(session)) applyTo(agent);
  }

  return Object.freeze({ applyTo, forget, disposeAll, onSessionEvent });
}

/**
 * Apply the gate to every Agent that already exists when the plugin loads.
 *
 * `ctx.agents.list()` can return Agents created before this plugin's
 * `agent/created` listener was installed, and waiting for the next creation
 * would leave those Sessions unrestricted.
 *
 * @param {object} options
 * @param {{ applyTo: (agent: object) => void }} options.gate
 * @param {{ list: () => object[] } | readonly object[]} options.agents
 *   the `ctx.agents` service, or an already-listed array.
 * @returns {readonly object[]} the Agents the gate was applied to.
 */
export function syncExistingAgents({ gate, agents } = {}) {
  if (!gate || typeof gate.applyTo !== 'function') {
    throw new TypeError('syncExistingAgents requires a gate with applyTo()');
  }
  const listed = typeof agents?.list === 'function' ? agents.list() : agents;
  if (!Array.isArray(listed)) {
    throw new TypeError('syncExistingAgents requires ctx.agents.list() or an Agent array');
  }
  const applied = [];
  for (const agent of listed) {
    if (!isObjectLike(agent)) continue;
    gate.applyTo(agent);
    applied.push(agent);
  }
  return Object.freeze(applied);
}
