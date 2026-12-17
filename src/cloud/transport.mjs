import { CloudError } from '../contract/index.mjs';

/**
 * The cloud-content transport seam.
 *
 * ## Why a seam exists at all
 * `ctx.ecpanClient` publishes the *message* channel and the provider's read API. It
 * deliberately does not publish an `evaluate()` on a page: the drive/groups/WPS
 * JSSDK entry points live in the vendored `@ecpan/cloud-adapter-ecpan` sources.
 * That adapter's pool is owned by this plugin and is distinct from the official
 * connector's EcpanChannel/message-binding lifecycle.
 *
 * Cloud-content reads are written against a **port**. This package publishes its
 * own provider from `transport-provider.mjs`; the registry still re-reads the
 * context on every call so replacement and teardown remain observable.
 *
 * ```js
 * ctx.provide('ecpanCloudTransport', {
 *   drive:  { list(options) },              // { items, complete, nextPage }
 *   groups: { list(options) },              // { items, complete?, coverage? }
 *   groupDisk: { list(options) },           // { items, recordCount, page, pageSize, nextPage, complete }
 * });
 * ```
 *
 * ## Why `groupDisk` is a separate domain
 * The vendored `groups` adapter and the cloud-disk group space are different data
 * planes: `groups.list` is the IM group space (`/webaace/GroupSpace/getData`, a
 * `#/im` JSSDK call keyed by `groupToken`), while a `diskType=2` group space is
 * listed through `/drive/service/group/group?func=group:groupList`. Binding one
 * operation name to both would let a knowledge scan read the wrong corpus, so the
 * disk side gets its own domain (`groupDisk`) that no adapter method can satisfy
 * by accident. The provider must publish it explicitly; until then
 * `requireTransportOperation` fails with `transport-method-missing` instead of
 * resolving to some nearby method.
 *
 * The call itself is not routed through `portalFetch`: that seam only accepts the
 * paths in the vendored `PORTAL_READ_METHODS` allowlist, which does not include
 * the group endpoint. `group-disk-lister.mjs` therefore receives a `fetchGroupList`
 * function and stays transport-agnostic, and whoever publishes `groupDisk.list`
 * owns the exact request body (`groupDiskListBody` / `groupDiskSpaceListBody`).
 *
 * ## What happens without a transport
 * Every page-level read fails with `ecpan-cloud-transport-unavailable` and an
 * explicit reason. It never returns an empty list: "no transport" and "empty
 * folder" must stay distinguishable, and an empty result would look like a
 * successful read of a folder that actually has content.
 *
 * The provider owns only the vendored cloud target pool. The official connector
 * remains the sole EcpanChannel and message-binding owner.
 */

/** Page-level reads served through the vendored adapter. */
export const TRANSPORT_OPERATIONS = Object.freeze({
  'drive.list': Object.freeze({ group: 'drive', method: 'list' }),
  'drive.info': Object.freeze({ group: 'drive', method: 'getFileInfo' }),
  'drive.parents': Object.freeze({ group: 'drive', method: 'getParents' }),
  'drive.capacity': Object.freeze({ group: 'drive', method: 'capacity' }),
  'drive.read': Object.freeze({ group: 'drive', method: 'downloadFile' }),
  'groups.list': Object.freeze({ group: 'groups', method: 'list' }),
  'groups.listDirectories': Object.freeze({ group: 'groups', method: 'listDirectories' }),
  'groups.path': Object.freeze({ group: 'groups', method: 'getPath' }),
  'groups.getFile': Object.freeze({ group: 'groups', method: 'getFile' }),
  'groups.read': Object.freeze({ group: 'groups', method: 'downloadFile' }),
  // Cloud-disk group spaces (`diskType=2`). A dedicated domain, so it can never
  // resolve to the IM group adapter above; see the seam comment at the top.
  'groupDisk.list': Object.freeze({ group: 'groupDisk', method: 'list' }),
  'collaboration.list': Object.freeze({ group: 'collaboration', method: 'list' }),
  'collaboration.permissions': Object.freeze({ group: 'collaboration', method: 'getPermissions' }),
  'collaboration.info': Object.freeze({ group: 'collaboration', method: 'getFileInfo' }),
  'collaboration.read': Object.freeze({ group: 'collaboration', method: 'downloadFile' }),
  'wps.readWord': Object.freeze({ group: 'wps', method: 'readWord' }),
  'wps.listExcelSheets': Object.freeze({ group: 'wps', method: 'listExcelSheets' }),
  'wps.readExcel': Object.freeze({ group: 'wps', method: 'readExcel' }),
  'wps.waitForPersistence': Object.freeze({ group: 'wps', method: 'waitForPersistence' }),
});

