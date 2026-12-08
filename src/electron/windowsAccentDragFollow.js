// @ts-check
'use strict';

// Windows 10's legacy Acrylic Accent queues new blur work in DWM for every
// position the native move/size loop proposes. A high-polling mouse can queue
// positions much faster than the display presents them, so the loop falls
// behind the hand. Take the loop over while Accent is active: prevent its
// proposed changes and place the window from the live cursor at display
// cadence. Geometry stays in physical pixels because Electron's DIP-based
// setPosition/setBounds can perturb the size on scaled displays.

const os = require('node:os');

const WM_SYSCOMMAND = 0x0112;
const WM_TIMER = 0x0113;
const WM_EXITSIZEMOVE = 0x0232;
const ACCENT_DRAG_TIMER_ID = 0x544D4144;
const SC_SIZE = 0xF000;
const SC_MOVE = 0xF010;
const HTCAPTION = 2;
// SC_SIZE's low bits are WMSZ_*: which sides follow the cursor.
/** @type {Record<number, string>} */
const SIZE_EDGES = { 1: 'l', 2: 'r', 3: 't', 4: 'tl', 5: 'tr', 6: 'b', 7: 'bl', 8: 'br' };

/** @typedef {{ x: number, y: number }} DragPoint */
/** @typedef {{ x: number, y: number, width: number, height: number, dpi?: number }} DragBounds */
/** @typedef {{ x: number, y: number, width: number, height: number, dpi: number }} DragNativeBounds */
/** @typedef {{
  getCursorPos: () => DragPoint | null,
  getWindowRect: (hwnd: bigint) => DragNativeBounds | null,
  setWindowPos: (hwnd: bigint, x: number, y: number, width?: number, height?: number) => boolean,
  getDpiForRect: (x: number, y: number, width: number, height: number) => number | null,
  setTimer: (hwnd: bigint, id: number, delay: number) => boolean,
  killTimer: (hwnd: bigint, id: number) => void
}} DragNative */
/** @typedef {{ edge: string | undefined, cursor: DragPoint, bounds: DragNativeBounds | null, needsRestore: boolean, api: DragNative }} DragPress */
/** @typedef {{
  edge: string | undefined,
  bounds: DragNativeBounds | null,
  cursor: DragPoint | null,
  dx: number | null,
  dy: number | null,
  last: bigint,
  placed: DragNativeBounds | null,
  native: boolean,
  frame: bigint,
  framePending: boolean,
  api: DragNative
}} DragState */

const SWP_NOZORDER = 0x0004;
const SWP_NOOWNERZORDER = 0x0200;
const SWP_NOACTIVATE = 0x0010;
const SWP_NOSIZE = 0x0001;
const MONITOR_DEFAULTTONEAREST = 2;
const MDT_EFFECTIVE_DPI = 0;
const RESIZE_HZ = 60;
// Windows' move loop is timer-quantized: a nominal 60 Hz stream often arrives
// every 16 ms rather than every 16.67 ms. Treating those positions as early
// skips every other one and halves the effective drag cadence. Cap the skew
// allowance so high-refresh displays do not exceed their frame rate.
const FRAME_CLOCK_ALLOWANCE_NS = 1_000_000n;
const WINDOWS_10_1903_BUILD = 18362;
const WINDOWS_11_BUILD = 22000;

function supportsAccentDragFollow(release = os.release()) {
  const [major, minor, build] = release.split('.').map(Number);
  return major === 10 && minor === 0 && build >= WINDOWS_10_1903_BUILD && build < WINDOWS_11_BUILD;
}

