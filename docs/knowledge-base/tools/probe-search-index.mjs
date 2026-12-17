#!/usr/bin/env node
/**
 * probe-search-index.mjs
 *
 * P0 只读探测：云空间（ecpan）到底有没有「服务端正文/全文检索」？
 * 这是 DESIGN.md §1 / §6.2 的核心假设（"必须自建 FTS5 正文索引"）的唯一可测依据，
 * 不允许靠推断。四个问题：
 *
 *   Q1  diskType=2（群组空间）能否用 disk:searchIndex 按文件名搜？返回条目有哪些字段？
 *       —— 重点看有没有 contents / snippet / highlight / summary 这类正文片段字段，
 *          以及这些字段**有没有值**（只有字段名不算证据，字段名存在但恒为空串同样是证据）。
 *   Q2  diskType=1（个人空间）是否同样可用？行为差异是什么？
 *   Q3  parentId 是"限定搜索范围"还是"被忽略"？
 *   Q4  是否存在任何正文/全文检索端点？
 *
 * 安全契约（写死在代码里，不可配置、不读环境变量放宽）：
 *   - HTTP 只允许 GET {CDP}/json/list 与 POST 三个 func：disk:searchIndex / disk:search / group:groupList。
 *   - 单次执行总请求数 <= MAX_REQUESTS(20)，pageSize <= MAX_PAGE_SIZE(20)。
 *   - 只复用已存在的 /portal/ page target，绝不 createTarget / closeTarget。
 *   - 一条 WebSocket，结束必定 close。
 *   - 输出脱敏：不读也不打印 Cookie/token；每步最多 5 条样例 + 字段名清单；不写任何文件（云端数据不落盘）。
 *   - 没有临时产物，因此不需要 N:\pi-tmp。
 *
 * 用法：
 *   node probe-search-index.mjs --dry-run    # 只打印将发出的请求，零网络请求
 *   node probe-search-index.mjs --run        # 真实执行（连本机 9222 的已登录客户端）
 *   node probe-search-index.mjs --help
 *
 * 退出码：--dry-run 恒 0；--run 在任何请求都拿不到 200 时为 1，否则 0。
 */

import process from 'node:process';

/* ────────────────────────────── 常量与边界 ────────────────────────────── */

const CDP_ORIGIN = 'http://127.0.0.1:9222';
const MAX_REQUESTS = 20;
const MAX_PAGE_SIZE = 20;
const SAMPLE_LIMIT = 5;
const PAGE_FETCH_TIMEOUT_MS = 20_000;
const CDP_COMMAND_TIMEOUT_MS = 35_000;

/** 唯一允许的三个 func → 路径。其它任何路径都会被 assertAllowedPath 拒绝。 */
const ENDPOINTS = Object.freeze({
  'disk:searchIndex': '/drive/service/disk/search.do?func=disk:searchIndex',
  'disk:search': '/drive/service/disk/search.do?func=disk:search',
  'group:groupList': '/drive/service/group/group?func=group:groupList',
});

/**
 * group:groupList 的路径形态在既有调研记录里写作 .../group/group?func=...
 * （没有 .do）。为免把"路径写错"误判成"接口不存在"，允许一次同前缀变体重试。
 * 这仍属"已知前缀"，不是盲扫。
 */
const GROUP_LIST_FALLBACK_PATH = '/drive/service/group/group.do?func=group:groupList';

const ALLOWED_PATHS = Object.freeze(new Set([...Object.values(ENDPOINTS), GROUP_LIST_FALLBACK_PATH]));

/**
 * 关键词分两类，判据完全不同，不能混用：
 *
 *  - filename：文件名里确定有的词（实测确认能命中），用来证明"接口能搜"。
 *    bodyWordA（"点击"）来自实测：它在群组空间命中 16 条，且每个命中条目的
 *    fileName 都含"点击"（点击拨号 / 点击勾.png / 公有云流程点击框_u346.svg …），
 *    说明匹配是**文件名子串匹配**，不是正文匹配。
 *  - bodyOnly：正文里必然高频、几乎不可能出现在文件名里的词。若服务端真索引了正文，
 *    这些词必然大量命中；返回 0 即证明正文未被索引。
 */
const KEYWORDS = Object.freeze({
  brief: '总控表',      // 任务书指定的 Q1 关键词（本 swarm 的目标物）
  filename: '点击',      // 实测确认能按文件名命中的词（正对照）
  bodyOnlyA: '如下',     // 正文高频、文件名稀有
  bodyOnlyB: '因此',     // 正文高频、文件名稀有（与 A 交叉验证）
});

/** 看起来像"正文片段"的字段名。命中即说明返回体里**有槽位**，再查有没有值。 */
const BODY_FIELD_TOKENS = Object.freeze([
  'content', 'snippet', 'highlight', 'summary', 'excerpt', 'fragment',
  'matchtext', 'matchedcontent', 'body', 'abstract', 'context',
]);

/* ────────────────────────────── 计划 ────────────────────────────── */
/*
 * 每一步：
 *   id        稳定标识（报告与答案计算都引用它）
 *   question  Q1..Q4
 *   func      三个允许的 func 之一
 *   keyword   这一步实际用的关键词（答题时要区分 filename / bodyOnly 判据）
 *   purpose   这一步要证明什么（写进输出，便于审计）
 *   body(ctx) 请求体；动态值来自 ctx（前序步骤的真实结果）
 *   dynamic   该 body 依赖的 ctx 字段（dry-run 时显示占位符）
 *   retry     可选：{ path, body } 备选尝试
 *   retryIf   可选：拿上一次记录判断是否值得重试
 *   skipIf    可选：(ctx, records) => string|null   返回原因字符串表示跳过
 *   learn     可选：(ctx, record) => void   把真实结果喂给后续步骤
 */

