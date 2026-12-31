// @ts-check
'use strict';

// TrustedRouter limits account wiring. Leaf module: no requires.
module.exports = /** @satisfies {import('../../limits/accounts').AccountDeclaration} */ ({
  id: 'trustedrouter',
  accountSlots: true,
  sources: [
    { id: 'api', kind: 'apiKey', relation: 'single', products: ['trustedrouter'], labelKey: 'settings.limits.sources.apiKey', descriptionKey: 'settings.limits.sources.apiKeyDescription' }
  ],
  fetch: 'fetchTrustedRouterLimits',
  fields: [
    { key: 'trustedrouterApiKey', kind: 'credential', storePath: ['providers', 'trustedrouter', 'apiKey'], resolve: 'trustedrouterToken', resolveStyle: 'explicit' }
  ],
  status: { credential: 'trustedrouterApiKey', configuredKey: 'trustedrouterApiKeyConfigured', sourceKey: 'trustedrouterApiKeySource', pendingKey: 'trustedrouterPendingCheckSince' },
  form: {
    titleKey: 'settings.trustedrouter.title', openKey: 'settings.trustedrouter.openBrowser',
    clearKey: 'settings.slots.remove', saveKey: 'settings.common.save', emptyKey: 'settings.limits.status.notSetUp',
    failedKey: 'settings.slots.failed',
    fields: [{ key: 'trustedrouterApiKey', input: 'password', placeholderKey: 'settings.trustedrouter.apiKeyPlaceholder', required: true }],
    manual: [{ note: 'settings.trustedrouter.note' }, { field: 'trustedrouterApiKey' }],
    openUrl: { url: 'https://trustedrouter.com/console/api-keys' }
  },
  urlPolicy: [
    { hosts: ['trustedrouter.com'], pathPrefixes: ['/console/api-keys'] }
  ]
});
