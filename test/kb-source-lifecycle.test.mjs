import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { installKbTools } from '../src/index.mjs';
import { createEcpanCloudManagement } from '../src/cloud/management.mjs';
import { removeDir, tempDir } from './helpers.mjs';

/**
 * 知识库**来源**的生命周期 —— Grant 后台化之后唯一真正重要的安全断言。
 *
 * 产品上用户只说"加一个知识库来源 / 删掉它"，看不到 Grant。安全上这两句话必须等价于
 * "建一张可审计的授权 / 把那张授权撤掉"，而且撤掉那一刻起，**之前发出去的引用句柄立刻作废**。
 *
 * 为什么必须是端到端：单测能证明 `sourcesRemove` 调了 revoke，也能证明 `kb_read` 遇到停用的
 * Grant 会拒；但"用户删了来源 → 旧 citationId 读不到 → 且一次 provider 调用都没发生"是两者的
 * 接缝——那正是这条边界真正成立的地方，也是拆开测最容易漏的地方。
 */

const SECRET = 'source-lifecycle-secret-0123456789abcdef';
const GROUP_ID = '750780';
const DIR_ID = 'dir-root';
// 空间根来源的 rootId 是 `group-disk-<groupId>`（**不带** dirId）；文件自己的目录在
// 命中的 `dirId` 里。这两者混为一谈会让 citation 的授权复核对不上根而误答
// SCOPE_NOT_GRANTED —— 正是这个测试第一次跑出来的失败。
const ROOT_ID = `group-disk-${GROUP_ID}`;
const APP_FILE_ID = '9001';
const MD5 = 'd41d8cd98f00b204e9800998ecf8427e';
const FILE_NAME = '2027年度规划说明书.txt';
const FILE_PATH = '群组空间/研发/2027年度规划说明书.txt';
const BODY_WORD = '量子退火';
const BODY_TEXT = `2027 年度规划（内部稿）\n\n第三章 技术路线：评估${BODY_WORD}在调度算法中的可行性。\n`;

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

function createFakeHost() {
  const tools = createFakeToolRegistry();
  const enabled = { value: true };
  const projection = {
    stateOf: () => ({ enabled: enabled.value, rulesVersion: 1, settledSeq: 0, pending: Object.create(null) }),
  };
  return {
    tools,
    projection,
    get: () => undefined,
    provide: () => undefined,
    logger: { warn() {}, info() {}, error() {} },
    agents: { list: () => [] },
    on: () => () => undefined,
  };
}

function execFor() {
  return { agent: { id: 'session-source', session: { id: 'session-source' } } };
}

async function callTool(ctx, name, args) {
  const definition = ctx.tools.registered.get(name);
  assert.ok(definition, `${name} must be registered`);
  return definition.execute(args, execFor());
}

/**
 * 一个有状态的 cloud facade double：grants 是带 revision 的内存存储，settings 是会被整份
 * 替换的配置文档。只有"真会变状态"的替身才能验出删来源到底改了哪两处。
 */
