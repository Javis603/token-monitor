// @ts-check
'use strict';

(function expose(/** @type {any} */ root, factory) {
  const policy = factory(typeof module === 'object' && module.exports
    ? require('../../../../shared/limits/balanceDisplay') : root.TokenMonitorLimitBalanceDisplay);
  if (typeof module === 'object' && module.exports) module.exports = policy;
  if (root) (root.TokenMonitorProviderPresentationPolicies ||= {}).vercel = policy;
})(typeof window !== 'undefined' ? window : null, function createPolicy(/** @type {typeof import('../../../../shared/limits/balanceDisplay')} */ balance) {
  /** @param {any} window @param {{windows: any[]}} helpers */
  function overviewWindow(window, { windows }) {
    if (window.limitId === 'vercel-token-pass' && window.showMeter === false) {
      return { ...window, value: balance.formatMoney(window.remaining, window.currency) };
    }
    // A funded Pass still works with an empty fallback wallet.
    if (balance.isCreditsWindow(window) && windows.some(w => w.limitId === 'vercel-token-pass' && w.remaining > 0)) {
      return { ...window, inferBalance: false };
    }
    return window;
  }
  return /** @satisfies {import('../../limits/presentationPolicies').PresentationPolicy} */ ({
    homeWindow: overviewWindow,
    dashboardWindow: overviewWindow
  });
});
