'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');

const modulePath = require.resolve('../../src/electron/dashboard/inactiveAppearance');

// Each load has its own API cache.
function freshModule() {
  delete require.cache[modulePath];
  return require(modulePath);
}

function fakeKoffi(supported = true) {
  const sent = [];
  return {
    sent,
    load: () => ({
      func: (symbol) => symbol !== 'objc_msgSend' ? name => name : (target, selector) => {
        if (selector === 'instancesRespondToSelector:') return supported;
        if (selector === 'window') return target === 10n ? 20 : 0;
        sent.push([target, selector]);
      }
    })
  };
}

function fakeWindow() {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(10n);
  return Object.assign(new EventEmitter(), {
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    getNativeWindowHandle: () => handle
  });
}

test('a macOS window drops the active look each time AppKit gives it back', () => {
  const koffi = fakeKoffi();
  const win = fakeWindow();
  freshModule().keepInactiveAppearance(win, { platform: 'darwin', loadKoffi: () => koffi });
  const both = [[20, 'resignMainAppearance'], [20, 'resignKeyAppearance']];
  for (const event of ['focus', 'sheet-end']) {
    win.emit(event);
    assert.deepEqual(koffi.sent.splice(0), both, event);
  }
  win.destroyed = true;
  win.emit('focus');
  assert.deepEqual(koffi.sent, []);
});

test('the window keeps the system behaviour on other platforms and where AppKit lacks the actions', () => {
  const win = fakeWindow();
  freshModule().keepInactiveAppearance(win, { platform: 'win32', loadKoffi: () => fakeKoffi() });
  freshModule().keepInactiveAppearance(win, { platform: 'darwin', loadKoffi: () => fakeKoffi(false) });
  assert.deepEqual(win.eventNames(), []);
});

test('a native bridge that cannot load leaves the window usable and is not retried', () => {
  const win = fakeWindow();
  const { keepInactiveAppearance } = freshModule();
  let loads = 0;
  const loadKoffi = () => { loads += 1; throw new Error('no native binary'); };
  for (let i = 0; i < 2; i += 1) keepInactiveAppearance(win, { platform: 'darwin', loadKoffi });
  assert.equal(loads, 1);
  assert.deepEqual(win.eventNames(), []);
});
