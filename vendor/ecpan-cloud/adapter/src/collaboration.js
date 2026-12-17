import { createHmac, randomBytes } from 'node:crypto';

import { createResourceRef, ERROR_CODES } from '../../contract/src/index.js';
import { toDriveFileReference } from './drive.js';
import {
  assertMatchingAppFileId,
  deepFreeze,
  fail,
  providerInteger,
  requireCollaborationListSuccess,
  requireId,
  requireInteger,
  requireInviteInfoSuccess,
  requireObject,
  requireText,
  upstream,
} from './utils.js';

const LIST_PATHS = Object.freeze({
  own: '/api/v1/edit/invite/get/inviteList',
  invited: '/api/v1/edit/invite/get/invitedList',
});
const INVITE_INFO_PATH = '/api/v1/edit/invite/get/inviteInfo';
const INVITE_LINK_PATH = '/api/v1/edit/invite/create/inviteLink';
const INVITE_DELETE_PATH = '/api/v1/edit/invite/delete/inviteLink';
const WRITE_SUCCESS_CODES = new Set(['0010200001', 'S_OK']);
const MAX_RECIPIENTS = 1_000;

export function mapCollaborationPermission(value) {
  const permission = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (permission === 1) return 'restricted';
  if (permission === 2) return 'editable-link';
  if (permission === 3) return 'view-link';
  throw upstream('Collaboration returned an unknown permission value.', 'UNKNOWN_PERMISSION');
}

function optionalExpiration(value) {
  if (value === null || value === undefined) return null;
  return requireText(String(value), 'expiredDate', { maximum: 128 });
}

function collaborationReference(raw, { provider = false } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (provider) throw upstream('Collaboration returned a non-object list item.', 'INVALID_LIST_ITEM');
    requireObject(raw, 'collaboration reference');
  }
  if (raw.rootUsn !== undefined && raw.rootUsn !== null
    && raw.fileCreator !== undefined && raw.fileCreator !== null
    && String(raw.rootUsn) !== String(raw.fileCreator)) {
    throw fail(ERROR_CODES.STALE_RESOURCE, 'Collaboration list fields disagree about the file creator.', {
      providerCode: 'CREATOR_MISMATCH',
    });
  }
  try {
    return toDriveFileReference(raw);
  } catch (error) {
    if (error?.code === ERROR_CODES.STALE_RESOURCE) throw error;
    if (!provider) throw error;
    throw upstream('Collaboration returned incomplete getfileinfo mapping fields.', 'INVALID_FILE_MAPPING');
  }
}

function inviteIdentifier(value, field) {
  const normalized = requireId(value, field);
  if (/\s|:\/\/|\/\//u.test(normalized)) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be a structured, URL-free identifier.`);
  }
  return normalized;
}

function inviteReference(input) {
  requireObject(input, 'invite input');
  return Object.freeze({
    appFileId: inviteIdentifier(input.appFileId, 'appFileId'),
    fileCreator: inviteIdentifier(input.fileCreator ?? input.rootUsn, 'fileCreator'),
  });
}

function permissionValue(value, { provider = false } = {}) {
  const normalized = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  if (normalized === 1 || normalized === 2 || normalized === 3) return normalized;
  if (provider) return mapCollaborationPermission(value);
  throw fail(ERROR_CODES.INVALID_ARGUMENT, 'permission must be 1 (restricted), 2 (editable-link), or 3 (view-link).');
}

function expirationValue(input) {
  if (input.expiresAt !== undefined && input.expiredDate !== undefined) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, 'Use expiresAt or expiredDate, not both.');
  }
  const value = input.expiresAt !== undefined ? input.expiresAt : input.expiredDate;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} 23:59:59$/u.test(value)) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, 'expiresAt must be null or YYYY-MM-DD 23:59:59.');
  }
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1
    || calendar.getUTCDate() !== day) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, 'expiresAt must contain a valid calendar date.');
  }
  return value;
}

function recipientCount(value, field) {
  if (!Array.isArray(value) || value.length > MAX_RECIPIENTS) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, `${field} must be an array with at most ${MAX_RECIPIENTS} entries.`);
  }
  return value;
}

