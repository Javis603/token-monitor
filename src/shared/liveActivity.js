// @ts-check
'use strict';

// Keep this wire format aligned with TokenMonitorActivityAttributes.ContentState.
const { dailyRangeKeys, decodeFixedRangePeriod, rangesMatchDeviceDay } = require('./fixedRangeSync');
const { hasCurrentFixedRangeObservation } = require('./fixedRangeUploads');
const { mergePeriods, isPeriodExpired } = require('./usage');
const { RUNNING_WINDOW_MS, sessionActivityState, liveActivityExpiryAt, isArchivedSession, isGrokBotSession,
  canReplaceLiveActivity, normalizeLiveActivity, sessionWithActivity, sessionConversationIdentity,
  sessionGroupingPlan } = require('./sessionLive');

/**
 * @typedef {Record<string, any>} JsonRecord
 * @typedef {import('./fixedRangeSync').DetailRow[] | undefined} Page
 * @typedef {{activityID: string, token: string, showSessionNames: boolean, startID?: string, pushToStart?: boolean, started?: boolean}} Registration
 * @typedef {{client: string, waiting: boolean, title?: string, project?: string}} SessionRow
 * @typedef {{running: number, clients: string[], waiting?: number, incomplete?: boolean, rows?: SessionRow[]}} Agents
 * @typedef {{updatedAt: number, sourceStale: boolean, agents: Agents}} ContentState
 * @typedef {{token: string, display: string, status: string, at: number}} LastDelivery
 * @typedef {(token: string, state: ContentState, startID?: string, priority?: number) => Promise<{sent: boolean, invalid?: boolean}>} Send
 */

// Leave room for the APNs envelope and the fixed Activity attributes.
const MAX_CONTENT_STATE_BYTES = 3500;

const DATE_REFERENCE_SECONDS = 978307200;
const STALE_AGE_SECONDS = 15 * 60;
const HEARTBEAT_MS = 4 * 60_000;
const MAX_AGENT_CLIENTS = 3;
const MAX_SESSION_ROWS = 5;

/** @param {unknown} value */
function normalizedClient(value) {
  return typeof value === 'string' ? value.trim().slice(0, 64).toLowerCase() || null : null;
}

const START_ID = /^start-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** @param {JsonRecord} input @returns {Registration} */
function normalizeLiveActivityRegistration(input, pushToStart = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid_live_activity_registration');
  }
  const activityID = typeof input.activityID === 'string' ? input.activityID.trim() : '';
  const token = typeof input.token === 'string' ? input.token.trim().toLowerCase() : '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(activityID) || !/^(?:[0-9a-f]{2}){16,2048}$/.test(token)) {
    throw new Error('invalid_live_activity_registration');
  }

  if (pushToStart !== START_ID.test(activityID)
      || (input.startID != null && (pushToStart || typeof input.startID !== 'string' || !START_ID.test(input.startID)))) {
    throw new Error('invalid_live_activity_registration');
  }
  return {
    activityID, token, showSessionNames: input.showSessionNames === true,
    ...(pushToStart ? { pushToStart: true, started: false } : input.startID ? { startID: input.startID } : {})
  };
}

// Each activity snapshot uses only rows matching the same device observation.
// Fetch one daily slice at a time from the persisted revision. Inline rows
// remain authoritative, including their more recent live observations.
/**
 * @param {JsonRecord} device
 * @param {JsonRecord | undefined} index
 * @param {(page: number) => Promise<Page> | Page} readPage
 * @param {number} nowMs
 */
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

/** @param {unknown} value @param {number} nowMs */
function sourceTimestamp(value, nowMs) {
  const parsed = timestampMs(value);
  return parsed !== null && parsed <= nowMs ? parsed : null;
}

/** @param {number | null} timestampMs */
function appleSeconds(timestampMs) {
  return timestampMs === null ? null
    : Math.floor(timestampMs / 1000) - DATE_REFERENCE_SECONDS;
}

