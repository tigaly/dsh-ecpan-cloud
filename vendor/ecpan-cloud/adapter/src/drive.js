import { createResourceRef } from '../../contract/src/index.js';
import { consumeSignedDownload } from './download.js';
import {
  assertMatchingAppFileId,
  deepFreeze,
  invalid,
  normalizeMd5,
  optionalId,
  providerInteger,
  requireDriveSuccess,
  requireId,
  requireInteger,
  requireObject,
  upstream,
} from './utils.js';

const SEARCH_PATH = '/drive/service/disk/search.do?func=disk:search';
const USER_INFO_PATH = '/drive/service/disk/search.do?func=disk:userInfo';
const FILE_INFO_PATH = '/drive/controller/file/getfileinfo.do';
const PARENTS_PATH = '/drive/getAllParentPath.do';

function providerName(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00]/.test(value)) {
    throw upstream('The provider returned an invalid file name.', 'INVALID_FILE_NAME');
  }
  return value;
}

function providerVersion(value) {
  if (value === undefined || value === null || value === '') return null;
  if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length > 128) {
    throw upstream('The provider returned an invalid version field.', 'INVALID_VERSION');
  }
  return String(value);
}

/** Convert a list item or an explicit caller reference to getfileinfo fields. */
export function toDriveFileReference(input) {
  requireObject(input, 'file reference');
  const nested = input.resource && typeof input.resource === 'object' ? input.resource : {};
  const appFileId = requireId(input.appFileId ?? input.fileId ?? input.id ?? nested.id, 'appFileId');
  const rootValue = input.rootUsn ?? input.fileCreator;
  const rootUsn = rootValue === undefined || rootValue === null || rootValue === ''
    ? null
    : requireId(rootValue, 'rootUsn');
  const parentValue = input.parentId ?? nested.parentId;
  const parentId = parentValue === undefined || parentValue === null || parentValue === ''
    ? null
    : requireId(parentValue, 'parentId', { allowNegative: true });
  const fileType = requireInteger(input.fileType ?? 2, 'fileType', { min: 1, max: 2 });
  const diskType = requireInteger(input.diskType ?? 1, 'diskType', { min: 0, max: 100 });
  const version = input.version === undefined || input.version === null || input.version === ''
    ? null
    : requireId(input.version, 'version', { allowNegative: true });
  if (!rootUsn || !parentId) throw invalid('rootUsn/fileCreator and parentId are required for getfileinfo.');
  return Object.freeze({ appFileId, rootUsn, parentId, fileType, diskType, ...(version === null ? {} : { version }) });
}

export function normalizeDriveItem(raw, { expectedAppFileId } = {}) {
  requireObject(raw, 'drive item');
  const appFileId = raw.appFileId ?? raw.fileId;
  if (appFileId === undefined || appFileId === null || String(appFileId).length === 0) {
    throw upstream('Drive omitted appFileId.', 'MISSING_APP_FILE_ID');
  }
  const id = requireId(appFileId, 'appFileId');
  if (expectedAppFileId !== undefined) assertMatchingAppFileId(expectedAppFileId, raw.appFileId);
  // disk:search uses 2 for files, while getfileinfo returns 0 for the same
  // file. Normalize both provider representations to our 1=folder, 2=file model.
  const rawFileType = providerInteger(raw.fileType ?? 2, 'fileType', { min: 0, max: 2, required: true });
  const fileType = rawFileType === 0 ? 2 : rawFileType;
  const parentId = optionalId(raw.parentId, 'parentId', { allowNegative: true });
  const rootValue = raw.rootUsn ?? raw.fileCreator ?? raw.creater;
  const rootUsn = rootValue === undefined || rootValue === null || rootValue === ''
    ? null
    : requireId(rootValue, 'rootUsn');
  const item = {
    resource: createResourceRef({
      kind: fileType === 1 ? 'drive-folder' : 'drive-file',
      id,
      ...(parentId === null ? {} : { parentId }),
    }),
    appFileId: id,
    fileName: providerName(raw.fileName ?? raw.name),
    fileSize: providerInteger(raw.fileSize, 'fileSize'),
    fileMd5: normalizeMd5(raw.fileMd5),
    rootUsn,
    parentId,
    fileType,
    diskType: raw.diskType === undefined || raw.diskType === null
      ? null
      : providerInteger(raw.diskType, 'diskType', { min: 0, max: 100 }),
    version: providerVersion(raw.version),
    dfsFileId: optionalId(raw.dfsFileId, 'dfsFileId'),
  };
  return deepFreeze(item);
}

export class PersonalDriveAdapter {
  #transport;
  #downloader;

