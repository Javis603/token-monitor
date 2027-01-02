'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { normalizeViewPatch, readViewPreferences } = require('../../src/electron/settings/viewPreferences.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const rootDir = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(rootDir, ...p), 'utf8');
const { usageConfigFromSettings } = require('../../src/electron/runtimeConfig');
const windowControls = require('../../src/electron/dashboard/windowControls.mts');
const sessionRowsApi = require('../../src/electron/renderer/sessionRows');

function dashboardFunction(name, endMarker, context) {
  const source = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}(`);
  const body = source.slice(start, source.indexOf(endMarker));
  return new vm.Script(`${body}\n${name};`).runInNewContext(context);
}

test('the Dashboard shows macOS window buttons centred in the zoomed header', () => {
  const settings = { zoomFactor: 1 };
  const mac = dashboardWindowFixture('darwin', settings);
  const win = mac.open();
  assert.equal(win.options.titleBarStyle, 'hidden');
  assert.equal(win.inactiveAppearance, true);
  assert.equal(win.options.titleBarOverlay, true);
  assert.deepEqual(win.options.trafficLightPosition, { x: 16, y: 17 });
  mac.context.applyZoomFactor(win, 1.5);
  assert.deepEqual(win.buttonPosition, { x: 16, y: 29 });

  for (const platform of ['win32', 'linux']) {
    const fixture = dashboardWindowFixture(platform, settings);
    const other = fixture.open();
    assert.equal(other.options.frame, false);
    assert.equal(other.options.titleBarStyle, undefined);
    fixture.context.applyZoomFactor(other, 1.5);
    assert.equal(other.buttonPosition, undefined);
  }
});

function dashboardWindowFixture(platform = 'win32', settings = {}) {
  const windows = [];
  const backdrops = new Map();
  const handlers = new Map();
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
  const boundsTimers = new Map();
  const liveRateSends = [];
  const pluginVisibility = [];
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      const { x = 40, y = 50, width, height } = options;
      this.bounds = { x, y, width, height };
      this.calls = [];
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.reload = () => this.calls.push('reload');
      this.webContents.isDestroyed = () => this.isDestroyed();
      this.webContents.isLoading = () => this.loading === true;
      this.webContents.setZoomFactor = value => { this.zoomFactor = value; this.calls.push(['zoom', value]); };
      this.webContents.id = windows.length + 1;
      this.webContents.mainFrame = {};
      this.webContents.draft = { tab: 'activity', range: 'month' };
      this.webContents.send = (channel, readings) => {
        this.sent.push(channel);
        if (channel === 'dashboard:liveRates') liveRateSends.push({ readings, visible: this.isVisible() });
      };
      windows.push(this);
    }
    isDestroyed() { return this.destroyed === true; }
    isVisible() { return this.visible === true; }
    isMinimized() { return this.minimized === true; }
    // Electron also calls a transparent window maximized while it equals the work area.
    isMaximized() {
      const area = displays[0].workArea;
      return this.zoomed === true || Object.keys(area).every(key => this.bounds[key] === area[key]);
    }
    isMaximizable() { return true; }
    isResizable() { return this.resizable !== false; }
    zoom(zoomed) {
      const before = this.bounds;
      const { x, y, width, height } = displays[0].workArea;
      this.bounds = zoomed ? { x: x - 7, y: y - 7, width: width + 14, height: height + 14 } : this.unzoomed;
      this.unzoomed = before;
      this.zoomed = zoomed;
      for (const event of ['resize', 'move', zoomed ? 'maximize' : 'unmaximize']) this.emit(event);
    }
    unmaximize() { this.zoom(false); }
    getNormalBounds() { return { x: 0, y: 0, width: 0, height: 0 }; }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) {
      Object.assign(this.bounds, bounds);
      this.calls.push('bounds');
      if (!this.scale) return;
      // Windows at a fractional scale: whole pixels plus one, read back as the enclosing DIPs.
      for (const [origin, length] of [['x', 'width'], ['y', 'height']]) {
        const start = Math.floor(this.bounds[origin] * this.scale);
        const end = start + Math.floor(this.bounds[length] * this.scale) + 1;
        this.bounds[origin] = Math.round(start / this.scale);
        this.bounds[length] = Math.ceil(end / this.scale) - Math.floor(start / this.scale);
      }
      this.emit('resize');
      this.emit('move');
    }
    setMinimumSize() {}
    getPosition() { return [this.bounds.x, this.bounds.y]; }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }); }
    hide() { this.visible = false; this.calls.push('hide'); }
    show() {
      const wasVisible = this.isVisible();
      this.visible = true;
      if (this.shiftOnShow) this.bounds.x += 80;
      this.calls.push('show');
      if (!wasVisible) this.emit('show');
    }
    focus() { this.calls.push('focus'); }
    setBackgroundColor(color) { this.calls.push(['background', color]); }
    setWindowButtonPosition(position) { this.buttonPosition = position; }
    restore() {
      this.minimized = false;
      this.calls.push('restore');
      this.emit('restore');
    }
    setAlwaysOnTop(value) { this.alwaysOnTop = value; }
    setMovable(value) { this.movable = value; }
    setResizable(value) { this.resizable = value; }
    loadFile(file, options) { this.loadedFile = file; this.loadedQuery = options?.query; this.calls.push('load'); return Promise.resolve(); }
    close() { this.emit('close'); this.destroy(); }
    destroy() { this.destroyed = true; this.emit('closed'); }
    static fromWebContents(sender) { return windows.find(win => win.webContents === sender); }
  }
  const clampZoom = value => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 1;
    return Math.min(1.6, Math.max(0.7, Number(n.toFixed(2))));
  };
  const shortcutCalls = [];
  const context = vm.createContext({
    dashboardWindow: null, dashboardWindowReady: false, mainWindow: null, lastRendererStatsFingerprint: null,
    idleHeapCollector: null, latestStats: null,
    rendererSnapshots: require('../../src/electron/statsPublisher').createRendererSnapshots({ source: () => 1 }),
    pendingDashboardWindowBounds: null, dashboardMaximize: null,
    previewZoomFactor: null,
    clampZoom,
    handleZoomShortcut(event, input, sourceWindow) { shortcutCalls.push([event, input, sourceWindow]); },
    BrowserWindow: Window, process: { platform }, path, __dirname: path.join(rootDir, 'src', 'electron'),
    screen: Object.assign(new EventEmitter(), {
      getDisplayMatching: ({ x }) => displays.findLast(({ workArea }) => x >= workArea.x) || displays[0],
      getPrimaryDisplay: () => displays[0]
    }),
    canPositionWindow: () => true,
    keepIntendedSize: require('../../src/electron/windowState').keepIntendedSize,
    createDashboardMaximize: require('../../src/electron/dashboard/windowsMaximize.mts').createDashboardMaximize,
    normalWindowBounds: require('../../src/electron/windowState').normalWindowBounds,
    saveSettings() {},
    updateDesktopLiveRate() {}, dashboardLiveRates: { all: null, devices: {} }, dashboardLiveRatesSent: null,
    appWindowIcon: () => ({}), applyWindowsChrome() {}, suppressLinuxSystemContextMenu() {},
    syncWindowsBackdrop(win, { enabled, mode = 'acrylic' }) {
      if (platform === 'win32' && win) backdrops.set(win, enabled ? mode : 'transparent');
    },
    windowsAppliedBackdrop: win => backdrops.get(win) || 'transparent',
    windowsBackdropFallback: () => false,
    nativeBlurEnabled: (source = settings) => source.systemGlass !== false,
    ...require('../../src/electron/windowPresentation.mts'),
    dashboardWindowControlOptions: zoom => windowControls.dashboardWindowControlOptions(zoom, platform),
    syncDashboardWindowControls: (win, zoom) => windowControls.syncDashboardWindowControls(win, zoom, platform),
    keepInactiveAppearance: win => { win.inactiveAppearance = true; },
    ...require('../../src/electron/deferredWindowSend'),
    attachNativeMaterialVisibility() {}, syncNativeMaterialVisibility() {},
    normalizeDashboardBackdrop: require('../../src/electron/settings/dashboard.mts').normalizeDashboardBackdrop,
    isLiquidGlassBackdrop: require('../../src/electron/macBackdropMode').isLiquidGlassBackdrop,
    liquidGlassStyle: require('../../src/electron/macBackdropMode').liquidGlassStyle,
    liquidGlassTint: require('../../src/electron/macBackdropMode').liquidGlassTint,
    nativeTheme: {}, floatingBubbleState: {},
    ...require('../../src/electron/renderer/themePresets'),
    pluginRuntime: { refreshWindowVisibility: win => pluginVisibility.push(win.isVisible() && !win.isMinimized()) },
    limitsHistoryController: null, settings,
    shouldQuitOnWindowClosed: require('../../src/electron/windowLifecycle').shouldQuitOnWindowClosed,
    isAllowedExternalUrl: () => false, console: { log() {} },
    ipcMain: { on: (name, handler) => handlers.set(name, handler) }
  });
  const main = read('src', 'electron', 'main.js');
  vm.runInContext(main.slice(main.indexOf('const DEFAULT_WINDOW ='), main.indexOf('const HUB_MODE_VALUES ='))
    + main.slice(main.indexOf('function isBoundsOnScreen('), main.indexOf('let persistBoundsTimer'))
    + main.slice(main.indexOf('function displayForBounds('), main.indexOf('function displayForPoint('))
    + main.slice(main.indexOf('function persistWindowBounds('), main.indexOf('function collapseFloatingBubble(')), context);
  vm.runInContext(main.slice(main.indexOf('function applyZoomFactor('), main.indexOf('function setZoomFactor(')), context);
  vm.runInContext(main.slice(main.indexOf('function dashboardMaterialSettings('), main.indexOf('function withHistoryPreview(')), context);
  vm.runInContext(main.slice(main.indexOf('function canOutliveMainWindow('), main.indexOf('function trimHibernatedRenderer('))
    + main.slice(main.indexOf('function releaseRendererSnapshots('), main.indexOf('function hibernateMainWindow('))
    + main.slice(main.indexOf('function dashboardStatsPushWanted()'), main.indexOf('function statsHistoryRevision('))
    + main.slice(main.indexOf('function sendDesktopLiveRatesToDashboard()'), main.indexOf('function updateDesktopLiveRate('))
    + main.slice(main.indexOf('function discardFailedDashboardWindow('), main.indexOf('async function getDashboardHistory(')), context);
  vm.runInContext(main.slice(main.indexOf("ipcMain.on('dashboard:ready'"), main.indexOf("ipcMain.on('dashboard:close'")), context);
  const app = new EventEmitter();
  let quits = 0;
  app.quit = () => { quits += 1; };
  const immediates = [];
  Object.assign(context, {
    app, quitRequested: false, mainWindowHibernated: false,
    edgeDockController: null, notchController: null,
    BaseWindow: { getAllWindows: () => windows.filter(win => !win.isDestroyed()) },
    setTimeout(fn, delay) { const id = Symbol(); boundsTimers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { boundsTimers.delete(id); },
    setImmediate(fn) { immediates.push(fn); }
  });
  vm.runInContext(main.slice(main.indexOf('const rendererCrashReloadAt ='), main.indexOf('// Every quit route')), context);
  return {
    context, windows, backdrops, displays, liveRateSends, pluginVisibility, shortcutCalls, open: (options) => context.createDashboardWindow(options),
    quits() {
      for (const fn of immediates.splice(0)) fn();
      return quits;
    },
    setLiveRate(speed) { context.dashboardLiveRates = { all: { sample: { speed }, history: [] }, devices: {} }; },
    applyNativeMaterial: () => context.applyNativeMaterial(),
    applyWindowBehavior: win => context.applyDashboardWindowBehavior(win),
    materialOptions: () => context.nativeMaterialOptions(settings, true),
    ready: win => handlers.get('dashboard:ready')({ sender: win.webContents }),
    toggleMaximized: (win, frame = win.webContents.mainFrame) =>
      handlers.get('dashboard:toggleMaximized')({ sender: win.webContents, senderFrame: frame }),
    runTimers(delay) {
      for (const [id, timer] of boundsTimers) {
        if (timer.delay !== delay) continue;
        boundsTimers.delete(id);
        timer.fn();
      }
    },
    crash(win) {
      const details = { reason: 'crashed' };
      win.webContents.emit('render-process-gone', {}, details);
      app.emit('render-process-gone', {}, win.webContents, details);
      for (const [id, { fn }] of boundsTimers) {
        boundsTimers.delete(id);
        fn();
      }
    }
  };
}

test('Dashboard only retires the shared snapshot history when it closes as the last reader', () => {
  const { open, context } = dashboardWindowFixture('darwin');
  const stats = { periods: {} };
  const { id } = context.rendererSnapshots.stamp(stats, {}).snapshot;
  context.mainWindow = { isDestroyed: () => false };
  open().close();
  assert.equal(context.rendererSnapshots.get(id, 1), stats);
  context.mainWindow = null;
  const last = open();
  last.hide();
  assert.equal(context.rendererSnapshots.get(id, 1), stats);
  last.close();
  assert.equal(context.rendererSnapshots.get(id, 1), null);
});

test('Dashboard closing as the last real window quits when only auxiliary surfaces remain', () => {
  const dock = { isDestroyed: () => false, kind: 'dock' };
  const f = dashboardWindowFixture('win32');
  f.context.edgeDockController = { owns: win => win === dock };
  f.context.BaseWindow = { getAllWindows: () => [dock, ...f.windows.filter(win => !win.isDestroyed())] };
  f.open().close();
  assert.equal(f.quits(), 1);
});

test('Dashboard closing keeps the app alive when main exists, is hibernated, or on macOS', () => {
  const dock = { isDestroyed: () => false, kind: 'dock' };

  const withMain = dashboardWindowFixture('win32');
  const mainWin = { isDestroyed: () => false, kind: 'main' };
  withMain.context.mainWindow = mainWin;
  withMain.context.edgeDockController = { owns: win => win === dock };
  withMain.context.BaseWindow = { getAllWindows: () => [dock, mainWin, ...withMain.windows.filter(win => !win.isDestroyed())] };
  withMain.open().close();
  assert.equal(withMain.quits(), 0);

  const hibernated = dashboardWindowFixture('linux');
  hibernated.context.mainWindowHibernated = true;
  hibernated.context.edgeDockController = { owns: win => win === dock };
  hibernated.context.BaseWindow = { getAllWindows: () => [dock, ...hibernated.windows.filter(win => !win.isDestroyed())] };
  hibernated.open().close();
  assert.equal(hibernated.quits(), 0);

  const mac = dashboardWindowFixture('darwin');
  mac.context.edgeDockController = { owns: win => win === dock };
  mac.context.BaseWindow = { getAllWindows: () => [dock, ...mac.windows.filter(win => !win.isDestroyed())] };
  mac.open().close();
  assert.equal(mac.quits(), 0);
});

test('Dashboard applies the saved zoom factor and routes zoom shortcuts to its window', () => {
  const settings = { zoomFactor: 1.3 };
  const fixture = dashboardWindowFixture('linux', settings);
  const win = fixture.open();
  assert.equal(win.options.webPreferences.zoomFactor, 1.3);
  win.webContents.emit('did-finish-load');
  assert.equal(win.zoomFactor, 1.3);
  const event = { prevented: false };
  win.webContents.emit('before-input-event', event, { type: 'keyDown', key: '=', control: true });
  assert.equal(fixture.shortcutCalls.length, 1);
  assert.equal(fixture.shortcutCalls[0][2], win);
});

test('Dashboard applies an active zoom preview while loading', () => {
  const settings = { zoomFactor: 1 };
  const fixture = dashboardWindowFixture('linux', settings);
  fixture.context.previewZoomFactor = 1.4;
  const win = fixture.open();
  assert.equal(win.options.webPreferences.zoomFactor, 1.4);
  win.webContents.emit('did-finish-load');
  assert.equal(win.zoomFactor, 1.4);
});

test('main applies zoom changes and previews to an open Dashboard window', () => {
  const main = read('src', 'electron', 'main.js');
  const setZoom = main.slice(main.indexOf('function setZoomFactor('), main.indexOf('function adjustZoom('));
  assert.match(setZoom, /previewZoomFactor = null/);
  assert.match(setZoom, /applyZoomFactor\(dashboardWindow\)/);
  assert.match(setZoom, /pushSettingsToRenderer\(\)/);
  assert.match(main, /target\.webContents\.once\('did-finish-load', \(\) => applyZoomFactor\(target, previewZoomFactor \?\? settings\.zoomFactor\)\)/);
  const settingsStart = main.indexOf("ipcMain.handle('settings:update'");
  const previewStart = main.indexOf("ipcMain.handle('appearance:preview'", settingsStart);
  assert.ok(settingsStart >= 0 && previewStart > settingsStart);
  const settingsUpdate = main.slice(settingsStart, previewStart);
  assert.match(settingsUpdate, /if \(patch\.zoomFactor !== undefined\) \{\s*previewZoomFactor = null;\s*applyZoomFactor\(\);\s*applyZoomFactor\(dashboardWindow\);/);
  const previewEnd = main.indexOf("ipcMain.on('window:viewState'", previewStart);
  assert.ok(previewEnd > previewStart);
  const preview = main.slice(previewStart, previewEnd);
  assert.match(preview, /previewZoomFactor = zoomFactor;/);
  assert.match(preview, /for \(const target of \[mainWindow, dashboardWindow\]\)/);
});

test('Dashboard delivers its cached live rate on ready, show and restore', () => {
  const fixture = dashboardWindowFixture();
  const win = fixture.open();
  const sentRates = () => fixture.liveRateSends.map(({ readings }) => readings.all.sample.speed);
  fixture.setLiveRate(30);
  fixture.ready(win);
  assert.deepEqual(sentRates(), [30]);
  assert.equal(fixture.liveRateSends[0].visible, true);

  win.hide();
  fixture.setLiveRate(40);
  win.show();
  assert.deepEqual(sentRates(), [30, 40]);

  win.minimized = true;
  fixture.setLiveRate(50);
  win.restore();
  assert.deepEqual(sentRates(), [30, 40, 50]);

  fixture.ready(win);
  assert.deepEqual(sentRates(), [30, 40, 50, 50], 'a visible Dashboard receives the unchanged reading once after reload');
});

test('Dashboard rechecks visibility when macOS emits show before the window becomes visible', () => {
  const fixture = dashboardWindowFixture('darwin');
  const win = fixture.open();
  fixture.setLiveRate(30);
  fixture.ready(win);
  const sentRates = () => fixture.liveRateSends.map(({ readings }) => readings.all.sample.speed);

  win.hide();
  fixture.setLiveRate(40);
  win.emit('show');
  assert.deepEqual(sentRates(), [30], 'an early native show event leaves delivery pending');
  win.visible = true;
  const checks = fixture.pluginVisibility.length;
  fixture.runTimers(50);
  assert.equal(fixture.pluginVisibility.length, checks + 1);
  assert.equal(fixture.pluginVisibility.at(-1), true);
  assert.deepEqual(sentRates(), [30, 40], 'the latest reading is delivered without a new usage update');

  win.hide();
  fixture.setLiveRate(50);
  win.emit('show');
  fixture.runTimers(50);
  assert.deepEqual(sentRates(), [30, 40], 'a deferred check still skips a hidden window');
});

test('Windows Dashboard uses the widget backdrop on open and when appearance changes', () => {
  const settings = { systemGlass: true, windowsBackdrop: 'mica-alt' };
  const f = dashboardWindowFixture('win32', settings);
  const win = f.open();
  assert.equal(f.backdrops.get(win), 'mica-alt');
  f.ready(win);

  settings.windowsBackdrop = 'accent';
  f.applyNativeMaterial();
  assert.equal(f.backdrops.get(win), 'accent');

  settings.systemGlass = false;
  f.applyNativeMaterial();
  assert.equal(f.backdrops.get(win), 'transparent');
  settings.dashboardBackdrop = 'mica';
  f.applyNativeMaterial();
  assert.equal(f.backdrops.get(win), 'mica');
  assert.equal(settings.windowsBackdrop, 'accent');
  settings.dashboardBackdrop = 'solid';
  f.applyNativeMaterial();
  assert.equal(f.backdrops.get(win), 'transparent');
  assert.equal(f.open(), win);
});

test('Dashboard display mode applies on open and changes without affecting the main window mode', () => {
  const settings = { windowBehavior: 'floating' };
  const f = dashboardWindowFixture('darwin', settings);
  const win = f.open();
  assert.deepEqual([win.alwaysOnTop, win.movable, win.resizable], [false, true, true]);

  settings.dashboardWindowBehavior = 'floating';
  f.applyWindowBehavior(win);
  assert.deepEqual([win.alwaysOnTop, win.movable, win.resizable], [true, true, true]);

  settings.dashboardWindowBehavior = 'desktop';
  f.applyWindowBehavior(win);
  assert.deepEqual([win.alwaysOnTop, win.movable, win.resizable], [false, false, false]);
  assert.equal(settings.windowBehavior, 'floating');
});

test('Dashboard reopens pinned at its last bounds and falls back to an available display', () => {
  const mainBounds = { x: 20, y: 30, width: 440, height: 640 };
  const settings = { windowBounds: mainBounds, dashboardWindowBehavior: 'normal' };
  const f = dashboardWindowFixture('darwin', settings);
  f.displays.push({ workArea: { x: 1920, y: 0, width: 1920, height: 1080 } });
  const win = f.open();
  assert.deepEqual(win.getBounds(), { x: 40, y: 50, width: 1180, height: 760 });
  f.ready(win);
  const bounds = { x: 1990, y: 80, width: 1440, height: 840 };
  Object.assign(win.bounds, bounds);
  win.emit('move');
  win.emit('resize');
  settings.dashboardWindowBehavior = 'desktop';
  f.applyWindowBehavior(win);
  win.close();
  assert.deepEqual(settings.dashboardWindowBounds, bounds);
  assert.deepEqual(settings.windowBounds, mainBounds);

  const reopened = f.open();
  assert.deepEqual(reopened.getBounds(), bounds);
  assert.equal(reopened.movable, false);
  assert.equal(reopened.resizable, false);
  reopened.shiftOnShow = true;
  f.ready(reopened);
  assert.deepEqual(reopened.getBounds(), bounds);
  reopened.close();
  f.displays.pop();
  assert.deepEqual(f.open().getBounds(), { ...bounds, x: 240, y: 120 });
});

test('Dashboard keeps pinned controls on-screen after changes to the display layout', () => {
  const scenarios = [
    [{ x: 1700, y: 80, width: 1180, height: 760 }, { x: 740, y: 80, width: 1180, height: 760 }],
    [{ x: 2100, y: 50, width: 3000, height: 1700 }, { x: 0, y: 0, width: 1920, height: 1080 }],
    [{ x: 100, y: 90, width: 2400, height: 1400 }, { x: 0, y: 0, width: 1920, height: 1080 }]
  ];
  for (const [saved, expected] of scenarios) {
    const f = dashboardWindowFixture('darwin', { dashboardWindowBounds: saved, dashboardWindowBehavior: 'desktop' });
    const win = f.open();
    win.shiftOnShow = true;
    f.ready(win);
    assert.deepEqual(win.getBounds(), expected);
    assert.equal(win.movable, false);
    assert.equal(win.resizable, false);
  }
});

test('Dashboard applies the smaller work area before revealing a loading pinned window', () => {
  const settings = { dashboardWindowBounds: { x: 100, y: 80, width: 1600, height: 900 }, dashboardWindowBehavior: 'desktop' };
  const f = dashboardWindowFixture('darwin', settings);
  const win = f.open();
  f.displays[0].workArea = { x: 0, y: 30, width: 1024, height: 738 };
  f.ready(win);
  assert.deepEqual(win.getBounds(), { x: 0, y: 30, width: 1024, height: 738 });
  assert.deepEqual(win.calls, ['load', ['background', '#00000000'], 'bounds', 'show', 'focus']);
  assert.equal(win.resizable, false);
});

test('Dashboard saves a move immediately followed by minimizing and closing', () => {
  const settings = { dashboardWindowBounds: { x: 100, y: 80, width: 920, height: 620 } };
  const f = dashboardWindowFixture('darwin', settings);
  const win = f.open();
  f.ready(win);
  win.setPosition(300, 120);
  win.emit('move');
  win.minimized = true;
  win.close();
  assert.deepEqual(f.open().getBounds(), { x: 300, y: 120, width: 920, height: 620 });
});

test('macOS Dashboard can override inherited glass or use a solid background', () => {
  const settings = { systemGlass: true, macBackdrop: 'liquid-glass', macClearGlassTint: 20 };
  const f = dashboardWindowFixture('darwin', settings);
  assert.equal(f.materialOptions().style, 'regular');
  settings.dashboardBackdrop = 'liquid-glass-clear';
  assert.equal(f.materialOptions().style, 'clear');
  assert.equal(f.materialOptions().tintOpacity, 0.2);
  assert.equal(settings.macBackdrop, 'liquid-glass');
  settings.dashboardBackdrop = 'solid';
  assert.equal(f.materialOptions().opaque, true);
  assert.equal(f.materialOptions().enabled, false);
});

for (const platform of ['darwin', 'linux']) {
  test(`${platform} Dashboard restores its transparent canvas before reveal and after reload`, () => {
    const f = dashboardWindowFixture(platform);
    const win = f.open();
    assert.equal(win.loadedFile, path.join(rootDir, 'src', 'electron', 'renderer', 'dashboard', 'dashboard.html'));
    assert.ok(fs.existsSync(win.loadedFile));
    f.ready({ webContents: {} });
    assert.deepEqual(win.calls, ['load']);
    f.ready(win);
    assert.deepEqual(win.calls, ['load', ['background', '#00000000'], 'show', 'focus']);
    win.calls.length = 0;
    f.crash(win);
    f.ready(win);
    assert.deepEqual(win.calls, ['reload', ['background', '#00000000'], 'show', 'focus']);
  });
}

test('a shared renderer crash reloads the existing Dashboard and a repeat crash is bounded', () => {
  const f = dashboardWindowFixture();
  const win = f.open();
  f.ready(win);
  win.calls.length = 0;
  f.crash(win);
  assert.equal(win.isDestroyed(), false);
  assert.deepEqual(win.calls, ['reload']);
  assert.equal(f.open(), win);
  win.calls.length = 0;
  f.crash(win);
  assert.equal(win.isDestroyed(), false);
  assert.deepEqual(win.calls, [], 'a repeated crash in the cooldown must not loop');
});

test('repeated Dashboard opens wait for initial data without hiding or reloading the page', () => {
  const f = dashboardWindowFixture();
  const win = f.open();
  assert.equal(f.open(), win);
  assert.equal(f.windows.length, 1);
  assert.deepEqual(win.calls, ['load']);
  f.ready({ webContents: {} });
  assert.deepEqual(win.calls, ['load'], 'unrelated senders cannot reveal an unprepared Dashboard');
  f.ready(win);
  assert.deepEqual(win.calls, ['load', 'show', 'focus']);
});

test('opening a prepared Dashboard restores the same page and closed windows start unprepared', () => {
  const f = dashboardWindowFixture();
  const win = f.open();
  f.ready(win);
  const page = win.webContents;
  const draft = page.draft;
  win.minimized = true;
  win.calls.length = 0;
  assert.equal(f.open(), win);
  assert.equal(win.webContents, page);
  assert.equal(page.draft, draft);
  assert.deepEqual(win.calls, ['restore', 'show', 'focus']);
  win.destroy();
  const next = f.open();
  assert.notEqual(next, win);
  assert.deepEqual(next.calls, ['load']);
  assert.equal(f.open(), next);
  f.ready(win);
  assert.deepEqual(next.calls, ['load'], 'a late ready event from the old page must not reveal its replacement');
  f.ready(next);
  assert.deepEqual(next.calls, ['load', 'show', 'focus']);
});

// The 2880x1800 laptop at 175% where Electron's own maximize got stuck.
function fractionalDashboard(saved = { x: 211, y: 103, width: 1180, height: 760 }) {
  const settings = { dashboardWindowBounds: saved };
  const f = dashboardWindowFixture('win32', settings);
  f.displays[0].workArea = { x: 0, y: 0, width: 1646, height: 981 };
  const win = f.open();
  const states = [];
  const send = win.webContents.send;
  win.webContents.send = (channel, value) => {
    if (channel === 'dashboard:maximized') states.push(value);
    send(channel, value);
  };
  win.scale = 1.75;
  win.setBounds(saved);
  f.ready(win);
  return { f, win, settings, states, savedSize: () => [settings.dashboardWindowBounds.width, settings.dashboardWindowBounds.height] };
}
// The user's own drag, which alone emits the will-* events.
function dragTo(win, next, event = 'move') {
  win.emit(`will-${event}`, {}, next);
  win.bounds = { ...next };
  win.emit(event);
}
const FILLED = { x: 0, y: 0, width: 1647, height: 982 };

test('only the Windows Dashboard main frame can maximize, and a locked window can still restore', () => {
  const { f, win, states } = fractionalDashboard();
  f.toggleMaximized(win, {});
  f.toggleMaximized({ webContents: { mainFrame: {} } });
  win.setResizable(false);
  f.toggleMaximized(win);
  assert.deepEqual(states, [false]);

  win.setResizable(true);
  f.toggleMaximized(win);
  win.setResizable(false);
  f.toggleMaximized(win);
  assert.deepEqual(states, [false, true, false]);

  for (const platform of ['darwin', 'linux']) {
    const other = dashboardWindowFixture(platform);
    const otherWin = other.open();
    const before = otherWin.getBounds();
    other.ready(otherWin);
    other.toggleMaximized(otherWin);
    assert.deepEqual(otherWin.getBounds(), before);
    assert.equal(otherWin.sent.includes('dashboard:maximized'), false);
  }
});

test('the Dashboard maximizes and restores exactly when 175% scaling rounds it past the work area', () => {
  const { f, win, states, savedSize } = fractionalDashboard();
  const normal = win.getBounds();
  assert.deepEqual(normal, { x: 211, y: 103, width: 1182, height: 762 });
  for (let cycle = 0; cycle < 4; cycle++) {
    states.length = 0;
    f.toggleMaximized(win);
    assert.deepEqual(win.getBounds(), FILLED);
    assert.equal(win.isMaximized(), false, 'Electron never recognizes this window as maximized');
    f.runTimers(400);
    assert.deepEqual(savedSize(), [1180, 760]);
    f.toggleMaximized(win);
    assert.deepEqual(win.getBounds(), normal);
    f.runTimers(400);
    assert.deepEqual(savedSize(), [1180, 760]);
    assert.deepEqual(states, [true, false]);
  }
});

test('a Dashboard resized by hand restores to the size it had', () => {
  const { f, win, savedSize } = fractionalDashboard();
  dragTo(win, { x: 211, y: 103, width: 1000, height: 640 }, 'resize');
  f.runTimers(400);
  for (let cycle = 0; cycle < 3; cycle++) {
    f.toggleMaximized(win);
    f.toggleMaximized(win);
    f.runTimers(400);
    assert.deepEqual(win.getBounds(), { x: 211, y: 103, width: 1000, height: 640 });
    assert.deepEqual(savedSize(), [1000, 640]);
  }
});

test('closing or minimizing a maximized Dashboard keeps the normal bounds and state', () => {
  // At 100% Electron does report the window as maximized, with empty normal bounds.
  for (const scale of [1.75, 0]) {
    const { f, win, settings, states } = fractionalDashboard();
    win.scale = scale;
    f.toggleMaximized(win);
    win.minimized = true;
    win.emit('move');
    win.restore();
    win.emit('move');
    assert.deepEqual(states, [false, true]);
    win.close();
    assert.deepEqual({ ...settings.dashboardWindowBounds }, { x: 211, y: 103, width: 1180, height: 760 });
  }
});

test('dragging a maximized Dashboard ends that state without adopting the work-area size', () => {
  const { f, win, settings, states } = fractionalDashboard();
  f.toggleMaximized(win);
  dragTo(win, { ...FILLED, x: 1 });
  assert.deepEqual(states, [false, true], 'rounding is not a move');

  dragTo(win, { ...FILLED, x: 91, y: 91 });
  assert.deepEqual(states, [false, true, false]);
  f.runTimers(400);
  assert.deepEqual({ ...settings.dashboardWindowBounds }, { x: 91, y: 91, width: 1180, height: 760 });

  f.toggleMaximized(win);
  assert.deepEqual(win.getBounds(), FILLED);
  f.toggleMaximized(win);
  assert.deepEqual(win.getBounds(), { x: 91, y: 91, width: 1182, height: 762 });
  assert.deepEqual(states, [false, true, false, true, false]);
});

test('resizing a maximized Dashboard ends that state and keeps the new size', () => {
  const { f, win, states, savedSize } = fractionalDashboard();
  f.toggleMaximized(win);
  dragTo(win, { ...FILLED, width: 1300 }, 'resize');
  f.runTimers(400);
  assert.deepEqual(states, [false, true, false]);
  assert.deepEqual(savedSize(), [1300, 982]);
  f.toggleMaximized(win);
  f.toggleMaximized(win);
  assert.deepEqual(win.getBounds(), { ...FILLED, width: 1300 });
});

test('a maximized Dashboard follows its display and restores inside a changed one', () => {
  const { f, win, states } = fractionalDashboard({ x: 440, y: 200, width: 1180, height: 760 });
  const normal = win.getBounds();
  f.toggleMaximized(win);
  f.displays[0].workArea = { x: 0, y: 0, width: 1280, height: 700 };
  win.emit('resize');
  assert.deepEqual(win.getBounds(), { x: 0, y: 0, width: 1281, height: 701 });
  assert.deepEqual(states, [false, true]);

  f.toggleMaximized(win);
  const { x, y } = win.getBounds();
  assert.deepEqual([x, y], [100, 0]);
  assert.notDeepEqual(win.getBounds(), normal);

  // Returning to the larger mode, Windows stretches the window over the whole
  // display before Electron reports the new work area.
  const redocked = fractionalDashboard();
  const { screen } = redocked.f.context;
  const before = redocked.win.getBounds();
  const [display] = redocked.f.displays;
  const { workArea } = display;
  redocked.f.toggleMaximized(redocked.win);
  display.workArea = { x: 0, y: 0, width: 1536, height: 912 };
  redocked.win.emit('resize');
  redocked.win.bounds = { x: 0, y: 0, width: 2304, height: 1440 };
  redocked.win.emit('resize');
  redocked.f.runTimers(400);
  assert.deepEqual(redocked.savedSize(), [1180, 760]);
  display.workArea = workArea;
  screen.emit('display-metrics-changed');
  assert.deepEqual(redocked.win.getBounds(), FILLED);
  assert.deepEqual(redocked.states, [false, true]);
  redocked.f.toggleMaximized(redocked.win);
  assert.deepEqual(redocked.win.getBounds(), before);
  redocked.win.close();
  assert.equal(screen.listenerCount('display-metrics-changed') + screen.listenerCount('display-removed'), 0);

  const moved = fractionalDashboard();
  moved.f.displays.push({ workArea: { x: 1646, y: 0, width: 1920, height: 1040 } });
  moved.f.toggleMaximized(moved.win);
  moved.win.bounds.x = 1646;
  moved.win.emit('move');
  assert.equal(moved.win.getBounds().width, 1922);
  moved.f.toggleMaximized(moved.win);
  assert.equal(moved.win.getBounds().x, 1646);
  assert.deepEqual(moved.states, [false, true, false]);
});

test('a Dashboard zoomed by another program reports it and never saves those bounds', () => {
  const { f, win, settings, states } = fractionalDashboard();
  const normal = win.getBounds();
  win.zoom(true);
  f.runTimers(400);
  assert.deepEqual(states, [false, true]);
  assert.deepEqual({ ...settings.dashboardWindowBounds }, { x: 211, y: 103, width: 1180, height: 760 });
  f.toggleMaximized(win);
  assert.deepEqual(states, [false, true, false]);
  assert.deepEqual(win.getBounds(), normal);

  f.toggleMaximized(win);
  win.zoom(true);
  win.zoom(false);
  assert.equal(states.at(-1), true, 'leaving the zoom returns to the maximized Dashboard');
  f.toggleMaximized(win);
  assert.deepEqual(win.getBounds(), normal);
});

test('the Windows caption icons keep straight edges on whole pixels at every scale', () => {
  const { icons } = require('../../src/electron/renderer/dashboard/windowControls');
  const numbers = (svg, pattern) => [...svg.matchAll(pattern)].map(match => match.slice(1).map(Number));
  for (const scale of [0.7, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3]) {
    const { minimize, maximize, restore } = icons(scale);
    const rect = /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" rx="[\d.]+" stroke-width="(\d+)"/g;
    for (const svg of [minimize, maximize, restore]) {
      const [[box, size]] = numbers(svg, /width="([\d.]+)" height="[\d.]+" viewBox="0 0 (\d+)/g);
      assert.ok(Math.abs(box * scale - size) < 1e-9, `one unit is one pixel at ${scale}`);
    }
    for (const svg of [maximize, restore]) {
      const [[x, y, width, height, line]] = numbers(svg, rect);
      for (const edge of [x - line / 2, y - line / 2, x + width + line / 2, y + height + line / 2]) {
        assert.ok(Number.isInteger(edge), `edge ${edge} at ${scale}`);
      }
    }
    const [[y, line]] = numbers(minimize, /M0 ([\d.]+)H\d+" stroke-width="(\d+)"/g);
    assert.ok(Number.isInteger(y - line / 2));
  }
  // The 150% icons Windows 11 draws: a 15px box, 2px lines and a 1px gap.
  assert.match(icons(1.5).maximize, /viewBox="0 0 15 15".*stroke-width="2"/);
  assert.match(icons(1.5).maximize, /<rect x="1" y="1" width="13" height="13" rx="2"/);
  assert.match(icons(1.5).restore, /<rect x="1" y="4" width="10" height="10" rx="2"/);
});

test('the Windows caption icons are redrawn when the display scale changes', () => {
  const { install } = require('../../src/electron/renderer/dashboard/windowControls');
  const buttons = { minimize: {}, maximize: {}, close: {} };
  const queries = [];
  const view = {
    devicePixelRatio: 1.75,
    matchMedia: query => ({ addEventListener: (_type, change) => queries.push({ query, change }) })
  };
  install(buttons, view);
  assert.match(buttons.maximize.innerHTML, /window-icon-maximize.*viewBox="0 0 18 18".*window-icon-restore/);
  view.devicePixelRatio = 1;
  queries[0].change();
  assert.match(buttons.close.innerHTML, /viewBox="0 0 10 10"/);
  assert.deepEqual(queries.map(({ query }) => query), ['(resolution: 1.75dppx)', '(resolution: 1dppx)']);
});

test('onMaximizedChanged returns an unsubscribe for its own listener', () => {
  const ipcRenderer = Object.assign(new EventEmitter(), { send() {}, invoke() {} });
  let api;
  vm.runInNewContext(read('src', 'electron', 'preload.js'), {
    process: { platform: 'win32', argv: [] }, console,
    require: () => ({ ipcRenderer, webUtils: {}, contextBridge: { exposeInMainWorld: (name, value) => { if (name === 'tokenMonitor') api = value; } } })
  });
  const first = [];
  const second = [];
  const unsubscribe = api.dashboard.onMaximizedChanged(value => first.push(value));
  api.dashboard.onMaximizedChanged(value => second.push(value));
  ipcRenderer.emit('dashboard:maximized', {}, true);
  unsubscribe();
  ipcRenderer.emit('dashboard:maximized', {}, false);
  assert.deepEqual(first, [true]);
  assert.deepEqual(second, [true, false]);
});

test('preload exposes the dashboard IPC surface', () => {
  const preload = read('src', 'electron', 'preload.js');
  assert.match(preload, /openDashboard: \(\) => ipcRenderer\.invoke\('dashboard:open'\)/);
  assert.match(preload, /getDashboardHistory: \(options\) => ipcRenderer\.invoke\('dashboard:getHistory', options\)/);
  assert.match(preload, /ipcRenderer\.on\('dashboard:historyChanged', listener\)/);
  assert.match(preload, /dashboard: \{/);
  assert.match(preload, /ready: \(\) => ipcRenderer\.send\('dashboard:ready'\)/);
  assert.match(preload, /minimize: \(\) => ipcRenderer\.send\('dashboard:minimize'\)/);
  assert.match(preload, /close: \(\) => ipcRenderer\.send\('dashboard:close'\)/);
});

test('main registers dashboard handlers and a sender-scoped close', () => {
  const main = read('src', 'electron', 'main.js');
  assert.match(main, /ipcMain\.handle\('dashboard:open'/);
  assert.match(main, /ipcMain\.handle\('dashboard:getHistory'/);
  assert.match(main, /ipcMain\.on\('dashboard:close'/);
  assert.match(main, /ipcMain\.on\('dashboard:ready'/);
  assert.match(main, /BrowserWindow\.fromWebContents\(event\.sender\)/);
  assert.match(main, /function createDashboardWindow/);
  assert.match(main, /function getDashboardHistory/);
});

test('dashboard readiness waits for data and recovers only from actual failures', () => {
  const main = read('src', 'electron', 'main.js');
  const historySource = read('src', 'electron', 'historySource.js');
  assert.doesNotMatch(main, /dashboardShowFallback|armDashboardShowFallback/);
  assert.match(main, /webContents\.on\('did-fail-load'/);
  assert.match(main, /errorCode === -3/);
  assert.match(main, /app\.on\('render-process-gone'/);
  assert.match(main, /win\.on\('unresponsive'/);
  assert.match(main, /function discardFailedDashboardWindow\(win, reason\)[\s\S]*?win\.destroy\(\)/);
  assert.match(historySource, /const controller = new AbortController\(\);[\s\S]*?signal: controller\.signal[\s\S]*?clearTimeout\(timeout\)/);
});

test('Dashboard and Widget share the complete local/host/client history resolver', () => {
  const main = read('src', 'electron', 'main.js');
  const historySource = read('src', 'electron', 'historySource.js');
  assert.match(main, /return resolveCompleteHistory\(historyResolverOptions\(\)\)/);
  assert.match(historySource, /mode === 'local'/);
  assert.match(historySource, /hubMode === 'host' && embeddedHub/);
  assert.match(historySource, /\/api\/history/);
});

test('getDashboardHistory reads local history directly without a blocking collection tick', () => {
  const main = read('src', 'electron', 'main.js');
  const fn = /async function getDashboardHistory\([^\n]*?\)\s*\{([\s\S]*?)\n\}/.exec(main);
  assert.ok(fn, 'getDashboardHistory should be defined');
  // Awaiting a full collection tick here delayed the fetch for seconds; on a
  // quick close/reopen the response outlived the renderer and the dashboard
  // stuck on the empty state. The local branch must read localDevice directly.
  assert.doesNotMatch(fn[1], /localCollectorHandle\.tick/);
});

test('fixed ranges request existing per-device History without changing ingest', () => {
  const main = read('src', 'electron', 'main.js');
  const historySource = read('src', 'electron', 'historySource.js');
  assert.match(main, /includeDevices[\s\S]*?resolveCompleteHistoryWithDevices/);
  assert.match(main, /ipcMain\.handle\('dashboard:getHistory', \(_event, options\) => getDashboardHistory\(options\)\)/);
  assert.match(historySource, /\/api\/devices/);
  assert.match(historySource, /deviceHistories: parseDeviceHistories\(devices\)/);
});

test('dashboard history is gated by the historyEnabled setting', () => {
  const main = read('src', 'electron', 'main.js');
  assert.equal(desktopSettings().historyEnabled, true);
  assert.match(main, /historyEnabled:\s*parseBoolean\(patch\.historyEnabled[\s\S]*?,\s*false\)/);
  assert.match(read('src', 'electron', 'historySource.js'), /historyEnabled === false/);
  assert.equal(usageConfigFromSettings({ historyEnabled: true }).historyEnabled, true);
  assert.equal(usageConfigFromSettings({ historyEnabled: false }).historyEnabled, false);
  assert.match(main, /usageConfigFromSettings\(settings, \{/);
});

test('agent history collection defaults to enabled, matching the widget', () => {
  const agent = read('src', 'agent', 'agent.js');
  const envExample = read('.env.example');
  const configDoc = read('docs', 'configuration.md');
  assert.match(agent, /TOKEN_MONITOR_HISTORY_ENABLED \?\? preferences\.history,\s*true\)/);
  assert.doesNotMatch(envExample, /TOKEN_MONITOR_HISTORY_ENABLED=0/);
  assert.match(configDoc, /TOKEN_MONITOR_HISTORY_ENABLED=/);
});

test('headless agent leaves Claude Web credentials to the widget transport', () => {
  const agent = read('src', 'agent', 'agent.js');
  assert.match(agent, /claudeWebCookie: ''/);
  assert.doesNotMatch(agent, /CLAUDE_WEB_COOKIE|claudeWebCookieRuntime/);
});

test('dashboard.html wires the shared modules and the two panels', () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  assert.match(html, /<link rel="stylesheet" href="\.\.\/styles\.css" \/>/);
  assert.match(html, /<link rel="stylesheet" href="dashboard\.css" \/>/);
  assert.match(html, /<script src="\.\.\/usageCharts\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/i18n\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/\.\.\/\.\.\/shared\/currency\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/\.\.\/\.\.\/shared\/compactMoney\.js"><\/script>/);
  assert.match(html, /<script src="dashboard\.js"><\/script>/);
  const scriptOrder = [
    '<script src="../../../shared/compactTokens.js"></script>',
    '<script src="../../../shared/currency.js"></script>',
    '<script src="../../../shared/compactMoney.js"></script>',
    '<script src="dashboard.js"></script>'
  ].map((script) => html.indexOf(script));
  assert.ok(scriptOrder.every((index) => index >= 0), 'dashboard should include every compact money dependency');
  assert.ok(
    scriptOrder.every((index, position) => position === 0 || scriptOrder[position - 1] < index),
    'compact money should load after its token and currency dependencies'
  );
  assert.match(html, /id="trendsTab"/);
  assert.match(html, /id="activityTab"/);
  assert.match(html, /id="dashChart"/);
  assert.match(html, /id="dashHeatmap"/);
  assert.match(html, /id="dashCards"/);
  assert.match(html, /data-control="mode"/);
  assert.match(html, /data-control="stack"/);
  assert.match(html, /id="rangeSelect"/);
});

test('dashboard trend range buttons expose and update their pressed state', () => {
  const state = { range: '30' };
  const ranges = ['7', '30'];
  const buttons = ranges.map((value) => ({
    dataset: { val: value },
    classList: { toggle: (_name, active) => { activeByRange[value] = active; } },
    addEventListener(_event, listener) { this.click = () => listener({ target: this }); },
    setAttribute(name, value) { this[name] = value; }
  }));
  const activeByRange = {};
  const rangeSelect = { querySelectorAll: () => buttons };
  const context = {
    RANGES: ranges,
    state,
    els: { rangeSelect },
    escapeHtml: (value) => value,
    t: (key) => key,
    hideTooltip() {},
    syncSegIndicator() {},
    render() {}
  };
  dashboardFunction('segmentButtonsHtml', '\nfunction t(', context);
  const populate = dashboardFunction('populateRangeSelect', 'function displayColor(', context);
  populate();
  assert.match(rangeSelect.innerHTML, /class="range-btn" data-val="7" aria-pressed="false"/);
  assert.match(rangeSelect.innerHTML, /class="range-btn active" data-val="30" aria-pressed="true"/);
  buttons[0].click();
  assert.equal(state.range, '7');
  assert.deepEqual(activeByRange, { 7: true, 30: false });
  assert.deepEqual(buttons.map((button) => button['aria-pressed']), ['true', 'false']);
  context.syncSegmentSelection(buttons, 'val', '30');
  assert.deepEqual(activeByRange, { 7: false, 30: true });
  assert.deepEqual(buttons.map((button) => button['aria-pressed']), ['false', 'true']);
});

test('dashboard.css declares chart classes and a flat theme override', () => {
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  assert.match(css, /\.candle-up/);
  assert.match(css, /\.candle-down/);
  assert.match(css, /\.heat\.lvl-4/);
  assert.match(css, /body\.flat/);
  // The empty-state overlay spans the whole window (inset: 0); it must let clicks
  // through so the header buttons still work when there is no history.
  assert.match(css, /\.dash-empty\s*\{[^}]*pointer-events:\s*none/);
});

test('dashboard.js fetches history over IPC and renders both tabs', () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const modelJs = read('src', 'electron', 'renderer', 'dashboard', 'dashboardModel.js');
  const contentBlurJs = read('src', 'electron', 'renderer', 'contentBlur.js');
  assert.match(js, /window\.tokenMonitor\.getDashboardHistory\(\{\s*includeDevices:\s*true\s*\}\)/);
  assert.match(js, /charts\.barsChartSvg/);
  assert.match(js, /charts\.candleChartSvg/);
  assert.match(js, /charts\.heatmapSvg/);
  assert.match(js, /modelApi\.isometricHeatmapSvg/);
  assert.doesNotMatch(html, /id="themeToggle"/);
  assert.match(js, /saveDashboardSettings\(\{ dashboardBackdrop: input.value \}\)/);
  assert.match(js, /dashboard\.minimize\(\)/);
  assert.match(js, /dashboard\.ready\(\)/);
  assert.match(js, /onDashboardHistoryChanged\?\.\(handleDashboardHistoryChanged\)/);
  assert.match(js, /onStatsPush\?\.\(/);
  assert.match(html, /<script src="\.\.\/rowIconMasks\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/limits\/homeMotion\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/\.\.\/tokenNumberAnimation\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/contentBlur\.js"><\/script>/);
  assert.match(html, /<script src="\.\.\/accountIdentity\.js"><\/script>/);
  assert.match(html, /<script src="dashboardModel\.js"><\/script>/);
  assert.match(html, /<script src="activitySkyline3d\.js"><\/script>/);
  assert.match(html, /<script src="activitySkyline3d\.js"><\/script>\s*<script src="topologyBeams\.js"><\/script>\s*<script src="topologyMotion\.js"><\/script>\s*<script src="dashboard\.js">/);
  assert.match(js, /TokenMonitorContentBlur/);
  const skylineJs = read('src', 'electron', 'renderer', 'dashboard', 'activitySkyline3d.js');
  assert.match(html, /id="dashDeviceMenu"[^>]*popover="manual"/);
  assert.match(html, /id="dashDrawer"[^>]*popover="manual"/);
  assert.match(html, /id="dashTooltip"[^>]*popover="manual"/);
  assert.match(html, /id="dashTopology"/);
  assert.match(html, /data-control="stageView"/);
  assert.match(html, /dash-glass-card/);
  assert.match(html, /id="dashQuotasCard"[^>]*home-module-limits/);
  assert.match(html, /id="dashQuotas"[^>]*home-module-body/);
  assert.doesNotMatch(html, /class="dash-title"/);
  assert.match(html, /class="dash-quotas-viewport"/);
  assert.match(html, /id="dashHeatLegend"/);
  assert.match(css, /--dash-card-shadow:\s*none/);
  assert.match(css, /\.dash-topo-wrap\s*\{[^}]*border:\s*none/);
  assert.doesNotMatch(css, /\.topo-port\s*\{[^}]*background:\s*rgb\(var\(--glass-rgb\)\)/);
  assert.match(css, /\.dash-quotas-viewport\s*\{/);
  assert.doesNotMatch(css, /\.dash-quotas-col\s+\.home-limit-window/);
  assert.match(css, /\.dash-heat-legend\s*\{/);
  assert.doesNotMatch(css, /\.dash-activity-col\s*\{[^}]*justify-content:\s*space-between/);
  assert.doesNotMatch(css, /\.dash-quotas-list\s*\{[^}]*max-height:\s*248px/);
  assert.match(js, /home-limit-account-head/);
  assert.match(js, /home-limit-windows/);
  assert.match(js, /home-limit-resets/);
  assert.match(js, /class="home-list-mark dash-quota-mark"/);
  assert.match(js, /data-limit-color="\$\{accColor\}"/);
  assert.match(js, /maskLimitAccountEmails/);
  assert.match(js, /function animateMetricText/);
  assert.match(js, /data-dom-island aria-hidden="true"/);
  assert.match(js, /dash-topo-col-list/);
  assert.doesNotMatch(js, /topologyExpanded|topo-more-btn|topo-collapse-btn/);
  assert.match(js, /class="dash-topo-beams" data-dom-island/);
  assert.match(js, /createTopologyBeamRenderer/);
  assert.doesNotMatch(js, /topo-beam-(?:tail|body|head)|feGaussianBlur|topo-edge--hop/);
  assert.match(js, /topo-node--device/);
  assert.match(js, /topo-node--hub/);
  assert.match(js, /topo-node--endpoint/);
  assert.match(js, /topo-node--subagent/);
  assert.doesNotMatch(js, /topo-packet-core/);
  assert.doesNotMatch(js, /<animateMotion/);
  // The model picks cards that fit; a hidden inner scroller would bury sessions.
  assert.doesNotMatch(css, /\.dash-topo-col(?:-list)?\s*\{[^}]*(?:max-height|overflow)/);
  assert.match(css, /\.has-bottom-fade/);
  assert.match(css, /\.dash-topo-beams/);
  assert.doesNotMatch(css, /topo-edge-aura|topoBeamTravel/);
  assert.match(css, /mask-composite:\s*exclude/);
  assert.match(js, /topo-sweep-border/);
  assert.match(js, /topo-sweep-sheen/);
  const sweepPass = css.match(/@keyframes topoSweepPass\s*\{((?:[^{}]*\{[^{}]*\})+)\s*\}/)?.[1] ?? '';
  assert.match(sweepPass, /transform:\s*translateX\(/);
  assert.doesNotMatch(sweepPass, /background-position\s*:/);
  assert.match(css, /topoPortEmit/);
  assert.match(css, /topoPortHubIn/);
  assert.match(css, /topoPortHubOut/);
  assert.match(css, /topoPortArrive/);
  assert.doesNotMatch(css, /topo-more-btn|topo-collapse-btn|dash-topo-wrap\.is-expanded/);
  assert.doesNotMatch(js, /pendingVisualBandFromHeight|pendingRevealSelector/);
  assert.match(js, /function activateSegButton/);
  assert.match(js, /function renderHeatLegend/);
  assert.match(js, /function updateHeroTokens[\s\S]*?!document\.hidden/);
  assert.match(js, /function renderTopology/);
  assert.match(js, /function layoutTopologyLinks/);
  assert.match(js, /createLiveTokenRateGroupTracker\(\{\s*now:\s*Date\.now/);
  assert.match(contentBlurJs, /\.dash-tooltip/);
  assert.match(contentBlurJs, /\.dash-device-menu/);
  assert.match(contentBlurJs, /\.dash-drawer/);
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'CSP forbids inline style attributes in dashboard.html');
  assert.doesNotMatch(js, /<[a-z][^>]*\sstyle\s*=/i, 'CSP forbids inline style attributes in dashboard.js');
  assert.doesNotMatch(modelJs, /<[a-z][^>]*\sstyle\s*=/i, 'CSP forbids inline style attributes in dashboardModel.js');
  assert.doesNotMatch(skylineJs, /<[a-z][^>]*\sstyle\s*=/i, 'CSP forbids inline style attributes in activitySkyline3d.js');
});

test('dashboard drawer scrolls long groups without clipping the member rows', () => {
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  assert.match(css, /\.dash-drawer\s*\{[^}]*\n\s*height:\s*auto\s*;/);
  assert.match(css, /\.dash-drawer-body\s*\{[^}]*overflow-y:\s*auto\s*;/);
  assert.match(css, /\.dash-drawer-members\s*\{[^}]*flex:\s*none\s*;/);
  assert.match(css, /\.dash-drawer\[data-kind="session"\] :is\(\.dash-drawer-title, \.dash-drawer-subtitle\)\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test('Dashboard Live Speed keeps the rate readout when a session runs without fresh output', () => {
  const els = {
    velocity: {}, velocityStatusText: {}, velocityValue: {}, velocitySecondary: {}
  };
  const render = dashboardFunction('renderVelocity', '\nfunction formatQuotaWindowLabel', {
    els,
    t: (key, values) => ({
      'edgeDock.rate.burnUnit': 'TPM',
      'edgeDock.rate.speedUnit': 'tok/s',
      'dashboard.fleet.activeAgents': `${values?.count} running`
    })[key] || key,
    formatRate: String,
    animateMetricText: (el, value) => { el.textContent = value; }
  });

  const cases = [
    [{ hasSample: false }, '—', '—'],
    [{ hasSample: true, idle: true, primaryValue: 38, secondaryValue: 2400 }, '38', '≈ 2400 TPM'],
    [{ hasSample: true, idle: false, primaryValue: 0, secondaryValue: 2400 }, '0', '≈ 2400 TPM'],
    [{ hasSample: true, idle: true, rateMode: 'burn', primaryValue: 2400, secondaryValue: 38 }, '2400', '≈ 38 tok/s']
  ];
  for (const [velocity, primary, secondary] of cases) {
    render({ runningSessions: 1, velocity });
    assert.equal(els.velocityStatusText.textContent, '1 running');
    assert.equal(els.velocityValue.textContent, primary);
    assert.equal(els.velocitySecondary.textContent, secondary);
  }
});

test('Dashboard Trends renders the selected calendar range and labels unrecorded days', () => {
  // History omits zero-usage days, so slicing it to the last N rows shortened
  // the range and removed those days from the chart. The Trends tab must build
  // the calendar window instead, keep the slots hoverable, and say "no record"
  // rather than claiming a measured zero.
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  assert.match(js, /charts\.dailyWindow\(projected, \{ days: state\.range === 'all' \? 0 : Number\(state\.range\) \}\)/);
  assert.doesNotMatch(js, /charts\.clampDaily/);
  assert.match(js, /t\('dashboard\.noRecord'\)/);
});

test('Hero labels partial coverage and distinguishes unavailable totals from zero', () => {
  const classes = new Set();
  const coverage = { textContent: '', classList: {
    toggle(name, on) { if (on) classes.add(name); else classes.delete(name); }
  } };
  const cost = { textContent: '' };
  let tokens;
  const render = dashboardFunction('renderHero', '\nfunction renderVelocity', {
    els: { heroCoverage: coverage, heroCost: cost },
    state: { selectedDeviceId: 'all', periodKey: 'yesterday' },
    lastHeroRender: {}, t: () => 'Partial totals', formatExactTokens: String,
    updateHeroTokens(text) { tokens = text; },
    formatCost: String,
    animateMetricText(target, text) { target.textContent = text; }
  });
  render({ hero: { accountingStatus: 'partial', tokens: 310000, cost: 5 } });
  assert.equal(tokens, '310000');
  assert.equal(cost.textContent, '5');
  assert.equal(coverage.textContent, 'Partial totals');
  assert.equal(classes.has('hidden'), false);
  render({ hero: { accountingStatus: 'unavailable', tokens: 0, cost: 0 } });
  assert.equal(tokens, '—');
  assert.equal(cost.textContent, '—');
  assert.equal(classes.has('hidden'), true);
  render({ hero: { accountingStatus: 'ready', tokens: 0, cost: 0 } });
  assert.equal(tokens, '0');
  assert.equal(cost.textContent, '0');
});

test('Dashboard hero defaults to a tool bar and can show the token breakdown instead', () => {
  const { computeTokenAnatomy } = require('../../src/electron/renderer/dashboard/dashboardModel');
  const anatomyAttributes = new Map();
  const heroAnatomy = { innerHTML: '', setAttribute: (name, value) => anatomyAttributes.set(name, value) };
  const heroRibbon = { children: [], innerHTML: '' };
  const heroCache = { textContent: '' };
  const context = {
    els: { heroAnatomy, heroCache, heroRibbon },
    state: { selectedDeviceId: 'all', periodKey: 'today', locale: 'en' },
    lastHeroRender: {}, t: String, escapeHtml: String, formatExactTokens: String,
    displayColor: String, formatCompact: String, updateHeroTokens() {},
    applySwatchColors() {},
    patchDashboardMarkup(target, html) { target.innerHTML = html; return true; }
  };
  context.formatHeroPercent = dashboardFunction('formatHeroPercent', '\nfunction renderHero', context);
  dashboardFunction('ribbonSegmentHtml', '\nfunction drawerTokenComposition(', context);
  const render = dashboardFunction('renderHero', '\nfunction renderVelocity', context);
  const items = () => Array.from(
    heroAnatomy.innerHTML.matchAll(/data-kind="([^"]+)"[^>]*>.*?<strong>(\d+)<\/strong>/g),
    match => [match[1], Number(match[2])]
  );
  const bar = () => Array.from(
    heroRibbon.innerHTML.matchAll(/data-weight="(\d+)"[^>]*data-tip-id="([^"]+)"/g),
    match => [match[2], Number(match[1])]
  );
  const show = (period) => {
    const anatomy = computeTokenAnatomy(period);
    render({
      hero: { tokens: anatomy.totalTokens, cacheHitRate: anatomy.cacheHitRate, anatomy },
      tools: [{ id: 'codex', label: 'Codex', color: '#fff', tokens: anatomy.totalTokens, share: 1 }]
    });
  };

  const period = { totalTokens: 1010, cacheReadTokens: 950, cacheWriteTokens: 20, outputTokens: 10 };
  show(period);
  assert.deepEqual(items(), [['cacheMiss', 30], ['cacheRead', 950], ['cacheWrite', 20], ['output', 10]]);
  assert.match(heroAnatomy.innerHTML, /dashboard\.anatomy\.input/);
  assert.match(heroAnatomy.innerHTML, /dashboard\.anatomy\.cacheRead/);
  assert.doesNotMatch(heroAnatomy.innerHTML, /%/);
  assert.equal(heroCache.textContent, '95%');
  assert.deepEqual(bar(), [['codex', 1000]]);
  assert.match(heroRibbon.innerHTML, /data-c="#fff"/);
  assert.match(heroAnatomy.innerHTML, /dash-anatomy-dot.*kind-cacheRead/);
  const description = anatomyAttributes.get('aria-description');
  assert.match(description, /dashboard\.anatomy\.input: 30/);
  assert.match(description, /dashboard\.anatomy\.cacheWrite: 20/);
  assert.equal(heroAnatomy.tabIndex, 0);

  context.state.settings = { dashboardRibbonMode: 'tokens' };
  show(period);
  assert.deepEqual(bar(), items());
  assert.match(heroAnatomy.innerHTML, /dash-anatomy-dot.*kind-cacheRead/);
  assert.match(heroRibbon.innerHTML, /dash-ribbon-seg.*kind-cacheRead/);
  assert.equal(heroAnatomy.tabIndex, 0);
  assert.equal(anatomyAttributes.get('aria-description'), description);

  show({ totalTokens: 100, cacheReadTokens: 50, outputTokens: 10, unclassifiedTokens: 40 });
  assert.deepEqual(items(), [['cacheRead', 50], ['output', 10], ['unclassified', 40]]);
  assert.deepEqual(bar(), items());

  context.state.settings.dashboardRibbonMode = 'tools';
  show(period);
  assert.deepEqual(bar(), [['codex', 1000]]);
  assert.match(heroAnatomy.innerHTML, /dash-anatomy-dot.*kind-cacheRead/);
});

test('Dashboard tooltips distinguish unrecorded days and buckets from recorded zeros', () => {
  const tooltip = { innerHTML: '' };
  const context = {
    els: { tooltip },
    t: (key) => (key === 'dashboard.noRecord' ? 'No usage recorded' : key),
    shortDate: () => '10/24',
    longDate: () => '10/24',
    formatCompact: (value) => String(value),
    escapeHtml: String,
    colorFor: () => '#fff',
    applySwatchColors: () => {},
    positionTooltip: () => {}
  };
  const showBarTooltip = dashboardFunction('showBarTooltip', '\nfunction showCandleTooltip', context);

  showBarTooltip({ label: '2026-10-24', total: 0, segments: [], hasRecord: false }, {});
  assert.match(tooltip.innerHTML, /No usage recorded/);
  assert.doesNotMatch(tooltip.innerHTML, /· 0/);

  showBarTooltip({ label: '2026-10-24', total: 0, segments: [], hasRecord: true }, {});
  assert.doesNotMatch(tooltip.innerHTML, /No usage recorded/);
  assert.match(tooltip.innerHTML, /· 0/);

  showBarTooltip({ label: '2026-10-24', total: 4300, segments: [{ key: 'claude', value: 4300 }] }, {});
  assert.match(tooltip.innerHTML, /claude/);
  assert.match(tooltip.innerHTML, /4300/);

  const showCandleTooltip = dashboardFunction('showCandleTooltip', '\nfunction showHeatTooltip', context);
  const zero = { key: '2026-10-24', open: 0, high: 0, low: 0, close: 0 };
  showCandleTooltip({ ...zero, hasRecord: false }, {});
  assert.match(tooltip.innerHTML, /No usage recorded/);
  showCandleTooltip({ ...zero, hasRecord: true }, {});
  assert.doesNotMatch(tooltip.innerHTML, /No usage recorded/);
  assert.match(tooltip.innerHTML, />L<.*>0</);
});

test('Dashboard 3D heatmap passes only recorded days to the tooltip', () => {
  let onHover;
  const zeroDay = { tokens: 0 };
  const calls = [];
  const context = {
    state: { stageView: '3d', tab: 'activity', dayMap: new Map([['2026-10-24', zeroDay]]) },
    els: { skylineCanvasHost: {} },
    skylineController: null,
    skylineApi: { createSkylineController(_host, handlers) { onHover = handlers.onHover; return {}; } },
    activeHover: null,
    showHeatTooltip: (...args) => calls.push(args)
  };
  dashboardFunction('ensureSkylineController', '\nfunction renderSkylineToolLegend', context)();
  const anchorRect = {};
  for (const date of ['2026-10-23', '2026-10-24']) onHover({ cell: { date, tokens: 0 }, anchorRect });
  assert.deepEqual(calls, [['2026-10-23', undefined, anchorRect], ['2026-10-24', zeroDay, anchorRect]]);
});

test('dashboard reuses the shared scheduler to defer hidden render work', () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const schedulerScript = html.indexOf('<script src="../statsRenderScheduler.js"></script>');
  const dashboardScript = html.indexOf('<script src="dashboard.js"></script>');

  assert.ok(schedulerScript >= 0 && schedulerScript < dashboardScript);
  assert.match(js, /createStatsRenderScheduler\(\{\s*isHidden: \(\) => dashboardReady && document\.hidden,/);
  assert.match(js, /function render\(\) \{\s*dashboardRenderScheduler\.request\(\);\s*\}/);
  assert.match(js, /function handleDashboardVisibilityChange\(\)[\s\S]*visibilityChanged\(\)[\s\S]*scheduleDashboardRefresh\(\)/);
  assert.match(js, /document\.addEventListener\('visibilitychange', handleDashboardVisibilityChange\)/);
});

test('Dashboard refreshes the open quota order for late provider readings after a drag', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const provider = 'plugin:quota-test:provider';
  let quotaOrderOpen = false;
  let dragging = false;
  let deferred = false;
  const markup = [];
  const context = vm.createContext({
    statsRenderSchedulerApi: require('../../src/electron/renderer/statsRenderScheduler'),
    modelApi: require('../../src/electron/renderer/dashboard/dashboardModel'),
    document: { hidden: false },
    dashboardReady: true,
    state: { stats: {}, settings: { limitProviders: `codex,claude,${provider}` } },
    dashboardSettings: {
      quotaOrder: { classList: { contains: () => !quotaOrderOpen } },
      quotaOrderList: {},
      quotaOrderReset: {}
    },
    queuedDashboardQuotaOrder: null,
    dashboardQuotaOrderDrag: { deferRender() { return (deferred = dragging); } },
    renderNow() {},
    dashboardQuotaOrderRows: () => [],
    patchDashboardMarkup(_list, html) { markup.push(html); return true; },
    escapeHtml: String,
    t: String
  });
  vm.runInContext(js.slice(js.indexOf('const dashboardRenderScheduler'), js.indexOf('function scheduleDashboardRefresh('))
    + js.slice(js.indexOf('function renderDashboardQuotaOrder('), js.indexOf('function renderDashboardBackdrop(')), context);
  context.render();
  assert.equal(markup.length, 0);
  quotaOrderOpen = true;
  context.renderDashboardQuotaOrder(context.state.settings);
  assert.doesNotMatch(markup[0], /plugin:quota-test:provider/);

  dragging = true;
  context.state.stats = { limits: { providers: [{ provider }] } };
  context.render();
  assert.equal(deferred, true);
  assert.equal(markup.length, 1);

  dragging = false;
  context.queuedDashboardQuotaOrder = { dashboardQuotaProviderOrder: 'codex,claude' };
  context.renderDashboardQuotaOrder(context.state.settings);
  const ids = Array.from(markup[1].matchAll(/data-quota-provider="([^"]+)"/g), ([, id]) => id);
  assert.deepEqual(ids, ['codex', 'claude', provider]);
});

test('dashboard restore coalesces either native event order into one refresh', () => {
  let hidden = true;
  let focused = true;
  let refreshRunning = false;
  let refreshQueued = false;
  let refreshes = 0;
  let frame = null;
  const context = {
    activeHover: null,
    state: {},
    document: {
      get hidden() { return hidden; },
      hasFocus: () => focused
    },
    requestAnimationFrame(callback) { frame = callback; return 1; },
    cancelAnimationFrame() { frame = null; },
    dashboardRenderScheduler: {
      visibilityChanged: () => true,
      flush() {}
    },
    refresh: () => { refreshes += 1; },
    get refreshRunning() { return refreshRunning; },
    get refreshQueued() { return refreshQueued; },
    set refreshQueued(value) { refreshQueued = value; },
    get dashboardRefreshFrame() { return frame ? 1 : 0; },
    set dashboardRefreshFrame(value) { if (!value) frame = null; }
  };
  const scheduleRefresh = dashboardFunction(
    'scheduleDashboardRefresh',
    '\nfunction handleDashboardVisibilityChange',
    context
  );
  context.scheduleDashboardRefresh = scheduleRefresh;
  const visibilityChanged = dashboardFunction(
    'handleDashboardVisibilityChange',
    "\ndocument.addEventListener('visibilitychange'",
    context
  );
  const focus = dashboardFunction(
    'handleDashboardFocus',
    "\nwindow.addEventListener('focus'",
    context
  );
  const runFrame = () => { const callback = frame; frame = null; callback(); };

  focus();
  assert.equal(frame, null, 'macOS focuses the window while its document is still hidden');

  hidden = false;
  visibilityChanged();
  focus();
  runFrame();
  assert.equal(refreshes, 1, 'focus then visibility shares one animation-frame refresh');

  hidden = true;
  visibilityChanged();
  focused = false;
  hidden = false;
  visibilityChanged();
  focused = true;
  focus();
  runFrame();
  assert.equal(refreshes, 2, 'visibility then focus also shares one animation-frame refresh');

  refreshRunning = true;
  visibilityChanged();
  runFrame();
  assert.equal(refreshes, 2, 'an in-flight history refresh will render the latest state itself');
});

test('dashboard history invalidation defers IPC while hidden', () => {
  let hidden = true;
  let refreshQueued = false;
  let refreshes = 0;
  const context = {
    document: { get hidden() { return hidden; } },
    refresh: () => { refreshes += 1; },
    get refreshQueued() { return refreshQueued; },
    set refreshQueued(value) { refreshQueued = value; }
  };
  const historyChanged = dashboardFunction(
    'handleDashboardHistoryChanged',
    '\nwindow.tokenMonitor.onDashboardHistoryChanged',
    context
  );

  historyChanged();
  historyChanged();
  assert.equal(refreshes, 0);
  assert.equal(refreshQueued, true);

  hidden = false;
  historyChanged();
  assert.equal(refreshes, 1);
});

test('an in-flight Dashboard refresh preserves a hidden invalidation for restore', async () => {
  let refreshRunning = false;
  let refreshQueued = true;
  let requests = 0;
  const context = {
    document: { hidden: true },
    state: { history: null, motion: 'none' },
    window: { tokenMonitor: { getDashboardHistory: async () => { requests += 1; return {}; } } },
    render() {},
    console: { log() {} },
    get refreshRunning() { return refreshRunning; },
    set refreshRunning(value) { refreshRunning = value; },
    get refreshQueued() { return refreshQueued; },
    set refreshQueued(value) { refreshQueued = value; }
  };
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  vm.runInNewContext(js.slice(js.indexOf('let historyRequestSeq'), js.indexOf('async function manualRefresh(')), context);
  const refresh = dashboardFunction('refresh', '\nasync function boot(', context);

  await refresh();
  await Promise.resolve();

  assert.equal(requests, 1);
  assert.equal(refreshQueued, true);
});

test('heatmap metric preserves the legacy cost default and normalizes settings', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  assert.equal(desktopSettings().heatmapMetric, 'cost');
  const { preferences } = readViewPreferences({ heatmapMetric: 'tokens' }, desktopSettings());
  assert.equal(preferences.heatmapMetric, 'tokens');
  assert.equal(normalizeViewPatch({ heatmapMetric: 'bad' }, preferences).heatmapMetric, 'tokens');
  assert.match(js, /computeHeatmapIntensities\(state\.history\?\.daily \|\| \[\]\)/);
  assert.match(js, /heatmapMetric:\s*'cost'/);
  assert.match(html, /class="seg-btn active" data-val="cost" aria-pressed="true"/);
});

test('Home configures heatmap color in Settings while keeping token tooltips', () => {
  const app = read('src', 'electron', 'renderer', 'app.js');
  const css = read('src', 'electron', 'renderer', 'styles.css');
  assert.match(app, /: id === 'trends' \? renderHomeActivitySettings\(\)/);
  assert.match(app, /function renderHomeActivitySettings/);
  assert.match(app, /saveSettings\(\{ heatmapMetric: metric \}\)/);
  // Activity reuses the nested list and settings rows the other Home modules use.
  const activity = app.slice(app.indexOf('function renderHomeActivitySettings('), app.indexOf('function renderLimitsViewSettingsList('));
  assert.doesNotMatch(app, /home-heatmap-metric/);
  assert.match(activity, /wrap\.className = 'settings-nested-list'/);
  assert.match(activity, /label\.className = 'settings-item'/);
  assert.doesNotMatch(app + css, /home-activity-settings/);
  assert.doesNotMatch(css, /\.home-heatmap-metric/);
});

test('dashboard motion is data-scoped and respects reduced-motion preferences', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  assert.match(js, /prefers-reduced-motion: reduce/);
  assert.match(js, /function animateBarGeometry/);
  assert.match(js, /function animateCandles/);
  assert.match(js, /function animateHeatmapEntry/);
  assert.match(js, /\.bar-stack\[data-motion-key\]/);
  assert.match(js, /is-motion-pending/);
  assert.doesNotMatch(js, /function animateValue/);
  assert.match(js, /state\.motion = 'entry'/);
  assert.match(css, /\.dash-bd-bar-fill[^}]*transform:\s*scaleX\(var\(--bar-scale/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /\.dash-heatmap-wrap\.is-motion-pending[^}]*opacity:\s*0/);
  assert.doesNotMatch(css, /\.dash-pane[^}]*transition/);
});

test('main invalidates an open dashboard only when stats history changes', () => {
  const main = read('src', 'electron', 'main.js');
  const sendPush = /function sendPush\(payload[^)]*\)\s*\{([\s\S]*?)\n\}\n\nfunction statsHistoryRevision/.exec(main);
  assert.ok(sendPush, 'sendPush should be defined before statsHistoryRevision');
  assert.match(sendPush[1], /if \(payload\?\.data\?\.stats\) \{[\s\S]*?nextHistoryRevision !== previousHistoryRevision[\s\S]*?dashboardWindow\.webContents\.send\('dashboard:historyChanged'\)/);
});

test('dashboard repains on a rate-only settings push, not just a currency-code change', () => {
  // A same-currency rate update (auto refresh or manual override) keeps the
  // currency code identical, so the render() inside the code-change branch
  // never fires. configureRates mutates module state but the already-rendered
  // costs would stay stale unless render() also runs on the rate path.
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const handler = /window\.tokenMonitor\.onSettingsPush\?\.\(\(next\)\s*=>\s*\{([\s\S]*?)\n\}\);/.exec(js);
  assert.ok(handler, 'dashboard should subscribe to onSettingsPush for rate updates');
  assert.match(handler[1], /configureRates\(next\.currencyRatesEffective\)/);
  // Both the rate path and the currency-code path must be able to trigger render.
  assert.match(handler[1], /needsRender\s*=\s*true/);
  assert.match(handler[1], /if \(needsRender\) render\(\)/);
});

test('dashboard shares localized token units and repaints when the setting or language changes', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const handler = /window\.tokenMonitor\.onSettingsPush\?\.\(\(next\)\s*=>\s*\{([\s\S]*?)\n\}\);/.exec(js);
  assert.ok(handler, 'dashboard should subscribe to settings pushes');
  assert.match(html, /<script src="\.\.\/\.\.\/\.\.\/shared\/compactTokens\.js"><\/script>/);
  assert.match(js, /const compactMoneyApi = window\.TokenMonitorCompactMoney/);
  assert.match(js, /const compactTokenApi = window\.TokenMonitorCompactTokens/);
  assert.match(js, /compactTokenApi\.formatCompactTokens\(value, effectiveCompactTokenUnits\(\), state\.locale\)/);
  assert.match(js, /compactMoneyApi\.formatCompactCurrencyFromUsd\(\s*usd,\s*state\.currency,\s*effectiveCompactTokenUnits\(\),\s*state\.locale/s);
  assert.match(js, /state\.locale = i18n\.resolveLocale\(settings\.locale \|\| settings\.language, navigator\.languages\)/);
  assert.match(handler[1], /nextLocale = i18n\.resolveLocale\(state\.settings\.locale \|\| state\.settings\.language, navigator\.languages\)/);
  assert.match(handler[1], /nextCompactTokenUnits = compactTokenApi\.normalizeCompactTokenUnits\(state\.settings\.compactTokenUnits\)/);
  assert.match(handler[1], /needsRender = true/);
});

test('dashboard repaints when a settings push changes the motion preference', () => {
  // applyAppearance applies reduceMotion itself, so the change check must
  // compare against the value captured before it runs or it never fires.
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const handler = /window\.tokenMonitor\.onSettingsPush\?\.\(\(next\)\s*=>\s*\{([\s\S]*?)\n\}\);/.exec(js);
  assert.ok(handler, 'dashboard should subscribe to settings pushes');
  assert.match(handler[1], /const previousReduceMotion = state\.reduceMotion;\s*(?:\/\/[^\n]*\n\s*)*applyAppearance\(state\.settings\)/);
  assert.match(handler[1], /if \(state\.reduceMotion !== previousReduceMotion\) needsRender = true/);
});

test('the trends preview opens the dashboard via IPC', () => {
  const app = read('src', 'electron', 'renderer', 'app.js');
  assert.match(app, /trendsPanel\.addEventListener/);
  assert.match(app, /window\.tokenMonitor\.openDashboard\(\)/);
});

test('renderer removes Trends from available views when history is disabled', () => {
  const app = read('src', 'electron', 'renderer', 'app.js');
  assert.match(app, /state\.settings\?\.historyEnabled === false/);
  assert.match(app, /order\.filter\(\(id\) => id !== 'trends'\)/);
});

test('main forwards live stats:push snapshots to a ready visible dashboard window', () => {
  const main = read('src', 'electron', 'main.js');
  const sentDashboard = [];
  const sentMain = [];
  const context = {
    latestStats: null,
    latestStatsSource: null,
    hubModeGeneration: 1,
    statsPushRevision: 0,
    statsPushSource: null,
    mode: 'local',
    settings: {},
    edgeDockManualStats: null,
    lastRendererStatsFingerprint: null,
    mainWindowStatsPushWanted: () => true,
    mainWindow: {
      isDestroyed: () => false,
      webContents: { send: (ch, payload) => sentMain.push([ch, payload]) }
    },
    dashboardWindowReady: true,
    dashboardWindow: {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      webContents: { send: (ch, payload) => sentDashboard.push([ch, payload]) }
    },
    statsHistoryRevision: () => 'rev-1',
    injectLocalDeviceStatus: (s) => s,
    currentHubStatsIdentity: () => 'local',
    getSyncContentRuntime: () => ({ notifyStats() {} }),
    getAccountPresentationSync: () => ({ notifyStats() {} }),
    electronPresentationStats: (s) => s,
    getLimitsHistoryStore: () => ({ record() {} }),
    limitsHistoryController: null,
    migrateCodexAdditionalLimits() {},
    ...require('../../src/electron/statsDelivery.mts'),
    rendererSnapshots: require('../../src/electron/statsPublisher').createRendererSnapshots({ source: () => 1 }),
    scheduleMacWidgetSnapshot() {},
    pluginRuntime: null, leaderboard: null,
    updateEdgeDockCells() {},
    syncCodexPresentationActiveAccount() {},
    updateTrayDisplay() {},
    maybeAdoptSharedSubscriptionRevision() {},
    sendMainWindowEvent() {}
  };
  vm.runInNewContext(main.slice(main.indexOf('function sendPush('), main.indexOf('function statsHistoryRevision(')), context);
  context.sendPush({ event: 'stats', data: { stats: { periods: { today: { totalTokens: 40 } } } } });
  const first = sentMain.shift()[1].data.stats.snapshot;
  assert.deepEqual(sentDashboard.shift()[1].data.stats.snapshot, first);
  context.sendPush({ event: 'stats', data: { stats: { periods: { today: { totalTokens: 42 } }, historyRevision: 'rev-1' } } });

  assert.equal(sentMain.length, 1);
  assert.deepEqual(sentMain[0][1].data.statsDelta.baseSnapshot, first);
  assert.deepEqual(sentMain[0][1].data.statsDelta.snapshot, sentDashboard[0][1].data.stats.snapshot);
  assert.equal(sentDashboard.length, 1);
  assert.equal(sentDashboard[0][0], 'stats:push');
  assert.equal(sentDashboard[0][1].data.stats.periods.today.totalTokens, 42, 'dashboard receives full stats payload, never main-relative statsDelta');

  context.dashboardWindow.isVisible = () => false;
  context.sendPush({ event: 'stats', data: { stats: { periods: { today: { totalTokens: 99 } }, historyRevision: 'rev-1' } } });
  assert.equal(sentDashboard.length, 1, 'hidden dashboard window does not receive stats pushes');
  context.dashboardWindow.isVisible = () => true;
  context.dashboardWindow.isMinimized = () => true;
  context.sendPush({ event: 'stats', data: { stats: { historyRevision: 'rev-1' } } });
  assert.equal(sentDashboard.length, 1, 'minimized dashboard window recovers on restore without background IPC');
});

test('dashboard tooltips stay anchored above pointer and survive live renderNow refreshes', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  const renderNowBody = /function renderNow\(\)\s*\{([\s\S]*?)\n\}\n\nconst dashboardRenderScheduler/.exec(js);
  assert.ok(renderNowBody, 'renderNow exists');
  assert.doesNotMatch(renderNowBody[1], /\bhideTooltip\(\)/, 'live refreshes must not unconditionally dismiss active hover tooltips');
  const shared = read('src', 'electron', 'renderer', 'styles.css');
  assert.match(shared, /\.tm-ui-tooltip,\s*\.dash-tooltip\s*\{[^}]*backdrop-filter:\s*blur\(28px\)/);
  assert.match(css, /\.seg-indicator\s*\{/);
  assert.match(js, /function syncSegIndicator/);

  const style = { transform: '' };
  const dataset = {};
  const tooltip = {
    style,
    dataset,
    classList: { remove() {}, add() {}, contains: () => false },
    setAttribute() {},
    getBoundingClientRect: () => ({ width: 120, height: 50 })
  };
  const context = {
    els: { tooltip },
    window: { innerWidth: 1000, innerHeight: 700 }
  };
  const positionTooltip = dashboardFunction('positionTooltip', '\nfunction showBarTooltip', context);
  positionTooltip({ left: 300, top: 200, bottom: 212, width: 12, height: 12 });
  // Above anchor: top (200) - gap (11) - tip height (50) = 139px; horizontal center: 306 - 60 = 246px.
  assert.equal(style.transform, 'translate3d(246px, 139px, 0)');
  assert.equal(dataset.visible, 'true');

  const hit = {
    getAttribute: () => '0',
    getBoundingClientRect: () => ({ left: 300, top: 100, bottom: 500, width: 12 })
  };
  let move;
  const chart = {
    addEventListener(name, handler) { if (name === 'mousemove') move = handler; },
    querySelector: () => hit
  };
  const bar = { label: '2026-11-15', total: 42 };
  const candle = { key: bar.label, close: 42 };
  const readings = [];
  const show = (entry, anchor) => {
    readings.push(entry.total ?? entry.close);
    positionTooltip(anchor);
  };
  const hoverContext = {
    ...context, els: { tooltip, chart }, activeHover: null,
    state: { chartKind: 'bar', chartModel: { bars: [bar], candles: [candle] } },
    showBarTooltip: show, showCandleTooltip: show, hideTooltip() {}
  };
  const chartListener = js.indexOf("els.chart.addEventListener('mousemove'");
  vm.runInNewContext(js.slice(chartListener, js.indexOf('els.heatmap.addEventListener', chartListener)), hoverContext);
  const refresh = dashboardFunction('refreshActiveHover', '\nlet localSessionActivity', hoverContext);
  for (const [kind, entry, valueField] of [['bar', bar, 'total'], ['candle', candle, 'close']]) {
    hoverContext.state.chartKind = kind;
    move({ target: { closest: () => hit }, clientX: 306, clientY: 200 });
    assert.equal(style.transform, 'translate3d(246px, 139px, 0)');
    move({ target: { closest: () => hit }, clientX: 308, clientY: 350 });
    assert.equal(style.transform, 'translate3d(248px, 289px, 0)');
    entry[valueField]++;
    refresh();
    assert.equal(readings.at(-1), 43);
    assert.equal(style.transform, 'translate3d(248px, 289px, 0)');
  }
});

test('widget bottom-left viewSwitcherMenu offers Usage Dashboard launcher', () => {
  const app = read('src', 'electron', 'renderer', 'app.js');
  const css = read('src', 'electron', 'renderer', 'styles.css');
  assert.match(app, /dataset\.action\s*=\s*'open-dashboard'/);
  assert.match(app, /window\.tokenMonitor\.openDashboard\(\)/);
  assert.match(css, /\.view-switcher-menu-separator/);
  assert.match(css, /\.view-switcher-menu-action/);
});

test('dashboard refresh button reuses native stationary spinner markup and invokes ordinary manual refresh', async () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');

  assert.match(html, /id="refreshBtn"[^>]*class="icon-button refresh-button"[^>]*><span class="refresh-button-icon"[^>]*><\/span><span class="refresh-button-spinner"/);
  assert.doesNotMatch(css, /dashRefreshSpin|\.icon-button\.is-refreshing/);
  assert.match(css, /\.icon-button\.refresh-button\s*\{/);

  const silentRefreshBody = /async function refresh\(\)\s*\{([\s\S]*?)\n\}\n\nasync function boot/.exec(js);
  assert.ok(silentRefreshBody, 'silent refresh function exists');
  assert.doesNotMatch(silentRefreshBody[1], /is-refreshing/, 'silent background refreshes must not spin the manual refresh button');

  const classes = new Set();
  const attrs = new Map();
  const refreshBtn = {
    disabled: false,
    classList: {
      toggle(name, on) {
        if (on) classes.add(name);
        else classes.delete(name);
      }
    },
    setAttribute(k, v) { attrs.set(k, v); },
    removeAttribute(k) { attrs.delete(k); }
  };
  const calls = [];
  let timerFn = null;
  const context = {
    els: { refreshBtn },
    state: { history: null, stats: null, motion: 'none' },
    t: (k) => k,
    observeStatsRates: (s) => calls.push(['rates', s]),
    render: () => calls.push(['render']),
    console: { log() {} },
    setTimeout: (fn) => { timerFn = fn; return 1; },
    clearTimeout() {},
    window: {
      tokenMonitor: {
        getStats: async (opts) => {
          calls.push(['getStats', opts]);
          return { periods: { today: { totalTokens: 12 } } };
        },
        getDashboardHistory: async (opts) => {
          calls.push(['getDashboardHistory', opts]);
          return { daily: [{ date: '2026-11-26', tokens: 12 }] };
        }
      }
    }
  };
  vm.runInNewContext(
    `${js.slice(js.indexOf('const REFRESH_BUTTON_FEEDBACK_MS'), js.indexOf('\nlet refreshRunning = false;'))}`,
    context
  );

  await context.manualRefresh();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['getStats', { force: true, feedback: true }],
    ['rates', { periods: { today: { totalTokens: 12 } } }],
    ['render'],
    ['getDashboardHistory', { includeDevices: true }],
    ['render']
  ]);
  assert.equal(refreshBtn.disabled, false);
  assert.equal(classes.has('is-refreshed'), true);
  assert.equal(classes.has('is-refreshing'), false);
  assert.ok(typeof timerFn === 'function');
  timerFn();
  assert.equal(classes.has('is-refreshed'), false);
  assert.equal(attrs.get('aria-label'), 'refreshButton.label');
});

test('a summed subagent card lights up with the link that reaches it', () => {
  const js = read('src/electron/renderer/dashboard/dashboard.js');
  const source = /function topologyFoldHtml\([\s\S]*?\n\}\n[\s\S]*?function topologySubagentFoldHtml\([\s\S]*?\n\}\n/.exec(js)[0];
  const foldHtml = new Function('escapeHtml', 'formatCompact', 't', 'displayColor', 'topologySweepHtml', `${source}\nreturn topologySubagentFoldHtml;`)(
    String, String, (key) => key, String, '');
  const model = require('../../src/electron/renderer/dashboard/dashboardModel');
  const row = (key, projectLabel, extra = {}) => ({
    key, sessionId: key, title: key, client: 'claude', color: '#d97757', projectLabel, totalTokens: 10,
    activityState: 'running', isActive: true, isNativeLocal: true, ...extra
  });
  // The conversation runs in two workspaces, so its own card has no single phase.
  const view = model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] },
    sessions: [row('a', 'website', {
      subagentGroup: true,
      groupRows: [row('a-main', 'website', { groupRole: 'main' }),
        ...Array.from({ length: 13 }, (_, i) => row(`a-${i}`, i % 2 ? 'docs' : 'website', { groupRole: 'subagent' }))]
    }), row('b', 'api')]
  }, { flowMode: 'stagger', workspaceFlowOffsets: new Map() }));
  const [session] = view.endpoints;
  const link = view.endToSub.find((edge) => edge.to === 'more:a');
  assert.equal(session.flowPhase, null);
  assert.equal(link.flowPhase, -1.5);
  assert.match(foldHtml(session, true), /data-flow-phase="-1\.5"/);
  assert.match(foldHtml(session, false), /data-flow-phase="0"/, 'in sync mode every card shares one cycle');
});

test('new list rows fade in one after another, and Live Flow counts each column on its own', () => {
  const js = read('src/electron/renderer/dashboard/dashboard.js');
  const source = /const LIST_MOVE = [\s\S]*?\n\}\n(?=\nlet statCardMeasureCanvas)/.exec(js)[0];
  const animateListSnapshot = new Function('prefersReducedMotion', 'document', 'state', `${source}\nreturn animateListSnapshot;`)(
    () => false, { hidden: false }, { motion: 'data' });
  const delays = (options) => {
    const played = [];
    const row = (parentElement) => ({ parentElement, animate: (_frames, timing) => played.push(timing.delay) });
    const [tools, models] = [{}, {}];
    const rows = [row(tools), row(tools), row(models), row(models)];
    animateListSnapshot({ querySelectorAll: () => rows }, '.row', () => 'new', null, { rowTops: new Map() }, options);
    return played;
  };
  assert.deepEqual(delays(), [0, 8, 16, 24]);
  assert.deepEqual(delays({ perColumn: true, enterDelay: 80, staggerMs: 24 }), [80, 104, 80, 104]);
});

test('dashboard hero removes redundant streak, aligns borderless active status, and stabilizes switching controls', () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');

  assert.doesNotMatch(html, /dashHeroStreak|dashboard\.hero\.streak/);
  assert.doesNotMatch(js, /heroStreak|hero\.streak/);
  assert.match(css, /\.dash-hero-eyebrow\s*\{[^}]*justify-content:\s*space-between/);
  assert.doesNotMatch(css, /\.dash-hero-active\s*\{[^}]*border:\s*1px/);

  // Non-shifting controls: secondary/conditionally hidden groups precede stable primary switches.
  const activityCtrls = /class="dash-activity-controls">([\s\S]*?)<\/div>\s*<\/div>\s*<div id="dashTopology"/.exec(html);
  assert.ok(activityCtrls);
  assert.ok(
    activityCtrls[1].indexOf('id="dashHeatmapMetricControl"') < activityCtrls[1].indexOf('data-control="stageView"'),
    'Live Flow / 3D / 2D stays anchored on the right edge when Tokens / Cost toggles visibility'
  );
  const trendCtrls = /class="dash-control-row">([\s\S]*?)<div id="rangeSelect"/.exec(html);
  assert.ok(trendCtrls);
  assert.ok(
    trendCtrls[1].indexOf('data-control="mode"') < trendCtrls[1].indexOf('data-control="stack"')
    && trendCtrls[1].indexOf('data-control="trendMetric"') < trendCtrls[1].indexOf('data-control="stack"'),
    'Bars / K-line and Tokens / Cost precede By tool / By model so toggling K-line never shifts them sideways'
  );

  // Switch transitions avoid vertical bounce offsets that cause panels to jump.
  const revealBody = /function animateSectionReveal\([\s\S]*?\n\}/.exec(js);
  assert.ok(revealBody);
  assert.doesNotMatch(revealBody[0], /translateY/);
  const listAnimBody = /function animateListSnapshot\([\s\S]*?\n\}\n\nlet statCardMeasureCanvas/.exec(js);
  assert.ok(listAnimBody);
  assert.doesNotMatch(listAnimBody[0], /translateY\(5px\)/);

  // Provider icons stay monochrome while progress bars / limit meters keep brand colors.
  assert.match(css, /\.dash-shell \.row-icon:not\(\.dash-brand-mark, \.tm-ui-mark\)/);
  assert.doesNotMatch(js, /class="[^"]*\brow-icon\b[^"]*"\s+data-c="/);
  assert.doesNotMatch(js, /class="\$\{escapeHtml\(acc\.iconClass\)\}"\s+data-c="/);
  assert.doesNotMatch(js, /els\.drawerIcon\.style\.color\s*=\s*displayColor/);

  // Minimalist 2D compact heatmap + Orbital 3D skyline wiring stay intact with zero native tooltips.
  assert.match(html, /id="dashHeatFooter"/);
  assert.doesNotMatch(html, /id="dashHeat2dInsights"/);
  assert.match(html, /id="dashSkylineStage"/);
  assert.match(html, /data-control="skylineColor"/);
  assert.match(html, /id="skylineReset"/);
  assert.match(css, /\.dash-activity-col\[data-stage="2d"\]\s*\{[^}]*min-height:\s*0/);
  assert.match(css, /\.dash-activity-col\[data-stage="2d"\] \.dash-heatmap-wrap/);
  assert.doesNotMatch(css, /\.dash-heat2d-frame|\.dash-rhythm-track/);
  assert.match(css, /\.dash-skyline-stage/);
  assert.match(css, /\.dash-skyline-canvas-host\.is-panning/);
  assert.doesNotMatch(html, /\stitle=/i);
});

test('dashboard quota motion keys contain no NUL bytes and stay stable across updates', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const context = {};
  vm.runInNewContext(js.slice(js.indexOf('function quotaMotionKey'), js.indexOf('\nfunction renderQuotas')), context);
  const key = context.quotaMotionKey({ key: 'codex:a', name: 'Personal' }, { label: 'Session', windowKey: 'primary' });
  assert.equal(key.includes('\0'), false);
  assert.equal(key.includes('\uFFFD'), false);
  assert.equal(key, context.quotaMotionKey({ key: 'codex:a', name: 'Personal' }, { label: 'Session', windowKey: 'primary' }));
  assert.notEqual(key, context.quotaMotionKey({ key: 'codex:a', name: 'Personal' }, { label: 'Session', windowKey: 'additional' }));
});

test('showHeatTooltip renders DOM-derived dates and labels as plain text', () => {
  const makeNode = () => ({
    textContent: '',
    children: [],
    style: {},
    set innerHTML(_value) { assert.fail('tooltip must use text nodes'); },
    replaceChildren(...nodes) { this.children = nodes; },
    append(...nodes) { this.children.push(...nodes); }
  });
  const tooltip = makeNode();
  const show = dashboardFunction('showHeatTooltip', '\nfunction showRibbonTooltip', {
    els: { tooltip },
    document: { createElement: makeNode },
    longDate: value => value,
    formatCompact: String,
    formatCost: String,
    displayColor: color => color,
    t: key => key,
    positionTooltip() {}
  });

  show('<img src=x>', { tokens: 10, cost: 1, topClient: { label: '<svg>', color: '#fff' } }, {});
  assert.equal(tooltip.children[0].textContent, '<img src=x>');
  assert.equal(tooltip.children.at(-1).children.at(-1).textContent, '<svg>');
  show('2026-11-26', undefined, {});
  assert.equal(tooltip.children.at(-1).textContent, 'dashboard.noRecord');
  show('2026-11-26', { tokens: 0 }, {});
  assert.equal(tooltip.children.at(-1).children.at(-1).textContent, '0');
});

test('an explicitly ambiguous Dashboard row cannot adopt local transcript ownership', () => {
  const reconcile = dashboardFunction('reconcileSyncedSessionOwnership', '\nfunction loadSessionDrawerDetail(', {
    state: { stats: { localDeviceId: 'local' } }
  });
  const page = { sourceDevice: { deviceId: 'local' } };
  const ambiguous = reconcile({ sourceDevice: { ambiguous: true } }, page, { allowAdoptUnowned: true });
  assert.equal(ambiguous.confirmedOwner, false);
  assert.equal(ambiguous.session.sourceDevice.ambiguous, true);
  assert.equal(reconcile({}, page, { allowAdoptUnowned: true }).confirmedOwner, true);
});

test('dashboard handles session-activity pushes, rejects stale snapshots, and includes required scripts and focus accessibility', async () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');

  for (const script of [
    'limits/windowLabels.js',
    'limits/usageItems.js',
    'limits/providerOrder.js',
    'sessionActivityProjection.js',
    'sessionTitleDisplay.js',
    'allTimeSessions.js',
    'providers/reasonix/sessionGuard.js',
    'sessionRows.js'
  ]) {
    assert.ok(html.includes(script), `dashboard.html must load ${script}`);
  }

  assert.match(css, /:focus-visible\s*\{/);
  assert.match(js, /function handleKeyboardClick/);
  assert.match(js, /class="dash-session-row[^"]*"[^>]*tabindex="0"\s+role="button"/);
  assert.match(js, /class="dash-bd-row"[^>]*tabindex="0"\s+role="button"/);

  const sessionActivityProjection = require('../../src/shared/sessionActivityProjection');
  let renders = 0;
  let rateCalls = 0;
  let rateResets = 0;
  let allTimeAttached = null;
  let ensured = 0;
  let invalidated = 0;
  let syncedFetchArgs = [];
  let pushHandler = null;

  const baseStats = {
    snapshot: { id: 10, source: 1 },
    periods: {
      today: {
        totalTokens: 100,
        sessions: {
          'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 100, lastUsedAt: '2026-11-26T10:00:00.000Z' }
        }
      },
      month: { totalTokens: 100, sessions: {} },
      allTime: { totalTokens: 100 }
    }
  };
  const newerPushStats = {
    snapshot: { id: 12, source: 1 },
    periods: baseStats.periods
  };
  const stalePullStats = {
    snapshot: { id: 11, source: 1 },
    periods: { today: { totalTokens: 50, sessions: {} } }
  };

  const context = {
    state: { periodKey: 'allTime', streamConnected: false, motion: 'none', stats: null, settings: {} },
    sessionActivityProjectionApi: sessionActivityProjection,
    sessionTitleDisplayApi: null,
    allTimeSessionsApi: {
      createAllTimeSessionsLoader: () => ({
        invalidate() { invalidated += 1; },
        attach(s) { allTimeAttached = s; return s; },
        ensure() { ensured += 1; }
      })
    },
    deviceRateTracker: { reset() { rateResets += 1; } },
    rateHistory: { reset() { rateResets += 1; } },
    deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    document: { hidden: false },
    refreshQueued: false,
    dashboardReady: false,
    scheduleDashboardRefresh() {},
    observeStatsRates() { rateCalls += 1; },
    render() { renders += 1; },
    reducedMotionMedia: null,
    window: {
      tokenMonitor: {
        getSyncedFixedPeriod(id, source, period) {
          syncedFetchArgs.push([id, source, period]);
          return Promise.resolve({
            detailsAvailable: true,
            period: {
              sessions: {
                'codex:omitted': { client: 'codex', sessionId: 'omitted', title: 'Paged Session', totalTokens: 200 }
              }
            }
          });
        },
        onStatsPush(fn) { pushHandler = fn; }
      }
    }
  };
  const slice = js.slice(js.indexOf('let localSessionActivity = null;'), js.indexOf('\nfunction renderNow('))
    + '\n'
    + js.slice(js.indexOf('window.tokenMonitor.onStatsPush?.'), js.indexOf('\nreducedMotionMedia?.addEventListener'));
  vm.runInNewContext(slice, context);

  // Initial stamped push is accepted
  pushHandler({ event: 'stats', data: { stats: baseStats, reason: 'local' } });
  assert.equal(context.state.stats.snapshot.id, 10);
  assert.equal(invalidated, 1);
  assert.equal(ensured, 1);
  assert.equal(rateCalls, 1);
  assert.equal(allTimeAttached?.snapshot?.id, 10);

  // session-activity patch updates stats without re-running observeStatsRates
  const ratesBeforePatch = rateCalls;
  const rendersBeforePatch = renders;
  pushHandler({
    event: 'session-activity',
    data: {
      snapshot: { id: 10, source: 1 },
      patch: {
        observations: [{
          client: 'codex',
          sessionId: 's1',
          liveActivity: { state: 'running', observedAt: '2026-11-26T10:00:05.000Z' }
        }],
        nativeSessions: {}
      }
    }
  });
  assert.equal(rateCalls, ratesBeforePatch);
  assert.equal(renders, rendersBeforePatch + 1);
  assert.equal(context.state.stats.periods.today.sessionActivity['codex:s1']?.state, 'running');

  // Newer push advances accepted snapshot id to 12; a stale pull (id 11) must be rejected
  pushHandler({ event: 'stats', data: { stats: newerPushStats, reason: 'hub' } });
  assert.equal(context.applyIncomingStats(stalePullStats, { expectedPushSeq: 1 }), false);
  assert.equal(context.state.stats.snapshot.id, 12);
  assert.equal(context.state.streamConnected, true);

  // Omitted Hub sessions trigger snapshot-bound getSyncedFixedPeriod read and merge into period sessions
  context.state.periodKey = 'today';
  context.applyIncomingStats({
    snapshot: { id: 13, source: 1 },
    sessionDetailsOmitted: { today: 3 },
    fixedRangeRevisions: { 'dev-1': 'rev-1' },
    periods: { today: { totalTokens: 500, sessions: {} } }
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(syncedFetchArgs, [[13, 1, 'today']]);
  assert.ok(context.state.stats.periods.today.sessions['codex:omitted']);

  // Switching to a newer hub source resets rate trackers and clears stale Hub pages
  assert.equal(context.applyIncomingStats({ snapshot: { id: 1, source: 2 }, periods: baseStats.periods }), true);
  assert.equal(context.state.stats.snapshot.source, 2);
  assert.ok(rateResets >= 2);
});

test('remote sessions never read local transcripts, delayed Hub A history is fenced, and open drawer title redacts immediately', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const sessionTitleDisplay = require('../../src/electron/sessionTitleDisplay');

  // 1. Remote session guard + openDrawer + title redaction on settings push + Hub A/B history race
  const detailCalls = [];
  const drawerBody = { innerHTML: '' };
  const drawerTitle = { textContent: '' };
  const drawerSubtitle = { textContent: '' };
  let settingsHandler = null;

  const context = {
    state: {
      periodKey: 'today',
      selectedDeviceId: 'all',
      history: { daily: [{ date: '2026-11-26', tokens: 10 }] },
      stats: { localDeviceId: 'mac-local', snapshot: { id: 1, source: 1 }, periods: { today: { totalTokens: 10, sessions: { 'codex:s1': { client: 'codex', sessionId: 's1', title: 'Secret Title', totalTokens: 10 } } } } },
      settings: { deviceId: 'mac-local', sessionTitlesEnabled: true, hubMode: 'client', hubUrl: 'https://hub-a' },
      motion: 'none',
      drawer: null,
      locale: 'en'
    },
    els: {
      drawer: { dataset: {}, showPopover() {}, matches() { return false; } },
      drawerScrim: { classList: { remove() {}, add() {} } },
      drawerIcon: { className: '', style: {} },
      drawerTitle,
      drawerSubtitle,
      drawerBody,
      tooltip: { classList: { contains() { return true; } } },
      refreshBtn: { classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, disabled: false },
      body: { classList: { toggle() {} } }
    },
    fixedPeriodRangesApi: require('../../src/electron/renderer/fixedPeriodRanges'),
    modelApi: { computeSessionDetailAnatomy: () => ({ segments: [] }) },
    sessionTitleDisplayApi: sessionTitleDisplay,
    sessionActivityProjectionApi: null,
    allTimeSessionsApi: null,
    tokenRateApi: null,
    charts: { clientColors: {} },
    deviceRateTracker: { getSample() { return null; }, reset() {}, observe() {} },
    rateHistory: { getSamples() { return []; }, reset() {}, observe() {} },
    deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    dashboardReady: true,
    document: { hidden: false },
    escapeHtml: (s) => String(s ?? ''),
    formatCompact: String,
    formatCost: String,
    applySwatchColors() {},
    applyAppearance() {},
    handleKeyboardClick() {},
    drawerStatGrid: () => '<div></div>',
    drawerRequestToken: 0,
    applyReduceMotionPreference() {},
    render() {},
    scheduleDashboardRefresh() {},
    i18n: { resolveLocale: () => 'en' },
    compactTokenApi: { normalizeCompactTokenUnits: (v) => v },
    navigator: { languages: ['en'] },
    reducedMotionMedia: null,
    console: { log() {} },
    setTimeout,
    clearTimeout,
    t: (k) => k,
    window: {
      tokenMonitor: {
        getSessionDetail(args) {
          detailCalls.push(args);
          return Promise.resolve({ found: false });
        },
        onSettingsPush(fn) { settingsHandler = fn; },
        getDashboardHistory: async () => ({ daily: [{ date: '2026-11-26', tokens: 999 }] }),
        getStats: async () => ({ snapshot: { id: 1, source: 1 }, periods: {} })
      }
    }
  };
  const openDrawerSlice = js.slice(js.indexOf('function closeDrawer('), js.indexOf('\nfunction renderNow('))
    + '\n'
    + js.slice(js.indexOf('function observeStatsRates('), js.indexOf('\nasync function boot('))
    + '\n'
    + js.slice(js.indexOf('window.tokenMonitor.onSettingsPush?.'), js.indexOf('\nwindow.tokenMonitor.onStatsPush?.'));
  vm.runInNewContext(openDrawerSlice, context);

  // Remote session (matching local ID s1!) must NOT invoke getSessionDetail
  context.openDrawer({
    kind: 'session',
    session: { client: 'codex', sessionId: 's1', title: 'Remote Title', projectLabel: 'Repo', clientLabel: 'Codex', sourceDevice: { deviceId: 'linux-remote', name: 'Linux' } }
  });
  assert.equal(detailCalls.length, 0);

  // Local session invokes getSessionDetail and holds a Secret Title
  context.openDrawer({
    kind: 'session',
    session: { client: 'codex', sessionId: 's1', title: 'Secret Title', projectLabel: 'Repo', clientLabel: 'Codex', sourceDevice: { deviceId: 'mac-local', name: 'Mac' } }
  });
  assert.equal(detailCalls.length, 1);
  assert.equal(drawerTitle.textContent, 'Secret Title');

  // Disabling session titles via settings push immediately redacts open drawer title & stats
  settingsHandler({ sessionTitlesEnabled: false });
  assert.equal(drawerTitle.textContent, 'Repo');
  assert.equal(context.state.stats.periods.today.sessions['codex:s1'].title, undefined);

  // Delayed Hub A history + stats response is rejected after Hub B stats push lands mid-flight
  let resolveHubAHistory;
  context.window.tokenMonitor.getDashboardHistory = () => new Promise((r) => { resolveHubAHistory = r; });
  context.window.tokenMonitor.getStats = async () => ({ snapshot: { id: 2, source: 1 }, periods: { today: { totalTokens: 11 } } });
  const pendingRefresh = context.refresh();
  await new Promise((r) => setTimeout(r, 0));
  // Hub B (source: 2) arrives while Hub A's history promise is still pending
  assert.equal(context.applyIncomingStats({ snapshot: { id: 1, source: 2 }, periods: { today: { totalTokens: 222 } } }), true);
  context.state.history = { daily: [{ date: '2026-11-26', tokens: 222 }] };
  resolveHubAHistory({ daily: [{ date: '2026-11-25', tokens: 11 }] });
  await pendingRefresh;
  assert.equal(context.state.drawer, null, 'source change dismisses the previous session drawer');
  assert.equal(context.state.history.daily[0].tokens, 222, 'Hub A delayed history must not overwrite Hub B history');
  assert.equal(context.state.stats.snapshot.source, 2);
});

test('Attribution says "no usage history" only for confirmed zero usage', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const breakdown = { innerHTML: '' };
  const summary = { textContent: '' };
  const context = {
    els: { breakdown, breakdownSummary: summary },
    state: { breakdownMode: 'both', locale: 'en' },
    lastBreakdownStructureSig: '',
    escapeHtml: (s) => String(s ?? ''),
    t: (k) => k
  };
  vm.runInNewContext(js.slice(js.indexOf('function renderBreakdown('), js.indexOf('\nfunction captureListSnapshot(')), context);
  vm.runInNewContext(js.slice(js.indexOf('function ghostBar('), js.indexOf('\nfunction ghostTopologyNodeHtml')), context);
  const ghosts = () => breakdown.innerHTML.match(/dash-bd-row is-ghost/g)?.length || 0;

  context.renderBreakdown({ hero: { accountingStatus: 'ready', tokens: 0 }, tools: [], models: [] });
  assert.equal(summary.textContent, 'dashboard.empty');
  assert.equal(ghosts(), 6);
  context.renderBreakdown({ hero: { accountingStatus: 'ready', tokens: 0, cost: 2.5 }, tools: [], models: [] });
  assert.equal(summary.textContent, '');

  // Usage without breakdown detail, or not yet accounted, must not claim there is no history.
  context.renderBreakdown({ hero: { accountingStatus: 'ready', tokens: 40 }, tools: [], models: [] });
  assert.equal(summary.textContent, '');
  assert.equal(ghosts(), 6);
  context.renderBreakdown({ hero: { accountingStatus: 'unavailable', tokens: 0 }, tools: [], models: [] });
  assert.equal(summary.textContent, '');

  // A filtered-out kind with data in the other kind is not "no history" either.
  context.state.breakdownMode = 'model';
  context.renderBreakdown({ hero: { accountingStatus: 'ready', tokens: 40 }, tools: [{ id: 'codex', tokens: 40 }], models: [] });
  assert.equal(summary.textContent, '');
  assert.equal(ghosts(), 5);
});

test('renderQuotas renders expired plan status without meter, hover refresh handles quotes, rate expiry clears idle topology rates, and ledger matches chart range and focus', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const charts = require('../../src/electron/renderer/usageCharts');
  const tokenRate = require('../../src/electron/renderer/tokenRatePresentation');

  // 1. Expired MiMo plan renders localized Expired text with no meter track
  const quotasEl = { innerHTML: '', scrollTop: 0, querySelectorAll: () => [] };
  const qCountEl = { textContent: '' };
  const quotaContext = {
    els: { quotas: quotasEl, quotasCount: qCountEl },
    state: { settings: {}, locale: 'en', motion: 'none' },
    charts,
    homeLimitMotion: null,
    lastQuotasStructureSig: '',
    escapeHtml: (s) => String(s ?? ''),
    applySwatchColors() {},
    displayColor: (c) => c,
    formatResetShort: () => '',
    window: { TokenMonitorHomeOverview: require('../../src/electron/renderer/homeOverview') },
    formatQuotaWindowLabel: (w) => w.label || w.kind,
    t: (k) => (k === 'limits.mimo.planExpired' ? 'Expired' : k)
  };
  vm.runInNewContext(js.slice(js.indexOf('function quotaWindowFlags'), js.indexOf('\nfunction sessionStateIconHtml')), quotaContext);
  vm.runInNewContext(js.slice(js.indexOf('function ghostBar('), js.indexOf('\nfunction ghostTopologyNodeHtml')), quotaContext);

  // Empty quotas show the ghost rows again after accounts come and go.
  const ghostQuotas = () => quotasEl.innerHTML.match(/home-limit-account is-ghost/g)?.length || 0;
  quotaContext.renderQuotas({ quotas: [] });
  assert.equal(ghostQuotas(), 3);
  assert.equal(qCountEl.textContent, 'dashboard.quotas.empty');
  quotaContext.renderQuotas({ quotas: [{ key: 'codex:0', providerId: 'codex', name: 'Codex', windows: [] }] });
  assert.equal(ghostQuotas(), 0);
  quotaContext.renderQuotas({ quotas: [] });
  assert.equal(ghostQuotas(), 3);

  quotaContext.renderQuotas({
    quotas: [{
      key: 'mimo:1',
      providerId: 'mimo',
      name: 'MiMo',
      windows: [{ kind: 'billing', label: 'Token Plan', planStatus: 'expired', showMeter: false, remainingPercent: null, fillPercent: 0 }]
    }]
  });
  assert.match(quotasEl.innerHTML, />Expired</);
  assert.doesNotMatch(quotasEl.innerHTML, /home-limit-track/);
  assert.doesNotMatch(quotasEl.innerHTML, /0%/);

  // A quota can cross warning thresholds without rebuilding its row.
  const win = { windowKey: 'weekly', kind: 'weekly', remainingPercent: 28, fillPercent: 28 };
  const account = { key: 'codex:1', providerId: 'codex', name: 'Codex', color: '#52a4aa', windows: [win] };
  const overview = { quotas: [account] };
  quotaContext.renderQuotas(overview);
  assert.match(quotasEl.innerHTML, /data-limit-color="#52a4aa"/);
  assert.match(quotasEl.innerHTML, /class="home-list-value"[^>]*>28%</);
  assert.doesNotMatch(quotasEl.innerHTML, /data-limit-accent/);

  const createClasses = () => {
    const classes = new Set();
    return {
      contains: (name) => classes.has(name),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name)
    };
  };
  const value = { classList: createClasses(), setAttribute() {} };
  const row = {
    dataset: { limitMotionKey: quotaContext.quotaMotionKey(account, win) },
    classList: createClasses(),
    querySelector: (selector) => selector === '.home-list-value' ? value : null,
    setAttribute() {},
    removeAttribute() {}
  };
  quotasEl.querySelectorAll = () => [row];
  const mounted = quotasEl.innerHTML;
  for (const remaining of [15, 0, 20, 38]) {
    Object.assign(win, { remainingPercent: remaining, fillPercent: remaining });
    quotaContext.renderQuotas(overview);
    assert.equal(quotasEl.innerHTML, mounted);
    assert.equal(value.textContent, `${remaining}%`);
    assert.equal(value.classList.contains('home-limit-value-low'), remaining === 15);
    assert.equal(value.classList.contains('home-limit-value-critical'), remaining === 0);
    assert.equal(row.classList.contains('is-exhausted'), remaining === 0);
  }

  Object.assign(win, { remainingPercent: 0, fillPercent: 0 });
  for (const enabled of [false, true]) {
    quotaContext.state.settings.dashboardHighlightLowLimits = enabled;
    quotaContext.renderQuotas(overview);
    assert.equal(quotasEl.innerHTML, mounted);
    assert.equal(value.textContent, '0%');
    assert.equal(value.classList.contains('home-limit-value-critical'), enabled);
    assert.equal(row.classList.contains('is-exhausted'), enabled);
  }

  // 2. Quoted workspace ID in refreshActiveHover uses dataset lookup and does not throw
  let focusedNode = null;
  let tooltipHead = null;
  const quotedNode = { dataset: { topoKind: 'hub', topoId: 'ws:client "a"' } };
  const hoverContext = {
    activeHover: { kind: 'topo', nodeKind: 'hub', nodeId: 'ws:client "a"' },
    state: { stageView: 'flow', overview: {} },
    els: {
      tooltip: { matches: () => true, classList: { contains: () => false } },
      topology: { querySelectorAll: () => [quotedNode] }
    },
    findByDataset: (root, _sel, pred) => root.querySelectorAll().find(pred) || null,
    applyTopologyFocus: (k, id) => { focusedNode = `${k}:${id}`; },
    showTopologyTooltip: (_k, id) => { tooltipHead = id; }
  };
  vm.runInNewContext(js.slice(js.indexOf('function refreshActiveHover'), js.indexOf('\nlet localSessionActivity')), hoverContext);
  hoverContext.refreshActiveHover();
  assert.equal(focusedNode, 'hub:ws:client "a"');
  assert.equal(tooltipHead, 'ws:client "a"');

  // 3. Per-device measured velocity excludes idle samples from currentLiveRatesByDevice and schedules expiry repaint
  let scheduledTimer = null;
  const timers = [];
  let nowVal = 1_760_000_000_000;
  const realDateNow = Date.now;
  Date.now = () => nowVal;
  try {
    const rateContext = {
      Date: { now: () => nowVal },
      tokenRateApi: tokenRate,
      deviceRateTracker: tokenRate.createLiveTokenRateGroupTracker({ now: () => nowVal, activeMs: 12_000 }),
      rateHistory: tokenRate.createLiveTokenRateHistory({ now: () => nowVal }),
      deviceRateTrackers: new Map(),
      rateExpiryTimer: null,
      state: { stats: { localDeviceId: 'dev-1' }, motion: 'update' },
      document: { hidden: false },
      render() {},
      setTimeout(fn, ms) { const h = { fn, ms }; scheduledTimer = h; timers.push(h); return h; },
      clearTimeout() {}
    };
    // Patch createLiveTokenRateGroupTracker now option inside observeStatsRates context via Date.now mock
    vm.runInNewContext(js.slice(js.indexOf('function scheduleRateExpiry'), js.indexOf('\nconst REFRESH_BUTTON_FEEDBACK_MS')), rateContext);
    rateContext.observeStatsRates({
      devices: [
        {
          deviceId: 'dev-1',
          periods: {
            today: {
              timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0,
              modelThroughput: { m1: { timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0 }, m2: { timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0 } }
            }
          }
        },
        { deviceId: 'dev-2', periods: { today: { timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0 } } }
      ]
    });
    nowVal += 1000;
    rateContext.observeStatsRates({
      devices: [
        {
          deviceId: 'dev-1',
          periods: {
            today: {
              timedOutputTokens: 150, timedTokens: 600, timedDurationMs: 1000,
              modelThroughput: { m1: { timedOutputTokens: 150, timedTokens: 600, timedDurationMs: 1000 }, m2: { timedOutputTokens: 150, timedTokens: 600, timedDurationMs: 1000 } }
            }
          }
        },
        { deviceId: 'dev-2', periods: { today: { timedOutputTokens: 100, timedTokens: 400, timedDurationMs: 1000 } } }
      ]
    });
    assert.deepEqual(JSON.parse(JSON.stringify(rateContext.currentLiveRatesByDevice())), { 'dev-1': 150, 'dev-2': 100 });
    assert.equal(scheduledTimer.ms, 8_020, 'repaint when device rates go idle');
    const tracker = rateContext.deviceRateTrackers.get('dev-1').cardTracker;
    nowVal += 7_999;
    assert.equal(tracker.getSample().idle, false);
    nowVal += 1;
    assert.equal(tracker.getSample().idle, true);
    assert.equal(rateContext.deviceRateTrackers.get('dev-1').tracker.getSample().idle, false);
    nowVal += 4_000;
    assert.deepEqual(JSON.parse(JSON.stringify(rateContext.currentLiveRatesByDevice())), {}, 'retained readings do not drive active flows');
    rateContext.scheduleRateExpiry();
    assert.ok(scheduledTimer.ms > 0, 'repaint remains scheduled after the device rate goes idle');
    nowVal += 167_999;
    assert.equal(tracker.getSample().speed, 150);
    nowVal += 1;
    assert.equal(tracker.getSample(), null);
  } finally {
    Date.now = realDateNow;
  }

  // 4. Ledger calendar range excludes old November 10 from 7-day range on November 26 + focus preserved across rebuilds
  let focusCalls = 0;
  const focusTarget = { dataset: { day: '2026-11-26' }, closest: () => focusTarget };
  const rebuiltFocusTarget = { dataset: { day: '2026-11-26' }, addEventListener() {}, focus() { focusCalls += 1; } };
  const ledgerEl = {
    innerHTML: '',
    contains: (el) => el === focusTarget,
    querySelectorAll: (sel) => (sel.includes('data-day') ? [rebuiltFocusTarget] : [])
  };
  const legendRow = { dataset: { legendKey: 'codex' }, closest: () => legendRow };
  const rebuiltLegendRow = { dataset: { legendKey: 'codex' }, focus() { focusCalls += 1; }, addEventListener() {} };
  const legendEl = {
    innerHTML: '',
    contains: (el) => el === legendRow,
    querySelectorAll: () => [rebuiltLegendRow]
  };
  const uiContext = {
    els: { dailyLedger: ledgerEl, ledgerMeta: { textContent: '' }, legend: legendEl },
    state: { range: '7', soloKey: null, trendMetric: 'tokens' },
    charts,
    document: { activeElement: focusTarget },
    todayKey: () => '2026-11-26',
    shortDate: (d) => d,
    escapeHtml: (s) => String(s ?? ''),
    formatCompact: String,
    formatCost: String,
    displayColor: (c) => c,
    colorFor: () => '#fff',
    applySwatchColors() {},
    openDrawer() {},
    renderTrends() {},
    t: (k) => k
  };
  vm.runInNewContext(js.slice(js.indexOf('function findByDataset'), js.indexOf('\nfunction renderTrends')), uiContext);
  uiContext.renderDailyLedger({
    dailyLedger: [
      { date: '2026-11-26', tokens: 300, cost: 1, deltaPercent: null },
      { date: '2026-11-10', tokens: 100, cost: 0.5, deltaPercent: null }
    ]
  });
  assert.match(ledgerEl.innerHTML, /2026-11-26/);
  assert.doesNotMatch(ledgerEl.innerHTML, /2026-11-10/);
  assert.equal(focusCalls, 1, 'keyboard focus should restore onto matching rebuilt ledger row');

  uiContext.document.activeElement = legendRow;
  uiContext.renderLegend({ keys: ['codex'], bars: [{ segments: [{ key: 'codex', value: 10 }] }] });
  assert.equal(focusCalls, 2, 'keyboard focus should restore onto matching rebuilt legend row');

  uiContext.renderDailyLedger({
    dailyLedger: [
      { date: '2026-11-26', tokens: 0, cost: 0, deltaPercent: -100 },
      { date: '2026-11-25', tokens: 100, cost: 0.5, deltaPercent: null }
    ]
  }, 'model', new Set(['gpt-5']));
  assert.match(ledgerEl.innerHTML, /data-day="2026-11-26"/);
  assert.match(ledgerEl.innerHTML, /-100%/);

  uiContext.renderDailyLedger({
    dailyLedger: [{ date: '2026-11-26', tokens: 0, cost: 0, deltaPercent: null }]
  }, 'model', new Set(['gpt-5']));
  assert.match(ledgerEl.innerHTML, /dashboard.filter.empty/);

  // Pending history load renders ghost rows without claiming no history yet.
  uiContext.state.history = null;
  uiContext.renderDailyLedger({ dailyLedger: [] });
  assert.equal(uiContext.els.ledgerMeta.textContent, '');
  assert.match(ledgerEl.innerHTML, /dash-ledger-row is-head/);
  assert.match(ledgerEl.innerHTML, /dash-ghost-list--ledger/);
  assert.equal((ledgerEl.innerHTML.match(/dash-ledger-row is-ghost/g) || []).length, 5);

  // Confirmed empty history shows the quiet empty status in the ledger head beside the ghosts.
  uiContext.state.history = { daily: [] };
  uiContext.renderDailyLedger({ dailyLedger: [] });
  assert.equal(uiContext.els.ledgerMeta.textContent, 'dashboard.empty');
  assert.equal((ledgerEl.innerHTML.match(/dash-ledger-row is-ghost/g) || []).length, 5);

  // History outside the selected 7-day window also renders the ghost ledger without falsely claiming no history.
  uiContext.renderDailyLedger({
    dailyLedger: [{ date: '2026-09-01', tokens: 500, cost: 2, deltaPercent: null }]
  });
  assert.equal(uiContext.els.ledgerMeta.textContent, '');
  assert.equal((ledgerEl.innerHTML.match(/dash-ledger-row is-ghost/g) || []).length, 5);
});

test('Dashboard Trends renders static ghost bars/candles when empty while keeping filter empty states', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  let chartMarkup = '';
  const legendEl = { innerHTML: 'stale' };
  const ctx = {
    els: { chart: { clientWidth: 800, clientHeight: 280 }, legend: legendEl },
    state: {
      tab: 'trends',
      mode: 'bars',
      range: '7',
      stackBy: 'client',
      trendMetric: 'tokens',
      trendSelection: { client: new Set(), model: new Set() },
      motion: 'none',
      chartKind: null,
      chartModel: { stale: true }
    },
    lastRenderedTab: 'trends',
    prefersReducedMotion: () => true,
    chartSize: () => ({ w: 800, h: 280 }),
    todayKey: () => '2026-11-26',
    shortDate: (d) => d.slice(5),
    axisEvery: (list) => Math.max(1, Math.ceil(list.length / 9)),
    escapeHtml: (s) => String(s ?? ''),
    patchDashboardMarkup: (_el, html) => { chartMarkup = html; return true; },
    t: (k) => k
  };
  vm.runInNewContext(js.slice(js.indexOf('function renderTrends('), js.indexOf('\nfunction breakdownSessionMeta(')), ctx);

  ctx.renderTrends([]);
  assert.match(chartMarkup, /dash-subs-ghost-chart/);
  assert.equal((chartMarkup.match(/dash-subs-ghost-bar/g) || []).length, 7);
  assert.equal(ctx.state.chartModel, null);
  assert.equal(legendEl.innerHTML, '');

  // Padded unrecorded days (history exists outside the selected window) also use the ghost chart.
  const paddedWindow = Array.from({ length: 7 }, (_, i) => ({
    date: `2026-11-${String(20 + i).padStart(2, '0')}`,
    hasRecord: false,
    tokens: 0,
    cost: 0
  }));
  chartMarkup = '';
  ctx.renderTrends(paddedWindow);
  assert.equal((chartMarkup.match(/dash-subs-ghost-bar/g) || []).length, 7);

  ctx.state.mode = 'kline';
  ctx.state.range = '30';
  chartMarkup = '';
  ctx.renderTrends(paddedWindow);
  assert.equal((chartMarkup.match(/dash-trend-ghost-wick/g) || []).length, 24);
  assert.equal((chartMarkup.match(/dash-trend-ghost-body/g) || []).length, 24);

  ctx.state.trendSelection.client.add('codex');
  ctx.renderTrends([{ date: '2026-11-26', tokens: 0, cost: 0 }]);
  assert.match(chartMarkup, /dash-trend-filter-empty/);
});

test('dashboard guards synced ambiguous transcripts, native activity redaction, source-switch refresh, and aggregate rate fallback', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const dashboardModel = require('../../src/electron/renderer/dashboard/dashboardModel');
  const { projectSessionDeviceStats } = require('../../src/electron/sessionDeviceSources');
  const sessionTitleDisplay = require('../../src/electron/sessionTitleDisplay');
  const sessionActivityProjection = require('../../src/shared/sessionActivityProjection');
  const tokenRate = require('../../src/electron/renderer/tokenRatePresentation');

  const detailCalls = [];
  const drawerBody = { innerHTML: '' };
  const drawerTitle = { textContent: '' };
  const drawerSubtitle = { textContent: '' };
  let resolvePage = null;
  let settingsHandler = null;
  let statsHandler = null;
  let scheduledFrames = [];
  let resolveHubAHistory = null;
  let historyFetchCount = 0;

  const rawTwoDeviceStats = {
    localDeviceId: 'mac-local',
    snapshot: { id: 20, source: 1 },
    sessionDetailsOmitted: { today: 1 },
    fixedRangeRevisions: { 'linux-remote': 'rev-1' },
    devices: [
      {
        deviceId: 'mac-local',
        displayName: 'MacBook',
        platform: 'darwin',
        periods: {
          today: {
            totalTokens: 200,
            sessions: {
              'codex:shared': { client: 'codex', sessionId: 'shared', totalTokens: 50 },
              'codex:local-only': { client: 'codex', sessionId: 'local-only', totalTokens: 150 }
            }
          }
        }
      },
      {
        deviceId: 'linux-remote',
        displayName: 'Linux',
        platform: 'linux',
        periods: {
          today: {
            totalTokens: 50,
            sessions: {
              'codex:shared': { client: 'codex', sessionId: 'shared', totalTokens: 50 }
            }
          }
        }
      }
    ],
    periods: {
      today: {
        totalTokens: 250,
        sessions: {
          'codex:shared': { client: 'codex', sessionId: 'shared', title: 'Shared Session', totalTokens: 100 },
          'codex:local-only': { client: 'codex', sessionId: 'local-only', title: 'Local Only Session', totalTokens: 150 },
          'codex:paged-shared': {
            client: 'codex',
            sessionId: 'paged-shared',
            title: 'Inline Local Stamp',
            totalTokens: 60,
            sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
          }
        }
      }
    }
  };
  const projected = projectSessionDeviceStats(rawTwoDeviceStats, 'mac-local');

  const context = {
    state: {
      periodKey: 'today',
      selectedDeviceId: 'all',
      history: { daily: [{ date: '2026-11-25', tokens: 11 }] },
      stats: projected,
      settings: { deviceId: 'mac-local', sessionTitlesEnabled: true, hubMode: 'client', hubUrl: 'https://hub-a' },
      statsMode: 'sync',
      motion: 'none',
      drawer: null,
      locale: 'en'
    },
    els: {
      drawer: { dataset: {}, showPopover() {}, matches() { return false; } },
      drawerScrim: { classList: { remove() {}, add() {} } },
      drawerIcon: { className: '', style: {} },
      drawerTitle,
      drawerSubtitle,
      drawerBody,
      tooltip: { classList: { contains() { return true; } } },
      refreshBtn: { classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, disabled: false },
      body: { classList: { toggle() {} } }
    },
    fixedPeriodRangesApi: require('../../src/electron/renderer/fixedPeriodRanges'),
    modelApi: dashboardModel,
    sessionTitleDisplayApi: sessionTitleDisplay,
    sessionActivityProjectionApi: sessionActivityProjection,
    allTimeSessionsApi: null,
    tokenRateApi: null,
    charts: { clientColors: {} },
    deviceRateTracker: { getSample() { return null; }, reset() {}, observe() {} },
    rateHistory: { getSamples() { return []; }, reset() {}, observe() {} },
    deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    dashboardReady: true,
    dashboardRefreshFrame: 0,
    document: { hidden: false },
    requestAnimationFrame(cb) {
      scheduledFrames.push(cb);
      return scheduledFrames.length;
    },
    cancelAnimationFrame() {
      scheduledFrames = [];
    },
    escapeHtml: (s) => String(s ?? ''),
    formatCompact: String,
    formatCost: String,
    applySwatchColors() {},
    applyAppearance() {},
    handleKeyboardClick() {},
    drawerStatGrid: () => '<div></div>',
    drawerRequestToken: 0,
    applyReduceMotionPreference() {},
    render() {},
    i18n: { resolveLocale: () => 'en' },
    compactTokenApi: { normalizeCompactTokenUnits: (v) => v },
    navigator: { languages: ['en'] },
    reducedMotionMedia: null,
    console: { log() {} },
    setTimeout,
    clearTimeout,
    t: (k) => k,
    window: {
      tokenMonitor: {
        getSessionDetail(args) {
          detailCalls.push(args);
          return Promise.resolve({ found: false });
        },
        getSyncedFixedPeriod: () => new Promise((r) => { resolvePage = r; }),
        onSettingsPush(fn) { settingsHandler = fn; },
        onStatsPush(fn) { statsHandler = fn; },
        getDashboardHistory: () => {
          historyFetchCount += 1;
          if (historyFetchCount === 1) {
            return new Promise((r) => { resolveHubAHistory = r; });
          }
          return Promise.resolve({ daily: [{ date: '2026-11-26', tokens: 222 }] });
        },
        getStats: async () => ({ snapshot: { id: 1, source: 3 }, periods: { today: { totalTokens: 222 } } })
      }
    }
  };

  const slice = js.slice(js.indexOf('function closeDrawer('), js.indexOf('\nfunction renderNow('))
    + '\n'
    + js.slice(js.indexOf('function scheduleDashboardRefresh('), js.indexOf('\nfunction handleDashboardVisibilityChange('))
    + '\n'
    + js.slice(js.indexOf('function observeStatsRates('), js.indexOf('\nasync function boot('))
    + '\n'
    + js.slice(js.indexOf('window.tokenMonitor.onSettingsPush?.'), js.indexOf('\nreducedMotionMedia?.addEventListener'));
  vm.runInNewContext(slice, context);

  // 1A. Held-pending paged ownership check: inline local stamp defers transcript IPC until paging resolves
  context.openDrawer({
    kind: 'session',
    session: context.state.stats.periods.today.sessions['codex:paged-shared']
  });
  await Promise.resolve();
  assert.equal(drawerTitle.textContent, 'Inline Local Stamp', 'summary drawer renders while ownership is pending');
  assert.equal(detailCalls.length, 0, 'transcript IPC must defer while synced ownership page is pending');
  assert.equal(typeof resolvePage, 'function');
  const finishPage1 = resolvePage;
  resolvePage = null;
  const currentInline = context.state.stats.periods.today.sessions['codex:paged-shared'];
  context.state.stats.periods.today.sessions['codex:paged-shared'] = {
    ...currentInline, sourceDevice: { ambiguous: true }
  };
  finishPage1({
    detailsAvailable: true,
    period: {
      sessions: {
        'codex:paged-shared': {
          client: 'codex',
          sessionId: 'paged-shared',
          title: 'Paged Local Stamp',
          totalTokens: 60,
          sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
        },
        'codex:local-only': {
          client: 'codex',
          sessionId: 'local-only',
          title: 'Local Only Session',
          totalTokens: 150,
          sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
        }
      }
    }
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(context.state.stats.periods.today.sessions['codex:paged-shared'].sourceDevice?.ambiguous, true, 'inline ambiguity must survive the page merge');
  assert.equal(context.state.drawer.session.sourceDevice?.ambiguous, true);
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/);
  assert.equal(detailCalls.length, 0, 'a local stamp in the raw page must not override merged ambiguity');

  // 1B. Held-pending drawer opens transcript IPC once paging confirms positive local ownership for current snapshot
  context.applyIncomingStats({
    ...projected,
    snapshot: { id: 21, source: 1 },
    sessionDetailsOmitted: { today: 1 },
    fixedRangeRevisions: { 'linux-remote': 'rev-2' }
  });
  context.openDrawer({
    kind: 'session',
    session: {
      ...projected.periods.today.sessions['codex:local-only'],
      key: 'codex:local-only',
      title: 'Local Only Session'
    }
  });
  await Promise.resolve();
  assert.equal(detailCalls.length, 0, 'local-only session also waits until snapshot ownership paging completes');
  assert.equal(typeof resolvePage, 'function');
  const finishPage2 = resolvePage;
  finishPage2({
    detailsAvailable: true,
    period: {
      sessions: {
        'codex:local-only': {
          client: 'codex',
          sessionId: 'local-only',
          title: 'Local Only Session',
          totalTokens: 150,
          sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
        }
      }
    }
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0].sessionId, 'local-only');

  // 1C. Complete snapshot (no omitted details): shared projected session never reads local transcript, local-only does
  context.applyIncomingStats({
    ...projected,
    snapshot: { id: 22, source: 1 },
    sessionDetailsOmitted: undefined
  });
  const sessionList = dashboardModel.buildSessionList({
    stats: projected,
    periodKey: 'today',
    settings: context.state.settings,
    statsMode: context.state.statsMode
  });
  const sharedEntry = sessionList.find((s) => s.key === 'codex:shared');
  const localOnlyEntry = sessionList.find((s) => s.key === 'codex:local-only');
  assert.equal(sharedEntry.sourceDevice, null);
  context.openDrawer({ kind: 'session', session: sharedEntry });
  assert.equal(detailCalls.length, 1, 'ambiguous shared synced session must not read local transcript');
  context.openDrawer({ kind: 'session', session: localOnlyEntry });
  assert.equal(detailCalls.length, 2, 'positively owned local synced session can read local transcript');

  // 2. Cached native activity patch stays redacted after disabling sessionTitlesEnabled
  const liveIso = new Date().toISOString();
  statsHandler({
    event: 'stats',
    data: {
      stats: {
        localDeviceId: 'mac-local',
        snapshot: { id: 30, source: 2 },
        periods: { today: { totalTokens: 10, sessions: {} } }
      },
      reason: 'hub'
    }
  });
  statsHandler({
    event: 'session-activity',
    data: {
      snapshot: { id: 30, source: 2 },
      patch: {
        observations: [],
        nativeSessions: {
          today: {
            'claude:n1': {
              client: 'claude',
              sessionId: 'n1',
              title: 'Secret Native Title',
              projectLabel: 'NativeRepo',
              lastUsedAt: liveIso
            }
          }
        }
      }
    }
  });
  assert.equal(context.state.stats.nativeSessions.today['claude:n1'].title, 'Secret Native Title');
  context.openDrawer({
    kind: 'session',
    session: { client: 'claude', sessionId: 'n1', title: 'Secret Native Title', projectLabel: 'NativeRepo', isNativeLocal: true }
  });
  assert.equal(drawerTitle.textContent, 'Secret Native Title');

  settingsHandler({ sessionTitlesEnabled: false });
  assert.equal(context.state.stats.nativeSessions.today['claude:n1'].title, undefined, 'native session title must stay redacted after activity patch');
  assert.equal(drawerTitle.textContent, 'NativeRepo', 'open drawer title must redact immediately');
  statsHandler({
    event: 'session-activity',
    data: {
      snapshot: { id: 30, source: 2 },
      patch: {
        observations: [],
        nativeSessions: {
          today: {
            'claude:n1': {
              client: 'claude',
              sessionId: 'n1',
              title: 'Second Native Title',
              projectLabel: 'NativeRepo',
              lastUsedAt: liveIso
            }
          }
        }
      }
    }
  });
  assert.equal(context.state.stats.nativeSessions.today['claude:n1'].title, undefined);

  // 3. Switching sources during an in-flight Hub A refresh clears Hub A history and completes Hub B refresh without historyChanged
  context.state.history = { daily: [{ date: '2026-11-25', tokens: 11 }] };
  const hubARefresh = context.refresh();
  await new Promise((r) => setTimeout(r, 0));
  statsHandler({
    event: 'stats',
    data: {
      stats: { snapshot: { id: 1, source: 3 }, periods: { today: { totalTokens: 222 } } },
      reason: 'hub'
    }
  });
  assert.equal(context.state.history, null, 'source switch must clear prior Hub history immediately');
  // Simulate pre-existing animation frame firing while Hub A refresh is still running
  context.scheduleDashboardRefresh();
  for (const cb of scheduledFrames.splice(0)) cb();
  resolveHubAHistory({ daily: [{ date: '2026-11-25', tokens: 11 }] });
  await hubARefresh;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(historyFetchCount, 2, 'queued replacement refresh must run automatically on source switch');
  assert.equal(context.state.history?.daily?.[0]?.tokens, 222, 'Hub B history must replace cleared Hub A history');

  // 4. Synced snapshot with no usable device rows must never attribute aggregate rate to local device
  let nowVal = 1_760_000_000_000;
  const realDateNow = Date.now;
  Date.now = () => nowVal;
  try {
    const rateContext = {
      Date: { now: () => nowVal },
      tokenRateApi: tokenRate,
      deviceRateTracker: tokenRate.createLiveTokenRateGroupTracker({ now: () => nowVal, activeMs: 12_000 }),
      rateHistory: tokenRate.createLiveTokenRateHistory({ now: () => nowVal }),
      deviceRateTrackers: new Map(),
      rateExpiryTimer: null,
      state: {
        stats: { localDeviceId: 'mac-local', devices: [] },
        settings: { hubMode: 'client', hubUrl: 'https://hub.example', deviceId: 'mac-local' },
        motion: 'update'
      },
      document: { hidden: false },
      render() {},
      setTimeout,
      clearTimeout
    };
    vm.runInNewContext(
      js.slice(js.indexOf('function isRemoteSession('), js.indexOf('\nfunction openDrawer('))
      + '\n'
      + js.slice(js.indexOf('function scheduleRateExpiry('), js.indexOf('\nconst REFRESH_BUTTON_FEEDBACK_MS')),
      rateContext
    );
    const baselinePeriod = {
      timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0,
      modelThroughput: { 'gpt-6.2-sol': { timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0 } }
    };
    const nextPeriod = {
      timedOutputTokens: 100, timedTokens: 400, timedDurationMs: 1000,
      modelThroughput: { 'gpt-6.2-sol': { timedOutputTokens: 100, timedTokens: 400, timedDurationMs: 1000 } }
    };
    rateContext.observeStatsRates({ localDeviceId: 'mac-local', devices: [], periods: { today: baselinePeriod } });
    nowVal += 1000;
    rateContext.observeStatsRates({ localDeviceId: 'mac-local', devices: [], periods: { today: nextPeriod } });
    assert.deepEqual(JSON.parse(JSON.stringify(rateContext.currentLiveRatesByDevice())), {}, 'synced aggregate period without devices must not synthesize local rate');
    assert.equal(rateContext.deviceRateTrackers.size, 0);

    // Pure local mode (non-synced) continues to observe stats.periods.today for localDeviceId
    rateContext.state.settings = { hubMode: 'local', hubUrl: 'https://hub.example', deviceId: 'mac-local' };
    rateContext.observeStatsRates({ localDeviceId: 'mac-local', devices: [], periods: { today: baselinePeriod } });
    nowVal += 1000;
    rateContext.observeStatsRates({ localDeviceId: 'mac-local', devices: [], periods: { today: nextPeriod } });
    assert.deepEqual(JSON.parse(JSON.stringify(rateContext.currentLiveRatesByDevice())), { 'mac-local': 100 });
  } finally {
    Date.now = realDateNow;
  }

  // 5. Switching to Local Only while preserving saved hubUrl still reads local Last 7 Days session details
  settingsHandler({ hubMode: 'local' });
  assert.equal(context.state.settings.hubUrl, 'https://hub-a');
  assert.equal(context.state.stats, null, 'old destination Stats disappear immediately');
  assert.equal(context.state.history, null, 'old destination History disappears immediately');
  let finishStats;
  context.window.tokenMonitor.getStats = () => new Promise(resolve => { finishStats = resolve; });
  await context.refresh();
  assert.equal(context.state.stats, null, 'early destination History never shares a view with old Stats');
  assert.equal(context.state.history.daily[0].tokens, 222);
  finishStats(null);
  statsHandler({
    event: 'stats',
    data: {
      mode: 'local',
      reason: 'local',
      stats: {
        localDeviceId: 'mac-local',
        snapshot: { id: 1, source: 4 },
        devices: [{ deviceId: 'mac-local', displayName: 'MacBook', periods: { last7: { totalTokens: 120 } } }],
        periods: {
          last7: {
            totalTokens: 120,
            sessions: {
              'codex:l7': { client: 'codex', sessionId: 'l7', title: 'Local 7d', totalTokens: 120 }
            }
          }
        }
      }
    }
  });
  context.state.periodKey = 'last7';
  const callsBeforeLocalOnly = detailCalls.length;
  const localLast7List = dashboardModel.buildSessionList({
    stats: context.state.stats,
    periodKey: 'last7',
    settings: context.state.settings,
    statsMode: context.state.statsMode
  });
  context.openDrawer({ kind: 'session', session: localLast7List[0] });
  assert.equal(detailCalls.length, callsBeforeLocalOnly + 1, 'local-only session with retained hubUrl must invoke getSessionDetail');
  assert.equal(detailCalls.at(-1)?.sessionId, 'l7');
});

test('dashboard binds deferred drawer ownership to supplying period and invalidates pending drawer across source changes', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const dashboardModel = require('../../src/electron/renderer/dashboard/dashboardModel');
  const { resolveSyncedSessionPeriod } = require('../../src/electron/syncedFixedPeriod');

  const detailCalls = [];
  const drawerTitle = { textContent: '' };
  const drawerSubtitle = { textContent: '' };
  const drawerBody = { innerHTML: '' };
  const pendingPages = new Map();
  let statsHandler = null;
  const nowIso = new Date().toISOString();
  const todayKey = nowIso.slice(0, 10);

  const devicesWithCollision = [
    {
      deviceId: 'mac-local',
      displayName: 'MacBook',
      platform: 'darwin',
      periodWindows: { today: { key: todayKey } },
      sessionDetailsOmitted: { today: 1, month: 1 },
      periods: {
        today: { totalTokens: 100, sessions: {} },
        month: {
          totalTokens: 500,
          sessions: {
            'codex:carried': {
              client: 'codex',
              sessionId: 'carried',
              title: 'Carried Session',
              totalTokens: 500,
              status: 'running',
              lastUsedAt: nowIso
            }
          }
        }
      }
    },
    {
      deviceId: 'linux-remote',
      displayName: 'Linux',
      platform: 'linux',
      periodWindows: { today: { key: todayKey } },
      sessionDetailsOmitted: { today: 1, month: 1 },
      periods: {
        today: { totalTokens: 100, sessions: {} },
        month: { totalTokens: 500, sessions: {} }
      }
    }
  ];

  const statsBothOmitted = {
    localDeviceId: 'mac-local',
    snapshot: { id: 1, source: 1 },
    devices: devicesWithCollision,
    sessionDetailsOmitted: { today: 1, month: 1 },
    fixedRangeRevisions: { 'mac-local': 'r-mac', 'linux-remote': 'r-linux' },
    periods: {
      today: { totalTokens: 200, sessions: {} },
      month: {
        totalTokens: 1000,
        sessions: {
          'codex:carried': {
            client: 'codex',
            sessionId: 'carried',
            title: 'Carried Session',
            totalTokens: 500,
            status: 'running',
            lastUsedAt: nowIso,
            sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
          }
        }
      }
    }
  };

  const context = {
    state: {
      periodKey: 'today',
      selectedDeviceId: 'all',
      history: null,
      stats: statsBothOmitted,
      settings: { deviceId: 'mac-local', sessionTitlesEnabled: true, hubMode: 'client', hubUrl: 'https://hub-a' },
      statsMode: 'sync',
      motion: 'none',
      drawer: null,
      locale: 'en'
    },
    els: {
      drawer: { dataset: {}, showPopover() {}, matches() { return false; } },
      drawerScrim: { classList: { remove() {}, add() {} } },
      drawerIcon: { className: '', style: {} },
      drawerTitle,
      drawerSubtitle,
      drawerBody,
      tooltip: { classList: { contains() { return true; } } },
      refreshBtn: { classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, disabled: false },
      body: { classList: { toggle() {} } }
    },
    fixedPeriodRangesApi: require('../../src/electron/renderer/fixedPeriodRanges'),
    modelApi: dashboardModel,
    sessionTitleDisplayApi: require('../../src/electron/sessionTitleDisplay'),
    sessionActivityProjectionApi: null,
    allTimeSessionsApi: require('../../src/electron/renderer/allTimeSessions'),
    tokenRateApi: null,
    charts: { clientColors: {} },
    deviceRateTracker: { getSample() { return null; }, reset() {}, observe() {} },
    rateHistory: { getSamples() { return []; }, reset() {}, observe() {} },
    deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    dashboardReady: true,
    dashboardRefreshFrame: 0,
    document: { hidden: false },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    scheduleDashboardRefresh() {},
    escapeHtml: (s) => String(s ?? ''),
    formatCompact: String,
    formatCost: String,
    applySwatchColors() {},
    applyAppearance() {},
    handleKeyboardClick() {},
    drawerStatGrid: () => '<div></div>',
    drawerRequestToken: 0,
    applyReduceMotionPreference() {},
    render() {},
    i18n: { resolveLocale: () => 'en' },
    compactTokenApi: { normalizeCompactTokenUnits: (v) => v },
    navigator: { languages: ['en'] },
    reducedMotionMedia: null,
    console: { log() {} },
    setTimeout,
    clearTimeout,
    t: (k) => k,
    window: {
      tokenMonitor: {
        getSessionDetail(args) {
          detailCalls.push(args);
          return Promise.resolve({ found: false });
        },
        getSyncedFixedPeriod(id, source, period) {
          return new Promise((resolve) => {
            pendingPages.set(`${source}:${id}:${period}`, resolve);
          });
        },
        onStatsPush(fn) { statsHandler = fn; }
      }
    }
  };

  const slice = js.slice(js.indexOf('function closeDrawer('), js.indexOf('\nfunction renderNow('))
    + '\n'
    + js.slice(js.indexOf('function observeStatsRates('), js.indexOf('\nasync function boot('))
    + '\n'
    + js.slice(js.indexOf('window.tokenMonitor.onStatsPush?.'), js.indexOf('\nreducedMotionMedia?.addEventListener'));
  vm.runInNewContext(slice, context);

  // 1. Both today and month omitted: Month-carried session waits on Month, ignores Today completion, stays blocked on ambiguous Month page
  context.ensureSyncedSessionPages('today');
  const todayCarriedList = dashboardModel.buildSessionList({
    stats: statsBothOmitted,
    periodKey: 'today',
    settings: context.state.settings,
    statsMode: context.state.statsMode,
    nowMs: Date.parse(nowIso)
  });
  const carriedEntry = todayCarriedList.find((s) => s.key === 'codex:carried');
  assert.equal(carriedEntry.resumedFromPriorPeriod, true);
  assert.equal(carriedEntry.sourcePeriodKey, 'month');

  context.openDrawer({ kind: 'session', session: carriedEntry });
  await Promise.resolve();
  assert.ok(pendingPages.has('1:1:today'));
  assert.ok(pendingPages.has('1:1:month'), 'drawer for Month-carried session must fetch month period');
  assert.equal(detailCalls.length, 0);

  pendingPages.get('1:1:today')({ detailsAvailable: true, period: { sessions: {} } });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, 0, 'completing Today page must not release Month-carried local transcript IPC');

  const resolvedMonthWithCollision = await resolveSyncedSessionPeriod(
    'month',
    devicesWithCollision,
    statsBothOmitted.fixedRangeRevisions,
    {
      read: async (deviceId) => (deviceId === 'linux-remote'
        ? { sessions: { 'codex:carried': { client: 'codex', sessionId: 'carried', title: 'Carried Session', totalTokens: 500, status: 'running', lastUsedAt: nowIso } } }
        : { sessions: {} })
    }
  );
  assert.equal(resolvedMonthWithCollision.period.sessions['codex:carried'].sourceDevice?.ambiguous, true);
  pendingPages.get('1:1:month')(resolvedMonthWithCollision);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, 0, 'ambiguous Month resolution must keep local transcript IPC blocked');
  pendingPages.clear();

  // 2. Only month has omissions: Today drawer fetches Month and opens transcript once Month confirms local ownership
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 2, source: 1 },
        sessionDetailsOmitted: { today: 0, month: 1 },
        fixedRangeRevisions: { 'mac-local': 'r-mac', 'linux-remote': 'r-linux-2' }
      }
    }
  });
  context.openDrawer({ kind: 'session', session: carriedEntry });
  await Promise.resolve();
  assert.ok(pendingPages.has('1:2:month'), 'month-only omission must still trigger month page fetch from Today drawer');
  assert.equal(detailCalls.length, 0);
  pendingPages.get('1:2:month')({
    detailsAvailable: true,
    period: {
      sessions: {
        'codex:carried': {
          client: 'codex',
          sessionId: 'carried',
          title: 'Carried Session',
          totalTokens: 500,
          sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
        }
      }
    }
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0].sessionId, 'carried');
  assert.equal(detailCalls[0].period, 'today', 'Month confirms ownership, but the carried row shows Today usage');
  pendingPages.clear();

  // 3. Hub A deferred drawer must not be resolved by Hub B's page for the same session key
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        localDeviceId: 'mac-local',
        snapshot: { id: 3, source: 1 },
        sessionDetailsOmitted: { today: 1 },
        fixedRangeRevisions: { 'linux-remote': 'rev-a' },
        periods: {
          today: {
            totalTokens: 100,
            sessions: {
              'codex:same-key': {
                client: 'codex',
                sessionId: 'same-key',
                title: 'Hub A Title',
                totalTokens: 100,
                sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
              }
            }
          }
        }
      }
    }
  });
  context.openDrawer({
    kind: 'session',
    session: {
      client: 'codex',
      sessionId: 'same-key',
      key: 'codex:same-key',
      title: 'Hub A Title',
      totalTokens: 100,
      sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
    }
  });
  await Promise.resolve();
  assert.ok(pendingPages.has('1:3:today'));
  assert.equal(drawerTitle.textContent, 'Hub A Title');

  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        localDeviceId: 'mac-local',
        snapshot: { id: 1, source: 2 },
        sessionDetailsOmitted: { today: 1 },
        fixedRangeRevisions: { 'linux-remote': 'rev-b' },
        periods: {
          today: {
            totalTokens: 200,
            sessions: {
              'codex:same-key': {
                client: 'codex',
                sessionId: 'same-key',
                title: 'Hub B Title',
                totalTokens: 200,
                sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
              }
            }
          }
        }
      }
    }
  });
  await Promise.resolve();
  assert.ok(pendingPages.has('2:1:today'));
  pendingPages.get('2:1:today')({
    detailsAvailable: true,
    period: {
      sessions: {
        'codex:same-key': {
          client: 'codex',
          sessionId: 'same-key',
          title: 'Hub B Title',
          totalTokens: 200,
          sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
        }
      }
    }
  });
  pendingPages.get('1:3:today')({
    detailsAvailable: true,
    period: {
      sessions: {
        'codex:same-key': {
          client: 'codex',
          sessionId: 'same-key',
          title: 'Hub A Title',
          totalTokens: 100,
          sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
        }
      }
    }
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, 1, 'Hub B page completion must never trigger local transcript IPC for stale Hub A drawer');
  pendingPages.clear();

  // 4. Month rollover drops expired device from resolved page (session absent -> stays blocked on completion AND cached reopen)
  const callsBeforeRollover = detailCalls.length;
  const rolloverMonthKey = '2026-10-01';
  const expiredMonthDevices = [
    {
      deviceId: 'mac-local',
      displayName: 'MacBook',
      platform: 'darwin',
      periodWindows: { month: { key: '2026-10', endsAt: '2026-11-01T00:00:00.000Z' }, today: { key: rolloverMonthKey } },
      sessionDetailsOmitted: { month: 1 },
      periods: {
        month: {
          totalTokens: 500,
          sessions: {
            'codex:rolled': {
              client: 'codex',
              sessionId: 'rolled',
              title: 'Rolled Month Session',
              totalTokens: 500,
              status: 'running',
              lastUsedAt: nowIso,
              sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
            }
          }
        }
      }
    }
  ];
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        localDeviceId: 'mac-local',
        snapshot: { id: 10, source: 3 },
        devices: expiredMonthDevices,
        sessionDetailsOmitted: { today: 0, month: 1 },
        fixedRangeRevisions: { 'mac-local': 'rev-roll' },
        periods: {
          today: { totalTokens: 0, sessions: {} },
          month: expiredMonthDevices[0].periods.month
        }
      }
    }
  });
  const rolledEntry = {
    client: 'codex',
    sessionId: 'rolled',
    key: 'codex:rolled',
    title: 'Rolled Month Session',
    totalTokens: 500,
    resumedFromPriorPeriod: true,
    sourcePeriodKey: 'month',
    sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
  };
  context.openDrawer({ kind: 'session', session: rolledEntry });
  await Promise.resolve();
  assert.ok(pendingPages.has('3:10:month'));
  const resolvedRolloverMonth = await resolveSyncedSessionPeriod(
    'month',
    expiredMonthDevices,
    { 'mac-local': 'rev-roll' },
    { now: Date.parse('2026-11-02T12:00:00.000Z'), read: async () => ({ sessions: {} }) }
  );
  assert.equal(resolvedRolloverMonth.detailsAvailable, true);
  assert.equal(resolvedRolloverMonth.period.sessions['codex:rolled'], undefined);
  pendingPages.get('3:10:month')(resolvedRolloverMonth);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, callsBeforeRollover, 'rollover page lacking session must not read local transcript via stale inline owner');
  // Reopen the same stale entry while Month page is cached: must still deny local transcript IPC and clear stale device name
  context.openDrawer({ kind: 'session', session: rolledEntry });
  await Promise.resolve();
  assert.equal(detailCalls.length, callsBeforeRollover, 'reopening stale entry with cached page lacking session must not read local transcript');
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/, 'reopening stale entry with cached page lacking session must clear stale device name');
  pendingPages.clear();

  // 5. Same-Hub newer snapshot push refreshes pending Month drawer without reopening
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 20, source: 3 },
        sessionDetailsOmitted: { today: 1, month: 1 },
        fixedRangeRevisions: { 'mac-local': 'r-mac-20', 'linux-remote': 'r-linux-20' }
      }
    }
  });
  context.openDrawer({ kind: 'session', session: carriedEntry });
  await Promise.resolve();
  assert.ok(pendingPages.has('3:20:today'));
  assert.ok(pendingPages.has('3:20:month'));

  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 21, source: 3 },
        sessionDetailsOmitted: { today: 1, month: 1 },
        fixedRangeRevisions: { 'mac-local': 'r-mac-21', 'linux-remote': 'r-linux-21' }
      }
    }
  });
  await Promise.resolve();
  assert.ok(pendingPages.has('3:21:today'));
  assert.ok(pendingPages.has('3:21:month'), 'same-Hub push must re-request supplying Month page for open pending drawer');

  pendingPages.get('3:20:month')({ detailsAvailable: true, period: { sessions: {} } });
  pendingPages.get('3:21:month')({
    detailsAvailable: true,
    period: {
      sessions: {
        'codex:carried': {
          client: 'codex',
          sessionId: 'carried',
          title: 'Carried Session',
          totalTokens: 500,
          sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
        }
      }
    }
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, callsBeforeRollover + 1);
  assert.equal(detailCalls.at(-1)?.sessionId, 'carried');
  pendingPages.clear();

  // 6. Newer same-Hub snapshot clears Month omissions and confirms local owner directly
  const callsBeforeCompleteSnapshot = detailCalls.length;
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 30, source: 3 },
        sessionDetailsOmitted: { today: 0, month: 1 },
        fixedRangeRevisions: { 'mac-local': 'r-mac-30', 'linux-remote': 'r-linux-30' }
      }
    }
  });
  context.openDrawer({ kind: 'session', session: carriedEntry });
  await Promise.resolve();
  assert.ok(pendingPages.has('3:30:month'));
  assert.equal(context.state.drawer.pendingOwnershipDetail, true);
  assert.equal(detailCalls.length, callsBeforeCompleteSnapshot);

  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 31, source: 3 },
        sessionDetailsOmitted: { today: 0, month: 0 },
        fixedRangeRevisions: { 'mac-local': 'r-mac-31', 'linux-remote': 'r-linux-31' },
        periods: {
          today: { totalTokens: 0, sessions: {} },
          month: {
            totalTokens: 500,
            sessions: {
              'codex:carried': {
                client: 'codex',
                sessionId: 'carried',
                title: 'Carried Session',
                totalTokens: 500,
                sourceDevice: { deviceId: 'mac-local', name: 'MacBook' }
              }
            }
          }
        }
      }
    }
  });
  await Promise.resolve();
  assert.equal(pendingPages.has('3:31:month'), false, 'complete Month snapshot should not request omitted page');
  assert.equal(context.state.drawer.pendingOwnershipDetail, false);
  assert.equal(detailCalls.length, callsBeforeCompleteSnapshot + 1, 'complete Month snapshot confirming local owner must resolve pending drawer');
  assert.equal(detailCalls.at(-1)?.sessionId, 'carried');
  pendingPages.get('3:30:month')({ detailsAvailable: true, period: { sessions: {} } });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(detailCalls.length, callsBeforeCompleteSnapshot + 1);
  pendingPages.clear();

  // 7. Newer same-Hub snapshot clears Month omissions, but session is absent or ambiguous -> clears pending without local transcript IPC
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 32, source: 3 },
        sessionDetailsOmitted: { today: 0, month: 1 },
        fixedRangeRevisions: { 'mac-local': 'r-mac-32', 'linux-remote': 'r-linux-32' }
      }
    }
  });
  context.openDrawer({ kind: 'session', session: carriedEntry });
  await Promise.resolve();
  assert.equal(context.state.drawer.pendingOwnershipDetail, true);

  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 33, source: 3 },
        sessionDetailsOmitted: { today: 0, month: 0 },
        fixedRangeRevisions: { 'mac-local': 'r-mac-33', 'linux-remote': 'r-linux-33' },
        periods: {
          today: { totalTokens: 0, sessions: {} },
          month: { totalTokens: 0, sessions: {} }
        }
      }
    }
  });
  await Promise.resolve();
  assert.equal(context.state.drawer.pendingOwnershipDetail, false);
  assert.equal(detailCalls.length, callsBeforeCompleteSnapshot + 1, 'complete Month snapshot without explicit local owner must clear pending without reading local transcript');
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/, 'complete Month snapshot dropping session must clear stale device name');

  // Case 7B: Complete Month snapshot projected via projectSessionDeviceStats on multi-device collision leaves sourceDevice unset and must clear stale device name
  const { projectSessionDeviceStats } = require('../../src/electron/sessionDeviceSources');
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: {
        ...statsBothOmitted,
        snapshot: { id: 34, source: 3 },
        fixedRangeRevisions: { 'mac-local': 'r-mac-34', 'linux-remote': 'r-linux-34' }
      }
    }
  });
  await Promise.resolve();
  context.openDrawer({ kind: 'session', session: carriedEntry });
  await Promise.resolve();
  assert.equal(context.state.drawer.pendingOwnershipDetail, true);
  assert.match(drawerSubtitle.textContent, /MacBook/, 'pending drawer initially retains row device name before complete snapshot clears ownership');

  const collidedDevices = [
    {
      deviceId: 'mac-local',
      displayName: 'MacBook',
      platform: 'darwin',
      periods: {
        today: { totalTokens: 0, sessions: {} },
        month: {
          totalTokens: 1200,
          sessions: {
            'codex:carried': { client: 'codex', sessionId: 'carried', title: 'Carried Session', totalTokens: 1200, lastUsedAt: nowIso }
          }
        }
      }
    },
    {
      deviceId: 'linux-remote',
      displayName: 'Linux Box',
      platform: 'linux',
      periods: {
        today: { totalTokens: 0, sessions: {} },
        month: {
          totalTokens: 900,
          sessions: {
            'codex:carried': { client: 'codex', sessionId: 'carried', title: 'Carried Session', totalTokens: 900, lastUsedAt: nowIso }
          }
        }
      }
    }
  ];
  const projectedCollisionStats = projectSessionDeviceStats({
    ...statsBothOmitted,
    snapshot: { id: 35, source: 3 },
    sessionDetailsOmitted: { today: 0, month: 0 },
    fixedRangeRevisions: { 'mac-local': 'r-mac-35', 'linux-remote': 'r-linux-35' },
    devices: collidedDevices,
    periods: {
      today: { totalTokens: 0, sessions: {} },
      month: {
        totalTokens: 2100,
        sessions: {
          'codex:carried': { client: 'codex', sessionId: 'carried', title: 'Carried Session', totalTokens: 2100, lastUsedAt: nowIso }
        }
      }
    }
  }, 'mac-local');
  const collidedRow = projectedCollisionStats.periods.month.sessions['codex:carried'];
  assert.ok(collidedRow, 'projected collision snapshot must retain the codex:carried row');
  assert.equal(collidedRow.sourceDevice, undefined, 'collision projection leaves sourceDevice unset');
  statsHandler({
    event: 'stats',
    data: {
      mode: 'sync',
      stats: projectedCollisionStats
    }
  });
  await Promise.resolve();
  assert.equal(context.state.drawer.pendingOwnershipDetail, false);
  assert.equal(detailCalls.length, callsBeforeCompleteSnapshot + 1, 'complete Month collision snapshot must clear pending without reading local transcript');
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/, 'complete Month collision snapshot without confirmed owner must clear stale device name');

  // Case 8: Same-Hub collision while a confirmed-local Month drawer is open cancels delayed anatomy and clears already-rendered anatomy
  let resolveDelayedDetail = null;
  context.window.tokenMonitor.getSessionDetail = (args) => {
    detailCalls.push(args);
    if (resolveDelayedDetail === 'defer') {
      return new Promise((resolve) => { resolveDelayedDetail = resolve; });
    }
    return Promise.resolve({
      found: true,
      totals: { totalTokens: 100, costUsd: 0.1 },
      exchanges: [{ tokens: { input: 20, cacheRead: 60, cacheWrite: 0, output: 20, total: 100 } }]
    });
  };
  const singleLocalMonthStats = projectSessionDeviceStats({
    localDeviceId: 'mac-local',
    snapshot: { id: 40, source: 3 },
    sessionDetailsOmitted: { today: 0, month: 0 },
    devices: [
      {
        deviceId: 'mac-local',
        displayName: 'MacBook',
        platform: 'darwin',
        periods: {
          today: { totalTokens: 0, sessions: {} },
          month: {
            totalTokens: 1200,
            sessions: {
              'codex:local-month': { client: 'codex', sessionId: 'local-month', title: 'Local Month', totalTokens: 1200, lastUsedAt: nowIso }
            }
          }
        }
      },
      {
        deviceId: 'linux-remote',
        displayName: 'Linux Box',
        platform: 'linux',
        periods: { today: { totalTokens: 0, sessions: {} }, month: { totalTokens: 0, sessions: {} } }
      }
    ],
    periods: {
      today: { totalTokens: 0, sessions: {} },
      month: {
        totalTokens: 1200,
        sessions: {
          'codex:local-month': { client: 'codex', sessionId: 'local-month', title: 'Local Month', totalTokens: 1200, lastUsedAt: nowIso }
        }
      }
    }
  }, 'mac-local');
  assert.equal(singleLocalMonthStats.periods.month.sessions['codex:local-month']?.sourceDevice?.deviceId, 'mac-local');
  statsHandler({ event: 'stats', data: { mode: 'sync', stats: singleLocalMonthStats } });
  context.state.periodKey = 'month';
  const monthSessionList = dashboardModel.buildSessionList({
    stats: context.state.stats,
    periodKey: 'month',
    settings: context.state.settings,
    statsMode: context.state.statsMode,
    nowMs: Date.parse(nowIso)
  });
  const localMonthEntry = monthSessionList.find((s) => s.key === 'codex:local-month');
  assert.ok(localMonthEntry);

  resolveDelayedDetail = 'defer';
  context.openDrawer({ kind: 'session', session: localMonthEntry });
  await Promise.resolve();
  assert.match(drawerSubtitle.textContent, /MacBook/);
  assert.equal(typeof resolveDelayedDetail, 'function');

  const collidedMonthStats = projectSessionDeviceStats({
    ...singleLocalMonthStats,
    snapshot: { id: 41, source: 3 },
    devices: [
      singleLocalMonthStats.devices[0],
      {
        deviceId: 'linux-remote',
        displayName: 'Linux Box',
        platform: 'linux',
        periods: {
          today: { totalTokens: 0, sessions: {} },
          month: {
            totalTokens: 900,
            sessions: {
              'codex:local-month': { client: 'codex', sessionId: 'local-month', title: 'Local Month', totalTokens: 900, lastUsedAt: nowIso }
            }
          }
        }
      }
    ],
    periods: {
      today: { totalTokens: 0, sessions: {} },
      month: {
        totalTokens: 2100,
        sessions: {
          'codex:local-month': { client: 'codex', sessionId: 'local-month', title: 'Local Month', totalTokens: 2100, lastUsedAt: nowIso }
        }
      }
    }
  }, 'mac-local');
  assert.ok(collidedMonthStats.periods.month.sessions['codex:local-month']);
  assert.equal(collidedMonthStats.periods.month.sessions['codex:local-month'].sourceDevice, undefined);
  statsHandler({ event: 'stats', data: { mode: 'sync', stats: collidedMonthStats } });
  await Promise.resolve();
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/, 'same-Hub collision must clear subtitle on an open confirmed-local drawer');

  resolveDelayedDetail({
    found: true,
    totals: { totalTokens: 100, costUsd: 0.1 },
    exchanges: [{ tokens: { input: 20, cacheRead: 60, cacheWrite: 0, output: 20, total: 100 } }]
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.doesNotMatch(drawerBody.innerHTML, /dash-drawer-section-title/, 'delayed local transcript response must be discarded after collision');

  // Reopen with immediate anatomy rendering, then confirm collision clears already-rendered anatomy too
  statsHandler({ event: 'stats', data: { mode: 'sync', stats: { ...singleLocalMonthStats, snapshot: { id: 42, source: 3 } } } });
  context.openDrawer({ kind: 'session', session: localMonthEntry });
  await new Promise((r) => setTimeout(r, 0));
  assert.match(drawerSubtitle.textContent, /MacBook/);
  assert.match(drawerBody.innerHTML, /dash-drawer-section-title/, 'local anatomy renders while confirmed local');
  assert.match(drawerBody.innerHTML, /class="dash-drawer-composition"/);
  assert.match(drawerBody.innerHTML, /dash-ribbon-seg dash-token-swatch kind-cacheRead/);
  assert.match(drawerBody.innerHTML, /class="dash-component"/);

  statsHandler({ event: 'stats', data: { mode: 'sync', stats: { ...collidedMonthStats, snapshot: { id: 43, source: 3 } } } });
  await Promise.resolve();
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/);
  assert.doesNotMatch(drawerBody.innerHTML, /dash-drawer-section-title/, 'same-Hub collision must strip already-rendered local anatomy');
  // All Time still renders its retained summaries, but a new snapshot fences detail until
  // its own ownership arrives. An ambiguous result must never release the read.
  context.state.periodKey = 'allTime';
  const local = { client: 'codex', sessionId: 'total', title: 'Shared', totalTokens: 10, lastUsedAt: new Date().toISOString(),
    sourceDevice: { deviceId: 'mac-local', name: 'Mac' } };
  const pendingTotals = new Map();
  context.window.tokenMonitor.getAllTimeSessions = id => new Promise(resolve => pendingTotals.set(id, resolve));
  const totalStats = id => ({
    localDeviceId: 'mac-local', snapshot: { id, source: 100 }, mode: 'sync',
    periods: { allTime: { totalTokens: 10 } }
  });
  const callsBeforeAllTime = detailCalls.length;
  context.applyIncomingStats(totalStats(100));
  await Promise.resolve();
  pendingTotals.get(100)({ 'codex:total': local });
  await new Promise(setImmediate);
  context.openDrawer({ kind: 'session', session: { ...local, key: 'codex:total', sourcePeriodKey: 'allTime' } });
  assert.equal(detailCalls.length, callsBeforeAllTime + 1, 'current ownership can authorize a local read');
  context.applyIncomingStats(totalStats(101));
  assert.equal(context.state.drawer.detailRequested, false, 'new stats revoke the previous transcript read');
  assert.equal(context.state.stats.periods.allTime.sessions['codex:total'].sourceDevice.deviceId, 'mac-local');
  context.state.periodKey = 'today';
  const carriedTotal = dashboardModel.buildSessionList({
    stats: context.state.stats,
    settings: context.state.settings,
    statsMode: 'sync',
    periodKey: 'today'
  }).find(row => row.key === 'codex:total');
  assert.equal(carriedTotal.sourcePeriodKey, 'allTime');
  assert.equal(carriedTotal.resumedFromPriorPeriod, true);
  context.openDrawer({ kind: 'session', session: carriedTotal });
  assert.equal(detailCalls.length, callsBeforeAllTime + 1);
  await Promise.resolve();
  pendingTotals.get(101)({ 'codex:total': { ...local, sourceDevice: { ambiguous: true } } });
  await new Promise(setImmediate);
  assert.equal(detailCalls.length, callsBeforeAllTime + 1);
  assert.equal(context.state.drawer.session.sourceDevice?.ambiguous, true);

});

test('dashboard groups subagent hierarchies and review groups in Work Panel, Topology, and interactive group drawer', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const dashboardModel = require('../../src/electron/renderer/dashboard/dashboardModel');
  const charts = require('../../src/electron/renderer/usageCharts');
  const nowIso = new Date().toISOString();

  const detailCalls = [];
  const drawerTitle = { textContent: '' };
  const drawerSubtitle = { textContent: '' };
  const drawerBody = {
    innerHTML: '',
    listeners: new Map(),
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    querySelectorAll: () => []
  };
  const workPanel = { innerHTML: '', querySelectorAll: () => [], contains: () => false };
  const topology = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null, contains: () => false };

  const context = {
    state: {
      periodKey: 'today',
      selectedDeviceId: 'all',
      workMode: 'sessions',
      stageView: 'flow',
      locale: 'en',
      motion: 'none',
      settings: { deviceId: 'mac-1', sessionTitlesEnabled: true },
      stats: {
        localDeviceId: 'mac-1',
        devices: [{ deviceId: 'mac-1', displayName: 'MacBook', periods: { today: { totalTokens: 5000 } } }],
        periods: {
          today: {
            totalTokens: 5000,
            costUsd: 2.5,
            sessions: {
              'claude:parent-s': {
                client: 'claude',
                sessionId: 'parent-s',
                title: 'Main Task',
                projectLabel: 'Repo',
                latestModel: 'claude-sonnet-4-5',
                models: { 'claude-sonnet-4-5': 3000 },
                reasoningEffort: 'high',
                contextTokens: 94000, contextWindow: 100000,
                totalTokens: 3000,
                inputTokens: 600, cacheReadTokens: 2000, cacheWriteTokens: 100, outputTokens: 300,
                costUsd: 1.5,
                lastUsedAt: nowIso,
                sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
              },
              'claude:child-s': {
                client: 'claude',
                sessionId: 'child-s',
                title: 'Child Helper',
                projectLabel: 'Repo',
                parentClient: 'claude',
                parentSessionId: 'parent-s',
                latestModel: 'claude-haiku-4-5',
                models: { 'claude-haiku-4-5': 1200 },
                reasoningEffort: 'low',
                totalTokens: 1200,
                inputTokens: 200, cacheReadTokens: 900, outputTokens: 100,
                costUsd: 0.6,
                lastUsedAt: nowIso,
                sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
              },
              'codex:bg-1': {
                client: 'codex',
                sessionId: 'bg-1',
                sessionKind: 'background-review',
                latestModel: 'gpt-6.2-sol',
                reasoningEffort: 'medium',
                totalTokens: 800,
                costUsd: 0.4,
                lastUsedAt: nowIso,
                sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
              }
            }
          }
        }
      },
      drawer: null
    },
    els: {
      drawer: { dataset: {}, showPopover() {}, matches() { return false; } },
      drawerScrim: { classList: { remove() {}, add() {} } },
      drawerIcon: { className: '', style: {} },
      drawerTitle,
      drawerSubtitle,
      drawerBody,
      workTitle: { textContent: '' },
      workSummary: { textContent: '' },
      workPanel,
      topology,
      heatmap: { classList: { add() {}, remove() {} } },
      skylineStage: { classList: { add() {}, remove() {} } },
      heatFooter: { classList: { add() {}, remove() {} } },
      heatmapMeta: { textContent: '' },
      tooltip: { matches: () => false, classList: { contains: () => true } },
      body: { classList: { toggle() {} } }
    },
    modelApi: dashboardModel,
    charts,
    sessionLiveApi: require('../../src/shared/sessionLive'),
    sessionRowsApi,
    fixedPeriodRangesApi: require('../../src/electron/renderer/fixedPeriodRanges'),
    sessionTitleDisplayApi: require('../../src/electron/sessionTitleDisplay'),
    sessionActivityProjectionApi: null,
    allTimeSessionsApi: null,
    tokenRateApi: null,
    deviceRateTracker: { getSample() { return null; }, reset() {}, observe() {} },
    rateHistory: { getSamples() { return []; }, reset() {}, observe() {} },
    deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    dashboardReady: true,
    lastWorkStructureSig: '',
    patchDashboardMarkup(element, html) { element.innerHTML = html; return true; },
    topologyMotion: { capture() {}, play() {}, dropLeaving() {}, isRunning: () => false },
    topologyResizeObserver: null,
    topologyLayoutFrame: 0,
    heatmapMotionGeneration: 0,
    drawerRequestToken: 0,
    document: { hidden: false },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    escapeHtml: (s) => String(s ?? ''),
    displayColor: (c) => String(c || ''),
    formatCompact: (v) => String(v),
    formatCost: (v) => `$${v}`,
    applySwatchColors() {},
    applyAppearance() {},
    applyTranslations() {},
    populatePeriodSelect() {},
    populateRangeSelect() {},
    activateSegButton() {},
    hideTooltip() {},
    clearTopologyFocus() {},
    renderHeatLegend() {},
    captureListSnapshot: () => null,
    animateListSnapshot() {},
    withPreservedFocus(_el, _sel, _key, fn) { fn(); },
    prefersReducedMotion: () => true,
    handleKeyboardClick() {},
    closeDrawer() {},
    render() {},
    i18n: { resolveLocale: () => 'en' },
    compactTokenApi: { normalizeCompactTokenUnits: (v) => v },
    navigator: { languages: ['en'] },
    reducedMotionMedia: null,
    console: { log() {} },
    setTimeout,
    clearTimeout,
    drawerStatGrid: () => '<div class="grid"></div>',
    t: (k, vars = {}) => {
      if (k === 'sessions.subagentCount') return `${vars.count} subagents`;
      if (k === 'sessions.backgroundReviewCount') return `${vars.count} background runs`;
      if (k === 'sessions.backgroundReviews') return 'Codex Auto Review';
      if (k === 'sessions.subagent') return 'Subagent';
      return k;
    },
    window: {
      tokenMonitor: {
        getSessionDetail(args) { detailCalls.push(args); return Promise.resolve({ found: false }); },
        onSettingsPush(fn) { context.__settingsHandler = fn; }
      }
    }
  };

  const slice = js.slice(js.indexOf('function formatAccountingValue('), js.indexOf('function renderDeviceMenu('))
    + js.slice(js.indexOf('// Conversations as the session list counts them'), js.indexOf('\nfunction renderVelocity('))
    + js.slice(js.indexOf('function sessionGroupBadgeLabel('), js.indexOf('\nfunction dismissSkylineHint('))
    + '\n'
    + js.slice(js.indexOf('function closeDrawer('), js.indexOf('\nfunction renderNow('))
    + '\n'
    + js.slice(js.indexOf('window.tokenMonitor.onSettingsPush?.'), js.indexOf('\nreducedMotionMedia?.addEventListener'))
    + '\n'
    + js.slice(js.indexOf('els.drawerBody?.addEventListener?.'), js.indexOf("\nwindow.addEventListener('keydown'"));
  vm.runInNewContext(slice, context);

  const overview = dashboardModel.buildScopedOverview({
    stats: context.state.stats,
    periodKey: 'today',
    settings: context.state.settings,
    sessionLabels: {
      subagent: 'Subagent',
      subagentCount: (c) => `${c} subagents`,
      backgroundReviews: 'Codex Auto Review',
      backgroundReviewCount: (c) => `${c} background runs`,
      grokBot: 'Grok Bot',
      grokBotCount: (c) => `${c} activity records`
    }
  });
  context.state.overview = overview;
  context.renderWorkPanel(overview);
  assert.match(workPanel.innerHTML, /1 subagents/);
  assert.match(workPanel.innerHTML, /1 background runs/);
  assert.match(workPanel.innerHTML, /Main Task/);
  assert.match(workPanel.innerHTML, /claude-sonnet-4-5 \+1<\/span><span class="dash-meta-dot"[^>]*>·<\/span><span class="dash-session-effort"[^>]*>high<\/span>/);
  assert.doesNotMatch(workPanel.innerHTML, />(low|medium)<\/span>/);
  assert.doesNotMatch(workPanel.innerHTML, /Child Helper/, 'child session stays folded under parent row');
  assert.match(workPanel.innerHTML, /home-session-context-meter.*>94%<\/span>/);

  context.renderTopology(overview);
  assert.doesNotMatch(topology.innerHTML, /home-session-context|94%/);
  const parent = context.state.flowView.endpoints.find(ep => ep.title === 'Main Task');
  assert.match(context.flowSessionDetails(parent), /dashboard\.sessions\.context.*home-session-context-meter.*>94%<\/span>/);
  assert.match(context.flowSessionDetails(parent), /claude-sonnet-4-5 \+1 · high/);
  assert.equal(parent.totalTokens, 4200);
  // The drawn branch replaces the "N subagents" text on the parent card.
  assert.match(topology.innerHTML, /claude-sonnet-4-5<\/span> · <span class="dash-session-effort"[^>]*>high<\/span><\/span>/);
  assert.match(topology.innerHTML, /claude-haiku-4-5<\/span> · <span class="dash-session-effort"[^>]*>low<\/span>/);
  assert.doesNotMatch(topology.innerHTML, /1 subagents/);
  assert.match(topology.innerHTML, /data-port="end-out:[^"]+"/);
  assert.match(topology.innerHTML, /class="topo-branch"[^>]*><div class="topo-node topo-node--subagent is-active"[^>]*data-topo-id="claude:child-s".*Child Helper<\/span><\/span><\/div><div class="topo-node-sub">.*<span class="topo-node-val">1200<\/span><\/div>/);
  const parentCards = topology.innerHTML.slice(0, topology.innerHTML.indexOf('class="topo-branch"'));
  assert.doesNotMatch(parentCards, />(low|medium)<\/span>/, 'a subagent keeps its effort on its own card');
  assert.doesNotMatch(topology.innerHTML, /topo-remote/);
  const branchOf = (framed) => context.topologyBranchHtml({ id: 'p', hiddenBranches: 0 }, [
    { id: 'here', parentId: 'p', title: 'Here', isActive: true, framed, compact: !framed, remoteDevice: null },
    { id: 'there', parentId: 'p', title: 'There', isActive: true, framed, compact: !framed, remoteDevice: { id: 'pc', name: 'PC', deviceKind: 'desktop' } }
  ], false);
  assert.doesNotMatch(branchOf(false), /topo-remote/);
  assert.match(branchOf(false), /data-topo-id="there".*There.*device-kind-desktop" role="img" aria-label="PC"/, 'without room for the frame its icon names the device');
  assert.match(branchOf(true), /data-topo-id="here".*class="topo-remote".*device-kind-desktop.*>PC<.*data-topo-id="there"/);
  assert.match(topology.innerHTML, /1 background runs/);
  // An automated group reports its run count, and the session column counts conversations only.
  assert.match(topology.innerHTML, /<span class="topo-node-runs">1 background runs<\/span>/);
  assert.doesNotMatch(topology.innerHTML, /gpt-6\.2-sol · 1 background runs/);
  assert.equal(overview.sessionSummary.conversations, 1);
  assert.match(topology.innerHTML, /colSessions<\/span><span>1<\/span><\/div>.*colSubagents<\/span><span>1<\/span><\/div><div class="dash-topo-col-list" data-topo-col="subagents">/);
  const device = overview.topology.devices[0];
  device.cardProject = 'Token Monitor';
  context.renderTopology(overview, false, { [device.id]: { speed: 150, idle: false } });
  assert.match(topology.innerHTML, /class="topo-live-rate is-rate">150 tok\/s/);
  context.renderTopology(overview, false, { [device.id]: { speed: 150, idle: true } });
  assert.match(topology.innerHTML, /class="topo-live-rate is-rate is-idle">150 tok\/s/);
  context.renderTopology(overview);
  assert.match(topology.innerHTML, /class="topo-node-sub-text">Token Monitor</);
  const syntheticOverview = {
    ...overview,
    topology: { ...overview.topology, devices: [{ ...device, id: 'local', raw: null, liveTokPerSec: 0 }] }
  };
  const localDeviceId = context.state.stats.localDeviceId;
  context.renderTopology(syntheticOverview, false, { [localDeviceId]: { speed: 150, idle: true } });
  assert.match(topology.innerHTML, /class="topo-live-rate is-rate is-idle">150 tok\/s/);

  // The fold counts the conversations the column head counts, not the review groups beside them.
  const moreButton = (conversations) => {
    // Copies are sessions of their own, without the group's rows.
    const endpoint = { ...overview.topology.endpoints[0], raw: {} };
    const idle = { isActive: false, activityState: 'idle', groupKind: '', groupCount: 0 };
    const review = { ...endpoint, ...idle, id: 'review', groupKind: 'background-review', groupCount: 3 };
    const others = Array.from({ length: conversations }, (_, i) => ({ ...endpoint, ...idle, id: `idle-${i}` }));
    const live = Array.from({ length: 4 }, (_, i) => ({ ...endpoint, id: `live-${i}`, isActive: true, groupKind: '', groupCount: 0 }));
    const endpoints = [...live, ...others, review, { ...review, id: 'review-2' }];
    const translate = context.t;
    context.t = (key, values) => (key.startsWith('dashboard.topology.more') ? `${key}:${values.count}` : translate(key, values));
    context.renderTopology({
      ...overview,
      sessionSummary: { ...overview.sessionSummary, conversations: conversations + 4 },
      topology: { ...overview.topology, endpoints, totals: { ...overview.topology.totals, endpoints: endpoints.length } }
    });
    context.t = translate;
    return /data-topo-col="endpoints">.*data-topo-more="reveal"[^>]*>.*?topo-fold-label">([^<]*)</.exec(topology.innerHTML)[1];
  };
  assert.equal(moreButton(3), 'dashboard.topology.moreIdle:3');
  assert.match(topology.innerHTML, /colSessions<\/span><span>4\/7<\/span>/);
  assert.equal(moreButton(0), 'dashboard.topology.more:2', 'review groups alone are not idle conversations');

  const emptyFlow = {
    hero: { accountingStatus: 'ready', tokens: 0 },
    topology: {
      devices: [{ ...device, tokens: 0, activeToolColors: [], activeSessionCount: 0 }],
      hubs: [], endpoints: [],
      counts: { devices: 1, hubs: 0, endpoints: 0 }
    }
  };
  context.renderTopology(emptyFlow);
  assert.equal(topology.innerHTML.match(/class="topo-node is-ghost" aria-hidden="true"/g)?.length, 2);
  assert.doesNotMatch(topology.innerHTML.slice(topology.innerHTML.indexOf('is-ghost')), /data-topo-kind/);
  context.renderTopology({ ...emptyFlow, hero: { accountingStatus: 'unavailable', tokens: 0 } });
  assert.doesNotMatch(topology.innerHTML, /is-ghost/);
  context.renderTopology(overview);
  assert.doesNotMatch(topology.innerHTML, /is-ghost/);

  const groupedParent = overview.sessions.find((s) => s.subagentGroup);
  const groupRows = Array.from({ length: 107 }, (_, i) => ({
    ...groupedParent.groupRows[0], title: 'Run ' + i, sessionId: 'run-' + i
  }));
  const reviews = { ...groupedParent, subagentGroup: false, groupRows };
  context.openDrawer({ kind: 'session', session: reviews });
  assert.match(drawerBody.innerHTML, /class="dash-drawer-members"/);
  assert.doesNotMatch(drawerBody.innerHTML, /data-member-page/);
  assert.equal(drawerBody.innerHTML.match(/data-drawer-member-idx=/g).length, 107);
  assert.match(drawerBody.innerHTML, /class="dash-usage-summary"/);
  assert.doesNotMatch(drawerBody.innerHTML, /dash-drawer-grid/);
  assert.match(drawerBody.innerHTML, /data-drawer-member-idx="106"/);
  assert.match(drawerBody.innerHTML, /Run 106/);
  assert.doesNotMatch(drawerBody.innerHTML, /dash-drawer-composition/, 'member totals differ from this synthetic group');

  context.openDrawer({ kind: 'session', session: groupedParent });
  assert.equal(detailCalls.length, 0, 'opening group drawer must not invoke local transcript IPC on wrapper');
  assert.match(drawerBody.innerHTML, /dash-usage-summary.*dash-drawer-composition.*dash-drawer-members/);
  assert.match(drawerBody.innerHTML, /kind-cacheRead" data-weight="2900"/);
  assert.match(drawerSubtitle.textContent, /1 subagents/);
  assert.match(drawerBody.innerHTML, /class="dash-drawer-member-title">Child Helper<\/span>/);
  assert.match(drawerBody.innerHTML, /class="dash-drawer-member-meta">claude-haiku-4-5<\/span>/);
  assert.match(drawerBody.innerHTML, /class="dash-drawer-member-cost">\$0\.6<\/span>/);

  // Redacting titles immediately scrubs group & member titles in the open drawer
  drawerBody.scrollTop = 320;
  context.__settingsHandler({ sessionTitlesEnabled: false });
  assert.equal(drawerBody.scrollTop, 320);
  assert.doesNotMatch(drawerBody.innerHTML, /Child Helper/);
  assert.equal(drawerBody.innerHTML.match(/dash-drawer-composition/g).length, 1);
  context.__settingsHandler({ sessionTitlesEnabled: true });
  assert.match(drawerBody.innerHTML, /Child Helper/);

  // Clicking member 1 opens individual child session with Back button; clicking Back returns to group
  const drawerClick = drawerBody.listeners.get('click');
  const childIdx = groupedParent.groupRows.findIndex((r) => r.sessionId === 'child-s');
  drawerClick({ target: { closest: (sel) => (sel.includes('data-drawer-member-idx') ? { dataset: { drawerMemberIdx: String(childIdx) } } : null) } });
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0].sessionId, 'child-s');
  assert.equal(drawerBody.scrollTop, 0);
  assert.match(drawerBody.innerHTML, /data-drawer-back="true"/);

  // Toggling sessionTitlesEnabled: false while viewing drilled-in member redacts both returnToGroup Back button and returned group drawer
  context.__settingsHandler({ sessionTitlesEnabled: false });
  assert.doesNotMatch(drawerTitle.textContent, /Child Helper/);
  assert.doesNotMatch(drawerBody.innerHTML, /Main Task/);
  drawerClick({ target: { closest: (sel) => (sel.includes('dash-drawer-back') ? {} : null) } });
  assert.equal(drawerBody.scrollTop, 320);
  assert.doesNotMatch(drawerBody.innerHTML, /Child Helper/);
  assert.doesNotMatch(drawerTitle.textContent, /Main Task/);

  context.__settingsHandler({ sessionTitlesEnabled: true });
  assert.match(drawerBody.innerHTML, /Child Helper/);
  assert.equal(detailCalls.length, 1);

  const mainMember = groupedParent.groupRows.find((row) => row.groupRole === 'main');
  const childMember = groupedParent.groupRows[childIdx];
  const subagentCount = 60;
  const subagentRows = [mainMember, ...Array.from({ length: subagentCount }, (_, idx) => ({
    ...childMember, sessionId: `child-${idx + 1}`, title: `Worker ${idx + 1}`
  }))];
  context.openDrawer({ kind: 'session', session: { ...groupedParent, subagentCount, groupRows: subagentRows } });
  assert.match(drawerSubtitle.textContent, /60 subagents/);
  const memberIndices = [...drawerBody.innerHTML.matchAll(/data-drawer-member-idx="(\d+)"/g)]
    .map(([, idx]) => Number(idx));
  assert.deepEqual(memberIndices, subagentRows.map((_, idx) => idx), 'every member is rendered in order');
  assert.match(drawerBody.innerHTML, /Worker 60/);
});

test('dashboard Trends and device selector recover to All Devices when selected device disappears from fleet', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const dashboardModel = require('../../src/electron/renderer/dashboard/dashboardModel');
  const charts = require('../../src/electron/renderer/usageCharts');

  const today = new Date().toISOString().slice(0, 10);
  const mkStats = (ids) => ({
    localDeviceId: ids[0],
    devices: ids.map((id, i) => ({
      deviceId: id,
      displayName: `Machine ${id}`,
      platform: i === 0 ? 'darwin' : 'linux',
      periods: { today: { totalTokens: 500 + i * 100, costUsd: 0.25 } }
    })),
    periods: { today: { totalTokens: 1100, costUsd: 0.5, sessions: {} } }
  });
  const mkHistory = (ids) => ({
    daily: [{ date: today, tokens: 900, cost: 0.45, perClient: { codex: { tokens: 900 } } }],
    deviceHistories: ids.map((id, i) => ({
      deviceId: id,
      history: { daily: [{ date: today, tokens: 300 + i * 100, cost: 0.15, perClient: { codex: { tokens: 300 + i * 100 } } }] }
    }))
  });

  const makeEl = () => ({
    cloneNode: () => ({ set innerHTML(value) { this.childNodes = [value]; } }),
    innerHTML: '',
    textContent: '',
    classList: { toggle() {}, add() {}, remove() {} },
    style: { setProperty() {} },
    setAttribute() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false
  });
  const deviceScope = makeEl();
  const scopeClasses = new Set(['hidden']);
  deviceScope.classList.add = (name) => scopeClasses.add(name);
  deviceScope.classList.remove = (name) => scopeClasses.delete(name);
  const deviceMenu = makeEl();
  const deviceTrigger = makeEl();
  const chartEl = makeEl();
  const dailyLedgerEl = makeEl();
  let boundaryRefreshes = 0;

  const context = {
    state: {
      tab: 'trends',
      periodKey: 'today',
      selectedDeviceId: 'dev-a',
      deviceMenuOpen: true,
      range: '7',
      stackBy: 'client',
      mode: 'bars',
      trendMetric: 'tokens',
      stageView: 'flow',
      heatmapView: '3d',
      heatmapMetric: 'cost',
      skylineColorMode: 'heat',
      rateMode: 'speed',
      breakdownMode: 'both',
      workMode: 'sessions',
      soloKey: null,
      trendSelection: { client: new Set(), model: new Set() },
      locale: 'en',
      currency: 'USD',
      settings: {},
      stats: mkStats(['dev-a', 'dev-b']),
      history: mkHistory(['dev-a', 'dev-b']),
      chartModel: null,
      chartKind: 'bars',
      motion: 'none',
      statsMode: 'sync',
      overview: null,
      drawer: null
    },
    els: {
      deviceScope,
      deviceTrigger,
      deviceMenu,
      empty: makeEl(),
      trendsPane: makeEl(),
      activityPane: makeEl(),
      heatmap: makeEl(),
      chart: chartEl,
      legend: makeEl(),
      trendFilterTrigger: { ...makeEl(), firstElementChild: makeEl() },
      trendFilterClear: makeEl(),
      trendFilter: { matches: () => false },
      dailyLedger: dailyLedgerEl,
      ledgerMeta: makeEl(),
      modeBtns: [],
      stackBtns: [],
      trendMetricBtns: [],
      stageViewBtns: [],
      heatmapMetricBtns: [],
      skylineColorBtns: [],
      breakdownMetricBtns: [],
      breakdownModeBtns: [],
      workModeBtns: [],
      tooltip: { matches: () => false, classList: { contains: () => true } }
    },
    modelApi: dashboardModel,
    heightMotion: { capture() {} },
    charts,
    deviceRateTracker: { getSample: () => null },
    rateHistory: { getSamples: () => [] },
    desktopLiveRates: null,
    deviceRateTrackers: new Map(),
    activeHover: null,
    heatmapMotionGeneration: 0,
    dashboardPlugins: null,
    lastRenderedTab: 'trends',
    currentLiveRatesByDevice: () => ({}),
    isSyncedSessionPagesLoaded: () => false,
    hasPendingSyncedOwnership: () => false,
    render: () => context.renderNow(),
    todayKey: () => today,
    shortDate: (d) => d,
    escapeHtml: (s) => String(s ?? ''),
    displayColor: (c) => String(c || '#6ab4f0'),
    colorFor: () => '#6ab4f0',
    formatCompact: String,
    formatCost: (v) => `$${v}`,
    formatCostCompact: (v) => `$${v}`,
    applySwatchColors() {},
    setDeviceMenuOpen() {},
    hideTooltip() {},
    openDrawer() {},
    closeDrawer({ restoreFocus }) {
      assert.equal(restoreFocus, false);
      context.state.drawer = null;
    },
    axisEvery: () => 1,
    chartSize: () => ({ w: 600, h: 240 }),
    captureGeometry: () => null,
    animateChartGeometry() {},
    withPreservedFocus(_el, _sel, _key, fn) { fn(); },
    rendererDom: { reconcileChildren(el, children) { el.innerHTML = children[0]; } },
    syncAllSegIndicators() {},
    revalidateSyncedPeriodOnRender: () => 0,
    refreshAfterAccountingRollover() { boundaryRefreshes += 1; },
    prefersReducedMotion: () => true,
    refreshActiveHover() {},
    scheduleRateExpiry() {},
    t: (k, vars = {}) => {
      if (k === 'dashboard.fleet.all') return 'All Devices';
      if (k === 'settings.sync.panel.onlineCount') return `${vars.online}/${vars.total} online`;
      return k;
    },
    document: { hidden: false, querySelector: () => null }
  };

  const snippet = js.slice(js.indexOf('function renderLegend('), js.indexOf('\nfunction renderBreakdown('))
    + '\n'
    + js.slice(js.indexOf('function renderDeviceSelector('), js.indexOf('\nfunction animateMetricText('))
    + '\n'
    + js.slice(js.indexOf('function isSyncedStatsContext('), js.indexOf('\nfunction hasPendingSyncedOwnership('))
    + '\n'
    + js.slice(js.indexOf('function closeRolledOverAccountingDrawer('), js.indexOf('\nconst dashboardRenderScheduler'));
  dashboardFunction('segmentButtonsHtml', '\nfunction t(', context);
  vm.runInNewContext(snippet, context);

  context.renderNow();
  assert.match(deviceTrigger.innerHTML, /Machine dev-a/);
  assert.match(chartEl.innerHTML, /<svg/);

  // Replace fleet with two entirely different machines so dev-a disappears
  context.state.stats = mkStats(['dev-c', 'dev-d']);
  context.state.history = mkHistory(['dev-c', 'dev-d']);
  context.state.drawer = { kind: 'workspace' };
  context.renderNow();

  assert.equal(context.state.selectedDeviceId, 'all', 'disappeared selected device must reset to All Devices');
  assert.equal(context.state.drawer, null);
  assert.match(deviceTrigger.innerHTML, /device-kind-icon device-kind-fleet.*>All Devices<.*dash-device-trigger-chevron/);
  assert.doesNotMatch(deviceTrigger.innerHTML, /2\/2/);
  assert.match(deviceMenu.innerHTML, /2\/2 online/);
  assert.match(deviceMenu.innerHTML, /is-selected" data-device="all" data-key="all" role="menuitemradio" aria-checked="true"><span class="device-kind-icon device-kind-fleet"/);
  assert.match(chartEl.innerHTML, /<svg/, 'Trends chart must not go blank when selected device leaves fleet');
  assert.ok(context.state.chartModel && context.state.chartModel.bars.length > 0);
  assert.match(dailyLedgerEl.innerHTML, /900/, 'daily ledger renders aggregate usage');

  // Shrink two-device fleet down to a single surviving selected device (dev-a):
  // Trends chart AND Daily Breakdown must both report the aggregate 900 (not 300 device-only).
  context.state.selectedDeviceId = 'dev-a';
  context.state.stats = mkStats(['dev-a', 'dev-b']);
  context.state.history = mkHistory(['dev-a', 'dev-b']);
  context.renderNow();
  assert.equal(context.state.overview?.dailyLedger?.[0]?.tokens, 300);
  const scopedBar = context.state.chartModel?.bars?.find((b) => b.label === today);
  assert.equal(scopedBar?.total, 300);

  context.state.stats = mkStats(['dev-a']);
  context.state.history = mkHistory(['dev-a']);
  context.renderNow();
  assert.equal(context.state.selectedDeviceId, 'all', 'single-device fleet resets selectedDeviceId to All Devices');
  assert.equal(context.state.overview?.activeMachine, null);
  assert.equal(context.state.overview?.dailyLedger?.[0]?.tokens, 900);
  assert.match(dailyLedgerEl.innerHTML, /900/);
  assert.doesNotMatch(dailyLedgerEl.innerHTML, />300</);
  const aggregateBar = context.state.chartModel?.bars?.find((b) => b.label === today);
  assert.equal(aggregateBar?.total, 900);
  assert.equal(scopeClasses.has('hidden'), false, 'a single synced device still has a details shortcut');

  context.state.statsMode = 'local';
  context.renderNow();
  assert.ok(scopeClasses.has('hidden'), 'local mode hides the header device shortcut');
  assert.equal(context.state.overview?.dailyLedger?.[0]?.tokens, 900);
  context.state.statsMode = 'sync';

  const now = Date.now();
  const expiredStats = mkStats(['dev-a', 'dev-b']);
  expiredStats.updatedAt = new Date(now - 2000).toISOString();
  expiredStats.devices[0].periodWindows = { today: { endsAt: new Date(now - 1000).toISOString() } };
  expiredStats.devices[1].periodWindows = { today: { endsAt: new Date(now + 60_000).toISOString() } };
  context.state.stats = expiredStats;
  context.renderNow();
  context.renderNow();
  assert.equal(scopeClasses.has('hidden'), false, 'the selector returns when the fleet changes');
  assert.equal(boundaryRefreshes, 1, 'the first repaint queues refresh even if it beat the timer');
  assert.match(deviceMenu.innerHTML, /dash-device-menu-val">—<\/span><span class="dash-device-menu-share">—/);
  assert.match(deviceMenu.innerHTML, /dash-device-menu-val">600<\/span><span class="dash-device-menu-share">—/);
  assert.doesNotMatch(deviceMenu.innerHTML, /100%/);
});

test('dashboard open group drawer revalidates member ownership on click and preserves redacted Back title across delayed detail responses', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const dashboardModel = require('../../src/electron/renderer/dashboard/dashboardModel');
  const { projectSessionDeviceStats } = require('../../src/electron/sessionDeviceSources');
  const nowIso = new Date().toISOString();

  const detailCalls = [];
  let resolveDelayedDetail = null;
  let settingsHandler = null;
  let statsHandler = null;
  const drawerTitle = { textContent: '' };
  const drawerSubtitle = { textContent: '' };
  const drawerBody = {
    innerHTML: '',
    listeners: new Map(),
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    querySelectorAll: () => []
  };

  const singleLocalGroupStats = projectSessionDeviceStats({
    localDeviceId: 'mac-local',
    snapshot: { id: 50, source: 4 },
    devices: [
      {
        deviceId: 'mac-local',
        displayName: 'MacBook',
        platform: 'darwin',
        periods: {
          today: {
            totalTokens: 2000,
            sessions: {
              'codex:p1': { client: 'codex', sessionId: 'p1', title: 'Main Task', projectLabel: 'Repo', totalTokens: 1200, lastUsedAt: nowIso },
              'codex:c1': { client: 'codex', sessionId: 'c1', title: 'Child Task', projectLabel: 'Repo', parentClient: 'codex', parentSessionId: 'p1', totalTokens: 800, lastUsedAt: nowIso }
            }
          }
        }
      }
    ],
    periods: {
      today: {
        totalTokens: 2000,
        sessions: {
          'codex:p1': { client: 'codex', sessionId: 'p1', title: 'Main Task', projectLabel: 'Repo', totalTokens: 1200, lastUsedAt: nowIso },
          'codex:c1': { client: 'codex', sessionId: 'c1', title: 'Child Task', projectLabel: 'Repo', parentClient: 'codex', parentSessionId: 'p1', totalTokens: 800, lastUsedAt: nowIso }
        }
      }
    }
  }, 'mac-local');

  const context = {
    state: {
      periodKey: 'today',
      selectedDeviceId: 'all',
      history: null,
      stats: singleLocalGroupStats,
      settings: { deviceId: 'mac-local', sessionTitlesEnabled: true, hubMode: 'client', hubUrl: 'https://hub-a' },
      motion: 'none',
      drawer: null,
      locale: 'en',
      statsMode: 'sync'
    },
    els: {
      drawer: { dataset: {}, showPopover() {}, matches() { return false; } },
      drawerScrim: { classList: { remove() {}, add() {} } },
      drawerIcon: { className: '', style: {} },
      drawerTitle,
      drawerSubtitle,
      drawerBody,
      tooltip: { classList: { contains() { return true; } } },
      refreshBtn: { classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, disabled: false },
      body: { classList: { toggle() {} } }
    },
    fixedPeriodRangesApi: require('../../src/electron/renderer/fixedPeriodRanges'),
    modelApi: dashboardModel,
    sessionTitleDisplayApi: require('../../src/electron/sessionTitleDisplay'),
    sessionActivityProjectionApi: null,
    allTimeSessionsApi: null,
    tokenRateApi: null,
    charts: { clientColors: {} },
    deviceRateTracker: { getSample() { return null; }, reset() {}, observe() {} },
    rateHistory: { getSamples() { return []; }, reset() {}, observe() {} },
    deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    dashboardReady: true,
    document: { hidden: false },
    escapeHtml: (s) => String(s ?? ''),
    displayColor: (c) => String(c || ''),
    formatCompact: String,
    formatCost: String,
    applySwatchColors() {},
    applyAppearance() {},
    handleKeyboardClick() {},
    drawerStatGrid: () => '<div></div>',
    drawerRequestToken: 0,
    applyReduceMotionPreference() {},
    render() {},
    scheduleDashboardRefresh() {},
    i18n: { resolveLocale: () => 'en' },
    compactTokenApi: { normalizeCompactTokenUnits: (v) => v },
    navigator: { languages: ['en'] },
    reducedMotionMedia: null,
    console: { log() {} },
    setTimeout,
    clearTimeout,
    t: (k, vars = {}) => (k === 'sessions.subagentCount' ? `${vars.count} subagents` : k),
    window: {
      tokenMonitor: {
        getSessionDetail(args) {
          detailCalls.push(args);
          return new Promise((r) => { resolveDelayedDetail = r; });
        },
        onSettingsPush(fn) { settingsHandler = fn; },
        onStatsPush(fn) { statsHandler = fn; },
        getDashboardHistory: async () => ({ daily: [] }),
        getStats: async () => context.state.stats
      }
    }
  };

  const slice = js.slice(js.indexOf('function sessionGroupBadgeLabel('), js.indexOf('\nfunction dismissSkylineHint('))
    + '\n'
    + js.slice(js.indexOf('function closeDrawer('), js.indexOf('\nfunction renderNow('))
    + '\n'
    + js.slice(js.indexOf('function observeStatsRates('), js.indexOf('\nasync function boot('))
    + '\n'
    + js.slice(js.indexOf('window.tokenMonitor.onSettingsPush?.'), js.indexOf('\nreducedMotionMedia?.addEventListener'))
    + '\n'
    + js.slice(js.indexOf('els.drawerBody?.addEventListener?.'), js.indexOf("\nwindow.addEventListener('keydown'"));
  vm.runInNewContext(slice, context);

  // Case A: open group drawer with confirmed local child, then push same-Hub collision snapshot;
  // clicking child inside the still-open drawer must NOT read local detail or show MacBook.
  const initialSessions = dashboardModel.buildSessionList({
    stats: context.state.stats,
    periodKey: 'today',
    settings: context.state.settings,
    statsMode: 'sync',
    nowMs: Date.parse(nowIso)
  });
  const groupRow = initialSessions.find((s) => s.subagentGroup);
  assert.ok(groupRow);
  context.openDrawer({ kind: 'session', session: groupRow });

  const collidedGroupStats = projectSessionDeviceStats({
    ...singleLocalGroupStats,
    snapshot: { id: 51, source: 4 },
    devices: [
      singleLocalGroupStats.devices[0],
      {
        deviceId: 'linux-remote',
        displayName: 'Linux Box',
        platform: 'linux',
        periods: {
          today: {
            totalTokens: 800,
            sessions: {
              'codex:c1': { client: 'codex', sessionId: 'c1', title: 'Child Task', projectLabel: 'Repo', totalTokens: 800, lastUsedAt: nowIso }
            }
          }
        }
      }
    ],
    periods: {
      today: {
        totalTokens: 2800,
        sessions: {
          'codex:p1': { client: 'codex', sessionId: 'p1', title: 'Main Task', projectLabel: 'Repo', totalTokens: 1200, lastUsedAt: nowIso },
          'codex:c1': { client: 'codex', sessionId: 'c1', title: 'Child Task', projectLabel: 'Repo', parentClient: 'codex', parentSessionId: 'p1', totalTokens: 1600, lastUsedAt: nowIso }
        }
      }
    }
  }, 'mac-local');
  assert.ok(collidedGroupStats.periods.today.sessions['codex:c1']);
  assert.equal(collidedGroupStats.periods.today.sessions['codex:c1'].sourceDevice, undefined);
  statsHandler({ event: 'stats', data: { mode: 'sync', stats: collidedGroupStats } });

  const drawerClick = drawerBody.listeners.get('click');
  const childIdx = groupRow.groupRows.findIndex((r) => r.sessionId === 'c1');
  drawerClick({ target: { closest: (sel) => (sel.includes('data-drawer-member-idx') ? { dataset: { drawerMemberIdx: String(childIdx) } } : null) } });
  assert.equal(detailCalls.length, 0, 'member click in still-open group drawer must revalidate against collided snapshot');
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/);

  // Case B: confirm local child detail load held in flight; hiding session titles must stay redacted
  // on the Back button even after the delayed detail response resolves and renders anatomy.
  statsHandler({ event: 'stats', data: { mode: 'sync', stats: { ...singleLocalGroupStats, snapshot: { id: 52, source: 4 } } } });
  const freshSessions = dashboardModel.buildSessionList({
    stats: context.state.stats,
    periodKey: 'today',
    settings: context.state.settings,
    statsMode: 'sync',
    nowMs: Date.parse(nowIso)
  });
  const freshGroup = freshSessions.find((s) => s.subagentGroup);
  context.openDrawer({ kind: 'session', session: freshGroup });
  drawerClick({ target: { closest: (sel) => (sel.includes('data-drawer-member-idx') ? { dataset: { drawerMemberIdx: String(freshGroup.groupRows.findIndex((r) => r.sessionId === 'c1')) } } : null) } });
  assert.equal(detailCalls.length, 1);
  assert.match(drawerBody.innerHTML, /Main Task/);

  settingsHandler({ sessionTitlesEnabled: false });
  assert.doesNotMatch(drawerBody.innerHTML, /Main Task/, 'Back button must redact parent title immediately');
  assert.match(drawerBody.innerHTML, /← Repo/);

  resolveDelayedDetail({
    found: true,
    totals: { totalTokens: 800, costUsd: 0.4 },
    exchanges: [{ tokens: { input: 100, cacheRead: 600, cacheWrite: 0, output: 100, total: 800 } }]
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.match(drawerBody.innerHTML, /dashboard\.anatomy\.title/, 'delayed detail response still renders anatomy');
  assert.doesNotMatch(drawerBody.innerHTML, /Main Task/, 'delayed detail response must not restore redacted Back button title');
  assert.match(drawerBody.innerHTML, /← Repo/);

  // Case C: stale remote member replaced by local session in a newer snapshot from the same Hub
  // must NOT relabel the stale remote row as local or read local transcript detail
  const initialCallCount = detailCalls.length;
  const remoteChildGroupStats = projectSessionDeviceStats({
    localDeviceId: 'mac-local',
    snapshot: { id: 53, source: 4 },
    devices: [
      {
        deviceId: 'mac-local',
        displayName: 'MacBook',
        platform: 'darwin',
        periods: {
          today: {
            totalTokens: 1200,
            sessions: {
              'codex:p2': { client: 'codex', sessionId: 'p2', title: 'Group Two', projectLabel: 'Repo', totalTokens: 1200, lastUsedAt: nowIso }
            }
          }
        }
      },
      {
        deviceId: 'linux-remote',
        displayName: 'Linux Box',
        platform: 'linux',
        periods: {
          today: {
            totalTokens: 500,
            sessions: {
              'codex:r-swap': { client: 'codex', sessionId: 'r-swap', title: 'Remote Secret', projectLabel: 'Repo', parentClient: 'codex', parentSessionId: 'p2', totalTokens: 500, lastUsedAt: nowIso }
            }
          }
        }
      }
    ],
    periods: {
      today: {
        totalTokens: 1700,
        sessions: {
          'codex:p2': { client: 'codex', sessionId: 'p2', title: 'Group Two', projectLabel: 'Repo', totalTokens: 1200, lastUsedAt: nowIso },
          'codex:r-swap': { client: 'codex', sessionId: 'r-swap', title: 'Remote Secret', projectLabel: 'Repo', parentClient: 'codex', parentSessionId: 'p2', totalTokens: 500, lastUsedAt: nowIso }
        }
      }
    }
  }, 'mac-local');
  settingsHandler({ sessionTitlesEnabled: true });
  statsHandler({ event: 'stats', data: { mode: 'sync', stats: remoteChildGroupStats } });
  const swapGroup = dashboardModel.buildSessionList({
    stats: context.state.stats,
    periodKey: 'today',
    settings: context.state.settings,
    statsMode: 'sync',
    nowMs: Date.parse(nowIso)
  }).find((s) => s.sessionId === 'p2');
  assert.ok(swapGroup);
  context.openDrawer({ kind: 'session', session: swapGroup });

  const localReplacedStats = projectSessionDeviceStats({
    localDeviceId: 'mac-local',
    snapshot: { id: 54, source: 4 },
    devices: [
      {
        deviceId: 'mac-local',
        displayName: 'MacBook',
        platform: 'darwin',
        periods: {
          today: {
            totalTokens: 2100,
            sessions: {
              'codex:p2': { client: 'codex', sessionId: 'p2', title: 'Group Two', projectLabel: 'Repo', totalTokens: 1200, lastUsedAt: nowIso },
              'codex:r-swap': { client: 'codex', sessionId: 'r-swap', title: 'Local Task', projectLabel: 'Repo', parentClient: 'codex', parentSessionId: 'p2', totalTokens: 900, lastUsedAt: nowIso }
            }
          }
        }
      },
      {
        deviceId: 'linux-remote',
        displayName: 'Linux Box',
        platform: 'linux',
        periods: { today: { totalTokens: 0, sessions: {} } }
      }
    ],
    periods: {
      today: {
        totalTokens: 2100,
        sessions: {
          'codex:p2': { client: 'codex', sessionId: 'p2', title: 'Group Two', projectLabel: 'Repo', totalTokens: 1200, lastUsedAt: nowIso },
          'codex:r-swap': { client: 'codex', sessionId: 'r-swap', title: 'Local Task', projectLabel: 'Repo', parentClient: 'codex', parentSessionId: 'p2', totalTokens: 900, lastUsedAt: nowIso }
        }
      }
    }
  }, 'mac-local');
  statsHandler({ event: 'stats', data: { mode: 'sync', stats: localReplacedStats } });

  const swapIdx = swapGroup.groupRows.findIndex((r) => r.sessionId === 'r-swap');
  drawerClick({ target: { closest: (sel) => (sel.includes('data-drawer-member-idx') ? { dataset: { drawerMemberIdx: String(swapIdx) } } : null) } });
  assert.equal(detailCalls.length, initialCallCount, 'stale remote member replaced by local owner must NOT read local transcript');
  assert.doesNotMatch(drawerSubtitle.textContent, /MacBook/);
  assert.match(drawerSubtitle.textContent, /Linux Box/);
});

test('dashboard resolves synced fixed periods (yesterday, week, last7, last30) with sessions, workspaces, and Live Flow in aggregate and device scope', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const dashboardModel = require('../../src/electron/renderer/dashboard/dashboardModel');
  const { resolveSyncedFixedPeriod } = require('../../src/electron/syncedFixedPeriod');
  const { normalizePeriod } = require('../../src/shared/usage');
  const now = new Date(2026, 10, 25, 12);
  const nowIso = now.toISOString();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const yestDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yestKey = `${yestDate.getFullYear()}-${String(yestDate.getMonth() + 1).padStart(2, '0')}-${String(yestDate.getDate()).padStart(2, '0')}`;
  const yestIso = new Date(yestDate.getFullYear(), yestDate.getMonth(), yestDate.getDate(), 12).toISOString();

  const remotePeriods = {
    'mac-1:yesterday': normalizePeriod({
      totalTokens: 40,
      costUsd: 0.04,
      clients: { codex: 40 },
      clientCosts: { codex: 0.04 },
      models: { 'gpt-6.2-sol': 40 },
      modelCosts: { 'gpt-6.2-sol': 0.04 },
      projects: { RepoA: { totalTokens: 40, costUsd: 0.04, clients: { codex: 40 } } },
      sessions: {
        'codex:y1': { client: 'codex', sessionId: 'y1', title: 'Mac Yest', projectLabel: 'RepoA', totalTokens: 40, costUsd: 0.04, lastUsedAt: yestIso }
      }
    }),
    'linux-2:yesterday': normalizePeriod({
      totalTokens: 30,
      costUsd: 0.03,
      clients: { claude: 30 },
      clientCosts: { claude: 0.03 },
      models: { 'claude-sonnet-4-5': 30 },
      modelCosts: { 'claude-sonnet-4-5': 0.03 },
      projects: { RepoA: { totalTokens: 30, costUsd: 0.03, clients: { claude: 30 } } },
      sessions: {
        'claude:y2': { client: 'claude', sessionId: 'y2', title: 'Linux Yest', projectLabel: 'RepoA', totalTokens: 30, costUsd: 0.03, lastUsedAt: yestIso }
      }
    })
  };

  const expectedRanges = {
    week: { start: '2026-11-23', end: todayKey },
    last7: { start: '2026-11-19', end: todayKey },
    last30: { start: '2026-10-27', end: todayKey }
  };
  for (const [index, name] of Object.keys(expectedRanges).entries()) {
    for (const [deviceId, client] of [['mac-1', 'codex'], ['linux-2', 'claude']]) {
      const totalTokens = 100 * (index + 1);
      remotePeriods[`${deviceId}:${name}`] = normalizePeriod({
        totalTokens, clients: { [client]: totalTokens },
        sessions: {
          [`${client}:${name}`]: { client, sessionId: name, totalTokens, lastUsedAt: nowIso }
        }
      });
    }
  }

  const endsAtIso = new Date(now.getTime() + 3_600_000).toISOString();
  const baseStats = {
    localDeviceId: 'mac-1',
    mode: 'sync',
    snapshot: { id: 60, source: 5 },
    fixedRangeRevisions: { 'mac-1': 'rev-m1', 'linux-2': 'rev-l2' },
    devices: [
      { deviceId: 'mac-1', displayName: 'MacBook', platform: 'darwin', updatedAt: nowIso, periodWindows: { today: { key: todayKey, endsAt: endsAtIso } }, periods: { today: { totalTokens: 0, sessions: {} } } },
      { deviceId: 'linux-2', displayName: 'Linux', platform: 'linux', updatedAt: nowIso, periodWindows: { today: { key: todayKey, endsAt: endsAtIso } }, periods: { today: { totalTokens: 0, sessions: {} } } }
    ],
    periods: {
      today: { totalTokens: 0, sessions: {} },
      month: { totalTokens: 70, sessions: {} }
    }
  };

  let requestedSelection = null;
  let missingDevice = 'linux-2';
  let missingHistory = true;
  let delayedRead;
  const detailCalls = [];
  const context = {
    state: {
      periodKey: 'yesterday',
      selectedDeviceId: 'all',
      settings: { deviceId: 'mac-1', sessionTitlesEnabled: true, hubMode: 'client', hubUrl: 'https://hub-a' },
      stats: baseStats,
      history: { daily: [{ date: yestKey, tokens: 70, cost: 0.07 }], deviceHistories: [] },
      statsMode: 'sync',
      locale: 'en',
      motion: 'none',
      drawer: null
    },
    els: {
      drawer: { dataset: {}, showPopover() {}, matches() { return false; } },
      drawerScrim: { classList: { remove() {}, add() {} } },
      drawerIcon: { className: '', style: {} },
      drawerTitle: { textContent: '' },
      drawerSubtitle: { textContent: '' },
      drawerBody: { innerHTML: '', addEventListener() {} },
      tooltip: { classList: { contains() { return true; } } },
      refreshBtn: { classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, disabled: false },
      body: { classList: { toggle() {} } }
    },
    fixedPeriodRangesApi: require('../../src/electron/renderer/fixedPeriodRanges'),
    modelApi: dashboardModel,
    sessionTitleDisplayApi: require('../../src/electron/sessionTitleDisplay'),
    sessionActivityProjectionApi: null,
    allTimeSessionsApi: null,
    tokenRateApi: null,
    charts: { clientColors: {} },
    deviceRateTracker: { getSample() { return null; }, reset() {}, observe() {} },
    rateHistory: { getSamples() { return []; }, reset() {}, observe() {} },
    deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    dashboardReady: true,
    document: { hidden: false },
    escapeHtml: (s) => String(s ?? ''),
    formatCompact: String,
    formatCost: String,
    applySwatchColors() {},
    applyAppearance() {},
    drawerStatGrid: () => '<div></div>',
    drawerRequestToken: 0,
    applyReduceMotionPreference() {},
    render() {},
    scheduleDashboardRefresh() {},
    observeStatsRates() {},
    i18n: { resolveLocale: () => 'en' },
    compactTokenApi: { normalizeCompactTokenUnits: (v) => v },
    navigator: { languages: ['en'] },
    reducedMotionMedia: null,
    console: { log() {} },
    setTimeout,
    clearTimeout,
    t: (k) => k,
    window: {
      tokenMonitor: {
        async getSyncedFixedPeriod(_id, _source, selection, options) {
          requestedSelection = selection;
          if (delayedRead) await delayedRead;
          return resolveSyncedFixedPeriod(selection, baseStats.devices, baseStats.fixedRangeRevisions, {
            includeDevicePeriods: options?.includeDevicePeriods,
            now: now.getTime(),
            weekStartsOn: 1,
            read: (devId, name) => devId === missingDevice ? null : remotePeriods[`${devId}:${name}`],
            history: async devices => missingHistory ? null : devices.map(device => ({
              deviceId: device.deviceId,
              range: { start: yestKey, end: yestKey },
              period: { totalTokens: 30, costUsd: 0.03 }
            }))
          });
        },
        getSessionDetail(args) { detailCalls.push(args); return Promise.resolve(null); }
      }
    }
  };

  const slice = js.slice(js.indexOf('let localSessionActivity = null;'), js.indexOf('\nfunction renderNow('));
  vm.runInNewContext(slice, context);

  for (const periodName of ['yesterday', 'week', 'last7', 'last30']) {
    assert.ok(context.syncedSessionPagesKeyFor(context.state.stats, periodName), `${periodName} must produce a synced fetch key`);
  }

  context.ensureSyncedSessionPages('yesterday');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(requestedSelection, 'yesterday');

  const isolated = selectedDeviceId => dashboardModel.buildScopedOverview({
    stats: context.state.stats, periodKey: 'yesterday', selectedDeviceId, statsMode: 'sync', nowMs: now.getTime()
  });
  assert.equal(context.state.stats.periods.yesterday, undefined, 'no synthetic fleet period');
  assert.equal(isolated('all').hero.accountingStatus, 'unavailable');
  assert.equal(isolated('linux-2').hero.accountingStatus, 'unavailable');
  assert.equal(isolated('all').sessions.length, 0);
  const healthy = isolated('mac-1');
  assert.equal(healthy.hero.tokens, 40);
  assert.equal(healthy.sessionsIncomplete, false);
  assert.deepEqual(healthy.sessions.map(row => row.sessionId), ['y1']);
  assert.equal(healthy.workspaces[0].tokens, 40);
  assert.equal(context.isSyncedSessionPagesLoaded(), false);
  context.state.selectedDeviceId = 'mac-1';
  assert.equal(context.isSyncedSessionPagesLoaded(), true);
  context.state.selectedDeviceId = 'all';
  missingHistory = false;
  context.ensureSyncedSessionPages('yesterday');
  await new Promise(setImmediate);
  const partial = dashboardModel.buildScopedOverview({
    stats: context.state.stats, periodKey: 'yesterday', statsMode: 'sync'
  });
  assert.equal(partial.hero.tokens, 70, 'keep History totals for the device without detail');
  assert.equal(isolated('mac-1').sessions.length, 1, 'peer History recovery preserves scoped detail');
  assert.equal(isolated('linux-2').sessionsIncomplete, true);
  assert.equal(partial.sessionsIncomplete, true);
  assert.equal(partial.sessions.length, 0);
  assert.equal(partial.workspaces.length, 0);

  const refreshing = context.attachSyncedSessionPages({
    ...baseStats,
    fixedRangeRevisions: { ...baseStats.fixedRangeRevisions, 'mac-1': 'rev-m2' }
  });
  const stale = dashboardModel.buildScopedOverview({
    stats: refreshing, periodKey: 'yesterday', selectedDeviceId: 'mac-1', statsMode: 'sync', nowMs: now.getTime()
  });
  assert.equal(stale.hero.tokens, 40, 'keep the previous projection while refreshing');
  assert.equal(stale.sessionsIncomplete, true, 'previous device detail cannot certify the new revision');

  missingDevice = '';
  context.ensureSyncedSessionPages('yesterday');
  await new Promise((r) => setTimeout(r, 0));

  const aggOverview = dashboardModel.buildScopedOverview({
    stats: context.state.stats,
    history: context.state.history,
    periodKey: 'yesterday',
    selectedDeviceId: 'all',
    settings: context.state.settings,
    statsMode: 'sync',
    nowMs: now.getTime()
  });
  assert.equal(aggOverview.hero.tokens, 70);
  assert.equal(aggOverview.sessions.length, 2);
  assert.equal(aggOverview.workspaces.length, 1);
  assert.equal(aggOverview.workspaces[0].tokens, 70);
  assert.equal(aggOverview.topology.mode, 'sessions');

  const devOverview = dashboardModel.buildScopedOverview({
    stats: context.state.stats,
    history: context.state.history,
    periodKey: 'yesterday',
    selectedDeviceId: 'mac-1',
    settings: context.state.settings,
    statsMode: 'sync',
    nowMs: now.getTime()
  });
  assert.equal(devOverview.hero.tokens, 40);
  assert.equal(devOverview.sessions.length, 1);
  assert.equal(devOverview.sessions[0].sessionId, 'y1');
  assert.equal(devOverview.workspaces.length, 1);
  assert.equal(devOverview.workspaces[0].tokens, 40);
  assert.equal(devOverview.topology.mode, 'sessions');
  assert.deepEqual(context.state.stats.syncedFixedPeriodDeviceWindows.yesterday['mac-1'], { start: yestKey, end: yestKey });
  // Exercise a fleet-wide range extending past the local owner's day.
  context.state.stats.nativeRangeWindows.yesterday = { start: '2000-01-01', end: yestKey };
  const loadDetail = dashboardFunction('loadSessionDrawerDetail', '\nfunction openDrawer(', context);
  loadDetail(devOverview.sessions[0], 0, '');
  assert.equal(detailCalls[0].period, `range:${yestKey}:${yestKey}`);
  assert.equal(detailCalls[0].snapshotSource, 5);

  // A new revision arriving before its pages must retain the previous complete view.
  let release;
  delayedRead = new Promise(resolve => { release = resolve; });
  context.applyIncomingStats({
    ...baseStats,
    snapshot: { id: 61, source: 5 },
    fixedRangeRevisions: { ...baseStats.fixedRangeRevisions, 'linux-2': 'rev-l3' }
  });
  assert.equal(context.isSyncedSessionPagesLoaded(), false, 'ownership is pending for the new revision');
  assert.equal(dashboardModel.buildScopedOverview({
    stats: context.state.stats, periodKey: 'yesterday', statsMode: 'sync'
  }).topology.mode, 'sessions', 'refresh keeps the previous complete view visible');
  release();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(context.isSyncedSessionPagesLoaded(), true);

  for (const periodName of ['week', 'last7', 'last30']) {
    context.ensureSyncedSessionPages(periodName);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(requestedSelection, periodName);
    assert.equal(context.isSyncedSessionPagesLoaded(context.state.stats, periodName), true);
    for (const selectedDeviceId of ['all', 'mac-1']) {
      const overview = dashboardModel.buildScopedOverview({
        stats: context.state.stats, periodKey: periodName, statsMode: 'sync', selectedDeviceId, nowMs: now.getTime()
      });
      assert.deepEqual(selectedDeviceId === 'all'
        ? context.state.stats.nativeRangeWindows[periodName]
        : context.state.stats.syncedFixedPeriodDeviceWindows[periodName][selectedDeviceId], expectedRanges[periodName]);
      assert.equal(overview.sessions.length, selectedDeviceId === 'all' ? 2 : 1);
      assert.ok(overview.sessions.every(session => session.sessionId === periodName));
      assert.equal(overview.hero.tokens, remotePeriods[`mac-1:${periodName}`].totalTokens * overview.sessions.length);
    }
  }
});

test('renderWorkPanel updates running group subagent badge in place and rebuilds on 0-to-1 transition', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');

  const makeBadgeRow = ({ withInitialBadge = true } = {}) => {
    const badgeEl = withInitialBadge ? { textContent: '1 subagents' } : null;
    const ctxWrap = { setAttribute() {}, removeAttribute() {} };
    const ctxFill = { setAttribute() {}, style: { setProperty() {} } };
    const ctxVal = { textContent: '40%' };
    const metaText = { innerHTML: '' };
    const subEl = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === '.home-session-context-fill') return ctxFill;
        if (sel.includes('dash-session-badge')) return badgeEl;
        if (sel === '.dash-session-meta-text') return metaText;
        if (sel === '.home-session-context') return ctxWrap;
        if (sel === '.home-session-context-value') return ctxVal;
        return null;
      }
    };
    const titleEl = { textContent: 'Parent Group' };
    const tokEl = { textContent: '100' };
    const costEl = { textContent: '$0.10' };
    const stateNode = { dataset: { state: 'running' }, replaceWith() {} };
    const row = {
      dataset: { sessionKey: 'codex:p1' },
      className: 'dash-session-row state-running',
      classList: { replace(from, to) { row.className = row.className.replace(from, to); } },
      querySelector(sel) {
        if (sel === '.dash-session-lead') return { querySelector: () => stateNode };
        if (sel === '.dash-session-title-text') return titleEl;
        if (sel === '.dash-session-sub') return subEl;
        if (sel === '.dash-row-tokens') return tokEl;
        if (sel === '.dash-row-cost') return costEl;
        return null;
      }
    };
    return { row, subEl, badgeEl, stateNode };
  };

  let mockRows = [];
  const workPanel = {
    innerHTML: '',
    querySelectorAll(sel) { return sel === '.dash-session-row' ? mockRows : []; },
    contains: () => false
  };

  const context = {
    state: { workMode: 'sessions', selectedDeviceId: 'all', locale: 'en' },
    els: { workPanel, workTitle: { textContent: '' }, workSummary: { textContent: '' } },
    sessionLiveApi: require('../../src/shared/sessionLive'),
    sessionRowsApi,
    lastWorkStructureSig: '',
    displayColor: (c) => String(c || '#6ab4f0'),
    escapeHtml: (s) => String(s ?? ''),
    formatCompact: String,
    formatCost: String,
    applySwatchColors() {},
    captureListSnapshot: () => null,
    animateListSnapshot() {},
    withPreservedFocus(_el, _sel, _key, fn) { fn(); },
    t: (k, vars = {}) => (k === 'sessions.subagentCount' ? `${vars.count} subagents` : k)
  };

  vm.runInNewContext(js.slice(js.indexOf('function sessionGroupBadgeLabel('), js.indexOf('\nfunction renderTopology(')), context);

  const mkOverview = (groupCount) => ({
    sessions: [{
      key: 'codex:p1',
      title: 'Parent Group',
      projectLabel: 'Repo',
      modelLabel: 'gpt-6.2-sol',
      color: '#6ab4f0',
      activityState: 'running',
      totalTokens: 100 + groupCount * 50,
      costUsd: 0.1,
      unpricedTokens: 0,
      context: { displayPercent: 40, tone: 'ok' },
      subagentGroup: groupCount > 1,
      groupKind: groupCount > 1 ? 'subagents' : '',
      subagentCount: Math.max(0, groupCount - 1),
      groupCount
    }]
  });

  // 0 -> 1 subagent with same row key must rebuild subEl to insert the new badge
  context.renderWorkPanel(mkOverview(1));
  const noBadgeRow = makeBadgeRow({ withInitialBadge: false });
  mockRows = [noBadgeRow.row];
  noBadgeRow.row.className += ' is-linked';
  const updated = mkOverview(2);
  updated.sessions[0].activityState = 'waiting';
  context.renderWorkPanel(updated);
  assert.equal(noBadgeRow.row.className, 'dash-session-row state-waiting is-linked');
  assert.equal(noBadgeRow.stateNode.dataset.state, 'waiting');
  assert.match(noBadgeRow.subEl.innerHTML, /1 subagents/, '0-to-1 subagent transition must insert subagent badge');

  // 1 -> 2 subagents with existing badge & context meter updates badge text in place
  const withBadgeRow = makeBadgeRow({ withInitialBadge: true });
  mockRows = [withBadgeRow.row];
  context.renderWorkPanel(mkOverview(3));
  assert.equal(withBadgeRow.badgeEl.textContent, '2 subagents', '1-to-2 subagent growth must update badge text in place');
  assert.equal(withBadgeRow.subEl.innerHTML, '', 'in-place badge update preserves existing context meter DOM');
});


test('Dashboard applies Stats without History and fences older successful History responses', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const reads = [];
  let snapshot = 0;
  const context = {
    state: { stats: null, history: null },
    window: { tokenMonitor: {
      getStats: async () => ({ snapshot: { id: ++snapshot, source: 1 } }),
      getDashboardHistory: () => new Promise((resolve, reject) => reads.push({ resolve, reject }))
    } },
    observeStatsRates() {},
    render() {}
  };
  vm.runInNewContext(js.slice(js.indexOf('let historyRequestSeq'), js.indexOf('async function manualRefresh(')), context);
  const failed = context.pullDashboardData();
  const rejected = assert.rejects(failed, /History offline/);
  await new Promise(setImmediate);
  assert.equal(context.state.stats.snapshot.id, 1);
  reads[0].reject(new Error('History offline'));
  await rejected;

  const older = context.pullDashboardData();
  await Promise.resolve();
  const manual = context.pullDashboardData({ manual: true });
  await new Promise(setImmediate);
  reads[2].resolve({ revision: 'manual' });
  await manual;
  reads[1].resolve({ revision: 'older' });
  await older;
  assert.equal(context.state.history.revision, 'manual');

  let finishManualScan;
  context.window.tokenMonitor.getStats = async (options) => options?.force
    ? new Promise(resolve => { finishManualScan = resolve; })
    : { snapshot: { id: ++snapshot, source: 1 } };
  const manualFirst = context.pullDashboardData({ manual: true });
  const backgroundWhileScanning = context.pullDashboardData();
  await new Promise(setImmediate);
  reads[3].resolve({ revision: 'before-scan' });
  await backgroundWhileScanning;
  finishManualScan({ snapshot: { id: ++snapshot, source: 1 } });
  await new Promise(setImmediate);
  reads[4].resolve({ revision: 'after-scan' });
  await manualFirst;
  assert.equal(context.state.history.revision, 'after-scan');
});


test('Dashboard schedules a repaint for session expiry without throughput samples', () => {
  const now = Date.now();
  const raw = { lastUsedAt: new Date(now - 1_000).toISOString() };
  const sessionLiveApi = require('../../src/shared/sessionLive');
  const expected = sessionLiveApi.nextSessionStatusChangeAt([raw], now);
  assert.ok(expected > now);
  let timer;
  let rendered = 0;
  const schedule = dashboardFunction('scheduleRateExpiry', '\nfunction observeStatsRates', {
    state: { overview: { sessions: [{ groupRows: [{ raw }] }] } },
    sessionLiveApi, document: { hidden: false }, Date: { now: () => now },
    deviceRateTracker: null, rateHistory: null, deviceRateTrackers: new Map(),
    rateExpiryTimer: null,
    setTimeout(callback, delay) { timer = { callback, delay }; },
    render() { rendered += 1; }
  });
  schedule();
  assert.equal(timer.delay, expected - now + 20);
  timer.callback();
  assert.equal(rendered, 1);
});

test('the yearly recap plays whether or not the Dashboard is already open', () => {
  const { open, ready, windows } = dashboardWindowFixture('darwin');
  const plain = open();
  assert.equal(plain.loadedQuery, undefined);
  ready(plain);
  assert.equal(open({ playRecap: true }), plain);
  const plays = (win) => win.sent.filter((channel) => channel === 'recap:play').length;
  assert.equal(plays(plain), 1);
  plain.close();

  const slow = open();
  slow.loading = true;
  open({ playRecap: true });
  assert.equal(plays(slow), 0, 'a page still loading would drop it');
  slow.loading = false;
  slow.webContents.emit('did-finish-load');
  assert.equal(plays(slow), 1);
  slow.close();

  const fresh = open({ playRecap: true });
  assert.equal(windows.length, 3);
  assert.equal(fresh.loadedQuery.recap, 'play');
});

test('Play shows the whole year of every device, with nothing left open over it', () => {
  const calls = [];
  const state = { tab: 'overview', selectedDeviceId: 'laptop' };
  const context = {
    state, recapPlayWanted: false,
    closeDrawer: (options) => calls.push(['closeDrawer', options?.restoreFocus]),
    openTab: (id) => calls.push([id, state.selectedDeviceId, context.recapPlayWanted])
  };
  dashboardFunction('playRecap', '\nwindow.tokenMonitor.recap?.onPlay', context)();
  assert.deepEqual(calls, [['closeDrawer', false], ['recap', 'all', true]]);
});

for (const [search, first] of [['', 'render'], ['?recap=play', 'playRecap']]) {
  test(`a Dashboard opened with "${search}" first draws through ${first}`, async () => {
    const drawn = [];
    const boot = dashboardFunction('boot', '\nwindow.tokenMonitor.onSettingsPush', {
      state: { settings: {} }, document: {}, els: {}, navigator: { languages: ['en'] }, URLSearchParams,
      i18n: { resolveLocale: () => 'en' }, compactTokenApi: { normalizeCompactTokenUnits: value => value },
      nativeMaterialRevision: 0, statsSourceGeneration: 0, dashboardReady: false,
      applyAppearance() {}, applyTranslations() {}, populateDashboardSettings() {}, syncDashboardSettings() {},
      populatePeriodSelect() {}, populateRangeSelect() {}, refresh() {},
      render: () => drawn.push('render'), playRecap: () => drawn.push('playRecap'),
      window: { location: { search }, tokenMonitor: { getSettings: async () => ({}), dashboard: { ready() {} } } }
    });
    await boot();
    assert.deepEqual(drawn, [first]);
  });
}

test('Dashboard preserves pushed settings during both startup reads', async () => {
  let resolveSettings;
  let resolveStream;
  const state = { settings: {} };
  const boot = dashboardFunction('boot', '\nwindow.tokenMonitor.onSettingsPush', {
    state,
    document: {},
    els: {},
    navigator: { languages: ['en'] },
    i18n: { resolveLocale: () => 'en' },
    compactTokenApi: { normalizeCompactTokenUnits: value => value },
    nativeMaterialRevision: 0,
    statsSourceGeneration: 0,
    dashboardReady: false,
    applyAppearance() {},
    applyTranslations() {},
    populateDashboardSettings() {},
    syncDashboardSettings() {},
    populatePeriodSelect() {},
    populateRangeSelect() {},
    render() {},
    refresh() {},
    URLSearchParams,
    window: { location: { search: '' }, tokenMonitor: {
      getSettings: () => new Promise(resolve => { resolveSettings = resolve; }),
      getStreamStatus: () => new Promise(resolve => { resolveStream = resolve; }),
      dashboard: { ready() {} }
    } }
  });
  const started = boot();
  await Promise.resolve();
  state.settings = { dashboardStageView: '3d' };
  resolveSettings({ dashboardStageView: 'flow', currency: 'HKD' });
  await new Promise(setImmediate);
  assert.equal(state.stageView, '3d');
  assert.equal(state.currency, 'HKD');

  state.settings = { ...state.settings, dashboardStageView: '2d' };
  state.stageView = '2d';
  resolveStream({ mode: 'sync' });
  await started;
  assert.equal(state.stageView, '2d');
  assert.equal(state.settings.dashboardStageView, '2d');
});

test('Dashboard replaces a rejected fixed-period read only if its selected revision advanced', async () => {
  const reads = [];
  const state = { periodKey: 'week', stats: { snapshot: { id: 1, source: 1 } } };
  const ensure = dashboardFunction('ensureSyncedSessionPages', '\nconst allTimeSessions =', {
    state,
    syncedSessionPagesKeyFor: stats => String(stats.snapshot.id),
    syncedSessionPagesRevisionsKey: stats => String(stats.snapshot.id),
    syncedPeriodCalendarKey: () => 'same-week',
    isSyncedDerivedPeriod: () => true,
    syncedSessionPagesByPeriod: new Map(),
    syncedSessionPagesRequests: new Map(),
    window: { tokenMonitor: {
      getSyncedFixedPeriod: id => new Promise((_, reject) => reads.push({ id, reject }))
    } }
  });
  ensure();
  await new Promise(setImmediate);
  state.stats = { snapshot: { id: 2, source: 1 } };
  ensure();
  assert.deepEqual(reads.map(read => read.id), [1]);
  reads[0].reject(new Error('Old revision failed'));
  await new Promise(setImmediate);
  assert.deepEqual(reads.map(read => read.id), [1, 2]);
  reads[1].reject(new Error('Current revision failed'));
  await new Promise(setImmediate);
  assert.deepEqual(reads.map(read => read.id), [1, 2]);
});

test('Dashboard drops cached iCloud session pages at Today and Month accounting rollover', () => {
  const boundary = Date.parse('2026-12-01T00:00:00Z');
  let now = boundary - 1;
  const modelApi = require('../../src/electron/renderer/dashboard/dashboardModel');
  const context = vm.createContext({
    Date: { now: () => now }, modelApi,
    state: { settings: {}, statsMode: 'icloud' },
    sessionTitleDisplayApi: null, sessionActivityProjectionApi: null, allTimeSessionsApi: null,
    window: { tokenMonitor: {} }
  });
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  vm.runInContext(js.slice(js.indexOf('let localSessionActivity = null;'), js.indexOf('function syncOpenSessionDrawer('))
    + '\nconst allTimeSessions = null;\nfunction ensureSyncedSessionPages() {}\nglobalThis.cache = syncedSessionPagesByPeriod;', context);
  for (const periodKey of ['today', 'month']) {
    now = boundary - 1;
    const raw = {
      mode: 'icloud', snapshot: { id: 1, source: 1 }, fixedRangeRevisions: { mac: 'unchanged' },
      sessionDetailsOmitted: { [periodKey]: 1 },
      devices: [{ deviceId: 'mac', periodWindows: { [periodKey]: { endsAt: new Date(boundary).toISOString() } } }],
      periods: { [periodKey]: { sessions: {} } }
    };
    context.state.periodKey = periodKey;
    context.base = raw;
    vm.runInContext('latestBaseStats = base;', context);
    const revisionsKey = context.syncedSessionPagesRevisionsKey(raw, periodKey);
    context.cache.set(periodKey, { revisionsKey, sessions: { cached: { sourceDevice: { deviceId: 'mac' } } } });
    context.state.stats = context.attachSyncedSessionPages(raw);
    assert.ok(context.state.stats.periods[periodKey].sessions.cached);
    now = boundary;
    const publication = { ...raw, snapshot: { id: 2, source: 1 } };
    assert.notEqual(context.syncedSessionPagesRevisionsKey(publication, periodKey), revisionsKey);
    context.revalidateSyncedPeriodOnRender();
    assert.equal(context.cache.has(periodKey), false);
    assert.deepEqual(context.state.stats.periods[periodKey].sessions, {});
    context.cache.set(periodKey, { revisionsKey, sessions: { cached: { sourceDevice: { deviceId: 'mac' } } } });
    assert.equal(context.attachSyncedSessionPages(publication), publication);
    assert.equal(context.cache.has(periodKey), false);
  }
});

test('Dashboard discards synced Yesterday at device midnight without a Stats push', async () => {
  const boundary = Date.parse('2026-11-26T15:00:00Z');
  let now = boundary - 1000;
  class Clock extends Date {
    constructor(value = now) { super(value); }
    static now() { return now; }
    setHours(...args) { return this.setUTCHours(...args); }
  }
  const ranges = require('../../src/electron/renderer/fixedPeriodRanges');
  const model = require('../../src/electron/renderer/dashboard/dashboardModel');
  const stats = {
    mode: 'sync', snapshot: { id: 1, source: 1 }, fixedRangeRevisions: { mac: 'rev' },
    devices: [{ deviceId: 'mac', periodWindows: { timeZone: 'Asia/Tokyo', today: { key: '2026-11-26', endsAt: new Date(boundary).toISOString() } },
      periods: { today: { totalTokens: 0 } } }], periods: { today: { totalTokens: 0 } }
  };
  const history = { fixedPeriods: { historyTransportAvailable: true }, deviceHistories: [{ deviceId: 'mac', historyAvailable: true,
    history: { daily: [{ date: '2026-11-25', tokens: 100 }, { date: '2026-11-26', tokens: 0 }] } }] };
  let reads = 0;
  const context = vm.createContext({
    Date: Clock, state: { stats, history, periodKey: 'yesterday', settings: {} },
    isSyncedStatsContext: () => true,
    fixedPeriodRangesApi: { ...ranges, localDayKey: value => new Date(value).toISOString().slice(0, 10) },
    sessionTitleDisplayApi: null, sessionActivityProjectionApi: null, allTimeSessionsApi: null,
    window: { tokenMonitor: { getSyncedFixedPeriod: async () => { reads++; return { status: 'unavailable' }; } } }
  });
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  vm.runInContext(js.slice(js.indexOf('let localSessionActivity = null;'), js.indexOf('\nfunction renderNow(')), context);
  vm.runInContext(`latestBaseStats = state.stats;
    const period = {totalTokens:100};
    syncedSessionPagesByPeriod.set('yesterday', {derived:true, period, devices:[{deviceId:'mac', period}],
      calendarKey:syncedPeriodCalendarKey(state.stats, 'yesterday')});
    state.stats = attachSyncedSessionPages(state.stats);`, context);
  const tokens = () => model.buildScopedOverview({ stats: context.state.stats, history, periodKey: 'yesterday', nowMs: now }).hero.tokens;
  assert.equal(tokens(), 100);
  assert.equal(context.revalidateSyncedPeriodOnRender(), boundary);
  now = boundary + 1000;
  context.revalidateSyncedPeriodOnRender();
  assert.equal(context.state.stats, stats);
  assert.equal(tokens(), 0);
  context.revalidateSyncedPeriodOnRender();
  await new Promise(setImmediate);
  assert.equal(reads, 1);

  // A different request can rebuild Stats and remove the outdated entry before render.
  now = boundary - 1000;
  context.revalidateSyncedPeriodOnRender();
  await new Promise(setImmediate);
  reads = 0;
  now = boundary + 1000;
  context.revalidateSyncedPeriodOnRender();
  await new Promise(setImmediate);
  assert.equal(reads, 1, 'calendar transition triggers a replacement read even without an attached entry');

  delete stats.fixedRangeRevisions;
  now = boundary - 1000;
  assert.equal(context.revalidateSyncedPeriodOnRender(), boundary, 'History-only periods still have a deadline');
});

test('Local Dashboard repaints Yesterday at local midnight without a Stats push', () => {
  const boundary = new Date(2026, 10, 27).getTime();
  let now = boundary - 1000;
  let timer;
  class Clock extends Date {
    static now() { return now; }
  }
  const state = { periodKey: 'yesterday', overview: null, motion: 'none', drawer: { kind: 'session' } };
  const stats = {
    mode: 'local',
    nativeRangeWindows: { yesterday: { start: '2026-11-25', end: '2026-11-25' } },
    periods: { yesterday: { totalTokens: 100 } }
  };
  const history = {
    fixedPeriods: { historyTransportAvailable: true },
    daily: [{ date: '2026-11-25', tokens: 100 }, { date: '2026-11-26', tokens: 50 }]
  };
  const model = require('../../src/electron/renderer/dashboard/dashboardModel');
  const context = {
    state, Date: Clock, latestBaseStats: stats, renderedFixedCalendar: null, drawerRequestToken: 0,
    els: {}, fixedPeriodRangesApi: require('../../src/electron/renderer/fixedPeriodRanges'),
    isSyncedDerivedPeriod: () => true, isSyncedStatsContext: () => false
  };
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  vm.runInNewContext(js.slice(js.indexOf('function closeDrawer('), js.indexOf('function isRemoteSession('))
    + js.slice(js.indexOf('function revalidateSyncedPeriodOnRender('), js.indexOf('function resolvedSyncedPageSession(')), context);
  const revalidate = context.revalidateSyncedPeriodOnRender;
  const render = () => {
    state.overview = model.buildScopedOverview({ stats, history, periodKey: state.periodKey, nowMs: now });
    state.overview.nextFixedPeriodExpiryAt = revalidate();
  };
  const schedule = dashboardFunction('scheduleRateExpiry', '\nfunction observeStatsRates', {
    state, Date: Clock, document: { hidden: false }, rateExpiryTimer: null,
    deviceRateTracker: null, rateHistory: null, deviceRateTrackers: new Map(), render,
    setTimeout(callback, delay) { timer = { callback, delay }; }
  });
  render();
  assert.equal(state.overview.hero.tokens, 100);
  render();
  assert.equal(state.drawer.kind, 'session');
  assert.equal(context.drawerRequestToken, 0);
  schedule();
  assert.equal(timer.delay, 1020);
  now += timer.delay;
  timer.callback();
  assert.equal(state.overview.hero.tokens, 50);
  assert.equal(state.drawer, null);
  assert.equal(context.drawerRequestToken, 1);
  state.drawer = { kind: 'workspace' };
  render();
  assert.equal(state.drawer.kind, 'workspace');
  now = new Date(2026, 10, 28).getTime();
  render();
  assert.equal(state.drawer, null);
  assert.equal(context.drawerRequestToken, 2);
});

test('native accounting rollover closes only drawers affected by the displayed period', () => {
  let closed = 0;
  const state = { drawer: { kind: 'workspace' } };
  const close = dashboardFunction('closeRolledOverAccountingDrawer', '\nfunction renderNow', {
    state, Date: { now: () => 1000 },
    closeDrawer(options) { assert.equal(options.restoreFocus, false); closed++; }
  });
  const windows = (endsAt, expired = false) => new Map([
    ['mac', { endsAt, expired }],
    ['pc', { endsAt: 4000, expired: false }]
  ]);
  for (const periodKey of ['today', 'month']) {
    const previous = { periodKey, accountingWindows: windows(1000) };
    const before = closed;
    close(previous, { ...previous, accountingWindows: windows(1000) });
    close({ ...previous, activeMachine: { deviceId: 'pc' } }, {
      ...previous, activeMachine: { deviceId: 'pc' }, accountingWindows: windows(1000, true)
    });
    assert.equal(closed, before);
    close(previous, { ...previous, accountingWindows: windows(1000, true) });
    close(previous, { ...previous, accountingWindows: windows(3000) });
    assert.equal(closed, before + 2);
  }
  const prior = { periodKey: 'today', accountingWindows: windows(1000) };
  const pc = { sourceDevice: { deviceId: 'pc' } };
  state.drawer = { kind: 'session', session: { ...pc, groupRows: [pc, pc] } };
  close(prior, { ...prior, accountingWindows: windows(1000, true) });
  assert.equal(closed, 4);
  const pcRolled = windows(1000, true);
  pcRolled.set('pc', { endsAt: 4000, expired: true });
  close(prior, { ...prior, accountingWindows: pcRolled });
  assert.equal(closed, 5);
  state.drawer = { kind: 'session', session: { groupRows: [pc, { sourceDevice: { deviceId: 'linux' } }] } };
  close(prior, { ...prior, accountingWindows: windows(1000, true) });
  assert.equal(closed, 5);
  close(prior, { ...prior, accountingWindows: pcRolled });
  assert.equal(closed, 6);
  state.drawer = { kind: 'day' };
  close({ periodKey: 'today', accountingWindows: windows(1000) },
    { periodKey: 'today', accountingWindows: windows(3000) });
  assert.equal(closed, 6);
});

test('All Devices menu shows the overview aggregate and labels partial metrics', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  let html;
  const context = {
    state: { selectedDeviceId: 'all' },
    els: { deviceMenu: {} },
    t: key => key === 'dashboard.accounting.partial' ? 'Partial totals' : key,
    escapeHtml: String, formatCompact: String,
    patchDashboardMarkup(_menu, markup) { html = markup; }
  };
  vm.runInNewContext(js.slice(js.indexOf('function formatAccountingValue('), js.indexOf('function animateMetricText(')), context);
  const fleet = {
    accountingComplete: false,
    aggregateAccounting: { accountingStatus: 'ready', tokens: 100, hasShares: false },
    fleetTotals: { tokens: 30, onlineCount: 2 },
    machines: [
      { deviceId: 'mac', accountingStatus: 'unavailable', tokens: 0 },
      { deviceId: 'pc', accountingStatus: 'partial', tokens: 30 }
    ]
  };
  context.renderDeviceMenu(fleet);
  assert.match(html, /data-device="all".*?dash-device-menu-val">100</);
  assert.match(html, /data-device="mac".*?dash-device-menu-val">—</);
  assert.match(html, /data-device="pc".*?dash-device-menu-val">30 · Partial totals</);
  assert.doesNotMatch(html, />100%</);
  fleet.aggregateAccounting.accountingStatus = 'partial';
  context.renderDeviceMenu(fleet);
  assert.match(html, /data-device="all".*?dash-device-menu-val">100 · Partial totals</);
});

test('Dashboard repaints when the displayed accounting period expires', () => {
  let now = 1_000;
  let timer;
  let rendered = 0;
  const state = { overview: { nextAccountingExpiryAt: 2_000 } };
  const schedule = dashboardFunction('scheduleRateExpiry', '\nfunction observeStatsRates', {
    state,
    document: { hidden: false }, Date: { now: () => now },
    deviceRateTracker: null, rateHistory: null, deviceRateTrackers: new Map(), rateExpiryTimer: null,
    setTimeout(callback, delay) { timer = { callback, delay }; },
    render() { rendered += 1; }
  });
  schedule();
  assert.equal(timer.delay, 1_020);
  now = 2_020;
  timer.callback();
  assert.equal(rendered, 1);
  timer = null;
  // The model calculated the deadline before rollover, but rendering can run past it.
  schedule();
  assert.equal(timer?.delay, 50);
  timer.callback();
  assert.equal(rendered, 2);

  state.overview.nextAccountingExpiryAt = 0;
  timer = null;
  schedule();
  assert.equal(timer, null);
  state.overview.nextAccountingExpiryAt = now + 31 * 86_400_000;
  schedule();
  assert.equal(timer.delay, 2_147_483_647);
});

test('Dashboard queues a rollover refresh after pre-boundary Stats and History requests settle', async () => {
  let finishStats;
  let finishHistory;
  let reads = 0;
  const context = {
    state: { overview: { fleet: { accountingExpired: true } } },
    document: { hidden: false },
    silentStatsRequest: { promise: new Promise(resolve => { finishStats = resolve; }) },
    pullDashboardData() {
      reads += 1;
      return reads === 1 ? new Promise(resolve => { finishHistory = resolve; }) : Promise.resolve();
    }
  };
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  vm.runInNewContext(js.slice(js.indexOf('let refreshRunning = false;'), js.indexOf('\nasync function boot()')), context);
  const oldRefresh = context.refresh();
  const boundaryRefresh = context.refreshAfterAccountingRollover();
  assert.equal(reads, 1);
  finishStats();
  await boundaryRefresh;
  assert.equal(reads, 1, 'the new request is queued until the older refresh settles');
  finishHistory();
  await oldRefresh;
  assert.equal(reads, 2);
});


test('Dashboard can reveal History while a silent Stats request is pending', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const pendingStats = [];
  const context = {
    statsSourceGeneration: 1,
    state: { stats: null, history: null },
    window: { tokenMonitor: {
      getStats: () => new Promise(resolve => pendingStats.push(resolve)),
      getDashboardHistory: async () => ({ daily: [{ tokens: 12 }] })
    } },
    observeStatsRates() {},
    render() {}
  };
  vm.runInNewContext(js.slice(js.indexOf('let historyRequestSeq'), js.indexOf('async function manualRefresh(')), context);
  await context.pullDashboardData();
  assert.equal(context.state.history.daily[0].tokens, 12);
  assert.equal(context.state.stats, null);
  await context.pullDashboardData();
  assert.equal(pendingStats.length, 1, 'History invalidation shares the pending Stats read');
  context.statsSourceGeneration++;
  await context.pullDashboardData();
  assert.equal(pendingStats.length, 2, 'a new source has its own Stats read');
  pendingStats[0](null);
  await new Promise(setImmediate);
  await context.pullDashboardData();
  assert.equal(pendingStats.length, 2, 'finishing the old request keeps the new one in flight');
  pendingStats[1]({ periods: { today: { totalTokens: 42 } } });
  await new Promise(setImmediate);
  assert.equal(context.state.stats.periods.today.totalTokens, 42);
  await context.pullDashboardData();
  assert.equal(pendingStats.length, 3, 'a finished read allows the next refresh');
  pendingStats[2](null);
});


test('Dashboard manual refresh never reports success for History discarded during a source change', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  for (const stage of ['Stats', 'History']) {
    let finish;
    const held = new Promise(resolve => { finish = resolve; });
    const feedback = [];
    const stats = { snapshot: { id: 1, source: 1 } };
    const context = {
      statsSourceGeneration: 1, latestAcceptedSnapshot: stats.snapshot,
      state: { stats, history: null },
      window: { tokenMonitor: {
        getStats: () => stage === 'Stats' ? held.then(() => stats) : Promise.resolve(stats),
        getDashboardHistory: () => stage === 'History' ? held.then(() => ({})) : Promise.resolve({})
      } },
      applyIncomingStats: () => true,
      render() {}, console: { log() {} },
      setRefreshBtnState: status => feedback.push(status),
      settleRefreshBtnState: status => feedback.push(status),
      clearRefreshBtnFeedbackTimer() {}, manualRefreshBusy: false
    };
    vm.runInNewContext(js.slice(js.indexOf('function shouldAcceptPulledHistory('), js.indexOf('function applyIncomingStats('))
      + js.slice(js.indexOf('let historyRequestSeq'), js.indexOf('let refreshRunning = false;')), context);
    const refreshing = context.manualRefresh();
    await new Promise(setImmediate);
    context.statsSourceGeneration++;
    finish();
    await refreshing;
    assert.equal(context.state.history, null, stage);
    assert.deepEqual(feedback, ['refreshing', 'error'], stage);
  }
});

test('Dashboard manual scan can accept History from the source it committed', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const previous = { snapshot: { id: 1, source: 1 } };
  const incoming = { snapshot: { id: 1, source: 2 } };
  const history = { daily: [{ tokens: 12 }] };
  const context = {
    statsSourceGeneration: 1, latestAcceptedSnapshot: previous.snapshot,
    state: { stats: previous, history: null },
    window: { tokenMonitor: { getStats: async () => incoming, getDashboardHistory: async () => history } },
    applyIncomingStats(stats) {
      context.statsSourceGeneration++;
      context.latestAcceptedSnapshot = stats.snapshot;
      context.state.stats = stats;
      return true;
    },
    render() {}
  };
  vm.runInNewContext(js.slice(js.indexOf('function shouldAcceptPulledHistory('), js.indexOf('function applyIncomingStats('))
    + js.slice(js.indexOf('let historyRequestSeq'), js.indexOf('async function manualRefresh(')), context);
  assert.equal(await context.pullDashboardData({ manual: true }), true);
  assert.equal(context.state.history, history);
});

test('Dashboard shortcuts share the settings queue and report a rejected write outside the popover', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const alert = () => {
    const element = { hidden: true };
    element.classList = { add() { element.hidden = true; }, remove() { element.hidden = false; } };
    return element;
  };
  const error = alert();
  const shortcutError = alert();
  const pending = [];
  const state = { settings: { dashboardStageView: 'flow' }, stageView: 'flow' };
  const context = {
    state, dashboardSettingsSave: Promise.resolve(), queuedDashboardQuotaOrder: null,
    dashboardSettings: { error, shortcutError, popover: { matches: () => false } },
    window: { tokenMonitor: { updateSettings: patch => new Promise((resolve, reject) => pending.push({ patch, resolve, reject })) } },
    syncDashboardSettings() {
      assert.equal(state.stageView, 'flow');
      assert.equal(shortcutError.hidden, false);
      assert.equal(error.hidden, true);
    }
  };
  vm.runInNewContext(js.slice(js.indexOf('function saveDashboardSettings('), js.indexOf('function populatePeriodSelect(')), context);
  const first = context.saveDashboardSettings({ dashboardStageView: '3d' }, { shortcut: true });
  const second = context.saveDashboardSettings({ dashboardShowVelocity: false });
  await Promise.resolve();
  assert.equal(pending.length, 1);
  assert.equal(state.stageView, 'flow');
  pending[0].reject(new Error('disk unavailable'));
  await first;
  await Promise.resolve();
  assert.equal(pending.length, 2);
  pending[1].resolve();
  await second;
  assert.equal(shortcutError.hidden, false, 'another queued write cannot hide this failure');
  const retry = context.saveDashboardSettings({ dashboardStageView: '3d' }, { shortcut: true });
  await Promise.resolve();
  assert.equal(shortcutError.hidden, true);
  pending[2].resolve();
  await retry;
});

test('Dashboard queues quota drops before resets and keeps the newest order through older acknowledgements', async () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const pending = [];
  const reset = {};
  const seenOrders = [];
  let drag;
  const context = {
    state: { settings: { dashboardQuotaProviderOrder: 'claude,codex,opencode' } },
    queuedDashboardQuotaOrder: null, dashboardSettingsSave: Promise.resolve(),
    dashboardSettings: { quotaOrderReset: reset, error: { classList: { add() {} } }, shortcutError: { classList: { add() {} } } },
    applyDashboardQuotaOrder() {},
    renderDashboardQuotaOrder() { seenOrders.push(context.queuedDashboardQuotaOrder?.dashboardQuotaProviderOrder); },
    syncDashboardSettings() { context.renderDashboardQuotaOrder(); },
    window: {
      TokenMonitorSettingsListFilter: require('../../src/electron/renderer/settingsListFilter'),
      TokenMonitorRowDragController: { createRowDragController(config) { drag = config; } },
      tokenMonitor: { updateSettings: patch => new Promise(resolve => pending.push({ patch, resolve })) }
    }
  };
  vm.runInNewContext(js.slice(js.indexOf('function saveDashboardSettings('), js.indexOf('function populatePeriodSelect('))
    + js.slice(js.indexOf('const dashboardQuotaOrderDrag ='), js.indexOf('function dashboardQuotaOrderRows('))
    + js.slice(js.indexOf('function saveDashboardQuotaOrder('), js.indexOf('function renderDashboardQuotaOrder(')), context);
  const first = context.saveDashboardQuotaOrder(['opencode', 'codex']);
  await Promise.resolve();
  assert.equal(pending[0].patch.dashboardQuotaProviderOrder, 'claude,opencode,codex');
  drag.mirrorOrder(['codex', 'opencode']);
  const last = context.saveDashboardQuotaOrder(null);
  assert.equal(seenOrders.at(-1), '');
  context.state.settings.dashboardQuotaProviderOrder = pending[0].patch.dashboardQuotaProviderOrder;
  pending[0].resolve();
  await first;
  await Promise.resolve();
  assert.equal(context.queuedDashboardQuotaOrder.dashboardQuotaProviderOrder, '');
  assert.equal(pending[1].patch.dashboardQuotaProviderOrder, 'claude,codex,opencode');
  pending[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[2].patch.dashboardQuotaProviderOrder, '');
  pending[2].resolve();
  await last;
  assert.equal(context.queuedDashboardQuotaOrder, null);
});

test('Dashboard offers Mica only on supported Windows builds and shows Acrylic for a saved Mica fallback', () => {
  const select = {};
  const context = {
    state: { platform: 'win32', osRelease: '10.0.22000' },
    dashboardSettings: { backdrop: select }, dashboardBackdropOptionsMarkup: '',
    window: { TokenMonitorWindowsBackdropMode: require('../../src/electron/windowsBackdropMode') },
    t: value => value, escapeHtml: value => value
  };
  const render = dashboardFunction('renderDashboardBackdrop', '\nfunction showDashboardQuotaOrder(', context);
  render({ dashboardBackdrop: 'mica-alt' });
  assert.doesNotMatch(select.innerHTML, /value="mica/);
  assert.equal(select.value, 'acrylic');
  context.state.osRelease = '10.0.22621';
  render({ dashboardBackdrop: 'mica-alt' });
  assert.match(select.innerHTML, /value="mica-alt"/);
  assert.equal(select.value, 'mica-alt');
});


test('Live Flow highlights only the device paths leading to each workspace contribution', () => {
  const lineage = dashboardFunction('topologyLineage', '\nfunction applyTopologyFocus(', {});
  const graph = {
    mode: 'sessions',
    devToHub: [
      { id: 'mac-a', from: 'mac', to: 'a' },
      { id: 'pc-b', from: 'pc', to: 'b' },
      { id: 'mac-b', from: 'mac', to: 'b' }
    ],
    hubToEnd: [
      { id: 'a-group', from: 'a', to: 'group', deviceIds: ['mac'] },
      { id: 'b-group', from: 'b', to: 'group', deviceIds: ['pc'] },
      { id: 'b-other', from: 'b', to: 'other', deviceIds: ['mac'] }
    ],
    endpoints: [{ id: 'group', memberDeviceIds: ['mac', 'pc'] }, { id: 'other', deviceId: 'mac' }]
  };
  assert.deepEqual([...lineage(graph, 'endpoint', 'group').relatedEdges].sort(),
    ['a-group', 'b-group', 'mac-a', 'pc-b']);
  assert.deepEqual([...lineage(graph, 'device', 'mac').relatedEdges].sort(),
    ['a-group', 'b-other', 'mac-a', 'mac-b']);

  graph.endToSub = [{ id: 'group-s1', from: 'group', to: 's1' }, { id: 'group-s2', from: 'group', to: 's2' }];
  assert.deepEqual([...lineage(graph, 'endpoint', 'group').relatedNodes].filter((key) => key.startsWith('subagent:')),
    ['subagent:s1', 'subagent:s2']);
  const branch = lineage(graph, 'subagent', 's2');
  assert.ok(branch.relatedNodes.has('endpoint:group') && branch.relatedNodes.has('device:pc'));
  assert.equal(branch.relatedNodes.has('subagent:s1'), false, 'siblings stay out of the route');
});

test('Work Panel refreshes renamed device labels and preserves its row for metrics-only pushes', () => {
  const tokens = { textContent: '' };
  const row = {
    dataset: { deviceId: 'mac-1' }, classList: { toggle() {} },
    querySelector: selector => selector === '.dash-row-tokens' ? tokens : null
  };
  const panel = { innerHTML: '' };
  const workSummary = {};
  let rebuilds = 0;
  const render = dashboardFunction('renderWorkPanel', '\nfunction topologyLineage(', {
    els: { workPanel: panel, workSummary }, state: { workMode: 'devices', locale: 'en', selectedDeviceId: 'all' },
    lastWorkStructureSig: '', t: String, escapeHtml: String, formatCompact: String,
    formatAccountingValue: dashboardFunction('formatAccountingValue', '\nfunction renderDeviceMenu', { t: String }),
    captureListSnapshot() {}, animateListSnapshot() {}, applySwatchColors() {},
    withPreservedFocus(_root, _selector, _key, update) { rebuilds++; update(); },
    findByDataset: (_root, _selector, match) => match(row) ? row : null
  });
  const device = { deviceId: 'mac-1', name: 'Old name', deviceKind: 'desktop', isLocal: false, online: false, tokens: 10, share: 1 };
  const update = () => render({ fleet: { machines: [device], fleetTotals: { tokens: device.tokens, onlineCount: Number(device.online) } } });
  update();
  assert.match(panel.innerHTML, /Old name/);
  assert.doesNotMatch(panel.innerHTML, /dashboard.devices.you/);
  assert.equal(workSummary.textContent, '0/1');
  device.online = true;
  device.tokens = 20;
  update();
  assert.equal(tokens.textContent, '20');
  assert.equal(workSummary.textContent, '1/1');
  assert.equal(rebuilds, 1);
  device.name = 'New name';
  update();
  assert.match(panel.innerHTML, /New name/);
  assert.doesNotMatch(panel.innerHTML, /dashboard.devices.you/);
  assert.equal(rebuilds, 2);
  device.isLocal = true;
  update();
  assert.match(panel.innerHTML, /dashboard.devices.you/);
  assert.equal(rebuilds, 3);
});


test('Work Panel updates workspace tool attribution without replacing a retained row', () => {
  const attributes = new Map([['data-bg', 'red']]);
  const fill = {
    getAttribute: key => attributes.get(key), setAttribute: (key, value) => attributes.set(key, value),
    style: { background: 'red', setProperty() {} }
  };
  const row = {
    dataset: { wsKey: 'repo' },
    querySelector: selector => selector === '.dash-project-bar-fill' ? fill : null
  };
  const panel = { innerHTML: '', querySelectorAll: () => [row] };
  let rebuilds = 0;
  const render = dashboardFunction('renderWorkPanel', '\nfunction topologyLineage(', {
    els: { workPanel: panel }, state: { workMode: 'workspaces', locale: 'en' },
    lastWorkStructureSig: '', t: String, escapeHtml: String, formatCompact: String, formatCost: String,
    captureListSnapshot() {}, animateListSnapshot() {}, applySwatchColors() {},
    clientMarksHtml: () => '', setClientMarks() {},
    withPreservedFocus(_root, _selector, _key, update) { rebuilds++; update(); }
  });
  const workspace = { key: 'repo', name: 'Repo', relWidth: 1, barBackground: 'red' };
  render({ workspaces: [workspace] });
  workspace.barBackground = 'linear-gradient(90deg, red 40%, blue 40%)';
  render({ workspaces: [workspace] });
  assert.equal(rebuilds, 1);
  assert.equal(attributes.get('data-bg'), workspace.barBackground);
  assert.equal(fill.style.background, workspace.barBackground);
});


test('reduced motion reveals mounted heatmap cells and invalidates the pending frame', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const cellAttributes = new Set(['data-motion-hidden', 'opacity', 'data-d']);
  const classes = new Set(['is-motion-pending']);
  const context = {
    state: { motion: 'entry' }, heatmapMotionGeneration: 1, settleHeroNumber: null, homeLimitMotion: null,
    motionPreferenceApi: { normalize: value => value }, prefersReducedMotion: () => true,
    document: { documentElement: { dataset: {} } },
    els: { heatmap: {
      querySelectorAll: () => [{ removeAttribute: name => cellAttributes.delete(name) }],
      classList: { remove: name => classes.delete(name) }
    } }
  };
  vm.runInNewContext(js.slice(js.indexOf('function applyReduceMotionPreference('), js.indexOf('function captureGeometry('))
    + js.slice(js.indexOf('function revealHeatmapEntry('), js.indexOf('function animateHeatmapEntry(')), context);
  context.applyReduceMotionPreference('on');
  assert.deepEqual([...cellAttributes], ['data-d']);
  assert.equal(classes.has('is-motion-pending'), false);
  assert.equal(context.heatmapMotionGeneration, 2);
});

test('the heatmap entry waits for the Dashboard to be ready, then plays by week without keyboard focus', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const timers = [];
  const delays = [];
  const classes = new Set();
  const columns = Array.from({ length: 3 }, () => ({
    animate: (_frames, options) => {
      delays.push(options.delay);
      return { finished: new Promise(() => {}) };
    }
  }));
  const context = {
    state: { tab: 'activity', stageView: '2d', motion: 'entry' },
    dashboardReady: false, refreshRunning: false, heatmapMotionGeneration: 0,
    HEATMAP_MOTION_MS: 720, HEAT_CELL_MOTION_MS: 280,
    document: { hidden: false, hasFocus: () => false },
    window: { addEventListener() {} },
    prefersReducedMotion: () => false,
    requestAnimationFrame: callback => callback(),
    setTimeout: callback => timers.push(callback),
    els: { heatmap: {
      classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
      querySelectorAll: selector => selector === '.heat-base-layer .heat-column' ? columns : []
    } }
  };
  vm.runInNewContext(js.slice(js.indexOf('function animateHeatmapEntry('), js.indexOf('function animateSectionReveal(')), context);

  context.animateHeatmapEntry();
  assert.deepEqual(delays, [], 'the document reports visible before the window is shown');
  assert.equal(classes.has('is-motion-pending'), true);

  context.dashboardReady = true;
  timers.shift()();
  assert.deepEqual(delays, [0, 220, 440], 'weeks fade in from oldest to newest');
  assert.equal(classes.has('is-motion-pending'), false, 'a visible heatmap never stays transparent');
});

test('Dashboard date labels format UTC calendar keys independently of the desktop timezone', () => {
  const expected = [];
  const context = {
    state: { locale: 'en-US' },
    Date: class {
      static UTC(...args) { return Date.UTC(...args); }
      constructor(epoch) { this.date = new Date(epoch); }
      toLocaleString(locale, options) {
        expected.push(options.timeZone);
        return this.date.toLocaleString(locale, { timeZone: 'America/Los_Angeles', ...options });
      }
    }
  };
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  vm.runInNewContext(js.slice(js.indexOf('function monthLabel('), js.indexOf('function chartSize(')), context);
  assert.equal(context.monthLabel('2026-11'), 'Nov');
  assert.equal(context.longDate('2026-11-26'), 'Nov 26');
  assert.deepEqual(expected, ['UTC', 'UTC']);
});


test('2D heatmap assigns one tab stop across recorded dates and retains the selected day', () => {
  const document = { activeElement: null };
  let focusCalls = 0;
  const cell = date => {
    const attributes = new Map([['data-d', date]]);
    return {
      getAttribute: name => attributes.get(name),
      hasAttribute: name => attributes.has(name),
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: name => attributes.delete(name),
      focus(options) {
        assert.equal(options.preventScroll, true);
        document.activeElement = this;
        focusCalls += 1;
      }
    };
  };
  const [earlier, unrecorded, latest] = ['2026-11-24', '2026-11-25', '2026-11-26'].map(cell);
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const state = { locale: 'en-US', dayMap: new Map([['2026-11-24', {}], ['2026-11-26', {}]]) };
  const context = { state, document, els: { heatmap: { querySelectorAll: () => [earlier, unrecorded, latest] } } };
  vm.runInNewContext(js.slice(js.indexOf('const HEATMAP_DAY_SELECTOR'), js.indexOf('function setHeatmapMarkup(')), context);
  assert.equal(context.syncHeatmapKeyboard(), latest);
  assert.equal(latest.getAttribute('tabindex'), '0');
  assert.equal(latest.getAttribute('aria-label'), 'November 26, 2026');
  assert.equal(earlier.getAttribute('tabindex'), '-1');
  assert.equal(unrecorded.hasAttribute('tabindex'), false);
  assert.equal(context.syncHeatmapKeyboard('2026-11-24'), earlier);
  document.activeElement = earlier;
  assert.equal(context.syncHeatmapKeyboard(), earlier);
  assert.equal(focusCalls, 0);
  state.dayMap.delete('2026-11-24');
  assert.equal(context.syncHeatmapKeyboard(), latest);
  assert.equal(earlier.hasAttribute('tabindex'), false);
  assert.equal(document.activeElement, latest);
  assert.equal(focusCalls, 1);
});

test('Live Flow configures sync/stagger flowMode and applies workspace-gradient and flowPhase via CSSOM without inline style', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const props = new Map();
  const makeNode = (attr, value) => ({
    attributes: new Map([[attr, value]]),
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    style: {
      setProperty(k, v) { props.set(`${attr}:${k}`, v); }
    }
  });
  const gradientNode = makeNode('data-workspace-gradient', 'linear-gradient(115deg, red, blue)');
  const phaseNode = makeNode('data-flow-phase', '-1.5');
  const applySwatch = dashboardFunction('applySwatchColors', '\nfunction findByDataset(', {});
  applySwatch({
    querySelectorAll(sel) {
      if (sel === '[data-workspace-gradient]') return [gradientNode];
      if (sel === '[data-flow-phase]') return [phaseNode];
      return [];
    }
  });
  assert.equal(props.get('data-workspace-gradient:--workspace-gradient'), 'linear-gradient(115deg, red, blue)');
  assert.equal(props.get('data-flow-phase:--topo-flow-phase'), '-1.5');
  assert.doesNotMatch(js, /style="[^"]*(?:--workspace-gradient|--topo-flow-phase)/);

  const syncClock = dashboardFunction('syncTopologyAnimationClock', '\nfunction layoutTopologyLinks(', {});
  const topoAligned = { animationName: 'topoBeamTravel', startTime: 0 };
  const topoLate = { animationName: 'topoWorkspaceSweep', startTime: 1450 };
  const other = { animationName: 'fadeIn', startTime: 800 };
  syncClock({
    getAnimations(opts) {
      assert.equal(opts?.subtree, true);
      return [topoAligned, topoLate, other];
    }
  });
  assert.equal(topoAligned.startTime, 0);
  assert.equal(topoLate.startTime, 0);
  assert.equal(other.startTime, 800);

  assert.equal(desktopSettings().dashboardFlowMode, 'sync');
  assert.match(html, /<select id="dashFlowMode">[\s\S]*?<option value="sync"[^>]*>[\s\S]*?<option value="stagger"[^>]*>/);
});

function activityRenderFixture() {
  let hidden = true;
  const reveals = [];
  const card = () => ({ classList: { toggle() {}, contains: () => false } });
  const context = {
    heightMotion: { capture() {} },
    window: { matchMedia: () => ({ matches: false }), TokenMonitorSubscriptionUi: { reveal() {} } },
    topologyMotion: null,
    topologyMotionApi: require('../../src/electron/renderer/dashboard/topologyMotion'),
    state: { stageView: 'flow', settings: { dashboardShowVelocity: false, dashboardShowQuotas: false } },
    lastRenderedTab: 'activity',
    els: {
      heroBand: card(), visualBand: card(), velocity: card(), quotasCard: card(), lowerCards: [],
      topology: { classList: {
        contains: () => hidden,
        toggle(_name, value) { hidden = value; }
      } },
      cards: { querySelectorAll: () => [], querySelector: () => null }
    },
    charts: { statsCards: () => [], statsCardsHtml: () => '' },
    t: key => key,
    heatmapMotionGeneration: 0,
    renderHeatLegend() {},
    balanceStatCards() {},
    renderHero() {},
    renderWorkPanel() {},
    renderBreakdown() {},
    renderTopology(_overview, revealed) {
      assert.equal(hidden, false);
      reveals.push(revealed);
    }
  };
  return { context, reveals, renderActivity: dashboardFunction('renderActivity', '\nfunction drawerStatGrid(', context) };
}

test('returning to Live Flow requests clock sync even when its topology is retained', () => {
  const { context, reveals, renderActivity } = activityRenderFixture();
  renderActivity({});
  renderActivity({});
  context.lastRenderedTab = 'trends';
  renderActivity({});
  assert.deepEqual(reveals, [true, false, true]);
});

test('Dashboard stage switches glide from the visible height, including a quick reversal', () => {
  const { context, renderActivity } = activityRenderFixture();
  const heights = { flow: 637, '2d': 212, '3d': 383 };
  const played = [];
  let drawn = null;
  context.els.activityCol = {
    dataset: {},
    setAttribute(_key, value) { this.dataset.stage = value; },
    getBoundingClientRect() {
      const visible = played.at(-1)?.effect.target === this ? drawn : null;
      return { height: visible ?? heights[this.dataset.stage] };
    },
    animate(frames, options) {
      const animation = {
        frames, options, playState: 'running', effect: { target: this },
        cancel() { this.playState = 'idle'; drawn = null; }
      };
      played.push(animation);
      return animation;
    }
  };
  Object.assign(context, {
    document: { hidden: false }, prefersReducedMotion: () => false,
    renderTopologyToggle() {}, todayKey: () => '2026-12-01', modelApi: {},
    ensureSkylineController: () => null, renderHeatLegend() {}, setHeatmapMarkup() {}, animateHeatmapEntry() {}
  });
  context.els.heatmap = { classList: { add() {}, remove() {}, contains: () => false } };
  context.charts.computeHeatmapIntensities = () => [];
  context.charts.contribHeatmap = () => ({ cells: [] });
  context.state.motion = 'update';
  const show = stage => { context.state.stageView = stage; renderActivity({}); };
  show('flow');
  show('2d');
  drawn = 420;
  context.state.motion = 'none'; // A resize redraw doesn't start new entry motion.
  show('2d');
  assert.equal(played.length, 1, 'unchanged destination keeps its clock');
  assert.equal(played[0].effect.target, context.els.activityCol);
  heights['2d'] = 280;
  show('2d');
  assert.equal(played[0].playState, 'idle');
  assert.equal(played.length, 2);
  drawn = 330;
  context.state.motion = 'update';
  show('flow');
  show('flow');
  show('3d');
  context.prefersReducedMotion = () => true;
  show('flow');
  assert.deepEqual(played.map(({ frames }) => Array.from(frames, f => f.height)), [
    ['637px', '212px'], ['420px', '280px'], ['330px', '637px'], ['637px', '383px']
  ]);
  for (const { frames, options } of played) {
    assert.equal(options, context.topologyMotionApi.GLIDE);
    assert.ok(frames.every(f => f.minHeight === '0px' && f.overflowY === 'clip'));
  }
});

test('re-enabling motion while Live Flow stays mounted resyncs card sweeps even with unchanged rails', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  let reduced = true;
  let syncCalls = 0;
  let created = 0;
  let destroyed = 0;
  let markupCalls = 0;
  const beamUpdates = [];
  const attrs = new Map();
  const beamCanvas = {};
  const port = (key, x, y) => ({
    getAttribute: (name) => name === 'data-port' ? key : null,
    getBoundingClientRect: () => ({ left: x, top: y, width: 8, height: 8 }),
    closest: () => null
  });
  const svg = {
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => attrs.set(name, value),
    querySelectorAll: () => []
  };
  const canvas = {
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 180 }),
    querySelector: (sel) => sel === '.dash-topo-beams' ? beamCanvas : null,
    querySelectorAll: (sel) => {
      if (sel === '[data-port]') return [port('dev:mac', 40, 60), port('hub-in:codex', 200, 60)];
      return [];
    }
  };
  const context = {
    state: { flowMode: 'sync' },
    els: {
      topology: {
        querySelector: (sel) => {
          if (sel === '.dash-topo-canvas') return canvas;
          if (sel === '.dash-topo-links') return svg;
          return null;
        }
      }
    },
    activeHover: null,
    topologyBeams: null,
    topologyBeamsWereReduced: false,
    topologyBeamEdgeEls: new Map(),
    topologyBeamsApi: {
      createTopologyBeamRenderer(el) {
        created += 1;
        return {
          canvas: el,
          update(beams) { beamUpdates.push(beams.length); },
          destroy() { destroyed += 1; }
        };
      }
    },
    window: { devicePixelRatio: 2 },
    document: { hidden: false, documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => '2.9s', colorScheme: 'dark' }),
    prefersReducedMotion: () => reduced,
    displayColor: (c) => c,
    escapeHtml: String,
    patchDashboardMarkup: () => ++markupCalls === 1,
    syncTopologyAnimationClock: (target) => {
      if (target === canvas) syncCalls += 1;
    }
  };
  vm.runInNewContext(
    js.slice(js.indexOf('function layoutTopologyLinks('), js.indexOf('\nfunction renderTopology(')),
    context
  );
  const graph = {
    devices: [{ id: 'mac' }],
    hubs: [{ id: 'codex' }],
    devToHub: [{ id: 'mac->codex', from: 'mac', to: 'codex', active: true, color: '#34d399', share: 1 }],
    hubToEnd: []
  };

  context.layoutTopologyLinks(graph);
  assert.equal(created, 1);
  assert.equal(destroyed, 0);
  assert.equal(syncCalls, 0);
  assert.deepEqual(beamUpdates, [0]);

  reduced = false;
  context.layoutTopologyLinks(graph);
  assert.equal(created, 1);
  assert.equal(syncCalls, 1);
  assert.deepEqual(beamUpdates, [0, 1]);

  context.layoutTopologyLinks(graph);
  assert.equal(syncCalls, 1);
  assert.deepEqual(beamUpdates, [0, 1, 1]);
});

test('a multi-tool Live Flow link passes every tool to its beam and traces them on the rail', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  let markup = '';
  let beams = [];
  const port = (key, x, y) => ({
    getAttribute: (name) => name === 'data-port' ? key : null,
    getBoundingClientRect: () => ({ left: x, top: y, width: 8, height: 8 }),
    closest: () => null
  });
  const svg = { getAttribute: () => null, setAttribute: () => {}, querySelectorAll: () => [] };
  const canvas = {
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 180 }),
    querySelector: (sel) => sel === '.dash-topo-beams' ? {} : null,
    querySelectorAll: (sel) => sel === '[data-port]' ? [port('dev:mac', 40, 60), port('hub-in:repo', 200, 60)] : []
  };
  const context = {
    state: { flowMode: 'sync' },
    els: { topology: { querySelector: (sel) => sel === '.dash-topo-canvas' ? canvas : sel === '.dash-topo-links' ? svg : null } },
    activeHover: null,
    topologyBeams: null,
    topologyBeamsWereReduced: false,
    topologyBeamEdgeEls: new Map(),
    topologyBeamsApi: { createTopologyBeamRenderer: (el) => ({ canvas: el, update(next) { beams = next; }, destroy() {} }) },
    window: { devicePixelRatio: 2 },
    document: { hidden: false, documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: () => '2.9s', colorScheme: 'dark' }),
    prefersReducedMotion: () => false,
    displayColor: (c) => c,
    escapeHtml: String,
    patchDashboardMarkup: (_el, html) => { markup = html; return true; },
    syncTopologyAnimationClock: () => {}
  };
  vm.runInNewContext(js.slice(js.indexOf('function layoutTopologyLinks('), js.indexOf('\nfunction renderTopology(')), context);
  context.layoutTopologyLinks({
    devices: [{ id: 'mac' }],
    hubs: [{ id: 'repo' }],
    devToHub: [{ id: 'mac->repo', from: 'mac', to: 'repo', active: true, color: '#aa0000', toolColors: ['#aa0000', '#00aa00', '#0000aa'], share: 1 }],
    hubToEnd: []
  });
  assert.deepEqual(Array.from(beams[0].colors), ['#aa0000', '#00aa00', '#0000aa']);
  const stops = [...markup.matchAll(/<stop offset="([\d.]+)"(?: class="topo-rail-neutral")?(?: stop-color="([^"]+)")?/g)].map((m) => [Number(m[1]), m[2] || 'neutral']);
  assert.deepEqual(stops, [[0, 'neutral'], [0.28, '#0000aa'], [0.64, '#00aa00'], [1, '#aa0000']]);
});

test('hero and drawer ribbons share segment geometry, with hover data only on the hero', () => {
  const context = {};
  dashboardFunction('escapeHtml', '\nfunction applyTranslations(', context);
  const segment = dashboardFunction('ribbonSegmentHtml', '\nfunction drawerTokenComposition(', context);
  const hero = segment('cacheRead', 2900, { label: 'Read & "reuse"', value: '2,900' });
  const drawer = segment('cacheRead', 2900);
  for (const html of [hero, drawer]) {
    assert.match(html, /class="dash-ribbon-seg dash-token-swatch kind-cacheRead"/);
    assert.match(html, /data-weight="2900"/);
  }
  assert.match(hero, /data-key="token-cacheRead".*data-tip-name="Read &amp; &quot;reuse&quot;".*data-tip-val="2,900"/);
  assert.doesNotMatch(drawer, /data-key|data-tip/);
});

test('drawer breakdown keeps the same values and escaped labels on linked and static rows', () => {
  const context = { t: String, formatCompact: String, displayColor: String };
  dashboardFunction('escapeHtml', '\nfunction applyTranslations(', context);
  dashboardFunction('shareText', '\nfunction renderBreakdown(', context);
  dashboardFunction('usageRowIcon', '\nfunction flowSessionDetails(', context);
  dashboardFunction('drawerRelatedSection', '\nfunction machineUsageHtml(', context);
  const rows = [{ id: 'a"b', label: '<model>', color: '#fff', tokens: 30 }];
  const render = options => context.drawerUsageBreakdown('dashboard.stack.model', rows, 40, options);
  const linked = render({ relatedKind: 'model', relatedIds: new Set(['a"b']) });
  const plain = render();
  for (const html of [linked, plain]) {
    assert.match(html, /&lt;model&gt;.*data-w="0.7500".*>30<.*>75\.0%</);
  }
  assert.match(linked, /<button type="button".*data-related-kind="model" data-related-id="a&quot;b"/);
  assert.doesNotMatch(plain, /<button|data-related-/);
  const noDrawer = render({ relatedKind: 'model', relatedIds: new Set() });
  assert.match(noDrawer, /&lt;model&gt;.*>75\.0%/);
  assert.doesNotMatch(noDrawer, /<button|data-related-/);
});

test('usage summaries keep zero values, omit unavailable context and format the currency prefix separately', () => {
  const summary = dashboardFunction('drawerUsageSummary', '\nfunction drawerTokenComposition(', {
    t: key => key, escapeHtml: String
  });
  const group = summary('39.2M', 'HK$20.38', [['Context', null], ['Cache', null]]);
  assert.match(group, /<small>HK\$<\/small>20\.38/);
  assert.doesNotMatch(group, /dash-usage-meta|Context|Cache/);
  const entry = summary('0', '—', [['Context', '0%'], ['Cache', null]]);
  assert.match(entry, /<strong>—<\/strong>/);
  assert.match(entry, /Context<b>0%<\/b>/);
  assert.doesNotMatch(entry, /Cache/);
});

test('group rows share a date and model only when all records agree and scale bars against the peak', () => {
  const render = dashboardFunction('drawerGroupMembers', '\nfunction subscriptionDrawerOpener(', {
    t: key => key, state: { locale: 'en-US' }, escapeHtml: String, formatCompact: String, formatCost: String
  });
  const first = { title: 'Project', modelLabel: 'review-model', totalTokens: 40, costUsd: 1, lastUsedAt: '2026-12-12T09:28:00' };
  const second = { ...first, totalTokens: 80, lastUsedAt: '2026-12-12T09:35:00' };
  const group = { projectLabel: 'Project', groupRows: [first, second] };
  const html = render(group);
  assert.equal(html.match(/review-model/g).length, 1);
  assert.equal(html.match(/Dec 12, 2026/g).length, 1);
  assert.doesNotMatch(html, /Project/);
  assert.match(html, /09:28.*data-w="0\.5000"/);
  assert.match(html, /09:35.*data-w="1\.0000"/);
  const mixed = render({ ...group, groupRows: [first, {
    ...second, modelLabel: 'other-model', title: 'Other', lastUsedAt: '2026-12-13T00:05:00'
  }] });
  assert.doesNotMatch(mixed, /dash-member-summary/);
  assert.match(mixed, /Dec 12, 2026.*review-model.*09:28/);
  assert.match(mixed, /Other.*Dec 13, 2026.*other-model.*00:05/);
  const crossProject = render({ ...group, groupRows: [first, {
    ...second, title: 'Worker', projectLabel: 'Desktop', modelLabel: 'other-model'
  }] });
  assert.match(crossProject, /class="dash-drawer-member-meta">Desktop · other-model<\/span>/);
  const missing = render({ ...group, groupRows: [{ ...first, lastUsedAt: '', totalTokens: 0 }] });
  assert.match(missing, /dash-member-activity">—.*data-w="0\.0000"/);
});

test('workspace device shares use owned tokens and withhold incomplete or mismatched splits', () => {
  const rows = dashboardFunction('workspaceDeviceRows', '\nfunction workspaceToolRows(', {});
  const machines = [{ deviceId: 'mac', name: 'Mac' }, { deviceId: 'pc', name: 'PC' }];
  const ws = { tokens: 100, deviceTokens: { mac: 30, pc: 70 } };
  assert.deepEqual(Array.from(rows(ws, machines), r => [r.label, r.tokens]), [['PC', 70], ['Mac', 30]]);
  assert.equal(rows(ws, machines.slice(1)).length, 0);
  assert.equal(rows({ ...ws, tokens: 95 }, machines).length, 0);
  assert.equal(rows({ ...ws, tokens: 120 }, machines).length, 0);
  assert.equal(rows({ tokens: 0 }, machines).length, 0);
});

test('Live Flow highlights immediately and only previews a settled, enabled hover', () => {
  const shown = [];
  let now = 1000;
  let focused = null;
  let pending = null;
  const context = {
    state: { settings: {}, tab: 'activity', stageView: 'flow', flowTooltipWarmUntil: 0 },
    performance: { now: () => now },
    activeHover: null,
    els: { tooltip: { dataset: {} } },
    setTimeout(fn, ms) { assert.equal(ms, 350); pending = fn; return 1; },
    clearTimeout() { pending = null; },
    applyTopologyFocus: (_, id) => { focused = id; },
    clearTopologyFocus: () => { focused = null; },
    showTopologyTooltip: (_, id) => {
      context.els.tooltip.dataset.visible = 'true';
      shown.push(id);
    }
  };
  dashboardFunction('hideTooltip', '\nfunction positionTooltip(', context);
  dashboardFunction('refreshActiveHover', '\nfunction applyLocalSessionActivity(', context);
  const preview = dashboardFunction('previewTopologyNode', "\nels.topology?.addEventListener('pointerover'", context);
  const node = id => ({
    dataset: { topoKind: 'hub', topoId: id }, isConnected: true,
    closest() { return this; }, matches: () => true
  });
  const first = node('first');
  const second = node('second');
  context.findByDataset = (_, _selector, match) => [first, second].find(n => n.isConnected && match(n));
  preview({ target: first, type: 'pointerover' });
  first.isConnected = false;
  pending();
  assert.equal(focused, null);
  assert.equal(context.activeHover, null);
  first.isConnected = true;
  preview({ target: first, type: 'pointerover' });
  assert.equal(focused, 'first');
  context.refreshActiveHover();
  assert.deepEqual(shown, []);
  const stale = pending;
  context.leaveTopologyNode({ target: first, type: 'pointerout' });
  assert.equal(pending, null);
  assert.equal(focused, null);
  preview({ target: second, type: 'pointerover' });
  stale();
  assert.deepEqual(shown, []);
  pending();
  assert.deepEqual(shown, ['second']);
  context.leaveTopologyNode({ target: second, type: 'pointerout' });
  assert.equal(context.els.tooltip.dataset.visible, 'false');
  now += 499;
  preview({ target: first, type: 'pointerover' });
  assert.deepEqual(shown, ['second', 'first']);
  assert.equal(pending, null);
  preview({ target: second, type: 'pointerover', relatedTarget: first });
  assert.deepEqual(shown, ['second', 'first', 'second']);
  context.leaveTopologyNode({ target: second, type: 'pointerout' });
  now += 501;
  preview({ target: second, type: 'pointerover' });
  assert.equal(typeof pending, 'function');
  assert.equal(context.els.tooltip.dataset.visible, 'false');
  shown.length = 0;
  preview({ target: first, type: 'focusin' });
  assert.deepEqual(shown, ['first']);
  context.state.settings.dashboardShowFlowTooltips = false;
  context.hideTooltip({ keepPath: true });
  assert.equal(context.activeHover.nodeId, 'first');
  assert.equal(context.els.tooltip.dataset.visible, 'false');
  first.isConnected = false;
  context.refreshActiveHover();
  assert.equal(focused, null);
  assert.equal(context.activeHover, null);
  for (const type of ['pointerover', 'focusin']) {
    preview({ target: second, type });
    assert.equal(focused, 'second');
    assert.equal(pending, null);
    context.leaveTopologyNode({ target: second });
  }
  assert.deepEqual(shown, ['first']);
});

test('Live Flow uses workspace device shares, then tool shares when attribution is incomplete', () => {
  const raw = {
    tokens: 100, deviceTokens: { a: 70, b: 30 },
    accordionRows: [{ name: 'Codex', value: 100, color: '#abc' }]
  };
  const machines = ['a', 'b'].map(deviceId => ({ deviceId, name: 'Mac ' + deviceId, deviceKind: 'desktop' }));
  const topology = { mode: 'sessions', hubs: [{ raw, name: 'Repo', id: 'ws', tokens: 100, cost: 5 }] };
  const tooltip = {};
  const context = {
    state: { overview: { fleet: { machines } }, flowView: topology }, els: { tooltip }, activeHover: null,
    t: String, displayColor: String, escapeHtml: String, formatCompact: String, formatCost: String,
    shareText: n => (n * 100) + '%', applySwatchColors() {}, positionTooltip() {}
  };
  dashboardFunction('workspaceDeviceRows', '\nfunction syncScrollFades(', context);
  context.showTopologyTooltip('hub', 'ws', {});
  assert.match(tooltip.innerHTML, /Mac a.*70%.*Mac b.*30%/);
  raw.deviceTokens.b = 0;
  context.showTopologyTooltip('hub', 'ws', {});
  assert.doesNotMatch(tooltip.innerHTML, /Mac a/);
  assert.match(tooltip.innerHTML, /Codex.*100%/);
});

test('Live Flow previews use the group owner, not the first identifiable member', () => {
  const tooltip = {};
  const group = { id: 'group', memberDeviceIds: ['a'], deviceId: '', totalTokens: 300, raw: { groupRows: [{}, {}] } };
  const topology = { mode: 'sessions', devices: [{ id: 'a', name: 'Mac' }], endpoints: [group] };
  const show = dashboardFunction('showTopologyTooltip', '\nfunction syncScrollFades(', {
    state: { overview: {}, flowView: topology }, els: { tooltip }, activeHover: null, t: String,
    formatCompact: String, formatCost: String, escapeHtml: String, flowSessionDetails: () => '', positionTooltip() {}
  });
  show('endpoint', group.id, {});
  assert.doesNotMatch(tooltip.innerHTML, /Mac/);
  group.deviceId = 'a';
  show('endpoint', group.id, {});
  assert.match(tooltip.innerHTML, /Mac/);
});

test('Live Flow session previews separate group counts from the context meter and keep zero visible', () => {
  const context = {
    sessionRowsApi, escapeHtml: value => String(value).replaceAll('<', '&lt;'),
    t: (key, params) => params ? params.count + ' 個子代理' : key
  };
  context.sessionGroupBadgeLabel = dashboardFunction('sessionGroupBadgeLabel', '\nfunction isAutomatedSessionGroup(', context);
  const details = dashboardFunction('flowSessionDetails', '\nfunction showTopologyTooltip(', context);
  const node = { client: 'claude', modelLabel: 'swe-2-1 +1', reasoningEffort: 'max', subagentCount: 68 };
  const html = details({ ...node, context: { displayPercent: 100, tone: 'low' } });
  assert.match(html, /swe-2-1 \+1 · max<\/span><span>68 個子代理<\/span><\/div>/);
  assert.match(html, /tt-flow-context.*data-tone="low".*data-w="1".*>100%<\/span>/);
  assert.match(details({ ...node, context: { displayPercent: 0 } }), /data-w="0".*>0%<\/span>/);
  assert.doesNotMatch(details(node), /tt-flow-context/);
  assert.equal(details({ modelLabel: '' }), '');
  assert.match(details({ modelLabel: '<model>' }), /&lt;model>/);
});

test('device summary keeps accounting status, tool shares, and only supported token components', () => {
  const context = {
    t: String, escapeHtml: String, formatCompact: String, formatCost: String, displayColor: String,
    formatAccountingValue: (status, value) => status === 'unavailable' ? '—' : value,
    modelApi: require('../../src/electron/renderer/dashboard/dashboardModel'),
    shareText: n => (n * 100) + '%', usageRowIcon: () => ''
  };
  dashboardFunction('drawerUsageSummary', '\nfunction drawerGroupMembers(', context);
  dashboardFunction('breakdownRowContent', '\nfunction renderBreakdown(', context);
  dashboardFunction('drawerRelatedSection', '\nfunction workspaceUsageHtml(', context);
  const machine = {
    tokens: 100, cost: 8, sessionCount: 2, liveTokPerSec: 23,
    periodData: { totalTokens: 100, clients: { codex: 90, claude: 10 } }
  };
  const html = context.machineUsageHtml(machine);
  assert.match(html, /dash-usage-summary.*23 tok\/s.*Codex.*90%/);
  assert.doesNotMatch(html, /dash-drawer-composition|dash-drawer-stat/);
  machine.periodData.cacheReadTokens = 60;
  assert.match(context.machineUsageHtml(machine), /dash-drawer-composition.*cacheRead/);
  assert.doesNotMatch(context.machineUsageHtml({ ...machine, accountingStatus: 'unavailable' }), /Codex|cacheRead/);
});

test('workspace drawer puts verified composition before tools and devices and drops incomplete percentages', () => {
  const member = { projectLabel: 'Repo', totalTokens: 100, raw: { inputTokens: 10, cacheReadTokens: 70, outputTokens: 20 } };
  const context = {
    state: { overview: { sessions: [member], fleet: { machines: [{ deviceId: 'a', name: 'Mac' }] } } },
    modelApi: require('../../src/electron/renderer/dashboard/dashboardModel'),
    t: String, escapeHtml: String, formatCompact: String, formatCost: String, displayColor: String,
    shareText: n => (n * 100) + '%', usageRowIcon: () => ''
  };
  dashboardFunction('workspaceDeviceRows', '\nfunction usageRowIcon(', context);
  dashboardFunction('drawerUsageSummary', '\nfunction drawerGroupMembers(', context);
  dashboardFunction('segmentButtonsHtml', '\nfunction t(', context);
  dashboardFunction('breakdownRowContent', '\nfunction renderBreakdown(', context);
  dashboardFunction('drawerRelatedSection', '\nfunction renderUsageDrawer(', context);
  dashboardFunction('formatHeroPercent', '\nfunction renderHero(', context);
  const workspace = {
    name: 'Repo', tokens: 100, share: 0.5, cost: 8, deviceTokens: { a: 100 },
    modelTokens: { 'model-A': 60, 'model-B': 25 },
    accordionRows: [{ name: 'Codex', value: 100, color: '#abc' }]
  };
  const html = context.workspaceUsageHtml(workspace);
  assert.match(html, /tokenShare.*50%.*hero.cacheHit.*88%.*dash-drawer-composition.*stack.client.*Codex.*work.devices.*Mac/);
  assert.doesNotMatch(html, /topology.colTools/);
  assert.match(html, /data-workspace-axis="client" aria-pressed="true"/);
  context.state.drawer = { kind: 'workspace', workspaceAxis: 'model' };
  const models = context.workspaceUsageHtml(workspace);
  assert.match(models, /data-workspace-axis="model" aria-pressed="true".*model-A.*60%.*model-B.*25%.*projects.unknownModel.*15%.*work.devices.*Mac/);
  assert.doesNotMatch(models, /Codex/);
  assert.equal(models.split('dashboard.breakdown.title')[0], html.split('dashboard.breakdown.title')[0]);
  assert.match(context.workspaceUsageHtml({ ...workspace, modelTokens: {} }), /projects.unknownModel.*100%/);
  context.state.drawer.workspaceAxis = 'client';
  const incomplete = context.workspaceUsageHtml({ ...workspace, tokens: 125 });
  assert.doesNotMatch(incomplete, /hero.cacheHit|dash-drawer-composition/);
  assert.match(incomplete, /tokenShare.*Codex/);

  const modelOnly = context.workspaceUsageHtml({ ...workspace, accordionRows: [] });
  assert.match(modelOnly, /data-workspace-axis="model".*projects.unknownTool.*100%/);
});

test('opening a reconciled drawer after session detail removes the previous summary and composition', () => {
  const { Element } = require('../helpers/notchPanel');
  const rendererDom = require('../../src/electron/renderer/domReconcile').create();
  const document = { activeElement: null };
  const drawerBody = new Element('div', document);
  const block = (name, text) => {
    const el = new Element('div', document);
    el.className = name;
    el.textContent = text;
    return el;
  };
  const render = kind => rendererDom.reconcileChildren(drawerBody, [block('dash-usage-summary', kind)]);
  const open = dashboardFunction('openDrawer', '\nfunction refreshActiveHover(', {
    state: {}, els: { drawer: { dataset: {} }, drawerBody }, drawerRequestToken: 0,
    rendererDom, renderedMarkup: new WeakMap(), renderUsageDrawer: render, renderAttributionDrawer: render
  });
  for (const kind of ['workspace', 'machine', 'client', 'model']) {
    open({ kind });
    // Session detail fills the same body directly, outside the reconciler.
    drawerBody.replaceChildren(block('dash-usage-summary', '9.7M'), block('dash-drawer-composition', '55%'));
    open({ kind });
    assert.deepEqual(drawerBody.children.map(child => child.textContent), [kind]);
  }
});
function workPanelContext() {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const panel = { scrollTop: 0, clientHeight: 540, scrollHeight: 2112, querySelectorAll: () => [] };
  const state = { periodKey: 'today', selectedDeviceId: 'all', workMode: 'sessions', locale: 'en' };
  const context = {
    state, els: { workPanel: panel, workSummary: {} }, lastWorkStructureSig: '',
    sessionLiveApi: require('../../src/shared/sessionLive'), sessionRowsApi,
    escapeHtml: String, displayColor: String, formatCompact: String, formatCost: String,
    t: (key, args) => key === 'dashboard.fleet.activeAgents' ? `${key} ${args.count}` : key,
    clientMarksHtml: () => '', formatAccountingValue: String, applySwatchColors() {}, captureListSnapshot() {}, animateListSnapshot() {},
    withPreservedFocus(_el, _sel, _key, render) { render(); }
  };
  vm.runInNewContext(js.slice(js.indexOf('function sessionGroupBadgeLabel('), js.indexOf('\nfunction renderTopology(')), context);
  return context;
}

test('Work Panel summary follows the selected tab across Fleet and single-device activity changes', () => {
  const { state, els, renderWorkPanel } = workPanelContext();
  const workspaces = Array.from({ length: 13 }, (_, i) => ({ key: String(i), name: 'Repo ' + i, relWidth: 1 }));
  for (const count of [4, 1]) {
    const machines = Array.from({ length: count }, (_, i) => ({ deviceId: String(i), name: 'Device ' + i }));
    const fleet = { isFleetMode: count > 1, machines, fleetTotals: { onlineCount: count } };
    for (const active of [false, true]) {
      const sessions = ['idle', 'running', 'waiting'].map((status, i) => ({
        key: String(i), title: 'Session ' + i, activityState: active ? status : 'idle'
      }));
      const summaries = {};
      for (const mode of ['sessions', 'running', 'workspaces', 'devices']) {
        state.workMode = mode;
        renderWorkPanel({ sessions, workspaces, fleet });
        summaries[mode] = els.workSummary.textContent;
      }
      assert.deepEqual(summaries, {
        sessions: active ? 'dashboard.fleet.activeAgents 2' : '3',
        running: active ? 'dashboard.fleet.activeAgents 2' : 'dashboard.work.emptyRunning',
        workspaces: '12',
        devices: `${count}/${count}`
      });
    }
  }
});

test('Work Panel clears previous counts for empty and incomplete lists', () => {
  const { state, els, renderWorkPanel } = workPanelContext();
  const emptyKeys = {
    devices: 'dashboard.empty', sessions: 'dashboard.work.emptySessions',
    running: 'dashboard.work.emptyRunning', workspaces: 'dashboard.work.emptyWorkspaces'
  };
  for (const [mode, key] of Object.entries(emptyKeys)) {
    state.workMode = mode;
    renderWorkPanel({});
    assert.equal(els.workSummary.textContent, key);
    if (mode === 'devices') continue;
    renderWorkPanel({ sessionsIncomplete: true, fleet: { isFleetMode: true } });
    assert.equal(els.workSummary.textContent, '');
    assert.match(els.workPanel.innerHTML, /sessions.incomplete/);
  }
});

test('the session card exposes all 33 rows and grows larger lists without losing position on refresh', () => {
  const context = workPanelContext();
  const { state, els: { workPanel: panel } } = context;
  const sessions = Array.from({ length: 120 }, (_, i) => ({
    key: 'session-' + i, title: 'Session ' + i, activityState: 'idle', totalTokens: 100, costUsd: 1
  }));
  const rows = () => panel.innerHTML.match(/data-session-key=/g).length;
  context.renderWorkPanel({ sessions: sessions.slice(0, 33) });
  assert.equal(context.els.workSummary.textContent, '33');
  assert.equal(rows(), 33);
  assert.match(panel.innerHTML, /data-session-key="session-32"/);
  state.overview = { sessions };
  context.renderWorkPanel(state.overview);
  assert.ok(rows() < 120);
  panel.scrollTop = 1500;
  context.revealMoreSessions();
  context.revealMoreSessions();
  assert.equal(rows(), 120);
  assert.equal(panel.scrollTop, 1500);
  state.periodKey = 'yesterday';
  context.renderWorkPanel(state.overview);
  assert.equal(panel.scrollTop, 0);
  assert.ok(rows() < 120);
});
test('a refresh that adds sessions past the loaded batch reveals them when the list is already at its end', async () => {
  const context = workPanelContext();
  const { state, els: { workPanel: panel } } = context;
  panel.scrollHeight = 1000;
  const sessions = Array.from({ length: 49 }, (_, i) => ({
    key: 'session-' + i, title: 'Session ' + i, activityState: 'idle', totalTokens: 100, costUsd: 1
  }));
  const rows = () => panel.innerHTML.match(/data-session-key=/g).length;
  state.overview = { sessions: sessions.slice(0, 48) };
  context.renderWorkPanel(state.overview);
  panel.scrollTop = 460;
  state.overview = { sessions };
  context.renderWorkPanel(state.overview);
  assert.equal(rows(), 48);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows(), 49);
  assert.equal(panel.scrollTop, 460);
});
test('session focus rings stay inside the scrollable session list', () => {
  const css = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.css');
  assert.match(css, /\.dash-work-list > \.dash-session-row:focus-visible \{ outline-offset: -2px; \}/);
  assert.ok(css.indexOf('.dash-work-list > .dash-session-row:focus-visible') > css.indexOf('.dash-drawer-member-row\n):focus-visible'));
});

test('the Live Flow arrow opens what the frame holds back and closes everything', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const button = { hidden: false, dataset: {}, setAttribute: (name, value) => { button[name] = value; },
    classList: { toggle: (_name, on) => { button.hidden = on; } } };
  const context = { els: { topologyToggle: button }, t: (key) => key };
  vm.runInNewContext(js.slice(js.indexOf('function renderTopologyToggle('), js.indexOf('function renderTopology(overview')), context);
  const show = (more) => {
    context.renderTopologyToggle(more);
    return button.hidden ? 'hidden' : [button.dataset.topoMore, button['aria-expanded'], button['aria-label'].split('.').pop()].join(' ');
  };
  assert.equal(show({ expanded: false, squeezed: true }), 'open false showMore');
  assert.equal(show({ expanded: true, squeezed: false }), 'less true showLess', 'an opened flow can always be closed');
  assert.equal(show({ expanded: false, squeezed: false }), 'hidden', 'folded idle sessions have their own card');
  assert.equal(show(null), 'hidden', 'and the 2D and 3D views have no use for it');
});

test('an empty Live Flow closes, so later work does not reopen it', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const state = { flowOpen: true, flowIdleLimit: 12, flowView: {} };
  const context = { state, els: { topology: {} }, topologyResizeObserver: null, t: (key) => key, escapeHtml: (text) => text,
    renderTopologyToggle() {}, destroyTopologyBeams() {}, patchDashboardMarkup() {} };
  vm.runInNewContext(js.slice(js.indexOf('function renderTopology(overview'), js.indexOf('\n}\n', js.indexOf('function renderTopology(overview')) + 3), context);
  context.renderTopology({ topology: { devices: [] } });
  assert.deepEqual({ ...state }, { flowOpen: false, flowIdleLimit: 0, flowView: null });
});

test('folded Live Flow cards open the parent details or unfold idle sessions in place', () => {
  const js = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const parent = { key: 'claude:a' };
  const opened = [];
  const context = {
    state: { flowOpen: false, flowIdleLimit: 0, flowView: { endpoints: [{ id: 'codex:b', raw: {} }, { id: 'claude:a', raw: parent }] } },
    openDrawer: (request) => opened.push(request), render() {}
  };
  vm.runInNewContext(js.slice(js.indexOf('const TOPOLOGY_IDLE_BATCH'), js.indexOf('\nfunction leaveTopologyNode(')), context);
  const press = (topoMore, topoId) => context.handleTopologyMore({ dataset: { topoMore, topoId } });
  press('finished', 'more:claude:a');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].session, parent);
  assert.equal(context.state.flowIdleLimit, 0);
  const flow = () => [context.state.flowOpen, context.state.flowIdleLimit];
  press('open');
  assert.deepEqual(flow(), [true, 0], 'opening for running sessions unfolds no idle ones');
  press('reveal', 'more');
  assert.deepEqual(flow(), [true, 12]);
  press('less');
  assert.deepEqual(flow(), [false, 0]);
  assert.equal(opened.length, 1);
});
