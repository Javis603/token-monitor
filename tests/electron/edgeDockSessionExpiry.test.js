// @ts-check
'use strict';

const { createDockSessionExpiry } = require('../../src/electron/edgeDock/sessionExpiry.mts');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'main.js'), 'utf8');
const dock = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'edgeDock', 'dock.js'), 'utf8');

test('renderer group trackers use the epoch clock of their expiry timers', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'app.js'), 'utf8');
  const callSites = app.match(/createLiveTokenRateGroupTracker\(\{[^}]*\}/g) || [];
  assert.ok(callSites.length > 0, 'the renderer builds its group trackers through the shared factory');
  for (const site of callSites) assert.match(site, /now: \(\) => Date\.now\(\)/);
  // And the shared default stays monotonic, which is what makes the explicit clock a
  // real choice at each call site rather than a no-op.
  const shared = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'tokenRatePresentation.js'), 'utf8');
  assert.match(shared, /function defaultNow\(\) \{/);
  assert.match(shared, /performance\.now\(\)/);
});

test('a stale session expiry never shortens the renderer self-repair wait to its floor', () => {
  // The renderer's sessions-expiry read, which is what both surfaces' waits are built
  // from now that the card's period and the rail's expiry are separate concerns.
  const rendererScheduler = dock.slice(dock.indexOf('function sessionsExpiryDelayMs('), dock.indexOf('function repaintSelf('));
  assert.match(rendererScheduler, /const now = Date\.now\(\);/);
  assert.match(rendererScheduler, /if \(expiresAt > now &&/);
  // The floor is a lower bound on a real wait, not a period to poll at.
  assert.match(rendererScheduler, /Math\.max\(SELF_REPAINT_FLOOR_MS, soonest - Date\.now\(\) \+ 50\)/);
});

/** @param {number} runningExpiresAt */
function sessions(runningExpiresAt) {
  return [{ metric: 'sessions', runningExpiresAt }];
}

test('unchanged deadlines keep one timer even when both surfaces refresh near expiry', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const repaint = t.mock.fn();
  const dockSessionExpiry = createDockSessionExpiry(repaint);
  const arm = t.mock.method(global, 'setTimeout');
  const setCells = t.mock.fn();
  const pushNotchCells = t.mock.fn(() => sessions(12000));
  const start = main.indexOf('function updateEdgeDockCells(');
  const update = vm.runInNewContext(main.slice(start, main.indexOf('\n}', start) + 2) + '\nupdateEdgeDockCells', {
    Date, dockSessionExpiry, edgeDockController: { isRunning: () => true, setCells },
    notchController: { isRunning: () => true }, createDockProjection: () => ({ buildCells: () => sessions(11000) }), pushNotchCells,
    edgeDockHasCurrentManualStats: () => false, latestStatsMatchCurrentSource: () => false, updateDesktopLiveRate() {}
  });
  for (let i = 0; i < 100; i++) {
    update({});
    t.mock.timers.tick(100);
  }
  assert.equal(setCells.mock.callCount(), 100);
  assert.equal(pushNotchCells.mock.callCount(), 100);
  assert.equal(arm.mock.callCount(), 1);
  assert.equal(repaint.mock.callCount(), 0);
  t.mock.timers.tick(50);
  assert.equal(repaint.mock.callCount(), 1);
});

test('Notch-only changes can move or remove its deadline without losing the dock deadline', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const repaint = t.mock.fn();
  const expiry = createDockSessionExpiry(repaint);
  expiry.schedule(Date.now(), { dock: sessions(5000), notch: sessions(8000) });
  expiry.schedule(Date.now(), { notch: sessions(3000) });
  t.mock.timers.tick(1000);
  expiry.schedule(Date.now(), { notch: null });
  t.mock.timers.tick(3049);
  assert.equal(repaint.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(repaint.mock.callCount(), 1);
  t.mock.timers.tick(10000);
  assert.equal(repaint.mock.callCount(), 1);
});

test('ignore stale cells, but repaint once for a session that expires during projection', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const repaint = t.mock.fn();
  const expiry = createDockSessionExpiry(repaint);
  const cells = [...sessions(1000), { metric: 'today', runningExpiresAt: 2000 }, ...sessions(1200)];
  t.mock.timers.tick(500);
  expiry.schedule(1000, { notch: cells });
  t.mock.timers.tick(999);
  assert.equal(repaint.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(repaint.mock.callCount(), 1);
  expiry.schedule(Date.now(), { dock: cells });
  t.mock.timers.tick(10000);
  assert.equal(repaint.mock.callCount(), 1);
});

test('stopping, restarting and changing the active session never leave a stale timer', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const repaint = t.mock.fn();
  const expiry = createDockSessionExpiry(repaint);
  expiry.schedule(Date.now(), { dock: sessions(3000), notch: sessions(4000) });
  expiry.cancel();
  t.mock.timers.tick(2050);
  assert.equal(repaint.mock.callCount(), 0);
  expiry.schedule(Date.now(), { notch: sessions(7000) });
  expiry.schedule(Date.now(), { dock: sessions(5000) });
  t.mock.timers.tick(2000);
  assert.equal(repaint.mock.callCount(), 1);
  expiry.schedule(Date.now(), { notch: sessions(7000) });
  t.mock.timers.tick(2000);
  assert.equal(repaint.mock.callCount(), 2);
});

test('settings seed both surfaces before scheduling, then disabling both cancels the wake', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const repaint = t.mock.fn();
  const dockSessionExpiry = createDockSessionExpiry(repaint);
  let enabled = true, running = false;
  const cells = sessions(3000);
  const controller = {
    isRunning: () => running,
    setAppearance() {},
    /** @param {unknown} value */
    setCells(value) { assert.equal(value, cells); assert.equal(running, false); },
    sync() { running = true; },
    stop() { running = false; }
  };
  const context = {
    Date, settings: {}, screenUiSuspended: false, dockSessionExpiry,
    edgeDockController: controller, ensureEdgeDockController: () => controller,
    edgeDockStats: () => ({}), electronPresentationStats: () => ({}),
    canUseEdgeDock: () => enabled, canUseNotch: () => enabled, createDockProjection: () => ({ buildCells: () => cells }),
    syncNotch: () => enabled ? sessions(5000) : null,
    edgeDockHasCurrentManualStats: () => false, latestStatsMatchCurrentSource: () => true,
    updateDesktopLiveRate() {}, edgeDockAppearance() {}, scheduleEdgeDockPeriodRollover() {},
    syncPluginQuotaSurfaceDemand() {}
  };
  const start = main.indexOf('function syncDockSurfaces(');
  const sync = vm.runInNewContext(main.slice(start, main.indexOf('\n}', start) + 2) + '\nsyncDockSurfaces', context);
  sync();
  t.mock.timers.tick(2050);
  assert.equal(repaint.mock.callCount(), 1);
  cells[0].runningExpiresAt = 6000;
  running = false;
  sync();
  enabled = false;
  sync();
  t.mock.timers.tick(5000);
  assert.equal(repaint.mock.callCount(), 1);
});
