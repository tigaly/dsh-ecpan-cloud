import { createHash } from 'node:crypto';

/**
 * The one open route for a knowledge hit: `GET /plugins/ecpan-kb/open/:citationId`.
 *
 * DESIGN §7.5 is the contract, and every line of it exists because of a concrete
 * failure mode:
 *
 * 1. **There is exactly one route** — a separate `preview` path would bypass local
 *    Grant revocation, so "preview" is not a second entry point but the same
 *    handler with whatever the provider returns.
 * 2. **The route is auth-required** and re-verifies the Grant, root, ancestor
 *    chain and revision on *every* click (the router owns the auth gate; the
 *    injected verifier owns the rest). A citation token is a handle, not a
 *    capability: it proves only "this document was once a hit".
 * 3. **The Host proxies; it does not redirect.** A `302` puts the signed download
 *    URL into the browser's address bar and history — the exact leak the whole
 *    design is built to avoid — so the bytes are streamed through this process.
 * 4. **Active content is never inline.** `text/html`, `image/svg+xml`,
 *    `application/xhtml+xml` and friends, proxied at the DSH origin, would execute
 *    in the Host's own security context. They are forced to `attachment` and
 *    re-typed as `application/octet-stream`.
 * 5. **Nothing here echoes a signed URL.** Responses carry only a stable code;
 *    access logs only ever see `redactForLog()` hashes.
 *
 * The module is deliberately injectable (`decodeCitation`, `decodeVerifier`,
 * `resolveDownload`, `fetchSigned`): the security decisions can then be tested for
 * real without a cloud account, a CDP client or a signed URL.
 */

/**
 * DESIGN §7.5 / §10: the four headers every open response must carry.
 *
 * Spelled the way the design table spells them. HTTP header names are
 * case-insensitive, so `new Response(..., {headers})` normalizes them anyway and
 * `response.headers.get('cache-control')` still finds them; keeping the canonical
 * spelling here makes the object readable next to the design.
 */
export const OPEN_SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': 'sandbox',
});

/** The documented route shape; the router registers exactly this. */
export const OPEN_ROUTE = '/plugins/ecpan-kb/open/:citationId';

const OCTET_STREAM = 'application/octet-stream';
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/**
 * The MIME policy as data (DESIGN §7.5 table).
 *
 * Note that only `inline` is a whitelist decision: everything not named there is
 * forced to `attachment`, which is what makes a forgotten type safe by default.
 */
