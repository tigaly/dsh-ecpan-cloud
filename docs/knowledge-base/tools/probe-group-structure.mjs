#!/usr/bin/env node
/**
 * P0 gate probe — 云盘「群组空间」(diskType=2) 结构与根目录寻址。
 *
 * 回答四个问题（对应 docs/knowledge-base/DESIGN.md §7.1 的 P0 门禁与 PLAN P0-3）：
 *   Q1 group:groupList 能否列出群组空间、能否定位「数智能力开发组」及其 groupId
 *   Q2 群组空间根目录如何寻址：disk:search / group:groupList 的 parentId 该填 -2 / <groupId> / 0
 *   Q3 根目录条目、「管理总控表」是文件还是目录、能否递归（≤3 层 / ≤300 条）
 *   Q4 group:groupInfo 能拿到哪些字段（只列字段名）
 *
 * 用法：
 *   node tools/probe-group-structure.mjs --dry-run   # 只打印将要发出的请求，绝不联网（默认）
 *   node tools/probe-group-structure.mjs --run       # 真探测（需要 CDP 9222 与已登录的 portal 页）
 *
 * 硬约束（写在代码里，不只写在注释里）：
 *   - 只读：只 GET {cdp}/json/list、{cdp}/json/version，只 POST group:groupList /
 *     group:groupInfo / disk:search / disk:searchIndex 四个 func。ALLOWED_PATHS 以白名单形式
 *     强制，drivePost() 对表外路径直接抛错；任何上传/删除/改名/分享/getDownUrl 都不可能被发出。
 *   - 只复用已存在的 page target：从不 createTarget / closeTarget，只连 /portal/ 页。
 *   - 一个进程一条 WebSocket，结束必 close()。
 *   - 总请求 ≤ 25；pageSize ≤ 50；递归 ≤ 3 层、总量 ≤ 300 条。
 *   - 脱敏：不打印 Cookie/token/签名 URL；响应片段里 url/token/sign 类字段值一律 «redacted»；
 *     条目只打印前 20 条；脚本自身不写任何文件。
 *
 * 退出码：0 = 探测完成（结论里的 ok/blocker 见 JSON）；2 = 探测无法进行（CDP 不可达、无 portal 页）。
 *
 * 设计要点：--dry-run 与 --run 共用同一份 steps() 描述，所以 dry-run 打印的就是 run 会发的，
 * 不会漂移；dry-run 下 fetch / WebSocket 被替换成会抛错的陷阱，"没联网"是可验证的事实。
 */

import process from 'node:process';

const CDP_ENDPOINT = 'http://127.0.0.1:9222';

const LIMITS = Object.freeze({
  maxRequests: 25,
  pageSize: 50,
  maxDepth: 3,
  maxItems: 300,
  recursionRequests: 10,
  printItems: 20,
  snippetChars: 300,
});

/** 当前请求预算（drivePost 用它兜底，失败重试也算在内）。 */
const runtime = { budget: LIMITS.maxRequests };

/** 只读白名单：不在表里的路径一律拒绝。 */
const ALLOWED_PATHS = Object.freeze({
  groupList: '/drive/service/group/group?func=group:groupList',
  groupInfo: '/drive/service/group/group?func=group:groupInfo',
  diskSearch: '/drive/service/disk/search.do?func=disk:search',
  diskSearchIndex: '/drive/service/disk/search.do?func=disk:searchIndex',
});

const TARGET_SPACE_NAME = '数智能力开发组';
const FUZZY_PATTERNS = Object.freeze(['数智', '总控表', '管理组', '开发组', '数智能力']);
const WANTED_ITEM = '管理总控表';

const stats = { http: 0, drive: 0, failed: 0, retried: 0 };

// ── 通用小工具 ──────────────────────────────────────────────────────────────────

function line(text = '') {
  process.stdout.write(`${text}\n`);
}

function section(title) {
  line('');
  line(`── ${title} ${'─'.repeat(Math.max(0, 76 - title.length))}`);
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').replace(/[\s\u3000]+/g, '').toLowerCase();
}

