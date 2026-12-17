import { CloudError, ERROR_CODES } from '../../contract/src/index.js';
import { selectEcpanTarget, TARGET_KINDS } from './targets.js';
import { fail, requireObject, requireText } from './utils.js';

function transportError(message, providerCode = 'CDP_FAILED') {
  return fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, message, { providerCode });
}

function targetView(target) {
  let url;
  try { url = new URL(target.url); } catch { url = null; }
  return Object.freeze({
    title: target.title,
    origin: url?.origin ?? null,
    pathname: url?.pathname ?? null,
  });
}

function defaultWebSocketFactory(url) {
  if (typeof globalThis.WebSocket !== 'function') {
    throw transportError('This Node runtime does not provide WebSocket.', 'WEBSOCKET_UNAVAILABLE');
  }
  return new globalThis.WebSocket(url);
}

function asTransportError(error) {
  if (error instanceof CloudError) return error;
  return transportError('The CDP operation failed.', 'CDP_FAILED');
}

/** One WebSocket and one serialized request queue for one discovered target. */
export class CdpConnection {
  #target;
  #webSocketFactory;
  #timeoutMs;
  #connectTimeoutMs;
  #socket;
  #ready;
  #opened = false;
  #closed = false;
  #nextId = 0;
  #pending = new Map();
  #queue = Promise.resolve();
  #contexts = new Map();

  constructor(target, options = {}) {
    requireObject(target, 'target');
    this.#target = target;
    this.#webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1
      || !Number.isSafeInteger(this.#connectTimeoutMs) || this.#connectTimeoutMs < 1) {
      throw new TypeError('CDP timeouts must be positive safe integers.');
    }
    this.#ready = this.#open();
    // A connection that is only constructed for a later probe must not create
    // an unhandled rejection if its socket disappears before the first send.
    this.#ready.catch(() => {});
  }

  static async connect(target, options = {}) {
    const connection = new CdpConnection(target, options);
    try {
      await connection.#ready;
      return connection;
    } catch (error) {
      connection.close();
      throw asTransportError(error);
    }
  }

