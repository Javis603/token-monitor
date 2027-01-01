'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { THEME_PRESETS } = require('../../src/electron/renderer/themePresets');

const { createEdgeDockController } = require('../../src/electron/edgeDock/controller');
const { createWindowsDockBackdrop } = require('../../src/electron/edgeDock/windowsBackdrop');
const { EDGE_DOCK_METRICS, EDGE_DOCK_TIMING, edgeDockBubbleBounds, edgeDockCellLayout, edgeDockPlacementForDrop, normalizeSavedEdgeDockOffset, scaledEdgeDockMetrics } = require('../../src/electron/edgeDock/geometry');
const { toPolygons, toSvgPath } = require('../../src/electron/renderer/edgeDock/shapes');
const { historyRowKey } = require('../../src/electron/limits/historyIdentity');
const { normalizeEdgeDockPreferences } = require('../../src/electron/settings/desktopSurfaces.mts');
const { assertClearCells, assertWholeRail, crossesItself, depthInside } = require('./helpers/edgeDockSilhouette');

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.messages = [];
  }

  send(channel, payload) {
    this.messages.push({ channel, payload });
    FakeWebContents.onSend?.(this, channel, payload);
  }

  executeJavaScript(script) {
    this.scripts = [...this.scripts ?? [], script];
    return Promise.resolve();
  }

  setWindowOpenHandler() {}
  setZoomMode(mode) { this.zoomMode = mode; }
  getZoomFactor() { return this.zoomFactor ?? 1; }
  setZoomFactor(value) { this.zoomFactor = value; }
}

// The Windows dock paints a window at the least opacity there is before it shows it.
const inSight = (win) => win.visible && win.opacity > 1.5 / 255;

class FakeBrowserWindow extends EventEmitter {
  static instances = [];
  static zOrder = [];
  static shapeFails = false;
  static stageLoads = 'at once';

  // A window region, once set, is all of the window that takes input.
  static atPoint(point) {
    return this.zOrder.findLast((win) => !win.destroyed && win.visible && !win.ignoreMouse
      && point.x >= win.bounds.x && point.x < win.bounds.x + win.bounds.width
      && point.y >= win.bounds.y && point.y < win.bounds.y + win.bounds.height
      && (!win.region || win.region.some((rect) => (
        point.x >= win.bounds.x + rect.x && point.x < win.bounds.x + rect.x + rect.width
        && point.y >= win.bounds.y + rect.y && point.y < win.bounds.y + rect.y + rect.height
      ))));
  }

  constructor(options) {
    super();
    this.options = options;
    this.alwaysOnTop = options.alwaysOnTop === true;
    this.webContents = new FakeWebContents();
    this.bounds = { x: 0, y: 0, width: options.width, height: options.height };
    this.opacity = 1;
    this.opacityChanges = [];
    this.visible = false;
    this.destroyed = false;
    this.shapeCalls = [];
    this.backgroundMaterials = [];
    this.vibrancyCalls = [];
    this.hasShadowCalls = [];
    this.zOrderCalls = [];
    FakeBrowserWindow.instances.push(this);
  }

  // A native window can exist before its document has been requested.
  get surface() {
    if (this.requestedSurface) return this.requestedSurface;
    const kind = FakeBrowserWindow.controller.webSurface(this.webContents)?.kind;
    // The rail asks for its page as it is made. The Windows stage shows it too, once a drag starts.
    return kind === 'rail' ? 'stage' : kind ?? 'peek';
  }

  loadFile(_file, options) {
    this.requestedSurface = options.query.surface;
    this.loads = (this.loads || 0) + 1;
    assert.equal(this.webContents.zoomMode, 'isolated', 'zoom is isolated before navigation');
    const loads = this.surface === 'stage' ? FakeBrowserWindow.stageLoads : 'at once';
    if (loads === 'fails') return Promise.reject(new Error('no page'));
    if (FakeBrowserWindow.autoLoad && this.surface !== 'rail' && loads === 'at once') this.webContents.emit('did-finish-load');
    return Promise.resolve();
  }

  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  getOpacity() { return this.opacity; }
  getBounds() { return { ...this.bounds }; }
  setOpacity(value) { this.opacity = value; this.opacityChanges.push(value); }
  setBackgroundColor(value) { this.backgroundColor = value; }
  setIgnoreMouseEvents(value, options) { this.ignoreMouse = value; this.forwardMouse = value === true && options?.forward === true; }
  showInactive() { this.visible = true; this.zOrderCalls.push('showInactive'); this.orderFront(); }
  moveTop() { this.zOrderCalls.push('moveTop'); this.orderFront(); }
  orderFront() {
    FakeBrowserWindow.zOrder = FakeBrowserWindow.zOrder.filter((win) => win !== this);
    FakeBrowserWindow.zOrder.push(this);
  }
  setBounds(bounds) {
    if (inSight(this) && (bounds.width !== this.bounds.width || bounds.height !== this.bounds.height)) {
      this.resizedInSight = [...this.resizedInSight ?? [], [this.bounds, { ...bounds }]];
    }
    this.bounds = { ...bounds };
  }
  setSkipTaskbar(flag) { this.zOrderCalls.push(['setSkipTaskbar', flag]); }
  setAlwaysOnTop(flag, level) {
    this.alwaysOnTop = flag;
    this.zOrderCalls.push(['setAlwaysOnTop', flag, level]);
    if (flag) this.orderFront();
  }
  setVisibleOnAllWorkspaces() {}
  setHiddenInMissionControl() {}
  setShape(rects) {
    this.shapeCalls.push(rects);
    if (FakeBrowserWindow.shapeFails) throw new Error('region unavailable');
    this.region = rects;
  }
  setBackgroundMaterial(material) { this.backgroundMaterials.push(material); }
  setVibrancy(value) { this.vibrancyCalls.push(value); }
  setHasShadow(value) { this.hasShadowCalls.push(value); }
  destroy() { this.destroyed = true; }
}

class FakeIpcMain extends EventEmitter {
  constructor() {
    super();
    this.handlers = new Map();
  }

  handle(channel, handler) { this.handlers.set(channel, handler); }
  removeHandler(channel) { this.handlers.delete(channel); }
}

class FakeScreen extends EventEmitter {
  constructor(displays) {
    super();
    this.displays = displays;
    this.point = { x: displays[0].workArea.x, y: displays[0].workArea.y };
  }

  getPrimaryDisplay() { return this.displays[0]; }
  getAllDisplays() { return this.displays; }
  getCursorScreenPoint() { return this.point; }
  getDisplayNearestPoint(point) {
    return this.displays.find((display) => (
      point.x >= display.bounds.x
      && point.x < display.bounds.x + display.bounds.width
      && point.y >= display.bounds.y
      && point.y < display.bounds.y + display.bounds.height
    )) || this.displays[0];
  }
}

function sentPayload(win, surface) {
  return win.webContents.messages.filter((message) => (
    message.channel === 'edgeDock:render' && message.payload.surface === surface
  )).at(-1)?.payload;
}

function paintedCardBounds(win) {
  const shape = win.webContents.messages.filter(message => message.payload?.shape?.contentBounds).at(-1)?.payload.shape;
  const frame = shape?.contentBounds;
  const bounds = win.getBounds();
  return frame ? { ...bounds, y: bounds.y + frame.y, height: frame.height } : bounds;
}

// Drive the controller's polling, intent grace and animation frames on one clock.
function mockDockClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  return (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 16) t.mock.timers.tick(Math.min(16, ms - elapsed));
  };
}

function createFixture(options = {}) {
  FakeBrowserWindow.instances = [];
  FakeBrowserWindow.zOrder = [];
  FakeBrowserWindow.shapeFails = options.shapeFails === true;
  FakeBrowserWindow.stageLoads = options.stageLoads ?? 'at once';
  const settings = {
    edgeDockEnabled: true,
    edgeDockRefreshEnabled: true,
    edgeDockMode: 'always',
    edgeDockSide: 'right',
    edgeDockOffset: 0.3,
    edgeDockDisplayId: '1',
    windowsBackdrop: 'acrylic',
    ...(options.settings || {})
  };
  const displays = options.displays || [{
    id: 1,
    scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1200, height: 900 },
    workArea: { x: 0, y: 0, width: 1200, height: 860 }
  }];
  const screen = new FakeScreen(displays);
  const ipcMain = new FakeIpcMain();
  // Like the stage's page: what was painted last and what is being painted now, a frame
  // at a time until both are the newest.
  const paintStageFrame = (webContents, frame) => {
    const page = webContents.stagePage ??= { newest: 0, shown: 0, busy: false };
    page.newest = frame;
    if (page.busy) return;
    page.busy = true;
    const report = () => {
      const reported = { onScreen: page.shown || page.newest, painting: page.newest };
      const settled = page.shown === page.newest;
      page.shown = page.newest;
      page.busy = !settled;
      if (!settled) setTimeout(report, 16).unref?.();
      ipcMain.emit('edgeDock:stageFrame', { sender: webContents }, reported);
      options.onStageReport?.(webContents, reported);
    };
    setTimeout(report, 16).unref?.();
  };
  // Like the page, a bubble commits a reading once main has placed its card and
  // then reports it painted. `paintBubble: false` withholds the report.
  FakeWebContents.onSend = (webContents, channel, payload) => {
    // The page paints what it was sent two frames on, and says so.
    if (channel === 'edgeDock:paintRequest') options.onPaintRequest?.(webContents, payload);
    if (channel === 'edgeDock:paintRequest' && options.paintWindows !== false) {
      setTimeout(() => ipcMain.emit('edgeDock:windowPainted', { sender: webContents }, { token: payload.token }), 32).unref?.();
    }
    if (channel === 'edgeDock:shapeFrame' && payload.frame !== undefined && options.paintWindows !== false) paintStageFrame(webContents, payload.frame);
    if (options.paintBubble === false || channel !== 'edgeDock:render' || payload?.surface !== 'bubble') return;
    if (!payload.cell || payload.placed?.cellId !== payload.cell.id) return;
    ipcMain.emit('edgeDock:bubblePainted', { sender: webContents }, { reveal: payload.reveal, cellId: payload.cell.id });
  };
  const powerMonitor = new EventEmitter();
  const placements = [];
  const maskWindows = [];
  const haptics = [];
  const hapticCalls = [];
  const controller = createEdgeDockController({
    BrowserWindow: FakeBrowserWindow,
    ipcMain,
    powerMonitor,
    screen,
    platform: options.platform || 'win32',
    osRelease: options.osRelease ?? '24.6.0',
    rendererDir: '/renderer',
    preloadPath: '/preload.js',
    getSettings: () => settings,
    nativeGlass: () => options.nativeGlass === true,
    getSystemColorScheme: options.getSystemColorScheme || (() => 'dark'),
    liquidGlass: () => (typeof options.liquidGlass === 'function' ? options.liquidGlass() : options.liquidGlass || null),
    createGlass: options.createGlass,
    windowsBackdrop: options.windowsBackdrop,
    canRefreshLimits: options.canRefreshLimits,
    onRefreshLimits: options.onRefreshLimits,
    onRefreshLimitAccount: options.onRefreshLimitAccount,
    readLimitHistory: options.readLimitHistory,
    rememberLimitHistoryWindow: options.rememberLimitHistoryWindow,
    limitProbes: options.limitProbes,
    onWebSurfaceChanged: options.onWebSurfaceChanged,
    onCardPageLoaded: options.onCardPageLoaded,
    onDisplaysChanged: options.onDisplaysChanged,
    prefersReducedMotion: options.prefersReducedMotion || (() => true),
    cardSpring: options.cardSpring,
    isFullScreen: options.isFullScreen,
    primaryButtonDown: options.primaryButtonDown,
    installNonActivatingInput: options.installNonActivatingInput,
    keepStationaryAcrossSpaces: options.keepStationaryAcrossSpaces,
    applyShapeMask: (win, commands) => {
      maskWindows.push(win);
      if (win.surface === 'rail' || win.surface === 'stage') options.onRailMask?.(commands);
      return options.maskAvailable !== false;
    },
    performHaptic: (pattern, performanceTime) => {
      haptics.push(pattern);
      hapticCalls.push({ pattern, performanceTime });
    },
    onPlacementChange: (placement, { allDisplays }) => {
      placements.push(placement);
      if (allDisplays) {
        const { displayId, ...position } = placement;
        settings.edgeDockDisplayPlacements ??= {};
        settings.edgeDockDisplayPlacements[displayId] = position;
        return;
      }
      settings.edgeDockSide = placement.side;
      settings.edgeDockFloatingX = placement.floatingX;
      settings.edgeDockOffset = normalizeSavedEdgeDockOffset(placement.offset);
      settings.edgeDockDisplayId = placement.displayId;
      // Saving pushes the settings back into the dock before the drop has finished, the
      // appearance before the rest as main does it.
      controller.setAppearance({ language: 'en' });
      controller.sync();
    }
  });
  // `cells: null` starts the dock before any cell list has arrived, as a launch does.
  if (options.cells !== null) {
    controller.setCells(options.cells || [
      { id: 'claude', kind: 'provider', label: 'Claude' },
      { id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 70 },
      { id: 'cursor', kind: 'provider', label: 'Cursor' }
    ]);
  }
  FakeBrowserWindow.controller = controller;
  FakeBrowserWindow.autoLoad = false;
  controller.sync();
  if (options.load !== false) {
    for (const win of FakeBrowserWindow.instances) if (win.loads) win.webContents.emit('did-finish-load');
    FakeBrowserWindow.autoLoad = true;
  }
  const windowFor = (surface) => FakeBrowserWindow.instances.filter((win) => !win.destroyed && win.surface === surface).at(-1);
  const paintPeek = () => {
    const win = windowFor('peek');
    const payload = sentPayload(win, 'peek');
    ipcMain.emit('edgeDock:peekPainted', { sender: win.webContents }, { mode: payload.peekMode, shapeKey: payload.shape?.key });
  };
  // The page reports the unfurl's opening frame painted; the growth waits for it.
  const paintRail = () => {
    const win = windowFor('rail');
    ipcMain.emit('edgeDock:railPainted', { sender: win.webContents }, { reveal: sentPayload(win, 'rail').reveal });
  };
  return { controller, hapticCalls, haptics, ipcMain, powerMonitor, maskWindows, placements, screen, settings, windowFor, paintPeek, paintRail };
}

test('a fixed rail loads its auxiliary pages on demand and keeps them across visits', t => {
  const advance = mockDockClock(t);
  const loaded = [];
  const fixture = createFixture({ canRefreshLimits: () => true, onCardPageLoaded: id => loaded.push(id) });
  t.after(() => fixture.controller.stop());
  const { controller, screen, windowFor } = fixture;
  const rail = windowFor('rail'), bubble = windowFor('bubble'), peek = windowFor('peek');
  bubble.webContents.getProcessId = () => 17;
  const loads = () => [rail, peek, bubble].map(win => win.loads || 0);
  controller.setAppearance({ language: 'ja' });
  controller.sync();
  advance(1000);
  assert.deepEqual(loads(), [1, 0, 0]);
  assert.deepEqual(loaded, []);
  const point = { x: rail.bounds.x + 30, y: rail.bounds.y + 45 };
  screen.point = point;
  advance(80);
  assert.deepEqual(loads(), [1, 1, 1], 'start loading during hover intent');
  assert.deepEqual(loaded, [17]);
  assert.equal(controller.isInteracting(), true, 'the hover delay is part of the interaction');
  assert.equal(sentPayload(bubble, 'bubble').cell, null);
  advance(300);
  assert.equal(sentPayload(bubble, 'bubble').cell.id, 'claude');
  assert.equal(sentPayload(bubble, 'bubble').appearance.language, 'ja');
  screen.point = { x: 100, y: 100 };
  advance(1000);
  assert.equal(controller.isInteracting(), false);
  screen.point = point;
  advance(400);
  assert.deepEqual(loads(), [1, 1, 1]);
  assert.equal(controller.isInteracting(), true);
  assert.deepEqual(loaded, [17], 'reopening a warm page does not request another trim');
});

test('a forwarded move warms the card only over the rail and cannot open it on its own', t => {
  const fixture = createFixture({ platform: 'darwin' });
  const { controller, windowFor, screen, ipcMain } = fixture;
  t.after(() => controller.stop());
  const rail = windowFor('rail'), bubble = windowFor('bubble');
  const move = () => ipcMain.emit('edgeDock:pointer', { sender: rail.webContents });
  move();
  assert.equal(bubble.loads, undefined);
  screen.point = { x: rail.bounds.x + 30, y: rail.bounds.y + 45 };
  move();
  move();
  assert.equal(bubble.loads, 1);
  assert.equal(bubble.opacity, 0);
  assert.equal(sentPayload(bubble, 'bubble').cell, null);
  assert.equal(controller.webSurface(bubble.webContents).visible, false);
});

test('a late card after its selection disappears stays hidden and can serve a later click', t => {
  const fixture = createFixture({ load: false });
  const { controller, windowFor, ipcMain } = fixture;
  t.after(() => controller.stop());
  const rail = windowFor('rail'), bubble = windowFor('bubble');
  const click = () => ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
  click();
  controller.setCells([{ id: 'new', kind: 'provider', label: 'Other' }]);
  bubble.webContents.emit('did-finish-load');
  assert.equal(sentPayload(bubble, 'bubble').cell, null);
  assert.equal(bubble.opacity, 0);
  click();
  assert.equal(sentPayload(bubble, 'bubble').cell.id, 'new');
  assert.equal(bubble.loads, 1);
});

test('navigation restores isolated zoom before the first deferred frame, including a pending size preview', t => {
  const fixture = createFixture({ load: false, settings: { edgeDockSize: 'small', edgeDockBubbleSize: 'large' } });
  const { controller, ipcMain, windowFor, settings } = fixture;
  t.after(() => controller.stop());
  const rail = windowFor('rail'), card = windowFor('bubble'), peek = windowFor('peek');
  ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  controller.previewScale(1.5, 'bubble');
  function navigate(win, expected) {
    // A delayed file navigation can replace the blank document's zoom.
    win.webContents.setZoomMode('default');
    win.webContents.setZoomFactor(1);
    win.webContents.emit('did-navigate');
    assert.equal(win.webContents.zoomMode, 'isolated');
    assert.equal(win.webContents.getZoomFactor(), expected);
  }
  navigate(card, 1.5);
  settings.edgeDockMode = 'autoHide';
  controller.sync();
  navigate(peek, 0.85);
  assert.equal(card.webContents.getZoomFactor(), 1.25);
  assert.equal(rail.webContents.getZoomFactor(), 0.85);
});

test('a click before hover loads only the card and a late ready uses the latest selection', t => {
  const fixture = createFixture({ load: false, settings: { edgeDockRefreshEnabled: false } });
  const { ipcMain, controller, windowFor, settings } = fixture;
  t.after(() => controller.stop());
  const rail = windowFor('rail'), bubble = windowFor('bubble'), peek = windowFor('peek');
  const click = cellIndex => ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
  assert.equal(bubble.loads, undefined);
  click(0);
  click(1);
  assert.equal(bubble.loads, 1);
  assert.equal(peek.loads, undefined);
  assert.equal(sentPayload(bubble, 'bubble'), undefined);
  bubble.backgroundColor = '#121212';
  ipcMain.emit('edgeDock:ready', { sender: bubble.webContents });
  assert.equal(bubble.backgroundColor, '#00000000', 'early ready clears an opaque canvas before first paint');
  assert.equal(sentPayload(bubble, 'bubble').cell.id, 'codex');
  settings.edgeDockMode = 'autoHide';
  controller.sync();
  assert.equal(peek.loads, 1);
  peek.webContents.emit('did-finish-load');
  assert.equal(sentPayload(peek, 'peek').peeking, true);
});

test('macOS dock clears reused renderer backgrounds on both readiness paths after material switches', (t) => {
  let liquid = false;
  const fixture = createFixture({ platform: 'darwin', load: false,
    settings: { edgeDockMacBackdrop: 'transparent' },
    liquidGlass: () => liquid ? { dark: true } : null,
    createGlass: () => ({ update() {}, dispose() {} }) });
  t.after(() => fixture.controller.stop());
  for (const style of ['vibrancy', 'liquid-glass', 'transparent']) {
    liquid = style === 'liquid-glass';
    fixture.settings.edgeDockMacBackdrop = style;
    fixture.controller.sync();
    for (const surface of ['peek', 'rail', 'bubble']) {
      const win = fixture.windowFor(surface);
      win.backgroundColor = '#121212';
      fixture.ipcMain.emit('edgeDock:ready', { sender: win.webContents });
      assert.equal(win.backgroundColor, '#00000000', `${style}/${surface} renderer ready`);
      win.backgroundColor = '#121212';
      win.webContents.emit('did-finish-load');
      assert.equal(win.backgroundColor, '#00000000', `${style}/${surface} load/reload`);
    }
  }
});

test('Windows Edge Dock installs non-activating input on every surface, including rebuilt windows', (t) => {
  const installed = [];
  const fixture = createFixture({ installNonActivatingInput: (win) => installed.push(win) });
  t.after(() => fixture.controller.stop());
  assert.deepEqual(installed, FakeBrowserWindow.instances);
  assert.ok(installed.every((win) => win.options.focusable === false));
  fixture.controller.sync();
  assert.equal(installed.length, 3, 'ordinary sync does not reinstall native callbacks');
  fixture.settings.edgeDockEnabled = false;
  fixture.controller.sync();
  fixture.settings.edgeDockEnabled = true;
  fixture.controller.sync();
  assert.deepEqual(installed, FakeBrowserWindow.instances);
  assert.equal(installed.filter((win) => !win.destroyed).length, 3);
});

test('macOS Edge Dock keeps clicks from activating the app on every surface', (t) => {
  const installed = [];
  const fixture = createFixture({ platform: 'darwin', installNonActivatingInput: (win) => installed.push(win) });
  t.after(() => fixture.controller.stop());
  assert.deepEqual(installed, FakeBrowserWindow.instances);
  assert.equal(installed.length, 3);
});

test('macOS Edge Dock adds every surface to the stationary Space, including rebuilt windows', (t) => {
  const held = [];
  const fixture = createFixture({ platform: 'darwin', keepStationaryAcrossSpaces: (win) => held.push(win) });
  t.after(() => fixture.controller.stop());
  assert.deepEqual(held, FakeBrowserWindow.instances);
  assert.equal(held.length, 3);
  fixture.controller.sync();
  assert.equal(held.length, 3, 'ordinary sync does not re-add windows');
  fixture.settings.edgeDockEnabled = false;
  fixture.controller.sync();
  fixture.settings.edgeDockEnabled = true;
  fixture.controller.sync();
  assert.deepEqual(held, FakeBrowserWindow.instances);
  assert.equal(held.filter((win) => !win.destroyed).length, 3);
});

test('macOS Edge Dock puts the rail back in the stationary Space after the user drags it', async (t) => {
  const held = [];
  const fixture = createFixture({ platform: 'darwin', keepStationaryAcrossSpaces: (win) => held.push(win) });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  held.length = 0;
  fixture.screen.point = { x: 500, y: 420 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetY: 30, gestureId: 7 });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(held.includes(rail), false, 'nothing changes while the drag is in progress');
  held.length = 0;
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents }, { gestureId: 7, releasePoint: fixture.screen.point });
  assert.deepEqual(held, [rail]);
});

test('Windows Edge Dock leaves Space placement alone', (t) => {
  const held = [];
  const fixture = createFixture({ keepStationaryAcrossSpaces: (win) => held.push(win) });
  t.after(() => fixture.controller.stop());
  assert.equal(FakeBrowserWindow.instances.length, 3);
  assert.deepEqual(held, []);
});

test('Windows Edge Dock creates toolbar windows and reasserts taskbar exclusion and topmost after showing', (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const surfaces = ['peek', 'rail', 'bubble'];
  const expected = ['showInactive', ['setSkipTaskbar', true], ['setAlwaysOnTop', true, 'pop-up-menu']];

  for (const surface of surfaces) {
    const win = fixture.windowFor(surface);
    assert.equal(win.options.type, 'toolbar');
    assert.equal(win.options.skipTaskbar, true);
    assert.equal(win.options.thickFrame, false);
    assert.equal(win.options.alwaysOnTop, true);
    assert.deepEqual(win.zOrderCalls, expected, `${surface} reasserts taskbar exclusion and topmost after showing`);
  }

  fixture.controller.sync();
  for (const surface of surfaces) {
    assert.deepEqual(fixture.windowFor(surface).zOrderCalls, expected, `${surface} is not repeatedly raised`);
  }

  fixture.controller.stop();
  fixture.controller.sync();
  for (const win of FakeBrowserWindow.instances.filter((win) => !win.destroyed)) {
    win.webContents.emit('did-finish-load');
  }
  for (const surface of surfaces) {
    const win = fixture.windowFor(surface);
    assert.equal(win.options.type, 'toolbar');
    assert.deepEqual(win.zOrderCalls, expected, `${surface} reasserts taskbar exclusion and topmost after rebuild`);
  }
});

for (const event of ['resume', 'unlock-screen']) {
  for (const mode of ['always', 'autoHide', 'alwaysExceptFullScreen']) {
    test(`Windows ${event} restores all Dock surfaces without changing ${mode} visibility`, (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
      const fixture = createFixture({
        settings: { edgeDockMode: mode, edgeDockRefreshEnabled: false },
        isFullScreen: () => mode === 'alwaysExceptFullScreen'
      });
      t.after(() => fixture.controller.stop());
      if (mode === 'always') {
        const rail = fixture.windowFor('rail');
        const bubble = fixture.windowFor('bubble');
        fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
        fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
        fixture.screen.point = { x: paintedCardBounds(bubble).x + 30, y: paintedCardBounds(bubble).y + 30 };
      } else {
        fixture.paintPeek();
        fixture.screen.point = { x: 600, y: 400 };
      }
      const surfaces = ['peek', 'rail', 'bubble'].map(fixture.windowFor);
      const state = () => surfaces.map((win) => ({
        bounds: win.getBounds(), opacity: win.opacity, ignoreMouse: win.ignoreMouse,
        messages: win.webContents.messages.length
      }));
      const before = state();
      const counts = surfaces.map((win) => win.zOrderCalls.length);
      // Windows can retain WS_EX_TOPMOST while restoring the actual stacking
      // behind an ordinary window. Recovery must not trust that flag alone.
      const ordinary = new FakeBrowserWindow({ width: 1200, height: 900 });
      ordinary.showInactive();
      fixture.powerMonitor.emit(event);
      assert.deepEqual(state(), before, 'an open card stays open and hidden surfaces stay transparent');
      for (const win of surfaces) {
        assert.equal(win.alwaysOnTop, true);
        assert.ok(FakeBrowserWindow.zOrder.indexOf(win) > FakeBrowserWindow.zOrder.indexOf(ordinary));
      }
      // A later shell restore can overtake the immediate repair.
      for (const win of surfaces) win.alwaysOnTop = false;
      ordinary.moveTop();
      t.mock.timers.tick(500);
      for (const win of surfaces) {
        assert.equal(win.alwaysOnTop, true);
        assert.ok(FakeBrowserWindow.zOrder.indexOf(win) > FakeBrowserWindow.zOrder.indexOf(ordinary));
      }
      assert.deepEqual(surfaces.map((win) => win.zOrderCalls.length), counts.map((count) => count + 2));
      t.mock.timers.tick(5000);
      assert.deepEqual(surfaces.map((win) => win.zOrderCalls.length), counts.map((count) => count + 2), 'recovery ends after one follow-up');
    });
  }
}

test('Windows resume and unlock coalesce follow-ups and clean up when the Dock stops or restarts', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  fixture.controller.sync();
  assert.equal(fixture.powerMonitor.listenerCount('resume'), 1);
  assert.equal(fixture.powerMonitor.listenerCount('unlock-screen'), 1);
  const rail = fixture.windowFor('rail');
  const count = rail.zOrderCalls.length;
  fixture.powerMonitor.emit('resume');
  t.mock.timers.tick(200);
  fixture.powerMonitor.emit('unlock-screen');
  t.mock.timers.tick(300);
  assert.equal(rail.zOrderCalls.length, count + 2, 'the old follow-up was cancelled');
  t.mock.timers.tick(200);
  assert.equal(rail.zOrderCalls.length, count + 3);
  fixture.powerMonitor.emit('resume');
  fixture.settings.edgeDockEnabled = false;
  fixture.controller.sync();
  assert.equal(fixture.powerMonitor.listenerCount('resume'), 0);
  assert.equal(fixture.powerMonitor.listenerCount('unlock-screen'), 0);
  const stoppedCount = rail.zOrderCalls.length;
  fixture.powerMonitor.emit('resume');
  fixture.settings.edgeDockEnabled = true;
  fixture.controller.sync();
  for (const win of FakeBrowserWindow.instances.filter((win) => !win.destroyed)) win.webContents.emit('did-finish-load');
  const newRail = fixture.windowFor('rail');
  const newCount = newRail.zOrderCalls.length;
  t.mock.timers.tick(1000);
  assert.equal(rail.zOrderCalls.length, stoppedCount);
  assert.equal(newRail.zOrderCalls.length, newCount, 'stale callbacks do not raise rebuilt windows');
  assert.equal(fixture.powerMonitor.listenerCount('resume'), 1);
  assert.equal(fixture.powerMonitor.listenerCount('unlock-screen'), 1);
  fixture.powerMonitor.emit('resume');
  assert.equal(newRail.zOrderCalls.length, newCount + 1);
});

test('Windows resume leaves the painted refresh button above the rail shoulder', (t) => {
  const fixture = createFixture({ settings: { edgeDockMode: 'autoHide' }, canRefreshLimits: () => true });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  fixture.paintPeek();
  fixture.powerMonitor.emit('resume');
  assert.equal(FakeBrowserWindow.zOrder.at(-1), peek);
  assert.equal(FakeBrowserWindow.atPoint({ x: peek.bounds.x + peek.bounds.width / 2, y: peek.bounds.y + peek.bounds.height / 2 }), peek);
});

test('macOS does not install Windows resume recovery', (t) => {
  const fixture = createFixture({ platform: 'darwin' });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const count = rail.zOrderCalls.length;
  fixture.powerMonitor.emit('resume');
  assert.equal(fixture.powerMonitor.listenerCount('resume'), 0);
  assert.equal(fixture.powerMonitor.listenerCount('unlock-screen'), 0);
  assert.equal(rail.zOrderCalls.length, count);
});

for (const platform of ['win32', 'darwin']) {
  test(`${platform} card reveal repairs Windows stacking after wake recovery has ended`, (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const fixture = createFixture({ platform, settings: { edgeDockRefreshEnabled: false } });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const bubble = fixture.windowFor('bubble');
    const open = () => {
      fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
      fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
      fixture.screen.point = { x: paintedCardBounds(bubble).x + 30, y: paintedCardBounds(bubble).y + 30 };
    };
    open();
    fixture.powerMonitor.emit('resume');
    t.mock.timers.tick(5000);
    fixture.ipcMain.emit('edgeDock:dismiss', { sender: bubble.webContents });
    const ordinary = new FakeBrowserWindow({ width: 1200, height: 900 });
    ordinary.showInactive();
    const count = bubble.zOrderCalls.length;
    assert.equal(bubble.alwaysOnTop, true, 'the flag can stay set while native ordering is wrong');
    open();
    assert.equal(bubble.zOrderCalls.length, count + (platform === 'win32' ? 1 : 0));
    if (platform === 'win32') assert.equal(FakeBrowserWindow.zOrder.at(-1), bubble);
    assert.equal(bubble.opacity, 1);
    assert.equal(bubble.ignoreMouse, false);
    const revealedCount = bubble.zOrderCalls.length;
    fixture.controller.sync();
    t.mock.timers.tick(5000);
    assert.equal(bubble.zOrderCalls.length, revealedCount, 'steady visibility does not keep raising the card');
    fixture.ipcMain.emit('edgeDock:dismiss', { sender: bubble.webContents });
    ordinary.moveTop();
    open();
    assert.equal(bubble.zOrderCalls.length, revealedCount + (platform === 'win32' ? 1 : 0));
    if (platform === 'win32') assert.equal(FakeBrowserWindow.zOrder.at(-1), bubble);
  });
}

for (const mode of ['always', 'alwaysExceptFullScreen']) {
  test(`Windows card reveal restores the already-visible ${mode} rail as well`, (t) => {
    const fixture = createFixture({ settings: { edgeDockMode: mode, edgeDockRefreshEnabled: false } });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const bubble = fixture.windowFor('bubble');
    const peek = fixture.windowFor('peek');
    const ordinary = new FakeBrowserWindow({ width: 1200, height: 900 });
    ordinary.showInactive();
    const peekCount = peek.zOrderCalls.length;
    assert.equal(rail.opacity, 1);
    assert.equal(rail.alwaysOnTop, true);

    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });

    assert.equal(bubble.opacity, 1);
    assert.ok(FakeBrowserWindow.zOrder.indexOf(bubble) > FakeBrowserWindow.zOrder.indexOf(ordinary));
    assert.ok(FakeBrowserWindow.zOrder.indexOf(rail) > FakeBrowserWindow.zOrder.indexOf(ordinary), 'opening a card also restores its rail');
    assert.ok(FakeBrowserWindow.zOrder.indexOf(bubble) > FakeBrowserWindow.zOrder.indexOf(rail), 'the card stays above the rail');
    assert.equal(peek.zOrderCalls.length, peekCount, 'the concealed handle is not raised');
    assert.equal(peek.opacity, 0);
  });
}

