import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESOURCE_KINDS,
  createCloudGrantDraft,
  normalizeCloudResource,
  normalizeCloudSnapshot,
  normalizeGrant,
  validateCloudGrantInput,
} from '../../src/client/model.mjs';
import { TYPERT_REMOTE } from '../../src/client/remote-contribution.mjs';

/**
 * The client half of the `group-disk` contract.
 *
 * The Host already accepts `{kind: 'group-disk', groupId, diskType: 2}` (a
 * **cloud-disk** group space, a different namespace from the IM `group-space`), but
 * the Client codecs did not. Two consequences, both real:
 *
 * 1. any Grant carrying that kind failed its own Client codec — `grantsCreate`
 *    drafts and every `grantsList` / `settingsGet` response were rejected as
 *    `invalid_union`, so the panel could neither create nor even *read* such a row;
 * 2. `RESOURCE_KINDS` omitting the kind made `normalizeResourceForDisplay` drop the
 *    resource from an already-fetched Grant, i.e. a silent partial Grant.
 *
 * So these cases are written against the *declared* Remote contract
 * (`TYPERT_REMOTE.descriptors`), not against a copy of the schema: a codec that is
 * declared but not reachable is the same bug as a missing one.
 *
 * The refusals are asserted by **issue path** on purpose. "It throws something" is
 * not evidence that the `group-disk` branch is strict — an unrelated missing field
 * would satisfy that too. `resources.0.groupId` / `resources.0.diskType` can only
 * come from this branch.
 */

const SPACE = '750780';
/** Mixed case on purpose: a directory id is the provider's 32-hex `appFileId`. */
const DIR = 'C45D0C8F9a1B2c3D4e5F60718293a4B5';

function descriptor(method) {
  const found = [...TYPERT_REMOTE.descriptors]
    .find((entry) => entry.namespace === 'ecpanCloud' && entry.method === method);
  assert.ok(found, `TYPERT_REMOTE must declare ecpanCloud/${method}`);
  return found;
}

function parameterCodec(method, name) {
  const parameter = descriptor(method).parameters.find((entry) => entry.name === name);
  assert.ok(parameter, `${method} must declare a ${name} parameter`);
  return parameter.codec.create();
}

const draftCodec = () => parameterCodec('grantsCreate', 'draft');
const createdGrantCodec = () => descriptor('grantsCreate').result.create();
const snapshotCodec = () => descriptor('grantsList').result.create();

/** A `grantsCreate` draft in the shape `validateCloudGrantInput` produces. */
function draft(resources) {
  return { callerId: 'plugin:test', scopes: ['knowledge.read'], resources, expiresAt: null, enabled: false };
}

/** The Grant the Host returns from `grantsCreate` for the draft above. */
function createdGrant(resource) {
  return {
    grantId: 'grant-disk', callerId: 'plugin:test', providerId: 'bot-1', botId: 'bot-1',
    cloudSubject: 'u-alpha', accountEpoch: 1, scopes: ['knowledge.read'], resources: [resource],
    revision: 1, expiresAt: null, notBefore: null, enabled: false,
    migrationState: null,
  };
}

/** The `grantsList` / `settingsGet` envelope: this is where `invalid_union` fired. */
function snapshot(grants) {
  return {
    providerId: 'bot-1',
    config: {
      providerId: 'bot-1', enabled: true,
      domains: { drive: false, groups: false, collaboration: false, knowledge: true },
      personal: { mode: 'directOnly' }, groups: { authorizedGroupIds: [] },
    },
    grants,
    account: {
      providerId: 'bot-1', botId: 'bot-1', cloudSubject: 'u-alpha', displayName: 'Account A',
      mobile: null, accountEpoch: 1, accountGeneration: 1, ready: true, error: null,
    },
  };
}

function refusalIssues(parse, value) {
  try {
    parse(value);
  } catch (error) {
    assert.equal(error?.name, 'ZodError', 'the codec must refuse with a ZodError, not fail by accident');
    return error.issues ?? [];
  }
  assert.fail(`expected the codec to refuse ${JSON.stringify(value)}`);
}

/** Refuse through a fresh `grantsCreate` draft codec (schemas are stateless). */
function draftRefusals(value) {
  return refusalIssues((candidate) => draftCodec().parse(candidate), value);
}

