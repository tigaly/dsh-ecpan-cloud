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
import { CloudError } from '../src/contract/index.mjs';
import { createCitation, CITATION_DEFAULT_TTL_MS } from '../src/kb/citation.mjs';
import { createFakeChannel, createFakeClient, removeDir, serviceCall, tempDir } from './helpers.mjs';

/**
 * `knowledge.read` — the four-step re-verification (DESIGN §7.4).
 *
 * ## What was broken, and why these tests look the way they do
 * `knowledge.search` could already reach all three data planes, but `knowledge.read`
 * could not finish the job:
 *
 * 1. a `group-disk` (cloud-disk group space) hit fell into the IM arm and was answered
 *    `RESOURCE_NOT_FOUND` — "searched, cannot be read";
 * 2. the IM arm asked the provider for the file in the **root's** directory, so every
 *    hit from a subdirectory was read from the wrong folder (`dirId` `'0'` instead of
 *    the folder the hit was listed from) and came back "not listed".
 *
 * The fake therefore sits at the transport seam and asserts the **wire** addressing
 * (`dirId` / `parentId` / `createdByUsn`), not an internal call shape: the defect was
 * precisely a wrong value on the wire.
 *
 * ## The "0 downloads" contract
 * Every refusal test also asserts the download operation was never invoked. That is the
 * point of step 2/3 ("fresh metadata first"): a stale or forged reference must fail
 * *before* the provider is asked for bytes, otherwise "we refused it" and "we fetched
 * the wrong bytes first" would be indistinguishable from the audit trail.
 *
 * The brief fixes this file at six cases, so the remaining named failures are asserted
 * inside the case whose subject they belong to: a forged sibling directory at the end of
 * case 1, and a forged space plus a vanished entry at the end of case 3. Same seam, same
 * "0 downloads" assertion, no seventh case.
 */

const SECRET = 'test-citation-secret-0123456789';
const MD5 = '900150983cd24fb0d6963f7d28e17f72';
const SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const DOWNLOAD = Object.freeze({ allowedHosts: ['files.example.test'], maxBytes: 1024 });

const GROUP_ID = '750780';
const SPACE_NAME = '数智能力开发组管理总控表';
const CREATOR_USN = 10054994;
const DISK_FILE_ID = '5b7cb9a1f76211f1844fbc16950455aa';
const IM_FILE_ID = 'gf1';
const IM_DIR_ID = 'd1';
const NESTED_DIR_ID = 'c45d0c8f55aa11f1b992bc16950460f6';
const NESTED_FILE_ID = 'f3';
const FORGED_DIR_ID = 'ffffffffffffffffffffffffffff0001';
const FORGED_FILE_ID = 'forged-file';

// ---------------------------------------------------------------- fixtures

function spaceEntry(groupId = GROUP_ID, createdByUsn = CREATOR_USN) {
  return {
    groupId,
    groupName: SPACE_NAME,
    createdByUsn,
    memberCount: 32,
    isFolderAsGroup: 1,
  };
}

function groupDiskEntry(extra = {}) {
  return {
    appFileId: DISK_FILE_ID,
    fileName: '总控表说明.md',
    fileType: 2,
    fileSize: 3,
    fileMd5: MD5,
    filePath: `群组空间\\${SPACE_NAME}\\总控表说明.md`,
    modifyDate: '2026-12-16 10:00:00',
    ...extra,
  };
}

function okListing(items) {
  return { code: 'S_OK', errorCode: '', summary: '', var: { pageCount: 1, recordCount: items.length, resultList: items } };
}

/** The IM group file, in the subdirectory `d1` (the refresh of defect #2). */
function groupFileMetadata(dirId = IM_DIR_ID) {
  return {
    resource: { kind: 'group-file', id: IM_FILE_ID, groupId: '1', dirId },
    id: IM_FILE_ID,
    fileId: IM_FILE_ID,
    groupId: '1',
    dirId,
    name: 'nested.txt',
    fileName: 'nested.txt',
    type: 'file',
    fileSize: 3,
    fileMd5: MD5,
  };
}

/** The same file as the drive plane reports it after a `diskType: 2` download. */
function groupDiskMetadata({ id = DISK_FILE_ID, name = '总控表说明.md', dirId = GROUP_ID } = {}) {
  return {
    resource: { kind: 'group-disk-file', id, groupId: GROUP_ID, dirId },
    appFileId: id,
    fileName: name,
    fileType: 2,
    diskType: 2,
    fileSize: 3,
    fileMd5: MD5,
    rootUsn: String(CREATOR_USN),
    parentId: dirId,
  };
}

