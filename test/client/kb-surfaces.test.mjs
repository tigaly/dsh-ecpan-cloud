import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import {
  KB_PICKER_NAME_RETRIES,
  KB_PICKER_NAME_RETRY_MS,
  KB_TOGGLE_SLOT,
  apply,
  classifyCommand,
  inject,
  registerKbSurfaces,
} from '../../src/client/index.mjs';
import { createKbCommandDispatcher } from '../../src/client/kb-toggle.mjs';
import {
  KB_COMMAND_OFF,
  KB_COMMAND_ON,
  KB_TOGGLE_ID,
  KB_TOGGLE_ORDER,
  kbToggleCommand,
  createKbToggle,
} from '../../src/client/kb-toggle.mjs';
import { KB_CARD_TOOL_NAMES, createKbCardViews } from '../../src/client/kb-card.mjs';

/**
 * A Remote facade that records every property it is asked for.
 *
 * The point is not the call log but the *absence* of everything else: the pill may
 * read `commands` and call `execute`, and any write, define, delete or extra read
 * is a contract violation that throws here instead of corrupting a projection.
 */
function guardedRemote(extra = {}) {
  const calls = [];
  const touched = [];
  const target = {
    commands: {
      execute(agent, command) {
        touched.push('execute');
        calls.push({ agent, command });
        return Promise.resolve({ ok: true });
      },
    },
    // Extra members a caller needs (the pill case adds `$mount` and the mounted
    // namespace). Spread last so a case can replace a member it wants to control.
    ...extra,
  };
  const remote = new Proxy(target, {
    get(object, key, receiver) {
      touched.push(key);
      return Reflect.get(object, key, receiver);
    },
    set(_object, key) {
      throw new Error(`the pill must not write remote.${String(key)}`);
    },
    defineProperty(_object, key) {
      throw new Error(`the pill must not define remote.${String(key)}`);
    },
    deleteProperty(_object, key) {
      throw new Error(`the pill must not delete remote.${String(key)}`);
    },
  });
  return { remote, calls, touched };
}

/** A comparable projection of a descriptor (functions compare by type, not by identity). */
function shapeOf(descriptor) {
  return { ...descriptor, onClick: typeof descriptor.onClick };
}

function searchMeta(overrides = {}) {
  return {
    hits: [
      {
        title: '季度经营分析', path: '/知识库/经营/季度报告.docx', url: 'https://ecpan.example.test/f/1',
        score: 0.82, evidenceState: 'fresh', citationId: 'c1', documentId: 'd1',
      },
    ],
    coverage: { complete: true, scannedCount: 128 },
    ...overrides,
  };
}

test('知识库药丸三态：开 / 关 / 未知，未知必须禁用并标 data-kb-status', () => {
  const { remote } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh' });
  assert.equal(toggle.id, KB_TOGGLE_ID);
  assert.equal(toggle.order, KB_TOGGLE_ORDER);

  const on = toggle.render({ enabled: true, durability: 'confirmed' });
  assert.equal(on.text, '知识库 开');
  assert.equal(on.ariaPressed, true);
  assert.equal(on.status, 'on');
  assert.equal(on.disabled, false, '一个已知为开的药丸必须可点');
  assert.equal(on.attrs['data-kb-status'], 'on');

  const off = toggle.render({ enabled: false, durability: 'confirmed' });
  assert.equal(off.text, '知识库 关');
  assert.equal(off.ariaPressed, false);
  assert.equal(off.status, 'off');
  assert.equal(off.disabled, false);
  assert.equal(off.attrs['data-kb-status'], 'off');

  // `undefined` (never fetched) and the explicit sentinel both read as unknown:
  // refusing to invent a switch position is the whole point of this state.
  for (const enabled of ['unknown', undefined]) {
    const unknown = toggle.render({ enabled, durability: 'confirmed' });
    assert.equal(unknown.text, '知识库 ?');
    assert.equal(unknown.disabled, true, '未知状态必须禁用，不能假装可切换');
    assert.equal(unknown.status, 'unknown');
    assert.equal(unknown.ariaPressed, 'mixed');
    assert.equal(unknown.attrs['data-kb-status'], 'unknown');
    assert.match(unknown.title, /未取到状态/u);
  }
});

test('unready 降级读数不得渲染成“关”：unknown + disabled，且两种 unknown 的 title 可区分', () => {
  const { remote } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh' });

  // The exact Host degraded row (`src/remote.mjs`): `enabled: false` is a
  // placeholder, not an observed switch position. Reporting "关" here is the bug.
  const unready = toggle.render({
    enabled: false, durability: 'unconfirmed', pending: false, roots: 0, unready: true,
  });
  assert.equal(unready.status, 'unknown');
  assert.equal(unready.text, '知识库 ?');
  assert.ok(!unready.text.includes('关'), `未就绪读数不得出现“关”：${unready.text}`);
  assert.notEqual(unready.ariaPressed, false, '未就绪读数不得把自己当成明确的关');
  assert.equal(unready.ariaPressed, 'mixed');
  assert.equal(unready.disabled, true, '未就绪读数必须禁用');
  assert.equal(unready.attrs['data-kb-status'], 'unknown');
  assert.equal(unready.attrs['data-kb-unready'], 'true');
  // Both unknowns share "知识库 ?", so the title is the only place telling them
  // apart: "not ready yet" (Host has no projection handle) vs "not fetched".
  assert.match(unready.title, /未就绪/u);
  assert.doesNotMatch(unready.title, /未取到状态/u);
  // The degraded row's `durability: 'unconfirmed'` is a placeholder as well; it
  // must not turn into "已生效，持久化未确认" prose about a state nobody read.
  assert.doesNotMatch(unready.title, /已生效/u);

  const notFetched = toggle.render({ enabled: 'unknown', durability: 'confirmed' });
  assert.match(notFetched.title, /未取到状态/u);
  assert.doesNotMatch(notFetched.title, /未就绪/u);
  assert.equal(notFetched.attrs['data-kb-unready'], 'false');

  // The flag is authoritative, never overridden by a stray `enabled: true`.
  assert.equal(toggle.render({ enabled: true, unready: true }).status, 'unknown');
  // And a healthy row (no `unready` key at all) still reads normally.
  assert.equal(toggle.render({ enabled: false, durability: 'confirmed' }).status, 'off');
});