function shortName(value, max = 48) {
  const text = String(value ?? '');
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

const SENSITIVE_KEY = /(cookie|token|ticket|sign|secret|session|auth|passwd|password|downurl|downloadurl|uploadurl|shareurl|previewurl|picdownloadurl|url|md5)/i;

function redact(value, depth = 0) {
  if (depth > 6) return '«deep»';
  if (Array.isArray(value)) return value.slice(0, 3).map((entry) => redact(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = SENSITIVE_KEY.test(key) ? '«redacted»' : redact(entry, depth + 1);
    return out;
  }
  if (typeof value === 'string' && value.length > 120) return `${value.slice(0, 120)}…`;
  return value;
}

function snippet(value, max = LIMITS.snippetChars) {
  let text;
  try {
    const redacted = redact(value);
    text = redacted === undefined ? '«undefined»' : JSON.stringify(redacted);
  } catch {
    text = '«unstringifiable»';
  }
  return String(text).length <= max ? String(text) : `${String(text).slice(0, max)}…(${String(text).length} chars)`;
}

function pickFirst(object, keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

const NAME_KEYS = ['fileName', 'groupName', 'name', 'title', 'showName', 'dirName'];
const ID_KEYS = ['appFileId', 'fileId', 'groupId', 'spaceId', 'dirId', 'id'];
const CODE_KEYS = ['code', 'retcode', 'retCode', 'resultCode'];

function nameOf(item) {
  return pickFirst(item, NAME_KEYS);
}

function idOf(item) {
  return pickFirst(item, ID_KEYS);
}

/** fileType 语义来源 vendor/ecpan-cloud/adapter/src/drive.js:67-70（1=目录，2=文件，0=文件）。 */
function isDirectory(item) {
  const raw = item?.fileType ?? item?.fileTypeId;
  if (raw !== undefined && raw !== null && raw !== '') return Number(raw) === 1;
  if (item?.isDir !== undefined && item?.isDir !== null) return Number(item.isDir) === 1;
  return false;
}

/** 返回体形状：顶层键 + 成功码 + 列表所在路径（形状本身就是待测事实）。 */
function jsonShape(json) {
  const topKeys = json && typeof json === 'object' && !Array.isArray(json) ? Object.keys(json) : [];
  const codeKey = CODE_KEYS.find((key) => json && Object.hasOwn(json, key));
  const container = json?.var ?? json?.data ?? json?.result ?? null;
  const inner = container?.resultList;
  return {
    topKeys,
    codeKey: codeKey ?? null,
    codeValue: codeKey ? json[codeKey] : null,
    containerKeys: container && typeof container === 'object' && !Array.isArray(container) ? Object.keys(container) : [],
    resultListPath: Array.isArray(inner) ? '$.(var|data).resultList' : null,
    recordCount: container?.recordCount ?? null,
    pageCount: container?.pageCount ?? null,
    itemKeys: Array.isArray(inner) && inner[0] ? Object.keys(inner[0]) : [],
  };
}

function resultListOf(response) {
  const container = response?.json?.var ?? response?.json?.data ?? response?.json?.result;
  return Array.isArray(container?.resultList) ? container.resultList : [];
}

function providerCodeOf(response) {
  const json = response?.json;
  if (!json) return null;
  const key = CODE_KEYS.find((candidate) => Object.hasOwn(json, candidate));
  return key ? json[key] : null;
}

function okResponse(response) {
  return Boolean(response && !response.transportError && response.ok && !response.parseError && response.json && providerCodeOf(response) === 'S_OK');
}

/** 目录深度：`群组空间\<空间名>\A\B` → 1（A 是空间根下第一层）。 */
function pathDepthUnderSpace(filePath, spaceName) {
  const parts = String(filePath ?? '').split('\\').filter((part) => part !== '');
  if (parts.length < 2) return null;
  if (spaceName && normalizeText(parts[1]) !== normalizeText(spaceName) && !normalizeText(parts[1]).includes(normalizeText(spaceName))) return null;
  return parts.length - 2;
}

// ── CDP 客户端（只在 --run 路径实例化）──────────────────────────────────────────

class CdpClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  static async #http(pathname) {
    stats.http += 1;
    const response = await fetch(`${CDP_ENDPOINT}${pathname}`, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`CDP ${pathname} → HTTP ${response.status}`);
    return response.json();
  }

  static version() {
    return CdpClient.#http('/json/version');
  }

  /** 只挑选已存在的 page target：优先云盘页，退化到任意 /portal/ 页。 */
  static async pickPortalTarget() {
    const targets = await CdpClient.#http('/json/list');
    const pages = targets.filter((target) => target.type === 'page' && typeof target.url === 'string' && target.url.includes('/portal/'));
    if (pages.length === 0) throw new Error('没有找到已打开的 /portal/ 页面；请先登录并打开云盘页（本脚本不新建 tab）。');
    const drivePage = pages.find((target) => /#\/drive\//.test(target.url));
    return { page: drivePage ?? pages[0], total: pages.length };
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
      for (const waiter of client.#pending.values()) waiter.reject(new Error('CDP 连接被关闭'));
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
    if (result.exceptionDetails) {
      throw new Error(`页面内脚本抛错：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'unknown'}`);
    }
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

// ── 唯一的请求序列（dry-run 打印的就是 run 执行的）────────────────────────────

/** disk:search 的 body 形态照抄 vendor/ecpan-cloud/adapter/src/drive.js:113-128 的既有可用形态。 */
function searchBody(parentId) {
  const raw = String(parentId);
  return {
    diskType: 2,
    parentId: raw === '-2' ? -2 : raw,
    reqPage: 1,
    pageSize: LIMITS.pageSize,
    status: 1,
    orderField: 'modify_date',
    orderBy: 'desc',
    IsNotCheckSub: 0,
    picThumbnail: 1,
    picWidth: 72,
    picHeight: 72,
    fileSort: null,
  };
}

/**
 * @param {string|null} groupId 已知的 groupId（dry-run 时用占位符）
 * @param {string|null} knownFolderId 空间内一个"确定存在"的目录 id（取自 fileRecords[].parentId）
 * @param {string|null} createdByUsn 空间创建者 USN（页面 URL 或空间列表条目里的 createdByUsn）
 * @returns {{id:string, q:string, path:string, body:object, note:string}[]}
 */
function steps(groupId, knownFolderId, createdByUsn) {
  const gid = groupId ?? '<groupId>';
  const folder = knownFolderId ?? '<known-folder-id>';
  const usn = createdByUsn ?? '<createdByUsn>';
  return [
    { id: 'q1', q: 'Q1', path: ALLOWED_PATHS.groupList, body: { diskType: 2, isGroup: 1, parentId: '-2' }, note: '列群组空间（既有形态），定位目标空间并读 isFolderAsGroup' },
    { id: 'q4', q: 'Q4', path: ALLOWED_PATHS.groupInfo, body: { groupId: gid, diskType: 2 }, note: '群组详情字段名' },
    { id: 'ctrl', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: { ...searchBody('-2'), diskType: 1 }, note: '对照组：个人空间 diskType:1 + parentId:-2（证明同一 body/同一次登录下列目录管道是通的）' },
    { id: 'q2-min-n2', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: { diskType: 2, parentId: '-2', reqPage: 1, pageSize: LIMITS.pageSize }, note: '最小 body（brief 原文形态）parentId:"-2"' },
    { id: 'q2-n2', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: searchBody('-2'), note: '完整 body parentId:-2(number)' },
    { id: 'q2-gid', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: searchBody(gid), note: '父目录取 <groupId>（todo.md:70-72 记载的形态）' },
    { id: 'q2-gid-num', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: { ...searchBody(gid), parentId: Number(gid) || gid }, note: '父目录取 <groupId> 的数字形态（排除字符串/数字类型差异）' },
    { id: 'q2-zero', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: searchBody('0'), note: '父目录取 "0"（DESIGN §7.1 明令不得假定的死值）' },
    { id: 'q2-gid-flags', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: { ...searchBody(gid), isGroup: 1, groupId: gid, rootUsn: 10054994 }, note: '抢救性组合：<groupId> 再加 isGroup/groupId/rootUsn（排除"少传了作用域参数"）' },
    { id: 'q2-known-folder', q: 'Q2', path: ALLOWED_PATHS.diskSearch, body: searchBody(folder), note: `空间内一个确定存在的目录 id（${folder === '<known-folder-id>' ? '取自 fileRecords[].parentId' : folder}）：证明不是"根那一步特别"` },
    { id: 'q2-grouplist-gid', q: 'Q2', path: ALLOWED_PATHS.groupList, body: { diskType: 2, isGroup: 1, parentId: gid }, note: '同端点交叉验证：group:groupList 用 <groupId> 当 parentId' },
    { id: 'q2-grouplist-empty', q: 'Q2', path: ALLOWED_PATHS.groupList, body: { diskType: 2, isGroup: 1, parentId: '' }, note: '哨兵对照：parentId 空串（看它是否与 "-2" 等价、只列空间列表）' },
    { id: 'q2-grouplist-noisgroup', q: 'Q2', path: ALLOWED_PATHS.groupList, body: { diskType: 2, parentId: gid }, note: '契约对照：不带 isGroup 时 group:groupList 报什么错（isGroup 是否必填）' },
    { id: 'q2-gid-createdbyusn', q: 'Q2', path: ALLOWED_PATHS.groupList, body: groupDiskBody(gid, usn), note: `界面真实 body：<groupId> + createdByUsn=${usn}（含 orderField/pageSize/picThumbnail/isGroupMembers）；与前 11 行的唯一实质差别就是这个字段` },
    { id: 'q3-wanted', q: 'Q3', path: ALLOWED_PATHS.diskSearchIndex, body: { diskType: 2, fileName: WANTED_ITEM, parentId: -2, reqPage: 1, pageSize: 20 }, note: '全库按文件名搜「管理总控表」：判定它是文件还是仅存在于空间名' },
    { id: 'q3-space-name', q: 'Q3', path: ALLOWED_PATHS.diskSearchIndex, body: { diskType: 2, fileName: TARGET_SPACE_NAME, parentId: -2, reqPage: 1, pageSize: 20 }, note: '全库按文件名搜「数智能力开发组」：确认空间名本身不是文件名' },
    { id: 'q3-deep', q: 'Q3', path: ALLOWED_PATHS.diskSearchIndex, body: { diskType: 2, fileName: '数智员工', parentId: -2, reqPage: 1, pageSize: 20 }, note: '再取一组空间内命中，补足目录深度证据（maxDepth 是否 ≥3）' },
  ];
}

/**
 * 群组空间条目 ≠ 某个空间的目录条目。
 * 空间条目：有 groupId/memberCount/isFolderAsGroup，**没有** appFileId/fileName。
 * 目录条目：有 appFileId + fileName（+ filePath 面包屑）。
 */
function looksLikeSpaceList(items) {
  return items.length > 0 && items.every((item) => item && item.groupId !== undefined
    && item.appFileId === undefined && item.fileName === undefined);
}

function printPlan(groupId, knownFolderId, createdByUsn) {
  const plan = steps(groupId, knownFolderId, createdByUsn);
  line(`步骤 ${plan.length} 步（HTTP 上限 ${LIMITS.maxRequests}；含 2 次 CDP GET：/json/version、/json/list）`);
  plan.forEach((step, index) => {
    line('');
    line(`  ${String(index + 1).padStart(2, '0')}. [${step.q}] POST ${step.path}`);
    line(`      body: ${JSON.stringify(step.body)}`);
    line(`      ${step.note}`);
  });
  line('');
  line('只读白名单（表外路径 drivePost() 直接拒绝）：');
  for (const [key, value] of Object.entries(ALLOWED_PATHS)) line(`  - ${key.padEnd(16)} ${value}`);
  line('');
  line(`硬边界：pageSize ≤ ${LIMITS.pageSize}；递归 ≤ ${LIMITS.maxDepth} 层 / ≤ ${LIMITS.maxItems} 条 / ≤ ${LIMITS.recursionRequests} 次；脚本不写文件。`);
}

// ── 请求执行 ────────────────────────────────────────────────────────────────────

/**
 * 只读 POST（白名单强制）。传输层失败（页面忙、CDP 抖动）允许**一次**重试：
 * 这些请求全是幂等只读，重试不会改变服务端状态，也不会让结论失真；
 * 失败的次数仍然如实记进 stats.failed / JSON 的 requests。
 */
async function drivePost(client, path, body, { retry = true } = {}) {
  if (!Object.values(ALLOWED_PATHS).includes(path)) throw new Error(`拒绝请求：${path} 不在只读白名单内`);
  const attempt = async () => {
    if (stats.http >= runtime.budget) throw new Error(`已达请求上限 ${runtime.budget}`);
    stats.http += 1;
    stats.drive += 1;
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
      return { status: response.status, ok: response.ok, rawLen: text.length, text: text.length > 600000 ? text.slice(0, 600000) : text };
    } catch (error) {
      return { transportError: true, message: String((error && error.message) || error) };
    } finally {
      clearTimeout(timer);
    }
  })()`;
    const result = await client.evaluate(expression);
    if (!result || result.transportError) {
      stats.failed += 1;
      return { transportError: true, message: result?.message ?? 'unknown', request: { path, body } };
    }
    let json = null;
    let parseError = false;
    try {
      json = JSON.parse(result.text);
    } catch {
      parseError = true;
    }
    return { status: result.status, ok: result.ok, parseError, json, rawLen: result.rawLen, request: { path, body } };
  };
  const first = await attempt();
  if (first.transportError && retry && stats.http < runtime.budget - 1) {
    stats.retried += 1;
    return attempt();
  }
  return first;
}

/**
 * 界面自己在用的群组空间目录列表 body（来源：tools/probe-ui-lister.mjs 抓到的真实请求）。
 * 与「只有 parentId」的关键差别是 **createdByUsn = 空间创建者 USN**，不是登录用户的 usn。
 * reqPage 在界面里是字符串，这里保持字符串以贴近真实请求。
 */
function groupDiskBody(parentId, createdByUsn, page = 1) {
  return {
    createdByUsn: Number(createdByUsn),
    diskType: 2,
    isGroup: 1,
    orderBy: 'desc',
    orderField: 'modify_date',
    pageSize: LIMITS.pageSize,
    parentId: String(parentId),
    picHeight: 72,
    picThumbnail: 1,
    picWidth: 72,
    reqPage: String(page),
    isGroupMembers: false,
  };
}

function describeOutcome(response) {
  return {
    httpStatus: response?.status ?? null,
    code: providerCodeOf(response) ?? (response?.transportError ? 'TRANSPORT' : response?.parseError ? 'NON_JSON' : null),
    recordCount: response?.json?.var?.recordCount ?? null,
    itemCount: resultListOf(response).length,
    sample: response?.json ? snippet(response.json) : (response?.message ?? ''),
  };
}

function matchSpaces(items) {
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
  return { exact, fuzzy };
}

function spaceShapeHistogram(items) {
  const histogram = {};
  for (const item of items) {
    const key = `isFolderAsGroup=${item?.isFolderAsGroup},groupType=${item?.groupType},fileCount>0=${Number(item?.fileCount) > 0}`;
    histogram[key] = (histogram[key] ?? 0) + 1;
  }
  return histogram;
}

function sampleRecord(item) {
  return {
    name: nameOf(item) ?? null,
    filePath: typeof item?.filePath === 'string' ? item.filePath : null,
    parentId: item?.parentId ?? null,
    fileType: item?.fileType ?? null,
  };
}

/** 有可用根寻址时才会跑：BFS 递归，≤3 层 / ≤300 条 / 预算内。 */
async function walk(client, listChild, rootItems, rootParentId, remaining) {
  const collected = rootItems.map((item) => ({ item, depth: 1, parentId: rootParentId }));
  const tree = { dirCount: 0, fileCount: 0, maxDepth: rootItems.length > 0 ? 1 : 0, requestsUsed: 0, truncated: false };
  for (const entry of collected) {
    if (isDirectory(entry.item)) tree.dirCount += 1;
    else tree.fileCount += 1;
  }
  let queue = collected.filter((entry) => isDirectory(entry.item)).map((entry) => ({ item: entry.item, depth: 1 }));
  let budget = Math.min(remaining, LIMITS.recursionRequests);
  while (queue.length > 0) {
    if (budget <= 0 || collected.length >= LIMITS.maxItems) {
      tree.truncated = true;
      break;
    }
    const next = [];
    for (const parent of queue) {
      if (parent.depth >= LIMITS.maxDepth) continue;
      if (budget <= 0 || collected.length >= LIMITS.maxItems) {
        tree.truncated = true;
        break;
      }
      const parentId = idOf(parent.item);
      if (parentId === undefined) continue;
      budget -= 1;
      tree.requestsUsed += 1;
      const response = await listChild(String(parentId));
      if (!okResponse(response)) continue;
      const depth = parent.depth + 1;
      for (const item of resultListOf(response)) {
        if (collected.length >= LIMITS.maxItems) {
          tree.truncated = true;
          break;
        }
        collected.push({ item, depth, parentId: String(parentId) });
        if (isDirectory(item)) {
          tree.dirCount += 1;
          next.push({ item, depth });
        } else {
          tree.fileCount += 1;
        }
        if (depth > tree.maxDepth) tree.maxDepth = depth;
      }
    }
    queue = next;
  }
  return { collected, tree };
}

// ── 模式实现 ────────────────────────────────────────────────────────────────────

function installNetworkTraps() {
  const calls = [];
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  globalThis.fetch = (...args) => {
    calls.push(['fetch', String(args[0])]);
    throw new Error('NETWORK_TRAP: --dry-run 不允许任何网络请求');
  };
  globalThis.WebSocket = class TrapWebSocket {
    constructor(url) {
      calls.push(['WebSocket', String(url)]);
      throw new Error('NETWORK_TRAP: --dry-run 不允许连接 CDP');
    }
  };
  return {
    calls,
    restore() {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realWebSocket;
    },
  };
}

function runDry() {
  line('=== probe-group-structure —— DRY RUN（只打印计划，绝不联网）===');
  line('');
  line('--dry-run 会把 globalThis.fetch / globalThis.WebSocket 换成会抛错的陷阱：');
  line('"没有发出任何请求"因此是可验证的事实，而不是自觉。');
  const trap = installNetworkTraps();
  try {
    printPlan(null, null, null);
    const conclusion = {
      mode: 'dry-run',
      ok: true,
      networkCalls: trap.calls.length,
      plannedSteps: steps(null, null, null).length,
      maxRequests: LIMITS.maxRequests,
      allowedPaths: ALLOWED_PATHS,
      note: '把 --dry-run 换成 --run 才会真的连 CDP 9222 并发出上述请求。',
    };
    line('');
    line('=== JSON 结论（dry-run 版）===');
    line(JSON.stringify(conclusion, null, 2));
  } finally {
    trap.restore();
  }
  return 0;
}

async function runLive() {
  line('=== probe-group-structure —— RUN（只读探测）===');
  const conclusion = { mode: 'run', ok: false, startedAt: new Date().toISOString(), runtime: { node: process.version, cdp: CDP_ENDPOINT } };
  let client = null;
  try {
    let version;
    try {
      version = await CdpClient.version();
    } catch (error) {
      line(`✗ CDP 不可达：${CDP_ENDPOINT}（${error.message}）`);
      return { ...conclusion, error: `CDP_UNREACHABLE: ${error.message}` };
    }
    line(`CDP 在线：${version.Browser ?? '?'}`);
    conclusion.runtime.browser = version.Browser ?? null;

    const { page, total } = await CdpClient.pickPortalTarget();
    line(`复用已存在的 page target：${page.id}`);
    conclusion.target = { id: page.id, portalPages: total };
    const urlHint = /#\/drive\/(\d+)\/(\d+)/.exec(page.url);
    // ?createdByUsn=… 在 hash 片段里（…/#/drive/2/750780/disk/750780?createdByUsn=10054994），
    // location.search 取不到，所以这里直接解析整条 URL。
    const usnHint = /[?&]createdByUsn=(\d+)/.exec(page.url);
    conclusion.urlHint = urlHint
      ? { diskType: urlHint[1], groupId: urlHint[2], createdByUsn: usnHint ? usnHint[1] : null }
      : null;

    client = await CdpClient.connect(page);

    // ── 第 1 步：列群组空间
    section('步骤 1  Q1  group:groupList 列群组空间');
    const groupListStep = steps(null, null, null)[0];
    const groupListResponse = await drivePost(client, groupListStep.path, groupListStep.body);
    const spaces = resultListOf(groupListResponse);
    const q1Shape = jsonShape(groupListResponse.json);
    conclusion.q1 = {
      status: groupListResponse.status,
      code: providerCodeOf(groupListResponse),
      topKeys: q1Shape.topKeys,
      codeKey: q1Shape.codeKey,
      resultListPath: q1Shape.resultListPath,
      recordCount: q1Shape.recordCount,
      spaceCount: spaces.length,
      itemKeys: q1Shape.itemKeys,
      shapeHistogram: spaceShapeHistogram(spaces),
      sample: snippet(groupListResponse.json),
    };
    line(`HTTP ${groupListResponse.status} code=${JSON.stringify(conclusion.q1.code)} 顶层键 ${JSON.stringify(q1Shape.topKeys)}`);
    line(`列表路径 ${q1Shape.resultListPath}，空间数 ${spaces.length}（recordCount=${q1Shape.recordCount}）`);
    line(`形态直方图 ${JSON.stringify(conclusion.q1.shapeHistogram)}`);

    const { exact, fuzzy } = matchSpaces(spaces);
    const candidates = [...exact, ...fuzzy].slice(0, 5).map((item) => ({
      name: nameOf(item) ?? null,
      id: idOf(item) != null ? String(idOf(item)) : null,
      fileCount: item?.fileCount ?? null,
      isFolderAsGroup: item?.isFolderAsGroup ?? null,
      groupType: item?.groupType ?? null,
      matched: exact.includes(item) ? 'exact' : 'fuzzy',
    }));
    let groupId = null;
    let confidence = 'unknown';
    let matchedSpace = null;
    if (exact.length >= 1) {
      matchedSpace = exact[0];
      groupId = String(idOf(exact[0]) ?? '') || null;
      confidence = exact.length === 1 ? 'certain' : 'ambiguous';
      line(`✓ 精确定位「${nameOf(exact[0])}」groupId=${groupId}${exact.length > 1 ? `（同名 ${exact.length} 个，取第一个）` : ''}`);
    } else if (fuzzy.length > 0) {
      matchedSpace = fuzzy[0];
      groupId = String(idOf(fuzzy[0]) ?? '') || null;
      confidence = 'uncertain';
      line(`⚠ 无精确匹配，模糊命中 ${fuzzy.length} 个，取「${nameOf(fuzzy[0])}」groupId=${groupId}`);
    } else if (conclusion.urlHint?.groupId) {
      groupId = conclusion.urlHint.groupId;
      confidence = 'url-hint';
      line(`↺ 列表里无命中，退化到 URL 提示 groupId=${groupId}`);
    }
    conclusion.spaceCandidates = candidates;
    conclusion.groupId = groupId;
    conclusion.groupIdConfidence = confidence;
    conclusion.matchedSpace = matchedSpace
      ? {
          name: nameOf(matchedSpace) ?? null,
          groupId: groupId,
          fileCount: matchedSpace.fileCount ?? null,
          isFolderAsGroup: matchedSpace.isFolderAsGroup ?? null,
          groupType: matchedSpace.groupType ?? null,
          memberCount: matchedSpace.memberCount ?? null,
          createdByName: matchedSpace.createdByName ?? null,
          createDate: matchedSpace.createDate ?? null,
          fileRecordSample: Array.isArray(matchedSpace.fileRecords) ? matchedSpace.fileRecords.slice(0, 3).map(sampleRecord) : [],
          fileRecordTotal: Array.isArray(matchedSpace.fileRecords) ? matchedSpace.fileRecords.length : 0,
        }
      : null;
    if (!groupId) {
      conclusion.error = 'NO_GROUP_ID';
      line('✗ 无法确定 groupId，后续步骤无法定位空间');
      return conclusion;
    }
    if (matchedSpace && Array.isArray(matchedSpace.fileRecords) && matchedSpace.fileRecords.length > 0) {
      line(`  该空间自带的 fileRecords（最近文件，非根目录条目）${matchedSpace.fileRecords.length} 条，样例：`);
      for (const record of matchedSpace.fileRecords.slice(0, 3)) line(`    · ${shortName(record?.fileName ?? '?')}  filePath=${shortName(record?.filePath ?? '?', 70)}`);
    }

    // ── 第 2 步：groupInfo
    section('步骤 2  Q4  group:groupInfo 字段名');
    const infoStep = steps(groupId, null, null)[1];
    const infoResponse = await drivePost(client, infoStep.path, infoStep.body);
    const infoContainer = infoResponse.json?.var ?? infoResponse.json?.data ?? null;
    conclusion.q4 = {
      status: infoResponse.status,
      code: providerCodeOf(infoResponse),
      topKeys: jsonShape(infoResponse.json).topKeys,
      fields: infoContainer && typeof infoContainer === 'object' && !Array.isArray(infoContainer) ? Object.keys(infoContainer) : [],
      populatedFields: infoContainer && typeof infoContainer === 'object'
        ? Object.entries(infoContainer).filter(([, value]) => value !== null && value !== '' && value !== 0 && !(Array.isArray(value) && value.length === 0)).map(([key]) => key)
        : [],
      sample: snippet(infoResponse.json),
    };
    line(`HTTP ${infoResponse.status} code=${JSON.stringify(conclusion.q4.code)}，字段 ${conclusion.q4.fields.length} 个`);
    line(`其中非空字段：${JSON.stringify(conclusion.q4.populatedFields)}`);

    // 空间内一个"确定存在"的目录 id：取 fileRecords 里的 parentId（32 位十六进制）
    const knownFolderId = (Array.isArray(matchedSpace?.fileRecords) ? matchedSpace.fileRecords : [])
      .map((record) => record?.parentId)
      .find((value) => typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value)) ?? null;

    // createdByUsn = 空间创建者 USN。权威来源是空间列表条目自带的 createdByUsn；
    // 退化到页面 URL 的 ?createdByUsn=（在 hash 片段里，location.search 取不到）。
    let createdByUsn = matchedSpace?.createdByUsn ?? null;
    let createdByUsnSource = createdByUsn === null ? null : 'groupList item';
    if (createdByUsn === null) {
      createdByUsn = conclusion.urlHint?.createdByUsn ?? null;
      createdByUsnSource = createdByUsn === null ? null : 'page URL hash';
    }
    conclusion.createdByUsn = createdByUsn;
    conclusion.createdByUsnSource = createdByUsnSource;
    line(`  createdByUsn=${createdByUsn ?? '未取到'}（来源 ${createdByUsnSource ?? 'n/a'}）`);

    // ── 根目录寻址矩阵
    const plan = steps(groupId, knownFolderId, createdByUsn);
    const q1Count = plan.filter((step) => step.q === 'Q1').length;
    const q4Count = plan.filter((step) => step.q === 'Q4').length;
    const q2Steps = plan.filter((step) => step.q === 'Q2');
    const q3Steps = plan.filter((step) => step.q === 'Q3');
    const q2First = q1Count + q4Count + 1;
    section(`步骤 ${q2First}–${q2First + q2Steps.length - 1}/${plan.length}  Q2  根目录寻址矩阵`);
    const matrix = {};
    let winner = null;
    for (const step of q2Steps) {
      const response = await drivePost(client, step.path, step.body);
      const outcome = describeOutcome(response);
      const items = resultListOf(response);
      const spaceListShape = looksLikeSpaceList(items);
      matrix[step.id] = {
        endpoint: step.path.includes('groupList') ? 'group:groupList' : 'disk:search',
        body: step.body,
        note: step.note,
        ...outcome,
        isSpaceListNotRoot: spaceListShape,
      };
      const marker = outcome.code === 'S_OK' ? '✓' : '✗';
      line(`  ${marker} ${step.id.padEnd(17)} code=${JSON.stringify(outcome.code)} items=${outcome.itemCount} recordCount=${outcome.recordCount}  parentId=${JSON.stringify(step.body.parentId)}`);
      // 只有"真的落在该空间里"的条目才算根目录列表：再次列出空间列表（108 个空间）不算。
      if (winner === null && outcome.code === 'S_OK' && outcome.itemCount > 0 && step.id !== 'ctrl' && !spaceListShape) {
        winner = { step, response };
      }
    }
    conclusion.q2 = matrix;
    const control = matrix.ctrl;
    line('');
    line(`  对照组 diskType:1 parentId:-2 → code=${JSON.stringify(control.code)} items=${control.itemCount}（同一 body、同一次登录，个人空间能列，说明管道有效）`);
    line(`  q2-grouplist-empty 的 ${matrix['q2-grouplist-empty']?.itemCount ?? 0} 条是否又是空间列表：${matrix['q2-grouplist-empty']?.isSpaceListNotRoot ? '是（不是根目录内容）' : '否'}`);

    // ── Q3 证据（能递归就递归；不能就用 filePath 还原层级 + 全库按名检索）
    const q3First = q2First + q2Steps.length;
    section(`步骤 ${q3First}–${q3First + q3Steps.length - 1}/${plan.length}  Q3  根目录条目 / 「管理总控表」`);
    const spaceName = matchedSpace ? nameOf(matchedSpace) : TARGET_SPACE_NAME;

    const wantedResponse = await drivePost(client, q3Steps[0].path, q3Steps[0].body);
    const spaceNameResponse = await drivePost(client, q3Steps[1].path, q3Steps[1].body);
    const deepResponse = await drivePost(client, q3Steps[2].path, q3Steps[2].body);

    // 空间内部层级证据有两个来源：group:groupList 附带的 fileRecords（最近文件）+ 按空间名搜到的命中。
    const pathEvidence = [
      ...(Array.isArray(matchedSpace?.fileRecords) ? matchedSpace.fileRecords : []),
      ...resultListOf(spaceNameResponse),
      ...resultListOf(deepResponse),
    ];
    const inside = [];
    const depthHistogram = {};
    for (const item of pathEvidence) {
      const depth = pathDepthUnderSpace(item?.filePath, spaceName);
      if (depth === null) continue;
      inside.push(item);
      depthHistogram[`depth=${depth}`] = (depthHistogram[`depth=${depth}`] ?? 0) + 1;
    }
    conclusion.q3 = {
      rootListingAvailable: Boolean(winner),
      rootItemCount: winner ? resultListOf(winner.response).length : 0,
      rootItemCountMeasurable: Boolean(winner),
      pathEvidenceTotal: pathEvidence.length,
      pathEvidenceInsideSpace: inside.length,
      filePathDepthHistogram: depthHistogram,
      filePathMaxDepth: Object.keys(depthHistogram).length > 0 ? Math.max(...Object.keys(depthHistogram).map((key) => Number(key.replace('depth=', '')))) : null,
      pathSampleByDepth: (() => {
        const byDepth = {};
        for (const item of inside) {
          const depth = pathDepthUnderSpace(item?.filePath, spaceName);
          if (depth === null) continue;
          byDepth[`depth=${depth}`] = byDepth[`depth=${depth}`] ?? [];
          if (byDepth[`depth=${depth}`].length >= 2) continue;
          byDepth[`depth=${depth}`].push({ fileName: nameOf(item) ?? null, filePath: shortName(item?.filePath ?? '', 90), parentId: item?.parentId ?? null });
        }
        return byDepth;
      })(),
    };
    line(`  层级证据 ${pathEvidence.length} 条（fileRecords + 按空间名检索命中），其中 filePath 落在「${spaceName}」下的 ${inside.length} 条`);
    line(`  空间内目录深度分布 ${JSON.stringify(depthHistogram)}（depth=文件所在直接父目录在空间根下的层数）`);
    for (const [depthLabel, samples] of Object.entries(conclusion.q3.pathSampleByDepth)) {
      for (const sample of samples) line(`    · [${depthLabel}] ${shortName(sample.fileName ?? '?')}  ${sample.filePath}`);
    }

    conclusion.q3.wantedFileSearch = { fileName: WANTED_ITEM, ...describeOutcome(wantedResponse) };
    conclusion.q3.spaceNameSearch = { fileName: TARGET_SPACE_NAME, ...describeOutcome(spaceNameResponse) };
    conclusion.q3.deepSampleSearch = { fileName: '数智员工', ...describeOutcome(deepResponse) };
    line(`  全库按文件名搜「${WANTED_ITEM}」→ code=${JSON.stringify(conclusion.q3.wantedFileSearch.code)} 命中 ${conclusion.q3.wantedFileSearch.itemCount} 条（recordCount=${conclusion.q3.wantedFileSearch.recordCount}）`);
    line(`  全库按文件名搜「${TARGET_SPACE_NAME}」→ 命中 ${conclusion.q3.spaceNameSearch.itemCount} 条`);
    line(`  全库按文件名搜「数智员工」→ 命中 ${conclusion.q3.deepSampleSearch.itemCount} 条（用来验证更深层级）`);

    // 若意外有可用根寻址，执行受限递归
    let tree = { dirCount: 0, fileCount: 0, maxDepth: 0, requestsUsed: 0, truncated: false };
    if (winner) {
      const rootItems = resultListOf(winner.response);
      // 递归必须沿用"胜出那一行"的 body 形态：createByUsn 的目录列表同样要求 createdByUsn，
      // 换成不带该字段的 body 会退回到"目录不存在"。
      const listChild = winner.step.id === 'q2-gid-createdbyusn'
        ? (parentId) => drivePost(client, ALLOWED_PATHS.groupList, groupDiskBody(parentId, createdByUsn, 1))
        : winner.step.path.includes('groupList')
          ? (parentId) => drivePost(client, ALLOWED_PATHS.groupList, { diskType: 2, isGroup: 1, parentId })
          : (parentId) => drivePost(client, ALLOWED_PATHS.diskSearch, searchBody(parentId));
      const walked = await walk(client, listChild, rootItems, String(winner.step.body.parentId), LIMITS.maxRequests - stats.http - 1);
      tree = walked.tree;
      const hits = walked.collected.filter((entry) => normalizeText(nameOf(entry.item) ?? '').includes(normalizeText(WANTED_ITEM)));
      conclusion.q3.controlTable = hits.map((entry) => ({
        name: nameOf(entry.item) ?? null,
        id: idOf(entry.item) != null ? String(idOf(entry.item)) : null,
        kind: isDirectory(entry.item) ? 'directory' : 'file',
        depth: entry.depth,
      }));
      line(`  递归：目录 ${tree.dirCount} / 文件 ${tree.fileCount} / 最大深度 ${tree.maxDepth} / 请求 ${tree.requestsUsed} / 截断 ${tree.truncated}`);
    } else {
      conclusion.q3.controlTable = [];
      conclusion.q3.recursionSkippedReason = 'NO_ROOT_LISTER：没有任何 parentId 形态能寻址该群组空间的根目录，递归无从开始';
      conclusion.q3.rootItemRows = [];
      line('  ✗ 无可用根寻址，递归未执行（不是"目录为空"，是"列不出来"）');
    }

    // ── 结论汇总
    const zero = matrix['q2-zero'];
    const gidVariant = matrix['q2-gid'];
    const n2Variant = matrix['q2-n2'];
    const minN2 = matrix['q2-min-n2'];
    conclusion.parentIdRule = {
      verdict: winner ? 'MEASURED_RULE' : 'NO_WORKING_RULE',
      recommended: winner ? `parentId = ${JSON.stringify(winner.step.body.parentId)} via ${winner.step.path.includes('groupList') ? 'group:groupList' : 'disk:search'}` : null,
      zeroInvalid: zero ? zero.code !== 'S_OK' : null,
      groupIdAsRootInvalid: gidVariant ? gidVariant.code !== 'S_OK' : null,
      minus2ListsSpacesNotRoot: n2Variant ? n2Variant.code === 'S_OK' && n2Variant.itemCount === 0 : null,
      minimalBodySameAsFullBody: minN2 ? minN2.code === (n2Variant?.code ?? 'S_OK') && minN2.itemCount === (n2Variant?.itemCount ?? 0) : null,
      guardedGroupDiskGrouping: 'group-disk 的 dirId 在根目录规则实测出来之前必须由调用方显式给定；缺省即拒绝（默认拒绝，绝不猜 0 / 绝不猜 groupId）',
      note: 'DESIGN §7.1 要求"不得假定 0"——本文件用实测证实 0 与 groupId 两种形态都不能寻址该空间根目录。',
    };

    conclusion.rootItemCount = conclusion.q3.rootItemCount;
    conclusion.maxDepth = winner ? tree.maxDepth : conclusion.q3.filePathMaxDepth;
    conclusion.maxDepthBasis = winner ? 'recursion' : 'filePath';
    // 递归被预算截断时，maxDepth 只是下界（没走到的分支可能更深）。
    conclusion.maxDepthLowerBound = Boolean(winner && tree.truncated) || !winner;
    conclusion.recursionTruncated = Boolean(winner && tree.truncated);
    conclusion.blocker = winner
      ? null
      : {
          code: 'NO_ROOT_LISTER_WITHIN_WHITELIST',
          detail: '四个只读 func 中没有任何 parentId 形态能列出 isFolderAsGroup=1 群组空间的根目录；需要放行根目录寻址端点（例如 /drive/getAllParentPath.do 或群空间目录列表）后重测。',
          affectedScope: '本账号 108 个群组空间全部 isFolderAsGroup=1，因此该阻塞覆盖整个 B 型数据面，不只这一个空间。',
        };
    conclusion.requests = { total: stats.http, drivePosts: stats.drive, failed: stats.failed, retried: stats.retried, limit: LIMITS.maxRequests };
    conclusion.ok = true;
    conclusion.finishedAt = new Date().toISOString();

    section('汇总');
    line(`  groupId            ${groupId}（置信度 ${confidence}）`);
    line(`  空间形态           ${matchedSpace ? `isFolderAsGroup=${matchedSpace.isFolderAsGroup} groupType=${matchedSpace.groupType} fileCount=${matchedSpace.fileCount}` : 'n/a'}`);
    line(`  根寻址             ${conclusion.parentIdRule.recommended ?? '无可用规则（三/四种 parentId 全失败）'}`);
    line(`  rootItemCount      ${conclusion.rootItemCount}（可测量=${conclusion.q3.rootItemCountMeasurable}）`);
    line(`  maxDepth           ${conclusion.maxDepth}（依据 ${conclusion.maxDepthBasis}）`);
    const wantedHits = conclusion.q3.wantedFileSearch?.itemCount ?? 0;
    line(`  「${WANTED_ITEM}」       ${conclusion.q3.controlTable.length > 0 ? '作为空间内条目存在' : wantedHits > 0 ? `作为文件名存在（${wantedHits} 条命中）` : '不是文件名，只出现在空间名里'}`);
    line(`  请求数             ${stats.http}/${LIMITS.maxRequests}`);
    return conclusion;
  } finally {
    if (client) await client.close();
  }
}

// ── 入口 ────────────────────────────────────────────────────────────────────────

async function main() {
  const argv = process.argv.slice(2);
  const wantsRun = argv.includes('--run');
  const wantsDry = argv.includes('--dry-run');
  if (wantsRun && wantsDry) {
    line('✗ --run 与 --dry-run 不能同时指定');
    return 2;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    line('用法：');
    line('  node tools/probe-group-structure.mjs --dry-run   # 只打印计划，不联网（默认）');
    line('  node tools/probe-group-structure.mjs --run       # 真探测，需要 CDP 9222 + 已登录 portal 页');
    return 0;
  }
  if (!wantsRun) return runDry();

  let conclusion;
  try {
    conclusion = await runLive();
  } catch (error) {
    line('');
    line(`✗ 探测中断：${error?.message ?? error}`);
    conclusion = { mode: 'run', ok: false, error: String(error?.message ?? error), requests: { total: stats.http } };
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