function inputRecipients(input, permission) {
  const enterpriseInput = input.enterpriseUsers === undefined || input.enterpriseUsers === null
    ? [] : recipientCount(input.enterpriseUsers, 'enterpriseUsers');
  const externalInput = input.externalChainUsers === undefined || input.externalChainUsers === null
    ? [] : recipientCount(input.externalChainUsers, 'externalChainUsers');
  if (enterpriseInput.length + externalInput.length > MAX_RECIPIENTS) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, `The combined recipient count must not exceed ${MAX_RECIPIENTS}.`);
  }
  const enterpriseUsers = enterpriseInput.map((entry) => {
    requireObject(entry, 'enterpriseUsers entry');
    if (Object.keys(entry).some((key) => !['usn', 'deptId'].includes(key))) {
      throw fail(ERROR_CODES.INVALID_ARGUMENT, 'enterpriseUsers entries must contain only usn and deptId.');
    }
    return Object.freeze({
      usn: inviteIdentifier(entry.usn, 'enterpriseUsers.usn'),
      deptId: inviteIdentifier(entry.deptId, 'enterpriseUsers.deptId'),
    });
  });
  const externalChainUsers = externalInput.map((entry) => {
    if (typeof entry !== 'string') {
      throw fail(ERROR_CODES.INVALID_ARGUMENT, 'externalChainUsers entries must be phone numbers or email addresses.');
    }
    const value = entry.trim();
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
    const phone = /^\+?\d{7,15}$/u.test(value);
    if (!value || value.length > 320 || (!email && !phone)) {
      throw fail(ERROR_CODES.INVALID_ARGUMENT, 'externalChainUsers entries must be valid phone numbers or email addresses.');
    }
    return value;
  });
  if (new Set(enterpriseUsers.map((entry) => `${entry.usn}:${entry.deptId}`)).size !== enterpriseUsers.length
    || new Set(externalChainUsers.map((entry) => entry.toLowerCase())).size !== externalChainUsers.length) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, 'Invite recipients must not contain duplicates.');
  }
  if (permission === 1 && enterpriseUsers.length + externalChainUsers.length === 0) {
    throw fail(ERROR_CODES.INVALID_ARGUMENT, 'permission=1 requires at least one enterprise or external recipient.');
  }
  return Object.freeze({
    enterpriseUsers: Object.freeze(enterpriseUsers),
    externalChainUsers: Object.freeze(externalChainUsers),
  });
}

function providerRecipients(content) {
  const enterprise = content.enterpriseUsers === undefined || content.enterpriseUsers === null
    ? [] : content.enterpriseUsers;
  const external = content.externalChainUsers === undefined || content.externalChainUsers === null
    ? [] : content.externalChainUsers;
  if (!Array.isArray(enterprise) || !Array.isArray(external)
    || enterprise.length + external.length > MAX_RECIPIENTS) {
    throw upstream('Collaboration returned invalid permission members.', 'INVALID_PERMISSION_MEMBERS');
  }
  const enterpriseUsers = enterprise.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw upstream('Collaboration returned an invalid enterprise member.', 'INVALID_PERMISSION_MEMBERS');
    }
    try {
      return {
        usn: inviteIdentifier(entry.usn, 'enterpriseUsers.usn'),
        deptId: entry.deptId === undefined || entry.deptId === null
          ? null : inviteIdentifier(entry.deptId ?? entry.id, 'enterpriseUsers.deptId'),
      };
    } catch {
      throw upstream('Collaboration returned an invalid enterprise member.', 'INVALID_PERMISSION_MEMBERS');
    }
  });
  const externalChainUsers = external.map((entry) => {
    if (typeof entry !== 'string' || !entry || entry.length > 320 || /[\u0000-\u001f\u007f]/u.test(entry)) {
      throw upstream('Collaboration returned an invalid external member.', 'INVALID_PERMISSION_MEMBERS');
    }
    return entry;
  });
  return { enterpriseUsers, externalChainUsers };
}

function sortedRecipients(recipients) {
  return {
    enterpriseUsers: [...recipients.enterpriseUsers].sort((left, right) => (
      `${left.usn}:${left.deptId}`.localeCompare(`${right.usn}:${right.deptId}`)
    )),
    externalChainUsers: [...recipients.externalChainUsers].sort((left, right) => left.localeCompare(right)),
  };
}

function sameRecipients(left, right) {
  return JSON.stringify(sortedRecipients(left)) === JSON.stringify(sortedRecipients(right));
}

function recipientSummary(recipients) {
  const enterprise = recipients.enterpriseUsers.length;
  const external = recipients.externalChainUsers.length;
  return Object.freeze({ enterprise, external, total: enterprise + external });
}

function safeProviderCode(value) {
  return (typeof value === 'string' || typeof value === 'number')
    && /^[A-Za-z0-9_.:-]+$/u.test(String(value)) ? value : 'UNKNOWN';
}

