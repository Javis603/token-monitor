// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { planSettingsPublication } = require('../../src/electron/settings/publication.mts');
const { applyWidgetProfile, canUseDesktopClickThrough, planWindowTransition } = require('../../src/electron/windowPresentation.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const helpers = [
  'cloneSettingsSnapshot', 'saveSettings', 'queueWindowChange', 'applySavedWindowSettings', 'applySavedTraySettings',
  'pushSettingsToRenderer', 'refreshLimitStatsPresentation', 'publishSettingsChange', 'applyEffectiveRates', 'refreshExchangeRates'
].map(name => {
  const source = main.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))?.[0];
  assert.ok(source, name);
  return source;
});
const start = main.indexOf('    const nextSettingsState = settings;', main.indexOf('  function applySettingsPatch('));
const end = main.indexOf('\n  }', start);
assert.ok(start > 0 && end > start);

// Replay successive commits and publication in the same main process. Keep
// storage, login items, native windows and the collector outside the fixture.
function fixture({ stale = false, stats = true, initial = {}, collapsed = false, platform = process.platform } = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @param {string} name */
  const record = name => () => { calls.push(name); };
  /** @type {string[]} */
  const windows = [];
  /** @param {string} name */
  const effect = name => () => { windows.push(name); };
  const noop = () => {};
  const previous = { ...desktopSettings(), currency: 'USD', sessionTitlesEnabled: true,
    discordRpcEnabled: true, opencodeLocalLimitsEnabled: false, ...initial };
  /** @param {string} name */
  const window = name => ({ isDestroyed: () => false, webContents: {
    /** @param {string} channel */
    send(channel) { calls.push(name + '.' + channel); }
  } });
  const context = vm.createContext({
    desktopClickThroughSuspended: false,
    pendingWindowChange: null, settings: previous, persistedSettingsSnapshot: structuredClone(previous),
    contentRuntime: { beforeDestinationChange: noop, invalidate: noop, receiverPermissionChanged: noop },
    syncContentContext: noop, normalizeSyncContentState: noop, latestUsageHost: null,
    ensureCredentialStore: noop, persistSettingsAndCredentials: noop, settingsPath: 'fixture',
    refreshTrayContextMenu: noop, reportCredentialStorageError: noop, configureWindowToggleShortcut: noop,
    applyLoginItem: (/** @type {boolean} */ value) => value, sessionProxy: { apply: async () => false },
    planSettingsPublication, planWindowTransition: (/** @type {typeof previous} */ before, /** @type {typeof previous} */ after) =>
      planWindowTransition(before, after, platform),
    canUseDesktopClickThrough: (/** @type {typeof previous} */ preferences) => canUseDesktopClickThrough(preferences, platform),
    ...require('../../src/electron/trayModeSettings.mts'), floatingBubbleState: { collapsed },
    previousAutomaticAppUpdates: true, limitContext: {}, classifySettingsChange: () => ({}),
    settingsLimitInvalidationPlan: () => [], applyWindowSettings: effect('main'), applyNativeMaterial: effect('material'),
    applyDashboardWindowBehavior: effect('dashboard'), syncTaskbarZOrder: effect('keeper'),
    ensureTray: effect('create'), destroyTray: effect('destroy'), applyMacActivationPolicy: effect('policy'),
    enterTrayMode: effect('enter'), exitTrayMode: effect('exit'),
    scheduleHiddenWindowsTrayHibernate: noop,
    syncFloatingBubbleAvailability: effect('bubble'),
    mainWindow: { ...window('main'), setSkipTaskbar: effect('taskbar') }, dashboardWindow: window('dashboard'),
    rateCache: { rates: {} }, isCacheStale: () => stale,
    fetchRates: async () => { calls.push('fetch'); return { rates: {} }; }, writeRateCache: noop,
    effectiveRates: {}, resolveEffectiveRates: () => ({}), CURRENCY_CODES: [], configureRates: record('rates'),
    startDiscordRpc: record('start'), stopDiscordRpc: record('stop'), updateDiscordRpcDisplay: record('discord'),
    updateTrayDisplay: record('tray'), fixedRangeReads: { clear: record('clear') },
    latestStats: stats ? {} : null, electronPresentationStats: noop, migrateCodexAdditionalLimits: noop,
    scheduleMacWidgetSnapshot: record('widget'), captureMacWidgetProducerOwner: noop,
    limitsHistoryController: { refresh: record('history') }, pluginRuntime: { settingsChanged: record('plugins') },
    edgeDockController: { notifyHistoryChanged: record('dockHistory') },
    syncSystemBinding: record('binding'), settingsForRenderer: record('project'), syncDockSurfaces: record('sync'), repaintDockSurfaces: record('repaint'),
    sendStatsPresentationToRenderer: record('stats')
  });
  const commit = vm.runInContext(helpers.join('\n') + `
    (function save(patch) {
      const previousSettingsState = settings;
      const previousRuntimeSettings = cloneSettingsSnapshot(settings);
      const previousStartAtLogin = settings.startAtLogin;
      const previousCustomModelPricing = JSON.stringify(settings.customModelPricing || []);
      const previousProxyKey = JSON.stringify([settings.proxyUrl || '', settings.noProxy || '']);
      settings = { ...settings, ...patch };
      ${main.slice(start, end)}
    })`, context);
  return { calls, context, windows, commit };
}

