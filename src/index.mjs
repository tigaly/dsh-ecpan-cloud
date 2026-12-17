/**
 * `@tigaly/dsh-ecpan-cloud` — cloud content on the one shared Ecpan connection.
 *
 * The plugin consumes `ctx.ecpanClient` only for the official connector's live
 * identity and restricted channel. It never constructs an `EcpanChannel`, calls
 * its lifecycle, or binds message handlers. A separate, lazy cloud target pool
 * is owned by `transport-provider.mjs` for portal/group/WPS read operations.
 *
 * 1. If `ctx.ecpanClient` is missing or exposes nothing usable, the plugin still
 *    loads and still answers every cloud call — with `ecpan-cloud-unavailable`
 *    and a named reason. It does not silently succeed and it does not fall back to
 *    a connection of its own.
 * 2. The plugin itself publishes `ctx.ecpanCloudTransport`; it no longer depends
 *    on the legacy dsh-im cloud runtime or on another transport provider.
 *
 * Data lives outside the legacy directory by default so two hosts never write the
 * same `grants.json` (see `src/cloud/paths.mjs`).
 *
 * The knowledge switch (`/kb`, `src/kb/state.mjs`) is the one Session-scoped
 * reading the UI needs: `options.kb.projectionHandle` carries the handle (or a
 * getter for it) of the registered projection unit through to the Remote, so
 * `kbStatus` answers from the same fold the `kb_*` tools gate on. Nothing else
 * about the install order changes; without that option the method reports
 * `unready` instead of failing.
 */

import { CloudError } from './contract/index.mjs';
import { AccountEpochStore } from './cloud/account-epoch.mjs';
import { CloudAuditLog } from './cloud/audit.mjs';
import { CloudConfigStore } from './cloud/config.mjs';
import { CloudConnection } from './cloud/connection.mjs';
import { CloudGrantStore } from './cloud/grants.mjs';
import { defaultCloudDataDir, legacyCloudDataDir } from './cloud/paths.mjs';
import { createEcpanCloudService } from './cloud/service.mjs';
import {
  EcpanCloudTransportProvider,
  createEcpanCloudTransportProvider,
} from './cloud/transport-provider.mjs';
import { TransportRegistry } from './cloud/transport.mjs';
import { provideEcpanCloudRemote } from './remote.mjs';
import { createKbProjection } from './kb/state.mjs';
import { registerKbOpenRoute } from './kb/open-route.mjs';

export const name = 'ecpan-cloud';
export const inject = ['ecpanClient'];

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function readConfig(config) {
  const source = config && typeof config === 'object' ? config : {};
  return {
    dataDir: typeof source.dataDir === 'string' && source.dataDir.trim() ? source.dataDir.trim() : null,
    verifyIdentity: source.verifyIdentity !== false,
    watchConnection: source.watchConnection !== false,
    // The citation key and the download allowlist are deployment facts, not
    // defaults: the service mints and verifies citation tokens with the key
    // (`cloud/service.mjs:402-408`), and a download may only reach a host this
    // deployment names. Both are read here so one config feeds both wiring points.
    citationSecret: typeof source.citationSecret === 'string' && source.citationSecret.length > 0
      ? source.citationSecret : null,
    citationDownloadHosts: Array.isArray(source.citationDownloadHosts)
      ? Object.freeze(source.citationDownloadHosts
        .filter((host) => typeof host === 'string' && host.trim())
        .map((host) => host.trim()))
      : null,
    citationMaxBytes: Number.isSafeInteger(source.citationMaxBytes) && source.citationMaxBytes > 0
      ? source.citationMaxBytes : null,
  };
}

/**
 * Install the service on a Cordis context.
 *
 * Exported so a real host and a test double share exactly one wiring path: there is
 * no "production wiring" and "test wiring" that could drift apart.
 */
