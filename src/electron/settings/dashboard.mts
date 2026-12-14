import limits from '../../shared/limits/collector.js';
import macBackdrop from '../macBackdropMode.js';
import pluginLimits from '../plugins/limits.js';
import periods from '../renderer/fixedPeriodRanges.js';
import windowBehavior from '../windowBehavior.js';
import type { createDefaultSettings } from './defaults.mts';

const toggles = [
  'dashboardFollowPeriodTabs', 'dashboardShowVelocity', 'dashboardShowQuotas',
  'dashboardShowFlowTooltips', 'dashboardHighlightLowLimits'
] as const;

type Toggles = Pick<ReturnType<typeof createDefaultSettings>, typeof toggles[number]>;
type Preferences = Toggles & {
  dashboardHeatmapMetric: 'cost' | 'tokens' | null;
  dashboardStageView: '2d' | '3d' | 'flow';
  dashboardBackdrop: string;
  dashboardWindowBehavior: string;
  dashboardFlowMode: 'stagger' | 'sync';
  dashboardRibbonMode: 'tokens' | 'tools';
  dashboardVisiblePeriods: string[];
  dashboardQuotaProviderOrder: string;
};
type Input = Partial<Record<keyof Preferences, unknown>>;

export function normalizeHeatmapMetric(value: unknown, fallback: unknown = 'cost') {
  const next = String(value || '').trim();
  if (next === 'tokens' || next === 'cost') return next;
  return fallback === 'tokens' ? 'tokens' : 'cost';
}

export function normalizeDashboardBackdrop(value: unknown, platform: NodeJS.Platform) {
  if (value === 'solid') return value;
  if (typeof value !== 'string') return 'inherit';
  if (platform === 'darwin' && (value === 'vibrancy' || macBackdrop.isLiquidGlassBackdrop(value))) return value;
  if (platform === 'win32' && ['acrylic', 'mica', 'mica-alt', 'accent'].includes(value)) return value;
  return 'inherit';
}

// Only a saved file can predate the backdrop selector. A live null resets to
// inherit even if a legacy dashboardFlat key is still present on disk.
export function readDashboardPreferences(saved: Input & { dashboardFlat?: unknown }, defaults: Toggles, platform: NodeJS.Platform) {
  const preferences = normalizeDashboardPatch(saved, defaults, platform);
  if (saved.dashboardBackdrop == null) preferences.dashboardBackdrop = saved.dashboardFlat === true ? 'solid' : 'inherit';
  return preferences;
}

// Return only supplied display preferences. Window bounds and all other keys
// remain with their owners. Empty toggles use install defaults on load and the
// current setting on edit.
export function normalizeDashboardPatch(input: Input, fallback: Toggles, platform: NodeJS.Platform): Partial<Preferences> {
  const result: Partial<Preferences> = {};
  const { dashboardHeatmapMetric, dashboardStageView, dashboardVisiblePeriods } = input;
  if (dashboardHeatmapMetric !== undefined) {
    result.dashboardHeatmapMetric = dashboardHeatmapMetric === null ? null : normalizeHeatmapMetric(dashboardHeatmapMetric);
  }
  if (input.dashboardWindowBehavior !== undefined) {
    result.dashboardWindowBehavior = windowBehavior.normalizeWindowBehavior(input.dashboardWindowBehavior, 'normal');
  }
  if (input.dashboardBackdrop !== undefined) result.dashboardBackdrop = normalizeDashboardBackdrop(input.dashboardBackdrop, platform);
  if (dashboardStageView !== undefined) {
    result.dashboardStageView = dashboardStageView === '2d' || dashboardStageView === '3d' ? dashboardStageView : 'flow';
  }
  if (input.dashboardFlowMode !== undefined) result.dashboardFlowMode = input.dashboardFlowMode === 'stagger' ? 'stagger' : 'sync';
  if (input.dashboardRibbonMode !== undefined) result.dashboardRibbonMode = input.dashboardRibbonMode === 'tokens' ? 'tokens' : 'tools';
  if (input.dashboardQuotaProviderOrder !== undefined) {
    result.dashboardQuotaProviderOrder = pluginLimits.desktopProviderPreference(input.dashboardQuotaProviderOrder ?? '', limits.parseLimitProviders);
  }
  if (dashboardVisiblePeriods !== undefined) {
    result.dashboardVisiblePeriods = Array.isArray(dashboardVisiblePeriods)
      ? periods.PERIOD_TAB_OPTIONS.filter(period => dashboardVisiblePeriods.includes(period))
      : [];
  }
  for (const key of toggles) {
    if (input[key] !== undefined) result[key] = limits.parseBoolean(input[key], fallback[key]);
  }
  return result;
}
