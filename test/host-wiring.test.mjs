import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  KB_CITATION_PARSER_VERSION,
  KB_DOCUMENT_ADDRESS_LIMIT,
  installEcpanCloud,
  installKbTools,
} from '../src/index.mjs';
import { decodeCitation } from '../src/kb/citation.mjs';
import { KB_PARSER_VERSION } from '../src/kb/index-store.mjs';
import { KB_DISABLED, KB_TOOL_NAMES } from '../src/kb/tools.mjs';
import { KB_READ_LATEST_UNAVAILABLE } from '../src/kb/tools-impl.mjs';
import { tempDir } from './helpers.mjs';

/**
 * The Host wiring of the knowledge tools (`src/index.mjs`).
 *
 * `kb-tools.test.mjs` pins what the switch *decides* and `kb-tools-impl.test.mjs`
 * pins what a body *answers*; neither can see the three connections that decide
 * whether a model ever reaches either of them:
 *
 * 1. `ctx.tools.register` — without it the model is offered no `kb_search` /
 *    `kb_read` schema at all (`grep tools.register src/index.mjs` was 0);
 * 2. the injected `readLatest` — without it `kb_read({documentId})` throws
 *    `KB_READ_LATEST_UNAVAILABLE` on every call;
 * 3. `mintKnowledgeCitation` — without a production caller no hit ever carries a
 *    `citationId`, so the UI's precise reference is dead (`mint = 0` in `lib/`).
 *
 * The fakes are at the *seam the Host owns*: a Cordis-like context and the cloud
 * facade. Everything between them — the fan-out over Grants, the local group
 * filter, the mint, the presentation split, the gate — is the real code.
 */

const SECRET = 'host-wiring-test-secret-0123456789abcdef';
const ROOT_ID = 'group-disk-750780-dir-root';

/** A tool registry double: the one surface `installKbTools` asks the Host for. */
function createFakeToolRegistry() {
  const registered = new Map();
  const order = [];
  return {
    registered,
    order,
    register(definition) {
      if (registered.has(definition.name)) throw new Error(`duplicate registration: ${definition.name}`);
      registered.set(definition.name, definition);
      order.push(definition.name);
      return () => {
        registered.delete(definition.name);
      };
    },
  };
}

/** An Agent-scoped tool registry double (`restrict` + `guard`, the gate's pair). */
function createFakeAgentTools() {
  const calls = { restrict: [], guard: [] };
  let restrictions = 0;
  let guards = 0;
  return {
    calls,
    counts: () => ({ restrict: restrictions, guard: guards }),
    restrict(filter) {
      calls.restrict.push(filter);
      restrictions += 1;
      return () => { restrictions -= 1; };
    },
    guard(guard) {
      calls.guard.push(guard);
      guards += 1;
      return () => { guards -= 1; };
    },
  };
}

/**
 * A Cordis-like context: tool registry, agent registry, Session projection, an
 * event table and a logger, which is exactly the surface the install touches.
 */
