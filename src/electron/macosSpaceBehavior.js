'use strict';

const { createMacSpaceReader } = require('./edgeDock/fullScreenProbe');

// Electron exposes the native NSView handle on macOS, but not AppKit's window
// collectionBehavior or activation policy. Use the Objective-C runtime for the
// missing window flags, and keep the bridge lazy/best-effort so other
// platforms never load it.

const NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE = 1n << 1n;
const FULL_SCREEN_PRIMARY = 1n << 7n;
const FULL_SCREEN_AUXILIARY = 1n << 8n;
const FULL_SCREEN_NONE = 1n << 9n;

let macSpaceApi = null;

function nativeHandleValue(win) {
  const handle = win.getNativeWindowHandle();
  return handle.length >= 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
}

function createMacSpaceApi(koffi) {
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const selRegisterName = objc.func('sel_registerName', 'uintptr_t', ['str']);
  const sendUintptr = objc.func('objc_msgSend', 'uintptr_t', ['uintptr_t', 'uintptr_t']);
  const sendVoidWithUint64 = objc.func('objc_msgSend', 'void', ['uintptr_t', 'uintptr_t', 'uint64_t']);
  const sendBoolWithSelector = objc.func('objc_msgSend', 'bool', ['uintptr_t', 'uintptr_t', 'uintptr_t']);
  const sendVoidWithBool = objc.func('objc_msgSend', 'void', ['uintptr_t', 'uintptr_t', 'bool']);
  const windowSelector = selRegisterName('window');
  const respondsToSelector = selRegisterName('respondsToSelector:');
  const setPreventsActivationSelector = selRegisterName('_setPreventsActivation:');
  const collectionBehaviorSelector = selRegisterName('collectionBehavior');
  const setCollectionBehaviorSelector = selRegisterName('setCollectionBehavior:');
  let panelBehavior;

  return {
    setPanelFullScreenAccess(viewHandle, access, displayId) {
      const win = sendUintptr(viewHandle, windowSelector);
      if (!win) return false;
      if (!panelBehavior) {
        // ElectronNSPanel's override always adds FullScreenAuxiliary, including
        // when visibleOnFullScreen is false. Use NSWindow's public setter on
        // this instance, preserving the panel subclass and its input behavior.
        const cls = objc.func('objc_getClass', 'uintptr_t', ['str']);
        const implementation = objc.func('class_getMethodImplementation', 'void *', ['uintptr_t', 'uintptr_t']);
        panelBehavior = {
          setter: implementation(cls('NSWindow'), setCollectionBehaviorSelector),
          signature: koffi.proto('void', ['uintptr_t', 'uintptr_t', 'uint64_t']),
          app: sendUintptr(cls('NSApplication'), selRegisterName('sharedApplication')),
          activationPolicy: selRegisterName('activationPolicy'),
          windowNumber: selRegisterName('windowNumber'),
          spaces: createMacSpaceReader(koffi)
        };
      }
      if (!panelBehavior.setter || !panelBehavior.app) return false;
      const windowNumber = Number(sendUintptr(win, panelBehavior.windowNumber));
      if (windowNumber <= 0 || windowNumber > 0xffffffff) return false;
      // Regular panels opt out of other apps' Spaces with FullScreenPrimary.
      // An accessory app's floating panels need FullScreenNone to stay on desktops.
      let role = FULL_SCREEN_AUXILIARY;
      if (access === 'desktop') {
        const regular = Number(sendUintptr(panelBehavior.app, panelBehavior.activationPolicy)) === 0;
        role = regular ? FULL_SCREEN_PRIMARY : FULL_SCREEN_NONE;
      }
      if (!panelBehavior.spaces.setPanelSpaces(windowNumber, displayId, access)) return false;
      const current = BigInt(sendUintptr(win, collectionBehaviorSelector));
      const next = (current & ~(FULL_SCREEN_PRIMARY | FULL_SCREEN_AUXILIARY | FULL_SCREEN_NONE)) | role;
      if (next !== current) koffi.call(panelBehavior.setter, panelBehavior.signature, win, setCollectionBehaviorSelector, next);
      return true;
    },
    setMoveToActiveSpace(viewHandle, enabled) {
      const nativeWindow = sendUintptr(viewHandle, windowSelector);
      if (!nativeWindow) return false;
      const current = BigInt(sendUintptr(nativeWindow, collectionBehaviorSelector));
      const next = enabled
        ? current | NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE
        : current & ~NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE;
      if (next !== current) {
        sendVoidWithUint64(nativeWindow, setCollectionBehaviorSelector, next);
      }
      return true;
    },
    // Electron's `type: 'panel'` window is an NSWindow subclass, not an
    // NSPanel, so its non-activating style bit has no effect: a click still
    // activates the app and raises its other windows. This is the private
    // window flag NSPanel itself relies on; it is skipped where AppKit lacks it.
    setPreventsActivation(viewHandle) {
      const nativeWindow = sendUintptr(viewHandle, windowSelector);
      if (!nativeWindow || !sendBoolWithSelector(nativeWindow, respondsToSelector, setPreventsActivationSelector)) return false;
      sendVoidWithBool(nativeWindow, setPreventsActivationSelector, true);
      return true;
    }
  };
}

function loadMacSpaceApi() {
  if (macSpaceApi !== null) return macSpaceApi;
  try {
    macSpaceApi = createMacSpaceApi(require('koffi'));
  } catch {
    macSpaceApi = false;
  }
  return macSpaceApi;
}

function setMoveToActiveSpace(win, enabled, options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return false;
  if (!win || win.isDestroyed?.()) return false;
  const api = options.api || loadMacSpaceApi();
  if (!api) return false;
  try {
    return api.setMoveToActiveSpace(nativeHandleValue(win), enabled) === true;
  } catch {
    return false;
  }
}

function setPanelFullScreenAccess(win, access, displayId) {
  if (process.platform !== 'darwin' || !win || win.isDestroyed()) return false;
  const api = loadMacSpaceApi();
  if (!api) return false;
  try {
    return api.setPanelFullScreenAccess(nativeHandleValue(win), access, displayId);
  } catch {
    return false;
  }
}

// Clicks in the window no longer activate the app, matching the
// WS_EX_NOACTIVATE input the same surfaces get on Windows.
function preventAppActivation(win, options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return false;
  if (!win || win.isDestroyed?.()) return false;
  const api = options.api || loadMacSpaceApi();
  if (!api) return false;
  try {
    return api.setPreventsActivation(nativeHandleValue(win)) === true;
  } catch {
    return false;
  }
}

module.exports = {
  NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE,
  createMacSpaceApi,
  preventAppActivation,
  setMoveToActiveSpace,
  setPanelFullScreenAccess
};
