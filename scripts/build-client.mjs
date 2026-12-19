import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const outfile = resolve(root, 'lib/client.js');
await mkdir(dirname(outfile), { recursive: true });

const result = await build({
  entryPoints: [resolve(root, 'src/client/index.mjs')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2020',
  sourcemap: false,
  sourcesContent: false,
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
  write: false,
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'zod'],
});

if (result.outputFiles?.length !== 1) throw new Error('Client build did not produce exactly one artifact.');
const artifact = `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:function(require){var module={exports:{}};var exports=module.exports;\n${result.outputFiles[0].text}\nreturn module.exports;}});\n`;

// Write beside the target and rename into place: the deploy packages exactly this file and
// `scripts/check.mjs` reads it, so a reader in this shared tree must never see it truncated.
const temporary = `${outfile}.tmp-${process.pid}`;
await writeFile(temporary, artifact, 'utf8');
await rename(temporary, outfile);
process.stdout.write(`  ${outfile}\n`);