function createFakeHost({ enabled = false, spaces = [], agents = [], lookupOnly = false } = {}) {
  const services = new Map();
  const listeners = new Map();
  const effects = [];
  const logs = [];
  const state = { enabled: enabled === true, spaces: [...spaces] };
  const tools = createFakeToolRegistry();
  /**
   * The command registry double: `/kb` is registered here or nowhere. Before this
   * existed the install never called `installKbCommand` at all, so the pill's click
   * (`remote.commands.execute(…, '/kb on')`) and every typed `/kb on` landed on a
   * command that did not exist — a switch with a projection but no way to move it.
   */
  const commands = {
    registered: new Map(),
    register(definition) {
      if (commands.registered.has(definition.name)) {
        throw new Error(`duplicate command registration: ${definition.name}`);
      }
      commands.registered.set(definition.name, definition);
      return () => { commands.registered.delete(definition.name); };
    },
  };
  const projection = {
    stateOf: () => ({
      enabled: state.enabled,
      // The scope travels with the switch (see `kb/state.mjs`): the tool bodies narrow
      // the search by this array, which is why the double carries it.
      spaces: [...state.spaces],
      rulesVersion: 3,
      settledSeq: 0,
      pending: {},
    }),
  };
  const ctx = {
    services,
    tools,
    commands,
    logs,
    listeners,
    state,
    projection,
    effects,
    get(name) { return services.get(name); },
    provide(name, value) { services.set(name, value); },
    effect(factory, label) { effects.push({ disposer: factory(), label }); },
    logger: {
      warn: (...args) => { logs.push(args); },
      info: (...args) => { logs.push(args); },
      error: (...args) => { logs.push(args); },
    },
    agents: { list: () => [...agents] },
    sessionProjections: {
      async register() {
        return {
          stateOf: projection.stateOf,
          async dispose() { services.set('kb-projection-disposed', true); },
        };
      },
    },
    on(eventName, listener, options) {
      const bucket = listeners.get(eventName) ?? [];
      bucket.push({ listener, options });
      listeners.set(eventName, bucket);
      return () => {
        const at = bucket.findIndex((entry) => entry.listener === listener);
        if (at !== -1) bucket.splice(at, 1);
      };
    },
    emit(eventName, ...args) {
      for (const { listener } of [...(listeners.get(eventName) ?? [])]) listener(...args);
    },
    listenerCount(eventName) { return (listeners.get(eventName) ?? []).length; },
  };
  /**
   * `lookupOnly` reproduces the real Host: this plugin declares `inject = []`, so
   * `ctx.tools` / `ctx.commands` are **not readable properties** — the services are
   * reachable only through `ctx.get(name)`. Without this mode every wiring test was
   * green against a double that exposed them directly, which is how the knowledge
   * tools and the `/kb` command came to be missing in production while `npm test`
   * stayed green.
   */
  if (lookupOnly) {
    services.set('tools', tools);
    services.set('commands', commands);
    delete ctx.tools;
    delete ctx.commands;
  }
  return ctx;
}

function groupDiskGrant(overrides = {}) {
  return {
    grantId: 'grant-disk',
    callerId: 'iface:test',
    providerId: 'bot-1',
    accountEpoch: 7,
    enabled: true,
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-disk', groupId: '750780', dirId: 'dir-root' }],
    ...overrides,
  };
}

/** One provider hit as `knowledge.search` publishes it (`cloud/knowledge.mjs`). */
function providerHit(overrides = {}) {
  return {
    rootId: ROOT_ID,
    kind: 'group-disk',
    appFileId: '9001',
    fileId: '9001',
    parentId: null,
    dirId: 'dir-sub',
    groupId: '750780',
    rootUsn: null,
    fileType: 2,
    diskType: 2,
    version: 3,
    fileName: '周报.md',
    fileSize: 120,
    fileMd5: 'd41d8cd98f00b204e9800998ecf8427e',
    parentPath: '群组空间/研发/周报.md',
    ...overrides,
  };
}

/** A cloud facade double: every call is recorded, nothing reaches a provider. */
function createFakeService({ grants = [groupDiskGrant()], hits = [providerHit()], read } = {}) {
  const calls = { search: [], read: [], account: 0 };
  return {
    calls,
    grants: {
      list: () => [...grants],
      get: (grantId) => grants.find((grant) => grant.grantId === grantId) ?? null,
    },
    async account() {
      calls.account += 1;
      return { cloudSubject: 'user-1' };
    },
    knowledge: {
      async search(call, input) {
        calls.search.push({ call, input });
        return {
          data: { items: hits.map((hit) => ({ ...hit })), roots: [{ rootId: ROOT_ID }] },
          coverage: { complete: 'unknown', scannedCount: hits.length },
        };
      },
      async read(call, input) {
        calls.read.push({ call, input });
        if (typeof read === 'function') return read(call, input);
        return { data: {} };
      },
    },
  };
}

function agentFor(id = 'session-1') {
  const tools = createFakeAgentTools();
  const session = { id };
  return { agent: { id, session, ctx: { tools } }, tools, session };
}

const EXEC = { agent: agentFor().agent };

