// @ts-check
'use strict';

// Gemini app limits account wiring. Leaf module: no requires.
module.exports = /** @satisfies {import('../../limits/accounts').AccountDeclaration} */ ({
  id: 'gemini',
  accountSlots: true,
  sources: [
    { id: 'web', kind: 'web', relation: 'single', products: ['gemini'], labelKey: 'settings.limits.sources.web', descriptionKey: 'settings.limits.sources.webDescription' }
  ],
  fetch: 'fetchGeminiLimits',
  fields: [
    {
      key: 'geminiCookie',
      kind: 'credential',
      storePath: ['providers', 'gemini', 'cookie'],
      resolve: 'geminiCookie',
      normalize: { fn: 'normalizeGeminiCookieHeader', style: 'value' },
      envFallback: ['TOKEN_MONITOR_GEMINI_COOKIE'],
      project: 'set'
    },
    {
      key: 'geminiAccountIndex',
      kind: 'setting',
      resolve: 'geminiAccountIndex',
      normalize: { fn: 'normalizeGeminiAccountIndex', style: 'value' },
      envFallback: ['TOKEN_MONITOR_GEMINI_ACCOUNT_INDEX'],
      clearWithCredential: true
    }
  ],
  status: {
    credential: 'geminiCookie',
    configuredKey: 'geminiCookieConfigured',
    sourceKey: 'geminiCookieSource',
    pendingKey: 'geminiPendingCheckSince'
  },
  form: {
    titleKey: 'settings.gemini.title',
    openKey: 'settings.gemini.openBrowser',
    clearKey: 'settings.gemini.clearCookie',
    saveKey: 'settings.gemini.saveCookie',
    emptyKey: 'settings.gemini.statusNotSet',
    failedKey: 'settings.gemini.saveFailed',
    messages: { invalidFormat: 'settings.gemini.invalidFormat' },
    fields: [
      { key: 'geminiCookie', input: 'textarea', placeholderKey: 'settings.gemini.cookiePlaceholder', required: true },
      {
        key: 'geminiAccountIndex',
        input: 'text',
        labelKey: 'settings.gemini.accountIndex',
        placeholderKey: 'settings.gemini.accountIndexPlaceholder',
        secret: false,
        prefill: true
      }
    ],
    manual: [
      { steps: ['settings.gemini.step1', ['settings.gemini.step2Before', { code: 'usage' }, 'settings.gemini.step2After'], 'settings.gemini.step3'] },
      { field: 'geminiCookie' },
      { field: 'geminiAccountIndex' }
    ],
    openUrl: { url: 'https://gemini.google.com/usage' }
  },
  urlPolicy: [{ hosts: ['gemini.google.com'], exactPaths: ['/usage'] }]
});