/** @param {DragBounds | null | undefined} a @param {DragBounds | null | undefined} b */
function sameBounds(a, b) {
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * @param {DragNativeBounds} start @param {number} dx @param {number} dy @param {string} edge
 * @param {[number, number]} minimum @param {[number, number]} maximum
 */
function sizedBounds(start, dx, dy, edge, [minWidth, minHeight], [maxWidth, maxHeight]) {
  let { x, y, width, height } = start;
  const left = edge.includes('l');
  const top = edge.includes('t');
  if (left || edge.includes('r')) {
    const nextWidth = Math.min(maxWidth, Math.max(minWidth, width + (left ? -dx : dx)));
    if (left) x += width - nextWidth;
    width = nextWidth;
  }
  if (top || edge.includes('b')) {
    const nextHeight = Math.min(maxHeight, Math.max(minHeight, height + (top ? -dy : dy)));
    if (top) y += height - nextHeight;
    height = nextHeight;
  }
  return { x, y, width, height };
}

/** @param {import('electron').BaseWindow} win */
function hwndOf(win) {
  const buffer = win.getNativeWindowHandle();
  return buffer.length >= 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
}

/** @param {any} koffi @returns {DragNative} */
function createWindowsDragNative(koffi) {
  const user32 = koffi.load('user32.dll');
  const shcore = koffi.load('shcore.dll');
  koffi.struct('TOKEN_MONITOR_DRAG_POINT', { x: 'int32_t', y: 'int32_t' });
  koffi.struct('TOKEN_MONITOR_DRAG_RECT', {
    left: 'int32_t',
    top: 'int32_t',
    right: 'int32_t',
    bottom: 'int32_t'
  });
  const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ TOKEN_MONITOR_DRAG_POINT *point)');
  const GetWindowRect = user32.func('bool __stdcall GetWindowRect(uintptr_t hwnd, _Out_ TOKEN_MONITOR_DRAG_RECT *rect)');
  const GetDpiForWindow = user32.func('uint32_t __stdcall GetDpiForWindow(uintptr_t hwnd)');
  const SetWindowPos = user32.func(
    'bool __stdcall SetWindowPos(uintptr_t hwnd, uintptr_t insertAfter, int32_t x, int32_t y, int32_t width, int32_t height, uint32_t flags)'
  );
  const MonitorFromRect = user32.func('uintptr_t __stdcall MonitorFromRect(const TOKEN_MONITOR_DRAG_RECT *rect, uint32_t flags)');
  const GetDpiForMonitor = shcore.func(
    'int32_t __stdcall GetDpiForMonitor(uintptr_t monitor, int32_t dpiType, _Out_ uint32_t *dpiX, _Out_ uint32_t *dpiY)'
  );
  const SetTimer = user32.func('uintptr_t __stdcall SetTimer(uintptr_t hwnd, uintptr_t id, uint32_t delay, void *callback)');
  const KillTimer = user32.func('int32_t __stdcall KillTimer(uintptr_t hwnd, uintptr_t id)');

  return {
    getCursorPos() {
      const point = { x: 0, y: 0 };
      return GetCursorPos(point) ? { x: point.x, y: point.y } : null;
    },
    getWindowRect(hwnd) {
      const rect = { left: 0, top: 0, right: 0, bottom: 0 };
      if (!GetWindowRect(hwnd, rect)) return null;
      return {
        x: rect.left,
        y: rect.top,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
        dpi: GetDpiForWindow(hwnd)
      };
    },
    setWindowPos(hwnd, x, y, width, height) {
      const resize = typeof width === 'number' && typeof height === 'number';
      return Boolean(SetWindowPos(hwnd, 0, x, y, resize ? width : 0, resize ? height : 0,
        SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE | (resize ? 0 : SWP_NOSIZE)));
    },
    getDpiForRect(x, y, width, height) {
      const rect = { left: x, top: y, right: x + width, bottom: y + height };
      const monitor = MonitorFromRect(koffi.as(rect, 'TOKEN_MONITOR_DRAG_RECT *'), MONITOR_DEFAULTTONEAREST);
      if (!monitor) return null;
      const dpiX = [0];
      const dpiY = [0];
      return GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, dpiX, dpiY) === 0 ? dpiX[0] : null;
    },
    setTimer(hwnd, id, delay) {
      return Boolean(SetTimer(hwnd, id, delay, null));
    },
    killTimer(hwnd, id) {
      KillTimer(hwnd, id);
    }
  };
}