/** The body an Agent-scoped tool call runs as: an Agent that exposes its Session. */
function execWith(agent) {
  return { agent };
}

test('R12: both tools are really registered, and the install disposer removes them again', async () => {
  const dataDir = await tempDir('host-wiring-install-');
  const ctx = createFakeHost({ enabled: false });

  const installed = await installEcpanCloud(ctx, { config: { dataDir }, remote: false });

  // The registration is the whole point of R12: before the wiring the registry
  // received nothing and the model was offered no knowledge schema at all.
  assert.deepEqual(ctx.tools.order, [...KB_TOOL_NAMES]);
  assert.deepEqual([...ctx.tools.registered.keys()], [...KB_TOOL_NAMES]);
  assert.equal(installed.kbTools.registered, true);

  for (const definitionName of KB_TOOL_NAMES) {
    const definition = ctx.tools.registered.get(definitionName);
    assert.equal(typeof definition.output.render, 'function', `${definitionName} declares render()`);
    assert.equal(typeof definition.output.presentationMeta, 'function',
      `${definitionName} declares the presentation hook the card reads`);
    assert.equal(definition.parameters.type, 'object');
  }

  // The gate reached the sources it must follow, and `close()` released it.
  assert.equal(ctx.listenerCount('agent/created'), 1);
  assert.equal(ctx.listenerCount('agent/disposed'), 1);
  assert.equal(ctx.listenerCount('session/event'), 1);

  await installed.close();
  assert.deepEqual([...ctx.tools.registered.keys()], [], 'the disposer must unregister both tools');
  assert.equal(ctx.listenerCount('agent/created'), 0);
  assert.equal(ctx.listenerCount('session/event'), 0);

  // The parser version repeated in this module must be the one the index layer
  // really uses, or a minted citation would name a parser nobody ran.
  assert.equal(KB_CITATION_PARSER_VERSION, KB_PARSER_VERSION);
});

test('R12b: a Host that exposes no `ctx.tools`/`ctx.commands` property still registers both', async () => {
  // The production shape, not a convenience double: services are reachable only
  // through `ctx.get`. Before the resolver existed this install answered
  // `tools-unavailable` (no `kb_search` / `kb_read` schema for the model at all) and
  // threw on `ctx.commands.register` (so `/kb on` was never a command).
  const dataDir = await tempDir('host-wiring-lookup-');
  const ctx = createFakeHost({ enabled: false, lookupOnly: true });
  assert.equal(ctx.tools, undefined, 'the double must really hide the property');
  assert.equal(ctx.commands, undefined, 'the double must really hide the property');

  const installed = await installEcpanCloud(ctx, {
    config: { dataDir, citationSecret: SECRET },
    remote: false,
  });

  assert.equal(installed.kbTools.registered, true, 'the tool registry must be found through ctx.get');
  const registry = ctx.services.get('tools');
  assert.deepEqual([...registry.registered.keys()], [...KB_TOOL_NAMES]);
  assert.ok(ctx.services.get('commands').registered.has('kb'),
    'the command registry must be found through ctx.get');

  await installed.close();
  assert.deepEqual([...registry.registered.keys()], [], 'close must release the tools');
});

test('R1: the `/kb` command is registered, and its index verb fails by name', async () => {
  const dataDir = await tempDir('host-wiring-command-');
  const ctx = createFakeHost({ enabled: false });

  const installed = await installEcpanCloud(ctx, {
    config: { dataDir, citationSecret: SECRET },
    remote: false,
  });

  // Without this registration the pill's click and every typed `/kb on` reach an
  // unknown command: the switch has a projection and no way to move it.
  assert.ok(ctx.commands.registered.has('kb'), 'the /kb command must be registered');
  assert.equal(installed.kbCommand === null || installed.kbCommand === undefined, false);

  const definition = ctx.commands.registered.get('kb');
  assert.equal(definition.handler({ rawInput: 'on' }).kind, 'success');
  assert.equal(definition.handler({ rawInput: 'off' }).kind, 'success');
  assert.equal(definition.handler({ rawInput: 'maybe' }).kind, 'error',
    'an unknown verb must be refused, not treated as "off"');

  // `/kb index` is wired to the same crawl the tool uses. This Host has no granted
  // cloud-disk root, so the honest answer is a named failure — never a silent
  // "success" that would read as "the corpus is already indexed".
  const indexed = await definition.handler({ rawInput: 'index' });
  assert.equal(indexed.kind, 'error');
  assert.match(indexed.text, /^索引失败：KB_INDEX_ROOT_UNAVAILABLE/u);

  await installed.close();
  assert.equal(ctx.commands.registered.has('kb'), false, 'close must release the command');
});

