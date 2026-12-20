import helpers from '../../shared/limits/providerHelpers.js';
import trayLayout from '../../shared/trayLayout.js';
import { normalizeTrayClickAction, normalizeTrayModeSettings } from '../trayModeSettings.mts';
import { windowBehaviorSelection, normalizeWindowBehaviorSettings } from '../windowBehavior.mts';
import shortcuts from '../windowShortcut.js';

type Input = Partial<Record<
  | 'windowBehavior' | 'alwaysOnTop' | 'keepAboveTaskbar' | 'windowMaximized' | 'zoomFactor'
  | 'showTrayIcon' | 'trayMode' | 'hideAppIcon' | 'trayClickAction' | 'trayContent' | 'trayCustomLayout' | 'showTrayProviderBadge'
  | 'floatingBubbleEnabled' | 'floatingBubbleTrigger' | 'floatingBubbleContent' | 'floatingBubbleCustomLayout'
  | 'windowToggleShortcut', unknown>>;

const { parseBoolean } = helpers;
const trayContentValues = new Set([
  'tokens', 'cost', 'both', 'tokensMonth', 'costMonth', 'bothMonth', 'tokensAll', 'costAll', 'bothAll',
  'limitsAllSessions', 'liveTokenRate', 'bars', 'barsSession', 'barsWeekly', 'barsAllSessions', 'icon', 'custom'
]);

export function normalizeTrayContent(value: unknown, fallback = 'tokens') {
  const content = String(value || '').trim();
  return trayContentValues.has(content) ? content : fallback;
}

export const ZOOM_LIMITS = { min: 0.7, max: 1.6, step: 0.1 };

export function clampZoom(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(ZOOM_LIMITS.max, Math.max(ZOOM_LIMITS.min, Number(n.toFixed(2))));
}

function sharedPreferences(current: Input, patch: Input) {
  return {
    ...normalizeTrayModeSettings({
      showTrayIcon: patch.showTrayIcon ?? current.showTrayIcon,
      trayMode: patch.trayMode ?? current.trayMode,
      hideAppIcon: patch.hideAppIcon ?? current.hideAppIcon
    }),
    // Maximization belongs to the native window, never to a renderer edit.
    windowMaximized: parseBoolean(current.windowMaximized, false),
    keepAboveTaskbar: parseBoolean(patch.keepAboveTaskbar ?? current.keepAboveTaskbar, false),
    trayClickAction: normalizeTrayClickAction(patch.trayClickAction ?? current.trayClickAction),
    trayCustomLayout: trayLayout.normalizeTrayLayout(patch.trayCustomLayout ?? current.trayCustomLayout),
    showTrayProviderBadge: parseBoolean(patch.showTrayProviderBadge ?? current.showTrayProviderBadge, false),
    floatingBubbleContent: normalizeTrayContent(patch.floatingBubbleContent ?? current.floatingBubbleContent, 'icon'),
    floatingBubbleCustomLayout: trayLayout.normalizeTrayLayout(patch.floatingBubbleCustomLayout ?? current.floatingBubbleCustomLayout),
    windowToggleShortcut: shortcuts.normalizeWindowToggleShortcut(patch.windowToggleShortcut ?? current.windowToggleShortcut)
  };
}

export function readWindowPreferences(merged: Input & { edgeDrawerEnabled?: unknown }, saved: Input) {
  // Only a legacy file without an explicit mode can override the default via alwaysOnTop.
  const mode = saved.windowBehavior === undefined && saved.alwaysOnTop !== undefined
    ? { alwaysOnTop: saved.alwaysOnTop } : windowBehaviorSelection(merged);
  return {
    ...sharedPreferences(merged, {}),
    ...normalizeWindowBehaviorSettings(mode),
    floatingBubbleEnabled: parseBoolean(merged.floatingBubbleEnabled ?? merged.edgeDrawerEnabled, false),
    floatingBubbleTrigger: merged.floatingBubbleTrigger === 'hover' ? 'hover' : 'click'
  };
}

export function normalizeWindowPatch(current: Input, patch: Input) {
  // Keep the previous merged-mode fallback for invalid selections without
  // spreading raw edits over already normalized settings.
  const selection = windowBehaviorSelection(patch);
  const modes = { ...windowBehaviorSelection(current), ...selection };
  return {
    ...sharedPreferences(current, patch),
    ...normalizeWindowBehaviorSettings(modes, selection),
    floatingBubbleEnabled: parseBoolean(patch.floatingBubbleEnabled ?? current.floatingBubbleEnabled, false),
    trayContent: normalizeTrayContent(patch.trayContent ?? current.trayContent),
    zoomFactor: clampZoom(patch.zoomFactor ?? current.zoomFactor)
  };
}
