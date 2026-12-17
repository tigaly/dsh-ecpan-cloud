import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { KB_OPEN_ROUTE_AUTH, KB_OPEN_ROUTE_PREFIX, registerKbOpenRoute } from '../src/kb/open-route.mjs';
import { createCitation, decodeCitation } from '../src/kb/citation.mjs';
import { removeDir, tempDir } from './helpers.mjs';

/**
 * The open route, at the seam a real Host owns.
 *
 * `kb-open.test.mjs` pins every decision `open.mjs` makes given its injections.
 * What was never tested — because it never existed — is the wiring: does the
 * registered route land in the Host's route table under a path the router can
 * match, does it carry the auth requirement, does the handler recover the token
 * from the URL, and does a deployment without a citation key stay *closed*
 * instead of registering a route nothing can verify?
 *
 * The router is faked at its one observable surface (`register`), because that is
 * the whole contract this module depends on: one route entry handed over. The
 * fake records entries and the assertions read them back the way the real router
 * matches — exact first, then longest prefix
 * (`dsh-host-webserver/lib/index.js:678-688`).
 */

const SECRET = 'open-route-test-secret-0123456789abcdef';

/** The smallest Host router double: a table, the entries, and a disposer. */
function createFakeRouter() {
  const routes = [];
  return {
    routes,
    register(route) {
      routes.push(route);
      return () => {
        const at = routes.indexOf(route);
        if (at !== -1) routes.splice(at, 1);
      };
    },
  };
}

/**
 * A cloud facade double.
 *
 * `knowledge.read` is both the authoritative re-verification and the download in
 * the real service, so this double records every call: "it was never called" is
 * the assertion that a refused click caused no provider traffic, and the recorded
 * input is the assertion that the token, the allowlist and the identity arrived as
 * the route intended.
 */
function createFakeService({ grants = new Map(), account = async () => ({ cloudSubject: 'user-1' }), read } = {}) {
  const calls = { read: [], account: 0 };
  return {
    calls,
    grants: { get: (grantId) => grants.get(grantId) },
    account: async (options) => {
      calls.account += 1;
      return account(options);
    },
    knowledge: {
      read: async (call, input) => {
        calls.read.push({ call, input });
        if (read) return read(call, input);
        return { data: { metadata: { fileName: 'hello.txt' }, artifact: { path: 'unused', bytes: 0 } } };
      },
    },
  };
}

function groupGrant(overrides = {}) {
  return {
    grantId: 'grant-1',
    callerId: 'iface:test',
    providerId: 'bot-1',
    accountEpoch: 1,
    enabled: true,
    scopes: ['knowledge.read'],
    resources: [{ kind: 'group-space', groupId: '1', dirId: 'd1' }],
    ...overrides,
  };
}

function driveGrant(overrides = {}) {
  return {
    ...groupGrant(),
    grantId: 'grant-drive',
    resources: [{ kind: 'drive-root', parentId: '-2', recursive: true }],
    ...overrides,
  };
}

