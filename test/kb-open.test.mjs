import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  CITATION_DEFAULT_TTL_MS,
  CITATION_VERSION,
  CitationError,
  citationMatches,
  createCitation,
  decodeCitation,
} from '../src/kb/citation.mjs';
import {
  OPEN_SECURITY_HEADERS,
  createOpenHandler,
  decideDisposition,
  redactForLog,
} from '../src/kb/open.mjs';

/**
 * Security tests for the two halves of a knowledge hit:
 *
 * - `citation.mjs` turns a hit into a stable local handle (`citationId`);
 * - `open.mjs` decides how that handle may deliver bytes, and proxies them.
 *
 * The two properties worth more than any other here are:
 *
 * 1. a citation cannot be minted, replayed or repurposed without the secret, the
 *    Grant and the clock all agreeing (DESIGN §12 "citationId：签名/篡改/过期/
 *    跨 epoch/跨 grant | 全拒");
 * 2. **no response and no log line ever contains the signed download URL**
 *    (DESIGN §10 item 2). That is asserted once, as an umbrella, over every
 *    rejection branch — see "no response body or header ever contains the signed
 *    download URL".
 */

const SECRET = 'citation-test-secret-0123456789';
const ROTATED_SECRET = 'rotated-test-secret-9876543210';
const SIGNED_URL = 'https://dl.example.com/file/x.pdf?signature=deadbeefcafe&token=abc123';
const SIGNED_MARKER = 'signature=deadbeefcafe';

function citationPayload(overrides = {}) {
  return {
    documentId: 'doc-1',
    revision: { md5: '0f'.repeat(16), version: '7' },
    rootId: 'group-disk-g1-d0',
    kind: 'group-disk',
    groupId: 'g1',
    dirId: 'd0',
    providerId: 'bot-1',
    accountEpoch: 3,
    grantId: 'grant-1',
    ...overrides,
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function assertNoSignedUrl(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.ok(!text.includes(SIGNED_URL), `${label} leaked the signed URL`);
  assert.ok(!text.includes(SIGNED_MARKER), `${label} leaked the signed URL parameters`);
  assert.ok(!text.includes('deadbeefcafe'), `${label} leaked the signature value`);
}

/**
 * Read a header from a plain header record, case-insensitively.
 *
 * The record `decideDisposition` returns is a `headers` init object, and HTTP
 * header names are case-insensitive; asserting through this helper is what lets
 * the tests check the documented spelling *and* the lookup a Response really does.
 */
function header(headers, name) {
  const wanted = String(name).toLowerCase();
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === wanted);
  return key === undefined ? undefined : headers[key];
}

const decodeWith = (secret, clock) => ({ token, now }) => decodeCitation({ token, secret, now: now ?? clock });

test('citation: the minting secret decodes and a rotated secret is rejected', () => {
  const issuedAt = 1_700_000_000_000;
  const token = createCitation({ payload: citationPayload(), secret: SECRET, now: () => issuedAt });

  // Wire shape: exactly two base64url segments, no '=' padding anywhere (the token
  // is a URL path segment, so '=' would need escaping and would split clients).
  assert.equal(token.includes('='), false);
  const segments = token.split('.');
  assert.equal(segments.length, 2);
  for (const segment of segments) assert.match(segment, /^[A-Za-z0-9_-]+$/u);

  // Decoded at issuance: the clock is injected because a token minted for a fixed
  // instant would otherwise be "expired" by the wall clock and prove nothing.
  const decoded = decodeCitation({ token, secret: SECRET, now: () => issuedAt + 1_000 });
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.payload, {
    v: CITATION_VERSION,
    iat: issuedAt,
    exp: issuedAt + CITATION_DEFAULT_TTL_MS,
    ...citationPayload(),
  });

  const rotated = decodeCitation({ token, secret: ROTATED_SECRET, now: () => issuedAt + 1_000 });
  assert.equal(rotated.ok, false);
  assert.equal(rotated.code, 'CITATION_BAD_SIGNATURE');
});

