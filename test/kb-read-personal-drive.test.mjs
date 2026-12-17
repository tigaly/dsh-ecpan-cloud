import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudAuditLog } from '../src/cloud/audit.mjs';
import { CloudConfigStore } from '../src/cloud/config.mjs';
import { CloudConnection } from '../src/cloud/connection.mjs';
import { CloudGrantStore } from '../src/cloud/grants.mjs';
import { createEcpanCloudService } from '../src/cloud/service.mjs';
import { TransportRegistry } from '../src/cloud/transport.mjs';
import { CloudError } from '../src/contract/index.mjs';
import {
  CITATION_DEFAULT_TTL_MS,
  CITATION_VERSION,
  createCitation,
  decodeCitation,
} from '../src/kb/citation.mjs';
import { createFakeChannel, createFakeClient, removeDir, serviceCall, tempDir } from './helpers.mjs';

/**
 * `kb_read` on a **personal-drive** root.
 *
 * ## The defect these tests exist for
 * `kb_read` takes only a `citationId` (that is its contract), but the personal-drive
 * plane's `getfileinfo.do` **requires** `rootUsn` and `parentId` — the vendored
 * adapter refuses the call without them (`vendor/ecpan-cloud/adapter/src/drive.js:55`).
 * The citation payload carried neither, so a citation-only read had nothing to pass
 * and answered `INVALID_ARGUMENT`. IM-group and cloud-disk hits were unaffected
 * because their planes address files by `groupId`/`dirId` instead.
 *
 * The old suite was green because its fake ignored `rootUsn` — "green tests, broken
 * in the field". The fake below is therefore built the other way around: it **fails
 * the way the provider fails**, for every required field, and it also refuses a call
 * addressed to a different file than the one the citation pins. A test cannot pass
 * by accident here; it has to supply exactly what the provider demands.
 *
 * ## Why `actor` is not part of the citation
 * `actor` is the signed-in identity, not an address: `#execute` derives it from
 * `input.actor` for the personal space and compares it with the connected
 * `cloudSubject` (`evaluateCloudAccess`). Putting it in the token would let a
 * reference assert who is reading it — the token would authenticate itself — so it
 * stays out of the payload whitelist and is only ever read from the Host input.
 *
 * It is not part of the **provider call** either. `drive.info` takes an address
 * (`appFileId`, `rootUsn`, `parentId`) and has no business receiving an identity:
 * the vendored `toDriveFileReference` only survives an extra key because it drops
 * unknown keys, and a transport that validates its argument key set would refuse
 * the call outright. The fixture below therefore *refuses* an actor in the call
 * body rather than requiring one, so identity keeps exactly one source (`#execute`)
 * and one place it is proved.
 */

const SECRET = 'test-citation-secret-0123456789';
const MD5 = '900150983cd24fb0d6963f7d28e17f72';
const SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const DOWNLOAD = Object.freeze({ allowedHosts: ['files.example.test'], maxBytes: 1024 });

const PROVIDER_ID = 'bot-1';
const ACCOUNT = 'u-alpha';
const ROOT_ID = 'drive--2-recursive';
const FILE_ID = 'f1';
/** The file's folder — *not* the Grant root, so "fell back to the root" is visible. */
const FILE_PARENT = '517025';
/** The space creator's USN, the provider's `rootUsn`. */
const ROOT_USN = '10054994';

// ---------------------------------------------------------------- fixtures

function driveMetadata(overrides = {}) {
  return {
    resource: { kind: 'drive-file', id: FILE_ID, parentId: FILE_PARENT },
    appFileId: FILE_ID,
    parentId: FILE_PARENT,
    rootUsn: ROOT_USN,
    fileName: '数智能力开发组管理总控表.md',
    fileType: 2,
    diskType: 1,
    fileSize: 3,
    fileMd5: MD5,
    version: '7',
    ...overrides,
  };
}

