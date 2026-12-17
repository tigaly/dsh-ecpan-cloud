import { CloudError, createCoverage } from '../contract/index.mjs';
import { resolveCreatorUsn, walkGroupDisk } from './group-disk-lister.mjs';

/**
 * Bounded knowledge scan over the published transport.
 *
 * Ported from `dsh-im`'s `service-knowledge.mjs` with the *semantics* preserved
 * verbatim, because those semantics are the security-relevant part:
 *
 * - a scan is budgeting (`maxRoots`/`maxDepth`/`maxItemsPerRoot`/`maxDurationMs`),
 *   and an exhausted budget reports `complete:false` instead of a truncated list
 *   that looks complete;
 * - a group directory listing has no completeness cursor, so even a fully walked
 *   local queue stays `complete:'unknown'` (`service-knowledge.mjs:194-200`, G4);
 * - two resources with the same exact name raise `AMBIGUOUS_NAME` with candidates
 *   instead of silently picking one (G6, `service-knowledge.mjs:67-84`);
 * - `recursive` is part of a root's identity, so a recursive root and the exact
 *   same `parentId` are different roots (`service-knowledge.mjs:13-22`).
 */

export const KNOWLEDGE_LIMITS = Object.freeze({
  maxRoots: 4,
  maxDepth: 6,
  maxItemsPerRoot: 2_000,
  maxItems: 8_000,
  maxDurationMs: 30_000,
  maxConcurrency: 1,
});

export function knowledgeRootId(resource) {
  if (resource?.kind === 'drive-root') {
    return `drive-${resource.parentId}${resource.recursive ? '-recursive' : ''}`;
  }
  if (resource?.kind === 'group-space') return `group-${resource.groupId}-${resource.dirId}`;
  // 云盘「群组空间」（diskType=2）：与 IM 群文件(group-)是两个命名空间，前缀不得复用。
  // dirId 缺省 = 空间根；有值 = 该目录。root 形态与子目录形态都必须稳定可解析。
  if (resource?.kind === 'group-disk') {
    return `group-disk-${resource.groupId}${resource.dirId ? `-${resource.dirId}` : ''}`;
  }
  return null;
}

export function knowledgeRootsFromGrant(grant) {
  if (!grant?.scopes?.includes('knowledge.read') || !Array.isArray(grant.resources)) return [];
  const roots = [];
  for (const resource of grant.resources) {
    const rootId = knowledgeRootId(resource);
    if (!rootId) continue;
    roots.push(Object.freeze({ rootId, resource }));
  }
  return roots;
}

/** A scan budget that can be exhausted by items or by wall clock. */
export class ScanBudget {
  constructor({ maxItems = KNOWLEDGE_LIMITS.maxItems, maxDurationMs = KNOWLEDGE_LIMITS.maxDurationMs, now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxItems) || maxItems < 1) throw new TypeError('maxItems must be positive');
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1) throw new TypeError('maxDurationMs must be positive');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.maxItems = maxItems;
    this.maxDurationMs = maxDurationMs;
    this.now = now;
    this.startedAt = now();
    this.consumed = 0;
  }

  get remainingItems() {
    return Math.max(0, this.maxItems - this.consumed);
  }

  get remainingMs() {
    return Math.max(0, this.maxDurationMs - (this.now() - this.startedAt));
  }

  consume(count) {
    if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('count must be a non-negative integer');
    this.consumed += count;
  }

  assertActive() {
    if (this.remainingMs <= 0) {
      throw new CloudError('TOO_LARGE', 'The knowledge scan exceeded its time budget.', { reason: 'scan-timeout' });
    }
    if (this.remainingItems <= 0) {
      throw new CloudError('TOO_LARGE', 'The knowledge scan exceeded its item budget.', { reason: 'scan-quota' });
    }
  }
}

function publicCandidate(root, item, parentPath) {
  return {
    rootId: root.rootId,
    kind: root.resource.kind,
    appFileId: item.appFileId ?? null,
    fileId: item.fileId ?? item.id ?? null,
    parentId: item.parentId ?? null,
    dirId: item.dirId ?? null,
    groupId: item.groupId ?? null,
    rootUsn: item.rootUsn ?? null,
    fileType: item.fileType ?? null,
    diskType: item.diskType ?? null,
    version: item.version ?? null,
    fileName: item.fileName ?? item.name ?? null,
    fileSize: item.fileSize ?? null,
    fileMd5: item.fileMd5 ?? null,
    parentPath,
  };
}

