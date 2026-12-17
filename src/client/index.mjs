import React from 'react';
import { EcpanCloudPanel } from './panel.mjs';
import { en, NS, zh } from './locales.mjs';
import { TYPERT_REMOTE } from './remote-contribution.mjs';
import { createKbToggle } from './kb-toggle.mjs';
import { createKbCardViews } from './kb-card.mjs';
import { registerEcpanSpacePage } from './space-page.mjs';

export const inject = ['remote', 'slots', 'locale'];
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
export const KB_TOOLVIEW_SLOT = 'tool.call.toolview';

/** A rendered tool result is JSON; a body is at most ~40KB, so this is generous. */
const MAX_RENDERED_JSON = 262_144;

const h = React.createElement;

const PILL_STYLE = Object.freeze({
  display: 'inline-flex',
  alignItems: 'center',
  minHeight: '28px',
  padding: '2px 10px',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: '999px',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: '12px',
  cursor: 'pointer',
});

const CARD_STYLE = Object.freeze({
  display: 'grid',
  gap: '4px',
  padding: '10px 12px',
  fontSize: '13px',
  lineHeight: '1.5',
});
const CARD_TITLE_STYLE = Object.freeze({ fontWeight: 650 });
const CARD_SUBTITLE_STYLE = Object.freeze({ opacity: 0.75, fontSize: '12px' });
const CARD_ROW_STYLE = Object.freeze({ fontSize: '12px' });
const CARD_MUTED_STYLE = Object.freeze({ opacity: 0.75 });
const CARD_BADGE_STYLE = Object.freeze({ color: 'var(--dsw-alias-state-warn-primary)' });
const CARD_LINE_STYLE = Object.freeze({ fontSize: '12px', opacity: 0.85 });

/**
 * The two strings that belong to the wiring rather than to a card or a pill: the
 * card modules own their own copy, and duplicating a whole dictionary here would
 * create a second translation surface.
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

/**
 * Register the knowledge-base surfaces: the switch pill and the two result cards.
 *
 * Everything here is a projection, never a second source of truth: the pill's only
 * effect is `remote.commands.execute(…, '/kb on|off')` (inside `kb-toggle.mjs`) and
 * the cards only draw the `presentationMeta` a tool call already produced.
 *
 * @param {object} ctx the Client context (`slots` is required)
 * @param {object} [options]
 * @param {object} [options.remote] the Client Remote facade; only
 *   `commands.execute` is ever touched (at click time).
 * @param {string} [options.locale] `zh` (default) or `en`.
 * @param {(agentId?: string) => object|Promise<object>} [options.readKbStatus]
 *   optional projection read. Its result is the `{ enabled, durability, pending,
 *   roots, unready? }` row `../remote.mjs` documents; a throw or a non-object reads
 *   as `{ unready: true }` (unknown), never as "off". Omitted, the pill reads "?".
 * @param {object|string} [options.agent] the Agent (or Session id) a click runs for;
 *   a mounted pill replaces it with the `sessionId` owner prop.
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
  // The Agent a click runs for is resolved **at click time**: the slot prop
  // `sessionId` is only known once the pill mounts, and a click must never use an
  // identity that has since changed.
  const agentRef = { current: agent };
  const toggle = createKbToggle({ remote, locale, getAgent: () => agentRef.current });
  const { views } = createKbCardViews({ locale });
  const disposers = [];

  /** The pill: renders one reading of the switch, and a click is one `/kb` command. */
  function KbPill(props) {
    const sessionId = typeof props?.sessionId === 'string' && props.sessionId ? props.sessionId : undefined;
    const supplied = props?.kbStatus ?? props?.state;
    const [observed, setObserved] = React.useState(undefined);

    React.useEffect(() => {
      if (sessionId === undefined) return;
      agentRef.current = sessionId;
    }, [sessionId]);

    React.useEffect(() => {
      if (typeof readKbStatus !== 'function' || sessionId === undefined) return undefined;
      let live = true;
      Promise.resolve()
        .then(() => readKbStatus(sessionId))
        .then((row) => {
          if (live) setObserved(isObjectLike(row) ? row : { unready: true });
        })
        .catch(() => {
          // An unreadable switch is an unknown switch — never a fabricated "off".
          if (live) setObserved({ unready: true });
        });
      return () => { live = false; };
    }, [sessionId]);

    const description = toggle.render(isObjectLike(supplied) ? supplied : observed);
    const onClick = description.disabled ? undefined : () => {
      try {
        Promise.resolve(description.onClick()).catch((error) => {
          ctx.logger?.warn?.('[ecpan-cloud] the knowledge switch command failed', error);
        });
      } catch (error) {
        // No command surface at all: the pill stays where it is and the failure is
        // logged, because a locally inverted switch would be a second truth.
        ctx.logger?.warn?.('[ecpan-cloud] the knowledge switch command failed', error);
      }
    };

    return h('button', {
      type: 'button',
      'data-kb-toggle': description.id,
      'data-kb-status': description.status,
      'data-kb-unready': description.attrs['data-kb-unready'],
      'data-kb-durability': description.attrs['data-kb-durability'],
      'data-kb-pending': description.attrs['data-kb-pending'],
      title: description.title,
      'aria-pressed': description.ariaPressed,
      disabled: description.disabled,
      onClick,
      style: description.disabled ? { ...PILL_STYLE, opacity: 0.6, cursor: 'default' } : PILL_STYLE,
    }, description.text);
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
      id: toggle.id,
      order: toggle.order,
      label: toggle.label,
    }, KbPill);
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
 * fiber, and its slots must not be touched, because the detail-page panel is the
 * part that does not need `layout` and must survive.
 */
