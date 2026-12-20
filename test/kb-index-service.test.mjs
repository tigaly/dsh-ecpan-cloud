import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { openKnowledgeIndexForRoot, planPathIngest } from '../src/kb/index-service.mjs';
import { createKbSearch } from '../src/kb/tools-impl.mjs';
import { ingestGrantedRoots, ingestKnowledgeRootOnce, installKbTools } from '../src/index.mjs';

/**
 * The index *service*: the link between "a group space exists" and "a body word
 * answers a search".
 *
 * What is real here and what is fake, deliberately:
 *
 * - The index, the FTS5 file and the ingest walk are the real ones
 *   (`openKbIndex` + `ingestKnowledgeRoot`), because the questions this suite asks
 *   ("is a Chinese body word found?", "does a second run download nothing?") live
 *   in the store and the cutter, not in the glue.
 * - The cloud is a fake `fetchGroupList` speaking the verified
 *   `{ code, var: { resultList, recordCount, pageCount } }` envelope, so the walk's
 *   pagination and depth logic still run for real, and the byte reader is a fixture
 *   keyed by `appFileId`.
 *
 * Temporary directories live under `N:\pi-tmp\r15b-wire` (the isolated volume; see
 * the project's temp-file rule). Nothing is removed: this task's brief forbids
 * delete operations outright, so a run leaves a few small directories behind.
 * Index handles are still closed in `t.after` — a leaked SQLite handle is a lock,
 * not a file.
 */

const TEST_BASE = process.env.ECPAN_KB_INDEX_SERVICE_TEST_DIR ?? join('N:\\', 'pi-tmp', 'r15b-wire');

const GROUP = '750780';
const ROOT_ID = `group-disk-${GROUP}`;
const CREATOR_USN = 10054994;
const CLOCK = 1_767_000_000_000;

const SPACE = Object.freeze({
  providerId: 'ecpan',
  cloudSubject: 'u-alpha',
  accountEpoch: 1,
});

async function ensureBase() {
  try {
    await mkdir(TEST_BASE, { recursive: true });
  } catch (error) {
    throw new Error(`The isolated temp volume is not available at ${TEST_BASE}: ${error.message}`);
  }
  return TEST_BASE;
}

async function tempDataDir(prefix) {
  return mkdtemp(join(await ensureBase(), prefix));
}

/** One upstream record in the exact shape `group:groupList` returns. */
function diskItem({ id, name, type = 2, path = null }) {
  return {
    appFileId: id,
    fileName: name,
    fileType: type,
    fileSize: 128,
    // A stable md5 per id: the resume probe is keyed on it, so a run that reports the
    // same md5 twice is exactly "the bytes did not move".
    fileMd5: type === 2 ? `${String(id).padStart(32, '0')}`.slice(0, 32) : null,
    modifyDate: '2026-12-01 10:00:00',
    filePath: path,
  };
}

function diskDirectory({ id, name }) {
  return diskItem({ id, name, type: 1 });
}

/** A fake cloud keyed by `parentId` (the directory id; the space root is `GROUP`). */
function fakeDisk(layout) {
  const requests = [];
  const fetchGroupList = async (body) => {
    requests.push({ parentId: body.parentId, page: Number(body.reqPage), pageSize: body.pageSize });
    const items = Array.isArray(layout[body.parentId]) ? layout[body.parentId] : [];
    const page = Number(body.reqPage);
    const size = body.pageSize;
    const slice = items.slice((page - 1) * size, (page - 1) * size + size);
    return {
      code: 'S_OK',
      var: {
        resultList: slice,
        recordCount: items.length,
        pageCount: Math.max(1, Math.ceil(items.length / size)),
      },
    };
  };
  return { fetchGroupList, requests };
}

/**
 * The injected byte reader, recording every call.
 *
 * `files[id]` is `{ text }`, `{ path }`, `{}` (answer nothing at all, the named
 * `KB_READ_BYTES_UNAVAILABLE` case) or an `Error` (throw it).
 */
function readerFor(files) {
  const calls = [];
  const readFile = async (input) => {
    calls.push({ appFileId: input.appFileId, dirId: input.dirId });
    const entry = files[input.appFileId];
    if (entry instanceof Error) throw entry;
    if (entry === undefined) throw new Error(`no fixture bytes for ${input.appFileId}`);
    if (entry.path !== undefined) return { path: entry.path };
    if (entry.text !== undefined) return { bytes: Buffer.from(entry.text, 'utf8') };
    return {};
  };
  return { readFile, calls };
}

/** One service bound to a fake disk and a fixture reader, closed when the test ends. */
async function openService(t, {
  dataDir,
  layout,
  files,
  readFile,
  createdByUsn = CREATOR_USN,
  limits,
  space = SPACE,
  root = ROOT_ID,
} = {}) {
  const disk = fakeDisk(layout);
  const reader = readFile === undefined ? readerFor(files) : { readFile, calls: [] };
  const service = await openKnowledgeIndexForRoot({
    root,
    dataDir,
    space,
    fetchGroupList: disk.fetchGroupList,
    createdByUsn,
    readFile: reader.readFile,
    ...(limits === undefined ? {} : { limits }),
    now: () => CLOCK,
  });
  t.after(() => service.close());
  return { service, disk, reader };
}

// ---------------------------------------------------------------------------
// Case 1: end to end — the whole reason the service exists.
// ---------------------------------------------------------------------------

