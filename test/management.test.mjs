import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudAuditLog } from '../src/cloud/audit.mjs';
import { CloudConfigStore } from '../src/cloud/config.mjs';
import { CloudConnection } from '../src/cloud/connection.mjs';
import { CloudGrantStore } from '../src/cloud/grants.mjs';
import { groupDiskSpaceListBody } from '../src/cloud/group-disk-lister.mjs';
import { createEcpanCloudManagement } from '../src/cloud/management.mjs';
import { createEcpanCloudService } from '../src/cloud/service.mjs';
import { TransportRegistry } from '../src/cloud/transport.mjs';
import { createFakeChannel, createFakeClient, createFakeTransport, removeDir, tempDir } from './helpers.mjs';

function bot(id = 'bot-1', accountId = 'u-alpha', channel = createFakeChannel({ accountId })) {
  return {
    botId: id,
    satoriId: `satori-${id}`,
    identity: { accountId, displayName: accountId === 'u-alpha' ? 'Account A' : 'Account B' },
    channel,
    ready: true,
  };
}

function draft(overrides = {}) {
  return {
    callerId: 'iface:test',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
    enabled: false,
    ...overrides,
  };
}

async function fixture(t, {
  client = createFakeClient({ bots: [bot()] }),
  prefix = 'management-',
  transport = new TransportRegistry(() => createFakeTransport()),
} = {}) {
  const dir = await tempDir(prefix);
  const epochStore = new AccountEpochStore({ dataDir: dir });
  const configStore = new CloudConfigStore({ dataDir: dir });
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([epochStore.load(), configStore.load(), grantStore.load(), auditLog.load()]);
  const connection = new CloudConnection({ client, epochStore });
  const service = createEcpanCloudService({
    connection, configStore, grantStore, auditLog,
    transport,
    logger: { warn() {}, info() {} },
  });
  const management = createEcpanCloudManagement(service);
  t.after(async () => { await service.close(); await removeDir(dir); });
  return { dir, client, service, management, configStore, grantStore, auditLog, epochStore };
}

async function insertLegacy(grantStore, overrides = {}) {
  await grantStore.mutate((document) => {
    document.grants.push({
      grantId: 'grant_legacy', callerId: 'iface:legacy', providerId: 'ecpan_old', botId: 'ecpan_old',
      cloudSubject: null, accountEpoch: 1, scopes: ['drive.read'],
      resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }], revision: 1,
      expiresAt: null, notBefore: null, enabled: false, migrationState: 'needs-account-confirmation',
      ...overrides,
    });
    return { write: true, value: undefined };
  });
}

test('管理 status 合并在线、历史配置与旧 Grant 的 provider，不猜测当前账号', async (t) => {
  const { management, configStore, grantStore } = await fixture(t);
  await configStore.save('bot-stored', { enabled: false });
  await insertLegacy(grantStore);
  const status = management.status();
  assert.deepEqual(status.providers, [
    { providerId: 'bot-1', connected: true, ready: true },
    { providerId: 'bot-stored', connected: false, ready: false },
    { providerId: 'ecpan_old', connected: false, ready: false },
  ]);
});

test('settingsGet 返回账号就绪信息、配置与旧 Grant，账号别名保持一致', async (t) => {
  const { management, grantStore } = await fixture(t);
  await insertLegacy(grantStore);
  const snapshot = await management.settingsGet('bot-1');
  assert.equal(snapshot.account.ready, true);
  assert.equal(snapshot.account.cloudSubject, 'u-alpha');
  assert.equal(snapshot.account.accountEpoch, 1);
  assert.equal(snapshot.account.accountGeneration, 1);
  assert.equal(snapshot.config.enabled, false);
  assert.equal(snapshot.grants[0].grantId, 'grant_legacy');
});

