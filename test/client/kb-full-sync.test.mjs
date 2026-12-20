import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { EcpanCloudPanel } from '../../src/client/panel.mjs';
import {
  KB_INDEX_FAILED,
  KB_INDEX_UNAVAILABLE,
  KbFullSyncCard,
  fullSyncCounts,
  fullSyncErrorCode,
  hasKbFullSync,
  unwrapFullSync,
} from '../../src/client/kb-full-sync.mjs';
import { en, translator, zh } from '../../src/client/locales.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 「索引维护」卡片的三条路径，外加它必须不说谎的那几处。
 *
 * brief 要的三条是：正常（点了就调 `kbIndexFull`、显示 documents 数）、失败（只显示稳定
 * 码、按钮恢复可点）、降级（没有这个方法就禁用 + 提示）。这里再钉住四件不写测试就会
 * 悄悄退化的事：
 *
 * - **busy 期间不能二次触发**：按钮禁用、文案变「同步中…」，完成后恢复；
 * - **失败时不许把 provider 原文贴到页面上**：只出现大写稳定码；
 * - **旧 Host 不能白屏**：Cordis 的服务代理读未声明属性是**抛错**而不是返回 undefined，
 *   所以降级判定自己必须吞掉这次抛错；
 * - **样式口径**：字重 ≤500、不写字面色值、不用 `<b>/<strong>`（用户两次说过不加粗）。
 */

function byTestId(tree, id) {
  return tree.root.findAll((node) => typeof node.type === 'string' && node.props?.['data-testid'] === id);
}

function one(tree, id) {
  const matches = byTestId(tree, id);
  assert.equal(matches.length, 1, `expected one ${id}, got ${matches.length}`);
  return matches[0];
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
}

async function render(t, element) {
  let tree;
  await TestRenderer.act(async () => { tree = TestRenderer.create(element); });
  await TestRenderer.act(async () => { await Promise.resolve(); });
  t.after(async () => {
    await TestRenderer.act(async () => { tree.unmount(); });
  });
  return tree;
}

async function act(task) {
  await TestRenderer.act(async () => { await task(); });
  await TestRenderer.act(async () => { await Promise.resolve(); });
}

function card(cloud, locale = 'zh') {
  return React.createElement(KbFullSyncCard, { cloud, locale });
}

/** A deferred promise, so a test can look at the button *while* the call is in flight. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/* ---- 纯函数 -------------------------------------------------------------- */

test('fullSyncCounts：数字、数组、totals 三种形状都读得到，读不到就是 null（不是 0）', () => {
  assert.deepEqual(fullSyncCounts({ documents: 12, failures: 0 }), { documents: 12, failures: 0 });
  // 回执里的 failures 是稳定码数组，汇总里是数字：两种都必须认。
  assert.deepEqual(fullSyncCounts({ documents: 3, failures: ['A', 'B'] }), { documents: 3, failures: 2 });
  assert.deepEqual(fullSyncCounts({ totals: { documents: 7, failures: 1 } }), { documents: 7, failures: 1 });
  // 读不到就老实说读不到：把"不知道"画成 0 是在告诉用户一件没发生过的事。
  assert.deepEqual(fullSyncCounts({}), { documents: null, failures: null });
  assert.deepEqual(fullSyncCounts(undefined), { documents: null, failures: null });
  // 负数与小数不是"文档数"：收敛到非负整数，而不是原样显示。
  assert.deepEqual(fullSyncCounts({ documents: -4, failures: 2.9 }), { documents: 0, failures: 2 });
});

test('fullSyncErrorCode：只放大写稳定码，provider 原文一律收敛成 KB_INDEX_FAILED', () => {
  assert.equal(fullSyncErrorCode({ code: 'kb_index_unavailable' }), 'KB_INDEX_UNAVAILABLE');
  assert.equal(fullSyncErrorCode({ details: { code: 'KB_UPSTREAM_INVALID' } }), 'KB_UPSTREAM_INVALID');
  assert.equal(fullSyncErrorCode({ cause: { code: 'ECPAN-CLOUD-UNAVAILABLE' } }), 'ECPAN-CLOUD-UNAVAILABLE');
  // 没有任何码、或码长得像一段话（带空格/标点/超长）时，不许把它当码显示。
  assert.equal(fullSyncErrorCode(new Error('socket closed at 10.0.0.1:9222')), KB_INDEX_FAILED);
  assert.equal(fullSyncErrorCode({ code: 'upstream said: 503 Service Unavailable' }), KB_INDEX_FAILED);
  assert.equal(fullSyncErrorCode({ code: `token=${'x'.repeat(80)}` }), KB_INDEX_FAILED);
  assert.equal(fullSyncErrorCode(undefined), KB_INDEX_FAILED);
});

