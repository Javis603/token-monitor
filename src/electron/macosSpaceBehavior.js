'use strict';

// Electron exposes the native NSView handle on macOS, but not AppKit's window
// collectionBehavior or activation policy. Use the Objective-C runtime for the
// missing window flags, and keep the bridge lazy/best-effort so other
// platforms never load it.

const NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE = 1n << 1n;
// Absolute level of the stationary Space, as notch utilities use it; window
// levels still order its windows against the menu bar and other apps.
const STATIONARY_SPACE_LEVEL = 2147483647;
const SKYLIGHT_PATH = '/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight';

let macSpaceApi = null;

function nativeHandleValue(win) {
  const handle = win.getNativeWindowHandle();
  return handle.length >= 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
}

function createMacSpaceApi(koffi) {
  const objc = koffi.load('/usr/lib/libobjc.A.dylib');
  const selRegisterName = objc.func('sel_registerName', 'uintptr_t', ['str']);
  const sendUintptr = objc.func('objc_msgSend', 'uintptr_t', ['uintptr_t', 'uintptr_t']);
  const sendInt64 = objc.func('objc_msgSend', 'int64_t', ['uintptr_t', 'uintptr_t']);
  const sendVoidWithUint64 = objc.func('objc_msgSend', 'void', ['uintptr_t', 'uintptr_t', 'uint64_t']);
  const sendBoolWithSelector = objc.func('objc_msgSend', 'bool', ['uintptr_t', 'uintptr_t', 'uintptr_t']);
  const sendVoidWithBool = objc.func('objc_msgSend', 'void', ['uintptr_t', 'uintptr_t', 'bool']);
  const windowSelector = selRegisterName('window');
  const respondsToSelector = selRegisterName('respondsToSelector:');
  const setPreventsActivationSelector = selRegisterName('_setPreventsActivation:');
  const collectionBehaviorSelector = selRegisterName('collectionBehavior');
  const windowNumberSelector = selRegisterName('windowNumber');
  const setCollectionBehaviorSelector = selRegisterName('setCollectionBehavior:');
  let stationarySpace = null;

  // A window that joins all Spaces still slides out with the old Space and in
  // with the new one when the user swipes between them. The window server
  // leaves windows of a separately shown Space in place instead. Created on
  // first use and released on quit; a quit that is called off creates it again.
  function loadStationarySpace() {
    if (stationarySpace) return stationarySpace;
    const skylight = koffi.load(SKYLIGHT_PATH);
    const getClass = objc.func('objc_getClass', 'uintptr_t', ['str']);
    const sendWithInt64 = objc.func('objc_msgSend', 'uintptr_t', ['uintptr_t', 'uintptr_t', 'int64_t']);
    const sendWithObject = objc.func('objc_msgSend', 'uintptr_t', ['uintptr_t', 'uintptr_t', 'uintptr_t']);
    const mainConnection = skylight.func('SLSMainConnectionID', 'int', []);
    const createSpace = skylight.func('SLSSpaceCreate', 'uint64_t', ['int', 'int', 'uintptr_t']);
    const setSpaceLevel = skylight.func('SLSSpaceSetAbsoluteLevel', 'int', ['int', 'uint64_t', 'int']);
    const showSpaces = skylight.func('SLSShowSpaces', 'void', ['int', 'uintptr_t']);
    const addWindowsToSpaces = skylight.func('SLSAddWindowsToSpaces', 'void', ['int', 'uintptr_t', 'uintptr_t']);
    const copySpacesForWindows = skylight.func('SLSCopySpacesForWindows', 'uintptr_t', ['int', 'int', 'uintptr_t']);
    const removeWindowsFromSpaces = skylight.func('SLSRemoveWindowsFromSpaces', 'void', ['int', 'uintptr_t', 'uintptr_t']);
    const sendVoid = objc.func('objc_msgSend', 'void', ['uintptr_t', 'uintptr_t']);
    const releaseSelector = selRegisterName('release');
    const hideSpaces = skylight.func('SLSHideSpaces', 'void', ['int', 'uintptr_t']);
    const destroySpace = skylight.func('SLSSpaceDestroy', 'void', ['int', 'uint64_t']);
    const numberClass = getClass('NSNumber'), arrayClass = getClass('NSArray');
    const numberWithLongLong = selRegisterName('numberWithLongLong:'), arrayWithObject = selRegisterName('arrayWithObject:');
    const listOf = (value) => sendWithObject(arrayClass, arrayWithObject, sendWithInt64(numberClass, numberWithLongLong, BigInt(value)));
    const connection = mainConnection();
    const space = createSpace(connection, 1, 0n);
    if (!space) throw new Error('SkyLight did not create a Space');
    setSpaceLevel(connection, space, STATIONARY_SPACE_LEVEL);
    showSpaces(connection, listOf(space));
    stationarySpace = {
      // A window the user drags is put back on every user Space, so leave
      // those for this one; adding first keeps the window on screen meanwhile.
      add(windowNumber) {
        const windows = listOf(windowNumber);
        const current = copySpacesForWindows(connection, 7, windows);
        addWindowsToSpaces(connection, windows, listOf(space));
        if (!current) return;
        removeWindowsFromSpaces(connection, windows, current);
        sendVoid(current, releaseSelector);
      },
      release() { hideSpaces(connection, listOf(space)); destroySpace(connection, space); }
    };
    return stationarySpace;
  }

  return {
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
    },
    keepStationaryAcrossSpaces(viewHandle) {
      const nativeWindow = sendUintptr(viewHandle, windowSelector);
      // NSInteger; zero or negative while the window has no window-server device.
      const windowNumber = nativeWindow ? BigInt(sendInt64(nativeWindow, windowNumberSelector)) : 0n;
      if (windowNumber <= 0n) return false;
      loadStationarySpace().add(windowNumber);
      return true;
    },
    releaseStationarySpace() {
      if (!stationarySpace) return false;
      const space = stationarySpace;
      stationarySpace = null;
      space.release();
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

// The window stays fixed on screen while the user switches Spaces, like the
// menu bar, instead of sliding with the Space it is leaving. It must already
// join all Spaces so it is present on each one it is held over.
function keepStationaryAcrossSpaces(win, options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return false;
  if (!win || win.isDestroyed?.()) return false;
  const api = options.api || loadMacSpaceApi();
  if (!api) return false;
  try {
    return api.keepStationaryAcrossSpaces(nativeHandleValue(win)) === true;
  } catch {
    return false;
  }
}

// SkyLight expects a created Space to be destroyed before the app exits. Only
// a bridge already loaded can hold one, so quitting never loads it.
function releaseStationarySpace(options = {}) {
  if ((options.platform || process.platform) !== 'darwin') return false;
  const api = options.api || macSpaceApi;
  if (!api) return false;
  try {
    return api.releaseStationarySpace() === true;
  } catch {
    return false;
  }
}

module.exports = {
  NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE,
  STATIONARY_SPACE_LEVEL,
  createMacSpaceApi,
  keepStationaryAcrossSpaces,
  preventAppActivation,
  releaseStationarySpace,
  setMoveToActiveSpace
};
