// @ts-check
'use strict';

// Gemini app usage query adapted from CodexBar.

const { normalizeLimitProvider } = require('../../limits/core');
const { errorWithStatus, providerStatusFromError, statusForHttp } = require('../../limits/providerHelpers');
const { runWithProbeDeadline } = require('../../probeDeadline');
const { BROWSER_USER_AGENT } = require('../../browserUserAgent');
const { hashKey } = require('../../hashKey');

const ORIGIN = 'https://gemini.google.com';
// The persisted UsagePageQuery the gemini.google.com/usage page sends.
const QUERY_SIGNATURE = '2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=';
const QUERY_VARIABLES = JSON.stringify({
  g1Request: { entrypoints: ['GEMINI_USAGE_SETTINGS_UPGRADE_BANNER'] },
  workspaceRequest: { recommendationsForSurfaceRequests: [] },
  includeUsageLimits: true
});
const QUERY_PATH = '/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery'
  + `?query_signature=${encodeURIComponent(QUERY_SIGNATURE)}&variables=${encodeURIComponent(QUERY_VARIABLES)}`;
// Without a chosen /u/N, try the browser's default account, then the next few.
const AUTOMATIC_ACCOUNT_PREFIXES = ['', '/u/1', '/u/2', '/u/3'];
// gRPC PERMISSION_DENIED / UNAUTHENTICATED: Google answers both for a signed-out
// session and for an account that cannot see Gemini app quotas.
const DENIED_CODES = new Set([7, 16]);
const SESSION_COOKIE = /^(?:SID|__Secure-1PSID|__Secure-3PSID)=.+$/u;

/** @param {unknown} value */
function normalizeGeminiCookieHeader(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return '';
  const pairs = value.trim().replace(/^cookie\s*:\s*/iu, '').split(';').map((part) => part.trim()).filter(Boolean);
  if (!pairs.length
    || pairs.some((part) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/u.test(part))
    || !pairs.some((part) => SESSION_COOKIE.test(part))) return '';
  return pairs.join('; ');
}

/** @param {unknown} value */
function accountIndex(value) {
  const raw = String(value ?? '').trim().replace(/^\/?u\//iu, '');
  return /^\d$/u.test(raw) ? raw : '';
}

// Saving rejects a mistyped number rather than quietly polling the default account.
/** @param {unknown} value */
function normalizeGeminiAccountIndex(value) {
  if (!String(value ?? '').trim()) return '';
  const index = accountIndex(value);
  if (index) return index;
  throw Object.assign(new Error('Gemini account number must be a single digit'), { code: 'GEMINI_ACCOUNT_INDEX_INVALID' });
}

/** @param {Record<string, string | undefined>} env @param {Record<string, any>} options */
function geminiCookie(env = process.env, options = {}) {
  return normalizeGeminiCookieHeader(options.geminiCookie || env.TOKEN_MONITOR_GEMINI_COOKIE || '');
}

/** @param {Record<string, string | undefined>} env @param {Record<string, any>} options */
function geminiAccountIndex(env = process.env, options = {}) {
  return accountIndex(options.geminiAccountIndex || env.TOKEN_MONITOR_GEMINI_ACCOUNT_INDEX || '');
}

function responseChanged() {
  return errorWithStatus('unavailable', 'Gemini app usage response changed');
}

/** @param {unknown} value @returns {Record<string, any>} */
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? /** @type {any} */ (value) : {};

/** @param {Record<string, any>} entry @param {string} path */
function deniedAt(entry, path) {
  const errors = (Array.isArray(entry.errors) ? entry.errors : []).map(object)
    .filter((error) => JSON.stringify(error.path) === path);
  return errors.length > 0 && errors.every((error) => DENIED_CODES.has(object(object(error.extensions).status).code));
}

// Usage sits under the conditional `if_can_see_usage_limits` container; older
// replies put it on `viewer.rpcs` directly. The credits-only
// `if_extra_usage_enabled` sibling never supplies windows.
/** @param {unknown} viewer */
function locateUsage(viewer) {
  const fields = object(viewer);
  const limits = fields.if_can_see_usage_limits;
  if (limits !== null && typeof limits === 'object' && !Array.isArray(limits)) {
    const value = object(object(limits).rpcs).getUsageInfo;
    if (value !== undefined) return { path: '["viewer","if_can_see_usage_limits","rpcs","getUsageInfo"]', value };
  }
  const value = object(fields.rpcs).getUsageInfo;
  return value === undefined ? null : { path: '["viewer","rpcs","getUsageInfo"]', value };
}

/** @param {Record<string, any>} entry */
function deniedContainer(entry) {
  const viewer = object(object(entry.data).viewer);
  if (!Object.hasOwn(viewer, 'if_can_see_usage_limits') || viewer.if_can_see_usage_limits !== null) return false;
  const errors = (Array.isArray(entry.errors) ? entry.errors : []).map(object)
    .filter((error) => Array.isArray(error.path) && error.path[0] === 'viewer' && error.path[1] === 'if_can_see_usage_limits');
  // Only the container itself or its usage RPC count; a denial elsewhere under it is drift.
  const usagePath = (/** @type {unknown[]} */ path) => path.length === 2 || (path.length === 4 && path[2] === 'rpcs' && path[3] === 'getUsageInfo');
  return errors.length > 0 && errors.every((error) => usagePath(error.path) && DENIED_CODES.has(object(object(error.extensions).status).code));
}

/** @param {unknown} value */
function resetTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/u.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Parse one UsagePageQuery reply.
 * `signedOut` and `denied` both mean "this account slot answered nothing";
 * the caller decides whether another slot may still answer.
 * @param {string} text
 * @returns {{ result: 'signedOut' } | { result: 'denied' } | { result: 'ok', windows: object[], planLabel: string }}
 */
function parseGeminiUsageResponse(text) {
  let entries;
  try {
    entries = JSON.parse(String(text).trim().replace(/^\)\]\}'\s*/u, ''));
  } catch {
    throw responseChanged();
  }
  if (!Array.isArray(entries)) throw responseChanged();
  // @defer replies arrive as several chunks; pick the one that carries usage.
  const viewerEntries = entries.map(object).filter((entry) => Object.hasOwn(object(entry.data), 'viewer'));
  if (!viewerEntries.length) throw responseChanged();
  const entry = viewerEntries.find((candidate) => locateUsage(object(candidate.data).viewer))
    || viewerEntries.find(deniedContainer)
    || viewerEntries[0];
  const viewer = object(entry.data).viewer;
  if (viewer === null) return { result: 'signedOut' };
  const located = locateUsage(viewer);
  if (!located) {
    if (deniedContainer(entry)) return { result: 'denied' };
    throw responseChanged();
  }
  if (located.value === null) {
    if (deniedAt(entry, located.path)) return { result: 'denied' };
    throw responseChanged();
  }
  const usage = object(located.value);
  if (!Array.isArray(usage.pools)) throw responseChanged();
  const pools = usage.pools.map(object);
  /** @param {string} type @param {object} shape */
  const window = (type, shape) => {
    const pool = object(pools.find((candidate) => candidate.poolType === type));
    const fraction = pool.percentageUsed;
    if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0) return null;
    // percentageUsed is a fraction of the window, not a percentage.
    return { ...shape, usedPercent: Math.min(100, fraction * 100), resetsAt: resetTime(object(pool.gxu).windowRefreshesAt) };
  };
  const windows = [
    window('GXU_FIVE_HOURLY', { kind: 'session', label: '5-hour', windowMinutes: 300 }),
    window('GXU_WEEKLY', { kind: 'weekly', label: 'Weekly', windowMinutes: 10080 })
  ].filter((candidate) => candidate !== null);
  if (!windows.length) throw errorWithStatus('unavailable', 'Gemini app reported no usage windows');
  return { result: 'ok', windows, planLabel: usage.subscriptionTier === 'TIER1' ? 'Pro' : '' };
}

