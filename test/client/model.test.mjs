import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NEEDS_ACCOUNT_CONFIRMATION,
  cloudErrorKey,
  cloudGrantTiming,
  createCloudGrantDraft,
  fromDateTimeLocal,
  isCloudRevisionConflict,
  normalizeCloudIdentifier,
  normalizeCloudResource,
  normalizeCloudSnapshot,
  normalizeEcpanGroupId,
  toDateTimeLocal,
  unwrapRemote,
  validateCloudGrantInput,
} from '../../src/client/model.mjs';
import { translator } from '../../src/client/locales.mjs';

function input(overrides = {}) {
  return {
    callerId: 'plugin:test', scopes: ['drive.read'],
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: false }],
    expiresAt: null, enabled: false, ...overrides,
  };
}

test('normalizeCloudSnapshot 保留账号代际别名、旧 Grant 状态与所选 provider', () => {
  const snapshot = normalizeCloudSnapshot({
    providerId: 'bot-1',
    account: { botId: 'bot-1', cloudSubject: 'u-alpha', accountGeneration: 4, ready: true },
    grants: [{ grantId: 'old', callerId: 'x', botId: 'ecpan_old', accountGeneration: 1, scopes: ['drive.read'], resources: [], enabled: false }],
  });
  assert.equal(snapshot.account.accountEpoch, 4);
  assert.equal(snapshot.account.accountGeneration, 4);
  assert.equal(snapshot.grants[0].providerId, 'ecpan_old');
  assert.equal(snapshot.grants[0].migrationState, null);
  assert.equal(snapshot.config.enabled, false);
  assert.equal(NEEDS_ACCOUNT_CONFIRMATION, 'needs-account-confirmation');
});

test('标识与群 ID 拒绝 URL、通配符和控制字符，g 前缀只去一次', () => {
  assert.equal(normalizeCloudIdentifier(123), '123');
  assert.equal(normalizeEcpanGroupId('g123'), '123');
  assert.equal(normalizeEcpanGroupId('gg123'), 'g123');
  for (const value of ['', '*', 'https://example.test/a', 'D:\\secret', 'a\nb']) {
    assert.throws(() => normalizeCloudIdentifier(value));
  }
});

test('四种结构化资源都保留精确字段，未知类型拒绝', () => {
  assert.deepEqual(normalizeCloudResource({ kind: 'drive-root', parentId: 1, recursive: true }),
    { kind: 'drive-root', parentId: '1', recursive: true });
  assert.deepEqual(normalizeCloudResource({ kind: 'group-space', groupId: 'g2', dirId: 0 }),
    { kind: 'group-space', groupId: '2', dirId: '0' });
  assert.deepEqual(normalizeCloudResource({ kind: 'conversation', conversationId: 'ecpan-directory' }),
    { kind: 'conversation', conversationId: 'ecpan-directory' });
  assert.deepEqual(normalizeCloudResource({ kind: 'delivery-target', targetId: 'u1' }),
    { kind: 'delivery-target', targetId: 'u1' });
  assert.throws(() => normalizeCloudResource({ kind: 'team-space', id: 'x' }));
});

test('Grant 输入合法化会归一化资源并永久有效返回 null expiry', () => {
  const result = validateCloudGrantInput(input({
    resources: [{ kind: 'group-space', groupId: 'g2', dirId: 0 }], scopes: ['groups.read'],
  }));
  assert.equal(result.scopes[0], 'groups.read');
  assert.equal(result.resources[0].groupId, '2');
  assert.equal(result.expiresAt, null);
  assert.equal(result.enabled, false);
});

test('scope/resource 双向兼容、必填和重复约束都在浏览器先拒绝', () => {
  for (const [value, code] of [
    [input({ scopes: [] }), 'SCOPE_REQUIRED'],
    [input({ resources: [] }), 'RESOURCE_REQUIRED'],
    [input({ scopes: ['drive.read', 'drive.read'] }), 'SCOPE_DUPLICATE'],
    [input({ resources: [input().resources[0], input().resources[0]] }), 'RESOURCE_DUPLICATE'],
    [input({ scopes: ['groups.read'] }), 'SCOPE_RESOURCE_MISMATCH'],
    [input({ scopes: ['drive.read', 'contacts.read'] }), 'SCOPE_RESOURCE_MISMATCH'],
    [input({ scopes: ['unknown.read'] }), 'SCOPE_UNKNOWN'],
  ]) {
    assert.throws(() => validateCloudGrantInput(value), (error) => error.code === code);
  }
});