/**
 * A transport that serves all three planes and records every call.
 *
 * `getFile` deliberately fails for the wrong directory: reproducing defect #2 requires
 * the provider to behave like the real one (a file is only listed in the folder that
 * holds it), otherwise the test would pass for the wrong reason.
 */
function createFakeTransport({ wrongDirFails = true } = {}) {
  const calls = [];
  const record = (op, input, options) => {
    calls.push({ op, input, options });
  };
  let siblingDir = null;
  return {
    calls,
    /** Point `groups.path` at a directory that is *not* under the granted root. */
    forgeSiblingDirectory(dirId) {
      siblingDir = dirId;
    },
    drive: {
      downloadFile: async (input, options) => {
        record('drive.read', input, options);
        // Each download case installs its own artifact: a default result would let a
        // test pass while never proving that the call reached this seam at all.
        throw new Error('the fixture must install a drive download result');
      },
    },
    groups: {
      list: async (input) => {
        record('groups.list', input);
        return { items: [], complete: 'unknown' };
      },
      getPath: async (input) => {
        record('groups.path', input);
        if (siblingDir !== null && String(input.dirId) === String(siblingDir)) {
          // The breadcrumb of a folder in another IM group: it exists, it answers, and it
          // simply is not this Grant's subtree.
          return [{ id: '99', name: '别人的群根' }, { id: siblingDir, name: '别人的目录' }];
        }
        // The provider answers the breadcrumb *inside* the named group.
        return [
          { id: '0', name: '群根' },
          { id: IM_DIR_ID, name: '子目录' },
        ];
      },
      getFile: async (input) => {
        record('groups.getFile', input);
        if (wrongDirFails && String(input.dirId) !== IM_DIR_ID) {
          throw new CloudError('RESOURCE_NOT_FOUND',
            'The group file is not present in the requested directory.',
            { reason: 'wrong-directory' });
        }
        return groupFileMetadata(String(input.dirId));
      },
      downloadFile: async (input, options) => {
        record('groups.read', input, options);
        throw new Error('the fixture must install a group download result');
      },
    },
    groupDisk: {
      list: async ({ providerId, body }) => {
        record('groupDisk.list', structuredClone(body));
        assert.equal(providerId, 'bot-1');
        if (body.parentId === '') return okListing([spaceEntry()]);
        if (body.parentId === GROUP_ID) return okListing([groupDiskEntry()]);
        if (body.parentId === NESTED_DIR_ID) return okListing([groupDiskEntry({
          appFileId: NESTED_FILE_ID,
          fileName: '季度复盘.docx',
          filePath: `群组空间\\${SPACE_NAME}\\03 质量管理\\季度复盘.docx`,
        })]);
        if (body.parentId === FORGED_DIR_ID) return okListing([groupDiskEntry({
          appFileId: FORGED_FILE_ID,
          fileName: '别人空间的清单.xlsx',
          filePath: '群组空间\\另一个群组空间\\别人空间的清单.xlsx',
        })]);
        throw new CloudError('UPSTREAM_REJECTED', 'Unexpected parentId in the fixture.', { reason: 'unexpected-parent' });
      },
    },
  };
}

async function artifact(dir, name) {
  const root = join(dir, 'downloads');
  await mkdir(root, { recursive: true });
  const path = join(root, name);
  await writeFile(path, 'abc');
  return { path, sizeBytes: 3, hash: { md5: MD5, sha256: SHA256 }, contentType: 'text/plain' };
}

async function fixture(t, { transport = createFakeTransport(), prefix = 'kb-reverify-' } = {}) {
  const dir = await tempDir(prefix);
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
  await configStore.save('bot-1', {
    enabled: true,
    domains: { knowledge: true, drive: true, groups: true },
    groups: { authorizedGroupIds: ['1'] },
    // A cloud-disk space is authorized by its own allowlist, never by the IM group list.
    groupDisks: { authorizedSpaceIds: [GROUP_ID] },
  });
  t.after(async () => {
    await service.close();
    await removeDir(dir);
  });
  return { service, transport, dir };
}

function imGrant() {
  return {
    callerId: 'iface:test',
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-space', groupId: '1', dirId: '0' }],
    enabled: true,
  };
}

function groupDiskGrant(dirId) {
  return {
    callerId: 'iface:test',
    scopes: ['knowledge.read'],
    resources: [{
      kind: 'group-disk',
      groupId: GROUP_ID,
      diskType: 2,
      ...(dirId === undefined ? {} : { dirId }),
    }],
    enabled: true,
  };
}

