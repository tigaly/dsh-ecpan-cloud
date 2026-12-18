import { CloudError } from '../contract/index.mjs';

/**
 * Enumeration of cloud-disk group spaces (the `diskType=2` knowledge corpus).
 *
 * ## Why this is its own module
 * The vendored `groups` adapter lists the **IM** group space
 * (`/webaace/GroupSpace/getData`, a `#/im` JSSDK call keyed by `groupToken`).
 * A cloud-disk group space is a different data plane reached through the portal
 * endpoint below, with a different addressing rule. Sharing one code path or one
 * operation name between the two would make a knowledge scan quietly read the
 * wrong corpus, so this module owns the disk-side protocol only and hands the
 * page-level request to an injected `fetchGroupList`.
 *
 * ## The verified request (P0, measured — do not re-derive)
 * ```
 * POST /drive/service/group/group?func=group:groupList
 * {"createdByUsn":10054994,"diskType":2,"isGroup":1,"orderBy":"desc",
 *  "orderField":"modify_date","pageSize":50,"parentId":"750780",
 *  "picHeight":72,"picThumbnail":1,"picWidth":72,"reqPage":"1",
 *  "isGroupMembers":false}
 * ```
 * Response shape: `{ code, errorCode, summary, var }` with the list in
 * `var.resultList` (not `resultList`, not `data.resultList`) plus
 * `var.recordCount` / `var.pageCount`.
 *
 * ## The two traps this module refuses to step into
 * 1. **`createdByUsn` is the space creator's USN, not the signed-in user's.**
 *    The signed-in USN (`disk:userInfo`, 10055007) yields
 *    `errors.findParentFolderNotExisted`. It is never a fallback here: a missing
 *    creator USN raises `GROUP_DISK_CREATOR_USN_MISSING` before any request.
 * 2. **`parentId: ""` / `"-2"` is the *space list*, not a directory root.**
 *    Those sentinels return the 108 spaces, which is this plugin's version of
 *    "empty folder" if mishandled: it would index 108 space shells as one
 *    folder's children. `dirId: ""` is therefore rejected, and an upstream page
 *    whose items look like spaces (no `fileName`, has `groupId`) is rejected
 *    instead of being normalized into directory entries.
 *
 * ## Error semantics
 * An upstream `code !== 'S_OK'` is a failure, never an empty folder: the thrown
 * `CloudError` carries `code: 'UPSTREAM_REJECTED'` and the upstream code in
 * `reason`. Coverage that is merely bounded is reported through `complete`,
 * `truncated` and `stopReason` — never by silently shortening a list.
 */

/** Hard limits shared by every caller, so no page of this corpus grows unbounded. */
/**
 * `maxDepth: 6` 曾当作"目录不会更深"的假设写死，实测这个空间比它深：把页请求上限放宽后，
 * 同一棵树的 `filesSeen` 从 1334 涨到 1681——**347 个文件在 6 层以下，索引根本看不见**，
 * 而 `stopReason` 一直是 `max-depth`，看起来却像"抓完了"。上限可以保护一次调用，
 * 但不该把文件藏起来：这里放到 12，调用方仍可用 `maxDepth` 自己收窄。
 */
export const GROUP_DISK_LIMITS = Object.freeze({ maxPageSize: 50, maxPage: 100, maxDepth: 12 });

/** The exact portal endpoint the injected `fetchGroupList` must post to. */
export const GROUP_DISK_LIST_PATH = '/drive/service/group/group?func=group:groupList';

/** Default request ceiling for a full walk (108 spaces × their subdirectories). */
/**
 * Page-request ceiling for one walk.
 *
 * 500 was too small for anything but a small space: this space holds 1334 files, and every
 * walk re-lists the directories *before* the files it already has, so the ceiling was
 * consumed by re-scanning (each run reported ~650 `unchanged` and stopped) while only a
 * dozen new files got through. Runs looked "almost done" for hours while never finishing.
 *
 * Raising the ceiling is the honest fix — the budget exists to bound one call, not to
 * ration the whole crawl. Rate limiting is already handled separately (the client backs off
 * on `RATE_LIMITED` with 400/1200 ms and retries), so a larger ceiling does not bypass it.
 * Callers that need the old bound can still pass `maxRequests` explicitly.
 */
const DEFAULT_MAX_REQUESTS = 4000;

/** How many space→creator-USN pairs the process keeps when no cache is injected. */
const MAX_CACHED_CREATORS = 2_048;