/**
 * A transport that enforces the **personal-drive contract** instead of ignoring it.
 *
 * Every refusal is a named `INVALID_ARGUMENT` whose `reason` says which field was
 * missing, so a failure reports "the service did not send `rootUsn`" rather than a
 * generic upstream error.
 *
 * @param {object} [options]
 * @param {{rootUsn: string, parentId: string|number}} [options.expected]
 *   the address this fixture's citation/account pin. Re-settable, so one test can
 *   also exercise the numeric `parentId` spelling.
 */
function createContractTransport({ expected } = {}) {
  const calls = [];
  const state = {
    dir: null,
    expected: expected ?? { rootUsn: ROOT_USN, parentId: FILE_PARENT },
  };
  const record = (op, input, options) => { calls.push({ op, input, options }); };

  /**
   * What `getfileinfo.do` requires (vendor adapter line 55) — the address, and
   * nothing about who is asking.
   */
  function assertDriveCall(input) {
    if (typeof input.appFileId !== 'string' || !input.appFileId) {
      throw new CloudError('INVALID_ARGUMENT', 'drive.info requires appFileId.', { reason: 'appFileId-missing' });
    }
    if (typeof input.rootUsn !== 'string' || !input.rootUsn) {
      throw new CloudError('INVALID_ARGUMENT',
        'rootUsn/fileCreator are required for getfileinfo.', { reason: 'rootUsn-missing' });
    }
    if (input.parentId === undefined || input.parentId === null || input.parentId === '') {
      throw new CloudError('INVALID_ARGUMENT',
        'rootUsn/fileCreator and parentId are required for getfileinfo.', { reason: 'parentId-missing' });
    }
    // Identity is not part of an address. `#execute` has already bound `input.actor`
    // to the connected `cloudSubject`, so a personal-drive call that still carried an
    // actor would be asserting an identity to the provider on the caller's behalf —
    // the extra argument this fixture refuses (a strict transport that validates its
    // key set would refuse it too; the vendored adapter only drops it silently).
    if (Object.hasOwn(input, 'actor')) {
      throw new CloudError('INVALID_ARGUMENT',
        'A personal-drive call must not carry the actor as a provider argument.',
        { reason: 'actor-in-provider-arguments' });
    }
    if (input.rootUsn !== state.expected.rootUsn
      || String(input.parentId) !== String(state.expected.parentId)) {
      throw new CloudError('INVALID_ARGUMENT',
        'The drive call was addressed with the wrong identifier.', { reason: 'address-mismatch' });
    }
    return input;
  }

  const transport = {
    calls,
    /** The fixture's temp directory (the download destination lives under it). */
    setDir(dir) { state.dir = dir; },
    /** Point the contract at another address for the next call. */
    expect(next) { state.expected = next; },
    drive: {
      getFileInfo: async (input) => {
        record('drive.info', input);
        assertDriveCall(input);
        return driveMetadata({ parentId: state.expected.parentId });
      },
      downloadFile: async (input, options) => {
        record('drive.read', input, options);
        // The download is addressed from the *fresh* metadata, so it carries the same
        // required fields; a wrong address is refused here too (never "read anyway").
        assertDriveCall(input);
        return {
          metadata: driveMetadata({ parentId: state.expected.parentId }),
          artifact: await artifact(state.dir, `${input.appFileId}-${calls.length}.bin`),
        };
      },
    },
  };
  return transport;
}

async function artifact(dir, name) {
  const root = join(dir, 'downloads');
  await mkdir(root, { recursive: true });
  const path = join(root, name);
  await writeFile(path, 'abc');
  return { path, sizeBytes: 3, hash: { md5: MD5, sha256: SHA256 }, contentType: 'text/markdown' };
}

