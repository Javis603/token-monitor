// @ts-check
'use strict';

/** @typedef {Electron.BaseWindow} AppWindow */

/**
 * @param {AppWindow | null | undefined} target
 * @param {boolean} [inactive]
 */
function showWindow(target, inactive = false) {
  if (!target || target.isDestroyed() || target.isVisible()) return;
  if (inactive && typeof target.showInactive === 'function') {
    target.showInactive();
  } else {
    target.show();
  }
}

/**
 * @param {AppWindow | null | undefined} oldWindow
 * @param {AppWindow | null | undefined} nextWindow
 * @param {{
 *   setTimeout?: (callback: () => void, ms: number) => unknown,
 *   clearTimeout?: (timer: any) => void,
 *   focus?: boolean,
 *   fallbackMs?: number
 * }} [options]
 */
function handoffWindow(oldWindow, nextWindow, options = {}) {
  const setTimer = options.setTimeout || setTimeout;
  /** @type {(timer: any) => void} */
  const clearTimer = options.clearTimeout || clearTimeout;
  const shouldFocus = options.focus === true;
  const fallbackMs = typeof options.fallbackMs === 'number' && Number.isFinite(options.fallbackMs) ? options.fallbackMs : 3000;
  /** @type {unknown} */
  let fallbackTimer = null;
  let finished = false;

  const destroyOld = () => {
    if (oldWindow && !oldWindow.isDestroyed()) oldWindow.destroy();
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    if (fallbackTimer) {
      clearTimer(fallbackTimer);
      fallbackTimer = null;
    }
    nextWindow?.removeListener('show', finish);
    destroyOld();
    if (shouldFocus && nextWindow && !nextWindow.isDestroyed()) nextWindow.focus();
  };

  if (!nextWindow || nextWindow.isDestroyed()) {
    destroyOld();
    return;
  }
  if (nextWindow.isVisible()) {
    finish();
    return;
  }
  nextWindow.once('show', finish);
  fallbackTimer = setTimer(finish, fallbackMs);
}

/**
 * @param {{ fromWebContents(contents: Electron.WebContents): AppWindow | null }} BrowserWindow
 * @param {{ sender?: Electron.WebContents } | null | undefined} event
 * @param {AppWindow | null | undefined} fallbackWindow
 * @returns {AppWindow | null}
 */
function actionWindowForEvent(BrowserWindow, event, fallbackWindow) {
  const senderWindow = event?.sender ? BrowserWindow.fromWebContents(event.sender) : null;
  const target = senderWindow || fallbackWindow;
  return target && !target.isDestroyed() ? target : null;
}

// macOS 'activate' (Dock click, Finder/`open` reopen) arrives whatever the
// window state: a live main window that is hidden or minimized is refocused;
// another live window still blocks creation; only an empty or edge-dock-only
// set spawns a new main window.
/**
 * @param {{
 *   mainWindow?: AppWindow | null,
 *   windows?: AppWindow[],
 *   isDockOwned?: (win: AppWindow) => boolean
 * }} [state]
 * @returns {'focusWindow' | 'createWindow' | 'none'}
 */
function activateWindowAction(state = {}) {
  const mainWindow = state.mainWindow;
  if (mainWindow && !mainWindow.isDestroyed()) {
    const minimized = typeof mainWindow.isMinimized === 'function' && mainWindow.isMinimized();
    return (!mainWindow.isVisible() || minimized) ? 'focusWindow' : 'none';
  }
  const windows = Array.isArray(state.windows) ? state.windows : [];
  const isDockOwned = typeof state.isDockOwned === 'function' ? state.isDockOwned : () => false;
  return windows.every((win) => isDockOwned(win)) ? 'createWindow' : 'none';
}

// Windows and Linux rely on window-all-closed to exit when the last real
// window closes, but auxiliary surfaces (Edge Dock, Notch, parked history
// cards) keep BaseWindow.getAllWindows() non-empty. Mirror that exit check
// whenever a real window finishes closing and only auxiliary windows remain.
/**
 * @param {{
 *   quitRequested?: boolean,
 *   mainWindowHibernated?: boolean,
 *   platform?: NodeJS.Platform,
 *   windows?: AppWindow[],
 *   isAuxiliary?: (win: AppWindow) => boolean
 * }} [state]
 * @returns {boolean}
 */
function shouldQuitOnWindowClosed(state = {}) {
  if (state.quitRequested === true || state.mainWindowHibernated === true || state.platform === 'darwin') {
    return false;
  }
  const windows = Array.isArray(state.windows) ? state.windows : [];
  const isAuxiliary = typeof state.isAuxiliary === 'function' ? state.isAuxiliary : () => false;
  return windows.every((win) => isAuxiliary(win));
}

module.exports = {
  actionWindowForEvent,
  activateWindowAction,
  handoffWindow,
  shouldQuitOnWindowClosed,
  showWindow
};
