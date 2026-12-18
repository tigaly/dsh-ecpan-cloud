import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GROUP_DISK_LIMITS,
  GroupDiskCreatorUsnMissingError,
  listGroupDiskDirectory,
  resolveCreatorUsn,
  walkGroupDisk,
} from '../src/cloud/group-disk-lister.mjs';
import { TRANSPORT_OPERATIONS, requireTransportOperation } from '../src/cloud/transport.mjs';

/**
 * A fake `fetchGroupList`.
 *
 * The lister is deliberately transport-agnostic: it builds the verified request
 * body and hands it to this function, so a test can assert the *wire body* rather
 * than an internal call shape.
 */
function createFakeGroupList(respond) {
  const calls = [];
  const fetchGroupList = async (body) => {
    const snapshot = structuredClone(body);
    calls.push(snapshot);
    return respond(snapshot, calls.length);
  };
  return { calls, fetchGroupList };
}

function okResponse(items, overrides = {}) {
  return {
    code: 'S_OK',
    errorCode: '',
    summary: '',
    var: { pageCount: 1, recordCount: items.length, resultList: items, ...overrides },
  };
}

function fileItem(id, name, extra = {}) {
  return {
    appFileId: id,
    fileName: name,
    fileType: 2,
    fileSize: 2048,
    fileMd5: 'a'.repeat(32),
    filePath: `root/${name}`,
    modifyDate: '2026-12-16 10:00:00',
    fileExt: '',
    ...extra,
  };
}

function dirItem(id, name, extra = {}) {
  return {
    appFileId: id,
    fileName: name,
    fileType: 1,
    fileSize: 0,
    fileMd5: '',
    filePath: name,
    modifyDate: '2026-12-16 09:00:00',
    fileExt: '',
    ...extra,
  };
}

const GROUP_ID = '750780';
/** The space creator's USN — *not* the signed-in user's (10055007). */
const CREATOR_USN = 10054994;

test('the root page posts parentId=String(groupId) with the space creator USN', async () => {
  const { calls, fetchGroupList } = createFakeGroupList(() => okResponse([
    dirItem('c45d0c8f55aa11f1b992bc16950460f6', '管理总控表'),
    fileItem('5b7cb9a1f76211f1844fbc16950455aa', '汇总.xlsx'),
  ], { recordCount: 2 }));

  const page = await listGroupDiskDirectory({ fetchGroupList, groupId: 750780, createdByUsn: CREATOR_USN });

  assert.equal(calls.length, 1);
  const body = calls[0];
  assert.equal(body.parentId, GROUP_ID, 'the space root is addressed by the group id string');
  assert.equal(body.createdByUsn, CREATOR_USN, 'createdByUsn must be the space creator, never the signed-in user');
  assert.equal(body.diskType, 2);
  assert.equal(body.isGroup, 1);
  assert.equal(body.orderField, 'modify_date');
  assert.equal(body.orderBy, 'desc');
  assert.equal(body.pageSize, 50);
  assert.equal(body.reqPage, '1');
  assert.equal(body.isGroupMembers, false);
  assert.equal(body.picThumbnail, 1);

  assert.equal(page.items.length, 2);
  assert.deepEqual(page.items[0], {
    id: 'c45d0c8f55aa11f1b992bc16950460f6',
    name: '管理总控表',
    isDirectory: true,
    fileSize: 0,
    fileMd5: null,
    modifiedAt: '2026-12-16 09:00:00',
    path: '管理总控表',
  });
  assert.equal(page.items[1].isDirectory, false);
  assert.equal(page.items[1].fileSize, 2048);
  assert.equal(page.items[1].fileMd5, 'a'.repeat(32));
  assert.equal(page.recordCount, 2);
  assert.equal(page.page, 1);
  assert.equal(page.pageSize, 50);
  assert.equal(page.complete, true);
  assert.equal(page.nextPage, null);
});

test('a named subdirectory is posted as parentId verbatim', async () => {
  const { calls, fetchGroupList } = createFakeGroupList(() => okResponse([fileItem('f1', 'readme.md')]));

  await listGroupDiskDirectory({
    fetchGroupList,
    groupId: 750780,
    dirId: 'abc',
    createdByUsn: CREATOR_USN,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].parentId, 'abc');
  assert.equal(calls[0].createdByUsn, CREATOR_USN);
});

