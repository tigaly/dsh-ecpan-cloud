import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CORE_ERROR_CODES, CoreError } from './errors.js';
import { requireInteger, requireObject, requireString } from './_utils.js';

function resolveAbsoluteRoot(value, name) {
  requireString(value, name, { maxLength: 4096 });
  if (!path.isAbsolute(value)) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `${name} must be an absolute path`);
  }
  return path.resolve(value);
}

/** Resolve the download root for each caller without relying on a workspace path. */
export function resolveDownloadTempRoot(env = process.env) {
  const configured = env.ECPAN_DOWNLOAD_TEMP_DIR;
  if (configured === undefined || configured === '') {
    return path.join(os.tmpdir(), 'ecpan-cloud-downloads');
  }
  return resolveAbsoluteRoot(configured, 'ECPAN_DOWNLOAD_TEMP_DIR');
}

/** @deprecated Import-time compatibility snapshot; prefer resolveDownloadTempRoot(). */
export const DOWNLOAD_TEMP_ROOT = resolveDownloadTempRoot();
export const MAX_REDIRECTS = 3;
export const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

function isDescendant(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function validateDestination(destination, tempRoot) {
  requireString(destination, 'destination', { maxLength: 4096 });
  const resolved = path.resolve(destination);
  const partial = path.resolve(`${resolved}.partial`);
  if (!isDescendant(tempRoot, resolved) || !isDescendant(tempRoot, partial)) {
    throw new CoreError(
      CORE_ERROR_CODES.DOWNLOAD_DESTINATION_FORBIDDEN,
      'destination and its .partial file must be strictly inside the selected download temp root',
    );
  }
  return resolved;
}

function normalizeHosts(allowedHosts) {
  if (allowedHosts === undefined || allowedHosts === null || typeof allowedHosts === 'string') {
    throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'allowedHosts must be a non-empty iterable');
  }
  const hosts = new Set();
  for (const input of allowedHosts) {
    requireString(input, 'allowed host', { maxLength: 256, wildcard: false });
    let parsed;
    try {
      parsed = new URL(`https://${input}`);
    } catch (error) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'invalid allowed host', { cause: error });
    }
    if (parsed.username || parsed.password || parsed.port || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'allowedHosts entries must be host names only');
    }
    hosts.add(parsed.hostname.toLowerCase());
  }
  if (hosts.size === 0) throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'allowedHosts must not be empty');
  return hosts;
}

function validateHop(value, allowedHosts) {
  let url;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch (error) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'download URL is invalid', { cause: error });
  }
  if (url.protocol !== 'https:') {
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_HTTPS_REQUIRED, 'only HTTPS downloads are allowed');
  }
  if (url.username || url.password) {
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_USERINFO_FORBIDDEN, 'URL userinfo is forbidden');
  }
  if (!allowedHosts.has(url.hostname.toLowerCase())) {
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_HOST_FORBIDDEN, 'download host is not whitelisted');
  }
  return url;
}

function normalizeContentTypes(allowedContentTypes) {
  if (allowedContentTypes === undefined) return undefined;
  if (!Array.isArray(allowedContentTypes) || allowedContentTypes.length === 0) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'allowedContentTypes must be a non-empty array');
  }
  return new Set(allowedContentTypes.map((value) => {
    requireString(value, 'allowed content type', { maxLength: 256, wildcard: false });
    if (value.includes(';')) throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'content types must be media types only');
    return value.toLowerCase();
  }));
}

function normalizeExpectedHashes(expectedHashes = {}) {
  requireObject(expectedHashes, 'expectedHashes');
  for (const key of Object.keys(expectedHashes)) {
    if (key !== 'md5' && key !== 'sha256') {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `unknown expected hash: ${key}`);
    }
  }
  const result = {};
  for (const algorithm of ['md5', 'sha256']) {
    const value = expectedHashes[algorithm];
    if (value === undefined) continue;
    requireString(value, `expectedHashes.${algorithm}`, { maxLength: 64 });
    const length = algorithm === 'md5' ? 32 : 64;
    if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(value)) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `invalid expected ${algorithm} digest`);
    }
    result[algorithm] = value.toLowerCase();
  }
  return result;
}

async function pathExists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function requestOnce(url, { signal, ca }) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        method: 'GET',
        headers: {
          accept: '*/*',
          'accept-encoding': 'identity',
          'user-agent': '@ecpan/cloud-core 0.1.0',
        },
        signal,
        ca,
        rejectUnauthorized: true,
      },
      resolve,
    );
    request.once('error', reject);
    request.end();
  });
}

