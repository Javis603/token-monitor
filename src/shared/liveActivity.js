'use strict';

// Live Activity content state v4: the Hub push builder emits data only — usage,
// quota and running agents — and the iOS widget extension owns every
// presentation choice (layout, currency, language), reading it from the app
// group. Nothing presentational crosses the wire, so a new layout option never
// needs a Hub change. Keep the field names identical to the Swift
// TokenMonitorActivityAttributes.ContentState.

const { dailyRangeKeys, decodeFixedRangePeriod, rangesMatchDeviceDay } = require('./fixedRangeSync');
const { hasCurrentFixedRangeObservation } = require('./fixedRangeUploads');
const { mergePeriods, isPeriodExpired } = require('./usage');
const { creditsMeterPercent } = require('./limits/balanceDisplay');
const { LIMIT_PROVIDER_IDS } = require('./limits/providers');
const { limitWindowLabel } = require('./limits/windowLabels');
const { RUNNING_WINDOW_MS, sessionActivityState, liveActivityExpiryAt, isArchivedSession, isGrokBotSession,
  canReplaceLiveActivity, normalizeLiveActivity, sessionWithActivity, sessionGroupingPlan } = require('./sessionLive');

// Leave room for the APNs envelope and the fixed Activity attributes.
const MAX_CONTENT_STATE_BYTES = 3500;

const DATE_REFERENCE_SECONDS = 978307200;
const STALE_AGE_SECONDS = 15 * 60;
// Record limits bound work; fitting the serialized UTF-8 state below enforces
// the separate ActivityKit/APNs byte limits. Explicit sources take priority.
const RANKED_QUOTAS = 3;
const MAX_QUOTAS = 8;
const MAX_WINDOWS = 3;
const MAX_ACCOUNTS_PER_PROVIDER = 3;
const MAX_AGENT_CLIENTS = 3;
const MAX_HIDDEN_PROVIDERS = 64;
const MAX_REFERENCES = 8;

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.replace(/[%,$]/g, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizedString(value, maxLength = 128) {
  const text = String(value || '').trim();
  return text ? text.slice(0, maxLength) : '';
}

function normalizedProvider(value) {
  const provider = normalizedString(value, 64).toLowerCase();
  return provider || null;
}

function normalizeLiveActivityRegistration(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid_live_activity_registration');
  }
  const activityID = typeof input.activityID === 'string' ? input.activityID.trim() : '';
  const token = typeof input.token === 'string' ? input.token.trim().toLowerCase() : '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(activityID) || !/^(?:[0-9a-f]{2}){16,2048}$/.test(token)) {
    throw new Error('invalid_live_activity_registration');
  }

  const raw = input.preferences && typeof input.preferences === 'object'
    ? input.preferences
    : {};
  const ids = (value, max, normalize) => [...new Set((Array.isArray(value) ? value : [])
    .filter((id) => typeof id === 'string').map(normalize).filter(Boolean))].slice(0, max);

  return {
    activityID,
    token,
    registeredAt: new Date().toISOString(),
    preferences: {
      liveActivityEnabled: raw.liveActivityEnabled !== false,
      hiddenLimitProviders: ids(raw.hiddenLimitProviders, MAX_HIDDEN_PROVIDERS, normalizedProvider),
      // Providers and accounts the device layout names explicitly; the Hub
      // includes them beside the ranked records so every slot can resolve.
      providerIDs: ids(raw.providerIDs, MAX_REFERENCES, normalizedProvider),
      accountKeys: ids(raw.accountKeys, MAX_REFERENCES, (key) => normalizedString(key, 128))
    }
  };
}

function providerWindowRemaining(provider, window) {
  if (window?.metric === 'credits') return creditsMeterPercent(provider, window, {
    inferBalance: !['ollama', 'mistral'].includes(provider?.provider) || window.showMeter !== false
  });
  const explicit = asNumber(window?.remainingPercent);
  if (explicit !== null) return clamp(explicit, 0, 100);
  const usedPercent = asNumber(window?.usedPercent);
  return usedPercent === null ? null : clamp(100 - usedPercent, 0, 100);
}

