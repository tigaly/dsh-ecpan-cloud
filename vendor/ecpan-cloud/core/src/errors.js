/** Stable error codes emitted by @ecpan/cloud-core. */
export const CORE_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_GRANT: 'INVALID_GRANT',
  GRANT_DISABLED: 'GRANT_DISABLED',
  GRANT_EXPIRED: 'GRANT_EXPIRED',
  GRANT_CALLER_MISMATCH: 'GRANT_CALLER_MISMATCH',
  GRANT_BOT_MISMATCH: 'GRANT_BOT_MISMATCH',
  GRANT_ACCOUNT_CHANGED: 'GRANT_ACCOUNT_CHANGED',
  GRANT_REVISION_MISMATCH: 'GRANT_REVISION_MISMATCH',
  SCOPE_DENIED: 'SCOPE_DENIED',
  RESOURCE_DENIED: 'RESOURCE_DENIED',
  INVALID_CONTEXT: 'INVALID_CONTEXT',
  PERSONAL_ACTOR_MISMATCH: 'PERSONAL_ACTOR_MISMATCH',
  AMBIGUOUS_NAME: 'AMBIGUOUS_NAME',
  NAME_NOT_FOUND: 'NAME_NOT_FOUND',
  INVALID_COVERAGE: 'INVALID_COVERAGE',
  COVERAGE_INCOMPLETE: 'COVERAGE_INCOMPLETE',
  UNSAFE_AUDIT_METADATA: 'UNSAFE_AUDIT_METADATA',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  SCAN_TIMEOUT: 'SCAN_TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  DOWNLOAD_HTTPS_REQUIRED: 'DOWNLOAD_HTTPS_REQUIRED',
  DOWNLOAD_USERINFO_FORBIDDEN: 'DOWNLOAD_USERINFO_FORBIDDEN',
  DOWNLOAD_HOST_FORBIDDEN: 'DOWNLOAD_HOST_FORBIDDEN',
  DOWNLOAD_REDIRECT_LIMIT: 'DOWNLOAD_REDIRECT_LIMIT',
  DOWNLOAD_HTTP_STATUS: 'DOWNLOAD_HTTP_STATUS',
  DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
  DOWNLOAD_CONTENT_TYPE: 'DOWNLOAD_CONTENT_TYPE',
  DOWNLOAD_TOO_LARGE: 'DOWNLOAD_TOO_LARGE',
  DOWNLOAD_SIZE_MISMATCH: 'DOWNLOAD_SIZE_MISMATCH',
  DOWNLOAD_HASH_MISMATCH: 'DOWNLOAD_HASH_MISMATCH',
  DOWNLOAD_TIMEOUT: 'DOWNLOAD_TIMEOUT',
  DOWNLOAD_ABORTED: 'DOWNLOAD_ABORTED',
  DOWNLOAD_DESTINATION_FORBIDDEN: 'DOWNLOAD_DESTINATION_FORBIDDEN',
  DOWNLOAD_DESTINATION_EXISTS: 'DOWNLOAD_DESTINATION_EXISTS',
});

/**
 * Error with a machine-readable code and explicitly non-retryable semantics by
 * default. Details must contain metadata only, never response bodies or URLs.
 */
export class CoreError extends Error {
  constructor(code, message, { details, cause, retryable = false } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CoreError';
    this.code = code;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

/** Return a CoreError, preserving an existing CoreError unchanged. */
export function toCoreError(error, fallbackCode = CORE_ERROR_CODES.INVALID_ARGUMENT) {
  if (error instanceof CoreError) return error;
  return new CoreError(fallbackCode, error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}
