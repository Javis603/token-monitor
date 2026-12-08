'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const {
  attachWindowsAccentDragFollow,
  supportsAccentDragFollow
} = require('../../src/electron/windowsAccentDragFollow');

const WM_SYSCOMMAND = 0x0112;
const WM_EXITSIZEMOVE = 0x0232;
const SC_MOVE_CAPTION = 0xF012;
const SC_MOVE_KEYBOARD = 0xF010;
const SC_SIZE_LEFT = 0xF001;

function commandBuffer(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeInt32LE(value, 0);
  return buffer;
}

function pointBuffer(x, y) {
  const buffer = Buffer.alloc(8);
  buffer.writeInt16LE(x, 0);
  buffer.writeInt16LE(y, 2);
  return buffer;
}

function fixture({
  accentActive = true,
  maximized = false,
  dpi = 96,
  displayFrequency = 100,
  hwnd = 0x1234n,
  useNativeBindings = false
} = {}) {
  const win = new EventEmitter();
  const hooks = new Map();
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(hwnd);
  win.bounds = { x: 100, y: 100, width: 400, height: 600 };
  win.maximized = maximized;
  win.hookWindowMessage = (message, callback) => hooks.set(message, callback);
  win.getNativeWindowHandle = () => handle;
  win.isDestroyed = () => false;
  win.isMaximized = () => win.maximized;
  win.getBounds = () => ({ ...win.bounds });
  win.getMinimumSize = () => [240, 140];

  const native = {
    cursor: { x: 300, y: 110 },
    rect: { x: 100, y: 100, width: 400, height: 600, dpi },
    dpiForRect: () => dpi,
    calls: [],
    getCursorPos() { return { ...this.cursor }; },
    getWindowRect() { return { ...this.rect }; },
    setWindowPos(_hwnd, x, y, width, height) {
      this.calls.push(width === undefined ? ['move', x, y] : ['resize', x, y, width, height]);
      this.rect = {
        ...this.rect,
        x,
        y,
        width: width === undefined ? this.rect.width : width,
        height: height === undefined ? this.rect.height : height
      };
      win.bounds = { x, y, width: this.rect.width, height: this.rect.height };
      return true;
    },
    getDpiForRect(x, y, width, height) { return this.dpiForRect(x, y, width, height); }
  };

  const screen = {
    getCursorScreenPoint: () => ({ ...native.cursor }),
    getDisplayMatching: () => ({ displayFrequency }),
    getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1600, height: 1200 } })
  };
  let now = 1_000_000_000n;
  const state = { accentActive };
  const attached = attachWindowsAccentDragFollow(win, screen, () => state.accentActive, {
    platform: 'win32',
    release: '10.0.19045',
    native: useNativeBindings ? undefined : native,
    now: () => now
  });

  const press = (command, x, y) => {
    native.cursor = { x, y };
    hooks.get(WM_SYSCOMMAND)(commandBuffer(command), pointBuffer(x, y));
  };
  const willChange = (name, x, y, proposal = win.getBounds()) => {
    native.cursor = { x, y };
    let prevented = false;
    win.emit(name, { preventDefault: () => { prevented = true; } }, proposal);
    return prevented;
  };
  const exit = () => hooks.get(WM_EXITSIZEMOVE)(commandBuffer(0), pointBuffer(0, 0));
  const advance = ms => { now += BigInt(ms) * 1_000_000n; };
  return { win, hooks, native, attached, press, willChange, exit, advance, state };
}

test('Windows 10 1903 through pre-Windows-11 builds use live-cursor drag following', () => {
  assert.equal(supportsAccentDragFollow('10.0.18362'), true);
  assert.equal(supportsAccentDragFollow('10.0.19045'), true);
  assert.equal(supportsAccentDragFollow('10.0.20348'), true);
  assert.equal(supportsAccentDragFollow('10.0.17763'), false);
  assert.equal(supportsAccentDragFollow('10.0.22000'), false);
});

test('move following places the window from the live cursor and blocks native proposals', () => {
  const f = fixture();
  assert.equal(f.attached, true);
  f.press(SC_MOVE_CAPTION, 300, 110);

  assert.equal(f.willChange('will-move', 310, 115), true);
  assert.deepEqual(f.native.calls, [['move', 110, 105]]);

  f.advance(10);
  assert.equal(f.willChange('will-move', 400, 150), true);
  assert.deepEqual(f.native.calls.at(-1), ['move', 200, 140]);
});