test('settingsSet 由 Host 归一化 g 前缀并持久化完整配置', async (t) => {
  const { management } = await fixture(t);
  const snapshot = await management.settingsSet('bot-1', {
    enabled: true,
    domains: { drive: true, groups: true },
    personal: { mode: 'directOnly' },
    groups: { authorizedGroupIds: ['g123', '123', 'g456'] },
  });
  assert.equal(snapshot.config.enabled, true);
  assert.deepEqual(snapshot.config.groups.authorizedGroupIds, ['123', '456']);
  assert.deepEqual((await management.settingsGet('bot-1')).config, snapshot.config);
});

test('账号未就绪时 settingsSet 拒绝且不改文件', async (t) => {
  const client = createFakeClient({ bots: [] });
  const { management, configStore } = await fixture(t, { client, prefix: 'management-offline-' });
  await assert.rejects(() => management.settingsSet('bot-1', { enabled: true }),
    (error) => error.code === 'ecpan-cloud-unavailable');
  assert.equal(configStore.get('bot-1').enabled, false);
  const snapshot = await management.settingsGet('bot-1');
  assert.equal(snapshot.account.ready, false);
  assert.equal(snapshot.account.error.code, 'ecpan-cloud-unavailable');
});

test('grantsCreate 强制先停用，身份完全来自当前连接', async (t) => {
  const { management } = await fixture(t);
  const grant = await management.grantsCreate('bot-1', draft());
  assert.equal(grant.enabled, false);
  assert.equal(grant.providerId, 'bot-1');
  assert.equal(grant.cloudSubject, 'u-alpha');
  assert.equal(grant.accountEpoch, 1);
  await assert.rejects(() => management.grantsCreate('bot-1', draft({ enabled: true })),
    (error) => error.code === 'INVALID_GRANT');
});

test('grantsCreate 拒绝伪造身份、未知字段与不兼容 scope/resource', async (t) => {
  const { management } = await fixture(t);
  for (const value of [
    draft({ cloudSubject: 'u-attacker' }),
    draft({ providerId: 'bot-1' }),
    draft({ callerId: 'x', unexpected: true }),
    draft({ scopes: ['groups.read'] }),
  ]) {
    await assert.rejects(() => management.grantsCreate('bot-1', value));
  }
  assert.equal(management.grantsList.length >= 0, true);
  assert.deepEqual((await management.grantsList('bot-1')).grants, []);
});

test('grantsUpdate 的 patch 白名单不能被 Remote 身份字段绕过', async (t) => {
  const { management, grantStore } = await fixture(t);
  const grant = await management.grantsCreate('bot-1', draft());
  await assert.rejects(
    () => management.grantsUpdate('bot-1', grant.grantId, { cloudSubject: 'u-attacker' }, 1),
    (error) => error.code === 'ecpan-cloud-grant-identity-immutable',
  );
  assert.equal(grantStore.getGrant(grant.grantId).cloudSubject, 'u-alpha');
  assert.equal(grantStore.getGrant(grant.grantId).revision, 1);
});

test('grantsUpdate 与 grantsRevoke 都强制 expectedRevision，失败不写不改次数', async (t) => {
  const { management, grantStore } = await fixture(t);
  const grant = await management.grantsCreate('bot-1', draft());
  await management.grantsUpdate('bot-1', grant.grantId, { expiresAt: '2030-01-01T00:00:00.000Z' }, 1);
  await assert.rejects(() => management.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 1),
    (error) => error.code === 'GRANT_REVISION_MISMATCH');
  await assert.rejects(() => management.grantsRevoke('bot-1', grant.grantId, 1),
    (error) => error.code === 'GRANT_REVISION_MISMATCH');
  assert.equal(grantStore.getGrant(grant.grantId).revision, 2);
  assert.equal(grantStore.getGrant(grant.grantId).enabled, false);
});

test('跨 provider 的更新、启用与撤权均拒绝，原 Grant 不变', async (t) => {
  const client = createFakeClient({ bots: [bot('bot-1'), bot('bot-2')] });
  const { management, grantStore } = await fixture(t, { client, prefix: 'management-provider-' });
  const grant = await management.grantsCreate('bot-2', draft());
  await assert.rejects(() => management.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 1),
    (error) => error.code === 'GRANT_PROVIDER_MISMATCH');
  await assert.rejects(() => management.grantsRevoke('bot-1', grant.grantId, 1),
    (error) => error.code === 'GRANT_PROVIDER_MISMATCH');
  assert.equal(grantStore.getGrant(grant.grantId).providerId, 'bot-2');
  assert.equal(grantStore.getGrant(grant.grantId).enabled, false);
  assert.equal(grantStore.getGrant(grant.grantId).revision, 1);
});

