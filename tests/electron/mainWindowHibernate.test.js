'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { popoverBlurMatchesPress, popoverToggleAction, trayToggleAction } = require('../../src/electron/trayModeSettings.mts');
const { windowToggleShortcutAction } = require('../../src/electron/windowShortcut');
const { shouldQuitOnWindowClosed } = require('../../src/electron/windowLifecycle');

const electronDir = path.join(__dirname, '../../src/electron');
const main = fs.readFileSync(path.join(electronDir, 'main.js'), 'utf8');
const section = (first, next) => main.slice(main.indexOf(first), main.indexOf(next, main.indexOf(first)));

function fixture(platform = 'linux', configure = null) {
  const timers = new Set();
  const windows = new Set();
  const summons = [];
  const surfaceEvents = [];
  const app = new EventEmitter();
  const powerMonitor = new EventEmitter();
  let quits = 0;
  let trayPaints = 0;
  let mainWindowsCreated = 0;
  app.quit = () => { quits += 1; };
  class Window extends EventEmitter {
    constructor(options) {
      super();
      windows.add(this);
      this.options = options;
      this.visible = false;
      this.bounds = { width: options.width, height: options.height };
      this.rendererId = 17;
      this.url = 'file:///fixture.html';
      this.loading = false;
      this.crashed = false;
      const events = new EventEmitter();
      const loadQueries = [];
      let pageDestroyed = false;
      this.webContents = Object.assign(events, {
        loadQueries,
        getProcessId: () => this.rendererId,
        getOSProcessId: () => this.rendererId,
        executeJavaScript: async () => true,
        getURL: () => this.url,
        isLoadingMainFrame: () => this.loading,
        isDestroyed: () => pageDestroyed,
        close: () => { pageDestroyed = true; },
        isCrashed: () => this.crashed,
        /** @param {string} channel */
        send: channel => events.emit(channel, {}),
        setWindowOpenHandler() {},
        /** @param {string} _file @param {{ query: Record<string, string> }} loadOptions */
        loadFile: (_file, loadOptions) => {
          loadQueries.push(loadOptions.query);
          return Promise.resolve();
        }
      });
    }
    get query() { return this.webContents.loadQueries.at(-1); }
    isDestroyed() { return !windows.has(this); }
    isVisible() { return this.visible; }
    isFocused() { return this.visible; }
    focus() {}
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = bounds; }
    show() { this.visible = true; if (!this.silentVisibility) this.emit('show'); }
    hide() { this.visible = false; if (!this.silentVisibility) this.emit('hide'); }
    isMinimized() { return false; }
    setBackgroundColor(color) { this.backgroundColors = [...(this.backgroundColors || []), color]; }
    destroy() {
      windows.delete(this);
      if (![...windows].some(win => win.webContents === this.webContents)) this.webContents.close();
      this.emit('closed');
      if (!windows.size) app.emit('window-all-closed');
    }
  }
  const controller = kind => ({
    owns: win => win.kind === kind,
    isInteracting: () => false,
    isRunning: () => [...windows].some(win => win.kind === kind),
    setAppearance() {},
    stop(options = {}) {
      surfaceEvents.push(`${kind}:stop${options.preserveSummary ? ':preserveSummary' : ''}`);
      for (const win of windows) if (this.owns(win)) win.destroy();
    },
    sync() {
      surfaceEvents.push(`${kind}:sync`);
      const win = new Window({});
      win.kind = kind;
    }
  });
  const edgeDockController = controller('dock');
  const notchController = {
    ...controller('notch'),
    isBlurWindow: win => win.kind === 'notch-blur',
    setLocked: value => surfaceEvents.push(`notch:locked:${value}`)
  };
  const context = vm.createContext({
    app, powerMonitor, path, console, performance, __dirname: electronDir, process: { platform },
    trayFocus: { enable() {} },
    mainWindow: null, quitRequested: false, lastRendererStatsFingerprint: 'old',
    previewZoomFactor: null,
    idleHeapCollector: null, pluginRuntime: null,
    rendererSnapshots: require('../../src/electron/statsPublisher').createRendererSnapshots({ source: () => 1 }),
    settings: { trayMode: true, showTrayIcon: true, notchEnabled: true, zoomFactor: 1.25 },
    BrowserWindow: class extends Window {
      constructor(options) { super(options); mainWindowsCreated += 1; }
    },
    BaseWindow: { getAllWindows: () => [...windows] },
    webContents: { getAllWebContents: () => [...windows].map(win => win.webContents) },
    edgeDockController, notchController,
    limitsHistoryController: {
      isIdleWindow: win => win.kind === 'parked-history',
      hide() {},
      dispose() {
        for (const win of windows) if (this.isIdleWindow(win)) win.destroy();
      }
    },
    ensureTray: () => true, updateTrayDisplay() {}, destroyTray() {},
    suspendWindowMaximized() {}, setWindowMaximizable() {},
    ensureEdgeDockController: () => edgeDockController,
    ensureNotchController: () => notchController,
    canUseEdgeDock: () => true, edgeDockAppearance() {}, edgeDockStats() {},
    dockSessionExpiry: { schedule() {}, cancel() { context.cancelledExpiry = true; } },
    updateDesktopLiveRate() {}, edgeDockHasCurrentManualStats: () => false, latestStatsMatchCurrentSource: () => false,
    syncPluginQuotaSurfaceDemand() {}, dockAppearancePreview: null,
    ipcMain: new EventEmitter(),
    DEFAULT_WINDOW: { width: 340, height: 650 }, WINDOW_LIMITS: {},
    floatingBubbleState: { collapsed: false }, mainWindowChrome: {}, rendererViewState: { breakdown: 'limits' },
    tray: { isDestroyed: () => false, setTitle() {}, setToolTip() {}, setImage() { trayPaints += 1; } },
    recentPopoverBlur: null, suppressNextBlurHide: false,
    refreshTrayContextMenu() {}, desktopQuotaStats() {}, electronPresentationStats() {}, latestStats: null,
    normalizeCurrency() {}, compactTokenDisplayOptions() {}, formatTrayText: () => '0',
    trayLayoutApi: require('../../src/shared/trayLayout'), trayIconSources: new WeakMap(),
    isBarsTrayIconMode: () => false, providerTrayIcons: {}, trayShowsTitle: () => platform === 'darwin',
    pickUsageTrayIconId() {}, getDefaultTrayIcon() {},
    pluginWindowActions: { hide: win => win.hide() }, popoverBlurMatchesPress, popoverToggleAction, trayToggleAction, windowToggleShortcutAction,
    activateWindowAction: () => 'none', shouldQuitOnWindowClosed,
    ...require('../../src/electron/statsPushPolicy'),
    isGeneratedTrayIconMode: require('../../src/shared/trayText').isGeneratedTrayIconMode,
    keepIntendedSize: require('../../src/electron/windowState').keepIntendedSize,
    popoverBounds: (_tray, width, height, { clickPoint }) => ({ width, height, x: clickPoint?.x }),
    restoredBounds: () => ({ width: 420, height: 660 }),
    clampZoom: value => value, applyZoomFactor() {}, ensureSettingsLoaded() {}, skipTaskbarForSettings: () => true,
    createRetainedWindow: (_electron, options, previous) => {
      const win = new Window(options);
      if (previous) win.webContents = previous.webContents;
      return win;
    },
    WebContentsView: {},
    mainWindowReplacementTask: Promise.resolve(), mainWindowReplacementEpoch: 0,
    captureRetainedWindowState: async () => {}, restoreRetainedWindowState: async () => {},
    windowsBackdropFallback: () => false, windowsAppliedBackdrop: () => 'acrylic',
    handoffWindow: require('../../src/electron/windowLifecycle').handoffWindow,
    restoreWindowMaximized() {},
    refreshWindowsBackdrop() {}, stopFloatingBubbleAutoCollapseTimer() {},
    appWindowIcon: () => ({}), floatingBubbleWindowChrome: () => ({}),
    floatingBubbleInitialRendererQuery: (_state, { viewState }) => ({ breakdown: viewState.breakdown }),
    applyMacActivationPolicy() {}, applyMacSpaceBehavior() {}, suppressLinuxSystemContextMenu() {},
    applyWindowsChrome(win, options) { win.windowsChrome = options; },
    applyWindowSettings() {}, attachNativeMaterialVisibility() {}, applyNativeMaterial() {},
    syncTaskbarZOrder() {}, stopTaskbarZOrderKeeper() {}, syncPluginWindowVisibility() {}, handleZoomShortcut() {},
    scheduleMainWindowShowSync() {}, sendFloatingBubbleState() {}, sendMainWindowVisibility() {},
    restoreWindowMaximizedForReveal: () => false, revealWindow: win => win.show(),
    sendMainWindowEvent: channel => summons.push(channel),
    sendDesktopLiveRateToWidget: () => summons.push('liveRate:push'),
    setTimeout(callback, ms) {
      const timer = { callback, ms, unref() { this.unrefed = true; } };
      timers.add(timer);
      return timer;
    },
    clearTimeout: timer => timers.delete(timer),
    setImmediate(callback) { timers.add({ callback, ms: 0 }); }
  });
  vm.runInContext([
    section('const MAIN_WINDOW_HIBERNATE_MS', 'function stopPersistBoundsTimer('),
    section('function intendedWindowBounds(', 'function applyZoomFactor('),
    section('function rendererHiddenStatsNeeded(', 'function mainWindowStatsPushWanted('),
    section('function updateTrayDisplay(', 'function recordDiagnosticEvent('),
    section('function setTrayContentFromMenu(', 'function setEdgeDockFromMenu('),
    section('function showPopover(', 'function currentWindowToggleShortcutStatus('),
    section('function canUseNotch(', '// The dock renderer'),
    section('function syncDockSurfaces(', 'function sendStatsPresentationToRenderer('),
    section('function handleWindowToggleShortcut(', 'function trayMenuLocale('),
    section('function enterTrayMode(', 'const sourceLifecycle'),
    section('function loadWindowFile(', 'function handleZoomShortcut('),
    section('function replaceMainWindow(', 'function discardFailedDashboardWindow('),
    section("app.on('activate',", '  startPluginRuntime();'),
    section('function suspendScreenUi(', 'app.whenReady().then('),
    section("powerMonitor.on('lock-screen', suspendScreenUi)", 'void sessionProxy.apply()'),
    section("app.on('second-instance'", '// Every window shares')
  ].join('\n'), context);
  context.shouldCreateTray = require('../../src/electron/trayModeSettings.mts').shouldCreateTray;
  if (configure) configure(context);
  context.startMainWindow();
  const original = context.mainWindow;
  return {
    context, original, windows, summons, app, powerMonitor, surfaceEvents, quits: () => quits,
    trayPaints: () => trayPaints, mainWindowsCreated: () => mainWindowsCreated,
    suspended: () => vm.runInContext('screenUiSuspended', context),
    addWindow(kind) {
      const win = new Window({});
      win.kind = kind;
      return win;
    },
    timer: ms => [...timers].find(timer => timer.ms === ms),
    fire(ms) {
      const timer = this.timer(ms);
      assert.ok(timer, `expected a ${ms} ms timer`);
      timers.delete(timer);
      return timer.callback();
    }
  };
}