test('点击药丸只发 /kb 命令，不产生任何本地状态写入', () => {
  const { remote, calls, touched } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh', agent: { id: 'agent-1' } });
  // Frozen so an in-place mutation of the input cannot go unnoticed.
  const state = Object.freeze({ enabled: true, durability: 'confirmed' });
  const before = { ...state };
  const rendered = toggle.render(state);

  rendered.onClick();
  assert.deepEqual(calls, [{ agent: { id: 'agent-1' }, command: KB_COMMAND_OFF }],
    'enabled=true 时点击必须执行 /kb off');

  // A second click after the switch moved: the descriptor is re-rendered, so the
  // command is the inverse of the *new* reading. The old descriptor is not reused.
  toggle.render({ enabled: false, durability: 'confirmed' }).onClick();
  assert.deepEqual(calls.map((call) => call.command), [KB_COMMAND_OFF, KB_COMMAND_ON]);

  // The remote was only read for `commands` and written through `execute`; no
  // other property was read, and nothing was set, defined or deleted.
  assert.deepEqual(touched, ['commands', 'execute', 'commands', 'execute']);
  // The input state is untouched, and re-rendering it yields the same description:
  // a click cannot move the pill, only the Session log can.
  assert.deepEqual({ ...state }, before);
  assert.deepEqual(shapeOf(toggle.render(state)), shapeOf(rendered));
  // The pill object itself exposes no mutable field to write into.
  assert.deepEqual(Object.keys(toggle).sort(), ['id', 'label', 'order', 'render']);
  // Unknown has no correct inverse, so its click dispatches nothing.
  assert.equal(kbToggleCommand('unknown'), null);
  toggle.render({ enabled: 'unknown' }).onClick();
  assert.equal(calls.length, 2, '未知状态的点击不得猜测发一条命令');
});

test('unready 时点击是 noop：remote.commands.execute 调用次数为 0', () => {
  const { remote, calls, touched } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh', agent: { id: 'agent-1' } });
  const rendered = toggle.render({
    enabled: false, durability: 'unconfirmed', pending: false, roots: 0, unready: true,
  });

  assert.equal(rendered.onClick(), undefined, '未就绪时点击必须没有返回值');
  assert.deepEqual(calls, [], '未就绪时点击不得发出 /kb on（enabled:false 是占位值，不是读到过“关”）');
  assert.equal(calls.filter((call) => call.command === KB_COMMAND_ON).length, 0);
  assert.deepEqual(touched, [], '未就绪时点击连 remote.commands 都不该碰');

  // Repeated clicks stay inert: nothing escalates into a guessed inverse.
  rendered.onClick();
  rendered.onClick();
  assert.equal(calls.length, 0);

  // The noop is about the unready reading, not a broken Remote: a healthy row on
  // the same facade still dispatches exactly one command.
  toggle.render({ enabled: false, durability: 'confirmed' }).onClick();
  assert.deepEqual(calls, [{ agent: { id: 'agent-1' }, command: KB_COMMAND_ON }]);
});

test('durability=unconfirmed 时 title 追加“持久化未确认”', () => {
  const { remote } = guardedRemote();
  const toggle = createKbToggle({ remote, locale: 'zh' });
  const confirmed = toggle.render({ enabled: true, durability: 'confirmed' });
  const unconfirmed = toggle.render({ enabled: true, durability: 'unconfirmed' });
  assert.ok(!confirmed.title.includes('持久化未确认'));
  assert.match(unconfirmed.title, /持久化未确认/u);
  assert.match(unconfirmed.title, /已生效/u);
  assert.equal(unconfirmed.text, '知识库 开', '措辞变化只进 title，不改变开关文案');
  assert.equal(unconfirmed.attrs['data-kb-durability'], 'unconfirmed');
  // A missing durability field is the confirmed reading, not the warning one.
  assert.equal(toggle.render({ enabled: true }).attrs['data-kb-durability'], 'confirmed');
});

test('coverage 不是 true 时必须渲染“覆盖不完整（已扫描 N）”，不得隐藏', () => {
  const { views } = createKbCardViews();
  const search = views.find((view) => view.key === 'kb_search');

  const incomplete = search.render(searchMeta({ coverage: { complete: false, scannedCount: 12, failures: ['g1'] } }));
  assert.match(incomplete.coverageText, /覆盖不完整（已扫描 12）/u);
  assert.equal(incomplete.coverage.tone, 'warning');
  assert.ok(incomplete.lines.includes(incomplete.coverageText), '覆盖度必须在 lines 里，不能被省略');
  assert.match(incomplete.text, /覆盖不完整/u);
  assert.match(incomplete.text, /1 组根读取失败/u);

  // 'unknown' is the group-space reading and must render the same warning.
  const unknown = search.render(searchMeta({ coverage: { complete: 'unknown', scannedCount: 0 } }));
  assert.match(unknown.text, /覆盖不完整/u);
  assert.match(unknown.coverageText, /已扫描 0/u);
  assert.equal(unknown.coverage.complete, 'unknown');

  // Anything that is not literally `true` is unknown, including a missing block.
  const missing = search.render({ hits: [] });
  assert.match(missing.text, /覆盖不完整/u);
  assert.equal(missing.coverage.complete, 'unknown');

  // Only a proven complete scan may claim completeness.
  const complete = search.render(searchMeta());
  assert.match(complete.coverageText, /覆盖完整（已扫描 128）/u);
  assert.ok(!complete.text.includes('覆盖不完整'));
});