function requireInviteWriteSuccess(response, { link = false } = {}) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw upstream('Collaboration returned a non-object write response.', 'INVALID_RESPONSE');
  }
  if (!WRITE_SUCCESS_CODES.has(response.code)) {
    throw upstream('Collaboration rejected the invite write.', safeProviderCode(response.code));
  }
  if (!link) return;
  if (typeof response.content !== 'string' || !response.content.trim()
    || response.content.length > 16_384 || /[\u0000-\u001f\u007f]/u.test(response.content)) {
    throw upstream('Collaboration returned an invalid invite capability.', 'INVALID_INVITE_CAPABILITY');
  }
}

function outcomeUnknown(message, providerCode) {
  return fail(ERROR_CODES.OUTCOME_UNKNOWN, message, { providerCode });
}

export function normalizeCollaborationItem(raw, source) {
  const reference = collaborationReference(raw, { provider: true });
  if (typeof raw.fileName !== 'string' || !raw.fileName || raw.fileName.length > 4096) {
    throw upstream('Collaboration returned an invalid file name.', 'INVALID_FILE_NAME');
  }
  return deepFreeze({
    ...reference,
    resource: createResourceRef({
      kind: reference.fileType === 1 ? 'drive-folder' : 'drive-file',
      id: reference.appFileId,
      parentId: reference.parentId,
    }),
    inviteId: raw.id === undefined || raw.id === null ? null : requireId(raw.id, 'inviteId'),
    fileName: raw.fileName,
    source,
    permission: raw.permission === undefined || raw.permission === null
      ? null
      : mapCollaborationPermission(raw.permission),
    expiredDate: optionalExpiration(raw.expiredDate),
  });
}

export class CollaborationAdapter {
  #transport;
  #drive;
  #deliverText;
  #revisionSecret = randomBytes(32);
  #inviteVault = new Map();

  constructor({ transport, drive, deliverText } = {}) {
    if (!transport || !drive) throw new TypeError('transport and drive are required.');
    if (deliverText !== undefined && typeof deliverText !== 'function') {
      throw new TypeError('deliverText must be a function when supplied.');
    }
    this.#transport = transport;
    this.#drive = drive;
    this.#deliverText = deliverText;
  }

  async list({ source = 'own', page = 1, pageSize = 20 } = {}) {
    const path = LIST_PATHS[source];
    if (!path) throw fail(ERROR_CODES.INVALID_ARGUMENT, 'source must be own or invited.');
    const reqPage = requireInteger(page, 'page', { min: 1, max: 100_000 });
    const size = requireInteger(pageSize, 'pageSize', { min: 1, max: 50 });
    const response = await this.#transport.portalFetch(path, { body: { reqPage, pageSize: size } });
    const value = requireCollaborationListSuccess(response);
    if (value.resultList.length > size) throw upstream('Collaboration exceeded the requested page size.', 'PAGE_SIZE_EXCEEDED');
    const count = providerInteger(value.count, 'count', { required: true });
    const items = value.resultList.map((item) => normalizeCollaborationItem(item, source));
    const scannedCount = (reqPage - 1) * size + items.length;
    const complete = scannedCount >= count;
    return deepFreeze({
      items,
      source,
      page: reqPage,
      pageSize: size,
      count,
      complete,
      nextPage: complete ? null : reqPage + 1,
    });
  }

