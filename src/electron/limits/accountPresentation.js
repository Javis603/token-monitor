// @ts-check
'use strict';
const { LIMIT_PROVIDER_REGISTRY } = require('../../shared/limits/registry');
const { normalizeAccountDisplayName, normalizeLimitProvider } = require('../../shared/limits/core');
const PROVIDERS = new Set(LIMIT_PROVIDER_REGISTRY.filter(entry => entry.accountSlots || ['codex', 'cursor', 'opencode', 'mimo', 'thirdparty', 'grok', 'kiro', 'hermes'].includes(entry.id)).map(entry => entry.id));
const MAX_ENTRIES = 200;
/** @param {any} value */
const object = value => value && typeof value === 'object' && !Array.isArray(value);
/** @param {any} key */
const validKey = key => typeof key === 'string' && key.trim() === key && key.length > 0 && key.length <= 256;
// Account names may be emails; plan labels keep the provider label rule.
/** @param {string} id @param {any} input @param {boolean} [plan] */
function normalizeLabels(id, input, plan = false) {
  // Normalize before bounding so invalid entries never take a place.
  return Object.fromEntries((object(input) ? Object.entries(input) : [])
    .filter(([key, label]) => validKey(key) && typeof label === 'string')
    .map(([key, label]) => [key, plan ? normalizeLimitProvider({ provider: id, accountLabel: label })?.accountLabel || '' : normalizeAccountDisplayName(label)])
    .filter(([key, label]) => label || input[key] === '').slice(-MAX_ENTRIES));
}
/** @param {any} input @returns {Record<string, {labels: Record<string, string>, order: string[], planLabels?: Record<string, string>}>} */
function normalizeAccountPresentation(input) {
  if (!object(input)) return {};
  return Object.fromEntries(Object.entries(input).filter(([id, group]) => PROVIDERS.has(id) && object(group)).map(([id, group]) => {
    const labels = normalizeLabels(id, group.labels);
    const planLabels = id === 'antigravity' ? normalizeLabels(id, group.planLabels, true) : {};
    const order = Array.isArray(group.order) ? [...new Set(group.order.filter(validKey))].slice(0, MAX_ENTRIES) : [];
    return [id, { labels, order, ...(Object.keys(planLabels).length ? { planLabels } : {}) }];
  }));
}
module.exports = { normalizeAccountPresentation, validKey };
