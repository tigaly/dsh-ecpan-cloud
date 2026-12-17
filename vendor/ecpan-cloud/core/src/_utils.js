import { CORE_ERROR_CODES, CoreError } from './errors.js';

export function fail(code, message, options) {
  throw new CoreError(code, message, options);
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function requireObject(value, name) {
  if (!isPlainObject(value)) {
    fail(CORE_ERROR_CODES.INVALID_ARGUMENT, `${name} must be a plain object`);
  }
  return value;
}

export function requireString(value, name, { maxLength = 1024, wildcard = true } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    fail(CORE_ERROR_CODES.INVALID_ARGUMENT, `${name} must be a non-empty, trimmed string`);
  }
  if (value.length > maxLength) {
    fail(CORE_ERROR_CODES.INVALID_ARGUMENT, `${name} exceeds ${maxLength} characters`);
  }
  if (!wildcard && value.includes('*')) {
    fail(CORE_ERROR_CODES.INVALID_ARGUMENT, `${name} must not contain wildcard characters`);
  }
  return value;
}

export function requireInteger(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(CORE_ERROR_CODES.INVALID_ARGUMENT, `${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

export function requireGeneration(value, name = 'accountGeneration') {
  if (typeof value === 'string') return requireString(value, name, { maxLength: 128 });
  return requireInteger(value, name, { min: 0 });
}

export function parseTimestamp(value, name) {
  const milliseconds = value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    fail(CORE_ERROR_CODES.INVALID_ARGUMENT, `${name} must be a valid date-time`);
  }
  return milliseconds;
}

export function isoTimestamp(value, name) {
  return new Date(parseTimestamp(value, name)).toISOString();
}

export function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}
