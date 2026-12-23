// @ts-check
'use strict';

/** @param {any} root @param {any} factory */
(function expose(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  if (root) (root.TokenMonitorProviderWindows ||= {}).vercel = factory;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : globalThis), /** @param {Record<string, any>} deps */ function createWindows(deps) {
  const {
    genericCreditWindowNode, isCreditsWindow, limitWindowNode, providerWindowLabel,
    providerWindowText, repairWindowPairs, t
  } = deps;

  /** @param {any} provider @param {any} color @param {any} windows */
  function renderWindows(provider, color, windows) {
    for (const window of provider.windows || []) {
      if (!window) continue;
      const label = providerWindowLabel(provider, window, window.kind === 'billing' ? 'Monthly' : '');
      let node;
      if (window.kind === 'session') {
        // The 5-hour limit carries used / limit in dollars, so show that pair
        // under the percentage rather than inventing a second quota.
        node = limitWindowNode(label, window, color, 0.95, null, providerWindowText(provider, window).detail);
      } else if (window.limitId === 'vercel-token-pass') {
        // remaining === null is a successfully read Pass that is unreadable
        // right now. Show it as unknown, never as $0 or as the wallet amount.
        const unreadable = window.remaining === null;
        const description = providerWindowText(provider, window);
        node = limitWindowNode(
          label,
          window,
          color,
          0.68,
          unreadable ? t('settings.common.unavailable') : description.value,
          description.detail
        );
      } else if (isCreditsWindow(window)) {
        node = genericCreditWindowNode(provider, window, color);
      }
      if (node) windows.append(node);
    }
    repairWindowPairs(windows);
  }

  return { renderWindows };
});
