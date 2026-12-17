import { CloudError, ERROR_CODES } from '../../contract/src/index.js';

const MAX_ID_LENGTH = 512;

export function fail(code, message, options = {}) {
  return new CloudError(code, message, options);
}

export function invalid(message) {
  return fail(ERROR_CODES.INVALID_ARGUMENT, message);
}

export function requireObject(value, name = 'value') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`${name} must be an object.`);
  }
  return value;
}

export function requireId(value, name = 'id', { allowNegative = false } = {}) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw invalid(`${name} must be a string or number.`);
  }
  const normalized = String(value).trim();
  if (!normalized || normalized.length > MAX_ID_LENGTH || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw invalid(`${name} must be a non-empty single-line identifier of at most ${MAX_ID_LENGTH} characters.`);
  }
  if (!allowNegative && normalized.startsWith('-')) throw invalid(`${name} must not be negative.`);
  return normalized;
}

export function requireText(value, name, { allowEmpty = false, maximum = 1024 } = {}) {
  if (typeof value !== 'string') throw invalid(`${name} must be a string.`);
  if ((!allowEmpty && value.length === 0) || value.length > maximum || /[\x00]/.test(value)) {
    throw invalid(`${name} has an invalid length or contains a NUL character.`);
  }
  return value;
}

export function requireInteger(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw invalid(`${name} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

export function optionalInteger(value, name, options) {
  if (value === undefined || value === null || value === '') return null;
  return requireInteger(value, name, options);
}

export function providerInteger(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER, required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw upstream(`The provider omitted ${name}.`, `MISSING_${name.toUpperCase()}`);
    return null;
  }
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw upstream(`The provider returned an invalid ${name}.`, `INVALID_${name.toUpperCase()}`);
  }
  return number;
}

export function optionalId(value, name, options) {
  return value === undefined || value === null || value === '' ? null : requireId(value, name, options);
}

export function providerCode(value, fallback = 'UNKNOWN') {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value)) {
    return value.trim();
  }
  return fallback;
}

export function upstream(message, code, options = {}) {
  return fail(ERROR_CODES.UPSTREAM_REJECTED, message, {
    ...options,
    providerCode: providerCode(code),
  });
}

export function requireDriveSuccess(response, { allowNullVar = false } = {}) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw upstream('Drive returned a non-object response.', 'INVALID_RESPONSE');
  }
  if (response.code !== 'S_OK') throw upstream('Drive rejected the read operation.', response.code);
  if (!Object.hasOwn(response, 'var') || (!allowNullVar && (response.var === null || response.var === undefined))) {
    throw upstream('Drive returned an empty success payload.', 'EMPTY_RESULT');
  }
  return response.var;
}

export function requireGroupSuccess(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw upstream('Group space returned a non-object response.', 'INVALID_RESPONSE');
  }
  if (response.retcode !== 0) {
    if (response.retcode === 1001 || response.retcode === '1001') {
      throw fail(ERROR_CODES.STALE_RESOURCE, 'The listed group file is no longer available.', {
        providerCode: providerCode(response.retcode),
      });
    }
    throw upstream('Group space rejected the read operation.', response.retcode);
  }
  return response.data;
}

export function requireCollaborationListSuccess(response) {
  const value = requireDriveSuccess(response);
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.resultList)) {
    throw upstream('Collaboration returned an invalid list payload.', 'INVALID_RESULT_LIST');
  }
  return value;
}

export function requireInviteInfoSuccess(response) {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) {
    throw upstream('Collaboration returned a non-object permission response.', 'INVALID_RESPONSE');
  }
  if (response.code !== '0010200001') {
    throw upstream('Collaboration rejected the permission read.', response.code);
  }
  if (response.content === null || response.content === undefined) {
    throw fail(ERROR_CODES.RESOURCE_NOT_FOUND, 'The collaboration resource no longer exists.', {
      providerCode: providerCode(response.code),
    });
  }
  if (typeof response.content !== 'object' || Array.isArray(response.content)) {
    throw upstream('Collaboration returned an invalid permission payload.', 'INVALID_CONTENT');
  }
  return response.content;
}

export function assertMatchingAppFileId(expected, actual) {
  const expectedId = requireId(expected, 'appFileId');
  if (actual === undefined || actual === null || String(actual) !== expectedId) {
    throw fail(ERROR_CODES.STALE_RESOURCE, 'The provider returned metadata for a different appFileId.', {
      providerCode: 'APP_FILE_ID_MISMATCH',
    });
  }
}

export function normalizeMd5(value, name = 'fileMd5', { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw upstream('The provider omitted the file MD5.', 'MISSING_MD5');
    return null;
  }
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{32}$/.test(value)) {
    throw upstream(`The provider returned an invalid ${name}.`, 'INVALID_MD5');
  }
  return value.toLowerCase();
}

export function normalizeGroupId(value) {
  const id = requireId(value, 'groupId');
  const match = /^g?(\d+)$/i.exec(id);
  if (!match) throw invalid('groupId must contain digits with at most one leading g prefix.');
  const numeric = match[1];
  return Object.freeze({ groupId: numeric, chatId: `g${numeric}` });
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function sameJsonValue(left, right) {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

export function isCloudError(value) {
  return value instanceof CloudError;
}

export function abortError() {
  return fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'The operation was aborted.', {
    providerCode: 'ABORTED',
  });
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

export function sleepWithAbort(milliseconds, signal) {
  throwIfAborted(signal);
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
