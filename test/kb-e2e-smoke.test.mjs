import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createKbIndexCommand, ingestKnowledgeRootOnce, installKbTools } from '../src/index.mjs';
import { KB_TOOL_NAMES } from '../src/kb/tools.mjs';
import { removeDir, tempDir } from './helpers.mjs';

/**
 * 这个数据目录里那个索引文件 —— 由目录扫描得到，而不是按 spaceKey 重算。
 *
 * 重算会把"测试怎么拼 key"变成被测事实的一部分，而这条 seam 只想证明"工具层真的让
 * 抓取层读/不读了"。一个空间一个文件，所以唯一性由目录本身保证。
 */
async function indexFileOf(dataDir) {
  // 同目录里还躺着 `<key>.excerpts.sqlite`（预览用的旁路文件），它不是索引本体。
  const entries = (await readdir(join(dataDir, 'kb-index')))
    .filter((name) => name.endsWith('.sqlite') && !name.includes('.excerpts.'));
  assert.equal(entries.length, 1, `期望恰好一个索引文件，实际 ${JSON.stringify(entries)}`);
  return join(dataDir, 'kb-index', entries[0]);
}

/**
 * 把若干文档的可读正文从索引里删掉，模拟 `bodies` 表引入**之前**建出来的索引。
 *
 * `upsertDocument` 永远会顺手写正文，所以"行在、正文不在"这个状态只能直接落到
 * SQLite 文件上造；用假 store 造它只会测到假件，测不到真探针。
 */
async function dropBodies(dataDir, documentIds) {
  const db = new DatabaseSync(await indexFileOf(dataDir));
  try {
    const remove = db.prepare('DELETE FROM bodies WHERE documentId = ?');
    for (const id of documentIds) remove.run(id);
  } finally {
    db.close();
  }
}

/** 这个文档在索引里有没有可读正文（直接看 `bodies` 表，绕开应用层）。 */
async function indexHasBody(dataDir, documentId) {
  const db = new DatabaseSync(await indexFileOf(dataDir));
  try {
    return db.prepare('SELECT 1 AS present FROM bodies WHERE documentId = ? LIMIT 1').get(documentId) !== undefined;
  } finally {
    db.close();
  }
}

/**
 * The跨模块冒烟 that `docs/knowledge-base/SMOKE-cdacf05.md` left unrun.
 *
 * That record proved the *pipeline* (real `openKbIndex` → `walkGroupDisk` → real
 * extraction → real FTS5 search) can answer with a body word the file name never
 * contains. It explicitly did **not** prove two things:
 *
 * 1. **the tool layer** — nothing went through `kb_search` / `kb_read`
 *    (`createKbToolDefinitions` + `createKbSearch` + `createKbRead` +
 *    `installKbTools`), so "the model can actually reach it" rested on unit tests
 *    of each part in isolation;
 * 2. **the revocation boundary** — "withdraw the Grant, then read with the old
 *    `citationId`" was never executed, so "a stale handle cannot fetch bytes" had
 *    no end-to-end evidence.
 *
 * Both run here against the real wiring: the fakes sit only at the two seams the
 * Host owns (a Cordis-like context and the cloud facade), exactly as
 * `host-wiring.test.mjs` does. Everything between them — Grant fan-out, the local
 * scope filter, the mint, the model-view allowlist, the index open, the BM25
 * search, the citation decode/verdict, the read resolver — is real code.
 */

const SECRET = 'e2e-smoke-secret-0123456789abcdef';
const GROUP_ID = '750780';
const DIR_ID = 'dir-root';
const ROOT_ID = `group-disk-${GROUP_ID}-${DIR_ID}`;
const APP_FILE_ID = '9001';
const MD5 = 'd41d8cd98f00b204e9800998ecf8427e';