/** @param {object} patch @param {Parameters<typeof fixture>[0]} [options] */
function save(patch, options) {
  const run = fixture(options);
  run.commit(patch);
  return run;
}

test('committing Icon only checks the already hidden Windows tray for idle release', () => {
  const run = fixture({ platform: 'win32', initial: { trayMode: true, trayContent: 'bars' } });
  let content;
  run.context.scheduleHiddenWindowsTrayHibernate = () => { content = run.context.settings.trayContent; };
  run.commit({ trayContent: 'icon' });
  assert.equal(content, 'icon');
});

const push = ['binding', 'project', 'history', 'sync', 'dockHistory', 'main.settings:push', 'dashboard.settings:push'];

test('an ordinary save publishes once and independent account updates still repaint the Dock', () => {
  const { calls, context } = save({ alwaysOnTop: true });
  assert.deepEqual(calls.splice(0), [...push, 'plugins']);
  vm.runInContext('refreshLimitStatsPresentation()', context);
  assert.deepEqual(calls, ['widget', 'repaint', 'tray', 'stats']);
});

test('combined currency, alias, quota and title edits adopt rates and settings before publishing stats once', () => {
  const { calls } = save({ currency: 'EUR', modelAliases: { old: 'new' },
    opencodeLocalLimitsEnabled: true, sessionTitlesEnabled: false });
  assert.deepEqual(calls, ['rates', 'discord', 'clear', ...push, 'widget', 'tray', 'stats',
    'dashboard.dashboard:historyChanged', 'plugins']);
});

test('a stale rate lookup has its own follow-up even when re-saving the current currency', async () => {
  const { calls } = save({ currency: 'USD' }, { stale: true });
  assert.deepEqual(calls.splice(0), ['rates', 'discord', 'fetch', ...push, 'tray', 'plugins']);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['rates', 'tray', 'discord', ...push]);
});

test('without a stats snapshot a format edit still updates the tray and aliases still invalidate history', () => {
  const { calls } = save({ currencyRates: {}, modelAliases: { old: 'new' } }, { stats: false });
  assert.deepEqual(calls, ['rates', ...push, 'tray', 'dashboard.dashboard:historyChanged', 'plugins']);
});

test('quota, title, history and format changes invalidate only their own consumers', () => {
  const base = desktopSettings();
  const unchanged = planSettingsPublication(base, structuredClone(base), {});
  assert.ok(Object.values(unchanged).every(value => !value));
  assert.deepEqual(save({ projectsEnabled: !base.projectsEnabled }).calls, ['clear', ...push, 'plugins']);
  assert.deepEqual(save({ hubSyncSessionTitles: !base.hubSyncSessionTitles }).calls, ['clear', ...push, 'plugins']);
  assert.deepEqual(save({ antigravityQuotaSource: 'auto' }).calls, [...push, 'widget', 'tray', 'stats', 'plugins']);
  assert.deepEqual(save({ language: 'fr' }).calls, ['discord', ...push, 'tray', 'plugins']);
  assert.deepEqual(save({ discordRpcEnabled: false, currency: 'EUR' }).calls, ['rates', 'stop', ...push, 'tray', 'plugins']);
  assert.deepEqual(save({ showTrayProviderBadge: !base.showTrayProviderBadge }).calls, [...push, 'tray', 'plugins']);
});

