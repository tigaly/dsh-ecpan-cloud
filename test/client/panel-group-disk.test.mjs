import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { EcpanCloudPanel, resourceKindText, resourceSummary } from '../../src/client/panel.mjs';
import { translator } from '../../src/client/locales.mjs';

/**
 * The panel half of the `group-disk` contract.
 *
 * `model.mjs` already accepts `{kind: 'group-disk', groupId, diskType: 2}` (see
 * `test/client/resource-codec.test.mjs`), but the *rendered* panel did not: the type
 * dropdown had no such option, so an existing group-disk resource showed a blank type
 * and fell through to the delivery-target `targetId` box, and every summary fell back
 * to "未知内容". Those are rendering defects, so the assertions below go through the
 * real component tree (`react-test-renderer`, no DOM) instead of only calling the
 * model: a codec that is right while the form is wrong is the bug this file covers.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const tr = translator('zh');

/** Space root: `dirId` is *absent*, never `''`/`null` (`model.mjs` refuses both). */
const ROOT = Object.freeze({ kind: 'group-disk', groupId: '750780', diskType: 2 });
/** A directory id is the provider's 32-hex `appFileId`. */
const DIR = 'C45D0C8F9a1B2c3D4e5F60718293a4B5';

function grant(resources, scopes = ['knowledge.read']) {
  return {
    grantId: 'grant-disk', callerId: 'plugin:disk', providerId: 'bot-1', botId: 'bot-1',
    cloudSubject: 'u-alpha', accountEpoch: 1, scopes, resources,
    revision: 1, expiresAt: null, notBefore: null, enabled: false, migrationState: null,
  };
}

