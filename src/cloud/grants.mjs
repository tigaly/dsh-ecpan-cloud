import { randomUUID } from 'node:crypto';

import {
  CLOUD_RESOURCE_KINDS,
  CloudError,
  SCOPES,
} from '../contract/index.mjs';
import { AtomicJsonStore } from './store.mjs';

export const CLOUD_GRANTS_FILENAME = 'grants.json';
export const GRANT_DOCUMENT_VERSION = 2;

/**
 * The complete patch surface of `updateGrant`.
 *
 * Exactly the legacy set (`grants.mjs:383`) — and deliberately nothing else.
 * `cloudSubject` and `accountEpoch` are identity, not configuration: a new login
 * must produce a newly reviewed Grant, never an automatic move
 * (`grants.mjs:397-398` verbatim intent; `MIGRATION.md` §6 ③).
 */
export const GRANT_PATCH_KEYS = Object.freeze([
  'scopes', 'resources', 'expiresAt', 'expiry', 'notBefore', 'enabled',
]);

/** Fields that identify *whose* Grant this is. Never patchable. */
export const GRANT_IDENTITY_KEYS = Object.freeze([
  'grantId', 'callerId', 'providerId', 'botId', 'cloudSubject',
  'accountEpoch', 'accountGeneration', 'revision',
]);

/** A Grant whose account owner is unknown because it predates `cloudSubject`. */
export const NEEDS_ACCOUNT_CONFIRMATION = 'needs-account-confirmation';

const GRANT_KEYS = Object.freeze([
  'grantId', 'callerId', 'providerId', 'botId', 'cloudSubject', 'accountEpoch',
  'accountGeneration', 'scopes', 'resources', 'revision', 'expiresAt', 'expiry',
  'notBefore', 'enabled', 'migrationState',
]);

function grantError(code, message, options) {
  return new CloudError(code, message, options);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertObject(value, field, code = 'INVALID_GRANT') {
  if (!isPlainObject(value)) throw grantError(code, `${field} must be a plain object`);
}

function assertKeys(value, allowed, field, code = 'INVALID_GRANT') {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw grantError(code, `${field} contains unsupported field ${key}`);
  }
}

const UNSAFE_LOCATION = /\b[a-z][a-z\d+.-]*:\/\/|\/\/|^(?:[a-z]:[\\/]|\\\\|\/)|\b(?:bearer\s+|token=|signature=)/iu;

function identifier(value, field, code = 'INVALID_GRANT') {
  const normalized = Number.isSafeInteger(value) ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > 512 || normalized.includes('*')
    || UNSAFE_LOCATION.test(normalized) || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw grantError(code, `${field} must be a non-empty, wildcard-free identifier`);
  }
  return normalized;
}

function scope(value, field, code = 'INVALID_GRANT') {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value
    || value.length > 128 || value.includes('*') || /\s/u.test(value)
    || /\b[a-z][a-z\d+.-]*:\/\/|\b(?:bearer\s+|token=|signature=)/iu.test(value)
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw grantError(code, `${field} must be an exact, wildcard-free scope`);
  }
  return value;
}

/** An account epoch is a positive safe integer, and `"7" !== 7` on purpose. */
function epoch(value, field = 'accountEpoch', code = 'INVALID_GRANT') {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw grantError(code, `${field} must be a positive safe integer`);
  }
  return value;
}

function revision(value, field = 'revision', code = 'INVALID_GRANT') {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw grantError(code, `${field} must be a non-negative safe integer`);
  }
  return value;
}

function timestamp(value, field) {
  if (value === undefined || value === null) return null;
  const milliseconds = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw grantError('INVALID_GRANT', `${field} must be a valid date-time`);
  return new Date(milliseconds).toISOString();
}