/** The query word appears in the body only — never in the name, path or space. */
const BODY_WORD = '量子退火';
const FILE_NAME = '2027年度规划说明书.txt';
const FILE_PATH = '群组空间/研发/2027年度规划说明书.txt';
const BODY_TEXT = `2027 年度规划（内部稿）\n\n第三章 技术路线：评估${BODY_WORD}在调度算法中的可行性。\n`;

function groupDiskGrant(overrides = {}) {
  return {
    grantId: 'grant-disk',
    callerId: 'iface:test',
    providerId: 'bot-1',
    accountEpoch: 7,
    enabled: true,
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-disk', groupId: GROUP_ID, dirId: DIR_ID }],
    ...overrides,
  };
}

/** The `var.resultList` page the cloud-disk lister really reads. */
function listingPage(items) {
  return { code: 'S_OK', var: { resultList: items, recordCount: items.length, pageCount: 1 } };
}

function fileItem(overrides = {}) {
  return {
    appFileId: APP_FILE_ID,
    fileName: FILE_NAME,
    fileType: 2,
    fileSize: BODY_TEXT.length,
    fileMd5: MD5,
    filePath: FILE_PATH,
    ...overrides,
  };
}

function createFakeToolRegistry() {
  const registered = new Map();
  return {
    registered,
    register(definition) {
      if (registered.has(definition.name)) throw new Error(`duplicate registration: ${definition.name}`);
      registered.set(definition.name, definition);
      return () => { registered.delete(definition.name); };
    },
  };
}

/** The Cordis surface `installKbTools` reads, and nothing more. */
function createFakeHost({ enabled = true } = {}) {
  const services = new Map();
  const listeners = new Map();
  const state = { enabled: enabled === true };
  const tools = createFakeToolRegistry();
  const projection = {
    stateOf: () => ({ enabled: state.enabled, rulesVersion: 1, settledSeq: 0, pending: Object.create(null) }),
  };
  return {
    tools,
    state,
    projection,
    services,
    get(name) { return services.get(name); },
    provide(name, value) { services.set(name, value); },
    logger: { warn() {}, info() {}, error() {} },
    agents: { list: () => [] },
    on(eventName, listener) {
      const bucket = listeners.get(eventName) ?? [];
      bucket.push(listener);
      listeners.set(eventName, bucket);
      return () => {
        const at = bucket.indexOf(listener);
        if (at !== -1) bucket.splice(at, 1);
      };
    },
  };
}

/**
 * The cloud facade double.
 *
 * `metadataHits` decides what the provider's *name* search answers; the body pass
 * is the local index and is never faked. `calls.read` is the count the revocation
 * assertion turns on: a refused read must not have reached the provider at all.
 */
function createFakeService({ grant = groupDiskGrant(), metadataHits = [], artifactPath, groupDisk } = {}) {
  const grants = [grant];
  const calls = { search: [], read: [], account: 0 };
  return {
    calls,
    grant,
    // The crawl resolves `groupDisk.list` through the service transport
    // (`src/index.mjs` `ingestKnowledgeRootOnce`), so the human trigger can only be
    // exercised end to end when this seam is present.
    ...(groupDisk === undefined ? {} : {
      transport: {
        fn(name) {
          if (name !== 'groupDisk.list') throw new Error(`unsupported transport operation: ${name}`);
          return async ({ providerId, body }) => groupDisk({ providerId, body });
        },
      },
    }),
    grants: {
      list: () => grants.slice(),
      get: (grantId) => grants.find((candidate) => candidate.grantId === grantId) ?? null,
    },
    async account() {
      calls.account += 1;
      return { cloudSubject: 'user-1' };
    },
    knowledge: {
      async search(call, input) {
        calls.search.push({ call, input });
        return {
          data: { items: metadataHits.map((hit) => ({ ...hit })), roots: [{ rootId: ROOT_ID }] },
          coverage: { complete: 'unknown', scannedCount: metadataHits.length },
        };
      },
      async read(call, input) {
        calls.read.push({ call, input });
        return {
          data: {
            metadata: { fileName: FILE_NAME, fileMd5: MD5, version: 3 },
            parentPath: FILE_PATH,
            artifact: { path: artifactPath, bytes: BODY_TEXT.length },
          },
        };
      },
    },
  };
}