test('R13: kb_read({documentId, mode:"latest"}) goes through the Host resolver and succeeds', async () => {
  const workDir = await tempDir('host-wiring-read-');
  const artifactPath = join(workDir, 'weekly.md');
  await writeFile(artifactPath, '# 周报\n本周进展：知识库接线打通。\n', 'utf8');

  const service = createFakeService({
    read: async () => ({
      data: {
        metadata: { fileName: '周报.md', version: 3, fileMd5: 'd41d8cd98f00b204e9800998ecf8427e' },
        parentPath: '群组空间/研发/周报.md',
        artifact: { path: artifactPath, bytes: 64 },
      },
    }),
  });
  const ctx = createFakeHost({ enabled: true });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });

  // A document id is all a model ever receives, so the read is only possible once
  // the search has handed this process the address behind that id.
  const search = ctx.tools.registered.get('kb_search');
  await search.execute({ query: '周报' }, execWith(EXEC.agent));

  const read = ctx.tools.registered.get('kb_read');
  const result = await read.execute({ documentId: '9001', mode: 'latest' }, execWith(EXEC.agent));

  assert.equal(result.documentId, '9001');
  assert.equal(result.citationId, undefined, 'a document read carries no token: the model must not hold one');
  assert.match(result.text, /知识库接线打通/u);
  assert.equal(result.title, '周报.md');
  assert.equal(result.path, '群组空间/研发/周报.md');

  const readCall = service.calls.read.at(-1);
  assert.equal(readCall.input.providerId, 'bot-1');
  assert.equal(readCall.input.rootId, ROOT_ID);
  assert.deepEqual(readCall.input.resource, {
    kind: 'group-disk-file',
    id: '9001',
    groupId: '750780',
    dirId: 'dir-sub',
    diskType: 2,
  });
  assert.equal(readCall.input.citationId, undefined,
    'mode:"latest" must re-locate the document, never present an old citation');
  assert.equal(readCall.call.auth.grantId, 'grant-disk');

  // A document this process never handed out cannot be authorized by guessing.
  await assert.rejects(
    () => read.execute({ documentId: '9999', mode: 'latest' }, execWith(EXEC.agent)),
    (error) => {
      assert.equal(error.code, KB_READ_LATEST_UNAVAILABLE);
      return true;
    },
  );

  installed.dispose();
});

