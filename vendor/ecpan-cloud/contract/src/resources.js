import { REPRESENTATION_VALUES } from './constants.js';
import { createCoverage } from './coverage.js';
import {
  assert,
  assertAllowedKeys,
  assertPlainObject,
  normalizeIdentifier,
  normalizeInteger,
  normalizeIsoDate,
  normalizeLocalPath,
  normalizeText,
} from './internal.js';
import { createResourceRef } from './resource-ref.js';

function normalizeVersion(value, field, { rejectZero = false } = {}) {
  if (typeof value === 'number') {
    normalizeInteger(value, field);
    value = String(value);
  }
  const normalized = normalizeIdentifier(value, field, { maximum: 128 });
  assert(!(rejectZero && normalized === '0'), `${field}=0 is not a reliable provider version.`);
  return normalized;
}

/** A content hash with an explicit algorithm; hexadecimal is normalized lower-case. */
export function createContentHash(input) {
  assertPlainObject(input, 'hash');
  assertAllowedKeys(input, ['algorithm', 'value'], 'hash');
  assert(typeof input.algorithm === 'string', 'hash.algorithm must be "md5" or "sha256".');
  const algorithm = input.algorithm.toLowerCase();
  assert(algorithm === 'md5' || algorithm === 'sha256', 'hash.algorithm must be "md5" or "sha256".');
  assert(typeof input.value === 'string', 'hash.value must be a hexadecimal string.');
  const value = input.value.toLowerCase();
  const expectedLength = algorithm === 'md5' ? 32 : 64;
  assert(value.length === expectedLength && new RegExp(`^[0-9a-f]{${expectedLength}}$`).test(value),
    `hash.value must be ${expectedLength} hexadecimal characters for ${algorithm}.`);
  return Object.freeze({ algorithm, value });
}

/** Return true or throw CloudError(INVALID_ARGUMENT). */
export function validateContentHash(input) {
  createContentHash(input);
  return true;
}

/**
 * Version and representation of the cited bytes/read view. providerVersion=0
 * is rejected because Ecpan portal version zero is not a version guarantee.
 */
export function createRevision(input) {
  assertPlainObject(input, 'revision');
  assertAllowedKeys(input, ['providerVersion', 'usn', 'hash', 'representation'], 'revision');
  const output = {};
  if (input.providerVersion !== undefined) {
    output.providerVersion = normalizeVersion(input.providerVersion, 'revision.providerVersion', { rejectZero: true });
  }
  if (input.usn !== undefined) output.usn = normalizeVersion(input.usn, 'revision.usn');
  output.hash = createContentHash(input.hash);
  assert(REPRESENTATION_VALUES.includes(input.representation),
    'revision.representation must be file, office-snapshot, editor-live, or metadata.');
  output.representation = input.representation;
  return Object.freeze(output);
}

/** Return true or throw CloudError(INVALID_ARGUMENT). */
export function validateRevision(input) {
  createRevision(input);
  return true;
}

function hashesEqual(left, right) {
  return left.algorithm === right.algorithm && left.value === right.value;
}

function normalizeLeaseArtifact(input, field = 'artifact') {
  assertPlainObject(input, field);
  assertAllowedKeys(input, ['leaseId', 'path', 'bytes'], field);
  return Object.freeze({
    leaseId: normalizeIdentifier(input.leaseId, `${field}.leaseId`),
    path: normalizeLocalPath(input.path, `${field}.path`),
    bytes: normalizeInteger(input.bytes, `${field}.bytes`),
  });
}

/**
 * A controlled local artifact and its finite lease. Core remains responsible
 * for confining path to its configured artifact root and for deleting it when
 * the lease ends; the contract enforces shape, hash, origin and expiry.
 */
export function createArtifact(input) {
  assertPlainObject(input, 'artifact');
  assertAllowedKeys(input,
    ['leaseId', 'path', 'bytes', 'hash', 'source', 'revision', 'retrievedAt', 'expiresAt'],
    'artifact');

  const hash = createContentHash(input.hash);
  const revision = createRevision(input.revision);
  assert(hashesEqual(hash, revision.hash), 'artifact.hash must equal artifact.revision.hash.');
  const retrievedAt = normalizeIsoDate(input.retrievedAt, 'artifact.retrievedAt');
  const expiresAt = normalizeIsoDate(input.expiresAt, 'artifact.expiresAt');
  assert(Date.parse(expiresAt) > Date.parse(retrievedAt), 'artifact.expiresAt must be later than retrievedAt.');

  return Object.freeze({
    leaseId: normalizeIdentifier(input.leaseId, 'artifact.leaseId'),
    path: normalizeLocalPath(input.path),
    bytes: normalizeInteger(input.bytes, 'artifact.bytes'),
    hash,
    source: createResourceRef(input.source),
    revision,
    retrievedAt,
    expiresAt,
  });
}

/** Return true or throw CloudError(INVALID_ARGUMENT). */
export function validateArtifact(input) {
  createArtifact(input);
  return true;
}

/**
 * A versioned citation. `artifact` accepts either the documented lease summary
 * or a full Artifact; the returned citation always contains only leaseId, path
 * and bytes. `locator` is optional and must come from a real parser/provider.
 */
export function createCitation(input) {
  assertPlainObject(input, 'citation');
  assertAllowedKeys(input, [
    'citationId', 'rootId', 'resource', 'title', 'parentPath', 'revision',
    'retrievedAt', 'sourceModifiedAt', 'artifact', 'coverage', 'locator',
  ], 'citation');
  assertPlainObject(input.artifact, 'citation.artifact');
  const artifact = Object.hasOwn(input.artifact, 'source')
    ? (() => {
        const full = createArtifact(input.artifact);
        return normalizeLeaseArtifact({ leaseId: full.leaseId, path: full.path, bytes: full.bytes }, 'citation.artifact');
      })()
    : normalizeLeaseArtifact(input.artifact, 'citation.artifact');

  const output = {
    citationId: normalizeIdentifier(input.citationId, 'citation.citationId'),
    rootId: normalizeIdentifier(input.rootId, 'citation.rootId'),
    resource: createResourceRef(input.resource),
    title: normalizeText(input.title, 'citation.title', { maximum: 1024 }),
    parentPath: normalizeText(input.parentPath, 'citation.parentPath', { maximum: 4096, allowEmpty: true }),
    revision: createRevision(input.revision),
    retrievedAt: normalizeIsoDate(input.retrievedAt, 'citation.retrievedAt'),
    artifact,
    coverage: createCoverage(input.coverage),
  };
  if (input.sourceModifiedAt !== undefined) {
    // Insert before retrievedAt in serialized output without requiring it.
    const withSourceDate = {
      citationId: output.citationId,
      rootId: output.rootId,
      resource: output.resource,
      title: output.title,
      parentPath: output.parentPath,
      revision: output.revision,
      retrievedAt: output.retrievedAt,
      sourceModifiedAt: normalizeIsoDate(input.sourceModifiedAt, 'citation.sourceModifiedAt'),
      artifact: output.artifact,
      coverage: output.coverage,
    };
    if (input.locator !== undefined) withSourceDate.locator = normalizeText(input.locator, 'citation.locator', { maximum: 512 });
    return Object.freeze(withSourceDate);
  }
  if (input.locator !== undefined) output.locator = normalizeText(input.locator, 'citation.locator', { maximum: 512 });
  return Object.freeze(output);
}

/** Return true or throw CloudError(INVALID_ARGUMENT). */
export function validateCitation(input) {
  createCitation(input);
  return true;
}
