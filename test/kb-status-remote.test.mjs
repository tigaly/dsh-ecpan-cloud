import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';

import { installEcpanCloud } from '../src/index.mjs';
import { ECPAN_CLOUD_REMOTE_METHODS, createKbStatusReader } from '../src/remote.mjs';
import { createKbProjection, installKbCommand } from '../src/kb/state.mjs';
import { TYPERT_REMOTE } from '../src/client/remote-contribution.mjs';
import { createFakeClient, removeDir, tempDir } from './helpers.mjs';

/**
 * `kbStatus` is the read face of the `/kb` switch, so these cases are built the
 * way the running Host builds the switch: a **real** projection fold over
 * `command/run` … `command/done` and the real durability witness from
 * `installKbCommand`. Only the Session, the Agent and the Grant facade are
 * doubles.
 *
 * The alternative — a fake `stateOf` that returns `{ enabled: true }` by fiat —
 * would pass even if `kbStatus` stopped consulting the projection at all, and it
 * could never produce `durability: 'confirmed'`, which is a *witness* recorded by
 * a successful `flush()`, not a field a caller may set.
 */

const SESSION_ID = 'session-kb-status';

/** One Session log, its projection unit, and the Agent that owns them. */
function createSwitch() {
  const projection = createKbProjection();
  const header = Object.freeze({ id: SESSION_ID, version: 1, createdAt: 0, isSeeded: false });
  let state = projection.init(header, 0);
  let seq = 0;
  let commands = 0;
  const listeners = new Set();
  const session = Object.freeze({ id: SESSION_ID, header, inheritedEventCount: 0 });
  const projectionHandle = {
    stateOf(target) {
      if (target !== session) throw new Error('the projection handle was asked about another Session');
      return state;
    },
  };
  const ctx = {
    commands: { register: () => () => undefined },
    on(name, listener) {
      if (name !== 'session/event') return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  /** Commit one event: fold it into the cell first, then notify listeners. */
  function commit(type, data) {
    const event = Object.freeze({ type, seq: seq++, time: 0, data: Object.freeze({ ...data }) });
    state = projection.apply(state, event);
    for (const listener of [...listeners]) listener(session, event);
    return event;
  }

  /** `command/run` only: the run whose settle never lands. */
  function start(rawInput) {
    commands += 1;
    commit('command/run', { commandId: `cmd-${commands}`, name: 'kb', args: rawInput });
    return `cmd-${commands}`;
  }

  /** `command/run` + a successful `command/done`, exactly as `/kb on` writes them. */
  function toggle(rawInput) {
    const commandId = start(rawInput);
    commit('command/done', { commandId, kind: 'success' });
  }

  return {
    agent: Object.freeze({ id: SESSION_ID, session }),
    projectionHandle,
    session,
    ctx,
    start,
    toggle,
    /** Register the `/kb` handler *and* the flush witness the durability field reports. */
    durability: () => installKbCommand({ ctx, projectionHandle, flush: async () => true }),
  };
}

/** Let the witness' async `flush()` land before the next read. */
function settle() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/**
 * Two enabled knowledge Grants authorizing two distinct roots, one root repeated
 * across Grants, one disabled Grant and one Grant without `knowledge.read`.
 * `roots` must therefore be 2, not 5.
 */
const GRANTS = {
  list: () => [
    {
      enabled: true,
      scopes: ['knowledge.read', 'drive.read'],
      resources: [
        { kind: 'group-space', groupId: '101', dirId: '202' },
        { kind: 'drive-root', parentId: '-2', recursive: true },
      ],
    },
    {
      enabled: true,
      scopes: ['knowledge.read'],
      resources: [{ kind: 'drive-root', parentId: '-2', recursive: true }],
    },
    {
      enabled: false,
      scopes: ['knowledge.read'],
      resources: [{ kind: 'group-space', groupId: '303', dirId: '404' }],
    },
    {
      enabled: true,
      scopes: ['drive.read'],
      resources: [{ kind: 'drive-root', parentId: '-9', recursive: false }],
    },
  ],
};

function readerFor(projectionHandle, { grants = GRANTS, agentResolver } = {}) {
  return createKbStatusReader({ projectionHandle, grants, agentResolver });
}

/**
 * The wire contract of the endpoint, asserted once instead of assumed.
 *
 * A Host parameter literally named `agent` is a Typert *lookup* parameter: the
 * Gateway derives the descriptor from the method signature, matches it against
 * the kernel's `agent` lookup (wire `agentId`), and the Client declaration must
 * name the same wire field or every browser call is rejected as an unexpected
 * argument.
 */
function assertWireContract() {
  assert.ok(ECPAN_CLOUD_REMOTE_METHODS.includes('kbStatus'), 'Host Remote marker list must carry kbStatus');
  const descriptor = [...TYPERT_REMOTE.descriptors].find((entry) => entry.method === 'kbStatus');
  assert.ok(descriptor, 'the Client Remote contribution must declare kbStatus');
  assert.equal(descriptor.namespace, 'ecpanCloud');
  assert.equal(descriptor.invocation.kind, 'direct');
  assert.deepEqual(
    descriptor.parameters.map(({ name, wire, source, lookup }) => ({ name, wire, source, lookup })),
    [{ name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent' }],
  );
  const parse = descriptor.result.create();
  assert.deepEqual(parse.parse({ enabled: true, durability: 'confirmed', pending: false, roots: 2 }),
    { enabled: true, durability: 'confirmed', pending: false, roots: 2 });
  assert.equal(parse.parse({ enabled: false, durability: 'unconfirmed', pending: false, roots: 0, unready: true }).unready, true,
    'the degraded reading must survive the Client codec');
  assert.throws(() => parse.parse({ enabled: true, durability: 'maybe', pending: false, roots: 0 }),
    'durability is a two-value witness, not free text');
}

test('开启态：投影 stateOf 返回 { enabled: true } 时 kbStatus 返回 enabled:true 且 durability:confirmed', async (t) => {
  assertWireContract();

  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();

  assert.deepEqual(readerFor(toggled.projectionHandle)(toggled.agent), {
    enabled: true, durability: 'confirmed', pending: false, roots: 2,
  });
  assert.equal(toggled.session.id, SESSION_ID, 'the Agent still names its own Session');

  // The same reading through the published Host service: `options.kb.projectionHandle`
  // must reach the Remote factory and the method must exist on the service, otherwise
  // the pill can never leave `unknown`.
  const dir = await tempDir('kb-status-remote-');
  const ctx = new Context();
  t.after(async () => { await ctx.fiber.dispose(); await removeDir(dir); });
  ctx.provide('ecpanClient', createFakeClient({ bots: [] }));
  const installed = await installEcpanCloud(ctx, {
    config: { dataDir: dir, watchConnection: false },
    kb: { projectionHandle: toggled.projectionHandle },
  });
  assert.equal(installed.remoteMounted, true);
  assert.equal(typeof ctx.ecpanCloud.kbStatus, 'function');
  // `roots` here comes from the real (empty) Grant store, not the fake facade.
  assert.deepEqual(await ctx.ecpanCloud.kbStatus(toggled.agent), {
    enabled: true, durability: 'confirmed', pending: false, roots: 0,
  });
});

test('关闭态：{ enabled: false } 时 kbStatus 返回 enabled:false', async () => {
  const toggled = createSwitch();
  await toggled.durability();
  toggled.toggle(' on');
  await settle();
  toggled.toggle(' off');
  await settle();

  const status = readerFor(toggled.projectionHandle)(toggled.agent);
  assert.equal(status.enabled, false);
  assert.equal(status.durability, 'confirmed', '/kb off 的 done 已落盘');
  assert.equal(status.pending, false);
  assert.equal(status.roots, 2);
  assert.equal(status.unready, undefined, 'a readable switch is never reported as unready');

  // A Grant facade that throws degrades `roots` to 0 — it must not fail the read.
  const degraded = readerFor(toggled.projectionHandle, {
    grants: { list() { throw new Error('grant store is offline'); } },
  })(toggled.agent);
  assert.equal(degraded.enabled, false);
  assert.equal(degraded.roots, 0);
  assert.equal(degraded.unready, undefined);
});

test('pending:true（有 run 无 done）时 durability:unconfirmed 且 pending:true', async () => {
  const toggled = createSwitch();
  await toggled.durability();
  toggled.start(' on');

  const status = readerFor(toggled.projectionHandle)(toggled.agent);
  assert.equal(status.pending, true);
  assert.equal(status.durability, 'unconfirmed', '没有 done 就没有可确认的 settledSeq');
  assert.equal(status.enabled, false, '未落地的切换不得显示为已开启');
});

test('未就绪降级：projectionHandle 为 undefined 时返回 unready:true 且不抛', async () => {
  const agent = { id: 'agent-1', session: { id: SESSION_ID } };
  const reader = readerFor(undefined);

  assert.doesNotThrow(() => reader(agent));
  assert.deepEqual(reader(agent), {
    enabled: false, durability: 'unconfirmed', pending: false, roots: 0, unready: true,
  });

  // A lazy getter that has not seen the registration yet is the same answer.
  const lazy = readerFor(() => { throw new Error('the projection is not registered yet'); });
  assert.equal(lazy(agent).unready, true);
  assert.equal(lazy({}).unready, true, 'an Agent without a Session is unready, not an error');

  // A handle whose state this unit cannot read is also unready.
  const unreadable = readerFor({ stateOf: () => ({ nope: true }) });
  assert.doesNotThrow(() => unreadable(agent));
  assert.equal(unreadable(agent).unready, true);
});