const HIBERNATE_MS = 600_000;
const RETRY_MS = 60_000;

test('a Windows window created too large is brought back to the size it was asked for', () => {
  const bounds = { x: 653, y: 165, width: 420, height: 660 };
  const f = fixture('win32', context => {
    const create = context.createRetainedWindow;
    context.restoredBounds = () => bounds;
    context.createRetainedWindow = (...args) => {
      const win = create(...args);
      win.bounds = { ...bounds, width: win.bounds.width + 8, height: win.bounds.height + 6 };
      return win;
    };
  });
  assert.deepEqual({ ...f.original.getBounds() }, bounds);
});

test('switching Windows tray mode changes hosts without reloading the page', async () => {
  const { context, original, summons, windows } = fixture('win32', ctx => { ctx.settings.trayMode = false; });
  original.show();
  const page = original.webContents;
  assert.equal(page.loadQueries.length, 1);
  assert.equal(original.options.transparent, true);
  assert.equal(original.windowsChrome.disableTransitions, false);

  context.settings.trayMode = true;
  context.enterTrayMode();
  context.showPopover({ x: 50 }, true);
  context.showPopover({ x: 75 });
  await context.mainWindowReplacementTask;
  const trayHost = context.mainWindow;
  assert.equal(trayHost.options.transparent, false);
  assert.equal(trayHost.options.backgroundColor, '#00000000');
  assert.equal(trayHost.windowsChrome.disableTransitions, true);
  assert.equal(trayHost.webContents, page);
  assert.equal(page.loadQueries.length, 1, 'entering tray mode must keep the page loaded');
  assert.equal(trayHost.isVisible(), true);
  assert.equal(trayHost.getBounds().x, 75);
  assert.deepEqual(summons, ['window:summoned']);
  assert.equal(original.isDestroyed(), true);
  assert.equal(page.isDestroyed(), false);

  context.settings.trayMode = false;
  context.exitTrayMode();
  await context.mainWindowReplacementTask;
  const next = context.mainWindow;
  assert.equal(next.options.transparent, true);
  assert.equal(next.windowsChrome.disableTransitions, false);
  assert.equal(next.webContents, page);
  assert.equal(page.loadQueries.length, 1, 'leaving tray mode must keep the page loaded');
  assert.equal(next.isVisible(), true);
  assert.equal(next.getBounds().width, 420);
  assert.equal(trayHost.isDestroyed(), true);
  assert.equal(page.isDestroyed(), false);
  assert.equal(windows.size, 1);
  next.destroy();
  assert.equal(page.isDestroyed(), true);
});