/** A signed citation, minted by the real minter so the route verifies a real token. */
function mintToken({
  grantId = 'grant-1',
  rootId = 'group-1-d1',
  kind = 'group-file',
  groupId = '1',
  dirId = 'd1',
  providerId = 'bot-1',
  accountEpoch = 1,
  now,
  ttlMs,
} = {}) {
  return createCitation({
    secret: SECRET,
    ...(now === undefined ? {} : { now }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    payload: {
      documentId: 'doc-1',
      revision: { md5: '900150983cd24fb0d6963f7d28e17f72', parserVersion: 1 },
      rootId,
      kind,
      groupId,
      dirId,
      providerId,
      accountEpoch,
      grantId,
    },
  });
}

/** A well-formed token whose MAC cannot verify: the `403` path, not the `400` one. */
function forgedToken() {
  const head = Buffer.from(JSON.stringify({
    v: 1,
    iat: Date.now() - 1_000,
    exp: Date.now() + 60_000,
    documentId: 'doc-1',
    revision: { md5: '900150983cd24fb0d6963f7d28e17f72' },
    rootId: 'group-1-d1',
    kind: 'group-file',
    groupId: '1',
    dirId: 'd1',
    providerId: 'bot-1',
    accountEpoch: 1,
    grantId: 'grant-1',
  }), 'utf8').toString('base64url');
  return `${head}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
}

test('prefix 注册：只注册 /plugins/ecpan-kb/open 一条 prefix，auth required，白名单只收不放', async () => {
  const dir = await tempDir('kb-open-route-reg-');
  try {
    const file = join(dir, 'hello.txt');
    await writeFile(file, 'hello\n', 'utf8');

    const router = createFakeRouter();
    const service = createFakeService({
      grants: new Map([['grant-1', groupGrant()]]),
      read: async () => ({ data: { metadata: { fileName: 'hello.txt' }, artifact: { path: file, bytes: 6 } } }),
    });

    const result = registerKbOpenRoute({
      ctx: { webServer: router },
      service,
      secret: SECRET,
      // Only `Files.Example.Test` is an exact hostname; the rest must be dropped
      // rather than "repaired": a scheme, a wildcard, userinfo, a port and a path
      // each widen an allowlist instead of narrowing it.
      download: { allowedHosts: ['Files.Example.Test', 'http://evil.test', '*.evil.test', 'user@evil.test', 'evil.test:8443', 'evil.test/path'] },
      env: {},
    });

    assert.equal(result.registered, true);
    assert.equal(router.routes.length, 1, 'exactly one route: the parameterized identity is not registrable');
    const [route] = router.routes;
    assert.equal(route.kind, 'prefix');
    assert.equal(route.path, '/plugins/ecpan-kb/open');
    assert.equal(route.path, KB_OPEN_ROUTE_PREFIX);
    assert.equal(route.auth, 'required');
    assert.equal(route.auth, KB_OPEN_ROUTE_AUTH);
    assert.equal(typeof route.resource, 'function', 'a resource route, so the Fetch handler is the resource');
    assert.equal(route.handler, undefined, 'a handler route would own raw req/res and bypass the Fetch adaptation');
    // No registered path may carry a parameter placeholder: `:citationId` is a name,
    // not a matcher, and registering it would assert a route nothing can ever hit.
    for (const entry of router.routes) assert.equal(entry.path.includes(':'), false);

    // The allowlist that actually reached the service is the narrowed one.
    const response = await result.handler(
      new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${mintToken()}`),
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'hello\n');
    assert.equal(service.calls.read.length, 1);
    assert.deepEqual(service.calls.read[0].input.download.allowedHosts, ['files.example.test']);

    result.dispose();
    assert.deepEqual(router.routes, []);
  } finally {
    await removeDir(dir);
  }
});

