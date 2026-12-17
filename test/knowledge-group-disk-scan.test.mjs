import test from 'node:test';
import assert from 'node:assert/strict';

import { AccountEpochStore } from '../src/cloud/account-epoch.mjs';
import { CloudAuditLog } from '../src/cloud/audit.mjs';
import { CloudConfigStore } from '../src/cloud/config.mjs';
import { CloudConnection } from '../src/cloud/connection.mjs';
import { CloudGrantStore } from '../src/cloud/grants.mjs';
import { GROUP_DISK_LIMITS } from '../src/cloud/group-disk-lister.mjs';
import { scanKnowledgeRoot } from '../src/cloud/knowledge.mjs';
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

/**
 * `knowledge.search` over a cloud-disk group space (`diskType=2`).
 *
 * The fake sits at the transport seam, so these tests assert the **wire body**
 * (`parentId`, `createdByUsn`) rather than an internal call shape — the same
 * discipline `group-disk-lister.test.mjs` uses for the lister.
 */

/**
 * A fake `groupDisk.list`.
 *
 * It answers the two body shapes the lister sends, keyed by `parentId`: `''` is the
 * space list (creator-USN discovery), anything else is a directory page.
 */
function createFakeGroupDisk(respond) {
  const calls = [];
  const list = async ({ providerId, body }) => {
    const snapshot = structuredClone(body);
    calls.push({ providerId, body: snapshot });
    return respond(snapshot, calls.length);
  };
  return { calls, list };
}

function okListing(items, overrides = {}) {
  return {
    code: 'S_OK',
    errorCode: '',
    summary: '',
    var: { pageCount: 1, recordCount: items.length, resultList: items, ...overrides },
  };
}

/** One entry of the space list (`parentId: ''`). */
function spaceEntry(groupId, createdByUsn, extra = {}) {
  return {
    groupId,
    groupName: '数智能力开发组管理总控表',
    createdByUsn,
    memberCount: 32,
    isFolderAsGroup: 1,
    ...extra,
  };
}

function fileEntry(id, name, extra = {}) {
  return {
    appFileId: id,
    fileName: name,
    fileType: 2,
    fileSize: 1024,
    fileMd5: 'a'.repeat(32),
    filePath: `群组空间\\数智能力开发组管理总控表\\${name}`,
    modifyDate: '2026-12-16 10:00:00',
    ...extra,
  };
}

function dirEntry(id, name, extra = {}) {
  return {
    appFileId: id,
    fileName: name,
    fileType: 1,
    fileSize: 0,
    fileMd5: '',
    filePath: `群组空间\\数智能力开发组管理总控表\\${name}`,
    modifyDate: '2026-12-16 09:00:00',
    ...extra,
  };
}

async function groupDiskFixture(t, { prefix, groupDisk, spaceId = '750780' } = {}) {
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
  const transport = createFakeTransport();
  transport.groupDisk = { list: groupDisk.list };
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
    // A cloud-disk space is authorized by its *own* allowlist (`groupDisks`), never by
    // the IM group list: both namespaces are numeric-looking.
    groupDisks: { authorizedSpaceIds: [spaceId] },
  });
  return { service, transport };
}

function groupDiskGrant(groupId = '750780', dirId) {
  const resource = dirId === undefined
    ? { kind: 'group-disk', groupId, diskType: 2 }
    : { kind: 'group-disk', groupId, dirId, diskType: 2 };
  return {
    callerId: 'iface:test',
    scopes: ['knowledge.read'],
    resources: [resource],
    enabled: true,
  };
}

async function call(svc, grantId, input) {
  const account = await svc.account({});
  return svc.knowledge.search(serviceCall(grantId), {
    providerId: 'bot-1', actor: account.cloudSubject, ...input,
  });
}

