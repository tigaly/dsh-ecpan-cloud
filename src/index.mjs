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

export const name = 'ecpan-cloud';
export const inject = ['ecpanClient'];

function readConfig(config) {
  const source = config && typeof config === 'object' ? config : {};
  return {
    dataDir: typeof source.dataDir === 'string' && source.dataDir.trim() ? source.dataDir.trim() : null,
    verifyIdentity: source.verifyIdentity !== false,
    watchConnection: source.watchConnection !== false,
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
  });
  // Make the first management status complete (including offline stored
  // providers). A damaged store still remains in the rejected `ready` promise and
  // fails subsequent calls; it must not reject plugin activation itself.
  await ready.catch(() => undefined);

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

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      unwatch();
    } finally {
      try {
        await service.close();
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
      // Pure pass-through: the Remote owns the read, this install owns nothing
      // about the projection's lifecycle (see `createKbStatusReader`).
      const controller = await provideEcpanCloudRemote(ctx, service, { kb: options.kb });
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
