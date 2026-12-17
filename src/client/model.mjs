import { SCOPE_RESOURCE_RULES, validateScopeResources } from '../cloud/scope-resources.mjs';

export { SCOPE_RESOURCE_RULES };

export const CLOUD_DOMAIN_OPTIONS = Object.freeze([
  Object.freeze({ id: 'drive', labelKey: 'domainDrive', descriptionKey: 'domainDriveDescription' }),
  Object.freeze({ id: 'groups', labelKey: 'domainGroups', descriptionKey: 'domainGroupsDescription' }),
  Object.freeze({ id: 'collaboration', labelKey: 'domainCollaboration', descriptionKey: 'domainCollaborationDescription' }),
  Object.freeze({ id: 'knowledge', labelKey: 'domainKnowledge', descriptionKey: 'domainKnowledgeDescription' }),
]);

export const CLOUD_SCOPE_OPTIONS = Object.freeze([
  Object.freeze({ value: 'drive.read', labelKey: 'scopeDriveRead' }),
  Object.freeze({ value: 'groups.read', labelKey: 'scopeGroupsRead' }),
  Object.freeze({ value: 'collaboration.read', labelKey: 'scopeCollaborationRead' }),
  Object.freeze({ value: 'knowledge.read', labelKey: 'scopeKnowledgeRead' }),
  Object.freeze({ value: 'contacts.read', labelKey: 'scopeContactsRead' }),
  Object.freeze({ value: 'artifacts.lease', labelKey: 'scopeArtifactsLease' }),
  Object.freeze({ value: 'wps.write', labelKey: 'scopeWpsWrite' }),
  Object.freeze({ value: 'collaboration.share', labelKey: 'scopeCollaborationShare' }),
  Object.freeze({ value: 'collaboration.deliver', labelKey: 'scopeCollaborationDeliver' }),
]);

/**
 * The structured Grant resource kinds this client may show and edit.
 *
 * This list must stay identical to the Host's `CLOUD_RESOURCE_KINDS`
 * (`src/contract/constants.mjs`): a kind the Host accepts but the client omits is
 * not merely "not rendered" — `normalizeResourceForDisplay` filters it out, so a
 * Grant carrying it loses that resource row, and the editor cannot write it back.
 *
 * `group-space` is an **IM** group (chat ids `g<id>`); `group-disk` is a
 * **cloud-disk** group space (`diskType: 2`, addressed by its numeric `groupId`).
 * Two namespaces, two kinds: a Grant for one must never be readable as the other.
 */
export const RESOURCE_KINDS = Object.freeze(['drive-root', 'group-space', 'group-disk', 'conversation', 'delivery-target']);
export const NEEDS_ACCOUNT_CONFIRMATION = 'needs-account-confirmation';
const DOMAIN_IDS = Object.freeze(CLOUD_DOMAIN_OPTIONS.map((option) => option.id));
const UNSAFE_IDENTIFIER = /\b[a-z][a-z\d+.-]*:\/\/|\/\/|^(?:[a-z]:[\\/]|\\\\|\/)|\b(?:bearer\s+|token=|signature=)/iu;

export function normalizeCloudIdentifier(value) {
  const normalized = Number.isSafeInteger(value) ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > 512 || normalized.includes('*')
    || UNSAFE_IDENTIFIER.test(normalized) || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    const error = new Error('identifier');
    error.code = 'INVALID_IDENTIFIER';
    throw error;
  }
  return normalized;
}

export function normalizeEcpanGroupId(value) {
  const normalized = normalizeCloudIdentifier(value);
  return normalizeCloudIdentifier(normalized.startsWith('g') ? normalized.slice(1) : normalized);
}

/**
 * 云盘「群组空间」id，**不剥 `g` 前缀**。
 *
 * 这是与 IM 群 id 完全不同的命名空间：`cloud/config.mjs` 的 group-disk 分支只读
 * `groupDisks.authorizedSpaceIds`，并明确不读 `groups.authorizedGroupIds`，理由写在
 * 那里——两个命名空间的 id 都是数字，共用一个列表或做任何前缀归一，就等于让一个 IM 群
 * 的数字碰巧授权了一个云盘空间。所以这里只接受纯数字，`g123` 视为非法而不是归一成 123。
 */
export function normalizeEcpanSpaceId(value) {
  const normalized = Number.isSafeInteger(value) ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  if (!/^[0-9]{1,32}$/u.test(normalized)) {
    const error = new Error('group space id');
    error.code = 'INVALID_IDENTIFIER';
    throw error;
  }
  return normalized;
}

