import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * `npm run check` third stage: the manifest and the produced bundle.
 *
 * These are the properties a DSH host or a reviewer will otherwise have to rediscover
 * by loading the package: the compatibility gate, the exports, the patch row, the
 * absence of a second IM channel owner, the inlined cloud-only pool, and the
 * absence of machine-specific absolute paths.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));

assert.equal(manifest.name, '@tigaly/dsh-ecpan-cloud');
assert.equal(manifest.private, false);
// 版本号的**形状**是契约，具体数字不是：这里曾经写死 `'0.2.0'`，之后每发一次版
// `npm run check` 都红，门禁因此变成"已知红灯"，谁也不再读它 —— 一个永远失败的门禁
// 等于没有门禁。真正要保证的是：合法语义化版本、与 lockfile 一致、且不是占位符。
assert.match(manifest.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u,
  'manifest.version must be a plain semantic version');
assert.notEqual(manifest.version, '0.0.0', 'manifest.version must not be a placeholder');
assert.equal(manifest.type, 'module');
  assert.equal(manifest.main, './lib/index.js');
  assert.equal(manifest.exports?.['.'], './lib/index.js');
  assert.equal(manifest.exports?.['./client'], './lib/client.js');
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(manifest.dsh?.client?.platform, 'web');
  for (const injection of [
    '@deepseek-ai/dsh-api-remotes', '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-plugin-manager',
  ]) assert.ok(manifest.dsh.client.inject.includes(injection), `missing Client injection ${injection}`);
assert.ok(manifest.files.includes('lib'), 'files must include lib');
assert.ok(manifest.files.includes('vendor'), 'files must include vendored provenance');
assert.ok(manifest.files.includes('cordis.patch.yml'), 'files must include cordis.patch.yml');

// `engines.dsh` is the compatibility gate DSH applies at load time. The desktop
// runtime is on 0.3.0-rc.2 and the official IM bundle pins its peers exactly, so a
// lower range makes the whole stack go pending (MIGRATION.md §8 item 8).
assert.equal(manifest.engines?.node, '>=22.19');
assert.equal(manifest.engines?.dsh, '^0.3.0-rc.2');
  assert.equal(manifest.peerDependencies?.['@deepseek-ai/cordis'], '~4.2.0');
  assert.equal(manifest.peerDependencies?.['@deepseek-ai/dsh-typert-protocol'], '0.3.0-rc.2');
  assert.equal(manifest.peerDependenciesMeta?.['@deepseek-ai/dsh-typert-protocol']?.optional, true);
  assert.equal(manifest.dependencies, undefined, 'this package must stay dependency-free at runtime');

const buildScript = await readFile(resolve(root, 'scripts/build.mjs'), 'utf8');
  assert.ok(buildScript.includes("'@deepseek-ai/cordis'"), 'the cordis peer must be external in build.mjs');
  assert.ok(buildScript.includes("'@deepseek-ai/dsh-typert-protocol'"), 'the optional Remote peer must be external');

