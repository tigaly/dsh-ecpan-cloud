/**
 * `GET /plugins/ecpan-kb/open/<citationId>` on the **real** Host router.
 *
 * `open.mjs` owns every security decision of the route — the MIME policy, the
 * `no-store`/`nosniff`/`sandbox` headers, the code-only error bodies, the
 * `redactForLog` hashes — and this module only wires it to a live Host. The
 * separation is deliberate: `open.mjs` stays pure and testable without a Cordis
 * context, and everything that *can* be wrong about a deployment (no secret, no
 * WebServer, no download allowlist, no runtime identity) is decided here, once.
 *
 * ## What the route is registered *as* (read from the running 0.3.0-rc.2 install)
 *
 * `ctx.webServer.register(route)` takes a `WebRoute | WebResourceRoute`:
 *
 * ```ts
 * type WebRouteKind = 'exact' | 'prefix'
 * type WebAuthPolicy = 'anonymous' | 'required' | 'deny'
 * interface WebResourceRoute {
 *   kind: WebRouteKind
 *   path: string
 *   resource: (request: Request, peer?: PeerScope) => Promise<Response>
 *   auth?: WebAuthPolicy | ((request: WebAuthRequest) => WebAuthPolicy)
 * }
 * ```
 *
 * and matching is `exact.get(pathname)`, then the **longest registered prefix**
 * with `pathname === prefix || pathname.startsWith(prefix + '/')`
 * (`@deepseek-ai/dsh-host-webserver/lib/index.js:678-688`). A missing `auth`
 * defaults to `'required'` and is then resolved by the `webserver/authorize`
 * waterfall (`:653-677`); a resource receives a Fetch `Request` and only GET/HEAD
 * (`:698-712`).
 *
 * **There is no route *pattern*.** `:citationId` in the documented route identity
 * (`open.mjs` `OPEN_ROUTE`) is a parameter name, not a matcher: registering the
 * literal string would create an entry no request can ever equal or prefix-match.
 * The route is therefore registered once, as `prefix` + {@link KB_OPEN_ROUTE_PREFIX},
 * and the handler parses the token out of the last path segment itself
 * (`open.mjs` `readCitationToken`). Registering the literal identity as well would
 * have made "the route is registered" pass while "a click works" stayed false —
 * the exact class of green-but-dead this task exists to remove.
 *
 * ## Why nothing here fetches a signed URL
 *
 * DESIGN §7.5 item 3 says the Host proxies instead of redirecting, and §10 item 2
 * says a signed address may never leave the process. The plugin's own download
 * capability (`knowledge.read` → the vendored adapter → `secureDownload`) already
 * enforces an exact host allowlist, a byte ceiling and a hash check, and it hands
 * back a **leased local artifact**; the signed address it used never leaves that
 * call. So the fresh fetch this route performs *is* the service call, and the
 * bytes it streams are the leased artifact. `fetchSigned` is therefore an
 * in-process channel over the lease, not an outbound `fetch`: it cannot be
 * pointed at an attacker's URL because it never reads a URL at all — it reads a
 * one-shot capability issued by `resolveDownload` microseconds earlier.
 */

import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';

import { knowledgeRootsFromGrant } from '../cloud/knowledge.mjs';
import { createCallContext } from '../contract/index.mjs';
import { CITATION_SECRET_MIN_LENGTH, decodeCitation } from './citation.mjs';
import { createOpenHandler } from './open.mjs';

/**
 * The registrable route: the documented identity without its parameter segment.
 *
 * `OPEN_ROUTE` is `/plugins/ecpan-kb/open/:citationId`; the router has no pattern
 * matching, so this prefix plus the handler's own token parsing is the only form
 * that can answer a real click.
 */
export const KB_OPEN_ROUTE_PREFIX = '/plugins/ecpan-kb/open';

/** The switch's one auth policy: a citation is a handle, never a capability. */
export const KB_OPEN_ROUTE_AUTH = 'required';

/** Env fallback for the citation key, the same variable the service reads. */
export const CITATION_SECRET_ENV = 'ECPAN_CITATION_SECRET';

