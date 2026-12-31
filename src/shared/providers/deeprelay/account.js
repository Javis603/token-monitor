// @ts-check
"use strict";

// The subscription endpoint exposes no team or user id; each configured key is
// its own account view.
module.exports =
  /** @satisfies {import('../../limits/accounts').AccountDeclaration} */ ({
    id: "deeprelay",
    accountSlots: true,
    sources: [
      {
        id: "api",
        kind: "apiKey",
        relation: "single",
        products: ["deeprelay"],
        labelKey: "settings.limits.sources.apiKey",
        descriptionKey: "settings.deeprelay.note",
      },
    ],
    fetch: "fetchDeeprelayLimits",
    fields: [
      {
        key: "deeprelayApiKey",
        kind: "credential",
        storePath: ["providers", "deeprelay", "apiKey"],
        resolve: "deeprelayApiKey",
        resolveStyle: "explicit",
        normalize: { fn: "normalizeDeeprelayApiKey", style: "value" },
      },
    ],
    status: {
      credential: "deeprelayApiKey",
      configuredKey: "deeprelayApiKeyConfigured",
      sourceKey: "deeprelayApiKeySource",
      pendingKey: "deeprelayPendingCheckSince",
    },
    form: {
      field: "deeprelayApiKey",
      input: "password",
      titleKey: "settings.deeprelay.title",
      openKey: "settings.deeprelay.openBrowser",
      clearKey: "settings.slots.remove",
      placeholderKey: "settings.limits.sources.apiKey",
      saveKey: "settings.common.save",
      emptyKey: "settings.limits.status.notSetUp",
      failedKey: "settings.slots.failed",
      noteKey: "settings.deeprelay.note",
      url: "https://deeprelay.ai/cloud/api-keys",
    },
    urlPolicy: [{ hosts: ["deeprelay.ai"], exactPaths: ["/cloud/api-keys"] }],
  });
