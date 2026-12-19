import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { KB_TOOLVIEW_SLOT, KB_TOGGLE_SLOT, registerKbSurfaces } from '../../src/client/index.mjs';
import { KB_CARD_TOOL_NAMES, createKbCardViews } from '../../src/client/kb-card.mjs';
import {
  KB_READ_LATEST_UNAVAILABLE,
  KbToolImplError,
  MODEL_VISIBLE_FIELDS,
  createKbRead,
  createKbSearch,
} from '../../src/kb/tools-impl.mjs';
import { KB_OUTPUT_HOOKS, KB_TOOL_NAMES, createKbToolDefinitions } from '../../src/kb/tools.mjs';

/**
 * The wiring tests for the two knowledge-base surfaces.
 *
 * The slot shapes asserted here were read from the running Client
 * (`cordis_inspect` → `Slots.listSubTree`), not guessed:
 *
 * - `conversation.input.left` — kind `list`, registration `{ id, order?, label? }`.
 * - `tool.call.toolview` — kind `keyed`, registration `{ key }`, and the key is the
 *   **wire** tool name (`KB_TOOL_NAMES`).
 *
 * The card's data comes from the kernel's presentation hook
 * (`ToolOutputDefinition.presentationMeta(args, value)` on `KB_OUTPUT`), whose
 * result the Host persists on the result node as `block.meta`. The tool **value**
 * therefore carries no card fields at all — which is what the "model text" case
 * below pins: the model keeps the hits it must read, and never receives the
 * open-route `href` or a second copy of the presentation object.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The smallest faithful `ctx.slots`.
 *
 * `inject(name, factory)` runs the factory and returns its result — which is the
 * disposer `register()` produced — matching the shipped registration shape
 * (`slots.inject('main', () => slots.register({…}, Component))`). `register()`
 * stores one cell keyed by `id` (list) or `key` (keyed) and its disposer removes
 * exactly that cell, so a leaked cell is visible as a non-empty table.
 */
function fakeSlots() {
  const table = new Map();

  function cellKeyOf(spec) {
    const key = spec?.name === KB_TOOLVIEW_SLOT ? spec.key : spec?.id;
    if (typeof key !== 'string' || key === '') {
      throw new TypeError(`fake slot ${String(spec?.name)} needs one non-empty cell key`);
    }
    return key;
  }

  const slots = {
    inject(name, factory) {
      if (typeof factory !== 'function') throw new TypeError('slots.inject needs a factory');
      if (typeof name !== 'string' || name === '') throw new TypeError('slots.inject needs a slot name');
      return factory();
    },
    register(spec, Component) {
      const name = spec?.name;
      if (typeof name !== 'string' || name === '') throw new TypeError('slots.register needs a slot name');
      const key = cellKeyOf(spec);
      let cells = table.get(name);
      if (cells === undefined) {
        cells = new Map();
        table.set(name, cells);
      }
      cells.set(key, { spec, Component });
      return () => {
        const live = table.get(name);
        if (live === undefined) return;
        live.delete(key);
        if (live.size === 0) table.delete(name);
      };
    },
  };

  return {
    slots,
    cellsOf(name) {
      return [...(table.get(name)?.values() ?? [])];
    },
    sizeOf(name) {
      return table.get(name)?.size ?? 0;
    },
  };
}

/** Every string a rendered tree contains, in order. */
function treeText(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(treeText).join('');
  if (node !== null && typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(treeText).join('');
  }
  return '';
}

/** The first node of a rendered tree whose prop `key` equals `value`, depth first. */
function findNode(node, key, value) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, key, value);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (node === null || typeof node !== 'object') return undefined;
  if (node.props?.[key] === value) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, key, value);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The real `output` each definition is registered with (one shared `KB_OUTPUT`). */
