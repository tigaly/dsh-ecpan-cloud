import { CORE_ERROR_CODES, CoreError } from './errors.js';
import {
  isoTimestamp,
  requireGeneration,
  requireInteger,
  requireObject,
  requireString,
} from './_utils.js';

const ALLOWED_FIELDS = new Set([
  'operation',
  'outcome',
  'timestamp',
  'requestId',
  'callerId',
  'botId',
  'cloudSubject',
  'accountGeneration',
  'grantRevision',
  'action',
  'resourceId',
  'resourceVersion',
  'coverageStatus',
  'errorCode',
  'durationMs',
  'itemCount',
]);
const SENSITIVE_KEY = /(?:body|content|text|keyword|query|search|url|uri|cookie|token|secret|signature|header|credential|password)/i;
const FULL_URL = /\b[a-z][a-z\d+.-]*:\/\/\/?\/?/i;
const STRING_FIELDS = new Set([
  'operation',
  'outcome',
  'requestId',
  'callerId',
  'botId',
  'cloudSubject',
  'action',
  'resourceId',
  'resourceVersion',
  'coverageStatus',
  'errorCode',
]);

/**
 * Build whitelist-only audit metadata. Message bodies, search terms, complete
 * URLs, credentials, and free-form details are rejected rather than logged.
 */
export function createAuditMetadata(input, { now } = {}) {
  requireObject(input, 'audit');
  for (const key of Object.keys(input)) {
    if (SENSITIVE_KEY.test(key)) {
      throw new CoreError(CORE_ERROR_CODES.UNSAFE_AUDIT_METADATA, `sensitive audit field rejected: ${key}`);
    }
    if (!ALLOWED_FIELDS.has(key)) {
      throw new CoreError(CORE_ERROR_CODES.UNSAFE_AUDIT_METADATA, `unknown audit field rejected: ${key}`);
    }
  }
  requireString(input.operation, 'audit.operation', { maxLength: 128 });
  if (FULL_URL.test(input.operation)) {
    throw new CoreError(CORE_ERROR_CODES.UNSAFE_AUDIT_METADATA, 'audit.operation must not contain a URL');
  }
  if (!['success', 'failure', 'outcome-unknown'].includes(input.outcome)) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'audit.outcome must be success, failure, or outcome-unknown');
  }
  const output = {
    operation: input.operation,
    outcome: input.outcome,
    timestamp: isoTimestamp(input.timestamp ?? now ?? Date.now(), 'audit.timestamp'),
  };
  for (const key of ALLOWED_FIELDS) {
    if (key === 'operation' || key === 'outcome' || key === 'timestamp' || input[key] === undefined) continue;
    const value = input[key];
    if (STRING_FIELDS.has(key)) requireString(value, `audit.${key}`, { maxLength: 512 });
    if (key === 'accountGeneration') requireGeneration(value, 'audit.accountGeneration');
    if (key === 'grantRevision' || key === 'durationMs' || key === 'itemCount') {
      requireInteger(value, `audit.${key}`, { min: 0 });
    }
    if (typeof value === 'string' && FULL_URL.test(value)) {
      throw new CoreError(CORE_ERROR_CODES.UNSAFE_AUDIT_METADATA, `audit.${key} must not contain a URL`);
    }
    output[key] = value;
  }
  return Object.freeze(output);
}

/** Return true when an object was produced by createAuditMetadata. */
export function isSafeAuditMetadata(value) {
  try {
    createAuditMetadata(value);
    return true;
  } catch {
    return false;
  }
}
