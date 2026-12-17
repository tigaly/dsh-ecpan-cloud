import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KB_PROJECTION_KEY,
  KB_RULES_VERSION,
  KB_STATE_VERSION,
  KB_USAGE,
  KbStateError,
  createKbProjection,
  installKbCommand,
  readKbEnabled,
} from '../src/kb/state.mjs';

const SESSION_ID = 'session-kb-test';

/**
 * A session-log double that keeps the one property this design depends on: the
 * projection cell folds a committed event *before* any plugin `session/event`
 * listener sees it (`ctx.sessionData` listens with `{ prepend: true }`).
 *
 * Events are appended exactly the way `ctx.commands.execute()` appends them —
 * `command/run` before the handler, `command/done` after it settles — so the
 * tests exercise the real pairing rule instead of a simplification of it.
 */
function createHarness({ header = {}, inheritedEventCount = 0 } = {}) {
  const projection = createKbProjection();
  const frozenHeader = Object.freeze({
    id: SESSION_ID,
    version: 1,
    createdAt: 0,
    isSeeded: false,
    ...header,
  });
  const events = [];
  const listeners = new Map();
  const commands = new Map();
  let state = projection.init(frozenHeader, inheritedEventCount);

  // Own events start at the fork cut; inherited ones occupy [0, inheritedEventCount).
  const session = {
    id: SESSION_ID,
    header: frozenHeader,
    inheritedEventCount,
    seq: inheritedEventCount,
    snapshotEvents: () => events,
  };

  const projectionHandle = {
    stateOf(target) {
      if (target !== session) throw new Error('the projection handle was asked about another Session');
      return state;
    },
  };

  const ctx = {
    commands: {
      register(definition) {
        commands.set(definition.name, definition);
        return () => { commands.delete(definition.name); };
      },
    },
    on(name, listener) {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => { set.delete(listener); };
    },
  };

  /** Append one committed event: fold first, then notify listeners. */
  function append(type, data, { seq } = {}) {
    const explicit = Number.isSafeInteger(seq);
    const event = Object.freeze({
      type,
      seq: explicit ? seq : session.seq,
      time: 0,
      data: Object.freeze({ ...data }),
    });
    if (!explicit) session.seq = event.seq + 1;
    events.push(event);
    state = projection.apply(state, event);
    for (const listener of listeners.get('session/event') ?? []) listener(session, event);
    return event;
  }

  let commandCount = 0;

  /** `ctx.commands.execute('/kb on')`, minus the UI plumbing. */
  async function execute(line) {
    const definition = commands.get('kb');
    assert.ok(definition, 'the /kb command must be registered before it can run');
    const rawInput = line.slice(`/${'kb'}`.length);
    commandCount += 1;
    const commandId = `cmd-test-${commandCount}`;
    append('command/run', { commandId, name: 'kb', args: rawInput, source: { kind: 'user' } });
    const result = await definition.handler({
      commandId,
      agent: { id: SESSION_ID },
      rawInput,
      attachments: Object.freeze([]),
      signal: new AbortController().signal,
    });
    append('command/done', { commandId, kind: result.kind, text: result.text });
    return result;
  }

  return {
    append,
    commands,
    ctx,
    execute,
    projection,
    projectionHandle,
    session,
    state: () => state,
    read: () => readKbEnabled({ session, projectionHandle }),
  };
}

/** Let every microtask queued by the durability witness settle. */
function settle() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

test('/kb on turns the switch on and /kb off turns it off', async () => {
  const harness = createHarness();
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
  });

  assert.deepEqual(harness.read(), { enabled: false, durability: 'unconfirmed', pending: false });

  const turnedOn = await harness.execute('/kb on');
  assert.equal(turnedOn.kind, 'success');
  assert.equal(turnedOn.text, '知识库已开启');
  assert.equal(harness.read().enabled, true);

  const turnedOff = await harness.execute('/kb off');
  assert.equal(turnedOff.kind, 'success');
  assert.equal(turnedOff.text, '知识库已关闭');
  assert.equal(harness.read().enabled, false);

  // The unit is the shape the projection service registers, not an ad-hoc object.
  assert.equal(harness.projection.key, KB_PROJECTION_KEY);
  assert.equal(harness.projection.stateVersion, KB_STATE_VERSION);
  assert.equal(typeof harness.projection.init, 'function');
  assert.equal(typeof harness.projection.apply, 'function');
  assert.equal(typeof harness.projection.stateSchema.parse, 'function');
});