test('R5: the minted citationId reaches presentationMeta and never the model-visible text', () => {
  const service = createFakeService();
  const ctx = createFakeHost({ enabled: true });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });
  const definition = ctx.tools.registered.get('kb_search');
  const args = { query: '周报' };

  return definition.execute(args, execWith(EXEC.agent)).then((value) => {
    const meta = definition.output.presentationMeta(args, value);
    assert.equal(Array.isArray(meta.hits), true);
    const [row] = meta.hits;
    assert.equal(typeof row.citationId, 'string', 'the card needs the signed handle');
    assert.match(row.href, /^\/plugins\/ecpan-kb\/open\//u);

    // The token is a real citation of *this* hit, signed with the configured key and
    // bound to the grant/provider/epoch axes the service will re-check.
    const decoded = decodeCitation({ token: row.citationId, secret: SECRET });
    assert.equal(decoded.ok, true);
    assert.equal(decoded.payload.documentId, '9001');
    assert.equal(decoded.payload.rootId, ROOT_ID);
    assert.equal(decoded.payload.kind, 'group-disk');
    assert.equal(decoded.payload.groupId, '750780');
    assert.equal(decoded.payload.dirId, 'dir-sub');
    assert.equal(decoded.payload.providerId, 'bot-1');
    assert.equal(decoded.payload.accountEpoch, 7);
    assert.equal(decoded.payload.grantId, 'grant-disk');
    assert.equal(decoded.payload.revision.md5, 'd41d8cd98f00b204e9800998ecf8427e');
    assert.equal(decoded.payload.revision.version, 3);
    assert.equal(decoded.payload.revision.parserVersion, KB_CITATION_PARSER_VERSION);

    // …and the model gets the same hit with the handle stripped: it can act on the
    // documentId, and a token in its context is a token it can be talked into repeating.
    const parts = definition.output.render(args, value);
    const text = parts.map((part) => part.text).join('\n');
    assert.equal(text.includes(row.citationId), false, 'the model-visible text must not carry the token');
    assert.equal(text.includes('/plugins/ecpan-kb/open/'), false, 'nor the card link');
    assert.equal(text.includes('9001'), true, 'the model keeps the documentId it needs for kb_read');
    assert.equal(installed.mintStatus().minted, 1);
    installed.dispose();
  });
});

test('R5: without a citation secret the search still answers, with no citationId and no throw', async () => {
  const service = createFakeService();
  const ctx = createFakeHost({ enabled: true });
  const installed = installKbTools({
    ctx,
    service,
    // No key anywhere: the UI degrades to plain text, the search must not fail.
    config: {},
    env: {},
    projectionHandle: ctx.projection,
  });
  const definition = ctx.tools.registered.get('kb_search');
  const args = { query: '周报' };

  const value = await definition.execute(args, execWith(EXEC.agent));
  assert.equal(Array.isArray(value.hits), true);
  assert.equal(value.hits.length, 1);

  const meta = definition.output.presentationMeta(args, value);
  assert.equal(meta.hits[0].citationId, undefined, 'no key means no token');
  assert.equal(meta.hits[0].href, undefined, 'and no link either: the route could not verify it');
  assert.equal(meta.hits[0].title, '周报.md', 'the card still renders the hit');

  const status = installed.mintStatus();
  assert.equal(status.minted, 0);
  assert.equal(status.skipped.KB_SECRET_MISSING, 1, 'the named reason is recorded, not swallowed');
  assert.equal(service.calls.search.length, 1);
  installed.dispose();
});

test('gate: closed refuses with KB_DISABLED, opening lifts the pair and the call runs', async () => {
  const service = createFakeService();
  const ctx = createFakeHost({ enabled: false });
  const { agent, tools, session } = agentFor('session-gated');
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });

  // `agent/created` is one of the four sources DESIGN §7.3 names; the Agent created
  // while the switch reads off must wear the restriction and the guard.
  ctx.emit('agent/created', { agent });
  assert.equal(tools.calls.restrict.length, 1);
  assert.deepEqual([...tools.calls.restrict[0].deny].sort(), [...KB_TOOL_NAMES].sort());
  assert.equal(tools.calls.guard.length, 1);

  const guard = tools.calls.guard[0];
  assert.equal(guard({ name: 'kb_search' }).info.code, KB_DISABLED);
  assert.equal(guard({ name: 'kb_read' }).info.code, KB_DISABLED);
  assert.equal(guard({ name: 'web_search' }), undefined, 'the guard owns two names only');

  // Layer 3 covers a call that arrives with a declaration captured earlier.
  const definition = ctx.tools.registered.get('kb_search');
  await assert.rejects(
    () => definition.execute({ query: '周报' }, execWith(agent)),
    (error) => {
      assert.equal(error.code, KB_DISABLED);
      return true;
    },
  );
  assert.equal(service.calls.search.length, 0, 'a closed switch must not reach the provider');

  // `command/done` carries no command name, so the gate recomputes the projection
  // instead of matching one — which is what makes `/kb on` take effect next step.
  ctx.state.enabled = true;
  ctx.emit('session/event', session, { type: 'command/done', seq: 9, data: { commandId: 'cmd-1', kind: 'success' } });
  assert.deepEqual(tools.counts(), { restrict: 0, guard: 0 }, 'opening must release both halves of the pair');

  const value = await definition.execute({ query: '周报' }, execWith(agent));
  assert.equal(value.hits.length, 1);

  installed.dispose();
  assert.deepEqual([...ctx.tools.registered.keys()], []);
});