/** One Agent-scoped tool call context: the body reads the switch through it. */
function execFor(sessionId = 'session-e2e') {
  const session = { id: sessionId };
  return { agent: { id: sessionId, session } };
}

/**
 * Ingest one space with the real pipeline, and only the two provider edges faked:
 * the listing page and the bytes. Returns the ingest result so a test can assert
 * the corpus it is about to search really is what it thinks.
 */
async function ingestOnce({ service, dataDir, listingItems = [fileItem()], bytes = BODY_TEXT }) {
  return ingestKnowledgeRootOnce({
    service,
    root: { rootId: ROOT_ID, resource: service.grant.resources[0] },
    dataDir,
    config: { dataDir, citationSecret: SECRET },
    createdByUsn: '777',
    fetchGroupList: async () => listingPage(listingItems),
    readFile: async () => ({ bytes: Buffer.from(bytes, 'utf8') }),
  });
}

async function mountTools({ service, dataDir }) {
  const ctx = createFakeHost();
  const installed = installKbTools({
    ctx,
    service,
    config: { dataDir, citationSecret: SECRET, citationDownloadHosts: ['files.example.test'] },
    projectionHandle: ctx.projection,
    dataDir,
  });
  assert.equal(installed.registered, true, 'the tools must be registered for the smoke to mean anything');
  return { ctx, installed };
}

/** Run one registered tool exactly as the kernel would, and return its raw value. */
async function callTool(ctx, name, args) {
  const definition = ctx.tools.registered.get(name);
  assert.ok(definition, `${name} must be registered`);
  return definition.execute(args, execFor());
}

test('冒烟一：正文命中经工具层（kb_search → kb_read），文件名与查询词无关', async (t) => {
  const dataDir = await tempDir('e2e-smoke-body-');
  const artifactPath = join(dataDir, 'leased-body.txt');
  await writeFile(artifactPath, BODY_TEXT, 'utf8');

  // The provider's name search answers nothing: any hit below can only come from
  // the local index, which is the claim this smoke exists to make.
  const service = createFakeService({ metadataHits: [], artifactPath });
  const ingest = await ingestOnce({ service, dataDir });
  assert.equal(ingest.documents, 1, 'the crawl must have indexed one document');
  assert.deepEqual(ingest.failures, []);

  const { ctx, installed } = await mountTools({ service, dataDir });
  t.after(async () => {
    installed.dispose();
    await removeDir(dataDir);
  });

  assert.deepEqual([...ctx.tools.registered.keys()], [...KB_TOOL_NAMES]);

  const found = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5 });

  assert.equal(found.hits.length, 1, 'the body word must produce exactly one hit');
  const hit = found.hits[0];
  assert.equal(hit.documentId, APP_FILE_ID);
  assert.equal(hit.source, 'body', 'the hit must be attributed to the local body pass');
  assert.equal(hit.bodyIndexed, true);
  assert.ok(!`${hit.title ?? ''}${hit.path ?? ''}`.includes(BODY_WORD),
    'the query word must not appear in the name or path — otherwise this proves nothing');
  assert.ok(typeof hit.excerpt === 'string' && hit.excerpt.length > 0, 'a body hit carries its preview');

  // Coverage must say the index really answered, not that it was skipped: the
  // named `KB_INDEX_UNAVAILABLE` code is what a Host without a built index reports.
  assert.equal(found.bodyIndex.ok, true, 'the local pass must have consulted a real index');
  assert.equal(found.bodyIndex.hits, 1);
  assert.equal(found.coverage.complete, 'unknown', 'a group-disk space is never provably complete');
  // 改写（契约变更，不是放松）：本地已命中时**不发起**云端走查，所以"一个 Grant 一次
  // provider search"从 1 变成 0。旧断言假设两路都跑；实测 300ms 宽限下本地命中的调用
  // 仍要 352~416ms（冷开索引 1 278ms），因为 HTTP 一旦发出就不可取消。`live:true` 仍是
  // "同时问云端"的显式路径，下一段断言它确实发一次。
  assert.equal(service.calls.search.length, 0, '本地命中不得发起云端搜索');
  assert.equal(found.coverage.live, false, '没有走云端时必须标注 live:false');

  const liveFound = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5, live: true });
  assert.equal(service.calls.search.length, 1, 'live:true 时才向 provider 发一次搜索');
  assert.equal(liveFound.coverage.live, true, 'live:true 表示这次确实问过云端');

  // 跳过云端不能顺手丢引用：本地索引里存着 revision，Host 仍然要为正文命中铸造
  // citationId，卡片才有可点开的 href（否则这轮改动会让"可引用回答"退化）。
  const args = { query: BODY_WORD, limit: 5 };
  const meta = ctx.tools.registered.get('kb_search').output.presentationMeta(args, found);
  assert.equal(typeof meta.hits[0].citationId, 'string', '本地命中也要有 citationId');
  assert.match(meta.hits[0].href, /^\/plugins\/ecpan-kb\/open\//u, '卡片链接来自同一枚 token');

  const read = await callTool(ctx, 'kb_read', { documentId: hit.documentId, mode: 'latest' });
  assert.equal(read.documentId, APP_FILE_ID);
  assert.ok(read.text.includes(BODY_WORD), 'kb_read must return the indexed body text');
  assert.equal(read.citationId, undefined, 'a documentId read carries no citation handle');
  // Local-first: a document the walk already extracted is served from the index, so the
  // provider is not asked at all. That is the fix for the field case where an indexed
  // .xlsx answered "该引用没有可返回的正文" and the model downloaded it instead.
  assert.equal(service.calls.read.length, 0, 'an indexed document must not cost a provider read');
  // And the text must be readable prose, not the CJK token soup stored for FTS.
  assert.ok(!/\S \S \S \S/u.test(read.text.slice(0, 80)),
    'the body must be the document text, not space-separated search tokens');
});

