import {
  CdpTargetPool,
  createEcpanCloudAdapter,
  portalCookieAccountResolver,
} from '../../vendor/ecpan-cloud/adapter/src/index.js';
import { CloudError } from '../contract/index.mjs';
// The group-disk path is imported, not retyped: the provider and the lister must
// post to byte-identical URLs, and one frozen constant is the only way to keep
// that true when either side changes.
import { GROUP_DISK_LIST_PATH } from './group-disk-lister.mjs';

export const DEFAULT_ECPAN_CDP_ORIGIN = 'http://127.0.0.1:9222';

/** Page request ceiling for one `groupDisk.list` POST (mirrors the portal fetch). */
const GROUP_DISK_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The only call-level arguments `groupDisk.list` accepts.
 *
 * Everything else — most importantly any `url`/`path` — is refused rather than
 * ignored, so a caller can never believe it redirected the request.
 */
const GROUP_DISK_CALL_KEYS = Object.freeze(['providerId', 'botId', 'body']);

/**
 * Body fields that read like an endpoint override. They are dropped before the
 * body is serialized: the request path is a module constant, and no field of a
 * caller-supplied body may reach the page as an address.
 */
const GROUP_DISK_PATH_OVERRIDE_KEYS = Object.freeze([
  'url', 'path', 'endpoint', 'href', 'uri', 'targetUrl',
]);

function cleanId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  return String(value).trim();
}

function providerIdFrom(input, options) {
  return input?.providerId ?? input?.botId ?? options?.providerId ?? options?.botId;
}

function publicInput(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new CloudError('INVALID_ARGUMENT', 'Cloud transport input must be an object.');
  }
  const { providerId: _providerId, botId: _botId, ...output } = input;
  return output;
}

function transportUnavailable(message, reason) {
  return new CloudError('ecpan-cloud-transport-unavailable', message, { reason });
}

function invalidGroupDiskArgument(message, reason) {
  return new CloudError('INVALID_ARGUMENT', message, { reason });
}

/**
 * Validate one `groupDisk.list` call and return the exact body to post.
 *
 * The endpoint path is a module constant and is never a parameter, so this is the
 * only place a caller's input is folded into the request: anything that could name
 * a different address (`url`, `path`, …) is refused at the call level and stripped
 * from the body.
 */
function groupDiskRequestBody(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalidGroupDiskArgument('Cloud transport input must be an object.', 'invalid-argument');
  }
  for (const key of Object.keys(input)) {
    if (!GROUP_DISK_CALL_KEYS.includes(key)) {
      throw invalidGroupDiskArgument(
        `groupDisk.list accepts only ${GROUP_DISK_CALL_KEYS.join(', ')}; "${key}" cannot change the request.`,
        'unexpected-argument',
      );
    }
  }
  const body = input.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidGroupDiskArgument('groupDisk.list requires a JSON object body.', 'invalid-body');
  }
  const forwarded = {};
  let forwardedCount = 0;
  for (const [key, value] of Object.entries(body)) {
    if (GROUP_DISK_PATH_OVERRIDE_KEYS.includes(key)) continue;
    forwarded[key] = value;
    forwardedCount += 1;
  }
  if (forwardedCount === 0) {
    throw invalidGroupDiskArgument('groupDisk.list requires a non-empty body.', 'empty-body');
  }
  return Object.freeze(forwarded);
}

/** Serialize the validated body once, so validation and posting cannot diverge. */
function serializeGroupDiskBody(body) {
  try {
    const serialized = JSON.stringify(body);
    if (typeof serialized !== 'string') throw new TypeError('The body is not serializable.');
    return serialized;
  } catch {
    throw invalidGroupDiskArgument('The groupDisk.list body is not JSON serializable.', 'body-not-serializable');
  }
}

/**
 * Build the page-bound request expression.
 *
 * It runs through the very seam the vendored `portalFetch` uses — the `portal`
 * target of the plugin-owned CDP pool (`transport.js:124-129`) — so it is the same
 * page and the same cookies, but with the fixed path above instead of the
 * `PORTAL_READ_METHODS` allowlist that endpoint is absent from.
 */