test('citation: a missing or non-canonical segment is CITATION_MALFORMED', () => {
  const token = createCitation({ payload: citationPayload(), secret: SECRET });
  const [, signature] = token.split('.');

  const cases = {
    'no separator': token.replace('.', ''),
    'three segments': `${token}.${signature}`,
    'padded head segment': `${token.split('.')[0]}=.${signature}`,
    'padded signature segment': `${token.split('.')[0]}.${signature}=`,
    'not json': `${Buffer.from('this is not json', 'utf8').toString('base64url')}.${signature}`,
    'empty': '',
    'non-string': undefined,
  };
  for (const [name, value] of Object.entries(cases)) {
    const result = decodeCitation({ token: value, secret: SECRET });
    assert.equal(result.ok, false, `${name} must be rejected`);
    assert.equal(result.code, 'CITATION_MALFORMED', `${name} must be malformed`);
  }

  // A correctly signed token with an unsupported version is a shape we do not
  // understand: malformed, rather than "accepted with v ignored".
  const head = Buffer.from(JSON.stringify({
    v: CITATION_VERSION + 1,
    iat: 1_700_000_000_000,
    exp: 1_700_000_000_000 + CITATION_DEFAULT_TTL_MS,
    ...citationPayload(),
  }), 'utf8').toString('base64url');
  const tag = createHmac('sha256', SECRET).update(head, 'utf8').digest('base64url');
  assert.equal(decodeCitation({ token: `${head}.${tag}`, secret: SECRET }).code, 'CITATION_MALFORMED');
  // The same head with a stale tag is rejected *earlier*: the MAC is checked before
  // anything in the body is read, so a forged version claim cannot steer a check.
  assert.equal(decodeCitation({ token: `${head}.${signature}`, secret: SECRET }).code, 'CITATION_BAD_SIGNATURE');
});

test('citation: expiry is enforced against the injected clock and is exclusive', () => {
  const issuedAt = 1_700_000_000_000;
  const token = createCitation({ payload: citationPayload(), secret: SECRET, now: () => issuedAt });

  const stillValid = decodeCitation({ token, secret: SECRET, now: () => issuedAt + CITATION_DEFAULT_TTL_MS - 1 });
  assert.equal(stillValid.ok, true);

  const expired = decodeCitation({ token, secret: SECRET, now: () => issuedAt + CITATION_DEFAULT_TTL_MS });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'CITATION_EXPIRED');

  const longExpired = decodeCitation({ token, secret: SECRET, now: () => issuedAt + CITATION_DEFAULT_TTL_MS * 2 });
  assert.equal(longExpired.code, 'CITATION_EXPIRED');

  // A short TTL is a real TTL: the head records what was minted, not a default.
  const short = createCitation({ payload: citationPayload(), secret: SECRET, now: () => issuedAt, ttlMs: 1_000 });
  assert.equal(decodeCitation({ token: short, secret: SECRET, now: () => issuedAt + 1_001 }).code, 'CITATION_EXPIRED');
});

test('citation: a recomputed head with the original signature is rejected', () => {
  const token = createCitation({ payload: citationPayload(), secret: SECRET });
  const [head, signature] = token.split('.');
  const body = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));

  // The classic forgery: keep the tag, change the claims that authorize access.
  // `dirId`/`groupId` are exactly what a reader would use to widen its reach.
  body.groupId = 'g2';
  body.dirId = 'd9';
  body.documentId = 'doc-2';
  const forgedHead = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  assert.notEqual(forgedHead, head);

  const forged = decodeCitation({ token: `${forgedHead}.${signature}`, secret: SECRET });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'CITATION_BAD_SIGNATURE');

  // Same body, signature from a different secret: still a mismatch.
  const otherTag = createCitation({ payload: citationPayload(), secret: ROTATED_SECRET }).split('.')[1];
  assert.equal(decodeCitation({ token: `${head}.${otherTag}`, secret: SECRET }).code, 'CITATION_BAD_SIGNATURE');
});