function transportError(code, message, options) {
  return new CloudError(code, message, options);
}

function pick(service, group, method) {
  const candidate = service?.[group]?.[method];
  return typeof candidate === 'function' ? candidate.bind(service[group]) : null;
}

/**
 * Resolve `fn` for one operation, or throw the precise reason it is missing.
 *
 * @param {object|null} service the published `ctx.ecpanCloudTransport`
 * @param {string} operation a key of {@link TRANSPORT_OPERATIONS}
 */
export function requireTransportOperation(service, operation) {
  const contract = TRANSPORT_OPERATIONS[operation];
  if (!contract) {
    throw transportError('ecpan-cloud-capability-not-implemented',
      `Cloud operation ${operation} has no transport contract in this plugin.`, { reason: 'no-contract' });
  }
  if (service === null || service === undefined) {
    throw transportError('ecpan-cloud-transport-unavailable',
      `Cloud operation ${operation} needs a page-level transport, which no plugin publishes.`,
      { reason: 'no-transport-provider' });
  }
  const fn = pick(service, contract.group, contract.method);
  if (!fn) {
    throw transportError('ecpan-cloud-transport-unavailable',
      `The published cloud transport does not implement ${contract.group}.${contract.method}.`,
      { reason: 'transport-method-missing' });
  }
  return fn;
}

/**
 * Normalize a transport listing result into the shape the service serves.
 *
 * The transport is a plugin boundary, so its return value is treated as untrusted:
 * a missing `items` array is an upstream error, and `complete` is never coerced to
 * `true` (G4: an unknowable completeness must stay `'unknown'`).
 */
export function normalizeTransportPage(result, { group, page, pageSize } = {}) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw transportError('UPSTREAM_REJECTED', 'The cloud transport returned a non-object listing.', {
      reason: 'invalid-listing',
    });
  }
  if (!Array.isArray(result.items)) {
    throw transportError('UPSTREAM_REJECTED', 'The cloud transport returned no items array.', {
      reason: 'missing-items',
    });
  }
  const complete = result.complete === true || result.complete === 'unknown' ? result.complete : false;
  const nextPage = result.nextPage ?? result.next ?? null;
  return {
    items: result.items,
    complete,
    nextPage: Number.isSafeInteger(nextPage) && nextPage > 0 ? nextPage : null,
    scannedCount: result.items.length,
    page: Number.isSafeInteger(page) ? page : null,
    pageSize: Number.isSafeInteger(pageSize) ? pageSize : null,
    group,
  };
}

/**
 * A tiny holder the plugin re-reads on every call, so a transport that appears (or
 * disappears) after load is honoured without a reload.
 */
export class TransportRegistry {
  constructor(resolveService) {
    if (typeof resolveService !== 'function') throw new TypeError('TransportRegistry requires a resolver');
    this.resolveService = resolveService;
  }

  /** @returns {object|null} the live transport service, if any */
  service() {
    try {
      const service = this.resolveService();
      return service && typeof service === 'object' ? service : null;
    } catch {
      return null;
    }
  }

  fn(operation) {
    return requireTransportOperation(this.service(), operation);
  }

  get available() {
    const service = this.service();
    if (!service) return false;
    try {
      return service.status?.().available !== false;
    } catch {
      return false;
    }
  }
}
