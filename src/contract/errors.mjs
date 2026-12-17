import { ERROR_CODE_VALUES } from './constants.mjs';
import { codePointLength, deepFreeze, isUuid, truncateCodePoints } from './primitives.mjs';
import { redactText } from './redact.mjs';

const DEFAULT_MESSAGES = Object.freeze({
  INVALID_ARGUMENT: 'The call or resource contract is invalid.',
  CAPABILITY_UNAVAILABLE: 'The requested cloud capability is unavailable.',
  TARGET_NOT_FOUND: 'The requested cloud target was not found.',
  TARGET_AMBIGUOUS: 'The requested cloud target is ambiguous.',
  ACCOUNT_MISMATCH: 'The active cloud account does not match the grant.',
  AUTH_REQUIRED: 'Cloud authentication is required.',
  SCOPE_NOT_GRANTED: 'The required scope has not been granted.',
  RESOURCE_NOT_GRANTED: 'The requested cloud resource is not within the granted resources.',
  GRANT_NOT_FOUND: 'No current Service Grant exists for this call.',
  GRANT_DISABLED: 'The Service Grant is disabled and must be reviewed again.',
  GRANT_EXPIRED: 'The Service Grant has expired.',
  GRANT_NOT_ACTIVE: 'The Service Grant is not active yet.',
  GRANT_CALLER_MISMATCH: 'The Service Grant belongs to a different caller.',
  GRANT_PROVIDER_MISMATCH: 'The Service Grant belongs to a different cloud provider binding.',
  GRANT_PROVIDER_IMMUTABLE: 'The Service Grant provider binding cannot be changed.',
  GRANT_ACCOUNT_CHANGED: 'The Service Grant was issued for a different cloud account epoch; review it again.',
  GRANT_REVISION_MISMATCH: 'The Service Grant was updated concurrently.',
  GRANT_EXISTS: 'The Service Grant already exists.',
  INVALID_GRANT: 'The Service Grant is invalid.',
  PERSONAL_ACTOR_MISMATCH: 'A personal-space read must be made by the signed-in cloud account itself.',
  PERSONAL_DIRECT_ONLY: 'A personal-space read is only allowed in a direct conversation.',
  GROUP_NOT_AUTHORIZED: 'The group is not authorized for this call.',
  CLOUD_DISABLED: 'Cloud content is disabled for this provider.',
  DOMAIN_DISABLED: 'This cloud content domain is disabled.',
  INVALID_CONFIG: 'The cloud configuration is invalid.',
  RESOURCE_NOT_FOUND: 'The requested cloud resource was not found.',
  STALE_RESOURCE: 'The cloud resource is stale.',
  AMBIGUOUS_NAME: 'More than one cloud resource has this name.',
  REVISION_CHANGED: 'The cloud resource revision changed.',
  UPSTREAM_REJECTED: 'The cloud provider rejected the operation.',
  TOO_LARGE: 'The resource exceeds the permitted size.',
  UNSAFE_URL: 'The URL is not safe to access or disclose.',
  OUTCOME_UNKNOWN: 'The operation outcome is unknown; perform read-only reconciliation.',
  RATE_LIMITED: 'The cloud call rate limit was exceeded.',
  'ecpan-cloud-unavailable': 'The shared Ecpan client is unavailable, so cloud content cannot be served.',
  'ecpan-cloud-capability-not-implemented': 'This cloud operation is not implemented by this plugin.',
  'ecpan-cloud-transport-unavailable': 'No cloud content transport is published, so page-level reads cannot be served.',
  'ecpan-cloud-provider-unknown': 'The requested cloud provider binding is not known to the connector.',
  'ecpan-cloud-provider-ambiguous': 'More than one cloud provider binding is connected; name one explicitly.',
  'ecpan-cloud-grant-identity-immutable': 'Service Grant identity and account epoch are not patchable.',
  'ecpan-cloud-grant-store-corrupt': 'The persisted Service Grants are damaged or unsupported.',
  'ecpan-cloud-audit-store-corrupt': 'The persisted cloud audit log is damaged or unsupported.',
  'ecpan-cloud-config-store-corrupt': 'The persisted cloud configuration is damaged or unsupported.',
  'ecpan-cloud-epoch-store-corrupt': 'The persisted cloud account epoch is damaged or unsupported.',
  'ecpan-cloud-store-closed': 'The cloud store is closed.',
});

