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
    // This is display shaping, not selection: compactWindows must keep returning
    // the original window objects so the Notch's identity-based compact pick
    // (notch/panel.js orderedWindows) still recognizes them.
    homeWindow: (window, helpers) => {
      if (normalizeId(window?.detail) !== "unlimited") return window;
      const used = Number(window?.used);
      const compact =
        typeof helpers?.formatCompact === "function"
          ? helpers.formatCompact
          : (/** @type {number} */ value) => String(value);
      const value = Number.isFinite(used)
        ? `Unlimited · ${compact(Math.max(0, used))} used`
        : "Unlimited";
      return { ...window, value, resetDescription: "" };
    },
    statusLabels: {
      unauthorized: "Update API key",
      notConfigured: "Add API key",
    },
  });
});
