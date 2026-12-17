import { createResourceRef, ERROR_CODES } from '../../contract/src/index.js';
import { consumeSignedDownload } from './download.js';
import {
  deepFreeze,
  fail,
  normalizeGroupId,
  normalizeMd5,
  optionalId,
  providerInteger,
  requireGroupSuccess,
  requireId,
  requireObject,
  requireText,
  upstream,
} from './utils.js';

const GET_DATA = '/webaace/GroupSpace/getData';
const GET_DIRS = '/webaace/GroupSpace/getDirs';
const GET_DIR_PATH = '/webaace/GroupSpace/getDirPath';
const GET_DOWN_URL = '/webaace/GroupSpace/getDownUrl';

function groupItemName(raw) {
  const value = raw.name ?? raw.fileName ?? raw.dirName;
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00]/.test(value)) {
    throw upstream('Group space returned an invalid item name.', 'INVALID_FILE_NAME');
  }
  return value;
}

function groupItemId(raw, directory = false) {
  const value = directory
    ? raw.dirId ?? raw.id ?? raw.fileId
    : raw.id ?? raw.fileId;
  if (value === undefined || value === null || String(value) === '') {
    throw upstream('Group space omitted a stable item id.', 'MISSING_FILE_ID');
  }
  return requireId(value, directory ? 'dirId' : 'fileId');
}

