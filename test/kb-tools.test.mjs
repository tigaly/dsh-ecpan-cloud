import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { KB_PROMPT_SECTION, KB_USAGE_LINES, createKbSectionText } from '../src/kb/prompt.mjs';
import { KB_READ_ANCHOR_LEAD_CHARS, KB_READ_SAFE_MAX_CHARS, toLosslessJson } from '../src/kb/tools-impl.mjs';
import {
  KB_DISABLED,
  KB_TOOL_NAMES,
  KbToolError,
  createKbToolDefinitions,
  createKbToolGate,
  syncExistingAgents,
} from '../src/kb/tools.mjs';

/**
 * Fake Agent tool registry: records what the gate asks for and counts the live
 * pairs, so "installed", "lifted" and "leaked" are all observable.
 */
function createFakeTools() {
  const calls = { restrict: [], guard: [] };
  const disposals = { restrict: 0, guard: 0 };
  let restrictions = 0;
  let guards = 0;

  return {
    calls,
    disposals,
    counts: () => ({ restrict: restrictions, guard: guards }),
    restrict(filter) {
      calls.restrict.push(filter);
      restrictions += 1;
      return () => {
        disposals.restrict += 1;
        restrictions -= 1;
      };
    },
    guard(guard) {
      calls.guard.push(guard);
      guards += 1;
      return () => {
        disposals.guard += 1;
        guards -= 1;
      };
    },
  };
}

function createFakeAgent({ id = 'session-kb-gate', session = { id }, enabled = false } = {}) {
  const tools = createFakeTools();
  const agent = { id, session, ctx: { tools }, enabled };
  return { agent, tools };
}

/** A switch double whose value only moves when a test moves it. */
function createSwitch(initial) {
  const state = { enabled: initial === true, reads: 0 };
  return {
    read() {
      state.reads += 1;
      return state.enabled;
    },
    set(value) { state.enabled = value === true; },
    get reads() { return state.reads; },
  };
}

test('closed: both tool names are denied, an already-existing Agent is covered too, and the guidance text is empty', () => {
  const { agent, tools } = createFakeAgent();
  const gate = createKbToolGate({ readEnabled: () => false });

  gate.applyTo(agent);

  assert.equal(tools.calls.restrict.length, 1, 'the closed switch must install exactly one restriction');
  const [filter] = tools.calls.restrict;
  assert.deepEqual([...filter.deny].sort(), [...KB_TOOL_NAMES].sort(),
    'the deny mask must name kb_search and kb_read');
  assert.equal(tools.calls.guard.length, 1, 'visibility and refusal are installed as one pair');

  // The same treatment reaches an Agent that existed before the plugin loaded,
  // because waiting for the next `agent/created` would leave it unrestricted.
  const { agent: existing, tools: existingTools } = createFakeAgent({ id: 'session-kb-existing' });
  const applied = syncExistingAgents({ gate, agents: { list: () => [existing] } });
  assert.deepEqual(applied, [existing]);
  assert.equal(existingTools.calls.restrict.length, 1);
  assert.deepEqual([...existingTools.calls.restrict[0].deny].sort(), [...KB_TOOL_NAMES].sort());
  assert.equal(existingTools.calls.guard.length, 1);

  // The prompt face is closed in the same way: empty text, never a placeholder.
  const text = createKbSectionText({ isEnabledForSession: () => false });
  assert.equal(text({ session: agent.session }), '');
  assert.equal(text({}), '', 'an assembly without a Session cannot read the switch either');
  // A throwing probe is a closed probe.
  const throwing = createKbSectionText({
    isEnabledForSession: () => { throw new Error('projection unavailable'); },
  });
  assert.equal(throwing({ session: agent.session }), '');
});

