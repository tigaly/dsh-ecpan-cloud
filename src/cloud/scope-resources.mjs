/**
 * Scope → resource compatibility for cloud administration.
 *
 * A syntactically valid Grant can still be useless (for example `groups.read` on a
 * `drive-root`). The matrix is host-neutral so an RPC handler and a settings panel
 * reject the same combinations before anything is persisted
 * (`scope-resources.mjs:1-7`).
 */
export const SCOPE_RESOURCE_RULES = Object.freeze({
  'drive.read': Object.freeze({ kinds: Object.freeze(['drive-root', 'group-disk']) }),
  'groups.read': Object.freeze({ kinds: Object.freeze(['group-space']) }),
  'collaboration.read': Object.freeze({ kinds: Object.freeze(['drive-root']) }),
  'collaboration.share': Object.freeze({ kinds: Object.freeze(['drive-root']), exactDocument: true }),
  'collaboration.deliver': Object.freeze({ kinds: Object.freeze(['delivery-target']) }),
  'knowledge.read': Object.freeze({ kinds: Object.freeze(['drive-root', 'group-space', 'group-disk']) }),
  'contacts.read': Object.freeze({ kinds: Object.freeze(['conversation']) }),
  'artifacts.lease': Object.freeze({ kinds: Object.freeze(['drive-root', 'group-space', 'group-disk']) }),
  'wps.write': Object.freeze({ kinds: Object.freeze(['drive-root']) }),
});

function error(code, message, details = {}) {
  return Object.freeze({ allowed: false, code, message, ...details });
}

function matchesScopeResource(scope, resource) {
  const rule = SCOPE_RESOURCE_RULES[scope];
  if (!rule || !rule.kinds.includes(resource?.kind)) return false;
  if (rule.exactDocument) {
    // An exact document Grant is `drive-root{parentId:<appFileId>,recursive:false}`
    // and must not be mistaken for the drive root or a recursive folder Grant.
    return resource.kind === 'drive-root' && resource.recursive === false
      && String(resource.parentId) !== '-2';
  }
  return true;
}

/** Return `{allowed:true}` or a stable, non-secret mismatch description. */
export function validateScopeResources(scopes, resources) {
  if (!Array.isArray(scopes) || scopes.length === 0) return error('SCOPE_REQUIRED', 'Select at least one scope.');
  if (!Array.isArray(resources) || resources.length === 0) {
    return error('RESOURCE_REQUIRED', 'Add at least one structured resource.');
  }
  for (const resource of resources) {
    // Second, independent kind whitelist (DESIGN §7.1 #5). It is duplicated from
    // `CLOUD_RESOURCE_KINDS` on purpose today, which means a new kind must be added
    // in both places; forgetting this one reports RESOURCE_KIND_UNKNOWN even though
    // the rule table above already accepts the kind.
    if (!SCOPE_RESOURCE_RULES
      || !['drive-root', 'group-space', 'group-disk', 'conversation', 'delivery-target'].includes(resource?.kind)) {
      return error('RESOURCE_KIND_UNKNOWN', `Unknown cloud resource kind: ${String(resource?.kind)}`);
    }
  }
  for (const scope of scopes) {
    const rule = SCOPE_RESOURCE_RULES[scope];
    if (!rule) return error('SCOPE_UNKNOWN', `Unknown cloud scope: ${String(scope)}`, { scope });
    if (!resources.some((resource) => matchesScopeResource(scope, resource))) {
      return error('SCOPE_RESOURCE_MISMATCH', `${scope} requires ${rule.kinds.join(' or ')}.`, {
        scope, requiredKinds: rule.kinds,
      });
    }
  }
  for (const resource of resources) {
    const used = scopes.some((scope) => matchesScopeResource(scope, resource));
    if (!used) {
      return error('RESOURCE_SCOPE_MISMATCH', `${resource.kind} does not serve any selected scope.`, {
        resourceKind: resource.kind,
      });
    }
  }
  return Object.freeze({ allowed: true });
}