test('evidenceState=stale 的命中带 stale 标记，其余不带', () => {
  const { views } = createKbCardViews();
  const search = views.find((view) => view.key === 'kb_search');
  const card = search.render(searchMeta({
    hits: [
      { title: '旧版制度', path: '/知识库/制度.docx', url: 'https://ecpan.example.test/f/old', evidenceState: 'stale' },
      { title: '新版制度', path: '/知识库/制度-新.docx', url: 'https://ecpan.example.test/f/new', evidenceState: 'fresh' },
      { title: '无状态命中', path: '/知识库/其他.docx' },
    ],
  }));
  assert.equal(card.rows[0].stale, true, 'stale 命中必须在 UI 层可弱化');
  assert.match(card.rows[0].badge, /过期/u);
  assert.equal(card.rows[1].stale, false);
  assert.equal(card.rows[2].stale, false);
  assert.equal(card.rows[1].badge, undefined);
});

test('url 为空或不可信时不得渲染成可点击链接（无 href）', () => {
  const { views } = createKbCardViews();
  const search = views.find((view) => view.key === 'kb_search');
  const card = search.render(searchMeta({
    hits: [
      { title: '没有地址', path: '/知识库/a.docx', url: '' },
      { title: '字段缺失', path: '/知识库/b.docx' },
      { title: '空白地址', path: '/知识库/c.docx', url: '   ' },
      { title: '危险协议', path: '/知识库/d.docx', url: 'javascript:alert(1)' },
      { title: '正常地址', path: '/知识库/e.docx', url: 'https://ecpan.example.test/f/e' },
      { title: '宿主相对路径', path: '/知识库/f.docx', url: '/plugins/ecpan-kb/open/citation-1' },
    ],
  }));

  for (const row of card.rows.slice(0, 3)) {
    assert.equal(row.href, undefined, `空 url 不得产生 href：${row.label}`);
    assert.ok(!('href' in row), '空 url 的 row 连 href 键都不应有，避免 href="" 被当成链接');
    assert.ok(!row.hrefRejected, '空 url 不是被拒绝的链接，只是没有链接');
  }
  assert.equal(card.rows[3].href, undefined, 'javascript: 地址不得成为链接');
  assert.equal(card.rows[3].hrefRejected, true);
  assert.equal(card.rows[4].href, 'https://ecpan.example.test/f/e');
  assert.equal(card.rows[5].href, '/plugins/ecpan-kb/open/citation-1');

  // `kb_read` is keyed on the same wire name and renders the same contract.
  assert.deepEqual([...KB_CARD_TOOL_NAMES], ['kb_search', 'kb_read']);
  const read = views.find((view) => view.key === 'kb_read');
  const readCard = read.render({ document: { title: '季度经营分析', path: '/知识库/经营/季度报告.docx', url: '' }, coverage: { complete: true, scannedCount: 1 } });
  assert.equal(readCard.key, 'kb_read');
  assert.equal(readCard.rows.length, 1);
  assert.equal(readCard.rows[0].href, undefined);
  assert.match(readCard.text, /知识库读取结果/u);
});

/* -------------------------------------------------------------------------- */
/* 7. the picker — what `apply()` registers, and what one click does           */
/* -------------------------------------------------------------------------- */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The smallest faithful Client context for `apply()`.
 *
 * `slots.inject(name, factory)` runs the factory and returns its result (the
 * `register()` disposer), `slots.register()` keeps the component so a test can
 * mount it, and `get()` is the inject-free service lookup a real Cordis Context
 * mixes in (`reflect.get`) — the namespace is only reachable through it, exactly
 * as in production, because this Context declares `inject = ['remote']` and a
 * proxy read of an undeclared nested service throws.
 */
function clientContext(remote) {
  const cells = new Map();
  const warnings = [];
  const ctx = {
    cells,
    warnings,
    locale: { register: () => () => {} },
    remote,
    get(name) {
      return name === 'remote.ecpanCloud' ? ctx.remote.ecpanCloud : undefined;
    },
    slots: {
      inject(name, factory) {
        if (typeof factory !== 'function') throw new TypeError('slots.inject needs a factory');
        return factory();
      },
      register(options, component) {
        const list = cells.get(options?.name) ?? [];
        list.push({ options, component });
        cells.set(options?.name, list);
        return () => {
          const live = cells.get(options?.name) ?? [];
          cells.set(options?.name, live.filter((cell) => cell.component !== component));
        };
      },
    },
    async inject(names, callback) {
      const scoped = Object.create(ctx);
      scoped.get = ctx.get;
      await callback(scoped);
      return { dispose() {} };
    },
    effect(factory) {
      factory();
    },
    logger: {
      warn: (...args) => warnings.push(args),
      info: (...args) => warnings.push(args),
    },
  };
  return ctx;
}

/**
 * A fake Client Remote with the cloud namespace mounted, in the shape `apply()`
 * resolves it: `remote.ecpanCloud.kbStatus(sessionId)`.
 *
 * `mounted: false` omits the namespace. That is not a hypothetical: these
 * surfaces are registered *before* `$mount()`, so the first frames of a real
 * Client look exactly like this and the control has to survive them.
 *
 * `execute` is the one write path. `fold(command)` lets a test make the Host
 * answer a later `kbStatus` the way the real projection would, so the re-read
 * after a command can be asserted instead of assumed.
 */
function pickerRemote({ kbStatus, mounted = true, execute, fold } = {}) {
  const seen = [];
  const calls = [];
  const { remote } = guardedRemote({
    async $mount() { return () => {}; },
    commands: {
      execute(agent, command) {
        calls.push({ agent, command });
        if (typeof execute === 'function') return execute(agent, command);
        if (typeof fold === 'function') fold(command);
        return Promise.resolve({ ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'ok' } } });
      },
    },
    ...(mounted
      ? {
        ecpanCloud: {
          kbStatus(sessionId) {
            seen.push(sessionId);
            return kbStatus(sessionId);
          },
        },
      }
      : {}),
  });
  return { remote, calls, seen };
}

/** Every node of a rendered tree, depth first. */
function walk(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (node === null || typeof node !== 'object') return out;
  out.push(node);
  for (const child of node.children ?? []) walk(child, out);
  return out;
}

