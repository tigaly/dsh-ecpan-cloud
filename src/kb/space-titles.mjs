/**
 * Human names for the cloud group spaces the knowledge picker offers.
 *
 * ## Why this exists at all
 * A Grant stores a `groupId`; a person recognises a space by its **name**. The picker's
 * contract (`kbStatus.authorizedRoots[].title`) therefore needs the name, and the name
 * only exists in the account's space list — one provider call away, on another plane.
 *
 * ## Why it is a cache and never a hard dependency
 * `kbStatus` is on the pill's render path: it is read on mount, on every command
 * settle and whenever the popover opens. Making each read wait for a paginated 108-row
 * space list would put a network round trip in front of a local fold, and a failing
 * list would turn "your knowledge base" into an error banner. So the rule here is:
 *
 * - a **warm** cache answers instantly and is used for every read;
 * - a **cold** cache triggers one bounded refresh (single-flight) and the caller waits
 *   at most `waitMs`; whatever arrives in that budget is used;
 * - a **failed** refresh keeps the previous names, records the stable code, and never
 *   throws. The caller falls back to a title it can derive locally
 *   (`云盘群组空间 <id>`), which is still truthful — it just is not the pretty name.
 *
 * The cache is keyed by `spaceId` only. Space ids are account-scoped numbers and the
 * list is re-read under the *current* account, so a cache filled under account A and
 * then read under account B must not happen: the caller passes a fresh cache owner per
 * provider/epoch context, and {@link createSpaceTitleCache} exposes `clear()` for a
 * connection swap.
 */

/** How long a name list may be reused before it is considered stale. */
export const SPACE_TITLE_TTL_MS = 10 * 60_000;

/** The longest one `kbStatus` read waits for a cold refresh. */
export const SPACE_TITLE_WAIT_MS = 500;

/** The upper bound on one refresh, so a hung provider cannot pin a read forever. */
export const SPACE_TITLE_TIMEOUT_MS = 2_000;

/**
 * How long a failed refresh is trusted to stay failed.
 *
 * Without this, a provider that is down (or an account that is not ready) would be
 * retried by *every* `kbStatus` read, and each read would pay the wait budget: the
 * pill would stall for half a second per render against a broken backend, which is a
 * worse experience than a slightly stale fallback title.
 */
export const SPACE_TITLE_RETRY_MS = 30_000;

function idOf(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
}

function codeOf(error) {
  return typeof error?.code === 'string' && /^[A-Za-z][A-Za-z0-9_-]{1,63}$/u.test(error.code)
    ? error.code
    : 'UPSTREAM_REJECTED';
}

/**
 * Build one space-name cache.
 *
 * @param {object} options
 * @param {() => Promise<readonly {spaceId: string, name: string}[]>} options.listSpaces
 *   reads the spaces this account can see (the Host resolves provider/identity). A
 *   rejection is a *failed refresh*, not a failed read.
 * @param {() => number} [options.now] injected clock
 * @param {number} [options.ttlMs]
 * @param {number} [options.waitMs] the per-call wait for a cold cache
 * @param {number} [options.refreshTimeoutMs]
 * @returns {Readonly<{
 *   titleOf: (spaceId: unknown) => string | undefined,
 *   ensure: () => Promise<void>,
 *   clear: () => void,
 *   snapshot: () => Readonly<{size: number, fetchedAt: number|null, lastError: string|null}>,
 * }>}
 */
