/**
 * The knowledge-base picker for `conversation.input.left`, expressed as a **pure
 * render description**: a dropdown button that opens a popover with the on/off
 * switch, the multi-select list of authorized group spaces, and the
 * select-all / clear / apply row.
 *
 * Why a description and not a component: the contract that made the old pill
 * trustworthy is that a click is a *command* — the same `/kb …` string a user
 * types — and never a local write. The switch and the selected roots are a
 * projection of the Session log (`kbStatus`), so a component that kept its own
 * copy of "on" or "which spaces" would become a second source of truth and would
 * keep showing an old value after a rejected or failed command. A description
 * object makes the wrong design unrepresentable: `render()` can only read the
 * state it is handed, and the only effects it can produce are
 * `remote.commands.execute(agent, '/kb …')`.
 *
 * Consequences that are deliberate:
 * - This file holds **no module state**. Two `render()` calls with the same
 *   arguments return equal values; the staged ticks of the popover are an
 *   *argument* (`ui.selection`), never a field.
 * - It never imports React and never touches `document`, `window` or `fetch`, so
 *   it is unit-testable in plain Node.
 * - `enabled: 'unknown'` and an unreadable scope are *readings*, not errors to
 *   swallow: `unready` wins over any `enabled` value, the whole control is
 *   disabled, and the title says why. Declaring a switch "off" that was never
 *   read is worse than admitting it is unknown.
 * - The button text never reports the staged ticks. It reports the committed
 *   `kbStatus` reading; the popover is the only place a pending change is shown.
 */

import { KB_TOGGLE_ID, KB_TOGGLE_ORDER, createKbCommandDispatcher, createKbToggle, kbToggleCommand } from './kb-toggle.mjs';
import { translator } from './locales.mjs';

/** The Host's root-id shape (`src/kb/state.mjs` `ROOT_ID`): one token, no wildcard. */
export const KB_ROOT_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u;

/** The Host's ceiling on one `/kb spaces` selection (`src/kb/state.mjs`). */
export const KB_SPACES_MAX = 64;

/** The line that clears the scope: search every authorized root again. */
export const KB_SPACES_ALL_COMMAND = '/kb spaces all';

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function rootIdsOf(value) {
  const ids = [];
  const seen = new Set();
  for (const raw of Array.isArray(value) ? value : []) {
    if (typeof raw !== 'string' || !KB_ROOT_ID.test(raw) || seen.has(raw)) continue;
    seen.add(raw);
    ids.push(raw);
  }
  return ids;
}

/**
 * Project `authorizedRoots` to the rows the picker draws, in the Host's order.
 *
 * A malformed row is dropped rather than failing the whole list: this is a
 * *selection* list, and one unusable entry must not cost the user the ability to
 * see (and narrow) the rest. The order is the Host's, not a second sort — "picker
 * order" is the Host's decision, and re-sorting here would make the same Session
 * render differently in two Clients.
 *
 * @param {unknown} value `state.authorizedRoots`
 * @returns {ReadonlyArray<{rootId: string, title: string}>}
 */
export function normalizeKbRoots(value) {
  const rows = [];
  const seen = new Set();
  for (const raw of Array.isArray(value) ? value : []) {
    if (!isObjectLike(raw)) continue;
    const rootId = typeof raw.rootId === 'string' ? raw.rootId.trim() : '';
    if (!KB_ROOT_ID.test(rootId) || seen.has(rootId)) continue;
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    seen.add(rootId);
    rows.push(Object.freeze({ rootId, title: title === '' ? rootId : title }));
  }
  return Object.freeze(rows);
}

/**
 * Read one `kbStatus` row as a scope.
 *
 * Four readings are kept apart, because collapsing any two of them makes the
 * picker claim something the Host never said:
 * - `unknown` — the switch itself could not be read. No row is shown and nothing
 *   is writable.
 * - `unsupported` — the switch is readable but carries no `selectedRoots` array,
 *   which is what a Host without `/kb spaces` answers. Such a Host searches
 *   **every** authorized root, so the rows read as selected and locked.
 * - `all` — an empty `selectedRoots`: no narrowing; every authorized root is
 *   searched, and a root authorized later joins automatically.
 * - `explicit` — a non-empty choice, intersected with what is authorized now. The
 *   part of it that is no longer authorized is reported as `stale`, never
 *   silently re-added.
 *
 * @param {object} [state] a `kbStatus` row, or `undefined` when unread
 * @returns {Readonly<{mode: string, known: boolean, writable: boolean,
 *   authorized: ReadonlyArray<{rootId: string, title: string}>,
 *   selected: readonly string[], stale: readonly string[]}>}
 */