test('hasKbFullSync：读未声明属性会抛错的代理也判定为"没有"，而不是把异常抛进渲染', () => {
  assert.equal(hasKbFullSync({ kbIndexFull: async () => ({}) }), true);
  assert.equal(hasKbFullSync({}), false);
  assert.equal(hasKbFullSync(undefined), false);
  assert.equal(hasKbFullSync({ kbIndexFull: 'not a function' }), false);
  const proxy = new Proxy({}, {
    get() { throw new Error('cannot get property "kbIndexFull" without inject'); },
  });
  assert.equal(hasKbFullSync(proxy), false, 'Cordis 代理抛错时必须读成"没有这个方法"');
});

test('unwrapFullSync：信封与裸结果两种接线都认，失败信封必须抛出原因', () => {
  assert.deepEqual(unwrapFullSync({ ok: true, value: { documents: 1 } }), { documents: 1 });
  assert.deepEqual(unwrapFullSync({ documents: 1 }), { documents: 1 });
  assert.throws(() => unwrapFullSync({ ok: false, error: { code: 'KB_INDEX_UNAVAILABLE' } }),
    (error) => error.code === 'KB_INDEX_UNAVAILABLE');
  assert.throws(() => unwrapFullSync({ ok: false }), (error) => error.code === KB_INDEX_FAILED);
});

/* ---- 三条路径 ------------------------------------------------------------ */

test('正常路径：点击 → 恰好调用一次 kbIndexFull({}) → 显示 documents / failures 数', async (t) => {
  const calls = [];
  const cloud = {
    async kbIndexFull(options) {
      calls.push(options);
      return { ok: true, value: { documents: 42, failures: 1, continues: false } };
    },
  };
  const tree = await render(t, card(cloud));

  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, false, '方法存在时按钮必须可点');
  assert.equal(byTestId(tree, 'kb-full-sync-unsupported').length, 0, '支持时不该出现降级提示');
  assert.match(textOf(one(tree, 'kb-full-sync-note')), /每周自动同步一次全量/u);
  assert.match(textOf(one(tree, 'kb-full-sync-note')), /可点上面的按钮/u);

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  assert.deepEqual(calls, [{}], '一次点击只发一次调用，且参数是空对象');
  const feedback = one(tree, 'kb-full-sync-feedback');
  assert.equal(feedback.props['data-tone'], 'success', '成功必须是绿色提示');
  assert.match(textOf(feedback), /42/u, '必须显示 documents 数');
  assert.match(textOf(feedback), /1/u, '必须显示 failures 数');
  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, false, '完成后按钮恢复可点');
  assert.equal(textOf(one(tree, 'kb-full-sync-button')), '立即全量同步');
});

test('busy：调用期间按钮禁用且文案变「同步中…」，期间再点不叠加，完成后恢复', async (t) => {
  const gate = deferred();
  let calls = 0;
  const cloud = { kbIndexFull: () => { calls += 1; return gate.promise; } };
  const tree = await render(t, card(cloud));

  await act(() => { void one(tree, 'kb-full-sync-button').props.onClick(); });
  const busyButton = one(tree, 'kb-full-sync-button');
  assert.equal(busyButton.props.disabled, true, '在途时必须禁用');
  assert.equal(busyButton.props['aria-busy'], 'true');
  assert.equal(textOf(busyButton), '同步中…');
  assert.equal(byTestId(tree, 'kb-full-sync-feedback').length, 0, '在途时不该有结果提示');

  // 在途再点一次：不得发出第二个请求。
  await act(() => { void one(tree, 'kb-full-sync-button').props.onClick(); });
  assert.equal(calls, 1, '在途的重复点击不得叠加第二次全量');

  gate.resolve({ ok: true, value: { documents: 5, failures: 0 } });
  await act(() => Promise.resolve());
  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, false);
  assert.equal(textOf(one(tree, 'kb-full-sync-button')), '立即全量同步');
  assert.match(textOf(one(tree, 'kb-full-sync-feedback')), /5/u);
});

