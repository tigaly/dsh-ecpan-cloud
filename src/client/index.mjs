import React from 'react';
import { en, NS, translator, zh } from './locales.mjs';
import { TYPERT_REMOTE } from './remote-contribution.mjs';
import { KB_TOGGLE_UNAVAILABLE } from './kb-toggle.mjs';
import {
  createKbPicker,
  kbPickerClearSelection,
  kbPickerSelectAll,
  kbPickerToggleSelection,
} from './kb-picker.mjs';
import { createKbCardViews } from './kb-card.mjs';
import { registerEcpanSpacePage } from './space-page.mjs';
import { unwrapRemote } from './model.mjs';

// `remote.commands` is its own inject entry: the Host's own client plugins list it
// separately (`['inputTriggers','sessions','remote','remote.commands']`), and without it
// Cordis refuses the nested read with "cannot get property remote.commands without inject".
export const inject = ['remote', 'remote.commands', 'slots', 'locale'];
export const BUNDLE = '@tigaly/dsh-ecpan-cloud';

/**
 * The two live slots the knowledge-base surfaces live in.
 *
 * Both were read from the running Client (`cordis_inspect` → `Slots.listSubTree`),
 * not invented:
 * - `conversation.input.left` — kind `list`, scope `session`,
 *   registration `{ id (required), order?, label? }`.
 * - `tool.call.toolview` — kind `keyed`, scope `session`, registration `{ key }`
 *   only, and the key is the **wire** tool name, so `kb_search` / `kb_read` must
 *   match `KB_TOOL_NAMES` (`../kb/tools.mjs:41`). An unclaimed key renders the
 *   generic row; a typo renders nothing at all.
 */
export const KB_TOGGLE_SLOT = 'conversation.input.left';

/**
 * How many times one mount re-reads the switch, and the backoff between tries.
 *
 * The Remote namespace is created by `ctx.remote.$mount()`, which this module runs
 * *after* registering the surfaces, so the first read can race it. Retrying a few
 * times turns a lost race into a slightly later reading instead of a control that is
 * disabled for the rest of the session. Bounded so a genuinely absent Remote cannot
 * leave a timer running for ever.
 */
export const KB_PICKER_READ_ATTEMPTS = 6;
export const KB_PICKER_READ_BACKOFF_MS = 400;

/**
 * How many follow-up reads one popover opening spends on cold space names, and the
 * step between them. The Host warms the name cache on the read path, so the first
 * answer legitimately carries `云盘群组空间 <id>`; these retries turn that into the
 * real name a moment later instead of leaving placeholders on screen.
 */
export const KB_PICKER_NAME_RETRIES = 5;
export const KB_PICKER_NAME_RETRY_MS = 550;
export const KB_TOOLVIEW_SLOT = 'tool.call.toolview';

/** A rendered tool result is JSON; a body is at most ~40KB, so this is generous. */
const MAX_RENDERED_JSON = 262_144;

const h = React.createElement;

const CARD_STYLE = Object.freeze({
  display: 'grid',
  gap: '4px',
  padding: '10px 12px',
  fontSize: '13px',
  lineHeight: '1.5',
});
// The gate caps this Client at 500 (`scripts/check.mjs`), but its regex reads CSS
// declarations — an inline style is invisible to it, so this constant is the one
// weight that has to be right by hand. The Host's own result cards never go above
// a medium title, and "字体不用加粗" is the reason the cap exists.
const CARD_TITLE_STYLE = Object.freeze({ fontWeight: 500 });
const CARD_SUBTITLE_STYLE = Object.freeze({ opacity: 0.75, fontSize: '12px' });
const CARD_ROW_STYLE = Object.freeze({ fontSize: '12px' });
const CARD_MUTED_STYLE = Object.freeze({ opacity: 0.75 });
const CARD_BADGE_STYLE = Object.freeze({ color: 'var(--dsw-alias-state-warn-primary)' });
const CARD_LINE_STYLE = Object.freeze({ fontSize: '12px', opacity: 0.85 });

/**
 * The two strings that belong to the wiring rather than to a card or to the picker:
 * the card and picker modules own their own copy, and duplicating a whole
 * dictionary here would create a second translation surface.
 */
const SHELL_COPY = Object.freeze({
  zh: Object.freeze({
    running: '正在执行…',
    resultUnavailable: '结果暂时无法呈现：这次调用没有携带展示数据。',
  }),
  en: Object.freeze({
    running: 'Running…',
    resultUnavailable: 'The result cannot be shown yet: this call carried no presentation data.',
  }),
});

