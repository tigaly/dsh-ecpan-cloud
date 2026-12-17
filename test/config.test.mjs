import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CLOUD_CONFIG_FILENAME,
  CloudConfigStore,
  DEFAULT_CLOUD_CONFIG,
  evaluateCloudAccess,
  normalizeCloudConfig,
} from '../src/cloud/config.mjs';
import { tempDir, removeDir } from './helpers.mjs';

test('every domain is off by default and enabling nothing denies the call', () => {
  const decision = evaluateCloudAccess(DEFAULT_CLOUD_CONFIG, {
    domain: 'drive', callKind: 'service', space: 'personal',
    actor: 'u-alpha', cloudSubject: 'u-alpha',
  });
  assert.equal(decision.code, 'CLOUD_DISABLED');
});

test('an enabled cloud with a disabled domain is refused by the domain switch', () => {
  const decision = evaluateCloudAccess({ enabled: true }, {
    domain: 'groups', callKind: 'service', space: 'group',
    resource: { kind: 'group-space', groupId: 'g1', dirId: '0' },
  });
  assert.equal(decision.code, 'DOMAIN_DISABLED');
});

test('a personal read must echo the signed-in cloud account', () => {
  const config = { enabled: true, domains: { drive: true } };
  assert.equal(evaluateCloudAccess(config, {
    domain: 'drive', callKind: 'service', space: 'personal',
    actor: 'u-someone-else', cloudSubject: 'u-alpha',
  }).code, 'PERSONAL_ACTOR_MISMATCH');
  assert.equal(evaluateCloudAccess(config, {
    domain: 'drive', callKind: 'service', space: 'personal',
    actor: 'u-alpha', cloudSubject: 'u-alpha',
  }).allowed, true);
});

test('an empty group allowlist denies every group (C9)', () => {
  const config = { enabled: true, domains: { groups: true }, groups: { authorizedGroupIds: [] } };
  const decision = evaluateCloudAccess(config, {
    domain: 'groups', callKind: 'service', space: 'group',
    resource: { kind: 'group-space', groupId: 'g1', dirId: '0' },
  });
  assert.equal(decision.code, 'GROUP_NOT_AUTHORIZED');
  assert.equal(decision.reason, 'no-authorized-groups');
  // The legacy code treated an empty list as "no extra restriction"; with no IM
  // Turn backstop that would have become "any group".
  assert.equal(evaluateCloudAccess({ ...config, groups: { authorizedGroupIds: ['g1'] } }, {
    domain: 'groups', callKind: 'service', space: 'group',
    resource: { kind: 'group-space', groupId: 'g1', dirId: '0' },
  }).allowed, true);
});

test('a group that is not on a non-empty allowlist is refused', () => {
  const decision = evaluateCloudAccess({ enabled: true, domains: { groups: true }, groups: { authorizedGroupIds: ['g1'] } }, {
    domain: 'groups', callKind: 'service', space: 'group',
    resource: { kind: 'group-space', groupId: 'g2', dirId: '0' },
  });
  assert.equal(decision.code, 'GROUP_NOT_AUTHORIZED');
  assert.equal(decision.reason, 'group-not-listed');
});

test('the IM Turn track is refused instead of downgraded to the service rules', () => {
  const decision = evaluateCloudAccess({ enabled: true, domains: { drive: true } }, {
    domain: 'drive', callKind: 'im-turn', space: 'personal',
    actor: 'u-alpha', cloudSubject: 'u-alpha',
  });
  assert.equal(decision.code, 'CAPABILITY_UNAVAILABLE');
  assert.equal(decision.reason, 'im-turn-track-not-served');
});

test('unsupported configuration keys and a non-directOnly personal mode are refused', () => {
  assert.throws(() => normalizeCloudConfig({ bogus: true }), (error) => error.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeCloudConfig({ personal: { mode: 'all' } }),
    (error) => error.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeCloudConfig({ domains: { drive: 'yes' } }),
    (error) => error.code === 'INVALID_CONFIG');
});

