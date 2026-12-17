import { createHash } from 'node:crypto';
import { CORE_ERROR_CODES, CoreError } from './errors.js';
import { isPlainObject, requireInteger, requireString } from './_utils.js';

function canonicalize(value, path = '$', seen = new Set()) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `${path} contains a non-finite number`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `${path} contains a cycle`);
    seen.add(value);
    const entries = value.map((entry, index) => canonicalize(entry, `${path}[${index}]`, seen));
    seen.delete(value);
    return `[${entries.join(',')}]`;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `${path} contains a cycle`);
    seen.add(value);
    const entries = Object.keys(value)
      .sort()
      .map((key) => {
        if (value[key] === undefined) {
          throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `${path}.${key} is undefined`);
        }
        return `${JSON.stringify(key)}:${canonicalize(value[key], `${path}.${key}`, seen)}`;
      });
    seen.delete(value);
    return `{${entries.join(',')}}`;
  }
  throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, `${path} is not canonical JSON data`);
}

/** Deterministic JSON representation with sorted object keys. */
export function canonicalizePayload(payload) {
  return canonicalize(payload);
}

function normalizeFailure(error) {
  const unknown = error?.outcomeUnknown === true || error?.code === CORE_ERROR_CODES.OUTCOME_UNKNOWN;
  if (unknown) {
    return {
      status: 'outcome-unknown',
      error: new CoreError(
        CORE_ERROR_CODES.OUTCOME_UNKNOWN,
        'operation outcome is unknown; automatic retry is forbidden',
        { cause: error },
      ),
    };
  }
  return { status: 'failed', error: error instanceof Error ? error : new Error(String(error)) };
}

/**
 * Process-local idempotency ledger. The first execution owns a key. Identical
 * canonical payloads share its result or failure; different payloads conflict.
 * An OUTCOME_UNKNOWN error is terminal and never triggers an automatic retry.
 *
 * For cross-process guarantees, implement the same semantics in a durable store.
 */
export class IdempotencyLedger {
  #entries = new Map();
  #maxEntries;
  #now;

  constructor({ maxEntries = 10_000, now = Date.now } = {}) {
    this.#maxEntries = requireInteger(maxEntries, 'maxEntries', { min: 1, max: 1_000_000 });
    if (typeof now !== 'function') throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'now must be a function');
    this.#now = now;
  }

  get size() {
    return this.#entries.size;
  }

  /** Return safe ledger metadata, never the payload or operation result. */
  inspect(key) {
    requireString(key, 'idempotency key', { maxLength: 256 });
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    return Object.freeze({
      key,
      status: entry.status,
      payloadHash: entry.payloadHash,
      createdAt: new Date(entry.createdAt).toISOString(),
      ...(entry.completedAt === undefined
        ? {}
        : { completedAt: new Date(entry.completedAt).toISOString() }),
    });
  }

  execute(key, payload, operation) {
    requireString(key, 'idempotency key', { maxLength: 256 });
    if (typeof operation !== 'function') {
      throw new CoreError(CORE_ERROR_CODES.INVALID_ARGUMENT, 'operation must be a function');
    }
    const canonical = canonicalizePayload(payload);
    const payloadHash = createHash('sha256').update(canonical).digest('hex');
    const existing = this.#entries.get(key);
    if (existing) {
      if (existing.canonical !== canonical) {
        throw new CoreError(
          CORE_ERROR_CODES.IDEMPOTENCY_CONFLICT,
          'idempotency key was already used with a different payload',
        );
      }
      if (existing.status === 'in-flight') return existing.promise;
      if (existing.status === 'succeeded') return Promise.resolve(existing.result);
      throw existing.error;
    }
    if (this.#entries.size >= this.#maxEntries) {
      throw new CoreError(CORE_ERROR_CODES.QUOTA_EXCEEDED, 'idempotency ledger capacity exhausted');
    }
    const entry = {
      canonical,
      payloadHash,
      status: 'in-flight',
      createdAt: this.#now(),
      promise: undefined,
      result: undefined,
      error: undefined,
      completedAt: undefined,
    };
    // Defer invocation by one microtask and publish the entry first so even a
    // re-entrant operation cannot execute the same key twice.
    entry.promise = Promise.resolve().then(operation).then(
      (result) => {
        entry.status = 'succeeded';
        entry.result = result;
        entry.completedAt = this.#now();
        return result;
      },
      (error) => {
        const failure = normalizeFailure(error);
        entry.status = failure.status;
        entry.error = failure.error;
        entry.completedAt = this.#now();
        throw failure.error;
      },
    );
    this.#entries.set(key, entry);
    return entry.promise;
  }
}
