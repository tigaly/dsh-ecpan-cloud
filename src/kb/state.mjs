/**
 * The session-scoped knowledge switch and search scope: `/kb on|off` and
 * `/kb spaces …` as a *projection* of the Session log, never as runtime state a
 * command handler mutates.
 *
 * ## Why the scope lives in the same fold as the switch
 * The user's mental model is one control: "which of my cloud group spaces is the
 * knowledge base, and is it on?". Splitting that across a second store would make
 * two truths that can disagree after a resume, a fork or a failed write — the very
 * class of bug the switch was rebuilt to remove. So `/kb spaces <rootIds>` is a
 * command like `/kb on`, and the projection folds it into `spaces` beside
 * `enabled`. Everything downstream (the `kb_*` tools, `kbStatus`, the prompt)
 * reads that one fold.
 *
 * `spaces` is an **array of root ids**; an empty array means "no narrowing" — search
 * every authorized root. There is deliberately no "selected nothing" state: turning
 * the knowledge base off is `/kb off`, and a selection that can search nothing is
 * indistinguishable from "not configured" while being much easier to mis-render.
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

/**
 * Persisted-state schema version of the projection unit (not a rules revision).
 *
 * **2** because the row grew a `spaces` field. This is the version the kernel stamps
 * into the checkpoint row; bumping it is what makes an old row fail the
 * `stateVersion` gate cleanly instead of being decoded as the new shape (a v1 row has
 * no `spaces` key, and guessing "then the user selected nothing" would be inventing a
 * scope). See {@link KB_RULES_VERSION} for the value-level migration.
 */
export const KB_STATE_VERSION = 2;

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
 *
 * **v3** adds the search scope (`spaces`). A v2 row has no scope field at all, so it
 * cannot be told apart from "the user cleared the scope"; the same reasoning applies
 * as for v1: reject the row and re-fold the log, where every `/kb spaces …` is still
 * recorded and therefore still lands.
 */
export const KB_RULES_VERSION = 3;

/** The one usage text an unusable or unwired argument produces. */
export const KB_USAGE = '用法：/kb on|off|spaces <根>[,<根>…]|spaces all|index|status';

const KB_ON_ARGUMENT = 'on';
const KB_OFF_ARGUMENT = 'off';
const KB_INDEX_ARGUMENT = 'index';
const KB_SPACES_ARGUMENT = 'spaces';
const KB_STATUS_ARGUMENT = 'status';
/** `/kb spaces all` clears the scope: search every authorized root again. */
const KB_SPACES_ALL = 'all';
const KB_ON_TEXT = '知识库已开启';
const KB_OFF_TEXT = '知识库已关闭';

/**
 * Ceiling on one `/kb spaces` selection.
 *
 * It is a wire/typing bound, not a product limit: the picker is a multi-select over
 * the roots a Host authorized, and a Session that names more than this many roots
 * one by one is not a selection a human made. Refusing keeps the argument bounded
 * before it is ever folded, so a truncated or hostile command cannot grow the
 * projection's state cell without limit.
 */
export const KB_SPACES_MAX = 64;

/**
 * Shape of one root id this module accepts.
 *
 * Root ids are minted by the Host (`group-disk-<spaceId>[-<dirId>]`,
 * `group-<groupId>-<dirId>`, `drive-<parentId>[-recursive]`): one token, no
 * whitespace, no wildcard, no path separator. The module never *resolves* an id —
 * the Host does that against live Grants — but it refuses to carry anything that
 * could not be one.
 */
const ROOT_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u;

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

/** `/kb spaces` with no Host-side authorization check wired. */
const KB_SPACES_UNWIRED_TEXT = '/kb spaces 未接线：本 Host 没有提供“这些根是否已授权”的校验能力，选择未被接受。';

/** The scope was cleared (back to every authorized root). */
const KB_SPACES_CLEARED_TEXT = '知识库检索范围已恢复：全部已授权空间。';

/** A scope commit the Host accepted. */
function spacesSelectedText(count) {
  return `知识库检索范围已限定为 ${count} 个空间。`;
}

/** A selection containing at least one root the Host does not currently authorize. */
function spacesRejectedText(rejected) {
  const shown = rejected.slice(0, 3).join('、');
  const more = rejected.length > 3 ? ` 等 ${rejected.length} 个` : '';
  return `这些知识根当前未授权，选择未生效：${shown}${more}。`;
}

/** `/kb spaces` without the Host's check finishing: reported by stable code only. */
const KB_SPACES_CHECK_FAILED_TEXT = '授权校验失败，选择未生效：';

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
 * Normalize one scope into the stored shape.
 *
 * Deduplicated and sorted on purpose: two Sessions that selected the same set in a
 * different order are the same scope, and a stable order is what lets a test (and a
 * human reading the log) compare two folds without caring which root was ticked
 * first. A non-array is a programming error here, never a silent "no scope".
 */
