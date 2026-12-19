/**
 * Regenerate `scripts/dsh-theme-tokens.rc2.json` — the token inventory the build
 * gate checks the Client against.
 *
 * Why a committed inventory and not a hand-written deny list: the gate answers one
 * question, "does the DSH release this package declares (`engines.dsh`) define this
 * custom property?", and a hand-written list drifts from that answer silently. The
 * previous list claimed `--dsw-alias-border-l3` and the `--dsw-focus-ring-*` tokens
 * were "absent from DSH 0.3.0-rc.2"; the rc.2 theme package defines all of them, and
 * rc.2's own `Switch.module.css` reads them. A derived inventory cannot make that
 * mistake: a token is present because the theme CSS declares it.
 *
 * Usage (network needed once; the tarball goes to a scratch directory, never into
 * this repository):
 *
 *   npm pack @deepseek-ai/dsh-client-ui-theme@0.3.0-rc.2
 *   tar -xzf deepseek-ai-dsh-client-ui-theme-0.3.0-rc.2.tgz
 *   node scripts/theme-tokens.mjs package/src/styles
 *
 * Re-run it whenever `engines.dsh` moves; the file name carries the release so a
 * stale inventory is visible in the diff rather than implied by a comment.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = process.argv[2];
if (source === undefined || source === '') {
  process.stderr.write('usage: node scripts/theme-tokens.mjs <path to the theme package src/styles directory>\n');
  process.exit(2);
}

const directory = resolve(source);
const tokens = new Set();
for (const file of await readdir(directory)) {
  if (!file.endsWith('.css')) continue;
  const text = await readFile(join(directory, file), 'utf8');
  for (const match of text.matchAll(/(--dsw-[a-z0-9-]+)\s*:/gu)) tokens.add(match[1]);
}
if (tokens.size === 0) {
  process.stderr.write(`${directory} declares no --dsw-* custom property; wrong directory?\n`);
  process.exit(2);
}

const target = resolve(here, 'dsh-theme-tokens.rc2.json');
const inventory = [...tokens].sort();
await writeFile(target, `${JSON.stringify(inventory, null, 2)}\n`, 'utf8');
process.stdout.write(`${inventory.length} tokens -> ${target}\n`);
