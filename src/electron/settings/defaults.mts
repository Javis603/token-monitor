import { defaultCollectionPreferences } from './collection.mts';
import clientTracking from '../../shared/clientTracking.js';
import collector from '../../shared/collector.js';
import currency from '../../shared/currency.js';
import fontSettingsApi from '../../shared/fontSettings.js';
import limits from '../../shared/limits/collector.js';
import pluginPlacements from '../../shared/plugins/placements.js';
import syncUpload from '../../shared/syncUploadInterval.js';
import trayLayout from '../../shared/trayLayout.js';
import accountSettings from '../limits/accountSettings.js';
import macBackdrop from '../macBackdropMode.js';
import homeModules from '../renderer/homeModulePreferences.js';
import viewDisplay from '../renderer/viewDisplayPreferences.js';
import syncContent from '../syncContentRuntime.js';

const { normalizeLimitsRefreshMode, normalizeLimitsRefreshMs, parseBoolean, parseLimitProviders } = limits;

export const HUB_DEFAULT_PORT = 17321;
export const HOME_LIMIT_ACCOUNT_COUNT_DEFAULT = 3;

export function defaultLimitProviderOrder() {
  return parseLimitProviders().join(',');
}

// Desktop passes its environment after loading .env. Website builds and fixtures
// supply synthetic inputs so they never inherit the build machine's identity.
type DefaultsContext = {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  getDefaultDeviceId: () => string;
};

