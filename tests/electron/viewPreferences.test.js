// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');
const { normalizeViewPatch, readViewPreferences } = require('../../src/electron/settings/viewPreferences.mts');

const defaults = Object.freeze(desktopSettings());

test('the one-time Home layout reset survives a save, a user choice and a second launch', () => {
  const first = readViewPreferences({ homeLimitDisplayMode: 'text' }, defaults);
  assert.equal(first.homeLimitDisplayModePending, true);
  assert.equal(first.preferences.homeLimitDisplayMode, 'default');
  assert.equal(first.preferences.homeLimitDisplayModeDefaulted, true);
  const edits = normalizeViewPatch({ homeLimitDisplayMode: 'bars' }, first.preferences);
  const saved = JSON.parse(JSON.stringify({ ...first.preferences, ...edits }));
  const next = readViewPreferences(saved, defaults);
  assert.equal(next.homeLimitDisplayModePending, false);
  assert.deepEqual(next.preferences, saved);
  assert.equal(next.preferences.homeLimitDisplayMode, 'bars');
  assert.equal(readViewPreferences({}, defaults).homeLimitDisplayModePending, false);
});

test('Home defaults to hiding System and respects saved visibility independently of module order', () => {
  const first = readViewPreferences({}, defaults).preferences;
  assert.ok(first.hiddenHomeModules.split(',').includes('system'));
  for (const hiddenHomeModules of ['tool', 'tool,system']) {
    const saved = { homeModuleOrder: 'limits,trends', hiddenHomeModules };
    const { preferences } = readViewPreferences(saved, defaults);
    assert.equal(preferences.hiddenHomeModules, hiddenHomeModules);
    assert.equal(readViewPreferences(preferences, defaults).preferences.hiddenHomeModules, hiddenHomeModules);
  }
});

test('Home only counts available modules when rejecting an empty layout', () => {
  const seven = 'limits,tool,model,session,device,trends,subscriptions';
  const saved = readViewPreferences({ hiddenHomeModules: 'tool,device' }, defaults).preferences;
  assert.equal(normalizeViewPatch({ hiddenHomeModules: seven }, saved).hiddenHomeModules, '');
  assert.equal(readViewPreferences({ hiddenHomeModules: seven + ',system,plugin:demo/panel' }, defaults)
    .preferences.hiddenHomeModules, 'system,plugin:demo/panel');
  assert.equal(normalizeViewPatch({ hiddenHomeModules: seven }, { ...defaults, systemMonitorEnabled: true }).hiddenHomeModules, seven);
  assert.equal(readViewPreferences({ hiddenHomeModules: seven, systemMonitorEnabled: true }, defaults).preferences.hiddenHomeModules, seven);
});

test('client aliases migrate across ordering, hiding and pinning without changing tracking', () => {
  const raw = Object.freeze({
    clients: 'codex', secret: 'fixture', clientDisplayOrder: 'kilocode,devin-cli,micode,other',
    hiddenClients: ['MICODE', 'mimo', 'unknown'], pinnedClients: 'devin-desktop,devin-cli,kilocode'
  });
  for (const result of [readViewPreferences(raw, defaults).preferences, normalizeViewPatch(raw, defaults)]) {
    assert.deepEqual(result.clientDisplayOrder.split(',').slice(0, 3), ['kilo', 'devin', 'mimo']);
    assert.equal(result.hiddenClients, 'mimo');
    assert.equal(result.pinnedClients, 'devin,kilo');
    assert.ok(!Object.hasOwn(result, 'clients'));
    assert.ok(!Object.hasOwn(result, 'secret'));
  }
});