test('a group-disk search reaches a file inside a subdirectory and tags the hit', async (t) => {
  const groupId = '750780';
  const subDir = 'c45d0c8f55aa11f1b992bc16950460f6';
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') return okListing([spaceEntry(groupId, '10054994')]);
    if (body.parentId === groupId) {
      return okListing([
        fileEntry('5b7cb9a1f76211f1844fbc16950455aa', '总控表说明.md'),
        fileEntry('f2', '目录清单.xlsx'),
        dirEntry(subDir, '03 质量管理'),
      ], { recordCount: 3 });
    }
    if (body.parentId === subDir) {
      return okListing([fileEntry('f3', '季度复盘.docx', {
        filePath: '群组空间\\数智能力开发组管理总控表\\03 质量管理\\季度复盘.docx',
      })]);
    }
    throw new Error(`unexpected parentId ${body.parentId}`);
  });
  const { service } = await groupDiskFixture(t, { prefix: 'kb-group-disk-recursive-', groupDisk });
  const grant = await service.grants.create(groupDiskGrant(groupId));

  const envelope = await call(service, grant.grantId, { query: '季度复盘' });

  assert.equal(envelope.data.items.length, 1);
  const hit = envelope.data.items[0];
  assert.equal(hit.fileName, '季度复盘.docx');
  assert.equal(hit.kind, 'group-disk');
  assert.equal(hit.groupId, groupId);
  assert.equal(hit.dirId, subDir, 'the hit records the folder it was listed from, not the space root');
  assert.equal(hit.rootId, `group-disk-${groupId}`);
  assert.equal(hit.appFileId, 'f3');
  assert.equal(hit.fileId, 'f3');
  assert.equal(hit.parentId, subDir);
  assert.equal(hit.diskType, 2);
  assert.equal(hit.fileType, 2);
  assert.equal(hit.fileSize, 1024);
  assert.equal(hit.fileMd5, 'a'.repeat(32));
  assert.equal(hit.parentPath,
    '群组空间\\数智能力开发组管理总控表\\03 质量管理\\季度复盘.docx',
    'parentPath carries the provider breadcrumb');
  // Recursion is proved by the requests themselves: space list, root page, subfolder page.
  assert.deepEqual(groupDisk.calls.map((entry) => entry.body.parentId), ['', groupId, subDir]);
  assert.equal(envelope.coverage.complete, 'unknown', 'no completeness cursor exists, so no completeness claim');
  assert.equal(envelope.data.roots[0].rootId, `group-disk-${groupId}`);
});

test('createdByUsn comes from the space list, never from the signed-in user', async (t) => {
  const groupId = '751001';
  // Deliberately not the signed-in USN recorded in P0 (10055007) and not a round
  // number: a value only the space list can produce.
  const creatorUsn = '10090001';
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') return okListing([spaceEntry(groupId, creatorUsn)]);
    return okListing([fileEntry(`f-${body.parentId}`, '管理总控表.xlsx', { filePath: null })]);
  });
  const { service } = await groupDiskFixture(t, { prefix: 'kb-group-disk-usn-', groupDisk, spaceId: groupId });
  const grant = await service.grants.create(groupDiskGrant(groupId));

  await call(service, grant.grantId, { query: '管理总控表' });

  const spaceListCalls = groupDisk.calls.filter((entry) => entry.body.parentId === '');
  assert.equal(spaceListCalls.length, 1, 'the creator USN is resolved once, not per page');
  assert.equal(Object.hasOwn(spaceListCalls[0].body, 'createdByUsn'), false,
    'the space list cannot carry the value it is used to discover');

  const pageCalls = groupDisk.calls.filter((entry) => entry.body.parentId !== '');
  assert.ok(pageCalls.length >= 1);
  for (const { body } of pageCalls) {
    assert.equal(body.createdByUsn, Number(creatorUsn),
      'every page carries the creator USN the space list reported');
    assert.notEqual(body.createdByUsn, 10055007, 'the signed-in user USN is never a fallback');
    assert.equal(body.diskType, 2);
    assert.equal(body.isGroup, 1);
    assert.equal(body.pageSize, GROUP_DISK_LIMITS.maxPageSize);
    assert.equal(body.isGroupMembers, false);
    assert.equal(body.orderField, 'modify_date');
  }
});

test('a group-disk search never falls back to the IM group plane', async (t) => {
  const groupId = '751002';
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') return okListing([spaceEntry(groupId, '10054994')]);
    if (body.parentId === groupId) {
      return okListing([
        fileEntry('f1', '网安管理清单.xlsx'),
        dirEntry('d1', '06 网安管理'),
      ], { recordCount: 2 });
    }
    return okListing([fileEntry('f2', '其他材料.txt')]);
  });
  const { service, transport } = await groupDiskFixture(t, {
    prefix: 'kb-group-disk-noim-', groupDisk, spaceId: groupId,
  });
  // The IM adapter is the wrong data plane; touching it at all is the failure these
  // two tests exist to catch.
  let imCalls = 0;
  transport.groups.list = async () => {
    imCalls += 1;
    throw new Error('groups.list must not be called for a group-disk root');
  };
  const grant = await service.grants.create(groupDiskGrant(groupId));

  const envelope = await call(service, grant.grantId, { query: '网安管理清单' });

  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.data.items[0].kind, 'group-disk');
  assert.equal(imCalls, 0, 'the IM group adapter was never invoked');
  assert.equal(transport.calls.filter((entry) => entry.op === 'groups.list').length, 0);
  assert.equal(transport.calls.filter((entry) => entry.op === 'drive.list').length, 0,
    'nor was the personal drive plane');
});

