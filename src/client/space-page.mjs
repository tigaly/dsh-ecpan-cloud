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
 * The page frame's own rules. Everything *inside* a card comes from the shared
 * sheet (`theme.mjs`); what belongs here is what only the page can decide:
 *
 * - one measure for the whole page. The Cloud column and the policy panel each
 *   shipped their own `max-width` (960 and 760), so on one page two right edges
 *   never lined up and the rest of the window stayed empty. The column owns the
 *   measure now and both occupants fill it;
 * - the policy panel is framed as a sibling card. It is another package's
 *   component: this page does not import it and does not restyle its inner
 *   cards, it only gives the occupant the same outer frame the Cloud cards
 *   have. The override is scoped to this page, so the policy plugin's own
 *   detail page keeps its own layout;
 * - the policy slot is an outlet: with no policy plugin installed nothing is
 *   rendered, so no empty frame can appear.
 * - one focus ring for the whole page: the policy panel draws its own from
 *   focus-ring custom properties that the DSH releases this package supports do
 *   not all define (`scripts/check.mjs` forbids this package from relying on
 *   them), so on this page its controls get the same ring the Cloud cards use.
 */
const styles = `
.ecpan-space{display:block;min-width:0;color:var(--dsw-alias-label-primary);font:inherit}
.ecpan-space__column{display:grid;gap:16px;width:100%;max-width:960px;margin:0 auto;padding:24px 24px 40px}
.ecpan-space__header{display:grid;gap:6px;min-width:0}
.ecpan-space__title{margin:0;font-size:20px;line-height:1.4;font-weight:650}
.ecpan-space__description{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.6;overflow-wrap:anywhere}
.ecpan-space__panel{min-width:0}
.ecpan-space .ecpan-cloud{max-width:none}
.ecpan-space .ecpan-policy{display:grid;gap:12px;width:100%;max-width:none;min-width:0;padding:16px 20px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px}
.ecpan-space .ecpan-policy__button:focus-visible,.ecpan-space .ecpan-policy__chip button:focus-visible,.ecpan-space .ecpan-policy__hit:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ecpan-space .ecpan-policy__input:focus,.ecpan-space .ecpan-policy__select:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
@media(max-width:640px){
.ecpan-space__column{padding:16px 12px 32px;gap:12px}
.ecpan-space .ecpan-policy{padding:14px}
}
`;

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
 * The page owns the heading and the column; `EcpanCloudPanel` owns the cards.
 * The panel is the same component the detail page used to render — never a
 * second configuration surface — and it keeps its own state, loading and
 * translations. What the page adds is the title, the one line of copy that says
 * what belongs here, and the policy outlet, which it hands the panel as a child
 * so the troubleshooting disclosure stays last on the page.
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
      ? h('div', { className: 'ecpan-space__policy', 'data-testid': 'space-page-policy' },
        props.renderSlot(ECPAN_POLICY_SLOT, { view: 'page' }))
      : null;
    return h('section', {
      className: 'ecpan-space',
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
      },
    },
    h('style', null, styles),
    h('div', { className: 'ecpan-space__column' },
      h('header', { className: 'ecpan-space__header' },
        h('h2', {
          className: 'ecpan-space__title',
          id: 'ecpan-cloud-space-title',
          'data-testid': 'space-page-title',
        }, translate('spacePageTitle')),
        h('p', {
          className: 'ecpan-space__description',
          'data-testid': 'space-page-description',
        }, translate('spacePageDescription'))),
      h('div', { className: 'ecpan-space__panel', 'data-testid': 'space-page-panel' },
        h(EcpanCloudPanel, { t: translate, remote, mounted }, policyPanel))));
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