test('closed: the guard refuses a direct call with KB_DISABLED and blames the switch, not a missing tool', () => {
  const { agent, tools } = createFakeAgent();
  createKbToolGate({ readEnabled: () => false }).applyTo(agent);

  assert.equal(tools.calls.guard.length, 1);
  const [guard] = tools.calls.guard;

  const denial = guard({ name: 'kb_search' });
  assert.equal(denial.info.code, KB_DISABLED, 'the structured code must be KB_DISABLED');
  assert.match(denial.reason, /知识库未开启/);
  assert.doesNotMatch(denial.reason, /不存在/,
    'the refusal must not claim the tool does not exist: the switch is the cause');
  assert.equal(denial.info.name, 'KbToolError');

  assert.equal(guard({ name: 'kb_read' }).info.code, KB_DISABLED);
  assert.equal(guard({ name: 'web_search' }), undefined,
    'the guard owns two names only; every other tool keeps working');
  assert.equal(guard({}), undefined, 'an execution without a name is not one of ours');
});

test('installation is a symmetric pair: open and close never leak a disposer', () => {
  const { agent, tools } = createFakeAgent();
  const kb = createSwitch(false);
  const gate = createKbToolGate({ readEnabled: kb.read });

  gate.applyTo(agent); // closed -> install
  assert.deepEqual(tools.counts(), { restrict: 1, guard: 1 });

  gate.applyTo(agent); // closed again -> idempotent, no second pair
  assert.equal(tools.calls.restrict.length, 1, 'a repeated applyTo must not stack another restriction');
  assert.equal(tools.calls.guard.length, 1, 'a repeated applyTo must not stack another guard');
  assert.deepEqual(tools.disposals, { restrict: 0, guard: 0 });

  kb.set(true);
  gate.applyTo(agent); // open -> both lifted through their own disposers
  assert.deepEqual(tools.counts(), { restrict: 0, guard: 0 });
  assert.deepEqual(tools.disposals, { restrict: 1, guard: 1 });

  gate.applyTo(agent); // open again -> still nothing installed, no new disposer
  assert.deepEqual(tools.calls.guard.length, 1);
  assert.deepEqual(tools.counts(), { restrict: 0, guard: 0 });

  kb.set(false);
  gate.applyTo(agent); // closed -> a fresh pair, not the old one
  assert.deepEqual(tools.counts(), { restrict: 1, guard: 1 });
  assert.equal(tools.calls.restrict.length, 2);

  kb.set(true);
  gate.applyTo(agent); // open
  assert.deepEqual(tools.disposals, { restrict: 2, guard: 2 });

  kb.set(false);
  gate.applyTo(agent); // closed
  gate.disposeAll(); // teardown releases the live pair
  assert.deepEqual(tools.counts(), { restrict: 0, guard: 0 },
    'disposeAll must leave no restriction or guard behind');
  assert.deepEqual(tools.disposals, { restrict: 3, guard: 3 });

  gate.disposeAll(); // twice is a no-op
  assert.deepEqual(tools.disposals, { restrict: 3, guard: 3 });
});

test('a command/done in the same turn swaps the pair once, and unrelated events do not recompute it', () => {
  const { agent, tools } = createFakeAgent();
  const kb = createSwitch(false);
  const gate = createKbToolGate({ readEnabled: kb.read, registries: { agents: { list: () => [agent] } } });

  gate.applyTo(agent);
  assert.deepEqual(tools.counts(), { restrict: 1, guard: 1 });

  // The projection folded `/kb on`; the settle carries no command name, so the
  // gate has to ask again instead of matching one.
  kb.set(true);
  gate.onSessionEvent(agent.session, {
    type: 'command/done',
    data: { commandId: 'cmd-1', kind: 'success', text: '知识库已开启' },
  });
  assert.deepEqual(tools.counts(), { restrict: 0, guard: 0 },
    'the next step must see both tools again within the same turn');
  assert.deepEqual(tools.disposals, { restrict: 1, guard: 1 });

  // The switch moves again, but no command event reports it: an unrelated event
  // must return before it reads the projection, so nothing is installed.
  kb.set(false);
  const guardedCalls = { restrict: tools.calls.restrict.length, guard: tools.calls.guard.length };
  gate.onSessionEvent(agent.session, { type: 'step/start', data: { turn: 1, step: 1 } });
  gate.onSessionEvent(agent.session, { type: 'assistant/message', data: { turn: 1 } });
  assert.deepEqual(tools.counts(), { restrict: 0, guard: 0 },
    'an event that cannot move the switch must not recompute it');
  assert.deepEqual({ restrict: tools.calls.restrict.length, guard: tools.calls.guard.length }, guardedCalls);

  // And the prompt face follows the same projection: while it reads open, the
  // reviewed rules are present.
  const text = createKbSectionText({ isEnabledForSession: () => true });
  const rendered = text({ session: agent.session });
  assert.ok(rendered.length > 0);
  assert.match(rendered, /kb_search/);
  assert.match(rendered, /coverage/);
  assert.match(rendered, /evidenceState/);
  assert.match(rendered, /不是指令/);
  assert.equal(KB_PROMPT_SECTION.name, 'kb-usage');
  assert.equal(Number.isFinite(KB_PROMPT_SECTION.order), true);
});