test('a second Windows tray click cancels an open queued during host replacement', async () => {
  const { context, original } = fixture('win32', ctx => { ctx.settings.trayMode = false; });
  original.show();
  context.tray.isPointerOverIcon = () => true;
  let finishCapture;
  context.captureRetainedWindowState = () => new Promise(resolve => { finishCapture = resolve; });

  context.settings.trayMode = true;
  context.enterTrayMode();
  context.handleTrayToggle(context.tray, { x: 50 });
  await Promise.resolve();
  context.handleTrayToggle(context.tray, { x: 75 });
  finishCapture();
  await context.mainWindowReplacementTask;
  const trayHost = context.mainWindow;
  assert.equal(trayHost.options.transparent, false);
  assert.equal(trayHost.isVisible(), false);

  context.handleTrayToggle(context.tray, { x: 90 });
  assert.equal(trayHost.isVisible(), true);
  assert.equal(trayHost.getBounds().x, 90);
});

test('the Windows shortcut can hide a regular window before its host replacement completes', async () => {
  const { context, original } = fixture('win32');
  let finishCapture;
  context.captureRetainedWindowState = () => new Promise(resolve => { finishCapture = resolve; });

  context.settings.trayMode = false;
  context.exitTrayMode();
  await Promise.resolve();
  context.handleWindowToggleShortcut();
  finishCapture();
  await context.mainWindowReplacementTask;

  const desktopHost = context.mainWindow;
  assert.equal(desktopHost.options.transparent, true);
  assert.equal(desktopHost.webContents, original.webContents);
  assert.equal(desktopHost.isVisible(), false);
  context.handleWindowToggleShortcut();
  assert.equal(desktopHost.isVisible(), true);
});

for (const [description, hideWithShortcut] of [
  ['opens the regular host', false],
  ['keeps the regular host hidden if the shortcut cancels its reveal', true]
]) {
  test(`leaving Windows tray mode during its initial load ${description}`, async () => {
    const { context, original, windows } = fixture('win32');
    original.destroy();
    context.mainWindow = null;
    context.showPopover();
    const loading = context.mainWindow;
    assert.equal(loading.options.transparent, false);
    context.settings.trayMode = false;
    context.exitTrayMode();
    assert.equal(loading.isVisible(), false);
    if (hideWithShortcut) context.handleWindowToggleShortcut();
    context.ipcMain.emit('window:appearanceReady', { sender: loading.webContents });
    await context.mainWindowReplacementTask;
    assert.equal(context.mainWindow.options.transparent, true);
    assert.equal(context.mainWindow.webContents, loading.webContents);
    assert.equal(loading.webContents.isDestroyed(), false);
    assert.equal(loading.webContents.loadQueries.length, 1, 'initial-load replacement must not reload the page');
    assert.equal(context.mainWindow.isVisible(), !hideWithShortcut);
    assert.equal(windows.size, 1);
  });
}

test('screen lock destroys the tray UI and unlock rebuilds the dock and notch while keeping main hibernated', () => {
  const run = fixture('darwin');
  const { context, original, powerMonitor } = run;
  for (const kind of ['dock', 'notch', 'parked-history']) run.addWindow(kind);
  original.hide();
  assert.ok(run.timer(HIBERNATE_MS));
  context.rendererHiddenStatsNeeded = () => true;
  powerMonitor.emit('lock-screen');
  assert.equal(run.suspended(), true);
  assert.equal(context.cancelledExpiry, true);
  assert.equal(run.timer(HIBERNATE_MS), undefined);
  assert.equal(original.isDestroyed(), true);
  assert.equal(context.mainWindow, null);
  assert.equal(run.windows.size, 0);
  assert.deepEqual(run.surfaceEvents, ['notch:locked:true', 'dock:stop', 'notch:stop:preserveSummary']);

  powerMonitor.emit('unlock-screen');
  assert.equal(run.suspended(), false);
  assert.equal(context.mainWindow, null);
  assert.equal(run.trayPaints(), 1);
  assert.deepEqual(run.surfaceEvents.slice(3), ['notch:locked:false', 'notch:sync', 'dock:sync']);
  assert.deepEqual([...run.windows].map(win => win.kind), ['notch', 'dock']);
  context.updateTrayDisplay();
  assert.ok(context.mainWindow, 'live artwork can resume on the next ordinary tray update');
  assert.equal(context.mainWindow.isVisible(), false);
});

test('a macOS main window rebuilt after screen lock restores its transparent canvas before reveal', () => {
  const run = fixture('darwin');
  const { context, powerMonitor } = run;
  for (const kind of ['dock', 'notch']) run.addWindow(kind);
  powerMonitor.emit('lock-screen');
  powerMonitor.emit('unlock-screen');
  context.handleTrayToggle(null, { x: 35 }, false, false, true);
  const next = context.mainWindow;
  assert.equal(next.backgroundColors, undefined);
  next.webContents.emit('did-finish-load');
  assert.deepEqual(next.backgroundColors, ['#00000000']);
  assert.equal(next.visible, false);
  context.ipcMain.emit('window:appearanceReady', { sender: next.webContents });
  assert.equal(next.visible, true);
  next.webContents.emit('did-finish-load');
  assert.deepEqual(next.backgroundColors, ['#00000000', '#00000000'], 'a reload restores it again');
});

test('a Linux main window rebuilt after hibernation restores its transparent canvas before reveal', async () => {
  const run = fixture('linux');
  const { context } = run;
  run.addWindow('parked-history');
  run.original.hide();
  await run.fire(HIBERNATE_MS);
  assert.equal(context.mainWindow, null);
  context.handleTrayToggle(null, { x: 35 }, false, false, true);
  const next = context.mainWindow;
  assert.equal(next.backgroundColors, undefined);
  next.webContents.emit('did-finish-load');
  assert.deepEqual(next.backgroundColors, ['#00000000']);
  assert.equal(next.visible, false);
  context.ipcMain.emit('window:appearanceReady', { sender: next.webContents });
  assert.equal(next.visible, true);
  next.webContents.emit('did-finish-load');
  assert.deepEqual(next.backgroundColors, ['#00000000', '#00000000'], 'a reload restores it again');
});

test('reloading retained Windows contents replays the speed card after a host transfer', () => {
  const { context, original, addWindow, summons } = fixture('win32');
  context.settings.showLiveTokenRate = true;
  const next = addWindow('widget');
  next.webContents = original.webContents;
  context.mainWindow = next;
  original.destroy();
  next.webContents.emit('did-finish-load');
  assert.deepEqual(summons, ['liveRate:push']);
  context.mainWindow = addWindow('widget');
  next.webContents.emit('did-finish-load');
  assert.deepEqual(summons, ['liveRate:push'], 'a detached page cannot replay to the new widget');
});

