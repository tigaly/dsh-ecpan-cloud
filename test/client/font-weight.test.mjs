import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

/**
 * 字重上限：用户两次说过"字体不用加粗，和 dsh 整体其他的一致"。
 *
 * 宿主的口径是实测出来的（本机 0.3.0-rc.4 app.asar 里 300 个 CSS module，368 条字重声明）：
 * `300:6 / 400:86 / 500:206 / 510:6 / 600:45 / 650:5 / 700:14`——**500 是主流**，600 只出现在
 * 对话框标题、向导标题、卡片名这类强调位，650 全宿主只有 5 条。所以这里钉两层：
 *   - 整个客户端（CSS 与 React 内联样式两种写法）**不得 >500**；
 *   - 用户投诉的弹层（`PICKER_STYLES`）**不得 >400**——它连 500 都不该有。
 *
 * 为什么不能只靠 `scripts/check.mjs`：门禁扫的是**打包产物文本**，而 React 内联样式在产物里
 * 是 `fontWeight: 650` 这种驼峰写法（曾经真的漏掉过 `CARD_TITLE_STYLE`），且注释里的
 * `font-weight: 650` 也会被产物文本扫到。这里在**源码层**按文件扫，并先剥掉注释。
 */

const CLIENT_DIR = new URL('../../src/client/', import.meta.url);
const MAX_CLIENT = 500;
const MAX_PICKER = 400;
const MAX_CARD_TITLE = 500;

/** 剥掉注释再扫：注释里写"这里曾经是 font-weight: 650"不该让测试红。 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1');
}

/** CSS 的 `font-weight: 650` 与内联的 `fontWeight: 650`；`bold`/`bolder` 等价 700。 */
function weightDeclarations(text) {
  return [...text.matchAll(/font-?weight\s*:\s*['"`]?(\d{3}|bold|bolder)/giu)].map((match) => {
    const raw = match[1].toLowerCase();
    return { raw, value: /^\d+$/u.test(raw) ? Number(raw) : 700 };
  });
}

const FILES = readdirSync(CLIENT_DIR)
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => ({ name, text: stripComments(readFileSync(new URL(name, CLIENT_DIR), 'utf8')) }));

function find(name) {
  const found = FILES.find((file) => file.name === name);
  assert.ok(found, `src/client/${name} 必须存在`);
  return found.text;
}

test('客户端（CSS 与内联样式）不得出现 >500 的字重：宿主自己的面板就是 500 封顶', () => {
  const offenders = [];
  for (const { name, text } of FILES) {
    for (const declaration of weightDeclarations(text)) {
      if (declaration.value > MAX_CLIENT) offenders.push(`${name}: ${declaration.raw}`);
    }
  }
  assert.deepEqual(offenders, [], `这些地方比宿主更重：${offenders.join('、')}`);
  assert.ok(FILES.length >= 5, 'src/client 下的文件数异常，扫描可能没读到东西');
});

test('`bold`/`bolder` 关键字不得出现：等价 700，只拦数字等于留后门', () => {
  const offenders = [];
  for (const { name, text } of FILES) {
    for (const declaration of weightDeclarations(text)) {
      if (declaration.raw === 'bold' || declaration.raw === 'bolder') offenders.push(`${name}: ${declaration.raw}`);
    }
  }
  assert.deepEqual(offenders, [], `关键字字重会让门禁的数字正则失效：${offenders.join('、')}`);
});

test('弹层样式表必须一律 ≤400：用户投诉的就是这一处，不能跟着面板放宽到 500', () => {
  const styles = find('index.mjs').match(/const PICKER_STYLES = `([\s\S]*?)`;/u)?.[1];
  assert.ok(styles, 'PICKER_STYLES 必须还在');
  const weights = weightDeclarations(styles);
  assert.deepEqual(weights.map((declaration) => declaration.raw), [], `弹层里不该有任何 font-weight：${weights.map((w) => w.raw).join('、')}`);
  assert.ok(MAX_PICKER < MAX_CLIENT, '这条测试的前提是弹层比面板更严');
});

test('结果卡片标题的内联字重必须显式声明且 ≤500（它是唯一不在 CSS 里的字重）', () => {
  const index = find('index.mjs');
  const match = index.match(/CARD_TITLE_STYLE\s*=\s*Object\.freeze\(\{\s*fontWeight:\s*(\d+)\s*\}\)/u);
  assert.ok(match, 'CARD_TITLE_STYLE 必须还在，且以字面量声明 fontWeight（否则这条测试无法钉住它）');
  const weight = Number(match[1]);
  assert.ok(weight <= MAX_CARD_TITLE, `结果卡片标题不得 >${MAX_CARD_TITLE}：实际 ${weight}`);
  // 它必须真的被用在卡片标题上，否则上面钉的是一个没人用的常量。
  assert.match(index, /style:\s*CARD_TITLE_STYLE/u, 'CARD_TITLE_STYLE 必须被用到卡片标题的 style 上');
});
