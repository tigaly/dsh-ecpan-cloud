import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KB_PROJECTION_KEY,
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
