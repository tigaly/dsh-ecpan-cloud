/**
 * The external document extractor: docx / pptx / xlsx / pdf / images → text.
 *
 * ## Why a child process instead of a parser library
 * This package asserts `dependencies === undefined` (`scripts/check.mjs`), and every one of
 * these formats is a zip container or an xref'd binary structure. Reading a `.docx` as
 * UTF-8 produces binary noise, and noise in a full-text index is worse than nothing: it
 * answers searches with "this document matched" when no such text exists. So the formats
 * that need a real parser are delegated to the bundled Python (`python-docx`,
 * `python-pptx`, `openpyxl`, `pypdf`, `Pillow`), driven through
 * `scripts/extract-document.py`.
 *
 * ## Why bytes go through a temp file
 * The bridge hands a *path* to each format module (`extract(path) -> str`), which is the
 * contract those modules are written against. The artifact is already on disk in the
 * Host's lease, but this layer only receives bytes; it writes them to a private temp file
 * and removes it in `finally`. Nothing else about the file is trusted — the extension
 * decides which module runs, exactly like the bundled text path.
 *
 * ## Failure is named, never empty
 * A missing interpreter, a timeout, a crashed module, malformed bridge JSON — every one is
 * a distinct `reason` on the same `KB_EXTRACT_UNSUPPORTED_KIND`-style refusal shape the
 * ingest loop already understands (`{ ok: false, code, reason }`). Returning `''` would
 * index a document as "exists but has no text", which reads like a real empty file.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Codes this module can return; the ingest loop counts them per file. */
export const EXTERNAL_EXTRACT_CODES = Object.freeze([
  'KB_EXTRACT_EXTRACTOR_UNAVAILABLE',
  'KB_EXTRACT_EXTRACTOR_TIMEOUT',
  'KB_EXTRACT_EXTRACTOR_FAILED',
  'KB_EXTRACT_UNSUPPORTED_KIND',
]);

/** Default ceilings. The input one is generous: a scanned 30-page PDF is legitimately big. */
export const EXTERNAL_EXTRACT_LIMITS = Object.freeze({
  maxInputBytes: 64 * 1024 * 1024,
  maxTextBytes: 2 * 1024 * 1024,
  timeoutMs: 60_000,
  maxBufferBytes: 8 * 1024 * 1024,
});

/**
 * 本包**随附**的格式模块能处理的扩展名。
 *
 * 为什么不只靠运行时探测：探测要起一个 Python 子进程，而它在前台 shell 里成功、在 Host
 * 进程里却可能因为环境差异返回空表；一旦空表就当成"这台机器没有能力"，功能会在"装好了"
 * 和"仍然不支持"之间无声地翻转（实测踩过两次）。这里把包内容写成常量，探测**只用于
 * 日志**，不再作为准入开关。真的缺哪个模块，摄取时每份文件会得到具名失败，比整类静默
 * 跳过更容易发现。
 */
export const PACKAGED_EXTRACTOR_EXTENSIONS = Object.freeze([
  'docx', 'pptx', 'xlsx', 'xlsm', 'pdf',
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'tif', 'tiff', 'webp',
]);

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 魔数分派：后缀说"我是 OOXML"，内容说"我是 1997–2003 的 OLE2 二进制"。
 *
 * 实测背景：某空间 1334 个文件里 503 个提取失败，而本机 12 份真实 docx/xlsx/pptx/pdf
 * 全部成功——说明不是解析器坏了，而是**那批文件的后缀在撒谎**。最典型的是 `.doc`
 * 被另存为 `.docx`（或旧系统导出时改了扩展名）：`python-docx` 打开会抛
 * `PackageNotFoundError`，被归成"提取器失败"，看起来像代码 bug。
 *
 * 这里在**起子进程之前**看一眼文件头：
 * - OOXML（docx/pptx/xlsx/xlsm）必须是 ZIP：`50 4B 03 04`；
 * - 若是 OLE2 复合文档：`D0 CF 11 E0 A1 B1 1A E1`，那是旧版二进制格式，应当**如实说**
 *   "这个种类不支持"，而不是"提取失败"——前者是可解释的产品事实，后者是报警。
 */
