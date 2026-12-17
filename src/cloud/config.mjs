import { CLOUD_DOMAINS, CloudError } from '../contract/index.mjs';
import { AtomicJsonStore } from './store.mjs';

export const CLOUD_CONFIG_FILENAME = 'config.json';
export const CONFIG_DOCUMENT_VERSION = 2;

/**
 * Every domain is off until an administrator turns it on, and turning a domain on
 * still grants no resource (`config.mjs:11-23,151-152`).
 */
export const DEFAULT_CLOUD_CONFIG = Object.freeze({
  enabled: false,
  domains: Object.freeze({
    drive: false,
    groups: false,
    collaboration: false,
    knowledge: false,
  }),
  personal: Object.freeze({ mode: 'directOnly' }),
  // An empty list authorizes NO group. The legacy comment said that but the code
  // did the opposite (`config.mjs:20-22` vs `:186-189`): it treated an empty list
  // as "no extra restriction" and relied on the IM Turn's
  // `authorizedGroupId === groupId` to carry the access decision. This plugin does
  // not serve the IM Turn track (§5.3: fail-closed), so that backstop is gone and
  // an empty list would become a real "any group" grant. `audit/cloud.md` §9.3 C9
  // decides the semantics explicitly: **empty means deny**.
  groups: Object.freeze({ authorizedGroupIds: Object.freeze([]) }),
  // B-type spaces: cloud-disk group spaces (`diskType: 2`), a *different* id
  // namespace from IM groups even though both look numeric. They therefore get
  // their own allowlist; see `evaluateCloudAccess`. Empty means deny, and it never
  // falls back to `groups.authorizedGroupIds` — sharing one list is exactly the
  // cross-authorization DESIGN §7.1 A/B forbids.
  groupDisks: Object.freeze({ authorizedSpaceIds: Object.freeze([]) }),
});

function configError(code, message, options) {
  return new CloudError(code, message, options);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertObject(value, field) {
  if (!isPlainObject(value)) throw configError('INVALID_CONFIG', `${field} must be a plain object`);
}

function assertKeys(value, allowed, field) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw configError('INVALID_CONFIG', `${field} contains unsupported field ${key}`);
  }
}

function identifier(value, field) {
  const normalized = Number.isSafeInteger(value) ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  const unsafeLocation = /\b[a-z][a-z\d+.-]*:\/\/|\/\/|^(?:[a-z]:[\\/]|\\\\|\/)|\b(?:bearer\s+|token=|signature=)/iu;
  if (!normalized || normalized.length > 512 || normalized.includes('*')
    || unsafeLocation.test(normalized) || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw configError('INVALID_CONFIG', `${field} must be a non-empty, wildcard-free identifier`);
  }
  return normalized;
}

function boolean(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw configError('INVALID_CONFIG', `${field} must be boolean`);
  return value;
}

/**
 * Normalize a group id to the form the Ecpan provider uses.
 *
 * Chat ids are `g<id>` and the page/JSSDK calls take the bare id, so the legacy
 * service stripped the `g` prefix before comparing against a Grant
 * (`service.mjs:63-66`) — but the configuration stored whatever the administrator
 * typed, which made `g1` and `1` unequal across the two halves. Normalizing both
 * sides removes that trap in one place.
 */
function groupIdentifier(value, field) {
  const normalized = identifier(value, field);
  const bare = normalized.startsWith('g') ? normalized.slice(1) : normalized;
  return identifier(bare, field);
}

/**
 * Normalize a cloud-disk group space id.
 *
 * Deliberately *not* `groupIdentifier`: a space id has no `g` chat prefix, and
 * stripping a leading character anyway would collapse a hypothetical `g750780`
 * into the real space `750780` — a cross-namespace match of exactly the kind this
 * allowlist exists to prevent.
 */
function spaceIdentifier(value, field) {
  const normalized = identifier(value, field);
  if (!/^[0-9]{1,32}$/u.test(normalized)) {
    throw configError('INVALID_CONFIG', `${field} must be 1 to 32 digits`);
  }
  return normalized;
}

