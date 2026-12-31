// @ts-check
"use strict";

/** @param {any} root @param {any} factory */
(function expose(root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory;
  if (root) (root.TokenMonitorProviderWindows ||= {}).deeprelay = factory;
})(
  /** @type {any} */ (typeof window !== "undefined" ? window : globalThis),
  /** @param {Record<string, any>} deps */ function createWindows(deps) {
    const {
      limitWindowNode,
      providerWindowLabel,
      providerWindowText,
      repairWindowPairs,
    } = deps;

    /** @param {any} provider @param {any} color @param {any} container */
    function renderWindows(provider, color, container) {
      for (const window of provider.windows || []) {
        const label = providerWindowLabel(provider, window) || "";
        const text = providerWindowText(provider, window);
        const spend = window.metric === "spend";
        const node = limitWindowNode(
          label,
          window,
          color,
          spend ? 0.5 : 0.78,
          spend ? text.value : null,
          text.detail,
        );
        if (node) {
          if (spend) node.classList.add("limit-window-wide");
          container.append(node);
        }
      }
      repairWindowPairs(container);
    }

    return { renderWindows };
  },
);
