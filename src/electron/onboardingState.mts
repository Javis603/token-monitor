import fs from 'node:fs';
import path from 'node:path';
import clientCatalog from '../shared/clientCatalog.js';
import currencyApi from '../shared/currency.js';
import vendorPresentation from '../shared/vendorPresentation.js';
import macBackdropMode from './macBackdropMode.js';
import windowsBackdropMode from './windowsBackdropMode.js';
import glassRendering from './renderer/glassRendering.js';
import themePresets from './renderer/themePresets.js';
import { defaultCollectionPreferences, normalizeCollectionPreferences } from './settings/collection.mts';

export type OnboardingMode = 'first-launch' | 'replay';
export type OnboardingScanPhase = 'scanning' | 'partial' | 'complete';
export type OnboardingMaterial = 'liquid-glass' | 'liquid-glass-clear' | 'frosted' | 'accent' | 'acrylic' | 'mica' | 'solid';
export type OnboardingAppearance = 'system' | 'dark' | 'light';
export type OnboardingCollectionMode = typeof defaultCollectionPreferences.collectionMode;

export interface OnboardingAccentSwatch {
  readonly id: string;
  readonly hex: string;
  readonly lightHex: string;
  readonly isDefault: boolean;
}

export interface OnboardingPresenceSelection {
  mainWidget?: boolean;
  notch?: boolean;
  edgeDock?: boolean;
  tray?: boolean;
}

export interface OnboardingSelection {
  language?: string;
  currency?: string;
  presence?: OnboardingPresenceSelection;
  material?: string;
  appearance?: OnboardingAppearance;
  accentId?: string;
  customAccentHex?: string;
  appearanceTouched?: boolean;
  materialTouched?: boolean;
  collectionTouched?: boolean;
  collectionMode?: OnboardingCollectionMode;
  collectionIntervalMs?: number;
  startAtLogin?: boolean;
}

export interface NormalizedOnboardingSelection {
  language: string;
  currency: string;
  presence: {
    mainWidget: boolean;
    notch: boolean;
    edgeDock: boolean;
    tray: boolean;
  };
  material: OnboardingMaterial;
  appearance: OnboardingAppearance;
  accentId: string;
  collectionMode: OnboardingCollectionMode;
  collectionIntervalMs: number;
  startAtLogin: boolean;
}

export interface DiscoveredToolSummary {
  clientId: string;
  displayName: string;
  color: string;
  widgetInk: boolean;
  todayTokens: number;
  monthTokens: number;
  allTimeTokens: number;
  tokens: number;
  costUsd: number;
  accountsCount: number;
  hasBalance: boolean;
  hasLimits: boolean;
  remainingPercent: number | null;
  kind: 'usage' | 'limit' | 'both';
}

export interface DiscoverySnapshot {
  tools: DiscoveredToolSummary[];
  totalToolsCount: number;
  limitsCount: number;
  totalTokens30d: number;
  scanPhase: OnboardingScanPhase;
  wslActive: boolean;
  wslInstalled: boolean;
}

export interface OnboardingGateDecision {
  show: boolean;
  mode: OnboardingMode | 'none';
  reason: 'forced' | 'already-completed' | 'existing-user-migrated' | 'fresh-install';
  shouldPersistMigration: boolean;
  existingInstall: boolean;
}

export interface OnboardingEnvInfo {
  mode?: OnboardingMode;
  platform?: string;
  liquidGlassSupported?: boolean;
  edgeDockSupported?: boolean;
  systemDark?: boolean;
  loginItemSupported?: boolean;
  loginItemOpenAtLogin?: boolean;
}

export interface ResolvedAppearancePatch {
  patch: Record<string, unknown>;
  effectiveColors: Record<string, string>;
  resolvedDark: boolean;
  material: string;
  appearance: OnboardingAppearance;
  accentHex: string;
  glassOpacity: number;
}

interface VendorEntry {
  id: string;
  color?: string;
  widgetColor?: string;
  widgetInk?: boolean;
}