test('Windows group recovery keeps the painted refresh action above the rail and card', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
  const fixture = createFixture({ canRefreshLimits: () => true });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  const peek = fixture.windowFor('peek');
  fixture.screen.point = { x: rail.bounds.x + 30, y: rail.bounds.y + 45 };
  t.mock.timers.tick(100);
  fixture.paintPeek();
  const ordinary = new FakeBrowserWindow({ width: 1200, height: 900 });
  ordinary.showInactive();
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'claude', height: 180 });
  const above = (front, back) => FakeBrowserWindow.zOrder.indexOf(front) > FakeBrowserWindow.zOrder.indexOf(back);
  assert.ok(above(rail, ordinary));
  assert.ok(above(bubble, rail));
  assert.ok(above(peek, bubble));
  assert.equal(FakeBrowserWindow.atPoint({ x: peek.bounds.x + 16, y: peek.bounds.y + 3 }), peek);
});

for (const platform of ['win32', 'darwin']) {
  test(`${platform} entering a visible rail recovers ordering once without a power event`, (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const fixture = createFixture({ platform, settings: { edgeDockMode: 'alwaysExceptFullScreen', edgeDockRefreshEnabled: false } });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const bubble = fixture.windowFor('bubble');
    const ordinary = new FakeBrowserWindow({ width: 1200, height: 900 });
    const point = { x: rail.bounds.x + 30, y: rail.bounds.y + 45 };
    const open = () => {
      fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
      fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'claude', height: 180 });
    };
    open();
    fixture.screen.point = { x: 600, y: 400 };
    t.mock.timers.tick(100);
    ordinary.showInactive();
    bubble.moveTop();
    const counts = [rail, bubble].map((win) => win.zOrderCalls.length);
    fixture.screen.point = point;
    t.mock.timers.tick(100);
    if (platform === 'win32') {
      assert.ok(FakeBrowserWindow.zOrder.indexOf(rail) > FakeBrowserWindow.zOrder.indexOf(ordinary));
      assert.ok(FakeBrowserWindow.zOrder.indexOf(bubble) > FakeBrowserWindow.zOrder.indexOf(rail));
    }
    const after = [rail, bubble].map((win) => win.zOrderCalls.length);
    assert.deepEqual(after, counts.map((count) => count + (platform === 'win32' ? 1 : 0)));
    t.mock.timers.tick(1000);
    assert.deepEqual([rail, bubble].map((win) => win.zOrderCalls.length), after, 'steady hover does not keep raising windows');

    fixture.screen.point = { x: paintedCardBounds(bubble).x + 30, y: paintedCardBounds(bubble).y + 30 };
    t.mock.timers.tick(100);
    ordinary.moveTop();
    bubble.moveTop();
    const beforeReturn = rail.zOrderCalls.length;
    fixture.screen.point = point;
    t.mock.timers.tick(100);
    assert.equal(rail.zOrderCalls.length, beforeReturn + (platform === 'win32' ? 1 : 0), 'returning from the card repairs the rail again');
  });
}

test('auto-hide haptics distinguish the handle reveal from the first hovered item', async (t) => {
  const fixture = createFixture({ platform: 'darwin', settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');

  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  assert.deepEqual(fixture.haptics, ['generic']);

  fixture.screen.point = {
    x: rail.bounds.x + rail.bounds.width / 2,
    y: rail.bounds.y + 40
  };
  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.deepEqual(fixture.haptics, ['generic', 'alignment']);
  assert.deepEqual(fixture.hapticCalls, [
    { pattern: 'generic', performanceTime: 'default' },
    { pattern: 'alignment', performanceTime: 'now' }
  ]);

  const disabled = createFixture({
    platform: 'darwin',
    settings: { edgeDockMode: 'autoHide', edgeDockHaptic: false }
  });
  t.after(() => disabled.controller.stop());
  disabled.ipcMain.emit('edgeDock:click', { sender: disabled.windowFor('peek').webContents });
  assert.deepEqual(disabled.haptics, []);
});

test('rail haptics once whenever the pointer enters an item', async (t) => {
  const fixture = createFixture({ platform: 'darwin' });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const centerX = rail.bounds.x + rail.bounds.width / 2;

  fixture.screen.point = { x: centerX, y: rail.bounds.y + 40 };
  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.deepEqual(fixture.haptics, ['alignment']);
  assert.deepEqual(fixture.hapticCalls, [{ pattern: 'alignment', performanceTime: 'now' }]);

  fixture.screen.point = { x: centerX, y: rail.bounds.y + 112 };
  await new Promise((resolve) => setTimeout(resolve, 55));
  assert.deepEqual(fixture.haptics, ['alignment', 'alignment']);

  await new Promise((resolve) => setTimeout(resolve, 55));
  assert.deepEqual(fixture.haptics, ['alignment', 'alignment']);

  fixture.screen.point = { x: rail.bounds.x - 20, y: rail.bounds.y + 40 };
  await new Promise((resolve) => setTimeout(resolve, 55));
  fixture.screen.point = { x: centerX, y: rail.bounds.y + 40 };
  await new Promise((resolve) => setTimeout(resolve, 55));
  assert.deepEqual(fixture.haptics, ['alignment', 'alignment', 'alignment']);
});

test('structural updates only haptic when the item under the pointer changes', async (t) => {
  const fixture = createFixture({ platform: 'darwin' });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.screen.point = {
    x: rail.bounds.x + rail.bounds.width / 2,
    y: rail.bounds.y + 40
  };

  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.deepEqual(fixture.haptics, ['alignment']);

  fixture.controller.setCells([
    { id: 'claude', kind: 'provider', label: 'Claude' },
    { id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 70 },
    { id: 'windsurf', kind: 'provider', label: 'Windsurf' }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 55));
  assert.deepEqual(fixture.haptics, ['alignment']);

  fixture.controller.setCells([
    { id: 'gemini', kind: 'provider', label: 'Gemini' },
    { id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 70 },
    { id: 'windsurf', kind: 'provider', label: 'Windsurf' }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 55));
  assert.deepEqual(fixture.haptics, ['alignment', 'alignment']);
});

test('an open card follows its cell id across removal and reorder', (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');

  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
  fixture.controller.setCells([
    { id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 70 },
    { id: 'cursor', kind: 'provider', label: 'Cursor' }
  ]);

  assert.equal(sentPayload(bubble, 'bubble').cell.id, 'codex');
  assert.equal(sentPayload(rail, 'rail').focusCellId, 'codex');
  const reordered = edgeDockBubbleBounds({
    railBounds: rail.bounds,
    cellIndex: 0,
    height: 180,
    workArea: fixture.screen.displays[0].workArea,
    side: 'right'
  });
  assert.equal(paintedCardBounds(bubble).y, reordered.y);

  fixture.settings.edgeDockSide = 'left';
  fixture.controller.sync();
  const moved = edgeDockBubbleBounds({
    railBounds: rail.bounds,
    cellIndex: 0,
    height: 180,
    workArea: fixture.screen.displays[0].workArea,
    side: 'left'
  });
  assert.equal(paintedCardBounds(bubble).x, moved.x);
  assert.ok(paintedCardBounds(bubble).x > rail.bounds.x);

  fixture.controller.setCells([{ id: 'cursor', kind: 'provider', label: 'Cursor' }]);
  assert.equal(sentPayload(rail, 'rail').focusCellId, null);
  assert.equal(bubble.opacity, 0);
  assert.equal(bubble.ignoreMouse, true);
});

test('updated content keeps an open card visible while its replacement is measured', (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');

  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
  fixture.controller.setCells([
    { id: 'claude', kind: 'provider', label: 'Claude' },
    { id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 35 },
    { id: 'cursor', kind: 'provider', label: 'Cursor' }
  ]);

  assert.deepEqual(sentPayload(bubble, 'bubble').placed, { cellId: 'codex', height: 180 });
  assert.equal(bubble.opacity, 1);
  assert.equal(bubble.ignoreMouse, false);

  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 220 });
  assert.deepEqual(sentPayload(bubble, 'bubble').placed, { cellId: 'codex', height: 220 });
  assert.equal(paintedCardBounds(bubble).height, 220);
  assert.equal(bubble.opacity, 1);
});

test('sidebar history reads only the open provider card and grows below the original card', async (t) => {
  const account = { provider: 'codex', accountKey: 'first' };
  const other = { provider: 'codex', accountKey: 'other' };
  const key = historyRowKey(account);
  const reads = [];
  const fixture = createFixture({ readLimitHistory: key => new Promise(resolve => reads.push({ key, resolve })) });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  const sender = { sender: bubble.webContents };
  fixture.controller.setCells([
    { id: 'codex-first', kind: 'provider', accounts: [{ record: account }] },
    { id: 'codex-other', kind: 'provider', accounts: [{ record: other }] }
  ]);
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', sender, { cellId: 'codex-first', height: 180 });
  const request = { key, cellId: 'codex-first', reveal: sentPayload(bubble, 'bubble').reveal };
  const read = fixture.ipcMain.handlers.get('edgeDock:readLimitHistory');
  assert.equal(await read(sender, { ...request, key: historyRowKey(other) }), null);
  assert.equal(await read({ sender: rail.webContents }, request), null);
  fixture.settings.limitsHistoryOpenMode = 'off';
  const hover = read(sender, request);
  const data = { key, windows: [] };
  assert.equal(reads[0].key, key);
  reads[0].resolve(data);
  assert.equal(await hover, data);

  fixture.settings.edgeDockHistoryOpenMode = 'click';
  assert.equal(await read(sender, request), null);
  assert.equal(reads.length, 1);
  const opening = read(sender, { ...request, interactive: true });
  assert.equal(reads[1].key, key);
  reads[1].resolve(data);
  assert.equal(await opening, data);

  const base = paintedCardBounds(bubble);
  fixture.ipcMain.emit('edgeDock:bubbleSize', sender, { cellId: 'codex-first', height: 330, historyExpanded: true });
  const expanded = paintedCardBounds(bubble);
  assert.equal(expanded.y, base.y);
  assert.equal(expanded.height, 330);
  fixture.controller.notifyHistoryChanged();
  assert.equal(bubble.webContents.messages.at(-1).channel, 'edgeDock:limitHistoryChanged');

  const disabled = read(sender, { ...request, interactive: true });
  fixture.settings.edgeDockHistoryOpenMode = 'off';
  reads[2].resolve(data);
  assert.equal(await disabled, null);
  assert.equal(await read(sender, { ...request, interactive: true }), null);

  fixture.settings.edgeDockHistoryOpenMode = 'hover';
  const stale = read(sender, { ...request, interactive: true });
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  reads[3].resolve(data);
  assert.equal(await stale, null);
});

test('Edge Dock saves a window choice for the account in its current quota card', (t) => {
  const account = { provider: 'codex', accountKey: 'first' };
  const writes = [];
  const fixture = createFixture({ rememberLimitHistoryWindow: (...args) => writes.push(args) });
  t.after(() => fixture.controller.stop());
  const rail = { sender: fixture.windowFor('rail').webContents };
  const bubble = fixture.windowFor('bubble');
  const sender = { sender: bubble.webContents };
  fixture.controller.setCells([{ id: 'codex', kind: 'provider', accounts: [{ record: account }] }]);
  fixture.ipcMain.emit('edgeDock:click', rail, { cellIndex: 0 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', sender, { cellId: 'codex', height: 180 });
  const request = {
    key: historyRowKey(account), cellId: 'codex', reveal: sentPayload(bubble, 'bubble').reveal,
    windowKey: require('../../src/shared/limits/usageItems').limitWindowKey({ kind: 'session' })
  };
  const choose = (event, payload) => fixture.ipcMain.emit('edgeDock:rememberLimitHistoryWindow', event, payload);

  choose(rail, request);
  choose(sender, { ...request, reveal: request.reveal - 1 });
  choose(sender, { ...request, key: historyRowKey({ ...account, accountKey: 'other' }) });
  fixture.settings.edgeDockHistoryOpenMode = 'off';
  choose(sender, request);
  assert.deepEqual(writes, []);

  fixture.settings.edgeDockHistoryOpenMode = 'hover';
  choose(sender, request);
  fixture.settings.edgeDockHistoryOpenMode = 'click';
  choose(sender, request);
  choose(sender, { ...request, interactive: true });
  assert.deepEqual(writes, [['codex', request.windowKey], ['codex', request.windowKey]]);
});

test('dragging onto another display moves the dock there and persists its id', async (t) => {
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1000, height: 900 }, workArea: { x: 0, y: 0, width: 1000, height: 860 } },
    { id: 2, scaleFactor: 1.5, bounds: { x: 1000, y: 0, width: 800, height: 900 }, workArea: { x: 1000, y: 0, width: 800, height: 860 } }
  ];
  const fixture = createFixture({ displays });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.screen.point = { x: 1700, y: 420 };
  assert.equal(fixture.controller.limitsVisible(), true);

  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetY: 30 });
  assert.equal(fixture.controller.limitsVisible(), true, 'the visible dragged rail keeps its quota owner');
  await new Promise((resolve) => setTimeout(resolve, 35));
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });

  assert.equal(rail.bounds.x, 1700 - 32);
  assert.notEqual(fixture.placements.at(-1).floatingX, null);
  assert.equal(fixture.placements.at(-1).displayId, '2');
  assert.equal(fixture.placements.at(-1).side, 'right');
});

test('the dock size scales its windows and zooms their pages to match', (t) => {
  const fixture = createFixture({ settings: { edgeDockSize: 'large' } });
  t.after(() => fixture.controller.stop());
  const large = scaledEdgeDockMetrics(1.25);
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  const workArea = fixture.screen.displays[0].workArea;

  assert.equal(rail.bounds.width, large.railWidth);
  for (const surface of ['rail', 'bubble', 'peek']) {
    assert.equal(fixture.windowFor(surface).options.webPreferences.zoomFactor, 1.25, `${surface} page zoom`);
  }
  // The page lays its cells out in its own, unzoomed units.
  const windowLayout = edgeDockCellLayout(workArea, ['provider', 'provider', 'provider'], large);
  const payload = sentPayload(rail, 'rail');
  assert.equal(payload.zoom, 1.25);
  assert.deepEqual(payload.cellLayout.tops, windowLayout.tops.map((top) => top / 1.25));

  // A card measured by its page in page units opens a window that many times larger.
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
  const { tailY: _tailY, ...expected } = edgeDockBubbleBounds({ railBounds: rail.bounds, cellIndex: 1, height: 225, workArea, side: 'right', metrics: large });
  assert.deepEqual(paintedCardBounds(bubble), expected);
  assert.equal(sentPayload(bubble, 'bubble').placed.height, 180, 'the page keeps its own measurement');
  assert.equal(sentPayload(bubble, 'bubble').maxCardHeight, Math.floor((workArea.height - EDGE_DOCK_METRICS.screenMargin * 2) / 1.25));

  fixture.settings.edgeDockSize = 'medium';
  fixture.controller.sync();
  assert.equal(rail.bounds.width, EDGE_DOCK_METRICS.railWidth);
  assert.equal(rail.webContents.getZoomFactor(), 1);
  assert.equal(sentPayload(rail, 'rail').zoom, 1);
});

test('detail size is independent of the rail, previews live and restores inheritance', (t) => {
  const fixture = createFixture({ settings: { edgeDockSize: 'small', edgeDockBubbleSize: 'large' } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  const railBounds = { ...rail.bounds };
  assert.equal(rail.options.webPreferences.zoomFactor, 0.85);
  assert.equal(bubble.options.webPreferences.zoomFactor, 1.25);
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
  assert.equal(paintedCardBounds(bubble).height, 225);
  assert.equal(paintedCardBounds(bubble).width, scaledEdgeDockMetrics(1.25).bubbleWidth + scaledEdgeDockMetrics(1.25).bubbleTail);
  assert.equal(sentPayload(bubble, 'bubble').maxCardHeight, Math.floor((860 - EDGE_DOCK_METRICS.screenMargin * 2) / 1.25));

  fixture.controller.previewScale(1.5, 'bubble');
  assert.equal(bubble.webContents.getZoomFactor(), 1.5);
  assert.equal(paintedCardBounds(bubble).height, 270);
  assert.deepEqual(rail.bounds, railBounds, 'detail previews never resize or move the rail');
  fixture.controller.sync();
  assert.equal(bubble.webContents.getZoomFactor(), 1.25, 'sync discards the unsaved preview');

  fixture.settings.edgeDockBubbleSize = 'custom';
  fixture.settings.edgeDockBubbleCustomScale = 1.4;
  fixture.controller.sync();
  assert.equal(bubble.webContents.getZoomFactor(), 1.4);
  fixture.settings.edgeDockSize = 'large';
  fixture.controller.sync();
  assert.equal(bubble.webContents.getZoomFactor(), 1.4, 'rail changes leave an explicit detail size alone');
  fixture.settings.edgeDockBubbleSize = 'inherit';
  fixture.controller.sync();
  assert.equal(bubble.webContents.getZoomFactor(), rail.webContents.getZoomFactor());
  assert.equal(fixture.settings.edgeDockBubbleCustomScale, 1.4, 'the custom value survives presets and inheritance');
});

for (const side of ['left', 'right']) {
  test(`large details stay on screen next to a small floating ${side} rail`, (t) => {
    const fixture = createFixture({ settings: { edgeDockSize: 'small', edgeDockBubbleSize: 'custom', edgeDockBubbleCustomScale: 1.5, edgeDockFloatingX: side === 'left' ? 0.4 : 0.6 } });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail'), bubble = fixture.windowFor('bubble');
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 2 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'cursor', height: 1000 });
    const card = paintedCardBounds(bubble);
    const area = fixture.screen.displays[0].workArea;
    assert.ok(card.x >= area.x && card.x + card.width <= area.x + area.width);
    assert.ok(card.y >= area.y && card.y + card.height <= area.y + area.height);
    assert.equal(bubble.webContents.getZoomFactor(), 1.5);
    assert.equal(rail.webContents.getZoomFactor(), 0.85);
  });
}

for (const compact of [false, true]) {
  test(`system rings use quota cell geometry alongside text stats (compact=${compact})`, t => {
    const area = { x: 0, y: 0, width: 1200, height: compact ? 290 : 800 };
    const fixture = createFixture({ displays: [{ id: 1, scaleFactor: 1, bounds: area, workArea: area }] });
    t.after(() => fixture.controller.stop());
    fixture.controller.setCells([
      { id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 70 },
      { id: 'stat:sysCpu', kind: 'stat', metric: 'sysCpu' },
      { id: 'stat:sysFleet', kind: 'stat', metric: 'sysFleet' },
      { id: 'stat:today', kind: 'stat', metric: 'today' }
    ]);
    const { cellLayout } = sentPayload(fixture.windowFor('rail'), 'rail');
    assert.equal(cellLayout.compact, compact);
    assert.deepEqual(cellLayout.heights, compact ? [54, 54, 48, 48] : [70, 70, 56, 56]);
  });
}

test('a larger dock that would not fit the display zooms to the size it is drawn at', (t) => {
  const fixture = createFixture({
    settings: { edgeDockSize: 'large' },
    displays: [{ id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1200, height: 520 }, workArea: { x: 0, y: 0, width: 1200, height: 480 } }]
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.controller.setCells(['claude', 'codex', 'cursor', 'gemini', 'kiro'].map((id) => ({ id, kind: 'provider', label: id, remainingPercent: 50 })));
  const zoom = sentPayload(rail, 'rail').zoom;
  assert.ok(zoom > 1 && zoom < 1.25, `zoom ${zoom}`);
  assert.equal(rail.webContents.getZoomFactor(), zoom);
  assert.equal(rail.bounds.width, scaledEdgeDockMetrics(zoom).railWidth);
  assert.equal(sentPayload(rail, 'rail').cellLayout.compact, false, 'at full density');
  const workArea = fixture.screen.displays[0].workArea;
  const kinds = Array(5).fill('provider');
  assert.equal(edgeDockCellLayout(workArea, kinds, scaledEdgeDockMetrics(zoom + 0.01)).compact, true, 'and the largest size that is');

  // Fewer cells fit at the size asked for.
  fixture.controller.setCells([{ id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 70 }]);
  assert.equal(rail.webContents.getZoomFactor(), 1.25);
  assert.equal(rail.bounds.width, scaledEdgeDockMetrics(1.25).railWidth);
});

test('a drag onto a display that fits a different size keeps the grab point under the pointer', async (t) => {
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1000, height: 520 }, workArea: { x: 0, y: 0, width: 1000, height: 480 } },
    { id: 2, scaleFactor: 1, bounds: { x: 1000, y: 0, width: 800, height: 1200 }, workArea: { x: 1000, y: 0, width: 800, height: 1160 } }
  ];
  const fixture = createFixture({ displays, settings: { edgeDockSize: 'custom', edgeDockCustomScale: 1.5 } });
  t.after(() => fixture.controller.stop());
  fixture.controller.setCells(['claude', 'codex', 'cursor', 'gemini', 'kiro'].map((id) => ({ id, kind: 'provider', label: id, remainingPercent: 50 })));
  const rail = fixture.windowFor('rail');
  assert.ok(rail.webContents.getZoomFactor() < 1.5, 'the short display fits less than asked');

  fixture.screen.point = { x: 1700, y: 600 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetY: 100 });
  await new Promise((resolve) => setTimeout(resolve, 35));
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });

  assert.equal(rail.webContents.getZoomFactor(), 1.5, 'the tall one fits it all');
  // 100 page units into the rail is 150 window pixels at the new size.
  assert.equal(rail.bounds.y, 600 - 150);
});

test('an open card stays within the work area when the dock grows', (t) => {
  const fixture = createFixture({ settings: { edgeDockSize: 'custom', edgeDockCustomScale: 1 } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  const workArea = fixture.screen.displays[0].workArea;
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 800 });
  fixture.controller.previewScale(1.5);
  assert.ok(paintedCardBounds(bubble).height <= workArea.height - EDGE_DOCK_METRICS.screenMargin * 2, `card ${paintedCardBounds(bubble).height}px tall`);
});

test('a custom size previews while its slider is dragged and the saved size replaces it', (t) => {
  const fixture = createFixture({ settings: { edgeDockSize: 'custom', edgeDockCustomScale: 1 } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');

  fixture.controller.previewScale(1.4);
  assert.equal(rail.webContents.getZoomFactor(), 1.4);
  assert.equal(rail.bounds.width, scaledEdgeDockMetrics(1.4).railWidth);
  assert.equal(fixture.settings.edgeDockCustomScale, 1, 'nothing is saved yet');

  fixture.settings.edgeDockCustomScale = 1.2;
  fixture.controller.sync();
  assert.equal(rail.webContents.getZoomFactor(), 1.2);
  assert.equal(rail.bounds.width, scaledEdgeDockMetrics(1.2).railWidth);
});

test('a drag on a larger dock keeps the grab point under the pointer', async (t) => {
  const fixture = createFixture({ settings: { edgeDockSize: 'custom', edgeDockCustomScale: 1.5 } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const workArea = fixture.screen.displays[0].workArea;
  fixture.screen.point = { x: 1100, y: 420 };
  // Reported in page units: 30 there is 45 on screen.
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetY: 30 });
  await new Promise((resolve) => setTimeout(resolve, 35));
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });
  const expected = edgeDockPlacementForDrop({
    workArea,
    pointer: { x: 1100, y: 420 },
    grabOffsetY: 45,
    cellKinds: ['provider', 'provider', 'provider'],
    metrics: scaledEdgeDockMetrics(1.5)
  });
  assert.equal(fixture.placements.at(-1).offset, expected.offset);
});

test('Windows Edge Dock falls back to the shaped renderer when native hosting is unavailable', (t) => {
  const fixture = createFixture({ nativeGlass: true });
  t.after(() => fixture.controller.stop());
  const acrylicWindows = FakeBrowserWindow.instances.slice();
  assert.equal(acrylicWindows.length, 3);
  assert.ok(acrylicWindows.every((win) => win.options.transparent === true));
  assert.ok(acrylicWindows.every((win) => win.options.backgroundMaterial === undefined));
  assert.ok(acrylicWindows.filter((win) => win.surface !== 'bubble').every((win) => win.shapeCalls.at(-1)?.length > 0));
  assert.equal(sentPayload(fixture.windowFor('rail'), 'rail').glass, false);

  fixture.settings.windowsBackdrop = 'accent';
  fixture.controller.sync();
  const accentWindows = FakeBrowserWindow.instances.filter((win) => !win.destroyed);
  assert.equal(accentWindows.length, 3);
  assert.deepEqual(accentWindows, acrylicWindows);
  assert.ok(accentWindows.every((win) => win.options.transparent === true));
  assert.ok(accentWindows.every((win) => win.options.backgroundMaterial === undefined));
});

test('Windows HostBackdrop follows shape, fade, resume and cleanup without using HWND-wide materials', (t) => {
  const adapters = [];
  const options = { nativeGlass: true, windowsBackdrop: {
    attach(win, onMaterial) {
      const adapter = { win, onMaterial, shapes: [], opacities: [], raises: 0,
        update(shape) { this.shapes.push(shape); },
        setOpacity(value) { this.opacities.push(value); },
        reorder() { this.raises++; },
        dispose() { this.disposed = true; }
      };
      adapters.push(adapter); return adapter;
    }
  } };
  const fixture = createFixture(options);
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const native = adapters.find((entry) => entry.win === rail);
  assert.equal(adapters.length, 3);
  assert.ok(native.shapes.at(-1).commands.some(([op]) => op === 'C'));
  assert.equal(sentPayload(rail, 'rail').glass, false);
  native.onMaterial(true);
  assert.equal(sentPayload(rail, 'rail').glass, true);
  assert.equal(sentPayload(rail, 'rail').liquidGlass, false);
  assert.equal(native.opacities.at(-1), rail.opacity);
  const before = native.shapes.at(-1).key;
  fixture.settings.edgeDockSide = 'left'; fixture.controller.sync();
  assert.notEqual(native.shapes.at(-1).key, before);
  const raises = native.raises;
  fixture.powerMonitor.emit('resume');
  assert.ok(native.raises > raises);
  fixture.settings.windowsBackdrop = 'accent'; fixture.controller.sync();
  assert.equal(adapters.length, 3, 'main-window material choice does not rebuild HostBackdrop');
  native.onMaterial(false);
  assert.equal(sentPayload(rail, 'rail').glass, false);
  assert.equal(rail.backgroundMaterials.length, 0);
  options.nativeGlass = false; fixture.controller.sync();
  assert.ok(adapters.every((entry) => entry.disposed));
  fixture.windowFor('rail').webContents.emit('did-finish-load');
  native.onMaterial(true);
  assert.equal(sentPayload(fixture.windowFor('rail'), 'rail').glass, false, 'ignore obsolete helper callbacks');
});

test('Windows dock material replaces only native underlays while retaining renderer windows', (t) => {
  const adapters = [];
  const options = { nativeGlass: true, windowsBackdrop: {
    attach(win, onMaterial) {
      const adapter = { win, onMaterial, update() {}, setOpacity() {}, reorder() {},
        dispose() { this.disposed = true; } };
      adapters.push(adapter);
      return adapter;
    }
  } };
  const fixture = createFixture(options);
  t.after(() => fixture.controller.stop());
  assert.equal(adapters.length, 3, 'existing settings keep native glass');
  const inheritedRail = fixture.windowFor('rail');
  fixture.settings.edgeDockWindowsBackdrop = 'inherit';
  fixture.controller.sync();
  assert.equal(fixture.windowFor('rail'), inheritedRail, 'explicit inherit preserves the default material');
  fixture.settings.edgeDockWindowsBackdrop = 'transparent';
  fixture.controller.sync();
  assert.ok(adapters.every((adapter) => adapter.disposed));
  const plain = fixture.windowFor('rail');
  assert.equal(plain, inheritedRail, 'glass-off preserves the renderer and its state');
  plain.webContents.emit('did-finish-load');
  assert.equal(sentPayload(plain, 'rail').glass, false);
  assert.ok(plain.shapeCalls.at(-1).length > 0, 'transparent mode keeps curved hit regions');
  fixture.controller.sync();
  assert.equal(fixture.windowFor('rail'), plain, 'unchanged settings keep the same window');
  assert.equal(fixture.settings.windowsBackdrop, 'acrylic', 'main-window choice is independent');
  fixture.settings.edgeDockWindowsBackdrop = 'host-backdrop';
  fixture.controller.sync();
  assert.equal(adapters.length, 6, 'native glass can be restored without restarting the app');
  const rail = fixture.windowFor('rail');
  assert.equal(rail, inheritedRail, 'glass-on reuses the same renderer');
  assert.equal(FakeBrowserWindow.instances.length, 3);
  const native = adapters.findLast((adapter) => adapter.win === rail);
  rail.webContents.emit('did-finish-load');
  native.onMaterial(true);
  assert.equal(sentPayload(rail, 'rail').glass, true);
  adapters.find((adapter) => adapter.win === rail).onMaterial(false);
  assert.equal(sentPayload(rail, 'rail').glass, true, 'disposed underlay cannot overwrite its replacement');
  options.nativeGlass = false;
  fixture.controller.sync();
  assert.equal(fixture.windowFor('rail'), rail, 'an explicit dock style overrides System Glass');
  fixture.settings.edgeDockWindowsBackdrop = 'inherit';
  fixture.controller.sync();
  assert.ok(adapters.every((adapter) => adapter.disposed), 'inherit follows System Glass off');
});

test('Windows keeps shaped click-through regions without native glass', (t) => {
  const plain = createFixture({ nativeGlass: false });
  t.after(() => plain.controller.stop());
  assert.equal(sentPayload(plain.windowFor('rail'), 'rail').glass, false);
  assert.ok(['peek', 'rail'].every((surface) => plain.windowFor(surface).shapeCalls.at(-1)?.length > 0));
});

test('macOS drops rectangular vibrancy when a surface mask cannot be applied', (t) => {
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true, maskAvailable: false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const attemptedMasks = fixture.maskWindows.length;

  assert.ok(attemptedMasks > 0);
  assert.equal(sentPayload(rail, 'rail').glass, false);
  assert.deepEqual(rail.vibrancyCalls, [null]);
  assert.deepEqual(rail.hasShadowCalls, [false]);

  fixture.controller.sync();
  assert.equal(fixture.maskWindows.length, attemptedMasks, 'the no-material fallback remains stable for this window');
});

function fakeGlassFactory({ failCreate = false, failShape = false } = {}) {
  const glasses = [];
  const create = (win) => {
    if (failCreate) throw new Error('NSGlassEffectView unavailable');
    const glass = { win, updates: [], disposed: null };
    glass.update = (update) => {
      if (update.shape && failShape) throw new Error('shape rejected');
      glass.updates.push(update);
    };
    glass.dispose = (options = {}) => { glass.disposed = options; };
    glasses.push(glass);
    return glass;
  };
  return { create, glasses };
}

test('macOS Liquid Glass shapes the rail and card while the peek keeps its masked HUD handle', (t) => {
  const factory = fakeGlassFactory();
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true, liquidGlass: { dark: true }, createGlass: factory.create });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');

  assert.equal(FakeBrowserWindow.instances.length, 3);
  const peek = fixture.windowFor('peek');
  assert.equal(peek.options.vibrancy, 'hud');
  assert.ok(fixture.maskWindows.includes(peek));
  assert.equal(sentPayload(peek, 'peek'), undefined, 'the fixed rail does not load the handle page');
  fixture.settings.edgeDockMode = 'autoHide';
  fixture.controller.sync();
  assert.equal(sentPayload(peek, 'peek').liquidGlass, false);
  assert.ok(['rail', 'bubble'].every((surface) => fixture.windowFor(surface).options.vibrancy === undefined));
  assert.equal(factory.glasses.length, 2);
  assert.equal(fixture.maskWindows.length, 1);
  const shaped = factory.glasses.find((glass) => glass.win === rail).updates.find((update) => update.shape);
  assert.equal(shaped.dark, true);
  assert.equal(shaped.shape.height, rail.bounds.height);
  assert.equal(shaped.shape.commands[0][0], 'M');
  const payload = sentPayload(rail, 'rail');
  assert.equal(payload.glass, true);
  assert.equal(payload.liquidGlass, true);
});

test('macOS falls back to the masked HUD material when Liquid Glass cannot be built or shaped', (t) => {
  for (const failure of [{ failCreate: true }, { failShape: true }]) {
    const factory = fakeGlassFactory(failure);
    const fixture = createFixture({ platform: 'darwin', nativeGlass: true, liquidGlass: { dark: false }, createGlass: factory.create });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');

    assert.deepEqual(rail.vibrancyCalls, ['hud'], JSON.stringify(failure));
    assert.equal(rail.options.visualEffectState, 'active');
    assert.ok(fixture.maskWindows.includes(rail));
    assert.ok(factory.glasses.filter((glass) => glass.win === rail).every((glass) => glass.disposed !== null));
    const payload = sentPayload(rail, 'rail');
    assert.equal(payload.glass, true);
    assert.equal(payload.liquidGlass, false);
  }
});

