'use strict';

// LongCat limits provider: the pay-as-you-go balance and the token packs the
// web console reports. LongCat exposes neither through its API-key surface
// (`/openai/v1/*` has no balance route and chat responses carry no quota
// headers), so the console session is the only read lane — the same shape as
// StepFun and DeepSeek's web token.

const { hashKey } = require('../../hashKey');
const { normalizeLimitProvider } = require('../../limits/core');
const {
  errorWithStatus,
  numberOrNull,
  providerStatusFromError
} = require('../../limits/providerHelpers');
const { BROWSER_USER_AGENT } = require('../../browserUserAgent');

const LONGCAT_ORIGIN = 'https://longcat.chat';
const LONGCAT_USER_URL = `${LONGCAT_ORIGIN}/api/v1/user-current`;
const LONGCAT_USAGE_URL = `${LONGCAT_ORIGIN}/api/pay/quota/metering/api-usage/summary`;
const LONGCAT_PACKS_URL = `${LONGCAT_ORIGIN}/api/pay/quota/metering/token-packs/summary`;
const LONGCAT_TOKEN_COOKIE = 'passport_token_key';
const LONGCAT_TOKEN_ENV_NAMES = ['TOKEN_MONITOR_LONGCAT_TOKEN', 'LONGCAT_TOKEN'];

// The console only needs `passport_token_key`, but users copy the whole
// `Cookie:` header more often than a single value, so pull the named cookie out
// of a fragment or a full header and accept a bare token as well.
function longcatToken(env = process.env, input = '') {
  // The limits registry calls this as `resolver(env, {[key]: value})` while the
  // fetch path passes the bare token, so accept both shapes.
  const explicit = typeof input === 'string'
    ? input
    : (input && typeof input === 'object' ? input.longcatToken : '');
  const read = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const match = raw.match(/(?:^|[;\s])passport_token_key=([^;\s]+)/iu);
    const candidate = match ? match[1].trim()
      : raw.replace(/^cookie\s*:\s*/iu, '').replace(/^passport_token_key\s*[:=]\s*/iu, '').trim();
    return candidate && !/[\u0000-\u001f\u007f]/u.test(candidate) ? candidate : '';
  };
  const explicitToken = read(explicit);
  if (explicitToken) return explicitToken;
  for (const name of LONGCAT_TOKEN_ENV_NAMES) {
    const token = read(env[name]);
    if (token) return token;
  }
  return '';
}

// The console renders UTC+8 wall-clock strings (`2027-01-21 11:45:13`); a bare
// `Date` parse would read them as local time and drift the expiry by the
// machine's offset, so convert the known offset explicitly.
function parseIsoDateTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour - 8, minute, second));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseTokenPack(lot, label) {
  const remaining = numberOrNull(lot?.remainingToken);
  if (remaining === null) return null;
  const total = numberOrNull(lot?.totalToken);
  const consumed = numberOrNull(lot?.consumedToken);
  const ratio = numberOrNull(lot?.consumedRatio);
  const usedPercent = total !== null && total > 0 && consumed !== null
    ? (consumed / total) * 100
    : ratio !== null ? ratio * 100 : null;
  const resetsAt = parseIsoDateTime(lot?.expireTime);
  return {
    kind: 'billing',
    label,
    ...(total !== null ? { limit: total } : {}),
    remaining,
    ...(usedPercent !== null ? { usedPercent } : {}),
    ...(resetsAt ? { resetsAt } : {})
  };
}

async function fetchJson(url, init, deps) {
  const response = await (deps.fetch || fetch)(url, {
    ...init,
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'application/json',
      ...(init?.headers || {})
    },
    redirect: 'error',
    signal: deps.signal
  });
  if (!response.ok) {
    throw errorWithStatus(
      response.status === 401 || response.status === 403 ? 'unauthorized'
        : response.status === 429 ? 'sourceRateLimited' : 'unavailable',
      `LongCat returned ${response.status}`
    );
  }
  return response.json();
}

async function fetchLongCatLimits(options = {}, deps = {}) {
  const env = deps.env || process.env;
  const updatedAt = new Date((deps.now || Date.now)()).toISOString();
  const base = { provider: 'longcat', source: 'web', updatedAt };
  const token = longcatToken(env, options.longcatToken);
  if (!token) {
    return normalizeLimitProvider({ ...base, status: 'notConfigured', windows: [] });
  }

  const headers = { Cookie: `${LONGCAT_TOKEN_COOKIE}=${token}` };
  try {
    const me = await fetchJson(LONGCAT_USER_URL, { headers }, deps);
    if (!me || me.code !== 0 || !me.data || me.data.loginStatus !== 1) {
      return normalizeLimitProvider({ ...base, status: 'unauthorized', windows: [] });
    }
    const accountKey = hashKey('longcat', String(me.data.userId ?? token));
    const accountLabel = typeof me.data.name === 'string' ? me.data.name.trim() : '';

    const [usageResult, packsResult] = await Promise.allSettled([
      fetchJson(LONGCAT_USAGE_URL, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: '{}'
      }, deps),
      fetchJson(LONGCAT_PACKS_URL, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        // The console sends an empty body for the account's own packs; the
        // per-actor filter it also supports rejects a bare user id with
        // `40000 用量筛选条件无效`, so the empty body is the portable shape.
        body: '{}'
      }, deps)
    ]);
    const usage = usageResult.status === 'fulfilled' ? usageResult.value : null;
    const packs = packsResult.status === 'fulfilled' ? packsResult.value : null;
    if (!usage && !packs) {
      const error = usageResult.status === 'rejected' ? usageResult.reason : packsResult.reason;
      return normalizeLimitProvider({ ...base, accountKey, status: providerStatusFromError(error), windows: [] });
    }

    const windows = [];
    const primary = usage?.data?.paygoBalance?.primary;
    const amount = numberOrNull(primary?.amount);
    const currency = String(primary?.currency || '').trim().toUpperCase() || null;
    if (amount !== null) {
      const statusTip = typeof usage?.data?.statusTip === 'string' ? usage.data.statusTip.trim() : '';
      windows.push({
        kind: 'billing',
        metric: 'credits',
        label: 'Balance',
        remaining: amount,
        ...(currency ? { currency } : {}),
        ...(statusTip ? { detail: statusTip } : {})
      });
    }

    const current = packs?.data?.currentLot;
    if (current) {
      const pack = parseTokenPack(current, current.grantCategory === 'GIFT' ? 'Gift tokens' : 'Token pack');
      if (pack) windows.push(pack);
    }
    for (const lot of packs?.data?.otherLots || []) {
      const pack = parseTokenPack(lot, lot?.grantCategory === 'GIFT' ? 'Other gift tokens' : 'Other tokens');
      if (pack) windows.push({ ...pack, additional: true });
    }

    return normalizeLimitProvider({
      ...base,
      accountKey,
      ...(accountLabel ? { accountLabel } : {}),
      status: 'ok',
      windows,
      ...(amount !== null ? { balance: { amount, ...(currency ? { currency } : {}) } } : {})
    });
  } catch (error) {
    return normalizeLimitProvider({ ...base, status: providerStatusFromError(error), windows: [] });
  }
}

module.exports = { fetchLongCatLimits, longcatToken, parseIsoDateTime, parseTokenPack };