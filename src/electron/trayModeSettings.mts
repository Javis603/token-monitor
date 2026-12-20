type TraySettings = { showTrayIcon?: unknown, trayMode?: unknown, hideAppIcon?: unknown, trayClickAction?: unknown };
type Point = { x: number, y: number };

export function normalizeTrayClickAction(value: unknown): 'main' | 'dashboard' {
  return String(value ?? '').trim().toLowerCase() === 'dashboard' ? 'dashboard' : 'main';
}

function parseBoolean(value: unknown, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

// hideAppIcon and trayMode both collapse to false without a tray icon: losing
// the Dock/taskbar entry while nothing is left in the menu bar or system tray
// would leave a background window with no way to focus or quit it. The DOM
// nests both controls under the tray toggle, but a hand-edited settings.json
// has to fail the same way, so the guard lives here rather than in the UI.
export function normalizeTrayModeSettings(settings: TraySettings = {}) {
  const showTrayIcon = parseBoolean(settings.showTrayIcon, true);
  return {
    showTrayIcon,
    trayMode: showTrayIcon ? parseBoolean(settings.trayMode, false) : false,
    hideAppIcon: showTrayIcon ? parseBoolean(settings.hideAppIcon, false) : false
  };
}

// Windows counterpart of the accessory policy above. Electron exposes
// skipTaskbar on Windows and macOS only, so Linux has no way to express this
// setting at all and the renderer does not offer it there.
export function skipTaskbarForSettings(settings: TraySettings = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  return normalized.trayMode || normalized.hideAppIcon;
}

export function shouldCreateTray(settings: TraySettings = {}) {
  return normalizeTrayModeSettings(settings).showTrayIcon;
}

export function trayToggleAction(settings: TraySettings = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  if (!normalized.showTrayIcon) return 'none';
  if (normalizeTrayClickAction(settings.trayClickAction) === 'dashboard') return 'openDashboard';
  return normalized.trayMode ? 'togglePopover' : 'focusWindow';
}

export function popoverBlurMatchesPress({ recentBlur, pressPoint, now }: {
  recentBlur?: { point: Point, at: number } | null, pressPoint?: Point | null, now: number
}) {
  if (!recentBlur || !pressPoint) return false;
  const elapsed = now - recentBlur.at;
  const dx = pressPoint.x - recentBlur.point.x;
  const dy = pressPoint.y - recentBlur.point.y;
  return elapsed >= 0 && elapsed <= 750 && dx * dx + dy * dy <= 24 * 24;
}

export function popoverToggleAction({ visible, focused, visibleAtMouseDown = null, blurMatchedAtMouseDown = false }: {
  visible?: boolean, focused?: boolean, visibleAtMouseDown?: boolean | null, blurMatchedAtMouseDown?: boolean
}) {
  if (typeof visibleAtMouseDown === 'boolean' || blurMatchedAtMouseDown) {
    return visible || visibleAtMouseDown === true || blurMatchedAtMouseDown ? 'hide' : 'show';
  }
  // Shortcuts and accessibility activations retain the original focus behavior.
  return visible && focused ? 'hide' : 'show';
}

// macOS has no per-window taskbar entry, so hideAppIcon is expressed as the
// accessory activation policy (app.dock.hide()) instead of setSkipTaskbar().
// It has to be tested before the mainWindowVisible branch: focusExistingWindow()
// passes { mainWindowVisible: true }, and answering 'regular' there would pop
// the Dock icon back on the next tray click.
export function macActivationPolicyMode(settings: TraySettings = {}, state: { mainWindowVisible?: boolean } = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  if (normalized.trayMode) return 'accessory';
  if (normalized.hideAppIcon) return 'accessory';
  if (normalized.showTrayIcon && state.mainWindowVisible === false) return 'accessory';
  return 'regular';
}

export function mainWindowCloseAction(settings: TraySettings = {}, _state: { platform?: NodeJS.Platform } = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  if (normalized.trayMode) return 'hidePopover';
  if (normalized.showTrayIcon) return 'hideWindow';
  return 'closeWindow';
}
