import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CLOUD_GRANTS_FILENAME,
  CloudGrantStore,
  GRANT_PATCH_KEYS,
  NEEDS_ACCOUNT_CONFIRMATION,
  cloudResourceEquals,
  evaluateServiceGrant,
  normalizeCloudResource,
  normalizeServiceGrant,
} from '../src/cloud/grants.mjs';
import { tempDir, removeDir } from './helpers.mjs';

const SUBJECT_A = Object.freeze({ providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1 });

function draft(overrides = {}) {
  return {
    callerId: 'iface:test',
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: -2, recursive: false }],
    enabled: true,
    ...overrides,
  };
}

function request(overrides = {}) {
  return {
    callerId: 'iface:test',
    providerId: 'bot-1',
    cloudSubject: 'u-alpha',
    accountEpoch: 1,
    revision: 1,
    action: 'drive.read',
    resource: { kind: 'drive-root', parentId: '-2', recursive: false },
    ...overrides,
  };
}

async function store(t, prefix = 'grants-') {
  const dir = await tempDir(prefix);
  t.after(() => removeDir(dir));
  const grants = new CloudGrantStore({ dataDir: dir });
  await grants.load();
  return { dir, grants };
}

test('createGrant takes its identity from the connection layer', async (t) => {
  const { grants } = await store(t);
  const grant = await grants.createGrant(draft(), SUBJECT_A);
  assert.equal(grant.cloudSubject, 'u-alpha');
  assert.equal(grant.accountEpoch, 1);
  assert.equal(grant.providerId, 'bot-1');
  assert.equal(grant.botId, 'bot-1', 'botId stays as the deprecated alias of providerId');
  assert.equal(grant.migrationState, null);
  assert.equal(grant.enabled, true);
  assert.equal(grants.getGrant(grant.grantId).cloudSubject, 'u-alpha');
});

test('a caller cannot assign the account subject (forging fails loudly)', async (t) => {
  const { grants } = await store(t);
  await assert.rejects(
    () => grants.createGrant(draft({ cloudSubject: 'u-attacker' }), SUBJECT_A),
    (error) => error.code === 'ecpan-cloud-grant-identity-immutable' && error.reason === 'cloud-subject',
  );
});

test('a caller cannot assign the account epoch', async (t) => {
  const { grants } = await store(t);
  await assert.rejects(
    () => grants.createGrant(draft({ accountEpoch: 99 }), SUBJECT_A),
    (error) => error.code === 'ecpan-cloud-grant-identity-immutable' && error.reason === 'account-epoch',
  );
  // The legacy spelling is refused the same way: it would otherwise be a way to
  // write an epoch without the connection layer.
  await assert.rejects(
    () => grants.createGrant(draft({ accountGeneration: 99 }), SUBJECT_A),
    (error) => error.code === 'ecpan-cloud-grant-identity-immutable',
  );
});

test('a Grant cannot be created without a connection subject', async (t) => {
  const { grants } = await store(t);
  await assert.rejects(() => grants.createGrant(draft(), {}), (error) => error.code === 'INVALID_GRANT');
  await assert.rejects(
    () => grants.createGrant(draft(), { providerId: 'bot-1', cloudSubject: 'u-alpha' }),
    (error) => error.code === 'INVALID_GRANT',
  );
});

test('the updateGrant patch whitelist is exactly scopes/resources/expiry/enabled', async () => {
  assert.deepEqual([...GRANT_PATCH_KEYS].sort(),
    ['enabled', 'expiresAt', 'expiry', 'notBefore', 'resources', 'scopes']);
});

