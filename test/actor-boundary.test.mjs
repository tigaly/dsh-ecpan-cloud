import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudAuditLog } from '../src/cloud/audit.mjs';
import { CloudConfigStore } from '../src/cloud/config.mjs';
import { CloudConnection } from '../src/cloud/connection.mjs';
import { CloudGrantStore } from '../src/cloud/grants.mjs';
import { createEcpanCloudService } from '../src/cloud/service.mjs';
import { TransportRegistry } from '../src/cloud/transport.mjs';
import { createFakeChannel, createFakeClient, removeDir, serviceCall, tempDir } from './helpers.mjs';

/**
 * The identity boundary of the provider seam.
 *
 * `drive.info` and `drive.parents` used to be built by spreading the caller's whole
 * input (or reference) into the provider arguments. A personal-space call **must**
 * carry `actor` — that is the only place the identity comes from — so the identity
 * field was forwarded to the provider by construction. It did not fail only because
 * the vendored adapter's `toDriveFileReference` silently drops unknown keys
 * (`vendor/ecpan-cloud/adapter/src/drive.js:38-56`); a transport that validates its
 * argument key set would refuse the call.
 *
 * These cases assert the boundary from both sides, which is what makes the strip
 * safe rather than merely quiet:
 *
 * 1. the provider receives the **address** (`appFileId`/`parentId`/`rootUsn`/
 *    `providerId`) and never `actor`;
 * 2. the identity check still runs, and still runs *first* — a wrong identity is
 *    refused with zero provider calls;
 * 3. the identity is not lost: it stays in the audit entry, which is the only
 *    consumer that is supposed to see it.
 */

const ACCOUNT = 'u-alpha';
const PROVIDER_ID = 'bot-1';
const MD5 = '900150983cd24fb0d6963f7d28e17f72';
const SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

function driveMetadata() {
  return {
    resource: { kind: 'drive-file', id: 'f1', parentId: '-2' },
    appFileId: 'f1', parentId: '-2', rootUsn: ACCOUNT, fileName: 'alpha.txt',
    fileType: 2, diskType: 1, fileSize: 3, fileMd5: MD5, version: '7',
  };
}

/** A real file under the download temp root: `#registerDownloaded` re-hashes it. */
async function artifact(dir, name = 'artifact.bin') {
  const root = join(dir, 'downloads');
  await mkdir(root, { recursive: true });
  const path = join(root, name);
  await writeFile(path, 'abc');
  return { path, sizeBytes: 3, hash: { md5: MD5, sha256: SHA256 }, contentType: 'text/plain' };
}

/** A transport seam that records exactly what the provider was handed. */
function transportFixture() {
  const calls = [];
  return {
    calls,
    drive: {
      getFileInfo: async (input) => {
        calls.push({ op: 'drive.info', input });
        return driveMetadata();
      },
      getParents: async (input) => {
        calls.push({ op: 'drive.parents', input });
        return [{ appFileId: '-2', parentId: null, fileName: 'root' }];
      },
    },
  };
}

async function fixture(t, { transport = transportFixture() } = {}) {
  const dir = await tempDir('actor-boundary-');
  const epochStore = new AccountEpochStore({ dataDir: dir });
  const configStore = new CloudConfigStore({ dataDir: dir });
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([epochStore.load(), configStore.load(), grantStore.load(), auditLog.load()]);
  const connection = new CloudConnection({
    client: createFakeClient({
      bots: [{ botId: PROVIDER_ID, identity: { accountId: ACCOUNT }, channel: createFakeChannel({ accountId: ACCOUNT }), ready: true }],
    }),
    epochStore,
  });
  const service = createEcpanCloudService({
    connection, configStore, grantStore, auditLog,
    transport: new TransportRegistry(() => transport),
    env: { ECPAN_DOWNLOAD_TEMP_DIR: join(dir, 'downloads') },
  });
  await configStore.save(PROVIDER_ID, {
    enabled: true,
    domains: { drive: true, groups: true, collaboration: true, knowledge: true },
  });
  t.after(async () => {
    await service.close();
    await removeDir(dir);
  });
  return { service, transport, auditLog, dir };
}

/** The one Grant these cases need: the whole personal drive, read-only, not recursive. */
async function driveReadGrant(service) {
  return service.grants.create({
    callerId: 'iface:test',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
  });
}

test('drive.info 的 provider 入参不含 actor，地址链完整保留', async (t) => {
  const { service, transport, auditLog } = await fixture(t);
  const allowed = await driveReadGrant(service);

  // The address is spelled in the call itself (no `reference` wrapper), which is the
  // shape the old `...reference` spread forwarded wholesale.
  const result = await service.drive.info(serviceCall(allowed.grantId), {
    providerId: PROVIDER_ID,
    actor: ACCOUNT,
    appFileId: 'f1',
    parentId: '-2',
    rootUsn: ACCOUNT,
    fileType: 2,
    diskType: 1,
  });

  assert.equal(result.data.appFileId, 'f1');
  const info = transport.calls.filter((call) => call.op === 'drive.info');
  assert.equal(info.length, 1, '一次 drive.info 只应产生一次 provider 调用');
  assert.equal(Object.hasOwn(info[0].input, 'actor'), false,
    'drive.info 的 provider 入参不得带 actor（身份不是地址）');
  // The strip removes identity, not the values the provider needs.
  assert.deepEqual(
    {
      providerId: info[0].input.providerId,
      appFileId: info[0].input.appFileId,
      parentId: info[0].input.parentId,
      rootUsn: info[0].input.rootUsn,
      diskType: info[0].input.diskType,
    },
    { providerId: PROVIDER_ID, appFileId: 'f1', parentId: '-2', rootUsn: ACCOUNT, diskType: 1 },
    '地址取值链（appFileId/parentId/rootUsn/diskType）必须原样到达 provider',
  );

  // The identity is not deleted from the system: it is still what the audit says,
  // and it is the field the personal-space rule was checked against.
  const started = auditLog.list().find((entry) => entry.action === 'drive.info' && entry.outcome === 'started');
  assert.ok(started !== undefined, 'drive.info 必须留下审计记录');
  assert.equal(started.actorId, ACCOUNT, '身份只剩审计与校验用途：它仍在审计记录里');
});