test('A→B→A 后 Remote 不能编辑或启用旧 Grant，但始终能撤权', async (t) => {
  const client = createFakeClient({ bots: [bot()] });
  const { management, grantStore } = await fixture(t, { client, prefix: 'management-aba-' });
  const grant = await management.grantsCreate('bot-1', draft());
  client.setBot('bot-1', {
    identity: { accountId: 'u-beta', displayName: 'Account B' },
    channel: createFakeChannel({ accountId: 'u-beta' }),
  });
  await management.account('bot-1');
  client.setBot('bot-1', {
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel: createFakeChannel({ accountId: 'u-alpha' }),
  });
  await assert.rejects(() => management.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 1),
    (error) => error.code === 'GRANT_ACCOUNT_CHANGED' && error.reason === 'account-epoch-changed');
  await assert.rejects(() => management.grantsUpdate('bot-1', grant.grantId, { expiresAt: null }, 1),
    (error) => error.code === 'GRANT_ACCOUNT_CHANGED');
  const revoked = await management.grantsRevoke('bot-1', grant.grantId, 1);
  assert.equal(revoked.enabled, false);
  assert.equal(grantStore.getGrant(grant.grantId).accountEpoch, 1);
});

test('旧 Grant 不能用普通 update 回填或启用，只能 confirm 当前账号', async (t) => {
  const { management, grantStore } = await fixture(t);
  await insertLegacy(grantStore, { providerId: 'bot-1', botId: 'bot-1' });
  await assert.rejects(() => management.grantsUpdate('bot-1', 'grant_legacy', { enabled: true }, 1),
    (error) => error.code === 'ecpan-cloud-grant-identity-immutable' && error.reason === 'confirmation-required');
  assert.equal(grantStore.getGrant('grant_legacy').cloudSubject, null);
  const confirmed = await management.grantsConfirm('bot-1', 'grant_legacy', 1, false);
  assert.equal(confirmed.grant.enabled, true);
  assert.equal(confirmed.grant.cloudSubject, 'u-alpha');
  assert.equal(confirmed.grant.accountEpoch, 1);
  assert.equal(confirmed.providerMapping, null);
});

test('旧 Grant 跨 provider 默认拒绝，显式映射后写 PROVIDER_MAPPED 审计', async (t) => {
  const { management, grantStore, auditLog } = await fixture(t);
  await insertLegacy(grantStore);
  await assert.rejects(() => management.grantsConfirm('bot-1', 'grant_legacy', 1, false),
    (error) => error.code === 'GRANT_PROVIDER_IMMUTABLE' && error.reason === 'provider-mapping-required');
  assert.equal(grantStore.getGrant('grant_legacy').providerId, 'ecpan_old');
  const result = await management.grantsConfirm('bot-1', 'grant_legacy', 1, true);
  assert.deepEqual(result.providerMapping, { from: 'ecpan_old', to: 'bot-1' });
  const audit = auditLog.list().find((entry) => entry.providerCode === 'PROVIDER_MAPPED');
  assert.equal(audit.action, 'grants.confirm');
  assert.match(audit.resourceId, /providerFrom=ecpan_old/u);
  assert.match(audit.resourceId, /providerTo=bot-1/u);
});

test('已绑定 Grant 即使 allowProviderMapping=true 也不能跨 provider 确认', async (t) => {
  const client = createFakeClient({ bots: [bot('bot-1'), bot('bot-2')] });
  const { management, grantStore } = await fixture(t, { client, prefix: 'management-rebind-' });
  const grant = await management.grantsCreate('bot-2', draft());
  await assert.rejects(() => management.grantsConfirm('bot-1', grant.grantId, 1, true),
    (error) => error.code === 'GRANT_PROVIDER_IMMUTABLE' && error.reason === 'provider-rebind-forbidden');
  assert.equal(grantStore.getGrant(grant.grantId).providerId, 'bot-2');
  assert.equal(grantStore.getGrant(grant.grantId).enabled, false);
});

