/**
 * The session-scoped knowledge switch: `/kb on` and `/kb off` as a *projection*
 * of the Session log, never as runtime state a command handler mutates.
 *
 * Four kernel facts shape this module. They were read from the running
 * 0.3.0-rc.2 install (`@deepseek-ai/dsh-session`, `-projection`, `-session-data`,
 * `-commands`, `-session-store`), not from memory:
 *
 * - `ctx.commands.register()` writes `command/run` *before* the handler runs and
 *   `command/done` *after* it settles. `command/done` carries no command name, so
 *   a settle is paired with its run by `commandId` alone.
 * - `ProjectionDefinition.apply(state, event)` receives no Session, no header and
 *   no `inheritedEventCount`; only `init(header, inheritedEventCount)` does. The
 *   fork cut therefore has to live *inside* the state: a checkpoint is decoded
 *   through `stateSchema.parse()` and folding continues from that row, so a fork
 *   whose checkpoint sits at the start of its inherited prefix would otherwise
 *   re-fold its parent's `/kb on` and inherit a switch the child never set.
 * - `stateSchema` is invoked as `.parse(value)` (never as a bare validator
 *   function), so it is a small zero-dependency object with a `parse` method
 *   rather than a zod schema — this package must not grow a runtime dependency.
 * - The per-key state cell advances on a **prepended** `session/event` listener
 *   owned by `ctx.sessionData`, while a plugin's own `session/event` listener is
 *   registered later and therefore observes an already-folded projection. That
 *   ordering is what lets the durability witness below trust `state.settledSeq`.
 */

/** Persisted-state schema version of the projection unit (not a rules revision). */
export const KB_STATE_VERSION = 1;

/** The projection key. Host-only: it is not merged into `SessionProjectionMap`. */
export const KB_PROJECTION_KEY = 'kb.enabled';

/** The slash-command name, without the leading slash. */
export const KB_COMMAND_NAME = 'kb';

/**
 * Revision of the command grammar and of the rules that turn an argument into a
 * switch value. Bumped independently of {@link KB_STATE_VERSION}: a stored state
 * written under another rules revision is not reinterpretable and is discarded
 * by `stateSchema.parse`, which folds the key from `init` again.
 *
 * **v2** exists because v1 folded *every* successful settle into a switch value
 * (`enabled = argument === 'on'`), so a perfectly successful `/kb index` silently
 * switched a working knowledge base **off**. Under v2 a success that is neither
 * `on` nor `off` leaves the switch exactly where it was (see `apply`).
 *
 * A row written under v1 therefore cannot be trusted — it may record "off" whose
 * cause was an index run — so `stateSchema.parse` rejects it and the kernel folds
 * the key from `init` again. That re-fold replays the whole log of this Session,
 * so every historical `/kb on` / `/kb off` still lands: the only thing lost is a
 * v1 row's derived value, which is the thing known to be wrong. Forgetting a
 * toggle would be the unsafe direction; re-deriving it from the log is not.
 */
export const KB_RULES_VERSION = 2;

/** The one usage text an unusable or unwired argument produces. */
export const KB_USAGE = '用法：/kb on|off|index|status';

const KB_ON_ARGUMENT = 'on';
const KB_OFF_ARGUMENT = 'off';
const KB_INDEX_ARGUMENT = 'index';
const KB_ON_TEXT = '知识库已开启';
const KB_OFF_TEXT = '知识库已关闭';

/**
 * What `/kb index` answers when the Host wired no index processor.
 *
 * A usage error would be a lie — the verb is part of the grammar — and silence
 * would be worse: the user would believe the index was being filled. So it says
 * the one true thing: this Host has no crawl, the index is still empty.
 */
const KB_INDEX_UNWIRED_TEXT = '/kb index 未接线：本 Host 没有提供知识库索引的填充能力，索引仍为空。';

/** A processor that threw; only its stable code is quoted (a message may carry a path). */
const KB_INDEX_FAILED_TEXT = '/kb index 执行失败：';

/** A processor that resolved to something this switch cannot render. */
const KB_INDEX_UNUSABLE_TEXT = '/kb index 的处理器返回了不可用的结果（既不是 success 也不是 error）。';

