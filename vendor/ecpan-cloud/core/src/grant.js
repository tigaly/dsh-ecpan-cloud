import { CORE_ERROR_CODES, CoreError } from './errors.js';
import {
  parseTimestamp,
  requireGeneration,
  requireInteger,
  requireObject,
  requireString,
} from './_utils.js';

function validateGrant(grant) {
  requireObject(grant, 'grant');
  requireString(grant.callerId, 'grant.callerId', { wildcard: false, maxLength: 256 });
  requireString(grant.botId, 'grant.botId', { wildcard: false, maxLength: 256 });
  requireGeneration(grant.accountGeneration, 'grant.accountGeneration');
  requireInteger(grant.revision, 'grant.revision', { min: 0 });
  if (grant.enabled !== true && grant.enabled !== false) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_GRANT, 'grant.enabled must be boolean');
  }
  if (!Array.isArray(grant.scopes) || grant.scopes.length === 0) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_GRANT, 'grant.scopes must be a non-empty array');
  }
  if (!Array.isArray(grant.resources) || grant.resources.length === 0) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_GRANT, 'grant.resources must be a non-empty array');
  }
  for (const [index, scope] of grant.scopes.entries()) {
    requireString(scope, `grant.scopes[${index}]`, { wildcard: false });
  }
  if (new Set(grant.scopes).size !== grant.scopes.length) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_GRANT, 'grant.scopes must not contain duplicates');
  }
  for (const [index, resource] of grant.resources.entries()) {
    requireString(resource, `grant.resources[${index}]`, { wildcard: false });
  }
  if (new Set(grant.resources).size !== grant.resources.length) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_GRANT, 'grant.resources must not contain duplicates');
  }
  if (grant.expiresAt !== null) parseTimestamp(grant.expiresAt, 'grant.expiresAt');
}

function deny(code, message) {
  return Object.freeze({ allowed: false, code, message });
}

/**
 * Evaluate an exact-action/exact-resource grant without throwing for denials.
 *
 * The request must echo the latest grant revision. Callers must load the grant
 * from their authoritative store on every operation; a stale revision is not a
 * substitute for revocation lookup. Wildcards are rejected, never expanded.
 *
 * @param {object} grant Grant with callerId, botId, scopes, resources,
 * accountGeneration, enabled, expiresAt (ISO string or null), and revision.
 * @param {object} request Authorization request. `revision` is required.
 * @param {{now?: string|number|Date}} [options] Clock override for tests.
 * @returns {{allowed: true, revision: number}|{allowed: false, code: string, message: string}}
 */
export function evaluateGrant(grant, request, options = {}) {
  try {
    validateGrant(grant);
    requireObject(request, 'request');
    requireString(request.callerId, 'request.callerId', { wildcard: false, maxLength: 256 });
    requireString(request.botId, 'request.botId', { wildcard: false, maxLength: 256 });
    requireGeneration(request.accountGeneration, 'request.accountGeneration');
    requireInteger(request.revision, 'request.revision', { min: 0 });
    requireString(request.action, 'request.action', { wildcard: false });
    requireString(request.resource, 'request.resource', { wildcard: false });
  } catch (error) {
    return deny(
      error instanceof CoreError && error.code === CORE_ERROR_CODES.INVALID_GRANT
        ? error.code
        : CORE_ERROR_CODES.INVALID_GRANT,
      error instanceof Error ? error.message : String(error),
    );
  }

  if (!grant.enabled) return deny(CORE_ERROR_CODES.GRANT_DISABLED, 'grant is disabled or revoked');
  if (grant.expiresAt !== null) {
    const now = options.now === undefined ? Date.now() : parseTimestamp(options.now, 'options.now');
    if (parseTimestamp(grant.expiresAt, 'grant.expiresAt') <= now) {
      return deny(CORE_ERROR_CODES.GRANT_EXPIRED, 'grant has expired');
    }
  }
  if (grant.callerId !== request.callerId) {
    return deny(CORE_ERROR_CODES.GRANT_CALLER_MISMATCH, 'caller does not match grant');
  }
  if (grant.botId !== request.botId) {
    return deny(CORE_ERROR_CODES.GRANT_BOT_MISMATCH, 'bot does not match grant');
  }
  if (grant.accountGeneration !== request.accountGeneration) {
    return deny(CORE_ERROR_CODES.GRANT_ACCOUNT_CHANGED, 'account generation has changed');
  }
  if (grant.revision !== request.revision) {
    return deny(CORE_ERROR_CODES.GRANT_REVISION_MISMATCH, 'grant revision is stale');
  }
  if (!grant.scopes.includes(request.action)) {
    return deny(CORE_ERROR_CODES.SCOPE_DENIED, 'action is not granted');
  }
  if (!grant.resources.includes(request.resource)) {
    return deny(CORE_ERROR_CODES.RESOURCE_DENIED, 'resource is not granted');
  }
  return Object.freeze({ allowed: true, revision: grant.revision });
}

/**
 * Assert a grant and return an authorization token containing no session data.
 * @throws {CoreError} A stable denial code when authorization fails.
 */
export function authorizeGrant(grant, request, options = {}) {
  const decision = evaluateGrant(grant, request, options);
  if (!decision.allowed) throw new CoreError(decision.code, decision.message);
  return Object.freeze({
    callerId: request.callerId,
    botId: request.botId,
    accountGeneration: request.accountGeneration,
    grantRevision: request.revision,
    action: request.action,
    resource: request.resource,
  });
}
