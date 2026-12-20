import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openKnowledgeIndexForRoot } from '../src/kb/index-service.mjs';
import { KB_SNIPPET_MAX_CHARS, needlesOf, snippetOf } from '../src/kb/snippet.mjs';
import { KB_EXCERPT_MAX_CHARS, createKbSearch, kbModelView } from '../src/kb/tools-impl.mjs';

/**
 * 命中片段（snippet）的三层证据。
 *
 * 真机现场（`session-c8b4a9ae` / `session-64178afd`）：`资产盘点-现网.xlsx` 110 255
 * 字，答案是第二个 sheet 里的一行 IP；`kb_search` 只回了 200 字 `excerpt`（从文档
 * 头部预览切的），模型拿不到答案，只能 `kb_read` 整本 110k 字符再开终端 grep。
 * 根因不是一个坏值，而是两条各自"看起来正常"的路径接错了：
 *
 * 1. `index-service.search` 只知道 200 字头部预览，不知道命中在正文里的位置；
 * 2. `tools-impl.normalizeHit` 把 `snippet` 折进 `excerpt` 并让 `excerpt` 优先，
 *    于是本可定位的正文窗口被头部预览覆盖掉。
 *
 * 所以这里分三层钉住：纯函数（定位/窗口/边界）、真索引（深命中拿得到答案）、
 * 工具层（`snippet` 不再被 `excerpt` 顶掉，且模型可见）。
 *
 * 临时目录在隔离卷 `N:\pi-tmp`（见项目临时文件规则）；索引句柄由 `t.after` 关闭。
 */

const TEST_BASE = process.env.ECPAN_KB_SNIPPET_TEST_DIR ?? join('N:\\', 'pi-tmp', 'r15b-snippet');
const GROUP = '750780';
const ROOT_ID = `group-disk-${GROUP}`;
const SPACE = Object.freeze({ providerId: 'ecpan', cloudSubject: 'u-snippet', accountEpoch: 1 });
const CLOCK = 1_767_000_000_000;

async function tempDataDir(prefix) {
  await mkdir(TEST_BASE, { recursive: true });
  return mkdtemp(join(TEST_BASE, prefix));
}

// ---------------------------------------------------------------------------
// 1. 纯函数：定位、窗口、边界
// ---------------------------------------------------------------------------

test('snippetOf：命中在长正文深处时窗口落在命中附近，而不是文档开头', () => {
  const filler = '甲'.repeat(8_000);
  const text = `=== Sheet: 数智化能力平台 === 业务拓扑 | 内网IP 10.153.244.102 ${filler} `
    + '=== Sheet: 风险防控智慧监督平台 === 部署服务 智慧风控流程引擎 | 内网IP 10.153.244.141 | 主机 SZIDC-thinkrisk-001';
  const snippet = snippetOf(text, '风险防控智慧监督平台 部署 IP');
  assert.equal(typeof snippet, 'string');
  assert.match(snippet, /风险防控智慧监督平台/u);
  assert.match(snippet, /10\.153\.244\.141/u);
  assert.equal(snippet.startsWith('…'), true, '窗口前面还有内容，必须用省略号如实标注');
  assert.equal(snippet.length <= KB_SNIPPET_MAX_CHARS, true, '一个命中条目的体积有上界');
});

test('snippetOf：短文档整段返回，不加没有意义的省略号', () => {
  const snippet = snippetOf('内网IP 10.1.2.3，部署在测试集群。', '内网IP');
  assert.equal(snippet, '内网IP 10.1.2.3，部署在测试集群。');
});

test('snippetOf：长锚点优先于短锚点——短词先出现也不许把答案挡在窗口外', () => {
  const text = `${'部署服务'.repeat(200)} 空行 ${'乙'.repeat(2_000)} 风险防控智慧监督平台 10.9.9.9`;
  const snippet = snippetOf(text, '部署 风险防控智慧监督平台');
  assert.match(snippet, /风险防控智慧监督平台/u);
  assert.match(snippet, /10\.9\.9\.9/u);
  // "部署" 在文首出现，若按"最早出现"定位，窗口会落在那片无关文字里。
  assert.equal(snippet.includes('部署服务'), false);
});

