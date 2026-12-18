// @ts-check
'use strict';

// Hermes Agent limits account wiring. Leaf module: no requires.
// The plan is read with the Nous Portal login Hermes stores in its auth file;
// Token Monitor stores no credential of its own.
module.exports = /** @satisfies {import('../../limits/accounts').AccountDeclaration} */ ({
  id: 'hermes',
  sources: [
    { id: 'oauth', kind: 'oauth', relation: 'single', products: ['hermes'], labelKey: 'settings.limits.sources.oauth', descriptionKey: 'settings.limits.sources.oauthDescription' }
  ],
  fetch: 'fetchHermesLimits',
  fields: []
});
