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
    entryDetailForChart: (points, days) => ({ days: days || undefined, withheld: false }),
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
  let entryPointsCalls = 0;
  chartApi.entryTrendPoints = () => {
    entryPointsCalls += 1;
    return [];
  };
  state.stats.dailySessionPeriodsWithheld = true;
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, 't3',
    'a partly withheld detail does not reset the selection');
  assert.equal(entryPointsCalls, 0,
    'filtering stays inactive while the preserved entry is unavailable — an all-zero curve under no pressed chip is worse than the unfiltered one');
  // The withheld day's detail returns: the preserved selection filters again.
  chartApi.entryTrendChoices = () => ['t3', 'codex-cli', 'unknown'];
  ctx.renderTrends();
  assert.equal(entryPointsCalls, 1,
    'the preserved selection resumes filtering when its entry returns');
  delete state.stats.dailySessionPeriodsWithheld;
  chartApi.entryTrendChoices = () => ['unknown'];
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, '',
    'a complete detail that no longer offers the entry clears the selection');
});

// The week, month, and long-range charts plot the preview rows as they are,
// so a day the snapshot guard passed against the live-patched Today window
// can still outcount the point another chart plots. That day is withheld for
// that chart only; the selection survives the gap like any other withholding
// instead of being cleared as a genuine loss.
test('Trends keeps the selection when a chart withholds an overcounting day', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'app.js'), 'utf8');
  const slice = js.slice(js.indexOf('function renderTrends()'), js.indexOf('\nfunction viewLabelById'));
  const chartApi = {
    selectPreviewSeries: () => ({ points: [], metric: 'tokens', labelKey: 'date' }),
    patchTodayBar: (points) => points,
    entryDetailForChart: () => ({ days: {}, withheld: true }),
    entryTrendChoices: () => ['codex-cli', 'unknown'],
    entryTrendPoints: () => []
  };
  const state = {
    period: 'week',
    stats: {
      historyPreview: { daily: [], monthly: [], summary: {} },
      periods: { today: { totalTokens: 101 } },
      dailySessionPeriods: { '2026-06-08': { totalTokens: 101, sessions: {} } }
    },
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

  let entryPointsCalls = 0;
  chartApi.entryTrendPoints = () => {
    entryPointsCalls += 1;
    return [];
  };
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, 't3',
    'a day withheld by the per-chart compatibility check does not reset the selection');
  assert.equal(entryPointsCalls, 0,
    'filtering stays inactive while the entry is withheld from this chart');

  // The chart's points catch up: the per-chart check passes and the
  // preserved selection filters again.
  chartApi.entryDetailForChart = (points, days) => ({ days: days || undefined, withheld: false });
  chartApi.entryTrendChoices = () => ['t3', 'codex-cli', 'unknown'];
  ctx.renderTrends();
  assert.equal(entryPointsCalls, 1,
    'the preserved selection resumes filtering when the chart can carry it');

  // A complete detail that no longer offers the entry still clears it.
  chartApi.entryTrendChoices = () => ['unknown'];
  ctx.renderTrends();
  assert.equal(state.trendEntryFilter, '',
    'a complete detail that no longer offers the entry clears the selection');
});