function matches(candidate, query, exactName) {
  const name = candidate.fileName ?? '';
  if (exactName !== undefined && exactName !== null) return name === exactName;
  if (!query) return true;
  return String(name).toLocaleLowerCase().includes(String(query).toLocaleLowerCase());
}

function duplicateNameError(candidates) {
  const byName = new Map();
  for (const candidate of candidates) {
    const key = `${candidate.groupId ?? ''}:${candidate.appFileId ?? candidate.fileId ?? ''}`;
    if (!byName.has(key)) byName.set(key, candidate);
  }
  if (byName.size <= 1) return null;
  return new CloudError('AMBIGUOUS_NAME',
    'More than one knowledge resource has the requested exact name.', {
      candidates: [...byName.values()].map((candidate) => ({
        rootId: candidate.rootId,
        title: candidate.fileName,
        parentPath: candidate.parentPath,
        fileSize: candidate.fileSize,
        fileMd5: candidate.fileMd5,
      })),
    });
}

async function scanDriveRoot({ root, driveList, query, exactName, budget, state, signal }) {
  const found = [];
  const queue = [{ parentId: root.resource.parentId, depth: 0, parentPath: '' }];
  const visited = new Set();
  let complete = true;
  while (queue.length > 0) {
    if (signal?.aborted) throw signal.reason;
    const current = queue.shift();
    if (visited.has(current.parentId)) continue;
    visited.add(current.parentId);
    let page = 1;
    let pageComplete = false;
    while (!pageComplete) {
      try {
        budget.assertActive();
      } catch (error) {
        if (error?.code !== 'TOO_LARGE') throw error;
        complete = false;
        break;
      }
      if (state.count >= state.maxItemsPerRoot) {
        complete = false;
        break;
      }
      const result = await driveList({
        parentId: current.parentId,
        page,
        pageSize: Math.min(50, state.maxItemsPerRoot - state.count, budget.remainingItems),
      });
      const items = Array.isArray(result?.items) ? result.items : [];
      state.count += items.length;
      if (items.length > 0) budget.consume(items.length);
      for (const item of items) {
        if (item.fileType === 1) {
          if (root.resource.recursive && current.depth < state.maxDepth) {
            queue.push({
              parentId: item.appFileId,
              depth: current.depth + 1,
              parentPath: current.parentPath ? `${current.parentPath}/${item.fileName ?? item.name}` : (item.fileName ?? item.name),
            });
          } else if (root.resource.recursive) {
            complete = false;
          }
        } else {
          const candidate = publicCandidate(root, item, current.parentPath);
          if (matches(candidate, query, exactName)) found.push(candidate);
        }
      }
      pageComplete = result?.complete === true;
      if (!pageComplete && items.length === 0) {
        complete = false;
        break;
      }
      const nextPage = result?.nextPage ?? page + 1;
      if (!Number.isSafeInteger(nextPage) || nextPage <= page) {
        complete = false;
        break;
      }
      page = nextPage;
      if (state.count >= state.maxItemsPerRoot) {
        if (!pageComplete) complete = false;
        break;
      }
    }
    if (!complete && state.count >= state.maxItemsPerRoot) break;
  }
  if (queue.length > 0) complete = false;
  return { matches: found, complete, scannedCount: state.count };
}