/** Validate one structured resource. URLs, wildcards and unknown key sets fail. */
export function normalizeCloudResource(value, { code = 'INVALID_GRANT' } = {}) {
  assertObject(value, 'resource', code);
  const common = ['kind'];
  let output;
  switch (value.kind) {
    case 'drive-root': {
      assertKeys(value, [...common, 'parentId', 'recursive'], 'drive-root resource', code);
      if (value.recursive !== undefined && typeof value.recursive !== 'boolean') {
        throw grantError(code, 'drive-root resource.recursive must be boolean');
      }
      output = {
        kind: 'drive-root',
        parentId: identifier(value.parentId, 'drive-root resource.parentId', code),
        recursive: value.recursive ?? false,
      };
      break;
    }
    case 'group-space':
      assertKeys(value, [...common, 'groupId', 'dirId'], 'group-space resource', code);
      output = {
        kind: 'group-space',
        // Chat ids are `g<id>` and the provider calls take the bare id, so the
        // prefix is stripped here once, for Grants and requests alike. Without
        // this, `g1` in a Grant and `1` in a request were different resources.
        groupId: stripGroupPrefix(identifier(value.groupId, 'group-space resource.groupId', code)),
        dirId: identifier(value.dirId, 'group-space resource.dirId', code),
      };
      break;
    case 'group-disk': {
      assertKeys(value, [...common, 'groupId', 'dirId', 'diskType'], 'group-disk resource', code);
      const groupId = identifier(value.groupId, 'group-disk resource.groupId', code);
      // A cloud-disk group space is addressed by its numeric `groupId`. This is a
      // *different* namespace from IM chat ids (`g<id>`) and from the personal-space
      // sentinels (`-2`, `0`), so nothing is stripped or coerced here: `-2` and `0`
      // are not group roots (P0: both return `errors.findParentFolderNotExisted`),
      // and a Grant that spelled one would be a Grant for a space that cannot exist.
      if (!/^[0-9]{1,32}$/u.test(groupId)) {
        throw grantError(code, 'group-disk resource.groupId must be 1 to 32 digits');
      }
      // Exactly 2, never defaulted: `diskType: 1` is the personal drive and is a
      // different data plane, so "缺省当 2" or "1 也兼容" would silently widen a Grant.
      if (value.diskType !== 2) {
        throw grantError(code, 'group-disk resource.diskType must be 2');
      }
      output = { kind: 'group-disk', groupId, diskType: 2 };
      // An absent `dirId` means "the space root", and it is expressed by *omitting*
      // the key rather than writing `null`: Grant dedupe is `JSON.stringify(resource)`
      // and matching is key-by-key, so `{dirId:null}` and `{}` would otherwise be two
      // resources for one concept — a Grant written one way would not match a request
      // written the other, and the caller would get RESOURCE_NOT_GRANTED for its own
      // space. `directory` is a string because `appFileId` is always a string; a
      // number here would mean a caller passed some other id shape by mistake.
      if (value.dirId !== undefined) {
        if (typeof value.dirId !== 'string') {
          throw grantError(code, 'group-disk resource.dirId must be a string');
        }
        // `dirId` 保持**原样**（不折叠大小写）。理由不是"嫌麻烦"，而是契约：
        // 1) 资源匹配是逐键严格相等，若这里折叠、而 lister/portal 不折叠，就会出现
        //    "Grant 被悄悄改写成另一个 id" 的隐性行为，比失败更难查；
        // 2) 大小写写错的 Grant **必须响亮地失败**，而不是被静默修好——已有用例
        //    `knowledge-group-disk-scan.test.mjs:396` 钉死这一点：未定位到的目录
        //    要报 `coverage.complete === false`，绝不允许"0 命中 + 走完了"的假成功；
        // 3) provider 的 appFileId 是 32 位十六进制，大小写差异源自信封透传，
        //    正确做法是让调用方拿到的 id 原样回传，而不是在授权层猜测。
        output.dirId = identifier(value.dirId, 'group-disk resource.dirId', code);
      }
      break;
    }
    case 'conversation':
      assertKeys(value, [...common, 'conversationId'], 'conversation resource', code);
      output = {
        kind: 'conversation',
        conversationId: identifier(value.conversationId, 'conversation resource.conversationId', code),
      };
      break;
    case 'delivery-target':
      assertKeys(value, [...common, 'targetId'], 'delivery-target resource', code);
      output = {
        kind: 'delivery-target',
        targetId: identifier(value.targetId, 'delivery-target resource.targetId', code),
      };
      break;
    default:
      throw grantError(code, `resource.kind must be one of ${CLOUD_RESOURCE_KINDS.join(', ')}`);
  }
  return Object.freeze(output);
}

/**
 * Exact structured comparison: no prefix, descendant, URL or wildcard matching.
 *
 * Both normalizations and *both* key sets are compared. Comparing only the keys of
 * `left` (the original implementation) was asymmetric, which was invisible while
 * every kind had a fixed key set — but `group-disk` has an optional `dirId`, so a
 * root Grant `{kind,groupId,diskType}` compared against a directory request
 * `{kind,groupId,diskType,dirId}` matched on the three shared keys and returned
 * true. That would have let a Grant on "space root" authorise every directory in
 * the space, i.e. a silent widening from an exact grant to a subtree grant.
 */