function displayWindows(provider) {
  return (Array.isArray(provider?.windows) ? provider.windows : []).filter((window) => (
    window?.metric === 'credits'
      || providerWindowRemaining(provider, window) !== null
      || asNumber(window?.remaining) !== null
      || asNumber(window?.used) !== null
      || String(window?.detail || '').trim() !== ''
  ));
}

// The shared views show the canonical lanes only; promo/additional windows
// never reach the island or lock screen.
function canonicalWindows(provider) {
  return displayWindows(provider).filter((window) => window?.additional !== true);
}

function lowestRemaining(provider) {
  const values = canonicalWindows(provider)
    .map((window) => providerWindowRemaining(provider, window))
    .filter((value) => value !== null);
  return values.length ? Math.min(...values) : null;
}

function providerStatus(provider) {
  return normalizedProvider(provider?.status) || 'ok';
}

function catalogIndex(provider) {
  const index = LIMIT_PROVIDER_IDS.indexOf(normalizedProvider(provider?.provider));
  return index === -1 ? LIMIT_PROVIDER_IDS.length : index;
}

function compareRemaining(left, right) {
  const leftRemaining = lowestRemaining(left);
  const rightRemaining = lowestRemaining(right);
  if (leftRemaining !== null && rightRemaining !== null && leftRemaining !== rightRemaining) {
    return leftRemaining - rightRemaining;
  }
  if (leftRemaining !== null && rightRemaining === null) return -1;
  if (leftRemaining === null && rightRemaining !== null) return 1;
  return catalogIndex(left) - catalogIndex(right);
}

// Identical to the Swift ranking: healthy (status ok / absent) non-stale
// providers first, lowest canonical remaining % wins, ties and meterless rows
// fall back to the default catalog order.
function rankedProviders(stats, preferences) {
  const hidden = new Set(preferences?.hiddenLimitProviders || []);
  const providers = (Array.isArray(stats?.limits?.providers) ? stats.limits.providers : [])
    .filter((provider) => {
      const id = normalizedProvider(provider?.provider);
      return id && !hidden.has(id);
    });
  const healthy = (provider) => providerStatus(provider) === 'ok' && provider?.stale !== true;
  return [
    ...providers.filter(healthy).sort(compareRemaining),
    ...providers.filter((provider) => !healthy(provider)).sort(compareRemaining)
  ];
}

// The records a push carries: the three most constrained, then each named
// provider's lowest accounts, named accounts and the recent client's records.
function matchesAccount(provider, key) {
  const account = normalizedString(provider.accountKey, 128);
  return account === key || (provider.provider === 'alibaba' && account
    && key === account + ':' + (provider.region || 'cn'));
}

function liveActivityProviders(stats, preferences, recentClient) {
  const ranked = rankedProviders(stats, preferences);
  // Explicit accounts cannot be displaced by automatic/provider fillers.
  const selected = [];
  const add = (provider) => {
    if (provider && !selected.includes(provider) && selected.length < MAX_QUOTAS) selected.push(provider);
  };
  for (const key of preferences?.accountKeys || []) {
    add(ranked.find((provider) => matchesAccount(provider, key)));
  }
  ranked.slice(0, RANKED_QUOTAS).forEach(add);
  const named = [...(preferences?.providerIDs || []), recentClient].filter(Boolean);
  // Reserve one record per named provider before filling extra accounts.
  for (const id of named) add(ranked.find((provider) => normalizedProvider(provider.provider) === id));
  for (const id of named) {
    ranked.filter((provider) => normalizedProvider(provider.provider) === id)
      .slice(0, MAX_ACCOUNTS_PER_PROVIDER).forEach(add);
  }
  return ranked.filter((provider) => selected.includes(provider));
}