test('过期 Grant 不能直接启用，可先修正有效期再按新 revision 启用', async (t) => {
  const { management } = await fixture(t);
  const grant = await management.grantsCreate('bot-1', draft({ expiresAt: '2020-01-01T00:00:00.000Z' }));
  await assert.rejects(() => management.grantsUpdate('bot-1', grant.grantId, { enabled: true }, 1),
    (error) => error.code === 'GRANT_EXPIRED');
  const extended = await management.grantsUpdate('bot-1', grant.grantId, {
    expiresAt: '2035-01-01T00:00:00.000Z',
  }, 1);
  const enabled = await management.grantsUpdate('bot-1', grant.grantId, { enabled: true }, extended.revision);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.revision, 3);
});

test('账号离线时撤权仍可用，revision 仍增加', async (t) => {
  const client = createFakeClient({ bots: [bot()] });
  const { management } = await fixture(t, { client, prefix: 'management-offline-revoke-' });
  const created = await management.grantsCreate('bot-1', draft());
  await management.grantsUpdate('bot-1', created.grantId, { enabled: true }, 1);
  client.setBot('bot-1', { ready: false });
  const revoked = await management.grantsRevoke('bot-1', created.grantId, 2);
  assert.equal(revoked.enabled, false);
  assert.equal(revoked.revision, 3);
});

test('群搜索与解析走共享 channel，只返回白名单字段且不接管生命周期', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  channel.searchGroups = async (keyword) => ({
    groups: [{ groupId: 123, name: `研发-${keyword}`, memberCount: 8, secret: 'not-public' }],
    hasMore: false,
  });
  channel.groupInfo = async (id) => ({ groupId: id, name: `群-${id}`, token: 'not-public' });
  const client = createFakeClient({ bots: [bot('bot-1', 'u-alpha', channel)] });
  const { management } = await fixture(t, { client, prefix: 'management-groups-' });
  const found = await management.groupsSearch('bot-1', '云');
  assert.deepEqual(found.items[0], {
    userId: '123', groupId: '123', kind: 'group', name: '研发-云', memberCount: 8,
    label: '研发-云', base: '研发-云', deptName: '8 人',
  });
  assert.equal('secret' in found.items[0], false);
  const resolved = await management.groupsResolve('bot-1', ['123']);
  assert.equal(resolved[0].name, '群-123');
  assert.equal('token' in resolved[0], false);
  assert.deepEqual(client.forbidden, []);
  assert.deepEqual(channel.forbidden, []);
});

test('缺群搜索方法时具名失败，不伪造空搜索结果', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  delete channel.searchGroups;
  const client = createFakeClient({ bots: [bot('bot-1', 'u-alpha', channel)] });
  const { management } = await fixture(t, { client, prefix: 'management-group-missing-' });
  await assert.rejects(() => management.groupsSearch('bot-1', '研发'),
    (error) => error.code === 'ecpan-cloud-transport-unavailable' && error.reason === 'channel-method-missing');
});

test('群搜索响应形状非法时具名失败，不伪造 hasMore=false 的空成功', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  channel.searchGroups = async () => ({ groups: 'not-an-array', hasMore: false });
  const client = createFakeClient({ bots: [bot('bot-1', 'u-alpha', channel)] });
  const { management } = await fixture(t, { client, prefix: 'management-group-invalid-' });
  await assert.rejects(() => management.groupsSearch('bot-1', '研发'),
    (error) => error.code === 'UPSTREAM_REJECTED' && error.reason === 'invalid-directory-response');
});

