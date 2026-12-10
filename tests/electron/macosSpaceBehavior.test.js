'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE,
  STATIONARY_SPACE_LEVEL,
  createMacSpaceApi,
  keepStationaryAcrossSpaces,
  preventAppActivation,
  releaseStationarySpace,
  setMoveToActiveSpace
} = require('../../src/electron/macosSpaceBehavior');

function fakeKoffi(initialBehavior) {
  const selectors = new Map([
    ['window', 11n],
    ['collectionBehavior', 12n],
    ['setCollectionBehavior:', 13n]
  ]);
  const calls = [];
  return {
    calls,
    load() {
      return {
        func(name, returnType, argumentTypes) {
          if (name === 'sel_registerName') return (selector) => selectors.get(selector);
          if (name === 'objc_msgSend' && returnType === 'int64_t') return () => 0n;
          if (name === 'objc_msgSend' && returnType === 'uintptr_t') {
            return (receiver, selector) => selector === 11n ? 101n : initialBehavior;
          }
          if (name === 'objc_msgSend' && argumentTypes.length === 3) {
            return (receiver, selector, behavior) => calls.push({ receiver, selector, behavior });
          }
          throw new Error(`Unexpected native function: ${name}`);
        }
      };
    }
  };
}

test('AppKit bridge adds and removes moveToActiveSpace without changing other flags', () => {
  const addKoffi = fakeKoffi(8n);
  assert.equal(createMacSpaceApi(addKoffi).setMoveToActiveSpace(100n, true), true);
  assert.deepEqual(addKoffi.calls, [{
    receiver: 101n,
    selector: 13n,
    behavior: 8n | NS_WINDOW_COLLECTION_BEHAVIOR_MOVE_TO_ACTIVE_SPACE
  }]);

  const removeKoffi = fakeKoffi(10n);
  assert.equal(createMacSpaceApi(removeKoffi).setMoveToActiveSpace(100n, false), true);
  assert.deepEqual(removeKoffi.calls, [{ receiver: 101n, selector: 13n, behavior: 8n }]);
});

test('native bridge is a no-op away from macOS', () => {
  const win = {
    getNativeWindowHandle() {
      throw new Error('must not read a native handle');
    }
  };
  assert.equal(setMoveToActiveSpace(win, true, { platform: 'linux' }), false);
});

function fakeActivationKoffi(responds) {
  const selectors = new Map([['window', 11n], ['respondsToSelector:', 21n], ['_setPreventsActivation:', 22n]]);
  const calls = [];
  return {
    calls,
    load() {
      return {
        func(name, returnType, argumentTypes) {
          if (name === 'sel_registerName') return (selector) => selectors.get(selector) ?? 0n;
          if (name !== 'objc_msgSend') throw new Error(`Unexpected native function: ${name}`);
          if (returnType === 'uintptr_t') return (receiver, selector) => selector === 11n ? 101n : 0n;
          if (returnType === 'bool') return (receiver, selector, query) => { calls.push(['responds', receiver, query]); return responds; };
          if (argumentTypes[2] === 'bool') return (receiver, selector, value) => calls.push(['set', receiver, selector, value]);
          return () => {};
        }
      };
    }
  };
}

test('AppKit bridge sets the window activation guard only where AppKit has it', () => {
  const supported = fakeActivationKoffi(true);
  assert.equal(createMacSpaceApi(supported).setPreventsActivation(100n), true);
  assert.deepEqual(supported.calls, [['responds', 101n, 22n], ['set', 101n, 22n, true]]);

  const missing = fakeActivationKoffi(false);
  assert.equal(createMacSpaceApi(missing).setPreventsActivation(100n), false);
  assert.deepEqual(missing.calls, [['responds', 101n, 22n]]);
});

test('activation guard is a no-op away from macOS and never throws', () => {
  const win = { getNativeWindowHandle() { throw new Error('must not read a native handle'); } };
  assert.equal(preventAppActivation(win, { platform: 'win32' }), false);
  assert.equal(preventAppActivation(win, { platform: 'darwin', api: { setPreventsActivation: () => true } }), false);
  assert.equal(preventAppActivation({ isDestroyed: () => true }, { platform: 'darwin' }), false);
});

