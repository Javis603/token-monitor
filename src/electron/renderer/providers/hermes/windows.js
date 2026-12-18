// @ts-check
'use strict';

/** @param {any} root @param {any} factory */
(function expose(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  if (root) (root.TokenMonitorProviderWindows ||= {}).hermes = factory;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : globalThis), /** @param {Record<string, any>} deps */ function createWindows(deps) {
  const { isCreditsWindow, limitWindowNode, providerWindowLabel, renderGenericWindows } = deps;

  /** @param {any} provider @param {any} color @param {any} windows */
  function renderWindows(provider, color, windows) {
    // Nous Portal allowances are daily, weekly and monthly (plus a large-model
    // allowance), in the order the Portal lists them; the generic layout would
    // draw only the weekly one. Credits keep the shared balance row.
    renderGenericWindows(provider, color, windows, {
      appendWeekly: () => {
        for (const window of (provider.windows || []).filter(/** @param {any} window */ (window) => !isCreditsWindow(window))) {
          windows.append(limitWindowNode(providerWindowLabel(provider, window), window, color, window.kind === 'daily' ? 0.95 : 0.68));
        }
      }
    });
  }

  return { renderWindows };
});
