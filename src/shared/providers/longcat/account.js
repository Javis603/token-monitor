// @ts-check
'use strict';

// LongCat limits account wiring. Leaf module: no requires.
module.exports = /** @satisfies {import('../../limits/accounts').AccountDeclaration} */ ({
  id: 'longcat',
  accountSlots: true,
  sources: [
    { id: 'web', kind: 'web', relation: 'single', products: ['longcat'], labelKey: 'settings.limits.sources.web', descriptionKey: 'settings.limits.sources.longcatWebDescription' }
  ],
  fetch: 'fetchLongCatLimits',
  fields: [{
    key: 'longcatToken',
    kind: 'credential',
    storePath: ['providers', 'longcat', 'token'],
    resolve: 'longcatToken',
    envFallback: ['TOKEN_MONITOR_LONGCAT_TOKEN', 'LONGCAT_TOKEN'],
    project: 'set'
  }],
  status: {
    credential: 'longcatToken',
    configuredKey: 'longcatTokenConfigured',
    sourceKey: 'longcatTokenSource',
    pendingKey: 'longcatPendingCheckSince'
  },
  form: {
    field: 'longcatToken',
    input: 'textarea',
    titleKey: 'settings.longcat.title',
    openKey: 'settings.longcat.openBrowser',
    clearKey: 'settings.longcat.clearToken',
    placeholderKey: 'settings.longcat.tokenPlaceholder',
    saveKey: 'settings.longcat.saveToken',
    emptyKey: 'settings.longcat.statusNotSet',
    failedKey: 'settings.longcat.saveFailed',
    steps: [
      'settings.longcat.step1',
      ['settings.longcat.step2Before', { code: 'api-usage/summary' }, 'settings.longcat.step2After'],
      'settings.longcat.step3'
    ],
    url: 'https://longcat.chat/platform/usage'
  },
  urlPolicy: [{ hosts: ['longcat.chat', 'longcat.com'], pathPrefixes: ['/platform'] }]
});