/** The text a node and its descendants carry. */
function textOf(node) {
  if (typeof node === 'string') return node;
  if (node === null || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join('');
}

/**
 * Mount the control `apply()` actually registered and drain its projection effect.
 * `update(sessionId)` re-renders it as the Composer would when the user switches
 * Session, which is the only legitimate reason to read the switch again.
 */
async function mountPicker(ctx, sessionId = 'session-1') {
  const cell = (ctx.cells.get(KB_TOGGLE_SLOT) ?? [])[0];
  assert.ok(cell, 'conversation.input.left 必须已注册知识库控件');
  let renderer;
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(cell.component, { sessionId }));
    await settle();
  });
  const tree = () => renderer.toJSON();
  const find = (key, value) => walk(tree()).filter((node) => node.props?.[key] === value);
  const click = async (node) => {
    assert.ok(node, '要点的控件必须存在');
    await TestRenderer.act(async () => { node.props.onClick(); await settle(); });
  };
  const update = async (nextSessionId) => {
    await TestRenderer.act(async () => {
      renderer.update(React.createElement(cell.component, { sessionId: nextSessionId }));
      await settle();
    });
    return tree();
  };
  const unmount = () => TestRenderer.act(() => renderer.unmount());
  return { Component: cell.component, renderer, tree, find, click, update, unmount };
}

const ROOTS = Object.freeze([
  { rootId: 'group-disk-750780', title: '数智能力开发组管理总控表' },
  { rootId: 'group-disk-750781', title: '乙空间' },
  { rootId: 'group-disk-750782', title: '丙空间' },
]);

/** A healthy `kbStatus` row in the shape `remote-contribution.mjs` decodes. */
function statusRow(overrides = {}) {
  return {
    enabled: true,
    durability: 'confirmed',
    pending: false,
    roots: ROOTS.length,
    selectedRoots: [],
    authorizedRoots: ROOTS.map((root) => ({ ...root })),
    unavailableRoots: [],
    ...overrides,
  };
}

/* ---- 7.1 列表渲染 --------------------------------------------------------- */

test('接线·列表渲染：关闭时只有下拉按钮；打开后是开关 + role=checkbox 的空间行 + 全选/清空/应用', async () => {
  const { remote, seen } = pickerRemote({ kbStatus: () => statusRow() });
  const ctx = clientContext(remote);
  await apply(ctx);
  const picker = await mountPicker(ctx);

  const root = picker.tree();
  assert.equal(root.props['data-kb-toggle'], 'kb-toggle');
  assert.equal(root.props['data-kb-status'], 'on');
  assert.equal(root.props['data-kb-unready'], 'false');
  assert.equal(root.props['data-kb-scope'], 'all');
  const trigger = picker.find('data-kb-trigger', 'true')[0];
  assert.equal(textOf(trigger), '知识库', '开启但未限定时按钮只写「知识库」');
  assert.equal(trigger.props['aria-haspopup'], 'dialog');
  assert.equal(trigger.props['aria-expanded'], false);
  assert.equal(trigger.props.disabled, false, '读到状态的控件必须可打开');
  assert.equal(picker.find('data-kb-popover', 'true').length, 0, '未打开时不渲染弹层');
  assert.deepEqual(seen, ['session-1']);

  await picker.click(trigger);
  const rows = picker.find('role', 'checkbox');
  assert.deepEqual(rows.map((row) => row.props['data-kb-row']), ROOTS.map((root) => root.rootId), '行的顺序就是 Host 的顺序');
  assert.deepEqual(rows.map(textOf), ROOTS.map((root) => root.title));
  assert.deepEqual(rows.map((row) => row.props['aria-checked']), [true, true, true], '未限定 = 全部已选');
  assert.equal(picker.find('data-kb-popover', 'true')[0].props.role, 'dialog');
  assert.equal(picker.find('data-kb-popover', 'true')[0].props['aria-label'], '知识库设置');
  const sw = picker.find('role', 'switch')[0];
  assert.equal(sw.props['aria-checked'], true);
  assert.equal(sw.props.disabled, false);
  assert.equal(picker.find('role', 'group').length, 1, '空间列表是一个有名字的分组');
  assert.deepEqual(['all', 'clear', 'apply'].map((action) => textOf(picker.find('data-kb-action', action)[0])), ['全选', '清空', '应用']);
  assert.equal(picker.find('data-kb-trigger', 'true')[0].props['aria-expanded'], true);

  assert.deepEqual(ctx.warnings, [], '一次成功的读数不得产生任何降级日志');
  await picker.unmount();
});

test('接线·列表渲染：按钮文案只报已提交读数；空列表、失效选择各有具名提示', async () => {
  const limited = pickerRemote({ kbStatus: () => statusRow({ selectedRoots: ['group-disk-750781', 'group-disk-750782'] }) });
  const limitedCtx = clientContext(limited.remote);
  await apply(limitedCtx);
  const scoped = await mountPicker(limitedCtx);
  assert.equal(textOf(scoped.find('data-kb-trigger', 'true')[0]), '知识库 · 2 个空间');
  assert.equal(scoped.tree().props['data-kb-scope'], 'explicit');
  await scoped.click(scoped.find('data-kb-trigger', 'true')[0]);
  assert.deepEqual(scoped.find('role', 'checkbox').map((row) => row.props['aria-checked']), [false, true, true]);
  await scoped.unmount();

  const empty = pickerRemote({ kbStatus: () => statusRow({ roots: 0, authorizedRoots: [] }) });
  const emptyCtx = clientContext(empty.remote);
  await apply(emptyCtx);
  const none = await mountPicker(emptyCtx);
  assert.equal(textOf(none.find('data-kb-trigger', 'true')[0]), '知识库');
  await none.click(none.find('data-kb-trigger', 'true')[0]);
  assert.equal(none.find('role', 'checkbox').length, 0);
  assert.match(textOf(none.find('data-kb-popover', 'true')[0]), /还没有已授权的群组空间/u);
  await none.unmount();

  const stale = pickerRemote({
    kbStatus: () => statusRow({ selectedRoots: ['group-disk-750781', 'group-disk-9'], unavailableRoots: ['group-disk-9'] }),
  });
  const staleCtx = clientContext(stale.remote);
  await apply(staleCtx);
  const revoked = await mountPicker(staleCtx);
  assert.equal(textOf(revoked.find('data-kb-trigger', 'true')[0]), '知识库 · 1 个空间', '按钮只数仍在授权内的已选空间');
  await revoked.click(revoked.find('data-kb-trigger', 'true')[0]);
  assert.match(textOf(revoked.find('data-kb-popover', 'true')[0]), /1 个已选空间当前未授权/u);
  await revoked.unmount();
});