/** Minimal stand-in for the official ClientRemote envelope (`{ok, value}`). */
function fakeRemote(grants) {
  const snapshot = {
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
  const updates = [];
  const remote = {
    ecpanCloud: {
      async status() {
        return {
          ok: true,
          value: { contractVersion: 1, providers: [{ providerId: 'bot-1', connected: true, ready: true }] },
        };
      },
      async settingsGet() { return { ok: true, value: structuredClone(snapshot) }; },
      async grantsUpdate(...args) {
        updates.push(args);
        return { ok: true, value: { ...snapshot.grants[0], revision: snapshot.grants[0].revision + 1 } };
      },
    },
  };
  return { remote, updates };
}

async function act(task) {
  await TestRenderer.act(async () => { await task(); });
  await TestRenderer.act(async () => { await Promise.resolve(); });
}

async function render(ctx, remote) {
  let tree;
  await act(() => { tree = TestRenderer.create(React.createElement(EcpanCloudPanel, { remote, locale: 'zh' })); });
  ctx.after(async () => { await act(() => { tree.unmount(); }); });
  return tree;
}

function byTestId(tree, id) {
  return tree.root.findAll((node) => typeof node.type === 'string' && node.props?.['data-testid'] === id);
}

function one(tree, id) {
  const matches = byTestId(tree, id);
  assert.equal(matches.length, 1, `expected exactly one ${id}, got ${matches.length}`);
  return matches[0];
}

function optionValues(select) {
  return React.Children.toArray(select.props.children).map((option) => option.props.value);
}

function optionLabel(select, value) {
  const option = React.Children.toArray(select.props.children).find((candidate) => candidate.props.value === value);
  return option?.props?.children;
}

async function openEditor(tree) {
  await act(() => one(tree, 'grant-edit-grant-disk').props.onClick());
}

test('资源类型下拉包含 group-disk，编辑该资源时类型不是空白', async (ctx) => {
  const { remote } = fakeRemote([grant([ROOT])]);
  const tree = await render(ctx, remote);
  await openEditor(tree);

  const select = one(tree, 'grant-resource-0-kind');
  const values = optionValues(select);
  assert.ok(values.includes('group-disk'), `type dropdown must offer group-disk, got ${JSON.stringify(values)}`);
  // The visible symptom was an *empty* <select>: value with no matching <option>.
  assert.equal(select.props.value, 'group-disk', 'an existing group-disk resource must select its own option');
  assert.equal(select.props.value === '', false);

  // ... and the option must be translated, not render the raw locale key.
  const label = optionLabel(select, 'group-disk');
  assert.match(String(label), /群组空间/u);
  assert.doesNotMatch(String(label), /resourceGroupDisk/u);
});

test('选中 group-disk 时字段编辑器是 groupId + dirId，绝不产生 targetId', async (ctx) => {
  const { remote, updates } = fakeRemote([grant([ROOT])]);
  const tree = await render(ctx, remote);
  await openEditor(tree);

  // 1) An existing space-root resource opens with the two correct inputs.
  assert.equal(one(tree, 'grant-resource-0-group-disk-group').props.value, '750780');
  const dirInput = one(tree, 'grant-resource-0-group-disk-dir');
  assert.equal(dirInput.props.value, '');
  assert.match(String(dirInput.props.placeholder), /留空/u);
  assert.match(String(dirInput.props.placeholder), /空间根/u);
  assert.equal(dirInput.props.required, false, 'dirId is optional');
  assert.equal(one(tree, 'grant-resource-0-group-disk-group').props.required, true, 'groupId is required');

  // 2) Switching a drive-root resource to group-disk must swap the whole field set:
  //    before the fix the ternary fell through to delivery-target's targetId box.
  await act(() => one(tree, 'grant-resource-add').props.onClick());
  assert.equal(byTestId(tree, 'grant-resource-1-parent').length, 1);
  await act(() => one(tree, 'grant-resource-1-kind').props.onChange({ target: { value: 'group-disk' } }));
  assert.equal(byTestId(tree, 'grant-resource-1-group-disk-group').length, 1);
  assert.equal(byTestId(tree, 'grant-resource-1-group-disk-dir').length, 1);
  // "No targetId anywhere" is asserted over the whole editor subtree, not one index,
  // so a left-over branch at another position cannot hide behind the index check.
  const targetInputs = tree.root.findAll((node) => (
    typeof node.type === 'string' && /-target$/u.test(String(node.props?.['data-testid'] ?? ''))
  ));
  assert.equal(targetInputs.length, 0, 'group-disk must not reuse the delivery-target targetId input');

  // 3) The draft that leaves the form: diskType is always the literal 2, and an empty
  //    dirId box must *omit* the key (space root), never write ''.
  await act(() => one(tree, 'grant-resource-1-group-disk-group').props.onChange({ target: { value: '750781' } }));
  await act(() => one(tree, 'grant-resource-1-group-disk-dir').props.onChange({ target: { value: 'ABCDEF12deadbeef' } }));
  await act(() => one(tree, 'grant-resource-1-group-disk-dir').props.onChange({ target: { value: '' } }));
  await act(() => one(tree, 'grant-editor').props.onSubmit({ preventDefault() {} }));

  assert.equal(updates.length, 1, 'a valid group-disk draft must be submitted');
  const [providerId, grantId, patch, expectedRevision] = updates[0];
  assert.deepEqual([providerId, grantId, expectedRevision], ['bot-1', 'grant-disk', 1]);
  assert.deepEqual(patch.resources, [
    { kind: 'group-disk', groupId: '750780', diskType: 2 },
    { kind: 'group-disk', groupId: '750781', diskType: 2 },
  ]);
  for (const resource of patch.resources) {
    assert.equal(Object.hasOwn(resource, 'dirId'), false, 'an empty dirId is the space root, spelled by omission');
    assert.equal(Object.hasOwn(resource, 'targetId'), false);
  }
});

test('resourceSummary 对 group-disk 输出群组空间与 groupId，有 dirId 时附前 8 位', () => {
  const root = resourceSummary({ kind: 'group-disk', groupId: '750780' }, tr);
  assert.doesNotMatch(root, /未知内容|resourceUnknown/u);
  assert.match(root, /群组空间/u);
  assert.match(root, /750780/u);

  const inDir = resourceSummary({ kind: 'group-disk', groupId: '750780', dirId: DIR }, tr);
  assert.match(inDir, /750780/u);
  assert.match(inDir, /C45D0C8F/u, 'the first 8 characters of dirId are shown');
  assert.doesNotMatch(inDir, new RegExp(DIR, 'u'), 'the full 32-hex id is not repeated in the row');
  assert.doesNotMatch(inDir, /未知内容|resourceUnknown/u);

  // A genuinely unknown kind still falls back to the existing "unknown" string.
  assert.equal(resourceSummary({ kind: 'legacy-thing' }, tr), tr('resourceUnknown'));
});

test('knowledge.read 的 scope 提示对 group-disk 显示类型名而不是“未知内容”', async (ctx) => {
  const { remote } = fakeRemote([grant([ROOT], ['knowledge.read'])]);
  const tree = await render(ctx, remote);
  await openEditor(tree);

  const text = JSON.stringify(tree.toJSON());
  // knowledge.read accepts drive-root / group-space / group-disk; all three must be named.
  assert.match(text, /可访问：个人云盘 \/ 群空间 \/ 群组空间/u);
  assert.doesNotMatch(text, /未知内容/u);
  assert.doesNotMatch(text, /resourceUnknown/u);

  // Function-level control: the label is the translated type name, not the raw key.
  assert.equal(resourceKindText('group-disk', tr), tr('resourceGroupDisk'));
  assert.notEqual(resourceKindText('group-disk', tr), tr('resourceUnknown'));
  assert.notEqual(resourceKindText('group-disk', tr), 'resourceGroupDisk');
  // ... while the kinds it already knew keep their old labels.
  assert.equal(resourceKindText('group-space', tr), tr('resourceGroup'));
  assert.equal(resourceKindText('delivery-target', tr), tr('resourceDelivery'));
});
