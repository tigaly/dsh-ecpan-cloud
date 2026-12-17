import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeCloudConfig, normalizeEcpanSpaceId } from '../src/client/model.mjs';

/**
 * 云盘「群组空间」白名单面（`groupDisks.authorizedSpaceIds`）的模型层断言。
 *
 * 这一面之所以要单独钉住：云盘群组空间与 IM 群是**两个命名空间**，两边 id 都是数字。
 * `src/cloud/config.mjs` 的 `space === 'group-disk'` 分支只读 `groupDisks.authorizedSpaceIds`，
 * 并明确不读 `groups.authorizedGroupIds`——共用一个列表、或对空间 id 做 `g` 前缀归一，
 * 都等于让一个 IM 群的数字碰巧授权了一个云盘空间。客户端 normalizer 以前不认识
 * `groupDisks`，面板一保存就把手改的授权整条抹掉；现在它被透传，所以必须在模型层证明
 * 「保留合法项、去重、丢弃坏行、缺省为空、两侧互不串、往返幂等」。
 */

test('云盘群组空间 id：纯数字字符串与安全整数都归一为字符串，首尾空白被 trim', () => {
  assert.equal(normalizeEcpanSpaceId('750780'), '750780');
  assert.equal(normalizeEcpanSpaceId(750780), '750780');
  assert.equal(normalizeEcpanSpaceId(' 750780 '), '750780');
});

test('云盘群组空间 id 拒绝 g 前缀、内部空白、空串、通配符与非字符串，且错误码稳定', () => {
  for (const value of ['g750780', '75 0780', '', '*', null, undefined, {}]) {
    assert.throws(
      () => normalizeEcpanSpaceId(value),
      (error) => error.code === 'INVALID_IDENTIFIER',
      `应拒绝 ${JSON.stringify(value) ?? String(value)}`,
    );
  }
  // IM 群写法必须是被拒，而不是悄悄归一成 750780。
  assert.throws(() => normalizeEcpanSpaceId('g750780'), (error) => error.code === 'INVALID_IDENTIFIER');
  // 对照：同一个值在 IM 群那条线上是合法的，证明两条线的差别是刻意的。
  assert.deepEqual(
    normalizeCloudConfig({ groups: { authorizedGroupIds: ['g750780'] } }).groups.authorizedGroupIds,
    ['750780'],
  );
});

test('normalizeCloudConfig 保留合法空间 id、去重、丢弃坏行且缺省为 []', () => {
  const config = normalizeCloudConfig({
    groupDisks: {
      authorizedSpaceIds: ['750780', 750780, ' 750781 ', 'g750782', '75 0783', '', '*', null, undefined, {}],
    },
  });
  assert.deepEqual(config.groupDisks, { authorizedSpaceIds: ['750780', '750781'] });
  assert.deepEqual(Object.keys(config.groupDisks), ['authorizedSpaceIds']);

  // 缺省与非数组形状都落到空列表，而不是 undefined 或把字符串拆成字符。
  assert.deepEqual(normalizeCloudConfig().groupDisks, { authorizedSpaceIds: [] });
  assert.deepEqual(normalizeCloudConfig({}).groupDisks, { authorizedSpaceIds: [] });
  assert.deepEqual(normalizeCloudConfig(null).groupDisks, { authorizedSpaceIds: [] });
  assert.deepEqual(normalizeCloudConfig({ groupDisks: {} }).groupDisks, { authorizedSpaceIds: [] });
  assert.deepEqual(
    normalizeCloudConfig({ groupDisks: { authorizedSpaceIds: '750780' } }).groupDisks,
    { authorizedSpaceIds: [] },
  );
  assert.deepEqual(
    normalizeCloudConfig({ groupDisks: { authorizedSpaceIds: ['g750780'] } }).groupDisks,
    { authorizedSpaceIds: [] },
    'IM 群写法在空间这条线上必须被丢弃',
  );
});

test('IM 群与云盘群组空间互不串：任一侧的 id 不会出现在另一侧', () => {
  const onlyGroups = normalizeCloudConfig({ groups: { authorizedGroupIds: ['750780'] } });
  assert.deepEqual(onlyGroups.groups.authorizedGroupIds, ['750780']);
  assert.deepEqual(onlyGroups.groupDisks.authorizedSpaceIds, []);

  const onlySpaces = normalizeCloudConfig({ groupDisks: { authorizedSpaceIds: ['750780'] } });
  assert.deepEqual(onlySpaces.groupDisks.authorizedSpaceIds, ['750780']);
  assert.deepEqual(onlySpaces.groups.authorizedGroupIds, []);

  // 两侧同时给同一个数字：各自保留自己的那一份，谁也不吞谁。
  const both = normalizeCloudConfig({
    groups: { authorizedGroupIds: ['g750780'] },
    groupDisks: { authorizedSpaceIds: ['750780'] },
  });
  assert.deepEqual(both.groups.authorizedGroupIds, ['750780']);
  assert.deepEqual(both.groupDisks.authorizedSpaceIds, ['750780']);
});

test('normalizeCloudConfig 对 groupDisks 往返幂等，且不改写入参', () => {
  const source = {
    enabled: true,
    groupDisks: { authorizedSpaceIds: ['750780', '750781', 'g1', 750780, ' 750780 '] },
  };
  const frozen = structuredClone(source);
  const once = normalizeCloudConfig(source);
  const twice = normalizeCloudConfig(once);
  assert.deepEqual(once.groupDisks, { authorizedSpaceIds: ['750780', '750781'] });
  assert.deepEqual(twice.groupDisks, once.groupDisks);
  assert.deepEqual(source, frozen, 'normalizer 不得就地改写调用方的配置对象');
});
