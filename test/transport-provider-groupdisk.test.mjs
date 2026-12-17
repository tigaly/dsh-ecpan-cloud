import test from 'node:test';
import assert from 'node:assert/strict';

import { CloudError } from '../src/contract/index.mjs';
import { GROUP_DISK_LIST_PATH, groupDiskListBody, groupDiskSpaceListBody } from '../src/cloud/group-disk-lister.mjs';
import { EcpanCloudTransportProvider } from '../src/cloud/transport-provider.mjs';
import { requireTransportOperation } from '../src/cloud/transport.mjs';
import { createFakeChannel } from './helpers.mjs';

/** The literal the brief and the lister both pin; asserted separately from the import. */
const PINNED_PATH = '/drive/service/group/group?func=group:groupList';

const SPACE_BODY = groupDiskSpaceListBody({ page: 1, pageSize: 50 });
const DIRECTORY_BODY = groupDiskListBody({
  parentId: '750780', createdByUsn: 10054994, page: 1, pageSize: 50,
});

function handle({
  providerId = 'bot-1', accountId = 'u-alpha', channel = createFakeChannel({ accountId }), generation = 1,
} = {}) {
  return {
    providerId,
    botId: providerId,
    cloudSubject: accountId,
    connectionGeneration: generation,
    channel,
  };
}

/**
 * A `fetch` stand-in shaped like the one the page would see.
 *
 * `text` defaults to the JSON of `payload` so a test only states the interesting
 * part of the response.
 */
function pageResponse(payload, { status = 200, ok = status >= 200 && status < 300, redirected = false, text } = {}) {
  const body = text ?? JSON.stringify(payload);
  return { status, ok, redirected, text: async () => body };
}

/**
 * A fake pool that actually *executes* the expression the provider builds.
 *
 * Assertions about the in-page request are therefore made against a real `fetch`
 * call (path, method, credentials, serialized body) instead of against a substring
 * of a template literal, and the provider's own status/non-JSON handling runs too.
 */
function providerFixture({ reply, failPage = null, portalAccount = 'u-alpha' } = {}) {
  const events = [];
  const calls = [];
  const pageCalls = [];
  const requests = [];
  const defaultHandle = handle();

  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    return reply ? reply(url, init) : pageResponse({ code: 'S_OK', var: { resultList: [], recordCount: 0, pageCount: 0 } });
  };

  const pool = {
    closed: 0,
    async evaluateRead(kind, expression, options = {}) {
      pageCalls.push({ kind, expression, options });
      events.push(['page']);
      if (failPage) throw failPage;
      const run = new Function(`return ${expression};`);
      const original = globalThis.fetch;
      globalThis.fetch = fetchImpl;
      try {
        return await run();
      } finally {
        globalThis.fetch = original;
      }
    },
    async close() { this.closed += 1; },
  };

  const provider = new EcpanCloudTransportProvider({
    connection: {
      resolve: async (options) => {
        events.push(['resolve', options?.providerId]);
        return defaultHandle;
      },
    },
    poolFactory() { return pool; },
    adapterFactory() {
      return {
        closed: 0,
        async close() { this.closed += 1; },
        drive: {
          list: async (input) => { calls.push(['drive.list', input]); return { items: [], complete: true }; },
        },
        groups: {
          list: async (input) => { calls.push(['groups.list', input]); return { items: [] }; },
        },
        wps: {
          readWord: async (input) => { calls.push(['wps.readWord', input]); return { text: '' }; },
        },
      };
    },
    portalAccountResolver: async () => ({ accountId: portalAccount }),
  });
  return { provider, pool, events, calls, pageCalls, requests };
}

test('groupDisk.list posts the pinned path and returns the parsed JSON envelope', async () => {
  const envelope = {
    code: 'S_OK',
    errorCode: null,
    summary: '',
    var: { resultList: [{ groupId: 750780, groupName: 'space-a' }], recordCount: 1, pageCount: 1 },
  };
  const { provider, requests, pageCalls } = providerFixture({ reply: () => pageResponse(envelope) });

  const result = await provider.service.groupDisk.list({ providerId: 'bot-1', body: SPACE_BODY });

  assert.equal(requests.length, 1, 'exactly one page request');
  assert.equal(requests[0].url, PINNED_PATH);
  assert.equal(requests[0].url, GROUP_DISK_LIST_PATH, 'provider and lister agree on the path');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.credentials, 'include');
  assert.match(requests[0].init.headers['Content-Type'], /^application\/json/u);
  assert.deepEqual(JSON.parse(requests[0].init.body), SPACE_BODY, 'body is passed through unchanged');
  assert.deepEqual(result, envelope);

  // The request rides the same `portal` target the vendored adapter uses, so the
  // pool keeps enforcing the expected account before it touches a page.
  assert.equal(pageCalls.length, 1);
  assert.equal(pageCalls[0].kind, 'portal');
  assert.equal(pageCalls[0].options.target.expectedAccount, 'u-alpha');
  assert.equal(typeof pageCalls[0].options.target.accountResolver, 'function');
});