export function normalizeCloudConfig(value = {}, providerId = '') {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const domains = Object.fromEntries(DOMAIN_IDS.map((id) => [id, source.domains?.[id] === true]));
  const authorizedGroupIds = [];
  const input = Array.isArray(source.groups?.authorizedGroupIds) ? source.groups.authorizedGroupIds : [];
  for (const candidate of input) {
    try {
      const id = normalizeEcpanGroupId(candidate);
      if (!authorizedGroupIds.includes(id)) authorizedGroupIds.push(id);
    } catch {
      // A damaged/legacy row is shown as invalid by the Host on its next write;
      // it is not allowed to disable the whole management panel.
    }
  }
  // 云盘群组空间的白名单单独一条：面板以前只有 IM 群的编辑控件，于是能在面板里建
  // group-disk Grant、却没有任何地方授权那个空间，`evaluateCloudAccess` 永远答
  // GROUP_NOT_AUTHORIZED —— Grant 建得再对也读不到一个字。更糟的是这个字段被面板保存
  // 时整条丢掉（客户端 normalizer 不认识它），手改 config.json 也会被下一次保存抹平。
  const authorizedSpaceIds = [];
  const spaceInput = Array.isArray(source.groupDisks?.authorizedSpaceIds) ? source.groupDisks.authorizedSpaceIds : [];
  for (const candidate of spaceInput) {
    try {
      const id = normalizeEcpanSpaceId(candidate);
      if (!authorizedSpaceIds.includes(id)) authorizedSpaceIds.push(id);
    } catch {
      // 与上面同一条原则：坏行不拖垮整个面板，Host 侧写入时会重新校验。
    }
  }
  return {
    ...(providerId || source.providerId ? { providerId: providerId || source.providerId } : {}),
    enabled: source.enabled === true,
    domains,
    personal: { mode: 'directOnly' },
    groups: { authorizedGroupIds },
    groupDisks: { authorizedSpaceIds },
  };
}

function normalizeResourceForDisplay(resource) {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)
    || !RESOURCE_KINDS.includes(resource.kind)) return null;
  return { ...resource, kind: resource.kind };
}

export function normalizeGrant(grant) {
  const source = grant && typeof grant === 'object' && !Array.isArray(grant) ? grant : {};
  const accountEpoch = Number.isSafeInteger(source.accountEpoch) ? source.accountEpoch
    : Number.isSafeInteger(source.accountGeneration) ? source.accountGeneration : null;
  return {
    ...source,
    grantId: typeof source.grantId === 'string' ? source.grantId : '',
    callerId: typeof source.callerId === 'string' ? source.callerId : '',
    providerId: String(source.providerId ?? source.botId ?? ''),
    botId: String(source.botId ?? source.providerId ?? ''),
    cloudSubject: typeof source.cloudSubject === 'string' ? source.cloudSubject : null,
    accountEpoch,
    accountGeneration: accountEpoch,
    scopes: Array.isArray(source.scopes)
      ? source.scopes.filter((scope) => typeof scope === 'string' && scope && !scope.includes('*')) : [],
    resources: Array.isArray(source.resources)
      ? source.resources.map(normalizeResourceForDisplay).filter(Boolean) : [],
    revision: Number.isSafeInteger(source.revision) && source.revision >= 0 ? source.revision : 0,
    expiresAt: typeof source.expiresAt === 'string' ? source.expiresAt : null,
    notBefore: typeof source.notBefore === 'string' ? source.notBefore : null,
    enabled: source.enabled === true,
    migrationState: source.migrationState === NEEDS_ACCOUNT_CONFIRMATION ? NEEDS_ACCOUNT_CONFIRMATION : null,
  };
}

export function emptyCloudSnapshot(providerId = '') {
  return {
    providerId,
    config: normalizeCloudConfig(null, providerId),
    grants: [],
    account: {
      providerId,
      botId: providerId,
      displayName: null,
      mobile: null,
      cloudSubject: null,
      accountEpoch: null,
      accountGeneration: null,
      ready: false,
      error: null,
    },
  };
}