function canAwaitLayout(ctx) {
  return ctx !== null && typeof ctx === 'object'
    && typeof ctx.get === 'function'
    && typeof ctx.inject === 'function';
}

/**
 * Register the detail-page panel and the navigation entry, and return one
 * disposer covering both.
 *
 * The panel is registered on `panelScope` — the Context that already resolved
 * `remote.ecpanCloud`, so the registration lives and dies with that injection —
 * while the entry is registered on `entryCtx`, the plugin's own Context: the row
 * exists whether or not the cloud Remote mounted, and it never depends on the
 * nested service.
 *
 * The entry is additive and its failure is refused at `info`: this Client's slot
 * contract not being the one it expects costs a sidebar row, never the panel.
 */
function registerManagementSurfaces(panelScope, entryCtx, remote, mounted) {
  const disposers = [panelScope.slots.inject('plugins.bundle.config', () => panelScope.slots.register({
    name: 'plugins.bundle.config',
    key: BUNDLE,
    locale: NS,
    inject: () => ({ remote, mounted }),
  }, EcpanCloudPanel))];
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
    const disposeKb = registerKbSurfaces(ctx, { remote: ctx.remote });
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
    // otherwise Cordis throws "cannot get property ... without inject" while
    // React renders the panel and the keyed Slot permanently abdicates it.
    await ctx.inject(['remote.ecpanCloud', 'slots'], (scoped) => {
      const cloud = scoped.get('remote.ecpanCloud');
      if (!cloud || typeof cloud !== 'object') return;
      const dispose = registerManagementSurfaces(scoped, ctx, { ecpanCloud: cloud }, true);
      ctx.effect(() => dispose, 'ecpan-cloud-ui: management surfaces');
      registered = true;
    });
    if (registered) return;
  } catch (error) {
    ctx.logger?.warn?.('[ecpan-cloud] Remote mount failed; the panel will show an unavailable notice', error);
  }

  const dispose = registerManagementSurfaces(ctx, ctx, {}, false);
  ctx.effect(() => dispose, 'ecpan-cloud-ui: management surfaces');
}

export { EcpanCloudPanel } from './panel.mjs';
export { en, NS, zh, translator } from './locales.mjs';
export { TYPERT_REMOTE } from './remote-contribution.mjs';
export * from './model.mjs';