test('the connector identity is resolved exactly once and before any page operation', async () => {
  const { provider, events } = providerFixture();
  await provider.service.groupDisk.list({ providerId: 'bot-1', body: SPACE_BODY });

  assert.deepEqual(events.map((entry) => entry[0]), ['resolve', 'page']);
  assert.equal(events.filter((entry) => entry[0] === 'resolve').length, 1);
  assert.deepEqual(events[0][1], 'bot-1');

  // An account mismatch reported by the page target must stay an identity
  // failure; restating it as "transport unavailable" would hide it.
  const mismatch = new CloudError('ACCOUNT_MISMATCH', 'The cloud target account does not match the official connector.', {
    reason: 'cloud-target-account-mismatch',
  });
  const failing = providerFixture({ failPage: mismatch });
  await assert.rejects(
    () => failing.provider.service.groupDisk.list({ providerId: 'bot-1', body: SPACE_BODY }),
    (error) => error.code === 'ACCOUNT_MISMATCH' && error.reason === 'cloud-target-account-mismatch',
  );
});

test('a dead target pool is refused as ecpan-cloud-transport-unavailable with a reason', async () => {
  const { provider } = providerFixture({ failPage: new Error('CDP target pool is closed') });
  await assert.rejects(
    () => provider.service.groupDisk.list({ providerId: 'bot-1', body: SPACE_BODY }),
    (error) => error.code === 'ecpan-cloud-transport-unavailable'
      && error.reason === 'page-evaluation-failed'
      && /group disk request/u.test(error.message),
  );
});

test('a non-2xx page response fails by name and carries the HTTP status', async () => {
  const { provider } = providerFixture({
    reply: () => pageResponse(null, { status: 500, ok: false, text: 'upstream boom' }),
  });
  const error = await provider.service.groupDisk.list({ providerId: 'bot-1', body: SPACE_BODY })
    .then((value) => value, (failure) => failure);

  assert.ok(error instanceof CloudError);
  assert.equal(error.code, 'UPSTREAM_REJECTED');
  assert.equal(error.reason, 'portal-http-500');
  assert.match(error.message, /500/u);
});

test('a non-JSON page response is refused instead of becoming an empty result', async () => {
  const { provider } = providerFixture({
    reply: () => pageResponse(null, { text: '<html><body>please sign in</body></html>' }),
  });
  let returned;
  const error = await provider.service.groupDisk.list({ providerId: 'bot-1', body: SPACE_BODY })
    .then((value) => { returned = value; return null; }, (failure) => failure);

  assert.equal(returned, undefined, 'no empty object is fabricated in place of a response');
  assert.ok(error instanceof CloudError);
  assert.equal(error.code, 'UPSTREAM_REJECTED');
  assert.equal(error.reason, 'portal-non-json');
});

test('a caller-supplied url or path can never re-point the page request', async () => {
  const { provider, requests } = providerFixture({
    reply: () => pageResponse({ code: 'S_OK', var: { resultList: [], recordCount: 0, pageCount: 0 } }),
  });
  const tampered = {
    ...DIRECTORY_BODY,
    url: 'https://evil.example.test/steal',
    path: '/drive/service/group/evil',
    endpoint: '/evil',
    href: 'https://evil.example.test/',
    uri: 'https://evil.example.test/',
    targetUrl: 'https://evil.example.test/',
  };
  await provider.service.groupDisk.list({ providerId: 'bot-1', body: tampered });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, PINNED_PATH, 'the fixed path wins over every body field');
  const posted = JSON.parse(requests[0].init.body);
  for (const key of ['url', 'path', 'endpoint', 'href', 'uri', 'targetUrl']) {
    assert.equal(key in posted, false, `${key} never reaches the page`);
  }
  assert.equal(posted.parentId, '750780');
  assert.equal(posted.createdByUsn, 10054994);

  // A path argument at the call level is refused outright, before any page work.
  const refused = providerFixture();
  const error = await refused.provider.service.groupDisk.list({
    providerId: 'bot-1',
    path: '/drive/service/group/evil',
    body: DIRECTORY_BODY,
  }).then(() => null, (failure) => failure);
  assert.equal(error?.code, 'INVALID_ARGUMENT');
  assert.equal(error?.reason, 'unexpected-argument');
  assert.equal(refused.pageCalls.length, 0);
  assert.equal(refused.requests.length, 0);
});

test('the registry resolves groupDisk.list while drive, groups and wps keep routing', async () => {
  const { provider, calls, requests } = providerFixture();

  assert.equal(typeof requireTransportOperation(provider.service, 'groupDisk.list'), 'function');

  for (const operation of ['drive.list', 'groups.list', 'wps.readWord']) {
    assert.equal(typeof requireTransportOperation(provider.service, operation), 'function', operation);
  }

  await provider.service.drive.list({ providerId: 'bot-1', parentId: -2 });
  await provider.service.groups.list({ providerId: 'bot-1', groupId: 'g1', dirId: 0 });
  await provider.service.wps.readWord({ providerId: 'bot-1', appFileId: 'f1', title: 'doc' });

  assert.deepEqual(calls.map((call) => call[0]), ['drive.list', 'groups.list', 'wps.readWord']);
  assert.deepEqual(calls[0][1], { parentId: -2 }, 'providerId is still stripped for adapter calls');
  assert.equal(requests.length, 0, 'the old domains never take the raw page POST path');
});