// Each activity snapshot uses only rows matching the same device observation.
// Fetch one daily slice at a time from the persisted revision. Inline rows
// remain authoritative, including their more recent live observations.
async function recoverActivityDevice(device, index, readPage, nowMs) {
  const day = device.periodWindows?.today?.key;
  if (!index?.revision || !hasCurrentFixedRangeObservation(device)
    || index.observedAt !== device.updatedAt || !day || !Object.hasOwn(index.ranges, day)
    || !rangesMatchDeviceDay(index.ranges, day)) return device;

  const omitted = { ...device.sessionDetailsOmitted };
  const names = ['today', 'month'].filter(name => omitted[name] > 0 && !isPeriodExpired(device, name, nowMs));
  if (!names.length) return device;
  const dates = dailyRangeKeys({ start: names.includes('month') ? day.slice(0, 7) + '-01' : day, end: day });
  const slices = [];
  let today;
  let monthComplete = true;
  for (const date of dates) {
    const range = index.ranges[date];
    if (!range || range.start !== date || range.end !== date || !range.sessions) continue;
    const pages = await Promise.all(Array.from({ length: range.pageCount }, (_, i) => readPage(range.firstPage + i)));
    const slice = pages.every(Array.isArray) ? decodeFixedRangePeriod(index.ranges, pages, date) : null;
    if (slice) {
      const rows = { sessions: slice.sessions };
      slices.push(rows);
      if (date === day) today = rows;
    } else {
      monthComplete = false;
    }
  }
  const periods = { ...device.periods };
  for (const name of names) {
    if (name === 'month' && !monthComplete) continue;
    const inline = periods[name]?.sessions || {};
    const paged = name === 'today' ? today?.sessions || {} : mergePeriods(...slices).sessions;
    const missing = Object.entries(paged).filter(([key]) => !Object.hasOwn(inline, key));
    if (missing.length > omitted[name]) continue;
    periods[name] = { ...periods[name], sessions: { ...inline, ...Object.fromEntries(missing) } };
    omitted[name] -= missing.length;
  }
  return { ...device, periods, sessionDetailsOmitted: omitted };
}

function sourceTimestamp(value, nowMs) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= nowMs ? parsed : null;
}

function appleSeconds(timestampMs) {
  return timestampMs === null ? null
    : Math.floor(timestampMs / 1000) - DATE_REFERENCE_SECONDS;
}

// The top-level timestamp describes the usage feed (devices first, then the
// stats envelope) — the quota carries its own updatedAt/stale.
function activitySource(stats, nowMs) {
  const devices = Array.isArray(stats?.devices) ? stats.devices : [];
  let milliseconds;
  let stale;
  if (devices.length) {
    const timestamps = devices.map((device) => sourceTimestamp(device?.updatedAt, nowMs))
      .filter((value) => value !== null);
    milliseconds = timestamps.length ? Math.max(...timestamps) : null;
    stale = devices.every((device) => device?.stale === true);
  } else {
    milliseconds = sourceTimestamp(stats?.updatedAt, nowMs);
    stale = false;
  }
  return {
    // An unknown source must never acquire the transport's current timestamp.
    updatedAt: appleSeconds(milliseconds) ?? -DATE_REFERENCE_SECONDS,
    sourceStale: stale || milliseconds === null || nowMs - milliseconds >= STALE_AGE_SECONDS * 1000
  };
}

function liveActivityStaleDate(contentState, timestamp) {
  const updatedAt = contentState?.updatedAt;
  const sourceSeconds = typeof updatedAt === 'number' && Number.isFinite(updatedAt)
    ? Math.floor(updatedAt + DATE_REFERENCE_SECONDS)
    : null;
  if (sourceSeconds === null || sourceSeconds > timestamp) return timestamp;
  const deadline = sourceSeconds + STALE_AGE_SECONDS;
  // Explicit stale status can precede the fifteen-minute age threshold.
  return contentState?.sourceStale === true ? Math.min(deadline, timestamp) : deadline;
}

function timestampMs(value) {
  const parsed = Date.parse(typeof value === 'string' ? value : '');
  return Number.isFinite(parsed) ? parsed : null;
}

// Drops null and empty fields so the push stays well inside 4 KB; the Swift
// decoder treats a missing optional as nil.
function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== null && value !== undefined && value !== ''));
}