test('a subagent fork ignores a /kb on inherited from its parent', async () => {
  const harness = createHarness({
    header: { origin: 'subagent', parentSession: 'session-parent' },
    inheritedEventCount: 5,
  });
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
  });

  const beforeInherited = harness.state();
  // The inherited prefix: the parent ran `/kb on` successfully before the fork.
  harness.append('step/start', { turn: 1, step: 1 }, { seq: 0 });
  harness.append('command/run', { commandId: 'cmd-parent-1', name: 'kb', args: ' on', source: { kind: 'user' } }, { seq: 1 });
  harness.append('command/done', { commandId: 'cmd-parent-1', kind: 'success', text: '知识库已开启' }, { seq: 2 });
  harness.append('step/end', { turn: 1, step: 1 }, { seq: 3 });
  harness.append('turn/end', { turn: 1, reason: { kind: 'completed' } }, { seq: 4 });

  assert.equal(harness.state(), beforeInherited,
    'an inherited /kb on must not move the child state at all');
  assert.equal(harness.read().enabled, false, 'a child must not inherit the parent switch');

  // The child's own `/kb on` lands after the fork cut and does take effect.
  await harness.execute('/kb on');
  assert.equal(harness.read().enabled, true);
});

test('a run without its settle keeps the last settled value', async () => {
  const harness = createHarness();
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
  });

  await harness.execute('/kb on');
  assert.equal(harness.read().enabled, true);

  // A run whose `command/done` never arrives (a killed UI, a crashed handler).
  harness.append('command/run', {
    commandId: 'cmd-1',
    name: 'kb',
    args: ' off',
    source: { kind: 'user' },
  });

  const read = harness.read();
  assert.equal(read.enabled, true, 'an unsettled /kb off must change nothing');
  assert.equal(read.pending, true, 'the unsettled run is visible as pending');
  assert.deepEqual(harness.state().pending, { 'cmd-1': ' off' });
});

test('an invalid argument settles as an error and leaves the state alone', async () => {
  const harness = createHarness();
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
  });

  await harness.execute('/kb on');
  const settledSeq = harness.state().settledSeq;
  assert.equal(harness.read().enabled, true);

  const rejected = await harness.execute('/kb maybe');
  assert.equal(rejected.kind, 'error');
  assert.equal(rejected.text, KB_USAGE);

  const read = harness.read();
  assert.equal(read.enabled, true, 'a rejected argument must not turn the switch off');
  assert.equal(read.pending, false, 'the failed run is settled, not pending');
  assert.equal(harness.state().settledSeq, settledSeq,
    'a failed settle must not overwrite the last successful settle');

  assert.throws(
    () => readKbEnabled({ session: harness.session, projectionHandle: { stateOf: () => undefined } }),
    (error) => error instanceof KbStateError && error.code === 'kb-state-unreadable',
  );
});

test('apply returns the same state reference for events it does not own', () => {
  const harness = createHarness({ inheritedEventCount: 2 });
  const { projection, session } = harness;

  // An inherited command pair is not this Session's business either.
  const inheritedRun = projection.apply(harness.state(), {
    type: 'command/run',
    seq: 0,
    time: 0,
    data: { commandId: 'cmd-parent-1', name: 'kb', args: ' on', source: { kind: 'user' } },
  });
  assert.equal(inheritedRun, harness.state());

  const unrelated = [
    { type: 'step/start', seq: 2, time: 0, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 3, time: 0, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'command/run', seq: 4, time: 0, data: { commandId: 'cmd-2', name: 'compact', args: 'now', source: { kind: 'user' } } },
    { type: 'command/done', seq: 5, time: 0, data: { commandId: 'cmd-2', kind: 'success' } },
    { type: 'command/done', seq: 6, time: 0, data: { commandId: 'cmd-never-ran', kind: 'success' } },
  ];
  for (const event of unrelated) {
    assert.equal(projection.apply(harness.state(), event), harness.state(),
      `${event.type} must return the identical state reference`);
  }
  assert.equal(session.seq, 2, 'the pure transitions above appended nothing');
});

