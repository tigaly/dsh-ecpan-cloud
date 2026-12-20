import { CloudError } from '../contract/index.mjs';
import { KB_FULL_SYNC_UNAVAILABLE, KbFullSyncError } from '../kb/full-sync.mjs';
import {
  GRANT_PATCH_KEYS,
  NEEDS_ACCOUNT_CONFIRMATION,
  cloudResourceEquals,
  normalizeCloudResource,
} from './grants.mjs';
import { GROUP_DISK_LIMITS, groupDiskSpaceListBody } from './group-disk-lister.mjs';
import { validateScopeResources } from './scope-resources.mjs';

/** Fields accepted by the browser when a Grant is created. */
export const GRANT_CREATE_KEYS = Object.freeze([
  'callerId', 'scopes', 'resources', 'expiresAt', 'expiry', 'notBefore', 'enabled',
]);

/** The fields the browser may send to `kbIndexFull`. */
export const KB_INDEX_FULL_KEYS = Object.freeze(['rootIds']);

function plainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function objectArgument(value, field, code = 'INVALID_ARGUMENT') {
  if (!plainObject(value)) throw new CloudError(code, `${field} must be a plain object.`);
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      throw new CloudError(code, `${field} contains an unsafe field.`);
    }
  }
  return value;
}

function providerIdOf(value) {
  const providerId = typeof value === 'string' ? value.trim() : '';
  if (!providerId || providerId.length > 128 || !/^[A-Za-z0-9_.:@-]+$/u.test(providerId)) {
    throw new CloudError('INVALID_ARGUMENT', 'providerId must be an exact connected-provider identifier.');
  }
  return providerId;
}

function grantIdOf(value) {
  const grantId = typeof value === 'string' ? value.trim() : '';
  if (!grantId || grantId.length > 512) {
    throw new CloudError('INVALID_ARGUMENT', 'grantId must be a non-empty identifier.');
  }
  return grantId;
}

function assertKeys(value, allowed, field, code) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new CloudError(code, `${field} contains unsupported field ${key}.`);
  }
}

function assertCompatible(scopes, resources) {
  const decision = validateScopeResources(scopes, resources);
  if (!decision.allowed) {
    // CloudError deliberately accepts only registered contract codes. Keep the
    // granular administration reason in details instead of throwing a TypeError
    // that the Gateway would collapse to gateway/internal.
    throw new CloudError('INVALID_GRANT', decision.message, {
      reason: decision.code,
      providerCode: decision.code,
    });
  }
}

function accountFailure(providerId, error) {
  return Object.freeze({
    providerId,
    botId: providerId,
    cloudSubject: null,
    displayName: null,
    mobile: null,
    accountEpoch: null,
    accountGeneration: null,
    ready: false,
    error: Object.freeze({
      code: String(error?.code ?? 'ecpan-cloud-unavailable'),
      reason: error?.reason ? String(error.reason) : null,
    }),
  });
}

function publicAccount(account) {
  return Object.freeze({
    providerId: account.providerId,
    botId: account.botId ?? account.providerId,
    cloudSubject: account.cloudSubject ?? null,
    displayName: account.displayName ?? null,
    mobile: account.mobile ?? null,
    accountEpoch: account.accountEpoch,
    accountGeneration: account.accountEpoch,
    connectionGeneration: account.connectionGeneration ?? null,
    ready: account.ready === true,
    error: null,
  });
}

function publicGroup(group, fallbackId = null) {
  const rawId = group?.groupId ?? group?.userId ?? group?.id ?? fallbackId;
  const groupId = typeof rawId === 'string' || Number.isSafeInteger(rawId) ? String(rawId).trim() : '';
  if (!groupId) return null;
  const name = typeof group?.name === 'string' && group.name.trim() ? group.name.trim() : null;
  const memberCount = Number.isSafeInteger(group?.memberCount) ? group.memberCount : null;
  return Object.freeze({
    userId: groupId,
    groupId,
    kind: 'group',
    name,
    memberCount,
    label: name ?? groupId,
    base: name ?? groupId,
    deptName: memberCount === null ? null : `${memberCount} 人`,
  });
}

/**
 * 面板「按名字选空间」的返回上界。
 *
 * 它是一个防御上界，不是产品目标：P0 实测这个账号有 108 个云盘群组空间，`maxPageSize`
 * 是 50，所以真正需要的只是翻页；200 让"空间数量再翻一倍"也不会把一次面板读取变成
 * 无界请求。
 */
const SPACE_PICKER_LIMIT = 200;