  #revisionFor(state) {
    const canonical = JSON.stringify({
      appFileId: state.appFileId,
      fileCreator: state.fileCreator,
      inviteId: state.inviteId,
      permission: state.permission,
      expiresAt: state.expiresAt,
      recipients: sortedRecipients(state.recipients),
    });
    return `v1.${createHmac('sha256', this.#revisionSecret).update(canonical).digest('base64url')}`;
  }

  #publicState(state, created) {
    const output = {
      inviteId: state.inviteId,
      permission: state.permission,
      expiresAt: state.expiresAt,
      recipients: recipientSummary(state.recipients),
      revision: this.#revisionFor(state),
    };
    if (created !== undefined) output.created = created;
    return deepFreeze(output);
  }

  async #readState(reference, { allowMissing = false } = {}) {
    let content;
    try {
      const response = await this.#transport.portalFetch(INVITE_INFO_PATH, {
        method: 'GET',
        query: { appFileId: reference.appFileId, fileCreator: reference.fileCreator },
      });
      content = requireInviteInfoSuccess(response);
    } catch (error) {
      if (allowMissing && error?.code === ERROR_CODES.RESOURCE_NOT_FOUND) return null;
      throw error;
    }
    if (content.appFileId === null && content.id === null && content.permission === null) {
      if (allowMissing) return null;
      throw fail(ERROR_CODES.RESOURCE_NOT_FOUND, 'The collaboration resource has no active invite.', {
        providerCode: 'INVITE_NOT_FOUND',
      });
    }
    assertMatchingAppFileId(reference.appFileId, content.appFileId);
    if (content.fileCreator !== undefined && content.fileCreator !== null
      && String(content.fileCreator) !== String(reference.fileCreator)) {
      throw fail(ERROR_CODES.STALE_RESOURCE, 'Permission metadata belongs to a different file creator.', {
        providerCode: 'CREATOR_MISMATCH',
      });
    }
    const permission = permissionValue(content.permission, { provider: true });
    const state = {
      appFileId: reference.appFileId,
      fileCreator: reference.fileCreator,
      inviteId: content.id === undefined || content.id === null ? null : requireId(content.id, 'inviteId'),
      permission,
      expiresAt: optionalExpiration(content.expiredDate),
      recipients: providerRecipients(content),
    };
    return state;
  }

  async getPermissions(reference) {
    const normalized = collaborationReference(reference);
    const fileCreator = reference.fileCreator ?? reference.rootUsn ?? normalized.rootUsn;
    const state = await this.#readState({ appFileId: normalized.appFileId, fileCreator: String(fileCreator) });
    return deepFreeze({
      appFileId: state.appFileId,
      fileCreator: String(fileCreator),
      inviteId: state.inviteId,
      permission: mapCollaborationPermission(state.permission),
      expiredDate: state.expiresAt,
      enterpriseUserCount: state.recipients.enterpriseUsers.length,
      externalChainUserCount: state.recipients.externalChainUsers.length,
      revision: this.#revisionFor(state),
    });
  }

  #vaultOwner(value) {
    return value === undefined ? 'adapter-local' : inviteIdentifier(value, 'ownerId');
  }

  #vaultKey(ownerId, appFileId, inviteId) {
    return `${ownerId}\u0000${appFileId}\u0000${inviteId}`;
  }

  #rememberLink(ownerId, state, link) {
    const key = this.#vaultKey(ownerId, state.appFileId, state.inviteId);
    // Bound process-local capability retention. Eviction only removes delivery
    // ability; it never changes provider-side permissions.
    if (this.#inviteVault.size >= 1_000 && !this.#inviteVault.has(key)) {
      this.#inviteVault.delete(this.#inviteVault.keys().next().value);
    }
    this.#inviteVault.set(key, { ownerId, state, link });
  }

  async createInvite(input) {
    const reference = inviteReference(input);
    const ownerId = this.#vaultOwner(input.ownerId);
    const permission = permissionValue(input.permission);
    const expiresAt = expirationValue(input);
    const recipients = inputRecipients(input, permission);
    const existingInviteId = input.existingInviteId === undefined || input.existingInviteId === null
      ? null : inviteIdentifier(input.existingInviteId, 'existingInviteId');
    const created = existingInviteId === null;
    if ((existingInviteId === null) !== (input.expectedRevision === undefined)) {
      throw fail(ERROR_CODES.INVALID_ARGUMENT, 'Updates require both existingInviteId and expectedRevision; creates require neither.');
    }
    if (existingInviteId !== null) {
      const current = await this.#readState(reference);
      if (current.inviteId !== existingInviteId) {
        throw fail(ERROR_CODES.STALE_RESOURCE, 'The active invite no longer matches existingInviteId.', {
          providerCode: 'INVITE_CHANGED',
        });
      }
      const expectedRevision = requireText(input.expectedRevision, 'expectedRevision', { maximum: 128 });
      if (this.#revisionFor(current) !== expectedRevision) {
        throw fail(ERROR_CODES.REVISION_CHANGED, 'The invite changed; read its complete current state before replacing it.', {
          providerCode: 'INVITE_REVISION_CHANGED',
        });
      }
    }
    const body = {
      appFileId: reference.appFileId,
      fileCreator: reference.fileCreator,
      ...(created ? {} : { id: existingInviteId }),
      permission,
      enterpriseUsers: recipients.enterpriseUsers.map((entry) => ({ ...entry })),
      externalChainUsers: [...recipients.externalChainUsers],
      expiredDate: expiresAt,
    };
    const response = await this.#transport.portalFetch(INVITE_LINK_PATH, { body });
    requireInviteWriteSuccess(response, { link: true });
    const link = response.content;
    let state;
    try {
      state = await this.#readState(reference);
      if (!state.inviteId || (!created && state.inviteId !== existingInviteId)
        || state.permission !== permission || state.expiresAt !== expiresAt
        || !sameRecipients(state.recipients, recipients)) {
        throw new Error('INVITE_READBACK_MISMATCH');
      }
    } catch {
      throw outcomeUnknown(
        'The invite write was acknowledged but its complete state could not be reconciled; do not retry blindly.',
        'INVITE_READBACK_UNCONFIRMED',
      );
    }
    this.#rememberLink(ownerId, state, link);
    return this.#publicState(state, created);
  }

  async revokeInvite(input) {
    const reference = inviteReference(input);
    const ownerId = this.#vaultOwner(input.ownerId);
    const inviteId = inviteIdentifier(input.inviteId ?? input.existingInviteId, 'inviteId');
    const current = await this.#readState(reference, { allowMissing: true });
    if (current === null) {
      this.#inviteVault.delete(this.#vaultKey(ownerId, reference.appFileId, inviteId));
      return deepFreeze({ inviteId, revoked: true, alreadyRevoked: true });
    }
    if (current.inviteId !== inviteId) {
      throw fail(ERROR_CODES.STALE_RESOURCE, 'The active invite no longer matches the revocation target.', {
        providerCode: 'INVITE_CHANGED',
      });
    }
    if (input.expectedRevision !== undefined
      && this.#revisionFor(current) !== requireText(input.expectedRevision, 'expectedRevision', { maximum: 128 })) {
      throw fail(ERROR_CODES.REVISION_CHANGED, 'The invite changed before revocation.', {
        providerCode: 'INVITE_REVISION_CHANGED',
      });
    }
    const response = await this.#transport.portalFetch(INVITE_DELETE_PATH, { body: { ids: [inviteId] } });
    requireInviteWriteSuccess(response);
    let remaining;
    try {
      remaining = await this.#readState(reference, { allowMissing: true });
    } catch {
      throw outcomeUnknown('The invite delete was acknowledged but revocation could not be read back.', 'INVITE_REVOKE_UNCONFIRMED');
    }
    if (remaining !== null) {
      throw outcomeUnknown('The invite delete was acknowledged but an invite remains active.', 'INVITE_REVOKE_UNCONFIRMED');
    }
    this.#inviteVault.delete(this.#vaultKey(ownerId, reference.appFileId, inviteId));
    return deepFreeze({
      ...this.#publicState(current),
      inviteId,
      revoked: true,
      alreadyRevoked: false,
    });
  }

  async deliverInvite(input) {
    const reference = inviteReference(input);
    const inviteId = inviteIdentifier(input.inviteId, 'inviteId');
    const chatId = inviteIdentifier(input.chatId ?? input.targetId, 'chatId');
    const ownerId = this.#vaultOwner(input.ownerId);
    const held = this.#inviteVault.get(this.#vaultKey(ownerId, reference.appFileId, inviteId));
    if (!held || held.state.fileCreator !== reference.fileCreator) {
      throw fail(ERROR_CODES.STALE_RESOURCE, 'No deliverable invite is held for this exact document and authorization owner.', {
        providerCode: 'INVITE_CAPABILITY_UNAVAILABLE',
      });
    }
    const deliverText = input.deliverText ?? this.#deliverText;
    if (typeof deliverText !== 'function') {
      throw fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'A verified host text-delivery capability is required.', {
        providerCode: 'DELIVERY_UNAVAILABLE',
      });
    }
    let result;
    try {
      result = await deliverText({ chatId, text: held.link, signal: input.signal });
    } catch (error) {
      if (error?.code === ERROR_CODES.OUTCOME_UNKNOWN || error?.uncertain === true
        || error?.code === 'ecpan-send-unconfirmed') {
        throw outcomeUnknown('The invite message outcome is unknown; automatic resend is forbidden.', 'DELIVERY_OUTCOME_UNKNOWN');
      }
      throw upstream('The host rejected invite delivery.', safeProviderCode(error?.code));
    }
    const messageId = result?.messageId ?? result?.providerMessageIds?.at(-1);
    if ((typeof messageId !== 'string' && typeof messageId !== 'number') || !String(messageId).trim()) {
      throw outcomeUnknown('The host delivered without a verifiable message id; automatic resend is forbidden.', 'DELIVERY_RECEIPT_INVALID');
    }
    return deepFreeze({ delivered: true, messageId: String(messageId) });
  }

  async getFileInfo(reference) {
    return this.#drive.getFileInfo(collaborationReference(reference));
  }

  async downloadFile(reference, options) {
    return this.#drive.downloadFile(collaborationReference(reference), options);
  }
}