const LIST_BODY_EXTRA = Object.freeze({
  status: 1,
  orderField: 'modify_date',
  orderBy: 'desc',
  IsNotCheckSub: 0,
});

const PLAN = Object.freeze([
  {
    id: 'q1-group-brief-keyword',
    question: 'Q1',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.brief,
    purpose: '任务书指定的 Q1 原始请求：群组空间(diskType:2)按文件名搜「总控表」',
    body: () => ({ diskType: 2, fileName: KEYWORDS.brief, parentId: -2, reqPage: 1, pageSize: MAX_PAGE_SIZE }),
  },
  {
    id: 'q1-group-positive-control',
    question: 'Q1',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.filename,
    purpose: '同一端点换一个确定存在的文件名关键词，证明接口可用并拿到条目字段清单',
    body: () => ({ diskType: 2, fileName: KEYWORDS.filename, parentId: -2, reqPage: 1, pageSize: MAX_PAGE_SIZE }),
    learn: (ctx, record) => {
      ctx.folderAppFileId = pickFolderAppFileId(record._items);
      ctx.groupHitName = pickHitFileName(record._items);
    },
  },
  {
    id: 'q4-body-word-a',
    question: 'Q4',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.bodyOnlyA,
    purpose: '正文词 A（文件名里几乎不可能出现）：若服务端索引正文，必然大量命中',
    body: () => ({ diskType: 2, fileName: KEYWORDS.bodyOnlyA, parentId: -2, reqPage: 1, pageSize: MAX_PAGE_SIZE }),
  },
  {
    id: 'q4-body-word-b',
    question: 'Q4',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.bodyOnlyB,
    purpose: '正文词 B：与 A 交叉验证，避免"恰好语料里没有 A"',
    body: () => ({ diskType: 2, fileName: KEYWORDS.bodyOnlyB, parentId: -2, reqPage: 1, pageSize: MAX_PAGE_SIZE }),
  },
  {
    id: 'q2-personal-brief-keyword',
    question: 'Q2',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.brief,
    purpose: '个人空间(diskType:1)对同一关键词的表现（为 0 不代表接口不可用，需要正对照）',
    body: () => ({ diskType: 1, fileName: KEYWORDS.brief, parentId: -2, reqPage: 1, pageSize: MAX_PAGE_SIZE }),
  },
  {
    id: 'q2-personal-root-list',
    question: 'Q2',
    func: 'disk:search',
    purpose: '列个人空间根目录，取真实文件名构造 diskType:1 正对照',
    body: () => ({ diskType: 1, parentId: -2, reqPage: 1, pageSize: MAX_PAGE_SIZE, ...LIST_BODY_EXTRA }),
    learn: (ctx, record) => {
      const picked = pickFileControlNames(record._items);
      ctx.personalControlName = picked.short;
      ctx.personalControlFullName = picked.full;
      ctx.personalAsciiControlName = picked.asciiShort;
    },
  },
  {
    id: 'q2-personal-positive-control',
    question: 'Q2',
    func: 'disk:searchIndex',
    keyword: '<real personal file name>',
    purpose: '用个人空间里真实存在的**文件**名搜索，证明 diskType:1 的 searchIndex 确实可用',
    dynamic: ['personalControlName'],
    skipIf: (ctx) => (ctx.personalControlName ? null : '个人空间根目录第一页里没有可取的真实文件名'),
    body: (ctx) => ({
      diskType: 1,
      fileName: ctx.personalControlName,
      parentId: -2,
      reqPage: 1,
      pageSize: MAX_PAGE_SIZE,
    }),
    retry: (ctx) => ({
      path: ENDPOINTS['disk:searchIndex'],
      body: {
        diskType: 1,
        fileName: ctx.personalControlFullName,
        parentId: -2,
        reqPage: 1,
        pageSize: MAX_PAGE_SIZE,
      },
    }),
    retryIf: (record) => record.resultCount === 0,
  },
  {
    id: 'q2-personal-positive-control-ascii',
    question: 'Q2',
    func: 'disk:searchIndex',
    keyword: '<ascii personal file name>',
    purpose: '用纯 ASCII 的真实文件名再测一次个人空间，区分"个人空间检索整体不可用"与"中文匹配异常"',
    dynamic: ['personalAsciiControlName'],
    skipIf: (ctx) => (ctx.personalAsciiControlName ? null : '个人空间根目录第一页里没有纯 ASCII 文件名'),
    body: (ctx) => ({
      diskType: 1,
      fileName: ctx.personalAsciiControlName,
      parentId: -2,
      reqPage: 1,
      pageSize: MAX_PAGE_SIZE,
    }),
  },
  {
    id: 'q4-body-word-personal',
    question: 'Q4',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.bodyOnlyA,
    purpose: '同一正文词在个人空间的命中数，跨空间确认"正文词一律 0"',
    body: () => ({ diskType: 1, fileName: KEYWORDS.bodyOnlyA, parentId: -2, reqPage: 1, pageSize: MAX_PAGE_SIZE }),
  },
  {
    id: 'q3-group-root-via-disk-search',
    question: 'Q3',
    func: 'disk:search',
    purpose: '反向证据：disk:search 能否用 <groupId> 当 parentId 列群组根目录（用于 DESIGN §7.1 的群根寻址表）',
    dynamic: ['pageGroupId'],
    skipIf: (ctx) => (ctx.pageGroupId ? null : '页面 URL 里解析不到 groupId（#/drive/2/<groupId>/disk/...）'),
    body: (ctx) => ({
      diskType: 2,
      parentId: String(ctx.pageGroupId),
      reqPage: 1,
      pageSize: MAX_PAGE_SIZE,
      ...LIST_BODY_EXTRA,
    }),
  },
  {
    id: 'q3-group-root-via-group-list',
    question: 'Q3',
    func: 'group:groupList',
    purpose: '正向证据：group:groupList + parentId=<groupId> 列表群组根目录（实测哪条路径才是群根寻址）',
    dynamic: ['pageGroupId'],
    skipIf: (ctx) => (ctx.pageGroupId ? null : '页面 URL 里解析不到 groupId'),
    body: (ctx) => ({ diskType: 2, isGroup: 1, parentId: String(ctx.pageGroupId) }),
    retry: (ctx) => ({
      path: GROUP_LIST_FALLBACK_PATH,
      body: { diskType: 2, isGroup: 1, parentId: String(ctx.pageGroupId) },
    }),
    retryIf: (record) => record.httpStatus >= 400,
    learn: (ctx, record) => {
      ctx.groupRootHitName = pickHitFileName(record._items);
    },
  },
  {
    id: 'q3-scoped-page-group',
    question: 'Q3',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.filename,
    purpose: '同一关键词 + parentId=<页面 groupId>：与 parentId:-2 的命中数比较，判定是否真的限定范围',
    dynamic: ['pageGroupId'],
    skipIf: (ctx) => (ctx.pageGroupId ? null : '页面 URL 里解析不到 groupId'),
    body: (ctx) => ({
      diskType: 2,
      fileName: KEYWORDS.filename,
      parentId: String(ctx.pageGroupId),
      reqPage: 1,
      pageSize: MAX_PAGE_SIZE,
    }),
  },
  {
    id: 'q3-group-list',
    question: 'Q3',
    func: 'group:groupList',
    purpose: '取群组空间清单（同时是任务书要求的"groupId 从 group:groupList 取"）',
    body: () => ({ diskType: 2, isGroup: 1, parentId: '-2' }),
    retry: () => ({
      path: GROUP_LIST_FALLBACK_PATH,
      body: { diskType: 2, isGroup: 1, parentId: '-2' },
    }),
    retryIf: (record) => record.httpStatus >= 400 || record.resultCount === 0,
    learn: (ctx, record) => {
      ctx.groupListGroupId = pickGroupId(record._items);
    },
  },
  {
    id: 'q3-scoped-other-group',
    question: 'Q3',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.filename,
    purpose: '用 group:groupList 取到的另一个 groupId 再限定一次，排除"恰好该群组没有命中"的巧合',
    dynamic: ['groupListGroupId'],
    skipIf: (ctx) => {
      if (!ctx.groupListGroupId) return 'group:groupList 没返回可用 groupId';
      if (String(ctx.groupListGroupId) === String(ctx.pageGroupId)) return '取到的 groupId 与页面 groupId 相同，无增量信息';
      return null;
    },
    body: (ctx) => ({
      diskType: 2,
      fileName: KEYWORDS.filename,
      parentId: String(ctx.groupListGroupId),
      reqPage: 1,
      pageSize: MAX_PAGE_SIZE,
    }),
  },
  {
    id: 'q3-scoped-directory',
    question: 'Q3',
    func: 'disk:searchIndex',
    keyword: KEYWORDS.filename,
    purpose: 'parentId 换成命中结果里的**目录 appFileId**：区分"限定到群组"与"限定到目录子树"',
    dynamic: ['folderAppFileId'],
    skipIf: (ctx) => (ctx.folderAppFileId ? null : '命中结果里没有带 appFileId 的目录条目'),
    body: (ctx) => ({
      diskType: 2,
      fileName: KEYWORDS.filename,
      parentId: ctx.folderAppFileId,
      reqPage: 1,
      pageSize: MAX_PAGE_SIZE,
    }),
  },
]);

