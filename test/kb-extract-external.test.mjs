import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  createExtensionProbe,
  createExternalExtractor,
  defaultBridgePath,
  resolvePythonPath,
} from '../src/kb/extract-external.mjs';
import { removeDir, tempDir } from './helpers.mjs';

/** OOXML 必须是 ZIP：`50 4B 03 04`。魔数分派会把不是 ZIP 的 .docx 直接拒掉，
 *  所以测试样本必须带真文件头——这也正是真实语料里最容易出错的那一步。 */
function ZIP_PREFIX(text) {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(text)]);
}

const PYTHON = 'D:\\DSH_HOME\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe';

/** 用真解释器 + 假桥：进程边界、超时、JSON 协议都是真的，只有"解析"是假的。 */
async function stubBridge(t, body) {
  const dir = await tempDir('kb-bridge-');
  t.after(() => removeDir(dir));
  const path = join(dir, 'bridge.py');
  await writeFile(path, body, 'utf8');
  return path;
}

const OK_TEXT = 'import json,sys\nprint(json.dumps({"ok":True,"text":"MARKER-body","meta":{"pages":2},"extractor":"stub","truncated":False}))\n';
const OK_EMPTY = 'import json,sys\nprint(json.dumps({"ok":True,"text":"   ","meta":{"lacksTextLayer":True},"extractor":"stub","truncated":False}))\n';
const REFUSED = 'import json,sys\nprint(json.dumps({"ok":False,"code":"EXTRACTOR_FAILED","reason":"boom"}))\nsys.exit(1)\n';
const GARBAGE = 'import sys\nprint("not json at all")\n';
const SLOW = 'import time,sys\ntime.sleep(5)\nprint("{}")\n';

test('外部提取器：成功时只取桥的正文，并把 meta 带回来', async (t) => {
  const bridgePath = await stubBridge(t, OK_TEXT);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['docx'] });
  const result = await extract({ name: '制度.docx', bytes: ZIP_PREFIX('fake body') });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'MARKER-body');
  assert.equal(result.truncated, false);
  assert.deepEqual(result.meta, { pages: 2 });
});

test('外部提取器：正文全空白时必须显式标 empty，不能当作"成功但没内容"', async (t) => {
  const bridgePath = await stubBridge(t, OK_EMPTY);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['pdf'] });
  const result = await extract({ name: '扫描件.pdf', bytes: Buffer.from('%PDF') });
  assert.equal(result.ok, true);
  assert.equal(result.empty, true);
  assert.equal(result.text, '');
  assert.equal(result.meta.lacksTextLayer, true);
});

test('外部提取器：桥的具名拒绝要落到稳定 code，而不是抛出去', async (t) => {
  const bridgePath = await stubBridge(t, REFUSED);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['xlsx'] });
  const result = await extract({ name: 'a.xlsx', bytes: ZIP_PREFIX('body') });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KB_EXTRACT_EXTRACTOR_FAILED');
  assert.equal(result.reason, 'boom');
});

test('外部提取器：桥吐出非 JSON 时是具名失败，不是空正文', async (t) => {
  const bridgePath = await stubBridge(t, GARBAGE);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['docx'] });
  const result = await extract({ name: 'a.docx', bytes: ZIP_PREFIX('body') });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'bridge-output-unreadable');
});

test('外部提取器：超时会被杀掉并报 timeout（而不是挂住整次抓取）', async (t) => {
  const bridgePath = await stubBridge(t, SLOW);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['docx'], limits: { timeoutMs: 400 } });
  const started = Date.now();
  const result = await extract({ name: 'a.docx', bytes: ZIP_PREFIX('body') });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KB_EXTRACT_EXTRACTOR_TIMEOUT');
  assert.ok(Date.now() - started < 4000, 'the timeout must actually cut the child process short');
});

test('外部提取器：解释器不存在时报 unavailable，不把 ENOENT 漏给调用方', async () => {
  const extract = createExternalExtractor({
    pythonPath: join('Z:', 'no-such-python.exe'),
    bridgePath: defaultBridgePath(),
    extensions: ['docx'],
  });
  const result = await extract({ name: 'a.docx', bytes: ZIP_PREFIX('body') });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KB_EXTRACT_EXTRACTOR_UNAVAILABLE');
});

test('外部提取器：未被探测列表接纳的扩展名不浪费一次进程', async () => {
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath: 'unused', extensions: ['docx'] });
  const result = await extract({ name: 'a.zip', bytes: ZIP_PREFIX('body') });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KB_EXTRACT_UNSUPPORTED_KIND');
});