const patch = await readFile(resolve(root, 'cordis.patch.yml'), 'utf8');
assert.match(patch, /id:\s*ecpan-cloud\s*$/m);
assert.match(patch, /name:\s*['"]?@tigaly\/dsh-ecpan-cloud['"]?\s*$/m);
// The plugin inserts its own row and must not disable or patch the official
// im-connector row: it is a consumer of that row's `ctx.ecpanClient`. Comments are
// stripped first, because they are allowed to explain that decision.
const patchBody = patch.split(/\r?\n/u).filter((line) => !line.trimStart().startsWith('#')).join('\n');
assert.doesNotMatch(patchBody, /disabled:\s*true/);
assert.doesNotMatch(patchBody, /im-connector/u);

const lib = resolve(root, 'lib/index.js');
const bundle = await readFile(lib, 'utf8');
assert.ok(bundle.length > 0, 'empty bundle');
const roots = new Set([root, await realpath(root)]);
for (const sourceRoot of roots) {
  for (const separator of ['\\', '/']) {
    const absolute = sourceRoot.split(/[\\/]/).join(separator);
    assert.ok(!bundle.includes(absolute), `bundle contains a source absolute path: ${absolute}`);
  }
}
assert.ok(!bundle.includes('file:///'), 'bundle contains a file URL');
assert.ok(!/(?:\/\/|\/\*+|\*)\s*(?:TODO\b|PLACEHOLDER\b|Not implemented\b)/iu.test(bundle),
  'bundle contains an unfinished implementation comment');
for (const match of bundle.matchAll(/(?:from\s*|import\s*)["'](@deepseek-ai\/[^"']+)["']/gu)) {
  assert.ok(Object.hasOwn(manifest.peerDependencies, match[1]), `bundle has a non-peer DeepSeek import: ${match[1]}`);
}

// The official connector remains the only EcpanChannel/message-binding owner.
for (const forbidden of ['addBinding(', 'new EcpanChannel', 'createEcpanChannel',
  'chrome-remote-interface']) {
  assert.ok(!bundle.includes(forbidden), `bundle must not contain ${forbidden}`);
}
for (const required of ['CdpTargetPool', 'portalCookieAccountResolver', '127.0.0.1:9222']) {
  assert.ok(bundle.includes(required), `vendored cloud transport is missing ${required}`);
}
assert.doesNotMatch(bundle, /(?:from\s*|import\s*)["']@ecpan\//u,
  'vendored @ecpan packages must be inlined, not left as runtime imports');

const exported = await import(pathToFileURL(lib).href);
assert.equal(exported.name, 'ecpan-cloud');
// `inject` 必须**为空**：声明 `ecpanClient` 会让本插件在上游连接器没起来时永远 pending，
// 而连接器把 `ecpanClient` 提供出来的时间点本来就晚于本插件的 apply（冷启动实测差约
// 300ms）。所以这里断言"不要硬依赖"，同时确认懒解析存在——否则协议一改回去，
// 面板就会重新变成"未就绪"，而那种静默降级没有任何测试会失败。
assert.deepEqual(exported.inject, [],
  'the plugin must not hard-depend on ecpanClient; it resolves the client lazily');
assert.ok(bundle.includes("ctx.get('ecpanClient')") || bundle.includes('get("ecpanClient")'),
  'the bundle must still resolve ecpanClient lazily at call time');
assert.equal(typeof exported.apply, 'function');
assert.equal(typeof exported.installEcpanCloud, 'function');
  assert.equal(typeof exported.createEcpanCloudService, 'function');
  assert.equal(typeof exported.createEcpanCloudManagement, 'function');
  assert.equal(typeof exported.provideEcpanCloudRemote, 'function');
  assert.ok(exported.ECPAN_CLOUD_REMOTE_METHODS.includes('settingsGet'));
  assert.ok(exported.ECPAN_CLOUD_REMOTE_METHODS.includes('grantsRevoke'));
assert.equal(typeof exported.createEcpanCloudTransportProvider, 'function');
assert.equal(typeof exported.EcpanCloudTransportProvider, 'function');
assert.equal(typeof exported.TRANSPORT_OPERATIONS['wps.readWord'], 'object');
assert.equal(exported.CONTRACT_VERSION, 1);
  assert.ok(isAbsolute(lib) && !relative(root, lib).startsWith('..'));

const client = await readFile(resolve(root, 'lib/client.js'), 'utf8');
assert.ok(client.includes('window.__ModuleLoader__.load'), 'Client must use the DSH module loader');
assert.ok(client.includes(manifest.name), 'Client module id must equal the real package name');
assert.ok(client.includes('sidebar.panellist'), 'panel must register the left-rail entry (single entry point)');
assert.ok(!client.includes('plugins.bundle.config'), 'the plugin-detail outlet must be gone: two places that edit the same config drift apart');
assert.ok(!/node:(?:fs|path|crypto|os)/u.test(client), 'Client bundle must stay browser-safe');
for (const specifier of ['react', 'zod']) {
  assert.ok(client.includes(`require("${specifier}")`) || client.includes(`require('${specifier}')`),
    `Client must leave ${specifier} to the Web shell module table`);
}
// 主题 token：按**下限宿主的真实清单**做白名单，而不是手写黑名单。
//
// 这里曾经是 6 条手写字面量（label-tertiary / border-l3 / state-business-primary /
// state-warning-primary / interactive-bg-hover / dsw-focus-ring），断言「客户端不得出现」，
// 理由是「absent from DSH 0.3.0-rc.2」。实测两条都不成立：`engines.dsh = ^0.3.0-rc.2`
// 对应的 `@deepseek-ai/dsh-client-ui-theme@0.3.0-rc.2` 在 `src/styles/design-platform.css`
// 里定义了 border-l3 / label-tertiary / state-business-primary / interactive-bg-hover /
// switch-thumb，`src/styles/focus.css` 定义了 focus-ring-*；同版本的
// `dsh-client-ui-primitives` 自己的 `Switch.module.css` 正用着
// `var(--dsw-alias-border-l3)` 和 `var(--dsw-focus-ring-width)`。禁令的代价是开关轨道
// 比原版浅一档、焦点圈与原生控件不一致——差异小到只能靠眼睛发现，所以它一直没被修。
//
// 白名单是从那个包直接生成的（`scripts/dsh-theme-tokens.rc2.json`，重生成方式见
// `scripts/theme-tokens.mjs`），因此它同时挡住**真正不存在**和**拼错**的 token：
// 真名是 `state-warn-primary`，从来就没有 `state-warning-primary`。这比罗列 6 个
// 禁止名字更强，不是更松。
const themeTokens = new Set(JSON.parse(
  await readFile(resolve(root, 'scripts/dsh-theme-tokens.rc2.json'), 'utf8'),
));
const usedCustomProps = new Set([...client.matchAll(/var\(\s*(--[a-z0-9-]+)/gu)].map((match) => match[1]));
for (const token of usedCustomProps) {
  // 插件自有变量（本 bundle 自己定义）不在宿主清单里，按前缀放行。
  if (token.startsWith('--ecpan-')) continue;
  assert.match(token, /^--dsw-/u,
    `Client reads ${token}, which is neither a DSH theme token nor a plugin-owned --ecpan-* property`);
  assert.ok(themeTokens.has(token),
    `Client reads ${token}, which DSH 0.3.0-rc.2 does not define`
    + '（升级 engines.dsh 时用 scripts/theme-tokens.mjs 重生成 scripts/dsh-theme-tokens.rc2.json）');
}
// 颜色只能来自主题 token：任何字面色值都意味着这块 UI 在换主题时会走样。
//
// 这一条是对着**打包产物文本**扫的，所以它天然覆盖 `@media` 内层声明——规则级解析器
// （测试侧按选择器拆 `{...}` 的那种）在遇到 `@media` 时容易只看到外层一条规则，
// 里面写了什么就看漏了（这正是 @tester 指出的既有盲点）。这里的 `color-mix(` 是
// 允许的：它唯一的用途是把一个 token 混成半透明，参数里仍然是 token。
for (const literal of [
  /#[0-9a-f]{3,8}\b/iu,
  /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\(/iu,
]) {
  const found = client.match(literal);
  assert.equal(found, null,
    `Client carries a literal colour (${found?.[0]}): colour must come from a --dsw-* theme token`);
}

// 字重上限：宿主自己的面板皮肤以 500 为主（600 只用于卡片名等少数角色，无 650），
// 所以客户端产物里任何 >500 的字重都是我们比宿主更重的地方——用户两次提到"字体不用加粗"，
// 这里把它变成会自己变红的门禁，而不是每次靠眼睛发现。
const MAX_CLIENT_FONT_WEIGHT = 500;
// 两种写法都要看：CSS 的 `font-weight: 650`，和 React 内联样式的 `fontWeight: 650`
// （结果卡片的标题就是后者——它不在 CSS 文本里，第一版门禁因此漏掉了它）。
// 关键字也要拦：`bold`/`bolder` 与 700 等价，只匹配数字等于给它们留了后门。
for (const match of client.matchAll(/font-?weight\s*:\s*(?:["'`]?)(\d{3}|bold|bolder)/giu)) {
  const raw = match[1];
  const weight = /^\d+$/u.test(raw) ? Number(raw) : 700;
  assert.ok(weight <= MAX_CLIENT_FONT_WEIGHT,
    `Client declares font-weight ${raw}; the Host's own panels stay at 500 or below`);
}

assert.ok(!client.includes('@deepseek-ai/dsh-client-ui-primitives'),
  'Client must inherit Host theme and must not import Harness Client implementation packages');

// 部署脚本的决定规则（lock 比对：路径折叠 + 投影行豁免）是纯函数，`--self-test` 只跑
// 这些规则：不读 profile、不构建、不碰 pnpm。第一次写这两条规则时各自错过一次（一次把
// peer 后缀当路径吞掉、一次没有豁免裸版本行导致合法 bump 永远被拒），所以让每次 `npm run
// check` 都跑一遍，而不是只靠当班人的一次性副本实验。
const selfTest = execFileSync(process.execPath, [resolve(root, 'scripts/deploy-profile.mjs'), '--self-test'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});
assert.match(selfTest, /self-test: \d+ lockfile cases pass/u, 'the deploy script self-test must pass');

process.stdout.write('manifest, patch, Host/Client artifacts and exports are valid\n');
process.stdout.write(selfTest);
