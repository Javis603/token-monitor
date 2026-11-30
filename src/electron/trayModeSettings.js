'use strict';

function parseBoolean(value, fallback = false) {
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
function normalizeTrayModeSettings(settings = {}) {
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
function skipTaskbarForSettings(settings = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  return normalized.trayMode || normalized.hideAppIcon;
}

function shouldCreateTray(settings = {}) {
  return normalizeTrayModeSettings(settings).showTrayIcon;
}

function trayToggleAction(settings = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  if (!normalized.showTrayIcon) return 'none';
  return normalized.trayMode ? 'togglePopover' : 'focusWindow';
}

function popoverBlurMatchesPress({ recentBlur, pressPoint, now }) {
  if (!recentBlur || !pressPoint) return false;
  const elapsed = now - recentBlur.at;
  const dx = pressPoint.x - recentBlur.point.x;
  const dy = pressPoint.y - recentBlur.point.y;
  return elapsed >= 0 && elapsed <= 750 && dx * dx + dy * dy <= 24 * 24;
}

function popoverToggleAction({ visible, focused, visibleAtMouseDown = null, blurMatchedAtMouseDown = false }) {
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
function macActivationPolicyMode(settings = {}, state = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  if (normalized.trayMode) return 'accessory';
  if (normalized.hideAppIcon) return 'accessory';
  if (normalized.showTrayIcon && state.mainWindowVisible === false) return 'accessory';
  return 'regular';
}

// A menu-bar popover opens from its tray icon (or the explicit toggle
// shortcut / tray menu items) and nowhere else. macOS sends `activate` and a
// relaunch sends `second-instance` for reasons the user did not mean as "open
// the popover": `open -a`, Spotlight, a notification, focus falling back to the
// app after another window closes. In tray mode those are ignored.
function appActivationAction(settings = {}) {
  return normalizeTrayModeSettings(settings).trayMode ? 'ignore' : 'focusWindow';
}

// The one launch that is meant as "open the popover": another app's menu-bar
// item (Screddy's SR logo) relaunching Token Monitor with this flag. A plain
// relaunch still follows appActivationAction().
const SHOW_POPOVER_FLAG = '--show-popover';
function secondInstanceAction(settings = {}, argv = []) {
  const action = appActivationAction(settings);
  if (action !== 'ignore') return action;
  return Array.isArray(argv) && argv.includes(SHOW_POPOVER_FLAG) ? 'showPopover' : 'ignore';
}

// The invariant that keeps a closed popover closed: in tray mode the main
// window may only become visible while the popover is open (showPopover set
// it, hidePopover cleared it). Any other show() or focus(), from a timer, an
// update, a window handoff or an IPC handler, is hidden again at once.
function strayShowAction({ trayMode, popoverOpen, quitting = false }) {
  if (!trayMode || quitting) return 'allow';
  return popoverOpen ? 'allow' : 'hide';
}

function mainWindowCloseAction(settings = {}, _state = {}) {
  const normalized = normalizeTrayModeSettings(settings);
  if (normalized.trayMode) return 'hidePopover';
  if (normalized.showTrayIcon) return 'hideWindow';
  return 'closeWindow';
}

module.exports = {
  SHOW_POPOVER_FLAG,
  appActivationAction,
  macActivationPolicyMode,
  mainWindowCloseAction,
  normalizeTrayModeSettings,
  popoverBlurMatchesPress,
  popoverToggleAction,
  secondInstanceAction,
  shouldCreateTray,
  skipTaskbarForSettings,
  strayShowAction,
  trayToggleAction
};
