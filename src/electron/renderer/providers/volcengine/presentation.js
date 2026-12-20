// @ts-check
'use strict';

(function expose(/** @type {any} */ root, factory) {
  const policy = factory();
  if (typeof module === 'object' && module.exports) module.exports = policy;
  if (root) (root.TokenMonitorProviderPresentationPolicies ||= {})['volcengine'] = policy;
})(typeof window !== 'undefined' ? window : null, function createPolicy() {

  return /** @satisfies {import('../../limits/presentationPolicies').PresentationPolicy} */ ({
    sourceLabel: source => source === 'cli' ? 'arkcli' : '',
    statusLabels: {
      unauthorized: 'Update API key',
      notConfigured: source => source === 'cli' ? 'Check arkcli login and plan' : 'Add API key'
    }
  });
});
