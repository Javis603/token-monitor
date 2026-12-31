// @ts-check
'use strict';

// Linux X11 / XWayland taskbar-entry control via EWMH `_NET_WM_STATE`.
//
// Electron's `skipTaskbar` option and `BrowserWindow#setSkipTaskbar()` are
// implemented on macOS and Windows only; on Linux they are no-ops. Under X11
// and XWayland (the default backend selected by `linuxDisplayServer.js`),
// standard EWMH window managers (KWin, Mutter, Xfwm4, Openbox, etc.) honour
// `_NET_WM_STATE_SKIP_TASKBAR` and `_NET_WM_STATE_SKIP_PAGER` sent as a
// `_NET_WM_STATE` ClientMessage to the root window.
//
// Chromium's `X11Window::Map()` rewrites `_NET_WM_STATE` when a hidden window
// first maps, so we remember the desired state per window and re-apply it on
// `show` and `restore`. Native Wayland (`--ozone-platform=wayland`) has no
// portable xdg-shell skip-taskbar request, so `supportsLinuxSkipTaskbar()`
// reports false there and the renderer keeps the toggle hidden.
//
// macOS / Windows: every entry point no-ops. `koffi` and `libX11.so.6` are
// loaded lazily and guarded so a missing library never breaks window creation.

const { canPositionWindow } = require('./linuxDisplayServer');

const CLIENT_MESSAGE = 33;
const SUBSTRUCTURE_REDIRECT_MASK = 1 << 20;
const SUBSTRUCTURE_NOTIFY_MASK = 1 << 19;
const ROOT_EVENT_MASK = SUBSTRUCTURE_REDIRECT_MASK | SUBSTRUCTURE_NOTIFY_MASK;
const NET_WM_STATE_REMOVE = 0;
const NET_WM_STATE_ADD = 1;
const SOURCE_APPLICATION = 1;

/**
 * @typedef {{ setSkipTaskbar: (windowId: number, skip: boolean) => boolean }} X11TaskbarApi
 * @typedef {{
 *   isDestroyed?: () => boolean,
 *   isVisible?: () => boolean,
 *   getNativeWindowHandle?: () => Buffer,
 *   on?: (event: any, listener: () => void) => unknown
 * }} LinuxWindowLike
 */

/** @type {X11TaskbarApi | false | null} */
let cachedApi = null;
/** @type {WeakMap<object, boolean>} */
const desiredStates = new WeakMap();
/** @type {WeakSet<object>} */
const attachedWindows = new WeakSet();

/**
 * @param {any} koffi
 * @returns {X11TaskbarApi}
 */
function createX11Api(koffi) {
  const x11 = koffi.load('libX11.so.6');
  // Pad XClientMessageEvent to sizeof(XEvent) (24 longs on both ILP32 and LP64)
  // so XSendEvent always receives a full-size XEvent buffer.
  const XClientMessageEvent = koffi.struct({
    type: 'int',
    serial: 'ulong',
    send_event: 'int',
    display: 'void *',
    window: 'ulong',
    message_type: 'ulong',
    format: 'int',
    data: koffi.array('long', 5),
    pad: koffi.array('long', 12)
  });

  const XOpenDisplay = x11.func('void *XOpenDisplay(const char *name)');
  const XCloseDisplay = x11.func('int XCloseDisplay(void *display)');
  const XDefaultRootWindow = x11.func('ulong XDefaultRootWindow(void *display)');
  const XInternAtom = x11.func('ulong XInternAtom(void *display, const char *name, int only_if_exists)');
  const XSendEvent = x11.func('XSendEvent', 'int', [
    'void *',
    'ulong',
    'int',
    'long',
    koffi.pointer(XClientMessageEvent)
  ]);
  const XSync = x11.func('int XSync(void *display, int discard)');

  return {
    setSkipTaskbar(windowId, skip) {
      const display = XOpenDisplay(null);
      if (!display) return false;
      try {
        const root = XDefaultRootWindow(display);
        const wmState = XInternAtom(display, '_NET_WM_STATE', 0);
        const skipTaskbar = XInternAtom(display, '_NET_WM_STATE_SKIP_TASKBAR', 0);
        const skipPager = XInternAtom(display, '_NET_WM_STATE_SKIP_PAGER', 0);
        if (!root || !wmState || !skipTaskbar) return false;
        const event = {
          type: CLIENT_MESSAGE,
          serial: 0,
          send_event: 1,
          display,
          window: windowId,
          message_type: wmState,
          format: 32,
          data: [
            skip ? NET_WM_STATE_ADD : NET_WM_STATE_REMOVE,
            skipTaskbar,
            skipPager || 0,
            SOURCE_APPLICATION,
            0
          ],
          pad: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        };
        const sent = XSendEvent(display, root, 0, ROOT_EVENT_MASK, event);
        XSync(display, 0);
        return sent !== 0;
      } finally {
        XCloseDisplay(display);
      }
    }
  };
}