/** Env fallback for the download allowlist (`host,host`), optional. */
export const CITATION_DOWNLOAD_HOSTS_ENV = 'ECPAN_CITATION_DOWNLOAD_HOSTS';

/**
 * The in-process artifact channel.
 *
 * `resolveDownload` mints one capability per request and `fetchSigned` redeems it
 * exactly once. The address is deliberately a loopback form so it passes
 * `open.mjs`'s `safeDownloadUrl` (which tolerates loopback HTTP for exactly this
 * kind of local hand-off); **nothing listens on it**, and it is never returned to
 * a client, written to a log, or handed to `fetch`. `redactForLog` hashes it if it
 * ever reaches an access log.
 */
const ARTIFACT_CHANNEL_ORIGIN = 'http://127.0.0.1';
const ARTIFACT_CHANNEL_PATH = '/plugins/ecpan-kb/artifact/';

/** How long a minted channel — and with it the lease — stays redeemable. */
const ARTIFACT_CHANNEL_TTL_MS = 60_000;

/** The Service ceiling for one download; the service enforces its own smaller max. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** The one action a knowledge read is authorized under. */
const KNOWLEDGE_READ_SCOPE = 'knowledge.read';

/**
 * An exact hostname: labels of letters/digits/hyphen, dot-separated, no scheme,
 * no port, no userinfo, no wildcard, no path. Anything else is dropped, never
 * repaired — a "repaired" allowlist entry is still a decision nobody made.
 */
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;

/**
 * Content types this route is willing to *name* for a file.
 *
 * It is a naming aid, not the security decision: `decideDisposition` re-derives
 * inline/attachment from the type and forces everything unknown, HTML, SVG and
 * Office to `attachment`. A file whose extension is absent gets
 * `application/octet-stream`, which is the attachment arm.
 */
const CONTENT_TYPES = Object.freeze({
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/plain',
  log: 'text/plain',
  csv: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
});

function contentTypeOf(fileName) {
  if (typeof fileName !== 'string') return 'application/octet-stream';
  const dot = fileName.lastIndexOf('.');
  if (dot < 0 || dot === fileName.length - 1) return 'application/octet-stream';
  const extension = fileName.slice(dot + 1).toLowerCase();
  return CONTENT_TYPES[extension] ?? 'application/octet-stream';
}

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

/**
 * The citation key: `config.citationSecret` first, then
 * `ECPAN_CITATION_SECRET` — the same two sources `service.mjs` reads, so a token
 * minted by the service and a token verified here can never disagree.
 *
 * @returns {string|null} the key, or `null` when none is configured
 */
export function readCitationSecret({ config, env = process.env } = {}) {
  const configured = isObjectLike(config) ? config.citationSecret : undefined;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  const fromEnv = isObjectLike(env) ? env[CITATION_SECRET_ENV] : undefined;
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : null;
}

/**
 * The download allowlist, **narrowed only**.
 *
 * The service refuses a download without a non-empty, exact host whitelist
 * (`cloud/service.mjs:716-718`), and that refusal is the last line of defence
 * against a redirect to an arbitrary host. This function therefore only ever
 * removes entries: a scheme, userinfo, a wildcard, a port, a path, whitespace or
 * any non-hostname character disqualifies an entry instead of being sanitized
 * into something that still matches. An empty result means "no host is allowed",
 * which the caller turns into a named refusal.
 *
 * @returns {{hosts: string[], dropped: number}} the exact hosts, and how many
 *   configured entries were refused (never their text — a typo may be a secret's
 *   neighbour, and the count is all an operator needs to look at the config)
 */