/**
 * 面板「按名字选云盘群组空间」的数据源。
 *
 * 这一条要钉住的是三件在真实使用里会出事的事：
 * 1. 请求体必须是 `groupDiskSpaceListBody` 生成的实测形状（自己拼字段就是重演 P0 的
 *    `errors.findParentFolderNotExisted`）；
 * 2. 返回的只能是 `{spaceId, name}`——上游条目的 `createdByUsn` 与其它字段一律不出 Host；
 * 3. 一页只有 50 条而实测账号有 108 个空间，所以必须翻页，否则第 51 个之后永远选不到。
 */
test('groupDisksList 逐页枚举空间列表，只返回去重排序后的 {spaceId,name}', async (t) => {
  const requests = [];
  const pages = {
    1: {
      code: 'S_OK',
      var: {
        pageCount: 2,
        recordCount: 6,
        resultList: [
          { groupId: 750782, groupName: 'Beta 空间', createdByUsn: 10054994, groupToken: 'not-public' },
          { groupId: '750780', groupName: 'Alpha 空间', createdByUsn: 10054994 },
          // 非法条目：非数字 id、空名称、非对象。一条脏行不能让整个选择列表变成错误。
          { groupId: 'g123', groupName: 'IM 群 id 不是这里' },
          { groupId: 750783, groupName: '   ' },
          null,
          // 同一空间重复出现：保留第一条，列表里只出现一次。
          { groupId: 750780, groupName: 'Alpha 空间（重名）' },
        ],
      },
    },
    2: {
      code: 'S_OK',
      var: { pageCount: 2, recordCount: 6, resultList: [{ groupId: 750781, groupName: 'Gamma 空间' }] },
    },
  };
  const transport = new TransportRegistry(() => ({
    groupDisk: {
      list: async (input) => {
        requests.push(input);
        return pages[input.body.reqPage];
      },
    },
  }));
  const { management } = await fixture(t, { transport, prefix: 'management-spaces-' });

  const spaces = await management.groupDisksList('bot-1');
  assert.deepEqual(spaces, [
    { spaceId: '750780', name: 'Alpha 空间' },
    { spaceId: '750782', name: 'Beta 空间' },
    { spaceId: '750781', name: 'Gamma 空间' },
  ]);
  // 白名单字段：原始条目的 createdByUsn / groupToken 不得出现在返回值里。
  for (const space of spaces) assert.deepEqual(Object.keys(space), ['spaceId', 'name']);
  assert.equal(JSON.stringify(spaces).includes('createdByUsn'), false);
  assert.equal(JSON.stringify(spaces).includes('not-public'), false);

  // 请求体是实测形状，且第一页就是 brief 要求的 page 1 / pageSize 50。
  assert.equal(requests.length, 2, '108 个空间需要翻页；只读第一页会丢掉第 51 个之后的空间');
  assert.deepEqual(requests[0], {
    providerId: 'bot-1',
    body: groupDiskSpaceListBody({ page: 1, pageSize: 50 }),
  });
  assert.deepEqual(requests[1].body, groupDiskSpaceListBody({ page: 2, pageSize: 50 }));
});

test('groupDisksList 在上游非 S_OK 时具名失败，不返回空选择列表', async (t) => {
  const transport = new TransportRegistry(() => ({
    groupDisk: { list: async () => ({ code: 'errors.findParentFolderNotExisted', var: null }) },
  }));
  const { management } = await fixture(t, { transport, prefix: 'management-spaces-reject-' });
  await assert.rejects(() => management.groupDisksList('bot-1'),
    (error) => error.code === 'UPSTREAM_REJECTED' && error.reason === 'errors.findParentFolderNotExisted');
});

test('groupDisksList 在没有 groupDisk 传输时具名失败，不伪造空列表', async (t) => {
  const { management } = await fixture(t, { prefix: 'management-spaces-missing-' });
  await assert.rejects(() => management.groupDisksList('bot-1'),
    (error) => error.code === 'ecpan-cloud-transport-unavailable' && error.reason === 'transport-method-missing');
});