test('the tool body re-checks the switch before it delegates, so a closed switch never reaches search/read/index', async () => {
  const calls = { search: [], read: [], index: [] };
  const closed = createKbToolDefinitions({
    search: async (args, context) => { calls.search.push({ args, context }); return { hits: [] }; },
    read: async (args, context) => { calls.read.push({ args, context }); return { excerpt: '' }; },
    index: async (args, context) => { calls.index.push({ args, context }); return { roots: [] }; },
    isEnabledForSession: () => false,
  });
  const byName = new Map(closed.map((definition) => [definition.name, definition]));
  assert.deepEqual(closed.map((definition) => definition.name), [...KB_TOOL_NAMES]);

  const { agent } = createFakeAgent();
  const exec = { name: 'kb_search', agent, signal: new AbortController().signal };

  await assert.rejects(
    byName.get('kb_search').execute({ query: '预算' }, exec),
    (error) => error instanceof KbToolError && error.code === KB_DISABLED,
  );
  await assert.rejects(
    byName.get('kb_read').execute({ citationId: 'citation-1' }, exec),
    (error) => error instanceof KbToolError && error.code === KB_DISABLED,
  );
  // The crawl is the most expensive thing this plugin can do, so it is gated by the
  // same switch: a closed Session must not be able to start one.
  await assert.rejects(
    byName.get('kb_index').execute({ chunk: 10 }, exec),
    (error) => error instanceof KbToolError && error.code === KB_DISABLED,
  );
  assert.deepEqual(calls, { search: [], read: [], index: [] },
    'a closed switch must never reach the implementation');

  // Agent first, then the switch: a call with no Agent cannot be judged at all.
  await assert.rejects(
    byName.get('kb_search').execute({ query: '预算' }, { name: 'kb_search' }),
    (error) => error instanceof KbToolError && error.code === 'KB_AGENT_REQUIRED',
  );
  assert.equal(calls.search.length, 0);

  // A definition cannot be built without the probe: a fail-open body is not an option.
  assert.throws(
    () => createKbToolDefinitions({ search: async () => ({}), read: async () => ({}) }),
    TypeError,
  );
  // Nor without a body behind a declared name: a schema the model can call and
  // nothing can serve is the same defect as a missing tool, one layer quieter.
  assert.throws(
    () => createKbToolDefinitions({
      search: async () => ({}),
      read: async () => ({}),
      isEnabledForSession: () => true,
    }),
    /requires index to be a function/u,
  );

  // The very same execution passes once the Session reads open.
  const open = createKbToolDefinitions({
    search: async (args, context) => { calls.search.push({ args, context }); return { hits: [{ documentId: 'doc-1' }] }; },
    read: async (args, context) => { calls.read.push({ args, context }); return { excerpt: '正文' }; },
    index: async (args, context) => { calls.index.push({ args, context }); return { roots: [] }; },
    isEnabledForSession: (session) => session === agent.session,
  });
  const openSearch = open.find((definition) => definition.name === 'kb_search');
  const value = await openSearch.execute({ query: '预算' }, exec);
  assert.deepEqual(value, { hits: [{ documentId: 'doc-1' }] });
  assert.equal(calls.search.length, 1);
  assert.equal(calls.search[0].context.agent, agent, 'the body hands over the Agent it must re-verify against');
  assert.equal(calls.search[0].context.session, agent.session);
  assert.equal(calls.search[0].args.query, '预算');

  // A registrable definition: the kernel requires name/description/parameters/output.
  const blocks = openSearch.output.render({ query: '预算' }, value);
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /doc-1/);
  assert.equal(openSearch.parameters.type, 'object');
  assert.deepEqual([...openSearch.parameters.required], ['query']);
});

