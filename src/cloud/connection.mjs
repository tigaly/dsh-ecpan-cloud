import { CloudError } from '../contract/index.mjs';
import { AccountEpochStore } from './account-epoch.mjs';

/**
 * The only place that talks to `ctx.ecpanClient`.
 *
 * ## What it may do
 * `list()`, `get(botId)`, `status()`, `subscribe()` — the four members the
 * connector publishes (`docs/CONTRACT.md` §"共享客户端"). All of them are reads of
 * already-live state; `get()` explicitly returns `null` instead of opening a
 * connection when a bot is not connected.
 *
 * ## What it must never do
 * Construct an `EcpanChannel`, call `connect()`/`start()`, open a CDP socket,
 * `addBinding` or `onMessage` on the raw channel. The shared channel is a
 * lifecycle owner: tearing it down would kill the official IM path, and binding it
 * twice would double-dispatch every message. `ecpanClient` already refuses those
 * members with `ecpan-client-forbidden`; this module simply never asks.
 *
 * ## Where the account epoch comes from
 * `identity.accountId` of the live provider — the value the connector verified
 * against the page during its own `start()`. `MIGRATION.md` §6 ⑤ requires the
 * epoch to be produced *only* by this connection layer; the cloud service never
 * keeps a counter of its own, it reads `handle.accountEpoch`.
 */

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/u;

function connectionError(code, message, options) {
  return new CloudError(code, message, options);
}

function providerIdentifier(value) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > 128 || !PROVIDER_ID_PATTERN.test(normalized)) {
    throw connectionError('INVALID_ARGUMENT', 'providerId must match [A-Za-z0-9_.:@-]{1,128}');
  }
  return normalized;
}

/**
 * A minimal, *read-only* projection of `ctx.ecpanClient`.
 *
 * Anything shaped differently (undefined, a partial object, a closed service) is
 * reported as unavailable rather than probed further: `audit/cloud.md` §7.5 asks
 * for exactly one owner and no opportunistic fallbacks.
 */
export function createSharedClientPort(client) {
  const usable = client !== null && typeof client === 'object'
    && typeof client.list === 'function'
    && typeof client.get === 'function'
    && typeof client.status === 'function';
  if (!usable) {
    return Object.freeze({
      available: false,
      reason: client === undefined || client === null ? 'ecpan-client-absent' : 'ecpan-client-incomplete',
      list: () => [],
      get: () => null,
      status: () => ({ contractVersion: null, count: 0, ready: 0, bots: [] }),
      subscribe: null,
    });
  }
  return Object.freeze({
    available: true,
    reason: null,
    list: () => {
      try {
        const listed = client.list();
        return Array.isArray(listed) ? listed : [];
      } catch {
        return [];
      }
    },
    get: (providerId) => {
      try {
        return client.get(providerId) ?? null;
      } catch {
        return null;
      }
    },
    status: () => {
      try {
        const status = client.status();
        return status && typeof status === 'object' ? status : { count: 0, ready: 0, bots: [] };
      } catch {
        return { count: 0, ready: 0, bots: [] };
      }
    },
    subscribe: typeof client.subscribe === 'function'
      ? (providerId, listener) => client.subscribe(providerId, listener)
      : null,
    // Kept reachable for diagnostics without widening the contract surface.
    raw: client,
  });
}

/** Pick one connected provider, or explain why it cannot be picked. */
function selectProvider(port, requested) {
  const listed = port.list();
  if (listed.length === 0) {
    throw connectionError('ecpan-cloud-unavailable',
      'No Ecpan bot is connected through ctx.ecpanClient.', { reason: 'no-connected-bot' });
  }
  if (requested !== undefined && requested !== null) {
    const providerId = providerIdentifier(requested);
    if (!listed.some((entry) => String(entry?.botId) === providerId)) {
      throw connectionError('ecpan-cloud-provider-unknown',
        'The requested provider binding is not connected.', { reason: 'not-connected' });
    }
    return providerId;
  }
  if (listed.length === 1) return String(listed[0].botId);
  // Never guess between accounts: a wrong guess would evaluate Grants against the
  // wrong cloudSubject.
  throw connectionError('ecpan-cloud-provider-ambiguous',
    'More than one Ecpan bot is connected; pass providerId explicitly.', { reason: 'multiple-providers' });
}