/**
 * Fallback cache for {@link resolveCreatorUsn}.
 *
 * A space creator's USN depends only on the space, not on the signed-in account,
 * so one process-wide map is safe; an injected `cache` always wins so a caller can
 * scope invalidation to its own provider or account epoch.
 */
const defaultCreatorCache = new Map();

/**
 * The named failure required when a creator USN cannot be established.
 *
 * `CloudError` rejects codes outside `ERROR_CODE_VALUES`, and the error-code
 * table lives in `src/contract/constants.mjs` (outside this module's ownership),
 * so this stays a plain `Error` with a stable `code` instead of a fabricated
 * `CloudError`.
 */
export class GroupDiskCreatorUsnMissingError extends Error {
  constructor(groupId, reason) {
    super(`The group disk space ${String(groupId)} has no resolvable creator USN.`);
    this.name = 'GroupDiskCreatorUsnMissingError';
    this.code = 'GROUP_DISK_CREATOR_USN_MISSING';
    this.reason = reason;
    this.groupId = String(groupId);
  }
}

function invalidArgument(message, reason) {
  return new CloudError('INVALID_ARGUMENT', message, { reason });
}

function upstreamRejected(message, reason) {
  return new CloudError('UPSTREAM_REJECTED', message, { reason });
}

function requireFetch(fetchGroupList) {
  if (typeof fetchGroupList !== 'function') {
    throw invalidArgument('A fetchGroupList function is required.', 'missing-fetch-group-list');
  }
}

function cleanId(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (Number.isSafeInteger(value)) return String(value);
  return null;
}

/**
 * Normalize a USN to the positive integer the endpoint expects.
 *
 * Both `number` and decimal `string` are accepted because the space list and the
 * verified request disagree on the wire spelling; anything else is `null`, and
 * every caller turns `null` into `GROUP_DISK_CREATOR_USN_MISSING` rather than
 * falling back to the signed-in user.
 */
function normalizeUsn(value) {
  if (Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[0-9]{1,16}$/u.test(value.trim())) {
    const numeric = Number(value.trim());
    return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
  }
  return null;
}

function requireGroupId(groupId) {
  const id = cleanId(groupId);
  if (!id || id.length > 128) {
    throw invalidArgument('groupId must be a non-empty group id.', 'invalid-group-id');
  }
  return id;
}

function requirePage(page) {
  if (!Number.isSafeInteger(page) || page < 1 || page > GROUP_DISK_LIMITS.maxPage) {
    throw invalidArgument(`page must be an integer between 1 and ${GROUP_DISK_LIMITS.maxPage}.`, 'invalid-page');
  }
  return page;
}

function requirePageSize(pageSize) {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > GROUP_DISK_LIMITS.maxPageSize) {
    throw invalidArgument(`pageSize must be an integer between 1 and ${GROUP_DISK_LIMITS.maxPageSize}.`, 'invalid-page-size');
  }
  return pageSize;
}

function requireDirId(dirId) {
  const id = cleanId(dirId);
  if (!id) {
    // `''` is the space-list sentinel; omitting `dirId` is the only way to ask
    // for the space root, so an empty id must never reach the endpoint.
    throw invalidArgument('dirId must be a non-empty appFileId; omit it to list the space root.', 'invalid-dir-id');
  }
  return id;
}

/**
 * Build the verified `group:groupList` request body for one directory page.
 *
 * Exported so the transport wiring posts exactly the measured body instead of
 * re-deriving the field names.
 */
export function groupDiskListBody({ parentId, createdByUsn, page, pageSize }) {
  return {
    createdByUsn,
    diskType: 2,
    isGroup: 1,
    orderBy: 'desc',
    orderField: 'modify_date',
    pageSize,
    parentId,
    picHeight: 72,
    picThumbnail: 1,
    picWidth: 72,
    reqPage: String(page),
    isGroupMembers: false,
  };
}

/** Build the space-list body (`parentId: ''`); it deliberately has no `createdByUsn`. */
export function groupDiskSpaceListBody({ page, pageSize }) {
  return {
    diskType: 2,
    isGroup: 1,
    orderBy: 'desc',
    orderField: 'modify_date',
    pageSize,
    parentId: '',
    picHeight: 72,
    picThumbnail: 1,
    picWidth: 72,
    reqPage: String(page),
    isGroupMembers: false,
  };
}