function groupDiskRequestExpression(serializedBody) {
  return `(async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ${JSON.stringify(GROUP_DISK_REQUEST_TIMEOUT_MS)});
  try {
    const response = await fetch(${JSON.stringify(GROUP_DISK_LIST_PATH)}, {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json;charset=UTF-8' },
      body: ${JSON.stringify(serializedBody)},
      signal: controller.signal
    });
    const text = await response.text();
    let json = null;
    let parseError = false;
    try { json = JSON.parse(text); } catch { parseError = true; }
    return {
      status: response.status,
      ok: response.ok,
      redirected: response.redirected,
      parseError,
      json
    };
  } catch {
    return { transportError: true };
  } finally {
    clearTimeout(timer);
  }
})()`;
}

/**
 * Owns the cloud-only CDP pool and publishes the read-only cloud transport.
 *
 * The official connector remains the sole EcpanChannel/message-binding owner.
 * This class never constructs a channel, subscribes to messages, or closes the
 * shared client. Its pool is created lazily on the first operation and is closed
 * with the plugin. Every operation resolves the current connector handle first.
 */
export class EcpanCloudTransportProvider {
  #connection;
  #poolFactory;
  #adapterFactory;
  #portalAccountResolver;
  #cdp;
  #downloader;
  #logger;
  #records = new Map();
  #retiring = new Set();
  #closed = false;

  constructor({
    connection,
    poolFactory = (options) => new CdpTargetPool(options),
    adapterFactory = createEcpanCloudAdapter,
    portalAccountResolver = portalCookieAccountResolver,
    cdp = {},
    downloader,
    logger = null,
  } = {}) {
    if (!connection || typeof connection.resolve !== 'function') {
      throw new TypeError('EcpanCloudTransportProvider requires a live connection resolver.');
    }
    if (typeof poolFactory !== 'function' || typeof adapterFactory !== 'function'
      || typeof portalAccountResolver !== 'function') {
      throw new TypeError('Cloud transport factories and portal account resolver must be functions.');
    }
    this.#connection = connection;
    this.#poolFactory = poolFactory;
    this.#adapterFactory = adapterFactory;
    this.#portalAccountResolver = portalAccountResolver;
    this.#cdp = { origin: DEFAULT_ECPAN_CDP_ORIGIN, ...cdp };
    this.#downloader = downloader;
    this.#logger = logger;

    const invoke = (domain, method) => (input, options) => this.#invoke(domain, method, input, options);
    this.service = Object.freeze({
      drive: Object.freeze({
        list: invoke('drive', 'list'),
        getFileInfo: invoke('drive', 'getFileInfo'),
        getParents: invoke('drive', 'getParents'),
        capacity: invoke('drive', 'capacity'),
        downloadFile: invoke('drive', 'downloadFile'),
        read: invoke('drive', 'downloadFile'),
      }),
      groups: Object.freeze({
        list: invoke('groups', 'list'),
        listFiles: invoke('groups', 'list'),
        listDirectories: invoke('groups', 'listDirectories'),
        getPath: invoke('groups', 'getPath'),
        getFile: invoke('groups', 'getFile'),
        downloadFile: invoke('groups', 'downloadFile'),
        read: invoke('groups', 'downloadFile'),
      }),
      /**
       * Cloud-disk group spaces (`diskType=2`). Deliberately not routed through
       * `#invoke`: no vendored adapter method answers this request, and naming the
       * IM `groups` adapter here would read the wrong corpus.
       */
      groupDisk: Object.freeze({
        list: (input) => this.#groupDiskPost(input),
      }),
      collaboration: Object.freeze({
        list: invoke('collaboration', 'list'),
        getPermissions: invoke('collaboration', 'getPermissions'),
        getFileInfo: invoke('collaboration', 'getFileInfo'),
        downloadFile: invoke('collaboration', 'downloadFile'),
        read: invoke('collaboration', 'downloadFile'),
      }),
      wps: Object.freeze({
        readWord: invoke('wps', 'readWord'),
        listExcelSheets: invoke('wps', 'listExcelSheets'),
        readExcel: invoke('wps', 'readExcel'),
        waitForPersistence: invoke('wps', 'waitForPersistence'),
      }),
      status: () => this.status(),
    });
  }