/**
 * A refusal raised by this module.
 *
 * `code` is stable and safe to log; the message explains the contract that was
 * violated. Nothing here is secret, so no redaction step is needed.
 */
export class KbStateError extends Error {
  #code;

  constructor(code, message) {
    super(message);
    this.name = 'KbStateError';
    this.#code = code;
  }

  get code() { return this.#code; }
}

function invalidState(message) {
  return new KbStateError('kb-state-invalid', message);
}

function countOrThrow(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidState(`${field} must be a non-negative safe integer.`);
  }
  return value;
}

function settledSeqOrThrow(value) {
  if (value === -1) return -1;
  return countOrThrow(value, 'settledSeq');
}

/**
 * Build the one state shape this unit folds.
 *
 * `{ enabled, pending, rulesVersion }` is the documented shape; `settledSeq` and
 * `inheritedEventCount` are the two fields the kernel's own signature forces
 * (see the module comment). Everything is a plain JSON value so a checkpoint row
 * round-trips losslessly.
 */
function createState({ enabled, pending, rulesVersion, settledSeq, inheritedEventCount }) {
  return Object.freeze({
    enabled: enabled === true,
    pending: Object.freeze({ ...pending }),
    rulesVersion,
    settledSeq,
    inheritedEventCount,
  });
}

/**
 * The switch value one settled argument decides, or `undefined` when it decides
 * nothing.
 *
 * The distinction is the v1 bug in one function: v1 asked "is the argument `on`?"
 * and answered `false` for everything else, so `/kb index` — a successful, valid
 * command — turned the knowledge base off. Only the two verbs that *are* the
 * switch may move it; every other success leaves the last accepted value alone,
 * exactly like a failed settle does.
 */
function switchFromArgument(argument) {
  const text = typeof argument === 'string' ? argument.trim().toLowerCase() : '';
  if (text === KB_ON_ARGUMENT) return true;
  if (text === KB_OFF_ARGUMENT) return false;
  return undefined;
}

/**
 * Initial state for one Session.
 *
 * @param {object} header - the Session header, the projection's only identity witness.
 * @param {number} inheritedEventCount - exact fork-inherited log prefix length.
 */
function init(header, inheritedEventCount) {
  if (!header || typeof header !== 'object') {
    throw invalidState('init requires a Session header.');
  }
  return createState({
    enabled: false,
    pending: {},
    rulesVersion: KB_RULES_VERSION,
    settledSeq: -1,
    inheritedEventCount: countOrThrow(inheritedEventCount, 'inheritedEventCount'),
  });
}

/**
 * Pure transition: previous state + one committed event → next state.
 *
 * Every event this unit does not own returns the *same reference*, which is the
 * kernel's contract for "nothing happened" (an unchanged reference produces zero
 * downstream work).
 */
function apply(state, event) {
  if (!state || typeof state !== 'object') {
    throw invalidState('apply requires a state produced by init().');
  }
  const type = event?.type;
  if (type !== 'command/run' && type !== 'command/done') return state;
  const seq = event.seq;
  // A hand-fed event without a usable position cannot be placed against the fork
  // cut, so it is ignored instead of guessed at.
  if (!Number.isSafeInteger(seq)) return state;
  // The inherited prefix belongs to the fork parent: a parent's `/kb on` must not
  // switch a child on, and a parent's dangling run must not occupy the child's
  // pending table.
  if (seq < state.inheritedEventCount) return state;
  const data = event.data ?? {};
  const commandId = data.commandId;
  if (typeof commandId !== 'string' || !commandId) return state;

  if (type === 'command/run') {
    if (data.name !== KB_COMMAND_NAME) return state;
    // `args` is the exact text after the command name, separator whitespace
    // included; `recordInput: false` definitions omit it entirely.
    const args = typeof data.args === 'string' ? data.args : '';
    return createState({ ...state, pending: { ...state.pending, [commandId]: args } });
  }

  // A settle whose run this unit never recorded (a `/kb` run inside the
  // inherited prefix, a different command, a replayed settle) is not ours.
  if (!Object.hasOwn(state.pending, commandId)) return state;
  const { [commandId]: settledArgument, ...stillPending } = state.pending;
  if (data.kind === 'success') {
    const decided = switchFromArgument(settledArgument);
    if (decided === undefined) {
      // A successful settle that is neither `on` nor `off` (`/kb index`) is not a
      // switch decision: it clears its pending run and changes **nothing** else.
      // `settledSeq` deliberately stays on the last settle that really decided the
      // switch, so `readKbEnabled` keeps reporting the durability of *that* settle
      // instead of degrading an already-confirmed switch to `unconfirmed` because an
      // unrelated command ran afterwards.
      return createState({ ...state, pending: stillPending });
    }
    return createState({
      ...state,
      enabled: decided,
      pending: stillPending,
      settledSeq: seq,
    });
  }
  // A failed settle — a rejected argument, a thrown handler, an aborted call —
  // keeps the last accepted value: `/kb maybe` must not turn the switch off.
  return createState({ ...state, pending: stillPending });
}

