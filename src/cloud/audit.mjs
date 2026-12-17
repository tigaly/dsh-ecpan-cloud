import { createHash, randomUUID } from 'node:crypto';

import { CloudError } from '../contract/index.mjs';
import { AtomicJsonStore } from './store.mjs';

export const CLOUD_AUDIT_FILENAME = 'audit.json';

/**
 * The whitelist field set. An unknown field is *rejected*, not dropped
 * (`audit.mjs:82-86`): a silently dropped "interesting" field is how a redaction
 * bug becomes invisible.
 *
 * `providerId` replaces `botId` as the axis and `accountEpoch` replaces
 * `accountGeneration` (§8.1.1 step 5). `connectionGeneration` is deliberately
 * absent: it is connection freshness, never an authorization or audit assertion
 * (`MIGRATION.md` §6 ②).
 */
export const CLOUD_AUDIT_FIELDS = Object.freeze([
  'requestId', 'auditId', 'callerId', 'grantId', 'revision', 'providerId', 'botId',
  'cloudSubject', 'accountEpoch', 'action', 'resourceId', 'decision',
  'providerCode', 'outcome', 'bytes', 'durationMs', 'sessionId', 'turnId',
  'actorId', 'conversationId', 'timestamp',
]);

// `accountGeneration` is accepted on *input* only, so a legacy `audit.json`
// written by `dsh-im` still loads (B5 "老审计零迁移"). It is never written back:
// the v2 shape stores `accountEpoch`.
const INPUT_FIELDS = Object.freeze([
  ...CLOUD_AUDIT_FIELDS, 'resource', 'duration', 'grantRevision', 'accountGeneration',
]);
const IDENTIFIER_FIELDS = Object.freeze([
  'requestId', 'auditId', 'callerId', 'grantId', 'providerId', 'botId', 'cloudSubject',
  'resourceId', 'sessionId', 'turnId', 'actorId', 'conversationId',
]);

const FULL_URL = /\b[a-z][a-z\d+.-]*:\/\/|\/\//iu;
const FULL_LOCAL_PATH = /^(?:[a-z]:[\\/]|\\\\|\/)/iu;
const CREDENTIAL_SHAPE = /\b(?:bearer\s+|access_token=|refresh_token=|signature=|token=)|\beyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+/iu;

function auditError(code, message, options) {
  return new CloudError(code, message, options);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertSafeString(value, field, { code = false } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value
    || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)
    || FULL_URL.test(value) || FULL_LOCAL_PATH.test(value) || CREDENTIAL_SHAPE.test(value)
    || (code && !/^[A-Za-z0-9_.:-]+$/u.test(value))) {
    throw auditError('UNSAFE_AUDIT_METADATA', `${field} must be a safe operational ${code ? 'code' : 'identifier'}`);
  }
  return value;
}

function optionalString(input, field, options) {
  if (input[field] === undefined || input[field] === null) return null;
  return assertSafeString(input[field], `audit.${field}`, options);
}

function epochOf(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d{1,20}$/u.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw auditError('INVALID_AUDIT_METADATA', 'audit.accountEpoch must be a non-negative safe integer');
}

function nonNegativeInteger(value, field, { nullable = true } = {}) {
  if (nullable && (value === undefined || value === null)) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw auditError('INVALID_AUDIT_METADATA', `${field} must be a non-negative safe integer`);
  }
  return value;
}

function isoTimestamp(value) {
  const milliseconds = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw auditError('INVALID_AUDIT_METADATA', 'audit.timestamp must be a valid date-time');
  }
  return new Date(milliseconds).toISOString();
}

/**
 * Quasi-sensitive parts of an audit `resourceId` that are always replaced by a
 * digest.
 *
 * ## Why this is enforced here and not by the caller
 * The legacy design built `resourceId` as a `key=value|key=value` combination
 * string (`service.mjs:129-142`) and only hashed a value above 180 characters, so
 * a normal-length `inviteId` (or `appFileId`) landed **in plaintext** — enough to
 * reconstruct "who shared which document with which audience" from `audit.json`
 * (`audit/cloud.md` §8.3 R6, acceptance E5).
 *
 * A helper that callers *may* use is not a fix: it is bypassed the first time a
 * new call site forgets it. So the rewrite lives inside
 * {@link createCloudAuditEntry}, the single door every audit record passes
 * through, and it is driven by the **field name** rather than by the caller.
 */
