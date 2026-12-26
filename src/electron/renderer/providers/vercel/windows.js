// @ts-check
'use strict';

/** @param {any} root @param {any} factory */
(function expose(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  if (root) (root.TokenMonitorProviderWindows ||= {}).vercel = factory;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : globalThis), /** @param {Record<string, any>} deps */ function createWindows(deps) {
  const { creditsBalanceValue, formatMoney, isCreditsWindow, limitWindowNode, limitNoteRowNode, settings, tagUsageItem, usageItems, repairWindowPairs } = deps;
  /** @param {any} w */
  const detail = (w) => w.limitId === 'vercel-token-pass' && w.showMeter !== false && Number.isFinite(w.limit) && w.limit > 0
    ? `${formatMoney(settings()?.showLimitUsed ? Math.max(0, w.limit - w.remaining) : w.remaining, w.currency)} / ${formatMoney(w.limit, w.currency)}` : '';
  /** @param {any} provider @param {any} color @param {any} container */
  function renderWindows(provider, color, container) {
    for (const w of provider.windows || []) {
      const node = isCreditsWindow(w) && w.showMeter === false && w.limitId !== 'vercel-token-pass'
        ? limitNoteRowNode({ label: w.label, summary: creditsBalanceValue(provider, w) })
        : limitWindowNode(w.label, w, color, w.kind === 'session' ? 0.95 : 0.68,
          w.showMeter === false ? creditsBalanceValue(provider, w) : null, detail(w));
      if (node) container.append(tagUsageItem(node, usageItems.limitUsageItemId(w, provider.provider), w.label));
    }
    repairWindowPairs(container);
  }
  return { renderWindows };
});