/**
 * 「知识库来源」这一层存在的理由，以及它必须复用哪条既有路径。
 *
 * 用户的心智是"把哪个空间接进来当知识库"，而不是"callerId + scopes + 资源 +
 * accountEpoch + 启用/确认"。Grant 是插件间的授权原语，把它原样摆在用户面前，等于
 * 要求用户手工拼一张精确到 dirId 的授权；真实使用里这几乎必然拼错，或者拼出一个
 * 比预期宽/窄的授权。所以这里把 Grant **降为后台实现**：`sourcesAdd` 一次完成
 * "白名单 + 建 Grant + 启用"，`sourcesList` 只投影 `{sourceId, spaceId, dirId,
 * enabled, grantId}`，`sourcesRemove` 只撤本插件创建的那张 Grant。
 *
 * 关键：这层**不是**一条新的授权捷径。它写的是同一个 `configStore`、同一张
 * `grantStore`，每次写前都 `await currentAccount(providerId)`（实时账号校验），
 * Grant 的启用仍走 `service.grants.update({enabled:true})` 的 provider/epoch
 * 校验，撤销仍带 `expectedRevision`。任何"跳过校验"的路径都没有新增。
 */
const KB_SOURCE_CALLER_ID = 'iface:ecpan-cloud:kb';

/**
 * 一个知识库来源真正需要的权限，仅此一项。
 *
 * 来源只用于"搜索 + 读回文档"，而 `knowledge.read` 的下载分支（
 * `service.mjs#materialize`）自己按 Grant 根复核空间，不再要求 `drive.read`。
 * 多写一个 scope 就是无谓的扩大授权面，所以这里不写。
 */
const KB_SOURCE_SCOPES = Object.freeze(['knowledge.read']);

/** `sourcesAdd` 接受的输入字段；`callerId`/`accountEpoch` 等身份字段不在其中。 */
const SOURCE_KEYS = Object.freeze(['spaceId', 'dirId']);

const SPACE_ID_PATTERN = /^[0-9]{1,32}$/u;

/**
 * `identifier()` 在 `grants.mjs` 里拒绝的那些形状。
 *
 * `sourceId` 会被原样交给 `grants.get`（它内部再走一遍同一套 identifier 规则），
 * 所以这里先按同样的形状拒绝，错误码才是 `INVALID_ARGUMENT`，而不是让一次"删来源"
 * 以一个 Grant 词表里的 `INVALID_GRANT` 收场。
 */
const UNSAFE_SOURCE_ID = /\b[a-z][a-z\d+.-]*:\/\/|\/\/|^(?:[a-z]:[\\/]|\\\\|\/)|\b(?:bearer\s+|token=|signature=)/iu;

/**
 * 空间 id 归一化：只接受 1–32 位纯数字。
 *
 * 与 `config.mjs` 的 `spaceIdentifier` 和 `grants.mjs` 的 `group-disk.groupId`
 * 是同一条规则：带 `g` 前缀的是 IM 群，属于**另一个**数字命名空间，在这里
 * "顺手去掉 g" 就会把一个 IM 群授权成一个云盘空间。
 */
