import { ERROR_CODES } from '../../contract/src/index.js';
import { secureDownload } from '../../core/src/download.js';
import { fail, invalid, normalizeMd5, requireObject } from './utils.js';

const DOWNLOAD_OPTION_KEYS = [
  'destination', 'allowedHosts', 'signal', 'timeoutMs', 'maxBytes',
  'expectedHashes', 'allowedContentTypes', 'ca',
];

function validateSignedUrl(value) {
  if (typeof value !== 'string' || !value) {
    throw fail(ERROR_CODES.UNSAFE_URL, 'The provider returned an empty download URL.', {
      providerCode: 'DOWNLOAD_URL_MISSING',
    });
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fail(ERROR_CODES.UNSAFE_URL, 'The provider returned an invalid download URL.', {
      providerCode: 'DOWNLOAD_URL_INVALID',
    });
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw fail(ERROR_CODES.UNSAFE_URL, 'Download URLs must be HTTPS and contain no userinfo.', {
      providerCode: 'DOWNLOAD_URL_UNSAFE',
    });
  }
  return value;
}

/** Keep a signed URL inside this call and pass it directly to core's downloader. */
export async function consumeSignedDownload({ url, metadata = {}, options, downloader = secureDownload }) {
  const signedUrl = validateSignedUrl(url);
  requireObject(options, 'download options');
  if (typeof downloader !== 'function') throw invalid('downloader must be a function.');
  const forwarded = {};
  for (const key of DOWNLOAD_OPTION_KEYS) {
    if (options[key] !== undefined) forwarded[key] = options[key];
  }
  const maximum = options.maxBytes ?? 64 * 1024 * 1024;
  if (Number.isSafeInteger(metadata.fileSize) && metadata.fileSize > maximum) {
    throw fail(ERROR_CODES.TOO_LARGE, 'The file exceeds the configured download limit.', {
      providerCode: 'DOWNLOAD_TOO_LARGE',
    });
  }
  if (options.expectedHashes !== undefined) requireObject(options.expectedHashes, 'expectedHashes');
  const expectedHashes = { ...(options.expectedHashes ?? {}) };
  if (expectedHashes.md5 !== undefined && typeof expectedHashes.md5 !== 'string') {
    throw invalid('expectedHashes.md5 must be a hexadecimal string.');
  }
  const providerMd5 = normalizeMd5(metadata.fileMd5 ?? metadata.hash);
  if (providerMd5) {
    if (expectedHashes.md5 && expectedHashes.md5.toLowerCase() !== providerMd5) {
      throw invalid('expectedHashes.md5 conflicts with provider metadata.');
    }
    expectedHashes.md5 = providerMd5;
  }
  if (Object.keys(expectedHashes).length > 0) forwarded.expectedHashes = expectedHashes;
  // Do not spread arbitrary options: in particular, callers cannot replace the
  // URL or accidentally introduce it into a returned/logged options object.
  return downloader({ ...forwarded, url: signedUrl });
}
