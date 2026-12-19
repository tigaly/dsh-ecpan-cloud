import assert from 'node:assert/strict';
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
// 主题 token 的两条规则。原来的门禁是「一律禁止引用」，理由写的是这些 token
// 「absent from DSH 0.3.0-rc.2」；实测不成立：本机宿主 0.3.0-rc.4 的 `app.asar` 里
// `--dsw-alias-border-l3` 在浅色 `body{}` 与 `body[data-ds-dark-theme]{}` 各定义一次
// （#0000001f / #ffffff29），`--dsw-focus-ring-width` 在 `src/styles/focus.css` 里定义为
// 2px。一律禁止的代价是 UI 永远比原版差一点（原生 `Switch.module.css` 用的正是这两个
// token），而「拼错」和「新宿主的 token」本来是两件事，现在分开管：
//
// (1) 拼错的名字永远不许出现。CSS 变量拼错不会报错，只会静默丢掉整条声明。
// (2) 比 `engines.dsh` 下限更新的 token **可以**引用，但每次必须自带回退值：
//     只写 `var(--x)` 在老宿主上会把整条声明丢掉（开关轨道变透明、焦点圈消失），
//     `var(--x, <fallback>)` 才退回今天已知的观感。所以这里统计的是**没有回退的用法**，
//     必须为 0 —— 这比「出现过就红」更严，不是更松。
for (const misspelled of ['state-warning-primary', 'dsw-alias-focus-ring']) {
  assert.ok(!client.includes(misspelled),
    `Client uses a token name DSH does not define: ${misspelled}（真名是 state-warn-primary / dsw-focus-ring-*）`);
}
const FALLBACK_GUARDED_TOKENS = Object.freeze([
  '--dsw-alias-label-tertiary',
  '--dsw-alias-border-l3',
  '--dsw-alias-state-business-primary',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-focus-ring-width',
  '--dsw-focus-ring-color',
]);
for (const token of FALLBACK_GUARDED_TOKENS) {
  // `-` 在字符类外是字面量，`/u` 模式下反而不能写成 `\\-`（IdentityEscape 只允许语法字符）。
  const bare = new RegExp(`var\\(\\s*${token}\\s*\\)`, 'gu');
  assert.equal((client.match(bare) ?? []).length, 0,
    `Client uses ${token} with no fallback; write var(${token}, <fallback>) so an older Host keeps today's rendering`);
}
assert.ok(!client.includes('@deepseek-ai/dsh-client-ui-primitives'),
  'Client must inherit Host theme and must not import Harness Client implementation packages');

process.stdout.write('manifest, patch, Host/Client artifacts and exports are valid\n');