function localeOf(value) {
  return String(value ?? '').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

/**
 * Register one cell and keep the exact disposer that removes it.
 *
 * `slots.inject(name, factory)` is the documented hop (the shipped panel below uses
 * the same shape): it runs the factory **in the scope of that slot** and hands back
 * its result, which is `slots.register()`'s disposer. A registration that cannot be
 * reversed is refused instead of kept: a zombie cell outlives the plugin and then
 * throws on the next render.
 */
function registerCell(disposers, ctx, slotName, spec, Component) {
  let stopRegister;
  const stopInject = ctx.slots.inject(slotName, () => {
    stopRegister = ctx.slots.register(spec, Component);
    return stopRegister;
  });
  const disposer = typeof stopInject === 'function' ? stopInject : stopRegister;
  if (typeof disposer !== 'function') {
    throw new TypeError(`ecpan-cloud: slots.inject('${slotName}') produced no disposer; refusing an irreversible registration`);
  }
  disposers.push(disposer);
}

/** Release in reverse order; the first failure is rethrown after the rest ran. */
function releaseCells(disposers) {
  let failure;
  for (let index = disposers.length - 1; index >= 0; index -= 1) {
    try {
      disposers[index]();
    } catch (error) {
      if (failure === undefined) failure = error;
    }
  }
  disposers.length = 0;
  if (failure !== undefined) throw failure;
}

/**
 * The presentation meta a tool view may render, from the most authoritative source
 * to the most forgiving one.
 *
 * 1. `block.meta` — the kernel's persisted `output.presentationMeta(args, value)`
 *    (`ToolResultNode.meta`; `ToolOutputDefinition` declares the hook).
 * 2. `block.presentationMeta` — a Host that attaches it to the node itself.
 * 3. the JSON text this plugin's own `KB_OUTPUT.render` emits (`../kb/tools.mjs`) —
 *    the value minus its UI-only fields (`citationId`, `score`, route, icons). That
 *    view never contains the hook's meta, so this fallback can only rebuild the card
 *    from the value itself (a hit list, or a flat `kb_read` body the card already
 *    understands): rows render, links do not, because the token was stripped.
 *
 * The primary path is 1 — the kernel persists the hook's result on the result node as
 * `meta`; `block.presentationMeta` does not exist on a kernel node and is tolerated
 * only so an off-kernel Host cannot blank the card. Returning `undefined` (rather
 * than an empty `{ hits: [] }`) is deliberate — the caller then says "no presentation
 * data", never 「没有命中」.
 *
 * @param {{ block?: object }} props the tool view's owner props
 * @returns {object|undefined}
 */
function presentationMetaOf(props) {
  const block = props?.block;
  if (!isObjectLike(block)) return undefined;
  if (isObjectLike(block.meta)) return block.meta;
  if (isObjectLike(block.presentationMeta)) return block.presentationMeta;
  for (const part of Array.isArray(block.content) ? block.content : []) {
    if (part?.type !== 'text' || typeof part.text !== 'string' || part.text.length > MAX_RENDERED_JSON) continue;
    let value;
    try {
      value = JSON.parse(part.text);
    } catch {
      continue; // a non-JSON text block carries no meta
    }
    if (isObjectLike(value?.presentationMeta)) return value.presentationMeta;
    if (isObjectLike(value) && (Array.isArray(value.hits) || value.document !== undefined)) return value;
  }
  return undefined;
}

/** The dotted service name the cloud Remote mounts under (`remote-contribution.mjs`). */
const CLOUD_REMOTE_NAMESPACE = 'remote.ecpanCloud';

/**
 * The cloud Remote namespace, or `undefined` when it is not mounted.
 *
 * Two reads, cheapest first, and **both** guarded, because this Context only
 * declares `inject = ['remote']`: a Cordis service proxy throws
 * `cannot get property "ecpanCloud" without inject` for a nested service the
 * declaring scope never listed, and that throw would land in the picker's effect —
 * taking the composer down over a status read. `ctx.get(name)` is the
 * inject-free registry lookup (it answers `undefined` while the service is
 * absent), so it is tried first; the plain property read stays as the fallback
 * for a Host that hands the facade in a wrapper rather than a Context.
 *
 * @param {object} ctx the Client context the surfaces were registered on
 * @returns {object|undefined}
 */
function cloudRemoteNamespaceOf(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const provided = ctx.get(CLOUD_REMOTE_NAMESPACE);
      if (isObjectLike(provided)) return provided;
    }
  } catch {
    // A Context that refuses the lookup falls through to the declared property.
  }
  try {
    const nested = ctx?.remote?.ecpanCloud;
    return isObjectLike(nested) ? nested : undefined;
  } catch {
    // An undeclared nested service on the proxy: from here it is simply not mounted.
    return undefined;
  }
}

/**
 * The status row out of one `kbStatus` answer, total by construction.
 *
 * Two shapes are real and both must read:
 * - the Gateway envelope `{ ok: true, value }` / `{ ok: false, error }` the
 *   browser facade answers (`dsh-api-gateway/client` `invoke()`; `model.mjs:362`
 *   `unwrapRemote` is the package's own decoder for it) — note that a failed
 *   Remote method **resolves** this envelope instead of throwing, so a reader
 *   that only catches would report the failure as a reading;
 * - the bare row, which is what an in-process caller (and every test double)
 *   hands over.
 *
 * Anything else — a failed envelope, a non-object, a missing `value` — is
 * `{ unready: true }`, never `{ enabled: false }`.
 *
 * @param {unknown} result whatever `kbStatus()` resolved to
 * @returns {object|Promise<object>} the row, or the degraded one
 */
function kbStatusRowOf(result) {
  if (!isObjectLike(result) || typeof result.ok !== 'boolean') {
    return isObjectLike(result) ? result : { unready: true };
  }
  return Promise.resolve(unwrapRemote(result))
    .then((row) => (isObjectLike(row) ? row : { unready: true }))
    .catch(() => ({ unready: true }));
}

/**
 * Build the `readKbStatus` projection the picker consumes: one call, one reading.
 *
 * Deliberately **not** a cache and **not** state. The picker is a projection of the
 * Session log (`kb-picker.mjs`), so holding the last reading would create a
 * second source of truth that keeps showing "on" after a rejected `/kb` command.
 * Every call therefore resolves the namespace and reads the Remote again — the
 * namespace is resolved per call rather than captured, because these surfaces are
 * registered *before* `$mount()` and the namespace does not exist yet at that
 * point.
 *
 * The projection is total: a missing namespace, a missing method, a throw, a
 * rejection, a failed Gateway envelope and a non-object all answer
 * `{ unready: true }` — the degraded row `kb-picker.mjs` renders as an honestly
 * "unknown" control. It never fabricates `enabled: false` ("off") for a switch
 * nobody managed to read, and it never escalates into the render layer.
 *
 * @param {object} ctx the Client context owning the `remote` service
 * @returns {(sessionId?: string) => Promise<object>} the `{ enabled, durability,
 *   pending, roots, selectedRoots, authorizedRoots, unavailableRoots?, unready? }`
 *   row `../remote.mjs` produces
 */
function createRemoteKbStatusReader(ctx) {
  return function readKbStatus(sessionId) {
    return Promise.resolve()
      .then(() => {
        const cloud = cloudRemoteNamespaceOf(ctx);
        const kbStatus = cloud?.kbStatus;
        if (typeof kbStatus !== 'function') return { unready: true };
        return Promise.resolve(kbStatus.call(cloud, sessionId)).then(kbStatusRowOf);
      })
      .catch(() => ({ unready: true }));
  };
}