/** Validate the upstream envelope and return `var`. */
function readUpstreamEnvelope(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw upstreamRejected('The group list endpoint returned a non-object response.', 'invalid-response');
  }
  const code = response.code;
  if (code !== 'S_OK') {
    const reason = typeof code === 'string' && code.trim() !== '' ? code.trim().slice(0, 64) : 'upstream-code-missing';
    throw upstreamRejected('The group list endpoint rejected the request.', reason);
  }
  const payload = response.var;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw upstreamRejected('The group list response carries no result envelope.', 'missing-result-envelope');
  }
  if (!Array.isArray(payload.resultList)) {
    throw upstreamRejected('The group list response carries no result list.', 'missing-result-list');
  }
  return payload;
}

/**
 * Detect the space-list shape leaking into a directory listing.
 *
 * Space items carry `groupId`/`groupName` and no `fileName`; directory items carry
 * `appFileId`/`fileName`. Seeing only space-shaped items means the request was
 * answered from the space-list domain, which must fail loudly.
 */
function isSpaceListPayload(list) {
  if (list.length === 0) return false;
  return list.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item)
    && !(typeof item.fileName === 'string' && item.fileName !== '')
    && item.groupId !== undefined && item.groupId !== null);
}

/** Map one upstream record onto the lister's stable entry shape. */
function groupDiskEntry(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw upstreamRejected('The group list contained a non-object item.', 'invalid-item');
  }
  const id = cleanId(raw.appFileId);
  if (!id) throw upstreamRejected('The group list item omits its appFileId.', 'invalid-item-id');
  const name = typeof raw.fileName === 'string' ? raw.fileName.trim() : '';
  if (!name) throw upstreamRejected('The group list item omits its fileName.', 'invalid-item-name');
  const md5 = typeof raw.fileMd5 === 'string' && /^[0-9a-f]{32}$/iu.test(raw.fileMd5.trim())
    ? raw.fileMd5.trim().toLowerCase()
    : null;
  return {
    id,
    name,
    isDirectory: Number(raw.fileType) === 1,
    fileSize: Number.isSafeInteger(raw.fileSize) && raw.fileSize >= 0 ? raw.fileSize : null,
    fileMd5: md5,
    modifiedAt: typeof raw.modifyDate === 'string' && raw.modifyDate ? raw.modifyDate : null,
    path: typeof raw.filePath === 'string' && raw.filePath ? raw.filePath : null,
  };
}

/**
 * Decide whether the page just read was the last one.
 *
 * `var.recordCount` and `var.pageCount` are cross-checked, and a short page is the
 * fallback when the provider omits both — an under-filled page is never read as
 * "this folder is complete" on its own.
 */
function isLastPage({ page, pageSize, received, recordCount, pageCount }) {
  if (received === 0) return true;
  const enoughByCount = Number.isSafeInteger(recordCount) ? page * pageSize >= recordCount : true;
  const enoughByPageCount = Number.isSafeInteger(pageCount) ? page >= pageCount : received < pageSize;
  return enoughByCount && enoughByPageCount;
}

function cacheStore(cache) {
  if (cache === undefined || cache === null) return defaultCreatorCache;
  if (typeof cache.get === 'function' && typeof cache.set === 'function') return cache;
  throw invalidArgument('cache must be a Map-like store exposing get and set.', 'invalid-cache');
}

function boundDefaultCache() {
  while (defaultCreatorCache.size > MAX_CACHED_CREATORS) {
    const oldest = defaultCreatorCache.keys().next();
    if (oldest.done) break;
    defaultCreatorCache.delete(oldest.value);
  }
}

function throwIfAborted(signal) {
  if (!signal || signal.aborted !== true) return;
  const reason = signal.reason;
  if (reason !== undefined && reason !== null) throw reason;
  const error = new Error('The group disk walk was aborted.');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

/**
 * Resolve the space creator's USN, the one value that unlocks directory listing.
 *
 * The verified space list (`parentId: ''`) reports `createdByUsn` per space, so it
 * is cached by `groupId`. When the space cannot be found, or carries no usable
 * creator USN, this throws {@link GroupDiskCreatorUsnMissingError}; it never falls
 * back to the signed-in user's USN.
 *
 * @returns {Promise<string>} the creator USN as a decimal string
 */
export async function resolveCreatorUsn({ fetchGroupList, groupId, cache } = {}) {
  requireFetch(fetchGroupList);
  const id = requireGroupId(groupId);
  const store = cacheStore(cache);
  const cached = store.get(id);
  if (cached !== undefined && cached !== null) {
    const usn = normalizeUsn(cached);
    if (usn === null) {
      if (typeof store.delete === 'function') store.delete(id);
    } else {
      return String(usn);
    }
  }
  const pageSize = GROUP_DISK_LIMITS.maxPageSize;
  for (let page = 1; page <= GROUP_DISK_LIMITS.maxPage; page += 1) {
    const payload = readUpstreamEnvelope(await fetchGroupList(groupDiskSpaceListBody({ page, pageSize })));
    for (const raw of payload.resultList) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      if (String(raw.groupId) !== id) continue;
      const usn = normalizeUsn(raw.createdByUsn);
      if (usn === null) throw new GroupDiskCreatorUsnMissingError(id, 'space-creator-usn-missing');
      const value = String(usn);
      store.set(id, value);
      if (store === defaultCreatorCache) boundDefaultCache();
      return value;
    }
    const pageCount = Number.isSafeInteger(payload.pageCount) ? payload.pageCount : null;
    const exhausted = payload.resultList.length === 0
      || (pageCount === null ? payload.resultList.length < pageSize : page >= pageCount);
    if (exhausted) break;
  }
  throw new GroupDiskCreatorUsnMissingError(id, 'space-not-listed');
}

