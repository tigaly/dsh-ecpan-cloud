#!/usr/bin/env node
/**
 * 只读探测：云盘「群组空间」`750780` 的签名下载地址**主机名**。
 *
 * 为什么需要它：`citationDownloadHosts` 是精确主机名白名单，缺它时 `kb_read` 与抓取会在
 * 发请求前被 `INVALID_ARGUMENT` 拒（见 docs/knowledge-base/DEPLOY-STATUS.md §5），而错误里
 * 不带域名。这里把真实链路走一遍，只把 `new URL(url).hostname` 打出来。
 *
 * ## 走的是哪条下载链路（不是猜的）
 * `group-disk`（diskType=2 群组空间）在生产里**没有自己的下载操作**：
 * `src/cloud/service.mjs` 的 `#materialize`（domain === 'group-disk'）明确转给 `drive.read`，
 * 即 `vendor/ecpan-cloud/adapter/src/drive.js` 的 `downloadFile` → `#readFileInfo`
 * → `POST /drive/controller/file/getfileinfo.do`，签名地址就是该响应的 `var.downloadUrl`。
 * `vendor/ecpan-cloud/adapter/src/group.js` 的 `/webaace/GroupSpace/getDownUrl` 是 **IM 群空间**
 * 那条数据面（`#post` 里带 `groupToken`），与 `group-disk` 不是同一条链路，不能拿来冒充。
 *
 * 因此请求形状逐字段照抄：
 *   - 空间列表 / 目录列表：`src/cloud/group-disk-lister.mjs` 的 `groupDiskSpaceListBody`、
 *     `groupDiskListBody`（含 `createdByUsn` 这个必需项）；
 *   - 文件信息：`vendor/ecpan-cloud/adapter/src/drive.js` 的 `toDriveFileReference`
 *     （`appFileId / rootUsn / parentId / fileType / diskType`，其中 rootUsn = 空间创建者 USN）。
 *
 * ## 硬约束（写在代码里）
 * - 只读：只连 CDP 9222 的 `/json/list`，在已登录的 portal 页里发两条 `group:groupList`
 *   和一条 `getfileinfo.do`；**绝不请求签名 URL 本身**（只 `new URL()` 取 hostname）。
 * - stdout 只有一行：主机名。失败时 stderr 一行具名原因，退出码非 0。
 * - 不打印 URL / query / token / 签名 / 文件 id / 文件名；不写任何文件；不加依赖。
 *
 * 退出码：0 = 打印了主机名；1 = 具名失败。
 */

import process from 'node:process';

const CDP_ENDPOINT = 'http://127.0.0.1:9222';
const PORTAL_PREFIX = 'https://www.ecpan.cn/portal';
const PORTAL_ORIGIN = 'https://www.ecpan.cn';
const SPACE_ID = '750780';
const SPACE_LIST_PATH = '/drive/service/group/group?func=group:groupList';
const FILE_INFO_PATH = '/drive/controller/file/getfileinfo.do';
const TIMEOUT = Object.freeze({ http: 8_000, handshake: 10_000, evaluate: 30_000 });
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

class ProbeFailure extends Error {
  constructor(code, detail) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'ProbeFailure';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new ProbeFailure(code, detail);
}

function cleanId(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (Number.isSafeInteger(value)) return String(value);
  return null;
}

/** 空间创建者 USN：只接受正整数（十进制字符串或 number），绝不用登录用户 USN 兜底。 */
function positiveUsn(value) {
  const raw = typeof value === 'string' ? value.trim() : value;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && /^[0-9]{1,16}$/u.test(raw)) {
    const numeric = Number(raw);
    if (Number.isSafeInteger(numeric) && numeric > 0) return numeric;
  }
  return null;
}

/** 与 `group-disk-lister.mjs` 的 `groupDiskEntry` 同一规则：`fileType === 1` 才是目录。 */
function isDirectory(item) {
  const raw = item?.fileType ?? item?.fileTypeId;
  if (raw === undefined || raw === null || raw === '') return false;
  return Number(raw) === 1;
}