test('switching the glass style rebuilds the dock and releases its Liquid Glass', (t) => {
  const factory = fakeGlassFactory();
  let wanted = { dark: true };
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true, liquidGlass: () => wanted, createGlass: factory.create });
  t.after(() => fixture.controller.stop());
  const first = fixture.windowFor('rail');

  wanted = null;
  fixture.controller.sync();
  const rebuilt = fixture.windowFor('rail');
  assert.notEqual(rebuilt, first);
  assert.equal(rebuilt.options.vibrancy, 'hud');
  assert.equal(factory.glasses.length, 2);
  assert.ok(factory.glasses.every((glass) => glass.disposed?.windowClosed !== true));
  assert.ok(factory.glasses.every((glass) => glass.disposed !== null));
});

test('macOS Transparent drops the dock material while the widget keeps its glass', (t) => {
  const factory = fakeGlassFactory();
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true, liquidGlass: { dark: true }, createGlass: factory.create });
  t.after(() => fixture.controller.stop());
  const glassy = fixture.windowFor('rail');
  assert.equal(factory.glasses.length, 2);

  fixture.settings.edgeDockMacBackdrop = 'transparent';
  fixture.controller.sync();
  const plain = fixture.windowFor('rail');
  assert.notEqual(plain, glassy);
  assert.ok(factory.glasses.every((glass) => glass.disposed !== null));
  assert.equal(factory.glasses.length, 2, 'no Liquid Glass is built for a transparent dock');
  assert.ok(['peek', 'rail', 'bubble'].every((surface) => fixture.windowFor(surface).options.vibrancy === undefined));
  plain.webContents.emit('did-finish-load');
  assert.equal(sentPayload(plain, 'rail').glass, false);

  fixture.settings.edgeDockMacBackdrop = 'inherit';
  fixture.controller.sync();
  assert.equal(factory.glasses.length, 4, 'glass returns without restarting the app');
});

test('macOS dock styles override System Glass while inherit follows it', (t) => {
  const factory = fakeGlassFactory();
  const options = { platform: 'darwin', nativeGlass: false, liquidGlass: { dark: true }, createGlass: factory.create };
  const fixture = createFixture(options);
  t.after(() => fixture.controller.stop());
  assert.equal(factory.glasses.length, 0, 'inherit follows System Glass off');

  fixture.settings.edgeDockMacBackdrop = 'liquid-glass';
  fixture.controller.sync();
  assert.equal(factory.glasses.length, 2, 'an explicit style brings its own glass');
  const rail = fixture.windowFor('rail');
  rail.webContents.emit('did-finish-load');
  assert.equal(sentPayload(rail, 'rail').glass, true);

  fixture.settings.edgeDockMacBackdrop = 'inherit';
  fixture.controller.sync();
  assert.ok(factory.glasses.every((glass) => glass.disposed !== null));
});

test('Regular and Clear update the retained dock glass without rebuilding windows', (t) => {
  const factory = fakeGlassFactory();
  let wanted = { dark: true, style: 'regular' };
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true, liquidGlass: () => wanted, getSystemColorScheme: () => wanted.dark ? 'dark' : 'light', createGlass: factory.create });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  for (const [style, tintOpacity] of [['clear', 0.35], ['clear', 0.7], ['regular', 0.12]]) {
    wanted = { dark: !wanted.dark, style, tintOpacity };
    fixture.controller.sync();
    const preset = THEME_PRESETS.find(p => p.id === (wanted.dark ? 'dark' : 'light'));
    assert.deepEqual(sentPayload(rail, 'rail').appearance.themeColors, preset.colors);
    assert.equal(fixture.windowFor('rail'), rail);
    for (const glass of factory.glasses) {
      assert.equal(glass.updates.at(-1).dark, wanted.dark);
      assert.equal(glass.updates.at(-1).style, style);
      assert.equal(glass.updates.at(-1).tintOpacity, tintOpacity);
    }
  }
  assert.equal(factory.glasses.length, 2);
});

for (const style of ['frosted', 'regular', 'clear']) {
  test(`${style}: glass previews preserve canonical appearance while hidden, on reveal and after a full settings update`, (t) => {
    const factory = fakeGlassFactory();
    const wanted = style === 'frosted' ? null : { dark: true, style, tintOpacity: 0.64 };
    const fixture = createFixture({ platform: 'darwin', nativeGlass: true, liquidGlass: () => wanted, createGlass: factory.create });
    t.after(() => fixture.controller.stop());
    const original = { language: 'zh-TW', currency: 'HKD', currencyRatesEffective: { HKD: 7.8 },
      subscriptions: [{ id: 'subscription', amount: 20 }], themeColors: { bg: '#123456' },
      glassOpacity: 68, glassBlur: 32 };
    const themeColors = THEME_PRESETS.find(p => p.id === 'dark').colors;
    fixture.controller.setAppearance(original);
    const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
    const windowCount = FakeBrowserWindow.instances.length;
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
    rail.visible = card.visible = false;
    assert.equal(fixture.controller.isRunning(), true);
    for (const glassOpacity of [17, 0, 84]) {
      fixture.controller.setAppearance({ glassOpacity, glassBlur: 75, currency: 'USD',
        subscriptions: [], themeColors: {}, style: 'other', macClearGlassTint: 99 }, { preview: true });
      for (const [win, surface] of [[rail, 'rail'], [card, 'bubble']]) {
        assert.deepEqual(sentPayload(win, surface).appearance, { ...original, themeColors, glassOpacity, glassBlur: 75 });
      }
      if (wanted) for (const glass of factory.glasses) {
        assert.equal(glass.updates.at(-1).style, style);
        assert.equal(glass.updates.at(-1).tintOpacity, 0.64);
      }
    }
    assert.equal(original.glassOpacity, 68, 'preview must not mutate the canonical snapshot');
    rail.showInactive(); card.showInactive(); fixture.controller.sync();
    assert.equal(sentPayload(rail, 'rail').appearance.glassOpacity, 84);
    assert.equal(sentPayload(card, 'bubble').appearance.currency, 'HKD');
    assert.equal(FakeBrowserWindow.instances.length, windowCount);
    const next = { ...original, currency: 'TWD', currencyRatesEffective: { TWD: 32 }, subscriptions: [{ id: 'updated' }] };
    fixture.controller.setAppearance(next);
    fixture.controller.setAppearance({ glassOpacity: 25 }, { preview: true });
    assert.deepEqual(sentPayload(rail, 'rail').appearance, { ...next, themeColors, glassOpacity: 25 });
  });
}

for (const mode of ['autoHide', 'alwaysExceptFullScreen']) {
  test(`an open left dock survives a pointer overshoot onto the display beside it (${mode})`, (t) => {
    const advance = mockDockClock(t);
    const fixture = createFixture({
      settings: { edgeDockMode: mode, edgeDockSide: 'left' },
      isFullScreen: () => true,
      primaryButtonDown: () => false,
      displays: [{
        id: 1,
        scaleFactor: 1,
        bounds: { x: 0, y: 0, width: 1200, height: 900 },
        workArea: { x: 0, y: 0, width: 1200, height: 860 }
      }, {
        id: 2,
        scaleFactor: 1,
        bounds: { x: -1536, y: 0, width: 1536, height: 900 },
        workArea: { x: -1536, y: 0, width: 1536, height: 860 }
      }]
    });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const besideRail = (x) => ({ x, y: rail.bounds.y + 4 });

    fixture.screen.point = besideRail(-1);
    advance(500);
    assert.equal(rail.opacity, 0, 'the neighbouring display never reveals the dock');

    fixture.screen.point = besideRail(0);
    advance(500);
    assert.equal(rail.opacity, 1);

    fixture.screen.point = besideRail(-EDGE_DOCK_METRICS.overshootDepth);
    advance(600);
    assert.equal(rail.opacity, 1, 'a small overshoot past the shared edge keeps the dock open');

    fixture.screen.point = besideRail(-EDGE_DOCK_METRICS.overshootDepth - 1);
    advance(600);
    assert.equal(rail.opacity, 0, 'moving further onto the other display still retracts it');
  });
}

for (const mode of ['always', 'alwaysExceptFullScreen']) {
  test(`a visible dock dismisses its detail card after a pointer overshoot (${mode} on desktop)`, (t) => {
    const advance = mockDockClock(t);
    const displayWidth = 1200;
    const fixture = createFixture({
      settings: { edgeDockMode: mode, edgeDockSide: 'right' },
      isFullScreen: () => false,
      displays: [{
        id: 1,
        scaleFactor: 1,
        bounds: { x: 0, y: 0, width: displayWidth, height: 900 },
        workArea: { x: 0, y: 0, width: displayWidth, height: 860 }
      }, {
        id: 2,
        scaleFactor: 1,
        bounds: { x: displayWidth, y: 0, width: 1536, height: 900 },
        workArea: { x: displayWidth, y: 0, width: 1536, height: 860 }
      }]
    });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const card = fixture.windowFor('bubble');

    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'codex', height: 180 });
    assert.equal(card.opacity, 1, 'the quota detail card is open');

    fixture.screen.point = { x: displayWidth + 1, y: rail.bounds.y + 4 };
    advance(600);
    assert.equal(rail.opacity, 1, 'the rail stays visible');
    assert.equal(card.opacity, 0, 'the card closes when the pointer leaves for the neighbouring display');
  });

  test(`a visible dock dismisses its detail card in the side work-area inset (${mode} on desktop)`, (t) => {
    const advance = mockDockClock(t);
    const workAreaWidth = 1160;
    const fixture = createFixture({
      platform: 'win32',
      settings: { edgeDockMode: mode, edgeDockSide: 'right' },
      isFullScreen: () => false,
      displays: [{
        id: 1,
        scaleFactor: 2,
        bounds: { x: 0, y: 0, width: 1200, height: 900 },
        workArea: { x: 0, y: 30, width: workAreaWidth, height: 870 }
      }]
    });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const card = fixture.windowFor('bubble');
    const y = rail.bounds.y + 4;

    fixture.screen.point = { x: workAreaWidth - 4, y };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'codex', height: 180 });
    assert.equal(card.opacity, 1, 'the quota detail card is open');

    fixture.screen.point = { x: workAreaWidth + 1, y };
    advance(600);
    assert.equal(rail.opacity, 1, 'the rail stays visible');
    assert.equal(card.opacity, 0, 'the card closes in the system-reserved strip beside the rail');
  });
}

test('auto-hide can limit hover reveal to the handle without changing the open dock hover area', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({
    settings: { edgeDockMode: 'autoHide' },
    primaryButtonDown: () => false,
    displays: [{
      id: 1,
      scaleFactor: 1,
      bounds: { x: 0, y: 0, width: 1200, height: 900 },
      workArea: { x: 0, y: 0, width: 1160, height: 900 }
    }]
  });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');
  const edgeAwayFromHandle = { x: 1199, y: rail.bounds.y + 4 };

  fixture.screen.point = edgeAwayFromHandle;
  advance(500);
  assert.equal(rail.opacity, 1, 'existing settings reveal anywhere along the strip');

  fixture.screen.point = { x: 300, y: 0 };
  advance(600);
  assert.equal(rail.opacity, 0);
  fixture.settings.edgeDockTriggerRange = 'handle';
  fixture.controller.sync();
  fixture.screen.point = edgeAwayFromHandle;
  advance(500);
  assert.equal(rail.opacity, 0, 'handle mode ignores the edge away from the handle');

  fixture.screen.point = {
    x: peek.bounds.x + peek.bounds.width - EDGE_DOCK_METRICS.wakeDepth + 4,
    y: peek.bounds.y + peek.bounds.height / 2
  };
  advance(500);
  assert.equal(rail.opacity, 1, 'the handle tolerance still reveals the dock');

  fixture.screen.point = edgeAwayFromHandle;
  advance(600);
  assert.equal(rail.opacity, 1, 'the strip still keeps the open dock visible');

  fixture.screen.point = { x: 300, y: 0 };
  advance(600);
  assert.equal(rail.opacity, 0);
  fixture.settings.edgeDockTriggerRange = 'rail';
  fixture.controller.sync();
  fixture.screen.point = edgeAwayFromHandle;
  advance(500);
  assert.equal(rail.opacity, 1, 'switching back restores the full strip');
});

test('the handle grows on approach and reveals from its wake zone unless a button is held', async (t) => {
  let buttonDown = false;
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true, settings: { edgeDockMode: 'autoHide' }, primaryButtonDown: () => buttonDown });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');
  const edge = peek.bounds.x + peek.bounds.width;
  const y = peek.bounds.y + peek.bounds.height / 2;
  const settle = () => new Promise((resolve) => setTimeout(resolve, EDGE_DOCK_TIMING.revealDelayMs + 200));

  const restShape = sentPayload(peek, 'peek').shape;
  const masks = fixture.maskWindows.filter((win) => win === peek).length;
  fixture.screen.point = { x: edge - EDGE_DOCK_METRICS.approachDepth + 4, y };
  await settle();
  const nearShape = sentPayload(peek, 'peek').shape;
  assert.notEqual(nearShape.d, restShape.d, 'the approach zone grows the handle');
  assert.equal(sentPayload(peek, 'peek').glass, true, 'on the rail\'s material');
  assert.equal(fixture.maskWindows.filter((win) => win === peek).length, masks + 1, 'the mask follows the larger silhouette');
  assert.equal(rail.opacity, 0, 'but does not reveal the rail');

  // Inside the wake zone yet clear of the handle window and the edge strip.
  fixture.screen.point = { x: edge - EDGE_DOCK_METRICS.wakeDepth + 4, y };
  buttonDown = true;
  await settle();
  assert.equal(rail.opacity, 0, 'a drag past the handle does not open the dock');

  buttonDown = null;
  await settle();
  assert.equal(rail.opacity, 0, 'nor does one whose button state cannot be read');

  buttonDown = false;
  await settle();
  assert.equal(rail.opacity, 1, 'resting in the wake zone does');
  assert.equal(sentPayload(peek, 'peek').shape.d, restShape.d, 'the handle is not left grown behind the rail');
});

test('the macOS handle window lets the pointer through except over the handle itself', async (t) => {
  const fixture = createFixture({ platform: 'darwin', settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');
  const tick = () => new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(peek.ignoreMouse, true, 'the margin passes clicks to the app beneath');
  assert.equal(peek.forwardMouse, true, 'with the pointer\'s moves still reaching the page');

  // Inside the window but beside the handle: still passed through, and not the
  // handle's fast reveal.
  fixture.screen.point = { x: peek.bounds.x + 1, y: peek.bounds.y + peek.bounds.height / 2 };
  await tick();
  assert.equal(peek.ignoreMouse, true);
  assert.equal(rail.opacity, 0);

  // Resting there reveals the rail soon after, which hides the handle again, so
  // watch for the window taking the pointer rather than sampling one moment.
  fixture.screen.point = { x: peek.bounds.x + peek.bounds.width - 1, y: peek.bounds.y + peek.bounds.height / 2 };
  let took = false;
  for (let waited = 0; waited < 300 && !took; waited += 5) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    took = peek.ignoreMouse === false;
  }
  assert.equal(took, true, 'the handle takes the pointer');
});

test('a pointer report from the page takes the pointer without waiting for the cursor poll', async (t) => {
  const fixture = createFixture({ platform: 'darwin', settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const y = peek.bounds.y + peek.bounds.height / 2;
  // Let the first poll see the pointer far away, then report it at once.
  await new Promise((resolve) => setTimeout(resolve, 5));
  fixture.screen.point = { x: peek.bounds.x + peek.bounds.width - 1, y };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: peek.webContents });
  assert.equal(peek.ignoreMouse, false, 'on the handle');

  fixture.screen.point = { x: peek.bounds.x, y: peek.bounds.y + 1 };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: peek.webContents });
  assert.equal(peek.ignoreMouse, true, 'and lets it through again in the margin');
  assert.equal(peek.forwardMouse, true);

  // Only the handle's own page speaks for it.
  fixture.screen.point = { x: peek.bounds.x + peek.bounds.width - 1, y };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: fixture.windowFor('rail').webContents });
  assert.equal(peek.ignoreMouse, true);
});

test('the Windows handle window takes the pointer and leaves the margin to its region', async (t) => {
  const fixture = createFixture({ platform: 'win32', settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const y = peek.bounds.y + peek.bounds.height / 2;
  const margin = { x: peek.bounds.x, y: peek.bounds.y + 1 };
  assert.equal(peek.ignoreMouse, false);
  assert.equal(peek.forwardMouse, false, 'no system-wide mouse hook');
  assert.equal(FakeBrowserWindow.atPoint({ x: peek.bounds.x + peek.bounds.width - 1, y }), peek, 'the handle takes clicks');
  assert.equal(FakeBrowserWindow.atPoint(margin), undefined, 'the margin leaves them to the app beneath');

  fixture.screen.point = margin;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(peek.ignoreMouse, false, 'leaving the handle does not turn pass-through back on');
});

test('a Windows handle without its region falls back to passing the pointer through', async (t) => {
  const fixture = createFixture({ platform: 'win32', settings: { edgeDockMode: 'autoHide' }, shapeFails: true });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const margin = { x: peek.bounds.x, y: peek.bounds.y + 1 };
  assert.equal(peek.ignoreMouse, true);
  assert.equal(peek.forwardMouse, false, 'still without the mouse hook');
  assert.equal(FakeBrowserWindow.atPoint(margin), undefined);

  fixture.screen.point = { x: peek.bounds.x + peek.bounds.width - 1, y: peek.bounds.y + peek.bounds.height / 2 };
  let took = false;
  for (let waited = 0; waited < 300 && !took; waited += 5) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    took = peek.ignoreMouse === false;
  }
  assert.equal(took, true, 'the cursor poll still hands it the pointer on the handle');
});

test('the cursor poll speeds up in the approach zone so the handle takes the pointer sooner', (t) => {
  // A mocked clock keeps the poll counts independent of runner load.
  const advance = mockDockClock(t);
  const fixture = createFixture({ settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const read = fixture.screen.getCursorScreenPoint;
  let polls = 0;
  fixture.screen.getCursorScreenPoint = function () { polls += 1; return read.call(this); };
  const pollsOver = (ms) => {
    polls = 0;
    advance(ms);
    return polls;
  };

  const far = pollsOver(450);
  fixture.screen.point = { x: peek.bounds.x + peek.bounds.width - EDGE_DOCK_METRICS.approachDepth + 4, y: peek.bounds.y + peek.bounds.height / 2 };
  advance(100);
  const near = pollsOver(450);
  assert.ok(near >= far + 3, `polls in 450ms: ${far} away from the edge, ${near} in the approach zone`);
});

test('the grown handle takes the pointer but only the resting handle reveals fast', async (t) => {
  // No readable button state, so the wake zone stays out of it.
  const fixture = createFixture({ settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');
  const edge = peek.bounds.x + peek.bounds.width;
  // Beside the resting handle, inside the one grown on approach.
  fixture.screen.point = { x: edge - EDGE_DOCK_METRICS.handleWidth - 1, y: peek.bounds.y + peek.bounds.height / 2 };
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(peek.ignoreMouse, false, 'the grown handle takes the pointer');
  assert.equal(rail.opacity, 0, 'without turning a wake-zone dwell into the fast reveal');
});

test('the handle grows through intermediate silhouettes unless motion is reduced', async (t) => {
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true, settings: { edgeDockMode: 'autoHide' }, prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const masks = () => fixture.maskWindows.filter((win) => win === peek).length;
  const before = masks();
  fixture.screen.point = { x: peek.bounds.x + peek.bounds.width - EDGE_DOCK_METRICS.approachDepth + 4, y: peek.bounds.y + peek.bounds.height / 2 };
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(masks() - before > 2, `the mask follows the growth in steps (${masks() - before})`);
  const grown = sentPayload(peek, 'peek').shape;
  assert.equal(grown.key.endsWith(`:${EDGE_DOCK_METRICS.handleNearWidth}x${EDGE_DOCK_METRICS.handleNearLength}`), true);
});

// The rail's entrance is keyed to the reveal rather than to the push, so the page
// has to be able to tell which payload is the reveal: without that it has neither
// a transition to fire on nor a way to keep a stats update from replaying the
// slide. It is a count rather than a flag because only the reveal renders - the
// retract fades the window out with no payload at all, so a page told the state
// alone keeps believing the rail is up and reads the next reveal as no change,
// which is what left the entrance playing once per page load.
test('a rail payload carries the reveal that keys the entrance', (t) => {
  const fixture = createFixture({ settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const peek = fixture.windowFor('peek');

  assert.equal(sentPayload(rail, 'rail').reveal, 0);
  assert.equal(rail.opacity, 0);

  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents }, {});
  assert.equal(sentPayload(rail, 'rail').reveal, 1);
  assert.equal(rail.opacity, 1);

  // Every push after it repaints the same surface and keeps saying the same count -
  // the edge is the renderer's to hold, and this is what it must not re-fire on.
  fixture.controller.setCells([{ id: 'cursor', kind: 'provider', label: 'Cursor' }]);
  assert.equal(sentPayload(rail, 'rail').reveal, 1);

  // Leaving always-visible mode retracts the rail, and a retract renders nothing:
  // the window goes dark while the page is still holding the payload that said 1 -
  // as do the pushes the mode flip itself triggers, which repaint the rail without
  // ever reporting that it went away.
  fixture.settings.edgeDockMode = 'always';
  fixture.controller.sync();
  fixture.settings.edgeDockMode = 'autoHide';
  fixture.controller.sync();
  assert.equal(rail.opacity, 0, 'the retract takes the rail away');
  assert.equal(sentPayload(rail, 'rail').reveal, 1, 'nothing tells the page the rail went away');

  // So the count is the only thing that can tell the page this is a new entrance.
  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents }, {});
  assert.equal(sentPayload(rail, 'rail').reveal, 2);
  assert.equal(rail.opacity, 1);
});

// At launch the dock starts before the first stats, so it has no cells to size
// the rail on; a rail laid out on none is only its two shoulders meeting.
test('a rail revealed before any cells is held until the first list arrives', (t) => {
  const fixture = createFixture({ cells: null });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  assert.equal(rail.opacity, 0, 'nothing to show yet');

  const cells = ['claude', 'codex', 'cursor'].map((id) => ({ id, kind: 'provider', label: id }));
  fixture.controller.setCells(cells);
  assert.equal(rail.opacity, 1);
  assert.equal(rail.bounds.height, edgeDockCellLayout({ height: 860 }, cells.map(() => 'provider')).length);
  assert.equal(sentPayload(rail, 'rail').cells.length, 3);
});

test('a material rebuild before the first cell list keeps the reveal held', (t) => {
  const fixture = createFixture({ cells: null, platform: 'darwin', settings: { edgeDockMacBackdrop: 'transparent' } });
  t.after(() => fixture.controller.stop());
  fixture.settings.edgeDockMacBackdrop = 'vibrancy';
  fixture.controller.sync();
  const rail = fixture.windowFor('rail');
  for (const surface of ['peek', 'rail', 'bubble']) fixture.windowFor(surface).webContents.emit('did-finish-load');
  assert.equal(rail.opacity, 0, 'the rebuilt rail waits for cells too');
  fixture.controller.setCells(['claude', 'codex'].map((id) => ({ id, kind: 'provider', label: id })));
  assert.equal(rail.opacity, 1);
});

test('a page that reports ready before it finishes loading still starts the unfurl on its paint', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ cells: null, load: false, prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.controller.setCells(['claude', 'codex', 'cursor'].map((id) => ({ id, kind: 'provider', label: id })));
  fixture.ipcMain.emit('edgeDock:ready', { sender: rail.webContents });
  fixture.paintRail();
  for (const surface of ['peek', 'rail', 'bubble']) fixture.windowFor(surface).webContents.emit('did-finish-load');
  const nub = sentPayload(rail, 'rail').shape.body;
  advance(160);
  const grown = rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:shapeFrame').at(-1)?.payload.shape.body;
  assert.ok(grown && grown.bottom - grown.top > nub.bottom - nub.top, 'grows from the paint, not the fallback');
});

test('an empty first cell list still releases a held reveal', (t) => {
  const fixture = createFixture({ cells: null });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  assert.equal(rail.opacity, 0);
  fixture.controller.setCells([]);
  assert.equal(rail.opacity, 1);
});

test('an unfurl that waits on the page does not show the full rail first', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ cells: null, load: false, prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.controller.setCells(['claude', 'codex', 'cursor'].map((id) => ({ id, kind: 'provider', label: id })));
  advance(300);
  assert.equal(rail.visible, false, 'nothing shows before the page can draw the nub');
  for (const win of [rail, fixture.windowFor('peek'), fixture.windowFor('bubble')]) win.webContents.emit('did-finish-load');
  assert.equal(rail.visible, true);
  assert.equal(rail.opacity, 1);
  assert.ok(sentPayload(rail, 'rail').shape.body, 'opens on the nub');
});

test('an always-visible rail unfurls from its centre when it appears by itself', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const height = rail.bounds.height;
  const opening = sentPayload(rail, 'rail');
  assert.equal(opening.unfurling, true, 'the page skips its sideways slide');
  const span = ({ top, bottom }) => bottom - top;
  assert.ok(span(opening.shape.body) < height / 4, 'opens on a nub');
  assert.equal((opening.shape.body.top + opening.shape.body.bottom) / 2, height / 2, 'centred on the rail');

  // A cold page can take a while to lay the cells out; the nub waits for it
  // rather than playing the opening unseen.
  advance(200);
  const held = rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:shapeFrame').at(-1)?.payload.shape || opening.shape;
  assert.equal(span(held.body), span(opening.shape.body), 'holds on the nub until painted');
  fixture.paintRail();
  advance(160);
  const frames = rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:shapeFrame');
  const mid = frames.at(-1).payload.shape;
  assert.ok(span(mid.body) > span(opening.shape.body) && span(mid.body) < height, 'grows over several frames');
  assert.equal(rail.bounds.height, height, 'the window holds its size; only the silhouette grows');

  advance(500);
  const settled = sentPayload(rail, 'rail');
  assert.equal(settled.unfurling, false);
  assert.equal(settled.shape.body, undefined, 'the page drops its fade');
  assert.notEqual(settled.shape.d, mid.d);

  // Back to always-visible from auto-hide: the unfurl is the entrance, so the
  // window does not also fade in over the nub.
  fixture.settings.edgeDockMode = 'autoHide';
  fixture.controller.sync();
  advance(400);
  assert.equal(rail.opacity, 0);
  fixture.settings.edgeDockMode = 'always';
  fixture.controller.sync();
  assert.equal(rail.opacity, 1, 'shown at once');
  assert.ok(sentPayload(rail, 'rail').shape.body, 'on the nub');
  // A page that never reports its paint does not leave the rail stuck on the nub.
  advance(1200);
  assert.equal(sentPayload(rail, 'rail').shape.body, undefined);
});

// Locking the screen in tray mode stops the dock and unlocking starts it again
// with the cells it already had; the rail comes back the way it does at launch.
test('an always-visible rail unfurls again when the dock restarts', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'darwin', prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  advance(1200);
  const launched = sentPayload(fixture.windowFor('rail'), 'rail');
  assert.equal(launched.unfurling, false);

  fixture.controller.stop();
  fixture.controller.sync();
  const rail = fixture.windowFor('rail');
  assert.equal(rail.visible, false, 'waits for the new page');
  for (const surface of ['peek', 'rail', 'bubble']) fixture.windowFor(surface).webContents.emit('did-finish-load');
  const opening = sentPayload(rail, 'rail');
  assert.equal(opening.unfurling, true);
  assert.ok(opening.shape.body, 'opens on the nub');
  assert.ok(opening.reveal > launched.reveal, 'counts as a new reveal');
  assert.equal(rail.opacity, 1);
});

test('a rail the pointer reveals slides in at once rather than unfurling', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false, settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.ipcMain.emit('edgeDock:click', { sender: fixture.windowFor('peek').webContents }, {});
  advance(32);
  assert.equal(sentPayload(rail, 'rail').unfurling, false);
  assert.equal(rail.webContents.messages.some(entry => entry.payload?.shape?.body), false);
});

// The handle's exit is played by the page, so the peek payload has to carry the
// handle's own visibility the way the rail's carries its reveal. It is also what
// used to put the handle back on top of an open rail: a settings push ran showPeek
// whatever the rail was doing, and the handle faded in over the cells.
test('a peek payload carries the handle, and an open rail keeps it away', (t) => {
  const fixture = createFixture({ platform: 'darwin', settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');

  assert.equal(sentPayload(peek, 'peek').peeking, true);
  // Shown, but passing the pointer through until it is on the handle itself.
  assert.equal(peek.ignoreMouse, true);

  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents }, {});
  assert.equal(sentPayload(peek, 'peek').peeking, false);
  assert.equal(peek.ignoreMouse, true);

  // Every push after it repaints the same surface and keeps saying the handle is
  // away - the page plays the exit on the transition alone.
  fixture.controller.sync();
  assert.equal(sentPayload(peek, 'peek').peeking, false);
  assert.equal(peek.ignoreMouse, true);

  // Always-visible mode has nothing to hide behind a handle, and leaving it again
  // is what brings the handle back.
  fixture.settings.edgeDockMode = 'always';
  fixture.controller.sync();
  assert.equal(sentPayload(peek, 'peek').peeking, false);

  fixture.settings.edgeDockMode = 'autoHide';
  fixture.controller.sync();
  assert.equal(sentPayload(peek, 'peek').peeking, true);
});

