'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { popoverBounds } = require('../../src/electron/tray');
const { keepIntendedSize } = require('../../src/electron/windowState');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const section = (first, next) => main.slice(main.indexOf(first), main.indexOf(next, main.indexOf(first)));

// Electron's DIP -> pixel -> DIP conversions both return the enclosing rectangle.
function enclosing(rect, factor) {
  const x = Math.floor(rect.x * factor);
  const y = Math.floor(rect.y * factor);
  return {
    x, y,
    width: Math.ceil((rect.x + rect.width) * factor) - x,
    height: Math.ceil((rect.y + rect.height) * factor) - y
  };
}

function fixture(scale, windowBounds) {
  const display = {
    bounds: { x: 0, y: 0, width: 1463, height: 914 },
    workArea: { x: 0, y: 0, width: 1463, height: 866 }
  };
  const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => display };
  const tray = { getBounds: () => ({ x: 1201, y: 875, width: 24, height: 24 }) };
  let timer = null;
  let pixels = null;
  const settings = { trayMode: true, windowBounds };
  const context = vm.createContext({
    settings, tray, keepIntendedSize,
    popoverBounds: (icon, width, height, options) => popoverBounds(icon, width, height, { ...options, screen, platform: 'win32' }),
    restoredBounds: (saved) => (Number.isFinite(saved?.width) ? { width: saved.width, height: saved.height } : null),
    DEFAULT_WINDOW: { width: 340, height: 650 },
    shouldPersistWindowBounds: () => true, stopPersistBoundsTimer() { timer = null; }, persistBoundsTimer: null,
    floatingBubbleState: {}, suppressNextBlurHide: false, recentPopoverBlur: null,
    cancelMainWindowHibernate() {}, applyMacActivationPolicy() {}, applyMacSpaceBehavior() {},
    applyWindowSettings() {}, scheduleMainWindowShowSync() {}, saveSettings() {},
    setTimeout(fn, delay) { if (delay === 400) timer = fn; return 1; },
    mainWindow: {
      isDestroyed: () => false,
      show() {},
      getBounds: () => enclosing(pixels, 1 / scale),
      setBounds(bounds) { pixels = enclosing(bounds, scale); context.persistBoundsSoon(); }
    }
  });
  vm.runInContext([
    section('function persistBoundsSoon()', 'function applyZoomFactor('),
    section('function revealPopover(', 'function hidePopover()')
  ].join('\n'), context);
  const win = context.mainWindow;
  // A new window is centered through its own rounded getBounds().
  for (const [x, y] of [[0, 0], [561, 107]]) {
    const { width, height } = pixels ? win.getBounds() : { width: 340, height: 650, ...windowBounds };
    win.setBounds({ x, y, width, height });
  }
  return {
    settings,
    size: () => { const { width, height } = win.getBounds(); return { width, height }; },
    open: () => context.revealPopover(null, false),
    resize: (size) => win.setBounds({ ...win.getBounds(), ...size }),
    settle: () => timer?.()
  };
}

for (const scale of [1, 1.25, 1.5, 1.75, 2.25]) {
  for (const saved of [undefined, { width: 361, height: 707 }]) {
    test(`reopening the tray popover keeps its ${saved ? 'saved' : 'default'} size at ${scale * 100}% scaling`, () => {
      const f = fixture(scale, saved);
      const expected = saved || { width: 340, height: 650 };
      for (let i = 0; i < 40; i++) {
        f.open();
        f.settle();
        const { width, height } = f.size();
        assert.ok(width - expected.width >= 0 && width - expected.width <= 2, `open ${i + 1}: width ${width}`);
        assert.ok(height - expected.height >= 0 && height - expected.height <= 2, `open ${i + 1}: height ${height}`);
      }
      if (saved) assert.deepEqual({ ...f.settings.windowBounds }, saved);
    });
  }
}

test('rebuilding the popover window does not grow its saved size', () => {
  for (const scale of [1, 1.25, 1.5, 1.75, 2.25]) {
    for (let width = 300; width < 420; width++) {
      const saved = { width, height: width + 310 };
      const f = fixture(scale, saved);
      f.settle();
      f.open();
      f.settle();
      assert.deepEqual({ ...f.settings.windowBounds }, saved, `${width} at ${scale * 100}%`);
    }
  }
});

test('a manual popover resize becomes the size used by later opens', () => {
  const f = fixture(1.75, { width: 340, height: 650 });
  f.open();
  f.settle();
  f.resize({ width: 420 });
  f.settle();
  const { width, height } = f.settings.windowBounds;
  assert.ok(width >= 420 && width <= 422);
  assert.equal(height, 650, 'an axis the user left alone keeps its saved size');
  for (let i = 0; i < 40; i++) { f.open(); f.settle(); }
  assert.deepEqual({ ...f.settings.windowBounds }, { width, height });
});

test('reopening before a manual resize is saved keeps the new size', () => {
  const f = fixture(1.75, { width: 340, height: 650 });
  f.open();
  f.settle();
  f.resize({ width: 420, height: 700 });
  f.open();
  f.settle();
  assert.ok(f.settings.windowBounds.width >= 420);
  assert.ok(f.settings.windowBounds.height >= 700);
});
