import { posix, win32 } from 'node:path';
import { CloudError } from './errors.js';
import { codePointLength, isPlainObject, isUuid } from './primitives.js';
import { containsSensitiveText, isSensitiveKey } from './redact.js';

/** @returns {never} */
export function fail(message, options) {
  throw new CloudError('INVALID_ARGUMENT', message, options);
}

export function assert(condition, message) {
  if (!condition) fail(message);
}

export function assertPlainObject(value, field) {
  assert(isPlainObject(value), `${field} must be a plain object.`);
}

export function assertAllowedKeys(value, allowed, field) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  assert(unknown.length === 0, `${field} contains unsupported field(s): ${unknown.join(', ')}.`);
}

export function normalizeUuid(value, field = 'requestId') {
  assert(isUuid(value), `${field} must be a canonical RFC 4122 UUID.`);
  return value.toLowerCase();
}

export function normalizeIdentifier(value, field, { maximum = 128, allowEmpty = false } = {}) {
  assert(typeof value === 'string', `${field} must be a string.`);
  const normalized = value.trim();
  assert(allowEmpty || normalized.length > 0, `${field} must not be empty.`);
  assert(codePointLength(normalized) <= maximum, `${field} exceeds ${maximum} characters.`);
  assert(!/[\s\x00-\x1f\x7f]/u.test(normalized), `${field} must not contain whitespace or control characters.`);
  assert(!containsSensitiveText(normalized), `${field} must not contain a URL or credential.`);
  return normalized;
}

export function normalizeText(value, field, { maximum = 1024, allowEmpty = false } = {}) {
  assert(typeof value === 'string', `${field} must be a string.`);
  const normalized = value.trim();
  assert(allowEmpty || normalized.length > 0, `${field} must not be empty.`);
  assert(codePointLength(normalized) <= maximum, `${field} exceeds ${maximum} characters.`);
  assert(!/[\x00-\x1f\x7f]/u.test(normalized), `${field} must be a single line without control characters.`);
  assert(!containsSensitiveText(normalized), `${field} must not contain a URL or credential.`);
  return normalized;
}

export function normalizeInteger(value, field, { minimum = 0, maximum = Number.MAX_SAFE_INTEGER } = {}) {
  assert(Number.isSafeInteger(value) && value >= minimum && value <= maximum,
    `${field} must be a safe integer between ${minimum} and ${maximum}.`);
  return value;
}

const ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** Require an RFC 3339 timestamp with an explicit timezone and real calendar date. */
export function normalizeIsoDate(value, field) {
  assert(typeof value === 'string', `${field} must be an RFC 3339 timestamp string.`);
  const match = ISO_PATTERN.exec(value);
  assert(match !== null, `${field} must include a valid date, seconds and timezone.`);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const daysInMonth = month >= 1 && month <= 12
    ? new Date(Date.UTC(year, month, 0)).getUTCDate()
    : 0;
  assert(day >= 1 && day <= daysInMonth && hour <= 23 && minute <= 59 && second <= 59,
    `${field} is not a real calendar date and time.`);
  if (zone !== 'Z') {
    const zoneHour = Number(zone.slice(1, 3));
    const zoneMinute = Number(zone.slice(4, 6));
    assert(zoneHour <= 23 && zoneMinute <= 59, `${field} has an invalid timezone offset.`);
  }
  const milliseconds = Date.parse(value);
  assert(Number.isFinite(milliseconds), `${field} is not a valid timestamp.`);
  return new Date(milliseconds).toISOString();
}

/** Absolute local paths are transported only inside authorized Artifact data. */
export function normalizeLocalPath(value, field = 'path') {
  assert(typeof value === 'string' && value.length > 0, `${field} must be a non-empty local path.`);
  assert(value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value), `${field} is not a valid local path.`);
  assert(!containsSensitiveText(value), `${field} must not be a URL or contain credentials.`);
  assert(!value.startsWith('\\\\'), `${field} must not be a UNC or device path.`);
  assert(posix.isAbsolute(value) || win32.isAbsolute(value), `${field} must be an absolute local path.`);
  return value;
}

/**
 * Clone JSON data and reject non-JSON values, cycles and secret-bearing content.
 * The node/depth ceilings also make validation bounded for hostile input.
 */
export function normalizeJsonData(value, field = 'data') {
  const seen = new WeakSet();
  const state = { nodes: 0 };

  function visit(current, path, depth) {
    state.nodes += 1;
    assert(state.nodes <= 100_000, `${field} exceeds the 100000-node limit.`);
    assert(depth <= 64, `${field} exceeds the 64-level nesting limit.`);

    if (current === null || typeof current === 'boolean') return current;
    if (typeof current === 'number') {
      assert(Number.isFinite(current), `${path} must contain only finite numbers.`);
      return current;
    }
    if (typeof current === 'string') {
      assert(current.length <= 1_000_000, `${path} exceeds the maximum string length.`);
      assert(!containsSensitiveText(current), `${path} must not contain a URL or inline credential.`);
      return current;
    }
    assert(typeof current === 'object', `${path} must be JSON-compatible.`);
    assert(!seen.has(current), `${path} must not contain a circular reference.`);
    assert(depth < 64, `${path} exceeds the 64-level nesting limit.`);

    seen.add(current);
    try {
      if (Array.isArray(current)) {
        return current.map((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      }
      assertPlainObject(current, path);
      const output = {};
      for (const key of Object.keys(current)) {
        assert(key !== '__proto__' && key !== 'prototype' && key !== 'constructor',
          `${path} contains an unsafe property name.`);
        assert(key.length <= 256 && !/[\x00-\x1f\x7f]/.test(key), `${path} contains an invalid property name.`);
        assert(!isSensitiveKey(key), `${path}.${key} is a sensitive field and cannot enter a cloud return.`);
        output[key] = visit(current[key], `${path}.${key}`, depth + 1);
      }
      return output;
    } finally {
      seen.delete(current);
    }
  }

  return visit(value, field, 0);
}
