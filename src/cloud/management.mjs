import { CloudError } from '../contract/index.mjs';
import { GRANT_PATCH_KEYS, NEEDS_ACCOUNT_CONFIRMATION } from './grants.mjs';
import { GROUP_DISK_LIMITS, groupDiskSpaceListBody } from './group-disk-lister.mjs';
import { validateScopeResources } from './scope-resources.mjs';

/** Fields accepted by the browser when a Grant is created. */
export const GRANT_CREATE_KEYS = Object.freeze([
  'callerId', 'scopes', 'resources', 'expiresAt', 'expiry', 'notBefore', 'enabled',
]);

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
 */
export function createEcpanCloudManagement(service) {
  if (!service?.grants || !service?.settings || typeof service.account !== 'function') {
    throw new TypeError('createEcpanCloudManagement requires the complete ecpanCloud service.');
  }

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
  });
}