export function cloudResourceEquals(left, right) {
  try {
    const a = normalizeCloudResource(left);
    const b = normalizeCloudResource(right);
    if (a.kind !== b.kind) return false;
    const leftKeys = Object.keys(a).sort();
    const rightKeys = Object.keys(b).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key, index) => key === rightKeys[index] && a[key] === b[key]);
  } catch {
    return false;
  }
}

/** `g123` and `123` name the same Ecpan group. */
function stripGroupPrefix(normalized) {
  const bare = normalized.startsWith('g') ? normalized.slice(1) : normalized;
  return bare || normalized;
}

/**
 * Normalize a Service Grant into its complete persisted shape.
 *
 * Two inputs are accepted on purpose:
 *
 * - a v2 Grant with `cloudSubject` + `accountEpoch` — the only shape that can be
 *   enabled;
 * - a legacy `dsh-im` Grant (`botId`, `accountGeneration`, no `cloudSubject`),
 *   which normalizes to `cloudSubject: null` + `enabled: false` +
 *   `migrationState: 'needs-account-confirmation'` and is **never** backfilled
 *   with the currently signed-in account (`MIGRATION.md` §6 ④; audit §8.1.1
 *   migration option A is "明确排除" because it silently transfers A's grant to B).
 */
export function normalizeServiceGrant(value) {
  assertObject(value, 'grant');
  assertKeys(value, GRANT_KEYS, 'grant');
  if (value.expiresAt !== undefined && value.expiry !== undefined) {
    throw grantError('INVALID_GRANT', 'grant must use expiresAt, not both expiresAt and expiry');
  }
  if (!Array.isArray(value.scopes) || value.scopes.length === 0) {
    throw grantError('INVALID_GRANT', 'grant.scopes must be a non-empty array');
  }
  if (!Array.isArray(value.resources) || value.resources.length === 0) {
    throw grantError('INVALID_GRANT', 'grant.resources must be a non-empty array');
  }
  const scopes = value.scopes.map((entry, index) => scope(entry, `grant.scopes[${index}]`));
  if (new Set(scopes).size !== scopes.length) {
    throw grantError('INVALID_GRANT', 'grant.scopes must not contain duplicates');
  }
  const resources = value.resources.map((entry, index) => {
    try {
      return normalizeCloudResource(entry);
    } catch (error) {
      throw grantError('INVALID_GRANT', `grant.resources[${index}] is invalid`, { providerCode: error?.code });
    }
  });
  const resourceKeys = resources.map((entry) => JSON.stringify(entry));
  if (new Set(resourceKeys).size !== resourceKeys.length) {
    throw grantError('INVALID_GRANT', 'grant.resources must not contain duplicates');
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw grantError('INVALID_GRANT', 'grant.enabled must be boolean');
  }
  const expiresAt = timestamp(value.expiresAt ?? value.expiry, 'grant.expiresAt');
  const notBefore = timestamp(value.notBefore, 'grant.notBefore');
  if (expiresAt !== null && notBefore !== null && Date.parse(expiresAt) <= Date.parse(notBefore)) {
    throw grantError('INVALID_GRANT', 'grant.expiresAt must be later than grant.notBefore');
  }

  const providerId = identifier(value.providerId ?? value.botId, 'grant.providerId');
  const legacy = value.cloudSubject === undefined || value.cloudSubject === null;
  const cloudSubject = legacy ? null : identifier(value.cloudSubject, 'grant.cloudSubject');
  let migrationState = null;
  if (legacy) {
    migrationState = NEEDS_ACCOUNT_CONFIRMATION;
  } else if (value.migrationState !== undefined && value.migrationState !== null) {
    if (value.migrationState !== NEEDS_ACCOUNT_CONFIRMATION) {
      throw grantError('INVALID_GRANT', `grant.migrationState must be ${NEEDS_ACCOUNT_CONFIRMATION}`);
    }
    migrationState = NEEDS_ACCOUNT_CONFIRMATION;
  }

  return Object.freeze({
    grantId: identifier(value.grantId, 'grant.grantId'),
    callerId: identifier(value.callerId, 'grant.callerId'),
    providerId,
    // Deprecated alias kept equal to `providerId` so the legacy consumer and the
    // legacy `grants.json` reader agree on one identity (§7.4 "老数据零迁移").
    botId: providerId,
    cloudSubject,
    accountEpoch: epoch(value.accountEpoch ?? value.accountGeneration, 'grant.accountEpoch'),
    scopes: Object.freeze(scopes),
    resources: Object.freeze(resources),
    revision: revision(value.revision ?? 1, 'grant.revision'),
    expiresAt,
    notBefore,
    // A Grant whose account owner is unknown can never be enabled, whatever the
    // stored file claims: that is the "never an automatic move" invariant.
    enabled: legacy ? false : (value.enabled ?? false),
    migrationState,
  });
}

