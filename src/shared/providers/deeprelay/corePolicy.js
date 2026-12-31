// @ts-check
"use strict";

// DeepRelay's four weighted-token allowances read monthly first, then weekly;
// the default shortest-cycle-first order would put both weekly rows ahead. The
// USD usage backstop and informational web-search allowance follow them.
/** @type {Record<string, number>} */
const LIMIT_IDS = Object.freeze({
  "deeprelay-monthly-input": 0,
  "deeprelay-monthly-output": 1,
  "deeprelay-weekly-input": 2,
  "deeprelay-weekly-output": 3,
  "deeprelay-usage-backstop": 4,
  "deeprelay-web-searches": 5,
});

/** @param {any} window */
function windowRank(window) {
  const ranked = LIMIT_IDS[window?.limitId];
  if (ranked !== undefined) return ranked;
  const kind = String(window?.kind || "")
    .trim()
    .toLowerCase();
  if (kind === "billing") return 0;
  if (kind === "weekly") return 2;
  return 4;
}

module.exports = { windowRank };