test('scope: one search fans out over the Grants and the local filter drops another space\'s hit', async () => {
  const grantA = groupDiskGrant();
  const grantB = groupDiskGrant({
    grantId: 'grant-disk-2',
    resources: [{ kind: 'group-disk', groupId: '517025', dirId: 'dir-b' }],
  });
  const hitsByRoot = new Map([
    [ROOT_ID, [
      providerHit(),
      // A hit whose claimed group is granted nowhere: the provider ignores
      // `parentId` (`p0-search-endpoint.md` §3-Q3), so this row is exactly what a
      // scope-blind search returns — and its file name must never reach a model.
      providerHit({ appFileId: '7001', fileId: '7001', fileName: '别的空间未授权.md', groupId: '999999', dirId: 'dir-x' }),
    ]],
    ['group-disk-517025-dir-b', [
      providerHit({ rootId: 'group-disk-517025-dir-b', appFileId: '8001', fileId: '8001', groupId: '517025', dirId: 'dir-b', fileName: 'B空间.md' }),
    ]],
  ]);
  const searched = [];
  const service = {
    grants: {
      list: () => [grantA, grantB],
      get: (grantId) => [grantA, grantB].find((grant) => grant.grantId === grantId) ?? null,
    },
    async account() { return { cloudSubject: 'user-1' }; },
    knowledge: {
      async search(call, input) {
        searched.push({ grantId: call.auth.grantId, rootIds: input.rootIds });
        const items = (hitsByRoot.get(input.rootIds[0]) ?? []).map((hit) => ({ ...hit }));
        return { data: { items }, coverage: { complete: 'unknown', scannedCount: items.length } };
      },
      async read() { return { data: {} }; },
    },
  };
  const ctx = createFakeHost({ enabled: true });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });
  const definition = ctx.tools.registered.get('kb_search');
  const args = { query: '' };

  const value = await definition.execute({ query: '空间' }, execWith(EXEC.agent));
  // Two Grants, two calls: `knowledge.search` resolves exactly one Grant's roots.
  assert.deepEqual(searched.map((entry) => entry.grantId).sort(), ['grant-disk', 'grant-disk-2']);
  assert.deepEqual(value.hits.map((hit) => hit.documentId).sort(), ['8001', '9001']);
  assert.equal(value.coverage.scannedCount, 3, 'coverage counts every scanned row, including the dropped one');

  const text = definition.output.render(args, value).map((part) => part.text).join('\n');
  assert.equal(text.includes('7001'), false, 'an ungranted space\'s hit must be dropped before the model sees it');
  assert.equal(text.includes('别的空间未授权'), false, 'not even its file name');
  installed.dispose();
});