/** @param {Record<string, any>} options @param {Record<string, any>} deps */
async function fetchGeminiLimits(options = {}, deps = {}) {
  const base = { provider: 'gemini', source: 'web', updatedAt: new Date((deps.now || Date.now)()).toISOString(), windows: [] };
  const env = deps.env || process.env;
  const cookie = geminiCookie(env, options);
  if (!cookie) return normalizeLimitProvider({ ...base, status: 'notConfigured' });
  const index = geminiAccountIndex(env, options);
  // The reply carries no account id. Like other cookie providers, key the row by
  // the stored credential so settings can tie the reading to its saved account;
  // one cookie can hold several Google accounts, so the /u/N choice is part of it.
  // The key is device-local: the catalog does not mark it portable.
  // Without a chosen /u/N this matches the key the environment account row starts with.
  const keyed = { ...base, accountKey: index ? hashKey('gemini', cookie, index) : hashKey('gemini', cookie) };
  try {
    const parsed = await runWithProbeDeadline(async (/** @type {{ signal: AbortSignal }} */ { signal }) => {
      for (const prefix of index ? [`/u/${index}`] : AUTOMATIC_ACCOUNT_PREFIXES) {
        const text = await runWithProbeDeadline(async (/** @type {{ signal: AbortSignal }} */ { signal: requestSignal }) => {
          requestSignal.throwIfAborted();
          const response = await (deps.fetch || fetch)(`${ORIGIN}${prefix}${QUERY_PATH}`, {
            signal: requestSignal, credentials: 'omit', redirect: 'manual',
            headers: { Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9', 'User-Agent': BROWSER_USER_AGENT,
              Cookie: cookie, Referer: `${ORIGIN}/usage` }
          });
          requestSignal.throwIfAborted();
          const location = response.headers?.get?.('location') || '';
          if (/^https:\/\/(?:www\.)?google\.com\/sorry(?:[/?#]|$)/iu.test(location)) {
            // Google wants browser verification; the cookie itself is not proven bad.
            throw errorWithStatus('unavailable', 'Google requires browser verification');
          }
          if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
            throw errorWithStatus('unauthorized', 'Gemini session redirected to sign-in');
          }
          if (response.status !== 200) throw errorWithStatus(statusForHttp(response.status), `Gemini app returned HTTP ${response.status}`);
          const body = await response.text();
          // A signed-out session is served the HTML sign-in shell.
          if (body.trimStart().startsWith('<')) throw errorWithStatus('unauthorized', 'Gemini session signed out');
          return body;
        }, { signal, deadlineMs: deps.geminiRequestTimeoutMs || 8000 });
        signal.throwIfAborted();
        const result = parseGeminiUsageResponse(text);
        if (result.result === 'signedOut') break;
        if (result.result === 'ok') return result;
      }
      // Every slot tried was signed out or cannot see Gemini app quotas.
      throw errorWithStatus('unauthorized', 'No Gemini account in this session reported usage');
    }, { signal: deps.signal, deadlineMs: deps.geminiFetchTimeoutMs || 20000 });
    return normalizeLimitProvider({ ...keyed, windows: parsed.windows, planLabel: parsed.planLabel, status: 'ok' });
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    return normalizeLimitProvider({ ...keyed, status: providerStatusFromError(error) });
  }
}

module.exports = {
  geminiCookie,
  geminiAccountIndex,
  normalizeGeminiCookieHeader,
  normalizeGeminiAccountIndex,
  parseGeminiUsageResponse,
  fetchGeminiLimits
};