/* ────────────────────────────── 小工具 ────────────────────────────── */

const truncate = (value, max = 40) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

function fileNameOf(item) {
  if (!item || typeof item !== 'object') return null;
  const name = item.fileName ?? item.name ?? item.dirName ?? item.groupName;
  return typeof name === 'string' && name.length > 0 ? name : null;
}

/** 从列表里挑一个真实存在的**文件**名，作为 diskType:1 的正对照关键词。 */
function pickFileControlNames(items) {
  if (!Array.isArray(items)) return { short: null, full: null, asciiShort: null };
  let picked = null;
  let asciiShort = null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (Number(item.fileType) !== 2) continue;
    const full = fileNameOf(item);
    if (!full) continue;
    const base = full.replace(/\.[^.\\/]{1,8}$/u, '');
    const short = base.length >= 2 ? base : full;
    if (!picked && short.length >= 2) picked = { short, full };
    if (!asciiShort && /^[\x20-\x7e]+$/u.test(short) && short.length >= 6) asciiShort = short;
  }
  return {
    short: picked?.short ?? null,
    full: picked?.full ?? null,
    asciiShort,
  };
}

function pickFolderAppFileId(items) {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (Number(item.fileType) !== 1) continue;
    const id = item.appFileId ?? item.fileId;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return null;
}