test('handler 取 token：URL 末段即 token，错 token 403 且响应体无 URL，身份来自运行时而非配置', async () => {
  const dir = await tempDir('kb-open-route-token-');
  try {
    const file = join(dir, 'hello.txt');
    await writeFile(file, 'hello\n', 'utf8');
    const artifact = { path: file, bytes: 6 };

    const router = createFakeRouter();
    const service = createFakeService({
      grants: new Map([['grant-1', groupGrant()]]),
      read: async () => ({ data: { metadata: { fileName: 'hello.txt' }, artifact } }),
    });
    const result = registerKbOpenRoute({
      ctx: { webServer: router },
      service,
      secret: SECRET,
      download: { allowedHosts: ['files.example.test'] },
      env: {},
    });
    assert.equal(result.registered, true);

    // 1. The token is recovered from `/plugins/ecpan-kb/open/<token>` itself: the
    //    service receives exactly the token that was in the path.
    const token = mintToken();
    const response = await result.handler(new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${token}`));
    assert.equal(response.status, 200);
    assert.equal(service.calls.read.length, 1);
    assert.equal(service.calls.read[0].input.citationId, token);
    assert.equal(service.calls.read[0].input.rootId, 'group-1-d1');
    assert.equal(service.calls.read[0].call.auth.grantId, 'grant-1');
    assert.equal(service.calls.read[0].call.auth.callerId, 'iface:test', 'the call acts as the Grant\'s own caller');

    // 2. A forged MAC is refused before any provider traffic, and the response
    //    carries a code only — never a URL.
    const before = service.calls.read.length;
    const forged = await result.handler(
      new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${forgedToken()}`),
    );
    assert.equal(forged.status, 403);
    const body = await forged.text();
    assert.deepEqual(JSON.parse(body), { ok: false, code: 'CITATION_BAD_SIGNATURE' });
    assert.equal(/https?:\/\//u.test(body), false, 'no URL may appear in the body');
    for (const [, value] of forged.headers) {
      assert.equal(/https?:\/\//u.test(String(value)), false, 'no URL may appear in a header');
    }
    assert.equal(service.calls.read.length, before, 'a refused token causes no provider traffic');
    // The placeholder path is not a token either: it is malformed, not a fall-through.
    const placeholder = await result.handler(new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/:citationId`));
    assert.equal(placeholder.status, 400);
    assert.equal(service.calls.read.length, before);

    // 3. A personal-drive root is read as the **live** account identity. A
    //    `citationActor` in config is not a thing this module reads, so it cannot
    //    become the actor; the value comes from `service.account()` (the resolved
    //    connection handle), and its absence is a denial, not a guess.
    const driveService = createFakeService({
      grants: new Map([['grant-drive', driveGrant()]]),
      account: async () => ({ cloudSubject: 'runtime-user-1' }),
      read: async () => ({ data: { metadata: { fileName: 'hello.txt' }, artifact } }),
    });
    const driveRoute = registerKbOpenRoute({
      ctx: { webServer: createFakeRouter() },
      service: driveService,
      config: { citationSecret: SECRET, citationActor: 'attacker-supplied-actor' },
      download: { allowedHosts: ['files.example.test'] },
      env: {},
    });
    assert.equal(driveRoute.registered, true);
    const driveToken = mintToken({ grantId: 'grant-drive', rootId: 'drive--2-recursive', kind: 'drive-file' });
    const driveResponse = await driveRoute.handler(
      new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${driveToken}`),
    );
    assert.equal(driveResponse.status, 200);
    assert.equal(driveService.calls.read[0].input.actor, 'runtime-user-1',
      'the actor is the runtime identity, and config.citationActor is not consulted');

    const anonymousService = createFakeService({
      grants: new Map([['grant-drive', driveGrant()]]),
      account: async () => { throw Object.assign(new Error('nobody is signed in'), { code: 'AUTH_REQUIRED' }); },
    });
    const anonymousRoute = registerKbOpenRoute({
      ctx: { webServer: createFakeRouter() },
      service: anonymousService,
      secret: SECRET,
      download: { allowedHosts: ['files.example.test'] },
      env: {},
    });
    const anonymous = await anonymousRoute.handler(
      new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${driveToken}`),
    );
    assert.equal(anonymous.status, 403, 'no runtime identity means no personal read');
    assert.equal((await anonymous.json()).code, 'SCOPE_NOT_GRANTED');
    assert.equal(anonymousService.calls.read.length, 0, 'and no provider traffic');

    result.dispose();
    driveRoute.dispose();
    anonymousRoute.dispose();
  } finally {
    await removeDir(dir);
  }
});

/**
 * Directory-scoped authorization is a **subtree**, not a directory.
 *
 * A root's `dirId` is where the granted range starts; a citation's `dirId` is the
 * folder the hit was found in. For a recursive hit the two are different by
 * construction, so comparing them for equality refused every legitimate nested
 * citation with `SCOPE_NOT_GRANTED` — the link the search had just produced was
 * dead. Whether the hit's folder is *under* the granted one is answered by the
 * service's ancestry proof (`cloud/service.mjs:1612-1650` for an IM group space,
 * `:1691-1743` for a cloud-disk space), which is why the route checks the root
 * axis and delegates membership.
 *
 * These two cases fail on the pre-fix code (`27f4779`) and pass after it.
 */
test('目录级授权 + 子目录命中：group-space 的嵌套命中是 200，read 拿到的是命中目录', async () => {
  const dir = await tempDir('kb-open-route-nested-');
  try {
    const file = join(dir, 'nested.txt');
    await writeFile(file, 'nested\n', 'utf8');

    const service = createFakeService({
      // The Grant authorizes `d1` and everything under it.
      grants: new Map([['grant-1', groupGrant({ resources: [{ kind: 'group-space', groupId: '1', dirId: 'd1' }] })]]),
      read: async () => ({ data: { metadata: { fileName: 'nested.txt' }, artifact: { path: file, bytes: 7 } } }),
    });
    const route = registerKbOpenRoute({
      ctx: { webServer: createFakeRouter() },
      service,
      secret: SECRET,
      download: { allowedHosts: ['files.example.test'] },
      env: {},
    });
    assert.equal(route.registered, true);

    // The hit was found in `d2`, a subdirectory of the granted `d1`.
    const token = mintToken({ dirId: 'd2' });
    const response = await route.handler(new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${token}`));
    assert.equal(response.status, 200, 'a nested hit must not become a 403');
    assert.equal(await response.text(), 'nested\n');
    assert.equal(service.calls.read.length, 1);

    // The directory that travels is the **hit** directory: the route forwards the
    // citation itself (the service decodes it), so the proof is that the token the
    // service received still names `d2`, not the root's `d1`.
    const forwarded = decodeCitation({ token: service.calls.read[0].input.citationId, secret: SECRET });
    assert.equal(forwarded.ok, true);
    assert.equal(forwarded.payload.dirId, 'd2', 'the hit directory travels, not the root directory');
    assert.equal(service.calls.read[0].input.rootId, 'group-1-d1');

    route.dispose();
  } finally {
    await removeDir(dir);
  }
});

