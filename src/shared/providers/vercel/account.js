// @ts-check
'use strict';

// Vercel AI Gateway limits account wiring. Leaf module: no requires.
//
// A configured Gateway API key is the only stable account identifier this API
// exposes: /v1/credits has no team or user id. Two keys from the same team are
// therefore kept as separate configured accounts rather than guessed together.
module.exports = /** @satisfies {import('../../limits/accounts').AccountDeclaration} */ ({
  id: 'vercel',
  accountSlots: true,
  // A different Gateway key is a different view, even on the same team.
  serverAccountKey: 'isVercelAccountKey',
  sources: [
    {
      id: 'api',
      kind: 'apiKey',
      relation: 'single',
      products: ['vercel'],
      labelKey: 'settings.limits.sources.apiKey',
      descriptionKey: 'settings.vercel.note'
    }
  ],
  fetch: 'fetchVercelLimits',
  fields: [{
    key: 'vercelApiKey',
    kind: 'credential',
    storePath: ['providers', 'vercel', 'apiKey'],
    resolve: 'vercelApiKey',
    resolveStyle: 'explicit',
    normalize: 'secret'
  }],
  status: {
    credential: 'vercelApiKey',
    configuredKey: 'vercelApiKeyConfigured',
    sourceKey: 'vercelApiKeySource',
    pendingKey: 'vercelPendingCheckSince'
  },
  form: {
    field: 'vercelApiKey',
    input: 'password',
    titleKey: 'settings.vercel.title',
    openKey: 'settings.vercel.openBrowser',
    clearKey: 'settings.slots.remove',
    placeholderKey: 'settings.vercel.apiKeyPlaceholder',
    saveKey: 'settings.vercel.saveApiKey',
    emptyKey: 'settings.vercel.statusNotSet',
    failedKey: 'settings.slots.failed',
    noteKey: 'settings.vercel.note',
    url: 'https://vercel.com/docs/ai-gateway/authentication-and-byok/api-keys'
  },
  urlPolicy: [{ hosts: ['vercel.com'], pathPrefixes: ['/docs/ai-gateway/'] }]
});
