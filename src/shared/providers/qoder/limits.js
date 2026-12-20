'use strict';

const { isDeepStrictEqual } = require('node:util');
const { normalizeLimitProvider } = require('../../limits/core');
const {
  cleanSecret,
  numberOrNull,
  toIso
} = require('../../limits/providerHelpers');
const { hashKey } = require('../../hashKey');
const { runWithProbeDeadline } = require('../../probeDeadline');
const { BROWSER_USER_AGENT } = require('../../browserUserAgent');

const QODER_FETCH_TIMEOUT_MS = 12_000;

function qoderCookie(env = process.env, options = {}) {
  const explicit = cleanSecret(options.qoderCookie);
  if (explicit) return explicit;
  for (const name of ['QODER_COOKIE', 'TOKEN_MONITOR_QODER_COOKIE']) {
    const raw = cleanSecret(env[name]);
    if (raw) return raw;
  }
  return '';
}

function qoderSite(options = {}, env = process.env) {
  const value = String(options.qoderSite || env.QODER_SITE || env.TOKEN_MONITOR_QODER_SITE || '').trim().toLowerCase();
  if (value === 'cn' || value === 'china' || value.includes('qoder.com.cn')) return 'cn';
  return 'global';
}

function qoderOrigin(site) {
  return site === 'cn' ? 'https://qoder.com.cn' : 'https://qoder.com';
}

function qoderUsageUrl(site = 'global') {
  return `${qoderOrigin(site)}/api/v2/me/usages/big_model_credits`;
}

// The account's own id is the only part of a Qoder session that survives a
// sign-in. The cookie jar is mostly analytics (`_ga`, `_fbp`, `_uetsid`) and a
// session token that rotates, so hashing the whole jar renames the account on
// every re-login and forks its stored quota history. Both the usage payload and
// the `qoderuid` cookie carry the id; keep the cookie hash only as an alias for
// readings recorded before the id was used.
function qoderPayloadUserId(body) {
  const payload = body?.data && typeof body.data === 'object' ? body.data : body;
  return String(read(payload, 'userId', 'user_id') || '').trim();
}

function qoderCookieUserId(cookie) {
  for (const part of String(cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0 || part.slice(0, index).trim() !== 'qoderuid') continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch (_) {
      return part.slice(index + 1).trim();
    }
  }
  return '';
}

// The two sites are separate services with their own quota pools, so the same
// id on each names a different account.
function qoderAccountIdentity(body, sharedBody, cookie, site) {
  const cookieKey = hashKey('qoder', cookie);
  const userId = qoderPayloadUserId(body) || qoderPayloadUserId(sharedBody) || qoderCookieUserId(cookie);
  if (!userId) return { accountKey: cookieKey, accountKeyAliases: [] };
  const accountKey = hashKey('qoder', site, `user:${userId}`);
  return { accountKey, accountKeyPortable: true, accountKeyAliases: accountKey === cookieKey ? [] : [cookieKey] };
}

function qoderUserPlanUrl(site = 'global') {
  return `${qoderOrigin(site)}/api/v1/me/userplan`;
}

function read(obj, camel, snake) {
  return obj?.[camel] ?? obj?.[snake];
}

// A null member quota is meaningful. Preserve it and reject conflicting
// aliases before either spelling can replace the last good team reading.
function readSharedField(payload, camel, snake) {
  const value = payload?.[camel];
  const alias = payload?.[snake];
  if (value === undefined) return alias;
  if (alias !== undefined && !isDeepStrictEqual(value, alias)) {
    throw new Error(`conflicting ${camel} and ${snake}`);
  }
  return value;
}

