import compact from '../../shared/compactTokens.js';
import fonts from '../../shared/fontSettings.js';
import helpers from '../../shared/limits/providerHelpers.js';
import mac from '../macBackdropMode.js';
import motion from '../motionPreference.js';
import glass from '../renderer/glassRendering.js';
import models from '../renderer/modelAliases.js';
import theme from '../renderer/themePresets.js';
import numbers from '../tokenNumberAnimation.js';
import windows from '../windowsBackdropMode.js';
import type { createDefaultSettings } from './defaults.mts';

const { parseBoolean } = helpers;
type Settings = ReturnType<typeof createDefaultSettings>;
type Appearance = Pick<Settings,
  | 'glassOpacity' | 'glassBlur' | 'macGlassTint' | 'macClearGlassTint' | 'backgroundImageOpacity'
  | 'systemGlass' | 'windowsBackdrop' | 'macBackdrop' | 'reduceMotion' | 'tokenNumberAnimation'
  | 'showLiveDot' | 'showToolIcons' | 'titleIconOnly' | 'showCompactTotalTokens' | 'detailTokensUseCompactUnits'
  | 'showLiveTokenRate' | 'liveTokenRateScope' | 'compactTokenUnits' | 'tokenRateMode'
  | 'modelAliases' | 'modelAliasGrouping' | 'textSize' | 'interfaceFontFamily' | 'displayFontFamily'
  | 'themeBase' | 'macGlassFollowSystem' | 'macGlassLightColors' | 'macGlassDarkColors' | 'vendorColors'
>;
type Input = Partial<Record<keyof Appearance, unknown>>;
type Preview = Pick<Appearance, 'glassOpacity' | 'glassBlur' | 'macGlassTint' | 'macClearGlassTint'>;

function migrateVendorColors(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const colors: Record<string, unknown> = { ...value };
  if (colors.kilo === undefined && colors.kilocode !== undefined) colors.kilo = colors.kilocode;
  delete colors.kilocode;
  // The legacy MiMo client key is independent of the Xiaomi model vendor.
  if (colors.mimo === undefined && colors.micode !== undefined) colors.mimo = colors.micode;
  delete colors.micode;
  return colors;
}

// Palette edits replace only the supplied maps. An explicit null clears an
// override while an omitted key must leave the other system palette alone.
function paletteOverrides(input: Input) {
  const result: Partial<Appearance> = {};
  if (input.themeBase !== undefined) result.themeBase = theme.normalizeThemeBase(input.themeBase);
  for (const key of ['macGlassLightColors', 'macGlassDarkColors'] as const) {
    if (input[key] !== undefined) result[key] = theme.normalizeOverrides(input[key], theme.INTERFACE_COLOR_KEYS);
  }
  if (input.vendorColors !== undefined) result.vendorColors = migrateVendorColors(input.vendorColors);
  return result;
}

function displayPreferences(current: Input, patch: Input = {}) {
  return {
    macGlassTint: mac.normalizeLiquidGlassTint(patch.macGlassTint ?? current.macGlassTint, 'liquid-glass'),
    macClearGlassTint: mac.normalizeLiquidGlassTint(patch.macClearGlassTint ?? current.macClearGlassTint, 'liquid-glass-clear'),
    backgroundImageOpacity: glass.normalizeBackgroundImageOpacity(patch.backgroundImageOpacity ?? current.backgroundImageOpacity),
    reduceMotion: motion.normalize(patch.reduceMotion ?? current.reduceMotion),
    tokenNumberAnimation: numbers.normalize(patch.tokenNumberAnimation ?? current.tokenNumberAnimation),
    detailTokensUseCompactUnits: parseBoolean(patch.detailTokensUseCompactUnits ?? current.detailTokensUseCompactUnits, false),
    showLiveTokenRate: parseBoolean(patch.showLiveTokenRate ?? current.showLiveTokenRate, false),
    liveTokenRateScope: (patch.liveTokenRateScope ?? current.liveTokenRateScope) === 'device' ? 'device' : 'all',
    compactTokenUnits: compact.normalizeCompactTokenUnits(patch.compactTokenUnits ?? current.compactTokenUnits),
    modelAliases: models.normalizeModelAliases(patch.modelAliases ?? current.modelAliases),
    modelAliasGrouping: models.normalizeModelAliasGrouping(patch.modelAliasGrouping ?? current.modelAliasGrouping),
    textSize: fonts.normalizeTextSize(patch.textSize ?? current.textSize),
    interfaceFontFamily: fonts.normalizeFontFamily(patch.interfaceFontFamily ?? current.interfaceFontFamily),
    displayFontFamily: fonts.normalizeFontFamily(patch.displayFontFamily ?? current.displayFontFamily),
    // Both rates use existing timed totals. This choice never starts a scan.
    tokenRateMode: (patch.tokenRateMode ?? current.tokenRateMode) === 'burn' ? 'burn' : 'speed'
  };
}

// The saved flag can be missing on older installs. Infer it from the custom
// palette and the validated plugin skin before using the fresh-install default.
export function readAppearancePreferences(merged: Input & { themeColors?: unknown; pluginAuthorSkin?: unknown }, savedFollowSystem: unknown) {
  return {
    ...paletteOverrides(merged),
    ...displayPreferences(merged),
    macGlassFollowSystem: parseBoolean(savedFollowSystem, theme.defaultFollowSystemAppearance(merged))
  };
}

function percent(value: number) {
  return Math.max(0, Math.min(100, value));
}

export function normalizeAppearancePatch(patch: Input, current: Appearance) {
  return {
    ...paletteOverrides(patch),
    ...displayPreferences(current, patch),
    ...(patch.macGlassFollowSystem !== undefined ? { macGlassFollowSystem: parseBoolean(patch.macGlassFollowSystem, true) } : {}),
    glassOpacity: percent(Number(patch.glassOpacity ?? current.glassOpacity ?? 35)),
    glassBlur: percent(Number(patch.glassBlur ?? current.glassBlur ?? 0)),
    systemGlass: patch.systemGlass ?? current.systemGlass ?? true,
    windowsBackdrop: windows.normalizeWindowsBackdropMode(patch.windowsBackdrop ?? current.windowsBackdrop),
    macBackdrop: mac.normalizeMacBackdropMode(patch.macBackdrop ?? current.macBackdrop),
    showLiveDot: patch.showLiveDot ?? current.showLiveDot ?? true,
    showToolIcons: patch.showToolIcons ?? current.showToolIcons ?? true,
    titleIconOnly: parseBoolean(patch.titleIconOnly ?? current.titleIconOnly, false),
    showCompactTotalTokens: parseBoolean(patch.showCompactTotalTokens ?? current.showCompactTotalTokens, false)
  };
}

// Range-input previews are transient. Only send the sliders that actually moved.
export function dockAppearancePreviewPatch(patch?: Input | null): Partial<Preview> {
  const preview: Partial<Preview> = {};
  for (const key of ['glassOpacity', 'glassBlur'] as const) {
    const value = Number(patch?.[key]);
    if (Number.isFinite(value)) preview[key] = percent(value);
  }
  if (patch?.macGlassTint !== undefined) preview.macGlassTint = mac.normalizeLiquidGlassTint(patch.macGlassTint, 'liquid-glass');
  if (patch?.macClearGlassTint !== undefined) preview.macClearGlassTint = mac.normalizeLiquidGlassTint(patch.macClearGlassTint, 'liquid-glass-clear');
  return preview;
}
