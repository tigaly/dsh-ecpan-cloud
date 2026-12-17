import test from 'node:test';
import assert from 'node:assert/strict';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudAuditLog } from '../src/cloud/audit.mjs';
import { CloudConfigStore } from '../src/cloud/config.mjs';
import { CloudConnection } from '../src/cloud/connection.mjs';
import { CloudGrantStore } from '../src/cloud/grants.mjs';
import { createEcpanCloudService } from '../src/cloud/service.mjs';
import { TransportRegistry } from '../src/cloud/transport.mjs';
import {
  createFakeChannel,
  createFakeClient,
  createFakeTransport,
  removeDir,
  serviceCall,
  tempDir,
} from './helpers.mjs';

async function knowledgeFixture(t, { prefix = 'knowledge-', drivePages = {}, groupDirs = {} } = {}) {
  const dir = await tempDir(prefix);
  t.after(() => removeDir(dir));
  const epochStore = new AccountEpochStore({ dataDir: dir });
  const configStore = new CloudConfigStore({ dataDir: dir });
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([epochStore.load(), configStore.load(), grantStore.load(), auditLog.load()]);
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  const client = createFakeClient({
    bots: [{
      botId: 'bot-1',
      satoriId: 'satori-1',
      identity: { accountId: 'u-alpha', displayName: 'Account A' },
      channel,
      ready: true,
    }],
  });
  const transport = createFakeTransport({ drivePages, groupDirs });
  const connection = new CloudConnection({ client, epochStore });
  const service = createEcpanCloudService({
    connection,
    configStore,
    grantStore,
    auditLog,
    transport: new TransportRegistry(() => transport),
  });
  await configStore.save('bot-1', {
    enabled: true,
    domains: { knowledge: true, drive: true, groups: true },
    groups: { authorizedGroupIds: ['g1'] },
  });
  return { service, grantStore, transport };
}

function knowledgeGrant(overrides = {}) {
  return {
    callerId: 'iface:test',
    scopes: ['knowledge.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: true }],
    enabled: true,
    ...overrides,
  };
}

async function call(svc, grantId, input) {
  const account = await svc.account({});
  return svc.knowledge.search(serviceCall(grantId), {
    providerId: 'bot-1', actor: account.cloudSubject, ...input,
  });
}

test('knowledge.roots derives its roots from the Grant resources', async (t) => {
  const { service } = await knowledgeFixture(t);
  const grant = await service.grants.create(knowledgeGrant());
  const account = await service.account({});
  const envelope = await service.knowledge.roots(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: account.cloudSubject,
  });
  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.data.items[0].rootId, 'drive--2-recursive');
  assert.equal(envelope.coverage.complete, true);
});

test('knowledge.search walks a drive root through the transport', async (t) => {
  const { service, transport } = await knowledgeFixture(t, {
    prefix: 'knowledge-drive-',
    drivePages: {
      '-2': [[
        { appFileId: 'd1', fileName: '研发', fileType: 1 },
        { appFileId: 'f1', fileName: 'readme.txt', fileType: 2, fileMd5: 'b'.repeat(32) },
      ]],
      d1: [[
        { appFileId: 'f2', fileName: 'report.docx', fileType: 2, fileMd5: 'c'.repeat(32) },
      ]],
    },
  });
  const grant = await service.grants.create(knowledgeGrant());
  const envelope = await call(service, grant.grantId, { query: 'report' });
  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.data.items[0].fileName, 'report.docx');
  assert.equal(envelope.data.items[0].parentPath, '研发');
  // Every directory the walk reached returned complete pages, so the scan may
  // honestly claim completeness — the opposite of a silently truncated walk.
  assert.equal(envelope.coverage.complete, true);
  assert.ok(transport.calls.length >= 2);
});

test('an exact name found twice raises AMBIGUOUS_NAME with candidates', async (t) => {
  const { service } = await knowledgeFixture(t, {
    prefix: 'knowledge-ambiguous-',
    drivePages: {
      '-2': [[
        { appFileId: 'f1', fileName: '同名.txt', fileType: 2 },
        { appFileId: 'f2', fileName: '同名.txt', fileType: 2 },
      ]],
    },
  });
  const grant = await service.grants.create(knowledgeGrant());
  await assert.rejects(() => call(service, grant.grantId, { name: '同名.txt' }),
    (error) => error.code === 'AMBIGUOUS_NAME' && Array.isArray(error.candidates)
      && error.candidates.length === 2);
});

test('a group knowledge root cannot claim completeness', async (t) => {
  const { service } = await knowledgeFixture(t, {
    prefix: 'knowledge-group-',
    groupDirs: { '1:0': [{ id: 'gf1', name: 'group-report.txt', type: 'file' }] },
  });
  const grant = await service.grants.create(knowledgeGrant({
    resources: [{ kind: 'group-space', groupId: 'g1', dirId: 0 }],
  }));
  const envelope = await call(service, grant.grantId, { query: 'group-report' });
  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.coverage.complete, 'unknown', 'G4: no completeness cursor, so no completeness claim');
});

test('an exhausted per-root budget reports an incomplete scan', async (t) => {
  const { service } = await knowledgeFixture(t, {
    prefix: 'knowledge-budget-',
    drivePages: {
      '-2': [[
        { appFileId: 'f1', fileName: 'a.txt', fileType: 2 },
        { appFileId: 'f2', fileName: 'b.txt', fileType: 2 },
        { appFileId: 'f3', fileName: 'c.txt', fileType: 2 },
      ]],
    },
  });
  const grant = await service.grants.create(knowledgeGrant());
  const envelope = await call(service, grant.grantId, { query: 'txt', maxItemsPerRoot: 1 });
  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.coverage.complete, false, 'a truncated walk must never look complete');
});

test('a root that is not registered on the Grant is refused by scope', async (t) => {
  const { service } = await knowledgeFixture(t, { prefix: 'knowledge-scope-' });
  const grant = await service.grants.create(knowledgeGrant());
  await assert.rejects(() => call(service, grant.grantId, { rootId: 'drive-999-recursive', query: 'x' }),
    (error) => error.code === 'SCOPE_NOT_GRANTED');
});

test('knowledge without a transport refuses instead of returning no matches', async (t) => {
  const { service } = await knowledgeFixture(t, { prefix: 'knowledge-notransport-' });
  const grant = await service.grants.create(knowledgeGrant());
  const throwing = createEcpanCloudService({
    connection: service._internals.connection,
    configStore: service._internals.configStore,
    grantStore: service._internals.grantStore,
    auditLog: service._internals.auditLog,
    transport: new TransportRegistry(() => null),
  });
  await assert.rejects(() => call(throwing, grant.grantId, { query: 'x' }),
    (error) => error.code === 'ecpan-cloud-transport-unavailable');
});
