/**
 * 文档正文提取的**外部依赖**：从代码里推导清单、安装时探测、缺依赖时如实说话。
 *
 * ## 要解决的问题
 * docx / pptx / xlsx / xlsm / pdf / 图片的正文由 `scripts/extract-document.py` 与
 * `scripts/extract/*.py`（sheet / ooxml / pdf / image）解析，它们需要外部 Python 与
 * `openpyxl` / `python-docx` / `python-pptx` / `pypdf` / `Pillow`。这些包不在本包的
 * 运行时依赖里（本包必须 `dependencies === undefined`，见 `scripts/check.mjs`），所以
 * 一台没装它们的机器上，那些格式会**永远搜不到正文**——而在此之前，用户看不到任何
 * 提示：xlsx 用例在缺 `openpyxl` 时 `t.skip`，安静地"通过"。
 *
 * ## 三条硬规则
 * 1. **依赖清单来自代码本身**：{@link extractDepsRequirements} 直接读
 *    `scripts/extract/*.py` 的 `import` / `from … import`，取顶层模块名。不手写一份
 *    平行清单——那种清单第一次有人加一个 `import pandas` 时就开始说谎。
 * 2. **标准库/第三方由解释器自己判定**：Node 侧只负责"这些名字被 import 了"，
 *    "哪些是标准库"交给 Python 的 `sys.stdlib_module_names`（一次进程内的事实），
 *    于是这里也不需要维护第二份 stdlib 名单。
 * 3. **一次子进程问完**：所有模块塞进**同一次** `python -c`，而不是每模块一次进程。
 *
 * ## 只探测，不安装
 * 这里不发网络请求、不跑 pip、不写文件。缺依赖时给出的是一条**可粘贴的**安装命令
 * （{@link probeExtractDeps} 的 `installHint`）；自动安装是另一件事，需要单独的设计与
 * 授权。
 */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { defaultBridgePath } from './extract-external.mjs';

/** 缺依赖时的稳定日志码：运维按这个码 grep，而不是按中文措辞。 */
export const KB_EXTRACT_DEPS_CODE = 'kb-extract-deps-missing';
/** 探测通过时的稳定日志码（同样为了可 grep）。 */
export const KB_EXTRACT_DEPS_OK_CODE = 'kb-extract-deps-ok';

/** 一次批量探测的上限。单次 `python -c` 在冷启动上通常 50–150 ms。 */
export const EXTRACT_DEPS_TIMEOUT_MS = 5_000;
/** `kbStatus` 为一次冷探测最多等待多久——超过就如实回答"还没测完"。 */
export const EXTRACT_DEPS_WAIT_MS = 1_500;
/** 一次读数的复用时长：装完包不必重启，最迟 10 分钟内面板就会看到。 */
export const EXTRACT_DEPS_TTL_MS = 10 * 60_000;
/** 失败读数在多久内不重试：否则每次面板渲染都要起一个进程。 */
export const EXTRACT_DEPS_RETRY_MS = 60_000;
/** 唯一的逃生口：显式设成 0/false/off 才允许"跳过缺依赖的用例"，**默认必须是失败**。 */
export const EXTRACT_DEPS_REQUIRE_ENV = 'DSH_KB_REQUIRE_EXTRACT_DEPS';

/**
 * import 名 → pip 发行名。
 *
 * 只有**名字不一致**的三个需要登记（`Pillow` 的 import 名是 `PIL`，`python-docx` 是
 * `docx`，`python-pptx` 是 `pptx`）。表里没有的模块退化成 import 名本身——这条兜底是
 * 刻意的：新增一个第三方 import 时，安装命令会写成包名而不是被悄悄丢掉。
 */
const DISTRIBUTION_NAMES = Object.freeze({
  PIL: 'pillow',
  docx: 'python-docx',
  pptx: 'python-pptx',
});

/** 没有解释器时可执行的下一步（不是 pip 命令：装包修不了"没有 python"）。 */
const PYTHON_MISSING_HINT = '设置环境变量 DSH_PYTHON 指向 python.exe（或在 DSH_HOME 下安装随附运行时）';

const FROM_IMPORT = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/u;
const PLAIN_IMPORT = /^\s*import\s+(.+?)\s*$/u;
const IDENTIFIER = /^[A-Za-z_]\w*$/u;

