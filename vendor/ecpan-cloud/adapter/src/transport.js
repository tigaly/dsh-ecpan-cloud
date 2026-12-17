import { ERROR_CODES } from '../../contract/src/index.js';
import { fail, providerCode, requireObject, upstream } from './utils.js';

export const PORTAL_READ_METHODS = Object.freeze({
  '/drive/service/disk/search.do?func=disk:search': 'POST',
  '/drive/service/disk/search.do?func=disk:userInfo': 'POST',
  '/drive/controller/file/getfileinfo.do': 'POST',
  '/drive/getAllParentPath.do': 'POST',
  '/api/v1/edit/invite/get/inviteList': 'POST',
  '/api/v1/edit/invite/get/invitedList': 'POST',
  '/api/v1/edit/invite/get/inviteInfo': 'GET',
});

/** Exact invite writes. No other upload/share/delete endpoint is enabled. */
export const PORTAL_WRITE_METHODS = Object.freeze({
  '/api/v1/edit/invite/create/inviteLink': 'POST',
  '/api/v1/edit/invite/delete/inviteLink': 'POST',
});

export const GROUP_READ_PATHS = Object.freeze([
  '/webaace/GroupSpace/getData',
  '/webaace/GroupSpace/getDirs',
  '/webaace/GroupSpace/getDirPath',
  '/webaace/GroupSpace/getDownUrl',
]);