test('冒烟一（续）：同名元数据命中与正文命中合并后，模型文本不含 citationId', async (t) => {
  const dataDir = await tempDir('e2e-smoke-mint-');
  const artifactPath = join(dataDir, 'leased-body.txt');
  await writeFile(artifactPath, BODY_TEXT, 'utf8');

  // Now the provider's name search *does* answer with the same file (a loose
  // `disk:search` match is normal), so the metadata pass is what mints a
  // `citationId`. That is the only way this assertion is about the allowlist
  // rather than about a field that never existed.
  const service = createFakeService({
    metadataHits: [{
      rootId: ROOT_ID,
      kind: 'group-disk',
      appFileId: APP_FILE_ID,
      fileId: APP_FILE_ID,
      groupId: GROUP_ID,
      dirId: DIR_ID,
      fileName: FILE_NAME,
      parentPath: FILE_PATH,
      fileMd5: MD5,
      version: 3,
      fileSize: BODY_TEXT.length,
      diskType: 2,
    }],
    artifactPath,
  });
  await ingestOnce({ service, dataDir });

  const { ctx, installed } = await mountTools({ service, dataDir });
  t.after(async () => {
    installed.dispose();
    await removeDir(dataDir);
  });

  const found = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5 });
  assert.equal(found.hits.length, 1, 'one document, two passes, one row');
  assert.equal(typeof found.hits[0].citationId, 'string', 'the host mints a handle for the card');

  const definition = ctx.tools.registered.get('kb_search');
  const rendered = definition.output.render({}, found);
  const modelText = rendered.map((block) => block.text ?? '').join('\n');
  assert.ok(modelText.length > 0, 'the model must receive text');
  assert.ok(!modelText.includes('citationId'), 'the signed handle must never reach the model');
  assert.ok(modelText.includes(APP_FILE_ID), 'the documentId the model needs must reach it');
  assert.ok(modelText.includes(BODY_WORD), 'the body preview must reach the model');
});