test('durability stays unconfirmed until the flush that follows the settle succeeds', async () => {
  const harness = createHarness();
  let resolveFlush;
  const flush = () => new Promise((resolve) => { resolveFlush = resolve; });
  await installKbCommand({ ctx: harness.ctx, projectionHandle: harness.projectionHandle, flush });

  await harness.execute('/kb on');
  assert.equal(harness.read().enabled, true);
  assert.equal(harness.read().durability, 'unconfirmed',
    'the settle is in the log but no flush has confirmed it yet');

  resolveFlush(true);
  await settle();
  assert.equal(harness.read().durability, 'confirmed');

  // The next toggle needs its own flush: an older watermark cannot cover it.
  let failFlush;
  const failing = createHarness();
  await installKbCommand({
    ctx: failing.ctx,
    projectionHandle: failing.projectionHandle,
    flush: () => new Promise((resolve) => { failFlush = resolve; }),
  });
  await failing.execute('/kb on');
  assert.equal(failing.read().durability, 'unconfirmed');
  failFlush(false);
  await settle();
  assert.equal(failing.read().durability, 'unconfirmed', 'a failed flush confirms nothing');

  let rejectFlush;
  const rejecting = createHarness();
  await installKbCommand({
    ctx: rejecting.ctx,
    projectionHandle: rejecting.projectionHandle,
    flush: () => new Promise((resolve, reject) => { rejectFlush = () => reject(new Error('disk full')); }),
  });
  await rejecting.execute('/kb on');
  rejectFlush();
  await settle();
  assert.equal(rejecting.read().durability, 'unconfirmed', 'a rejected flush confirms nothing');
});

/* -------------------------------------------------------------------------- */
/* `/kb index`: the one verb that works instead of deciding a value            */
/* -------------------------------------------------------------------------- */

test('`/kb on` 之后一次成功的 `/kb index` 不关掉开关（v1 会静默置 false）', async () => {
  const harness = createHarness();
  const invocations = [];
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
    // The processor's contract is `{ invocation, argument }`: the argument is the
    // text **after** the verb, because a processor that had to re-split `rawInput`
    // would have to know the verb's own spelling — which is exactly how a bare
    // `/kb index` once asked for a root named `index`.
    index: async (request) => {
      invocations.push(request);
      return { kind: 'success', text: '本次处理 120 个文档' };
    },
  });

  await harness.execute('/kb on');
  const afterOn = harness.state();
  assert.equal(harness.read().enabled, true);

  const indexed = await harness.execute('/kb index');
  assert.equal(indexed.kind, 'success');
  assert.equal(indexed.text, '本次处理 120 个文档', '处理器给的文本必须原样交回调用方');

  // This is the v1 bug, stated as an assertion: v1 read every successful settle as
  // `enabled = argument === 'on'`, so one perfectly good `/kb index` silently turned
  // a working knowledge base **off**. A crawl that succeeded must never be a switch
  // decision — up or down.
  assert.equal(harness.read().enabled, true, '/kb index 不得移动开关');
  assert.equal(harness.state().settledSeq, afterOn.settledSeq,
    'index 不是开关决策，不得覆盖最后一次真正决定开关的 settle');
  assert.equal(harness.read().pending, false, '这次 run 已经 settle，不能留在 pending 里');

  // The processor is handed the invocation *and* the argument the caller typed after
  // the verb: the invocation carries the command identity (audit, cancellation), the
  // argument is what actually narrows a crawl. A bare `/kb index` must arrive as an
  // empty argument, never as the word `index`.
  assert.equal(invocations.length, 1);
  assert.equal(typeof invocations[0].invocation.commandId, 'string');
  assert.equal(typeof invocations[0].invocation.rawInput, 'string');
  assert.equal(invocations[0].argument, '', '裸 /kb index 的 argument 必须是空串，不能是动词本身');
});