/** `groupDiskSpaceListBody` 的逐字段形态（`parentId: ''` 即空间列表域）。 */
function spaceListBody() {
  return {
    diskType: 2,
    isGroup: 1,
    orderBy: 'desc',
    orderField: 'modify_date',
    pageSize: 50,
    parentId: '',
    picHeight: 72,
    picThumbnail: 1,
    picWidth: 72,
    reqPage: '1',
    isGroupMembers: false,
  };
}

/** `groupDiskListBody` 的逐字段形态；`parentId` 是空间根时等于 groupId。 */
function directoryListBody(parentId, createdByUsn) {
  return {
    createdByUsn,
    diskType: 2,
    isGroup: 1,
    orderBy: 'desc',
    orderField: 'modify_date',
    pageSize: 50,
    parentId,
    picHeight: 72,
    picThumbnail: 1,
    picWidth: 72,
    reqPage: '1',
    isGroupMembers: false,
  };
}

/** `toDriveFileReference` 的必填键：appFileId / rootUsn / parentId / fileType / diskType。 */
function fileInfoBody({ appFileId, rootUsn, parentId }) {
  return { appFileId, rootUsn, parentId, fileType: 2, diskType: 2 };
}

// ── CDP 客户端 ────────────────────────────────────────────────────────────────

class CdpClient {
  #socket;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  static async http(pathname) {
    let response;
    try {
      response = await fetch(`${CDP_ENDPOINT}${pathname}`, { signal: AbortSignal.timeout(TIMEOUT.http) });
    } catch (error) {
      fail('CDP_UNREACHABLE', `${CDP_ENDPOINT}${pathname} -> ${String(error?.message ?? error)}`);
    }
    if (!response.ok) fail('CDP_HTTP_ERROR', `${pathname} -> HTTP ${response.status}`);
    try {
      return await response.json();
    } catch {
      fail('CDP_BAD_RESPONSE', `${pathname} did not return JSON`);
    }
  }

  /** 只复用已存在的 portal 页；优先 `#/drive/1`，绝不新建 target。 */
  static async pickPortalPage() {
    const targets = await CdpClient.http('/json/list');
    if (!Array.isArray(targets)) fail('CDP_BAD_RESPONSE', '/json/list is not an array');
    const pages = targets.filter((target) => target && target.type === 'page'
      && typeof target.url === 'string' && target.url.startsWith(PORTAL_PREFIX));
    if (pages.length === 0) fail('PORTAL_TARGET_NOT_FOUND', `no page target starts with ${PORTAL_PREFIX}`);
    const preferred = pages.find((target) => target.url.includes('#/drive/1'));
    return preferred ?? pages[0];
  }

  static async connect(page) {
    if (typeof globalThis.WebSocket !== 'function') fail('WEBSOCKET_UNAVAILABLE', 'this Node runtime has no global WebSocket');
    const client = new CdpClient();
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    client.#socket = socket;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new ProbeFailure('CDP_HANDSHAKE_TIMEOUT', 'WebSocket handshake timed out')), TIMEOUT.handshake);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new ProbeFailure('CDP_HANDSHAKE_FAILED', 'WebSocket handshake failed'));
      }, { once: true });
    }).catch((error) => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      throw error instanceof ProbeFailure ? error : new ProbeFailure('CDP_HANDSHAKE_FAILED', String(error?.message ?? error));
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
      if (message.error) waiter.reject(new ProbeFailure('CDP_REQUEST_FAILED', String(message.error.message ?? 'error')));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      client.#closed = true;
      for (const waiter of client.#pending.values()) waiter.reject(new ProbeFailure('CDP_CLOSED', 'the CDP connection closed'));
      client.#pending.clear();
    });
    await client.send('Runtime.enable', {});
    return client;
  }

  send(method, params = {}, timeoutMs = TIMEOUT.evaluate) {
    if (this.#closed) return Promise.reject(new ProbeFailure('CDP_CLOSED', 'the CDP connection is closed'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new ProbeFailure('CDP_TIMEOUT', `${method} timed out after ${timeoutMs} ms`));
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
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: false,
    });
    if (result?.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'unknown';
      fail('PAGE_EVALUATION_FAILED', String(detail).split('\n')[0].slice(0, 300));
    }
    return result?.result?.value;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#socket.close();
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// ── 页面内同源请求（带登录态与 cookie）────────────────────────────────────────

