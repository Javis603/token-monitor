'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { contentSecurityPolicyForRequest } = require('./contentSecurityPolicy');
const { initializeHubProfiles, prepareHubProfilePatch } = require('./hubProfiles');
const { app, BaseWindow, BrowserWindow, WebContentsView, clipboard, ClipboardItem, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, screen, session, shell, systemPreferences, webContents } = require('electron');
// The renderer's 8 MiB semi-space keeps the long-lived widget lean.
const RENDERER_JS_FLAGS = '--max-semi-space-size=8 --expose-gc';
const existingJsFlags = app.commandLine.getSwitchValue('js-flags').trim();
app.commandLine.appendSwitch('js-flags', existingJsFlags ? `${existingJsFlags} ${RENDERER_JS_FLAGS}` : RENDERER_JS_FLAGS);

// All of the app's pages are the same local bundle, and every window Chromium
// gives its own renderer costs a process baseline plus a compositor for what is
// often a small card. Process-per-site shares one renderer across them; heavy
// work already runs in the usage worker, so the shared main thread carries UI
// only. A renderer crash now takes every window down instead of one surface.
app.commandLine.appendSwitch('process-per-site');

const { createRetainedWindow, restoreRetainedWindowHost, captureRetainedWindowState, restoreRetainedWindowState } = require('./retainedWindow');
const { createIdleHeapCollector } = require('./idleHeap');
const { defaultDeviceId, generateHubSecret, lanIpv4Addresses, loadDotEnv, readJson, sharedDataDir } = require('../shared/config');
const { CredentialStore, hasCredentialSettings, persistSettingsAndCredentials, stripCredentialSettings, writeSettingsJsonAtomic } = require('../shared/credentialStore');
const { installSafeStdout } = require('../shared/safeStdio');
const { appVersion } = require('../shared/appVersion');
const { macWidgetRuntimeSupport } = require('../shared/macSystemRequirements');
const { exportFileSet, exportSignature, EXPORT_FILENAMES } = require('../shared/exporter');
const fontSettingsApi = require('../shared/fontSettings');
const motionPreferenceApi = require('./motionPreference');
const { createRepositoryStars } = require('./repositoryStars');
const { clearBackgroundImage, getBackgroundImage, importBackgroundImage } = require('./backgroundImage');
const { createClientSourceIpcHandlers } = require('./clientSourceIpc');
const { detectWslClientsAsync } = require('../shared/wslUsage');
const { createClaudeWebFetch } = require('./providers/claude/webFetch');
const { createMimoExchangeFetch } = require('./providers/mimo/exchangeFetch');


const workbuddyOAuth = require('../shared/providers/workbuddy/oauth');
const { createWorkbuddyManagedAccounts } = require('./providers/workbuddy/managedAccounts');
const {
  createWorkbuddyLocalAuth,
  isSupportedWorkbuddyLocalAppPlatform
} = require('./providers/workbuddy/localAuth');
const { createElectronLimitsFetch } = require('./limits/fetch');
const { createLimitsCliEnvironment } = require('./limits/cliEnvironment');
const { createLimitsHistoryStore } = require('./limits/historyStore');
const { historyRowKey } = require('./limits/historyIdentity');
const { createLimitsHistoryController } = require('./limits/historyController');
const { LIMIT_PROVIDER_CATALOG: historyProviderCatalog } = require('../shared/limits/providers');
const { isLimitWindowHidden: historyWindowHidden } = require('../shared/limits/usageItems');
const { maskEmailAddress: historyMaskEmail, withAccountDisplayNames } = require('./renderer/accountIdentity');
const { vendorColors: historyVendorColors } = require('../shared/vendorPresentation');
const {
  createDesktopHubFetch,
  createSessionProxyApplier,
  createProxyReadyFetch,
  networkProxySource,
  normalizeNoProxy,
  noProxyError,
  normalizeProxyUrl,
  outboundRouteForSettings,
  proxyUrlError,
  sessionProxyConfig
} = require('./networkProxy');
const {
  expandedBoundsForCollapse,
  keepIntendedSize,
  normalWindowBounds,
  persistWindowState,
  restoreWindowMaximized,
  restoreWindowMaximizedForReveal,
  setWindowMaximizable,
  shouldPersistWindowBounds,
  shouldTrackWindowMaximized,
  suspendWindowMaximized
} = require('./windowState');

// Install EPIPE suppression before anything that might log. Without this,
// a closed parent pipe turns the next log call into an unhandled 'error'
// event and Electron pops a "JavaScript error in the main process" dialog.
installSafeStdout();
const resolveLimitsCliEnv = createLimitsCliEnvironment({ getSettings: () => settings || {} });
const electronClaudeWebFetch = createClaudeWebFetch(net, claudeWebEnvironmentFetch, () => sessionProxy.ensureReady());
const electronWorkbuddyLocalAuth = createWorkbuddyLocalAuth({
  fetch: electronLimitsFetch()
});
// Provider HTTP requests, native transports and quota subprocesses resolve
// their routes from the desktop settings. Local Antigravity RPC is loopback.
function electronLimitsFetch() {
  return createElectronLimitsFetch({
    net: { fetch: createProxyReadyFetch(net.fetch.bind(net), () => sessionProxy.ensureReady()) },
    getRoute: networkProxyRoute
  });
}

// Read per request: the app proxy setting can change after a caller captured
// its fetch, and `settings` is still null while this module loads.
function networkProxyRoute() {
  return outboundRouteForSettings(settings || {}, process.env);
}

function claudeWebEnvironmentFetch() {
  return networkProxySource(settings || {}, process.env) === 'environment' ? electronLimitsFetch() : null;
}

// The Chromium half of the app proxy setting, so net.fetch/net.request callers
// and MiMo's resolveProxy route the same way as the Node-side transport.
// Untouched until a proxy is configured, so an install without one keeps
// Electron's own default; clearing it restores that default.
const sessionProxy = createSessionProxyApplier({
  getSession: () => session.defaultSession,
  getConfig: () => sessionProxyConfig(settings || {}),
  log: (message) => console.log(message)
});
const fetchFromHub = createDesktopHubFetch(electronLimitsFetch());

// Lazy because `session.defaultSession` only exists once the app is ready, and
// process-wide because the transport caches one proxy agent per proxy URL.
let mimoExchangeFetch = null;
function ensureMimoExchangeFetch() {
  if (!mimoExchangeFetch) mimoExchangeFetch = createMimoExchangeFetch({
    session: { resolveProxy: createProxyReadyFetch((url) => session.defaultSession.resolveProxy(url), () => sessionProxy.ensureReady()) },
    getRoute: networkProxyRoute
  });
  return mimoExchangeFetch;
}

// Muse's web action also needs Node headers and manual redirects. Reuse the
// exchange transport so its requests inherit the same app/env/system proxy route.
// Settings-side provider probes take the same transport as the collector's.
// Most of them are what an account save is gated on, so leaving one on the
// global fetch refuses to save an account on exactly the machines this
// transport exists for.
function electronProviderDeps(deps = {}) {
  return { ...deps, fetch: electronLimitsFetch(), mimoExchangeFetch: ensureMimoExchangeFetch(), museWebFetch: ensureMimoExchangeFetch() };
}
const {
  DEFAULT_CLIENTS,
  KNOWN_CLIENTS,
  clientsCsvForSetting
} = require('../shared/clientTracking');
const { seedSplitClients } = require('../shared/clientIdentitySplits');
const {
  clientDiagnosticRoots,
  getTokscaleStatus,
  lookupModelPricing,
  pricingFingerprint,
  normalizeHistoryIntervalMs,
  visibleDiagnosticRoots
} = require('../shared/collector');
const {
  antigravitySyncLockPath,
  repairAntigravitySyncLock
} = require('../shared/providers/antigravity/selfSync');
const { deviceRecordFromAnchor, seedWithColdPreview } = require('../shared/anchorSeed');
const { sendWhenRendererReady } = require('./deferredWindowSend');
const { actionWindowForEvent, activateWindowAction, handoffWindow, shouldQuitOnWindowClosed, showWindow } = require('./windowLifecycle');
const { applyInitialLimitProviderSeed } = require('./initialLimitProviderSeed');
const { applyCodexAdditionalLimitsMigration } = require('./codexAdditionalLimitsMigration');
const {
  ONBOARDING_VERSION,
  buildOnboardingCompletionPatch,
  detectExistingUserArtifacts,
  extractDiscoveredTools,
  shouldShowFirstLaunchOnboarding
} = require('./onboardingState.mts');
const { createOnboardingController } = require('./onboardingWindow.mts');
const { readMacNotchScreens } = require('./notch/screen');
const { notchGeometry } = require('./notch/geometry');
const { isWslInstalled } = require('../shared/wslUsage');
const { applyActivityPatch, materializeActivity } = require('../shared/sessionActivityProjection');
const { createDeviceRuntime } = require('../shared/usage/deviceRuntime');
const { claimCollector } = require('../shared/usage/collectorLock');
const { createLimitsUploadBatcher } = require('../shared/usage/limitsUploadBatcher');
const { createOrderedSink } = require('../shared/orderedSink');
const { createDiagnosticJournal } = require('../shared/diagnosticJournal');
const { createDiagnosticReportGenerator } = require('./diagnostics');
const { createDiagnosticSnapshotBuilder, diagnosticStreamDetailCode, selectLocalDeviceRecord } = require('./diagnosticSnapshot');
const { customPricingPath } = require('../shared/tokscaleConfig');
const { normalizeSharedSyncValue } = require('../shared/syncContent');
const { createSyncContentRuntime, normalizeSyncContentState, sameDestination } = require('./syncContentRuntime');
const { createSyncContentCredentialQueue } = require('./syncContentCredentials');
const { applyCustomPricing, normalizeCustomPricingSetting } = require('../shared/tokscaleCustomPricing');
const {
  normalizeModelAliases,
  normalizeModelAliasGrouping,
  projectModelAliasStats,
  projectModelAliasSessions,
  projectModelAliasHistory
} = require('./modelAliasPresentation');
const { createHub } = require('./embeddedHub');
const { createSourceLifecycle, observeHostStats } = require('./sourceLifecycle.mts');
const { fetchProjectPages } = require('../shared/projectPageClient');
const { fetchFixedRange } = require('../shared/fixedRangeClient');
const { SYNC_WEEK_STARTS_ON } = require('../shared/fixedRangeSync');
const { createFixedRangeReadCache, resolveSyncedFixedPeriod, resolveSyncedSessionPeriod, historyFallbackForDevices } = require('./syncedFixedPeriod');
const { probeHubBuild } = require('./hubBuildStatus');
const { normalizeLimitsRefreshMode, normalizeLimitsRefreshMs, parseBoolean, parseLimitProviders } = require('../shared/limits/collector');
const { createCursorUsageEventIndex } = require('../shared/providers/cursor/usageEvents');
const { limitAccountRefreshScope, limitProviderUrlAllowed } = require('../shared/limits/accounts');
const { normalizeHistoryWindowKey, normalizeLimitsHistoryWindows, limitsHistoryWindow, setLimitsHistoryWindow } = require('../shared/limits/usageItems');
const { currentAccountField, finalAccountSettings, normalizeAccountPatch } = require('./limits/accountSettings');
const { createOwnerSlotPersistence } = require('./limits/ownerSlotPersistence');
function ordinarySlotPersistence(provider) {
  return createOwnerSlotPersistence(provider, () => settings, () => accountSlotService, id => {
    const store = ensureCredentialStore();
    if (provider === 'claude') return store.readClaudeWebCredential(id);
    if (provider === 'antigravity') return store.readAntigravityCredential(id);
    if (provider === 'workbuddy') return store.readWorkbuddyCredential(id);
    return null;
  });
}
const { migrateAccountSlots } = require('./limits/accountSlotMigration');
const { createAccountSlotService, invalidateAccountSlotChange } = require('./limits/accountSlotService');
const { LIMIT_PROVIDER_REGISTRY } = require('../shared/limits/registry');
const { isProviderStale } = require('../shared/limits/core');
const ACCOUNT_SLOT_PROVIDER_IDS = new Set(LIMIT_PROVIDER_REGISTRY.filter(entry => entry.accountSlots).map(entry => entry.id));
const { normalizeAccountPresentation } = require('./limits/accountPresentation');
const { applyAccountOrder } = require('./renderer/limits/accountSlotsPanel');
const { supportsManualPlanLabel, isPluginLimitModuleId } = require('../shared/limits/providers');
let accountSlotService;
const { createCredentialCommands } = require('./limits/credentialCommands');
const { createCopilotAccounts } = require('./providers/copilot/accounts');
const { createMinimaxApiKeys } = require('./providers/minimax/apiKeys');
const { createClaudeManagedAccounts, claudeAccountChangeScope } = require('./providers/claude/managedAccounts');
const { copilotLoginErrorMessage, isAllowedVerificationUrl, runCopilotDeviceFlowLogin } = require('../shared/providers/copilot/deviceFlow');

const { isAllowedCodexLoginUrl } = require('../shared/providers/codex/login');

const { LANGUAGE_OPTIONS, resolveLocale, resolveRegionalLocale, translate } = require('./renderer/i18n');
const {
  APP_UPDATE_POLL_INTERVAL_MS,
  APP_UPDATE_STARTUP_DELAY_MS,
  appUpdateInstallSupport,
  classifyAppUpdateError,
  checkLatestRelease,
  deriveAppUpdateAvailability,
  downloadedAppUpdateMatchesLatest,
  installFailureErrorKind,
  latestForCurrentVersion,
  latestFromUpdaterInfo,
  mergeLatestReleaseMetadata,
  providerUpdateCheckAvailability,
  RELEASES_URL,
  resolveAppUpdateCheckError,
  shouldDownloadAutomaticAppUpdate,
  shouldSkipAppUpdateCheck,
  updateInstallQuitPolicy
} = require('../shared/appUpdater');


const { stepfunToken } = require('../shared/providers/stepfun/limits');

// The collector reaches the usage API behind a probe deadline; these settings
// paths call it directly, so they need their own bound or a hung request leaves
// the account panel spinning and "Save account" pending forever.

// The auto-detected key has an account of its own for exactly as long as no
// stored account claims it. Ownership is the shared predicate the collector
// uses, so the panel never offers a row the collector is not scanning.
// The auto-detected account is not addressable by name, because it has none.
// Every credential mutation queues an account-scoped refresh, and a scoped
// refresh rebuilds only the account it names, so nothing could ever create its
// row or retire it: removing the credential that claimed the key left the card
// without the account that took it over, and naming it left the old synthetic
// row behind. When ownership of the key changes, the whole provider is rebuilt.

const subscriptionDisplay = require('../shared/subscriptionDisplay');
const { connectDesktopSubscriptions } = require('./subscriptions/desktop.mts');
const { CURRENCY_CODES, normalizeCurrency, resolveEffectiveRates, configureRates } = require('../shared/currency');
const { fetchRates, isCacheStale } = require('../shared/exchangeRates');
const {
  captureArchivedClientUsage,
  normalizeArchivedClientUsage,
  pruneArchivedClientUsage
} = require('../shared/usage/clientUsageArchive');
const { sessionUsageArchiveDate } = require('../shared/usage/sessionUsageArchive');
const {
  createSessionUsageArchiveStore,
  sessionUsageArchiveDatabasePath
} = require('../shared/usage/sessionUsageArchiveStore');
const { createUsageTransform, usageTransformSettings } = require('../shared/usage/usageTransform');
const { createUsageHost, terminateUsageHostSubprocesses, whenUsageHostsIdle } = require('../shared/usage/usageHost');
const { clearDailyHistoryArchive } = require('../shared/dailyHistoryArchive');
const { aggregateDevices, aggregateHistory, isPeriodExpired, normalizePeriod } = require('../shared/usage');
const {
  HUB_RESPONSE_HEADER,
  HUB_RESPONSE_MINIMAL,
  HUB_STREAM_HEADER,
  HUB_STREAM_VERSION,
  createStatsStreamReceiver
} = require('../shared/hubProtocol');
const { createSyncPayloadUploader } = require('../shared/syncPayload');
const postSyncPayload = createSyncPayloadUploader();
const { mergedLocalAllTimeSessions } = require('../shared/localSessions');
const { createLocalArchivedSessionCounter } = require('./localArchivedSessionCount');
const { MIMO_PLATFORM_CONSOLE_URL } = require('../shared/providers/mimo/limits');

const { deviceHistoryRevision, historyPreview, historyRevision } = require('../shared/history');
const { completeHistorySource, resolveCompleteHistory, resolveCompleteHistoryWithDevices, resolveLeaderboardDevices, leaderboardHistoryState } = require('./historySource');
const { fixedPeriodHistoryMeta } = require('./fixedPeriodHistory');
const { readSessionDetailForPlatform, runSessionDetailWorker } = require('../shared/sessionDetailResolver');
const { startDiscordRpc, stopDiscordRpc, updateDiscordRpc } = require('./discordRpc');
const { connectLeaderboard, leaderboardSessionsEnabled, leaderboardUrl } = require('./leaderboard/index.mts');
const {
  commitMacWidgetSnapshot,
  discardMacWidgetSnapshot,
  prepareMacWidgetSnapshotUpdate,
  resolveMacWidgetSnapshotPath,
  syncMacWidgetSnapshotDirectory
} = require('./macWidget/bridge');
const { createMacWidgetSnapshotController } = require('./macWidget/snapshotController');
const { macWidgetHistorySourceKey, resolveMacWidgetHistory } = require('./macWidget/history');
const {
  macWidgetHistoryCachePath,
  readMacWidgetHistoryCache,
  writeMacWidgetHistoryCache
} = require('./macWidget/historyStore');
const { createMacWidgetLaunchServicesRecovery } = require('./macWidget/launchServicesRecovery');
const { projectLimitStatsForDisplay } = require('./limits/statsPresentation');
const { normalizeAntigravityQuotaSource } = require('../shared/providers/antigravity/quotaSource');
const { DEFAULT_WIDGET_KIND, requestMacWidgetReload, resetMacWidgetReloadThrottle } = require('./macWidget/reloader');
const { WIDGET_DEMAND_MARKER, WIDGET_DEMAND_PROVISIONAL_MARKER, createMacWidgetDemandState } = require('./macWidget/demand');
const linuxAutostart = require('./linuxAutostart');
const { canPositionWindow, suppressLinuxSystemContextMenu } = require('./linuxDisplayServer');
const { codexAccountIdForProvider, localLiveCodexProvider } = require('./renderer/accountIdentity');
const { createTrayTemplates } = require('./trayTemplates.mts');
const {
  DARWIN_TRAY_ICON_HEIGHT,
  buildTrayIcon,
  createTray,
  formatTrayText,
  isBarsTrayIconMode,
  pickUsageTrayIconId,
  parseWindowsSystemUsesLightTheme,
  popoverBounds,
  prepareTrayIconForPlatform,
  reconcileCodexAccountSelection,
  runTrayMenuAction,
  watchSystemDarkUi,
  sortCodexAccountsForDisplay,
  shouldUseTemplateTrayIcon,
  trayShowsTitle,
  trayUsagePeriod
} = require('./tray');
const {
  macActivationPolicyMode,
  mainWindowCloseAction,
  popoverBlurMatchesPress,
  popoverToggleAction,
  shouldCreateTray,
  skipTaskbarForSettings,
  trayToggleAction
} = require('./trayModeSettings.mts');
const { SERVICE_STATUS_PROVIDERS, createServiceStatusClient } = require('./serviceStatus');
const { createCodexResetForecastClient } = require('./providers/codex/resetForecast');
const { createUpdateInstallQuitGuard, observeUpdateInstallHandoff } = require('./updateInstallQuit');
const { classifyStreamFailure } = require('./syncConnection');
const {
  attachLocalNativeRanges,
  attachLocalNativeViews,
  attachLocalPresentationNativeViews,
  completeLocalSyncStats,
  composeLocalOnlySummary,
  composeLocalSyncSummary,
  projectLocalActivity,
  localActivityPatch,
  localSnapshotReplay,
  localDisplayRecord
} = require('./syncDisplayStats');
const {
  createRendererSnapshots,
  createStatsPresentationCache,
  createStatsPublicationBatcher,
  projectDesktopPlanLabels
} = require('./statsPublisher');
const { rendererNeedsStatsWhileHidden } = require('./statsPushPolicy');
const { fingerprintStats } = require('../shared/statsDelta');
const { prepareStatsPush, stampRendererStats } = require('./statsDelivery.mts');
const { withoutSessionTitleStats, withoutSessionTitles } = require('./sessionTitleDisplay');
const { createSseBlockReader, parseSseBlock } = require('./sseEventReader');
const { createSyncUploadScheduler, normalizeSyncUploadIntervalMs } = require('./syncUploadScheduler');
const { createLatestWinsReconciler } = require('./latestWinsReconciler');
const { createIcloudSyncStore } = require('./icloudSync');
const { createIcloudSyncRuntime, ICLOUD_DEVICE_PUBLISH_INTERVAL_MS } = require('./icloudSyncRuntime');

const {
  classifySettingsChange,
  diagnosticConfigurationFromSettings,
  envelopeFromSettings,
  limitsConfigFromSettings,
  normalizeCursorAccountIds,
  normalizeCursorDisabledAccountIds,
  usageConfigFingerprint,
  usageConfigFromSettings
} = require('./runtimeConfig');
const {
  CUSTOM_SCAN_CLIENT_IDS,
  customScanPathLimitError,
  normalizeCustomScanPaths
} = require('../shared/customScanPaths');
const {
  drainPendingUsageClientRefreshes: drainPendingUsageClientRefreshQueue,
  limitRefreshOutcome,
  runLimitInvalidation,
  runManualDeviceRefresh,
  settingsLimitInvalidationPlan
} = require('./deviceRuntimeCoordinator');
const { normalizeWindowBehaviorSettings } = require('./windowBehavior.mts');
const { applyBubbleProfile, applyDashboardProfile, applyWidgetProfile, planWindowTransition } = require('./windowPresentation.mts');
const { createTaskbarZOrderKeeper, taskbarZOrderEnabled } = require('./windowsTaskbarZOrder');
const { subscribeForegroundChange } = require('./windowsForegroundHook');
const { windowToggleShortcutAction } = require('./windowShortcut');
const { createWindowShortcutRegistration } = require('./windowShortcutRegistration.mts');
const {
  canUseFloatingBubble,
  collapsedFloatingBubbleBounds,
  dragFloatingBubbleBounds,
  expandedFloatingBubbleBounds,
  floatingBubbleCollapsedArea,
  floatingBubbleCollapsedMargin,
  floatingBubbleCollapsePlan,
  floatingBubbleInitialRendererQuery,
  floatingBubbleNativeGlassEnabled,
  floatingBubbleSide,
  floatingBubbleWindowChrome,
  normalizeInitialRendererViewState,
  moveFloatingBubbleBounds,
  applyWindowSizeLimits,
  applyFloatingBubbleBounds,
  floatingBubbleLayoutBounds,
  floatingBubbleContentSize,
  restoreFloatingBubbleWindow
} = require('./floatingBubble.mts');
const { applyWindowsChrome } = require('./windowsChrome');
const { applyLinuxSkipTaskbar, supportsLinuxSkipTaskbar } = require('./linuxTaskbar');
const { installWindowsNonActivatingInput } = require('./windowsNonActivatingInput');
const { canUseEdgeDock, createEdgeDockController, edgeDockSupported } = require('./edgeDock/controller');
const { createDockSessionExpiry } = require('./edgeDock/sessionExpiry.mts');
const { createWindowsDockBackdrop } = require('./edgeDock/windowsBackdrop');
const { createNotchController } = require('./notch/controller');
const { createMacNotchWave } = require('./notch/macNativeWave');
const { buildNotchData, notchSummaryMode, summaryLayout: notchSummaryLayout } = require('./notch/data');
const { NOTCH_PANEL_STAT_ITEMS, notchLimitItems, notchPanelItems, notchWeek } = require('./notch/panel');
const { createNotchHistory } = require('./notch/history');
const trayLayoutApi = require('../shared/trayLayout');
const { isGeneratedTrayIconMode } = require('../shared/trayText');
const { createFullScreenProbe } = require('./edgeDock/fullScreenProbe');
const {
  normalizeEdgeDockDisplayId,
  normalizeEdgeDockFloatingX,
  normalizeSavedEdgeDockOffset,
  normalizeEdgeDockSide,
  edgeDockSideForMode
} = require('./edgeDock/geometry');
const { createEdgeDockCellBuilder } = require('./renderer/edgeDock/presentation');
const edgeDockPresentationApi = require('./renderer/edgeDock/presentation');
const { createPluginRuntime, registerPluginScheme, normalizePluginAuthorSkin } = require('./plugins/runtime');
const { prepareSkinSettings } = require('./plugins/skinSettings');
const { normalizePluginStates } = require('./plugins/manager');
const pluginPlacements = require('../shared/plugins/placements');
// Created after 'ready' by startPluginRuntime(); null in safe paths and tests.
let pluginRuntime = null;
const { createWindowVisibilityActions } = require('./plugins/windowVisibility');
const pluginWindowActions = createWindowVisibilityActions(syncPluginWindowVisibility);
const { DERIVED_PERIODS: EDGE_DOCK_DERIVED_PERIODS } = require('./renderer/edgeDock/items');
const fixedPeriodRangesApi = require('./renderer/fixedPeriodRanges');
const tokenRateApi = require('./renderer/tokenRatePresentation');
const { createDesktopLiveRates } = require('./liveRate/desktopLiveRates.mts');
const { toPolygons } = require('./renderer/edgeDock/shapes');
const { rasterizeMask } = require('./edgeDock/mask');
const { NOTCH_BLUR_ALPHA, NOTCH_BLUR_RADIUS, NOTCH_BLUR_STRENGTH, notchBlurMask } = require('./notch/blur');
const { applyProgressiveBlur } = require('./notch/macProgressiveBlur');
const { monitorMacScrollGesture } = require('./notch/macScrollGesture');
const { applyVibrancyMask } = require('./edgeDock/macVibrancyMask');
const { maskCardMaterial } = require('./cardCanvas');
const { performMacHaptic } = require('./edgeDock/macHaptics');
const { primaryButtonDown } = require('./edgeDock/pointerButtons');
const { dragWindowsBubble } = require('./windowsBubbleDrag');
const { keepStationaryAcrossSpaces, preventAppActivation, releaseStationarySpace, setMoveToActiveSpace } = require('./macosSpaceBehavior');
const { refreshWindowsBackdrop, syncWindowsBackdrop, windowsAppliedBackdrop, windowsBackdropFallback } = require('./windowsBackdrop');
const {
  isLiquidGlassBackdrop,
  liquidGlassStyle,
  liquidGlassTint,
  edgeDockBackdropMode
} = require('./macBackdropMode');
const { isLightHex, DEFAULT_THEME, themePalette, themePaletteKey } = require('./renderer/themePresets');
const {
  attachNativeMaterialVisibility,
  syncNativeMaterialVisibility,
  getNativeMaterialState
} = require('./nativeMaterialVisibility');
const { createMacLiquidGlass } = require('./macLiquidGlass');
const {
  normalizeDashboardBackdrop,
  normalizeDashboardPatch,
  readDashboardPreferences
} = require('./settings/dashboard.mts');
const {
  edgeDockMenuPatch, normalizeEdgeDockPreferences, normalizeHistoryOpenMode, normalizeNotchPreferences, notchMenuPatch
} = require('./settings/desktopSurfaces.mts');
const { dockAppearancePreviewPatch, normalizeAppearancePatch, readAppearancePreferences } = require('./settings/appearance.mts');
const { clampZoom, ZOOM_LIMITS, normalizeTrayContent, readWindowPreferences, normalizeWindowPatch } = require('./settings/windowPreferences.mts');
const { projectRendererSettings } = require('./settings/renderer.mts');
const { planSettingsPublication } = require('./settings/publication.mts');
const { normalizeViewPatch, readViewPreferences } = require('./settings/viewPreferences.mts');
const { collectionSchedule, normalizeCollectionPreferences } = require('./settings/collection.mts');
const { createDefaultSettings, resettableSettingsDefaults, defaultLimitProviderOrder, HUB_DEFAULT_PORT } = require('./settings/defaults.mts');

if (!app.isPackaged) loadDotEnv();

const APP_NAME = 'Token Monitor';
const APP_ICON_PATH = path.join(__dirname, '..', '..', 'assets', 'icon.png');
const WINDOWS_APP_ICON_PATH = path.join(__dirname, '..', '..', 'assets', 'icon-win.png');

// Electron's own documentation says a window given no icon falls back to the
// executable's, and recommends ICO on Windows; electron-builder already
// converts `win.icon` into the ICO embedded in that executable, which is the
// icon built for this platform rather than one PNG scaled at runtime. So a
// packaged window deliberately sets
// nothing here: whatever it set could only override that, which is exactly what
// naming the macOS artwork was doing to the taskbar button and Alt-Tab entry
// (it carries the Dock's inset margin — see WINDOWS_ICON_PATH in tray.js). An
// unpackaged run has no icon of ours inside electron.exe to inherit, so it names
// the same full-bleed artwork the installer is built from.
function appWindowIcon() {
  if (process.platform !== 'win32') return { icon: APP_ICON_PATH };
  return app.isPackaged ? {} : { icon: WINDOWS_APP_ICON_PATH };
}

const DEFAULT_WINDOW = { width: 340, height: 650 };
const WINDOW_LIMITS = { minWidth: 240, minHeight: 140, maxWidth: 1200, maxHeight: 1400 };
const DEFAULT_DASHBOARD_WINDOW = { width: 1180, height: 760 };
const DASHBOARD_WINDOW_LIMITS = { minWidth: 720, minHeight: 520 };
const HUB_MODE_VALUES = new Set(['local', 'client', 'host', 'icloud']);
const LANGUAGE_VALUES = new Set(LANGUAGE_OPTIONS.map((option) => option.value));
const TRAY_OPEN_VIEW_IDS = new Set(['home', 'project', 'session', 'limits', 'trends', 'status']);

let mainWindow = null;
let dashboardWindow = null;
let dashboardWindowReady = false;
let pendingDashboardWindowBounds = null;
let previewZoomFactor = null;
let settingsPath = null;
let settings = null;
let initialLimitProvidersPending = false;
// Set by readSettings() when a client identity split was seeded into the tracked
// CSV. The addition has to reach disk (the seed is persisted, not recomputed), but
// settings are written through saveSettings() after the window exists, so the flag
// carries the decision from the read to that first save.
let seededClientSplitsPending = false;
// Set by readSettings() when the one-time reset of the Home limits layout to
// `default` changed a saved value; saved at the same point as a client split.
let homeLimitDisplayModePending = false;
let persistedSettingsSnapshot = null;
let credentialStore = null;
let openrouterSlotsMigrated = false;
let copilotSlotsMigrated = false;
let credentialStorageErrorShown = false;

const sessionUsageArchiveStore = createSessionUsageArchiveStore({ cursorUsageEvents: createCursorUsageEventIndex() });
let rendererViewState = normalizeInitialRendererViewState();
// Cursor's status page now redirects to status.x.ai, which is unreachable from
// mainland China without a proxy — on the global fetch that card would read
// "Unable to check status" on exactly the networks this transport exists for.
const serviceStatusClient = createServiceStatusClient({ fetchImpl: electronLimitsFetch() });
const codexResetForecastClient = createCodexResetForecastClient({
  fetchImpl: electronLimitsFetch()
});
const STATUS_PAGE_HOSTS = new Set(SERVICE_STATUS_PROVIDERS.map((provider) => new URL(provider.pageUrl).hostname));
const diagnosticJournal = createDiagnosticJournal();
const recoverMacWidgetLaunchServicesRegistration = createMacWidgetLaunchServicesRecovery();

app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId('com.javis.tokenmonitor');
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.exit(0);

function defaultSettings() {
  return createDefaultSettings({ env: process.env, platform: process.platform, getDefaultDeviceId: defaultDeviceId });
}

function syncUploadIntervalMs() {
  return normalizeSyncUploadIntervalMs(settings?.syncUploadIntervalMs);
}

// The collector composes the native Week range for this calendar week. The
// renderer resolves the same locale and checks the range it receives.
function collectorCalendarLocale() {
  const preferred = typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages() : [app.getLocale()];
  return resolveRegionalLocale([...preferred, settings?.locale]);
}

function collectorWeekStartsOn() {
  return fixedPeriodRangesApi.weekStartsOn(collectorCalendarLocale());
}

function electronUsageConfig(errorPrefix, { synced = false } = {}) {
  return usageConfigFromSettings(settings, {
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: synced && settings?.hubMode !== 'icloud',
    agentVersion: appVersion(),
    agentRuntime: 'electron-widget',
    deferAntigravityStartupSync: true,
    commandTimeoutMs: 120 * 1000,
    defaultDeviceId: defaultDeviceId(),
    ...collectionSchedule(settings),
    historyIntervalMs: normalizeHistoryIntervalMs(settings.historyIntervalMs),
    // No watchUsePolling on purpose. The widget states no preference so the
    // shared default in resolveWatchUsePolling() governs and the widget cannot
    // drift from the headless agent, which has never passed one. That default
    // is native events on every platform. Where the kernel cannot supply watch
    // descriptors the collector degrades to polling by itself;
    // TOKEN_MONITOR_WATCH_POLLING overrides in both directions.
    watchDebounceMs: 1500,
    weekStartsOn: synced ? SYNC_WEEK_STARTS_ON : collectorWeekStartsOn(),
    onError: (error, reason) => console.log(`[${errorPrefix}] ${reason}: ${error.message}`),
    logger: (message) => console.log(`[${errorPrefix}] ${message}`)
  });
}

function electronLimitsConfig() {
  const workbuddyEnabled = settings?.limitsEnabled !== false
    && parseLimitProviders(settings?.limitProviders).includes('workbuddy');
  const workbuddyDesktopSessionSupported = isSupportedWorkbuddyLocalAppPlatform();
  const workbuddyDesktopSessionEnabled = workbuddyEnabled && workbuddyDesktopSessionSupported;
  return limitsConfigFromSettings(settings, {
    env: process.env,
    openrouterSlotsMigrated,
    copilotSlotsMigrated,
    workbuddyDesktopSessionOnly: true,
    workbuddyDesktopSessionSupported,
    workbuddyDesktopSessionEnabled,
    workbuddyLocalSession: workbuddyDesktopSessionEnabled ? electronWorkbuddyLocalAuth.getSessionInfo() : {},
    workbuddyLocalSessions: workbuddyDesktopSessionEnabled ? electronWorkbuddyLocalAuth.getSessionInfos() : [],
    workbuddyManagedAccounts: workbuddyAccountsForRenderer(),
    defaultLimitProviders: defaultLimitProviders(),
    codexManagedAccounts: codexManagedAccountsForCollector(),
    antigravityManagedAccounts: antigravityManagedAccountsForCollector(),
    mimoManagedAccounts: mimoManagedAccountsForCollector()
  });
}

function electronDeviceEnvelope() {
  return envelopeFromSettings(settings, {
    agentVersion: appVersion(),
    agentRuntime: 'electron-widget',
    defaultDeviceId: defaultDeviceId()
  });
}

function defaultLimitProviders() {
  return parseLimitProviders(process.env.TOKEN_MONITOR_LIMIT_PROVIDERS).join(',');
}

const { createAntigravityAccountService } = require('./providers/antigravity/accountService');
const { createAntigravityCliAccountService } = require('./providers/antigravity/cliAccountService');
const { createCliAccounts } = require('./providers/antigravity/cliAccounts');
const { createCliHomes } = require('./providers/antigravity/cliHomes');
const { isAllowedAntigravityLoginUrl, loginWithAgy } = require('./providers/antigravity/cliLogin');
const antigravityCliHomes = createCliHomes(path.join(app.getPath('userData'), 'managed-antigravity-homes'));
if (gotLock) antigravityCliHomes.removeAbandoned();
let antigravityAccountsOwner;
let antigravityCliAccountsOwner;
function antigravityCliAccountService() {
  return antigravityCliAccountsOwner ||= createAntigravityCliAccountService({
    homes: antigravityCliHomes,
    login: async (signal, onUrl) => loginWithAgy(signal, {
      homes: antigravityCliHomes, onUrl,
      env: await resolveLimitsCliEnv(process.env, signal)
    }),
    readEmail: signal => require('../shared/providers/antigravity/cliQuota').readAntigravityCliEmail({ resolveLimitsCliEnv, signal })
  });
}
let antigravityCliAccountsLane;
function antigravityCliAccounts() {
  return antigravityCliAccountsLane ||= createCliAccounts({
    getService: antigravityCliAccountService,
    getQuotaSource: () => settings?.antigravityQuotaSource,
    getLinkedAccounts: antigravityAccountsForRenderer,
    queueLimitInvalidation,
    onChange: (state) => {
      sendMainWindowEvent('antigravity:cliAccountsChanged', state, () => antigravityCliAccounts().current() === state);
      refreshTrayContextMenu();
      repaintDockSurfaces();
    }
  });
}
function antigravityAccountService() {
  return antigravityAccountsOwner ||= createAntigravityAccountService({
    slotPersistence: ordinarySlotPersistence('antigravity'),
    getAntigravityManagedAccounts: () => settings?.antigravityManagedAccounts,
    getCredentialStore: ensureCredentialStore,
    electronLimitsFetch,
    openExternal: url => shell.openExternal(url),
    setAntigravityManagedAccounts: value => { settings.antigravityManagedAccounts = value; },
    saveSettings,
    pushSettingsToRenderer,
    sendAntigravityAccountsPush,
    queueLimitInvalidation,
  });
}
function normalizeAntigravityManagedAccounts(...args) { return antigravityAccountService().normalizeAntigravityManagedAccounts(...args); }
function antigravityAccountsForRenderer(...args) { return antigravityAccountService().antigravityAccountsForRenderer(...args); }

function antigravityManagedAccountsForCollector(...args) { return antigravityAccountService().antigravityManagedAccountsForCollector(...args); }
function persistAntigravityCredentialsRenewal(...args) { return antigravityAccountService().persistAntigravityCredentialsRenewal(...args); }
function addAntigravityManagedAccount(...args) { return antigravityAccountService().addAntigravityManagedAccount(...args); }
function cancelAntigravityManagedAccountLogin(...args) { return antigravityAccountService().cancelAntigravityManagedAccountLogin(...args); }
function removeAntigravityManagedAccount(...args) { return antigravityAccountService().removeAntigravityManagedAccount(...args); }
function setAntigravityManagedAccountEnabled(...args) { return antigravityAccountService().setAntigravityManagedAccountEnabled(...args); }

// Keep the last accepted local sign-in available to subscription editors.
function persistAntigravityLocalAccount(accountEmail) {
  if (!accountEmail.includes('@') || settings.antigravityLocalAccount?.accountEmail === accountEmail) return;
  settings.antigravityLocalAccount = { accountEmail };
  if (saveSettings()) queueMicrotask(pushSettingsToRenderer);
}

const { createMimoAccountService } = require('./providers/mimo/accountService');
let mimoAccountsOwner;
function mimoAccountService() {
  return mimoAccountsOwner ||= createMimoAccountService({
    getMimoManagedAccounts: () => settings?.mimoManagedAccounts,
    getUserDataPath: () => app.getPath('userData'),
    getCredentialStore: ensureCredentialStore,
    credentialProbeDeps,
    setMimoManagedAccounts: value => { settings.mimoManagedAccounts = value; },
    saveSettings,
    pushSettingsToRenderer,
    sendMimoAccountsPush,
    queueLimitInvalidation,
  });
}
function normalizeMimoManagedAccounts(...args) { return mimoAccountService().normalizeMimoManagedAccounts(...args); }

function mimoAccountsForRenderer(...args) { return mimoAccountService().mimoAccountsForRenderer(...args); }
function mimoManagedAccountsForCollector(...args) { return mimoAccountService().mimoManagedAccountsForCollector(...args); }

function addMimoManagedAccount(...args) { return mimoAccountService().addMimoManagedAccount(...args); }
function removeMimoManagedAccount(...args) { return mimoAccountService().removeMimoManagedAccount(...args); }
function setMimoManagedAccountEnabled(...args) { return mimoAccountService().setMimoManagedAccountEnabled(...args); }
function migrateLegacyMimoCredentialFiles(...args) { return mimoAccountService().migrateLegacyMimoCredentialFiles(...args); }

const { createCodexAccountService } = require('./providers/codex/accountService');
let codexAccountsOwner;
function codexAccountService() {
  return codexAccountsOwner ||= createCodexAccountService({
    getLimitsRuntime: () => deviceRuntimeHandle,
    isEnabled: () => settings?.limitsEnabled !== false && parseLimitProviders(settings?.limitProviders).includes('codex'),
    getCodexManagedAccounts: () => settings?.codexManagedAccounts,
    electronProviderDeps,
    setCodexManagedAccounts: value => { settings.codexManagedAccounts = value; },
    saveSettings,
    pushSettingsToRenderer,
    queueLimitInvalidation,
    getUserDataPath: () => app.getPath('userData'),
  });
}
function normalizeCodexManagedAccounts(...args) { return codexAccountService().normalizeCodexManagedAccounts(...args); }
function hydrateCodexManagedAccounts(...args) { return codexAccountService().hydrateCodexManagedAccounts(...args); }
function hydrateCodexManagedWorkspaceLabels(...args) { return codexAccountService().hydrateCodexManagedWorkspaceLabels(...args); }

function codexAccountsForRenderer(...args) { return codexAccountService().codexAccountsForRenderer(...args); }
function codexManagedAccountsForCollector(...args) { return codexAccountService().codexManagedAccountsForCollector(...args); }




function removeCodexManagedAccount(...args) { return codexAccountService().removeCodexManagedAccount(...args); }
function setCodexManagedAccountEnabled(...args) { return codexAccountService().setCodexManagedAccountEnabled(...args); }


const { registerDashboardRecapIpc } = require('./dashboard/recapExportIpc.mts');
const { registerDashboardRecapVideoIpc } = require('./dashboard/recapVideoExport.mts');
let recapVideoExporter = null;
const { normalizeRecapYear, recapSeasonYear } = require('./dashboard/recapInvite.mts');
const { createWidgetInvites, registerWidgetInviteIpc } = require('./widgetInvites.mts');
const { registerProviderAccountIpc } = require('./limits/providerAccountIpc.mts');
const { createCursorAccountService } = require('./providers/cursor/accountService');
let cursorAccountsOwner;
function cursorAccountService() {
  return cursorAccountsOwner ||= createCursorAccountService({
    fetch: electronLimitsFetch(),
    openExternal: (url) => shell.openExternal(url),
    getCursorDisabledAccountIds: () => settings?.cursorDisabledAccountIds,
    getCursorManualAccountIds: () => settings?.cursorManualAccountIds,
    setCursorDisabledAccountIds: value => { settings.cursorDisabledAccountIds = value; },
    setCursorManualAccountIds: value => { settings.cursorManualAccountIds = value; },
    saveSettings,
    reconfigureLimits: () => deviceRuntimeHandle?.reconfigureLimits(electronLimitsConfig()),
    queueLimitInvalidation,
    refreshUsage: () => bestEffortTrackedUsageRefresh('cursor', { forceSync: true }),
  });
}


const { createOpencodeAccountService } = require('./providers/opencode/accountService');
let opencodeAccountsOwner;
function opencodeAccountService() {
  return opencodeAccountsOwner ||= createOpencodeAccountService({
    getOpencodeProfiles: () => settings?.opencodeProfiles,
    queueLimitInvalidation,
    electronLimitsFetch,
    setOpencodeProfiles: value => { settings.opencodeProfiles = value; },
    setOpencodeCookie: value => { settings.opencodeCookie = value; },
    saveSettings,
    electronProviderDeps,
    getOpencodeAmbientEnabled: () => settings?.opencodeAmbientEnabled,
    getOpencodeCookie: () => settings?.opencodeCookie,
    setOpencodeAmbientEnabled: value => { settings.opencodeAmbientEnabled = value; },
  });
}

const { createThirdpartyAccountService } = require('./providers/thirdparty/accountService');
let thirdpartyAccountsOwner;
function thirdpartyAccountService() {
  return thirdpartyAccountsOwner ||= createThirdpartyAccountService({
    getThirdPartyProfiles: () => settings?.thirdPartyProfiles,
    setThirdPartyProfiles: value => { settings.thirdPartyProfiles = value; },
    saveSettings,
    electronProviderDeps,
    queueLimitInvalidation,
  });
}
function persistThirdPartyCredentialsRenewal(...args) { return thirdpartyAccountService().persistThirdPartyCredentialsRenewal(...args); }
function persistThirdPartyAccountKey(...args) { return thirdpartyAccountService().persistThirdPartyAccountKey(...args); }

let claudeManagedAccountService = null;

function claudeAccountService() {
  if (!claudeManagedAccountService) {
    claudeManagedAccountService = createClaudeManagedAccounts({
      slotPersistence: ordinarySlotPersistence('claude'),
      getSettings: () => settings,
      setSettings: (next) => { settings = next; },
      saveSettings: () => saveSettings({ throwOnError: true }),
      credentialStore: ensureCredentialStore(),
      getLegacyCredential: () => currentAccountField('claudeWebCookie', settings, process.env),
      probeDeps: credentialProbeDeps,
      projectSettings: settingsForRenderer,
      onChanged: (account, reason, options) => {
        pushSettingsToRenderer();
        if (reason === 'login-status') return;
        deviceRuntimeHandle?.reconfigureLimits(electronLimitsConfig());
        const scope = claudeAccountChangeScope(account, options);
        return queueLimitInvalidation(scope, reason, options);
      }
    });
  }
  return claudeManagedAccountService;
}

function persistClaudeWebCookieRenewal(renewal = {}) {
  return claudeAccountService().renewCookie(renewal);
}

// The StepFun Oasis token's access half expires every 30 minutes; the limits
// fetcher rotates it through the platform's own RefreshToken endpoint. The
// rotated pair lands here and is stored only while the setting still holds the
// token that was refreshed, so a fresh paste landing mid-flight always wins.
// Values are compared in the fetcher's normalized form (a pasted raw cookie
// header and its bare token compare equal), and the stored value is normalized
// on the way in.
function persistStepfunTokenRenewal({ previousToken, token } = {}) {
  if (!settings?.stepfunToken) return false;
  const expected = stepfunToken({}, { stepfunToken: previousToken });
  const renewed = stepfunToken({}, { stepfunToken: token });
  if (!expected || !renewed) return false;
  if (stepfunToken({}, { stepfunToken: settings.stepfunToken }) !== expected) return false;
  if (settings.stepfunToken === renewed) return true;
  settings.stepfunToken = renewed;
  saveSettings({ throwOnError: true });
  return true;
}

// A save-time probe gets the collector's transports but none of its write-backs:
// a credential that has not been saved yet must not renew itself into
// settings, so a rotation is reported into `renewed` and stored with the rest
// of the draft. A fresh runtime state keeps the probe from reading or seeding
// the collector's caches; `probe` tells fetchers with persistent bookkeeping
// (the DeepSeek balance history) to skip it, and `bypassValidationCache` stops
// Ollama answering from a cached check of a different save.
function credentialProbeDeps(renewed = {}) {
  return electronProviderDeps({
    claudeWebFetch: electronClaudeWebFetch,
    onClaudeWebCookieRenewed: ({ cookie }) => {
      renewed.claudeWebCookie = cookie;
      return true;
    },
    onStepfunTokenRenewed: ({ token }) => {
      renewed.stepfunToken = token;
      return true;
    },
    providerRuntimeState: new Map(),
    bypassValidationCache: true,
    probe: true
  });
}

function electronLimitsDeps() {
  return {
    fetch: electronLimitsFetch(),
    resolveLimitsCliEnv,
    antigravityCliBatchCount: () => antigravityCliAccountService().quotaBatchCount(),
    // `agy login` in a terminal is noticed here, for the tray, Edge Dock and Notch.
    antigravityCliQuota: (deps, includeSaved) => antigravityCliAccountService().readQuota(deps, includeSaved)
      .finally(() => { void antigravityCliAccounts().state(true); }),
    mimoExchangeFetch: ensureMimoExchangeFetch(),
    museWebFetch: ensureMimoExchangeFetch(),
    claudeWebFetch: electronClaudeWebFetch,
    workbuddyFetch: async (url, init = {}, expectedSession = null) => {
      const result = await electronWorkbuddyLocalAuth.request(url, init, expectedSession);
      return {
        status: result.status,
        ok: result.ok,
        json: () => result.json()
      };
    },
    onAccountSlotResolved: (...args) => { void accountSlotService?.resolved(...args).catch(() => {}); },
    onAccountSlotCredentialRenewed: renewal => accountSlotService?.renew(renewal),
    resolveConfigSnapshot: () => electronLimitsConfig(),
    onClaudeWebCookieRenewed: persistClaudeWebCookieRenewal,
    onClaudeWebAccountResolved: (observation) => claudeAccountService().resolved(observation),
    resolveClaudeWebCredential: (account) => claudeAccountService().resolveCredential(account),
    onStepfunTokenRenewed: persistStepfunTokenRenewal,
    onAntigravityCredentialsRenewed: persistAntigravityCredentialsRenewal,
    onAntigravityLocalAccountObserved: persistAntigravityLocalAccount,
    resolveWorkbuddyManagedCredential: (account, options) => workbuddyAccountService().resolveCredential(account, options),
    onThirdPartyCredentialsRenewed: persistThirdPartyCredentialsRenewal,
    onThirdPartyAccountKeyResolved: persistThirdPartyAccountKey,
    onUpdate: updateSettingsLocalLimits,
    onEvent: (event) => {
      if (event?.type === 'probe-start' || event?.type === 'probe-finish') publishLimitProbes(event.probes);
    }
  };
}

// One provider's quota, or one account's where the provider can narrow to it:
// the settings panel's refresh and a quota row's own button, on any surface.
// The rows repaint from the limits update the probe publishes; the answer says
// whether one is coming (limitRefreshOutcome).
async function refreshLimitProvider(providerId, account) {
  const provider = String(providerId || '').trim();
  if (isPluginLimitModuleId(provider)) {
    if (!pluginRuntime) return { ok: false, reason: 'unavailable', error: 'plugin runtime is not ready' };
    // A visible Settings row can refresh without any quota-bearing Tray, Dock
    // or Notch owner holding demand. Each request borrows its own owner so
    // concurrent row refreshes cannot stop each other's sampler.
    const owner = `manual.row-refresh:${provider}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
    pluginRuntime.demandLimits(true, owner);
    try {
      const outcome = limitRefreshOutcome(await pluginRuntime.refreshLimits(provider));
      // A temporary demand that is released immediately destroys the sampler
      // and its retry cooldown. Keep this request's lease until the retry
      // attempt that the cooldown scheduled has finished, then release it.
      const inspect = () => {
        try {
          return pluginRuntime.limitDiagnostics?.()?.providers?.find(entry => entry.provider === provider) || null;
        } catch (_) { return null; }
      };
      const release = () => pluginRuntime.demandLimits(false, owner);
      const initial = inspect();
      const initialRetryAt = initial?.retryAt ? Date.parse(initial.retryAt) : 0;
      if (Number.isFinite(initialRetryAt) && initialRetryAt > Date.now()) {
        const baseline = initial?.lastAttemptAt || '';
        const wait = (delay, checking) => {
          const timer = setTimeout(() => check(checking), Math.min(Math.max(delay, 25), 2147483647));
          timer?.unref?.();
        };
        const check = checking => {
          const state = inspect();
          if (!state) return release();
          const active = state.active === true || (state.pending || 0) > 0;
          const now = Date.now();
          const retryAt = state.retryAt ? Date.parse(state.retryAt) : 0;
          if (active || (state.lastAttemptAt || '') !== baseline) checking = true;
          if (!checking) {
            if (retryAt > now) return wait(retryAt - now + 25, false);
            return wait(40, false);
          }
          if (active) return wait(200, true);
          return release();
        };
        wait(initialRetryAt - Date.now() + 25, false);
      } else {
        release();
      }
      return outcome;
    } catch (error) {
      pluginRuntime.demandLimits(false, owner);
      return { ok: false, reason: 'failed', error: error?.message || String(error) };
    }
  }
  const parsed = parseLimitProviders(provider);
  if (parsed.length !== 1 || parsed[0] !== provider) return { ok: false, reason: 'unavailable', error: 'unknown provider' };
  if (!deviceRuntimeHandle) return { ok: false, reason: 'unavailable', error: 'limits runtime is not ready' };
  const scope = account && typeof account === 'object'
    ? limitAccountRefreshScope(provider, account)
    : { provider };
  try {
    return limitRefreshOutcome(await runLimitInvalidation(deviceRuntimeHandle, scope, 'account-panel', { clear: false }));
  } catch (error) {
    return { ok: false, reason: 'failed', error: error?.message || String(error) };
  }
}

// The limits probes running right now, for the quota rows' refresh buttons to
// show a background refresh as well as one the user started.
let limitProbes = [];
let settingsLocalLimits = null;
let settingsLimitsRevision = 0;
let settingsLimitsPushQueued = false;
function updateSettingsLocalLimits(limits) {
  settingsLocalLimits = projectDesktopPlanLabels({ deviceId: settings.deviceId, limits, revision: ++settingsLimitsRevision }, settings.limitAccountPresentation);
  if (settingsLimitsPushQueued) return;
  settingsLimitsPushQueued = true;
  // Limit rows commit before probe-finish. Send the result and the final probe
  // list together. Changes without a lifecycle event still reach Settings.
  queueMicrotask(() => {
    if (settingsLimitsPushQueued) pushSettingsLimitState();
  });
}
function settingsLimitState() {
  return { probes: limitProbes, local: settingsLocalLimits };
}
function pushSettingsLimitState() {
  settingsLimitsPushQueued = false;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('limits:probes', settingsLimitState());
  } catch (_) {}
}
function publishLimitProbes(probes) {
  limitProbes = Array.isArray(probes) ? probes : [];
  edgeDockController?.setLimitProbes(limitProbes);
  pushSettingsLimitState();
}
function clearSettingsLimitState() {
  if (!settingsLocalLimits && !limitProbes.length) return;
  settingsLocalLimits = null;
  publishLimitProbes([]);
}







let copilotLoginController = null;
let copilotLoginFlowId = '';


// Startup label hydration is a small one-shot map. LimitsRuntime's bounded
// executor owns lane-aware provider refresh state, so it is not reusable here.

let workbuddyManagedAccountService = null;

function workbuddyAccountsForRenderer() {
  return workbuddyOAuth.normalizeManagedAccounts(ordinarySlotPersistence('workbuddy').accounts());
}

function workbuddyAccountService() {
  if (!workbuddyManagedAccountService) {
    workbuddyManagedAccountService = createWorkbuddyManagedAccounts({
      slotPersistence: ordinarySlotPersistence('workbuddy'),
      getAccounts: () => settings?.workbuddyManagedAccounts,
      setAccounts: (accounts) => { settings.workbuddyManagedAccounts = accounts; },
      saveSettings: () => saveSettings({ throwOnError: true }),
      credentialStore: ensureCredentialStore(),
      fetch: electronLimitsFetch(),
      // WorkBuddy China rejects Chromium requests to its authentication endpoints.
      // The Node transport still follows the app, environment and system proxy routes.
      chinaAuthFetch: (url, init) => ensureMimoExchangeFetch()(url, init),
      openExternal: (url) => shell.openExternal(url),
      onChanged: (account, reason, options = {}) => {
        pushSettingsToRenderer();
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('workbuddy:accounts', workbuddyAccountsForRenderer()); } catch (_) {}
        }
        const scope = { provider: 'workbuddy', accountId: account.id, accountKey: account.accountKey };
        // Removal can uncover an independent app-owned session for this identity.
        // Clear only the removed row, then rebuild the complete discovery union.
        void queueLimitInvalidation(scope, reason === 'account-enabled' ? 'account-state' : reason, options)
          .then(() => reason === 'account-removed'
            ? queueLimitInvalidation({ provider: 'workbuddy' }, 'account-state', { refresh: true })
            : undefined)
          .catch(() => {});
      }
    });
  }
  return workbuddyManagedAccountService;
}

async function workbuddyAccountOperation(operation) {
  try {
    return await operation(workbuddyAccountService());
  } catch (_) {
    // Storage/transport errors may contain paths or credential material. IPC
    // returns the bounded setup error and never forwards their raw message.
    return { ok: false, errorCode: 'credentialStorageUnavailable' };
  }
}


function pushCodexActiveAccountToRenderer(account) {
  if (!account || !mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('codex:activeAccount', account); } catch (_) {}
}

// Every surface reaches the same credential-swap lane. The renderer-level
// locks keep each button tidy; this process-wide guard prevents two windows or
// the tray from writing the live auth file at the same time.
async function switchCodexSystemAccount(id) {
  return codexAccountService().switchSystemAccount(id, async result => {
    if (result?.ok) {
      // Publish the optimistic selection from the shared lane so the App,
      // Edge Dock and tray agree immediately regardless of which one initiated
      // the switch. Quota data catches up through one targeted refresh below.
      codexPresentationActiveAccountId = result.activeAccountId || id;
      codexPresentationPendingAccountId = codexPresentationActiveAccountId;
      codexPresentationPendingSince = Date.now();
      pushCodexActiveAccountToRenderer(result.activeAccount);
      pushSettingsToRenderer();
      if (latestStats) refreshLimitStatsPresentation();
      void refreshCodexManagedAccountLimits(id, 'system-account-switch')
        .then((refreshResult) => {
          if (!refreshResult?.ok) {
            console.log(`[codex] post-switch refresh failed: ${refreshResult?.error || 'unknown error'}`);
          }
          if (latestStats) refreshLimitStatsPresentation();
        })
        .catch((error) => {
          console.log(`[codex] post-switch refresh failed: ${error?.message || error}`);
        });
    }
  });
}

// Edge Dock and Notch use the same switch lanes as the App and tray. Those lanes
// publish the new account and refresh its quota in the background;
// this wrapper only picks the lane and keeps the dock-specific error log.
async function switchAccountFromEdgeDock(provider, accountId) {
  let result = { ok: false, error: 'Unknown provider' };
  if (provider === 'codex') result = await switchCodexSystemAccount(accountId);
  if (provider === 'antigravity') result = await antigravityCliAccounts().switchTo(accountId);
  if (!result?.ok) {
    console.log(`[edge-dock] ${provider} account switch failed: ${result?.error || result?.errorCode || 'unknown error'}`);
  }
  return result;
}

// What a dock or Notch card needs to mark the account in use and offer the others.
function accountSwitchCellOptions() {
  return {
    codexManagedAccounts: codexAccountsForRenderer(),
    activeCodexAccountId: codexPresentationPendingAccountId || codexPresentationActiveAccountId,
    antigravityCli: antigravityCliAccounts().current()
  };
}

function refreshCodexManagedAccountLimits(...args) { return codexAccountService().refreshCodexManagedAccountLimits(...args); }

function migrateLimitProviders(value) {
  // Saved provider selections are user intent. Normalize ids, but do not expand
  // older defaults into today's full provider list because the saved shape is
  // indistinguishable from a deliberate "only these providers" choice.
  return require('./plugins/limits').desktopProviderPreference(value, parseLimitProviders);
}

function migrateLimitProviderOrder(value) {
  return require('./plugins/limits').desktopProviderPreference(value, parseLimitProviders) || defaultLimitProviderOrder();
}

const SERVICE_STATUS_REFRESH_VALUES = new Set([0, 60000, 120000, 300000, 900000, 1800000]);
function normalizeServiceStatusRefreshMs(value) {
  const n = Number(value);
  return SERVICE_STATUS_REFRESH_VALUES.has(n) ? n : 60000;
}

function normalizeHubMode(value, fallback = 'local', platform = process.platform) {
  const v = String(value || '').trim();
  if (v === 'icloud' && platform !== 'darwin') {
    return fallback === 'icloud' ? 'local' : fallback;
  }
  return HUB_MODE_VALUES.has(v) ? v : fallback;
}

function normalizeLanguageSetting(value, fallback = 'auto') {
  const raw = String(value || '').replace(/_/g, '-').trim();
  const lower = raw.toLowerCase();
  if (lower === 'auto') return 'auto';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  if (lower === 'zh-tw' || lower.startsWith('zh-hant') || /-(tw|hk|mo)\b/i.test(raw)) return 'zh-TW';
  if (lower === 'zh-cn' || lower.startsWith('zh-hans') || /-(cn|sg|my)\b/i.test(raw)) return 'zh-CN';
  if (lower === 'pt' || lower.startsWith('pt-')) return 'pt-BR';
  if (lower === 'es' || lower.startsWith('es-')) return 'es';
  return LANGUAGE_VALUES.has(raw) ? raw : fallback;
}

function normalizeHubPort(value, fallback = HUB_DEFAULT_PORT) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > 65535) return fallback;
  return n;
}

function normalizeHubHostHttpsUrl(value = '') {
  if (typeof value !== 'string') throw new Error('Enter an HTTPS Hub address.');
  const address = value.trim();
  if (!address) return '';
  if (/^https:\/\/[^\s\\/?#@]+\/?$/i.test(address)) {
    try {
      const url = new URL(address);
      if (url.port !== '0') return `https://${url.hostname}:${url.port || '443'}`;
    } catch (_) {}
  }
  throw new Error('Enter an HTTPS Hub address with only a hostname and optional port.');
}

function isBoundsOnScreen(bounds) {
  if (!bounds || typeof bounds.x !== 'number' || typeof bounds.y !== 'number') return false;
  try {
    const display = screen.getDisplayMatching({
      x: bounds.x, y: bounds.y, width: bounds.width || 1, height: bounds.height || 1
    });
    const wa = display.workArea;
    return bounds.x + bounds.width > wa.x &&
      bounds.x < wa.x + wa.width &&
      bounds.y + bounds.height > wa.y &&
      bounds.y < wa.y + wa.height;
  } catch (_) { return false; }
}

function restoredBounds(saved, { minWidth, minHeight, maxWidth = Infinity, maxHeight = Infinity } = WINDOW_LIMITS) {
  if (!Number.isFinite(saved?.width) || !Number.isFinite(saved?.height)) return null;
  const width = Math.min(maxWidth, Math.max(minWidth, saved.width));
  const height = Math.min(maxHeight, Math.max(minHeight, saved.height));
  if (!isBoundsOnScreen({ ...saved, width, height })) return { width, height };
  return { x: saved.x, y: saved.y, width, height };
}

let persistBoundsTimer = null;
let floatingBubbleAutoCollapseTimer = null;
let draggingBubbleWindow = null;
const floatingBubbleState = { collapsed: false, side: null, collapsedBounds: null, expandedBounds: null, pendingExpansion: null, suppressNextCollapse: false, contentSize: null };
let mainWindowChrome = { collapsedFloatingBubble: false };
let mainWindowReplacementEpoch = 0;
let mainWindowReplacementTask = Promise.resolve();
const MAIN_WINDOW_HIBERNATE_MS = 10 * 60 * 1000;
const MAIN_WINDOW_HIBERNATE_RETRY_MS = 60 * 1000;
const MAIN_WINDOW_WAKE_FALLBACK_MS = 800;
let mainWindowHibernateTimer = null;
let mainWindowHibernated = false;
let mainWindowPopoverReveal = null;
let screenUiSuspended = false;
const pendingDockTrims = new Set();

function supportsMainWindowHibernate() {
  // Windows releases its retained WebContentsView only for a static tray icon.
  return process.platform === 'darwin' || process.platform === 'linux';
}

function windowsTrayHibernateEnabled() {
  return process.platform === 'win32' && settings?.trayMode && Boolean(tray) && settings.trayContent === 'icon'
    && !floatingBubbleState.collapsed && !rendererHiddenStatsNeeded();
}

function mainWindowHibernateBlocked(win) {
  const contents = win.webContents;
  if (mainWindowPopoverReveal?.requested || pluginRuntime?.hasPendingRendererLifecycle(contents)) return true;
  if (process.platform !== 'win32') {
    return hasDependentAppWindow() || (rendererHiddenStatsNeeded() && !cachedTrayLayoutIcon());
  }
  if (BaseWindow.getAllWindows().some(window => window !== win)) return true;
  const pid = contents.getOSProcessId();
  // Closing this owner should actually release the renderer.
  return pid <= 0 || webContents.getAllWebContents().some(other => other !== contents && other.getOSProcessId() === pid);
}

// Only the page knows about open editors and drafts. No answer keeps it alive.
async function widgetCanHibernate(contents) {
  let deadline;
  try {
    const timeout = new Promise(resolve => {
      deadline = setTimeout(() => resolve(false), 1000);
      deadline.unref();
    });
    const ready = contents.executeJavaScript('window.TokenMonitorCanHibernateWidget?.()');
    return await Promise.race([ready, timeout]) === true;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(deadline);
  }
}

function canOutliveMainWindow(win) {
  return edgeDockController?.owns(win) || notchController?.owns(win)
    || notchController?.isBlurWindow(win) || limitsHistoryController?.isIdleWindow(win);
}

function hasDependentAppWindow() {
  return BaseWindow.getAllWindows().some(win => win !== mainWindow && !canOutliveMainWindow(win));
}

let auxiliaryQuitCheckPending = false;

// Other 'closed' listeners on the same window, such as the quota-history card
// releasing its owner, run after the caller's. Judge the remaining windows
// once they have all run.
function quitIfOnlyAuxiliaryWindowsRemain() {
  if (auxiliaryQuitCheckPending) return;
  auxiliaryQuitCheckPending = true;
  setImmediate(() => {
    auxiliaryQuitCheckPending = false;
    if (shouldQuitOnWindowClosed({
      quitRequested,
      mainWindowHibernated,
      platform: process.platform,
      windows: BaseWindow.getAllWindows(),
      isAuxiliary: canOutliveMainWindow
    })) {
      app.quit();
    }
  });
}

// The widget is gone, but Chromium can retain its resources in the renderer
// shared with several small windows. One surviving preload trims that process.
function trimHibernatedRenderer(processId) {
  for (const win of BaseWindow.getAllWindows()) {
    if (!canOutliveMainWindow(win)) continue;
    const contents = win.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed() || contents.isLoadingMainFrame()) continue;
    if (!contents.getURL() || contents.getProcessId() !== processId) continue;
    contents.send('window:mainHibernated');
    break;
  }
}

// A deferred card can load after the widget's one-time trim. Keep the page
// ready for repeat visits and release unused resources on a quiet pass.
function dockCardPageLoaded(processId) {
  if (mainWindowHibernated && !screenUiSuspended && processId > 0) pendingDockTrims.add(processId);
}

function trimIdleDockRenderers() {
  if (!pendingDockTrims.size || !mainWindowHibernated || screenUiSuspended) return;
  if (edgeDockController?.isInteracting() || notchController?.isInteracting() || hasDependentAppWindow()) return;
  for (const processId of pendingDockTrims) trimHibernatedRenderer(processId);
  pendingDockTrims.clear();
}

function cancelMainWindowHibernate() {
  clearTimeout(mainWindowHibernateTimer);
  mainWindowHibernateTimer = null;
}

function releaseRendererSnapshots() {
  // The last idle collection counted these records as live. Without another
  // allocation burst the heap could stay below that threshold indefinitely.
  if (rendererSnapshots.clear(latestStats)) idleHeapCollector?.resetThreshold();
}

function hibernateMainWindow() {
  cancelMainWindowHibernate();
  pendingDockTrims.clear();
  const win = mainWindow;
  mainWindowHibernated = true;
  mainWindowPopoverReveal = null;
  mainWindow = null;
  lastRendererStatsFingerprint = null;
  // Hibernation waits for dependent windows, including Dashboard, to close.
  releaseRendererSnapshots();
  if (win && !win.isDestroyed()) win.destroy();
}

// On macOS an unbadged, single-icon layout draws the same 44px template
// as the standalone mark. Other platforms, badges and composites differ.
function trayTemplateProvider() {
  if (process.platform !== 'darwin' || settings?.trayContent !== 'custom'
    || settings.showTrayProviderBadge || floatingBubbleState.collapsed) return null;
  const layout = settings.trayCustomLayout;
  // Lowest-limit selection needs the renderer's active account and plugin data.
  if (layout?.items?.length !== 1 || layout.items[0].type !== 'icon' || trayLayoutApi.usesLimits(layout)) return null;
  // Resolve before testing availability. Filtering to cached providers here
  // would silently substitute the app icon for a newly active tool.
  const [resolved] = trayLayoutApi.resolveTrayLayout(layout, latestStats).items;
  // Generated frames share the same dictionary as standalone marks.
  if (resolved.omit || isGeneratedTrayIconMode(resolved.provider)) return null;
  return resolved.provider;
}

function cachedTrayLayoutIcon() {
  const provider = trayTemplateProvider();
  if (!provider) return null;
  const icon = providerTrayIcons[provider];
  return trayIconSources.get(icon)?.template ? icon : null;
}

let trayTemplates = null;

function loadTrayTemplates() {
  trayTemplates = createTrayTemplates(path.join(app.getPath('userData'), 'tray-templates.json'), appVersion(), DARWIN_TRAY_ICON_HEIGHT);
  return trayTemplates.read();
}

function canStartInTray() {
  if (process.platform !== 'darwin' || !settings.trayMode || !shouldCreateTray(settings)) return false;
  if (settings.trayContent === 'icon') return true;
  const provider = trayTemplateProvider();
  if (!provider) return false;
  const marks = loadTrayTemplates();
  if (!Object.hasOwn(marks, provider)) return false;
  const size = DARWIN_TRAY_ICON_HEIGHT;
  for (const [id, data] of Object.entries(marks)) {
    const icon = nativeImage.createFromBitmap(Buffer.from(data, 'base64'), { width: size, height: size });
    icon.setTemplateImage(true);
    trayIconSources.set(icon, { template: true });
    providerTrayIcons[id] = icon;
  }
  return true;
}

function startMainWindow() {
  if (canStartInTray()) mainWindowHibernated = true;
  else createWindow();
}

function scheduleHiddenWindowsTrayHibernate() {
  if (windowsTrayHibernateEnabled() && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
    scheduleMainWindowHibernate(mainWindow);
  }
}

function scheduleMainWindowHibernate(win) {
  const eligible = () => win === mainWindow && settings?.trayMode && !quitRequested
    && (supportsMainWindowHibernate() || windowsTrayHibernateEnabled());
  if (mainWindowHibernateTimer || screenUiSuspended || !eligible()) return;
  const canAttempt = () => eligible() && !win.isDestroyed() && !win.isVisible();
  const retry = () => {
    mainWindowHibernateTimer = setTimeout(attempt, MAIN_WINDOW_HIBERNATE_RETRY_MS);
    mainWindowHibernateTimer.unref();
  };
  const attempt = async () => {
    const timer = mainWindowHibernateTimer;
    mainWindowHibernateTimer = null;
    if (!canAttempt()) return;
    // Blockers such as a generated tray icon or dependent window can clear
    // later; keep retrying instead of dropping the only hibernation attempt.
    if (mainWindowHibernateBlocked(win)) return retry();
    // Keep the timer identity until the renderer replies. A reveal or host
    // replacement cancels this attempt even if the window hides again.
    mainWindowHibernateTimer = timer;
    const ready = await widgetCanHibernate(win.webContents);
    if (mainWindowHibernateTimer !== timer) return;
    mainWindowHibernateTimer = null;
    if (!canAttempt()) return;
    if (!ready || mainWindowHibernateBlocked(win)) return retry();
    // The renderer may still be composing the last stats update.
    const cached = rendererHiddenStatsNeeded() && cachedTrayLayoutIcon();
    if (cached) {
      providerTrayIcons.custom = cached;
      updateTrayDisplay();
    }
    const processId = win.webContents.getProcessId();
    hibernateMainWindow();
    if (processId > 0) trimHibernatedRenderer(processId);
  };
  mainWindowHibernateTimer = setTimeout(attempt, MAIN_WINDOW_HIBERNATE_MS);
  mainWindowHibernateTimer.unref();
}

function stopPersistBoundsTimer() {
  if (persistBoundsTimer) clearTimeout(persistBoundsTimer);
  persistBoundsTimer = null;
}

function floatingBubblePayload() {
  return {
    enabled: canUseFloatingBubble(settings),
    collapsed: floatingBubbleState.collapsed,
    side: floatingBubbleState.side
  };
}

// Load settings once and, on that first load, seed the in-memory view state
// from the persisted snapshot so a cold start reopens the last-used view.
function ensureSettingsLoaded() {
  if (settings) return settings;
  settings = readSettings();
  const persistedCodexAccounts = settings.codexManagedAccounts;
  const hydratedCodexAccounts = hydrateCodexManagedAccounts(persistedCodexAccounts);
  persistedSettingsSnapshot = cloneSettingsSnapshot(settings);
  if (JSON.stringify(hydratedCodexAccounts) !== JSON.stringify(persistedCodexAccounts)) {
    settings.codexManagedAccounts = hydratedCodexAccounts;
    if (!saveSettings()) {
      // Keep the runtime identity coherent even if the migration cannot be
      // persisted yet; the next ordinary settings save will retry it.
      settings.codexManagedAccounts = hydratedCodexAccounts;
    }
  }
  // A seeded client identity split and the one-time Home limits layout reset are
  // in-memory changes at this point. Persist them with the same
  // retry-on-next-save tolerance as the migration above, so a read-only or
  // failing settings file delays the write instead of losing the change.
  if (seededClientSplitsPending || homeLimitDisplayModePending) {
    seededClientSplitsPending = false;
    homeLimitDisplayModePending = false;
    saveSettings();
  }
  rendererViewState = normalizeInitialRendererViewState(settings.lastViewState, rendererViewState);
  return settings;
}

function updateRendererViewState(patch) {
  const previous = rendererViewState;
  rendererViewState = normalizeInitialRendererViewState({
    ...rendererViewState,
    ...(patch || {})
  }, rendererViewState);
  const changed = previous.period !== rendererViewState.period
    || previous.breakdown !== rendererViewState.breakdown;
  if (changed && settings) {
    settings.lastViewState = { ...rendererViewState };
    saveSettings();
  }
  return rendererViewState;
}

function sendFloatingBubbleState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('floatingBubble:state', floatingBubblePayload()); } catch (_) {}
}

function syncPluginWindowVisibility(win) {
  pluginRuntime?.refreshWindowVisibility(win);
  sendMainWindowVisibility(win);
}

let mainWindowVisibilitySyncedAt = 0;
let mainWindowShowSyncTimer = null;

function scheduleMainWindowShowSync(scheduledAt = Date.now()) {
  if (mainWindowShowSyncTimer) clearTimeout(mainWindowShowSyncTimer);
  mainWindowShowSyncTimer = setTimeout(() => {
    mainWindowShowSyncTimer = null;
    if (quitRequested || !mainWindow || mainWindow.isDestroyed()) return;
    // The native show event already delivered the current snapshot.
    if (mainWindowVisibilitySyncedAt >= scheduledAt) return;
    if (!mainWindow.isVisible() || mainWindow.isMinimized()) return;
    sendMainWindowVisibility(mainWindow);
  }, 100);
  mainWindowShowSyncTimer.unref?.();
}

function sendMainWindowVisibility(win = mainWindow) {
  if (!win || win !== mainWindow || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const visible = win.isVisible() && !win.isMinimized();
  if (visible) mainWindowVisibilitySyncedAt = Date.now();
  if (visible) {
    // A hidden window may have skipped full pushes; hand it the current
    // snapshot before the visibility event so its first visible frame is fresh.
    sendStatsPresentationToRenderer();
  } else {
    // macOS can emit 'show' before isVisible() flips, which would leave the
    // renderer believing it is still hidden. Recheck on the next turn: a window
    // that really revealed gets the current snapshot and a true visibility
    // event; one that is still hidden or was hidden again does nothing.
    const timer = setTimeout(() => {
      if (quitRequested || win.isDestroyed() || win.webContents.isDestroyed()) return;
      if (!win.isVisible() || win.isMinimized()) return;
      // Re-enter so the sync timestamp is recorded and the show-path helper
      // does not send the same snapshot again.
      sendMainWindowVisibility(win);
    }, 50);
    timer.unref?.();
  }
  win.webContents.send('window:visibility', visible);
}

// Every local page shares one renderer process, but a split process or a
// DevTools window must not be collected twice. `gc` comes from the js-flags
// switch; a page that did not load it simply reports false.
const IDLE_RENDERER_GC_TIMEOUT_MS = 5000;
function windowShowsRendererContent(win) {
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return false;
  try {
    // Edge-dock and history cards are shown once and then faded to opacity 0
    // instead of hidden, so isVisible() alone would keep the renderer pass off
    // forever after a card was opened. Only content the user can see blocks it.
    if (typeof win.getOpacity === 'function') return win.getOpacity() > 0;
  } catch (_) {
    // If opacity cannot be read, assume the window is showing content.
    return true;
  }
  return true;
}

function collectIdleRendererHeaps() {
  // The renderer pass is for hidden surfaces. A full collection can pause a
  // window showing content for tens of milliseconds, so leave those windows
  // (dashboard, dock, history cards at opacity > 0, retained BaseWindow hosts)
  // to Chromium.
  for (const win of BaseWindow.getAllWindows()) {
    if (windowShowsRendererContent(win)) return Promise.resolve();
  }
  const seen = new Set();
  const jobs = [];
  for (const contents of webContents.getAllWebContents()) {
    if (!contents || contents.isDestroyed()) continue;
    // executeJavaScript on a loading page is queued until did-stop-loading;
    // a window revealed in that gap would collect while visible. A later idle
    // pass picks the renderer up once it has finished loading.
    // A deferred Dock window reports isLoading() false before navigation.
    // Electron would queue executeJavaScript until the first hover.
    if (contents.isLoading() || !contents.getURL()) continue;
    let key = null;
    try { key = contents.getOSProcessId(); } catch (_) {}
    if (key === null) key = `contents:${contents.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    jobs.push(new Promise((resolve) => {
      const timer = setTimeout(resolve, IDLE_RENDERER_GC_TIMEOUT_MS);
      timer.unref?.();
      contents.executeJavaScript('typeof gc === "function" ? gc() : false', true).then(
        () => { clearTimeout(timer); resolve(); },
        () => { clearTimeout(timer); resolve(); }
      );
    }));
  }
  return Promise.all(jobs);
}

function stopFloatingBubbleAutoCollapseTimer() {
  if (floatingBubbleAutoCollapseTimer) clearTimeout(floatingBubbleAutoCollapseTimer);
  floatingBubbleAutoCollapseTimer = null;
}

function restoreWindowSizeLimits() {
  applyWindowSizeLimits(mainWindow, WINDOW_LIMITS);
}

function applyCollapsedFloatingBubbleLimits(bounds) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  applyBubbleProfile(mainWindow, bounds);
  syncTaskbarZOrder();
}

function displayForBounds(bounds) {
  if (!bounds || typeof bounds.x !== 'number' || typeof bounds.y !== 'number') return null;
  try {
    return screen.getDisplayMatching({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width || 1,
      height: bounds.height || 1
    });
  } catch (_) {
    return null;
  }
}

function displayForPoint(point) {
  if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) return null;
  try {
    return screen.getDisplayNearestPoint({ x: Number(point.x), y: Number(point.y) });
  } catch (_) {
    return null;
  }
}

function collapsedAreaForDisplay(display) {
  return floatingBubbleCollapsedArea(display, process.platform) || display?.workArea || display?.bounds || null;
}

function collapsedMargin() {
  return floatingBubbleCollapsedMargin(process.platform);
}

function persistWindowBounds(next, key = 'windowBounds') {
  const prev = settings[key] || {};
  if (prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height) return false;
  settings[key] = next;
  saveSettings();
  return true;
}

function collapseFloatingBubble(plan) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  stopFloatingBubbleAutoCollapseTimer();
  const { side, expandedBounds, collapsedBounds } = plan || {};
  if (!expandedBounds || !collapsedBounds) return false;
  floatingBubbleState.pendingExpansion = null;
  floatingBubbleState.collapsed = true;
  floatingBubbleState.side = side;
  floatingBubbleState.collapsedBounds = collapsedBounds;
  floatingBubbleState.expandedBounds = expandedBounds;
  settings.floatingBubbleBounds = collapsedBounds;
  if (applyNativeMaterial()) pushSettingsToRenderer();
  if (process.platform === 'win32') {
    persistWindowBounds(expandedBounds);
    replaceMainWindow(collapsedBounds, {
      collapsedFloatingBubble: true,
      focus: false,
      waitForContent: settings.floatingBubbleContent !== 'icon'
    });
    return true;
  }
  applyCollapsedFloatingBubbleLimits(collapsedBounds);
  mainWindow.setBounds(collapsedBounds);
  persistWindowBounds(expandedBounds);
  sendFloatingBubbleState();
  return true;
}

function bubbleSizeForDisplay(display, measured = floatingBubbleState.measuredSize) {
  if (!measured) return floatingBubbleState.contentSize;
  const area = display.workArea;
  const size = floatingBubbleContentSize(measured, mainWindow.webContents.getZoomFactor(), area);
  if (size) size.height = Math.min(size.height, area.height - collapsedMargin().y * 2);
  return size;
}

function maybeCollapseFloatingBubble(bounds) {
  // The display comes from where the window actually sits, but the bounds the
  // plan remembers as "expanded" must be the normal ones: collapsing a
  // maximized window would otherwise persist the whole screen as its size.
  const display = displayForBounds(bounds);
  if (!display) return false;
  const collapsedArea = collapsedAreaForDisplay(display);
  const size = bubbleSizeForDisplay(display);
  const plan = floatingBubbleCollapsePlan(intendedWindowBounds(expandedBoundsForCollapse(mainWindow, bounds)), display.workArea, settings, {
    collapsed: floatingBubbleState.collapsed,
    suppressNextCollapse: floatingBubbleState.suppressNextCollapse,
    collapsedArea,
    collapsedMargin: collapsedMargin(),
    collapsedBounds: settings?.floatingBubbleBounds || floatingBubbleState.collapsedBounds,
    handleWidth: size?.width,
    handleHeight: size?.height
  });
  floatingBubbleState.suppressNextCollapse = false;
  if (!plan) return false;
  floatingBubbleState.contentSize = size;
  return collapseFloatingBubble(plan);
}

function expandFloatingBubble(options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  // The native profile needs collapsed=false before it can run. Keep the
  // original target separately until the resize or host swap has succeeded.
  let expansion = floatingBubbleState.pendingExpansion;
  if (expansion?.replacing || (!expansion && !floatingBubbleState.collapsed)) return false;
  stopFloatingBubbleAutoCollapseTimer();
  if (!expansion) {
    const current = mainWindow.getBounds();
    const display = displayForBounds(floatingBubbleState.expandedBounds || current) || displayForBounds(current);
    const target = display
      ? expandedFloatingBubbleBounds(current, display.workArea, floatingBubbleState.expandedBounds)
      : floatingBubbleState.expandedBounds;
    expansion = { target, side: floatingBubbleState.side, replacing: false };
    floatingBubbleState.pendingExpansion = expansion;
    floatingBubbleState.collapsedBounds = current;
    floatingBubbleState.expandedBounds = target;
  }
  floatingBubbleState.collapsed = false;
  floatingBubbleState.side = null;
  const { target } = expansion;
  if (applyNativeMaterial()) pushSettingsToRenderer();
  if (target) {
    floatingBubbleState.suppressNextCollapse = true;
    if (process.platform === 'win32' && mainWindowChrome.collapsedFloatingBubble) {
      persistWindowBounds(target);
      expansion.replacing = true;
      replaceMainWindow(target, {
        collapsedFloatingBubble: false,
        focus: options.focus !== false,
        suppressInitialNumberAnimation: true,
        waitForContent: true,
        inactive: options.focus === false
      }).then(() => {
        if (floatingBubbleState.pendingExpansion !== expansion) return;
        expansion.replacing = false;
        if (mainWindowChrome.collapsedFloatingBubble) {
          floatingBubbleState.collapsed = true;
          floatingBubbleState.side = expansion.side;
          sendFloatingBubbleState();
        } else {
          floatingBubbleState.pendingExpansion = null;
        }
      });
      setTimeout(() => { floatingBubbleState.suppressNextCollapse = false; }, 300);
      return true;
    }
    // Unlock, re-limit and resize in one helper rather than inline: the order
    // is what fixes the collapsed window refusing to grow again on Linux, and
    // an inline `restoreWindowSizeLimits(); setBounds()` reads like it works.
    restoreFloatingBubbleWindow(mainWindow, target, WINDOW_LIMITS);
    persistWindowBounds(target);
    setTimeout(() => { floatingBubbleState.suppressNextCollapse = false; }, 300);
  }
  applyWindowSettings();
  floatingBubbleState.pendingExpansion = null;
  sendFloatingBubbleState();
  if (options.focus !== false) {
    mainWindow.show();
    restoreWindowMaximized(mainWindow, settings);
  }
  return true;
}

function scheduleFloatingBubbleAutoCollapse() {
  stopFloatingBubbleAutoCollapseTimer();
  if (!canUseFloatingBubble(settings) || floatingBubbleState.collapsed) return;
  floatingBubbleAutoCollapseTimer = setTimeout(() => {
    floatingBubbleAutoCollapseTimer = null;
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isFocused()) return;
    maybeCollapseFloatingBubble(mainWindow.getBounds());
  }, 180);
}

function syncFloatingBubbleAvailability() {
  if (floatingBubbleState.pendingExpansion) {
    expandFloatingBubble({ focus: false });
    return;
  }
  if (!canUseFloatingBubble(settings)) {
    if (floatingBubbleState.collapsed) expandFloatingBubble({ focus: false });
    else {
      floatingBubbleState.side = null;
      floatingBubbleState.collapsedBounds = null;
      floatingBubbleState.expandedBounds = null;
      floatingBubbleState.suppressNextCollapse = false;
      stopFloatingBubbleAutoCollapseTimer();
      restoreWindowSizeLimits();
    }
    sendFloatingBubbleState();
    return;
  }
  sendFloatingBubbleState();
}

function updateBubblePosition(bounds, area) {
  floatingBubbleState.collapsedBounds = bounds;
  const side = floatingBubbleSide(bounds, area);
  if (side !== floatingBubbleState.side) {
    floatingBubbleState.side = side;
    sendFloatingBubbleState();
  }
}

function finishWindowsBubbleDrag(win, initialSize) {
  const dropped = win.getBounds();
  const display = displayForBounds(dropped);
  if (!display) return;
  const area = collapsedAreaForDisplay(display);
  const size = bubbleSizeForDisplay(display);
  floatingBubbleState.contentSize = size;
  const resized = size && (size.width !== initialSize?.width || size.height !== initialSize?.height);
  const target = moveFloatingBubbleBounds({ ...dropped, ...size }, area, {}, collapsedMargin());
  if (resized) applyCollapsedFloatingBubbleLimits(target);
  if (resized || target.x !== dropped.x || target.y !== dropped.y) win.setBounds(target, false);
  const next = floatingBubbleLayoutBounds(win.getBounds(), size, floatingBubbleState.collapsedBounds);
  updateBubblePosition(next, area);
  persistWindowBounds(next, 'floatingBubbleBounds');
  syncTaskbarZOrder();
}

function persistBoundsSoon() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!shouldPersistWindowBounds(mainWindow)) {
    stopPersistBoundsTimer();
    return;
  }
  stopPersistBoundsTimer();
  persistBoundsTimer = setTimeout(() => {
    persistBoundsTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (floatingBubbleState.pendingExpansion || !shouldPersistWindowBounds(mainWindow)) return;
    const next = mainWindow.getBounds();
    const prev = settings.windowBounds || {};
    if (settings?.trayMode) {
      // Popover x/y is anchored to the tray icon each open; only the size carries over.
      const { width, height } = intendedWindowBounds(next);
      if (prev.width === width && prev.height === height) return;
      settings.windowBounds = { ...prev, width, height };
    } else if (floatingBubbleState.collapsed && floatingBubbleState.expandedBounds) {
      const bubbleBounds = floatingBubbleLayoutBounds(next, floatingBubbleState.contentSize, floatingBubbleState.collapsedBounds);
      const display = displayForBounds(bubbleBounds);
      if (display) updateBubblePosition(bubbleBounds, collapsedAreaForDisplay(display));
      return persistWindowBounds(bubbleBounds, 'floatingBubbleBounds');
    } else {
      if (!canPositionWindow()) {
        next.x = prev.x;
        next.y = prev.y;
      }
      persistWindowBounds(intendedWindowBounds(next));
      return;
    }
    saveSettings();
  }, 400);
}

// The live size decides only when the user changed it, which also keeps a resize
// whose debounced save is still pending.
function intendedWindowBounds(bounds) {
  return bounds && keepIntendedSize(bounds, restoredBounds(settings.windowBounds) || DEFAULT_WINDOW);
}

function applyZoomFactor(target = mainWindow, zoomFactor = settings.zoomFactor) {
  if (!target || target.isDestroyed()) return;
  target.webContents.setZoomFactor(clampZoom(zoomFactor));
}

function setZoomFactor(value) {
  const next = clampZoom(value);
  if (next === clampZoom(settings.zoomFactor)) {
    if (previewZoomFactor === null) return;
    previewZoomFactor = null;
    applyZoomFactor();
    applyZoomFactor(dashboardWindow);
    pushSettingsToRenderer();
    return;
  }
  settings.zoomFactor = next;
  previewZoomFactor = null;
  saveSettings();
  applyZoomFactor();
  applyZoomFactor(dashboardWindow);
  pushSettingsToRenderer();
  if (notchController?.isRunning()) {
    const stats = edgeDockStats();
    const projectedAt = Date.now();
    const notch = syncNotch(settingsForRenderer(), stats ? createDockProjection(electronPresentationStats(stats)) : null);
    dockSessionExpiry.schedule(projectedAt, { notch });
  }
}

function adjustZoom(delta) {
  setZoomFactor(clampZoom(settings.zoomFactor) + delta);
}

function normalizeCurrencyOverrides(value) {
  const out = {};
  if (value && typeof value === 'object') {
    for (const [code, raw] of Object.entries(value)) {
      const key = normalizeCurrency(code, '');
      const num = Number(raw);
      // normalizeCurrency falls back to 'USD' for unknown codes; excluding 'USD'
      // drops both unknown codes and any attempt to override the USD base (always 1).
      if (key !== 'USD' && Number.isFinite(num) && num > 0) out[key] = num;
    }
  }
  return out;
}

function ensureCredentialStore() {
  if (!credentialStore) credentialStore = new CredentialStore(app.getPath('userData'));
  return credentialStore;
}

function reportCredentialStorageError(context, error) {
  const detail = error?.message || String(error || 'Unknown error');
  console.error(`[credentials] ${context}: ${detail}`);
  if (credentialStorageErrorShown || !app.isReady()) return;
  credentialStorageErrorShown = true;
  try {
    dialog.showErrorBox(
      'Credential storage error',
      `Token Monitor could not safely access credentials.json (${context}). The save was stopped and previous data was restored where possible. Check the file's JSON and permissions, then restart the app.\n\n${detail}`
    );
  } catch (_) {}
}

function loadCredentialSettings(saved) {
  try {
    const store = ensureCredentialStore();
    store.migrateLegacySettings(saved);
    // A failed slot migration leaves its source untouched; it must not hide
    // every other provider's credentials for this session.
    let stored;
    try {
      stored = migrateAccountSlots(store, saved, Date.now, process.env);
    } catch (error) {
      reportCredentialStorageError('could not move saved accounts into the account list', error);
      stored = store.settingsCredentials();
    }
    // A destination with a matching ID can also be an import conflict.
    // A matching copy and no remaining source credential prove cleanup.
    const document = store.readDocument();
    for (const provider of ['claude', 'antigravity', 'workbuddy']) {
      const records = document.credentials.providers?.[provider]?.accounts || {};
      const moved = new Map((stored[`${provider}AccountSlots`] || []).map(slot => [slot.owner?.metadata?.id, slot.owner?.metadata]));
      saved[`${provider}ManagedAccounts`] = (saved[`${provider}ManagedAccounts`] || []).filter(account =>
        Object.hasOwn(records, account.id) || !require('node:util').isDeepStrictEqual(moved.get(account.id), account));
    }
    openrouterSlotsMigrated = Number(document.migrations.accountSlots?.openrouter || 0) >= 1;
    copilotSlotsMigrated = Number(document.migrations.accountSlots?.copilot || 0) >= 1;
    for (const entry of LIMIT_PROVIDER_REGISTRY.filter(entry => entry.accountSlots)) {
      for (const field of entry.fields.filter(field => field.kind === 'credential')) saved[field.key] = '';
      delete saved[`${entry.id}DefaultAccountIdentity`];
    }
    // Cleanup is intentionally independent from the migration marker. If the
    // first cleanup write fails after credentials.json was committed, retry on
    // every startup until no credential keys remain in settings.json.
    if (hasCredentialSettings(saved)) {
      try {
        writeSettingsJsonAtomic(settingsPath, stripCredentialSettings(saved));
      } catch (error) {
        reportCredentialStorageError('could not remove migrated credentials from settings.json', error);
      }
    }
    return stored;
  } catch (error) {
    reportCredentialStorageError('could not load credentials.json', error);
    return {};
  }
}

let onboardingReadContext = { settingsFileExisted: false, savedSettings: null, preExistingArtifacts: [] };

function readSettings() {
  settingsPath = path.join(app.getPath('userData'), 'settings.json');
  const settingsFileExisted = fs.existsSync(settingsPath);
  try {
    const defaults = defaultSettings();
    let saved = {};
    let parsedSaved = null;
    try {
      const rawSaved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (rawSaved && typeof rawSaved === 'object' && !Array.isArray(rawSaved)) {
        saved = rawSaved;
        parsedSaved = { ...rawSaved };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn(`[settings] Could not load settings.json: ${error.message}`);
    }
    if (typeof onboardingReadContext !== 'undefined') {
      const preExistingArtifacts = typeof detectExistingUserArtifacts === 'function'
        ? detectExistingUserArtifacts({
          userDataDir: app.getPath('userData'),
          sharedDataDir: typeof sharedDataDir === 'function' ? sharedDataDir() : undefined
        })
        : [];
      onboardingReadContext = { settingsFileExisted, savedSettings: parsedSaved, preExistingArtifacts };
    }
    if (process.platform !== 'win32') {
      try {
        const stat = fs.lstatSync(settingsPath);
        if (stat.isFile() && !stat.isSymbolicLink()) fs.chmodSync(settingsPath, 0o600);
      } catch (_) {}
    }
    const storedCredentials = loadCredentialSettings(saved);
    if (!saved.secret && defaults.secret) delete saved.secret;
    const merged = { ...defaults, ...saved, ...storedCredentials };
    Object.assign(merged, initializeHubProfiles(merged));
    merged.limitAccountPresentation = normalizeAccountPresentation(merged.limitAccountPresentation);
    merged.clients = clientsCsvForSetting(merged.clients);
    // A client identity split (see clientIdentitySplits.js) is not a new tool:
    // the user tracking its parent was already counting it, so the split has to
    // be seeded or their usage drops. `seededClientSplits` makes that a one-time
    // addition, so untracking the row afterwards is not undone on next launch.
    //
    // Every launch is evaluated, fresh installs included. Restricting this to an
    // existing settings file with an explicit `clients` field left two installs
    // un-marked: one whose file predates that field, and a fresh install, which
    // takes the split client from DEFAULT_CLIENTS without ever recording that it
    // did. Both would then be migrated on a later launch, and the seed would fire
    // on a deliberate untrack — the user drops Oh My Pi and it reappears next start.
    // Evaluating unconditionally is also cheap: with the split client already
    // present nothing is inserted, and the marker is what makes that a decision
    // rather than an absence.
    const seeded = seedSplitClients(merged.clients, { applied: merged.seededClientSplits });
    // The marker records that this install has been through the migration, not
    // that it gained a client. Recording it only on a successful insert would
    // leave an install that tracks the parent later still un-migrated, so the
    // seed would fire on a deliberate post-split choice instead of on the
    // upgrade. `evaluated` is what makes the decision belong to this launch.
    if (seeded.evaluated.length > 0) {
      merged.clients = seeded.clients;
      merged.seededClientSplits = [...new Set([
        ...String(merged.seededClientSplits || '').split(',').map((value) => value.trim()).filter(Boolean),
        ...seeded.evaluated
      ])].join(',');
      seededClientSplitsPending = true;
    }
    merged.customScanPaths = normalizeCustomScanPaths(merged.customScanPaths);
    // A missing settings file is the only reliable fresh-install signal: a
    // missing limitProviders field also occurs when an existing installation
    // upgrades, where changing the user's effective defaults would be wrong.
    initialLimitProvidersPending = !settingsFileExisted
      && process.env.TOKEN_MONITOR_LIMIT_PROVIDERS === undefined;
    // Migrate older configs that predate hubMode: infer from hubUrl.
    if (saved.hubMode === undefined) {
      merged.hubMode = (saved.hubUrl && String(saved.hubUrl).trim()) ? 'client' : 'local';
    }
    if (saved.limitProviders !== undefined) {
      merged.limitProviders = migrateLimitProviders(saved.limitProviders);
    }
    if (saved.limitProviderOrder !== undefined) {
      merged.limitProviderOrder = migrateLimitProviderOrder(saved.limitProviderOrder);
    }
    const view = readViewPreferences(saved, defaults);
    Object.assign(merged, view.preferences);
    homeLimitDisplayModePending = view.homeLimitDisplayModePending;
    merged.claudeCliFallbackEnabled = parseBoolean(merged.claudeCliFallbackEnabled, true);
    merged.antigravityQuotaSource = normalizeAntigravityQuotaSource(saved.antigravityQuotaSource);
    delete merged.antigravityLocalLimitsEnabled;
    merged.codexResetForecastEnabled = parseBoolean(merged.codexResetForecastEnabled, false);
    merged.workbuddyQuotaTotalEnabled = parseBoolean(merged.workbuddyQuotaTotalEnabled, false);
    merged.limitsHistoryOpenMode = normalizeHistoryOpenMode(merged.limitsHistoryOpenMode);
    merged.limitsHistoryWindows = normalizeLimitsHistoryWindows(merged.limitsHistoryWindows);
    merged.showCodexAdditionalLimits = parseBoolean(merged.showCodexAdditionalLimits, true);
    merged.opencodeLocalLimitsEnabled = parseBoolean(merged.opencodeLocalLimitsEnabled, false);
    delete merged.workbuddyLocalAppEnabled;
    merged.automaticAppUpdates = parseBoolean(merged.automaticAppUpdates, false);
    if (saved.historyEnabled !== undefined) {
      merged.historyEnabled = parseBoolean(saved.historyEnabled, false);
    }
    if (saved.projectsEnabled !== undefined) {
      merged.projectsEnabled = parseBoolean(saved.projectsEnabled, true);
    }
    if (saved.sessionUsageArchiveEnabled !== undefined) {
      merged.sessionUsageArchiveEnabled = parseBoolean(saved.sessionUsageArchiveEnabled, true);
    }
    if (saved.wslScanEnabled !== undefined) {
      merged.wslScanEnabled = parseBoolean(saved.wslScanEnabled, false);
    }
    merged.codexDotsEnabled = parseBoolean(merged.codexDotsEnabled, false);
    merged.codexCloudEnabled = parseBoolean(merged.codexCloudEnabled, false);
    merged.codexDotsVisible = parseBoolean(merged.codexDotsVisible, true);
    Object.assign(merged, normalizeCollectionPreferences(merged));
    merged.syncUploadIntervalMs = normalizeSyncUploadIntervalMs(merged.syncUploadIntervalMs);
    Object.assign(merged, readDashboardPreferences(saved, defaults, process.platform));
    merged.syncContentState = normalizeSyncContentState(merged.syncContentState);
    merged.hubSyncSessionTitles = parseBoolean(merged.hubSyncSessionTitles, false);
    if (saved.serviceProviderDisplayOrder !== undefined) {
      merged.serviceProviderDisplayOrder = String(saved.serviceProviderDisplayOrder || '');
    }
    if (saved.hiddenServiceProviders !== undefined) {
      merged.hiddenServiceProviders = String(saved.hiddenServiceProviders || '');
    }
    if (saved.serviceStatusRefreshMs !== undefined) {
      merged.serviceStatusRefreshMs = normalizeServiceStatusRefreshMs(saved.serviceStatusRefreshMs);
    }
    merged.codexManagedAccounts = normalizeCodexManagedAccounts(merged.codexManagedAccounts);
    merged.antigravityManagedAccounts = normalizeAntigravityManagedAccounts(merged.antigravityManagedAccounts);
    merged.workbuddyManagedAccounts = workbuddyOAuth.normalizeManagedAccounts(merged.workbuddyManagedAccounts);
    merged.mimoManagedAccounts = normalizeMimoManagedAccounts(merged.mimoManagedAccounts);
    if (saved.lastViewState !== undefined) {
      merged.lastViewState = normalizeInitialRendererViewState(saved.lastViewState);
    }
    merged.hubMode = normalizeHubMode(merged.hubMode, 'local', process.platform);
    merged.language = normalizeLanguageSetting(merged.language);
    merged.currency = normalizeCurrency(merged.currency);
    merged.currencyRates = normalizeCurrencyOverrides(merged.currencyRates);
    merged.cursorDisabledAccountIds = normalizeCursorDisabledAccountIds(merged.cursorDisabledAccountIds);
    merged.cursorManualAccountIds = normalizeCursorAccountIds(merged.cursorManualAccountIds);
    merged.hubHostPort = normalizeHubPort(merged.hubHostPort);
    try {
      merged.hubHostHttpsUrl = normalizeHubHostHttpsUrl(merged.hubHostHttpsUrl);
    } catch (_) {
      // Leave an invalid saved address present so Host startup fails closed.
    }
    merged.hubHostSecret = typeof merged.hubHostSecret === 'string' ? merged.hubHostSecret : '';
    delete merged.workbuddyEndpoint;
    merged.archivedClientUsage = normalizeArchivedClientUsage(merged.archivedClientUsage);
    Object.assign(merged, normalizeNotchPreferences(merged), normalizeEdgeDockPreferences(merged));
    merged.pluginsEnabled = parseBoolean(merged.pluginsEnabled, true);
    merged.deviceIconOverrides = require('./renderer/deviceIcons').normalizeDeviceIconOverrides(merged.deviceIconOverrides);
    merged.pluginStates = normalizePluginStates(merged.pluginStates);
    merged.pluginInitialSetup = require('./plugins/initialSetup').normalizeInitialSetup(merged.pluginInitialSetup);
    merged.pluginContentOrder = pluginPlacements.normalizeContentOrder(merged.pluginContentOrder);
    merged.pluginContentSelections = pluginPlacements.normalizeContentSelections(merged.pluginContentSelections);
    merged.pluginAuthorSkin = normalizePluginAuthorSkin(merged.pluginAuthorSkin);
    delete merged.pluginSkinRef;
    Object.assign(merged, readAppearancePreferences(merged, saved.macGlassFollowSystem));
    merged.pluginDashboard = pluginPlacements.normalizeDashboard(merged.pluginDashboard);
    merged.pluginMainPages = pluginPlacements.normalizeRefList(merged.pluginMainPages, 32);
    // 如果设置了 opencodeCookie 但没有 profiles，自动迁移
    if (merged.opencodeCookie && Object.keys(merged.opencodeProfiles || {}).length === 0) {
      merged.opencodeProfiles = { default: { cookie: merged.opencodeCookie, enabled: true } };
    }
    migrateLegacyMimoCredentialFiles(merged.mimoManagedAccounts);
    Object.assign(merged, readWindowPreferences(merged, saved));
    merged.onboardingCompleted = parseBoolean(merged.onboardingCompleted, false);
    merged.onboardingVersion = Math.max(0, Math.round(Number(merged.onboardingVersion) || 0));
    merged.recapSeenYear = normalizeRecapYear(merged.recapSeenYear);
    merged.recapLaterYear = normalizeRecapYear(merged.recapLaterYear);
    if (!['later', 'seen'].includes(merged.leaderboardInvite)) merged.leaderboardInvite = '';
    delete merged.edgeDrawerEnabled;
    return merged;
  }
  catch (_error) {
    const defaults = defaultSettings();
    return Object.assign(defaults, readWindowPreferences(defaults, {}));
  }
}

function cloneSettingsSnapshot(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

function saveSettings(options = {}) {
  const previousSettings = cloneSettingsSnapshot(persistedSettingsSnapshot || settings);
  try {
    persistSettingsAndCredentials({
      store: ensureCredentialStore(),
      settingsPath,
      settings,
      previousSettings
    });
    persistedSettingsSnapshot = cloneSettingsSnapshot(settings);
    refreshTrayContextMenu();
    return true;
  } catch (error) {
    settings = previousSettings;
    reportCredentialStorageError('could not persist settings', error);
    if (options.throwOnError) throw error;
    return false;
  }
}

function seedInitialLimitProviders(summary) {
  return applyInitialLimitProviderSeed(initialLimitProvidersPending, summary, {
    settings,
    saveSettings,
    onPersisted() {
      // Consume the one-shot seed before reconfiguration can publish again.
      initialLimitProvidersPending = false;
      deviceRuntimeHandle?.reconfigureLimits(electronLimitsConfig());
      pushSettingsToRenderer();
    }
  });
}

// Runs on the presented stats rather than this device's record, so a Codex
// account another device reports carries the switch over too.
function migrateCodexAdditionalLimits(visibleStats) {
  return applyCodexAdditionalLimitsMigration(visibleStats, {
    settings,
    saveSettings,
    onPersisted: pushSettingsToRenderer
  });
}

function loginItemEnabledHere() {
  if (!app.isPackaged) return false;
  // Electron login items only cover macOS/Windows; on Linux we manage an XDG
  // autostart entry ourselves, which needs the AppImage runtime ($APPIMAGE).
  if (process.platform === 'linux') return linuxAutostart.autostartSupported();
  return true;
}

function currentLoginItemState() {
  if (!loginItemEnabledHere()) return false;
  if (process.platform === 'linux') return linuxAutostart.isAutostartEnabled();
  try { return Boolean(app.getLoginItemSettings().openAtLogin); }
  catch (_) { return false; }
}

function applyLoginItem(startAtLogin) {
  if (!loginItemEnabledHere()) return false;
  if (process.platform === 'linux') return linuxAutostart.setAutostartEnabled(Boolean(startAtLogin));
  app.setLoginItemSettings({ openAtLogin: Boolean(startAtLogin) });
  return currentLoginItemState();
}

function syncLoginItemSettingFromOs() {
  if (!settings) return;
  const actual = currentLoginItemState();
  if (settings.startAtLogin === actual) return;
  settings.startAtLogin = actual;
  saveSettings();
}

function trackedClientSet(value) {
  return new Set(String(value || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean));
}

function removedTrackedClients(previousClients, nextClients) {
  const previous = trackedClientSet(previousClients);
  const next = trackedClientSet(nextClients);
  return Array.from(previous).filter((client) => !next.has(client));
}

function localDeviceRecord({ forClientArchive = false } = {}) {
  return selectLocalDeviceRecord({
    forClientArchive,
    deviceId: settings?.deviceId || defaultDeviceId(),
    lastCollectedDevice,
    localDevice,
    latestHubStats: currentHubStatsCache(),
    latestStats
  });
}

function assertClientArchiveCaptureReady(nextClients, sessionUsageArchiveEnabled) {
  const deviceId = settings?.deviceId || defaultDeviceId();
  if (mode !== 'sync' || lastCollectedDevice?.deviceId === deviceId
    || !sessionUsageArchiveEnabled
    || !removedTrackedClients(settings?.clients, nextClients).length) return;

  // A Hub snapshot can arrive before the first full collection. Its aggregate
  // has no lifetime session IDs to reconcile against the SQLite archive.
  if (localDeviceRecord()) throw new Error('tracking-scan-pending');
}

function updateArchivedClientUsage(previousClients, nextClients) {
  const removedClients = removedTrackedClients(previousClients, nextClients);
  let archive = pruneArchivedClientUsage(settings.archivedClientUsage, nextClients);
  if (removedClients.length > 0) {
    // Before this run's first complete record, localDevice may be a first-scan
    // preview whose unscanned windows would archive as zero. Only the seed, or
    // nothing, stands for the client then.
    const source = mode === 'local' && !lastCollectedDevice
      ? anchorSeedDevice
      : localDeviceRecord({ forClientArchive: settings.sessionUsageArchiveEnabled !== false });
    archive = captureArchivedClientUsage(archive, source, removedClients);
  }
  settings.archivedClientUsage = archive;
}

const usageTransform = createUsageTransform({
  store: sessionUsageArchiveStore,
  getSettings: () => settings,
  onCaptureFailure: () => diagnosticJournal.record({ subsystem: 'storage', code: 'storage-archive-update-failed' })
});

// The usage runtime every device runtime starts. Collection and the transform
// run on a worker thread (usageHost.js) and summaries arrive transformed. With
// TOKEN_MONITOR_USAGE_WORKER=0, or once the worker has failed, it is the
// in-process collector and `usageTransform` above runs on this thread.
let latestUsageHost = null;
function createElectronUsageRuntime(options) {
  // A whole-device runtime restart comes here after stopping the old host.
  // Drain its writes before the new collector reads the restart anchor.
  const startBarrier = options.startBarrier ?? latestUsageHost?.whenIdle().catch((error) => {
    console.log(`[usage] previous collector cleanup failed: ${error.message}`);
  });
  // A transformed delivery confirms the worker has taken over projection.
  // The cold anchor's main-thread archive is then redundant. In-process
  // deliveries have no such marker and keep/reload their own archive instead.
  const releaseOnWorkerDelivery = (callback) => (summary, reason, meta) => {
    if (meta?.transformed === true) {
      try { usageTransform.release(); } catch (error) {
        console.log(`[session-archive] release failed: ${error.message}`);
      }
    }
    return callback?.(summary, reason, meta);
  };
  latestUsageHost = createUsageHost({
    ...options,
    ...(startBarrier ? { startBarrier } : {}),
    onCursorLoginChanged: async () => {
      await cursorAccountService().refreshKeychain();
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('cursor:accounts'); } catch (_) {}
      }
    },
    onUpdate: releaseOnWorkerDelivery(options.onUpdate),
    ...(options.onPreview ? { onPreview: releaseOnWorkerDelivery(options.onPreview) } : {})
  }, {
    transformSettings: usageTransformSettings(settings),
    // A young generation includes three semi-spaces worth of capacity.
    workerResourceLimits: { maxYoungGenerationSizeMb: 24 }
  });
  return latestUsageHost;
}

let macDockIconApplied = false;

function applyMacActivationPolicy(state = {}) {
  if (process.platform !== 'darwin') return;
  const mainWindowVisible = state.mainWindowVisible !== undefined
    ? state.mainWindowVisible
    : mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.isVisible()
      : true;
  const mode = macActivationPolicyMode(settings, { mainWindowVisible });
  if (typeof app.setActivationPolicy === 'function') {
    try { app.setActivationPolicy(mode); } catch (_) {}
  }
  if (!app.dock) return;
  if (mode === 'accessory') {
    app.dock.hide();
    return;
  }
  app.dock.show();
  // A packaged build already has this artwork as its bundle icon. Setting it
  // again keeps a decoded 1024px copy (about 32 MB) for the life of the app, so
  // only the development Electron shell needs it.
  if (!app.isPackaged && !macDockIconApplied) {
    app.dock.setIcon(APP_ICON_PATH);
    macDockIconApplied = true;
  }
}

function applyMacSpaceBehavior(trayMode = Boolean(settings?.trayMode)) {
  if (process.platform !== 'darwin' || !mainWindow || mainWindow.isDestroyed()) return;
  if (trayMode) {
    setMoveToActiveSpace(mainWindow, false);
    if (typeof mainWindow.setVisibleOnAllWorkspaces === 'function') {
      mainWindow.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      });
    }
    if (typeof mainWindow.setHiddenInMissionControl === 'function') {
      mainWindow.setHiddenInMissionControl(true);
    }
  } else {
    if (typeof mainWindow.setVisibleOnAllWorkspaces === 'function') {
      // skipTransformProcessType is not just a flicker optimisation here. Left
      // at its default, Electron transforms the process back to a foreground
      // app on this call, which re-shows the Dock icon and silently undoes the
      // accessory policy hideAppIcon depends on. The invariant that makes
      // skipping safe is that applyMacActivationPolicy() is the only thing that
      // decides the process type and has already run on every path into here —
      // enumerating those paths is what rots, so anything new that reaches this
      // function has to apply the policy first rather than be added to a list.
      mainWindow.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true });
    }
    if (typeof mainWindow.setHiddenInMissionControl === 'function') {
      mainWindow.setHiddenInMissionControl(false);
    }
    // Apply this last because Electron's workspace/Mission Control setters also
    // update NSWindow.collectionBehavior.
    setMoveToActiveSpace(mainWindow, true);
  }
}

// Windows re-raises its taskbar over an always-on-top widget that overlaps it
// and gives us no event for the common case, so keeping the widget above it
// costs a timer and can briefly flicker during some app switches. That price
// only makes sense for someone who deliberately parked the widget on the
// taskbar, which is why it is opt-in. windowsTaskbarZOrder.js explains the
// mechanics. Everything that can change whether the widget still overlaps the
// taskbar — or is still on top, or still visible — calls this, and the keeper
// decides for itself.
let taskbarZOrderKeeper = null;

function stopTaskbarZOrderKeeper() {
  if (taskbarZOrderKeeper) taskbarZOrderKeeper.stop();
}

function syncTaskbarZOrder() {
  if (!taskbarZOrderEnabled(settings)) {
    stopTaskbarZOrderKeeper();
    return;
  }
  if (!taskbarZOrderKeeper) {
    taskbarZOrderKeeper = createTaskbarZOrderKeeper({
      screen,
      subscribeForeground: subscribeForegroundChange,
      log: process.env.TOKEN_MONITOR_TASKBAR_ZORDER_DEBUG === '1'
        ? (message) => console.log(`[taskbar-zorder ${Date.now() % 100000}] ${message}`)
        : null
    });
  }
  taskbarZOrderKeeper.sync(mainWindow);
}

// Losing activation to the taskbar is the one transition Windows raises it on
// that reaches us as an event, so it gets the fast path.
function nudgeTaskbarZOrder() {
  if (!taskbarZOrderEnabled(settings) || !taskbarZOrderKeeper) return;
  taskbarZOrderKeeper.nudge(mainWindow);
}

function applyWindowSettings() {
  if (!mainWindow) return;
  if (floatingBubbleState.collapsed) {
    applyCollapsedFloatingBubbleLimits(mainWindow.getBounds());
    return;
  }
  applyWidgetProfile(mainWindow, settings);
  syncTaskbarZOrder();
}

function nativeBlurEnabled(source = settings) {
  return floatingBubbleNativeGlassEnabled(source);
}

function dashboardMaterialSettings(source) {
  const mode = normalizeDashboardBackdrop(source.dashboardBackdrop, process.platform);
  if (mode === 'inherit') return source;
  if (mode === 'solid') return { ...source, systemGlass: false };
  return process.platform === 'darwin'
    ? { ...source, systemGlass: true, macBackdrop: mode }
    : { ...source, systemGlass: true, windowsBackdrop: mode };
}

function applyDashboardWindowBehavior(win, source = settings) {
  if (!win || win.isDestroyed()) return;
  applyDashboardProfile(win, source.dashboardWindowBehavior);
}

function syncDashboardWindowsBackdrop(win, source = settings) {
  const effective = dashboardMaterialSettings(source);
  syncWindowsBackdrop(win, { enabled: nativeBlurEnabled(effective), mode: effective.windowsBackdrop });
}

function nativeMaterialOptions(source = (typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings), dashboard = false) {
  if (dashboard) source = dashboardMaterialSettings(source);
  const colorScheme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  const palette = themePalette(source, themePaletteKey(source, colorScheme));
  return {
    colorScheme,
    enabled: nativeBlurEnabled(source),
    liquidGlass: isLiquidGlassBackdrop(source.macBackdrop),
    style: liquidGlassStyle(source.macBackdrop),
    tintOpacity: liquidGlassTint(source),
    tintBackground: palette?.bg || DEFAULT_THEME.bg,
    opaque: dashboard && source.dashboardBackdrop === 'solid',
    reducedTransparency: nativeTheme.prefersReducedTransparency === true,
    highContrast: nativeTheme.shouldUseHighContrastColors === true,
    dark: !isLightHex(palette?.bg),
    radius: !dashboard && floatingBubbleState.collapsed ? 17 : 14
  };
}

function applyNativeMaterial(source = (typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings)) {
  syncNativeMaterialVisibility(mainWindow, nativeMaterialOptions(source));
  syncNativeMaterialVisibility(dashboardWindow, nativeMaterialOptions(source, true));
  const windowsMaterial = { enabled: nativeBlurEnabled(source), mode: source.windowsBackdrop };
  const previousBackdrop = windowsAppliedBackdrop(mainWindow);
  const previousFallback = windowsBackdropFallback(mainWindow);
  syncWindowsBackdrop(mainWindow, windowsMaterial);
  syncDashboardWindowsBackdrop(dashboardWindow, source);
  limitsHistoryController?.syncMaterial();
  return previousBackdrop !== windowsAppliedBackdrop(mainWindow) || previousFallback !== windowsBackdropFallback(mainWindow);
}

function withHistoryPreview(stats, devices, enabled = settings?.historyEnabled !== false) {
  const historyDevices = enabled ? devices : [];
  const history = aggregateHistory(historyDevices);
  stats.historyPreview = historyPreview(history);
  stats.historyRevision = historyRevision(history);
  stats.deviceHistoryRevision = deviceHistoryRevision(historyDevices);
  return stats;
}

let mode = 'idle';
let deviceRuntimeHandle = null;
let icloudRuntimeHandle = null;
let icloudRuntimeEpoch = 0;
let icloudRuntimeStopPromise = Promise.resolve();
const USAGE_RECONFIGURE_SETTLE_MS = 750;
const USAGE_RECONFIGURE_RETRY_DELAYS_MS = Object.freeze([1000, 3000, 10_000]);
const usageRuntimeReconciler = createLatestWinsReconciler({
  delayMs: USAGE_RECONFIGURE_SETTLE_MS,
  retryDelaysMs: USAGE_RECONFIGURE_RETRY_DELAYS_MS,
  apply: () => applyUsageRuntimeForMode(),
  onError: (error) => console.log(`[usage-runtime] settings reconciliation failed: ${error.message}`),
  onExhausted: ({ attempts }) => recordDiagnosticEvent({
    subsystem: 'usage-runtime',
    code: 'usage-reconfigure-exhausted',
    attempts
  })
});
let localDevice = null;
let localStats = null;
// The cold-start seed as projected, kept until this run's first complete record
// so each preview of the first scan is laid over it rather than over the last.
let anchorSeedDevice = null;
let sseAbortController = null;
let sseRetryTimer = null;
let streamConnected = false;
let streamFailure = null;
let lastCollectedDevice = null;
/** @type {ReturnType<typeof connectLeaderboard> | null} */
let leaderboard = null;
// Before the first scan, the cold-start seed already carries the replayed archive.
const localArchivedSessionCount = createLocalArchivedSessionCounter(() => lastCollectedDevice || anchorSeedDevice);
let latestHubStats = null;
let latestHubStatsReceivedAt = null;
// Matches the renderer's connected-stream fallback interval.
const HUB_STREAM_CACHE_FRESH_MS = 5 * 60 * 1000;
let latestHubStatsSource = 'none';
let latestHubStatsGeneration = null;
let latestHubStatsIdentity = null;
let hubModeGeneration = 0;
let tray = null;
let latestStats = null;
let latestStatsSource = null;
let onboardingController = null;
let onboardingPreviewOverrides = null;
let onboardingLiveDiscovery = null;
let cachedOnboardingWslInstalled = null;
let suppressInitialMainWindowReveal = false;
let onboardingDeferredInitialReveal = false;
let limitsHistoryStore = null;

function settingsWithOnboardingPreview(base = settings) {
  return onboardingPreviewOverrides ? { ...base, ...onboardingPreviewOverrides } : base;
}

function getOnboardingWslInstalled() {
  if (process.platform !== 'win32') return false;
  if (cachedOnboardingWslInstalled === null) {
    cachedOnboardingWslInstalled = isWslInstalled();
  }
  return cachedOnboardingWslInstalled;
}

function normalizeOnboardingStatsRecord(record) {
  if (!record || typeof record !== 'object') return null;
  if (record.periods && typeof record.periods === 'object') return record;
  if (record.today || record.month || record.allTime || record.limits) {
    return {
      periods: {
        today: record.today,
        month: record.month,
        allTime: record.allTime
      },
      limits: record.limits,
      nativeRangesPending: record.nativeRangesPending
    };
  }
  return record;
}

function selectLocalOnboardingStats(stats) {
  if (lastCollectedDevice) return normalizeOnboardingStatsRecord(lastCollectedDevice);
  if (localStats) return normalizeOnboardingStatsRecord(localStats);
  if (!stats || typeof stats !== 'object') return null;
  if (Array.isArray(stats.devices) && stats.devices.length > 1) {
    const localId = settings?.deviceId;
    const matched = localId ? stats.devices.find((entry) => entry?.deviceId === localId) : null;
    return normalizeOnboardingStatsRecord(matched);
  }
  return normalizeOnboardingStatsRecord(stats);
}

function classifyOnboardingScanPhase(stats, reason) {
  const reasonText = String(reason || '');
  if (stats?.nativeRangesPending === true && !lastCollectedDevice) return 'scanning';
  if (reasonText === 'anchor' || reasonText.startsWith('cold')) return 'partial';
  if (reasonText === 'read' && !lastCollectedDevice) return 'scanning';
  return 'complete';
}

function pushOnboardingDiscovery(stats, reason) {
  if (!onboardingController?.isOpen()) return;
  const localInput = selectLocalOnboardingStats(stats);
  const scanPhase = classifyOnboardingScanPhase(localInput || stats, reason);
  onboardingLiveDiscovery = extractDiscoveredTools(localInput, {
    scanPhase,
    wslActive: process.platform === 'win32' && settings?.wslScanEnabled === true,
    wslInstalled: getOnboardingWslInstalled()
  });
  onboardingController.pushScanProgress(onboardingLiveDiscovery);
}
let limitsHistoryController = null;

function getLimitsHistoryStore() {
  if (!limitsHistoryStore) limitsHistoryStore = createLimitsHistoryStore(path.join(app.getPath('userData'), 'limits-history.sqlite'), {
    onError: error => console.log(`[limits-history] ${error.message}`),
    onChange: () => {
      limitsHistoryController?.refresh();
      edgeDockController?.notifyHistoryChanged();
    },
    legacyScopes: () => {
      const urls = [...new Set(['none',
        effectiveHubConfig({ ...settings, hubMode: 'client' }).url,
        effectiveHubConfig({ ...settings, hubMode: 'host' }).url
      ].filter(Boolean).map(url => String(url).replace(/\/$/, '')))];
      return ['local', 'client', 'host', 'icloud'].flatMap(mode => urls.map(url => `${mode}|${url}`));
    }
  });
  return limitsHistoryStore;
}

async function limitsHistoryPayload(key, { dock = false } = {}) {
  const scope = currentHubStatsIdentity();
  const generation = hubModeGeneration;
  const readPublication = () => {
    if (dock && edgeDockHasCurrentManualStats()) return edgeDockStats();
    if (statsPushSource && (statsPushSource.generation !== generation || statsPushSource.identity !== scope)) return null;
    return latestStats;
  };
  // Built-in rows and plugin modules share one history surface. Plugin records
  // stay desktop-local: only this lookup and the history store see the merged
  // list; device records, Hub wire data and iCloud sync stay unchanged.
  const projectRows = (value) => {
    const stats = electronPresentationStats(value);
    const snapshot = typeof pluginRuntime === 'undefined' ? null : pluginRuntime?.limitsSnapshot?.();
    const modules = snapshot?.modules || [];
    const ids = new Set(modules.map(entry => entry.id));
    const pluginRows = (snapshot?.providers || []).filter(row => ids.has(row.provider));
    return { modules, providers: [...(stats?.limits?.providers || []), ...pluginRows] };
  };
  const publication = readPublication();
  const projected = projectRows(publication);
  const provider = projected.providers.find(row => historyRowKey(row) === key);
  if (!provider) return null;
  const module = projected.modules.find(entry => entry.id === provider.provider) || null;
  // Plugin readings belong to this desktop regardless of the selected Hub
  // source, so their history stays under one stable local scope.
  const historyScope = module ? 'plugin|desktop' : scope;
  const history = await getLimitsHistoryStore().query(historyScope, provider);
  // Activity-only publications retain the quota snapshot and do not invalidate this read.
  if (generation !== hubModeGeneration || scope !== currentHubStatsIdentity()) return null;
  // A newer quota publication will trigger its own history refresh. Keep the
  // current card visible while discarding this superseded query.
  const current = readPublication();
  const currentProvider = projectRows(current).providers.find(row => historyRowKey(row) === key) || null;
  if (publication?.limits !== current?.limits || JSON.stringify(currentProvider) !== JSON.stringify(provider)) {
    return currentProvider ? undefined : null;
  }
  history.windows = history.windows.filter(entry => !historyWindowHidden(settings?.limitProviderHiddenItems, provider.provider, entry.window)
    && !(provider.provider === 'codex' && settings?.showCodexAdditionalLimits === false && entry.window.additional === true));
  if (!history.windows.length) return null;
  const slots = accountSlotService?.list(provider.provider).accounts || [];
  const [presented] = applyAccountOrder([provider], { [provider.provider]: slots }, settings?.deviceId, settings?.limitAccountPresentation, settings?.maskLimitAccountEmails === true);
  const email = provider.accountEmail || '';
  const account = settings?.maskLimitAccountEmails === true
    ? historyMaskEmail(email) : email;
  const colorId = provider.provider === 'factory' ? 'droid' : provider.provider;
  const palette = { ...historyVendorColors(), ...settings?.vendorColors };
  const locale = trayMenuLocale();
  return {
    ...history, key,
    source: crypto.createHash('sha256').update(historyScope).digest('hex'),
    provider: provider.provider,
    label: module?.label || historyProviderCatalog.find(entry => entry.id === provider.provider)?.label || provider.provider,
    account: presented.accountDisplayName || account || provider.accountName || provider.accountLabel || '',
    preferredWindow: limitsHistoryWindow(settings?.limitsHistoryWindows, provider.provider),
    updatedAt: provider.updatedAt,
    locale, textScale: fontSettingsApi.textScaleForSize(settings?.textSize),
    color: module ? module.presentation?.color?.hex || palette[module.presentation?.color?.palette] || palette.default : palette[colorId] || palette.default,
    interfaceFont: fontSettingsApi.resolveEffectiveFontSettings(settings, windowsFontContext(locale)).interfaceFont,
    appearance: {
      themeColors: settings.themeColors, macGlassFollowSystem: settings.macGlassFollowSystem,
      macGlassLightColors: settings.macGlassLightColors, macGlassDarkColors: settings.macGlassDarkColors,
      glassOpacity: settings.glassOpacity, glassBlur: settings.glassBlur, systemGlass: settings.systemGlass, reduceMotion: settings.reduceMotion,
      systemReducedMotion: systemPreferences.getAnimationSettings?.().prefersReducedMotion === true,
    }
  };
}

function getLimitsHistoryController() {
  if (!limitsHistoryController) limitsHistoryController = createLimitsHistoryController({
    BrowserWindow, screen, ipcMain,
    isOwner: win => win === mainWindow || win === dashboardWindow,
    read: limitsHistoryPayload,
    getOpenMode: () => settings.limitsHistoryOpenMode,
    rememberWindow: rememberLimitsHistoryWindow,
    getMaterialOptions: () => ({ ...nativeMaterialOptions(), windowsBackdrop: settings.windowsBackdrop, radius: 14 })
  });
  return limitsHistoryController;
}

// The quota-history card remembers the window the user last read for a
// provider. The key names a window of that provider, is normalized at this
// boundary, and is ignored by the card when it no longer matches a window.
// Presentation only: no limit is re-fetched and no history is rewritten.
function rememberLimitsHistoryWindow(provider, windowKey) {
  if (!normalizeHistoryWindowKey(windowKey)) return;
  const next = setLimitsHistoryWindow(settings?.limitsHistoryWindows, provider, windowKey);
  if (JSON.stringify(next) === JSON.stringify(normalizeLimitsHistoryWindows(settings?.limitsHistoryWindows))) return;
  const previous = settings.limitsHistoryWindows;
  settings.limitsHistoryWindows = next;
  if (!saveSettings()) settings.limitsHistoryWindows = previous;
}
let statsPushSource = null;
let statsPushRevision = 0;
// The renderer's current session rows, as hashes. A fingerprint keeps the base
// for a delta without retaining a second full stats tree in main.
let lastRendererStatsFingerprint = null;
let macWidgetSnapshotController = null;
let macWidgetDemand = null;
let macWidgetPublicationReady = false;
let cachedMacWidgetConfiguration;
let trayRefreshInFlight = false;
let codexPresentationActiveAccountId = '';
let codexPresentationPendingAccountId = '';

// One answer, because two of them is how a row ends up naming the device it
// came from on one surface and not on the other: the presentation projection
// and the edge dock's cells both need it.
function syncProvenanceActive() {
  return mode === 'sync' || Boolean(String(settings?.hubUrl || '').trim());
}

const presentationCache = createStatsPresentationCache();
const { projectSessionDeviceSessions, projectSessionDeviceStats } = require('./sessionDeviceSources');

// Every input besides `stats` belongs in the cache key, or a settings change
// would keep serving the projection it replaced.
function electronPresentationStats(stats) {
  const limitOptions = {
    localDeviceId: settings?.deviceId,
    syncActive: syncProvenanceActive(),
    opencodeLocalLimitsEnabled: settings?.opencodeLocalLimitsEnabled === true,
    antigravityQuotaSource: settings?.antigravityQuotaSource
  };
  const accountPresentation = settings?.limitAccountPresentation;
  const aliases = settings?.modelAliases;
  const grouping = settings?.modelAliasGrouping;
  const key = JSON.stringify([limitOptions, accountPresentation?.antigravity?.planLabels, aliases ?? null, grouping ?? null, settings?.sessionTitlesEnabled !== false]);
  return presentationCache.get(stats, key, () => {
    const sourced = projectSessionDeviceStats(stats, settings?.deviceId);
    return projectModelAliasStats(
      projectLimitStatsForDisplay(settings?.sessionTitlesEnabled === false ? withoutSessionTitleStats(sourced) : sourced, { ...limitOptions, accountPresentation }),
      aliases,
      { grouping }
    );
  });
}

const allTimeSessionsCache = createStatsPresentationCache();
const fixedRangeReads = createFixedRangeReadCache();
const rendererSnapshots = createRendererSnapshots({ source: () => hubModeGeneration, replayFor: localSnapshotReplay });
// The local record each Hub snapshot was shown with, captured where the
// snapshot was built. The collector replaces the live one between publishes.
const snapshotLocalDevices = new WeakMap();

// The renderer's all-time session list, which rendererStats() keeps out of every
// push, for the snapshot the renderer is showing. A Hub aggregate carries no
// all-time session detail (syncPayload drops it from uploads, #118), so a Hub
// snapshot rebuilds the list: the Hub's cross-device month sessions, then this
// machine's own full all-time list as it stood when the snapshot was built.
function rendererAllTimeSessions(stats) {
  if (!stats) return null;
  const aliases = settings?.modelAliases;
  const grouping = settings?.modelAliasGrouping;
  const key = JSON.stringify([aliases ?? null, grouping ?? null, settings?.sessionTitlesEnabled !== false]);
  return allTimeSessionsCache.get(stats, key, () => {
    const complete = completeLocalSyncStats(stats);
    const hubSnapshot = snapshotLocalDevices.get(stats);
    const sessions = hubSnapshot
      ? mergedLocalAllTimeSessions(complete.periods, materializeActivity(hubSnapshot.localDevice))
      : complete.periods?.allTime?.sessions || {};
    const devices = hubSnapshot?.localDevice
      ? [...(complete.devices || []).filter(device => device.deviceId !== hubSnapshot.localDevice.deviceId), hubSnapshot.localDevice]
      : complete.devices;
    const sourced = projectSessionDeviceSessions(sessions, devices, ['month', 'allTime'], { resetSource: true });
    const inline = projectModelAliasSessions(stats, settings?.sessionTitlesEnabled === false ? withoutSessionTitles(sourced) : sourced, aliases, { grouping });
    if (!stats.sessionDetailsOmitted?.month) return inline;

    const withoutConfirmedOwners = rows => Object.fromEntries(Object.entries(rows).map(([id, session]) => [
      id, { ...session, sourceDevice: { ambiguous: true } }
    ]));
    if (!Object.keys(stats.fixedRangeRevisions || {}).length) return withoutConfirmedOwners(inline);
    return resolveSyncedPeriodForStats(stats, hubModeGeneration, 'month').then(paged => {
      const pagedSessions = paged?.period?.sessions || {};
      const local = hubSnapshot?.localDevice?.allTime?.sessions || {};
      const merged = { ...inline };
      for (const [id, session] of Object.entries(pagedSessions)) {
        if (!Object.hasOwn(local, id)) {
          merged[id] = session;
        } else if (!merged[id]?.sourceDevice || session.sourceDevice?.ambiguous
          || session.sourceDevice?.deviceId !== hubSnapshot.localDevice.deviceId) {
          merged[id] = { ...merged[id], sourceDevice: { ambiguous: true } };
        }
      }
      return paged?.detailsAvailable === true ? merged : withoutConfirmedOwners(merged);
    });
  });
}

let codexPresentationPendingSince = 0;
let trayCodexSwitchInFlight = false;
let trayAntigravitySwitchInFlight = false;
const DEFAULT_EXPORT_INTERVAL_MS = 60 * 1000;
let lastExportAt = 0;
let lastAutoExport = { dir: null, signature: null };

// User-chosen auto-export throttle (Settings), clamped to a sane floor.
function exportIntervalMs() {
  const v = Number(settings.exportIntervalMs);
  return Number.isFinite(v) && v >= 1000 ? v : DEFAULT_EXPORT_INTERVAL_MS;
}
let suppressNextBlurHide = false;
let recentPopoverBlur = null;
const providerTrayIcons = {};
const trayIconSources = new WeakMap();
const windowShortcutRegistration = createWindowShortcutRegistration(globalShortcut, handleWindowToggleShortcut, console.log);
const { unregister: unregisterWindowToggleShortcut } = windowShortcutRegistration;
let defaultTrayIcon = null;
function getDefaultTrayIcon() {
  if (!defaultTrayIcon) defaultTrayIcon = buildTrayIcon();
  return defaultTrayIcon;
}
let embeddedHub = null;
let embeddedHubError = null;
let embeddedHubUnsub = null;
const pendingLimitInvalidations = new Map();
const pendingUsageClientRefreshes = new Map();

function hubModeRequestIsCurrent(generation, expectedMode, expectedIdentity = null) {
  return generation === hubModeGeneration
    && settings?.hubMode === expectedMode
    && (expectedIdentity === null || currentHubStatsIdentity(expectedMode) === expectedIdentity);
}

function currentHubStatsIdentity(expectedMode = settings?.hubMode) {
  const { url } = effectiveHubConfig();
  return `${String(expectedMode || 'none')}|${String(url || 'none').replace(/\/$/, '')}`;
}

function currentHubStatsCache() {
  const hubMode = settings?.hubMode || 'local';
  const expectedSource = hubMode === 'host'
    ? 'host'
    : hubMode === 'client'
      ? 'client'
      : hubMode === 'icloud'
        ? 'icloud'
        : 'none';
  if (!latestHubStats
    || latestHubStatsSource !== expectedSource
    || latestHubStatsGeneration !== hubModeGeneration
    || latestHubStatsIdentity !== currentHubStatsIdentity(hubMode)) {
    return null;
  }
  return latestHubStats;
}

function clearLatestHubStatsCache() {
  latestHubStats = null;
  latestHubStatsReceivedAt = null;
  latestHubStatsSource = 'none';
  latestHubStatsGeneration = null;
  latestHubStatsIdentity = null;
}

function setLatestHubStatsCache(stats, source, generation, identity) {
  latestHubStats = stats;
  latestHubStatsReceivedAt = new Date().toISOString();
  latestHubStatsSource = source;
  latestHubStatsGeneration = generation;
  latestHubStatsIdentity = identity;
}

const diagnosticSnapshotBuilder = createDiagnosticSnapshotBuilder({
  getSettings: () => settings,
  getEffectiveHubConfig: effectiveHubConfig,
  getDeviceRuntime: () => deviceRuntimeHandle,
  getEmbeddedHub: () => embeddedHub,
  getIcloudSync: () => icloudRuntimeHandle?.getStatus?.() || null,
  getStreamState: () => ({ connected: streamConnected, failure: streamFailure }),
  getLatestHubStats: () => latestHubStats,
  getLatestHubStatsReceivedAt: () => latestHubStatsReceivedAt,
  getLatestHubStatsSource: () => latestHubStatsSource,
  getLatestHubStatsGeneration: () => latestHubStatsGeneration,
  getLatestHubStatsIdentity: () => latestHubStatsIdentity,
  getHubModeGeneration: () => hubModeGeneration,
  getCurrentHubStatsIdentity: (hubMode) => currentHubStatsIdentity(hubMode),
  getLocalRecord: localDeviceRecord,
  getTokscaleStatus,
  getConfiguration: () => diagnosticConfigurationFromSettings(settings || {}, {
    usage: {
      agentVersion: appVersion(),
      agentRuntime: 'electron-widget',
      commandTimeoutMs: 120 * 1000,
      defaultDeviceId: defaultDeviceId(),
      historyIntervalMs: normalizeHistoryIntervalMs(settings?.historyIntervalMs)
    },
    limits: {
      env: process.env,
      defaultLimitProviders: defaultLimitProviders()
    },
    syncUploadIntervalMs: syncUploadIntervalMs()
  }),
  getJournalSnapshot: () => diagnosticJournal.getSnapshot(),
  getArchiveState: () => {
    const enabled = settings?.sessionUsageArchiveEnabled !== false;
    const { loaded, sessionCount, lastUpdate } = latestUsageHost?.getArchiveState?.() || usageTransform.getState();
    return {
      enabled,
      loaded,
      sessionCount,
      countSource: loaded ? 'loaded-memory' : enabled ? 'not-loaded' : 'not-enabled',
      lastUpdate
    };
  },
  getAppVersion: appVersion,
  getDefaultDeviceId: defaultDeviceId,
  getAppState: () => ({
    packaged: app.isPackaged,
    preferredLanguages: typeof app.getPreferredSystemLanguages === 'function'
      ? app.getPreferredSystemLanguages()
      : [app.getLocale?.() || 'en'],
    locale: app.getLocale?.() || 'en'
  })
});

const diagnosticReportGenerator = createDiagnosticReportGenerator({
  getAppMetrics: () => app.getAppMetrics(),
  getSystemMemory: () => ({ total: os.totalmem(), free: os.freemem() }),
  privateMemorySupported: process.platform === 'win32',
  getSnapshot: ({ generatedAt }) => diagnosticSnapshotBuilder.build(generatedAt),
  getArchiveFileStat: async () => {
    if (settings?.sessionUsageArchiveEnabled === false) return { ok: false, code: 'archive-not-enabled' };
    try {
      const stat = await fs.promises.stat(sessionUsageArchiveDatabasePath());
      return { ok: true, stat };
    } catch (error) {
      return { ok: false, code: error?.code === 'ENOENT' ? 'archive-not-present' : 'archive-stat-failed' };
    }
  }
});

function limitInvalidationKey(scope) {
  const provider = String(scope?.provider || '').trim().toLowerCase();
  const account = String(
    scope?.accountKey
    || scope?.accountId
    || scope?.id
    || scope?.accountName
    || scope?.accountEmail
    || scope?.accountLabel
    || ''
  ).trim();
  if (account) return `${provider}:${account}`;
  return provider === 'minimax' && scope?.source === 'api' ? `${provider}:source:api` : `${provider}:*`;
}

function rememberPendingLimitInvalidation(scope, reason, options = {}) {
  const refresh = options.refresh !== false;
  const normalized = { ...scope, provider: String(scope?.provider || '').trim().toLowerCase() };
  const key = limitInvalidationKey(normalized);
  const broad = pendingLimitInvalidations.get(`${normalized.provider}:*`);
  if (normalized.provider === 'minimax' && normalized.source === 'api' && broad?.clear) {
    broad.refresh ||= refresh;
    return;
  }
  let clear = options.clear === true || pendingLimitInvalidations.get(key)?.clear === true;
  if (key.endsWith(':*')) {
    for (const pendingKey of pendingLimitInvalidations.keys()) {
      if (pendingKey.startsWith(`${normalized.provider}:`)) {
        clear = clear || pendingLimitInvalidations.get(pendingKey).clear;
        pendingLimitInvalidations.delete(pendingKey);
      }
    }
  }
  pendingLimitInvalidations.set(key, { scope: normalized, reason, clear, refresh });
}

function queueLimitInvalidation(scope, reason = 'credential-change', options = {}) {
  const clear = options.clear === true;
  const refresh = options.refresh !== false;
  if (!deviceRuntimeHandle) {
    rememberPendingLimitInvalidation(scope, reason, { clear, refresh });
    return Promise.resolve({ queued: true });
  }
  return runLimitInvalidation(deviceRuntimeHandle, scope, reason, { clear, refresh });
}

function drainPendingLimitInvalidations(runtime) {
  const pending = [...pendingLimitInvalidations.values()];
  pendingLimitInvalidations.clear();
  for (const entry of pending) {
    void runLimitInvalidation(runtime, entry.scope, entry.reason, entry).catch((error) => {
      console.log(`[limits-runtime] pending refresh failed: ${error.message}`);
    });
  }
}

function refreshUsageClient(clientId, options = {}) {
  const client = String(clientId || '').trim().toLowerCase();
  const tracked = trackedClientSet(clientsCsvForSetting(settings?.clients));
  if (!client || !KNOWN_CLIENTS.split(',').includes(client) || !tracked.has(client)) {
    throw new TypeError(`Unsupported targeted usage client: ${client || '(empty)'}`);
  }
  if (!deviceRuntimeHandle) {
    pendingUsageClientRefreshes.set(client, { clientId: client, options: { ...options } });
    return Promise.resolve({ queued: true });
  }
  return Promise.resolve(deviceRuntimeHandle.refreshClient(client, options));
}

function bestEffortTrackedUsageRefresh(clientId, options = {}) {
  const client = String(clientId || '').trim().toLowerCase();
  const tracked = trackedClientSet(clientsCsvForSetting(settings?.clients));
  if (!tracked.has(client)) return;
  try {
    void refreshUsageClient(client, options).catch((error) => {
      console.log(`[usage-runtime] credential refresh failed: ${error.message}`);
    });
  } catch (error) {
    console.log(`[usage-runtime] credential refresh failed: ${error.message}`);
  }
}

function drainPendingUsageClientRefreshes(runtime) {
  drainPendingUsageClientRefreshQueue(
    pendingUsageClientRefreshes,
    runtime,
    (error) => {
      console.log(`[usage-runtime] pending client refresh failed: ${error.message}`);
    }
  );
}

function effectiveHubConfig(sourceSettings = settings) {
  if (sourceSettings?.hubMode === 'host') {
    return {
      url: `http://127.0.0.1:${normalizeHubPort(sourceSettings.hubHostPort)}`,
      secret: sourceSettings.hubHostSecret || ''
    };
  }
  if (sourceSettings?.hubMode === 'client') {
    const url = String(sourceSettings.hubUrl || '').trim();
    return { url: url || null, secret: sourceSettings.secret || '' };
  }
  return { url: null, secret: '' };
}

function hubDataFile() {
  return path.join(app.getPath('userData'), 'hub-devices.json');
}

function sendHubPush(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('hub:push', payload); } catch (_) {}
  }
}

function getHubInfo() {
  const port = normalizeHubPort(settings?.hubHostPort);
  return {
    mode: settings?.hubMode || 'local',
    port,
    secret: settings?.hubHostSecret || '',
    listening: Boolean(embeddedHub),
    listeningPort: embeddedHub ? embeddedHub.port : null,
    error: embeddedHubError,
    httpsUrl: embeddedHub?.httpsUrl || '',
    lanAddresses: settings?.hubHostHttpsUrl || embeddedHub?.httpsUrl ? [] : lanIpv4Addresses(),
    icloud: icloudRuntimeHandle?.getStatus?.() || {
      state: process.platform === 'darwin' ? 'waiting' : 'unavailable',
      availability: process.platform === 'darwin' ? 'unknown' : 'unavailable',
      supported: process.platform === 'darwin',
      root: '[redacted]/Token Monitor/sync-v1',
      deviceCount: 0,
      watcher: 'inactive',
      reconciliation: 'idle'
    }
  };
}

async function getHubBuildStatus() {
  if (settings?.hubMode !== 'client') return { status: 'notConfigured', runtime: '', hubUrl: '' };
  const hubUrl = String(settings.hubUrl || '').trim();
  return probeHubBuild(hubUrl, { fetchImpl: fetchFromHub });
}

function createEmbeddedHost(onFailure) {
  // Refuse a malformed saved address rather than falling back to a LAN HTTP listener.
  const httpsUrl = normalizeHubHostHttpsUrl(settings.hubHostHttpsUrl);
  const host = httpsUrl ? '127.0.0.1' : '0.0.0.0';
  const port = normalizeHubPort(settings.hubHostPort);
  if (!settings.hubHostSecret) {
    const previous = settings;
    try {
      const next = { ...settings, hubHostSecret: generateHubSecret() };
      getSyncContentRuntime().beforeDestinationChange(syncContentContext(next));
      next.syncContentState = normalizeSyncContentState(settings.syncContentState);
      settings = next;
      saveSettings({ throwOnError: true });
    } catch (error) {
      // Restore connection settings without undoing a preflight OFF/journal.
      settings = { ...previous, syncContentState: normalizeSyncContentState(settings.syncContentState) };
      throw error;
    }
    getSyncContentRuntime().invalidate();
  }
  const secret = settings.hubHostSecret;
  const hub = createHub({
    port,
    deployment: 'app',
    host,
    secret,
    syncSessionTitles: settings.hubSyncSessionTitles === true,
    dataFile: hubDataFile(),
    onFailure
  });
  return { hub, host, port, secret, httpsUrl };
}

async function stopEmbeddedHub() {
  if (!embeddedHub) return;
  const handle = embeddedHub;
  embeddedHub = null;
  const generation = hubModeGeneration;
  try { await handle.hub.stop(); } catch (error) {
    console.log(`[hub] teardown failed: ${error.message}`);
  }
  if (generation === hubModeGeneration) sendHubPush({ type: 'stopped', info: getHubInfo() });
}

function ownsUsageRuntime() {
  return Boolean(deviceRuntimeHandle);
}

async function deleteDeviceFromHub(deviceId) {
  const { url: hubUrl, secret } = effectiveHubConfig();
  if (!hubUrl) return;
  const base = hubUrl.replace(/\/$/, '');
  const response = await fetchFromHub(`${base}/api/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    headers: secret ? { authorization: `Bearer ${secret}` } : {}
  });
  if (!response.ok && response.status !== 404) throw new Error(`DELETE ${response.status}`);
}

function normalizeDeviceIdForDeletion(deviceId) {
  const id = String(deviceId ?? '').trim();
  if (!id) throw Object.assign(new Error('invalid_device_id'), { code: 'invalid_device_id' });
  return id;
}

async function deleteDeviceFromCurrentSync(deviceId) {
  const hubMode = settings?.hubMode;
  if (hubMode !== 'icloud' && hubMode !== 'client' && hubMode !== 'host') {
    throw Object.assign(new Error('Device deletion is only available in shared sync mode'), { code: 'not_shared' });
  }
  const hubIdentity = currentHubIdentity();
  const runtime = hubMode === 'icloud' ? icloudRuntimeHandle : null;
  if (hubMode === 'icloud' && !runtime) {
    throw Object.assign(new Error('iCloud sync is unavailable'), { code: 'icloud_unavailable' });
  }

  const stats = await fetchStats();
  if (
    settings?.hubMode !== hubMode
    || currentHubIdentity() !== hubIdentity
    || (hubMode === 'icloud' && icloudRuntimeHandle !== runtime)
  ) {
    throw Object.assign(new Error('hub changed'), { code: 'hub_changed' });
  }
  const localDeviceId = String(settings?.deviceId || defaultDeviceId()).trim();
  if (deviceId === localDeviceId) {
    throw Object.assign(new Error('local_device_delete_not_allowed'), { code: 'local_device_delete_not_allowed' });
  }
  const devices = Array.isArray(stats?.devices) ? stats.devices : [];
  const target = devices.find((device) => device?.deviceId === deviceId);
  if (!target) {
    throw Object.assign(new Error('device_not_found'), { code: 'device_not_found' });
  }
  if (target.stale !== true) {
    throw Object.assign(new Error('device_not_stale'), { code: 'device_not_stale' });
  }

  if (hubMode === 'icloud') return runtime.deleteDevice(deviceId);
  return deleteDeviceFromHub(deviceId);
}

async function postToHub(summary) {
  const { url: hubUrl, secret } = effectiveHubConfig();
  const uploadIdentity = getSyncContentRuntime().status().identity;
  const uploadContext = syncContentContext();
  if (!hubUrl) throw new Error('hub not configured');
  const stale = settings.lastPostedDeviceId;
  if (stale && stale !== summary.deviceId) {
    try { await deleteDeviceFromHub(stale); }
    catch (error) { console.log(`[sync] cleanup of old deviceId ${stale} failed: ${error.message}`); }
  }
  const url = `${hubUrl.replace(/\/$/, '')}/api/ingest`;
  const runtime = getSyncContentRuntime();
  const syncOptions = await runtime.prepareUpload();
  if (syncOptions.identity !== uploadIdentity || syncOptions.signal.aborted
    || syncOptions.identity !== getSyncContentRuntime().status().identity
    || !sameDestination(uploadContext, syncContentContext())
    || summary.deviceId !== syncContentContext().deviceId) throw new Error('hub_changed');
  const fetchForUpload = (target, options) => fetchFromHub(target, { ...options, redirect: 'error',
    signal: AbortSignal.any([syncOptions.signal, AbortSignal.timeout(15_000)]) });
  const { response } = await postSyncPayload(fetchForUpload, url, {
    syncSessionTitles: syncOptions.syncSessionTitles,
    sessionTitleSyncGeneration: syncOptions.sessionTitleSyncGeneration,
    headers: {
      'content-type': 'application/json',
      [HUB_RESPONSE_HEADER]: HUB_RESPONSE_MINIMAL,
      ...(secret ? { authorization: `Bearer ${secret}` } : {})
    },
    summary,
    logger: (message) => console.log(`[sync] ${message}`)
  });
  if (!response.ok) throw new Error(`Hub ${response.status}: ${(await response.text()).slice(0, 200)}`);
  if (settings.lastPostedDeviceId !== summary.deviceId) {
    settings.lastPostedDeviceId = summary.deviceId;
    saveSettings();
  }
  return response.json();
}

let syncContentRuntime = null;
let applySyncSettingsPatch = null;

function syncContentContext(sourceSettings = settings) {
  const endpoint = effectiveHubConfig(sourceSettings);
  return { ...endpoint, mode: sourceSettings?.hubMode, deviceId: sourceSettings?.deviceId || defaultDeviceId() };
}

async function requestSyncContent(context, pathname, method, body) {
  // The embedded Hub uses the same authenticated protocol in-process. Its
  // own usage must keep working when outbound loopback traffic is blocked.
  if (context.mode === 'host' && embeddedHub
    && ((context.url === `http://127.0.0.1:${embeddedHub.port}` && context.secret === embeddedHub.secret)
      // Every embedded host generation shares this app's hubDataFile. Old
      // host journals may scrub that same store after port/secret rotation;
      // they cannot read or admit a new generation through this exception.
      || (method === 'PUT' && /^\/api\/sync\/titles\//.test(pathname) && body?.enabled === false))) {
    const hub = embeddedHub.hub;
    try {
      if (pathname === '/api/sync/content') return { status: 200, body: await hub.getSyncContent() };
      const match = pathname.match(/^\/api\/sync\/settings\/(modelAliases|customPricing|limitAccountPresentation)$/);
      if (match) return { status: 200, body: { ok: true, ...(method === 'PUT'
        ? await hub.setSyncSettings(match[1], body) : await hub.getSyncSettings(match[1])) } };
      const titleMatch = pathname.match(/^\/api\/sync\/titles\/([^/]+)$/);
      if (titleMatch && method === 'PUT') return { status: 200,
        body: { ok: true, ...await hub.setSyncTitlePolicy(decodeURIComponent(titleMatch[1]), body.enabled, body.owner, body.claim) } };
      return { status: 404, body: null };
    } catch (error) {
      if (error.code === 'forbidden' || error.code === 'title_owner_changed') return { status: 403, body: { error: error.code } };
      return { status: error.code === 'stale_write' ? 409 : 400, body: error.current || null };
    }
  }
  const response = await fetchFromHub(`${context.url.replace(/\/$/, '')}${pathname}`, {
    method, redirect: 'error',
    headers: { 'content-type': 'application/json', ...(context.secret ? { authorization: `Bearer ${context.secret}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000)
  });
  let data;
  try { data = await response.json(); } catch (_) { data = null; }
  return { status: response.status, body: data };

}

let syncContentCredentials;
// Destination bindings stay in CredentialStore; preferences contain only opaque IDs.
function getSyncContentCredentials() {
  return syncContentCredentials ||= createSyncContentCredentialQueue(ensureCredentialStore);
}

const { createAccountPresentationSync } = require('./limits/accountPresentationSync');
let accountPresentationSync;
function planLabelsChanged(presentation) {
  return JSON.stringify(settings.limitAccountPresentation?.antigravity?.planLabels) !== JSON.stringify(presentation?.antigravity?.planLabels);
}
function getAccountPresentationSync() {
  return accountPresentationSync ||= createAccountPresentationSync({
    getContext: syncContentContext,
    identity: (context) => {
      try { return getSyncContentCredentials().resolvePresentationIdentity(context); } catch (_) { return ''; }
    },
    getCacheIdentity: () => settings.limitAccountPresentationCacheIdentity || '',
    loadJournal: () => (settings.limitAccountPresentationPending === undefined ? [] : settings.limitAccountPresentationPending),
    saveJournal: (journal) => {
      settings = { ...settings, limitAccountPresentationPending: journal };
      saveSettings({ throwOnError: true });
    },
    getLocalLabels: () => {
      const labels = LIMIT_PROVIDER_REGISTRY.filter(entry => entry.accountSlots).flatMap(entry => accountSlotService?.localLabels(entry.id) || []);
      // On first sync these plan labels came from local edits. Once a Hub
      // owns the cache, only the journal may publish edits to their destination.
      if (settings.limitAccountPresentationCacheIdentity) return labels;
      const planLabels = settings.limitAccountPresentation?.antigravity?.planLabels || {};
      return [...labels, ...Object.entries(planLabels).map(([key, label]) => ({ provider: 'antigravity', type: 'planLabel', key, label }))];
    },
    getSeed: () => {
      const seed = structuredClone(settings.limitAccountPresentation || {});
      for (const entry of LIMIT_PROVIDER_REGISTRY.filter(entry => entry.accountSlots)) {
        const accounts = accountSlotService?.list(entry.id).accounts || [];
        if (!accounts.length) continue;
        const group = seed[entry.id] ||= { labels: {}, order: [] };
        for (const slot of accounts) {
          const key = slot.presentationKey || slot.accountKey;
          if (slot.label && !Object.hasOwn(group.labels, key)) group.labels[key] = slot.label;
        }
        group.order = [...new Set([...group.order, ...accounts.map(slot => slot.presentationKey || slot.accountKey)])];
      }
      return normalizeSharedSyncValue('limitAccountPresentation', normalizeAccountPresentation(seed));
    },
    request: requestSyncContent,
    apply: (value, identity) => {
      const refreshPlans = planLabelsChanged(value);
      settings = { ...settings, limitAccountPresentation: value, limitAccountPresentationCacheIdentity: identity };
      saveSettings({ throwOnError: true });
      pushSettingsToRenderer();
      if (refreshPlans) refreshLimitStatsPresentation();
      void accountSlotService?.adoptSharedLabels(value);
    }
  });
}

function getSyncContentRuntime() {
  if (syncContentRuntime) return syncContentRuntime;
  const cleanupCredentials = getSyncContentCredentials();
  syncContentRuntime = createSyncContentRuntime({
    resolveIdentity: cleanupCredentials.resolveIdentity,
    loadCleanupContexts: cleanupCredentials.read,
    saveCleanupContext: cleanupCredentials.save,
    removeCleanupContext: cleanupCredentials.remove,
    getContext: syncContentContext,
    getState: () => settings?.syncContentState,
    saveState: (next) => {
      const previous = settings;
      settings = { ...settings, syncContentState: next };
      try {
        // Sync policy changes never alter credentials. Persist OFF independently
        // so a failed private journal write cannot block the preference journal.
        writeSettingsJsonAtomic(settingsPath, stripCredentialSettings(settings));
        persistedSettingsSnapshot = cloneSettingsSnapshot(settings);
      } catch (error) { settings = previous; throw error; }
    },
    getLocalValue: (kind) => kind === 'modelAliases'
      ? { modelAliases: settings.modelAliases, modelAliasGrouping: settings.modelAliasGrouping }
      : settings.customModelPricing,
    applyLocalValue: (kind, value) => {
      if (!applySyncSettingsPatch) throw new Error('settings_not_ready');
      return applySyncSettingsPatch(kind === 'modelAliases' ? value : { customModelPricing: value });
    },
    normalizeValue: normalizeSharedSyncValue,
    request: requestSyncContent,
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('syncContent:push', status); } catch (_) {}
      }
    }
  });
  return syncContentRuntime;
}

// ---------------------------------------------------------------------------
// Shared subscriptions
// ---------------------------------------------------------------------------

const desktopSubscriptions = connectDesktopSubscriptions({
  get settings() { return settings; },
  get embeddedHub() { return embeddedHub; },
  get cloudRuntime() { return icloudRuntimeHandle; },
  get pluginRuntime() { return pluginRuntime; },
  saveSettings, effectiveHubConfig, fetchFromHub, pushSettingsToRenderer,
  settingsForRenderer, syncDockSurfaces, windows: () => [mainWindow, dashboardWindow]
});
const {
  currentHubIdentity, maybeAdoptSharedSubscriptionRevision, read: effectiveSubscriptions
} = desktopSubscriptions;

function stopSyncCollector(options = {}) {
  usageRuntimeReconciler.cancel();
  usageRuntimeReconciler.setActiveKey(null);
  if (deviceRuntimeHandle) { try { deviceRuntimeHandle.stop(options); } catch (_) {} }
  deviceRuntimeHandle = null;
  // A stopped runtime's probes finish unobserved.
  clearSettingsLimitState();
}

// All desktop modes share the worker, archive transform and live limits
// resolver. Local mode delivers previews and records, synced modes supply a sink.
function createDesktopDeviceRuntime(usageOptions, delivery) {
  return createDeviceRuntime({
    envelope: electronDeviceEnvelope(),
    initialLimits: lastCollectedDevice?.limits,
    limitsOptions: electronLimitsConfig(),
    transformUsage: usageTransform.transform,
    usageOptions,
    onSessionActivity: publishLocalSessionActivity,
    hasRetainedSnapshots: () => rendererSnapshots.hasSnapshots(),
    onDiagnosticEvent: recordDiagnosticEvent,
    onError: usageOptions.onError,
    ...delivery
  }, {
    createUsageRuntime: createElectronUsageRuntime,
    limitsDeps: electronLimitsDeps()
  });
}

// Keep creation separate so iCloud can retain the exact handle to tear down
// if registering the configuration or draining a queued action fails.
function activateDeviceRuntime(runtime, usageOptions) {
  deviceRuntimeHandle = runtime;
  usageRuntimeReconciler.setActiveKey(usageConfigFingerprint(usageOptions));
  drainPendingLimitInvalidations(runtime);
  drainPendingUsageClientRefreshes(runtime);
  leaderboard?.historyChanged();
}

async function stopIcloudRuntime() {
  // The hub-mode generation changes for mode switches, but a sink-only restart
  // (for example, changing the upload cadence) keeps that generation. This
  // separate epoch fences callbacks from the replaced filesystem runtime too.
  icloudRuntimeEpoch += 1;
  const oldRuntime = icloudRuntimeHandle;
  icloudRuntimeHandle = null;
  if (!oldRuntime) return icloudRuntimeStopPromise;
  icloudRuntimeStopPromise = icloudRuntimeStopPromise.then(async () => {
    try {
      await oldRuntime.stop();
    } catch (error) {
      // A failed watcher close or store cleanup must not prevent the next mode
      // from starting. The runtime has fenced its callbacks; keep the error
      // visible and let the replacement proceed.
      console.log(`[icloud] runtime teardown failed: ${error?.message || error}`);
    }
  });
  return icloudRuntimeStopPromise;
}

function retainIcloudDeviceIdentity(previous, next) {
  const retired = new Set(previous.icloudRetiredDeviceIds || []);
  if (previous.hubMode === 'icloud'
    && (previous.deviceId !== next.deviceId || next.hubMode !== 'icloud')) {
    retired.add(previous.deviceId);
  }
  next.icloudRetiredDeviceIds = [...retired].filter(Boolean);
}

// iCloud mode keeps the normal Electron collector and limits runtime, but its
// sink is a local, atomic file write rather than an HTTP upload.  The runtime
// below owns reconciliation and aggregation, so a temporarily absent iCloud
// Drive never turns a last-good multi-device snapshot into zeroes.
async function startIcloudCollector() {
  const stopped = stopIcloudRuntime();
  const previousEpoch = icloudRuntimeEpoch;
  await stopped;
  // A newer sink restart or mode switch already owns the next collector.
  if (previousEpoch !== icloudRuntimeEpoch) return;
  stopSyncCollector();
  if (process.platform !== 'darwin') return;
  const generation = hubModeGeneration;
  const runtimeEpoch = ++icloudRuntimeEpoch;
  const icloudRequestIsCurrent = () => hubModeRequestIsCurrent(
    generation,
    'icloud',
    currentHubStatsIdentity('icloud')
  ) && runtimeEpoch === icloudRuntimeEpoch;
  const widgetProducerOwner = captureMacWidgetProducerOwner();
  let lastIcloudStatusState = '';
  // The writer owns subscription and deletion snapshots across Device ID edits.
  // Persist its identity before publishing anything under it.
  if (!settings.icloudWriterId) {
    settings.icloudWriterId = settings.deviceId;
    if (!saveSettings()) throw new Error('Could not persist iCloud writer identity');
  }
  const store = createIcloudSyncStore({
    platform: process.platform,
    home: app.getPath('home'),
    deviceId: settings.deviceId,
    writerId: settings.icloudWriterId,
    revisionLedgerPath: path.join(app.getPath('userData'), 'icloud-revisions.json'),
    staleAfterMs: 10 * 60 * 1000
  });
  const runtime = createIcloudSyncRuntime({
    store,
    deviceId: settings.deviceId,
    retiredDeviceIds: settings.icloudRetiredDeviceIds || [],
    devicePublishIntervalMs: ICLOUD_DEVICE_PUBLISH_INTERVAL_MS,
    historyEnabled: () => settings?.historyEnabled !== false,
    staleAfterMs: 10 * 60 * 1000,
    onStats: (stats) => {
      if (!icloudRequestIsCurrent()) return;
      const identity = currentHubStatsIdentity('icloud');
      setLatestHubStatsCache(stats, 'icloud', generation, identity);
      updateDiscordRpcDisplay(stats);
      sendPush({ event: 'stats', data: { type: 'stats', reason: 'local', stats, at: new Date().toISOString() } }, { widgetProducerOwner });
    },
    onStatus: (status) => {
      if (!icloudRequestIsCurrent()) return;
      const connected = status.state === 'available';
      sendStatus(connected, {
        provider: 'icloud',
        reason: status.reason || (connected ? 'icloud-ready' : 'icloud-waiting'),
        icloud: status
      });
      const stateChanged = status.state !== lastIcloudStatusState;
      lastIcloudStatusState = status.state;
      if (connected && stateChanged && status.lastSuccessfulReconciliation && !desktopSubscriptions.hasCloudDocument()) {
        void reconcileSharedSubscriptions();
      }
      sendHubPush({ type: 'icloud', info: getHubInfo() });
    },
    onSubscriptions: (document) => {
      if (icloudRequestIsCurrent()) desktopSubscriptions.receiveCloud(document);
    },
    onError: ({ category }) => {
      if (icloudRequestIsCurrent()) {
        recordDiagnosticEvent({ subsystem: 'icloud', code: category || 'icloud-sync-error' });
      }
    }
  });
  icloudRuntimeHandle = runtime;
  let createdDeviceRuntime = null;
  try {
    mode = 'sync';
    sendStatus(false, { provider: 'icloud', reason: 'icloud-initializing', icloud: runtime.getStatus() });
    await runtime.start();
    if (!icloudRequestIsCurrent()) {
      await runtime.stop();
      if (icloudRuntimeHandle === runtime) icloudRuntimeHandle = null;
      return;
    }
    const sink = {
      readOnlyPeriods: true,
      async enqueue(summary) {
        seedInitialLimitProviders(summary);
        const visibleSummary = {
          ...summary,
          syncUploadIntervalMs: 0
        };
        lastCollectedDevice = localDisplayRecord(visibleSummary);
        const retiredDeviceIds = settings.icloudRetiredDeviceIds || [];
        const written = await runtime.writeDevice(visibleSummary, { retiredDeviceIds });
        if (written && icloudRequestIsCurrent() && settings.deviceId === visibleSummary.deviceId) {
          settings.icloudRetiredDeviceIds = (settings.icloudRetiredDeviceIds || [])
            .filter((id) => !retiredDeviceIds.includes(id));
          if (retiredDeviceIds.length) saveSettings();
        }
      },
      flush: () => runtime.flush(),
      stop: () => runtime.stop()
    };
    const usageOptions = electronUsageConfig('icloud-collector', { synced: true });
    createdDeviceRuntime = createDesktopDeviceRuntime(usageOptions, { sink });
    activateDeviceRuntime(createdDeviceRuntime, usageOptions);
  } catch (error) {
    if (icloudRuntimeHandle === runtime) {
      if (createdDeviceRuntime && deviceRuntimeHandle === createdDeviceRuntime) stopSyncCollector();
      icloudRuntimeHandle = null;
    }
    try { await runtime.stop(); } catch (stopError) {
      console.log(`[icloud] failed-start teardown failed: ${stopError?.message || stopError}`);
    }
    throw error;
  }
}

// Well inside the 3–5 s update promise: a watch tick already waits out its own
// debounce and scan before it gets here.
const SYNC_STATS_PUBLISH_WINDOW_MS = 1000;
const syncStatsPublication = createStatsPublicationBatcher({
  windowMs: SYNC_STATS_PUBLISH_WINDOW_MS,
  publish: publishSyncDisplayStats
});

// Client mode's local ticks and Hub events both land here. The composition reads
// the newest Hub cache and local record when the window closes, so a request
// only has to say why it was made.
function requestSyncDisplayStats(request) {
  syncStatsPublication.request(request);
}

function publishSyncDisplayStats({ reason, at, generation, widgetProducerOwner }) {
  if (!hubModeRequestIsCurrent(generation, 'client')) return;
  const displayStats = composeLocalSyncSummary(latestHubStats, lastCollectedDevice);
  if (!displayStats) return;
  updateDiscordRpcDisplay(displayStats);
  sendPush({ event: 'stats', data: { type: 'stats', reason, stats: displayStats, at } }, { widgetProducerOwner });
}

function startSyncCollector() {
  stopSyncCollector();
  if (!effectiveHubConfig().url) return;
  const widgetProducerOwner = captureMacWidgetProducerOwner();
  const syncUploadScheduler = createSyncUploadScheduler({
    intervalMs: syncUploadIntervalMs(),
    upload: postToHub,
    onError: (error) => console.log(`[sync-collector] post failed: ${error.message}`)
  });
  const sink = {
    readOnlyPeriods: true,
    async enqueue(summary, revision, deferUpload) {
      seedInitialLimitProviders(summary);
      const visibleSummary = {
        ...summary,
        syncUploadIntervalMs: syncUploadIntervalMs()
      };
      lastCollectedDevice = localDisplayRecord(visibleSummary);
      leaderboard?.historyChanged();
      requestSyncDisplayStats({
        reason: 'local',
        at: new Date().toISOString(),
        generation: hubModeGeneration,
        widgetProducerOwner
      });
      await syncUploadScheduler.enqueue(visibleSummary, revision, deferUpload);
    },
    flush: () => syncUploadScheduler.flush(),
    stop: () => syncUploadScheduler.stop()
  };
  const usageOptions = electronUsageConfig('sync-collector', { synced: true });
  const runtime = createDesktopDeviceRuntime(usageOptions, { sink });
  activateDeviceRuntime(runtime, usageOptions);
}

// Host mode: this device's own usage goes straight into the embedded hub's store
// in-process. No loopback HTTP, so a local firewall / proxy that blocks Token
// Monitor's own outbound connections can't zero out the widget's own usage (#17).
function startHostCollector() {
  stopSyncCollector();
  let stopped = false;
  async function uploadHostSummary(visibleSummary) {
    if (stopped || !embeddedHub) return;
    const handle = embeddedHub;
    const uploadIdentity = getSyncContentRuntime().status().identity;
    const uploadContext = syncContentContext();
    const options = await getSyncContentRuntime().prepareUpload();
    if (stopped || handle !== embeddedHub || options.identity !== uploadIdentity || options.signal.aborted
      || options.identity !== getSyncContentRuntime().status().identity
      || !sameDestination(uploadContext, syncContentContext())
      || visibleSummary.deviceId !== syncContentContext().deviceId) return;
    const { nativeSessions: _sessions, nativeProjects: _projects, ...summary } = visibleSummary;
    if (summary.allTime?.sessions) summary.allTime = { ...summary.allTime, sessions: undefined };
    const payload = {
      summary,
      stale: settings.lastPostedDeviceId,
      options: { syncSessionTitles: options.syncSessionTitles, sessionTitleSyncGeneration: options.sessionTitleSyncGeneration }
    };
    await embeddedHub.hub.ingest(payload);
    if (stopped || handle !== embeddedHub || options.signal.aborted || !sameDestination(uploadContext, syncContentContext())) return;
    if (settings.lastPostedDeviceId !== visibleSummary.deviceId) {
      settings.lastPostedDeviceId = visibleSummary.deviceId;
      saveSettings();
    }
  }
  // As in the agent: one ingest at a time, newest queued record wins, and
  // deferred limits probes are coalesced before they reach the queue.
  const ordered = createOrderedSink({
    send: (visibleSummary) => uploadHostSummary(visibleSummary).catch((error) => {
      console.log(`[host-ingest] failed: ${error.message}`);
    })
  });
  const uploads = createLimitsUploadBatcher({
    enqueue: (visibleSummary, revision) => ordered.enqueue(visibleSummary, revision),
    flush: () => ordered.flush(),
    stop: () => {
      stopped = true;
      ordered.stop();
    }
  });
  const sink = {
    readOnlyPeriods: true,
    enqueue(summary, revision, deferUpload) {
      seedInitialLimitProviders(summary);
      lastCollectedDevice = localDisplayRecord(summary);
      leaderboard?.historyChanged();
      if (!embeddedHub) return;
      return uploads.enqueue(summary, revision, deferUpload);
    },
    flush: () => uploads.flush(),
    stop: () => uploads.stop()
  };
  const usageOptions = electronUsageConfig('host-collector', { synced: true });
  const runtime = createDesktopDeviceRuntime(usageOptions, { sink });
  activateDeviceRuntime(runtime, usageOptions);
}

function stopHostStats() {
  if (embeddedHubUnsub) { try { embeddedHubUnsub(); } catch (_) {} }
  embeddedHubUnsub = null;
}

function startHostStats() {
  stopHostStats();
  if (!embeddedHub) return;
  const generation = hubModeGeneration;
  const widgetProducerOwner = captureMacWidgetProducerOwner();
  const cacheIdentity = currentHubStatsIdentity('host');
  // Host mode presents the same multi-device hub aggregate as connecting to a
  // remote hub, so it reuses the renderer's 'sync' status path (Live / synced
  // data). The in-process vs loopback distinction is internal to fetchStats.
  mode = 'sync';
  sendStatus(true);
  const emit = (stats, reason = 'hub') => {
    if (!hubModeRequestIsCurrent(generation, 'host', cacheIdentity)) return;
    setLatestHubStatsCache(stats, 'host', generation, cacheIdentity);
    updateDiscordRpcDisplay(stats);
    sendPush({ event: 'stats', data: { type: 'stats', reason, stats, at: new Date().toISOString() } }, { widgetProducerOwner });
  };
  embeddedHubUnsub = observeHostStats(embeddedHub.hub, emit,
    error => console.log('[hub] snapshot failed:', error.message));
}

// Detection status is about this machine's local files, so stamp the freshly
// collected local clientStatus, clientHealth AND wslStatus onto the local device
// in whatever stats we hand the renderer. This keeps the 采集 tags + WSL panel
// correct in sync/host mode without depending on the hub (or a remote Worker)
// being redeployed to preserve these fields.
function injectLocalDeviceStatus(stats) {
  if (!stats || !Array.isArray(stats.devices)) return stats;
  attachLocalPresentationNativeViews(stats, {
    lastCollectedDevice,
    seededLocalDevice: localDevice,
    mode
  });
  if (lastCollectedDevice) {
    const device = stats.devices.find((entry) => entry.deviceId === lastCollectedDevice.deviceId);
    if (device) {
      if (lastCollectedDevice.clientStatus) device.clientStatus = lastCollectedDevice.clientStatus;
      if (lastCollectedDevice.clientHealth) device.clientHealth = lastCollectedDevice.clientHealth;
      if (lastCollectedDevice.wslStatus) device.wslStatus = lastCollectedDevice.wslStatus;
    }
    const activity = localActivityPatch(lastCollectedDevice);
    if (activity) stats = projectLocalActivity(stats, activity);
  }
  // Account disclosures and connection sources use per-device quota rows.
  // Apply the aggregate freshness rule to those rows for every provider.
  const now = Date.now();
  for (const device of stats.devices) if (device.limits) device.limits = { ...device.limits, providers: device.limits.providers.map(row => ({
    ...row, stale: isProviderStale(row, device.limits, device, stats.staleAfterMs, now)
  })) };
  if (mode !== 'local') {
    snapshotLocalDevices.set(stats, { localDevice: lastCollectedDevice });
    delete stats.localFixedRangeRevision;
    const icloud = settings?.hubMode === 'icloud';
    if ((settings?.hubMode === 'client' || icloud) && ownsUsageRuntime() && lastCollectedDevice
      && stats.devices.some(device => device.deviceId === lastCollectedDevice.deviceId
        && device.updatedAt === lastCollectedDevice.updatedAt)) {
      const { deviceId, updatedAt, nativeRanges } = lastCollectedDevice;
      if (nativeRanges) stats.localFixedRangeRevision = JSON.stringify([deviceId, updatedAt]);
      // The cloud revision may still describe an older scan during the queued
      // write. The captured local scan owns this device's detail for these stats.
      if (icloud && stats.fixedRangeRevisions && Object.hasOwn(stats.fixedRangeRevisions, deviceId)) {
        const { [deviceId]: _published, ...remoteRevisions } = stats.fixedRangeRevisions;
        stats.fixedRangeRevisions = remoteRevisions;
      }
    }
  }
  return stats;
}

function macWidgetConfiguration() {
  if (!macWidgetRuntimeSupported()) return null;
  if (cachedMacWidgetConfiguration !== undefined) return cachedMacWidgetConfiguration;

  let appGroup = String(process.env.TOKEN_MONITOR_APP_GROUP || '').trim();
  let snapshotFileName = 'snapshot.json';
  let widgetKind = DEFAULT_WIDGET_KIND;
  const configCandidates = [
    path.join(process.resourcesPath, 'token-monitor-widget.json'),
    path.resolve(__dirname, '..', '..', 'build', 'macos-widget', 'widget-config.json')
  ];
  if (!appGroup) {
    for (const configPath of configCandidates) {
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        appGroup = String(config.appGroup || '').trim();
        widgetKind = String(config.widgetKind || widgetKind).trim();
        snapshotFileName = String(config.snapshotFileName || snapshotFileName).trim();
        if (appGroup) break;
      } catch (_) {}
    }
  }
  const snapshotPath = resolveMacWidgetSnapshotPath({
    appGroup,
    snapshotFileName,
    logger: (message) => console.warn(message)
  });
  if (!snapshotPath) {
    cachedMacWidgetConfiguration = null;
    return cachedMacWidgetConfiguration;
  }
  cachedMacWidgetConfiguration = {
    appGroup,
    snapshotPath,
    widgetKind
  };
  return cachedMacWidgetConfiguration;
}

function macWidgetRuntimeSupported(
  platform = process.platform,
  osRelease = platform === 'darwin' ? os.release() : ''
) {
  return macWidgetRuntimeSupport({ platform, osRelease }).supported;
}

function historyResolverOptions() {
  const { url: hubUrl, secret } = effectiveHubConfig();
  return {
    aggregateHistory,
    embeddedHub,
    fetchImpl: fetchFromHub,
    historyEnabled: settings?.historyEnabled !== false,
    hubMode: settings?.hubMode,
    hubUrl,
    icloudSync: settings?.hubMode === 'icloud' ? icloudRuntimeHandle : null,
    localDevice: ownsUsageRuntime() ? (lastCollectedDevice || localDevice) : null,
    mode,
    secret
  };
}

function leaderboardHistoryOptions() {
  const options = historyResolverOptions();
  // Display and archive consumers retain the previous collector's record across restarts.
  if (!deviceRuntimeHandle?.hasCurrentUsage()) return { ...options, localDevice: null };
  if (deviceRuntimeHandle.hasCurrentHistory()) return options;
  // A successful empty scan may qualify this computer, never the previous collector's days.
  if (!options.localDevice || options.localDevice !== lastCollectedDevice) return { ...options, localDevice: null };
  return {
    ...options,
    localDevice: { ...options.localDevice, history: undefined },
    historyScan: latestUsageHost?.getDiagnostics()
  };
}

function getCompleteHistory() {
  return resolveCompleteHistory(historyResolverOptions());
}

function macWidgetPresentation() {
  return Object.freeze({
    currencyCode: settings?.currency,
    currencyRate: effectiveRates?.[normalizeCurrency(settings?.currency)] || 1,
    compactNumbers: settings?.showCompactTotalTokens !== false,
    compactTokenUnits: settings?.compactTokenUnits,
    showCost: true,
    locale: settings?.language,
    theme: Object.keys(settings?.themeColors || {}).length ? 'custom' : 'system'
  });
}

function macWidgetActiveCodexAccount() {
  const provider = localLiveCodexProvider(latestStats, settings?.deviceId || '');
  if (!provider) return null;
  return Object.freeze({
    accountKey: String(provider.accountKey || '').trim(),
    accountEmail: String(provider.accountEmail || '').trim()
  });
}

function ensureMacWidgetDemand() {
  if (process.platform !== 'darwin') return null;
  if (macWidgetDemand) return macWidgetDemand;
  const widget = macWidgetConfiguration();
  if (!widget) return null;
  // The demand leases live beside the snapshot in the app group container. The
  // widget extension touches the full marker on every timeline() request and
  // the short provisional marker on a non-gallery snapshot() (the add flow),
  // so a fresh marker here means "a Widget is on screen or being placed". The
  // watcher arms immediately so a first placement primes the initial snapshot
  // within moments; the reconcile poll catches anything the watcher missed.
  const markerDirectory = path.dirname(widget.snapshotPath);
  macWidgetDemand = createMacWidgetDemandState({
    markerPath: path.join(markerDirectory, WIDGET_DEMAND_MARKER),
    provisionalMarkerPath: path.join(markerDirectory, WIDGET_DEMAND_PROVISIONAL_MARKER),
    onActivation: () => {
      const visibleStats = electronPresentationStats(latestStats);
      scheduleMacWidgetSnapshot(visibleStats, captureMacWidgetProducerOwner());
    },
    logger: (message) => console.warn(message)
  });
  macWidgetDemand.start();
  return macWidgetDemand;
}

function captureMacWidgetWork({ stats, owner }) {
  const widget = macWidgetConfiguration();
  if (!widget) return null;
  // No Widget on screen means no WidgetKit render loop is asking for data, so
  // the whole snapshot pipeline (history resolution, serialization, fsync and
  // the reload helper spawn) can be skipped. Only a confirmed missing or stale
  // demand marker closes this gate; an unarmed state must not starve someone
  // who does have a Widget.
  if (macWidgetDemand && !macWidgetDemand.isInstalled()) return null;
  const resolverConfig = Object.freeze({ ...historyResolverOptions() });
  const sourceKey = macWidgetHistorySourceKey(resolverConfig);
  return {
    // The snapshot has no settings of its own, so the user's renames go with the rows.
    stats: stats?.limits?.providers
      ? { ...stats, limits: { ...stats.limits, providers: withAccountDisplayNames(stats.limits.providers, settings) } }
      : stats,
    owner: Object.freeze({
      epoch: owner.epoch,
      sourceKey
    }),
    resolverConfig,
    historyCachePath: completeHistorySource(resolverConfig) === 'remote'
      ? macWidgetHistoryCachePath(app.getPath('userData'), sourceKey)
      : null,
    activeCodexAccount: macWidgetActiveCodexAccount(),
    presentation: macWidgetPresentation(),
    modelAliases: Object.freeze(normalizeModelAliases(settings?.modelAliases)),
    modelAliasGrouping: normalizeModelAliasGrouping(settings?.modelAliasGrouping),
    snapshotPath: widget.snapshotPath,
    widgetKind: widget.widgetKind
  };
}

function ensureMacWidgetSnapshotController() {
  if (!macWidgetRuntimeSupported()) return null;
  if (macWidgetSnapshotController) return macWidgetSnapshotController;
  macWidgetSnapshotController = createMacWidgetSnapshotController({
    startPaused: !macWidgetPublicationReady,
    captureWork: captureMacWidgetWork,
    resolveHistory: (work) => resolveMacWidgetHistory({
      generation: work.owner.epoch,
      sourceKey: work.owner.sourceKey,
      revision: work.stats?.historyRevision,
      fetchHistory: () => resolveCompleteHistory(work.resolverConfig),
      ...(work.historyCachePath ? {
        loadCachedHistory: () => readMacWidgetHistoryCache(
          work.historyCachePath,
          work.owner.sourceKey,
          { logger: (message) => console.warn(message) }
        ),
        saveCachedHistory: (history) => writeMacWidgetHistoryCache(
          work.historyCachePath,
          work.owner.sourceKey,
          history,
          { logger: (message) => console.warn(message) }
        )
      } : {}),
      minIntervalMs: completeHistorySource(work.resolverConfig) === 'remote' ? undefined : 0,
      logger: (message) => console.warn(message)
    }),
    prepareSnapshot: (work, history) => prepareMacWidgetSnapshotUpdate(work.stats, {
      snapshotPath: work.snapshotPath,
      snapshotOptions: {
        activeCodexAccount: work.activeCodexAccount,
        presentation: work.presentation,
        history: projectModelAliasHistory(history, work.modelAliases, { grouping: work.modelAliasGrouping })
      },
      logger: (message) => console.warn(message)
    }),
    commitSnapshot: (prepared, options) => commitMacWidgetSnapshot(prepared, {
      isCurrent: options.isCurrent,
      logger: (message) => console.warn(message)
    }),
    syncSnapshot: (_work, committed, prepared) => syncMacWidgetSnapshotDirectory({
      ...committed,
      fs: prepared?.fs
    }),
    discardSnapshot: discardMacWidgetSnapshot,
    reloadSnapshot: (work, options) => requestMacWidgetReload({
      widgetKind: work.widgetKind,
      isCurrent: options.isCurrent,
      runtimeSupported: macWidgetRuntimeSupported(),
      logger: (message) => console.warn(message)
    }),
    logger: (message) => console.warn(message)
  });
  return macWidgetSnapshotController;
}

function captureMacWidgetProducerOwner() {
  return ensureMacWidgetSnapshotController()?.captureProducerOwner() || null;
}

function advanceMacWidgetProducerAndSourceEpoch() {
  ensureMacWidgetSnapshotController()?.advanceProducerAndSourceEpoch();
}

function advanceMacWidgetSourceEpoch() {
  ensureMacWidgetSnapshotController()?.advanceSourceEpoch();
}

function refreshMacWidgetHistorySource() {
  advanceMacWidgetSourceEpoch();
  const visibleStats = electronPresentationStats(latestStats);
  scheduleMacWidgetSnapshot(visibleStats, captureMacWidgetProducerOwner());
}

function scheduleMacWidgetSnapshot(stats, producerOwner) {
  if (!macWidgetRuntimeSupported() || !stats) return false;
  return ensureMacWidgetSnapshotController()?.enqueue({ stats, producerOwner }) || false;
}

function publishLocalSessionActivity(patch) {
  if (!lastCollectedDevice || !ownsUsageRuntime()) return;
  const previousDevice = lastCollectedDevice;
  lastCollectedDevice = projectLocalActivity(lastCollectedDevice, patch);
  if (localDevice) localDevice = localDevice === previousDevice ? lastCollectedDevice : applyActivityPatch(localDevice, patch);
  if (!latestStatsMatchCurrentSource()) return;
  const previous = latestStats;
  latestStats = projectLocalActivity(previous, patch);
  const localSnapshot = snapshotLocalDevices.get(previous);
  if (localSnapshot) snapshotLocalDevices.set(latestStats, {
    ...localSnapshot, localDevice: applyActivityPatch(localSnapshot.localDevice, patch)
  });
  if (localStats === previous) localStats = latestStats;
  const snapshot = rendererSnapshots.updateActivity(previous, latestStats);
  edgeDockManualStats = null;
  // Only activity metadata crosses IPC. Accounting freshness, sync uploads,
  // exports, History and rate samples remain on the usage publication lane.
  const displayPatch = localActivityPatch(latestStats);
  const visiblePatch = settings.sessionTitlesEnabled === false
    ? { ...displayPatch, nativeSessions: Object.fromEntries(Object.entries(displayPatch.nativeSessions)
        .map(([name, sessions]) => [name, withoutSessionTitles(sessions)])) }
    : displayPatch;
  presentationCache.updateActivity(previous, latestStats, (stats) => applyActivityPatch(stats, visiblePatch));
  const activityStats = electronPresentationStats(latestStats);
  pluginRuntime?.publishStats(activityStats, latestStats);
  updateEdgeDockCells(activityStats);
  sendPush({ event: 'session-activity', data: { patch: visiblePatch, snapshot } });
}

function latestStatsMatchCurrentSource() {
  return latestStats && latestStatsSource?.generation === hubModeGeneration
    && latestStatsSource.identity === currentHubStatsIdentity();
}

// Two options, both for the cold-start seed and neither for live stats.
// `skipExport` keeps a republished snapshot from spending the auto-export
// interval that this run's first real scan needs. `deferToRenderer` waits for
// the renderer to finish loading, and is deliberately not the default: a live
// push that lands mid-load is already covered by the refreshStats() the renderer
// runs on init, so deferring every one of them would only queue a listener per
// frame against a slow load and then replay a burst of superseded stats.
function rendererHiddenStatsNeeded() {
  return rendererNeedsStatsWhileHidden({
    trayContent: settings?.trayContent,
    showTrayIcon: settings?.showTrayIcon !== false,
    floatingBubbleEnabled: settings?.floatingBubbleEnabled === true,
    floatingBubbleCollapsed: floatingBubbleState.collapsed === true
  });
}

function mainWindowStatsPushWanted() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) return true;
  return rendererHiddenStatsNeeded();
}

function sendPush(payload, options = {}) {
  const previousHistoryRevision = statsHistoryRevision(latestStats);
  // A tray-only launch can receive the anchor before it has a renderer.
  const deferred = options.deferToRenderer === true && mainWindow != null && !mainWindow.isDestroyed();
  const widget = !deferred && mainWindowStatsPushWanted();
  const dashboard = dashboardStatsPushWanted();
  // Small status and activity messages also reach a hidden widget.
  let delivery = { widget: payload, dashboard: dashboard ? payload : null, fingerprint: null };
  if (payload?.data?.stats) {
    payload.data.stats = injectLocalDeviceStatus(payload.data.stats);
    latestStats = payload.data.stats;
    latestStatsSource = { generation: hubModeGeneration, identity: currentHubStatsIdentity() };
    // Reusing a Hub snapshot cannot supersede a pending fresh read.
    const localOverlay = settings?.hubMode === 'client' && payload.data.reason === 'local';
    if (!options.cachedHubStats && !localOverlay) {
      statsPushRevision += 1;
      statsPushSource = latestStatsSource;
    }
    edgeDockManualStats = null;
    getSyncContentRuntime().notifyStats(latestStats, { cached: options.cachedHubStats, localOverlay });
    getAccountPresentationSync().notifyStats(latestStats);
    const visibleStats = electronPresentationStats(latestStats);
    // Plugin quota readings are desktop-local; the history store is local tool
    // state. Built-in rows keep their Hub identity scope, while plugin rows use
    // one stable desktop scope so switching Hub sources does not split them.
    const pluginSnapshot = typeof pluginRuntime === 'undefined' ? null : pluginRuntime?.limitsSnapshot?.();
    const pluginModules = pluginSnapshot?.modules || [];
    const pluginIds = new Set(pluginModules.map(entry => entry.id));
    const pluginRows = (pluginSnapshot?.providers || []).filter(row => pluginIds.has(row.provider));
    if (pluginRows.length) {
      getLimitsHistoryStore().record(currentHubStatsIdentity(), {
        ...visibleStats.limits,
        providers: (visibleStats.limits?.providers || []).filter(row => !pluginIds.has(row.provider)),
      });
      getLimitsHistoryStore().record('plugin|desktop', { ...visibleStats.limits,
        ...(pluginSnapshot?.refreshMs ? { refreshMs: pluginSnapshot.refreshMs } : {}), providers: pluginRows });
    } else {
      getLimitsHistoryStore().record(currentHubStatsIdentity(), visibleStats.limits);
    }
    limitsHistoryController?.refresh();
    migrateCodexAdditionalLimits(visibleStats);
    delivery = prepareStatsPush({
      payload, visibleStats, snapshots: rendererSnapshots,
      previous: lastRendererStatsFingerprint, widget, dashboard, deferred
    });
    scheduleMacWidgetSnapshot(visibleStats, options.widgetProducerOwner);
    pluginRuntime?.publishStats(visibleStats, latestStats);
    if (!options.cachedHubStats) leaderboard?.usageChanged();
    updateEdgeDockCells(visibleStats, { accounting: true });
    syncCodexPresentationActiveAccount();
    updateTrayDisplay();
    if (!options.skipExport && settings.exportAutoEnabled && settings.exportDir && Date.now() - lastExportAt >= exportIntervalMs()) {
      lastExportAt = Date.now();
      writeExportTo(settings.exportDir, completeLocalSyncStats(payload.data.stats).periods, { skipUnchanged: true })
        .catch((err) => console.warn(`[export] auto-export failed: ${err.message}`));
    }
  }
  if (deferred) {
    // Only while it is still the newest thing published. A slow load can outlast
    // the first real collection, and delivering the queued snapshot then would
    // walk the numbers backwards until the next push.
    const seed = payload.data.stats;
    // A queued seed can be dropped or overtaken before did-finish-load.
    // Until it is sent, a live frame must stand on its own.
    lastRendererStatsFingerprint = null;
    sendMainWindowEvent('stats:push', delivery.widget, () => latestStats === seed && latestStatsMatchCurrentSource(), () => {
      lastRendererStatsFingerprint = delivery.fingerprint;
    });
  } else {
    deliverStatsPush(delivery);
  }
  if (payload?.data?.stats) {
    const nextHistoryRevision = statsHistoryRevision(payload.data.stats);
    if (nextHistoryRevision !== previousHistoryRevision && dashboardWindow && !dashboardWindow.isDestroyed()) {
      try { dashboardWindow.webContents.send('dashboard:historyChanged'); } catch (_) {}
    }
    maybeAdoptSharedSubscriptionRevision(payload.data.stats);
    if (typeof pushOnboardingDiscovery === 'function') {
      pushOnboardingDiscovery(payload.data.stats, payload.data.reason);
    }
  }
}

function deliverStatsPush({ widget, dashboard, fingerprint }) {
  let delivered = false;
  if (widget && mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('stats:push', widget);
      if (fingerprint) lastRendererStatsFingerprint = fingerprint;
      delivered = true;
    } catch (_) {
      lastRendererStatsFingerprint = null;
    }
  }
  if (dashboard && dashboardWindow && !dashboardWindow.isDestroyed()) {
    try {
      dashboardWindow.webContents.send('stats:push', dashboard);
      delivered = true;
    } catch (_) {}
  }
  return delivered;
}

function dashboardStatsPushWanted() {
  return Boolean(dashboardWindow
    && dashboardWindowReady
    && !dashboardWindow.isDestroyed()
    && dashboardWindow.isVisible()
    && !dashboardWindow.isMinimized());
}

function statsHistoryRevision(stats) {
  const revision = String(stats?.historyRevision || '').trim();
  if (revision) return revision;
  // Compatibility with an older remote hub that has not shipped revisions yet.
  return JSON.stringify(stats?.historyPreview || null);
}

let rateCache = null;            // { rates, date, source, fetchedAt }
let effectiveRates = null;       // { CODE: number }
let rateRefreshTimer = null;

function exchangeRateCachePath() {
  return path.join(app.getPath('userData'), 'exchange-rates.json');
}

function readRateCache() {
  try { return JSON.parse(fs.readFileSync(exchangeRateCachePath(), 'utf8')); }
  catch (_) { return null; }
}

function writeRateCache(data) {
  try { fs.writeFileSync(exchangeRateCachePath(), JSON.stringify(data)); }
  catch (_) {}
}

function applyEffectiveRates() {
  const next = resolveEffectiveRates(rateCache?.rates || {}, settings?.currencyRates || {});
  const changed = CURRENCY_CODES.some(code => effectiveRates?.[code] !== next[code]);
  effectiveRates = next;
  configureRates(effectiveRates);          // main process's own currency module
  if (changed) pluginRuntime?.refreshBusinessData();
  return effectiveRates;
}

async function refreshExchangeRates({ force = false } = {}) {
  if (rateCache === null) rateCache = readRateCache();
  if (force || isCacheStale(rateCache)) {
    try {
      const result = await fetchRates();
      rateCache = { rates: result.rates, date: result.date, source: result.source, fetchedAt: Date.now() };
      writeRateCache(rateCache);
    } catch (_) { /* silent: keep last cache / built-in defaults */ }
  }
  applyEffectiveRates();
  updateTrayDisplay();
  if (settings?.discordRpcEnabled && latestStats) updateDiscordRpcDisplay(latestStats);
  pushSettingsToRenderer();
}

function compactTokenDisplayOptions() {
  return {
    compactTokenUnits: settings?.compactTokenUnits,
    locale: trayMenuLocale()
  };
}

function updateDiscordRpcDisplay(stats) {
  updateDiscordRpc(stats, settings?.currency, compactTokenDisplayOptions());
}

function refreshTrayContextMenu() {
  if (!tray || tray.isDestroyed()) return;
  if (typeof tray.refreshContextMenu === 'function') tray.refreshContextMenu();
}

function desktopQuotaStats(stats) {
  const projected = require('./plugins/limitsPresentation').projectPluginLimits(stats, pluginRuntime?.limitsSnapshot());
  if (!projected?.limits) return projected;
  const slotLists = Object.fromEntries(LIMIT_PROVIDER_REGISTRY
    .filter(entry => entry.accountSlots)
    .map(entry => [entry.id, accountSlotService?.list(entry.id).accounts || []]));
  return { ...projected, limits: { ...projected.limits,
    providers: applyAccountOrder(projected.limits.providers || [], slotLists, settings.deviceId, settings.limitAccountPresentation, settings.maskLimitAccountEmails === true) } };
}

function syncPluginQuotaSurfaceDemand() {
  if (!pluginRuntime) return;
  const trayNeeds = settings?.showTrayIcon !== false && (['limitsAllSessions', 'bars', 'barsSession', 'barsWeekly', 'barsAllSessions'].includes(settings?.trayContent)
    || (settings?.trayContent === 'custom' && trayLayoutApi.usesLimits(settings?.trayCustomLayout)));
  const dockNeeds = edgeDockController?.limitsVisible?.() && (settings.edgeDockItems === null || (settings.edgeDockItems || []).some(item => item.type === 'limit'));
  const notch = notchController?.quotaVisibility?.();
  const summaryMode = notchSummaryMode(settings);
  const notchNeeds = notch?.panel || (notch?.summary && (summaryMode === 'auto'
    || (['tray', 'custom'].includes(summaryMode) && trayLayoutApi.usesLimits(notchSummaryLayout(settings)))));
  pluginRuntime.demandLimits(Boolean(settings?.limitsEnabled !== false && (trayNeeds || dockNeeds || notchNeeds)), 'desktop.native');
}

let pluginQuotaRepaintPending = false;
function pluginQuotaChanged() {
  if (pluginQuotaRepaintPending) return;
  pluginQuotaRepaintPending = true;
  setImmediate(() => {
    pluginQuotaRepaintPending = false;
    syncPluginQuotaSurfaceDemand();
    repaintDockSurfaces();
    updateTrayDisplay();
    if (latestStats) {
      const limits = electronPresentationStats(latestStats).limits;
      const snapshot = typeof pluginRuntime === 'undefined' ? null : pluginRuntime?.limitsSnapshot?.();
      const modules = snapshot?.modules || [];
      const ids = new Set(modules.map(entry => entry.id));
      const pluginRows = (snapshot?.providers || []).filter(row => ids.has(row.provider));
      if (pluginRows.length) {
        void getLimitsHistoryStore().record('plugin|desktop', { ...limits,
          ...(snapshot?.refreshMs ? { refreshMs: snapshot.refreshMs } : {}), providers: pluginRows });
      }
      // Refresh even when the last plugin row disappeared: the controller
      // re-reads the row and closes an open card when the payload is null.
      limitsHistoryController?.refresh();
    }
  });
}

function updateTrayDisplay({ wakeRenderer = true } = {}) {
  if (!tray || tray.isDestroyed()) return;
  // A tray menu can switch to a live bitmap while the main renderer is asleep.
  if (mainWindowHibernated && settings?.trayMode && !quitRequested && rendererHiddenStatsNeeded()) {
    const cached = cachedTrayLayoutIcon();
    if (cached) providerTrayIcons.custom = cached;
    else if (wakeRenderer && !screenUiSuspended) createWindow(undefined, { popoverReveal: { requested: false } });
  }
  // Keep the exported D-Bus menu in sync (radio checks, refresh state, Codex
  // accounts) — see the Linux note in createTray().
  refreshTrayContextMenu();
  syncPluginQuotaSurfaceDemand();
  const visibleStats = desktopQuotaStats(electronPresentationStats(latestStats));
  const mode = settings?.trayContent || 'tokens';
  const currency = normalizeCurrency(settings?.currency);
  const compactOptions = compactTokenDisplayOptions();
  const limitText = formatTrayText(visibleStats, mode, currency, {
    limitProviderOrder: settings?.limitProviderOrder,
    limitProviders: settings?.limitProviders,
    showLimitUsed: settings?.showLimitUsed,
    ...compactOptions
  });
  const barsImageMode = isBarsTrayIconMode(mode) && !limitText && providerTrayIcons[mode];
  // A renderer-generated icon is cached in the main process. Only reuse it
  // while the current stats still have quota text; otherwise it can outlive
  // the provider data that generated it.
  const trayImageMode = (mode === 'limitsAllSessions' && Boolean(limitText) || mode === 'liveTokenRate')
    && providerTrayIcons[mode];
  const customImageMode = mode === 'custom' && providerTrayIcons.custom;
  const text = trayImageMode || customImageMode ? '' : limitText;
  // Icon: rendered bars image in bar modes, otherwise the app icon.
  let icon = null;
  if (barsImageMode || trayImageMode || customImageMode) {
    icon = providerTrayIcons[mode];
  } else {
    const usageIconId = pickUsageTrayIconId(visibleStats, mode, Object.keys(providerTrayIcons));
    if (usageIconId) icon = providerTrayIcons[usageIconId];
  }
  icon ||= getDefaultTrayIcon();
  if (process.platform === 'darwin') {
    const previous = appliedMacTrayAppearance.get(tray);
    if (previous && previous.text === text && previous.icon === icon) return;
    if (previous?.text !== text) tray.setTitle(text);
    if (!previous) tray.setToolTip('');
    if (!previous || previous.icon !== icon) tray.setImage(icon);
    appliedMacTrayAppearance.set(tray, { text, icon });
    return;
  }
  if (trayShowsTitle(process.platform)) tray.setTitle(text);
  tray.setToolTip('');
  tray.setImage(icon);
}

const appliedMacTrayAppearance = new WeakMap();

function recordDiagnosticEvent(event) {
  diagnosticJournal.record({
    ...event,
    modeAtEvent: settings?.hubMode || 'local'
  });
}

function sendStatus(connected, extra) {
  const previous = streamConnected;
  streamConnected = Boolean(connected);
  streamFailure = streamConnected ? null : ((extra && extra.reason) ? { reason: extra.reason, detail: extra.detail ?? null } : streamFailure);
  if (mode === 'sync' && settings?.hubMode !== 'icloud') {
    if (streamConnected && !previous) {
      recordDiagnosticEvent({ subsystem: 'stream', code: 'stream-reconnected' });
    } else if (!streamConnected && (previous || extra?.reason)) {
      recordDiagnosticEvent({
        subsystem: 'stream',
        code: 'stream-disconnected',
        detailCode: diagnosticStreamDetailCode(extra || streamFailure || {})
      });
    }
  }
  // Hub events received before this status still have to reach the renderer
  // ahead of it: a batched remote reason arriving after a disconnect would mark
  // the stream connected again.
  syncStatsPublication.flush();
  sendPush({ event: 'status', data: { connected: streamConnected, mode, ...(extra || {}) } });
}

// `options` is forwarded verbatim to the runtime; the quit path passes
// `skipCloseWatchers` (see stopAll).
function stopLocalCollector(options = {}) {
  usageRuntimeReconciler.cancel();
  usageRuntimeReconciler.setActiveKey(null);
  if (deviceRuntimeHandle) { try { deviceRuntimeHandle.stop(options); } catch (_) {} }
  deviceRuntimeHandle = null;
  // A stopped runtime's probes finish unobserved.
  clearSettingsLimitState();
  localDevice = null;
  localStats = null;
  anchorSeedDevice = null;
}

// Show the last full scan's totals while the first one of this run is still
// going, instead of zeros for the tens of seconds it takes. deviceRecordFromAnchor
// owns the trust rules; anything it rejects leaves the renderer on its normal
// wait-for-real-data path.
function primeLocalStatsFromAnchor(usageOptions, widgetProducerOwner) {
  // Cold start only. startMode() re-enters here on structural settings changes
  // as well, and there the numbers already collected are newer than any anchor.
  if (lastCollectedDevice) return;
  const deviceRecord = deviceRecordFromAnchor(
    readJson(path.join(sharedDataDir(), 'collector-anchor.json'), null),
    {
      envelope: electronDeviceEnvelope(),
      clients: usageOptions.clients,
      allTimeSince: usageOptions.allTimeSince,
      projectsEnabled: usageOptions.projectsEnabled,
      customScanPaths: usageOptions.customScanPaths,
      wslScanEnabled: usageOptions.wslScanEnabled,
      nativeRangesEnabled: usageOptions.nativeRangesEnabled,
      weekStartsOn: usageOptions.weekStartsOn,
      codexDotsVisible: usageOptions.codexDotsVisible,
      wslSupported: process.platform === 'win32',
      historyEnabled: usageOptions.historyEnabled,
      dailyHistoryArchiveEnabled: usageOptions.dailyHistoryArchiveEnabled,
      hostname: os.hostname(),
      platform: `${process.platform}-${process.arch}`
    }
  );
  if (!deviceRecord) return;
  // The anchor holds raw collector output, while everything the renderer is ever
  // shown has been through the archives first. Project the same way or the seed
  // reads low for anyone with an un-tracked client or retained sessions, and then
  // jumps when the first scan lands. Read-only on purpose: the capture step
  // records a fresh observation, and an anchor from hours ago is not one.
  let visible;
  try {
    visible = usageTransform.project(
      deviceRecord,
      settings?.sessionUsageArchiveEnabled === false ? null : usageTransform.ensureLoaded(),
      sessionUsageArchiveDate(deviceRecord)
    );
  } catch (error) {
    sendStatus(false, { reason: `session-archive:${error.message}` });
    return;
  }
  anchorSeedDevice = visible;
  localDevice = visible;
  localStats = coldLocalStats(visible);
  // Through the normal publisher, not straight to the renderer: the tray reads
  // what sendPush sets, and in tray mode the window is hidden, so a seed that
  // only reached the renderer would leave the one visible surface on zero.
  // This one waits for the renderer: it is the only stats push whose whole point
  // is to be on screen before the first scan, so it cannot be left to the
  // refreshStats() that covers the rest. It must also not spend the export
  // interval this run's first live scan needs on a snapshot it is republishing.
  sendPush({
    event: 'stats',
    data: { type: 'stats', reason: 'anchor', stats: localStats, at: deviceRecord.receivedAt }
  }, { skipExport: true, deferToRenderer: true, widgetProducerOwner });
}

const LOCAL_USAGE_WINDOWS = ['today', 'month', 'allTime'];

function coldLocalStats(device) {
  const now = Date.now();
  const stats = withHistoryPreview(aggregateDevices([device], 0, now), [device]);
  stats.nativeRangesPending = true;
  // A window neither the scan nor a still-current seed has filled aggregates to
  // zero; the widget shows it as not yet known instead of as no usage.
  stats.pendingPeriods = LOCAL_USAGE_WINDOWS.filter((period) => device[period] == null || isPeriodExpired(device, period, now));
  return attachLocalNativeRanges(stats, device);
}

// The first scan holds its record back until all-time is in, which on a long
// history is minutes after Today was ready. Show each window as it lands, over
// the seed's last known values when there is one. Display only: nothing here is
// exported, because a record missing windows reads as zero wherever it lands.
function publishColdPreview(preview, reason, widgetProducerOwner) {
  if (lastCollectedDevice) return;
  const device = seedWithColdPreview(anchorSeedDevice || preview, preview);
  localDevice = device;
  localStats = coldLocalStats(device);
  sendPush({
    event: 'stats',
    data: { type: 'stats', reason, stats: localStats, at: new Date().toISOString() }
  }, { skipExport: true, widgetProducerOwner });
}

function startLocalCollector() {
  stopLocalCollector();
  const widgetProducerOwner = captureMacWidgetProducerOwner();
  mode = 'local';
  sendStatus(false, { reason: 'collecting' });
  // One config object for both, so the fingerprint the seed validates against
  // cannot drift from the one the collector will compute.
  const usageOptions = electronUsageConfig('collector');
  primeLocalStatsFromAnchor(usageOptions, widgetProducerOwner);
  const runtime = createDesktopDeviceRuntime(usageOptions, {
    progressive: true,
    readOnlyPeriods: true,
    onColdPreview: (preview, meta) => publishColdPreview(preview, meta.reason, widgetProducerOwner),
    onRecord: (summary, meta) => {
      anchorSeedDevice = null;
      seedInitialLimitProviders(summary);
      const reason = meta.reason;
      const record = { ...summary, receivedAt: new Date().toISOString() };
      localDevice = record;
      lastCollectedDevice = record;
      // A late pull must use the device and history policy of this publication.
      const historyEnabled = settings.historyEnabled !== false;
      localStats = composeLocalOnlySummary(record, (stats) => {
        withHistoryPreview(stats, [record], historyEnabled);
        attachLocalNativeViews(stats, record);
        return attachLocalNativeRanges(stats, record);
      });
      updateDiscordRpcDisplay(localStats);
      sendPush({ event: 'stats', data: { type: 'stats', reason, stats: localStats, at: new Date().toISOString() } }, { widgetProducerOwner });
      sendStatus(true, { reason });
    },
    onError: (error, reason) => sendStatus(false, { reason: `${reason}:${error.message}` })
  });
  activateDeviceRuntime(runtime, usageOptions);
}

function scheduleStreamRetry(delayMs = 3000) {
  if (sseRetryTimer) return;
  sseRetryTimer = setTimeout(() => { sseRetryTimer = null; startStatsStream(); }, delayMs);
}

function stopStatsStream() {
  if (sseAbortController) { try { sseAbortController.abort(); } catch (_) {} }
  sseAbortController = null;
  if (sseRetryTimer) { clearTimeout(sseRetryTimer); sseRetryTimer = null; }
}

async function startStatsStream(options = {}) {
  stopStatsStream();
  // Legacy History needs reconciliation after reconnect. Negotiated uploads
  // keep their independent baseline and recover through 409 if the Hub lost it.
  postSyncPayload.resetHistory({ preserveDelta: !options.resetSnapshot });
  const generation = hubModeGeneration;
  const widgetProducerOwner = captureMacWidgetProducerOwner();
  if (settings?.hubMode !== 'client') return;
  const cacheIdentity = currentHubStatsIdentity('client');
  if (options.resetSnapshot) {
    clearLatestHubStatsCache();
  }
  const { url: hubUrl, secret } = effectiveHubConfig();
  if (!hubUrl) return;
  mode = 'sync';
  const url = `${hubUrl.replace(/\/$/, '')}/api/stats/stream`;
  const controller = new AbortController();
  sseAbortController = controller;
  let activityTimer = null;
  let timedOut = false;
  // Hubs send a heartbeat every 30s. Bound both opening the request and waiting
  // for bytes, since a half-open connection may never report an error or EOF.
  function armActivityTimeout(delayMs) {
    clearTimeout(activityTimer);
    activityTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, delayMs);
    activityTimer.unref?.();
  }
  controller.signal.addEventListener('abort', () => clearTimeout(activityTimer), { once: true });
  try {
    armActivityTimeout(15_000);
    const response = await fetchFromHub(url, {
      headers: {
        accept: 'text/event-stream',
        [HUB_STREAM_HEADER]: HUB_STREAM_VERSION,
        ...(secret ? { authorization: `Bearer ${secret}` } : {})
      },
      signal: controller.signal
    });
    if (controller !== sseAbortController || !hubModeRequestIsCurrent(generation, 'client', cacheIdentity)) return;
    controller.signal.throwIfAborted();
    if (!response.ok || !response.body) {
      sendStatus(false, classifyStreamFailure({ status: response.status }));
      scheduleStreamRetry();
      return;
    }
    armActivityTimeout(90_000);
    sendStatus(true);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const blocks = createSseBlockReader();
    const streamSnapshot = createStatsStreamReceiver();
    for (;;) {
      if (controller !== sseAbortController || !hubModeRequestIsCurrent(generation, 'client', cacheIdentity)) return;
      const { value, done } = await reader.read();
      if (controller !== sseAbortController || !hubModeRequestIsCurrent(generation, 'client', cacheIdentity)) return;
      controller.signal.throwIfAborted();
      if (done) break;
      // Count comments and partial frames too: large snapshots may span reads.
      if (value.byteLength) armActivityTimeout(90_000);
      for (const block of blocks.push(decoder.decode(value, { stream: true }))) {
        const parsed = parseSseBlock(block);
        if (parsed) {
          if (['snapshot', 'stats', 'freshness', 'delta'].includes(parsed.event)) {
            const refreshed = streamSnapshot.receive(parsed.event, parsed.data);
            if (!refreshed) continue;
            // Presentation overlays mutate root/device metadata. The delta base
            // belongs to the connection, so keep those containers private.
            const displayCache = { ...refreshed, devices: refreshed.devices.map(device => ({ ...device })) };
            setLatestHubStatsCache(displayCache, 'client', generation, cacheIdentity);
            requestSyncDisplayStats({ reason: parsed.data?.reason || 'ingest', at: parsed.data?.at, generation, widgetProducerOwner });
          } else {
            sendPush(parsed, { widgetProducerOwner });
          }
        }
      }
    }
    if (controller !== sseAbortController || !hubModeRequestIsCurrent(generation, 'client', cacheIdentity)) return;
    sendStatus(false, classifyStreamFailure({ eof: true }));
    scheduleStreamRetry();
  } catch (error) {
    if ((controller.signal.aborted && !timedOut) || controller !== sseAbortController
      || !hubModeRequestIsCurrent(generation, 'client', cacheIdentity)) return;
    sendStatus(false, classifyStreamFailure({ errorCode: timedOut ? 'ETIMEDOUT' : error?.cause?.code || error?.code, message: error?.message }));
    scheduleStreamRetry();
  } finally {
    clearTimeout(activityTimer);
    controller.abort();
  }
}

function showPopover(clickPoint = null, summon = false) {
  if (!tray || quitRequested || screenUiSuspended) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    applyMacActivationPolicy();
    createWindow(undefined, { popoverReveal: { requested: true, clickPoint, summon } });
    return;
  }
  if (mainWindowPopoverReveal) {
    mainWindowPopoverReveal.requested = true;
    if (clickPoint) mainWindowPopoverReveal.clickPoint = clickPoint;
    mainWindowPopoverReveal.summon ||= summon;
    return;
  }
  if (syncWindowsTrayHost({ requested: true, clickPoint, summon })) return;
  revealPopover(clickPoint, summon);
}

function syncWindowsTrayHost({ requested = false, clickPoint = null, summon = false } = {}) {
  if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed() || mainWindowPopoverReveal) return false;
  const trayMode = Boolean(settings?.trayMode);
  if (Boolean(mainWindowChrome.windowsTrayPopover) === trayMode) return false;
  const pending = { requested, clickPoint, summon };
  mainWindowPopoverReveal = pending;
  // A bubble expansion already queued for tray mode builds the right host.
  const replacement = mainWindowChrome.collapsedFloatingBubble ? mainWindowReplacementTask : replaceMainWindow();
  void replacement.then(() => {
    if (mainWindowPopoverReveal !== pending) return;
    mainWindowPopoverReveal = null;
    if (quitRequested || screenUiSuspended || !mainWindow || mainWindow.isDestroyed()) return;
    if (Boolean(settings?.trayMode) !== trayMode && syncWindowsTrayHost(pending)) return;
    if (!settings?.trayMode) {
      if (pending.requested && (!mainWindow.isVisible() || !mainWindow.isFocused())) focusMainWindowHost();
    } else if (pending.requested) revealPopover(pending.clickPoint, pending.summon);
    else scheduleMainWindowHibernate(mainWindow);
  });
  return true;
}

function revealPopover(clickPoint, summon) {
  cancelMainWindowHibernate();
  recentPopoverBlur = null;
  applyMacActivationPolicy();
  applyMacSpaceBehavior(true);
  applyWindowSettings();
  const size = intendedWindowBounds(mainWindow.getBounds());
  const target = popoverBounds(tray, size.width, size.height, { clickPoint });
  mainWindow.setBounds(target);
  suppressNextBlurHide = true;
  const showSyncAt = Date.now();
  mainWindow.show();
  scheduleMainWindowShowSync(showSyncAt);
  if (summon && mainWindow.isVisible()) sendMainWindowEvent('window:summoned');
  // The focus event itself may not fire a blur; the suppress flag covers the
  // case where macOS fires blur immediately after show because the click that
  // opened us still has the menu bar as the focused element.
  setTimeout(() => { suppressNextBlurHide = false; }, 250);
}

function hidePopover() {
  recentPopoverBlur = null;
  if (process.platform === 'win32' && mainWindowPopoverReveal) {
    mainWindowPopoverReveal.requested = false;
    mainWindowPopoverReveal.clickPoint = null;
    mainWindowPopoverReveal.summon = false;
  }
  const win = mainWindow;
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  pluginWindowActions.hide(win);
  // macOS can change visibility through hide() without emitting 'hide'.
  if (!win.isDestroyed() && !win.isVisible()) scheduleMainWindowHibernate(win);
}

function togglePopover(clickPoint = null, wasVisibleAtMouseDown = null, blurMatchedAtMouseDown = false, summon = false) {
  if (process.platform === 'win32' && mainWindowPopoverReveal?.requested) {
    // The host is still hidden, but the previous toggle already queued an open.
    return hidePopover();
  }
  const liveWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const action = popoverToggleAction({
    visible: liveWindow?.isVisible(),
    focused: liveWindow?.isFocused(),
    visibleAtMouseDown: wasVisibleAtMouseDown,
    blurMatchedAtMouseDown
  });
  recentPopoverBlur = null;
  if (action === 'hide') hidePopover();
  else showPopover(clickPoint, summon);
}

function focusExistingWindow() {
  if (quitRequested || screenUiSuspended) return;
  if (typeof onboardingController !== 'undefined' && onboardingController?.isOpen()) {
    onboardingController.open();
    return;
  }
  applyMacActivationPolicy({ mainWindowVisible: true });
  if (settings?.trayMode && (!mainWindow || mainWindow.isDestroyed() || mainWindowPopoverReveal)) {
    showPopover();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindowPopoverReveal) {
    if (process.platform === 'win32') mainWindowPopoverReveal.requested = true;
    return;
  }
  if (!settings?.trayMode && syncWindowsTrayHost({ requested: true })) return;
  focusMainWindowHost();
}

function focusMainWindowHost() {
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (settings?.trayMode) showPopover();
  else {
    applyMacSpaceBehavior(false);
    if (floatingBubbleState.collapsed) expandFloatingBubble();
    else {
      const showSyncAt = Date.now();
      mainWindow.show();
      scheduleMainWindowShowSync(showSyncAt);
      restoreWindowMaximized(mainWindow, settings);
    }
  }
}

function currentWindowToggleShortcutStatus() {
  return windowShortcutRegistration.status(settings?.windowToggleShortcut);
}

// The command carries identity only. Resolve at commit time, after any IPC
// awaits, and persist the host-declared palette and finite tokens together.
function preparePluginSkinSettings(patch, current, runtime) {
  if (Object.hasOwn(patch, 'pluginAuthorSkin')) throw new Error('author skin snapshots are host-owned');
  if (!Object.hasOwn(patch, 'pluginSkinRef')) return { patch, authorSkin: normalizePluginAuthorSkin(current.pluginAuthorSkin) };
  if (patch.pluginSkinRef === null && Object.keys(patch).every(key => ['pluginSkinRef', 'themeColors', 'themeBase', 'macGlassFollowSystem'].includes(key))) {
    const { pluginSkinRef: _reset, ...colors } = patch;
    return { patch: colors, authorSkin: null };
  }
  if (Object.keys(patch).length !== 1) throw new Error('plugin skin selection must be a standalone command');
  const skin = runtime?.resolveSkin(patch.pluginSkinRef);
  if (!skin) throw new Error('plugin skin is unavailable');
  const authorSkin = normalizePluginAuthorSkin({ ref: skin.ref, appearance: skin.appearance || {} });
  if (!authorSkin) throw new Error('invalid author skin');
  return prepareSkinSettings(current, { ...skin, appearance: authorSkin.appearance });
}

function assertPluginSkinRequest(event, patch) {
  if (Object.hasOwn(patch, 'pluginAuthorSkin')) throw new Error('author skin snapshots are host-owned');
  if (!Object.hasOwn(patch, 'pluginSkinRef')) return;
  if (Object.keys(patch).length !== 1 && !(patch.pluginSkinRef === null && Object.keys(patch).every(key => ['pluginSkinRef', 'themeColors', 'themeBase', 'macGlassFollowSystem'].includes(key)))) throw new Error('plugin skin selection must be a standalone command');
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
    || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('plugin skin selection requires the main window');
}

function settingsForRenderer() {
  const locale = trayMenuLocale();
  const claude = claudeAccountService();
  const effectiveSettings = typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings;
  return projectRendererSettings(effectiveSettings, {
    windowsAppliedBackdrop: windowsAppliedBackdrop(mainWindow),
    windowsBackdropFallback: windowsBackdropFallback(mainWindow),
    syncContentStatus: getSyncContentRuntime().status(),
    locale,
    calendarLocale: collectorCalendarLocale(),
    fontContext: windowsFontContext(locale),
    ...desktopSubscriptions.snapshot(),
    claudeManagedAccounts: claude.accounts(),
    codexManagedAccounts: codexAccountsForRenderer(),
    antigravityManagedAccounts: antigravityAccountsForRenderer(),
    workbuddyManagedAccounts: workbuddyAccountsForRenderer(),
    mimoManagedAccounts: mimoAccountsForRenderer(),
    claudeWebLegacyAccount: claude.legacyAccount(),
    claudeWebLoginStatuses: claude.loginStatuses(),
    effectiveRates,
    rateCache,
    windowToggleShortcutStatus: currentWindowToggleShortcutStatus()
  }, process.env);
}

// The tray sits in system-integrated UI (menubar / taskbar / panel), whose theme
// is independent of the app's own: Windows lets the system be dark while apps
// stay light, which is exactly the case a plain `shouldUseDarkColors` gets wrong.
// That dedicated property only exists on darwin and win32, so elsewhere the app
// theme is the closest signal available.
function systemDarkTrayUi() {
  try {
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const systemIntegrated = nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
      if (typeof systemIntegrated === 'boolean') return systemIntegrated;
    }
    return nativeTheme.shouldUseDarkColors === true;
  } catch (_) {
    return false;
  }
}

const WINDOWS_PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

function readWindowsSystemDarkUi() {
  return new Promise((resolve) => {
    try {
      require('node:child_process').execFile(
        'reg',
        ['query', WINDOWS_PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'],
        { windowsHide: true, timeout: 5000 },
        (error, stdout) => resolve(error ? null : parseWindowsSystemUsesLightTheme(stdout))
      );
    } catch (_) {
      resolve(null);
    }
  });
}

// The value the renderer last heard, so a settled reading can be told from a
// repeat of the one we already published.
let currentSystemDarkUi = null;

function currentSystemDarkTrayUi() {
  if (currentSystemDarkUi === null) currentSystemDarkUi = systemDarkTrayUi();
  return currentSystemDarkUi;
}

function pushSystemUiThemeToRenderer(dark) {
  const value = typeof dark === 'boolean' ? dark : currentSystemDarkTrayUi();
  currentSystemDarkUi = value;
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (mainWindowHibernated) {
      // The renderer is the only source of re-inked provider tray icons. Drop
      // the cached bitmaps so the next tray paint cannot keep the previous
      // theme's ink; the default icon stands in until the window wakes.
      for (const id of Object.keys(providerTrayIcons)) delete providerTrayIcons[id];
      defaultTrayIcon = null;
      updateTrayDisplay();
    }
    return;
  }
  try { mainWindow.webContents.send('theme:systemUi', { dark: value }); } catch (_) {}
}

// Windows cannot answer this at event time — see watchSystemDarkUi in tray.js
// for what was measured. Everywhere else the event already carries the truth.
let systemUiThemeRevision = 0;

async function pushSystemUiThemeAfterChange() {
  if (process.platform !== 'win32') {
    pushSystemUiThemeToRenderer(systemDarkTrayUi());
    return;
  }
  const revision = ++systemUiThemeRevision;
  await watchSystemDarkUi({
    read: readWindowsSystemDarkUi,
    wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    isCurrent: () => revision === systemUiThemeRevision,
    held: currentSystemDarkTrayUi(),
    publish: (dark) => pushSystemUiThemeToRenderer(dark)
  });
}

let systemMonitor = null;
function syncSystemBinding() {
  if (settings.systemMonitorEnabled !== true) {
    if (!systemMonitor) return;
    if (dashboardWindow?.pendingSystemMetric) dashboardWindow.pendingSystemMetric = null;
    systemMonitor.close();
    systemMonitor = null;
    return;
  }
  if (systemMonitor) return systemMonitor.syncBinding();
  systemMonitor = require('./systemMonitor/register.mts').registerSystemMonitor({
    settings: () => settings, save: () => saveSettings(), hub: () => effectiveHubConfig(),
    device: () => settings.deviceId || defaultDeviceId(), transport: fetchFromHub,
    fleetStats: () => edgeDockHasCurrentManualStats() || latestStatsMatchCurrentSource()
      ? electronPresentationStats(edgeDockStats()) : null
  }, require('electron'));
}

function pushSettingsToRenderer() {
  syncSystemBinding();
  const payload = settingsForRenderer();
  limitsHistoryController?.refresh();
  syncDockSurfaces(payload);
  // History has its own payload, so repainting the Dock does not update the
  // cached history windows when their display settings change.
  edgeDockController?.notifyHistoryChanged();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('settings:push', payload); } catch (_) {}
  }
  // The trends dashboard is a separate renderer with its own currency module
  // instance; it must receive effective-rate updates too, otherwise an
  // already-open dashboard keeps showing the previous rate after an auto
  // refresh or manual override until it is reopened.
  if (dashboardWindow && !dashboardWindow.isDestroyed()) {
    try { dashboardWindow.webContents.send('settings:push', payload); } catch (_) {}
  }
}

let edgeDockController = null;
let notchController = null;
let dockAppearancePreview = null;

function dockAppearanceSettings() {
  const base = typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings;
  return dockAppearancePreview ? { ...base, ...dockAppearancePreview } : base;
}

function previewDockAppearance(patch) {
  const preview = dockAppearancePreviewPatch(patch);
  if (Object.keys(preview).length === 0) return;
  // A range input previews before its change event commits the preference.
  // Share glass controls with the floating surfaces, keeping their own styles
  // and saved settings intact until the ordinary settings sync replaces it.
  dockAppearancePreview = { ...dockAppearancePreview, ...preview };
  for (const controller of [edgeDockController, notchController]) {
    if (controller?.isRunning()) controller.setAppearance(dockAppearancePreview, { preview: true });
  }
}

let notchRateTimer = null;
const notchRateTrackers = new Map();

function notchDataFor(visibleStats, cells, buildCells) {
  clearTimeout(notchRateTimer);
  notchRateTimer = null;
  if (settings.notchSummaryEnabled === false) {
    notchRateTrackers.clear();
    return buildNotchData(visibleStats, cells, settings);
  }
  // Only an explicit tray or custom layout can request a rate.
  const rateItems = ['tray', 'custom'].includes(notchSummaryMode(settings)) ? trayLayoutApi.liveTokenRateItems(notchSummaryLayout(settings)) : [];
  const liveTokenRates = {};
  let nextExpiry = 0;
  const scopes = new Set(rateItems.map((item) => item.rateScope));
  for (const scope of notchRateTrackers.keys()) {
    if (!scopes.has(scope)) notchRateTrackers.delete(scope);
  }
  for (const scope of scopes) {
    const selection = tokenRateApi.selectLiveTokenRatePeriods(visibleStats, settings.deviceId, settings.hubMode, scope);
    const context = [mode, settings.hubMode, settings.hubUrl, settings.deviceId, selection.source].join('|');
    let held = notchRateTrackers.get(scope);
    if (!held || held.context !== context) {
      held = { context, tracker: tokenRateApi.createLiveTokenRateGroupTracker({ now: Date.now }) };
      held.tracker.reset(selection.entries);
      notchRateTrackers.set(scope, held);
    } else held.tracker.observe(selection.entries);
    liveTokenRates[scope] = held.tracker.getSample();
    const expiry = held.tracker.nextExpiryAt();
    if (expiry && (!nextExpiry || expiry < nextExpiry)) nextExpiry = expiry;
  }
  if (nextExpiry && notchController?.isRunning()) {
    notchRateTimer = setTimeout(() => {
      notchRateTimer = null;
      repaintDockSurfaces();
    }, Math.max(1000, nextExpiry - Date.now() + 20));
  }
  const accountSwitch = accountSwitchCellOptions();
  return buildNotchData(visibleStats, cells, settings, {
    ...compactTokenDisplayOptions(), currency: normalizeCurrency(settings.currency), liveTokenRates, buildCells,
    activeAccountKeys: { codex: accountSwitch.codexManagedAccounts.find((account) => account.id === accountSwitch.activeCodexAccountId)?.accountKey,
      antigravity: trayLayoutApi.activeKeyWithQuota(visibleStats, 'antigravity', accountSwitch.antigravityCli?.activeAccountKey) },
    cellOptions: { ...accountSwitch, localDeviceId: settings.deviceId, syncActive: syncProvenanceActive() }
  });
}

function toggleDockRateMode() {
  settings.tokenRateMode = settings.tokenRateMode === 'burn' ? 'speed' : 'burn';
  saveSettings();
  pushSettingsToRenderer();
}

let notchBlurMasks = null;

function ensureNotchController() {
  if (notchController) return notchController;
  notchController = createNotchController({
    BrowserWindow, ipcMain, screen, platform: process.platform,
    rendererDir: path.join(__dirname, 'renderer'),
    preloadPath: path.join(__dirname, 'notch', 'preload.js'),
    getSettings: () => dockAppearanceSettings(),
    onCapabilitiesChanged: (value) => sendMainWindowEvent('topNotch:capabilities', value, () => notchController?.getCapabilities() === value),
    nativeGlass: () => nativeBlurEnabled(dockAppearanceSettings()),
    getSystemColorScheme: () => nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    liquidGlass: () => {
      const options = nativeMaterialOptions();
      return !options.reducedTransparency && Number.parseInt(os.release(), 10) >= 25
        ? { dark: options.dark, tintBackground: options.tintBackground } : null;
    },
    createGlass: (win) => createMacLiquidGlass(win, { shaped: true }),
    createNativeWave: (win) => createMacNotchWave(win),
    applyShapeMask: (win, commands, width, height, display) => {
      const { buffer, pixelWidth, pixelHeight } = rasterizeMask(toPolygons(commands), width, height, display?.scaleFactor || 2);
      return applyVibrancyMask(win, { buffer, pixelWidth, pixelHeight }, width, height);
    },
    prefersReducedMotion: () => motionPreferenceApi.shouldReduceMotion(settings?.reduceMotion, systemPreferences.getAnimationSettings?.().prefersReducedMotion === true),
    onToggleRateMode: toggleDockRateMode,
    canRefreshLimits: () => canRefreshEdgeDockStats(),
    onRefreshLimits: () => refreshStatsFromEdgeDock(),
    onWebSurfaceChanged: () => { pluginRuntime?.refreshSurfaces(); syncPluginQuotaSurfaceDemand(); },
    installNonActivatingInput: (win) => preventAppActivation(win),
    keepStationaryAcrossSpaces: (win) => keepStationaryAcrossSpaces(win),
    blurAvailable: () => nativeTheme.prefersReducedTransparency !== true,
    applyBlurMask: (win, mask, display) => {
      const scale = display?.scaleFactor || 2;
      const key = JSON.stringify([mask, scale]);
      if (notchBlurMasks?.key !== key) {
        const png = (options) => {
          const { buffer, pixelWidth, pixelHeight } = notchBlurMask({ ...mask, ...options });
          return nativeImage.createFromBitmap(buffer, { width: pixelWidth, height: pixelHeight }).toPNG();
        };
        // The blur mask is sampled per point; the visible fade is drawn at device scale.
        notchBlurMasks = { key, alphaPng: png({ scale, curve: NOTCH_BLUR_ALPHA }), blurPng: png({ scale: 1, curve: NOTCH_BLUR_STRENGTH }) };
      }
      return applyProgressiveBlur(win, { alphaPng: notchBlurMasks.alphaPng, blurPng: notchBlurMasks.blurPng,
        width: mask.width, height: mask.height, radius: NOTCH_BLUR_RADIUS });
    },
    primaryButtonDown: () => primaryButtonDown(process.platform),
    monitorScrollGesture: (onEvent, options) => monitorMacScrollGesture(onEvent, { ...options, logger: (message) => console.log(message) }),
    // An absent key is the system default, natural scrolling on.
    naturalScrolling: () => systemPreferences.getUserDefault?.('com.apple.swipescrolldirection', 'string') !== '0',
    performHaptic: (pattern, performanceTime) => performMacHaptic({ pattern, performanceTime }),
    isFullScreen: createFullScreenProbe({ platform: process.platform, screen, logger: (message) => console.log(message) }),
    onSwitchAccount: (provider, accountId) => switchAccountFromEdgeDock(provider, accountId),
    logger: (message) => console.log(message)
  });
  return notchController;
}

function canUseNotch() {
  const effectiveSettings = typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings;
  return process.platform === 'darwin' && effectiveSettings?.notchEnabled === true;
}

function syncNotch(rendererSettings, projection) {
  if (!canUseNotch()) {
    notchController?.stop();
    clearTimeout(notchRateTimer);
    notchRateTimer = null;
    notchRateTrackers.clear();
    return null;
  }
  const controller = ensureNotchController();
  controller.setAppearance(edgeDockAppearance(rendererSettings));
  controller.sync();
  const cells = projection ? pushNotchCells(projection) : undefined;
  return controller.isRunning() ? cells : null;
}

// The dock renderer is a floating surface outside the widget, so it gets an
// allowlisted appearance projection instead of the full renderer settings.
function edgeDockAppearance(rendererSettings = settingsForRenderer()) {
  const source = rendererSettings || {};
  const deviceIconScope = source.deviceIconScope || 'local';
  return {
    deviceIconScope,
    deviceIconOverrides: { [deviceIconScope]: source.deviceIconOverrides?.[deviceIconScope] },
    language: source.language,
    currency: source.currency,
    currencyRatesEffective: source.currencyRatesEffective,
    compactTokenUnits: source.compactTokenUnits,
    showCompactTotalTokens: source.showCompactTotalTokens,
    themeColors: source.themeColors,
    macGlassFollowSystem: source.macGlassFollowSystem,
    macGlassLightColors: source.macGlassLightColors,
    macGlassDarkColors: source.macGlassDarkColors,
    vendorColors: source.vendorColors,
    glassOpacity: source.glassOpacity,
    glassBlur: source.glassBlur,
    systemGlass: source.systemGlass,
    reduceMotion: source.reduceMotion,
    tokenNumberAnimation: source.tokenNumberAnimation,
    interfaceFontFamily: source.interfaceFontFamily,
    displayFontFamily: source.displayFontFamily,
    fontContext: source.fontContext,
    showLimitUsed: source.showLimitUsed,
    // The card's quota rows are built by the same view as the Limits page, so
    // every preference that view reads has to reach this renderer as well —
    // otherwise the card silently renders a different page's answer.
    showCodexAdditionalLimits: source.showCodexAdditionalLimits,
    limitProviderHiddenItems: source.limitProviderHiddenItems,
    showLimitSource: source.showLimitSource,
    codexResetForecastEnabled: source.codexResetForecastEnabled,
    workbuddyQuotaTotalEnabled: source.workbuddyQuotaTotalEnabled,
    claudePrepaidBalanceEnabled: source.claudePrepaidBalanceEnabled,
    // The dock's session rows carry the same context gauge as the Sessions
    // list, so its Remaining/Used preference has to reach this renderer too.
    sessionContextMetric: source.sessionContextMetric,
    maskLimitAccountEmails: source.maskLimitAccountEmails,
    // The shared quota-row renderer reads the opening mode for its own surface.
    limitsHistoryOpenMode: source.edgeDockHistoryOpenMode,
    edgeDockWarnColors: source.edgeDockWarnColors === true,
    edgeDockRunningIndicatorEnabled: source.edgeDockRunningIndicatorEnabled !== false,
    // The user's own subscription records, so the card's plan cell can decorate
    // itself exactly as the page's does. They belong here rather than on a cell
    // because a record is not a property of a provider: it binds to one account
    // of one, and the card also shows the provider-wide rollup that spans them.
    // The same list the widget renders — in client mode that is the hub's copy,
    // not this device's cache.
    subscriptions: source.subscriptions || []
  };
}

// A display scope owns one sample and history, even when several windows read it.
const projectDesktopLiveRates = createDesktopLiveRates(Date.now);
const emptyDesktopLiveRate = { sample: null, history: [] };
let desktopLiveRateTimer = null;
let desktopLiveRate = emptyDesktopLiveRate;
let desktopLiveRateKey = '';
let widgetLiveRateEnabled = false;
let dashboardLiveRates = { all: emptyDesktopLiveRate, devices: {} };
let dashboardLiveRatesKey = '';
let dashboardLiveRatesSent = null;
let desktopLiveRateAccounting = null;

function configuredDockItemLists() {
  return [...(settings?.edgeDockEnabled !== false ? [settings?.edgeDockItems] : []),
    // The notch panel's fixed readouts plus its limit selection (null: automatic).
    ...(settings?.notchEnabled === true && process.platform === 'darwin' ? [notchLimitItems(settings), NOTCH_PANEL_STAT_ITEMS] : [])];
}

function edgeDockShowsLiveRate() {
  const items = configuredDockItemLists().flatMap((list) => Array.isArray(list) ? list : []);
  // A live-rate item needs the sample for its own headline; a sessions item needs
  // it only when its rail cell was set to show the rate instead of tool marks. The
  // tracker is the same either way, so this is the one gate that has to know both.
  return items.some((item) => item.type === 'stat' && (
    item.metric === 'liveRate'
    || (item.metric === 'sessions' && item.cellDetail === 'rate')
  ));
}

function desktopLiveRateDemand() {
  if (settings?.showLiveTokenRate === true) return 'history';
  if (!edgeDockShowsLiveRate()) return 'none';
  const chart = settings?.edgeDockEnabled !== false
    && settings?.edgeDockItems?.some(item => item.type === 'stat' && item.metric === 'liveRate');
  return chart ? 'history' : 'sample';
}

function scheduleDesktopLiveRateExpiry(expiresAt) {
  if (desktopLiveRateTimer) clearTimeout(desktopLiveRateTimer);
  desktopLiveRateTimer = null;
  // Repaint when a headline goes idle or clears, or a chart point expires.
  if (Number.isFinite(expiresAt)) {
    desktopLiveRateTimer = setTimeout(() => {
      desktopLiveRateTimer = null;
      repaintDockSurfaces();
    }, Math.max(0, expiresAt - Date.now()) + 20);
  }
}

function sendDesktopLiveRateToWidget() {
  const reading = desktopLiveRate;
  sendMainWindowEvent('liveRate:push', reading, () => settings?.showLiveTokenRate === true && desktopLiveRate === reading);
}

function sendDesktopLiveRatesToDashboard() {
  if (!dashboardStatsPushWanted() || dashboardLiveRatesSent === dashboardLiveRates) return;
  try {
    dashboardWindow.webContents.send('dashboard:liveRates', dashboardLiveRates);
    dashboardLiveRatesSent = dashboardLiveRates;
  } catch (_) {}
}

function updateDesktopLiveRate(
  stats = edgeDockHasCurrentManualStats() || latestStatsMatchCurrentSource() ? edgeDockStats() : null,
  { accounting = false } = {}
) {
  // A repaint can carry counters from before a manual refresh or under an old
  // client selection. Seed from the accepted snapshot for this source only.
  const source = JSON.stringify([hubModeGeneration, mode, settings?.hubMode, settings?.hubUrl, settings?.deviceId, settings?.clients]);
  // A saved anchor or first-scan preview can restore old timing counters in
  // stages. The first complete local record establishes the rate baseline.
  const acceptAccounting = accounting && !(mode === 'local' && stats?.nativeRangesPending === true);
  if (acceptAccounting) desktopLiveRateAccounting = stats ? { source, stats } : null;
  else if (!stats || desktopLiveRateAccounting?.source !== source) desktopLiveRateAccounting = null;
  const dashboardEnabled = settings?.dashboardShowVelocity !== false && !!dashboardWindow && !dashboardWindow.isDestroyed();
  const demand = desktopLiveRateDemand();
  const accepted = desktopLiveRateAccounting?.stats;
  const { desktop, dashboard, expiresAt } = projectDesktopLiveRates({
    stats: accepted && (demand !== 'none' || dashboardEnabled) ? electronPresentationStats(accepted) : null,
    deviceId: settings?.deviceId,
    hubMode: settings?.hubMode,
    source,
    aliases: JSON.stringify([settings?.modelAliases, settings?.modelAliasGrouping]),
    accounting: acceptAccounting,
    desktop: demand,
    deviceOnly: settings?.liveTokenRateScope === 'device',
    dashboardEnabled
  });
  scheduleDesktopLiveRateExpiry(expiresAt);
  const key = JSON.stringify(desktop);
  const changed = key !== desktopLiveRateKey;
  if (changed) {
    desktopLiveRate = desktop;
    desktopLiveRateKey = key;
  }
  const show = settings?.showLiveTokenRate === true;
  if (show && (changed || !widgetLiveRateEnabled)) sendDesktopLiveRateToWidget();
  widgetLiveRateEnabled = show;

  const dashboardKey = JSON.stringify(dashboard);
  if (dashboardKey !== dashboardLiveRatesKey) {
    dashboardLiveRates = dashboard;
    dashboardLiveRatesKey = dashboardKey;
    sendDesktopLiveRatesToDashboard();
  }
}

// Only ranges without a matching local snapshot need an asynchronous read.
let edgeDockPeriodRead = null;
let edgeDockPeriodTimer = null;

function scheduleEdgeDockPeriodRollover(devices) {
  clearTimeout(edgeDockPeriodTimer);
  edgeDockPeriodTimer = null;
  if (!devices) return;
  const now = Date.now();
  let deadline = new Date(now).setHours(24, 0, 0, 0);
  for (const device of devices) {
    const boundary = fixedPeriodRangesApi.nextDeviceDayBoundary(device, now);
    if (boundary > now) deadline = Math.min(deadline, boundary);
  }
  edgeDockPeriodTimer = setTimeout(repaintDockSurfaces, deadline - now);
  edgeDockPeriodTimer.unref();
}

// A manual read is not a shared push snapshot. Keep it for dock re-projections
// until the next push, without changing the renderer/widget snapshot source.
let edgeDockManualStats = null;

function edgeDockHasCurrentManualStats() {
  return edgeDockManualStats?.generation === hubModeGeneration && edgeDockManualStats.runtime === deviceRuntimeHandle;
}

function edgeDockStats() {
  return edgeDockHasCurrentManualStats() ? edgeDockManualStats.stats : latestStats;
}

function repaintDockSurfaces(options) {
  const stats = edgeDockStats();
  if (stats) updateEdgeDockCells(electronPresentationStats(stats), options);
}

function edgeDockDerivedSelections() {
  const items = configuredDockItemLists().flatMap((list) => Array.isArray(list) ? list : []);
  return EDGE_DOCK_DERIVED_PERIODS.filter((period) => items.some((item) => item.type === 'stat' && item.metric === period));
}

function refreshEdgeDockDerivedPeriods(visibleStats) {
  const selections = edgeDockDerivedSelections();
  if (!selections.length || !visibleStats || (!edgeDockHasCurrentManualStats() && !latestStatsMatchCurrentSource())) {
    edgeDockPeriodRead = null;
    scheduleEdgeDockPeriodRollover(null);
    return {};
  }

  scheduleEdgeDockPeriodRollover(mode === 'local' ? [] : visibleStats.devices || []);
  const todayKey = fixedPeriodRangesApi.localDayKey();
  const locale = collectorCalendarLocale();
  const native = {};
  if (mode === 'local') {
    for (const selection of selections) {
      const snapshot = fixedPeriodRangesApi.nativeRangeSnapshot(selection, visibleStats, { todayKey, locale });
      if (snapshot) native[selection] = snapshot.period;
    }
  }
  const missing = selections.filter(selection => !native[selection]);
  const historyEnabled = settings?.historyEnabled !== false;
  // Use the captured stats, which owns the local scan reference used by the
  // sync resolver. Quota and presentation projections can copy that object.
  const source = edgeDockStats() || visibleStats;
  const generation = hubModeGeneration;
  const revisions = Object.entries(source.fixedRangeRevisions || {}).sort();
  const useSyncedRanges = mode === 'sync' && (revisions.length > 0 || source.localFixedRangeRevision);
  if (!missing.length || (!useSyncedRanges && !historyEnabled)) {
    edgeDockPeriodRead = null;
    return native;
  }

  const devices = source.devices || [];
  const scope = JSON.stringify([
    generation, mode, missing, todayKey, locale, historyEnabled,
    settings?.clients, settings?.modelAliases, settings?.modelAliasGrouping,
    devices.map(device => [device.deviceId, device.trackedClients,
      device.periodWindows?.timeZone, fixedPeriodRangesApi.deviceDayState(device)?.currentKey])
  ]);
  const signature = JSON.stringify([
    scope, visibleStats.deviceHistoryRevision || visibleStats.historyRevision,
    revisions, source.localFixedRangeRevision,
    useSyncedRanges ? devices.map(device => device.updatedAt) : null
  ]);
  if (edgeDockPeriodRead?.signature !== signature) {
    const periods = edgeDockPeriodRead?.scope === scope ? edgeDockPeriodRead.periods : {};
    const request = { scope, signature, periods };
    edgeDockPeriodRead = request;
    const isCurrent = () => edgeDockPeriodRead === request && generation === hubModeGeneration
      && (edgeDockHasCurrentManualStats() || latestStatsMatchCurrentSource());

    async function loadPeriods(selectionsToRead, retriesLeft) {
      if (!isCurrent()) return;
      let historyRead;
      let dashboardHistory;
      const loadHistory = () => {
        if (!isCurrent()) return Promise.resolve(null);
        return historyRead ??= resolveCompleteHistoryWithDevices(historyResolverOptions()).catch(error => {
          console.log(`[edge-dock] History fallback failed: ${error.message}`);
          return null;
        });
      };
      const retry = await Promise.all(selectionsToRead.map(async selection => {
        let snapshot;
        let retrySelection = false;
        if (useSyncedRanges) {
          try {
            snapshot = await resolveSyncedPeriodForStats(source, generation, selection, {
              loadHistory, onRangeReadMiss: () => { retrySelection = true; }
            });
          } catch (error) {
            console.log(`[edge-dock] fixed period read failed: ${error.message}`);
          }
        }
        if (!isCurrent()) return false;
        if (!snapshot && historyEnabled) {
          dashboardHistory ??= getDashboardHistory({ includeDevices: true }, loadHistory);
          const history = await dashboardHistory;
          if (!isCurrent()) return false;
          retrySelection ||= history === null;
          if (history) {
            const stats = electronPresentationStats(edgeDockStats());
            const sources = fixedPeriodRangesApi.joinDeviceHistorySources(history.deviceHistories || [], stats.devices || []);
            snapshot = fixedPeriodRangesApi.fixedPeriodSnapshotFromDevices(selection, sources, {
              historyAvailable: history.fixedPeriods?.historyTransportAvailable === true,
              todayKey,
              locale,
              ...(mode === 'sync' ? { weekStartsOn: SYNC_WEEK_STARTS_ON } : {})
            });
          }
        }
        if (snapshot?.status === 'ready' && snapshot.period) {
          request.periods = { ...request.periods, [selection]: snapshot.period };
        } else if (Object.hasOwn(request.periods, selection)) {
          const { [selection]: _previous, ...periods } = request.periods;
          request.periods = periods;
        }
        repaintDockSurfaces();
        return retrySelection;
      }));
      const pending = selectionsToRead.filter((_, index) => retry[index]);
      if (!isCurrent() || !pending.length) return;
      if (retriesLeft) {
        setTimeout(() => void loadPeriods(pending, retriesLeft - 1), 5000).unref();
      } else {
        const retryAt = Date.now() + 30_000;
        request.resume = () => {
          if (Date.now() < retryAt) return;
          request.resume = null;
          void loadPeriods(pending, 2);
        };
      }
    }

    // Defer the first read so its repaint cannot re-enter the current projection.
    void Promise.resolve().then(() => loadPeriods(missing, 2));
  }
  edgeDockPeriodRead.resume?.();
  return { ...edgeDockPeriodRead.periods, ...native };
}

// The Codex reset forecast is the Limits view's opt-in; the dock shows it on the
// Codex card when that option is on. Fetched through the same cached client,
// no more than every few minutes, and re-projected only when it changes.
const EDGE_DOCK_FORECAST_REFRESH_MS = 5 * 60 * 1000;
let edgeDockForecast = null;
let edgeDockForecastAt = 0;
let edgeDockForecastInFlight = false;

function edgeDockForecastWanted() {
  if (settings?.codexResetForecastEnabled !== true || settings?.edgeDockEnabled === false) return false;
  // The Notch's fixed readouts do not draw the dock card's forecast.
  const items = settings?.edgeDockItems;
  return !Array.isArray(items) || items.some((item) => item.type === 'limit' && item.provider === 'codex');
}

function refreshEdgeDockForecast() {
  if (!edgeDockForecastWanted()) {
    edgeDockForecast = null;
    edgeDockForecastAt = 0;
    return;
  }
  if (edgeDockForecastInFlight || Date.now() - edgeDockForecastAt < EDGE_DOCK_FORECAST_REFRESH_MS) return;
  edgeDockForecastInFlight = true;
  edgeDockForecastAt = Date.now();
  Promise.resolve(codexResetForecastClient.getForecast({ force: false }))
    .then((forecast) => {
      if (!edgeDockForecastWanted()) return;
      const changed = JSON.stringify(forecast || null) !== JSON.stringify(edgeDockForecast);
      edgeDockForecast = forecast || null;
      if (changed) repaintDockSurfaces();
    })
    .catch((error) => console.log(`[edge-dock] reset forecast failed: ${error.message}`))
    .finally(() => { edgeDockForecastInFlight = false; });
}

function canRefreshEdgeDockStats() {
  return true;
}

async function refreshStatsFromEdgeDock() {
  await refreshManualStats();
  return { ok: true };
}

function createDockProjection(visibleStats) {
  const stats = desktopQuotaStats(visibleStats);
  const derivedPeriods = refreshEdgeDockDerivedPeriods(stats);
  refreshEdgeDockForecast();
  syncCodexPresentationActiveAccount();
  const options = {
    availablePluginRefs: (pluginRuntime?.manager.surfaceCatalog('edgeDock') || []).map(view => view.ref),
    derivedPeriods,
    codexResetForecast: edgeDockForecastWanted() ? edgeDockForecast : null,
    // What the card's rows need to name the device a reading came from. The
    // dock window is handed cells and nothing else, so both ride the cell.
    syncActive: syncProvenanceActive(),
    items: settings?.edgeDockItems,
    systemMonitorEnabled: settings?.systemMonitorEnabled === true,
    showCodexAdditionalLimits: settings?.showCodexAdditionalLimits,
    limitProviderHiddenItems: settings?.limitProviderHiddenItems,
    ...accountSwitchCellOptions(),
    limitsEnabled: settings?.limitsEnabled !== false,
    limitProviders: settings?.limitProviders,
    limitProviderOrder: settings?.limitProviderOrder,
    liveRate: desktopLiveRate.sample,
    liveRateHistory: desktopLiveRate.history,
    tokenRateMode: settings?.tokenRateMode
  };
  return { stats, options, buildCells: createEdgeDockCellBuilder(stats, settings?.deviceId) };
}

function updateEdgeDockCells(visibleStats, options) {
  updateDesktopLiveRate(edgeDockHasCurrentManualStats() || latestStatsMatchCurrentSource() ? edgeDockStats() : null, options);
  if (!visibleStats) return;
  const projectedAt = Date.now();
  const dockRunning = edgeDockController?.isRunning();
  const notchRunning = notchController?.isRunning();
  const projection = dockRunning || notchRunning ? createDockProjection(visibleStats) : null;
  const dockCells = dockRunning ? projection.buildCells(projection.options) : null;
  if (dockCells) edgeDockController.setCells(dockCells);
  const notch = notchRunning ? pushNotchCells(projection) : null;
  dockSessionExpiry.schedule(projectedAt, { dock: dockCells, notch });
}

const dockSessionExpiry = createDockSessionExpiry(repaintDockSurfaces);

// Remote History reloads are throttled: past days move at most once per collection.
const NOTCH_REMOTE_HISTORY_INTERVAL_MS = 60 * 1000;
const notchHistory = createNotchHistory({
  load: async (stats) => {
    const history = await getDashboardHistory({ includeDevices: true });
    const sources = fixedPeriodRangesApi.joinDeviceHistorySources(history?.deviceHistories || [], stats?.devices || []);
    return { ...history, devicesComplete: sources.every((source) => source.historyAvailable === true) };
  },
  minIntervalMs: () => completeHistorySource(historyResolverOptions()) === 'remote' ? NOTCH_REMOTE_HISTORY_INTERVAL_MS : 0,
  changed: () => repaintDockSurfaces(),
  onError: (error) => console.log(`[notch] history failed: ${error.message}`)
});

function pushNotchCells({ stats, options, buildCells }) {
  const cells = buildCells({ ...options, items: notchPanelItems(stats, settings), includeUnavailableAccounts: true });
  const data = notchDataFor(stats, cells, buildCells);
  // Tab names and icons are metadata; opening a page alone requests its data.
  if (pluginRuntime) data.panel.pluginCatalog = Object.fromEntries(pluginRuntime.manager.surfaceCatalog('notch')
    .map(view => [view.ref, { title: view.title, icon: view.icon, identityIcon: view.identityIcon }]));
  data.panel.pluginPages = data.panel.pluginPages.filter(ref => Object.hasOwn(data.panel.pluginCatalog || {}, ref));
  const history = notchHistory.read(stats, { enabled: settings.historyEnabled !== false, generation: hubModeGeneration });
  if (history) data.panel.week = notchWeek(stats, new Date(), history);
  notchController.setData(data);
  return cells;
}

function ensureEdgeDockController() {
  if (edgeDockController) return edgeDockController;
  edgeDockController = createEdgeDockController({
    onCardPageLoaded: supportsMainWindowHibernate() ? dockCardPageLoaded : undefined,
    windowsBackdrop: process.platform === 'win32'
      ? createWindowsDockBackdrop({ app, screen, logger: (message) => console.log(message) }) : null,
    BrowserWindow,
    ipcMain,
    powerMonitor,
    screen,
    platform: process.platform,
    rendererDir: path.join(__dirname, 'renderer'),
    preloadPath: path.join(__dirname, 'edgeDock', 'preload.js'),
    getSettings: () => (typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings),
    nativeGlass: () => nativeBlurEnabled(typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings),
    getSystemColorScheme: () => nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    // The dock follows the widget's glass style unless it has its own; the
    // controller decides whether there is material at all. Reduce Transparency
    // still hands the surface back to the HUD material.
    liquidGlass: () => {
      const source = dockAppearanceSettings();
      const options = nativeMaterialOptions(source);
      const wanted = process.platform === 'darwin'
        && isLiquidGlassBackdrop(edgeDockBackdropMode(source))
        && !options.reducedTransparency && Number.parseInt(os.release(), 10) >= 25;
      const mode = edgeDockBackdropMode(source);
      return wanted ? { dark: options.dark, style: liquidGlassStyle(mode), tintOpacity: liquidGlassTint(source, mode), tintBackground: options.tintBackground } : null;
    },
    createGlass: (win) => createMacLiquidGlass(win, { shaped: true }),
    // The renderer reads this preference through a media query, which works on both
    // platforms, but the dock's window fade is this process's own animation and can only
    // see it through Electron. Windows reports the same OS-level setting here as macOS, so
    // the gate is where the dock runs rather than where the API was first wired up.
    prefersReducedMotion: () => motionPreferenceApi.shouldReduceMotion(
      settings?.reduceMotion,
      edgeDockSupported(process.platform) && systemPreferences?.getAnimationSettings?.().prefersReducedMotion === true
    ),
    applyShapeMask: (win, commands, width, height, currentDisplay) => {
      const scale = currentDisplay?.scaleFactor || screen.getDisplayMatching?.(win.getBounds())?.scaleFactor || 2;
      return maskCardMaterial(win, commands, width, height, scale);
    },
    primaryButtonDown: () => primaryButtonDown(process.platform),
    onWebSurfaceChanged: () => { pluginRuntime?.refreshSurfaces(); syncPluginQuotaSurfaceDemand(); },
    installNonActivatingInput: (win) => process.platform === 'darwin' ? preventAppActivation(win)
      : installWindowsNonActivatingInput(win, { logger: (message) => console.log(message) }),
    keepStationaryAcrossSpaces: (win) => keepStationaryAcrossSpaces(win),
    performHaptic: (pattern, performanceTime) => performMacHaptic({ pattern, performanceTime }),
    isFullScreen: createFullScreenProbe({ platform: process.platform, screen, logger: (message) => console.log(message) }),
    // The dock card's Switch button runs the same swap the Limits view does,
    // then repaints from the refreshed records.
    onSwitchAccount: (provider, accountId) => switchAccountFromEdgeDock(provider, accountId),
    canRefreshLimits: () => canRefreshEdgeDockStats(),
    onRefreshLimits: () => refreshStatsFromEdgeDock(),
    onRefreshLimitAccount: (providerId, account) => refreshLimitProvider(providerId, account),
    readLimitHistory: key => limitsHistoryPayload(key, { dock: true }),
    rememberLimitHistoryWindow: rememberLimitsHistoryWindow,
    limitProbes: () => limitProbes,
    onOpenResetForecastSource: () => {
      if (isAllowedExternalUrl(CODEX_RESET_FORECAST_SOURCE_URL)) void shell.openExternal(CODEX_RESET_FORECAST_SOURCE_URL);
    },
    // The same setting the widget's rate readout toggles, so both stay in step.
    onToggleRateMode: toggleDockRateMode,
    onSystemMetric: showSystemMetric,
    onPlacementChange: ({ side, offset, displayId, floatingX }, { allDisplays }) => {
      if (allDisplays) {
        settings.edgeDockDisplayPlacements[displayId] = { side, offset, floatingX };
        saveSettings();
        return;
      }
      settings.edgeDockSide = normalizeEdgeDockSide(side);
      settings.edgeDockFloatingX = normalizeEdgeDockFloatingX(floatingX);
      settings.edgeDockOffset = normalizeSavedEdgeDockOffset(offset);
      settings.edgeDockDisplayId = normalizeEdgeDockDisplayId(displayId);
      saveSettings();
      pushSettingsToRenderer();
    },
    logger: (message) => console.log(message)
  });
  return edgeDockController;
}

function syncDockSurfaces(rendererSettings) {
  dockAppearancePreview = null;
  if (!settings || screenUiSuspended) return;
  const stats = edgeDockStats();
  const visibleStats = stats ? electronPresentationStats(stats) : null;
  updateDesktopLiveRate(edgeDockHasCurrentManualStats() || latestStatsMatchCurrentSource() ? stats : null);
  const projectedAt = Date.now();
  const effectiveSettings = typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings;
  const dockEnabled = canUseEdgeDock(effectiveSettings);
  const projection = visibleStats && (dockEnabled || canUseNotch()) ? createDockProjection(visibleStats) : null;
  const notch = syncNotch(rendererSettings, projection);
  let dockCells;
  if (dockEnabled) {
    const controller = ensureEdgeDockController();
    controller.setAppearance(edgeDockAppearance(rendererSettings));
    // Seed the new windows before sync starts them. Provider order and
    // selection can change even when the stats snapshot is unchanged.
    if (projection) {
      dockCells = projection.buildCells(projection.options);
      controller.setCells(dockCells);
    }
    controller.sync();
  } else {
    edgeDockController?.stop();
    edgeDockPeriodRead = null;
    scheduleEdgeDockPeriodRollover(null);
  }
  dockSessionExpiry.schedule(projectedAt, { dock: edgeDockController?.isRunning() ? dockCells : null, notch });
  syncPluginQuotaSurfaceDemand();
}

function sendStatsPresentationToRenderer(options = {}) {
  if (!latestStatsMatchCurrentSource()) return false;
  const wantsMain = Boolean(mainWindow && !mainWindow.isDestroyed() && (options.force === true || mainWindowStatsPushWanted()));
  const wantsDashboard = dashboardStatsPushWanted();
  if (!wantsMain && !wantsDashboard) return false;
  return deliverStatsPush(prepareStatsPush({
    payload: { event: 'stats', data: { type: 'stats', reason: 'presentation', mode, stats: latestStats } },
    visibleStats: electronPresentationStats(latestStats), snapshots: rendererSnapshots,
    previous: lastRendererStatsFingerprint, widget: wantsMain, dashboard: wantsDashboard
  }));
}

function refreshLimitStatsPresentation({ dockSynced = false } = {}) {
  if (!latestStats) return;
  const visibleStats = electronPresentationStats(latestStats);
  migrateCodexAdditionalLimits(visibleStats);
  scheduleMacWidgetSnapshot(visibleStats, captureMacWidgetProducerOwner());
  if (!dockSynced) repaintDockSurfaces();
  updateTrayDisplay();
  sendStatsPresentationToRenderer();
}

function publishSettingsChange(publication) {
  if (publication.ratesTouched && isCacheStale(rateCache)) void refreshExchangeRates();
  if (publication.clearFixedRanges) fixedRangeReads.clear();

  // Publish the new preferences before sending any reprojected session titles.
  // This push also synchronizes Dock and Notch with the same renderer payload.
  pushSettingsToRenderer();
  if (publication.refreshStats && latestStats) {
    // Local display changes take effect even while the Hub is offline.
    refreshLimitStatsPresentation({ dockSynced: true });
  } else if (publication.refreshTray) {
    updateTrayDisplay();
  }
  if (publication.invalidateDashboardHistory && dashboardWindow && !dashboardWindow.isDestroyed()) {
    try { dashboardWindow.webContents.send('dashboard:historyChanged'); } catch (_) {}
  }
  pluginRuntime?.settingsChanged();
}

function sendMimoAccountsPush() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('mimo:accounts', mimoAccountsForRenderer()); } catch (_) {}
}

function sendAntigravityAccountsPush() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('antigravity:accounts', antigravityAccountsForRenderer()); } catch (_) {}
}

function handleWindowToggleShortcut() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (settings?.trayMode) togglePopover(null, null, false, true);
    else if (mainWindowHibernated) focusExistingWindow();
    return;
  }
  if (process.platform === 'win32' && !settings?.trayMode && mainWindowPopoverReveal) {
    if (mainWindowPopoverReveal.requested) hidePopover();
    else focusExistingWindow();
    return;
  }
  const action = windowToggleShortcutAction({
    trayMode: Boolean(settings?.trayMode),
    floatingBubbleCollapsed: Boolean(floatingBubbleState.collapsed),
    visible: mainWindow.isVisible(),
    minimized: typeof mainWindow.isMinimized === 'function' ? mainWindow.isMinimized() : false
  });
  if (action === 'togglePopover') return togglePopover(null, null, false, true);
  if (action === 'expandFloatingBubble') expandFloatingBubble();
  else if (action === 'hideWindow') pluginWindowActions.hide(mainWindow);
  else focusExistingWindow();
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) sendMainWindowEvent('window:summoned');
}

function handleTrayToggle(clickedTray, clickPoint = null, wasVisibleAtMouseDown = null, blurMatchedAtMouseDown = false, pointerActivation = false) {
  const action = trayToggleAction(settings);
  if (action === 'togglePopover') {
    if (process.platform === 'win32') {
      const matchedBlur = popoverBlurMatchesPress({ recentBlur: recentPopoverBlur, pressPoint: clickPoint, now: performance.now() });
      if (matchedBlur || clickedTray?.isPointerOverIcon?.(clickPoint)) {
        const visible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
        return togglePopover(clickPoint, visible, matchedBlur, pointerActivation);
      }
    }
    return togglePopover(clickPoint, wasVisibleAtMouseDown, blurMatchedAtMouseDown, pointerActivation);
  }
  if (action === 'focusWindow') focusExistingWindow();
  // Explicit summons share one focus policy. OS app switching and accessibility
  // activation preserve their existing focus without requesting a reset.
  if (pointerActivation && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) sendMainWindowEvent('window:summoned');
}

function trayMenuLocale() {
  const preferredLanguages = typeof app.getPreferredSystemLanguages === 'function'
    ? app.getPreferredSystemLanguages()
    : [app.getLocale()];
  return resolveLocale(settings?.language || 'auto', preferredLanguages);
}

function windowsFontContext(locale) {
  if (process.platform !== 'win32') return undefined;
  return { platform: process.platform, locale, preferredLanguages: app.getPreferredSystemLanguages?.() };
}

// `isStillCurrent`, when given, is re-checked after the wait: see
// deferredWindowSend.js.
function sendMainWindowEvent(channel, payload, isStillCurrent, onSent) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  sendWhenRendererReady(mainWindow.webContents, channel, payload, isStillCurrent, onSent);
}

async function refreshFromTray() {
  if (trayRefreshInFlight) return;
  const widgetProducerOwner = captureMacWidgetProducerOwner();
  return runTrayMenuAction({
    setInFlight: (value) => { trayRefreshInFlight = value; },
    refreshContextMenu: refreshTrayContextMenu,
    action: async () => {
      try {
        const stats = await refreshManualStats();
        // Collector ticks normally publish their own final snapshot. Only bridge the
        // result when fetchStats returned a different object.
        if (stats && stats !== latestStats) {
          sendPush({ event: 'stats', data: { stats, mode, reason: 'manual' } }, { widgetProducerOwner });
        }
      } catch (error) {
        console.warn(`[tray] refresh failed: ${error.message}`);
        showTrayRefreshError(error?.message || error);
      }
    }
  });
}

function setTrayContentFromMenu(value) {
  const next = normalizeTrayContent(value, settings?.trayContent || 'tokens');
  if (next === settings?.trayContent) return;
  settings.trayContent = next;
  saveSettings();
  // Switching to a usage title also needs fresh provider marks, even though
  // main can format the text itself.
  if ((process.platform === 'darwin' || process.platform === 'win32')
    && mainWindowHibernated && !screenUiSuspended && trayUsagePeriod(next)) {
    createWindow(undefined, { popoverReveal: { requested: false } });
  }
  updateTrayDisplay();
  const hidden = !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized();
  // A generated tray icon is composed from the renderer's last stats. When the
  // window is hidden, deliver the current snapshot before the settings push so
  // the first icon is not rendered from a stale reading.
  if (hidden && rendererHiddenStatsNeeded()) sendStatsPresentationToRenderer({ force: true });
  scheduleHiddenWindowsTrayHibernate();
  pushSettingsToRenderer();
}

function setEdgeDockFromMenu(patch = {}) {
  Object.assign(settings, edgeDockMenuPatch(settings, patch));
  saveSettings();
  // Also re-syncs the dock itself (pushSettingsToRenderer → syncEdgeDock).
  pushSettingsToRenderer();
}

function setNotchFromMenu(patch = {}) {
  Object.assign(settings, notchMenuPatch(patch));
  saveSettings();
  pushSettingsToRenderer();
}

// A second write (e.g. the login item) or a native call can fail after
// committing settings. Carry only unfinished effects, never an old settings
// object. A retry always applies the latest committed values.
let pendingWindowChange = null;

function queueWindowChange(previous) {
  const change = planWindowTransition(previous, settings);
  const pending = pendingWindowChange?.effects;
  if (pending) {
    // Opposite requests cancel before the first transition starts. Calling
    // exitTrayMode for an entry we never attempted would reveal a hidden window.
    const cancelTray = pending.trayModeChanged && change.trayModeChanged && !pendingWindowChange.trayStarted;
    for (const key of Object.keys(pending)) {
      if (pending[key]) change[key] = true;
    }
    if (cancelTray) change.trayModeChanged = false;
  }
  pendingWindowChange = { effects: change, trayStarted: pendingWindowChange?.trayStarted ?? false };
  return change;
}

function applySavedWindowSettings(change) {
  if (change.main) applyWindowSettings();
  else if ((change.taskbarEntry || change.taskbarKeeper) && mainWindow && !mainWindow.isDestroyed()) {
    // Tray transitions set the entry before showing or hiding the window.
    // A collapsed bubble always keeps its own hidden entry.
    if (change.taskbarEntry && !change.trayModeChanged && !floatingBubbleState.collapsed) {
      const skip = skipTaskbarForSettings(settings);
      mainWindow.setSkipTaskbar?.(skip);
      if (typeof applyLinuxSkipTaskbar === 'function') applyLinuxSkipTaskbar(mainWindow, skip);
    }
    if (change.taskbarKeeper) syncTaskbarZOrder();
  }
  if (change.dashboard) applyDashboardWindowBehavior(dashboardWindow);
  if (change.bubble || floatingBubbleState.pendingExpansion) syncFloatingBubbleAvailability();
  const { trayModeChanged, trayIconChanged, activation } = change;
  pendingWindowChange.effects = { trayModeChanged, trayIconChanged, activation };
}

function applySavedTraySettings(change) {
  // Both mode transitions already reconcile the tray and activation policy.
  if (change.trayModeChanged) {
    pendingWindowChange.trayStarted = true;
    if (settings.trayMode) enterTrayMode();
    else exitTrayMode();
  } else {
    if (change.trayIconChanged) {
      if (settings.showTrayIcon) ensureTray();
      else destroyTray();
    }
    if (change.activation) applyMacActivationPolicy();
  }
  pendingWindowChange = null;
}

function setWindowPresentationFromMenu(value) {
  if (value === 'tray' && settings.trayMode && !pendingWindowChange) return;
  const previous = settings;
  settings = value === 'tray'
    ? { ...previous, trayMode: true }
    : normalizeWindowBehaviorSettings(previous, { trayMode: false, windowBehavior: value });
  if (!saveSettings()) return;
  const change = queueWindowChange(previous);
  // Explicit menu actions also bring back a hidden or collapsed widget.
  const reveal = !change.trayModeChanged && !settings.trayMode;
  if (reveal) change.main = true;
  applySavedWindowSettings(change);
  applySavedTraySettings(change);
  if (reveal) focusExistingWindow();
  pushSettingsToRenderer();
}

function openSettingsFromTray(section) {
  focusExistingWindow();
  // The tray action can render before the reveal sync's snapshot lands; send
  // the current presentation first so the first paint is not stale.
  sendStatsPresentationToRenderer({ force: true });
  sendMainWindowEvent('settings:open', section === 'notch' ? 'notch' : undefined);
}

function openViewFromTray(viewId) {
  const normalized = String(viewId || '').trim().toLowerCase();
  if (!TRAY_OPEN_VIEW_IDS.has(normalized)) return;
  focusExistingWindow();
  // Same first-paint protection as openSettingsFromTray.
  sendStatsPresentationToRenderer({ force: true });
  sendMainWindowEvent('view:open', normalized);
}

function openDashboardFromTray() {
  if (screenUiSuspended) return;
  createDashboardWindow();
}

const widgetInvites = createWidgetInvites({
  getSettings: () => settings,
  saveSettings: () => saveSettings(),
  getTodayKey: () => fixedPeriodRangesApi.localDayKey(),
  getHistory: () => getCompleteHistory(),
  getHistorySource: () => `${hubModeGeneration}:${settings?.historyEnabled !== false}`,
  openRecap: () => {
    if (screenUiSuspended) return false;
    createDashboardWindow({ playRecap: true });
    return true;
  },
  canInviteLeaderboard: () => leaderboard?.canInvite() && !settings.hiddenViews.split(',').includes('leaderboard'),
  onSettled: (kind) => sendMainWindowEvent('widgetInvite:settled', kind)
});

function enabledTrayCodexAccounts() {
  return sortCodexAccountsForDisplay(
    codexAccountsForRenderer().filter((account) => account.enabled !== false)
  );
}

function syncCodexPresentationActiveAccount() {
  const accounts = enabledTrayCodexAccounts();
  const localDeviceId = settings?.deviceId || '';
  const liveProvider = localLiveCodexProvider(latestStats, localDeviceId);
  const selection = reconcileCodexAccountSelection({
    detectedAccountId: codexAccountIdForProvider(accounts, liveProvider),
    detectedAt: liveProvider?.updatedAt,
    pendingAccountId: codexPresentationPendingAccountId,
    pendingSince: codexPresentationPendingSince
  });
  codexPresentationActiveAccountId = selection.activeAccountId;
  codexPresentationPendingAccountId = selection.pendingAccountId;
  if (!codexPresentationPendingAccountId) codexPresentationPendingSince = 0;
}

function trayCodexMenuState() {
  syncCodexPresentationActiveAccount();
  const accounts = enabledTrayCodexAccounts();
  return {
    accounts,
    activeAccountId: codexPresentationPendingAccountId || codexPresentationActiveAccountId,
    switching: trayCodexSwitchInFlight
  };
}

function trayAntigravityMenuState() {
  const cli = antigravityCliAccounts();
  return {
    accounts: sortCodexAccountsForDisplay(cli.choices()),
    activeAccountId: cli.current().activeId || '',
    switching: trayAntigravitySwitchInFlight
  };
}

function showTraySwitchError(provider, error) {
  const locale = trayMenuLocale();
  const title = translate(locale, 'trayMenu.switchFailedTitle', { provider });
  const body = String(error || '');
  if (Notification.isSupported()) {
    new Notification({ title, body }).show();
  } else {
    dialog.showErrorBox(title, body);
  }
}

function showTrayRefreshError(error) {
  const locale = trayMenuLocale();
  const title = translate(locale, 'trayMenu.refreshFailedTitle');
  const body = translate(locale, 'trayMenu.refreshFailedBody', { error: String(error || '') });
  if (Notification.isSupported()) {
    new Notification({ title, body }).show();
  } else {
    dialog.showErrorBox(title, body);
  }
}

async function switchCodexAccountFromTray(accountId) {
  if (trayCodexSwitchInFlight || !accountId) return;
  const currentId = codexPresentationPendingAccountId || codexPresentationActiveAccountId;
  if (accountId === currentId) return;
  return runTrayMenuAction({
    setInFlight: (value) => { trayCodexSwitchInFlight = value; },
    refreshContextMenu: refreshTrayContextMenu,
    action: async () => {
      try {
        const result = await switchCodexSystemAccount(accountId);
        if (!result?.ok) {
          showTraySwitchError('Codex', result?.error);
          return;
        }
      } catch (error) {
        showTraySwitchError('Codex', error?.message || error);
      }
    }
  });
}

async function switchAntigravityAccountFromTray(accountId) {
  if (trayAntigravitySwitchInFlight || !accountId) return;
  return runTrayMenuAction({
    setInFlight: (value) => { trayAntigravitySwitchInFlight = value; },
    refreshContextMenu: refreshTrayContextMenu,
    action: async () => {
      const result = await antigravityCliAccounts().switchTo(accountId);
      if (result.ok) return;
      const key = result.errorCode === 'cliSignedOut' ? 'settings.limits.status.signInAgain' : `settings.antigravity.${result.errorCode}`;
      const text = translate(trayMenuLocale(), key);
      showTraySwitchError('Antigravity CLI', text === key
        ? translate(trayMenuLocale(), 'limits.account.switchFailed', { provider: 'Antigravity CLI' }) : text);
    }
  });
}

function configureWindowToggleShortcut() {
  return windowShortcutRegistration.configure(settings.windowToggleShortcut, app.isReady());
}

function ensureTray() {
  const effectiveSettings = typeof settingsWithOnboardingPreview === 'function' ? settingsWithOnboardingPreview() : settings;
  if (!shouldCreateTray(effectiveSettings)) return false;
  if (tray && !tray.isDestroyed()) return;
  tray = createTray({
    onPluginMenu: (id, action) => { void pluginRuntime?.trayAction(id, action).catch(error => console.warn(`[plugins] Tray action: ${error.message}`)); },
    onRestartPluginsSafe: () => {
      app.relaunch({ args: [...process.argv.slice(1).filter(arg => arg !== '--plugins-safe-mode'), '--plugins-safe-mode'] });
      requestAppQuit();
    },
    getMenuState: () => {
      const codex = trayCodexMenuState();
      const antigravity = trayAntigravityMenuState();
      return {
        appVersion: appVersion(),
        pluginMenu: pluginRuntime?.trayMenu() || [],
        locale: trayMenuLocale(),
        recapYear: recapSeasonYear(fixedPeriodRangesApi.localDayKey()),
        refreshing: trayRefreshInFlight,
        trayContent: settings?.trayContent || 'tokens',
        trayMode: Boolean(settings?.trayMode),
        windowBehavior: settings?.windowBehavior || 'floating',
        codexAccounts: codex.accounts,
        activeCodexAccountId: codex.activeAccountId,
        codexSwitching: codex.switching,
        antigravityAccounts: antigravity.accounts,
        activeAntigravityAccountId: antigravity.activeAccountId,
        antigravitySwitching: antigravity.switching,
        maskAccountEmails: Boolean(settings?.maskLimitAccountEmails),
        edgeDockSupported: edgeDockSupported(process.platform),
        notchSupported: process.platform === 'darwin',
        notchEnabled: settings?.notchEnabled === true,
        notchHoverAction: settings?.notchHoverAction,
        notchSummaryEnabled: settings?.notchSummaryEnabled,
        notchHideSummaryInFullScreen: settings?.notchHideSummaryInFullScreen,
        edgeDockEnabled: settings?.edgeDockEnabled === true,
        edgeDockMode: settings?.edgeDockMode,
        edgeDockSide: edgeDockSideForMode(settings || {}),
        viewEnabled: {
          home: true,
          project: settings?.projectsEnabled !== false,
          session: true,
          limits: settings?.limitsEnabled !== false && migrateLimitProviders(settings?.limitProviders).length > 0,
          trends: settings?.historyEnabled !== false,
          status: true
        }
      };
    },
    onToggle: handleTrayToggle,
    getWindowVisible: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    onMouseDown: (pressPoint) => {
      const matched = popoverBlurMatchesPress({ recentBlur: recentPopoverBlur, pressPoint, now: performance.now() });
      recentPopoverBlur = null;
      return matched;
    },
    onCancelMouseDown: () => { recentPopoverBlur = null; },
    onOpenView: openViewFromTray,
    onOpenDashboard: openDashboardFromTray,
    onOpenRecap: () => { widgetInvites.recap.open(); },
    onRefresh: () => { void refreshFromTray(); },
    onSetTrayContent: setTrayContentFromMenu,
    onSetWindowPresentation: setWindowPresentationFromMenu,
    onSetEdgeDock: setEdgeDockFromMenu,
    onSetNotch: setNotchFromMenu,
    onSwitchCodexAccount: (accountId) => { void switchCodexAccountFromTray(accountId); },
    onSwitchAntigravityAccount: (accountId) => { void switchAntigravityAccountFromTray(accountId); },
    onOpenSettings: openSettingsFromTray,
    onQuit: requestAppQuit,
    translateMenu: (key, params) => translate(trayMenuLocale(), key, params)
  });
  updateTrayDisplay();
  return true;
}

function destroyTray() {
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

function enterTrayMode() {
  applyMacActivationPolicy();
  ensureTray();
  updateTrayDisplay();
  applyWindowSettings();
  applyMacActivationPolicy();
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (typeof mainWindow.setSkipTaskbar === 'function') mainWindow.setSkipTaskbar(true);
    if (typeof applyLinuxSkipTaskbar === 'function') applyLinuxSkipTaskbar(mainWindow, true);
    // settings.trayMode is already true here, so this unmaximize is ignored by
    // the native handler and settings.windowMaximized keeps describing the
    // window exitTrayMode() will hand back.
    suspendWindowMaximized(mainWindow);
    setWindowMaximizable(mainWindow, false);
    applyMacSpaceBehavior(true);
    if (mainWindow.isVisible() || (process.platform === 'win32' && mainWindowPopoverReveal)) hidePopover();
    else {
      pluginWindowActions.hide(mainWindow);
      // Hiding an already-hidden window emits no native hide event, so the
      // quiet-period timer the show/hide cycle would arm never starts here.
      scheduleMainWindowHibernate(mainWindow);
    }
    syncWindowsTrayHost();
  }
}

function exitTrayMode() {
  cancelMainWindowHibernate();
  applyMacActivationPolicy({ mainWindowVisible: true });
  if (mainWindow && !mainWindow.isDestroyed()) {
    // Not an unconditional false: leaving tray-only mode with hideAppIcon still
    // on keeps the widget off the taskbar. applyWindowSettings() below would
    // correct it either way, but only after a visible flash of the entry.
    const skip = skipTaskbarForSettings(settings);
    if (typeof mainWindow.setSkipTaskbar === 'function') mainWindow.setSkipTaskbar(skip);
    if (typeof applyLinuxSkipTaskbar === 'function') applyLinuxSkipTaskbar(mainWindow, skip);
    setWindowMaximizable(mainWindow, true);
    applyMacSpaceBehavior(false);
    const restore = restoredBounds(settings?.windowBounds) || DEFAULT_WINDOW;
    mainWindow.setBounds({
      width: restore.width,
      height: restore.height,
      ...(typeof restore.x === 'number' ? { x: restore.x, y: restore.y } : {})
    });
    applyWindowSettings();
    if (mainWindowPopoverReveal) {
      if (process.platform === 'win32') mainWindowPopoverReveal.requested = true;
    } else if (!syncWindowsTrayHost({ requested: true })) {
      mainWindow.show();
      restoreWindowMaximized(mainWindow, settings);
    }
  } else if (mainWindowHibernated) {
    focusExistingWindow();
  }
  if (!shouldCreateTray(settings)) destroyTray();
  else ensureTray();
}

const sourceLifecycle = createSourceLifecycle({
  generation: () => hubModeGeneration,
  stopCloud: stopIcloudRuntime,
  stopConsumers() {
    stopLocalCollector();
    stopStatsStream();
    stopHostStats();
    syncStatsPublication.cancel();
  },
  stopHost: stopEmbeddedHub,
  createHost: createEmbeddedHost,
  publishHost(handle) {
    embeddedHub = handle;
    console.log(`[hub] listening on ${handle.host}:${handle.port}`);
    sendHubPush({ type: 'listening', info: getHubInfo() });
    startHostStats();
    startHostCollector();
  },
  hostFailed(error) {
    embeddedHub = null;
    embeddedHubError = { code: error.code || 'error', message: error.message, port: normalizeHubPort(settings.hubHostPort) };
    stopHostStats();
    clearLatestHubStatsCache();
    console.log(`[hub] failed on port ${embeddedHubError.port}: ${error.message}`);
    sendHubPush({ type: 'error', info: getHubInfo() });
  },
  startLocal: startLocalCollector,
  startClient() {
    void startStatsStream({ resetSnapshot: true });
    startSyncCollector();
  },
  startCloud: startIcloudCollector,
  refreshShared() {
    void getSyncContentRuntime().refresh();
    void getAccountPresentationSync().refresh();
  },
  reconcileSubscriptions: reconcileSharedSubscriptions,
  reportError(error) {
    console.log(`[mode] reconciliation failed: ${error?.message || error}`);
  }
});

function startMode() {
  getSyncContentRuntime().invalidate();
  hubModeGeneration += 1;
  advanceMacWidgetProducerAndSourceEpoch();
  clearLatestHubStatsCache();
  fixedRangeReads.clear();
  edgeDockManualStats = null;
  embeddedHubError = null;
  const source = settings.hubMode;
  sourceLifecycle.select(source === 'client' && !effectiveHubConfig().url ? 'local' : source);
  // The old collector has stopped. A rename can skip both startup previews.
  leaderboard?.historyChanged();
}

// Reconciled on every mode change, because switching into a hub adopts a
// different list and switching out of one falls back to the local cache — the
// renderer is showing whichever list the previous mode had.
//
// Started by the mode queue but not awaited by it. Subscriptions have a lane of
// their own, per hub, so nothing here needs the queue to order it — while holding
// the queue open for a hub request means the next hub the user picks waits out
// this one's 15s deadline before its stream and collector start, with no data on
// screen in the meantime. Its failures stay here for the same reason: nothing
// downstream is waiting to hear about them.
async function reconcileSharedSubscriptions() {
  try {
    await desktopSubscriptions.refresh({ seedFromLocal: true });
    // Unconditional, unlike the stamp comparison: a mode change swaps which list
    // is showing, and the renderer is holding the previous mode's one.
    pushSettingsToRenderer();
  } catch (error) {
    console.log(`[sync] subscription reconcile failed: ${error?.message || error}`);
  }
}

function restartDeviceRuntimeForMode() {
  // An in-flight selection will construct its sink from the latest settings.
  if (sourceLifecycle.pending) return;
  if (mode === 'local') {
    startLocalCollector();
    return;
  }
  if (settings.hubMode === 'host' && embeddedHub) {
    startHostCollector();
    return;
  }
  if (settings.hubMode === 'icloud') {
    return startIcloudCollector().catch((error) => {
      console.log(`[icloud] collector restart failed: ${error?.message || error}`);
      recordDiagnosticEvent({ subsystem: 'icloud', code: 'icloud-start-failed' });
    });
  }
  if (effectiveHubConfig().url) startSyncCollector();
  else startLocalCollector();
}

function usageCollectorNameForMode() {
  return mode === 'local'
    ? 'collector'
    : (settings.hubMode === 'host' && embeddedHub
      ? 'host-collector'
      : settings.hubMode === 'icloud' ? 'icloud-collector' : 'sync-collector');
}

function usageConfigForMode() {
  return electronUsageConfig(usageCollectorNameForMode(), { synced: mode !== 'local' });
}

function applyUsageRuntimeForMode() {
  if (!deviceRuntimeHandle?.reconfigureUsage) {
    restartDeviceRuntimeForMode();
    return Boolean(deviceRuntimeHandle);
  }
  try {
    return deviceRuntimeHandle.reconfigureUsage(usageConfigForMode()) === true;
  } finally {
    // Even a rollback starts a fresh collector. Publish loading before its first record.
    leaderboard?.historyChanged();
  }
}

function reconfigureUsageRuntimeForMode() {
  return usageRuntimeReconciler.schedule(usageConfigFingerprint(usageConfigForMode()));
}

// Quit-path teardown. Every step here must be synchronous, because performQuit
// exits on the next line and anything awaited in between is a chance to never
// get there. `skipCloseWatchers` is what buys that: chokidar's close() returns a
// promise, but not before an O(N) synchronous pass over every watched entry, and
// on a tree the size of ~/.claude/projects that pass alone blocks the main
// thread long enough to look like a hang. The descriptors go with the process.
// Mode switches deliberately do NOT come through here: they keep the default
// stopLocalCollector() / stopSyncCollector() behaviour so the old watcher is
// really gone before a new one starts on the same paths.
function stopAll() {
  disposePluginRuntime();
  sourceLifecycle.close();
  hubModeGeneration += 1;
  antigravityCliAccountsOwner?.cancelLogin();
  cancelMainWindowHibernate();
  stopPersistBoundsTimer();
  persistDashboardWindowBounds(dashboardWindow);
  stopLocalCollector({ skipCloseWatchers: true });
  stopStatsStream();
  stopHostStats();
  stopSyncCollector({ skipCloseWatchers: true });
  stopIcloudRuntime();
  // A collector on the usage worker stops by message, which nothing guarantees
  // the worker handles before the exit below; its tokscale subprocesses would
  // outlive us.
  terminateUsageHostSubprocesses();
  syncStatsPublication.cancel();
  macWidgetSnapshotController?.stop();
  if (macWidgetDemand) {
    macWidgetDemand.stop();
    macWidgetDemand = null;
  }
  // Fire-and-forget on purpose. server.close() does not complete until every
  // in-flight request does, so awaiting it hands a remote device on the embedded
  // hub the power to hold our own exit open. The listening socket closes with
  // the process, and a graceful hub close buys nothing on the way out.
  void stopEmbeddedHub();
  stopDiscordRpc();
  try { sessionUsageArchiveStore.close(); } catch (error) {
    console.log(`[session-archive] close failed: ${error?.message || error}`);
  }
  limitsHistoryController?.dispose();
  limitsHistoryStore?.closeSync();
  // app.exit() skips before-quit, so the immediate quit releases it here too.
  releaseStationarySpace();
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

// Plugin teardown must never skip the host's own collector and stream shutdown.
function disposePluginRuntime() {
  try {
    const pending = pluginRuntime?.dispose();
    pending?.catch(error => console.warn(`[plugins] dispose failed: ${error.message}`));
  } catch (error) { console.warn(`[plugins] dispose failed: ${error.message}`); }
}

let quitRequested = false;
let idleHeapCollector = null;
let quitInProgress = false;
// Owned by the update-install guard below and by nothing else: electron-updater
// restarts the process itself, so the exit has to stand down or the install
// never runs.
let skipForcedQuit = false;

// An install request stands the forced exit down, and quitAndInstall() never
// reports back whether the installer actually took over. The guard owns that
// unconfirmed window; these two flags are all it touches here. See
// updateInstallQuit.js for why the claim expires and what promotes it.
// Set once the hand-off listener is actually attached; see the guard's watchdog.
let updateHandoffObserved = false;

const updateInstallQuit = createUpdateInstallQuitGuard({
  ...updateInstallQuitPolicy(),
  watchdogEnabled: () => updateHandoffObserved,
  claim: () => { quitRequested = true; skipForcedQuit = true; },
  release: () => { quitRequested = false; skipForcedQuit = false; },
  onStalled: () => {
    // The bound is far enough out that reaching it means the install genuinely
    // stalled, which is exactly what the user is looking at: they pressed Install
    // and the app neither restarted nor complained. What to do about it depends on
    // whether the attempt survived: where the guard handed it back the update is
    // still one press away, and only where it did not is a restart the way out.
    setNativeAppUpdateState({
      phase: 'error',
      progress: null,
      error: 'Update installer did not start',
      errorKind: installFailureErrorKind({ spent: updateInstallQuit.isSpent(), stalled: true })
    });
  },
  onHandoff: (afterStalledReport) => {
    // The bound is a decision to stop waiting, not proof the installer is dead, so
    // a hand-off that turns up later withdraws the report rather than leaving the
    // app advising a restart it is about to perform itself.
    if (!afterStalledReport) return;
    setNativeAppUpdateState({ phase: 'downloaded', progress: 100, error: null });
  }
});

// The single quit path. Teardown above is what used to hang, so it runs
// synchronously and cheaply, and then app.exit() ends the process without
// another trip through Electron's shutdown events.
function performQuit() {
  if (quitInProgress) return;
  quitInProgress = true;
  if (typeof recapVideoExporter !== 'undefined') recapVideoExporter?.cancelActive();
  try {
    stopAll();
  } catch (error) {
    console.log(`[quit] stopAll failed: ${error?.message || error}`);
  }
  app.exit(0);
}

function requestAppQuit() {
  if (quitRequested) return;
  quitRequested = true;
  // Tray and signal exits use app.exit(), which skips before-quit.
  widgetInvites.flushPending();
  performQuit();
}

// Write the export file set (JSON + CSVs) into `dir`, atomically (temp + rename)
// so a synced vault / iCloud never reads a half-written file. Pulls history
// itself; callers pass only `periods` (privacy: devices/limits never enter).
async function writeExportTo(dir, periods, options = {}) {
  if (!dir) return { ok: false, reason: 'no-dir' };
  // Export remains lossless: local display aliases never rewrite exported IDs.
  const history = await getCompleteHistory().catch(() => null);
  // History unavailable (e.g. a transient hub fetch failure) is NOT the same as
  // "no history": writing a snapshot-only set would emit empty time-series JSON
  // AND the orphan cleanup below would delete an existing daily.csv. Never write a
  // destructive partial — skip and report, so auto-export retries next tick and
  // manual export can surface the failure instead of silently losing data.
  if (!history) return { ok: false, reason: 'history-unavailable' };
  // Auto-export skips rewriting a synced folder when the data is unchanged
  // (keyed by dir so pointing at a fresh folder always writes). Manual export
  // never skips. Signature compares inputs, not files, to ignore the volatile
  // generatedAt in the JSON.
  let signature = null;
  if (options.skipUnchanged) {
    signature = exportSignature(periods || {}, history);
    if (dir === lastAutoExport.dir && signature === lastAutoExport.signature) return { ok: true, skipped: true };
  }
  const files = exportFileSet({
    periods: periods || {},
    history,
    meta: { generatedAt: new Date().toISOString(), app: { name: 'token-monitor', version: appVersion() } }
  });
  await fs.promises.mkdir(dir, { recursive: true });
  // Per-call token so a concurrent auto + manual export to the same folder never
  // share a temp filename (which would break one side's rename or write half an update).
  const runToken = crypto.randomUUID();
  const written = new Set();
  for (const file of files) {
    const dest = path.join(dir, file.name);
    const tmp = `${dest}.tmp-${process.pid}-${runToken}`;
    await fs.promises.writeFile(tmp, file.contents);
    await fs.promises.rename(tmp, dest);
    written.add(file.name);
  }
  // Remove orphaned generated files (e.g. a stale daily.csv once history empties)
  // so consumers never read outdated data.
  for (const name of EXPORT_FILENAMES) {
    if (!written.has(name)) await fs.promises.rm(path.join(dir, name), { force: true });
  }
  // Record the signature only after a fully successful write, so a failed write
  // retries next tick instead of being skipped forever.
  if (options.skipUnchanged) lastAutoExport = { dir, signature };
  return { ok: true };
}

let manualStatsRefreshInFlight = null;
let manualStatsRevision = 0;

let fullUsageScanInFlight = null;
let fullUsageScanRevision = 0;

function scanFullUsage() {
  const runtime = deviceRuntimeHandle;
  if (!ownsUsageRuntime()) return Promise.resolve('unavailable');
  if (fullUsageScanInFlight?.runtime === runtime) return fullUsageScanInFlight.promise;
  const reconcileHistory = settings?.historyEnabled !== false;
  const request = { runtime, promise: null };
  fullUsageScanRevision += 1;
  request.promise = runManualDeviceRefresh(runtime, {
    forceHistory: true,
    forceSelfSync: true,
    reportHistoryOutcome: true,
    onLimitsError: (error) => console.log(`[limits-runtime] manual refresh failed: ${error.message}`)
  }).then((outcome) => {
    if (!outcome?.ok) return 'failed';
    return reconcileHistory && outcome.historyFailed ? 'historyFailed' : 'done';
  }).finally(() => {
    if (fullUsageScanInFlight === request) fullUsageScanInFlight = null;
  });
  fullUsageScanInFlight = request;
  return request.promise;
}

function refreshManualStats() {
  // Capture the owner and push revision only once the destination is bound.
  // Concurrent App and Dock callers then join the same manual refresh.
  if (sourceLifecycle.pending) return sourceLifecycle.pending.then(refreshManualStats);
  const runtime = deviceRuntimeHandle;
  const generation = hubModeGeneration;
  if (manualStatsRefreshInFlight?.runtime === runtime && manualStatsRefreshInFlight.generation === generation) {
    return manualStatsRefreshInFlight.promise;
  }
  void pluginRuntime?.refreshLimits().catch(error => console.log(`[plugins] Limits refresh failed: ${error.message}`));
  const revision = statsPushRevision;
  const request = { runtime, generation, promise: null };
  let cacheHubStats;
  request.promise = fetchStats({
    force: true,
    todayOnly: true,
    deferHubCache: (commit) => { cacheHubStats = commit; }
  }).then((stats) => {
    // A manual refresh updates the dock once. A push received while this read was
    // pending has already taken over, so a late read must not replace it.
    if (runtime === deviceRuntimeHandle && generation === hubModeGeneration && revision === statsPushRevision) {
      cacheHubStats?.();
      edgeDockManualStats = { stats, generation, runtime };
      manualStatsRevision += 1;
      if (stats?.limits && stats.limits !== latestStats?.limits) {
        const limits = electronPresentationStats(stats).limits;
        const snapshot = typeof pluginRuntime === 'undefined' ? null : pluginRuntime?.limitsSnapshot?.();
        const modules = snapshot?.modules || [];
        const ids = new Set(modules.map(entry => entry.id));
        const pluginRows = (snapshot?.providers || []).filter(row => ids.has(row.provider));
        if (pluginRows.length) {
          void getLimitsHistoryStore().record(currentHubStatsIdentity(), {
            ...limits,
            providers: (limits.providers || []).filter(row => !ids.has(row.provider)),
          });
          void getLimitsHistoryStore().record('plugin|desktop', { ...limits,
            ...(snapshot?.refreshMs ? { refreshMs: snapshot.refreshMs } : {}), providers: pluginRows });
        } else {
          void getLimitsHistoryStore().record(currentHubStatsIdentity(), limits);
        }
      }
      repaintDockSurfaces({ accounting: true });
    }
    return stats;
  }).finally(() => {
    if (manualStatsRefreshInFlight === request) manualStatsRefreshInFlight = null;
  });
  manualStatsRefreshInFlight = request;
  return request.promise;
}

async function fetchStats(options = {}) {
  // A read can begin between committing the new destination and binding it.
  // A second switch may supersede the first while the read is waiting.
  while (sourceLifecycle.pending) await sourceLifecycle.pending;
  const requestGeneration = hubModeGeneration;
  const requestHubIdentity = currentHubStatsIdentity(settings?.hubMode === 'icloud' ? 'icloud' : 'client');
  const retryRead = () => fetchStats({ ...options, force: false, forceHistory: false, forceSelfSync: false });
  const force = Boolean(options?.force);
  // Generic `{ force: true }` calls from settings and account forms only need
  // fresh limits. A full usage tick reads every tracked source and can take
  // seconds, so only an explicit usage request may start it.
  if (force && ownsUsageRuntime()) {
    const forceHistory = options?.forceHistory === true || options?.forceUsage === true;
    const forceSelfSync = options?.forceSelfSync === true;
    const todayOnly = options?.todayOnly === true;
    const runtime = deviceRuntimeHandle;
    const scanRevision = fullUsageScanRevision;
    const fullScanInProgress = fullUsageScanInFlight?.runtime === runtime;
    const manualOptions = {
      refreshUsage: todayOnly || forceHistory || forceSelfSync,
      todayOnly,
      forceHistory,
      forceSelfSync,
      onLimitsError: (error) => console.log(`[limits-runtime] manual refresh failed: ${error.message}`)
    };
    const collected = await runManualDeviceRefresh(runtime, manualOptions);
    // The collector may have coalesced this Today refresh with the full scan.
    if (collected === false && todayOnly && (fullScanInProgress || scanRevision !== fullUsageScanRevision)
      && runtime === deviceRuntimeHandle && ownsUsageRuntime()) {
      await runManualDeviceRefresh(runtime, manualOptions);
    }
    if (requestGeneration !== hubModeGeneration) return retryRead();
  }
  if (mode === 'local') {
    if (localStats) return localStats;
    const stats = withHistoryPreview(aggregateDevices(localDevice ? [localDevice] : [], 0), localDevice ? [localDevice] : []);
    // Nothing collected or seeded yet, so no window is known.
    return localDevice ? stats : { ...stats, nativeRangesPending: true, pendingPeriods: LOCAL_USAGE_WINDOWS };
  }
  if (settings.hubMode === 'host' && embeddedHub) {
    const handle = embeddedHub;
    let stats;
    try {
      stats = await handle.hub.getStats();
    } catch (error) {
      if (handle === embeddedHub && hubModeRequestIsCurrent(requestGeneration, 'host')) throw error;
    }
    if (handle !== embeddedHub || !hubModeRequestIsCurrent(requestGeneration, 'host')) return retryRead();
    return injectLocalDeviceStatus(stats);
  }
  if (settings.hubMode === 'icloud') {
    const stats = icloudRuntimeHandle?.getStats?.()
      || currentHubStatsCache()
      || withHistoryPreview(aggregateDevices([], 0), []);
    return injectLocalDeviceStatus(stats);
  }
  const { url: hubUrl, secret } = effectiveHubConfig();
  if (!hubUrl) return withHistoryPreview(aggregateDevices([], 0), []);
  // A connected stream keeps this cache current. The renderer's periodic
  // fallback only needs a full download once stream data has gone quiet. Other
  // reads, such as deletion eligibility checks, always read the Hub.
  if (options?.streamCache === true && streamConnected) {
    const cached = currentHubStatsCache();
    if (cached && Date.now() - Date.parse(latestHubStatsReceivedAt) < HUB_STREAM_CACHE_FRESH_MS) {
      options.onStreamCacheHit?.();
      return injectLocalDeviceStatus(composeLocalSyncSummary(cached, lastCollectedDevice));
    }
  }
  const url = `${hubUrl.replace(/\/$/, '')}/api/stats`;
  let stats;
  try {
    const response = await fetchFromHub(url, {
      headers: secret ? { authorization: `Bearer ${secret}` } : {},
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`Hub ${response.status}: ${(await response.text()).slice(0, 200)}`);
    stats = await response.json();
  } catch (error) {
    if (hubModeRequestIsCurrent(requestGeneration, 'client', requestHubIdentity)) throw error;
  }
  if (!hubModeRequestIsCurrent(requestGeneration, 'client', requestHubIdentity)) return retryRead();
  // Publishing callers can defer the cache write until their read wins. Keep
  // the cache and published counters on the same side of the freshness check.
  const cacheHubStats = () => {
    if (hubModeRequestIsCurrent(requestGeneration, 'client', requestHubIdentity)) {
      setLatestHubStatsCache(stats, 'client', requestGeneration, requestHubIdentity);
    }
  };
  if (options.deferHubCache) options.deferHubCache(cacheHubStats);
  else cacheHubStats();
  return injectLocalDeviceStatus(composeLocalSyncSummary(stats, lastCollectedDevice));
}

function managedPricingSidecarPath() {
  return path.join(app.getPath('userData'), 'tokscale-managed-pricing.json');
}

function regenerateTokscalePricing() {
  try {
    applyCustomPricing(settings.customModelPricing || [], {
      pricingPath: customPricingPath(),
      sidecarPath: managedPricingSidecarPath()
    });
  } catch (error) {
    console.warn(`[pricing] failed to write custom-pricing.json: ${error.message}`);
  }
}

async function refreshAfterPricingChange() {
  try {
    if (ownsUsageRuntime()) {
      await deviceRuntimeHandle.tick('manual', { forceHistory: true });
    }
  } catch (error) {
    console.warn(`[pricing] refresh after pricing change failed: ${error.message}`);
  }
}

let appUpdateCheckInFlight = false;
let appUpdateCheckPromise = null;
let appUpdateLastError = null;
let appUpdateLastAttemptAt = null;
let appUpdateBackgroundTimer = null;
let appUpdateNativeBusy = false;
let autoUpdater = null;
let appUpdateNativeConfigured = false;
let appUpdateInstallerChecking = false;
let verifyPendingWindowsInstaller = null;
let appUpdateNativeState = {
  phase: 'idle',
  version: null,
  progress: null,
  error: null,
  errorKind: null
};

function rememberSuccessfulAppUpdateCheck(latest, checkedAt = new Date().toISOString(), { clearLatest = false } = {}) {
  if (!latest && !clearLatest) return null;
  const remembered = latest
    ? mergeLatestReleaseMetadata(settings?.appUpdate?.lastKnownLatest, latest)
    : null;
  settings.appUpdate = {
    ...(settings.appUpdate || {}),
    lastCheckedAt: checkedAt,
    lastKnownLatest: remembered
  };
  saveSettings();
  appUpdateLastAttemptAt = checkedAt;
  appUpdateLastError = null;
  return remembered;
}

function setNativeAppUpdateState(patch = {}) {
  const next = { ...appUpdateNativeState, ...patch };
  // A kind belongs to the error it arrived with and must never outlive it, so any
  // patch that touches `error` without naming one clears it. That keeps the
  // ordinary updater failures generic without every call site restating it.
  if ('error' in patch && !('errorKind' in patch)) next.errorKind = null;
  appUpdateNativeState = next;
  sendAppUpdatePush();
}

function configureNativeAppUpdater() {
  if (appUpdateNativeConfigured) return;
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  if (process.platform === 'win32' && app.isPackaged) {
    if (appUpdateInstallSupport({ isPackaged: app.isPackaged, platform: process.platform, env: process.env }).supported) {
      // Keep NSIS updates in the running installation even if its registry records
      // are missing. NsisUpdater forwards this through the installer's /D= option.
      autoUpdater.installDirectory = path.dirname(process.execPath);
    }
    const { windowsUpdatePublicKey } = require('../../package.json');
    if (windowsUpdatePublicKey) {
      const { configureWindowsUpdateProvider } = require('./windowsUpdateProvider');
      verifyPendingWindowsInstaller = configureWindowsUpdateProvider(autoUpdater, windowsUpdatePublicKey);
    }
  }
  appUpdateNativeConfigured = true;
  // Notes for every release between this version and the latest, not only the
  // latest's, so the update card covers everything the user is about to receive.
  autoUpdater.fullChangelog = true;
  autoUpdater.logger = console;
  autoUpdater.on('download-progress', (progress) => {
    setNativeAppUpdateState({
      phase: 'downloading',
      progress: Number.isFinite(progress?.percent) ? Math.max(0, Math.min(100, progress.percent)) : null,
      error: null
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    appUpdateNativeBusy = false;
    const latest = latestFromUpdaterInfo(info);
    setNativeAppUpdateState({ phase: 'downloaded', version: latest?.version || info?.version || appUpdateNativeState.version || null, progress: 100, error: null });
  });
  // The hand-off is emitted on Electron's own autoUpdater, not electron-updater's:
  // BaseUpdater re-emits it there to mimic what Squirrel does natively. Losing it
  // is not merely losing a confirmation, so the flag records a verified
  // registration and nothing weaker: without the listener nothing could re-claim
  // the flags after the grace period, and the guard would expire into a state a
  // late hand-off could not recover from. It stops arming the watchdog instead.
  try {
    updateHandoffObserved = observeUpdateInstallHandoff(
      require('electron').autoUpdater,
      () => updateInstallQuit.noteHandoff()
    );
  } catch (error) {
    updateHandoffObserved = false;
    console.log(`[update] cannot observe the install hand-off: ${error?.message || error}`);
  }
  if (!updateHandoffObserved) console.log('[update] no install hand-off signal; quit recovery disabled');
  autoUpdater.on('error', (error) => {
    // Released before the busy guard below, deliberately: update-downloaded has
    // already cleared appUpdateNativeBusy by the time an install can fail, so a
    // rollback behind that guard would never run and the quit flags would stay
    // stuck for the rest of the session.
    const wasInstalling = updateInstallQuit.abort();
    // Availability checks use the same provider but report through
    // appUpdateLastError. Only a real download or install attempt owns installError.
    if (!appUpdateNativeBusy && !wasInstalling) return;
    appUpdateNativeBusy = false;
    setNativeAppUpdateState({
      phase: 'error',
      progress: null,
      error: error?.message || String(error || 'Update failed'),
      // Where the attempt was single-use, a failed install also closed the in-app
      // path: the controls below now offer the release page instead of a retry, and
      // a generic "couldn't install" leaves that looking like the end of the road.
      // A restart is what brings the retry back, so the message has to say so.
      // `wasInstalling` is the part the helper cannot know: without it a check
      // failure arriving after an earlier spent attempt borrows its explanation.
      errorKind: wasInstalling
        ? installFailureErrorKind({ spent: updateInstallQuit.isSpent() })
        : null
    });
  });
}

async function checkAppUpdateProvider() {
  if (!app.isPackaged) return checkLatestRelease(app.getVersion());
  const checkedAt = new Date().toISOString();
  configureNativeAppUpdater();
  const result = await autoUpdater.checkForUpdates();
  const availability = providerUpdateCheckAvailability(result, app.getVersion());
  if (!availability.valid) {
    return {
      ok: false,
      newer: false,
      latest: null,
      error: 'Update metadata missing or invalid',
      errorKind: 'metadata',
      checkedAt
    };
  }
  return {
    ok: true,
    newer: availability.newer,
    latest: availability.latest,
    clearLatest: availability.clearLatest,
    error: null,
    errorKind: null,
    checkedAt
  };
}

function deriveAppUpdateState() {
  const block = settings?.appUpdate || {};
  const currentVersion = app.getVersion();
  const latest = latestForCurrentVersion(block.lastKnownLatest || null, currentVersion);
  const dismissedVersion = block.dismissedVersion || null;
  const installSupport = appUpdateInstallSupport({ isPackaged: app.isPackaged, platform: process.platform, env: process.env });
  const availability = deriveAppUpdateAvailability({
    currentVersion,
    latest,
    dismissedVersion,
    phase: appUpdateNativeState.phase,
    downloadedVersion: appUpdateNativeState.version
  });
  return {
    currentVersion,
    latest,
    releasesUrl: RELEASES_URL,
    hasUpdate: availability.hasUpdate,
    showUpdateNotice: availability.showUpdateNotice,
    dismissedVersion,
    lastCheckedAt: block.lastCheckedAt || null,
    lastAttemptAt: appUpdateLastAttemptAt,
    checking: appUpdateCheckInFlight,
    lastError: appUpdateLastError?.message || null,
    lastErrorKind: appUpdateLastError?.kind || null,
    installSupported: installSupport.supported,
    installSupportReason: installSupport.reason,
    installPhase: appUpdateNativeState.phase,
    installProgress: appUpdateNativeState.progress,
    installVersion: appUpdateNativeState.version,
    installError: appUpdateNativeState.error,
    installErrorKind: appUpdateNativeState.errorKind || null,
    downloaded: availability.downloaded,
    // The hand-off window, straight from the state machine rather than inferred
    // from a pair of booleans downstream: between the press and the installer
    // taking over there is nothing else to tell the user.
    installStarting: updateInstallQuit.isInstalling(),
    // No further attempt is possible until a restart, so the action policy and the
    // automatic downloader both have to stop offering one.
    installRetryBlocked: updateInstallQuit.isSpent(),
    // An install the guard is still trying to complete counts as busy: on macOS
    // Squirrel can take tens of seconds, and leaving the control live for that long
    // invites a second press the guard can only refuse.
    installBusy: appUpdateNativeBusy
      || updateInstallQuit.isInstalling()
      || appUpdateNativeState.phase === 'checking'
      || appUpdateNativeState.phase === 'downloading'
  };
}

function restoreDismissedAppUpdate(version) {
  const block = settings?.appUpdate || {};
  if (!version || block.dismissedVersion !== version) return false;
  settings.appUpdate = {
    ...block,
    dismissedVersion: null
  };
  saveSettings();
  return true;
}

function sendAppUpdatePush() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('appUpdate:push', deriveAppUpdateState());
}

async function runAppUpdateCheck({ force = false, bypassCooldown = false } = {}) {
  // An outstanding install owns the updater until the guard is idle again.
  // electron-updater reports a failed check by emitting on the same global 'error'
  // event an install failure arrives on -- checkForUpdates() emits there and
  // rethrows -- and the handler below has nothing to tell them apart. Treating a
  // check's failure as the install's would tear down the install, which is what the
  // hourly check made an ordinary overlap on macOS, where an install is outstanding
  // for as long as minutes.
  //
  // `isOutstanding` rather than `isInstalling`, so this covers a spent attempt too.
  // Spent is not terminal: the bound is only where we stopped waiting, and a late
  // hand-off still promotes it back to `handoff` and re-claims the flags. A check
  // allowed to start in the meantime would then be in flight during a genuine
  // hand-off, and its failure would release `skipForcedQuit` with the installer
  // owning the exit -- the one outcome this whole path exists to prevent. Checking
  // is worth less than that: after a spent attempt it can only find a version this
  // process is already refusing to download.
  if (updateInstallQuit.isOutstanding() || appUpdateInstallerChecking) return deriveAppUpdateState();
  // A signed Windows download uses the provider's current manifest until it
  // finishes verification. A separate check could replace that manifest.
  if (verifyPendingWindowsInstaller && appUpdateNativeBusy) return deriveAppUpdateState();
  if (appUpdateCheckPromise) {
    if (force) sendAppUpdatePush();
    const activeResult = await appUpdateCheckPromise;
    if (force) {
      appUpdateLastAttemptAt = activeResult?.checkedAt || new Date().toISOString();
      appUpdateLastError = resolveAppUpdateCheckError(appUpdateLastError, activeResult, { force: true });
      if (activeResult?.ok) {
        if (activeResult.newer) restoreDismissedAppUpdate(activeResult.latest?.version);
      }
      sendAppUpdatePush();
    }
    return maybeDownloadAutomaticAppUpdate(deriveAppUpdateState());
  }
  const block = settings?.appUpdate || {};
  if (!bypassCooldown && shouldSkipAppUpdateCheck({
    force,
    lastCheckedAt: block.lastCheckedAt,
    latest: block.lastKnownLatest,
    dismissedVersion: block.dismissedVersion,
    currentVersion: app.getVersion()
  })) {
    return maybeDownloadAutomaticAppUpdate(deriveAppUpdateState());
  }
  const checkTask = (async () => {
    appUpdateCheckInFlight = true;
    appUpdateLastAttemptAt = new Date().toISOString();
    if (force) sendAppUpdatePush();
    let result;
    try {
      result = await checkAppUpdateProvider();
      appUpdateLastAttemptAt = result.checkedAt || appUpdateLastAttemptAt;
      if (result.ok) {
        rememberSuccessfulAppUpdateCheck(result.latest, result.checkedAt, { clearLatest: result.clearLatest });
        if (force && result.newer) restoreDismissedAppUpdate(result.latest?.version);
      } else {
        appUpdateLastError = resolveAppUpdateCheckError(appUpdateLastError, result, { force });
        if (!force) console.warn('App update check failed:', result.error);
      }
    } catch (error) {
      const classified = classifyAppUpdateError(error);
      appUpdateLastError = resolveAppUpdateCheckError(appUpdateLastError, {
        ok: false,
        error: classified.message,
        errorKind: classified.kind
      }, { force });
      if (!force) console.warn('App update check threw:', error);
      return {
        ok: false,
        newer: false,
        latest: null,
        error: classified.message,
        errorKind: classified.kind,
        checkedAt: appUpdateLastAttemptAt
      };
    } finally {
      appUpdateCheckInFlight = false;
      sendAppUpdatePush();
    }
    return result;
  })();
  appUpdateCheckPromise = checkTask;
  try {
    await checkTask;
  } finally {
    if (appUpdateCheckPromise === checkTask) appUpdateCheckPromise = null;
  }
  return maybeDownloadAutomaticAppUpdate(deriveAppUpdateState());
}

async function maybeDownloadAutomaticAppUpdate(updateState) {
  if (!shouldDownloadAutomaticAppUpdate({
    automaticAppUpdates: settings?.automaticAppUpdates,
    updateState
  })) return updateState;
  return downloadAndPrepareAppUpdate();
}

function maybeRunBackgroundUpdateCheck() {
  runAppUpdateCheck({ force: false }).catch(() => {});
}

function scheduleStartupAppUpdateCheck() {
  const timer = setTimeout(() => {
    runAppUpdateCheck({ bypassCooldown: true }).catch(() => {});
  }, APP_UPDATE_STARTUP_DELAY_MS);
  timer.unref?.();
}

function startAppUpdateBackgroundChecks() {
  if (appUpdateBackgroundTimer) return;
  appUpdateBackgroundTimer = setInterval(maybeRunBackgroundUpdateCheck, APP_UPDATE_POLL_INTERVAL_MS);
  appUpdateBackgroundTimer.unref?.();
  // A machine that slept overnight should not wait for the next hourly tick to
  // notice a release. Both still go through the cooldown.
  powerMonitor.on('resume', maybeRunBackgroundUpdateCheck);
  // A sleeping Mac or PC may wake on another network. Never send an
  // upload down a connection that predates the network change.
  powerMonitor.on('resume', () => leaderboard?.disconnect());
  powerMonitor.on('unlock-screen', maybeRunBackgroundUpdateCheck);
}

function dismissAppUpdateVersion(version) {
  if (typeof version !== 'string' || !version) return deriveAppUpdateState();
  settings.appUpdate = {
    ...(settings.appUpdate || {}),
    dismissedVersion: version
  };
  saveSettings();
  sendAppUpdatePush();
  return deriveAppUpdateState();
}

async function downloadAndPrepareAppUpdate() {
  const support = appUpdateInstallSupport({ isPackaged: app.isPackaged, platform: process.platform, env: process.env });
  if (!support.supported) {
    setNativeAppUpdateState({ phase: 'error', error: support.reason || 'unsupported-platform', progress: null });
    return deriveAppUpdateState();
  }
  // Same ownership rule as the check path, and one more: a spent attempt can never
  // be installed by this process either, so re-entering the download lifecycle
  // rebuilds MacUpdater's local proxy while the listener the first quitAndInstall()
  // attached is still on the native updater. The renderer stops offering this and
  // the automatic downloader stands down, but neither of those is the boundary --
  // this is, and an IPC action queued before the attempt ended still arrives here.
  //
  // Every entry point uses the same rule, for the same reason (see
  // runAppUpdateCheck): while the guard holds anything, nothing else drives the
  // updater.
  if (updateInstallQuit.isOutstanding() || appUpdateInstallerChecking) return deriveAppUpdateState();
  if (appUpdateCheckPromise) await appUpdateCheckPromise;
  if (appUpdateNativeBusy) return deriveAppUpdateState();
  const latest = settings?.appUpdate?.lastKnownLatest || null;
  if (downloadedAppUpdateMatchesLatest({
    phase: appUpdateNativeState.phase,
    downloadedVersion: appUpdateNativeState.version,
    latest
  })) return deriveAppUpdateState();
  configureNativeAppUpdater();
  appUpdateNativeBusy = true;
  setNativeAppUpdateState({ phase: 'checking', progress: null, error: null });
  try {
    const result = await autoUpdater.checkForUpdates();
    const availability = providerUpdateCheckAvailability(result, app.getVersion());
    if (!availability.valid) throw new Error('Update metadata missing or invalid');
    const checkedAt = new Date().toISOString();
    const latestFromCheck = rememberSuccessfulAppUpdateCheck(
      availability.latest,
      checkedAt,
      { clearLatest: availability.clearLatest }
    );
    const version = latestFromCheck?.version || null;
    if (!availability.newer || !version) {
      appUpdateNativeBusy = false;
      setNativeAppUpdateState({ phase: 'idle', version, progress: null, error: null });
      return deriveAppUpdateState();
    }
    restoreDismissedAppUpdate(version);
    setNativeAppUpdateState({ phase: 'downloading', version, progress: 0, error: null });
    await autoUpdater.downloadUpdate();
  } catch (error) {
    appUpdateNativeBusy = false;
    setNativeAppUpdateState({ phase: 'error', progress: null, error: error?.message || String(error) });
  }
  return deriveAppUpdateState();
}

async function installDownloadedAppUpdate() {
  // The other half of the same rule. Refusing new operations during the install
  // only holds the boundary if nothing was already running when it started, and a
  // check begun a moment earlier would still be reporting on the shared event.
  // Waiting rather than refusing, since this one is a button press: the checks
  // below are read afterwards, when the update it is about to install is settled.
  if (appUpdateCheckPromise) await appUpdateCheckPromise;
  if (appUpdateInstallerChecking) return deriveAppUpdateState();
  const latest = settings?.appUpdate?.lastKnownLatest || null;
  if (!downloadedAppUpdateMatchesLatest({
    phase: appUpdateNativeState.phase,
    downloadedVersion: appUpdateNativeState.version,
    latest
  })) return deriveAppUpdateState();
  if (verifyPendingWindowsInstaller && !updateInstallQuit.isOutstanding()) {
    appUpdateInstallerChecking = true;
    try {
      await verifyPendingWindowsInstaller(appUpdateNativeState.version);
    } catch (error) {
      setNativeAppUpdateState({ phase: 'error', progress: null, error: error?.message || String(error) });
      return deriveAppUpdateState();
    } finally {
      appUpdateInstallerChecking = false;
    }
  }
  // quitAndInstall goes through before-quit, and electron-updater owns the
  // restart from there. Stand the forced exit down or the installer never runs.
  // Refused while an earlier request is still outstanding, and permanently once an
  // attempt is spent, so a second press can never stack install attempts.
  if (!updateInstallQuit.request()) {
    // Say so rather than leave a button that quietly does nothing: a spent attempt
    // cannot be retried in this process at all.
    if (updateInstallQuit.phase() === 'spent') {
      setNativeAppUpdateState({
        phase: 'error',
        progress: null,
        error: 'Update install was already attempted',
        errorKind: 'attempt-spent'
      });
    }
    return deriveAppUpdateState();
  }
  try {
    // isSilent: skip the NSIS installer UI on Windows so the update feels seamless
    // (per-user install needs no elevation); isForceRunAfter relaunches the app.
    autoUpdater.quitAndInstall(true, true);
  } catch (error) {
    // The abort above ended the attempt this call had just made, so unlike the
    // updater's own error handler there is nothing else this failure could belong
    // to, and the same recovery applies.
    updateInstallQuit.abort();
    setNativeAppUpdateState({
      phase: 'error',
      progress: null,
      error: error?.message || String(error || 'Update failed'),
      errorKind: installFailureErrorKind({ spent: updateInstallQuit.isSpent() })
    });
  }
  return deriveAppUpdateState();
}

// The one URL the edge dock can ask for: the Codex reset forecast row is the
// Limits page's row, and that row is a link to its source.
const CODEX_RESET_FORECAST_SOURCE_URL = 'https://codex-resets.com/';

function isAllowedExternalUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || '')); }
  catch (_) { return false; }
  if (parsed.protocol !== 'https:') return false;
  const enterpriseHost = settings?.copilotEnterpriseHost || process.env.COPILOT_ENTERPRISE_HOST || process.env.GITHUB_ENTERPRISE_HOST || '';
  if (isAllowedVerificationUrl(value, enterpriseHost)) return true;
  if (isAllowedCodexLoginUrl(value) || isAllowedAntigravityLoginUrl(value)) return true;
  if (parsed.hostname === 'github.com' && parsed.pathname.startsWith('/Javis603/token-monitor')) return true;
  if (parsed.hostname === 'codex-resets.com' && (parsed.pathname === '' || parsed.pathname === '/')) return true;
  if (
    (parsed.hostname === 'javis-ai.com' || parsed.hostname === 'www.javis-ai.com')
    && (parsed.pathname === '/token-monitor' || parsed.pathname.startsWith('/token-monitor/'))
  ) return true;
  // Provider console links come from each account declaration's urlPolicy.
  if (limitProviderUrlAllowed(parsed.hostname, parsed.pathname)) return true;
  if (STATUS_PAGE_HOSTS.has(parsed.hostname) && (parsed.pathname === '' || parsed.pathname === '/')) return true;
  return false;
}

function revealWindow(target = mainWindow, options = {}) {
  const inactive = options.inactive === true || (target === mainWindow && floatingBubbleState.collapsed);
  const showSyncAt = Date.now();
  showWindow(target, inactive);
  if (target === mainWindow) scheduleMainWindowShowSync(showSyncAt);
}

function loadWindowFile(target, options = {}) {
  let revealed = false;
  const reveal = () => {
    if (revealed || target.isDestroyed()) return;
    revealed = true;
    if (options.onAppearanceReady) {
      cleanup();
      options.onAppearanceReady();
      return;
    }
    if (settings?.trayMode || options.suppressReveal) return; // stay hidden until tray click or onboarding completes
    if (restoreWindowMaximizedForReveal(target, settings, {
      restoreMaximized: options.restoreMaximized === true,
      inactive: options.inactive === true,
      collapsedFloatingBubble: options.collapsedFloatingBubble === true
    })) return;
    revealWindow(target, { inactive: options.inactive === true });
  };
  const waitForContent = options.waitForContent === true;
  const readyChannel = waitForContent ? 'window:contentReady' : 'window:appearanceReady';
  const onContentReady = (event) => {
    if (event.sender === target.webContents) reveal();
  };
  const fallbackTimer = setTimeout(reveal, options.onAppearanceReady ? MAIN_WINDOW_WAKE_FALLBACK_MS : 2500);
  const cleanup = () => {
    clearTimeout(fallbackTimer);
    ipcMain.removeListener(readyChannel, onContentReady);
  };
  target.once('show', cleanup);
  target.once('closed', cleanup);
  // Startup needs the saved appearance, not stats or provider/network work.
  // Window replacements can still wait for real content to avoid empty flashes.
  ipcMain.on(readyChannel, onContentReady);
  target.webContents.once('did-finish-load', () => applyZoomFactor(target, previewZoomFactor ?? settings.zoomFactor));
  target.webContents.once('did-fail-load', (_event, code, description) => {
    console.log(`[window] renderer load failed: ${code} ${description}`);
    reveal();
  });
  const filePath = path.join(__dirname, 'renderer', 'index.html');
  const load = options.query ? target.webContents.loadFile(filePath, { query: options.query }) : target.webContents.loadFile(filePath);
  load.catch((error) => {
    if (target.isDestroyed()) return;
    console.log(`[window] renderer load failed: ${error.message}`);
    reveal();
  });
}

function createWindow(boundsOverride, options = {}) {
  cancelMainWindowHibernate();
  ensureSettingsLoaded();
  const collapsedFloatingBubble = options.collapsedFloatingBubble === true;
  const windowsTrayPopover = process.platform === 'win32' && Boolean(settings?.trayMode) && !collapsedFloatingBubble;
  const bounds = boundsOverride || restoredBounds(settings?.windowBounds) || DEFAULT_WINDOW;
  const collapsedSizeLimits = {
    minWidth: bounds.width,
    minHeight: bounds.height,
    maxWidth: bounds.width,
    maxHeight: bounds.height
  };
  const windowOptions = {
    width: bounds.width,
    height: bounds.height,
    ...(typeof bounds.x === 'number' ? { x: bounds.x, y: bounds.y } : {}),
    ...(collapsedFloatingBubble ? collapsedSizeLimits : WINDOW_LIMITS),
    frame: false,
    transparent: !windowsTrayPopover,
    resizable: !collapsedFloatingBubble,
    show: false,
    // A tray-mode widget can stay closed for a whole session. Electron paints a
    // show:false window by default, which allocates a compositor surface (and its
    // textures) even while the window is never revealed. Defer painting until the
    // first reveal; the renderer still loads and reports readiness as before.
    ...(settings?.trayMode ? { paintWhenInitiallyHidden: false } : {}),
    backgroundColor: '#00000000',
    ...appWindowIcon(),
    skipTaskbar: collapsedFloatingBubble || skipTaskbarForSettings(settings),
    ...(collapsedFloatingBubble ? { fullscreenable: false, maximizable: false, minimizable: false } : {}),
    // Keeps a popover unmaximizable across rebuilds, which never re-run enterTrayMode().
    ...(settings?.trayMode ? { maximizable: false } : {}),
    ...floatingBubbleWindowChrome(process.platform, collapsedFloatingBubble),
    // Seed the legacy fallback's construction-only active state. The material
    // manager immediately replaces HUD with Liquid Glass when supported.
    ...(process.platform === 'darwin' ? { vibrancy: 'hud', visualEffectState: 'active' } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      zoomFactor: clampZoom(settings.zoomFactor),
      contextIsolation: true,
      nodeIntegration: false
    }
  };
  const win = process.platform === 'win32'
    ? createRetainedWindow({ BaseWindow, WebContentsView }, windowOptions, options.previousWindow, {
      beforeReveal: refreshWindowsBackdrop
    })
    : new BrowserWindow(windowOptions);
  // Windows applies a size and a position in several rounded steps while creating
  // the window, up to 8 DIP too large at 125%. Setting both at once does not.
  if (process.platform === 'win32' && !collapsedFloatingBubble && typeof bounds.x === 'number') win.setBounds(bounds);
  mainWindow = win;
  mainWindowHibernated = false;
  const popoverReveal = options.popoverReveal;
  if (!options.previousWindow) mainWindowPopoverReveal = popoverReveal || null;
  mainWindowChrome = { collapsedFloatingBubble, windowsTrayPopover };
  applyMacSpaceBehavior();
  applyWindowsChrome(win, { round: true, disableTransitions: windowsTrayPopover });
  suppressLinuxSystemContextMenu(win);
  win.on('maximize', () => {
    if (!shouldTrackWindowMaximized(settings, floatingBubbleState)) {
      // A tray popover is sized from getBounds() on every open, so a maximized
      // one would open full-screen. setMaximizable() covers Windows and macOS;
      // it is a no-op on Linux, which is why this bounce still has to exist.
      if (settings?.trayMode) suspendWindowMaximized(win);
      return;
    }
    stopPersistBoundsTimer();
    persistWindowState(settings, saveSettings, intendedWindowBounds(normalWindowBounds(win)), true);
  });
  win.on('unmaximize', () => {
    if (!shouldTrackWindowMaximized(settings, floatingBubbleState)) return;
    persistWindowState(settings, saveSettings, intendedWindowBounds(normalWindowBounds(win)), false);
    persistBoundsSoon();
  });
  if (!options.previousWindow) win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  if (!options.previousWindow) win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (isAllowedExternalUrl(url)) shell.openExternal(url);
  });
  applyWindowSettings();
  attachNativeMaterialVisibility(win, () => nativeMaterialOptions());
  applyNativeMaterial();
  win.on('focus', () => {
    if (win === mainWindow) cancelMainWindowHibernate();
    stopFloatingBubbleAutoCollapseTimer();
  });
  win.on('blur', () => {
    if (win !== mainWindow) return;
    limitsHistoryController?.hide();
    nudgeTaskbarZOrder();
    if (!suppressNextBlurHide) sendMainWindowEvent('window:summonCancelled');
    if (settings?.trayMode && !suppressNextBlurHide && !quitRequested) {
      if (win.isVisible()) {
        // A tray press can move focus away before Electron delivers the click.
        // Sample the icon before hiding, in case the shell's overflow closes.
        const point = tray?.isPointerOverIcon ? screen.getCursorScreenPoint() : null;
        const trayBlur = point && tray.isPointerOverIcon(point) ? { at: performance.now(), point } : null;
        hidePopover();
        recentPopoverBlur = trayBlur;
      }
    }
    else if (!quitRequested) scheduleFloatingBubbleAutoCollapse();
  });
  const onBoundsChange = () => {
    if (draggingBubbleWindow === win) return;
    persistBoundsSoon();
    syncTaskbarZOrder();
  };
  for (const eventName of ['resize', 'resized', 'move', 'moved']) win.on(eventName, onBoundsChange);
  win.on('show', syncTaskbarZOrder);
  win.on('restore', syncTaskbarZOrder);
  win.on('hide', stopTaskbarZOrderKeeper);
  win.on('minimize', stopTaskbarZOrderKeeper);
  win.on('close', (event) => {
    if (quitRequested) return;
    const action = mainWindowCloseAction(settings, { platform: process.platform });
    if (action === 'hidePopover') {
      event.preventDefault();
      hidePopover();
    } else if (action === 'hideWindow') {
      event.preventDefault();
      pluginWindowActions.hide(win);
      applyMacActivationPolicy({ mainWindowVisible: false });
    }
  });
  if (!options.previousWindow) win.webContents.on('before-input-event', handleZoomShortcut);
  // Auxiliary windows would otherwise keep the process alive after the last
  // real window closes, which window-all-closed relies on for quitting.
  win.on('closed', () => {
    quitIfOnlyAuxiliaryWindowsRemain();
  });
  win.on('show', () => syncPluginWindowVisibility(win));
  win.on('hide', () => syncPluginWindowVisibility(win));
  win.on('minimize', () => syncPluginWindowVisibility(win));
  win.on('restore', () => syncPluginWindowVisibility(win));
  win.on('hide', () => scheduleMainWindowHibernate(win));
  for (const event of ['show', 'restore', 'closed']) {
    win.on(event, () => { if (win === mainWindow) cancelMainWindowHibernate(); });
  }
  const widgetContents = win.webContents;
  if (!options.previousWindow) widgetContents.on('did-finish-load', () => {
    // A window rebuilt after hibernation can share a renderer with another
    // surviving surface (dock, notch, or a cached quota-history card), which
    // leaves an opaque canvas over the transparent window or native material.
    // Restore transparency on every completed load.
    if (process.platform === 'darwin' || process.platform === 'linux') win.setBackgroundColor('#00000000');
    if (widgetContents === mainWindow?.webContents) {
      lastRendererStatsFingerprint = null;
      if (settings?.showLiveTokenRate === true) sendDesktopLiveRateToWidget();
    }
    sendFloatingBubbleState();
    // Only report a window that is already on screen. A window still awaiting its
    // reveal reports isVisible() === false. loadWindowFile waits for renderer
    // appearance/content readiness; pushing "hidden" here prevents that work,
    // leaving only the 2.5s fallback. Electron reports visibilityState 'visible' for a show:false
    // window, which is the default the renderer keeps; trayMode instead seeds the
    // hidden state through the windowHidden query flag. Keep this listener for
    // later loads too: Cmd+Shift+R retains that query flag, so a visible tray
    // window needs its native visibility resynced after every renderer reload.
    if (mainWindow?.isVisible()) sendMainWindowVisibility(mainWindow);
  });
  if (options.previousWindow) return win;
  loadWindowFile(win, {
    waitForContent: options.waitForContent === true,
    inactive: options.inactive === true,
    suppressReveal: options.suppressReveal === true || (typeof suppressInitialMainWindowReveal !== 'undefined' && suppressInitialMainWindowReveal && !options.previousWindow),
    collapsedFloatingBubble,
    restoreMaximized: !collapsedFloatingBubble,
    onAppearanceReady: popoverReveal ? () => {
      if (win !== mainWindow || win.isDestroyed() || quitRequested) return;
      mainWindowPopoverReveal = null;
      if (!settings?.trayMode) {
        if (process.platform !== 'win32' || popoverReveal.requested) focusExistingWindow();
        else syncWindowsTrayHost();
      } else if (popoverReveal.requested) showPopover(popoverReveal.clickPoint, popoverReveal.summon);
    } : undefined,
    query: {
      ...floatingBubbleInitialRendererQuery(floatingBubbleState, {
        collapsedWindow: collapsedFloatingBubble,
        suppressInitialNumberAnimation: options.suppressInitialNumberAnimation === true,
        viewState: rendererViewState
      }),
      ...(settings?.trayMode ? { windowHidden: '1' } : {}),
      ...(popoverReveal ? { hibernateReveal: '1' } : {}),
      ...(settings?.systemGlass === false ? { systemGlassDisabled: '1' } : {})
    }
  });
  // A tray startup window is created hidden and may never be shown. Start the
  // same hibernate clock here so a window that never emits a native hide event
  // still releases its renderer after the quiet period.
  if (settings?.trayMode) scheduleMainWindowHibernate(win);
}

function handleZoomShortcut(event, input, sourceWindow = mainWindow) {
  if (input.type !== 'keyDown') return;
  const key = input.key;
  if (key === 'Escape' && sourceWindow === mainWindow && mainWindow && !mainWindow.isDestroyed()
    && !input.control && !input.meta && !input.alt && !input.shift && canUseFloatingBubble(settings)) {
    event.preventDefault();
    maybeCollapseFloatingBubble(mainWindow.getBounds());
    return;
  }
  if (!(input.control || input.meta)) return;
  if (key === '=' || key === '+') { event.preventDefault(); adjustZoom(ZOOM_LIMITS.step); }
  else if (key === '-' || key === '_') { event.preventDefault(); adjustZoom(-ZOOM_LIMITS.step); }
  else if (key === '0') { event.preventDefault(); setZoomFactor(1); }
}

function replaceMainWindow(bounds, options = {}) {
  const epoch = ++mainWindowReplacementEpoch;
  let transfer;
  mainWindowReplacementTask = mainWindowReplacementTask.then(async () => {
    if (epoch !== mainWindowReplacementEpoch || screenUiSuspended) return;
    const old = mainWindow;
    if (!old || old.isDestroyed()) return;
    if (process.platform === 'win32') {
      if (!mainWindowChrome.collapsedFloatingBubble) {
        await captureRetainedWindowState(old)
          .catch(error => console.warn(`[window] view capture failed: ${error.message}`));
      }
      if (epoch !== mainWindowReplacementEpoch || old !== mainWindow || old.isDestroyed()
        || (options.collapsedFloatingBubble === true) !== floatingBubbleState.collapsed) {
        // An in-place expansion can supersede a collapse while capture is in
        // flight without requesting another native host. Release its snapshot.
        if (old === mainWindow && !old.isDestroyed() && !mainWindowChrome.collapsedFloatingBubble) {
          await restoreRetainedWindowState(old);
        }
        return;
      }
    }
    if (process.platform === 'win32') transfer = { old, chrome: mainWindowChrome };
    const wasFocused = old && !old.isDestroyed() ? old.isFocused() : false;
    // Build the new window first so total window count never drops to 0
    // (otherwise window-all-closed fires and quits the app on Windows).
    createWindow(bounds ?? intendedWindowBounds(old.getBounds()), {
      previousWindow: process.platform === 'win32' ? old : undefined,
      collapsedFloatingBubble: options.collapsedFloatingBubble === true,
      suppressInitialNumberAnimation: options.suppressInitialNumberAnimation === true,
      waitForContent: options.waitForContent === true,
      inactive: options.inactive === true
    });
    const next = mainWindow;
    if (process.platform === 'win32') {
      if (windowsBackdropFallback(old) !== windowsBackdropFallback(next)
        || windowsAppliedBackdrop(old) !== windowsAppliedBackdrop(next)) pushSettingsToRenderer();
      sendFloatingBubbleState();
      if (old?.isMinimized()) next.minimize();
      else if (old?.isVisible()) {
        restoreWindowMaximized(next, settings, { collapsedFloatingBubble: options.collapsedFloatingBubble === true });
        revealWindow(next, { inactive: options.focus === false || !wasFocused });
      }
      const hidden = !next.isVisible() || next.isMinimized();
      transfer = null;
      if (hidden) {
        old?.destroy();
        await restoreRetainedWindowState(next, !options.collapsedFloatingBubble);
        return;
      }
    }
    if (old && !old.isDestroyed()) {
      old.removeAllListeners('close');
      old.removeAllListeners('blur');
    }
    handoffWindow(old, next, {
      focus: options.focus === true || (options.focus !== false && wasFocused)
    });
    if (process.platform === 'win32') await restoreRetainedWindowState(next, !options.collapsedFloatingBubble);
  }).catch(async error => {
    // The retained page can already have moved when native setup fails.
    // Keep the old host usable until the replacement is ready to take over.
    if (transfer && !transfer.old.isDestroyed()) {
      mainWindow = transfer.old;
      mainWindowChrome = transfer.chrome;
      try { restoreRetainedWindowHost(mainWindow); }
      catch (restoreError) { console.warn(`[window] host rollback failed: ${restoreError.message}`); }
      // Applying settings to the hidden replacement stops the keeper. The original host
      // stayed visible, so there is no show event to restart it on rollback.
      syncTaskbarZOrder();
      // Only an expanded host captured a viewport. The opposite direction
      // keeps its snapshot for the next expansion attempt.
      if (!transfer.chrome.collapsedFloatingBubble) {
        if (epoch === mainWindowReplacementEpoch && options.collapsedFloatingBubble) {
          floatingBubbleState.collapsed = false;
          floatingBubbleState.side = null;
          sendFloatingBubbleState();
          try { if (applyNativeMaterial()) pushSettingsToRenderer(); }
          catch (restoreError) { console.warn(`[window] material rollback failed: ${restoreError.message}`); }
        }
        try { await restoreRetainedWindowState(transfer.old); }
        catch (restoreError) { console.warn(`[window] view rollback failed: ${restoreError.message}`); }
      }
    }
    console.warn(`[window] host replacement failed: ${error.message}`);
  });
  return mainWindowReplacementTask;
}

function discardFailedDashboardWindow(win, reason) {
  if (!win || win !== dashboardWindow || win.isDestroyed()) return;
  console.log(`[dashboard] ${reason}`);
  win.destroy();
}

function showDashboardWindow(win, bounds) {
  if (win.isMinimized()) win.restore();
  if (bounds) {
    const { x, y, width, height } = win.getBounds();
    if (width !== bounds.width || height !== bounds.height) {
      win.setMinimumSize(
        Math.min(bounds.width, DASHBOARD_WINDOW_LIMITS.minWidth),
        Math.min(bounds.height, DASHBOARD_WINDOW_LIMITS.minHeight)
      );
    }
    if (width !== bounds.width || height !== bounds.height
      || (bounds.x !== undefined && (x !== bounds.x || y !== bounds.y))) {
      win.setBounds(bounds);
    }
  }
  win.show();
  win.focus();
  // macOS can reposition the window as it orders it front for the first time.
  if (process.platform === 'darwin' && typeof bounds?.x === 'number') {
    const [x, y] = win.getPosition();
    if (x !== bounds.x || y !== bounds.y) win.setPosition(bounds.x, bounds.y);
  }
  sendDesktopLiveRatesToDashboard();
}

function persistDashboardWindowBounds(win) {
  if (!dashboardWindowReady || win !== dashboardWindow) return;
  const bounds = normalWindowBounds(win) || pendingDashboardWindowBounds;
  if (!bounds) return;
  pendingDashboardWindowBounds = null;
  if (!canPositionWindow()) {
    bounds.x = settings.dashboardWindowBounds?.x;
    bounds.y = settings.dashboardWindowBounds?.y;
  }
  persistWindowBounds(keepIntendedSize(bounds, restoredDashboardBounds()), 'dashboardWindowBounds');
}

function restoredDashboardBounds() {
  const saved = restoredBounds(settings?.dashboardWindowBounds, DASHBOARD_WINDOW_LIMITS);
  const bounds = saved || DEFAULT_DASHBOARD_WINDOW;
  const canPosition = canPositionWindow();
  const { workArea } = (canPosition && displayForBounds(saved)) || screen.getPrimaryDisplay();
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  if (!saved || !canPosition) return { width, height };
  const x = saved.x ?? workArea.x + Math.floor((workArea.width - width) / 2);
  const y = saved.y ?? workArea.y + Math.floor((workArea.height - height) / 2);
  return {
    x: Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height)),
    width,
    height
  };
}

function showSystemMetric(metric) {
  if (!systemMonitor || screenUiSuspended || !['sysCpu','sysRam','sysGpu','sysDisk','sysNet','sysStorage','sysFleet'].includes(metric)) return;
  const win = createDashboardWindow();
  if (dashboardWindowReady) win.webContents.send('system:focus',metric);
  else win.pendingSystemMetric = metric;
}

function createDashboardWindow({ playRecap = false } = {}) {
  if (dashboardWindow && !dashboardWindow.isDestroyed()) {
    if (playRecap) sendWhenRendererReady(dashboardWindow.webContents, 'recap:play');
    // Focus/visibility already refresh history in place. Preserve the selected
    // view, and let the initial ready event reveal a still-loading Dashboard.
    if (dashboardWindowReady) showDashboardWindow(dashboardWindow);
    return dashboardWindow;
  }
  const bounds = restoredDashboardBounds();
  const windowOptions = {
    ...bounds,
    minWidth: Math.min(bounds.width, DASHBOARD_WINDOW_LIMITS.minWidth),
    minHeight: Math.min(bounds.height, DASHBOARD_WINDOW_LIMITS.minHeight),
    frame: false,
    transparent: true,
    show: false,
    backgroundColor: '#00000000',
    ...appWindowIcon(),
    skipTaskbar: false,
    ...(process.platform === 'darwin' ? { vibrancy: 'hud', visualEffectState: 'active' } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      zoomFactor: clampZoom(previewZoomFactor ?? settings.zoomFactor)
    }
  };
  const win = new BrowserWindow(windowOptions);
  dashboardWindow = win;
  dashboardWindowReady = false;
  win.webContents.once('did-finish-load', () => applyZoomFactor(win, previewZoomFactor ?? settings.zoomFactor));
  win.webContents.on('before-input-event', (event, input) => handleZoomShortcut(event, input, win));
  updateDesktopLiveRate();
  applyWindowsChrome(win, { round: true });
  suppressLinuxSystemContextMenu(win);
  applyDashboardWindowBehavior(win);
  syncDashboardWindowsBackdrop(win);
  attachNativeMaterialVisibility(win, () => nativeMaterialOptions(settings, true));
  syncNativeMaterialVisibility(win, nativeMaterialOptions(settings, true));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (isAllowedExternalUrl(url)) shell.openExternal(url);
  });
  // Only dashboard:ready may first reveal a healthy window. Slow hub history must not
  // race a wall-clock fallback and expose the unprepared heatmap. Actual load
  // failures discard the hidden window so the next open starts cleanly.
  // Renderer crashes use the shared app recovery handler instead.
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // ERR_ABORTED is expected during reloads.
    discardFailedDashboardWindow(win, `load failed: ${errorDescription}`);
  });
  win.on('unresponsive', () => {
    if (!win.isVisible()) discardFailedDashboardWindow(win, 'renderer became unresponsive while opening');
  });
  let boundsTimer;
  const scheduleBoundsSave = () => {
    if (!dashboardWindowReady || win !== dashboardWindow) return;
    const bounds = normalWindowBounds(win);
    if (!bounds) return;
    pendingDashboardWindowBounds = bounds;
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => persistDashboardWindowBounds(win), 400);
  };
  for (const event of ['resize', 'resized', 'move', 'moved']) win.on(event, scheduleBoundsSave);
  const refreshPluginVisibility = () => pluginRuntime?.refreshWindowVisibility(win);
  win.on('hide', refreshPluginVisibility);
  win.on('minimize', refreshPluginVisibility);
  const refreshOnReveal = () => {
    const refresh = () => {
      refreshPluginVisibility();
      sendDesktopLiveRatesToDashboard();
    };
    if (dashboardStatsPushWanted()) {
      refresh();
      return;
    }
    // macOS can emit 'show' before the window reports itself visible.
    const timer = setTimeout(() => {
      if (!quitRequested && win === dashboardWindow) refresh();
    }, 50);
    timer.unref?.();
  };
  win.on('show', refreshOnReveal);
  win.on('restore', refreshOnReveal);
  win.on('close', () => persistDashboardWindowBounds(win));
  win.on('closed', () => {
    clearTimeout(boundsTimer);
    if (dashboardWindow === win) {
      dashboardWindow = null;
      dashboardWindowReady = false;
      if (!mainWindow || mainWindow.isDestroyed()) releaseRendererSnapshots();
      dashboardLiveRatesSent = null;
      pendingDashboardWindowBounds = null;
      updateDesktopLiveRate();
    }
    quitIfOnlyAuxiliaryWindowsRemain();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'dashboard', 'dashboard.html'), playRecap ? { query: { recap: 'play' } } : {})
    .catch((error) => discardFailedDashboardWindow(win, `load failed: ${error.message}`));
  return win;
}

async function getSyncedFixedPeriod(snapshotId, source, selection, request) {
  const stats = rendererSnapshots.get(snapshotId, source);
  if (selection === 'allTimeProjects') return resolveAllTimeProjects(stats, source, request);
  return resolveSyncedPeriodForStats(stats, source, selection, { includeDevicePeriods: request?.includeDevicePeriods === true });
}

async function resolveAllTimeProjects(stats, source, id) {
  if (mode !== 'sync' || source !== hubModeGeneration || typeof id !== 'string') return null;
  const revisions = stats?.allTimeProjectRevisions || {};
  const revision = Object.hasOwn(revisions, id) && revisions[id];
  const device = stats?.devices?.find(device => device.deviceId === id);
  if (!revision || !device?.allTimeProjectsOmitted || device.allTimeProjectsIncomplete || device.projectsEnabled === false) return null;
  const config = historyResolverOptions();
  const headers = config.secret ? { authorization: `Bearer ${config.secret}` } : {};
  try {
    let projects;
    if (config.hubMode === 'host') {
      const snapshot = await config.embeddedHub?.hub.getProjectPages(id);
      if (snapshot?.revision === revision) projects = Object.fromEntries(snapshot.pages.flat());
    } else if (config.hubUrl) {
      const key = JSON.stringify([source, currentHubStatsIdentity(config.hubMode), 'allTimeProjects', id, revision]);
      projects = await fixedRangeReads.read(key, abort => {
        const signal = AbortSignal.any([abort, AbortSignal.timeout(15_000)]);
        return fetchProjectPages((url, init) => fetchFromHub(url, { ...init, signal, redirect: 'error' }),
          config.hubUrl, id, revision, headers);
      });
    }
    const current = currentHubStatsCache();
    if (!projects || source !== hubModeGeneration || current && current.allTimeProjectRevisions?.[id] !== revision) return null;
    return normalizePeriod({ projects }).projects;
  } catch (_) {
    return null;
  }
}

async function resolveSyncedPeriodForStats(stats, source, selection, { loadHistory, onRangeReadMiss, accountingOnly = false, deviceId = null, includeDevicePeriods = false } = {}) {
  const revisions = stats?.fixedRangeRevisions || {};
  const legacyPeriod = selection === 'today' || selection === 'month';
  if (mode !== 'sync' || source !== hubModeGeneration || (!legacyPeriod && !fixedPeriodRangesApi.isDerived(selection))
    || (!stats?.localFixedRangeRevision && !Object.keys(revisions).length)) return null;
  const config = historyResolverOptions();
  const localDevice = stats.localFixedRangeRevision ? snapshotLocalDevices.get(stats)?.localDevice : null;
  const options = { weekStartsOn: SYNC_WEEK_STARTS_ON, now: Date.now() };
  const { sessionTitlesEnabled, modelAliases, modelAliasGrouping } = settings || {};
  const headers = config.secret ? { authorization: `Bearer ${config.secret}` } : {};
  const read = (deviceId, name, window, revision) => {
    if (config.hubMode === 'icloud') return config.icloudSync?.readFixedRange(deviceId, name, window, revision);
    if (config.hubMode === 'host') return config.embeddedHub?.hub.readFixedRange(deviceId, name, window, revision);
    if (!config.hubUrl) return null;
    const key = JSON.stringify([source, currentHubStatsIdentity(config.hubMode), deviceId, name, window.start, window.end, revision]);
    return fixedRangeReads.read(key, async (abort) => {
      const signal = AbortSignal.any([abort, AbortSignal.timeout(15_000)]);
      return fetchFixedRange(
        (url, init) => fetchFromHub(url, { ...init, signal, redirect: 'error' }),
        config.hubUrl, deviceId, name, window, headers, revision
      );
    });
  };
  let historyRead;
  const history = async (devices) => {
    if (!config.historyEnabled) return null;
    try {
      historyRead ??= loadHistory ? loadHistory() : resolveCompleteHistoryWithDevices(config);
      const resolved = await historyRead;
      return resolved && historyFallbackForDevices(selection, devices, resolved.deviceHistories, options);
    } catch (_) { return null; }
  };
  const devices = deviceId === null ? stats.devices || [] : stats.devices.filter(d => d.deviceId === deviceId);
  const fixed = legacyPeriod
    ? await resolveSyncedSessionPeriod(selection, stats.devices || [], revisions, { ...options, read })
    : await resolveSyncedFixedPeriod(selection, devices, revisions, { ...options, localDevice, read, history, onRangeReadMiss, accountingOnly, includeDevicePeriods });
  if (!fixed || source !== hubModeGeneration) return null;
  const current = config.hubMode === 'icloud'
    ? config.icloudSync?.getStats() : currentHubStatsCache();
  if (current && Object.entries(revisions).some(([id, revision]) => (
    (deviceId === null || deviceId === id) && id !== localDevice?.deviceId && current.fixedRangeRevisions?.[id] !== revision
  ))) return null;
  // Plugin accounting uses the unaliased identifiers of the other periods.
  if (accountingOnly) return fixed;
  const input = {
    periods: { [selection]: fixed.period },
    devices: fixed.devices.map(({ period, ...device }) => ({ ...device, periods: { [selection]: period } }))
  };
  const visible = sessionTitlesEnabled === false || settings?.sessionTitlesEnabled === false
    ? withoutSessionTitleStats(input) : input;
  const projected = projectModelAliasStats(visible, modelAliases, { grouping: modelAliasGrouping });
  return {
    ...fixed,
    period: projected.periods[selection],
    devices: projected.devices.map(({ periods, ...device }) => ({ ...device, period: periods[selection] }))
  };
}

async function getDashboardHistory(options = {}, loadWithDevices = () => resolveCompleteHistoryWithDevices(historyResolverOptions())) {
  const includeDevices = options?.includeDevices === true;
  const resolved = includeDevices
    ? await loadWithDevices()
    : { history: await getCompleteHistory(), deviceHistories: undefined };
  if (!resolved) return null;
  const history = resolved.history;
  const source = completeHistorySource(historyResolverOptions());
  return projectModelAliasHistory({
    ...history,
    ...(includeDevices ? { deviceHistories: resolved.deviceHistories } : {}),
    fixedPeriods: fixedPeriodHistoryMeta({
      source
    })
  }, settings?.modelAliases, { grouping: settings?.modelAliasGrouping });
}

// Plugin hosts load from their own privileged scheme, which Chromium only
// accepts before 'ready'.
registerPluginScheme(protocol);

function focusedAppWindow() {
  try {
    if (typeof BaseWindow.getFocusedWindow === 'function') {
      const focused = BaseWindow.getFocusedWindow();
      if (focused) return focused;
    }
  } catch (_) {}
  return BrowserWindow.getFocusedWindow();
}

function appIsIdleForHeapCollection() {
  // A full collection pauses main for tens of milliseconds. Defer while an app
  // window has focus. Activity elsewhere can otherwise keep GC from ever running
  // if we wait for the whole system to go idle.
  return !quitRequested && focusedAppWindow() === null;
}

function suspendScreenUi() {
  notchController?.setLocked(true);
  // Electron emits powerMonitor lock-screen/unlock-screen only on macOS and
  // Windows. Windows keeps its retained BaseWindow path, so suspension is
  // macOS-only; Linux keeps the quiet-period hibernate timer.
  if (screenUiSuspended || quitRequested || !settings?.trayMode
    || process.platform !== 'darwin' || hasDependentAppWindow()) return;
  screenUiSuspended = true;
  dockSessionExpiry.cancel();
  edgeDockController?.stop();
  notchController?.stop({ preserveSummary: true });
  hidePopover();
  hibernateMainWindow();
  // A parked history card has no owner and can be rebuilt on the next open.
  limitsHistoryController?.dispose();
}

function resumeScreenUi() {
  const wasSuspended = screenUiSuspended;
  screenUiSuspended = false;
  notchController?.setLocked(false);
  if (!wasSuspended || quitRequested) return;
  syncDockSurfaces();
  // Use cached artwork for this refresh. The normal tray update can wake the
  // main renderer later if its selected artwork requires a fresh bitmap.
  updateTrayDisplay({ wakeRenderer: false });
  if (!settings?.trayMode) focusExistingWindow();
}

app.whenReady().then(() => {
  if (!gotLock) return;
  try {
    claimCollector('widget');
  } catch (error) {
    const message = error.code === 'COLLECTOR_BUSY'
      ? translate(trayMenuLocale(), error.owner === 'agent' ? 'startup.agentBusy' : 'startup.collectorBusy')
      : error.message;
    // On macOS the ready callback can precede the native event loop.
    // Exit on the next turn so the quit request cannot be lost.
    setImmediate(() => {
      dialog.showErrorBox(APP_NAME, message);
      app.exit(1);
    });
    return;
  }
  ensureSettingsLoaded();
  const onboardingDecision = shouldShowFirstLaunchOnboarding({
    settings,
    savedSettings: onboardingReadContext.savedSettings,
    settingsFileExisted: onboardingReadContext.settingsFileExisted,
    preExistingArtifacts: onboardingReadContext.preExistingArtifacts,
    userDataDir: app.getPath('userData'),
    sharedDataDir: sharedDataDir(),
    env: process.env,
    argv: process.argv
  });
  if (onboardingDecision.shouldPersistMigration) {
    settings.onboardingCompleted = true;
    settings.onboardingVersion = ONBOARDING_VERSION;
    saveSettings();
  }
  powerMonitor.on('lock-screen', suspendScreenUi);
  powerMonitor.on('unlock-screen', resumeScreenUi);
  void sessionProxy.apply();
  // Switching the OS between light and dark repaints the taskbar underneath an
  // icon we have already handed to the shell, so the renderer has to recompose
  // it — nothing else in the app would notice the change.
  nativeTheme.on('updated', () => {
    if (applyNativeMaterial()) pushSettingsToRenderer();
    onboardingController?.notifySystemThemeChanged();
    // Rebuilds the dock only when Reduce Transparency moved its material.
    if (edgeDockController?.isRunning()) edgeDockController.sync();
    if (notchController?.isRunning()) notchController.sync();
    void pushSystemUiThemeAfterChange();
  });
  if (process.platform === 'darwin') {
    systemPreferences.subscribeWorkspaceNotification?.('NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification', () => notchController?.isRunning() && notchController.sync());
  }
  const widgetRuntime = macWidgetRuntimeSupport({
    platform: process.platform,
    osRelease: process.platform === 'darwin' ? os.release() : ''
  });
  const widgetRuntimeSupported = widgetRuntime.supported;
  const widgetRecoveryAbort = widgetRuntimeSupported ? new AbortController() : null;
  const abortWidgetRecovery = () => widgetRecoveryAbort?.abort();
  if (widgetRecoveryAbort) app.once('before-quit', abortWidgetRecovery);
  const widgetRecovery = widgetRuntimeSupported
    ? recoverMacWidgetLaunchServicesRegistration({
      platform: process.platform,
      runtimeSupported: true,
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      userDataPath: app.getPath('userData'),
      signal: widgetRecoveryAbort.signal,
      logger: (message) => console.warn(message)
    })
    : Promise.resolve({ status: 'skipped', reason: widgetRuntime.reason });
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [contentSecurityPolicyForRequest(details)]
      }
    });
  });
  applyMacActivationPolicy();
  onboardingDeferredInitialReveal = onboardingDecision.show;
  suppressInitialMainWindowReveal = onboardingDecision.show;
  startMainWindow();
  suppressInitialMainWindowReveal = false;
  idleHeapCollector = createIdleHeapCollector({
    isIdle: appIsIdleForHeapCollection,
    collectRenderers() {
      trimIdleDockRenderers();
      return collectIdleRendererHeaps();
    }
  });
  idleHeapCollector.start();
  syncLoginItemSettingFromOs();
  configureWindowToggleShortcut();
  // The retired in-app npm updater kept upstream tokscale builds here; the
  // collector no longer reads them, so drop the leftovers.
  fs.promises.rm(path.join(sharedDataDir(), 'tokscale'), { recursive: true, force: true })
    .catch((error) => console.log(`[tokscale] removing retired npm downloads failed: ${error.message}`));
  ensureTray();
  if (settings.trayMode) enterTrayMode();
  regenerateTokscalePricing();
  if (widgetRuntimeSupported) ensureMacWidgetDemand();
  startMode();
  void widgetRecovery.then((result) => {
    if (result.status !== 'completed' || widgetRecoveryAbort?.signal.aborted) return;
    const config = macWidgetConfiguration();
    if (!config) return;
    // The retained snapshot may be unchanged after an update, so publication
    // deduplication alone cannot wake the newly registered extension. Do not
    // require a recent demand heartbeat from the extension we just retired.
    requestMacWidgetReload({
      widgetKind: config.widgetKind,
      isCurrent: () => !widgetRecoveryAbort?.signal.aborted,
      logger: (message) => console.warn(message)
    });
  }).finally(() => {
    if (widgetRecoveryAbort) app.removeListener('before-quit', abortWidgetRecovery);
    if (!widgetRecoveryAbort?.signal.aborted) {
      macWidgetPublicationReady = true;
      macWidgetSnapshotController?.resume();
    }
  });
  void hydrateCodexManagedWorkspaceLabels();
  cursorAccountService().startSessionRenewal();
  if (settings.discordRpcEnabled) startDiscordRpc();
  rateCache = readRateCache();
  applyEffectiveRates();                 // use cache/defaults immediately, avoid first-paint gap
  refreshExchangeRates();                // non-blocking: only fetches when stale
  rateRefreshTimer = setInterval(() => { refreshExchangeRates(); }, 6 * 60 * 60 * 1000);
  syncDockSurfaces();
  syncSystemBinding();
  ipcMain.handle('settings:get', () => settingsForRenderer());
  ipcMain.handle('appearance:getBackgroundImage', () => getBackgroundImage(app.getPath('userData')));
  ipcMain.handle('appearance:chooseBackgroundImage', async (event) => {
    /** @type {import('electron').OpenDialogOptions} */
    const options = {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg'] }]
    };
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : actionWindowForEvent(BrowserWindow, event, null);
    const result = await (owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options));
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    return { bytes: await importBackgroundImage(result.filePaths[0], app.getPath('userData'), nativeImage) };
  });
  ipcMain.handle('appearance:clearBackgroundImage', async () => {
    await clearBackgroundImage(app.getPath('userData'));
    return true;
  });

  desktopSubscriptions.registerIpc(ipcMain);
  const isLeaderboardPage = event => [mainWindow, dashboardWindow].some(win =>
    win && !win.isDestroyed() && event.senderFrame === win.webContents.mainFrame);
  const rankingUrl = leaderboardUrl(process.env.TOKEN_MONITOR_LEADERBOARD_URL);
  leaderboard = connectLeaderboard({
    url: rankingUrl,
    // Undici cannot inherit Chromium's proxy or PAC routing.
    socketDirect: leaderboardSessionsEnabled(rankingUrl, process.env.TOKEN_MONITOR_LEADERBOARD_SESSIONS) ? async () => {
      if (networkProxySource(settings || {}, process.env) !== 'system') return false;
      await sessionProxy.ensureReady();
      const route = await session.defaultSession.resolveProxy(rankingUrl.replace(/^http/, 'ws') + '/v1/session');
      return route === 'DIRECT' && networkProxySource(settings || {}, process.env) === 'system';
    } : undefined,
    onOpened: widgetInvites.leaderboardSeen,
    userData: app.getPath('userData'), fetch: electronLimitsFetch(), ipcMain,
    openExternal: (url) => shell.openExternal(url), getCredentialStore: ensureCredentialStore,
    language: trayMenuLocale,
    localDeviceId: () => settings.deviceId,
    historyState: () => leaderboardHistoryState(leaderboardHistoryOptions(), settings.deviceId),
    loadDevices: () => resolveLeaderboardDevices(leaderboardHistoryOptions(), settings.deviceId),
    lookupPrice: lookupModelPricing,
    isOwnPage: isLeaderboardPage,
    push: (status) => {
      sendMainWindowEvent('leaderboard:push', status);
      if (dashboardWindow && !dashboardWindow.isDestroyed()) sendWhenRendererReady(dashboardWindow.webContents, 'leaderboard:push', status);
    }
  });

  ipcMain.handle('sessionUsageArchive:clear', async () => {
    // A worker-hosted collector writes both archives from its own thread, so it
    // has to be gone before they are deleted or its next tick writes them back.
    stopLocalCollector();
    stopSyncCollector();
    await whenUsageHostsIdle();
    try {
      sessionUsageArchiveStore.clear();
      clearDailyHistoryArchive();
      usageTransform.reset();
      localArchivedSessionCount.archiveCleared();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      startMode();
      pushSettingsToRenderer();
    }
  });
  ipcMain.handle('pricing:lookup', async (_event, modelId) => {
    try {
      return { ok: true, result: await lookupModelPricing(modelId) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  applySyncSettingsPatch = applySettingsPatch;
  ipcMain.handle('syncContent:status', (_event, refresh = true) => refresh ? getSyncContentRuntime().refresh() : getSyncContentRuntime().status());
  ipcMain.handle('syncContent:preview', (_event, kind) => getSyncContentRuntime().preview(kind));
  ipcMain.handle('syncContent:configure', (_event, options) => getSyncContentRuntime().configure(options));
  ipcMain.handle('syncContent:retryCleanup', () => getSyncContentRuntime().retryCleanup());
  const credentialCommands = createCredentialCommands({
    allowRetainedFixedCredentials: true,
    getSettings: () => settings,
    applySettingsPatch: applyCredentialSettingsPatch,
    probeDeps: credentialProbeDeps
  });
  accountSlotService = createAccountSlotService({
    getSettings: () => settings,
    ownerWrite: (provider, patch, legacyMetadata, legacyWrites) => {
      const store = legacyMetadata !== undefined && provider !== 'minimax' ? ensureCredentialStore() : null;
      const previousDocument = store?.readDocument();
      const previousSettings = settings;
      try {
        if (store) {
          const document = structuredClone(previousDocument);
          const records = document.credentials.providers?.[provider]?.accounts;
          for (const { id, credential } of legacyWrites) {
            if (!records) throw new Error('Legacy credential context missing');
            if (credential === null) delete records[id];
            else records[id] = { ...records[id], [provider === 'claude' ? 'cookie' : 'credentials']: credential };
          }
          store.writeDocument(document);
        }
        const legacyPatch = legacyMetadata === undefined ? {} : (provider === 'minimax'
          ? { minimaxApiProfiles: legacyMetadata, minimaxApiKey: '' }
          : { [`${provider}ManagedAccounts`]: legacyMetadata });
        settings = { ...settings, ...patch, ...legacyPatch };
        saveSettings({ throwOnError: true });
      } catch (error) {
        settings = previousSettings;
        store?.writeDocument(previousDocument);
        throw error;
      }
    },
    presentationAccounts: async (provider, operation) => {
      const rows = [...(localStats?.limits?.providers || []), ...(latestStats?.limits?.providers || [])].filter(row => row.provider === provider);
      if (operation === 'planLabel') return rows.filter(supportsManualPlanLabel).map(row => row.accountKey);
      if (provider === 'codex') rows.push(...codexAccountsForRenderer());
      if (provider === 'cursor') rows.push(...cursorAccountService().presentationAccounts());
      if (provider === 'mimo') rows.push(...mimoAccountsForRenderer());
      if (provider === 'opencode') {
        const result = await opencodeAccountService().getProfiles();
        rows.push(...Object.values(result?.profiles || {}));
        if (result?.ambientAccountKey) rows.push({ accountKey: result.ambientAccountKey });
      }
      if (provider === 'thirdparty') {
        const result = await thirdpartyAccountService().getProfiles();
        rows.push(...Object.values(result?.profiles || {}));
        if (result?.environmentAccountKey) rows.push({ accountKey: result.environmentAccountKey });
      }
      return rows.map(row => row.accountKey || row.canonicalAccountKey).filter(Boolean);
    },
    write: (patch) => {
      const { limitProviders, limitsEnabled, ...slotPatch } = patch;
      const refreshPlans = patch.limitAccountPresentation && planLabelsChanged(patch.limitAccountPresentation);
      settings = { ...settings, ...slotPatch };
      saveSettings({ throwOnError: true });
      if (patch.limitAccountPresentation) pushSettingsToRenderer();
      if (refreshPlans) refreshLimitStatsPresentation();
      // Turning a provider on takes the ordinary settings path (selection
      // normalization, runtime start) and is published to the renderer.
      // The account is already durable here: an activation failure is reported
      // but must not turn the save into a failure the user retries as a duplicate.
      if (limitProviders !== undefined && (limitProviders !== settings.limitProviders || limitsEnabled !== settings.limitsEnabled)) {
        try {
          applySettingsPatch({ limitProviders, limitsEnabled });
        } catch (error) {
          console.error(`[limits] could not turn on collection after saving an account: ${error?.message || error}`);
        }
      }
    },
    owners: {
      claude: (id, operation, value) => operation === 'remove' ? claudeAccountService().removeAccount(id) : claudeAccountService().setAccountEnabled(id, value),
      workbuddy: (id, operation, value) => operation === 'remove' ? workbuddyAccountService().removeAccount(id) : workbuddyAccountService().setAccountEnabled(id, value),
      antigravity: (id, operation, value) => operation === 'remove' ? antigravityAccountService().removeAntigravityManagedAccount(id) : antigravityAccountService().setAntigravityManagedAccountEnabled(id, value)
    },
    onPresentation: (operations) => getAccountPresentationSync().publish(operations),
    probeDeps: credentialProbeDeps,
    onChanged: (provider, change) => {
      deviceRuntimeHandle?.reconfigureLimits(electronLimitsConfig());
      // A rename or reorder is re-projected by the reconfigure above; asking the
      // provider again would only spend its rate limit.
      if (change?.refresh === false) return;
      if (deviceRuntimeHandle) return invalidateAccountSlotChange(deviceRuntimeHandle, provider, change);
      // No runtime yet: the retired accounts are cleared once one starts.
      for (const accountKey of change?.retiredAccountKeys || []) {
        void queueLimitInvalidation({ provider, accountKey }, 'settings-change', { clear: true, refresh: false });
      }
    }
  });
  for (const operation of ['list', 'add', 'replace', 'rename', 'setEnabled', 'remove', 'move', 'presentation']) {
    ipcMain.handle(`limits:accountSlots:${operation}`, (_event, ...args) => accountSlotService[operation](...args));
  }
  // Resolves only once a worker-hosted transform runs with the saved settings:
  // pausing the session archive must not be reported done while the worker can
  // still capture under the old value.
  ipcMain.handle('settings:update', async (event, patch) => {
    const finishPluginChange = await pluginRuntime?.beforeSettingsChange(event, patch);
    assertPluginSkinRequest(event, patch);
    const contentRuntime = getSyncContentRuntime();
    const sharedEdit = patch.modelAliases !== undefined || patch.modelAliasGrouping !== undefined
      || patch.customModelPricing !== undefined;
    const settingsIdentity = contentRuntime.status().identity;
    await contentRuntime.publishPatch(patch, patch?.syncContentBase);
    if (sharedEdit && settingsIdentity !== contentRuntime.status().identity) throw new Error('hub_changed');
    assertPluginSkinRequest(event, patch);
    let dotsVisibilityApplied = Promise.resolve();
    applySettingsPatch(patch, (refresh) => { dotsVisibilityApplied = refresh; });
    await latestUsageHost?.transformSettingsApplied?.();
    await dotsVisibilityApplied;
    await finishPluginChange?.();
    // Other settings writes may finish while this visibility projection waits.
    // Return the latest saved selection rather than restoring an older one.
    return settingsForRenderer();
  });
  async function applyCredentialSettingsPatch(patch, { provider }) {
    const refreshes = [];
    applySettingsPatch(patch, undefined, {
      ensureLimitProvider: provider,
      onLimitsRefresh: (_scope, refresh) => refreshes.push(refresh)
    });
    // The write is already durable; a refresh failure must not report it as an
    // unsuccessful save or launch a second check from the renderer.
    await Promise.all(refreshes).catch((error) => {
      console.log(`[limits-runtime] credential refresh failed: ${error.message}`);
    });
    return settingsForRenderer();
  }

  // The settings:update body, named so a credential save persists through the
  // exact same normalization, runtime reconfigure and limit invalidation.
  function applySettingsPatch(patch, onDotsVisibilityRefresh = () => {}, limitContext = {}) {
    patch = prepareHubProfilePatch(settings, patch);
    if (patch.hubHostHttpsUrl !== undefined) {
      patch = { ...patch, hubHostHttpsUrl: normalizeHubHostHttpsUrl(patch.hubHostHttpsUrl) };
    }
    const skinSelection = preparePluginSkinSettings(patch, settings, pluginRuntime);
    patch = skinSelection.patch;
    const contentRuntime = getSyncContentRuntime();
    credentialCommands.noteSettingsPatch(patch);
    minimaxApiKeys.noteSettingsPatch(patch);
    const previousSettingsState = settings;
    const previousRuntimeSettings = JSON.parse(JSON.stringify(settings));
    const previousClients = settings.clients;
    const previousStartAtLogin = settings.startAtLogin;
    const previousAutomaticAppUpdates = settings.automaticAppUpdates;
    const previousCustomModelPricing = JSON.stringify(settings.customModelPricing || []);
    const previousProxyKey = JSON.stringify([settings.proxyUrl || '', settings.noProxy || '']);
    const normalizedCurrency = patch.currency !== undefined ? normalizeCurrency(patch.currency, settings.currency) : normalizeCurrency(settings.currency);
    const normalizedPatch = { ...patch, currency: normalizedCurrency };
    // Only the dedicated system monitor settings IPC can grant publication.
    delete normalizedPatch.systemShareTarget;
    if ('systemMonitorEnabled' in normalizedPatch) {
      normalizedPatch.systemMonitorEnabled = patch.systemMonitorEnabled === true;
      // Turning monitoring back on never renews an earlier sharing grant.
      if (!normalizedPatch.systemMonitorEnabled || settings.systemMonitorEnabled !== true) normalizedPatch.systemShareTarget = null;
    }
    delete normalizedPatch.antigravityLocalLimitsEnabled;
    // Only Cursor's explicit account lifecycle can assign manual ownership.
    delete normalizedPatch.cursorManualAccountIds;
    delete normalizedPatch.antigravityLocalAccount;
    delete normalizedPatch.windowMaximized;
    delete normalizedPatch.workbuddyEndpoint;
    delete normalizedPatch.workbuddyLocalAppEnabled;
    delete normalizedPatch.customModelPricing;
    delete normalizedPatch.syncContentState;
    delete normalizedPatch.syncContentStatus;
    delete normalizedPatch.syncContentBase;
    delete normalizedPatch.pluginStates;
    delete normalizedPatch.pluginInitialSetup;
    delete normalizedPatch.pluginContentSelections;
    delete normalizedPatch.pluginContentOrder;
    // Account fields declared persist:'never' (managed account lists, profile
    // maps, workbuddy session fields) are stripped by the registry walk below.
    normalizeAccountPatch(patch, normalizedPatch);
    // Subscriptions go through subscriptions:save, which knows whether this
    // device owns the list or shares it with a hub. The explicit fields further
    // down are what actually hold the line — they are applied after the spread
    // and source from settings — but stripping the keys here keeps a future
    // reorder from quietly turning the spread back into a second way in.
    delete normalizedPatch.subscriptions;
    delete normalizedPatch.subscriptionsOrphaned;
    delete normalizedPatch.subscriptionsCacheHub;
    delete normalizedPatch.icloudWriterId;
    // Presentation writes use the serialized account command lane.
    delete normalizedPatch.limitAccountPresentation;
    delete normalizedPatch.limitAccountPresentationCacheIdentity;
    delete normalizedPatch.limitAccountPresentationPending;
    // Derived for the renderer from the hub document, not settings. Persisting a
    // copy would leave a key on disk that describes a hub as of whenever a form
    // was last saved, waiting to be mistaken for the real thing.
    delete normalizedPatch.subscriptionsShared;
    delete normalizedPatch.subscriptionsHub;
    delete normalizedPatch.subscriptionsUpdatedAt;
    const sessionUsageArchiveEnabled = parseBoolean(patch.sessionUsageArchiveEnabled ?? settings.sessionUsageArchiveEnabled, true);
    if (patch.clients !== undefined) {
      normalizedPatch.clients = clientsCsvForSetting(patch.clients, '');
      assertClientArchiveCaptureReady(normalizedPatch.clients, sessionUsageArchiveEnabled);
    }
    if (patch.customScanPaths !== undefined) {
      const limitError = customScanPathLimitError(patch.customScanPaths);
      if (limitError) throw new Error(limitError);
      normalizedPatch.customScanPaths = normalizeCustomScanPaths(patch.customScanPaths);
    }
    if (patch.proxyUrl !== undefined) {
      const proxyError = proxyUrlError(patch.proxyUrl);
      if (proxyError) throw new Error(proxyError);
    }
    if (patch.noProxy !== undefined) {
      const bypassError = noProxyError(patch.noProxy);
      if (bypassError) throw new Error(bypassError);
    }
    if (patch.deviceIconOverrides !== undefined) normalizedPatch.deviceIconOverrides = require('./renderer/deviceIcons').normalizeDeviceIconOverrides(patch.deviceIconOverrides);
    if (patch.syncUploadIntervalMs !== undefined) normalizedPatch.syncUploadIntervalMs = normalizeSyncUploadIntervalMs(patch.syncUploadIntervalMs, settings.syncUploadIntervalMs);
    Object.assign(normalizedPatch, normalizeDashboardPatch(patch, settings, process.platform));
    // The history card writes its own window choice per provider; anything else
    // saved here keeps the stored value rather than clearing it.
    if (patch.limitsHistoryWindows !== undefined) normalizedPatch.limitsHistoryWindows = normalizeLimitsHistoryWindows(patch.limitsHistoryWindows);
    settings = {
      ...settings,
      ...normalizedPatch,
      hubMode: patch.hubMode !== undefined
        ? normalizeHubMode(patch.hubMode, settings.hubMode, process.platform)
        : normalizeHubMode(settings.hubMode, 'local', process.platform),
      hubHostPort: patch.hubHostPort !== undefined ? normalizeHubPort(patch.hubHostPort, settings.hubHostPort) : settings.hubHostPort,
      hubHostSecret: patch.hubHostSecret !== undefined ? String(patch.hubHostSecret) : settings.hubHostSecret,
      hubSyncSessionTitles: parseBoolean(patch.hubSyncSessionTitles ?? settings.hubSyncSessionTitles, false),
      syncContentState: normalizeSyncContentState(settings.syncContentState),
      deviceId: (patch.deviceId !== undefined ? String(patch.deviceId).trim() : settings.deviceId) || defaultDeviceId(),
      clients: patch.clients !== undefined ? clientsCsvForSetting(patch.clients, '') : clientsCsvForSetting(settings.clients, DEFAULT_CLIENTS),
      codexDotsEnabled: parseBoolean(patch.codexDotsEnabled ?? settings.codexDotsEnabled, false),
      codexCloudEnabled: parseBoolean(patch.codexCloudEnabled ?? settings.codexCloudEnabled, false),
      codexDotsVisible: parseBoolean(patch.codexDotsVisible ?? settings.codexDotsVisible, true),
      customScanPaths: normalizeCustomScanPaths(patch.customScanPaths ?? settings.customScanPaths),
      refreshMs: Math.max(5000, Number(patch.refreshMs ?? settings.refreshMs ?? 15000)),
      ...normalizeAppearancePatch(patch, settings),
      ...normalizeWindowPatch(settings, normalizedPatch),
      ...normalizeNotchPreferences(settings, patch),
      ...normalizeEdgeDockPreferences(settings, patch),
      pluginDashboard: pluginPlacements.normalizeDashboard(patch.pluginDashboard ?? settings.pluginDashboard),
      pluginMainPages: pluginPlacements.normalizeRefList('pluginMainPages' in (patch || {}) ? patch.pluginMainPages : settings.pluginMainPages, 32),
      pluginsEnabled: parseBoolean(patch.pluginsEnabled ?? settings.pluginsEnabled, true),
      // Consent is written only by the plugin manager (plugins:setEnabled),
      // never by a generic settings patch from a renderer.
      pluginStates: normalizePluginStates(settings.pluginStates),
      pluginAuthorSkin: skinSelection.authorSkin,
      discordRpcEnabled: patch.discordRpcEnabled ?? settings.discordRpcEnabled ?? false,
      limitsEnabled: parseBoolean(patch.limitsEnabled ?? settings.limitsEnabled, true),
      // Sourced from settings only, never from the patch: subscriptions:save is
      // the one write path, because it knows whether this device owns the list
      // or shares it with a hub. Reading the patch here would let any caller
      // fork the shared list past that decision.
      ...desktopSubscriptions.forPersistence(),
      icloudWriterId: String(settings.icloudWriterId || ''),
      limitProviders: patch.limitProviders !== undefined ? migrateLimitProviders(patch.limitProviders) : settings.limitProviders,
      limitProviderOrder: patch.limitProviderOrder !== undefined ? migrateLimitProviderOrder(patch.limitProviderOrder) : settings.limitProviderOrder,
      ...normalizeViewPatch(patch, settings),
      historyEnabled: parseBoolean(patch.historyEnabled ?? settings.historyEnabled, false),
      projectsEnabled: parseBoolean(patch.projectsEnabled ?? settings.projectsEnabled, true),
      historyIntervalMs: normalizeHistoryIntervalMs(patch.historyIntervalMs ?? settings.historyIntervalMs),
      sessionUsageArchiveEnabled,
      wslScanEnabled: parseBoolean(patch.wslScanEnabled ?? settings.wslScanEnabled, false),
      ...normalizeCollectionPreferences(patch, settings),
      syncUploadIntervalMs: normalizeSyncUploadIntervalMs(patch.syncUploadIntervalMs ?? settings.syncUploadIntervalMs),
      serviceProviderDisplayOrder: patch.serviceProviderDisplayOrder !== undefined ? String(patch.serviceProviderDisplayOrder || '') : (settings.serviceProviderDisplayOrder || ''),
      hiddenServiceProviders: patch.hiddenServiceProviders !== undefined ? String(patch.hiddenServiceProviders || '') : (settings.hiddenServiceProviders || ''),
      serviceStatusRefreshMs: normalizeServiceStatusRefreshMs(patch.serviceStatusRefreshMs ?? settings.serviceStatusRefreshMs),
      limitsRefreshMode: normalizeLimitsRefreshMode(patch.limitsRefreshMode ?? settings.limitsRefreshMode),
      limitsRefreshMs: normalizeLimitsRefreshMs(patch.limitsRefreshMs ?? settings.limitsRefreshMs),
      showLimitSource: parseBoolean(patch.showLimitSource ?? settings.showLimitSource, false),
      maskLimitAccountEmails: parseBoolean(patch.maskLimitAccountEmails ?? settings.maskLimitAccountEmails, false),
      limitsHistoryOpenMode: normalizeHistoryOpenMode(patch.limitsHistoryOpenMode ?? settings.limitsHistoryOpenMode),
      claudePrepaidBalanceEnabled: parseBoolean(patch.claudePrepaidBalanceEnabled ?? settings.claudePrepaidBalanceEnabled, true),
      claudeCliFallbackEnabled: parseBoolean(patch.claudeCliFallbackEnabled ?? settings.claudeCliFallbackEnabled, true),
      antigravityQuotaSource: normalizeAntigravityQuotaSource(patch.antigravityQuotaSource ?? settings.antigravityQuotaSource),
      codexResetForecastEnabled: parseBoolean(patch.codexResetForecastEnabled ?? settings.codexResetForecastEnabled, false),
      workbuddyQuotaTotalEnabled: parseBoolean(patch.workbuddyQuotaTotalEnabled ?? settings.workbuddyQuotaTotalEnabled, false),
      showCodexAdditionalLimits: parseBoolean(patch.showCodexAdditionalLimits ?? settings.showCodexAdditionalLimits, true),
      opencodeAmbientEnabled: parseBoolean(patch.opencodeAmbientEnabled ?? settings.opencodeAmbientEnabled, true),
      opencodeLocalLimitsEnabled: parseBoolean(patch.opencodeLocalLimitsEnabled ?? settings.opencodeLocalLimitsEnabled, false),
      showLimitUsed: parseBoolean(patch.showLimitUsed ?? settings.showLimitUsed, false),
      currency: normalizedCurrency,
      currencyRates: patch.currencyRates !== undefined ? normalizeCurrencyOverrides(patch.currencyRates) : normalizeCurrencyOverrides(settings.currencyRates),
      language: patch.language !== undefined ? normalizeLanguageSetting(patch.language, settings.language) : normalizeLanguageSetting(settings.language),
      startAtLogin: loginItemEnabledHere() ? parseBoolean(patch.startAtLogin ?? settings.startAtLogin, false) : false,
      onboardingCompleted: parseBoolean(patch.onboardingCompleted ?? settings.onboardingCompleted, false),
      onboardingVersion: Math.max(0, Math.round(Number(patch.onboardingVersion ?? settings.onboardingVersion) || 0)),
      automaticAppUpdates: parseBoolean(patch.automaticAppUpdates ?? settings.automaticAppUpdates, false),
      // A hand-edited settings.json value the form would refuse is kept as-is
      // so the transport fails closed on it rather than silently going direct.
      proxyUrl: patch.proxyUrl !== undefined ? normalizeProxyUrl(patch.proxyUrl) : String(settings.proxyUrl || ''),
      noProxy: patch.noProxy !== undefined ? normalizeNoProxy(patch.noProxy) : String(settings.noProxy || ''),
      ...finalAccountSettings(patch, settings),
      customModelPricing: patch.customModelPricing !== undefined
        ? normalizeCustomPricingSetting(patch.customModelPricing)
        : normalizeCustomPricingSetting(settings.customModelPricing)
    };
    retainIcloudDeviceIdentity(previousSettingsState, settings);
    settings.archivedClientUsage = normalizeArchivedClientUsage(settings.archivedClientUsage);
    if (settings.clients !== previousClients) updateArchivedClientUsage(previousClients, settings.clients);
    delete settings.edgeDrawerEnabled;
    const nextSettingsState = settings;
    settings = previousSettingsState;
    try {
      // Journal the previous title context and OFF while the old connection is
      // still active. No replacement credentials/device may commit before this.
      contentRuntime.beforeDestinationChange(syncContentContext(nextSettingsState));
      nextSettingsState.syncContentState = normalizeSyncContentState(settings.syncContentState);
      settings = nextSettingsState;
      saveSettings({ throwOnError: true });
    } catch (error) {
      // Keep any OFF/cleanup journal already committed by the preflight.
      settings = { ...previousSettingsState,
        syncContentState: normalizeSyncContentState(persistedSettingsSnapshot?.syncContentState || settings.syncContentState) };
      throw error;
    }
    const windowChange = queueWindowChange(previousRuntimeSettings);
    contentRuntime.invalidate();
    const receiverPermissionChanged = settings.hubSyncSessionTitles !== previousSettingsState.hubSyncSessionTitles;
    if (receiverPermissionChanged) contentRuntime.receiverPermissionChanged(settings.hubSyncSessionTitles);
    // A worker-hosted transform holds its own copy of the settings it reads.
    // Update it now rather than when the usage reconfigure settles: pausing the
    // session archive must stop captures from the next summary on.
    latestUsageHost?.updateTransformSettings?.(usageTransformSettings(settings));
    if (patch?.limitProviders !== undefined) initialLimitProvidersPending = false;
    if (JSON.stringify(settings.customModelPricing || []) !== previousCustomModelPricing) {
      regenerateTokscalePricing();
      refreshAfterPricingChange();
    }
    configureWindowToggleShortcut();
    if (settings.startAtLogin !== previousStartAtLogin) {
      settings.startAtLogin = applyLoginItem(settings.startAtLogin);
      saveSettings({ throwOnError: true });
    }
    // Every save re-applies, so re-saving the same proxy retries a session
    // apply that failed earlier. Every provider answer so far came over the
    // previous route; ask again over the new one instead of waiting out each
    // provider's interval.
    const proxySettingChanged = JSON.stringify([settings.proxyUrl || '', settings.noProxy || '']) !== previousProxyKey;
    void sessionProxy.apply().then((sessionChanged) => {
      if (sessionChanged && !proxySettingChanged) leaderboard?.disconnect();
      if (proxySettingChanged || sessionChanged) return queueLimitInvalidation({ all: true }, 'settings-change');
      return null;
    }).catch((error) => console.log(`[limits-runtime] proxy refresh failed: ${error.message}`));
    if (proxySettingChanged) leaderboard?.disconnect();
    if (settings.automaticAppUpdates && !previousAutomaticAppUpdates) {
      runAppUpdateCheck({ bypassCooldown: true }).catch(() => {});
    }
    if (patch.zoomFactor !== undefined) {
      previewZoomFactor = null;
      applyZoomFactor();
      applyZoomFactor(dashboardWindow);
    }
    const publication = planSettingsPublication(previousRuntimeSettings, settings, patch);
    if (publication.ratesTouched) {
      if (rateCache === null) rateCache = readRateCache();
      applyEffectiveRates();
    }
    if (settings.discordRpcEnabled !== previousRuntimeSettings.discordRpcEnabled) {
      if (settings.discordRpcEnabled) startDiscordRpc();
      else stopDiscordRpc();
    }
    if (settings.discordRpcEnabled && latestStats && (!previousRuntimeSettings.discordRpcEnabled || publication.formatChanged)) {
      updateDiscordRpcDisplay(latestStats);
    }
    applySavedWindowSettings(windowChange);
    applyNativeMaterial();
    const runtimeChange = classifySettingsChange(previousRuntimeSettings, settings);
    const widgetHistorySourceChanged = previousRuntimeSettings.historyEnabled !== settings.historyEnabled;
    if (widgetHistorySourceChanged && !runtimeChange.modeStructural) {
      refreshMacWidgetHistorySource();
    }
    if (widgetHistorySourceChanged) leaderboard?.historyChanged();
    const limitInvalidations = settingsLimitInvalidationPlan(runtimeChange, limitContext.ensureLimitProvider);
    if (runtimeChange.modeStructural || (receiverPermissionChanged && settings.hubMode === 'host')) {
      for (const { scope, reason, options } of limitInvalidations) {
        rememberPendingLimitInvalidation(scope, reason, options);
        limitContext.onLimitsRefresh?.(scope, Promise.resolve({ queued: true }));
      }
      startMode();
    } else if (runtimeChange.sinkStructural) {
      for (const { scope, reason, options } of limitInvalidations) {
        rememberPendingLimitInvalidation(scope, reason, options);
        limitContext.onLimitsRefresh?.(scope, Promise.resolve({ queued: true }));
      }
      restartDeviceRuntimeForMode();
    } else {
      if (runtimeChange.usageStructural) {
        reconfigureUsageRuntimeForMode();
      } else if (previousRuntimeSettings.codexDotsVisible !== settings.codexDotsVisible) {
        const dotsVisibilityApplied = Promise.resolve(deviceRuntimeHandle?.setCodexDotsVisible(settings.codexDotsVisible));
        onDotsVisibilityRefresh(dotsVisibilityApplied);
        // Keep failure observable to settings:update without an unhandled
        // rejection for callers that use the synchronous settings path.
        dotsVisibilityApplied.catch((error) => {
          console.log(`[collector] Dots visibility refresh failed: ${error.message}`);
        });
      }
      if (runtimeChange.limitsReconfigure && deviceRuntimeHandle) {
        deviceRuntimeHandle.reconfigureLimits(electronLimitsConfig());
      }
      for (const { scope, reason, options } of limitInvalidations) {
        const refresh = queueLimitInvalidation(scope, reason, options);
        limitContext.onLimitsRefresh?.(scope, refresh);
        void refresh.catch((error) => {
          console.log(`[limits-runtime] settings refresh failed: ${error.message}`);
        });
      }
    }
    if (proxySettingChanged && !runtimeChange.modeStructural && settings.hubMode === 'client' && !sourceLifecycle.pending) {
      void startStatsStream();
    }
    applySavedTraySettings(windowChange);
    scheduleHiddenWindowsTrayHibernate();
    publishSettingsChange(publication);
  }
  ipcMain.handle('appearance:preview', (event, patch) => {
    // Other document windows retain their saved theme; glass previews
    // also reach the floating surfaces so the range control has one meaning.
    const win = BrowserWindow.fromWebContents(event.sender);
    syncNativeMaterialVisibility(win, nativeMaterialOptions({ ...settings, ...patch }, win === dashboardWindow));
    if (win === mainWindow || win === dashboardWindow) previewDockAppearance(patch);
    if (patch && patch.zoomFactor !== undefined) {
      const zoomFactor = clampZoom(patch.zoomFactor);
      previewZoomFactor = zoomFactor;
      for (const target of [mainWindow, dashboardWindow]) {
        if (target && !target.isDestroyed()) target.webContents.setZoomFactor(zoomFactor);
      }
    }
    if (patch && patch.edgeDockCustomScale !== undefined && edgeDockController?.isRunning()) {
      edgeDockController.previewScale(patch.edgeDockCustomScale);
    }
    if (patch && patch.edgeDockBubbleCustomScale !== undefined && edgeDockController?.isRunning()) {
      edgeDockController.previewScale(patch.edgeDockBubbleCustomScale, 'bubble');
    }
    if (patch && patch.notchCustomScale !== undefined && notchController?.isRunning()) {
      notchController.previewScale(patch.notchCustomScale);
    }
    return true;
  });
  ipcMain.on('window:viewState', (_event, patch) => {
    updateRendererViewState(patch);
  });
  ipcMain.handle('floatingBubble:expand', () => expandFloatingBubble());
  ipcMain.handle('floatingBubble:peek', () => expandFloatingBubble({ focus: false }));
  ipcMain.handle('floatingBubble:collapseIfIdle', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (floatingBubbleState.collapsed || !canUseFloatingBubble(settings)) return false;
    if (mainWindow.isFocused()) return false; // promoted to a focused window; let blur handle collapse
    const bounds = mainWindow.getBounds();
    if (typeof screen.getCursorScreenPoint === 'function') {
      const pt = screen.getCursorScreenPoint();
      const inside = pt.x >= bounds.x && pt.x < bounds.x + bounds.width &&
        pt.y >= bounds.y && pt.y < bounds.y + bounds.height;
      if (inside) return false; // cursor returned during the grace window
    }
    // A hover peek never receives focus and never blurs, so a stale suppress flag
    // must not be allowed to wedge it open.
    floatingBubbleState.suppressNextCollapse = false;
    return maybeCollapseFloatingBubble(bounds);
  });
  ipcMain.handle('floatingBubble:setCollapsedSize', (event, size) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
        !floatingBubbleState.collapsed || !canUseFloatingBubble(settings)) return false;
    const current = mainWindow.getBounds();
    const display = displayForBounds(current);
    if (!display) return false;
    const measured = size && bubbleSizeForDisplay(display, size);
    if (!measured) return false;
    floatingBubbleState.measuredSize = size;
    floatingBubbleState.contentSize = measured;
    const { width, height } = measured;
    if (draggingBubbleWindow) return true;
    // Compare intended dimensions, not enclosing DIP bounds on fractional displays.
    const previous = floatingBubbleState.collapsedBounds;
    if (previous?.width === width && previous.height === height) return true;
    const area = collapsedAreaForDisplay(display);
    const target = collapsedFloatingBubbleBounds(current, area, {
      margin: collapsedMargin(), collapsedBounds: current, handleWidth: width, handleHeight: height
    });
    if (!target) return false;
    applyCollapsedFloatingBubbleLimits(target);
    applyFloatingBubbleBounds(mainWindow, target);
    updateBubblePosition(target, area);
    persistWindowBounds(target, 'floatingBubbleBounds');
    return true;
  });
  ipcMain.handle('floatingBubble:dragWindows', async (event, offset) => {
    const win = mainWindow;
    if (process.platform !== 'win32' || !win || win.isDestroyed() || event.sender !== win.webContents ||
        !floatingBubbleState.collapsed || draggingBubbleWindow || !primaryButtonDown() ||
        !Number.isFinite(offset?.offsetRatioX) || !Number.isFinite(offset?.offsetRatioY)) return false;
    const cursor = screen.getCursorScreenPoint();
    const display = displayForPoint(cursor);
    if (!display) return false;
    const bounds = win.getBounds();
    const initialSize = floatingBubbleState.contentSize;
    // Moving with setPosition round-trips the enclosing DIP bounds, which
    // can grow a fractional-scale window on every drag. Keep its layout size.
    const anchor = dragFloatingBubbleBounds({ ...bounds, ...initialSize }, collapsedAreaForDisplay(display), cursor, offset, collapsedMargin());
    if (!anchor) return false;
    draggingBubbleWindow = win;
    stopPersistBoundsTimer();
    try {
      // Windows starts at the current pointer. Include the distance already
      // travelled while distinguishing a drag from a click.
      win.setBounds(anchor, false);
      return await dragWindowsBubble(win);
    } finally {
      draggingBubbleWindow = null;
      if (win === mainWindow && !win.isDestroyed() && floatingBubbleState.collapsed) {
        finishWindowsBubbleDrag(win, initialSize);
      }
    }
  });
  ipcMain.handle('floatingBubble:move', (_event, delta) => {
    if (!mainWindow || mainWindow.isDestroyed() || !floatingBubbleState.collapsed) return false;
    const current = mainWindow.getBounds();
    const hasDragOffset = delta && (
      Object.hasOwn(delta, 'offsetX') ||
      Object.hasOwn(delta, 'offsetY') ||
      Object.hasOwn(delta, 'offsetRatioX') ||
      Object.hasOwn(delta, 'offsetRatioY')
    );
    const drop = Number.isFinite(delta?.dropX) && Number.isFinite(delta?.dropY)
      ? { x: Math.round(delta.dropX), y: Math.round(delta.dropY) } : null;
    const cursor = drop || (hasDragOffset && typeof screen.getCursorScreenPoint === 'function'
      ? screen.getCursorScreenPoint() : null);
    const display = (cursor && displayForPoint(cursor)) || displayForBounds(current);
    if (!display) return false;
    const collapsedArea = collapsedAreaForDisplay(display);
    const margin = collapsedMargin();
    const size = bubbleSizeForDisplay(display);
    const layoutBounds = floatingBubbleLayoutBounds(current, size, floatingBubbleState.collapsedBounds);
    const target = cursor
      ? dragFloatingBubbleBounds(layoutBounds, collapsedArea, cursor, delta, margin)
      : moveFloatingBubbleBounds(layoutBounds, collapsedArea, delta, margin);
    if (!target) return false;
    if (size && (size.width !== floatingBubbleState.contentSize?.width || size.height !== floatingBubbleState.contentSize?.height)) {
      floatingBubbleState.contentSize = size;
      applyCollapsedFloatingBubbleLimits(target);
    }
    updateBubblePosition(target, collapsedArea);
    applyFloatingBubbleBounds(mainWindow, target);
    persistBoundsSoon();
    return true;
  });
  ipcMain.handle('tray:setIcons', (_event, icons, unbadged) => {
    if (!icons || typeof icons !== 'object') return false;
    for (const [id, dataUrl] of Object.entries(icons)) {
      if (dataUrl === null) {
        delete providerTrayIcons[id];
        continue;
      }
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png')) continue;
      const template = shouldUseTemplateTrayIcon(id, process.platform, settings?.showTrayProviderBadge);
      const previous = trayIconSources.get(providerTrayIcons[id]);
      if (process.platform === 'darwin' && previous?.dataUrl === dataUrl && previous.template === template) continue;
      const img = nativeImage.createFromDataURL(dataUrl);
      if (img.isEmpty()) continue;
      // Resize by height only; aspect ratio is preserved, so wide bar-style
      // icons keep their width while square provider icons stay square.
      // Windows targets its own small-icon metric (16px x the display scale
      // factor) rather than the macOS menubar height, so a single high-quality
      // downscale of the 44px-tall renderer source stays crisp in the
      // notification area instead of the old fixed 20px-for-all blur, and its
      // square cell gets the bitmap trimmed to the pixels the renderer drew.
      const sized = prepareTrayIconForPlatform(img, {
        platform: process.platform,
        scaleFactor: screen.getPrimaryDisplay().scaleFactor
      });
      if (template) sized.setTemplateImage(true);
      if (process.platform === 'darwin') trayIconSources.set(sized, { dataUrl, template });
      providerTrayIcons[id] = sized;
    }
    // A badge change can overtake the async rasterization. Both the source
    // delivery and the current settings must describe unbadged templates.
    if (unbadged === true && icons.app && trayTemplateProvider()) {
      // A layout enabled after launch can receive the app mark before stats.
      if (!trayTemplates) loadTrayTemplates();
      trayTemplates.save(providerTrayIcons);
    }
    updateTrayDisplay();
    return true;
  });
  ipcMain.handle('usage:fullScan', (event) => {
    if (!isLeaderboardPage(event)) return 'unavailable';
    return scanFullUsage();
  });
  ipcMain.handle('stats:get', async (event, options) => {
    if (options?.deltaResync === true) {
      if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return null;
      // Send the full snapshot on the same channel as subsequent deltas.
      // An invoke reply can arrive after a newer push and roll the view back.
      sendStatsPresentationToRenderer({ force: true });
      return null;
    }

    const revision = statsPushRevision;
    const generation = hubModeGeneration;
    const manualRevision = manualStatsRevision;
    const manual = options?.force === true && options?.feedback === true && options.forceHistory !== true;
    let cachedHubStats = false;
    let cacheHubStats;
    const fetched = await (manual
      ? refreshManualStats()
      : fetchStats({
          ...options,
          onStreamCacheHit: () => { cachedHubStats = true; },
          deferHubCache: (commit) => { cacheHubStats = commit; }
        }));
    // A push from the same source/generation supersedes its pending read. A
    // retried read after a Hub switch must adopt the new source instead.
    // Compare the source of the revision, not the latest local composition:
    // a local B publication must not relabel a revision advanced by Hub A.
    const sameSource = statsPushSource?.generation === hubModeGeneration
      && statsPushSource.identity === currentHubStatsIdentity();
    let current = fetched;
    if (sameSource && statsPushRevision !== revision && latestStats) current = latestStats;
    else if (!manual && generation === hubModeGeneration && manualStatsRevision !== manualRevision) {
      // A fallback overtaken by a manual read must not publish over it. Use
      // the already published view, or the manual snapshot on a cold start.
      if (latestStatsMatchCurrentSource()) current = latestStats;
      else if (edgeDockHasCurrentManualStats()) current = edgeDockStats();
    } else cacheHubStats?.();
    if (current !== latestStats) sendPush({ event: 'stats', data: { stats: current, reason: 'read' } }, { skipExport: true, cachedHubStats });
    const stats = latestStats || current;
    // The stream normally carries the stamp, but it is precisely when the stream
    // is down that this read is the only thing still arriving from the hub.
    maybeAdoptSharedSubscriptionRevision(stats);
    if (event?.sender?.isDestroyed?.()) return null;
    const visibleStats = electronPresentationStats(stats);
    const dashboard = Boolean(dashboardWindow && !dashboardWindow.isDestroyed() && event?.sender === dashboardWindow.webContents);
    const copy = stampRendererStats(rendererSnapshots, stats, visibleStats, dashboard);
    if (event?.sender && mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
      const fingerprint = fingerprintStats(copy);
      if (fingerprint) lastRendererStatsFingerprint = fingerprint;
    }
    return copy;
  });
  ipcMain.handle('devices:delete', async (_event, deviceId) => {
    try {
      await deleteDeviceFromCurrentSync(normalizeDeviceIdForDeletion(deviceId));
      return { ok: true };
    } catch (error) {
      throw new Error(error.code || error.message, { cause: error });
    }
  });
  ipcMain.handle('stats:allTimeSessions', async (_event, snapshotId) => {
    const source = hubModeGeneration;
    const sessions = await rendererAllTimeSessions(rendererSnapshots.get(snapshotId, source));
    return source === hubModeGeneration ? sessions : null;
  });
  ipcMain.handle('stats:archivedSessionCount', () => localArchivedSessionCount());
  ipcMain.handle('export:now', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: settings.exportDir || app.getPath('home')
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
    const stats = await fetchStats();
    const written = await writeExportTo(result.filePaths[0], completeLocalSyncStats(stats).periods);
    if (!written.ok) return { ok: false, dir: result.filePaths[0], reason: written.reason || 'write-failed' };
    return { ok: true, dir: result.filePaths[0] };
  });
  ipcMain.handle('export:pickAutoDir', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: settings.exportDir || app.getPath('home')
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, dir: result.filePaths[0] };
  });
  let reasonixSessionRead;
  ipcMain.handle('session:listReasonix', async (event) => {
    if (event.sender !== mainWindow?.webContents || !trackedClientSet(clientsCsvForSetting(settings?.clients)).has('reasonix')) return {};
    const allTimeSince = settings.allTimeSince;
    const todayKey = fixedPeriodRangesApi.localDayKey();
    if (!reasonixSessionRead || reasonixSessionRead.allTimeSince !== allTimeSince || reasonixSessionRead.todayKey !== todayKey) {
      const request = { allTimeSince, todayKey, promise: null };
      request.promise = runSessionDetailWorker({ action: 'listReasonixSessions', allTimeSince }).finally(() => {
        if (reasonixSessionRead === request) reasonixSessionRead = null;
      });
      reasonixSessionRead = request;
    }
    const sessions = await reasonixSessionRead.promise;
    const { modelAliases, modelAliasGrouping, sessionTitlesEnabled } = settings;
    return Object.fromEntries(Object.entries(sessions).map(([period, rows]) => [
      period,
      projectModelAliasSessions(latestStats || {}, sessionTitlesEnabled === false ? withoutSessionTitles(rows) : rows,
        modelAliases, { grouping: modelAliasGrouping })
    ]));
  });
  ipcMain.handle('session:getDetail', (_event, args) => {
    const { client, sessionId, period, sessionCost, reasonixSessionRef, snapshotSource } = args || {};
    if (snapshotSource != null && snapshotSource !== hubModeGeneration) return null;
    return readSessionDetailForPlatform({
      client, sessionId, period, sessionCost, reasonixSessionRef,
      customScanPaths: ['claude', 'codex', 'antigravity'].includes(client)
        ? { [client]: settings?.customScanPaths?.[client] } : undefined
    }, {
      lookupModelPricing, getPricingRevision: () => pricingFingerprint({ pricingPath: customPricingPath() })
    });
  });
  ipcMain.handle('stream:status', () => ({ connected: streamConnected, mode, ...(streamFailure || {}) }));
  ipcMain.handle('serviceStatus:get', (_event, options) => serviceStatusClient.getServiceStatus({
    force: Boolean(options?.force),
    providerIds: Array.isArray(options?.providerIds) ? options.providerIds : null
  }));
  ipcMain.handle('codexResetForecast:get', (_event, options) => {
    if (settings?.codexResetForecastEnabled !== true) {
      return { status: 'disabled', checkedAt: new Date().toISOString() };
    }
    return codexResetForecastClient.getForecast({ force: Boolean(options?.force) });
  });
  ipcMain.handle('hub:getInfo', () => getHubInfo());
  ipcMain.handle('hub:getBuildStatus', () => getHubBuildStatus());
  ipcMain.handle('hub:regenerateSecret', () => {
    applySettingsPatch({ hubHostSecret: generateHubSecret() });
    return getHubInfo();
  });
  ipcMain.handle('appearance:getNativeMaterial', (event) => {
    const win = mainWindow?.webContents === event.sender ? mainWindow : BrowserWindow.fromWebContents(event.sender);
    return getNativeMaterialState(win);
  });
  let repositoryStars = null;
  ipcMain.handle('app:repositoryStars', () => {
    repositoryStars ||= createRepositoryStars({ userAgent: `token-monitor/${app.getVersion()}` });
    return repositoryStars.get();
  });
  ipcMain.handle('app:getInfo', () => ({
    resettableSettingsDefaults: resettableSettingsDefaults(defaultSettings()),
    notchCapabilities: notchController?.getCapabilities() || null,
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    osRelease: require('os').release(),
    isPackaged: app.isPackaged,
    userData: app.getPath('userData'),
    // So the diagnostics panel can print ~/… instead of the user's account name.
    homeDir: require('os').homedir(),
    sharedDataDir: sharedDataDir(),
    customScanClientIds: CUSTOM_SCAN_CLIENT_IDS,
    loginItemSupported: loginItemEnabledHere(),
    loginItemOpenAtLogin: currentLoginItemState(),
    skipTaskbarSupported: process.platform === 'win32' || process.platform === 'darwin' || supportsLinuxSkipTaskbar(),
    systemDarkUi: currentSystemDarkTrayUi(),
    leaderboardAvailable: Boolean(leaderboardUrl(process.env.TOKEN_MONITOR_LEADERBOARD_URL))
  }));
  ipcMain.handle('diagnostics:generate', async () => {
    const report = await diagnosticReportGenerator.generate();
    return {
      generatedAt: report.generatedAt,
      completeness: report.completeness,
      text: report.text,
      bytes: report.bytes,
      truncated: report.truncated,
      includedClientCount: report.includedClientCount,
      omittedClientCount: report.omittedClientCount,
      includedLimitProviderCount: report.includedLimitProviderCount,
      omittedLimitProviderCount: report.omittedLimitProviderCount,
      includedRemoteGroupCount: report.includedRemoteGroupCount,
      omittedRemoteGroupCount: report.omittedRemoteGroupCount,
      includedJournalEventCount: report.includedJournalEventCount,
      journalOmittedCount: report.journalOmittedCount
    };
  });
  // Where each known tool's data is read from on THIS machine. The absolute
  // paths stay local by design — they carry the user's home directory and never
  // go on the wire — so the renderer asks the main process for them instead.
  //
  // Probe a single client's roots when its detail panel is open, or return
  // only client ids with an existing root when the Collection section is
  // expanded. The renderer caches both to avoid eager filesystem work.
  const clientSourceIpcHandlers = createClientSourceIpcHandlers({
    knownClients: KNOWN_CLIENTS,
    trackedClients: () => trackedClientSet(clientsCsvForSetting(settings?.clients)),
    visibleDiagnosticRoots: (clients) => visibleDiagnosticRoots(clients, { customScanPaths: settings?.customScanPaths }),
    clientDiagnosticRoots: (clients) => clientDiagnosticRoots(clients, { customScanPaths: settings?.customScanPaths }),
    detectWslClients: (clients) => (settings?.wslScanEnabled === true ? detectWslClientsAsync({ clients }) : []),
    showItemInFolder: (target) => shell.showItemInFolder(target),
    openPath: (target) => shell.openPath(target),
    revealClientSyncLock: () => {
      const lockPath = antigravitySyncLockPath(os.homedir());
      if (!fs.existsSync(lockPath)) return false;
      shell.showItemInFolder(lockPath);
      return true;
    },
    canRunRescan: () => ownsUsageRuntime(),
    rescanClient: (client) => refreshUsageClient(client, { forceSync: true }),
    repairClientSyncLock: () => repairAntigravitySyncLock({
      lockPath: antigravitySyncLockPath(os.homedir())
    }),
    onRescanError: (error) => console.log(`[usage-runtime] rescan failed: ${error.message}`)
  });
  ipcMain.handle('usage:clientSources', (_event, clientId) => clientSourceIpcHandlers.clientSources(clientId));
  ipcMain.handle('usage:untrackedClientsWithData', () => clientSourceIpcHandlers.untrackedClientsWithData());
  ipcMain.handle('usage:pickCustomScanPath', async (_event, clientId) => {
    const client = String(clientId || '').trim().toLowerCase();
    if (!CUSTOM_SCAN_CLIENT_IDS.includes(client)) return { ok: false, error: 'unsupported-client' };
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      defaultPath: app.getPath('home')
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
    const dir = result.filePaths[0];
    const normalized = normalizeCustomScanPaths({ [client]: [dir] });
    if (!normalized[client]?.[0]) return { ok: false, error: 'unsupported-path' };
    return { ok: true, dir: normalized[client][0] };
  });
  // The renderer sends a client id, never a path: anything it could send would
  // otherwise become an arbitrary filesystem open.
  ipcMain.handle('usage:revealClientSource', (_event, clientId) => clientSourceIpcHandlers.revealClientSource(clientId));
  ipcMain.handle('usage:revealClientSyncLock', (_event, clientId) => clientSourceIpcHandlers.revealClientSyncLock(clientId));
  ipcMain.handle('usage:rescanClient', (_event, clientId) => clientSourceIpcHandlers.rescanClient(clientId));
  ipcMain.handle('usage:repairClientSyncLock', (_event, clientId) => clientSourceIpcHandlers.repairClientSyncLock(clientId));
  ipcMain.handle('clipboard:write', async (_event, text) => {
    await clipboard.writeText(String(text || ''));
    return true;
  });
  ipcMain.handle('app:openExternal', (_event, url) => {
    if (!isAllowedExternalUrl(url)) return { ok: false, error: 'url not in allowlist' };
    return shell.openExternal(url)
      .then(() => ({ ok: true }))
      .catch((error) => ({ ok: false, error: error.message }));
  });
  ipcMain.handle('app:openUserData', () => shell.openPath(app.getPath('userData')));
  ipcMain.handle('antigravity:accounts', () => antigravityAccountsForRenderer());
  require('./providers/antigravity/cliIpc').registerCliAccounts({ ipcMain, getWindow: () => mainWindow, accounts: antigravityCliAccounts() });
  // Linked-account modes never read the CLI, so the other surfaces need a first state.
  void antigravityCliAccounts().state(true);
  ipcMain.handle('workbuddy:accounts', () => workbuddyAccountsForRenderer());
  ipcMain.handle('workbuddy:addAccount', (_event, realm) => workbuddyAccountOperation((service) => service.addAccount(realm)));
  ipcMain.handle('workbuddy:cancelLogin', () => workbuddyManagedAccountService?.cancelLogin() || false);
  ipcMain.handle('workbuddy:removeAccount', (_event, id) => workbuddyAccountOperation((service) => service.removeAccount(id)));
  ipcMain.handle('workbuddy:setAccountEnabled', (_event, id, enabled) => workbuddyAccountOperation((service) => service.setAccountEnabled(id, enabled)));
  ipcMain.handle('antigravity:addAccount', () => addAntigravityManagedAccount());
  ipcMain.handle('antigravity:cancelLogin', () => cancelAntigravityManagedAccountLogin());
  ipcMain.handle('antigravity:setAccountEnabled', (_event, id, enabled) => setAntigravityManagedAccountEnabled(id, enabled));
  ipcMain.handle('antigravity:removeAccount', (_event, id) => removeAntigravityManagedAccount(id));
  ipcMain.handle('mimo:accounts', () => mimoAccountsForRenderer());
  ipcMain.handle('mimo:addAccount', (_event, cookieHeader) => addMimoManagedAccount(cookieHeader));
  ipcMain.handle('mimo:openConsole', () => shell.openExternal(MIMO_PLATFORM_CONSOLE_URL)
    .then(() => ({ ok: true }))
    .catch((error) => ({ ok: false, error: error.message })));
  ipcMain.handle('mimo:setAccountEnabled', (_event, id, enabled) => setMimoManagedAccountEnabled(id, enabled));
  ipcMain.handle('mimo:removeAccount', async (_event, id) => removeMimoManagedAccount(id));
  ipcMain.handle('appUpdate:getState', () => deriveAppUpdateState());
  ipcMain.handle('appUpdate:checkNow', () => runAppUpdateCheck({ force: true }));
  ipcMain.handle('appUpdate:download', () => downloadAndPrepareAppUpdate());
  ipcMain.handle('appUpdate:install', () => installDownloadedAppUpdate());
  ipcMain.handle('appUpdate:dismiss', (_event, version) => dismissAppUpdateVersion(version));
  ipcMain.handle('claude:accounts', () => claudeAccountService().accounts());
  ipcMain.handle('claude:saveWebAccount', (_event, values) => claudeAccountService().saveAccount(values));
  ipcMain.handle('claude:removeWebAccount', (_event, id) => claudeAccountService().removeAccount(String(id || '')));
  ipcMain.handle('claude:setAccountEnabled', (_event, id, enabled) => claudeAccountService().setAccountEnabled(String(id || ''), enabled));
  // Claude managed accounts have their own IPC. This form serves the legacy Web lane.
  ipcMain.handle('limits:saveCredential', (_event, providerId, values) => providerId !== 'claude' && ACCOUNT_SLOT_PROVIDER_IDS.has(providerId) && !credentialCommands.hasRetainedCredential(providerId) ? accountSlotService.add(providerId, values) : credentialCommands.saveCredential(providerId, values));
  getLimitsHistoryController().register();
  ipcMain.handle('limits:listOrganizationChoices', (_event, providerId) => credentialCommands.listOrganizationChoices(providerId));
  ipcMain.handle('limits:clearCredential', (_event, providerId) => credentialCommands.clearCredential(providerId));
  // Explicit panel refreshes collect only their provider. Save and clear reuse
  // the refresh scheduled by the credential settings write above. A quota row's
  // own refresh button also names its account, which narrows the probe to that
  // account where the provider supports it.
  ipcMain.handle('limits:probes', settingsLimitState);
  ipcMain.handle('limits:refresh', (_event, providerId, account) => refreshLimitProvider(providerId, account));
  registerProviderAccountIpc(ipcMain, {
    cursor: cursorAccountService,
    opencode: opencodeAccountService,
    thirdparty: thirdpartyAccountService
  });
  const minimaxApiKeys = createMinimaxApiKeys({
    slotPersistence: ordinarySlotPersistence('minimax'),
    getSettings: () => settings, saveSettings,
    probeDeps: () => electronProviderDeps({ env: {}, signal: AbortSignal.timeout(15_000) }),
    changed: (accountKey, refresh, reason) => {
      credentialCommands.noteSettingsPatch({ minimaxApiKey: '' });
      deviceRuntimeHandle?.reconfigureLimits(electronLimitsConfig());
      void queueLimitInvalidation({ provider: 'minimax', source: 'api', accountKey }, reason, { clear: true, refresh });
      pushSettingsToRenderer();
    }
  });
  ipcMain.handle('minimax:getKeys', () => minimaxApiKeys.getKeys());
  for (const method of ['addKey', 'removeKey']) {
    ipcMain.handle(`minimax:${method}`, async (_event, ...args) => {
      try { return await minimaxApiKeys[method](...args); }
      catch (error) { return { ok: false, error: error?.message || 'Could not save MiniMax API key' }; }
    });
  }
  ipcMain.handle('codex:accounts', () => codexAccountsForRenderer());
  ipcMain.handle('codex:setAccountEnabled', (_event, id, enabled) => setCodexManagedAccountEnabled(id, enabled));
  ipcMain.handle('codex:addAccount', (event, request = {}) => codexAccountService().login(request, {
    ownerId: event.sender.id,
    onStatus: payload => {
      if (!event.sender.isDestroyed()) event.sender.send('codex:loginStatus', payload);
    }
  }));
  ipcMain.handle('codex:selectWorkspace', (event, request = {}) => codexAccountService().selectWorkspace(request, event.sender.id));
  ipcMain.handle('codex:cancelLogin', (_event, request = {}) => codexAccountService().cancelLogin(request));
  ipcMain.handle('codex:removeAccount', async (_event, id) => removeCodexManagedAccount(id));
  ipcMain.handle('codex:switchSystemAccount', async (_event, id) => switchCodexSystemAccount(id));
  ipcMain.handle('codex:refreshAccountLimits', async (_event, id) => refreshCodexManagedAccountLimits(id));
  const copilotAccounts = createCopilotAccounts({
    getSettings: () => settings, service: accountSlotService,
    probeDeps: () => electronProviderDeps({ env: {}, signal: AbortSignal.timeout(15_000) })
  });
  ipcMain.handle('copilot:getAccounts', () => copilotAccounts.getAccounts());
  for (const method of ['addAccount', 'removeAccount', 'setEnabled']) {
    ipcMain.handle(`copilot:${method}`, async (_event, ...args) => {
      try { return await copilotAccounts[method](...args); }
      catch (_) { return { ok: false, error: 'Could not update GitHub Copilot account. Please try again.' }; }
    });
  }
  ipcMain.handle('copilot:signIn', async (event, request = {}) => {
    if (copilotLoginController) return { ok: false, error: 'A GitHub Copilot sign-in is already in progress.', flowId: copilotLoginFlowId };
    const controller = new AbortController();
    const flowId = String(request?.flowId || '').trim();
    copilotLoginController = controller;
    copilotLoginFlowId = flowId;
    const sendStatus = (payload) => {
      if (copilotLoginController !== controller) return;
      if (!event.sender.isDestroyed()) event.sender.send('copilot:loginStatus', { ...payload, flowId });
    };
    try {
      const enterpriseHost = request.values?.copilotEnterpriseHost ?? request.enterpriseHost
        ?? (settings?.copilotEnterpriseHost || process.env.COPILOT_ENTERPRISE_HOST || process.env.GITHUB_ENTERPRISE_HOST || '');
      const result = await runCopilotDeviceFlowLogin({
        enterpriseHost,
        signal: controller.signal,
        onStatus: sendStatus
      }, {
        openExternal: (url) => shell.openExternal(url),
        copyToClipboard: (text) => clipboard.writeText(String(text || '')),
        fetch: electronLimitsFetch()
      });
      if (copilotLoginController !== controller) {
        return { ok: false, error: copilotLoginErrorMessage({ status: 'cancelled' }), flowId };
      }
      const saved = await copilotAccounts.addAccount(result.accessToken, () => copilotLoginController === controller && !controller.signal.aborted, controller.signal, enterpriseHost, request.label);
      if (!saved.ok) throw new Error('Could not save GitHub Copilot account.');
      return { ok: true, flowId };
    } catch (error) {
      const message = copilotLoginErrorMessage(error);
      sendStatus({ phase: 'error', error: message });
      return { ok: false, error: message, flowId };
    } finally {
      if (copilotLoginController === controller) {
        copilotLoginController = null;
        copilotLoginFlowId = '';
      }
    }
  });
  ipcMain.handle('copilot:cancelSignIn', (_event, request = {}) => {
    const flowId = String(request?.flowId || '').trim();
    if (flowId && copilotLoginFlowId && flowId !== copilotLoginFlowId) return { ok: true };
    const controller = copilotLoginController;
    controller?.abort();
    if (copilotLoginController === controller) {
      copilotLoginController = null;
      copilotLoginFlowId = '';
    }
    return { ok: true };
  });
  ipcMain.on('window:minimize', (event) => {
    if (settings?.trayMode) {
      hidePopover();
      return;
    }
    pluginWindowActions.minimize(actionWindowForEvent(BrowserWindow, event, mainWindow));
  });
  ipcMain.on('window:close', (event) => {
    if (settings?.trayMode) {
      hidePopover();
      return;
    }
    actionWindowForEvent(BrowserWindow, event, mainWindow)?.close();
  });
  ipcMain.on('system:open', (event,metric) => {
    if (event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame) showSystemMetric(metric);
  });
  ipcMain.handle('dashboard:open', () => {
    if (screenUiSuspended) return false;
    createDashboardWindow();
    return true;
  });

  function hasMacHardwareNotch() {
    if (process.platform !== 'darwin') return false;
    const caps = notchController?.getCapabilities?.();
    if (typeof caps?.hasHardwareNotch === 'boolean') return caps.hasHardwareNotch;
    try {
      const probe = readMacNotchScreens();
      const displays = screen.getAllDisplays();
      const byId = new Map((probe.screens || []).map((entry) => [entry.displayId, entry]));
      return displays.some((display) => notchGeometry(display, byId.get(display.id)).notched);
    } catch (_) {
      return false;
    }
  }

  function clearOnboardingPreviewOverrides({ resync = true } = {}) {
    if (!onboardingPreviewOverrides) return;
    onboardingPreviewOverrides = null;
    if (!resync) return;
    if (shouldCreateTray(settings)) ensureTray();
    else destroyTray();
    applyNativeMaterial();
    pushSettingsToRenderer();
  }

  function revealMainWindowAfterOnboarding() {
    onboardingDeferredInitialReveal = false;
    if (settings.trayMode) return;
    applyMacActivationPolicy({ mainWindowVisible: true });
    if (mainWindow && !mainWindow.isDestroyed()) {
      revealWindow(mainWindow);
      mainWindow.focus();
    } else {
      createWindow();
    }
  }

  function ensureOnboardingController() {
    if (onboardingController) return onboardingController;
    onboardingController = createOnboardingController({
      BrowserWindow,
      ipcMain,
      nativeTheme,
      shell,
      platform: process.platform,
      osRelease: os.release(),
      appWindowIcon,
      applyWindowsChrome,
      suppressLinuxSystemContextMenu,
      attachNativeMaterialVisibility,
      syncNativeMaterialVisibility,
      getNativeMaterialState,
      syncWindowsBackdrop,
      isAllowedExternalUrl,
      getSettings: () => settings,
      getEnvironmentInfo: () => ({
        hasHardwareNotch: hasMacHardwareNotch(),
        edgeDockSupported: edgeDockSupported(),
        loginItemSupported: loginItemEnabledHere(),
        loginItemOpenAtLogin: currentLoginItemState(),
        wslInstalled: getOnboardingWslInstalled()
      }),
      getLatestDiscovery: () => {
        const localInput = selectLocalOnboardingStats(latestStats);
        if (!localInput) {
          return {
            tools: [],
            totalToolsCount: 0,
            limitsCount: 0,
            totalTokens30d: 0,
            scanPhase: 'scanning',
            wslActive: process.platform === 'win32' && settings?.wslScanEnabled === true,
            wslInstalled: getOnboardingWslInstalled()
          };
        }
        return extractDiscoveredTools(localInput, {
          scanPhase: lastCollectedDevice ? 'complete' : (localInput.nativeRangesPending === true ? 'scanning' : 'partial'),
          wslActive: process.platform === 'win32' && settings?.wslScanEnabled === true,
          wslInstalled: getOnboardingWslInstalled()
        });
      },
      onEnsureScanStarted: () => {
        if (!deviceRuntimeHandle && mode === 'idle') startMode();
      },
      onPreviewPresence: (presence) => {
        const nextOverrides = { ...(onboardingPreviewOverrides || {}) };
        if (process.platform === 'darwin' && typeof presence.notch === 'boolean') {
          nextOverrides.notchEnabled = presence.notch;
        }
        if (edgeDockSupported() && typeof presence.edgeDock === 'boolean') {
          nextOverrides.edgeDockEnabled = presence.edgeDock;
        }
        if (typeof presence.tray === 'boolean') {
          nextOverrides.showTrayIcon = presence.tray;
        }
        onboardingPreviewOverrides = nextOverrides;
        if (typeof presence.tray === 'boolean') {
          if (shouldCreateTray(settingsWithOnboardingPreview())) ensureTray();
          else destroyTray();
        }
        syncDockSurfaces();
      },
      onPreviewAppearance: (patch) => {
        const nextOverrides = { ...(onboardingPreviewOverrides || {}) };
        if (patch.systemGlass !== undefined) nextOverrides.systemGlass = patch.systemGlass;
        if (patch.macBackdrop !== undefined) nextOverrides.macBackdrop = patch.macBackdrop;
        if (patch.windowsBackdrop !== undefined) nextOverrides.windowsBackdrop = patch.windowsBackdrop;
        if (patch.glassOpacity !== undefined) nextOverrides.glassOpacity = patch.glassOpacity;
        if (patch.glassBlur !== undefined) nextOverrides.glassBlur = patch.glassBlur;
        if (patch.macGlassFollowSystem !== undefined) nextOverrides.macGlassFollowSystem = patch.macGlassFollowSystem;
        if (patch.themeBase !== undefined) nextOverrides.themeBase = patch.themeBase;
        if (patch.themeColors !== undefined) nextOverrides.themeColors = cloneSettingsSnapshot(patch.themeColors);
        if (patch.macGlassLightColors !== undefined) nextOverrides.macGlassLightColors = cloneSettingsSnapshot(patch.macGlassLightColors);
        if (patch.macGlassDarkColors !== undefined) nextOverrides.macGlassDarkColors = cloneSettingsSnapshot(patch.macGlassDarkColors);
        onboardingPreviewOverrides = nextOverrides;
        applyNativeMaterial();
        pushSettingsToRenderer();
      },
      onComplete: (selection, context) => {
        const previousPreview = onboardingPreviewOverrides;
        clearOnboardingPreviewOverrides({ resync: false });
        const { patch, showMainWindowAfterExit } = buildOnboardingCompletionPatch(selection, settings, {
          mode: context.mode,
          platform: process.platform,
          liquidGlassSupported: context.liquidGlassSupported,
          edgeDockSupported: edgeDockSupported(),
          systemDark: context.systemDark,
          loginItemSupported: loginItemEnabledHere()
        });
        try {
          applySettingsPatch(patch);
        } catch (error) {
          onboardingPreviewOverrides = previousPreview;
          throw error;
        }
        if (typeof patch.startAtLogin === 'boolean' && settings.startAtLogin !== patch.startAtLogin) {
          console.warn(`[onboarding] login item could not be set to ${patch.startAtLogin}; observed ${settings.startAtLogin}`);
        }
        if (showMainWindowAfterExit) {
          revealMainWindowAfterOnboarding();
        } else {
          onboardingDeferredInitialReveal = false;
        }
      },
      onCancel: ({ mode: cancelMode, language, nativeClose }) => {
        clearOnboardingPreviewOverrides({ resync: true });
        if (cancelMode === 'first-launch') {
          try {
            applySettingsPatch({
              onboardingCompleted: true,
              onboardingVersion: ONBOARDING_VERSION,
              ...(language ? { language } : {})
            });
          } catch (error) {
            if (nativeClose) {
              revealMainWindowAfterOnboarding();
            }
            throw error;
          }
          revealMainWindowAfterOnboarding();
        } else if (onboardingDeferredInitialReveal) {
          revealMainWindowAfterOnboarding();
        } else if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
          mainWindow.focus();
        }
      },
      onWindowClosed: quitIfOnlyAuxiliaryWindowsRemain
    });
    return onboardingController;
  }

  ipcMain.handle('onboarding:replay', () => {
    ensureOnboardingController().open({ mode: 'replay' });
    return true;
  });

  if (onboardingDecision.show) {
    ensureOnboardingController().open({ mode: onboardingDecision.mode });
  }
  ipcMain.handle('dashboard:getHistory', (_event, options) => getDashboardHistory(options));
  registerDashboardRecapIpc(ipcMain, {
    getDashboardWindow: () => dashboardWindow,
    nativeImage,
    clipboard,
    ClipboardItem,
    dialog,
    getDownloadsPath: () => app.getPath('downloads'),
    writeFile: (filePath, data) => fs.promises.writeFile(filePath, data)
  });
  recapVideoExporter = registerDashboardRecapVideoIpc(ipcMain, {
    getDashboardWindow: () => dashboardWindow,
    dialog,
    getDownloadsPath: () => app.getPath('downloads'),
    getSession: (partition) => {
      const part = session.fromPartition(partition);
      part.webRequest.onHeadersReceived((details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [contentSecurityPolicyForRequest(details)]
          }
        });
      });
      return part;
    },
    createWindow: (options) => new BrowserWindow(options),
    videoHtmlPath: path.join(__dirname, 'renderer', 'dashboard', 'recap', 'videoExport.html'),
    videoPreloadPath: path.join(__dirname, 'dashboard', 'recapVideoPreload.js')
  });
  registerWidgetInviteIpc(ipcMain, widgetInvites);
  ipcMain.handle('stats:fixedPeriod', (_event, ...args) => getSyncedFixedPeriod(...args));
  ipcMain.on('dashboard:ready', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win !== dashboardWindow || win.isDestroyed()) return;
    // A shared renderer can retain an opaque canvas over the transparent window
    // or native material. Restore transparency after load, before revealing.
    if (process.platform === 'darwin' || process.platform === 'linux') win.setBackgroundColor('#00000000');
    const bounds = dashboardWindowReady ? null : restoredDashboardBounds();
    dashboardWindowReady = true;
    dashboardLiveRatesSent = null;
    showDashboardWindow(win, bounds);
    if (win.pendingSystemMetric && systemMonitor) {
      win.webContents.send('system:focus',win.pendingSystemMetric);
      win.pendingSystemMetric = null;
    }
  });
  ipcMain.on('dashboard:openAppSettings', (event) => {
    if (event.sender === dashboardWindow?.webContents && event.senderFrame === event.sender.mainFrame) openSettingsFromTray();
  });
  ipcMain.on('dashboard:minimize', (event) => { BrowserWindow.fromWebContents(event.sender)?.minimize(); });
  ipcMain.on('dashboard:close', (event) => { BrowserWindow.fromWebContents(event.sender)?.close(); });
  app.on('activate', () => {
    if (screenUiSuspended) return;
    // A parked history window is not owned by the dock or notch, so the normal
    // activation filter would return 'none' and never reach the wake path.
    if (mainWindowHibernated) {
      focusExistingWindow();
      return;
    }
    const action = activateWindowAction({
      mainWindow,
      windows: BaseWindow.getAllWindows(),
      isDockOwned: (win) => Boolean(edgeDockController?.owns(win) || notchController?.owns(win))
    });
    if (action === 'focusWindow') focusExistingWindow();
    else if (action === 'createWindow') {
      // The window this builds is about to be on screen, so the policy is resolved
      // for a visible window exactly as focusExistingWindow() does. Without it this
      // was the one path reaching applyMacSpaceBehavior() with a process type
      // nothing had decided, which skipTransformProcessType now preserves.
      applyMacActivationPolicy({ mainWindowVisible: true });
      createWindow();
    }
  });
  startPluginRuntime();
  function startPluginRuntime() {
    try {
      pluginRuntime = createPluginRuntime({
        fetchImpl: electronLimitsFetch(),
        onLimitsChanged: pluginQuotaChanged,
        onPageWindowClosed: quitIfOnlyAuxiliaryWindowsRemain,
        getAppSettings: settingsForRenderer,
        electron: { app, BrowserWindow, utilityProcess: require('electron').utilityProcess, Notification, ipcMain, nativeImage, nativeTheme, session, shell, dialog },
        userDataDir: app.getPath('userData'),
        getSettings: () => settings,
        applySettingsPatch: (patch) => {
          applySettingsPatch(patch);
          return settingsForRenderer();
        },
        persistPluginStates: (states) => {
          settings = { ...settings, pluginStates: normalizePluginStates(states) };
          saveSettings({ throwOnError: true });
          pushSettingsToRenderer();
        },
        persistManagementSettings: (patch) => {
          // Main-owned transaction state only; never exposed as generic renderer settings.
          const allowed = ['pluginStates', 'pluginInitialSetup', 'macGlassFollowSystem', 'themeColors', 'themeBase', 'vendorColors', 'pluginAuthorSkin', 'trayContent', 'homeModuleOrder', 'hiddenHomeModules', 'edgeDockItems', 'trayCustomLayout', 'floatingBubbleCustomLayout', 'notchCustomLayout', 'notchPageOrder', 'notchPluginPages', 'pluginMainPages', 'pluginDashboard', 'pluginContentSelections', 'pluginContentOrder'];
          settings = { ...settings, ...Object.fromEntries(allowed.filter(key => Object.hasOwn(patch, key)).map(key => [key, patch[key]])) };
          settings.pluginStates = normalizePluginStates(settings.pluginStates);
          saveSettings({ throwOnError: true });
          if (Object.hasOwn(patch, 'macGlassFollowSystem') || Object.hasOwn(patch, 'themeColors')) applyNativeMaterial();
          if (Object.hasOwn(patch, 'trayContent') || Object.hasOwn(patch, 'trayCustomLayout')) updateTrayDisplay();
          pushSettingsToRenderer();
        },
        getLocale: () => trayMenuLocale(),
        getFontContext: windowsFontContext,
        getContext: () => ({ mode, hubMode: settings.hubMode, hubUrl: settings.hubUrl, deviceId: settings.deviceId }),
        // Business reads use captured host records, not renderer DTOs or provider
        // credentials. These adapters never refresh the collector or limits.
        businessAdapters: {
          sourceId: () => `${hubModeGeneration}:${mode}:${settings.hubMode}`,
          extras: stats => ({
            calendarLocale: stats?.nativeRangeWindows ? collectorCalendarLocale() : undefined,
            liveRateContext: { hubMode: settings.hubMode, deviceId: settings.deviceId, clients: settings.clients },
            historyRevision: JSON.stringify([settings.historyEnabled !== false, stats?.deviceHistoryRevision || statsHistoryRevision(stats)]),
            subscriptions: effectiveSubscriptions(),
            subscriptionContext: { date: subscriptionDisplay.todayString(), rates: { ...(effectiveRates || resolveEffectiveRates(rateCache?.rates || {}, settings?.currencyRates || {})) } },
            preferences: { currency: settings.currency, locale: trayMenuLocale(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, sessionTitlesEnabled: settings.sessionTitlesEnabled !== false, historyEnabled: settings.historyEnabled !== false, projectsEnabled: settings.projectsEnabled !== false }
          }),
          loadAllTime: ({ stats }) => {
            const complete = completeLocalSyncStats(stats);
            if (!complete?.periods?.allTime) return null;
            const captured = snapshotLocalDevices.get(stats);
            // Wire records omit lifetime detail by design. The native Month
            // fallback is display-only and must not enter this accounting API.
            return {
              ...complete?.periods?.allTime,
              sessionSources: (complete?.devices || []).map(device => ({
                ...device,
                sessionDetailAvailable: !captured || device.deviceId === captured.localDevice?.deviceId
              }))
            };
          },
          loadSyncedRange: (stats, selection, deviceId) => resolveSyncedPeriodForStats(
            stats, hubModeGeneration, selection, { accountingOnly: true, deviceId }
          ),
          loadHistory: () => getCompleteHistory(),
          loadSubscriptions: () => effectiveSubscriptions()
        },
        isMainSender: (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents),
        surfaceContext: (event, surface) => surface === 'edgeDock' ? edgeDockController?.webSurface(event.sender) : surface === 'notch' ? notchController?.webSurface(event.sender) : null,
        isSurfaceSender: (event, surface) => {
          const win = BrowserWindow.fromWebContents(event.sender);
          if (surface === 'dashboard' || surface === 'dashboardPage') return Boolean(win && win === dashboardWindow);
          return Boolean(win && (surface === 'edgeDock' ? edgeDockController?.owns(win) : notchController?.owns(win)));
        },
        placementContext: () => {
          const stats = latestStats ? electronPresentationStats(latestStats) : null;
          return {
            defaultEdgeDockProviders: edgeDockPresentationApi.connectedLimitProviders(stats, {
              limitsEnabled: settings.limitsEnabled !== false,
              limitProviders: settings.limitProviders,
              limitProviderOrder: settings.limitProviderOrder
            }),
            trayPresetLayout: notchSummaryLayout({ ...settings, notchSummaryMode: 'tray' }, stats)
          };
        },
      });
      void pluginRuntime.start().catch(error => console.warn(`[plugins] startup: ${error.message}`));
      pluginRuntime.manager.onChanged(() => { repaintDockSurfaces(); refreshTrayContextMenu(); });
      if (latestStats) pluginRuntime.publishStats(electronPresentationStats(latestStats), latestStats);
    } catch (error) {
      pluginRuntime = null;
      console.warn(`[plugins] runtime failed to start: ${error.message}`);
    }
  }
  scheduleStartupAppUpdateCheck();
  startAppUpdateBackgroundChecks();
});

app.on('second-instance', () => {
  if (!settings) return;
  // Windows can dispatch this inside the native window constructor, before
  // createWindow assigns mainWindow. Wait for that construction to return.
  setImmediate(focusExistingWindow);
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !mainWindowHibernated) app.quit();
});
// Every window shares one renderer, so a crash blanks them all. Main is the
// source of truth and republishes settings and stats on load, so reload each
// crashed page rather than leaving the widget dead. A page that crashes again
// within the cooldown is left alone: reloading a deterministic failure would
// only loop.
const rendererCrashReloadAt = new Map();
app.on('render-process-gone', (_event, contents, details) => {
  if (mainWindow && contents === mainWindow.webContents) lastRendererStatsFingerprint = null;
  if (quitRequested || details.reason === 'clean-exit') return;
  if (!contents || contents.isDestroyed()) return;
  const reloadAt = rendererCrashReloadAt.get(contents.id) || 0;
  if (Date.now() - reloadAt < 30_000) return;
  rendererCrashReloadAt.set(contents.id, Date.now());
  // Let the crashed host finish tearing down before recreating the page.
  setTimeout(() => {
    if (contents.isDestroyed()) return;
    try { contents.reload(); } catch (_) {}
  }, 250);
});
// Every quit route (Cmd+Q, last window closed, system shutdown) lands here.
// Drain queued quota-history writes with a bounded synchronous worker barrier,
// then keep performQuit synchronous through to the exit. No preventDefault:
// taking the quit over would cancel an OS-initiated logout or restart on macOS.
app.on('before-quit', () => {
  leaderboard?.disconnect();
  quitRequested = true;
  if (typeof recapVideoExporter !== 'undefined') recapVideoExporter?.cancelActive();
  widgetInvites.flushPending();
  cancelMainWindowHibernate();
  idleHeapCollector?.stop();
  limitsHistoryController?.dispose();
  limitsHistoryStore?.closeSync();
  // An updater can abort this quit; subsequent reads need an open store.
  limitsHistoryStore = null;
  antigravityCliAccountsOwner?.cancelLogin();
  cancelAntigravityManagedAccountLogin();
  workbuddyManagedAccountService?.cancelLogin();
  void cursorAccountsOwner?.cancelBrowserLogin();
  resetMacWidgetReloadThrottle();
  if (rateRefreshTimer) clearInterval(rateRefreshTimer);
  if (appUpdateBackgroundTimer) clearInterval(appUpdateBackgroundTimer);
  stopTaskbarZOrderKeeper();
  unregisterWindowToggleShortcut();
  dockSessionExpiry.cancel();
  edgeDockController?.stop();
  notchController?.dispose();
  if (typeof onboardingController !== 'undefined') onboardingController?.close();
  releaseStationarySpace();
  clearTimeout(notchRateTimer);
  electronWorkbuddyLocalAuth.dispose();
  if (skipForcedQuit) { disposePluginRuntime(); return; }
  performQuit();
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, requestAppQuit);
}
