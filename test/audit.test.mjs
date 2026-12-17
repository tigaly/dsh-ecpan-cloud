import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CLOUD_AUDIT_FIELDS,
  CLOUD_AUDIT_FILENAME,
  CloudAuditLog,
  createCloudAuditEntry,
  redactAuditResourceId,
} from '../src/cloud/audit.mjs';
import { tempDir, removeDir, uuid } from './helpers.mjs';

const BASE = Object.freeze({
  requestId: uuid(),
  callerId: 'iface:test',
  providerId: 'bot-1',
  accountEpoch: 1,
  action: 'drive.list',
  resourceId: 'drive-root:-2:false',
  decision: 'allow',
  outcome: 'started',
});

function entry(overrides = {}, options = {}) {
  return createCloudAuditEntry({ ...BASE, ...overrides }, options);
}

test('the audit field set has no connection generation', () => {
  assert.ok(CLOUD_AUDIT_FIELDS.includes('cloudSubject'));
  assert.ok(CLOUD_AUDIT_FIELDS.includes('accountEpoch'));
  assert.ok(CLOUD_AUDIT_FIELDS.includes('providerId'));
  // §8.1.1 step 4: connection freshness must never become an audit assertion.
  assert.equal(CLOUD_AUDIT_FIELDS.includes('connectionGeneration'), false);
  assert.equal(CLOUD_AUDIT_FIELDS.includes('accountGeneration'), false);
});

test('a connection generation cannot be smuggled into the audit log', () => {
  assert.throws(() => entry({ connectionGeneration: 4 }), (error) => error.code === 'UNSAFE_AUDIT_METADATA');
  assert.throws(() => entry({ connectionEpoch: 4 }), (error) => error.code === 'UNSAFE_AUDIT_METADATA');
});

test('URLs are refused', () => {
  assert.throws(() => entry({ resourceId: 'https://kdocs.cn/l/abc' }),
    (error) => error.code === 'UNSAFE_AUDIT_METADATA');
  assert.throws(() => entry({ resourceId: '//evil.example/path' }),
    (error) => error.code === 'UNSAFE_AUDIT_METADATA');
});

test('local absolute paths are refused', () => {
  for (const value of ['D:\\secret\\file.docx', '/etc/passwd', '\\\\server\\share']) {
    assert.throws(() => entry({ resourceId: value }), (error) => error.code === 'UNSAFE_AUDIT_METADATA', value);
  }
});

test('credential shapes are refused', () => {
  for (const value of ['token=abc123', 'Bearer abcdef', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature']) {
    assert.throws(() => entry({ resourceId: value }), (error) => error.code === 'UNSAFE_AUDIT_METADATA', value);
  }
});

test('an unknown field is refused instead of dropped', () => {
  assert.throws(() => entry({ text: 'the document body' }),
    (error) => error.code === 'UNSAFE_AUDIT_METADATA');
});

test('input aliases are accepted and never persisted', () => {
  const created = createCloudAuditEntry({
    requestId: BASE.requestId,
    callerId: BASE.callerId,
    providerId: BASE.providerId,
    accountEpoch: BASE.accountEpoch,
    action: BASE.action,
    decision: BASE.decision,
    outcome: BASE.outcome,
    resource: 'group-space:g1:d2',
    duration: 12,
    grantRevision: 5,
  });
  assert.equal(created.resourceId, 'group-space:g1:d2');
  assert.equal(created.durationMs, 12);
  assert.equal(created.revision, 5);
  assert.equal('resource' in created, false);
  assert.equal('duration' in created, false);
  assert.equal('grantRevision' in created, false);
});

test('an alias and its canonical field together are refused', () => {
  assert.throws(() => entry({ resource: 'x', resourceId: 'y' }),
    (error) => error.code === 'INVALID_AUDIT_METADATA');
  assert.throws(() => entry({ duration: 1, durationMs: 2 }),
    (error) => error.code === 'INVALID_AUDIT_METADATA');
  assert.throws(() => entry({ grantRevision: 1, revision: 2 }),
    (error) => error.code === 'INVALID_AUDIT_METADATA');
});

test('document and invitation ids are hashed at the single audit entry point (E5 mechanism)', () => {
  // The legacy design only hashed values above 180 characters, so a normal-length
  // inviteId/appFileId landed in plaintext (audit §8.3 R6). The rewrite is enforced
  // inside createCloudAuditEntry, driven by the field name, not by the caller.
  const entry = createCloudAuditEntry({
    ...BASE,
    resourceId: 'drive-root:-2:false|appFileId=app-file-0123456789|permission=2|inviteId=invite-abcdef',
  });
  assert.match(entry.resourceId, /appFileId=sha256:[0-9a-f]{64}/u);
  assert.match(entry.resourceId, /inviteId=sha256:[0-9a-f]{64}/u);
  assert.equal(entry.resourceId.includes('app-file-0123456789'), false);
  assert.equal(entry.resourceId.includes('invite-abcdef'), false);
  // Structural and operational parts stay readable.
  assert.match(entry.resourceId, /^drive-root:-2:false\|/u);
  assert.match(entry.resourceId, /\|permission=2\|/u);
});

test('a share-shaped record hashes the document id in its structural prefix too', () => {
  // `wpsRoot` is drive-root{parentId:appFileId,recursive:false}, so the prefix and
  // the `appFileId=` pair name the same document; leaving the prefix readable would
  // leak exactly what E5 is about.
  const entry = createCloudAuditEntry({
    ...BASE,
    action: 'collaboration.share',
    resourceId: 'drive-root:doc-9:false|appFileId=doc-9|permission=2|inviteId=inv-9',
  });
  assert.equal(entry.resourceId.includes('doc-9'), false);
  assert.equal(entry.resourceId.includes('inv-9'), false);
  assert.match(entry.resourceId, /^drive-root:sha256:[0-9a-f]{64}:false\|/u);

  // An ordinary folder listing keeps its readable structural id.
  const folder = createCloudAuditEntry({ ...BASE, resourceId: 'drive-root:42:false' });
  assert.equal(folder.resourceId, 'drive-root:42:false');
  const root = createCloudAuditEntry({ ...BASE, resourceId: 'drive-root:-2:false' });
  assert.equal(root.resourceId, 'drive-root:-2:false');
});

test('the resource-id rewrite is idempotent and only touches known keys', () => {
  const once = redactAuditResourceId('group-space:1:0|fileId=f-1|recipients=3');
  const twice = redactAuditResourceId(once);
  assert.equal(twice, once);
  assert.match(once, /\|fileId=sha256:[0-9a-f]{64}\|recipients=3$/u);
  assert.equal(redactAuditResourceId('a=b|c=d'), 'a=b|c=d');
});

test('no plaintext document or invitation id reaches audit.json', async (t) => {
  const dir = await tempDir('audit-hash-file-');
  t.after(() => removeDir(dir));
  const log = new CloudAuditLog({ dataDir: dir });
  await log.load();
  await log.record({ ...BASE, resourceId: 'drive-root:7:false|appFileId=plain-doc|inviteId=plain-invite' });
  const raw = await readFile(join(dir, CLOUD_AUDIT_FILENAME), 'utf8');
  assert.equal(raw.includes('plain-doc'), false);
  assert.equal(raw.includes('plain-invite'), false);
  assert.match(raw, /sha256:[0-9a-f]{64}/u);
});

test('the audit log keeps only the newest entries', async (t) => {
  const dir = await tempDir('audit-retention-');
  t.after(() => removeDir(dir));
  const log = new CloudAuditLog({ dataDir: dir, maxEntries: 3 });
  await log.load();
  for (let index = 0; index < 6; index += 1) {
    await log.record({ ...BASE, action: `drive.list.${index}` });
  }
  const entries = log.list();
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((item) => item.action), ['drive.list.3', 'drive.list.4', 'drive.list.5']);
});

