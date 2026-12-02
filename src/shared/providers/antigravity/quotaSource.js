// @ts-check
'use strict';

/** @typedef {'auto' | 'cli' | 'oauth'} AntigravityQuotaSource */

/**
 * Normalize the Antigravity quota source preference, defaulting to `'cli'` so
 * undocumented local RPC and internal OAuth endpoints stay opt-in.
 * @param {unknown} value
 * @returns {AntigravityQuotaSource}
 */
function normalizeAntigravityQuotaSource(value) {
  return value === 'auto' || value === 'oauth' ? value : 'cli';
}

/**
 * Check whether a reading source is permitted by the configured quota source mode.
 * @param {AntigravityQuotaSource} mode
 * @param {unknown} source
 * @returns {boolean}
 */
function antigravityQuotaSourceAllows(mode, source) {
  return mode === 'auto' || mode === source;
}

module.exports = { normalizeAntigravityQuotaSource, antigravityQuotaSourceAllows };
