import { NEEDS_ACCOUNT_CONFIRMATION } from './grants.mjs';

/**
 * Legacy-Grant migration: **attribute, never enable**.
 *
 * `audit/cloud.md` §8.1.1 evaluates three options for the old `grants.json`, which
 * has no `cloudSubject`:
 *
 * | option | outcome | verdict |
 * |---|---|---|
 * | A. backfill with the current account | silently transfers A's grant to B | excluded |
 * | B. `enabled:false` + `needs-account-confirmation` | safe, but one human review per Grant | safe baseline |
 * | C. attribute from the audit log, then let a human confirm | B's cost, with evidence | recommended |
 *
 * This module implements the *evidence* half of C and nothing else. It has no
 * write path: `grantStore.confirmAccount()` is the only way a migrated Grant is
 * enabled, and calling it is a human decision.
 *
 * The two fail-closed rules from §8.1.1 are enforced in `attributeGrantsFromAudit`:
 *
 * - **zero evidence** (the Grant was never used, or the bounded 10 000-entry audit
 *   log rotated it away) → no attribution;
 * - **multiple subjects** (the Grant was used by more than one account) → no
 *   attribution.
 *
 * And even a *single*-subject attribution never enables the Grant: an old Grant
 * used only during A's window would come back to life after A→B→A, which is
 * precisely what D8 forbids. Evidence fills in *who*, the human decides *whether*.
 */

/** Audit evidence for one Grant, derived only from `cloudSubject` + `grantId`. */
export function attributeGrantsFromAudit({ grants = [], entries = [] } = {}) {
  const byGrant = new Map();
  for (const entry of entries) {
    if (!entry?.grantId) continue;
    const subject = entry.cloudSubject;
    if (typeof subject !== 'string' || !subject.trim()) continue;
    let bucket = byGrant.get(entry.grantId);
    if (!bucket) {
      bucket = { subjects: new Set(), count: 0, firstAt: null, lastAt: null };
      byGrant.set(entry.grantId, bucket);
    }
    bucket.subjects.add(subject);
    bucket.count += 1;
    const at = typeof entry.timestamp === 'string' ? entry.timestamp : null;
    if (at) {
      if (bucket.firstAt === null || at < bucket.firstAt) bucket.firstAt = at;
      if (bucket.lastAt === null || at > bucket.lastAt) bucket.lastAt = at;
    }
  }

  return grants.map((grant) => {
    const bucket = byGrant.get(grant.grantId) ?? null;
    const subjects = bucket ? [...bucket.subjects].sort() : [];
    let verdict;
    if (subjects.length === 0) verdict = 'no-evidence';
    else if (subjects.length > 1) verdict = 'multiple-subjects';
    else verdict = 'single-subject';

    return Object.freeze({
      grantId: grant.grantId,
      callerId: grant.callerId,
      providerId: grant.providerId,
      enabled: grant.enabled === true,
      migrationState: grant.migrationState ?? null,
      storedCloudSubject: grant.cloudSubject ?? null,
      evidence: Object.freeze({
        verdict,
        subjects: Object.freeze(subjects),
        entries: bucket?.count ?? 0,
        firstAt: bucket?.firstAt ?? null,
        lastAt: bucket?.lastAt ?? null,
      }),
      /**
       * Always false. Attribution narrows a review; it never performs one
       * (§8.1.1 "取证负责填 cloudSubject + 展示依据，启用权仍归人").
       */
      autoEnable: false,
      requiresReview: true,
      confirmationRequired: (grant.cloudSubject === null || grant.cloudSubject === undefined)
        && (grant.migrationState ?? null) !== undefined
        ? NEEDS_ACCOUNT_CONFIRMATION
        : null,
    });
  });
}

/**
 * Build the operator-facing migration report.
 *
 * It is read-only: it loads nothing, writes nothing and enables nothing. A caller
 * that wants to act on a row must call `confirmAccount(grantId, subject)` with the
 * *current* connection subject, which is a separate, explicit decision.
 */
export function buildMigrationReport({ grantStore, auditLog, now = () => Date.now() } = {}) {
  if (!grantStore || typeof grantStore.listGrants !== 'function') {
    throw new TypeError('buildMigrationReport requires a grant store');
  }
  const grants = grantStore.listGrants();
  const entries = auditLog && typeof auditLog.list === 'function' ? auditLog.list() : [];
  const rows = attributeGrantsFromAudit({ grants, entries });
  return Object.freeze({
    preparedAt: new Date(now()).toISOString(),
    total: rows.length,
    awaitingConfirmation: rows.filter((row) => row.confirmationRequired !== null).length,
    // The recurring reminder for an operator: this report cannot change a Grant.
    note: 'Attribution is evidence only. Enable a migrated Grant with an explicit account confirmation.',
    grants: Object.freeze(rows),
  });
}
