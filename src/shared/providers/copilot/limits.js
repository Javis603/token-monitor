'use strict';

// GitHub Copilot quota lookup via the Copilot internal usage API.
// The GitHub OAuth token from device flow is used directly here, matching the
// CodexBar implementation this feature was based on.

const { normalizeLimitProvider } = require('../../limits/core');
const {
  cleanSecret,
  errorWithStatus
} = require('../../limits/providerHelpers');
const { hashKey } = require('../../hashKey');

const COPILOT_DEFAULT_HOST = 'github.com';
const COPILOT_USER_AGENT = 'GitHubCopilotChat/0.26.7';
const COPILOT_TOKEN_NAMES = ['COPILOT_API_TOKEN', 'GITHUB_COPILOT_TOKEN'];

function copilotToken(env = process.env, options = {}) {
  const explicit = cleanSecret(options.copilotApiToken || options.copilotToken || '');
  if (explicit) return explicit;
  for (const name of COPILOT_TOKEN_NAMES) {
    const raw = cleanSecret(env[name]);
    if (raw) return raw;
  }
  return '';
}

function normalizedEnterpriseHost(raw) {
  let host = String(raw || '').trim();
  if (!host) return COPILOT_DEFAULT_HOST;
  const withScheme = host.includes('://') ? host : `https://${host}`;
  try {
    const url = new URL(withScheme);
    if (url.hostname) return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch (_) {}
  host = host.replace(/^https?:\/\//i, '').split('/')[0] || host;
  return host.replace(/^\.+|\.+$/g, '').toLowerCase() || COPILOT_DEFAULT_HOST;
}

// Preserve github.com identities used by existing subscriptions and history;
// other GitHub installations have their own namespace.
function copilotAccountKey(seed, host) {
  const normalizedHost = normalizedEnterpriseHost(host);
  return normalizedHost === COPILOT_DEFAULT_HOST
    ? hashKey('copilot', seed)
    : hashKey('copilot', normalizedHost, seed);
}

function isCopilotServerAccountKey(key, values) {
  return Boolean(key && key !== copilotAccountKey(copilotToken({}, values), values.copilotEnterpriseHost));
}

function copilotApiHost(enterpriseHost) {
  const host = normalizedEnterpriseHost(enterpriseHost);
  if (host === COPILOT_DEFAULT_HOST) return 'api.github.com';
  if (host.startsWith('api.')) return host;
  return `api.${host}`;
}

function copilotUsageUrl(enterpriseHost) {
  return `https://${copilotApiHost(enterpriseHost)}/copilot_internal/user`;
}

function decodeNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseQuotaSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const decodedEntitlement = decodeNumber(raw.entitlement);
  const decodedRemaining = decodeNumber(raw.remaining);
  const entitlement = decodedEntitlement ?? 0;
  const remaining = decodedRemaining ?? 0;
  const unlimited = raw.unlimited === true;
  let percentRemaining = 0;
  let hasPercentRemaining = false;
  const decodedPercent = decodeNumber(raw.percent_remaining ?? raw.percentRemaining);
  if (unlimited) {
    percentRemaining = 100;
    hasPercentRemaining = true;
  } else if (decodedPercent !== null) {
    percentRemaining = decodedPercent;
    hasPercentRemaining = true;
  } else if (decodedEntitlement !== null && decodedEntitlement > 0 && decodedRemaining !== null) {
    percentRemaining = (remaining / entitlement) * 100;
    hasPercentRemaining = true;
  }
  return {
    entitlement,
    remaining,
    percentRemaining,
    quotaId: String(raw.quota_id || raw.quotaId || '').trim(),
    hasPercentRemaining,
    unlimited,
    entitlementWasDecoded: decodedEntitlement !== null,
    remainingWasDecoded: decodedRemaining !== null
  };
}

function isPlaceholder(snapshot) {
  if (!snapshot) return true;
  if (snapshot.unlimited) return false;
  if (
    snapshot.entitlement === 0 &&
    snapshot.remaining === 0 &&
    snapshot.percentRemaining === 0 &&
    !snapshot.hasPercentRemaining
  ) return true;
  return snapshot.entitlementWasDecoded &&
    snapshot.remainingWasDecoded &&
    snapshot.entitlement === 0 &&
    snapshot.remaining === 0;
}

function usableQuotaSnapshot(snapshot) {
  if (!snapshot || isPlaceholder(snapshot) || !snapshot.hasPercentRemaining) return null;
  return snapshot;
}

function parseQuotaCounts(raw) {
  if (!raw || typeof raw !== 'object') return { chat: null, completions: null };
  return {
    chat: decodeNumber(raw.chat),
    completions: decodeNumber(raw.completions)
  };
}

function makeQuotaSnapshotFromCounts(monthly, limited, quotaId) {
  if (monthly === null || limited === null) return null;
  const entitlement = Math.max(0, monthly);
  if (entitlement <= 0) return null;
  const remaining = Math.max(0, limited);
  return parseQuotaSnapshot({
    entitlement,
    remaining,
    percent_remaining: Math.max(0, Math.min(100, (remaining / entitlement) * 100)),
    quota_id: quotaId
  });
}

function classifyDynamicQuotaKey(key) {
  const name = String(key || '').toLowerCase();
  if (name.includes('chat')) return 'chat';
  if (name.includes('premium') || name.includes('completion') || name.includes('code')) return 'premium';
  return 'other';
}

function parseDirectQuotaSnapshots(raw) {
  if (!raw || typeof raw !== 'object') return { premium: null, chat: null };
  let premium = usableQuotaSnapshot(parseQuotaSnapshot(raw.premium_interactions));
  let chat = usableQuotaSnapshot(parseQuotaSnapshot(raw.chat));
  if (premium || chat) return { premium, chat };

  let fallbackPremium = null;
  let fallbackChat = null;
  let firstUsable = null;
  for (const [key, value] of Object.entries(raw)) {
    const snapshot = usableQuotaSnapshot(parseQuotaSnapshot(value));
    if (!snapshot) continue;
    if (!firstUsable) firstUsable = snapshot;
    const kind = classifyDynamicQuotaKey(key);
    if (kind === 'chat' && !fallbackChat) fallbackChat = snapshot;
    if (kind === 'premium' && !fallbackPremium) fallbackPremium = snapshot;
  }
  return {
    premium: premium || fallbackPremium,
    chat: chat || fallbackChat || ((!premium && !fallbackPremium && !chat && !fallbackChat) ? firstUsable : null)
  };
}

function parseCopilotUsageResponse(data) {
  const source = data && typeof data === 'object' ? data : {};
  const direct = parseDirectQuotaSnapshots(source.quota_snapshots || source.quotaSnapshots);
  const monthly = parseQuotaCounts(source.monthly_quotas || source.monthlyQuotas);
  const limited = parseQuotaCounts(source.limited_user_quotas || source.limitedUserQuotas);
  return {
    premium: direct.premium || usableQuotaSnapshot(makeQuotaSnapshotFromCounts(monthly.completions, limited.completions, 'completions')),
    chat: direct.chat || usableQuotaSnapshot(makeQuotaSnapshotFromCounts(monthly.chat, limited.chat, 'chat')),
    copilotPlan: String(source.copilot_plan || source.copilotPlan || 'unknown').trim() || 'unknown',
    tokenBasedBilling: source.token_based_billing === true || source.tokenBasedBilling === true,
    quotaResetDate: source.quota_reset_date || source.quotaResetDate || null
  };
}

function parseQuotaResetDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dateOnly) {
    const date = new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function displayPlanLabel(plan) {
  const raw = String(plan || '').trim().toLowerCase();
  if (!raw || raw === 'unknown') return '';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function makeRateWindow(snapshot, resetsAt) {
  if (!snapshot) return null;
  const usedPercent = Math.max(0, 100 - snapshot.percentRemaining);
  return {
    usedPercent,
    remainingPercent: Math.max(0, Math.min(100, snapshot.percentRemaining)),
    resetsAt: snapshot.unlimited ? null : resetsAt,
    resetDescription: usedPercent > 100 ? `${Math.round(usedPercent)}% used` : '',
    showMeter: true
  };
}

function mapCopilotUsageToProvider(usage, meta = {}) {
  const resetsAt = parseQuotaResetDate(usage.quotaResetDate);
  const premium = makeRateWindow(usage.premium, resetsAt);
  const chat = makeRateWindow(usage.chat, resetsAt);
  const windows = [];
  if (premium) windows.push({ kind: 'billing', label: 'Premium', ...premium });
  if (chat) windows.push({ kind: 'billing', label: 'Chat', ...chat });
  return normalizeLimitProvider({
    provider: 'copilot',
    accountKey: meta.accountKey || '',
    accountKeyPortable: meta.accountKeyPortable,
    accountLabel: meta.accountLabel || displayPlanLabel(usage.copilotPlan),
    accountName: meta.accountName || '',
    accountEmail: meta.accountEmail || '',
    source: meta.source || 'api',
    sourceDetail: meta.sourceDetail || '',
    status: windows.length > 0 ? 'ok' : 'unavailable',
    updatedAt: meta.updatedAt,
    windows
  });
}

async function fetchJson(url, headers, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const timeoutMs = Number(deps.fetchTimeoutMs || 12000);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const signals = [deps.signal, controller?.signal].filter(Boolean);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    signal?.throwIfAborted();
    const response = await fetchFn(url, { headers, ...(signal ? { signal } : {}) });
    if (!response.ok) {
      const status = response.status === 401 || response.status === 403
        ? 'unauthorized'
        : response.status === 429
          ? 'sourceRateLimited'
          : 'unavailable';
      throw errorWithStatus(status, `${url} returned ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (deps.signal?.aborted) throw deps.signal.reason;
    if (error?.name === 'AbortError') throw errorWithStatus('unavailable', `${url} timed out`);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function copilotRequestHeaders(token) {
  return {
    Accept: 'application/json',
    Authorization: `token ${token}`,
    'Editor-Version': 'vscode/1.96.2',
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'User-Agent': COPILOT_USER_AGENT,
    'X-Github-Api-Version': '2025-04-01'
  };
}

async function fetchGitHubIdentity(token, deps = {}) {
  const enterpriseHost = deps.copilotEnterpriseHost;
  const url = enterpriseHost && normalizedEnterpriseHost(enterpriseHost) !== COPILOT_DEFAULT_HOST
    ? `https://${copilotApiHost(enterpriseHost)}/user`
    : 'https://api.github.com/user';
  const data = await fetchJson(url, {
    Accept: 'application/json',
    Authorization: `token ${token}`
  }, deps);
  const login = String(data?.login || '').trim();
  const id = data?.id;
  if (!login && id === undefined) throw errorWithStatus('unavailable', 'GitHub identity missing login');
  return { login, id };
}

async function fetchCopilotUsage(token, deps = {}) {
  const data = await fetchJson(copilotUsageUrl(deps.copilotEnterpriseHost), copilotRequestHeaders(token), deps);
  const usage = parseCopilotUsageResponse(data);
  if (!usage.premium && !usage.chat) {
    if (usage.tokenBasedBilling) return usage;
    throw errorWithStatus('unavailable', 'Copilot usage response missing usable quotas');
  }
  return usage;
}

function providerStatusFromError(error) {
  const status = error && error.status;
  if (['disabled', 'notConfigured', 'unauthorized', 'rateLimited', 'sourceRateLimited', 'unavailable', 'error'].includes(status)) {
    return status;
  }
  return 'unavailable';
}

// Saved profiles share the credential store with other multi-token providers.
// Keep the legacy setting as a virtual profile until the user removes it.
function copilotProfiles(options = {}, env = {}) {
  const profiles = Object.create(null);
  for (const [id, value] of Object.entries(options.copilotProfiles || {})) {
    const token = copilotToken({}, { copilotApiToken: value?.token });
    if (!token || id === 'environment') continue;
    const enterpriseHost = normalizedEnterpriseHost(value.enterpriseHost || options.copilotEnterpriseHost
      || env.COPILOT_ENTERPRISE_HOST || env.GITHUB_ENTERPRISE_HOST);
    profiles[id] = { token, enabled: value.enabled !== false, enterpriseHost,
      accountKey: String(value.accountKey || ''), accountName: String(value.accountName || '') };
  }
  const token = copilotToken({}, options);
  if (token && !Object.values(profiles).some(profile => profile.token === token)) {
    let id = 'legacy';
    while (Object.hasOwn(profiles, id)) id += '-legacy';
    const enterpriseHost = normalizedEnterpriseHost(options.copilotEnterpriseHost || env.COPILOT_ENTERPRISE_HOST || env.GITHUB_ENTERPRISE_HOST);
    profiles[id] = { token, enabled: true, enterpriseHost, accountKey: '', accountName: '' };
  }
  return profiles;
}

function configuredCopilotAccounts(options = {}, deps = {}) {
  const profiles = copilotProfiles(options, deps.env || process.env);
  const accounts = Object.entries(profiles).map(([id, profile]) => ({ id, ...profile }));
  // Preserve the existing settings-over-environment precedence, even if disabled.
  if (!accounts.length) {
    const env = deps.env || process.env;
    const token = copilotToken(env);
    if (token) accounts.push({ id: 'environment', token, enabled: true,
      enterpriseHost: normalizedEnterpriseHost(options.copilotEnterpriseHost || env.COPILOT_ENTERPRISE_HOST || env.GITHUB_ENTERPRISE_HOST),
      accountKey: '', accountName: '' });
  }
  return accounts;
}

// Only a full provider observation may replace a provisional identity. Scoped
// probes keep the selected row key until that observation; the runtime consumes
// these explicit removals before publishing or syncing the remaining rows.
function retireCopilotFallbacks(rows, accounts, options) {
  if (options.limitRefreshScope?.provider === 'copilot' && options.limitRefreshScope.accountKey) return rows;
  const previous = new Set((options.previousLimits?.providers || []).map(row => row.accountKey));
  const current = new Set(rows.map(row => row.accountKey));
  const retired = new Set(accounts.map(account => copilotAccountKey(account.token, account.enterpriseHost))
    .filter(key => previous.has(key) && !current.has(key)));
  return [...rows, ...[...retired].map(accountKey => ({ provider: 'copilot', accountKey, removed: true }))];
}

async function fetchCopilotLimits(options = {}, deps = {}) {
  // A credential draft must be judged on its own, even during legacy migration.
  if (deps.probe) return fetchCopilotAccountLimits(options, deps);
  if (deps.copilotLegacyAccountKey) return fetchCopilotAccountLimits({ ...options,
    accountKey: deps.copilotLegacyAccountKey, accountName: deps.copilotLegacyAccountName }, deps);
  const scope = options.limitRefreshScope?.provider === 'copilot' ? options.limitRefreshScope : null;
  const configured = configuredCopilotAccounts(options, deps);
  const scopedKey = account => scope?.accountKey === copilotAccountKey(account.token, account.enterpriseHost) ? scope.accountKey : '';
  // Keep the original single-account return shape unless a provisional row
  // must be retired through the runtime's internal removal marker.
  if (!Object.keys(options.copilotProfiles || {}).length) {
    const key = configured[0] ? scopedKey(configured[0]) : '';
    const row = await fetchCopilotAccountLimits(key ? { ...options, scopedAccountKey: key } : options, deps);
    // The slot dispatcher validates scoped answers and can recover a held provisional key.
    if (scope?.accountKey && row.accountKey !== scope.accountKey && !deps.accountSlotSaved) return [];
    const rows = retireCopilotFallbacks([row], configured, options);
    return rows.length === 1 ? row : rows;
  }
  const seenCredentials = new Set();
  // An unbound duplicate must not hide the scoped profile's saved identity
  // when GitHub cannot answer either the identity or quota request.
  const prioritized = scope?.accountKey
    ? [...configured].sort((a, b) => Number(b.accountKey === scope.accountKey) - Number(a.accountKey === scope.accountKey))
    : configured;
  const accounts = prioritized.filter(account => {
    if (!account.enabled || (scope?.accountKey && account.accountKey && account.accountKey !== scope.accountKey)) return false;
    const fingerprint = copilotAccountKey(account.token, account.enterpriseHost);
    if (seenCredentials.has(fingerprint)) return false;
    seenCredentials.add(fingerprint);
    return true;
  });
  const rows = await Promise.all(accounts.map(account => fetchCopilotAccountLimits({
    copilotApiToken: account.token, copilotEnterpriseHost: account.enterpriseHost,
    accountKey: account.accountKey, scopedAccountKey: scopedKey(account), accountName: account.accountName, sourceDetail: 'managed'
  }, deps)));
  const seen = new Set();
  const selected = rows.filter(row => {
    if (scope?.accountKey && row.accountKey !== scope.accountKey) return false;
    if (seen.has(row.accountKey)) return false;
    seen.add(row.accountKey);
    return true;
  });
  return retireCopilotFallbacks(selected, accounts, options);
}

async function fetchCopilotAccountLimits(options = {}, deps = {}) {
  const env = deps.env || process.env;
  const nowMs = (deps.now || Date.now)();
  const updatedAt = new Date(nowMs).toISOString();
  const token = copilotToken(env, options);
  const enterpriseHost = options.copilotEnterpriseHost || env.COPILOT_ENTERPRISE_HOST || env.GITHUB_ENTERPRISE_HOST || '';
  const requestDeps = { ...deps, copilotEnterpriseHost: enterpriseHost };
  // Remember the last resolved identity for this token and host. A saved
  // legacy key can stay in use, but a later lookup failure must not make it
  // linkable again after GitHub has identified the credential.
  const runtimeState = deps.providerRuntimeState;
  const fingerprint = hashKey('copilot-credential', normalizedEnterpriseHost(enterpriseHost), token);
  const identityCacheKey = `copilot:legacy-identity:${fingerprint}`;
  const previous = runtimeState?.get(identityCacheKey);
  const remembered = previous?.fingerprint === fingerprint ? previous : null;
  const credentialKey = copilotAccountKey(token, enterpriseHost);
  const savedSlot = deps.copilotSavedSlotIdentity;
  // Legacy slot imports could mark a token hash as a server key. Reuse a
  // saved key only when it also matches the stored GitHub login or user ID.
  const savedIdentity = savedSlot?.accountName && savedSlot.accountKey !== credentialKey
    && savedSlot.accountKey === copilotAccountKey(savedSlot.accountName, enterpriseHost) ? savedSlot : null;
  const knownIdentity = remembered || savedIdentity;

  if (!token) {
    return normalizeLimitProvider({
      provider: 'copilot',
      source: 'api',
      status: 'notConfigured',
      updatedAt,
      windows: []
    });
  }

  try {
    const [usage, identity] = await Promise.all([
      fetchCopilotUsage(token, requestDeps),
      fetchGitHubIdentity(token, requestDeps).catch(() => ({ login: '', id: null }))
    ]);
    const login = String(identity.login || '').trim();
    const accountSeed = login || (identity.id != null ? String(identity.id) : '');
    const resolvedName = deps.accountSlotId ? accountSeed : login;
    if (accountSeed) {
      runtimeState?.set(identityCacheKey, {
        fingerprint, accountKey: copilotAccountKey(accountSeed, enterpriseHost), accountName: resolvedName
      });
    }
    const accountKey = options.accountKey || options.scopedAccountKey || (accountSeed ? copilotAccountKey(accountSeed, enterpriseHost) : knownIdentity?.accountKey) || credentialKey;
    // A legacy profile can retain an earlier token hash. Verify the selected
    // key against a GitHub identity, including the login saved with a profile.
    const credentialFallback = accountKey === credentialKey;
    const identitySeeds = [login, identity.id == null ? '' : String(identity.id), options.accountName];
    const verified = !credentialFallback && (accountKey === knownIdentity?.accountKey
      || identitySeeds.some(seed => seed && accountKey === copilotAccountKey(seed, enterpriseHost)));
    // An imported credential key cannot tell us whether a previous process
    // already identified this account. Environment credentials have no saved
    // identity to consult on restart, so their fallback keys cannot be linked.
    const pairableFallback = credentialFallback && !options.accountKey && !savedSlot && !accountSeed && copilotToken({}, options)
      && runtimeState?.get(identityCacheKey)?.fingerprint !== fingerprint
      && normalizedEnterpriseHost(enterpriseHost) === COPILOT_DEFAULT_HOST;
    return mapCopilotUsageToProvider(usage, {
      accountKey,
      ...(verified || pairableFallback ? { accountKeyPortable: verified } : {}),
      accountLabel: displayPlanLabel(usage.copilotPlan),
      accountName: resolvedName || options.accountName || knownIdentity?.accountName,
      accountEmail: '',
      updatedAt,
      source: 'api',
      sourceDetail: deps.accountSlotSaved ? 'managed' : options.sourceDetail
    });
  } catch (error) {
    if (deps.signal?.aborted) throw deps.signal.reason;
    return normalizeLimitProvider({
      provider: 'copilot',
      // The slot dispatcher owns the saved identity when the server cannot
      // answer; a token hash must not replace that identity on a failed call.
      accountKey: options.accountKey || options.scopedAccountKey || knownIdentity?.accountKey || (deps.accountSlotSaved ? '' : copilotAccountKey(token, enterpriseHost)),
      accountName: options.accountName || knownIdentity?.accountName || '',
      source: 'api',
      sourceDetail: deps.accountSlotSaved ? 'managed' : options.sourceDetail,
      status: providerStatusFromError(error),
      updatedAt,
      windows: []
    });
  }
}

module.exports = {
  COPILOT_DEFAULT_HOST,
  copilotToken,
  isCopilotServerAccountKey,
  copilotAccountKey,
  copilotProfiles,
  configuredCopilotAccounts,
  fetchCopilotAccountLimits,
  fetchGitHubIdentity,
  normalizedEnterpriseHost,
  copilotApiHost,
  copilotUsageUrl,
  parseQuotaSnapshot,
  isPlaceholder,
  parseCopilotUsageResponse,
  parseQuotaResetDate,
  mapCopilotUsageToProvider,
  fetchCopilotUsage,
  fetchCopilotLimits
};
