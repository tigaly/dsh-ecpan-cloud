import { authorizeGrant } from './grant.js';
import { CORE_ERROR_CODES, CoreError } from './errors.js';
import { requireGeneration, requireInteger, requireObject, requireString } from './_utils.js';

function normalizeContext(context, kind) {
  try {
    requireObject(context, 'context');
    if (context.kind !== kind) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_CONTEXT, `context.kind must be ${kind}`);
    }
    requireString(context.botId, 'context.botId', { wildcard: false, maxLength: 256 });
    requireGeneration(context.accountGeneration, 'context.accountGeneration');
    requireInteger(context.grantRevision, 'context.grantRevision', { min: 0 });
    requireString(context.spaceType, 'context.spaceType', { maxLength: 64 });
    if (!['personal', 'group', 'collaboration', 'knowledge'].includes(context.spaceType)) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_CONTEXT, 'context.spaceType is not supported');
    }
    requireString(context.cloudSubject, 'context.cloudSubject', { maxLength: 256 });
  } catch (error) {
    if (error instanceof CoreError && error.code === CORE_ERROR_CODES.INVALID_CONTEXT) throw error;
    throw new CoreError(CORE_ERROR_CODES.INVALID_CONTEXT, 'invalid authorization context', {
      cause: error,
    });
  }
}

function assertPersonalActor(spaceType, actor, cloudSubject) {
  if (spaceType === 'personal' && actor !== cloudSubject) {
    throw new CoreError(
      CORE_ERROR_CODES.PERSONAL_ACTOR_MISMATCH,
      'personal-space actor must equal cloudSubject',
    );
  }
}

/**
 * Validate an IM-turn context. sessionId is correlation data only; actor is
 * mandatory and is never derived from sessionId.
 */
export function assertImTurnContext(context) {
  normalizeContext(context, 'im-turn');
  try {
    requireString(context.sessionId, 'context.sessionId', { maxLength: 256 });
    requireString(context.turnId, 'context.turnId', { maxLength: 256 });
    requireString(context.actor, 'context.actor', { wildcard: false, maxLength: 256 });
  } catch (error) {
    throw new CoreError(
      CORE_ERROR_CODES.INVALID_CONTEXT,
      'IM turn requires explicit sessionId, turnId, and actor; sessionId cannot authorize a turn',
      { cause: error },
    );
  }
  assertPersonalActor(context.spaceType, context.actor, context.cloudSubject);
  return Object.freeze({
    kind: 'im-turn',
    sessionId: context.sessionId,
    turnId: context.turnId,
    actor: context.actor,
    cloudSubject: context.cloudSubject,
    botId: context.botId,
    accountGeneration: context.accountGeneration,
    grantRevision: context.grantRevision,
    spaceType: context.spaceType,
  });
}

/**
 * Validate a non-IM service context. Its callerId is explicit and independent
 * of any chat session; service grants cannot be borrowed from an IM turn.
 */
export function assertServiceGrantContext(context) {
  normalizeContext(context, 'service');
  try {
    requireString(context.callerId, 'context.callerId', { wildcard: false, maxLength: 256 });
  } catch (error) {
    throw new CoreError(
      CORE_ERROR_CODES.INVALID_CONTEXT,
      'service authorization requires callerId; sessionId is not accepted as a caller',
      { cause: error },
    );
  }
  assertPersonalActor(context.spaceType, context.callerId, context.cloudSubject);
  return Object.freeze({
    kind: 'service',
    callerId: context.callerId,
    cloudSubject: context.cloudSubject,
    botId: context.botId,
    accountGeneration: context.accountGeneration,
    grantRevision: context.grantRevision,
    spaceType: context.spaceType,
  });
}

/** Authorize one IM turn against an IM caller grant. */
export function authorizeImTurn({ grant, context, action, resource, now } = {}) {
  const turn = assertImTurnContext(context);
  return authorizeGrant(
    grant,
    {
      callerId: turn.actor,
      botId: turn.botId,
      accountGeneration: turn.accountGeneration,
      revision: turn.grantRevision,
      action,
      resource,
    },
    { now },
  );
}

/** Authorize one service call against a separately issued service grant. */
export function authorizeServiceGrant({ grant, context, action, resource, now } = {}) {
  const service = assertServiceGrantContext(context);
  return authorizeGrant(
    grant,
    {
      callerId: service.callerId,
      botId: service.botId,
      accountGeneration: service.accountGeneration,
      revision: service.grantRevision,
      action,
      resource,
    },
    { now },
  );
}
