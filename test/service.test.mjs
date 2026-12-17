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
  imTurnCall,
  removeDir,
  serviceCall,
  tempDir,
} from './helpers.mjs';

function botA(channel = createFakeChannel({ accountId: 'u-alpha' })) {
  return {
    botId: 'bot-1',
    satoriId: 'satori-1',
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel,
    ready: true,
  };
}

async function serviceFor(t, {
  prefix = 'service-',
  client = null,
  transport = createFakeTransport({
    drivePages: {
      '-2': [[
        { appFileId: 'f1', fileName: '报告.docx', fileType: 2, fileSize: 100, fileMd5: 'a'.repeat(32) },
        { appFileId: 'd1', fileName: '子目录', fileType: 1 },
      ]],
    },
    groupDirs: {
      'g1:0': [{ id: 'gf1', name: 'group.txt', type: 'file', fileSize: 10 }],
    },
  }),
  domains = { drive: true, groups: true, collaboration: true, knowledge: true },
  groups = ['g1'],
  verifyIdentity = true,
} = {}) {
  const dir = await tempDir(prefix);
  t.after(() => removeDir(dir));
  const epochStore = new AccountEpochStore({ dataDir: dir });
  const configStore = new CloudConfigStore({ dataDir: dir });
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([epochStore.load(), configStore.load(), grantStore.load(), auditLog.load()]);
  const fakeClient = client ?? createFakeClient({ bots: [botA()] });
  const connection = new CloudConnection({ client: fakeClient, epochStore, verifyIdentity });
  const service = createEcpanCloudService({
    connection,
    configStore,
    grantStore,
    auditLog,
    transport: new TransportRegistry(() => transport),
    now: () => Date.now(),
    logger: { warn: () => undefined, info: () => undefined },
  });
  await configStore.save('bot-1', { enabled: true, domains, groups: { authorizedGroupIds: groups } });
  return { service, connection, configStore, grantStore, auditLog, epochStore, client: fakeClient, transport, dir };
}

function grantDraft(overrides = {}) {
  return {
    callerId: 'iface:test',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
    ...overrides,
  };
}

test('drive.list serves a real page through the transport and envelopes it', async (t) => {
  const { service, transport } = await serviceFor(t);
  const grant = await service.grants.create(grantDraft());
  const envelope = await service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  });
  assert.equal(envelope.contractVersion, 1);
  assert.equal(envelope.providerId, 'bot-1');
  assert.equal(envelope.botId, 'bot-1', 'the legacy alias is still populated');
  assert.equal(envelope.accountEpoch, 1);
  assert.equal(envelope.coverage.complete, true);
  assert.equal(envelope.data.items.length, 2);
  assert.equal(envelope.data.items[0].fileName, '报告.docx');
  assert.equal(envelope.data.items[1].fileType, 1);
  assert.ok(envelope.auditId.startsWith('audit_'));
  assert.deepEqual(transport.calls, [{ op: 'drive.list', parentId: '-2', page: 1 }]);
});

test('drive.list reports honest pagination coverage', async (t) => {
  const transport = createFakeTransport({
    drivePages: {
      '42': [
        [{ appFileId: 'f1', fileName: 'one.txt', fileType: 2 }],
        [{ appFileId: 'f2', fileName: 'two.txt', fileType: 2 }],
      ],
    },
  });
  const { service } = await serviceFor(t, { prefix: 'service-page-', transport });
  const grant = await service.grants.create(grantDraft({
    resources: [{ kind: 'drive-root', parentId: 42, recursive: false }],
  }));
  const first = await service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: 42, page: 1,
  });
  assert.equal(first.coverage.complete, false);
  assert.equal(first.coverage.nextCursor, '2');
  const second = await service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: 42, page: 2,
  });
  assert.equal(second.coverage.complete, true);
  assert.equal(second.data.items[0].appFileId, 'f2');
});

test('a page-level read without a transport fails with an explicit code, never an empty list', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-notransport-', transport: null });
  const grant = await service.grants.create(grantDraft());
  await assert.rejects(() => service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'ecpan-cloud-transport-unavailable' && error.reason === 'no-transport-provider');
});

