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

/**
 * Whether a provider-wide refresh reads the CLI. Auto prefers enabled linked
 * accounts, so the CLI login has no quota reading while any exist.
 * @param {AntigravityQuotaSource} mode
 * @param {{enabled?: boolean}[]} accounts
 * @returns {boolean}
 */
function antigravityReadsCli(mode, accounts) {
  return mode === 'cli' || (mode === 'auto' && !accounts.some(account => account.enabled !== false));
}

module.exports = { normalizeAntigravityQuotaSource, antigravityQuotaSourceAllows, antigravityReadsCli };
