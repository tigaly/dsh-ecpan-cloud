import { CONTRACT_VERSION } from './constants.mjs';
import { createCoverage } from './coverage.mjs';
import {
  assert,
  assertAllowedKeys,
  assertPlainObject,
  normalizeIdentifier,
  normalizeInteger,
  normalizeIsoDate,
  normalizeJsonData,
  normalizeUuid,
} from './internal.mjs';

const ENVELOPE_KEYS = [
  'contractVersion', 'requestId', 'auditId', 'providerId', 'botId',
  'accountEpoch', 'observedAt', 'data', 'coverage',
];

/**
 * Construct the common return envelope.
 *
 * `providerId` is the identity axis; `botId` is written next to it with the same
 * value because the legacy consumer (`ecpan-cloud-smoke`) and the current
 * connector both speak `botId` (`audit/cloud.md` §7.4, B1/B2 compatibility).
 * `accountEpoch` replaces the legacy `accountGeneration` field (§8.1.1 step 5:
 * naming per `MIGRATION.md` §6).
 */
export function createCloudEnvelope(input) {
  assertPlainObject(input, 'envelope');
  assertAllowedKeys(input, ENVELOPE_KEYS, 'envelope');
  assert(input.contractVersion === CONTRACT_VERSION,
    `envelope.contractVersion must be exactly ${CONTRACT_VERSION}.`);
  assert(Object.hasOwn(input, 'data'), 'envelope.data is required (use null when there is no value).');
  assert(Object.hasOwn(input, 'coverage'), 'envelope.coverage is required.');

  const providerId = normalizeIdentifier(input.providerId, 'envelope.providerId', { maximum: 256 });
  if (input.botId !== undefined) {
    assert(normalizeIdentifier(input.botId, 'envelope.botId', { maximum: 256 }) === providerId,
      'envelope.botId must equal envelope.providerId when both are present.');
  }

  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    requestId: normalizeUuid(input.requestId, 'envelope.requestId'),
    auditId: normalizeIdentifier(input.auditId, 'envelope.auditId', { maximum: 256 }),
    providerId,
    botId: providerId,
    accountEpoch: normalizeInteger(input.accountEpoch, 'envelope.accountEpoch', { minimum: 1 }),
    observedAt: normalizeIsoDate(input.observedAt, 'envelope.observedAt'),
    data: normalizeJsonData(input.data),
    coverage: createCoverage(input.coverage),
  });
}
