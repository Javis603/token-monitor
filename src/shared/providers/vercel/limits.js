// @ts-check
'use strict';

const { hashKey } = require('../../hashKey');
const { normalizeLimitProvider } = require('../../limits/core');
const { cleanSecret, errorWithStatus, numberOrNull, providerStatusFromError, statusForHttp, toIso } = require('../../limits/providerHelpers');

const url = 'https://ai-gateway.vercel.sh/v1/credits';

function vercelApiKey(env = process.env, explicit = '') {
  return [explicit, env.TOKEN_MONITOR_VERCEL_API_KEY, env.VERCEL_AI_GATEWAY_API_KEY, env.AI_GATEWAY_API_KEY]
    .map(cleanSecret).find(Boolean) || '';
}
/** @param {Record<string, any>} values */
function accountSlotKeys(values) {
  const key = vercelApiKey({}, values.vercelApiKey);
  return key ? [hashKey('vercel', key)] : [];
}
/** @param {string} key @param {Record<string, any>} values */
function isVercelAccountKey(key, values) { return accountSlotKeys(values).includes(key); }

/** @param {any} body */
function parseWindows(body) {
  if (!body || !Object.hasOwn(body, 'token_pass')) throw errorWithStatus('unavailable', 'Missing Token Pass field');
  const windows = [];
  const pass = body.token_pass;
  if (pass !== null) {
    const remaining = numberOrNull(pass?.remaining);
    if (remaining === null || remaining < 0) throw errorWithStatus('unavailable', 'Unreadable Token Pass');
    const used = numberOrNull(pass.window?.used), limit = numberOrNull(pass.window?.limit);
    const explicitGrant = numberOrNull(pass.granted);
    // Standard’s five-hour cap is 20% of its prorated monthly grant; trim roundoff at full allowance.
    const granted = explicitGrant !== null && explicitGrant > 0 ? explicitGrant
      : limit !== null && limit > 0 ? Number((limit * 5).toPrecision(15)) : null;
    const metered = granted !== null && Number.isFinite(granted) && granted > 0 && remaining <= granted;
    windows.push({ kind: 'billing', limitId: 'vercel-token-pass', label: 'Token Pass', remaining, currency: 'USD',
      ...(metered ? { used: granted - remaining, limit: granted } : { showMeter: false }),
      resetsAt: toIso(pass.resets_at) });
    if (used !== null && used >= 0 && limit !== null && limit > 0) {
      windows.push({ kind: 'session', limitId: 'vercel-token-pass-5h', label: '5-hour', windowMinutes: 300,
        used, limit, remaining: Math.max(0, limit - used), currency: 'USD', resetsAt: toIso(pass.window.resets_at) });
    }
  }
  const wallet = numberOrNull(body.balance);
  if (wallet !== null) windows.push({ kind: 'billing', metric: 'credits', limitId: 'vercel-gateway-balance',
    label: 'Gateway Credits', currency: 'USD', remaining: wallet, showMeter: false });
  return windows;
}

/** @param {Record<string, any>} [options] @param {Record<string, any>} [deps] */
async function fetchVercelLimits(options = {}, deps = {}) {
  const key = vercelApiKey(deps.env || process.env, options.vercelApiKey);
  const base = { provider: 'vercel', source: 'api', updatedAt: new Date((deps.now || Date.now)()).toISOString(),
    ...(key ? { accountKey: hashKey('vercel', key) } : {}) };
  /** @param {string} status @param {any[]} [windows] */
  const row = (status, windows = []) => normalizeLimitProvider({ ...base, status, windows });
  if (!key) return row('notConfigured');
  try {
    const response = await (deps.fetch || fetch)(url, { method: 'GET', headers: { Authorization: `Bearer ${key}`,
      Accept: 'application/json' }, credentials: 'omit', redirect: 'manual', signal: deps.signal });
    const body = response.ok || response.status === 402 ? await response.json() : null;
    if (!response.ok && !(response.status === 402 && Number.isFinite(numberOrNull(body?.token_pass?.remaining)))) {
      throw Object.assign(errorWithStatus(statusForHttp(response.status), `Vercel returned ${response.status}`), { httpStatus: response.status });
    }
    const windows = parseWindows(body);
    if (windows.length) return row('ok', windows);
    // Null is a confirmed cancellation even if the ordinary wallet is unreadable.
    return { ...row('unavailable'), invalidateCachedWindowLabels: ['Token Pass', '5-hour'] };
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.noteLimitFailure?.(error, { source: 'api' });
    return row(providerStatusFromError(error));
  }
}

module.exports = { fetchVercelLimits, vercelApiKey, accountSlotKeys, isVercelAccountKey };