// Prefer actual device observations over the time the Hub assembled the feed.
/** @param {JsonRecord} stats @param {number} nowMs */
function activitySource(stats, nowMs) {
  /** @type {JsonRecord[]} */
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

/** @param {ContentState} contentState @param {number} timestamp */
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

/** @param {unknown} value */
function timestampMs(value) {
  const parsed = Date.parse(typeof value === 'string' ? value : '');
  return Number.isFinite(parsed) ? parsed : null;
}

// Local-only nativeSessions cannot be supplied by a remote Hub.
/** @param {JsonRecord} stats @param {number} nowMs */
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

/** @param {JsonRecord} stats @param {number} nowMs */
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
    const client = normalizedClient(value.client);
    const grokBot = isGrokBotSession({ ...value, client }, key)
      || (client === 'cursor' && botIDs.has(String(value.sessionId || '').trim() || key.replace(/^cursor:/, '')));
    const session = { ...value, client, ...(grokBot ? { grokBotSession: true } : {}) };
    const parent = String(value.parentSessionId || '').trim();
    const parentClient = normalizedClient(value.parentClient || client);
    return { key: `session:${key}`, kind: 'session', client, grokBot, session,
      nativeSessionId: String(value.nativeSessionId || '').trim().toLowerCase(),
      t3ThreadId: String(value.t3ThreadId || ''),
      parentKey: parent && (parentClient !== client || parent !== value.sessionId)
        ? `session:${parentClient}:${parent}` : undefined };
  });
}

// Only canonical labels admitted by the Hub may reach the Lock Screen. Never
// fall back to a prompt, path or identifier. Bound UTF-8 without splitting a scalar.
/** @param {unknown} value @param {number} bytes */
function activityLabel(value, bytes) {
  if (typeof value !== 'string' || /[\\/]/.test(value)) return null;
  const text = value.replace(/[\s\p{Cc}\p{Cs}]+/gu, ' ').trim();
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(bytes));
  return text.slice(0, read) || null;
}

// Count a conversation once when any member runs; waiting wins only if none
// runs. The desktop and push path resolve the same canonical grouping graph.
/** @param {ReturnType<typeof activitySessionRows>} rows @param {number} nowMs @param {boolean} showSessionNames */
function liveAgents(rows, nowMs, showSessionNames) {
  const { children, grouped } = sessionGroupingPlan(rows);
  const bots = rows.filter(row => row.grokBot);
  const groups = rows.filter(row => !row.grokBot && !grouped.has(row.key))
    .map(row => [row, ...(children.get(row.key) || [])]);
  if (bots.length) groups.push(bots);
  /** @param {JsonRecord} row */
  const activityAt = row => timestampMs(row.session.lastUsedAt || row.session.startedAt) || 0;
  /** @param {JsonRecord[]} group */
  const last = group => Math.max(...group.map(activityAt));
  groups.sort((a, b) => last(b) - last(a) || a[0].key.localeCompare(b[0].key));
  const running = [], waiting = [];
  for (const group of groups) {
    // SessionListEntry displays the newest continuation, followed by subagents.
    if (group.length > 1) {
      const identity = sessionConversationIdentity(group[0]);
      /** @param {JsonRecord} row */
      const main = row => !row.grokBot && sessionConversationIdentity(row) === identity;
      group.sort((a, b) => Number(main(b)) - Number(main(a)) || activityAt(b) - activityAt(a));
    }
    const work = [], input = [];
    for (const row of group) {
      const state = sessionActivityState(row.session, nowMs);
      if (state === 'running') work.push(row);
      else if (state === 'waiting') input.push(row);
    }
    if (work.length) running.push({ head: group[0].session, active: work });
    else if (input.length) waiting.push({ head: group[0].session, active: input });
  }
  /** @type {Agents} */
  const agents = { running: running.length, clients: [], ...(waiting.length ? { waiting: waiting.length } : {}) };
  const ordered = [...waiting, ...running];
  for (const [index, { head, active }] of ordered.entries()) {
    const clients = active.map(row => activityLabel(row.client, 64)).filter(client => client !== null);
    for (const client of clients) {
      if (agents.clients.length < MAX_AGENT_CLIENTS && !agents.clients.includes(client)) agents.clients.push(client);
    }
    if (index < MAX_SESSION_ROWS) {
      /** @type {SessionRow} */
      const row = { client: clients[0] || 'unknown', waiting: index < waiting.length };
      if (showSessionNames) {
        const display = active[0].grokBot ? active[0].session : head;
        const title = activityLabel(display.title || active[0].session.title, 96);
        const project = activityLabel(display.projectLabel || active[0].session.projectLabel, 48);
        if (title) row.title = title;
        if (project) row.project = project;
      }
      (agents.rows ??= []).push(row);
    }
    if (agents.clients.length === MAX_AGENT_CLIENTS && index + 1 >= MAX_SESSION_ROWS) break;
  }
  return agents;
}

