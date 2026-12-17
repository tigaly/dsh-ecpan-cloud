#!/usr/bin/env node
/**
 * P0-2c 语料规模普查：目标云盘群组空间到底有多少目录/文件、什么格式、最深几层。
 *
 * 数据面来自协调者抓包实测（tools/probe-ui-lister.mjs → tools/verify-group-root-lister.mjs）：
 *   POST /drive/service/group/group?func=group:groupList
 *   {"createdByUsn":10054994,"diskType":2,"isGroup":1,"parentId":"<groupId 或父条目 appFileId>",
 *    "reqPage":"1","pageSize":50,"orderBy":"desc","orderField":"modify_date",
 *    "picThumbnail":1,"picWidth":72,"picHeight":72,"isGroupMembers":false}
 * 关键点：**createdByUsn 是空间创建者 USN**（不是登录用户的 usn，也不是 rootUsn 随便猜的值）。
 * 缺了它，同一 body 会返回 errors.findParentFolderNotExisted —— 那是权限上下文缺失，不是目录不存在。
 *
 * 用法：
 *   node tools/census-group-corpus.mjs --dry-run
 *   node tools/census-group-corpus.mjs --run [--group 750780] [--created-by-usn 10054994]
 *
 * 硬边界（写在代码里）：
 *   - 只读白名单：只有 group:groupList 一个 POST；不下载、不写云端、不 createTarget / closeTarget。
 *   - 深度 ≤ 4、POST ≤ 60、条目 ≤ 1200；触顶即停并给出 truncated:true + stopReason。
 *   - **本脚本不写任何文件**（临时产物零个），因此全程不需要也不执行任何删除操作。
 *   - 输出脱敏：不打印 Cookie/token；文件名/路径只需少量样例，其余只给统计。
 *
 * 退出码：0 = 普查完成（结论见 JSON）；2 = 无法开始（CDP/portal 页不可用、目标空间或 USN 取不到）。
 */

import process from 'node:process';

const CDP_ENDPOINT = 'http://127.0.0.1:9222';
const GROUP_LIST = '/drive/service/group/group?func=group:groupList';

const LIMITS = Object.freeze({
  maxDepth: 4, // 根目录的子项 = 深度 1；只下钻到深度 4
  maxPosts: 60, // 只数 group:groupList 的 POST
  maxItems: 1200,
  pageSize: 50,
});

/** 协调者给的默认值；--created-by-usn 可覆盖。 */
const DEFAULT_CREATED_BY_USN = 10054994;
const DEFAULT_GROUP_ID = '750780';
const TARGET_SPACE_NAME = '数智能力开发组';
const FUZZY_PATTERNS = Object.freeze(['数智', '总控表', '管理组', '开发组', '数智能力']);

const SENSITIVE_KEY = /(cookie|token|ticket|sign|secret|session|auth|passwd|password|url|md5)/i;

// ── 参数 ────────────────────────────────────────────────────────────────────────

