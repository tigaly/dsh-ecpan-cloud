import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudAuditLog } from '../src/cloud/audit.mjs';
import { CloudConfigStore } from '../src/cloud/config.mjs';
import { CloudConnection } from '../src/cloud/connection.mjs';
import { CloudGrantStore } from '../src/cloud/grants.mjs';
import { createEcpanCloudService } from '../src/cloud/service.mjs';
import { TransportRegistry } from '../src/cloud/transport.mjs';
import { createFakeChannel, createFakeClient, removeDir, serviceCall, tempDir, uuid } from './helpers.mjs';

const MD5 = '900150983cd24fb0d6963f7d28e17f72';
const SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

function driveMetadata() {
  return {
    resource: { kind: 'drive-file', id: 'f1', parentId: '-2' },
    appFileId: 'f1', parentId: '-2', rootUsn: 'u-alpha', fileName: 'alpha.txt',
    fileType: 2, diskType: 1, fileSize: 3, fileMd5: MD5, version: '7',
  };
}

function groupMetadata() {
  return {
    resource: { kind: 'group-file', id: 'gf1', groupId: '1', dirId: '0' },
    id: 'gf1', fileId: 'gf1', groupId: '1', dirId: '0', name: 'group.txt', fileName: 'group.txt',
    type: 'file', fileSize: 3, fileMd5: MD5,
  };
}

function transportFixture({ downloaded = {} } = {}) {
  const calls = [];
  const record = (op, input, options) => { calls.push({ op, input, options }); };
  const driveResult = () => downloaded.drive ?? { metadata: driveMetadata(), artifact: downloaded.artifact };
  const groupResult = () => downloaded.groups ?? { metadata: groupMetadata(), artifact: downloaded.artifact };
  return {
    calls,
    drive: {
      list: async (input) => { record('drive.list', input); return { items: [driveMetadata()], complete: true }; },
      getFileInfo: async (input) => { record('drive.info', input); return driveMetadata(); },
      getParents: async (input) => {
        record('drive.parents', input);
        return [{ appFileId: '-2', parentId: null, fileName: 'root' }];
      },
      capacity: async (input) => {
        record('drive.capacity', input);
        return { unit: 'bytes', quotaBytes: 100, usedBytes: 3, remainingBytes: 97 };
      },
      downloadFile: async (input, options) => { record('drive.read', input, options); return driveResult(); },
    },
    groups: {
      list: async (input) => { record('groups.list', input); return { items: [groupMetadata()], complete: 'unknown' }; },
      listDirectories: async (input) => {
        record('groups.listDirectories', input);
        return { items: [{ id: 'd1', groupId: '1', dirId: '0', name: 'dir', type: 'directory' }], coverage: { complete: 'unknown' } };
      },
      getPath: async (input) => { record('groups.path', input); return [{ id: '0', name: 'root' }]; },
      getFile: async (input) => { record('groups.getFile', input); return groupMetadata(); },
      downloadFile: async (input, options) => { record('groups.read', input, options); return groupResult(); },
    },
    collaboration: {
      list: async (input) => {
        record('collaboration.list', input);
        return { items: [{ ...driveMetadata(), inviteId: 'i1', source: 'own', permission: 'view-link' }], complete: true };
      },
      getPermissions: async (input) => {
        record('collaboration.permissions', input);
        return { appFileId: 'f1', inviteId: 'i1', permission: 'view-link' };
      },
      getFileInfo: async (input) => { record('collaboration.info', input); return driveMetadata(); },
      downloadFile: async (input, options) => { record('collaboration.read', input, options); return driveResult(); },
    },
    wps: {
      readWord: async (input) => {
        record('wps.readWord', input);
        return { appFileId: 'f1', officeType: 'w', representation: 'editor-live', readOnly: true, text: 'hello', contentEnd: 6 };
      },
      listExcelSheets: async (input) => {
        record('wps.listExcelSheets', input);
        return { appFileId: 'f1', officeType: 's', activeSheet: 'Sheet1', items: [{ index: 1, name: 'Sheet1' }] };
      },
      readExcel: async (input) => {
        record('wps.readExcel', input);
        return { appFileId: 'f1', officeType: 's', sheet: 'Sheet1', range: 'A1', value: 42 };
      },
      waitForPersistence: async (input) => {
        record('wps.waitForPersistence', input);
        if (input.download) return { status: 'download-verified', verified: true, attempts: 1, ...driveResult() };
        return { status: 'metadata-confirmed', verified: true, attempts: 1, metadata: driveMetadata() };
      },
    },
  };
}

