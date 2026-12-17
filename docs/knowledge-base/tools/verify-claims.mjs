#!/usr/bin/env node
/**
 * Assert the load-bearing FACTS the design docs claim about this repository.
 *
 * Why this exists: `verify-citations.mjs` only proves a path exists and a line
 * number is in range — an independent verifier correctly called that a weak
 * check ("does not verify the cited line matches the claim"). This script closes
 * that gap by asserting the actual content.
 *
 * IMPORTANT — this file is the doc/code drift guard, and it is expected to be
 * UPDATED whenever implementation catches up with the design. On 2026-12-16 the
 * `group-disk` work (P1 T1 + service.mjs wiring) landed, so the nine assertions
 * that used to demand "group-disk must be absent" were flipped to demand
 * "group-disk must be present and wired". Flipping them is the workflow, not a
 * workaround: a claim that can never flip would not be guarding anything.
 *
 * Usage: node tools/verify-claims.mjs [--verbose]
 * Exit 0 = every claim holds. Exit 1 = the docs and the source disagree.
 */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const verbose = process.argv.includes('--verbose');

/** @type {{id:string, file:string, lines?:[number,number], expect?:RegExp, absent?:RegExp, claim:string}[]} */
const CLAIMS = [
  // ── 检索能力：只搜文件名，没有正文检索（这是整个 P1 建索引的前提）────────────
  {
    id: 'match-is-filename-only',
    // 全文匹配而非行窗：knowledge.mjs 在活跃开发中被反复改行号，行窗会假红。
    file: 'src/cloud/knowledge.mjs',
    expect: /String\(name\)\.toLocaleLowerCase\(\)\.includes\(String\(query\)\.toLocaleLowerCase\(\)\)/,
    claim: 'knowledge.search 只做文件名 includes 匹配（无正文检索）',
  },
  {
    id: 'group-scan-coverage-unknown',
    file: 'src/cloud/knowledge.mjs',
    expect: /complete: truncated \? false : 'unknown'/,
    claim: '群空间扫描完仍是 complete="unknown"（provider 不返总数）',
  },
  {
    id: 'knowledge-limits',
    file: 'src/cloud/knowledge.mjs', lines: [20, 27],
    expect: /maxRoots:\s*4/,
    claim: 'KNOWLEDGE_LIMITS.maxRoots = 4',
  },

  // ── group-disk 资源类型：从"必须缺席"翻转为"必须存在并接线"──────────────────
  {
    id: 'resource-kinds-include-group-disk',
    file: 'src/contract/constants.mjs', lines: [149, 163],
    expect: /CLOUD_RESOURCE_KINDS\s*=\s*Object\.freeze\(\[/,
    claim: 'CLOUD_RESOURCE_KINDS 已包含 group-disk（P1 T1 落地）',
  },
  {
    id: 'group-disk-in-grants',
    file: 'src/cloud/grants.mjs', expect: /group-disk/,
    claim: 'grants.mjs 已识别 group-disk（normalizeCloudResource 分支）',
  },
  {
    id: 'group-disk-in-knowledge-rootid',
    file: 'src/cloud/knowledge.mjs', expect: /group-disk-\$\{resource\.groupId\}/,
    claim: 'knowledgeRootId 已产出 group-disk-<groupId>[-<dirId>] 形态',
  },
  {
    id: 'scope-allows-group-disk',
    file: 'src/cloud/scope-resources.mjs', lines: [15, 15],
    expect: /'knowledge\.read':\s*Object\.freeze\(\{\s*kinds:\s*Object\.freeze\(\['drive-root',\s*'group-space',\s*'group-disk'\]\)/,
    claim: 'knowledge.read 已允许 group-disk',
  },
  {
    id: 'second-kind-whitelist-includes-group-disk',
    file: 'src/cloud/scope-resources.mjs', lines: [49, 49],
    expect: /'drive-root',\s*'group-space',\s*'group-disk',\s*'conversation',\s*'delivery-target'/,
    claim: 'validateScopeResources 的第二处 kind 白名单也含 group-disk（漏一处就 RESOURCE_KIND_UNKNOWN）',
  },
  {
    id: 'resource-id-has-group-disk-branch',
    file: 'src/cloud/service.mjs',
    expect: /group-disk:\$\{resource\.groupId\}/,
    claim: 'resourceId() 有 group-disk 分支，不再落到 delivery-target 兜底',
  },
  {
    id: 'space-mapping-is-three-way',
    file: 'src/cloud/service.mjs',
    expect: /resource\.kind === 'group-disk' \? 'group-disk' : 'personal'/,
    claim: '授权空间判定已从两档改三档：group / group-disk / personal',
  },

  // ── 跨面混淆防线：group-disk 绝不允许回退到 IM 群适配器 ───────────────────
  {
    // 2026-12-16 22:51 T2c 接线落地，本条按约定翻转：从"必须抛"变成"必须走云盘面"。
    // 关键是两个 MUST 同时成立——走 walkGroupDisk，且**不**走 IM 的 scanGroupRoot。
    id: 'group-disk-scan-wired-to-cloud-plane',
    file: 'src/cloud/knowledge.mjs',
    expect: /case 'group-disk':[\s\S]{0,600}scanGroupDiskRoot/,
    claim: 'scanKnowledgeRoot 的 group-disk 分支走 scanGroupDiskRoot（云盘面），不再 fail-closed 也不回退 IM',
  },
  {
    id: 'group-disk-scan-uses-lister',
    file: 'src/cloud/knowledge.mjs',
    expect: /walkGroupDisk\(/,
    claim: 'group-disk 扫描复用 group-disk-lister 的 walkGroupDisk（不另写一套遍历）',
  },
  {
    id: 'service-passes-group-disk-transport',
    file: 'src/cloud/service.mjs',
    expect: /transport\.fn\('groupDisk\.list'\)/,
    claim: 'service 层确实把 groupDisk.list 注入成 fetchGroupList（接缝不是断的）',
  },
  {
    id: 'knowledge-item-ref-has-group-disk-shape',
    file: 'src/cloud/knowledge.mjs',
    expect: /kind: 'group-disk-file'/,
    claim: 'knowledgeItemReference 为 group-disk 命中给云盘形状引用，不混用 IM 的 group-file',
  },  // ── T2 群组空间列表：两条把 P0 教训钉死在代码里的断言 ──────────────────────
  {
    id: 'lister-path-pinned',
    file: 'src/cloud/group-disk-lister.mjs', lines: [48, 52],
    expect: /GROUP_DISK_LIST_PATH = '\/drive\/service\/group\/group\?func=group:groupList'/,
    claim: '列表路径写死为常量（不可由调用方参数化，防 SSRF）',
  },
  {
    id: 'lister-dir-body-carries-createdByUsn',
    file: 'src/cloud/group-disk-lister.mjs', lines: [163, 178],
    expect: /createdByUsn,\s*diskType: 2,\s*isGroup: 1,/,
    claim: '列目录的 body 必带 createdByUsn（缺它服务端会谎报"目录不存在"）',
  },  // ── 容量归因的方法论闸门：不许用"扩展名计数"替代"按格式计量" ─────────────────
  {
    id: 'design-volume-attribution-is-measured',
    file: 'docs/knowledge-base/DESIGN.md',
    expect: /byExtBytes/,
    claim: 'DESIGN 的体积归因必须引用 byExtBytes 实测（mp4 27.5% 等），不得只按扩展名计数推',
  },  // ── 授权与审计：这些约束与实现无关，必须一直成立 ────────────────────────────
  {
    id: 'no-query-in-audit',
    file: 'src/cloud/audit.mjs', lines: [18, 23],
    absent: /'query'/,
    claim: 'CLOUD_AUDIT_FIELDS 白名单不含 query（审计不得记查询内容）',
  },
  {
    id: 'read-requires-resource',
    file: 'src/cloud/service.mjs',
    expect: /The reference kind does not belong to this knowledge root/,
    claim: 'knowledge.read 仍按 root.kind 校验引用类型（未知 kind 必拒，不得默认放行）',
  },
  {
    // 2026-12-16：T2c 修掉"读取用根的 dirId"这个已知缺陷（递归子目录命中读不出来）。
    // 断言随之翻面：现在要求群分支不再把 root.dirId 硬塞成读取目录。
    // 已知缺口（P1 T7 待做）：IM 群分支的读取仍用根的 dirId，递归命中读不出来；
    // 且 knowledge.read 尚未接入 group-disk。本条**故意断言缺口存在**——等 T7 把读取改成
    // "以命中目录为准 + 重证祖先链"时，本条应翻面为 absent，否则说明没人动过它。
    id: 'read-group-uses-root-dir-known-gap',
    file: 'src/cloud/service.mjs',
    // 2026-12-17 T7a 落地：读取改用命中目录（缺失时回退并显式标 dirFallback），缺口已修。
    expect: /dirFallback/,
    claim: 'knowledge.read 用命中目录，回退根的 dirId 时必须标 dirFallback（T7a 已修）',
  },

  // ── 适配器与测试基线 ──────────────────────────────────────────────────────
  {
    id: 'adapter-supports-disktype',
    file: 'vendor/ecpan-cloud/adapter/src/drive.js', lines: [108, 146],
    expect: /diskType:\s*normalizedDisk/,
    claim: '适配器支持 diskType（群组空间走的是另一套 group:groupList，不靠它）',
  },
  {
    id: 'adapter-group-endpoints',
    file: 'vendor/ecpan-cloud/adapter/src/group.js', lines: [17, 20],
    expect: /\/webaace\/GroupSpace\/getData/,
    claim: 'IM 群文件走 /webaace/GroupSpace/*（与云盘 group:groupList 不是同一套）',
  },
  {
    id: 'read-test-covers-root-only',
    file: 'test/read-operations.test.mjs', lines: [364, 379],
    expect: /dirId:\s*'0'/,
    claim: '既有 read 测试只覆盖根目录（dirId 0），递归命中无覆盖',
  },
  {
    id: 'plugin-registers-no-tools',
    file: 'src', dir: true, absent: /tools\.register/,
    claim: '插件当前仍不注册任何 agent 工具（P1 T6/T7 落地时本条要翻转）',
  },

  // ── 口径漂移闸门（由 p0-structure 提出：比单个数字更防漂移）──────────────────
  // 2.43 GiB（③ 子集：356 目录 / 510 文件）与 2.48 GiB（② 最强下界：384/548）不是一回事。
  // 文档必须同时保留"口径标签"与"最强下界"，否则半年后没人分得清哪个数能用来做容量决策。
  // 跨模块接缝：citation 的 revision（md5/version/parserVersion）必须能原样喂进索引层。
  // 两个模块各自绿、拼起来 KB_INDEX_REVISION_INVALID——这类断裂只有断言能提前抓到。
  {
    id: 'index-accepts-citation-revision',
    file: 'src/kb/index-store.mjs',
    expect: /key !== 'md5' && key !== 'version' && key !== 'parserVersion'/,
    claim: '索引层接受 citation 的 revision 形状（含 parserVersion），否则正常接入路径会直接抛错',
  },
  {
    id: 'design-volume-caliber-labelled',
    file: 'docs/knowledge-base/DESIGN.md',
    expect: /③\s*子集/,
    claim: 'DESIGN 提到 byExtBytes 份额时必须标口径（③ 子集），不得当作总量或最强下界的份额',
  },
  {
    id: 'design-keeps-strongest-lower-bound',
    file: 'docs/knowledge-base/DESIGN.md',
    expect: /2\.48\s*GiB/,
    claim: 'DESIGN 必须保留最强下界 2.48 GiB（③ 的 2.43 GiB 不得替换它）',
  },
];

const files = new Map();
async function source(relPath) {
  if (!files.has(relPath)) {
    files.set(relPath, await readFile(join(REPO, relPath), 'utf8'));
  }
  return files.get(relPath);
}

/** Concatenate every source file under a directory, so "absence" claims cover the whole tree. */
async function tree(relPath) {
  if (files.has(relPath)) return files.get(relPath);
  const parts = [];
  for (const entry of await readdir(join(REPO, relPath), { withFileTypes: true })) {
    const childRel = `${relPath}/${entry.name}`;
    if (entry.isDirectory()) parts.push(await tree(childRel));
    else if (/\.(mjs|js|ts|tsx)$/.test(entry.name)) parts.push(await source(childRel));
  }
  const joined = parts.join('\n');
  files.set(relPath, joined);
  return joined;
}

function slice(text, lines) {
  if (!lines) return text;
  const all = text.split('\n');
  return all.slice(lines[0] - 1, lines[1]).join('\n');
}

let failed = 0;
for (const claim of CLAIMS) {
  let body;
  try {
    body = claim.dir ? await tree(claim.file) : slice(await source(claim.file), claim.lines);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${claim.id}  无法读取 ${claim.file}: ${error.message}`);
    continue;
  }
  const problems = [];
  if (claim.expect && !claim.expect.test(body)) problems.push(`缺少期望内容 ${claim.expect}`);
  if (claim.absent && claim.absent.test(body)) problems.push(`出现了不该存在的内容 ${claim.absent}`);
  if (problems.length > 0) {
    failed += 1;
    console.log(`FAIL  ${claim.id}  (${claim.file}${claim.lines ? `:${claim.lines[0]}-${claim.lines[1]}` : ''})`);
    for (const problem of problems) console.log(`      ${problem}`);
    console.log(`      断言：${claim.claim}`);
  } else if (verbose) {
    console.log(`ok    ${claim.id}  ${claim.claim}`);
  }
}

console.log(`\n断言总数 ${CLAIMS.length}，失败 ${failed}。`);
if (failed === 0) {
  console.log('结果：PASS — 设计文档依赖的仓库事实全部成立。');
  process.exit(0);
}
console.log('结果：FAIL — 设计文档与仓库事实已经不符，先改文档或改实现，再继续。');
process.exit(1);