export function createDefaultSettings({ env, platform, getDefaultDeviceId }: DefaultsContext) {
  const envHubUrl = env.TOKEN_MONITOR_HUB_URL || '';
  const windowBehavior = env.TOKEN_MONITOR_ALWAYS_ON_TOP === '0' ? 'normal' : 'floating';
  const home = homeModules.defaultHomeModulePreferences();
  return {
    hubMode: envHubUrl ? 'client' : 'local',
    hubUrl: envHubUrl,
    hubProfiles: [],
    activeHubProfileId: '',
    hubHostPort: Math.max(1, Math.min(65535, Number(env.TOKEN_MONITOR_PORT) || HUB_DEFAULT_PORT)),
    hubHostHttpsUrl: '',
    // Default to TOKEN_MONITOR_SECRET so agents that already trust this env
    // value (matching what the CLI hub uses) can connect to the widget's
    // embedded hub without a fresh round of credential sharing. Falls back
    // to a random secret generated in startEmbeddedHub() if env is empty.
    hubHostSecret: env.TOKEN_MONITOR_SECRET || '',
    secret: env.TOKEN_MONITOR_SECRET || '',
    hubSyncSessionTitles: parseBoolean(env.TOKEN_MONITOR_SYNC_SESSION_TITLES, false),
    syncContentState: syncContent.normalizeSyncContentState(null),
    windowBehavior,
    alwaysOnTop: windowBehavior === 'floating',
    keepAboveTaskbar: false,
    refreshMs: Number(env.TOKEN_MONITOR_WIDGET_REFRESH_MS || 15000),
    // Linux has no system blur behind the transparent window, so lighter glass
    // there leaves text over a bare desktop.
    glassOpacity: platform === 'linux' ? 68 : 35,
    glassBlur: 0,
    macGlassTint: macBackdrop.normalizeLiquidGlassTint(undefined, 'liquid-glass'),
    macClearGlassTint: macBackdrop.normalizeLiquidGlassTint(undefined, 'liquid-glass-clear'),
    backgroundImageOpacity: 28,
    systemGlass: true,
    windowsBackdrop: 'acrylic',
    macBackdrop: 'vibrancy',
    reduceMotion: 'system',
    tokenNumberAnimation: 'roll',
    showLiveDot: true,
    showToolIcons: true,
    titleIconOnly: true,
    settingsInTitlebar: false,
    showCompactTotalTokens: false,
    detailTokensUseCompactUnits: false,
    showLiveTokenRate: false,
    liveTokenRateScope: 'all',
    compactTokenUnits: 'western',
    tokenRateMode: 'speed',
    heatmapMetric: 'cost',
    dashboardHeatmapMetric: null,
    dashboardStageView: 'flow',
    dashboardBackdrop: 'inherit',
    dashboardWindowBehavior: 'normal',
    dashboardWindowBounds: null,
    dashboardFlowMode: 'sync',
    dashboardShowFlowTooltips: true,
    dashboardRibbonMode: 'tools',
    dashboardFollowPeriodTabs: false,
    dashboardVisiblePeriods: [],
    dashboardShowVelocity: true,
    dashboardShowQuotas: true,
    dashboardHighlightLowLimits: true,
    dashboardQuotaProviderOrder: '',
    modelRankingMetric: 'tokens',
    homeActiveDaysWindow: 'all',
    showExactHomeTrendTokens: false,
    // How a live session's context gauge reads. That direction is a choice the
    // gauge cannot make on its own, so it is stated here rather than assumed:
    // `used` is what the Sessions view and this app's own readouts show, while
    // the clients' default footers tend to lead with what is left.
    sessionContextMetric: 'used',
    sessionTitlesEnabled: true,
    periodMonthMode: 'month',
    periodTabOrder: [],
    themeColors: {},
    themeBase: 'default',
    macGlassFollowSystem: true,
    macGlassLightColors: {},
    macGlassDarkColors: {},
    vendorColors: {},
    textSize: 'standard',
    interfaceFontFamily: '',
    displayFontFamily: fontSettingsApi.DEFAULT_DISPLAY_FONT,
    floatingBubbleEnabled: false,
    floatingBubbleTrigger: 'click',
    floatingBubbleContent: 'icon',
    floatingBubbleCustomLayout: trayLayout.createDefaultTrayLayout(),
    floatingBubbleBounds: null,
    notchEnabled: false,
    notchStyle: 'inherit',
    notchShape: 'auto',
    notchSummaryMode: 'sessions',
    notchSummaryEnabled: true,
    notchCustomLayout: trayLayout.createDefaultTrayLayout(),
    notchDisplayId: null,
    notchItems: null,
    notchRunningIndicatorEnabled: false,
    notchWarnColors: false,
    notchHoverAction: 'peek',
    notchHoverDelay: 0,
    notchSwipeGestures: true,
    notchHaptic: true,
    notchProgressiveBlur: true,
    notchHideSummaryInFullScreen: true,
    notchRefreshEnabled: false,
    notchSize: 'medium',
    notchCustomScale: 1,
    edgeDockEnabled: false,
    edgeDockAllDisplays: false,
    edgeDockRefreshEnabled: false,
    edgeDockRunningIndicatorEnabled: true,
    edgeDockMode: 'autoHide',
    edgeDockHaptic: true,
    edgeDockTriggerRange: 'rail',
    edgeDockWarnColors: false,
    edgeDockHistoryOpenMode: 'hover',
    edgeDockMacBackdrop: 'inherit',
    edgeDockWindowsBackdrop: 'inherit',
    edgeDockSize: 'medium',
    edgeDockBubbleSize: 'inherit',
    edgeDockBubbleCustomScale: 1,
    edgeDockCustomScale: 1,
    edgeDockSide: 'right',
    edgeDockAllDisplaysSide: null,
    edgeDockDisplayPlacements: {},
    edgeDockFloatingX: null,
    edgeDockOffset: null,
    edgeDockDisplayId: null,
    edgeDockItems: null,
    pluginsEnabled: true,
    pluginStates: {},
    pluginInitialSetup: {},
    pluginAuthorSkin: null,
    notchPluginPages: [],
    notchPageOrder: [],
    notchBuiltinPages: [...pluginPlacements.NOTCH_BUILTIN_PAGES],
    pluginMainPages: [],
    pluginDashboard: pluginPlacements.normalizeDashboard(null),
    pluginContentSelections: {},
    pluginContentOrder: {},
    lastViewState: { period: 'today', breakdown: 'home' },
    recapSeenYear: '',
    recapLaterYear: '',
    leaderboardInvite: '',
    discordRpcEnabled: false,
    deviceId: env.TOKEN_MONITOR_DEVICE_ID || getDefaultDeviceId(),
    deviceIconOverrides: {},
    icloudWriterId: '',
    lastPostedDeviceId: '',
    clients: clientTracking.clientsCsvForSetting(env.TOKEN_MONITOR_CLIENTS),
    codexDotsEnabled: env.TOKEN_MONITOR_CODEX_LOCAL_USAGE === '1',
    codexCloudEnabled: env.TOKEN_MONITOR_CODEX_CLOUD_USAGE === '1',
    codexDotsVisible: true,
    customScanPaths: {},
    clientDisplayOrder: '',
    separateQoderClients: false,
    hiddenClients: '',
    pinnedClients: '',
    viewDisplayOrder: '',
    hiddenViews: viewDisplay.defaultViewDisplayPreferences().hiddenViews,
    homeModuleOrder: home.homeModuleOrder,
    hiddenHomeModules: home.hiddenHomeModules,
    homeModuleCounts: homeModules.normalizeHomeModuleCounts(),
    showHomeLimitBars: false,
    homeVendorColors: false,
    homeLimitDisplayMode: 'default',
    homeLimitDisplayModeDefaulted: true,
    homeSessionDisplayMode: 'compact',
    showHomeLimitProviderNames: false,
    projectsEnabled: parseBoolean(env.TOKEN_MONITOR_PROJECTS_ENABLED, true),
    projectBreakdownMode: 'tool',
    pinnedProjects: [] as string[],
    pinnedSessions: [] as string[],
    historyEnabled: true,
    historyIntervalMs: collector.normalizeHistoryIntervalMs(env.TOKEN_MONITOR_HISTORY_INTERVAL_MS),
    sessionUsageArchiveEnabled: parseBoolean(env.TOKEN_MONITOR_SESSION_USAGE_ARCHIVE_ENABLED, true),
    wslScanEnabled: parseBoolean(env.TOKEN_MONITOR_WSL_SCAN, false),
    exportAutoEnabled: false,
    exportDir: '',
    exportIntervalMs: 60 * 1000,
    ...defaultCollectionPreferences,
    syncUploadIntervalMs: syncUpload.normalizeSyncUploadIntervalMs(env.TOKEN_MONITOR_SYNC_UPLOAD_INTERVAL_MS),
    serviceProviderDisplayOrder: '',
    hiddenServiceProviders: '',
    serviceStatusRefreshMs: 60000,
    archivedClientUsage: { version: 1, clients: {} },
    seededClientSplits: '',
    allTimeSince: env.TOKEN_MONITOR_ALL_TIME_SINCE || '2024-01-01',
    customModelPricing: [],
    modelAliases: {},
    modelAliasGrouping: 'off',
    limitsEnabled: parseBoolean(env.TOKEN_MONITOR_LIMITS_ENABLED, true),
    limitAccountPresentation: {},
    limitProviders: parseLimitProviders(env.TOKEN_MONITOR_LIMIT_PROVIDERS).join(','),
    limitProviderOrder: defaultLimitProviderOrder(),
    homeLimitProviderOrder: '',
    hiddenHomeLimitProviders: '',
    // Rows of a provider's limits card the user has hidden, as
    // `{ providerId: [itemId, ...] }` (see shared/limits/usageItems).
    limitProviderHiddenItems: {},
    homeLimitAccountCount: HOME_LIMIT_ACCOUNT_COUNT_DEFAULT,
    limitsRefreshMode: normalizeLimitsRefreshMode(env.TOKEN_MONITOR_LIMITS_REFRESH_MODE),
    limitsRefreshMs: normalizeLimitsRefreshMs(env.TOKEN_MONITOR_LIMITS_REFRESH_MS),
    cursorManualAccountIds: [],
    showLimitSource: parseBoolean(env.TOKEN_MONITOR_SHOW_LIMIT_SOURCE, false),
    maskLimitAccountEmails: false,
    limitsHistoryOpenMode: 'hover',
    // Per provider, the quota-history window the user last read. Empty means
    // the card keeps its own default order (Weekly, then the first window).
    limitsHistoryWindows: {},
    claudePrepaidBalanceEnabled: parseBoolean(env.TOKEN_MONITOR_CLAUDE_PREPAID_BALANCE, true),
    claudeCliFallbackEnabled: true,
    antigravityQuotaSource: 'cli',
    // The key OpenCode stores for itself needs no setup, so tracking it is the
    // default. This turns that off for a machine that is signed in to an account
    // the user does not want reported.
    opencodeAmbientEnabled: parseBoolean(env.TOKEN_MONITOR_OPENCODE_AMBIENT, true),
    opencodeLocalLimitsEnabled: false,
    // Third-party global reset predictions are opt-in and remain separate from
    // the account-specific limits wire shape.
    codexResetForecastEnabled: false,
    workbuddyQuotaTotalEnabled: false,
    showCodexAdditionalLimits: true,
    showLimitUsed: parseBoolean(env.TOKEN_MONITOR_SHOW_LIMIT_USED, false),
    // Manual subscription metadata. Plain preferences, not credentials, so they
    // live in settings.json and cross to the renderer unredacted.
    subscriptions: [],
    // Local records left behind when this device joined a hub that already had a
    // list, with the hub they were held back from. Kept until the user says
    // whether to add or drop them.
    subscriptionsOrphaned: { hubUrl: '', records: [] },
    // Which hub `subscriptions` is currently a cache of, or '' when this device
    // owns the list outright.
    subscriptionsCacheHub: '',
    windowBounds: null,
    windowMaximized: false,
    zoomFactor: 1,
    onboardingCompleted: false,
    onboardingVersion: 0,
    showTrayIcon: true,
    trayMode: false,
    hideAppIcon: false,
    // Only macOS draws text beside the tray icon. Elsewhere a usage preset would
    // just swap the app icon for the top tool's.
    trayContent: platform === 'darwin' ? 'tokens' : 'icon',
    trayCustomLayout: trayLayout.createDefaultTrayLayout(),
    showTrayProviderBadge: false,
    windowToggleShortcut: '',
    currency: currency.normalizeCurrency(env.TOKEN_MONITOR_CURRENCY || 'USD'),
    currencyRates: {},
    startAtLogin: false,
    automaticAppUpdates: false,
    proxyUrl: '',
    noProxy: '',
    language: 'auto',
    ...accountSettings.initialAccountSettings(env),
    appUpdate: {
      lastCheckedAt: null,
      lastKnownLatest: null,
      dismissedVersion: null
    }
  };
}

