#!/usr/bin/env node
/**
 * 一条命令把当前工作区装进 desktop profile：build → pack → 改 profile 依赖 → pnpm install → 校验。
 *
 * 为什么要脚本：这几步手工做过好几轮，每轮都容易漏一处——忘构建就打包了旧 `lib/`、
 * 改了 `package.json` 却没 `pnpm install`、装完没验版本。脚本把「装成功」定义成**可观测的三条**：
 * 安装目录里的 `package.json` 版本等于本仓库版本、`lib/index.js` 与 `lib/client.js` 含本轮标记、
 * `pnpm install` 之后 `dsh-whale-pod` 的 `zod` 仍在（历史上被 pnpm 剪过一次）。
 *
 * 用法：
 *   node scripts/deploy-profile.mjs            # 完整执行
 *   node scripts/deploy-profile.mjs --dry-run  # 只打印将要做什么
 *
 * 它**不**重启 Host、**不**改 profile 的 cordis.patch.yml（那是部署配置，属于运维决定）。
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profile = process.env.DSH_PROFILE_DIR ?? 'D:\\DSH_HOME\\profiles\\desktop';
const dryRun = process.argv.includes('--dry-run');

function step(title, detail) {
  process.stdout.write(`\n== ${title} ==\n${detail ? `${detail}\n` : ''}`);
}

function run(command, args, cwd) {
  if (dryRun) {
    process.stdout.write(`[dry-run] ${command} ${args.join(' ')}  (cwd ${cwd})\n`);
    return '';
  }
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const { name, version } = manifest;
const tarball = `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;

step('1/5 build', `${name}@${version}`);
run('npm', ['run', 'build'], root);

step('2/5 pack', tarball);
run('npm', ['pack', '--ignore-scripts', '--pack-destination', root], root);
if (!dryRun && !existsSync(join(root, tarball))) throw new Error(`pack produced no ${tarball}`);

step('3/5 profile dependency', join(profile, 'package.json'));
const profileManifestPath = join(profile, 'package.json');
const profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'));
const wanted = `file:${join(root, tarball).replaceAll('\\', '/')}`;
const previous = profileManifest.dependencies?.[name];
if (previous === wanted) {
  process.stdout.write(`already points at ${wanted}\n`);
} else {
  process.stdout.write(`${previous ?? '(absent)'} -> ${wanted}\n`);
  if (!dryRun) {
    copyFileSync(profileManifestPath, `${profileManifestPath}.bak-${Date.now()}-predeploy`);
    profileManifest.dependencies = { ...(profileManifest.dependencies ?? {}), [name]: wanted };
    writeFileSync(profileManifestPath, `${JSON.stringify(profileManifest, null, 2)}\n`);
  }
}

step('4/5 pnpm install', profile);
// Pre-flight: a deploy may only realise **this package's** tarball. If the profile's
// declared dependencies are not the ones the lockfile already resolves, `pnpm install`
// would silently re-resolve the whole tree — on 2026-12-19 that moved eleven official
// `@deepseek-ai/dsh-*` packages from 0.3.0-rc.3 to rc.4 and `dsh-whale-pod` 0.9.38 →
// 0.9.42, after which two official entries (`im-http`, `im-core`) failed to import and
// the plugin row could not be reloaded at all. The drift was declared long before; the
// install is what made it real. So: refuse, and let a human decide which side is right.
const lockPath = join(profile, 'pnpm-lock.yaml');
if (!dryRun && existsSync(lockPath)) {
  const lock = readFileSync(lockPath, 'utf8');
  const drift = [];
  for (const [dep, spec] of Object.entries(profileManifest.dependencies ?? {})) {
    if (typeof spec !== 'string' || spec.startsWith('file:') || spec.startsWith('link:')) continue;
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(spec)) continue; // a range: not judgeable here
    if (dep === name) continue; // our own entry is expected to move
    if (!lock.includes(`${dep}@${spec}`)) drift.push(`${dep}@${spec}`);
  }
  if (drift.length > 0) {
    throw new Error(
      `refusing to install: the profile declares dependencies the lockfile does not resolve, `
      + `so pnpm would re-resolve the whole tree (${drift.join(', ')}). `
      + `Reconcile the profile on purpose (upgrade the lockfile, or pin the declared versions back) `
      + `and only then deploy. Nothing was installed.`,
    );
  }
}
run('pnpm', ['install', '--reporter=append-only'], profile);

step('5/5 verify', '');
const installedPath = join(profile, 'node_modules', ...name.split('/'), 'package.json');
if (!dryRun) {
  if (!existsSync(installedPath)) throw new Error(`not installed: ${installedPath}`);
  const installed = JSON.parse(readFileSync(installedPath, 'utf8'));
  process.stdout.write(`installed version: ${installed.version} (want ${version})\n`);
  if (installed.version !== version) throw new Error('installed version mismatch');

  const hostBundle = readFileSync(join(dirname(installedPath), 'lib', 'index.js'), 'utf8');
  const clientBundle = readFileSync(join(dirname(installedPath), 'lib', 'client.js'), 'utf8');
  const hostMarkers = ['kb_index', 'createKbIndexCommand', 'installKbCommand', 'ingestGrantedRoots'];
  const clientMarkers = ['groupDisks', 'authorizedSpaceIds'];
  for (const marker of hostMarkers) {
    if (!hostBundle.includes(marker)) throw new Error(`lib/index.js is missing ${marker}`);
  }
  for (const marker of clientMarkers) {
    if (!clientBundle.includes(marker)) throw new Error(`lib/client.js is missing ${marker}`);
  }
  process.stdout.write(`lib/index.js markers ok (${hostMarkers.length}), lib/client.js markers ok (${clientMarkers.length})\n`);

  // 历史上 pnpm install 把受管依赖里的 node_modules 剪掉过一次：装完必须复查。
  const whaleZod = join(profile, 'node_modules', '@tigaly', 'dsh-whale-pod', 'node_modules', 'zod');
  process.stdout.write(`dsh-whale-pod zod: ${existsSync(whaleZod) ? 'present' : 'MISSING (rebuild the junction)'}\n`);

  const stray = readdirSync(root).filter((entry) => /^@.*-\d+\.\d+\.\d+\.tgz$/u.test(entry) && entry !== tarball);
  if (stray.length > 0) process.stdout.write(`older tarballs left in the repo: ${stray.join(', ')}\n`);
}

process.stdout.write(`\ndeployed ${name}@${version}; reload the plugin row (or restart the Host) to apply.\n`);
