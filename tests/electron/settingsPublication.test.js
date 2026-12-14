// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { planSettingsPublication } = require('../../src/electron/settings/publication.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');

const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
const helpers = ['pushSettingsToRenderer', 'refreshLimitStatsPresentation', 'publishSettingsChange',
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
function save(patch = {}, { stale = false, stats = true } = {}) {
  /** @type {string[]} */
  const calls = [];
  /** @param {string} name */
  const record = name => () => { calls.push(name); };
  const noop = () => {};
  const previous = { ...desktopSettings(), currency: 'USD', sessionTitlesEnabled: true,
    discordRpcEnabled: true, opencodeLocalLimitsEnabled: false };
  /** @param {string} name */
  const window = name => ({ isDestroyed: () => false, webContents: {
    /** @param {string} channel */
    send(channel) { calls.push(name + '.' + channel); }
  } });
  const context = vm.createContext({
    settings: { ...previous, ...patch }, previousRuntimeSettings: previous, previousSettingsState: previous,
    patch, planSettingsPublication, previousAutomaticAppUpdates: true, proxySettingChanged: false,
    receiverPermissionChanged: false, limitContext: {}, classifySettingsChange: () => ({}),
    settingsLimitInvalidationPlan: () => [], applyWindowSettings: noop, applyNativeMaterial: noop,
    syncFloatingBubbleAvailability: noop, mainWindow: window('main'), dashboardWindow: window('dashboard'),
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
  return { calls, context };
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
