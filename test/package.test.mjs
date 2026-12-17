import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { access, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { removeDir, tempDir, uuid } from './helpers.mjs';

const execFile = promisify(execFileCallback);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('the packed tgz imports with no node_modules and keeps vendored provenance', async (t) => {
  const dir = await tempDir('standalone-package-');
  t.after(() => removeDir(dir));
  const windows = process.platform === 'win32';
  const npm = windows ? (process.env.ComSpec ?? 'cmd.exe') : 'npm';
  const tar = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const packArgs = ['pack', '--ignore-scripts', '--json', '--pack-destination', dir];
  const { stdout } = await execFile(npm, windows ? ['/d', '/s', '/c', 'npm', ...packArgs] : packArgs, {
    cwd: root,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  const [packed] = JSON.parse(stdout);
  assert.equal(packed.name, '@tigaly/dsh-ecpan-cloud');
  assert.equal(packed.version, '0.2.0');
  assert.ok(packed.files.some((entry) => entry.path === 'lib/index.js'));
  assert.ok(packed.files.some((entry) => entry.path === 'lib/client.js'));
  assert.ok(packed.files.some((entry) => entry.path === 'vendor/ecpan-cloud/adapter/src/index.js'));
  assert.ok(packed.files.some((entry) => entry.path === 'vendor/ecpan-cloud/core/src/download.js'));
  assert.ok(packed.files.some((entry) => entry.path === 'vendor/ecpan-cloud/contract/src/index.js'));

  const unpacked = resolve(dir, 'unpacked');
  await mkdir(unpacked, { recursive: true });
  await execFile(tar, ['-xzf', resolve(dir, packed.filename), '-C', unpacked], { windowsHide: true });
  const packageRoot = resolve(unpacked, 'package');
  await assert.rejects(() => access(resolve(packageRoot, 'node_modules')),
    'the test fixture itself must not contain node_modules');
  const lib = resolve(packageRoot, 'lib/index.js');
  const source = await readFile(lib, 'utf8');
  assert.doesNotMatch(source, /(?:from\s*|import\s*)["']@ecpan\//u);
  const exported = await import(`${pathToFileURL(lib).href}?standalone=${uuid()}`);
  assert.equal(exported.name, 'ecpan-cloud');
  assert.equal(typeof exported.createEcpanCloudTransportProvider, 'function');
  assert.equal(typeof exported.installEcpanCloud, 'function');
  assert.equal(typeof exported.createEcpanCloudManagement, 'function');
  assert.equal(typeof exported.TRANSPORT_OPERATIONS['drive.read'], 'object');
  assert.equal(typeof exported.TRANSPORT_OPERATIONS['groups.listDirectories'], 'object');
  const client = await readFile(resolve(packageRoot, 'lib/client.js'), 'utf8');
  assert.ok(client.includes('window.__ModuleLoader__.load'));
  assert.ok(client.includes('@tigaly/dsh-ecpan-cloud'));
  assert.ok(client.includes('plugins.bundle.config'));
});
