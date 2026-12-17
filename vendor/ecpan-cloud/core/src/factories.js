/**
 * Contract-owned resource structures are re-exported without parallel shapes.
 * Core adds authorization and safe local production; the contract remains the
 * single source of truth for validation and wire compatibility.
 */
export {
  createContentHash,
  createContentHash as normalizeHash,
  validateContentHash,
  createRevision,
  validateRevision,
  createArtifact,
  validateArtifact,
  createCitation,
  validateCitation,
  createCoverage,
  validateCoverage,
  createResourceRef,
  validateResourceRef,
} from '../../contract/src/index.js';