test('冒烟二：撤权后用旧 citationId 读取被拒，且 provider 调用 0 次', async (t) => {
  const dataDir = await tempDir('e2e-smoke-revoke-');
  const artifactPath = join(dataDir, 'leased-body.txt');
  await writeFile(artifactPath, BODY_TEXT, 'utf8');

  const service = createFakeService({
    metadataHits: [{
      rootId: ROOT_ID,
      kind: 'group-disk',
      appFileId: APP_FILE_ID,
      fileId: APP_FILE_ID,
      groupId: GROUP_ID,
      dirId: DIR_ID,
      fileName: FILE_NAME,
      parentPath: FILE_PATH,
      fileMd5: MD5,
      version: 3,
      fileSize: BODY_TEXT.length,
      diskType: 2,
    }],
    artifactPath,
  });
  await ingestOnce({ service, dataDir });

  const { ctx, installed } = await mountTools({ service, dataDir });
  t.after(async () => {
    installed.dispose();
    await removeDir(dataDir);
  });

  const found = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5 });
  const citationId = found.hits[0].citationId;
  assert.equal(typeof citationId, 'string');

  // Withdraw the Grant: the handle is still perfectly well signed, and it names a
  // root that *was* authorized — that is exactly the case a stale handle relies on.
  const readsBefore = service.calls.read.length;
  service.grant.enabled = false;

  await assert.rejects(
    () => callTool(ctx, 'kb_read', { citationId }),
    (error) => error?.code === 'GRANT_DISABLED',
    'a revoked Grant must refuse the old handle by name',
  );
  assert.equal(service.calls.read.length, readsBefore, 'a refused read must not reach the provider');

  // The same boundary on the document path: `mode:"latest"` re-checks the Grant.
  await assert.rejects(
    () => callTool(ctx, 'kb_read', { documentId: found.hits[0].documentId, mode: 'latest' }),
    (error) => error?.code === 'SCOPE_NOT_GRANTED',
    'a documentId read must re-check the Grant too',
  );
  assert.equal(service.calls.read.length, readsBefore, 'still zero provider calls');
});

/**
 * 冒烟三：人类触发面 `/kb index [根…]`。
 *
 * 这一条存在的理由是一次真实的漏测：命令的 `index` 动词曾经既不由首词路由（`/kb index
 * <根>` 直接落到用法提示），又把**没剥动词**的原始输入交给处理器（裸 `/kb index` 于是
 * 请求一个名叫 `index` 的根，在有授权空间的真 Host 上答 `SCOPE_NOT_GRANTED`）。两者叠加
 * 的结果是"人跑不了、模型能跑"，而当时的接线测试用了一台**没有任何授权根**的 Host，
 * 有 bug 和没 bug 都得到 `KB_INDEX_ROOT_UNAVAILABLE`，完全区分不开。
 *
 * 所以这里必须有一台**真的有授权根、真的有传输**的 Host，并且断言的是"抓取真的发生了"。
 */