function quotaWindow(provider, providerID, window) {
  const isCredits = window?.metric === 'credits';
  const credits = isCredits
    ? asNumber(window?.remaining) ?? asNumber(provider?.balance?.amount)
    : null;
  const currency = isCredits
    ? normalizedString(window?.currency, 8).toUpperCase()
      || normalizedString(provider?.balance?.currency, 8).toUpperCase() || null
    : null;
  const windowMinutes = asNumber(window?.windowMinutes);
  return compact({
    label: limitWindowLabel(providerID, window, 'Quota'),
    // The kind lets a slot ask for "the weekly window" rather than a position.
    kind: normalizedString(window?.kind, 24).toLowerCase() || null,
    remainingPercent: providerWindowRemaining(provider, window),
    resetsAt: appleSeconds(sourceTimestamp(window?.resetsAt, Number.MAX_SAFE_INTEGER)),
    windowMinutes: windowMinutes !== null && windowMinutes > 0 ? windowMinutes : null,
    creditsAmount: credits,
    creditsCurrency: currency
  });
}

function liveActivityQuota(provider, nowMs) {
  const providerID = normalizedProvider(provider.provider);
  return compact({
    providerID,
    region: providerID === 'alibaba' ? provider.region || 'cn' : null,
    accountKey: normalizedString(provider.accountKey, 128) || null,
    planLabel: normalizedString(provider.planLabel) || normalizedString(provider.accountLabel) || null,
    updatedAt: appleSeconds(sourceTimestamp(provider.updatedAt, nowMs)),
    stale: provider.stale === true || providerStatus(provider) !== 'ok' || null,
    windows: canonicalWindows(provider).slice(0, MAX_WINDOWS)
      .map((window) => quotaWindow(provider, providerID, window))
  });
}

// Mirrors UsagePeriod.averageOutputTokensPerSecond: only output that carries
// its own duration counts, capped at the period's output.
function outputTokensPerSecond(period) {
  if (period?.capabilities?.throughput === false) return null;
  const timedOutput = asNumber(period?.timedOutputTokens);
  const durationMs = asNumber(period?.timedDurationMs);
  if (timedOutput === null || timedOutput <= 0 || durationMs === null || durationMs <= 0) return null;
  const output = asNumber(period?.outputTokens);
  const speed = Math.min(timedOutput, output !== null && output >= 0 ? output : timedOutput) / (durationMs / 1000);
  return Number.isFinite(speed) && speed > 0 ? Math.round(speed * 10) / 10 : null;
}

function periodUsage(period) {
  return compact({
    tokens: asNumber(period?.totalTokens),
    costUSD: asNumber(period?.costUsd),
    unpricedTokens: asNumber(period?.unpricedTokens) || null,
    outputTPS: outputTokensPerSecond(period)
  });
}

function sessionEntries(stats) {
  const seen = new Set();
  const entries = [];
  for (const period of ['today', 'month']) {
    const sessions = stats?.periods?.[period]?.sessions;
    if (!sessions || typeof sessions !== 'object') continue;
    for (const [key, session] of Object.entries(sessions)) {
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(session);
    }
  }
  return entries;
}

// The most recently used client — the desktop's "most recently active tool" —
// with its own share of each period, for slots scoped to that tool.
function liveRecent(stats) {
  let client = null;
  let latest = -Infinity;
  for (const session of sessionEntries(stats)) {
    const id = normalizedProvider(session?.client);
    const at = timestampMs(session?.lastUsedAt);
    if (id && at !== null && at > latest) {
      latest = at;
      client = id;
    }
  }
  if (!client) return null;
  const share = (period) => compact({
    tokens: asNumber(stats?.periods?.[period]?.clients?.[client]),
    costUSD: asNumber(stats?.periods?.[period]?.clientCosts?.[client]),
    unpricedTokens: asNumber(stats?.periods?.[period]?.clientUnpricedTokens?.[client]) || null
  });
  return { client, today: share('today'), month: share('month') };
}

// Match the desktop's complete accounting source set before conversation grouping.
// Local-only nativeSessions cannot be supplied by a remote Hub.
function pendingActivityRows(stats, nowMs) {
  const rows = new Map();
  for (const device of stats?.devices || []) {
    for (const [sessionId, observedAt] of Object.entries(device.pendingAntigravityActivity || {})) {
      const key = `antigravity:${sessionId}`;
      const session = { client: 'antigravity', sessionId, native: true, startedAt: observedAt,
        liveActivity: { state: 'running', observedAt } };
      if (liveActivityExpiryAt(session, nowMs) && !(rows.get(key)?.startedAt >= observedAt)) rows.set(key, session);
    }
  }
  return rows;
}