  status() {
    return Object.freeze({
      available: !this.#closed,
      closed: this.#closed,
      cachedAccounts: this.#records.size,
      connectionOwner: 'ctx.ecpanClient',
      cloudPoolOwner: '@tigaly/dsh-ecpan-cloud',
    });
  }

  async #closeRecord(record) {
    const errors = await Promise.allSettled([
      Promise.resolve().then(() => record.adapter?.close?.()),
      Promise.resolve().then(() => record.pool?.close?.()),
    ]);
    for (const result of errors) {
      if (result.status === 'rejected') {
        this.#logger?.warn?.('[ecpan-cloud] failed to close a cloud target pool', result.reason?.code ?? 'close-failed');
      }
    }
  }

  #retire(record) {
    if (!record) return;
    const retiring = this.#closeRecord(record).finally(() => this.#retiring.delete(retiring));
    this.#retiring.add(retiring);
  }

  #recordFor(handle) {
    if (this.#closed) {
      throw transportUnavailable('The cloud transport provider is closed.', 'transport-provider-closed');
    }
    const channel = handle.channel;
    if (!channel || typeof channel.readIdentity !== 'function') {
      throw transportUnavailable(
        'The official connector channel cannot re-read the signed-in identity.',
        'identity-check-unavailable',
      );
    }
    const previous = this.#records.get(handle.providerId);
    if (previous && previous.channel === channel && previous.cloudSubject === handle.cloudSubject
      && previous.connectionGeneration === handle.connectionGeneration) return previous;

    const cloudSubject = handle.cloudSubject;
    const accountResolver = async (target, evaluate) => {
      const [evidence, identity] = await Promise.all([
        this.#portalAccountResolver(target, evaluate),
        channel.readIdentity({}),
      ]);
      const evidenceId = cleanId(evidence?.accountId ?? evidence?.userId ?? evidence?.uid);
      if (!evidenceId || evidenceId !== cloudSubject || cleanId(identity?.userId ?? identity?.accountId) !== cloudSubject) {
        throw new CloudError('ACCOUNT_MISMATCH', 'The cloud target account does not match the official connector.', {
          reason: 'cloud-target-account-mismatch',
        });
      }
      return { accountId: cloudSubject };
    };
    const targetOptions = Object.fromEntries(['im', 'portal', 'wps'].map((kind) => [kind, {
      expectedAccount: cloudSubject,
      accountResolver,
    }]));

    let pool;
    let adapter;
    try {
      pool = this.#poolFactory({ ...this.#cdp });
      adapter = this.#adapterFactory({
        pool,
        targetOptions,
        ...(this.#downloader ? { downloader: this.#downloader } : {}),
      });
    } catch (error) {
      this.#retire({ pool, adapter });
      throw error;
    }
    if (!adapter || typeof adapter !== 'object') {
      this.#retire({ pool, adapter });
      throw new TypeError('The cloud adapter factory returned no adapter.');
    }
    const record = {
      pool,
      adapter,
      channel,
      cloudSubject,
      connectionGeneration: handle.connectionGeneration,
      // Kept so a domain that drives the pool directly (`groupDisk`) uses the same
      // `expectedAccount` + `accountResolver` gate the vendored adapter gets.
      targetOptions,
    };
    this.#records.set(handle.providerId, record);
    this.#retire(previous);
    return record;
  }

  async #invoke(domain, method, input, options) {
    if (this.#closed) {
      throw transportUnavailable('The cloud transport provider is closed.', 'transport-provider-closed');
    }
    const providerId = providerIdFrom(input, options);
    const handle = await this.#connection.resolve({ providerId });
    const record = this.#recordFor(handle);
    const fn = record.adapter?.[domain]?.[method];
    if (typeof fn !== 'function') {
      throw transportUnavailable(
        `The vendored cloud adapter does not implement ${domain}.${method}.`,
        'transport-method-missing',
      );
    }
    const reference = publicInput(input);
    if (method === 'downloadFile') {
      const downloadOptions = publicInput(options);
      return fn.call(record.adapter[domain], reference, downloadOptions);
    }
    if (method === 'capacity') return fn.call(record.adapter[domain]);
    return fn.call(record.adapter[domain], reference);
  }

  /**
   * List one page of a cloud-disk group space (`diskType=2`).
   *
   * This is the one operation no vendored adapter method can serve: the adapter's
   * `groups` domain is the **IM** group space, and `portalFetch` refuses any path
   * outside `PORTAL_READ_METHODS`, which does not contain the group endpoint. The
   * request therefore runs on the pool's `portal` target directly — same page, same
   * cookies, same identity gate — and the parsed JSON envelope is returned to the
   * caller unchanged so `group-disk-lister.mjs` validates `code`/`var` itself.
   *
   * Failure is always named: a dead pool/page, a non-2xx status, a redirect and a
   * non-JSON body each raise their own error. An empty object is never returned in
   * place of a response, because "the read failed" and "this folder is empty" must
   * stay distinguishable.
   */
  async #groupDiskPost(input) {
    if (this.#closed) {
      throw transportUnavailable('The cloud transport provider is closed.', 'transport-provider-closed');
    }
    const body = groupDiskRequestBody(input);
    const providerId = providerIdFrom(input);
    const handle = await this.#connection.resolve({ providerId });
    const record = this.#recordFor(handle);
    const pool = record.pool;
    if (!pool || typeof pool.evaluateRead !== 'function') {
      throw transportUnavailable(
        'The cloud target pool cannot evaluate a page request.',
        'page-evaluation-unavailable',
      );
    }
    const expression = groupDiskRequestExpression(serializeGroupDiskBody(body));
    let result;
    try {
      result = await pool.evaluateRead('portal', expression, {
        timeoutMs: GROUP_DISK_REQUEST_TIMEOUT_MS + 1_000,
        target: record.targetOptions.portal,
      });
    } catch (error) {
      // An identity refusal is the real reason; restating it as "transport down"
      // would hide an account mismatch behind a retryable-looking failure.
      if (error instanceof CloudError && error.code === 'ACCOUNT_MISMATCH') throw error;
      throw transportUnavailable('The cloud page could not run the group disk request.', 'page-evaluation-failed');
    }
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new CloudError('UPSTREAM_REJECTED', 'The group disk page evaluation returned no result object.', {
        reason: 'invalid-page-result',
      });
    }
    if (result.transportError === true) {
      throw transportUnavailable('The group disk request failed or timed out in the page.', 'portal-fetch-failed');
    }
    if (result.redirected === true) {
      throw new CloudError('UPSTREAM_REJECTED', 'The group disk endpoint answered with a redirect.', {
        reason: 'portal-redirect-refused',
      });
    }
    if (result.status !== 200 || result.ok !== true) {
      const status = Number.isSafeInteger(result.status) ? result.status : 0;
      if (status === 401 || status === 403) {
        throw new CloudError('AUTH_REQUIRED', `The portal session rejected the group disk request (HTTP ${status}).`, {
          reason: `portal-http-${status}`,
        });
      }
      throw new CloudError('UPSTREAM_REJECTED', `The group disk endpoint returned HTTP ${status}.`, {
        reason: `portal-http-${status}`,
      });
    }
    if (result.parseError === true) {
      throw new CloudError('UPSTREAM_REJECTED', 'The group disk endpoint returned non-JSON content.', {
        reason: 'portal-non-json',
      });
    }
    const payload = result.json;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new CloudError('UPSTREAM_REJECTED', 'The group disk endpoint returned a non-object JSON payload.', {
        reason: 'invalid-json-payload',
      });
    }
    return payload;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const records = [...this.#records.values()];
    this.#records.clear();
    await Promise.all([
      ...records.map((record) => this.#closeRecord(record)),
      ...this.#retiring,
    ]);
  }
}

export function createEcpanCloudTransportProvider(options) {
  return new EcpanCloudTransportProvider(options);
}
