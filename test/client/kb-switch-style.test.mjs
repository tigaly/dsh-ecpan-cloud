import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { KB_TOGGLE_SLOT, apply } from '../../src/client/index.mjs';

/**
 * 开关「看起来和原版不一样」这件事，必须有一条会失败的测试钉住，否则每次改样式都只能靠眼睛。
 *
 * 权威参照不是鲸群插件的拷贝，而是**本机正在运行的 DSH** 里那一份
 * `node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/Switch.module.css`
 * （0.3.0-rc.4）。鲸群插件的 `.agy-switch` 只是它的逐值复刻，所以两者取值一致：
 *
 *   轨道  box-sizing:border-box corner-shape:round border-radius:999px
 *         width:36px height:20px padding:2px border:0 position:relative flex:none
 *         background:var(--dsw-alias-border-l3) cursor:pointer
 *   开态  background:var(--dsw-alias-brand-primary)
 *   禁用  cursor:default opacity:.5
 *   焦点  outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))
 *         outline-offset:2px
 *   滑块  corner-shape:round width:16px height:16px border-radius:50% display:block
 *         background:var(--dsw-alias-label-primary-foreground) transition:transform .12s
 *   关态滑块  background:var(--dsw-alias-switch-thumb)
 *   开态滑块  transform:translate(16px)   ← 不再覆盖底色
 *
 * 插件不能 import Harness Client 包（DSH 插件规范），所以只能逐值复刻；这些断言就是复刻
 * 的合同。改样式时若这里红了，先看是不是偏离了上表，而不是先改测试。
 *
 * 有一条与取值无关的硬规则：样式里读到的每个自定义属性都必须是 `engines.dsh` 下限宿主
 * 真实定义过的名字（清单在 `scripts/dsh-theme-tokens.rc2.json`，由 `scripts/theme-tokens.mjs`
 * 从那个版本的主题包生成）。CSS 变量拼错不会报错，只会静默丢掉整条声明，所以这一条
 * 在**源码**上再验一次，免得只在最后打包那一步才发现。
 */

const INDEX = readFileSync(new URL('../../src/client/index.mjs', import.meta.url), 'utf8');

/** 取出发给浏览器的那一段样式表（模块里的 `PICKER_STYLES`）。 */
function pickerStyles(source) {
  const match = source.match(/const PICKER_STYLES = `([\s\S]*?)`;/u);
  assert.ok(match, 'PICKER_STYLES 必须还在 src/client/index.mjs 里');
  return match[1];
}

/**
 * 把一段 CSS 切成 `{ selector, body, scope }`。`@media` 这类块本身保留一条，并且**递归**
 * 把内层规则也展平出来，`scope` 记下所在的 at-rule 前导。
 *
 * 为什么必须递归：把 `font-weight:700` 或字面色值塞进 `@media` 里，如果只解析顶层，
 * "不得加粗 / 不得字面色值" 这两组断言就会静默漏检——这是我在 #44 里自己点出来的盲点。
 */
function rulesOf(css, scope = null) {
  const rules = [];
  let index = 0;
  while (index < css.length) {
    const open = css.indexOf('{', index);
    if (open === -1) break;
    const selector = css.slice(index, open).trim();
    let depth = 1;
    let cursor = open + 1;
    while (cursor < css.length && depth > 0) {
      const char = css[cursor];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      cursor += 1;
    }
    const body = css.slice(open + 1, cursor - 1);
    rules.push({ selector, body, scope });
    if (selector.startsWith('@')) {
      rules.push(...rulesOf(body, scope === null ? selector : `${scope} ${selector}`));
    }
    index = cursor;
  }
  return rules;
}

/** 一条规则的声明表；值里的 `:`（`color-mix(...)` 等）不会被误切。 */
function declarations(body) {
  const found = new Map();
  for (const chunk of body.split(';')) {
    const colon = chunk.indexOf(':');
    if (colon === -1) continue;
    const name = chunk.slice(0, colon).trim();
    if (name === '' || name.startsWith('@')) continue;
    found.set(name, chunk.slice(colon + 1).trim());
  }
  return found;
}