  get target() {
    return targetView(this.#target);
  }

  get isOpen() {
    return !this.#closed && this.#opened && this.#socket?.readyState === 1;
  }

  async #open() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(transportError('The CDP connection timed out.', 'CDP_CONNECT_TIMEOUT'));
        try { this.#socket?.close(); } catch { /* no-op */ }
      }, this.#connectTimeoutMs);
      const succeed = () => {
        if (settled || this.#closed) return;
        settled = true;
        clearTimeout(timer);
        this.#opened = true;
        resolve();
      };
      const failOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(transportError('The CDP connection closed before it was ready.', 'CDP_CONNECT_CLOSED'));
      };
      try {
        this.#socket = this.#webSocketFactory(this.#target.webSocketDebuggerUrl);
      } catch (error) {
        clearTimeout(timer);
        settled = true;
        reject(asTransportError(error));
        return;
      }
      this.#socket.addEventListener('open', succeed, { once: true });
      this.#socket.addEventListener('error', () => {
        if (!this.#opened) failOpen();
        else this.#invalidate(transportError('The CDP socket failed.', 'CDP_SOCKET_ERROR'));
      });
      this.#socket.addEventListener('close', () => {
        if (!this.#opened) failOpen();
        this.#invalidate(transportError('The CDP connection closed.', 'CDP_CONNECTION_CLOSED'));
      });
      this.#socket.addEventListener('message', (event) => this.#onMessage(event));
      if (this.#socket.readyState === 1) queueMicrotask(succeed);
    });
  }

  #onMessage(event) {
    let payload;
    try {
      payload = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (payload.id !== undefined && this.#pending.has(payload.id)) {
      const pending = this.#pending.get(payload.id);
      this.#pending.delete(payload.id);
      clearTimeout(pending.timer);
      if (payload.error) {
        pending.reject(transportError('The CDP endpoint rejected a request.', `CDP_${String(payload.error.code ?? 'ERROR')}`));
      } else {
        pending.resolve(payload.result);
      }
      return;
    }
    if (payload.method === 'Runtime.executionContextCreated') {
      const context = payload.params?.context;
      if (context && Number.isSafeInteger(context.id)) this.#contexts.set(context.id, context);
    } else if (payload.method === 'Runtime.executionContextDestroyed') {
      this.#contexts.delete(payload.params?.executionContextId);
    } else if (payload.method === 'Runtime.executionContextsCleared') {
      this.#contexts.clear();
    }
  }

  #invalidate(error) {
    if (this.#closed && this.#pending.size === 0) return;
    this.#closed = true;
    this.#opened = false;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    this.#contexts.clear();
  }

  send(method, params = {}, { timeoutMs = this.#timeoutMs } = {}) {
    requireText(method, 'method', { maximum: 128 });
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('timeoutMs must be positive.');
    const operation = () => this.#sendNow(method, params, timeoutMs);
    const result = this.#queue.then(operation, operation);
    this.#queue = result.catch(() => {});
    return result;
  }

  async #sendNow(method, params, timeoutMs) {
    if (this.#closed) throw transportError('The CDP connection is closed.', 'CDP_CONNECTION_CLOSED');
    await this.#ready;
    if (this.#closed || this.#socket?.readyState !== 1) {
      throw transportError('The CDP connection is not open.', 'CDP_CONNECTION_CLOSED');
    }
    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        reject(transportError(`CDP ${method} timed out.`, 'CDP_METHOD_TIMEOUT'));
        // A late evaluate may still have run. Never reuse this connection for a
        // subsequent implicit retry; the WPS layer reports OUTCOME_UNKNOWN.
        try { this.#socket.close(); } catch { /* no-op */ }
        this.#invalidate(transportError('The CDP connection timed out.', 'CDP_METHOD_TIMEOUT'));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(transportError('The CDP request could not be sent.', 'CDP_SEND_FAILED'));
        this.#invalidate(transportError('The CDP connection is unusable.', 'CDP_SEND_FAILED'));
      }
    });
  }

  async evaluate(expression, { contextId, timeoutMs, userGesture = true } = {}) {
    requireText(expression, 'expression', { maximum: 2_000_000 });
    if (contextId !== undefined && !Number.isSafeInteger(contextId)) throw new TypeError('contextId must be an integer.');
    const params = {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture,
      ...(contextId === undefined ? {} : { contextId }),
    };
    const result = await this.send('Runtime.evaluate', params, { timeoutMs });
    if (result?.exceptionDetails) {
      throw fail(ERROR_CODES.UPSTREAM_REJECTED, 'Runtime.evaluate failed in the page.', {
        providerCode: 'CDP_EVALUATION_FAILED',
      });
    }
    const remote = result?.result;
    if (!remote || remote.type === 'undefined') return undefined;
    if (!Object.hasOwn(remote, 'value')) {
      throw fail(ERROR_CODES.UPSTREAM_REJECTED, 'The page returned a non-serializable value.', {
        providerCode: 'CDP_UNSERIALIZABLE_RESULT',
      });
    }
    return remote.value;
  }

  async enableRuntime(options = {}) {
    await this.send('Runtime.enable', {}, options);
  }

  contexts() {
    return [...this.#contexts.values()];
  }

  close() {
    if (this.#closed) {
      try { this.#socket?.close(); } catch { /* no-op */ }
      return;
    }
    this.#invalidate(transportError('The CDP connection was closed.', 'CDP_CONNECTION_CLOSED'));
    try { this.#socket?.close(); } catch { /* no-op */ }
  }
}

function staleTransport(error) {
  return error instanceof CloudError
    && (error.code === ERROR_CODES.TARGET_NOT_FOUND
      || (typeof error.providerCode === 'string' && error.providerCode.startsWith('CDP_')));
}

/** Lazily discovered target pool with single-flight connection replacement. */
export class CdpTargetPool {
  #origin;
  #fetch;
  #connectionOptions;
  #allowRemoteOrigin;
  #entries = new Map();
  #closed = false;

  constructor(options = {}) {
    const origin = new URL(options.origin ?? 'http://127.0.0.1:9222');
    this.#allowRemoteOrigin = options.allowRemoteOrigin === true;
    if (!['http:', 'https:'].includes(origin.protocol)
      || (!this.#allowRemoteOrigin && !['127.0.0.1', 'localhost', '::1'].includes(origin.hostname))) {
      throw new TypeError('CDP origin must be local HTTP(S), or allowRemoteOrigin must be explicit.');
    }
    this.#origin = origin.origin;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.#fetch !== 'function') throw new TypeError('fetchImpl is required.');
    this.#connectionOptions = {
      webSocketFactory: options.webSocketFactory,
      timeoutMs: options.timeoutMs,
      connectTimeoutMs: options.connectTimeoutMs,
    };
    this.listTimeoutMs = options.listTimeoutMs ?? 10_000;
  }

  async listTargets() {
    if (this.#closed) throw transportError('The CDP target pool is closed.', 'CDP_POOL_CLOSED');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.listTimeoutMs);
    try {
      const response = await this.#fetch(`${this.#origin}/json/list`, { signal: controller.signal });
      if (!response?.ok) throw transportError('CDP target discovery failed.', `CDP_LIST_HTTP_${response?.status ?? 'UNKNOWN'}`);
      const targets = await response.json();
      if (!Array.isArray(targets)) throw transportError('CDP target discovery returned an invalid list.', 'CDP_LIST_INVALID');
      return targets;
    } catch (error) {
      throw asTransportError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async #connection(key, target) {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { connection: null, connecting: null, fingerprint: null };
      this.#entries.set(key, entry);
    }
    const fingerprint = target.webSocketDebuggerUrl;
    while (true) {
      if (this.#closed) throw transportError('The CDP target pool is closed.', 'CDP_POOL_CLOSED');
      if (entry.connection?.isOpen && entry.fingerprint === fingerprint) return entry.connection;
      if (entry.connecting) {
        await entry.connecting;
        continue;
      }
      entry.connecting = (async () => {
        if (entry.connection) {
          entry.connection.close();
          entry.connection = null;
          entry.fingerprint = null;
        }
        const connection = await CdpConnection.connect(target, this.#connectionOptions);
        if (this.#closed) {
          connection.close();
          throw transportError('The CDP target pool is closed.', 'CDP_POOL_CLOSED');
        }
        entry.connection = connection;
        entry.fingerprint = fingerprint;
        return connection;
      })();
      try {
        return await entry.connecting;
      } finally {
        entry.connecting = null;
      }
    }
  }

  async withTarget(specification, callback) {
    requireObject(specification, 'target specification');
    if (typeof callback !== 'function') throw new TypeError('callback must be a function.');
    if (this.#closed) throw transportError('The CDP target pool is closed.', 'CDP_POOL_CLOSED');
    const kind = specification.kind ?? TARGET_KINDS.IM;
    const key = specification.key ?? kind;
    const targets = await this.listTargets();
    const selection = { ...specification };
    if (typeof specification.accountResolver === 'function') {
      selection.accountResolver = async (candidate) => {
        let connection;
        const evaluate = async (expression, options = {}) => {
          if (!connection) connection = await CdpConnection.connect(candidate, this.#connectionOptions);
          return connection.evaluate(expression, options);
        };
        try {
          return await specification.accountResolver(candidate, evaluate);
        } finally {
          connection?.close();
        }
      };
    }
    const target = await selectEcpanTarget(targets, selection);
    const connection = await this.#connection(key, target);
    return callback(connection, targetView(target));
  }

  async evaluate(kind, expression, options = {}) {
    const target = options.target ?? {};
    return this.withTarget({ kind, ...target }, (connection) => connection.evaluate(expression, options));
  }

  /** Retry only read-only evaluations after transport/target invalidation. */
  async evaluateRead(kind, expression, options = {}) {
    try {
      return await this.evaluate(kind, expression, options);
    } catch (error) {
      if (!staleTransport(error)) throw error;
      return this.evaluate(kind, expression, options);
    }
  }

  async invalidate(key) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    await entry.connecting?.catch(() => {});
    entry.connection?.close();
    entry.connection = null;
    entry.fingerprint = null;
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    await Promise.all(entries.map(async (entry) => {
      await entry.connecting?.catch(() => {});
      entry.connection?.close();
    }));
  }
}