test('端到端：真 openKbIndex + 真 ingest + 真 search，标题无关仍命中正文词；path-only 可读；无字节具名失败', async (t) => {
  const dataDir = await tempDataDir('e2e-');
  // A file the reader can only hand over as a leased artifact path.
  const artifactPath = join(dataDir, '值班日志.md');
  await writeFile(artifactPath, '夜间巡检未发现异常，潮汐锁定观测站空调温度稳定。\n', 'utf8');

  const { service, reader } = await openService(t, {
    dataDir,
    layout: {
      // `2000` is a subdirectory: its files are the proof that the read adapter
      // learns the directory from the walk instead of guessing the space root.
      [GROUP]: [
        diskItem({ id: '1001', name: '操作规程.txt' }),
        diskItem({ id: '1002', name: '无关文件.md' }),
        diskDirectory({ id: '2000', name: '研发' }),
        diskItem({ id: '1003', name: '损坏文件.txt' }),
      ],
      '2000': [diskItem({ id: '2001', name: '周报.txt' })],
    },
    files: {
      // The title deliberately says nothing about the body word.
      '1001': { text: '第七号机房在冬季进行量子隧穿补偿器的低温漂移标定，标定周期为两周一次。'.repeat(3) },
      '1002': { path: artifactPath },
      '1003': {},
      '2001': { text: '本周进展：知识库接线打通，正文检索可用。' },
    },
  });

  const result = await service.ingest();

  // The ingest result is `ingest.mjs`'s own shape, passed through verbatim.
  assert.deepEqual(
    Object.keys(result).sort(),
    ['bytesRead', 'documents', 'failures', 'filesSeen', 'skipped', 'stopReason', 'truncated'],
  );
  assert.equal(result.documents, 3);
  assert.equal(result.filesSeen, 4);
  assert.equal(result.bytesRead > 0, true);
  assert.equal(result.truncated, false);
  assert.equal(result.stopReason, null);
  assert.deepEqual(result.skipped, { unsupported: 0, tooLarge: 0, unchanged: 0 });
  assert.equal(result.failures.length, 1, '只有一个读不到字节的文件');
  assert.equal(result.failures[0].code, 'KB_READ_BYTES_UNAVAILABLE');
  assert.equal(result.failures[0].stage, 'read');

  // The nested file was read with the directory it was *listed in*, which is what the
  // cloud-disk read needs; the walk is what supplied it (no extra request).
  const nested = reader.calls.find((call) => call.appFileId === '2001');
  assert.equal(nested.dirId, '2000');

  // A body word that appears in no title, found by the real FTS5 index.
  const hits = await service.search({ query: '隧穿补偿' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].documentId, '1001');
  assert.equal(hits[0].title, '操作规程.txt');
  assert.equal(hits[0].path, '');
  assert.equal(typeof hits[0].score, 'number');
  assert.match(hits[0].excerpt, /隧穿补偿/u);
  assert.equal(hits[0].excerpt.length <= 200, true, 'excerpt 截 200 字');
  assert.equal(hits[0].bodyIndexed, true);

  // The path-only answer was read by this module and indexed like any other.
  const tidal = await service.search({ query: '潮汐锁定' });
  assert.equal(tidal.length, 1);
  assert.equal(tidal[0].documentId, '1002');

  // …and a word the corpus does not contain is 0, not a fuzzy hit.
  assert.deepEqual(await service.search({ query: '光合作用' }), []);
});

// ---------------------------------------------------------------------------
// Case 2: the isolation axes are required, never defaulted.
// ---------------------------------------------------------------------------

test('spaceKey 缺字段：具名拒绝，且不建库、不用默认值', async (t) => {
  const cases = [
    { missing: 'providerId', space: { cloudSubject: 'u-alpha', accountEpoch: 1 } },
    { missing: 'cloudSubject', space: { providerId: 'ecpan', accountEpoch: 1 } },
    { missing: 'accountEpoch', space: { providerId: 'ecpan', cloudSubject: 'u-alpha' } },
  ];
  for (const entry of cases) {
    const dataDir = await tempDataDir(`spacekey-${entry.missing}-`);
    await assert.rejects(
      () => openKnowledgeIndexForRoot({ root: ROOT_ID, dataDir, space: entry.space }),
      (error) => {
        assert.equal(error.code, 'KB_INDEX_SPACE_KEY_INCOMPLETE');
        assert.match(String(error.reason), new RegExp(entry.missing, 'u'));
        return true;
      },
    );
    // Nothing was created: a defaulted axis would have produced a file, and that
    // file would later answer for the wrong account.
    assert.equal(existsSync(join(dataDir, 'kb-index')), false);
  }
});

// ---------------------------------------------------------------------------
// Case 3: resume is a probe, not a re-download.
// ---------------------------------------------------------------------------

test('续跑：第二个 service 再 ingest 时 readFile 调用次数为 0', async (t) => {
  const dataDir = await tempDataDir('resume-');
  const layout = {
    [GROUP]: [diskItem({ id: '3001', name: '甲.txt' }), diskItem({ id: '3002', name: '乙.md' })],
  };
  const files = {
    '3001': { text: '第一份文档：索引管线的第一次入库。' },
    '3002': { text: '第二份文档：续跑探针按 revision 命中。' },
  };

  const first = await openService(t, { dataDir, layout, files });
  const firstRun = await first.service.ingest();
  assert.equal(firstRun.documents, 2);
  assert.equal(first.reader.calls.length, 2, '第一轮必须真的读两个文件');

  // A second service — the shape a later explicit crawl has — over the same space.
  const second = await openService(t, { dataDir, layout, files });
  const secondRun = await second.service.ingest();
  assert.equal(second.reader.calls.length, 0, '续跑不得下载任何文件');
  assert.equal(secondRun.documents, 2);
  assert.equal(secondRun.bytesRead, 0);
  assert.deepEqual(secondRun.skipped, { unsupported: 0, tooLarge: 0, unchanged: 2 });
  assert.deepEqual(secondRun.failures, []);

  // The corpus is still searchable after the resumed run.
  const hits = await second.service.search({ query: '续跑探针' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].documentId, '3002');
});