async function fixture(t, { transport = transportFixture() } = {}) {
  const dir = await tempDir('read-operations-');
  const epochStore = new AccountEpochStore({ dataDir: dir });
  const configStore = new CloudConfigStore({ dataDir: dir });
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([epochStore.load(), configStore.load(), grantStore.load(), auditLog.load()]);
  const channel = createFakeChannel({ accountId: 'u-alpha' });
  const client = createFakeClient({
    bots: [{ botId: 'bot-1', identity: { accountId: 'u-alpha' }, channel, ready: true }],
  });
  const connection = new CloudConnection({ client, epochStore });
  const service = createEcpanCloudService({
    connection, configStore, grantStore, auditLog,
    transport: new TransportRegistry(() => transport),
    env: { ECPAN_DOWNLOAD_TEMP_DIR: join(dir, 'downloads') },
  });
  await configStore.save('bot-1', {
    enabled: true,
    domains: { drive: true, groups: true, collaboration: true, knowledge: true },
    groups: { authorizedGroupIds: ['g1'] },
  });
  t.after(async () => {
    await service.close();
    await removeDir(dir);
  });
  return { service, transport, dir, client };
}

async function grant(service, scopes, resources) {
  return service.grants.create({ callerId: 'iface:test', scopes, resources, enabled: true });
}

function personal(extra = {}) {
  return { providerId: 'bot-1', actor: 'u-alpha', ...extra };
}

async function artifact(dir, name = 'artifact.bin') {
  const root = join(dir, 'downloads');
  await mkdir(root, { recursive: true });
  const path = join(root, name);
  await writeFile(path, 'abc');
  return { path, sizeBytes: 3, hash: { md5: MD5, sha256: SHA256 }, contentType: 'text/plain' };
}

test('drive.info reads metadata through the transport with provider identity', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  const result = await service.drive.info(serviceCall(allowed.grantId), personal({ reference: driveMetadata() }));
  assert.equal(result.data.appFileId, 'f1');
  assert.equal(result.data.resource.kind, 'drive-file');
  assert.equal(transport.calls[0].op, 'drive.info');
  assert.equal(transport.calls[0].input.providerId, 'bot-1');
});

test('drive.parents returns the provider breadcrumb', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  const result = await service.drive.parents(serviceCall(allowed.grantId), personal({ parentId: -2, rootUsn: 'u-alpha' }));
  assert.equal(result.data[0].fileName, 'root');
  assert.equal(transport.calls[0].input.rootUsn, 'u-alpha');
});

test('drive.capacity returns byte quota metadata', async (t) => {
  const { service } = await fixture(t);
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  const result = await service.drive.capacity(serviceCall(allowed.grantId), personal());
  assert.equal(result.data.remainingBytes, 97);
});

test('drive.read returns a leased artifact and forwards bounded download options', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.drive.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'drive.read', input, options });
    return { metadata: driveMetadata(), artifact: await artifact(dir) };
  };
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  const result = await service.drive.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(),
    download: { allowedHosts: ['files.example.test'], maxBytes: 1024 },
  }));
  assert.equal(result.data.artifact.bytes, 3);
  assert.equal(result.data.artifact.hash.value, SHA256);
  assert.equal(result.data.citation.revision.representation, 'file');
  const call = transport.calls.at(-1);
  assert.deepEqual(call.options.allowedHosts, ['files.example.test']);
  assert.equal(call.options.maxBytes, 1024);
  assert.equal(call.options.expectedHashes.md5, MD5);
  assert.ok(call.options.destination.startsWith(join(dir, 'downloads')));
});

