#!/usr/bin/env node
/**
 * P0-2b：抓云盘页面「自己」发出的列目录请求。
 *
 * 背景：p0-group-structure.md 的 11 行矩阵证明，已知的 group:groupList /
 * disk:search 在 diskType:2 下拿不到群组空间目录内容（一律 errors.findParentFolderNotExisted），
 * 而同样形状的 diskType:1 能正常列 50 条。也就是说：**枚举能力存在，只是我们还没找到那个端点**。
 * 与其继续盲猜参数（已被明令禁止），不如直接看界面在列目录时打了什么请求。
 *
 * 只读性：本脚本只做两件事——(1) 打开 CDP Network 监听；(2) 让指定页面重新加载/重走一次路由。
 * 不发送任何云端写请求，不读 Cookie/token，不落盘云端数据。
 *
 * 用法：
 *   node tools/probe-ui-lister.mjs --dry-run     # 只打印计划，不连 CDP
 *   node tools/probe-ui-lister.mjs --run         # 真抓包（会触发一次页面重载，约 15 秒）
 */
import { argv, exit } from 'node:process';

const CDP = 'http://127.0.0.1:9222';
const TARGET_HINT = 'drive/2/';
const LISTEN_MS = 12_000;
const RELOAD_AFTER_MS = 1_500;
const HASH_RETRY_AFTER_MS = 8_000;

if (argv.includes('--dry-run')) {
  console.log(JSON.stringify({
    mode: 'dry-run',
    networkRequests: 0,
    cdp: CDP,
    plan: [
      `GET ${CDP}/json/list 选 url 含 "${TARGET_HINT}" 的 page target（只复用，不新建）`,
      'WebSocket → Network.enable + Page.enable',
      `等待 ${LISTEN_AFTER_MS()}ms 内收集 Network.requestWillBeSent`,
      'Page.reload(ignoreCache:false) 触发页面自身重新拉数据',
      '若仍未捕获列目录请求：Runtime.evaluate 把 location.hash 拨回 drive 路径，再等一次',
      '只打印 url 含 /drive/ 或 func= 的 POST（脱敏，body 截断 400 字符）',
    ],
    neverDoes: ['任何云端写操作', 'getDownUrl/下载', 'Target.createTarget', '读取或打印 Cookie/token'],
  }, null, 2));
  exit(0);
}

function LISTEN_AFTER_MS() { return LISTEN_MS; }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const pages = list.filter((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string');
  const page = pages.find((t) => t.url.includes(TARGET_HINT)) ?? pages.find((t) => t.url.includes('/portal/'));
  if (!page) {
    console.error('未找到 /portal/ 页面；请不要新建标签页，改为让用户打开云盘页面后重试。');
    exit(2);
  }
  console.log(JSON.stringify({ step: 'target', id: page.id.slice(0, 8), url: page.url.split('?')[0] }));

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const captured = [];
  const seen = new Set();
  let nextId = 1;
  const pending = new Map();

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  ws.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
      }
      return;
    }
    if (message.method !== 'Network.requestWillBeSent') return;
    const { request } = message.params;
    if (request.method !== 'POST') return;
    const url = request.url;
    if (!url.includes('/drive/') && !url.includes('func=')) return;
    const key = `${url}|${request.postData ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    captured.push({
      path: url.replace(/^https?:\/\/[^/]+/, ''),
      postData: typeof request.postData === 'string' ? request.postData.slice(0, 400) : null,
      at: Date.now(),
    });
  });

  await send('Network.enable', { maxPostDataSize: 65536 });
  await send('Page.enable');
  await sleep(RELOAD_AFTER_MS);

  console.log(JSON.stringify({ step: 'reload', reason: '让页面自己重新拉一次数据' }));
  await send('Page.reload', { ignoreCache: false });

  const firstDeadline = Date.now() + LISTEN_MS;
  while (Date.now() < firstDeadline) await sleep(250);

  if (captured.length === 0) {
    console.log(JSON.stringify({ step: 'hash-retry', reason: '重载后未捕获，拨回 drive 路由' }));
    await send('Runtime.evaluate', {
      expression: `(() => { const target = ${JSON.stringify(`#/drive/2/`)}; if (!location.hash.includes('/drive/')) { location.hash = target; return 'hash-set'; } return 'hash-kept'; })()`,
      returnByValue: true,
    });
    const secondDeadline = Date.now() + HASH_RETRY_AFTER_MS;
    while (Date.now() < secondDeadline) await sleep(250);
  }

  await send('Network.disable');
  ws.close();

  const report = {
    mode: 'run',
    target: { id: page.id.slice(0, 8), url: page.url.split('?')[0] },
    capturedCount: captured.length,
    candidates: captured.map((item) => ({
      path: item.path,
      func: /func=([\w:]+)/.exec(item.path)?.[1] ?? null,
      postData: item.postData,
    })),
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ step: 'failed', message: error instanceof Error ? error.message : String(error) }));
  exit(1);
});