test('失败路径：remote 抛错 → 只显示稳定错误码（不贴 provider 原文），按钮恢复可点', async (t) => {
  const cloud = {
    async kbIndexFull() {
      throw Object.assign(new Error('upstream 503 from https://cloud.example/api?token=abc123'), {
        code: 'KB_INDEX_UNAVAILABLE',
      });
    },
  };
  const tree = await render(t, card(cloud));

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  const feedback = one(tree, 'kb-full-sync-feedback');
  assert.equal(feedback.props['data-tone'], 'error');
  assert.equal(feedback.props.role, 'alert');
  assert.match(textOf(feedback), /KB_INDEX_UNAVAILABLE/u, '必须显示稳定错误码');
  const rendered = JSON.stringify(tree.toJSON());
  assert.doesNotMatch(rendered, /upstream 503/u, 'provider 原文不得贴进页面');
  assert.doesNotMatch(rendered, /token=abc123/u, 'provider 原文里的凭据片段更不得出现');
  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, false, '失败后按钮必须恢复可点');
});

test('失败路径：没有任何稳定码时显示 KB_INDEX_FAILED，而不是异常文本', async (t) => {
  const cloud = { async kbIndexFull() { throw new Error('socket closed'); } };
  const tree = await render(t, card(cloud));

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  assert.match(textOf(one(tree, 'kb-full-sync-feedback')), /KB_INDEX_FAILED/u);
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /socket closed/u);
});

test('降级路径：remote 没有 kbIndexFull → 按钮 disabled + 明确提示，点击不抛异常', async (t) => {
  const tree = await render(t, card({ status: async () => ({ ok: true, value: {} }) }));

  const button = one(tree, 'kb-full-sync-button');
  assert.equal(button.props.disabled, true, '没有方法时按钮必须禁用');
  const hint = one(tree, 'kb-full-sync-unsupported');
  assert.equal(hint.props['data-tone'], 'warning');
  assert.match(textOf(hint), /当前 Host 不支持手工全量同步/u);

  // 禁用之外的兜底：真被点到也不能抛、不能白屏。
  await act(() => button.props.onClick());
  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, true);
});

test('降级路径：读方法就抛错的 Cordis 代理同样渲染成禁用，不白屏', async (t) => {
  const proxy = new Proxy({}, {
    get() { throw new Error('cannot get property "kbIndexFull" without inject'); },
  });
  const tree = await render(t, card(proxy));
  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, true);
  assert.match(textOf(one(tree, 'kb-full-sync-unsupported')), /当前 Host 不支持手工全量同步/u);
});

test('整个命名空间缺席（cloud 为 undefined）时照常渲染禁用卡片', async (t) => {
  const tree = await render(t, card(undefined));
  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, true);
  assert.equal(byTestId(tree, 'kb-full-sync-card').length, 1);
});

/* ---- 不谎报完成 ---------------------------------------------------------- */

test('Host 回答 { busy: true } 时不得报成功：显示"已在跑"，按钮恢复', async (t) => {
  const cloud = { async kbIndexFull() { return { ok: true, value: { busy: true } }; } };
  const tree = await render(t, card(cloud));

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  const feedback = one(tree, 'kb-full-sync-feedback');
  assert.equal(feedback.props['data-tone'], 'warning');
  assert.match(textOf(feedback), /已有一次全量同步在进行中/u);
  assert.doesNotMatch(JSON.stringify(tree.toJSON()), /全量同步完成/u, '并发保护命中时不得显示"完成"');
});

test('continues: true 时数字照报，但不得承诺"再次点击可继续"，也不得说"完成"', async (t) => {
  const cloud = {
    async kbIndexFull() { return { ok: true, value: { documents: 120, failures: 0, continues: true } }; },
  };
  const tree = await render(t, card(cloud));

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  assert.match(textOf(one(tree, 'kb-full-sync-feedback')), /120/u);
  // 真机实测：第 1 次 documents 541、第 2 次 534、unchanged 恒 0 —— 当时"再点一下就能
  // 多处理一批"是假的（每次调用都从头重读同一批）。语义修好之后承诺是真的，但这句
  // 文案当时骗过人，所以它必须换成一个**只描述事实**的说法。
  assert.match(textOf(one(tree, 'kb-full-sync-continues')), /下一次运行会从未处理的部分继续/u);

  const rendered = JSON.stringify(tree.toJSON());
  assert.doesNotMatch(rendered, /再次点击可继续/u, '不得再承诺"再点一下就能多处理一批"');
  assert.doesNotMatch(rendered, /run it again/iu);
  // 一次被单次上限截断的运行没有完成任何东西：不许出现"完成"/"complete"。
  assert.doesNotMatch(rendered, /完成/u, 'continues 时不得出现"完成"');
  assert.doesNotMatch(rendered, /complete|finished/iu, 'continues 时不得出现 complete/finished');
  // 但它仍然必须报出这次到底处理了多少（事实），而不是只留一句"还没跑完"。
  assert.match(rendered, /本次已处理/u);
});