test('a dependent window preserves the UI and keeps the existing Notch lock behavior', () => {
  for (const kind of ['dashboard', 'limits-history', 'plugin-page']) {
    const run = fixture('darwin');
    run.addWindow(kind);
    run.powerMonitor.emit('lock-screen');
    assert.equal(run.suspended(), false, kind);
    assert.equal(run.context.mainWindow, run.original, kind);
    run.powerMonitor.emit('unlock-screen');
    assert.deepEqual(run.surfaceEvents, ['notch:locked:true', 'notch:locked:false'], kind);
    assert.equal(run.trayPaints(), 0, kind);
  }
});

test('tray updates, settings sync and show entry points do not recreate pages while suspended', () => {
  const run = fixture('darwin');
  const { context } = run;
  run.original.show();
  run.powerMonitor.emit('lock-screen');
  assert.equal(run.original.isVisible(), false);
  context.rendererHiddenStatsNeeded = () => true;
  context.updateTrayDisplay();
  context.syncDockSurfaces();
  context.showPopover();
  context.focusExistingWindow();
  context.handleTrayToggle();
  context.handleWindowToggleShortcut();
  run.app.emit('activate');
  run.app.emit('second-instance');
  run.fire(0);
  assert.equal(run.mainWindowsCreated(), 1);
  assert.equal(run.windows.size, 0);
  assert.equal(context.mainWindow, null);

  run.powerMonitor.emit('unlock-screen');
  context.handleTrayToggle();
  assert.equal(run.mainWindowsCreated(), 2);
  const next = context.mainWindow;
  context.ipcMain.emit('window:appearanceReady', { sender: next.webContents });
  assert.equal(next.isVisible(), true);
});

test('screen lock skips Windows and Linux tray mode and macOS non-tray mode', () => {
  for (const [platform, trayMode] of [['win32', true], ['linux', true], ['darwin', false]]) {
    const run = fixture(platform);
    run.context.settings.trayMode = trayMode;
    run.original.show();
    run.powerMonitor.emit('lock-screen');
    run.powerMonitor.emit('unlock-screen');
    assert.equal(run.suspended(), false, platform);
    assert.equal(run.context.mainWindow, run.original, platform);
    assert.equal(run.original.isVisible(), true, platform);
    assert.deepEqual(run.surfaceEvents, ['notch:locked:true', 'notch:locked:false'], platform);
  }
});

test('explicit popover hide and show manage the timer without native visibility events', () => {
  const run = fixture('darwin');
  run.original.silentVisibility = true;
  run.original.visible = true;
  run.context.hidePopover();
  assert.ok(run.timer(HIBERNATE_MS));
  run.context.showPopover();
  assert.equal(run.timer(HIBERNATE_MS), undefined);
});

test('native hide re-arms an unrefed one-shot and showing, focusing or restoring cancels it', () => {
  for (const cancel of ['show', 'focus', 'restore', 'replacement']) {
    const run = fixture();
    assert.equal(run.timer(HIBERNATE_MS)?.unrefed, true, 'tray startup arms hibernation');
    run.original.show();
    assert.equal(run.timer(HIBERNATE_MS), undefined, 'show cancels startup hibernation');
    run.original.hide();
    assert.equal(run.timer(HIBERNATE_MS)?.unrefed, true);
    if (cancel === 'replacement') {
      run.context.createWindow();
      assert.ok(run.timer(HIBERNATE_MS), 'the replacement arms its own startup timer');
    } else {
      run.original.emit(cancel);
      assert.equal(run.timer(HIBERNATE_MS), undefined, cancel);
    }
  }
});

test('a tray window that is never shown still hibernates after the quiet period', async () => {
  const run = fixture();
  assert.equal(run.timer(HIBERNATE_MS)?.unrefed, true);
  await run.fire(HIBERNATE_MS);
  assert.equal(run.original.isDestroyed(), true);
  assert.equal(run.context.mainWindow, null);
});

test('a background-only recreation arms hibernation for the replacement', async () => {
  const run = fixture();
  run.original.hide();
  await run.fire(HIBERNATE_MS);
  assert.equal(run.context.mainWindow, null);
  run.context.createWindow(undefined, { popoverReveal: { requested: false } });
  assert.equal(run.context.mainWindow.isVisible(), false);
  assert.equal(run.timer(HIBERNATE_MS)?.unrefed, true);
  await run.fire(HIBERNATE_MS);
  assert.equal(run.context.mainWindow, null);
});

test('hibernate rechecks eligibility and retains the renderer for live tray artwork', async () => {
  for (const change of [
    run => { run.original.visible = true; },
    run => { run.context.settings.trayMode = false; },
    run => { run.context.quitRequested = true; },
    run => { run.context.rendererHiddenStatsNeeded = () => true; },
    ...['dashboard', 'limits-history', 'plugin-page'].map(kind => run => run.windows.add({ kind }))
  ]) {
    const run = fixture();
    run.original.hide();
    change(run);
    await run.fire(HIBERNATE_MS);
    assert.equal(run.original.isDestroyed(), false);
    assert.equal(run.context.mainWindow, run.original);
    assert.equal(run.timer(HIBERNATE_MS), undefined);
  }
  const win = fixture('win32');
  win.original.hide();
  assert.equal(win.timer(HIBERNATE_MS), undefined);
});

function windowsIdleFixture() {
  return fixture('win32', context => { context.settings.trayContent = 'icon'; });
}

test('Windows Icon only releases the idle owner by default and wakes with a fresh view on second launch', async () => {
  const run = windowsIdleFixture();
  const { context, original } = run;
  assert.ok(run.timer(HIBERNATE_MS)?.unrefed);
  await run.fire(HIBERNATE_MS);
  assert.equal(original.webContents.isDestroyed(), true);
  assert.equal(context.mainWindow, null);
  assert.equal(run.quits(), 0);
  run.app.emit('second-instance');
  while (run.timer(0)) run.fire(0);
  const reopened = context.mainWindow;
  assert.ok(reopened);
  assert.notEqual(reopened.webContents, original.webContents);
  context.ipcMain.emit('window:appearanceReady', { sender: reopened.webContents });
  assert.equal(reopened.isVisible(), true);
});

test('Windows tray idle rechecks the static tray and permits the next retry after a shared renderer is free', async () => {
  for (const change of [
    context => { context.settings.trayContent = 'bars'; },
    context => { context.floatingBubbleState.collapsed = true; },
    context => { context.tray = null; }
  ]) {
    const run = windowsIdleFixture();
    change(run.context);
    await run.fire(HIBERNATE_MS);
    assert.equal(run.context.mainWindow, run.original);
    assert.equal(run.timer(RETRY_MS), undefined);
  }
  const run = windowsIdleFixture();
  const dock = run.addWindow('dock');
  await run.fire(HIBERNATE_MS);
  assert.equal(run.context.mainWindow, run.original);
  assert.ok(run.timer(RETRY_MS)?.unrefed);
  dock.destroy();
  const shared = { getOSProcessId: () => run.original.rendererId };
  const getPages = run.context.webContents.getAllWebContents;
  run.context.webContents.getAllWebContents = () => [...getPages(), shared];
  await run.fire(RETRY_MS);
  assert.equal(run.context.mainWindow, run.original);
  run.context.webContents.getAllWebContents = getPages;
  await run.fire(RETRY_MS);
  assert.equal(run.context.mainWindow, null);
});

