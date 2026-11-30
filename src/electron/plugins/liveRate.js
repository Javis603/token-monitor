'use strict';

const { createLiveTokenRateGroupTracker, selectLiveTokenRatePeriods } = require('../renderer/tokenRatePresentation');
const { isGrokBotSession, nextSessionStatusChangeAt, sessionActivityState, sessionWithActivity } = require('../../shared/sessionLive');

const MAX_AGENTS = 64;

function sessionModel(session) {
  const latest = typeof session?.latestModel === 'string' ? session.latestModel.trim() : '';
  if (latest) return latest;
  let best = null, bestTokens = -1;
  for (const [model, tokens] of Object.entries(session?.models || {})) {
    const value = Number(tokens);
    if (Number.isFinite(value) && value > bestTokens) { best = model; bestTokens = value; }
  }
  return best;
}

// Agents working right now in the same periods the rate reads. Sessions that
// overlap run in parallel (the reason their rates add), so each one counts.
// "Working" is the Sessions list's own running state: its transcript moved
// within the running window with no turn-end after it, or its client's live
// observation says running. Ended, waiting and idle sessions do not count.
function activeAgents(entries, now) {
  const agents = [];
  const sessions = [];
  for (const { id, period } of entries) {
    for (const key of Object.keys(period?.sessions || {})) {
      const session = sessionWithActivity(period, key, undefined, now);
      if (!session || typeof session !== 'object') continue;
      sessions.push(session);
      if (sessionActivityState(session, now) !== 'running') continue;
      agents.push({ key: `${id}|${key}`, client: String(session.client || 'unknown'), model: sessionModel(session),
        grokBot: isGrokBotSession(session, key) });
    }
  }
  agents.sort((a, b) => a.client.localeCompare(b.client) || String(a.model).localeCompare(String(b.model)) || a.key.localeCompare(b.key));
  const changeAt = nextSessionStatusChangeAt(sessions, now) || null;
  return { count: agents.length, agents: agents.slice(0, MAX_AGENTS).map(({ key, ...agent }) => agent), changeAt };
}

// A host-owned, demand-driven reader of captured snapshots. It uses the native
// matched-counter tracker, never collector/renderer elapsed time or new scans.
function createLiveRateResource({ now, onChange, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const groups = new Map();
  let stats = null, context = {}, identity = '', revision = 0, timer = null;

  function selection(deviceId) {
    if (stats?.stale === true) return { entries: [], reason: 'stale' };
    if (deviceId !== null) {
      const device = stats?.devices?.find(d => d.deviceId === deviceId);
      return { entries: device && !device.stale && device.periods?.today
        ? [{ id: `device:${deviceId}`, period: device.periods.today }] : [],
      reason: device?.stale ? 'stale' : 'missingData' };
    }
    const selected = selectLiveTokenRatePeriods(stats, context.deviceId, context.hubMode, 'all');
    const allStale = selected.source === 'devices:all' && stats?.devices?.length > 0 && stats.devices.every(d => d.stale === true);
    return { ...selected, reason: allStale ? 'stale' : 'missingData' };
  }
  function value(deviceId, selected, sample = null, hadSample = false) {
    const working = activeAgents(selected.entries, now());
    const supported = selected.entries.some(({ period }) => period?.capabilities?.throughput !== false
      && ['timedTokens', 'timedOutputTokens', 'timedDurationMs'].every(k => typeof period?.[k] === 'number' && Number.isFinite(period[k]) && period[k] >= 0));
    return { deviceId, state: sample ? sample.idle ? 'idle' : 'live' : 'unavailable',
      reason: sample ? null : !selected.entries.length ? selected.reason : !supported ? 'unsupportedTiming' : hadSample ? 'expired' : 'waitingForSample',
      speed: sample?.speed ?? null, burn: sample?.burn ?? null, sampledAt: sample?.sampledAt ?? null,
      expiresAt: sample?.expiresAt ?? null, sampleRevision: sample?.revision ?? null, deviceCount: sample?.deviceCount ?? 0,
      activeAgents: working.count, agents: working.agents, agentsChangeAt: working.changeAt };
  }
  function refresh(group, observe, reset = false) {
    const selected = selection(group.deviceId);
    const boundary = selected.source ?? null;
    if (reset || boundary !== group.boundary) {
      group.tracker.reset(selected.entries);
      group.boundary = boundary;
      group.hadSample = false;
    } else if (observe) {
      const result = group.tracker.observe(selected.entries);
      const present = new Set(selected.entries.map(e => e.id));
      const removed = group.members.some(id => !present.has(id));
      // Active survivors are already recomputed by observe(). Only clear the
      // retained idle aggregate when it could still contain a departed device.
      if (removed && result.sample?.idle) {
        group.tracker.reset(selected.entries); group.hadSample = false;
      } else if (result.changed && !result.sample) group.hadSample = false;
    }
    group.members = selected.entries.map(e => e.id);
    const sample = group.tracker.getSample();
    group.hadSample ||= !!sample;
    const reading = value(group.deviceId, selected, sample, group.hadSample);
    const signature = JSON.stringify(reading);
    if (reset || signature !== group.signature) { group.value = reading; group.signature = signature; group.revision = ++revision; }
  }
  function addScope(deviceId) {
    const group = { deviceId, tracker: createLiveTokenRateGroupTracker({ now }), boundary: undefined, members: [], hadSample: false };
    groups.set(deviceId, group);
    refresh(group, false);
  }
  function schedule() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    let deadline = Infinity;
    for (const group of groups.values()) {
      deadline = Math.min(deadline, group.value.expiresAt ?? Infinity, group.value.agentsChangeAt ?? Infinity);
    }
    if (!Number.isFinite(deadline)) return;
    timer = setTimer(() => {
      timer = null;
      const before = revision;
      for (const group of groups.values()) refresh(group, false);
      schedule();
      if (revision !== before) onChange();
    }, Math.max(0, deadline - now()) + 1);
    timer?.unref?.();
  }
  return {
    revision: deviceId => groups.get(deviceId)?.revision ?? JSON.stringify(value(deviceId, selection(deviceId))),
    setScopes(scopes) {
      for (const id of groups.keys()) if (!scopes.has(id)) groups.delete(id);
      for (const id of scopes) if (!groups.has(id)) addScope(id);
      schedule();
    },
    publish(next, extras) {
      const nextContext = extras.liveRateContext || {};
      const nextIdentity = JSON.stringify([extras.sourceId, extras.identityEpoch, nextContext.hubMode, nextContext.deviceId, nextContext.clients]);
      const reset = identity !== nextIdentity;
      stats = next; context = nextContext; identity = nextIdentity;
      for (const group of groups.values()) refresh(group, true, reset);
      schedule();
    },
    read(deviceId) {
      return { ...(groups.get(deviceId)?.value ?? value(deviceId, selection(deviceId))) };
    },
    dispose() { if (timer !== null) clearTimer(timer); timer = null; groups.clear(); stats = null; },
    inspect: () => ({ groups: groups.size, timer: timer !== null })
  };
}

module.exports = { createLiveRateResource };