/** Mint a citation exactly as the kb layer would, over the axes of this fixture. */
function mint({ grantId, accountEpoch, rootId, kind, documentId, revision, dirId, groupId }) {
  return createCitation({
    payload: {
      documentId,
      revision,
      rootId,
      kind,
      ...(groupId === undefined ? {} : { groupId }),
      ...(dirId === undefined ? {} : { dirId }),
      providerId: 'bot-1',
      accountEpoch,
      grantId,
    },
    secret: SECRET,
    now: () => Date.now(),
    ttlMs: CITATION_DEFAULT_TTL_MS,
  });
}

function ops(transport, name = null) {
  return transport.calls.map((entry) => entry.op).filter((op) => name === null || op === name);
}

// ------------------------------------------------------------------- cases

test('a group-space hit from a recursive subdirectory is read from the hit directory', async (t) => {
  const { service, transport, dir } = await fixture(t, { prefix: 'kb-reverify-im-subdir-' });
  transport.groups.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'groups.read', input, options });
    return { metadata: groupFileMetadata(String(input.dirId)), artifact: await artifact(dir, 'nested.bin') };
  };
  const grant = await service.grants.create(imGrant());

  const result = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: 'bot-1',
    rootId: 'group-1-0',
    resource: { kind: 'group-file', id: IM_FILE_ID, groupId: '1', dirId: IM_DIR_ID },
    download: DOWNLOAD,
  });

  // 1. The wire addressing is the hit's directory, not the root's `0`.
  const getFile = transport.calls.find((entry) => entry.op === 'groups.getFile');
  assert.equal(getFile.input.dirId, IM_DIR_ID, "groups.getFile must be asked in the hit's directory");
  assert.equal(getFile.input.groupId, '1');
  assert.equal(getFile.input.fileId, IM_FILE_ID);
  // 2. The ancestor chain was proved before the read (the fresh directory is a
  //    descendant of the granted root, which `groups.path` is the evidence for).
  const getPath = transport.calls.find((entry) => entry.op === 'groups.path');
  assert.equal(getPath.input.dirId, IM_DIR_ID);
  // 3. The download uses the same directory the metadata came from — DESIGN §7.4 step 4.
  const read = transport.calls.find((entry) => entry.op === 'groups.read');
  assert.equal(read.input.dirId, IM_DIR_ID, 'the download must not fall back to the root directory');
  assert.equal(result.data.artifact.bytes, 3);
  assert.equal(result.data.citation.resource.kind, 'group-file');
  // 4. The directory came from the caller, so the fallback flag is *not* set.
  assert.equal(Object.hasOwn(result.data, 'dirFallback'), false);
  assert.deepEqual(ops(transport), ['groups.path', 'groups.getFile', 'groups.read']);

  // The same arm must refuse a directory that is not under the granted root — and it
  // must do so *before* asking for the file, so no download can happen. A sibling
  // folder answers `getPath` perfectly well; it simply is not this Grant's subtree.
  transport.calls.length = 0;
  transport.forgeSiblingDirectory('d-sibling');
  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: 'bot-1',
      rootId: 'group-1-0',
      resource: { kind: 'group-file', id: IM_FILE_ID, groupId: '1', dirId: 'd-sibling' },
      download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'SCOPE_NOT_GRANTED');
      assert.equal(error.reason, 'group-ancestor-unverified');
      return true;
    },
  );
  assert.deepEqual(ops(transport), ['groups.path'],
    'a forged directory stops at the ancestor proof: no metadata read, no download');
});

test('a group read that names no directory falls back to the granted one and says so', async (t) => {
  const { service, transport, dir } = await fixture(t, { prefix: 'kb-reverify-im-fallback-', transport: createFakeTransport({ wrongDirFails: false }) });
  transport.groups.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'groups.read', input, options });
    return { metadata: groupFileMetadata(String(input.dirId)), artifact: await artifact(dir, 'root.bin') };
  };
  const grant = await service.grants.create(imGrant());

  const result = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: 'bot-1',
    rootId: 'group-1-0',
    resource: { kind: 'group-file', id: IM_FILE_ID, groupId: '1' },
    download: DOWNLOAD,
  });

  const getFile = transport.calls.find((entry) => entry.op === 'groups.getFile');
  assert.equal(getFile.input.dirId, '0', 'the fallback directory is the granted root, the narrowest possible one');
  assert.equal(result.data.dirFallback, true,
    'a directory the caller did not name is weaker evidence, so it is visible on the result');
  // The granted directory is inside itself: no ancestor walk was needed.
  assert.equal(ops(transport, 'groups.path').length, 0);
  assert.equal(result.data.artifact.bytes, 3);
});

