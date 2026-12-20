import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXTRACT_DEPS_REQUIRE_ENV,
  KB_EXTRACT_DEPS_CODE,
  KB_EXTRACT_DEPS_OK_CODE,
  createExtractDepsProbe,
  defaultExtractDir,
  describeExtractDeps,
  extractDepsRequired,
  extractDepsRequirements,
  modulesInPythonSource,
  probeExtractDeps,
} from '../src/kb/extract-deps.mjs';
import { createKbStatusReader } from '../src/remote.mjs';
import { installEcpanCloud } from '../src/index.mjs';
import { Context } from '@deepseek-ai/cordis';
import { createFakeClient, removeDir, tempDir } from './helpers.mjs';

/**
 * 文档解析依赖：清单从代码里来、安装时探测、缺依赖不静默降级。
 *
 * 这三件事各自都有一个"看起来对、实际在说谎"的假解法，所以每条用例都钉住那个反面：
 *
 * 1. **手写一份依赖清单**（比如 `['openpyxl', 'python-docx', …]`）：第一次有人加一个
 *    `import pandas` 时它就开始撒谎。这里用"往目录里丢一个新 .py"证明清单真的来自文件。
 * 2. **每模块起一个进程**：五份格式就是五次解释器冷启动，且失败次数与模块数成正比。
 *    这里断言一次探测只调一次执行器，模块名全在同一次 `-c` 里。
 * 3. **缺依赖就 `t.skip`**：用例看起来在保护真索引，其实从没跑过；用户装完插件遇到的是
 *    "某些文件永远搜不到内容"却没有任何提示。这里既钉住读数本身（`ok:false` +
 *    可粘贴的安装命令），也**真的**用一个坏解释器跑一遍 xlsx 用例，断言它红、不是绿。
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 一个假执行器：记录调用，按给定的"缺哪些包"回答。 */
function fakeRun({ missing = [], installedAll = false, version = '3.12.14', answer = null } = {}) {
  const calls = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, options });
    if (typeof answer === 'function') return answer({ file, args, options });
    const asked = args.slice(4);
    const modules = {};
    for (const name of asked) {
      modules[name] = { stdlib: false, found: installedAll || !missing.includes(name) };
    }
    return { status: 0, stdout: JSON.stringify({ version, modules }), stderr: '' };
  };
  return { run, calls };
}

/** 独立于生产实现的一份 import 扫描：两个实现都说同一句话才算证据。 */
function independentModulesOf(dir) {
  const modules = new Set();
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith('.py') || entry.startsWith('_')) continue;
    for (const line of readFileSync(join(dir, entry), 'utf8').split(/\r?\n/u)) {
      const code = line.replace(/#.*$/u, '').trim();
      const from = /^from\s+([A-Za-z_][\w.]*)\s+import\b/u.exec(code);
      if (from !== null) {
        modules.add(from[1].split('.')[0]);
        continue;
      }
      const plain = /^import\s+(.+)$/u.exec(code);
      if (plain === null) continue;
      for (const part of plain[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/u)[0].split('.')[0].trim();
        if (/^[A-Za-z_]\w*$/u.test(name)) modules.add(name);
      }
    }
  }
  return [...modules].sort();
}

// ---------------------------------------------------------------------------
// 1. 清单从 import 推导
// ---------------------------------------------------------------------------

test('modulesInPythonSource：缩进的 import、from … import、别名与逗号列表都算，行尾注释与字符串不算', () => {
  const source = [
    'from __future__ import annotations',
    '',
    'import os',
    'import json, hashlib',
    'import xml.etree.ElementTree as ET',
    'from typing import Any, Dict',
    '',
    'def extract(path):',
    '    import openpyxl',
    '    import openpyxl  # noqa: PLC0415 - 与桥的局部导入约定一致',
    '    from docx.table import Table',
    '    from PIL import Image, ImageDraw',
    '',
    '# import pandas  这一行是注释，不该进清单',
    'TEXT = "import numpy  # 这是字符串，不是 import 语句"',
    '',
  ].join('\n');
  assert.deepEqual(modulesInPythonSource(source), [
    'PIL', '__future__', 'docx', 'hashlib', 'json', 'openpyxl', 'os', 'typing', 'xml',
  ].sort());
  // 相对导入（`from .x import y`）不是第三方依赖。
  assert.deepEqual(modulesInPythonSource('from .helpers import thing\n'), []);
});