test('snippetOf：定位不到就返回 undefined，绝不拿文档开头冒充命中附近', () => {
  assert.equal(snippetOf('完全没有相关词的一段文字', '量子隧穿'), undefined);
  assert.equal(snippetOf('', '任意'), undefined);
  assert.equal(snippetOf('正文', '   '), undefined);
  assert.equal(snippetOf('正文', undefined), undefined);
});

test('snippetOf：ASCII 大小写不敏感，但返回的仍是原文', () => {
  const snippet = snippetOf('主机名 ThinkRisk-001，内网 ip 10.0.0.8。', 'IP');
  assert.match(snippet, /内网 ip 10\.0\.0\.8/u);
  assert.equal(snippet.includes('内网 IP'), false, '不能返回小写化后的副本');
});

test('snippetOf：窗口内的换行折叠成空格，长度含省略号不超上限', () => {
  const text = `开头 ${'丙'.repeat(1_000)}\n\n命中词\n第二行\n第三行`;
  const snippet = snippetOf(text, '命中词', { maxChars: 60 });
  assert.equal(/[\r\n]/u.test(snippet), false);
  assert.match(snippet, /命中词/u);
  assert.equal(snippet.length <= 60, true);
});

test('snippetOf：参数不合法时是 TypeError，不是静默夹紧', () => {
  assert.throws(() => snippetOf('正文', '词', { maxChars: 8 }), TypeError);
  assert.throws(() => snippetOf('正文', '词', { maxChars: 100.5 }), TypeError);
  assert.throws(() => snippetOf('正文', '词', { lead: -1 }), TypeError);
});

test('needlesOf：整句在前、词在后、单字丢弃、上限 8；短词查询仍有锚点', () => {
  assert.deepEqual(needlesOf('风险防控智慧监督平台 部署 IP'), ['风险防控智慧监督平台 部署 ip', '风险防控智慧监督平台', '部署', 'ip']);
  // 单字词被丢弃，但整句仍然是一个锚点（"a b" 作为词组是合法的定位串）。
  assert.deepEqual(needlesOf(' a b '), ['a b']);
  assert.deepEqual(needlesOf('一 二 三'), ['一 二 三'], '单字词不当锚点，整句保留');
  assert.deepEqual(needlesOf('甲'), []);
  const twenty = Array.from({ length: 20 }, (_, i) => `词${'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'[i]}`);
  assert.equal(needlesOf(twenty.join(' ')).length, 8, '锚点个数有上界');
  assert.deepEqual(needlesOf(42), []);
});

// ---------------------------------------------------------------------------
// 2. 真索引：深命中（第二个 sheet）必须自己带着答案
// ---------------------------------------------------------------------------

function diskItem({ id, name }) {
  return {
    appFileId: id,
    fileName: name,
    fileType: 2,
    fileSize: 256,
    fileMd5: `${String(id).padStart(32, '0')}`.slice(0, 32),
    modifyDate: '2026-12-01 10:00:00',
    filePath: null,
  };
}

async function openService(t, { dataDir, layout, files }) {
  const fetchGroupList = async (body) => {
    const items = Array.isArray(layout[body.parentId]) ? layout[body.parentId] : [];
    const page = Number(body.reqPage);
    const size = body.pageSize;
    return {
      code: 'S_OK',
      var: {
        resultList: items.slice((page - 1) * size, (page - 1) * size + size),
        recordCount: items.length,
        pageCount: Math.max(1, Math.ceil(items.length / size)),
      },
    };
  };
  const readFile = async (input) => {
    const entry = files[input.appFileId];
    assert.ok(entry !== undefined, `no fixture bytes for ${input.appFileId}`);
    return { bytes: Buffer.from(entry.text, 'utf8') };
  };
  const service = await openKnowledgeIndexForRoot({
    root: ROOT_ID,
    dataDir,
    space: SPACE,
    fetchGroupList,
    createdByUsn: 10054994,
    readFile,
    now: () => CLOCK,
  });
  t.after(() => service.close());
  return service;
}