function pickHitFileName(items) {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    const name = fileNameOf(item);
    if (name) return name;
  }
  return null;
}

/** group:groupList 的条目里，群组 ID 可能是 groupId / appFileId / id。 */
function pickGroupId(items) {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    for (const key of ['groupId', 'appFileId', 'fileId', 'id']) {
      const value = item[key];
      if (value === undefined || value === null || String(value) === '') continue;
      if (/^-?\d+$/.test(String(value))) return String(value);
    }
  }
  return null;
}

function assertAllowedPath(path) {
  if (typeof path !== 'string' || !ALLOWED_PATHS.has(path)) {
    throw new Error(`拒绝请求白名单之外的端点：${String(path)}`);
  }
}

function assertBodySize(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('请求体必须是对象');
  }
  const size = body.pageSize;
  if (size === undefined) return;
  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE) {
    throw new Error(`pageSize 必须是 1..${MAX_PAGE_SIZE} 的整数，当前为 ${String(size)}`);
  }
}

/* ────────────────────────────── 返回体形状解析 ────────────────────────────── */

/**
 * 云盘读接口的成功信封是 { code:'S_OK', var: <payload> }（见 vendor adapter utils.js）。
 * 因为返回形状没有对外文档，这里按固定顺序尝试，并把命中路径写进输出，便于审计。
 */
function resolvePayload(json) {
  const candidates = [
    ['var', json?.var],
    ['data', json?.data],
    ['data.data', json?.data?.data],
    ['var.data', json?.var?.data],
    ['result', json?.result],
  ];
  for (const [path, value] of candidates) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return { path, value };
  }
  if (json && typeof json === 'object' && !Array.isArray(json)) return { path: '<root>', value: json };
  return { path: null, value: null };
}

/** 在 payload 里找"数组元素是对象"的那个数组；返回路径以便审计。 */
function resolveItemList(payload) {
  const direct = [
    ['resultList', payload?.resultList],
    ['data.resultList', payload?.data?.resultList],
    ['list', payload?.list],
    ['files', payload?.files],
    ['records', payload?.records],
  ];
  for (const [path, value] of direct) {
    if (Array.isArray(value)) return { path, items: value };
  }
  // 兜底：有界深搜（深度 <= 4），把真实路径报出来
  const queue = [{ path: '', node: payload, depth: 0 }];
  while (queue.length > 0) {
    const { path, node, depth } = queue.shift();
    if (depth > 4 || !node || typeof node !== 'object' || Array.isArray(node)) continue;
    for (const [key, value] of Object.entries(node)) {
      const childPath = path ? `${path}.${key}` : key;
      if (Array.isArray(value) && value.some((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))) {
        return { path: childPath, items: value };
      }
      if (value && typeof value === 'object' && !Array.isArray(value) && depth < 4) {
        queue.push({ path: childPath, node: value, depth: depth + 1 });
      }
    }
  }
  return { path: null, items: [] };
}

/** 找服务端声明的总条数字段（不同接口命名不一致）。 */
function resolveCounts(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const numeric = (value) => value !== undefined && value !== null && value !== ''
    && Number.isFinite(Number(value)) ? Number(value) : null;
  const pick = (key) => numeric(source[key]);
  const recordCount = pick('recordCount') ?? pick('totalCount') ?? pick('total') ?? pick('count');
  const pageCount = pick('pageCount');
  const reqPage = pick('reqPage') ?? pick('currentPage') ?? pick('page');
  const countFields = ['recordCount', 'totalCount', 'total', 'count', 'pageCount', 'currentPage', 'reqPage', 'page']
    .filter((key) => source[key] !== undefined && source[key] !== null);
  return { recordCount, pageCount, reqPage, countFields };
}

/** 字段名清单：条目里出现过的全部 key（这是"有没有正文片段字段"的第一层依据）。 */
function collectFields(items) {
  const fields = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const key of Object.keys(item)) fields.add(key);
  }
  return [...fields].sort((left, right) => left.localeCompare(right));
}

function findBodyFields(fields) {
  return fields.filter((field) => {
    const lowered = field.toLowerCase();
    return BODY_FIELD_TOKENS.some((token) => lowered.includes(token));
  });
}

/**
 * 第二层依据：正文类字段**有没有值**。
 * 只报计数与类型，不报内容——即使云端真的返回了正文，也不落盘、不打印。
 */
function auditBodyFields(items, bodyFields) {
  const rows = [];
  for (const field of bodyFields) {
    let present = 0;
    let nonEmpty = 0;
    const types = new Set();
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (!Object.prototype.hasOwnProperty.call(item, field)) continue;
      present += 1;
      const value = item[field];
      types.add(value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
      const empty = value === null || value === undefined || value === ''
        || (Array.isArray(value) && value.length === 0)
        || (typeof value === 'object' && Object.keys(value).length === 0);
      if (!empty) nonEmpty += 1;
    }
    rows.push({ field, present, nonEmpty, types: [...types].sort() });
  }
  return rows;
}

function projectSampleItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { value: truncate(item, 40) };
  }
  const projected = {};
  const name = fileNameOf(item);
  if (name) projected.fileName = truncate(name, 40);
  if (typeof item.groupName === 'string') projected.groupName = truncate(item.groupName, 30);
  for (const key of ['fileType', 'diskType', 'fileSize', 'groupId', 'fileCount', 'memberCount']) {
    const value = item[key];
    if (value !== undefined && value !== null) projected[key] = value;
  }
  if (typeof item.filePath === 'string' && item.filePath) projected.filePath = truncate(item.filePath, 56);
  projected.hasMd5 = typeof item.fileMd5 === 'string' && item.fileMd5.length > 0;
  return projected;
}

/**
 * 只描述值的形态，绝不输出值本身。
 * envelope 上有个字段就叫 summary——它是不是正文摘要，只能靠"有没有值"来判定，
 * 而它的内容一个字都不能打印/落盘。
 */
function describeValue(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'object') return `object(${Object.keys(value).length})`;
  if (typeof value === 'string') return value.length === 0 ? 'string(empty)' : `string(len=${value.length})`;
  return typeof value;
}

/** 两个结果集的重合度，只输出计数与最多 3 个文件名样例。 */
function compareItemSets(baseItems, otherItems) {
  const idOf = (item) => {
    if (!item || typeof item !== 'object') return null;
    const value = item.appFileId ?? item.fileId ?? item.groupId ?? item.id;
    return value === undefined || value === null || String(value) === '' ? null : String(value);
  };
  const baseIds = new Set(baseItems.map(idOf).filter(Boolean));
  const otherIds = new Set(otherItems.map(idOf).filter(Boolean));
  const onlyInBase = [...baseIds].filter((id) => !otherIds.has(id));
  const onlyInOther = [...otherIds].filter((id) => !baseIds.has(id));
  const namesFor = (items, ids) => items
    .filter((item) => ids.includes(idOf(item)))
    .slice(0, 3)
    .map((item) => truncate(fileNameOf(item), 30));
  return {
    baseCount: baseIds.size,
    otherCount: otherIds.size,
    onlyInBaseCount: onlyInBase.length,
    onlyInOtherCount: onlyInOther.length,
    onlyInBaseNames: namesFor(baseItems, onlyInBase),
    onlyInOtherNames: namesFor(otherItems, onlyInOther),
    identical: onlyInBase.length === 0 && onlyInOther.length === 0 && baseIds.size === otherIds.size,
  };
}

/* ────────────────────────────── 单步摘要 ────────────────────────────── */

function summarize(path, body, transport) {
  const record = {
    path,
    requestBody: body,
    httpStatus: transport?.status ?? null,
    httpOk: transport?.ok ?? false,
    transportError: transport?.error ?? null,
    providerCode: null,
    envelopeKeys: [],
    payloadPath: null,
    payloadKeys: [],
    itemListPath: null,
    resultCount: 0,
    recordCount: null,
    pageCount: null,
    countFields: [],
    fields: [],
    bodySegmentFields: [],
    bodySegmentValues: [],
    sample: [],
    parseError: null,
    _items: [],
  };
  if (record.transportError) return record;

  let json = null;
  try {
    json = JSON.parse(transport.text);
  } catch {
    record.parseError = `响应不是 JSON（前 60 字符：${truncate(transport.text, 60)}）`;
    return record;
  }

  record.providerCode = json?.code ?? json?.retcode ?? null;
  record.envelopeKeys = json && typeof json === 'object' ? Object.keys(json) : [];
  record.envelopeFields = Object.fromEntries(['errorCode', 'summary']
    .filter((key) => json && Object.prototype.hasOwnProperty.call(json, key))
    .map((key) => [key, describeValue(json[key])]));
  const payload = resolvePayload(json);
  record.payloadPath = payload.path;
  if (payload.value === null) return record;

  record.payloadKeys = Object.keys(payload.value).sort((left, right) => left.localeCompare(right));
  const { path: listPath, items } = resolveItemList(payload.value);
  record.itemListPath = listPath;
  const counts = resolveCounts(payload.value);
  record.recordCount = counts.recordCount;
  record.pageCount = counts.pageCount;
  record.countFields = counts.countFields;
  record.resultCount = items.length;
  record.fields = collectFields(items);
  record.bodySegmentFields = findBodyFields(record.fields);
  record.bodySegmentValues = auditBodyFields(items, record.bodySegmentFields);
  record.sample = items.slice(0, SAMPLE_LIMIT).map(projectSampleItem);
  record._items = items;
  return record;
}

/* ────────────────────────────── CDP ────────────────────────────── */

class CdpSession {
  #socket;
  #nextId = 0;
  #pending = new Map();
  #closed = false;
  #target;