test('v2 的纯规则：只有 on/off 移动开关，` index` 的成功 settle 什么都不改（与是否接线无关）', () => {
  // The command handler and the projection are two different witnesses for the same
  // rule. The test above proves the wiring routes `/kb index` to a success settle;
  // this one proves the fold itself is what refuses to read that settle as a value,
  // so a Host that wires a processor differently still cannot resurrect the v1 bug.
  const harness = createHarness();

  harness.append('command/run', { commandId: 'cmd-a', name: 'kb', args: ' on', source: { kind: 'user' } });
  harness.append('command/done', { commandId: 'cmd-a', kind: 'success', text: '知识库已开启' });
  const settledByOn = harness.state().settledSeq;
  assert.equal(harness.state().enabled, true);

  harness.append('command/run', { commandId: 'cmd-b', name: 'kb', args: ' index', source: { kind: 'user' } });
  harness.append('command/done', { commandId: 'cmd-b', kind: 'success', text: '本次处理 120 个文档' });
  assert.equal(harness.state().enabled, true, 'index 的成功 settle 不得移动开关');
  assert.equal(harness.state().settledSeq, settledByOn, 'settledSeq 仍停在上一次真正的开关决策');
  assert.deepEqual(harness.state().pending, {}, 'settle 之后 pending 必须清空');

  // Positive control: on the very same path `off` does move the switch, so the two
  // assertions above are not "nothing ever happens here".
  harness.append('command/run', { commandId: 'cmd-c', name: 'kb', args: ' off', source: { kind: 'user' } });
  harness.append('command/done', { commandId: 'cmd-c', kind: 'success', text: '知识库已关闭' });
  assert.equal(harness.state().enabled, false);
  assert.ok(harness.state().settledSeq > settledByOn);
});

test('v2 规则被版本化：rulesVersion 1 的旧行被丢弃，同一行标成 2 就通过', () => {
  const harness = createHarness();
  const row = { enabled: false, pending: {}, rulesVersion: 1, settledSeq: 3, inheritedEventCount: 0 };

  // A v1 row may record "off" whose cause was an index run, so it cannot be trusted
  // and is rejected; the kernel then folds the key from `init` again, replaying every
  // historical /kb on|off. Forgetting a toggle would be the unsafe direction.
  assert.throws(
    () => harness.projection.stateSchema.parse(row),
    (error) => error instanceof KbStateError && error.code === 'kb-state-invalid',
  );
  assert.equal(KB_RULES_VERSION, 2, 'the v1 bug is only fixed if the rules revision moved');

  // The same row under the current revision parses, which proves the refusal above is
  // about the rules version and not about some other field.
  const accepted = harness.projection.stateSchema.parse({ ...row, rulesVersion: 2 });
  assert.equal(accepted.enabled, false);
});

test('on → index → off：中间那次 index 不改变最终结果', async () => {
  const harness = createHarness();
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
    index: async () => ({ kind: 'success', text: '本次处理 50 个文档' }),
  });

  await harness.execute('/kb on');
  assert.equal(harness.read().enabled, true);

  const indexed = await harness.execute('/kb index');
  assert.equal(indexed.kind, 'success');
  assert.equal(harness.read().enabled, true, 'index 既不开也不关');

  await harness.execute('/kb off');
  assert.equal(harness.read().enabled, false, '最后那次 off 才是最终值');
  assert.equal(harness.read().pending, false);
});

test('未接 index 处理器时 `/kb index` 报“未接线”，开关保持原值', async () => {
  const harness = createHarness();
  // No `index`: this Host has no crawl at all.
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
  });
  await harness.execute('/kb on');

  const unwired = await harness.execute('/kb index');
  assert.equal(unwired.kind, 'error', '没爬过就不能报成功：那会让人以为索引已经填好');
  assert.ok(unwired.text.startsWith('/kb index 未接线：'),
    `文本必须说明这台 Host 没有爬取能力，实际：${unwired.text}`);
  assert.equal(harness.read().enabled, true, '未接线也不得移动开关');

  // The other direction too: an unwired verb must not be readable as "turned on" when
  // the switch was never on.
  const closed = createHarness();
  await installKbCommand({
    ctx: closed.ctx,
    projectionHandle: closed.projectionHandle,
    flush: async () => true,
  });
  const stillClosed = await closed.execute('/kb index');
  assert.equal(stillClosed.kind, 'error');
  assert.equal(closed.read().enabled, false);
});

