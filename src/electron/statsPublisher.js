'use strict';

const { projectLimitPlanLabels } = require('../shared/limits/core');
const providerPresentationPolicies = require('./renderer/limits/presentationPolicies');

// A published stats snapshot is read by every surface the main process feeds —
// renderer, tray, edge dock, Widget — and each of them asks for the presentation
// projection of the same object. The projection walks every session, so it runs
// once per snapshot and settings key rather than once per reader. Keyed by the
// snapshot object itself: a snapshot is never mutated after it is published, and
// a WeakMap lets superseded snapshots go with their projections.
function createStatsPresentationCache() {
  const cache = new WeakMap();
  return {
    invalidate(stats) { cache.delete(stats); },
    updateActivity(previous, next, project) {
      const hit = cache.get(previous);
      if (hit) cache.set(next, { key: hit.key, result: project(hit.result) });
    },
    get(stats, key, project) {
      if (!stats || typeof stats !== 'object') return project(stats);
      const hit = cache.get(stats);
      if (hit && hit.key === key) return hit.result;
      const result = project(stats);
      cache.set(stats, { key, result });
      return result;
    }
  };
}

// Hub client mode republishes on every local tick and on every hub event,
// including the hub's echo of this device's own upload a few hundred ms later.
// Each publish recomposes and ships the whole stats tree, so requests inside one
// window collapse into a single publish of whatever is newest when it closes.
//
// The batch keeps one request, and a remote one beats a local one: the renderer
// reads a `local` reason as "says nothing about the Hub connection", so letting
// a later local tick stand in for a Hub event would lose that evidence.
function createStatsPublicationBatcher(options = {}) {
  const publish = options.publish;
  if (typeof publish !== 'function') throw new TypeError('publish must be a function');
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const windowMs = Math.max(0, Number(options.windowMs) || 0);
  let timer = null;
  let remote = null;
  let local = null;

  function clearTimerOnly() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  function take() {
    const batch = remote || local;
    remote = null;
    local = null;
    return batch;
  }

  function flush() {
    clearTimerOnly();
    const batch = take();
    if (batch) publish(batch);
  }

  function request(entry) {
    if (!entry) return;
    if (entry.reason === 'local') local = entry;
    else remote = entry;
    if (timer !== null) return;
    timer = setTimer(flush, windowMs);
    timer?.unref?.();
  }

  function cancel() {
    clearTimerOnly();
    take();
  }

  return { request, flush, cancel };
}

function withoutSessionDetail(period, keepProjects = false) {
  if (!period || typeof period !== 'object') return period;
  if (!('sessions' in period) && !('projects' in period)) return period;
  const summary = { ...period };
  delete summary.sessions;
  if (!keepProjects) delete summary.projects;
  return summary;
}

function projectDesktopPlanLabels(record, accountPresentation) {
  // Settings can receive a local reading before the published stats reach it.
  record = projectLimitPlanLabels(record, accountPresentation);
  const providers = record?.limits?.providers;
  if (!Array.isArray(providers)) return record;
  const projectedProviders = providers.map(provider => {
    const policy = providerPresentationPolicies[provider?.provider];
    if (!policy?.planLabel) return provider;
    const label = provider.planLabel || policy.legacyPlanLabel?.(provider);
    if (typeof label !== 'string') return provider;
    const planLabel = policy.planLabel(label, provider);
    return planLabel === label ? provider : { ...provider, planLabel };
  });
  return projectedProviders.some((provider, index) => provider !== providers[index])
    ? { ...record, limits: { ...record.limits, providers: projectedProviders } }
    : record;
}

// The shape the renderer receives, cut at the IPC boundary because structured
// clone copies every byte on the main thread. Main keeps the full snapshot: the
// exporter, tray, edge dock and Widget read it there.
//
// - Device records omit sessions. Only Dashboard needs per-device project
//   rollups for its device filter.
// - The all-time session list is pulled, not pushed (`stats:allTimeSessions`).
//   It is most of the payload and only one view shows it, so shipping it on
//   every publish would clone it for nothing nearly every time.
function rendererStats(stats, { dashboard = false } = {}) {
  if (!stats || typeof stats !== 'object') return stats;
  const result = { ...projectDesktopPlanLabels(stats) };
  const allTime = stats.periods?.allTime;
  if (allTime && typeof allTime === 'object' && 'sessions' in allTime) {
    const { sessions: _sessions, ...summary } = allTime;
    result.periods = { ...stats.periods, allTime: summary };
  }
  if (Array.isArray(stats.devices)) {
    result.devices = stats.devices.map((record) => {
      // Account controls can prefer their own device's reading to the aggregate.
      const device = projectDesktopPlanLabels(record);
      if (!device?.periods || typeof device.periods !== 'object') return device;
      const periods = {};
      for (const [name, period] of Object.entries(device.periods)) periods[name] = withoutSessionDetail(period, dashboard);
      return { ...device, periods };
    });
  }
  return result;
}