test('always-except-full-screen keeps the rail up on the desktop and auto-hides over a full-screen app', async (t) => {
  let fullScreen = false;
  const probed = [];
  const fixture = createFixture({
    settings: { edgeDockMode: 'alwaysExceptFullScreen' },
    isFullScreen: (display) => {
      probed.push(display);
      return fullScreen;
    }
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const peek = fixture.windowFor('peek');
  assert.equal(probed[0], fixture.screen.displays[0], 'the probe is asked about the dock display');
  assert.equal(rail.opacity, 1);
  assert.equal(sentPayload(rail, 'rail').always, true);
  assert.equal(sentPayload(peek, 'peek'), undefined);

  // The pointer is away from the edge; the poll alone notices the full-screen app.
  fixture.screen.point = { x: 10, y: 10 };
  fullScreen = true;
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(rail.opacity, 0, 'a full-screen app retracts the rail');
  assert.equal(sentPayload(rail, 'rail').always, false);
  assert.equal(sentPayload(peek, 'peek').peeking, true);

  fullScreen = false;
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(rail.opacity, 1, 'back on the desktop the rail returns');
  assert.equal(sentPayload(rail, 'rail').always, true);
  assert.equal(sentPayload(peek, 'peek').peeking, false);
});

test('a display change re-checks full screen for the display the dock lands on', (t) => {
  const primary = {
    id: 1,
    scaleFactor: 1,
    bounds: { x: 0, y: 0, width: 1200, height: 900 },
    workArea: { x: 0, y: 0, width: 1200, height: 860 }
  };
  const secondary = {
    id: 2,
    scaleFactor: 1,
    bounds: { x: 1200, y: 0, width: 1600, height: 1000 },
    workArea: { x: 1200, y: 0, width: 1600, height: 960 }
  };
  const fixture = createFixture({
    displays: [primary, secondary],
    settings: { edgeDockMode: 'alwaysExceptFullScreen', edgeDockDisplayId: '2' },
    // Only the primary display has a full-screen app.
    isFullScreen: (display) => display.id === 1
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const peek = fixture.windowFor('peek');
  assert.equal(rail.opacity, 1, 'the dock display is on its desktop');

  // Unplugging the dock's display moves it to the primary, and the primary's
  // full-screen app applies at once rather than on the next poll.
  fixture.screen.displays.splice(1, 1);
  fixture.screen.emit('display-removed');
  assert.equal(rail.opacity, 0);
  assert.equal(sentPayload(rail, 'rail').always, false);
  assert.equal(sentPayload(peek, 'peek').peeking, true);
});

function dualDisplays() {
  return [
    { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1200, height: 900 }, workArea: { x: 0, y: 24, width: 1200, height: 850 } },
    { id: 2, scaleFactor: 1, bounds: { x: -900, y: -40, width: 900, height: 650 }, workArea: { x: -900, y: -40, width: 900, height: 610 } }
  ];
}

test('the single dock returns to its saved display without a display event', (t) => {
  const tick = mockDockClock(t);
  const [primary, secondary] = dualDisplays();
  const fullScreenDisplayIds = [];
  const fixture = createFixture({
    displays: [primary],
    settings: { edgeDockMode: 'alwaysExceptFullScreen', edgeDockSide: 'left', edgeDockDisplayId: String(secondary.id) },
    isFullScreen(display) {
      fullScreenDisplayIds.push(display.id);
      return false;
    }
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  assert.equal(rail.bounds.x, primary.workArea.x);

  fixture.screen.displays = [primary, { ...secondary, id: 3 }];
  tick(48);
  assert.equal(rail.bounds.x, primary.workArea.x, 'only the saved display ID restores placement');

  fixture.screen.displays = [primary, secondary];
  tick(48);
  assert.equal(rail.bounds.x, secondary.workArea.x);
  assert.equal(fullScreenDisplayIds.at(-1), secondary.id, 'full-screen state follows the dock immediately');

  const fullScreenChecks = fullScreenDisplayIds.length;
  tick(160);
  assert.equal(fullScreenDisplayIds.length, fullScreenChecks, 'steady placement keeps the usual full-screen polling interval');

  fixture.screen.displays = [primary];
  tick(48);
  assert.equal(rail.bounds.x, primary.workArea.x);
  assert.equal(fixture.settings.edgeDockDisplayId, String(secondary.id));
  assert.equal(fixture.placements.length, 0, 'temporary fallback is not saved');
});

test('choosing another display in Settings moves the single dock there and keeps its edge', (t) => {
  const tick = mockDockClock(t);
  const [primary, secondary] = dualDisplays();
  const fixture = createFixture({
    displays: [primary, secondary],
    settings: { edgeDockMode: 'always', edgeDockSide: 'left', edgeDockDisplayId: String(primary.id) }
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  assert.equal(rail.bounds.x, primary.workArea.x);

  fixture.settings.edgeDockDisplayId = String(secondary.id);
  fixture.controller.sync();
  tick(48);
  assert.equal(fixture.windowFor('rail').bounds.x, secondary.workArea.x);
  assert.equal(fixture.windowFor('rail').opacity, 1);
  assert.equal(fixture.settings.edgeDockSide, 'left');
  assert.equal(FakeBrowserWindow.instances.filter((win) => win.surface === 'rail' && !win.isDestroyed()).length, 1);
});

test('Settings hears about connected displays only while the dock is on', (t) => {
  const [primary, secondary] = dualDisplays();
  const seen = [];
  const fixture = createFixture({ displays: [primary], onDisplaysChanged: () => seen.push(fixture.screen.displays.length) });
  t.after(() => fixture.controller.stop());
  assert.deepEqual(seen, []);
  fixture.screen.displays = [primary, secondary];
  fixture.screen.emit('display-added');
  fixture.screen.displays = [primary];
  fixture.screen.emit('display-removed');
  assert.deepEqual(seen, [2, 1]);
  fixture.controller.stop();
  fixture.screen.emit('display-added');
  assert.deepEqual(seen, [2, 1]);
});

test('a content update does not skip the full-screen check when the saved display returns', (t) => {
  const tick = mockDockClock(t);
  const [primary, secondary] = dualDisplays();
  const fixture = createFixture({
    displays: [primary],
    settings: { edgeDockMode: 'alwaysExceptFullScreen', edgeDockSide: 'left', edgeDockDisplayId: String(secondary.id) },
    isFullScreen: (display) => display.id === secondary.id
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  tick(48);
  assert.equal(rail.bounds.x, primary.workArea.x);
  assert.equal(rail.opacity, 1);

  fixture.screen.displays = [primary, secondary];
  fixture.controller.setCells([{ id: 'cursor', kind: 'provider' }]);
  tick(64);

  assert.equal(rail.bounds.x, secondary.workArea.x);
  assert.equal(rail.opacity, 0, 'the next dock poll applies the full-screen state of the restored display');
});

for (const platform of ['darwin', 'win32']) {
  test(`${platform} all-displays mode shares content and routes interactions to the owning display`, (t) => {
    const fixture = createFixture({ platform, displays: dualDisplays(), settings: { edgeDockAllDisplays: true } });
    const { controller, ipcMain, screen } = fixture;
    t.after(() => controller.stop());
    const [mainRail, sideRail] = FakeBrowserWindow.instances.filter(win => win.surface === 'rail');
    const [mainCard, sideCard] = FakeBrowserWindow.instances.filter(win => win.surface === 'bubble');
    const click = (win) => ipcMain.emit('edgeDock:click', { sender: win.webContents }, { cellIndex: 1 });

    assert.equal(mainRail.opacity, 1);
    assert.equal(sideRail.opacity, 1);
    for (const win of FakeBrowserWindow.instances) assert.equal(win.webContents.zoomMode, 'isolated');
    assert.ok(mainRail.bounds.x > 1000);
    assert.ok(sideRail.bounds.x < 0);
    assert.equal(ipcMain.listenerCount('edgeDock:click'), 1);
    assert.equal(screen.listenerCount('display-removed'), 1);
    assert.equal(fixture.powerMonitor.listenerCount('resume'), platform === 'win32' ? 1 : 0);

    const cells = [
      { id: 'claude', kind: 'provider', label: 'Claude' },
      { id: 'codex', kind: 'provider', label: 'Codex', remainingPercent: 45 }
    ];
    controller.setCells(cells);
    for (const rail of [mainRail, sideRail]) assert.deepEqual(sentPayload(rail, 'rail').cells, cells);
    click(sideRail);
    assert.equal(sentPayload(sideCard, 'bubble').cell.id, 'codex');
    assert.equal(sentPayload(mainCard, 'bubble'), undefined, 'the other display never loads its card');
    assert.equal(controller.owns(sideCard), true);
    assert.equal(controller.webSurface(sideCard.webContents).kind, 'bubble');

    const [removed] = screen.displays.splice(1, 1);
    screen.emit('display-removed', {}, removed);
    assert.equal(sideRail.destroyed, true);
    assert.equal(sideCard.destroyed, true);
    assert.equal(mainRail.destroyed, false);
    assert.equal(controller.owns(sideCard), false);
    assert.equal(controller.webSurface(sideCard.webContents), null);
    click(sideRail);
    assert.equal(sentPayload(mainCard, 'bubble'), undefined, 'the other display never loads its card');

    screen.displays.push(removed);
    screen.emit('display-added', {}, removed);
    const newRail = fixture.windowFor('rail');
    assert.notEqual(newRail, sideRail);
    newRail.webContents.emit('did-finish-load');
    assert.deepEqual(sentPayload(newRail, 'rail').cells, cells);
    assert.equal(newRail.opacity, 1);
    assert.equal(ipcMain.listenerCount('edgeDock:click'), 1);

    controller.stop();
    assert.equal(screen.listenerCount('display-removed'), 0);
    assert.equal(fixture.powerMonitor.listenerCount('resume'), 0);
    assert.equal(FakeBrowserWindow.instances.filter(win => !win.destroyed).length, 0);
  });
}

for (const platform of ['darwin', 'win32']) {
  test(`${platform} drags each dock within its display and restores its own placement`, (t) => {
    const fixture = createFixture({ platform, displays: dualDisplays(), settings: { edgeDockAllDisplays: true } });
    const { controller, ipcMain, screen, settings } = fixture;
    t.after(() => controller.stop());
    const [main, secondary] = FakeBrowserWindow.instances.filter(win => win.surface === 'rail');
    const untouched = main.getBounds();
    const drag = (rail, point) => {
      const event = { sender: rail.webContents };
      const gestureId = fixture.placements.length + 1;
      ipcMain.emit('edgeDock:dragStart', event, { gestureId, grabOffsetX: 32, grabOffsetY: 20 });
      screen.point = point;
      ipcMain.emit('edgeDock:dragEnd', event, { gestureId, releasePoint: point });
    };

    drag(secondary, { x: -895, y: 275 });
    assert.equal(secondary.bounds.x, screen.displays[1].workArea.x);
    assert.equal(settings.edgeDockDisplayPlacements['2'].side, 'left');
    assert.deepEqual(main.getBounds(), untouched);

    drag(secondary, { x: -440, y: 390 });
    assert.ok(secondary.bounds.x > -550 && secondary.bounds.x < -350);
    assert.ok(Number.isFinite(settings.edgeDockDisplayPlacements['2'].floatingX));
    const savedSecondary = secondary.getBounds();
    settings.edgeDockAllDisplaysSide = 'left';
    controller.sync();
    assert.equal(main.bounds.x, screen.displays[0].workArea.x, 'the unplaced dock follows the selected default edge');
    assert.deepEqual(secondary.getBounds(), savedSecondary, 'the dragged dock keeps its saved placement');
    settings.edgeDockAllDisplaysSide = 'right';
    controller.sync();
    drag(main, { x: -75, y: 390 }); // The pointer enters display 2; the rail stays on display 1.
    assert.equal(main.bounds.x, screen.displays[0].workArea.x);
    assert.equal(settings.edgeDockDisplayPlacements['1'].side, 'left');
    assert.deepEqual([settings.edgeDockDisplayId, settings.edgeDockSide, settings.edgeDockOffset], ['1', 'right', 0.3]);
    const savedMain = main.getBounds();

    const [removed] = screen.displays.splice(1, 1);
    screen.emit('display-removed', {}, removed);
    assert.equal(secondary.destroyed, true);
    screen.displays.push(removed);
    screen.emit('display-added', {}, removed);
    const reconnected = fixture.windowFor('rail');
    reconnected.webContents.emit('did-finish-load');
    assert.deepEqual(reconnected.getBounds(), savedSecondary);
    assert.deepEqual(main.getBounds(), savedMain);

    settings.edgeDockAllDisplays = false;
    controller.sync();
    const single = fixture.windowFor('rail');
    single.webContents.emit('did-finish-load');
    assert.equal(sentPayload(single, 'rail').side, 'right');
    settings.edgeDockAllDisplays = true;
    controller.sync();
    const restored = FakeBrowserWindow.instances.filter(win => !win.destroyed && win.surface === 'rail');
    for (const rail of restored) rail.webContents.emit('did-finish-load');
    assert.deepEqual(restored.map(rail => rail.getBounds()), [savedMain, savedSecondary]);
  });
}

test('all-displays dragging suspends and restores web surface demand', (t) => {
  let rail;
  let visible;
  const fixture = createFixture({
    displays: dualDisplays(),
    settings: { edgeDockAllDisplays: true, edgeDockMode: 'autoHide', edgeDockRefreshEnabled: false },
    onWebSurfaceChanged: () => {
      if (rail) visible = fixture.controller.webSurface(rail.webContents)?.visible;
    }
  });
  const { controller, ipcMain, screen } = fixture;
  t.after(() => controller.stop());
  rail = fixture.windowFor('rail');
  const peek = fixture.windowFor('peek');
  const card = fixture.windowFor('bubble');
  const event = { sender: rail.webContents };
  ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  ipcMain.emit('edgeDock:click', event, { cellIndex: 1 });
  ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'codex', height: 180 });
  assert.equal(card.opacity, 1);
  assert.equal(visible, true);

  ipcMain.emit('edgeDock:dragStart', event, { gestureId: 1, grabOffsetX: 32, grabOffsetY: 10 });
  assert.equal(visible, false, 'the foreground surface is suspended during the drag');
  screen.point = { x: -4, y: 360 };
  ipcMain.emit('edgeDock:dragEnd', event, { gestureId: 1 });
  assert.equal(controller.webSurface(rail.webContents).visible, true);
  assert.equal(visible, true, 'subscribers see the foreground surface again');

  ipcMain.emit('edgeDock:dragStart', event, { gestureId: 2, grabOffsetX: 32, grabOffsetY: 10 });
  assert.equal(controller.webSurface(rail.webContents).visible, false);
  assert.equal(visible, false, 'subscribers see the suspension even without an open card');
  ipcMain.emit('edgeDock:dragEnd', event, { gestureId: 2 });
  assert.equal(visible, true);
});

test('changing one display work area keeps the other display card open', (t) => {
  const displays = dualDisplays();
  const { controller, ipcMain, screen } = createFixture({ displays, settings: { edgeDockAllDisplays: true } });
  t.after(() => controller.stop());
  const rail = FakeBrowserWindow.instances.find(win => win.surface === 'rail');
  const card = FakeBrowserWindow.instances.find(win => win.surface === 'bubble');
  ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'codex', height: 180 });
  const cardBounds = card.getBounds();
  assert.equal(card.opacity, 1);

  displays[1] = { ...displays[1], workArea: { ...displays[1].workArea, width: 875 } };
  screen.emit('display-metrics-changed', {}, displays[1], ['workArea']);
  assert.deepEqual(card.getBounds(), cardBounds);
  assert.equal(card.opacity, 1);
  assert.equal(controller.webSurface(card.webContents).visible, true);
});

test('the all-displays edge is independent of the single-display edge', (t) => {
  const { controller, settings, windowFor } = createFixture({ displays: dualDisplays(), settings: { edgeDockAllDisplays: true } });
  t.after(() => controller.stop());
  const rails = FakeBrowserWindow.instances.filter(win => win.surface === 'rail');
  assert.ok(rails.every(rail => sentPayload(rail, 'rail').side === 'right'), 'inherits the single edge before any choice');

  settings.edgeDockAllDisplaysSide = 'left';
  controller.sync();
  assert.ok(rails.every(rail => sentPayload(rail, 'rail').side === 'left'));

  settings.edgeDockAllDisplays = false;
  controller.sync();
  const single = windowFor('rail');
  single.webContents.emit('did-finish-load');
  assert.equal(sentPayload(single, 'rail').side, 'right');
});

test('each dock tracks its own display metrics and full-screen state and restores legacy placement on exit', (t) => {
  const displays = dualDisplays();
  const fixture = createFixture({ displays, isFullScreen: display => display.id === 2, settings: {
    edgeDockAllDisplays: true, edgeDockDisplayId: '2', edgeDockFloatingX: 0.5, edgeDockMode: 'alwaysExceptFullScreen'
  } });
  const { controller, screen, settings } = fixture;
  t.after(() => controller.stop());
  const [mainRail, sideRail] = FakeBrowserWindow.instances.filter(win => win.surface === 'rail');
  assert.equal(mainRail.opacity, 1);
  assert.equal(sideRail.opacity, 0);
  const before = mainRail.bounds.x;
  displays[0] = { ...displays[0], workArea: { ...displays[0].workArea, width: 1040 } };
  screen.emit('display-metrics-changed', {}, displays[0], ['workArea']);
  assert.equal(mainRail.bounds.x, before - 160);
  assert.equal(sideRail.opacity, 0);

  settings.edgeDockAllDisplays = false;
  controller.sync();
  assert.equal(mainRail.destroyed, true);
  assert.equal(sideRail.destroyed, true);
  const restoredRail = fixture.windowFor('rail');
  restoredRail.webContents.emit('did-finish-load');
  assert.equal(restoredRail.opacity, 1, 'the original floating dock stays visible even on the full-screen display');
  assert.ok(restoredRail.bounds.x < -200 && restoredRail.bounds.x > -700, 'restores the original display and floating position');
  assert.equal(settings.edgeDockDisplayId, '2');
  assert.equal(settings.edgeDockFloatingX, 0.5);
});

test('simultaneous refreshes join one request across displays', async (t) => {
  let calls = 0;
  let complete;
  const fixture = createFixture({ displays: dualDisplays(), settings: { edgeDockAllDisplays: true, edgeDockMode: 'autoHide' },
    canRefreshLimits: () => true, onRefreshLimits: () => {
      calls += 1;
      return new Promise(resolve => { complete = resolve; });
    } });
  const { controller, ipcMain } = fixture;
  t.after(() => controller.stop());
  const invoke = ipcMain.handlers.get('edgeDock:refreshLimits');
  const requests = FakeBrowserWindow.instances.filter(win => win.surface === 'peek').map(peek => {
    const event = { sender: peek.webContents };
    ipcMain.emit('edgeDock:click', event);
    const { peekMode, shape } = sentPayload(peek, 'peek');
    ipcMain.emit('edgeDock:peekPainted', event, { mode: peekMode, shapeKey: shape.key });
    return invoke(event);
  });
  await Promise.resolve();
  assert.equal(calls, 1);
  complete({ ok: true });
  assert.deepEqual(await Promise.all(requests), [{ ok: true }, { ok: true }]);
});

test('only the full-screen mode probes for full-screen apps', async (t) => {
  let probes = 0;
  const fixture = createFixture({
    settings: { edgeDockMode: 'always' },
    isFullScreen: () => {
      probes += 1;
      return true;
    }
  });
  t.after(() => fixture.controller.stop());
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(probes, 0);
  assert.equal(fixture.windowFor('rail').opacity, 1, 'plain always-visible ignores full-screen apps');

  fixture.settings.edgeDockMode = 'alwaysExceptFullScreen';
  fixture.controller.sync();
  assert.equal(probes, 1, 'switching into the mode checks straight away');
  assert.equal(fixture.windowFor('rail').opacity, 0);
});

test('display metric changes hide and remeasure an open card against the new work area', (t) => {
  const fixture = createFixture();
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 400 });

  fixture.screen.displays[0].workArea.height = 300;
  fixture.screen.emit('display-metrics-changed');
  assert.equal(bubble.opacity, 0);
  assert.equal(bubble.ignoreMouse, true);
  assert.equal(sentPayload(bubble, 'bubble').placed, null);

  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 400 });
  assert.equal(paintedCardBounds(bubble).height, 300 - EDGE_DOCK_METRICS.screenMargin * 2);
  assert.equal(bubble.opacity, 1);
});

test('refresh reuses the peek and retains one Liquid Glass view across role changes', async (t) => {
  const factory = fakeGlassFactory();
  let enabled = true;
  let calls = 0;
  let finish;
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true,
    liquidGlass: { dark: true }, createGlass: factory.create,
    settings: { edgeDockMode: 'autoHide' }, canRefreshLimits: () => enabled,
    onRefreshLimits: () => { calls += 1; return new Promise((resolve) => { finish = resolve; }); }
  });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');
  const originalRail = { ...rail.bounds };
  const handler = fixture.ipcMain.handlers.get('edgeDock:refreshLimits');
  assert.equal((await handler({ sender: peek.webContents })).ok, false);
  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  assert.equal(sentPayload(peek, 'peek').peekMode, 'refresh');
  assert.equal(peek.ignoreMouse, true, 'old handle frame stays hidden until the new paint');
  assert.equal((await handler({ sender: peek.webContents })).ok, false);
  fixture.paintPeek();
  assert.equal(peek.ignoreMouse, false);
  assert.equal(sentPayload(peek, 'peek').liquidGlass, true);
  assert.equal(peek.bounds.width, EDGE_DOCK_METRICS.refreshSize);
  // The hidden rail started parked off-screen; the reveal docks it at the edge
  // with its size and height unchanged.
  assert.deepEqual({ ...rail.bounds, x: 0 }, { ...originalRail, x: 0 });
  assert.equal(rail.bounds.x + rail.bounds.width, 1200);
  assert.equal(FakeBrowserWindow.instances.length, 3);
  assert.equal((await handler({ sender: rail.webContents })).ok, false);
  const first = handler({ sender: peek.webContents });
  const duplicate = handler({ sender: peek.webContents });
  await Promise.resolve();
  assert.equal(calls, 1);
  finish({ ok: true });
  assert.equal((await first).ok, true);
  assert.equal((await duplicate).ok, true);
  const glass = factory.glasses.find((entry) => entry.win === peek);
  fixture.screen.point = { x: peek.bounds.x + 16, y: rail.bounds.y + rail.bounds.height + 2 };
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(sentPayload(peek, 'peek').peekMode, 'refresh', 'crossing the gap keeps the rail open');
  fixture.screen.point = { x: 100, y: 100 };
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(sentPayload(peek, 'peek').peekMode, 'handle');
  assert.equal(sentPayload(peek, 'peek').liquidGlass, false);
  assert.equal(peek.bounds.width, EDGE_DOCK_METRICS.peekWidth);
  assert.equal(glass.updates.at(-1).visible, false);
  fixture.controller.setAppearance({ language: 'zh-TW' });
  assert.equal(glass.updates.at(-1).visible, false);
  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  assert.equal(factory.glasses.filter((entry) => entry.win === peek).length, 1);
  enabled = false;
  fixture.controller.sync();
  assert.equal(peek.ignoreMouse, true);
  assert.equal((await handler({ sender: peek.webContents })).ok, false);
});

test('always-visible refresh appears on hover, stays over the button and hides during a drag', async (t) => {
  const fixture = createFixture({ canRefreshLimits: () => true, onRefreshLimits: async () => ({ ok: true }) });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const peek = fixture.windowFor('peek');
  assert.equal(peek.ignoreMouse, true);
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 20 };
  await new Promise((resolve) => setTimeout(resolve, 105));
  fixture.paintPeek();
  assert.equal(peek.ignoreMouse, false);
  fixture.screen.point = { x: peek.bounds.x + 16, y: peek.bounds.y + 16 };
  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.equal(peek.ignoreMouse, false);
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetY: 20 });
  assert.equal(peek.ignoreMouse, true);
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });
  fixture.screen.point = { x: 100, y: 100 };
  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.equal(peek.ignoreMouse, true);
  assert.equal(rail.ignoreMouse, false);
});

test('refresh is raised above the rail shoulder after paint and on each hover reveal', async (t) => {
  const fixture = createFixture({ platform: 'darwin', canRefreshLimits: () => true });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const peek = fixture.windowFor('peek');
  const raises = () => peek.zOrderCalls.filter((call) => call === 'moveTop').length;
  assert.equal(raises(), 0);
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 20 };
  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.equal(raises(), 0, 'the old handle frame stays hidden');
  fixture.paintPeek();
  assert.equal(raises(), 1);
  assert.ok(peek.bounds.y < rail.bounds.y + rail.bounds.height, 'circle nests into the native rail rectangle');
  const edge = { x: peek.bounds.x + 16, y: peek.bounds.y + 3 };
  assert.equal(FakeBrowserWindow.atPoint(edge), peek, 'the circular edge receives input ahead of the rail');
  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.equal(raises(), 1, 'steady hover does not repeatedly reorder windows');
  fixture.screen.point = { x: 100, y: 100 };
  await new Promise((resolve) => setTimeout(resolve, 105));
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 20 };
  await new Promise((resolve) => setTimeout(resolve, 105));
  assert.equal(raises(), 2, 'reused refresh mode is raised again after being hidden');
});

test('a rail that finishes loading last leaves the painted refresh above its shoulder', (t) => {
  const fixture = createFixture({ platform: 'darwin', settings: { edgeDockMode: 'autoHide' }, canRefreshLimits: () => true });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');
  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  fixture.paintPeek();
  const before = peek.zOrderCalls.filter((call) => call === 'moveTop').length;
  // Native first-show ordering is reapplied when a newly loaded rail reveals.
  rail.visible = false;
  rail.webContents.emit('did-finish-load');
  assert.equal(peek.zOrderCalls.filter((call) => call === 'moveTop').length, before + 1);
  assert.equal(FakeBrowserWindow.atPoint({ x: peek.bounds.x + 16, y: peek.bounds.y + 3 }), peek);
  assert.equal(peek.ignoreMouse, false);
});

for (const side of ['left', 'right']) {
  test(`${side} full-height rail dismisses its bottom card when the pointer reaches refresh`, async (t) => {
    const fixture = createFixture({
      settings: { edgeDockSide: side },
      displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 700 }, workArea: { x: 0, y: 0, width: 1200, height: 700 } }],
      canRefreshLimits: () => true,
      onRefreshLimits: async () => ({ ok: true })
    });
    t.after(() => fixture.controller.stop());
    fixture.controller.setCells(Array.from({ length: 12 }, (_, index) => ({ id: `provider-${index}`, kind: 'provider', label: `Provider ${index}` })));
    const rail = fixture.windowFor('rail');
    const bubble = fixture.windowFor('bubble');
    const peek = fixture.windowFor('peek');
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 20 };
    await new Promise((resolve) => setTimeout(resolve, 105));
    fixture.paintPeek();
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 11 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'provider-11', height: 180 });
    assert.equal(bubble.ignoreMouse, false);
    assert.equal(peek.bounds.x + peek.bounds.width / 2, rail.bounds.x + rail.bounds.width / 2,
      'the button stays in the original rail column even for a full-height rail');
    fixture.screen.point = { x: peek.bounds.x + 16, y: peek.bounds.y + 16 };
    await new Promise((resolve) => setTimeout(resolve, 105));
    assert.equal(bubble.ignoreMouse, true);
    assert.equal(bubble.opacity, 0);
    assert.equal(sentPayload(rail, 'rail').focusCellId, null);
    assert.equal(peek.ignoreMouse, false);
    assert.equal(peek.opacity, 1);
    const handler = fixture.ipcMain.handlers.get('edgeDock:refreshLimits');
    assert.deepEqual(await handler({ sender: peek.webContents }), { ok: true });
    // Returning to the same bottom cell must reopen its card through hover.
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + rail.bounds.height - 35 };
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(sentPayload(rail, 'rail').focusCellId, 'provider-11');
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'provider-11', height: 180 });
    assert.equal(bubble.ignoreMouse, false);
  });
}

test('refresh follows the rail fallback when shaped Liquid Glass fails', (t) => {
  const factory = fakeGlassFactory({ failShape: true });
  const fixture = createFixture({ platform: 'darwin', nativeGlass: true,
    liquidGlass: { dark: false }, createGlass: factory.create,
    settings: { edgeDockMode: 'autoHide' }, canRefreshLimits: () => true });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
  assert.equal(sentPayload(peek, 'peek').peekMode, 'refresh');
  assert.equal(sentPayload(peek, 'peek').liquidGlass, false);
  assert.equal(sentPayload(peek, 'peek').glass, true);
  assert.ok(fixture.maskWindows.includes(peek));
  assert.equal(peek.vibrancyCalls.at(-1), 'hud');
});

for (const mode of ['always', 'autoHide']) {
  test(`${mode} refresh is opt-in and removing it rejects stale refresh requests`, async (t) => {
    let calls = 0;
    const fixture = createFixture({
      settings: { edgeDockMode: mode, edgeDockRefreshEnabled: undefined },
      canRefreshLimits: () => true,
      onRefreshLimits: async () => { calls += 1; return { ok: true }; }
    });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const peek = fixture.windowFor('peek');
    const handler = fixture.ipcMain.handlers.get('edgeDock:refreshLimits');
    if (mode === 'autoHide') fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 20 };
    await new Promise((resolve) => setTimeout(resolve, 105));
    assert.equal(peek.ignoreMouse, true, 'older settings without the preference keep refresh off');
    assert.equal((await handler({ sender: peek.webContents })).ok, false);
    fixture.settings.edgeDockRefreshEnabled = true;
    fixture.controller.sync();
    fixture.paintPeek();
    assert.equal(peek.ignoreMouse, false);
    assert.deepEqual(await handler({ sender: peek.webContents }), { ok: true });
    fixture.settings.edgeDockRefreshEnabled = false;
    // A settings change invalidates IPC even before the visibility sync.
    assert.equal((await handler({ sender: peek.webContents })).ok, false);
    fixture.controller.sync();
    assert.equal(peek.ignoreMouse, true);
    assert.equal(calls, 1);
    assert.equal(rail.ignoreMouse, false, 'removing refresh leaves the rail available');
  });
}

for (const { platform, enabled, expected } of [
  { platform: 'darwin', enabled: true, expected: [{ pattern: 'alignment', performanceTime: 'now' }] },
  { platform: 'darwin', enabled: false, expected: [] },
  { platform: 'win32', enabled: true, expected: [] }
]) {
  test(`${platform} refresh hover haptics ${enabled ? 'enabled' : 'disabled'} match readouts without click feedback`, async (t) => {
    let finish;
    let calls = 0;
    const fixture = createFixture({
      platform, settings: { edgeDockMode: 'autoHide', edgeDockHaptic: enabled },
      canRefreshLimits: () => true,
      onRefreshLimits: () => { calls += 1; return new Promise((resolve) => { finish = resolve; }); }
    });
    t.after(() => fixture.controller.stop());
    const peek = fixture.windowFor('peek');
    const rail = fixture.windowFor('rail');
    const handler = fixture.ipcMain.handlers.get('edgeDock:refreshLimits');
    fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
    fixture.hapticCalls.length = 0; // Exclude the existing rail-reveal feedback.
    fixture.screen.point = { x: peek.bounds.x + 16, y: peek.bounds.y + 16 };
    await new Promise((resolve) => setTimeout(resolve, 105));
    assert.deepEqual(fixture.hapticCalls, [], 'the unpainted action does not trigger hover feedback');
    assert.equal((await handler({ sender: peek.webContents })).ok, false);
    fixture.paintPeek();
    await new Promise((resolve) => setTimeout(resolve, 105));
    assert.deepEqual(fixture.hapticCalls, expected, 'entering a painted action triggers alignment feedback');
    await new Promise((resolve) => setTimeout(resolve, 105));
    assert.deepEqual(fixture.hapticCalls, expected, 'staying over the action does not repeat feedback');
    assert.equal((await handler({ sender: rail.webContents })).ok, false);
    const first = handler({ sender: peek.webContents });
    const duplicate = handler({ sender: peek.webContents });
    assert.deepEqual(fixture.hapticCalls, expected, 'clicks do not overlap the trackpad click feedback');
    await Promise.resolve();
    assert.equal(calls, 1);
    finish({ ok: false });
    assert.equal((await first).ok, false);
    assert.equal((await duplicate).ok, false);
    assert.deepEqual(fixture.hapticCalls, expected, 'failure does not trigger more feedback');
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 40 };
    await new Promise((resolve) => setTimeout(resolve, 105));
    assert.deepEqual(fixture.hapticCalls, [...expected, ...expected], 'returning to a readout gets its own hover feedback');
    fixture.screen.point = { x: peek.bounds.x + 16, y: peek.bounds.y + 16 };
    await new Promise((resolve) => setTimeout(resolve, 105));
    assert.deepEqual(fixture.hapticCalls, [...expected, ...expected, ...expected], 're-entering the action triggers one more tick');
    const next = handler({ sender: peek.webContents });
    const nextDuplicate = handler({ sender: peek.webContents });
    await Promise.resolve();
    assert.equal(calls, 2);
    finish({ ok: true });
    assert.equal((await next).ok, true);
    assert.equal((await nextDuplicate).ok, true);
    const successFeedback = platform === 'darwin' && enabled
      ? [{ pattern: 'generic', performanceTime: 'default' }] : [];
    assert.deepEqual(fixture.hapticCalls, [...expected, ...expected, ...expected, ...successFeedback],
      'success adds one completion tick shared by duplicate requests');
  });
}

for (const change of ['stop', 'restart', 'remove', 'disable haptics']) {
  test(`a refresh that completes after ${change} does not emit completion haptics`, async (t) => {
    let finish;
    const fixture = createFixture({
      platform: 'darwin', settings: { edgeDockMode: 'autoHide' },
      canRefreshLimits: () => true,
      onRefreshLimits: () => new Promise((resolve) => { finish = resolve; })
    });
    t.after(() => fixture.controller.stop());
    const peek = fixture.windowFor('peek');
    fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
    fixture.paintPeek();
    fixture.hapticCalls.length = 0;
    const request = fixture.ipcMain.handlers.get('edgeDock:refreshLimits')({ sender: peek.webContents });
    await Promise.resolve();
    assert.deepEqual(fixture.hapticCalls, [], 'clicking does not emit feedback');
    if (change === 'stop' || change === 'restart') fixture.controller.stop();
    if (change === 'restart') fixture.controller.sync();
    if (change === 'remove') fixture.settings.edgeDockRefreshEnabled = false;
    if (change === 'disable haptics') fixture.settings.edgeDockHaptic = false;
    finish({ ok: true });
    assert.deepEqual(await request, { ok: true }, 'feedback gating does not change the refresh result');
    assert.deepEqual(fixture.hapticCalls, []);
  });
}

for (const mode of ['always', 'alwaysExceptFullScreen']) {
  for (const outcome of ['success', 'failure', 'throw']) {
    test(`${mode} refresh stays visible after pointer leave until ${outcome}`, async (t) => {
      const advance = mockDockClock(t);
      let finish;
      let fail;
      const animated = mode === 'always' && outcome === 'success';
      const fixture = createFixture({
        prefersReducedMotion: () => !animated,
        settings: { edgeDockMode: mode }, isFullScreen: () => false,
        canRefreshLimits: () => true,
        onRefreshLimits: () => new Promise((resolve, reject) => { finish = resolve; fail = reject; })
      });
      t.after(() => fixture.controller.stop());
      // The launch unfurl holds the refresh action back until it lands.
      if (animated) {
        fixture.paintRail();
        advance(650);
      }
      const peek = fixture.windowFor('peek');
      const rail = fixture.windowFor('rail');
      fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 40 };
      advance(105);
      fixture.paintPeek();
      const request = fixture.ipcMain.handlers.get('edgeDock:refreshLimits')({ sender: peek.webContents });
      await Promise.resolve();
      fixture.screen.point = { x: 100, y: 100 };
      advance(450);
      assert.equal(peek.ignoreMouse, false, 'the busy button remains visible after the normal leave grace');
      assert.equal(peek.opacity, 1);
      assert.equal(rail.ignoreMouse, false);
      assert.equal(sentPayload(peek, 'peek').peekMode, 'refresh');
      if (outcome === 'throw') fail(new Error('Probe failed'));
      else finish({ ok: outcome === 'success' });
      assert.equal((await request).ok, outcome === 'success');
      peek.opacityChanges.length = 0;
      advance(450);
      assert.equal(peek.ignoreMouse, false, 'the result remains visible long enough to read');
      assert.equal(peek.opacity, 1);
      advance(800);
      assert.equal(peek.ignoreMouse, true, 'the unhovered button hides after the result hold');
      assert.equal(peek.opacity, 0);
      if (animated) assert.ok(peek.opacityChanges.some((opacity) => opacity > 0 && opacity < 1),
        'the button fades through intermediate opacity rather than disappearing');
      assert.equal(rail.ignoreMouse, false);
    });
  }
}

