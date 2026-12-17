#!/usr/bin/env node
/**
 * Verify every `文件:行号` citation in the knowledge-base design docs.
 *
 * Why: an independent reviewer caught citation drift ("DESIGN:315 实际是 322")
 * in v1.0. Design quality here depends entirely on file:line accuracy, so it is
 * checked mechanically instead of by eye.
 *
 * Usage:
 *   node tools/verify-citations.mjs            # check DESIGN.md + PLAN.md + current-state.md
 *   node tools/verify-citations.mjs DESIGN.md  # check one file
 *
 * Exit code 0 = every repo-relative citation resolves to an existing line.
 * Exit code 1 = at least one citation is broken (details on stdout).
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS = resolve(HERE, '..');
const REPO = resolve(DOCS, '..', '..');

const DEFAULT_DOCS = ['DESIGN.md', 'PLAN.md', 'current-state.md', 'research-dsh-extension-points.md'];

/** `src/cloud/service.mjs:153,874-907` style references. */
const CITATION = /`([^`\s]+?\.(?:mjs|ts|tsx|js|json|md|yml|yaml)):(\d+(?:-\d+)?(?:,\s*\d+(?:-\d+)?)*)`/gu;

/** Paths that live inside the DSH asar or another repo under the workspace root: reported, never failed. */
const EXTERNAL_PREFIXES = ['dsh/', 'dsh-', 'node_modules/'];

function parseLines(spec) {
  return spec.split(',').flatMap((part) => {
    const [a, b] = part.split('-');
    const from = Number(a);
    const to = b === undefined ? from : Number(b);
    return Number.isSafeInteger(from) && Number.isSafeInteger(to) ? [{ from, to }] : [];
  });
}

async function lineCount(path) {
  const text = await readFile(path, 'utf8');
  return text.split('\n').length;
}

const targets = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_DOCS;
let checked = 0;
const broken = [];
const external = [];
const missingDocs = [];

for (const name of targets) {
  const docPath = isAbsolute(name) ? name : join(DOCS, name);
  if (!existsSync(docPath)) { missingDocs.push(name); continue; }
  const body = await readFile(docPath, 'utf8');
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const match of lines[i].matchAll(CITATION)) {
      const [, relPath, spec] = match;
      const where = `${name}:${i + 1}`;
      if (EXTERNAL_PREFIXES.some((prefix) => relPath.startsWith(prefix))) {
        external.push({ where, relPath, spec });
        continue;
      }
      const absolute = join(REPO, relPath);
      // A citation may point at a sibling repo under the workspace root, e.g.
      // `dsh-im/docs/research/knowledge-base-todo.md:68-83`.
      const sibling = join(REPO, '..', relPath);
      if (!existsSync(absolute) && !existsSync(sibling)) {
        broken.push({ where, relPath, spec, reason: '文件不存在' });
        continue;
      }
      const total = await lineCount(existsSync(absolute) ? absolute : sibling);
      for (const range of parseLines(spec)) {
        checked += 1;
        if (range.from < 1 || range.to < range.from || range.to > total) {
          broken.push({ where, relPath, spec, reason: `行号越界（文件共 ${total} 行）` });
        }
      }
    }
  }
}

console.log(`引用解析：已校验 ${checked} 条仓库内引用；外部运行时引用（asar/包内）${external.length} 条仅记录不判定。`);
if (missingDocs.length > 0) console.log(`未找到文档：${missingDocs.join(', ')}`);
if (broken.length === 0) {
  console.log('结果：PASS — 所有仓库内 file:line 引用均可解析。');
  process.exit(0);
}
console.log(`结果：FAIL — ${broken.length} 条引用失效：`);
for (const item of broken) console.log(`  ${item.where} → ${item.relPath}:${item.spec}（${item.reason}）`);
process.exit(1);