function normalizeMessage(code, message) {
  const fallback = DEFAULT_MESSAGES[code] ?? 'The cloud operation failed.';
  if (message === undefined) return fallback;
  if (typeof message !== 'string') throw new TypeError('CloudError message must be a string.');
  const cleaned = redactText(message)
    .replace(/[\x00-\x1f\x7f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return truncateCodePoints(cleaned || fallback, 500);
}

function normalizeAuditId(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || codePointLength(value.trim()) > 256
    || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new TypeError(`${field} must be a non-empty, single-line string of at most 256 characters.`);
  }
  const normalized = value.trim();
  if (redactText(normalized) !== normalized) throw new TypeError(`${field} must not contain a URL or credential.`);
  return normalized;
}

function normalizeProviderCode(value) {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') throw new TypeError('providerCode must be a finite number or string.');
  const normalized = redactText(value.trim());
  if (!normalized || codePointLength(normalized) > 128 || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new TypeError('providerCode must be non-empty, single-line and at most 128 characters.');
  }
  return normalized;
}

/**
 * Stable, safe-to-serialize cloud error.
 *
 * Raw provider errors, causes, stacks, request URLs and tokens are deliberately
 * not retained: `toJSON()` is what a consumer or a log line may see.
 */
export class CloudError extends Error {
  #code;
  #requestId;
  #auditId;
  #providerCode;
  #retryAfterMs;
  #candidates;
  #coverage;
  #reason;

  constructor(code, message, options = {}) {
    if (!ERROR_CODE_VALUES.includes(code)) throw new TypeError(`Unknown cloud error code: ${String(code)}`);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('CloudError options must be an object.');
    }
    if (options.requestId !== undefined && !isUuid(options.requestId)) {
      throw new TypeError('CloudError requestId must be a canonical UUID.');
    }
    if (options.retryAfterMs !== undefined
      && (!Number.isSafeInteger(options.retryAfterMs) || options.retryAfterMs < 0)) {
      throw new TypeError('retryAfterMs must be a non-negative safe integer.');
    }
    if (options.candidates !== undefined && !Array.isArray(options.candidates)) {
      throw new TypeError('candidates must be an array.');
    }

    super(normalizeMessage(code, message));
    this.name = 'CloudError';
    this.#code = code;
    this.#requestId = options.requestId?.toLowerCase();
    this.#auditId = normalizeAuditId(options.auditId, 'auditId');
    this.#providerCode = normalizeProviderCode(options.providerCode);
    this.#retryAfterMs = options.retryAfterMs;
    this.#candidates = options.candidates === undefined
      ? undefined
      : deepFreeze(options.candidates.slice(0, 100));
    this.#coverage = options.coverage === undefined ? undefined : deepFreeze(options.coverage);
    // A short, stable, non-secret discriminator. It tells an operator *why* a
    // Grant was refused (e.g. `account-epoch-changed` after A→B→A) without
    // exposing the numeric epoch to a consumer.
    this.#reason = typeof options.reason === 'string' ? truncateCodePoints(redactText(options.reason), 120) : undefined;
  }

  get code() { return this.#code; }
  get requestId() { return this.#requestId; }
  get auditId() { return this.#auditId; }
  get providerCode() { return this.#providerCode; }
  get retryAfterMs() { return this.#retryAfterMs; }
  get candidates() { return this.#candidates; }
  get coverage() { return this.#coverage; }
  get reason() { return this.#reason; }

  /** Return a fresh JSON-safe object with no stack, cause, URL or credential. */
  toJSON() {
    const output = {
      name: 'CloudError',
      code: this.#code,
      message: normalizeMessage(this.#code, this.message),
    };
    if (this.#requestId !== undefined) output.requestId = this.#requestId;
    if (this.#auditId !== undefined) output.auditId = this.#auditId;
    if (this.#providerCode !== undefined) output.providerCode = redactText(String(this.#providerCode));
    if (this.#retryAfterMs !== undefined) output.retryAfterMs = this.#retryAfterMs;
    if (this.#candidates !== undefined) output.candidates = this.#candidates;
    if (this.#coverage !== undefined) output.coverage = this.#coverage;
    if (this.#reason !== undefined) output.reason = this.#reason;
    return output;
  }

  toString() {
    return `CloudError [${this.#code}]: ${normalizeMessage(this.#code, this.message)}`;
  }
}

/** Narrow unknown values without trusting a serialized `name` property. */
export function isCloudError(value) {
  return value instanceof CloudError;
}
