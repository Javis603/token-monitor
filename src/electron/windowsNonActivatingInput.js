'use strict';

// Chromium's HWNDMessageHandler::OnMouseActivate returns MA_NOACTIVATEANDEAT
// for a non-activatable widget with a non-client view. After Win+L, Windows
// starts asking our focusable:false dock windows to activate on mouse-down;
// that answer eats the press, leaving the renderer only a pointerup. Merely
// reapplying focusable:false, click-through or topmost cannot change the answer.
// https://learn.microsoft.com/windows/win32/inputdev/wm-mouseactivate
//
// OnMouseActivate answers MA_NOACTIVATE, before that check, when the window
// carries Chromium's one-shot "ignore mouse activate" property, and removes it.
// Electron runs hookWindowMessage callbacks before Chromium handles the
// message, so re-arming the property there keeps every press.
//
// Never route a window's messages through a koffi callback instead: chaining
// to the next window procedure from JS runs on koffi's own stack, Electron then
// emits window events into JS on that stack, and any garbage collection there
// fails V8's CHECK(isolate->IsOnCentralStack()) and kills the main process.

const WM_MOUSEACTIVATE = 0x0021;
// ui::kIgnoreTouchMouseActivateForWindow (ui/base/win/internal_constants.h).
const IGNORE_MOUSE_ACTIVATE_PROP = 'Chrome.IgnoreMouseActivate';

function createWindowsNonActivatingInput(koffi) {
  const user32 = koffi.load('user32.dll');
  const setProp = user32.func('int32_t __stdcall SetPropW(uintptr_t hwnd, str16 name, uintptr_t data)');
  const installed = new WeakSet();

  return (win) => {
    if (!win || win.isDestroyed()) return false;
    if (installed.has(win)) return true;
    const handle = win.getNativeWindowHandle();
    const hwnd = handle.length >= 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
    // SetPropW sends no window message, so nothing re-enters JS from here.
    win.hookWindowMessage(WM_MOUSEACTIVATE, () => setProp(hwnd, IGNORE_MOUSE_ACTIVATE_PROP, 1));
    installed.add(win);
    return true;
  };
}

let install = null;

function installWindowsNonActivatingInput(win, { platform = process.platform, logger = () => {} } = {}) {
  if (platform !== 'win32') return false;
  try {
    install ||= createWindowsNonActivatingInput(require('koffi'));
    return install(win);
  } catch (error) {
    logger(`[edge-dock] non-activating input unavailable: ${error.message}`);
    return false;
  }
}

module.exports = { createWindowsNonActivatingInput, installWindowsNonActivatingInput };
