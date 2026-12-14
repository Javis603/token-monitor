import publisher from './statsPublisher.js';
import statsDelta from '../shared/statsDelta.js';

type Stats = Record<string, unknown>;
type StampedStats = Stats & { snapshot: { id: number; source: number } };
type Snapshots = Pick<ReturnType<typeof publisher.createRendererSnapshots>, 'stamp'>;
type Fingerprint = ReturnType<typeof statsDelta.fingerprintStats>;
type StatsMessage = {
  event: string;
  data: { stats: Stats; reason?: string; [key: string]: unknown };
};

type Push = {
  payload: StatsMessage;
  visibleStats: Stats;
  snapshots: Snapshots;
  previous: Fingerprint;
  widget: boolean;
  dashboard: boolean;
  deferred?: boolean;
};

// Bind pulls to the original record and the exact presentation that was sent.
// A Dashboard-only reader can stamp its own projection without building the widget's.
export function stampRendererStats(snapshots: Snapshots, stats: Stats, visibleStats: Stats, dashboard: boolean): StampedStats {
  return snapshots.stamp(stats, publisher.rendererStats(visibleStats, { dashboard }), visibleStats);
}

// The caller owns IPC and the widget baseline. Preparing a message alone does
// not establish that the renderer received it.
export function prepareStatsPush({ payload, visibleStats, snapshots, previous, widget, dashboard, deferred }: Push) {
  const { stats, reason } = payload.data;
  const wantsWidget = widget || deferred;
  const wantsDashboard = dashboard && !deferred;
  if (!wantsWidget && !wantsDashboard) return { widget: null, dashboard: null, fingerprint: null };

  const copy = stampRendererStats(snapshots, stats, visibleStats, !wantsWidget);
  const full = (value: StampedStats) => ({ ...payload, data: { ...payload.data, stats: value } });
  // Dashboard keeps per-device project rollups and never consumes widget deltas.
  let dashboardMessage = null;
  if (wantsDashboard) {
    dashboardMessage = full(wantsWidget
      ? { ...publisher.rendererStats(visibleStats, { dashboard: true }), snapshot: copy.snapshot }
      : copy);
  }
  if (!wantsWidget) return { widget: null, dashboard: dashboardMessage, fingerprint: null };

  const forceFull = deferred || reason === 'read' || reason === 'presentation';
  const { delta, fingerprint } = statsDelta.buildStatsDelta(forceFull ? null : previous, copy);
  if (!delta) return { widget: full(copy), dashboard: dashboardMessage, fingerprint };

  const { stats: _stats, ...metadata } = payload.data;
  return {
    widget: { ...payload, data: { ...metadata, statsDelta: delta } },
    dashboard: dashboardMessage,
    fingerprint
  };
}