test('citation: a weak secret throws CITATION_SECRET_TOO_WEAK instead of signing', () => {
  const weakSecrets = ['', 'short', 'x'.repeat(15), null, undefined, 42, { length: 32 }];
  for (const secret of weakSecrets) {
    assert.throws(
      () => createCitation({ payload: citationPayload(), secret }),
      (error) => {
        assert.ok(error instanceof CitationError);
        assert.equal(error.code, 'CITATION_SECRET_TOO_WEAK');
        assert.equal(error.toJSON().code, 'CITATION_SECRET_TOO_WEAK');
        return true;
      },
      `createCitation must refuse ${JSON.stringify(secret)}`,
    );
  }
  // Decoding with a weak secret must not "verify" either: that would turn a
  // misconfiguration into a forgeable capability.
  const token = createCitation({ payload: citationPayload(), secret: SECRET });
  assert.throws(() => decodeCitation({ token, secret: 'short' }),
    (error) => error.code === 'CITATION_SECRET_TOO_WEAK');
  assert.throws(() => createCitation({ payload: citationPayload(), secret: SECRET, ttlMs: 0 }),
    (error) => error.code === 'CITATION_INVALID_TTL');
});

test('citation: citationMatches requires every authorization axis', () => {
  const { payload } = decodeCitation({
    token: createCitation({ payload: citationPayload(), secret: SECRET }),
    secret: SECRET,
  });
  const expected = {
    providerId: 'bot-1',
    accountEpoch: 3,
    grantId: 'grant-1',
    rootId: 'group-disk-g1-d0',
    documentId: 'doc-1',
  };
  assert.equal(citationMatches({ payload, expected }), true);
  // A numeric epoch and its string form are the same epoch (grants accept both).
  assert.equal(citationMatches({ payload, expected: { ...expected, accountEpoch: '3' } }), true);

  for (const field of ['providerId', 'accountEpoch', 'grantId', 'rootId', 'documentId']) {
    const changed = field === 'accountEpoch' ? 4 : `${expected[field]}-x`;
    assert.equal(citationMatches({ payload, expected: { ...expected, [field]: changed } }), false,
      `a different ${field} must not match`);
    const missing = { ...expected };
    delete missing[field];
    assert.equal(citationMatches({ payload, expected: missing }), false,
      `a missing ${field} must not match`);
  }
  assert.equal(citationMatches({ payload, expected: null }), false);
  assert.equal(citationMatches({ payload: null, expected }), false);
});