test('switching a hidden Windows tray to Icon only arms idle release with an inactive saved bubble', async () => {
  const run = fixture('win32', context => {
    Object.assign(context.settings, { trayContent: 'bars', floatingBubbleEnabled: true });
    Object.assign(context, {
      normalizeTrayContent: value => value,
      saveSettings() {}, pushSettingsToRenderer() {}
    });
  });
  assert.equal(run.timer(HIBERNATE_MS), undefined);
  run.context.setTrayContentFromMenu('icon');
  assert.ok(run.timer(HIBERNATE_MS)?.unrefed);
  await run.fire(HIBERNATE_MS);
  assert.equal(run.context.mainWindow, null);
});

for (const platform of ['darwin', 'linux', 'win32']) {
  const idleFixture = () => {
    // macOS skips the initial page for a static icon, so use its live default.
    const run = platform === 'win32' ? windowsIdleFixture() : fixture(platform);
    if (platform !== 'win32') run.dock = run.addWindow('dock');
    return run;
  };
  const retained = run => {
    assert.equal(run.context.mainWindow, run.original);
    assert.equal(run.original.isDestroyed(), false);
    assert.ok(run.timer(RETRY_MS)?.unrefed);
  };

  test(`${platform} idle release keeps the page until it confirms there is no draft`, async () => {
    const run = idleFixture();
    let trims = 0;
    run.dock?.webContents.on('window:mainHibernated', () => { trims += 1; });
    const page = run.original.webContents;
    /** @type {string[]} */
    const asked = [];
    for (const answer of [async () => false, async () => undefined, async () => { throw new Error('page gone'); }]) {
      page.executeJavaScript = code => { asked.push(code); return answer(); };
      await run.fire(run.timer(HIBERNATE_MS) ? HIBERNATE_MS : RETRY_MS);
      retained(run);
    }
    assert.ok(asked.length === 3 && asked.every(code => code.includes('TokenMonitorCanHibernateWidget')));
    page.executeJavaScript = () => new Promise(() => {});
    const unanswered = run.fire(RETRY_MS);
    run.fire(1000);
    await unanswered;
    retained(run);
    assert.equal(trims, 0);
    page.executeJavaScript = async () => true;
    await run.fire(RETRY_MS);
    assert.equal(run.context.mainWindow, null);
    assert.equal(run.original.isDestroyed(), true);
    assert.equal(trims, run.dock ? 1 : 0);
  });

  test(`${platform} idle release does not interrupt pending plugin lifecycle work`, async () => {
    const run = idleFixture();
    let pending = true;
    run.context.pluginRuntime = {
      hasPendingRendererLifecycle: page => pending && page === run.original.webContents
    };
    await run.fire(HIBERNATE_MS);
    retained(run);
    // Work can also start while the page is answering.
    pending = false;
    run.original.webContents.executeJavaScript = async () => { pending = true; return true; };
    await run.fire(RETRY_MS);
    retained(run);
    pending = false;
    run.original.webContents.executeJavaScript = async () => true;
    await run.fire(RETRY_MS);
    assert.equal(run.context.mainWindow, null);
  });

  test(`${platform} idle release waits for a requested reveal`, async () => {
    const run = idleFixture();
    vm.runInContext('mainWindowPopoverReveal = { requested: true }', run.context);
    await run.fire(HIBERNATE_MS);
    retained(run);
    vm.runInContext('mainWindowPopoverReveal = null', run.context);
    await run.fire(RETRY_MS);
    assert.equal(run.context.mainWindow, null);
  });

  test(`${platform} cancels an old idle release when the widget changes while answering`, async () => {
    for (const change of ['show', 'show and hide', 'replacement']) {
      const run = idleFixture();
      let respond;
      run.original.webContents.executeJavaScript = () => new Promise(resolve => { respond = resolve; });
      const attempt = run.fire(HIBERNATE_MS);
      if (change === 'replacement') run.context.createWindow();
      else run.original.show();
      if (change === 'show and hide') run.original.hide();
      const current = run.context.mainWindow;
      const next = run.timer(HIBERNATE_MS);
      assert.equal(Boolean(next), change !== 'show', change);
      respond(true);
      await attempt;
      assert.equal(run.context.mainWindow, current, change);
      assert.equal(current.isDestroyed(), false, change);
      assert.equal(run.timer(HIBERNATE_MS), next, change);
      assert.equal(run.timer(RETRY_MS), undefined, change);
    }
  });
}

test('the widget retains editors and drafts after Settings closes', () => {
  const renderer = fs.readFileSync(path.join(electronDir, 'renderer/app.js'), 'utf8');
  const start = renderer.indexOf('function canHibernateWidget() {');
  const end = renderer.indexOf('\n}', start);
  assert.ok(start > 0 && end > start);
  const predicate = renderer.slice(start, end + 2);
  const context = vm.createContext({
    isSettingsPanelOpen: () => false, subscriptionEditorOpen: () => false,
    hubProfileAdding: false, hubProfileNameDraft: null, hubSaveBusy: false,
    hubDraftDirty: { deviceId: false }, networkProxyDrafts: { proxyUrl: { dirty: false } },
    pluginViewHost: { hasPendingWork: () => false, hasUnsavedChanges: () => false }, pluginSettingsPanel: null,
    document: { querySelector: () => null }
  });
  const check = vm.runInContext(`(${predicate})`, context);
  assert.equal(check(), true);
  context.networkProxyDrafts.proxyUrl.dirty = true;
  assert.equal(check(), false);
  context.networkProxyDrafts.proxyUrl.dirty = false;
  context.pluginViewHost.hasUnsavedChanges = () => true;
  assert.equal(check(), false);
  context.pluginViewHost.hasUnsavedChanges = () => false;
  context.document.querySelector = () => ({});
  assert.equal(check(), false);
  context.document.querySelector = () => null;
  context.subscriptionEditorOpen = () => true;
  assert.equal(check(), false);
  context.subscriptionEditorOpen = () => false;
  context.pluginViewHost.hasPendingWork = () => true;
  assert.equal(check(), false);
});

