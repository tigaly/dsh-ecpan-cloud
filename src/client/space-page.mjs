import React from 'react';
import { EcpanCloudPanel } from './panel.mjs';
import { NS, translator } from './locales.mjs';

const h = React.createElement;

/**
 * The one id both halves of the navigation entry carry.
 *
 * `main` is a keyed root slot (`dsh-client-ui-layout/src/client/index.ts` declares
 * `'main': { kind: 'keyed', scope: 'root' }`); `sidebar.panellist` is the list of
 * global panel rows (`dsh-client-ui-sidebar/src/client/contract/slots.ts` declares
 * `{ kind: 'list' }`, metadata `{ id, order, label }`). The mainland cell a sidebar
 * row selects is the one whose `key` equals that row's `id`, so the two literals
 * would be a silent way to open an empty main region — this constant is the only
 * spelling either side may use.
 */
export const ECPAN_SPACE_PANEL_ID = 'ecpan-cloud';

/**
 * The policy plugin's optional panel inside this page.
 *
 * The child declaration gives this page render authority; the policy package owns
 * the occupant and its Remote. Neither package imports the other's Client modules,
 * and an installation without dsh-ecpan-policy simply renders an empty outlet.
 */
export const ECPAN_POLICY_SLOT = 'ecpan-cloud.policy';

/**
 * Ascending row order. The shipped rows are Plugins (`0`) and Schedules (`10`),
 * and the reference third-party entry (`dsh-workbench`) uses `11`; `12` seats the
 * Cloud Space row after them without renumbering anything.
 */
const SPACE_PANEL_ORDER = 12;

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

/** The active language of a Client locale service (or a plain tag, for tests). */
function activeLocaleOf(locale) {
  if (typeof locale === 'string') return locale;
  if (!isObjectLike(locale)) return undefined;
  try {
    if (typeof locale.getLocale === 'function') return locale.getLocale()?.active;
    if (typeof locale.getSnapshot === 'function') return locale.getSnapshot()?.active;
    if (typeof locale.active === 'string') return locale.active;
  } catch {
    // A locale service that cannot answer is a Client mid-boot: the plugin's own
    // dictionaries are the safe reading, never an exception thrown into a slot.
    return undefined;
  }
  return undefined;
}

/**
 * The translate function for this Context.
 *
 * `ctx.locale.bind(NS)` is the shipped seat: it reads the active language **at call
 * time**, which is what a slot `label` needs (the sidebar may resolve the row title
 * long after this plugin started, and once per language switch). The fallback keeps
 * the page readable on a Context whose locale service is not the shipped one — the
 * dictionaries are the same object either way, so no second translation surface
 * exists.
 *
 * @param {object} ctx the Client context
 * @returns {(key: string) => string}
 */
function translateFor(ctx) {
  let locale;
  try {
    // A Cordis service proxy rejects an undeclared property by throwing; this
    // module declares `locale`, but a caller passing a context that does not must
    // still get the dictionaries rather than an exception at registration time.
    locale = isObjectLike(ctx) ? ctx.locale : undefined;
  } catch {
    locale = undefined;
  }
  if (isObjectLike(locale) && typeof locale.bind === 'function') return locale.bind(NS);
  return translator(activeLocaleOf(locale) ?? 'zh');
}

/**
 * The sidebar row glyph: an inline 16px cloud, drawn at the edge the sidebar asks
 * for.
 *
 * Deliberately not an icon package: the Client's icon set is another package's
 * private surface, and the shipped reference entry draws its own SVG for the same
 * reason. `currentColor` means the row's selected/unselected colouring comes from
 * the sidebar, not from this file.
 *
 * @param {{ size?: number }} props the sidebar's icon share
 * @returns {object} the icon element
 */
function SpaceSidebarIcon({ size = 16 }) {
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.25,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
  }, h('path', {
    d: 'M4.8 12h6.35a2.5 2.5 0 0 0 .33-4.98 3.4 3.4 0 0 0-6.44-.65A2.9 2.9 0 0 0 4.8 12Z',
  }));
}

/**
 * Build the main-region page component.
 *
 * The page is a frame around the panel the plugin detail page already renders —
 * never a second configuration surface. It adds the page-level title and the one
 * line of copy that says what belongs here, then hands the panel the same remote
 * (and the same "mounted" fact) the detail-page registration hands it. The panel
 * keeps its own state, its own loading and its own translations.
 *
 * @param {object} options
 * @param {(key: string) => string} options.t translate function bound to this Client
 * @param {object} [options.remote] the Remote façade the panel reads
 * @param {boolean} [options.mounted] whether that Remote namespace is mounted
 * @returns {Function} the page component
 */