/** @type {DragNative | false | null} */
let windowsDragNative = null;

function getWindowsDragNative() {
  if (windowsDragNative === null) {
    try {
      windowsDragNative = createWindowsDragNative(require('koffi'));
    } catch (_) {
      windowsDragNative = false;
    }
  }
  return windowsDragNative;
}

/**
 * @param {import('electron').BaseWindow} win
 * @param {Pick<import('electron').Screen, 'getDisplayMatching'>} screen
 * @param {() => boolean} accentActive
 * @param {{ platform?: NodeJS.Platform, release?: string, native?: DragNative, now?: () => bigint }} [options]
 */
function attachWindowsAccentDragFollow(win, screen, accentActive, {
  platform = process.platform,
  release = os.release(),
  native,
  now = () => process.hrtime.bigint()
} = {}) {
  if (platform !== 'win32' || !supportsAccentDragFollow(release)) return false;

  const hwnd = hwndOf(win);

  /** @type {DragPress | null} */
  let press = null;
  /** @type {DragState | null} */
  let drag = null;

  /** @param {boolean} isResize */
  const frameNs = isResize => {
    if (isResize) return BigInt(Math.round(1e9 / RESIZE_HZ));
    const display = screen.getDisplayMatching(win.getBounds());
    const hz = display?.displayFrequency > 0 ? display.displayFrequency : 60;
    return BigInt(Math.round(1e9 / hz));
  };

  /** @param {DragState} state @param {DragNativeBounds} bounds @param {number} dx @param {number} dy */
  const targetBounds = (state, bounds, dx, dy) => {
    if (!state.edge) return { ...bounds, x: bounds.x + dx, y: bounds.y + dy };
    const scale = bounds.dpi / 96;
    const [minWidth, minHeight] = win.getMinimumSize();
    const [maxWidth, maxHeight] = win.getMaximumSize();
    return sizedBounds(bounds, dx, dy, state.edge, [
      Math.round(minWidth * scale),
      Math.round(minHeight * scale)
    ], [
      maxWidth > 0 ? Math.round(maxWidth * scale) : Infinity,
      maxHeight > 0 ? Math.round(maxHeight * scale) : Infinity
    ]);
  };

  /** @param {DragState} state */
  const cancelFrame = state => {
    if (!state.framePending) return;
    state.framePending = false;
    state.api.killTimer(hwnd, ACCENT_DRAG_TIMER_ID);
  };

  /** @param {DragState} state */
  const handOff = state => {
    cancelFrame(state);
    state.native = true;
    return false;
  };

  // Returns false to let Windows handle the current and remaining proposals.
  /** @param {boolean} final */
  const apply = final => {
    const state = drag;
    if (!state || !state.bounds || state.native || win.isDestroyed()) return true;
    const bounds = state.bounds;
    const api = state.api;
    const current = api.getWindowRect(hwnd);
    if (!current) return true;
    if (final && state.placed && !sameBounds(current, state.placed)) return true;
    if (current.dpi !== bounds.dpi) return handOff(state);
    const cursor = api.getCursorPos();
    if (!cursor || !state.cursor) return true;
    const dx = cursor.x - state.cursor.x;
    const dy = cursor.y - state.cursor.y;
    if (dx === state.dx && dy === state.dy) {
      cancelFrame(state);
      return true;
    }
    const target = targetBounds(state, bounds, dx, dy);
    // Inspect the crossing even when this proposal arrives before the next
    // frame. It may be Windows' last chance to process the move before release.
    if (api.getDpiForRect(target.x, target.y, target.width, target.height) !== bounds.dpi) {
      return handOff(state);
    }

    const timestamp = now();
    const remaining = state.frame - (timestamp - state.last);
    const allowance = state.frame / 10n < FRAME_CLOCK_ALLOWANCE_NS ? state.frame / 10n : FRAME_CLOCK_ALLOWANCE_NS;
    if (!final && remaining > allowance) {
      // A window timer catches up if position proposals stop. Win32 can
      // dispatch it inside the move/size loop and clamps its delay to 10 ms.
      if (!state.framePending) {
        state.framePending = api.setTimer(hwnd, ACCENT_DRAG_TIMER_ID, Math.ceil(Number(remaining) / 1e6));
        if (!state.framePending) return handOff(state);
      }
      return true;
    }
    cancelFrame(state);
    const moved = state.edge
      ? api.setWindowPos(hwnd, target.x, target.y, target.width, target.height)
      : api.setWindowPos(hwnd, target.x, target.y);
    if (!moved) return handOff(state);
    state.last = timestamp;
    state.dx = dx;
    state.dy = dy;
    state.placed = api.getWindowRect(hwnd);
    if (!state.edge) state.frame = frameNs(false);
    return true;
  };

  win.hookWindowMessage(WM_SYSCOMMAND, (wParam, lParam) => {
    const command = wParam.readInt32LE(0) & 0xFFFF;
    const edge = (command & 0xFFF0) === SC_SIZE ? SIZE_EDGES[command & 0xF] : undefined;
    if ((command !== (SC_MOVE | HTCAPTION) && !edge) || !accentActive()) return;
    const api = native || getWindowsDragNative();
    if (!api) return;
    press = {
      edge,
      cursor: { x: lParam.readInt16LE(0), y: lParam.readInt16LE(2) },
      bounds: api.getWindowRect(hwnd),
      needsRestore: !edge && (win.isMaximized() || win.isSnapped()),
      api
    };
    if (!press.bounds) press = null;
  });

  /** @param {import('electron').Event} event @param {import('electron').Rectangle} newBounds @param {boolean} isResize */
  const onWillChange = (event, newBounds, isResize) => {
    if (!accentActive()) {
      press = null;
      if (drag) cancelFrame(drag);
      drag = null;
      return;
    }
    if (!drag) {
      if (!press || Boolean(press.edge) !== isResize) return;
      // A maximized or snapped window is restored under the cursor before it
      // moves. Let Windows make that first move, then anchor on the result.
      const before = win.getBounds();
      const restored = !isResize && (press.needsRestore
        || Math.abs(newBounds.width - before.width) > 32
        || Math.abs(newBounds.height - before.height) > 32);
      drag = {
        edge: press.edge,
        bounds: restored ? null : press.bounds,
        cursor: restored ? null : press.cursor,
        dx: null,
        dy: null,
        last: 0n,
        placed: null,
        native: false,
        frame: frameNs(isResize),
        framePending: false,
        api: press.api
      };
      press = null;
      if (restored) return;
    }
    if (drag.native) return;
    if (!drag.bounds) {
      if (win.isMaximized() || win.isSnapped()) return;
      drag.bounds = drag.api.getWindowRect(hwnd);
      drag.cursor = drag.api.getCursorPos();
      if (!drag.bounds || !drag.cursor) {
        drag.native = true;
        return;
      }
    }
    if (apply(false)) event.preventDefault();
  };

  win.on('will-move', (event, newBounds) => onWillChange(event, newBounds, false));
  win.on('will-resize', (event, newBounds) => onWillChange(event, newBounds, true));

  win.hookWindowMessage(WM_TIMER, wParam => {
    if (!drag?.framePending || wParam.readUInt32LE(0) !== ACCENT_DRAG_TIMER_ID) return;
    cancelFrame(drag);
    if (accentActive()) apply(false);
    else drag = null;
  });

  win.hookWindowMessage(WM_EXITSIZEMOVE, () => {
    press = null;
    if (!drag) return;
    cancelFrame(drag);
    if (accentActive()) apply(true);
    drag = null;
  });

  win.once('closed', () => {
    press = null;
    drag = null;
  });
  return true;
}

module.exports = {
  attachWindowsAccentDragFollow,
  createWindowsDragNative,
  supportsAccentDragFollow
};