function assertRefusedAt(issues, path) {
  const paths = issues.map((issue) => issue.path.join('.'));
  assert.ok(paths.includes(path), `expected a rejection at ${path}, got ${JSON.stringify(paths)}`);
}

test('合法的 group-disk 草稿能穿过 grantsCreate codec 原样往返（invalid_union 的直接修复）', () => {
  // The kind must be visible to the display filter too, otherwise a fetched Grant
  // silently loses the row before any codec gets a chance to parse it.
  assert.ok(RESOURCE_KINDS.includes('group-disk'), 'RESOURCE_KINDS must mirror the Host CLOUD_RESOURCE_KINDS');

  // Space root: expressed by *omitting* dirId, never by '' or null.
  const root = normalizeCloudResource({ kind: 'group-disk', groupId: SPACE, diskType: 2 });
  assert.deepEqual(root, { kind: 'group-disk', groupId: SPACE, diskType: 2 });
  assert.equal(Object.hasOwn(root, 'dirId'), false, 'a space root must not carry a dirId key');

  // Directory: carried verbatim, case preserved (the id is the provider's appFileId).
  const inDir = normalizeCloudResource({ kind: 'group-disk', groupId: SPACE, dirId: DIR, diskType: 2 });
  assert.deepEqual(inDir, { kind: 'group-disk', groupId: SPACE, diskType: 2, dirId: DIR });
  assert.equal(inDir.dirId, DIR, 'dirId must not be lower-cased or otherwise rewritten');

  // The *other* spellings of "no directory" are refused rather than quietly treated
  // as the root: matching is key-by-key, so a `dirId: null` Grant would not match a
  // root request written by omission — the caller would be denied its own space.
  assert.throws(() => normalizeCloudResource({ kind: 'group-disk', groupId: SPACE, dirId: null, diskType: 2 }));
  assert.throws(() => normalizeCloudResource({ kind: 'group-disk', groupId: SPACE, dirId: '', diskType: 2 }));
  assertRefusedAt(draftRefusals(draft([{ kind: 'group-disk', groupId: SPACE, dirId: '', diskType: 2 }])), 'resources.0.dirId');

  // Browser-side validation (scope ↔ resource rules) accepts it, unchanged.
  const built = validateCloudGrantInput({ callerId: 'plugin:test', scopes: ['knowledge.read'], resources: [inDir] });
  assert.deepEqual(built.resources, [inDir]);

  // The draft the panel actually sends to grantsCreate.
  assert.deepEqual(draftCodec().parse(built), built, 'a valid group-disk draft must survive the draft codec');
  assert.deepEqual(draftCodec().parse(draft([root])), draft([root]), 'the space-root spelling must survive too');

  // ... and the response the Host returns, both branches of it.
  assert.deepEqual(createdGrantCodec().parse(createdGrant(inDir)), createdGrant(inDir));
  assert.deepEqual(createdGrantCodec().parse(createdGrant(root)), createdGrant(root));

  // The editor seed (edit an existing Grant) reproduces the same spelling, so
  // "open, change nothing, save" is not a silent rewrite.
  assert.deepEqual(createCloudGrantDraft(createdGrant(inDir)).resources, [inDir]);
  assert.deepEqual(createCloudGrantDraft(createdGrant(root)).resources, [root]);
  // The display path keeps it rather than filtering the row away.
  assert.deepEqual(normalizeGrant(createdGrant(inDir)).resources, [inDir]);
});

