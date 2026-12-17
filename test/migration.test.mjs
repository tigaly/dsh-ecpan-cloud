import test from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  attributeGrantsFromAudit,
  buildMigrationReport,
  CloudAuditLog,
  CloudGrantStore,
  NEEDS_ACCOUNT_CONFIRMATION,
} from '../src/index.mjs';
import { removeDir, tempDir, uuid } from './helpers.mjs';

function legacyGrant(overrides = {}) {
  return {
    grantId: 'grant_old',
    callerId: 'iface:legacy',
    cloudSubject: null,
    providerId: 'bot-1',
    accountEpoch: 1,
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
    enabled: false,
    migrationState: NEEDS_ACCOUNT_CONFIRMATION,
    ...overrides,
  };
}

function auditEntry(grantId, cloudSubject) {
  return {
    requestId: uuid(),
    callerId: 'iface:legacy',
    providerId: 'bot-1',
    accountEpoch: 1,
    action: 'drive.list',
    resourceId: 'drive-root:-2:false',
    decision: 'allow',
    outcome: 'success',
    grantId,
    cloudSubject,
    timestamp: '2026-12-01T00:00:00.000Z',
  };
}

test('a single historical subject is evidence, and evidence never enables', () => {
  const [row] = attributeGrantsFromAudit({
    grants: [legacyGrant()],
    entries: [auditEntry('grant_old', 'u-alpha'), auditEntry('grant_old', 'u-alpha')],
  });
  assert.equal(row.evidence.verdict, 'single-subject');
  assert.deepEqual([...row.evidence.subjects], ['u-alpha']);
  assert.equal(row.evidence.entries, 2);
  assert.equal(row.autoEnable, false);
  assert.equal(row.requiresReview, true);
  assert.equal(row.confirmationRequired, NEEDS_ACCOUNT_CONFIRMATION);
  assert.equal(row.storedCloudSubject, null);
});

test('a Grant used by two accounts has no attribution', () => {
  const [row] = attributeGrantsFromAudit({
    grants: [legacyGrant()],
    entries: [auditEntry('grant_old', 'u-alpha'), auditEntry('grant_old', 'u-beta')],
  });
  assert.equal(row.evidence.verdict, 'multiple-subjects');
  assert.equal(row.autoEnable, false);
});

test('a Grant with no audit history stays unattributed (fail-closed)', () => {
  const [row] = attributeGrantsFromAudit({ grants: [legacyGrant()], entries: [] });
  assert.equal(row.evidence.verdict, 'no-evidence');
  assert.equal(row.evidence.entries, 0);
  assert.equal(row.autoEnable, false);
});

test('the report counts what awaits a human and changes nothing', async (t) => {
  const dir = await tempDir('migration-report-');
  t.after(() => removeDir(dir));
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([grantStore.load(), auditLog.load()]);
  await grantStore.createGrant({
    grantId: 'grant_old',
    callerId: 'iface:legacy',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
  }, { providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1 });
  // Simulate an upgraded-from-legacy store: disable and mark for confirmation.
  await grantStore.updateGrant('grant_old', { enabled: false }, { expectedRevision: 1 });
  await auditLog.record(auditEntry('grant_old', 'u-alpha'));

  const before = grantStore.listGrants();
  const report = buildMigrationReport({ grantStore, auditLog });
  const after = grantStore.listGrants();
  assert.deepEqual(after, before, 'the report is read-only');
  assert.equal(report.total, 1);
  assert.equal(report.grants[0].evidence.verdict, 'single-subject');
  assert.equal(report.grants[0].autoEnable, false);
  assert.match(report.note, /evidence only/u);
});

test('an attributed Grant still needs an explicit confirmation before it is enabled', async (t) => {
  const dir = await tempDir('migration-confirm-');
  t.after(() => removeDir(dir));
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([grantStore.load(), auditLog.load()]);
  await grantStore.createGrant({
    grantId: 'grant_old',
    callerId: 'iface:legacy',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
  }, { providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1 });
  await auditLog.record(auditEntry('grant_old', 'u-alpha'));
  const report = buildMigrationReport({ grantStore, auditLog });
  assert.equal(report.grants[0].evidence.verdict, 'single-subject');
  const enabled = grantStore.listGrants().filter((grant) => grant.enabled === true);
  assert.equal(enabled.length, 1, 'nothing in the report turned a Grant on');

  // The human step takes the subject from the live connection, not from the report.
  const confirmed = await grantStore.confirmAccount('grant_old', {
    providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1,
  }, { expectedRevision: 1 });
  assert.equal(confirmed.enabled, true);
  assert.equal(confirmed.cloudSubject, 'u-alpha');
});

test('migration evidence from a legacy audit file is readable (accountGeneration is accepted)', () => {
  const rows = attributeGrantsFromAudit({
    grants: [legacyGrant()],
    entries: [{ ...auditEntry('grant_old', 'u-alpha'), accountGeneration: 1 }],
  });
  assert.equal(rows[0].evidence.verdict, 'single-subject');
});

test('the built bundle imports without opening anything', async (t) => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const lib = resolve(root, 'lib/index.js');
  try {
    await access(lib);
  } catch {
    t.skip('run `npm run build` first (npm run check does)');
    return;
  }
  // Trap the two ways a plugin could try to reach the client at import time.
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  let touched = 0;
  globalThis.WebSocket = class Forbidden {
    constructor() { touched += 1; throw new Error('the cloud plugin must not open a WebSocket at import time'); }
  };
  globalThis.fetch = () => { touched += 1; throw new Error('the cloud plugin must not fetch at import time'); };
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
  });
  const module = await import(pathToFileURL(lib).href);
  assert.equal(touched, 0, 'importing the bundle must not touch the network');
  assert.equal(module.name, 'ecpan-cloud');
  // 契约变更（2026-12-17）：不再硬注入 `ecpanClient`。原写法让上游 IM 连接器没起来时
  // 整个插件 `pending`，连不依赖云连接的开关/面板/卡片/工具注册也一起消失。
  assert.deepEqual(module.inject, [], 'the bundle must not hard-inject the optional cloud client');
  assert.equal(typeof module.apply, 'function');
  const source = await import('node:fs/promises').then((fs) => fs.readFile(lib, 'utf8'));
  for (const forbidden of ['addBinding(', 'EcpanChannel', 'chrome-remote-interface']) {
    assert.equal(source.includes(forbidden), false, `bundle must not contain ${forbidden}`);
  }
  assert.equal(source.includes('CdpTargetPool'), true, 'the cloud-only pool is vendored');
  assert.equal(source.includes('127.0.0.1:9222'), true, 'the local cloud CDP origin is present');
  assert.equal(typeof module.createEcpanCloudTransportProvider, 'function');
});