// A detail the renderer pulls has to belong to the stats it is showing, not to
// whatever main published since. Every snapshot handed to the renderer is
// stamped with an id it can pull by, and with the source generation it came
// from, so a list pulled under one Hub is never shown under another. Only the
// most recently stamped snapshots stay addressable: the renderer only ever
// pulls for the one it holds, and a newer push brings a newer id. Stamping an
// older snapshot again (a presentation refresh re-sends `latestStats`) makes it
// recent again under its original source. A replacement presentation gets a
// new id so a missed presentation push cannot be mistaken for a delta base.
function createRendererSnapshots(options = {}) {
  const source = options.source;
  if (typeof source !== 'function') throw new TypeError('source must be a function');
  // Keep the current snapshot and two predecessors addressable. A local
  // publication has captured inputs to replay after GC. Use its original tree
  // while main or an in-flight reader still holds it. Other sources need the
  // exact original object, including their associated Hub revisions.
  const limit = Math.max(1, Number(options.limit) || 3);
  const tags = new WeakMap();
  const projections = new WeakMap();
  const byId = new Map();
  let nextId = 1;

  function remember(tag, stats) {
    const replay = options.replayFor?.(stats);
    const previous = byId.get(tag.id);
    // Keep captured detail data with the issued ID, even when activity
    // replaces its stats object or the local accounting tree is replayed.
    const details = previous ? previous.details : options.detailsFor?.(stats);
    byId.delete(tag.id);
    byId.set(tag.id, replay
      ? { source: tag.source, ref: new WeakRef(stats), replay, details }
      : { source: tag.source, stats, details });
    if (byId.size > limit) byId.delete(byId.keys().next().value);
  }

  function tagFor(stats, projection) {
    let tag = tags.get(stats);
    if (!tag || (projection && projections.has(tag) && projections.get(tag) !== projection)) {
      tag = { id: nextId, source: tag?.source ?? source() };
      nextId += 1;
      tags.set(stats, tag);
    }
    if (projection) projections.set(tag, projection);
    return tag;
  }

  return {
    hasSnapshots: () => byId.size > 0,
    clear(current) {
      // A presentation change can give the same current record several IDs.
      // Compare records without rebuilding any collected local snapshots.
      const releasedHistory = [...byId.values()].some(entry =>
        (entry.replay ? entry.ref.deref() : entry.stats) !== current);
      byId.clear();
      return releasedHistory;
    },
    updateActivity(previous, next) {
      const tag = tagFor(previous);
      tags.set(next, tag);
      // Activity can arrive without an accounting push to either window.
      // Only a stamped snapshot can be the target of a renderer pull.
      if (byId.has(tag.id)) remember(tag, next);
      return { ...tag };
    },
    stamp(stats, copy, projection) {
      if (!stats || typeof stats !== 'object' || !copy || typeof copy !== 'object') return copy;
      const tag = tagFor(stats, projection);
      remember(tag, stats);
      return { ...copy, snapshot: { ...tag } };
    },
    getDetails(id, expectedSource) {
      const entry = byId.get(id);
      return entry && (expectedSource === undefined || entry.source === expectedSource) ? entry.details : undefined;
    },
    get(id, expectedSource) {
      const entry = byId.get(id);
      if (!entry || (expectedSource !== undefined && entry.source !== expectedSource)) return null;
      if (!entry.replay) return entry.stats;
      const original = entry.ref.deref();
      if (original) return original;
      const restored = entry.replay();
      entry.ref = new WeakRef(restored);
      return restored;
    }
  };
}

module.exports = { createRendererSnapshots, createStatsPresentationCache, createStatsPublicationBatcher, projectDesktopPlanLabels, rendererStats };