test('busy visibility yields to dragging and removing the action', async (t) => {
  const advance = mockDockClock(t);
  let finish;
  const fixture = createFixture({
    canRefreshLimits: () => true,
    onRefreshLimits: () => new Promise((resolve) => { finish = resolve; })
  });
  t.after(() => fixture.controller.stop());
  const peek = fixture.windowFor('peek');
  const rail = fixture.windowFor('rail');
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 40 };
  advance(105);
  fixture.paintPeek();
  const request = fixture.ipcMain.handlers.get('edgeDock:refreshLimits')({ sender: peek.webContents });
  await Promise.resolve();
  fixture.screen.point = { x: 100, y: 100 };
  advance(105);
  assert.equal(peek.ignoreMouse, false);
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetY: 20 });
  assert.equal(peek.ignoreMouse, true);
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });
  assert.equal(peek.ignoreMouse, false, 'the busy button returns after dragging');
  fixture.settings.edgeDockRefreshEnabled = false;
  fixture.controller.sync();
  assert.equal(peek.ignoreMouse, true, 'removing the action takes effect during refresh');
  finish({ ok: true });
  assert.deepEqual(await request, { ok: true });
  assert.equal(peek.ignoreMouse, true);
});

for (const rebuild of ['material', 'restart']) {
  test(`refresh joined after ${rebuild} rebuild keeps the new window busy and holds its result`, async (t) => {
    const advance = mockDockClock(t);
    let finish;
    let calls = 0;
    let glass = null;
    const fixture = createFixture({
      platform: 'darwin', nativeGlass: true,
      liquidGlass: () => glass,
      createGlass: () => ({ update() {}, setShape() { return true; }, dispose() {} }),
      canRefreshLimits: () => true,
      onRefreshLimits: () => { calls += 1; return new Promise((resolve) => { finish = resolve; }); }
    });
    t.after(() => fixture.controller.stop());
    let peek = fixture.windowFor('peek');
    let rail = fixture.windowFor('rail');
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 40 };
    advance(105);
    fixture.paintPeek();
    const handler = fixture.ipcMain.handlers.get('edgeDock:refreshLimits');
    const original = handler({ sender: peek.webContents });
    await Promise.resolve();
    const oldPeek = peek;
    if (rebuild === 'material') glass = { dark: true };
    else fixture.controller.stop();
    fixture.controller.sync();
    for (const win of FakeBrowserWindow.instances.filter((win) => !win.destroyed)) win.webContents.emit('did-finish-load');
    peek = fixture.windowFor('peek');
    rail = fixture.windowFor('rail');
    assert.notEqual(peek, oldPeek);
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 40 };
    advance(105);
    fixture.paintPeek();
    const joined = handler({ sender: peek.webContents });
    await Promise.resolve();
    assert.equal(calls, 1, 'rejoining does not dispatch another refresh');
    fixture.screen.point = { x: 100, y: 100 };
    advance(450);
    assert.equal(peek.ignoreMouse, false, 'new busy window remains visible after pointer leave');
    fixture.hapticCalls.length = 0;
    finish({ ok: true });
    assert.deepEqual(await original, { ok: true });
    assert.deepEqual(await joined, { ok: true });
    assert.deepEqual(fixture.hapticCalls, [{ pattern: 'generic', performanceTime: 'default' }]);
    advance(450);
    assert.equal(peek.ignoreMouse, false, 'the new window holds its result');
    advance(800);
    assert.equal(peek.ignoreMouse, true, 'the new window hides after the hold');
  });
}

for (const mode of ['autoHide', 'alwaysExceptFullScreen']) {
  test(`${mode} keeps auto-hide behaviour during refresh in its auto-hide state`, async (t) => {
    const advance = mockDockClock(t);
    let finish;
    const fixture = createFixture({
      settings: { edgeDockMode: mode }, isFullScreen: () => true,
      canRefreshLimits: () => true,
      onRefreshLimits: () => new Promise((resolve) => { finish = resolve; })
    });
    t.after(() => fixture.controller.stop());
    const peek = fixture.windowFor('peek');
    const rail = fixture.windowFor('rail');
    fixture.ipcMain.emit('edgeDock:click', { sender: peek.webContents });
    fixture.paintPeek();
    const request = fixture.ipcMain.handlers.get('edgeDock:refreshLimits')({ sender: peek.webContents });
    await Promise.resolve();
    fixture.screen.point = { x: 100, y: 100 };
    advance(90); // Let the cursor poll observe departure before the hide grace.
    advance(EDGE_DOCK_TIMING.hideDelayMs - 1);
    assert.equal(rail.ignoreMouse, false, 'refresh does not bypass the normal leave grace');
    advance(41);
    assert.equal(rail.ignoreMouse, true, 'leaving still retracts the auto-hide rail while refreshing');
    assert.equal(sentPayload(peek, 'peek').peekMode, 'handle');
    finish({ ok: true });
    assert.deepEqual(await request, { ok: true });
  });
}


test('web surface callbacks skip unready and unchanged renders but preserve lifecycle changes', (t) => {
  let changes = 0;
  const fixture = createFixture({ load: false, onWebSurfaceChanged: () => { changes += 1; } });
  t.after(() => fixture.controller.stop());
  changes = 0;
  fixture.controller.setAppearance({ dark: true });
  assert.equal(changes, 0, 'unready renders do not reconcile web surfaces');
  for (const win of FakeBrowserWindow.instances) win.webContents.emit('did-finish-load');
  assert.ok(changes > 0, 'loading reconciles surfaces');
  changes = 0;
  fixture.controller.setAppearance({ dark: true });
  assert.equal(changes, 0, 'identical payload does not reconcile');
  fixture.controller.setAppearance({ dark: false });
  assert.ok(changes > 0, 'changed payload reconciles');
  changes = 0;
  fixture.settings.edgeDockMode = 'hover';
  fixture.controller.sync();
  assert.ok(changes > 0, 'hiding reconciles even without a changed payload');
  changes = 0;
  fixture.controller.stop();
  assert.ok(changes > 0, 'teardown reconciles detached hosts');
});

function onAnyDisplay(win, displays) {
  const { x, y, width, height } = win.bounds;
  return displays.some(({ bounds: d }) => x < d.x + d.width && x + width > d.x && y < d.y + d.height && y + height > d.y);
}

test('a hidden macOS rail is parked off every display so a Space switch cannot flash it', (t) => {
  const fixture = createFixture({
    platform: 'darwin',
    settings: { edgeDockMode: 'autoHide' },
    displays: [
      { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1200, height: 900 }, workArea: { x: 0, y: 0, width: 1200, height: 860 } },
      { id: 2, scaleFactor: 2, bounds: { x: 1200, y: -200, width: 1600, height: 1000 }, workArea: { x: 1200, y: -200, width: 1600, height: 960 } }
    ]
  });
  t.after(() => fixture.controller.stop());
  const displays = fixture.screen.getAllDisplays();
  const rail = fixture.windowFor('rail');
  assert.equal(rail.opacity, 0);
  assert.equal(onAnyDisplay(rail, displays), false, 'parked from the first load');

  fixture.screen.emit('display-metrics-changed');
  assert.equal(onAnyDisplay(rail, displays), false, 'a layout pass while hidden keeps it parked');

  // The rail is back in place before it becomes visible at all.
  const boundsAtFirstOpacity = [];
  const setOpacity = rail.setOpacity.bind(rail);
  rail.setOpacity = (value) => {
    if (value > 0 && boundsAtFirstOpacity.length === 0) boundsAtFirstOpacity.push({ ...rail.bounds });
    setOpacity(value);
  };
  fixture.settings.edgeDockMode = 'always';
  fixture.controller.sync();
  assert.equal(rail.opacity, 1);
  assert.equal(boundsAtFirstOpacity.length, 1);
  assert.equal(onAnyDisplay({ bounds: boundsAtFirstOpacity[0] }, displays), true);
  assert.equal(rail.bounds.x + rail.bounds.width, 1200, 'docked to the right edge of its display');

  fixture.settings.edgeDockMode = 'autoHide';
  fixture.controller.sync();
  assert.equal(rail.opacity, 0);
  assert.equal(onAnyDisplay(rail, displays), false, 'parked again once it retracts');
});

for (const [version, osRelease] of [['12', '21.6.0'], ['13', '22.6.0'], ['14', '23.6.0'], ['15.6.1', '24.6.0'], ['26', '25.0.0'], ['27', '26.0.0']]) {
  test(`macOS ${version} only parks hidden surfaces when older than macOS 26`, (t) => {
    const fixture = createFixture({ platform: 'darwin', osRelease, settings: { edgeDockMode: 'autoHide' } });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const bubble = fixture.windowFor('bubble');
    const shouldPark = Number.parseInt(version, 10) < 26;
    const assertHidden = () => {
      for (const win of [rail, bubble]) {
        assert.equal(win.opacity, 0);
        assert.equal(onAnyDisplay(win, fixture.screen.getAllDisplays()), !shouldPark, `${win.surface} placement`);
      }
    };
    assertHidden();

    fixture.settings.edgeDockMode = 'always';
    fixture.controller.sync();
    assert.equal(rail.opacity, 1);
    assert.equal(onAnyDisplay(rail, fixture.screen.getAllDisplays()), true);
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
    assert.equal(bubble.opacity, 1);
    assert.equal(onAnyDisplay(bubble, fixture.screen.getAllDisplays()), true);
    fixture.ipcMain.emit('edgeDock:dismiss', { sender: bubble.webContents });
    fixture.settings.edgeDockMode = 'autoHide';
    fixture.controller.sync();
    assertHidden();

    fixture.screen.displays.push({ id: 2, scaleFactor: 2, bounds: { x: 1200, y: 0, width: 3000, height: 900 }, workArea: { x: 1200, y: 0, width: 3000, height: 860 } });
    fixture.screen.emit('display-added');
    assertHidden();
    fixture.settings.edgeDockSide = 'left';
    fixture.screen.emit('display-metrics-changed');
    assertHidden();
  });
}

test('a hidden Windows rail stays in place', (t) => {
  const fixture = createFixture({ platform: 'win32', settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  assert.equal(rail.opacity, 0);
  assert.equal(onAnyDisplay(rail, fixture.screen.getAllDisplays()), true);
});

test('a display added past the parked surfaces moves them beyond it', (t) => {
  const fixture = createFixture({ platform: 'darwin', settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  assert.equal(bubble.opacity, 0);
  fixture.screen.displays.push({ id: 2, scaleFactor: 1, bounds: { x: 1200, y: 0, width: 3000, height: 900 }, workArea: { x: 1200, y: 0, width: 3000, height: 860 } });
  fixture.screen.emit('display-added');
  const displays = fixture.screen.getAllDisplays();
  assert.equal(onAnyDisplay(rail, displays), false);
  assert.equal(onAnyDisplay(bubble, displays), false, 'the hidden card has no cell to place, yet it moves too');
});

test('a free drop persists both axes, remains visible in auto-hide, and can snap back', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ settings: { edgeDockMode: 'autoHide' } });
  t.after(() => fixture.controller.stop());
  fixture.ipcMain.emit('edgeDock:click', { sender: fixture.windowFor('peek').webContents });
  const rail = fixture.windowFor('rail');
  fixture.screen.point = { x: 600, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30 });
  // Release before the next poll: the final cursor location is still saved.
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });
  assert.equal(rail.bounds.x, 580);
  assert.equal(rail.bounds.y, 270);
  assert.ok(fixture.settings.edgeDockFloatingX > 0);
  const floatingShape = sentPayload(rail, 'rail').shape.d;
  fixture.screen.point = { x: 0, y: 0 };
  advance(1000);
  assert.equal(rail.opacity, 1);
  assert.equal(sentPayload(rail, 'rail').always, true);
  fixture.controller.stop();
  fixture.controller.sync();
  for (const win of FakeBrowserWindow.instances.filter(win => !win.destroyed)) win.webContents.emit('did-finish-load');
  const restored = fixture.windowFor('rail');
  assert.equal(restored.bounds.x, 580);
  assert.equal(restored.bounds.y, 270);
  fixture.screen.point = { x: 1190, y: 400 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: restored.webContents }, { grabOffsetX: 20, grabOffsetY: 30 });
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: restored.webContents });
  assert.equal(fixture.settings.edgeDockFloatingX, null);
  assert.equal(restored.bounds.x, 1136);
  assert.notEqual(sentPayload(restored, 'rail').shape.d, floatingShape);
  assert.equal(sentPayload(restored, 'rail').always, false);
  fixture.screen.point = { x: 600, y: 0 };
  advance(1000);
  assert.equal(restored.opacity, 0);
});

test('floating cards choose the available side and fit a scaled narrow display', (t) => {
  const fixture = createFixture({ settings: { edgeDockFloatingX: 0.5, edgeDockCustomScale: 1.5, edgeDockSize: 'custom' },
    displays: [{ id: 1, bounds: { x: -800, y: 0, width: 800, height: 1200 }, workArea: { x: -800, y: 0, width: 800, height: 1160 } }] });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  const open = () => {
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 180 });
    assert.ok(paintedCardBounds(bubble).x >= -800);
    assert.ok(paintedCardBounds(bubble).x + paintedCardBounds(bubble).width <= 0);
  };
  open();
  assert.ok(sentPayload(bubble, 'bubble').cardWidth < 280);
  fixture.settings.edgeDockFloatingX = 0.1;
  fixture.controller.sync();
  open();
  assert.equal(sentPayload(bubble, 'bubble').side, 'left');
  assert.ok(paintedCardBounds(bubble).x > rail.bounds.x);
  fixture.settings.edgeDockFloatingX = 0.9;
  fixture.controller.sync();
  open();
  assert.equal(sentPayload(bubble, 'bubble').side, 'right');
  assert.ok(paintedCardBounds(bubble).x < rail.bounds.x);
});

test('Windows drag frames follow the native cursor between polls and reject stale or foreign frames', (t) => {
  const advance = mockDockClock(t);
  let down = true;
  const fixture = createFixture({ primaryButtonDown: () => down });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const emitFrame = (win, gestureId) => fixture.ipcMain.emit('edgeDock:dragFrame', { sender: win.webContents }, { gestureId });
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30, gestureId: 7 });
  const saved = rail.getBounds();
  advance(4);
  fixture.screen.point = { x: 700, y: 300 };
  emitFrame(rail, 6);
  emitFrame(fixture.windowFor('peek'), 7);
  assert.deepEqual(rail.getBounds(), saved);
  emitFrame(rail, 7);
  assert.equal(rail.bounds.x, 680, 'a frame moves the rail before the 16ms poll');
  advance(4);
  fixture.screen.point = { x: 500, y: 400 };
  emitFrame(rail, 7);
  assert.equal(rail.bounds.x, 480, 'high refresh displays are not limited to the poll rate');
  advance(100);
  down = false;
  fixture.screen.point = { x: 20, y: 500 };
  emitFrame(rail, 7);
  assert.equal(rail.bounds.x, 0);
  assert.equal(fixture.placements.length, 1, 'native release saves the final position');
  fixture.screen.point = { x: 900, y: 300 };
  emitFrame(rail, 7);
  assert.equal(rail.bounds.x, 0, 'queued frames cannot move a completed gesture');
  assert.equal(fixture.placements.length, 1);
});

test('Windows card switches follow renderer frames and reject stale motion ids', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'win32', prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const open = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };
  const emitFrame = (win, motionId) => fixture.ipcMain.emit('edgeDock:cardFrame', { sender: win.webContents }, { motionId });

  open(0, 'claude', 180);
  advance(160);
  open(2, 'cursor', 300);
  const start = card.webContents.messages.filter(message => message.channel === 'edgeDock:cardMotion').at(-1)?.payload;
  assert.equal(start.active, true);
  assert.equal(typeof start.motionId, 'number');
  const paintedAtStart = paintedCardBounds(card);
  t.mock.timers.tick(8);
  emitFrame(card, start.motionId - 1);
  emitFrame(rail, start.motionId);
  assert.deepEqual(paintedCardBounds(card), paintedAtStart, 'stale or foreign renderer frames do nothing');
  t.mock.timers.tick(8);
  assert.notDeepEqual(paintedCardBounds(card), paintedAtStart, 'the fallback starts before the first renderer frame');
  emitFrame(card, start.motionId);
  const paintedByRenderer = paintedCardBounds(card);
  assert.notDeepEqual(paintedByRenderer, paintedAtStart, 'a renderer frame also advances the spring');
  t.mock.timers.tick(32);
  assert.deepEqual(paintedCardBounds(card), paintedByRenderer, 'the fallback timer does not double-paint while frames arrive');
  advance(80);
  assert.notDeepEqual(paintedCardBounds(card), paintedByRenderer, 'the timer resumes only after renderer frames stop');

  advance(720);
  const stop = card.webContents.messages.filter(message => message.channel === 'edgeDock:cardMotion').at(-1)?.payload;
  assert.deepEqual(stop, { motionId: start.motionId, active: false });
  const settled = paintedCardBounds(card);
  t.mock.timers.tick(8);
  emitFrame(card, start.motionId);
  assert.deepEqual(paintedCardBounds(card), settled, 'frames queued after completion cannot restart the spring');
});

test('sidebar history transitions animate while settled history size updates stay direct', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'win32', prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const layout = sentPayload(rail, 'rail').cellLayout;
  fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[0] + layout.heights[0] / 2 };
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
  const resize = (height, historyExpanded = false, historyAnimating = false) => {
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'claude', height, historyExpanded, historyAnimating });
  };
  const isAnimating = () => card.webContents.messages.filter(message => message.channel === 'edgeDock:cardMotion').at(-1)?.payload.active;

  resize(180);
  advance(720);
  resize(310, true);
  assert.equal(isAnimating(), true, 'opening history starts the spring');
  advance(720);
  resize(325, true);
  assert.equal(isAnimating(), false, 'live data can resize an already expanded card directly');
  assert.equal(paintedCardBounds(card).height, 325);
  resize(340, true, true);
  assert.equal(isAnimating(), true, 'switching between two histories uses the spring');
  advance(720);
  resize(180);
  assert.equal(isAnimating(), true, 'folding history starts the spring');
});

test('Windows card retargets do not restart the frame fallback grace period', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'win32', prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const open = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };

  open(0, 'claude', 180);
  advance(160);
  open(2, 'cursor', 300);
  const first = card.webContents.messages.filter(message => message.channel === 'edgeDock:cardMotion').at(-1)?.payload;
  t.mock.timers.tick(16);
  fixture.ipcMain.emit('edgeDock:cardFrame', { sender: card.webContents }, { motionId: first.motionId });
  t.mock.timers.tick(32);

  open(0, 'claude', 180);
  const retargeted = paintedCardBounds(card);
  t.mock.timers.tick(16);
  assert.deepEqual(paintedCardBounds(card), retargeted, 'the grace period still runs from the last renderer frame');
  t.mock.timers.tick(16);
  assert.notDeepEqual(paintedCardBounds(card), retargeted, 'fallback resumes without waiting another full grace period after retargeting');
});

test('native release finishes a held drag at its final location and acknowledges its gesture', (t) => {
  const advance = mockDockClock(t);
  let down = true;
  const fixture = createFixture({ primaryButtonDown: () => down });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.screen.point = { x: 700, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30, gestureId: 7 });
  advance(100);
  assert.equal(rail.bounds.x, 680);
  assert.equal(fixture.placements.length, 0);
  fixture.screen.point = { x: 500, y: 400 };
  advance(32);
  assert.equal(rail.bounds.x, 480);
  fixture.screen.point = { x: 20, y: 500 };
  down = false;
  advance(32);
  assert.equal(rail.bounds.x, 0);
  assert.equal(fixture.placements.at(-1).floatingX, null);
  assert.equal(rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:dragEnded').at(-1).payload.gestureId, 7);
});

for (const release of ['pointerup', 'unpressed move', 'native poll']) {
  test(`macOS rail ignores cursor movement after release detected by ${release}`, (t) => {
    const advance = mockDockClock(t);
    let down = true;
    const fixture = createFixture({ platform: 'darwin', primaryButtonDown: () => down });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const sender = { sender: rail.webContents };
    fixture.screen.point = { x: 600, y: 300 };
    fixture.ipcMain.emit('edgeDock:dragStart', sender, { grabOffsetX: 20, grabOffsetY: 30, gestureId: 7 });
    advance(32);
    assert.equal(rail.bounds.x, 580);
    assert.equal(rail.bounds.y, 270);

    down = false;
    fixture.screen.point = { x: 20, y: 500 };
    if (release === 'pointerup') {
      // Chromium recorded the release before the cursor moved to the edge.
      fixture.ipcMain.emit('edgeDock:dragEnd', sender, { gestureId: 7, releasePoint: { x: 615, y: 310 } });
    } else if (release === 'unpressed move') {
      fixture.ipcMain.emit('edgeDock:dragEnd', sender, { gestureId: 7 });
    }
    const expected = release === 'pointerup' ? { x: 595, y: 280 } : { x: 580, y: 270 };
    advance(32);
    assert.deepEqual({ x: rail.bounds.x, y: rail.bounds.y }, expected, 'no jump during the release grace period');
    fixture.screen.point = { x: 1190, y: 600 };
    advance(96);
    assert.deepEqual({ x: rail.bounds.x, y: rail.bounds.y }, expected);
    assert.equal(fixture.placements.length, 1);
    assert.equal(rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:dragEnded').at(-1).payload.gestureId, 7);
  });
}

test('macOS native release waits for an in-flight drop on another display', (t) => {
  const advance = mockDockClock(t);
  let down = true;
  const fixture = createFixture({
    platform: 'darwin',
    primaryButtonDown: () => down,
    displays: [0, 1200].map((x, index) => ({
      id: index + 1, bounds: { x, y: 0, width: 1200, height: 900 }, workArea: { x, y: 0, width: 1200, height: 860 }
    }))
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const sender = { sender: rail.webContents };
  fixture.screen.point = { x: 600, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', sender, { grabOffsetX: 20, grabOffsetY: 30, gestureId: 7 });
  advance(96);
  assert.equal(rail.bounds.x, 580);

  down = false;
  fixture.screen.point = { x: 1190, y: 550 };
  advance(16);
  assert.equal(rail.bounds.x, 580, 'the native release freezes live cursor tracking');
  fixture.ipcMain.emit('edgeDock:dragEnd', sender, { gestureId: 7 });
  assert.equal(fixture.placements.length, 0, 'the matching pointerup can still arrive');
  fixture.ipcMain.emit('edgeDock:dragEnd', sender, { gestureId: 7, releasePoint: { x: 1640, y: 400 } });
  advance(64);
  assert.equal(rail.bounds.x, 1620);
  assert.equal(rail.bounds.y, 370);
  assert.equal(fixture.placements.length, 1);
  assert.equal(fixture.placements[0].displayId, '2');
});

test('macOS snaps to the same rail position when pointerup reports a fractional coordinate', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'darwin', primaryButtonDown: () => true, settings: { edgeDockFloatingX: 0.5 } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const sender = { sender: rail.webContents };
  fixture.ipcMain.emit('edgeDock:dragStart', sender, { grabOffsetX: 20, grabOffsetY: 30, gestureId: 7 });
  fixture.screen.point = { x: 1190, y: 300 };
  advance(96);
  const attached = rail.getBounds();
  assert.equal(attached.x, 1136);
  assert.equal(attached.y, 270);

  fixture.ipcMain.emit('edgeDock:dragEnd', sender, { gestureId: 7, releasePoint: { x: 1190, y: 300.5 } });
  assert.deepEqual(rail.getBounds(), attached);
  assert.equal(fixture.placements.length, 1);
  assert.equal(fixture.placements[0].floatingX, null);
});

test('detaching morphs the shared silhouette over several frames without rebuilding rail content', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  // Past the launch unfurl, so the rail stands at its attached silhouette.
  fixture.paintRail();
  advance(650);
  const rail = fixture.windowFor('rail');
  const attached = sentPayload(rail, 'rail').shape.d;
  const before = rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:render').length;
  fixture.screen.point = { x: 600, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30 });
  advance(32);
  const frames = () => rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:shapeFrame');
  assert.ok(frames().length > 0);
  const intermediate = frames().at(-1).payload.shape.d;
  assert.notEqual(intermediate, attached);
  advance(200);
  const final = sentPayload(rail, 'rail').shape.d;
  assert.notEqual(final, intermediate);
  assert.ok(frames().length >= 5);
  const renders = rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:render').length - before;
  assert.ok(renders <= 3, `${renders} content renders for the whole morph`);
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });
  fixture.screen.point = { x: 1190, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30 });
  advance(32);
  assert.ok(rail.bounds.x > 580 && rail.bounds.x < 1136, 'snap moves through intermediate positions');
  advance(200);
  assert.equal(rail.bounds.x, 1136);
  assert.equal(sentPayload(rail, 'rail').shape.d, attached);
});

test('a quick drop on another display keeps animating after release', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ displays: dualDisplays(), prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  fixture.paintRail();
  advance(650);
  const rail = fixture.windowFor('rail');

  fixture.screen.point = { x: -450, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30 });
  advance(16);
  fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents });

  const releaseX = rail.bounds.x;
  advance(64);
  const intermediateX = rail.bounds.x;
  advance(200);
  assert.ok(releaseX > intermediateX && intermediateX > rail.bounds.x, 'the rail moves through intermediate positions after release');
  assert.equal(fixture.settings.edgeDockDisplayId, '2');
});

test('stopping a morph cancels its native window updates', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false });
  const rail = fixture.windowFor('rail');
  fixture.screen.point = { x: 600, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetY: 30 });
  advance(32);
  fixture.controller.stop();
  const messages = rail.webContents.messages.length;
  advance(300);
  assert.equal(rail.webContents.messages.length, messages);
});

for (const initialButtonState of [null, true]) {
  test(`capture loss with unreadable native state cancels an outside-work-area drag (${initialButtonState})`, (t) => {
    const advance = mockDockClock(t);
    let down = initialButtonState;
    const fixture = createFixture({ primaryButtonDown: () => down });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const savedBounds = { ...rail.bounds };
    fixture.screen.point = { x: 600, y: 300 };
    fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30, gestureId: 9 });
    advance(100);
    assert.equal(rail.bounds.x, 580);
    // A menu-bar release produces no further renderer pointerup/pointermove.
    fixture.screen.point = { x: 600, y: -20 };
    advance(32);
    assert.ok(fixture.screen.point.y < rail.bounds.y, 'work-area clamping leaves the cursor outside the rail');
    fixture.ipcMain.emit('edgeDock:dragCaptureLost', { sender: rail.webContents }, { gestureId: 8 });
    advance(32);
    assert.equal(rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:dragEnded').length, 0, 'stale capture loss cannot cancel a newer drag');
    fixture.ipcMain.emit('edgeDock:dragCaptureLost', { sender: rail.webContents }, { gestureId: 9 });
    if (down === true) {
      advance(32);
      assert.equal(rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:dragEnded').length, 0, 'known held button continues despite capture loss');
      down = null;
    }
    advance(32);
    assert.deepEqual(rail.bounds, savedBounds, 'cancel restores the last saved placement');
    assert.equal(fixture.placements.length, 0, 'unknown release must not commit a new placement');
    assert.deepEqual(rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:dragEnded').at(-1)?.payload, { gestureId: 9, cancelled: true });
    fixture.screen.point = { x: 300, y: 600 };
    advance(1000);
    assert.deepEqual(rail.bounds, savedBounds, 'the rail no longer follows the cursor without renderer events');
  });
}

test('cancelling mid-morph restores the renderer shape even when it matches the cached pre-drag payload', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false, primaryButtonDown: () => null });
  t.after(() => fixture.controller.stop());
  fixture.paintRail();
  advance(650);
  const rail = fixture.windowFor('rail');
  const attached = sentPayload(rail, 'rail').shape.d;
  const paintedShape = () => rail.webContents.messages.filter(entry => ['edgeDock:render', 'edgeDock:shapeFrame'].includes(entry.channel)).at(-1).payload.shape.d;
  fixture.screen.point = { x: 600, y: 300 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 20, grabOffsetY: 30, gestureId: 10 });
  advance(64);
  assert.notEqual(paintedShape(), attached, 'the renderer received an intermediate frame');
  fixture.ipcMain.emit('edgeDock:dragCaptureLost', { sender: rail.webContents }, { gestureId: 10 });
  assert.equal(paintedShape(), attached, 'cancellation must deliver the restored shape, not retain the last frame');
  advance(300);
  assert.equal(paintedShape(), attached, 'a stopped morph cannot repaint an intermediate shape later');
});

for (const railX of [350, 800]) {
  test(`floating refresh preserves the bottom-centred design beside an open last-cell card (x=${railX})`, (t) => {
    const advance = mockDockClock(t);
    const fixture = createFixture({
      canRefreshLimits: () => true,
      settings: { edgeDockFloatingX: (railX - 8) / 1120 },
      displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 800 }, workArea: { x: 0, y: 0, width: 1200, height: 800 } }]
    });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const bubble = fixture.windowFor('bubble');
    const refresh = fixture.windowFor('peek');
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 211 };
    advance(100);
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 2 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'cursor', height: 180 });
    fixture.paintPeek();
    assert.equal(refresh.ignoreMouse, false, 'refresh is actually shown');
    assert.equal(bubble.opacity, 1, 'the last-cell card is actually shown');
    assert.equal(refresh.bounds.x + refresh.bounds.width / 2, rail.bounds.x + rail.bounds.width / 2);
    assert.equal(refresh.bounds.y, rail.bounds.y + rail.bounds.height - Math.round(EDGE_DOCK_METRICS.shoulder * 0.7) + EDGE_DOCK_METRICS.refreshGap);
    assert.ok(refresh.bounds.x + refresh.bounds.width <= paintedCardBounds(bubble).x || paintedCardBounds(bubble).x + paintedCardBounds(bubble).width <= refresh.bounds.x, 'bottom refresh and the side-opening card cannot overlap');
  });
}

for (const buttonState of [true, false, null]) {
  test(`renderer pointercancel defers placement to native button state (${buttonState})`, (t) => {
    const advance = mockDockClock(t);
    let down = true;
    const fixture = createFixture({ primaryButtonDown: () => down });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const saved = { ...rail.bounds };
    const handlers = new Map();
    const node = { addEventListener: (name, fn) => handlers.set(name, fn), setPointerCapture() {}, classList: { add() {}, remove() {} } };
    const dock = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../src/electron/renderer/edgeDock/dock.js'), 'utf8');
    const source = dock.slice(dock.indexOf('let gesture = null;'), dock.indexOf('function indexFromTarget('));
    const emit = (channel, payload) => fixture.ipcMain.emit(channel, { sender: rail.webContents }, payload);
    let acknowledge;
    Function('bridge', 'railNode', 'indexFromTarget', 'DRAG_THRESHOLD_PX', 'state', `${source}; bindRailGestures(railNode);`)(
      {
        dragStart: (grabOffsetY, grabOffsetX, gestureId) => emit('edgeDock:dragStart', { grabOffsetY, grabOffsetX, gestureId }),
        dragEnd: (gestureId, releasePoint) => emit('edgeDock:dragEnd', { gestureId, releasePoint }),
        dragCaptureLost: (gestureId) => emit('edgeDock:dragCaptureLost', { gestureId }),
        onDragEnded: (fn) => { acknowledge = fn; }
      }, node, () => 0, 5, { payload: { platform: 'darwin' } });
    const event = { button: 0, buttons: 1, pointerId: 1, screenX: rail.bounds.x + 20, screenY: rail.bounds.y + 30, clientX: 20, clientY: 30 };
    handlers.get('pointerdown')(event);
    fixture.screen.point = { x: 600, y: 300 };
    handlers.get('pointermove')({ ...event, screenX: 600, screenY: 300 });
    advance(100);
    assert.notDeepEqual(rail.bounds, saved);
    down = buttonState;
    handlers.get('pointercancel')({ ...event, type: 'pointercancel' });
    handlers.get('lostpointercapture')({ ...event, type: 'lostpointercapture' });
    assert.equal(fixture.placements.length, 0, 'cancellation itself cannot commit a placement');
    if (down === true) {
      advance(100);
      assert.equal(fixture.placements.length, 0, 'a held native button continues tracking');
      fixture.screen.point = { x: 700, y: 400 };
      down = false;
    }
    advance(100);
    const ended = rail.webContents.messages.filter(entry => entry.channel === 'edgeDock:dragEnded').at(-1)?.payload;
    assert.ok(ended, 'main acknowledges completion without further renderer input');
    acknowledge(ended);
    if (buttonState === null) {
      assert.deepEqual(rail.bounds, saved, 'unreadable native state restores persisted placement');
      assert.equal(fixture.placements.length, 0);
      assert.equal(ended.cancelled, true);
    } else {
      assert.equal(fixture.placements.length, 1, 'only confirmed native release saves once');
      assert.equal(rail.bounds.x, buttonState === true ? 680 : 580);
    }
    handlers.get('pointerup')({ ...event, type: 'pointerup' });
    assert.equal(fixture.placements.length, buttonState === null ? 0 : 1, 'acknowledged gesture cannot save again');
  });
}