function createSpacePage({ t, remote, mounted }) {
  function EcpanSpacePage(props) {
    // The frame carries `locale: NS`, so the Client hands over its own `t`; the
    // bound one is the fallback for a Client that renders without that seat.
    const translate = typeof props?.t === 'function' ? props.t : t;
    const policyPanel = typeof props?.renderSlot === 'function'
      ? h('div', { 'data-testid': 'space-page-policy' },
        props.renderSlot(ECPAN_POLICY_SLOT, { view: 'page' }))
      : null;
    return h('section', {
      // The panel's own section shell (padding, border, radius, tokens) — reused
      // rather than re-declared, so this page cannot drift from the detail page.
      className: 'ecpan-cloud__section',
      'data-testid': 'space-page',
      'aria-labelledby': 'ecpan-cloud-space-title',
      // AppFrame's centre column clips overflow and its mainPanel is a flex column.
      // minHeight:0 lets flex shrink this page to the viewport; overflowY:auto
      // then makes the whole configuration reachable instead of clipping it.
      style: {
        flex: '1 1 0%',
        minHeight: 0,
        boxSizing: 'border-box',
        width: '100%',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        alignContent: 'start',
      },
    },
    h('header', null,
      h('h3', {
        className: 'ecpan-cloud__title',
        id: 'ecpan-cloud-space-title',
        'data-testid': 'space-page-title',
      }, translate('spacePageTitle')),
      h('p', {
        className: 'ecpan-cloud__copy',
        'data-testid': 'space-page-description',
      }, translate('spacePageDescription'))),
    // One wrapper of its own: the page's heading and the panel are separate grid
    // cells of the section shell, and the panel keeps its own internal spacing.
    h('div', { 'data-testid': 'space-page-panel' },
      h(EcpanCloudPanel, { t: translate, remote, mounted })),
    policyPanel);
  }
  return EcpanSpacePage;
}

/**
 * Add the first-class Cloud Space entry to the left navigation.
 *
 * Mirrors the shipped registration shape (`dsh-workbench/src/client/index.js`):
 * wait for `layout`, then register the main cell and the sidebar row from the same
 * callback, and hand Cordis one cleanup that releases both. Registering from
 * inside `ctx.inject(['layout'], …)` is what makes the row appear only once the
 * frame that renders it exists; `slots.inject()` itself already waits for each
 * slot's *declaration*, so neither half can be rendered before its owner is live.
 *
 * The id is shared (`ECPAN_SPACE_PANEL_ID`), and nothing here selects a panel or
 * touches the DOM: the sidebar owns selection, the frame owns rendering.
 *
 * @param {object} ctx the Client context (`inject` is required)
 * @param {object} [options]
 * @param {object} [options.remote] the Remote façade handed to the panel
 * @param {boolean} [options.mounted] whether that Remote namespace is mounted
 * @returns {() => void} an idempotent disposer that releases both slots
 */
export function registerEcpanSpacePage(ctx, options = {}) {
  if (!isObjectLike(ctx) || typeof ctx.inject !== 'function') {
    throw new TypeError('registerEcpanSpacePage needs a Client ctx with inject()');
  }
  const { remote, mounted = true } = options ?? {};

  const t = translateFor(ctx);
  const EcpanSpacePage = createSpacePage({ t, remote, mounted });

  // The stops for the injection that is live right now. Held outside the callback
  // because the disposer may run before `layout` ever appears: a plugin that is
  // unloaded during boot must not leave a row behind for a later frame.
  let disposed = false;
  let release;
  const fiber = ctx.inject(['layout'], (pageCtx) => {
    // A Client that unloaded this plugin while `layout` was still starting must
    // not be handed a row afterwards (Cordis disposes the pending fiber, and this
    // guard covers a resolved-but-not-yet-collected callback).
    if (disposed) return undefined;
    if (!isObjectLike(pageCtx?.slots)
      || typeof pageCtx.slots.inject !== 'function'
      || typeof pageCtx.slots.register !== 'function') {
      throw new TypeError('registerEcpanSpacePage needs the layout context slots');
    }

    const stopMain = pageCtx.slots.inject('main', () => pageCtx.slots.register({
      name: 'main',
      key: ECPAN_SPACE_PANEL_ID,
      // The standard `t` seat: the page renders in the Client's active language.
      locale: NS,
      children: {
        [ECPAN_POLICY_SLOT]: { kind: 'single', scope: 'root' },
      },
    }, EcpanSpacePage));

    const stopSidebar = pageCtx.slots.inject('sidebar.panellist', () => pageCtx.slots.register({
      name: 'sidebar.panellist',
      id: ECPAN_SPACE_PANEL_ID,
      order: SPACE_PANEL_ORDER,
      // Resolved per render: the row title follows a language switch.
      label: () => t('spacePageTitle'),
      locale: NS,
    }, SpaceSidebarIcon));

    let stopped = false;
    const stop = () => {
      // Idempotent because two owners may dispose the same entry (this disposer,
      // then the fiber's own teardown); both slot disposers are idempotent too,
      // but the second call must not re-run a half-finished release.
      if (stopped) return;
      stopped = true;
      let failure;
      try {
        stopSidebar?.();
      } catch (error) {
        failure = error;
      }
      try {
        stopMain?.();
      } catch (error) {
        if (failure === undefined) failure = error;
      }
      release = undefined;
      if (failure !== undefined) throw failure;
    };
    release = stop;
    return stop;
  });

  return function disposeEcpanSpacePage() {
    if (disposed) return;
    disposed = true;
    const stop = release;
    release = undefined;
    // Release the rows first, then the fiber that owns the same stops (its
    // teardown re-runs an already-stopped release, which is a no-op).
    if (typeof stop === 'function') stop();
    if (isObjectLike(fiber) && typeof fiber.dispose === 'function') {
      try {
        void Promise.resolve(fiber.dispose()).catch(() => {
          // The entry is already gone; a teardown failure must not turn unloading
          // into an error the Client has to explain to the user.
        });
      } catch {
        // Same reason: the rows were released above, which is the observable part.
      }
    }
  };
}
