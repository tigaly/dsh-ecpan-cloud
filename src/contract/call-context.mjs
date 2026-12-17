import { CALL_KINDS } from './constants.mjs';
import {
  assert,
  assertAllowedKeys,
  assertPlainObject,
  normalizeIdentifier,
  normalizeInteger,
  normalizeText,
  normalizeUuid,
} from './internal.mjs';

const TOP_LEVEL_KEYS = ['auth', 'requestId', 'reason', 'sessionId', 'idempotencyKey', 'signal'];
const AUTH_KEYS = ['kind', 'callerId', 'grantId', 'promptRpcId', 'turn'];

function normalizeSignal(signal) {
  if (signal === undefined) return undefined;
  assert(signal !== null && typeof signal === 'object' && typeof signal.aborted === 'boolean'
    && typeof signal.addEventListener === 'function' && typeof signal.removeEventListener === 'function',
  'signal must be an AbortSignal-compatible object.');
  assert(!signal.aborted, 'signal is already aborted; the call must not be started.');
  return signal;
}

/**
 * Validate and copy a common cloud call.
 *
 * Both authorization tracks parse, but only the Service track is *served* by this
 * plugin: the IM Turn proof needs the IM host's `stateStores` (`cloud-host.mjs:92`),
 * which an independent account-layer plugin cannot reach. `service.mjs` therefore
 * refuses an `im-turn` call with `ecpan-cloud-capability-not-implemented` — the
 * fail-closed direction `audit/cloud.md` §5.3 requires ("桥接缺失时降级为
 * fail-closed 而不是 fail-open").
 *
 * `sessionId` is only an IM binding locator/audit field; it never creates
 * authorization by itself.
 */
export function createCallContext(input, options = {}) {
  assertPlainObject(input, 'call');
  assertAllowedKeys(input, TOP_LEVEL_KEYS, 'call');
  assertPlainObject(options, 'options');
  assertAllowedKeys(options, ['write'], 'options');
  assert(typeof options.write === 'boolean' || options.write === undefined, 'options.write must be boolean.');

  assertPlainObject(input.auth, 'call.auth');
  assertAllowedKeys(input.auth, AUTH_KEYS, 'call.auth');
  assert(input.auth.kind === CALL_KINDS.SERVICE || input.auth.kind === CALL_KINDS.IM_TURN,
    'call.auth.kind must be "service" or "im-turn".');

  const callerId = normalizeIdentifier(input.auth.callerId, 'call.auth.callerId');
  const requestId = normalizeUuid(input.requestId);
  const reason = normalizeText(input.reason, 'call.reason', { maximum: 200 });
  const auth = { kind: input.auth.kind, callerId };
  let sessionId;

  if (input.auth.kind === CALL_KINDS.SERVICE) {
    auth.grantId = normalizeIdentifier(input.auth.grantId, 'call.auth.grantId');
    assert(input.auth.promptRpcId === undefined && input.auth.turn === undefined,
      'A Service Grant call must not carry IM Turn proof fields.');
    if (input.sessionId !== undefined) {
      sessionId = normalizeIdentifier(input.sessionId, 'call.sessionId', { maximum: 256 });
    }
  } else {
    assert(input.auth.grantId === undefined,
      'An IM Turn must not use grantId as a substitute for Turn proof.');
    sessionId = normalizeIdentifier(input.sessionId, 'call.sessionId', { maximum: 256 });
    auth.promptRpcId = normalizeIdentifier(input.auth.promptRpcId, 'call.auth.promptRpcId', { maximum: 256 });
    auth.turn = normalizeInteger(input.auth.turn, 'call.auth.turn', { minimum: 1 });
  }

  const output = { auth, requestId, reason };
  if (sessionId !== undefined) output.sessionId = sessionId;
  if (input.idempotencyKey !== undefined) {
    output.idempotencyKey = normalizeIdentifier(input.idempotencyKey, 'call.idempotencyKey', { maximum: 200 });
  }
  const signal = normalizeSignal(input.signal);
  if (signal !== undefined) output.signal = signal;

  Object.freeze(auth);
  return Object.freeze(output);
}
