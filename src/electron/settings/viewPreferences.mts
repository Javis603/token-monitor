import tracking from '../../shared/clientTracking.js';
import limits from '../../shared/limits/collector.js';
import providers from '../../shared/limits/providers.js';
import usageItems from '../../shared/limits/usageItems.js';
import pluginLimits from '../plugins/limits.js';
import clients from '../renderer/clientDisplayPreferences.js';
import periods from '../renderer/fixedPeriodRanges.js';
import home from '../renderer/homeModulePreferences.js';
import ranking from '../renderer/usageAttributionRows.js';
import views from '../renderer/viewDisplayPreferences.js';
import { normalizeHeatmapMetric } from './dashboard.mts';
import { defaultLimitProviderOrder, HOME_LIMIT_ACCOUNT_COUNT_DEFAULT, type createDefaultSettings } from './defaults.mts';

const { parseBoolean, parseLimitProviders } = limits;
const clientIds = tracking.KNOWN_CLIENTS.split(',');
const viewIds = ['home', 'limits', 'tool', 'model', 'project', 'session', 'device', 'trends', 'subscriptions', 'leaderboard', 'status'];
const homeModules = home.DEFAULT_HOME_MODULE_ORDER.split(',').map((id: string) => ({ id }));
const monthModes = new Set(['month', 'yesterday', 'week', 'last7', 'last30']);

type Preferences = Pick<ReturnType<typeof createDefaultSettings>,
  | 'clientDisplayOrder' | 'separateQoderClients' | 'hiddenClients' | 'pinnedClients'
  | 'viewDisplayOrder' | 'hiddenViews' | 'homeModuleOrder' | 'hiddenHomeModules' | 'homeModuleCounts'
  | 'showHomeLimitBars' | 'showExactHomeTrendTokens' | 'homeVendorColors' | 'homeLimitDisplayMode'
  | 'homeSessionDisplayMode' | 'showHomeLimitProviderNames' | 'homeLimitProviderOrder'
  | 'hiddenHomeLimitProviders' | 'limitProviderHiddenItems' | 'homeLimitAccountCount'
  | 'periodMonthMode' | 'modelRankingMetric' | 'sessionTitlesEnabled' | 'sessionContextMetric'
  | 'projectBreakdownMode' | 'heatmapMetric' | 'homeActiveDaysWindow'
> & { periodTabOrder: string[] };

type Input = Partial<Record<keyof Preferences, unknown>>;

// Empty orders follow the app's defaults. Only expand an order if at least
// one known item survived migration, so obsolete IDs don't pin a default.
function clientOrder(value: unknown) {
  const migrated = tracking.normalizeClientsCsv(value);
  return migrated.split(',').some((id: string) => clientIds.includes(id))
    ? clients.normalizeClientDisplayOrder(migrated, clientIds).join(',') : '';
}

function viewOrder(value: unknown) {
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  return raw.some(item => viewIds.includes(String(item || '').trim().toLowerCase()))
    ? views.normalizeViewDisplayOrder(value, viewIds).join(',') : '';
}

function homeLimitOrder(value: unknown) {
  const order = pluginLimits.desktopProviderPreference(value, parseLimitProviders);
  return order === defaultLimitProviderOrder() ? '' : order;
}

function hiddenLimitProviders(value: unknown) {
  const known = new Set(parseLimitProviders());
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  const hidden = new Set<string>();
  for (const item of raw) {
    const id = String(item || '').trim().toLowerCase();
    if (known.has(id) || providers.isPluginLimitModuleId(id)) hidden.add(id);
  }
  return [...hidden].join(',');
}

function homeLimitAccountCount(value: unknown) {
  const count = Math.trunc(Number(value));
  return Number.isFinite(count) ? Math.max(1, Math.min(12, count)) : HOME_LIMIT_ACCOUNT_COUNT_DEFAULT;
}

function activeDaysWindow(value: unknown, fallback: string) {
  const next = String(value || '').trim();
  return next === 'year' || next === 'all' ? next : fallback;
}