/**
 * 在页面里发同源 POST。返回值只包含 status/ok/text，不包含任何请求头或 cookie。
 * 页面 origin 不是 `https://www.ecpan.cn` 时直接回报，免得在错误的页面上"成功"。
 */
function sameOriginPostExpression(path, body) {
  return `(async () => {
    if (location.origin !== ${JSON.stringify(PORTAL_ORIGIN)}) return { originMismatch: location.origin };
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
      return {
        status: response.status,
        ok: response.ok,
        text: text.length > ${MAX_RESPONSE_CHARS} ? text.slice(0, ${MAX_RESPONSE_CHARS}) : text
      };
    } catch (error) {
      return { transportError: String((error && error.message) || error) };
    } finally {
      clearTimeout(timer);
    }
  })()`;
}

async function portalPost(client, path, body) {
  const result = await client.evaluate(sameOriginPostExpression(path, body));
  if (result === null || typeof result !== 'object') fail('PAGE_EVALUATION_FAILED', 'the page returned no object');
  if (result.originMismatch !== undefined) {
    fail('TARGET_ORIGIN_MISMATCH', `page origin is ${String(result.originMismatch).slice(0, 120)}, expected ${PORTAL_ORIGIN}`);
  }
  if (result.transportError !== undefined) fail('TRANSPORT_ERROR', String(result.transportError).split('\n')[0].slice(0, 300));
  if (result.status !== 200 || result.ok !== true) {
    fail('UPSTREAM_HTTP_ERROR', `POST ${path} -> HTTP ${result.status}`);
  }
  let json;
  try {
    json = JSON.parse(result.text);
  } catch {
    fail('NON_JSON_RESPONSE', `POST ${path} did not return JSON`);
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    fail('RESPONSE_SHAPE_MISMATCH', `POST ${path} returned a non-object response`);
  }
  return json;
}

/** 上游 `code !== 'S_OK'` 是失败，不是空结果；只带出 code，不带出响应体。 */
function requireUpstreamOk(json, label) {
  if (json.code !== 'S_OK') {
    const code = typeof json.code === 'string' && json.code.trim() !== ''
      ? json.code.trim().slice(0, 64)
      : 'missing-code';
    fail('UPSTREAM_REJECTED', `${label} rejected with code ${code}`);
  }
}

function resultListOf(json, label) {
  const list = json?.var?.resultList;
  if (!Array.isArray(list)) fail('RESPONSE_SHAPE_MISMATCH', `${label} has no var.resultList array`);
  return list;
}

// ── 主流程 ────────────────────────────────────────────────────────────────────

