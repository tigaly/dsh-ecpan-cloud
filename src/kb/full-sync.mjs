/**
 * The **full** knowledge-base crawl, and the weekly schedule that repeats it.
 *
 * ## Why this module exists
 * `mode:'full'` already worked inside `kb_index` — and it means **backfill**: re-read
 * only the documents whose readable body is still missing, counting the ones that
 * already have one as `unchanged` (it is *not* `force`, which re-reads everything
 * unconditionally). That distinction is what makes the button and the weekly pass
 * able to finish a corpus larger than one run's budget: every call spends its budget
 * on documents that still need a body, so repeated calls walk forward. This module is
 * nonetheless the only caller that spells `mode:'full'` without `force`, and it hands
 * the crawl to `ingestGrantedRoots` like every other surface does. Two surfaces were
 * missing and both live here instead of inside the tool body:
 *
 * 1. a **host method** a cloud panel can call ("full sync" button), which must not be
 *    able to start a second crawl while one is already running — two crawls in one
 *    process spend the same account, the same file handles and the same SQLite index,
 *    and a user who double-clicks a button must not pay for it twice;
 * 2. a **weekly** pass, so an index that only ever grows on demand does not silently
 *    rot behind the documents that changed while nobody asked.
 *
 * ## What this module deliberately does not decide
 * It does not read Grants, does not open the index and does not know about Sessions:
 * `index` is the one crawl entry point the Host already has
 * (`ingestGrantedRoots`, via `createKbRootIndexer` in `../index.mjs`), handed in by the
 * caller. That keeps two properties the rest of the package relies on —
 * authorization is the Grant's (`ingestGrantedRoots` refuses an ungranted root), and
 * there is exactly one crawl implementation rather than a second one written for the
 * button.
 *
 * ## Timer semantics (the load-bearing part)
 * Registering the schedule must not *do* anything at install: no crawl, no provider
 * request, no file write. The first run happens only when the first period elapses
 * ({@link KB_WEEKLY_SYNC_MS}), which is why the callback is registered with the full
 * interval and never invoked once at registration — `apply` in `../index.mjs` stays a
 * "install subscribes nothing, fetches nothing" path, and `test/plugin.test.mjs`
 * asserts it.
 */

/** One week, in milliseconds: the automatic full-sync period. */
export const KB_WEEKLY_SYNC_MS = 7 * 24 * 3600 * 1000;

/** The stable log code every weekly trigger is recorded under. */
export const KB_WEEKLY_SYNC_CODE = 'kb-weekly-sync';

/**
 * A code shape the crawl layers already use (`KB_INGEST_*`, `KB_INDEX_*`,
 * `KbIndexServiceError#code`). Only these are forwarded by name: anything else is
 * reported as {@link KB_FULL_SYNC_UNAVAILABLE}, because a provider's own error code is
 * not a contract this package can promise to keep stable.
 */
const STABLE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/u;

/** A `reason` enum written by this package (`missing-fetch-group-list`, …). */
const STABLE_REASON = /^[a-z][a-z0-9-]{1,63}$/u;

/** The code a full sync reports when the failure has no stable name of its own. */
export const KB_FULL_SYNC_UNAVAILABLE = 'KB_INDEX_UNAVAILABLE';

/**
 * A full sync that failed **by name**.
 *
 * The message is generated here and never taken from the underlying error: a provider
 * message can carry a file name, a folder id or a signed download address, and this
 * error is the one thing that crosses to the browser (`src/remote.mjs`
 * `translateError`). The original error is kept as `cause`, which stays in-process.
 */