  constructor({ transport, downloader } = {}) {
    if (!transport) throw new TypeError('transport is required.');
    this.#transport = transport;
    this.#downloader = downloader;
  }

  async list({ parentId = -2, diskType = 1, page = 1, pageSize = 50, includeSubdirectories = false } = {}) {
    const normalizedParent = requireId(parentId, 'parentId', { allowNegative: true });
    const normalizedDisk = requireInteger(diskType, 'diskType', { min: 0, max: 100 });
    const reqPage = requireInteger(page, 'page', { min: 1, max: 100_000 });
    const size = requireInteger(pageSize, 'pageSize', { min: 1, max: 50 });
    const response = await this.#transport.portalFetch(SEARCH_PATH, {
      body: {
        diskType: normalizedDisk,
        parentId: normalizedParent === '-2' ? -2 : normalizedParent,
        reqPage,
        pageSize: size,
        status: 1,
        orderField: 'modify_date',
        orderBy: 'desc',
        IsNotCheckSub: includeSubdirectories ? 1 : 0,
        picThumbnail: 1,
        picWidth: 72,
        picHeight: 72,
        fileSort: null,
      },
    });
    const value = requireDriveSuccess(response);
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.resultList)) {
      throw upstream('Drive returned an invalid search payload.', 'INVALID_RESULT_LIST');
    }
    if (value.resultList.length > size) throw upstream('Drive exceeded the requested page size.', 'PAGE_SIZE_EXCEEDED');
    const recordCount = providerInteger(value.recordCount ?? value.count, 'recordCount', { required: true });
    const pageCount = providerInteger(value.pageCount, 'pageCount', { required: true });
    const complete = reqPage >= pageCount;
    return deepFreeze({
      items: value.resultList.map((item) => normalizeDriveItem(item)),
      page: reqPage,
      pageSize: size,
      recordCount,
      pageCount,
      complete,
      nextPage: complete ? null : reqPage + 1,
    });
  }

  async #readFileInfo(reference) {
    const normalized = toDriveFileReference(reference);
    const response = await this.#transport.portalFetch(FILE_INFO_PATH, { body: normalized });
    const value = requireDriveSuccess(response);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw upstream('Drive returned invalid file metadata.', 'INVALID_FILE_INFO');
    }
    const metadata = normalizeDriveItem(value, { expectedAppFileId: normalized.appFileId });
    // This value remains a local binding. It is never part of metadata, errors,
    // logs, a return envelope, or a cached adapter property.
    const downloadUrl = value.downloadUrl;
    return { metadata, downloadUrl };
  }

  async getFileInfo(reference) {
    return (await this.#readFileInfo(reference)).metadata;
  }

  async getParents({ parentId, creatorUsn, rootUsn, diskType = 1 } = {}) {
    const normalizedParent = requireId(parentId, 'parentId', { allowNegative: true });
    const creator = requireId(creatorUsn ?? rootUsn, 'creatorUsn');
    const normalizedDisk = requireInteger(diskType, 'diskType', { min: 0, max: 100 });
    const response = await this.#transport.portalFetch(PARENTS_PATH, {
      body: { parentId: normalizedParent, creatorUsn: creator, diskType: normalizedDisk },
    });
    const value = requireDriveSuccess(response);
    if (!Array.isArray(value)) throw upstream('Drive returned an invalid parent path.', 'INVALID_PARENT_PATH');
    return deepFreeze(value.map((entry) => {
      requireObject(entry, 'parent path entry');
      return {
        appFileId: optionalId(entry.appFileId ?? entry.fileId, 'parent.appFileId'),
        parentId: optionalId(entry.parentId, 'parent.parentId', { allowNegative: true }),
        fileName: providerName(entry.fileName ?? entry.name),
      };
    }));
  }

  async capacity() {
    const response = await this.#transport.portalFetch(USER_INFO_PATH, { body: {} });
    const value = requireDriveSuccess(response);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw upstream('Drive returned invalid capacity metadata.', 'INVALID_USER_INFO');
    }
    const quotaBytes = providerInteger(value.privateStorageQuota, 'privateStorageQuota', { required: true });
    const usedBytes = providerInteger(value.usedPrivateStorage, 'usedPrivateStorage', { required: true });
    return deepFreeze({
      unit: 'bytes',
      quotaBytes,
      usedBytes,
      remainingBytes: Math.max(0, quotaBytes - usedBytes),
    });
  }

  /** Materialize through core without exposing the signed URL to the caller. */
  async downloadFile(reference, options) {
    const { metadata, downloadUrl } = await this.#readFileInfo(reference);
    const result = await consumeSignedDownload({
      url: downloadUrl,
      metadata,
      options,
      downloader: this.#downloader,
    });
    return deepFreeze({ metadata, artifact: result });
  }
}