async function scanGroupRoot({ root, groupsList, query, exactName, budget, state, signal }) {
  const found = [];
  const queue = [{ dirId: root.resource.dirId, depth: 0, parentPath: '' }];
  const visited = new Set();
  let truncated = false;
  while (queue.length > 0) {
    if (signal?.aborted) throw signal.reason;
    const current = queue.shift();
    if (visited.has(current.dirId)) continue;
    visited.add(current.dirId);
    try {
      budget.assertActive();
    } catch (error) {
      if (error?.code !== 'TOO_LARGE') throw error;
      truncated = true;
      break;
    }
    if (state.count >= state.maxItemsPerRoot) {
      truncated = true;
      break;
    }
    const result = await groupsList({ groupId: root.resource.groupId, dirId: current.dirId });
    const received = Array.isArray(result?.items) ? result.items : [];
    const available = Math.min(state.maxItemsPerRoot - state.count, budget.remainingItems);
    const items = received.slice(0, available);
    if (items.length < received.length) truncated = true;
    state.count += items.length;
    if (items.length > 0) budget.consume(items.length);
    for (const item of items) {
      if (item.type === 'directory') {
        if (current.depth < state.maxDepth) {
          queue.push({
            dirId: item.id,
            depth: current.depth + 1,
            parentPath: current.parentPath ? `${current.parentPath}/${item.name}` : item.name,
          });
        } else truncated = true;
      } else {
        const candidate = publicCandidate(root, item, current.parentPath);
        if (matches(candidate, query, exactName)) found.push(candidate);
      }
    }
  }
  if (queue.length > 0) truncated = true;
  // The provider has no completeness cursor. A fully walked local queue is still
  // "unknown"; a truncated walk is explicitly incomplete.
  return { matches: found, complete: truncated ? false : 'unknown', scannedCount: state.count };
}

/**
 * Unwinds a {@link walkGroupDisk} walk from inside `onItem`, where a budget expires.
 *
 * `walkGroupDisk` calls `onItem` outside its page `try/catch`, so a throw here stops
 * the whole traversal. The catch in {@link scanGroupDiskRoot} turns it into
 * `complete:false` instead of an error, which is the same contract
 * `scanDriveRoot`/`scanGroupRoot` follow: an exhausted budget is *reported* as
 * incomplete coverage, never raised and never hidden behind a shorter list.
 */
class GroupDiskScanStop extends Error {
  constructor(reason) {
    super(`The group disk scan stopped: ${String(reason)}`);
    this.name = 'GroupDiskScanStop';
    this.reason = reason;
  }
}

/**
 * Build a knowledge hit from one cloud-disk group space entry.
 *
 * The lister speaks `{ id, name, isDirectory, fileSize, fileMd5, path }`; a hit speaks
 * `publicCandidate`'s field names. The mapping goes *through* `publicCandidate` so a
 * group-disk hit cannot drift from a drive/IM hit key by key.
 */
function groupDiskCandidate(root, item, context) {
  return publicCandidate(root, {
    appFileId: item.id,
    fileId: item.id,
    // `dirId` records *where the file was read from*: the walk node that listed it.
    // For entries at the space root that is the group id (the `parentId` the lister
    // posts for the root), for a subfolder its own appFileId — exactly the addressing
    // the endpoint itself uses, so `knowledge.read` can be handed it verbatim.
    parentId: context.parentId,
    dirId: context.parentId,
    groupId: root.resource.groupId,
    fileType: 2,
    diskType: 2,
    fileName: item.name,
    fileSize: item.fileSize,
    fileMd5: item.fileMd5,
  }, item.path ?? null);
}

/**
 * Scan one cloud-disk group space root (`diskType=2`).
 *
 * Three invariants make this the *safe* dispatch, not merely a working one:
 *
 * 1. **The space creator's USN is resolved once per root and its failure propagates.**
 *    The signed-in user's USN is never a fallback: that is the request the provider
 *    answers with `errors.findParentFolderNotExisted` (P0), and a silent empty hit
 *    list would read as "this space has no such file" instead of "we could not look".
 * 2. **A directory-scoped root is never widened to the space.** `walkGroupDisk` can
 *    only start at the space root, because a subfolder is addressed by an id only its
 *    parent's listing reveals. Scope is therefore decided per entry against the
 *    granted directory, and an entry outside the Grant is never turned into a hit —
 *    its *name* never leaves this function. A granted folder that never showed up in
 *    the walk reports `complete:false` (see 3.) instead of a quiet empty result: "we
 *    could not locate your folder" must not read as "your folder has no such file".
 * 3. **Coverage is never `true`.** The endpoint has no completeness cursor for a
 *    traversal (`recordCount`/`pageCount` describe one folder's page), so a fully
 *    walked queue is `'unknown'` — the same verdict `scanGroupRoot` reaches — and a
 *    bounded walk is `false`.
 */
