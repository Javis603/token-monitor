'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// The entry selection lives inside app.js' renderTrends, which is driven here
// through a slice of the function body with the chart helpers stubbed: the
// choices stub mirrors what entryTrendChoices derives — only unknown while the
// daily detail is withheld, the entries once it returns.
test('Trends keeps the entry selection while daily detail is temporarily withheld', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'app.js'), 'utf8');
  const slice = js.slice(js.indexOf('function renderTrends()'), js.indexOf('\nfunction viewLabelById'));
  const chartApi = {
    selectPreviewSeries: () => ({ points: [], metric: 'tokens', labelKey: 'date' }),
    patchTodayBar: (points) => points,
    entryTrendChoices: (points, days) => (days ? ['t3', 'unknown'] : ['unknown']),
    entryTrendPoints: () => []
  };
  const state = {
    period: 'today',
    stats: { historyPreview: { daily: [], monthly: [], summary: {} }, periods: { today: { totalTokens: 101 } } },
    trendEntryFilter: 't3',
    periodLoadingReason: null,
    trendsActivating: false,
    animateChartsOnRender: false,
    trendTooltipBinding: null
  };
  const ctx = {
    window: { TokenMonitorUsageCharts: chartApi },
    state,
    captureTrendBarMotion: () => [],
    fixedPeriodRangesApi: { isDerived: () => false },
    hideTrendTooltip: () => {},
    rendererDom: { reconcileChildren: () => {} },
    els: { trendsPanel: {} },
    trendsGhostNodes: () => [],
    t: (key) => key
  };
  vm.runInNewContext(slice, ctx);

  // Detail withheld by the history-fit guard: the choice list carries only
  // unknown, so filtering is inactive — but the selection itself survives the
  // gap and resumes filtering when compatible detail returns.
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, 't3',
    'a temporarily withheld detail does not reset the selection');
  assert.equal(state.trendTooltipBinding, null);

  // Detail returns with the entry still offered: the preserved selection stays.
  state.stats.dailySessionPeriods = { '2026-12-08': { totalTokens: 101, sessions: {} } };
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, 't3',
    'the preserved selection resumes once compatible detail returns');

  // Detail present but the entry genuinely gone: the selection clears as before.
  chartApi.entryTrendChoices = () => ['unknown'];
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, '',
    'a detail that no longer offers the entry still clears the selection');

  // Only some days were withheld while compatible days for other entries
  // remain: the selected entry is missing from the choices because its day is
  // withheld, not because the attribution is lost — the selection survives
  // until the detail returns, and a complete detail without the entry still
  // clears it.
  state.trendEntryFilter = 't3';
  chartApi.entryTrendChoices = () => ['codex-cli', 'unknown'];
  state.stats.dailySessionPeriodsWithheld = true;
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, 't3',
    'a partly withheld detail does not reset the selection');
  delete state.stats.dailySessionPeriodsWithheld;
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, '',
    'a complete detail that no longer offers the entry clears the selection');
});