function withQuery(path, query) {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const suffix = params.toString();
  if (!suffix) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${suffix}`;
}

export async function portalCookieAccountResolver(_target, evaluate) {
  return evaluate(`(() => {
    const fromCookies = window.Cookies?.get?.('userId');
    if (fromCookies !== undefined && fromCookies !== null && String(fromCookies).trim() !== '') {
      return { accountId: String(fromCookies) };
    }
    // The portal does not consistently load the Cookies helper. The native
    // document cookie is available on both portal and space-view pages.
    const entry = document.cookie.split('; ').find((part) => part.startsWith('userId='));
    const value = entry ? decodeURIComponent(entry.slice('userId='.length)) : '';
    return value ? { accountId: value } : null;
  })()`);
}

/** Page-bound request primitives. Only the verified read endpoints are allowed. */
export class EcpanTransport {
  #pool;
  #requestTimeoutMs;
  #targetOptions;

  constructor({ pool, requestTimeoutMs = 30_000, targetOptions = {} } = {}) {
    if (!pool) throw new TypeError('pool is required.');
    this.#pool = pool;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#targetOptions = targetOptions;
  }

  #targetOptionsFor(kind) {
    const options = this.#targetOptions[kind] ?? {};
    if (kind === 'portal' && !options.accountResolver) {
      return { ...options, accountResolver: portalCookieAccountResolver };
    }
    return options;
  }

  async portalFetch(path, { method = 'POST', query, body, timeoutMs = this.#requestTimeoutMs } = {}) {
    const write = Object.hasOwn(PORTAL_WRITE_METHODS, path);
    const expectedMethod = write ? PORTAL_WRITE_METHODS[path] : PORTAL_READ_METHODS[path];
    if (!expectedMethod || method !== expectedMethod) {
      throw fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'The requested portal endpoint is outside the adapter boundary.', {
        providerCode: 'ENDPOINT_FORBIDDEN',
      });
    }
    const requestPath = withQuery(path, query);
    const serializedBody = method === 'GET' ? null : JSON.stringify(body ?? {});
    if (serializedBody === null && method !== 'GET') throw new TypeError('Request body is not JSON serializable.');
    const expression = `(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ${JSON.stringify(timeoutMs)});
      try {
        const init = {
          method: ${JSON.stringify(method)},
          credentials: 'include',
          cache: 'no-store',
          redirect: 'error',
          headers: { 'Accept': 'application/json' },
          signal: controller.signal
        };
        const body = ${JSON.stringify(serializedBody)};
        if (body !== null) {
          init.headers['Content-Type'] = 'application/json;charset=UTF-8';
          init.body = body;
        }
        const response = await fetch(${JSON.stringify(requestPath)}, init);
        const text = await response.text();
        let json = null;
        let parseError = false;
        try { json = JSON.parse(text); } catch { parseError = true; }
        return {
          status: response.status,
          ok: response.ok,
          redirected: response.redirected,
          parseError,
          json
        };
      } catch {
        return { transportError: true };
      } finally {
        clearTimeout(timer);
      }
    })()`;
    let result;
    try {
      // A confirmed read may be retried by the pool. A write gets exactly one
      // evaluation: transport loss after dispatch is an unknown outcome, never
      // permission to create/update/delete the invite a second time.
      const evaluate = write ? this.#pool.evaluate : this.#pool.evaluateRead;
      if (typeof evaluate !== 'function') throw new TypeError('The target pool lacks the required evaluation method.');
      result = await evaluate.call(this.#pool, 'portal', expression, {
        timeoutMs: timeoutMs + 1_000,
        target: this.#targetOptionsFor('portal'),
      });
    } catch (error) {
      if (write && error?.code === ERROR_CODES.CAPABILITY_UNAVAILABLE) {
        throw fail(ERROR_CODES.OUTCOME_UNKNOWN, 'The invite write outcome is unknown; do not retry blindly.', {
          providerCode: 'PORTAL_WRITE_OUTCOME_UNKNOWN',
        });
      }
      throw error;
    }
    if (!result || result.transportError) {
      if (write) {
        throw fail(ERROR_CODES.OUTCOME_UNKNOWN, 'The invite write outcome is unknown; do not retry blindly.', {
          providerCode: 'PORTAL_WRITE_OUTCOME_UNKNOWN',
        });
      }
      throw fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'The portal request failed or timed out.', {
        providerCode: 'PORTAL_FETCH_FAILED',
      });
    }
    if (result.status !== 200 || result.ok !== true || result.redirected) {
      if (result.status === 401 || result.status === 403) {
        throw fail(ERROR_CODES.AUTH_REQUIRED, 'The portal session is not authenticated.', {
          providerCode: providerCode(result.status),
        });
      }
      if (write) {
        throw fail(ERROR_CODES.OUTCOME_UNKNOWN, 'The invite write received an unacceptable HTTP response; reconcile before any retry.', {
          providerCode: providerCode(`HTTP_${result.status}`),
        });
      }
      throw upstream('The portal returned an unacceptable HTTP response.', `HTTP_${result.status}`);
    }
    if (result.parseError) {
      if (write) {
        throw fail(ERROR_CODES.OUTCOME_UNKNOWN, 'The invite write response was not readable; reconcile before any retry.', {
          providerCode: 'INVALID_JSON',
        });
      }
      throw upstream('The portal returned non-JSON content.', 'INVALID_JSON');
    }
    return result.json;
  }

  async imCall(module, action, params = {}) {
    if (module !== 'chat' || action !== 'getGroupDetail') {
      throw fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'The requested JSSDK call is outside the read-only adapter boundary.', {
        providerCode: 'ENDPOINT_FORBIDDEN',
      });
    }
    requireObject(params, 'params');
    const expression = `(async () => {
      if (location.hash !== '#/im') return { unavailable: 'IM_TARGET_CHANGED' };
      const call = window.PCG?.common?.JSSDK?.call;
      if (typeof call !== 'function') return { unavailable: 'JSSDK_UNAVAILABLE' };
      try {
        const value = await call.call(window.PCG.common.JSSDK, 'chat', 'getGroupDetail', ${JSON.stringify(params)});
        return { value, rejected: false };
      } catch (error) {
        return { value: error && typeof error === 'object' ? error : null, rejected: true };
      }
    })()`;
    const result = await this.#pool.evaluateRead('im', expression, {
      target: this.#targetOptionsFor('im'),
    });
    return this.#unwrapImResult(result, 'Group detail');
  }

  async imPost(path, body = {}) {
    if (!GROUP_READ_PATHS.includes(path)) {
      throw fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'The requested IM endpoint is outside the read-only adapter boundary.', {
        providerCode: 'ENDPOINT_FORBIDDEN',
      });
    }
    requireObject(body, 'body');
    const expression = `(async () => {
      if (location.hash !== '#/im') return { unavailable: 'IM_TARGET_CHANGED' };
      const post = window.PCG?.common?.request?.post;
      if (typeof post !== 'function') return { unavailable: 'IM_REQUEST_UNAVAILABLE' };
      try {
        const value = await post.call(window.PCG.common.request, ${JSON.stringify(path)}, ${JSON.stringify(body)});
        return { value, rejected: false };
      } catch (error) {
        return { value: error && typeof error === 'object' ? error : null, rejected: true };
      }
    })()`;
    const result = await this.#pool.evaluateRead('im', expression, {
      target: this.#targetOptionsFor('im'),
    });
    return this.#unwrapImResult(result, 'Group space');
  }

  #unwrapImResult(result, label) {
    if (result?.unavailable) {
      throw fail(ERROR_CODES.CAPABILITY_UNAVAILABLE, `${label} bridge is unavailable.`, {
        providerCode: providerCode(result.unavailable),
      });
    }
    if (!result || !Object.hasOwn(result, 'value')) {
      throw upstream(`${label} returned no readable response.`, 'INVALID_RESPONSE');
    }
    // request.post may reject with the same retcode-bearing object that a raw
    // fetch resolves with. Domain validators, not the rejection itself, decide
    // whether this is STALE_RESOURCE or another provider failure.
    return result.value;
  }
}