async function scanGroupDiskRoot({ root, fetchGroupList, query, exactName, budget, state, signal }) {
  const found = [];
  // `undefined` means the space root itself, which is the whole walk's scope.
  const rootDirId = root.resource.dirId;
  // Breadth-first delivery guarantees a folder's membership is known before any of
  // its children arrive (the folder's own entry was delivered first), so one map is
  // enough; the walk's root node is not itself delivered, which is why it is compared
  // against `rootDirId` instead of looked up.
  const inScope = new Map();
  const scopeOf = (parentId) => (rootDirId === undefined
    ? true
    : parentId === rootDirId || inScope.get(parentId) === true);
  // A space-root root covers everything by definition. A directory root has to be
  // *located* before its coverage can be claimed, and the lister hands us every folder
  // as an item, so the granted folder's own entry is the proof that it exists.
  let scopeLocated = rootDirId === undefined;
  const createdByUsn = await resolveCreatorUsn({ fetchGroupList, groupId: root.resource.groupId });
  const onItem = (item, context) => {
    const scoped = scopeOf(context.parentId);
    // Every entry the provider returned counts, directories included — the budget
    // bounds provider work, exactly as `scanDriveRoot`/`scanGroupRoot` count a page,
    // not only the hits.
    try {
      budget.assertActive();
    } catch (error) {
      if (error?.code !== 'TOO_LARGE') throw error;
      throw new GroupDiskScanStop(error.reason ?? 'scan-budget');
    }
    if (state.count >= state.maxItemsPerRoot) {
      throw new GroupDiskScanStop('max-items-per-root');
    }
    budget.consume(1);
    state.count += 1;
    if (item.isDirectory) {
      if (item.id === rootDirId) scopeLocated = true;
      inScope.set(item.id, scoped);
      return;
    }
    if (!scoped) return;
    const candidate = groupDiskCandidate(root, item, context);
    if (matches(candidate, query, exactName)) found.push(candidate);
  };
  let walked = null;
  try {
    walked = await walkGroupDisk({
      fetchGroupList,
      groupId: root.resource.groupId,
      createdByUsn,
      maxDepth: state.maxDepth,
      signal,
      onItem,
    });
  } catch (error) {
    // Cancellation and upstream failures are the caller's to see. Only our own
    // budget stop becomes coverage.
    if (!(error instanceof GroupDiskScanStop)) throw error;
  }
  const fullyWalked = walked !== null && walked.complete === true;
  return {
    matches: found,
    // "We walked every folder" is not "the space holds nothing else": no cursor
    // proves the traversal matched the space, so `true` is never claimed here.
    // A granted directory the walk never delivered is `false` as well: `appFileId` is
    // compared verbatim all the way down (no case folding anywhere in the chain), so a
    // Grant spelled differently than the portal spells the folder would otherwise
    // return an empty hit list that looks like an authoritative "no such file".
    complete: fullyWalked && scopeLocated ? 'unknown' : false,
    scannedCount: state.count,
    // 把探测层的失败清单带上：`walkGroupDisk` 遇到上游拒信时**不抛**，只把它记在自己
    // 的 `failures` 里并返回 `complete:false`。如果这里丢掉，"为什么失败"就不可观测——
    // 上层只能看到 `complete:false`，而预算耗尽/深度触顶也是同样的值，
    // "上游拒绝了你的目录"与"我没跑完"在输出上无法区分。
    failures: Array.isArray(walked?.failures) ? walked.failures : [],
  };
}

/**
 * Scan one root.
 *
 * @param {object} options
 * @param {{rootId:string, resource:object}} options.root
 * @param {Function} options.driveList transport `drive.list`
 * @param {Function} options.groupsList transport `groups.list`
 * @param {Function} options.fetchGroupList transport `groupDisk.list` (one portal body in, one envelope out)
 */