test('continues: true 的英文渲染同样不得出现 run it again / complete / finished', async (t) => {
  const cloud = {
    async kbIndexFull() { return { ok: true, value: { documents: 7, failures: 1, continues: true } }; },
  };
  const tree = await render(t, card(cloud, 'en'));

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  const rendered = JSON.stringify(tree.toJSON());
  assert.match(textOf(one(tree, 'kb-full-sync-feedback')), /7/u);
  assert.doesNotMatch(rendered, /run it again/iu);
  assert.doesNotMatch(rendered, /complete|finished/iu);
  assert.match(textOf(one(tree, 'kb-full-sync-continues')), /the next run continues/u);
  // 没截断时仍然说 finished —— 那一次是真的完成了，这句话不是缺陷。
  const done = { async kbIndexFull() { return { ok: true, value: { documents: 7, failures: 1, continues: false } }; } };
  const doneTree = await render(t, card(done, 'en'));
  await act(() => one(doneTree, 'kb-full-sync-button').props.onClick());
  assert.match(JSON.stringify(doneTree.toJSON()), /finished/iu);
  assert.equal(byTestId(doneTree, 'kb-full-sync-continues').length, 0, '没截断时不该有继续句');
});

test('读不到 documents / failures 时显示 ?，不显示 0', async (t) => {
  const cloud = { async kbIndexFull() { return { ok: true, value: {} }; } };
  const tree = await render(t, card(cloud));

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  const text = textOf(one(tree, 'kb-full-sync-feedback'));
  assert.match(text, /\?/u);
  assert.doesNotMatch(text, /文档 0 份/u);
});

/* ---- 卡片真的在云空间页上 ------------------------------------------------ */

/** 云空间页渲染的 `EcpanCloudPanel` 所需要的最小 Remote。 */
function panelCloud(extra = {}) {
  const calls = [];
  const snapshot = {
    providerId: 'bot-1',
    config: {
      providerId: 'bot-1', enabled: true,
      domains: { drive: false, groups: false, collaboration: false, knowledge: true },
      personal: { mode: 'directOnly' }, groups: { authorizedGroupIds: [] },
      groupDisks: { authorizedSpaceIds: [] },
    },
    grants: [],
    account: {
      providerId: 'bot-1', botId: 'bot-1', cloudSubject: 'u-alpha', displayName: 'Account A', mobile: null,
      accountEpoch: 1, accountGeneration: 1, ready: true, error: null,
    },
  };
  const direct = {
    async status() {
      return {
        contractVersion: 1, available: true,
        connection: { count: 1, ready: 1, bots: [{ providerId: 'bot-1', ready: true, connectionState: null }] },
        transport: { available: true }, providers: [{ providerId: 'bot-1', connected: true, ready: true }],
      };
    },
    async settingsGet() { return snapshot; },
    async sourcesList() { return []; },
    async groupDisksList() { return []; },
    ...extra,
  };
  const cloud = Object.fromEntries(Object.entries(direct).map(([name, method]) => [name, async (...args) => {
    calls.push([name, ...args]);
    try { return { ok: true, value: await method(...args) }; }
    catch (error) { return { ok: false, error }; }
  }]));
  return { cloud, calls };
}

test('卡片出现在云空间页的「知识库来源」之后、「云内容开关」之前，且走同一条列容器', async (t) => {
  const { cloud, calls } = panelCloud({ async kbIndexFull() { return { documents: 9, failures: 0 }; } });
  const tree = await render(t, React.createElement(EcpanCloudPanel, { remote: { ecpanCloud: cloud }, locale: 'zh' }));
  await act(() => Promise.resolve());

  const order = tree.root.findAll((node) => typeof node.type === 'string'
    && ['sources-panel', 'kb-full-sync-card', 'config-form'].includes(node.props?.['data-testid']))
    .map((node) => node.props['data-testid']);
  assert.deepEqual(order, ['sources-panel', 'kb-full-sync-card', 'config-form']);

  // 卡片外壳必须就是共享样式表里那张卡，不是另起一套类名。
  assert.equal(one(tree, 'kb-full-sync-card').props.className, 'ecpan-cloud__section');
  assert.equal(one(tree, 'kb-full-sync-button').props.className, 'ecpan-cloud__button');

  await act(() => one(tree, 'kb-full-sync-button').props.onClick());
  assert.deepEqual(calls.filter((call) => call[0] === 'kbIndexFull'), [['kbIndexFull', {}]]);
  assert.match(textOf(one(tree, 'kb-full-sync-feedback')), /9/u);
});

