import test from 'node:test';
import assert from 'node:assert/strict';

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
function guardedRemote() {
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