function deny(code, reason) {
  return Object.freeze({ allowed: false, code, reason });
}

function clockMilliseconds(now) {
  if (now === undefined) return Date.now();
  const value = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(value)) throw new CloudError('INVALID_ARGUMENT', 'now must be a valid date-time');
  return value;
}

/**
 * Evaluate an exact scope/resource Grant.
 *
 * The account binding is a **double condition** (`audit/cloud.md` §8.1.1 step 2):
 * `grant.cloudSubject === request.cloudSubject` **and**
 * `grant.accountEpoch === request.accountEpoch`. Both failures report
 * `GRANT_ACCOUNT_CHANGED` — the code `MIGRATION.md` §8.5 makes the judgement of
 * the A→B→A invariant — and carry a `reason` that says *which* half moved:
 *
 * - `cloud-subject-changed` — a different signed-in account;
 * - `account-epoch-changed` — the same account re-registered after another one
 *   (A→B→A), whose old Grant must not come back to life.
 */
export function evaluateServiceGrant(value, request, { now } = {}) {
  let grant;
  try {
    grant = normalizeServiceGrant(value);
  } catch {
    return deny('INVALID_GRANT');
  }
  let normalized;
  try {
    assertObject(request, 'request', 'INVALID_REQUEST');
    normalized = {
      callerId: identifier(request.callerId, 'request.callerId', 'INVALID_REQUEST'),
      providerId: identifier(request.providerId ?? request.botId, 'request.providerId', 'INVALID_REQUEST'),
      cloudSubject: identifier(request.cloudSubject, 'request.cloudSubject', 'INVALID_REQUEST'),
      accountEpoch: epoch(request.accountEpoch, 'request.accountEpoch', 'INVALID_REQUEST'),
      revision: revision(request.revision, 'request.revision', 'INVALID_REQUEST'),
      action: scope(request.action, 'request.action', 'INVALID_REQUEST'),
      resource: normalizeCloudResource(request.resource, { code: 'INVALID_REQUEST' }),
    };
  } catch {
    return deny('INVALID_REQUEST');
  }

  let nowMilliseconds;
  try {
    nowMilliseconds = clockMilliseconds(now);
  } catch {
    return deny('INVALID_REQUEST');
  }
  if (!grant.enabled) {
    return deny('GRANT_DISABLED',
      grant.migrationState === NEEDS_ACCOUNT_CONFIRMATION ? 'needs-account-confirmation' : undefined);
  }
  if (grant.notBefore !== null && Date.parse(grant.notBefore) > nowMilliseconds) return deny('GRANT_NOT_ACTIVE');
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= nowMilliseconds) return deny('GRANT_EXPIRED');
  if (grant.callerId !== normalized.callerId) return deny('GRANT_CALLER_MISMATCH');
  if (grant.providerId !== normalized.providerId) return deny('GRANT_PROVIDER_MISMATCH');
  if (grant.cloudSubject === null) return deny('GRANT_ACCOUNT_CHANGED', 'cloud-subject-missing');
  if (grant.cloudSubject !== normalized.cloudSubject) return deny('GRANT_ACCOUNT_CHANGED', 'cloud-subject-changed');
  // Strict equality is intentional: epoch "7" is not epoch 7.
  if (grant.accountEpoch !== normalized.accountEpoch) return deny('GRANT_ACCOUNT_CHANGED', 'account-epoch-changed');
  if (grant.revision !== normalized.revision) return deny('GRANT_REVISION_MISMATCH');
  if (!grant.scopes.includes(normalized.action)) return deny('SCOPE_NOT_GRANTED');
  if (!grant.resources.some((resource) => cloudResourceEquals(resource, normalized.resource))) {
    return deny('RESOURCE_NOT_GRANTED');
  }
  return Object.freeze({ allowed: true, grantId: grant.grantId, revision: grant.revision });
}