export function createSpaceTitleCache({
  listSpaces,
  now = Date.now,
  ttlMs = SPACE_TITLE_TTL_MS,
  waitMs = SPACE_TITLE_WAIT_MS,
  refreshTimeoutMs = SPACE_TITLE_TIMEOUT_MS,
  retryMs = SPACE_TITLE_RETRY_MS,
} = {}) {
  if (typeof listSpaces !== 'function') {
    throw new TypeError('createSpaceTitleCache requires listSpaces()');
  }
  if (typeof now !== 'function') throw new TypeError('createSpaceTitleCache now must be a function');
  for (const [field, value] of [['ttlMs', ttlMs], ['waitMs', waitMs], ['refreshTimeoutMs', refreshTimeoutMs], ['retryMs', retryMs]]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`createSpaceTitleCache ${field} must be a non-negative integer`);
    }
  }

  /** @type {Map<string, string>} */
  let names = new Map();
  /** @type {number|null} */
  let fetchedAt = null;
  /** @type {string|null} */
  let lastError = null;
  /** @type {number|null} the earliest time a failed refresh may be retried */
  let retryAt = null;
  /** @type {Promise<void>|null} */
  let inflight = null;

  function titleOf(value) {
    const id = idOf(value);
    if (id === undefined) return undefined;
    const name = names.get(id);
    return typeof name === 'string' && name !== '' ? name : undefined;
  }

  function isStale() {
    if (retryAt !== null && now() < retryAt) return false;
    return fetchedAt === null || now() - fetchedAt >= ttlMs;
  }

  /**
   * Take one listing as the current names. Used by both the fast path and the
   * late-arriving one, so the de-duplication rule cannot drift between them.
   */
  function adopt(listed) {
    if (!Array.isArray(listed)) return;
    const next = new Map();
    for (const entry of listed) {
      const id = idOf(entry?.spaceId);
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      if (id === undefined || name === '' || next.has(id)) continue;
      next.set(id, name);
    }
    if (next.size === 0) return;
    names = next;
    fetchedAt = now();
    lastError = null;
    retryAt = null;
  }

  /**
   * Start (or join) one refresh and resolve when it settles.
   *
   * The provider promise is raced against `refreshTimeoutMs`; the loser keeps running
   * but its result is dropped, and its rejection is consumed here — an unhandled
   * rejection from a timed-out call would crash the Host that merely stopped waiting.
   */
  function refresh() {
    if (inflight !== null) return inflight;
    const started = (async () => {
      let timer;
      try {
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve(undefined), refreshTimeoutMs);
          // A Host that is shutting down must not be kept alive by a name lookup.
          if (typeof timer?.unref === 'function') timer.unref();
        });
        const listing = Promise.resolve()
          .then(() => listSpaces())
          .catch((error) => {
            lastError = codeOf(error);
            return undefined;
          });
        const listed = await Promise.race([listing, timeout]);
        if (listed === undefined) {
          // The wait is over but the request is not cancelled: adopt its result when it
          // lands, so a slow (but working) list still names the spaces instead of being
          // discarded and then blocked behind the retry backoff.
          listing.then((late) => {
            if (late === undefined) return;
            adopt(late);
          }).catch(() => {});
          if (lastError === null) lastError = 'SPACE_LIST_TIMEOUT';
          retryAt = now() + retryMs;
          return;
        }
        adopt(listed);
      } catch (error) {
        // Only a bug in this function reaches here; a provider failure was already
        // folded into `lastError` above. Either way a read must not fail because of it.
        lastError = codeOf(error);
        retryAt = now() + retryMs;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        inflight = null;
      }
    })();
    inflight = started;
    return started;
  }

  /**
   * Make the cache usable for the next read, waiting at most `waitMs`.
   *
   * Never rejects: the whole point is that a name lookup cannot fail a status read.
   */
  async function ensure() {
    if (!isStale()) return;
    const started = refresh();
    if (waitMs === 0) return;
    let timer;
    try {
      await Promise.race([
        started,
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
          if (typeof timer?.unref === 'function') timer.unref();
        }),
      ]);
    } catch {
      // `refresh()` already swallows; this is belt and braces for a rejected race.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return Object.freeze({
    titleOf,
    ensure,
    clear() {
      names = new Map();
      fetchedAt = null;
      lastError = null;
      retryAt = null;
    },
    snapshot() {
      return Object.freeze({ size: names.size, fetchedAt, lastError });
    },
  });
}