function iconTray(platform = 'darwin') {
  const run = fixture(platform);
  const { context } = run;
  const item = context.trayLayoutApi.createTrayLayoutItem('providerIcon');
  item.autoMode = 'recent';
  item.source.provider = 'auto';
  context.settings.trayContent = 'custom';
  context.settings.trayCustomLayout = { version: 1, items: [item] };
  context.latestStats = { localRecentUsageActivity: { provider: 'codex' } };
  /** @type {string[]} */
  const images = [];
  context.getDefaultTrayIcon = () => ({ id: 'default' });
  context.tray.setImage = (/** @type {{ id: string }} */ image) => images.push(image.id);
  for (const id of ['app', 'codex', 'claude']) {
    const image = { id };
    context.providerTrayIcons[id] = image;
    context.trayIconSources.set(image, { template: true });
  }
  return { ...run, item, images };
}

test('macOS can launch directly in the tray with the native icon and wake once on first open', () => {
  const run = fixture('darwin', context => { context.settings.trayContent = 'icon'; });
  assert.equal(run.mainWindowsCreated(), 0);
  run.context.enterTrayMode();
  run.context.updateTrayDisplay();
  assert.equal(run.mainWindowsCreated(), 0);
  assert.equal(run.timer(HIBERNATE_MS), undefined);
  run.context.showPopover();
  run.context.focusExistingWindow();
  assert.equal(run.mainWindowsCreated(), 1);
  run.fire(800);
  assert.equal(run.context.mainWindow.isVisible(), true);
});

function startWithMarks(marks, change = () => {}) {
  return fixture('darwin', context => {
    const item = context.trayLayoutApi.createTrayLayoutItem('providerIcon');
    item.autoMode = 'recent';
    item.source.provider = 'auto';
    context.settings.trayContent = 'custom';
    context.settings.trayCustomLayout = { version: 1, items: [item] };
    context.app.getPath = () => electronDir;
    context.DARWIN_TRAY_ICON_HEIGHT = 20;
    context.Buffer = Buffer;
    context.appVersion = () => 'test';
    context.createTrayTemplates = () => ({ read: () => marks });
    context.nativeImage = {
      createFromBitmap: pixels => ({ id: pixels.toString(), setTemplateImage(value) { this.template = value; } })
    };
    change(context.settings);
  });
}

test('switching from the sleeping app icon to a usage mode requests provider artwork without showing the widget', async () => {
  for (const platform of ['darwin', 'win32']) {
    const run = platform === 'win32' ? windowsIdleFixture()
      : fixture('darwin', ctx => { ctx.settings.trayContent = 'icon'; });
    if (platform === 'win32') await run.fire(HIBERNATE_MS);
    Object.assign(run.context, {
      normalizeTrayContent: value => value,
      trayUsagePeriod: require('../helpers/trayWithElectronStub').trayUsagePeriod,
      saveSettings() {}, pushSettingsToRenderer() {}
    });
    assert.equal(run.context.mainWindow, null, platform);
    run.context.setTrayContentFromMenu('tokens');
    assert.ok(run.context.mainWindow, platform);
    assert.equal(run.context.mainWindow.isVisible(), false, platform);
    if (platform === 'win32') assert.equal(run.timer(HIBERNATE_MS), undefined);
  }
});

test('a tray launch resolves each mark against live activity and wakes on an uncached provider', () => {
  const run = startWithMarks({ app: Buffer.from('app').toString('base64'), codex: Buffer.from('codex').toString('base64') });
  const { context } = run;
  context.enterTrayMode();
  assert.equal(context.providerTrayIcons.custom.id, 'app');
  assert.equal(context.providerTrayIcons.custom.template, true);
  context.latestStats = { localRecentUsageActivity: { provider: 'codex' } };
  context.updateTrayDisplay();
  assert.equal(context.providerTrayIcons.custom.id, 'codex');
  assert.equal(run.mainWindowsCreated(), 0);
  context.latestStats.localRecentUsageActivity.provider = 'claude';
  context.updateTrayDisplay();
  assert.equal(run.mainWindowsCreated(), 1);
  assert.equal(context.mainWindow.isVisible(), false);
});

test('a missing template or an ineligible launch still creates the widget', () => {
  for (const platform of ['linux', 'win32']) {
    assert.ok(fixture(platform, ctx => { ctx.settings.trayContent = 'icon'; }).original);
  }
  assert.equal(startWithMarks({}).mainWindowsCreated(), 1);
  for (const change of [
    settings => { settings.trayMode = false; },
    settings => { settings.showTrayIcon = false; },
    settings => { settings.showTrayProviderBadge = true; },
    settings => { settings.trayContent = 'tokens'; },
    settings => { settings.trayCustomLayout.items[0].autoMode = 'lowestLimit'; },
    settings => { settings.trayCustomLayout.items.push(settings.trayCustomLayout.items[0]); }
  ]) {
    assert.equal(startWithMarks({ app: 'YXBw' }, change).mainWindowsCreated(), 1);
  }
});

test('a single cached tray mark can change providers while the widget sleeps, then wake on a miss', async () => {
  const run = iconTray();
  const { context, images, mainWindowsCreated } = run;
  context.latestStats.localRecentUsageActivity.provider = 'claude';
  context.providerTrayIcons.custom = context.providerTrayIcons.claude;
  context.updateTrayDisplay();
  // The new stats selected Codex, but its custom frame is still in flight.
  context.latestStats.localRecentUsageActivity.provider = 'codex';
  context.updateTrayDisplay();
  assert.deepEqual(images, ['claude']);
  await run.fire(HIBERNATE_MS);
  assert.equal(run.context.mainWindow, null);
  assert.deepEqual(images, ['claude', 'codex']);
  context.updateTrayDisplay();
  context.latestStats.localRecentUsageActivity.provider = 'claude';
  context.updateTrayDisplay();
  context.updateTrayDisplay();
  assert.deepEqual(images, ['claude', 'codex', 'claude']);
  assert.equal(mainWindowsCreated(), 1);
  context.latestStats.localRecentUsageActivity.provider = 'cursor';
  context.updateTrayDisplay();
  assert.equal(mainWindowsCreated(), 2);
  assert.equal(context.mainWindow.isVisible(), false);
  context.updateTrayDisplay();
  assert.equal(mainWindowsCreated(), 2);
});

test('the sleeping tray resolves the configured period, metric, fixed mark and app fallback', async () => {
  const run = iconTray();
  const { context, item, images } = run;
  await run.fire(HIBERNATE_MS);
  context.latestStats = { periods: {
    today: { clients: { claude: 10 } },
    month: { clients: { codex: 20 }, clientCosts: { claude: 2 } }
  } };
  context.updateTrayDisplay();
  item.autoMode = 'tokens';
  item.period = 'month';
  context.updateTrayDisplay();
  item.autoMode = 'cost';
  context.updateTrayDisplay();
  item.autoMode = 'lowestLimit';
  item.source.provider = 'codex';
  context.updateTrayDisplay();
  item.icon = 'app';
  context.updateTrayDisplay();
  assert.deepEqual(images, ['codex', 'app', 'codex', 'claude', 'codex', 'app']);
  assert.equal(run.mainWindowsCreated(), 1);
});