for (const [field, value] of [
  ['cloudSubject', 'u-beta'],
  ['accountEpoch', 7],
  ['accountGeneration', 7],
  ['providerId', 'bot-2'],
  ['botId', 'bot-2'],
  ['callerId', 'iface:other'],
  ['grantId', 'grant_other'],
  ['revision', 99],
]) {
  test(`updateGrant refuses to rewrite identity field ${field}`, async (t) => {
    const { grants } = await store(t, `grants-patch-${field}-`);
    const grant = await grants.createGrant(draft(), SUBJECT_A);
    await assert.rejects(
      () => grants.updateGrant(grant.grantId, { [field]: value }, { expectedRevision: 1 }),
      (error) => error.code === 'ecpan-cloud-grant-identity-immutable',
    );
    const stored = grants.getGrant(grant.grantId);
    assert.equal(stored.revision, 1, 'a refused patch must not bump the revision');
    assert.equal(stored.enabled, true);
  });
}

test('updateGrant accepts the whitelisted fields and bumps the revision', async (t) => {
  const { grants } = await store(t, 'grants-accept-');
  const grant = await grants.createGrant(draft(), SUBJECT_A);
  const updated = await grants.updateGrant(grant.grantId, {
    scopes: ['drive.read', 'knowledge.read'],
    notBefore: '2026-12-14T00:00:00.000Z',
    expiresAt: '2027-12-14T00:00:00.000Z',
  }, { expectedRevision: 1 });
  assert.deepEqual(updated.scopes, ['drive.read', 'knowledge.read']);
  assert.equal(updated.revision, 2);
  assert.equal(updated.cloudSubject, 'u-alpha');
  assert.equal(updated.accountEpoch, 1);
});

test('updateGrant rejects a stale expectedRevision', async (t) => {
  const { grants } = await store(t, 'grants-revision-');
  const grant = await grants.createGrant(draft(), SUBJECT_A);
  await grants.updateGrant(grant.grantId, { enabled: true }, { expectedRevision: 1 });
  await assert.rejects(
    () => grants.updateGrant(grant.grantId, { enabled: true }, { expectedRevision: 1 }),
    (error) => error.code === 'GRANT_REVISION_MISMATCH',
  );
});

test('a revoked Grant is denied immediately', async (t) => {
  const { grants } = await store(t, 'grants-revoke-');
  const grant = await grants.createGrant(draft(), SUBJECT_A);
  await grants.revokeGrant(grant.grantId, { expectedRevision: 1 });
  assert.equal(grants.evaluate(grant.grantId, request()).code, 'GRANT_DISABLED');
  assert.throws(
    () => grants.authorize(grant.grantId, request()),
    (error) => error.code === 'GRANT_DISABLED',
  );
});

test('A→B→A must report GRANT_ACCOUNT_CHANGED, not "a different epoch value"', async (t) => {
  const { grants } = await store(t, 'grants-aba-');
  const grant = await grants.createGrant(draft(), SUBJECT_A);

  // B is signed in: the epoch moved to 2 and the subject changed.
  const underB = grants.evaluate(grant.grantId, request({
    cloudSubject: 'u-beta', accountEpoch: 2, revision: 1,
  }));
  assert.equal(underB.code, 'GRANT_ACCOUNT_CHANGED');
  assert.equal(underB.reason, 'cloud-subject-changed');

  // Back to A: the *subject* matches the Grant again, but the epoch is 3.
  const backToA = grants.evaluate(grant.grantId, request({
    cloudSubject: 'u-alpha', accountEpoch: 3, revision: 1,
  }));
  assert.equal(backToA.code, 'GRANT_ACCOUNT_CHANGED');
  assert.equal(backToA.reason, 'account-epoch-changed',
    'the judgement is the code, and the reason says the epoch moved, not the account');
  // The old Grant is denied even though its subject is the signed-in one again:
  // that is the D8 invariant, and a per-account-keyed epoch would fail it.
  assert.throws(
    () => grants.authorize(grant.grantId, request({ cloudSubject: 'u-alpha', accountEpoch: 3, revision: 1 })),
    (error) => error.code === 'GRANT_ACCOUNT_CHANGED',
  );
  // Still valid for the exact epoch it was issued under.
  assert.equal(grants.evaluate(grant.grantId, request()).allowed, true);
});

