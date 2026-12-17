import { CONTRACT_VERSION } from './constants.js';
import { createCoverage } from './coverage.js';
import {
  assert,
  assertAllowedKeys,
  assertPlainObject,
  normalizeIdentifier,
  normalizeInteger,
  normalizeIsoDate,
  normalizeJsonData,
  normalizeUuid,
} from './internal.js';

const ENVELOPE_KEYS = [
  'contractVersion', 'requestId', 'auditId', 'botId', 'accountGeneration',
  'observedAt', 'data', 'coverage',
];

/**
 * Construct the common return envelope. `data` is defensively copied and must
 * be JSON-compatible and free of URLs/credential-bearing fields. Every caller
 * must provide an honest coverage object, including for single-item results.
 */
export function createCloudEnvelope(input) {
  assertPlainObject(input, 'envelope');
  assertAllowedKeys(input, ENVELOPE_KEYS, 'envelope');
  assert(input.contractVersion === CONTRACT_VERSION,
    `envelope.contractVersion must be exactly ${CONTRACT_VERSION}.`);
  assert(Object.hasOwn(input, 'data'), 'envelope.data is required (use null when there is no value).');
  assert(Object.hasOwn(input, 'coverage'), 'envelope.coverage is required.');

  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    requestId: normalizeUuid(input.requestId, 'envelope.requestId'),
    auditId: normalizeIdentifier(input.auditId, 'envelope.auditId', { maximum: 256 }),
    botId: normalizeIdentifier(input.botId, 'envelope.botId', { maximum: 256 }),
    accountGeneration: normalizeInteger(input.accountGeneration, 'envelope.accountGeneration', { minimum: 1 }),
    observedAt: normalizeIsoDate(input.observedAt, 'envelope.observedAt'),
    data: normalizeJsonData(input.data),
    coverage: createCoverage(input.coverage),
  });
}

/** Return true or throw CloudError(INVALID_ARGUMENT). */
export function validateCloudEnvelope(input) {
  createCloudEnvelope(input);
  return true;
}

/** Return-envelope aliases matching the design document's terminology. */
export const createReturnEnvelope = createCloudEnvelope;
export const validateReturnEnvelope = validateCloudEnvelope;