// ---------------------------------------------------------------------------
// Case 4: the service is what `createKbSearch` expects to receive as `readIndex`.
// ---------------------------------------------------------------------------

test('readIndex 接进 createKbSearch 后能返回正文命中，含 documentId 与 excerpt', async (t) => {
  const dataDir = await tempDataDir('readindex-');
  const { service } = await openService(t, {
    dataDir,
    layout: { [GROUP]: [diskItem({ id: '4001', name: '说明.txt' })] },
    files: { '4001': { text: '潮汐锁定站点的量子隧穿补偿器标定记录。' } },
  });
  assert.equal((await service.ingest()).documents, 1);

  const calls = { readIndex: [], searchKnowledge: 0 };
  const kbSearch = createKbSearch({
    searchKnowledge: async () => {
      calls.searchKnowledge += 1;
      return { hits: [], roots: [ROOT_ID], coverage: { complete: 'unknown', scannedCount: 0 } };
    },
    // Exactly the wiring `installKbTools` performs.
    readIndex: async ({ rootIds, query, limit }) => {
      calls.readIndex.push({ rootIds, limit });
      return service.search({ query, limit, rootIds });
    },
    authorizedGroupIds: () => [GROUP],
    now: () => CLOCK,
  });

  const value = await kbSearch({ query: '隧穿补偿' });
  assert.equal(calls.searchKnowledge, 1);
  assert.equal(calls.readIndex.length, 1);
  assert.equal(value.bodyIndex.ok, true, '本地索引这一趟真的跑了');
  assert.equal(value.bodyIndex.hits, 1);
  assert.equal(value.hits.length, 1);
  assert.equal(value.hits[0].documentId, '4001');
  assert.equal(value.hits[0].title, '说明.txt');
  assert.equal(value.hits[0].source, 'body');
  assert.match(value.hits[0].excerpt, /隧穿补偿/u);
  assert.equal(value.truncated, false);
});

// ---------------------------------------------------------------------------
// Case 5: "not indexed" is a named failure, never an empty success.
// ---------------------------------------------------------------------------

test('未索引时 search 返回 KB_INDEX_UNAVAILABLE（不得假装“无命中”）', async (t) => {
  const dataDir = await tempDataDir('unindexed-');
  const { service } = await openService(t, { dataDir, layout: {}, files: {} });

  await assert.rejects(
    () => service.search({ query: '任何词' }),
    (error) => {
      assert.equal(error.code, 'KB_INDEX_UNAVAILABLE');
      assert.equal(error.reason, 'index-not-built');
      return true;
    },
  );
  // …and the refusal must not have created the file it refused to read.
  assert.equal(existsSync(join(dataDir, 'kb-index')), false);

  // A root the caller did not ask about is not an error: it is simply out of scope.
  assert.deepEqual(await service.search({ query: '任何词', rootIds: ['group-disk-999999'] }), []);
});

// ---------------------------------------------------------------------------
// Case 6: laziness — construction is free, and the first search does not crawl.
// ---------------------------------------------------------------------------

test('懒开索引：构造时 readFile 调用 0 次，直到显式 ingest 或首次 search', async (t) => {
  const dataDir = await tempDataDir('lazy-');
  const layout = { [GROUP]: [diskItem({ id: '6001', name: '冷启动.txt' })] };
  const files = { '6001': { text: '冷启动之后，正文词仍然可检索。' } };

  // Build the index once, through an explicit ingest.
  const built = await openService(t, { dataDir, layout, files });
  assert.equal(built.reader.calls.length, 0, '构造本身不爬取');
  assert.equal(built.service.index, null, '构造本身不开库');
  assert.equal((await built.service.ingest()).documents, 1);
  assert.equal(built.reader.calls.length, 1);
  assert.notEqual(built.service.index, null, 'ingest 之后索引是开着的');

  // A fresh service over the same space: still nothing at construction.
  const fresh = await openService(t, { dataDir, layout, files });
  assert.equal(fresh.reader.calls.length, 0);
  assert.equal(fresh.service.index, null, '没有 ingest/search 之前不得打开索引');
  assert.equal(fresh.service.progress(), null);

  const hits = await fresh.service.search({ query: '正文词' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].documentId, '6001');
  assert.equal(fresh.reader.calls.length, 0, 'search 只查索引，绝不触发爬取');
  assert.notEqual(fresh.service.index, null, '首次 search 才打开索引');
  assert.equal(fresh.service.progress().documents, 1);

  // `close()` really closes the handle it opened: the captured handle must refuse.
  const handle = fresh.service.index;
  fresh.service.close();
  assert.equal(fresh.service.index, null);
  assert.throws(() => handle.search({ query: '正文词' }), { code: 'KB_INDEX_CLOSED' });
  await assert.rejects(() => fresh.service.search({ query: '正文词' }), { code: 'KB_INDEX_SERVICE_CLOSED' });
});

