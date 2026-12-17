import { CdpTargetPool } from './cdp.js';
import { EcpanTransport } from './transport.js';
import { PersonalDriveAdapter } from './drive.js';
import { GroupSpaceAdapter } from './group.js';
import { CollaborationAdapter } from './collaboration.js';
import { WpsEditorAdapter } from './wps.js';

export { CdpConnection, CdpTargetPool } from './cdp.js';
export { EcpanTransport, portalCookieAccountResolver } from './transport.js';
export {
  TARGET_KINDS,
  isImTarget,
  isPortalTarget,
  isWpsPageTarget,
  selectEcpanTarget,
  wpsEditorPath,
} from './targets.js';
export { PersonalDriveAdapter, normalizeDriveItem, toDriveFileReference } from './drive.js';
export { GroupSpaceAdapter, normalizeGroupFile, resolveNamedGroupFile } from './group.js';
export { CollaborationAdapter, mapCollaborationPermission, normalizeCollaborationItem } from './collaboration.js';
export { WpsEditorAdapter } from './wps.js';
export { normalizeGroupId } from './utils.js';

/** Host-independent facade. Authorization, audit, and wire envelopes stay in the host. */
export class EcpanCloudAdapter {
  #ownsPool;

  constructor(options = {}) {
    this.pool = options.pool ?? new CdpTargetPool(options.cdp);
    this.#ownsPool = !options.pool;
    this.transport = options.transport ?? new EcpanTransport({
      pool: this.pool,
      requestTimeoutMs: options.requestTimeoutMs,
      targetOptions: options.targetOptions,
    });
    this.drive = options.drive ?? new PersonalDriveAdapter({
      transport: this.transport,
      downloader: options.downloader,
    });
    this.groups = options.groups ?? new GroupSpaceAdapter({
      transport: this.transport,
      downloader: options.downloader,
    });
    this.collaboration = options.collaboration ?? new CollaborationAdapter({
      transport: this.transport,
      drive: this.drive,
      ...(options.deliverText ? { deliverText: options.deliverText } : {}),
    });
    this.wps = options.wps ?? new WpsEditorAdapter({
      pool: this.pool,
      drive: this.drive,
      contextTimeoutMs: options.wpsContextTimeoutMs,
      pollIntervalMs: options.wpsPollIntervalMs,
      targetOptions: options.targetOptions,
    });
  }

  async close() {
    if (this.#ownsPool) await this.pool.close();
  }
}

export function createEcpanCloudAdapter(options) {
  return new EcpanCloudAdapter(options);
}