async function fixture(t, { transport, prefix }) {
  const dir = await tempDir(prefix);
  const epochStore = new AccountEpochStore({ dataDir: dir });
  const configStore = new CloudConfigStore({ dataDir: dir });
  const grantStore = new CloudGrantStore({ dataDir: dir });
  const auditLog = new CloudAuditLog({ dataDir: dir });
  await Promise.all([epochStore.load(), configStore.load(), grantStore.load(), auditLog.load()]);
  const channel = createFakeChannel({ accountId: ACCOUNT });
  const client = createFakeClient({
    bots: [{
      botId: PROVIDER_ID,
      satoriId: 'satori-1',
      identity: { accountId: ACCOUNT, displayName: 'Account A' },
      channel,
      ready: true,
    }],
  });
  const connection = new CloudConnection({ client, epochStore });
  const service = createEcpanCloudService({
    connection,
    configStore,
    grantStore,
    auditLog,
    transport: new TransportRegistry(() => transport),
    citationSecret: SECRET,
    env: { ECPAN_DOWNLOAD_TEMP_DIR: join(dir, 'downloads') },
  });
  await configStore.save(PROVIDER_ID, {
    enabled: true,
    domains: { knowledge: true, drive: true },
  });
  t.after(async () => {
    await service.close();
    await removeDir(dir);
  });
  return { service, dir };
}

/** The caller's Grant: the whole personal drive, walked recursively. */
function driveGrant() {
  return {
    callerId: 'iface:test',
    scopes: ['knowledge.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: true }],
    enabled: true,
  };
}

/**
 * The payload every citation of this fixture pins. `addressing` is what the fix
 * adds; omitting it mints the **old shape** the field reproduced.
 *
 * `groupId` is required by the payload shape on *every* plane, drive included, and a
 * personal-drive root has no group to compare it with — the verifier only checks that
 * axis for a group-scoped root (`service.mjs:1419-1423`). The personal space's own
 * root sentinel is used so the value is honest rather than invented.
 */
function citationPayload({ grantId, accountEpoch, addressing = {} }) {
  return {
    documentId: FILE_ID,
    revision: { md5: MD5, parserVersion: 2 },
    rootId: ROOT_ID,
    kind: 'drive-file',
    groupId: '-2',
    providerId: PROVIDER_ID,
    accountEpoch,
    grantId,
    ...addressing,
  };
}

function mint({ payload }) {
  return createCitation({ payload, secret: SECRET, ttlMs: CITATION_DEFAULT_TTL_MS });
}

/** A correctly signed token whose head this test built by hand (forged payloads). */
function signHead(fields, { now = Date.now(), ttlMs = CITATION_DEFAULT_TTL_MS } = {}) {
  const head = Buffer.from(JSON.stringify({
    v: CITATION_VERSION, iat: now, exp: now + ttlMs, ...fields,
  }), 'utf8').toString('base64url');
  const signature = createHmac('sha256', SECRET).update(head, 'utf8').digest('base64url');
  return `${head}.${signature}`;
}

function ops(transport, name = null) {
  return transport.calls.map((entry) => entry.op).filter((op) => name === null || op === name);
}

// ------------------------------------------------------------------- cases

test('a citation that pins rootUsn/parentId reads a personal-drive file', async (t) => {
  const transport = createContractTransport();
  const { service, dir } = await fixture(t, { transport, prefix: 'kb-drive-citation-' });
  transport.setDir(dir);
  const grant = await service.grants.create(driveGrant());
  const account = await service.account({});

  // 1a. Both values travel *inside the signed token*: `kb_read` passes only a citationId.
  const citationId = mint({
    payload: citationPayload({
      grantId: grant.grantId,
      accountEpoch: account.accountEpoch,
      addressing: { rootUsn: ROOT_USN, parentId: FILE_PARENT },
    }),
  });
  const decoded = decodeCitation({ token: citationId, secret: SECRET });
  assert.equal(decoded.ok, true);
  assert.equal(decoded.payload.rootUsn, ROOT_USN, 'the USN must round-trip through the token');
  assert.equal(decoded.payload.parentId, FILE_PARENT, 'the folder must round-trip through the token');

  const result = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: PROVIDER_ID,
    actor: ACCOUNT,
    citationId,
    download: DOWNLOAD,
  });

  const info = transport.calls.find((entry) => entry.op === 'drive.info');
  // The provider demands all three; the service supplied all three from the right places.
  assert.equal(info.input.appFileId, FILE_ID);
  assert.equal(info.input.rootUsn, ROOT_USN, 'rootUsn came from the citation payload');
  assert.equal(String(info.input.parentId), FILE_PARENT,
    'parentId came from the citation payload, not the Grant root');
  assert.notEqual(String(info.input.parentId), '-2', 'the root fallback would have been the bug');
  assert.equal(Object.hasOwn(info.input, 'actor'), false,
    'identity is not a provider argument: #execute already bound it to cloudSubject');
  // The download is addressed from the fresh metadata with the same values.
  const read = transport.calls.find((entry) => entry.op === 'drive.read');
  assert.equal(read.input.rootUsn, ROOT_USN);
  assert.equal(String(read.input.parentId), FILE_PARENT);
  assert.equal(result.data.artifact.bytes, 3);
  assert.equal(result.data.citation.resource.id, FILE_ID);
  assert.deepEqual(ops(transport), ['drive.info', 'drive.read'], 'no other provider call was needed');

  // 1b. The provider also reports the numeric spelling (the `-2` root sentinel is a
  //     number), so a numeric `parentId` must round-trip unchanged instead of being
  //     cast into a different token.
  transport.calls.length = 0;
  transport.expect({ rootUsn: ROOT_USN, parentId: 517025 });
  const numericCitation = mint({
    payload: citationPayload({
      grantId: grant.grantId,
      accountEpoch: account.accountEpoch,
      addressing: { rootUsn: ROOT_USN, parentId: 517025 },
    }),
  });
  const numericDecoded = decodeCitation({ token: numericCitation, secret: SECRET });
  assert.equal(numericDecoded.payload.parentId, 517025, 'a safe integer must stay a number, not a string');
  const numeric = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: PROVIDER_ID, actor: ACCOUNT, citationId: numericCitation, download: DOWNLOAD,
  });
  const numericInfo = transport.calls.find((entry) => entry.op === 'drive.info');
  assert.equal(typeof numericInfo.input.parentId, 'number');
  assert.equal(numericInfo.input.parentId, 517025);
  assert.equal(numeric.data.artifact.bytes, 3);
});

