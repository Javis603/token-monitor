// @ts-check
'use strict';

// Keeps a macOS window in the look AppKit gives one that is not in use, so the
// system draws its buttons gray. The window still takes focus, clicks and typing.

// AppKit takes its active look away with these two. They are private, so probed:
// without them the buttons follow the system behaviour.
const RESIGN = ['resignMainAppearance', 'resignKeyAppearance'];

/** @param {any} koffi */
function createApi(koffi) {
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const cls = objc.func('objc_getClass', 'uintptr_t', ['str']);
  const sel = objc.func('sel_registerName', 'uintptr_t', ['str']);
  const get = objc.func('objc_msgSend', 'uintptr_t', ['uintptr_t', 'uintptr_t']);
  const call = objc.func('objc_msgSend', 'void', ['uintptr_t', 'uintptr_t']);
  const responds = objc.func('objc_msgSend', 'bool', ['uintptr_t', 'uintptr_t', 'uintptr_t']);
  if (!RESIGN.every(name => responds(cls('NSWindow'), sel('instancesRespondToSelector:'), sel(name)))) return null;
  return {
    /** @param {bigint} view */
    resign(view) {
      const window = get(view, sel('window'));
      if (window) for (const name of RESIGN) call(window, sel(name));
    }
  };
}

/** @type {ReturnType<typeof createApi> | undefined} */
let cachedApi;

// Best effort: the Dashboard must still open when the native bridge cannot load.
function loadApi(loadKoffi = () => require('koffi')) {
  if (cachedApi !== undefined) return cachedApi;
  try {
    cachedApi = createApi(loadKoffi());
  } catch {
    cachedApi = null;
  }
  return cachedApi;
}

/** @param {import('electron').BrowserWindow} win */
function keepInactiveAppearance(win, { platform = process.platform, loadKoffi = undefined } = /** @type {{ platform?: string, loadKoffi?: () => any }} */ ({})) {
  if (platform !== 'darwin') return;
  const native = loadApi(loadKoffi);
  if (!native) return;
  const resign = () => {
    if (!win.isDestroyed()) native.resign(win.getNativeWindowHandle().readBigUInt64LE());
  };
  // AppKit gives the active look back when the window takes focus or its sheet
  // closes. This runs inside that same event, so the colors are never drawn.
  win.on('focus', resign);
  win.on('sheet-end', resign);
}

module.exports = { keepInactiveAppearance };