test('coverage is false when the provider has more pages than it served', async (t) => {
  const groupId = '751003';
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') return okListing([spaceEntry(groupId, '10054994')]);
    // Every page claims 500 records across 500 pages while serving one file, so the
    // walk can never prove the folder ended: it must stop at its own page ceiling and
    // say so.
    return okListing(
      [fileEntry(`f-${body.reqPage}`, `page-${String(body.reqPage).padStart(3, '0')}.txt`, { filePath: null })],
      { recordCount: 500, pageCount: 500 },
    );
  });
  const { service } = await groupDiskFixture(t, { prefix: 'kb-group-disk-pages-', groupDisk, spaceId: groupId });
  const grant = await service.grants.create(groupDiskGrant(groupId));

  const envelope = await call(service, grant.grantId, { query: 'page-001' });

  assert.equal(envelope.data.items.length, 1, 'the hit is still reported');
  assert.notEqual(envelope.coverage.complete, true, 'a bounded walk must never look complete');
  assert.equal(envelope.coverage.complete, false);
  assert.equal(envelope.data.roots[0].complete, false);
  assert.equal(envelope.coverage.scannedCount, GROUP_DISK_LIMITS.maxPage,
    'every page it read is counted, not only the matching file');
  const rootPages = groupDisk.calls.filter((entry) => entry.body.parentId === groupId);
  assert.equal(rootPages.length, GROUP_DISK_LIMITS.maxPage,
    'pagination stops at the hard page ceiling, not at the first short page');
});

test('coverage is false when maxDepth leaves a folder unopened', async (t) => {
  const groupId = '751004';
  const unopened = 'ffeeddccbbaa99887766554433221100';
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') return okListing([spaceEntry(groupId, '10054994')]);
    if (body.parentId === groupId) {
      return okListing([dirEntry(unopened, '04 研发管理'), fileEntry('f1', '根目录说明.txt')]);
    }
    throw new Error('a depth-1 folder must not be opened when maxDepth is 0');
  });
  const { service } = await groupDiskFixture(t, { prefix: 'kb-group-disk-depth-', groupDisk, spaceId: groupId });
  const grant = await service.grants.create(groupDiskGrant(groupId));

  const envelope = await call(service, grant.grantId, { query: '说明', maxDepth: 0 });

  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.coverage.complete, false, 'an unopened folder is not a complete scan');
  assert.equal(groupDisk.calls.filter((entry) => entry.body.parentId === unopened).length, 0);
});

test('an unknown root kind still fails closed', async () => {
  const unused = async () => {
    throw new Error('no transport may be touched for an unsupported kind');
  };
  await assert.rejects(() => scanKnowledgeRoot({
    root: { rootId: 'mystery-1', resource: { kind: 'mystery-space' } },
    driveList: unused,
    groupsList: unused,
    fetchGroupList: unused,
    query: 'x',
  }), (error) => error.code === 'INVALID_ARGUMENT' && error.reason === 'unsupported-root-kind');
});

test('a group-disk root without the groupDisk transport refuses instead of falling back', async () => {
  const unused = async () => {
    throw new Error('the drive and IM planes must not answer a group-disk root');
  };
  await assert.rejects(() => scanKnowledgeRoot({
    root: { rootId: 'group-disk-750780', resource: { kind: 'group-disk', groupId: '750780', diskType: 2 } },
    driveList: unused,
    groupsList: unused,
    query: 'x',
  }), (error) => error.code === 'ecpan-cloud-transport-unavailable' && error.reason === 'transport-method-missing');
});