function activitySessionRows(stats, nowMs) {
  const records = new Map();
  for (const periodKey of ['month', 'today']) {
    const period = stats?.periods?.[periodKey];
    for (const [key, value] of Object.entries(period?.sessions || {})) {
      const previous = records.get(key);
      if (previous && (!isArchivedSession(previous) || isArchivedSession(value))) continue;
      if (value?.sessionKind === 'background-review') continue;
      if (!Number.isFinite(Date.parse(value?.lastUsedAt || value?.startedAt || ''))) continue;
      records.set(key, value);
    }
  }
  // A Today observation can arrive independently of its accounting row.
  // Resolve provider evidence on its own clock, retaining the selected
  // transcript and ignoring activity attached to an archived source.
  for (const [key, base] of records) {
    if (isArchivedSession(base)) continue;
    let newest;
    for (const name of ['month', 'today']) {
      const period = stats.periods[name];
      const row = period?.sessions?.[key];
      if (isArchivedSession(row)) continue;
      const candidate = sessionWithActivity(period, key, row || {client: base.client}, nowMs);
      const reading = normalizeLiveActivity(candidate.liveActivity);
      if (reading && canReplaceLiveActivity(newest, reading, nowMs)) newest = reading;
    }
    if (newest) records.set(key, { ...base, liveActivity: newest });
  }
  for (const [key, session] of pendingActivityRows(stats, nowMs)) {
    const existing = records.get(key);
    if (!existing) records.set(key, session);
    else if (isArchivedSession(existing)) {
      records.set(key, { ...existing, ...session, lastUsedAt: session.startedAt,
        archived: false, deleted: false, sourceDeleted: false });
    }
  }
  const botIDs = new Set(stats?.grokBotSessionIds || []);
  return [...records].map(([key, value]) => {
    const client = normalizedProvider(value.client);
    const grokBot = isGrokBotSession({ ...value, client }, key)
      || (client === 'cursor' && botIDs.has(String(value.sessionId || '').trim() || key.replace(/^cursor:/, '')));
    const session = { ...value, client, ...(grokBot ? { grokBotSession: true } : {}) };
    const parent = String(value.parentSessionId || '').trim();
    const parentClient = normalizedProvider(value.parentClient || client);
    return { key: `session:${key}`, kind: 'session', client, grokBot, session,
      nativeSessionId: String(value.nativeSessionId || '').trim().toLowerCase(),
      t3ThreadId: String(value.t3ThreadId || ''),
      parentKey: parent && (parentClient !== client || parent !== value.sessionId)
        ? `session:${parentClient}:${parent}` : undefined };
  });
}

// Count a conversation once when any member runs; waiting wins only if none
// runs. The desktop and push path resolve the same canonical grouping graph.
function liveAgents(stats, nowMs) {
  const rows = activitySessionRows(stats, nowMs);
  const { children, grouped } = sessionGroupingPlan(rows);
  const bots = rows.filter(row => row.grokBot);
  const groups = rows.filter(row => !row.grokBot && !grouped.has(row.key))
    .map(row => [row, ...(children.get(row.key) || [])]);
  if (bots.length) groups.push(bots);
  const state = group => group.some(row => sessionActivityState(row.session, nowMs) === 'running') ? 'running'
    : group.some(row => sessionActivityState(row.session, nowMs) === 'waiting') ? 'waiting' : 'idle';
  const last = group => Math.max(...group.map(row => timestampMs(row.session.lastUsedAt || row.session.startedAt) || 0));
  groups.sort((a, b) => last(b) - last(a));
  const running = groups.filter(group => state(group) === 'running');
  const waiting = groups.filter(group => state(group) === 'waiting');
  const clients = [...new Set([...waiting.flatMap(group => group.filter(row => sessionActivityState(row.session, nowMs) === 'waiting')),
    ...running.flatMap(group => group.filter(row => sessionActivityState(row.session, nowMs) === 'running'))]
    .map(row => row.client).filter(Boolean))].slice(0, MAX_AGENT_CLIENTS);
  return { running: running.length, clients, ...(waiting.length ? { waiting: waiting.length } : {}) };
}