/**
 * Opaque per-connection key.
 *
 * `channel` identity is the reliable "did the adapter reconnect" signal: the
 * connector mints one restricted facade per raw channel (`client-service.mjs`
 * `#channelFacade`), so a reconnect — which replaces the raw channel — produces a
 * different facade object while an ordinary call does not.
 */
function connectionKey({ satoriId, channel, accountId }) {
  return `${satoriId ?? ''}|${accountId}|${channel ? 'channel' : 'no-channel'}`;
}

export class CloudConnection {
  constructor({ client, epochStore, verifyIdentity = true, logger = null } = {}) {
    if (!epochStore || typeof epochStore.observe !== 'function') {
      throw new TypeError('CloudConnection requires an AccountEpochStore');
    }
    // `client` may be a **resolver**, and in production it always is.
    //
    // Why this matters (the bug this replaced): `ctx.ecpanClient` is provided by the
    // upstream connector a few hundred milliseconds *after* this plugin applies — on a
    // cold start it only appears once the connector's adapter has connected. Reading
    // `ctx.get('ecpanClient')` once in `apply()` therefore froze `undefined` forever and
    // every cloud call reported `ecpan-cloud-unavailable / ecpan-client-absent`, even
    // though the connector had published the service by then. Resolving per use keeps
    // the shape guard (`createSharedClientPort`) while letting a late provider be seen.
    this.resolveClient = typeof client === 'function' ? client : () => client;
    this.observedClient = undefined;
    this.observedPort = null;
    this.epochStore = epochStore;
    this.verifyIdentity = verifyIdentity !== false;
    this.logger = logger;
    /** providerId -> { handle, key, channel, accountId } */
    this.cache = new Map();
    this.inflight = new Map();
  }

  /**
   * The current read-only port, rebuilt only when the published client identity changes.
   *
   * Keying on identity keeps the guard cheap (one `ctx.get` per use) and still notices a
   * connector that reconnects and republishes a *new* client object.
   */
  get port() {
    const client = this.resolveClient();
    if (this.observedPort !== null && client === this.observedClient) return this.observedPort;
    this.observedClient = client;
    this.observedPort = createSharedClientPort(client);
    return this.observedPort;
  }

  get available() {
    return this.port.available;
  }

  /** The reason `available` is false, for the service's degradation report. */
  get unavailabilityReason() {
    return this.port.reason;
  }