const { CLIENT_LABELS } = clientCatalog;
const { normalizeCurrency } = currencyApi;
const { VENDOR_LABELS, VENDOR_PRESENTATION, vendorColors } = vendorPresentation;
const {
  MAC_BACKDROP_LIQUID_GLASS,
  MAC_BACKDROP_LIQUID_GLASS_CLEAR,
  MAC_BACKDROP_VIBRANCY,
  normalizeMacBackdropMode
} = macBackdropMode;
const {
  WINDOWS_BACKDROP_ACCENT,
  WINDOWS_BACKDROP_ACRYLIC,
  WINDOWS_BACKDROP_MICA,
  normalizeWindowsBackdropMode
} = windowsBackdropMode;
const { renderedGlassOpacity } = glassRendering;
const {
  DEFAULT_THEME,
  THEME_PRESETS,
  isLightHex,
  normalizeHex,
  themePalette,
  themePaletteKey
} = themePresets;

export const ONBOARDING_VERSION = 1;

export const USER_DATA_ARTIFACT_FILES = Object.freeze([
  'credentials.json',
  'last-stats.json',
  'limits-history.sqlite',
  'hub-devices.json',
  'icloud-revisions.json',
  'exchange-rates.json',
  'tokscale-managed-pricing.json',
  'window-state.json'
]);