  constructor(socket, target) {
    this.#socket = socket;
    this.#target = target;
    socket.addEventListener('message', (event) => this.#onMessage(event));
    socket.addEventListener('close', () => this.#failAll(new Error('CDP WebSocket 已关闭')));
    socket.addEventListener('error', () => this.#failAll(new Error('CDP WebSocket 出错')));
  }

  static async connect() {
    let targets;
    try {
      const response = await fetch(`${CDP_ORIGIN}/json/list`, {
        redirect: 'error',
        headers: { accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      targets = await response.json();
    } catch (error) {
      throw new Error(`无法读取 CDP 目标列表（${CDP_ORIGIN}/json/list）：${error?.message ?? error}`);
    }
    if (!Array.isArray(targets)) throw new Error('CDP 目标列表格式异常');

    // 只复用已存在的 /portal/ page target；绝不 createTarget。
    const portalPages = targets.filter((target) => target?.type === 'page'
      && typeof target.url === 'string' && target.url.includes('/portal/'));
    if (portalPages.length === 0) {
      throw new Error('没有找到已打开的 /portal/ 页面；请先在云空间客户端里打开云盘页面');
    }
    const page = portalPages.find((target) => /#\/drive\//.test(target.url)) ?? portalPages[0];
    if (typeof page.webSocketDebuggerUrl !== 'string' || !page.webSocketDebuggerUrl) {
      throw new Error('目标页面缺少 webSocketDebuggerUrl');
    }

    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try { socket.close(); } catch { /* 忽略 */ }
        reject(new Error('连接 CDP WebSocket 超时'));
      }, 10_000);
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
      };
      const onOpen = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('连接 CDP WebSocket 失败')); };
      socket.addEventListener('open', onOpen, { once: true });
      socket.addEventListener('error', onError, { once: true });
    });

    return new CdpSession(socket, page);
  }

  get context() {
    const url = String(this.#target.url ?? '');
    const match = /#\/drive\/(\d+)\/(\d+)\//.exec(url);
    return {
      targetId: this.#target.id ?? null,
      targetTitle: this.#target.title ?? null,
      // 只打印到 query string 之前，避免把 createdByUsn 之类的参数写进输出
      targetUrlPath: url.split('?')[0],
      pageDiskType: match ? match[1] : null,
      pageGroupId: match ? match[2] : null,
    };
  }

  request(method, params = {}) {
    if (this.#closed) return Promise.reject(new Error('CDP 会话已关闭'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, CDP_COMMAND_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async evaluate(expression) {
    const response = await this.request('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
    });
    if (response?.exceptionDetails) {
      const detail = response.exceptionDetails.exception?.description
        ?? response.exceptionDetails.text ?? '未知页面异常';
      throw new Error(`页面内执行失败：${truncate(detail, 160)}`);
    }
    return response?.result?.value;
  }

  /** 在页面上下文里发一次 POST，把 {status, text} 原样带回 Node 解析。 */
  async portalPost(path, body) {
    const expression = `(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ${PAGE_FETCH_TIMEOUT_MS});
      try {
        const response = await fetch(${JSON.stringify(path)}, {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          redirect: 'error',
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json;charset=UTF-8'
          },
          body: ${JSON.stringify(JSON.stringify(body))},
          signal: controller.signal
        });
        const text = await response.text();
        return { status: response.status, ok: response.ok, text: text };
      } catch (error) {
        return { error: String((error && error.message) || error) };
      } finally {
        clearTimeout(timer);
      }
    })()`;
    return this.evaluate(expression);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#failAll(new Error('CDP 会话已关闭'));
    try { this.#socket.close(); } catch { /* 忽略 */ }
  }

  #onMessage(event) {
    const raw = typeof event?.data === 'string' ? event.data : null;
    if (raw === null) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Number.isSafeInteger(message?.id)) return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new Error(`CDP ${pending.method} 失败：${message.error.message ?? '未知错误'}`));
      return;
    }
    pending.resolve(message.result ?? {});
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

/* ────────────────────────────── 执行 ────────────────────────────── */

async function executeStep(step, ctx, cdp, budget) {
  const attempts = [{ path: ENDPOINTS[step.func], body: step.body(ctx) }];
  if (typeof step.retry === 'function') attempts.push(step.retry(ctx));

  const attemptRecords = [];
  for (const attempt of attempts) {
    if (budget.used >= MAX_REQUESTS) {
      attemptRecords.push({ error: `请求预算已用尽（${MAX_REQUESTS}）` });
      break;
    }
    assertAllowedPath(attempt.path);
    assertBodySize(attempt.body);
    budget.used += 1;
    const transport = await cdp.portalPost(attempt.path, attempt.body);
    const record = summarize(attempt.path, attempt.body, transport);
    attemptRecords.push(record);
    if (typeof step.retryIf !== 'function' || !step.retryIf(record)) break;
  }

  const total = {
    id: step.id,
    question: step.question,
    func: step.func,
    keyword: step.keyword ?? null,
    purpose: step.purpose,
    attempts: attemptRecords.length,
  };
  const final = attemptRecords.at(-1);
  if (final && !final.error) Object.assign(total, final, { attempts: attemptRecords.length });
  total.attemptLog = attemptRecords.map((record) => ({
    path: record.path ?? null,
    httpStatus: record.httpStatus ?? null,
    providerCode: record.providerCode ?? null,
    resultCount: record.resultCount ?? null,
  }));
  if (typeof step.learn === 'function' && final && !final.error) step.learn(ctx, final);
  return total;
}

function countOf(byId, id) {
  const record = byId.get(id);
  if (!record) return null;
  if (record.recordCount !== null && record.recordCount !== undefined) return record.recordCount;
  return record.resultCount ?? null;
}