/**
 * Validate one stored state row before it seeds a fold.
 *
 * The kernel calls exactly `parse`; a throw discards the row and the key folds
 * from `init` again, so being strict here loses nothing but a stale toggle.
 */
const stateSchema = Object.freeze({
  parse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw invalidState('A KB state row must be an object.');
    }
    if (value.rulesVersion !== KB_RULES_VERSION) {
      throw invalidState(`A KB state row must carry rulesVersion ${KB_RULES_VERSION}.`);
    }
    if (typeof value.enabled !== 'boolean') {
      throw invalidState('A KB state row must carry a boolean enabled.');
    }
    const pending = value.pending;
    if (!pending || typeof pending !== 'object' || Array.isArray(pending)) {
      throw invalidState('A KB state row must carry a pending object.');
    }
    const normalizedPending = {};
    for (const [commandId, args] of Object.entries(pending)) {
      if (typeof args !== 'string') {
        throw invalidState('Every pending entry must map a commandId to its argument text.');
      }
      // `defineProperty` rather than `entry[id] = args`, so a hostile `__proto__`
      // key from a tampered row stays an own key instead of reaching the setter.
      Object.defineProperty(normalizedPending, commandId, {
        value: args,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return createState({
      enabled: value.enabled,
      pending: normalizedPending,
      rulesVersion: KB_RULES_VERSION,
      settledSeq: settledSeqOrThrow(value.settledSeq),
      inheritedEventCount: countOrThrow(value.inheritedEventCount, 'inheritedEventCount'),
    });
  },
});

/** The read-side shape a consumer renders; no pending arguments leak out. */
function view(state) {
  if (!state || typeof state !== 'object') {
    return Object.freeze({ enabled: false, rulesVersion: KB_RULES_VERSION, pending: false });
  }
  return Object.freeze({
    enabled: state.enabled === true,
    rulesVersion: state.rulesVersion,
    pending: Object.keys(state.pending ?? {}).length > 0,
  });
}

/**
 * Build the projection unit to hand to `ctx.sessionProjections.register()`.
 *
 * The definition matches `ProjectionDefinition` (host-only form: no `wire`, no
 * `viewSchema`), plus the `view` helper this package's own read faces use.
 *
 * It takes no injection: everything the fold needs arrives through `init`'s two
 * arguments and through the events themselves.
 */
export function createKbProjection() {
  return Object.freeze({
    key: KB_PROJECTION_KEY,
    stateVersion: KB_STATE_VERSION,
    stateSchema,
    init,
    apply,
    view,
  });
}

/**
 * Per-Session durability witness: the highest `command/done` seq a caller-owned
 * `flush()` confirmed. A WeakMap keeps no Session alive and adds nothing to the
 * projection state, which must stay a pure fold of the log.
 */
const confirmedThrough = new WeakMap();

async function confirmDurability({ session, seq, flush }) {
  try {
    // `ctx.sessions.flush(session)` resolves `false` when **no durability listener
    // participated** at all (a failed listener makes flush *throw*, it does not
    // resolve false — dsh-session/src/store.ts:62-75). Both outcomes are treated as
    // "not confirmed" here, which is the conservative branch: the switch keeps its
    // last confirmed watermark instead of claiming durability it cannot prove.
    if (await flush(session) === false) return;
  } catch {
    // A rejecting flush is an unconfirmed one; the switch keeps its last
    // confirmed watermark and stays `unconfirmed`.
    return;
  }
  const previous = confirmedThrough.get(session);
  if (previous === undefined || seq > previous) confirmedThrough.set(session, seq);
}

/**
 * Register the `/kb` command and, when a `flush` probe is given, the durability
 * witness that confirms a settled toggle.
 *
 * The handler only classifies its argument. It never writes the projection,
 * never flushes and never touches runtime state: the switch is whatever the log
 * says it is, which is what makes it survive a resume and stay consistent
 * between the UI and the tools.
 *
 * @param {object} options
 * @param {object} options.ctx - the host context providing `commands` (and `on`).
 * @param {object} [options.commands] - the command registry, when the caller already
 *   resolved it. A Host whose plugin declares no `inject` cannot read `ctx.commands`
 *   as a property; the caller resolves it (`ctx.get('commands')`) and hands it over,
 *   which is the difference between `/kb on` being a command and not existing.
 * @param {{ stateOf: (session: object) => object }} options.projectionHandle - the registered unit.
 * @param {(session: object) => Promise<boolean>} [options.flush] - `ctx.sessions.flush`.
 * @param {(invocation: object) => Promise<{kind: 'success'|'error', text: string}>} [options.index]
 *   the `/kb index` processor: the Host's crawl entry point. Omitted, the verb
 *   says so instead of pretending to have indexed anything.
 * @returns {Promise<{ dispose: () => void }>} one disposer for both registrations.
 */
export async function installKbCommand({ ctx, commands: givenCommands, projectionHandle, flush, index } = {}) {
  if (!ctx) {
    throw new TypeError('installKbCommand requires a Cordis-like context with commands.register()');
  }
  /**
   * The command registry: the caller's explicit one first, then the property, then
   * the service lookup. The last one is not a nicety — with `inject = []` the
   * property is absent in a real Host, so relying on it made `/kb` a command that
   * existed only in tests.
   */
  const commands = (() => {
    if (givenCommands && typeof givenCommands.register === 'function') return givenCommands;
    try {
      const direct = ctx.commands;
      if (direct && typeof direct.register === 'function') return direct;
    } catch {
      // Uninjected: fall through to the lookup.
    }
    try {
      const looked = typeof ctx.get === 'function' ? ctx.get('commands') : undefined;
      return looked && typeof looked.register === 'function' ? looked : null;
    } catch {
      return null;
    }
  })();
  if (commands === null) {
    throw new TypeError('installKbCommand requires a Cordis-like context with commands.register()');
  }
  if (!projectionHandle || typeof projectionHandle.stateOf !== 'function') {
    throw new TypeError('installKbCommand requires the registered KB projection handle');
  }
  if (flush !== undefined && typeof flush !== 'function') {
    throw new TypeError('installKbCommand flush must be a function when given');
  }
  if (index !== undefined && typeof index !== 'function') {
    throw new TypeError('installKbCommand index must be a function when given');
  }

  /**
   * The one verb that does work instead of deciding a value.
   *
   * It resolves to a settle this handler's caller can fold, and it **never** claims a
   * crawl it did not run: an unwired Host says it has no crawl, a thrown processor is
   * reported by its stable code (a provider message may carry a path), and a
   * processor that answers with neither `success` nor `error` is reported as
   * unusable rather than passed through as success. The switch itself is untouched
   * here — `apply()` decides that a successful non-`on`/`off` settle moves nothing.
   *
   * `argument` is the text **after** the verb, and it is handed over separately
   * rather than by rewriting `invocation.rawInput`: the processor's contract is
   * "the words the user typed after `index`", and a processor that had to re-split
   * `rawInput` would have to know the verb's spelling — which is exactly how
   * `/kb index group-disk-750780` once reached a crawl that asked for a root named
   * `index` and answered `SCOPE_NOT_GRANTED`. An empty string means "no narrowing".
   */
  async function runIndexVerb(invocation, argument) {
    if (typeof index !== 'function') return { kind: 'error', text: KB_INDEX_UNWIRED_TEXT };
    let outcome;
    try {
      outcome = await index({ invocation, argument });
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.code)
        ? error.code
        : 'UNKNOWN';
      return { kind: 'error', text: `${KB_INDEX_FAILED_TEXT}${code}` };
    }
    if ((outcome?.kind === 'success' || outcome?.kind === 'error') && typeof outcome.text === 'string') {
      return { kind: outcome.kind, text: outcome.text };
    }
    return { kind: 'error', text: KB_INDEX_UNUSABLE_TEXT };
  }

  /**
   * The command grammar: `on` | `off` | `index [words…]`.
   *
   * `on`/`off` are matched against the **whole** trimmed text, so `/kb on extra` stays
   * a usage error instead of silently switching something on (a value verb with
   * trailing junk is a mistake, not a request). `index` is the one verb that takes
   * arguments, so it is routed on its **first word** and everything after it is the
   * argument — `[根]` in the description has to actually be reachable.
   */
  const handler = (invocation) => {
    const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : '';
    const whole = raw.toLowerCase();
    if (whole === KB_ON_ARGUMENT) return { kind: 'success', text: KB_ON_TEXT };
    if (whole === KB_OFF_ARGUMENT) return { kind: 'success', text: KB_OFF_TEXT };
    // Split the **original** text (not the lowercased copy): a root id is an opaque
    // provider value, and lowercasing an argument would be this module rewriting it.
    const [verb, ...rest] = raw.split(/\s+/u);
    if (typeof verb === 'string' && verb.toLowerCase() === KB_INDEX_ARGUMENT) {
      // A promise here is fine: `commands.execute` settles on whatever the handler
      // returns, and the projection folds `command/done` when it lands.
      return runIndexVerb(invocation, rest.join(' '));
    }
    return { kind: 'error', text: KB_USAGE };
  };

  const disposeCommand = commands.register(Object.freeze({
    name: KB_COMMAND_NAME,
    definitionId: 'ecpan-cloud.kb',
    description: '开关本会话的知识库检索，或显式建立/推进本地正文索引（/kb on | /kb off | /kb index [根]）',
    input: Object.freeze({ hint: 'on|off|index' }),
    handler,
  }));

  let disposeFeed = () => undefined;
  if (typeof flush === 'function' && typeof ctx.on === 'function') {
    const feed = ctx.on('session/event', (session, event) => {
      if (event?.type !== 'command/done' || event?.data?.kind !== 'success') return;
      let state;
      try {
        state = projectionHandle.stateOf(session);
      } catch {
        // A Session this unit never projected cannot be confirmed here.
        return;
      }
      // Only the settle that actually moved the switch is worth a flush; the
      // state cell already folded this event (prepended listener), so the seq
      // comparison is decisive.
      if (!state || state.settledSeq !== event.seq) return;
      void confirmDurability({ session, seq: event.seq, flush });
    }, { global: true });
    if (typeof feed === 'function') disposeFeed = feed;
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      disposeFeed();
    } finally {
      disposeCommand();
    }
  };
  return Object.freeze({ dispose });
}

