import { EcpanCloudPanel } from './panel.mjs';
import { en, NS, zh } from './locales.mjs';
import { TYPERT_REMOTE } from './remote-contribution.mjs';

export const inject = ['remote', 'slots', 'locale'];
export const BUNDLE = '@tigaly/dsh-ecpan-cloud';

function registerPanel(scope, remote, mounted) {
  return scope.slots.inject('plugins.bundle.config', () => scope.slots.register({
    name: 'plugins.bundle.config',
    key: BUNDLE,
    locale: NS,
    inject: () => ({ remote, mounted }),
  }, EcpanCloudPanel));
}

/** Register the management panel without making a missing Remote fatal. */
export async function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'ecpan-cloud-ui: dictionaries');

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
      registerPanel(scoped, { ecpanCloud: cloud }, true);
      registered = true;
    });
    if (registered) return;
  } catch (error) {
    ctx.logger?.warn?.('[ecpan-cloud] Remote mount failed; the panel will show an unavailable notice', error);
  }

  registerPanel(ctx, {}, false);
}

export { EcpanCloudPanel } from './panel.mjs';
export { en, NS, zh, translator } from './locales.mjs';
export { TYPERT_REMOTE } from './remote-contribution.mjs';
export * from './model.mjs';