export const OPEN_MIME_POLICY = Object.freeze({
  inline: Object.freeze([
    'application/pdf', 'text/plain',
    'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  ]),
  // Never inline: these execute in the Host origin if a browser is allowed to
  // render them (HTML/SVG/XHTML/JS/XML).
  active: Object.freeze([
    'text/html', 'application/xhtml+xml', 'image/svg+xml',
    'text/xml', 'application/xml',
    'application/javascript', 'text/javascript',
    'application/ecmascript', 'text/ecmascript', 'application/x-javascript',
  ]),
  // Forced to attachment because a browser plugin would otherwise execute them.
  office: Object.freeze([
    'application/msword', 'application/rtf', 'text/rtf',
  ]),
  officePrefixes: Object.freeze([
    'application/vnd.ms-',
    'application/vnd.openxmlformats-officedocument.',
    'application/vnd.oasis.opendocument.',
    'application/wps-office.',
  ]),
});

const INLINE_TYPES = new Set(OPEN_MIME_POLICY.inline);
const ACTIVE_TYPES = new Set(OPEN_MIME_POLICY.active);
const OFFICE_TYPES = new Set(OPEN_MIME_POLICY.office);
const OFFICE_PREFIXES = OPEN_MIME_POLICY.officePrefixes;

// MIME tokens are small and printable: anything else is not a type we can serve.
const MEDIA_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/gu;

/** The bare media type (`text/html;charset` → `text/html`), lower-cased. */
function mediaTypeOf(contentType) {
  if (typeof contentType !== 'string') return '';
  const withoutParameters = contentType.split(';')[0].trim().toLowerCase();
  return MEDIA_TYPE_PATTERN.test(withoutParameters) ? withoutParameters : '';
}

/**
 * A served `Content-Type`, sanitized; only a syntactically valid type is kept.
 *
 * The type we *serve* comes from the metadata the policy was decided on, never
 * from the upstream response: a provider answering with a different type than the
 * one we just decided about would otherwise be able to escape the policy.
 */
function serveableContentType(contentType, fallback) {
  if (typeof contentType !== 'string') return fallback;
  const cleaned = contentType.replace(CONTROL_CHARACTER, '').trim().slice(0, 200);
  if (!cleaned) return fallback;
  return mediaTypeOf(cleaned) ? cleaned : fallback;
}

function isActiveContent(mediaType) {
  if (!mediaType) return false;
  if (ACTIVE_TYPES.has(mediaType)) return true;
  if (mediaType.endsWith('+xml') || mediaType.endsWith('+html') || mediaType.endsWith('+svg')) return true;
  return mediaType.endsWith('/html');
}

function isOfficeDocument(mediaType) {
  if (!mediaType) return false;
  if (OFFICE_TYPES.has(mediaType)) return true;
  return OFFICE_PREFIXES.some((prefix) => mediaType.startsWith(prefix));
}

/**
 * A filename that can go into a header: no controls (header injection), no path
 * separators (the browser is told a name, not a path), bounded length.
 */
function safeFileName(fileName) {
  if (typeof fileName !== 'string') return 'download';
  const cleaned = fileName
    .replace(CONTROL_CHARACTER, '')
    .replace(/[\\/]/gu, '_')
    .trim()
    .slice(0, 180);
  return cleaned || 'download';
}

/**
 * `Content-Disposition` with both spellings: an ASCII fallback for old clients and
 * RFC 5987 `filename*` for the real name. The ASCII part substitutes `_` for
 * non-ASCII on purpose — `encodeURIComponent` output inside a plain `filename=`
 * would decode as mojibake on some clients.
 */
function contentDisposition(kind, fileName) {
  const name = safeFileName(fileName);
  const ascii = name.replace(/[^\u0020-\u007e]/gu, '_').replace(/["\\]/gu, '_');
  const encoded = encodeURIComponent(name)
    .replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function openHeaders(kind, fileName, contentType) {
  return Object.freeze({
    ...OPEN_SECURITY_HEADERS,
    'Content-Disposition': contentDisposition(kind, fileName),
    ...(contentType ? { 'Content-Type': contentType } : {}),
  });
}

/**
 * Decide how a file may be delivered, and with which headers.
 *
 * @param {object} options
 * @param {string} options.contentType the provider's content type for the file
 * @param {string} options.fileName the provider's file name
 * @param {'attachment'|'reject'} [options.activeContent] how to treat HTML/SVG/JS/XML:
 *   force a download (default, still usable) or refuse with 415
 * @returns {{mode: 'inline'|'attachment'|'reject', code?: string, headers: object}}
 *   `code` is `ACTIVE_CONTENT_BLOCKED` when the active-content policy fired and
 *   `UNKNOWN_TYPE_ATTACHMENT` when the type is unknown (so the caller can audit the
 *   reason without inventing a code). Office documents are a *known* forced-
 *   attachment type, so they carry no code.
 */
export function decideDisposition({ contentType, fileName, activeContent = 'attachment' } = {}) {
  if (activeContent !== 'attachment' && activeContent !== 'reject') {
    throw new TypeError("activeContent must be 'attachment' or 'reject'");
  }
  const mediaType = mediaTypeOf(contentType);

  if (isActiveContent(mediaType)) {
    if (activeContent === 'reject') {
      return Object.freeze({
        mode: 'reject',
        code: 'ACTIVE_CONTENT_BLOCKED',
        headers: openHeaders('attachment', fileName, OCTET_STREAM),
      });
    }
    return Object.freeze({
      mode: 'attachment',
      code: 'ACTIVE_CONTENT_BLOCKED',
      headers: openHeaders('attachment', fileName, OCTET_STREAM),
    });
  }

  if (isOfficeDocument(mediaType)) {
    return Object.freeze({
      mode: 'attachment',
      headers: openHeaders('attachment', fileName, serveableContentType(contentType, OCTET_STREAM)),
    });
  }

  if (INLINE_TYPES.has(mediaType)) {
    return Object.freeze({
      mode: 'inline',
      headers: openHeaders('inline', fileName, serveableContentType(contentType, OCTET_STREAM)),
    });
  }

  return Object.freeze({
    mode: 'attachment',
    code: 'UNKNOWN_TYPE_ATTACHMENT',
    headers: openHeaders('attachment', fileName, OCTET_STREAM),
  });
}

/** `{code}`-only error body: a caller may learn *that* it was denied, nothing else. */
function openError(status, code) {
  return new Response(JSON.stringify({ ok: false, code }), {
    status,
    headers: Object.freeze({
      ...OPEN_SECURITY_HEADERS,
      'Content-Type': JSON_CONTENT_TYPE,
    }),
  });
}

const CITATION_STATUS = Object.freeze({
  CITATION_MALFORMED: 400,
  CITATION_BAD_SIGNATURE: 403,
  CITATION_EXPIRED: 410,
});

// "It is not there (any more)" is a 404; "you may not" is a 403. Both are
// denials, so an unknown code falls back to 403 rather than leaking existence.
const NOT_FOUND_CODES = new Set([
  'RESOURCE_NOT_FOUND', 'STALE_RESOURCE', 'TARGET_NOT_FOUND', 'DOCUMENT_NOT_FOUND',
]);

function statusForDenial(code) {
  return NOT_FOUND_CODES.has(code) ? 404 : 403;
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return typeof value === 'string' && value ? value : undefined;
  }
  if (typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === name && typeof value === 'string' && value) return value;
  }
  return undefined;
}

function byteChunk(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  throw new TypeError('fetchSigned yielded a non-byte chunk');
}

function singleChunkStream(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Adapt the injected upstream body to a web stream.
 *
 * The stream is **pull-driven**: one `next()` per consumer read (plus the one
 * chunk the default queue buffers), so a 2 GiB file never becomes a 2 GiB Buffer in
 * the Host. That is the whole point of proxying instead of redirecting.
 */
function toWebStream(source) {
  if (source === undefined || source === null) return null;
  if (typeof source.getReader === 'function') return source;
  if (source instanceof Uint8Array) return singleChunkStream(source);
  if (source instanceof ArrayBuffer) return singleChunkStream(new Uint8Array(source));
  if (typeof source[Symbol.asyncIterator] !== 'function') {
    throw new TypeError('fetchSigned body must be a byte stream, bytes, or an async iterable');
  }
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      let step;
      try {
        step = await iterator.next();
      } catch (error) {
        controller.error(error);
        return;
      }
      if (step.done) {
        controller.close();
        return;
      }
      controller.enqueue(byteChunk(step.value));
    },
    async cancel(reason) {
      try {
        await iterator.return?.(reason);
      } catch {
        // The source is already failing; there is nothing left to release.
      }
    },
  });
}

/**
 * The citation token of a request, from the shapes a DSH router actually hands us.
 *
 * Accepted: `{token}`, `{params:{citationId}}`, `{query:{c}}`, a URL/path string,
 * and a WHATWG `Request` (which has `.url`). Anything unusable becomes `''` and
 * therefore `CITATION_MALFORMED` — the handler never guesses.
 */
export function readCitationToken(request) {
  if (request === null || typeof request !== 'object') return '';
  const clamp = (value) => (typeof value === 'string' ? value.trim().slice(0, 8_192) : '');
  const direct = clamp(request.token);
  if (direct) return direct;
  if (request.params && typeof request.params === 'object') {
    for (const key of ['citationId', 'citation', 'token']) {
      const value = clamp(request.params[key]);
      if (value) return value;
    }
  }
  if (request.query && typeof request.query === 'object') {
    const value = clamp(request.query.c) || clamp(request.query.citationId);
    if (value) return value;
  }
  const raw = typeof request.url === 'string' ? request.url : '';
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw, 'http://127.0.0.1');
  } catch {
    return '';
  }
  const fromQuery = clamp(parsed.searchParams.get('c') ?? '');
  if (fromQuery) return fromQuery;
  const segments = parsed.pathname.split('/').filter(Boolean);
  const last = segments.at(-1);
  if (!last || last === 'open') return '';
  try {
    return clamp(decodeURIComponent(last));
  } catch {
    return '';
  }
}