function sourceSpaceIdOf(value) {
  const normalized = Number.isSafeInteger(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  if (!SPACE_ID_PATTERN.test(normalized)) {
    throw new CloudError('INVALID_ARGUMENT', 'source.spaceId must be 1 to 32 digits.');
  }
  return normalized;
}

/**
 * 来源坐标 → Grant 资源。
 *
 * 归一化交给 `normalizeCloudResource`，而不是在这里重写一遍 `dirId` 的规则：
 * Grant 的去重与匹配是逐键严格相等，两个地方各写一份规则，就会造出"面板认为
 * 是同一个来源、Grant 认为是两个资源"的分叉。`diskType: 2` 由它强制，缺省
 * `dirId` 则以**省略键**表达（空间根），与 `grants.mjs` 的既有拼写一致。
 */
function sourceResourceOf(spaceId, dirId) {
  return normalizeCloudResource({
    kind: 'group-disk',
    groupId: spaceId,
    diskType: 2,
    ...(dirId === undefined ? {} : { dirId }),
  }, { code: 'INVALID_ARGUMENT' });
}

/** 本插件创建的知识库来源 Grant：固定 callerId + 恰好一个云盘空间资源。 */
function sourceGrantsOf(grants, providerId) {
  return grants.filter((grant) => grant?.callerId === KB_SOURCE_CALLER_ID
    && grant.providerId === providerId
    && Array.isArray(grant.resources)
    && grant.resources.length === 1
    && grant.resources[0]?.kind === 'group-disk');
}

/**
 * 这张 Grant 现在能否真的授权给当前账号。
 *
 * 只看 `enabled` 是不够的：A→B→A 之后，一张 `enabled: true` 但属于旧 epoch 的
 * Grant 永远不会再通过 `evaluateServiceGrant`。面板把这种来源显示成"启用"就是
 * 在撒谎，所以 `sourcesList` 的 `enabled` 是"此刻对这个账号生效"，而不是
 * "文件里写着 enabled"。
 */
function sourceBoundTo(grant, account) {
  return grant.enabled === true
    && grant.cloudSubject === account.cloudSubject
    && grant.accountEpoch === account.accountEpoch;
}

/**
 * `sourceId` 就是 Grant id。
 *
 * 用户眼里"一个来源"由它对应的 Grant 承载，`sourcesRemove` 的撤销、审计里的
 * grantId、以及 citation 里携带的 grantId 都指向同一个字符串。再包一层不透明
 * 编码只会让"删掉的到底是哪张授权"变得需要反解。
 */
function sourceIdOf(value) {
  const sourceId = typeof value === 'string' ? value.trim() : '';
  if (!sourceId || sourceId.length > 512 || /[\s*]/u.test(sourceId) || UNSAFE_SOURCE_ID.test(sourceId)
    || /[\u0000-\u001f\u007f]/u.test(sourceId)) {
    throw new CloudError('INVALID_ARGUMENT', 'sourceId must be a non-empty, wildcard-free identifier.');
  }
  return sourceId;
}

function compareSources(left, right) {
  const bySpace = left.spaceId.localeCompare(right.spaceId, 'en', { numeric: true });
  if (bySpace !== 0) return bySpace;
  return String(left.dirId ?? '').localeCompare(String(right.dirId ?? ''), 'en');
}

function spaceListPayload(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw new CloudError('UPSTREAM_REJECTED', 'The group disk space list returned a non-object response.', {
      reason: 'invalid-response',
    });
  }
  if (response.code !== 'S_OK') {
    // 上游的错误码原样进 reason，稳定可断言；原始 message 不进 CloudError，
    // 它会一路被 Remote 传给浏览器，而面板只需要知道"哪一类失败"。
    const reason = typeof response.code === 'string' && response.code.trim() !== ''
      ? response.code.trim().slice(0, 64)
      : 'upstream-code-missing';
    throw new CloudError('UPSTREAM_REJECTED', 'The group disk endpoint rejected the space list request.', { reason });
  }
  const payload = response.var;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
    || !Array.isArray(payload.resultList)) {
    throw new CloudError('UPSTREAM_REJECTED', 'The group disk space list carries no result list.', {
      reason: 'missing-result-list',
    });
  }
  return payload;
}

/**
 * 把一条上游空间记录收敛成面板需要的两个字段。
 *
 * 非法条目返回 `null` 而不是抛错：这是**选择列表**，一条脏行不该让整个列表变成错误；
 * 与 `group-disk-lister.mjs`（遍历语料，一条坏行会改变"读到了什么"的判断）语义不同。
 * 但 `code !== 'S_OK'` 与信封缺失仍然是错误——"上游拒绝"和"没有空间"必须可区分。
 */
function publicGroupDiskSpace(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawId = Number.isSafeInteger(raw.groupId) ? String(raw.groupId) : raw.groupId;
  const spaceId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!/^[0-9]{1,32}$/u.test(spaceId)) return null;
  const name = typeof raw.groupName === 'string' ? raw.groupName.trim() : '';
  if (!name) return null;
  return Object.freeze({ spaceId, name });
}

function compareGroupDiskSpaces(left, right) {
  // 按名称排序，并给同名项一个 id 的次序：排序必须是全序，否则两次读取的列表顺序可能
  // 不同，用户按位置点选就会点到别的空间。
  const byName = left.name.localeCompare(right.name, 'zh-Hans-CN');
  if (byName !== 0) return byName;
  return left.spaceId.localeCompare(right.spaceId, 'en', { numeric: true });
}

/**
 * The administrative boundary used by Typert Remote.
 *
 * The browser never receives a store or a connection. Every write re-enters the
 * existing Host facade, and every Grant write repeats the provider/account and
 * optimistic-revision checks here. In particular, a Remote call cannot turn patch
 * fields into identity fields, silently backfill a legacy Grant, or confirm a
 * bound Grant under another provider.
 *
 * @param {object} service the cloud facade
 * @param {object} [options]
 * @param {(input: {rootIds?: string[]}) => Promise<object>} [options.fullIndex] the
 *   single-flight full crawl the install built (`createKbFullSync(...).runFullIndex`).
 *   It is injected rather than implemented here because a crawl needs this Host's
 *   Cordis context, data directory and the one `ingestGrantedRoots` entry point —
 *   none of which this boundary owns. Omitted, `kbIndexFull` refuses by name.
 */
