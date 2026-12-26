// @ts-check
'use strict';

const { hashKey } = require('../../hashKey');
const { normalizeLimitProvider } = require('../../limits/core');
const { cleanSecret, errorWithStatus, numberOrNull, providerStatusFromError, statusForHttp, toIso } = require('../../limits/providerHelpers');
const { runWithProbeDeadline } = require('../../probeDeadline');

const url = 'https://ai-gateway.vercel.sh/v1/credits';
const round = (/** @type {number} */ n) => Number(n.toPrecision(15));

function vercelApiKey(env = process.env, explicit = '') {
  return [explicit, env.TOKEN_MONITOR_VERCEL_API_KEY, env.VERCEL_AI_GATEWAY_API_KEY, env.AI_GATEWAY_API_KEY]
    .map(cleanSecret).find(Boolean) || '';
}

/** @param {any} body */
function parseWindows(body) {
  if (!body || !Object.hasOwn(body, 'token_pass')) throw errorWithStatus('unavailable', 'Missing Token Pass field');
  const windows = [];
  const pass = body.token_pass;
  if (pass !== null) {
    const remaining = numberOrNull(pass?.remaining);
    if (remaining === null || remaining < 0) throw errorWithStatus('unavailable', 'Unreadable Token Pass');
    const used = numberOrNull(pass.window?.used), limit = numberOrNull(pass.window?.limit);
    const hasGrant = pass.granted !== undefined && pass.granted !== null && pass.granted !== '';
    // Standard's five-hour cap is 20% of its prorated monthly grant.
    const granted = hasGrant ? numberOrNull(pass.granted)
      : limit !== null && limit > 0 ? round(limit * 5) : null;
    const metered = granted !== null && Number.isFinite(granted) && granted > 0 && remaining <= granted;
    windows.push({ kind: 'billing', metric: 'credits', limitId: 'vercel-token-pass', label: 'Token Pass', remaining, currency: 'USD',
      ...(metered ? { used: round(granted - remaining), limit: granted } : {}),
      showMeter: metered, resetsAt: toIso(pass.resets_at) });
    if (used !== null && used >= 0 && limit !== null && limit > 0) {
      windows.push({ kind: 'session', limitId: 'vercel-token-pass-5h', label: '5-hour', windowMinutes: 300,
        used, limit, remaining: round(Math.max(0, limit - used)), currency: 'USD', resetsAt: toIso(pass.window.resets_at) });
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
    const body = await runWithProbeDeadline(/** @param {{ signal: AbortSignal }} ctx */ async ({ signal }) => {
      const response = await (deps.fetch || fetch)(url, { method: 'GET', headers: { Authorization: `Bearer ${key}`,
        Accept: 'application/json' }, credentials: 'omit', redirect: 'manual', signal });
      const parsed = response.ok || response.status === 402 ? await response.json().catch(() => null) : null;
      const passRemaining = numberOrNull(parsed?.token_pass?.remaining);
      if (!response.ok && !(response.status === 402 && passRemaining !== null && passRemaining >= 0)) {
        throw Object.assign(errorWithStatus(statusForHttp(response.status), `Vercel returned ${response.status}`), { httpStatus: response.status });
      }
      return parsed;
    }, { signal: deps.signal, deadlineMs: Number(deps.fetchTimeoutMs) || 12_000 });
    const windows = parseWindows(body);
    if (windows.some(w => w.limitId === 'vercel-gateway-balance')) return row('ok', windows);
    // Keep a prior Gateway wallet, but replace the Pass and its optional cap together.
    if (windows.length) return { ...row('ok', windows), invalidateCachedWindowLabels: ['5-hour'] };
    // Null is a confirmed cancellation even if the ordinary wallet is unreadable.
    return { ...row('unavailable'), invalidateCachedWindowLabels: ['Token Pass', '5-hour'] };
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.noteLimitFailure?.(error, { source: 'api' });
    return row(providerStatusFromError(error));
  }
}

module.exports = { fetchVercelLimits, vercelApiKey };