/**
 * A download URL the Host is willing to fetch.
 *
 * Defence in depth behind the transport's own allowlist: HTTPS only (loopback HTTP
 * is tolerated so a local test or a debug proxy can be used), and no `userinfo` —
 * a credential embedded in a URL is exactly what must not be signed over.
 */
function safeDownloadUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 8_192) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return url.toString();
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === 'localhost';
  return url.protocol === 'http:' && loopback ? url.toString() : null;
}

function citationCodeOf(error) {
  const code = error?.code;
  return typeof code === 'string' && Object.hasOwn(CITATION_STATUS, code) ? code : undefined;
}

/**
 * Build the route handler.
 *
 * @param {object} options
 * @param {Function} options.decodeCitation `({token, now}) => {ok, payload?, code?, reason?}`
 * @param {Function} options.decodeVerifier
 *   `async ({payload, request}) => {ok, code?}` — re-verifies Grant / account epoch /
 *   root / ancestor chain / revision against the live cloud.
 * @param {Function} options.resolveDownload
 *   `async ({payload}) => {url, contentType, fileName, bytes?}` — a *fresh* signed
 *   address, used once and never echoed.
 * @param {Function} options.fetchSigned
 *   `async ({url, signal}) => {status, headers, body}` — the controlled download
 *   channel (allowlist, per-hop HTTPS, size cap and timeout live there).
 * @param {Function} [options.decideDisposition] policy override (defaults to
 *   `decideDisposition`), so a deployment can choose 415 over forced download.
 * @param {() => number} [options.now] injected clock
 * @returns {(request: object) => Promise<Response>}
 */
