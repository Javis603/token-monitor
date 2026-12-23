// @ts-check
'use strict';

// Vercel AI Gateway / Token Pass limits from the official read-only credits API.
//
// One GET https://ai-gateway.vercel.sh/v1/credits answers the ordinary Gateway
// wallet, the monthly Token Pass allowance and its optional 5-hour window. The
// response carries no account or team id: the configured key's hash is the
// account view. Keep /v1/report out of quota polling.

const { hashKey } = require('../../hashKey');
const { normalizeLimitProvider } = require('../../limits/core');
const { limitStage } = require('../../limits/failureDetail');
const {
  cleanSecret,
  errorWithStatus,
  numberOrNull,
  providerStatusFromError,
  statusForHttp,
  toIso
} = require('../../limits/providerHelpers');

const VERCEL_CREDITS_URL = 'https://ai-gateway.vercel.sh/v1/credits';
const VERCEL_API_KEY_ENV = ['TOKEN_MONITOR_VERCEL_API_KEY', 'VERCEL_AI_GATEWAY_API_KEY', 'AI_GATEWAY_API_KEY'];
const TOKEN_PASS_WINDOW_ID = 'vercel-token-pass';
const TOKEN_PASS_5H_WINDOW_ID = 'vercel-token-pass-5h';
const GATEWAY_BALANCE_WINDOW_ID = 'vercel-gateway-balance';
const FIVE_HOUR_WINDOW_MINUTES = 5 * 60;
const TOKEN_PASS_LABEL = 'Token Pass';
const TOKEN_PASS_5H_LABEL = '5-hour';

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The configured key, a slot value, or a conventional environment variable.
 * Resolver shape is (env, explicit) because account fields use resolveStyle explicit.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {unknown} [explicitKey]
 */
function vercelApiKey(env = process.env, explicitKey = '') {
  const explicit = cleanSecret(explicitKey);
  if (explicit) return explicit;
  for (const name of VERCEL_API_KEY_ENV) {
    const value = cleanSecret(env?.[name]);
    if (value) return value;
  }
  return '';
}

/**
 * The key hash proves identity for this credential only. This is enough to
 * keep slot replacements from adopting another key's history.
 * @param {string} accountKey
 * @param {Record<string, unknown>} values
 */
function isVercelAccountKey(accountKey, values) {
  return accountSlotKeys(values).includes(accountKey);
}

/** @param {Record<string, unknown>} values */
function accountSlotKeys(values) {
  const key = vercelApiKey({}, values.vercelApiKey);
  return key ? [hashKey('vercel', key)] : [];
}

/** @param {unknown} value */
function nonNegativeNumber(value) {
  const number = numberOrNull(value);
  return number !== null && number >= 0 ? number : null;
}

/** @param {Record<string, any>} value */
function balanceWindow(value) {
  const amount = numberOrNull(value.balance);
  if (amount === null) return null;
  return {
    kind: 'billing',
    metric: 'credits',
    label: 'Gateway balance',
    limitId: GATEWAY_BALANCE_WINDOW_ID,
    remaining: amount,
    currency: 'USD',
    // A top-up wallet has no quota denominator. Never derive a percentage
    // from it or let a missing Pass reading fall back to this wallet amount.
    showMeter: false
  };
}