  /**
   * Resolve a read-only handle for one provider.
   *
   * A handle is rebuilt only when the connection actually changed (provider,
   * verified account, or channel identity). Rebuilding is what advances
   * `connectionGeneration` and, when the account moved, `accountEpoch`.
   */
  async resolve({ providerId } = {}) {
    const port = this.port;
    if (!port.available) {
      throw connectionError('ecpan-cloud-unavailable',
        'ctx.ecpanClient is unavailable, so no cloud account can be resolved.',
        { reason: port.reason ?? 'ecpan-client-absent' });
    }
    const selected = selectProvider(port, providerId);
    const cached = this.cache.get(selected);
    const entry = this.port.get(selected);
    if (!entry) {
      throw connectionError('ecpan-cloud-unavailable',
        'The Ecpan client returned no handle for a connected provider.',
        { reason: 'client-get-null' });
    }
    const accountId = entry.identity?.accountId;
    if (typeof accountId !== 'string' || !accountId.trim()) {
      // The connector only publishes a provider after a verified identity; a
      // missing one means it is tearing down, not that we may guess.
      throw connectionError('ecpan-cloud-unavailable',
        'The Ecpan client published no verified identity for this provider.',
        { reason: 'identity-unverified' });
    }
    const key = connectionKey({ satoriId: entry.satoriId, channel: entry.channel, accountId });
    if (entry.status && entry.status.ready === false) {
      throw connectionError('ecpan-cloud-unavailable',
        'The Ecpan connection reports that it is not ready.',
        { reason: 'not-ready' });
    }
    if (cached && cached.key === key && cached.channel === entry.channel) return cached.handle;

    const inflightKey = selected;
    const existing = this.inflight.get(inflightKey);
    if (existing) return existing;

    const work = this.#buildHandle({ selected, entry, accountId, key }).finally(() => {
      this.inflight.delete(inflightKey);
    });
    this.inflight.set(inflightKey, work);
    return work;
  }

  async #buildHandle({ selected, entry, accountId, key }) {
    if (this.verifyIdentity && entry.channel && typeof entry.channel.readIdentity === 'function') {
      let live;
      try {
        live = await entry.channel.readIdentity({});
      } catch (error) {
        throw connectionError('ecpan-cloud-unavailable',
          'The identity of the shared Ecpan page could not be re-read.',
          { reason: 'identity-check-failed', providerCode: error?.code });
      }
      const liveAccount = live?.accountId ?? live?.userId;
      if (typeof liveAccount === 'string' && liveAccount.trim() && liveAccount !== accountId) {
        // Two independent sources disagree: the signed-in account changed under a
        // live connection. Refuse before anything is read (`ecpan-runtime.mjs:507-517`
        // did the same double check at connect time).
        this.cache.delete(selected);
        throw connectionError('ACCOUNT_MISMATCH',
          'The shared Ecpan page reports a different account than the published provider.',
          { reason: 'identity-double-check' });
      }
    }

    const observed = await this.epochStore.observe(accountId);
    const handle = Object.freeze({
      providerId: selected,
      // Deprecated alias: the connector, the legacy consumer and the smoke test
      // all speak `botId`, and here it *is* the same stable id (§7.4).
      botId: selected,
      satoriId: entry.satoriId ?? null,
      cloudSubject: accountId,
      displayName: entry.identity?.displayName ?? null,
      accountEpoch: observed.accountEpoch,
      epochAccountId: observed.epochAccountId,
      // In-memory connection freshness: diagnostics and cache invalidation only.
      connectionGeneration: observed.connectionGeneration,
      epochChanged: observed.changed,
      epochReason: observed.reason,
      channel: entry.channel ?? null,
      status: entry.status ?? null,
      identity: Object.freeze({
        accountId,
        displayName: entry.identity?.displayName ?? null,
      }),
    });
    this.cache.set(selected, { handle, key, channel: entry.channel });
    return handle;
  }

  /** Drop the cached handle for one provider (or all of them). */
  invalidate(providerId) {
    if (providerId === undefined) {
      this.cache.clear();
      return;
    }
    this.cache.delete(String(providerId));
  }

  /**
   * Optional reconnect watcher.
   *
   * `docs/CONTRACT.md` records the known limitation: after the adapter reconnects,
   * `channel` is replaced, and existing listeners only migrate on the next
   * `subscribe()`. Our only dependence on messages is "did the channel change", so
   * the watcher invalidates the cached handle and re-subscribes — which is exactly
   * the documented consumer-side remedy.
   */
  watch({ onReconnect } = {}) {
    if (!this.port.subscribe) return () => undefined;
    const subscriptions = new Map();
    const attach = (providerId) => {
      if (subscriptions.has(providerId)) return;
      let cancel;
      try {
        cancel = this.port.subscribe(providerId, () => {
          const entry = this.port.get(providerId);
          const cached = this.cache.get(providerId);
          if (!cached) return;
          if (entry && entry.channel && entry.channel !== cached.channel) {
            this.invalidate(providerId);
            try {
              onReconnect?.({ providerId, reason: 'channel-replaced' });
            } catch { /* a diagnostics hook must not break the stream */ }
            // Re-subscribe so the watcher keeps seeing the new channel.
            try {
              cancel?.();
            } catch { /* already detached */ }
            subscriptions.delete(providerId);
            queueMicrotask(() => {
              try {
                attach(providerId);
              } catch { /* the reconnect will be retried by the next resolve */ }
            });
          }
        });
      } catch (error) {
        // Not connected (yet) or the service is closing: the next resolve will
        // report it. Watching is best-effort by design.
        this.logger?.warn?.('[ecpan-cloud] could not watch the shared connection', error?.code ?? 'watch-failed');
        return;
      }
      if (typeof cancel === 'function') subscriptions.set(providerId, cancel);
    };
    for (const entry of this.port.list()) {
      if (entry && typeof entry.botId === 'string') attach(entry.botId);
    }
    return () => {
      for (const cancel of subscriptions.values()) {
        try {
          cancel();
        } catch { /* the channel is going away anyway */ }
      }
      subscriptions.clear();
    };
  }
}

export { AccountEpochStore };