test('credential replies project current settings after pending provider work completes', async () => {
  const handler = main.match(/async function applyCredentialSettingsPatch\([^]*?\n {2}\}/)?.[0];
  assert.ok(handler);
  let revision = 1;
  /** @type {number[]} */
  const reads = [];
  const run = vm.runInNewContext(`(${handler})`, {
    /** @param {unknown} _patch @param {unknown} _dots @param {{onLimitsRefresh: (scope: object, refresh: Promise<void>) => void}} context */
    applySettingsPatch(_patch, _dots, context) {
      context.onLimitsRefresh({}, Promise.resolve().then(() => { revision++; }));
    },
    settingsForRenderer() { reads.push(revision); return { revision }; }
  });
  assert.deepEqual(await run({}, { provider: 'test' }), { revision: 2 });
  assert.deepEqual(reads, [2]);
});

test('the plugin settings adapter still returns a fresh renderer projection after the write', () => {
  const callback = main.match(/applySettingsPatch: (\(patch\) => \{[^]*?\n {8}\}),/)?.[1];
  assert.ok(callback);
  let saved = false;
  const run = vm.runInNewContext(`(${callback})`, {
    applySettingsPatch() { saved = true; },
    settingsForRenderer() { return { saved }; }
  });
  assert.deepEqual(run({}), { saved: true });
});

test('unrelated saves keep the material preview reset without reapplying window profiles or bubble bounds', () => {
  assert.deepEqual(save({ language: 'fr' }).windows, ['material']);
  assert.deepEqual(save({ floatingBubbleEnabled: false }).windows, ['material']);
  assert.deepEqual(save({ dashboardWindowBehavior: 'floating' }).windows, ['dashboard', 'material']);
});

test('only the changed taskbar policy runs and a collapsed handle keeps its hidden entry', () => {
  const initial = { windowBehavior: 'floating' };
  assert.deepEqual(save({ keepAboveTaskbar: true }, { initial, platform: 'win32' }).windows, ['keeper', 'material']);
  assert.deepEqual(save({ keepAboveTaskbar: true }, { initial, platform: 'linux' }).windows, ['material']);
  assert.deepEqual(save({ hideAppIcon: true }, { initial }).windows, ['taskbar', 'material', 'policy']);
  assert.deepEqual(save({ hideAppIcon: true }, { initial, collapsed: true }).windows, ['material', 'policy']);
  assert.deepEqual(save({ showTrayIcon: false }).windows, ['material', 'destroy', 'policy']);
  assert.deepEqual(save({ showTrayIcon: true }, { initial: { showTrayIcon: false } }).windows,
    ['material', 'create', 'policy']);
});

test('combined saves handle bubble eligibility before tray transitions and leave tray setup to those transitions', () => {
  const initial = { floatingBubbleEnabled: true, windowBehavior: 'floating' };
  assert.deepEqual(save({ trayMode: true, hideAppIcon: true }, { initial }).windows, ['bubble', 'material', 'enter']);
  assert.deepEqual(save({ trayMode: false, showTrayIcon: false }, { initial: { ...initial, trayMode: true } }).windows,
    ['bubble', 'material', 'exit']);
  assert.deepEqual(save({ windowBehavior: 'desktop', dashboardWindowBehavior: 'floating' }, { initial }).windows,
    ['main', 'dashboard', 'bubble', 'material']);
  assert.deepEqual(save({ floatingBubbleEnabled: true }, { initial: { windowBehavior: 'desktop' } }).windows, ['material']);
});