/**
 * 一次批量探测的 Python 侧脚本。
 *
 * 为什么不是"N 次 `python -c 'import x'`"：每次进程启动都要 40–80 ms（Windows 更贵），
 * 五个模块就是五次冷启动，而且失败的次数与模块数成正比。这里一次进程把版本和每个模块的
 * 两类事实都问完：
 * - `stdlib`：名字是否在解释器自己的 `sys.stdlib_module_names` 里（3.10+；老解释器没有
 *   这个集合时按"不是标准库"处理，此时 `find_spec` 仍然会说真话）；
 * - `found`：`importlib.util.find_spec(name)` 是否非空（**不真正 import**：import 一个
 *   解析库会连锁加载它自己的依赖，慢且可能因环境问题抛错）。
 */
const PROBE_SCRIPT = [
  'import importlib.util, json, sys',
  'stdlib = set(getattr(sys, "stdlib_module_names", ()) or ())',
  'out = {"version": "%d.%d.%d" % tuple(sys.version_info[:3]), "modules": {}}',
  'for name in sys.argv[1:]:',
  '    entry = {"stdlib": name in stdlib, "found": False}',
  '    if not entry["stdlib"]:',
  '        try:',
  '            entry["found"] = importlib.util.find_spec(name) is not None',
  '        except Exception:',
  '            entry["found"] = False',
  '    out["modules"][name] = entry',
  'print(json.dumps(out))',
].join('\n');

/** 顶层模块名（`docx.table` → `docx`）；不是合法标识符时返回 `null`。 */
function topLevelOf(specifier) {
  const head = String(specifier ?? '').split('.').shift();
  return typeof head === 'string' && IDENTIFIER.test(head) ? head : null;
}

/**
 * 一个 Python 源文件里被 import 的**顶层**模块名，去重后排序。
 *
 * 只认行首的 `import` / `from … import`（缩进允许：`scripts/extract/*.py` 把第三方
 * 依赖写在函数里，正是为了"桥只读 EXTENSIONS 时不要求解析库可导入"）。行尾注释会被
 * 去掉，所以 `import openpyxl  # noqa` 与 `import openpyxl` 等价。
 *
 * 这里**不**区分标准库与第三方：Node 不该维护那份名单，解释器自己知道（见
 * {@link probeExtractDeps}）。
 *
 * @param {string} source 一个 `.py` 文件的全部内容
 * @returns {string[]} 顶层模块名，去重并按字典序
 */
export function modulesInPythonSource(source) {
  const found = new Set();
  for (const rawLine of String(source ?? '').split(/\r?\n/u)) {
    const line = rawLine.split('#', 1)[0];
    const from = FROM_IMPORT.exec(line);
    if (from !== null) {
      const name = topLevelOf(from[1]);
      if (name !== null) found.add(name);
      continue;
    }
    const plain = PLAIN_IMPORT.exec(line);
    if (plain === null) continue;
    for (const part of plain[1].split(',')) {
      // `import a as b` / `import a.b` 都只关心顶层包名 `a`。
      const name = topLevelOf(part.trim().split(/\s+as\s+/u)[0].trim());
      if (name !== null) found.add(name);
    }
  }
  return [...found].sort();
}

/**
 * 本包随附的格式模块目录（`scripts/extract/`）。
 *
 * 路径来自 `defaultBridgePath()`，也就是运行时真正要执行的那个桥文件所在目录——桥换了
 * 位置，依赖清单的读取位置跟着换，不另写一份定位逻辑。
 *
 * @returns {string} `<包>/scripts/extract`
 */
export function defaultExtractDir() {
  return join(dirname(defaultBridgePath()), 'extract');
}

/**
 * 从**代码本身**推导解析一份文档需要哪些 Python 模块。
 *
 * @param {object} [options]
 * @param {string} [options.extractDir] 格式模块目录；默认 {@link defaultExtractDir}
 * @returns {Readonly<{ok: boolean, dir: string, reason?: string,
 *   modules: readonly string[], sources: Readonly<Record<string, readonly string[]>>}>}
 *   `ok: false` 表示连脚本都读不到（插件不完整）——此时**不能**回答"没有依赖"，那是
 *   把"我查不了"说成"一切正常"。
 */