test('groupId 必须是 1–32 位纯数字：字母、g 前缀、符号与超长在 codec 与 model 两侧都被拒', () => {
  // Control first: the valid shape is accepted, so every rejection below is
  // attributable to the id and not to a broken fixture.
  assert.doesNotThrow(() => draftCodec().parse(draft([{ kind: 'group-disk', groupId: SPACE, diskType: 2 }])));

  const refused = [
    ['', 'an empty space id is not a space'],
    ['75078O', 'letter O is not a digit'],
    ['g750780', 'the g prefix belongs to the IM group-space namespace'],
    ['-2', 'a personal-space sentinel is not a group root'],
    ['7 50780', 'a blank inside the id is not a digit'],
    ['1'.repeat(33), 'at most 32 digits'],
  ];
  for (const [groupId, why] of refused) {
    const issues = draftRefusals(draft([{ kind: 'group-disk', groupId, diskType: 2 }]));
    assertRefusedAt(issues, 'resources.0.groupId');
    assert.throws(() => normalizeCloudResource({ kind: 'group-disk', groupId, diskType: 2 }),
      // `INVALID_IDENTIFIER` is the shared identifier layer refusing first (it does
      // the same for every other kind); `RESOURCE_INVALID` is this branch's own
      // digit/length rule. Either way the browser must not build the draft.
      (error) => error.code === 'RESOURCE_INVALID' || error.code === 'INVALID_IDENTIFIER',
      `normalizeCloudResource must refuse ${JSON.stringify(groupId)}: ${why}`);
  }

  // A 32-digit id is the boundary and must still be accepted on both sides.
  const longest = '9'.repeat(32);
  assert.doesNotThrow(() => draftCodec().parse(draft([{ kind: 'group-disk', groupId: longest, diskType: 2 }])));
  assert.equal(normalizeCloudResource({ kind: 'group-disk', groupId: longest, diskType: 2 }).groupId, longest);
});

test('diskType 只能是字面量 2，其它值一律拒，且未知键被 strip 而非放行', () => {
  for (const diskType of [1, '2', 0, true, null, undefined]) {
    const resource = { kind: 'group-disk', groupId: SPACE, diskType };
    const issues = draftRefusals(draft([resource]));
    assertRefusedAt(issues, 'resources.0.diskType');
    assert.throws(() => normalizeCloudResource(resource),
      (error) => error.code === 'RESOURCE_INVALID', `diskType ${JSON.stringify(diskType)} must be refused`);
  }

  // `diskType: 1` is the personal drive: it must not parse as a group space even
  // when every other field is right (this is the "widening" a number schema allowed).
  assert.ok(draftRefusals(draft([{ kind: 'group-disk', groupId: SPACE, diskType: 1 }])).length > 0);

  // A schema that admitted unknown keys (`.passthrough()`) would let a caller smuggle
  // a field past the union; this branch must behave like the rest of the file.
  const parsed = draftCodec().parse(draft([{ kind: 'group-disk', groupId: SPACE, diskType: 2, recursive: true, targetId: 'x' }]));
  assert.deepEqual(parsed.resources[0], { kind: 'group-disk', groupId: SPACE, diskType: 2 });
  assert.equal(Object.hasOwn(parsed.resources[0], 'recursive'), false);
  assert.equal(Object.hasOwn(parsed.resources[0], 'targetId'), false);
});

test('带 group-disk 的 grantsList 响应能被解析（原来 invalid_union 的那个具体场景）', () => {
  const rootResponse = snapshot([createdGrant({ kind: 'group-disk', groupId: SPACE, diskType: 2 })]);
  const dirResponse = snapshot([createdGrant({ kind: 'group-disk', groupId: SPACE, diskType: 2, dirId: DIR })]);

  // `grantsList` / `settingsGet` share the SNAPSHOT codec, so parsing is the exact
  // operation that used to throw `invalid_union` before the panel could render.
  assert.deepEqual(snapshotCodec().parse(rootResponse), rootResponse);
  assert.deepEqual(snapshotCodec().parse(dirResponse), dirResponse);
  assert.equal(snapshotCodec().parse(dirResponse).grants[0].resources[0].dirId, DIR,
    'the directory id must reach the component unchanged, not normalized away');

  // Older Grants in the same response keep parsing — adding a kind must not shift them.
  const mixed = snapshot([
    createdGrant({ kind: 'drive-root', parentId: '-2', recursive: true }),
    createdGrant({ kind: 'group-space', groupId: '750781', dirId: '0' }),
  ]);
  assert.deepEqual(snapshotCodec().parse(mixed), mixed);

  // The panel reads through `normalizeCloudSnapshot` after the codec; the row has to
  // survive that too, otherwise "parses" would still mean "invisible".
  const normalized = normalizeCloudSnapshot(snapshotCodec().parse(dirResponse));
  assert.deepEqual(normalized.grants[0].resources, [{ kind: 'group-disk', groupId: SPACE, diskType: 2, dirId: DIR }]);
});