test('tray menu expands a collapsed handle before entering tray mode and restores the widget on exit', () => {
  const { context, windows } = save({}, { initial: { floatingBubbleEnabled: true }, collapsed: true });
  windows.length = 0;
  const source = main.match(/function setWindowPresentationFromMenu\([^]*?\n\}/)?.[0];
  assert.ok(source);
  Object.assign(context, require('../../src/electron/windowBehavior.mts'), require('../../src/electron/floatingBubble.mts'), {
    saveSettings: () => windows.push('save'), focusExistingWindow: () => windows.push('focus'),
    pushSettingsToRenderer: () => windows.push('push'),
    expandFloatingBubble: (/** @type {{ focus: boolean }} */ options) => {
      assert.equal(options.focus, false);
      context.floatingBubbleState.collapsed = false;
      windows.push('expand');
    },
    sendFloatingBubbleState: () => windows.push('notify')
  });
  const sync = main.match(/function syncFloatingBubbleAvailability\([^]*?\n\}/)?.[0];
  assert.ok(sync);
  vm.runInContext(sync + '\n' + source, context);
  context.setWindowPresentationFromMenu('tray');
  assert.deepEqual(windows.splice(0), ['save', 'expand', 'notify', 'enter', 'push']);
  context.setWindowPresentationFromMenu('tray');
  assert.deepEqual(windows, []);
  context.setWindowPresentationFromMenu('normal');
  assert.equal(context.settings.alwaysOnTop, false);
  assert.deepEqual(windows.splice(0), ['save', 'main', 'notify', 'exit', 'push']);
  context.setWindowPresentationFromMenu('normal');
  assert.deepEqual(windows, ['save', 'main', 'focus', 'push']);
});

test('removing the tray restores regular activation for a hidden macOS widget', () => {
  const { context } = save({});
  const policy = main.match(/function applyMacActivationPolicy\([^]*?\n\}/)?.[0];
  assert.ok(policy);
  /** @type {string[]} */
  const policies = [];
  context.process = { platform: 'darwin' };
  context.app = { setActivationPolicy: (/** @type {string} */ mode) => policies.push(mode) };
  context.mainWindow.isVisible = () => false;
  vm.runInContext(policy, context);
  context.applyMacActivationPolicy();
  const before = context.settings;
  context.settings = { ...before, showTrayIcon: false };
  context.applySavedTraySettings(context.queueWindowChange(before));
  assert.deepEqual(policies, ['accessory', 'regular']);
});

test('a failed login-item write leaves committed window, dashboard and bubble effects due on retry', () => {
  const { commit, context, windows } = fixture({ initial: { startAtLogin: false, floatingBubbleEnabled: true } });
  const patch = { startAtLogin: true, windowBehavior: 'normal', floatingBubbleEnabled: false, dashboardWindowBehavior: 'floating' };
  let writes = 0;
  context.persistSettingsAndCredentials = () => { if (++writes === 2) throw Error('disk full'); };
  assert.throws(() => commit(patch), /disk full/);
  assert.equal(context.settings.windowBehavior, 'normal');
  assert.equal(context.persistedSettingsSnapshot.startAtLogin, true);
  assert.deepEqual(windows, []);
  commit(patch);
  assert.deepEqual(windows.splice(0), ['main', 'dashboard', 'bubble', 'material']);
  commit(patch);
  assert.deepEqual(windows, ['material']);
});

test('the tray can restore mouse input when click-through cannot be saved', () => {
  const { context } = save({}, { platform: 'win32', initial: {
    windowBehavior: 'desktop', desktopClickThrough: true
  } });
  /** @type {boolean[]} */
  const mouseStates = [];
  /** @type {boolean[]} */
  const menuStates = [];
  Object.assign(context, {
    process: { platform: 'win32' }, tray: { isDestroyed: () => false }, applyWidgetProfile,
    refreshTrayContextMenu: () => menuStates.push(context.desktopClickThroughSuspended),
    persistSettingsAndCredentials: () => { throw Error('disk full'); }
  });
  Object.assign(context.mainWindow, {
    setAlwaysOnTop() {},
    setIgnoreMouseEvents: (/** @type {boolean} */ ignored) => mouseStates.push(ignored)
  });
  for (const name of ['applyWindowSettings', 'toggleDesktopClickThroughFromMenu']) {
    const source = main.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))?.[0];
    assert.ok(source, name);
    vm.runInContext(source, context);
  }
  vm.runInContext('applyWindowSettings(); toggleDesktopClickThroughFromMenu()', context);
  assert.equal(context.desktopClickThroughSuspended, true);
  assert.equal(context.persistedSettingsSnapshot.desktopClickThrough, true);
  assert.deepEqual(mouseStates, [true, false]);
  assert.equal(menuStates.at(-1), true);
  assert.throws(() => vm.runInContext('settings = { ...settings, trayContent: "cost" }; saveSettings({ throwOnError: true });', context), /disk full/);
  assert.equal(context.desktopClickThroughSuspended, true, 'a later failed save must preserve mouse recovery');
  context.persistSettingsAndCredentials = () => {};
  vm.runInContext('toggleDesktopClickThroughFromMenu()', context);
  assert.equal(context.desktopClickThroughSuspended, false, 'the user can turn click-through back on');
  assert.equal(context.persistedSettingsSnapshot.desktopClickThrough, true);
  assert.deepEqual(mouseStates, [true, false, true]);
  assert.equal(menuStates.at(-1), false);
});

