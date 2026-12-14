// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { planSettingsPublication } = require('../../src/electron/settings/publication.mts');
const { planWindowTransition } = require('../../src/electron/windowPresentation.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const helpers = ['applySavedWindowSettings', 'applySavedTraySettings', 'pushSettingsToRenderer', 'refreshLimitStatsPresentation', 'publishSettingsChange',
  'applyEffectiveRates', 'refreshExchangeRates'].map(name => {
  const source = main.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`))?.[0];
  assert.ok(source, name);
  return source;
});
const start = main.indexOf('    if (settings.automaticAppUpdates &&', main.indexOf('  function applySettingsPatch('));
const end = main.indexOf('\n  }', start);
assert.ok(start > 0 && end > start);

// Exercise the post-save path with real settings/renderer publication functions.
// The persistence, window and collector boundaries stay outside the fixture.
function save(patch = {}, { stale = false, stats = true, initial = {}, collapsed = false, platform = process.platform } = {}) {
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
    settings: { ...previous, ...patch }, previousRuntimeSettings: previous, previousSettingsState: previous,
    patch, planSettingsPublication, planWindowTransition: (/** @type {typeof previous} */ before, /** @type {typeof previous} */ after) =>
      planWindowTransition(before, after, platform),
    ...require('../../src/electron/trayModeSettings.mts'), floatingBubbleState: { collapsed },
    previousAutomaticAppUpdates: true, proxySettingChanged: false,
    receiverPermissionChanged: false, limitContext: {}, classifySettingsChange: () => ({}),
    settingsLimitInvalidationPlan: () => [], applyWindowSettings: effect('main'), applyNativeMaterial: effect('material'),
    applyDashboardWindowBehavior: effect('dashboard'), syncTaskbarZOrder: effect('keeper'),
    ensureTray: effect('create'), destroyTray: effect('destroy'), applyMacActivationPolicy: effect('policy'),
    enterTrayMode: effect('enter'), exitTrayMode: effect('exit'),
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
    settingsForRenderer: record('project'), syncDockSurfaces: record('sync'), repaintDockSurfaces: record('repaint'),
    sendStatsPresentationToRenderer: record('stats')
  });
  vm.runInContext(helpers.join('\n') + '\n(function save() {' + main.slice(start, end) + '})()', context);
  return { calls, context, windows };
}

const push = ['project', 'history', 'sync', 'main.settings:push', 'dashboard.settings:push'];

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
  context.applySavedTraySettings(planWindowTransition(before, context.settings, 'darwin'));
  assert.deepEqual(policies, ['accessory', 'regular']);
});