test('an uncached provider waits for the next ordinary tray update after screen unlock', () => {
  const run = iconTray();
  const { context, powerMonitor } = run;
  powerMonitor.emit('lock-screen');
  context.latestStats.localRecentUsageActivity.provider = 'cursor';
  context.updateTrayDisplay();
  powerMonitor.emit('unlock-screen');
  assert.equal(run.context.mainWindow, null);
  context.updateTrayDisplay();
  assert.equal(run.mainWindowsCreated(), 2);
  assert.equal(context.mainWindow.isVisible(), false);
});

test('only a matching unbadged Mac template replaces the live tray renderer', async () => {
  /** @type {Array<(run: ReturnType<typeof iconTray>) => void>} */
  const changes = [
    ({ context }) => { context.settings.showTrayProviderBadge = true; },
    ({ context }) => { context.settings.trayCustomLayout.items.push({ type: 'text' }); },
    ({ context }) => { context.settings.trayContent = 'bars'; },
    ({ context }) => { context.floatingBubbleState.collapsed = true; },
    ({ context }) => { context.trayIconSources.set(context.providerTrayIcons.codex, { template: false }); },
    ({ context }) => { delete context.providerTrayIcons.codex; },
    ({ context }) => {
      context.providerTrayIcons.custom = context.providerTrayIcons.codex;
      context.latestStats.localRecentUsageActivity.provider = 'custom';
    },
    ({ item }) => { item.autoMode = 'lowestLimit'; },
    ({ item }) => { item.type = 'plugin'; }
  ];
  for (const change of changes) {
    const run = iconTray();
    change(run);
    await run.fire(HIBERNATE_MS);
    assert.equal(run.context.mainWindow, run.original);
    assert.ok(run.timer(RETRY_MS));
  }
  const linux = iconTray('linux');
  await linux.fire(HIBERNATE_MS);
  assert.equal(linux.context.mainWindow, linux.original);
});

test('the retained Notch blur allows the hidden widget to hibernate on the first attempt', async () => {
  const run = fixture('darwin');
  const blur = run.addWindow('notch-blur');
  blur.url = '';
  const shell = run.addWindow('notch');
  run.original.hide();
  await run.fire(HIBERNATE_MS);
  assert.equal(run.original.isDestroyed(), true);
  assert.equal(run.timer(RETRY_MS), undefined);
  assert.equal(blur.isDestroyed(), false);
  assert.equal(shell.isDestroyed(), false);
});

test('a temporary dependent window re-arms hibernation and releases it when closed', async () => {
  const run = fixture();
  const blocker = { kind: 'dashboard' };
  run.windows.add(blocker);
  run.original.hide();
  await run.fire(HIBERNATE_MS);
  assert.equal(run.original.isDestroyed(), false);
  assert.ok(run.timer(RETRY_MS));
  run.windows.delete(blocker);
  await run.fire(RETRY_MS);
  assert.equal(run.original.isDestroyed(), true);
  assert.equal(run.context.mainWindow, null);
});

test('switching an already-hidden window to tray mode arms hibernation', () => {
  const run = fixture();
  run.context.cancelMainWindowHibernate();
  run.context.settings.trayMode = false;
  // Electron emits no hide event for a window that is already hidden.
  run.original.silentVisibility = true;
  run.original.visible = false;
  run.context.settings.trayMode = true;
  run.context.enterTrayMode();
  assert.equal(run.original.isVisible(), false);
  assert.equal(run.timer(HIBERNATE_MS)?.unrefed, true);
});

test('activate wakes a hibernated window before the remaining-window filter', async () => {
  const run = fixture();
  run.original.hide();
  await run.fire(HIBERNATE_MS);
  assert.equal(run.context.mainWindow, null);
  run.context.app.emit('activate');
  assert.ok(run.context.mainWindow && !run.context.mainWindow.isDestroyed());
  assert.equal(run.context.mainWindow.query.hibernateReveal, '1');
});

test('theme changes invalidate cached provider tray icons while hibernated', () => {
  const updates = [];
  const context = vm.createContext({
    mainWindow: null,
    mainWindowHibernated: true,
    currentSystemDarkUi: null,
    currentSystemDarkTrayUi: () => true,
    providerTrayIcons: { bars: { image: 1 }, custom: { image: 2 } },
    defaultTrayIcon: { image: 3 },
    updateTrayDisplay: () => updates.push('update')
  });
  const fn = main.slice(main.indexOf('function pushSystemUiThemeToRenderer'), main.indexOf('// Windows cannot answer'));
  vm.runInContext(`${fn}\npushSystemUiThemeToRenderer(true);`, context);
  assert.deepEqual(Object.keys(context.providerTrayIcons), []);
  assert.equal(context.defaultTrayIcon, null);
  assert.deepEqual(updates, ['update']);
});

test('unchanged macOS tray visuals are not repainted, including after unrelated stats updates', () => {
  const run = fixture('darwin');
  const { context } = run;
  const calls = [];
  const installTray = () => {
    context.tray = {
      isDestroyed: () => false,
      setTitle: title => calls.push(['title', title]),
      setToolTip() {},
      setImage: icon => calls.push(['image', icon])
    };
  };
  context.settings.trayContent = 'custom';
  const icon = context.providerTrayIcons.custom = { image: 1 };
  installTray();
  context.updateTrayDisplay();
  context.latestStats = { updatedAt: 1 };
  context.updateTrayDisplay();
  assert.deepEqual(calls, [['title', ''], ['image', icon]]);

  const updatedIcon = context.providerTrayIcons.custom = { image: 2 };
  context.updateTrayDisplay();
  assert.deepEqual(calls.at(-1), ['image', updatedIcon]);

  installTray();
  context.updateTrayDisplay();
  assert.deepEqual(calls.slice(-2), [['title', ''], ['image', updatedIcon]]);
});

test('quiet hibernation trims unused resources once in the surviving renderer after main is destroyed', async () => {
  for (const [kind, preload] of [['dock', 'edgeDock/preload.js'], ['notch', 'notch/preload.js'], ['parked-history', 'limits/historyPreload.js']]) {
    const run = fixture('darwin');
    /** @type {string[]} */
    const calls = [];
    /** @param {string} surface @param {string} file */
    function attach(surface, file) {
      const win = run.addWindow(surface);
      const electron = {
        ipcRenderer: win.webContents,
        contextBridge: { exposeInMainWorld() {} },
        webFrame: {
          clearCache() {
            assert.equal(run.original.isDestroyed(), true);
            calls.push(surface);
          }
        }
      };
      vm.runInNewContext(fs.readFileSync(path.join(electronDir, file), 'utf8'), { require: () => electron, process });
      return win;
    }
    // The Dock spend tooltip is a BaseWindow with a child WebContentsView.
    run.windows.add({ kind: 'dock' });
    attach('dock', 'edgeDock/preload.js').rendererId = 23;
    attach('notch', 'notch/preload.js').loading = true;
    attach('dock', 'edgeDock/preload.js').url = '';
    attach('dock', 'edgeDock/preload.js').crashed = true;
    attach(kind, preload);
    attach('dock', 'edgeDock/preload.js');
    const dashboard = run.addWindow('dashboard');
    run.original.hide();
    await run.fire(HIBERNATE_MS);
    assert.deepEqual(calls, []);
    dashboard.destroy();
    await run.fire(RETRY_MS);
    assert.deepEqual(calls, [kind]);
    assert.equal(run.timer(RETRY_MS), undefined);
  }
});