const SHEET_ONE = `=== Sheet: 数智化能力平台 ===\n${'拓扑资源池 | 专属云 | 10.153.244.102 | 数智化能力平台 | 孙莹\n'.repeat(160)}`;
const SHEET_ROW = (ip, host) => `部署服务 智慧风控流程引擎 | keepalived, haproxy | 华东-苏州-专属云-移动云支撑系统ECSOAZ1 | 专属云-移动云支撑系统-DMZ-01 | 内网IP ${ip} | N/A | 虚拟机 | ${host} | Linux | 姚磊 | 海山PG\n`;
const SHEET_TWO = '=== Sheet: 风险防控智慧监督平台 ===\n业务拓扑 | 池-拓扑资源池 | 所属可用区名称 | 管控区域 | 内网IP | 设备SN | 系统类型 | 主机名称 | 操作系统类型 | 负责人 | 部署服务 | 备注\n'
  + SHEET_ROW('10.153.244.141', 'SZIDC-ZSY-P1F1-MCORE-VM-thinkrisk-001')
  + SHEET_ROW('10.153.244.140', 'SZIDC-ZSY-P1F1-MCORE-VM-thinkrisk-002')
  + SHEET_ROW('10.153.244.142', 'SZIDC-ZSY-P1F1-MCORE-VM-thinkrisk-003');

test('真索引：命中深在第二个 sheet 时 snippet 带出答案，excerpt 仍是 200 字头部预览', async (t) => {
  const dataDir = await tempDataDir('deep-');
  const service = await openService(t, {
    dataDir,
    layout: { [GROUP]: [diskItem({ id: '1001', name: '资产盘点-现网.txt' })] },
    files: { '1001': { text: SHEET_ONE + SHEET_TWO } },
  });
  const ingest = await service.ingest();
  assert.equal(ingest.documents, 1);

  const hits = await service.search({ query: '风险防控智慧监督平台 部署 IP' });
  assert.equal(hits.length, 1);
  const hit = hits[0];

  // 这就是修复的核心：不需要 kb_read，命中本身已经把答案附近原文递出来。
  assert.equal(typeof hit.snippet, 'string');
  assert.match(hit.snippet, /风险防控智慧监督平台/u);
  // 三行虚拟机记录必须都在窗口里：缺一行就是"照着残缺的小表回答"。
  for (const ip of ['10.153.244.141', '10.153.244.140', '10.153.244.142']) {
    assert.match(hit.snippet, new RegExp(ip.replaceAll('.', '\\.'), 'u'), `${ip} 必须在默认窗口内`);
  }
  assert.equal(hit.snippet.length <= KB_SNIPPET_MAX_CHARS, true);
  // 窗口前面被切过，必须如实标注；模型据此知道前面还有内容。
  assert.equal(hit.snippetTruncated, true);
  assert.equal(hit.snippet.startsWith('…'), true);

  // excerpt 仍是卡片用的 200 字头部预览：它到不了第二个 sheet，这正是当初逼出
  // "kb_read 整本 + 终端 grep" 的原因。两个字段各自保持自己的语义。
  assert.equal(typeof hit.excerpt, 'string');
  assert.equal(hit.excerpt.length <= 200, true);
  assert.equal(/10\.153\.244\.14/u.test(hit.excerpt), false, 'excerpt 是头部预览，不该出现第二个 sheet 的内容');
});

test('真索引：只有检索词汤、没有可读正文的旧行不带 snippet（不拿词汤冒充原文）', async (t) => {
  const dataDir = await tempDataDir('degraded-');
  const service = await openService(t, {
    dataDir,
    layout: { [GROUP]: [diskItem({ id: '1002', name: '旧文档.txt' })] },
    files: { '1002': { text: `开头 ${SHEET_TWO}` } },
  });
  await service.ingest();

  // 模拟 bodies 表出现之前的旧索引行：删掉可读正文，只留 chunks 里的检索词汤。
  const db = new DatabaseSync(service.filePath);
  db.prepare('DELETE FROM bodies').run();
  db.close();

  const hits = await service.search({ query: '风险防控智慧监督平台' });
  assert.equal(hits.length, 1);
  assert.equal('snippet' in hits[0], false, '词汤不是可读原文，不能当 snippet 交给模型');
  assert.equal('excerpt' in hits[0], true, '预览旁路文件还在，卡片仍可显示');
});