export const HASHED_RESOURCE_KEYS = Object.freeze([
  'appFileId', 'inviteId', 'existingInviteId', 'fileId',
]);

const RESOURCE_PAIR = /(^|[|])([A-Za-z][A-Za-z0-9_]*)=([^|]*)/gu;
const ALREADY_HASHED = /^sha256:[0-9a-f]{64}$/u;
/** `drive-root:<parentId>:<recursive>` — the structural prefix of a drive resource. */
const DRIVE_ROOT_PREFIX = /^drive-root:([^:|]+):(true|false)/u;
/** The drive root sentinel; it identifies no document and no folder of its own. */
const DRIVE_ROOT_SENTINEL = '-2';

function digest(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

/**
 * Rewrite the quasi-sensitive `key=value` segments of an audit resource id.
 * Idempotent: an already-hashed value is left untouched.
 */
export function redactAuditResourceId(value) {
  if (typeof value !== 'string') return value;
  const withPairs = value.replace(RESOURCE_PAIR, (match, separator, key, raw) => {
    if (!HASHED_RESOURCE_KEYS.includes(key)) return match;
    if (!raw || ALREADY_HASHED.test(raw)) return match;
    return `${separator}${key}=${digest(raw)}`;
  });
  // A share-shaped record carries `appFileId=`/`inviteId=` pairs, and its structural
  // prefix is the *same* document id (`wpsRoot` is `drive-root{parentId:appFileId,
  // recursive:false}`, `service.mjs:85-94`). Leaving that component readable would
  // defeat the digest rule for exactly the records E5 is about, so it is hashed too
  // — but only in share-shaped records, so an ordinary folder listing keeps its
  // readable id.
  if (!HASHED_RESOURCE_KEYS.some((key) => new RegExp(`(^|[|])${key}=`, 'u').test(value))) {
    return withPairs;
  }
  const match = DRIVE_ROOT_PREFIX.exec(withPairs);
  if (!match || match[1] === DRIVE_ROOT_SENTINEL || ALREADY_HASHED.test(match[1])) return withPairs;
  return `drive-root:${digest(match[1])}:${match[2]}${withPairs.slice(match[0].length)}`;
}

/**
 * Construct a whitelist-only audit record. Unsafe fields are rejected rather
 * than silently copied, redacted or persisted.
 */
export function createCloudAuditEntry(input, { now, idFactory = randomUUID, generateId = true } = {}) {
  if (!isPlainObject(input)) throw auditError('INVALID_AUDIT_METADATA', 'audit must be a plain object');
  for (const key of Object.keys(input)) {
    if (!INPUT_FIELDS.includes(key)) {
      throw auditError('UNSAFE_AUDIT_METADATA', `audit field is not whitelisted: ${key}`);
    }
  }
  if (input.resource !== undefined && input.resourceId !== undefined) {
    throw auditError('INVALID_AUDIT_METADATA', 'audit must not contain both resource and resourceId');
  }
  if (input.duration !== undefined && input.durationMs !== undefined) {
    throw auditError('INVALID_AUDIT_METADATA', 'audit must not contain both duration and durationMs');
  }
  if (input.grantRevision !== undefined && input.revision !== undefined) {
    throw auditError('INVALID_AUDIT_METADATA', 'audit must not contain both grantRevision and revision');
  }
  if (typeof idFactory !== 'function') throw new TypeError('idFactory must be a function');

  const source = {
    ...input,
    resourceId: input.resourceId ?? input.resource,
    durationMs: input.durationMs ?? input.duration,
    revision: input.revision ?? input.grantRevision,
  };
  const output = {
    requestId: assertSafeString(source.requestId, 'audit.requestId'),
    auditId: source.auditId === undefined && generateId
      ? `audit_${idFactory()}`
      : assertSafeString(source.auditId, 'audit.auditId'),
    callerId: assertSafeString(source.callerId, 'audit.callerId'),
    providerId: assertSafeString(source.providerId ?? source.botId, 'audit.providerId'),
    accountEpoch: epochOf(source.accountEpoch ?? source.accountGeneration),
    action: assertSafeString(source.action, 'audit.action', { code: true }),
    decision: assertSafeString(source.decision, 'audit.decision', { code: true }),
    outcome: assertSafeString(source.outcome, 'audit.outcome', { code: true }),
    timestamp: isoTimestamp(source.timestamp ?? now ?? Date.now()),
  };
  output.botId = output.providerId;

  for (const field of IDENTIFIER_FIELDS) {
    if (Object.hasOwn(output, field)) continue;
    const value = optionalString(source, field);
    if (value !== null) output[field] = value;
  }
  // Enforce the digest rule after the generic identifier check: the plaintext must
  // be valid first, and the rewritten form must be valid too (a very long
  // combination is refused rather than silently truncated).
  if (output.resourceId !== undefined) {
    output.resourceId = assertSafeString(redactAuditResourceId(output.resourceId), 'audit.resourceId');
  }
  output.revision = nonNegativeInteger(source.revision, 'audit.revision');
  output.bytes = nonNegativeInteger(source.bytes, 'audit.bytes');
  const duration = source.durationMs;
  if (duration !== undefined && duration !== null
    && (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0)) {
    throw auditError('INVALID_AUDIT_METADATA', 'audit.durationMs must be a non-negative finite number');
  }
  output.durationMs = duration ?? null;
  if (source.providerCode !== undefined && source.providerCode !== null) {
    output.providerCode = Number.isSafeInteger(source.providerCode)
      ? source.providerCode
      : assertSafeString(source.providerCode, 'audit.providerCode', { code: true });
  } else output.providerCode = null;
  return Object.freeze(output);
}

/** Return true when a value can be persisted as an audit entry. */
export function isSafeCloudAuditEntry(value) {
  try {
    createCloudAuditEntry(value, { generateId: false });
    return true;
  } catch {
    return false;
  }
}

function normalizeDocument(value) {
  if (!isPlainObject(value) || value.version !== 1 || !Array.isArray(value.entries)
    || Object.keys(value).some((key) => !['version', 'entries'].includes(key))) {
    throw auditError('INVALID_AUDIT_METADATA', 'audit document must have version 1 and an entries array');
  }
  const ids = new Set();
  const entries = value.entries.map((entry) => {
    const normalized = createCloudAuditEntry(entry, { generateId: false });
    if (ids.has(normalized.auditId)) throw auditError('INVALID_AUDIT_METADATA', 'duplicate auditId');
    ids.add(normalized.auditId);
    return normalized;
  });
  return { version: 1, entries };
}

/** Atomic JSON audit storage with bounded retention and explicit close/flush. */
export class CloudAuditLog extends AtomicJsonStore {
  constructor(options = {}) {
    if (typeof options === 'string') options = { dataDir: options };
    if (!isPlainObject(options)) throw new TypeError('CloudAuditLog options must be an object');
    super({
      dataDir: options.dataDir,
      filename: CLOUD_AUDIT_FILENAME,
      corruptCode: 'ecpan-cloud-audit-store-corrupt',
      label: 'audit.json',
    });
    this.now = options.now ?? (() => Date.now());
    this.idFactory = options.idFactory ?? randomUUID;
    this.maxEntries = options.maxEntries ?? 10_000;
    if (typeof this.now !== 'function') throw new TypeError('now must be a function');
    if (typeof this.idFactory !== 'function') throw new TypeError('idFactory must be a function');
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1) {
      throw new TypeError('maxEntries must be a positive safe integer');
    }
  }

  emptyDocument() {
    return { version: 1, entries: [] };
  }

  async load() {
    const parsed = await this.readDocument();
    if (parsed === undefined) {
      this.document = this.emptyDocument();
      return this;
    }
    try {
      this.document = normalizeDocument(parsed);
    } catch (error) {
      throw new CloudError('ecpan-cloud-audit-store-corrupt',
        'the persisted cloud audit log is damaged or unsupported', { providerCode: error?.code });
    }
    return this;
  }

  list() {
    return structuredClone(this.document?.entries ?? []);
  }

  async record(input) {
    const entry = createCloudAuditEntry(input, { now: this.now(), idFactory: this.idFactory });
    return this.mutate((document) => {
      document.entries.push(entry);
      if (document.entries.length > this.maxEntries) {
        document.entries.splice(0, document.entries.length - this.maxEntries);
      }
      return structuredClone(entry);
    });
  }
}