test('依赖清单来自 py 文件的 import：往目录里新加一个 .py 就多一条要求（没有手写清单可以做到）', async (t) => {
  const dir = await tempDir('extract-deps-src-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, 'sheet.py'), 'def extract(path):\n    import openpyxl\n    return ""\n', 'utf8');
  await writeFile(join(dir, 'word.py'), 'from docx import Document\nfrom PIL import Image\n', 'utf8');
  // 桥的约定：`_` 开头的文件不是被分派的格式模块，读清单时跳过。
  await writeFile(join(dir, '_private.py'), 'import secret_helper\n', 'utf8');
  await writeFile(join(dir, 'README.md'), 'import markdown_should_not_count\n', 'utf8');

  const first = extractDepsRequirements({ extractDir: dir });
  assert.equal(first.ok, true);
  assert.deepEqual(first.modules, ['PIL', 'docx', 'openpyxl']);
  assert.deepEqual(first.sources.openpyxl, ['sheet.py']);
  assert.deepEqual(first.sources.PIL, ['word.py']);

  // 关键断言：清单是**读出来的**，不是写死的。这里加一个谁也没听说过的名字。
  await writeFile(join(dir, 'extra.py'), 'import totally_new_dep_xyz\n', 'utf8');
  const second = extractDepsRequirements({ extractDir: dir });
  assert.deepEqual(second.modules, ['PIL', 'docx', 'openpyxl', 'totally_new_dep_xyz'],
    '新增的 import 必须出现在依赖清单里——手写清单在这里就会漏');
  assert.deepEqual(second.sources.totally_new_dep_xyz, ['extra.py']);
});

test('依赖清单来自 py 文件的 import：真实 scripts/extract 的清单与独立解析一致，且全部塞进同一次进程', async () => {
  const dir = defaultExtractDir();
  const expected = independentModulesOf(dir);
  assert.ok(expected.includes('openpyxl'), 'sheet.py 用的是 openpyxl');
  assert.ok(expected.includes('docx'), 'ooxml.py 的 python-docx import 名是 docx');
  assert.ok(expected.includes('pptx'), 'ooxml.py 的 python-pptx import 名是 pptx');
  assert.ok(expected.includes('pypdf'), 'pdf.py 用的是 pypdf');
  assert.ok(expected.includes('PIL'), 'image.py 的 Pillow import 名是 PIL');

  const { run, calls } = fakeRun({ installedAll: true });
  const reading = await probeExtractDeps({ pythonPath: 'C:\\fake\\python.exe', run, extractDir: dir });
  assert.equal(calls.length, 1, '所有模块必须在**一次**子进程里问完，不能每模块一次');
  const [call] = calls;
  assert.deepEqual(call.args.slice(0, 3), ['-X', 'utf8', '-c']);
  // 一次进程能问完两类事实：标准库由解释器自己的 sys.stdlib_module_names 判定，
  // 第三方用 find_spec 查（不真正 import：那会连锁加载依赖，慢且可能抛错）。
  assert.match(call.args[3], /stdlib_module_names/u);
  assert.match(call.args[3], /importlib\.util\.find_spec/u);
  assert.deepEqual([...call.args.slice(4)].sort(), expected,
    '交给解释器的模块名必须正好是 py 文件里 import 的那些');
  assert.deepEqual(reading.modules, expected);
  assert.equal(reading.ok, true);
  assert.deepEqual(reading.missing, []);
});

// ---------------------------------------------------------------------------
// 2. 缺依赖时不得静默降级
// ---------------------------------------------------------------------------

test('缺依赖时不得静默降级：ok=false、missing 是 import 名、installHint 是能直接粘贴的 pip 命令', async (t) => {
  const dir = await tempDir('extract-deps-missing-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, 'all.py'), [
    'import openpyxl',
    'import docx',
    'import pptx',
    'import pypdf',
    'import PIL',
    'import os',
    '',
  ].join('\n'), 'utf8');

  const { run, calls } = fakeRun({ missing: ['openpyxl', 'docx', 'pptx', 'pypdf', 'PIL'] });
  const reading = await probeExtractDeps({ pythonPath: 'C:\\Python\\python.exe', run, extractDir: dir });

  assert.equal(calls.length, 1);
  assert.equal(reading.ok, false, '缺一个包就不是 ok');
  assert.equal(reading.python.ok, true, '解释器本身是好的——缺口在包上，两件事必须分开');
  // `missing` 用 import 名（代码里的事实）；pip 命令用发行名（人要粘贴的东西）。
  assert.deepEqual(reading.missing, ['PIL', 'docx', 'openpyxl', 'pptx', 'pypdf']);
  assert.match(reading.installHint, /^C:\\Python\\python\.exe -m pip install /u);
  for (const distribution of ['pillow', 'python-docx', 'openpyxl', 'python-pptx', 'pypdf']) {
    assert.ok(reading.installHint.includes(distribution), `安装命令必须点名 ${distribution}：${reading.installHint}`);
  }
  // 失败信息本身就带着修复方法：日志与测试红屏都要能直接抄这条命令。
  const text = describeExtractDeps(reading);
  assert.match(text, /依赖不全/u);
  assert.ok(text.includes(reading.installHint), `说明文字必须包含安装命令：${text}`);

  // 名字不一致的只有这三个；其余模块退化成 import 名，绝不被悄悄丢掉。
  await writeFile(join(dir, 'future.py'), 'import some_future_dep\n', 'utf8');
  const unknown = await probeExtractDeps({
    pythonPath: 'C:\\Python\\python.exe',
    run: fakeRun({ missing: ['some_future_dep'] }).run,
    extractDir: dir,
  });
  assert.deepEqual(unknown.missing, ['some_future_dep']);
  assert.match(unknown.installHint, /-m pip install some_future_dep$/u,
    '表里没有的模块要退化成 import 名，而不是被静默丢掉');
});