/** Return a validated configuration containing only persistable public fields. */
export function normalizeCloudConfig(value = {}) {
  assertObject(value, 'cloud config');
  assertKeys(value,
    ['providerId', 'botId', 'enabled', 'domains', 'personal', 'groups', 'groupDisks'], 'cloud config');

  const domains = { ...DEFAULT_CLOUD_CONFIG.domains };
  if (value.domains !== undefined) {
    assertObject(value.domains, 'cloud config.domains');
    assertKeys(value.domains, CLOUD_DOMAINS, 'cloud config.domains');
    for (const domain of CLOUD_DOMAINS) {
      domains[domain] = boolean(value.domains[domain], false, `cloud config.domains.${domain}`);
    }
  }

  if (value.personal !== undefined) {
    assertObject(value.personal, 'cloud config.personal');
    assertKeys(value.personal, ['mode'], 'cloud config.personal');
    if (value.personal.mode !== undefined && value.personal.mode !== 'directOnly') {
      throw configError('INVALID_CONFIG', 'cloud config.personal.mode must be directOnly');
    }
  }

  const authorizedGroupIds = [];
  if (value.groups !== undefined) {
    assertObject(value.groups, 'cloud config.groups');
    assertKeys(value.groups, ['authorizedGroupIds'], 'cloud config.groups');
    const input = value.groups.authorizedGroupIds;
    if (input !== undefined) {
      if (!Array.isArray(input)) {
        throw configError('INVALID_CONFIG', 'cloud config.groups.authorizedGroupIds must be an array');
      }
      for (const [index, groupId] of input.entries()) {
        const normalized = groupIdentifier(groupId, `cloud config.groups.authorizedGroupIds[${index}]`);
        if (!authorizedGroupIds.includes(normalized)) authorizedGroupIds.push(normalized);
      }
    }
  }

  // A configuration written before `groupDisks` existed simply has no such key;
  // that reads as the empty list (deny all), never as "unrestricted".
  const authorizedSpaceIds = [];
  if (value.groupDisks !== undefined) {
    assertObject(value.groupDisks, 'cloud config.groupDisks');
    assertKeys(value.groupDisks, ['authorizedSpaceIds'], 'cloud config.groupDisks');
    const input = value.groupDisks.authorizedSpaceIds;
    if (input !== undefined) {
      if (!Array.isArray(input)) {
        throw configError('INVALID_CONFIG', 'cloud config.groupDisks.authorizedSpaceIds must be an array');
      }
      for (const [index, spaceId] of input.entries()) {
        const normalized = spaceIdentifier(spaceId, `cloud config.groupDisks.authorizedSpaceIds[${index}]`);
        if (!authorizedSpaceIds.includes(normalized)) authorizedSpaceIds.push(normalized);
      }
    }
  }

  return Object.freeze({
    enabled: boolean(value.enabled, false, 'cloud config.enabled'),
    domains: Object.freeze(domains),
    personal: Object.freeze({ mode: 'directOnly' }),
    groups: Object.freeze({ authorizedGroupIds: Object.freeze(authorizedGroupIds) }),
    groupDisks: Object.freeze({ authorizedSpaceIds: Object.freeze(authorizedSpaceIds) }),
  });
}

function deny(code, reason) {
  return Object.freeze({ allowed: false, code, reason });
}

function requestIdentifier(value) {
  try {
    return identifier(value, 'request identifier');
  } catch {
    return null;
  }
}

/**
 * Evaluate domain and conversation boundaries.
 *
 * A Service Grant is still an *additional* intersection: enabling a domain here
 * never grants a resource. What this function decides is whether the domain may be
 * touched at all, and then — per space — whether that space is on the matching
 * allowlist. There are three spaces, deliberately kept apart:
 *
 * - `personal`: identity only (`actor === cloudSubject`);
 * - `group`: an IM group, allowlisted by `groups.authorizedGroupIds`;
 * - `group-disk`: a cloud-disk group space, allowlisted by
 *   `groupDisks.authorizedSpaceIds`.
 *
 * The last two are numeric-looking id namespaces, so one space's list never answers
 * for the other; that separation is the whole point of two config sections.
 */