export function createOpenHandler({
  decodeCitation: decode,
  decodeVerifier,
  resolveDownload,
  fetchSigned,
  decideDisposition: decideDispositionFor = decideDisposition,
  now = Date.now,
} = {}) {
  for (const [name, value] of Object.entries({
    decodeCitation: decode, decodeVerifier, resolveDownload, fetchSigned, decideDisposition: decideDispositionFor,
  })) {
    if (typeof value !== 'function') throw new TypeError(`${name} must be a function`);
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  return async function handleOpen(request) {
    const token = readCitationToken(request);

    let decoded;
    try {
      decoded = await decode({ token, now });
    } catch (error) {
      // A decoder that throws is a Host misconfiguration (e.g. a weak secret). A 500
      // with a stack would be the worst possible answer here, so it fails closed.
      return openError(403, citationCodeOf(error) ?? 'CITATION_BAD_SIGNATURE');
    }
    if (!decoded || decoded.ok !== true || decoded.payload === null || typeof decoded.payload !== 'object') {
      const code = typeof decoded?.code === 'string' && Object.hasOwn(CITATION_STATUS, decoded.code)
        ? decoded.code
        : 'CITATION_MALFORMED';
      return openError(CITATION_STATUS[code] ?? 400, code);
    }
    const payload = decoded.payload;

    let verified;
    try {
      verified = await decodeVerifier({ payload, request });
    } catch {
      // Fail closed: an unreachable verifier is a denial, not an allow.
      return openError(403, 'SCOPE_NOT_GRANTED');
    }
    if (!verified || verified.ok !== true) {
      const code = typeof verified?.code === 'string' && verified.code ? verified.code : 'SCOPE_NOT_GRANTED';
      return openError(statusForDenial(code), code);
    }

    let download;
    try {
      download = await resolveDownload({ payload });
    } catch {
      return openError(502, 'UPSTREAM_REJECTED');
    }
    const url = safeDownloadUrl(download?.url);
    if (!url) return openError(502, download?.url === undefined ? 'UPSTREAM_REJECTED' : 'UNSAFE_URL');

    let disposition;
    try {
      disposition = decideDispositionFor({
        contentType: download.contentType,
        fileName: download.fileName,
      });
    } catch {
      // A policy that cannot decide must not fall through to "serve it": the only
      // safe reading of "no disposition" is that the metadata was unusable.
      return openError(502, 'UPSTREAM_REJECTED');
    }
    if (disposition.mode === 'reject') {
      return openError(415, disposition.code ?? 'ACTIVE_CONTENT_BLOCKED');
    }

    // A caller that already holds the bytes (a small file read on verification) needs
    // no second fetch; nothing is buffered here that was not buffered already.
    if (download.bytes instanceof Uint8Array) {
      return new Response(download.bytes, { status: 200, headers: disposition.headers });
    }
    if (ArrayBuffer.isView(download.bytes) || download.bytes instanceof ArrayBuffer) {
      return new Response(byteChunk(download.bytes), { status: 200, headers: disposition.headers });
    }

    let upstream;
    try {
      upstream = await fetchSigned({ url, signal: request?.signal });
    } catch {
      return openError(502, 'UPSTREAM_REJECTED');
    }
    if (!upstream || !Number.isSafeInteger(upstream.status)) return openError(502, 'UPSTREAM_REJECTED');
    if (upstream.status < 200 || upstream.status > 299) return openError(502, 'UPSTREAM_REJECTED');
    // We serve decoded bytes and never forward `content-encoding`, so a compressed
    // upstream body would arrive as corruption; refuse instead of guessing.
    const encoding = headerValue(upstream.headers, 'content-encoding');
    if (encoding && encoding.toLowerCase() !== 'identity') return openError(502, 'UPSTREAM_REJECTED');

    let body;
    try {
      body = toWebStream(upstream.body);
    } catch {
      return openError(502, 'UPSTREAM_REJECTED');
    }
    return new Response(body, { status: 200, headers: disposition.headers });
  };
}

function hashPrefix(value) {
  const text = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value));
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * The *only* form of a download URL or a file name that may enter an access log
 * (DESIGN §10 items 2 and 5). A stable 16-hex prefix is enough to correlate two
 * lines for the same file, and it is not enough to recover either value.
 *
 * @param {{url?: string, fileName?: string}} values
 * @returns {{urlHash: string, fileNameHash: string}}
 */
export function redactForLog({ url, fileName } = {}) {
  return Object.freeze({ urlHash: hashPrefix(url), fileNameHash: hashPrefix(fileName) });
}