/** @returns {X11TaskbarApi | false} */
function loadX11Api() {
  if (cachedApi !== null) return cachedApi;
  try {
    cachedApi = createX11Api(require('koffi'));
  } catch {
    cachedApi = false;
  }
  return cachedApi;
}

/**
 * @param {LinuxWindowLike} win
 * @returns {number | null}
 */
function windowIdOf(win) {
  if (typeof win.getNativeWindowHandle !== 'function') return null;
  const buf = win.getNativeWindowHandle();
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const id = buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, argv?: string[], api?: X11TaskbarApi | false | null }} [options]
 * @returns {boolean}
 */
function supportsLinuxSkipTaskbar({
  platform = process.platform,
  env = process.env,
  argv = process.argv,
  api
} = {}) {
  if (platform !== 'linux') return false;
  if (!env.DISPLAY || !canPositionWindow({ platform, env, argv })) return false;
  const resolved = api !== undefined ? api : loadX11Api();
  return Boolean(resolved);
}

/**
 * @param {LinuxWindowLike | null | undefined} win
 * @param {boolean} skip
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, argv?: string[], api?: X11TaskbarApi | false | null }} [options]
 * @returns {boolean}
 */
function applyLinuxSkipTaskbar(win, skip, options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    argv = process.argv,
    api
  } = options;
  if (!supportsLinuxSkipTaskbar({ platform, env, argv, api })) return false;
  if (!win || win.isDestroyed?.()) return false;
  const resolved = /** @type {X11TaskbarApi} */ (api !== undefined ? api : loadX11Api());
  const next = Boolean(skip);
  // Skip X11 traffic and listener attachment for windows that have never asked
  // to hide their taskbar entry.
  if (!next && !desiredStates.has(win)) return true;
  desiredStates.set(win, next);

  const send = (/** @type {boolean} */ value) => {
    if (win.isDestroyed?.()) return false;
    const id = windowIdOf(win);
    if (!id) return false;
    try {
      return resolved.setSkipTaskbar(id, value) === true;
    } catch {
      return false;
    }
  };

  if (!attachedWindows.has(win) && typeof win.on === 'function') {
    attachedWindows.add(win);
    const reapply = () => {
      const target = desiredStates.get(win);
      if (target === undefined) return;
      if (target) send(true);
      else if (send(false)) desiredStates.delete(win);
    };
    win.on('show', reapply);
    win.on('restore', reapply);
  }

  // Defer until `show` while unmapped: Chromium's X11Window::Map() overwrites
  // `_NET_WM_STATE` on first map, so a pre-map ClientMessage would be dropped.
  if (typeof win.isVisible === 'function' && !win.isVisible()) return true;
  const applied = send(next);
  if (!next && applied) desiredStates.delete(win);
  return applied;
}

module.exports = {
  CLIENT_MESSAGE,
  NET_WM_STATE_ADD,
  NET_WM_STATE_REMOVE,
  ROOT_EVENT_MASK,
  SOURCE_APPLICATION,
  createX11Api,
  supportsLinuxSkipTaskbar,
  applyLinuxSkipTaskbar
};