function computeAnswers(byId, ctx, fieldsUnion, bodyFieldsUnion) {
  const q1Brief = countOf(byId, 'q1-group-brief-keyword');
  const q1Control = countOf(byId, 'q1-group-positive-control');
  const q1 = byId.get('q1-group-positive-control');
  const q1Verdict = q1Control === null
    ? 'unknown'
    : (q1Control > 0 ? 'works' : 'no-hit-for-any-filename-keyword');

  const personalControl = countOf(byId, 'q2-personal-positive-control');
  const personalAsciiControl = countOf(byId, 'q2-personal-positive-control-ascii');
  const personalControlRecord = byId.get('q2-personal-positive-control');
  const groupFields = q1?.fields ?? [];
  const personalFields = personalControlRecord?.fields ?? [];

  const q3Global = q1Control;
  const q3ScopedPage = countOf(byId, 'q3-scoped-page-group');
  const q3ScopedOther = countOf(byId, 'q3-scoped-other-group');
  const q3ScopedDir = countOf(byId, 'q3-scoped-directory');
  const parentIdHonored = (() => {
    if (q3Global === null || q3ScopedPage === null) return 'unknown';
    if (q3ScopedPage < q3Global) return 'honored';
    if (q3ScopedPage === q3Global) return 'ignored';
    return 'unexpected-wider';
  })();

  const bodyWordCounts = {};
  for (const [id, keyword] of [
    ['q4-body-word-a', KEYWORDS.bodyOnlyA],
    ['q4-body-word-b', KEYWORDS.bodyOnlyB],
    ['q4-body-word-personal', `${KEYWORDS.bodyOnlyA}(diskType=1)`],
  ]) {
    const value = countOf(byId, id);
    if (value !== null) bodyWordCounts[keyword] = value;
  }
  const nonZeroBodyHits = Object.entries(bodyWordCounts).filter(([, value]) => (value ?? 0) > 0);
  const bodyValuesWithData = (q1?.bodySegmentValues ?? []).filter((row) => row.nonEmpty > 0);

  const q4Verdict = nonZeroBodyHits.length > 0 || bodyValuesWithData.length > 0
    ? 'body-evidence-observed'
    : (Object.keys(bodyWordCounts).length > 0 ? 'no-server-side-body-search' : 'inconclusive');

  const baseItems = byId.get('q1-group-positive-control')?._items ?? [];
  const setComparison = {
    pageGroup: byId.get('q3-scoped-page-group')
      ? compareItemSets(baseItems, byId.get('q3-scoped-page-group')._items ?? [])
      : null,
    otherGroup: byId.get('q3-scoped-other-group')
      ? compareItemSets(baseItems, byId.get('q3-scoped-other-group')._items ?? [])
      : null,
    directory: byId.get('q3-scoped-directory')
      ? compareItemSets(baseItems, byId.get('q3-scoped-directory')._items ?? [])
      : null,
  };

  const envelopeFieldShapes = {};
  for (const [key, value] of Object.entries(q1?.envelopeFields ?? {})) envelopeFieldShapes[key] = value;

  return {
    q1: {
      searchable: q1Verdict === 'works',
      verdict: q1Verdict,
      briefKeyword: KEYWORDS.brief,
      briefKeywordCount: q1Brief,
      controlKeyword: KEYWORDS.filename,
      controlCount: q1Control,
      providerCode: q1?.providerCode ?? null,
      envelopeKeys: q1?.envelopeKeys ?? [],
      envelopeFields: envelopeFieldShapes,
      payloadPath: q1?.payloadPath ?? null,
      payloadKeys: q1?.payloadKeys ?? [],
      itemListPath: q1?.itemListPath ?? null,
      resultCount: q1?.resultCount ?? null,
      recordCount: q1?.recordCount ?? null,
      countFields: q1?.countFields ?? [],
      fields: groupFields,
      bodySegmentFields: q1?.bodySegmentFields ?? [],
      bodySegmentValues: q1?.bodySegmentValues ?? [],
    },
    q2: {
      searchable: (personalControl ?? 0) > 0 || (personalAsciiControl ?? 0) > 0,
      briefKeywordCount: countOf(byId, 'q2-personal-brief-keyword'),
      controlNames: [ctx.personalControlName, ctx.personalControlFullName].filter(Boolean),
      controlCount: personalControl,
      asciiControlName: ctx.personalAsciiControlName ?? null,
      asciiControlCount: personalAsciiControl,
      providerCode: personalControlRecord?.providerCode ?? null,
      envelopeKeys: personalControlRecord?.envelopeKeys ?? [],
      envelopeFields: personalControlRecord?.envelopeFields ?? {},
      itemListPath: personalControlRecord?.itemListPath ?? null,
      countFields: personalControlRecord?.countFields ?? [],
      fieldSetIdenticalToGroup: groupFields.length > 0 && personalFields.length > 0
        ? JSON.stringify(groupFields) === JSON.stringify(personalFields)
        : null,
      fields: personalFields,
    },
    q3: {
      parentIdHonored,
      globalParentId: -2,
      globalCount: q3Global,
      scopedParentId: ctx.pageGroupId,
      scopedCount: q3ScopedPage,
      otherScopedParentId: ctx.groupListGroupId ?? null,
      otherScopedCount: q3ScopedOther,
      directoryScopedParentId: ctx.folderAppFileId ?? null,
      directoryScopedCount: q3ScopedDir,
      groupRootViaDiskSearch: byId.get('q3-group-root-via-disk-search')?.providerCode ?? null,
      groupRootViaDiskSearchCount: countOf(byId, 'q3-group-root-via-disk-search'),
      groupRootViaGroupList: byId.get('q3-group-root-via-group-list')?.providerCode ?? null,
      groupRootViaGroupListCount: countOf(byId, 'q3-group-root-via-group-list'),
      groupListCount: countOf(byId, 'q3-group-list'),
      setComparison,
    },
    q4: {
      bodyOnlyKeywords: [KEYWORDS.bodyOnlyA, KEYWORDS.bodyOnlyB],
      bodyWordCounts,
      nonZeroBodyHits,
      bodySegmentFieldsInResponse: bodyFieldsUnion,
      bodySegmentFieldValues: (q1?.bodySegmentValues ?? []),
      verdict: q4Verdict,
    },
  };
}