for (const direction of ['detach', 'redock']) {
  test(`refresh waits for ${direction} morph completion before returning below the rail`, (t) => {
    const advance = mockDockClock(t);
    const fixture = createFixture({
      canRefreshLimits: () => true,
      prefersReducedMotion: () => false,
      primaryButtonDown: () => true,
      settings: { edgeDockFloatingX: direction === 'redock' ? 0.5 : null }
    });
    t.after(() => fixture.controller.stop());
    fixture.paintRail();
    advance(650);
    const rail = fixture.windowFor('rail');
    const refresh = fixture.windowFor('peek');
    fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 60 };
    advance(120);
    fixture.paintPeek();
    advance(160);
    assert.equal(refresh.ignoreMouse, false);
    assert.equal(refresh.opacity, 1, 'start with a fully painted refresh so its fade-out is exercised');
    fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 32, grabOffsetY: 60, gestureId: 11 });
    fixture.screen.point = { x: direction === 'redock' ? 1190 : 600, y: 300 };
    advance(32);
    fixture.ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents }, { gestureId: 11 });
    advance(32);
    fixture.paintPeek();
    assert.equal(refresh.ignoreMouse, true, 'refresh cannot appear at the destination while the rail is still moving');
    assert.equal(refresh.opacity, 0, 'refresh is fully hidden during the morph');
    advance(220);
    fixture.paintPeek();
    advance(160);
    assert.equal(refresh.ignoreMouse, false, 'hovered refresh returns after the morph');
    assert.equal(refresh.opacity, 1);
    assert.equal(refresh.bounds.x + refresh.bounds.width / 2, rail.bounds.x + rail.bounds.width / 2);
    assert.equal(refresh.bounds.y, rail.bounds.y + rail.bounds.height - Math.round(EDGE_DOCK_METRICS.shoulder * 0.7) + EDGE_DOCK_METRICS.refreshGap);
  });
}

for (const scale of [0.85, 1, 1.25]) {
  test(`macOS floating rail only captures its painted capsule at scale ${scale}`, (t) => {
    const advance = mockDockClock(t);
    const fixture = createFixture({ platform: 'darwin', settings: { edgeDockFloatingX: 0.5, edgeDockSize: 'custom', edgeDockCustomScale: scale } });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    const m = scaledEdgeDockMetrics(scale);
    const at = (x, y, sender = rail.webContents) => {
      fixture.screen.point = { x: rail.bounds.x + x, y: rail.bounds.y + y };
      fixture.ipcMain.emit('edgeDock:pointer', { sender });
    };
    assert.equal(rail.ignoreMouse, true, 'a visible floating window initially leaves background input alone');
    assert.equal(rail.forwardMouse, true, 'forward moves so entering the capsule can capture without waiting for a poll');
    const transparent = [
      [rail.bounds.width / 2, m.shoulder / 2],
      [rail.bounds.width / 2, rail.bounds.height - m.shoulder / 2],
      [2, m.shoulder + 2], [rail.bounds.width - 2, m.shoulder + 2],
      [2, rail.bounds.height - m.shoulder - 2], [rail.bounds.width - 2, rail.bounds.height - m.shoulder - 2]
    ];
    for (const [x, y] of transparent) {
      at(rail.bounds.width / 2, rail.bounds.height / 2);
      assert.equal(rail.ignoreMouse, false, 'the visible body takes input');
      at(x, y);
      assert.equal(rail.ignoreMouse, true, `transparent point ${x},${y} passes clicks and wheel through`);
      assert.equal(rail.forwardMouse, true);
    }
    at(rail.bounds.width / 2, rail.bounds.height / 2, fixture.windowFor('bubble').webContents);
    assert.equal(rail.ignoreMouse, true, 'another surface cannot capture the rail');
    advance(100);
    assert.equal(rail.ignoreMouse, false, 'the existing cursor poll also recovers capture');
    fixture.controller.sync();
    assert.equal(rail.ignoreMouse, false, 'ordinary settings/render sync preserves painted input');
    at(rail.bounds.width / 2, m.shoulder / 2);
    fixture.controller.sync();
    assert.equal(rail.ignoreMouse, true, 'ordinary settings/render sync cannot recapture transparent input');
  });
}

test('macOS floating capture stays active through a drag and resumes silhouette hit testing after cancellation', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'darwin', primaryButtonDown: () => null, settings: { edgeDockFloatingX: 0.5 } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 60 };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: rail.webContents });
  assert.equal(rail.ignoreMouse, false);
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 32, grabOffsetY: 60, gestureId: 31 });
  fixture.screen.point = { x: 650, y: -20 };
  advance(32);
  fixture.ipcMain.emit('edgeDock:pointer', { sender: rail.webContents });
  assert.equal(rail.ignoreMouse, false, 'drag capture survives a pointer outside the painted rail');
  fixture.ipcMain.emit('edgeDock:dragCaptureLost', { sender: rail.webContents }, { gestureId: 31 });
  assert.equal(fixture.placements.length, 0);
  assert.equal(rail.ignoreMouse, true, 'cancelled drag restores click-through at the saved capsule');
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 60 };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: rail.webContents });
  assert.equal(rail.ignoreMouse, false, 'the restored capsule can be clicked again');
});

test('macOS floating rail retains a held press before the renderer crosses its drag threshold', (t) => {
  let down = false;
  const fixture = createFixture({ platform: 'darwin', primaryButtonDown: () => down, settings: { edgeDockFloatingX: 0.5 } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const report = (x) => {
    fixture.screen.point = { x: rail.bounds.x + x, y: rail.bounds.y + 60 };
    fixture.ipcMain.emit('edgeDock:pointer', { sender: rail.webContents });
  };
  report(2);
  assert.equal(rail.ignoreMouse, false);
  down = true;
  report(-2);
  assert.equal(rail.ignoreMouse, false, 'a 4px move outside the outline must not lose the press before dragStart');
  down = false;
  report(-2);
  assert.equal(rail.ignoreMouse, true, 'release outside returns control to the background');
});


for (const platform of ['darwin', 'win32']) for (const side of ['left', 'right']) {
  test(`detail card uses the platform canvas without delaying content (${platform}, ${side})`, (t) => {
    const advance = mockDockClock(t);
    const fixture = createFixture({ platform, nativeGlass: true, prefersReducedMotion: () => false, settings: { edgeDockSide: side } });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
    const open = (cellIndex, cellId, height) => {
      const layout = sentPayload(rail, 'rail').cellLayout;
      fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
      fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
      fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
    };
    // A deferred document can inherit an opaque background from Chromium.
    card.backgroundColor = '#121212';
    open(0, 'claude', 180);
    advance(160);
    const from = paintedCardBounds(card);
    const host = card.getBounds();
    const work = fixture.screen.getPrimaryDisplay().workArea;
    assert.deepEqual(host, platform === 'win32' ? { ...from, y: work.y, height: work.height } : from);
    const shapeCount = card.shapeCalls.length;
    const opacity = card.opacity;
    open(2, 'cursor', 300);
    assert.deepEqual(paintedCardBounds(card), from, 'switch starts at the painted position, not the destination');
    assert.equal(sentPayload(card, 'bubble').cell.id, 'cursor', 'new content is acknowledged immediately');
    assert.deepEqual(sentPayload(card, 'bubble').placed, { cellId: 'cursor', height: 300 });
    const renders = card.webContents.messages.filter(m => m.channel === 'edgeDock:render').length;
    advance(48);
    const middle = paintedCardBounds(card);
    const contentTarget = card.webContents.messages.at(-1).payload.shape.contentTarget;
    assert.equal(contentTarget.height, 300, 'the content keeps its natural destination height while the outline resizes');
    const destinationY = card.getBounds().y + contentTarget.y;
    advance(16);
    const nextTarget = card.webContents.messages.at(-1).payload.shape.contentTarget;
    assert.equal(nextTarget.height, contentTarget.height, 'outline frames retain the natural content height');
    assert.equal(card.getBounds().y + nextTarget.y, destinationY, 'the destination is relative to the moving window origin');
    const retargetFrom = paintedCardBounds(card);
    assert.ok(middle.height > from.height && middle.height < 300);
    assert.notEqual(middle.y, from.y);
    assert.deepEqual(card.getBounds(), platform === 'win32' ? host : paintedCardBounds(card));
    if (platform === 'win32') {
      assert.deepEqual(card.shapeCalls.slice(shapeCount), [[]], 'clear the native clip just once');
      assert.equal(card.backgroundColor, '#00000000', 'the full-height window stays transparent outside the moving card');
      assert.equal(card.ignoreMouse, true, 'the unshaped canvas passes clicks through');
    }
    assert.equal(card.opacity, opacity, 'no fade-out or hidden interval');
    assert.equal(card.webContents.messages.filter(m => m.channel === 'edgeDock:render').length, renders, 'animation does not rebuild content');
    assert.ok(card.webContents.messages.some(m => m.channel === 'edgeDock:shapeFrame'));
    const masks = fixture.maskWindows.length;
    open(1, 'codex', 220);
    assert.deepEqual(paintedCardBounds(card), retargetFrom, 'rapid switch retargets from the current frame');
    advance(720);
    const final = paintedCardBounds(card);
    assert.equal(final.height, 220);
    assert.equal(sentPayload(card, 'bubble').cell.id, 'codex');
    if (platform === 'darwin') assert.ok(fixture.maskWindows.length > masks, 'native material follows the animated silhouette');
    assert.deepEqual(card.getBounds(), platform === 'win32' ? host : final);
    if (platform === 'win32') {
      assert.equal(card.shapeCalls.length, shapeCount + 2, 'retarget without restoring the intermediate clip');
      assert.ok(card.region.length);
      assert.equal(card.ignoreMouse, false);
      assert.equal(FakeBrowserWindow.atPoint({ x: final.x + 35, y: final.y + 20 }), card);
      assert.notEqual(FakeBrowserWindow.atPoint({ x: final.x + 35, y: final.y - 5 }), card);
    }
    const frames = card.webContents.messages.filter(m => m.channel === 'edgeDock:shapeFrame').length;
    fixture.screen.point = { x: final.x + 20, y: final.y + 20 };
    advance(160);
    assert.equal(card.webContents.messages.filter(m => m.channel === 'edgeDock:shapeFrame').length, frames, 'animation stops at its destination');
  });
}

for (const side of ['left', 'right']) {
  test(`distant short cards and rapid reversals animate continuously (${side})`, (t) => {
    const advance = mockDockClock(t);
    const fixture = createFixture({ prefersReducedMotion: () => false, settings: { edgeDockSide: side } });
    t.after(() => fixture.controller.stop());
    fixture.controller.setCells(Array.from({ length: 8 }, (_, index) => ({ id: `short-${index}`, kind: 'provider' })));
    const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
    const open = (cellIndex) => {
      const layout = sentPayload(rail, 'rail').cellLayout;
      fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
      fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
      fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: `short-${cellIndex}`, height: 160 });
    };
    const advanceCardFrames = (ms) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 16) {
        t.mock.timers.tick(Math.min(16, ms - elapsed));
        const motion = card.webContents.messages.filter(message => message.channel === 'edgeDock:cardMotion').at(-1)?.payload;
        if (motion?.active) fixture.ipcMain.emit('edgeDock:cardFrame', { sender: card.webContents }, { motionId: motion.motionId });
      }
    };
    open(0);
    advance(160);
    const host = card.getBounds();
    for (const next of [7, 0, 5, 2, 7]) {
      const previous = paintedCardBounds(card);
      open(next);
      assert.deepEqual(paintedCardBounds(card), previous, 'every selection starts at the current painted position');
      const targetY = card.getBounds().y + sentPayload(card, 'bubble').shape.contentTarget.y;
      advanceCardFrames(48);
      assert.notEqual(paintedCardBounds(card).y, previous.y, 'distant cards also move instead of jumping');
      advance(720);
      assert.equal(paintedCardBounds(card).y, targetY);
      assert.deepEqual(card.getBounds(), host);
    }
    open(0);advance(32);
    const moving = paintedCardBounds(card);
    open(7);
    assert.deepEqual(paintedCardBounds(card), moving, 'rapid reversal retains position continuity');
    advance(720);
    assert.deepEqual(card.getBounds(), host, 'the Windows host remains fixed after a reversal');
  });
}

test('reopening a dismissed card starts a new reveal without moving from the old card', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const open = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2,
      y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    const reveal = sentPayload(card, 'bubble').reveal;
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
    assert.equal(sentPayload(card, 'bubble').reveal, reveal, 'placement acknowledgement retains the opening identity');
    return reveal;
  };
  const first = open(0, 'claude', 180);
  advance(160);
  assert.equal(open(1, 'codex', 220), first, 'continuous switches keep their crossfade');
  advance(720);
  fixture.screen.point = { x: 600, y: 800 };
  fixture.ipcMain.emit('edgeDock:dismiss', { sender: card.webContents });
  advance(200);
  assert.equal(card.opacity, 0);
  const oldBounds = paintedCardBounds(card);
  assert.notEqual(open(2, 'cursor', 300), first, 'a transparent native window is still a new opening');
  const reopened = paintedCardBounds(card);
  assert.notEqual(reopened.y, oldBounds.y);
  assert.equal(reopened.height, 300, 'new geometry is placed directly before fading in');
});

test('an opening card stays transparent until the page reports its placed reading painted', (t) => {
  const fixture = createFixture({ paintBubble: false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const painted = payload => fixture.ipcMain.emit('edgeDock:bubblePainted', { sender: card.webContents }, payload);
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 1 });
  const { reveal } = sentPayload(card, 'bubble');
  painted({ reveal, cellId: 'codex' });
  assert.equal(card.opacity, 0, 'a report before placement is ignored');
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'codex', height: 220 });
  assert.equal(sentPayload(card, 'bubble').placed.cellId, 'codex');
  assert.equal(card.opacity, 0, 'placement alone does not present the previous frame');
  painted({ reveal: reveal - 1, cellId: 'codex' });
  painted({ reveal, cellId: 'claude' });
  fixture.ipcMain.emit('edgeDock:bubblePainted', { sender: rail.webContents }, { reveal, cellId: 'codex' });
  assert.equal(card.opacity, 0, 'stale, mismatched or foreign reports are ignored');
  painted({ reveal, cellId: 'codex' });
  assert.equal(card.opacity, 1);
});

test('a reveal during the dismissal fade starts from a transparent window', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const hover = (cellIndex) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2,
      y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
  };
  hover(0);
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'claude', height: 180 });
  advance(400);
  assert.equal(card.opacity, 1);
  fixture.screen.point = { x: 600, y: 800 };
  fixture.ipcMain.emit('edgeDock:dismiss', { sender: card.webContents });
  advance(32);
  assert.ok(card.opacity > 0 && card.opacity < 1, 'the dismissal is still fading out');
  hover(1);
  assert.equal(card.opacity, 0, 'the previous reading is not moved while still visible');
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'codex', height: 260 });
  advance(400);
  assert.equal(card.opacity, 1);
});

test('detail card motion stops on dismissal and reduced motion switches directly', (t) => {
  const advance = mockDockClock(t);
  let reduced = false;
  const fixture = createFixture({ prefersReducedMotion: () => reduced });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const open = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };
  open(0, 'claude', 180);
  advance(160);
  open(2, 'cursor', 300);
  advance(32);
  fixture.screen.point = { x: 600, y: 800 };
  fixture.ipcMain.emit('edgeDock:dismiss', { sender: card.webContents });
  const dismissed = paintedCardBounds(card);
  advance(160);
  assert.deepEqual(paintedCardBounds(card), dismissed, 'dismissal cancels native movement');
  reduced = true;
  open(0, 'claude', 180);
  advance(160);
  const frames = card.webContents.messages.filter(m => m.channel === 'edgeDock:shapeFrame').length;
  open(2, 'cursor', 300);
  assert.equal(paintedCardBounds(card).height, 300);
  advance(160);
  assert.equal(card.webContents.messages.filter(m => m.channel === 'edgeDock:shapeFrame').length, frames);
});

// A card opened on one cell of a rail on `side`, then moved from cell to cell.
function cardFixture(t, side, options = {}) {
  mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false, ...options, settings: { edgeDockSide: side, edgeDockOffset: 0.5 } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const across = side === 'top' || side === 'bottom';
  const open = (cellIndex, cellId, height) => {
    const { tops, heights } = sentPayload(rail, 'rail').cellLayout;
    const along = tops[cellIndex] + heights[cellIndex] / 2;
    fixture.screen.point = across ? { x: rail.bounds.x + along, y: rail.bounds.y + rail.bounds.height / 2 }
      : { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + along };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };
  const moving = () => card.webContents.messages.filter(({ channel }) => channel === 'edgeDock:cardMotion').at(-1)?.payload;
  const frames = (ms) => {
    const seen = [];
    for (let elapsed = 0; elapsed < ms; elapsed += 16) {
      t.mock.timers.tick(16);
      if (moving()?.active) fixture.ipcMain.emit('edgeDock:cardFrame', { sender: card.webContents }, { motionId: moving().motionId });
      seen.push({ ...paintedCardBounds(card), active: moving()?.active === true });
    }
    return seen;
  };
  open(0, 'claude', 180);
  frames(800);
  return { fixture, card, open, frames, moving };
}

for (const side of ['top', 'bottom']) {
  test(`a card beside a ${side} rail is there in 240ms without a bounce`, (t) => {
    const { card, open, frames } = cardFixture(t, side);
    const start = paintedCardBounds(card);
    open(2, 'cursor', 300);
    const seen = frames(400);
    const end = paintedCardBounds(card);
    assert.ok(end.x > start.x + 40 && end.height === start.height + 120, 'it has somewhere to go');
    for (const key of ['x', 'height']) for (const [index, frame] of seen.entries()) {
      const before = index ? seen[index - 1][key] : start[key];
      assert.ok(frame[key] >= before && frame[key] <= end[key], `${key} ${frame[key]} after ${before} on the way to ${end[key]}`);
    }
    const nearly = seen.findIndex(({ x }) => end.x - x <= (end.x - start.x) * 0.05);
    assert.ok(nearly * 16 <= 192, `within a twentieth after ${nearly * 16}ms`);
    assert.equal(seen[Math.ceil(240 / 16)].active, false);
    // Its near side stays on the rail whatever its height.
    const near = ({ y, height }) => (side === 'top' ? y : y + height);
    for (const frame of seen) assert.ok(Math.abs(near(frame) - near(start)) <= 1, `${near(frame)} instead of ${near(start)}`);
  });

  test(`turning back beside a ${side} rail goes on from where the card is, at its speed`, (t) => {
    const { card, open, frames } = cardFixture(t, side);
    const home = paintedCardBounds(card);
    open(2, 'cursor', 300);
    const [, , before, at] = frames(64);
    open(0, 'claude', 180);
    assert.deepEqual([paintedCardBounds(card).x, paintedCardBounds(card).height], [at.x, at.height]);
    const [next] = frames(16);
    assert.ok(next.x > at.x && next.x - at.x <= at.x - before.x, 'it slows down first');
    frames(300);
    assert.deepEqual(paintedCardBounds(card), home);
  });

  test(`scrubbing the cells of a ${side} rail ends on the last one`, (t) => {
    const names = Array.from({ length: 10 }, (_, index) => `p${index}`);
    const { card, open, frames, moving } = cardFixture(t, side, { cells: names.map((id) => ({ id, kind: 'provider', label: id, remainingPercent: 50 })) });
    open(0, 'p0', 180);
    frames(800);
    const home = paintedCardBounds(card);
    for (const index of [1, 2, 3, 4, 5, 6, 7, 8, 9, 8]) {
      open(index, names[index], 180 + (index % 3) * 60);
      frames(32);
    }
    frames(256);
    assert.equal(moving().active, false);
    const payload = sentPayload(card, 'bubble');
    assert.deepEqual([payload.cell.id, payload.cellIndex, paintedCardBounds(card).height], ['p8', 8, home.height + 120]);
    const settledFrames = card.webContents.messages.length;
    frames(500);
    assert.equal(card.webContents.messages.length, settledFrames);
  });

  test(`with reduced motion a card beside a ${side} rail is simply there`, (t) => {
    const { card, open, frames } = cardFixture(t, side, { prefersReducedMotion: () => true });
    const { height } = paintedCardBounds(card);
    open(2, 'cursor', 300);
    const placed = paintedCardBounds(card);
    assert.equal(placed.height, height + 120);
    for (const { active, ...bounds } of frames(300)) assert.deepEqual([active, bounds], [false, placed]);
  });
}

test('a card beside a left or right rail moves on its own spring as before', (t) => {
  const { CARD_MOVE_MS, CARD_SPRING, advanceCardFrame } = require('../../src/electron/cardSpring');
  assert.deepEqual([CARD_MOVE_MS, { ...CARD_SPRING }], [650, { response: 0.5, damping: 0.86 }]);
  const { card, open, frames } = cardFixture(t, 'right');
  open(2, 'cursor', 300);
  const motion = { keys: ['height'], from: { height: 180 }, to: { height: 300 }, initialVelocity: {}, velocity: {}, frame: {} };
  for (const [index, { height, active }] of frames(720).entries()) {
    const elapsed = (index + 1) * 16;
    assert.equal(height, advanceCardFrame(motion, elapsed, CARD_SPRING, elapsed >= 650).height, `at ${elapsed}ms`);
    assert.equal(active, elapsed < 650);
  }
  assert.equal(paintedCardBounds(card).height, 300);
});

test('rapid card reversal carries velocity instead of restarting from rest', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const open = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };
  const advanceCardFrames = (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 16) {
      t.mock.timers.tick(Math.min(16, ms - elapsed));
      const motion = card.webContents.messages.filter(message => message.channel === 'edgeDock:cardMotion').at(-1)?.payload;
      if (motion?.active) fixture.ipcMain.emit('edgeDock:cardFrame', { sender: card.webContents }, { motionId: motion.motionId });
    }
  };
  open(0, 'claude', 180);
  advance(160);
  open(2, 'cursor', 300);
  advanceCardFrames(16);
  assert.equal(paintedCardBounds(card).height, 182, 'the first spring sample uses the initial resting velocity');
  advanceCardFrames(16);
  assert.equal(paintedCardBounds(card).height, 188);
  advanceCardFrames(16);
  const moving = paintedCardBounds(card).height;
  assert.equal(moving, 195);
  open(0, 'claude', 180);
  assert.equal(paintedCardBounds(card).height, moving, 'retargeting has no position discontinuity');
  advanceCardFrames(16);
  assert.equal(paintedCardBounds(card).height, 202, 'the retarget uses the sampled velocity once instead of feeding it back');
  advance(720);
  assert.equal(paintedCardBounds(card).height, 180, 'the spring settles at the latest destination');
});


test('the Windows card host passes input around the card and is not resized again when its bounds read back rounded', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'win32', prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  const setBounds = card.setBounds.bind(card), getBounds = card.getBounds.bind(card);
  let writes = 0;
  card.setBounds = (bounds) => { writes += 1; setBounds(bounds); };
  // A fractional display scale can read the requested DIP rect back one off.
  card.getBounds = () => ({ ...getBounds(), height: card.bounds.height + 1 });
  const open = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };
  open(0, 'claude', 180);
  advance(400);
  const painted = paintedCardBounds(card);
  const x = painted.x + painted.width / 2;
  assert.equal(FakeBrowserWindow.atPoint({ x, y: painted.y + painted.height / 2 }), card);
  assert.notEqual(FakeBrowserWindow.atPoint({ x, y: painted.y + painted.height + 20 }), card, 'the host below the card passes input through');
  const before = writes;
  open(2, 'cursor', 300);
  advance(720);
  assert.equal(paintedCardBounds(card).height, 300);
  assert.equal(writes, before, 'the host is not resized during or after the switch');
});

test('Windows keeps the glass and restores the native clip and input on entry during a switch', t => {
  const advance = mockDockClock(t);
  const adapters = new Map();
  const fixture = createFixture({ nativeGlass: true, prefersReducedMotion: () => false, windowsBackdrop: {
    attach(win) {
      const adapter = { update(shape) { this.shape = shape; }, setOpacity(value) { this.opacity = value; }, reorder() {}, dispose() {} };
      adapters.set(win, adapter);
      return adapter;
    }
  } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble'), glass = adapters.get(card);
  const select = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };
  select(0, 'claude', 180);
  advance(160);
  const before = glass.shape;
  select(2, 'cursor', 500);
  advance(64);
  const sentKey = () => card.webContents.messages.at(-1).payload.shape.key;
  assert.equal(glass.opacity, 1, 'the glass stays visible while the card moves');
  assert.notEqual(glass.shape, before, 'the glass follows the moving card');
  assert.notEqual(`${glass.shape.key}moving`, sentKey(), 'the glass trails the page by one frame');
  assert.equal(card.ignoreMouse, true);
  const frame = paintedCardBounds(card);
  fixture.screen.point = { x: frame.x + 64, y: frame.y + 80 };
  advance(16);
  assert.equal(FakeBrowserWindow.atPoint(fixture.screen.point), card);
  assert.ok(card.region.length);
  assert.equal(glass.opacity, 1);
  assert.equal(glass.shape.key, sentKey());
});

test('the Windows glass trails the page by exactly one frame while the card moves', t => {
  const advance = mockDockClock(t);
  const updatesFor = new Map();
  const fixture = createFixture({ nativeGlass: true, prefersReducedMotion: () => false, windowsBackdrop: {
    attach(win) {
      const updates = [];
      updatesFor.set(win, updates);
      return { update(shape) { updates.push(shape.key); }, setOpacity() {}, reorder() {}, dispose() {} };
    }
  } });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble'), updates = updatesFor.get(card);
  const select = (cellIndex, cellId, height) => {
    const layout = sentPayload(rail, 'rail').cellLayout;
    fixture.screen.point = { x: rail.bounds.x + rail.bounds.width / 2, y: rail.bounds.y + layout.tops[cellIndex] + layout.heights[cellIndex] / 2 };
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId, height });
  };
  const pageKey = () => card.webContents.messages.findLast(m => m.payload?.shape).payload.shape.key.replace(/moving$/, '');
  select(0, 'claude', 180);
  advance(160);
  const outside = fixture.screen.point;
  select(2, 'cursor', 500);
  let previous = updates.at(-1), staged = 0;
  for (let tick = 0; tick < 40; tick++) {
    // Entering the card mid-spring flushes the glass; leaving resumes the lag.
    if (tick === 6) { const frame = paintedCardBounds(card); fixture.screen.point = { x: frame.x + 64, y: frame.y + 40 }; }
    if (tick === 9) fixture.screen.point = outside;
    const before = pageKey();
    advance(16);
    if (card.ignoreMouse) {
      staged++;
      assert.equal(updates.at(-1), before, `tick ${tick}: the glass shows the page's preceding frame`);
    } else assert.equal(updates.at(-1), pageKey(), `tick ${tick}: at rest or on entry the glass matches the page`);
    previous = updates.at(-1);
  }
  assert.ok(staged > 10, 'the switch moved the card while staged');
  assert.equal(previous, pageKey());
});

test('macOS card canvas forwards background clicks outside the painted card and retains held input', (t) => {
  const advance = mockDockClock(t);
  let held = false;
  const fixture = createFixture({ platform: 'darwin', prefersReducedMotion: () => false, primaryButtonDown: () => held });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), card = fixture.windowFor('bubble');
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'claude', height: 180 });
  const frame = paintedCardBounds(card);
  fixture.screen.point = { x: frame.x + 30, y: frame.y + 30 };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: card.webContents });
  assert.equal(card.ignoreMouse, false, 'the painted card accepts input');
  held = true;
  fixture.screen.point = { x: frame.x + 30, y: frame.y - 2 };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: card.webContents });
  assert.equal(card.ignoreMouse, false, 'selection and scrollbar drags retain capture while held');
  held = false;
  advance(96);
  assert.equal(card.ignoreMouse, true, 'poll restores click-through after release without another pointer move');
  assert.equal(card.forwardMouse, true, 'forwarded moves can restore capture promptly');
  fixture.screen.point = { x: frame.x + 30, y: frame.y + 30 };
  fixture.ipcMain.emit('edgeDock:pointer', { sender: card.webContents });
  assert.equal(card.ignoreMouse, false);
  advance(32);
});

for (const unavailable of [false, true]) {
  test(`Windows shape failure bounds the bubble and disables motion (missing: ${unavailable})`, (t) => {
    const advance = mockDockClock(t);
    const fixture = createFixture({ platform: 'win32', prefersReducedMotion: () => false, shapeFails: !unavailable });
    t.after(() => fixture.controller.stop());
    const rail = fixture.windowFor('rail');
    let card = fixture.windowFor('bubble');
    if (unavailable) card.setShape = undefined;
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'claude', height: 180 });
    card = fixture.windowFor('bubble');
    card.webContents.emit('did-finish-load');
    assert.equal(card.getBounds().height, 180);
    assert.equal(sentPayload(card, 'bubble').shape.contentBounds.y, 0);
    assert.equal(FakeBrowserWindow.atPoint({ x: card.bounds.x + 20, y: card.bounds.y - 20 }), undefined, 'background above the card remains reachable');
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 2 });
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: card.webContents }, { cellId: 'cursor', height: 240 });
    assert.equal(card.getBounds().height, 240);
    const bounds = card.getBounds();
    advance(48);
    assert.deepEqual(card.getBounds(), bounds, 'fallback switches directly without a large animation canvas');
  });
}

test('Windows recreates a shaped bubble when both updating and clearing its region fail', t => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'win32', prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail'), old = fixture.windowFor('bubble');
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 0 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: old.webContents }, { cellId: 'claude', height: 180 });
  assert.ok(old.region?.length, 'a native region was previously accepted');
  FakeBrowserWindow.shapeFails = true;
  fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 2 });
  fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: old.webContents }, { cellId: 'cursor', height: 240 });
  const replacement = fixture.windowFor('bubble');
  assert.notEqual(replacement, old, 'the failed old region must not remain attached');
  assert.equal(old.destroyed, true);
  replacement.webContents.emit('did-finish-load');
  assert.equal(replacement.region, undefined);
  assert.equal(replacement.bounds.height, 240);
  assert.equal(sentPayload(replacement, 'bubble').cell.id, 'cursor');
  assert.equal(FakeBrowserWindow.atPoint({ x: replacement.bounds.x + 20, y: replacement.bounds.y + 20 }), replacement);
  assert.equal(FakeBrowserWindow.atPoint({ x: replacement.bounds.x + 20, y: replacement.bounds.y - 20 }), undefined);
  const bounds = replacement.getBounds();
  advance(48);
  assert.deepEqual(replacement.getBounds(), bounds, 'a motion cancelled during its first frame must not restart a timer');
  advance(720);
  assert.deepEqual(replacement.getBounds(), bounds, 'the rectangular fallback stays fixed after the old spring deadline');
});

test('the card refreshes one quota row and follows the probes in flight', async (t) => {
  const requests = [];
  let probes = [{ provider: 'codex', account: null }];
  const fixture = createFixture({
    onRefreshLimitAccount: (provider, account) => {
      requests.push({ provider, account });
      return { ok: true };
    },
    limitProbes: () => probes
  });
  t.after(() => fixture.controller.stop());
  const bubble = fixture.windowFor('bubble');
  const probeMessages = () => bubble.webContents.messages
    .filter((message) => message.channel === 'edgeDock:limitProbes').map((message) => message.payload);

  // A card that (re)loads mid-probe learns what is already running.
  fixture.ipcMain.emit('edgeDock:ready', { sender: bubble.webContents });
  assert.deepEqual(probeMessages(), [[{ provider: 'codex', account: null }]]);
  probes = [];
  fixture.controller.setLimitProbes(probes);
  assert.deepEqual(probeMessages().at(-1), []);

  const handler = fixture.ipcMain.handlers.get('edgeDock:refreshLimitAccount');
  const account = { accountKey: 'key-a' };
  assert.deepEqual(await handler({ sender: bubble.webContents }, { provider: 'codex', account }), { ok: true });
  assert.deepEqual(requests, [{ provider: 'codex', account }]);
  // Only the card carries quota rows.
  assert.equal((await handler({ sender: fixture.windowFor('rail').webContents }, { provider: 'codex' })).ok, false);
  assert.equal(requests.length, 1);
});

test('hidden macOS rail and bubble pause renderer animations and hide Liquid Glass until reveal', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const factory = fakeGlassFactory();
  const fixture = createFixture({
    platform: 'darwin',
    osRelease: '25.3.0',
    settings: { edgeDockMode: 'autoHide' },
    nativeGlass: true,
    liquidGlass: { dark: true },
    createGlass: factory.create,
    prefersReducedMotion: () => false
  });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const bubble = fixture.windowFor('bubble');
  const railGlass = factory.glasses.find((glass) => glass.win === rail);
  const bubbleGlass = factory.glasses.find((glass) => glass.win === bubble);
  const visibilityEvents = (win) => win.webContents.messages
    .filter((message) => message.channel === 'edgeDock:visibility')
    .map((message) => message.payload.hidden);

  fixture.ipcMain.emit('edgeDock:ready', { sender: rail.webContents });
  fixture.ipcMain.emit('edgeDock:ready', { sender: bubble.webContents });
  assert.equal(visibilityEvents(rail).at(-1), true);
  assert.equal(visibilityEvents(bubble).at(-1), true);
  assert.equal(railGlass.updates.at(-1).visible, false);
  assert.equal(bubbleGlass.updates.at(-1).visible, false);

  // Structural/appearance updates while hidden must not unhide Liquid Glass.
  fixture.controller.setAppearance({ glassOpacity: 72 });
  assert.equal(railGlass.updates.at(-1).visible, false);
  assert.equal(bubbleGlass.updates.at(-1).visible, false);

  // Reveal restores glass and unpauses animations before opacity rises above 0.
  let hiddenAtFirstOpacity = null;
  let glassVisibleAtFirstOpacity = null;
  const origSetOpacity = rail.setOpacity.bind(rail);
  rail.setOpacity = (value) => {
    if (value > 0 && hiddenAtFirstOpacity === null) {
      hiddenAtFirstOpacity = visibilityEvents(rail).at(-1);
      glassVisibleAtFirstOpacity = railGlass.updates.at(-1).visible;
    }
    origSetOpacity(value);
  };
  fixture.ipcMain.emit('edgeDock:click', { sender: fixture.windowFor('peek').webContents });
  t.mock.timers.tick(200);
  assert.equal(hiddenAtFirstOpacity, false);
  assert.equal(glassVisibleAtFirstOpacity, true);
  assert.equal(rail.opacity, 1);

  // Mid-fade cancel keeps glass visible and animations active.
  fixture.ipcMain.emit('edgeDock:dismiss', { sender: rail.webContents });
  t.mock.timers.tick(48);
  assert.equal(visibilityEvents(rail).at(-1), false, 'still fading out');
  fixture.ipcMain.emit('edgeDock:click', { sender: fixture.windowFor('peek').webContents });
  t.mock.timers.tick(200);
  assert.equal(visibilityEvents(rail).at(-1), false);
  assert.equal(railGlass.updates.at(-1).visible, true);

  // Completed fade-out pauses animations and hides Liquid Glass.
  fixture.ipcMain.emit('edgeDock:dismiss', { sender: rail.webContents });
  t.mock.timers.tick(200);
  assert.equal(rail.opacity, 0);
  assert.equal(visibilityEvents(rail).at(-1), true);
  assert.equal(railGlass.updates.at(-1).visible, false);
});