/**
 * Read the switch and how durable that reading is.
 *
 * @param {object} options
 * @param {object} options.session - the Session whose log decides the answer.
 * @param {{ stateOf: (session: object) => object }} options.projectionHandle - the registered unit.
 * @returns {{ enabled: boolean, durability: 'confirmed' | 'unconfirmed', pending: boolean }}
 *   `confirmed` means the settle that produced `enabled` was drained by a
 *   successful `flush()`; `pending` means a run exists whose settle never landed.
 */
export function readKbEnabled({ session, projectionHandle } = {}) {
  if (!session || typeof session !== 'object') {
    throw new TypeError('readKbEnabled requires a Session');
  }
  if (!projectionHandle || typeof projectionHandle.stateOf !== 'function') {
    throw new TypeError('readKbEnabled requires the registered KB projection handle');
  }
  const state = projectionHandle.stateOf(session);
  if (!state || typeof state !== 'object' || typeof state.enabled !== 'boolean') {
    throw new KbStateError('kb-state-unreadable', 'The projection handle returned no KB state for this Session.');
  }
  const confirmed = confirmedThrough.get(session);
  const durable = state.settledSeq >= 0
    && confirmed !== undefined
    && confirmed >= state.settledSeq;
  return Object.freeze({
    enabled: state.enabled,
    durability: durable ? 'confirmed' : 'unconfirmed',
    pending: Object.keys(state.pending ?? {}).length > 0,
  });
}