test('a legacy citation without rootUsn is refused by name and downloads nothing', async (t) => {
  const transport = createContractTransport();
  const { service, dir } = await fixture(t, { transport, prefix: 'kb-drive-legacy-miss-' });
  transport.setDir(dir);
  const grant = await service.grants.create(driveGrant());
  const account = await service.account({});

  // The old shape, which is exactly what the field produced: no addressing fields.
  const citationId = mint({
    payload: citationPayload({ grantId: grant.grantId, accountEpoch: account.accountEpoch }),
  });
  const decoded = decodeCitation({ token: citationId, secret: SECRET });
  assert.equal(decoded.ok, true);
  assert.equal(Object.hasOwn(decoded.payload, 'rootUsn'), false, 'the fixture really is the legacy shape');
  assert.equal(Object.hasOwn(decoded.payload, 'parentId'), false);

  // No `input.rootUsn` either: the provider contract rejects the call by name.
  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: PROVIDER_ID, actor: ACCOUNT, citationId, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.equal(error.reason, 'rootUsn-missing', 'the provider named the missing contract field');
      return true;
    },
  );
  assert.deepEqual(ops(transport), ['drive.info'], 'the refusal happens at metadata, before any bytes');
  assert.equal(ops(transport, 'drive.read').length, 0, 'not one download request was made');
});

