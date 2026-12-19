import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'lib/index.js');
await mkdir(dirname(outfile), { recursive: true });

// `@deepseek-ai/cordis` is the only peer this package touches, and it is required
// at load time by the host: bundling it would give the process a second copy of
// the runtime and break context identity.
const result = await build({
  entryPoints: [resolve(root, 'src/index.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  sourcesContent: false,
  metafile: false,
  logLevel: 'info',
  write: false,
  alias: {
    '@ecpan/cloud-adapter-ecpan': resolve(root, 'vendor/ecpan-cloud/adapter/src/index.js'),
    '@ecpan/cloud-contract': resolve(root, 'vendor/ecpan-cloud/contract/src/index.js'),
    '@ecpan/cloud-core/download': resolve(root, 'vendor/ecpan-cloud/core/src/download.js'),
    '@ecpan/cloud-core': resolve(root, 'vendor/ecpan-cloud/core/src/index.js'),
  },
  external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-typert-protocol'],
});

if (result.outputFiles?.length !== 1) throw new Error('Host build did not produce exactly one artifact.');

// Write beside the target and rename into place. `test/package.test.mjs` imports
// `lib/index.js`, and this tree is shared: an in-place write truncates the bundle first,
// so a test running beside a build can import half a file and fail for no reason in the
// code. A rename makes readers see either the whole previous bundle or the whole new one.
const temporary = `${outfile}.tmp-${process.pid}`;
await writeFile(temporary, result.outputFiles[0].text, 'utf8');
await rename(temporary, outfile);
process.stdout.write(`  ${outfile}\n`);