// ---------------------------------------------------------------------------
// Case 7: the Host wiring itself — `installKbTools`'s `readIndex` is this service.
// ---------------------------------------------------------------------------

function fakeHost({ enabled = true } = {}) {
  const registered = new Map();
  const agentTools = { restrict: () => () => {}, guard: () => () => {} };
  const session = { id: 'session-1' };
  const agent = { id: 'agent-1', session, ctx: { tools: agentTools } };
  const projection = {
    stateOf: () => ({ enabled, rulesVersion: 1, settledSeq: 0, pending: {} }),
  };
  const ctx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition);
        return () => registered.delete(definition.name);
      },
    },
    agents: { list: () => [agent] },
    get: () => undefined,
    provide: () => undefined,
    effect: () => undefined,
    on: () => () => undefined,
    logger: { warn: () => {}, info: () => {}, error: () => {} },
  };
  return { ctx, registered, agent, projection };
}

function fakeHostService({ grants }) {
  const calls = { search: [], account: 0 };
  return {
    calls,
    grants: {
      list: () => [...grants],
      get: (grantId) => grants.find((grant) => grant.grantId === grantId) ?? null,
    },
    async account({ providerId } = {}) {
      calls.account += 1;
      return { providerId, cloudSubject: SPACE.cloudSubject };
    },
    knowledge: {
      async search(call, input) {
        calls.search.push({ call, input });
        return { data: { items: [], roots: [] }, coverage: { complete: 'unknown', scannedCount: 0 } };
      },
      async read() {
        throw new Error('this case only exercises the local index pass');
      },
    },
  };
}

test('Host：installKbTools 的 readIndex 接到本服务后，kb_search 返回正文命中（懒开索引，不爬取）', async (t) => {
  const dataDir = await tempDataDir('host-');
  const layout = { [GROUP]: [diskItem({ id: '7001', name: '值班表.txt' })] };
  const files = { '7001': { text: '交接班要求：夜间巡检记录必须包含量子隧穿补偿器的读数。' } };

  const built = await openService(t, { dataDir, layout, files });
  assert.equal((await built.service.ingest()).documents, 1);
  built.service.close();

  const { ctx, registered, agent, projection } = fakeHost();
  const service = fakeHostService({
    grants: [{
      grantId: 'grant-disk',
      callerId: 'iface:test',
      providerId: SPACE.providerId,
      accountEpoch: SPACE.accountEpoch,
      enabled: true,
      scopes: ['knowledge.read'],
      resources: [{ kind: 'group-disk', groupId: GROUP }],
    }],
  });
  const installed = installKbTools({
    ctx,
    service,
    config: {},
    env: {},
    now: () => CLOCK,
    dataDir,
    projectionHandle: projection,
  });
  t.after(() => installed.dispose());

  assert.equal(installed.registered, true);
  const searchTool = registered.get('kb_search');
  const value = await searchTool.execute({ query: '隧穿补偿' }, { agent });

  assert.equal(value.bodyIndex.ok, true, 'Host 的 readIndex 必须真的打开本地索引');
  assert.equal(value.bodyIndex.hits, 1);
  assert.equal(value.hits.length, 1);
  assert.equal(value.hits[0].documentId, '7001');
  assert.equal(value.hits[0].source, 'body');
  assert.match(value.hits[0].excerpt, /隧穿补偿/u);
  // The metadata pass ran too (it is the other half of the answer), and no crawl
  // was triggered by the search: the walk is only reachable through an explicit
  // `ingestKnowledgeRootOnce`.
  assert.equal(service.calls.search.length, 1);
  assert.equal(service.calls.account, 1);
});

// ---------------------------------------------------------------------------
// Case 8: the explicit crawl entry point — the only path that spends requests.
// ---------------------------------------------------------------------------