const STYLES = pickerStyles(INDEX);
const RULES = rulesOf(STYLES).filter((rule) => !rule.selector.startsWith('@'));

function rule(selector) {
  const matches = matchingRules(selector);
  return matches.find((candidate) => candidate.scope === null) ?? matches[0];
}

/** 所有命中该选择器的规则（含 `@media` 内层），用于检查"有没有第二条"。 */
function matchingRules(selector) {
  return RULES.filter((candidate) => candidate.selector.split(',').map((part) => part.trim()).includes(selector));
}

function decls(selector) {
  const found = rule(selector);
  assert.ok(found, `样式里必须有 ${selector}`);
  return declarations(found.body);
}

/**
 * 归一化后比较：空白、`translateX`/`translate`、`.12s`/`120ms`、`flex:none`/`0 0 auto`。
 * 比较的是「等价写法」，不是逐字符相同——换一种等价写法不该让测试红。
 */
function norm(value) {
  return String(value)
    .replace(/\s+/gu, '')
    .replace(/translateX\(/gu, 'translate(')
    .replace(/(\d*\.?\d+)s/gu, (_all, seconds) => `${Number(seconds) * 1000}ms`)
    .replace(/^none$/u, '00auto');
}

/** 一条声明里**首先**引用的 token。带回退值时，回退只是兜底，主值仍是第一个。 */
function primaryToken(value) {
  const match = String(value).match(/var\(\s*(--[a-z0-9-]+)/u);
  return match?.[1];
}

/** 一条声明里所有 `var()` 用法，含是否有回退值。 */
function tokenUses(value) {
  return [...String(value).matchAll(/var\(\s*(--[a-z0-9-]+)\s*(,)?/gu)]
    .map((match) => ({ token: match[1], hasFallback: match[2] === ',' }));
}

function assertDecl(selector, property, expected, note = '') {
  const table = decls(selector);
  assert.ok(table.has(property), `${selector} 必须声明 ${property}${note ? `（${note}）` : ''}`);
  assert.equal(norm(table.get(property)), norm(expected), `${selector} 的 ${property} 必须是 ${expected}${note ? `（${note}）` : ''}`);
}

function assertToken(selector, property, expectedToken, note = '') {
  const table = decls(selector);
  assert.ok(table.has(property), `${selector} 必须声明 ${property}${note ? `（${note}）` : ''}`);
  assert.equal(primaryToken(table.get(property)), expectedToken,
    `${selector} 的 ${property} 主 token 必须是 ${expectedToken}，实际 ${table.get(property)}${note ? `（${note}）` : ''}`);
}

/* ---- 轨道 ---------------------------------------------------------------- */

test('开关轨道：尺寸与圆角必须与 DSH 原生 Switch 逐值一致（36×20 / padding 2 / radius 999 / corner-shape round）', () => {
  const track = '.ecpan-kb__switch';
  assertDecl(track, 'width', '36px');
  assertDecl(track, 'height', '20px');
  assertDecl(track, 'padding', '2px');
  assertDecl(track, 'border-radius', '999px');
  assertDecl(track, 'corner-shape', 'round', '圆角是 DSH 新写法，缺了在部分浏览器上会是异形胶囊');
  assertDecl(track, 'box-sizing', 'border-box');
  assertDecl(track, 'border', '0');
  assertDecl(track, 'position', 'relative');
  assertDecl(track, 'cursor', 'pointer');
  // 原生是 `flex:none`，等价写法 `flex:0 0 auto` 也接受（norm 会把两者归一）。
  assertDecl(track, 'flex', 'none');
});

test('轨道底色：关态主 token 必须是 border-l3、开态是 brand-primary（用户说的“微妙不同”就是这里的 l2/l3）', () => {
  assertToken('.ecpan-kb__switch', 'background', '--dsw-alias-border-l3', '原生 Switch 的关态轨道色');
  assertToken('.ecpan-kb__switch[aria-checked=true]', 'background', '--dsw-alias-brand-primary');
  // 回退值可以是 l2（老宿主退回今天的观感），但主值不能还是 l2。
  const uses = tokenUses(decls('.ecpan-kb__switch').get('background'));
  assert.equal(uses[0]?.token, '--dsw-alias-border-l3');
  assert.ok(uses.length === 1 || uses[1]?.token === '--dsw-alias-border-l2',
    '轨道色的回退值只应该是 border-l2，其它色号会让老宿主偏得更远');
});

/* ---- 滑块 ---------------------------------------------------------------- */

test('滑块：16×16、50% 圆角、底色 label-primary-foreground；关态 switch-thumb；开态 translate(16px) 且不再覆盖底色', () => {
  const thumb = '.ecpan-kb__thumb';
  assertDecl(thumb, 'width', '16px');
  assertDecl(thumb, 'height', '16px');
  assertDecl(thumb, 'border-radius', '50%');
  assertDecl(thumb, 'corner-shape', 'round');
  assertDecl(thumb, 'display', 'block');
  assertToken(thumb, 'background', '--dsw-alias-label-primary-foreground');
  const transition = decls(thumb).get('transition') ?? '';
  assert.match(norm(transition), /transform/u, '动效必须作用在 transform 上');
  assert.match(norm(transition), /120ms/u, `原生是 .12s，归一后应为 120ms，实际 ${transition}`);

  assertToken('.ecpan-kb__switch[aria-checked=false] .ecpan-kb__thumb', 'background', '--dsw-alias-switch-thumb',
    '关态滑块读 switch-thumb，两种主题下都保持同一种“亮”');

  const onThumb = decls('.ecpan-kb__switch[aria-checked=true] .ecpan-kb__thumb');
  assert.equal(norm(onThumb.get('transform')), norm('translate(16px)'), '开态滑块位移必须是 16px');
  assert.ok(!onThumb.has('background'),
    '开态滑块不得再覆盖底色：原版开态沿用 label-primary-foreground，覆盖成 bg-base 会让滑块在深色下变暗');
});

/* ---- 状态 ---------------------------------------------------------------- */

test('禁用与未知：禁用 opacity .5 + cursor default；mixed 必须有视觉处理，三条 aria-checked 选择器都要有', () => {
  const disabled = decls('.ecpan-kb__switch:disabled');
  assert.equal(norm(disabled.get('opacity')), norm('.5'));
  assert.equal(disabled.get('cursor'), 'default');

  const mixed = decls('.ecpan-kb__switch[aria-checked=mixed] .ecpan-kb__thumb');
  assert.ok(mixed.has('opacity') || mixed.has('background') || mixed.has('filter'),
    'mixed（状态未知）必须有自己的视觉处理，否则看起来就是一个确定的开或关');

  for (const state of ['true', 'false', 'mixed']) {
    assert.ok(rule(`.ecpan-kb__switch[aria-checked=${state}] .ecpan-kb__thumb`) ?? rule(`.ecpan-kb__switch[aria-checked=${state}]`),
      `aria-checked=${state} 必须至少有一条规则，否则状态落在样式外`);
  }
});

test('焦点环：宽度/颜色必须读 DSH 的 focus-ring token（带原生同款回退）且偏移 2px，不得用 brand-primary 顶替', () => {
  const outline = decls('.ecpan-kb__switch:focus-visible').get('outline') ?? '';
  const uses = tokenUses(outline);
  assert.equal(uses[0]?.token, '--dsw-focus-ring-width', `焦点环宽度要读 --dsw-focus-ring-width，实际 ${outline}`);
  assert.equal(uses[1]?.token, '--dsw-focus-ring-color', `焦点环颜色要读 --dsw-focus-ring-color，实际 ${outline}`);
  // 回退色可以是别的（brand-primary 是最内层兜底即可），但**主值**必须是主题焦点环；
  // 判断只看第一个 token，避免把 `var(--dsw-focus-ring-color, …brand-primary)` 误判成错。
  assert.ok(uses.length === 2 || uses[2]?.token !== '--dsw-focus-ring-width',
    '焦点环宽度只应该出现在第一位');
  assert.equal(norm(decls('.ecpan-kb__switch:focus-visible').get('outline-offset')), norm('2px'));
});

/* ---- 皮肤来源 ------------------------------------------------------------ */

test('开关相关规则只允许用 DSH token，不得出现字面色值', () => {
  const switchRules = RULES.filter((candidate) => candidate.selector.includes('ecpan-kb__switch')
    || candidate.selector.includes('ecpan-kb__thumb'));
  assert.ok(switchRules.length >= 4, '开关规则数量异常');
  for (const candidate of switchRules) {
    for (const literal of [/#[0-9a-f]{3,8}\b/iu, /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\(/iu]) {
      assert.doesNotMatch(candidate.body, literal, `${candidate.selector} 出现字面色值`);
    }
    for (const match of candidate.body.matchAll(/var\(\s*(--[a-z0-9-]+)/gu)) {
      assert.match(match[1], /^--dsw-/u, `${candidate.selector} 使用了非 DSH token：${match[1]}`);
    }
  }
});

test('hover：只允许一条规则、走宿主的半透明叠色、且必须包在 (hover:hover) 守卫里', () => {
  // 原生三处 chip 的 hover 都是 `@media (hover:hover){…:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}`。
  // 两个真实踩过的坑：①`--dsw-alias-bg-layer-2` 在浅色主题下与底色同为白（neutral-bluish-00），
  // hover 前后像素完全相同；②没有 media 守卫时，触摸设备点按后会留下一个"看着像被选中"的底色，
  // 而分组规则与被它替换掉的旧规则同特异性，谁生效只能靠书写顺序——所以重复规则必须为 0。
  for (const selector of [
    '.ecpan-kb__trigger:hover:not(:disabled)',
    '.ecpan-kb__row:hover:not(:disabled)',
    '.ecpan-kb__action:hover:not(:disabled)',
  ]) {
    const matches = matchingRules(selector);
    assert.equal(matches.length, 1, `${selector} 只允许有一条规则，实际 ${matches.length} 条（重复规则让谁生效取决于顺序）`);
    const [hover] = matches;
    assert.ok(hover.scope?.includes('hover:hover'),
      `${selector} 必须包在 @media (hover:hover) 里，否则触摸设备点按后会残留 hover 底色；实际 ${hover.scope ?? '无守卫'}`);
    const background = declarations(hover.body).get('background');
    assert.ok(background, `${selector} 必须声明 hover 底色`);
    assert.equal(primaryToken(background), '--dsw-alias-interactive-bg-hover',
      `${selector} 的 hover 底色必须是主题的半透明叠色，实际 ${background}`);
  }
});

test('解析器自检：@media 内层规则会被展平（否则把加粗/字面色值藏进媒体查询就能绕过断言）', () => {
  const flat = rulesOf('@media (hover:hover){.probe{font-weight:700;background:#fff}}');
  const inner = flat.filter((candidate) => candidate.selector === '.probe');
  assert.equal(inner.length, 1, '@media 里的规则必须被展平出来');
  assert.equal(inner[0].scope, '@media (hover:hover)', '展平后必须记住它所在的 at-rule');
  assert.match(inner[0].body, /font-weight:700/u);
  // 反过来也验一次：真正写在 @media 里的东西，字体断言能看见。
  const bold = flat.filter((candidate) => {
    const raw = declarations(candidate.body).get('font-weight');
    return typeof raw === 'string' && /^\d+$/u.test(raw) && Number(raw) > 400;
  });
  assert.equal(bold.length, 1, '媒体查询里的 font-weight 必须能被字体断言抓到');
});

/* ---- 字体 ---------------------------------------------------------------- */

test('弹层内一律不加粗：不得出现 font-weight>400（标题、trigger、行、按钮、注释）', () => {
  const weighted = [];
  for (const candidate of RULES) {
    const table = declarations(candidate.body);
    if (!table.has('font-weight')) continue;
    const raw = table.get('font-weight');
    if (/^(?:bold|bolder)$/iu.test(raw)) weighted.push([candidate.selector, raw]);
    else if (/^\d+$/u.test(raw) && Number(raw) > 400) weighted.push([candidate.selector, raw]);
  }
  assert.deepEqual(weighted, [], `这些选择器仍在加粗：${weighted.map(([s, w]) => `${s}=${w}`).join('、')}`);
  // 标题如果被删得只剩空规则也无妨，但不能有 weight。
  const head = rule('.ecpan-kb__head-label');
  if (head) assert.ok(!declarations(head.body).has('font-weight'), '弹层标题不得自带 font-weight');
});

/* ---- 无障碍边界 ---------------------------------------------------------- */

test('prefers-reduced-motion 必须同时关掉滑块位移（不能只关箭头）', () => {
  const reduced = rulesOf(STYLES).find((candidate) => candidate.selector.startsWith('@media')
    && candidate.selector.includes('prefers-reduced-motion'));
  assert.ok(reduced, '必须保留 prefers-reduced-motion 分支');
  assert.match(reduced.body, /\.ecpan-kb__thumb\s*\{[^}]*transition:\s*none/u,
    '滑块位移属于动画，减动效时必须一并关掉');
});

/* ---- 与构建门禁的接缝 ---------------------------------------------------- */

const MANIFEST = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const CHECK_SOURCE = readFileSync(new URL('../../scripts/check.mjs', import.meta.url), 'utf8');

/** `engines.dsh` 下限里的 rc 号；清单文件名用它拼，而不是各处硬编码。 */
function floorRelease() {
  const floor = String(MANIFEST.engines?.dsh ?? '');
  const release = floor.match(/rc\.(\d+)/u)?.[1];
  assert.ok(release, `engines.dsh 必须写清 rc 版本，实际 ${floor}`);
  return release;
}

/**
 * 门禁**真正读**的那些清单。
 *
 * 从 `check.mjs` 的读取语句里取，而不是在这里写死文件名：写死的话，升级宿主后测试还在读
 * 旧清单，会一边绿一边验着过期的东西。取全部而不是第一处，是为了给"显式支持多版本"
 * 留出空间——只要那份清单真的被门禁读，它就合法；没被读的才是残留（历史案例：未跟踪的
 * `scripts/dsh-theme-tokens.rc4.json`，454 项，两个主题包的 `src/styles` 都不声明
 * `--dsw-desktop-window-tint`，而 `check.mjs` 只读 rc2，于是全量测试唯一红就是下面那条）。
 */
function gateInventoryNames() {
  const matches = [...CHECK_SOURCE.matchAll(/readFile\(resolve\(root,\s*'scripts\/(dsh-theme-tokens\.rc\d+\.json)'\)/gu)]
    .map((match) => match[1]);
  assert.ok(matches.length > 0, "check.mjs 必须用 readFile(resolve(root, 'scripts/dsh-theme-tokens.rcN.json')) 读清单");
  return [...new Set(matches)];
}

test('样式读到的每个自定义属性都必须在下限宿主的真实清单里（拼错的名字在这里就红，不必等到打包）', () => {
  // 清单与门禁同源：scripts/check.mjs 读的是同一个 JSON。这里只是提前到源码层，
  // 并且把「不是 --dsw-* 也不是插件自有的 --ecpan-*」也一并挡掉。
  // 白名单永远按**下限**那一版验：高版本的清单更全，拿它验会让"下限宿主上缺 token"漏过去。
  const floorInventory = `dsh-theme-tokens.rc${floorRelease()}.json`;
  const inventoryUrl = new URL(`../../scripts/${floorInventory}`, import.meta.url);
  const inventory = new Set(JSON.parse(readFileSync(inventoryUrl, 'utf8')));
  assert.ok(inventory.size > 100, `token 清单太小（${inventory.size}），生成脚本可能跑错了目录`);
  assert.ok(inventory.has('--dsw-alias-border-l3') && inventory.has('--dsw-focus-ring-width'),
    '清单必须包含原生 Switch 用的那两个 token，否则它不可能是 rc.2 主题包的真实清单');

  const unknown = [];
  for (const match of STYLES.matchAll(/var\(\s*(--[a-z0-9-]+)/gu)) {
    const token = match[1];
    if (token.startsWith('--ecpan-')) continue;
    if (!/^--dsw-/u.test(token)) unknown.push(`${token}（既不是 --dsw-* 也不是 --ecpan-*）`);
    else if (!inventory.has(token)) unknown.push(token);
  }
  assert.deepEqual([...new Set(unknown)], [],
    `这些 token 在 engines.dsh 下限（${MANIFEST.engines?.dsh}）的主题清单里不存在：${[...new Set(unknown)].join('、')}`);
});

test('token 清单必须与 engines.dsh 的下限同版本，且 scripts/ 里不得留下门禁不读的清单', () => {
  const floor = String(MANIFEST.engines?.dsh ?? '');
  const floorInventory = `dsh-theme-tokens.rc${floorRelease()}.json`;
  const gateInventories = gateInventoryNames();
  assert.ok(gateInventories.includes(floorInventory),
    `engines.dsh=${floor}，门禁却只读 ${gateInventories.join('、')}：升级宿主后必须重生成清单，`
    + '不能让门禁拿着高版本的清单假装下限也支持');

  // 多版本本身没问题，问题是"多出来的那份没人读"：它会让"用的是哪版清单"取决于文件名
  // 排序或某次手滑，而不是取决于 engines.dsh。要么删掉，要么让 check.mjs 显式支持多版本。
  const orphans = readdirSync(new URL('../../scripts/', import.meta.url))
    .filter((name) => /^dsh-theme-tokens\.rc\d+\.json$/u.test(name))
    .filter((name) => !gateInventories.includes(name));
  assert.deepEqual(orphans, [],
    `scripts/ 里有门禁不读的清单：${orphans.join('、') || '（无）'}。`
    + '这类残留（例如未跟踪的 rc4 清单）会让合并后的 `npm test` 红：删掉它，'
    + '或让 check.mjs 显式读多版本并在测试里写清用哪一份。');
});

/* ---- CSS 与 DOM 的接缝 ---------------------------------------------------- */

/**
 * 最小可用 Client 上下文：`slots.inject` 直接执行工厂，`slots.register` 留下组件，
 * `get()` 走 `remote.ecpanCloud`。与 kb-surfaces.test.mjs 里的同名工具同构，只保留
 * 这条测试要用的部分。
 */
function clientContext(remote) {
  const cells = new Map();
  const ctx = {
    cells,
    warnings: [],
    locale: { register: () => () => {} },
    remote,
    get(name) {
      return name === 'remote.ecpanCloud' ? ctx.remote.ecpanCloud : undefined;
    },
    slots: {
      inject(_name, factory) {
        return factory();
      },
      register(options, component) {
        const list = cells.get(options?.name) ?? [];
        list.push({ options, component });
        cells.set(options?.name, list);
        return () => {};
      },
    },
    async inject(_names, callback) {
      await callback(ctx);
      return { dispose() {} };
    },
    effect(factory) {
      factory();
    },
    logger: { warn: (...args) => ctx.warnings.push(args), info: (...args) => ctx.warnings.push(args) },
  };
  return ctx;
}

/** 把 Remote 做得和真实 `apply()` 解析的形状一致：`remote.ecpanCloud.kbStatus(sessionId)`。 */
function switchRemote(row) {
  const calls = [];
  return {
    calls,
    remote: {
      async $mount() { return () => {}; },
      commands: {
        execute(_agent, command) {
          calls.push(command);
          return Promise.resolve({ ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'ok' } } });
        },
      },
      ecpanCloud: { async kbStatus() { return row(); } },
    },
  };
}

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

async function mountOpen(ctx) {
  const cell = (ctx.cells.get(KB_TOGGLE_SLOT) ?? [])[0];
  assert.ok(cell, 'conversation.input.left 必须注册知识库控件');
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  let renderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(cell.component, { sessionId: 'session-1' }));
    await settle();
  });
  const tree = () => renderer.toJSON();
  const find = (key, value) => walk(tree()).filter((node) => node.props?.[key] === value);
  const trigger = find('data-kb-trigger', 'true')[0];
  assert.ok(trigger, '必须能找到下拉按钮');
  await TestRenderer.act(async () => { trigger.props.onClick(); await settle(); });
  return { renderer, tree, find };
}

test('CSS 与 DOM 接缝：样式钉的 class 必须真的是发射出来的 class，aria-checked 必须是渲染出的那两种可达值', async () => {
  // `mixed` 不在这里：整条控件在「未知」读数下是 disabled 的，弹层根本打不开，
  // 所以 mixed 规则属于防御性样式，由上面的样式测试保证存在即可。
  const rows = [
    { enabled: true, selectedRoots: [], authorizedRoots: [{ rootId: 'group-disk-1', title: '甲空间' }] },
    { enabled: false, selectedRoots: [], authorizedRoots: [{ rootId: 'group-disk-1', title: '甲空间' }] },
  ];
  const seen = new Set();
  for (const row of rows) {
    const { remote } = switchRemote(() => row);
    const ctx = clientContext(remote);
    await apply(ctx);
    const mounted = await mountOpen(ctx);
    const switchNode = mounted.find('role', 'switch')[0];
    assert.ok(switchNode, `读数 ${JSON.stringify(row)} 下必须渲染出开关`);
    assert.equal(switchNode.props.className, 'ecpan-kb__switch', '样式选择器 .ecpan-kb__switch 必须落在按钮上');

    const thumbs = walk(switchNode).filter((node) => node.props?.className === 'ecpan-kb__thumb');
    assert.equal(thumbs.length, 1, '开关里必须有且只有一个 .ecpan-kb__thumb');

    // 样式是 `[aria-checked=true]` 这类字面选择器，属性值必须真的是 'true'/'false' 才匹配。
    const checked = switchNode.props['aria-checked'];
    assert.equal(typeof checked, 'boolean', `可达读数下 aria-checked 必须是布尔值，实际 ${String(checked)}`);
    seen.add(String(checked));
    await TestRenderer.act(() => mounted.renderer.unmount());
  }
  assert.deepEqual([...seen].sort(), ['false', 'true'], '开/关两种读数都必须真的渲染出来，测试才有意义');
});

test('“不加粗”也要在 DOM 层成立：控件里不得出现 b/strong 或内联 font-weight', async () => {
  // 只测 CSS 不够：`<strong>` / `<b>` 会被 UA 样式表加粗，内联 style 更是绕过整张样式表。
  const row = { enabled: true, selectedRoots: [], authorizedRoots: [{ rootId: 'group-disk-1', title: '甲空间' }] };
  const { remote } = switchRemote(() => row);
  const ctx = clientContext(remote);
  await apply(ctx);
  const mounted = await mountOpen(ctx);
  const nodes = walk(mounted.tree());
  const boldTags = nodes
    .map((node) => node.type)
    .filter((type) => typeof type === 'string' && /^(?:b|strong)$/iu.test(type));
  assert.deepEqual(boldTags, [], '控件里出现 b/strong 就会被浏览器加粗');
  for (const node of nodes) {
    const inline = node.props?.style;
    if (inline && typeof inline === 'object') {
      assert.equal(inline.fontWeight, undefined, `内联 font-weight 绕过了样式表：${JSON.stringify(inline)}`);
    }
  }
  await TestRenderer.act(() => mounted.renderer.unmount());
});