test('open: MIME policy forces attachment for active content and inline only for the whitelist', () => {
  const html = decideDisposition({ contentType: 'text/html; charset=utf-8', fileName: 'report.html' });
  assert.equal(html.mode, 'attachment');
  assert.equal(html.code, 'ACTIVE_CONTENT_BLOCKED');
  // The five headers DESIGN §7.5 names, spelled as the design spells them...
  for (const name of [
    'Cache-Control', 'Referrer-Policy', 'X-Content-Type-Options',
    'Content-Security-Policy', 'Content-Disposition',
  ]) {
    assert.ok(name in html.headers, `missing ${name}`);
  }
  // ...and still readable through a case-insensitive accessor, which is how a
  // Response (and every HTTP client) sees them.
  const asHeaders = new Headers(html.headers);
  assert.equal(asHeaders.get('cache-control'), 'no-store');
  assert.equal(asHeaders.get('referrer-policy'), 'no-referrer');
  assert.match(header(html.headers, 'Content-Disposition'), /^attachment;/u);
  assert.equal(header(html.headers, 'x-content-type-options'), 'nosniff');
  assert.equal(header(html.headers, 'content-security-policy'), 'sandbox');
  // Serving it as octet-stream removes the last chance of a renderer guessing.
  assert.equal(header(html.headers, 'content-type'), 'application/octet-stream');

  for (const contentType of [
    'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/xml',
    'application/javascript', 'text/javascript', 'application/rss+xml',
  ]) {
    const decision = decideDisposition({ contentType, fileName: 'active.bin' });
    assert.equal(decision.mode, 'attachment', `${contentType} must never be inline`);
    assert.equal(decision.code, 'ACTIVE_CONTENT_BLOCKED');
    assert.equal(header(decision.headers, 'content-security-policy'), 'sandbox');
    assert.equal(header(decision.headers, 'x-content-type-options'), 'nosniff');
  }
  // A deployment may prefer a hard refusal over a forced download.
  assert.equal(decideDisposition({ contentType: 'text/html', fileName: 'a.html', activeContent: 'reject' }).mode, 'reject');

  const pdf = decideDisposition({ contentType: 'application/pdf', fileName: 'a.pdf' });
  assert.equal(pdf.mode, 'inline');
  assert.match(header(pdf.headers, 'content-disposition'), /^inline;/u);
  assert.equal(header(pdf.headers, 'content-type'), 'application/pdf');
  assert.equal(header(pdf.headers, 'x-content-type-options'), 'nosniff');
  assert.equal(header(pdf.headers, 'content-security-policy'), 'sandbox');
  assert.equal(decideDisposition({ contentType: 'text/plain', fileName: 'a.txt' }).mode, 'inline');
  assert.equal(decideDisposition({ contentType: 'image/png', fileName: 'a.png' }).mode, 'inline');
  // An image we do not recognise is not an image we inline.
  assert.equal(decideDisposition({ contentType: 'image/heic', fileName: 'a.heic' }).mode, 'attachment');

  const docx = decideDisposition({
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    fileName: 'a.docx',
  });
  assert.equal(docx.mode, 'attachment');
  assert.equal(docx.code, undefined, 'Office is a known forced-download type, not an unknown one');
  const zip = decideDisposition({ contentType: 'application/zip', fileName: 'a.zip' });
  assert.equal(zip.mode, 'attachment');
  assert.equal(zip.code, 'UNKNOWN_TYPE_ATTACHMENT');
  assert.equal(header(zip.headers, 'content-type'), 'application/octet-stream');
});