export function kbPickerScope(state) {
  const known = isObjectLike(state) && state.unready !== true && typeof state.enabled === 'boolean';
  const authorized = normalizeKbRoots(known ? state.authorizedRoots : undefined);
  const authorizedIds = authorized.map((row) => row.rootId);
  const authorizedSet = new Set(authorizedIds);

  let mode = 'unknown';
  let explicit = [];
  if (known && !Array.isArray(state.selectedRoots)) {
    mode = 'unsupported';
  } else if (known) {
    explicit = rootIdsOf(state.selectedRoots);
    mode = explicit.length === 0 ? 'all' : 'explicit';
  }

  const selected = mode === 'all' || mode === 'unsupported'
    ? [...authorizedIds]
    : mode === 'explicit'
      ? authorizedIds.filter((id) => explicit.includes(id))
      : [];
  const stale = mode !== 'explicit'
    ? []
    : rootIdsOf(Array.isArray(state.unavailableRoots) ? state.unavailableRoots : explicit)
      .filter((id) => !authorizedSet.has(id));

  return Object.freeze({
    mode,
    known,
    writable: mode === 'all' || mode === 'explicit',
    authorized,
    selected: Object.freeze(selected),
    stale: Object.freeze(stale),
  });
}

/** The staged ticks to draw: the caller's, kept inside the authorized set and in its order. */
function draftOf(scope, selection) {
  if (selection === undefined || selection === null) return scope.selected;
  const wanted = new Set(rootIdsOf(selection));
  return scope.authorized.map((row) => row.rootId).filter((id) => wanted.has(id));
}

/**
 * The `/kb spaces …` line that writes exactly `selection`.
 *
 * Ticking every authorized root is written as `all`, not as the list: the two look
 * identical now and differ later, when a root is authorized — `all` keeps "every
 * authorized space" true without a second write the user did not make.
 *
 * @param {object} state a `kbStatus` row
 * @param {readonly string[]} selection the roots that must stay selected
 * @returns {string|null} the command line, or `null` when the scope is not
 *   writable, the selection is empty, or it is larger than the Host accepts
 */
export function kbPickerApplyCommand(state, selection) {
  const scope = kbPickerScope(state);
  if (!scope.writable) return null;
  const ids = draftOf(scope, selection);
  if (ids.length === 0 || ids.length > KB_SPACES_MAX) return null;
  if (ids.length === scope.authorized.length) return KB_SPACES_ALL_COMMAND;
  return `/kb spaces ${[...ids].sort().join(',')}`;
}

/** The staged ticks after activating one row; an unauthorized id changes nothing. */
export function kbPickerToggleSelection(state, selection, rootId) {
  const scope = kbPickerScope(state);
  const current = draftOf(scope, selection);
  if (!scope.authorized.some((row) => row.rootId === rootId)) return current;
  const wanted = new Set(current);
  if (wanted.has(rootId)) wanted.delete(rootId);
  else wanted.add(rootId);
  return scope.authorized.map((row) => row.rootId).filter((id) => wanted.has(id));
}

/** The staged ticks after 「全选」: every authorized root. */
export function kbPickerSelectAll(state) {
  return kbPickerScope(state).authorized.map((row) => row.rootId);
}

/** The staged ticks after 「清空」: none. Applying that is refused; the switch is how the base is turned off. */
export function kbPickerClearSelection() {
  return Object.freeze([]);
}

/**
 * Build the picker descriptor.
 *
 * @param {object} [options]
 * @param {object} [options.remote] the Client Remote facade; only
 *   `commands.execute` is ever touched, and only inside a command.
 * @param {string} [options.locale] `zh` (default) or `en`.
 * @param {object} [options.agent] the Agent a command runs for.
 * @param {() => object} [options.getAgent] late agent lookup, for a Host that
 *   re-renders across Agents.
 * @returns {{ id: string, order: number, label: string, render: Function }}
 */