test('缺依赖时不得静默降级：坏解释器下 xlsx 用例必须红，而不是 skip（且只有一个显式逃生口）', (t) => {
  // 这条用例在**子进程**里跑真的 test 文件：只有真的跑一遍，才能证明"不再是 skip"。
  // 一个不存在的解释器就足以让旧实现走到 `t.skip`——那正是要消灭的静默降级。
  const target = join(ROOT, 'test', 'kb-hit-snippet.test.mjs');
  const runChild = (extraEnv = {}) => {
    const env = { ...process.env, DSH_PYTHON: 'Z:\\no-such-python\\python.exe', ...extraEnv };
    delete env.NODE_TEST_CONTEXT;
    delete env[EXTRACT_DEPS_REQUIRE_ENV];
    for (const [key, value] of Object.entries(extraEnv)) env[key] = value;
    return spawnSync(process.execPath, ['--test', target], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 180_000,
      env,
    });
  };
  const xlsxCase = '真 xlsx（3 个 sheet）';

  const failing = runChild();
  const failingOutput = `${failing.stdout ?? ''}${failing.stderr ?? ''}`;
  assert.notEqual(failing.status, 0, `缺依赖时整份用例必须是失败退出：\n${failingOutput}`);
  assert.match(failingOutput, new RegExp(xlsxCase, 'u'), '失败信息里要能认出是哪条用例');
  assert.doesNotMatch(failingOutput, /skipped 1/u, '不许再把这条用例静默跳过');
  assert.match(failingOutput, /DSH_PYTHON/u, '失败信息必须告诉人下一步去哪（设置 DSH_PYTHON）');

  // 唯一允许跳过的情形：显式声明"我知道这台机器没有解析环境"。默认必须是失败。
  const escaped = runChild({ [EXTRACT_DEPS_REQUIRE_ENV]: '0' });
  const escapedOutput = `${escaped.stdout ?? ''}${escaped.stderr ?? ''}`;
  assert.equal(escaped.status, 0, `显式设 ${EXTRACT_DEPS_REQUIRE_ENV}=0 后允许跳过：\n${escapedOutput}`);
  assert.match(escapedOutput, /skipped 1/u);
  t.diagnostic('默认失败 / 显式 0 才跳过，两条路径都已实测');
});