/** The code a settled command carries when the Host did not resolve the line at all. */
const KB_COMMAND_UNKNOWN = 'KB_COMMAND_UNKNOWN';

/**
 * Classify what `remote.commands.execute` answered for one `/kb …` line.
 *
 * The method resolves `undefined` when the line does not parse or names an unknown
 * command, `{ commandId, result: { kind, text } }` when a handler settled, and the
 * browser facade wraps either in `{ ok, value }` / `{ ok: false, error }`. Each is
 * a different thing the user must be told differently, so none of them is
 * collapsed into a generic failure here.
 *
 * @param {unknown} answer whatever `execute()` resolved to
 * @returns {{kind: 'success', text: string}|{kind: 'error', text?: string, code?: string}}
 */
export function classifyCommand(answer) {
  if (isObjectLike(answer) && answer.ok === false) {
    // A refused call is not always coded: the Host can reject a command with a plain
    // error ("operation did not take effect"), and reporting only `UNKNOWN` hides the one
    // sentence that says why. Keep the code when there is one, but never drop the message.
    const code = answer.error?.code ?? answer.error?.details?.code;
    const message = typeof answer.error?.message === 'string'
      ? answer.error.message
      : typeof answer.error === 'string' ? answer.error : undefined;
    return {
      kind: 'error',
      code: String(code ?? 'UNKNOWN'),
      detail: message === undefined ? '' : message.slice(0, 200),
    };
  }
  const value = isObjectLike(answer) && answer.ok === true ? answer.value : answer;
  if (value === undefined || value === null) return { kind: 'error', code: KB_COMMAND_UNKNOWN };
  const result = value.result;
  if (result?.kind === 'success') {
    return { kind: 'success', text: typeof result.text === 'string' ? result.text : '' };
  }
  return {
    kind: 'error',
    text: typeof result?.text === 'string' ? result.text : '',
    code: typeof result?.code === 'string' ? result.code : undefined,
  };
}

/** The picker copy for a command that settled without a message of its own. */
function commandFailureText(code, locale) {
  const t = translator(locale);
  if (code === KB_COMMAND_UNKNOWN) return t('kbPickerCommandUnknown');
  if (code === KB_TOGGLE_UNAVAILABLE) return t('kbPickerCommandUnavailable');
  return t('kbPickerCommandFailed', { code: code ?? 'UNKNOWN' });
}

/**
 * The picker's stylesheet.
 *
 * Colour is **only** ever a DSH token (`--dsw-alias-*`) that DSH 0.3.0-rc.2 defines
 * (`scripts/check.mjs` fails the build on a token that release does not have), and
 * the one translucent value is mixed from a token rather than written as a literal.
 * The measurements are the shipped permission/model triggers': a 28px chip, a 13px
 * label, a chevron that rotates when open.
 *
 * The switch is a **value-for-value copy** of the Host's own Switch primitive
 * (`@deepseek-ai/dsh-client-ui-primitives/src/client/Switch.module.css`, identical
 * in 0.3.0-rc.2 and 0.3.0-rc.4): track `border-l3` → `brand-primary`, thumb
 * `switch-thumb` → `label-primary-foreground`, `corner-shape: round` on both so the
 * theme's global superellipse cannot square off the capsule, and the theme's focus
 * ring (`focus-ring-width` / `focus-ring-color` → `state-business-primary`, the blue
 * every DSH control shows on keyboard focus — never `brand-primary`, which is ink).
 * Plugin rules forbid importing Harness Client packages, so the declarations are
 * copied rather than shared, and `test/client/kb-switch-style.test.mjs` is the
 * contract that pins every one of them. Text carries no `font-weight` anywhere.
 *
 * The tokens are written **bare**, exactly as the Host's own Switch writes them. The
 * floor Host (`engines.dsh: ^0.3.0-rc.2`) defines every one of them — `border-l3`,
 * `switch-thumb`, `label-primary-foreground`, `focus-ring-*`, `state-business-primary`
 * — and `scripts/check.mjs` fails the build on a `var(--…)` the rc.2 theme does not
 * define, so a `var(--x, <fallback>)` could only ever make this sheet differ from the
 * original without ever being taken.
 */
const PICKER_STYLES = `
.ecpan-kb{display:inline-flex;align-items:center;min-width:0;font:inherit}
.ecpan-kb *{box-sizing:border-box}
.ecpan-kb__trigger{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:220px;height:28px;padding:0 4px 0 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}

.ecpan-kb__trigger:disabled{cursor:default;opacity:.6}
.ecpan-kb__trigger:focus-visible,.ecpan-kb__row:focus-visible,.ecpan-kb__action:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.ecpan-kb__icon{display:inline-flex;flex:0 0 auto}
.ecpan-kb__icon svg{width:16px;height:16px}
.ecpan-kb__label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ecpan-kb__chevron{display:inline-flex;flex:0 0 auto;transition:transform 120ms ease}
.ecpan-kb__chevron[data-open=true]{transform:rotate(180deg)}
.ecpan-kb__popover{position:fixed;z-index:1100;display:grid;gap:8px;min-width:260px;max-width:min(360px,calc(100vw - 16px));padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 8px 24px color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.ecpan-kb__head{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0}
.ecpan-kb__head-label{min-width:0}
.ecpan-kb__switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;margin:0;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);color:inherit;cursor:pointer}
.ecpan-kb__switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}
.ecpan-kb__switch:disabled{cursor:default;opacity:.5}
.ecpan-kb__switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.ecpan-kb__thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform .12s ease}
.ecpan-kb__switch[aria-checked=false] .ecpan-kb__thumb,.ecpan-kb__switch[aria-checked=mixed] .ecpan-kb__thumb{background:var(--dsw-alias-switch-thumb)}
.ecpan-kb__switch[aria-checked=true] .ecpan-kb__thumb{transform:translateX(16px)}
.ecpan-kb__switch[aria-checked=mixed] .ecpan-kb__thumb{opacity:.6}
.ecpan-kb__list{display:grid;gap:2px;min-width:0;max-height:240px;overflow:auto}
.ecpan-kb__row{display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:6px 8px;border:none;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:1.45;text-align:left;cursor:pointer}
.ecpan-kb__row:disabled,.ecpan-kb__action:disabled{cursor:default;opacity:.55}
.ecpan-kb__box{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:16px;height:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-base)}
.ecpan-kb__row[aria-checked=true] .ecpan-kb__box{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.ecpan-kb__box svg{width:12px;height:12px}
.ecpan-kb__name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ecpan-kb__note{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.ecpan-kb__note[data-tone=error]{color:var(--dsw-alias-state-error-primary)}
.ecpan-kb__note[data-tone=warning]{color:var(--dsw-alias-state-warn-primary)}
.ecpan-kb__footer{display:flex;gap:6px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}
.ecpan-kb__action{flex:1 1 auto;min-height:28px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}
.ecpan-kb__action[data-kind=primary]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.ecpan-kb__sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
@container (max-width:460px){.ecpan-kb__label{display:none}}
@media (hover:hover){.ecpan-kb__trigger:hover:not(:disabled),.ecpan-kb__row:hover:not(:disabled),.ecpan-kb__action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
@media(prefers-reduced-motion:reduce){.ecpan-kb__chevron,.ecpan-kb__thumb{transition:none}}
`;

