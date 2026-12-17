import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Test helpers.
 *
 * Temporary state goes to the isolated volume when it exists (`N:\`), because the
 * project rule is that no test may grow the system drive. `ECPAN_CLOUD_TEST_DIR`
 * overrides the base directory explicitly.
 */
const BASE = process.env.ECPAN_CLOUD_TEST_DIR
  ?? (existsSync('N:\\') ? 'N:\\dsh-ecpan-cloud-test' : join(tmpdir(), 'dsh-ecpan-cloud-test'));

export async function tempDir(prefix = 'case-') {
  await mkdir(BASE, { recursive: true });
  return mkdtemp(join(BASE, prefix));
}

export async function removeDir(path) {
  if (typeof path === 'string' && path) await rm(path, { recursive: true, force: true });
}

export function uuid() {
  return randomUUID();
}

/** A call context for the Service track. */
export function serviceCall(grantId, overrides = {}) {
  return {
    auth: { kind: 'service', callerId: overrides.callerId ?? 'iface:test', grantId },
    requestId: overrides.requestId ?? uuid(),
    reason: overrides.reason ?? 'unit test',
    ...(overrides.extra ?? {}),
  };
}

/** A call context for the (unserved) IM Turn track. */
export function imTurnCall(overrides = {}) {
  return {
    auth: { kind: 'im-turn', callerId: overrides.callerId ?? 'iface:test', promptRpcId: 'rpc-1', turn: 3 },
    requestId: overrides.requestId ?? uuid(),
    reason: overrides.reason ?? 'unit test',
    sessionId: overrides.sessionId ?? 'session-1',
  };
}

function recordForbiddenCalls(sink) {
  return {
    connect: () => { sink.push('connect'); throw new Error('connect must not be called'); },
    start: () => { sink.push('start'); throw new Error('start must not be called'); },
    stop: () => { sink.push('stop'); throw new Error('stop must not be called'); },
    close: () => { sink.push('close'); throw new Error('close must not be called'); },
    onMessage: () => { sink.push('onMessage'); throw new Error('onMessage must not be called'); },
    addBinding: () => { sink.push('addBinding'); throw new Error('addBinding must not be called'); },
  };
}

/**
 * A fake `ctx.ecpanClient`.
 *
 * It records every call it receives and keeps "lifecycle" members that must never
 * be touched. A test can therefore assert both directions: the plugin used
 * `list/get/status/subscribe`, and it never tried to open, bind or close anything.
 */
export function createFakeClient({ bots = [] } = {}) {
  const calls = [];
  const forbidden = [];
  const listeners = new Map();
  const state = { bots: bots.map((bot) => ({ ...bot })) };

  const client = {
    contractVersion: 1,
    list() {
      calls.push('list');
      return state.bots.filter((bot) => bot.listed !== false).map((bot) => ({
        botId: bot.botId,
        satoriId: bot.satoriId,
        status: { ready: bot.ready !== false, connectionState: 'connected', lastError: null },
      }));
    },
    get(botId) {
      calls.push(`get:${botId}`);
      const bot = state.bots.find((candidate) => candidate.botId === botId && candidate.listed !== false);
      if (!bot) return null;
      return {
        botId: bot.botId,
        satoriId: bot.satoriId,
        identity: bot.identity ? { ...bot.identity } : null,
        status: { ready: bot.ready !== false, connectionState: 'connected', lastError: null },
        channel: bot.channel ?? null,
      };
    },
    status() {
      calls.push('status');
      const listed = state.bots.filter((bot) => bot.listed !== false);
      return {
        contractVersion: 1,
        count: listed.length,
        ready: listed.filter((bot) => bot.ready !== false).length,
        bots: listed.map((bot) => ({
          botId: bot.botId,
          satoriId: bot.satoriId,
          ready: bot.ready !== false,
          connectionState: 'connected',
        })),
      };
    },
    subscribe(botId, listener) {
      calls.push(`subscribe:${botId}`);
      const bot = state.bots.find((candidate) => candidate.botId === botId);
      if (!bot) throw new Error(`unknown bot ${botId}`);
      const set = listeners.get(botId) ?? new Set();
      set.add(listener);
      listeners.set(botId, set);
      return () => {
        calls.push(`unsubscribe:${botId}`);
        set.delete(listener);
      };
    },
    ...recordForbiddenCalls(forbidden),
    // Test control surface.
    calls,
    forbidden,
    state,
    setBot(botId, patch) {
      const bot = state.bots.find((candidate) => candidate.botId === botId);
      if (!bot) throw new Error(`unknown bot ${botId}`);
      Object.assign(bot, patch);
    },
    emit(botId, message) {
      for (const listener of listeners.get(botId) ?? []) listener(message);
    },
  };
  return client;
}

/** A fake `ctx.ecpanClient` channel (the restricted proxy's real target). */
export function createFakeChannel({
  accountId = 'u-account-a',
  displayName = 'Account A',
  identitySequence = null,
  users = [],
  profiles = {},
} = {}) {
  const forbidden = [];
  const calls = [];
  let readIdentityCount = 0;
  return {
    calls,
    forbidden,
    readIdentity: async () => {
      calls.push('readIdentity');
      if (Array.isArray(identitySequence)) {
        const value = identitySequence[Math.min(readIdentityCount, identitySequence.length - 1)];
        readIdentityCount += 1;
        return { accountId: value, displayName };
      }
      return { accountId, displayName };
    },
    isSupported: async () => true,
    searchUsers: async (keyword) => {
      calls.push(`searchUsers:${keyword}`);
      return { users: users.filter((user) => !keyword || String(user.name).includes(keyword)), hasMore: false };
    },
    userInfo: async (uid) => {
      calls.push(`userInfo:${uid}`);
      return profiles[uid] ?? null;
    },
    searchGroups: async () => ({ groups: [], hasMore: false }),
    groupInfo: async () => null,
    findSession: async () => null,
    getSessionList: async () => ({ sessions: [] }),
    getMessageList: async () => ({ messages: [] }),
    sendText: async () => ({ sent: true }),
    sendImage: async () => ({ sent: true }),
    sendFile: async () => ({ sent: true }),
    readPageResource: async () => ({ bytes: 0 }),
    downloadFile: async () => ({ bytes: 0 }),
    ...recordForbiddenCalls(forbidden),
  };
}

/** A fake `ctx.ecpanCloudTransport`. */
export function createFakeTransport({ drivePages = {}, groupDirs = {} } = {}) {
  const calls = [];
  return {
    calls,
    drive: {
      list: async ({ parentId, page = 1, pageSize = 50 }) => {
        calls.push({ op: 'drive.list', parentId: String(parentId), page });
        const pages = drivePages[String(parentId)] ?? [];
        const full = pages[page - 1] ?? [];
        // A provider that honours `pageSize` is the interesting case: the scanner
        // must notice that it received fewer items than the folder holds.
        const items = full.slice(0, pageSize);
        const complete = pages.length === 0 ? true : page >= pages.length && items.length === full.length;
        return {
          items,
          complete,
          nextPage: complete ? null : page + 1,
        };
      },
    },
    groups: {
      list: async ({ groupId, dirId }) => {
        calls.push({ op: 'groups.list', groupId: String(groupId), dirId: String(dirId) });
        // The provider takes the bare group id; the fixtures accept either spelling.
        return { items: groupDirs[`${groupId}:${dirId}`] ?? groupDirs[`g${groupId}:${dirId}`] ?? [] };
      },
    },
  };
}

/** A Cordis-like context good enough for `installEcpanCloud`. */
export function createFakeCtx({ services = {} } = {}) {
  const provided = new Map(Object.entries(services));
  const effects = [];
  const warnings = [];
  const infos = [];
  return {
    provided,
    effects,
    warnings,
    infos,
    get(name) { return provided.get(name); },
    provide(name, value) { provided.set(name, value); },
    effect(factory, label) {
      effects.push({ disposer: factory(), label });
    },
    logger: {
      warn: (...args) => { warnings.push(args); },
      info: (...args) => { infos.push(args); },
      error: (...args) => { warnings.push(args); },
    },
  };
}

/** Run every registered Cordis disposer (teardown path). */
export async function disposeCtx(ctx) {
  for (const { disposer } of [...ctx.effects].reverse()) {
    if (typeof disposer === 'function') await disposer();
  }
  ctx.effects.length = 0;
}