/** @param {Record<string, any>} tokenPass */
function tokenPassWindows(tokenPass) {
  const windows = [];
  const remaining = nonNegativeNumber(tokenPass.remaining);
  const granted = nonNegativeNumber(tokenPass.granted);
  const resetsAt = toIso(tokenPass.resets_at);
  // granted is present in the live standard-plan reply but not in the current
  // REST field list. Use it only when it is a positive allowance containing
  // remaining; otherwise stay on the amount and show no invented percentage.
  const hasGrant = remaining !== null && granted !== null && granted > 0 && remaining <= granted;
  windows.push({
    kind: 'billing',
    label: TOKEN_PASS_LABEL,
    limitId: TOKEN_PASS_WINDOW_ID,
    remaining,
    currency: 'USD',
    ...(hasGrant ? { limit: granted, used: granted - remaining } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    showMeter: hasGrant,
    // A null remaining is an unreadable Pass, not an exhausted one. The
    // renderers keep the row visible as unknown; no English label goes on the wire.
  });

  // The 5-hour window is a separate limit on the same Pass. Its used and limit are
  // authoritative; the monthly remaining must never be added to or replace it.
  const window = tokenPass.window;
  if (isRecord(window)) {
    const limit = numberOrNull(window.limit);
    const used = nonNegativeNumber(window.used);
    if (limit !== null && limit > 0 && used !== null) {
      const windowResetsAt = toIso(window.resets_at);
      windows.push({
        kind: 'session',
        label: TOKEN_PASS_5H_LABEL,
        limitId: TOKEN_PASS_5H_WINDOW_ID,
        currency: 'USD',
        limit,
        used,
        remaining: Math.max(0, limit - used),
        windowMinutes: FIVE_HOUR_WINDOW_MINUTES,
        ...(windowResetsAt ? { resetsAt: windowResetsAt } : {})
      });
    }
  }
  return windows;
}

/**
 * Parse the /v1/credits body. Throws unavailable when it carries no usable quota.
 * token_pass must be present: null authoritatively means no active Pass, while a
 * missing field is not evidence that a previously valid Pass was cancelled.
 * @param {unknown} body
 * @returns {Record<string, any>[]}
 */
function parseVercelCredits(body) {
  if (!isRecord(body)) throw errorWithStatus('unavailable', 'Vercel credits response is not an object');
  if (!Object.hasOwn(body, 'token_pass')) throw errorWithStatus('unavailable', 'Vercel credits response has no token_pass field');
  const tokenPass = body.token_pass;
  if (tokenPass !== null && !isRecord(tokenPass)) throw errorWithStatus('unavailable', 'Vercel credits response has an invalid token_pass field');
  const windows = [];
  if (tokenPass !== null) windows.push(...tokenPassWindows(tokenPass));
  const wallet = balanceWindow(body);
  if (wallet) windows.push(wallet);
  if (!windows.some((window) => window.remaining !== null && window.remaining !== undefined)) {
    throw errorWithStatus('unavailable', 'Vercel credits response has no usable quota');
  }
  return windows;
}

/**
 * @param {Record<string, any>} [options]
 * @param {Record<string, any>} [deps]
 */
async function fetchVercelLimits(options = {}, deps = {}) {
  const now = (deps.now || Date.now)();
  const updatedAt = new Date(now).toISOString();
  const key = vercelApiKey(deps.env || process.env, options.vercelApiKey);
  const base = { provider: 'vercel', source: 'api', updatedAt };
  if (!key) return normalizeLimitProvider({ ...base, status: 'notConfigured', windows: [] });
  const accountKey = hashKey('vercel', key);
  let passCancelled = false;
  try {
    const response = await (deps.fetch || fetch)(VERCEL_CREDITS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'manual',
      ...(deps.signal ? { signal: deps.signal } : {})
    });
    let body = null;
    if (response.ok) body = await response.json().catch(limitStage('credits'));
    else if (response.status === 402) body = await response.json().catch(() => null);
    // Source-derived: a 402 may still carry a usable Pass. Only a numeric
    // monthly remaining makes that response usable. No live 402 was observed.
    const usablePassOn402 = response.status === 402 && isRecord(body)
      && isRecord(body.token_pass) && nonNegativeNumber(body.token_pass.remaining) !== null;
    if (!response.ok && !usablePassOn402) {
      const error = /** @type {any} */ (errorWithStatus(
        statusForHttp(response.status), `Vercel AI Gateway returned ${response.status}`));
      error.httpStatus = response.status;
      throw error;
    }
    passCancelled = isRecord(body) && Object.hasOwn(body, 'token_pass') && body.token_pass === null;
    const windows = parseVercelCredits(body);
    const unreadablePass = windows.find((window) => window.limitId === TOKEN_PASS_WINDOW_ID && window.remaining === null);
    if (unreadablePass) {
      /** @type {any[]} */
      const previousProviders = Array.isArray(options.previousLimits?.providers) ? options.previousLimits.providers : [];
      const prior = previousProviders.find((/** @type {any} */ row) =>
        row?.provider === 'vercel' && row.accountKey === accountKey
        && Array.isArray(row.windows)
        && row.windows.some((/** @type {any} */ window) => window.limitId === TOKEN_PASS_WINDOW_ID && window.remaining != null));
      if (prior) {
        // Runtime partial-window retention: refresh the available windows but
        // keep the unreadable Pass at its old value and timestamp.
        const normalized = normalizeLimitProvider({
          ...base, accountKey, status: 'ok',
          windows: windows.filter((window) => window !== unreadablePass)
        });
        return normalized && {
          ...normalized,
          invalidateCachedWindowLabels: prior.windows
            .filter((/** @type {any} */ window) => window.limitId !== TOKEN_PASS_WINDOW_ID)
            .map((/** @type {any} */ window) => window.label)
            .filter(Boolean)
        };
      }
    }
    return normalizeLimitProvider({ ...base, accountKey, status: 'ok', windows });
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.noteLimitFailure?.(error, { source: 'api' });
    const unavailable = normalizeLimitProvider({
      ...base,
      accountKey,
      status: providerStatusFromError(error),
      windows: []
    });
    // A 200 can confirm cancellation even when the wallet cannot be read.
    return passCancelled && unavailable
      ? { ...unavailable, invalidateCachedWindowLabels: [TOKEN_PASS_LABEL, TOKEN_PASS_5H_LABEL] }
      : unavailable;
  }
}

module.exports = {
  accountSlotKeys,
  fetchVercelLimits,
  isVercelAccountKey,
  vercelApiKey
};
