import { CORE_ERROR_CODES, CoreError } from './errors.js';
import { requireObject, requireString } from './_utils.js';

function candidate(item) {
  return Object.freeze({
    id: item.id,
    name: item.name,
    ...(item.version === undefined ? {} : { version: item.version }),
    ...(item.hash === undefined ? {} : { hash: item.hash }),
  });
}

/**
 * Resolve an exact display name without ever selecting the first match.
 * Only duplicate occurrences of the same stable ID are collapsed. Equal hashes
 * do not merge different IDs and therefore cannot hide an ambiguous result.
 */
export function resolveNamedItem(items, name) {
  if (!Array.isArray(items)) throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'items must be an array');
  requireString(name, 'name', { maxLength: 1024 });
  const byId = new Map();
  for (const [index, item] of items.entries()) {
    requireObject(item, `items[${index}]`);
    requireString(item.id, `items[${index}].id`, { maxLength: 256 });
    requireString(item.name, `items[${index}].name`, { maxLength: 1024 });
    const previous = byId.get(item.id);
    if (previous && previous.name !== item.name) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `stable ID ${item.id} has conflicting names`);
    }
    if (!previous) byId.set(item.id, item);
  }
  const matches = [...byId.values()].filter((item) => item.name === name);
  if (matches.length === 0) {
    return Object.freeze({ status: 'not-found', code: CORE_ERROR_CODES.NAME_NOT_FOUND });
  }
  if (matches.length === 1) {
    return Object.freeze({ status: 'resolved', item: matches[0] });
  }
  const candidates = matches
    .map(candidate)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return Object.freeze({
    status: 'ambiguous',
    code: CORE_ERROR_CODES.AMBIGUOUS_NAME,
    candidates: Object.freeze(candidates),
  });
}

/** Resolve a name or throw NAME_NOT_FOUND / AMBIGUOUS_NAME. */
export function assertUniqueNamedItem(items, name) {
  const resolution = resolveNamedItem(items, name);
  if (resolution.status === 'resolved') return resolution.item;
  if (resolution.status === 'ambiguous') {
    throw new CoreError(CORE_ERROR_CODES.AMBIGUOUS_NAME, `multiple resources are named ${name}`, {
      details: { candidates: resolution.candidates },
    });
  }
  throw new CoreError(CORE_ERROR_CODES.NAME_NOT_FOUND, `no resource is named ${name}`);
}
