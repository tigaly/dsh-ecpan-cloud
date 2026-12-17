import { ERROR_CODE_VALUES } from './constants.js';
import { codePointLength, deepFreeze, isUuid, truncateCodePoints } from './primitives.js';
import { redactSensitive, redactText } from './redact.js';

const DEFAULT_MESSAGES = Object.freeze({
  INVALID_ARGUMENT: 'The call or resource contract is invalid.',
  CAPABILITY_UNAVAILABLE: 'The requested cloud capability is unavailable.',
  TARGET_NOT_FOUND: 'The requested target was not found.',
  TARGET_AMBIGUOUS: 'The requested target is ambiguous.',
  ACCOUNT_MISMATCH: 'The active cloud account does not match the grant.',
  AUTH_REQUIRED: 'Cloud authentication is required.',
  SCOPE_NOT_GRANTED: 'The required scope has not been granted.',
  RESOURCE_NOT_FOUND: 'The requested cloud resource was not found.',
  STALE_RESOURCE: 'The cloud resource is stale.',
  AMBIGUOUS_NAME: 'More than one cloud resource has this name.',
  REVISION_CHANGED: 'The cloud resource revision changed.',
  UPSTREAM_REJECTED: 'The cloud provider rejected the operation.',
  TOO_LARGE: 'The resource exceeds the permitted size.',
  UNSAFE_URL: 'The URL is not safe to access or disclose.',
  OUTCOME_UNKNOWN: 'The operation outcome is unknown; perform read-only reconciliation.',
});

function normalizeMessage(code, message) {
  if (message === undefined) return DEFAULT_MESSAGES[code];
  if (typeof message !== 'string') throw new TypeError('CloudError message must be a string.');
  const cleaned = redactText(message)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateCodePoints(cleaned || DEFAULT_MESSAGES[code], 500);
}

function normalizeAuditId(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || codePointLength(value.trim()) > 256 || /[\x00-\x1f\x7f]/.test(value)) {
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
  if (!normalized || codePointLength(normalized) > 128 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new TypeError('providerCode must be non-empty, single-line and at most 128 characters.');
  }
  return normalized;
}

/**
 * Stable, safe-to-serialize cloud error. Raw provider errors, causes, stacks,
 * request URLs and tokens are deliberately not retained.
 */
export class CloudError extends Error {
  #code;
  #requestId;
  #auditId;
  #providerCode;
  #retryAfterMs;
  #candidates;
  #coverage;

  constructor(code, message, options = {}) {
    if (!ERROR_CODE_VALUES.includes(code)) throw new TypeError(`Unknown cloud error code: ${String(code)}`);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('CloudError options must be an object.');
    }
    if (options.requestId !== undefined && !isUuid(options.requestId)) {
      throw new TypeError('CloudError requestId must be a canonical UUID.');
    }
    if (options.retryAfterMs !== undefined &&
      (!Number.isSafeInteger(options.retryAfterMs) || options.retryAfterMs < 0)) {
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
      : deepFreeze(redactSensitive(options.candidates.slice(0, 100), { preserveErrorCodes: true }));
    this.#coverage = options.coverage === undefined
      ? undefined
      : deepFreeze(redactSensitive(options.coverage, { preserveErrorCodes: true }));
  }

  get code() { return this.#code; }
  get requestId() { return this.#requestId; }
  get auditId() { return this.#auditId; }
  get providerCode() { return this.#providerCode; }
  get retryAfterMs() { return this.#retryAfterMs; }
  get candidates() { return this.#candidates; }
  get coverage() { return this.#coverage; }

  /** Return a fresh JSON-safe object with no stack, cause, URL or credential. */
  toJSON() {
    const output = {
      name: 'CloudError',
      code: this.#code,
      message: normalizeMessage(this.#code, this.message),
    };
    if (this.#requestId !== undefined) output.requestId = this.#requestId;
    if (this.#auditId !== undefined) output.auditId = this.#auditId;
    if (this.#providerCode !== undefined) output.providerCode = redactText(this.#providerCode);
    if (this.#retryAfterMs !== undefined) output.retryAfterMs = this.#retryAfterMs;
    if (this.#candidates !== undefined) {
      output.candidates = redactSensitive(this.#candidates, { preserveErrorCodes: true });
    }
    if (this.#coverage !== undefined) {
      output.coverage = redactSensitive(this.#coverage, { preserveErrorCodes: true });
    }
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
