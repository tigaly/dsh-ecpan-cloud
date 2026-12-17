/** A tiny in-process sliding-window limiter, per caller. */
export class RateLimiter {
  constructor({ limit = 60, intervalMs = 60_000, now = Date.now } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new TypeError('intervalMs must be positive');
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.limit = limit;
    this.intervalMs = intervalMs;
    this.now = now;
    this.windows = new Map();
  }

  /** @returns {{allowed:boolean, retryAfterMs:number}} */
  check(callerId) {
    const key = String(callerId ?? '');
    const current = this.now();
    const window = this.windows.get(key) ?? [];
    const fresh = window.filter((at) => current - at < this.intervalMs);
    if (fresh.length >= this.limit) {
      const oldest = fresh[0] ?? current;
      const retryAfterMs = Math.max(0, this.intervalMs - (current - oldest));
      this.windows.set(key, fresh);
      return { allowed: false, retryAfterMs };
    }
    fresh.push(current);
    this.windows.set(key, fresh);
    return { allowed: true, retryAfterMs: 0 };
  }

  assertAllowed(callerId) {
    const verdict = this.check(callerId);
    if (verdict.allowed) return;
    const error = new Error('The cloud call rate limit was exceeded.');
    error.code = 'RATE_LIMITED';
    error.retryAfterMs = verdict.retryAfterMs;
    throw error;
  }
}
