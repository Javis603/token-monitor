// @ts-check
"use strict";

/** @param {any} root @param {any} factory */
(function expose(root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory;
  if (root) (root.TokenMonitorProviderWindows ||= {}).deeprelay = factory;
})(
  /** @type {any} */ (typeof window !== "undefined" ? window : globalThis),
  /** @param {Record<string, any>} deps */ function createWindows(deps) {
    const { limitWindowNode, providerWindowText, repairWindowPairs } = deps;

    /** @param {any} provider @param {any} color @param {any} container */
    function renderWindows(provider, color, container) {
      for (const window of provider.windows || []) {
        const node = limitWindowNode(
          window.label || "",
          window,
          color,
          0.78,
          null,
          providerWindowText(provider, window).detail,
        );
        if (node) container.append(node);
      }
      repairWindowPairs(container);
    }

    return { renderWindows };
  },
);