export function normalizeCloudSnapshot(value, providerId = '') {
  const source = value?.snapshot ?? value ?? {};
  const selected = String(source.providerId ?? providerId ?? '');
  const fallback = emptyCloudSnapshot(selected);
  const account = source.account && typeof source.account === 'object' ? source.account : {};
  const accountEpoch = Number.isSafeInteger(account.accountEpoch) ? account.accountEpoch
    : Number.isSafeInteger(account.accountGeneration) ? account.accountGeneration : null;
  return {
    providerId: selected,
    config: normalizeCloudConfig(source.config, selected),
    grants: Array.isArray(source.grants) ? source.grants.map(normalizeGrant) : [],
    account: {
      ...fallback.account,
      providerId: String(account.providerId ?? account.botId ?? selected),
      botId: String(account.botId ?? account.providerId ?? selected),
      displayName: typeof account.displayName === 'string' && account.displayName.trim()
        ? account.displayName.trim() : null,
      mobile: typeof account.mobile === 'string' && account.mobile.trim() ? account.mobile.trim() : null,
      cloudSubject: typeof account.cloudSubject === 'string' && account.cloudSubject.trim()
        ? account.cloudSubject.trim() : null,
      accountEpoch,
      accountGeneration: accountEpoch,
      ready: account.ready === true,
      error: account.error && typeof account.error === 'object' ? account.error : null,
    },
  };
}

export function normalizeCloudResource(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('resource'), { code: 'RESOURCE_INVALID' });
  }
  switch (value.kind) {
    case 'drive-root':
      return {
        kind: 'drive-root',
        parentId: normalizeCloudIdentifier(value.parentId),
        recursive: value.recursive === true,
      };
    case 'group-space':
      return {
        kind: 'group-space',
        groupId: normalizeEcpanGroupId(value.groupId),
        dirId: normalizeCloudIdentifier(value.dirId),
      };
    case 'group-disk': {
      // A cloud-disk group space. Its id is 1–32 **digits** and is a different
      // namespace from an IM chat id (`g<id>`) and from the personal-space
      // sentinels (`-2`, `0`), so nothing is stripped or coerced here: the Host
      // refuses the same shapes (`grants.mjs`), and a client that accepted them
      // would build a draft the Host answers with RESOURCE_NOT_GRANTED.
      const groupId = normalizeCloudIdentifier(value.groupId);
      if (!/^[0-9]{1,32}$/u.test(groupId)) {
        throw Object.assign(new Error('group-disk groupId'), { code: 'RESOURCE_INVALID' });
      }
      // Never defaulted: `diskType: 1` is the personal drive, a different data
      // plane, so "缺省当 2" (or "1 也兼容") would silently widen the Grant.
      if (value.diskType !== 2) {
        throw Object.assign(new Error('group-disk diskType'), { code: 'RESOURCE_INVALID' });
      }
      // Key order mirrors the Host's output (`kind, groupId, diskType, dirId`) so a
      // resource written by this client and one normalized by the Host are the same
      // JSON — `RESOURCE_DUPLICATE` dedupe is `JSON.stringify` of these objects.
      const resource = { kind: 'group-disk', groupId, diskType: 2 };
      // An absent `dirId` means the space root, and it is expressed by **omitting**
      // the key: matching is key-by-key and dedupe is by serialization, so a
      // `dirId: ''`/`null` spelling would be a second name for one concept and a
      // Grant written one way would not match a request written the other.
      // A present `dirId` is passed through verbatim — no case folding: the id is
      // the provider's 32-hex `appFileId`, and an id that differs only in case must
      // fail loudly at the authorized boundary instead of being silently rewritten.
      if (value.dirId !== undefined) resource.dirId = normalizeCloudIdentifier(value.dirId);
      return resource;
    }
    case 'conversation':
      return { kind: 'conversation', conversationId: normalizeCloudIdentifier(value.conversationId) };
    case 'delivery-target':
      return { kind: 'delivery-target', targetId: normalizeCloudIdentifier(value.targetId) };
    default:
      throw Object.assign(new Error('resource kind'), { code: 'RESOURCE_KIND_UNKNOWN' });
  }
}

function normalizeScope(value) {
  const scope = typeof value === 'string' ? value.trim() : '';
  if (!scope || scope.length > 128 || scope.includes('*') || /\s/u.test(scope)
    || /\b[a-z][a-z\d+.-]*:\/\/|\b(?:bearer\s+|token=|signature=)/iu.test(scope)
    || /[\u0000-\u001f\u007f]/u.test(scope)) {
    throw Object.assign(new Error('scope'), { code: 'SCOPE_INVALID' });
  }
  return scope;
}