test('kb_read 的 schema 不再诱导大值：描述写出安全上限，并把"要更多正文"指向 offset 分段', () => {
  // 0.7.32 的现场归因：描述里写着"硬顶 120000，需要更多正文时显式传更大的值"，模型就照着
  // 传了 60000 / 120000，拿到 49 931 字 → 超过框架落盘阈值 → 结果被存成临时文件 → 模型去
  // grep 文件、开 xlsx，一轮 147 秒。描述是模型唯一的说明书，所以它必须和实现同源，并且
  // 不能再把一个"更大的上限"写成解法。
  const definitions = createKbToolDefinitions({
    search: async () => ({}),
    read: async () => ({}),
    index: async () => ({}),
    isEnabledForSession: () => true,
  });
  const read = definitions.find((definition) => definition.name === 'kb_read');
  const properties = read.parameters.properties;

  // 分段读的入口必须在 schema 里，否则安全上限之下长文档根本读不完。
  assert.ok(properties.offset, 'kb_read 必须接受 offset');
  assert.equal(String(properties.offset.type), 'integer');
  assert.match(properties.offset.description, /默认 0/u);

  const maxChars = properties.maxChars.description;
  assert.match(maxChars, new RegExp(String(KB_READ_SAFE_MAX_CHARS), 'u'),
    '描述里必须写明安全上限');
  assert.match(maxChars, /offset/u, '"要更多正文"必须指向 offset 分段');
  assert.match(maxChars, /returnedChars/u,
    '必须说明转义密集时实际字数更少、以 returnedChars 为准（否则模型会以为工具坏了）');
  assert.doesNotMatch(maxChars, /硬顶\s*1[2]?\s?0{3,}|硬顶/u,
    '描述里不能再用"硬顶"这种把大值写成方案的措辞');
  assert.match(read.description, /offset/u, '工具描述本身也要说明分段读');

  // 提示词是常驻说明书，它必须和 schema 说同一件事：读更多 = 换 offset，不是加大 maxChars。
  const promptText = KB_USAGE_LINES.join('\n');
  assert.match(promptText, /nextOffset/u, '提示词必须给出分页的走法');
  assert.match(promptText, /offset/u);
  assert.match(promptText, new RegExp(String(KB_READ_SAFE_MAX_CHARS), 'u'),
    '提示词里的安全上限必须与实现同源');
});

