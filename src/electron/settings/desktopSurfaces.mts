import helpers from '../../shared/limits/providerHelpers.js';
import placements from '../../shared/plugins/placements.js';
import trayLayout from '../../shared/trayLayout.js';
import geometry from '../edgeDock/geometry.js';
import macBackdrop from '../macBackdropMode.js';
import {
  normalizeNotchHoverAction, normalizeNotchHoverDelay, normalizeNotchShape, normalizeNotchStyle, notchSummaryMode
} from '../notch/preferences.mts';
import items from '../renderer/edgeDock/items.js';
import windowsBackdrop from '../windowsBackdropMode.js';
import type { createDefaultSettings } from './defaults.mts';

const { parseBoolean } = helpers;

type Keys = keyof ReturnType<typeof createDefaultSettings>;
type NotchInput = Partial<Record<Extract<Keys, `notch${string}`>, unknown>>;
type DockInput = Partial<Record<Extract<Keys, `edgeDock${string}`>, unknown>>;

export function normalizeHistoryOpenMode(value: unknown) {
  return value === 'click' || value === 'off' ? value : 'hover';
}

// On load, current already includes the install defaults. On edit, explicit
// null resets item lists to automatic and clears plugin pages.
export function normalizeNotchPreferences(current: NotchInput, patch: NotchInput = {}) {
  return {
    notchEnabled: parseBoolean(patch.notchEnabled ?? current.notchEnabled, false),
    notchStyle: normalizeNotchStyle(patch.notchStyle ?? current.notchStyle),
    notchShape: normalizeNotchShape(patch.notchShape ?? current.notchShape),
    notchSize: geometry.normalizeEdgeDockSize(patch.notchSize ?? current.notchSize),
    notchCustomScale: geometry.normalizeEdgeDockCustomScale(patch.notchCustomScale ?? current.notchCustomScale),
    notchItems: items.normalizeEdgeDockItems('notchItems' in patch ? patch.notchItems : current.notchItems),
    notchPageOrder: placements.normalizeNotchPageOrder(patch.notchPageOrder ?? current.notchPageOrder),
    notchBuiltinPages: placements.normalizeNotchBuiltinPages(patch.notchBuiltinPages ?? current.notchBuiltinPages),
    notchPluginPages: placements.normalizeNotchPluginPages('notchPluginPages' in patch ? patch.notchPluginPages : current.notchPluginPages),
    notchRunningIndicatorEnabled: parseBoolean(patch.notchRunningIndicatorEnabled ?? current.notchRunningIndicatorEnabled, false),
    notchWarnColors: parseBoolean(patch.notchWarnColors ?? current.notchWarnColors, false),
    notchHoverAction: normalizeNotchHoverAction(patch.notchHoverAction ?? current.notchHoverAction),
    notchHoverDelay: normalizeNotchHoverDelay(patch.notchHoverDelay ?? current.notchHoverDelay),
    notchSwipeGestures: parseBoolean(patch.notchSwipeGestures ?? current.notchSwipeGestures, true),
    notchHaptic: parseBoolean(patch.notchHaptic ?? current.notchHaptic, true),
    notchProgressiveBlur: parseBoolean(patch.notchProgressiveBlur ?? current.notchProgressiveBlur, true),
    notchHideSummaryInFullScreen: parseBoolean(patch.notchHideSummaryInFullScreen ?? current.notchHideSummaryInFullScreen, true),
    notchRefreshEnabled: parseBoolean(patch.notchRefreshEnabled ?? current.notchRefreshEnabled, false),
    notchSummaryMode: notchSummaryMode({ notchSummaryMode: patch.notchSummaryMode ?? current.notchSummaryMode }),
    notchSummaryEnabled: parseBoolean(patch.notchSummaryEnabled ?? current.notchSummaryEnabled, true),
    notchCustomLayout: trayLayout.normalizeTrayLayout(patch.notchCustomLayout ?? current.notchCustomLayout),
    notchDisplayId: geometry.normalizeEdgeDockDisplayId(patch.notchDisplayId ?? current.notchDisplayId)
  } satisfies Required<NotchInput>;
}

// Choosing an edge re-docks a floating single display. In all-displays mode
// it only changes the fallback for screens without a saved placement.
function sideChange(current: DockInput, allDisplays: boolean, value: unknown) {
  const side = geometry.normalizeEdgeDockSide(value);
  if (allDisplays) return { edgeDockAllDisplaysSide: side };
  // An offset along a side means nothing along the bottom, and the reverse.
  const turned = (side === 'bottom') !== (current.edgeDockSide === 'bottom');
  return { edgeDockSide: side, edgeDockFloatingX: null, ...(turned && { edgeDockOffset: geometry.edgeDockDefaultOffset(side) }) };
}

function sideEdge<T extends { side: unknown; offset: unknown }>(placement: T) {
  return placement.side === 'bottom' ? { ...placement, side: 'right', offset: geometry.edgeDockDefaultOffset('right') } : placement;
}

// Only macOS leaves room beside its Dock. Elsewhere a bottom edge that arrives
// with settings saved on a Mac would sit in the taskbar with no edge selected.
function withoutBottomEdge(saved: DockInput): DockInput {
  const { side, offset } = sideEdge({ side: saved.edgeDockSide, offset: saved.edgeDockOffset });
  const displays = geometry.normalizeEdgeDockDisplayPlacements(saved.edgeDockDisplayPlacements);
  return {
    ...saved, edgeDockSide: side, edgeDockOffset: offset,
    edgeDockAllDisplaysSide: saved.edgeDockAllDisplaysSide === 'bottom' ? 'right' : saved.edgeDockAllDisplaysSide,
    edgeDockDisplayPlacements: Object.fromEntries(Object.entries(displays).map(([id, placement]) => [id, sideEdge(placement)]))
  };
}

