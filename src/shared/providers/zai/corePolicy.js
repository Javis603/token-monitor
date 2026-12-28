// @ts-check
'use strict';

/** @typedef {{period: string, resetsAt: string | null, limit: number, used: number, remaining: number}} ZcodeGrant */

/** @param {ZcodeGrant} grant */
function grantBoundaryKind(grant) {
  if (grant.period === 'one_time') return 'expiry';
  if (grant.period === 'daily') return 'reset';
  return null;
}

/** @param {any} window @param {ZcodeGrant[]} grants */
function summarizeZcodeGrantPool(window, grants) {
  const boundaries = [...new Set(grants.map(grant => grant.resetsAt).filter(Boolean))].sort();
  const [resetsAt] = boundaries;
  const kinds = new Set(grants.filter(grant => grant.resetsAt === resetsAt).map(grantBoundaryKind));
  const boundaryKind = kinds.has(null) ? null : kinds.size > 1 ? 'mixed' : [...kinds][0];
  const daily = boundaries.length === 1 && grants.every(grant => grant.period === 'daily');
  const limit = grants.reduce((total, grant) => total + grant.limit, 0);
  const used = grants.reduce((total, grant) => total + grant.used, 0);
  const remaining = grants.reduce((total, grant) => total + grant.remaining, 0);
  const percent = grants.length === 1 ? 100 - remaining / limit * 100 : used / limit * 100;
  const usedPercent = Math.max(0, Math.min(100, percent));
  const { resetsAt: _reset, boundaryKind: _boundary, windowMinutes: _minutes, zcodeGrants: _grants, ...base } = window;
  return {
    ...base, kind: daily ? 'daily' : 'billing', limit, used, remaining,
    usedPercent, remainingPercent: 100 - usedPercent,
    ...(resetsAt ? { resetsAt, ...(boundaryKind ? { boundaryKind } : {}) } : {}),
    ...(daily ? { windowMinutes: 1440 } : {}),
    ...(grants.some(grant => Number.isFinite(grantExpiryAt(grant))) ? { zcodeGrants: grants } : {})
  };
}

/** @param {any} window */
function isZcodeGrantWindow(window) {
  return Boolean(window?.limitId);
}

/** @param {Pick<ZcodeGrant, 'period' | 'resetsAt'>} grant */
function grantExpiryAt(grant) {
  const expiry = grant.period === 'one_time' ? Date.parse(grant.resetsAt || '') : NaN;
  return Number.isFinite(expiry) ? expiry : Infinity;
}

/** @param {any} window */
function nextZcodeGrantExpiry(window) {
  if (window.zcodeGrants) {
    return window.zcodeGrants.reduce((/** @type {number} */ earliest, /** @type {ZcodeGrant} */ grant) =>
      Math.min(earliest, grantExpiryAt(grant)), Infinity);
  }
  // An older aggregate's boundary can describe just one of its grants.
  return window.boundaryKind === 'expiry' && typeof window.limitId === 'string'
    && window.limitId && !window.limitId.startsWith('zcode-model:')
    ? grantExpiryAt({ period: 'one_time', resetsAt: window.resetsAt }) : Infinity;
}

/** @param {any} row @param {number} now */
function projectZcodeGrants(row, now) {
  let changed = false;
  const windows = (row.windows || []).flatMap((/** @type {any} */ window) => {
    if (!(nextZcodeGrantExpiry(window) <= now)) return [window];
    changed = true;
    if (!window.zcodeGrants) return [];
    const active = window.zcodeGrants.filter((/** @type {ZcodeGrant} */ grant) => grantExpiryAt(grant) > now);
    return active.length > 0 ? [summarizeZcodeGrantPool(window, active)] : [];
  });
  if (!changed) return row;
  return { ...row, windows, ...(windows.length === 0 && row.source === 'oauth' ? { accountLabel: '' } : {}) };
}

module.exports = {
  grantExpiryAt,
  isZcodeGrantWindow,
  projectReadingAt: projectZcodeGrants,
  resetBoundaryKind: (/** @type {any} */ window) => isZcodeGrantWindow(window) ? 'zcode-plan' : null,
  summarizeZcodeGrantPool,
  windowExpiry: nextZcodeGrantExpiry
};
