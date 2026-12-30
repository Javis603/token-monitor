'use strict';

const { statsPatch, createStatsStreamReceiver: createReceiver } = require('./hubDelta');

const HUB_RESPONSE_HEADER = 'x-token-monitor-response';
const HUB_RESPONSE_MINIMAL = 'minimal';
const HUB_STREAM_HEADER = 'x-token-monitor-stream';
const HUB_STREAM_VERSION = '4';
// Unflushed SSE output a backpressured subscriber may hold behind the frame
// that blocked it. Small freshness and delta frames keep flowing in order while
// a large snapshot drains; anything past this budget is coalesced into a resync.
const SSE_BACKLOG_LIMIT_BYTES = 1024 * 1024;

function headerValue(source, name) {
  const headers = source?.headers || source;
  if (headers && typeof headers.get === 'function') return String(headers.get(name) || '').trim();
  const target = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === target) return String(value || '').trim();
  }
  return '';
}

function wantsMinimalResponse(source) {
  return headerValue(source, HUB_RESPONSE_HEADER).toLowerCase() === HUB_RESPONSE_MINIMAL;
}

function wantsFreshnessEvents(source) {
  return ['3', '4'].includes(headerValue(source, HUB_STREAM_HEADER));
}

function wantsDeltaEvents(source) {
  return headerValue(source, HUB_STREAM_HEADER) === '4';
}

function createStatsStreamReceiver() {
  return createReceiver(applyFreshnessEvent);
}

function acceptsEncoding(source, requestedEncoding) {
  const requested = String(requestedEncoding || '').trim().toLowerCase();
  if (!requested) return false;
  let wildcardQuality = null;
  for (const part of headerValue(source, 'accept-encoding').split(',')) {
    const [encoding, ...parameters] = part.toLowerCase().split(';').map((segment) => segment.trim());
    const qualityParameter = parameters.find((parameter) => parameter.startsWith('q='));
    const quality = qualityParameter ? Number(qualityParameter.slice(2)) : 1;
    const accepted = Number.isFinite(quality) && quality > 0 && quality <= 1;
    if (encoding === requested) return accepted;
    if (encoding === '*') wildcardQuality = accepted;
  }
  return wildcardQuality === true;
}

// Sessions are most of a device record, and a reader of usage totals needs none.
function devicesForRequest(devices, searchParams) {
  if (searchParams.get('sessions') !== '0') return devices;
  return devices.map((device) => ({
    ...device,
    periods: Object.fromEntries(Object.entries(device.periods).map(([name, { sessions: _sessions, ...totals }]) => [name, totals]))
  }));
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && typeof value.toJSON !== 'function';
}

// Only lease clocks move out of content identity. State, presence, session keys,
// counters and transcript timestamps still require a complete snapshot.
function stripPeriodsActivityClocks(periods, bound) {
  if (!periods) return periods;
  if (bound && !isPlainRecord(periods)) bound.exact = false;
  let result = periods;
  for (const name of Object.keys(periods)) {
    const period = periods[name];
    if (!period || typeof period !== 'object') {
      if (bound) bound.exact = false;
      if (result === periods) result = { ...periods };
      result[name] = { ...period };
      continue;
    }
    if (bound && !isPlainRecord(period)) bound.exact = false;
    if (!period.sessions) continue;
    if (bound && !isPlainRecord(period.sessions)) bound.exact = false;
    let sessions = period.sessions;
    for (const key of Object.keys(period.sessions)) {
      const session = period.sessions[key];
      if (!session?.liveActivity) continue;
      if (bound) {
        if (!isPlainRecord(session) || !isPlainRecord(session.liveActivity)) bound.exact = false;
        bound.slack += 19;
      }
      if (sessions === period.sessions) sessions = { ...period.sessions };
      sessions[key] = {
        ...session,
        liveActivity: {
          ...session.liveActivity,
          observedAt: Boolean(session.liveActivity.observedAt)
        }
      };
    }
    if (sessions === period.sessions) continue;
    if (result === periods) result = { ...periods };
    result[name] = { ...period, sessions };
  }
  return result;
}

// These are observation times, never device heartbeats. Include aggregate and
// device maps independently: aggregation can select different session evidence.
function activityClocks(periods) {
  if (!periods) return {};
  let observed = null;
  for (const name of Object.keys(periods)) {
    const sessions = periods[name]?.sessions;
    if (!sessions) continue;
    let clocks = null;
    for (const key of Object.keys(sessions)) {
      const observedAt = sessions[key]?.liveActivity?.observedAt;
      if (!observedAt) continue;
      if (!clocks) clocks = [];
      clocks.push([key, observedAt]);
    }
    if (clocks) {
      if (!observed) observed = [];
      observed.push([name, Object.fromEntries(clocks)]);
    }
  }
  return observed ? { sessionActivityObservedAt: Object.fromEntries(observed) } : {};
}