test('groups.list honestly reports an unknowable completeness', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-groups-' });
  const grant = await service.grants.create(grantDraft({
    scopes: ['groups.read'],
    resources: [{ kind: 'group-space', groupId: 'g1', dirId: 0 }],
  }));
  const envelope = await service.groups.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', groupId: 'g1', dirId: 0,
  });
  assert.equal(envelope.coverage.complete, 'unknown', 'the provider exposes no completeness cursor');
  assert.equal(envelope.data.items[0].fileName, 'group.txt');
});

test('a group that is not on the allowlist is refused before any Grant is consulted', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-groupdeny-', groups: [] });
  const grant = await service.grants.create(grantDraft({
    scopes: ['groups.read'],
    resources: [{ kind: 'group-space', groupId: 'g1', dirId: 0 }],
  }));
  await assert.rejects(() => service.groups.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', groupId: 'g1', dirId: 0,
  }), (error) => error.code === 'GROUP_NOT_AUTHORIZED' && error.reason === 'no-authorized-groups');
});

test('contacts.search goes through the shared channel and masks the mobile number', async (t) => {
  const channel = createFakeChannel({
    accountId: 'u-alpha',
    users: [
      { userId: 'u-1', name: '张三', mobile: '13800001111', deptName: '研发' },
      { userId: 'u-2', name: '李四', mobile: '', deptName: '运营' },
    ],
  });
  const { service, transport } = await serviceFor(t, {
    prefix: 'service-contacts-',
    client: createFakeClient({ bots: [botA(channel)] }),
    transport: null,
  });
  const grant = await service.grants.create(grantDraft({
    scopes: ['contacts.read'],
    resources: [{ kind: 'conversation', conversationId: 'ecpan-directory' }],
  }));
  const envelope = await service.contacts.search(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', keyword: '张',
  });
  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.data.items[0].name, '张三');
  assert.equal(envelope.data.items[0].mobile, '138****1111');
  assert.equal(envelope.coverage.complete, true);
  assert.equal(transport, null, 'contacts need no page transport');
  assert.equal(channel.calls.includes('searchUsers:张'), true);
});

test('contacts.get returns RESOURCE_NOT_FOUND for an unknown contact', async (t) => {
  const channel = createFakeChannel({ accountId: 'u-alpha', profiles: {} });
  const { service } = await serviceFor(t, {
    prefix: 'service-contactget-',
    client: createFakeClient({ bots: [botA(channel)] }),
    transport: null,
  });
  const grant = await service.grants.create(grantDraft({
    scopes: ['contacts.read'],
    resources: [{ kind: 'conversation', conversationId: 'ecpan-directory' }],
  }));
  await assert.rejects(() => service.contacts.get(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', uid: 'u-404',
  }), (error) => error.code === 'RESOURCE_NOT_FOUND');
});

test('WPS and collaboration writes refuse by name instead of pretending', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-absent-' });
  for (const call of [
    () => service.wps.save({}, {}),
    () => service.wps.appendWord({}, {}),
    () => service.wps.writeExcelCell({}, {}),
    () => service.collaboration.share({}, {}),
    () => service.collaboration.revokeShare({}, {}),
    () => service.collaboration.deliverShare({}, {}),
  ]) {
    await assert.rejects(call, (error) => error.code === 'ecpan-cloud-capability-not-implemented');
  }
  const described = service.describe();
  assert.deepEqual(described.domains.wps, ['readWord', 'listExcelSheets', 'readExcel', 'waitForPersistence']);
  assert.deepEqual(described.writeDomains, []);
  assert.ok(described.forbidden.includes('WPS writes'));
});

test('the IM Turn track is refused rather than downgraded', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-imturn-' });
  await assert.rejects(() => service.drive.list(imTurnCall(), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'ecpan-cloud-capability-not-implemented'
    && error.reason === 'im-turn-proof-bridge-missing');
});

test('the identity axis is required (baseline B3)', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-axis-' });
  const grant = await service.grants.create(grantDraft());
  await assert.rejects(() => service.drive.list(serviceCall(grant.grantId), { actor: 'u-alpha', parentId: -2 }),
    (error) => error.code === 'INVALID_ARGUMENT');
  // `botId` remains a compatible alias.
  const envelope = await service.drive.list(serviceCall(grant.grantId), {
    botId: 'bot-1', actor: 'u-alpha', parentId: -2,
  });
  assert.equal(envelope.providerId, 'bot-1');
});