test('a cloud-disk group space hit is readable: located by creator USN, proved by breadcrumb', async (t) => {
  const { service, transport, dir } = await fixture(t, { prefix: 'kb-reverify-group-disk-' });
  transport.drive.downloadFile = async (input, options) => {
    transport.calls.push({ op: 'drive.read', input, options });
    return {
      metadata: groupDiskMetadata({ id: input.appFileId, dirId: String(input.parentId), name: input.fileName }),
      artifact: await artifact(dir, `${input.appFileId}.bin`),
    };
  };
  const grant = await service.grants.create(groupDiskGrant());
  const account = await service.account({});
  const citationId = mint({
    grantId: grant.grantId,
    accountEpoch: account.accountEpoch,
    rootId: `group-disk-${GROUP_ID}`,
    // The root kind, which is what `knowledge.search` tags a hit with; the item kind
    // (`group-disk-file`) is accepted too, so neither spelling can make a hit unreadable.
    kind: 'group-disk',
    groupId: GROUP_ID,
    documentId: DISK_FILE_ID,
    // The lister reports no provider version for this plane, so a citation pins md5 only.
    revision: { md5: MD5, parserVersion: 2 },
  });

  // No `rootId`, no `resource`: the reference comes from the citation (`kb_read` shape).
  const result = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: 'bot-1',
    citationId,
    download: DOWNLOAD,
  });

  const listings = transport.calls.filter((entry) => entry.op === 'groupDisk.list');
  const spaceList = listings.find((entry) => entry.input.parentId === '');
  assert.ok(spaceList, 'the creator USN is discovered from the space list');
  assert.equal(Object.hasOwn(spaceList.input, 'createdByUsn'), false);
  const directory = listings.find((entry) => entry.input.parentId === String(GROUP_ID));
  assert.ok(directory, `the file's directory is the space root: parentId === String(groupId)`);
  assert.equal(directory.input.createdByUsn, CREATOR_USN,
    'without the space creator USN the endpoint answers "directory does not exist"');
  assert.equal(directory.input.diskType, 2);
  assert.equal(directory.input.isGroup, 1);

  // The bytes go through the drive plane with `diskType: 2`, addressed by the space.
  const read = transport.calls.find((entry) => entry.op === 'drive.read');
  assert.equal(read.input.appFileId, DISK_FILE_ID);
  assert.equal(read.input.parentId, GROUP_ID);
  assert.equal(read.input.rootUsn, String(CREATOR_USN));
  assert.equal(read.input.diskType, 2);
  assert.equal(read.input.fileType, 2);
  assert.equal(result.data.artifact.bytes, 3);
  assert.equal(result.data.citation.resource.kind, 'group-disk-file');
  assert.equal(result.data.dirFallback, true, 'the space root came from the Grant, not from the reference');
  // The IM plane must stay untouched: a cloud-disk space is not an IM group.
  assert.equal(ops(transport, 'groups.list').length, 0);
  assert.equal(ops(transport, 'groups.getFile').length, 0);

  // A hit from a *subdirectory*: with a space-wide Grant the folder id alone cannot say
  // whether the folder belongs to this space, so the provider's breadcrumb decides.
  transport.calls.length = 0;
  const nestedCitation = mint({
    grantId: grant.grantId,
    accountEpoch: account.accountEpoch,
    rootId: `group-disk-${GROUP_ID}`,
    kind: 'group-disk',
    groupId: GROUP_ID,
    dirId: NESTED_DIR_ID,
    documentId: NESTED_FILE_ID,
    revision: { md5: MD5, parserVersion: 2 },
  });
  const nested = await service.knowledge.read(serviceCall(grant.grantId), {
    providerId: 'bot-1', citationId: nestedCitation, download: DOWNLOAD,
  });
  const nestedListings = transport.calls.filter((entry) => entry.op === 'groupDisk.list');
  const nestedDirectory = nestedListings.find((entry) => entry.input.parentId === NESTED_DIR_ID);
  assert.ok(nestedDirectory, 'the file is located in the directory the hit came from');
  assert.equal(nestedDirectory.input.createdByUsn, CREATOR_USN);
  assert.ok(nestedListings.some((entry) => entry.input.parentId === String(GROUP_ID)),
    'the space root was listed for the breadcrumb anchor, not assumed');
  assert.equal(nested.data.artifact.bytes, 3);
  assert.equal(Object.hasOwn(nested.data, 'dirFallback'), false, 'the citation named the directory');

  // An entry the portal reports under *another* space is refused: the folder answered,
  // which is exactly why the breadcrumb has to be checked.
  transport.calls.length = 0;
  const forgedCitation = mint({
    grantId: grant.grantId,
    accountEpoch: account.accountEpoch,
    rootId: `group-disk-${GROUP_ID}`,
    kind: 'group-disk',
    groupId: GROUP_ID,
    dirId: FORGED_DIR_ID,
    documentId: FORGED_FILE_ID,
    revision: { md5: MD5, parserVersion: 2 },
  });
  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: 'bot-1', citationId: forgedCitation, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'SCOPE_NOT_GRANTED');
      assert.equal(error.reason, 'group-disk-ancestor-unverified');
      return true;
    },
  );
  assert.equal(ops(transport, 'drive.read').length, 0, 'a forged directory never reaches the download');

  // A file the directory no longer lists is a named `STALE_RESOURCE`, never an empty read.
  transport.calls.length = 0;
  const vanishedCitation = mint({
    grantId: grant.grantId,
    accountEpoch: account.accountEpoch,
    rootId: `group-disk-${GROUP_ID}`,
    kind: 'group-disk',
    groupId: GROUP_ID,
    dirId: GROUP_ID,
    documentId: 'gone-file',
    revision: { md5: MD5, parserVersion: 2 },
  });
  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: 'bot-1', citationId: vanishedCitation, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'STALE_RESOURCE');
      assert.equal(error.reason, 'group-disk-entry-not-listed');
      return true;
    },
  );
  assert.equal(ops(transport, 'drive.read').length, 0, 'a vanished file is never downloaded');
});