export async function installEcpanCloud(ctx, options = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('installEcpanCloud requires a Cordis-like context with provide()');
  }
  const existing = typeof ctx.get === 'function' ? ctx.get('ecpanCloud') : undefined;
  if (existing) {
    // A second load (HMR, or a duplicate patch row) must not open a second set of
    // stores on the same files: one provider, one writer.
    return Object.freeze({ service: existing, created: false });
  }

  const config = readConfig(options.config);
  const env = options.env ?? process.env;
  const dataDir = config.dataDir ?? defaultCloudDataDir(env);
  const logger = options.logger ?? (typeof ctx.logger === 'function' ? ctx.logger('ecpan-cloud') : ctx.logger) ?? null;
  const now = options.now ?? (() => Date.now());

  const epochStore = new AccountEpochStore({ dataDir, now });
  const configStore = new CloudConfigStore({ dataDir });
  const grantStore = new CloudGrantStore({ dataDir, now });
  const auditLog = new CloudAuditLog({ dataDir, now });

  const ready = Promise.all([
    epochStore.load(),
    configStore.load(),
    grantStore.load(),
    auditLog.load(),
  ]);
  // A damaged store must fail every call, not become an unhandled rejection that
  // takes the host down at startup (`cloud-host.mjs:126-134`).
  ready.catch(() => undefined);

  const client = typeof ctx.get === 'function' ? ctx.get('ecpanClient') : undefined;
  const connection = new CloudConnection({
    client,
    epochStore,
    verifyIdentity: config.verifyIdentity,
    logger,
  });
  if (!connection.available) {
    logger?.warn?.('[ecpan-cloud] ctx.ecpanClient is unavailable; every cloud call will report ecpan-cloud-unavailable',
      connection.unavailabilityReason);
  }

  const transportProvider = options.transportProvider ?? createEcpanCloudTransportProvider({
    connection,
    logger,
    ...(options.transportOptions ?? {}),
  });
  const publishedTransport = transportProvider.service ?? transportProvider;
  ctx.provide('ecpanCloudTransport', publishedTransport);
  const transport = new TransportRegistry(() => (typeof ctx.get === 'function'
    ? ctx.get('ecpanCloudTransport')
    : undefined));

  const service = createEcpanCloudService({
    connection,
    configStore,
    grantStore,
    auditLog,
    transport,
    ready,
    now,
    logger,
    verifyIdentity: config.verifyIdentity,
    env,
    // One key, two consumers: the service mints/verifies citation tokens with it and
    // the open route verifies the same tokens with it. Passing the configured value
    // here (rather than relying on the env fallback alone) is what keeps a deployment
    // that sets `citationSecret` in its plugin config from minting tokens no route can
    // verify. `null` still means "no key", and both sides then fail closed.
    citationSecret: config.citationSecret ?? undefined,
  });
  // Make the first management status complete (including offline stored
  // providers). A damaged store still remains in the rejected `ready` promise and
  // fails subsequent calls; it must not reject plugin activation itself.
  await ready.catch(() => undefined);

  // ------------------------------------------------ the `/kb` switch (R1)
  // `kbStatus` and the `kb_*` tools must read the *same* Session fold, and that fold
  // only exists once a projection unit is registered. Until now `createKbProjection`
  // had no production caller, so the Remote answered `unready: true` forever and the
  // client pill could never leave "unknown" — the switch was dead in a real Host.
  //
  // Registration is optional on purpose: a Host without `sessionProjections` (a CLI
  // context, a unit test) still loads, and `kbStatus` then answers the documented
  // degraded reading instead of throwing. `register()` returns an awaitable handle
  // (`{ stateOf, readerFor, dispose }`), never a bare object, so it is awaited.
  let kbProjection = null;
  try {
    // The injected property first (that form carries the calling fiber), then the
    // uninjected service lookup: `ecpan-cloud` injects only `ecpanClient`, so in a
    // real Host the property read is the one that may fail and the lookup is what
    // still finds the registry. Both reads are guarded separately for that reason.
    let projections;
    try {
      projections = ctx.sessionProjections;
    } catch {
      // Not injected on this context; fall through to the lookup.
    }
    if (!isObjectLike(projections) && typeof ctx.get === 'function') {
      projections = ctx.get('sessionProjections');
    }
    if (isObjectLike(projections) && typeof projections.register === 'function') {
      const registration = projections.register(createKbProjection());
      const handle = typeof registration?.then === 'function' ? await registration : registration;
      if (isObjectLike(handle) && typeof handle.stateOf === 'function') {
        kbProjection = handle;
      } else if (isObjectLike(handle) && typeof handle.dispose === 'function') {
        // Something registered but is not the handle this package reads: release it
        // rather than leak a unit nobody can use.
        await handle.dispose();
      }
    }
  } catch (error) {
    // A projection that cannot register must not take cloud reads down with it; the
    // switch reports itself unready and every other domain keeps working.
    logger?.warn?.('[ecpan-cloud] the KB projection could not be registered; kbStatus will report unready',
      error?.code ?? 'kb-projection-failed');
  }

  let unwatch = () => undefined;
  if (config.watchConnection) {
    try {
      unwatch = connection.watch({
        onReconnect: ({ providerId }) => {
          logger?.info?.(`[ecpan-cloud] the shared connection for ${providerId} was replaced; cached handle dropped`);
        },
      });
    } catch (error) {
      // Watching is an optimisation: a missing subscription must not stop reads.
      logger?.warn?.('[ecpan-cloud] could not watch the shared connection', error?.code ?? 'watch-failed');
    }
  }

  // ------------------------------------------- the one open route (R3)
  // `kb/open.mjs` owns every security decision; this call is what makes the route
  // reachable at all. It fails closed: no citation key, no route. A Host without a
  // WebServer is not an error either — the rest of the plugin must still load.
  let openRoute = null;
  try {
    openRoute = registerKbOpenRoute({
      ctx,
      service,
      config,
      env,
      logger,
      secret: config.citationSecret ?? undefined,
      download: {
        allowedHosts: config.citationDownloadHosts ?? undefined,
        maxBytes: config.citationMaxBytes ?? undefined,
      },
      now,
    });
  } catch (error) {
    logger?.warn?.('[ecpan-cloud] the KB open route could not be registered',
      error?.code ?? 'kb-open-route-failed');
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      unwatch();
    } finally {
      try {
        try {
          // The route and the projection are this install's own registrations:
          // releasing them here is what keeps a reload from leaving a route pointed
          // at a closed service or a projection folding a dead unit.
          try {
            openRoute?.dispose?.();
          } finally {
            if (isObjectLike(kbProjection) && typeof kbProjection.dispose === 'function') {
              await kbProjection.dispose();
            }
          }
        } finally {
          await service.close();
        }
      } finally {
        await transportProvider.close?.();
      }
    }
  };
  if (typeof ctx.effect === 'function') {
    // Cordis calls the callback to obtain the disposer; passing `close` itself
    // would close the stores at startup.
    ctx.effect(() => close, 'ecpan-cloud: close stores and subscriptions');
  }
  let publishedService = service;
  let remoteMounted = false;
  if (options.remote !== false) {
    try {
      // The handle this install just registered is what makes `kbStatus` a health
      // reading instead of `unready`. An explicit `options.kb.projectionHandle`
      // still wins, so a caller that owns the projection (a test, a composed Host)
      // keeps its own unit.
      const kbOptions = isObjectLike(options.kb) ? options.kb : {};
      const controller = await provideEcpanCloudRemote(ctx, service, {
        kb: { ...kbOptions, projectionHandle: kbOptions.projectionHandle ?? kbProjection ?? undefined },
      });
      if (controller) {
        publishedService = controller;
        remoteMounted = true;
      }
    } catch (error) {
      // Remote is only the management UI transport. A missing protocol peer or a
      // non-Cordis test context must not remove the existing Host cloud facade.
      logger?.warn?.('[ecpan-cloud] Remote registration failed; using the plain Host service', error?.code ?? 'remote-unavailable');
    }
  }
  if (!remoteMounted) ctx.provide('ecpanCloud', service);

  return Object.freeze({
    service,
    created: true,
    stores: Object.freeze({ epochStore, configStore, grantStore, auditLog }),
    connection,
    transportProvider,
    ready,
    close,
    dataDir,
    remoteMounted,
    publishedService,
    // The two registrations this install owns, exposed for inspection (and for a
    // Host that wants to know whether the switch and the open route are live).
    kbProjection,
    openRoute,
  });
}

