'use strict';

const { createHash } = require('node:crypto');
const { applyStatsPatch, statsPatch } = require('./hubDelta');
const { UPLOAD_HEADER, UPLOAD_VERSION } = require('./uploadDelta');

const { MAX_JSON_BODY_BYTES } = require('./http');
const { syncLimits } = require('./limits/core');
const { stripSessionTextFromDeviceRecord } = require('./usage');
const { uploadFixedRangeVersion } = require('./fixedRangeClient');
const { FIXED_RANGE_HEADER, FIXED_RANGE_VERSION } = require('./fixedRangeSync');
const { projectPageUpload, sendProjectPages } = require('./projectPageClient');
const { isReasonixSyntheticSession } = require('./providers/reasonix/sessionGuard');

const SYNC_PAYLOAD_MARGIN_BYTES = 16 * 1024;
const SYNC_PAYLOAD_BUDGET_BYTES = MAX_JSON_BODY_BYTES - SYNC_PAYLOAD_MARGIN_BYTES;
// Hubs deployed before the 2 MiB ceiling still enforce 1 MiB. A rejected
// upload retries within the budget those Hubs accept.
const LEGACY_SYNC_PAYLOAD_BUDGET_BYTES = 1024 * 1024 - SYNC_PAYLOAD_MARGIN_BYTES;
const SYNC_HISTORY_COMPONENT_DAYS = 30;

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function dayKeyAddDays(key, delta) {
  const ms = Date.parse(`${String(key || '').slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + delta * 86400000).toISOString().slice(0, 10);
}

function stripTokenComponents(value) {
  if (!value || typeof value !== 'object') return value;
  const rest = { ...value };
  delete rest.cacheReadTokens;
  delete rest.cacheWriteTokens;
  delete rest.outputTokens;
  delete rest.unclassifiedTokens;
  delete rest.tokenComponentsAvailable;
  return rest;
}

function historyForSync(history, periodWindows) {
  if (!history || typeof history !== 'object' || !Array.isArray(history.daily)) return history;
  const latestDailyKey = history.daily.reduce((latest, row) => {
    const key = String(row?.date || '').slice(0, 10);
    return key > latest ? key : latest;
  }, '');
  const todayKey = String(periodWindows?.today?.key || latestDailyKey).slice(0, 10);
  const componentStart = dayKeyAddDays(todayKey, -(SYNC_HISTORY_COMPONENT_DAYS - 1));
  if (!componentStart) return history;
  return {
    ...history,
    daily: history.daily.map((row) => {
      const date = String(row?.date || '').slice(0, 10);
      if (date >= componentStart && date <= todayKey) return row;
      const stripped = stripTokenComponents(row);
      stripped.perClient = Object.fromEntries(Object.entries(row?.perClient || {})
        .map(([key, value]) => [key, stripTokenComponents(value)]));
      stripped.perModel = Object.fromEntries(Object.entries(row?.perModel || {})
        .map(([key, value]) => [key, stripTokenComponents(value)]));
      return stripped;
    })
  };
}

function historyWithoutTokenComponents(history) {
  if (!history || typeof history !== 'object' || !Array.isArray(history.daily)) return history;
  return {
    ...history,
    daily: history.daily.map((row) => {
      const stripped = stripTokenComponents(row);
      stripped.perClient = Object.fromEntries(Object.entries(row?.perClient || {})
        .map(([key, value]) => [key, stripTokenComponents(value)]));
      stripped.perModel = Object.fromEntries(Object.entries(row?.perModel || {})
        .map(([key, value]) => [key, stripTokenComponents(value)]));
      return stripped;
    })
  };
}

function historyForUpload(summary) {
  const history = historyForSync(summary.history, summary.periodWindows);
  if (!Array.isArray(history?.dailyTotals)) return history;
  const { dailyTotalsOmitted: _omitted, ...complete } = history;
  if (summary.dailySessionPeriods && complete.summary?.activeDaysComplete === true) {
    complete.dailyTotalsRevision = historyKey(complete.dailyTotals);
  }
  return complete;
}

function projectEntries(period) {
  return period?.projects && typeof period.projects === 'object'
    ? Object.keys(period.projects).length
    : 0;
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function sessionTimestamp(session) {
  const value = session?.lastUsedAt || session?.startedAt;
  const timestamp = value ? Date.parse(value) : 0;
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function recentSessionEntries(sessions) {
  return Object.entries(sessions || {}).sort(([aKey, a], [bKey, b]) => {
    const timeDiff = sessionTimestamp(b) - sessionTimestamp(a);
    if (timeDiff) return timeDiff;
    const tokenDiff = Number(b?.totalTokens || 0) - Number(a?.totalTokens || 0);
    return tokenDiff || aKey.localeCompare(bKey);
  });
}

function setSessionOmission(payload, periodName, omitted) {
  const next = { ...(payload.sessionDetailsOmitted || {}) };
  if (omitted > 0) next[periodName] = omitted;
  else delete next[periodName];
  if (Object.keys(next).length > 0) payload.sessionDetailsOmitted = next;
  else delete payload.sessionDetailsOmitted;
}

function setPeriodProjectOmission(payload, periodName, omitted) {
  const next = { ...(payload.periodProjectsOmitted || {}) };
  if (omitted > 0) next[periodName] = omitted;
  else delete next[periodName];
  if (Object.keys(next).length > 0) payload.periodProjectsOmitted = next;
  else delete payload.periodProjectsOmitted;
}

function fitRecentSessionEntries(payload, periodName, entries, maxBytes) {
  const period = payload[periodName];
  // Count the exact UTF-8 bytes of each entry once. Re-encoding the full
  // payload for each probe can allocate many times the upload budget.
  period.sessions = {};
  setSessionOmission(payload, periodName, 1);
  const envelope = jsonBytes(payload) - 1; // exclude the single-digit placeholder
  let bytes = 0;
  let count = 0;
  for (const [key, value] of entries) {
    const entry = jsonBytes({ [key]: value }) - 2; // omit the outer braces
    if (entry) bytes += entry + (bytes ? 1 : 0);
    const omitted = entries.length - count - 1;
    if (!omitted) setSessionOmission(payload, periodName, 0);
    const overhead = omitted ? envelope + String(omitted).length : jsonBytes(payload);
    if (bytes + overhead > maxBytes) break;
    count++;
  }
  period.sessions = Object.fromEntries(entries.slice(0, count));
  setSessionOmission(payload, periodName, entries.length - count);
}

function fitPeriodSessions(payload, summary, periodName, maxBytes) {
  const period = payload?.[periodName];
  const entries = recentSessionEntries(period?.sessions);
  if (!period || entries.length === 0) return;

  // Once session detail becomes partial, carry the authoritative project rollup
  // instead of asking the hub to rebuild an incomplete one from the retained rows.
  if (summary.projectsEnabled !== false && summary?.[periodName]?.projects && typeof summary[periodName].projects === 'object') {
    period.projects = summary[periodName].projects;
  }

  fitRecentSessionEntries(payload, periodName, entries, maxBytes);
  if (jsonBytes(payload) > maxBytes && projectEntries(period) > 0) {
    const omittedProjects = projectEntries(period);
    delete period.projects;
    setPeriodProjectOmission(payload, periodName, omittedProjects);
    fitRecentSessionEntries(payload, periodName, entries, maxBytes);
  }
}

function sessionsWithoutProjectMetadata(sessions) {
  if (!sessions || typeof sessions !== 'object') return sessions;
  const sanitized = Object.create(null);
  for (const [key, session] of Object.entries(sessions)) {
    if (!session || typeof session !== 'object') {
      sanitized[key] = session;
      continue;
    }
    sanitized[key] = { ...session };
    delete sanitized[key].projectId;
    delete sanitized[key].project_id;
    delete sanitized[key].projectLabel;
    delete sanitized[key].project_label;
  }
  return sanitized;
}

function sessionsWithoutReasonix(sessions) {
  if (!sessions || typeof sessions !== 'object') return sessions;
  const sanitized = {};
  let removed = false;
  for (const [key, session] of Object.entries(sessions)) {
    if (isReasonixSyntheticSession(session, key)) {
      removed = true;
      continue;
    }
    sanitized[key] = session;
  }
  return removed ? sanitized : sessions;
}

function buildSyncPayload(summary, {
  pagedSessions = false,
  getAllTimeProjectsRevision,
  omitHistory = false,
  omitDailyTotals = false,
  omitAllTimeProjects = false,
  omitHistoryTokenComponents = false,
  omitHistoricalModelThroughput = false,
  omitModelThroughput = false,
  syncSessionTitles = false,
  sessionTitleSyncGeneration
} = {}) {
  if (!summary || typeof summary !== 'object') return summary;
  // allTime session detail is never uploaded. Exclude it before the sanitizer
  // can clone discarded text or evaluate session/title accessors.
  const withoutAllTimeSessions = (period) => {
    if (!period || typeof period !== 'object') return period;
    return Object.fromEntries(Object.keys(period).filter((key) => key !== 'sessions')
      .map((key) => [key, period[key]]));
  };
  const source = { ...summary, limits: syncLimits(summary.limits) };
  if (omitHistory) delete source.history;
  if (hasOwn(source, 'allTime')) source.allTime = withoutAllTimeSessions(source.allTime);
  if (source.periods && typeof source.periods === 'object' && hasOwn(source.periods, 'allTime')) {
    source.periods = { ...source.periods, allTime: withoutAllTimeSessions(source.periods.allTime) };
  }
  const payload = stripSessionTextFromDeviceRecord(source, {
    preserveSessionTitles: syncSessionTitles === true
  });
  delete payload.sessionTitleSyncGeneration;
  if (syncSessionTitles === true && Number.isSafeInteger(sessionTitleSyncGeneration) && sessionTitleSyncGeneration > 0) {
    payload.sessionTitleSyncGeneration = sessionTitleSyncGeneration;
  }
  if (!omitHistory && summary.history && typeof summary.history === 'object') {
    payload.history = historyForUpload(summary);
    if (omitHistoryTokenComponents) {
      payload.history = historyWithoutTokenComponents(payload.history);
    }
  }
  // Native session/project views are local-only presentation state and are
  // intentionally not part of the device wire contract.
  delete payload.nativeSessions;
  delete payload.nativeProjects;
  // Native ranges are a local presentation of this machine's scan; the wire
  // shape and every Hub keep deriving ranges from History.
  delete payload.nativeRanges;
  delete payload.nativeRangeWindows;
  delete payload.nativeRangeDays;
  delete payload.dailySessionPeriods;
  const projectsEnabled = summary.projectsEnabled !== false;
  delete payload.allTimeProjectsOmitted;
  delete payload.allTimeProjectsRevision;
  delete payload.allTimeProjectsIncomplete;
  delete payload.sessionDetailsOmitted;
  delete payload.periodProjectsOmitted;
  delete payload.codexLocalSessionKeys;

  for (const periodName of ['today', 'month']) {
    const period = payload[periodName];
    if (!period || typeof period !== 'object') continue;
    payload[periodName] = { ...period };
    delete payload[periodName].projects;
    if (hasOwn(payload[periodName], 'sessions')) {
      payload[periodName].sessions = sessionsWithoutReasonix(payload[periodName].sessions);
      if (!projectsEnabled) payload[periodName].sessions = sessionsWithoutProjectMetadata(payload[periodName].sessions);
    }
  }

  if (payload.allTime && typeof payload.allTime === 'object') {
    if (!projectsEnabled) delete payload.allTime.projects;
    if (omitAllTimeProjects) omitProjectRollup(payload, getAllTimeProjectsRevision);
  }
  if (omitHistoricalModelThroughput || omitModelThroughput) {
    if (payload.month) delete payload.month.modelThroughput;
    if (payload.allTime) delete payload.allTime.modelThroughput;
  }
  if (omitModelThroughput && payload.today) delete payload.today.modelThroughput;
  if (pagedSessions) {
    for (const name of ['today', 'month']) {
      const period = payload[name];
      const count = Object.keys(period?.sessions || {}).length;
      if (!count) continue;
      delete period.sessions;
      setSessionOmission(payload, name, count);
    }
  }
  if (omitDailyTotals) omitHistoryDailyTotals(payload);
  return payload;
}

function omitProjectRollup(payload, getRevision) {
  if (!hasOwn(payload.allTime, 'projects')) return;
  delete payload.allTime.projects;
  payload.allTimeProjectsOmitted = true;
  const revision = getRevision?.();
  if (revision) payload.allTimeProjectsRevision = revision;
}

function omitHistoryDailyTotals(payload) {
  if (!Array.isArray(payload?.history?.dailyTotals)) return false;
  const omitted = payload.history.dailyTotals.length;
  payload.history = {
    ...payload.history,
    summary: { ...(payload.history.summary || {}), activeDaysComplete: false },
    dailyTotalsOmitted: omitted
  };
  delete payload.history.dailyTotals;
  return true;
}

// Verify a serialized payload contains only plain JSON values so delta
// uploads can diff against it directly instead of re-parsing the full JSON body.
function isPlainJsonTree(value) {
  if (value === null || value === undefined) return true;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return true;
  if (type === 'number') return Number.isFinite(value);
  if (type !== 'object') return false;
  if (Array.isArray(value)) {
    if (typeof value.toJSON === 'function') return false;
    for (let i = 0; i < value.length; i += 1) {
      if (!isPlainJsonTree(value[i])) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || typeof value.toJSON === 'function') return false;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    if (!isPlainJsonTree(value[keys[i]])) return false;
  }
  return true;
}

function serializeSyncPayload(summary, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : SYNC_PAYLOAD_BUDGET_BYTES;
  const buildOptions = {
    ...options,
    omitAllTimeProjects: options.omitAllTimeProjects === true,
    omitHistoryTokenComponents: options.omitHistoryTokenComponents === true
  };
  const payload = buildSyncPayload(summary, buildOptions);
  if (!payload || typeof payload !== 'object') {
    const body = JSON.stringify(payload);
    return { payload, body, bytes: body ? Buffer.byteLength(body, 'utf8') : 0 };
  }
  let body = JSON.stringify(payload);
  let bytes = Buffer.byteLength(body, 'utf8');
  // The sanitized period shells are ours. Reduce those in priority order
  // without sanitizing and copying thousands of unchanged sessions again.
  if (bytes > maxBytes && omitHistoryDailyTotals(payload)) {
    body = JSON.stringify(payload);
    bytes = Buffer.byteLength(body, 'utf8');
  }
  if (bytes > maxBytes
    && (payload.month?.modelThroughput || payload.allTime?.modelThroughput)) {
    if (payload.month) delete payload.month.modelThroughput;
    if (payload.allTime) delete payload.allTime.modelThroughput;
    body = JSON.stringify(payload);
    bytes = Buffer.byteLength(body, 'utf8');
  }
  // Paging Hubs recover omitted sessions, but nothing resends the components, so
  // they yield only when trimming Month sessions cannot make room without also
  // losing the Month project rollup. The all-time rollup still goes only when
  // dropping the components would not have saved it.
  const componentBytes = !buildOptions.omitHistoryTokenComponents
    && bytes > maxBytes && Array.isArray(payload.history?.daily)
    ? jsonBytes(payload.history) - jsonBytes(historyWithoutTokenComponents(payload.history))
    : 0;
  if (bytes - componentBytes > maxBytes && projectEntries(payload?.allTime) > 0) {
    // Paged records append session omissions after the project revision.
    const omissions = payload.sessionDetailsOmitted;
    if (omissions) delete payload.sessionDetailsOmitted;
    omitProjectRollup(payload, options.getAllTimeProjectsRevision);
    if (omissions) payload.sessionDetailsOmitted = omissions;
    body = JSON.stringify(payload);
    bytes = Buffer.byteLength(body, 'utf8');
  }
  if (bytes > maxBytes) {
    // Month detail is the first collection to grow large enough to threaten the
    // ingest limit. Keep today's most useful live detail for as long as possible.
    for (const periodName of ['month', 'today']) {
      fitPeriodSessions(payload, summary, periodName, maxBytes);
      body = JSON.stringify(payload);
      bytes = Buffer.byteLength(body, 'utf8');
      if (componentBytes > 0 && (bytes > maxBytes || payload.periodProjectsOmitted)) {
        return serializeSyncPayload(summary, { ...options, omitHistoryTokenComponents: true });
      }
      if (bytes <= maxBytes) break;
    }
  }
  if (bytes > maxBytes && payload.today?.modelThroughput) {
    // If even the core payload cannot fit with Today's map, omit it as a
    // unit and refit the session rows in the space it frees.
    return serializeSyncPayload(summary, { ...options, omitModelThroughput: true });
  }
  return { payload, body, bytes };
}

function syncPayload(summary, options = {}) {
  return serializeSyncPayload(summary, options).payload;
}

async function postSyncPayload(fetchFn, url, { headers = {}, summary, logger, syncSessionTitles = false, sessionTitleSyncGeneration, acknowledgedHistoryKey, pagedSessions = false, getAllTimeProjectsRevision, onSerialized } = {}) {
  const syncOptions = { syncSessionTitles, sessionTitleSyncGeneration, pagedSessions, getAllTimeProjectsRevision };
  if (acknowledgedHistoryKey && summary?.history !== undefined
    && historyKey(historyForUpload(summary)) === acknowledgedHistoryKey) {
    // Omit before cloning and sizing: the freed budget belongs to live detail.
    syncOptions.omitHistory = true;
  }
  let serialized = serializeSyncPayload(summary, syncOptions);
  onSerialized?.(serialized);
  // Inline omissions can be recovered by side uploads or an existing Hub
  // revision. Log failures at those uploads, where the outcome is known.
  let response = await fetchFn(url, { method: 'POST', headers, body: serialized.body });
  const retrySerialized = response.status === 413
    ? serializeSyncPayload(summary, {
        ...syncOptions,
        pagedSessions: false,
        maxBytes: LEGACY_SYNC_PAYLOAD_BUDGET_BYTES,
        omitHistoryTokenComponents: true,
        omitAllTimeProjects: true,
        omitModelThroughput: true
      })
    : null;
  const canRetryReduced = response.status === 413
    && retrySerialized?.body !== serialized.body;
  if (canRetryReduced) {
    // Capture the reduced retry's history key synchronously before yielding on
    // response drain; in-window history rows retain caller references and could
    // mutate while draining or while the retry request is in flight.
    const retryHistoryKey = hasOwn(retrySerialized.payload, 'history')
      ? historyKey(retrySerialized.payload.history)
      : undefined;
    try { await response.arrayBuffer(); } catch (_) { /* best-effort drain before retry */ }
    serialized = retrySerialized;
    // Do not expose live payload references after awaiting response drain:
    // caller-owned nested data may have mutated, so any retry delta must diff
    // against the frozen wire snapshot in serialized.body.
    onSerialized?.({
      body: serialized.body,
      bytes: serialized.bytes,
      historyKey: retryHistoryKey
    });
    if (typeof logger === 'function') {
      logger('hub rejected the payload; retrying once within the legacy 1 MiB budget without model timing detail, additive History components or all-time projects');
    }
    response = await fetchFn(url, { method: 'POST', headers, body: serialized.body });
  }
  return { response, payload: serialized.payload, retried: canRetryReduced };
}

const HISTORY_RECONCILE_MS = 15 * 60 * 1000;

function historyKey(history) {
  return createHash('sha256').update(JSON.stringify(history)).digest('hex');
}

// Producers serialize sends through the widget scheduler or agent ordered sink.
// Keep one acknowledged wire baseline; older Hubs use History omission instead.
function createSyncPayloadUploader({ now = Date.now } = {}) {
  let identity = null;
  let acknowledged = null;
  let deltaBaseline = null;
  let acknowledgedFixedRangeAt = null;
  /** @type {Record<string, any>[] | null} */
  let fixedRangeBaseline = null;
  const fixedRangeEncodeCache = new Map();
  let projectBaseline = null;
  let generation = 0;

  function resetHistory({ preserveDelta = false } = {}) {
    acknowledged = null;
    acknowledgedFixedRangeAt = null;
    if (!preserveDelta) {
      deltaBaseline = null;
      fixedRangeBaseline = null;
      fixedRangeEncodeCache.clear();
      projectBaseline = null;
    }
    generation += 1;
  }

  async function upload(fetchFn, url, options = {}) {
    const headers = new Headers(options.headers);
    // Private destination equality, not a stored password verifier or wire ID.
    const binding = [url, options.summary?.deviceId || options.summary?.id,
      headers.get('authorization'), headers.get('x-token-monitor-secret')];
    if (!identity || binding.some((value, index) => value !== identity[index])) {
      resetHistory();
      identity = binding;
    }
    const requestGeneration = ++generation;
    const startedAt = now();
    const baseline = acknowledged && startedAt >= acknowledged.at
      && startedAt - acknowledged.at < HISTORY_RECONCILE_MS
      ? acknowledged.key : undefined;
    try {
      // Keep the exact wire snapshot for the ACK, including any 413 retry.
      // The caller can mutate the source record while the request is in flight.
      let sentBody;
      let sentPayload;
      let sentHistoryKey;
      let nextBaselinePayload;
      let latestSerialized;
      const send = async (target, request) => {
        sentBody = request.body;
        sentPayload = undefined;
        sentHistoryKey = undefined;
        nextBaselinePayload = undefined;
        const matchedSerialized = latestSerialized?.body === sentBody ? latestSerialized : undefined;
        const currentPayload = matchedSerialized?.payload;
        const fullHeaders = new Headers(request.headers);
        fullHeaders.set(UPLOAD_HEADER, UPLOAD_VERSION);
        if (options.summary?.nativeRanges) fullHeaders.set(FIXED_RANGE_HEADER, FIXED_RANGE_VERSION);
        if (deltaBaseline) {
          let patch;
          let parsedWire;
          if (currentPayload && isPlainJsonTree(currentPayload)) {
            patch = statsPatch(deltaBaseline.payload, currentPayload);
          } else {
            parsedWire = JSON.parse(sentBody);
            sentPayload = parsedWire;
            patch = statsPatch(deltaBaseline.payload, parsedWire);
          }
          const body = JSON.stringify({
            deviceId: options.summary.deviceId || options.summary.id,
            baseRevision: deltaBaseline.revision,
            patch
          });
          const fullBytes = matchedSerialized ? matchedSerialized.bytes : Buffer.byteLength(request.body);
          if (Buffer.byteLength(body) < fullBytes) {
            // Advance the baseline synchronously via copy-on-write patch
            // application so unchanged sessions/history stay shared and
            // in-flight caller mutations cannot corrupt the next baseline.
            if (!parsedWire) {
              nextBaselinePayload = applyStatsPatch(deltaBaseline.payload, JSON.parse(body).patch);
            }
            const response = await fetchFn(`${target}/delta`, { ...request, headers: Object.fromEntries(fullHeaders), body });
            if (![400, 404, 405, 409, 413].includes(response.status)) {
              sentBody = undefined;
              return response;
            }
            // A lost ACK, evicted baseline or downgraded Hub needs exactly one
            // current full snapshot. Never replay a queue of obsolete patches.
            const fallbackHistory = nextBaselinePayload?.history ?? parsedWire?.history;
            if (fallbackHistory !== undefined) sentHistoryKey = historyKey(fallbackHistory);
            try { await response.arrayBuffer(); } catch (_) { /* drain before recovery */ }
            deltaBaseline = null;
            nextBaselinePayload = undefined;
          }
        }
        if (sentHistoryKey === undefined) {
          if (matchedSerialized?.historyKey !== undefined) {
            sentHistoryKey = matchedSerialized.historyKey;
          } else if (sentPayload) {
            sentHistoryKey = hasOwn(sentPayload, 'history') ? historyKey(sentPayload.history) : undefined;
          } else if (currentPayload && hasOwn(currentPayload, 'history')) {
            sentHistoryKey = historyKey(currentPayload.history);
          }
        }
        return fetchFn(target, { ...request, headers: Object.fromEntries(fullHeaders) });
      };
      const readAck = async (upload) => upload.response.ok ? upload.response.clone().json().catch(() => null) : null;
      const remember = (upload, ack) => {
        if (requestGeneration !== generation) return;
        if (!ack?.ok || ack.deviceId !== (options.summary?.deviceId || options.summary?.id)) {
          acknowledged = null;
          deltaBaseline = null;
          return;
        }
        const previousHistory = deltaBaseline?.payload?.history;
        const supportsDelta = ack.upload?.version === 1 && typeof ack.upload.revision === 'string'
          && ack.upload.revision.length > 0 && ack.upload.revision.length <= 128;
        const nextPayload = supportsDelta
          ? (nextBaselinePayload ?? sentPayload ?? JSON.parse(sentBody))
          : nextBaselinePayload;
        deltaBaseline = supportsDelta
          ? { revision: ack.upload.revision, payload: nextPayload }
          : null;
        if (hasOwn(upload.payload, 'history')) {
          const sameHistory = Boolean(acknowledged?.key) && previousHistory !== undefined
            && nextPayload?.history === previousHistory;
          const nextHistoryKey = sameHistory
            ? acknowledged.key
            : (sentHistoryKey ?? historyKey(nextPayload && hasOwn(nextPayload, 'history') ? nextPayload.history : upload.payload.history));
          acknowledged = {
            key: nextHistoryKey,
            at: startedAt
          };
        }
      };
      let projects;
      const getAllTimeProjectsRevision = () => (projects ??= projectPageUpload(options.summary))?.revision;
      const result = await postSyncPayload(send, url, {
        ...options,
        getAllTimeProjectsRevision,
        acknowledgedHistoryKey: deltaBaseline ? undefined : baseline,
        onSerialized: (serialized) => { latestSerialized = serialized; }
      });
      const ack = await readAck(result);
      remember(result, ack);
      sentBody = sentPayload = sentHistoryKey = nextBaselinePayload = latestSerialized = undefined;
      const summary = options.summary;
      if (projects && ack?.ok && ack.deviceId === (summary?.deviceId || summary?.id)
        && ack.allTimeProjectPages === 1 && ack.allTimeProjectsRevision !== projects.revision
        && result.payload?.allTimeProjectsRevision === projects.revision && requestGeneration === generation) {
        try {
          await sendProjectPages(fetchFn, url.replace(/\/api\/ingest$/, ''), ack.deviceId, projects, headers, projectBaseline);
          if (requestGeneration === generation) projectBaseline = projects;
        } catch (error) {
          options.logger?.(`all-time project upload deferred: ${error.message}`);
        }
      }
      const daily = ack?.dailySessionRanges === 1 && summary?.dailySessionPeriods;
      const fixedRangeRecord = daily ? summary : { ...summary, dailySessionPeriods: undefined };
      const fixedRangeAt = JSON.stringify([summary?.updatedAt, options.sessionTitleSyncGeneration, summary?.projectsEnabled !== false, summary?.nativeRangeWindows, Boolean(daily)]);
      const fixedRangeConfirmed = fixedRangeAt === acknowledgedFixedRangeAt
        && (!hasOwn(ack, 'fixedRangeRevision') || ack.fixedRangeRevision === fixedRangeBaseline?.[0]?.revision);
      let ready = fixedRangeConfirmed;
      if (requestGeneration === generation && ack?.ok && ack.fixedRanges === 1
        && ack.deviceId === summary?.deviceId && summary.nativeRanges && !fixedRangeConfirmed) {
        try {
          const target = url.replace(/\/api\/ingest$/, '');
          const fixedRangeOptions = { ...options, encodeCache: fixedRangeEncodeCache };
          let committed = await uploadFixedRangeVersion(fetchFn, target, fixedRangeRecord, headers, fixedRangeOptions,
            ack.fixedRangeDelta === 1 ? fixedRangeBaseline ?? [] : [], ack.fixedRangeBatch === 1, ack.fixedRangeIndexDelta === 1);
          if (!committed && daily) {
            ready = false;
            committed = await uploadFixedRangeVersion(fetchFn, target, { ...summary, dailySessionPeriods: undefined }, headers, options);
          } else if (committed) {
            ready = true;
          }
          if (committed && requestGeneration === generation) {
            acknowledgedFixedRangeAt = daily && !ready ? null : fixedRangeAt;
            fixedRangeBaseline = ack.fixedRangeDelta === 1 ? committed : null;
          }
          if (!ready) {
            const detail = daily && committed ? 'daily session ranges' : 'fixed ranges';
            options.logger?.(`fixed range upload deferred: could not publish ${detail}`);
          }
        } catch (error) {
          options.logger?.(`fixed range upload deferred: ${error.message}`);
        }
      }
      if (daily && ready && deltaBaseline && ack?.historyCalendarRetained !== true
        && result.payload?.history?.dailyTotalsOmitted > 0
        && requestGeneration === generation) {
        try {
          const original = historyForSync(summary.history, summary.periodWindows);
          if (!original?.summary?.activeDaysComplete || !Array.isArray(original.dailyTotals)) return result;
          const compact = { ...result.payload,
            today: { ...result.payload.today, sessions: undefined },
            month: { ...result.payload.month, sessions: undefined },
            history: {
              ...result.payload.history, dailyTotalsOmitted: undefined, dailyTotals: original.dailyTotals,
              summary: { ...result.payload.history.summary, activeDaysComplete: true }
            }
          };
          const body = JSON.stringify({ deviceId: summary.deviceId, baseRevision: deltaBaseline.revision,
            patch: statsPatch(deltaBaseline.payload, compact) });
          if (Buffer.byteLength(body) > MAX_JSON_BODY_BYTES) {
            throw new RangeError('History calendar patch exceeds the Hub upload limit');
          }
          const compactHeaders = new Headers(headers);
          compactHeaders.set(FIXED_RANGE_HEADER, FIXED_RANGE_VERSION);
          const response = await fetchFn(`${url}/compact`, { method: 'POST', headers: compactHeaders, body });
          if (response.ok) return { ...result, response };
          await response.arrayBuffer();
          throw new Error(`Hub returned ${response.status}`);
        } catch (error) {
          options.logger?.(`compact ingest deferred: ${error.message}`);
        }
      }
      return result;
    } catch (error) {
      if (requestGeneration === generation) { acknowledged = null; deltaBaseline = null; }
      throw error;
    }
  }

  upload.resetHistory = resetHistory;
  return upload;
}

module.exports = {
  LEGACY_SYNC_PAYLOAD_BUDGET_BYTES,
  SYNC_PAYLOAD_BUDGET_BYTES,
  buildSyncPayload,
  createSyncPayloadUploader,
  postSyncPayload,
  serializeSyncPayload,
  syncPayload
};
