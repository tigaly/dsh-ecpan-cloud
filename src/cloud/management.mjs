import { CloudError } from '../contract/index.mjs';
import { GRANT_PATCH_KEYS, NEEDS_ACCOUNT_CONFIRMATION } from './grants.mjs';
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
  });
}