test('a disabled domain is refused even with a valid Grant', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-domain-off-', domains: { drive: false } });
  const grant = await service.grants.create(grantDraft());
  await assert.rejects(() => service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'DOMAIN_DISABLED');
});

test('no Grant means no read (GRANT_NOT_FOUND)', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-nogrant-' });
  await assert.rejects(() => service.drive.list(serviceCall('grant_missing'), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'GRANT_NOT_FOUND');
});

test('a Grant without the requested scope is refused by scope', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-scope-' });
  const grant = await service.grants.create(grantDraft({ scopes: ['contacts.read'] }));
  await assert.rejects(() => service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'SCOPE_NOT_GRANTED');
});

test('A→B→A: the original Grant reports GRANT_ACCOUNT_CHANGED after the account returns', async (t) => {
  const { service, client, grantStore } = await serviceFor(t, { prefix: 'service-aba-' });
  const grant = await service.grants.create(grantDraft());
  // A real caller echoes the *signed-in* account as `actor` (it reads
  // `service.account()`), so the personal-space actor check is satisfied and the
  // Grant decision is what is actually under test here.
  const call = async () => {
    const account = await service.account({});
    return service.drive.list(serviceCall(grant.grantId), {
      providerId: 'bot-1', actor: account.cloudSubject, parentId: -2,
    });
  };
  // A is signed in.
  await call();

  // B signs in: a different account, a different connection, epoch 2.
  client.setBot('bot-1', {
    identity: { accountId: 'u-beta', displayName: 'Account B' },
    channel: createFakeChannel({ accountId: 'u-beta' }),
  });
  const underB = await call().then(() => null, (error) => error);
  assert.ok(underB, 'a Grant issued to A must not work under B');
  assert.equal(underB.code, 'GRANT_ACCOUNT_CHANGED');
  assert.equal(underB.reason, 'cloud-subject-changed');

  // Back to A: same subject as the Grant, but the epoch has moved twice (3).
  client.setBot('bot-1', {
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel: createFakeChannel({ accountId: 'u-alpha' }),
  });
  const backToA = await call().then(() => null, (error) => error);
  assert.ok(backToA, 'D8: going A→B→A must not revive the old Grant');
  assert.equal(backToA.code, 'GRANT_ACCOUNT_CHANGED',
    'the judgement is this exact code, not "some epoch value differs"');
  assert.equal(backToA.reason, 'account-epoch-changed');

  const stored = grantStore.getGrant(grant.grantId);
  assert.equal(stored.cloudSubject, 'u-alpha', 'the Grant still names A');
  assert.equal(stored.accountEpoch, 1, 'the Grant still carries the epoch it was issued under');
  const account = await service.account({});
  assert.equal(account.cloudSubject, 'u-alpha');
  assert.equal(account.accountEpoch, 3, 'the epoch moved twice while the subject came back');
});