test('逃生口解析：只有显式的 0/false/off/no 才降级，其余一切（含未设置）都必须失败', () => {
  assert.equal(extractDepsRequired({}), true);
  assert.equal(extractDepsRequired({ [EXTRACT_DEPS_REQUIRE_ENV]: '' }), true);
  assert.equal(extractDepsRequired({ [EXTRACT_DEPS_REQUIRE_ENV]: '1' }), true);
  assert.equal(extractDepsRequired({ [EXTRACT_DEPS_REQUIRE_ENV]: 'yes' }), true, '看不懂的值不得放宽门禁');
  assert.equal(extractDepsRequired({ [EXTRACT_DEPS_REQUIRE_ENV]: '0' }), false);
  assert.equal(extractDepsRequired({ [EXTRACT_DEPS_REQUIRE_ENV]: 'false' }), false);
  assert.equal(extractDepsRequired({ [EXTRACT_DEPS_REQUIRE_ENV]: 'OFF' }), false);
  assert.equal(extractDepsRequired({ [EXTRACT_DEPS_REQUIRE_ENV]: ' no ' }), false);
});

test('解释器缺失/跑不通/输出读不懂/超时：每种都是具名 reason，不把"查不了"说成"没有依赖"', async (t) => {
  const dir = await tempDir('extract-deps-reasons-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, 'lib.py'), 'import openpyxl\n', 'utf8');

  const cases = [
    {
      name: '没有解析到解释器',
      reading: await probeExtractDeps({ pythonPath: null, extractDir: dir }),
      reason: 'python-unresolved',
      detail: /DSH_PYTHON/u,
    },
    {
      name: '解释器不存在（ENOENT）',
      reading: await probeExtractDeps({
        pythonPath: 'Z:\\nope\\python.exe',
        extractDir: dir,
        run: async () => ({ status: null, code: 'ENOENT', killed: false, stdout: '', stderr: '' }),
      }),
      reason: 'python-unresolved',
      detail: /DSH_PYTHON/u,
    },
    {
      name: '解释器跑不起来（非零退出）',
      reading: await probeExtractDeps({
        pythonPath: 'C:\\x\\python.exe',
        extractDir: dir,
        run: async () => ({ status: 2, killed: false, stdout: '', stderr: 'Fatal Python error: init failed\n' }),
      }),
      reason: 'python-not-runnable',
      detail: /Fatal Python error/u,
    },
    {
      name: '输出读不懂',
      reading: await probeExtractDeps({
        pythonPath: 'C:\\x\\python.exe',
        extractDir: dir,
        run: async () => ({ status: 0, killed: false, stdout: 'not json at all\n', stderr: '' }),
      }),
      reason: 'probe-output-unreadable',
      detail: /not json/u,
    },
    {
      name: '超时被杀',
      reading: await probeExtractDeps({
        pythonPath: 'C:\\x\\python.exe',
        extractDir: dir,
        run: async () => ({ status: null, killed: true, stdout: '', stderr: '' }),
      }),
      reason: 'probe-timeout',
      detail: /sys\.version/u,
    },
  ];

  for (const entry of cases) {
    assert.equal(entry.reading.ok, false, `${entry.name}: 查不了就不能说 ok`);
    assert.equal(entry.reading.reason, entry.reason, `${entry.name}: reason 必须是稳定码`);
    // 查不了的时候 `missing` 不能编：标准库/第三方的区分本身就需要一个能跑的解释器。
    assert.deepEqual(entry.reading.missing, [], `${entry.name}: 没有可信读数时不得编一份缺失清单`);
    assert.match(describeExtractDeps(entry.reading), entry.detail, `${entry.name}: 说明里要能看出下一步`);
  }
});

test('读不到 scripts/extract 时不能回答"零依赖"：那是把"我查不了"说成"一切正常"', async (t) => {
  const dir = await tempDir('extract-deps-nodir-');
  t.after(() => removeDir(dir));
  const { run, calls } = fakeRun({ installedAll: true });
  const reading = await probeExtractDeps({
    pythonPath: 'C:\\x\\python.exe',
    run,
    extractDir: join(dir, 'no-such-dir'),
  });
  assert.equal(calls.length, 0, '连脚本都读不到时不必起进程');
  assert.equal(reading.ok, false);
  assert.equal(reading.reason, 'extract-scripts-unreadable');
  assert.deepEqual(reading.missing, []);
  assert.match(describeExtractDeps(reading), /读不到 scripts\/extract/u);
});

// ---------------------------------------------------------------------------
// 3. 缓存读数：单飞、退避、稳定日志码
// ---------------------------------------------------------------------------

test('createExtractDepsProbe：冷读数单飞、失败打一条 kb-extract-deps-missing、退避期内不再起进程', async (t) => {
  const dir = await tempDir('extract-deps-probe-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, 'lib.py'), 'import openpyxl\nimport os\n', 'utf8');

  const warnings = [];
  const infos = [];
  const { run, calls } = fakeRun({ missing: ['openpyxl'] });
  const probe = createExtractDepsProbe({
    pythonPath: 'C:\\x\\python.exe',
    extractDir: dir,
    run,
    logger: { warn: (...args) => warnings.push(args), info: (...args) => infos.push(args) },
    waitMs: 5_000,
  });

  assert.equal(probe.status(), null, '还没测过时读数是 null：不能冒充"齐全"');
  await Promise.all([probe.ensure(), probe.ensure()]);
  assert.equal(calls.length, 1, '并发两次 ensure 只能起一次进程（single-flight）');
  assert.equal(probe.status().ok, false);
  assert.equal(calls.length, 1);
  // 失败读数在退避期内不重试，否则每次面板渲染都要起一个进程。
  await probe.ensure();
  assert.equal(calls.length, 1, '退避期内不得重试');
  assert.equal(warnings.length, 1, '同一份读数只记一条警告');
  assert.equal(warnings[0][1], KB_EXTRACT_DEPS_CODE);
  assert.ok(String(warnings[0][0]).includes('-m pip install openpyxl'), `日志要带可粘贴的命令：${warnings[0][0]}`);
  assert.deepEqual(infos, []);
});

test('createExtractDepsProbe：齐全时只记一条 kb-extract-deps-ok，且读数里带解释器版本', async (t) => {
  const dir = await tempDir('extract-deps-probe-ok-');
  t.after(() => removeDir(dir));
  await writeFile(join(dir, 'lib.py'), 'import openpyxl\nimport os\n', 'utf8');

  const warnings = [];
  const infos = [];
  const { run, calls } = fakeRun({ installedAll: true });
  const probe = createExtractDepsProbe({
    pythonPath: 'C:\\x\\python.exe',
    extractDir: dir,
    run,
    logger: { warn: (...args) => warnings.push(args), info: (...args) => infos.push(args) },
  });
  await probe.ensure();
  assert.equal(calls.length, 1);
  assert.equal(probe.status().ok, true);
  assert.equal(probe.status().python.version, '3.12.14');
  assert.deepEqual(warnings, []);
  assert.equal(infos.length, 1);
  assert.equal(infos[0][1], KB_EXTRACT_DEPS_OK_CODE);
  await probe.ensure();
  assert.equal(infos.length, 1, '同一份读数不得反复刷屏');
});

// ---------------------------------------------------------------------------
// 4. 读取面：kbStatus.extractDeps
// ---------------------------------------------------------------------------

/** 一个只够 `kbStatus` 读的投影句柄（开关本体不是本条用例的对象）。 */
function statusReader(extra = {}) {
  const session = Object.freeze({ id: 'session-extract-deps' });
  const projectionHandle = {
    stateOf(target) {
      if (target !== session) throw new Error('the projection handle was asked about another Session');
      return { enabled: true, settledSeq: 0, pending: {}, spaces: [] };
    },
  };
  // `kbStatus(agent)` 的入参是 Agent（`agent.session` 才是那个 Session）；这里给一个最小
  // 的 Agent 形状，而不是直接塞 Session——否则读到的永远是"未就绪"，用例就成了假绿。
  return createKbStatusReader({ projectionHandle, grants: { list: () => [] }, ...extra })({ session });
}

test('kbStatus.extractDeps：缺依赖时读取面如实报 ok:false 并带上可粘贴的安装命令', () => {
  const reading = {
    ok: false,
    missing: Object.freeze(['openpyxl']),
    installHint: 'python -m pip install openpyxl',
  };
  const status = statusReader({ extractDeps: () => reading });
  assert.deepEqual(status.extractDeps, {
    ok: false,
    missing: ['openpyxl'],
    installHint: 'python -m pip install openpyxl',
  });
  assert.equal(status.enabled, true, '解析能力缺失不得影响开关本身的读数');

  // 还没测完时是 `ok: null`，不能读成"齐全"。
  assert.equal(statusReader({ extractDeps: () => null }).extractDeps.ok, null);
  // 一个会抛的读数也不能让整次 kbStatus 失败。
  const throwing = statusReader({ extractDeps: () => { throw new Error('probe blew up'); } });
  assert.equal(throwing.extractDeps.ok, null);
  assert.equal(throwing.enabled, true);
  // 未接线（第三方 Host / 旧组合）时字段整体不出现：不伪造一个"没问题"。
  assert.equal('extractDeps' in statusReader(), false);
});

test('status() 也带 extractDeps：云空间页是 root-scope 面板，没有 Session 可以喂给 kbStatus(agent)', async (t) => {
  // 这是"提示到用户眼前"的唯一回路：云空间页（`main`，root scope）读的是 `status()`，
  // `kbStatus(agent)` 在那个页面上根本调不到。所以 Host 把同一个读数同时挂在两处。
  const dir = await tempDir('extract-deps-status-');
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await removeDir(dir); });
  ctx.provide('ecpanClient', createFakeClient({ bots: [] }));
  const fakeProbe = {
    ensure: async () => undefined,
    status: () => ({ ok: false, missing: ['openpyxl'], installHint: 'python -m pip install openpyxl' }),
  };
  const installed = await installEcpanCloud(ctx, {
    config: { dataDir: dir, watchConnection: false },
    kb: { extractDeps: fakeProbe },
  });
  t.after(() => installed.close());
  const status = await ctx.ecpanCloud.status();
  assert.deepEqual(status.extractDeps, {
    ok: false,
    missing: ['openpyxl'],
    installHint: 'python -m pip install openpyxl',
  }, 'status() 必须带上同一个解析能力读数，否则面板拿不到它');
  assert.equal(typeof status.contractVersion, 'number', '原有字段不动');
  assert.equal(installed.extractDeps, fakeProbe, '注入的探测单元必须就是被使用的那个');
});
