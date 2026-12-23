// @ts-check
'use strict';

/** @param {any} root @param {any} factory */
(function expose(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  if (root) (root.TokenMonitorProviderWindows ||= {}).vercel = factory;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : globalThis), /** @param {Record<string, any>} deps */ function createWindows(deps) {
  const { creditsBalanceValue, isCreditsWindow, limitWindowNode, limitNoteRowNode, tagUsageItem, repairWindowPairs, formatMoney } = deps;
  /** @param {any} provider @param {any} color @param {any} container */
  function renderWindows(provider, color, container) {
    for (const w of provider.windows || []) {
      const node = isCreditsWindow(w)
        ? tagUsageItem(limitNoteRowNode({ label: w.label, summary: creditsBalanceValue(provider, w) }), 'credits', w.label)
        : limitWindowNode(w.label, w, color, w.kind === 'session' ? 0.95 : 0.68,
          w.showMeter === false ? formatMoney(w.remaining, w.currency) : null);
      if (node) container.append(node);
    }
    repairWindowPairs(container);
  }
  return { renderWindows };
});