test('artifact renew and release use the same Grant root and remove the file', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.drive.downloadFile = async () => ({ metadata: driveMetadata(), artifact: await artifact(dir, 'lease.bin') });
  const root = { kind: 'drive-root', parentId: -2, recursive: false };
  const allowed = await grant(service, ['drive.read', 'artifacts.lease'], [root]);
  const downloaded = await service.drive.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(), download: { allowedHosts: ['files.example.test'] },
  }));
  const leaseId = downloaded.data.artifact.leaseId;
  const renewed = await service.artifacts.renew(serviceCall(allowed.grantId), personal({ leaseId, ttlMs: 1000 }));
  assert.equal(renewed.data.artifact.leaseId, leaseId);
  const released = await service.artifacts.release(serviceCall(allowed.grantId), personal({ leaseId }));
  assert.equal(released.data.released, true);
  await assert.rejects(() => access(downloaded.data.artifact.path));
});

test('download requires an explicit host whitelist before touching the transport', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  await assert.rejects(() => service.drive.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(), download: {},
  })), (error) => error.code === 'INVALID_ARGUMENT');
  assert.equal(transport.calls.length, 0);
});

test('download enforces the 120 MiB Service ceiling', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  await assert.rejects(() => service.drive.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(),
    download: { allowedHosts: ['files.example.test'], maxBytes: 120 * 1024 * 1024 + 1 },
  })), (error) => error.code === 'TOO_LARGE');
  assert.equal(transport.calls.length, 0);
});

test('groups.listDirectories reads directory entries with honest coverage', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['groups.read'], [{ kind: 'group-space', groupId: 'g1', dirId: 0 }]);
  const result = await service.groups.listDirectories(serviceCall(allowed.grantId), { providerId: 'bot-1', groupId: 'g1', dirId: 0 });
  assert.equal(result.data.items[0].fileName, 'dir');
  assert.equal(result.coverage.complete, 'unknown');
  assert.equal(transport.calls[0].input.providerId, 'bot-1');
});

test('groups.path and getPath read the same breadcrumb operation', async (t) => {
  const { service } = await fixture(t);
  const allowed = await grant(service, ['groups.read'], [{ kind: 'group-space', groupId: 'g1', dirId: 0 }]);
  const input = { providerId: 'bot-1', groupId: 'g1', dirId: 0 };
  const first = await service.groups.path(serviceCall(allowed.grantId), input);
  const second = await service.groups.getPath(serviceCall(allowed.grantId), input);
  assert.equal(first.data[0].name, 'root');
  assert.deepEqual(second.data, first.data);
});

test('groups.getFile returns one exact file', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['groups.read'], [{ kind: 'group-space', groupId: 'g1', dirId: 0 }]);
  const result = await service.groups.getFile(serviceCall(allowed.grantId), {
    providerId: 'bot-1', groupId: 'g1', dirId: 0, fileId: 'gf1',
  });
  assert.equal(result.data.fileName, 'group.txt');
  assert.equal(transport.calls[0].input.fileId, 'gf1');
});

test('groups.read materializes a group file under the authorized directory', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.groups.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'groups.read', input, options });
    return { metadata: groupMetadata(), artifact: await artifact(dir, 'group.bin') };
  };
  const allowed = await grant(service, ['groups.read'], [{ kind: 'group-space', groupId: 'g1', dirId: 0 }]);
  const result = await service.groups.read(serviceCall(allowed.grantId), {
    providerId: 'bot-1', reference: groupMetadata(), download: { allowedHosts: ['files.example.test'] },
  });
  assert.equal(result.data.artifact.bytes, 3);
  assert.equal(result.data.citation.resource.kind, 'group-file');
  assert.equal(transport.calls.at(-1).input.groupId, '1');
});