/* ---- 7.2 多选后执行的命令字符串 ------------------------------------------- */

test('接线·多选：暂存勾选不写任何命令；应用时只发一条 /kb spaces <id>,<id>，全选发 /kb spaces all', async () => {
  let row = statusRow();
  const { remote, calls } = pickerRemote({
    kbStatus: () => row,
    fold(command) {
      if (command === '/kb spaces all') row = statusRow();
      else if (command.startsWith('/kb spaces ')) {
        row = statusRow({ selectedRoots: command.slice('/kb spaces '.length).split(',') });
      }
    },
  });
  const ctx = clientContext(remote);
  await apply(ctx);
  const picker = await mountPicker(ctx);
  await picker.click(picker.find('data-kb-trigger', 'true')[0]);

  // Staged ticks are UI state: nothing has been written yet, and the button still
  // reports the committed reading.
  await picker.click(picker.find('role', 'checkbox')[0]);
  await picker.click(picker.find('role', 'checkbox')[2]);
  assert.deepEqual(calls, [], '勾选本身不得发命令');
  assert.equal(picker.tree().props['data-kb-dirty'], 'true');
  assert.equal(textOf(picker.find('data-kb-trigger', 'true')[0]), '知识库', '按钮不得显示暂存勾选');
  assert.deepEqual(picker.find('role', 'checkbox').map((node) => node.props['aria-checked']), [false, true, false]);
  assert.equal(picker.find('data-kb-action', 'apply')[0].props.disabled, false);

  await picker.click(picker.find('data-kb-action', 'apply')[0]);
  assert.deepEqual(calls, [{ agent: 'session-1', command: '/kb spaces group-disk-750781' }], '应用 = 一条逗号分隔的命令');
  assert.deepEqual(picker.find('role', 'checkbox').map((node) => node.props['aria-checked']), [false, true, false]);
  assert.equal(textOf(picker.find('data-kb-trigger', 'true')[0]), '知识库 · 1 个空间', '应用后按钮文案来自重读');
  assert.equal(picker.tree().props['data-kb-dirty'], 'false');

  // Select all from a narrowed scope writes `all`, not the three ids.
  await picker.click(picker.find('data-kb-action', 'all')[0]);
  await picker.click(picker.find('data-kb-action', 'apply')[0]);
  assert.deepEqual(calls.map((call) => call.command), ['/kb spaces group-disk-750781', '/kb spaces all']);
  assert.equal(textOf(picker.find('data-kb-trigger', 'true')[0]), '知识库');

  // Clear leaves nothing to apply: the Host has no "search nothing" scope, and the
  // switch — not an empty selection — is how the knowledge base is turned off.
  await picker.click(picker.find('data-kb-action', 'clear')[0]);
  assert.equal(picker.find('data-kb-action', 'apply')[0].props.disabled, true);
  assert.match(textOf(picker.find('data-kb-popover', 'true')[0]), /至少选择一个空间/u);
  assert.deepEqual(calls.map((call) => call.command), ['/kb spaces group-disk-750781', '/kb spaces all']);

  // Re-opening drops the staged ticks; the popover shows the committed reading again.
  await picker.click(picker.find('data-kb-trigger', 'true')[0]);
  await picker.click(picker.find('data-kb-trigger', 'true')[0]);
  assert.deepEqual(picker.find('role', 'checkbox').map((node) => node.props['aria-checked']), [true, true, true]);

  assert.deepEqual(ctx.warnings, []);
  await picker.unmount();
});

test('接线·多选：被拒绝的应用不改变已提交读数，暂存勾选保留并显示 Host 的错误', async () => {
  const { remote, calls } = pickerRemote({
    kbStatus: () => statusRow(),
    execute: () => Promise.resolve({
      ok: true,
      value: { commandId: 'c1', result: { kind: 'error', text: '这些知识根当前未授权，选择未生效：group-disk-9。' } },
    }),
  });
  const ctx = clientContext(remote);
  await apply(ctx);
  const picker = await mountPicker(ctx);
  await picker.click(picker.find('data-kb-trigger', 'true')[0]);
  await picker.click(picker.find('role', 'checkbox')[0]);
  await picker.click(picker.find('data-kb-action', 'apply')[0]);

  assert.deepEqual(calls.map((call) => call.command), ['/kb spaces group-disk-750781,group-disk-750782']);
  assert.equal(textOf(picker.find('data-kb-trigger', 'true')[0]), '知识库', '被拒的应用不得改变按钮文案');
  assert.equal(picker.tree().props['data-kb-scope'], 'all', '被拒的应用不得改变已提交的范围');
  assert.equal(picker.tree().props['data-kb-dirty'], 'true', '暂存勾选保留，用户可以改完再试');
  assert.equal(picker.find('role', 'alert').length, 1);
  assert.match(textOf(picker.find('role', 'alert')[0]), /这些知识根当前未授权/u);
  assert.equal(ctx.warnings.length, 1, '一次失败的命令记一条警告');
  await picker.unmount();
});

/* ---- 7.3 开关命令 --------------------------------------------------------- */