function normalizeDocument(value) {
  if (!isPlainObject(value) || !Array.isArray(value.grants)) {
    throw grantError('INVALID_GRANT', 'grant document must contain a grants array');
  }
  if (value.version !== 1 && value.version !== GRANT_DOCUMENT_VERSION) {
    throw grantError('INVALID_GRANT', `grant document version must be 1 or ${GRANT_DOCUMENT_VERSION}`);
  }
  assertKeys(value, ['version', 'grants'], 'grant document');
  const ids = new Set();
  const grants = value.grants.map((entry) => {
    const grant = normalizeServiceGrant(entry);
    if (ids.has(grant.grantId)) throw grantError('INVALID_GRANT', `duplicate grant ${grant.grantId}`);
    ids.add(grant.grantId);
    return grant;
  });
  return { version: GRANT_DOCUMENT_VERSION, grants };
}

/** Resolve the connection layer's subject; it is the only producer of the epoch. */
function resolveSubject(subject) {
  assertObject(subject, 'account subject');
  let providerId;
  let cloudSubject;
  let accountEpoch;
  try {
    providerId = identifier(subject.providerId ?? subject.botId, 'account subject.providerId');
    cloudSubject = identifier(subject.cloudSubject, 'account subject.cloudSubject');
    accountEpoch = epoch(subject.accountEpoch, 'account subject.accountEpoch');
  } catch (error) {
    throw grantError('INVALID_GRANT',
      'a Service Grant requires providerId, cloudSubject and accountEpoch from the connection layer',
      { providerCode: error?.code });
  }
  return { providerId, cloudSubject, accountEpoch };
}

/**
 * Refuse a Grant draft that tries to assign its own identity.
 *
 * The Host is the only writer of `cloudSubject`/`accountEpoch` (§8.1.1 step 1,
 * D4 "代际不可伪造"). An equal echo is tolerated so a Host can pass its own
 * context through, but a *different* value is a hard failure rather than a
 * silently overridden one: silently overriding would make a probe unable to tell
 * "ignored" from "accepted".
 */
function assertNoForgedIdentity(draft, subject) {
  const checks = [
    ['cloudSubject', draft.cloudSubject, subject.cloudSubject, 'cloud-subject'],
    ['providerId', draft.providerId, subject.providerId, 'provider'],
    ['botId', draft.botId, subject.providerId, 'provider'],
    ['accountEpoch', draft.accountEpoch, subject.accountEpoch, 'account-epoch'],
    ['accountGeneration', draft.accountGeneration, subject.accountEpoch, 'account-epoch'],
  ];
  for (const [field, given, expected, reason] of checks) {
    if (given === undefined || given === null) continue;
    if (String(given) !== String(expected)) {
      throw grantError('ecpan-cloud-grant-identity-immutable',
        `grant.${field} is assigned by the connection layer, not by the caller`, { reason });
    }
  }
}

/** Durable Grant source of truth. Every decision reads the latest in-memory revision. */
export class CloudGrantStore extends AtomicJsonStore {
  constructor(options = {}) {
    if (typeof options === 'string') options = { dataDir: options };
    if (!isPlainObject(options)) throw new TypeError('CloudGrantStore options must be an object');
    super({
      dataDir: options.dataDir,
      filename: CLOUD_GRANTS_FILENAME,
      corruptCode: 'ecpan-cloud-grant-store-corrupt',
      label: 'grants.json',
    });
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? randomUUID;
    if (typeof this.now !== 'function') throw new TypeError('now must be a function');
    if (typeof this.idFactory !== 'function') throw new TypeError('idFactory must be a function');
  }