function normalizeDownloadHosts(source) {
  const entries = typeof source === 'string'
    ? source.split(',')
    : Array.isArray(source) ? source : [];
  const hosts = [];
  let dropped = 0;
  for (const entry of entries) {
    if (typeof entry !== 'string') {
      dropped += 1;
      continue;
    }
    const host = entry.trim().toLowerCase();
    if (!host || host.length > 253 || !HOSTNAME.test(host)) {
      dropped += 1;
      continue;
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return { hosts, dropped };
}

/** One named refusal: the handler turns it into a code-only body, never a message. */
function refusal(code, reason) {
  const error = new Error(reason === undefined ? code : `${code}: ${reason}`);
  error.code = code;
  if (reason !== undefined) error.reason = reason;
  return error;
}

/**
 * Register the open route on a live Host.
 *
 * @param {object} options
 * @param {object} options.ctx the Cordis context (must expose `webServer`)
 * @param {object} options.service the cloud facade (`knowledge.read`, `grants`,
 *   `account`)
 * @param {string|(() => string)} [options.secret] the citation key; when omitted
 *   `readCitationSecret` is used. A missing or too-short key means **no route**
 * @param {object} [options.config] the plugin config (secret fallback source)
 * @param {object} [options.env] environment fallback source
 * @param {object} [options.logger] Host logger; refusals are logged by code only
 * @param {object} [options.download] `{ allowedHosts, maxBytes }`
 * @param {() => number} [options.now] injected clock
 * @returns {{registered: boolean, reason?: string, prefix?: string, auth?: string,
 *   dispose?: () => void, handler?: (request: object) => Promise<Response>}}
 */
export function registerKbOpenRoute({
  ctx = null,
  service = null,
  secret,
  config = null,
  env = process.env,
  logger = null,
  download = {},
  now = Date.now,
} = {}) {
  const log = isObjectLike(logger) ? logger : null;
  const refuse = (reason, detail) => {
    try {
      log?.error?.(`[ecpan-kb] open route NOT registered: ${reason}`, detail);
    } catch {
      // A logging sink must never decide whether the plugin loads.
    }
    return Object.freeze({ registered: false, reason });
  };

  const webServer = isObjectLike(ctx)
    ? (ctx.webServer ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined))
    : undefined;
  if (!isObjectLike(webServer) || typeof webServer.register !== 'function') {
    // Not an error: a Host without a browser carrier (Electron, a CLI, a unit test
    // context) has no route table to register into, and the rest of the plugin
    // must still load.
    return refuse('web-server-unavailable');
  }
  if (!isObjectLike(service) || !isObjectLike(service.knowledge) || typeof service.knowledge.read !== 'function') {
    return refuse('knowledge-read-unavailable');
  }

  let key = secret;
  if (typeof key === 'function') {
    try {
      key = key();
    } catch (error) {
      return refuse('citation-secret-missing', error?.code);
    }
  }
  if (key === undefined || key === null) key = readCitationSecret({ config, env });
  if (typeof key !== 'string' || key.length === 0) {
    // Fail closed and stay quiet on the wire: without a key every token would be
    // unverifiable, so the only honest deployment is "no route at all".
    return refuse('citation-secret-missing');
  }
  if (key.length < CITATION_SECRET_MIN_LENGTH) {
    // A short key is not a weaker route, it is a guessable document capability.
    // Refused here rather than per request so the misconfiguration is visible once.
    return refuse('citation-secret-too-weak', CITATION_SECRET_MIN_LENGTH);
  }

  const downloadOptions = isObjectLike(download) ? download : {};
  const hosts = normalizeDownloadHosts(
    downloadOptions.allowedHosts ?? (isObjectLike(env) ? env[CITATION_DOWNLOAD_HOSTS_ENV] : undefined),
  );
  const maxBytes = Number.isSafeInteger(downloadOptions.maxBytes) && downloadOptions.maxBytes > 0
    ? downloadOptions.maxBytes
    : DEFAULT_MAX_BYTES;
  if (hosts.dropped > 0) {
    try {
      // Count only: an operator needs to know the allowlist was not taken as
      // written, not to have a possibly-mistyped host echoed into the log.
      log?.warn?.(`[ecpan-kb] refused ${hosts.dropped} unusable citation download host entr(y/ies)`,
        CITATION_DOWNLOAD_HOSTS_ENV);
    } catch {
      // ditto
    }
  }
  if (hosts.hosts.length === 0) {
    // Registration still happens: the route is auth-gated and every refusal is a
    // code-only body, so an unconfigured deployment is *closed*, not open. Saying so
    // once at startup is what keeps it from looking like a provider failure later.
    try {
      log?.warn?.('[ecpan-kb] no citation download host allowlist configured; every open will be refused',
        CITATION_DOWNLOAD_HOSTS_ENV);
    } catch {
      // ditto
    }
  }

  /**
   * One-shot capabilities, redeemed by `fetchSigned`.
   *
   * A `Map` rather than a WeakMap because the key is a fresh random string, not an
   * object; entries are removed on redemption, on `dispose`, and by a timer that
   * only ever drops the entry it was created for.
   */
  const channels = new Map();
  const timers = new Set();

  function issueChannel(artifact) {
    const nonce = randomUUID();
    const url = `${ARTIFACT_CHANNEL_ORIGIN}${ARTIFACT_CHANNEL_PATH}${nonce}`;
    const timer = setTimeout(() => {
      channels.delete(nonce);
      timers.delete(timer);
    }, ARTIFACT_CHANNEL_TTL_MS);
    timer.unref?.();
    timers.add(timer);
    channels.set(nonce, { path: artifact.path, bytes: artifact.bytes, timer });
    return url;
  }

  function redeemChannel(url) {
    if (typeof url !== 'string' || !url.startsWith(`${ARTIFACT_CHANNEL_ORIGIN}${ARTIFACT_CHANNEL_PATH}`)) {
      return null;
    }
    const nonce = url.slice(`${ARTIFACT_CHANNEL_ORIGIN}${ARTIFACT_CHANNEL_PATH}`.length);
    const entry = channels.get(nonce);
    if (!entry) return null;
    // One redemption per capability: a replayed request cannot re-read the lease.
    channels.delete(nonce);
    timers.delete(entry.timer);
    clearTimeout(entry.timer);
    return entry;
  }

  /**
   * Per-request facts carried from the verifier to the download.
   *
   * `createOpenHandler` passes only the decoded payload to `resolveDownload`, and
   * the payload is a fresh frozen object per decode, so it is a safe — and
   * garbage-collectable — key for "which token, root and identity this request
   * verified".
   */
  const tokenByPayload = new WeakMap();
  const contextByPayload = new WeakMap();

  const decode = ({ token, now: clock }) => {
    const decoded = decodeCitation({ token, secret: key, now: clock ?? now });
    if (decoded?.ok === true && isObjectLike(decoded.payload)) tokenByPayload.set(decoded.payload, token);
    return decoded;
  };

  /**
   * The identity of the reader, from the **live connection**, never from config.
   *
   * `evaluateCloudAccess` requires `actor === cloudSubject` for the personal space
   * (`cloud/config.mjs:229-231`), and the connection handle derives `cloudSubject`
   * from the provider identity the connector verified
   * (`cloud/connection.mjs:231`, `identity.accountId`). `service.account()` is the
   * one public read of that resolved handle (`cloud/service.mjs:515-526`), so the
   * value is the Host's runtime statement of who is signed in — not a string an
   * operator typed into a config file, which would let a config editor read files
   * as somebody else.
   *
   * @returns {Promise<string|null>} the subject, or `null` when there is none
   */
  async function runtimeSubject(providerId) {
    if (typeof service.account !== 'function') return null;
    try {
      const account = await service.account({ providerId });
      const subject = account?.cloudSubject;
      return typeof subject === 'string' && subject ? subject : null;
    } catch {
      // No live, verified account: the caller is not identified, so a personal
      // space read stays refused (fail-closed) instead of guessing.
      return null;
    }
  }

  /**
   * The cheap half of the re-verification, on every click.
   *
   * It answers "does the Grant this token names still authorize this root, for
   * this provider, in this epoch — and do we know who is asking?" out of the
   * plugin's own stores plus the live identity, with no provider traffic, and it
   * refuses before anything is fetched. The authoritative half (live account
   * epoch, ancestor chain, fresh revision, provider addressing) is the service's
   * four-step re-verification, which runs inside `resolveDownload` because it is
   * what produces the bytes; it cannot be skipped by a caller that reaches this
   * route. Nothing here re-implements Grant evaluation: it calls
   * `knowledgeRootsFromGrant` (the same root derivation the tools gate on) and
   * compares the axes the citation carries.
   */
  async function verifyCitation(payload) {
    if (!isObjectLike(payload)) return { ok: false, code: 'CITATION_MALFORMED' };
    const grantId = payload.grantId;
    if (typeof grantId !== 'string' || !grantId) return { ok: false, code: 'GRANT_NOT_FOUND' };
    let grant;
    try {
      grant = service.grants?.get?.(grantId);
    } catch {
      return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    }
    if (!isObjectLike(grant)) return { ok: false, code: 'GRANT_NOT_FOUND' };
    if (grant.enabled !== true) return { ok: false, code: 'GRANT_DISABLED' };
    if (String(grant.providerId) !== String(payload.providerId)) {
      return { ok: false, code: 'GRANT_PROVIDER_MISMATCH' };
    }
    // The epoch comparison is Grant-side on purpose: a token minted in an earlier
    // account epoch names a Grant that epoch already retired, and the live epoch is
    // re-checked by the service before a byte is served.
    if (grant.accountEpoch !== undefined && String(grant.accountEpoch) !== String(payload.accountEpoch)) {
      return { ok: false, code: 'ACCOUNT_MISMATCH' };
    }
    if (!Array.isArray(grant.scopes) || !grant.scopes.includes(KNOWLEDGE_READ_SCOPE)) {
      return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    }
    const roots = knowledgeRootsFromGrant(grant);
    const root = roots.find((candidate) => candidate.rootId === payload.rootId);
    if (!root) return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    // The group axis exists only for a group-scoped root; a drive root has none and
    // comparing against it would refuse every drive citation.
    if (root.resource?.groupId !== undefined && payload.groupId !== undefined && payload.groupId !== null
      && String(root.resource.groupId) !== String(payload.groupId)) {
      return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    }
    // `dirId` is deliberately NOT compared, because the two values mean different
    // things: a root's `dirId` is the *start* of an authorized subtree ("this folder
    // and everything under it"), while a payload's `dirId` is the folder *the hit was
    // found in*. A recursive hit from a subfolder therefore has a different `dirId` by
    // construction, so an equality test refused every legitimate nested citation with
    // `SCOPE_NOT_GRANTED` — a dead 403 link for a hit the search had just returned.
    //
    // Whether a hit's folder is under the granted one is a question only the provider
    // can answer, and the service already asks it: `groups.path` ancestry for an IM
    // group space (`cloud/service.mjs:1612-1650`) and the folder-segment proof for a
    // cloud-disk space (`:1691-1743`), pinned by
    // `test/knowledge-read-reverify.test.mjs:301-332`. Re-implementing a subtree test
    // here would be a second copy of that proof, which is exactly the "one constraint,
    // one owner" rule this module is built on; so the route checks the *root axis*
    // (`rootId` / kind / `groupId` / `providerId` / `accountEpoch` / `grantId`) and
    // delegates directory membership to the service that fetches the bytes.

    // A personal-drive root is read as the signed-in account, so the identity is
    // resolved here — before any download — and its absence is a denial rather than
    // a read with no actor.
    let actor;
    if (root.resource?.kind === 'drive-root') {
      actor = await runtimeSubject(payload.providerId);
      if (actor === null) return { ok: false, code: 'SCOPE_NOT_GRANTED' };
    }
    contextByPayload.set(payload, Object.freeze({ root, actor }));
    return { ok: true };
  }

  /**
   * Exchange the citation for the **fresh** bytes.
   *
   * The exchange is the service's own `knowledge.read` with the citation attached:
   * it re-runs decode → parserVersion → Grant/epoch/root/ancestry → revision →
   * download, behind its Grant check, its rate limit and its audit line. Reusing it
   * is the point — a second authorizer that agreed with it today would be a second
   * thing to keep in agreement.
   */
  async function resolveDownload({ payload }) {
    const token = tokenByPayload.get(payload);
    if (typeof token !== 'string' || !token) throw refusal('UPSTREAM_REJECTED', 'citation-token-missing');
    const verified = contextByPayload.get(payload);
    if (!isObjectLike(verified)) throw refusal('SCOPE_NOT_GRANTED', 'citation-not-verified');
    if (hosts.hosts.length === 0) {
      throw refusal('UPSTREAM_REJECTED', 'citation-download-hosts-unconfigured');
    }
    const grant = service.grants?.get?.(payload.grantId);
    const callerId = typeof grant?.callerId === 'string' && grant.callerId ? grant.callerId : 'host:ecpan-kb';
    let call;
    try {
      call = createCallContext({
        auth: { kind: 'service', callerId, grantId: payload.grantId },
        requestId: randomUUID(),
        reason: 'kb open route',
      });
    } catch {
      throw refusal('SCOPE_NOT_GRANTED', 'call-context-invalid');
    }
    let envelope;
    try {
      envelope = await service.knowledge.read(call, {
        citationId: token,
        rootId: payload.rootId,
        providerId: payload.providerId,
        // `actor` is the runtime identity resolved during verification; it is never
        // a client value, never a config value, and never read from the token.
        ...(verified.actor === undefined ? {} : { actor: verified.actor }),
        download: { allowedHosts: hosts.hosts, maxBytes },
      });
    } catch (error) {
      // The refusal carries the service's own stable code and reason; `open.mjs`
      // owns what a caller may see of it (a `502 UPSTREAM_REJECTED`, never the
      // message, so "revoked mid-click" and "provider broke" stay indistinguishable
      // to the browser while the audit line keeps the real code).
      const code = typeof error?.code === 'string' && error.code ? error.code : 'UPSTREAM_REJECTED';
      throw refusal(code, typeof error?.reason === 'string' ? error.reason : undefined);
    }
    const artifact = envelope?.data?.artifact;
    if (!isObjectLike(artifact) || typeof artifact.path !== 'string' || !artifact.path) {
      throw refusal('UPSTREAM_REJECTED', 'artifact-missing');
    }
    const metadata = isObjectLike(envelope?.data?.metadata) ? envelope.data.metadata : {};
    const fileName = typeof metadata.fileName === 'string' && metadata.fileName
      ? metadata.fileName
      : typeof metadata.name === 'string' && metadata.name ? metadata.name : 'download';
    return {
      url: issueChannel(artifact),
      contentType: contentTypeOf(fileName),
      fileName,
    };
  }

  /**
   * Redeem one capability and stream the leased file.
   *
   * A pull-driven `createReadStream` (an async iterable of `Uint8Array` chunks)
   * keeps `open.mjs`'s backpressure contract: one chunk per consumer read, never a
   * whole file, whatever its size.
   */
  async function fetchSigned({ url, signal } = {}) {
    const entry = redeemChannel(url);
    if (entry === null) return { status: 502, headers: {}, body: null };
    const stream = createReadStream(entry.path, signal === undefined ? {} : { signal });
    return { status: 200, headers: {}, body: stream };
  }

  const handler = createOpenHandler({
    decodeCitation: decode,
    decodeVerifier: async ({ payload }) => verifyCitation(payload),
    resolveDownload,
    fetchSigned,
    now,
  });

  // One registrable route. `auth: 'required'` is stated rather than left to the
  // router's default, so a reader does not have to know that default to see the
  // gate. `prefix` because a parameterized path cannot be matched at all
  // (`dsh-host-webserver/lib/index.js:678-688`); the handler parses the token from
  // the last segment.
  const route = Object.freeze({
    kind: 'prefix',
    path: KB_OPEN_ROUTE_PREFIX,
    resource: handler,
    auth: KB_OPEN_ROUTE_AUTH,
  });
  let disposeRoute;
  try {
    disposeRoute = webServer.register(route);
  } catch (error) {
    // A duplicate `(kind, path)` is a composition error (another copy of this
    // plugin owns the route); the Host must see it, but a failed open route must
    // not take the cloud facade down with it.
    try {
      log?.error?.('[ecpan-kb] the open route could not be registered', error?.message);
    } catch {
      // ditto
    }
    return Object.freeze({ registered: false, reason: 'route-registration-failed' });
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    channels.clear();
    try {
      disposeRoute();
    } catch {
      // The route table is already gone (Host shutdown).
    }
  };

  return Object.freeze({
    registered: true,
    prefix: KB_OPEN_ROUTE_PREFIX,
    auth: KB_OPEN_ROUTE_AUTH,
    handler,
    route,
    dispose,
  });
}

/** Re-exported so `index.mjs` has one import for the route surface. */
export { createOpenHandler };