/**
 * Cordis entry point.
 *
 * The install result is an **inspection object**, not a disposer: Cordis reads
 * `apply`'s return value as an effect and fails the whole row with
 * `Invalid effect` when it is not a function (`ctx.effect` must hand back a
 * teardown). Teardown is already registered inside the install, so this returns
 * nothing. Verified against cordis 4.2.0: returning an object leaves the plugin
 * in state 3 (failed), returning `undefined` leaves it active.
 */
export async function apply(ctx, config) {
  await installEcpanCloud(ctx, { config });
}

export {
  CloudError,
  legacyCloudDataDir,
  defaultCloudDataDir,
  AccountEpochStore,
  CloudAuditLog,
  CloudConfigStore,
  CloudConnection,
  CloudGrantStore,
  TransportRegistry,
  EcpanCloudTransportProvider,
  createEcpanCloudTransportProvider,
  createEcpanCloudService,
  provideEcpanCloudRemote,
};

export { ECPAN_CLOUD_REMOTE_METHODS, createEcpanCloudManagement } from './remote.mjs';

export {
  CLOUD_AUDIT_FIELDS,
  HASHED_RESOURCE_KEYS,
  createCloudAuditEntry,
  redactAuditResourceId,
} from './cloud/audit.mjs';
export {
  CLOUD_CONFIG_FILENAME,
  DEFAULT_CLOUD_CONFIG,
  evaluateCloudAccess,
  normalizeCloudConfig,
} from './cloud/config.mjs';
export {
  CLOUD_GRANTS_FILENAME,
  GRANT_IDENTITY_KEYS,
  GRANT_PATCH_KEYS,
  NEEDS_ACCOUNT_CONFIRMATION,
  cloudResourceEquals,
  evaluateServiceGrant,
  normalizeCloudResource,
  normalizeServiceGrant,
} from './cloud/grants.mjs';
export {
  ACCOUNT_EPOCH_FILENAME,
} from './cloud/account-epoch.mjs';
export {
  KNOWLEDGE_LIMITS,
  ScanBudget,
  knowledgeRootId,
  knowledgeRootsFromGrant,
  scanKnowledgeRoot,
} from './cloud/knowledge.mjs';
export { attributeGrantsFromAudit, buildMigrationReport } from './cloud/migration.mjs';
export { validateScopeResources } from './cloud/scope-resources.mjs';
export { TRANSPORT_OPERATIONS, TransportRegistry as Transport } from './cloud/transport.mjs';
export { DEFAULT_ECPAN_CDP_ORIGIN } from './cloud/transport-provider.mjs';
export {
  CONTRACT_VERSION,
  CALL_KINDS,
  SCOPES,
  createCallContext,
  createCloudEnvelope,
  createCoverage,
  createResourceRef,
} from './contract/index.mjs';
