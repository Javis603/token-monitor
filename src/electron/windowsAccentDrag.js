// @ts-check
'use strict';

const os = require('node:os');

const WM_SYSCOMMAND = 0x0112;
const WM_TIMER = 0x0113;
const WM_MOVING = 0x0216;
const WM_WINDOWPOSCHANGING = 0x0046;
const CAPTION_MOVE = 0xf012;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_NOSENDCHANGING = 0x0400;
const DRAG_TIMER = 0x544d4452n;
const DEFAULT_REFRESH_RATE = 60;

/** @typedef {import('electron').Rectangle} Bounds */
/** @typedef {{ start: Bounds, display: Bounds, interval: number, nextAt: number, accepted: Bounds, pending: Bounds | null, proposed: Bounds | null }} Drag */

/** @param {Bounds | null} a @param {Bounds} b */
function sameBounds(a, b) {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** @param {Bounds} bounds @param {Bounds} display */
function withinDisplay(bounds, display) {
  return bounds.x > display.x && bounds.y > display.y
    && bounds.x + bounds.width < display.x + display.width
    && bounds.y + bounds.height < display.y + display.height;
}

/** @param {Drag} drag @param {Bounds} bounds @param {number} time */
function acceptPosition(drag, bounds, time) {
  const timeIntoFrame = Number.isFinite(drag.nextAt) ? (time - drag.nextAt) % drag.interval : 0;
  drag.nextAt = time + drag.interval - timeIntoFrame;
  drag.accepted = bounds;
  drag.pending = null;
}

/** @param {Buffer} param */
function pointerValue(param) {
  return param.length >= 8 ? param.readBigUInt64LE() : BigInt(param.readUInt32LE());
}

/** @param {import('electron').BaseWindow} win */
function createNativePositionAccess(win) {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const hwnd = pointerValue(win.getNativeWindowHandle());
  const getWindowRect = user32.func('int32_t __stdcall GetWindowRect(uintptr_t, void *)');
  const setTimer = user32.func('uintptr_t __stdcall SetTimer(uintptr_t, uintptr_t, uint32_t, void *)');
  const killTimer = user32.func('int32_t __stdcall KillTimer(uintptr_t, uintptr_t)');
  const setWindowPos = user32.func('int32_t __stdcall SetWindowPos(uintptr_t, uintptr_t, int32_t, int32_t, int32_t, int32_t, uint32_t)');
  const RECT = koffi.array('int32_t', 4);
  const flagsOffset = 2 * koffi.sizeof('uintptr_t') + 4 * koffi.sizeof('int32_t');
  /** @param {Buffer | bigint} rect @returns {Bounds} */
  const readBounds = (rect) => {
    const [left, top, right, bottom] = koffi.decode(rect, RECT);
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  return {
    getBounds() {
      const rect = Buffer.alloc(koffi.sizeof(RECT));
      return getWindowRect(hwnd, rect) ? readBounds(rect) : null;
    },
    /** @param {Buffer} param */
    movingBounds: (param) => readBounds(pointerValue(param)),
    /** @param {Buffer} param @param {Bounds} proposed @param {boolean} skip */
    matchPosition(param, proposed, skip) {
      const pointer = pointerValue(param);
      const [x, y, width, height] = koffi.decode(pointer, 2 * koffi.sizeof('uintptr_t'), RECT);
      const flags = koffi.decode(pointer, flagsOffset, 'uint32_t');
      if ((flags & SWP_NOMOVE) || x !== proposed.x || y !== proposed.y
          || (!(flags & SWP_NOSIZE) && (width !== proposed.width || height !== proposed.height))) return false;
      if (skip) koffi.encode(pointer, flagsOffset, 'uint32_t', flags | SWP_NOMOVE);
      return true;
    },
    /** @param {number} delay */
    schedule: (delay) => setTimer(hwnd, DRAG_TIMER, delay, null),
    cancel: () => killTimer(hwnd, DRAG_TIMER),
    /** @param {Bounds} bounds */
    place: (bounds) => setWindowPos(hwnd, 0, bounds.x, bounds.y, 0, 0,
      SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING) !== 0,
  };
}

/**
 * @param {import('electron').BaseWindow} win
 * @param {Pick<import('electron').Screen, 'getDisplayMatching' | 'dipToScreenRect'>} screen
 * @param {() => boolean} accentActive
 * @param {{ platform?: NodeJS.Platform, release?: string, now?: () => number, native?: ReturnType<typeof createNativePositionAccess> }} [options]
 */
function attachWindowsAccentDrag(win, screen, accentActive, {
  platform = process.platform, release = os.release(), now = () => performance.now(), native
} = {}) {
  if (platform !== 'win32') return;
  const [major, minor, build] = release.split('.').map(Number);
  if (major !== 10 || minor !== 0 || !(build >= 10240 && build < 22000)) return;

  /** @type {Drag | null} */
  let drag = null;
  let timerArmed = false;
  const stopTimer = () => {
    if (timerArmed) native?.cancel();
    timerArmed = false;
  };
  const resetDrag = () => {
    stopTimer();
    drag = null;
  };
  /** @type {NodeJS.Immediate | null} */
  let finish = null;
  const cancelFinish = () => {
    if (finish) clearImmediate(finish);
    finish = null;
  };

  win.hookWindowMessage(WM_SYSCOMMAND, (wParam) => {
    resetDrag();
    cancelFinish();
    if (wParam.readUInt16LE() !== CAPTION_MOVE || !accentActive() || win.isMaximized() || win.isFullScreen()) return;
    const dipBounds = win.getBounds();
    const display = screen.getDisplayMatching(dipBounds);
    const physicalDisplay = screen.dipToScreenRect(null, display.bounds);
    native ||= createNativePositionAccess(win);
    const start = native.getBounds();
    if (!start || !withinDisplay(start, physicalDisplay)) return;
    const hz = display.displayFrequency >= 24 ? display.displayFrequency : DEFAULT_REFRESH_RATE;
    drag = { start, display: physicalDisplay, interval: 1000 / hz, nextAt: -Infinity, accepted: start, pending: null, proposed: null };
  });

  win.hookWindowMessage(WM_MOVING, (_wParam, lParam) => {
    if (!drag || !native) return;
    const bounds = native.movingBounds(lParam);
    // Leave snap, cancellation and cross-display movement to Windows.
    if (!accentActive() || bounds.width !== drag.start.width || bounds.height !== drag.start.height
        || !withinDisplay(bounds, drag.display)) {
      resetDrag();
      return;
    }
    drag.proposed = bounds;
  });

  win.hookWindowMessage(WM_WINDOWPOSCHANGING, (_wParam, lParam) => {
    if (!drag || !native || !drag.proposed) return;
    const bounds = drag.proposed;
    drag.proposed = null;
    const time = now();
    // Keep the first move away from the origin so release at that point is
    // distinguishable from Windows restoring the initial position on Escape.
    const skip = time < drag.nextAt && !sameBounds(bounds, drag.start) && !sameBounds(drag.accepted, drag.start);
    // Cancelling will-move would overwrite the WM_MOVING rectangle, shifting
    // the native drag's anchor. Suppress only the corresponding placement.
    if (!native.matchPosition(lParam, bounds, skip)) {
      resetDrag();
      return;
    }
    if (skip) {
      drag.pending = bounds;
      // WM_TIMER is dispatched in the native move loop, so a paused mouse
      // still gets the latest position without waiting for the next move.
      if (!timerArmed) timerArmed = Boolean(native.schedule(Math.ceil(drag.nextAt - time)));
      return;
    }
    stopTimer();
    acceptPosition(drag, bounds, time);
  });

  win.hookWindowMessage(WM_TIMER, (wParam) => {
    if (pointerValue(wParam) !== DRAG_TIMER || !timerArmed || !drag || !native) return;
    stopTimer();
    if (!accentActive() || !drag.pending || !sameBounds(native.getBounds(), drag.accepted)) {
      resetDrag();
      return;
    }
    const time = now();
    if (time < drag.nextAt) {
      timerArmed = Boolean(native.schedule(Math.ceil(drag.nextAt - time)));
      return;
    }
    if (native.place(drag.pending)) acceptPosition(drag, drag.pending, time);
  });

  win.on('moved', () => {
    const completed = drag;
    resetDrag();
    const pending = completed?.pending;
    const position = native;
    if (!completed || !pending || !position || sameBounds(completed.accepted, completed.start)
        || sameBounds(completed.accepted, pending)) return;
    // Resolve after the native move loop, so Windows can snap or cancel first.
    finish = setImmediate(() => {
      finish = null;
      if (win.isDestroyed() || !accentActive() || win.isMaximized() || win.isFullScreen()
          || !sameBounds(position.getBounds(), completed.accepted)) return;
      position.place(pending);
    });
  });
  win.once('closed', () => {
    resetDrag();
    cancelFinish();
  });
}

module.exports = { attachWindowsAccentDrag };