/**
 * List one directory page of a cloud-disk group space.
 *
 * `dirId` omitted means the space root, whose `parentId` is `String(groupId)`; a
 * present `dirId` is used verbatim as `parentId`.
 *
 * @returns {Promise<{items: object[], recordCount: number, page: number, pageSize: number,
 *   nextPage: number|null, complete: boolean}>} `nextPage: null` while `complete: false`
 *   means the page budget (`GROUP_DISK_LIMITS.maxPage`) is exhausted.
 */
export async function listGroupDiskDirectory({
  fetchGroupList,
  groupId,
  dirId,
  page = 1,
  pageSize = GROUP_DISK_LIMITS.maxPageSize,
  createdByUsn,
} = {}) {
  requireFetch(fetchGroupList);
  const id = requireGroupId(groupId);
  const usn = normalizeUsn(createdByUsn);
  if (usn === null) throw new GroupDiskCreatorUsnMissingError(id, 'created-by-usn-not-provided');
  const targetPage = requirePage(page);
  const targetPageSize = requirePageSize(pageSize);
  const parentId = dirId === undefined || dirId === null ? id : requireDirId(dirId);

  const body = groupDiskListBody({
    parentId,
    createdByUsn: usn,
    page: targetPage,
    pageSize: targetPageSize,
  });
  const payload = readUpstreamEnvelope(await fetchGroupList(body));
  if (isSpaceListPayload(payload.resultList)) {
    throw upstreamRejected(
      'The group list endpoint returned the space list instead of a directory listing.',
      'space-list-not-directory',
    );
  }
  const items = payload.resultList.map((raw) => groupDiskEntry(raw));
  const recordCount = Number.isSafeInteger(payload.recordCount) && payload.recordCount >= 0
    ? payload.recordCount
    : items.length;
  const pageCount = Number.isSafeInteger(payload.pageCount) ? payload.pageCount : null;
  const complete = isLastPage({
    page: targetPage,
    pageSize: targetPageSize,
    received: items.length,
    recordCount,
    pageCount,
  });
  const nextPage = complete || targetPage >= GROUP_DISK_LIMITS.maxPage ? null : targetPage + 1;
  return { items, recordCount, page: targetPage, pageSize: targetPageSize, nextPage, complete };
}

/**
 * Breadth-first, budgeted walk of one cloud-disk group space.
 *
 * Bounds are honoured by reporting them, never by shortening a list silently:
 * reaching `maxRequests` or `maxDepth` (or a directory whose page budget ran out)
 * sets `truncated: true` with a `stopReason`. A directory whose listing failed is
 * collected in `failures` and the walk continues, because one dead folder in a
 * 108-space census must not hide the rest — but such a walk still reports
 * `complete: false`.
 *
 * Cancellation is cooperative and observable: `signal` is checked before every
 * breadth-first node and before every page request, and an abort **throws**
 * `signal.reason` (the same contract as `knowledge.mjs`). A cancelled walk
 * therefore never returns a partial result that a caller could mistake for a
 * complete one; the caller keeps whatever `onItem` already delivered.
 *
 * @param {object} options
 * @param {(body: object) => Promise<object>} options.fetchGroupList page transport
 * @param {string|number} options.groupId the space id
 * @param {string|number} options.createdByUsn the *space creator's* USN
 * @param {number} [options.maxDepth] 0..`GROUP_DISK_LIMITS.maxDepth`
 * @param {number} [options.maxRequests] page-request ceiling
 * @param {AbortSignal} [options.signal]
 * @param {(item: object, context: {parentId: string, depth: number}) => void} [options.onItem]
 * @returns {Promise<{dirCount: number, fileCount: number, maxDepthReached: number,
 *   requestCount: number, truncated: boolean, stopReason: string|null,
 *   failures: object[], complete: boolean}>}
 */