// Draining a rejected/redirect response must not leave an unhandled stream
// error after the next hop has already started.
function discardResponse(response) {
  response.on('error', () => {});
  response.resume();
}

function parseContentLength(response) {
  const header = response.headers['content-length'];
  if (header === undefined) return undefined;
  if (typeof header !== 'string' || !/^\d+$/.test(header)) {
    discardResponse(response);
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_SIZE_MISMATCH, 'invalid Content-Length header');
  }
  const length = Number(header);
  if (!Number.isSafeInteger(length)) {
    discardResponse(response);
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_SIZE_MISMATCH, 'Content-Length is too large');
  }
  return length;
}

function validateResponse(response, allowedContentTypes, maxBytes) {
  if (response.statusCode !== 200) {
    discardResponse(response);
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_HTTP_STATUS, 'download must return HTTP 200', {
      details: { statusCode: response.statusCode },
    });
  }
  if (allowedContentTypes) {
    const header = response.headers['content-type'];
    const actual = typeof header === 'string' ? header.split(';', 1)[0].trim().toLowerCase() : '';
    if (!allowedContentTypes.has(actual)) {
      discardResponse(response);
      throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_CONTENT_TYPE, 'download Content-Type is not allowed', {
        details: { contentType: actual || 'missing' },
      });
    }
  }
  const contentLength = parseContentLength(response);
  if (contentLength !== undefined && contentLength > maxBytes) {
    discardResponse(response);
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_TOO_LARGE, 'declared download size exceeds maxBytes');
  }
  return contentLength;
}

async function writeResponse({
  response,
  destination,
  contentLength,
  maxBytes,
  expectedHashes,
}) {
  const partial = `${destination}.partial`;
  await mkdir(path.dirname(destination), { recursive: true });
  if (await pathExists(destination)) {
    discardResponse(response);
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_DESTINATION_EXISTS, 'download destination already exists');
  }
  if (await pathExists(partial)) {
    discardResponse(response);
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_DESTINATION_EXISTS, 'stale or active .partial file already exists');
  }

  const output = createWriteStream(partial, { flags: 'wx', mode: 0o600 });
  let created = false;
  const hashers = { md5: createHash('md5'), sha256: createHash('sha256') };
  let sizeBytes = 0;
  const counter = new Transform({
    transform(chunk, encoding, callback) {
      sizeBytes += chunk.length;
      if (sizeBytes > maxBytes) {
        callback(new CoreError(CORE_ERROR_CODES.DOWNLOAD_TOO_LARGE, 'streaming download exceeded maxBytes'));
        return;
      }
      hashers.md5.update(chunk);
      hashers.sha256.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await new Promise((resolve, reject) => {
      output.once('open', () => {
        created = true;
        resolve();
      });
      output.once('error', reject);
    });
    await pipeline(response, counter, output);
    if (contentLength !== undefined && contentLength !== sizeBytes) {
      throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_SIZE_MISMATCH, 'received bytes do not match Content-Length', {
        details: { expectedBytes: contentLength, actualBytes: sizeBytes },
      });
    }
    const digest = {
      md5: hashers.md5.digest('hex'),
      sha256: hashers.sha256.digest('hex'),
    };
    for (const algorithm of ['md5', 'sha256']) {
      if (expectedHashes[algorithm] !== undefined && digest[algorithm] !== expectedHashes[algorithm]) {
        throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_HASH_MISMATCH, `${algorithm} digest does not match`, {
          details: { algorithm },
        });
      }
    }
    // Rename within the same directory/volume; readers see either no final file
    // or the complete, verified file, never a partially downloaded artifact.
    await rename(partial, destination);
    created = false;
    return Object.freeze({
      path: destination,
      sizeBytes,
      hash: Object.freeze(digest),
      contentType: response.headers['content-type']?.split(';', 1)[0] ?? null,
    });
  } catch (error) {
    output.destroy();
    const failure = !(error instanceof CoreError) && contentLength !== undefined && contentLength !== sizeBytes
      ? new CoreError(CORE_ERROR_CODES.DOWNLOAD_SIZE_MISMATCH, 'response ended before Content-Length was satisfied', {
        cause: error,
        details: { expectedBytes: contentLength, actualBytes: sizeBytes },
      })
      : error;
    if (created) {
      try {
        await rm(partial, { force: true });
      } catch (cleanupError) {
        if (failure && typeof failure === 'object') failure.cleanupError = cleanupError;
      }
    }
    throw failure;
  }
}