function kbOutputs() {
  const definitions = createKbToolDefinitions({
    search: async () => ({}),
    read: async () => ({}),
    // `kb_index` is one of the three names, so its body is required too. This file
    // only ever registers the two card surfaces, and the stub is enough to build the
    // definitions: what is asserted here is each definition's `output`, not its body.
    index: async () => ({ roots: [], totals: {}, continues: false }),
    isEnabledForSession: () => true,
  });
  const from = (name) => definitions.find((definition) => definition.name === name).output;
  return { searchOutput: from('kb_search'), readOutput: from('kb_read') };
}

const AUTHORIZED = '750780';

/** A metadata hit in the shape `knowledge.search` hands over. */
function metadataHit({ documentId, citationId, fileName, evidenceState = 'fresh' } = {}) {
  return {
    documentId,
    citationId: citationId ?? `citation-${documentId}`,
    rootId: `group-disk-${AUTHORIZED}`,
    kind: 'group-disk',
    groupId: AUTHORIZED,
    appFileId: `file-${documentId}`,
    fileName,
    parentPath: '数智能力开发组管理总控表/2027',
    version: 3,
    evidenceState,
    bodyIndexed: true,
    score: 1.5,
  };
}

/**
 * The real `kb_search` body over fake collaborators (the body owns everything else:
 * scoping, merging, coverage, truncation).
 */
function realSearch() {
  return createKbSearch({
    searchKnowledge: async () => ({
      hits: [
        metadataHit({ documentId: 'doc-1', fileName: '2027 规划' }),
        metadataHit({ documentId: 'doc-2', fileName: '旧版制度', evidenceState: 'stale' }),
      ],
      coverage: {
        complete: false,
        scannedCount: 16,
        failures: [{ resource: { kind: 'scan-root', id: AUTHORIZED }, code: 'UPSTREAM_REJECTED' }],
      },
      roots: [`group-disk-${AUTHORIZED}`],
    }),
    readIndex: async () => [],
    authorizedGroupIds: () => [AUTHORIZED],
  });
}

/** The real `kb_read` body over a fake citation/verdict/reader. */
function realRead() {
  return createKbRead({
    decode: async () => ({
      ok: true,
      payload: { documentId: 'doc-1', revision: { version: 3, parserVersion: 2 } },
    }),
    verdict: async () => ({ ok: true }),
    readKnowledge: async () => ({
      text: '第一季度经营分析：'.repeat(20),
      title: '季度经营分析.docx',
      path: '知识库/经营/季度经营分析.docx',
      revision: { version: 3, parserVersion: 2 },
    }),
  });
}

/* -------------------------------------------------------------------------- */
/* 1. the registration itself                                                  */
/* -------------------------------------------------------------------------- */