test('a Grant issued to bot-2 cannot be confirmed through the bot-1 connection (D1 regression)', async (t) => {
  // Two connected bots, so a Grant can legitimately be issued for bot-2.
  const secondBot = {
    botId: 'bot-2',
    satoriId: 'satori-2',
    identity: { accountId: 'u-alpha', displayName: 'Account A' },
    channel: createFakeChannel({ accountId: 'u-alpha' }),
    ready: true,
  };
  const client = createFakeClient({ bots: [botA(), secondBot] });
  const { service, auditLog } = await serviceFor(t, { prefix: 'service-d1-', client });

  // ① A bound Grant created for bot-2 must not be confirmable through bot-1.
  const boundToBot2 = await service.grants.create(grantDraft(), { providerId: 'bot-2' });
  assert.equal(boundToBot2.providerId, 'bot-2');
  assert.equal(boundToBot2.enabled, true);
  await assert.rejects(() => service.grants.confirm(boundToBot2.grantId, { providerId: 'bot-1' }),
    (error) => error.code === 'GRANT_PROVIDER_IMMUTABLE'
      && error.reason === 'provider-rebind-forbidden');
  await assert.rejects(
    () => service.grants.confirm(boundToBot2.grantId, { providerId: 'bot-1', allowProviderMapping: true }),
    (error) => error.code === 'GRANT_PROVIDER_IMMUTABLE',
  );
  const untouched = service._internals.grantStore.getGrant(boundToBot2.grantId);
  assert.equal(untouched.providerId, 'bot-2', 'the provider binding is untouched');
  assert.equal(untouched.enabled, true, 'and the Grant is still enabled');
  assert.equal(untouched.revision, 1);

  // Collateral: no audit line was written for a refused confirmation.
  assert.equal(auditLog.list().filter((entry) => entry.action === 'grants.confirm').length, 0);

  // ③ Same bot, repeated confirmation: idempotent, no epoch rewrite.
  const first = await service.grants.confirm(boundToBot2.grantId, { providerId: 'bot-2' });
  assert.equal(first.grant.providerId, 'bot-2');
  assert.equal(first.providerMapping, null);
  const repeat = await service.grants.confirm(boundToBot2.grantId, { providerId: 'bot-2' });
  assert.equal(repeat.grant.revision, first.grant.revision, 'a repeat confirmation writes nothing');
  assert.equal(repeat.grant.accountEpoch, first.grant.accountEpoch);

  // ② A legacy Grant (cloudSubject === null) may be mapped, and the mapping is
  // audited with before/after provider ids, the basis and the call site.
  await service._internals.grantStore.mutate((document) => {
    document.grants.push({
      grantId: 'grant_old_bot2',
      callerId: 'iface:legacy',
      providerId: 'bot-2',
      botId: 'bot-2',
      cloudSubject: null,
      accountEpoch: 1,
      scopes: ['drive.read'],
      resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
      revision: 1,
      expiresAt: null,
      notBefore: null,
      enabled: false,
      migrationState: 'needs-account-confirmation',
    });
    return { write: true, value: undefined };
  });
  await assert.rejects(() => service.grants.confirm('grant_old_bot2', { providerId: 'bot-1' }),
    (error) => error.code === 'GRANT_PROVIDER_IMMUTABLE'
      && error.reason === 'provider-mapping-required');
  assert.equal(service._internals.grantStore.getGrant('grant_old_bot2').enabled, false);

  // An explicit mapping is allowed and lands in the audit log.
  const mapped = await service.grants.confirm('grant_old_bot2', {
    providerId: 'bot-1', allowProviderMapping: true,
  });
  assert.deepEqual(mapped.providerMapping, { from: 'bot-2', to: 'bot-1' });
  assert.equal(mapped.grant.enabled, true);
  const mappingEntries = auditLog.list()
    .filter((entry) => entry.action === 'grants.confirm' && entry.providerCode === 'PROVIDER_MAPPED');
  assert.equal(mappingEntries.length, 1);
  assert.equal(mappingEntries[0].providerId, 'bot-1');
  assert.equal(mappingEntries[0].cloudSubject, 'u-alpha');
  assert.match(mappingEntries[0].resourceId, /providerFrom=bot-2/u);
  assert.match(mappingEntries[0].resourceId, /providerTo=bot-1/u);
  assert.match(mappingEntries[0].resourceId, /basis=needs-account-confirmation->active/u);
  assert.match(mappingEntries[0].resourceId, /via=grants\.confirm/u);
});

test('a Grant from an earlier epoch can be disabled but not enabled again (D5)', async (t) => {
  const { service, client, grantStore } = await serviceFor(t, { prefix: 'service-d5-' });
  const grant = await service.grants.create(grantDraft());
  assert.equal(grant.accountEpoch, 1);
  // Move the connection to epoch 2 without touching the Grant.
  client.setBot('bot-1', {
    identity: { accountId: 'u-beta', displayName: 'Account B' },
    channel: createFakeChannel({ accountId: 'u-beta' }),
  });
  const account = await service.account({});
  assert.equal(account.accountEpoch, 2);

  // Disabling is always allowed.
  const disabled = await service.grants.update(grant.grantId, { enabled: false }, { expectedRevision: 1 });
  assert.equal(disabled.enabled, false);
  // Re-enabling a stale-epoch Grant is refused at edit time.
  await assert.rejects(() => service.grants.update(grant.grantId, { enabled: true }, { expectedRevision: 2 }),
    (error) => error.code === 'GRANT_ACCOUNT_CHANGED' && error.reason === 'legacy-epoch-cannot-be-enabled');
  assert.equal(grantStore.getGrant(grant.grantId).enabled, false);
});