function compareItems(left, right) {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function normalizeGroupDirectory(raw, groupId, parentDirId = null) {
  requireObject(raw, 'group directory');
  const id = groupItemId(raw, true);
  const name = groupItemName(raw);
  const dirId = optionalId(raw.parentId ?? raw.parentDirId ?? parentDirId, 'dirId');
  return deepFreeze({
    resource: createResourceRef({ kind: 'group-directory', id, groupId, ...(dirId ? { dirId } : {}) }),
    id,
    dirId,
    groupId,
    name,
    type: 'directory',
  });
}

export function normalizeGroupFile(raw, groupId) {
  requireObject(raw, 'group file');
  const id = groupItemId(raw);
  const dirId = optionalId(raw.dirId, 'dirId');
  const name = groupItemName(raw);
  const fileMd5 = normalizeMd5(raw.hashval ?? raw.fileMd5 ?? raw.hash);
  return deepFreeze({
    resource: createResourceRef({ kind: 'group-file', id, groupId, ...(dirId ? { dirId } : {}) }),
    id,
    fileId: id,
    dirId,
    groupId,
    name,
    fileName: name,
    type: 'file',
    fileSize: providerInteger(raw.fileSize, 'fileSize'),
    fileMd5,
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType.slice(0, 256) : null,
  });
}

export function resolveNamedGroupFile(files, name) {
  if (!Array.isArray(files)) throw new TypeError('files must be an array.');
  requireText(name, 'name', { maximum: 4096 });
  const unique = new Map();
  for (const file of files) {
    if (file.name !== name) continue;
    const previous = unique.get(file.id);
    if (previous && previous.name !== file.name) throw upstream('A stable group file id changed names.', 'CONFLICTING_FILE_ID');
    unique.set(file.id, file);
  }
  const matches = [...unique.values()];
  if (matches.length === 0) {
    throw fail(ERROR_CODES.RESOURCE_NOT_FOUND, 'No group file has the requested exact name.', {
      providerCode: 'NAME_NOT_FOUND',
    });
  }
  if (matches.length > 1) {
    const candidates = matches.map((file) => ({
      id: file.id,
      name: file.name,
      fileSize: file.fileSize,
      fileMd5: file.fileMd5,
    })).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    throw fail(ERROR_CODES.AMBIGUOUS_NAME, 'More than one group file has the requested exact name.', {
      candidates,
    });
  }
  return matches[0];
}

export class GroupSpaceAdapter {
  #transport;
  #downloader;

  constructor({ transport, downloader } = {}) {
    if (!transport) throw new TypeError('transport is required.');
    this.#transport = transport;
    this.#downloader = downloader;
  }

  #ids(groupId) {
    return normalizeGroupId(groupId);
  }

  #dir(dirId) {
    return requireId(dirId ?? 0, 'dirId');
  }

  async #token(groupId) {
    const detail = await this.#transport.imCall('chat', 'getGroupDetail', { groupId });
    const candidates = [detail, detail?.data, detail?.result, detail?.data?.data];
    const owner = candidates.find((candidate) => candidate && typeof candidate === 'object'
      && typeof candidate.groupToken === 'string' && candidate.groupToken);
    if (!owner) throw upstream('Group detail returned no groupToken.', 'GROUP_TOKEN_MISSING');
    for (const candidate of candidates) {
      const returnedId = candidate?.groupId ?? candidate?.group_id;
      if (returnedId !== undefined && returnedId !== null && String(returnedId) !== groupId) {
        throw fail(ERROR_CODES.STALE_RESOURCE, 'Group detail belongs to a different group.', {
          providerCode: 'GROUP_ID_MISMATCH',
        });
      }
    }
    return owner.groupToken;
  }

  async #post(path, ids, body) {
    const groupToken = await this.#token(ids.groupId);
    // groupToken exists only in this local request scope and is never returned.
    return this.#transport.imPost(path, { groupId: ids.groupId, groupToken, ...body });
  }

  async list({ groupId: inputGroupId, dirId = 0 } = {}) {
    const ids = this.#ids(inputGroupId);
    const normalizedDir = this.#dir(dirId);
    const response = await this.#post(GET_DATA, ids, { dirId: normalizedDir === '0' ? 0 : normalizedDir });
    const data = requireGroupSuccess(response);
    if (!data || typeof data !== 'object' || !Array.isArray(data.dirs) || !Array.isArray(data.files)) {
      throw upstream('Group space returned an invalid directory payload.', 'INVALID_GROUP_DIRECTORY');
    }
    const directories = data.dirs.map((item) => normalizeGroupDirectory(item, ids.groupId, normalizedDir)).sort(compareItems);
    const files = data.files.map((item) => normalizeGroupFile(item, ids.groupId)).sort(compareItems);
    return deepFreeze({
      groupId: ids.groupId,
      chatId: ids.chatId,
      dirId: normalizedDir,
      directories,
      files,
      items: [...directories, ...files],
      recursive: false,
      coverage: { complete: 'unknown', scannedCount: directories.length + files.length },
    });
  }

  async listDirectories({ groupId: inputGroupId, dirId = 0 } = {}) {
    const ids = this.#ids(inputGroupId);
    const normalizedDir = this.#dir(dirId);
    const response = await this.#post(GET_DIRS, ids, { dirId: normalizedDir === '0' ? 0 : normalizedDir });
    const data = requireGroupSuccess(response);
    const values = Array.isArray(data) ? data : data?.dirs ?? data?.list;
    if (!Array.isArray(values)) throw upstream('Group space returned an invalid directory list.', 'INVALID_GROUP_DIRS');
    const items = values.map((item) => normalizeGroupDirectory(item, ids.groupId, normalizedDir)).sort(compareItems);
    return deepFreeze({ groupId: ids.groupId, dirId: normalizedDir, items, coverage: { complete: 'unknown', scannedCount: items.length } });
  }

  async getPath({ groupId: inputGroupId, dirId = 0 } = {}) {
    const ids = this.#ids(inputGroupId);
    const normalizedDir = this.#dir(dirId);
    const response = await this.#transport.imPost(GET_DIR_PATH, { groupId: ids.groupId, dirId: normalizedDir === '0' ? 0 : normalizedDir });
    const data = requireGroupSuccess(response);
    const values = Array.isArray(data) ? data : data?.path ?? data?.dirs ?? data?.list;
    if (!Array.isArray(values)) throw upstream('Group space returned an invalid breadcrumb path.', 'INVALID_GROUP_PATH');
    return deepFreeze(values.map((entry) => {
      if (typeof entry === 'string') return { id: null, name: requireText(entry, 'path entry', { maximum: 4096 }) };
      requireObject(entry, 'path entry');
      return {
        id: groupItemId(entry, true),
        name: groupItemName(entry),
      };
    }));
  }

  async getFile({ groupId: inputGroupId, dirId = 0, fileId, name } = {}) {
    if ((fileId === undefined || fileId === null) === (name === undefined || name === null)) {
      throw fail(ERROR_CODES.INVALID_ARGUMENT, 'Provide exactly one of fileId or name.');
    }
    const listing = await this.list({ groupId: inputGroupId, dirId });
    if (name !== undefined && name !== null) return resolveNamedGroupFile(listing.files, name);
    const id = requireId(fileId, 'fileId');
    const file = listing.files.find((item) => item.id === id);
    if (!file) {
      throw fail(ERROR_CODES.RESOURCE_NOT_FOUND, 'The group file is not present in the requested directory.', {
        providerCode: 'FILE_NOT_LISTED',
      });
    }
    return file;
  }

  async #readDownloadUrl(ids, fileId) {
    const response = await this.#post(GET_DOWN_URL, ids, { fileId });
    const data = requireGroupSuccess(response);
    if (!data || typeof data !== 'object' || typeof data.url !== 'string' || !data.url) {
      throw upstream('Group space returned an empty download URL.', 'DOWNLOAD_URL_MISSING');
    }
    return data.url;
  }

  async downloadFile(reference, options) {
    requireObject(reference, 'group file reference');
    const ids = this.#ids(reference.groupId ?? reference.resource?.groupId);
    const fileId = reference.fileId ?? reference.id ?? reference.resource?.id;
    const dirId = reference.dirId ?? reference.resource?.dirId ?? 0;
    let metadata;
    try {
      metadata = reference.name && fileId === undefined
        ? await this.getFile({ groupId: ids.groupId, dirId, name: reference.name })
        : await this.getFile({ groupId: ids.groupId, dirId, fileId });
    } catch (error) {
      if (error?.code === ERROR_CODES.RESOURCE_NOT_FOUND) {
        throw fail(ERROR_CODES.STALE_RESOURCE, 'The group file disappeared before download.', {
          providerCode: 'FILE_NOT_LISTED',
        });
      }
      throw error;
    }
    const url = await this.#readDownloadUrl(ids, metadata.id);
    const result = await consumeSignedDownload({
      url,
      metadata,
      options,
      downloader: this.#downloader,
    });
    return deepFreeze({ metadata, artifact: result });
  }
}