test('注册存在：conversation.input.left 有 kb-toggle，tool.call.toolview 有 kb_search 与 kb_read', () => {
  const { slots, cellsOf } = fakeSlots();
  const dispose = registerKbSurfaces({ slots }, { remote: { commands: { execute() {} } } });
  assert.equal(typeof dispose, 'function');

  const pillCells = cellsOf(KB_TOGGLE_SLOT);
  assert.equal(pillCells.length, 1, 'conversation.input.left 必须恰好有一个知识库控件');
  assert.equal(pillCells[0].spec.id, 'kb-toggle');
  assert.equal(pillCells[0].spec.order, 40);
  assert.equal(pillCells[0].spec.label, '知识库');
  assert.equal(typeof pillCells[0].Component, 'function');

  const viewCells = cellsOf(KB_TOOLVIEW_SLOT);
  assert.deepEqual(
    viewCells.map((cell) => cell.spec.key).sort(),
    ['kb_read', 'kb_search'],
    'tool.call.toolview 必须按 wire 工具名注册两个 key',
  );
  // The card surfaces are the two **hit-bearing** tools, and that pair must stay
  // inside the wire names: a key drift would make the card silently unrenderable (a
  // keyed slot renders nothing for an unknown key, and nothing for a name no
  // definition publishes either).
  //
  // `kb_index` deliberately has no card: its answer is a crawl receipt
  // (`roots`/`totals`/`continues`), not a hit list, so the generic tool view is the
  // honest rendering — a "no matches" card for a successful crawl would be a lie.
  const cardNames = viewCells.map((cell) => cell.spec.key).sort();
  assert.deepEqual(cardNames, [...KB_CARD_TOOL_NAMES].sort(),
    'the registered keys and the card module must name the same tools');
  for (const name of cardNames) {
    assert.ok(KB_TOOL_NAMES.includes(name), `${name} must be a published wire tool name`);
  }
  assert.equal(KB_TOOL_NAMES.includes('kb_index'), true, 'the index trigger is a wire tool');
  assert.equal(cardNames.includes('kb_index'), false, 'and it is not a card');
  for (const cell of viewCells) assert.equal(typeof cell.Component, 'function');

  // The control is not just a name: it renders a reading, and an unready reading
  // stays "unknown + disabled" rather than turning into a confident "off". The
  // button is a dropdown trigger now, so its own text is what is read — the whole
  // tree also carries the control's stylesheet.
  const Control = pillCells[0].Component;
  let renderer;
  TestRenderer.act(() => {
    renderer = TestRenderer.create(React.createElement(Control, {
      sessionId: 'session-1',
      kbStatus: { enabled: true, durability: 'confirmed' },
    }));
  });
  const on = renderer.toJSON();
  const onTrigger = findNode(on, 'data-kb-trigger', 'true');
  assert.ok(onTrigger, '必须渲染出下拉触发按钮');
  assert.equal(treeText(onTrigger), '知识库', '读到“开”且未限定时按钮文案是「知识库」');
  assert.equal(on.props['data-kb-status'], 'on');
  assert.equal(onTrigger.props.disabled, false, '读到状态的控件必须可点，不能是禁用态');
  TestRenderer.act(() => {
    renderer.update(React.createElement(Control, {
      sessionId: 'session-1',
      kbStatus: { enabled: false, durability: 'unconfirmed', unready: true },
    }));
  });
  const unready = renderer.toJSON();
  const unreadyTrigger = findNode(unready, 'data-kb-trigger', 'true');
  assert.ok(unreadyTrigger, '未就绪时仍然渲染出触发按钮');
  assert.equal(treeText(unreadyTrigger), '知识库', '未就绪读数不得渲染成“关”');
  assert.notEqual(unready.props['data-kb-status'], 'off', '未就绪读数不得被显示成关');
  assert.equal(unready.props['data-kb-status'], 'unknown');
  assert.equal(unreadyTrigger.props.disabled, true, '未就绪时整个控件必须禁用');
  TestRenderer.act(() => renderer.unmount());

  dispose();
});

/* -------------------------------------------------------------------------- */
/* 2. reversibility                                                            */
/* -------------------------------------------------------------------------- */

test('注销可逆：调 disposer 后两个插槽都清空，重复调用不抛错', () => {
  const { slots, cellsOf, sizeOf } = fakeSlots();
  const dispose = registerKbSurfaces({ slots }, { remote: { commands: { execute() {} } } });

  assert.equal(sizeOf(KB_TOGGLE_SLOT), 1);
  assert.equal(sizeOf(KB_TOOLVIEW_SLOT), 2);

  dispose();
  assert.equal(sizeOf(KB_TOGGLE_SLOT), 0, 'conversation.input.left 不得留下僵尸 cell');
  assert.equal(sizeOf(KB_TOOLVIEW_SLOT), 0, 'tool.call.toolview 不得留下僵尸 cell');
  assert.deepEqual(cellsOf(KB_TOGGLE_SLOT), []);
  assert.deepEqual(cellsOf(KB_TOOLVIEW_SLOT), []);

  // A Cordis effect can dispose twice (reload, then teardown); the second call must
  // be a no-op, not a throw from a cell that is already gone.
  assert.doesNotThrow(() => dispose());

  // And a fresh registration after disposal lands again, so the plugin can reload.
  const again = registerKbSurfaces({ slots }, {});
  assert.equal(sizeOf(KB_TOGGLE_SLOT), 1);
  assert.equal(sizeOf(KB_TOOLVIEW_SLOT), 2);
  again();
});