function icon(paths, extra = {}) {
  return h('svg', {
    width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false,
    ...extra,
  }, ...paths.map((d) => h('path', { key: d, d })));
}

const DatabaseIcon = () => icon([
  'M3 4.2c0-1 2.24-1.8 5-1.8s5 .8 5 1.8-2.24 1.8-5 1.8-5-.8-5-1.8Z',
  'M3 4.2v7.6c0 1 2.24 1.8 5 1.8s5-.8 5-1.8V4.2',
  'M3 8c0 1 2.24 1.8 5 1.8s5-.8 5-1.8',
]);
const ChevronIcon = () => icon(['M4.5 6.5 8 10l3.5-3.5']);
const CheckIcon = () => icon(['M3.5 8.4l2.9 2.9L12.5 5'], { strokeWidth: 1.6 });

/**
 * `react-dom` is a module-table external of the Web shell, and the Node test
 * runtime has neither a DOM nor a `require`. The portal is therefore taken from
 * the bundle's own `require` when there is one, and the popover renders in place
 * when there is none — which is exactly the environment the unit tests run in.
 */
function portalOf() {
  if (typeof require !== 'function') return undefined;
  try {
    const mod = require('react-dom');
    return typeof mod?.createPortal === 'function' ? mod.createPortal : undefined;
  } catch {
    return undefined;
  }
}

const createPortal = portalOf();

/**
 * Register the knowledge-base surfaces: the composer picker (a dropdown of the
 * authorized group spaces with the on/off switch) and the two result cards.
 *
 * Everything here is a projection, never a second source of truth: the picker's
 * only effect is `remote.commands.execute(…, '/kb on|off|spaces …')` (inside
 * `kb-picker.mjs`) and the cards only draw the `presentationMeta` a tool call
 * already produced. The component below keeps **only** UI state — whether the
 * popover is open, the staged ticks, a busy flag and the last command's message —
 * and re-reads `kbStatus` after every settled command, on open, and when the
 * window regains focus.
 *
 * @param {object} ctx the Client context (`slots` is required)
 * @param {object} [options]
 * @param {object} [options.remote] the Client Remote facade; only
 *   `commands.execute` is ever touched (at command time).
 * @param {string} [options.locale] `zh` (default) or `en`.
 * @param {(agentId?: string) => object|Promise<object>} [options.readKbStatus]
 *   optional projection read. Its result is the `{ enabled, durability, pending,
 *   roots, selectedRoots, authorizedRoots, unavailableRoots?, unready? }` row
 *   `../remote.mjs` documents; a throw or a non-object reads as `{ unready: true }`
 *   (unknown), never as "off". Omitted, the control stays unknown and disabled.
 * @param {object|string} [options.agent] the Agent (or Session id) a command runs
 *   for; a mounted control replaces it with the `sessionId` owner prop.
 * @returns {() => void} an idempotent disposer that removes both slots
 */