test('always-visible refresh peek hides Liquid Glass after fade-out and restores it before reveal', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const factory = fakeGlassFactory();
  const fixture = createFixture({
    platform: 'darwin',
    osRelease: '25.3.0',
    settings: { edgeDockMode: 'always', edgeDockRefreshEnabled: true },
    nativeGlass: true,
    liquidGlass: { dark: true },
    createGlass: factory.create,
    canRefreshLimits: () => true,
    prefersReducedMotion: () => false
  });
  t.after(() => fixture.controller.stop());
  fixture.paintRail();
  t.mock.timers.tick(650);
  const rail = fixture.windowFor('rail');
  const peek = fixture.windowFor('peek');

  // Hovering the always-visible rail shows the refresh peek with Liquid Glass.
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 20 };
  t.mock.timers.tick(100);
  const peekGlass = factory.glasses.find((glass) => glass.win === peek);
  assert.equal(peekGlass.updates.at(-1).visible, false, 'glass stays hidden while waiting for first refresh paint');
  fixture.paintPeek();
  t.mock.timers.tick(200);
  assert.equal(peek.opacity, 1);
  assert.equal(peekGlass.updates.at(-1).visible, true);

  // Leaving fades out the refresh peek and hides its Liquid Glass while staying in refresh mode.
  fixture.screen.point = { x: 100, y: 100 };
  t.mock.timers.tick(100);
  t.mock.timers.tick(250);
  assert.equal(peek.opacity, 0);
  assert.equal(peekGlass.updates.at(-1).visible, false);

  // Re-entering restores Liquid Glass before opacity rises above 0.
  let glassVisibleAtFirstOpacity = null;
  const origSetOpacity = peek.setOpacity.bind(peek);
  peek.setOpacity = (value) => {
    if (value > 0 && glassVisibleAtFirstOpacity === null) glassVisibleAtFirstOpacity = peekGlass.updates.at(-1).visible;
    origSetOpacity(value);
  };
  fixture.screen.point = { x: rail.bounds.x + 32, y: rail.bounds.y + 20 };
  t.mock.timers.tick(100);
  t.mock.timers.tick(200);
  assert.equal(glassVisibleAtFirstOpacity, true);
  assert.equal(peek.opacity, 1);
});

const inside = (outer, inner) => inner.x >= outer.x && inner.y >= outer.y
  && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
const paintedRail = (rail) => rail.webContents.messages
  .filter(({ channel }) => ['edgeDock:render', 'edgeDock:shapeFrame'].includes(channel)).at(-1).payload.shape;

for (const platform of ['darwin', 'win32']) for (const side of ['left', 'right', 'top', 'bottom']) {
  test(`the ${side} edge carries the rail, its card and its refresh button on ${platform}`, (t) => {
    const advance = mockDockClock(t);
    // A second display above and left of the primary, with a menu bar and a dock.
    const display = { id: 1, scaleFactor: 2, bounds: { x: -1440, y: -900, width: 1440, height: 900 }, workArea: { x: -1440, y: -875, width: 1440, height: 810 } };
    const fixture = createFixture({ platform, displays: [display], settings: { edgeDockSide: side }, canRefreshLimits: () => true });
    t.after(() => fixture.controller.stop());
    const { bounds, workArea } = display;
    // The menu bar and the macOS Dock leave room beside them, a taskbar does not.
    const edges = platform === 'darwin' ? bounds : workArea;
    const rail = fixture.windowFor('rail').bounds;
    assert.equal(rail.width > rail.height, side === 'top' || side === 'bottom');
    assert.ok(inside(edges, rail));
    const gap = { left: rail.x - edges.x, right: edges.x + edges.width - rail.x - rail.width,
      top: rail.y - edges.y, bottom: edges.y + edges.height - rail.y - rail.height }[side];
    assert.equal(gap, 0, 'flush with its edge');

    const { cellLayout } = sentPayload(fixture.windowFor('rail'), 'rail');
    const along = cellLayout.tops[1] + cellLayout.heights[1] / 2;
    const horizontal = side === 'top' || side === 'bottom';
    fixture.screen.point = horizontal ? { x: Math.round(rail.x + along), y: rail.y + 40 } : { x: rail.x + 32, y: Math.round(rail.y + along) };
    advance(600);
    const bubble = fixture.windowFor('bubble');
    assert.equal(sentPayload(bubble, 'bubble').cell.id, 'codex', 'the pointer is over the cell it is drawn under');
    fixture.ipcMain.emit('edgeDock:bubbleSize', { sender: bubble.webContents }, { cellId: 'codex', height: 200 });
    advance(200);
    const card = platform === 'win32' ? paintedCardBounds(bubble) : bubble.bounds;
    assert.ok(inside(workArea, card), 'the card stays clear of the menu bar and the Dock');
    const payload = sentPayload(bubble, 'bubble');
    assert.equal(payload.cell.id, 'codex');
    if (side === 'left') assert.ok(card.x >= rail.x + rail.width);
    if (side === 'right') assert.ok(card.x + card.width <= rail.x);
    if (side === 'top') assert.ok(card.y >= rail.y + rail.height);
    if (side === 'bottom') assert.ok(card.y + card.height <= rail.y);
    const refresh = fixture.windowFor('peek');
    assert.equal(sentPayload(refresh, 'peek').peekMode, 'refresh');
    assert.ok(inside(edges, refresh.bounds));
    const level = platform === 'darwin' ? 'status' : 'pop-up-menu';
    for (const win of FakeBrowserWindow.instances) {
      const levels = win.zOrderCalls.filter(([name]) => name === 'setAlwaysOnTop').map(([, , value]) => value);
      assert.ok(levels.length > 0 && levels.every((value) => value === level), `${win.surface}: ${levels}`);
    }
  });
}

const INSET_DISPLAY = { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 30, width: 1440, height: 800 } };

test('an auto-hidden top rail opens from the edge of the display on macOS, beside the menu bar', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'darwin', settings: { edgeDockSide: 'top', edgeDockMode: 'autoHide', edgeDockOffset: null }, displays: [INSET_DISPLAY] });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const handle = fixture.windowFor('peek').bounds;
  assert.equal(handle.y, 0, 'the handle hangs from the bezel');
  assert.ok(handle.x > 720, 'in the wing right of a notch');
  fixture.screen.point = { x: 200, y: 2 };
  advance(1000);
  assert.equal(rail.opacity === 1 && rail.visible, false, 'the rest of the menu bar does nothing');
  fixture.screen.point = { x: Math.round(handle.x + handle.width / 2), y: 0 };
  advance(1000);
  assert.equal(rail.opacity === 1 && rail.visible, true);
  assert.equal(rail.bounds.y, 0);
});

test('a top rail on Windows opens from a strip inside the work area', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ platform: 'win32', settings: { edgeDockSide: 'top', edgeDockMode: 'autoHide' }, displays: [INSET_DISPLAY] });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  const handle = fixture.windowFor('peek').bounds;
  assert.equal(handle.y, 30, 'the handle hangs from the bar');
  const x = Math.round(handle.x + handle.width / 2);
  fixture.screen.point = { x, y: 10 };
  advance(1000);
  assert.equal(rail.opacity === 1 && rail.visible, false, 'the pointer is only in the bar');
  fixture.screen.point = { x, y: 32 };
  advance(1000);
  assert.equal(rail.opacity === 1 && rail.visible, true);
  assert.equal(rail.bounds.y, 30);
});

test('only a rail that was never moved starts in the wing beside a menu bar or a Dock', (t) => {
  const start = (settings, options = {}) => {
    const fixture = createFixture({ platform: 'darwin', displays: [INSET_DISPLAY], settings, ...options });
    t.after(() => fixture.controller.stop());
    const { x, y, width, height } = fixture.windowFor('rail').bounds;
    const along = settings.edgeDockSide === 'top' || settings.edgeDockSide === 'bottom';
    return along ? (x - 8) / (1440 - width - 16) : (y - 8) / (900 - height - 16);
  };
  const near = (value, expected) => assert.ok(Math.abs(value - expected) < 0.002, `${value} is not ${expected}`);
  near(start({ edgeDockSide: 'top', edgeDockOffset: null }), 0.82);
  near(start({ edgeDockSide: 'bottom', edgeDockOffset: null }), 0.85);
  near(start({ edgeDockSide: 'right', edgeDockOffset: null }), 0.3);
  near(start({ edgeDockSide: 'top', edgeDockOffset: 0 }), 0);
  near(start({ edgeDockSide: 'bottom', edgeDockOffset: 0.45 }), 0.45);
  const plain = [{ ...INSET_DISPLAY, workArea: INSET_DISPLAY.bounds }];
  near(start({ edgeDockSide: 'top', edgeDockOffset: null }, { displays: plain }), 0.3);
  near(start({ edgeDockSide: 'bottom', edgeDockOffset: null }, { displays: plain }), 0.3);
  near(start({ edgeDockSide: 'top', edgeDockOffset: null }, { platform: 'win32' }), 0.3);
});

test('a floating rail rests inside the work area on either platform', (t) => {
  for (const platform of ['darwin', 'win32']) for (const side of ['right', 'top']) for (const offset of [0, 1]) {
    const fixture = createFixture({ platform, displays: [INSET_DISPLAY], settings: { edgeDockSide: side, edgeDockFloatingX: 0.5, edgeDockOffset: offset } });
    t.after(() => fixture.controller.stop());
    assert.ok(inside(INSET_DISPLAY.workArea, fixture.windowFor('rail').bounds), `${platform} ${side} ${offset}`);
  }
});

// Carries the held rail to each point in turn, as the cursor would.
function carryTo(fixture, advance, points) {
  for (const [x, y] of points) {
    const from = { ...fixture.screen.point };
    const steps = Math.ceil(Math.hypot(x - from.x, y - from.y) / 24);
    for (let step = 1; step <= steps; step += 1) {
      fixture.screen.point = { x: from.x + (x - from.x) * step / steps, y: from.y + (y - from.y) * step / steps };
      advance(32);
    }
  }
}

// Where the rail is on screen: on its own window, or between edges on the stage.
const railWindows = () => FakeBrowserWindow.instances.filter((win) => !win.destroyed && ['rail', 'stage'].includes(win.surface));
const railOnScreen = () => railWindows().find(inSight);

function passageFixture(t, options = {}) {
  const tick = mockDockClock(t);
  const hand = { down: true };
  // Until a test takes the rail away it is on screen all along, in one window.
  const watch = { on: false };
  const advance = (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 16) {
      tick(Math.min(16, ms - elapsed));
      if (watch.on) assert.equal(railWindows().filter(inSight).length, 1, `at ${Date.now()}ms`);
    }
  };
  const fixture = createFixture({ prefersReducedMotion: () => false, primaryButtonDown: () => hand.down, ...options });
  t.after(() => fixture.controller.stop());
  fixture.paintRail();
  advance(700);
  const rail = fixture.windowFor('rail');
  const { cellLayout, side } = sentPayload(rail, 'rail');
  const held = Math.min(1, cellLayout.tops.length - 1);
  const middle = cellLayout.tops[held] + cellLayout.heights[held] / 2;
  const across = side === 'top' || side === 'bottom';
  const grab = across ? { grabOffsetX: middle, grabOffsetY: 39 } : { grabOffsetX: 32, grabOffsetY: middle };
  fixture.screen.point = { x: rail.bounds.x + grab.grabOffsetX, y: rail.bounds.y + grab.grabOffsetY };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { ...grab, gestureId: 7 });
  watch.on = true;
  const windowsSoFar = FakeBrowserWindow.instances;
  t.after(() => {
    for (const win of windowsSoFar) if (['rail', 'stage'].includes(win.requestedSurface)) assert.deepEqual(win.resizedInSight ?? [], [], `the ${win.requestedSurface} window was resized in sight`);
  });
  return { ...fixture, fixture, advance, hand, rail, watch };
}

for (const platform of ['darwin', 'win32']) {
  test(`a rail carried round a corner wraps it on a stage and lands on the next edge on ${platform}`, (t) => {
    const { fixture, advance, hand, rail, placements, settings } = passageFixture(t, { platform });
    const old = { ...rail.bounds };
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    const stage = fixture.windowFor('stage');
    const wrapped = paintedRail(stage);
    assert.equal(railOnScreen(), stage);
    assert.equal(wrapped.cells.length, 3);
    assert.ok(stage.bounds.width > 100 && stage.bounds.height > 100, 'one window holds both arms');
    // Out of sight it can be turned over for the edge it is going to, which Windows needs time for.
    assert.deepEqual([rail.bounds.width, rail.bounds.height], platform === 'win32' ? [236, 78] : [old.width, old.height]);
    assert.ok(Math.hypot(stage.bounds.x + wrapped.cells[1].x - 1130, stage.bounds.y + wrapped.cells[1].y - 39) < 14, 'the held cell is under the pointer');
    if (platform === 'win32') {
      assert.equal(stage.region, undefined, 'the page alone clips a shape that changes every frame');
      assert.equal(stage.options.type, 'toolbar');
      assert.deepEqual([stage.options.focusable, stage.options.skipTaskbar], [false, true]);
    }
    assert.equal(placements.length, 0);

    hand.down = false;
    advance(64);
    assert.deepEqual(Object.keys(placements.at(-1)).sort(), ['displayId', 'floatingX', 'offset', 'side'], 'only a resting place is saved');
    assert.deepEqual([settings.edgeDockSide, settings.edgeDockOffset, settings.edgeDockFloatingX], ['top', 1, null]);
    assert.equal(fixture.controller.isInteracting(), true, 'still springing onto the edge');
    advance(600);
    const { cellLayout, shape, side } = sentPayload(rail, 'rail');
    assert.equal(side, 'top');
    assert.equal(shape.cells, undefined);
    assert.deepEqual(rail.bounds, { x: 1200 - 8 - cellLayout.length, y: 0, width: cellLayout.length, height: 78 });
    if (platform === 'win32') assert.ok(rail.region.length > 0);
    fixture.screen.point = { x: 500, y: 500 };
    advance(1000);
    const sent = rail.webContents.messages.length;
    advance(1000);
    assert.equal(fixture.controller.isInteracting(), false);
    assert.equal(rail.webContents.messages.length, sent, 'nothing keeps running once it has landed');
    noStageLeft();
    assert.deepEqual(FakeBrowserWindow.instances.filter((win) => !win.destroyed).map((win) => win.surface).sort(),
      ['bubble', 'peek', 'rail', ...(platform === 'win32' ? ['stage'] : [])], 'and no window is left over');
  });
}

test('cells carried into the opposite order keep it in the hand and read in order again once let go', (t) => {
  const { fixture, advance, hand, rail, settings } = passageFixture(t, { settings: { edgeDockOffset: 0.9 } });
  const before = sentPayload(rail, 'rail');
  carryTo(fixture, advance, [[1168, 800], [1100, 821], [600, 821]]);
  const held = sentPayload(rail, 'rail');
  assert.equal(held.side, 'bottom');
  assert.ok(held.cellLayout.tops[0] > held.cellLayout.tops[2], 'the first cell led, and is still the far one');
  assert.equal(held.reorder, before.reorder);
  const { x } = rail.bounds;
  hand.down = false;
  advance(700);
  const rested = sentPayload(rail, 'rail');
  assert.ok(rested.cellLayout.tops[0] < rested.cellLayout.tops[2]);
  assert.equal(rested.reorder, before.reorder + 1, 'the page is told to turn them back');
  assert.equal(rail.bounds.x, x, 'the rail itself stays where it was let go');
  assert.equal(settings.edgeDockSide, 'bottom');
  assert.equal(settings.reversed, undefined);
});

test('a cancelled passage goes back to the edge it came from', (t) => {
  const { fixture, advance, rail, ipcMain, placements } = passageFixture(t, { primaryButtonDown: () => null });
  const start = { side: 'right', bounds: { ...rail.bounds } };
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  assert.ok(paintedRail(railOnScreen()).cells);
  ipcMain.emit('edgeDock:dragCaptureLost', { sender: rail.webContents }, { gestureId: 7 });
  advance(600);
  assert.equal(placements.length, 0);
  assert.deepEqual(rail.bounds, start.bounds);
  assert.equal(paintedRail(rail).cells, undefined);
});

// Every pose the rail is painted in while it is between two resting ones, in screen
// coordinates, and how far inside the native outline the rings of the frames that can
// be on screen at once are.
function recordPosedRail(masks) {
  const frames = [];
  const stageShapes = (webContents) => webContents.messages.filter(({ channel }) => channel === 'edgeDock:shapeFrame').map(({ payload }) => payload);
  masks.onReport = (webContents, { onScreen, painting }) => {
    const stage = railWindows().find((win) => win.webContents === webContents);
    const [native] = toPolygons(masks.at(-1));
    const sent = stageShapes(webContents);
    const { x: left, y: top } = stage.bounds;
    const { shape } = sent.findLast(({ frame }) => frame <= painting);
    const rings = [onScreen, painting].flatMap((id) => sent.findLast(({ frame }) => frame <= id).shape.cells)
      .map(({ x, y, scale }) => depthInside(native, [x, y - 9.5 * scale]) - 21 * scale);
    frames.push({ time: Date.now(), seen: inSight(stage), exact: toSvgPath(masks.at(-1)) === shape.d, slack: Math.min(...rings),
      polygon: toPolygons(svgCommands(shape.d))[0].map(([x, y]) => [x + left, y + top]),
      cells: shape.cells.map((cell) => ({ ...cell, x: cell.x + left, y: cell.y + top })) });
  };
  return frames;
}

// The page's path data as the commands it was written from.
const svgCommands = (d) => [...d.matchAll(/([MLCZ])([^MLCZ]*)/g)].map(([, op, values]) => [op, ...(values.match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(Number)]);

const DISPLAY = { x: 0, y: 0, width: 1200, height: 900 };
const WORK_AREA = { x: 0, y: 0, width: 1200, height: 860 };
const PROVIDERS = ['provider', 'provider', 'provider'];
const settled = async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve(); };

// The pointer this far in from the middle of an edge of the display.
const inFrom = (side, depth) => ({ left: [depth, 430], right: [1200 - depth, 430], top: [600, depth], bottom: [600, 900 - depth] })[side];

// Floating in the middle of the display and in the hand.
async function floatingFixture(t, from, options = {}) {
  const masks = [];
  const held = passageFixture(t, { platform: 'darwin', nativeGlass: true, onRailMask: (commands) => masks.push(commands),
    onStageReport: (...report) => masks.onReport?.(...report), ...options, settings: { edgeDockSide: from, edgeDockOffset: 0.5, ...options.settings } });
  carryTo(held.fixture, held.advance, [[600, 430]]);
  held.advance(600);
  await settled();
  return { ...held, masks };
}

for (const [from, to] of [['bottom', 'right'], ['top', 'left'], ['left', 'top'], ['right', 'bottom']]) {
  const axis = from === 'top' || from === 'bottom' ? 'horizontal' : 'vertical';
  test(`a ${axis} floating rail near the ${to} edge shows where it would dock and is not touched itself`, async (t) => {
    const { fixture, advance, hand, rail, windowFor, placements } = await floatingFixture(t, from);
    const { width, height } = rail.bounds;
    const following = () => {
      assert.deepEqual([rail.bounds.width, rail.bounds.height], [width, height], 'it keeps its axis and size');
      assert.equal(paintedRail(rail).cells, undefined, 'and is not in any pose');
    };
    carryTo(fixture, advance, [inFrom(to, 41)]);
    advance(300);
    const ghost = windowFor('ghost');
    assert.equal(ghost.visible, false, 'nothing 41px away');
    following();
    const before = { ...rail.bounds };

    fixture.screen.point = Object.fromEntries(inFrom(to, 40).map((value, index) => [index ? 'y' : 'x', value]));
    advance(64);
    assert.ok(ghost.visible && ghost.opacity > 0 && ghost.opacity < 1, 'it fades in');
    advance(140);
    assert.equal(ghost.opacity, 1);
    following();
    assert.ok(Math.hypot(rail.bounds.x - before.x, rail.bounds.y - before.y) <= 1.5, 'the rail only follows the pointer');
    assert.equal(ghost.ignoreMouse, true);
    assert.equal(ghost.forwardMouse, false);
    assert.equal(FakeBrowserWindow.atPoint({ x: ghost.bounds.x + ghost.bounds.width / 2, y: ghost.bounds.y + ghost.bounds.height / 2 }) === ghost, false);
    assert.deepEqual(ghost.zOrderCalls.find(([name]) => name === 'setAlwaysOnTop'), ['setAlwaysOnTop', true, 'status']);
    const drawn = JSON.parse(ghost.webContents.scripts.at(-1).match(/^window\.renderGhost\((.*)\)$/)[1]);
    const preview = { ...ghost.bounds };

    // Pulled back it fades out again, and the hand holds what it held.
    carryTo(fixture, advance, [inFrom(to, 41)]);
    advance(140);
    assert.equal(ghost.opacity, 0);
    following();
    assert.deepEqual(rail.bounds, before);
    assert.equal(placements.length, 0);

    carryTo(fixture, advance, [inFrom(to, 40)]);
    advance(200);
    hand.down = false;
    advance(600);
    assert.deepEqual(rail.bounds, preview, 'it docks exactly where the preview was');
    assert.equal(paintedRail(rail).d, drawn.d, 'in the same shape');
    assert.equal(ghost.destroyed, true, 'and no window is left over');
    assert.deepEqual([placements.length, placements[0].side, placements[0].floatingX], [1, to, null]);
  });

  test(`a ${axis} floating rail let go near the ${to} edge flows onto it upright, native mask and all`, async (t) => {
    const { fixture, advance, hand, rail, settings, masks } = await floatingFixture(t, from);
    carryTo(fixture, advance, [inFrom(to, 15)]);
    advance(200);
    const frames = recordPosedRail(masks);
    hand.down = false;
    advance(48);
    assert.equal(fixture.controller.isInteracting(), true);
    advance(600);
    const count = frames.length;
    assert.ok(count >= 12, `${count} frames`);
    const seen = frames.filter((frame) => frame.seen);
    const took = seen.at(-1).time - seen[0].time;
    assert.ok(took >= 180 && took <= 260, `${took}ms`);
    for (const [index, frame] of frames.entries()) {
      const at = `frame ${index} of ${count}`;
      if (frame.seen) assert.ok(frame.slack >= 3, `${at}: a ring is ${frame.slack.toFixed(1)}px inside the native outline`);
      assertWholeRail({ ...frame, kinds: PROVIDERS, area: DISPLAY, thickness: 60, at });
      assertClearCells(frame.cells, PROVIDERS, at);
      // Upright: its sides run along the axes however far it has got.
      for (const [side, [x, y]] of frame.polygon.entries()) {
        const [nextX, nextY] = frame.polygon[(side + 1) % frame.polygon.length];
        const [dx, dy] = [Math.abs(nextX - x), Math.abs(nextY - y)];
        assert.ok(Math.hypot(dx, dy) < 12 || Math.min(dx, dy) < 0.01, `${at}: a tilted side`);
      }
    }
    assert.equal(frames.at(-1).exact, true, 'the native outline ends on what is painted');
    assert.ok(frames.some(({ cells }) => cells.every(({ caption }) => caption === 0)), 'the text is out of the way in between');
    assert.deepEqual([settings.edgeDockSide, settings.edgeDockFloatingX], [to, null]);
    assert.equal(paintedRail(rail).cells, undefined);
  });
}

for (const platform of ['darwin', 'win32']) for (const [name, point, to] of [['over its preview', [1185, 430], 'right'], ['on the edge along its axis', [600, 'bottom'], 'bottom']]) {
  test(`an auto-hiding rail let go ${name} stays until the pointer leaves it on ${platform}`, async (t) => {
    const { fixture, advance, hand, rail, windowFor, settings, watch } = await floatingFixture(t, 'bottom', { platform,
      settings: { edgeDockMode: 'autoHide', edgeDockFloatingX: 0.5 } });
    const peek = windowFor('peek');
    const [x, y] = point;
    carryTo(fixture, advance, [[x, y === 'bottom' ? (platform === 'darwin' ? 890 : 850) : y]]);
    advance(200);
    hand.down = false;
    for (let step = 0; step < 40; step += 1) {
      advance(16);
      assert.equal(railOnScreen()?.opacity, 1, `${step * 16}ms after the drop`);
      assert.equal(peek.visible && peek.opacity > 0, false, `the handle is over the rail ${step * 16}ms after the drop`);
    }
    assert.equal(railOnScreen(), rail);
    assert.deepEqual([settings.edgeDockSide, settings.edgeDockFloatingX], [to, null]);
    watch.on = false;
    fixture.screen.point = { x: 300, y: 200 };
    advance(EDGE_DOCK_TIMING.hideDelayMs + 400);
    assert.equal(rail.opacity, 0, 'then it hides like any other');
    assert.equal(peek.opacity, 1);
  });
}

// What the preview shows whenever its window is moved, and once it can be seen there.
function recordGhost(ghost) {
  const moves = [];
  const { setBounds, setOpacity } = ghost;
  ghost.setBounds = (bounds) => {
    if (bounds.x !== ghost.bounds.x || bounds.y !== ghost.bounds.y) moves.push({ opacity: ghost.opacity, bounds: { ...bounds }, scripts: ghost.webContents.scripts.length });
    setBounds.call(ghost, bounds);
  };
  ghost.setOpacity = (value) => {
    const move = moves.at(-1);
    if (value > 0 && move && move.redrawn === undefined) move.redrawn = ghost.webContents.scripts.length > move.scripts;
    setOpacity.call(ghost, value);
  };
  return moves;
}

const NEIGHBOURS = [
  { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1200, height: 900 }, workArea: { x: 0, y: 0, width: 1200, height: 860 } },
  { id: 2, scaleFactor: 2, bounds: { x: 1200, y: 0, width: 1200, height: 900 }, workArea: { x: 1200, y: 0, width: 1200, height: 860 } }
];
for (const [name, held, from, to, expected] of [
  ['across a seam', 'bottom', [1185, 430], [1215, 430], (bounds) => bounds.x === 1200],
  ['along the top of two displays', 'right', [1100, 15], [1500, 15], (bounds) => bounds.y === 0 && bounds.x > 1200],
  ['between two edges of one display', 'right', [600, 15], [600, 885], (bounds) => bounds.y + bounds.height === 900]
]) for (const reduced of [false, true]) {
  test(`the preview is out of sight while it moves ${name}${reduced ? ' with reduced motion' : ''}`, async (t) => {
    const { fixture, advance, windowFor } = await floatingFixture(t, held, { displays: NEIGHBOURS, prefersReducedMotion: () => reduced });
    carryTo(fixture, advance, [from]);
    advance(200);
    const ghost = windowFor('ghost');
    assert.equal(ghost.opacity, 1);
    const moves = recordGhost(ghost);
    fixture.screen.point = { x: to[0], y: to[1] };
    advance(300);
    const move = moves.find(({ bounds }) => expected(bounds));
    assert.ok(move, JSON.stringify(moves));
    assert.equal(move.opacity, 0);
    assert.equal(move.redrawn, true, 'it shows its new shape from the first frame it can be seen in');
    assert.equal(ghost.opacity, 1);
  });
}

test('a drag outlives every display going away', async (t) => {
  const { fixture, advance, hand } = await floatingFixture(t, 'bottom');
  carryTo(fixture, advance, [inFrom('right', 15)]);
  const { displays } = fixture.screen;
  fixture.screen.displays = [];
  assert.doesNotThrow(() => advance(200));
  fixture.screen.displays = displays;
  hand.down = false;
  advance(600);
  assert.equal(fixture.settings.edgeDockSide, 'right');
});

for (const side of ['top', 'bottom']) {
  test(`a rail docked exactly at the former default offset stays there on the ${side}`, async (t) => {
    // 1000 of travel, so a whole point is an exact fraction of it.
    const display = { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1252, height: 900 }, workArea: { x: 0, y: 30, width: 1252, height: 800 } };
    const { fixture, advance, hand, rail, placements, settings, windowFor } = await floatingFixture(t, 'right', { displays: [display] });
    // Held by its middle cell, half way along the 236 it is long there.
    carryTo(fixture, advance, [[308 + 118, side === 'top' ? 15 : 885]]);
    advance(200);
    assert.equal(windowFor('ghost').bounds.x, 308);
    hand.down = false;
    advance(600);
    assert.equal(placements.at(-1).offset, 0.3);
    assert.equal(settings.edgeDockOffset, 0.3);
    assert.deepEqual([rail.bounds.x, rail.bounds.width], [308, 236]);
    // Loaded again on the next launch, and synced.
    Object.assign(settings, normalizeEdgeDockPreferences(settings));
    fixture.controller.sync();
    advance(600);
    assert.equal(rail.bounds.x, 308);
  });
}

for (const [name, from, path] of [['settling round a corner', 'right', [[1168, 60], [1130, 39]]], ['on its way to a preview', 'bottom', [[600, 430], [1185, 430]]]]) {
  test(`on Windows only a rail ${name} takes clicks, not the window it moves in`, (t) => {
    const { fixture, advance, hand, rail } = passageFixture(t, { settings: { edgeDockSide: from, edgeDockOffset: 0.5 } });
    carryTo(fixture, advance, path);
    advance(100);
    assert.equal(rail.ignoreMouse, false, 'held, it keeps the pointer');
    hand.down = false;
    const stage = fixture.windowFor('stage');
    let checked = 0;
    for (let step = 0; step < 40; step += 1) {
      advance(16);
      if (railOnScreen() !== stage || fixture.controller.isInteracting() === false) continue;
      const { x, y, width, height } = stage.bounds;
      const [polygon] = toPolygons(svgCommands(paintedRail(stage).d));
      // The corner of the stage farthest from anything painted.
      const empty = [[2, 2], [width - 2, 2], [2, height - 2], [width - 2, height - 2]]
        .sort((a, b) => depthInside(polygon, a) - depthInside(polygon, b))[0];
      if (depthInside(polygon, empty) > -20) continue;
      fixture.screen.point = { x: x + empty[0], y: y + empty[1] };
      advance(16);
      if (railOnScreen() !== stage) break;
      assert.equal(stage.ignoreMouse, true, `the desktop beside it, step ${step}`);
      assert.equal(rail.ignoreMouse, true, 'its own window is out of the way');
      const now = paintedRail(stage).cells[1];
      fixture.screen.point = { x: stage.bounds.x + now.x, y: stage.bounds.y + now.y };
      advance(16);
      if (railOnScreen() !== stage) break;
      assert.equal(stage.ignoreMouse, false, `the rail itself, step ${step}`);
      checked += 1;
    }
    assert.ok(checked >= 2, `${checked} frames`);
    fixture.screen.point = { x: 500, y: 300 };
    advance(600);
    assert.equal(rail.ignoreMouse, false, 'at rest its region decides again');
    assert.ok(rail.region.length > 0);
  });
}

for (const platform of ['darwin', 'win32']) for (const [name, from, path] of [['settling round a corner', 'right', [[1168, 60], [1130, 39]]], ['on its way to a preview', 'bottom', [[600, 430], [1185, 430]]]]) {
  test(`a rail dismissed ${name} stops there and comes back whole on ${platform}`, (t) => {
    const { fixture, advance, hand, rail, windowFor, watch } = passageFixture(t, { platform, settings: { edgeDockSide: from, edgeDockMode: 'always', edgeDockOffset: 0.5 } });
    carryTo(fixture, advance, path);
    advance(200);
    fixture.settings.edgeDockMode = 'autoHide';
    hand.down = false;
    advance(80);
    const stage = windowFor('stage');
    assert.equal(railOnScreen(), stage, 'on its way');
    watch.on = false;
    fixture.ipcMain.emit('edgeDock:dismiss', { sender: stage.webContents });
    const frames = () => stage.webContents.messages.filter(({ channel }) => channel === 'edgeDock:shapeFrame').length;
    const bounds = { ...stage.bounds };
    const count = frames();
    advance(48);
    assert.ok(stage.opacity > 0 && stage.opacity < 1);
    assert.equal(rail.opacity, 0);
    assert.equal(frames(), count, 'nothing moves it any more');
    assert.deepEqual(stage.bounds, bounds, 'it fades where it was');
    fixture.screen.point = { x: 500, y: 300 };
    advance(600);
    assert.equal(rail.opacity, 0);
    noStageLeft();
    fixture.ipcMain.emit('edgeDock:click', { sender: windowFor('peek').webContents });
    const shape = paintedRail(rail);
    assert.equal(shape.cells, undefined, 'captions and rings are as at rest from the first frame');
    const { cellLayout } = sentPayload(rail, 'rail');
    assert.ok(cellLayout.tops[0] < cellLayout.tops[2], 'in reading order');
    assert.equal(Math.max(rail.bounds.width, rail.bounds.height), cellLayout.length);
    advance(200);
    assert.equal(rail.opacity, 1);
    assert.equal(rail.ignoreMouse === true && platform === 'win32', false);
  });
}

