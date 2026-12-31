// @ts-check
'use strict';

const { createOutboundFetch } = require('../../outboundFetch');
const { hashKey } = require('../../hashKey');
const { normalizeLimitProvider } = require('../../limits/core');
const { runWithProbeDeadline } = require('../../probeDeadline');
const {
  cleanSecret,
  errorWithStatus,
  numberOrNull,
  providerStatusFromError,
  statusForHttp,
  toIso
} = require('../../limits/providerHelpers');

const TRUSTEDROUTER_KEY_URL = 'https://api.trustedrouter.com/v1/key';
// Account endpoints are served by the website's host, not by the API's.
const TRUSTEDROUTER_CREDITS_URL = 'https://trustedrouter.com/v1/credits';

// The credits are an extra: a stalled read must not use up the whole check's
// deadline and lose the key's own reading.
const TRUSTEDROUTER_CREDITS_TIMEOUT_MS = 6_000;

// A key can carry a cap per UTC period next to its all-time `limit`.
const PERIOD_LIMITS = Object.freeze([
  { period: 'daily', kind: 'session', label: 'Daily limit' },
  { period: 'weekly', kind: 'weekly', label: 'Weekly limit' },
  { period: 'monthly', kind: 'billing', label: 'Monthly limit' }
]);

function trustedrouterToken(env = process.env, explicitKey = '') {
  return cleanSecret(explicitKey)
    || cleanSecret(env.TOKEN_MONITOR_TRUSTEDROUTER_API_KEY)
    || cleanSecret(env.TRUSTEDROUTER_API_KEY);
}

/** @param {string} url @param {string} apiKey @param {Record<string, any>} deps */
async function requestData(url, apiKey, deps) {
  const fetchFn = createOutboundFetch(deps.env || process.env, deps);
  const response = await fetchFn(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'X-Title': 'Token Monitor'
    },
    signal: deps.signal
  });
  if (!response?.ok) {
    throw errorWithStatus(statusForHttp(Number(response?.status)), `TrustedRouter request failed (${response?.status || 'unknown'})`);
  }
  const data = (await response.json())?.data;
  if (!data || typeof data !== 'object') throw errorWithStatus('unavailable', 'TrustedRouter returned no data');
  return data;
}

/** @param {any} limitValue @param {any} remainingValue @param {any} usedValue */
function meter(limitValue, remainingValue, usedValue) {
  const limit = numberOrNull(limitValue);
  if (limit === null || limit <= 0) return null;
  // The service's own remaining figure also counts requests still running.
  const reported = numberOrNull(remainingValue);
  const spent = numberOrNull(usedValue);
  if (reported === null && spent === null) return null;
  const remaining = Math.min(limit, Math.max(0, reported ?? limit - Number(spent)));
  return { used: limit - remaining, limit, remaining, showMeter: true };
}

/** @param {any} data */
function keyWindows(data) {
  const windows = [];
  for (const { period, kind, label } of PERIOD_LIMITS) {
    const quota = meter(data?.[`limit_${period}`], data?.[`limit_${period}_remaining`], data?.[`usage_${period}`]);
    if (quota) windows.push({ kind, label, ...quota, resetsAt: toIso(data[`limit_${period}_resets_at`]) });
  }
  const total = meter(data?.limit, data?.limit_remaining, data?.usage);
  if (total) windows.push({ kind: 'billing', label: 'API key limit', ...total });
  return windows;
}

/** @param {any} data */
function creditsWindow(data) {
  const limit = numberOrNull(data?.total_credits);
  const spent = numberOrNull(data?.total_usage);
  if (limit === null || limit < 0 || spent === null || spent < 0) return null;
  // `available` leaves out what running requests have reserved.
  const remaining = Math.max(0, numberOrNull(data?.available) ?? limit - spent);
  return {
    kind: 'billing',
    metric: 'credits',
    label: 'Credits',
    used: Math.max(0, limit - remaining),
    limit,
    remaining,
    usedPercent: limit > 0 ? Math.min(100, Math.max(0, (1 - remaining / limit) * 100)) : 100,
    showMeter: true
  };
}

/** @param {string} apiKey @param {Record<string, any>} deps */
async function requestCredits(apiKey, deps) {
  return runWithProbeDeadline(
    (/** @type {{ signal: AbortSignal }} */ { signal }) => requestData(TRUSTEDROUTER_CREDITS_URL, apiKey, { ...deps, signal }),
    {
      signal: deps.signal,
      deadlineMs: Number(deps.trustedrouterCreditsTimeoutMs || TRUSTEDROUTER_CREDITS_TIMEOUT_MS)
    }
  );
}

/** @param {Record<string, any>} [options] @param {Record<string, any>} [deps] */
async function fetchTrustedRouterLimits(options = {}, deps = {}) {
  const apiKey = trustedrouterToken(deps.env || process.env, options.trustedrouterApiKey);
  const base = {
    provider: 'trustedrouter',
    source: 'api',
    updatedAt: new Date((deps.now || Date.now)()).toISOString(),
    ...(apiKey ? { accountKey: hashKey('trustedrouter', apiKey) } : {})
  };
  if (!apiKey) return normalizeLimitProvider({ ...base, status: 'notConfigured', windows: [] });
  let key;
  try {
    key = await requestData(TRUSTEDROUTER_KEY_URL, apiKey, deps);
  } catch (error) {
    return normalizeLimitProvider({ ...base, status: providerStatusFromError(error), windows: [] });
  }
  // Only a management key may read the account's credits. The key's own
  // reading stands when they cannot be read.
  const credits = key.management === true
    ? creditsWindow(await requestCredits(apiKey, deps).catch((error) => {
      deps.noteLimitFailure?.(error, { source: 'api', stage: 'credits' });
      return null;
    }))
    : null;
  return normalizeLimitProvider({
    ...base,
    planLabel: key.management === true ? 'Management' : '',
    status: 'ok',
    windows: [...keyWindows(key), credits].filter(Boolean),
    balance: {
      amount: credits ? credits.remaining : null,
      currency: 'USD',
      todaySpend: numberOrNull(key.usage_daily),
      weekSpend: numberOrNull(key.usage_weekly),
      monthSpend: numberOrNull(key.usage_monthly),
      allTimeSpend: numberOrNull(key.usage)
    }
  });
}

module.exports = {
  TRUSTEDROUTER_CREDITS_URL,
  TRUSTEDROUTER_KEY_URL,
  fetchTrustedRouterLimits,
  trustedrouterToken
};