test('two Accent windows can both use the lazy Win32 bindings', t => {
  const koffi = require('koffi');
  const placements = [];
  const functions = {
    GetCursorPos: point => Object.assign(point, { x: 310, y: 115 }),
    GetWindowRect: (_hwnd, rect) => Object.assign(rect, { left: 100, top: 100, right: 500, bottom: 700 }),
    GetDpiForWindow: () => 96,
    SetWindowPos: (hwnd, _insertAfter, x, y) => {
      placements.push([hwnd, x, y]);
      return true;
    },
    MonitorFromRect: () => 1,
    GetDpiForMonitor: (_monitor, _type, dpiX) => {
      dpiX[0] = 96;
      return 0;
    }
  };
  // Use Koffi's real type registry while standing in for the Win32 calls.
  t.mock.method(koffi, 'load', () => ({
    func: declaration => functions[declaration.match(/\b(\w+)\(/)[1]]
  }));

  for (const hwnd of [0x1234n, 0x5678n]) {
    const { press, willChange } = fixture({ hwnd, useNativeBindings: true });
    press(SC_MOVE_CAPTION, 300, 110);
    assert.equal(willChange('will-move', 310, 115), true, `drag is handled for HWND ${hwnd}`);
  }
  assert.deepEqual(placements, [[0x1234n, 110, 105], [0x5678n, 110, 105]]);
});

test('move following applies at most once per display frame', () => {
  const f = fixture();
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);

  for (let step = 2; step <= 9; step += 1) {
    f.advance(1);
    assert.equal(f.willChange('will-move', 300 + step, 110), true);
  }
  assert.equal(f.native.calls.length, 1);

  f.advance(2);
  f.willChange('will-move', 310, 110);
  assert.equal(f.native.calls.length, 2);
  assert.equal(f.native.rect.x, 110);
});

test('timer-quantized 60 Hz proposals are not skipped as early', () => {
  const f = fixture({ displayFrequency: 60 });
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);

  f.advance(16);
  f.willChange('will-move', 320, 110);
  assert.equal(f.native.calls.length, 2);
  assert.equal(f.native.rect.x, 120);
});

test('ending a drag between frames applies the live cursor position', () => {
  const f = fixture();
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);
  f.advance(1);
  f.willChange('will-move', 350, 110); // throttled

  f.exit();
  assert.equal(f.native.rect.x, 150);
});

test('ending a drag does not undo a snap already applied by Windows', () => {
  const f = fixture();
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);
  const callsBeforeSnap = f.native.calls.length;
  f.native.rect = { x: 0, y: 300, width: 800, height: 600, dpi: 96 };

  f.exit();
  assert.equal(f.native.calls.length, callsBeforeSnap);
  assert.deepEqual(f.native.rect, { x: 0, y: 300, width: 800, height: 600, dpi: 96 });
});

test('keyboard moves and inactive Accent mode stay with Windows', () => {
  const keyboard = fixture();
  keyboard.press(SC_MOVE_KEYBOARD, 0, 0);
  assert.equal(keyboard.willChange('will-move', 500, 500), false);
  assert.deepEqual(keyboard.native.calls, []);

  const inactive = fixture({ accentActive: false });
  inactive.press(SC_MOVE_CAPTION, 300, 110);
  assert.equal(inactive.willChange('will-move', 310, 115), false);
  assert.deepEqual(inactive.native.calls, []);
});

test('a maximized window first restores natively, then follows from the restored anchor', () => {
  const f = fixture({ maximized: true });
  f.win.bounds = { x: 0, y: 0, width: 1600, height: 1160 };
  f.native.rect = { x: 0, y: 0, width: 1600, height: 1160, dpi: 96 };
  f.press(SC_MOVE_CAPTION, 800, 10);

  const restored = { x: 400, y: 2, width: 400, height: 600 };
  assert.equal(f.willChange('will-move', 805, 12, restored), false);
  f.win.maximized = false;
  f.win.bounds = { ...restored };
  f.native.rect = { ...restored, dpi: 96 };

  f.advance(10);
  assert.equal(f.willChange('will-move', 805, 12), true);
  f.advance(10);
  f.willChange('will-move', 905, 62);
  assert.equal(f.native.rect.x, 500);
  assert.equal(f.native.rect.y, 52);
});

test('left-edge resizing keeps the right edge fixed and honors the minimum size', () => {
  const f = fixture();
  f.press(SC_SIZE_LEFT, 100, 400);

  assert.equal(f.willChange('will-resize', 150, 400), true);
  assert.deepEqual(f.native.calls.at(-1), ['resize', 150, 100, 350, 600]);

  f.advance(20);
  f.willChange('will-resize', 700, 400);
  assert.deepEqual(f.native.calls.at(-1), ['resize', 260, 100, 240, 600]);
});

test('a drag crossing to another DPI is handed back to Windows', () => {
  const f = fixture();
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);
  f.native.dpiForRect = () => 144;
  f.advance(10);

  assert.equal(f.willChange('will-move', 400, 110), false);
  assert.equal(f.native.calls.length, 1);
  assert.equal(f.willChange('will-move', 500, 110), false);
  assert.equal(f.native.calls.length, 1);
});
