'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');
const {
  normalizeDashboardPatch,
  normalizeHeatmapMetric,
  readDashboardPreferences
} = require('../../src/electron/settings/dashboard.mts');

const defaults = Object.freeze(desktopSettings({}, 'darwin'));

test('only saved Dashboard settings migrate the legacy flat backdrop', () => {
  const backdrop = saved => readDashboardPreferences(saved, defaults, 'darwin').dashboardBackdrop;
  assert.equal(backdrop({}), 'inherit');
  assert.equal(backdrop({ dashboardFlat: true }), 'solid');
  assert.equal(backdrop({ dashboardFlat: 'true' }), 'inherit');
  assert.equal(backdrop({ dashboardFlat: true, dashboardBackdrop: null }), 'solid');
  assert.equal(backdrop({ dashboardFlat: true, dashboardBackdrop: '' }), 'inherit');
  assert.equal(backdrop({ dashboardFlat: true, dashboardBackdrop: 'vibrancy' }), 'vibrancy');
  assert.deepEqual(normalizeDashboardPatch({ dashboardFlat: true, dashboardBackdrop: null }, defaults, 'darwin'),
    { dashboardBackdrop: 'inherit' });
});

test('Dashboard backdrop settings respect the platform on both load and edit', () => {
  const mac = ['vibrancy', 'liquid-glass', 'liquid-glass-clear'];
  const windows = ['acrylic', 'mica', 'mica-alt', 'accent'];
  for (const [platform, modes] of [['darwin', mac], ['win32', windows], ['linux', []]]) {
    for (const mode of [...mac, ...windows, 'solid', 'inherit', 'transparent', 0]) {
      const input = { dashboardBackdrop: mode };
      const expected = mode === 'solid' || modes.includes(mode) ? mode : 'inherit';
      assert.equal(readDashboardPreferences(input, defaults, platform).dashboardBackdrop, expected);
      assert.equal(normalizeDashboardPatch(input, defaults, platform).dashboardBackdrop, expected);
    }
  }
});

test('Dashboard patches leave omitted preferences, bounds and unrelated settings alone', () => {
  assert.deepEqual(normalizeDashboardPatch({}, defaults, 'linux'), {});
  const patch = Object.freeze({
    dashboardBackdrop: undefined, dashboardFlat: true, dashboardWindowBounds: { x: 4 },
    dashboardFlowMode: undefined, secret: 'fixture', dashboardShowVelocity: false
  });
  assert.deepEqual(normalizeDashboardPatch(patch, defaults, 'linux'), { dashboardShowVelocity: false });
});

test('empty Dashboard toggles use install defaults on load and current choices on edit', () => {
  const toggles = {
    dashboardFollowPeriodTabs: false, dashboardShowVelocity: true, dashboardShowQuotas: true,
    dashboardShowFlowTooltips: true, dashboardHighlightLowLimits: true
  };
  for (const [key, initial] of Object.entries(toggles)) {
    assert.equal(defaults[key], initial);
    const current = { ...defaults, [key]: !initial };
    for (const value of [null, '']) {
      assert.equal(readDashboardPreferences({ [key]: value }, defaults, 'darwin')[key], initial);
      assert.deepEqual(normalizeDashboardPatch({ [key]: value }, current, 'darwin'), { [key]: !initial });
    }
    for (const value of [false, 0, 'off', ' NO ', 'false', '0', true, 1, 'other']) {
      assert.equal(normalizeDashboardPatch({ [key]: value }, current, 'darwin')[key],
        [true, 1, 'other'].includes(value));
    }
  }
});

test('Dashboard heatmap can inherit the widget metric or override it independently', () => {
  assert.equal(normalizeHeatmapMetric('unknown', 'tokens'), 'tokens');
  assert.equal(normalizeHeatmapMetric(' cost ', 'tokens'), 'cost');
  for (const [value, expected] of [[null, null], [' tokens ', 'tokens'], ['unknown', 'cost'], ['', 'cost']]) {
    const input = { dashboardHeatmapMetric: value };
    assert.equal(readDashboardPreferences(input, defaults, 'darwin').dashboardHeatmapMetric, expected);
    assert.deepEqual(normalizeDashboardPatch(input, defaults, 'darwin'), { dashboardHeatmapMetric: expected });
  }
});

test('Dashboard stage and window settings keep valid choices and normalize invalid modes', () => {
  for (const dashboardStageView of ['2d', '3d', 'flow']) {
    const patch = { dashboardStageView, dashboardFlowMode: 'stagger', dashboardRibbonMode: 'tokens', dashboardWindowBehavior: 'desktop' };
    assert.deepEqual(normalizeDashboardPatch(patch, defaults, 'win32'), patch);
  }
  assert.deepEqual(normalizeDashboardPatch({
    dashboardStageView: false, dashboardFlowMode: 'unknown', dashboardRibbonMode: null, dashboardWindowBehavior: ''
  }, defaults, 'win32'), {
    dashboardStageView: 'flow', dashboardFlowMode: 'sync', dashboardRibbonMode: 'tools', dashboardWindowBehavior: 'normal'
  });
});

test('Dashboard periods follow tab order while built-in and plugin quotas keep the chosen order', () => {
  const saved = Object.freeze({
    dashboardVisiblePeriods: Object.freeze(['month', 'missing', 'today', 'month', 'last7']),
    dashboardQuotaProviderOrder: ' CODEX,plugin:example:quota,unknown,claude,codex'
  });
  const expected = { dashboardVisiblePeriods: ['today', 'last7', 'month'], dashboardQuotaProviderOrder: 'codex,plugin:example:quota,claude' };
  assert.deepEqual(normalizeDashboardPatch(saved, defaults, 'linux'), expected);
  assert.deepEqual(readDashboardPreferences(saved, defaults, 'linux'), { ...expected, dashboardBackdrop: 'inherit' });
  assert.deepEqual(normalizeDashboardPatch({ dashboardVisiblePeriods: 'today', dashboardQuotaProviderOrder: null }, defaults, 'linux'),
    { dashboardVisiblePeriods: [], dashboardQuotaProviderOrder: '' });
});