test('冒烟三：/kb index 在真有授权空间时真的抓取，且 [根] 能收窄、写错的根被拒', async (t) => {
  const dataDir = await tempDir('e2e-smoke-command-');
  const artifactPath = join(dataDir, 'leased-body.txt');
  await writeFile(artifactPath, BODY_TEXT, 'utf8');

  // Two provider endpoints the crawler asks for, in the shapes the real lister parses:
  // a space list (no `parentId`) to resolve the creator USN, and a directory page
  // (`parentId`) that carries the one file.
  const listings = [];
  const groupDisk = ({ providerId, body }) => {
    listings.push({ providerId, parentId: body?.parentId ?? null });
    if (!body?.parentId) {
      return {
        code: 'S_OK',
        var: {
          resultList: [{ groupId: GROUP_ID, groupName: '研发空间', createdByUsn: 777 }],
          recordCount: 1,
          pageCount: 1,
        },
      };
    }
    return listingPage([fileItem()]);
  };
  const service = createFakeService({ metadataHits: [], artifactPath, groupDisk });
  const config = { dataDir, citationSecret: SECRET, citationDownloadHosts: ['files.example.test'] };
  const runCommand = createKbIndexCommand({ service, config, dataDir });
  t.after(async () => {
    await removeDir(dataDir);
  });

  // A bare `/kb index`: no narrowing at all. The load-bearing assertion is that this
  // reaches a crawl — the old processor answered `SCOPE_NOT_GRANTED` here because it
  // read the verb itself as a root id.
  const bare = await runCommand({ argument: '' });
  assert.equal(bare.kind, 'success', `a bare /kb index must crawl, got: ${bare.text}`);
  assert.match(bare.text, new RegExp(`^${ROOT_ID}：`, 'mu'), 'the answer names the space it crawled');
  assert.match(bare.text, /本次处理 1 个文档/u);
  assert.ok(!bare.text.includes('还有未入库的文件'), 'one small space is one complete chunk');
  assert.ok(listings.some((entry) => entry.parentId === DIR_ID), 'the crawler really listed the space');

  // `/kb index <根>`: the `[根]` in the command description has to be reachable.
  const narrowed = await runCommand({ argument: ROOT_ID });
  assert.equal(narrowed.kind, 'success', `an explicit root must crawl, got: ${narrowed.text}`);
  assert.match(narrowed.text, /本次处理 1 个文档/u);

  // A root the Grants do not cover is a refusal — never a silent widening to "all".
  const wrong = await runCommand({ argument: 'group-disk-999999' });
  assert.equal(wrong.kind, 'error');
  assert.match(wrong.text, /^索引失败：SCOPE_NOT_GRANTED/u);
});