export function registerKbSurfaces(ctx, {
  remote,
  locale = 'zh',
  readKbStatus,
  agent,
} = {}) {
  if (!isObjectLike(ctx?.slots)
    || typeof ctx.slots.inject !== 'function'
    || typeof ctx.slots.register !== 'function') {
    throw new TypeError('registerKbSurfaces needs ctx.slots with inject() and register()');
  }
  if (readKbStatus !== undefined && typeof readKbStatus !== 'function') {
    throw new TypeError('registerKbSurfaces readKbStatus must be a function when given');
  }

  const copy = SHELL_COPY[localeOf(locale)];
  const t = translator(locale);
  // The Agent a command runs for is resolved **at command time**: the slot prop
  // `sessionId` is only known once the control mounts, and a command must never
  // use an identity that has since changed.
  const agentRef = { current: agent };
  const picker = createKbPicker({ remote, locale, agent, getAgent: () => agentRef.current });
  const { views } = createKbCardViews({ locale });
  const disposers = [];

  /** The composer control: one reading of `kbStatus`, drawn as a dropdown. */
  function KbPicker(props) {
    const sessionId = typeof props?.sessionId === 'string' && props.sessionId ? props.sessionId : undefined;
    const supplied = isObjectLike(props?.kbStatus) ? props.kbStatus : isObjectLike(props?.state) ? props.state : undefined;
    const [observed, setObserved] = React.useState(undefined);
    const [open, setOpen] = React.useState(false);
    const [selection, setSelection] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const [feedback, setFeedback] = React.useState(null);
    const [position, setPosition] = React.useState(null);
    const alive = React.useRef(true);
    /** The one pending name-retry timer, so closing the popover can end the chain. */
    const nameRetryTimer = React.useRef(null);
    /** `open` as the retry callback must see it: a timeout closure would read a stale value. */
    const openNowRef = React.useRef(false);
    const ticket = React.useRef(0);
    const busyRef = React.useRef(false);
    const triggerRef = React.useRef(null);
    const popoverRef = React.useRef(null);
    const popoverId = React.useId();

    React.useEffect(() => {
      alive.current = true;
      return () => {
        alive.current = false;
        if (nameRetryTimer.current !== null) {
          clearTimeout(nameRetryTimer.current);
          nameRetryTimer.current = null;
        }
      };
    }, []);

    React.useEffect(() => {
      if (sessionId !== undefined) agentRef.current = sessionId;
    }, [sessionId]);

    const refresh = React.useCallback(async () => {
      if (sessionId === undefined || typeof readKbStatus !== 'function') {
        setObserved({ unready: true });
        return { unready: true };
      }
      const mine = ++ticket.current;
      try {
        const row = await readKbStatus(sessionId);
        const next = isObjectLike(row) ? row : { unready: true };
        if (alive.current && mine === ticket.current) setObserved(next);
        return next;
      } catch {
        // An unreadable switch is an unknown switch — never a fabricated "off".
        if (alive.current && mine === ticket.current) setObserved({ unready: true });
        return { unready: true };
      }
    }, [sessionId]);

    // The first read can legitimately arrive **before** the Remote namespace exists:
    // `registerKbSurfaces` runs ahead of `ctx.remote.$mount()` in this file, so a
    // picker that mounts early reads `undefined`, records `unready`, and — because the
    // effect only depends on `refresh` — would stay disabled for ever. That is exactly
    // the reported "clicking the control does nothing": the control was disabled, and
    // `kbStatus` was never even called (the Host probe file stayed empty).
    //
    // So an `unready` reading retries a bounded number of times with a short backoff,
    // and stops as soon as a real reading arrives. Bounded on purpose: a Remote that
    // never mounts must not turn into a permanent timer.
    React.useEffect(() => {
      let cancelled = false;
      let attempts = 0;
      const timers = [];
      const attempt = async () => {
        attempts += 1;
        const row = await refresh().catch(() => undefined);
        if (cancelled) return;
        if (isObjectLike(row) && row.unready !== true) return;
        if (attempts >= KB_PICKER_READ_ATTEMPTS) return;
        timers.push(setTimeout(() => { void attempt(); }, KB_PICKER_READ_BACKOFF_MS * attempts));
      };
      void attempt();
      return () => {
        cancelled = true;
        for (const timer of timers) clearTimeout(timer);
      };
    }, [refresh]);

    // A change made elsewhere (a typed `/kb on`, another window) is not pushed to
    // this Client, so the reading is refreshed whenever the window regains focus.
    React.useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
      const onFocus = () => { void refresh(); };
      window.addEventListener('focus', onFocus);
      return () => window.removeEventListener('focus', onFocus);
    }, [refresh]);

    /**
     * Send one command and re-read. `send` is the description's own effect, so the
     * write always travels the `kb-picker.mjs` chain; `applied` runs only after a
     * success and drops the staged ticks, because the fresh reading now carries them.
     */
    const run = React.useCallback(async (send, applied) => {
      if (busyRef.current || typeof send !== 'function') return;
      busyRef.current = true;
      setBusy(true);
      let outcome;
      try {
        outcome = classifyCommand(await send());
        if (!alive.current) return;
        if (outcome.kind === 'success') {
          setFeedback({ tone: 'success', text: outcome.text });
          applied?.();
        } else {
          // The code alone says nothing when the Host refused with an uncoded error, so the
          // localized line keeps the code and the Host's own sentence follows it.
          const base = outcome.text ? outcome.text : commandFailureText(outcome.code, locale);
          setFeedback({ tone: 'error', text: outcome.detail ? `${base} ${outcome.detail}` : base });
          ctx.logger?.warn?.('[ecpan-cloud] the knowledge-base command did not take effect', { code: outcome.code });
        }
        await refresh();
      } catch (error) {
        // A throw from `send()` or a hung `refresh()` used to leave `busy` true for ever,
        // which renders a disabled switch: the control stopped responding with no message.
        const code = String(error?.code ?? 'UNKNOWN');
        // A throw carries the only explanation there is (a TypeError from the Remote, a
        // rejected promise): dropping it leaves the user with a bare UNKNOWN.
        const detail = typeof error?.message === 'string' ? error.message.slice(0, 200) : '';
        if (alive.current) {
          const base = commandFailureText(code, locale);
          setFeedback({ tone: 'error', text: detail === '' ? base : `${base} ${detail}` });
        }
        // A thrown command is the same refusal as an error envelope: it must be recorded,
        // otherwise a switch that threw leaves no trace anywhere.
        ctx.logger?.warn?.('[ecpan-cloud] the knowledge-base command did not take effect', { code });
      } finally {
        busyRef.current = false;
        if (alive.current) setBusy(false);
      }
    }, [refresh]);

    const openPopover = React.useCallback(() => {
      setOpen(true);
      openNowRef.current = true;
      setSelection(null);
      setFeedback(null);
      setPosition(null);
      // Opening is the moment a user is about to act on the scope, so it is also
      // the moment to make sure the rows are not a stale list from minutes ago.
      void refresh();
      // A cold space-name cache answers `云盘群组空间 <id>` on the first read and fills in
      // the real names a moment later (the Host warms it on the read path, and the lookup
      // is a provider call). Without this follow-up the popover would keep showing placeholders
      // until something else happened to re-read. Bounded: `KB_PICKER_NAME_RETRIES`
      // tries, then whatever we have.
      const placeholdersIn = (row) => (Array.isArray(row?.authorizedRoots) && row.authorizedRoots.some(
        (root) => typeof root?.title === 'string' && /^云盘群组空间\s+\S+$/u.test(root.title),
      ));
      const retry = (attempt) => {
        if (attempt > KB_PICKER_NAME_RETRIES) return;
        // Tracked so closing the popover can end the chain. Its only purpose was to fill
        // this popover; left running it kept reading after close, and reopening inside the
        // window stacked a second chain on top of it.
        nameRetryTimer.current = setTimeout(() => {
          nameRetryTimer.current = null;
          if (!alive.current || openNowRef.current !== true) return;
          void refresh().then((row) => {
            if (alive.current && openNowRef.current === true && placeholdersIn(row)) retry(attempt + 1);
          });
        }, KB_PICKER_NAME_RETRY_MS * attempt);
      };
      void refresh().then((row) => { if (placeholdersIn(row)) retry(1); });
    }, [refresh]);

    const closePopover = React.useCallback((returnFocus) => {
      if (nameRetryTimer.current !== null) {
        clearTimeout(nameRetryTimer.current);
        nameRetryTimer.current = null;
      }
      openNowRef.current = false;
      setOpen(false);
      setSelection(null);
      setPosition(null);
      if (returnFocus === true) {
        try { triggerRef.current?.focus?.(); } catch { /* a detached trigger cannot take focus */ }
      }
    }, []);

    const state = isObjectLike(supplied) ? supplied : observed;
    const description = picker.render(state, { open, selection, busy, feedback });
    const { button, popover } = description;

    // Placement: above the trigger when the composer sits at the bottom (the docked
    // composer is the common case), below when there is more room there, clamped to
    // the viewport so a narrow window never pushes a row off-screen.
    const place = React.useCallback(() => {
      const trigger = triggerRef.current;
      const node = popoverRef.current;
      if (!trigger || !node || typeof window === 'undefined' || typeof trigger.getBoundingClientRect !== 'function') return;
      const anchor = trigger.getBoundingClientRect();
      const width = node.offsetWidth ?? 0;
      const height = node.offsetHeight ?? 0;
      const margin = 8;
      const gap = 6;
      const viewportWidth = window.innerWidth ?? 0;
      const viewportHeight = window.innerHeight ?? 0;
      const above = anchor.top - margin;
      const below = viewportHeight - anchor.bottom - margin;
      const openAbove = above >= height || above >= below;
      const rawTop = openAbove ? anchor.top - gap - height : anchor.bottom + gap;
      const top = Math.max(margin, Math.min(rawTop, viewportHeight - margin - height));
      const left = Math.max(margin, Math.min(anchor.left, viewportWidth - margin - width));
      setPosition((current) => (current !== null && current.top === top && current.left === left
        ? current
        : { top, left }));
    }, []);

    React.useLayoutEffect(() => {
      if (!open) return undefined;
      place();
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
      window.addEventListener('resize', place);
      window.addEventListener('scroll', place, true);
      return () => {
        window.removeEventListener('resize', place);
        window.removeEventListener('scroll', place, true);
      };
    }, [open, place, popover.rows.length, popover.dirty, busy, feedback]);

    // Focus enters the list when the popover opens: the first row, or the switch
    // when there is no row. The list is where the choice is made, so a stray
    // Space/Enter must not land on the switch instead.
    React.useEffect(() => {
      if (!open) return;
      const node = popoverRef.current;
      if (!node || typeof document === 'undefined') return;
      const target = node.querySelector?.('[data-kb-row]:not(:disabled)')
        ?? node.querySelector?.('[data-kb-switch]:not(:disabled)')
        ?? node.querySelector?.('button:not(:disabled)');
      try { target?.focus?.({ preventScroll: true }); } catch { /* a headless renderer has nothing to focus */ }
    }, [open]);

    // Dismissal: a pointer press outside, Escape, or focus leaving for something
    // that is neither the popover nor its trigger.
    React.useEffect(() => {
      if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
      const inside = (target) => {
        if (target === null || typeof target !== 'object') return false;
        const inPopover = typeof popoverRef.current?.contains === 'function' && popoverRef.current.contains(target);
        const inTrigger = typeof triggerRef.current?.contains === 'function' && triggerRef.current.contains(target);
        return inPopover || inTrigger;
      };
      const onPointerDown = (event) => { if (!inside(event.target)) closePopover(false); };
      const onKeyDown = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
      };
      const onFocusIn = (event) => { if (!inside(event.target)) closePopover(false); };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('focusin', onFocusIn, true);
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('focusin', onFocusIn, true);
      };
    }, [open, closePopover]);

    /**
     * Popover keys. Every control is a native button, so Tab, Space and Enter work
     * without help; what this adds is Escape, Arrow/Home/End walking, and a soft
     * wrap — Tab past the last control and Shift+Tab before the first close the
     * popover and return focus to the trigger, so the keyboard never leaves the
     * composer through the end of the document (where the portal renders).
     */
    const onPopoverKeyDown = (event) => {
      const node = popoverRef.current;
      if (!node || typeof node.querySelectorAll !== 'function') return;
      const items = [...node.querySelectorAll('button:not(:disabled)')];
      const active = typeof document === 'undefined' ? null : document.activeElement;
      const index = items.indexOf(active);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length === 0) return;
        const next = index === -1
          ? (event.key === 'ArrowDown' ? 0 : items.length - 1)
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[next]?.focus?.();
        return;
      }
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        (event.key === 'Home' ? items[0] : items[items.length - 1])?.focus?.();
        return;
      }
      if (event.key === 'Tab') {
        const last = items.length - 1;
        if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === last)) {
          event.preventDefault();
          closePopover(true);
        }
      }
    };

    const popoverNode = !open ? null : h('div', {
      ref: popoverRef,
      id: popoverId,
      role: 'dialog',
      'aria-label': t('kbPickerPopoverLabel'),
      className: 'ecpan-kb__popover',
      'data-kb-popover': 'true',
      style: position === null
        ? { top: -9999, left: -9999, visibility: 'hidden' }
        : { top: position.top, left: position.left },
      onKeyDown: onPopoverKeyDown,
    },
    h('div', { className: 'ecpan-kb__head' },
      h('span', { className: 'ecpan-kb__head-label' }, t('kbPickerSwitchLabel')),
      h('button', {
        type: 'button',
        role: 'switch',
        className: 'ecpan-kb__switch',
        'aria-checked': popover.switch.checked,
        'aria-label': t('kbPickerSwitchLabel'),
        title: popover.switch.title,
        disabled: popover.switch.disabled,
        'data-kb-switch': 'true',
        onClick: () => { void run(popover.switch.onClick); },
      }, h('span', { className: 'ecpan-kb__thumb' }))),
    h('div', { className: 'ecpan-kb__list', role: 'group', 'aria-label': popover.listLabel },
      popover.rows.map((row) => h('button', {
        key: row.rootId,
        type: 'button',
        role: 'checkbox',
        'aria-checked': row.checked,
        disabled: row.disabled,
        title: `${row.title} · ${row.rootId}`,
        className: 'ecpan-kb__row',
        'data-kb-row': row.rootId,
        'data-kb-checked': row.checked ? 'true' : 'false',
        onClick: () => setSelection((current) => kbPickerToggleSelection(state, current, row.rootId)),
      },
      h('span', { className: 'ecpan-kb__box', 'aria-hidden': true }, row.checked ? h(CheckIcon) : null),
      h('span', { className: 'ecpan-kb__name' }, row.title)))),
    popover.rows.length === 0 && description.status !== 'unknown'
      ? h('p', { className: 'ecpan-kb__note', role: 'status' }, t('kbPickerEmpty'))
      : null,
    popover.notes.map((note, index) => h('p', {
      key: `note-${index}`,
      className: 'ecpan-kb__note',
      'data-tone': note.tone,
      'data-kb-note': note.tone,
      role: note.tone === 'error' ? 'alert' : 'status',
    }, note.text)),
    h('div', { className: 'ecpan-kb__footer' },
      h('button', {
        type: 'button',
        className: 'ecpan-kb__action',
        'data-kb-action': 'all',
        disabled: popover.footer.selectAll.disabled,
        onClick: () => setSelection(kbPickerSelectAll(state)),
      }, popover.footer.selectAll.label),
      h('button', {
        type: 'button',
        className: 'ecpan-kb__action',
        'data-kb-action': 'clear',
        disabled: popover.footer.clear.disabled,
        onClick: () => setSelection(kbPickerClearSelection()),
      }, popover.footer.clear.label),
      h('button', {
        type: 'button',
        className: 'ecpan-kb__action',
        'data-kind': 'primary',
        'data-kb-action': 'apply',
        disabled: popover.footer.apply.disabled,
        onClick: () => { void run(popover.footer.apply.onClick, () => setSelection(null)); },
      }, popover.footer.apply.label)));

    return h('span', {
      className: 'ecpan-kb',
      'data-kb-toggle': description.id,
      ...description.attrs,
      'data-kb-open': open ? 'true' : 'false',
      'data-kb-busy': busy ? 'true' : 'false',
      'data-kb-dirty': popover.dirty ? 'true' : 'false',
    },
    h('style', null, PICKER_STYLES),
    h('button', {
      ref: triggerRef,
      type: 'button',
      className: 'ecpan-kb__trigger',
      'aria-haspopup': 'dialog',
      'aria-expanded': open,
      'aria-controls': open ? popoverId : undefined,
      title: button.title,
      disabled: button.disabled,
      'data-kb-trigger': 'true',
      // A disabled trigger has no click in a real DOM, and the guard keeps that
      // true for a programmatic activation too.
      onClick: () => { if (button.disabled) return; if (open) closePopover(false); else openPopover(); },
      onKeyDown: (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        if (button.disabled) return;
        if (!open) openPopover();
      },
    },
    h('span', { className: 'ecpan-kb__icon' }, h(DatabaseIcon)),
    h('span', { className: 'ecpan-kb__label' }, button.text),
    h('span', { className: 'ecpan-kb__chevron', 'data-open': open ? 'true' : 'false' }, h(ChevronIcon))),
    h('span', { className: 'ecpan-kb__sr', role: 'status', 'aria-live': 'polite' }, feedback?.text ?? ''),
    popoverNode === null
      ? null
      : (createPortal && typeof document !== 'undefined' ? createPortal(popoverNode, document.body) : popoverNode));
  }

  /**
   * One keyed tool view. It draws the card description and nothing else; when a
   * call carries no presentation data it says so instead of rendering an empty
   * result, which would read as "no matches".
   */
  function cardViewFor(view) {
    return function KbCardView(props) {
      // Only the `result` phase carries a result node; `preparing`/`start` are a
      // call in flight, and telling the user "no presentation data" mid-flight would
      // describe a completed call that does not exist yet.
      const phase = props?.phase;
      if (phase !== undefined && phase !== 'result') {
        return h('div', {
          'data-kb-card': view.key,
          'data-kb-card-state': 'running',
          style: CARD_STYLE,
        }, copy.running);
      }
      const meta = presentationMetaOf(props);
      if (meta === undefined) {
        return h('div', {
          'data-kb-card': view.key,
          'data-kb-card-state': 'unavailable',
          style: CARD_STYLE,
        }, copy.resultUnavailable);
      }
      const card = view.render(meta);
      return h('div', {
        'data-kb-card': card.key,
        'data-kb-coverage': card.coverage === null ? 'not-applicable' : String(card.coverage.complete),
        'data-kb-document': card.document === true ? 'true' : 'false',
        'data-kb-truncated': card.truncated === true ? 'true' : 'false',
        style: CARD_STYLE,
      },
      h('div', { style: CARD_TITLE_STYLE }, card.title),
      h('div', { style: CARD_SUBTITLE_STYLE }, card.subtitle),
      ...card.rows.map((row) => h('div', { key: `row-${row.index}`, style: CARD_ROW_STYLE },
        row.href === undefined
          ? h('span', null, row.label)
          // The open route is auth-required and re-verifies the Grant on every
          // click (`../kb/open.mjs:4-22`); a new tab keeps the conversation alive.
          : h('a', { href: row.href, target: '_blank', rel: 'noreferrer' }, row.label),
        row.secondary === undefined ? null : h('span', { style: CARD_MUTED_STYLE }, ` · ${row.secondary}`),
        row.badge === undefined ? null : h('span', { style: CARD_BADGE_STYLE }, ` · ${row.badge}`),
      )),
      ...card.lines.map((line, index) => h('div', { key: `line-${index}`, style: CARD_LINE_STYLE }, line)),
      );
    };
  }

  try {
    registerCell(disposers, ctx, KB_TOGGLE_SLOT, {
      name: KB_TOGGLE_SLOT,
      id: picker.id,
      order: picker.order,
      label: picker.label,
    }, KbPicker);
    for (const view of views) {
      registerCell(disposers, ctx, KB_TOOLVIEW_SLOT, {
        name: KB_TOOLVIEW_SLOT,
        key: view.key,
      }, cardViewFor(view));
    }
  } catch (error) {
    try {
      releaseCells(disposers);
    } catch {
      // The registration failure is the one worth reporting.
    }
    throw error;
  }

  let disposed = false;
  return function disposeKbSurfaces() {
    // Idempotent on purpose: a Cordis effect may dispose more than once (a reload
    // disposes, then the plugin's teardown disposes again), and a second run must
    // not throw from a cell that is already gone.
    if (disposed) return;
    disposed = true;
    releaseCells(disposers);
  };
}

