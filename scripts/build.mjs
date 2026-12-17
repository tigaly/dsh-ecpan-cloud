import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'lib/index.js');
await mkdir(dirname(outfile), { recursive: true });

// `@deepseek-ai/cordis` is the only peer this package touches, and it is required
// at load time by the host: bundling it would give the process a second copy of
// the runtime and break context identity.
await build({
  entryPoints: [resolve(root, 'src/index.mjs')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  sourcesContent: false,
  metafile: false,
  logLevel: 'info',
  alias: {
    '@ecpan/cloud-adapter-ecpan': resolve(root, 'vendor/ecpan-cloud/adapter/src/index.js'),
    '@ecpan/cloud-contract': resolve(root, 'vendor/ecpan-cloud/contract/src/index.js'),
    '@ecpan/cloud-core/download': resolve(root, 'vendor/ecpan-cloud/core/src/download.js'),
    '@ecpan/cloud-core': resolve(root, 'vendor/ecpan-cloud/core/src/index.js'),
  },
  external: ['@deepseek-ai/cordis', '@deepseek-ai/dsh-typert-protocol'],
});