test('seam：kb_index 工具真的把 paths / mode 送到抓取层（单文件只走该目录，full 只补缺正文）', async (t) => {
  // 这条钉的是 `installKbTools` 里那 8 行转发（`createKbIndex` → `runIndex` →
  // `ingestGrantedRoots`）：两个模块各自有测试，但这几个字段名写错的话，任何一端都不会红。
  const dataDir = await tempDir('e2e-seam-paths-');
  const artifactPath = join(dataDir, 'leased-body.txt');
  await writeFile(artifactPath, BODY_TEXT, 'utf8');

  const listings = [];
  const groupDisk = ({ body }) => {
    listings.push(body?.parentId ?? null);
    if (!body?.parentId) {
      return {
        code: 'S_OK',
        var: {
          resultList: [{ groupId: GROUP_ID, groupName: '研发空间', createdByUsn: 777 }],
          recordCount: 1,
          pageCount: 1,
        },
      };
    }
    return listingPage([fileItem()]);
  };
  const service = createFakeService({ metadataHits: [], artifactPath, groupDisk });
  const { ctx, installed } = await mountTools({ service, dataDir });
  t.after(async () => {
    installed.dispose();
    await removeDir(dataDir);
  });

  // 1) 先建好索引，才能拿到命中里的 path（kb_index 的 paths 就是取这个值）
  await callTool(ctx, 'kb_index', {});
  const found = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5 });
  assert.equal(found.hits.length, 1, '前置：索引里必须有一篇可命中');
  const storedPath = found.hits[0].path;
  assert.ok(typeof storedPath === 'string' && storedPath !== '', '命中必须带 path');

  // 2) 这篇**已经有正文**，所以 `mode:'full'`（回填）不该再重读它。
  //    这一条是缺陷的回归线：真机上 `mode:'full'` 曾把 force 一起送下去，于是每次调用
  //    都从头重读同一批（documents 541 → 534，unchanged 恒 0，bodies 永远停在 543）。
  const readsBefore = service.calls.read.length;
  listings.length = 0;
  const again = await callTool(ctx, 'kb_index', { paths: [storedPath], mode: 'full' });
  assert.equal(again.totals.documents, 1, '指定单文件时只应处理这一个文档');
  assert.equal(service.calls.read.length, readsBefore, '已有正文的文档在 full 下不得被重读');
  assert.ok(listings.length > 0, '定向抓取必须真的走了目录列举');
  assert.deepEqual([...new Set(listings)], [DIR_ID],
    `定向抓取只应列举该文件所在目录，实际列举了 ${JSON.stringify([...new Set(listings)])}`);

  // 3) 把这篇的可读正文删掉（`bodies` 表引入之前建的索引就是这个形状），再跑 full：
  //    这次必须真的重读，而且正文必须回到索引里 —— 否则"回填"只是把字节又下载了一遍。
  await dropBodies(dataDir, [APP_FILE_ID]);
  assert.equal(await indexHasBody(dataDir, APP_FILE_ID), false, '前置：正文已被删掉');
  const readsBeforeBackfill = service.calls.read.length;
  const backfilled = await callTool(ctx, 'kb_index', { paths: [storedPath], mode: 'full' });
  assert.equal(backfilled.totals.documents, 1);
  assert.equal(service.calls.read.length, readsBeforeBackfill + 1, '缺正文时 full 必须真的重读一次');
  assert.equal(await indexHasBody(dataDir, APP_FILE_ID), true, '回填必须把正文写回去（rewrite）');
  const reread = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5 });
  assert.equal(reread.hits.length, 1, '回填后正文仍可命中');
});
test('seam：kb_index 的 paths 经工具层真的只抓目标目录（其余目录一次都不列举）', async (t) => {
  // `installKbTools` 里那几行转发（`createKbIndex` → `runIndex` → `ingestGrantedRoots`）此前
  // 没有任何端到端覆盖：两个模块各有测试，但转发里字段写错时两端都不会红。
  // 这条只断言能可靠证明的部分——`paths` 生效时抓取从目标文件所在目录开始，而不是空间根。
  // `mode:'full'` 的转发确实被本文件的第一条 seam 覆盖（它现在断言的是**回填**语义：
  // 已有正文不重读、缺正文必重读），但那条测试的意义在于"工具层送的字段真的到了抓取层"：
  // 只要 `createKbIndex` 把 `mode:'full'` 丢掉，第一条就会报"缺正文时 full 必须真的重读一次"。
  const dataDir = await tempDir('e2e-seam-paths-');
  const artifactPath = join(dataDir, 'leased-body.txt');
  await writeFile(artifactPath, BODY_TEXT, 'utf8');

  const listings = [];
  const groupDisk = ({ body }) => {
    listings.push(body?.parentId ?? null);
    if (!body?.parentId) {
      return {
        code: 'S_OK',
        var: {
          resultList: [{ groupId: GROUP_ID, groupName: '研发空间', createdByUsn: 777 }],
          recordCount: 1,
          pageCount: 1,
        },
      };
    }
    return listingPage([fileItem()]);
  };
  const service = createFakeService({ metadataHits: [], artifactPath, groupDisk });
  const { ctx, installed } = await mountTools({ service, dataDir });
  t.after(async () => {
    installed.dispose();
    await removeDir(dataDir);
  });

  await callTool(ctx, 'kb_index', {});
  const found = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5 });
  assert.equal(found.hits.length, 1, '前置：索引里必须有一篇可命中');
  const storedPath = found.hits[0].path;
  assert.ok(typeof storedPath === 'string' && storedPath !== '', '命中必须带 path');

  listings.length = 0;
  const targeted = await callTool(ctx, 'kb_index', { paths: [storedPath], mode: 'full' });
  assert.equal(targeted.totals.documents, 1, '指定单文件时只应处理这一个文档');
  assert.deepEqual([...new Set(listings)], [DIR_ID],
    `定向抓取只应列举该文件所在目录，实际列举了 ${JSON.stringify([...new Set(listings)])}`);
});

