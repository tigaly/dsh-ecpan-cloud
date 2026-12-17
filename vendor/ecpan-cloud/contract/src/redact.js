import { ERROR_CODE_VALUES } from './constants.js';

export const REDACTED = '[REDACTED]';
export const REDACTED_URL = '[REDACTED_URL]';

const URL_PATTERN = /\b(?:https?|wss?|ftp):\/\/[^\s<>"'`\\]+/giu;
const PROTOCOL_RELATIVE_URL_PATTERN = /(^|[\s=(["'])\/\/[^\s<>"'`\\]+/giu;
const BARE_WPS_URL_PATTERN = /\b(?:[a-z0-9-]+\.)*(?:kdocs\.cn|wps\.cn|wps\.com)(?:\/[^\s<>"'`\\]*)?/giu;
const SECRET_ASSIGNMENT_PATTERN = /((?:["']?)\b[a-z0-9_.-]*(?:token|signature|cookie|secret|password|authorization|query|code)[a-z0-9_.-]*\b(?:["']?)\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+)/giu;

/**
 * Remove URLs and inline credential assignments from free text. The original
 * string is never retained by this module.
 */
export function redactText(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(URL_PATTERN, REDACTED_URL)
    .replace(PROTOCOL_RELATIVE_URL_PATTERN, (_match, prefix) => `${prefix}${REDACTED_URL}`)
    .replace(BARE_WPS_URL_PATTERN, REDACTED_URL)
    .replace(SECRET_ASSIGNMENT_PATTERN, (_match, prefix) => `${prefix}${REDACTED}`);
}

/** Return true when free text contains a URL or an inline secret assignment. */
export function containsSensitiveText(value) {
  return typeof value === 'string' && redactText(value) !== value;
}

/** Classify names that must not be emitted to logs or untrusted error data. */
export function isSensitiveKey(key) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (!normalized) return false;
  if (normalized === 'code' || normalized === 'url' || normalized === 'urls') return true;
  if (normalized === 'uri' || normalized === 'uris' || normalized === 'query') return true;
  if (normalized === 'key' || normalized === 'ticket' || normalized === 'auth') return true;
  if (normalized === 'localpath' || normalized === 'fullpath') return true;
  if (normalized.endsWith('url') || normalized.endsWith('urls')) return true;
  if (normalized.endsWith('uri') || normalized.endsWith('uris')) return true;
  if (normalized.endsWith('link') || normalized.endsWith('links')) return true;
  if (normalized.includes('token') || normalized.includes('signature')) return true;
  if (normalized.includes('cookie') || normalized.includes('credential')) return true;
  if (normalized.includes('secret') || normalized.includes('password')) return true;
  if (normalized.includes('authorization') || normalized.includes('query')) return true;
  // An invitation's stable record id is needed for revocation; it is not the
  // invitation link, code or token and carries no access capability by itself.
  if (normalized === 'inviteid') return false;
  if (normalized.includes('invite') || normalized.includes('invitation')) return true;
  return normalized === 'apikey' || normalized === 'accesskey' ||
    normalized === 'sessionkey' || normalized === 'privatekey' ||
    normalized === 'idempotencykey';
}

function visitError(error, options, visit) {
  const output = {
    name: redactText(typeof error.name === 'string' ? error.name : 'Error'),
    message: redactText(typeof error.message === 'string' ? error.message : ''),
  };
  for (const key of ['code', 'requestId', 'auditId', 'providerCode', 'retryAfterMs', 'candidates', 'coverage']) {
    try {
      if (error[key] === undefined) continue;
      if (key === 'code') {
        output[key] = options.preserveErrorCodes === true && ERROR_CODE_VALUES.includes(error[key])
          ? error[key]
          : REDACTED;
      } else {
        output[key] = visit(error[key], key, 0);
      }
    } catch {
      output[key] = '[UNREADABLE]';
    }
  }
  return output;
}

/**
 * Recursively copy a value while redacting URLs, credentials, invitation links,
 * local paths, cookies and secret-bearing field names. Cycles and hostile
 * getters become inert markers; arbitrary toJSON methods are never executed.
 *
 * `preserveErrorCodes` is intended for CloudError serialization. It preserves
 * only known stable error codes in a field named exactly `code`.
 */
export function redactSensitive(value, options = {}) {
  const preserveErrorCodes = options.preserveErrorCodes === true;
  const maximumDepth = Number.isSafeInteger(options.maximumDepth) && options.maximumDepth >= 0
    ? options.maximumDepth
    : 32;
  const seen = new WeakSet();

  function visit(current, key = '', depth = 0) {
    if (current === null) return null;
    if (typeof current === 'string') return redactText(current);
    if (typeof current === 'number') return Number.isFinite(current) ? current : String(current);
    if (typeof current === 'boolean') return current;
    if (typeof current === 'undefined') return undefined;
    if (typeof current === 'bigint') return String(current);
    if (typeof current === 'function') return '[UNSUPPORTED_FUNCTION]';
    if (typeof current === 'symbol') return '[UNSUPPORTED_SYMBOL]';
    if (depth > maximumDepth) return '[TRUNCATED]';
    if (seen.has(current)) return '[CIRCULAR]';

    if (current instanceof Date) {
      const time = current.getTime();
      return Number.isFinite(time) ? current.toISOString() : null;
    }
    if (current instanceof Error) return visitError(current, options, visit);

    seen.add(current);
    try {
      if (Array.isArray(current)) {
        return current.map((item) => visit(item, '', depth + 1));
      }

      const output = {};
      for (const childKey of Object.keys(current)) {
        if (childKey === '__proto__' || childKey === 'prototype' || childKey === 'constructor') continue;
        if (isSensitiveKey(childKey)) {
          if (preserveErrorCodes && childKey === 'code' && ERROR_CODE_VALUES.includes(current[childKey])) {
            output[childKey] = current[childKey];
          } else {
            output[childKey] = REDACTED;
          }
          continue;
        }
        try {
          output[childKey] = visit(current[childKey], childKey, depth + 1);
        } catch {
          output[childKey] = '[UNREADABLE]';
        }
      }
      return output;
    } finally {
      seen.delete(current);
    }
  }

  return visit(value);
}

/** Alias emphasizing that the helper is suitable for audit/log snapshots. */
export const sanitizeForLog = redactSensitive;