export class KbFullSyncError extends Error {
  /**
   * @param {string} code a stable upper-snake code (`KB_INDEX_UNAVAILABLE`, …)
   * @param {string} [reason] a stable lower-kebab reason enum from this package
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, reason, options = {}) {
    const safeCode = typeof code === 'string' && STABLE_CODE.test(code) ? code : KB_FULL_SYNC_UNAVAILABLE;
    super(`knowledge base full sync failed: ${safeCode}`, options);
    this.name = 'KbFullSyncError';
    this.code = safeCode;
    if (typeof reason === 'string' && STABLE_REASON.test(reason)) this.reason = reason;
  }
}

/**
 * Fold one crawl envelope into the three numbers the panel shows.
 *
 * `documents` and `failures` are exact sums over the roots this run touched;
 * `continues` is decided by the pipeline's own `truncated` flag and nothing else — an
 * optimistic "probably finished" would leave a caller with a half-built index and no
 * way to know (the same rule `createKbIndex` follows).
 *
 * @param {{results?: readonly {rootId?: string, result?: object}[]}} envelope the
 *   `ingestGrantedRoots` result
 * @returns {Readonly<{documents: number, failures: number, continues: boolean}>}
 */
export function summarizeFullRun(envelope) {
  const results = Array.isArray(envelope?.results) ? envelope.results : null;
  if (results === null || results.length === 0) {
    throw new KbFullSyncError(KB_FULL_SYNC_UNAVAILABLE, 'index-run-envelope');
  }
  let documents = 0;
  let failures = 0;
  let continues = false;
  for (const entry of results) {
    const result = entry?.result;
    if (result === null || typeof result !== 'object') {
      throw new KbFullSyncError(KB_FULL_SYNC_UNAVAILABLE, 'index-run-result');
    }
    if (Number.isSafeInteger(result.documents) && result.documents > 0) documents += result.documents;
    if (Array.isArray(result.failures)) failures += result.failures.length;
    if (result.truncated === true) continues = true;
  }
  return Object.freeze({ documents, failures, continues });
}

/**
 * One root-id list, normalized for the crawl: strings only, trimmed, de-duplicated.
 *
 * A malformed entry is refused rather than dropped: silently crawling "everything the
 * Grants allow" because the caller sent `[42, null]` would index far more than the
 * caller asked for.
 *
 * @param {unknown} rootIds
 * @returns {string[]|undefined} `undefined` when the caller named none (all roots)
 */
export function fullSyncRootIds(rootIds) {
  if (rootIds === undefined || rootIds === null) return undefined;
  if (!Array.isArray(rootIds)) throw new KbFullSyncError(KB_FULL_SYNC_UNAVAILABLE, 'root-ids-not-a-list');
  const seen = new Set();
  for (const entry of rootIds) {
    if (typeof entry !== 'string') throw new KbFullSyncError(KB_FULL_SYNC_UNAVAILABLE, 'root-id-not-a-string');
    const id = entry.trim();
    if (id !== '') seen.add(id);
  }
  return seen.size === 0 ? undefined : [...seen];
}

/**
 * The single-flight full crawl behind both the host method and the weekly timer.
 *
 * `busy` is answered *immediately* instead of joining the running promise: a caller
 * that asked for one run must be told "one is already running" (and the panel can say
 * so) rather than being handed somebody else's totals as if they were its own.
 *
 * @param {object} options
 * @param {(input: {mode: 'full', rootIds?: string[]}) => Promise<object>} options.index
 *   the one crawl entry point (`createKbRootIndexer`, which reaches
 *   `ingestGrantedRoots`) — never a second implementation written for this module
 * @returns {Readonly<{
 *   runFullIndex: (input?: {rootIds?: unknown}) => Promise<object>,
 *   isRunning: () => boolean,
 * }>}
 */
export function createKbFullSync({ index } = {}) {
  if (typeof index !== 'function') throw new TypeError('createKbFullSync requires index()');
  let running = false;

  async function runFullIndex(input = {}) {
    if (running) return Object.freeze({ busy: true });
    // The root ids are validated *before* the flag is taken: a malformed request must
    // not make the next legitimate call answer `busy`.
    const rootIds = fullSyncRootIds(input?.rootIds);
    running = true;
    try {
      const envelope = await index({
        mode: 'full',
        ...(rootIds === undefined ? {} : { rootIds }),
      });
      return summarizeFullRun(envelope);
    } catch (error) {
      if (error instanceof KbFullSyncError) throw error;
      // Everything else crosses as a **name**: the pipeline's `KB_*` codes and this
      // package's own reason enums are stable, a provider message is not.
      throw new KbFullSyncError(
        typeof error?.code === 'string' && STABLE_CODE.test(error.code) ? error.code : KB_FULL_SYNC_UNAVAILABLE,
        typeof error?.reason === 'string' ? error.reason : undefined,
        { cause: error },
      );
    } finally {
      running = false;
    }
  }

  return Object.freeze({
    runFullIndex,
    isRunning: () => running,
  });
}

/**
 * Whether the weekly pass is on.
 *
 * `config.kbWeeklySync === false` is the documented switch; an operator who cannot edit
 * the plugin row can also set `ECPAN_KB_WEEKLY_SYNC` to `0`/`false`/`off`/`no`. Anything
 * else means on: a background refresh that stops for an unreadable setting is worse
 * than one that runs, because nothing would ever report it as missing.
 *
 * @param {{config?: object|null, env?: object}} [options]
 * @returns {boolean}
 */
export function kbWeeklySyncEnabled({ config = null, env = null } = {}) {
  const envValue = typeof env?.ECPAN_KB_WEEKLY_SYNC === 'string'
    ? env.ECPAN_KB_WEEKLY_SYNC.trim().toLowerCase()
    : '';
  if (envValue === '0' || envValue === 'false' || envValue === 'off' || envValue === 'no') return false;
  const source = config !== null && typeof config === 'object' ? config : null;
  return source?.kbWeeklySync !== false;
}

/** `setTimeout`-family host timers, resolved lazily so a test can hand in fake ones. */
function timerHost(timers) {
  const host = timers !== null && typeof timers === 'object' ? timers : globalThis;
  const setIntervalFn = typeof host?.setInterval === 'function' ? host.setInterval.bind(host) : null;
  const clearIntervalFn = typeof host?.clearInterval === 'function' ? host.clearInterval.bind(host) : null;
  if (setIntervalFn === null || clearIntervalFn === null) return null;
  return { setInterval: setIntervalFn, clearInterval: clearIntervalFn };
}

/**
 * Register the weekly full crawl.
 *
 * Registration is inert: one timer is scheduled and nothing else happens.
 *
 * Each tick is recorded under {@link KB_WEEKLY_SYNC_CODE} in all four outcomes —
 * `started`, `completed` (with the run's own three numbers), `busy` (a manual full run
 * was already going, which is not an error) and `failed` (the stable code only). A
 * background job whose failures are invisible is indistinguishable from one that never
 * ran, and that is precisely how an index quietly rots.
 *
 * @param {object} options
 * @param {() => Promise<{documents?: number, failures?: number, continues?: boolean, busy?: boolean}>} options.run
 *   one full run (`createKbFullSync(...).runFullIndex` bound with no root ids)
 * @param {boolean} [options.enabled] `false` registers nothing at all
 * @param {number} [options.intervalMs]
 * @param {object} [options.logger] host logger; called with `(message, code)`
 * @param {{setInterval: Function, clearInterval: Function}} [options.timers]
 *   the host timing facility (a fake clock in tests); defaults to the globals
 * @returns {Readonly<{
 *   enabled: boolean,
 *   intervalMs: number,
 *   dispose: () => void,
 *   tick: () => Promise<object|undefined>,
 * }>}
 */
export function startKbWeeklySync({
  run,
  enabled = true,
  intervalMs = KB_WEEKLY_SYNC_MS,
  logger = null,
  timers = null,
} = {}) {
  const period = Number.isSafeInteger(intervalMs) && intervalMs > 0 ? intervalMs : KB_WEEKLY_SYNC_MS;
  const inert = Object.freeze({
    enabled: false,
    intervalMs: period,
    dispose: () => undefined,
    tick: async () => undefined,
  });
  if (enabled !== true) return inert;
  if (typeof run !== 'function') throw new TypeError('startKbWeeklySync requires run()');
  const host = timerHost(timers);
  if (host === null) {
    // A host with no timer facility is a real deployment shape (a short-lived CLI); the
    // install must still come up, it just cannot schedule anything.
    return inert;
  }

  const log = logger !== null && typeof logger === 'object' ? logger : null;
  const note = (level, message, code) => {
    try {
      const sink = log?.[level];
      if (typeof sink === 'function') sink.call(log, message, code);
    } catch {
      // A logging sink must never decide whether the job keeps its schedule.
    }
  };

  let disposed = false;

  async function tick() {
    if (disposed) return undefined;
    note('info', `[ecpan-cloud] the weekly knowledge-base full sync is starting (every ${Math.round(period / 3_600_000)}h)`, KB_WEEKLY_SYNC_CODE);
    try {
      const outcome = await run();
      if (outcome?.busy === true) {
        note('info', '[ecpan-cloud] a knowledge-base full sync was already running; this week\'s pass was skipped', KB_WEEKLY_SYNC_CODE);
        return outcome;
      }
      note('info', `[ecpan-cloud] the weekly knowledge-base full sync finished: ${outcome?.documents ?? 0} documents, ${outcome?.failures ?? 0} failures${outcome?.continues === true ? ', the next pass continues from where this one stopped' : ''}`, KB_WEEKLY_SYNC_CODE);
      return outcome;
    } catch (error) {
      // The code, never the provider's text: a message can carry a path or an address.
      // The trigger's own code stays in the second argument so every weekly pass — kept
      // or failed — is greppable under one stable name; the failure code is named in the
      // message, which is the only place it can appear without splitting the log key.
      const code = typeof error?.code === 'string' && STABLE_CODE.test(error.code) ? error.code : KB_FULL_SYNC_UNAVAILABLE;
      note('warn', `[ecpan-cloud] the weekly knowledge-base full sync failed: ${code}`, KB_WEEKLY_SYNC_CODE);
      return undefined;
    }
  }

  // The callback returns the tick's promise. Node ignores a timer callback's return
  // value, and a test's fake clock can await it — which is what makes "advance seven
  // days and assert what the crawl received" a real assertion instead of a race.
  const timer = host.setInterval(() => tick().catch(() => undefined), period);
  // Never hold the process open for a background refresh: a Host that exits between
  // weeks must not wait for this timer, and `node --test` must be able to end.
  try {
    if (typeof timer?.unref === 'function') timer.unref();
  } catch {
    // A host timer object without `unref` simply keeps its default behaviour.
  }

  return Object.freeze({
    enabled: true,
    intervalMs: period,
    tick,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        host.clearInterval(timer);
      } catch {
        // A closed Host has already dropped its timer table.
      }
    },
  });
}
