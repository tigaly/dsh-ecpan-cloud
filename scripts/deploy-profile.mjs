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
 *   node scripts/deploy-profile.mjs                 # 完整执行（lock 过期就拒绝，不动 profile）
 *   node scripts/deploy-profile.mjs --dry-run       # 只打印将要做什么
 *   node scripts/deploy-profile.mjs --check-lock    # 只读：只比对 profile 声明与 pnpm-lock 是否一致
 *   node scripts/deploy-profile.mjs --refresh-lock  # 明确授权刷新本包那一条 lock 记录后再装
 *
 * 它**不**重启 Host、**不**改 profile 的 cordis.patch.yml（那是部署配置，属于运维决定）。
 *
 * 关于 lockfile：`file:` 依赖的身份就是 manifest 里那条路径，lock 会逐字重复它。打包换了
 * tarball 但 lock 还指着上一个，就会出现「装进去的是新的、lock 记的是旧的」——`--frozen-lockfile`
 * 直接拒绝，非 frozen 的 install 顺手重写 lock。所以第 4 步只针对**本包**这一条做刷新
 * （`pnpm install --lockfile-only`），任何其他依赖的不一致仍然拒绝安装、交给人决定。
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profile = process.env.DSH_PROFILE_DIR ?? 'D:\\DSH_HOME\\profiles\\desktop';
const dryRun = process.argv.includes('--dry-run');
// 只读模式：不构建、不打包、不安装，只回答"profile 声明的依赖与 lock 是否一致"。
const checkLockOnly = process.argv.includes('--check-lock');
// 明确授权：允许用 `pnpm install --lockfile-only` 把本包这一条 lock 记录刷新到新 tarball。
const refreshLock = process.argv.includes('--refresh-lock');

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

/**
 * The `.` importer's dependency specifiers from a pnpm lockfile, as a Map.
 *
 * Why read the *specifier* and not the resolution: a `file:` dependency's identity is
 * the path in the manifest, and the lock repeats it verbatim. Comparing the two strings
 * answers one exact question — "would a frozen install consider this tree up to date?" —
 * without re-implementing pnpm's resolver. A resolved `version:` alone cannot answer it:
 * on 2026-12-19 the profile pointed at `…0.7.12.tgz` while the lock still said
 * `…0.7.8.tgz`, so `--frozen-lockfile` failed and the installed tree (0.7.12) disagreed
 * with the lock. The old pre-flight could not see it, because it skipped `file:` specs
 * and skipped this package by name.
 */
function lockedSpecifiers(lockText) {
  const lines = lockText.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^importers:\s*$/u.test(line));
  if (start < 0) return new Map();
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^[A-Za-z][\w-]*:/u.test(lines[i])) { end = i; break; }
  }
  const found = new Map();
  let name;
  for (let i = start + 1; i < end; i += 1) {
    const entry = lines[i].match(/^ {6}'?([^':' ]+)'?:\s*$/u);
    if (entry) { name = entry[1]; continue; }
    const specifier = lines[i].match(/^\s+specifier:\s*(.+?)\s*$/u);
    if (specifier && name !== undefined) {
      found.set(name, specifier[1]);
      name = undefined;
    }
  }
  return found;
}

/** Every declared dependency whose lockfile specifier differs from the manifest's. */
function specifierDrift(manifest, lockText) {
  const locked = lockedSpecifiers(lockText);
  const drift = [];
  for (const [dep, spec] of Object.entries(manifest.dependencies ?? {})) {
    if (typeof spec !== 'string') continue;
    const actual = locked.get(dep);
    if (actual !== spec) drift.push({ dep, declared: spec, locked: actual ?? '(absent from lock)' });
  }
  return drift;
}

function reportDrift(drift) {
  return drift
    .map((row) => `  ${row.dep}\n    manifest: ${row.declared}\n    lock    : ${row.locked}`)
    .join('\n');
}

/** Lines added or removed between two texts, as a multiset difference (order-insensitive). */
function changedLines(before, after) {
  const counts = new Map();
  for (const line of before.split(/\r?\n/u)) counts.set(line, (counts.get(line) ?? 0) + 1);
  const added = [];
  for (const line of after.split(/\r?\n/u)) {
    const seen = counts.get(line) ?? 0;
    if (seen === 0) added.push(line);
    else counts.set(line, seen - 1);
  }
  const removed = [];
  for (const [line, seen] of counts) {
    for (let i = 0; i < seen; i += 1) removed.push(line);
  }
  return { added, removed };
}

/** Changed lines that do not mention `marker` — i.e. a rewrite outside the named entry. */
function changedLinesOutside(before, after, marker) {
  const { added, removed } = changedLines(before, after);
  return [...added, ...removed]
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.includes(marker));
}