test('main process reapplies the complete Space policy before showing either mode', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const policy = main.match(/function applyMacSpaceBehavior[\s\S]*?\n}\n\nfunction applyWindowSettings/)[0];
  const popover = main.match(/function showPopover[\s\S]*?\n}\n\nfunction hidePopover/)[0];
  const focusWindow = main.match(/function focusExistingWindow[\s\S]*?\n}\n\nfunction currentWindowToggleShortcutStatus/)[0];

  assert.match(policy, /setMoveToActiveSpace\(mainWindow, false\)[\s\S]*setVisibleOnAllWorkspaces\(true, \{[\s\S]*visibleOnFullScreen: true,[\s\S]*skipTransformProcessType: true/);
  assert.match(policy, /setVisibleOnAllWorkspaces\(false, \{ skipTransformProcessType: true \}\)[\s\S]*setHiddenInMissionControl\(false\)[\s\S]*setMoveToActiveSpace\(mainWindow, true\)/);
  // Both directions skip the process-type transform. Electron performs it to
  // keep its own Dock/activation state consistent, but this app decides that in
  // applyMacActivationPolicy() — and every caller runs that first. Dropping the
  // option from the leave-tray-mode branch re-shows the Dock icon and undoes a
  // hideAppIcon that is still switched on.
  assert.equal((policy.match(/skipTransformProcessType: true/g) || []).length, 2);
  // Skipping the transform is only safe because applyMacActivationPolicy() has
  // decided the process type first on every path in. createWindow() is reached
  // from the activate handler too, which had no policy call of its own.
  assert.match(
    main,
    /app\.on\('activate', \(\) => \{[\s\S]*?applyMacActivationPolicy\(\{ mainWindowVisible: true \}\);[\s\S]*?createWindow\(\);/
  );
  assert.match(policy, /setHiddenInMissionControl\(true\)/);
  assert.match(popover, /applyMacSpaceBehavior\(true\)[\s\S]*mainWindow\.show\(\)/);
  assert.match(focusWindow, /applyMacSpaceBehavior\(false\)[\s\S]*mainWindow\.show\(\)/);
  assert.doesNotMatch(main, /mainWindow\.show\(\);\s*mainWindow\.focus\(\);/);
});

function fakeSkyLightKoffi({ windowNumbers = new Map([[100n, 7n], [200n, 8n]]), space = 55n, userSpaces = (windows) => `spaces:${windows}` } = {}) {
  const selectors = new Map([['window', 11n], ['windowNumber', 31n], ['numberWithLongLong:', 32n], ['arrayWithObject:', 33n], ['release', 34n]]);
  const calls = [];
  const loaded = [];
  return {
    calls,
    loaded,
    load(file) {
      loaded.push(file);
      return {
        func(name, returnType, argumentTypes) {
          if (name === 'sel_registerName') return (selector) => selectors.get(selector) ?? 0n;
          if (name === 'objc_getClass') return (className) => `class:${className}`;
          if (name === 'objc_msgSend' && argumentTypes.length === 2) {
            // `window` on a view handle, then `windowNumber` on that window.
            // `release` on the Space list SkyLight copied for a window.
            return (receiver, selector) => {
              if (selector === 34n) return calls.push(['release', receiver]);
              return selector === 11n ? receiver + 1n : windowNumbers.get(receiver - 1n) ?? 0n;
            };
          }
          if (name === 'objc_msgSend' && argumentTypes[2] === 'int64_t') return (_class, _selector, value) => `number:${value}`;
          if (name === 'objc_msgSend') return (_class, _selector, object) => [object];
          if (name === 'SLSMainConnectionID') return () => 9;
          if (name === 'SLSSpaceCreate') return (...args) => { calls.push(['create', ...args]); return space; };
          if (name === 'SLSSpaceSetAbsoluteLevel') return (...args) => { calls.push(['level', ...args]); return 0; };
          if (name === 'SLSShowSpaces') return (...args) => calls.push(['show', ...args]);
          if (name === 'SLSAddWindowsToSpaces') return (...args) => calls.push(['add', ...args]);
          if (name === 'SLSCopySpacesForWindows') return (...args) => { calls.push(['copy', ...args]); return userSpaces(args[2]); };
          if (name === 'SLSRemoveWindowsFromSpaces') return (...args) => calls.push(['remove', ...args]);
          if (name === 'SLSHideSpaces') return (...args) => calls.push(['hide', ...args]);
          if (name === 'SLSSpaceDestroy') return (...args) => calls.push(['destroy', ...args]);
          return () => 0n;
        }
      };
    }
  };
}

test('SkyLight bridge shows one stationary Space and moves each window into it from the user Spaces', () => {
  const koffi = fakeSkyLightKoffi({ userSpaces: (windows) => (windows[0] === 'number:7' ? 'user-spaces' : 0n) });
  const api = createMacSpaceApi(koffi);
  assert.equal(koffi.loaded.some((file) => file.includes('SkyLight')), false, 'activation-only callers never load SkyLight');
  assert.equal(api.keepStationaryAcrossSpaces(100n), true);
  assert.equal(api.keepStationaryAcrossSpaces(200n), true);
  assert.deepEqual(koffi.calls, [
    ['create', 9, 1, 0n],
    ['level', 9, 55n, STATIONARY_SPACE_LEVEL],
    ['show', 9, ['number:55']],
    // The window joins the stationary Space before it leaves the user Spaces,
    // so it is never left on none.
    ['copy', 9, 7, ['number:7']],
    ['add', 9, ['number:7'], ['number:55']],
    ['remove', 9, ['number:7'], 'user-spaces'],
    ['release', 'user-spaces'],
    // A window on no user Space has nothing to leave.
    ['copy', 9, 7, ['number:8']],
    ['add', 9, ['number:8'], ['number:55']]
  ]);
});

test('SkyLight bridge skips a window without a window-server number', () => {
  const koffi = fakeSkyLightKoffi({ windowNumbers: new Map([[200n, -1n]]) });
  const api = createMacSpaceApi(koffi);
  assert.equal(api.keepStationaryAcrossSpaces(100n), false, 'zero');
  assert.equal(api.keepStationaryAcrossSpaces(200n), false, 'negative');
  assert.deepEqual(koffi.calls, []);
});

test('stationary Space is a no-op away from macOS and never throws', () => {
  const win = { getNativeWindowHandle() { throw new Error('must not read a native handle'); } };
  assert.equal(keepStationaryAcrossSpaces(win, { platform: 'win32' }), false);
  assert.equal(keepStationaryAcrossSpaces(win, { platform: 'darwin', api: { keepStationaryAcrossSpaces: () => true } }), false);
  assert.equal(keepStationaryAcrossSpaces({ isDestroyed: () => true }, { platform: 'darwin' }), false);
  const failing = fakeSkyLightKoffi({ space: 0n });
  const handle = { getNativeWindowHandle: () => { const b = Buffer.alloc(8); b.writeBigUInt64LE(100n); return b; } };
  assert.equal(keepStationaryAcrossSpaces(handle, { platform: 'darwin', api: createMacSpaceApi(failing) }), false);
});

test('SkyLight bridge hides and destroys its Space once, and a later window creates a new one', () => {
  const koffi = fakeSkyLightKoffi();
  const api = createMacSpaceApi(koffi);
  assert.equal(api.releaseStationarySpace(), false, 'nothing to release before first use');
  api.keepStationaryAcrossSpaces(100n);
  koffi.calls.length = 0;
  assert.equal(api.releaseStationarySpace(), true);
  assert.equal(api.releaseStationarySpace(), false);
  assert.deepEqual(koffi.calls, [['hide', 9, ['number:55']], ['destroy', 9, 55n]]);
  koffi.calls.length = 0;
  api.keepStationaryAcrossSpaces(200n);
  assert.deepEqual(koffi.calls.map(([call]) => call), ['create', 'level', 'show', 'copy', 'add', 'remove', 'release']);
});

test('releasing the stationary Space is a no-op away from macOS and never throws', () => {
  assert.equal(releaseStationarySpace({ platform: 'linux', api: { releaseStationarySpace: () => { throw new Error('must not run'); } } }), false);
  assert.equal(releaseStationarySpace({ platform: 'darwin', api: { releaseStationarySpace: () => { throw new Error('boom'); } } }), false);
  assert.equal(releaseStationarySpace({ platform: 'darwin', api: { releaseStationarySpace: () => true } }), true);
});