test('a Grant for another provider binding is refused by provider, not by scope', async (t) => {
  const { grants } = await store(t, 'grants-provider-');
  const grant = await grants.createGrant(draft(), SUBJECT_A);
  assert.equal(grants.evaluate(grant.grantId, request({ providerId: 'bot-2' })).code, 'GRANT_PROVIDER_MISMATCH');
  assert.equal(grants.evaluate(grant.grantId, request({ callerId: 'iface:other' })).code, 'GRANT_CALLER_MISMATCH');
});

test('wildcards and URLs are refused in scopes and resources', async (t) => {
  const { grants } = await store(t, 'grants-wildcard-');
  await assert.rejects(() => grants.createGrant(draft({ scopes: ['drive.*'] }), SUBJECT_A),
    (error) => error.code === 'INVALID_GRANT');
  await assert.rejects(
    () => grants.createGrant(draft({ resources: [{ kind: 'drive-root', parentId: 'https://evil.example/x' }] }), SUBJECT_A),
    (error) => error.code === 'INVALID_GRANT',
  );
  await assert.rejects(
    () => grants.createGrant(draft({ resources: [{ kind: 'drive-root', parentId: '*', recursive: false }] }), SUBJECT_A),
    (error) => error.code === 'INVALID_GRANT',
  );
});

test('resource matching is exact: recursive and non-recursive roots never merge', async (t) => {
  const { grants } = await store(t, 'grants-exact-');
  const grant = await grants.createGrant(draft({
    resources: [{ kind: 'drive-root', parentId: 42, recursive: false }],
  }), SUBJECT_A);
  const same = request({ resource: { kind: 'drive-root', parentId: '42', recursive: false } });
  assert.equal(grants.evaluate(grant.grantId, same).allowed, true);
  // C4: the same folder with recursion is a different resource.
  assert.equal(grants.evaluate(grant.grantId, request({
    resource: { kind: 'drive-root', parentId: '42', recursive: true },
  })).code, 'RESOURCE_NOT_GRANTED');
  // C3: a different folder is a different resource.
  assert.equal(grants.evaluate(grant.grantId, request({
    resource: { kind: 'drive-root', parentId: '43', recursive: false },
  })).code, 'RESOURCE_NOT_GRANTED');
  assert.equal(cloudResourceEquals(
    { kind: 'drive-root', parentId: '42', recursive: false },
    { kind: 'drive-root', parentId: '42', recursive: false },
  ), true);
});

test('expiresAt and notBefore are validated as a pair and enforced', async (t) => {
  const { grants } = await store(t, 'grants-window-');
  await assert.rejects(() => grants.createGrant(draft({
    notBefore: '2027-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:00:00.000Z',
  }), SUBJECT_A), (error) => error.code === 'INVALID_GRANT');

  const expired = await grants.createGrant(draft({
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  }), SUBJECT_A);
  assert.equal(grants.evaluate(expired.grantId, request({ revision: 1 })).code, 'GRANT_EXPIRED');

  const future = await grants.createGrant(draft({
    notBefore: new Date(Date.now() + 3_600_000).toISOString(),
  }), SUBJECT_A);
  assert.equal(grants.evaluate(future.grantId, request({ revision: 1 })).code, 'GRANT_NOT_ACTIVE');
});

test('evaluateServiceGrant denies a Grant with no cloudSubject even if it says enabled', () => {
  const legacy = normalizeServiceGrant({
    grantId: 'grant_legacy',
    callerId: 'iface:test',
    botId: 'bot-1',
    accountGeneration: 4,
    scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
    revision: 1,
    enabled: true,
  });
  assert.equal(legacy.cloudSubject, null);
  assert.equal(legacy.enabled, false, 'a Grant without an account owner can never be enabled');
  assert.equal(legacy.migrationState, NEEDS_ACCOUNT_CONFIRMATION);
  assert.equal(legacy.providerId, 'bot-1');
  assert.equal(legacy.accountEpoch, 4);
  const decision = evaluateServiceGrant(legacy, request());
  assert.equal(decision.code, 'GRANT_DISABLED');
  assert.equal(decision.reason, 'needs-account-confirmation');
});