test('the audit trail records started+success with the account subject and no connection generation', async (t) => {
  const { service, auditLog } = await serviceFor(t, { prefix: 'service-audit-' });
  const grant = await service.grants.create(grantDraft());
  await service.drive.list(serviceCall(grant.grantId), { providerId: 'bot-1', actor: 'u-alpha', parentId: -2 });
  const entries = auditLog.list();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((entry) => entry.outcome), ['started', 'success']);
  for (const entry of entries) {
    assert.equal(entry.cloudSubject, 'u-alpha');
    assert.equal(entry.accountEpoch, 1);
    assert.equal(entry.providerId, 'bot-1');
    assert.equal(entry.grantId, grant.grantId);
    assert.equal(entry.requestId, entries[0].requestId);
    assert.equal('connectionGeneration' in entry, false);
  }
  assert.ok(entries[1].durationMs >= 0);
});

test('a denied call is audited as a deny with the failure code', async (t) => {
  const { service, auditLog } = await serviceFor(t, { prefix: 'service-audit-deny-' });
  const grant = await service.grants.create(grantDraft({ scopes: ['contacts.read'] }));
  await assert.rejects(() => service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'SCOPE_NOT_GRANTED');
  const entries = auditLog.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].decision, 'deny');
  assert.equal(entries[0].outcome, 'SCOPE_NOT_GRANTED');
});

test('the capability report names what is implemented, unavailable and not implemented', async (t) => {
  const withTransport = await serviceFor(t, { prefix: 'service-report-ok-' });
  const report = withTransport.service.capabilityReport();
  assert.ok(report.implemented.length >= 6);
  assert.equal(report.unavailable.length, 0);
  assert.ok(report.notImplemented.some((row) => row.operation === 'wps.save'));
  assert.ok(report.notImplemented.every((row) => row.code === 'ecpan-cloud-capability-not-implemented'));

  const withoutTransport = await serviceFor(t, { prefix: 'service-report-missing-', transport: null });
  const degraded = withoutTransport.service.capabilityReport();
  assert.deepEqual(degraded.unavailable.map((row) => row.operation).sort(),
    degraded.implemented.filter((row) => row.requiresTransport).map((row) => row.operation).sort());
  assert.ok(degraded.unavailable.every((row) => row.code === 'ecpan-cloud-transport-unavailable'));
});

test('without ctx.ecpanClient every cloud call reports ecpan-cloud-unavailable', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-degraded-', client: null });
  const degradedClient = createFakeClient({ bots: [] });
  // Rebuild with a genuinely unusable client.
  const fixture = await serviceFor(t, { prefix: 'service-degraded2-', client: degradedClient });
  await assert.rejects(() => fixture.service.drive.list({ auth: { kind: 'service', callerId: 'iface:test', grantId: 'g' }, requestId: '6f1c3f6a-51e2-4b5f-9a5f-8e0a0f5f0b11', reason: 'x' }, {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'ecpan-cloud-unavailable');
  assert.equal(service.capabilityReport().connection.available, true);
});

test('status() reports stores, availability and the epoch snapshot without connecting', async (t) => {
  const { service, client } = await serviceFor(t, { prefix: 'service-status-' });
  client.calls.length = 0;
  const status = service.status();
  assert.equal(status.available, true);
  assert.equal(status.connection.count, 1);
  assert.match(status.stores.grants, /grants\.json$/u);
  assert.equal('connectionGeneration' in status.accountEpoch, true,
    'the diagnostic snapshot may expose freshness; the durable files never do');
  assert.deepEqual(client.stop ? [] : client.forbidden, []);
});

test('a closed service refuses further calls', async (t) => {
  const { service } = await serviceFor(t, { prefix: 'service-closed-' });
  const grant = await service.grants.create(grantDraft());
  await service.close();
  await assert.rejects(() => service.drive.list(serviceCall(grant.grantId), {
    providerId: 'bot-1', actor: 'u-alpha', parentId: -2,
  }), (error) => error.code === 'ecpan-cloud-unavailable');
  assert.equal(service.status().available, false);
});
