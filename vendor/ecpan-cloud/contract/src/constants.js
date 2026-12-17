/** The wire-contract major version. */
export const CONTRACT_VERSION = 1;

/**
 * Stable authorization scopes. Cloud writes are narrow, explicit capabilities;
 * artifacts.lease only controls the local lease lifecycle.
 */
export const SCOPES = Object.freeze({
  DRIVE_READ: 'drive.read',
  GROUPS_READ: 'groups.read',
  COLLABORATION_READ: 'collaboration.read',
  COLLABORATION_SHARE: 'collaboration.share',
  COLLABORATION_DELIVER: 'collaboration.deliver',
  KNOWLEDGE_READ: 'knowledge.read',
  CONTACTS_READ: 'contacts.read',
  ARTIFACTS_READ: 'artifacts.read',
  ARTIFACTS_LEASE: 'artifacts.lease',
});

/** Alias retained for consumers that prefer an explicit cloud prefix. */
export const CLOUD_SCOPES = SCOPES;

/** @type {ReadonlyArray<string>} */
export const SCOPE_VALUES = Object.freeze(Object.values(SCOPES));

/** Stable machine-readable error codes. */
export const ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  CAPABILITY_UNAVAILABLE: 'CAPABILITY_UNAVAILABLE',
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  TARGET_AMBIGUOUS: 'TARGET_AMBIGUOUS',
  ACCOUNT_MISMATCH: 'ACCOUNT_MISMATCH',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  SCOPE_NOT_GRANTED: 'SCOPE_NOT_GRANTED',
  RESOURCE_NOT_FOUND: 'RESOURCE_NOT_FOUND',
  STALE_RESOURCE: 'STALE_RESOURCE',
  AMBIGUOUS_NAME: 'AMBIGUOUS_NAME',
  REVISION_CHANGED: 'REVISION_CHANGED',
  UPSTREAM_REJECTED: 'UPSTREAM_REJECTED',
  TOO_LARGE: 'TOO_LARGE',
  UNSAFE_URL: 'UNSAFE_URL',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
});

/** Alias retained for consumers that prefer an explicit cloud prefix. */
export const CLOUD_ERROR_CODES = ERROR_CODES;

/** @type {ReadonlyArray<string>} */
export const ERROR_CODE_VALUES = Object.freeze(Object.values(ERROR_CODES));

/** The two non-interchangeable authorization tracks. */
export const CALL_KINDS = Object.freeze({
  SERVICE: 'service',
  IM_TURN: 'im-turn',
});

/** Alias for the authorization kind enum. */
export const AUTH_KINDS = CALL_KINDS;

/** The meaning of the bytes/read view captured by a citation. */
export const REPRESENTATIONS = Object.freeze({
  FILE: 'file',
  OFFICE_SNAPSHOT: 'office-snapshot',
  EDITOR_LIVE: 'editor-live',
  METADATA: 'metadata',
});

/** @type {ReadonlyArray<string>} */
export const REPRESENTATION_VALUES = Object.freeze(Object.values(REPRESENTATIONS));
