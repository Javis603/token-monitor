'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { floatingBubbleCollapsePlan, floatingBubbleLayoutBounds, expandedFloatingBubbleBounds } = require('../../src/electron/floatingBubble.mts');
const windowState = require('../../src/electron/windowState');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const section = (first, next) => main.slice(main.indexOf(first), main.indexOf(next, main.indexOf(first)));
const plain = (value) => JSON.parse(JSON.stringify(value));

const SCALES = [1, 1.25, 1.5, 1.75, 2, 2.25];
const workArea = { x: 0, y: 0, width: 1646, height: 981 };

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

function fakeWindow(scale, bounds, changed = () => {}) {
  let pixels = enclosing(bounds, scale);
  return {
    isDestroyed: () => false, isMinimized: () => false, isMaximized: () => false,
    getBounds: () => enclosing(pixels, 1 / scale),
    setBounds(next) { pixels = enclosing({ ...this.getBounds(), ...next }, scale); changed(); }
  };
}

function fixture(scale, settings) {
  let save = null;
  const context = vm.createContext({
    ...windowState, floatingBubbleCollapsePlan, floatingBubbleLayoutBounds, expandedFloatingBubbleBounds,
    settings: { floatingBubbleEnabled: true, floatingBubbleTrigger: 'click', ...settings },
    process: { platform: 'win32' }, saveSettings() {}, canPositionWindow: () => true, isBoundsOnScreen: () => true,
    DEFAULT_DASHBOARD_WINDOW: { width: 1180, height: 760 }, DASHBOARD_WINDOW_LIMITS: { minWidth: 720, minHeight: 520 },
    screen: { getPrimaryDisplay: () => ({ workArea }) }, displayForBounds: () => ({ workArea, bounds: workArea }),
    collapsedAreaForDisplay: () => workArea, collapsedMargin: () => 0,
    stopFloatingBubbleAutoCollapseTimer() {}, stopPersistBoundsTimer() { save = null; }, persistBoundsTimer: null, updateBubblePosition() {},
    applyNativeMaterial: () => false,
    floatingBubbleState: { collapsed: false, contentSize: { width: 34, height: 34 } },
    mainWindowChrome: { collapsedFloatingBubble: false },
    dashboardWindow: null, dashboardWindowReady: true, pendingDashboardWindowBounds: null, dashboardMaximize: null,
    setTimeout(callback, delay) { if (delay === 400) save = callback; },
    replaceMainWindow(bounds, { collapsedFloatingBubble }) {
      context.mainWindowChrome = { collapsedFloatingBubble };
      open(bounds);
      return { then() { context.floatingBubbleState.pendingExpansion = null; } };
    }
  });
  function open(bounds) {
    context.mainWindow = fakeWindow(scale, bounds, () => context.persistBoundsSoon());
    context.mainWindow.setBounds(bounds);
  }
  vm.runInContext([
    section('const DEFAULT_WINDOW =', 'const DEFAULT_DASHBOARD_WINDOW'),
    section('function restoredBounds(', 'let persistBoundsTimer'),
    section('function persistWindowBounds(', 'function scheduleFloatingBubbleAutoCollapse('),
    section('function persistBoundsSoon()', 'function applyZoomFactor('),
    section('function persistDashboardWindowBounds(', 'function createDashboardWindow(')
  ].join('\n'), context);
  return { context, open, settle: () => { const run = save; save = null; run?.(); } };
}

const saved = () => ({ x: 653, y: 165, width: 341, height: 653 });
const size = ({ width, height }) => ({ width, height });

for (const scale of SCALES) {
  test(`collapsing to the bubble and back keeps the widget's size at ${scale * 100}% scaling`, () => {
    const f = fixture(scale, { windowBounds: saved() });
    f.open(saved());
    f.settle();
    for (let i = 0; i < 40; i++) {
      f.context.floatingBubbleState.suppressNextCollapse = false;
      assert.equal(f.context.maybeCollapseFloatingBubble(f.context.mainWindow.getBounds()), true);
      f.settle();
      assert.equal(f.context.expandFloatingBubble(), true);
      f.settle();
      assert.deepEqual(plain(size(f.context.settings.windowBounds)), size(saved()), `cycle ${i + 1}`);
    }
  });

  test(`restarting keeps the widget's size at ${scale * 100}% scaling`, () => {
    const f = fixture(scale, { windowBounds: saved() });
    for (let i = 0; i < 40; i++) {
      f.open(f.context.restoredBounds(f.context.settings.windowBounds));
      f.settle();
      assert.deepEqual(plain(size(f.context.settings.windowBounds)), size(saved()), `restart ${i + 1}`);
    }
  });

  test(`reopening the Dashboard keeps its size at ${scale * 100}% scaling`, () => {
    const f = fixture(scale, { dashboardWindowBounds: null });
    for (let i = 0; i < 40; i++) {
      f.context.dashboardWindow = fakeWindow(scale, { x: 201, y: 91, ...f.context.restoredDashboardBounds() });
      f.context.persistDashboardWindowBounds(f.context.dashboardWindow);
      assert.deepEqual(plain(size(f.context.settings.dashboardWindowBounds)), { width: 1180, height: 760 }, `open ${i + 1}`);
    }
  });
}

test('a resize by hand is kept, also when the bubble collapses before it was saved', () => {
  const f = fixture(1.75, { windowBounds: saved() });
  f.open(saved());
  f.settle();
  f.context.mainWindow.setBounds({ width: 420, height: 700 });
  f.context.maybeCollapseFloatingBubble(f.context.mainWindow.getBounds());
  const kept = plain(size(f.context.settings.windowBounds));
  assert.ok(kept.width >= 420 && kept.width <= 422 && kept.height >= 700 && kept.height <= 702, JSON.stringify(kept));

  f.context.dashboardWindow = fakeWindow(1.75, { x: 201, y: 91, width: 900, height: 600 });
  f.context.persistDashboardWindowBounds(f.context.dashboardWindow);
  assert.ok(f.context.settings.dashboardWindowBounds.width <= 902);
});