test('a citation from an earlier account epoch is refused before any download', async (t) => {
  const { service, transport } = await fixture(t, { prefix: 'kb-reverify-epoch-' });
  const grant = await service.grants.create(imGrant());
  const account = await service.account({});
  const citationId = mint({
    grantId: grant.grantId,
    // The account moved on after the citation was issued: the same document id in
    // another epoch is another account, and the bytes must not be handed over.
    accountEpoch: account.accountEpoch + 1,
    rootId: 'group-1-0',
    kind: 'group-file',
    groupId: '1',
    dirId: IM_DIR_ID,
    documentId: IM_FILE_ID,
    revision: { md5: MD5, parserVersion: 1 },
  });

  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: 'bot-1', rootId: 'group-1-0', citationId, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'ACCOUNT_MISMATCH');
      assert.equal(error.reason, 'citation-account-epoch-changed');
      return true;
    },
  );
  assert.deepEqual(ops(transport), [], 'no provider call at all, so no download either');
});

test('a citation without revision.parserVersion is refused by name, before any download', async (t) => {
  const { service, transport } = await fixture(t, { prefix: 'kb-reverify-parser-' });
  const grant = await service.grants.create(imGrant());
  const account = await service.account({});
  const citationId = mint({
    grantId: grant.grantId,
    accountEpoch: account.accountEpoch,
    rootId: 'group-1-0',
    kind: 'group-file',
    groupId: '1',
    dirId: IM_DIR_ID,
    documentId: IM_FILE_ID,
    // `parserVersion` is optional at mint time and required at consume time: a token
    // that cannot name its parser is not evidence about the current text.
    revision: { md5: MD5 },
  });

  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: 'bot-1', rootId: 'group-1-0', citationId, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'CITATION_MISSING_PARSER_VERSION');
      assert.equal(error.reason, 'revision-parser-version-missing');
      return true;
    },
  );
  assert.deepEqual(ops(transport), []);
});

test('a citation whose md5 no longer matches the fresh metadata is refused without downloading', async (t) => {
  const { service, transport } = await fixture(t, { prefix: 'kb-reverify-revision-' });
  const grant = await service.grants.create(imGrant());
  const account = await service.account({});
  const citationId = mint({
    grantId: grant.grantId,
    accountEpoch: account.accountEpoch,
    rootId: 'group-1-0',
    kind: 'group-file',
    groupId: '1',
    dirId: IM_DIR_ID,
    documentId: IM_FILE_ID,
    // The file changed after search: the fresh metadata will report `MD5`.
    revision: { md5: 'b'.repeat(32), parserVersion: 1 },
  });

  await assert.rejects(
    () => service.knowledge.read(serviceCall(grant.grantId), {
      providerId: 'bot-1', rootId: 'group-1-0', citationId, download: DOWNLOAD,
    }),
    (error) => {
      assert.equal(error.code, 'REVISION_CHANGED');
      assert.equal(error.reason, 'citation-revision-md5-changed');
      return true;
    },
  );
  // The fresh metadata *was* fetched — that is step 2 of the re-verification, and it is
  // what proved the change. The download is what must not happen.
  assert.deepEqual(ops(transport), ['groups.path', 'groups.getFile']);
  assert.equal(ops(transport, 'groups.read').length, 0, 'not one download request was made');
});
