/**
 * The knowledge-base switch pill for `conversation.input.left`, expressed as a
 * **pure render description** instead of a React component.
 *
 * Why a description and not a component: the switch has exactly one non-obvious
 * contract — a click is a *command*, the same `/kb on` string a user types, and
 * never a local write. The switch itself is a projection of the Session log
 * (`../kb/state.mjs`: `command/run` … `command/done`), so any component that kept
 * its own `useState` copy would become a second source of truth and would keep
 * showing "on" after a rejected or failed command. A description object makes the
 * wrong design unrepresentable: `render()` can only read the state it is handed,
 * and the only effect it can produce is `remote.commands.execute(agent, '/kb …')`.
 *
 * Consequences that are deliberate:
 * - This file holds **no module state** — no counters, no caches, no mutation in
 *   any closure. Two `render()` calls with the same state return equal values.
 * - It never imports React, never touches `document`, `window` or `fetch`, so it is
 *   unit-testable in plain Node and stays safe in the browser bundle.
 * - `enabled: 'unknown'` is a *reading*, not an error to swallow. `kbStatus` **is**
 *   on the Remote (see `./remote-contribution.mjs`, which decodes the full
 *   `{ enabled, durability, pending, roots, unready? }` row), but until the Host
 *   injects a session-projection handle it answers the degraded row
 *   `{ enabled: false, …, unready: true }` (`../remote.mjs`). That `enabled: false`
 *   is a placeholder, **not** an observed switch position — so the reading is
 *   decided **unready first, then enabled**. Declaring a switch "off" that was
 *   never read is worse than admitting it is unknown. Both unknowns stay
 *   `disabled: true` with `attrs['data-kb-status'] === 'unknown'` for the Host to
 *   style and for a reviewer to grep.
 */

/** The stable slot id. A slot re-registers by id, so this must never drift. */
export const KB_TOGGLE_ID = 'kb-toggle';

/** Display order inside `conversation.input.left` (left to right, ascending). */
export const KB_TOGGLE_ORDER = 40;

/**
 * The two commands a click may produce. Identical to what a user types: the pill
 * has no private write path, so a failed click is visible in the Session log as a
 * failed `command/done` rather than as silent divergence.
 */
export const KB_COMMAND_ON = '/kb on';
export const KB_COMMAND_OFF = '/kb off';

/** The three readings of the switch. `unknown` is a reading, not a missing case. */
export const KB_TOGGLE_STATUSES = Object.freeze(['on', 'off', 'unknown']);

/** The stable code a click raises when there is no command surface at all. */
export const KB_TOGGLE_UNAVAILABLE = 'KB_TOGGLE_UNAVAILABLE';

const COPY = Object.freeze({
  zh: Object.freeze({
    label: '知识库',
    textOn: '知识库 开',
    textOff: '知识库 关',
    textUnknown: '知识库 ?',
    titleOn: '本会话知识库已开启，kb_search / kb_read 可用；点击执行 /kb off',
    titleOff: '本会话知识库未开启，kb_search / kb_read 不可用；点击执行 /kb on',
    titleUnready: '状态未就绪：Host 尚未注入会话投影，读不到本会话的 /kb 状态',
    titleUnknown: '未取到状态：没有可用的 kbStatus 读数，无法确认本会话的 /kb 状态',
    durabilityUnconfirmed: '已生效，持久化未确认',
    pending: '切换提交中…',
    separator: '；',
  }),
  en: Object.freeze({
    label: 'Knowledge base',
    textOn: 'Knowledge base on',
    textOff: 'Knowledge base off',
    textUnknown: 'Knowledge base ?',
    titleOn: 'The knowledge base is on for this session; kb_search / kb_read are available. Click to run /kb off.',
    titleOff: 'The knowledge base is off for this session; kb_search / kb_read are unavailable. Click to run /kb on.',
    titleUnready: 'State not ready: the Host has not injected the session projection, so the /kb state of this session cannot be read.',
    titleUnknown: 'State unavailable: no kbStatus reading was obtained, so the /kb state of this session cannot be confirmed.',
    durabilityUnconfirmed: 'already applied; persistence not confirmed',
    pending: 'switch in flight…',
    separator: '; ',
  }),
});

function copyFor(locale) {
  return String(locale ?? '').toLowerCase().startsWith('en') ? COPY.en : COPY.zh;
}

/**
 * The command a click must run, given the current reading.
 *
 * Exported because the Host may want to log or test the decision without rendering
 * the pill, and because "invert the current value" is the whole rule: `null` for an
 * unknown reading, where no correct inverse exists.
 *
 * @param {boolean|'unknown'|undefined} enabled
 * @returns {string|null} `/kb off`, `/kb on`, or `null` when the value is unknown.
 */
export function kbToggleCommand(enabled) {
  if (enabled === true) return KB_COMMAND_OFF;
  if (enabled === false) return KB_COMMAND_ON;
  return null;
}

/**
 * Collapse any input to one of the three readings.
 *
 * Anything that is not literally `true` or `false` is unknown — including
 * `undefined` (the state was never fetched) and `'unknown'` (the panel's own
 * sentinel). Failing to `unknown` rather than to `false` is the honest branch: it
 * says "not known" instead of claiming a switch position the Host never reported.
 *
 * **Order matters.** The degraded reading (`../remote.mjs`) carries
 * `enabled: false` as a placeholder next to `unready: true`; deciding on
 * `enabled` first would render that as a confident "off" for a switch nobody
 * ever managed to read. `unready` therefore wins over any `enabled` value.
 *
 * @param {{ enabled?: boolean|'unknown', unready?: boolean }} [state]
 */