test('接线·开关：读数为开时点开关执行 /kb off 并重读；换会话重新读一次', async () => {
  const rows = {
    'session-1': statusRow({ enabled: true }),
    'session-2': statusRow({ enabled: false, durability: 'unconfirmed' }),
  };
  const { remote, calls, seen } = pickerRemote({
    kbStatus: (sessionId) => rows[sessionId],
    fold(command) {
      rows['session-1'] = statusRow({ enabled: command === '/kb on' });
    },
  });
  const ctx = clientContext(remote);
  await apply(ctx);
  const picker = await mountPicker(ctx);
  await picker.click(picker.find('data-kb-trigger', 'true')[0]);

  const sw = picker.find('role', 'switch')[0];
  assert.equal(sw.props['aria-checked'], true);
  assert.equal(sw.props['aria-label'], '启用知识库');
  await picker.click(sw);
  assert.deepEqual(calls, [{ agent: 'session-1', command: '/kb off' }], 'enabled=true 时点开关必须执行 /kb off');
  assert.equal(picker.find('role', 'switch')[0].props['aria-checked'], false, '开关停在重读的投影上');
  assert.equal(picker.tree().props['data-kb-status'], 'off');
  assert.equal(textOf(picker.find('data-kb-trigger', 'true')[0]), '知识库');

  await picker.click(picker.find('role', 'switch')[0]);
  assert.deepEqual(calls.map((call) => call.command), ['/kb off', '/kb on']);
  assert.equal(picker.find('role', 'switch')[0].props['aria-checked'], true);

  // A projection, not a cache: switching Session reads the switch again.
  await picker.update('session-2');
  assert.equal(seen.at(-1), 'session-2', '换会话必须重新读一次，不能复用上一次的读数');
  assert.equal(picker.tree().props['data-kb-status'], 'off');
  assert.equal(picker.tree().props['data-kb-durability'], 'unconfirmed');
  await picker.click(picker.find('role', 'switch')[0]);
  assert.deepEqual(calls.map((call) => call.agent), ['session-1', 'session-1', 'session-2']);

  assert.deepEqual(ctx.warnings, [], '一次成功的读数不得产生任何降级日志');
  await picker.unmount();
});

test('接线·开关：失败、未识别命令与失败的信封都不得让开关本地翻转', async () => {
  const answers = [
    { name: 'handler 失败', execute: () => Promise.resolve({ ok: true, value: { commandId: 'c1', result: { kind: 'error', text: '知识库已关闭' } } }), expect: /知识库已关闭/u },
    { name: '未识别命令', execute: () => Promise.resolve({ ok: true, value: undefined }), expect: /Host 没有识别这条命令/u },
    { name: '失败信封', execute: () => Promise.resolve({ ok: false, error: { code: 'test-unavailable', message: 'no gateway' } }), expect: /test-unavailable/u },
    { name: '拒绝', execute: () => Promise.reject(Object.assign(new Error('boom'), { code: 'E_BOOM' })), expect: /E_BOOM/u },
  ];
  for (const { name, execute, expect } of answers) {
    const { remote, calls } = pickerRemote({ kbStatus: () => statusRow(), execute });
    const ctx = clientContext(remote);
    await apply(ctx);
    const picker = await mountPicker(ctx);
    await picker.click(picker.find('data-kb-trigger', 'true')[0]);
    await picker.click(picker.find('role', 'switch')[0]);

    assert.deepEqual(calls.map((call) => call.command), ['/kb off'], `${name}: 仍然只发一条命令`);
    assert.equal(picker.find('role', 'switch')[0].props['aria-checked'], true, `${name}: 开关不得本地翻转`);
    assert.equal(picker.tree().props['data-kb-status'], 'on', `${name}: 状态属性仍是投影的读数`);
    const alerts = picker.find('role', 'alert');
    assert.equal(alerts.length, 1, `${name}: 弹层里有一条错误`);
    assert.match(textOf(alerts[0]), expect, `${name}: 错误文案`);
    assert.equal(ctx.warnings.length, 1, `${name}: 失败记一条警告`);
    await picker.unmount();
  }
});

/* ---- 7.4 未 ready 禁用 ---------------------------------------------------- */

test('接线·未 ready：整个控件禁用，title 说明 Host 尚未注入会话投影，文案不出现「关」，且不碰命令面', async () => {
  const degraded = { enabled: false, durability: 'unconfirmed', pending: false, roots: 0, selectedRoots: [], authorizedRoots: [], unavailableRoots: [], unready: true };
  const failing = [
    { name: 'Host 降级读数', kbStatus: () => degraded, unready: 'true', title: /Host 尚未注入会话投影/u },
    { name: '同步抛错', kbStatus: () => { throw new Error('kbStatus blew up'); }, unready: 'true', title: /Host 尚未注入会话投影/u },
    { name: '异步拒绝', kbStatus: () => Promise.reject(new Error('kbStatus rejected')), unready: 'true', title: /Host 尚未注入会话投影/u },
    { name: '非对象', kbStatus: () => undefined, unready: 'true', title: /Host 尚未注入会话投影/u },
    { name: 'null', kbStatus: () => null, unready: 'true', title: /Host 尚未注入会话投影/u },
    { name: '失败信封', kbStatus: () => ({ ok: false, error: { code: 'test-unavailable', message: 'no gateway' } }), unready: 'true', title: /Host 尚未注入会话投影/u },
    { name: '成功但 value 不是对象', kbStatus: () => ({ ok: true, value: 7 }), unready: 'true', title: /Host 尚未注入会话投影/u },
    { name: '从未取到读数', kbStatus: () => ({}), unready: 'false', title: /未取到状态/u },
  ];

  for (const { name, kbStatus, unready, title } of failing) {
    const { remote, calls } = pickerRemote({ kbStatus });
    const ctx = clientContext(remote);
    await apply(ctx);
    // A throw inside the projection must not reach the render layer: `mountPicker`
    // runs under `TestRenderer.act`, which rethrows anything the component raises.
    const picker = await mountPicker(ctx);
    const root = picker.tree();
    const trigger = picker.find('data-kb-trigger', 'true')[0];

    assert.equal(root.props['data-kb-status'], 'unknown', `${name} 必须读成 unknown`);
    assert.equal(root.props['data-kb-unready'], unready, `${name}: data-kb-unready`);
    assert.equal(trigger.props.disabled, true, `${name}: 整个控件必须禁用`);
    assert.equal(textOf(trigger), '知识库', `${name}: 文案不得伪造“关”`);
    assert.ok(!textOf(trigger).includes('关'), `${name}: 文案里不得出现“关”`);
    assert.match(trigger.props.title, title, `${name}: title 必须说明为什么`);
    assert.equal(picker.find('data-kb-popover', 'true').length, 0, `${name}: 禁用时没有弹层可开`);
    await picker.click(trigger);
    assert.equal(picker.find('data-kb-popover', 'true').length, 0, `${name}: 点击不得打开弹层`);
    assert.deepEqual(calls, [], `${name}: 不得发出任何 /kb 命令`);
    // The failure is reported as a reading, not as a warning storm.
    assert.deepEqual(ctx.warnings, [], `${name} 不得往日志里打降级警告`);
    await picker.unmount();
  }
});