function normalizeSpaces(value) {
  if (value === undefined || value === null) return Object.freeze([]);
  if (!Array.isArray(value)) throw invalidState('spaces must be an array of root ids.');
  const unique = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !ROOT_ID.test(entry)) {
      throw invalidState('Every selected space must be a root id.');
    }
    if (!unique.includes(entry)) unique.push(entry);
  }
  unique.sort();
  return Object.freeze(unique);
}

/**
 * Build the one state shape this unit folds.
 *
 * `{ enabled, spaces, pending, rulesVersion }` is the documented shape; `settledSeq`
 * and `inheritedEventCount` are the two fields the kernel's own signature forces
 * (see the module comment). Everything is a plain JSON value so a checkpoint row
 * round-trips losslessly.
 */
function createState({ enabled, spaces, pending, rulesVersion, settledSeq, inheritedEventCount }) {
  return Object.freeze({
    enabled: enabled === true,
    spaces: normalizeSpaces(spaces),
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
 * The scope one settled argument decides, or `undefined` when it decides nothing.
 *
 * Returns an **empty array** for `/kb spaces all` (meaning "no narrowing") and a
 * normalized non-empty array for `/kb spaces a,b`. Anything else — a bare `spaces`,
 * an id outside {@link ROOT_ID}, too many ids — is `undefined`: a malformed scope is
 * not a decision, and the handler already refuses it before it is ever folded. This
 * keeps a hand-fed or replayed bad event from wiping a scope that a user did set.
 */
function spacesFromArgument(argument) {
  const text = typeof argument === 'string' ? argument.trim() : '';
  if (!text) return undefined;
  const [verb, ...rest] = text.split(/\s+/u);
  if ((verb ?? '').toLowerCase() !== KB_SPACES_ARGUMENT) return undefined;
  const payload = rest.join(' ').trim();
  if (!payload) return undefined;
  if (payload.toLowerCase() === KB_SPACES_ALL) return Object.freeze([]);
  const ids = payload.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  if (ids.length === 0 || ids.length > KB_SPACES_MAX) return undefined;
  if (!ids.every((entry) => ROOT_ID.test(entry))) return undefined;
  const unique = [...new Set(ids)].sort();
  return Object.freeze(unique);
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
    spaces: [],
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
    const scope = spacesFromArgument(settledArgument);
    if (decided === undefined && scope === undefined) {
      // A successful settle that decides neither value (`/kb index`, `/kb status`) is
      // not a switch decision: it clears its pending run and changes **nothing** else.
      // `settledSeq` deliberately stays on the last settle that really decided
      // something, so `readKbEnabled` keeps reporting the durability of *that* settle
      // instead of degrading an already-confirmed switch to `unconfirmed` because an
      // unrelated command ran afterwards.
      return createState({ ...state, pending: stillPending });
    }
    return createState({
      ...state,
      ...(decided === undefined ? {} : { enabled: decided }),
      ...(scope === undefined ? {} : { spaces: scope }),
      pending: stillPending,
      // One watermark for both decisions: a scope write deserves the same durability
      // witness as a toggle, otherwise the UI could confirm an "on" that is real and
      // an "only these two spaces" that never reached the disk.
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
    if (!Array.isArray(value.spaces)) {
      throw invalidState('A KB state row must carry a spaces array (empty means no narrowing).');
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
      spaces: value.spaces,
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
    return Object.freeze({
      enabled: false, spaces: Object.freeze([]), rulesVersion: KB_RULES_VERSION, pending: false,
    });
  }
  return Object.freeze({
    enabled: state.enabled === true,
    spaces: normalizeSpaces(state.spaces),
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
 * @param {(input: {rootIds: readonly string[], invocation: object}) => Promise<{rejected?: readonly string[]}>} [options.authorizeRoots]
 *   the Host's "are these root ids currently authorized?" check for `/kb spaces`.
 *   It resolves to the roots it refuses (empty/absent = all accepted) and may throw
 *   when the Grant store itself cannot answer; both outcomes leave the projection
 *   untouched because the command settles as an error. Omitted, the verb says so
 *   instead of accepting a scope nothing verified.
 * @returns {Promise<{ dispose: () => void }>} one disposer for both registrations.
 */
export async function installKbCommand({
  ctx, commands: givenCommands, projectionHandle, flush, index, authorizeRoots,
} = {}) {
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
  if (authorizeRoots !== undefined && typeof authorizeRoots !== 'function') {
    throw new TypeError('installKbCommand authorizeRoots must be a function when given');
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
   * The one verb that narrows **where** the knowledge base searches.
   *
   * It validates shape first and authorization second, in that order: a malformed id
   * never reaches the Host's Grant store, and an id the Host refuses is reported
   * without moving the scope. The settle is what carries the decision — the fold
   * applies `/kb spaces …` only on a `success`, so a refusal here leaves the previous
   * selection exactly as it was (never "half applied", never widened).
   */
  async function runSpacesVerb(invocation, argument) {
    const text = typeof argument === 'string' ? argument.trim() : '';
    if (text.toLowerCase() === KB_SPACES_ALL) {
      return { kind: 'success', text: KB_SPACES_CLEARED_TEXT };
    }
    const ids = text.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
    if (ids.length === 0 || !ids.every((entry) => ROOT_ID.test(entry))) {
      return { kind: 'error', text: KB_USAGE };
    }
    if (ids.length > KB_SPACES_MAX) {
      return { kind: 'error', text: `一次最多选择 ${KB_SPACES_MAX} 个知识根。` };
    }
    const rootIds = Object.freeze([...new Set(ids)].sort());
    if (typeof authorizeRoots !== 'function') {
      return { kind: 'error', text: KB_SPACES_UNWIRED_TEXT };
    }
    let rejected;
    try {
      const outcome = await authorizeRoots({ rootIds, invocation });
      rejected = Array.isArray(outcome?.rejected)
        ? outcome.rejected.filter((entry) => typeof entry === 'string')
        : [];
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.code)
        ? error.code
        : 'UNKNOWN';
      return { kind: 'error', text: `${KB_SPACES_CHECK_FAILED_TEXT}${code}` };
    }
    if (rejected.length > 0) return { kind: 'error', text: spacesRejectedText(rejected) };
    return { kind: 'success', text: spacesSelectedText(rootIds.length) };
  }

  /**
   * `/kb status`: the switch and scope as the log currently folds them.
   *
   * Deliberately quiet about what it cannot see: the invocation of a real command
   * carries the owning Agent, but a programmatic caller may not, and inventing an
   * "off" for an unreadable Session is the exact failure this module exists to
   * prevent. Authorization counts are not read here either — that is `kbStatus`'s
   * job, and this verb must not need a network round trip to answer.
   */
  function runStatusVerb(invocation) {
    let session;
    try {
      session = invocation?.agent?.session ?? invocation?.session;
    } catch {
      session = undefined;
    }
    let state;
    try {
      state = session === undefined ? undefined : projectionHandle.stateOf(session);
    } catch {
      state = undefined;
    }
    if (state === undefined || state === null) {
      return { kind: 'success', text: '知识库状态需通过 kbStatus 读取：本次调用没有可读的会话投影。' };
    }
    const spaces = normalizeSpaces(state.spaces);
    const enabled = state.enabled === true;
    const scope = spaces.length === 0 ? '全部已授权空间' : `已选 ${spaces.length} 个空间`;
    return {
      kind: 'success',
      text: `${enabled ? '知识库已开启' : '知识库已关闭'}；检索范围：${scope}。`,
    };
  }

  /**
   * The command grammar: `on` | `off` | `spaces <ids>|all` | `index [words…]` | `status`.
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
    const verbText = typeof verb === 'string' ? verb.toLowerCase() : '';
    if (verbText === KB_INDEX_ARGUMENT) {
      // A promise here is fine: `commands.execute` settles on whatever the handler
      // returns, and the projection folds `command/done` when it lands.
      return runIndexVerb(invocation, rest.join(' '));
    }
    if (verbText === KB_SPACES_ARGUMENT) return runSpacesVerb(invocation, rest.join(' '));
    if (verbText === KB_STATUS_ARGUMENT && rest.length === 0) return runStatusVerb(invocation);
    return { kind: 'error', text: KB_USAGE };
  };

  const disposeCommand = commands.register(Object.freeze({
    name: KB_COMMAND_NAME,
    definitionId: 'ecpan-cloud.kb',
    description: '开关本会话的知识库检索、限定检索的群组空间，或显式建立/推进本地正文索引'
      + '（/kb on | /kb off | /kb spaces <根>[,<根>…] | /kb spaces all | /kb index [根] | /kb status）',
    input: Object.freeze({ hint: 'on|off|spaces|index|status' }),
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
    // The scope travels with the switch because every consumer of one needs the other:
    // a search must read both from the same fold, or a toggle and a scope that settled
    // one event apart could be observed half-applied.
    spaces: normalizeSpaces(state.spaces),
    durability: durable ? 'confirmed' : 'unconfirmed',
    pending: Object.keys(state.pending ?? {}).length > 0,
  });
}
