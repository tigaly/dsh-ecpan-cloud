import { CORE_ERROR_CODES, CoreError } from './errors.js';
import { requireInteger, requireObject, requireString } from './_utils.js';

export const SCAN_PARAMETER_BOUNDS = Object.freeze({
  maxDepth: Object.freeze({ default: 8, min: 0, max: 32 }),
  maxItems: Object.freeze({ default: 1_000, min: 1, max: 100_000 }),
  maxRoots: Object.freeze({ default: 8, min: 1, max: 64 }),
  maxDurationMs: Object.freeze({ default: 30_000, min: 1, max: 300_000 }),
  maxConcurrency: Object.freeze({ default: 4, min: 1, max: 32 }),
});

/** Validate and fill bounded scan parameters; unknown options are rejected. */
export function normalizeScanParams(params = {}) {
  requireObject(params, 'scan params');
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(SCAN_PARAMETER_BOUNDS, key)) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `unknown scan parameter: ${key}`);
    }
  }
  const normalized = {};
  for (const [key, bounds] of Object.entries(SCAN_PARAMETER_BOUNDS)) {
    normalized[key] = requireInteger(params[key] ?? bounds.default, key, bounds);
  }
  return Object.freeze(normalized);
}

/** Mutable, clock-injectable budget for a single bounded scan. */
export class ScanBudget {
  #params;
  #now;
  #startedAt;
  #items = 0;
  #roots = 0;

  constructor(params = {}, { now = Date.now } = {}) {
    this.#params = normalizeScanParams(params);
    if (typeof now !== 'function') throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'now must be a function');
    this.#now = now;
    this.#startedAt = now();
  }

  get params() {
    return this.#params;
  }

  get items() {
    return this.#items;
  }

  get roots() {
    return this.#roots;
  }

  get remainingItems() {
    return this.#params.maxItems - this.#items;
  }

  assertActive() {
    if (this.#now() - this.#startedAt >= this.#params.maxDurationMs) {
      throw new CoreError(CORE_ERROR_CODES.SCAN_TIMEOUT, 'scan time budget exhausted', { retryable: true });
    }
  }

  enterRoot() {
    this.assertActive();
    if (this.#roots + 1 > this.#params.maxRoots) {
      throw new CoreError(CORE_ERROR_CODES.QUOTA_EXCEEDED, 'scan root budget exhausted');
    }
    this.#roots += 1;
    return this.#roots;
  }

  consume(items = 1) {
    this.assertActive();
    requireInteger(items, 'items', { min: 1, max: this.#params.maxItems });
    if (items > this.remainingItems) {
      throw new CoreError(CORE_ERROR_CODES.QUOTA_EXCEEDED, 'scan item budget exhausted', {
        details: { remainingItems: this.remainingItems },
      });
    }
    this.#items += items;
    return this.remainingItems;
  }
}

/** A bounded-memory fixed-window rate limiter with per-key counters. */
export class RateLimiter {
  #limit;
  #intervalMs;
  #maxKeys;
  #now;
  #windows = new Map();

  constructor({ limit = 60, intervalMs = 60_000, maxKeys = 10_000, now = Date.now } = {}) {
    this.#limit = requireInteger(limit, 'limit', { min: 1, max: 1_000_000 });
    this.#intervalMs = requireInteger(intervalMs, 'intervalMs', { min: 1, max: 86_400_000 });
    this.#maxKeys = requireInteger(maxKeys, 'maxKeys', { min: 1, max: 1_000_000 });
    if (typeof now !== 'function') throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'now must be a function');
    this.#now = now;
  }

  #prune(now) {
    for (const [key, window] of this.#windows) {
      if (now >= window.resetAt) this.#windows.delete(key);
    }
  }

  consume(key = 'global', cost = 1) {
    requireString(key, 'rate-limit key', { maxLength: 256 });
    requireInteger(cost, 'cost', { min: 1, max: this.#limit });
    const now = this.#now();
    if (!Number.isFinite(now)) throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'clock returned a non-finite value');
    this.#prune(now);
    let window = this.#windows.get(key);
    if (!window) {
      if (this.#windows.size >= this.#maxKeys) {
        throw new CoreError(CORE_ERROR_CODES.QUOTA_EXCEEDED, 'rate-limiter key capacity exhausted');
      }
      window = { used: 0, resetAt: now + this.#intervalMs };
      this.#windows.set(key, window);
    }
    if (window.used + cost > this.#limit) {
      return Object.freeze({
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(0, window.resetAt - now),
        resetAt: new Date(window.resetAt).toISOString(),
      });
    }
    window.used += cost;
    return Object.freeze({
      allowed: true,
      remaining: this.#limit - window.used,
      retryAfterMs: 0,
      resetAt: new Date(window.resetAt).toISOString(),
    });
  }

  assertAllowed(key = 'global', cost = 1) {
    const result = this.consume(key, cost);
    if (!result.allowed) {
      throw new CoreError(CORE_ERROR_CODES.RATE_LIMITED, 'rate limit exceeded', {
        details: { retryAfterMs: result.retryAfterMs, resetAt: result.resetAt },
        retryable: true,
      });
    }
    return result;
  }
}