test('显式爬取入口 ingestKnowledgeRootOnce：走 Grant 的 groupDisk.list + knowledge.read，写入后能查到正文；文档的每种 root 拼写都落到同一个 Grant', async (t) => {
  const dataDir = await tempDataDir('crawl-');
  const artifactOne = join(dataDir, '工艺卡.txt');
  const artifactTwo = join(dataDir, '交接记录.md');
  await writeFile(artifactOne, '工艺参数：退火温度 420 摄氏度，保温 30 分钟。\n', 'utf8');
  await writeFile(artifactTwo, '交接记录：夜间巡检发现低温泵压力偏低，已复测。\n', 'utf8');

  const disk = fakeDisk({
    // The verified space list (`parentId: ''`) is what `resolveCreatorUsn` reads.
    '': [{ groupId: GROUP, groupName: '研发空间', createdByUsn: CREATOR_USN }],
    [GROUP]: [
      diskItem({ id: '8001', name: '工艺卡.txt' }),
      diskDirectory({ id: '8000', name: '研发' }),
    ],
    '8000': [diskItem({ id: '8002', name: '交接记录.md' })],
  });
  const artifacts = { '8001': artifactOne, '8002': artifactTwo };
  const names = { '8001': '工艺卡.txt', '8002': '交接记录.md' };
  const calls = { read: [], list: [], account: 0 };
  const grant = {
    grantId: 'grant-disk',
    callerId: 'iface:test',
    providerId: SPACE.providerId,
    accountEpoch: SPACE.accountEpoch,
    enabled: true,
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-disk', groupId: GROUP }],
  };
  const service = {
    grants: { list: () => [grant], get: (grantId) => (grantId === grant.grantId ? grant : null) },
    async account({ providerId } = {}) {
      calls.account += 1;
      return { providerId, cloudSubject: SPACE.cloudSubject };
    },
    transport: {
      fn(operation) {
        if (operation !== 'groupDisk.list') {
          throw Object.assign(new Error('transport method missing'), { code: 'TRANSPORT_METHOD_MISSING' });
        }
        return async ({ providerId, body }) => {
          calls.list.push({ providerId, parentId: body.parentId });
          return disk.fetchGroupList(body);
        };
      },
    },
    knowledge: {
      async read(call, input) {
        calls.read.push({ call, input });
        const id = String(input.resource.id);
        return {
          data: {
            metadata: { fileName: names[id], version: 1, fileMd5: `${id}`.padStart(32, '0').slice(0, 32) },
            parentPath: '群组空间/研发/',
            artifact: { path: artifacts[id], bytes: 64 },
          },
        };
      },
    },
  };

  const result = await ingestKnowledgeRootOnce({
    service,
    root: ROOT_ID,
    dataDir,
    config: { citationDownloadHosts: ['example.invalid'] },
    now: () => CLOCK,
  });

  assert.equal(result.documents, 2);
  assert.equal(result.filesSeen, 2);
  assert.deepEqual(result.failures, []);
  assert.equal(result.truncated, false);

  // The crawl ran under the Grant: the listing named the provider, and every read
  // named the file *and* the directory it was listed in.
  assert.equal(calls.list.every((entry) => entry.providerId === SPACE.providerId), true);
  assert.equal(calls.read.length, 2);
  assert.equal(calls.read[0].call.auth.grantId, grant.grantId);
  const nested = calls.read.find((entry) => String(entry.input.resource.id) === '8002');
  assert.deepEqual(nested.input.resource, {
    kind: 'group-disk-file',
    id: '8002',
    groupId: GROUP,
    dirId: '8000',
    diskType: 2,
  });
  assert.equal(calls.read[0].input.rootId, ROOT_ID);

  // What the crawl wrote is what a later search reads — same space key, same file.
  const read = await openKnowledgeIndexForRoot({
    root: ROOT_ID,
    dataDir,
    space: SPACE,
    now: () => CLOCK,
  });
  t.after(() => read.close());
  const hits = await read.search({ query: '低温泵压力' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].documentId, '8002');
  assert.match(hits[0].excerpt, /低温泵/u);

  // Every documented spelling — full root id, bare numeric group id (text and number),
  // `{ groupId }`, `{ rootId }`, and a Grant root — has to resolve to the same Grant
  // root and therefore the same index file: a resumed run downloads nothing and still
  // reports both documents.
  const spellings = [
    ROOT_ID,
    GROUP,
    Number(GROUP),
    { groupId: GROUP },
    { rootId: ROOT_ID },
    { rootId: ROOT_ID, resource: { kind: 'group-disk', groupId: GROUP } },
  ];
  for (const spelling of spellings) {
    const again = await ingestKnowledgeRootOnce({
      service,
      root: spelling,
      dataDir,
      config: { citationDownloadHosts: ['example.invalid'] },
      now: () => CLOCK,
    });
    const label = JSON.stringify(spelling);
    assert.equal(again.documents, 2, `root 拼写 ${label} 必须解析到同一个空间`);
    assert.deepEqual(again.skipped, { unsupported: 0, tooLarge: 0, unchanged: 2 }, `root 拼写 ${label} 必须命中同一个索引`);
    assert.deepEqual(again.failures, [], `root 拼写 ${label} 不得产生失败`);
  }
  assert.equal(calls.read.length, 2, '所有拼写指向同一个索引：续跑不再下载任何文件');

  // A root no Grant covers is a named refusal, not an empty crawl.
  await assert.rejects(
    () => ingestKnowledgeRootOnce({ service, root: 'group-disk-999999', dataDir, now: () => CLOCK }),
    (error) => {
      assert.equal(error.code, 'KB_INGEST_ROOT_NOT_GRANTED');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Case 8b: the path plan — a path is display text until it becomes an address.
// ---------------------------------------------------------------------------

test('planPathIngest：按 (rootId, dirId) 分组、同名去重、空 dirId 退回根、认不出的进 unknown', () => {
  const plan = planPathIngest({
    paths: ['A/x.txt', 'A/y.txt', 'B/x.txt', 'missing.txt', 'C/z.txt', 'A/x.txt'],
    resolved: [
      { rootId: 'group-disk-1', path: 'A/x.txt', dirId: 'dir-a', title: 'x.txt' },
      { rootId: 'group-disk-1', path: 'A/y.txt', dirId: 'dir-a', title: 'y.txt' },
      // An index row written before the address was stored: the only safe fallback is
      // a name-filtered walk from the root, never a guessed directory.
      { rootId: 'group-disk-1', path: 'B/x.txt', dirId: '', title: 'x.txt' },
      // A row without a title cannot be selected by name, so it is not a usable target.
      { rootId: 'group-disk-2', path: 'C/z.txt', dirId: 'dir-c', title: '' },
      // Same path, another space: it must be a *second* plan, not a merge.
      { rootId: 'group-disk-2', path: 'A/x.txt', dirId: 'dir-a', title: 'x.txt' },
    ],
  });

  assert.deepEqual(plan.plans, [
    { rootId: 'group-disk-1', dirId: 'dir-a', onlyFileNames: ['x.txt', 'y.txt'] },
    { rootId: 'group-disk-2', dirId: 'dir-a', onlyFileNames: ['x.txt'] },
    { rootId: 'group-disk-1', onlyFileNames: ['x.txt'] },
  ], '每个 (rootId, dirId) 一个 plan，顺序按首次出现；重复的 path 只算一次');
  assert.deepEqual(plan.unknown, ['missing.txt', 'C/z.txt']);
  assert.equal(plan.matched, 3);

  // Nothing to do is a well-formed answer, not a crash.
  assert.deepEqual(planPathIngest({}), { plans: [], unknown: [], matched: 0 });
  assert.deepEqual(planPathIngest({ paths: ['x'], resolved: 'not-an-array' }).unknown, ['x']);
});

test('documentsAtPaths：按 path 反查 (documentId, dirId, title)；没建索引时具名拒绝且不建库', async (t) => {
  const dataDir = await tempDataDir('paths-lookup-');
  const { service } = await openService(t, {
    dataDir,
    layout: {
      [GROUP]: [
        diskItem({ id: '8501', name: '甲.txt', path: '群组空间\\研发\\甲.txt' }),
        diskDirectory({ id: '8500', name: '研发' }),
      ],
      '8500': [diskItem({ id: '8502', name: '乙.md', path: '群组空间\\研发\\乙.md' })],
    },
    files: {
      '8501': { text: '甲正文：台风路径复盘。' },
      '8502': { text: '乙正文：雨季施工安排。' },
    },
  });

  // "Nothing is built here" is a fact a caller must be able to see: a created-but-empty
  // file would erase it, and every path would then look unknown for the wrong reason.
  assert.throws(
    () => service.documentsAtPaths(['群组空间\\研发\\甲.txt']),
    (error) => {
      assert.equal(error.code, 'KB_INDEX_UNAVAILABLE');
      return true;
    },
  );
  assert.equal(existsSync(join(dataDir, 'kb-index')), false, '反查不得创建索引');

  assert.equal((await service.ingest()).documents, 2);

  const rows = service.documentsAtPaths(['群组空间\\研发\\乙.md', '群组空间\\研发\\不存在.txt']);
  assert.equal(rows.length, 1, '只返回真正存在的 path');
  assert.equal(rows[0].documentId, '8502');
  assert.equal(rows[0].dirId, '8500', 'dirId 是重走时要用的起点');
  assert.equal(rows[0].title, '乙.md');
  assert.equal(rows[0].path, '群组空间\\研发\\乙.md');

  // A path is not a key: two rows can share it, and both are returned so the caller
  // re-reads each instead of silently picking one.
  const rootLevel = service.documentsAtPaths(['群组空间\\研发\\甲.txt']);
  assert.equal(rootLevel[0].dirId, GROUP, '根目录文件的地址是空间 id 本身，不是空串');
  assert.throws(() => service.documentsAtPaths('not-an-array'), (error) => {
    assert.equal(error.code, 'KB_INDEX_SERVICE_INVALID_ARGUMENT');
    assert.equal(error.reason, 'invalid-paths');
    return true;
  });
});

// ---------------------------------------------------------------------------
// Case 8c: `ingestGrantedRoots({ paths })` — the Host seam, end to end.
// ---------------------------------------------------------------------------

/** The cloud facade a real Host hands `ingestGrantedRoots`, over a fake disk. */
function pathHostService({ disk, grant, names, artifacts, calls }) {
  return {
    grants: { list: () => [grant], get: (grantId) => (grantId === grant.grantId ? grant : null) },
    async account({ providerId } = {}) {
      calls.account += 1;
      return { providerId, cloudSubject: SPACE.cloudSubject };
    },
    transport: {
      fn(operation) {
        if (operation !== 'groupDisk.list') {
          throw Object.assign(new Error('transport method missing'), { code: 'TRANSPORT_METHOD_MISSING' });
        }
        return async ({ providerId, body }) => {
          calls.list.push({ providerId, parentId: body.parentId });
          return disk.fetchGroupList(body);
        };
      },
    },
    knowledge: {
      async read(call, input) {
        const id = String(input.resource.id);
        calls.read.push({ call, input, id });
        return {
          data: {
            // The revision is the id's md5 and never moves, so a second read of the same
            // document is exactly the "unchanged" state a forced re-read has to override.
            metadata: { fileName: names[id], version: 1, fileMd5: `${id}`.padStart(32, '0').slice(0, 32) },
            parentPath: '群组空间/',
            artifact: { path: artifacts[id], bytes: 64 },
          },
        };
      },
    },
  };
}

test('Host paths 端到端：只重走那个目录、只读那个文件；force 才重写；认不出的 path 具名拒绝', async (t) => {
  const dataDir = await tempDataDir('paths-e2e-');
  const artifacts = {
    8101: join(dataDir, '甲.txt'),
    8102: join(dataDir, '乙.md'),
    8103: join(dataDir, '丙.txt'),
  };
  await writeFile(artifacts[8101], '甲第一版：台风路径复盘。\n', 'utf8');
  await writeFile(artifacts[8102], '乙第一版：雨季施工安排。\n', 'utf8');
  await writeFile(artifacts[8103], '丙第一版：值班排班表。\n', 'utf8');

  const pathA = '群组空间\\研发\\甲.txt';
  const pathB = '群组空间\\左移\\乙.md';
  const pathC = '群组空间\\左移\\丙.txt';
  const disk = fakeDisk({
    '': [{ groupId: GROUP, groupName: '研发空间', createdByUsn: CREATOR_USN }],
    [GROUP]: [
      diskItem({ id: '8101', name: '甲.txt', path: pathA }),
      diskDirectory({ id: '8100', name: '左移' }),
    ],
    '8100': [
      diskItem({ id: '8102', name: '乙.md', path: pathB }),
      diskItem({ id: '8103', name: '丙.txt', path: pathC }),
    ],
  });
  const names = { 8101: '甲.txt', 8102: '乙.md', 8103: '丙.txt' };
  const calls = { read: [], list: [], account: 0 };
  const grant = {
    grantId: 'grant-disk',
    callerId: 'iface:test',
    providerId: SPACE.providerId,
    accountEpoch: SPACE.accountEpoch,
    enabled: true,
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-disk', groupId: GROUP }],
  };
  const service = pathHostService({ disk, grant, names, artifacts, calls });
  const config = { citationDownloadHosts: ['example.invalid'] };

  // Build the index the ordinary way: three documents, three reads.
  const built = await ingestGrantedRoots({ service, dataDir, config, now: () => CLOCK });
  assert.equal(built.results.length, 1);
  assert.equal(built.results[0].rootId, ROOT_ID);
  assert.equal(built.results[0].result.documents, 3);
  assert.deepEqual(calls.read.map((entry) => entry.id), ['8101', '8102', '8103']);

  const reader = await openKnowledgeIndexForRoot({ root: ROOT_ID, dataDir, space: SPACE, now: () => CLOCK });
  t.after(() => reader.close());
  assert.equal((await reader.search({ query: '雨季施工' })).length, 1);

  // The document changed while the provider revision did not: only a forced read can
  // notice, and that is what `mode:'full'` exists for.
  await writeFile(artifacts[8102], '乙第二版：液氮冷速标定完成。\n', 'utf8');

  // --- an incremental path run: the named file only, and it is unchanged -----------
  const listBefore = calls.list.length;
  const readBefore = calls.read.length;
  const partial = await ingestGrantedRoots({ service, dataDir, config, now: () => CLOCK, paths: [pathB] });
  assert.equal(partial.results.length, 1, '一个目录一个抓取回执');
  assert.equal(partial.results[0].result.documents, 1, '只处理被点名的那个文件，而不是整棵树');
  assert.equal(partial.results[0].result.skipped.unchanged, 1, '未变就跳过仍是默认行为');
  assert.equal(calls.read.length, readBefore, '未 force 时不得重新下载');
  // The walk started at the directory the index resolved, so the space root was never
  // listed: that is the whole point of resolving a path before crawling.
  const listed = calls.list.slice(listBefore).map((entry) => entry.parentId);
  assert.equal(listed.includes(GROUP), false, `走查必须从目录开始，实际列出了：${JSON.stringify(listed)}`);
  assert.ok(listed.includes('8100'));

  // --- the forced path run: the same file, re-read and rewritten -------------------
  const forced = await ingestGrantedRoots({ service, dataDir, config, now: () => CLOCK, paths: [pathB], force: true });
  assert.equal(forced.results[0].result.documents, 1);
  assert.equal(forced.results[0].result.skipped.unchanged, 0, 'force 不得把目标文件算成 unchanged');
  assert.deepEqual(calls.read.slice(readBefore).map((entry) => entry.id), ['8102'],
    'force 只重读点名的那一份，丙.txt 一次都不碰');
  assert.equal((await reader.search({ query: '液氮冷速' })).length, 1, '新正文必须可搜');
  assert.deepEqual(await reader.search({ query: '雨季施工' }), [], '旧正文必须被重写掉');

  // --- a path the index does not know is the named refusal ------------------------
  await assert.rejects(
    () => ingestGrantedRoots({
      service,
      dataDir,
      config,
      now: () => CLOCK,
      paths: ['群组空间\\研发\\不存在.txt', '群组空间\\研发\\也不存在.txt'],
    }),
    (error) => {
      assert.equal(error.code, 'KB_INDEX_PATH_UNKNOWN');
      assert.equal(error.reason, 'paths-unknown-to-local-index');
      assert.equal(error.details.count, 2);
      assert.equal(error.message.includes('不存在.txt'), true, '消息必须能让调用方认出自己的输入');
      for (const leak of [ROOT_ID, 'group-disk-', '8102', 'appFileId']) {
        assert.equal(error.message.includes(leak), false, `消息不得携带 ${leak}`);
      }
      return true;
    },
  );
  // A refused run crawled nothing: the refusal is decided before the first request.
  assert.equal(calls.read.length, readBefore + 1);

  // --- paths + rootIds: the paths decide the files, rootIds still decides the space
  const narrowed = await ingestGrantedRoots({
    service,
    dataDir,
    config,
    now: () => CLOCK,
    paths: [pathC],
    rootIds: [ROOT_ID],
    force: true,
  });
  assert.equal(narrowed.results[0].result.documents, 1);
  assert.equal(narrowed.results[0].rootId, ROOT_ID);

  // A rootIds list that excludes the granted root is a refusal, not a silent path run
  // against a space the caller did not name.
  await assert.rejects(
    () => ingestGrantedRoots({ service, dataDir, config, now: () => CLOCK, paths: [pathC], rootIds: ['group-disk-999999'] }),
    (error) => {
      assert.equal(error.code, 'SCOPE_NOT_GRANTED');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Case 9: a body hit carries the directory a cloud-disk read has to open it by.
// ---------------------------------------------------------------------------

test('正文命中的 doc 带上所在目录 dirId：根目录是 groupId，子目录是子目录 id', async (t) => {
  const dataDir = await tempDataDir('dirid-');
  const { service } = await openService(t, {
    dataDir,
    layout: {
      [GROUP]: [
        diskItem({ id: '9101', name: '根目录.txt' }),
        diskDirectory({ id: '9100', name: '研发' }),
      ],
      '9100': [diskItem({ id: '9102', name: '子目录.txt' })],
    },
    files: {
      '9101': { text: '根目录正文：台风路径复盘。' },
      '9102': { text: '子目录正文：雨季施工安排。' },
    },
  });
  assert.equal((await service.ingest()).documents, 2);

  const rootHit = (await service.search({ query: '台风路径' }))[0];
  // A root-level file's directory is the space id itself, not "no directory": that
  // is the id the provider's own listing was made under.
  assert.equal(rootHit.dirId, GROUP);

  const nestedHit = (await service.search({ query: '雨季施工' }))[0];
  // This is the id `#readGroupDiskKnowledge` needs (`resource.dirId`). Without it the
  // read falls back to the Grant's directory and a nested file answers
  // RESOURCE_NOT_FOUND — searchable and unopenable.
  assert.equal(nestedHit.dirId, '9100');
  assert.equal(nestedHit.documentId, '9102');
});

// ---------------------------------------------------------------------------
// Case 10: a chunked build advances instead of re-counting the same prefix.
// ---------------------------------------------------------------------------

test('chunk 续跑：每次从已入库数为基线前进，第二轮必须覆盖到第 3 个文件', async (t) => {
  const dataDir = await tempDataDir('chunk-');
  const layout = {
    [GROUP]: [
      diskItem({ id: '9201', name: '甲.txt' }),
      diskItem({ id: '9202', name: '乙.md' }),
      diskItem({ id: '9203', name: '丙.csv' }),
    ],
  };
  const files = {
    '9201': { text: '第一份：索引管线的第一次入库。' },
    '9202': { text: '第二份：抽取失败的隔离。' },
    '9203': { text: '第三份：双水位的边界。' },
  };
  const { service, reader } = await openService(t, { dataDir, layout, files });
  const readIds = () => reader.calls.map((call) => call.appFileId);

  // First chunk: the file level is `0 + 2`, so the run stops with the third file
  // never read. This is the state that used to be permanent — the next run would
  // count the same two documents as unchanged, hit the level again and break.
  const first = await service.ingest({ chunk: 2 });
  assert.equal(first.documents, 2);
  assert.equal(first.truncated, true);
  assert.equal(first.stopReason, 'max-files');
  assert.deepEqual(readIds(), ['9201', '9202']);

  // Second chunk: the baseline is the two rows already stored, so the level is 4 and
  // the walk reaches file 3. `documents` is coverage (2 unchanged + 1 new), not the
  // work this call did — that is why it may exceed the chunk.
  const second = await service.ingest({ chunk: 2 });
  assert.equal(second.documents, 3, '第二轮必须覆盖到第 3 个文件');
  assert.deepEqual(second.skipped, { unsupported: 0, tooLarge: 0, unchanged: 2 });
  assert.equal(second.truncated, false, '语料已经走完，不再截断');
  assert.equal(second.bytesRead > 0, true, '新文件是真的被读了');
  assert.deepEqual(readIds(), ['9201', '9202', '9203'], '续跑只下载那个新文件');

  // The advance is monotonic: a third chunk finds everything unchanged and reads
  // nothing, and the whole corpus is searchable.
  const third = await service.ingest({ chunk: 2 });
  assert.equal(third.documents, 3);
  assert.deepEqual(third.skipped, { unsupported: 0, tooLarge: 0, unchanged: 3 });
  assert.equal(third.bytesRead, 0);
  assert.equal(readIds().length, 3);
  assert.equal((await service.search({ query: '双水位' })).length, 1);
});

// ---------------------------------------------------------------------------
// Case 11: an out-of-range chunk is refused, never clamped.
// ---------------------------------------------------------------------------

test('chunk 非法值具名拒绝：不夹紧、不建库、不读文件', async (t) => {
  const dataDir = await tempDataDir('chunk-invalid-');
  const { service, reader } = await openService(t, {
    dataDir,
    layout: { [GROUP]: [diskItem({ id: '9301', name: '甲.txt' })] },
    files: { '9301': { text: '正文：退火温度曲线。' } },
  });

  for (const chunk of [0, -1, 501, 2.5, '2', Number.NaN, {}]) {
    await assert.rejects(
      () => service.ingest({ chunk }),
      (error) => {
        assert.equal(error.code, 'KB_INDEX_SERVICE_INVALID_ARGUMENT', `chunk ${String(chunk)} 必须被拒绝`);
        assert.equal(error.reason, 'invalid-chunk');
        return true;
      },
    );
  }
  // A refused argument has no side effects: no index file to be mistaken for "built
  // but empty", and not one byte downloaded.
  assert.equal(existsSync(join(dataDir, 'kb-index')), false);
  assert.equal(reader.calls.length, 0);

  // The bounds themselves are legitimate, and each call still advances from what the
  // index holds — `chunk: 1` over one file is one document, not a truncation.
  const run = await service.ingest({ chunk: 1 });
  assert.equal(run.documents, 1);
  assert.equal(run.truncated, false);
  assert.equal((await service.search({ query: '退火温度' })).length, 1);
});