test('removing the tray restores mouse input before a later settings write can fail', () => {
  const { commit, context, windows } = fixture({ platform: 'win32', initial: {
    startAtLogin: false, windowBehavior: 'desktop', desktopClickThrough: true
  } });
  context.mainWindow.setIgnoreMouseEvents = (/** @type {boolean} */ active) => windows.push(active ? 'ignore' : 'listen');
  let writes = 0;
  context.persistSettingsAndCredentials = () => { if (++writes === 2) throw Error('disk full'); };
  assert.throws(() => commit({ showTrayIcon: false, startAtLogin: true }), /disk full/);
  assert.equal(context.settings.showTrayIcon, false);
  assert.deepEqual(windows, ['listen']);
});

test('a failed first write leaves no native work and a later edit applies the latest committed values', () => {
  const { context, windows, commit } = fixture();
  context.persistSettingsAndCredentials = () => { throw Error('first write'); };
  assert.throws(() => commit({ windowBehavior: 'desktop' }), /first write/);
  context.persistSettingsAndCredentials = () => {};
  commit({ language: 'fr' });
  assert.deepEqual(windows.splice(0), ['material']);
  context.configureWindowToggleShortcut = () => { throw Error('after commit'); };
  assert.throws(() => commit({ windowBehavior: 'normal' }), /after commit/);
  context.configureWindowToggleShortcut = () => {};
  context.applyWindowSettings = () => windows.push(context.settings.windowBehavior);
  commit({ windowBehavior: 'desktop', hideAppIcon: true });
  assert.deepEqual(windows, ['desktop', 'material', 'policy']);
});

test('a failed tray transition retries without replaying completed window and bubble effects', () => {
  const { context, windows, commit } = fixture({ initial: { floatingBubbleEnabled: true } });
  context.enterTrayMode = () => { throw Error('tray failed'); };
  assert.throws(() => commit({ trayMode: true, windowBehavior: 'normal' }), /tray failed/);
  assert.deepEqual(windows.splice(0), ['main', 'bubble', 'material']);
  context.enterTrayMode = () => windows.push('enter');
  commit({ language: 'fr' });
  assert.deepEqual(windows.splice(0), ['material', 'enter']);
  commit({ trayMode: true });
  assert.deepEqual(windows, ['material']);
});

test('cancelling an unapplied tray entry does not reveal a hidden window via exitTrayMode', () => {
  const { context, windows, commit } = fixture();
  context.configureWindowToggleShortcut = () => { throw Error('after commit'); };
  assert.throws(() => commit({ trayMode: true }), /after commit/);
  context.configureWindowToggleShortcut = () => {};
  commit({ trayMode: false });
  assert.ok(!windows.includes('exit'));
});