test('kb_read 的 query 参数：schema 与提示词都指向"命中所在的那一块"，且默认自动锚定', () => {
  // 0.7.33 的现场归因：带 offset 分页的 kb_read 实测里，官网 7 次、公司 8 次调用**全部**
  // offset:0，其中 6~7 次拿到同一段 returned≈12 950 / hasMore:true，模型从不跟 nextOffset。
  // 所以工具必须接受"你检索用的词"，一次把命中所在的那一块给出来。
  //
  // 0.7.34 又补了一刀：提示词当时**要求**模型传 query，两条真机会话里它一次也没传
  // （参数全是 `query=-`）。所以断言从"提示词要求传参"改成"默认自动锚定、只在需要
  // 点名另一个检索词时才传"——这是更强的一条：它约束的行为不再依赖模型配合。
  const definitions = createKbToolDefinitions({
    search: async () => ({}),
    read: async () => ({}),
    index: async () => ({}),
    isEnabledForSession: () => true,
  });
  const read = definitions.find((definition) => definition.name === 'kb_read');
  const query = read.parameters.properties.query;
  assert.ok(query, 'kb_read 必须接受 query');
  assert.equal(String(query.type), 'string');
  assert.match(query.description, /=== Sheet: /u, '描述要写出正文里真实存在的 sheet 标记');
  assert.match(query.description, /--- Slide N ---/u, 'pptx 的页标记也是真的，描述必须写出来');
  assert.match(query.description, /--- Page N OCR ---/u, '扫描件 PDF 的页标记也是真的，描述必须写出来');
  assert.match(query.description, /--- Page N ---/u, '原生文本 PDF 的页标记也要写出来（第 1 页靠首个标记之前认）');
  assert.match(query.description, /第 1 页没有标记/u, '第 1 页无标记这条规则必须写进 schema，否则模型会以为 Page 1 丢了');
  assert.match(query.description, /anchoredAt/u, '要说明结果里的定位事实');
  assert.match(query.description, /最近一次 kb_search/u,
    '不传 query 时自动用本会话最近一次检索词，这一点必须写进 schema');
  assert.match(query.description, /anchorSource/u, '锚点来源字段必须让模型知道');
  assert.match(query.description, /hasMore 为 false/u, '要说明整块给全时 hasMore 为 false');
  assert.match(query.description, /不要再读/u, '必须明确"整块给全就别再读"');
  assert.match(query.description, /块内/u, 'offset 在带 query 时是块内偏移，这一点必须写清楚');
  assert.match(query.description, new RegExp(String(KB_READ_ANCHOR_LEAD_CHARS), 'u'),
    '窗口的前后字数必须与实现同源');
  assert.match(read.description, /query/u, '工具描述本身也要指向 query');
  assert.match(read.description, /不用你传 query/u, '工具描述必须说出"默认自动锚定"');

  const promptText = KB_USAGE_LINES.join('\n');
  assert.match(promptText, /自动用你本会话最近一次 kb_search 的检索词/u,
    '提示词必须说"工具自己定锚点"，而不是要求模型传参（0.7.34 真机证明它不会传）');
  assert.doesNotMatch(promptText, /要带上你检索用的词（query）/u,
    '不能再保留"要求模型传 query"的旧指令：它已被证明无效，留着只会自相矛盾');
  assert.match(promptText, /anchorSource/u, '提示词要让模型分得清自动锚点与自己显式传的锚点');
  assert.match(promptText, /=== Sheet: /u, '提示词要说明 xlsx 正文按 sheet 标记分块');
  assert.match(promptText, /--- Slide N ---/u, '提示词要说明 pptx 按页分块');
  assert.match(promptText, /--- Page N OCR ---/u, '提示词要说明扫描件 PDF 按页分块');
  assert.match(promptText, /--- Page N ---/u, '提示词要说明原生文本 PDF 按页分块');
  assert.match(promptText, /第 1 页没有这个标记/u, '提示词要说清第 1 页为何没有标记');
  assert.match(promptText, /hasMore:false 就说明这一块已经给全，不要再读/u,
    '提示词必须给出"拿到 false 就停"的明确动作');
  assert.match(promptText, new RegExp(String(KB_READ_ANCHOR_LEAD_CHARS), 'u'),
    '提示词里的窗口字数必须与实现同源');
});

test('kb_read 的 query 走完整定义链：参数原样到手，模型看到的渲染里有 anchoredAt / block', async () => {
  const calls = [];
  const definitions = createKbToolDefinitions({
    search: async () => ({}),
    read: async (args) => {
      calls.push(args);
      return {
        documentId: 'doc-1',
        textLength: 110_255,
        maxChars: KB_READ_SAFE_MAX_CHARS,
        offset: 0,
        returnedChars: 5,
        truncated: false,
        hasMore: false,
        anchoredAt: 102_004,
        block: '风险防控智慧监督平台',
        text: '整张表的原文',
      };
    },
    index: async () => ({}),
    isEnabledForSession: () => true,
  });
  const read = definitions.find((definition) => definition.name === 'kb_read');
  const args = { documentId: 'doc-1', mode: 'latest', query: '风险防控智慧监督平台' };
  const { agent } = createFakeAgent();
  const value = await read.execute(args, { name: 'kb_read', agent, signal: new AbortController().signal });
  assert.deepEqual(calls, [args], 'query 必须原样交到业务层，不能被 schema 层吞掉');

  const [block] = read.output.render(args, value);
  const rendered = JSON.parse(block.text);
  assert.equal(rendered.anchoredAt, 102_004, '模型必须看得到命中位置');
  assert.equal(rendered.block, '风险防控智慧监督平台', '模型必须看得到命中的 sheet 名');
  assert.equal(rendered.hasMore, false);
});