test('a missing creator USN fails before any request instead of using the signed-in user', async () => {
  const { calls, fetchGroupList } = createFakeGroupList(() => okResponse([]));

  await assert.rejects(
    () => listGroupDiskDirectory({ fetchGroupList, groupId: GROUP_ID }),
    (error) => {
      assert.ok(error instanceof GroupDiskCreatorUsnMissingError);
      assert.equal(error.code, 'GROUP_DISK_CREATOR_USN_MISSING');
      assert.equal(error.reason, 'created-by-usn-not-provided');
      return true;
    },
  );
  await assert.rejects(
    () => walkGroupDisk({ fetchGroupList, groupId: GROUP_ID }),
    (error) => error.code === 'GROUP_DISK_CREATOR_USN_MISSING',
  );
  assert.equal(calls.length, 0, 'no request may be sent without the creator USN');
});

test('an upstream rejection is thrown with the upstream code in reason, not an empty folder', async () => {
  const { calls, fetchGroupList } = createFakeGroupList(() => ({
    code: 'errors.findParentFolderNotExisted',
    errorCode: '',
    summary: '目录不存在或已被删除',
    var: { pageCount: 0, parentPath: null, recordCount: 0, resultList: [] },
  }));

  await assert.rejects(
    () => listGroupDiskDirectory({ fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN }),
    (error) => {
      assert.equal(error.code, 'UPSTREAM_REJECTED');
      assert.ok(error.reason.includes('errors.findParentFolderNotExisted'),
        `reason must carry the upstream code, got ${String(error.reason)}`);
      assert.equal(error.toJSON().code, 'UPSTREAM_REJECTED');
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test('walkGroupDisk reports a hit request ceiling as truncated instead of stopping quietly', async () => {
  // Every directory holds two more directories, so the walk can never finish.
  const { calls, fetchGroupList } = createFakeGroupList((body) => okResponse([
    dirItem(`${body.parentId}-a`, `d-${body.parentId}-a`),
    dirItem(`${body.parentId}-b`, `d-${body.parentId}-b`),
  ]));

  const result = await walkGroupDisk({
    fetchGroupList,
    groupId: GROUP_ID,
    createdByUsn: CREATOR_USN,
    maxRequests: 3,
  });

  assert.equal(result.requestCount, 3);
  assert.equal(calls.length, 3);
  assert.equal(result.truncated, true, 'a request ceiling must be visible as truncation');
  assert.equal(result.stopReason, 'max-requests');
  assert.equal(result.complete, false);
  assert.equal(result.dirCount, 6, 'three pages of two directories each');
  assert.equal(result.fileCount, 0);
  assert.equal(result.maxDepthReached, 1, 'breadth-first: root, then two depth-1 directories');
  assert.deepEqual(result.failures, []);
});

test('resolveCreatorUsn caches per groupId so the space list is read once', async () => {
  const { calls, fetchGroupList } = createFakeGroupList(() => okResponse([
    { groupId: 517025, groupName: '另一个空间', createdByUsn: 10054011, diskType: 2, isFolderAsGroup: 1 },
    { groupId: 750780, groupName: '数智能力开发组管理总控表', createdByUsn: CREATOR_USN, diskType: 2, isFolderAsGroup: 1 },
  ], { recordCount: 2 }));

  const cache = new Map();
  const first = await resolveCreatorUsn({ fetchGroupList, groupId: GROUP_ID, cache });
  const second = await resolveCreatorUsn({ fetchGroupList, groupId: GROUP_ID, cache });

  assert.equal(first, String(CREATOR_USN));
  assert.equal(second, String(CREATOR_USN));
  assert.equal(calls.length, 1, 'the second call must be served from the cache');
  assert.equal(cache.get(GROUP_ID), String(CREATOR_USN));

  // The space list is addressed with the empty-string sentinel and has no
  // createdByUsn yet — that value is what this call is looking for.
  const body = calls[0];
  assert.equal(body.parentId, '');
  assert.equal(body.diskType, 2);
  assert.equal(body.isGroup, 1);
  assert.equal(Object.hasOwn(body, 'createdByUsn'), false);
});

test('the empty-string dirId sentinel is refused before it can return the space list', async () => {
  const { calls, fetchGroupList } = createFakeGroupList(() => okResponse([]));

  await assert.rejects(
    () => listGroupDiskDirectory({ fetchGroupList, groupId: GROUP_ID, dirId: '', createdByUsn: CREATOR_USN }),
    (error) => error.code === 'INVALID_ARGUMENT' && error.reason === 'invalid-dir-id',
  );
  assert.equal(calls.length, 0);
});

test('a space-list payload inside a directory listing is rejected, not normalized', async () => {
  const { fetchGroupList } = createFakeGroupList(() => okResponse([
    { groupId: 750780, groupName: '数智能力开发组管理总控表', createdByUsn: CREATOR_USN, diskType: 2 },
  ]));

  await assert.rejects(
    () => listGroupDiskDirectory({ fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN }),
    (error) => error.code === 'UPSTREAM_REJECTED' && error.reason === 'space-list-not-directory',
  );
});

test('pagination is derived from recordCount and pageCount', async () => {
  const pages = {
    '1': Array.from({ length: 50 }, (_, index) => fileItem(`f${index}`, `f${index}.txt`)),
    '2': Array.from({ length: 50 }, (_, index) => fileItem(`g${index}`, `g${index}.txt`)),
    '3': Array.from({ length: 20 }, (_, index) => fileItem(`h${index}`, `h${index}.txt`)),
  };
  const { fetchGroupList } = createFakeGroupList((body) => ({
    code: 'S_OK',
    errorCode: '',
    summary: '',
    var: { pageCount: 3, recordCount: 120, resultList: pages[body.reqPage] ?? [] },
  }));

  const first = await listGroupDiskDirectory({ fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN });
  assert.equal(first.items.length, 50);
  assert.equal(first.complete, false);
  assert.equal(first.nextPage, 2);

  const last = await listGroupDiskDirectory({ fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN, page: 3 });
  assert.equal(last.items.length, 20);
  assert.equal(last.complete, true);
  assert.equal(last.nextPage, null);
});

test('an aborted walk throws the abort reason and issues no further request', async () => {
  const controller = new AbortController();
  const { calls, fetchGroupList } = createFakeGroupList((body, index) => {
    if (index === 2) controller.abort();
    return okResponse([dirItem(`${body.parentId}-d`, `d-${body.parentId}`)]);
  });

  await assert.rejects(
    () => walkGroupDisk({
      fetchGroupList,
      groupId: GROUP_ID,
      createdByUsn: CREATOR_USN,
      signal: controller.signal,
    }),
    (error) => error?.name === 'AbortError' || error?.code === 'ABORT_ERR',
  );
  // Root, then the first child; the abort lands between requests.
  assert.equal(calls.length, 2);
});

test('a failed directory is collected in failures while the walk continues', async () => {
  const { fetchGroupList } = createFakeGroupList((body) => {
    if (body.parentId === 'bad') {
      return {
        code: 'errors.findParentFolderNotExisted',
        errorCode: '',
        summary: '目录不存在或已被删除',
        var: { pageCount: 0, recordCount: 0, resultList: [] },
      };
    }
    if (body.parentId === GROUP_ID) return okResponse([dirItem('bad', 'bad'), dirItem('good', 'good')]);
    return okResponse([fileItem(`${body.parentId}-f`, 'f.txt')]);
  });

  const result = await walkGroupDisk({ fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN });

  assert.equal(result.truncated, false);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].parentId, 'bad');
  assert.equal(result.failures[0].code, 'UPSTREAM_REJECTED');
  assert.ok(result.failures[0].reason.includes('errors.findParentFolderNotExisted'));
  assert.equal(result.fileCount, 1, 'the healthy directory was still walked');
  assert.equal(result.dirCount, 2);
  assert.equal(result.complete, false, 'a walk with failures cannot claim complete coverage');
});

test('walkGroupDisk visits each item once through onItem with its parent context', async () => {
  const { fetchGroupList } = createFakeGroupList((body) => {
    if (body.parentId === GROUP_ID) return okResponse([dirItem('d1', '研发'), fileItem('f1', 'root.txt')]);
    return okResponse([fileItem('f2', 'inner.txt')]);
  });
  const seen = [];

  const result = await walkGroupDisk({
    fetchGroupList,
    groupId: GROUP_ID,
    createdByUsn: CREATOR_USN,
    onItem: (item, context) => seen.push({ id: item.id, name: item.name, ...context }),
  });

  assert.deepEqual(seen, [
    { id: 'd1', name: '研发', parentId: GROUP_ID, depth: 0 },
    { id: 'f1', name: 'root.txt', parentId: GROUP_ID, depth: 0 },
    { id: 'f2', name: 'inner.txt', parentId: 'd1', depth: 1 },
  ]);
  assert.equal(result.dirCount, 1);
  assert.equal(result.fileCount, 2);
  assert.equal(result.maxDepthReached, 1);
  assert.equal(result.requestCount, 2);
  assert.equal(result.truncated, false);
  assert.equal(result.stopReason, null);
  assert.equal(result.complete, true);
});

test('maxDepth 0 reports the undescended directories as depth truncation', async () => {
  const { fetchGroupList } = createFakeGroupList((body) => okResponse([
    dirItem(`${body.parentId}-d`, 'd'),
  ]));

  const result = await walkGroupDisk({
    fetchGroupList,
    groupId: GROUP_ID,
    createdByUsn: CREATOR_USN,
    maxDepth: 0,
  });

  assert.equal(result.requestCount, 1, 'only the root page may be read');
  assert.equal(result.dirCount, 1);
  assert.equal(result.truncated, true);
  assert.equal(result.stopReason, 'max-depth');
  assert.equal(result.complete, false);
});

test('out-of-range page, pageSize, maxDepth and maxRequests are refused before any request', async () => {
  const { calls, fetchGroupList } = createFakeGroupList(() => okResponse([]));

  await assert.rejects(() => listGroupDiskDirectory({
    fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN, pageSize: GROUP_DISK_LIMITS.maxPageSize + 1,
  }), (error) => error.code === 'INVALID_ARGUMENT' && error.reason === 'invalid-page-size');
  await assert.rejects(() => listGroupDiskDirectory({
    fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN, page: 0,
  }), (error) => error.code === 'INVALID_ARGUMENT' && error.reason === 'invalid-page');
  await assert.rejects(() => walkGroupDisk({
    fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN, maxDepth: GROUP_DISK_LIMITS.maxDepth + 1,
  }), (error) => error.code === 'INVALID_ARGUMENT' && error.reason === 'invalid-max-depth');
  await assert.rejects(() => walkGroupDisk({
    fetchGroupList, groupId: GROUP_ID, createdByUsn: CREATOR_USN, maxRequests: 0,
  }), (error) => error.code === 'INVALID_ARGUMENT' && error.reason === 'invalid-max-requests');
  assert.equal(calls.length, 0);
});

test('resolveCreatorUsn fails loudly when the space is not listed', async () => {
  const { fetchGroupList } = createFakeGroupList(() => okResponse([
    { groupId: 517025, groupName: '另一个空间', createdByUsn: 10054011 },
  ], { recordCount: 1 }));

  await assert.rejects(
    () => resolveCreatorUsn({ fetchGroupList, groupId: 999999, cache: new Map() }),
    (error) => error.code === 'GROUP_DISK_CREATOR_USN_MISSING' && error.reason === 'space-not-listed',
  );
});

test('the limits are frozen at the measured values', () => {
  // maxDepth 从 6 提到 12 是**实测驱动**的改动，不是宽松：放开页请求上限后同一棵树
  // filesSeen 从 1334 涨到 1681（347 个文件在 6 层以下），stopReason 却一直是 max-depth，
  // 表现为"看着抓完了"。断言仍然冻结具体数值，这样下次改动必须显式改这条。
  assert.deepEqual({ ...GROUP_DISK_LIMITS }, { maxPageSize: 50, maxPage: 100, maxDepth: 12 });
  assert.equal(Object.isFrozen(GROUP_DISK_LIMITS), true);
});

test('the groupDisk.list operation is declared and cannot resolve to the IM group adapter', () => {
  assert.deepEqual({ ...TRANSPORT_OPERATIONS['groupDisk.list'] }, { group: 'groupDisk', method: 'list' });
  assert.throws(() => requireTransportOperation(null, 'groupDisk.list'),
    (error) => error.code === 'ecpan-cloud-transport-unavailable');
  assert.throws(() => requireTransportOperation({ groups: { list: async () => ({}) } }, 'groupDisk.list'),
    (error) => error.reason === 'transport-method-missing');
  const fn = requireTransportOperation({ groupDisk: { list: async () => ({}) } }, 'groupDisk.list');
  assert.equal(typeof fn, 'function');
});