  emptyDocument() {
    return { version: GRANT_DOCUMENT_VERSION, grants: [] };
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
      throw new CloudError('ecpan-cloud-grant-store-corrupt',
        'the persisted Service Grants are damaged or unsupported', { providerCode: error?.code });
    }
    this.document = normalized;
    const legacyShape = parsed.version !== GRANT_DOCUMENT_VERSION
      || (Array.isArray(parsed.grants)
        && parsed.grants.some((grant) => grant?.cloudSubject === undefined || grant?.cloudSubject === null));
    // D7 asks the migration to be observable in the file, not only in memory, and
    // to be persistent across restarts: a downgraded Grant must never be re-read
    // as enabled on the next boot.
    if (legacyShape) await this.persist(normalized);
    return this;
  }

  listGrants() {
    return structuredClone(this.document?.grants ?? []);
  }

  getGrant(grantId) {
    const normalized = identifier(grantId, 'grantId');
    const grant = (this.document?.grants ?? []).find((candidate) => candidate.grantId === normalized);
    return grant ? structuredClone(grant) : null;
  }

  async createGrant(value, subject) {
    assertObject(value, 'grant');
    const resolved = resolveSubject(subject);
    assertNoForgedIdentity(value, resolved);
    const grantId = value.grantId === undefined ? `grant_${this.idFactory()}` : value.grantId;
    const grant = normalizeServiceGrant({
      ...value,
      grantId,
      providerId: resolved.providerId,
      botId: resolved.providerId,
      cloudSubject: resolved.cloudSubject,
      accountEpoch: resolved.accountEpoch,
      migrationState: null,
    });
    return this.mutate((document) => {
      if (document.grants.some((candidate) => candidate.grantId === grant.grantId)) {
        throw grantError('GRANT_EXISTS', `Service Grant already exists: ${grant.grantId}`);
      }
      document.grants.push(grant);
      return structuredClone(grant);
    });
  }

  async updateGrant(grantId, patch, { expectedRevision } = {}) {
    const normalizedId = identifier(grantId, 'grantId');
    assertObject(patch, 'grant patch');
    const attempted = Object.keys(patch).filter((key) => GRANT_IDENTITY_KEYS.includes(key));
    if (attempted.length > 0) {
      throw grantError('ecpan-cloud-grant-identity-immutable',
        `Service Grant identity is not patchable: ${attempted.join(', ')}`, { reason: 'identity-not-patchable' });
    }
    assertKeys(patch, GRANT_PATCH_KEYS, 'grant patch');
    if (expectedRevision !== undefined) revision(expectedRevision, 'expectedRevision');
    return this.mutate((document) => {
      const index = document.grants.findIndex((candidate) => candidate.grantId === normalizedId);
      if (index < 0) throw grantError('GRANT_NOT_FOUND', `Service Grant not found: ${normalizedId}`);
      const current = document.grants[index];
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw grantError('GRANT_REVISION_MISMATCH', 'Service Grant was updated concurrently');
      }
      if (current.migrationState === NEEDS_ACCOUNT_CONFIRMATION && patch.enabled === true) {
        // Enabling an unmigrated Grant through `update` would be exactly the
        // "automatic move" the legacy store forbids (`grants.mjs:397-398`):
        // it needs an explicit `confirmAccount` naming the account owner.
        throw grantError('ecpan-cloud-grant-identity-immutable',
          'a migrated Service Grant needs explicit account confirmation before it can be enabled',
          { reason: 'confirmation-required' });
      }
      const next = { ...current, ...patch, revision: current.revision + 1 };
      if (Object.hasOwn(patch, 'expiry')) {
        next.expiresAt = patch.expiry;
        delete next.expiry;
      }
      const updated = normalizeServiceGrant(next);
      document.grants[index] = updated;
      return structuredClone(updated);
    });
  }

  /**
   * The human confirmation step of the migration (`MIGRATION.md` §6 ④).
   *
   * Audit evidence may *attribute* an old Grant to an account, but only this call
   * enables it, and only with an explicit subject. Its rules, in order:
   *
   * 1. **Idempotent repeat**: a Grant already confirmed for the same provider,
   *    account and epoch, and already enabled, is returned unchanged — no write, no
   *    revision bump, no epoch rewrite.
   * 2. **Account binding**: an already-bound Grant cannot move to another
   *    `cloudSubject` (`account-rebind-forbidden`), nor be "re-confirmed" onto a
   *    newer epoch while keeping the same subject — that would silently revive a
   *    Grant after A→B→A (`GRANT_ACCOUNT_CHANGED` / `account-epoch-changed`).
   * 3. **Provider binding**: `providerId` is in {@link GRANT_IDENTITY_KEYS}, so a
   *    *bound* Grant can never be moved to another connector record
   *    (`GRANT_PROVIDER_IMMUTABLE` / `provider-rebind-forbidden`). Moving a bound
   *    Grant to another bot would keep a live authorization alive under a different
   *    bot — horizontal escalation, not a migration.
   * 4. **Transition state only**: a Grant with `cloudSubject === null`
   *    (`needs-account-confirmation`) may be mapped to the current provider binding
   *    — the P4 cutover from `ecpan_<hash>` to `bot-<hex>` — and only with the
   *    caller's explicit `allowProviderMapping` opt-in
   *    (`GRANT_PROVIDER_IMMUTABLE` / `provider-mapping-required` otherwise). The
   *    service writes that mapping to the audit log with before/after/basis.
   */
  async confirmAccount(grantId, subject, { expectedRevision, allowProviderMapping = false } = {}) {
    const normalizedId = identifier(grantId, 'grantId');
    const resolved = resolveSubject(subject);
    if (expectedRevision !== undefined) revision(expectedRevision, 'expectedRevision');
    return this.mutateIf((document) => {
      const index = document.grants.findIndex((candidate) => candidate.grantId === normalizedId);
      if (index < 0) throw grantError('GRANT_NOT_FOUND', `Service Grant not found: ${normalizedId}`);
      const current = document.grants[index];
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw grantError('GRANT_REVISION_MISMATCH', 'Service Grant was updated concurrently');
      }
      const migrating = current.migrationState === NEEDS_ACCOUNT_CONFIRMATION;
      const sameProvider = current.providerId === resolved.providerId;

      // 1. Idempotent repeat: nothing to change, so nothing is written.
      if (!migrating && sameProvider && current.cloudSubject === resolved.cloudSubject
        && current.accountEpoch === resolved.accountEpoch && current.enabled === true) {
        return { write: false, value: structuredClone(current) };
      }

      // 2. Account binding.
      if (!migrating && current.cloudSubject !== resolved.cloudSubject) {
        throw grantError('ecpan-cloud-grant-identity-immutable',
          'a Service Grant cannot be rebound to a different cloud account',
          { reason: 'account-rebind-forbidden' });
      }
      if (!migrating && current.accountEpoch !== resolved.accountEpoch) {
        // Same subject, newer epoch: this is the A→B→A shape. Confirming it would
        // be an automatic revival, which no path in this package may perform.
        throw grantError('GRANT_ACCOUNT_CHANGED',
          'a Service Grant from an earlier account epoch must be reviewed again, not re-confirmed',
          { reason: 'account-epoch-changed' });
      }

      // 3./4. Provider binding.
      let providerId = current.providerId;
      if (!sameProvider) {
        if (!migrating) {
          throw grantError('GRANT_PROVIDER_IMMUTABLE',
            'a bound Service Grant cannot be confirmed under a different provider binding',
            { reason: 'provider-rebind-forbidden' });
        }
        if (allowProviderMapping !== true) {
          throw grantError('GRANT_PROVIDER_IMMUTABLE',
            'mapping a legacy Grant to another provider binding must be requested explicitly',
            { reason: 'provider-mapping-required' });
        }
        providerId = resolved.providerId;
      }

      const updated = normalizeServiceGrant({
        ...current,
        cloudSubject: resolved.cloudSubject,
        accountEpoch: resolved.accountEpoch,
        providerId,
        enabled: true,
        migrationState: null,
        revision: current.revision + 1,
      });
      document.grants[index] = updated;
      return { write: true, value: structuredClone(updated) };
    });
  }

  async revokeGrant(grantId, options) {
    return this.updateGrant(grantId, { enabled: false }, options);
  }

  evaluate(grantId, request) {
    if (isPlainObject(grantId) && request === undefined) {
      request = grantId;
      grantId = request.grantId;
    }
    const grant = this.getGrant(grantId);
    return grant ? evaluateServiceGrant(grant, request, { now: this.now() }) : deny('GRANT_NOT_FOUND');
  }

  authorize(grantId, request) {
    const decision = isPlainObject(grantId) && request === undefined
      ? this.evaluate(grantId)
      : this.evaluate(grantId, request);
    if (!decision.allowed) {
      throw grantError(decision.code, `Ecpan cloud Service Grant denied: ${decision.code}`,
        decision.reason ? { reason: decision.reason } : undefined);
    }
    return decision;
  }
}

/** The scopes this plugin can actually serve; used by `describe()`. */
export const IMPLEMENTED_SCOPES = Object.freeze([
  SCOPES.DRIVE_READ,
  SCOPES.GROUPS_READ,
  SCOPES.KNOWLEDGE_READ,
  SCOPES.CONTACTS_READ,
]);
