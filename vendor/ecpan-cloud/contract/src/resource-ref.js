import {
  assert,
  assertAllowedKeys,
  assertPlainObject,
  normalizeIdentifier,
} from './internal.js';

const RESOURCE_KEYS = ['kind', 'id', 'parentId', 'groupId', 'dirId'];

/**
 * A URL-free structured cloud resource reference.
 * @example { kind: 'group-file', id: 'f-1', groupId: 'g-1', dirId: 'd-1' }
 */
export function createResourceRef(input) {
  assertPlainObject(input, 'resource');
  assertAllowedKeys(input, RESOURCE_KEYS, 'resource');
  const kind = normalizeIdentifier(input.kind, 'resource.kind', { maximum: 64 });
  assert(/^[a-z][a-z0-9-]{0,63}$/.test(kind), 'resource.kind must be lower kebab-case.');
  const output = {
    kind,
    id: normalizeIdentifier(input.id, 'resource.id', { maximum: 512 }),
  };
  for (const key of ['parentId', 'groupId', 'dirId']) {
    if (input[key] !== undefined) output[key] = normalizeIdentifier(input[key], `resource.${key}`, { maximum: 512 });
  }
  return Object.freeze(output);
}

/** Return true or throw CloudError(INVALID_ARGUMENT). */
export function validateResourceRef(input) {
  createResourceRef(input);
  return true;
}