test('a legacy audit.json loads, keeps version 1 and only gains one entry', async (t) => {
  const dir = await tempDir('audit-legacy-');
  t.after(() => removeDir(dir));
  const legacyEntry = {
    requestId: uuid(),
    auditId: 'audit_old',
    callerId: 'iface:legacy',
    botId: 'bot-1',
    accountGeneration: 4,
    action: 'drive.list',
    resourceId: 'drive-root:-2:false',
    decision: 'allow',
    outcome: 'success',
    durationMs: 5,
    bytes: null,
    revision: 1,
    timestamp: '2026-12-14T00:00:00.000Z',
  };
  await writeFile(join(dir, CLOUD_AUDIT_FILENAME), `${JSON.stringify({ version: 1, entries: [legacyEntry] })}\n`, 'utf8');
  const log = new CloudAuditLog({ dataDir: dir });
  await log.load();
  assert.equal(log.list().length, 1);
  assert.equal(log.list()[0].providerId, 'bot-1', 'botId is read back as providerId');
  assert.equal(log.list()[0].accountEpoch, 4, 'accountGeneration is read back as accountEpoch');
  await log.record(BASE);
  const document = JSON.parse(await readFile(join(dir, CLOUD_AUDIT_FILENAME), 'utf8'));
  assert.equal(document.version, 1, 'the audit document version is unchanged');
  assert.equal(document.entries.length, 2);
  assert.equal('accountGeneration' in document.entries[0], false, 'the legacy field is not written back');
});

test('a damaged audit file is reported as corrupt instead of empty', async (t) => {
  const dir = await tempDir('audit-corrupt-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, CLOUD_AUDIT_FILENAME), 'null', 'utf8');
  const log = new CloudAuditLog({ dataDir: dir });
  await assert.rejects(() => log.load(), (error) => error.code === 'ecpan-cloud-audit-store-corrupt');
});

test('a recorded entry carries no stack, cause or raw provider error', async (t) => {
  const dir = await tempDir('audit-shape-');
  t.after(() => removeDir(dir));
  const log = new CloudAuditLog({ dataDir: dir });
  await log.load();
  const recorded = await log.record({ ...BASE, providerCode: 'CDP_METHOD_TIMEOUT' });
  assert.equal(recorded.providerCode, 'CDP_METHOD_TIMEOUT');
  assert.deepEqual(Object.keys(recorded).sort(), [...CLOUD_AUDIT_FIELDS]
    .filter((field) => field in recorded)
    .sort());
  assert.equal('stack' in recorded, false);
  assert.equal('cause' in recorded, false);
});