export async function walkGroupDisk({
  fetchGroupList,
  groupId,
  createdByUsn,
  maxDepth = GROUP_DISK_LIMITS.maxDepth,
  maxRequests = DEFAULT_MAX_REQUESTS,
  signal,
  onItem,
  startParentId,
} = {}) {
  requireFetch(fetchGroupList);
  const id = requireGroupId(groupId);
  const usn = normalizeUsn(createdByUsn);
  if (usn === null) throw new GroupDiskCreatorUsnMissingError(id, 'created-by-usn-not-provided');
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > GROUP_DISK_LIMITS.maxDepth) {
    throw invalidArgument(`maxDepth must be an integer between 0 and ${GROUP_DISK_LIMITS.maxDepth}.`, 'invalid-max-depth');
  }
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) {
    throw invalidArgument('maxRequests must be a positive integer.', 'invalid-max-requests');
  }
  if (onItem !== undefined && onItem !== null && typeof onItem !== 'function') {
    throw invalidArgument('onItem must be a function when provided.', 'invalid-on-item');
  }
  throwIfAborted(signal);

  // `startParentId` 让"目录级 Grant"从**那个目录**开始走，而不是从空间根开始。
  // 缺省仍是空间根（`groupId`），行为不变。
  //
  // 为什么必须支持：目录级授权若从根走，会把同级目录的名字也从 provider 拉回本地
  // 再丢弃——那是无谓的暴露面，不是性能问题。P0 实测服务端不支持"只列授权子树"，
  // 所以"从正确的起点开始"是唯一能收窄暴露的手段。
  const startId = startParentId === undefined || startParentId === null
    ? id
    : requireDirId(startParentId);
  const queue = [{ parentId: startId, depth: 0 }];
  const visited = new Set();
  const failures = [];
  const pageSize = GROUP_DISK_LIMITS.maxPageSize;
  let requestCount = 0;
  let dirCount = 0;
  let fileCount = 0;
  let maxDepthReached = 0;
  let truncated = false;
  let stopReason = null;

  outer: while (queue.length > 0) {
    throwIfAborted(signal);
    // Checked before taking a node, so a node that is never listed never counts
    // towards `maxDepthReached` (that number must describe what was read).
    if (requestCount >= maxRequests) {
      truncated = true;
      stopReason = stopReason ?? 'max-requests';
      break outer;
    }
    const current = queue.shift();
    if (visited.has(current.parentId)) continue;
    visited.add(current.parentId);
    if (current.depth > maxDepthReached) maxDepthReached = current.depth;
    let page = 1;
    let pageComplete = false;
    while (!pageComplete) {
      if (requestCount >= maxRequests) {
        truncated = true;
        stopReason = stopReason ?? 'max-requests';
        break outer;
      }
      throwIfAborted(signal);
      let result;
      try {
        requestCount += 1;
        result = await listGroupDiskDirectory({
          fetchGroupList,
          groupId: id,
          createdByUsn: usn,
          dirId: current.parentId,
          page,
          pageSize,
        });
      } catch (error) {
        throwIfAborted(signal);
        failures.push({
          parentId: current.parentId,
          code: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
          reason: typeof error?.reason === 'string' ? error.reason : null,
        });
        break;
      }
      for (const item of result.items) {
        if (onItem) onItem(item, { parentId: current.parentId, depth: current.depth });
        if (!item.isDirectory) {
          fileCount += 1;
          continue;
        }
        dirCount += 1;
        if (current.depth < maxDepth) {
          queue.push({ parentId: item.id, depth: current.depth + 1 });
        } else {
          truncated = true;
          stopReason = stopReason ?? 'max-depth';
        }
      }
      pageComplete = result.complete === true;
      if (!pageComplete) {
        if (result.nextPage === null || result.nextPage <= page) {
          truncated = true;
          stopReason = stopReason ?? 'max-page';
          break;
        }
        page = result.nextPage;
      }
    }
  }
  if (queue.length > 0) {
    truncated = true;
    stopReason = stopReason ?? 'pending-queue';
  }
  return {
    dirCount,
    fileCount,
    maxDepthReached,
    requestCount,
    truncated,
    stopReason,
    failures,
    complete: !truncated && failures.length === 0,
  };
}
