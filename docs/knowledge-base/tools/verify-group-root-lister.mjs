#!/usr/bin/env node
/**
 * P0-2 决定性验证：群组空间根目录到底怎么列。
 *
 * 来源不是猜的 —— tools/probe-ui-lister.mjs 抓到的界面真实请求是：
 *   POST /drive/service/group/group?func=group:groupList
 *   {"createdByUsn":10054994,"diskType":2,"isGroup":1,"orderBy":"desc","orderField":"modify_date",
 *    "pageSize":50,"parentId":"750780","picHeight":72,"picThumbnail":1,"picWidth":72,
 *    "reqPage":"1","isGroupMembers":false}
 * 与前 11 次失败的唯一实质差别是 **createdByUsn**（p0-search 的猜测被证实）。
 *
 * 本脚本只做只读列举，最多 4 次请求。
 *   node tools/verify-group-root-lister.mjs --dry-run
 *   node tools/verify-group-root-lister.mjs --run [--group 750780] [--created-by-usn N]
 */
import { argv, exit } from 'node:process';

const CDP = 'http://127.0.0.1:9222';
const GROUP_LIST = '/drive/service/group/group?func=group:groupList';

function arg(name, fallback = null) {
  const index = argv.findIndex((value) => value === `--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

const group = arg('group', '750780');
const explicitUsn = arg('created-by-usn', null);

if (argv.includes('--dry-run')) {
  console.log(JSON.stringify({
    mode: 'dry-run',
    networkRequests: 0,
    cdp: CDP,
    group,
    createdByUsn: explicitUsn ?? '<hash ?createdByUsn=… , else 空间列表里该空间的 createdByUsn>',
    plan: [
      '复用 url 含 drive/2/ 的 portal page target（不新建）',
      '取 createdByUsn：hash 片段的 ?createdByUsn= 优先，否则读 group:groupList 空间列表里该空间的 createdByUsn',
      `POST group:groupList {diskType:2,isGroup:1,parentId:"${group}",createdByUsn,…}`,
      '取第一条 directory 条目，用它的 id 再列一次，确认递归寻址规则',
    ],
    neverDoes: ['任何云端写操作', 'getDownUrl/下载', 'createTarget', '打印 Cookie/token'],
    maxRequests: 4,
  }, null, 2));
  exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const pages = list.filter((t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string');
  let page = pages.find((t) => t.url.includes('drive/2/')) ?? pages.find((t) => t.url.includes('/portal/'));
  if (!page) {
    console.error('未找到 /portal/ 页面。');
    exit(2);
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  });

  const evaluate = (expression) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, {
      resolve: (result) => resolve(result?.result?.value),
      reject,
    });
    ws.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
  });

  const post = (path, body) => evaluate(`(async () => {
    const response = await fetch(${JSON.stringify(path)}, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(${JSON.stringify(body)}),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return JSON.stringify({ status: response.status, json: json ?? text.slice(0, 200) });
  })()`);

  // createdByUsn：页面 URL 里就有（抓包时观察到 ?createdByUsn=10054994）
  let createdByUsn = explicitUsn;
  let usnSource = explicitUsn ? 'arg' : null;
  // 关键：?createdByUsn=… 在 hash 片段里（.../portal/#/drive/2/750780/disk/750780?createdByUsn=10054994），
  // 所以 location.search 抓不到，必须解析 location.hash。
  if (!createdByUsn) {
    createdByUsn = await evaluate(`(() => {
      const hash = location.hash || '';
      const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '';
      return new URLSearchParams(query).get('createdByUsn');
    })()`);
    if (createdByUsn) usnSource = 'hash';
  }
  // 兜底：空间列表里该空间的 createdByUsn 字段（权威来源，1 次请求；注意 disk:userInfo 给的是登录用户 usn，不是空间创建者）
  if (!createdByUsn) {
    const spaces = JSON.parse(await post(GROUP_LIST, { diskType: 2, isGroup: 1, parentId: '', reqPage: '1', pageSize: 200 }));
    const items = spaces?.json?.var?.resultList ?? spaces?.json?.data?.resultList ?? [];
    const hit = items.find((item) => String(item.groupId ?? item.id ?? '') === String(group));
    createdByUsn = hit?.createdByUsn ?? null;
    if (createdByUsn) usnSource = 'space-list';
  }
  // 证据来源必须如实标注：arg / hash / space-list。写错等于伪造证据链。
  console.log(JSON.stringify({ step: 'usn', createdByUsn, source: usnSource ?? 'unresolved' }));

  const bodyFor = (parentId) => ({
    createdByUsn: Number(createdByUsn),
    diskType: 2,
    isGroup: 1,
    orderBy: 'desc',
    orderField: 'modify_date',
    pageSize: 50,
    parentId: String(parentId),
    picHeight: 72,
    picThumbnail: 1,
    picWidth: 72,
    reqPage: '1',
    isGroupMembers: false,
  });

  const rootRaw = JSON.parse(await post(GROUP_LIST, bodyFor(group)));
  const rootVar = rootRaw?.json?.var ?? rootRaw?.json?.data ?? {};
  const rootItems = Array.isArray(rootVar.resultList) ? rootVar.resultList : [];
  const summarize = (item) => ({
    id: item.appFileId ?? item.fileId ?? item.id ?? null,
    name: item.fileName ?? item.name ?? null,
    type: item.fileType ?? null,
    isFolder: item.isFolderAsGroup === 1 || item.fileType === 1 || item.type === 'directory',
    path: item.filePath ?? null,
  });

  console.log(JSON.stringify({
    step: 'root',
    code: rootRaw?.json?.code ?? null,
    recordCount: rootVar.recordCount ?? null,
    itemCount: rootItems.length,
    sample: rootItems.slice(0, 5).map(summarize),
    nameOfGroup: rootRaw?.json?.var?.groupName ?? null,
  }, null, 2));

  // 递归：取第一个目录条目再列一次
  const firstDir = rootItems.map(summarize).find((item) => item.isFolder && item.id);
  if (!firstDir) {
    console.log(JSON.stringify({ step: 'recursion', skipped: '根目录没有目录条目' }));
  } else {
    await sleep(300);
    const childRaw = JSON.parse(await post(GROUP_LIST, bodyFor(firstDir.id)));
    const childVar = childRaw?.json?.var ?? {};
    const childItems = Array.isArray(childVar.resultList) ? childVar.resultList : [];
    console.log(JSON.stringify({
      step: 'recursion',
      parent: { id: firstDir.id, name: firstDir.name },
      code: childRaw?.json?.code ?? null,
      recordCount: childVar.recordCount ?? null,
      itemCount: childItems.length,
      sample: childItems.slice(0, 3).map(summarize),
    }, null, 2));
  }

  ws.close();
}

main().catch((error) => {
  console.error(JSON.stringify({ step: 'failed', message: error instanceof Error ? error.message : String(error) }));
  exit(1);
});