/* ────────────────────────────── dry-run ────────────────────────────── */

function previewContext() {
  return {
    pageGroupId: '<page URL groupId>',
    personalControlName: '<real personal file name from q2-personal-root-list>',
    personalControlFullName: '<same file name with extension>',
    folderAppFileId: '<folder appFileId from q1-group-positive-control>',
    groupListGroupId: '<first groupId from q3-group-list>',
  };
}

function printDryRun() {
  const ctx = previewContext();
  const plan = PLAN.map((step, index) => ({
    step: index + 1,
    id: step.id,
    question: step.question,
    func: step.func,
    path: ENDPOINTS[step.func],
    keyword: step.keyword ?? null,
    body: step.body(ctx),
    dynamic: step.dynamic ?? [],
    note: step.dynamic?.length ? '动态值由前序步骤实测结果填充，此处是占位符' : undefined,
    purpose: step.purpose,
    mayRetry: typeof step.retry === 'function'
      ? (step.func === 'group:groupList' ? GROUP_LIST_FALLBACK_PATH : `${ENDPOINTS[step.func]}（同 func、参数微调）`)
      : false,
    maySkip: typeof step.skipIf === 'function',
  }));
  console.log(JSON.stringify({
    mode: 'dry-run',
    networkRequests: 0,
    cdp: CDP_ORIGIN,
    limits: { maxRequests: MAX_REQUESTS, maxPageSize: MAX_PAGE_SIZE, sampleLimit: SAMPLE_LIMIT },
    keywords: KEYWORDS,
    endpoints: ENDPOINTS,
    plannedRequestCount: plan.length,
    plan,
  }, null, 2));
}

/* ────────────────────────────── 真实执行 ────────────────────────────── */

const stripInternal = (key, value) => (key.startsWith('_') ? undefined : value);

async function runLive() {
  const startedAt = new Date().toISOString();
  const cdp = await CdpSession.connect();
  const context = cdp.context;
  const ctx = {
    pageGroupId: context.pageGroupId,
    personalControlName: null,
    personalControlFullName: null,
    folderAppFileId: null,
    groupListGroupId: null,
    groupHitName: null,
    groupRootHitName: null,
  };
  const budget = { used: 0 };
  const records = [];

  try {
    for (const step of PLAN) {
      const skipReason = typeof step.skipIf === 'function' ? step.skipIf(ctx, records) : null;
      if (skipReason) {
        records.push({
          id: step.id,
          question: step.question,
          func: step.func,
          keyword: step.keyword ?? null,
          purpose: step.purpose,
          skipped: skipReason,
          resultCount: null,
          fields: [],
          sample: [],
        });
        continue;
      }
      records.push(await executeStep(step, ctx, cdp, budget));
    }
  } finally {
    cdp.close();
  }

  const byId = new Map(records.map((record) => [record.id, record]));
  const fieldsUnion = [...new Set(records.flatMap((record) => record.fields ?? []))]
    .sort((left, right) => left.localeCompare(right));
  const bodyFieldsUnion = findBodyFields(fieldsUnion);
  const answers = computeAnswers(byId, ctx, fieldsUnion, bodyFieldsUnion);

  const report = {
    probe: 'probe-search-index',
    mode: 'run',
    startedAt,
    finishedAt: new Date().toISOString(),
    cdp: context,
    limits: { maxRequests: MAX_REQUESTS, maxPageSize: MAX_PAGE_SIZE, sampleLimit: SAMPLE_LIMIT },
    requestCount: budget.used,
    steps: records,
    summary: {
      resultCount: records.reduce((sum, record) => sum + (record.resultCount ?? 0), 0),
      fields: fieldsUnion,
      bodySegmentFields: bodyFieldsUnion,
      answers,
    },
  };
  console.log(JSON.stringify(report, stripInternal, 2));

  const environmentOk = budget.used > 0
    && records.some((record) => !record.skipped && record.httpStatus === 200);
  return environmentOk ? 0 : 1;
}

/* ────────────────────────────── 入口 ────────────────────────────── */

function printUsage() {
  console.log(`用法：
  node probe-search-index.mjs --dry-run    只打印将发出的请求，零网络请求
  node probe-search-index.mjs --run        连本机 CDP 真实执行（只读，单次最多 ${MAX_REQUESTS} 次请求）
  node probe-search-index.mjs --help

它回答四个问题：群组空间能否按文件名搜、个人空间是否同样可用、parentId 是否限定范围、
是否存在服务端正文检索。所有输出脱敏，不落盘。`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return 0;
  }
  const dryRun = args.includes('--dry-run');
  const run = args.includes('--run');
  if (!dryRun && !run) {
    printUsage();
    return 2;
  }
  if (dryRun && run) {
    console.error('--dry-run 与 --run 不能同时使用');
    return 2;
  }
  if (dryRun) {
    printDryRun();
    return 0;
  }
  try {
    return await runLive();
  } catch (error) {
    console.error(`探测失败：${error?.message ?? error}`);
    return 1;
  }
}

process.exitCode = await main();