test('collaboration.list returns office snapshots rather than live editor claims', async (t) => {
  const { service } = await fixture(t);
  const allowed = await grant(service, ['collaboration.read'], [{ kind: 'drive-root', parentId: -2, recursive: true }]);
  const result = await service.collaboration.list(serviceCall(allowed.grantId), personal({ source: 'own' }));
  assert.equal(result.data.live, false);
  assert.equal(result.data.representation, 'office-snapshot');
  assert.equal(result.data.items[0].inviteId, 'i1');
});

test('collaboration.permissions and info read exact document metadata', async (t) => {
  const { service } = await fixture(t);
  const allowed = await grant(service, ['collaboration.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  const permissions = await service.collaboration.permissions(serviceCall(allowed.grantId), personal({ reference: driveMetadata() }));
  const info = await service.collaboration.info(serviceCall(allowed.grantId), personal({ reference: driveMetadata() }));
  assert.equal(permissions.data.permission, 'view-link');
  assert.equal(info.data.live, false);
});

test('collaboration.read registers an office-snapshot artifact', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.collaboration.downloadFile = async () => ({ metadata: driveMetadata(), artifact: await artifact(dir, 'office.bin') });
  const allowed = await grant(service, ['collaboration.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  const result = await service.collaboration.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(), download: { allowedHosts: ['files.example.test'] },
  }));
  assert.equal(result.data.artifact.revision.representation, 'office-snapshot');
});

test('WPS readWord returns live text with a content revision', async (t) => {
  const { service } = await fixture(t);
  const allowed = await grant(service, ['collaboration.read'], [{ kind: 'drive-root', parentId: 'f1', recursive: false }]);
  const result = await service.wps.readWord(serviceCall(allowed.grantId), personal({ appFileId: 'f1', title: 'alpha' }));
  assert.equal(result.data.text, 'hello');
  assert.equal(result.data.revision.representation, 'editor-live');
  assert.equal(result.data.resource.id, 'f1');
});

test('WPS Excel sheet listing and range reads are implemented', async (t) => {
  const { service } = await fixture(t);
  const allowed = await grant(service, ['collaboration.read'], [{ kind: 'drive-root', parentId: 'f1', recursive: false }]);
  const sheets = await service.wps.listExcelSheets(serviceCall(allowed.grantId), personal({ appFileId: 'f1', title: 'alpha' }));
  const range = await service.wps.readExcel(serviceCall(allowed.grantId), personal({ appFileId: 'f1', title: 'alpha', range: 'A1' }));
  assert.equal(sheets.data.items[0].name, 'Sheet1');
  assert.equal(range.data.value, 42);
  assert.equal(range.data.revision.representation, 'editor-live');
});

test('WPS persistence can reconcile by metadata without downloading', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['collaboration.read'], [{ kind: 'drive-root', parentId: 'f1', recursive: false }]);
  const result = await service.wps.waitForPersistence(serviceCall(allowed.grantId), personal({
    appFileId: 'f1', title: 'alpha', reference: { appFileId: 'f1' }, expected: { fileMd5: MD5 },
  }));
  assert.equal(result.data.verified, true);
  assert.equal('artifact' in result.data, false);
  assert.equal(transport.calls[0].op, 'wps.waitForPersistence');
});

test('WPS persistence download is leased as an office snapshot', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.wps.waitForPersistence = async (input) => {
    transport.calls.push({ op: 'wps.waitForPersistence', input });
    return { status: 'download-verified', verified: true, metadata: driveMetadata(), artifact: await artifact(dir, 'wps.bin') };
  };
  const allowed = await grant(service, ['collaboration.read'], [{ kind: 'drive-root', parentId: 'f1', recursive: false }]);
  const result = await service.wps.waitForPersistence(serviceCall(allowed.grantId), personal({
    appFileId: 'f1', title: 'alpha', reference: { appFileId: 'f1' }, expected: { fileMd5: MD5 },
    download: { allowedHosts: ['files.example.test'] },
  }));
  assert.equal(result.data.artifact.revision.representation, 'office-snapshot');
  assert.equal(result.data.citation.resource.id, 'f1');
});

