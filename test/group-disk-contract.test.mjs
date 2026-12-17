import test from 'node:test';
import assert from 'node:assert/strict';

import { knowledgeRootId, knowledgeRootsFromGrant } from '../src/cloud/knowledge.mjs';
import { validateScopeResources } from '../src/cloud/scope-resources.mjs';
import { createResourceRef } from '../src/contract/resource-ref.mjs';
import { CLOUD_RESOURCE_KINDS, SCOPES } from '../src/contract/index.mjs';

/**
 * The `group-disk` seam between the authorization layer and the knowledge layer.
 *
 * `grants.mjs` decides *whether* a cloud-disk space may be read; `knowledge.mjs`
 * turns the granted resource into a `rootId`, which is what a citation, an index
 * row and an artifact lease are keyed by. Those two halves can each be green while
 * failing where they meet — a rootId that ignores `dirId` would collapse every
 * directory of a space into one root, and a rootId that ignores `groupId` would
 * merge two spaces — so the contract is asserted here in one place.
 *
 * Contract (brief #22, DESIGN §7.1 #10):
 *   root       → group-disk-<groupId>
 *   directory  → group-disk-<groupId>-<dirId>
 */

const GROUP_ID = '750780';
const DIR_ID = 'c45d0c8f9a2b4e6d8f0a1b2c3d4e5f60';

test('a group-disk space root has a rootId without a directory suffix', () => {
  const rootId = knowledgeRootId({ kind: 'group-disk', groupId: GROUP_ID, diskType: 2 });
  assert.equal(rootId, `group-disk-${GROUP_ID}`);
  // The root form must not be reachable by spelling the personal-root sentinels:
  // P0 measured both as `errors.findParentFolderNotExisted`, and a rootId built on
  // one of them would index a directory that cannot be listed.
  assert.equal(rootId, 'group-disk-750780');
  assert.notEqual(knowledgeRootId({ kind: 'group-disk', groupId: GROUP_ID, dirId: '0', diskType: 2 }),
    `group-disk-${GROUP_ID}`);
});

test('a group-disk directory has a rootId that carries both the space and the directory', () => {
  const rootId = knowledgeRootId({ kind: 'group-disk', groupId: GROUP_ID, dirId: DIR_ID, diskType: 2 });
  assert.equal(rootId, `group-disk-${GROUP_ID}-${DIR_ID}`);

  // Two directories of one space are two roots; the same directory name in two
  // spaces is also two roots. Either merge would leak one subtree's hits into the other.
  const sibling = knowledgeRootId({ kind: 'group-disk', groupId: GROUP_ID, dirId: 'a'.repeat(32), diskType: 2 });
  const sameDirOtherSpace = knowledgeRootId({ kind: 'group-disk', groupId: '750076', dirId: DIR_ID, diskType: 2 });
  assert.notEqual(rootId, sibling);
  assert.notEqual(rootId, sameDirOtherSpace);
  // A group-space (IM group) root must not collide with the disk-space namespace.
  assert.notEqual(rootId, knowledgeRootId({ kind: 'group-space', groupId: GROUP_ID, dirId: DIR_ID }));
});

test('a group-disk resource is a valid knowledge.read resource (both kind whitelists agree)', () => {
  const resource = { kind: 'group-disk', groupId: GROUP_ID, diskType: 2 };

  // If only one of the two kind whitelists in scope-resources.mjs learned the kind,
  // this would come back as RESOURCE_KIND_UNKNOWN instead of RESOURCE_SCOPE_MISMATCH.
  const decision = validateScopeResources([SCOPES.KNOWLEDGE_READ], [resource]);
  assert.equal(decision.allowed, true);
  assert.equal(decision.code, undefined);

  // The other two scopes the design names, and the one that must stay IM-only.
  assert.equal(validateScopeResources([SCOPES.DRIVE_READ], [resource]).allowed, true);
  assert.equal(validateScopeResources([SCOPES.ARTIFACTS_LEASE], [resource]).allowed, true);
  const groupsOnly = validateScopeResources([SCOPES.GROUPS_READ], [resource]);
  assert.equal(groupsOnly.code, 'SCOPE_RESOURCE_MISMATCH');
  assert.equal(validateScopeResources([SCOPES.KNOWLEDGE_READ],
    [{ kind: 'im-group', groupId: GROUP_ID }]).code, 'RESOURCE_KIND_UNKNOWN',
  'an unknown kind still fails the second whitelist');
  // …and the kind is part of the closed contract vocabulary.
  assert.equal(CLOUD_RESOURCE_KINDS.includes('group-disk'), true);
});

test('a group-disk Grant root reaches the knowledge layer with its resource intact', () => {
  const resource = createResourceRef({
    kind: 'group-disk', id: DIR_ID, groupId: GROUP_ID, dirId: DIR_ID, diskType: 2,
  });
  assert.equal(resource.diskType, 2);
  assert.equal(resource.kind, 'group-disk');
  // A reference without a disk type stays without one: a reference is not a Grant.
  const rootRef = createResourceRef({ kind: 'group-disk', id: GROUP_ID, groupId: GROUP_ID });
  assert.equal(Object.hasOwn(rootRef, 'diskType'), false);

  const roots = knowledgeRootsFromGrant({
    scopes: ['knowledge.read'],
    resources: [resource],
  });
  assert.equal(roots.length, 1);
  assert.equal(roots[0].rootId, `group-disk-${GROUP_ID}-${DIR_ID}`);
  assert.equal(roots[0].resource.dirId, DIR_ID);
  assert.equal(Object.isFrozen(roots[0]), true);
});
