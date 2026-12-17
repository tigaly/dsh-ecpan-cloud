import { ERROR_CODE_VALUES } from './constants.js';
import {
  assert,
  assertAllowedKeys,
  assertPlainObject,
  normalizeIdentifier,
  normalizeInteger,
} from './internal.js';
import { createResourceRef } from './resource-ref.js';

const COMPLETE_VALUES = [true, false, 'unknown'];

/**
 * Describe actual pagination/scan coverage. `complete` is deliberately
 * tri-state; a provider that cannot prove completeness must use false or
 * "unknown", never silently coerce it to true.
 */
export function createCoverage(input) {
  assertPlainObject(input, 'coverage');
  assertAllowedKeys(input, ['complete', 'nextCursor', 'scannedCount', 'failures'], 'coverage');
  assert(COMPLETE_VALUES.includes(input.complete), 'coverage.complete must be true, false, or "unknown".');

  const output = { complete: input.complete };
  if (input.nextCursor !== undefined) {
    output.nextCursor = normalizeIdentifier(input.nextCursor, 'coverage.nextCursor', { maximum: 4096 });
  }
  if (input.scannedCount !== undefined) {
    output.scannedCount = normalizeInteger(input.scannedCount, 'coverage.scannedCount');
  }
  if (input.failures !== undefined) {
    assert(Array.isArray(input.failures) && input.failures.length <= 1000,
      'coverage.failures must be an array with at most 1000 entries.');
    output.failures = Object.freeze(input.failures.map((failure, index) => {
      const field = `coverage.failures[${index}]`;
      assertPlainObject(failure, field);
      assertAllowedKeys(failure, ['resource', 'code'], field);
      assert(ERROR_CODE_VALUES.includes(failure.code), `${field}.code must be a stable cloud error code.`);
      return Object.freeze({ resource: createResourceRef(failure.resource), code: failure.code });
    }));
  }
  if (input.complete === true) {
    assert(output.nextCursor === undefined, 'complete coverage cannot have nextCursor.');
    assert(output.failures === undefined || output.failures.length === 0,
      'complete coverage cannot report failures.');
  }
  return Object.freeze(output);
}

/** Return true or throw CloudError(INVALID_ARGUMENT). */
export function validateCoverage(input) {
  createCoverage(input);
  return true;
}