// Windows keeps its stage for the next drag, out of sight and out of the pointer's way.
function noStageLeft() {
  for (const win of FakeBrowserWindow.instances.filter((win) => !win.destroyed && win.surface === 'stage')) {
    assert.equal(win.options.type, 'toolbar', 'no stage is left over');
    assert.deepEqual([win.opacity, win.ignoreMouse], [0, true]);
  }
}

for (const platform of ['darwin', 'win32']) {
  test(`the stage is hidden while it is placed, and so is the rail when it comes back, on ${platform}`, (t) => {
    const asked = [];
    const { fixture, advance, rail } = passageFixture(t, { platform, onPaintRequest: (webContents, payload) => {
      const win = railWindows().find((candidate) => candidate.webContents === webContents);
      asked.push({ surface: win.surface, seen: inSight(win), size: [win.bounds.width, win.bounds.height], ...payload });
    } });
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    assert.deepEqual(asked.map(({ surface, seen }) => [surface, seen]), [['stage', false]]);
    assert.deepEqual([asked[0].width, asked[0].height], asked[0].size, 'its page knows the size to wait for');
    const { bounds } = fixture.windowFor('stage');
    carryTo(fixture, advance, [[1100, 39], [700, 39]]);
    advance(100);
    assert.deepEqual(asked.map(({ surface, seen }) => [surface, seen]), [['stage', false], ['rail', false]]);
    assert.deepEqual(asked[1].size, [236, 78], 'the rail is at rest on the new edge before it shows');
    assert.equal(railOnScreen(), rail);
    assert.deepEqual(fixture.windowFor('stage').bounds, bounds, 'the stage stood still all along');
  });

  test(`going in and out of a corner quickly never leaves a gap on ${platform}`, (t) => {
    const { fixture, advance, hand, rail } = passageFixture(t, { platform });
    for (let round = 0; round < 12; round += 1) {
      fixture.screen.point = round % 2 ? { x: 1168, y: 420 } : { x: 1130, y: 39 };
      advance(16 + round * 8);
    }
    fixture.screen.point = { x: 1168, y: 420 };
    advance(64);
    hand.down = false;
    advance(800);
    assert.equal(railOnScreen(), rail);
    assert.equal(fixture.settings.edgeDockSide, 'right');
    noStageLeft();
  });

  test(`a rail caught before it has landed is held through its stage on ${platform}`, (t) => {
    const { fixture, advance, hand, rail, ipcMain, placements } = passageFixture(t, { platform });
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    hand.down = false;
    advance(200);
    const stage = fixture.windowFor('stage');
    assert.equal(railOnScreen(), stage);
    const held = paintedRail(stage).cells[1];
    fixture.screen.point = { x: Math.round(stage.bounds.x + held.x), y: Math.round(stage.bounds.y + held.y) };
    advance(16);
    assert.equal(stage.ignoreMouse, false);
    hand.down = true;
    ipcMain.emit('edgeDock:dragStart', { sender: stage.webContents }, { grabOffsetX: held.x, grabOffsetY: held.y, gestureId: 7 });
    carryTo(fixture, advance, [[700, 39]]);
    advance(100);
    assert.equal(railOnScreen(), rail);
    assert.equal(stage.destroyed, false, 'the pointer is still captured there');
    assert.equal(stage.ignoreMouse, false);
    const count = placements.length;
    ipcMain.emit('edgeDock:dragEnd', { sender: rail.webContents }, { gestureId: 7, releasePoint: { x: 0, y: 0 } });
    advance(32);
    assert.equal(placements.length, count, 'the same gesture number of the other page is another gesture');
    ipcMain.emit('edgeDock:dragEnd', { sender: stage.webContents }, { gestureId: 7, releasePoint: { x: 700, y: 39 } });
    hand.down = false;
    advance(400);
    assert.ok(stage.webContents.messages.some(({ channel }) => channel === 'edgeDock:dragEnded'));
    assert.equal(placements.length, count + 1);
    assert.equal(fixture.settings.edgeDockSide, 'top');
    noStageLeft();
  });

  for (const [name, options] of [['never answers', { paintWindows: false }], ['never loads', { stageLoads: 'never' }], ['fails to load', { stageLoads: 'fails' }]]) {
    test(`a stage that ${name} costs the rail its motion, not its place on ${platform}`, async (t) => {
      const { fixture, advance, hand, rail, watch } = passageFixture(t, { platform, ...options });
      // Turned over without one it is out of sight until it has painted.
      watch.on = false;
      carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
      await settled();
      advance(1200);
      hand.down = false;
      advance(600);
      fixture.screen.point = { x: 500, y: 500 };
      advance(1000);
      assert.equal(railOnScreen(), rail);
      assert.equal(rail.opacity, 1);
      assert.equal(fixture.settings.edgeDockSide, 'top');
      assert.deepEqual([rail.bounds.y, rail.bounds.height], [0, 78]);
      assert.equal(paintedRail(rail).cells, undefined);
      assert.equal(fixture.controller.isInteracting(), false);
      noStageLeft();
    });
  }

  test(`a display that changes under the stage brings the rail back on ${platform}`, (t) => {
    const { fixture, advance, hand, rail } = passageFixture(t, { platform });
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    hand.down = false;
    advance(120);
    assert.equal(railOnScreen(), fixture.windowFor('stage'));
    fixture.screen.displays = [{ id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 900, height: 700 }, workArea: { x: 0, y: 0, width: 900, height: 660 } }];
    fixture.screen.emit('display-metrics-changed');
    advance(700);
    assert.equal(railOnScreen(), rail);
    assert.ok(inside({ x: 0, y: 0, width: 900, height: 660 }, rail.bounds));
    noStageLeft();
  });

  test(`stopping on the stage leaves no window on ${platform}`, (t) => {
    const { fixture, advance, hand, watch } = passageFixture(t, { platform });
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    hand.down = false;
    advance(100);
    watch.on = false;
    fixture.controller.stop();
    assert.equal(FakeBrowserWindow.instances.every((win) => win.destroyed), true);
    advance(2000);
  });

  test(`a stage window that goes away gives the rail back on ${platform}`, (t) => {
    const { fixture, advance, hand, rail, watch } = passageFixture(t, { platform });
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    const stage = fixture.windowFor('stage');
    watch.on = false;
    stage.destroyed = true;
    stage.emit('closed');
    advance(200);
    assert.equal(railOnScreen(), rail);
    hand.down = false;
    advance(700);
    assert.equal(rail.opacity, 1);
    noStageLeft();
  });
}

test('a click on a landing rail opens its card, and the stage waits for it', (t) => {
  const { fixture, advance, hand, rail, ipcMain, windowFor } = passageFixture(t, { platform: 'darwin' });
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  hand.down = false;
  advance(200);
  const stage = windowFor('stage');
  const at = paintedRail(stage).cells[1];
  fixture.screen.point = { x: Math.round(stage.bounds.x + at.x), y: Math.round(stage.bounds.y + at.y) };
  advance(16);
  hand.down = true;
  advance(600);
  assert.equal(railOnScreen(), rail);
  assert.equal(stage.destroyed, false, 'pressed, it is kept');
  hand.down = false;
  advance(16);
  ipcMain.emit('edgeDock:click', { sender: stage.webContents }, { cellIndex: 1 });
  assert.equal(sentPayload(windowFor('bubble'), 'bubble').cell.id, 'codex');
  advance(300);
  noStageLeft();
});

for (const platform of ['darwin', 'win32']) {
  test(`a stage whose load ends only after it has taken over stays in sight on ${platform}`, (t) => {
    const { fixture, advance, hand, rail, ipcMain } = passageFixture(t, { platform, stageLoads: 'never' });
    const stage = fixture.windowFor('stage');
    ipcMain.emit('edgeDock:ready', { sender: stage.webContents });
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    advance(64);
    const onScreen = () => ({ stage: inSight(stage), rail: inSight(rail) });
    assert.deepEqual(onScreen(), { stage: true, rail: false });
    stage.webContents.emit('did-finish-load');
    assert.deepEqual(onScreen(), { stage: true, rail: false });
    carryTo(fixture, advance, [[1120, 39]]);
    assert.deepEqual(onScreen(), { stage: true, rail: false });
    hand.down = false;
    advance(800);
    assert.equal(railOnScreen(), rail);
    noStageLeft();
  });

  test(`with reduced motion a drop does not wait for a stage still loading on ${platform}`, async (t) => {
    const { fixture, advance, hand, rail, watch } = await floatingFixture(t, 'bottom', { platform, stageLoads: 'never', prefersReducedMotion: () => true });
    carryTo(fixture, advance, [inFrom('right', 15)]);
    advance(100);
    watch.on = false;
    hand.down = false;
    advance(200);
    assert.deepEqual([fixture.settings.edgeDockSide, rail.bounds.height > rail.bounds.width, rail.opacity], ['right', true, 1]);
    fixture.screen.point = { x: 500, y: 500 };
    advance(1000);
    assert.equal(fixture.controller.isInteracting(), false);
    noStageLeft();
  });
}

for (const maskAvailable of [true, false]) {
  test(`a stage that loses its Liquid Glass tells its page ${maskAvailable ? 'it is on plain vibrancy' : 'nothing is behind it'}`, (t) => {
    let broken = false;
    const { fixture, advance } = passageFixture(t, { platform: 'darwin', nativeGlass: true, liquidGlass: { dark: true }, maskAvailable,
      createGlass: (win) => ({ update() { if (broken && win.requestedSurface === 'stage') throw new Error('gone'); }, dispose() {} }) });
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    const stage = fixture.windowFor('stage');
    assert.equal(railOnScreen(), stage);
    const told = () => {
      const { glass, liquidGlass } = stage.webContents.messages.findLast(({ channel }) => channel === 'edgeDock:render').payload;
      return { glass, liquidGlass };
    };
    assert.deepEqual(told(), { glass: true, liquidGlass: true });
    broken = true;
    carryTo(fixture, advance, [[1100, 39]]);
    advance(64);
    assert.deepEqual(told(), { glass: maskAvailable, liquidGlass: false });
    const renders = () => stage.webContents.messages.filter(({ channel }) => channel === 'edgeDock:render').length;
    const before = renders();
    carryTo(fixture, advance, [[1110, 39], [1100, 39]]);
    assert.equal(renders(), before, 'once, and not on every frame after that');
  });
}

test('a drop waits for its stage before it starts to move', async (t) => {
  const { fixture, advance, hand } = await floatingFixture(t, 'right', { stageLoads: 'never' });
  carryTo(fixture, advance, [inFrom('bottom', 15)]);
  advance(100);
  hand.down = false;
  advance(300);
  const stage = fixture.windowFor('stage');
  assert.notEqual(railOnScreen(), stage);
  stage.webContents.emit('did-finish-load');
  for (let elapsed = 0; elapsed < 500 && railOnScreen() !== stage; elapsed += 1) t.mock.timers.tick(1);
  assert.equal(railOnScreen(), stage);
  const shapes = stage.webContents.messages.filter(({ channel }) => channel === 'edgeDock:shapeFrame').map(({ payload }) => payload.shape.d);
  assert.deepEqual([...new Set(shapes)], [paintedRail(stage).d], 'it is still where the rail was let go');
  advance(700);
  assert.equal(fixture.windowFor('rail').opacity, 1);
  assert.equal(fixture.settings.edgeDockSide, 'bottom');
  noStageLeft();
});

test('the Windows stage has a backdrop of its own, and its page keeps the time', (t) => {
  const backdrops = new Map();
  const windowsBackdrop = { attach(win, onMaterial) {
    const backdrop = { updates: [], opacity: null, update(shape) { this.updates.push(shape); }, setOpacity(value) { this.opacity = value; }, reorder() {}, dispose() {} };
    backdrops.set(win, backdrop);
    onMaterial(true);
    return backdrop;
  } };
  const { fixture, advance, hand, ipcMain } = passageFixture(t, { nativeGlass: true, windowsBackdrop });
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  const stage = fixture.windowFor('stage');
  const backdrop = backdrops.get(stage);
  assert.equal(backdrop.opacity, 1);
  assert.equal(backdrops.get(fixture.windowFor('rail')).opacity, 0);
  assert.deepEqual(stage.zOrderCalls.filter(([name]) => name === 'setAlwaysOnTop').at(-1), ['setAlwaysOnTop', true, 'pop-up-menu']);
  const shapes = backdrop.updates.length;
  hand.down = false;
  advance(100);
  assert.ok(backdrop.updates.length > shapes);
  const sent = () => stage.webContents.messages.length;
  const before = sent();
  t.mock.timers.setTime(Date.now() + 5);
  ipcMain.emit('edgeDock:stageFrame', { sender: stage.webContents }, { onScreen: 1, painting: 1 });
  assert.ok(sent() > before, 'a painted frame asks for the next one');
  advance(700);
  assert.equal(backdrop.opacity, 0);
  noStageLeft();
});

for (const platform of ['darwin', 'win32']) {
  test(`the rail in sight is never told of cells its window has no room for on ${platform}`, async (t) => {
    const cells = Array.from({ length: 13 }, (_, index) => ({ id: `cell-${index}`, kind: 'provider', label: `Cell ${index}` }));
    const { fixture, advance, hand, rail } = await floatingFixture(t, 'top', { platform, cells });
    const told = [];
    const send = rail.webContents.send.bind(rail.webContents);
    rail.webContents.send = (channel, payload) => {
      if (channel === 'edgeDock:render' && inSight(rail)) {
        const { side, cellLayout: { tops, heights } } = payload;
        told.push({ along: ['top', 'bottom'].includes(side) ? rail.bounds.width : rail.bounds.height, end: tops.at(-1) + heights.at(-1) });
      }
      send(channel, payload);
    };
    assert.ok(rail.bounds.width > rail.bounds.height, 'it floats as it hung from the top');
    carryTo(fixture, advance, [inFrom('right', 15)]);
    hand.down = false;
    advance(1200);
    assert.equal(fixture.settings.edgeDockSide, 'right');
    assert.ok(rail.bounds.height > rail.bounds.width);
    assert.ok(told.length > 0);
    for (const { along, end } of told) assert.ok(end <= along, `a cell ends at ${end} in a window ${along} long`);
  });
}

test('the stage is closed only once the rail that took over is on screen', async (t) => {
  const { fixture, advance, hand, rail } = await floatingFixture(t, 'top');
  carryTo(fixture, advance, [inFrom('right', 15)]);
  hand.down = false;
  const stage = fixture.windowFor('stage');
  for (let elapsed = 0; elapsed < 500 && railOnScreen() !== stage; elapsed += 4) t.mock.timers.tick(4);
  assert.equal(railOnScreen(), stage);
  for (let elapsed = 0; elapsed < 1500 && railOnScreen() !== rail; elapsed += 4) t.mock.timers.tick(4);
  assert.deepEqual([railOnScreen(), stage.opacity, stage.destroyed], [rail, 0, false]);
  advance(80);
  assert.equal(stage.destroyed, false);
  advance(100);
  noStageLeft();
});

test('the Windows glass goes with the frame on screen, not with the one being painted', (t) => {
  const shapes = new Map();
  const windowsBackdrop = { attach(win, onMaterial) {
    onMaterial(true);
    return { update(shape) { shapes.set(win, shape.key); }, setOpacity() {}, reorder() {}, dispose() {} };
  } };
  const { fixture, advance, ipcMain } = passageFixture(t, { nativeGlass: true, windowsBackdrop });
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  advance(200);
  const stage = fixture.windowFor('stage');
  const sent = () => stage.webContents.messages.filter(({ channel }) => channel === 'edgeDock:shapeFrame').map(({ payload }) => payload);
  const settled = shapes.get(stage);
  const before = sent().at(-1).frame;
  fixture.screen.point = { x: 1110, y: 39 };
  for (let elapsed = 0; elapsed < 100 && sent().at(-1).frame === before; elapsed += 1) t.mock.timers.tick(1);
  const { frame } = sent().at(-1);
  assert.ok(frame > before);
  ipcMain.emit('edgeDock:stageFrame', { sender: stage.webContents }, { onScreen: before, painting: frame });
  assert.equal(shapes.get(stage), settled);
  ipcMain.emit('edgeDock:stageFrame', { sender: stage.webContents }, { onScreen: frame, painting: frame });
  assert.notEqual(shapes.get(stage), settled);
});

test('the Windows stage is on screen before a drag needs it and serves every one after it', (t) => {
  const { fixture, advance, hand, rail } = passageFixture(t);
  const [stage, ...others] = railWindows().filter((win) => win !== rail);
  assert.ok(FakeBrowserWindow.instances.indexOf(stage) >= 3, 'made once the rail is there');
  assert.deepEqual([others.length, stage.visible, stage.opacity, stage.ignoreMouse], [0, true, 0, true]);
  for (let round = 0; round < 3; round += 1) {
    carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
    assert.equal(railOnScreen(), stage);
    carryTo(fixture, advance, [[1168, 60], [1168, 300]]);
    advance(800);
    assert.equal(railOnScreen(), rail);
  }
  hand.down = false;
  advance(1000);
  assert.equal(stage.destroyed, false);
  assert.equal(stage.loads, 1);
  assert.equal(stage.zOrderCalls.filter((call) => call === 'showInactive').length, 1);
  noStageLeft();
});

test('the Windows stage is not made while the rail is still to appear', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false, load: false });
  t.after(() => fixture.controller.stop());
  const windows = () => FakeBrowserWindow.instances.length;
  advance(500);
  assert.equal(windows(), 3, 'its page is loading');
  fixture.windowFor('rail').webContents.emit('did-finish-load');
  advance(100);
  assert.equal(windows(), 3, 'it unfurls');
  fixture.paintRail();
  advance(1000);
  assert.equal(windows(), 4);
});

test('the Windows rail waits for the glass of its stage', (t) => {
  const attached = new Map();
  const windowsBackdrop = { attach(win, onMaterial) {
    attached.set(win, onMaterial);
    return { update() {}, setOpacity() {}, reorder() {}, dispose() {} };
  } };
  const { fixture, advance, rail } = passageFixture(t, { nativeGlass: true, windowsBackdrop });
  attached.get(rail)(true);
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  assert.equal(railOnScreen(), rail, 'until then the stage would be a dark plate');
  const stage = fixture.windowFor('stage');
  attached.get(stage)(true);
  advance(100);
  assert.equal(railOnScreen(), stage);
  assert.equal(sentPayload(stage, 'rail').glass, true);
});

test('without its helper the Windows stage takes over on its tint as fast as ever', (t) => {
  const windowsBackdrop = createWindowsDockBackdrop({ app: { isPackaged: false }, platform: 'win32', release: '10.0.22631', helperPath: '/none.exe', exists: () => false });
  const { fixture, advance } = passageFixture(t, { nativeGlass: true, windowsBackdrop });
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  const stage = fixture.windowFor('stage');
  assert.equal(railOnScreen(), stage);
  assert.equal(sentPayload(stage, 'rail').glass, false);
});

test('a Windows stage that loses its glass at rest is not waited for on that account', (t) => {
  const windowsBackdrop = { attach: () => ({ update() {}, setOpacity() {}, reorder() {}, dispose() {} }) };
  const { fixture, advance, hand, rail } = passageFixture(t, { nativeGlass: true, windowsBackdrop });
  hand.down = false;
  advance(400);
  const stage = fixture.windowFor('stage');
  fixture.settings.edgeDockWindowsBackdrop = 'transparent';
  fixture.controller.sync();
  hand.down = true;
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 32, grabOffsetY: fixture.screen.point.y - rail.bounds.y, gestureId: 8 });
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  assert.equal(railOnScreen(), stage);
});

test('the page of the Windows stage is told when nobody sees it, and before it is painted again', (t) => {
  const { fixture, advance, hand, rail } = passageFixture(t);
  const stage = railWindows().find((win) => win !== rail);
  const told = () => stage.webContents.messages.filter(({ channel }) => ['edgeDock:visibility', 'edgeDock:paintRequest'].includes(channel))
    .map(({ channel, payload }) => channel === 'edgeDock:visibility' ? payload.hidden : 'paint');
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  assert.deepEqual(told(), [false, 'paint']);
  carryTo(fixture, advance, [[1168, 60], [1168, 300]]);
  hand.down = false;
  advance(1000);
  assert.deepEqual(told(), [false, 'paint', true]);
  hand.down = true;
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 32, grabOffsetY: fixture.screen.point.y - rail.bounds.y, gestureId: 8 });
  carryTo(fixture, advance, [[1168, 60], [1130, 39]]);
  assert.deepEqual(told(), [false, 'paint', true, false, 'paint']);
});

test('the Windows window taking over is painted unseen, above the one that goes', (t) => {
  const asked = [];
  const { fixture, advance } = passageFixture(t, { onPaintRequest: (webContents) => {
    const win = railWindows().find((candidate) => candidate.webContents === webContents);
    const other = railWindows().find((candidate) => candidate !== win);
    asked.push([win.surface, win.opacity > 0 && !inSight(win), FakeBrowserWindow.zOrder.indexOf(win) > FakeBrowserWindow.zOrder.indexOf(other)]);
  } });
  carryTo(fixture, advance, [[1168, 60], [1130, 39], [1100, 39], [700, 39]]);
  advance(100);
  assert.deepEqual(asked, [['stage', true, true], ['rail', true, true]]);
});

test('a rail on the move puts its button away once, not on every frame', (t) => {
  const { fixture, advance } = passageFixture(t, { canRefreshLimits: () => true });
  const peek = fixture.windowFor('peek');
  carryTo(fixture, advance, [[1168, 60]]);
  const before = peek.opacityChanges.length;
  carryTo(fixture, advance, [[1130, 39], [1100, 39], [900, 39]]);
  assert.ok(peek.opacityChanges.length - before <= 1, `${peek.opacityChanges.length - before} times`);
});

for (const cells of [1, 10, 12]) for (const [from, to] of [['right', 'bottom'], ['bottom', 'left']]) {
  test(`${cells} rings stay inside the native outline while a rail flows from ${from} to ${to}`, async (t) => {
    const { fixture, advance, hand, masks } = await floatingFixture(t, from, {
      cells: Array.from({ length: cells }, (_, index) => ({ id: `p${index}`, kind: 'provider', label: `P${index}`, remainingPercent: 50 })) });
    carryTo(fixture, advance, [inFrom(to, 15)]);
    advance(200);
    const frames = recordPosedRail(masks);
    hand.down = false;
    advance(700);
    assert.ok(frames.filter(({ seen }) => seen).length >= 12);
    for (const [index, { slack, seen }] of frames.entries()) if (seen) assert.ok(slack >= 3, `frame ${index}: ${slack.toFixed(1)}px`);
    assert.equal(frames.findLast(({ seen }) => seen).exact, true);
  });
}

test('a cancelled drag takes the preview away and puts the rail back', async (t) => {
  const { fixture, advance, rail, windowFor, placements } = await floatingFixture(t, 'bottom', { primaryButtonDown: () => null });
  carryTo(fixture, advance, [inFrom('right', 15)]);
  advance(200);
  const ghost = windowFor('ghost');
  assert.equal(ghost.opacity, 1);
  fixture.ipcMain.emit('edgeDock:dragCaptureLost', { sender: rail.webContents }, { gestureId: 7 });
  advance(600);
  assert.equal(ghost.destroyed, true);
  assert.equal(placements.length, 0);
  assert.equal(sentPayload(rail, 'rail').side, 'bottom');
  assert.equal(rail.bounds.y + rail.bounds.height, 900);
});

test('stopping the dock mid-drag leaves no preview behind', async (t) => {
  const { fixture, advance, windowFor } = await floatingFixture(t, 'bottom');
  carryTo(fixture, advance, [inFrom('right', 15)]);
  const ghost = windowFor('ghost');
  fixture.controller.stop();
  assert.equal(ghost.destroyed, true);
});

test('a drag that never floats makes no preview window', (t) => {
  const { fixture, advance } = passageFixture(t, { platform: 'darwin' });
  carryTo(fixture, advance, [[1168, 200]]);
  assert.equal(FakeBrowserWindow.instances.some((win) => win.surface === 'ghost'), false);
});

test('a rail let go over the Dock comes to rest above it', async (t) => {
  const { fixture, advance, hand, rail, windowFor, settings } = await floatingFixture(t, 'right');
  // Held by its second cell; its own end is over the Dock, far from any edge.
  carryTo(fixture, advance, [[600, 780]]);
  assert.ok(rail.bounds.y + rail.bounds.height > WORK_AREA.height, 'it follows the hand there');
  assert.equal(windowFor('ghost')?.visible, false);
  hand.down = false;
  advance(600);
  assert.ok(inside(WORK_AREA, rail.bounds));
  assert.notEqual(settings.edgeDockFloatingX, null);
});

test('on Windows the preview and the edges stay clear of the taskbar', async (t) => {
  const { fixture, advance, hand, rail, windowFor } = await floatingFixture(t, 'right', { platform: 'win32' });
  carryTo(fixture, advance, [[600, 840]]);
  advance(200);
  const ghost = windowFor('ghost');
  assert.equal(ghost.opacity, 1);
  assert.equal(ghost.bounds.y + ghost.bounds.height, 860);
  assert.deepEqual(ghost.zOrderCalls.find(([name]) => name === 'setAlwaysOnTop'), ['setAlwaysOnTop', true, 'pop-up-menu']);
  assert.equal(ghost.ignoreMouse, true);
  hand.down = false;
  advance(600);
  assert.equal(sentPayload(rail, 'rail').side, 'bottom');
  assert.equal(rail.bounds.y + rail.bounds.height, 860);
  assert.ok(rail.region.length > 0, 'the native region is back');
});

for (const [from, pull] of [['bottom', [[600, 430], [1185, 700]]], ['right', [[600, 430], [1000, 15]]], ['right', [[1168, 60], [1130, 39], [600, 430]]]]) {
  test(`a rail from the ${from} edge carried by ${pull.map((point) => point.join(',')).join(' to ')} never folds over itself or drops a cell`, async (t) => {
    const masks = [];
    const { fixture, advance, hand } = passageFixture(t, { platform: 'darwin', nativeGlass: true, settings: { edgeDockSide: from, edgeDockOffset: 0.5 },
      onRailMask: (commands) => masks.push(commands), onStageReport: (...report) => masks.onReport?.(...report) });
    const frames = recordPosedRail(masks);
    for (const point of pull) {
      carryTo(fixture, advance, [point]);
      advance(100);
      await settled();
    }
    hand.down = false;
    advance(600);
    assert.ok(frames.length > 10);
    for (const [index, { polygon, cells }] of frames.entries()) {
      assert.equal(crossesItself(polygon), false, `frame ${index} crosses itself`);
      for (const cell of cells) assert.ok(depthInside(polygon, [cell.x, cell.y]) >= 24, `frame ${index}: a cell is ${depthInside(polygon, [cell.x, cell.y]).toFixed(1)} inside`);
    }
  });
}

test('reduced motion shows the preview at once and docks without a frame in between', async (t) => {
  const { fixture, advance, hand, rail, masks, windowFor } = await floatingFixture(t, 'bottom', { prefersReducedMotion: () => true });
  const frames = recordPosedRail(masks);
  carryTo(fixture, advance, [inFrom('right', 15)]);
  const ghost = windowFor('ghost');
  const preview = { ...ghost.bounds };
  assert.deepEqual([...new Set(ghost.opacityChanges)], [0, 1]);
  assert.equal(sentPayload(rail, 'rail').side, 'bottom', 'still as it was in the hand');
  hand.down = false;
  advance(150);
  // The stage only covers for its own window while that turns over, at rest already.
  for (const { polygon } of frames) {
    const at = (axis) => polygon.map((point) => point[axis]);
    const box = [Math.min(...at(0)), Math.min(...at(1)), Math.max(...at(0)) - Math.min(...at(0)), Math.max(...at(1)) - Math.min(...at(1))];
    for (const [index, value] of [preview.x, preview.y, preview.width, preview.height].entries()) assert.ok(Math.abs(box[index] - value) < 0.01, `${box}`);
  }
  assert.ok(frames.length > 0);
  assert.deepEqual(rail.bounds, preview);
  assert.equal(railOnScreen(), rail);
  assert.equal(sentPayload(rail, 'rail').side, 'right');
  assert.equal(ghost.destroyed, true);
});

test('reduced motion swaps edges at the corner without wrapping it', (t) => {
  const advance = mockDockClock(t);
  let down = true;
  const fixture = createFixture({ primaryButtonDown: () => down });
  t.after(() => fixture.controller.stop());
  const rail = fixture.windowFor('rail');
  fixture.screen.point = { x: 1168, y: rail.bounds.y + 100 };
  fixture.ipcMain.emit('edgeDock:dragStart', { sender: rail.webContents }, { grabOffsetX: 32, grabOffsetY: 100, gestureId: 7 });
  const from = rail.webContents.messages.length;
  carryTo(fixture, advance, [[1168, 60], [1040, 39], [700, 39]]);
  down = false;
  advance(32);
  const shapes = rail.webContents.messages.slice(from).map(({ payload }) => payload?.shape).filter(Boolean);
  assert.ok(shapes.length > 0 && shapes.every(({ cells }) => !cells));
  assert.equal(fixture.settings.edgeDockSide, 'top');
  assert.equal(rail.bounds.height, 78);
});

test('an edge chosen in Settings leaves the old edge before it arrives at the new one', (t) => {
  const advance = mockDockClock(t);
  const fixture = createFixture({ prefersReducedMotion: () => false });
  t.after(() => fixture.controller.stop());
  fixture.paintRail();
  advance(700);
  const rail = fixture.windowFor('rail');
  const old = { ...rail.bounds };
  fixture.settings.edgeDockSide = 'bottom';
  fixture.controller.sync();
  advance(48);
  assert.deepEqual(rail.bounds, old, 'it folds away where it is');
  assert.ok(rail.opacity < 1);
  advance(400);
  fixture.paintRail();
  advance(700);
  assert.equal(rail.opacity, 1);
  assert.equal(rail.bounds.y + rail.bounds.height, 860);
  assert.equal(sentPayload(rail, 'rail').side, 'bottom');

  // A second choice during the change wins.
  fixture.settings.edgeDockSide = 'left';
  fixture.controller.sync();
  advance(32);
  fixture.settings.edgeDockSide = 'top';
  fixture.controller.sync();
  advance(1200);
  assert.equal(rail.bounds.y, 0);
  assert.equal(rail.bounds.height, 78);
  assert.equal(rail.opacity, 1);
});

test('all-displays mode keeps a different edge on each display', (t) => {
  const displays = [
    { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1200, height: 900 }, workArea: { x: 0, y: 0, width: 1200, height: 860 } },
    { id: 2, scaleFactor: 1, bounds: { x: -1600, y: -200, width: 1600, height: 1000 }, workArea: { x: -1600, y: -200, width: 1600, height: 960 } }
  ];
  const fixture = createFixture({ displays, settings: { edgeDockAllDisplays: true, edgeDockAllDisplaysSide: 'top',
    edgeDockDisplayPlacements: { 2: { side: 'bottom', offset: 0.5, floatingX: null } } } });
  t.after(() => fixture.controller.stop());
  const rails = FakeBrowserWindow.instances.filter((win) => !win.destroyed && win.surface === 'rail').map((win) => win.bounds);
  assert.deepEqual(rails.map(({ y, height }) => [y, height]), [[0, 78], [760 - 78, 78]]);
  assert.ok(inside(displays[1].workArea, rails[1]));
});

test('a crowded rail shrinks to show its last cell on every edge, and its card stays readable', () => {
  for (const side of ['left', 'right', 'top', 'bottom']) {
    const fixture = createFixture({ settings: { edgeDockSide: side },
      cells: Array.from({ length: 36 }, (_, index) => ({ id: `p${index}`, kind: 'provider', label: `P${index}`, remainingPercent: 50 })) });
    const rail = fixture.windowFor('rail');
    const { cellLayout, zoom } = sentPayload(rail, 'rail');
    const end = (cellLayout.tops[35] + cellLayout.heights[35]) * zoom;
    assert.ok(zoom < 1);
    assert.ok(end <= Math.max(rail.bounds.width, rail.bounds.height), side);
    assert.ok(inside({ x: 0, y: 0, width: 1200, height: 860 }, rail.bounds));
    fixture.ipcMain.emit('edgeDock:click', { sender: rail.webContents }, { cellIndex: 35 });
    assert.equal(sentPayload(fixture.windowFor('bubble'), 'bubble').zoom, 1, side);
    fixture.controller.stop();
  }
});