test('损坏的 Grant 存储在 settingsGet 具名失败，不能显示为空列表', async (t) => {
  const dir = await tempDir('management-corrupt-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, 'grants.json'), JSON.stringify({ version: 9, grants: [] }), 'utf8');
  const epochStore = new AccountEpochStore({ dataDir: dir });
  const configStore = new CloudConfigStore({ dataDir: dir });
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([epochStore.load(), configStore.load(), auditLog.load()]);
  const ready = grantStore.load().catch((error) => { throw error; });
  ready.catch(() => undefined);
  const service = createEcpanCloudService({
    connection: new CloudConnection({ client: createFakeClient({ bots: [bot()] }), epochStore }),
    configStore, grantStore, auditLog, transport: new TransportRegistry(() => null), ready,
  });
  const management = createEcpanCloudManagement(service);
  await assert.rejects(() => management.settingsGet('bot-1'),
    (error) => error.code === 'ecpan-cloud-grant-store-corrupt');
  await service.close();
});

/**
 * 「知识库来源」：用户只该看到"空间 + 可选目录"，Grant 是这一层后面的实现。
 *
 * 这几条钉住的是真会出事的地方：一次添加是否真的同时落地（白名单 + 建 Grant +
 * 启用）、同坐标重入会不会堆 Grant、两个数字命名空间会不会串、以及账号没就绪时
 * 是否**一个字节都不写**（最后一条是安全红线，不是健壮性修饰）。
 */
test('sourcesAdd 在空间未授权时写白名单并建启用 Grant，同坐标重入不新建', async (t) => {
  const { management, configStore, grantStore } = await fixture(t, { prefix: 'management-sources-' });
  const added = await management.sourcesAdd('bot-1', { spaceId: '750780' });
  assert.equal(added.created, true);
  assert.equal(added.spaceId, '750780');
  assert.equal(added.dirId, null);
  assert.equal(added.sourceId, added.grantId);

  assert.deepEqual(configStore.get('bot-1').groupDisks.authorizedSpaceIds, ['750780']);
  const grant = grantStore.getGrant(added.grantId);
  assert.equal(grant.callerId, 'iface:ecpan-cloud:kb');
  assert.equal(grant.providerId, 'bot-1');
  assert.equal(grant.cloudSubject, 'u-alpha');
  assert.equal(grant.accountEpoch, 1);
  assert.equal(grant.enabled, true);
  assert.deepEqual(grant.scopes, ['knowledge.read']);
  // 空间根以**省略键**表达（不是 `{dirId: null}`）：Grant 资源按逐键严格相等匹配，
  // 两种拼法会变成两个资源。
  assert.deepEqual(grant.resources, [{ kind: 'group-disk', groupId: '750780', diskType: 2 }]);

  const again = await management.sourcesAdd('bot-1', { spaceId: '750780' });
  assert.equal(again.created, false);
  assert.equal(again.grantId, added.grantId);
  assert.equal(grantStore.listGrants().length, 1);
  assert.deepEqual(configStore.get('bot-1').groupDisks.authorizedSpaceIds, ['750780']);

  // 同一空间的子目录是**另一个**来源；白名单里同一个空间只出现一次。
  const dirId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const dir = await management.sourcesAdd('bot-1', { spaceId: '750780', dirId });
  assert.equal(dir.created, true);
  assert.equal(dir.dirId, dirId);
  assert.deepEqual(grantStore.getGrant(dir.grantId).resources,
    [{ kind: 'group-disk', groupId: '750780', diskType: 2, dirId }]);
  assert.deepEqual(configStore.get('bot-1').groupDisks.authorizedSpaceIds, ['750780']);

  // 列表只投影用户需要的坐标与生效状态，Grant 的身份字段一个都不出现。
  assert.deepEqual(await management.sourcesList('bot-1'), [
    { sourceId: added.grantId, spaceId: '750780', dirId: null, enabled: true, grantId: added.grantId },
    { sourceId: dir.grantId, spaceId: '750780', dirId, enabled: true, grantId: dir.grantId },
  ]);
});

test('sourcesAdd 只动 groupDisks 白名单，不碰 groups.authorizedGroupIds 与全局开关', async (t) => {
  const { management, configStore } = await fixture(t, { prefix: 'management-sources-ns-' });
  await configStore.save('bot-1', {
    enabled: true,
    domains: { knowledge: true },
    groups: { authorizedGroupIds: ['123'] },
  });
  await management.sourcesAdd('bot-1', { spaceId: '750780' });
  const config = configStore.get('bot-1');
  // 两个命名空间都是数字串，但 IM 群 123 与云盘空间 750780 互不授权。
  assert.deepEqual(config.groups.authorizedGroupIds, ['123']);
  assert.deepEqual(config.groupDisks.authorizedSpaceIds, ['750780']);
  // 添加来源不替用户打开/关闭域开关：它只授权"这个空间"。
  assert.equal(config.enabled, true);
  assert.equal(config.domains.knowledge, true);
  assert.equal(config.domains.drive, false);
  assert.equal(config.domains.groups, false);
});

test('白名单被人工删掉后，再次 sourcesAdd 会补回授权而不再新建 Grant', async (t) => {
  const { management, configStore, grantStore } = await fixture(t, { prefix: 'management-sources-repair-' });
  const added = await management.sourcesAdd('bot-1', { spaceId: '750780' });
  await configStore.save('bot-1', { ...configStore.get('bot-1'), groupDisks: { authorizedSpaceIds: [] } });
  const repaired = await management.sourcesAdd('bot-1', { spaceId: '750780' });
  assert.equal(repaired.created, false);
  assert.equal(repaired.grantId, added.grantId);
  assert.deepEqual(configStore.get('bot-1').groupDisks.authorizedSpaceIds, ['750780']);
  assert.equal(grantStore.listGrants().length, 1);
});

test('sourcesRemove 撤 Grant；该空间再无来源时移除白名单，仍在用时保留', async (t) => {
  const { management, configStore, grantStore } = await fixture(t, { prefix: 'management-sources-remove-' });
  const root = await management.sourcesAdd('bot-1', { spaceId: '750780' });
  const dir = await management.sourcesAdd('bot-1', { spaceId: '750780', dirId: 'abc123' });

  const first = await management.sourcesRemove('bot-1', root.sourceId);
  assert.deepEqual(first, {
    removed: true, spaceId: '750780', dirId: null, spaceUnlisted: false, grantId: root.grantId,
  });
  assert.equal(grantStore.getGrant(root.grantId).enabled, false);
  assert.deepEqual(configStore.get('bot-1').groupDisks.authorizedSpaceIds, ['750780'],
    '同一空间还有另一个来源在用，白名单不能收');

  const second = await management.sourcesRemove('bot-1', dir.sourceId);
  assert.equal(second.spaceUnlisted, true);
  assert.equal(grantStore.getGrant(dir.grantId).enabled, false);
  assert.deepEqual(configStore.get('bot-1').groupDisks.authorizedSpaceIds, []);

  // "撤销"是停用而不是删除行：两张 Grant 仍在（审计与迁移都依赖它们可见）……
  assert.equal(grantStore.listGrants().length, 2);
  // ……但它们已经不是"来源"了：列表必须让撤掉的来源消失，而不是留两行"未启用"。
  assert.deepEqual(await management.sourcesList('bot-1'), []);
});

test('sourcesRemove 只撤本插件创建的来源，陌生 Grant 与未知 id 具名拒绝且不写', async (t) => {
  const { management, configStore, grantStore } = await fixture(t, { prefix: 'management-sources-foreign-' });
  const foreign = await management.grantsCreate('bot-1', {
    callerId: 'iface:test',
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-disk', groupId: '750780', diskType: 2 }],
  });
  await assert.rejects(() => management.sourcesRemove('bot-1', foreign.grantId),
    (error) => error.code === 'RESOURCE_NOT_FOUND' && error.reason === 'not-a-knowledge-source');
  await assert.rejects(() => management.sourcesRemove('bot-1', 'grant_missing'),
    (error) => error.code === 'RESOURCE_NOT_FOUND' && error.reason === 'source-not-found');
  await assert.rejects(() => management.sourcesRemove('bot-1', '*'),
    (error) => error.code === 'INVALID_ARGUMENT');
  assert.equal(grantStore.getGrant(foreign.grantId).revision, 1);
  assert.equal(grantStore.getGrant(foreign.grantId).enabled, false);
  assert.deepEqual(configStore.list(), []);
});

test('账号未就绪时 sourcesList/sourcesAdd/sourcesRemove 拒绝，且两个 store 都没变', async (t) => {
  const client = createFakeClient({ bots: [] });
  const { management, configStore, grantStore } = await fixture(t, {
    client, prefix: 'management-sources-offline-',
  });
  await assert.rejects(() => management.sourcesList('bot-1'),
    (error) => error.code === 'ecpan-cloud-unavailable');
  await assert.rejects(() => management.sourcesAdd('bot-1', { spaceId: '750780' }),
    (error) => error.code === 'ecpan-cloud-unavailable');
  await assert.rejects(() => management.sourcesRemove('bot-1', 'grant_any'),
    (error) => error.code === 'ecpan-cloud-unavailable');
  // 红线：账号校验失败时不仅不能建 Grant，连白名单都不许写。
  assert.deepEqual(configStore.list(), []);
  assert.deepEqual(grantStore.listGrants(), []);
});

test('sourcesAdd 拒绝非数字 spaceId、非法 dirId 与夹带身份字段的输入', async (t) => {
  const { management, configStore, grantStore } = await fixture(t, {
    prefix: 'management-sources-invalid-',
  });
  for (const value of [
    { spaceId: 'g750780' },
    { spaceId: '75a780' },
    { spaceId: 750780.5 },
    { spaceId: '' },
    { spaceId: '__proto__' },
  ]) {
    await assert.rejects(() => management.sourcesAdd('bot-1', value),
      (error) => error.code === 'INVALID_ARGUMENT');
  }
  for (const value of [
    { spaceId: '750780', dirId: 5 },
    { spaceId: '750780', dirId: '' },
    { spaceId: '750780', dirId: '*' },
    { spaceId: '750780', callerId: 'iface:other' },
    { spaceId: '750780', accountEpoch: 2 },
    { spaceId: '750780', cloudSubject: 'u-attacker' },
  ]) {
    await assert.rejects(() => management.sourcesAdd('bot-1', value),
      (error) => error.code === 'INVALID_ARGUMENT');
  }
  assert.deepEqual(configStore.list(), []);
  assert.deepEqual(grantStore.listGrants(), []);
});

test('A→B→A 后旧来源显示为未启用，重新添加只新增一张当前代际的 Grant', async (t) => {
  const client = createFakeClient({ bots: [bot()] });
  const { management, grantStore } = await fixture(t, { client, prefix: 'management-sources-aba-' });
  const first = await management.sourcesAdd('bot-1', { spaceId: '750780' });
  const originalEpoch = (await management.account('bot-1')).accountEpoch;
  client.setBot('bot-1', {
    identity: { accountId: 'u-beta', displayName: 'Account B' },
    channel: createFakeChannel({ accountId: 'u-beta' }),
  });
  await management.account('bot-1');
  client.setBot('bot-1', {
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel: createFakeChannel({ accountId: 'u-alpha' }),
  });
  const account = await management.account('bot-1');
  assert.equal(account.cloudSubject, 'u-alpha');
  assert.notEqual(account.accountEpoch, originalEpoch, 'A→B→A 必须产生新代际');

  // 旧 Grant 文件里仍是 enabled:true，但对当前账号永远不会再生效——列表不能撒谎。
  assert.equal(grantStore.getGrant(first.grantId).enabled, true);
  assert.deepEqual((await management.sourcesList('bot-1')).map((source) => source.enabled), [false]);

  const second = await management.sourcesAdd('bot-1', { spaceId: '750780' });
  assert.equal(second.created, true);
  assert.notEqual(second.grantId, first.grantId);
  assert.deepEqual((await management.sourcesList('bot-1')).map((source) => [source.grantId, source.enabled]),
    [[second.grantId, true]], '同一坐标仍是一个来源，取对当前账号生效的那张');
});