function statusOf(state) {
  if (state?.unready === true) return 'unknown';
  if (state?.enabled === true) return 'on';
  if (state?.enabled === false) return 'off';
  return 'unknown';
}

/** A click on an unknown pill does nothing: there is no correct inverse to run. */
function noop() {
  return undefined;
}

/**
 * Build the single side effect this package's composer surfaces may produce: one
 * slash command through `remote.commands.execute`.
 *
 * `execute()` is resolved lazily at call time on purpose: a Cordis service proxy
 * rejects an undeclared nested property, and `commands` is only guaranteed once
 * the Client context is mounted. Reading it inside the call keeps creation pure,
 * which is what lets `kb-toggle.mjs` and `kb-picker.mjs` stay render descriptions
 * instead of components. Exported so the picker writes through the *same* chain
 * rather than opening a second one.
 *
 * @param {object} [options]
 * @param {object} [options.remote] the Client Remote facade; only
 *   `commands.execute` is ever touched, and only inside a call.
 * @param {object} [options.agent] the Agent a command runs for.
 * @param {() => object} [options.getAgent] late agent lookup, for a Host that
 *   re-renders across Agents.
 * @returns {(command: string) => unknown} whatever `execute` answered (a promise
 *   on the real facade).
 */
export function createKbCommandDispatcher({ remote, agent, getAgent } = {}) {
  if (getAgent !== undefined && typeof getAgent !== 'function') {
    throw new TypeError('createKbCommandDispatcher getAgent must be a function when given');
  }
  const resolveAgent = () => (typeof getAgent === 'function' ? getAgent() : agent);
  return function dispatch(command) {
    const execute = remote?.commands?.execute;
    if (typeof execute !== 'function') {
      throw Object.assign(
        new Error('ecpan-cloud: the Client Remote exposes no commands.execute, so the knowledge switch cannot be toggled'),
        { code: KB_TOGGLE_UNAVAILABLE },
      );
    }
    return execute(resolveAgent(), command, []);
  };
}

/**
 * Build the pill descriptor.
 *
 * @param {object} options
 * @param {object} [options.remote] the Client Remote facade; only `commands.execute`
 *   is ever touched, and only inside a click (`$mount` may land after creation).
 * @param {string} [options.locale] `zh` (default) or `en`.
 * @param {object} [options.agent] the Agent a click runs for.
 * @param {() => object} [options.getAgent] late agent lookup, for a Host that
 *   re-renders across Agents.
 * @returns {{ id: string, order: number, label: string, render: (state?: object) => object }}
 */
export function createKbToggle({ remote, locale = 'zh', agent, getAgent } = {}) {
  const copy = copyFor(locale);
  const dispatch = createKbCommandDispatcher({ remote, agent, getAgent });

  /**
   * Render one reading. Total function of its argument: no reads outside `state`,
   * no writes anywhere, and the returned `onClick` closes over the value it was
   * rendered with — so an out-of-date click cannot silently invert a newer value.
   *
   * @param {{ enabled?: boolean|'unknown', durability?: 'confirmed'|'unconfirmed', pending?: boolean, unready?: boolean }} [state]
   */
  function render(rawState) {
    const state = rawState && typeof rawState === 'object' ? rawState : {};
    const unready = state.unready === true;
    const status = statusOf(state);
    const durability = state.durability === 'unconfirmed' ? 'unconfirmed' : 'confirmed';
    const pending = state.pending === true;

    const titleParts = [unready
      ? copy.titleUnready
      : status === 'on' ? copy.titleOn : status === 'off' ? copy.titleOff : copy.titleUnknown];
    // An unknown reading never observed a switch, so "already applied; persistence
    // not confirmed" / "switch in flight" would be claims about a state nobody
    // read. The raw fields stay visible in `attrs`; only the prose is withheld.
    const settled = status !== 'unknown';
    if (settled && durability === 'unconfirmed') titleParts.push(copy.durabilityUnconfirmed);
    if (settled && pending) titleParts.push(copy.pending);

    // No correct inverse exists for an unknown reading — including an unready one,
    // whose `enabled: false` is a placeholder, so a click must stay a noop.
    const command = status === 'unknown' ? null : kbToggleCommand(state.enabled);
    return {
      kind: 'button',
      id: KB_TOGGLE_ID,
      text: status === 'on' ? copy.textOn : status === 'off' ? copy.textOff : copy.textUnknown,
      status,
      // `mixed` is the ARIA-correct reading of "toggleable, current state unknown".
      ariaPressed: status === 'on' ? true : status === 'off' ? false : 'mixed',
      // An unknown pill has no inverse to run, so it must not pretend to be clickable.
      disabled: status === 'unknown',
      durability,
      pending,
      title: titleParts.join(copy.separator),
      attrs: {
        'data-kb-status': status,
        'data-kb-unready': unready ? 'true' : 'false',
        'data-kb-durability': durability,
        'data-kb-pending': pending ? 'true' : 'false',
      },
      onClick: command === null ? noop : () => dispatch(command),
    };
  }

  return Object.freeze({
    id: KB_TOGGLE_ID,
    order: KB_TOGGLE_ORDER,
    label: copy.label,
    render,
  });
}

export default createKbToggle;