export function normalizeEdgeDockPreferences(saved: DockInput, edits?: DockInput, platform: string = process.platform) {
  const current = edits || platform === 'darwin' ? saved : withoutBottomEdge(saved);
  const patch = edits?.edgeDockSide === 'bottom' && platform !== 'darwin' ? { ...edits, edgeDockSide: 'right' } : edits ?? {};
  const allDisplays = parseBoolean(patch.edgeDockAllDisplays ?? current.edgeDockAllDisplays, false);
  const savedSide = current.edgeDockAllDisplaysSide;
  // A null single-screen choice keeps the side but re-docks the window.
  // In all-displays mode null leaves the saved fallback untouched.
  const chooseSide = allDisplays ? patch.edgeDockSide != null : patch.edgeDockSide !== undefined;
  return {
    edgeDockEnabled: parseBoolean(patch.edgeDockEnabled ?? current.edgeDockEnabled, false),
    edgeDockAllDisplays: allDisplays,
    edgeDockRefreshEnabled: parseBoolean(patch.edgeDockRefreshEnabled ?? current.edgeDockRefreshEnabled, false),
    edgeDockRunningIndicatorEnabled: parseBoolean(patch.edgeDockRunningIndicatorEnabled ?? current.edgeDockRunningIndicatorEnabled, true),
    // The renderer sees the active side only. Per-display positions come
    // from disk or native drag events and must survive unrelated edits.
    edgeDockDisplayPlacements: edits ? current.edgeDockDisplayPlacements : geometry.normalizeEdgeDockDisplayPlacements(current.edgeDockDisplayPlacements),
    edgeDockAllDisplaysSide: edits ? savedSide : (savedSide == null ? null : geometry.normalizeEdgeDockSide(savedSide)),
    edgeDockSide: geometry.normalizeEdgeDockSide(current.edgeDockSide),
    edgeDockFloatingX: geometry.normalizeEdgeDockFloatingX(current.edgeDockFloatingX),
    edgeDockOffset: geometry.normalizeEdgeDockOffset(patch.edgeDockOffset ?? current.edgeDockOffset),
    ...(chooseSide && sideChange(current, allDisplays, patch.edgeDockSide ?? current.edgeDockSide)),
    edgeDockDisplayId: geometry.normalizeEdgeDockDisplayId(patch.edgeDockDisplayId ?? current.edgeDockDisplayId),
    edgeDockMode: geometry.normalizeEdgeDockMode(patch.edgeDockMode ?? current.edgeDockMode),
    edgeDockTriggerRange: geometry.normalizeEdgeDockTriggerRange(patch.edgeDockTriggerRange ?? current.edgeDockTriggerRange),
    edgeDockHaptic: parseBoolean(patch.edgeDockHaptic ?? current.edgeDockHaptic, true),
    edgeDockWarnColors: parseBoolean(patch.edgeDockWarnColors ?? current.edgeDockWarnColors, false),
    edgeDockHistoryOpenMode: normalizeHistoryOpenMode(patch.edgeDockHistoryOpenMode ?? current.edgeDockHistoryOpenMode),
    edgeDockMacBackdrop: macBackdrop.normalizeEdgeDockBackdropMode(patch.edgeDockMacBackdrop ?? current.edgeDockMacBackdrop),
    edgeDockWindowsBackdrop: windowsBackdrop.normalizeWindowsDockBackdropMode(patch.edgeDockWindowsBackdrop ?? current.edgeDockWindowsBackdrop),
    edgeDockBubbleSize: geometry.normalizeEdgeDockBubbleSize(patch.edgeDockBubbleSize ?? current.edgeDockBubbleSize),
    edgeDockBubbleCustomScale: geometry.normalizeEdgeDockCustomScale(patch.edgeDockBubbleCustomScale ?? current.edgeDockBubbleCustomScale),
    edgeDockSize: geometry.normalizeEdgeDockSize(patch.edgeDockSize ?? current.edgeDockSize),
    edgeDockCustomScale: geometry.normalizeEdgeDockCustomScale(patch.edgeDockCustomScale ?? current.edgeDockCustomScale),
    edgeDockItems: items.normalizeEdgeDockItems('edgeDockItems' in patch ? patch.edgeDockItems : current.edgeDockItems)
  } satisfies Required<DockInput>;
}

// Tray commands own a smaller set of keys and leave all other values untouched.
export function edgeDockMenuPatch(current: DockInput, patch: DockInput) {
  return {
    ...(patch.edgeDockEnabled !== undefined && { edgeDockEnabled: parseBoolean(patch.edgeDockEnabled, false) }),
    ...(patch.edgeDockMode !== undefined && { edgeDockMode: geometry.normalizeEdgeDockMode(patch.edgeDockMode) }),
    ...(patch.edgeDockSide !== undefined && sideChange(current, current.edgeDockAllDisplays === true, patch.edgeDockSide))
  };
}

export function notchMenuPatch(patch: NotchInput) {
  return {
    ...(patch.notchEnabled !== undefined && { notchEnabled: parseBoolean(patch.notchEnabled, false) }),
    ...(patch.notchHoverAction !== undefined && { notchHoverAction: normalizeNotchHoverAction(patch.notchHoverAction) }),
    ...(patch.notchSummaryEnabled !== undefined && { notchSummaryEnabled: parseBoolean(patch.notchSummaryEnabled, true) }),
    ...(patch.notchHideSummaryInFullScreen !== undefined && { notchHideSummaryInFullScreen: parseBoolean(patch.notchHideSummaryInFullScreen, true) })
  };
}