export function createKbPicker({ remote, locale = 'zh', agent, getAgent } = {}) {
  const toggle = createKbToggle({ remote, locale, agent, getAgent });
  const dispatch = createKbCommandDispatcher({ remote, agent, getAgent });
  const t = translator(locale);

  /**
   * Render one reading.
   *
   * @param {object} [rawState] the `kbStatus` row (`{ enabled, durability, pending,
   *   selectedRoots, authorizedRoots, unavailableRoots?, unready? }`)
   * @param {object} [ui] pure UI state: `{ open, selection, busy, feedback }`.
   *   `selection` is the staged tick list; `undefined`/`null` means "none staged",
   *   and the rows then show the committed reading.
   */
  function render(rawState, ui = {}) {
    const state = isObjectLike(rawState) ? rawState : undefined;
    const sw = toggle.render(state);
    const scope = kbPickerScope(state);
    const open = ui.open === true;
    const busy = ui.busy === true;
    const draft = draftOf(scope, ui.selection);
    const dirty = draft.length !== scope.selected.length
      || draft.some((id, index) => id !== scope.selected[index]);
    const applyCommand = dirty && !busy ? kbPickerApplyCommand(state, draft) : null;
    const checked = sw.status === 'on' ? true : sw.status === 'off' ? false : 'mixed';
    const switchCommand = kbToggleCommand(state?.enabled);

    // The button reports the committed reading only. An unknown switch keeps the
    // bare label — never 「关」 — and the title says why it cannot be opened.
    const scoped = sw.status === 'on' && scope.mode === 'explicit';
    const text = scoped ? t('kbPickerScoped', { count: scope.selected.length }) : t('kbPickerLabel');

    const notes = [];
    if (!scope.known) notes.push({ tone: 'warning', text: t('kbPickerUnknown') });
    if (scope.mode === 'unsupported') notes.push({ tone: 'warning', text: t('kbPickerUnsupported') });
    if (scope.stale.length > 0) notes.push({ tone: 'warning', text: t('kbPickerStale', { count: scope.stale.length }) });
    if (scope.writable && draft.length === 0) notes.push({ tone: 'info', text: t('kbPickerEmptySelection') });
    else if (dirty) notes.push({ tone: 'info', text: t('kbPickerDirty') });
    const feedback = isObjectLike(ui.feedback) && typeof ui.feedback.text === 'string' && ui.feedback.text !== ''
      ? ui.feedback
      : null;
    if (feedback !== null) notes.push({ tone: feedback.tone === 'error' ? 'error' : 'info', text: feedback.text });

    return {
      id: toggle.id,
      order: toggle.order,
      label: toggle.label,
      status: sw.status,
      attrs: {
        'data-kb-status': sw.status,
        'data-kb-unready': sw.attrs['data-kb-unready'],
        'data-kb-durability': sw.attrs['data-kb-durability'],
        'data-kb-pending': sw.attrs['data-kb-pending'],
        'data-kb-scope': scope.mode,
      },
      button: {
        text,
        title: scope.known ? t('kbPickerButtonTitle') : sw.title,
        disabled: sw.disabled,
      },
      popover: {
        open,
        switch: {
          checked,
          disabled: sw.disabled || busy,
          title: sw.title,
          command: switchCommand,
          onClick: sw.disabled || busy || switchCommand === null ? undefined : sw.onClick,
          attrs: sw.attrs,
        },
        listLabel: t('kbPickerListLabel'),
        rows: scope.authorized.map((row) => Object.freeze({
          rootId: row.rootId,
          title: row.title,
          checked: draft.includes(row.rootId),
          disabled: !scope.writable || busy,
        })),
        notes,
        footer: {
          selectAll: {
            label: t('kbPickerSelectAll'),
            disabled: !scope.writable || busy || draft.length === scope.authorized.length,
          },
          clear: {
            label: t('kbPickerClear'),
            disabled: !scope.writable || busy || draft.length === 0,
          },
          apply: {
            label: busy ? t('kbPickerApplying') : t('kbPickerApply'),
            disabled: applyCommand === null,
            command: applyCommand,
            onClick: applyCommand === null ? undefined : () => dispatch(applyCommand),
          },
        },
        draft,
        dirty,
      },
    };
  }

  return Object.freeze({
    id: KB_TOGGLE_ID,
    order: KB_TOGGLE_ORDER,
    label: toggle.label,
    render,
  });
}

export default createKbPicker;
