'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const {
  attachWindowsAccentDragFollow,
  supportsAccentDragFollow
} = require('../../src/electron/windowsAccentDragFollow');

const WM_SYSCOMMAND = 0x0112;
const WM_TIMER = 0x0113;
const WM_EXITSIZEMOVE = 0x0232;
const SC_MOVE_CAPTION = 0xF012;
const SC_MOVE_KEYBOARD = 0xF010;
const SC_SIZE_LEFT = 0xF001;
const SC_SIZE_TOP_LEFT = 0xF004;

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
  snapped = false,
  dpi = 96,
  maximumSize = [0, 0],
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
  win.snapped = snapped;
  win.hookWindowMessage = (message, callback) => hooks.set(message, callback);
  win.getNativeWindowHandle = () => handle;
  win.isDestroyed = () => false;
  win.isMaximized = () => win.maximized;
  win.isSnapped = () => win.snapped;
  win.getBounds = () => ({ ...win.bounds });
  win.getMinimumSize = () => [240, 140];
  win.getMaximumSize = () => maximumSize;

  const native = {
    cursor: { x: 300, y: 110 },
    rect: { x: 100, y: 100, width: 400, height: 600, dpi },
    dpiForRect: () => dpi,
    calls: [],
    timer: null,
    setTimer(_hwnd, id, delay) {
      this.timer = { id, delay };
      return true;
    },
    killTimer() { this.timer = null; },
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
  const fireTimer = (id = native.timer?.id ?? 0) => hooks.get(WM_TIMER)?.(commandBuffer(id), pointBuffer(0, 0));
  const advance = ms => { now += BigInt(ms) * 1_000_000n; };
  return { win, hooks, native, screen, attached, press, willChange, exit, advance, fireTimer, state };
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

test('moving between same-DPI displays follows the refresh rate of the current display', () => {
  const f = fixture({ displayFrequency: 240 });
  f.screen.getDisplayMatching = ({ x }) => ({ displayFrequency: x >= 200 ? 60 : 240 });
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);
  f.advance(4);
  f.willChange('will-move', 400, 110);
  assert.equal(f.native.rect.x, 200);

  f.advance(4);
  assert.equal(f.willChange('will-move', 420, 110), true);
  assert.equal(f.native.rect.x, 200);

  f.advance(12);
  f.willChange('will-move', 420, 110);
  assert.equal(f.native.rect.x, 220);

  f.advance(16);
  f.willChange('will-move', 350, 110);
  f.advance(4);
  f.willChange('will-move', 360, 110);
  assert.equal(f.native.rect.x, 160);
});

test('ending a drag between frames applies the live cursor position', () => {
  const f = fixture();
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);
  f.advance(1);
  f.willChange('will-move', 350, 110); // throttled

  const pending = f.native.timer;
  f.exit();
  assert.equal(f.native.rect.x, 150);
  assert.equal(f.native.timer, null);
  if (pending) f.fireTimer(pending.id);
  assert.equal(f.native.calls.length, 2);
});

test('240 Hz movement follows its frame cadence and a pause catches up after the Win32 timer floor', () => {
  const f = fixture({ displayFrequency: 240 });
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);
  for (let offset = 2; offset <= 4; offset += 1) {
    f.advance(1);
    f.willChange('will-move', 300 + offset, 110);
  }
  assert.deepEqual(f.native.calls, [['move', 101, 100]]);

  f.advance(1);
  f.willChange('will-move', 305, 110);
  assert.deepEqual(f.native.calls, [['move', 101, 100], ['move', 105, 100]]);
  assert.equal(f.native.timer, null);

  f.advance(1);
  assert.equal(f.willChange('will-move', 350, 110), true);
  assert.equal(f.native.rect.x, 105);
  assert.equal(f.native.timer?.delay, 4);

  // SetTimer raises requests below USER_TIMER_MINIMUM to 10 ms.
  f.advance(Math.max(f.native.timer.delay, 10));
  f.fireTimer();
  assert.equal(f.native.rect.x, 150);
  assert.equal(f.native.timer, null);
});

test('a failed catch-up timer returns the pending proposal and the rest of the drag to Windows', () => {
  const f = fixture();
  f.native.setTimer = () => false;
  f.press(SC_MOVE_CAPTION, 300, 110);
  assert.equal(f.willChange('will-move', 301, 110), true);

  f.advance(1);
  assert.equal(f.willChange('will-move', 350, 110), false);
  f.advance(20);
  assert.equal(f.willChange('will-move', 360, 110), false);
  f.exit();
  assert.deepEqual(f.native.calls, [['move', 101, 100]]);
});

test('a failed placement lets the current and subsequent proposals run natively', () => {
  const f = fixture();
  let attempts = 0;
  f.native.setWindowPos = () => {
    attempts += 1;
    return false;
  };
  f.press(SC_MOVE_CAPTION, 300, 110);
  assert.equal(f.willChange('will-move', 320, 110), false);
  f.advance(20);
  assert.equal(f.willChange('will-move', 360, 110), false);
  f.exit();
  assert.equal(attempts, 1);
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

test('a snapped window restores natively even when its size changes by only a few pixels', () => {
  const f = fixture({ snapped: true });
  f.win.bounds = { x: 0, y: 0, width: 960, height: 1040 };
  f.native.rect = { ...f.win.bounds, dpi: 96 };
  f.press(SC_MOVE_CAPTION, 500, 10);
  assert.equal(f.willChange('will-move', 501, 10), false);

  const restored = { x: 20, y: 10, width: 950, height: 1020 };
  assert.equal(f.willChange('will-move', 520, 12, restored), false);
  f.win.snapped = false;
  f.win.bounds = restored;
  f.native.rect = { ...restored, dpi: 96 };

  assert.equal(f.willChange('will-move', 520, 12), true);
  f.advance(10);
  assert.equal(f.willChange('will-move', 580, 22), true);
  assert.deepEqual(f.native.rect, { x: 80, y: 20, width: 950, height: 1020, dpi: 96 });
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

test('top-left resizing keeps both opposite edges fixed at the scaled maximum size', () => {
  const f = fixture({ dpi: 144, maximumSize: [400, 600] });
  f.press(SC_SIZE_TOP_LEFT, 100, 100);
  assert.equal(f.willChange('will-resize', -300, -400), true);
  assert.deepEqual(f.native.calls, [['resize', -100, -200, 600, 900]]);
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

test('a DPI crossing on the last within-frame proposal reaches Windows before release', () => {
  const f = fixture();
  f.press(SC_MOVE_CAPTION, 300, 110);
  f.willChange('will-move', 301, 110);
  f.advance(1);
  assert.equal(f.willChange('will-move', 350, 110), true);
  f.native.dpiForRect = x => x >= 200 ? 144 : 96;
  f.advance(1);
  assert.equal(f.willChange('will-move', 400, 110), false);
  assert.equal(f.native.timer, null);
  f.exit();
  assert.deepEqual(f.native.calls, [['move', 101, 100]]);
});