export function validateCloudGrantInput(value, { now = Date.now() } = {}) {
  let callerId;
  let scopes;
  let resources;
  try {
    callerId = normalizeCloudIdentifier(value?.callerId);
    scopes = Array.isArray(value?.scopes) ? value.scopes.map(normalizeScope) : [];
    resources = Array.isArray(value?.resources) ? value.resources.map(normalizeCloudResource) : [];
  } catch (error) {
    throw Object.assign(new Error(error.code ?? 'INVALID_GRANT'), { code: error.code ?? 'INVALID_GRANT' });
  }
  if (scopes.length === 0) throw Object.assign(new Error('scope required'), { code: 'SCOPE_REQUIRED' });
  if (new Set(scopes).size !== scopes.length) throw Object.assign(new Error('scope duplicate'), { code: 'SCOPE_DUPLICATE' });
  if (resources.length === 0) throw Object.assign(new Error('resource required'), { code: 'RESOURCE_REQUIRED' });
  const keys = resources.map((resource) => JSON.stringify(resource));
  if (new Set(keys).size !== keys.length) throw Object.assign(new Error('resource duplicate'), { code: 'RESOURCE_DUPLICATE' });
  const compatibility = validateScopeResources(scopes, resources);
  if (!compatibility.allowed) throw Object.assign(new Error(compatibility.code), { code: compatibility.code, details: compatibility });

  let expiresAt = null;
  if (value?.expiresAt !== null && value?.expiresAt !== undefined && value?.expiresAt !== '') {
    const milliseconds = Date.parse(value.expiresAt);
    if (!Number.isFinite(milliseconds)) throw Object.assign(new Error('expiry'), { code: 'EXPIRY_INVALID' });
    if (milliseconds <= now) throw Object.assign(new Error('expiry past'), { code: 'EXPIRY_PAST' });
    expiresAt = new Date(milliseconds).toISOString();
  }
  if (scopes.includes('wps.write')
    && !resources.some((resource) => resource.kind === 'drive-root' && resource.recursive === false)) {
    throw Object.assign(new Error('wps exact document'), { code: 'WPS_DOCUMENT_REQUIRED' });
  }
  return { callerId, scopes, resources, expiresAt, enabled: value?.enabled === true };
}

export function toDateTimeLocal(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function fromDateTimeLocal(value) {
  if (!value) throw Object.assign(new Error('expiry required'), { code: 'EXPIRY_REQUIRED' });
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw Object.assign(new Error('expiry invalid'), { code: 'EXPIRY_INVALID' });
  return new Date(milliseconds).toISOString();
}

export function cloudGrantTiming(grant, now = Date.now()) {
  if (grant?.expiresAt) {
    const expires = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expires)) return 'invalid';
    if (expires <= now) return 'expired';
  }
  if (grant?.notBefore) {
    const starts = Date.parse(grant.notBefore);
    if (!Number.isFinite(starts)) return 'invalid';
    if (starts > now) return 'pending';
  }
  return 'current';
}

export function createCloudGrantDraft(grant = null) {
  const resources = [];
  const legacyResources = [];
  for (const resource of grant?.resources ?? []) {
    if (resource?.kind === 'drive-root') {
      resources.push({ kind: 'drive-root', parentId: String(resource.parentId ?? ''), recursive: resource.recursive === true });
    } else if (resource?.kind === 'group-space') {
      resources.push({ kind: 'group-space', groupId: String(resource.groupId ?? ''), dirId: String(resource.dirId ?? '') });
    } else if (resource?.kind === 'group-disk') {
      // The editor seed must be the *same spelling* `normalizeCloudResource` accepts,
      // otherwise opening a saved Grant and pressing save rewrites it: `dirId` is
      // carried only when the Grant actually names a directory (absent = space root),
      // and `diskType` is written back as the literal 2 it can only be.
      const restored = { kind: 'group-disk', groupId: String(resource.groupId ?? ''), diskType: 2 };
      if (typeof resource.dirId === 'string' && resource.dirId !== '') restored.dirId = resource.dirId;
      resources.push(restored);
    } else if (resource?.kind === 'conversation') {
      resources.push({ kind: 'conversation', conversationId: String(resource.conversationId ?? '') });
    } else if (resource?.kind === 'delivery-target') {
      resources.push({ kind: 'delivery-target', targetId: String(resource.targetId ?? '') });
    } else if (resource && typeof resource === 'object') {
      legacyResources.push({ ...resource });
    }
  }
  const scopes = (grant?.scopes ?? []).filter((scope) => SCOPE_RESOURCE_RULES[scope]);
  const legacyScopes = (grant?.scopes ?? []).filter((scope) => !SCOPE_RESOURCE_RULES[scope]);
  return {
    callerId: grant?.callerId ?? '',
    scopes,
    legacyScopes,
    resources: grant ? resources : [{ kind: 'drive-root', parentId: '', recursive: false }],
    legacyResources,
    expiryMode: grant?.expiresAt ? 'date' : 'permanent',
    expiryInput: toDateTimeLocal(grant?.expiresAt),
    enabled: grant?.enabled === true,
  };
}

export function errorCode(error) {
  return String(error?.code ?? error?.details?.code ?? error?.cause?.code ?? '').toUpperCase();
}

