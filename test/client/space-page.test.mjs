import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { apply } from '../../src/client/index.mjs';
import { EcpanCloudPanel } from '../../src/client/panel.mjs';
import { translator } from '../../src/client/locales.mjs';
import { ECPAN_POLICY_SLOT, ECPAN_SPACE_PANEL_ID, registerEcpanSpacePage } from '../../src/client/space-page.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * 「云空间」不再只活在插件详情页里 —— 左侧导航条有一个一级入口。
 *
 * 这些断言钉住的是入口本身成立的四件事，而不是渲染细节：
 * 1. 主区域与侧栏是**同一个 id**（侧栏条目的 id 选中的是 main 里 key 相同的格子；
 *    两处各写一个字面量时，点进去只会看到空白主区域，而且不会有任何报错）；
 * 2. 侧栏标题跟随当前语言（`label` 每次渲染都重新取）；
 * 3. 主页面真的把**现有的** `EcpanCloudPanel` 渲染出来，而不是另写一份配置界面；
 * 4. 返回的 disposer 一次释放两个 slot，重复调用不再触发（卸载/热重载会调不止一次）。
 *
 * harness 是 `panel-space-picker.test.mjs` / `kb-registration.test.mjs` 里 fake 的
 * 最小同形版：`ctx.inject(names, fn)`、`slots.inject(name, fn)`、`slots.register(spec, Component)`，
 * 其中 `slots.inject` 的返回值就是 `register` 的 disposer（官方 Client 就是这个形状，
 * 也见 `dsh-workbench` 的注册代码）。不改那两个基线文件。
 */

function treeText(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(treeText).join('');
  if (node !== null && typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(treeText).join('');
  }
  return '';
}

function byTestId(tree, id) {
  return tree.root.findAll((node) => typeof node.type === 'string' && node.props?.['data-testid'] === id);
}

function one(tree, id) {
  const matches = byTestId(tree, id);
  assert.equal(matches.length, 1, `expected one ${id}, got ${matches.length}`);
  return matches[0];
}

/**
 * The smallest faithful Client Context for this entry.
 *
 * `inject` runs the callback immediately and hands back its result, so `layout`
 * arrives synchronously and the disposer the callback returns is a real disposer
 * — the same relationship the shipped `ctx.inject(['layout'], …)` registration
 * relies on. `register` refuses a duplicate cell instead of silently shadowing
 * one, which is what makes a double registration visible here.
 */
function fakeClient({ locale = 'zh' } = {}) {
  const table = new Map();
  const stops = [];
  const injections = [];
  const translate = translator(locale);

  const slots = {
    inject(name, factory) {
      assert.equal(typeof name, 'string');
      assert.notEqual(name, '');
      assert.equal(typeof factory, 'function', 'slots.inject needs a factory');
      return factory();
    },
    register(spec, Component) {
      const name = spec?.name;
      assert.equal(typeof name, 'string');
      assert.notEqual(name, '');
      assert.equal(typeof Component, 'function');
      const key = spec.id ?? spec.key;
      assert.equal(typeof key, 'string', `${name} needs one non-empty cell key`);
      assert.notEqual(key, '');
      let cells = table.get(name);
      if (cells === undefined) {
        cells = new Map();
        table.set(name, cells);
      }
      assert.equal(cells.has(key), false, `duplicate registration ${name}/${key}`);
      cells.set(key, { spec, Component });
      return () => {
        const live = table.get(name);
        if (live === undefined || !live.has(key)) return;
        live.delete(key);
        if (live.size === 0) table.delete(name);
        stops.push(name);
      };
    },
  };

  const ctx = {
    // `bind` is the shipped seat: it reads the active language at call time.
    locale: { bind: () => translate, register: () => () => undefined },
    slots,
    inject(names, callback) {
      injections.push(names);
      // `['layout']` is this entry's own hop; the plugin's Remote injection is
      // answered with a scoped Context that exposes the nested service.
      if (names.includes('layout')) return callback({ slots });
      const scoped = {
        ...ctx,
        get: (name) => (name === 'remote.ecpanCloud' ? { status: async () => ({}) } : undefined),
      };
      return callback(scoped);
    },
  };

  return {
    ctx,
    injections,
    stops,
    cellsOf: (name) => [...(table.get(name)?.values() ?? [])],
    sizeOf: (name) => table.get(name)?.size ?? 0,
  };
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

async function settle(ms = 0) {
  await TestRenderer.act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
}

async function waitFor(predicate, { timeout = 2500, step = 25 } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeout) {
    if (predicate()) return true;
    await settle(step);
  }
  return Boolean(predicate());
}