test('旧 Host（面板的 Remote 里没有 kbIndexFull）整页照常渲染，卡片禁用', async (t) => {
  const { cloud } = panelCloud();
  const tree = await render(t, React.createElement(EcpanCloudPanel, { remote: { ecpanCloud: cloud }, locale: 'zh' }));
  await act(() => Promise.resolve());

  assert.equal(byTestId(tree, 'account-card').length, 1, '其余卡片必须照常渲染');
  assert.equal(one(tree, 'kb-full-sync-button').props.disabled, true);
  assert.equal(byTestId(tree, 'kb-full-sync-unsupported').length, 1);
});

/* ---- 样式与文案口径 ------------------------------------------------------ */

test('卡片 DOM 里不得出现 b/strong 或内联 font-weight；源码里不得有字面色值与 >500 字重', async () => {
  const source = await readFile(new URL('../../src/client/kb-full-sync.mjs', import.meta.url), 'utf8');
  const code = source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1');

  assert.doesNotMatch(code, /#[0-9a-fA-F]{3,8}\b|rgba?\(/u, '颜色一律来自 --dsw-* token');
  for (const match of code.matchAll(/font-?weight\s*:\s*['"`]?(\d{3}|bold|bolder)/giu)) {
    const raw = match[1].toLowerCase();
    const value = /^\d+$/u.test(raw) ? Number(raw) : 700;
    assert.ok(value <= 500, `字重必须 ≤500：${raw}`);
  }

  const { cloud } = panelCloud({ async kbIndexFull() { return { documents: 1, failures: 0 }; } });
  const tree = await render(/** @type {any} */ ({ after() {} }), card(cloud));
  await act(() => one(tree, 'kb-full-sync-button').props.onClick());

  const nodes = tree.root.findAll(() => true);
  const bold = nodes.map((node) => node.type)
    .filter((type) => typeof type === 'string' && /^(?:b|strong)$/iu.test(type));
  assert.deepEqual(bold, [], '控件里出现 b/strong 就会被浏览器加粗');
  for (const node of nodes) {
    const inline = node.props?.style;
    if (inline && typeof inline === 'object') {
      assert.equal(inline.fontWeight, undefined, `内联 font-weight 绕过了样式表：${JSON.stringify(inline)}`);
    }
  }
});

test('中英文新增的键完全一致，且周期那句在两种语言里都在', () => {
  for (const key of ['kbFullSyncTitle', 'kbFullSyncButton', 'kbFullSyncBusy', 'kbFullSyncDescription',
    'kbFullSyncUnsupported', 'kbFullSyncDone', 'kbFullSyncFailed', 'kbFullSyncRunning', 'kbFullSyncContinues',
    'kbFullSyncProgress']) {
    assert.equal(Object.hasOwn(zh, key), true, `zh 缺 ${key}`);
    assert.equal(Object.hasOwn(en, key), true, `en 缺 ${key}`);
  }
  assert.equal(Object.keys(zh).sort().length, Object.keys(en).sort().length);
  assert.match(zh.kbFullSyncDescription, /每周自动同步一次全量/u);
  assert.match(en.kbFullSyncDescription, /once a week/u);
  assert.equal(translator('zh')('kbFullSyncDone', { documents: 3, failures: 1 }), '全量同步完成：文档 3 份，失败 1 份。');
  // 截断时用的那句只说事实：既没有"完成"，也没有"再点一下就能多处理一批"。
  assert.match(translator('zh')('kbFullSyncProgress', { documents: 3, failures: 1 }), /本次已处理/u);
  assert.doesNotMatch(translator('zh')('kbFullSyncProgress', { documents: 3, failures: 1 }), /完成/u);
  assert.doesNotMatch(translator('en')('kbFullSyncProgress', { documents: 3, failures: 1 }), /complete|finished/iu);
  assert.doesNotMatch(zh.kbFullSyncContinues, /再次点击可继续/u);
  assert.doesNotMatch(en.kbFullSyncContinues, /run it again/iu);
  assert.match(zh.kbFullSyncContinues, /下一次运行会从未处理的部分继续/u);
  assert.equal(translator('en')('kbFullSyncFailed', { code: 'KB_INDEX_UNAVAILABLE' }),
    'Full sync failed (KB_INDEX_UNAVAILABLE).');
});

test('降级提示用的稳定码与卡片导出的常量是同一个', () => {
  assert.equal(KB_INDEX_UNAVAILABLE, 'KB_INDEX_UNAVAILABLE');
  assert.equal(KB_INDEX_FAILED, 'KB_INDEX_FAILED');
});
