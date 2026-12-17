/** Small value helpers shared by the contract modules. */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Return true only for a canonical RFC 4122 UUID with a defined version. */
export function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** JSON-contract objects must not carry class or host-runtime prototypes. */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Deep-freeze contract-owned data, retaining object identity. */
export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

/** Count user-visible Unicode code points, rather than UTF-16 units. */
export function codePointLength(value) {
  return Array.from(value).length;
}

/** Truncate text without leaving an unpaired UTF-16 surrogate. */
export function truncateCodePoints(value, maximum) {
  const points = Array.from(value);
  return points.length <= maximum ? value : points.slice(0, maximum).join('');
}