export function evaluateCloudAccess(value, request = {}) {
  let config;
  try {
    config = normalizeCloudConfig(value);
  } catch {
    return deny('INVALID_CONFIG');
  }
  if (!isPlainObject(request) || !CLOUD_DOMAINS.includes(request.domain)) return deny('INVALID_REQUEST');
  if (!config.enabled) return deny('CLOUD_DISABLED');
  if (!config.domains[request.domain]) return deny('DOMAIN_DISABLED');

  const callKind = request.callKind ?? 'service';
  if (callKind !== 'service') {
    // The IM Turn track is not served by an account-layer plugin: its proof lives
    // in the IM host (`cloud-host.mjs:92`). Fail closed instead of falling back to
    // the looser `service` rules.
    return deny('CAPABILITY_UNAVAILABLE', 'im-turn-track-not-served');
  }

  const resourceKind = isPlainObject(request.resource) ? request.resource.kind : undefined;
  const space = request.space ?? (
    request.domain === 'groups' || resourceKind === 'group-space' ? 'group'
      // Without this arm a `group-disk` resource derived "personal" and was judged
      // by the personal-actor rule instead of by a space allowlist.
      : resourceKind === 'group-disk' ? 'group-disk'
        : 'personal'
  );
  if (space !== 'personal' && space !== 'group' && space !== 'group-disk') return deny('INVALID_REQUEST');

  const actor = requestIdentifier(request.actor);
  const cloudSubject = requestIdentifier(request.cloudSubject);
  if (space === 'personal') {
    if (!actor || !cloudSubject || actor !== cloudSubject) return deny('PERSONAL_ACTOR_MISMATCH');
    return Object.freeze({ allowed: true });
  }

  if (space === 'group-disk') {
    // A B-type space is decided by `groupDisks.authorizedSpaceIds` and by nothing
    // else. In particular it must not consult `groups.authorizedGroupIds`: those
    // ids are IM groups, and because both namespaces are numeric-looking, a shared
    // list would authorize a cloud-disk space just because an IM group carries the
    // same digits. There is no `g`-prefix stripping here either — a space id has
    // no such prefix, so stripping would be a namespace collapse.
    const spaceId = requestIdentifier(isPlainObject(request.resource) ? request.resource.groupId : request.groupId);
    if (!spaceId) return deny('GROUP_NOT_AUTHORIZED', 'space-id-missing');
    if (!config.groupDisks.authorizedSpaceIds.includes(spaceId)) {
      return deny('GROUP_NOT_AUTHORIZED',
        config.groupDisks.authorizedSpaceIds.length === 0 ? 'no-authorized-spaces' : 'space-not-listed');
    }
    return Object.freeze({ allowed: true });
  }

  const rawGroupId = requestIdentifier(isPlainObject(request.resource) ? request.resource.groupId : request.groupId);
  const groupId = rawGroupId && rawGroupId.startsWith('g') ? rawGroupId.slice(1) : rawGroupId;
  if (!groupId) return deny('GROUP_NOT_AUTHORIZED');
  if (!config.groups.authorizedGroupIds.includes(groupId)) {
    // C9: an empty list is "no group is authorized", and a non-empty list is an
    // allowlist — never "equality alone is enough".
    return deny('GROUP_NOT_AUTHORIZED',
      config.groups.authorizedGroupIds.length === 0 ? 'no-authorized-groups' : 'group-not-listed');
  }
  return Object.freeze({ allowed: true });
}

