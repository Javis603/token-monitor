// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CLIENT_LABELS } = require('../shared/clientCatalog');
const { VENDOR_LABELS, VENDOR_PRESENTATION, vendorColors } = require('../shared/vendorPresentation');
const {
  MAC_BACKDROP_LIQUID_GLASS,
  MAC_BACKDROP_LIQUID_GLASS_CLEAR,
  MAC_BACKDROP_VIBRANCY,
  normalizeMacBackdropMode
} = require('./macBackdropMode');
const {
  WINDOWS_BACKDROP_ACRYLIC,
  WINDOWS_BACKDROP_MICA,
  normalizeWindowsBackdropMode
} = require('./windowsBackdropMode');
const {
  DEFAULT_THEME,
  THEME_PRESETS,
  isLightHex,
  normalizeHex,
  themePalette,
  themePaletteKey
} = require('./renderer/themePresets');

const ONBOARDING_VERSION = 1;

const USER_DATA_ARTIFACT_FILES = Object.freeze([
  'credentials.json',
  'last-stats.json',
  'limits-history.sqlite',
  'hub-devices.json',
  'icloud-revisions.json',
  'exchange-rates.json',
  'tokscale-managed-pricing.json',
  'window-state.json'
]);

const SHARED_DATA_ARTIFACT_FILES = Object.freeze([
  'last-stats.json',
  'collector-anchor.json',
  'session-usage-archive.sqlite',
  'session-usage-archive.json',
  'daily-history-archive.json'
]);

/**
 * Curated accent swatches aligned with Token Monitor v0.109+'s hue-free
 * monochrome default (`#ecebe8` dark / `#1f1e1c` light), plus optional accents.
 */
const ONBOARDING_ACCENT_SWATCHES = Object.freeze([
  Object.freeze({ id: 'monochrome', hex: '#ecebe8', lightHex: '#1f1e1c', isDefault: true }),
  Object.freeze({ id: 'blue', hex: '#3b8eff', lightHex: '#2563eb', isDefault: false }),
  Object.freeze({ id: 'mint', hex: '#b7ead4', lightHex: '#18794e', isDefault: false }),
  Object.freeze({ id: 'iris', hex: '#a78bfa', lightHex: '#7c3aed', isDefault: false }),
  Object.freeze({ id: 'amber', hex: '#f4a073', lightHex: '#d97706', isDefault: false }),
  Object.freeze({ id: 'rose', hex: '#f47788', lightHex: '#e11d48', isDefault: false })
]);

/** @type {Record<string, string>} */
const DEFAULT_VENDOR_COLOR_MAP = Object.freeze(vendorColors());
/** @type {Record<string, string>} */
const VENDOR_LABEL_MAP = VENDOR_LABELS;
/** @type {Record<string, string>} */
const CLIENT_LABEL_MAP = CLIENT_LABELS;
/** @type {Map<string, { id: string, color?: string, widgetColor?: string, widgetInk?: boolean }>} */
const VENDOR_ENTRY_BY_ID = new Map(VENDOR_PRESENTATION.map((entry) => [entry.id, entry]));

/**
 * @param {string | undefined | null} value
 * @returns {boolean}
 */