/* -------------------------------------------------------------------------- */
/* 3. real output -> card                                                      */
/* -------------------------------------------------------------------------- */

test('真实产出喂卡片：kb_search 行数 == hits.length；kb_read 走单文档分支，不出现“没有命中”', async () => {
  const { searchOutput, readOutput } = kbOutputs();
  const views = createKbCardViews().views;
  const searchView = views.find((view) => view.key === 'kb_search');
  const readView = views.find((view) => view.key === 'kb_read');

  /* ---- kb_search: the real body, then the real output hook ---- */
  const searchArgs = { query: '规划' };
  const searchResult = await realSearch()(searchArgs);
  const searchMeta = searchOutput.presentationMeta(searchArgs, searchResult);
  assert.ok(searchMeta !== undefined && searchMeta !== null, 'kb_search 的输出钩子必须产出 presentationMeta');
  assert.equal(searchMeta.hits.length, searchResult.hits.length, 'meta 的命中数必须等于真实命中数');

  const card = searchView.render(searchMeta);
  assert.equal(card.rows.length, searchResult.hits.length,
    '渲染行数必须等于真实命中数（两边各写一份 fixture 是证明不了这件事的）');
  assert.equal(card.rows.length, 2);
  assert.deepEqual(card.rows.map((row) => row.label), searchResult.hits.map((hit) => hit.title));
  // `href` is the Host-built open route; it exists because the token exists.
  assert.equal(card.rows[0].href, '/plugins/ecpan-kb/open/citation-doc-1');
  assert.equal(card.rows[1].stale, true, 'stale 命中必须在 UI 层可辨认');
  // The scan was incomplete and one root failed: both facts reach the card.
  assert.match(card.text, /覆盖不完整（已扫描 16）/u);
  assert.match(card.text, /1 组根读取失败/u);

  /* ---- kb_read: a flat document body, not a hit list ---- */
  const readArgs = { citationId: 'citation-doc-1', maxChars: 100 };
  const readResult = await realRead()(readArgs);
  const readMeta = readOutput.presentationMeta(readArgs, readResult);
  assert.ok(readMeta !== undefined && readMeta !== null, 'kb_read 的输出钩子必须产出 presentationMeta');
  assert.equal('hits' in readMeta, false, 'kb_read 不得把正文硬塞进 hits 去凑搜索卡片的形状');
  assert.equal(readMeta.document.citationId, 'citation-doc-1');
  assert.equal(readMeta.truncated, true, '真实返回被截断时 meta 必须跟着截断');

  const readCard = readView.render(readMeta);
  assert.equal(readCard.document, true, 'kb_read 必须走单文档分支');
  assert.equal(readCard.rows.length, 1);
  assert.equal(readCard.coverage, null, '读取没有扫描，不得编造“覆盖不完整（已扫描 0）”');
  assert.equal(readCard.coverageText, '');
  assert.doesNotMatch(readCard.text, /没有命中/u, '一次成功的读取不得渲染成“没有命中”');
  assert.match(readCard.text, /季度经营分析\.docx/u);
  assert.match(readCard.text, /版本：3/u);
  assert.match(readCard.text, /正文已截断/u);

  // A Host that forwards the raw body instead of the meta must not fall back to
  // the hit renderer either — that fallback is exactly the reported bug.
  const rawCard = readView.render(readResult);
  assert.equal(rawCard.rows.length, 1);
  assert.doesNotMatch(rawCard.text, /没有命中/u);
});

/* -------------------------------------------------------------------------- */
/* 4. the model does not see the card's data                                   */
/* -------------------------------------------------------------------------- */