/**
 * Securely stream an HTTPS resource into the selected download temp root.
 *
 * Every redirect is revalidated (HTTPS, no userinfo, exact host whitelist), at
 * most three redirects are followed, and only HTTP 200 is accepted. The overall
 * AbortSignal/timeout covers connection, redirects, and streaming. Bytes are
 * counted while writing; Content-Length and optional MD5/SHA-256 are verified
 * before an atomic `.partial` rename. Failures remove only the partial file
 * created by this call. Existing destination/partial files are never removed.
 *
 * @param {object} options
 * @param {string|URL} options.url Initial HTTPS URL (may contain a signature).
 * @param {string} options.destination Final path inside the selected temp root.
 * @param {Iterable<string>} options.allowedHosts Exact host names, no ports or wildcards.
 * @param {string} [options.tempRoot] Absolute override; defaults to resolveDownloadTempRoot().
 * @param {AbortSignal} [options.signal] Caller cancellation signal.
 * @param {number} [options.timeoutMs=30000] Overall timeout, maximum 300000.
 * @param {number} [options.maxBytes=67108864] Streaming limit, maximum 1 GiB.
 * @param {{md5?: string, sha256?: string}} [options.expectedHashes] Required digests when supplied.
 * @param {string[]} [options.allowedContentTypes] Exact media types; rejects HTTP-200 login/error pages when set.
 * @param {string|Buffer|Array<string|Buffer>} [options.ca] Optional trust roots, useful for private CAs and tests.
 * @returns {Promise<{path: string, sizeBytes: number, hash: object, contentType: string|null}>}
 */
export async function secureDownload(options) {
  requireObject(options, 'download options');
  const allowedHosts = normalizeHosts(options.allowedHosts);
  let currentUrl = validateHop(options.url, allowedHosts);
  const tempRoot = options.tempRoot === undefined
    ? resolveDownloadTempRoot()
    : resolveAbsoluteRoot(options.tempRoot, 'tempRoot');
  const destination = validateDestination(options.destination, tempRoot);
  const timeoutMs = requireInteger(options.timeoutMs ?? 30_000, 'timeoutMs', { min: 1, max: 300_000 });
  const maxBytes = requireInteger(options.maxBytes ?? 64 * 1024 * 1024, 'maxBytes', {
    min: 0,
    max: MAX_DOWNLOAD_BYTES,
  });
  const expectedHashes = normalizeExpectedHashes(options.expectedHashes);
  const allowedContentTypes = normalizeContentTypes(options.allowedContentTypes);
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'signal must be an AbortSignal');
  }
  if (await pathExists(destination) || await pathExists(`${destination}.partial`)) {
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_DESTINATION_EXISTS, 'destination or .partial file already exists');
  }

  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  const externalSignal = options.signal;
  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort(new CoreError(CORE_ERROR_CODES.DOWNLOAD_ABORTED, 'download was aborted'));
  };
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new CoreError(CORE_ERROR_CODES.DOWNLOAD_TIMEOUT, 'download timed out'));
  }, timeoutMs);

  let redirects = 0;
  let activeResponse;
  try {
    while (true) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const response = await requestOnce(currentUrl, { signal: controller.signal, ca: options.ca });
      activeResponse = response;
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        if (redirects >= MAX_REDIRECTS) {
          discardResponse(response);
          throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_REDIRECT_LIMIT, 'more than three redirects');
        }
        const location = response.headers.location;
        if (typeof location !== 'string' || location.length === 0) {
          discardResponse(response);
          throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_HTTP_STATUS, 'redirect has no Location header');
        }
        let next;
        try {
          next = new URL(location, currentUrl);
        } catch (error) {
          discardResponse(response);
          throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'redirect Location is invalid', { cause: error });
        }
        // Do not rely on a fetch implementation's automatic redirect policy.
        const validatedNext = validateHop(next, allowedHosts);
        redirects += 1;
        discardResponse(response);
        activeResponse = undefined;
        currentUrl = validatedNext;
        continue;
      }
      const contentLength = validateResponse(response, allowedContentTypes, maxBytes);
      const result = await writeResponse({
        response,
        destination,
        contentLength,
        maxBytes,
        expectedHashes,
      });
      activeResponse = undefined;
      return Object.freeze({ ...result, redirects });
    }
  } catch (error) {
    activeResponse?.destroy();
    if (timedOut) {
      throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_TIMEOUT, 'download timed out', { cause: error, retryable: true });
    }
    if (externallyAborted) {
      throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_ABORTED, 'download was aborted', { cause: error });
    }
    if (error instanceof CoreError) throw error;
    throw new CoreError(CORE_ERROR_CODES.DOWNLOAD_FAILED, 'secure download request failed', { cause: error });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