// When the running count next changes on its own. A session that goes quiet
// writes nothing, so no ingest would trigger the push that clears it.
/** @param {JsonRecord} stats */
function liveActivityRefreshAt(stats, nowMs = Date.now(), rows = activitySessionRows(stats, nowMs)) {
  const expiries = rows.flatMap(({ session }) => {
    // Shared with the desktop: a provider observation can override a recent
    // transcript as running, waiting or idle, then fall back when its lease ends.
    const lease = liveActivityExpiryAt(session, nowMs);
    const last = timestampMs(session?.lastUsedAt);
    const transcriptExpiry = last === null ? 0 : last + RUNNING_WINDOW_MS + 1;
    return [lease, transcriptExpiry].filter((expiry) => expiry > nowMs);
  });
  return expiries.length ? Math.min(...expiries) : null;
}

/** @param {JsonRecord} stats @param {Registration} registration @returns {ContentState} */
function buildLiveActivityContentState(stats, registration, nowMs = Date.now(), rows = activitySessionRows(stats, nowMs)) {
  const agents = liveAgents(rows, nowMs, registration.showSessionNames === true);
  if (['today', 'month'].some(name => stats?.sessionDetailsOmitted?.[name] > 0)) agents.incomplete = true;
  const state = { ...activitySource(stats, nowMs), agents };
  // JSON escaping can expand even bounded UTF-8 strings. Keep counts first.
  const fits = () => new TextEncoder().encode(JSON.stringify(state)).length <= MAX_CONTENT_STATE_BYTES;
  if (!fits()) {
    agents.rows = agents.rows?.map(({ client, waiting }) => ({ client, waiting }));
    if (!fits()) {
      delete agents.rows;
      agents.clients = [];
    }
  }
  return state;
}

/** @param {ContentState} state */
function liveActivityShouldEnd(state) {
  return state.sourceStale === false && state.agents?.running === 0
    && !state.agents.waiting && !state.agents.incomplete;
}

// The OS can rotate the start token immediately after starting an activity.
// Keep the current session edge across rotation, re-registration and restart.
/** @param {Registration} next @param {Registration | undefined} previous */
function replaceLiveActivityRegistration(next, previous) {
  if (next.pushToStart) next.started = previous?.started === true;
  return next;
}

// Only a complete, fresh idle frame re-arms a start. An already-attached
// activity (including one started in the foreground) consumes the same edge.
// Persist the claim before sending: a crash or a late response must not start
// another copy. Writes compare the exact registration, including its revision.
/**
 * @param {JsonRecord} stats
 * @param {Registration[]} registrations
 * @param {{send: Send}} apns
 * @param {(current: Registration, next: Registration | null) => boolean | Promise<boolean>} replace
 * @param {(message: string) => void} warn
 * @param {Map<string, LastDelivery | null>} lastSent
 */
async function deliverLiveActivities(stats, registrations, apns, replace, warn, lastSent) {
  const attached = new Set(registrations.map(row => row.startID).filter(Boolean));
  const now = Date.now();
  const rows = activitySessionRows(stats, now);
  let nextRefresh = liveActivityRefreshAt(stats, now, rows) ?? Infinity;
  // Only these two projections can be displayed, regardless of device count.
  /** @type {Map<boolean, ContentState>} */
  const sessions = new Map();
  const results = await Promise.allSettled(registrations.map(async registration => {
    const { activityID, token, showSessionNames } = registration;
    let state = sessions.get(showSessionNames);
    if (!state) {
      state = buildLiveActivityContentState(stats, registration, now, rows);
      sessions.set(showSessionNames, state);
    }
    if (!registration.pushToStart) {
      const end = liveActivityShouldEnd(state);
      const last = lastSent.get(activityID);
      const previous = last?.token === token ? last : null;
      // Advancing the observation clock alone must not spend the push budget.
      // A heartbeat never extends the lifetime of the underlying observation.
      const display = JSON.stringify([state.sourceStale, state.agents]);
      const fresh = !end && !state.sourceStale && !state.agents.incomplete;
      if (!end && previous?.display === display && now < previous.at + HEARTBEAT_MS) {
        if (fresh) nextRefresh = Math.min(nextRefresh, previous.at + HEARTBEAT_MS);
        return;
      }
      if (fresh) nextRefresh = Math.min(nextRefresh, now + HEARTBEAT_MS);
      const status = JSON.stringify(state.agents, ['running', 'waiting', 'clients', 'incomplete']);
      const priority = end || previous?.status !== status ? 10 : 5;
      // Unregistering while APNs is in flight must also forget any private labels.
      lastSent.set(activityID, null);
      const result = await apns.send(token, state, undefined, priority);
      if (result.invalid || (result.sent && end)) {
        if (await replace(registration, null)) lastSent.delete(activityID);
      } else if (result.sent && lastSent.has(activityID)) {
        lastSent.set(activityID, { token, display, status, at: now });
      }
      return;
    }
    if (state.sourceStale || state.agents.incomplete) return;
    const active = !liveActivityShouldEnd(state);
    if (registration.started === active) return;
    const next = { ...registration, started: active };
    if (!await replace(registration, next) || !active || attached.has(registration.activityID)) return;
    try {
      const result = await apns.send(registration.token, state, registration.activityID);
      if (result.invalid) await replace(next, null);
      else if (!result.sent) await replace(next, registration);
    } catch (error) {
      await replace(next, registration);
      throw error;
    }
  }));
  for (const result of results) {
    if (result.status === 'rejected') warn(`ActivityKit push update failed: ${result.reason?.message || 'transport error'}`);
  }
  return Number.isFinite(nextRefresh) ? nextRefresh : null;
}