/**
 * The first real line of a child-process failure.
 *
 * `execFileSync` reports only `Command failed: <argv>`, while the thing an operator needs
 * (pnpm's `ERR_PNPM_…` line) is on stderr. Both are carried on the error; stderr wins.
 */
function causeOf(error) {
  const stderr = error?.stderr === undefined ? '' : String(error.stderr);
  const line = stderr.split(/\r?\n/u).map((entry) => entry.trim()).find((entry) => entry !== '');
  return line ?? String(error?.message ?? error).split(/\r?\n/u)[0];
}

/**
 * Reduce every `file:`/`link:` target to its last path segment before comparing.
 *
 * pnpm spells a local dependency either relative to the profile (`file:../../../pi/…`) or
 * absolute (`file:D:/pi/…`), and a refresh may switch between the two; that is
 * representation, not identity. The last segment keeps everything that identifies the
 * package — the tarball filename carries its version (`…-0.1.2.tgz`), and a registry
 * dependency's identity lives in its `packages:`/`snapshots:` key, which has no path at
 * all. The target stops at the first `(` so the peer suffix (`(@deepseek-ai/cordis@4.2.1)`)
 * is never mistaken for a path.
 */
function collapseLockPaths(text) {
  return text.replace(/\b(file|link):([^\s'",)\]\(]*)/gu, (_match, kind, target) => {
    const tail = target.slice(target.lastIndexOf('/') + 1);
    return `${kind}:${tail}`;
  });
}

/**
 * Is this line only a resolved-version projection?
 *
 * `version: 4.2.1` names no package: a registry dependency's identity is its
 * `packages:`/`snapshots:` key (`@scope/name@4.2.1`), which is compared separately and
 * does carry the name. This package's own snapshot contains such a line with no name on
 * it, so without this exemption a legitimate version bump would always be refused.
 */
function isProjectionLine(line) {
  return /^version:\s*\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(line);
}

// Self-test for the rules that decide whether a deploy may proceed.
//
//   node scripts/deploy-profile.mjs --self-test
//
// Both rules below were wrong when first written: the path folding once swallowed the
// peer suffix (`@scope/name`) instead of keeping the tarball name, and the projection
// exemption did not exist at all, so a legitimate version bump was always refused. Pure
// functions, no profile read, no build, no pnpm - so `npm run check` can run this on
// every build without touching anything.
if (process.argv.includes('--self-test')) {
  const judge = (before, after) => changedLinesOutside(
    collapseLockPaths(before),
    collapseLockPaths(after),
    'dsh-ecpan-cloud',
  ).filter((line) => !isProjectionLine(line));

  const cases = [
    ['same tarball: relative vs absolute spelling',
      '  version: file:../../../pi/a/tigaly-x-0.1.2.tgz(@deepseek-ai/cordis@4.2.1)\n',
      '  version: file:D:/pi/a/tigaly-x-0.1.2.tgz(@deepseek-ai/cordis@4.2.1)\n', 0],
    ['same basename under a different mount directory',
      '  version: file:../publish-0.7.5/dsh-workbench-0.7.5.tgz\n',
      '  version: file:N:/pi-tmp/publish-0.7.5/dsh-workbench-0.7.5.tgz\n', 0],
    ['link target respelled',
      '  version: link:../../../pi/bundle\n',
      '  version: link:D:/pi/bundle\n', 0],
    ['this package\'s own bare version line (a projection)',
      '        version: 0.7.8\n',
      '        version: 0.7.14\n', 0],
    ['another package\'s tarball version move must be caught',
      '  version: file:../../../pi/x/y-0.1.2.tgz(@deepseek-ai/cordis@4.2.1)\n',
      '  version: file:D:/pi/x/y-0.1.3.tgz(@deepseek-ai/cordis@4.2.1)\n', 2],
    ['a registry dependency move must be caught by its key',
      "  '@deepseek-ai/cordis@4.2.1':\n    resolution: {integrity: sha512-AAA}\n",
      "  '@deepseek-ai/cordis@4.2.0':\n    resolution: {integrity: sha512-BBB}\n", 4],
    ['an integrity change must be caught',
      '  resolution: {integrity: sha512-AAA, tarball: file:../../../pi/x/y-0.1.2.tgz}\n',
      '  resolution: {integrity: sha512-BBB, tarball: file:D:/pi/x/y-0.1.2.tgz}\n', 2],
  ];

  let failed = 0;
  for (const [label, before, after, expected] of cases) {
    const foreign = judge(before, after);
    const ok = foreign.length === expected;
    if (!ok) failed += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label} -> ${foreign.length} foreign line(s)`
      + `${ok ? '' : `, wanted ${expected}:\n${foreign.map((line) => `       ${line}`).join('\n')}`}\n`);
  }
  process.stdout.write(failed === 0
    ? `self-test: ${cases.length} lockfile cases pass\n`
    : `self-test: ${failed} case(s) failed\n`);
  process.exit(failed === 0 ? 0 : 1);
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const { name, version } = manifest;
const tarball = `${name.replace('@', '').replace('/', '-')}-${version}.tgz`;
const lockPath = join(profile, 'pnpm-lock.yaml');
const profileManifestPath = join(profile, 'package.json');
const profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'));
const wanted = `file:${join(root, tarball).replaceAll('\\', '/')}`;

if (checkLockOnly) {
  // 只读：回答"manifest 与 lock 是否一致"，不构建、不打包、不安装、不写文件。
  step('check-lock (read only)', profile);
  if (!existsSync(lockPath)) throw new Error(`no lockfile at ${lockPath}`);
  const drift = specifierDrift(profileManifest, readFileSync(lockPath, 'utf8'));
  if (drift.length === 0) {
    process.stdout.write(`consistent: ${Object.keys(profileManifest.dependencies ?? {}).length} declared dependencies all match the lockfile\n`);
    process.exit(0);
  }
  process.stdout.write(`INCONSISTENT (${drift.length}):\n${reportDrift(drift)}\n\n`);
  process.stdout.write(`remedy: ${name} alone -> this script refreshes it with 'pnpm install --lockfile-only';\n`
    + 'anything else -> reconcile the profile on purpose, then deploy.\n');
  process.exit(1);
}

step('1/6 build', `${name}@${version}`);
run('npm', ['run', 'build'], root);

step('2/6 pack', tarball);
run('npm', ['pack', '--ignore-scripts', '--pack-destination', root], root);
if (!dryRun && !existsSync(join(root, tarball))) throw new Error(`pack produced no ${tarball}`);

step('3/6 lockfile', lockPath);
// Pre-flight: a deploy may only realise **this package's** tarball. If the profile's
// declared dependencies are not the ones the lockfile already resolves, `pnpm install`
// would silently re-resolve the whole tree — on 2026-12-19 that moved eleven official
// `@deepseek-ai/dsh-*` packages from 0.3.0-rc.3 to rc.4 and `dsh-whale-pod` 0.9.38 →
// 0.9.42, after which two official entries (`im-http`, `im-core`) failed to import and
// the plugin row could not be reloaded at all. The drift was declared long before; the
// install is what made it real. So: refuse, and let a human decide which side is right.
//
// This runs **before** the profile's dependency line is rewritten, so a refusal leaves
// the profile exactly as it was found.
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

  // The same question for `file:`/`link:` specs, which the check above skips by design:
  // the lock repeats the manifest's specifier verbatim, so the strings must be equal.
  // Any mismatch beyond this package means the tree is already inconsistent and a lock
  // refresh would rewrite those entries too - a decision, not a consequence of packing.
  const specDrift = specifierDrift(profileManifest, lock).filter((row) => row.dep !== name);
  if (specDrift.length > 0) {
    throw new Error(
      `refusing to install: the profile manifest and lockfile already disagree for `
      + `${specDrift.length} dependency/ies beyond this package:\n${reportDrift(specDrift)}\n`
      + `Reconcile the profile on purpose and only then deploy. Nothing was installed.`,
    );
  }

  // Is the lock ready for the tarball this deploy just packed? If not, the installed tree
  // and the lock would disagree: `--frozen-lockfile` would reject the tree, and a later
  // plain install would rewrite the entry. That refresh is deliberately opt-in, because a
  // rehearsal on a byte-faithful copy of this profile showed `pnpm install --lockfile-only`
  // does not touch one entry: it re-serialised 38 lines, moving every `file:` dependency's
  // recorded path from `file:../../../pi/…` to `file:D:/pi/…` (same versions and integrities,
  // different text). That is the operator's call, not a side effect of shipping.
  const lockSpecifier = lockedSpecifiers(lock).get(name);
  if (lockSpecifier !== wanted) {
    if (!refreshLock) {
      throw new Error(
        `refusing to install: the lockfile still names ${lockSpecifier ?? '(absent)'} but this deploy packs ${wanted}.\n`
        + `Re-run with --refresh-lock to let this script run 'pnpm install --lockfile-only' in ${profile} `
        + `and verify the result, or refresh the lockfile yourself and re-run. Nothing was installed.`,
      );
    }
    process.stdout.write(`${lockSpecifier ?? '(absent)'} -> ${wanted} (--refresh-lock)\n`);
    // The refresh has to run *after* the profile names the new tarball: `pnpm install
    // --lockfile-only` resolves the specs it finds in the profile's package.json, so with
    // the old spec still in place it would refresh the lock back to the old tarball and
    // then fail the check below ("still names … after --lockfile-only"). Both files are
    // backed up first, and a refused refresh puts both back, so a refusal still leaves the
    // profile exactly as it was found.
    const manifestBackup = `${profileManifestPath}.bak-${Date.now()}-prerefresh`;
    copyFileSync(profileManifestPath, manifestBackup);
    profileManifest.dependencies = { ...(profileManifest.dependencies ?? {}), [name]: wanted };
    writeFileSync(profileManifestPath, `${JSON.stringify(profileManifest, null, 2)}\n`);
    // pnpm's refresh is not surgical. A byte-faithful rehearsal of this very profile
    // re-serialised 38 lines and moved every `file:` dependency's recorded path from
    // `file:../../../pi/…` to `file:D:/pi/…` (versions and integrities unchanged). The
    // manifest-level pre-flight above cannot see inside `packages:`/`snapshots:`, so the
    // refresh is judged by its own diff: back the lockfile up, refresh, and restore the
    // backup if anything outside this package's entry moved. Nothing has been installed
    // yet at this point, so restoring is safe.
    const lockBefore = readFileSync(lockPath, 'utf8');
    const backupPath = `${lockPath}.bak-${Date.now()}-preprefresh`;
    copyFileSync(lockPath, backupPath);
    const restoreBoth = () => {
      copyFileSync(backupPath, lockPath);
      copyFileSync(manifestBackup, profileManifestPath);
    };
    try {
      run('pnpm', ['install', '--lockfile-only', '--reporter=append-only'], profile);
    } catch (error) {
      // pnpm itself can refuse (a supply-chain policy, a missing patch file, a sandbox).
      // Without this, its throw would leave the manifest naming the new tarball and the
      // lockfile still naming the old one - exactly the half-updated state this whole
      // section exists to prevent.
      restoreBoth();
      throw new Error(
        `refusing to install: 'pnpm install --lockfile-only' failed, so ${profileManifestPath} and ${lockPath} `
        + `were restored from their pre-refresh backups. Cause: ${causeOf(error)}`,
      );
    }
    const lockAfter = readFileSync(lockPath, 'utf8');
    // A bare `version: X.Y.Z` line is a projection, not an identity: for a registry
    // dependency the identity lives in the `packages:`/`snapshots:` key
    // (`@scope/name@X.Y.Z`), which carries the name and is still compared. This package's
    // own snapshot has such a line inside it, and it has no name on it to recognise - so
    // without this exemption a legitimate bump would always be refused.
    const foreign = changedLinesOutside(
      collapseLockPaths(lockBefore),
      collapseLockPaths(lockAfter),
      'dsh-ecpan-cloud',
    )
      .filter((line) => !isProjectionLine(line));
    if (foreign.length > 0) {
      restoreBoth();
      throw new Error(
        `refusing to install: 'pnpm install --lockfile-only' also rewrote ${foreign.length} line(s) `
        + `outside this package's entry, so ${lockPath} was restored from ${backupPath}:\n`
        + `${foreign.slice(0, 10).join('\n')}\n`
        + `Refresh the lockfile by hand and diff it before deploying. Nothing was installed.`,
      );
    }
    const refreshed = lockedSpecifiers(lockAfter).get(name);
    if (refreshed !== wanted) {
      restoreBoth();
      throw new Error(`the lockfile still names ${refreshed ?? '(absent)'} after --lockfile-only; refusing to install`);
    }
    process.stdout.write('lockfile now names the tarball this deploy just packed, and nothing else moved\n');
  } else {
    process.stdout.write('lockfile already names this tarball\n');
  }
}

step('4/6 profile dependency', profileManifestPath);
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

step('5/6 pnpm install', profile);
run('pnpm', ['install', '--reporter=append-only'], profile);

step('6/6 verify', '');
const installedPath = join(profile, 'node_modules', ...name.split('/'), 'package.json');
if (!dryRun) {
  if (!existsSync(installedPath)) throw new Error(`not installed: ${installedPath}`);
  const installed = JSON.parse(readFileSync(installedPath, 'utf8'));
  process.stdout.write(`installed version: ${installed.version} (want ${version})\n`);
  if (installed.version !== version) throw new Error('installed version mismatch');

  // A deploy that leaves the lock pointing at an older tarball would report success while
  // the next `--frozen-lockfile` install rejects the tree (and the tree we just verified
  // would be replaced). Check the lock, not only node_modules.
  const lockSpecifier = lockedSpecifiers(readFileSync(lockPath, 'utf8')).get(name);
  process.stdout.write(`lockfile specifier: ${lockSpecifier ?? '(absent)'}\n`);
  if (lockSpecifier !== wanted) {
    throw new Error(`the lockfile names ${lockSpecifier ?? '(absent)'} but the profile declares ${wanted}; a frozen install would reject this tree`);
  }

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