const ZIP_MAGIC = Object.freeze([0x50, 0x4b, 0x03, 0x04]);
const OLE2_MAGIC = Object.freeze([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const OOXML_EXTENSIONS = Object.freeze(new Set(['docx', 'pptx', 'xlsx', 'xlsm']));

function startsWith(byteView, magic) {
  if (byteView.byteLength < magic.length) return false;
  for (let index = 0; index < magic.length; index += 1) {
    if (byteView[index] !== magic[index]) return false;
  }
  return true;
}

/** `null` 表示"后缀与内容不矛盾"，否则返回一个具名拒绝。 */
function sniffOoxmlContainer(extension, byteView) {
  if (!OOXML_EXTENSIONS.has(extension)) return null;
  if (startsWith(byteView, ZIP_MAGIC)) return null;
  if (startsWith(byteView, OLE2_MAGIC)) {
    return { code: 'KB_EXTRACT_UNSUPPORTED_KIND', reason: 'legacy-ole2-container' };
  }
  return { code: 'KB_EXTRACT_EXTRACTOR_FAILED', reason: 'not-an-ooxml-zip' };
}

/**
 * 子进程命令行前缀：**必须**带 `-X utf8`。
 *
 * Windows 上 Python 在非 UTF-8 控制台里默认用 ANSI 代码页（本机是 GBK）写 stdout，而桥
 * 把正文塞进一行 JSON 输出：真实文档里一个 `◀`（U+25C0）、一个 Wingdings 的 U+F0B7，就
 * 会让 `json.dumps(..., ensure_ascii=False)` 抛 `UnicodeEncodeError`，整份文档被记成
 * `EXTRACTOR_FAILED` —— 看起来像"解析器坏了"，其实是**输出编码**问题。这类符号在 Office
 * 文档里非常常见，所以这不是边角案例。
 *
 * 三层都设：解释器 `-X utf8`（这里）、子进程环境 `PYTHONIOENCODING`（兜住外部脚本不认
 * `-X` 的情形）、桥自身 `sys.stdout.reconfigure`（兜住解释器参数被吞的情形）。
 */
function PYTHON_ARGS(bridgePath, ...rest) {
  return ['-X', 'utf8', bridgePath, ...rest];
}

/** 子进程环境：显式 UTF-8，不依赖控制台代码页。 */
function PYTHON_ENV(extra = null) {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    ...(extra ?? {}),
  };
}

/**
 * The bridge script that ships inside this package.
 *
 * 为什么不能只写死一个相对层级：这个包是 **esbuild 打成的单文件** `lib/index.js`，源码里
 * 的每个模块在产物里都不再有独立文件，于是 `import.meta.url` 指向的是**产物**的位置
 * （`<包>/lib/index.js`）而不是源码位置（`<包>/lib/kb/extract-external.mjs`）。按"源码
 * 深度"退两级就正好差一层，得到 `node_modules/@tigaly/scripts/extract-document.py`——
 * 这个路径不存在，python 报 `can't open file`，而宿主的 240 字符截断让这条信息一直没露头
 * （实测 507 个文件因此被判"提取器失败"）。
 *
 * 所以按**候选顺序**找，取第一个真实存在的：产物布局（lib/）、源码布局（lib/kb/）、
 * 以及再上一层（多包场景）。找不到就返回第一个候选，由调用方按"桥不可用"处理。
 */
export function defaultBridgePath() {
  const candidates = [
    resolve(here, '..', 'scripts', 'extract-document.py'),        // bundled: <pkg>/lib/
    resolve(here, '..', '..', 'scripts', 'extract-document.py'),  // source:   <pkg>/lib/kb/
    resolve(here, '..', '..', '..', 'scripts', 'extract-document.py'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/**
 * Where the interpreter is looked up, in order.
 *
 * `DSH_PYTHON` first (an operator's explicit choice), then the documented runtime
 * location. A path is never guessed from PATH: a random `python` may be a Windows Store
 * stub that prints a banner instead of running, and that failure mode looks like "the
 * extractor is broken" rather than "no interpreter".
 */
export function resolvePythonPath({ env = process.env, override = null } = {}) {
  if (typeof override === 'string' && override.trim() !== '') return override.trim();
  const fromEnv = typeof env?.DSH_PYTHON === 'string' ? env.DSH_PYTHON.trim() : '';
  if (fromEnv !== '') return fromEnv;
  const home = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (home !== '') {
    return join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe');
  }
  return null;
}

function refusal(code, reason) {
  return Object.freeze({ ok: false, code, reason: String(reason ?? '').slice(0, 200) });
}

function parseBridgeOutput(stdout) {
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
 * Ask the bridge which extensions it can serve.
 *
 * Cached per process: the answer only changes when the package's `scripts/extract/` does,
 * and asking once is what keeps the crawl loop from spawning an interpreter per file just
 * to learn the same list.
 */
export function createExtensionProbe({ pythonPath, bridgePath = defaultBridgePath(), timeoutMs = 15_000, onFailure = null } = {}) {
  let pending = null;
  return function extensions() {
    if (pending !== null) return pending;
    pending = new Promise((resolvePromise) => {
      if (typeof pythonPath !== 'string' || pythonPath === '') {
        resolvePromise(Object.freeze([]));
        return;
      }
      execFile(pythonPath, PYTHON_ARGS(bridgePath, '--list'), {
        env: PYTHON_ENV(),
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      }, (error, stdout) => {
        if (error) {
          // 探测失败**要能被诊断到**：它曾经静默返回空表，于是"装好了能力"和"这台机器
          // 没有能力"在日志里长得一模一样。回调只收错误码与桥路径，不含任何语料。
          if (typeof onFailure === 'function') {
            try {
              onFailure(Object.freeze({
                code: typeof error?.code === 'string' ? error.code : 'unknown',
                killed: error?.killed === true,
                bridgePath,
              }));
            } catch { /* 诊断不能影响主流程 */ }
          }
          resolvePromise(Object.freeze([]));
          return;
        }
        const parsed = parseBridgeOutput(stdout);
        const list = Array.isArray(parsed?.extensions) ? parsed.extensions : [];
        const clean = Object.freeze(list.filter((entry) => typeof entry === 'string' && entry !== ''));
        // **空表不缓存**：它最常见的成因不是"这台机器没有格式模块"，而是桥文件还没就位
        // （例如刚装好旧版本、或其中一个模块正在写）。把空表固化下来，会让"装好了新版本"
        // 和"还是没有能力"看起来一模一样——实测就踩过：装进 profile 之后仍然一直
        // `extractionPlan: none`，直到进程重启。下一次调用重探即可。
        if (clean.length === 0) pending = null;
        resolvePromise(clean);
      });
    });
    return pending;
  };
}

/**
 * Build the async extractor the ingest loop can inject.
 *
 * The returned function has the same call shape as the bundled `extractText`
 * (`({ name, bytes })`), plus it is `async` — `ingest.mjs` awaits it, which is what lets one
 * call site serve both the pure-JS text path and this one.
 */
export function createExternalExtractor({
  pythonPath,
  bridgePath = defaultBridgePath(),
  extensions = null,
  limits = {},
  tempRoot = null,
} = {}) {
  const { maxInputBytes, maxTextBytes, timeoutMs, maxBufferBytes } = { ...EXTERNAL_EXTRACT_LIMITS, ...limits };
  const admitted = extensions === null ? null : new Set(extensions.map((entry) => String(entry).toLowerCase()));
  if (typeof pythonPath !== 'string' || pythonPath === '') return null;

  return async function extractWithBridge({ name, bytes } = {}) {
    const base = typeof name === 'string' ? name : '';
    const extension = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1).toLowerCase() : '';
    if (extension === '') return refusal('KB_EXTRACT_UNSUPPORTED_KIND', 'unsupported-name');
    if (admitted !== null && !admitted.has(extension)) {
      return refusal('KB_EXTRACT_UNSUPPORTED_KIND', 'unsupported-extension');
    }
    const view = bytes instanceof Uint8Array ? bytes : null;
    if (view === null) return refusal('KB_EXTRACT_UNSUPPORTED_KIND', 'unsupported-bytes');
    if (view.byteLength > maxInputBytes) return refusal('KB_EXTRACT_EXTRACTOR_FAILED', 'input-too-large');

    // 后缀与内容矛盾时，别浪费一次子进程、也别把它报成"提取器失败"。
    const contradiction = sniffOoxmlContainer(extension, view);
    if (contradiction !== null) return refusal(contradiction.code, contradiction.reason);

    // 为什么会失败在宿主里而不在本机脚本里：`os.tmpdir()` 依赖进程的 TEMP/TMP，被受限的
    // 宿主进程可能拿不到可写目录，而 `mkdtemp` 抛出的错误如果没有 code，就会被归成
    // reason:'unknown'——整批失败无法定性。调用方传 dataDir 下的 tmp（已证明可写）。
    const baseDir = tempRoot ?? tmpdir();
    await mkdir(baseDir, { recursive: true });
    const directory = await mkdtemp(join(baseDir, 'kb-extract-'));
    const artifact = join(directory, `artifact.${extension}`);
    try {
      await writeFile(artifact, view);
      const stdout = await new Promise((resolvePromise, rejectPromise) => {
        execFile(pythonPath, PYTHON_ARGS(bridgePath, artifact), {
          env: PYTHON_ENV(),
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: maxBufferBytes,
          encoding: 'utf8',
        }, (error, out, err) => {
          // 桥对"解析失败"是**非零退出 + 合法 JSON**（`ok:false`），所以有 error 时先看
          // stdout 能不能解析：能解析就是一次回答，不能解析才是真的失败（解释器不存在、
          // 超时被杀、进程崩溃）。早先这里判断 `out === undefined`，而 Node 在失败时给的是
          // 空字符串而不是 undefined，于是"解释器不存在"被误报成"桥的输出读不懂"——两个
          // 完全不同的运维动作（装解释器 vs 查桥）。
          if (error) {
            if (typeof err !== 'string' || err === '') error.stderr = '';
            if (parseBridgeOutput(out) !== null) {
              resolvePromise(out);
              return;
            }
            rejectPromise(error);
            return;
          }
          resolvePromise(out);
        });
      });
      const parsed = parseBridgeOutput(stdout);
      if (parsed === null) return refusal('KB_EXTRACT_EXTRACTOR_FAILED', 'bridge-output-unreadable');
      if (parsed.ok !== true) {
        const code = parsed.code === 'UNSUPPORTED_EXTENSION' ? 'KB_EXTRACT_UNSUPPORTED_KIND' : 'KB_EXTRACT_EXTRACTOR_FAILED';
        return refusal(code, typeof parsed.reason === 'string' ? parsed.reason : 'extractor-refused');
      }
      const text = typeof parsed.text === 'string' ? parsed.text : '';
      if (text.trim() === '') {
        // 空正文不是"成功但没有内容"：它多半是扫描件，必须让调用方看见，而不是安静地
        // 存一条搜不到的文档记录。
        return Object.freeze({
          ok: true,
          text: '',
          truncated: false,
          empty: true,
          ...(parsed.meta !== null && typeof parsed.meta === 'object' ? { meta: parsed.meta } : {}),
        });
      }
      const truncated = parsed.truncated === true || text.length > maxTextBytes;
      return Object.freeze({
        ok: true,
        text: truncated && text.length > maxTextBytes ? text.slice(0, maxTextBytes) : text,
        truncated,
        ...(parsed.meta !== null && typeof parsed.meta === 'object' ? { meta: parsed.meta } : {}),
      });
    } catch (error) {
      // Windows 上超时的形状是 `{ killed: true, signal: 'SIGTERM', code: null }`，
      // 只看 `code` 会把它归到"未知失败"。
      if (error?.killed === true || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT') {
        return refusal('KB_EXTRACT_EXTRACTOR_TIMEOUT', 'timeout');
      }
      const code = typeof error?.code === 'string' ? error.code : null;
      if (code === 'ENOENT') return refusal('KB_EXTRACT_EXTRACTOR_UNAVAILABLE', 'python-not-found');
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return refusal('KB_EXTRACT_EXTRACTOR_FAILED', 'output-too-large');
      // 没有 code 的异常（原生 Error、我们的 bug、宿主环境的怪状态）必须留下**消息**，
      // 否则一整批失败只能写成 reason:'unknown'，等于没有诊断。截断成一行，不含正文。
      const stderrText = typeof error?.stderr === 'string' && error.stderr.trim() !== ''
        ? error.stderr
        : (typeof error?.message === 'string' ? error.message : '');
      const detail = code
        ?? (stderrText.split('\n').filter((line) => line.trim() !== '').pop() ?? 'no-error-info')
          .slice(0, 200);
      return refusal('KB_EXTRACT_EXTRACTOR_FAILED', detail);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}