/**
 * Whether this Context is a real Client one — one that can be asked about a
 * service before the plugin providing it starts (`ctx.get`).
 *
 * The Cloud Space navigation entry needs `layout`: it registers into `main` and
 * `sidebar.panellist`, both declared by that plugin. This package cannot list
 * `layout` in the module's own `inject` (a headless Client would then never start
 * at all), so the entry is registered from inside `ctx.inject(['layout'], …)` —
 * the shape the shipped `dsh-workbench` entry uses. That call is only meaningful
 * on a Context: a bare object can neither be asked about the service nor own the
 * fiber, and its slots must not be touched.
 */
function canAwaitLayout(ctx) {
  return ctx !== null && typeof ctx === 'object'
    && typeof ctx.get === 'function'
    && typeof ctx.inject === 'function';
}

/**
 * Register the Cloud Space page — the one place this plugin's settings live —
 * and return one disposer.
 *
 * The entry is registered on the plugin's own Context (`entryCtx`): the row
 * exists whether or not the cloud Remote mounted, and it never depends on the
 * nested service. A Client whose slot contract is not the one the entry expects
 * costs the sidebar row and the page, and that is refused at `info` rather than
 * thrown: an unrenderable page must not take the knowledge-base surfaces down
 * with it.
 */
function registerManagementSurfaces(entryCtx, remote, mounted) {
  const disposers = [];
  if (canAwaitLayout(entryCtx)) {
    try {
      disposers.push(registerEcpanSpacePage(entryCtx, { remote, mounted }));
    } catch (error) {
      entryCtx.logger?.info?.('[ecpan-cloud] the Cloud Space navigation entry is unavailable in this Client', error);
    }
  }
  return () => releaseCells(disposers);
}