// Explicit null clears an order or selection. Scalar settings generally
// keep the current value on null. The caller supplies fresh defaults at startup.
function normalize(input: Input, current: Preferences) {
  const {
    hiddenClients = current.hiddenClients, pinnedClients = current.pinnedClients,
    hiddenViews = current.hiddenViews, homeModuleOrder = current.homeModuleOrder,
    hiddenHomeModules = current.hiddenHomeModules, hiddenHomeLimitProviders = current.hiddenHomeLimitProviders
  } = input;
  const month = input.periodMonthMode ?? current.periodMonthMode;
  const context = String(input.sessionContextMetric ?? current.sessionContextMetric).trim();
  return {
    clientDisplayOrder: input.clientDisplayOrder === undefined ? current.clientDisplayOrder : clientOrder(input.clientDisplayOrder),
    separateQoderClients: parseBoolean(input.separateQoderClients ?? current.separateQoderClients, false),
    hiddenClients: clients.normalizeHiddenClients(tracking.normalizeClientsCsv(hiddenClients), clientIds),
    pinnedClients: clients.normalizePinnedClients(tracking.normalizeClientsCsv(pinnedClients), clientIds),
    viewDisplayOrder: input.viewDisplayOrder === undefined ? current.viewDisplayOrder : viewOrder(input.viewDisplayOrder),
    hiddenViews: views.normalizeHiddenViews(hiddenViews, viewIds),
    homeModuleOrder: home.normalizeHomeModuleOrder(homeModuleOrder, homeModules).join(','),
    hiddenHomeModules: home.normalizeHiddenHomeModules(hiddenHomeModules, homeModules),
    homeModuleCounts: home.normalizeHomeModuleCounts(input.homeModuleCounts, current.homeModuleCounts),
    showHomeLimitBars: parseBoolean(input.showHomeLimitBars ?? current.showHomeLimitBars, false),
    showExactHomeTrendTokens: parseBoolean(input.showExactHomeTrendTokens ?? current.showExactHomeTrendTokens, false),
    homeVendorColors: parseBoolean(input.homeVendorColors ?? current.homeVendorColors, false),
    homeSessionDisplayMode: home.normalizeHomeSessionDisplayMode(input.homeSessionDisplayMode ?? current.homeSessionDisplayMode),
    showHomeLimitProviderNames: parseBoolean(input.showHomeLimitProviderNames ?? current.showHomeLimitProviderNames, false),
    homeLimitProviderOrder: input.homeLimitProviderOrder === undefined ? current.homeLimitProviderOrder : homeLimitOrder(input.homeLimitProviderOrder),
    hiddenHomeLimitProviders: hiddenLimitProviders(hiddenHomeLimitProviders),
    limitProviderHiddenItems: usageItems.normalizeLimitProviderHiddenItems(input.limitProviderHiddenItems ?? current.limitProviderHiddenItems),
    periodMonthMode: typeof month === 'string' && monthModes.has(month) ? month : 'month',
    periodTabOrder: input.periodTabOrder === undefined ? current.periodTabOrder : periods.normalizePeriodTabOrder(input.periodTabOrder),
    modelRankingMetric: ranking.normalizeRankingMetric(input.modelRankingMetric ?? current.modelRankingMetric),
    sessionTitlesEnabled: parseBoolean(input.sessionTitlesEnabled ?? current.sessionTitlesEnabled, true),
    // A session's working context defaults to used, independently of provider quotas.
    sessionContextMetric: context === 'remaining' ? 'remaining' : 'used',
    projectBreakdownMode: (input.projectBreakdownMode ?? current.projectBreakdownMode) === 'model' ? 'model' : 'tool',
    heatmapMetric: normalizeHeatmapMetric(input.heatmapMetric, current.heatmapMetric),
    homeActiveDaysWindow: activeDaysWindow(input.homeActiveDaysWindow, current.homeActiveDaysWindow)
  };
}

export function readViewPreferences(saved: Input & { homeLimitDisplayModeDefaulted?: unknown, homeSystemModuleOffered?: unknown }, defaults: Preferences) {
  // Merging defaults first would mask a missing marker on older installations.
  const display = home.migrateHomeLimitDisplayMode(saved.homeLimitDisplayMode, saved.homeLimitDisplayModeDefaulted);
  const preferences = normalize(saved, defaults);
  // System readings sample the OS every second while shown, so the module
  // starts hidden, including in layouts saved before it existed. The marker
  // keeps a later choice to show it.
  const offerSystem = saved.homeSystemModuleOffered !== true;
  if (offerSystem) {
    preferences.hiddenHomeModules = home.normalizeHiddenHomeModules(`${preferences.hiddenHomeModules},system`, homeModules);
  }
  return {
    preferences: {
      ...preferences,
      homeLimitDisplayMode: display.mode,
      homeLimitDisplayModeDefaulted: true,
      homeSystemModuleOffered: true,
      homeLimitAccountCount: homeLimitAccountCount(saved.homeLimitAccountCount)
    },
    savePending: display.changed || offerSystem
  };
}

export function normalizeViewPatch(patch: Input, current: Preferences): Preferences {
  return {
    ...normalize(patch, current),
    homeLimitDisplayMode: home.normalizeHomeLimitDisplayMode(patch.homeLimitDisplayMode ?? current.homeLimitDisplayMode),
    homeLimitAccountCount: homeLimitAccountCount(patch.homeLimitAccountCount ?? current.homeLimitAccountCount)
  };
}