/**
 * The seam is `render()` vs `presentationMeta()` over the **same** value: the hook
 * keeps the token (the card needs it to build the open route), the model text must
 * not. So this case asserts both sides at once — the token is still in the value and
 * still in the meta, and absent from the text — which is what distinguishes
 * "stripped on the text side" from "the meta was simply deleted".
 */
test('模型可见文本不含任何 citationId 原文，而 presentationMeta 仍拿到完整 meta、行数 = 命中数', async () => {
  const { searchOutput, readOutput } = kbOutputs();
  assert.ok(KB_OUTPUT_HOOKS.includes('presentationMeta'),
    'KB_OUTPUT 必须真的声明 presentationMeta 钩子（钩子名单是从同一对象算出来的）');

  const searchArgs = { query: '规划' };
  const searchResult = await realSearch()(searchArgs);

  const tokens = searchResult.hits.map((hit) => hit.citationId).filter((token) => typeof token === 'string');
  assert.ok(tokens.length > 0, 'fixture 必须带 citationId，否则这条断言是空转');
  assert.equal('presentationMeta' in searchResult, false, '返回值不得携带 presentationMeta（双份等于模型照样看得见）');
  for (const token of tokens) {
    assert.ok(JSON.stringify(searchResult).includes(token),
      'value 必须保留 citationId：钩子要靠它拼 href，删了 UI 就没链接了');
  }

  const modelText = searchOutput.render(searchArgs, searchResult).map((part) => part.text).join('\n');
  for (const token of tokens) {
    assert.equal(modelText.includes(token), false, `模型可见文本不得出现 citationId 原文：${token}`);
  }
  assert.doesNotMatch(modelText, /presentationMeta/u, '模型可见文本里不得出现 presentationMeta');
  assert.doesNotMatch(modelText, /\/plugins\/ecpan-kb\/open\//u, '打开路由是 UI 专用的地址，不得进入模型文本');
  // A second UI-only field is stripped by the same rule, so this is not a one-off.
  assert.doesNotMatch(modelText, /"score"/u, 'score 是 UI 的数值展示，不随模型文本下发');

  // The same value, handed to the hook: complete meta, and the card still draws
  // exactly one row per hit — the data was stripped from the text, not deleted.
  const meta = searchOutput.presentationMeta(searchArgs, searchResult);
  assert.equal(meta.hits.length, searchResult.hits.length);
  assert.equal(meta.hits[0].citationId, tokens[0]);
  assert.equal(meta.hits[0].href, '/plugins/ecpan-kb/open/citation-doc-1');
  const card = createKbCardViews().views.find((view) => view.key === 'kb_search').render(meta);
  assert.equal(card.rows.length, searchResult.hits.length);

  // kb_read: the body stays in the model text, the token does not.
  const readArgs = { citationId: 'citation-doc-1', maxChars: 100 };
  const readResult = await realRead()(readArgs);
  assert.ok(JSON.stringify(readResult).includes('citation-doc-1'), 'value 仍带着 token');
  const readText = readOutput.render(readArgs, readResult).map((part) => part.text).join('\n');
  assert.equal(readText.includes('citation-doc-1'), false, 'kb_read 的模型文本也不得出现 citationId');
  assert.match(readText, /第一季度经营分析/u, '正文必须仍在模型文本里，剥离的只是 UI 字段');
});

test('kb_search 的模型可见输出包含 documentId（模型走 documentId 这条路取正文）', async () => {
  const { searchOutput } = kbOutputs();
  const searchArgs = { query: '规划' };
  const searchResult = await realSearch()(searchArgs);
  const modelText = searchOutput.render(searchArgs, searchResult).map((part) => part.text).join('\n');

  // The parameter name the model must use (`KB_READ_PARAMETERS.documentId`), and a
  // value for **every** hit — one shared id would only make the first readable.
  assert.match(modelText, /"documentId":/u, '模型文本必须带 documentId 字段名（kb_read 的入参名）');
  for (const hit of searchResult.hits) {
    assert.ok(modelText.includes(hit.documentId), `每条命中都要带自己的 documentId：${hit.documentId}`);
  }
  assert.equal(
    searchResult.hits.filter((hit) => modelText.includes(hit.documentId)).length,
    searchResult.hits.length,
    'documentId 必须逐条出现，不能只留一个',
  );
});

/* -------------------------------------------------------------------------- */
/* 4b. the boundary's direction: allowlist, not denylist                       */
/* -------------------------------------------------------------------------- */

/**
 * The *direction* of the boundary is the thing worth pinning.
 *
 * A denylist is right about today's fields and wrong about tomorrow's: every new
 * result field would default to **visible** until somebody remembered to add it to
 * the list. This case invents a field nobody has named (`futureField`) and asserts
 * it cannot reach the model text, while the card side — `presentationMeta` — still
 * receives the complete value it always received (the token and the score are also
 * outside the allowlist and still reach it).
 */
test('白名单外的新字段不进模型文本，而 presentationMeta 仍拿到完整 value', async () => {
  // The list must be reviewable and must not already contain the future field,
  // otherwise this case proves nothing.
  assert.ok(Array.isArray(MODEL_VISIBLE_FIELDS), '白名单必须是可审阅的字段清单');
  assert.equal(MODEL_VISIBLE_FIELDS.includes('futureField'), false,
    '未来的字段不可能已经在白名单里');
  for (const field of ['documentId', 'title', 'path', 'evidenceState', 'excerpt', 'coverage', 'truncated', 'document']) {
    assert.ok(MODEL_VISIBLE_FIELDS.includes(field), `契约字段必须留在白名单里：${field}`);
  }

  const { searchOutput, readOutput } = kbOutputs();

  /* ---- kb_search: an unnamed field at the envelope, in a hit and in coverage ---- */
  const searchArgs = { query: '规划' };
  const searchValue = JSON.parse(JSON.stringify(await realSearch()(searchArgs)));
  searchValue.futureField = 'leak';
  searchValue.hits[0].futureField = 'leak';
  searchValue.coverage.futureField = 'leak';
  searchValue.hits[0].resource = { ...searchValue.hits[0].resource, futureField: 'leak' };
  assert.ok(JSON.stringify(searchValue).includes('leak'), 'fixture 必须真的带上了白名单外字段');

  const modelText = searchOutput.render(searchArgs, searchValue).map((part) => part.text).join('\n');
  assert.equal(modelText.includes('leak'), false,
    '白名单外的字段默认不进模型文本（黑名单实现在这里会失败，这正是要改方向的原因）');
  assert.equal(modelText.includes('futureField'), false, '连字段名都不出现，不只是值');
  // The legitimate evidence is still there — this is a strip, not a blanking.
  assert.match(modelText, /"documentId": "doc-1"/u);
  assert.match(modelText, /"title": "2027 规划"/u);
  assert.match(modelText, /"evidenceState": "fresh"/u);

  /* ---- the same value, handed to the hook: complete, unstripped ---- */
  // A proxy proves the hook reads *the object carrying the unknown field*, not a
  // copy somebody pre-stripped for it.
  const readKeys = [];
  const observed = new Proxy(searchValue, {
    get(target, key, receiver) {
      readKeys.push(String(key));
      return Reflect.get(target, key, receiver);
    },
  });
  const meta = searchOutput.presentationMeta(searchArgs, observed);
  assert.ok(readKeys.includes('hits'), '钩子必须从完整 value 上读结果');
  assert.equal(JSON.stringify(observed).includes('leak'), true, '钩子拿到的 value 仍带着它');
  assert.deepEqual(
    meta.hits.map((hit) => hit.citationId),
    searchValue.hits.map((hit) => hit.citationId),
    'presentationMeta 仍拿到 citationId（同样在白名单之外，UI 专用）',
  );
  assert.deepEqual(meta.hits.map((hit) => hit.score), searchValue.hits.map((hit) => hit.score),
    'presentationMeta 仍拿到 score');
  assert.equal(meta.hits[0].href, '/plugins/ecpan-kb/open/citation-doc-1');
  assert.equal('futureField' in meta, false, '卡片只画它认识的字段，不转发未知字段');

  /* ---- kb_read: the body stays visible, the unnamed field does not ---- */
  const readArgs = { citationId: 'citation-doc-1', maxChars: 100 };
  const readValue = JSON.parse(JSON.stringify(await realRead()(readArgs)));
  readValue.futureField = 'leak';
  const readText = readOutput.render(readArgs, readValue).map((part) => part.text).join('\n');
  assert.match(readText, /第一季度经营分析/u, '正文必须仍在模型文本里');
  assert.equal(readText.includes('leak'), false, 'kb_read 的模型文本同样不得出现白名单外字段');
});

/* -------------------------------------------------------------------------- */
/* 5. the hook's meta reaches the UI                                           */
/* -------------------------------------------------------------------------- */

test('meta 仍能到达 UI：output.presentationMeta 的结果经 registered 组件渲染出全部命中', async () => {
  const { searchOutput } = kbOutputs();
  const searchArgs = { query: '规划' };
  const searchResult = await realSearch()(searchArgs);
  const meta = searchOutput.presentationMeta(searchArgs, searchResult);

  const searchView = createKbCardViews().views.find((view) => view.key === 'kb_search');
  const card = searchView.render(meta);
  assert.equal(card.rows.length, searchResult.hits.length);
  assert.match(card.text, /覆盖不完整（已扫描 16）/u);

  const { slots, cellsOf } = fakeSlots();
  registerKbSurfaces({ slots }, {});
  const registered = cellsOf(KB_TOOLVIEW_SLOT).find((cell) => cell.spec.key === 'kb_search');

  // The kernel's own node: the hook's result lands on `meta` (the ToolResultNode field
  // name), `content` is the model-visible text, which carries none of these fields.
  let renderer;
  TestRenderer.act(() => {
    renderer = TestRenderer.create(React.createElement(registered.Component, {
      phase: 'result',
      toolName: 'kb_search',
      block: {
        kind: 'tool-result',
        content: searchOutput.render(searchArgs, searchResult),
        meta,
      },
    }));
  });
  const rendered = treeText(renderer.toJSON());
  assert.match(rendered, /命中 2 条/u, '主路径必须是 block.meta：注册出来的组件要真的画出两个命中');
  assert.match(rendered, /2027 规划/u);
  assert.match(rendered, /覆盖不完整/u);
  assert.match(rendered, /1 组根读取失败/u);
  assert.match(JSON.stringify(renderer.toJSON()), /\/plugins\/ecpan-kb\/open\//u,
    'meta 里有 citationId，卡片才画得出打开链接');

  // A call still in flight is not a call with no data.
  TestRenderer.act(() => {
    renderer.update(React.createElement(registered.Component, { phase: 'start', toolName: 'kb_search' }));
  });
  const running = treeText(renderer.toJSON());
  assert.match(running, /正在执行/u);
  assert.doesNotMatch(running, /无法呈现/u);
  TestRenderer.act(() => renderer.unmount());

  // Tolerance fallback: `block.presentationMeta` does not exist on a kernel node (the
  // field is `meta`); it stays only so an off-kernel Host cannot blank the card.
  let tolerant;
  TestRenderer.act(() => {
    tolerant = TestRenderer.create(React.createElement(registered.Component, {
      phase: 'result',
      toolName: 'kb_search',
      block: { kind: 'tool-result', content: [], presentationMeta: meta },
    }));
  });
  assert.match(treeText(tolerant.toJSON()), /命中 2 条/u);
  TestRenderer.act(() => tolerant.unmount());

  // Third fallback (text only, no meta): still a card, but with no token there is no
  // link — which is exactly why this is not the normal path.
  let fallback;
  TestRenderer.act(() => {
    fallback = TestRenderer.create(React.createElement(registered.Component, {
      phase: 'result',
      toolName: 'kb_search',
      block: { kind: 'tool-result', content: searchOutput.render(searchArgs, searchResult) },
    }));
  });
  assert.match(treeText(fallback.toJSON()), /命中 2 条/u, '兜底仍可用，但正常路径是 block.meta');
  assert.doesNotMatch(JSON.stringify(fallback.toJSON()), /\/plugins\/ecpan-kb\/open\//u,
    '只有文本、没有 meta 时没有 token，也就没有链接');
  TestRenderer.act(() => fallback.unmount());
});

/* -------------------------------------------------------------------------- */
/* 6. kb_read's model-reachable path                                           */
/* -------------------------------------------------------------------------- */

test('kb_read 的模型路径：documentId + mode:latest 经 readLatest 取正文；未接线时具名拒绝', async () => {
  const { readOutput } = kbOutputs();
  const readView = createKbCardViews().views.find((view) => view.key === 'kb_read');

  const calls = [];
  const byDocument = createKbRead({
    readKnowledge: async () => { throw new Error('the citation path must not run for a documentId read'); },
    decode: async () => ({ ok: true, payload: {} }),
    verdict: async () => ({ ok: true }),
    readLatest: async (input) => {
      calls.push(input);
      return {
        text: '最新正文：'.repeat(10),
        title: '最新版.docx',
        path: '知识库/最新版.docx',
        revision: { version: 9, parserVersion: 2 },
      };
    },
  });

  const args = { documentId: 'doc-1', mode: 'latest', maxChars: 20 };
  const value = await byDocument(args);
  assert.equal(calls.length, 1, 'documentId 读取必须恰好走一次 readLatest');
  assert.deepEqual({ documentId: calls[0].documentId, maxChars: calls[0].maxChars }, { documentId: 'doc-1', maxChars: 20 });
  assert.equal(value.documentId, 'doc-1');
  assert.equal('citationId' in value, false, '按 documentId 读取不得凭空造一个引用句柄');
  assert.equal(value.truncated, true);

  const modelText = readOutput.render(args, value).map((part) => part.text).join('\n');
  assert.match(modelText, /最新正文/u);

  const meta = readOutput.presentationMeta(args, value);
  assert.equal(meta.document.documentId, 'doc-1');
  assert.equal('citationId' in meta.document, false);
  assert.equal('href' in meta.document, false, '没有 token 就没有打开路由，卡片渲染纯文本行');
  const card = readView.render(meta);
  assert.equal(card.document, true);
  assert.equal(card.rows.length, 1);
  assert.equal(card.rows[0].href, undefined);
  assert.doesNotMatch(card.text, /没有命中/u);
  assert.match(card.text, /版本：9/u);

  // No resolver injected: a named refusal, never a best-effort read.
  const unWired = createKbRead({
    readKnowledge: async () => ({}),
    decode: async () => ({ ok: true, payload: {} }),
    verdict: async () => ({ ok: true }),
  });
  await assert.rejects(unWired({ documentId: 'doc-1', mode: 'latest' }), (error) => {
    assert.ok(error instanceof KbToolImplError, `expected KbToolImplError, got ${String(error)}`);
    assert.equal(error.code, KB_READ_LATEST_UNAVAILABLE);
    return true;
  });

  // Ambiguous or unqualified arguments are refused instead of guessed.
  await assert.rejects(
    byDocument({ citationId: 'citation-doc-1', documentId: 'doc-1', mode: 'latest' }),
    (error) => error.code === 'KB_INVALID_ARGUMENT' && error.reason === 'citation-and-document',
  );
  await assert.rejects(
    byDocument({ documentId: 'doc-1' }),
    (error) => error.code === 'KB_INVALID_ARGUMENT' && error.reason === 'document-read-requires-mode-latest',
  );
  await assert.rejects(
    byDocument({}),
    (error) => error.code === 'KB_INVALID_ARGUMENT' && error.reason === 'citation-or-document-required',
  );
});
