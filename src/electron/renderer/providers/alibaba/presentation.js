// @ts-check
'use strict';

(function expose(/** @type {any} */ root, factory) {
  const policy = factory();
  if (typeof module === 'object' && module.exports) module.exports = policy;
  if (root) (root.TokenMonitorProviderPresentationPolicies ||= {})['alibaba'] = policy;
})(typeof window !== 'undefined' ? window : null, function createPolicy() {

  const crashKey = 'settings.limits.status.bailianCliCrashed';
  return /** @satisfies {import('../../limits/presentationPolicies').PresentationPolicy} */ ({
    failureLabel: (row, translate) => row.actionRequired === 'bailianCliCrashed' ? translate(crashKey) : undefined,
    statusLabel: row => row.actionRequired === 'bailianCliCrashed'
      ? { label: 'Bailian CLI crashed. Use a Cookie.', key: crashKey, tone: 'warn' }
      : null,
    statusLabels: { notConfigured: "Sign in" }
  });
});