function normalizeDocument(value) {
  if (!isPlainObject(value)) throw configError('INVALID_CONFIG', 'cloud config document must be a plain object');
  const version = value.version;
  if (version !== 1 && version !== CONFIG_DOCUMENT_VERSION) {
    throw configError('INVALID_CONFIG', `cloud config document version must be 1 or ${CONFIG_DOCUMENT_VERSION}`);
  }
  assertKeys(value, ['version', 'providers', 'bots'], 'cloud config document');
  const list = version === 1 ? value.bots : value.providers;
  if (!Array.isArray(list)) {
    throw configError('INVALID_CONFIG', 'cloud config document must contain a providers array');
  }
  const ids = new Set();
  const providers = list.map((entry, index) => {
    assertObject(entry, `cloud config document.providers[${index}]`);
    const providerId = identifier(entry.providerId ?? entry.botId,
      `cloud config document.providers[${index}].providerId`);
    if (ids.has(providerId)) throw configError('INVALID_CONFIG', `duplicate cloud config provider ${providerId}`);
    ids.add(providerId);
    return Object.freeze({ providerId, ...normalizeCloudConfig(entry) });
  });
  return { version: CONFIG_DOCUMENT_VERSION, providers };
}

/** Durable per-provider cloud settings. A damaged file is never treated as defaults. */
export class CloudConfigStore extends AtomicJsonStore {
  constructor(options = {}) {
    if (typeof options === 'string') options = { dataDir: options };
    if (!isPlainObject(options)) throw new TypeError('CloudConfigStore options must be an object');
    super({
      dataDir: options.dataDir,
      filename: CLOUD_CONFIG_FILENAME,
      corruptCode: 'ecpan-cloud-config-store-corrupt',
      label: 'config.json',
    });
  }

  emptyDocument() {
    return { version: CONFIG_DOCUMENT_VERSION, providers: [] };
  }

  async load() {
    const parsed = await this.readDocument();
    if (parsed === undefined) {
      this.document = this.emptyDocument();
      return this;
    }
    let normalized;
    try {
      normalized = normalizeDocument(parsed);
    } catch (error) {
      throw new CloudError('ecpan-cloud-config-store-corrupt',
        'the persisted cloud configuration is damaged or unsupported', { providerCode: error?.code });
    }
    this.document = normalized;
    // The legacy file is `{version:1,bots:[{botId,...}]}` — same settings, one
    // identity axis. Rewriting it as v2 keeps a single snapshot per provider
    // (F3) without losing an administrator's domain switches.
    if (parsed.version !== CONFIG_DOCUMENT_VERSION) await this.persist(normalized);
    return this;
  }

  list() {
    return structuredClone(this.document?.providers ?? []);
  }

  get(providerId) {
    const normalized = identifier(providerId, 'providerId');
    const entry = (this.document?.providers ?? []).find((candidate) => candidate.providerId === normalized);
    return structuredClone(entry ?? { providerId: normalized, ...DEFAULT_CLOUD_CONFIG });
  }

  evaluate(providerId, request) {
    return evaluateCloudAccess(this.get(providerId), request);
  }

  async save(providerId, value) {
    if (isPlainObject(providerId) && value === undefined) {
      value = providerId;
      providerId = value.providerId ?? value.botId;
    }
    const normalizedProviderId = identifier(providerId, 'providerId');
    assertObject(value, 'cloud config');
    const declared = value.providerId ?? value.botId;
    if (declared !== undefined && identifier(declared, 'cloud config.providerId') !== normalizedProviderId) {
      throw configError('INVALID_CONFIG', 'cloud config providerId does not match save providerId');
    }
    const entry = Object.freeze({ providerId: normalizedProviderId, ...normalizeCloudConfig(value) });
    return this.mutate((document) => {
      const index = document.providers.findIndex((candidate) => candidate.providerId === normalizedProviderId);
      if (index < 0) document.providers.push(entry);
      else document.providers[index] = entry;
      return structuredClone(entry);
    });
  }

  async remove(providerId) {
    const normalized = identifier(providerId, 'providerId');
    return this.mutate((document) => {
      const index = document.providers.findIndex((candidate) => candidate.providerId === normalized);
      if (index < 0) return null;
      const [removed] = document.providers.splice(index, 1);
      return structuredClone(removed);
    });
  }
}