/** @param {ContentState} state @param {number} timestamp @param {string} [startID] */
function liveActivityPushBody(state, timestamp, startID) {
  const body = JSON.stringify({ aps: {
    timestamp,
    ...(startID ? {
      event: 'start',
      'attributes-type': 'TokenMonitorActivityAttributes',
      attributes: { startID },
      'input-push-token': 1,
      'stale-date': liveActivityStaleDate(state, timestamp),
      alert: { title: 'Token Monitor', 'loc-key': 'A session is active.' }
    } : liveActivityShouldEnd(state)
      ? { event: 'end', 'dismissal-date': timestamp - 1 }
      : { event: 'update', 'stale-date': liveActivityStaleDate(state, timestamp) }),
    'content-state': state
  } });
  if (new TextEncoder().encode(body).length > 4096) {
    throw new RangeError('Live Activity push exceeds the APNs byte budget');
  }
  return body;
}

// Node provides an HTTP/2 transport, the Worker provides fetch. Keep the
// ActivityKit request and invalid-token handling identical on both backends.
/**
 * @param {{enabled: boolean, environment: string, bundleID: string, providerToken: () => string | Promise<string>,
 *   fetchImpl: typeof fetch, requestTimeoutMs: number, now: () => number, logger: Pick<Console, 'warn'>}} options
 * @returns {Send}
 */
function createLiveActivitySender({ enabled, environment, bundleID, providerToken, fetchImpl, requestTimeoutMs, now, logger }) {
  /** @param {string} activityToken */
  function endpoint(activityToken) {
    const host = environment === 'sandbox'
      ? 'api.sandbox.push.apple.com'
      : 'api.push.apple.com';
    return `https://${host}/3/device/${encodeURIComponent(activityToken)}`;
  }

  return async function send(activityToken, contentState, startID, priority = 10) {
    if (!enabled) return { sent: false, skipped: true };
    const authorization = `bearer ${await providerToken()}`;
    const timestamp = Math.floor(now() / 1000);
    const response = await fetchImpl(endpoint(activityToken), {
      method: 'POST',
      signal: AbortSignal.timeout(requestTimeoutMs),
      headers: {
        authorization,
        'content-type': 'application/json',
        'apns-topic': `${bundleID}.push-type.liveactivity`,
        'apns-push-type': 'liveactivity',
        'apns-priority': String(priority),
        // Never queue a start alert for a conversation that may already be over.
        'apns-expiration': startID ? '0' : String(timestamp + STALE_AGE_SECONDS)
      },
      body: liveActivityPushBody(contentState, timestamp, startID)
    });
    let body = null;
    try { body = await response.json(); } catch (_) { /* APNs may return an empty body. */ }
    if (response.ok) return { sent: true };
    const reason = String(body?.reason || '').trim();
    const invalid = response.status === 410
      || reason === 'BadDeviceToken'
      || reason === 'Unregistered';
    if (!invalid) {
      logger.warn?.(`ActivityKit push failed with HTTP ${response.status}${reason ? ` (${reason})` : ''}.`);
    }
    return { sent: false, invalid, status: response.status, reason };
  };
}

module.exports = {
  createLiveActivitySender,
  MAX_CONTENT_STATE_BYTES,
  recoverActivityDevice,
  liveActivityPushBody,
  liveActivityRefreshAt,
  liveActivityStaleDate,
  buildLiveActivityContentState,
  normalizeLiveActivityRegistration,
  replaceLiveActivityRegistration,
  deliverLiveActivities
};
