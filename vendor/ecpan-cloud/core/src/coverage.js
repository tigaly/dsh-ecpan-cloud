import { createCoverage as createContractCoverage, ERROR_CODE_VALUES } from '../../contract/src/index.js';
import { CORE_ERROR_CODES, CoreError } from './errors.js';
import { requireInteger, requireObject, requireString } from './_utils.js';

/**
 * Build truthful coverage for a multi-root scan. Any failed root makes the
 * aggregate status "failed"; successful roots retain their own "complete"
 * status. There is no success-by-default path.
 */
export function createScanCoverage(rootResults) {
  if (!Array.isArray(rootResults) || rootResults.length === 0) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_COVERAGE, 'at least one root result is required');
  }
  const roots = rootResults.map((result, index) => {
    requireObject(result, `rootResults[${index}]`);
    requireString(result.rootId, `rootResults[${index}].rootId`, { maxLength: 256 });
    if (result.status !== 'complete' && result.status !== 'failed') {
      throw new CoreError(
        CORE_ERROR_CODES.INVALID_COVERAGE,
        `rootResults[${index}].status must be complete or failed`,
      );
    }
    const scannedItems = result.scannedItems === undefined ? 0 : result.scannedItems;
    requireInteger(scannedItems, `rootResults[${index}].scannedItems`, { min: 0 });
    if (result.status === 'failed') {
      requireString(result.failureCode, `rootResults[${index}].failureCode`, { maxLength: 128 });
      if (!ERROR_CODE_VALUES.includes(result.failureCode)) {
        throw new CoreError(CORE_ERROR_CODES.INVALID_COVERAGE, 'failureCode must be a stable cloud error code');
      }
    } else if (result.failureCode !== undefined) {
      throw new CoreError(
        CORE_ERROR_CODES.INVALID_COVERAGE,
        'a complete root must not carry failureCode',
      );
    }
    return Object.freeze({
      rootId: result.rootId,
      status: result.status,
      scannedItems,
      ...(result.status === 'failed' ? { failureCode: result.failureCode } : {}),
    });
  });
  const rootIds = new Set();
  for (const root of roots) {
    if (rootIds.has(root.rootId)) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_COVERAGE, `duplicate rootId: ${root.rootId}`);
    }
    rootIds.add(root.rootId);
  }
  const failedRoots = roots.filter((root) => root.status === 'failed').length;
  return Object.freeze({
    status: failedRoots === 0 ? 'complete' : 'failed',
    complete: failedRoots === 0,
    totalRoots: roots.length,
    completeRoots: roots.length - failedRoots,
    failedRoots,
    scannedItems: roots.reduce((total, root) => total + root.scannedItems, 0),
    roots: Object.freeze(roots),
  });
}

/**
 * Convert rich core scan state into the contract-owned coverage shape. Root
 * results are recomputed, so callers cannot forge an aggregate complete flag.
 */
export function toContractCoverage(scanCoverage) {
  requireObject(scanCoverage, 'scanCoverage');
  const scan = createScanCoverage(scanCoverage.roots);
  return createContractCoverage({
    complete: scan.complete,
    scannedCount: scan.scannedItems,
    ...(scan.failedRoots === 0
      ? {}
      : {
          failures: scan.roots
            .filter((root) => root.status === 'failed')
            .map((root) => ({
              resource: { kind: 'scan-root', id: root.rootId },
              code: root.failureCode,
            })),
        }),
  });
}

/** Throw unless every root was scanned completely. */
export function assertCompleteCoverage(coverage) {
  requireObject(coverage, 'coverage');
  if (coverage.complete !== true || coverage.status !== 'complete' || coverage.failedRoots !== 0) {
    throw new CoreError(CORE_ERROR_CODES.COVERAGE_INCOMPLETE, 'scan coverage is incomplete');
  }
  return coverage;
}