/** Official ClientRemote unary calls resolve to RemoteResult, not bare values. */
export async function unwrapRemote(call) {
  const result = await call;
  if (result?.ok === true) return result.value;
  if (result?.ok === false) throw result.error;
  throw Object.assign(new Error('ecpan-cloud: Remote returned an invalid result envelope'), {
    code: 'ECPAN_CLOUD_INVALID_REMOTE_RESULT',
  });
}

export function isCloudRevisionConflict(error) {
  const code = errorCode(error);
  return code === 'GRANT_REVISION_MISMATCH' || code === 'REVISION_CHANGED'
    || code === 'REVISION_CONFLICT' || code === 'GRANT_REVISION_CONFLICT'
    || (code.includes('REVISION') && (code.includes('MISMATCH') || code.includes('CONFLICT')));
}

export function cloudErrorKey(error) {
  if (isCloudRevisionConflict(error)) return 'errorConflict';
  const code = errorCode(error);
  const reason = String(error?.reason ?? error?.details?.reason ?? '');
  if (code === 'INVALID_GRANT' && reason === 'SCOPE_RESOURCE_MISMATCH') return 'errorScopeResourceMismatch';
  if (code === 'INVALID_GRANT' && reason === 'RESOURCE_SCOPE_MISMATCH') return 'errorResourceScopeMismatch';
  if (code === 'INVALID_GRANT' && reason === 'SCOPE_UNKNOWN') return 'errorScopeUnknown';
  if (code === 'ECPAN_CLOUD_ACCOUNT_NOT_READY' || (code === 'ECPAN-CLOUD-UNAVAILABLE' && reason === 'not-ready')) return 'errorNotReady';
  if (code === 'ECPAN-CLOUD-UNAVAILABLE') return 'errorUnavailable';
  if (code === 'GRANT_ACCOUNT_CHANGED') return 'errorAccountChanged';
  if (code === 'GRANT_BOT_MISMATCH' || code === 'GRANT_PROVIDER_MISMATCH') return 'errorProviderMismatch';
  if (code === 'GRANT_PROVIDER_IMMUTABLE' && reason === 'provider-mapping-required') return 'errorProviderMappingRequired';
  if (code === 'GRANT_PROVIDER_IMMUTABLE') return 'errorProviderImmutable';
  if (code === 'ECPAN-CLOUD-GRANT-IDENTITY-IMMUTABLE') return 'errorIdentityImmutable';
  if (code === 'GRANT_NOT_FOUND') return 'errorGrantNotFound';
  if (code === 'GRANT_EXPIRED') return 'errorGrantExpired';
  if (code === 'GRANT_EXISTS') return 'errorGrantExists';
  if (code === 'INVALID_CONFIG') return 'errorInvalidConfig';
  if (code === 'INVALID_GRANT' || code === 'INVALID_ARGUMENT' || code === 'INVALID_IDENTIFIER') return 'errorInvalidGrant';
  if (code === 'SCOPE_RESOURCE_MISMATCH') return 'errorScopeResourceMismatch';
  if (code === 'RESOURCE_SCOPE_MISMATCH') return 'errorResourceScopeMismatch';
  if (code === 'SCOPE_UNKNOWN') return 'errorScopeUnknown';
  if (code === 'SCOPE_REQUIRED') return 'errorScopeRequired';
  if (code === 'RESOURCE_REQUIRED') return 'errorResourceRequired';
  if (code === 'SCOPE_DUPLICATE') return 'errorScopeDuplicate';
  if (code === 'RESOURCE_DUPLICATE') return 'errorResourceDuplicate';
  if (code === 'EXPIRY_REQUIRED' || code === 'EXPIRY_INVALID') return 'errorExpiryInvalid';
  if (code === 'EXPIRY_PAST') return 'errorExpiryPast';
  if (code === 'WPS_DOCUMENT_REQUIRED') return 'errorWpsDocument';
  if (code === 'RESOURCE_KIND_UNKNOWN' || code === 'RESOURCE_INVALID') return 'errorResourceKind';
  return 'errorGeneric';
}

export function scopeLabel(scope, t) {
  const option = CLOUD_SCOPE_OPTIONS.find((candidate) => candidate.value === scope);
  return option ? t(option.labelKey) : t('scopeOther');
}

export function resourceKindLabel(kind, t) {
  const keys = {
    'drive-root': 'resourceDrive',
    'group-space': 'resourceGroup',
    conversation: 'resourceConversation',
    'delivery-target': 'resourceDelivery',
  };
  return keys[kind] ? t(keys[kind]) : t('resourceUnknown');
}