test('扩展名探测：桥不可用时返回空表（调用方据此保持原行为）', async () => {
  const probe = createExtensionProbe({ pythonPath: join('Z:', 'no-such-python.exe') });
  assert.deepEqual(await probe(), []);
  // 缓存：第二次不再起进程。
  assert.deepEqual(await probe(), []);
});

test('解释器解析顺序：显式覆盖 > DSH_PYTHON > DSH_HOME 下的运行时 > 无', () => {
  assert.equal(resolvePythonPath({ env: {}, override: 'C:\\x\\python.exe' }), 'C:\\x\\python.exe');
  assert.equal(resolvePythonPath({ env: { DSH_PYTHON: 'D:\\p\\python.exe' } }), 'D:\\p\\python.exe');
  const fromHome = resolvePythonPath({ env: { DSH_HOME: 'D:\\DSH_HOME' } });
  assert.match(fromHome, /dsh-primary-runtime/u);
  assert.match(fromHome, /python\.exe$/u);
  assert.equal(resolvePythonPath({ env: {} }), null, 'never guess PATH: a Store stub looks like a broken extractor');
});

test('外部提取器：含非 GBK 字符（◀ / U+F0B7）的正文必须能过桥，不能因控制台代码页失败', async (t) => {
  // 真实语料里的 Office 文档常带 Wingdings 符（U+F0B7）与 ◀ 这类字符。Windows 下 Python
  // 默认用 ANSI 代码页写 stdout，`json.dumps(ensure_ascii=False)` 一碰到它们就抛
  // UnicodeEncodeError，整份文档被记成 EXTRACTOR_FAILED —— 看起来像解析器坏了。
  // 这条用例用**真解释器**跑一个吐这些字符的桥，钉住三层编码兜底。
  const bridgePath = await stubBridge(t, [
    'import json,sys',
    'text = "\\u25c0 智能体开发 \\uf0b7 wingdings \\U0001f4c4"',
    'print(json.dumps({"ok":True,"text":text,"meta":{},"extractor":"stub","truncated":False}))',
    '',
  ].join('\n'));
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['pptx'] });
  const result = await extract({ name: '含符号.pptx', bytes: ZIP_PREFIX('body') });
  assert.equal(result.ok, true, 'a non-GBK character must not fail the bridge');
  assert.ok(result.text.includes('\u25c0'));
  assert.ok(result.text.includes('\uf0b7'));
});

test('魔数分派：后缀是 .docx 但内容是旧版 OLE2 时，如实报"不支持"而不是"提取失败"', async () => {
  // 真实语料里大量 `.doc` 被另存为 `.docx`（或旧系统导出时改了扩展名）。python-docx
  // 打开会抛 PackageNotFoundError，过去被归成 EXTRACTOR_FAILED——看起来像解析器坏了，
  // 实际是"这个种类本来就不支持"。这条钉住：不起子进程就能判断，且拒绝是具名的。
  const ole2 = Buffer.concat([
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    Buffer.from('legacy-word-document'),
  ]);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath: 'unused', extensions: ['docx'] });
  const result = await extract({ name: '旧版制度.docx', bytes: ole2 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KB_EXTRACT_UNSUPPORTED_KIND');
  assert.equal(result.reason, 'legacy-ole2-container');
});

test('魔数分派：真 ZIP 的 .docx 照常放行给桥（不能被误拦）', async (t) => {
  const bridgePath = await stubBridge(t, OK_TEXT);
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('fake-zip-body')]);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['docx'] });
  const result = await extract({ name: '正常.docx', bytes: zip });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'MARKER-body');
});

test('桥路径：不论产物布局（lib/）还是源码布局（lib/kb/），都必须解析到本包真实存在的桥', async () => {
  // 这个包被 esbuild 打成单文件 lib/index.js，于是 import.meta.url 指向**产物**而不是源码，
  // 按"源码深度"退两级会得到 node_modules/@tigaly/scripts/... —— 差一层，python 因此报
  // "can't open file"，实测 507 个文件被误判成"提取器失败"。这条钉住：
  // 1) 解析结果真的存在；2) 它所在目录的上一级就是本包根（有我们的 package.json）。
  const bridge = defaultBridgePath();
  assert.ok(existsSync(bridge), `bridge must exist: ${bridge}`);
  assert.match(bridge.replaceAll('\\', '/'), /\/scripts\/extract-document\.py$/u);
  const root = resolve(dirname(bridge), '..');
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@tigaly/dsh-ecpan-cloud',
    `the bridge must live under this package root, resolved root was ${root}`);
});
