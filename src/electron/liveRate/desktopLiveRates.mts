import tokenRateApi from '../renderer/tokenRatePresentation.js';

type Counters = { timedOutputTokens?: number; timedTokens?: number; timedDurationMs?: number };
type Period = Counters & { modelThroughput?: Record<string, Counters> };
type Periods = { today?: Period };
type Rate = { speed: number; burn: number };
type Sample = Rate & {
  sampledAt: number;
  expiresAt: number;
  revision: number;
  idle: boolean;
  deviceCount: number;
  devices: { id: string; name: string; models: (Rate & { model: string })[] }[];
};
type Reading = { sample: Sample | null; history: (Rate & { at: number })[] };

type RateStats = {
  periods?: Periods;
  devices?: { deviceId: string; periods?: Periods; trackedClients?: string[]; stale?: boolean }[];
};

type Projection = {
  stats: RateStats | null;
  deviceId: string;
  hubMode: string;
  source: string;
  aliases: string;
  accounting: boolean;
  desktop: 'none' | 'sample' | 'history';
  deviceOnly: boolean;
  dashboardEnabled: boolean;
};

type Entry = { id: string; name: string; period: Period };
type Selection = { source: string; entries: Entry[] };
type Request = { entries: Entry[]; historyEnabled: boolean };

function createScope(now: () => number) {
  return {
    tracker: tokenRateApi.createLiveTokenRateGroupTracker({ now, activeMs: 8000, clearMs: 180000 }),
    history: tokenRateApi.createLiveTokenRateHistory({ now }),
    context: null as string | null
  };
}

type Scope = ReturnType<typeof createScope>;

function readScope(state: Scope, { entries, historyEnabled }: Request, context: string, accounting: boolean, aliasesChanged: boolean): Reading {
  const { tracker, history } = state;
  if (state.context !== context) {
    state.context = context;
    tracker.reset(entries);
    history.reset();
  } else if (accounting) {
    const result = tracker.observe(entries);
    if (result.changed && !result.sample) history.reset();
    if (historyEnabled) history.observe(result.sample);
  } else if (aliasesChanged) {
    // Keep the displayed reading while updating the next model-delta baseline.
    tracker.observe(entries);
  }
  if (!historyEnabled) history.reset();
  return { sample: tracker.getSample(), history: history.getSamples() };
}

// One tracker per requested scope, shared across the widget, docks and Dashboard.
// The owner schedules a single repaint against the same epoch clock.
export function createDesktopLiveRates(now: () => number = Date.now) {
  const scopes = new Map<string, Scope>();
  let lastAliases = '';

  return function project({
    stats, deviceId, hubMode, source, aliases, accounting, desktop, deviceOnly, dashboardEnabled
  }: Projection) {
    const requested = new Map<string, Request>();
    const devices = new Set<string>();
    let localScope: string | undefined;
    let allScope: string | undefined;
    let desktopScope: string | undefined;
    const syncMode = tokenRateApi.isSharedSyncMode(hubMode);
    if (stats && (desktop !== 'none' || dashboardEnabled)) {
      const local: Selection = tokenRateApi.selectLiveTokenRatePeriods(stats, deviceId, hubMode, 'device');
      const all: Selection = syncMode && (dashboardEnabled || !deviceOnly)
        ? tokenRateApi.selectLiveTokenRatePeriods(stats, deviceId, hubMode, 'all')
        : local;
      localScope = local.source;
      if (dashboardEnabled) {
        allScope = all.source;
        requested.set(all.source, { entries: all.entries, historyEnabled: true });
        for (const entry of all.entries) {
          devices.add(entry.id);
          requested.set(entry.id, { entries: [entry], historyEnabled: true });
        }
        // The fleet can filter out a stale local device. Keep the dock's selection.
        devices.add(local.source);
        requested.set(local.source, { entries: local.entries, historyEnabled: true });
      }
      if (desktop !== 'none') {
        const selection = deviceOnly ? local : all;
        desktopScope = selection.source;
        if (!requested.has(desktopScope)) {
          requested.set(desktopScope, { entries: selection.entries, historyEnabled: desktop === 'history' });
        }
      }
    }

    for (const key of scopes.keys()) {
      if (!requested.has(key)) scopes.delete(key);
    }
    const localDevice = stats?.devices?.find(device => device.deviceId === deviceId);
    const clients = localDevice?.trackedClients;
    const collectedClients = Array.isArray(clients) ? [...clients].sort().join(',') : '';
    // Switching from aggregate counters to the local device needs a new baseline.
    const usesAggregateFallback = !syncMode && !localDevice?.periods?.today;
    const localContext = JSON.stringify([source, collectedClients, usesAggregateFallback]);
    const aliasesChanged = aliases !== lastAliases;
    lastAliases = aliases;
    const empty: Reading = { sample: null, history: [] };
    let desktopReading = empty;
    let allReading = empty;
    const deviceReadings = new Map<string, Reading>();
    let expiresAt = Infinity;
    for (const [key, request] of requested) {
      let state = scopes.get(key);
      if (!state) {
        state = createScope(now);
        scopes.set(key, state);
      }
      const remoteDevice = devices.has(key) && key !== localScope;
      const reading = readScope(state, request, remoteDevice ? source : localContext, accounting, aliasesChanged);
      if (key === desktopScope) desktopReading = reading;
      if (key === allScope) allReading = reading;
      if (devices.has(key)) deviceReadings.set(key.slice('device:'.length), reading);
      expiresAt = Math.min(expiresAt, state.tracker.nextExpiryAt() ?? Infinity, state.history.nextExpiryAt() ?? Infinity);
    }

    return {
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
      desktop: desktopReading,
      dashboard: {
        all: allReading,
        devices: Object.fromEntries(deviceReadings)
      }
    };
  };
}
