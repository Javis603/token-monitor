'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createWindowsNonActivatingInput, installWindowsNonActivatingInput } = require('../../src/electron/windowsNonActivatingInput');

function fixture() {
  const calls = [];
  const koffi = {
    load(name) {
      assert.equal(name, 'user32.dll');
      return {
        func(signature) {
          assert.match(signature, /^int32_t __stdcall SetPropW\(uintptr_t hwnd, str16 name, uintptr_t data\)$/);
          return (...args) => { calls.push(['setProp', ...args]); return 1; };
        }
      };
    },
    register() { throw new Error('no native callback may be registered'); },
    proto() { throw new Error('no native callback may be registered'); }
  };
  const hooks = new Map();
  const win = {
    isDestroyed: () => false,
    getNativeWindowHandle() {
      const handle = Buffer.alloc(8);
      handle.writeBigUInt64LE(0x123456789n);
      return handle;
    },
    hookWindowMessage(message, callback) {
      assert.equal(hooks.has(message), false, 'a message is hooked once per window');
      hooks.set(message, callback);
    }
  };
  return { calls, hooks, win, install: createWindowsNonActivatingInput(koffi) };
}

test('every mouse activation re-arms Chromium\'s no-activate property before Chromium answers', () => {
  const f = fixture();
  assert.equal(f.install(f.win), true);
  assert.deepEqual([...f.hooks.keys()], [0x21], 'only WM_MOUSEACTIVATE is observed');
  assert.deepEqual(f.calls, [], 'nothing is armed before a press');
  const onMouseActivate = f.hooks.get(0x21);
  onMouseActivate();
  onMouseActivate();
  assert.deepEqual(f.calls, [
    ['setProp', 0x123456789n, 'Chrome.IgnoreMouseActivate', 1],
    ['setProp', 0x123456789n, 'Chrome.IgnoreMouseActivate', 1]
  ], 'the one-shot property is set for each press, with the full-width HWND');
});

test('repeated installation hooks the window once', () => {
  const f = fixture();
  assert.equal(f.install(f.win), true);
  assert.equal(f.install(f.win), true);
  assert.equal(f.hooks.size, 1);
});

test('non-Windows platforms and destroyed windows install nothing', () => {
  assert.equal(installWindowsNonActivatingInput(null, { platform: 'darwin' }), false);
  const f = fixture();
  f.win.isDestroyed = () => true;
  assert.equal(f.install(f.win), false);
  assert.equal(f.install(null), false);
  assert.equal(f.hooks.size, 0);
});