// Run the native expansion and replacement paths through the same settings
// commits as the tests above. Only the window and its OS events are doubles.
/** @param {NodeJS.Platform} platform */
function collapsedWidget(platform) {
  const run = fixture({ initial: { floatingBubbleEnabled: true, windowBehavior: 'normal' }, collapsed: true, platform });
  const { context } = run;
  const handle = { x: 0, y: 400, width: 38, height: 50 };
  const expanded = { x: 8, y: 100, width: 340, height: 650 };
  const win = context.mainWindow;
  const noop = () => {};
  Object.assign(win, {
    bounds: handle, top: true, resizable: false, skip: true,
    getBounds: () => win.bounds,
    setBounds: (/** @type {typeof handle} */ bounds) => { win.bounds = bounds; },
    setMaximumSize: noop, setMinimumSize: noop,
    setResizable: (/** @type {boolean} */ value) => { win.resizable = value; },
    setAlwaysOnTop: (/** @type {boolean} */ value) => { win.top = value; },
    setSkipTaskbar: (/** @type {boolean} */ value) => { win.skip = value; }
  });
  Object.assign(context, require('../../src/electron/floatingBubble.mts'), require('../../src/electron/windowPresentation.mts'), {
    process: { platform }, setTimeout: noop, stopFloatingBubbleAutoCollapseTimer: noop,
    displayForBounds: () => null, persistWindowBounds: noop, sendFloatingBubbleState: noop,
    floatingBubbleState: { collapsed: true, side: 'left', expandedBounds: expanded },
    WINDOW_LIMITS: { minWidth: 240, minHeight: 140, maxWidth: 900, maxHeight: 900 }
  });
  for (const name of ['syncFloatingBubbleAvailability', 'expandFloatingBubble', 'restoreWindowSizeLimits', 'applyWindowSettings', 'replaceMainWindow']) {
    const source = main.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))?.[0];
    assert.ok(source, name);
    vm.runInContext(source, context);
  }
  return { ...run, win, expanded };
}

for (const method of ['setResizable', 'setMaximumSize', 'setBounds', 'setSkipTaskbar']) {
  test(`retry finishes an interrupted bubble expansion after ${method} fails`, () => {
    const { win, commit, context, expanded } = collapsedWidget('linux');
    const original = win[method];
    win[method] = () => { win[method] = original; throw Error('native failure'); };
    const patch = { floatingBubbleEnabled: false };
    assert.throws(() => commit(patch), /native failure/);
    assert.equal(context.settings.floatingBubbleEnabled, false);
    // The host can have moved by the time we retry. Keep the first target.
    context.displayForBounds = () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } });
    win.bounds = { x: 800, y: 100, width: 240, height: 140 };
    commit(patch);
    assert.deepEqual(win.bounds, expanded);
    assert.equal(context.floatingBubbleState.collapsed, false);
    assert.deepEqual([win.top, win.resizable, win.skip], [false, true, false]);
    win.setBounds = win.setAlwaysOnTop = () => assert.fail('completed expansion replayed');
    commit({ language: 'fr' });
  });
}

test('a failed Windows host swap keeps the bubble usable and the next save retries once', async () => {
  const { win, commit, context, expanded } = collapsedWidget('win32');
  let attempts = 0;
  let destroyed = false;
  Object.assign(win, {
    isFocused: () => false, isVisible: () => false, isMinimized: () => false,
    destroy() { destroyed = true; }, removeAllListeners() { assert.fail('detached listeners from a live host'); }
  });
  Object.assign(context, {
    mainWindowReplacementTask: Promise.resolve(), mainWindowReplacementEpoch: 0, screenUiSuspended: false,
    mainWindowChrome: { collapsedFloatingBubble: true }, console: { warn() {} },
    ...require('../../src/electron/retainedWindow'),
    windowsBackdropFallback: () => false, windowsAppliedBackdrop: () => 'transparent',
    restoreRetainedWindowState: async () => {},
    createWindow(/** @type {typeof expanded} */ bounds) {
      if (++attempts === 1) throw Error('host creation failed');
      context.mainWindow = { ...win, bounds };
      context.mainWindowChrome = { collapsedFloatingBubble: false };
    }
  });
  commit({ floatingBubbleEnabled: false });
  await context.mainWindowReplacementTask;
  assert.equal(context.mainWindow, win);
  assert.equal(destroyed, false);
  assert.equal(context.floatingBubbleState.collapsed, true);
  assert.equal(context.floatingBubbleState.side, 'left');
  commit({ language: 'fr' });
  commit({ language: 'de' });
  await context.mainWindowReplacementTask;
  assert.equal(attempts, 2);
  assert.equal(context.mainWindowChrome.collapsedFloatingBubble, false);
  assert.deepEqual(context.mainWindow.bounds, expanded);
  assert.equal(destroyed, true);
  commit({ language: 'en' });
  await context.mainWindowReplacementTask;
  assert.equal(attempts, 2);
});