/** A cloud Remote whose first load reaches `ready`, so every card is rendered. */
function readyCloud() {
  const ok = (value) => ({ ok: true, value });
  return {
    async status() {
      return ok({ contractVersion: 1, providers: [{ providerId: 'bot-1', connected: true, ready: true }] });
    },
    async settingsGet() {
      return ok({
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
      });
    },
    async sourcesList() { return ok([]); },
    async groupDisksList() { return ok([]); },
  };
}

function cssRule(css, selector) {
  const found = [...css.matchAll(/([^{}]+)\{([^}]*)\}/gu)].find(([, selectors]) => (
    selectors.split(',').some((part) => part.trim() === selector)
  ));
  assert.ok(found, `缺少 CSS 规则 ${selector}`);
  return found[2];
}

function cssDeclaration(body, name) {
  const declaration = body.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}:`));
  return declaration?.slice(name.length + 1).trim();
}

test('主区域与侧栏注册同一个 id，侧栏标题取当前语言', () => {
  const client = fakeClient({ locale: 'zh' });
  const dispose = registerEcpanSpacePage(client.ctx, {});

  const main = client.cellsOf('main');
  const rows = client.cellsOf('sidebar.panellist');
  assert.equal(main.length, 1, '必须注册一个主区域');
  assert.equal(rows.length, 1, '必须注册一个侧栏条目');
  // 这两行就是入口能不能点开的关键：侧栏条目的 id 选中 key 相同的主区域。
  assert.equal(main[0].spec.key, ECPAN_SPACE_PANEL_ID);
  assert.equal(rows[0].spec.id, main[0].spec.key);
  assert.equal(ECPAN_SPACE_PANEL_ID, 'ecpan-cloud');
  assert.equal(rows[0].spec.label(), '云空间');
  assert.equal(rows[0].spec.label(), translator('zh')('spacePageTitle'));
  // 排序必须给出来，否则条目顺序取决于加载先后。
  assert.equal(typeof rows[0].spec.order, 'number');

  dispose();
});

test('英文 Client 的侧栏标题是 Cloud Space', () => {
  const client = fakeClient({ locale: 'en' });
  const dispose = registerEcpanSpacePage(client.ctx, {});
  assert.equal(client.cellsOf('sidebar.panellist')[0].spec.label(), 'Cloud Space');
  assert.equal(client.cellsOf('sidebar.panellist')[0].spec.label(), translator('en')('spacePageTitle'));
  dispose();
});

test('主页面渲染标题、说明和现有的 EcpanCloudPanel', async (t) => {
  const client = fakeClient({ locale: 'zh' });
  const dispose = registerEcpanSpacePage(client.ctx, {});
  t.after(() => dispose());
  const Page = client.cellsOf('main')[0].Component;

  const tree = await render(t, React.createElement(Page, { t: translator('zh') }));

  assert.equal(treeText(one(tree, 'space-page-title')), '云空间');
  assert.equal(treeText(one(tree, 'space-page-description')), '在这里配置云空间接入与知识库来源。');

  // 面板必须是导出的那一个组件，不是复制出来的第二份配置界面。
  assert.equal(tree.root.findAllByType(EcpanCloudPanel).length, 1, '主页面必须直接渲染现有面板');
  const panel = one(tree, 'space-page-panel');
  const panelRoot = panel.findAll((node) => node.type === 'section'
    && String(node.props?.className ?? '').split(/\s+/u).includes('ecpan-cloud'));
  assert.equal(panelRoot.length, 0, '面板不再是自带标题的 section：标题由页面给，面板只出卡片');
  const column = panel.findAll((node) => node.type === 'div'
    && String(node.props?.className ?? '').split(/\s+/u).includes('ecpan-cloud'));
  assert.equal(column.length, 1, '面板的列容器必须出现在主页面里');

  // 页面根是它自己的外壳（居中列），而不是再套一层面板的卡片边框。
  const page = one(tree, 'space-page');
  assert.ok(String(page.props.className).split(/\s+/u).includes('ecpan-space'));
  assert.equal(page.props['aria-labelledby'], 'ecpan-cloud-space-title');
  assert.equal(one(tree, 'space-page-title').type, 'h2');
});

test('Client 没有注入 t 时主页面仍按自身字典渲染', async (t) => {
  const client = fakeClient({ locale: 'zh' });
  const dispose = registerEcpanSpacePage(client.ctx, {});
  t.after(() => dispose());
  const Page = client.cellsOf('main')[0].Component;

  const tree = await render(t, React.createElement(Page, {}));
  assert.equal(treeText(one(tree, 'space-page-title')), '云空间');
  assert.equal(tree.root.findAllByType(EcpanCloudPanel).length, 1);
});

test('主页面声明并渲染 dsh-ecpan-policy 的既有面板插槽', async (t) => {
  const client = fakeClient({ locale: 'zh' });
  const dispose = registerEcpanSpacePage(client.ctx, {});
  t.after(() => dispose());
  const main = client.cellsOf('main')[0];
  assert.deepEqual(main.spec.children?.[ECPAN_POLICY_SLOT], { kind: 'single', scope: 'root' });

  const calls = [];
  const Page = main.Component;
  const tree = await render(t, React.createElement(Page, {
    t: translator('zh'),
    renderSlot(name, owner) {
      calls.push({ name, owner });
      return React.createElement('div', { 'data-testid': 'policy-slot-content' }, 'policy');
    },
  }));

  assert.deepEqual(calls, [{ name: 'ecpan-cloud.policy', owner: { view: 'page' } }]);
  // The helper walks a *tree* (`tree.root.findAll`), so both lookups must start from
  // the tree: passing a node in fails with "cannot read findAll of undefined".
  assert.equal(treeText(one(tree, 'policy-slot-content')), 'policy');
});

test('页面根在全局 main flex 列内自己承担纵向滚动；无 renderSlot 时不渲染策略容器', async (t) => {
  const client = fakeClient({ locale: 'zh' });
  const dispose = registerEcpanSpacePage(client.ctx, {});
  t.after(() => dispose());
  const Page = client.cellsOf('main')[0].Component;
  const tree = await render(t, React.createElement(Page, { t: translator('zh') }));
  const page = one(tree, 'space-page');
  assert.equal(page.props.style?.flex, '1 1 0%');
  assert.equal(page.props.style?.minHeight, 0);
  assert.equal(page.props.style?.overflowY, 'auto');
  assert.equal(byTestId(tree, 'space-page-policy').length, 0);
});

test('策略面板由页面交给 Cloud 面板渲染，位置在云内容开关之后、排障折叠之前', async (t) => {
  const client = fakeClient({ locale: 'zh' });
  const dispose = registerEcpanSpacePage(client.ctx, { remote: { ecpanCloud: readyCloud() }, mounted: true });
  t.after(() => dispose());
  const Page = client.cellsOf('main')[0].Component;
  const tree = await render(t, React.createElement(Page, {
    t: translator('zh'),
    renderSlot: () => React.createElement('div', { 'data-testid': 'policy-slot-content' }, 'policy'),
  }));
  await waitFor(() => byTestId(tree, 'grants-advanced').length === 1);

  // findAll 是先序遍历：这三个的先后就是它们在页面上的先后。
  const order = tree.root.findAll((node) => typeof node.type === 'string'
    && ['sources-panel', 'config-form', 'space-page-policy', 'grants-advanced'].includes(node.props?.['data-testid']))
    .map((node) => node.props['data-testid']);
  assert.deepEqual(order, ['sources-panel', 'config-form', 'space-page-policy', 'grants-advanced']);
});

test('整页只有一个列宽并居中；策略面板被页面框成与 Cloud 卡片同形的卡片', async (t) => {
  const client = fakeClient({ locale: 'zh' });
  const dispose = registerEcpanSpacePage(client.ctx, {});
  t.after(() => dispose());
  const Page = client.cellsOf('main')[0].Component;
  const tree = await render(t, React.createElement(Page, { t: translator('zh') }));
  const css = tree.root.findAll((node) => node.type === 'style')[0].props.children;

  const column = cssRule(css, '.ecpan-space__column');
  assert.equal(cssDeclaration(column, 'max-width'), '960px');
  assert.equal(cssDeclaration(column, 'margin'), '0 auto', '列必须居中，右侧不能整片留白');
  // 两个住户各自的 max-width 都必须被页面取消：否则两条右边线永远对不齐。
  assert.match(css, /\.ecpan-space \.ecpan-cloud\{[^}]*max-width:none/u);
  assert.match(css, /\.ecpan-space \.ecpan-policy\{[^}]*max-width:none/u);
  assert.match(css, /\.ecpan-space \.ecpan-policy\{[^}]*border:1px solid var\(--dsw-alias-border-l2\)/u);
  assert.match(css, /\.ecpan-space \.ecpan-policy\{[^}]*border-radius:12px/u);
  // 颜色仍然只来自 token。
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(/u);
});

test('侧栏图标是内联 SVG，跟随 currentColor 与侧栏尺寸', async (t) => {
  const client = fakeClient();
  const dispose = registerEcpanSpacePage(client.ctx, {});
  t.after(() => dispose());
  const Icon = client.cellsOf('sidebar.panellist')[0].Component;
  assert.equal(typeof Icon, 'function', '图标必须是函数组件（内联 SVG），不是外部图标包的导出');

  const tree = await render(t, React.createElement(Icon, { size: 20, active: true }));
  const svg = tree.root.findByType('svg');
  assert.equal(svg.props.viewBox, '0 0 16 16');
  assert.equal(svg.props.stroke, 'currentColor');
  assert.equal(svg.props.strokeWidth, 1.25);
  assert.equal(svg.props['aria-hidden'], true);
  assert.equal(svg.props.width, 20);
  assert.equal(svg.props.height, 20);
});

test('返回的 disposer 一次释放两个 slot，重复调用不再触发', () => {
  const client = fakeClient();
  const dispose = registerEcpanSpacePage(client.ctx, {});
  assert.equal(client.sizeOf('main'), 1);
  assert.equal(client.sizeOf('sidebar.panellist'), 1);

  dispose();
  assert.equal(client.sizeOf('main'), 0, '主区域必须被释放');
  assert.equal(client.sizeOf('sidebar.panellist'), 0, '侧栏条目必须被释放');
  assert.deepEqual([...client.stops].sort(), ['main', 'sidebar.panellist'].sort());

  // Cordis 的 effect 与 slot fiber 都可能各释放一次：第二次调用必须是空操作。
  dispose();
  assert.equal(client.stops.length, 2, '第二次调用不得重复释放');
});

test('layout 始终没出现时也能安全卸载（不留僵尸条目）', () => {
  const stops = [];
  const ctx = {
    locale: { bind: () => translator('zh') },
    // A Context whose `layout` service never starts: the callback never runs.
    get: () => undefined,
    inject(names, callback) {
      assert.deepEqual(names, ['layout']);
      return { dispose: () => { stops.push('fiber'); } };
    },
  };
  const dispose = registerEcpanSpacePage(ctx, {});
  // 释放发生在 layout 之前：disposer 仍必须把注入 fiber 关掉。
  dispose();
  assert.deepEqual(stops, ['fiber']);
  dispose();
  assert.deepEqual(stops, ['fiber'], '重复释放不得再次关闭 fiber');
});

test('layout 在卸载之后才就绪时不再注册任何条目', () => {
  const client = fakeClient();
  let pending;
  const ctx = {
    ...client.ctx,
    get: () => undefined,
    inject(names, callback) {
      assert.deepEqual(names, ['layout']);
      pending = callback;
      return { dispose: () => undefined };
    },
  };
  const dispose = registerEcpanSpacePage(ctx, {});
  dispose();
  // 一个"已经排上队但尚未执行"的回调：卸载之后才执行，必须什么都不注册。
  pending({ slots: client.ctx.slots });
  assert.equal(client.sizeOf('main'), 0);
  assert.equal(client.sizeOf('sidebar.panellist'), 0);
});

test('apply 只注册云空间入口：插件详情页不再留第二份面板，清理链覆盖两处注册', async () => {
  const client = fakeClient({ locale: 'zh' });
  const effects = [];
  const ctx = {
    ...client.ctx,
    // A Client Context can be asked about a service before it starts; the entry's
    // `ctx.inject(['layout'], …)` hop is only taken on such a Context.
    get: () => undefined,
    effect(factory) { effects.push(factory()); },
    remote: { async $mount() { return () => { effects.push(() => undefined); }; } },
    logger: { warn() {}, info() {} },
  };

  await apply(ctx);

  // 1) 详情页那份同面板不留：两份都能改配置，用户改完会不一致。
  assert.equal(client.sizeOf('plugins.bundle.config'), 0);
  // 2) 一级入口注册好了，且声明了策略子 slot。
  assert.equal(client.cellsOf('main')[0].spec.key, 'ecpan-cloud');
  assert.deepEqual(client.cellsOf('main')[0].spec.children?.[ECPAN_POLICY_SLOT], { kind: 'single', scope: 'root' });
  assert.equal(client.cellsOf('sidebar.panellist')[0].spec.id, 'ecpan-cloud');
  assert.equal(client.cellsOf('sidebar.panellist')[0].spec.label(), '云空间');

  // 3) 清理链真的覆盖了全部注册：按 effect 的逆序释放后一个都不剩。
  for (let index = effects.length - 1; index >= 0; index -= 1) {
    assert.equal(typeof effects[index], 'function');
    effects[index]();
  }
  assert.equal(client.sizeOf('plugins.bundle.config'), 0);
  assert.equal(client.sizeOf('main'), 0);
  assert.equal(client.sizeOf('sidebar.panellist'), 0);
});

test('入口不自己选面板、不监听 DOM、不引外部图标包', async () => {
  const source = await readFile(resolve(root, 'src/client/space-page.mjs'), 'utf8');
  for (const forbidden of ['selectPanel', 'addEventListener', 'document.', 'window.', 'dsh-client-ui-primitives']) {
    assert.equal(source.includes(forbidden), false, `space-page.mjs must not reach for ${forbidden}`);
  }
  // 复用的是现有面板模块和它的 section 外壳，而不是重写配置界面。
  assert.match(source, /from '\.\/panel\.mjs'/u);
  assert.match(source, /ecpan-space__column/u);
  assert.match(source, /ECPAN_SPACE_PANEL_ID = 'ecpan-cloud'/u);
  // 不写死颜色：颜色一律来自 Client 的 token 变量（panel.mjs 的样式表）。
  assert.doesNotMatch(source, /#[0-9a-fA-F]{3,8}\b|rgba?\(/u);
});