test('hibernation retires renderer pulls while the Dock keeps running', async () => {
  const run = fixture('darwin');
  const { rendererSnapshots: snapshots } = run.context;
  let resets = 0;
  run.context.idleHeapCollector = { resetThreshold: () => { resets += 1; } };
  const dock = run.addWindow('dock');
  const stats = { periods: {} };
  const { id } = snapshots.stamp(stats, {}).snapshot;
  run.original.hide();
  assert.equal(snapshots.get(id, 1), stats, 'a hidden page can still read its snapshot');
  await run.fire(HIBERNATE_MS);
  assert.equal(dock.isDestroyed(), false);
  assert.equal(snapshots.get(id, 1), null);
  assert.equal(resets, 1);
  run.context.createWindow();
  const fresh = snapshots.stamp(stats, {});
  assert.equal(snapshots.get(fresh.snapshot.id, 1), stats, 'wake can publish the same record again');
});

test('late card loads coalesce by renderer and wait for Dock, Notch and dependent windows to go idle', async () => {
  const run = fixture('darwin');
  const { context, original } = run;
  const trims = [];
  for (const id of [17, 17, 23]) {
    const dock = run.addWindow('dock');
    dock.rendererId = id;
    dock.webContents.on('window:mainHibernated', () => trims.push(id));
  }
  context.dockCardPageLoaded(17);
  original.hide();
  await run.fire(HIBERNATE_MS);
  context.trimIdleDockRenderers();
  assert.deepEqual(trims, [17], 'a load before hibernation needs no follow-up');

  context.dockCardPageLoaded(17);
  context.dockCardPageLoaded(17);
  context.dockCardPageLoaded(23);
  context.edgeDockController.isInteracting = () => true;
  context.trimIdleDockRenderers();
  context.edgeDockController.isInteracting = () => false;
  context.notchController.isInteracting = () => true;
  context.trimIdleDockRenderers();
  context.notchController.isInteracting = () => false;
  const dashboard = run.addWindow('dashboard');
  context.trimIdleDockRenderers();
  assert.deepEqual(trims, [17]);
  dashboard.destroy();
  context.trimIdleDockRenderers();
  context.trimIdleDockRenderers();
  assert.deepEqual(trims, [17, 17, 23]);

  context.dockCardPageLoaded(23);
  context.createWindow();
  context.trimIdleDockRenderers();
  context.mainWindow.hide();
  await run.fire(HIBERNATE_MS);
  context.trimIdleDockRenderers();
  assert.deepEqual(trims, [17, 17, 23, 17], 'an old load cannot trigger a trim in the next hibernation');
});

test('hibernate destroys just the hidden main window and keeps Linux running with or without other surfaces', async () => {
  for (const kinds of [[], ['dock', 'notch', 'parked-history']]) {
    const run = fixture();
    const surfaces = kinds.map(kind => run.addWindow(kind));
    run.original.once('close', () => assert.fail('destroy must bypass the close-to-hide handler'));
    run.original.hide();
    await run.fire(HIBERNATE_MS);
    assert.equal(run.original.isDestroyed(), true);
    assert.equal(run.context.mainWindow, null);
    assert.deepEqual([...run.windows], surfaces);
    assert.equal(run.quits(), 0);
  }
});

for (const route of ['tray', 'shortcut', 'focus']) {
  test(`${route} recreates a hibernated window and reveals on its own appearance signal`, async () => {
    const run = fixture();
    const { context } = run;
    run.original.hide();
    await run.fire(HIBERNATE_MS);
    const open = route === 'tray' ? () => context.handleTrayToggle(null, { x: 35 }, false, false, true)
      : route === 'shortcut' ? context.handleWindowToggleShortcut : context.focusExistingWindow;
    open();
    const next = context.mainWindow;
    open();
    assert.equal(context.mainWindow, next, 'repeated wake requests reuse the loading window');
    assert.notEqual(next, run.original);
    assert.equal(next.options.webPreferences.zoomFactor, 1.25);
    assert.equal(next.query.breakdown, 'limits');
    assert.equal(next.query.windowHidden, '1');
    assert.equal(next.query.hibernateReveal, '1');
    next.webContents.emit('did-finish-load');
    context.ipcMain.emit('window:appearanceReady', { sender: {} });
    assert.equal(next.visible, false);
    context.ipcMain.emit('window:appearanceReady', { sender: next.webContents });
    assert.equal(next.visible, true);
    assert.equal(next.bounds.width, 420);
    if (route === 'tray') assert.equal(next.bounds.x, 35);
    assert.deepEqual(run.summons, route === 'focus' ? [] : ['window:summoned']);
    assert.equal(run.timer(800), undefined);
  });
}

test('a wake without an appearance signal falls back in 800 ms', async () => {
  const run = fixture();
  run.original.hide();
  await run.fire(HIBERNATE_MS);
  run.context.focusExistingWindow();
  const next = run.context.mainWindow;
  assert.equal(next.visible, false);
  run.fire(800);
  assert.equal(next.visible, true);
  assert.equal(run.context.ipcMain.listenerCount('window:appearanceReady'), 0);
});

test('closing main window quits on Windows when only auxiliary surfaces and a parked history window remain', () => {
  const run = fixture('win32');
  run.addWindow('dock');
  run.addWindow('parked-history');
  run.original.destroy();
  assert.equal(run.quits(), 0, 'the check waits for the other closed listeners');
  run.fire(0);
  assert.equal(run.quits(), 1);
});

test('closing main window quits once a history card it owned releases it in a later closed listener', () => {
  const run = fixture('win32');
  run.addWindow('dock');
  const history = run.addWindow('limits-history');
  let owned = true;
  run.context.limitsHistoryController.isIdleWindow = win => win === history && !owned;
  // The card attaches its owner listeners on open, after createWindow's own.
  run.original.on('closed', () => { owned = false; });
  run.original.destroy();
  run.fire(0);
  assert.equal(run.quits(), 1);
});

test('closing main window leaves quitting to the Dashboard while the Dashboard is open', () => {
  const win = fixture('win32');
  win.addWindow('dock');
  const dashboard = win.addWindow('dashboard');
  win.original.destroy();
  win.fire(0);
  assert.equal(win.quits(), 0);
  dashboard.destroy();
  assert.equal(win.quits(), 0, 'dashboard cleanup itself is handled by dashboardWindow');
});