test('readLatest on a personal-drive root states the live account and the drive address', async () => {
  const workDir = await tempDir('host-wiring-drive-');
  const artifactPath = join(workDir, 'notes.txt');
  await writeFile(artifactPath, '个人盘笔记\n', 'utf8');

  const grant = {
    grantId: 'grant-drive',
    callerId: 'iface:test',
    providerId: 'bot-1',
    accountEpoch: 7,
    enabled: true,
    scopes: ['knowledge.read'],
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: true }],
  };
  const driveHit = {
    rootId: 'drive--2-recursive',
    kind: 'drive-root',
    appFileId: '5001',
    fileId: null,
    parentId: '517025',
    dirId: null,
    groupId: null,
    rootUsn: '8801',
    version: 2,
    fileName: 'notes.txt',
    fileSize: 32,
    fileMd5: '900150983cd24fb0d6963f7d28e17f72',
    parentPath: '我的文件/笔记',
  };
  const readInputs = [];
  const service = {
    // A *method*, not an arrow: `this` is what proves the installation bound the
    // facade instead of detaching `account` (which would silently resolve to null).
    cloudSubject: 'user-1',
    async account() {
      return { cloudSubject: this.cloudSubject };
    },
    grants: {
      list: () => [grant],
      get: (grantId) => (grantId === grant.grantId ? grant : null),
    },
    knowledge: {
      async search() {
        return { data: { items: [{ ...driveHit }] }, coverage: { complete: true, scannedCount: 1 } };
      },
      async read(call, input) {
        readInputs.push(input);
        return {
          data: {
            metadata: { fileName: 'notes.txt', version: 2, fileMd5: '900150983cd24fb0d6963f7d28e17f72' },
            parentPath: '我的文件/笔记',
            artifact: { path: artifactPath, bytes: 32 },
          },
        };
      },
    },
  };
  const ctx = createFakeHost({ enabled: true });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });

  const search = ctx.tools.registered.get('kb_search');
  const found = await search.execute({ query: 'notes' }, execWith(EXEC.agent));
  assert.equal(found.hits[0].documentId, '5001');
  assert.equal(typeof found.hits[0].citationId, 'string', 'a drive hit is citable too');

  const read = ctx.tools.registered.get('kb_read');
  const result = await read.execute({ documentId: '5001', mode: 'latest' }, execWith(EXEC.agent));
  assert.match(result.text, /个人盘笔记/u);

  const [input] = readInputs;
  assert.equal(input.actor, 'user-1', 'the actor is the live cloud subject, never a config value');
  assert.equal(input.rootUsn, '8801', 'a citation-free drive read must carry the creator USN');
  assert.deepEqual(input.resource, { kind: 'drive-file', id: '5001', parentId: '517025' });
  installed.dispose();
});

test('the address register is bounded: an evicted documentId fails with the same named refusal', async () => {
  const workDir = await tempDir('host-wiring-bound-');
  const artifactPath = join(workDir, 'bounded.txt');
  await writeFile(artifactPath, '边界\n', 'utf8');

  // One more hit than the register can keep, so the first one is evicted.
  const hits = Array.from({ length: KB_DOCUMENT_ADDRESS_LIMIT + 1 }, (_unused, index) => {
    const id = String(20_000 + index);
    return providerHit({ appFileId: id, fileId: id, fileName: `文件-${id}.md` });
  });
  const service = createFakeService({
    hits,
    read: async () => ({
      data: {
        metadata: { fileName: '边界.md', version: 1, fileMd5: 'd41d8cd98f00b204e9800998ecf8427e' },
        artifact: { path: artifactPath, bytes: 8 },
      },
    }),
  });
  const ctx = createFakeHost({ enabled: true });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });
  const search = ctx.tools.registered.get('kb_search');
  const found = await search.execute({ query: '文件' }, execWith(EXEC.agent));
  assert.equal(found.hits.length, 6, 'the result is still cut to `limit`; only the register is bounded slack');

  const read = ctx.tools.registered.get('kb_read');
  const evicted = hits[0].appFileId;
  await assert.rejects(
    () => read.execute({ documentId: evicted, mode: 'latest' }, execWith(EXEC.agent)),
    (error) => {
      // Evicted and never-handled-out must be one answer, or a cache miss would read
      // as "the document is gone" (or worse, resolve to a stale address).
      assert.equal(error.code, KB_READ_LATEST_UNAVAILABLE);
      return true;
    },
  );
  const kept = hits.at(-1).appFileId;
  const result = await read.execute({ documentId: kept, mode: 'latest' }, execWith(EXEC.agent));
  assert.equal(result.documentId, kept, 'the newest addresses are still resolvable');
  installed.dispose();
});

/* -------------------------------------------------------------------------- */
/* the search scope (`/kb spaces …`) — the Host half                           */
/* -------------------------------------------------------------------------- */

const SPACE_A_ROOT = 'group-disk-750780-dir-root';
const SPACE_B_ROOT = 'group-disk-517025-dir-b';