test('目录级授权 + 子目录命中：group-disk 同样 200；跨 root/group/epoch/grant 仍被拒', async () => {
  const dir = await tempDir('kb-open-route-nested-disk-');
  try {
    const file = join(dir, 'nested.txt');
    await writeFile(file, 'nested\n', 'utf8');

    const diskGrant = groupGrant({
      grantId: 'grant-disk',
      resources: [{ kind: 'group-disk', groupId: '1', dirId: 'd1', diskType: 2 }],
    });
    const service = createFakeService({
      grants: new Map([['grant-disk', diskGrant]]),
      read: async () => ({ data: { metadata: { fileName: 'nested.txt' }, artifact: { path: file, bytes: 7 } } }),
    });
    const route = registerKbOpenRoute({
      ctx: { webServer: createFakeRouter() },
      service,
      secret: SECRET,
      download: { allowedHosts: ['files.example.test'] },
      env: {},
    });
    assert.equal(route.registered, true);

    const nested = mintToken({ grantId: 'grant-disk', rootId: 'group-disk-1-d1', kind: 'group-disk-file', dirId: 'd2' });
    const nestedResponse = await route.handler(new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${nested}`));
    assert.equal(nestedResponse.status, 200, 'a nested cloud-disk hit must not become a 403');
    assert.equal(service.calls.read.length, 1);
    const forwarded = decodeCitation({ token: service.calls.read[0].input.citationId, secret: SECRET });
    assert.equal(forwarded.payload.dirId, 'd2');

    // Dropping the `dirId` equality must not have dropped the axes that *are*
    // authorization: each one below is refused before any provider traffic.
    const before = service.calls.read.length;
    const refusals = [
      ['跨 rootId', mintToken({ grantId: 'grant-disk', rootId: 'group-disk-9-d1', kind: 'group-disk-file', dirId: 'd2' })],
      ['跨 groupId', mintToken({ grantId: 'grant-disk', rootId: 'group-disk-1-d1', kind: 'group-disk-file', groupId: '2', dirId: 'd2' })],
      ['跨 epoch', mintToken({ grantId: 'grant-disk', rootId: 'group-disk-1-d1', kind: 'group-disk-file', accountEpoch: 7, dirId: 'd2' })],
      ['跨 grantId', mintToken({ grantId: 'grant-other', rootId: 'group-disk-1-d1', kind: 'group-disk-file', dirId: 'd2' })],
    ];
    for (const [label, token] of refusals) {
      const refused = await route.handler(new Request(`http://127.0.0.1${KB_OPEN_ROUTE_PREFIX}/${token}`));
      assert.equal(refused.status, 403, `${label}: must be refused`);
      const body = await refused.json();
      assert.equal(body.ok, false, label);
      assert.equal(service.calls.read.length, before, `${label}: no provider traffic`);
    }

    route.dispose();
  } finally {
    await removeDir(dir);
  }
});

test('密钥缺失/过弱：不注册路由、不抛，返回可读的 reason', () => {
  for (const [label, secret, expected] of [
    ['缺失', undefined, 'citation-secret-missing'],
    ['空串', '', 'citation-secret-missing'],
    ['过短', 'short-key', 'citation-secret-too-weak'],
  ]) {
    const router = createFakeRouter();
    let result;
    // No throw: a plugin whose optional route cannot be secured must still load.
    assert.doesNotThrow(() => {
      result = registerKbOpenRoute({
        ctx: { webServer: router },
        service: createFakeService(),
        secret,
        config: {},
        env: {},
      });
    }, label);

    assert.equal(result.registered, false, label);
    assert.equal(result.reason, expected, label);
    assert.deepEqual(router.routes, [], `${label}: nothing may be registered`);
    assert.equal(result.handler, undefined);
    assert.equal(result.dispose, undefined);
  }

  // No WebServer (Electron, CLI, a unit-test context) is a closed route, not a crash.
  const noServer = registerKbOpenRoute({ ctx: {}, service: createFakeService(), secret: SECRET, env: {} });
  assert.equal(noServer.registered, false);
  assert.equal(noServer.reason, 'web-server-unavailable');

  // The environment fallback is the same source the service reads, so a deployment
  // that only sets the env key still gets a working route.
  const router = createFakeRouter();
  const fromEnv = registerKbOpenRoute({
    ctx: { webServer: router },
    service: createFakeService(),
    config: {},
    env: { ECPAN_CITATION_SECRET: SECRET },
  });
  assert.equal(fromEnv.registered, true);
  assert.equal(router.routes[0].path, KB_OPEN_ROUTE_PREFIX);
  fromEnv.dispose();
});