export function extractDepsRequirements({ extractDir = null } = {}) {
  const dir = typeof extractDir === 'string' && extractDir !== '' ? extractDir : defaultExtractDir();
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return Object.freeze({
      ok: false, dir, reason: 'extract-scripts-unreadable',
      modules: Object.freeze([]), sources: Object.freeze({}),
    });
  }
  /** @type {Map<string, string[]>} */
  const sources = new Map();
  for (const entry of [...entries].sort()) {
    // 与桥一致：跳过 `_` 开头的文件（它们不是被分派的格式模块）。
    if (!entry.endsWith('.py') || entry.startsWith('_')) continue;
    let source;
    try {
      source = readFileSync(join(dir, entry), 'utf8');
    } catch {
      return Object.freeze({
        ok: false, dir, reason: 'extract-scripts-unreadable',
        modules: Object.freeze([]), sources: Object.freeze({}),
      });
    }
    for (const module of modulesInPythonSource(source)) {
      const files = sources.get(module) ?? [];
      files.push(entry);
      sources.set(module, files);
    }
  }
  const modules = Object.freeze([...sources.keys()].sort());
  const frozenSources = Object.freeze(Object.fromEntries(
    [...sources.entries()].map(([module, files]) => [module, Object.freeze([...files])]),
  ));
  return Object.freeze({ ok: true, dir, modules, sources: frozenSources });
}

/** 可直接粘贴的可执行名：只含空白时才加引号，正常路径保持干净。 */
function executableText(pythonPath) {
  const text = String(pythonPath);
  return /\s/u.test(text) ? `"${text}"` : text;
}

function missingList(missing) {
  const names = [...new Set(missing.map((module) => DISTRIBUTION_NAMES[module] ?? module))];
  return names.join(' ');
}

/** 把 stderr/stdout 收成一行（≤200 字符）：诊断要能贴进日志，且不含正文。 */
function tailOf(value) {
  const text = typeof value === 'string' ? value : '';
  const line = text.split(/\r?\n/u).map((entry) => entry.trim()).filter((entry) => entry !== '').pop();
  return typeof line === 'string' ? line.slice(0, 200) : '';
}

function freezeReading(reading) {
  return Object.freeze({
    python: Object.freeze(reading.python ?? { ok: false }),
    modules: Object.freeze([...(reading.modules ?? [])]),
    missing: Object.freeze([...(reading.missing ?? [])]),
    ok: reading.ok === true,
    installHint: typeof reading.installHint === 'string' ? reading.installHint : '',
    reason: typeof reading.reason === 'string' ? reading.reason : null,
    ...(typeof reading.detail === 'string' && reading.detail !== '' ? { detail: reading.detail } : {}),
  });
}

/**
 * 一次读数的人话（日志、测试失败信息、面板提示共用同一句话）。
 *
 * @param {object} reading {@link probeExtractDeps} 的返回值
 * @returns {string} 一行中文结论，缺依赖时**带可粘贴的安装命令**
 */
export function describeExtractDeps(reading) {
  const reason = reading?.reason ?? null;
  const modules = Array.isArray(reading?.missing) ? reading.missing : [];
  const installHint = typeof reading?.installHint === 'string' ? reading.installHint : '';
  if (reason === 'extract-scripts-unreadable') {
    return '读不到 scripts/extract/*.py，无法确认文档解析依赖（插件安装不完整？）';
  }
  if (reason === 'python-unresolved') {
    return `没有可用的 Python 解释器：docx/xlsx/pptx/pdf/图片的正文不会被提取。${installHint}`;
  }
  if (reason === 'python-not-runnable' || reason === 'probe-timeout') {
    return `Python 存在但依赖探测没跑通（${reason}）${reading?.detail ? `：${reading.detail}` : ''}。${installHint}`;
  }
  if (reason === 'probe-output-unreadable') {
    return `Python 存在但依赖探测的输出读不懂${reading?.detail ? `：${reading.detail}` : ''}`;
  }
  if (modules.length > 0) {
    return `文档解析依赖不全：缺少 ${missingList(modules)}（import 名：${modules.join(', ')}），`
      + `这些格式的正文不会被提取。安装：${installHint || '见插件文档'}`;
  }
  return `文档解析依赖齐全（${Array.isArray(reading?.modules) ? reading.modules.length : 0} 个 import，均在位）`;
}