test('a legacy grants.json is downgraded in memory and on disk, never backfilled', async (t) => {
  const dir = await tempDir('grants-legacy-');
  t.after(() => removeDir(dir));
  const legacyDocument = {
    version: 1,
    grants: [{
      grantId: 'grant_old',
      callerId: 'iface:legacy',
      botId: 'bot-1',
      scopes: ['drive.read'],
      resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
      revision: 3,
      expiresAt: null,
      notBefore: null,
      accountGeneration: 4,
      enabled: true,
    }],
  };
  await writeFile(join(dir, CLOUD_GRANTS_FILENAME), `${JSON.stringify(legacyDocument, null, 2)}\n`, 'utf8');

  const grants = new CloudGrantStore({ dataDir: dir });
  await grants.load();
  const [loaded] = grants.listGrants();
  assert.equal(loaded.grantId, 'grant_old');
  assert.equal(loaded.enabled, false, 'D7: a migrated Grant starts disabled');
  assert.equal(loaded.migrationState, NEEDS_ACCOUNT_CONFIRMATION);
  assert.equal(loaded.cloudSubject, null, 'D7: the current account must not be written into an old Grant');

  const persisted = JSON.parse(await readFile(join(dir, CLOUD_GRANTS_FILENAME), 'utf8'));
  assert.equal(persisted.version, 2, 'the downgrade is durable, not just in memory');
  assert.equal(persisted.grants[0].enabled, false);
  assert.equal(persisted.grants[0].cloudSubject, null);
  assert.equal(persisted.grants[0].migrationState, NEEDS_ACCOUNT_CONFIRMATION);

  // And the old Grant cannot be switched back on through a normal patch.
  await assert.rejects(
    () => grants.updateGrant('grant_old', { enabled: true }, { expectedRevision: 3 }),
    (error) => error.code === 'ecpan-cloud-grant-identity-immutable' && error.reason === 'confirmation-required',
  );
});