// ---------------------------------------------------------------------------
// 3. 工具层：snippet 不再被 excerpt 覆盖，且对模型可见
// ---------------------------------------------------------------------------

const METADATA_HIT = Object.freeze({
  documentId: 'd1',
  title: '资产盘点-现网.xlsx',
  parentPath: '群组空间\\数智能力开发组管理总控表',
  rootId: ROOT_ID,
  kind: 'group-disk',
  groupId: GROUP,
  excerpt: '… 池-拓扑资源池 | 集群 | 模块 | 内网IP | 设备SN | 系统类型 | 主机名称 …',
  score: 9,
});

function searchWithBodyHit(bodyHit) {
  return createKbSearch({
    searchKnowledge: async () => ({ hits: [METADATA_HIT] }),
    readIndex: async () => [bodyHit],
    authorizedGroupIds: () => [GROUP],
    now: () => CLOCK,
  });
}

test('工具层：同一命中既有 excerpt 又有 snippet 时，snippet 不会被头部预览顶掉', async () => {
  const kbSearch = searchWithBodyHit({
    documentId: 'd1',
    title: '资产盘点-现网.xlsx',
    path: '群组空间\\数智能力开发组管理总控表',
    rootId: ROOT_ID,
    kind: 'group-disk',
    groupId: GROUP,
    bodyIndexed: true,
    excerpt: '… 池-拓扑资源池 …',
    snippet: '… === Sheet: 风险防控智慧监督平台 === 内网IP 10.153.244.141 …',
    score: 3,
  });

  const view = kbModelView(await kbSearch({ query: '风险防控智慧监督平台 部署 IP' }));
  assert.equal(view.hits.length, 1);
  assert.match(view.hits[0].snippet, /10\.153\.244\.141/u);
  assert.match(view.hits[0].excerpt, /池-拓扑资源池/u);
  assert.notEqual(view.hits[0].snippet, view.hits[0].excerpt);
});

test('工具层：只有 snippet、没有 excerpt 的命中，snippet 保留且卡片预览回退到它', async () => {
  const kbSearch = createKbSearch({
    searchKnowledge: async () => ({ hits: [] }),
    readIndex: async () => [{
      documentId: 'd2',
      title: '值班日志.md',
      path: '群组空间',
      rootId: ROOT_ID,
      kind: 'group-disk',
      groupId: GROUP,
      bodyIndexed: true,
      snippet: '夜间巡检未发现异常，潮汐锁定观测站温度稳定。',
      score: 1,
    }],
    authorizedGroupIds: () => [GROUP],
    now: () => CLOCK,
  });
  const view = kbModelView(await kbSearch({ query: '潮汐锁定' }));
  assert.match(view.hits[0].snippet, /潮汐锁定/u);
  assert.equal(view.hits[0].excerpt, view.hits[0].snippet, '没有 excerpt 时卡片预览回退到 snippet');
});

test('工具层：snippet 与 excerpt 都有同一个长度上界，模型看到的是截断后的值', async () => {
  const long = '甲'.repeat(KB_EXCERPT_MAX_CHARS + 500);
  const kbSearch = searchWithBodyHit({
    documentId: 'd1',
    rootId: ROOT_ID,
    kind: 'group-disk',
    groupId: GROUP,
    bodyIndexed: true,
    snippet: long,
    score: 1,
  });
  const view = kbModelView(await kbSearch({ query: '甲' }));
  assert.equal(view.hits[0].snippet.length, KB_EXCERPT_MAX_CHARS);
});

test('工具层：kbModelView 的允许清单里真的保留了 snippet 字段', () => {
  const projected = kbModelView({ hits: [{ documentId: 'd1', snippet: '原文窗口', snippetTruncated: true }] });
  assert.equal(projected.hits[0].snippet, '原文窗口');
  assert.equal(projected.hits[0].snippetTruncated, true);
});