test('a space whose creator USN is unknown fails instead of scanning with the wrong one', async (t) => {
  const groupId = '751006';
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') {
      // The space is listed but its creator USN is absent: the one value that unlocks
      // directory listing. Falling back to the signed-in USN would answer
      // `errors.findParentFolderNotExisted`, and an empty list would read as "no such
      // file" — both worse than failing.
      return okListing([{ groupId, groupName: '数智能力开发组管理总控表', memberCount: 32 }]);
    }
    throw new Error('no directory page may be requested without a creator USN');
  });
  const { service } = await groupDiskFixture(t, { prefix: 'kb-group-disk-usn-missing-', groupDisk, spaceId: groupId });
  const grant = await service.grants.create(groupDiskGrant(groupId));

  await assert.rejects(() => call(service, grant.grantId, { query: '管理总控表' }), (error) => {
    // `GroupDiskCreatorUsnMissingError` is a plain Error (its code is not in the
    // contract's error table), so the service boundary normalises it to the stable
    // upstream code rather than inventing one — and it never becomes an empty hit list.
    assert.equal(error.code, 'UPSTREAM_REJECTED');
    return true;
  });
  assert.equal(groupDisk.calls.filter((entry) => entry.body.parentId !== '').length, 0,
    'not one directory page was requested');
});

test('a directory Grant never returns files from a sibling folder', async (t) => {
  const groupId = '751005';
  const grantedDir = 'aaaaaaaabbbbccccddddeeeeffff0001';
  const siblingDir = 'aaaaaaaabbbbccccddddeeeeffff0002';
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') return okListing([spaceEntry(groupId, '10054994')]);
    if (body.parentId === groupId) {
      return okListing([
        dirEntry(grantedDir, '甲目录'),
        dirEntry(siblingDir, '乙目录'),
        fileEntry('root-file', '根目录文件.txt'),
      ], { recordCount: 3 });
    }
    if (body.parentId === grantedDir) return okListing([fileEntry('a1', '甲目录内文件.docx')]);
    if (body.parentId === siblingDir) return okListing([fileEntry('b1', '乙目录内文件.docx')]);
    throw new Error(`unexpected parentId ${body.parentId}`);
  });
  const { service } = await groupDiskFixture(t, { prefix: 'kb-group-disk-scope-', groupDisk, spaceId: groupId });
  const grant = await service.grants.create(groupDiskGrant(groupId, grantedDir));

  const envelope = await call(service, grant.grantId, { query: '文件' });

  assert.equal(envelope.data.items.length, 1);
  assert.equal(envelope.data.items[0].fileName, '甲目录内文件.docx');
  assert.equal(envelope.data.items[0].dirId, grantedDir);
  assert.equal(envelope.data.roots[0].rootId, `group-disk-${groupId}-${grantedDir}`);
  // Neither the sibling folder nor the space root contributes anything — not even a name.
  const serialized = JSON.stringify(envelope);
  assert.equal(serialized.includes('乙目录'), false, 'a folder outside the Grant must not reach the caller');
  assert.equal(serialized.includes('根目录文件'), false, 'nor a file that sits above the granted folder');
});

test('a granted directory the walk never locates reports incomplete coverage, not a quiet empty result', async (t) => {
  const groupId = '751007';
  const portalDir = 'aaaaaaaabbbbccccddddeeeeffff0003';
  // `grants.mjs` deliberately keeps `dirId` verbatim (no case folding: folding here
  // while the portal does not would silently rewrite a Grant into a different id), so
  // an id spelled with different case is *supposed* to fail loudly. This is that
  // contract's guard: the scan must answer "coverage not established", never
  // "0 hits, walked fine" — the latter reads as an authoritative "no such file".
  const grantedDir = portalDir.toUpperCase();
  const groupDisk = createFakeGroupDisk((body) => {
    if (body.parentId === '') return okListing([spaceEntry(groupId, '10054994')]);
    if (body.parentId === groupId) return okListing([dirEntry(portalDir, '丙目录')]);
    return okListing([fileEntry('c1', '丙目录内文件.docx')]);
  });
  const { service } = await groupDiskFixture(t, { prefix: 'kb-group-disk-unlocated-', groupDisk, spaceId: groupId });
  const grant = await service.grants.create(groupDiskGrant(groupId, grantedDir));

  const envelope = await call(service, grant.grantId, { query: '丙目录内文件' });

  assert.notEqual(grantedDir, portalDir, 'the fixture must actually mis-case the id');
  assert.equal(envelope.data.items.length, 0);
  assert.notEqual(envelope.coverage.complete, 'unknown',
    'an unlocated folder cannot claim the honest-but-clean "walked everything" verdict');
  assert.equal(envelope.coverage.complete, false);
  assert.equal(envelope.data.roots[0].complete, false);
  assert.equal(JSON.stringify(envelope).includes('丙目录内文件'), false,
    'nothing from the un-located subtree leaks either');
});