export function createEcpanCloudManagement(service, options = {}) {
  if (!service?.grants || !service?.settings || typeof service.account !== 'function') {
    throw new TypeError('createEcpanCloudManagement requires the complete ecpanCloud service.');
  }

  /**
   * The manual full sync behind the panel's button.
   *
   * Two things are decided **here** instead of by the caller: the whitelist (a request
   * may narrow the crawl and may not carry anything else), and the refusal when this
   * Host has no runner wired — a named `KB_INDEX_UNAVAILABLE`, never a silent zero,
   * because "0 documents" from a method that did nothing is indistinguishable from a
   * finished sync of an empty space.
   *
   * The run itself is `mode:'full'`: that decision belongs to the runner
   * (`createKbFullSync`), so the button and the weekly timer cannot disagree about what
   * "full" means.
   */
  const fullIndex = typeof options?.fullIndex === 'function' ? options.fullIndex : null;
  const runFullIndex = async (value) => {
    if (fullIndex === null) {
      throw new KbFullSyncError(KB_FULL_SYNC_UNAVAILABLE, 'full-sync-not-wired');
    }
    const input = objectArgument(value ?? {}, 'options', 'INVALID_ARGUMENT');
    assertKeys(input, KB_INDEX_FULL_KEYS, 'options', 'INVALID_ARGUMENT');
    return fullIndex(input);
  };

  const requireGrant = (grantId) => {
    const grant = service.grants.get(grantIdOf(grantId));
    if (!grant) throw new CloudError('GRANT_NOT_FOUND', `Service Grant not found: ${grantId}.`);
    return grant;
  };

  const requireProvider = (grant, providerId) => {
    if (grant.providerId !== providerId) {
      throw new CloudError('GRANT_PROVIDER_MISMATCH',
        'The Service Grant belongs to a different provider binding.', { reason: 'provider-mismatch' });
    }
  };

  const currentAccount = async (providerId) => publicAccount(await service.account({ providerId }));

  const assertCurrentGrant = (grant, account) => {
    if (grant.migrationState === NEEDS_ACCOUNT_CONFIRMATION || grant.cloudSubject === null) {
      throw new CloudError('ecpan-cloud-grant-identity-immutable',
        'A legacy Service Grant needs explicit account confirmation.', { reason: 'confirmation-required' });
    }
    if (grant.cloudSubject !== account.cloudSubject) {
      throw new CloudError('GRANT_ACCOUNT_CHANGED',
        'The Service Grant belongs to a different cloud account.', { reason: 'cloud-subject-changed' });
    }
    if (grant.accountEpoch !== account.accountEpoch) {
      throw new CloudError('GRANT_ACCOUNT_CHANGED',
        'The Service Grant belongs to an earlier account epoch.', { reason: 'account-epoch-changed' });
    }
  };

  const snapshot = async (providerValue) => {
    const providerId = providerIdOf(providerValue);
    // A damaged store is an error, never an apparently empty/default snapshot.
    await service._internals.ready;
    let account;
    try {
      account = await currentAccount(providerId);
    } catch (error) {
      account = accountFailure(providerId, error);
    }
    return Object.freeze({
      providerId,
      config: service.settings.get(providerId),
      // The local administrator may review and revoke every stored Grant. This is
      // also necessary to see a legacy ecpan_<hash> Grant while confirming its
      // explicit mapping to the currently connected bot-<hex> provider.
      grants: service.grants.list(),
      account,
    });
  };

  const searchGroups = async (providerValue, keyword) => {
    const providerId = providerIdOf(providerValue);
    await service._internals.ready;
    const query = typeof keyword === 'string' ? keyword.trim() : '';
    if (!query || query.length > 200 || /[\u0000-\u001f\u007f]/u.test(query)) {
      throw new CloudError('INVALID_ARGUMENT', 'A non-empty single-line group search keyword is required.');
    }
    await currentAccount(providerId);
    const handle = await service._internals.connection.resolve({ providerId });
    if (typeof handle.channel?.searchGroups !== 'function') {
      throw new CloudError('ecpan-cloud-transport-unavailable',
        'The shared Ecpan channel cannot search groups.', { reason: 'channel-method-missing' });
    }
    const result = await handle.channel.searchGroups(query);
    if (!result || typeof result !== 'object' || !Array.isArray(result.groups) || typeof result.hasMore !== 'boolean') {
      throw new CloudError('UPSTREAM_REJECTED', 'The shared channel returned an invalid group-search response.', {
        reason: 'invalid-directory-response',
      });
    }
    const items = (Array.isArray(result?.groups) ? result.groups : [])
      .map((group) => publicGroup(group)).filter(Boolean).slice(0, 20);
    return Object.freeze({ items: Object.freeze(items), hasMore: result?.hasMore === true });
  };

  const resolveGroups = async (providerValue, ids) => {
    const providerId = providerIdOf(providerValue);
    await service._internals.ready;
    if (!Array.isArray(ids) || ids.length > 60) {
      throw new CloudError('INVALID_ARGUMENT', 'groupIds must be an array with at most 60 entries.');
    }
    const wanted = [...new Set(ids.map((id) => String(id ?? '').trim()).filter(Boolean))];
    if (wanted.length === 0) return Object.freeze([]);
    await currentAccount(providerId);
    const handle = await service._internals.connection.resolve({ providerId });
    if (typeof handle.channel?.groupInfo !== 'function') {
      throw new CloudError('ecpan-cloud-transport-unavailable',
        'The shared Ecpan channel cannot resolve groups.', { reason: 'channel-method-missing' });
    }
    const resolved = [];
    for (const id of wanted) {
      try {
        const group = publicGroup(await handle.channel.groupInfo(id), id);
        if (group) resolved.push(group);
      } catch {
        // A missing old group must not prevent the remaining labels from loading.
      }
    }
    return Object.freeze(resolved);
  };

  /**
   * 列当前账号可见的云盘群组空间，供面板**按名字**选择授权。
   *
   * 为什么必须由 Host 提供：云盘群组空间没有按名字搜索的接口。IM 群能搜，是因为
   * `groupsSearch` 走 IM 通道（`/webaace/GroupSpace/getData`），那是另一个命名空间；
   * 云盘空间只能枚举 `parentId: ''` 的空间列表。面板此前只收手敲的数字 id（如 750780），
   * 而用户通常不知道那个数字——于是"授权一个云盘空间"在真实使用中等于不可用。
   *
   * 为什么要翻页：该列表一页最多 50 条（`GROUP_DISK_LIMITS.maxPageSize`），而实测账号
   * 有 108 个空间。只读第一页会让第 51 个之后的空间永远选不到，正好复现这个功能要修的
   * 缺口。每页请求体仍然是 `groupDiskSpaceListBody` 生成的实测形状。
   *
   * 为什么只返回白名单字段：上游条目带 `createdByUsn` 等与选择无关的信息；把原始条目
   * 交给浏览器既无必要，也把"谁创建了这个空间"这种无关身份带出了 Host。
   */
  const listGroupDisks = async (providerValue) => {
    const providerId = providerIdOf(providerValue);
    await service._internals.ready;
    // 与其它方法同一道前置校验：账号没就绪时先具名失败，而不是发一个注定被拒的请求。
    await currentAccount(providerId);
    // 传输层挂在 `_internals` 上（`createEcpanCloudService` 的门面把它从消费者表面
    // 移走了），与管理层的其它内部依赖同一来源。
    const operation = service._internals.transport.fn('groupDisk.list');
    const pageSize = GROUP_DISK_LIMITS.maxPageSize;
    const spaces = new Map();
    for (let page = 1; page <= GROUP_DISK_LIMITS.maxPage; page += 1) {
      const payload = spaceListPayload(await operation({
        providerId,
        body: groupDiskSpaceListBody({ page, pageSize }),
      }));
      for (const raw of payload.resultList) {
        const space = publicGroupDiskSpace(raw);
        // 同一个空间在两页里各出现一次时保留第一条：后一条的重名不能让列表跳位。
        if (space && !spaces.has(space.spaceId)) spaces.set(space.spaceId, space);
      }
      if (spaces.size >= SPACE_PICKER_LIMIT) break;
      const pageCount = Number.isSafeInteger(payload.pageCount) ? payload.pageCount : null;
      const exhausted = payload.resultList.length === 0
        || (pageCount === null ? payload.resultList.length < pageSize : page >= pageCount);
      if (exhausted) break;
    }
    return Object.freeze([...spaces.values()]
      .sort(compareGroupDiskSpaces)
      .slice(0, SPACE_PICKER_LIMIT));
  };

  /**
   * 列本插件创建的「知识库来源」。
   *
   * 识别依据是固定 `callerId`（`iface:ecpan-cloud:kb`）而不是名字或位置：Grant 没有
   * label 字段，来源的名字由面板用 `groupDisksList` 的 `{spaceId,name}` 解开；在此
   * 臆造一个 `name` 只会造出第二份需要同步的真相。
   *
   * 为什么按坐标去重：A→B→A 之后旧 epoch 的 Grant 不能被重新确认（"必须重新审阅"），
   * 用户重新添加同一空间时会新增一张 Grant。把两张都列出来，面板上就是同一个空间出现
   * 两行；这里保留"对当前账号真正生效"的那张（其次 enabled、其次 revision 更高），
   * 让列表仍然是一个来源一行。
   *
   * 为什么跳过已停用的 Grant：`sourcesRemove` 的表达方式就是停用（Grant 行永不删除，
   * 审计与迁移都需要它们可见），所以"停用"在这个 API 里只有一个含义——用户已经把它
   * 移除了。把停用行也列出来，等于"删掉的来源还挂在列表上"，用户会以为删除失败。
   * 旧 epoch 的 Grant 仍是 `enabled: true`，因此照样列出、由 `enabled: false` 提示
   * "需要重新添加"，那是"来源还在、但此刻不生效"，与"已移除"是两回事。
   */
  const listSources = async (providerValue) => {
    const providerId = providerIdOf(providerValue);
    await service._internals.ready;
    // 读也要先实时校验账号：`enabled` 的含义是"此刻对这个账号生效"，没有账号就没有
    // 可回答的 epoch。
    const account = await currentAccount(providerId);
    const best = new Map();
    for (const grant of sourceGrantsOf(service.grants.list(), providerId)) {
      if (grant.enabled !== true) continue;
      const resource = grant.resources[0];
      const key = `${resource.groupId}:${resource.dirId ?? ''}`;
      const candidate = { grant, spaceId: resource.groupId, dirId: resource.dirId ?? null, effective: sourceBoundTo(grant, account) };
      const current = best.get(key);
      if (current === undefined
        || (candidate.effective !== current.effective ? candidate.effective
          : candidate.grant.enabled !== current.grant.enabled ? candidate.grant.enabled
            : candidate.grant.revision > current.grant.revision)) {
        best.set(key, candidate);
      }
    }
    return Object.freeze([...best.values()]
      .map((candidate) => Object.freeze({
        sourceId: sourceIdOf(candidate.grant.grantId),
        spaceId: candidate.spaceId,
        dirId: candidate.dirId,
        enabled: candidate.effective,
        grantId: candidate.grant.grantId,
      }))
      .sort(compareSources));
  };

  /**
   * 添加一个知识库来源：白名单 + Grant + 启用，一次完成。
   *
   * 顺序是刻意的：**先**把 spaceId 写进 `groupDisks.authorizedSpaceIds`，**再**判断
   * 是否已有同坐标 Grant。原因是两步的失败语义不同——只有白名单的中间态授权不了任何
   * 东西（`evaluateCloudAccess` 放行的空间仍要被 Grant 检查），而"Grant 已启用但空间
   * 不在白名单"的来源则会在面板上显示为可用、实际每次读都被 `GROUP_NOT_AUTHORIZED`
   * 拒绝。先写白名单，任何时刻的中断都停在"无害"那一侧。
   *
   * 幂等条件是"同坐标 + 已启用 + 绑定当前账号和 epoch"，不是"同坐标"：旧 epoch 的
   * Grant 即使文件里写着 enabled 也永远不会再生效，把它当成"已存在"就是给用户一个
   * 看着成功、实际读不到的来源。
   *
   * 不调用 `grantsConfirm`：那是历史 Grant 迁移到当前账号的唯一通道（要求
   * `migrationState === needs-account-confirmation`），一张刚由本方法创建、身份直接
   * 取自当前连接的 Grant 不存在需要确认的迁移状态。启用走 `grants.update`，provider
   * 与 epoch 校验因此仍然生效。
   */
  const addSource = async (providerValue, value) => {
    const providerId = providerIdOf(providerValue);
    const input = objectArgument(value, 'source', 'INVALID_ARGUMENT');
    await service._internals.ready;
    assertKeys(input, SOURCE_KEYS, 'source', 'INVALID_ARGUMENT');
    const spaceId = sourceSpaceIdOf(input.spaceId);
    // `null` 与缺省同义：都是"空间根"。资源里以**省略键**表达根，所以这里归一成
    // `undefined`，避免 `{dirId:null}` 与 `{}` 变成两个不同的资源。
    const dirId = input.dirId === undefined || input.dirId === null ? undefined : input.dirId;
    const resource = sourceResourceOf(spaceId, dirId);
    // 红线：账号不实时就绪就一个字节都不写，白名单也不例外。
    const account = await currentAccount(providerId);
    const config = service.settings.get(providerId);
    const authorizedSpaceIds = config.groupDisks.authorizedSpaceIds;
    if (!authorizedSpaceIds.includes(spaceId)) {
      // 写回完整配置（而不是只回传 groupDisks）：`settings.set` 是整份替换，漏掉
      // enabled/domains/groups 就是静默关掉用户的其它开关。
      await service.settings.set(providerId, {
        ...config,
        groupDisks: { authorizedSpaceIds: [...authorizedSpaceIds, spaceId] },
      });
    }
    const existing = sourceGrantsOf(service.grants.list(), providerId)
      .find((grant) => sourceBoundTo(grant, account) && cloudResourceEquals(grant.resources[0], resource));
    if (existing) {
      return Object.freeze({
        sourceId: sourceIdOf(existing.grantId),
        spaceId,
        dirId: dirId ?? null,
        grantId: existing.grantId,
        created: false,
      });
    }
    const draft = await service.grants.create({
      callerId: KB_SOURCE_CALLER_ID,
      scopes: [...KB_SOURCE_SCOPES],
      resources: [resource],
      enabled: false,
    }, { providerId });
    const enabled = await service.grants.update(draft.grantId, { enabled: true }, {
      providerId, expectedRevision: draft.revision,
    });
    return Object.freeze({
      sourceId: sourceIdOf(enabled.grantId),
      spaceId,
      dirId: dirId ?? null,
      grantId: enabled.grantId,
      created: true,
    });
  };

  /**
   * 移除一个知识库来源：撤掉它那张 Grant，并在该空间已无来源时把白名单条目也去掉。
   *
   * 只接受本插件创建的 Grant（固定 callerId + 属于当前 provider + 恰好一个云盘空间
   * 资源），其余一律按 `RESOURCE_NOT_FOUND` 拒绝：这条路径存在的意义就是"用户删掉
   * 自己加进来的知识库"，不能顺手变成"按 id 撤任何授权"的通用入口。
   *
   * 白名单只在 `spaceId` **再无**生效来源时移除：同一空间可以同时有"空间根"和某个
   * 子目录两个来源，删掉其中一个就把空间从白名单摘掉，会让另一个来源只剩 Grant、
   * 每次读都被 `evaluateCloudAccess` 拒绝。判定复用 `sourceBoundTo`，所以旧 epoch
   * 的死来源不算"仍在用"。
   *
   * 已经停用的来源不重复 revoke（那只会白白 +1 revision）；但白名单清理照样执行，
   * 否则"删掉一个早已停用的来源"会留下一个没人使用的空间条目。
   */
  const removeSource = async (providerValue, sourceIdValue) => {
    const providerId = providerIdOf(providerValue);
    const sourceId = sourceIdOf(sourceIdValue);
    await service._internals.ready;
    // 红线：撤销同样是写，先做实时账号校验。
    const account = await currentAccount(providerId);
    const grant = service.grants.get(sourceId);
    if (!grant) {
      throw new CloudError('RESOURCE_NOT_FOUND', 'No knowledge source exists for this id.', {
        reason: 'source-not-found',
      });
    }
    if (grant.callerId !== KB_SOURCE_CALLER_ID
      || grant.providerId !== providerId
      || !Array.isArray(grant.resources)
      || grant.resources.length !== 1
      || grant.resources[0]?.kind !== 'group-disk') {
      // 不区分"别人的 Grant"与"不存在的来源"：调用方没有资格知道另一个 caller 的
      // 授权存在与否。
      throw new CloudError('RESOURCE_NOT_FOUND', 'No knowledge source created by this plugin exists for this id.', {
        reason: 'not-a-knowledge-source',
      });
    }
    const resource = grant.resources[0];
    const spaceId = resource.groupId;
    const dirId = resource.dirId ?? null;
    if (grant.enabled === true) {
      await service.grants.revoke(grant.grantId, { providerId, expectedRevision: grant.revision });
    }
    const stillUsed = sourceGrantsOf(service.grants.list(), providerId)
      .some((other) => other.grantId !== grant.grantId
        && other.resources[0].groupId === spaceId
        && sourceBoundTo(other, account));
    const config = service.settings.get(providerId);
    let spaceUnlisted = false;
    if (!stillUsed && config.groupDisks.authorizedSpaceIds.includes(spaceId)) {
      await service.settings.set(providerId, {
        ...config,
        groupDisks: {
          authorizedSpaceIds: config.groupDisks.authorizedSpaceIds.filter((entry) => entry !== spaceId),
        },
      });
      spaceUnlisted = true;
    }
    return Object.freeze({
      removed: true,
      spaceId,
      dirId,
      spaceUnlisted,
      grantId: grant.grantId,
    });
  };

  return Object.freeze({
    status() {
      const status = service.status();
      const connected = new Map(status.connection.bots.map((bot) => [bot.providerId, bot]));
      const ids = new Set([
        ...connected.keys(),
        ...service.settings.list().map((entry) => entry.providerId),
        ...service.grants.list().map((grant) => grant.providerId),
      ]);
      return Object.freeze({
        ...status,
        providers: Object.freeze([...ids].sort().map((providerId) => Object.freeze({
          providerId,
          connected: connected.has(providerId),
          ready: connected.get(providerId)?.ready === true,
        }))),
      });
    },

    account: currentAccount,
    settingsGet: snapshot,

    async settingsSet(providerValue, config) {
      const providerId = providerIdOf(providerValue);
      objectArgument(config, 'config', 'INVALID_CONFIG');
      await service._internals.ready;
      await currentAccount(providerId);
      await service.settings.set(providerId, config);
      return snapshot(providerId);
    },

    grantsList: snapshot,

    async grantsCreate(providerValue, value) {
      const providerId = providerIdOf(providerValue);
      const draft = objectArgument(value, 'grant', 'INVALID_GRANT');
      await service._internals.ready;
      assertKeys(draft, GRANT_CREATE_KEYS, 'grant', 'INVALID_GRANT');
      if (draft.enabled === true) {
        throw new CloudError('INVALID_GRANT', 'A Grant created from the panel must start disabled.');
      }
      assertCompatible(draft.scopes, draft.resources);
      await currentAccount(providerId);
      return service.grants.create({ ...draft, enabled: false }, { providerId });
    },

    async grantsUpdate(providerValue, grantIdValue, patchValue, expectedRevision) {
      const providerId = providerIdOf(providerValue);
      const grantId = grantIdOf(grantIdValue);
      const patch = objectArgument(patchValue, 'patch', 'INVALID_GRANT');
      await service._internals.ready;
      // The store remains the final whitelist authority. Checking it here too
      // makes the Remote boundary fail before any live account lookup.
      assertKeys(patch, GRANT_PATCH_KEYS, 'patch', 'ecpan-cloud-grant-identity-immutable');
      const current = requireGrant(grantId);
      requireProvider(current, providerId);
      const keys = Object.keys(patch);
      const disableOnly = keys.length === 1 && patch.enabled === false;
      if (disableOnly) {
        return service.grants.revoke(grantId, { providerId, expectedRevision });
      }
      const account = await currentAccount(providerId);
      assertCurrentGrant(current, account);
      assertCompatible(patch.scopes ?? current.scopes, patch.resources ?? current.resources);
      if (patch.enabled === true && current.expiresAt && Date.parse(current.expiresAt) <= Date.now()) {
        throw new CloudError('GRANT_EXPIRED', 'An expired Service Grant cannot be enabled.');
      }
      return service.grants.update(grantId, patch, { providerId, expectedRevision });
    },

    async grantsRevoke(providerValue, grantIdValue, expectedRevision) {
      const providerId = providerIdOf(providerValue);
      const grantId = grantIdOf(grantIdValue);
      await service._internals.ready;
      const current = requireGrant(grantId);
      requireProvider(current, providerId);
      return service.grants.revoke(grantId, { providerId, expectedRevision });
    },

    async grantsConfirm(providerValue, grantIdValue, expectedRevision, allowProviderMapping = false) {
      const providerId = providerIdOf(providerValue);
      await service._internals.ready;
      if (typeof allowProviderMapping !== 'boolean') {
        throw new CloudError('INVALID_ARGUMENT', 'allowProviderMapping must be boolean.');
      }
      await currentAccount(providerId);
      return service.grants.confirm(grantIdOf(grantIdValue), {
        providerId, expectedRevision, allowProviderMapping,
      });
    },

    groupsSearch: searchGroups,
    groupsResolve: resolveGroups,
    groupDisksList: listGroupDisks,
    // 面向"添加一个知识库来源"的三步；Grant 细节留在这一层后面。
    sourcesList: listSources,
    sourcesAdd: addSource,
    sourcesRemove: removeSource,
    // 面板的「手工全量」按钮：一次 `mode:'full'` 抓取，或者 `{ busy: true }`。
    kbIndexFull: runFullIndex,
  });
}