test('the actor can only come from the Host, never from the citation', async (t) => {
  const transport = createContractTransport();
  const { service, dir } = await fixture(t, { transport, prefix: 'kb-drive-actor-' });
  transport.setDir(dir);
  const grant = await service.grants.create(driveGrant());
  const account = await service.account({});
  const base = citationPayload({
    grantId: grant.grantId,
    accountEpoch: account.accountEpoch,
    addressing: { rootUsn: ROOT_USN, parentId: FILE_PARENT },
  });

  // 3a. Minting refuses the field outright: `actor` is not part of the citation
  //     vocabulary, so it cannot be "carried but ignored" either.
  assert.throws(
    () => mint({ payload: { ...base, actor: ACCOUNT } }),
    (error) => {
      assert.equal(error.code, 'CITATION_INVALID_PAYLOAD');
      assert.match(error.message, /actor/u);
      return true;
    },
    'a citation payload must not accept actor',
  );

  // 3b. A *correctly signed* forged token cannot smuggle it in either: the verifier
  //     rejects the head within the payload whitelist, before any provider call.
  const smuggled = signHead({ ...base, actor: 'somebody-else' });
  const decoded = decodeCitation({ token: smuggled, secret: SECRET });
  assert.equal(decoded.ok, false);
  assert.equal(decoded.code, 'CITATION_MALFORMED');
  assert.equal(decoded.reason, 'invalid-payload');
  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: PROVIDER_ID, actor: ACCOUNT, citationId: smuggled, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'CITATION_MALFORMED');
      assert.equal(error.reason, 'invalid-payload');
      return true;
    },
  );
  assert.deepEqual(ops(transport), [], 'a forged actor never reaches the provider');

  // 3c. Without a Host-supplied identity the read is refused before the provider,
  //     even though the token itself is valid: identity has no other source.
  const citationId = mint({ payload: base });
  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: PROVIDER_ID, citationId, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      return true;
    },
  );
  assert.deepEqual(ops(transport), [], 'no actor, no provider call');

  // 3c-bis. "Identity is used" is a different claim from "identity is sent". A
  //     *wrong* actor is refused by `#execute`'s personal-actor rule
  //     (`evaluateCloudAccess`: `actor === cloudSubject`) before any provider call,
  //     even though the citation is valid and an identity was supplied. Now that the
  //     actor is no longer a provider argument, this is the assertion that keeps the
  //     identity check *tested* instead of merely deleted.
  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: PROVIDER_ID, actor: 'u-somebody-else', citationId, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'PERSONAL_ACTOR_MISMATCH', 'the actor rule refused the call');
      return true;
    },
  );
  assert.deepEqual(ops(transport), [], 'a mismatched identity never reaches the provider');

  // 3d. The legitimate path, with the identity supplied by the Host, reads.
  transport.calls.length = 0;
  const result = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: PROVIDER_ID, actor: ACCOUNT, citationId, download: DOWNLOAD,
  });
  const info = transport.calls.find((entry) => entry.op === 'drive.info');
  assert.equal(Object.hasOwn(info.input, 'actor'), false,
    'the only source of the identity is input.actor, and it never reaches the transport');
  assert.equal(result.data.artifact.bytes, 3);
});

test('a legacy citation still reads when the caller passes rootUsn and parentId', async (t) => {
  const transport = createContractTransport();
  const { service, dir } = await fixture(t, { transport, prefix: 'kb-drive-legacy-hit-' });
  transport.setDir(dir);
  const grant = await service.grants.create(driveGrant());
  const account = await service.account({});

  // Old-shape token: it pins neither value, so the caller's explicit address must win.
  const citationId = mint({
    payload: citationPayload({ grantId: grant.grantId, accountEpoch: account.accountEpoch }),
  });
  const result = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: PROVIDER_ID,
    actor: ACCOUNT,
    citationId,
    rootUsn: ROOT_USN,
    // The explicit reference is where a caller-stated folder belongs (`input.parentId`
    // alone is not part of the resolution chain: the resource is the addressing form).
    resource: { kind: 'drive-file', id: FILE_ID, parentId: FILE_PARENT },
    download: DOWNLOAD,
  });

  const info = transport.calls.find((entry) => entry.op === 'drive.info');
  assert.equal(info.input.rootUsn, ROOT_USN, 'input.rootUsn wins over the (absent) payload value');
  assert.equal(String(info.input.parentId), FILE_PARENT, 'the explicit reference wins over the Grant root');
  assert.equal(result.data.artifact.bytes, 3);
  assert.deepEqual(ops(transport), ['drive.info', 'drive.read']);
});