export async function scanKnowledgeRoot({
  root,
  driveList,
  groupsList,
  fetchGroupList,
  query = '',
  exactName,
  maxDepth = KNOWLEDGE_LIMITS.maxDepth,
  maxItemsPerRoot = KNOWLEDGE_LIMITS.maxItemsPerRoot,
  budget,
  now = Date.now,
  signal,
}) {
  const ownBudget = budget ?? new ScanBudget({ maxItems: maxItemsPerRoot, now });
  const state = { count: 0, maxDepth, maxItemsPerRoot };
  // 三型空间必须显式分派，**不允许**落到 else 分支。
  // 事故背景：`group-disk`（云盘群组空间）与 `group-space`（IM 群文件）是两套完全不同的
  // 数据面。曾经这里写成 `drive-root ? drive : groups`，于是云盘空间会被送进 IM 适配器，
  // 用数字空间 ID 去查 IM 群——若恰好存在同号 IM 群，就会读到别人的文件并归属到
  // `group-disk-<id>` 这个 rootId 上，属于跨面串数据。未接线的类型必须**显式失败**。
  let scanned;
  switch (root.resource.kind) {
    case 'drive-root':
      scanned = await scanDriveRoot({ root, driveList, query, exactName, budget: ownBudget, state, signal });
      break;
    case 'group-space':
      scanned = await scanGroupRoot({ root, groupsList, query, exactName, budget: ownBudget, state, signal });
      break;
    case 'group-disk':
      // 走 `groupDisk.list`（云盘群组空间数据面）；这里的 `fetchGroupList` 是**唯一**
      // 入口，缺了它必须报 transport 错误，绝不允许回退到 IM 适配器。
      if (typeof fetchGroupList !== 'function') {
        throw new CloudError('ecpan-cloud-transport-unavailable',
          'The cloud group-space scan needs the groupDisk.list transport.', { reason: 'transport-method-missing' });
      }
      scanned = await scanGroupDiskRoot({
        root, fetchGroupList, query, exactName, budget: ownBudget, state, signal,
      });
      break;
    default:
      throw new CloudError('INVALID_ARGUMENT',
        `Unsupported knowledge root kind: ${String(root.resource.kind)}`, { reason: 'unsupported-root-kind' });
  }
  if (exactName !== undefined && exactName !== null) {
    const ambiguity = duplicateNameError(scanned.matches);
    if (ambiguity) throw ambiguity;
  }
  return {
    ...scanned,
    coverage: createCoverage({
      complete: scanned.complete,
      scannedCount: scanned.scannedCount,
      // 目录级失败要能被上层看见（`coverage.failures` 是既有字段，不是新发明 schema）：
      // 断言"确有一条 UPSTREAM_REJECTED"才算把"响亮失败"钉死，只断言 `complete:false`
      // 证明力不足——预算耗尽与上游拒绝产出同一个值。
      ...(Array.isArray(scanned.failures) && scanned.failures.length > 0
        ? {
          failures: scanned.failures.slice(0, 1000).map((failure) => ({
            resource: { kind: 'scan-root', id: root.rootId },
            code: 'UPSTREAM_REJECTED',
          })),
        }
        : {}),
    }),
  };
}

/** A URL-free reference for a knowledge hit, used by `knowledge.read`. */
export function knowledgeItemReference(candidate) {
  if (String(candidate.rootId).startsWith('drive-')) {
    return {
      appFileId: candidate.appFileId,
      parentId: candidate.parentId,
      fileType: candidate.fileType ?? 2,
      diskType: candidate.diskType ?? 1,
      name: candidate.fileName,
      fileMd5: candidate.fileMd5 ?? null,
    };
  }
  // 云盘群组空间与 IM 群文件不是同一套引用：前者用 appFileId + 群空间 dirId，
  // 后者用 group-file id。混用会让 read 拿 IM 的形状去查云盘（或反之）。
  if (String(candidate.rootId).startsWith('group-disk-') || candidate.kind === 'group-disk') {
    return {
      kind: 'group-disk-file',
      appFileId: candidate.appFileId ?? candidate.fileId,
      dirId: candidate.dirId ?? null,
      groupId: candidate.groupId,
      diskType: 2,
      name: candidate.fileName,
      fileMd5: candidate.fileMd5 ?? null,
    };
  }
  return {
    id: candidate.fileId ?? candidate.appFileId,
    groupId: candidate.groupId,
    dirId: candidate.dirId ?? 0,
    name: candidate.fileName,
    fileMd5: candidate.fileMd5 ?? null,
  };
}
