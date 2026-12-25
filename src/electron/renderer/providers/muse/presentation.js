// @ts-check
'use strict';

(function expose(/** @type {any} */ root, factory) {
  const policy = factory();
  if (typeof module === 'object' && module.exports) module.exports = policy;
  if (root) (root.TokenMonitorProviderPresentationPolicies ||= {})['muse'] = policy;
})(typeof window !== 'undefined' ? window : null, function createPolicy() {

  // muse.ai states the additional allowance as "3B tokens left". Home shows
  // that balance, like the Limits card, rather than the USD top-up behind it;
  // the rounded website text is formatted for display, never stored as a count.
  /** @param {any} window @param {{formatCompact: (value: number) => string}} helpers */
  function homeWindow(window, { formatCompact }) {
    if (window?.metric !== 'credits' || !window.resetDescription?.endsWith(' tokens left')) return window;
    const tokenText = window.resetDescription.replace(/ tokens left$/u, '');
    const amount = /^(\d+(?:\.\d+)?)([KMB])?$/iu.exec(tokenText);
    const multiplier = /** @type {Record<string, number>} */ ({ K: 1e3, M: 1e6, B: 1e9 })[amount?.[2]?.toUpperCase() || ''] || 1;
    return {
      ...window,
      label: 'Additional tokens',
      value: amount ? formatCompact(Number(amount[1]) * multiplier) : tokenText,
      resetDescription: ''
    };
  }

  return /** @satisfies {import('../../limits/presentationPolicies').PresentationPolicy} */ ({
    linked: source => source === 'web',
    homeWindow,
    planLabel: (label, row) => row?.source === 'web' ? label.replace(/^Muse\s+/iu, '').trim() || label : label,
    // Muse has complementary Web and CLI rows. Prefer a live lane for the
    // provider summary so an unconfigured Code probe cannot hide Web's green
    // connected state in Settings.
    settingsRecord: rows => rows.findLast(row => row.status === 'ok' && row.stale !== true)
      || rows.findLast(row => row.status === 'ok')
      || rows.find(row => row.source === 'web' && row.stale !== true)
      || rows.find(row => row.source === 'web')
      || rows.at(-1),
    statusLabels: { unauthorized: source => source === 'web' ? 'Sign in again' : 'Run muse login', notConfigured: source => source === 'web' ? 'Add credential' : 'Install Muse Code' }
  });
});