function applyActivityClocks(periods, clocks) {
  let result = periods;
  for (const [name, period] of Object.entries(periods || {})) {
    if (!clocks?.[name]) continue;
    let sessions = period.sessions;
    for (const [key, session] of Object.entries(period.sessions || {})) {
      const observedAt = clocks[name][key];
      if (!session.liveActivity || typeof observedAt !== 'string'
        || !Number.isFinite(Date.parse(observedAt)) || observedAt === session.liveActivity.observedAt) continue;
      if (sessions === period.sessions) sessions = { ...sessions };
      sessions[key] = { ...session, liveActivity: { ...session.liveActivity, observedAt } };
    }
    if (sessions === period.sessions) continue;
    if (result === periods) result = { ...periods };
    result[name] = { ...period, sessions };
  }
  return result;
}

// These fields are regenerated by transport or aggregation. Everything else,
// including limit and transcript timestamps, remains part of the
// content key so a real usage, limit, project, or history update stays visible.
// `clientHealth.observedAt` is stamped by every collector scan, so its value
// travels in freshness events instead; only its presence stays in the key,
// because a freshness event can refresh the stamp but cannot remove it.
function hubStatsContentKeyWithBound(stats) {
  const bound = { exact: isPlainRecord(stats), slack: 26 };
  const { updatedAt: _updatedAt, limits, devices, ...rest } = stats || {};
  if (limits !== undefined && limits !== null && !isPlainRecord(limits)) bound.exact = false;
  if (devices !== undefined && devices !== null && (!Array.isArray(devices) || typeof devices.toJSON === 'function')) bound.exact = false;
  const { updatedAt: _limitsUpdatedAt, ...stableLimits } = limits || {};
  const key = JSON.stringify({
    ...rest,
    ...(stats?.periods ? { periods: stripPeriodsActivityClocks(stats.periods, bound) } : {}),
    limits: stableLimits,
    devices: (devices || []).map((device) => {
      if (bound.exact && !isPlainRecord(device)) bound.exact = false;
      const {
        updatedAt: _deviceUpdatedAt,
        receivedAt: _receivedAt,
        ageMs: _ageMs,
        ...stableDevice
      } = device || {};
      if (stableDevice.clientHealth) {
        if (bound.exact && !isPlainRecord(stableDevice.clientHealth)) bound.exact = false;
        bound.slack += 19;
        const { observedAt, ...stableHealth } = stableDevice.clientHealth;
        stableDevice.clientHealth = { ...stableHealth, observedAt: Boolean(observedAt) };
      }
      if (stableDevice.periods) stableDevice.periods = stripPeriodsActivityClocks(stableDevice.periods, bound);
      return stableDevice;
    })
  });
  return { key, minStatsLength: bound.exact ? Math.max(0, key.length - bound.slack) : 0 };
}

function hubStatsContentKey(stats) {
  return hubStatsContentKeyWithBound(stats).key;
}

function freshnessEvent(stats, reason = 'ingest', at = new Date().toISOString()) {
  const limitsUpdatedAt = stats?.limits?.updatedAt;
  return {
    type: 'freshness',
    reason,
    stats: {
      updatedAt: stats?.updatedAt || at,
      staleAfterMs: stats?.staleAfterMs,
      ...activityClocks(stats?.periods),
      ...(limitsUpdatedAt ? { limits: { updatedAt: limitsUpdatedAt } } : {}),
      devices: (stats?.devices || []).map((device) => ({
        deviceId: device.deviceId,
        updatedAt: device.updatedAt,
        receivedAt: device.receivedAt,
        ageMs: device.ageMs,
        stale: device.stale,
        ...activityClocks(device.periods),
        // Flat, not nested: clients that predate this field shallow-merge each
        // entry, and a partial `clientHealth` object would replace their record.
        ...(device.clientHealth?.observedAt ? { clientHealthObservedAt: device.clientHealth.observedAt } : {})
      }))
    },
    at
  };
}

function applyFreshnessEvent(stats, event) {
  if (!stats || !event?.stats) return stats;
  const byDeviceId = new Map((event.stats.devices || []).map((device) => [device.deviceId, device]));
  return {
    ...stats,
    ...(stats.periods ? { periods: applyActivityClocks(stats.periods, event.stats.sessionActivityObservedAt) } : {}),
    ...(event.stats.updatedAt ? { updatedAt: event.stats.updatedAt } : {}),
    ...(Number.isFinite(event.stats.staleAfterMs) ? { staleAfterMs: event.stats.staleAfterMs } : {}),
    ...(event.stats.limits ? { limits: { ...(stats.limits || {}), ...event.stats.limits } } : {}),
    devices: (stats.devices || []).map((device) => {
      const freshness = byDeviceId.get(device.deviceId);
      if (!freshness) return device;
      const { clientHealthObservedAt, sessionActivityObservedAt, ...timestamps } = freshness;
      return {
        ...device,
        ...timestamps,
        ...(device.periods ? { periods: applyActivityClocks(device.periods, sessionActivityObservedAt) } : {}),
        ...(clientHealthObservedAt && device.clientHealth
          ? { clientHealth: { ...device.clientHealth, observedAt: clientHealthObservedAt } }
          : {})
      };
    })
  };
}

function encodeSseEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sseClientKinds(clients) {
  let hasFreshnessClients = false;
  let hasLegacyClients = false;
  let hasDeltaClients = false;
  for (const client of clients || []) {
    if (client?.deltaEvents) hasDeltaClients = true;
    else if (client?.freshnessEvents) hasFreshnessClients = true;
    else hasLegacyClients = true;

  }
  return { hasFreshnessClients, hasLegacyClients, ...(hasDeltaClients ? { hasDeltaClients } : {}) };
}

function defineLazyStatsFrame(frames, build) {
  let cached;
  let hasCached = false;
  Object.defineProperty(frames, 'stats', {
    enumerable: true,
    configurable: true,
    get() {
      if (!hasCached) {
        cached = build();
        hasCached = true;
      }
      return cached;
    },
    set(value) {
      cached = value;
      hasCached = true;
    }
  });
}

// One stringify per distinct frame. The content-key still chooses freshness vs
// a full stats event; subscriber count must not multiply that work.
function prepareSseFanout({
  reason,
  stats,
  at,
  lastContentKey = '',
  hasFreshnessClients = false,
  hasLegacyClients = false,
  allowFreshness = true,
  hasDeltaClients = false,
  previousStats = null,
  revision = 0
} = {}) {
  const { key: nextContentKey, minStatsLength } = hubStatsContentKeyWithBound(stats);
  const unchanged = Boolean(lastContentKey) && nextContentKey === lastContentKey;
  const useFreshness = allowFreshness && unchanged;
  const frames = {
    contentKey: nextContentKey,
    unchanged: useFreshness,
    stats: '',
    freshness: ''
  };
  const needsStats = !useFreshness || hasLegacyClients || hasDeltaClients;
  const canDeferStats = needsStats && !hasLegacyClients && hasDeltaClients
    && Boolean(previousStats) && allowFreshness && (useFreshness || !hasFreshnessClients);
  const buildStatsFrame = () => encodeSseEvent('stats', {
    type: 'stats', reason, stats, at, ...(hasDeltaClients ? { revision } : {})
  });
  if (canDeferStats) {
    defineLazyStatsFrame(frames, buildStatsFrame);
  } else if (needsStats) {
    frames.stats = buildStatsFrame();
  }
  if (useFreshness && hasFreshnessClients) {
    frames.freshness = encodeSseEvent('freshness', freshnessEvent(stats, reason, at));
  }
  if (hasDeltaClients) {
    frames.baseRevision = revision - 1;
    frames.revision = revision;
    if (previousStats && useFreshness) {
      frames.delta = encodeSseEvent('freshness', { ...freshnessEvent(stats, reason, at), baseRevision: revision - 1, revision });
    } else if (previousStats && allowFreshness) {
      const delta = encodeSseEvent('delta', {
        type: 'delta', reason, baseRevision: revision - 1, revision,
        patch: statsPatch(previousStats, stats), at
      });
      // UTF-8 uses 1–3 bytes per UTF-16 code unit. Encode only if the bounds overlap.
      let smaller;
      if (canDeferStats && delta.length * 3 < minStatsLength) smaller = true;
      else {
        const statsFrame = frames.stats;
        if (delta.length * 3 < statsFrame.length) smaller = true;
        else if (delta.length >= statsFrame.length * 3) smaller = false;
        else {
          const encoder = new TextEncoder();
          smaller = encoder.encode(delta).byteLength < encoder.encode(statsFrame).byteLength;
        }
      }
      if (smaller) frames.delta = delta;
    }
  }
  return frames;
}

function sseFrameForClient(frames, client) {
  if (client?.deltaEvents) {
    return frames?.delta && client.streamRevision === frames.baseRevision ? frames.delta : frames?.stats || '';
  }
  if (frames?.unchanged && client?.freshnessEvents) return frames.freshness || '';
  return frames?.stats || '';
}

module.exports = {
  HUB_RESPONSE_HEADER,
  HUB_RESPONSE_MINIMAL,
  HUB_STREAM_HEADER,
  HUB_STREAM_VERSION,
  SSE_BACKLOG_LIMIT_BYTES,
  acceptsEncoding,
  createStatsStreamReceiver,
  devicesForRequest,
  wantsDeltaEvents,
  applyFreshnessEvent,
  encodeSseEvent,
  freshnessEvent,
  headerValue,
  hubStatsContentKey,
  prepareSseFanout,
  sseClientKinds,
  sseFrameForClient,
  wantsFreshnessEvents,
  wantsMinimalResponse
};
