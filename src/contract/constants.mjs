/**
 * The wire contract of `ctx.ecpanCloud`, version 1.
 *
 * It is a deliberate, narrow superset of `@ecpan/cloud-contract` v1 (the shared
 * base `dsh-im` already imports): the same envelope/coverage/`CloudError`
 * semantics, plus the two things the audit asked to hoist (`audit/cloud.md` §11
 * I3 `wps.write` scope, §8.1.1 `GRANT_ACCOUNT_CHANGED`) and the plugin-private
 * `ecpan-cloud-*` failure codes that report "this capability cannot be served at
 * all" instead of pretending.
 *
 * It is NOT a copy of `@ecpan/cloud-core`. `core/src/{grant,context,audit}.js`
 * model Grant resources as flat strings and are unused dead code in `dsh-im`
 * (`audit/cloud.md` §4.3); reusing them would silently downgrade "exact document
 * Grant" to "any string match". `src/cloud/grants.mjs` therefore implements the
 * structured shape that `dsh-im` actually persisted (§4.3 I4: "以 dsh-im 为准").
 */

/** The wire-contract major version. */
export const CONTRACT_VERSION = 1;

/**
 * Stable authorization scopes.
 *
 * `wps.write` is a local constant in the legacy service (`service.mjs:39`) and
 * absent from the shared contract; it is hoisted here per §11 I3 so a consumer
 * can enumerate the write scope instead of hard-coding the string.
 */
export const SCOPES = Object.freeze({
  DRIVE_READ: 'drive.read',
  GROUPS_READ: 'groups.read',
  COLLABORATION_READ: 'collaboration.read',
  COLLABORATION_SHARE: 'collaboration.share',
  COLLABORATION_DELIVER: 'collaboration.deliver',
  KNOWLEDGE_READ: 'knowledge.read',
  CONTACTS_READ: 'contacts.read',
  ARTIFACTS_LEASE: 'artifacts.lease',
  WPS_WRITE: 'wps.write',
});

/** @type {ReadonlyArray<string>} */
export const SCOPE_VALUES = Object.freeze(Object.values(SCOPES));

/**
 * Contract-level failure codes: stable, safe to serialize, understood by a
 * consumer that only knows `@ecpan/cloud-contract`.
 *
 * `GRANT_*` codes exist because `MIGRATION.md` §8.5 makes `GRANT_ACCOUNT_CHANGED`
 * the *judgement* of the A→B→A invariant. Folding it into a generic
 * `ACCOUNT_MISMATCH` (what the legacy service did, `service.mjs:151-157`) makes
 * the invariant unobservable from outside.
 */
export const CONTRACT_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  CAPABILITY_UNAVAILABLE: 'CAPABILITY_UNAVAILABLE',
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  TARGET_AMBIGUOUS: 'TARGET_AMBIGUOUS',
  ACCOUNT_MISMATCH: 'ACCOUNT_MISMATCH',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  SCOPE_NOT_GRANTED: 'SCOPE_NOT_GRANTED',
  RESOURCE_NOT_GRANTED: 'RESOURCE_NOT_GRANTED',
  GRANT_NOT_FOUND: 'GRANT_NOT_FOUND',
  GRANT_DISABLED: 'GRANT_DISABLED',
  GRANT_EXPIRED: 'GRANT_EXPIRED',
  GRANT_NOT_ACTIVE: 'GRANT_NOT_ACTIVE',
  GRANT_CALLER_MISMATCH: 'GRANT_CALLER_MISMATCH',
  GRANT_PROVIDER_MISMATCH: 'GRANT_PROVIDER_MISMATCH',
  /**
   * A Grant's provider binding may not change. Deliberately distinct from
   * `GRANT_ACCOUNT_CHANGED`: one is "the same account moved to another bot"
   * (horizontal privilege escalation), the other is "a different account signed in".
   * Folding them together would let an operator read an escalation as a re-login.
   */
  GRANT_PROVIDER_IMMUTABLE: 'GRANT_PROVIDER_IMMUTABLE',
  GRANT_ACCOUNT_CHANGED: 'GRANT_ACCOUNT_CHANGED',
  GRANT_REVISION_MISMATCH: 'GRANT_REVISION_MISMATCH',
  GRANT_EXISTS: 'GRANT_EXISTS',
  INVALID_GRANT: 'INVALID_GRANT',
  PERSONAL_ACTOR_MISMATCH: 'PERSONAL_ACTOR_MISMATCH',
  PERSONAL_DIRECT_ONLY: 'PERSONAL_DIRECT_ONLY',
  GROUP_NOT_AUTHORIZED: 'GROUP_NOT_AUTHORIZED',
  CLOUD_DISABLED: 'CLOUD_DISABLED',
  DOMAIN_DISABLED: 'DOMAIN_DISABLED',
  INVALID_CONFIG: 'INVALID_CONFIG',
  RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  STALE_RESOURCE: 'STALE_RESOURCE',
  AMBIGUOUS_NAME: 'AMBIGUOUS_NAME',
  REVISION_CHANGED: 'REVISION_CHANGED',
  UPSTREAM_REJECTED: 'UPSTREAM_REJECTED',
  TOO_LARGE: 'TOO_LARGE',
  UNSAFE_URL: 'UNSAFE_URL',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  RATE_LIMITED: 'RATE_LIMITED',
  INVALID_AUDIT_METADATA: 'INVALID_AUDIT_METADATA',
  UNSAFE_AUDIT_METADATA: 'UNSAFE_AUDIT_METADATA',
});