function isTruthyFlag(value) {
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * @param {{ env?: Record<string, string | undefined>, argv?: string[] }} [options]
 * @returns {boolean}
 */
function isOnboardingForced(options = {}) {
  const env = options.env || {};
  const argv = Array.isArray(options.argv) ? options.argv : [];
  if (isTruthyFlag(env.TOKEN_MONITOR_SHOW_ONBOARDING)) return true;
  return argv.some((arg) => arg === '--onboarding' || arg === '--show-onboarding' || arg === '--onboarding=1' || arg === '--onboarding=true');
}

/**
 * @param {{
 *   userDataDir?: string,
 *   sharedDataDir?: string,
 *   existsSync?: (filePath: string) => boolean
 * }} [options]
 * @returns {string[]}
 */
function detectExistingUserArtifacts(options = {}) {
  const exists = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
  /** @type {string[]} */
  const found = [];
  if (options.userDataDir) {
    for (const file of USER_DATA_ARTIFACT_FILES) {
      const target = path.join(options.userDataDir, file);
      try {
        if (exists(target)) found.push(target);
      } catch (_) {}
    }
  }
  if (options.sharedDataDir) {
    for (const file of SHARED_DATA_ARTIFACT_FILES) {
      const target = path.join(options.sharedDataDir, file);
      try {
        if (exists(target)) found.push(target);
      } catch (_) {}
    }
  }
  return found;
}

/**
 * Upgrade Migration Gate: decides whether First-Launch Onboarding should open.
 *
 * Existing users upgrading to a build with onboarding are never interrupted:
 * if `settings.json` has user keys or any usage/archive/credential artifact
 * exists on disk, return `show: false` with `shouldPersistMigration: true`.
 *
 * @param {{
 *   settings?: Record<string, any> | null,
 *   savedSettings?: Record<string, any> | null,
 *   settingsFileExisted?: boolean,
 *   userDataDir?: string,
 *   sharedDataDir?: string,
 *   existsSync?: (filePath: string) => boolean,
 *   env?: Record<string, string | undefined>,
 *   argv?: string[]
 * }} [options]
 */
function shouldShowFirstLaunchOnboarding(options = {}) {
  const settings = options.settings || {};
  const savedSettings = options.savedSettings;
  const settingsFileExisted = options.settingsFileExisted === true;
  const savedKeys = savedSettings && typeof savedSettings === 'object' && !Array.isArray(savedSettings)
    ? Object.keys(savedSettings)
    : [];
  const hasSavedSettingsTrace = settingsFileExisted && (savedSettings == null || savedKeys.length > 0);
  const diskArtifacts = detectExistingUserArtifacts({
    userDataDir: options.userDataDir,
    sharedDataDir: options.sharedDataDir,
    existsSync: options.existsSync
  });
  const existingInstall = hasSavedSettingsTrace || diskArtifacts.length > 0;
  const alreadyCompleted = settings.onboardingCompleted === true
    || Number(settings.onboardingVersion || 0) >= ONBOARDING_VERSION;

  if (isOnboardingForced({ env: options.env, argv: options.argv })) {
    return {
      show: true,
      mode: existingInstall || alreadyCompleted ? 'replay' : 'first-launch',
      reason: 'forced',
      shouldPersistMigration: false,
      existingInstall
    };
  }

  if (alreadyCompleted) {
    return {
      show: false,
      mode: 'none',
      reason: 'already-completed',
      shouldPersistMigration: false,
      existingInstall
    };
  }

  if (existingInstall) {
    return {
      show: false,
      mode: 'none',
      reason: 'existing-user-migrated',
      shouldPersistMigration: true,
      existingInstall: true
    };
  }

  return {
    show: true,
    mode: 'first-launch',
    reason: 'fresh-install',
    shouldPersistMigration: false,
    existingInstall: false
  };
}

/**
 * @param {string} providerId
 * @returns {string}
 */
function canonicalToolIdForLimitProvider(providerId) {
  const raw = String(providerId || '').trim().toLowerCase();
  if (raw === 'factory') return 'droid';
  if (raw === 'moonshot') return 'kimi';
  if (raw === 'xai') return 'grok';
  if (raw === 'zaiteam') return 'zai';
  return raw;
}

/**
 * Extracts a live-discovery summary for Step 1 from a Token Monitor stats snapshot.
 *
 * @param {Record<string, any> | null | undefined} stats
 * @param {{
 *   scanPhase?: 'scanning' | 'partial' | 'complete',
 *   wslActive?: boolean,
 *   wslInstalled?: boolean
 * }} [meta]
 */
function extractDiscoveredTools(stats, meta = {}) {
  const periods = stats?.periods || {};
  const todayClients = periods.today?.clients || {};
  const monthClients = periods.month?.clients || {};
  const allTimeClients = periods.allTime?.clients || {};
  const monthCosts = periods.month?.clientCosts || {};
  const todayCosts = periods.today?.clientCosts || {};
  const allTimeCosts = periods.allTime?.clientCosts || {};

  /** @type {Map<string, {
   *   clientId: string,
   *   displayName: string,
   *   color: string,
   *   widgetInk: boolean,
   *   todayTokens: number,
   *   monthTokens: number,
   *   allTimeTokens: number,
   *   tokens: number,
   *   costUsd: number,
   *   accountsCount: number,
   *   hasBalance: boolean,
   *   hasLimits: boolean,
   *   remainingPercent: number | null,
   *   kind: 'usage' | 'limit' | 'both'
   * }>} */
  const discovered = new Map();

  /** @param {string} id */
  const ensureEntry = (id) => {
    const cleanId = String(id || '').trim().toLowerCase();
    if (!cleanId || cleanId === 'unknown' || cleanId === 'unattributed' || cleanId === 'synthetic') return null;
    let entry = discovered.get(cleanId);
    if (!entry) {
      const presentation = VENDOR_ENTRY_BY_ID.get(cleanId);
      const displayName = CLIENT_LABEL_MAP[cleanId]
        || VENDOR_LABEL_MAP[cleanId]
        || (cleanId.charAt(0).toUpperCase() + cleanId.slice(1));
      entry = {
        clientId: cleanId,
        displayName,
        color: presentation?.widgetColor || presentation?.color || DEFAULT_VENDOR_COLOR_MAP[cleanId] || DEFAULT_VENDOR_COLOR_MAP.default,
        widgetInk: Boolean(presentation?.widgetInk),
        todayTokens: 0,
        monthTokens: 0,
        allTimeTokens: 0,
        tokens: 0,
        costUsd: 0,
        accountsCount: 0,
        hasBalance: false,
        hasLimits: false,
        remainingPercent: null,
        kind: 'usage'
      };
      discovered.set(cleanId, entry);
    }
    return entry;
  };

  const clientIds = new Set([
    ...Object.keys(todayClients),
    ...Object.keys(monthClients),
    ...Object.keys(allTimeClients)
  ]);

  for (const id of clientIds) {
    const todayTokens = Math.max(0, Math.round(Number(todayClients[id]) || 0));
    const monthTokens = Math.max(0, Math.round(Number(monthClients[id]) || 0));
    const allTimeTokens = Math.max(0, Math.round(Number(allTimeClients[id]) || 0));
    const tokens = monthTokens || todayTokens || allTimeTokens;
    if (tokens <= 0) continue;
    const entry = ensureEntry(id);
    if (!entry) continue;
    entry.todayTokens = todayTokens;
    entry.monthTokens = monthTokens;
    entry.allTimeTokens = allTimeTokens;
    entry.tokens = tokens;
    entry.costUsd = Number(monthCosts[id] ?? todayCosts[id] ?? allTimeCosts[id] ?? 0) || 0;
  }

  const limitProviders = Array.isArray(stats?.limits?.providers) ? stats.limits.providers : [];
  /** @type {Map<string, Set<string>>} */
  const accountsByTool = new Map();
  for (const row of limitProviders) {
    if (!row || typeof row !== 'object') continue;
    const isConnected = row.status === 'ok'
      || (Array.isArray(row.windows) && row.windows.length > 0 && row.status !== 'notConfigured');
    if (!isConnected) continue;
    const toolId = canonicalToolIdForLimitProvider(row.provider);
    if (!toolId) continue;
    const hadUsage = discovered.has(toolId);
    const entry = ensureEntry(toolId);
    if (!entry) continue;
    entry.kind = hadUsage ? 'both' : 'limit';
    entry.hasLimits = true;
    const accountKey = String(row.accountId || row.accountEmail || row.accountName || row.accountLabel || 'default');
    let seen = accountsByTool.get(toolId);
    if (!seen) {
      seen = new Set();
      accountsByTool.set(toolId, seen);
    }
    seen.add(accountKey);
    entry.accountsCount = seen.size;
    // Key monetary/credit balance purely off windows[].metric === 'credits'.
    if (Array.isArray(row.windows)) {
      for (const win of row.windows) {
        if (!win || typeof win !== 'object') continue;
        if (win.metric === 'credits') {
          entry.hasBalance = true;
          continue;
        }
        const rawRemaining = win.remainingPercent !== null && win.remainingPercent !== undefined && win.remainingPercent !== ''
          ? Number(win.remainingPercent)
          : (win.usedPercent !== null && win.usedPercent !== undefined && win.usedPercent !== ''
            ? 100 - Number(win.usedPercent)
            : NaN);
        if (Number.isFinite(rawRemaining)) {
          const clamped = Math.max(0, Math.min(100, Math.round(rawRemaining)));
          if (entry.remainingPercent === null || clamped < entry.remainingPercent) {
            entry.remainingPercent = clamped;
          }
        }
      }
    }
  }

  const tools = [...discovered.values()].sort((left, right) => {
    if (right.tokens !== left.tokens) return right.tokens - left.tokens;
    if (right.accountsCount !== left.accountsCount) return right.accountsCount - left.accountsCount;
    return left.displayName.localeCompare(right.displayName);
  });

  const periodTotal = Math.max(
    0,
    Math.round(Number(periods.month?.totalTokens) || Number(periods.today?.totalTokens) || Number(periods.allTime?.totalTokens) || 0)
  );
  const summedTokens = tools.reduce((sum, tool) => sum + tool.tokens, 0);
  const totalTokens30d = periodTotal || summedTokens;
  const limitsCount = tools.filter((tool) => tool.hasLimits).length;

  return {
    tools,
    totalToolsCount: tools.length,
    limitsCount,
    totalTokens30d,
    scanPhase: meta.scanPhase || 'scanning',
    wslActive: meta.wslActive === true,
    wslInstalled: meta.wslInstalled === true
  };
}

/**
 * Available glass material cards for the current OS, matching Token Monitor's
 * real backdrop settings (`macBackdrop` on macOS 26+, `windowsBackdrop` on Windows).
 *
 * @param {{ platform?: string, liquidGlassSupported?: boolean }} [envInfo]
 * @returns {Array<'liquid-glass' | 'liquid-glass-clear' | 'frosted' | 'acrylic' | 'mica' | 'solid'>}
 */
function availableMaterialChoices(envInfo = {}) {
  const platform = envInfo.platform || 'darwin';
  if (platform === 'darwin') {
    return envInfo.liquidGlassSupported === true
      ? ['liquid-glass', 'liquid-glass-clear', 'frosted']
      : ['frosted', 'solid'];
  }
  if (platform === 'win32') {
    return ['acrylic', 'mica', 'solid'];
  }
  return ['frosted', 'solid'];
}

/**
 * Maps Step 3 visual selections into Token Monitor v0.109+'s real appearance
 * settings (`macGlassFollowSystem`, `themeBase`, `themeColors`,
 * `macGlassDarkColors`, `macGlassLightColors`, `macBackdrop`/`windowsBackdrop`).
 *
 * @param {{
 *   material?: string,
 *   appearance?: 'system' | 'dark' | 'light',
 *   accentId?: string,
 *   customAccentHex?: string
 * }} selection
 * @param {{
 *   platform?: string,
 *   liquidGlassSupported?: boolean,
 *   systemDark?: boolean
 * }} [envInfo]
 */
function resolveOnboardingAppearancePatch(selection = {}, envInfo = {}) {
  const platform = envInfo.platform || 'darwin';
  const liquidGlassSupported = envInfo.liquidGlassSupported === true;
  const systemDark = envInfo.systemDark !== false;

  const material = selection.material || (platform === 'darwin'
    ? (liquidGlassSupported ? 'liquid-glass' : 'frosted')
    : platform === 'win32' ? 'acrylic' : 'frosted');

  /** @type {Record<string, any>} */
  const patch = {};

  if (material === 'solid' || material === 'pure') {
    patch.systemGlass = false;
    patch.glassOpacity = 96;
    patch.glassBlur = 0;
  } else if (platform === 'darwin') {
    patch.systemGlass = true;
    patch.macBackdrop = material === 'liquid-glass-clear' && liquidGlassSupported
      ? MAC_BACKDROP_LIQUID_GLASS_CLEAR
      : material === 'liquid-glass' && liquidGlassSupported
        ? MAC_BACKDROP_LIQUID_GLASS
        : MAC_BACKDROP_VIBRANCY;
    patch.glassOpacity = 35;
    patch.glassBlur = 0;
  } else if (platform === 'win32') {
    patch.systemGlass = true;
    patch.windowsBackdrop = material === 'mica' ? WINDOWS_BACKDROP_MICA : WINDOWS_BACKDROP_ACRYLIC;
    patch.glassOpacity = 35;
    patch.glassBlur = 0;
  } else {
    patch.systemGlass = true;
    patch.glassOpacity = 68;
    patch.glassBlur = 0;
  }

  const appearance = selection.appearance === 'light' || selection.appearance === 'dark'
    ? selection.appearance
    : 'system';
  const resolvedDark = appearance === 'dark' ? true : appearance === 'light' ? false : systemDark;

  const darkPreset = THEME_PRESETS.find((preset) => preset.id === 'dark')?.colors || DEFAULT_THEME;
  const lightPreset = THEME_PRESETS.find((preset) => preset.id === 'light')?.colors || DEFAULT_THEME;

  const swatch = ONBOARDING_ACCENT_SWATCHES.find((item) => item.id === selection.accentId) || ONBOARDING_ACCENT_SWATCHES[0];
  const explicitHex = normalizeHex(selection.customAccentHex);
  const darkAccent = explicitHex || swatch.hex;
  const lightAccent = explicitHex || swatch.lightHex;
  const accentHex = resolvedDark ? darkAccent : lightAccent;
  const isMonochromeDefault = !explicitHex && swatch.isDefault === true;

  if (appearance === 'system') {
    patch.macGlassFollowSystem = true;
    patch.macGlassDarkColors = isMonochromeDefault ? {} : { accent: darkAccent };
    patch.macGlassLightColors = isMonochromeDefault ? {} : { accent: lightAccent };
  } else {
    const basePreset = appearance === 'light' ? lightPreset : darkPreset;
    patch.macGlassFollowSystem = false;
    patch.themeBase = appearance;
    patch.themeColors = {
      ...basePreset,
      accent: accentHex
    };
  }

  const effectiveColors = {
    ...(resolvedDark ? darkPreset : lightPreset),
    accent: accentHex
  };

  return {
    patch,
    effectiveColors,
    resolvedDark,
    material,
    appearance,
    accentHex
  };
}

/**
 * Derives initial selections for the onboarding wizard from saved settings
 * (replay mode) or curated v0.109+ first-launch defaults.
 *
 * @param {Record<string, any>} settings
 * @param {{
 *   mode?: 'first-launch' | 'replay',
 *   platform?: string,
 *   liquidGlassSupported?: boolean,
 *   systemDark?: boolean,
 *   loginItemSupported?: boolean,
 *   loginItemOpenAtLogin?: boolean
 * }} [envInfo]
 */
function deriveInitialOnboardingSelection(settings = {}, envInfo = {}) {
  const mode = envInfo.mode === 'replay' ? 'replay' : 'first-launch';
  const platform = envInfo.platform || 'darwin';
  const liquidGlassSupported = envInfo.liquidGlassSupported === true;
  const systemDark = envInfo.systemDark !== false;

  if (mode === 'first-launch') {
    return {
      language: settings.language || 'auto',
      presence: {
        mainWidget: true,
        notch: false,
        edgeDock: false,
        tray: true
      },
      material: platform === 'darwin'
        ? (liquidGlassSupported ? 'liquid-glass' : 'frosted')
        : platform === 'win32' ? 'acrylic' : 'frosted',
      appearance: 'system',
      accentId: 'monochrome',
      collectionMode: 'live',
      startAtLogin: false
    };
  }

  let material = 'frosted';
  if (settings.systemGlass === false) {
    material = platform === 'darwin' && liquidGlassSupported ? 'frosted' : 'solid';
  } else if (platform === 'darwin') {
    const macMode = normalizeMacBackdropMode(settings.macBackdrop);
    if (liquidGlassSupported && macMode === MAC_BACKDROP_LIQUID_GLASS_CLEAR) {
      material = 'liquid-glass-clear';
    } else if (liquidGlassSupported && macMode === MAC_BACKDROP_LIQUID_GLASS) {
      material = 'liquid-glass';
    } else {
      material = 'frosted';
    }
  } else if (platform === 'win32') {
    const winBackdrop = normalizeWindowsBackdropMode(settings.windowsBackdrop);
    material = winBackdrop === WINDOWS_BACKDROP_MICA || winBackdrop === 'mica-alt' ? 'mica' : 'acrylic';
  }

  const scheme = systemDark ? 'dark' : 'light';
  const followSystem = settings.macGlassFollowSystem !== false;
  const activePalette = themePalette(settings, themePaletteKey(settings, scheme)) || {};
  const appearance = followSystem
    ? 'system'
    : (isLightHex(activePalette.bg) ? 'light' : 'dark');

  const savedAccent = normalizeHex(activePalette.accent);
  const matchedSwatch = savedAccent
    ? ONBOARDING_ACCENT_SWATCHES.find((item) => item.hex === savedAccent || item.lightHex === savedAccent)
    : ONBOARDING_ACCENT_SWATCHES[0];

  const showTrayIcon = settings.showTrayIcon !== false;
  const trayMode = showTrayIcon && settings.trayMode === true;

  const savedCollectionMode = settings.collectionMode === 'smart'
    ? 'smart'
    : settings.collectionMode === 'interval'
      ? 'interval'
      : 'live';

  return {
    language: settings.language || 'auto',
    presence: {
      mainWidget: !trayMode,
      notch: platform === 'darwin' && settings.notchEnabled === true,
      edgeDock: settings.edgeDockEnabled === true,
      tray: showTrayIcon
    },
    material,
    appearance,
    accentId: matchedSwatch ? matchedSwatch.id : 'monochrome',
    collectionMode: savedCollectionMode,
    startAtLogin: Boolean(envInfo.loginItemSupported && (envInfo.loginItemOpenAtLogin || settings.startAtLogin))
  };
}

/**
 * Converts final onboarding presence + look + launch choices into a Token
 * Monitor settings patch without touching multi-device sync settings.
 *
 * @param {{
 *   language?: string,
 *   presence?: { mainWidget?: boolean, notch?: boolean, edgeDock?: boolean, tray?: boolean },
 *   material?: string,
 *   appearance?: 'system' | 'dark' | 'light',
 *   accentId?: string,
 *   collectionMode?: 'live' | 'smart' | 'interval',
 *   startAtLogin?: boolean
 * }} selection
 * @param {Record<string, any>} _previousSettings
 * @param {{
 *   platform?: string,
 *   liquidGlassSupported?: boolean,
 *   systemDark?: boolean,
 *   loginItemSupported?: boolean
 * }} [envInfo]
 */
function buildOnboardingCompletionPatch(selection = {}, _previousSettings = {}, envInfo = {}) {
  const platform = envInfo.platform || 'darwin';
  const presence = selection.presence || {};
  const tray = presence.tray !== false;
  const notch = platform === 'darwin' && presence.notch === true;
  const edgeDock = presence.edgeDock === true;
  let mainWidget = presence.mainWidget !== false;

  // Never leave the user with zero visible entry points.
  if (!mainWidget && !tray && !notch && !edgeDock) {
    mainWidget = true;
  }

  const appearanceResolved = resolveOnboardingAppearancePatch(selection, envInfo);

  /** @type {Record<string, any>} */
  const patch = {
    onboardingCompleted: true,
    onboardingVersion: ONBOARDING_VERSION,
    ...(selection.language ? { language: selection.language } : {}),
    showTrayIcon: tray,
    trayMode: !mainWidget && tray,
    notchEnabled: notch,
    edgeDockEnabled: edgeDock,
    ...appearanceResolved.patch
  };

  if (selection.collectionMode === 'live' || selection.collectionMode === 'smart') {
    patch.collectionMode = selection.collectionMode;
  }

  if (envInfo.loginItemSupported && typeof selection.startAtLogin === 'boolean') {
    patch.startAtLogin = selection.startAtLogin;
  }

  return {
    patch,
    showMainWindowAfterExit: mainWidget
  };
}

module.exports = {
  ONBOARDING_ACCENT_SWATCHES,
  ONBOARDING_VERSION,
  SHARED_DATA_ARTIFACT_FILES,
  USER_DATA_ARTIFACT_FILES,
  availableMaterialChoices,
  buildOnboardingCompletionPatch,
  deriveInitialOnboardingSelection,
  detectExistingUserArtifacts,
  extractDiscoveredTools,
  isOnboardingForced,
  resolveOnboardingAppearancePatch,
  shouldShowFirstLaunchOnboarding
};