test('到期时间必须有效且晚于当前时间，永久由 null 表示', () => {
  const now = Date.parse('2026-12-15T00:00:00.000Z');
  assert.throws(() => validateCloudGrantInput(input({ expiresAt: 'bad' }), { now }),
    (error) => error.code === 'EXPIRY_INVALID');
  assert.throws(() => validateCloudGrantInput(input({ expiresAt: '2026-12-14T00:00:00.000Z' }), { now }),
    (error) => error.code === 'EXPIRY_PAST');
  assert.equal(validateCloudGrantInput(input({ expiresAt: '2026-12-16T00:00:00.000Z' }), { now }).expiresAt,
    '2026-12-16T00:00:00.000Z');
  assert.throws(() => fromDateTimeLocal(''), (error) => error.code === 'EXPIRY_REQUIRED');
});

test('WPS 写权限至少需要非递归个人文档资源', () => {
  assert.equal(validateCloudGrantInput(input({ scopes: ['wps.write'] })).scopes[0], 'wps.write');
  assert.throws(() => validateCloudGrantInput(input({
    scopes: ['wps.write'], resources: [{ kind: 'drive-root', parentId: 'doc', recursive: true }],
  })), (error) => error.code === 'WPS_DOCUMENT_REQUIRED');
});

test('编辑器草稿区分当前字段与 legacyScopes/legacyResources，创建默认一个云盘资源', () => {
  const created = createCloudGrantDraft();
  assert.equal(created.resources.length, 1);
  assert.equal(created.resources[0].kind, 'drive-root');
  assert.equal(created.enabled, false);
  const draft = createCloudGrantDraft({
    callerId: 'x', scopes: ['drive.read', 'legacy.scope'], resources: [
      { kind: 'drive-root', parentId: '1', recursive: false }, { kind: 'old-kind', id: 'x' },
    ], enabled: true, expiresAt: '2030-01-01T00:00:00.000Z',
  });
  assert.deepEqual(draft.scopes, ['drive.read']);
  assert.deepEqual(draft.legacyScopes, ['legacy.scope']);
  assert.equal(draft.legacyResources.length, 1);
  assert.equal(draft.expiryMode, 'date');
});

test('Grant 时间状态区分过期、未生效、无效和当前', () => {
  const now = Date.parse('2026-12-15T00:00:00.000Z');
  assert.equal(cloudGrantTiming({ expiresAt: '2026-12-14T00:00:00.000Z' }, now), 'expired');
  assert.equal(cloudGrantTiming({ notBefore: '2026-12-16T00:00:00.000Z' }, now), 'pending');
  assert.equal(cloudGrantTiming({ expiresAt: 'bad' }, now), 'invalid');
  assert.equal(cloudGrantTiming({}, now), 'current');
  assert.equal(toDateTimeLocal('bad'), '');
});

test('冲突与 Host 错误按稳定 code/reason 映射，不依赖 instanceof', () => {
  assert.equal(isCloudRevisionConflict({ code: 'GRANT_REVISION_MISMATCH' }), true);
  assert.equal(cloudErrorKey({ code: 'GRANT_REVISION_MISMATCH' }), 'errorConflict');
  assert.equal(cloudErrorKey({ code: 'ecpan-cloud-unavailable', reason: 'not-ready' }), 'errorNotReady');
  assert.equal(cloudErrorKey({ code: 'GRANT_PROVIDER_IMMUTABLE', reason: 'provider-mapping-required' }), 'errorProviderMappingRequired');
  assert.equal(cloudErrorKey({ code: 'GRANT_ACCOUNT_CHANGED' }), 'errorAccountChanged');
  assert.equal(cloudErrorKey(new Error('network')), 'errorGeneric');
  assert.match(translator('zh')(cloudErrorKey(new Error('network'))), /请求失败/u);
});

test('unwrapRemote 只接受 ok:true，ok:false 与非法信封都不会被当成成功', async () => {
  assert.deepEqual(await unwrapRemote(Promise.resolve({ ok: true, value: { enabled: true } })), { enabled: true });
  await assert.rejects(
    unwrapRemote(Promise.resolve({ ok: false, error: { code: 'GRANT_REVISION_MISMATCH', message: 'stale' } })),
    (error) => error.code === 'GRANT_REVISION_MISMATCH',
  );
  await assert.rejects(
    unwrapRemote(Promise.resolve({ enabled: true })),
    (error) => error.code === 'ECPAN_CLOUD_INVALID_REMOTE_RESULT',
  );
});
