import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createExtensionProbe,
  createExternalExtractor,
  defaultBridgePath,
  resolvePythonPath,
} from '../src/kb/extract-external.mjs';
import { removeDir, tempDir } from './helpers.mjs';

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
  const result = await extract({ name: '制度.docx', bytes: Buffer.from('PK-fake') });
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
  const result = await extract({ name: 'a.xlsx', bytes: Buffer.from('PK') });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KB_EXTRACT_EXTRACTOR_FAILED');
  assert.equal(result.reason, 'boom');
});

test('外部提取器：桥吐出非 JSON 时是具名失败，不是空正文', async (t) => {
  const bridgePath = await stubBridge(t, GARBAGE);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['docx'] });
  const result = await extract({ name: 'a.docx', bytes: Buffer.from('PK') });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'bridge-output-unreadable');
});

test('外部提取器：超时会被杀掉并报 timeout（而不是挂住整次抓取）', async (t) => {
  const bridgePath = await stubBridge(t, SLOW);
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath, extensions: ['docx'], limits: { timeoutMs: 400 } });
  const started = Date.now();
  const result = await extract({ name: 'a.docx', bytes: Buffer.from('PK') });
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
  const result = await extract({ name: 'a.docx', bytes: Buffer.from('PK') });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KB_EXTRACT_EXTRACTOR_UNAVAILABLE');
});

test('外部提取器：未被探测列表接纳的扩展名不浪费一次进程', async () => {
  const extract = createExternalExtractor({ pythonPath: PYTHON, bridgePath: 'unused', extensions: ['docx'] });
  const result = await extract({ name: 'a.zip', bytes: Buffer.from('PK') });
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
  const result = await extract({ name: '含符号.pptx', bytes: Buffer.from('PK') });
  assert.equal(result.ok, true, 'a non-GBK character must not fail the bridge');
  assert.ok(result.text.includes('\u25c0'));
  assert.ok(result.text.includes('\uf0b7'));
});
