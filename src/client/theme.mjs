/**
 * The one stylesheet every Cloud Space surface shares.
 *
 * Why a module and not three copies: the account card, the sources card and the
 * troubleshooting disclosure are rendered by two components that never see each
 * other's CSS. When each kept its own copy of "card / button / help text", a
 * padding or radius tweak landed in one and not the other, and the page read as
 * three products stacked together — which is exactly what the page is supposed
 * to stop looking like. So the primitives live here once, under the
 * `ecpan-cloud__*` names, and both components prepend this text to their own
 * component-specific rules.
 *
 * Colour is **only** ever a DSH token (`--dsw-alias-*`) that DSH 0.3.0-rc.2
 * actually defines; `scripts/check.mjs` fails the build on a token that release
 * does not have, because a missing custom property silently paints the
 * inherited colour and looks like a design decision.
 */
export const baseStyles = `
.ecpan-cloud,.ecpan-sources,.ecpan-space,.ecpan-cloud *,.ecpan-sources *,.ecpan-space *{box-sizing:border-box}
.ecpan-cloud{display:grid;gap:16px;width:100%;max-width:960px;min-width:0;color:var(--dsw-alias-label-primary);font:inherit}
.ecpan-cloud__section,.ecpan-sources{display:grid;gap:12px;min-width:0;padding:16px 20px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;color:var(--dsw-alias-label-primary);font:inherit}
.ecpan-cloud__heading{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;min-width:0}
.ecpan-cloud__heading>div{min-width:0}
.ecpan-cloud__heading>div:first-child{flex:1 1 240px}
.ecpan-cloud__title{margin:0;font-size:16px;line-height:1.45;font-weight:500}
.ecpan-cloud__subtitle{margin:0;font-size:14px;line-height:1.45;font-weight:500}
.ecpan-cloud__copy,.ecpan-cloud__help{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55;overflow-wrap:anywhere}
.ecpan-cloud__badge{display:inline-flex;align-items:center;min-height:24px;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:12px;white-space:nowrap}
.ecpan-cloud__badge[data-tone=success]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ecpan-cloud__badge[data-tone=warning]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.ecpan-cloud__button{min-height:32px;padding:6px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:500;cursor:pointer}
.ecpan-cloud__button[data-kind=primary]{border-color:var(--dsw-alias-brand-primary)}
.ecpan-cloud__button[data-kind=danger]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ecpan-cloud__button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.ecpan-cloud__button:focus-visible,.ecpan-cloud__input:focus,.ecpan-cloud__select:focus,.ecpan-cloud__options button:focus-visible,.ecpan-cloud__details>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ecpan-cloud__button:disabled,.ecpan-cloud__input:disabled,.ecpan-cloud__select:disabled{opacity:.5;cursor:not-allowed}
.ecpan-cloud__actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.ecpan-cloud__input,.ecpan-cloud__select{width:100%;min-width:0;margin:0;padding:7px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.45}
.ecpan-cloud__field{display:grid;gap:6px;min-width:0;margin:0}
.ecpan-cloud__label{font-size:13px;font-weight:500}
.ecpan-cloud__grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;min-width:0}
.ecpan-cloud__meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:0}
.ecpan-cloud__meta>div{min-width:0}
.ecpan-cloud__meta dt{color:var(--dsw-alias-label-secondary);font-size:12px}
.ecpan-cloud__meta dd{margin:3px 0 0;font-size:13px;overflow-wrap:anywhere}
.ecpan-cloud__message{margin:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.ecpan-cloud__message[data-tone=error]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ecpan-cloud__message[data-tone=warning]{border-color:var(--dsw-alias-state-warn-primary)}
.ecpan-cloud__message[data-tone=warning] strong{color:var(--dsw-alias-state-warn-primary)}
.ecpan-cloud__message[data-tone=success]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ecpan-cloud__list{display:grid;gap:10px;margin:0;padding:0;list-style:none}
.ecpan-cloud__form{display:grid;gap:12px;min-width:0;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}
.ecpan-cloud__row{display:grid;gap:10px;min-width:0;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px}
.ecpan-cloud__row-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ecpan-cloud__row-name{font-size:14px;font-weight:500;overflow-wrap:anywhere}
.ecpan-cloud__confirm{display:grid;gap:10px;padding:10px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:7px}
.ecpan-cloud__confirm p{margin:0;font-size:13px;line-height:1.55}
.ecpan-cloud__options{display:grid;gap:4px;margin:0;padding:0;list-style:none;max-height:260px;overflow:auto}
.ecpan-cloud__options button{display:flex;justify-content:space-between;gap:8px;width:100%;padding:7px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:inherit;text-align:left;font:inherit;font-size:13px;cursor:pointer}
.ecpan-cloud__options button[data-selected=true]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}
.ecpan-cloud__options code{color:var(--dsw-alias-label-secondary)}
.ecpan-cloud code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.94em}
.ecpan-cloud pre{white-space:pre-wrap;overflow-wrap:anywhere}
/* A disclosure that is itself a card: the whole troubleshooting area is one row
   until it is opened, so the page never shows a wall of records by default. */
.ecpan-cloud__details{min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:12px}
.ecpan-cloud__details>summary{display:flex;align-items:center;gap:10px;min-height:48px;padding:10px 20px;cursor:pointer;list-style:none;font-size:13px}
.ecpan-cloud__details>summary::-webkit-details-marker{display:none}
.ecpan-cloud__details>summary:focus-visible{outline-offset:-2px}
.ecpan-cloud__details-title{font-weight:500}
.ecpan-cloud__details-hint{min-width:0;flex:1 1 auto;color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere}
.ecpan-cloud__details-body{display:grid;gap:12px;min-width:0;padding:0 20px 16px}
.ecpan-cloud__chevron{flex:0 0 auto;width:8px;height:8px;margin-right:2px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .15s ease}
.ecpan-cloud__details[open]>summary .ecpan-cloud__chevron{transform:rotate(45deg)}
/* An inline disclosure inside a card (technical information): no frame, one text row. */
.ecpan-cloud__inline{min-width:0}
.ecpan-cloud__inline>summary{display:inline-flex;align-items:center;gap:8px;padding:2px 0;cursor:pointer;list-style:none;color:var(--dsw-alias-label-secondary);font-size:12px}
.ecpan-cloud__inline>summary::-webkit-details-marker{display:none}
.ecpan-cloud__inline>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:4px}
.ecpan-cloud__inline .ecpan-cloud__chevron{width:6px;height:6px;color:var(--dsw-alias-label-secondary)}
.ecpan-cloud__inline-body{display:grid;gap:4px;padding-top:6px}
@media(max-width:640px){
.ecpan-cloud__section,.ecpan-sources{padding:14px}
.ecpan-cloud__details>summary{padding:10px 14px}
.ecpan-cloud__details-body{padding:0 14px 14px}
.ecpan-cloud__grid{grid-template-columns:minmax(0,1fr)}
.ecpan-cloud__actions .ecpan-cloud__button{flex:1 1 auto}
}
@media(prefers-reduced-motion:reduce){.ecpan-cloud__chevron{transition:none}}
`;
