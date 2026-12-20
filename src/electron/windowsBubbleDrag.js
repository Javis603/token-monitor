'use strict';

const WM_CANCELMODE = 0x001f;
const WM_SYSCOMMAND = 0x0112;
const SC_MOVE = 0xf010;
const HTCAPTION = 2;
const WM_ENTERSIZEMOVE = 0x0231;
const WM_EXITSIZEMOVE = 0x0232;

let api;
function postCaptionMove(win) {
  if (!api) {
    const user32 = require('koffi').load('user32.dll');
    api = {
      cursor: user32.func('int __stdcall GetCursorPos(void *point)'),
      post: user32.func('int __stdcall PostMessageW(uintptr_t hwnd, uint32_t msg, uintptr_t wp, intptr_t lp)')
    };
  }
  const point = Buffer.alloc(8);
  if (!api.cursor(point)) return false;
  const handle = win.getNativeWindowHandle();
  const hwnd = handle.length >= 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
  // Signed screen pixels, including displays left of or above the primary.
  const coords = (point.readInt32LE(4) << 16) | (point.readInt32LE() & 0xffff);
  // Post, never SendMessage: the modal move loop must run on Electron's
  // own stack, not re-enter V8 from a synchronous Koffi call.
  // Chromium still holds capture from pointerdown. Cancel it on the UI
  // thread before asking Windows to move as if dragged by the caption.
  return Boolean(api.post(hwnd, WM_CANCELMODE, 0, 0) &&
    api.post(hwnd, WM_SYSCOMMAND, SC_MOVE | HTCAPTION, coords));
}

function dragWindowsBubble(win, post = postCaptionMove) {
  return new Promise(resolve => {
    // A queued press can be ignored if the user released during the IPC.
    // Only time out entry, never an active drag.
    const timer = setTimeout(() => finish(false), 250);
    const closed = () => finish(true);
    function finish(handled) {
      clearTimeout(timer);
      win.removeListener('closed', closed);
      if (!win.isDestroyed()) {
        win.unhookWindowMessage(WM_ENTERSIZEMOVE);
        win.unhookWindowMessage(WM_EXITSIZEMOVE);
      }
      resolve(handled);
    }
    win.once('closed', closed);
    win.hookWindowMessage(WM_ENTERSIZEMOVE, () => clearTimeout(timer));
    win.hookWindowMessage(WM_EXITSIZEMOVE, () => finish(true));
    try {
      if (!post(win)) finish(false);
    } catch {
      finish(false);
    }
  });
}

module.exports = { dragWindowsBubble };
