'use strict';

const { scheduledRefreshScope } = require('./accountScope');
const { providerPolicies } = require('./providerPolicies');

const LIMITS_RESET_BOUNDARY_DELAY_MS = 30 * 1000;
const LIMITS_RESET_BOUNDARY_MIN_TIMER_MS = 5 * 1000;
const LIMITS_RESET_BOUNDARY_MAX_TIMER_MS = 2_147_483_647;

function limitResetBoundaryEntries(limits) {
  const entries = [];
  for (const provider of limits?.providers || []) {
    const providerKey = [
      provider?.provider,
      provider?.accountKey,
      provider?.accountEmail,
      provider?.accountLabel
    ].map((value) => String(value || '').trim()).join(':');
    const scope = scheduledRefreshScope(provider);
    const policy = providerPolicies[provider?.provider];
    const windows = provider?.windows || [];
    const resets = policy?.windowExpiry && new Set(windows
      .filter(window => window?.boundaryKind !== 'expiry')
      .map(window => Date.parse(window?.resetsAt || '')));
    for (const window of windows) {
      const expiryAt = policy?.windowExpiry?.(window);
      if (Number.isFinite(expiryAt)) {
        // Publish the expiry immediately. A coincident reset keeps its
        // ordinary grace period and owns the account's only network probe.
        const expiryScope = resets.has(expiryAt) ? null : scope;
        entries.push({ resetAt: expiryAt, key: `${providerKey}:grant-expiry:${expiryAt}`, scope: expiryScope, grantExpiry: true });
      }
      const resetAt = Date.parse(window?.resetsAt || '');
      if (!Number.isFinite(resetAt) || resetAt === expiryAt) continue;
      const kind = policy?.resetBoundaryKind?.(window) || String(window?.kind || '').trim();
      entries.push({
        resetAt,
        key: `${providerKey}:${kind}:${new Date(resetAt).toISOString()}`,
        scope
      });
    }
  }
  return entries;
}

function nextLimitsResetBoundary(limits, nowMs = Date.now(), attempted = new Set()) {
  let refreshAt = Infinity;
  let delayMs = Infinity;
  let due = [];
  for (const entry of limitResetBoundaryEntries(limits)) {
    if (attempted.has(entry.key)) continue;
    const candidate = entry.resetAt + (entry.grantExpiry ? 0 : LIMITS_RESET_BOUNDARY_DELAY_MS);
    // The minimum delay for an overdue reset must not defer an imminent expiry.
    const delay = Math.max(entry.grantExpiry ? 0 : LIMITS_RESET_BOUNDARY_MIN_TIMER_MS, candidate - nowMs);
    if (delay < delayMs || (delay === delayMs && candidate < refreshAt)) {
      refreshAt = candidate;
      delayMs = delay;
      due = [];
    } else if (delay !== delayMs || candidate !== refreshAt) continue;
    due.push(entry);
  }
  if (!due.length) return null;
  const scopes = new Map();
  for (const { scope } of due) if (scope) scopes.set(JSON.stringify(scope), scope);
  return {
    refreshAt,
    delayMs: Math.min(LIMITS_RESET_BOUNDARY_MAX_TIMER_MS, delayMs),
    ...(due.some(entry => entry.grantExpiry) ? { grantExpiry: true } : {}),
    keys: due.map(entry => entry.key),
    scopes: [...scopes.values()]
  };
}

function pruneAttemptedResetBoundaries(limits, attempted) {
  const currentKeys = new Set(limitResetBoundaryEntries(limits).map((entry) => entry.key));
  for (const key of attempted) {
    if (!currentKeys.has(key)) attempted.delete(key);
  }
}

module.exports = {
  LIMITS_RESET_BOUNDARY_DELAY_MS,
  LIMITS_RESET_BOUNDARY_MIN_TIMER_MS,
  LIMITS_RESET_BOUNDARY_MAX_TIMER_MS,
  limitResetBoundaryEntries,
  nextLimitsResetBoundary,
  pruneAttemptedResetBoundaries
};
