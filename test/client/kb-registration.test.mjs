import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import TestRenderer from 'react-test-renderer';

import { KB_TOOLVIEW_SLOT, KB_TOGGLE_SLOT, registerKbSurfaces } from '../../src/client/index.mjs';
import { createKbCardViews } from '../../src/client/kb-card.mjs';
import { createKbRead, createKbSearch } from '../../src/kb/tools-impl.mjs';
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

/** The real `output` each definition is registered with (one shared `KB_OUTPUT`). */
function kbOutputs() {
  const definitions = createKbToolDefinitions({
    search: async () => ({}),
    read: async () => ({}),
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
  // The same two names the tool definitions publish: a key drift would make the
  // card silently unrenderable (a keyed slot renders nothing for an unknown key).
  assert.deepEqual(viewCells.map((cell) => cell.spec.key).sort(), [...KB_TOOL_NAMES].sort());
  for (const cell of viewCells) assert.equal(typeof cell.Component, 'function');

  // The pill is not just a name: it renders a reading, and an unready reading stays
  // "unknown + disabled" rather than turning into a confident "off".
  const Pill = pillCells[0].Component;
  let renderer;
  TestRenderer.act(() => {
    renderer = TestRenderer.create(React.createElement(Pill, {
      sessionId: 'session-1',
      kbStatus: { enabled: true, durability: 'confirmed' },
    }));
  });
  assert.equal(treeText(renderer.toJSON()), '知识库 开');
  TestRenderer.act(() => {
    renderer.update(React.createElement(Pill, {
      sessionId: 'session-1',
      kbStatus: { enabled: false, durability: 'unconfirmed', unready: true },
    }));
  });
  assert.equal(treeText(renderer.toJSON()), '知识库 ?', '未就绪读数不得渲染成“关”');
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
 * Why "exactly once" and not "never": `citationId` is the **argument** of `kb_read`
 * (`./tools.mjs` `KB_READ_PARAMETERS.citationId`), so the model must receive it in
 * the hit — a test demanding zero occurrences could only pass by removing the token
 * from `hits`, which would make `kb_read` uncallable. What the presentation hook
 * must not do is add a **second** copy (or any UI-only field) to the text the model
 * reads; that is the property asserted here.
 */
test('模型可见文本不含 presentationMeta 与 open 路由，citationId 只出现一次（不再被 meta 复制）', async () => {
  const { searchOutput, readOutput } = kbOutputs();
  assert.ok(KB_OUTPUT_HOOKS.includes('presentationMeta'),
    'KB_OUTPUT 必须真的声明 presentationMeta 钩子（钩子名单是从同一对象算出来的）');

  const searchArgs = { query: '规划' };
  const searchResult = await realSearch()(searchArgs);
  // The value must not carry the meta at all: one copy, in the hook's result only.
  assert.equal('presentationMeta' in searchResult, false, '返回值不得携带 presentationMeta（双份等于模型照样看得见）');

  const modelText = searchOutput.render(searchArgs, searchResult).map((part) => part.text).join('\n');
  assert.doesNotMatch(modelText, /presentationMeta/u, '模型可见文本里不得出现 presentationMeta');
  assert.doesNotMatch(modelText, /\/plugins\/ecpan-kb\/open\//u, '打开路由是 UI 专用的地址，不得进入模型文本');

  const tokens = searchResult.hits.map((hit) => hit.citationId).filter((token) => typeof token === 'string');
  assert.ok(tokens.length > 0, 'fixture 必须带 citationId，否则这条断言是空转');
  for (const token of tokens) {
    const occurrences = modelText.split(token).length - 1;
    assert.equal(occurrences, 1, `每个 citationId 只能出现一次（命中自身，kb_read 的入参）；多出来的那份来自 meta：${token}`);
  }

  // …and the hook still carries it, so the UI did not lose anything.
  const searchMeta = searchOutput.presentationMeta(searchArgs, searchResult);
  assert.equal(searchMeta.hits[0].citationId, searchResult.hits[0].citationId);
  assert.equal(searchMeta.hits[0].href, '/plugins/ecpan-kb/open/citation-doc-1');
  // `href` is UI-only: it exists in the meta and nowhere in the model text.
  assert.doesNotMatch(JSON.stringify(searchResult), /\/plugins\/ecpan-kb\/open\//u);

  // Same for the read body: its model text is the body, not a card head.
  const readArgs = { citationId: 'citation-doc-1', maxChars: 100 };
  const readResult = await realRead()(readArgs);
  assert.equal('presentationMeta' in readResult, false);
  const readText = readOutput.render(readArgs, readResult).map((part) => part.text).join('\n');
  assert.doesNotMatch(readText, /presentationMeta/u);
  assert.doesNotMatch(readText, /\/plugins\/ecpan-kb\/open\//u);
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

  // The kernel's own node: `meta` is the persisted hook result, `content` is the
  // model-visible text (which carries none of these fields).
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

  // A call still in flight is not a call with no data.
  TestRenderer.act(() => {
    renderer.update(React.createElement(registered.Component, { phase: 'start', toolName: 'kb_search' }));
  });
  const running = treeText(renderer.toJSON());
  assert.match(running, /正在执行/u);
  assert.doesNotMatch(running, /无法呈现/u);
  TestRenderer.act(() => renderer.unmount());

  // The retained third fallback: text only, no `meta` — still a card, and explicitly
  // not the normal path (the assertion above is the one that proves the hook works).
  let fallback;
  TestRenderer.act(() => {
    fallback = TestRenderer.create(React.createElement(registered.Component, {
      phase: 'result',
      toolName: 'kb_search',
      block: { kind: 'tool-result', content: searchOutput.render(searchArgs, searchResult) },
    }));
  });
  assert.match(treeText(fallback.toJSON()), /命中 2 条/u, '兜底仍可用，但正常路径是 block.meta');
  TestRenderer.act(() => fallback.unmount());
});