// When the running count next changes on its own. A session that goes quiet
// writes nothing, so no ingest would trigger the push that clears it.
function liveActivityRefreshAt(stats, nowMs = Date.now()) {
  const expiries = activitySessionRows(stats, nowMs).flatMap(({session}) => {
    // Shared with the desktop: a provider observation can override a recent
    // transcript as running, waiting or idle, then fall back when its lease ends.
    const lease = liveActivityExpiryAt(session, nowMs);
    const last = timestampMs(session?.lastUsedAt);
    const transcriptExpiry = last === null ? 0 : last + RUNNING_WINDOW_MS + 1;
    return [lease, transcriptExpiry].filter((expiry) => expiry > nowMs);
  });
  return expiries.length ? Math.min(...expiries) : null;
}

function fitLiveActivityContentState(state, preferences = {}) {
  const size = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
  if (size(state) <= MAX_CONTENT_STATE_BYTES) return state;
  // Remove optional metadata globally before considering record omission.
  // Earlier plan labels must never displace a later explicit account.
  const quotas = (state.quotas || []).map((quota) => {
    const value = { ...quota };
    delete value.planLabel;
    return value;
  });
  if (size({ ...state, quotas }) <= MAX_CONTENT_STATE_BYTES) return { ...state, quotas };
  const result = { ...state, quotas: [] };
  const accounts = new Set(preferences.accountKeys || []);
  const providers = new Set(preferences.providerIDs || []);
  const priority = (quota) => (accounts.has(quota.accountKey) || (quota.providerID === 'alibaba'
    && accounts.has(quota.accountKey + ':' + (quota.region || 'cn')))) ? 0 : providers.has(quota.providerID) ? 1 : 2;
  const ordered = quotas.map((quota, index) => ({ quota, index }))
    .sort((left, right) => priority(left.quota) - priority(right.quota) || left.index - right.index);
  const admitted = new Map();
  for (const { quota, index } of ordered) {
    const next = [...admitted.entries(), [index, quota]]
      .sort((left, right) => left[0] - right[0]).map((entry) => entry[1]);
    if (size({ ...result, quotas: next }) <= MAX_CONTENT_STATE_BYTES) admitted.set(index, quota);
  }
  result.quotas = [...admitted.entries()].sort((left, right) => left[0] - right[0]).map((entry) => entry[1]);
  if (size(result) > MAX_CONTENT_STATE_BYTES) {
    throw new RangeError('Live Activity base state exceeds its byte budget');
  }
  return result;
}

function liveActivityPushBody(contentState, timestamp) {
  const state = fitLiveActivityContentState(contentState);
  const body = JSON.stringify({ aps: {
    timestamp, event: 'update',
    'stale-date': liveActivityStaleDate(state, timestamp),
    'content-state': state
  } });
  if (new TextEncoder().encode(body).length > 4096) {
    throw new RangeError('Live Activity push exceeds the APNs byte budget');
  }
  return body;
}

function buildLiveActivityContentState(stats, registration, nowMs = Date.now()) {
  const preferences = registration?.preferences || {};
  const incomplete = ['today', 'month'].some(name => stats?.sessionDetailsOmitted?.[name] > 0);
  const recent = incomplete ? null : liveRecent(stats);
  return fitLiveActivityContentState(compact({
    ...activitySource(stats, nowMs),
    usage: {
      today: periodUsage(stats?.periods?.today),
      month: periodUsage(stats?.periods?.month)
    },
    recent,
    quotas: liveActivityProviders(stats, preferences, recent?.client)
      .map((provider) => liveActivityQuota(provider, nowMs)),
    agents: { ...liveAgents(stats, nowMs), ...(incomplete ? { incomplete: true } : {}) }
  }), preferences);
}

module.exports = {
  MAX_CONTENT_STATE_BYTES,
  fitLiveActivityContentState,
  recoverActivityDevice,
  liveActivityPushBody,
  liveActivityRefreshAt,
  liveActivityStaleDate,
  buildLiveActivityContentState,
  normalizeLiveActivityRegistration
};