/**
 * Plugin-private codes. They exist for exactly one purpose: when a capability
 * cannot be served at all, the caller must get a name for *why*, never a silent
 * success and never a fabricated empty result.
 */
export const PLUGIN_ERROR_CODES = Object.freeze({
  /** The shared `ctx.ecpanClient` is absent, closed or exposes no connected bot. */
  UNAVAILABLE: 'ecpan-cloud-unavailable',
  /** The plugin has no implementation for this operation (yet). */
  CAPABILITY_NOT_IMPLEMENTED: 'ecpan-cloud-capability-not-implemented',
  /**
   * The operation needs the cloud JSSDK page channel (drive/groups/WPS), which
   * `ctx.ecpanClient` does not publish. This plugin publishes its own provider
   * as `ctx.ecpanCloudTransport`; if it is closed or replaced, reads are refused.
   */
  TRANSPORT_UNAVAILABLE: 'ecpan-cloud-transport-unavailable',
  /** `providerId` is well formed but unknown to the connector. */
  PROVIDER_UNKNOWN: 'ecpan-cloud-provider-unknown',
  /** More than one connected bot and the caller did not choose one. */
  PROVIDER_AMBIGUOUS: 'ecpan-cloud-provider-ambiguous',
  /** A Grant patch tried to rewrite identity/epoch (`updateGrant` whitelist). */
  GRANT_IDENTITY_IMMUTABLE: 'ecpan-cloud-grant-identity-immutable',
  GRANT_STORE_CORRUPT: 'ecpan-cloud-grant-store-corrupt',
  AUDIT_STORE_CORRUPT: 'ecpan-cloud-audit-store-corrupt',
  CONFIG_STORE_CORRUPT: 'ecpan-cloud-config-store-corrupt',
  EPOCH_STORE_CORRUPT: 'ecpan-cloud-epoch-store-corrupt',
  STORE_CLOSED: 'ecpan-cloud-store-closed',
});

/** @type {ReadonlyArray<string>} */
export const ERROR_CODE_VALUES = Object.freeze([
  ...Object.values(CONTRACT_ERROR_CODES),
  ...Object.values(PLUGIN_ERROR_CODES),
]);

/** The two non-interchangeable authorization tracks. */
export const CALL_KINDS = Object.freeze({
  SERVICE: 'service',
  IM_TURN: 'im-turn',
});

/** The meaning of the bytes/read view captured by a citation. */
export const REPRESENTATIONS = Object.freeze({
  FILE: 'file',
  OFFICE_SNAPSHOT: 'office-snapshot',
  METADATA: 'metadata',
});

/** Cloud content domains, each gated by its own switch and Scope. */
export const CLOUD_DOMAINS = Object.freeze(['drive', 'groups', 'collaboration', 'knowledge']);

/**
 * The structured Grant resource kinds (`grants.mjs:8-10`).
 *
 * `group-space` is an **IM** group (chat ids are `g<id>`); `group-disk` is a
 * **cloud-disk** group space (`diskType: 2`, addressed by its numeric `groupId`).
 * They are two different id namespaces that happen to hold numeric-looking ids,
 * so they are two distinct kinds instead of one kind with a discriminator: a
 * Grant for one must never be readable as a Grant for the other.
 */
export const CLOUD_RESOURCE_KINDS = Object.freeze([
  'drive-root',
  'group-space',
  'group-disk',
  'conversation',
  'delivery-target',
]);
