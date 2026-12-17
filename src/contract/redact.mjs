/**
 * URL / credential scrubbing for anything that leaves the process.
 *
 * The three regex families the legacy audit used for *refusing* a value
 * (`audit.mjs:20-22`) are reused here for *rewriting* a value, so an error
 * message can never carry a signed URL or an inline token into a UI.
 */

export const REDACTED = '[REDACTED]';
export const REDACTED_URL = '[REDACTED_URL]';

const URL_PATTERN = /\b(?:https?|wss?|ftp):\/\/[^\s<>"'`\\]+/giu;
const PROTOCOL_RELATIVE_URL_PATTERN = /(^|[\s=(["'])\/\/[^\s<>"'`\\]+/giu;
const BARE_WPS_URL_PATTERN = /\b(?:[a-z0-9-]+\.)*(?:kdocs\.cn|wps\.cn|wps\.com)(?:\/[^\s<>"'`\\]*)?/giu;
const SECRET_ASSIGNMENT_PATTERN = /((?:["']?)\b[a-z0-9_.-]*(?:token|signature|cookie|secret|password|authorization|query|code)[a-z0-9_.-]*\b(?:["']?)\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&]+)/giu;

/** Remove URLs and inline credential assignments from free text. */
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

/** Classify object keys that must not enter a cloud return or a log line. */
export function isSensitiveKey(key) {
  const normalized = String(key).replace(/[^a-z0-9]/giu, '').toLowerCase();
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
  // An invitation's record id is needed for revocation; it is not the link, the
  // code or the token, so it stays readable — but the audit still hashes it
  // (`audit.mjs` `resourceId` combination, §8.3 R6).
  if (normalized === 'inviteid') return false;
  if (normalized.includes('invite') || normalized.includes('invitation')) return true;
  return normalized === 'apikey' || normalized === 'accesskey'
    || normalized === 'sessionkey' || normalized === 'privatekey'
    || normalized === 'idempotencykey';
}
