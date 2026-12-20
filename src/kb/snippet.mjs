/**
 * 命中片段（snippet）：把"查询词落在正文里的位置"变成一小段可引用的原文。
 *
 * ## 为什么需要它
 * 命中里原本只有一个 `excerpt`：它是卡片用的 200 字预览，取自整篇文档**开头**
 * 2048 字的快照。命中在长文档深处时（真机案例：`资产盘点-现网.xlsx` 110 255 字，
 * "风险防控智慧监督平台"在第二个 sheet，偏移约 102 000），预览窗口根本到不了那里，
 * 只能回退成文档开头。模型于是拿不到答案，只能 `kb_read` 整本 110k 字符再开终端
 * grep —— 一轮 19 次工具调用。`snippet` 就是为了让命中自己带着答案附近的原文。
 *
 * ## 语义边界（写清楚，免得被当成摘要）
 * - 返回的是**原文窗口**，不是生成的摘要，也不是模型可改写的提示；除了折叠空白和
 *   两端可能加省略号，一个字都不改。
 * - 定位不到就返回 `undefined`，绝不退回头部冒充"命中附近"：调用方有自己的
 *   头部预览兜底，而且"没有定位到"本身是要如实呈现的事实。
 * - 窗口按最长的查询词优先定位：越长的词越具体。短词（"部署"、"IP"）在长文档里
 *   往往先在无关段落出现，用它们定位会把答案挡在窗口外。
 * - 返回长度（含省略号）不超过 `maxChars`，保证一个结果条目的体积有上界。
 */

/**
 * 一个 snippet 的默认上限。
 *
 * 800 字在真机 xlsx 上只够放到第二个 IP：`资产盘点-现网.xlsx` 的
 * "风险防控智慧监督平台"表每行约 350 字，三行虚拟机记录要 ~1200 字才齐（实测
 * 800 → 141/140 两个 IP，1200 → 141/140/142 三个）。答案不完整比"多一点上下文"
 * 更贵：模型会照着缺一行的小表回答，或者再跑去 kb_read 整本 110k。
 */
export const KB_SNIPPET_MAX_CHARS = 1_200;

/** 命中词前保留多少字上下文：让表格行、句子主语落在窗口里。 */
export const KB_SNIPPET_LEAD_CHARS = 160;

/** 一次最多用几个查询词定位（与 `index-service` 的 excerpt 保持同一上界）。 */
export const KB_SNIPPET_NEEDLE_MAX = 8;

/** 最短可用作定位锚点的词：单字中文太泛，单独出现几乎必然命中无关段落。 */
const NEEDLE_MIN_LENGTH = 2;

/**
 * 查询 → 定位锚点（整句优先，然后是按空白切开的词）。
 *
 * 去重、丢弃单字、限制个数，所以一个长自然语言问题也不会退化成几百次
 * `indexOf`。顺序固定为"整句在前、词在后"：`index-service` 的 `excerptOf` 直接
 * 复用这份锚点并取**最早**出现的位置，换顺序会改变旧卡片的预览窗口。
 *
 * @param {unknown} query
 * @returns {readonly string[]} 小写锚点，长度为 0 表示无法定位
 */
export function needlesOf(query) {
  if (typeof query !== 'string') return Object.freeze([]);
  const whole = query.trim().toLowerCase();
  if (whole === '') return Object.freeze([]);
  const needles = [];
  const add = (candidate) => {
    if (typeof candidate !== 'string') return;
    const text = candidate.trim();
    if (text.length < NEEDLE_MIN_LENGTH || needles.includes(text)) return;
    needles.push(text);
  };
  add(whole);
  for (const word of whole.split(/\s+/u)) add(word);
  return Object.freeze(needles.slice(0, KB_SNIPPET_NEEDLE_MAX));
}

/**
 * 在 `text` 里定位查询词，切一段原文窗口。
 *
 * @param {unknown} text 完整正文（索引 `bodies` 表里的原文，不是检索词汤）
 * @param {unknown} query 工具参数里的查询串
 * @param {{maxChars?: number, lead?: number}} [options]
 * @returns {{text: string, start: number, end: number, truncated: boolean}|undefined}
 *   窗口、它在正文里的起止偏移，以及"窗口外还有内容"这一事实；定位不到返回
 *   `undefined`（调用方自己决定是否回退到头部预览）。
 * @throws {TypeError} `maxChars`/`lead` 不是正整数时
 */
export function snippetWindowOf(text, query, { maxChars = KB_SNIPPET_MAX_CHARS, lead = KB_SNIPPET_LEAD_CHARS } = {}) {
  if (!Number.isSafeInteger(maxChars) || maxChars < 32) {
    throw new TypeError('snippetWindowOf maxChars must be an integer of at least 32');
  }
  if (!Number.isSafeInteger(lead) || lead < 0) {
    throw new TypeError('snippetWindowOf lead must be a non-negative integer');
  }
  if (typeof text !== 'string' || text === '') return undefined;
  const needles = needlesOf(query);
  if (needles.length === 0) return undefined;
  // 长词优先：`indexOf` 只会用第一个命中的锚点，锚点越具体，窗口越可能落在答案上。
  // 短词（"部署"、"IP"）在长文档里往往先在无关段落出现，用它们定位会把答案挡在窗口外。
  const ordered = [...needles].sort((left, right) => right.length - left.length);

  // 只在窗口**之后**做大小写折叠：返回的必须是原文，不能是 lower 过的副本。
  const haystack = text.toLowerCase();
  let at = -1;
  for (const needle of ordered) {
    const found = haystack.indexOf(needle);
    if (found !== -1) {
      at = found;
      break;
    }
  }
  if (at === -1) return undefined;

  // 上下文不该吃掉整个窗口：极长的 lead 在小窗口里会让窗口全是前置文字。
  const before = Math.min(lead, Math.floor(maxChars / 4));
  const start = Math.max(0, at - before);
  const slice = text.slice(start, start + maxChars).replace(/\s+/gu, ' ').trim();
  if (slice === '') return undefined;

  const head = start > 0 ? '…' : '';
  const tail = start + maxChars < text.length ? '…' : '';
  const budget = maxChars - head.length - tail.length;
  return {
    text: `${head}${slice.slice(0, budget)}${tail}`,
    start,
    end: start + maxChars,
    truncated: start > 0 || start + maxChars < text.length,
  };
}

/**
 * 同 {@link snippetWindowOf}，只取窗口文本。
 *
 * @param {unknown} text
 * @param {unknown} query
 * @param {{maxChars?: number, lead?: number}} [options]
 * @returns {string|undefined}
 */
export function snippetOf(text, query, options) {
  const window = snippetWindowOf(text, query, options);
  return window === undefined ? undefined : window.text;
}