export const SHARED_DATA_ARTIFACT_FILES = Object.freeze([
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
export const ONBOARDING_ACCENT_SWATCHES: readonly OnboardingAccentSwatch[] = Object.freeze([
  Object.freeze({ id: 'monochrome', hex: '#ecebe8', lightHex: '#1f1e1c', isDefault: true }),
  Object.freeze({ id: 'blue', hex: '#3b8eff', lightHex: '#2563eb', isDefault: false }),
  Object.freeze({ id: 'mint', hex: '#b7ead4', lightHex: '#18794e', isDefault: false }),
  Object.freeze({ id: 'iris', hex: '#a78bfa', lightHex: '#7c3aed', isDefault: false }),
  Object.freeze({ id: 'amber', hex: '#f4a073', lightHex: '#d97706', isDefault: false }),
  Object.freeze({ id: 'rose', hex: '#f47788', lightHex: '#e11d48', isDefault: false })
]);

const DEFAULT_VENDOR_COLOR_MAP: Readonly<Record<string, string>> = Object.freeze(vendorColors());
const VENDOR_LABEL_MAP: Record<string, string> = VENDOR_LABELS;
const CLIENT_LABEL_MAP: Record<string, string> = CLIENT_LABELS;
const VENDOR_ENTRY_BY_ID = new Map<string, VendorEntry>(
  (VENDOR_PRESENTATION as VendorEntry[]).map((entry) => [entry.id, entry])
);

function isTruthyFlag(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

export function isOnboardingForced(options: { env?: Record<string, string | undefined>; argv?: string[] } = {}): boolean {
  const env = options.env || {};
  const argv = Array.isArray(options.argv) ? options.argv : [];
  if (isTruthyFlag(env.TOKEN_MONITOR_SHOW_ONBOARDING)) return true;
  return argv.some((arg) => arg === '--onboarding' || arg === '--show-onboarding' || arg === '--onboarding=1' || arg === '--onboarding=true');
}

export function detectExistingUserArtifacts(options: {
  userDataDir?: string;
  sharedDataDir?: string;
  existsSync?: (filePath: string) => boolean;
} = {}): string[] {
  const exists = typeof options.existsSync === 'function' ? options.existsSync : fs.existsSync;
  const found: string[] = [];
  if (options.userDataDir) {
    for (const file of USER_DATA_ARTIFACT_FILES) {
      const target = path.join(options.userDataDir, file);
      try {
        if (exists(target)) found.push(target);
      } catch {
        // Ignore unreadable probe paths.
      }
    }
  }
  if (options.sharedDataDir) {
    for (const file of SHARED_DATA_ARTIFACT_FILES) {
      const target = path.join(options.sharedDataDir, file);
      try {
        if (exists(target)) found.push(target);
      } catch {
        // Ignore unreadable probe paths.
      }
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
 */
export function shouldShowFirstLaunchOnboarding(options: {
  settings?: Record<string, unknown> | null;
  savedSettings?: Record<string, unknown> | null;
  settingsFileExisted?: boolean;
  preExistingArtifacts?: string[];
  userDataDir?: string;
  sharedDataDir?: string;
  existsSync?: (filePath: string) => boolean;
  env?: Record<string, string | undefined>;
  argv?: string[];
} = {}): OnboardingGateDecision {
  const settings = options.settings || {};
  const savedSettings = options.savedSettings;
  const settingsFileExisted = options.settingsFileExisted === true;
  const savedKeys = savedSettings && typeof savedSettings === 'object' && !Array.isArray(savedSettings)
    ? Object.keys(savedSettings)
    : [];
  const hasSavedSettingsTrace = settingsFileExisted && (savedSettings == null || savedKeys.length > 0);
  const diskArtifacts = Array.isArray(options.preExistingArtifacts)
    ? options.preExistingArtifacts
    : detectExistingUserArtifacts({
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

function canonicalToolIdForLimitProvider(providerId: unknown): string {
  const raw = String(providerId || '').trim().toLowerCase();
  if (raw === 'factory') return 'droid';
  if (raw === 'moonshot') return 'kimi';
  if (raw === 'xai') return 'grok';
  if (raw === 'zaiteam') return 'zai';
  return raw;
}

interface PeriodBucket {
  clients?: Record<string, unknown>;
  clientCosts?: Record<string, unknown>;
  totalTokens?: unknown;
}

interface LimitWindowLike {
  metric?: unknown;
  remainingPercent?: unknown;
  usedPercent?: unknown;
}

interface LimitProviderRowLike {
  provider?: unknown;
  status?: unknown;
  windows?: LimitWindowLike[];
  accountId?: unknown;
  accountEmail?: unknown;
  accountName?: unknown;
  accountLabel?: unknown;
}

interface StatsLike {
  periods?: {
    today?: PeriodBucket;
    month?: PeriodBucket;
    allTime?: PeriodBucket;
  };
  today?: PeriodBucket;
  month?: PeriodBucket;
  allTime?: PeriodBucket;
  limits?: {
    providers?: LimitProviderRowLike[];
  };
}

/**
 * Extracts a live-discovery summary for Step 1 from either an aggregated stats
 * snapshot (`{ periods: { today, month, allTime }, limits }`) or a raw local
 * device record (`{ today, month, allTime, limits }`).
 */
export function extractDiscoveredTools(
  stats: StatsLike | null | undefined,
  meta: { scanPhase?: OnboardingScanPhase; wslActive?: boolean; wslInstalled?: boolean } = {}
): DiscoverySnapshot {
  const periods = stats?.periods || stats || {};
  const todayClients = periods.today?.clients || {};
  const monthClients = periods.month?.clients || {};
  const allTimeClients = periods.allTime?.clients || {};
  const monthCosts = periods.month?.clientCosts || {};

  const discovered = new Map<string, DiscoveredToolSummary>();

  const ensureEntry = (id: string): DiscoveredToolSummary | null => {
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
    if (monthTokens <= 0 && todayTokens <= 0 && allTimeTokens <= 0) continue;
    const entry = ensureEntry(id);
    if (!entry) continue;
    entry.todayTokens = todayTokens;
    entry.monthTokens = monthTokens;
    entry.allTimeTokens = allTimeTokens;
    // Keep per-tool token totals strictly aligned with the calendar-month total
    // so shares stay within 0-100% and never mix lifetime history into monthly totals.
    entry.tokens = monthTokens;
    entry.costUsd = Number(monthCosts[id] ?? 0) || 0;
  }

  const limitProviders = Array.isArray(stats?.limits?.providers) ? stats.limits.providers : [];
  const accountsByTool = new Map<string, Set<string>>();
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
      seen = new Set<string>();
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
            : Number.NaN);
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
    if (right.allTimeTokens !== left.allTimeTokens) return right.allTimeTokens - left.allTimeTokens;
    if (right.accountsCount !== left.accountsCount) return right.accountsCount - left.accountsCount;
    return left.displayName.localeCompare(right.displayName);
  });

  const rawMonthTotal = periods.month?.totalTokens;
  const hasExplicitMonthTotal = rawMonthTotal !== undefined && rawMonthTotal !== null && rawMonthTotal !== '';
  const summedTokens = tools.reduce((sum, tool) => sum + tool.tokens, 0);
  const totalTokens30d = hasExplicitMonthTotal
    ? Math.max(0, Math.round(Number(rawMonthTotal) || 0))
    : summedTokens;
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
 */
export function availableMaterialChoices(envInfo: { platform?: string; liquidGlassSupported?: boolean } = {}): OnboardingMaterial[] {
  const platform = envInfo.platform || 'darwin';
  if (platform === 'darwin') {
    return envInfo.liquidGlassSupported === true
      ? ['liquid-glass', 'liquid-glass-clear', 'frosted']
      : ['frosted', 'solid'];
  }
  if (platform === 'win32') {
    return ['accent', 'acrylic', 'mica'];
  }
  return ['frosted', 'solid'];
}

/**
 * Maps Step 3 visual selections into Token Monitor v0.109+'s real appearance
 * settings (`macGlassFollowSystem`, `themeBase`, `themeColors`,
 * `macGlassDarkColors`, `macGlassLightColors`, `macBackdrop`/`windowsBackdrop`).
 */
export function resolveOnboardingAppearancePatch(
  selection: OnboardingSelection = {},
  envInfo: {
    mode?: OnboardingMode;
    platform?: string;
    liquidGlassSupported?: boolean;
    systemDark?: boolean;
    previousSettings?: Record<string, unknown>;
  } = {}
): ResolvedAppearancePatch {
  const platform = envInfo.platform || 'darwin';
  const liquidGlassSupported = envInfo.liquidGlassSupported === true;
  const systemDark = envInfo.systemDark !== false;
  const preserveSavedMaterial = envInfo.mode === 'replay' && selection.materialTouched !== true;

  const material = selection.material || (platform === 'darwin'
    ? (liquidGlassSupported ? 'liquid-glass' : 'frosted')
    : platform === 'win32' ? 'accent' : 'frosted');

  const patch: Record<string, unknown> = {};
  let resolvedGlassOpacity: number;

  if (preserveSavedMaterial) {
    const prev = envInfo.previousSettings || {};
    const savedOpacityRaw = prev.glassOpacity == null ? NaN : Number(prev.glassOpacity);
    resolvedGlassOpacity = Math.round(
      renderedGlassOpacity(
        {
          ...prev,
          glassOpacity: Number.isFinite(savedOpacityRaw) ? savedOpacityRaw : (platform === 'linux' ? 68 : 35)
        },
        { platform }
      ) * 100
    );
  } else if (material === 'solid' || material === 'pure') {
    patch.systemGlass = false;
    patch.glassOpacity = 96;
    patch.glassBlur = 0;
    resolvedGlassOpacity = 96;
  } else if (platform === 'darwin') {
    patch.systemGlass = true;
    patch.macBackdrop = material === 'liquid-glass-clear' && liquidGlassSupported
      ? MAC_BACKDROP_LIQUID_GLASS_CLEAR
      : material === 'liquid-glass' && liquidGlassSupported
        ? MAC_BACKDROP_LIQUID_GLASS
        : MAC_BACKDROP_VIBRANCY;
    patch.glassOpacity = 35;
    patch.glassBlur = 0;
    resolvedGlassOpacity = 35;
  } else if (platform === 'win32') {
    patch.systemGlass = true;
    patch.windowsBackdrop = material === 'mica'
      ? WINDOWS_BACKDROP_MICA
      : material === 'accent'
        ? WINDOWS_BACKDROP_ACCENT
        : WINDOWS_BACKDROP_ACRYLIC;
    patch.glassOpacity = 35;
    patch.glassBlur = 0;
    resolvedGlassOpacity = 35;
  } else {
    patch.systemGlass = true;
    patch.glassOpacity = 68;
    patch.glassBlur = 0;
    resolvedGlassOpacity = 68;
  }

  const appearance: OnboardingAppearance = selection.appearance === 'light' || selection.appearance === 'dark'
    ? selection.appearance
    : 'system';
  const resolvedDark = appearance === 'dark' ? true : appearance === 'light' ? false : systemDark;

  const presets = THEME_PRESETS as Array<{ id: string; colors: Record<string, string> }>;
  const darkPreset = presets.find((preset) => preset.id === 'dark')?.colors || DEFAULT_THEME;
  const lightPreset = presets.find((preset) => preset.id === 'light')?.colors || DEFAULT_THEME;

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

  const effectiveColors: Record<string, string> = {
    ...(resolvedDark ? darkPreset : lightPreset),
    accent: accentHex
  };

  return {
    patch,
    effectiveColors,
    resolvedDark,
    material,
    appearance,
    accentHex,
    glassOpacity: resolvedGlassOpacity
  };
}

/**
 * Derives initial selections for the onboarding wizard from saved settings
 * (replay mode) or curated v0.109+ first-launch defaults.
 */
export function deriveInitialOnboardingSelection(
  settings: Record<string, unknown> = {},
  envInfo: OnboardingEnvInfo = {}
): NormalizedOnboardingSelection {
  const mode: OnboardingMode = envInfo.mode === 'replay' ? 'replay' : 'first-launch';
  const platform = envInfo.platform || 'darwin';
  const liquidGlassSupported = envInfo.liquidGlassSupported === true;
  const systemDark = envInfo.systemDark !== false;
  const resolvedCurrency = normalizeCurrency(typeof settings.currency === 'string' ? settings.currency : 'USD');

  if (mode === 'first-launch') {
    return {
      language: typeof settings.language === 'string' && settings.language ? settings.language : 'auto',
      currency: resolvedCurrency,
      presence: {
        mainWidget: true,
        notch: false,
        edgeDock: false,
        tray: true
      },
      material: platform === 'darwin'
        ? (liquidGlassSupported ? 'liquid-glass' : 'frosted')
        : platform === 'win32' ? 'accent' : 'frosted',
      appearance: 'system',
      accentId: 'monochrome',
      collectionMode: 'live',
      collectionIntervalMs: defaultCollectionPreferences.collectionIntervalMs,
      startAtLogin: false
    };
  }

  let material: OnboardingMaterial = 'frosted';
  if (settings.systemGlass === false) {
    material = 'solid';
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
    material = winBackdrop === WINDOWS_BACKDROP_ACCENT
      ? 'accent'
      : (winBackdrop === WINDOWS_BACKDROP_MICA || winBackdrop === 'mica-alt' ? 'mica' : 'acrylic');
  }

  const scheme = systemDark ? 'dark' : 'light';
  const followSystem = settings.macGlassFollowSystem !== false;
  const activePalette = (themePalette(settings, themePaletteKey(settings, scheme)) || {}) as Record<string, string>;
  const appearance: OnboardingAppearance = followSystem
    ? 'system'
    : (isLightHex(activePalette.bg) ? 'light' : 'dark');

  const savedAccent = normalizeHex(activePalette.accent);
  const matchedSwatch = savedAccent
    ? ONBOARDING_ACCENT_SWATCHES.find((item) => item.hex === savedAccent || item.lightHex === savedAccent)
    : ONBOARDING_ACCENT_SWATCHES[0];

  const showTrayIcon = settings.showTrayIcon !== false;
  const trayMode = showTrayIcon && settings.trayMode === true;

  const savedCollection = normalizeCollectionPreferences(settings);

  const edgeDockSupported = envInfo.edgeDockSupported !== undefined
    ? envInfo.edgeDockSupported === true
    : (platform === 'darwin' || platform === 'win32');

  return {
    language: typeof settings.language === 'string' && settings.language ? settings.language : 'auto',
    currency: resolvedCurrency,
    presence: {
      mainWidget: !trayMode,
      notch: platform === 'darwin' && settings.notchEnabled === true,
      edgeDock: edgeDockSupported && settings.edgeDockEnabled === true,
      tray: showTrayIcon
    },
    material,
    appearance,
    accentId: matchedSwatch ? matchedSwatch.id : 'monochrome',
    collectionMode: savedCollection.collectionMode,
    collectionIntervalMs: savedCollection.collectionIntervalMs,
    startAtLogin: Boolean(envInfo.loginItemSupported && (envInfo.loginItemOpenAtLogin || settings.startAtLogin))
  };
}

/**
 * Converts final onboarding presence + look + launch choices into a Token
 * Monitor settings patch without touching multi-device sync settings.
 */
export function buildOnboardingCompletionPatch(
  selection: OnboardingSelection = {},
  previousSettings: Record<string, unknown> = {},
  envInfo: OnboardingEnvInfo = {}
): { patch: Record<string, unknown>; showMainWindowAfterExit: boolean } {
  const platform = envInfo.platform || 'darwin';
  const mode: OnboardingMode = envInfo.mode === 'replay' ? 'replay' : 'first-launch';
  const edgeDockSupported = envInfo.edgeDockSupported !== undefined
    ? envInfo.edgeDockSupported === true
    : (platform === 'darwin' || platform === 'win32');
  const presence = selection.presence || {};
  const tray = presence.tray !== false;
  const notch = platform === 'darwin' && presence.notch === true;
  const edgeDock = edgeDockSupported && presence.edgeDock === true;
  let mainWidget = presence.mainWidget !== false;

  // Hiding the main window is persisted via `trayMode`, which requires the
  // menu bar / tray icon to stay enabled so the user can always reopen settings.
  if (!mainWidget && !tray) {
    mainWidget = true;
  }

  const shouldApplyAppearance = mode !== 'replay' || selection.appearanceTouched === true;
  const appearancePatch = shouldApplyAppearance
    ? resolveOnboardingAppearancePatch(selection, { ...envInfo, mode, previousSettings }).patch
    : {};

  const patch: Record<string, unknown> = {
    onboardingCompleted: true,
    onboardingVersion: ONBOARDING_VERSION,
    ...(selection.language ? { language: selection.language } : {}),
    ...(selection.currency ? { currency: normalizeCurrency(selection.currency) } : {}),
    showTrayIcon: tray,
    trayMode: !mainWidget && tray,
    notchEnabled: notch,
    ...(edgeDockSupported ? { edgeDockEnabled: edgeDock } : {}),
    ...appearancePatch
  };

  // Replay windows are non-modal, so an untouched cadence must not overwrite a newer Settings choice.
  const shouldApplyCollection = mode !== 'replay' || selection.collectionTouched === true;
  if (shouldApplyCollection && (selection.collectionMode === 'live' || selection.collectionMode === 'visible' || selection.collectionMode === 'smart')) {
    patch.collectionMode = selection.collectionMode;
  } else if (shouldApplyCollection && selection.collectionMode === 'interval' && selection.collectionIntervalMs !== undefined) {
    // Only the fixed Settings intervals are accepted; anything else keeps the saved cadence.
    const chosen = normalizeCollectionPreferences(
      { collectionMode: 'interval', collectionIntervalMs: selection.collectionIntervalMs },
      { collectionMode: 'interval', collectionIntervalMs: -1 }
    );
    if (chosen.collectionIntervalMs > 0) {
      patch.collectionMode = 'interval';
      patch.collectionIntervalMs = chosen.collectionIntervalMs;
    }
  }

  if (envInfo.loginItemSupported && typeof selection.startAtLogin === 'boolean') {
    patch.startAtLogin = selection.startAtLogin;
  }

  return {
    patch,
    showMainWindowAfterExit: mainWidget
  };
}