function planText(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const normalized = raw
    .replace(/^ORGANIZATION_PLAN_TIER_/i, 'PLAN_TIER_')
    .replace(/^PLAN_TIER_/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const known = {
    free: 'Community Edition',
    community: 'Community Edition',
    communityedition: 'Community Edition',
    'community edition': 'Community Edition',
    protrial: 'Pro Trial',
    'pro trial': 'Pro Trial',
    pro: 'Pro',
    proplus: 'Pro+',
    'pro plus': 'Pro+',
    'pro+': 'Pro+',
    ultra: 'Ultra',
    team: 'Teams',
    teams: 'Teams',
    enterprise: 'Enterprise'
  };
  if (known[normalized]) return known[normalized];
  return raw
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\bpro\s+plus\b/i, 'Pro+')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function firstPlanLabel(source) {
  if (!source || typeof source !== 'object') return '';
  for (const field of [
    'plan_tier',
    'planTier',
    'plan',
    'tier',
    'name',
    'product_name',
    'productName',
    'subscription_type',
    'subscriptionType'
  ]) {
    const label = planText(source[field]);
    if (label) return label;
  }
  return '';
}

function parseQoderPlanLabel(body) {
  const direct = firstPlanLabel(body);
  if (direct) return direct;
  const data = body?.data;
  const dataLabel = firstPlanLabel(data);
  if (dataLabel) return dataLabel;
  const subscription = data?.subscription || body?.subscription || null;
  const subscriptionLabel = firstPlanLabel(subscription);
  if (subscriptionLabel) return subscriptionLabel;
  const current = data?.current || data?.currentPlan || data?.current_plan || body?.current || body?.currentPlan || body?.current_plan || null;
  return firstPlanLabel(current);
}

// The plan's next refresh is the shared add-on cycle; the personal quota payload
// may only carry a reset for an allowance this account no longer has.
function parseQoderPlanResetAt(body) {
  const payload = body?.data && typeof body.data === 'object' ? body.data : body;
  return toIso(read(payload, 'nextRefreshDate', 'next_refresh_date'));
}

function quotaSummary(container) {
  return read(container, 'quotaSummary', 'quota_summary') || null;
}

function parseSummary(summary) {
  if (!summary || typeof summary !== 'object') return null;
  const used = numberOrNull(read(summary, 'usedValue', 'used_value'));
  const total = numberOrNull(read(summary, 'limitValue', 'limit_value'));
  const explicitRemaining = numberOrNull(read(summary, 'remainingValue', 'remaining_value'));
  if (used === null || total === null || used < 0 || total < 0) return null;
  const remaining = explicitRemaining === null ? Math.max(0, total - used) : Math.max(0, explicitRemaining);
  const explicitPercentage = numberOrNull(read(summary, 'usagePercentage', 'usage_percentage'));
  const usagePercentage = explicitPercentage === null && total > 0 ? (used / total) * 100 : explicitPercentage;
  return {
    used,
    total,
    remaining,
    usagePercentage: Math.max(0, Math.min(100, usagePercentage ?? (total === 0 ? 100 : 0))),
    unit: String(summary.unit || '').trim()
  };
}

function resetAtOf(payload) {
  const raw = read(payload, 'nextResetAt', 'next_reset_at');
  if (typeof raw === 'number' && raw <= 0) return null;
  return toIso(raw);
}

function creditWindow(label, summary, resetsAt) {
  const usagePercentage = summary.total > 0
    ? (summary.used / summary.total) * 100
    : summary.usagePercentage;
  return {
    kind: 'billing',
    label,
    used: summary.used,
    limit: summary.total,
    remaining: summary.remaining,
    usedPercent: usagePercentage,
    remainingPercent: Math.max(0, Math.min(100, 100 - usagePercentage)),
    resetsAt,
    showMeter: true
  };
}

function parseQoderUsage(body, sharedBody, options = {}) {
  const payload = body?.data && typeof body.data === 'object' ? body.data : body;
  const sharedPayload = sharedBody?.data && typeof sharedBody.data === 'object' ? sharedBody.data : sharedBody;
  const personal = parseSummary(quotaSummary(read(payload, 'totalQuota', 'total_quota')));
  if (!personal) throw new Error('missing totalQuota.quotaSummary');
  const organizationId = readSharedField(sharedPayload, 'organizationId', 'organization_id');
  const sharedQuota = sharedBody === undefined && options.allowInlineShared !== false
    ? read(payload, 'sharedQuota', 'shared_quota')
    : readSharedField(sharedPayload, 'sharedQuota', 'shared_quota');
  const shared = parseSummary(quotaSummary(sharedQuota));
  // Personal accounts can return HTTP 200 with both fields explicitly empty.
  // Missing fields alone must not clear a previously reported team allowance.
  const noOrganization = organizationId === '' && sharedQuota === null;
  if (sharedBody !== undefined && !shared && !noOrganization) throw new Error('missing sharedQuota.quotaSummary');
  // Personal and team allowances are independent pools with their own resets,
  // so they stay separate windows the user can show or hide independently. A
  // zero-limit allowance is omitted rather than drawn as "100% remaining".
  const windows = [];
  if (personal.total > 0) {
    windows.push(creditWindow('Credits', personal, resetAtOf(payload)));
  }
  if (shared?.total > 0) {
    windows.push(creditWindow(
      'Team credits',
      shared,
      resetAtOf(sharedPayload) || options.planResetsAt || null
    ));
  }
  return {
    windows,
    unit: personal.unit || shared?.unit || ''
  };
}

function fetchJsonWithDeadline(url, init, deps = {}) {
  const deadlineMs = Number(deps.qoderFetchTimeoutMs || deps.fetchTimeoutMs || QODER_FETCH_TIMEOUT_MS);
  return runWithProbeDeadline(
    async ({ signal }) => {
      const response = await (deps.fetch || fetch)(url, { ...init, signal });
      const body = response.ok ? await response.json() : null;
      return { response, body };
    },
    { signal: deps.signal, deadlineMs }
  );
}

async function fetchQoderLimits(options = {}, deps = {}) {
  const env = deps.env || process.env;
  const now = (deps.now || Date.now)();
  const updatedAt = new Date(now).toISOString();
  const cookie = qoderCookie(env, options);
  const site = qoderSite(options, env);
  if (!cookie) {
    return normalizeLimitProvider({
      provider: 'qoder',
      source: 'web',
      status: 'notConfigured',
      updatedAt,
      windows: [],
      region: site === 'cn' ? 'cn' : 'global'
    });
  }
  const origin = qoderOrigin(site);
  const headers = {
    Cookie: cookie,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'User-Agent': BROWSER_USER_AGENT,
    Origin: origin,
    Referer: `${origin}/account/usage`,
    'X-Requested-With': 'XMLHttpRequest',
    'Bx-V': '2.5.35'
  };
  try {
    const { response, body } = await fetchJsonWithDeadline(qoderUsageUrl(site), {
      headers
    }, deps);
    if (!response.ok) {
      const error = new Error(`Qoder usage returned ${response.status}`);
      error.status = response.status === 401 || response.status === 403
        ? 'unauthorized'
        : response.status === 429 ? 'sourceRateLimited' : 'unavailable';
      throw error;
    }
    // Organization credits are reported separately from the personal allowance.
    // Only shared_quota is this member's cap; organization_pool is the whole team.
    const { response: sharedResponse, body: sharedBody } = await fetchJsonWithDeadline(
      `${origin}/api/v1/me/organization-shared-usages/big_model_credits`,
      { headers },
      deps
    );
    // A personal account has no organization to report, and a shared-endpoint
    // rejection must not discard a personal allowance that just succeeded.
    // A partial personal result tells the runtime to retain absent team windows.
    // Without a personal allowance, report unavailable to retain last-good data.
    const sharedStatus = sharedResponse.status;
    if (!sharedResponse.ok && sharedStatus !== 403 && sharedStatus !== 404) {
      const personalPayload = body?.data && typeof body.data === 'object' ? body.data : body;
      const hasPersonalCredits = (parseSummary(quotaSummary(
        read(personalPayload, 'totalQuota', 'total_quota')
      ))?.total || 0) > 0;
      if (!(sharedStatus === 401 && hasPersonalCredits)) {
        const error = new Error(`Qoder shared usage returned ${sharedStatus}`);
        error.status = sharedStatus === 429 ? 'sourceRateLimited' : 'unavailable';
        throw error;
      }
    }
    let accountLabel = '';
    let planResetsAt = null;
    try {
      const { response: planResponse, body: planBody } = await fetchJsonWithDeadline(
        qoderUserPlanUrl(site),
        { headers },
        deps
      );
      if (planResponse.ok) {
        accountLabel = parseQoderPlanLabel(planBody);
        planResetsAt = parseQoderPlanResetAt(planBody);
      }
    } catch (_) {}
    const usage = parseQoderUsage(body, sharedResponse.ok ? sharedBody : undefined, {
      planResetsAt,
      allowInlineShared: sharedResponse.ok
    });
    const identity = qoderAccountIdentity(body, sharedResponse.ok ? sharedBody : undefined, cookie, site);
    const result = normalizeLimitProvider({
      provider: 'qoder',
      ...identity,
      accountLabel,
      source: 'web',
      status: 'ok',
      updatedAt,
      windows: usage.windows,
      region: site === 'cn' ? 'cn' : 'global'
    });
    // Internal runtime metadata is consumed before normalization/publication.
    // Retained windows keep their old timestamp and make the row unavailable.
    if (sharedStatus === 401) result.invalidateCachedWindowLabels = [];
    return result;
  } catch (error) {
    return normalizeLimitProvider({
      provider: 'qoder',
      source: 'web',
      status: error?.status === 'timeout' ? 'unavailable' : error?.status || 'unavailable',
      updatedAt,
      windows: [],
      region: site === 'cn' ? 'cn' : 'global'
    });
  }
}

module.exports = {
  isQoderServerAccountKey: (key, values, aliases = []) => Boolean(key && key !== hashKey('qoder', qoderCookie({}, values)) && aliases.includes(hashKey('qoder', qoderCookie({}, values)))),
  QODER_FETCH_TIMEOUT_MS,
  qoderCookie,
  qoderSite,
  qoderOrigin,
  qoderUsageUrl,
  qoderUserPlanUrl,
  parseQoderPlanLabel,
  parseQoderUsage,
  fetchQoderLimits
};