async function probe() {
  let client = null;
  try {
    const page = await CdpClient.pickPortalPage();
    client = await CdpClient.connect(page);

    // 1) 空间列表：定位 750780，取**空间创建者** USN（缺了它目录列表会报"目录不存在"）。
    const spaceList = await portalPost(client, SPACE_LIST_PATH, spaceListBody());
    requireUpstreamOk(spaceList, 'group:groupList (space list)');
    const spaces = resultListOf(spaceList, 'space list');
    const space = spaces.find((entry) => entry && cleanId(entry.groupId) === SPACE_ID) ?? null;
    if (space === null) fail('SPACE_NOT_FOUND', `the space list has no groupId ${SPACE_ID}`);
    const createdByUsn = positiveUsn(space.createdByUsn);
    if (createdByUsn === null) {
      fail('CREATOR_USN_MISSING', `space ${SPACE_ID} carries no positive createdByUsn`);
    }

    // 2) 空间根目录：取第一个文件条目（跳过目录）。
    const listing = await portalPost(client, SPACE_LIST_PATH, directoryListBody(SPACE_ID, createdByUsn));
    requireUpstreamOk(listing, 'group:groupList (space root)');
    const items = resultListOf(listing, 'space root listing');
    const file = items.find((item) => item !== null && typeof item === 'object'
      && !isDirectory(item) && cleanId(item.appFileId ?? item.fileId) !== null) ?? null;
    if (file === null) fail('NO_FILE_ENTRY', 'the space root lists no file entry with an appFileId');
    const appFileId = cleanId(file.appFileId ?? file.fileId);
    const parentId = cleanId(file.parentId) ?? SPACE_ID;

    // 3) 文件信息：生产链路（drive.read → getfileinfo.do）在这里返回签名地址。
    const info = await portalPost(client, FILE_INFO_PATH, fileInfoBody({ appFileId, rootUsn: String(createdByUsn), parentId }));
    requireUpstreamOk(info, 'getfileinfo.do');
    const value = info.var;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      fail('RESPONSE_SHAPE_MISMATCH', 'getfileinfo.do has no var object');
    }
    const downloadUrl = value.downloadUrl;
    if (typeof downloadUrl !== 'string' || downloadUrl.trim() === '') {
      fail('DOWNLOAD_URL_MISSING', 'getfileinfo.do returned no downloadUrl');
    }
    let parsed;
    try {
      parsed = new URL(downloadUrl);
    } catch {
      fail('DOWNLOAD_URL_INVALID', 'downloadUrl is not an absolute URL');
    }
    // 与 vendor 的 consumeSignedDownload 同一条规则：非 HTTPS 不能作为候选。
    if (parsed.protocol !== 'https:') {
      fail('UNSAFE_DOWNLOAD_URL', `signed URL protocol is ${parsed.protocol.replace(':', '')}, not https`);
    }
    if (parsed.hostname === '') fail('DOWNLOAD_URL_INVALID', 'signed URL has no hostname');
    return parsed.hostname;
  } finally {
    if (client !== null) await client.close();
  }
}

async function main() {
  /**
   * `--list-spaces`：把「云盘群组空间」的 `groupId → 空间名` 打出来。
   *
   * 存在的理由：面板的授权与 Grant 都只接受**数字空间 id**，而这里没有"按名字搜空间"的
   * API（IM 群那条线能按名字搜，是因为走 IM 通道；云盘群组空间是另一套命名空间）。于是
   * "用哪个数字"只能靠列一次空间列表来确定。只列 id 与名字，不打印任何文件、URL 或 token。
   */
  if (process.argv.includes('--list-spaces')) {
    let client = null;
    try {
      const page = await CdpClient.pickPortalPage();
      client = await CdpClient.connect(page);
      const spaceList = await portalPost(client, SPACE_LIST_PATH, spaceListBody());
      requireUpstreamOk(spaceList, 'group:groupList (space list)');
      const spaces = resultListOf(spaceList, 'space list');
      for (const entry of spaces) {
        if (entry === null || typeof entry !== 'object') continue;
        const id = cleanId(entry.groupId);
        if (id === null) continue;
        const name = typeof entry.groupName === 'string' ? entry.groupName.trim().slice(0, 120) : '';
        process.stdout.write(`${id}\t${name}\n`);
      }
      return 0;
    } catch (error) {
      const code = error instanceof ProbeFailure ? error.code : 'UNEXPECTED_ERROR';
      const detail = error instanceof ProbeFailure ? error.message.slice(code.length + 2) : String(error?.message ?? error);
      process.stderr.write(`PROBE_FAILED ${code}: ${detail}\n`);
      return 1;
    } finally {
      if (client !== null) await client.close();
    }
  }
  try {
    const hostname = await probe();
    process.stdout.write(`${hostname}\n`);
    return 0;
  } catch (error) {
    const code = error instanceof ProbeFailure ? error.code : 'UNEXPECTED_ERROR';
    const detail = error instanceof ProbeFailure ? error.message.slice(code.length + 2) : String(error?.message ?? error);
    process.stderr.write(`PROBE_FAILED ${code}: ${detail}\n`);
    return 1;
  }
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`PROBE_FAILED UNEXPECTED_ERROR: ${String(error?.message ?? error)}\n`);
  process.exitCode = 1;
});