/** Register the management panel without making a missing Remote fatal. */
export async function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ecpan-cloud-ui: dictionaries');

  // The knowledge-base surfaces are independent of the cloud Remote: a switch that
  // cannot be read renders as "unknown" and the cards render what a call produced.
  // A failure here must not cost the panel, and the panel must not cost these.
  //
  // This is deliberately **not** a warning: `slots.inject()` waits for the slot's
  // declaration, so a slot that is absent at load time is normal (its owner plugin
  // may load later, or this Client may ship without a composer at all), and the
  // Remote mount — the one thing that changes what the user can do — is the event a
  // warning is for. `remote.mjs`'s degraded-panel case asserts exactly one warning.
  try {
    // `readKbStatus` is what turns the control from a permanent "unknown" into a
    // reading: without it the mount effect in `KbPicker` bails out (`typeof
    // readKbStatus !== 'function'`), `observed` stays `undefined`, and the control
    // renders unknown + disabled for ever. The reader resolves the namespace
    // lazily, so registering before `$mount()` below is still correct.
    const disposeKb = registerKbSurfaces(ctx, {
      remote: ctx.remote,
      readKbStatus: createRemoteKbStatusReader(ctx),
    });
    ctx.effect(() => disposeKb, 'ecpan-cloud-ui: knowledge-base surfaces');
  } catch (error) {
    ctx.logger?.info?.('[ecpan-cloud] the knowledge-base surfaces are unavailable in this Client', error);
  }

  try {
    const dispose = await ctx.remote.$mount(TYPERT_REMOTE);
    ctx.effect(() => dispose, 'ecpan-cloud-ui: remote');
    let registered = false;
    // $mount creates remote.ecpanCloud, but this Context only declares `remote`.
    // Read the new nested service from a Context that explicitly injects it;
    // otherwise Cordis throws "cannot get property ... without inject" the moment
    // the page reads the namespace it was handed.
    await ctx.inject(['remote.ecpanCloud'], (scoped) => {
      const cloud = scoped.get('remote.ecpanCloud');
      if (!cloud || typeof cloud !== 'object') return;
      const dispose = registerManagementSurfaces(ctx, { ecpanCloud: cloud }, true);
      ctx.effect(() => dispose, 'ecpan-cloud-ui: management surfaces');
      registered = true;
    });
    if (registered) return;
  } catch (error) {
    ctx.logger?.warn?.('[ecpan-cloud] Remote mount failed; the page will show an unavailable notice', error);
  }

  const dispose = registerManagementSurfaces(ctx, {}, false);
  ctx.effect(() => dispose, 'ecpan-cloud-ui: management surfaces');
}

export { EcpanCloudPanel } from './panel.mjs';
export { en, NS, zh, translator } from './locales.mjs';
export { TYPERT_REMOTE } from './remote-contribution.mjs';
export * from './model.mjs';
