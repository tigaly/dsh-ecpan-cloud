import { ERROR_CODES } from '../../contract/src/index.js';
import { fail, requireObject, requireText } from './utils.js';

export const TARGET_KINDS = Object.freeze({ IM: 'im', PORTAL: 'portal', WPS: 'wps' });

function parsedUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function isImTarget(target) {
  const url = parsedUrl(target?.url);
  return target?.type === 'page' && target?.title === 'pc-main' && url?.hash === '#/im';
}

export function isPortalTarget(target) {
  const url = parsedUrl(target?.url);
  return target?.type === 'page'
    && url?.origin === 'https://www.ecpan.cn'
    && url?.pathname === '/portal/';
}

export function isWpsPageTarget(target, title) {
  const url = parsedUrl(target?.url);
  return target?.type === 'page'
    && target?.title === title
    && url?.origin === 'https://www.ecpan.cn'
    && url?.pathname === '/space-view/viewFile';
}

export function wpsEditorPath(officeType, appFileId) {
  if (officeType !== 'w' && officeType !== 's') throw new TypeError('officeType must be w or s.');
  const id = requireText(appFileId, 'appFileId', { maximum: 512 });
  return `/wps/v7/weboffice/office/${officeType}/${id}`;
}

function normalizeIdentity(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = ['accountId', 'userId', 'usn', 'uid', 'cloudSubject'];
    const present = keys.filter((key) => value[key] !== undefined && value[key] !== null);
    if (present.length !== 1) return null;
    value = value[present[0]];
  }
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const identity = String(value).trim();
  return identity && identity.length <= 512 && !/[\x00-\x1f\x7f]/.test(identity) ? identity : null;
}

function validateWebSocket(target) {
  const url = parsedUrl(target?.webSocketDebuggerUrl);
  if (!url || (url.protocol !== 'ws:' && url.protocol !== 'wss:')) {
    throw fail(ERROR_CODES.TARGET_NOT_FOUND, 'The selected target has no usable CDP WebSocket.', {
      providerCode: 'CDP_WEBSOCKET_MISSING',
    });
  }
}

/**
 * Select a target without relying on a persistent target id. Multiple portal
 * pages are merged only after every candidate resolves to the same non-empty
 * account identity. A title alone is never sufficient account evidence.
 */
export async function selectEcpanTarget(targets, options = {}) {
  if (!Array.isArray(targets)) throw new TypeError('targets must be an array.');
  requireObject(options, 'target selection options');
  const kind = options.kind ?? TARGET_KINDS.IM;
  const title = kind === TARGET_KINDS.WPS
    ? requireText(options.title, 'title', { maximum: 1024 })
    : undefined;
  let candidates;
  if (kind === TARGET_KINDS.IM) candidates = targets.filter(isImTarget);
  else if (kind === TARGET_KINDS.PORTAL) candidates = targets.filter(isPortalTarget);
  else if (kind === TARGET_KINDS.WPS) candidates = targets.filter((target) => isWpsPageTarget(target, title));
  else throw new TypeError(`Unknown target kind: ${String(kind)}`);

  if (candidates.length === 0) {
    throw fail(ERROR_CODES.TARGET_NOT_FOUND, `No ${kind} target matches the required URL and title.`, {
      providerCode: 'TARGET_NOT_FOUND',
    });
  }
  if (kind !== TARGET_KINDS.PORTAL && candidates.length !== 1) {
    throw fail(ERROR_CODES.TARGET_AMBIGUOUS, `More than one ${kind} target matches the required identity.`, {
      providerCode: 'TARGET_AMBIGUOUS',
    });
  }

  const expected = options.expectedAccount === undefined || options.expectedAccount === null
    ? null
    : normalizeIdentity(options.expectedAccount);
  if ((options.expectedAccount !== undefined && options.expectedAccount !== null) && !expected) {
    throw new TypeError('expectedAccount is not a valid account identity.');
  }
  const needsIdentity = candidates.length > 1 || expected !== null;
  if (needsIdentity) {
    if (typeof options.accountResolver !== 'function') {
      throw fail(ERROR_CODES.TARGET_AMBIGUOUS, 'Target account verification requires an accountResolver.', {
        providerCode: 'ACCOUNT_EVIDENCE_REQUIRED',
      });
    }
    let selectedIdentity = expected;
    for (const candidate of candidates) {
      const identity = normalizeIdentity(await options.accountResolver(candidate));
      if (!identity) {
        throw fail(ERROR_CODES.TARGET_AMBIGUOUS, 'The target account could not be verified.', {
          providerCode: 'ACCOUNT_EVIDENCE_MISSING',
        });
      }
      if (selectedIdentity !== null && identity !== selectedIdentity) {
        throw fail(ERROR_CODES.ACCOUNT_MISMATCH, 'A cloud target belongs to a different account.', {
          providerCode: 'ACCOUNT_MISMATCH',
        });
      }
      selectedIdentity = identity;
    }
  }

  // URL ordering is deterministic; no persisted CDP target id is consulted.
  candidates.sort((left, right) => String(left.url).localeCompare(String(right.url)));
  validateWebSocket(candidates[0]);
  return candidates[0];
}