test('confirmAccount is the only path from a migrated Grant to an enabled one', async (t) => {
  const dir = await tempDir('grants-confirm-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, CLOUD_GRANTS_FILENAME), `${JSON.stringify({
    version: 1,
    grants: [{
      grantId: 'grant_old',
      callerId: 'iface:legacy',
      botId: 'bot-1',
      scopes: ['drive.read'],
      resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
      revision: 1,
      accountGeneration: 1,
      enabled: true,
    }],
  })}\n`, 'utf8');
  const grants = new CloudGrantStore({ dataDir: dir });
  await grants.load();

  const confirmed = await grants.confirmAccount('grant_old', SUBJECT_A, { expectedRevision: 1 });
  assert.equal(confirmed.enabled, true);
  assert.equal(confirmed.cloudSubject, 'u-alpha');
  assert.equal(confirmed.accountEpoch, 1);
  assert.equal(confirmed.migrationState, null);
  assert.equal(grants.evaluate('grant_old', request({
    callerId: 'iface:legacy', revision: 2,
  })).allowed, true);

  // A confirmed Grant can never be moved to another account.
  await assert.rejects(
    () => grants.confirmAccount('grant_old', { providerId: 'bot-1', cloudSubject: 'u-beta', accountEpoch: 2 }),
    (error) => error.code === 'ecpan-cloud-grant-identity-immutable' && error.reason === 'account-rebind-forbidden',
  );
});

test('confirmAccount never moves a bound Grant to another provider binding (D1)', async (t) => {
  const { grants } = await store(t, 'grants-d1-bound-');
  // Coordinator regression ①: created under bot-2, confirmed through bot-1.
  const grant = await grants.createGrant(draft(), { ...SUBJECT_A, providerId: 'bot-2' });
  assert.equal(grant.enabled, true, 'the Grant starts enabled');
  // Same account, different connector record: this used to rewrite providerId
  // silently, which no audit line could ever show.
  await assert.rejects(
    () => grants.confirmAccount(grant.grantId, {
      providerId: 'bot-2', cloudSubject: 'u-alpha', accountEpoch: 1,
    }, { expectedRevision: 1 }).then(() => grants.confirmAccount(grant.grantId, {
      providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1,
    }, { expectedRevision: 1 })),
    (error) => error.code === 'GRANT_PROVIDER_IMMUTABLE'
      && error.reason === 'provider-rebind-forbidden',
  );
  const stored = grants.getGrant(grant.grantId);
  assert.equal(stored.providerId, 'bot-2', 'the provider binding is untouched');
  assert.equal(stored.enabled, true, 'a refused confirmation must not disable the Grant');
  assert.equal(stored.revision, 1, 'a refused confirmation must not bump the revision');
  // Even asking for the mapping explicitly must not move a bound Grant.
  await assert.rejects(
    () => grants.confirmAccount(grant.grantId, {
      providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 1,
    }, { expectedRevision: 1, allowProviderMapping: true }),
    (error) => error.reason === 'provider-rebind-forbidden',
  );
});

test('confirming twice for the same binding is idempotent (no write, no epoch rewrite)', async (t) => {
  const { grants } = await store(t, 'grants-idempotent-');
  const grant = await grants.createGrant(draft(), SUBJECT_A);
  // Already bound, enabled and on the same epoch: confirming changes nothing at all.
  const noop = await grants.confirmAccount(grant.grantId, SUBJECT_A, { expectedRevision: 1 });
  assert.equal(noop.revision, 1, 'a no-op confirmation must not bump the revision');
  assert.equal(noop.accountEpoch, 1);
  assert.equal(noop.enabled, true);

  // After a disable, confirming re-enables it exactly once…
  await grants.revokeGrant(grant.grantId, { expectedRevision: 1 });
  const reEnabled = await grants.confirmAccount(grant.grantId, SUBJECT_A, { expectedRevision: 2 });
  assert.equal(reEnabled.enabled, true);
  assert.equal(reEnabled.revision, 3);
  assert.equal(reEnabled.accountEpoch, 1, 'the epoch is carried over, never rewritten');
  // …and the repeat is a no-op again.
  const repeat = await grants.confirmAccount(grant.grantId, SUBJECT_A);
  assert.equal(repeat.revision, 3, 'a repeat confirmation must not bump the revision');
  assert.equal(repeat.accountEpoch, 1);
});

test('a bound Grant cannot be re-confirmed onto a newer epoch (A→B→A revival)', async (t) => {
  const { grants } = await store(t, 'grants-revive-');
  const grant = await grants.createGrant(draft(), SUBJECT_A);
  await assert.rejects(
    () => grants.confirmAccount(grant.grantId, {
      providerId: 'bot-1', cloudSubject: 'u-alpha', accountEpoch: 3,
    }),
    (error) => error.code === 'GRANT_ACCOUNT_CHANGED' && error.reason === 'account-epoch-changed',
  );
  assert.equal(grants.getGrant(grant.grantId).accountEpoch, 1);
});

test('a legacy Grant may only be mapped to another provider binding on explicit request', async (t) => {
  const dir = await tempDir('grants-d1-legacy-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, CLOUD_GRANTS_FILENAME), `${JSON.stringify({
    version: 1,
    grants: [{
      grantId: 'grant_old',
      callerId: 'iface:legacy',
      botId: 'ecpan_7deaa123',
      scopes: ['drive.read'],
      resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
      revision: 1,
      accountGeneration: 1,
      enabled: true,
    }],
  })}\n`, 'utf8');
  const grants = new CloudGrantStore({ dataDir: dir });
  await grants.load();
  assert.equal(grants.getGrant('grant_old').providerId, 'ecpan_7deaa123');

  // The P4 cutover (ecpan_<hash> -> bot-<hex>) is a visible decision, not a default.
  await assert.rejects(
    () => grants.confirmAccount('grant_old', SUBJECT_A, { expectedRevision: 1 }),
    (error) => error.code === 'GRANT_PROVIDER_IMMUTABLE'
      && error.reason === 'provider-mapping-required',
  );
  assert.equal(grants.getGrant('grant_old').providerId, 'ecpan_7deaa123');

  const confirmed = await grants.confirmAccount('grant_old', SUBJECT_A, {
    expectedRevision: 1, allowProviderMapping: true,
  });
  assert.equal(confirmed.providerId, 'bot-1');
  assert.equal(confirmed.cloudSubject, 'u-alpha');
  assert.equal(confirmed.enabled, true);
});

test('normalizeCloudResource and normalizeServiceGrant reject unsupported shapes', async (t) => {
  assert.equal(normalizeCloudResource({ kind: 'drive-root', parentId: 1, recursive: false }).parentId, '1');
  assert.throws(() => normalizeCloudResource({ kind: 'team-space', id: 'x' }), /resource.kind/iu);
  assert.throws(() => normalizeCloudResource({ kind: 'drive-root', parentId: 1, extra: true }), /unsupported field/iu);
  const { grants } = await store(t, 'grants-shape-');
  await assert.rejects(() => grants.createGrant(draft({ scopes: [] }), SUBJECT_A),
    (error) => error.code === 'INVALID_GRANT');
  await assert.rejects(() => grants.createGrant(draft({ resources: [] }), SUBJECT_A),
    (error) => error.code === 'INVALID_GRANT');
});

test('a damaged grants.json is reported as corrupt instead of empty', async (t) => {
  const dir = await tempDir('grants-corrupt-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, CLOUD_GRANTS_FILENAME), JSON.stringify({ version: 9, grants: 'nope' }), 'utf8');
  const grants = new CloudGrantStore({ dataDir: dir });
  await assert.rejects(() => grants.load(), (error) => error.code === 'ecpan-cloud-grant-store-corrupt');
});

/**
 * `group-disk` is a cloud-disk group space (`diskType: 2`), NOT an IM group
 * (`group-space`, chat ids `g<id>`) and NOT the personal drive (`diskType: 1`).
 * The three are separate id namespaces that all look numeric, so the only safe
 * representation is a distinct `kind` with a strictly validated body.
 */
const GROUP_DISK = '750780';
const GROUP_DISK_DIR = 'c45d0c8f9a2b4e6d8f0a1b2c3d4e5f60';

test('a group-disk resource keeps its space id, its optional directory and diskType 2', () => {
  const root = normalizeCloudResource({ kind: 'group-disk', groupId: GROUP_DISK, diskType: 2 });
  assert.deepEqual({ ...root }, { kind: 'group-disk', groupId: GROUP_DISK, diskType: 2 });
  assert.equal(Object.isFrozen(root), true);
  // "The space root" is expressed by OMITTING dirId, never by writing null: Grant
  // dedupe is JSON.stringify and matching is key-by-key, so two spellings of one
  // concept would make a Grant and a request for the same root miss each other.
  assert.equal(Object.hasOwn(root, 'dirId'), false);

  // A numeric space id out of the provider payload normalizes to the same resource.
  const numeric = normalizeCloudResource({ kind: 'group-disk', groupId: 750780, diskType: 2 });
  assert.equal(numeric.groupId, GROUP_DISK);
  assert.equal(cloudResourceEquals(root, numeric), true);

  const directory = normalizeCloudResource({
    kind: 'group-disk', groupId: GROUP_DISK, dirId: GROUP_DISK_DIR, diskType: 2,
  });
  assert.equal(directory.dirId, GROUP_DISK_DIR);
  assert.equal(directory.diskType, 2);
  assert.equal(Object.isFrozen(directory), true);
  // C4 in the group-disk namespace: the root and one of its directories are different
  // resources, so a Grant on the root never silently covers a directory Grant.
  assert.equal(cloudResourceEquals(root, directory), false,
    'the space root is not the same resource as a directory inside it');
  assert.equal(cloudResourceEquals(directory, { ...directory }), true);
  // `'0'` is the IM group-space spelling of "root"; here only an absent `dirId` is
  // the root, so `'0'` must stay a (bogus) directory id and never equal the root.
  assert.equal(cloudResourceEquals(root, normalizeCloudResource({
    kind: 'group-disk', groupId: GROUP_DISK, dirId: '0', diskType: 2,
  })), false, "the root is 'dirId absent', not dirId '0'");
});

test('a group-disk resource is refused without a space id, another diskType or a wrong-shaped id', () => {
  const refused = (resource, why) => assert.throws(
    () => normalizeCloudResource(resource),
    (error) => error.code === 'INVALID_GRANT',
    why,
  );
  refused({ kind: 'group-disk', diskType: 2 }, 'groupId is required');
  refused({ kind: 'group-disk', groupId: '', diskType: 2 }, 'an empty groupId is not a space');
  refused({ kind: 'group-disk', groupId: '75078O', diskType: 2 }, 'letter O is not a digit');
  refused({ kind: 'group-disk', groupId: 'g750780', diskType: 2 },
    'the IM chat spelling must not be coerced into a disk space id');
  refused({ kind: 'group-disk', groupId: '-2', diskType: 2 },
    'the personal-root sentinel is not a space root (P0: it returns findParentFolderNotExisted)');
  refused({ kind: 'group-disk', groupId: '1'.repeat(33), diskType: 2 }, 'at most 32 digits');
  refused({ kind: 'group-disk', groupId: GROUP_DISK }, 'diskType is required and never defaulted');
  refused({ kind: 'group-disk', groupId: GROUP_DISK, diskType: 1 },
    'diskType 1 is the personal drive, a different data plane');
  refused({ kind: 'group-disk', groupId: GROUP_DISK, diskType: '2' }, 'the string "2" is not 2');
  refused({ kind: 'group-disk', groupId: GROUP_DISK, dirId: 12345, diskType: 2 },
    'dirId is an appFileId string; a number would be some other id shape');
  refused({ kind: 'group-disk', groupId: GROUP_DISK, dirId: null, diskType: 2 },
    'null is not a synonym for "the root"; that spelling does not exist');
  refused({ kind: 'group-disk', groupId: GROUP_DISK, dirId: '', diskType: 2 }, 'an empty dirId is not a directory');
  refused({ kind: 'group-disk', groupId: GROUP_DISK, diskType: 2, recursive: true },
    'an unknown key is not silently dropped');

  // A directory-only shape is still not a space: the space id is the identity.
  assert.throws(() => normalizeCloudResource({ kind: 'group-disk', dirId: GROUP_DISK_DIR, diskType: 2 }),
    (error) => error.code === 'INVALID_GRANT');
});

test('a Grant can carry a group-disk resource and matches it exactly', async (t) => {
  const { grants } = await store(t, 'grants-group-disk-');
  const grant = await grants.createGrant(draft({
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-disk', groupId: GROUP_DISK, diskType: 2 }],
  }), SUBJECT_A);
  assert.equal(grant.resources[0].kind, 'group-disk');
  assert.equal(grant.resources[0].groupId, GROUP_DISK);
  assert.equal(Object.hasOwn(grant.resources[0], 'dirId'), false);

  const evaluate = (resource) => grants.evaluate(grant.grantId, request({
    action: 'knowledge.read', resource,
  }));
  assert.equal(evaluate({ kind: 'group-disk', groupId: GROUP_DISK, diskType: 2 }).allowed, true);
  // The key is absent in both Grant and request, so a caller that echoes the
  // normalized resource back still matches.
  assert.equal(evaluate({ ...grant.resources[0] }).allowed, true);
  // …but a directory inside the space is a different resource (no subtree matching).
  assert.equal(evaluate({ kind: 'group-disk', groupId: GROUP_DISK, dirId: GROUP_DISK_DIR, diskType: 2 }).code,
    'RESOURCE_NOT_GRANTED');
  // Another space is another resource, and diskType 1 is not this kind at all.
  assert.equal(evaluate({ kind: 'group-disk', groupId: '750076', diskType: 2 }).code, 'RESOURCE_NOT_GRANTED');
  assert.equal(evaluate({ kind: 'group-disk', groupId: GROUP_DISK, diskType: 1 }).code, 'INVALID_REQUEST');
});