test('open: a provider file name cannot inject a header or a path', () => {
  const decision = decideDisposition({
    contentType: 'text/html',
    fileName: 'evil"\r\nSet-Cookie: session=1; Path=/\r\n\r\n../../etc/passwd.html',
  });
  const disposition = header(decision.headers, 'content-disposition');
  assert.ok(!/[\r\n]/u.test(disposition), 'Content-Disposition must be single-line');
  assert.ok(!disposition.includes('../'), 'the browser is told a name, not a path');
  assert.equal((disposition.match(/"/gu) ?? []).length, 2, 'exactly one quoted filename');
  // The headers must be constructible as a real response, i.e. Node's own
  // header validation agrees they are safe.
  const response = new Response('', { status: 200, headers: decision.headers });
  assert.equal(response.status, 200);

  const noName = decideDisposition({ contentType: 'application/pdf' });
  assert.match(header(noName.headers, 'content-disposition'), /filename="download"/u);
});

test('open: a denied Grant returns 403 with a stable code and never touches the cloud', async () => {
  const calls = { verify: 0, resolve: 0, fetch: 0 };
  const token = createCitation({ payload: citationPayload(), secret: SECRET });
  const handler = createOpenHandler({
    decodeCitation: decodeWith(SECRET),
    decodeVerifier: async () => {
      calls.verify += 1;
      return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    },
    resolveDownload: async () => {
      calls.resolve += 1;
      return { url: SIGNED_URL, contentType: 'application/pdf', fileName: 'a.pdf' };
    },
    fetchSigned: async () => {
      calls.fetch += 1;
      throw new Error('fetchSigned must not run for a denied request');
    },
  });

  const response = await handler({ params: { citationId: token } });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await response.json(), { ok: false, code: 'SCOPE_NOT_GRANTED' });
  assert.equal(calls.verify, 1);
  // Re-verification is a precondition of resolving, not a sibling of it.
  assert.equal(calls.resolve, 0);
  assert.equal(calls.fetch, 0);
});

test('open: the success branch streams the upstream bytes without buffering them', async () => {
  const token = createCitation({ payload: citationPayload(), secret: SECRET });
  const chunks = [Buffer.from('alpha-', 'utf8'), Buffer.from('beta', 'utf8')];
  let produced = 0;
  let releaseSecond;
  const gate = new Promise((resolve) => { releaseSecond = resolve; });
  const fetched = [];
  const handler = createOpenHandler({
    decodeCitation: decodeWith(SECRET),
    decodeVerifier: async () => ({ ok: true }),
    resolveDownload: async () => ({ url: SIGNED_URL, contentType: 'application/pdf', fileName: 'a.pdf' }),
    fetchSigned: async ({ url, signal }) => {
      fetched.push({ url, signal });
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: {
          async *[Symbol.asyncIterator]() {
            for (const [index, chunk] of chunks.entries()) {
              if (index === 1) await gate;
              produced += 1;
              yield chunk;
            }
          },
        },
      };
    },
  });

  // A URL shape rather than `params`, so the route parsing is exercised too.
  const response = await withTimeout(
    handler({ url: `/plugins/ecpan-kb/open/${token}` }),
    2_000,
    'the handler buffered the whole body instead of streaming it',
  );
  assert.equal(response.status, 200);
  assert.equal(produced <= 1, true, 'the handler must not consume the body before it is read');

  // The served type is the one the policy decided on, not the upstream's claim:
  // an upstream that answers `text/html` cannot escape the PDF decision.
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(response.headers.get('content-disposition'), `inline; filename="a.pdf"; filename*=UTF-8''a.pdf`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-security-policy'), 'sandbox');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, SIGNED_URL);

  releaseSecond();
  const body = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(body, Buffer.concat(chunks));
  assert.equal(produced, 2);
});

test('open: no response body or header ever contains the signed download URL', async () => {
  const issuedAt = 1_700_000_000_000;
  const token = createCitation({ payload: citationPayload(), secret: SECRET, now: () => issuedAt });
  const expiredToken = createCitation({ payload: citationPayload(), secret: SECRET, now: () => issuedAt });
  const unsignedToken = createCitation({ payload: citationPayload(), secret: ROTATED_SECRET });

  const verifyOk = async () => ({ ok: true });
  const resolveOk = async () => ({ url: SIGNED_URL, contentType: 'application/pdf', fileName: 'a.pdf' });
  const fetchOk = async () => ({ status: 200, headers: {}, body: singleChunk() });
  // Every case runs on the clock the token was minted on, except the expiry case
  // which deliberately jumps past `exp`. A real wall clock would make every other
  // case "expired" and hide the branch under test.
  const atIssuance = () => issuedAt;

  const cases = [
    {
      name: 'malformed token',
      clock: atIssuance,
      token: 'not-a-token',
      expect: { status: 400, code: 'CITATION_MALFORMED' },
      handler: { decodeVerifier: verifyOk, resolveDownload: resolveOk, fetchSigned: fetchOk },
    },
    {
      name: 'wrong signature',
      clock: atIssuance,
      token: unsignedToken,
      expect: { status: 403, code: 'CITATION_BAD_SIGNATURE' },
      handler: { decodeVerifier: verifyOk, resolveDownload: resolveOk, fetchSigned: fetchOk },
    },
    {
      name: 'expired token',
      clock: () => issuedAt + CITATION_DEFAULT_TTL_MS,
      token: expiredToken,
      expect: { status: 410, code: 'CITATION_EXPIRED' },
      handler: { decodeVerifier: verifyOk, resolveDownload: resolveOk, fetchSigned: fetchOk },
    },
    {
      name: 'grant revoked',
      clock: atIssuance,
      token,
      expect: { status: 403, code: 'SCOPE_NOT_GRANTED' },
      handler: { decodeVerifier: async () => ({ ok: false, code: 'SCOPE_NOT_GRANTED' }), resolveDownload: resolveOk, fetchSigned: fetchOk },
    },
    {
      name: 'cross-epoch',
      clock: atIssuance,
      token,
      expect: { status: 403, code: 'GRANT_ACCOUNT_CHANGED' },
      handler: { decodeVerifier: async () => ({ ok: false, code: 'GRANT_ACCOUNT_CHANGED' }), resolveDownload: resolveOk, fetchSigned: fetchOk },
    },
    {
      name: 'stale resource',
      clock: atIssuance,
      token,
      expect: { status: 404, code: 'STALE_RESOURCE' },
      handler: { decodeVerifier: async () => ({ ok: false, code: 'STALE_RESOURCE' }), resolveDownload: resolveOk, fetchSigned: fetchOk },
    },
    {
      name: 'verifier throws',
      clock: atIssuance,
      token,
      expect: { status: 403, code: 'SCOPE_NOT_GRANTED' },
      handler: { decodeVerifier: async () => { throw new Error(`upstream said ${SIGNED_URL}`); }, resolveDownload: resolveOk, fetchSigned: fetchOk },
    },
    {
      name: 'download resolution fails',
      clock: atIssuance,
      token,
      expect: { status: 502, code: 'UPSTREAM_REJECTED' },
      handler: { decodeVerifier: verifyOk, resolveDownload: async () => { throw new Error(`failed ${SIGNED_URL}`); }, fetchSigned: fetchOk },
    },
    {
      name: 'download address is not HTTPS',
      clock: atIssuance,
      token,
      expect: { status: 502, code: 'UNSAFE_URL' },
      handler: {
        decodeVerifier: verifyOk,
        resolveDownload: async () => ({ url: `http://cdn.example.com/a.pdf?${SIGNED_MARKER}`, contentType: 'application/pdf', fileName: 'a.pdf' }),
        fetchSigned: fetchOk,
      },
    },
    {
      name: 'download address carries userinfo',
      clock: atIssuance,
      token,
      expect: { status: 502, code: 'UNSAFE_URL' },
      handler: {
        decodeVerifier: verifyOk,
        resolveDownload: async () => ({ url: 'https://user:pass@dl.example.com/a.pdf', contentType: 'application/pdf', fileName: 'a.pdf' }),
        fetchSigned: fetchOk,
      },
    },
    {
      name: 'upstream rejects the fetch',
      clock: atIssuance,
      token,
      expect: { status: 502, code: 'UPSTREAM_REJECTED' },
      handler: { decodeVerifier: verifyOk, resolveDownload: resolveOk, fetchSigned: async () => ({ status: 500, headers: {}, body: singleChunk() }) },
    },
    {
      name: 'upstream answers compressed bytes',
      clock: atIssuance,
      token,
      expect: { status: 502, code: 'UPSTREAM_REJECTED' },
      handler: {
        decodeVerifier: verifyOk,
        resolveDownload: resolveOk,
        fetchSigned: async () => ({ status: 200, headers: { 'content-encoding': 'gzip' }, body: singleChunk() }),
      },
    },
    {
      name: 'active content refused by policy',
      clock: atIssuance,
      token,
      expect: { status: 415, code: 'ACTIVE_CONTENT_BLOCKED' },
      handler: {
        decodeVerifier: verifyOk,
        resolveDownload: async () => ({ url: SIGNED_URL, contentType: 'text/html', fileName: 'a.html' }),
        fetchSigned: fetchOk,
        decideDisposition: (args) => decideDisposition({ ...args, activeContent: 'reject' }),
      },
    },
  ];

  for (const testCase of cases) {
    const handler = createOpenHandler({
      decodeCitation: decodeWith(SECRET, testCase.clock),
      now: testCase.clock,
      ...testCase.handler,
    });
    const response = await handler({ params: { citationId: testCase.token } });
    assert.equal(response.status, testCase.expect.status, `${testCase.name}: status`);
    const body = await response.json();
    assert.deepEqual(body, { ok: false, code: testCase.expect.code }, `${testCase.name}: stable code only`);

    // The three surfaces a signed URL could escape through.
    assertNoSignedUrl(JSON.stringify(body), `${testCase.name}: response body`);
    assertNoSignedUrl([...response.headers].map(([key, value]) => `${key}: ${value}`).join('\n'),
      `${testCase.name}: response headers`);
    const logLine = JSON.stringify(redactForLog({ url: SIGNED_URL, fileName: 'a.pdf' }));
    assertNoSignedUrl(logLine, `${testCase.name}: redacted log line`);

    // And nothing but the stable code is exposed: no reason, no message, no detail.
    assert.deepEqual(Object.keys(body).sort(), ['code', 'ok']);
  }

  // The security headers survive on an error path too.
  const denied = await createOpenHandler({
    decodeCitation: decodeWith(SECRET),
    now: atIssuance,
    decodeVerifier: async () => ({ ok: false, code: 'SCOPE_NOT_GRANTED' }),
    resolveDownload: resolveOk,
    fetchSigned: fetchOk,
  })({ params: { citationId: token } });
  for (const [name, value] of Object.entries(OPEN_SECURITY_HEADERS)) {
    assert.equal(denied.headers.get(name), value, `error responses keep ${name}`);
  }
});

function singleChunk() {
  return {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('x', 'utf8');
    },
  };
}

test('redactForLog: stable, distinct and never the original value', () => {
  const first = redactForLog({ url: SIGNED_URL, fileName: 'quarterly-report.pdf' });
  const second = redactForLog({ url: SIGNED_URL, fileName: 'quarterly-report.pdf' });
  assert.deepEqual(first, second, 'the same input must produce the same hash');
  for (const value of Object.values(first)) {
    assert.match(value, /^[0-9a-f]{16}$/u, 'a 16-hex prefix, nothing longer');
    assert.ok(!SIGNED_URL.includes(value));
  }
  assert.notEqual(
    redactForLog({ url: SIGNED_URL, fileName: 'a.pdf' }).urlHash,
    redactForLog({ url: `${SIGNED_URL}&page=2`, fileName: 'a.pdf' }).urlHash,
  );
  assert.notEqual(
    redactForLog({ url: SIGNED_URL, fileName: 'a.pdf' }).fileNameHash,
    redactForLog({ url: SIGNED_URL, fileName: 'b.pdf' }).fileNameHash,
  );
  assert.ok(!JSON.stringify(first).includes('quarterly-report.pdf'));
  assert.ok(!JSON.stringify(first).includes('deadbeefcafe'));
  // Missing metadata is still a hash, so log lines keep a uniform shape.
  const empty = redactForLog({});
  assert.match(empty.urlHash, /^[0-9a-f]{16}$/u);
  assert.equal(empty.urlHash, redactForLog({ url: '' }).urlHash);
});

test('citation: revision carries parserVersion so a parser bump cannot silently reuse an old citation', () => {
  const secret = 'a'.repeat(32);
  const payload = {
    documentId: 'doc-1',
    revision: { md5: 'a'.repeat(32), version: 3, parserVersion: 2 },
    rootId: 'group-disk-750780',
    kind: 'group-disk',
    groupId: '750780',
    providerId: 'bot-1',
    accountEpoch: 7,
    grantId: 'grant-1',
  };
  const token = createCitation({ payload, secret, now: () => 1_000, ttlMs: 60_000 });
  const decoded = decodeCitation({ token, secret, now: () => 2_000 });
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.payload.revision, { md5: 'a'.repeat(32), version: 3, parserVersion: 2 });
  // Unknown revision keys stay rejected: the whitelist must not rot into "anything goes".
  assert.throws(
    () => createCitation({ payload: { ...payload, revision: { ...payload.revision, extra: 1 } }, secret }),
    /revision\.extra is not a citation revision field/,
  );
  assert.throws(
    () => createCitation({ payload: { ...payload, revision: { parserVersion: -1 } }, secret }),
    /parserVersion must be a non-negative safe integer/,
  );
});