test('a legacy config document migrates its key from botId to providerId', async (t) => {
  const dir = await tempDir('config-legacy-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, CLOUD_CONFIG_FILENAME), `${JSON.stringify({
    version: 1,
    bots: [{
      botId: 'bot-1',
      enabled: true,
      domains: { drive: true, groups: true, collaboration: false, knowledge: true },
      personal: { mode: 'directOnly' },
      groups: { authorizedGroupIds: ['g1'] },
    }],
  }, null, 2)}\n`, 'utf8');

  const config = new CloudConfigStore({ dataDir: dir });
  await config.load();
  const loaded = config.get('bot-1');
  assert.equal(loaded.providerId, 'bot-1');
  assert.equal(loaded.enabled, true);
  // The `g` chat prefix is stripped on both sides, so `g1` and `1` are one group.
  assert.deepEqual([...loaded.groups.authorizedGroupIds], ['1']);

  const persisted = JSON.parse(await readFile(join(dir, CLOUD_CONFIG_FILENAME), 'utf8'));
  assert.equal(persisted.version, 2);
  assert.equal(persisted.providers[0].providerId, 'bot-1');
});

test('a missing config entry reads as defaults and saves under the provider key', async (t) => {
  const dir = await tempDir('config-save-');
  t.after(() => removeDir(dir));
  const config = new CloudConfigStore({ dataDir: dir });
  await config.load();
  const fallback = config.get('bot-9');
  assert.equal(fallback.enabled, false);
  assert.deepEqual([...fallback.groups.authorizedGroupIds], []);

  await config.save('bot-9', { enabled: true, domains: { drive: true } });
  const stored = config.get('bot-9');
  assert.equal(stored.enabled, true);
  assert.equal(stored.domains.drive, true);
  await assert.rejects(() => config.save('bot-9', { providerId: 'bot-8' }),
    (error) => error.code === 'INVALID_CONFIG');
});

test('a damaged config file is reported as corrupt instead of defaulting', async (t) => {
  const dir = await tempDir('config-corrupt-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, CLOUD_CONFIG_FILENAME), '{"version":1,"bots":"nope"}', 'utf8');
  const config = new CloudConfigStore({ dataDir: dir });
  await assert.rejects(() => config.load(), (error) => error.code === 'ecpan-cloud-config-store-corrupt');
});

/**
 * Cloud-disk group spaces (`kind: 'group-disk'`, `diskType: 2`) are B-type
 * resources: their ids are numeric just like IM group ids, so the allowlist is a
 * separate namespace (`groupDisks.authorizedSpaceIds`) and the two never see each
 * other. Empty means deny, exactly as for groups (C9).
 */
const GROUP_DISK_REQUEST = Object.freeze({
  domain: 'knowledge',
  callKind: 'service',
  space: 'group-disk',
  resource: Object.freeze({ kind: 'group-disk', groupId: '750780', diskType: 2 }),
});

test('a disk space on groupDisks.authorizedSpaceIds is allowed', () => {
  const config = {
    enabled: true,
    domains: { knowledge: true },
    groupDisks: { authorizedSpaceIds: ['750780'] },
  };
  const decision = evaluateCloudAccess(config, GROUP_DISK_REQUEST);
  assert.equal(decision.allowed, true);
  assert.equal(decision.code, undefined);

  // The space is derived from the resource kind as well, so a caller that only
  // passes the resource still gets the allowlist and not the personal-actor rule.
  const derived = evaluateCloudAccess(config, {
    domain: 'knowledge',
    callKind: 'service',
    resource: { kind: 'group-disk', groupId: '750780', diskType: 2 },
  });
  assert.equal(derived.allowed, true, 'a group-disk resource must not be judged as a personal read');

  // Normalization accepts the provider's numeric space id and keeps one spelling.
  assert.deepEqual([...normalizeCloudConfig(config).groupDisks.authorizedSpaceIds], ['750780']);
});

test('a disk space is refused when only the IM group allowlist carries the same id', () => {
  // The trap this test exists for: `750780` as an IM group id and `750780` as a disk
  // space id are two different resources that happen to share digits.
  const groupOnly = {
    enabled: true,
    domains: { knowledge: true },
    groups: { authorizedGroupIds: ['750780'] },
    groupDisks: { authorizedSpaceIds: [] },
  };
  const refused = evaluateCloudAccess(groupOnly, GROUP_DISK_REQUEST);
  assert.equal(refused.code, 'GROUP_NOT_AUTHORIZED');
  assert.equal(refused.reason, 'no-authorized-spaces',
    'an empty B list denies, and the A list must not stand in for it');

  const otherSpace = evaluateCloudAccess({
    ...groupOnly,
    groupDisks: { authorizedSpaceIds: ['750076'] },
  }, GROUP_DISK_REQUEST);
  assert.equal(otherSpace.code, 'GROUP_NOT_AUTHORIZED');
  assert.equal(otherSpace.reason, 'space-not-listed');
  assert.equal(otherSpace.allowed, false);

  // The mirror direction: the B list never authorizes an A-type IM group either.
  const mirror = evaluateCloudAccess({
    enabled: true,
    domains: { groups: true },
    groups: { authorizedGroupIds: [] },
    groupDisks: { authorizedSpaceIds: ['750780'] },
  }, {
    domain: 'groups',
    callKind: 'service',
    space: 'group',
    resource: { kind: 'group-space', groupId: 'g750780', dirId: '0' },
  });
  assert.equal(mirror.code, 'GROUP_NOT_AUTHORIZED');
  assert.equal(mirror.reason, 'no-authorized-groups');
});

test('a configuration without groupDisks denies every disk space instead of defaulting open', () => {
  const decision = evaluateCloudAccess({ enabled: true, domains: { knowledge: true } }, GROUP_DISK_REQUEST);
  assert.equal(decision.code, 'GROUP_NOT_AUTHORIZED');
  assert.equal(decision.reason, 'no-authorized-spaces',
    'a pre-groupDisks config reads as the empty list, which denies');

  // Both the defaults and a normalized empty config carry the key, as an empty list.
  assert.deepEqual([...DEFAULT_CLOUD_CONFIG.groupDisks.authorizedSpaceIds], []);
  assert.deepEqual([...normalizeCloudConfig({}).groupDisks.authorizedSpaceIds], []);
  // A space id that is not a space id is a configuration error, not a silent skip.
  assert.throws(() => normalizeCloudConfig({ groupDisks: { authorizedSpaceIds: 'g750780' } }),
    (error) => error.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeCloudConfig({ groupDisks: { authorizedSpaceIds: ['g750780'] } }),
    (error) => error.code === 'INVALID_CONFIG');
  assert.throws(() => normalizeCloudConfig({ groupDisks: { authorizedGroupIds: ['750780'] } }),
    (error) => error.code === 'INVALID_CONFIG');
});
