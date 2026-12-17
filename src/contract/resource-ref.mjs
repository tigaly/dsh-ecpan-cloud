import { CLOUD_RESOURCE_KINDS } from './constants.mjs';
import { assert, assertAllowedKeys, assertPlainObject, normalizeIdentifier } from './internal.mjs';

/**
 * A URL-free structured cloud resource reference.
 * @example { kind: 'group-file', id: 'f-1', groupId: 'g-1', dirId: 'd-1' }
 * @example { kind: 'group-disk', id: 'f-1', groupId: '750780', dirId: 'a1b2…', diskType: 2 }
 */
export function createResourceRef(input) {
  assertPlainObject(input, 'resource');
  assertAllowedKeys(input, ['kind', 'id', 'parentId', 'groupId', 'dirId', 'diskType'], 'resource');
  const kind = normalizeIdentifier(input.kind, 'resource.kind', { maximum: 64 });
  assert(/^[a-z][a-z0-9-]{0,63}$/u.test(kind), 'resource.kind must be lower kebab-case.');
  const output = { kind, id: normalizeIdentifier(input.id, 'resource.id', { maximum: 512 }) };
  for (const key of ['parentId', 'groupId', 'dirId']) {
    if (input[key] !== undefined) output[key] = normalizeIdentifier(input[key], `resource.${key}`, { maximum: 512 });
  }
  // A cloud-disk resource records which disk it was resolved against. It is
  // pinned to 2 ("group space") on purpose: this contract publishes no other
  // disk type, and coercing a 1 here would turn a group space into a personal
  // one by accident. Absent stays absent — a reference is not a Grant.
  if (input.diskType !== undefined) {
    assert(input.diskType === 2, 'resource.diskType must be 2 when present.');
    output.diskType = 2;
  }
  return Object.freeze(output);
}

/** The Grant resource kinds are a closed vocabulary. */
export function isGrantResourceKind(kind) {
  return CLOUD_RESOURCE_KINDS.includes(kind);
}