test('missing plugin views and quota modules keep their placements and hidden items across edits', () => {
  const raw = {
    homeModuleOrder: 'plugin:demo/panel,session', hiddenHomeModules: 'plugin:demo/panel',
    homeLimitProviderOrder: 'plugin:demo:limits,claude', hiddenHomeLimitProviders: 'unknown,plugin:demo:limits,plugin:demo:limits',
    limitProviderHiddenItems: { 'plugin:demo:limits': ['credits', 'credits'] }
  };
  const { preferences } = readViewPreferences(raw, defaults);
  const edited = normalizeViewPatch({ sessionTitlesEnabled: false }, preferences);
  assert.ok(edited.homeModuleOrder.startsWith('plugin:demo/panel,session,'));
  assert.equal(edited.hiddenHomeModules, raw.hiddenHomeModules);
  assert.equal(edited.homeLimitProviderOrder, raw.homeLimitProviderOrder);
  assert.equal(edited.hiddenHomeLimitProviders, 'plugin:demo:limits');
  assert.deepEqual(edited.limitProviderHiddenItems, { 'plugin:demo:limits': ['credits'] });
  assert.deepEqual(normalizeViewPatch(raw, defaults), normalizeViewPatch({}, preferences));
  assert.equal(normalizeViewPatch({ homeLimitProviderOrder: defaults.limitProviderOrder }, edited).homeLimitProviderOrder, '');
});

test('omitted preferences retain the current layout while explicit clears opt back into defaults', () => {
  const current = Object.freeze(normalizeViewPatch({
    viewDisplayOrder: 'session,model', clientDisplayOrder: 'codex', hiddenViews: 'model',
    hiddenClients: 'codex', homeLimitProviderOrder: 'claude', homeLimitAccountCount: 6,
    homeActiveDaysWindow: 'year', periodTabOrder: ['month', 'today', 'allTime']
  }, defaults));
  assert.deepEqual(normalizeViewPatch({}, current), current);
  const changed = normalizeViewPatch({
    viewDisplayOrder: null, clientDisplayOrder: ['unknown'], hiddenViews: [], hiddenClients: null,
    homeLimitProviderOrder: null, homeLimitAccountCount: null, homeActiveDaysWindow: 'unknown', periodTabOrder: []
  }, current);
  assert.equal(changed.viewDisplayOrder, '');
  assert.equal(changed.clientDisplayOrder, '');
  assert.equal(changed.hiddenViews, '');
  assert.equal(changed.hiddenClients, '');
  assert.equal(changed.homeLimitProviderOrder, '');
  assert.deepEqual(changed.periodTabOrder, []);
  assert.equal(changed.homeActiveDaysWindow, 'year');
  assert.equal(changed.homeLimitAccountCount, 6);
  assert.equal(readViewPreferences({ homeLimitAccountCount: null }, defaults).preferences.homeLimitAccountCount, 1);
});

test('period and project preferences round-trip without coupling the session and provider gauges', () => {
  const raw = {
    periodTabOrder: ['week', 'bogus', 'week', 'month', 'today'], periodMonthMode: 'last30',
    projectBreakdownMode: 'model', separateQoderClients: 'on', sessionTitlesEnabled: 'off',
    showExactHomeTrendTokens: true, homeSessionDisplayMode: 'detailed', sessionContextMetric: ' remaining '
  };
  const loaded = readViewPreferences(raw, defaults).preferences;
  assert.deepEqual(loaded.periodTabOrder, ['week', 'month', 'today']);
  assert.equal(loaded.periodMonthMode, 'last30');
  assert.equal(loaded.projectBreakdownMode, 'model');
  assert.equal(loaded.separateQoderClients, true);
  assert.equal(loaded.sessionTitlesEnabled, false);
  assert.equal(loaded.showExactHomeTrendTokens, true);
  assert.equal(loaded.homeSessionDisplayMode, 'detailed');
  assert.equal(loaded.sessionContextMetric, 'remaining');
  assert.equal(normalizeViewPatch({ sessionContextMetric: 'invalid' }, loaded).sessionContextMetric, 'used');
  assert.deepEqual(normalizeViewPatch(raw, defaults), normalizeViewPatch({}, loaded));
});