test('接线·未 ready：Remote 尚未挂载（命名空间不存在）时同样禁用，不炸面板', async () => {
  const { remote, calls } = pickerRemote({ mounted: false, kbStatus: () => statusRow() });
  const ctx = clientContext(remote);
  // `$mount()` below still resolves: the namespace is simply absent, which is the
  // ordering these surfaces are registered under.
  await apply(ctx);
  const picker = await mountPicker(ctx);

  assert.equal(picker.tree().props['data-kb-status'], 'unknown');
  assert.equal(picker.find('data-kb-trigger', 'true')[0].props.disabled, true);
  assert.deepEqual(calls, [], '没有命名空间时连命令面都不该被碰');
  // The control is still registered and still renders: a missing namespace costs the
  // reading, not the composer.
  assert.equal(picker.tree().type, 'span');
  assert.deepEqual(ctx.warnings, [], '命名空间缺失是正常时序，不是要升级的警告');
  await picker.unmount();
});

test('接线：Gateway 应答信封 { ok, value } 解包后读成“开”，按钮可打开', async () => {
  const { remote } = pickerRemote({ kbStatus: () => ({ ok: true, value: statusRow() }) });
  const ctx = clientContext(remote);
  await apply(ctx);
  const picker = await mountPicker(ctx);
  assert.equal(picker.tree().props['data-kb-status'], 'on');
  assert.equal(picker.find('data-kb-trigger', 'true')[0].props.disabled, false);
  assert.deepEqual(ctx.warnings, []);
  await picker.unmount();
});

test('首次读数 unready（Remote 尚未挂载）之后会自动重读，控件不会永久禁用', async () => {
  // 真实事故：registerKbSurfaces 在 ctx.remote.$mount() 之前执行，控件的读取 effect
  // 若只依赖 sessionId，就会在 Remote 还没挂载时读到 undefined → 记成 unready →
  // 再也不重试 → 控件永久 disabled（用户看到的就是"点了没反应"，且 Host 侧一次都没
  // 被调用过）。这条钉住：第一次 unready，第二次真读数，控件必须变成可用。
  const ROW = { enabled: true, durability: 'confirmed', pending: false, roots: 1, selectedRoots: [], authorizedRoots: ROOTS };
  let call = 0;
  const { remote } = pickerRemote({
    kbStatus: async () => {
      call += 1;
      return call === 1 ? { unready: true } : ROW;
    },
  });
  const ctx = clientContext(remote);
  await apply(ctx);
  const { tree, find } = await mountPicker(ctx);
  const settleLater = () => new Promise((resolve) => setTimeout(resolve, 700));
  await TestRenderer.act(async () => { await settleLater(); });
  const triggers = walk(tree()).filter((node) => typeof node.props?.['data-kb-scope'] !== 'undefined' || node.props?.['data-kb-toggle'] !== undefined);
  const trigger = find('data-kb-status', 'on')[0] ?? triggers[0];
  assert.ok(call >= 2, `必须重读（实际 ${call} 次）`);
  assert.ok(find('data-kb-status', 'on').length > 0, '重读成功后状态必须是 on');
});

test('弹层底色必须是表面色而不是遮罩色（bg-overlay 是半透明 scrim，浅色深色都会不对）', () => {
  // 用户实测反馈：弹层底色与 DSH 浅色/深色都不匹配。原因是面板用了 `--dsw-alias-bg-overlay`
  // ——那是模态遮罩的半透明色，不是浮层表面色。面板必须用不透明的表面 token，行悬停才
  // 有可见的层级差。这条钉住它，避免再次回退。
  const styles = readFileSync(new URL('../../src/client/index.mjs', import.meta.url), 'utf8');
  const popover = styles.match(/\.ecpan-kb__popover\{[^}]*\}/u)?.[0] ?? '';
  assert.ok(popover !== '', 'popover rule must exist');
  assert.ok(!/background:\s*var\(--dsw-alias-bg-overlay\)/u.test(popover),
    `the popover must not use the scrim token as its surface: ${popover}`);
  assert.match(popover, /background:\s*var\(--dsw-alias-bg-layer-1\)/u,
    'the popover surface must be an opaque layer token');
});

test('冷缓存下的占位名会在弹层打开后自动补读一次（用户不该看到 云盘群组空间 <id> 留在屏幕上）', async () => {
  // 真机观察：第一次 kbStatus 读到的是 `云盘群组空间 750780`，因为宿主侧的空间名缓存在
  // 读取路径上才开始预热，而界面不会自己再读一次——占位名就留在屏幕上。这条钉住补读。
  const ROWS = [
    { enabled: true, durability: 'confirmed', pending: false, roots: 1, selectedRoots: [], authorizedRoots: [{ rootId: 'group-disk-750780', title: '云盘群组空间 750780' }] },
    { enabled: true, durability: 'confirmed', pending: false, roots: 1, selectedRoots: [], authorizedRoots: [{ rootId: 'group-disk-750780', title: '数智能力开发组管理总控表' }] },
  ];
  let call = 0;
  const { remote } = pickerRemote({ kbStatus: async () => ROWS[Math.min(call++, ROWS.length - 1)] });
  const ctx = clientContext(remote);
  await apply(ctx);
  const { tree, find } = await mountPicker(ctx);
  const trigger = walk(tree()).find((n) => typeof n.props?.onClick === 'function' && n.props?.['data-kb-trigger'] !== undefined)
    ?? walk(tree()).find((n) => typeof n.props?.onClick === 'function' && n.props?.['data-kb-status'] !== undefined);
  assert.ok(trigger, 'trigger must exist');
  await TestRenderer.act(async () => { trigger.props.onClick(); await new Promise((r) => setImmediate(r)); });
  // 这里原来是固定等 900ms，而补读的退避是 `KB_PICKER_NAME_RETRY_MS × attempt`
  // （2026-12-19 从 700 改成 900、次数 2 改成 5）：固定等待在新常量下**余量为 0**，
  // 只能靠 `|| call >= 2` 兜底通过，而那条兜底测的是"有没有再读一次"，不是"占位名真的被替换"。
  // 现在改成按生产常量推出的预算轮询，并**要求真名出现**：既不会因为常量调整而假绿，
  // 也不会为了等一个早就到了的结果白等 900ms。
  const REAL_NAME = '数智能力开发组管理总控表';
  const budget = (KB_PICKER_NAME_RETRIES + 1) * KB_PICKER_NAME_RETRY_MS + 300;
  const deadline = Date.now() + budget;
  const showsRealName = () => JSON.stringify(tree()).includes(REAL_NAME);
  while (Date.now() < deadline && !showsRealName()) {
    await TestRenderer.act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  }
  assert.ok(showsRealName(), `冷缓存占位名必须在 ${budget}ms 的重试预算内被替换成真名（calls=${call}）`);
  assert.ok(call >= 2, `补读必须真的发生（calls=${call}）`);
});