/** Two granted cloud-disk spaces, one hit shape, every call recorded. */
function twoSpaceService() {
  return createFakeService({
    grants: [
      groupDiskGrant(),
      groupDiskGrant({
        grantId: 'grant-disk-b',
        resources: [{ kind: 'group-disk', groupId: '517025', dirId: 'dir-b' }],
      }),
    ],
  });
}

test('R14: 会话范围只查选中的根，且模型无法用 rootIds 放宽它', async () => {
  const service = twoSpaceService();
  const ctx = createFakeHost({ enabled: true, spaces: [SPACE_B_ROOT] });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });

  const search = ctx.tools.registered.get('kb_search');
  await search.execute({ query: '周报' }, execWith(EXEC.agent));
  // One request, and only for the selected root: the unselected space must not be
  // asked at all (a scan is a provider call the user's scope did not authorize).
  assert.deepEqual(service.calls.search.map((entry) => entry.input.rootIds), [[SPACE_B_ROOT]]);

  // The model asking for a root outside the scope narrows to nothing; it must refuse
  // instead of silently searching that root (which would be a scope bypass).
  await assert.rejects(
    () => search.execute({ query: '周报', rootIds: [SPACE_A_ROOT] }, execWith(EXEC.agent)),
    (error) => {
      assert.equal(error.code, 'KB_SELECTION_UNAVAILABLE');
      return true;
    },
  );

  // Asking for the selected root itself is allowed and stays within the scope.
  await search.execute({ query: '周报', rootIds: [SPACE_B_ROOT] }, execWith(EXEC.agent));
  assert.deepEqual(service.calls.search.at(-1).input.rootIds, [SPACE_B_ROOT]);
  installed.dispose();
});

test('R14b: 选中的根全都不在授权内时拒绝，且绝不放宽成"查全部"', async () => {
  const service = twoSpaceService();
  const ctx = createFakeHost({ enabled: true, spaces: ['group-disk-999999'] });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });

  await assert.rejects(
    () => ctx.tools.registered.get('kb_search').execute({ query: '周报' }, execWith(EXEC.agent)),
    (error) => {
      assert.equal(error.code, 'KB_SELECTION_UNAVAILABLE');
      // 让模型能解释"为什么没结果"：只报被选中、且当前没被任何 Grant 覆盖的根。
      assert.deepEqual(error.details?.unavailableRoots, ['group-disk-999999']);
      return true;
    },
  );
  assert.deepEqual(service.calls.search, [], '不得向任何未选中的空间发请求');
  installed.dispose();
});

test('R14c: 未限定（空范围）时保持原行为：所有已授权根都会被查询', async () => {
  const service = twoSpaceService();
  const ctx = createFakeHost({ enabled: true, spaces: [] });
  const installed = installKbTools({
    ctx,
    service,
    config: { citationSecret: SECRET },
    env: {},
    projectionHandle: ctx.projection,
  });

  await ctx.tools.registered.get('kb_search').execute({ query: '周报' }, execWith(EXEC.agent));
  assert.deepEqual(service.calls.search.map((entry) => entry.input.rootIds).sort(),
    [[SPACE_A_ROOT], [SPACE_B_ROOT]].sort());
  installed.dispose();
});

test('R15: `/kb spaces` 在命令里按真实 Grant 校验；`spaces all` 永远允许', async () => {
  const dataDir = await tempDir('host-wiring-spaces-');
  const ctx = createFakeHost({ enabled: true });
  const installed = await installEcpanCloud(ctx, {
    config: { dataDir, citationSecret: SECRET },
    remote: false,
  });

  const definition = ctx.commands.registered.get('kb');
  // This Host's Grant store is empty: a root nobody granted must be refused by name.
  const refused = await definition.handler({ rawInput: 'spaces group-disk-750780-dir-root' });
  assert.equal(refused.kind, 'error');
  assert.match(refused.text, /未授权/u);

  // Clearing the scope needs no Grant: it is the absence of a constraint.
  const cleared = await definition.handler({ rawInput: 'spaces all' });
  assert.equal(cleared.kind, 'success');

  await installed.close();
});
