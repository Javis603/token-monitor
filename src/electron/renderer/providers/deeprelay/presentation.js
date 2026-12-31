// @ts-check
"use strict";

(function expose(/** @type {any} */ root, factory) {
  const policy = factory();
  if (typeof module === "object" && module.exports) module.exports = policy;
  if (root)
    (root.TokenMonitorProviderPresentationPolicies ||= {})["deeprelay"] =
      policy;
})(typeof window !== "undefined" ? window : null, function createPolicy() {
  /** @param {any} value */
  function normalizeId(value) {
    return String(value || "")
      .trim()
      .toLowerCase();
  }

  return /** @satisfies {import('../../limits/presentationPolicies').PresentationPolicy} */ ({
    // Unlimited allowances have no percentage or credits, so give Home a value
    // to keep them as rows rather than dropping them from the account card.
    compactWindows: (windows) =>
      (windows || []).map((window) =>
        normalizeId(window?.detail) === "unlimited"
          ? { ...window, value: "Unlimited", resetDescription: "" }
          : window,
      ),
    statusLabels: {
      unauthorized: "Update API key",
      notConfigured: "Add API key",
    },
  });
});