test('关闭弹层后补读链必须停止：定时器要登记，close 与卸载都要取消（否则 8.25s 窗口内反复开关会叠链）', () => {
  const SOURCE = readFileSync(new URL('../../src/client/index.mjs', import.meta.url), 'utf8');

  // 1) 定时器必须存引用；裸 setTimeout 意味着没人能取消它。
  assert.match(SOURCE, /nameRetryTimer\.current = setTimeout\(/u,
    '补读链的定时器必须存进 ref，否则关掉弹层也无法取消');

  // 2) close 与卸载两处都要 clearTimeout（一个管用户关掉，一个管组件被卸载）。
  const clears = [...SOURCE.matchAll(/clearTimeout\(nameRetryTimer\.current\)/gu)].length;
  assert.ok(clears >= 2, `closePopover 与卸载都必须取消补读定时器，实际只有 ${clears} 处`);

  // 3) 回调里要用 ref 判断"还开着"：闭包读 state 会读到旧值，等于没取消。
  assert.match(SOURCE, /openNowRef\.current !== true\) return;/u,
    '定时器回调必须用 ref 判断弹层是否还开着');
  assert.match(SOURCE, /setOpen\(true\);\s*\r?\n\s*openNowRef\.current = true;/u,
    'openPopover 必须把 openNowRef 置真');
});

test('失败信封没有 code 时，必须把 Host 的原话带出来（否则用户只看到「操作未生效（UNKNOWN）」）', () => {
  // 真机现象：点开关报「操作未生效（UNKNOWN）」。原因是 Host 用未编码的错误拒绝，
  // 而我们只取 error.code / error.details.code，把 error.message 整条丢掉了。
  const answers = [
    { label: '无 code 有 message', answer: { ok: false, error: { message: 'session is not ready' } }, expect: 'session is not ready' },
    { label: '有 code 有 message', answer: { ok: false, error: { code: 'test-unavailable', message: 'no gateway' } }, expect: 'no gateway' },
  ];
  for (const { label, answer, expect } of answers) {
    const classified = classifyCommand(answer);
    assert.equal(classified.kind, 'error', label);
    assert.equal(classified.detail, expect, `${label}: Host 的消息不能被丢掉`);
  }
  assert.equal(classifyCommand({ ok: false, error: {} }).detail, '', '没有消息时为空串，不能编造');
});

test('派发器必须把附件数组作为第三个参数传下去（宿主 execute 第一句就读 submittedAttachments.length）', () => {
  // 真机现象：点开关报「操作未生效（UNKNOWN）」。宿主 dsh-commands 的 execute 是
  // `execute(agent, line, submittedAttachments, signal)`，函数体第一句就是
  // `if (submittedAttachments.length > 0)` —— 传 undefined 会抛 TypeError，而它没有 code，
  // 客户端只能显示 UNKNOWN。宿主自己的 UI 一律传 []。
  const calls = [];
  const dispatch = createKbCommandDispatcher({
    remote: { commands: { execute: (...args) => { calls.push(args); return { ok: true, value: {} }; } } },
    agent: 'session-1',
  });
  dispatch('/kb on');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'session-1', '第一个参数是会话 id');
  assert.equal(calls[0][1], '/kb on', '第二个参数是命令行');
  assert.ok(Array.isArray(calls[0][2]), '第三个参数必须是附件数组，不能省略');
  assert.equal(calls[0][2].length, 0, '这条命令不带附件');
});

test('run() 必须用 finally 复位 busy：否则一次异常/挂起就把开关永久禁用', () => {
  const SOURCE = readFileSync(new URL('../../src/client/index.mjs', import.meta.url), 'utf8');
  assert.match(SOURCE, /finally \{\s*\r?\n\s*busyRef\.current = false;/u,
    'busyRef 必须在 finally 里复位，任何早退或异常都不能留下 busy=true');
  assert.doesNotMatch(SOURCE, /if \(!alive\.current\) return;\s*\r?\n\s*await refresh\(\);\s*\r?\n\s*if \(!alive\.current\) return;\s*\r?\n\s*busyRef\.current = false;/u,
    '不能只在正常路径上复位 busy');
});

test('客户端必须把 remote.commands 单独注入：只声明 remote 时 Cordis 会拒绝深层读', () => {
  // 真机错误原文：`cannot get property "remote.commands" without inject`。
  // 宿主自己的 client 插件就是分开声明的（dsh-client-ui-commands 的 inject 里同时有
  // 'remote' 与 'remote.commands'），漏了它开关就永远「操作未生效（UNKNOWN）」。
  assert.ok(Array.isArray(inject), 'inject 必须是数组');
  assert.ok(inject.includes('remote.commands'),
    `inject 必须包含 'remote.commands'，实际是 ${JSON.stringify(inject)}`);
  assert.ok(inject.includes('slots'), '面板挂载点仍需 slots');
});