test('knowledge.read resolves an exact drive resource and materializes it', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.drive.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'drive.read', input, options });
    return { metadata: driveMetadata(), artifact: await artifact(dir, 'knowledge.bin') };
  };
  const root = { kind: 'drive-root', parentId: -2, recursive: false };
  const allowed = await grant(service, ['knowledge.read'], [root]);
  const result = await service.knowledge.read(serviceCall(allowed.grantId), personal({
    rootId: 'drive--2', rootUsn: 'u-alpha', resource: { kind: 'drive-file', id: 'f1', parentId: '-2' },
    download: { allowedHosts: ['files.example.test'] },
  }));
  assert.equal(result.data.artifact.bytes, 3);
  assert.equal(result.coverage.scannedCount, 1);
  assert.deepEqual(transport.calls.map((call) => call.op), ['drive.info', 'drive.read']);
});

test('knowledge.read also supports an exact group file reference', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.groups.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'groups.read', input, options });
    return { metadata: groupMetadata(), artifact: await artifact(dir, 'knowledge-group.bin') };
  };
  const allowed = await grant(service, ['knowledge.read'], [{ kind: 'group-space', groupId: 'g1', dirId: 0 }]);
  const result = await service.knowledge.read(serviceCall(allowed.grantId), {
    providerId: 'bot-1', rootId: 'group-1-0',
    resource: { kind: 'group-file', id: 'gf1', groupId: '1', dirId: '0' },
    download: { allowedHosts: ['files.example.test'] },
  });
  assert.equal(result.data.citation.resource.kind, 'group-file');
  assert.deepEqual(transport.calls.map((call) => call.op), ['groups.getFile', 'groups.read']);
});

test('closing the service removes every outstanding leased artifact', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.drive.downloadFile = async () => ({ metadata: driveMetadata(), artifact: await artifact(dir, 'close.bin') });
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  const result = await service.drive.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(), download: { allowedHosts: ['files.example.test'] },
  }));
  await service.close();
  await assert.rejects(() => access(result.data.artifact.path));
});

test('an artifact outside the controlled download root is rejected without deleting it', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  const outside = join(dir, 'outside.bin');
  await writeFile(outside, 'abc');
  transport.drive.downloadFile = async () => ({
    metadata: driveMetadata(),
    artifact: { path: outside, sizeBytes: 3, hash: { md5: MD5, sha256: SHA256 } },
  });
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  await assert.rejects(() => service.drive.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(), download: { allowedHosts: ['files.example.test'] },
  })), (error) => error.code === 'UPSTREAM_REJECTED');
  await access(outside);
});

test('an artifact lease cannot be renewed after the account epoch changes', async (t) => {
  const transport = transportFixture();
  const { service, dir, client } = await fixture(t, { transport });
  transport.drive.downloadFile = async () => ({ metadata: driveMetadata(), artifact: await artifact(dir, 'epoch.bin') });
  const root = { kind: 'drive-root', parentId: -2, recursive: false };
  const allowed = await grant(service, ['drive.read', 'artifacts.lease'], [root]);
  const downloaded = await service.drive.read(serviceCall(allowed.grantId), personal({
    reference: driveMetadata(), download: { allowedHosts: ['files.example.test'] },
  }));
  client.setBot('bot-1', {
    identity: { accountId: 'u-beta' },
    channel: createFakeChannel({ accountId: 'u-beta' }),
  });
  await assert.rejects(() => service.artifacts.renew(serviceCall(allowed.grantId), personal({
    actor: 'u-beta', leaseId: downloaded.data.artifact.leaseId,
  })), (error) => error.code === 'STALE_RESOURCE');
});

test('a transport call cannot smuggle a second provider through a nested reference', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await grant(service, ['drive.read'], [{ kind: 'drive-root', parentId: -2, recursive: false }]);
  await service.drive.info(serviceCall(allowed.grantId), personal({
    reference: { ...driveMetadata(), providerId: 'bot-2' },
  }));
  assert.equal(transport.calls[0].input.providerId, 'bot-1');
});