test('index 处理器抛错：文本只带稳定 code，消息里的路径不进入文本，开关不变', async () => {
  const harness = createHarness();
  const leak = 'C:\\Users\\someone\\云空间\\薪资表.xlsx';
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => true,
    index: async () => {
      const error = new Error(`crawl failed: ${leak}`);
      error.code = 'KB_INGEST_CRAWLER_UNAVAILABLE';
      throw error;
    },
  });
  await harness.execute('/kb on');

  const failed = await harness.execute('/kb index');
  assert.equal(failed.kind, 'error');
  assert.ok(failed.text.startsWith('/kb index 执行失败：'), `实际：${failed.text}`);
  assert.ok(failed.text.includes('KB_INGEST_CRAWLER_UNAVAILABLE'), '稳定 code 必须出现在文本里，否则没法排查');
  // A provider message can carry a path or a file name; the switch quotes the code
  // and nothing else, so a failed crawl cannot become a corpus disclosure.
  assert.equal(failed.text.includes('薪资表'), false, '处理器消息里的文件名不得转给用户');
  assert.equal(failed.text.includes(leak), false);
  assert.equal(harness.read().enabled, true, '抓取失败不是“关闭知识库”');

  // Anything that is not a stable code collapses to UNKNOWN: an arbitrary string is
  // neither loggable nor safe to echo.
  for (const thrown of [
    () => { throw new Error('boom'); },
    () => { const error = new Error('boom'); error.code = 'kb lowercase'; throw error; },
  ]) {
    const unknown = createHarness();
    await installKbCommand({
      ctx: unknown.ctx,
      projectionHandle: unknown.projectionHandle,
      flush: async () => true,
      index: async () => thrown(),
    });
    const result = await unknown.execute('/kb index');
    assert.equal(result.kind, 'error');
    assert.equal(result.text, '/kb index 执行失败：UNKNOWN');
  }
});

test('index 处理器返回非法形状：报“不可用”，绝不当成成功', async () => {
  const cases = [
    ['kind 不认识', async () => ({ kind: 'weird', text: '看起来成功了' })],
    ['success 但没有 text', async () => ({ kind: 'success' })],
    ['text 不是字符串', async () => ({ kind: 'success', text: 42 })],
    ['返回 undefined', async () => undefined],
  ];
  for (const [label, index] of cases) {
    const harness = createHarness();
    await installKbCommand({
      ctx: harness.ctx,
      projectionHandle: harness.projectionHandle,
      flush: async () => true,
      index,
    });
    const result = await harness.execute('/kb index');
    assert.equal(result.kind, 'error', `${label}：必须是 error，不能把不认识的结果当成功`);
    assert.ok(result.text.includes('不可用的结果'), `${label}：实际文本 ${result.text}`);
    assert.equal(harness.read().enabled, false, `${label}：不得移动开关`);
  }

  // Positive control: a well-formed `error` result passes through untouched, so the
  // rule above refuses *shapes* rather than all processors that fail.
  const passthrough = createHarness();
  await installKbCommand({
    ctx: passthrough.ctx,
    projectionHandle: passthrough.projectionHandle,
    flush: async () => true,
    index: async () => ({ kind: 'error', text: '处理器说自己失败了' }),
  });
  const passed = await passthrough.execute('/kb index');
  assert.equal(passed.kind, 'error');
  assert.equal(passed.text, '处理器说自己失败了');
});

test('index 成功不推进 settledSeq：durability 仍按上一次开关 settle，也不会再触发一次 flush', async () => {
  const harness = createHarness();
  let flushes = 0;
  await installKbCommand({
    ctx: harness.ctx,
    projectionHandle: harness.projectionHandle,
    flush: async () => {
      flushes += 1;
      return true;
    },
    index: async () => ({ kind: 'success', text: '本次处理 120 个文档' }),
  });

  await harness.execute('/kb on');
  await settle();
  const afterOn = harness.state();
  assert.equal(harness.read().durability, 'confirmed', 'on 的 settle 已被 flush 确认');
  assert.equal(flushes, 1);

  await harness.execute('/kb index');
  await settle();
  // Measured, not assumed: the fold deliberately leaves `settledSeq` on the last
  // settle that decided the switch, so the durability witness keeps reporting the
  // durability of *that* settle. If it advanced, an unrelated command would be able
  // to degrade a confirmed switch to `unconfirmed`.
  assert.equal(harness.state().settledSeq, afterOn.settledSeq, 'index 不推进 settledSeq');
  assert.equal(flushes, 1, 'index 不移动开关，就没有需要新确认的 settle');
  assert.equal(harness.read().durability, 'confirmed',
    '一次与开关无关的命令，不能把已确认的开关降级成 unconfirmed');

  // `off` really does decide the switch, so it earns its own flush.
  await harness.execute('/kb off');
  await settle();
  assert.ok(harness.state().settledSeq > afterOn.settledSeq);
  assert.equal(flushes, 2);
  assert.equal(harness.read().durability, 'confirmed');
});
