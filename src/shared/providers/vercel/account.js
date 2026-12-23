// @ts-check
'use strict';

// /v1/credits has no team identity; each configured key is a separate view.
module.exports = /** @satisfies {import('../../limits/accounts').AccountDeclaration} */ ({
  id: 'vercel',
  accountSlots: true,
  serverAccountKey: 'isVercelAccountKey',
  sources: [
    { id: 'api', kind: 'apiKey', relation: 'single', products: ['vercel'], labelKey: 'settings.limits.sources.apiKey', descriptionKey: 'settings.vercel.note' }
  ],
  fetch: 'fetchVercelLimits',
  fields: [
    { key: 'vercelApiKey', kind: 'credential', storePath: ['providers', 'vercel', 'apiKey'], resolve: 'vercelApiKey', resolveStyle: 'explicit', normalize: 'secret' }
  ],
  status: { credential: 'vercelApiKey', configuredKey: 'vercelApiKeyConfigured', sourceKey: 'vercelApiKeySource', pendingKey: 'vercelPendingCheckSince' },
  form: {
    field: 'vercelApiKey',
    input: 'password',
    titleKey: 'settings.vercel.title', openKey: 'settings.vercel.openBrowser',
    clearKey: 'settings.slots.remove',
    placeholderKey: 'settings.limits.sources.apiKey',
    saveKey: 'settings.common.save', emptyKey: 'settings.limits.status.notSetUp',
    failedKey: 'settings.slots.failed',
    noteKey: 'settings.vercel.note',
    url: 'https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys'
  },
  urlPolicy: [{ hosts: ['vercel.com'], pathPrefixes: ['/docs/ai-gateway/'] }]
});