function argValue(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const ARGS = Object.freeze({
  dryRun: process.argv.includes('--dry-run'),
  run: process.argv.includes('--run'),
  help: process.argv.includes('--help') || process.argv.includes('-h'),
  group: argValue('group', DEFAULT_GROUP_ID),
  createdByUsn: argValue('created-by-usn', null),
  // 默认硬上限 60；显式抬升需要在报告里说明（协调者 #15 要求 POST ≤60）。
  maxPostsOverride: argValue('max-posts', null),
  // 默认深度 4（#15）；#44 批准抬到 6 时用 --max-depth 6。
  maxDepthOverride: argValue('max-depth', null),
});

/**
 * 协调者 #31 规则 2：遇到任何 `code !== 'S_OK'` 或传输失败就**停**，不重试、不翻滚。
 * 所以普查模式下：传输层失败不重试，错误即终止，并把 dirId 前 8 位 + code 记下来。
 */
const STRICT_STOP_ON_ERROR = true;

/** 生效的 POST 上限：默认 60，--max-posts 覆盖时如实记录到输出里。 */
const POST_CAP = (() => {
  const parsed = Number(ARGS.maxPostsOverride);
  if (!ARGS.maxPostsOverride || !Number.isFinite(parsed) || parsed <= 0) return LIMITS.maxPosts;
  return Math.floor(parsed);
})();

/** 生效的深度上限：默认 4，--max-depth 覆盖（#44 批准 6）。 */
const DEPTH_CAP = (() => {
  const parsed = Number(ARGS.maxDepthOverride);
  if (!ARGS.maxDepthOverride || !Number.isFinite(parsed) || parsed < 1) return LIMITS.maxDepth;
  return Math.min(10, Math.floor(parsed));
})();

/** 生效上限集中一处，保证输出里的 `limits` 与实际封顶一致（verifier #48-②）。 */
function effectiveLimits() {
  return {
    maxDepth: DEPTH_CAP,
    maxPosts: POST_CAP,
    maxItems: LIMITS.maxItems,
    pageSize: LIMITS.pageSize,
    declaredDefaults: { maxDepth: LIMITS.maxDepth, maxPosts: LIMITS.maxPosts },
    overridden: { maxDepth: DEPTH_CAP !== LIMITS.maxDepth, maxPosts: POST_CAP !== LIMITS.maxPosts },
  };
}

// ── 通用小工具 ──────────────────────────────────────────────────────────────────

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

function section(title) {
  line('');
  line(`── ${title} ${'─'.repeat(Math.max(0, 72 - title.length))}`);
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase();
}

function shortText(value, max = 80) {
  const text = String(value ?? '');
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function redact(value, depth = 0) {
  if (depth > 5) return '«deep»';
  if (Array.isArray(value)) return value.slice(0, 5).map((entry) => redact(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = SENSITIVE_KEY.test(key) ? '«redacted»' : redact(entry, depth + 1);
    return out;
  }
  if (typeof value === 'string' && value.length > 120) return `${value.slice(0, 120)}…`;
  return value;
}

function pickFirst(object, keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

const NAME_KEYS = ['fileName', 'name', 'title', 'groupName', 'showName'];
/** 空间条目用 groupId，目录条目用 appFileId —— 两种都要认，否则空间 id 会解析成空串。 */
const ID_KEYS = ['appFileId', 'fileId', 'groupId', 'id'];

function nameOf(item) {
  return pickFirst(item, NAME_KEYS);
}

function idOf(item) {
  return pickFirst(item, ID_KEYS);
}

/** fileType===1 视为目录（协调者指定）；同时留一份 fileType 直方图供审计。 */
function isDirectory(item) {
  return Number(item?.fileType) === 1;
}

/**
 * 扩展名：优先用服务端 `fileExt`，退化到文件名后缀。
 * 目录条目没有 fileExt，不会进入这里。
 */
function extensionOf(item) {
  const rawExt = pickFirst(item, ['fileExt']);
  if (typeof rawExt === 'string' && rawExt.trim() !== '') {
    return rawExt.trim().replace(/^\./, '').toLowerCase().slice(0, 12);
  }
  const text = String(nameOf(item) ?? '');
  const dot = text.lastIndexOf('.');
  if (dot <= 0 || dot === text.length - 1) return '(无扩展名)';
  return text.slice(dot + 1).toLowerCase().slice(0, 12);
}

function resultListOf(json) {
  const container = json?.var ?? json?.data ?? json?.result ?? null;
  return Array.isArray(container?.resultList) ? container.resultList : [];
}

function containerOf(json) {
  return json?.var ?? json?.data ?? json?.result ?? null;
}

// ── CDP（一条 WebSocket，结束必 close）──────────────────────────────────────────

class CdpClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  static async #http(pathname) {
    const response = await fetch(`${CDP_ENDPOINT}${pathname}`, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`CDP ${pathname} → HTTP ${response.status}`);
    return response.json();
  }

  static version() {
    return CdpClient.#http('/json/version');
  }

  static async pickPortalTarget() {
    const targets = await CdpClient.#http('/json/list');
    const pages = targets.filter((target) => target.type === 'page' && typeof target.url === 'string' && target.url.includes('/portal/'));
    if (pages.length === 0) throw new Error('没有找到已打开的 /portal/ 页面；请先登录并打开云盘页（本脚本不新建 tab）。');
    const drivePage = pages.find((target) => /#\/drive\//.test(target.url));
    return drivePage ?? pages[0];
  }

  static async connect(page) {
    if (typeof globalThis.WebSocket !== 'function') throw new Error('当前 Node 运行时没有全局 WebSocket。');
    const client = new CdpClient();
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    client.#ws = socket;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket 握手超时')), 10_000);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('WebSocket 连接失败'));
      }, { once: true });
    });
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (message.id === undefined) return;
      const waiter = client.#pending.get(message.id);
      if (!waiter) return;
      client.#pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`CDP ${message.error.message ?? 'error'}`));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      client.#closed = true;
      for (const waiter of client.#pending.values()) waiter.reject(new Error('CDP 连接已关闭'));
      client.#pending.clear();
    });
    await client.send('Runtime.enable', {});
    return client;
  }

  send(method, params = {}, timeoutMs = 30_000) {
    if (this.#closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, timeoutMs = 30_000) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: false }, timeoutMs);
    if (result.exceptionDetails) throw new Error(`页面内脚本抛错：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'unknown'}`);
    return result.result?.value;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#ws.close();
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

// ── 请求（只读白名单 + 计数）────────────────────────────────────────────────────

const stats = { posts: 0, failed: 0, retried: 0, pages: 0 };

function bodyFor(parentId, createdByUsn, pageNo) {
  return {
    createdByUsn: Number(createdByUsn),
    diskType: 2,
    isGroup: 1,
    parentId: String(parentId),
    reqPage: String(pageNo),
    pageSize: LIMITS.pageSize,
    orderBy: 'desc',
    orderField: 'modify_date',
    picThumbnail: 1,
    picWidth: 72,
    picHeight: 72,
    isGroupMembers: false,
  };
}

async function postList(client, path, body, { retry = true } = {}) {
  if (path !== GROUP_LIST) throw new Error(`拒绝请求：${path} 不在只读白名单内（只允许 group:groupList）`);
  const attempt = async () => {
    if (stats.posts >= POST_CAP) throw new Error(`已达 POST 上限 ${POST_CAP}`);
    stats.posts += 1;
    const expression = `(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(${JSON.stringify(path)}, {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: { 'Accept': 'application/json', 'Content-Type': 'application/json;charset=UTF-8' },
          body: ${JSON.stringify(JSON.stringify(body))},
          signal: controller.signal
        });
        const text = await response.text();
        return { status: response.status, ok: response.ok, text: text.length > 600000 ? text.slice(0, 600000) : text };
      } catch (error) {
        return { transportError: true, message: String((error && error.message) || error) };
      } finally {
        clearTimeout(timer);
      }
    })()`;
    const raw = await client.evaluate(expression);
    if (!raw || raw.transportError) {
      stats.failed += 1;
      return { transportError: true, message: raw?.message ?? 'unknown' };
    }
    let json = null;
    try {
      json = JSON.parse(raw.text);
    } catch {
      return { parseError: true, status: raw.status, text: shortText(raw.text, 200) };
    }
    const codeKey = ['code', 'retcode', 'retCode', 'resultCode'].find((key) => Object.hasOwn(json, key));
    return { ok: raw.ok, status: raw.status, json, code: codeKey ? json[codeKey] : null };
  };
  const first = await attempt();
  // #31：错误路径的重复请求没有信息量 —— 严格模式下传输失败也不重试。
  if (first.transportError && retry && !STRICT_STOP_ON_ERROR && stats.posts < POST_CAP - 1) {
    stats.retried += 1;
    return attempt();
  }
  return first;
}

function isOk(response) {
  return Boolean(response && !response.transportError && !response.parseError && response.code === 'S_OK');
}

// ── 目标空间 / createdByUsn 解析 ────────────────────────────────────────────────

async function listSpaces(client) {
  const response = await postList(client, GROUP_LIST, { diskType: 2, isGroup: 1, parentId: '-2' });
  if (!isOk(response)) return { ok: false, response };
  return { ok: true, items: resultListOf(response.json) };
}

function matchSpace(items) {
  const target = normalizeText(TARGET_SPACE_NAME);
  const exact = [];
  const fuzzy = [];
  for (const item of items) {
    const name = nameOf(item);
    if (typeof name !== 'string') continue;
    const normalized = normalizeText(name);
    if (normalized.includes(target)) exact.push(item);
    else if (FUZZY_PATTERNS.some((pattern) => normalized.includes(normalizeText(pattern)))) fuzzy.push(item);
  }
  return exact[0] ?? fuzzy[0] ?? null;
}

/** 页面 URL 的 hash 里带 ?createdByUsn=（location.search 取不到）。 */
function usnFromUrl(url) {
  const match = /[?&]createdByUsn=(\d+)/.exec(String(url ?? ''));
  return match ? match[1] : null;
}

// ── dry-run ────────────────────────────────────────────────────────────────────

function runDry() {
  line('=== census-group-corpus —— DRY RUN（只打印计划，绝不联网）===');
  const calls = [];
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  globalThis.fetch = (...args) => {
    calls.push(String(args[0]));
    throw new Error('NETWORK_TRAP: --dry-run 不允许任何网络请求');
  };
  globalThis.WebSocket = class TrapWebSocket {
    constructor(url) {
      calls.push(String(url));
      throw new Error('NETWORK_TRAP: --dry-run 不允许连接 CDP');
    }
  };
  try {
    line('');
    line('1. GET http://127.0.0.1:9222/json/list —— 复用已有 /portal/ page target（不新建、不关闭）');
    line('2. POST /drive/service/group/group?func=group:groupList');
    line(`   body: ${JSON.stringify({ diskType: 2, isGroup: 1, parentId: '-2' })}  （列群组空间，取 groupId 与 createdByUsn）`);
    line('3. POST 同一端点列根目录');
    line(`   body: ${JSON.stringify(bodyFor(ARGS.group, ARGS.createdByUsn ?? DEFAULT_CREATED_BY_USN, 1))}`);
    line(`4. BFS 递归：parentId 换成父条目的 appFileId；深度 ≤${DEPTH_CAP}、POST ≤${POST_CAP}、条目 ≤${LIMITS.maxItems}；`);
    line(`   每个目录按 recordCount/pageSize 翻页（reqPage 用字符串，与界面一致）。`);
    line('');
    line(`只读白名单：${GROUP_LIST}`);
    line(`硬边界：POST ≤ ${POST_CAP}、条目 ≤ ${LIMITS.maxItems}、深度 ≤ ${DEPTH_CAP}、pageSize ≤ ${LIMITS.pageSize}；不写文件、不删除任何东西。`);
    line('');
    line('=== JSON 结论（dry-run 版）===');
    line(JSON.stringify({
      mode: 'dry-run',
      networkRequests: 0,
      networkCalls: calls.length,
      groupId: ARGS.group,
      createdByUsn: ARGS.createdByUsn ?? DEFAULT_CREATED_BY_USN,
      limits: effectiveLimits(),
      allowedPaths: [GROUP_LIST],
    }, null, 2));
  } finally {
    globalThis.fetch = realFetch;
    globalThis.WebSocket = realWebSocket;
  }
  return 0;
}

// ── run ────────────────────────────────────────────────────────────────────────

async function runCensus() {
  line('=== census-group-corpus —— RUN（只读普查）===');
  const conclusion = {
    mode: 'run',
    ok: false,
    startedAt: new Date().toISOString(),
    runtime: { node: process.version, cdp: CDP_ENDPOINT },
    limits: effectiveLimits(),
    groupId: ARGS.group,
    dirCount: 0,
    fileCount: 0,
    byExt: {},
    maxDepth: 0,
    requestCount: 0,
    truncated: false,
    stopReason: null,
  };
  const startedAt = Date.now();
  let client = null;
  try {
    try {
      const version = await CdpClient.version();
      conclusion.runtime.browser = version.Browser ?? null;
    } catch (error) {
      return { ...conclusion, error: `CDP_UNREACHABLE: ${error.message}` };
    }
    const page = await CdpClient.pickPortalTarget();
    conclusion.target = { id: page.id, createdByUsnInUrl: usnFromUrl(page.url) };
    line(`复用已存在 page target：${page.id}`);
    client = await CdpClient.connect(page);

    // 目标空间（顺便拿到权威 createdByUsn）
    const spaceListing = await listSpaces(client);
    let spaceItem = null;
    if (spaceListing.ok) {
      spaceItem = matchSpace(spaceListing.items);
      const spaceId = spaceItem ? String(idOf(spaceItem) ?? '') : null;
      conclusion.space = {
        name: spaceItem ? nameOf(spaceItem) ?? null : null,
        groupId: spaceId,
        createdByUsn: spaceItem?.createdByUsn ?? null,
        listedCount: spaceListing.items.length,
      };
      line(`群组空间 ${spaceListing.items.length} 个；目标「${conclusion.space.name ?? '未命中'}」groupId=${spaceId ?? '?'} createdByUsn=${conclusion.space.createdByUsn ?? '?'}`);
      if (spaceId && spaceId !== ARGS.group) {
        line(`⚠ 列表里的 groupId 与 --group 不一致，以列表为准（${spaceId}）`);
        conclusion.groupId = spaceId;
      }
    } else {
      line('⚠ 列群组空间失败，改用 --group 与 --created-by-usn 继续');
    }

    // createdByUsn 候选顺序：参数 → 默认常量 → URL hash → 空间列表条目
    const candidates = [];
    const pushCandidate = (value, source) => {
      if (value === undefined || value === null || String(value) === '') return;
      if (candidates.some((entry) => String(entry.value) === String(value))) return;
      candidates.push({ value: String(value), source });
    };
    pushCandidate(ARGS.createdByUsn, 'argument --created-by-usn');
    pushCandidate(DEFAULT_CREATED_BY_USN, 'default constant 10054994');
    pushCandidate(conclusion.target.createdByUsnInUrl, 'page URL hash ?createdByUsn=');
    pushCandidate(spaceItem?.createdByUsn, 'group:groupList space item');

    // 用最小代价确认哪个 createdByUsn 真的能列根目录（每次 1 个 POST）
    let createdByUsn = null;
    let createdByUsnSource = null;
    let probeItems = [];
    let lastProbe = null;
    // #31 规则 2：任何非 S_OK 立即终止，候补链不再继续翻滚。
    let fatal = null;
    for (const candidate of candidates) {
      if (stats.posts >= POST_CAP) break;
      const response = await postList(client, GROUP_LIST, bodyFor(conclusion.groupId, candidate.value, 1));
      stats.pages += 1;
      lastProbe = response;
      const items = response?.json ? resultListOf(response.json) : [];
      if (isOk(response) && items.length > 0) {
        createdByUsn = candidate.value;
        createdByUsnSource = candidate.source;
        probeItems = items;
        break;
      }
      fatal = {
        dirIdPrefix: String(conclusion.groupId).slice(0, 8),
        code: response?.code ?? (response?.transportError ? 'TRANSPORT' : 'UNKNOWN'),
        phase: 'createdByUsn probe',
        createdByUsnTried: candidate.value,
      };
      line(`  ✗ createdByUsn=${candidate.value}（${candidate.source}）→ code=${JSON.stringify(fatal.code)} items=${items.length} —— 按 #31 规则 2 立即停止，不再试候补`);
      break;
    }
    conclusion.createdByUsn = createdByUsn;
    conclusion.createdByUsnSource = createdByUsnSource;
    if (!createdByUsn) {
      conclusion.ok = false;
      conclusion.error = 'NO_WORKING_CREATED_BY_USN';
      conclusion.fatal = fatal;
      conclusion.requestCount = stats.posts;
      conclusion.sample = lastProbe?.json ? redact(lastProbe.json) : lastProbe ?? null;
      line('✗ createdByUsn 首选值就列不出根目录，按 #31 规则 2 中止（没有为凑数换候选重试）');
      return conclusion;
    }
    line(`✓ createdByUsn=${createdByUsn}（来源：${createdByUsnSource}）能列根目录，根目录 ${probeItems.length} 条`);

    // BFS
    const dirs = [];
    const files = [];
    const errors = [];
    const emptyButNonZeroPages = [];
    const fileTypeHistogram = {};
    let stopReason = 'completed';
    const queue = [{ parentId: conclusion.groupId, depth: 0 }];
    let firstPageItems = probeItems;
    let firstPageRecordCount = Number(containerOf(lastProbe.json)?.recordCount ?? probeItems.length);

    while (queue.length > 0) {
      if (stats.posts >= POST_CAP) {
        stopReason = 'maxPosts';
        break;
      }
      if (dirs.length + files.length >= LIMITS.maxItems) {
        stopReason = 'maxItems';
        break;
      }
      const node = queue.shift();
      let pageNo = 1;
      for (;;) {
        let items;
        let recordCount;
        if (pageNo === 1 && node.depth === 0) {
          // 根目录第一页已经花过一次 POST 探明 createdByUsn，直接复用，不重复请求
          items = firstPageItems;
          recordCount = firstPageRecordCount;
        } else {
          if (stats.posts >= POST_CAP) {
            stopReason = 'maxPosts';
            break;
          }
          if (dirs.length + files.length >= LIMITS.maxItems) {
            stopReason = 'maxItems';
            break;
          }
          const response = await postList(client, GROUP_LIST, bodyFor(node.parentId, createdByUsn, pageNo));
          stats.pages += 1;
          if (!isOk(response)) {
            // #31 规则 2：不重试、不换参数再问，直接停在这里并留下证据。
            fatal = {
              dirIdPrefix: String(node.parentId).slice(0, 8),
              code: response?.code ?? (response?.transportError ? 'TRANSPORT' : 'UNKNOWN'),
              phase: 'bfs',
              page: pageNo,
              depth: node.depth,
            };
            errors.push({ ...fatal });
            break;
          }
          items = resultListOf(response.json);
          recordCount = Number(containerOf(response.json)?.recordCount ?? items.length);
        }

        // #31 规则 4：返回空但 recordCount>0 的分页异常单独列，不当 0 处理。
        if (items.length === 0 && recordCount > 0) {
          emptyButNonZeroPages.push({ dirIdPrefix: String(node.parentId).slice(0, 8), page: pageNo, recordCount, depth: node.depth });
        }

        for (const item of items) {
          const depth = node.depth + 1;
          const typeKey = `fileType=${JSON.stringify(item?.fileType ?? null)}`;
          fileTypeHistogram[typeKey] = (fileTypeHistogram[typeKey] ?? 0) + 1;
          if (dirs.length + files.length >= LIMITS.maxItems) {
            stopReason = 'maxItems';
            break;
          }
          if (isDirectory(item)) {
            const id = idOf(item);
            dirs.push({ name: nameOf(item) ?? null, id: id != null ? String(id) : null, depth, filePath: typeof item?.filePath === 'string' ? item.filePath : null });
            if (depth < DEPTH_CAP && id !== undefined) queue.push({ parentId: String(id), depth });
          } else {
            files.push({ name: nameOf(item) ?? null, depth, ext: extensionOf(item), size: Number(item?.fileSize) || 0 });
          }
        }
        if (stopReason !== 'completed' || fatal) break;
        const pageCount = Math.max(1, Math.ceil(recordCount / LIMITS.pageSize));
        if (pageNo >= pageCount || items.length === 0) break;
        pageNo += 1;
      }
      firstPageItems = [];
      if (fatal) {
        stopReason = fatal.code === 'TRANSPORT' ? 'transportError' : 'providerError';
        break;
      }
    }

    // 统计
    const byExt = {};
    const byExtBytesRaw = {};
    for (const file of files) {
      byExt[file.ext] = (byExt[file.ext] ?? 0) + 1;
      byExtBytesRaw[file.ext] = (byExtBytesRaw[file.ext] ?? 0) + file.size;
    }
    const byExtSorted = Object.entries(byExt).sort((left, right) => right[1] - left[1]);
    // #44：按**字节降序**给 byExtBytes，让"谁撑起体积"在数据里直接看出来。
    const byExtBytesSorted = Object.entries(byExtBytesRaw).sort((left, right) => right[1] - left[1]);
    const byExtBytes = Object.fromEntries(byExtBytesSorted);
    const maxDepth = Math.max(0, ...dirs.map((dir) => dir.depth), ...files.map((file) => file.depth));
    const sizeBytes = files.reduce((sum, file) => sum + file.size, 0);
    const mib = (bytes) => Number((bytes / 1024 / 1024).toFixed(1));
    const pct = (bytes) => (sizeBytes > 0 ? Number(((bytes / sizeBytes) * 100).toFixed(1)) : 0);
    // 体积归因：Top3 按字节 + 份数 Top3，两者并列才能证明"份数最多 ≠ 体积最大"。
    const volumeTop = byExtBytesSorted.slice(0, 3).map(([ext, bytes]) => ({ ext, bytes, mib: mib(bytes), percent: pct(bytes), count: byExt[ext] ?? 0 }));
    const countTop = byExtSorted.slice(0, 3).map(([ext, count]) => ({ ext, count, bytes: byExtBytesRaw[ext] ?? 0, mib: mib(byExtBytesRaw[ext] ?? 0) }));
    const deepBoundary = dirs.filter((dir) => dir.depth >= DEPTH_CAP && dir.id !== null);
    // 还没展开的目录 = BFS 队列里剩下的；它们的内容完全没被统计，是"下界"的直接来源。
    const unexpandedDirCount = queue.length;

    conclusion.dirCount = dirs.length;
    conclusion.fileCount = files.length;
    conclusion.byExt = Object.fromEntries(byExtSorted);
    conclusion.totalBytes = sizeBytes;
    conclusion.byExtBytes = byExtBytes; // 字节降序（#44）
    conclusion.volumeAttribution = { byBytesTop3: volumeTop, byCountTop3: countTop };
    conclusion.maxDepth = maxDepth;
    conclusion.requestCount = stats.posts;
    conclusion.truncated = stopReason !== 'completed';
    conclusion.stopReason = stopReason;
    conclusion.itemsTotal = dirs.length + files.length;
    conclusion.pagesFetched = stats.pages;
    conclusion.failedRequests = stats.failed;
    conclusion.retriedRequests = stats.retried;
    conclusion.dirsByDepth = dirs.reduce((acc, dir) => {
      acc[`depth=${dir.depth}`] = (acc[`depth=${dir.depth}`] ?? 0) + 1;
      return acc;
    }, {});
    conclusion.fileTypeHistogram = fileTypeHistogram;
    conclusion.depthBoundaryDirCount = deepBoundary.length;
    conclusion.unexpandedDirCount = unexpandedDirCount;
    conclusion.countsAreLowerBound = stopReason !== 'completed' || unexpandedDirCount > 0;
    conclusion.fileSizeBytes = sizeBytes;
    conclusion.errors = errors.slice(0, 5);
    conclusion.fatal = fatal;
    conclusion.emptyButNonZeroPages = emptyButNonZeroPages.slice(0, 10);
    conclusion.emptyButNonZeroPageCount = emptyButNonZeroPages.length;
    conclusion.directorySample = dirs.slice(0, 12).map((dir) => ({ name: dir.name, depth: dir.depth, filePath: shortText(dir.filePath ?? '—', 80) }));
    conclusion.fileSample = files.slice(0, 12).map((file) => ({ name: file.name, depth: file.depth, ext: file.ext }));
    conclusion.elapsedMs = Date.now() - startedAt;
    conclusion.ok = true;
    conclusion.finishedAt = new Date().toISOString();

    section('普查汇总');
    line(`  目标空间           ${conclusion.space?.name ?? 'n/a'}（groupId=${conclusion.groupId}，createdByUsn=${createdByUsn} ← ${createdByUsnSource}）`);
    line(`  dirCount           ${conclusion.dirCount}`);
    // 单位按 #37 写准：除的是 1024 的二次方，所以是 MiB，不是 MB。
    line(`  fileCount          ${conclusion.fileCount}（合计 ${(sizeBytes / 1024 / 1024).toFixed(1)} MiB）`);
    line(`  byExt              ${JSON.stringify(conclusion.byExt)}`);
    line(`  totalBytes         ${sizeBytes} B（${(sizeBytes / 1024 / 1024 / 1024).toFixed(2)} GiB）`);
    line(`  byExtBytes         ${JSON.stringify(byExtBytes)}`);
    line(`  体积归因(字节降序)  ${volumeTop.map((entry) => `${entry.ext} ${entry.mib} MiB(${entry.percent}%)×${entry.count}份`).join(' · ')}`);
    line(`  份数 Top3          ${countTop.map((entry) => `${entry.ext} ${entry.count}份(${entry.mib} MiB)`).join(' · ')}  ← 与体积排序不同 = "份数最多≠体积最大"`);
    line(`  maxDepth           ${conclusion.maxDepth}（上限 ${DEPTH_CAP}；深度边界上还有 ${deepBoundary.length} 个目录未下钻）`);
    line(`  requestCount       ${conclusion.requestCount}/${POST_CAP}（其中取页 ${conclusion.pagesFetched} 次，失败 ${stats.failed}，重试 ${stats.retried}）`);
    line(`  truncated          ${conclusion.truncated}（stopReason=${conclusion.stopReason}）`);
    line(`  未展开目录         ${unexpandedDirCount} 个（其内容完全未统计）→ 以上计数是**下界**：${conclusion.countsAreLowerBound}`);
    if (fatal) line(`  ✗ 提前终止          ${JSON.stringify(fatal)}（#31 规则 2：非 S_OK 即停，不重试）`);
    if (emptyButNonZeroPages.length > 0) line(`  ⚠ 空页异常         ${emptyButNonZeroPages.length} 页返回空但 recordCount>0：${JSON.stringify(emptyButNonZeroPages.slice(0, 5))}`);
    line(`  目录深度分布       ${JSON.stringify(conclusion.dirsByDepth)}`);
    line(`  fileType 直方图    ${JSON.stringify(fileTypeHistogram)}`);
    line(`  耗时               ${conclusion.elapsedMs} ms`);
    return conclusion;
  } finally {
    if (client) await client.close();
  }
}

// ── 入口 ────────────────────────────────────────────────────────────────────────

async function main() {
  if (ARGS.help) {
    line('用法：');
    line('  node tools/census-group-corpus.mjs --dry-run   # 只打印计划，不联网（默认）');
    line('  node tools/census-group-corpus.mjs --run [--group 750780] [--created-by-usn 10054994]');
    return 0;
  }
  if (ARGS.run && ARGS.dryRun) {
    line('✗ --run 与 --dry-run 不能同时指定');
    return 2;
  }
  if (!ARGS.run) return runDry();

  let conclusion;
  try {
    conclusion = await runCensus();
  } catch (error) {
    line('');
    line(`✗ 普查中断：${error?.message ?? error}`);
    conclusion = { mode: 'run', ok: false, error: String(error?.message ?? error), requestCount: stats.posts };
  }
  section('JSON 结论（可直接粘贴）');
  line(JSON.stringify(conclusion, null, 2));
  const fatal = conclusion?.error === 'CDP_UNREACHABLE' || String(conclusion?.error ?? '').includes('没有找到已打开的');
  return fatal ? 2 : 0;
}

process.on('unhandledRejection', (error) => {
  process.stderr.write(`未处理的 rejection：${error?.message ?? error}\n`);
  process.exitCode = 2;
});

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`致命错误：${error?.stack ?? error}\n`);
  process.exitCode = 2;
});