test('drive.parents 的 provider 入参不含 actor，地址链完整保留', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await driveReadGrant(service);

  const result = await service.drive.parents(serviceCall(allowed.grantId), {
    providerId: PROVIDER_ID,
    actor: ACCOUNT,
    parentId: -2,
    rootUsn: ACCOUNT,
  });

  assert.equal(result.data[0].fileName, 'root');
  const parents = transport.calls.filter((call) => call.op === 'drive.parents');
  assert.equal(parents.length, 1, '一次 drive.parents 只应产生一次 provider 调用');
  assert.equal(Object.hasOwn(parents[0].input, 'actor'), false,
    'drive.parents 的 provider 入参不得带 actor（身份不是地址）');
  assert.deepEqual(
    { providerId: parents[0].input.providerId, parentId: parents[0].input.parentId, rootUsn: parents[0].input.rootUsn },
    { providerId: PROVIDER_ID, parentId: -2, rootUsn: ACCOUNT },
    'parentId/rootUsn 取值链必须原样到达 provider',
  );
});

test('drive.read 的 provider 入参不含 actor，下载选项仍原样转发', async (t) => {
  const transport = transportFixture();
  const { service, dir } = await fixture(t, { transport });
  transport.drive.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'drive.read', input, options });
    return { metadata: driveMetadata(), artifact: await artifact(dir) };
  };
  const allowed = await service.grants.create({
    callerId: 'iface:test',
    scopes: ['drive.read', 'artifacts.lease'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
  });

  // `drive.read` reaches `#materialize` with `input.reference ?? input`, so a caller
  // that spells the address in the call itself is the shape the old spread forwarded
  // wholesale — the same defect as `drive.info`/`drive.parents`, one operation over.
  const result = await service.drive.read(serviceCall(allowed.grantId), {
    providerId: PROVIDER_ID,
    actor: ACCOUNT,
    appFileId: 'f1',
    parentId: '-2',
    rootUsn: ACCOUNT,
    fileType: 2,
    diskType: 1,
    download: { allowedHosts: ['files.example.test'], maxBytes: 1024 },
  });

  assert.equal(result.data.artifact.bytes, 3, '下载仍必须成功并登记 artifact');
  const read = transport.calls.filter((call) => call.op === 'drive.read');
  assert.equal(read.length, 1, '一次 drive.read 只应产生一次 provider 调用');
  assert.equal(Object.hasOwn(read[0].input, 'actor'), false,
    'drive.read 的 provider 入参不得带 actor（身份不是地址）');
  assert.deepEqual(
    { providerId: read[0].input.providerId, appFileId: read[0].input.appFileId, parentId: read[0].input.parentId, rootUsn: read[0].input.rootUsn },
    { providerId: PROVIDER_ID, appFileId: 'f1', parentId: '-2', rootUsn: ACCOUNT },
    '地址取值链必须原样到达 provider',
  );
  // The strip is about the address only: the second argument is untouched.
  assert.deepEqual(read[0].options.allowedHosts, ['files.example.test'], '下载选项必须原样转发');
  assert.equal(read[0].options.maxBytes, 1024);
});

test('对照：错身份在 provider 之前就被拒绝，0 次 provider 调用', async (t) => {
  const { service, transport } = await fixture(t);
  const allowed = await driveReadGrant(service);
  const wrongIdentity = { providerId: PROVIDER_ID, actor: 'u-somebody-else' };

  await assert.rejects(
    () => service.drive.info(serviceCall(allowed.grantId), {
      ...wrongIdentity, appFileId: 'f1', parentId: '-2', rootUsn: ACCOUNT,
    }),
    (error) => {
      assert.equal(error.code, 'PERSONAL_ACTOR_MISMATCH', `expected a named identity refusal, got ${String(error?.code)}`);
      return true;
    },
  );
  await assert.rejects(
    () => service.drive.parents(serviceCall(allowed.grantId), {
      ...wrongIdentity, parentId: -2, rootUsn: ACCOUNT,
    }),
    (error) => error.code === 'PERSONAL_ACTOR_MISMATCH',
  );

  // The strip must not have removed the check that gave the field its purpose.
  assert.deepEqual(transport.calls, [], '错身份必须在任何 provider 调用之前被拒绝');

  // And a call with no actor at all is refused too (the identifier check refuses the
  // missing field before the personal-space rule sees it), so its absence can never
  // become "no check".
  await assert.rejects(
    () => service.drive.info(serviceCall(allowed.grantId), { providerId: PROVIDER_ID, appFileId: 'f1', parentId: '-2' }),
    (error) => {
      assert.equal(error.code, 'INVALID_ARGUMENT', 'actor 是个人盘的必填身份，缺失时具名拒绝');
      return true;
    },
  );
  assert.deepEqual(transport.calls, [], '没有身份就没有 provider 调用');
});