// Only expose defaults with a reset control. Reset is for tuning how something
// looks or behaves. Choices about whether to use a feature, integration or data
// source have none, nor do personal choices like language. Resetting the mode
// leaves the saved fixed interval intact.
export function resettableSettingsDefaults(defaults: ReturnType<typeof createDefaultSettings>) {
  const keys = [
    'periodMonthMode', 'heatmapMetric', 'homeActiveDaysWindow', 'showExactHomeTrendTokens',
    'homeModuleCounts', 'homeLimitDisplayMode', 'showHomeLimitBars', 'showHomeLimitProviderNames', 'homeLimitAccountCount',
    'homeVendorColors', 'homeSessionDisplayMode',
    'historyIntervalMs', 'sessionContextMetric', 'limitsHistoryOpenMode', 'modelRankingMetric', 'serviceStatusRefreshMs',
    'windowBehavior', 'keepAboveTaskbar', 'floatingBubbleTrigger', 'floatingBubbleContent',
    'trayContent', 'showTrayProviderBadge',
    'edgeDockMode', 'edgeDockTriggerRange', 'edgeDockAllDisplays', 'edgeDockSide', 'edgeDockSize', 'edgeDockCustomScale',
    'edgeDockBubbleSize', 'edgeDockBubbleCustomScale', 'edgeDockMacBackdrop', 'edgeDockWindowsBackdrop',
    'edgeDockRunningIndicatorEnabled', 'edgeDockWarnColors', 'edgeDockHistoryOpenMode', 'edgeDockHaptic',
    'notchHoverAction', 'notchShape', 'notchSize', 'notchCustomScale',
    'notchStyle', 'notchProgressiveBlur', 'notchSummaryEnabled', 'notchSummaryMode',
    'notchHideSummaryInFullScreen', 'notchRunningIndicatorEnabled', 'notchWarnColors', 'notchHaptic', 'notchSwipeGestures',
    'systemGlass', 'windowsBackdrop', 'macBackdrop', 'textSize', 'reduceMotion', 'tokenNumberAnimation',
    'showCompactTotalTokens', 'detailTokensUseCompactUnits', 'compactTokenUnits', 'showLiveTokenRate', 'liveTokenRateScope',
    'settingsInTitlebar', 'showLiveDot', 'showToolIcons', 'titleIconOnly',
    'collectionMode', 'exportIntervalMs',
    'showLimitSource', 'showLimitUsed', 'syncUploadIntervalMs'
  ] as const;
  return {
    ...Object.fromEntries(keys.map(key => [key, defaults[key]])),
    limitsRefresh: defaults.limitsRefreshMode === 'adaptive' ? 'adaptive' : String(defaults.limitsRefreshMs)
  };
}