function createStatefulService({ artifactPath }) {
  const account = { providerId: 'bot-1', cloudSubject: 'user-1', accountEpoch: 7, ready: true };
  const grants = new Map();
  const calls = { read: [], search: [], settings: [] };
  let revision = 0;
  // 故意从空白名单开始：来源 API 必须自己把空间授权补上。
  let config = {
    enabled: true,
    domains: { drive: true, groups: true, collaboration: true, knowledge: true },
    personal: { mode: 'directOnly' },
    groups: { authorizedGroupIds: [] },
    groupDisks: { authorizedSpaceIds: [] },
  };
  const service = {
    _internals: { ready: Promise.resolve(), connection: null },
    async account() { return { ...account }; },
    settings: {
      get: () => structuredClone(config),
      list: () => [{ providerId: 'bot-1', ...structuredClone(config) }],
      async set(_providerId, next) {
        calls.settings.push(structuredClone(next));
        config = structuredClone(next);
        return structuredClone(next);
      },
    },
    grants: {
      list: () => [...grants.values()].map((grant) => structuredClone(grant)),
      get: (grantId) => (grants.has(grantId) ? structuredClone(grants.get(grantId)) : null),
      async create(draft) {
        revision += 1;
        const grant = {
          ...structuredClone(draft),
          grantId: `grant-${revision}`,
          revision,
          providerId: 'bot-1',
          cloudSubject: account.cloudSubject,
          accountEpoch: account.accountEpoch,
        };
        grants.set(grant.grantId, grant);
        return structuredClone(grant);
      },
      async update(grantId, patch, { expectedRevision } = {}) {
        const current = grants.get(grantId);
        assert.ok(current, `update on an unknown grant: ${grantId}`);
        assert.equal(current.revision, expectedRevision, 'update must carry the current revision');
        revision += 1;
        const next = { ...current, ...structuredClone(patch), revision };
        grants.set(grantId, next);
        return structuredClone(next);
      },
      async revoke(grantId, { expectedRevision } = {}) {
        const current = grants.get(grantId);
        assert.ok(current, `revoke on an unknown grant: ${grantId}`);
        assert.equal(current.revision, expectedRevision, 'revoke must carry the current revision');
        revision += 1;
        const next = { ...current, enabled: false, revision };
        grants.set(grantId, next);
        return structuredClone(next);
      },
      async confirm() {
        // `sourcesAdd` 只服务新建的来源；需要账号确认的是历史迁移的旧 Grant。
        throw new Error('sourcesAdd must not need account confirmation');
      },
    },
    transport: { fn: () => { throw new Error('no transport is needed for this lifecycle test'); } },
    knowledge: {
      async search(call, input) {
        calls.search.push({ call, input });
        // 元数据这一路是唯一会铸 citationId 的：给它一条同文档命中，让句柄真实存在。
        return {
          data: {
            items: [{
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
            roots: [{ rootId: ROOT_ID }],
          },
          coverage: { complete: 'unknown', scannedCount: 1 },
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
  return {
    service,
    calls,
    grants,
    account,
    configOf: () => structuredClone(config),
  };
}

test('加来源→检索→删来源→旧 citationId 立刻失效且 provider 0 调用', async (t) => {
  const dataDir = await tempDir('e2e-source-lifecycle-');
  const artifactPath = join(dataDir, 'leased-body.txt');
  await writeFile(artifactPath, BODY_TEXT, 'utf8');
  t.after(async () => { await removeDir(dataDir); });

  const state = createStatefulService({ artifactPath });
  const management = createEcpanCloudManagement(state.service);

  // 1) 用户"添加一个知识库来源" —— 一次调用完成白名单 + 建 Grant + 启用。
  const added = await management.sourcesAdd('bot-1', { spaceId: GROUP_ID });
  assert.equal(added.created, true, 'the first source must create its own Grant');
  assert.equal(added.spaceId, GROUP_ID);
  assert.equal(added.dirId, null, 'no dirId means the space root');
  assert.equal(state.grants.get(added.grantId).enabled, true, 'the Grant behind a source must be enabled');
  assert.deepEqual(state.configOf().groupDisks.authorizedSpaceIds, [GROUP_ID],
    'adding a source must also authorize the cloud-disk space');
  assert.deepEqual(state.configOf().groups.authorizedGroupIds, [],
    'IM groups are a different namespace and must stay untouched');

  // 2) 同坐标再加一次是幂等的：不长出第二张 Grant，也不再写配置。
  const settingsWritesAfterFirst = state.calls.settings.length;
  const again = await management.sourcesAdd('bot-1', { spaceId: GROUP_ID });
  assert.equal(again.created, false);
  assert.equal(again.grantId, added.grantId);
  assert.equal(state.calls.settings.length, settingsWritesAfterFirst, 'an idempotent add must not rewrite config');

  // 3) 来源存在时，检索能拿到句柄，句柄能读正文。
  const ctx = createFakeHost();
  const installed = installKbTools({
    ctx,
    service: state.service,
    config: { dataDir, citationSecret: SECRET, citationDownloadHosts: ['files.example.test'] },
    projectionHandle: ctx.projection,
    dataDir,
  });
  t.after(() => installed.dispose());

  const found = await callTool(ctx, 'kb_search', { query: BODY_WORD, limit: 5 });
  const citationId = found.hits?.[0]?.citationId;
  assert.equal(typeof citationId, 'string', 'the host mints a handle for the card');

  const readOnce = await callTool(ctx, 'kb_read', { citationId });
  assert.ok(readOnce.text.includes(BODY_WORD), 'the handle works while the source exists');
  const readsAfterSuccess = state.calls.read.length;

  // 4) 用户点"删除来源" —— 对他来说只是删掉一个来源。
  const removed = await management.sourcesRemove('bot-1', added.sourceId);
  assert.equal(removed.removed, true);
  assert.equal(state.grants.get(added.grantId).enabled, false,
    'the Grant row stays for audit but stops being enabled');
  assert.deepEqual(state.configOf().groupDisks.authorizedSpaceIds, [],
    'the space stops being authorized once no source uses it');

  // 5) 安全边界：删除之前发出去的句柄，从这一刻起必须被拒，且一次 provider 调用都不发生。
  await assert.rejects(
    () => callTool(ctx, 'kb_read', { citationId }),
    (error) => error?.code === 'GRANT_DISABLED',
    'a removed source must fail its old handle by name',
  );
  assert.equal(state.calls.read.length, readsAfterSuccess, 'a refused read must not reach the provider');

  // 6) 重新加同一个空间得到的是**新** Grant：旧行绝不复活，所以旧句柄仍然无效。
  const readded = await management.sourcesAdd('bot-1', { spaceId: GROUP_ID });
  assert.equal(readded.created, true, 're-adding creates a new Grant instead of reviving the revoked one');
  assert.notEqual(readded.grantId, added.grantId);
  await assert.rejects(
    () => callTool(ctx, 'kb_read', { citationId }),
    (error) => error?.code === 'GRANT_DISABLED',
    'the old handle must stay dead even after the space is added again',
  );
});