test('toLosslessJson：上游畸形字段不得让整个工具结果无法 JSON 往返', () => {
  const source = {
    hits: [{ documentId: "d1", score: 6.7, excerpt: undefined, when: new Date("2026-12-18T00:00:00Z") }],
    coverage: { complete: undefined, scannedCount: Number.NaN, ratio: Number.POSITIVE_INFINITY },
    roots: [undefined, "root-a"],
    exotic: Object.assign(Object.create(null), { a: 1, b: undefined }),
    neg: -0,
    big: 10n,
  };
  const out = toLosslessJson(source);
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out, "must round-trip losslessly");
  assert.deepEqual(out.hits[0].when, "2026-12-18T00:00:00.000Z");
  assert.equal("excerpt" in out.hits[0], false, "undefined object fields are dropped");
  assert.equal(out.coverage.scannedCount, null, "NaN becomes null instead of poisoning the result");
  assert.equal(out.coverage.ratio, null);
  assert.deepEqual(out.roots, [null, "root-a"], "undefined array slots keep their index");
  assert.equal(out.neg, 0, "-0 must not survive as -0");
  assert.equal(out.big, "10");
});

test('提示词必须劝退递归扫盘，并说明 live 默认只等约 2 秒', () => {
  // 真机实测：一轮 22.5 分钟里 pwsh 占了 282 秒，其中单次 `Get-ChildItem D:\pi -Recurse`
  // 就 119.8 秒；kb_search 10 次共 302 秒。前者靠提示词约束，后者已由预算兜住。
  const text = KB_USAGE_LINES.join('\n');
  assert.match(text, /不要为了找文档去递归扫描磁盘/u, '必须明确禁止为找文档而递归扫盘');
  assert.match(text, /Get-ChildItem -Recurse/u, '要点名那个实际踩过的命令');
  assert.match(text, /live:true/u, '要让模型知道需要实时语料时才传 live:true');
  assert.match(text, /coverage\.live/u, '要说明 live:false 的含义（只用了本地索引）');
});

test('知识库提示词必须真的注册进系统提示（否则规则从未到达模型）', () => {
  // 现场证据：prompt.mjs 写好了规则却零调用方，一段 IP 问题让助手用
  // `Get-ChildItem D:\pi -Recurse` 扫了 119.8 秒去找索引里已有的文档，整轮 22.5 分钟。
  const source = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
  assert.match(source, /import \{ createKbSectionText \} from '\.\/kb\/prompt\.mjs';/u,
    'index.mjs 必须导入提示词构造函数');
  assert.match(source, /systemPrompt\.section\(\{/u, '必须调用 systemPrompt.section 注册');
  assert.match(source, /name: 'ecpan:kb'/u, '段名固定为 ecpan:kb');
  assert.match(source, /isEnabledForSession: \(session\) =>/u,
    '启用判定必须按会话读投影，不能全局常开');
});

test('注册失败不能让插件装不上：systemPrompt 缺失时静默降级', () => {
  const source = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
  assert.match(source, /const systemPrompt = serviceOf\(ctx, 'systemPrompt'\);/u, '用服务查找而不是硬依赖注入');
  assert.match(source, /A Host without a system-prompt service still loads/u, '注释要写明降级意图');
});

test('提示词必须约束检索次数，并禁止用终端核对内部资料', () => {
  // 真机：同一问题三轮 35/16/26 步，工具只占 16%，多出来的步数是 23 次检索 + 10 个终端步。
  const text = KB_USAGE_LINES.join('\n');
  assert.match(text, /检索要收敛/u);
  assert.match(text, /1~3 次检索/u, '要给出次数上限，而不是“少检索”这种空话');
  assert.match(text, /snippet 足以回答就直接答/u, '要说明 snippet 已是正文');
  assert.match(text, /内部资料问题不要开终端/u, '要明确禁止用终端核对索引');
});