/**
 * `DSH_KB_REQUIRE_EXTRACT_DEPS` 的解析。
 *
 * 只有**显式**的 0 / false / off / no 才把"缺依赖"降级为跳过；没设、空串、`1`、`true`
 * 以及任何看不懂的值都保持默认——**默认必须是失败**，因为一个静默跳过的用例比一条红的
 * 用例危险得多：它看起来在保护，其实从没跑过。
 *
 * @param {object} [env]
 * @returns {boolean} `true` = 缺依赖必须让调用方失败
 */
export function extractDepsRequired(env = process.env) {
  let raw;
  try {
    raw = env?.[EXTRACT_DEPS_REQUIRE_ENV];
  } catch {
    raw = undefined;
  }
  if (raw === undefined || raw === null) return true;
  const text = String(raw).trim().toLowerCase();
  if (text === '') return true;
  return !(text === '0' || text === 'false' || text === 'off' || text === 'no');
}

/** 子进程环境：显式 UTF-8，不依赖控制台代码页（与桥的约定一致）。 */
function pythonEnv(env) {
  return { ...(env ?? process.env), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
}

/**
 * 默认的执行器：一次 `execFile`，失败也**不 reject**（返回 status/killed/输出），
 * 因为"解释器不存在"和"解释器跑错了"是两种都要如实报告的结果，不是异常。
 */
async function runPython(pythonPath, args, { timeoutMs, env } = {}) {
  return new Promise((resolvePromise) => {
    execFile(pythonPath, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      env: pythonEnv(env),
    }, (error, stdout, stderr) => {
      resolvePromise({
        status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        code: error ? (typeof error.code === 'string' ? error.code : null) : null,
        killed: error?.killed === true,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

function parseProbeOutput(stdout) {
  const line = String(stdout ?? '').trim().split('\n').filter((entry) => entry.trim() !== '').pop();
  if (line === undefined) return null;
  try {
    const parsed = JSON.parse(line);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 探测一次：Python 在不在、随包的格式模块需要哪些 import、缺了哪几个。
 *
 * 整个过程**一次**子进程、**不发网络请求**、**不装包**、**不写文件**。
 *
 * @param {object} [options]
 * @param {string|null} [options.pythonPath] 解释器路径；缺省/空串按"没有解释器"回答
 * @param {(file: string, args: string[], options: object) => Promise<{status: number|null,
 *   stdout?: string, stderr?: string, killed?: boolean}>} [options.run]
 *   执行器。可注入是为了让测试不依赖本机 Python：进程边界之外的一切都是纯函数。
 * @param {object} [options.env] 子进程环境（默认 `process.env`）
 * @param {string} [options.extractDir] 格式模块目录；默认 {@link defaultExtractDir}
 * @param {number} [options.timeoutMs]
 * @returns {Promise<Readonly<{
 *   python: Readonly<{ok: boolean, version?: string, path?: string}>,
 *   modules: readonly string[],
 *   missing: readonly string[],
 *   ok: boolean,
 *   installHint: string,
 *   reason: string|null,
 *   detail?: string,
 * }>>}
 *   - `missing` 是**import 名**（`docx` 而不是 `python-docx`），`installHint` 里才是
 *     pip 发行名：前者是代码里的事实，后者是人要粘贴的命令；
 *   - `ok` 为真**必须**同时满足"解释器跑通"与"一个都不缺"；
 *   - `python.ok` 为假时 `missing` 是空数组：没有解释器时无法区分标准库与第三方，
 *     这时唯一的真相是 `reason`（`python-unresolved` 等），不是编一份清单。
 */
export async function probeExtractDeps({
  pythonPath = null,
  run = runPython,
  env = process.env,
  extractDir = null,
  timeoutMs = EXTRACT_DEPS_TIMEOUT_MS,
} = {}) {
  const requirements = extractDepsRequirements({ extractDir });
  const resolved = typeof pythonPath === 'string' && pythonPath.trim() !== '' ? pythonPath.trim() : null;
  const pathField = resolved === null ? {} : { path: resolved };

  if (requirements.ok !== true) {
    return freezeReading({
      python: { ok: false, ...pathField },
      modules: [],
      missing: [],
      ok: false,
      installHint: '',
      reason: 'extract-scripts-unreadable',
    });
  }
  if (resolved === null) {
    return freezeReading({
      python: { ok: false },
      modules: requirements.modules,
      missing: [],
      ok: false,
      installHint: PYTHON_MISSING_HINT,
      reason: 'python-unresolved',
    });
  }

  let result;
  try {
    result = await run(resolved, ['-X', 'utf8', '-c', PROBE_SCRIPT, ...requirements.modules], {
      timeoutMs,
      env,
    });
  } catch (error) {
    return freezeReading({
      python: { ok: false, ...pathField },
      modules: requirements.modules,
      missing: [],
      ok: false,
      installHint: PYTHON_MISSING_HINT,
      reason: 'python-not-runnable',
      detail: tailOf(error?.message),
    });
  }

  if (result?.killed === true) {
    return freezeReading({
      python: { ok: false, ...pathField },
      modules: requirements.modules,
      missing: [],
      ok: false,
      installHint: `确认解释器可用后重试：${executableText(resolved)} -c "import sys; print(sys.version)"`,
      reason: 'probe-timeout',
    });
  }
  // ENOENT = 解释器不在那个路径上（环境变量过期、运行时被移走）。这与"解释器在、但跑错
  // 了"是两个不同的运维动作，所以分成两个 reason，而不是都叫 python-not-runnable。
  if (result?.code === 'ENOENT') {
    return freezeReading({
      python: { ok: false, ...pathField },
      modules: requirements.modules,
      missing: [],
      ok: false,
      installHint: PYTHON_MISSING_HINT,
      reason: 'python-unresolved',
    });
  }
  if (result?.status !== 0) {
    return freezeReading({
      python: { ok: false, ...pathField },
      modules: requirements.modules,
      missing: [],
      ok: false,
      installHint: `确认解释器可用后重试：${executableText(resolved)} -c "import sys; print(sys.version)"`,
      reason: 'python-not-runnable',
      detail: tailOf(result?.stderr) || tailOf(result?.stdout),
    });
  }
  const parsed = parseProbeOutput(result?.stdout);
  if (parsed === null) {
    return freezeReading({
      python: { ok: false, ...pathField },
      modules: requirements.modules,
      missing: [],
      ok: false,
      installHint: '',
      reason: 'probe-output-unreadable',
      detail: tailOf(result?.stdout),
    });
  }

  const answers = parsed.modules !== null && typeof parsed.modules === 'object' ? parsed.modules : {};
  const missing = [];
  for (const module of requirements.modules) {
    const answer = answers[module] !== null && typeof answers[module] === 'object' ? answers[module] : {};
    if (answer.stdlib === true) continue;
    // 解释器没有回答这个名字时按"缺"处理：一份不完整的答案不能被读成"一切都在"。
    if (answer.found === true) continue;
    missing.push(module);
  }
  const version = typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : undefined;
  return freezeReading({
    python: { ok: true, ...(version === undefined ? {} : { version }), ...pathField },
    modules: requirements.modules,
    missing,
    ok: missing.length === 0,
    installHint: missing.length === 0 ? '' : `${executableText(resolved)} -m pip install ${missingList(missing)}`,
    reason: null,
  });
}

/**
 * 一份**缓存**的探测读数，给安装路径与 `kbStatus` 共用。
 *
 * 规则与 `kb/space-titles.mjs` 的取名缓存完全一致，因为两者都在同一条渲染路径上：
 * - 温读数直接回答，`kbStatus` 不等任何东西；
 * - 冷读数触发**一次**探测（single-flight），调用方最多等 `waitMs`，等到了就有，
 *   没等到就如实回答"还没测完"（`ok: null`），绝不用"没问题"冒充未测量；
 * - 探测失败不抛错：读数里带 `reason`，面板照常渲染；
 * - 失败读数在 `retryMs` 内不重试（否则每次面板渲染都起一个进程）；
 * - 每次读数**变化**时打一行日志（稳定码 `kb-extract-deps-missing` / `-ok`），
 *   同一份读数不重复刷屏。
 *
 * @param {object} [options]
 * @param {string|(() => string|null)|null} [options.pythonPath] 解释器路径，或每次探测
 *   时才求值的 getter（环境可能被宿主延迟注入）
 * @param {object} [options.env]
 * @param {string} [options.extractDir]
 * @param {Function} [options.run] 注入的执行器（测试用）
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.retryMs]
 * @param {number} [options.waitMs]
 * @param {number} [options.timeoutMs]
 * @param {{info?: Function, warn?: Function}|null} [options.logger]
 * @returns {Readonly<{ensure: () => Promise<void>, status: () => object|null,
 *   refresh: () => Promise<object>, snapshot: () => object}>}
 */
export function createExtractDepsProbe({
  pythonPath = null,
  env = process.env,
  extractDir = null,
  run = null,
  now = Date.now,
  ttlMs = EXTRACT_DEPS_TTL_MS,
  retryMs = EXTRACT_DEPS_RETRY_MS,
  waitMs = EXTRACT_DEPS_WAIT_MS,
  timeoutMs = EXTRACT_DEPS_TIMEOUT_MS,
  logger = null,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('createExtractDepsProbe now must be a function');
  for (const [field, value] of [['ttlMs', ttlMs], ['retryMs', retryMs], ['waitMs', waitMs], ['timeoutMs', timeoutMs]]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`createExtractDepsProbe ${field} must be a non-negative integer`);
    }
  }

  /** @type {object|null} */
  let reading = null;
  /** @type {number|null} */
  let measuredAt = null;
  /** @type {number|null} */
  let retryAt = null;
  /** @type {Promise<object>|null} */
  let inflight = null;
  /** @type {string|null} */
  let loggedKey = null;

  function pythonPathNow() {
    try {
      return typeof pythonPath === 'function' ? pythonPath() : pythonPath;
    } catch {
      return null;
    }
  }

  function isStale() {
    if (retryAt !== null && now() < retryAt) return false;
    return measuredAt === null || now() - measuredAt >= ttlMs;
  }

  function logReading(next, elapsedMs) {
    const key = `${next.ok === true ? 'ok' : 'bad'}|${next.reason ?? ''}|${next.missing.join(',')}`;
    if (key === loggedKey) return;
    loggedKey = key;
    try {
      if (next.ok === true) {
        logger?.info?.(`[ecpan-cloud] ${describeExtractDeps(next)}（探测 ${elapsedMs} ms）`, KB_EXTRACT_DEPS_OK_CODE);
      } else {
        logger?.warn?.(`[ecpan-cloud] ${describeExtractDeps(next)}`, KB_EXTRACT_DEPS_CODE);
      }
    } catch {
      // 一行日志不能影响安装，更不能让读数失败。
    }
  }

  async function measure() {
    const started = now();
    let next;
    try {
      next = await probeExtractDeps({
        pythonPath: pythonPathNow(),
        ...(run === null ? {} : { run }),
        env,
        extractDir,
        timeoutMs,
      });
    } catch (error) {
      // `probeExtractDeps` 自己收敛所有失败；能到这里只可能是本函数或注入的执行器有 bug。
      next = freezeReading({
        python: { ok: false },
        modules: [],
        missing: [],
        ok: false,
        installHint: '',
        reason: 'probe-failed',
        detail: tailOf(error?.message),
      });
    }
    reading = next;
    measuredAt = now();
    retryAt = next.ok === true ? null : measuredAt + retryMs;
    logReading(next, Math.max(0, measuredAt - started));
    return next;
  }

  function refresh() {
    if (inflight !== null) return inflight;
    const started = measure().finally(() => {
      inflight = null;
    });
    inflight = started;
    return started;
  }

  /** 让下一次读数可用，最多等 `waitMs`；**永不 reject**。 */
  async function ensure() {
    if (!isStale()) return;
    const started = refresh();
    if (waitMs === 0) return;
    let timer;
    try {
      await Promise.race([
        started,
        new Promise((resolvePromise) => {
          timer = setTimeout(resolvePromise, waitMs);
          // 一个正在关闭的宿主不该被一次依赖探测拖住事件循环。
          if (typeof timer?.unref === 'function') timer.unref();
        }),
      ]);
    } catch {
      // `refresh()` 已经把失败折成读数；这里只是"等待"的兜底。
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return Object.freeze({
    ensure,
    refresh,
    /** 同步读数：`null` = 还没测过（调用方必须把它渲染成"未知"，不是"齐全"）。 */
    status() {
      return reading;
    },
    snapshot() {
      return Object.freeze({
        measured: reading !== null,
        measuredAt,
        ok: reading === null ? null : reading.ok,
        missing: reading === null ? Object.freeze([]) : reading.missing,
        reason: reading === null ? null : reading.reason,
      });
    },
  });
}
