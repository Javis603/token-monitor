'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  weekStartKey, dailyBarsChart, candleChart, computeHeatmapIntensities, contribHeatmap, statsCards, sparklinePreview,
  areaLineChart, areaLineSvg, heatmapSvg, rollingYearHeatmap
} = require('../../src/electron/renderer/usageCharts');

test('computeHeatmapIntensities derives independent metrics from raw values', () => {
  const daily = [
    { date: '2026-06-01', tokens: 100, cost: 1, intensity: 4, costIntensity: 4 },
    { date: '2026-06-02', tokens: 25, cost: 4, intensity: 1, costIntensity: 1 }
  ];
  const rows = computeHeatmapIntensities(daily);

  assert.deepEqual(rows.map((row) => row.tokenIntensity), [4, 2]);
  assert.deepEqual(rows.map((row) => row.costIntensity), [2, 4]);
  assert.deepEqual(rows.map((row) => row.intensity), [2, 4]);
  assert.equal(daily[0].tokenIntensity, undefined);
  assert.equal(daily[0].costIntensity, 4);
});

test('computeHeatmapIntensities handles preview rows with one empty metric', () => {
  const tokenOnly = computeHeatmapIntensities([{ date: 'a', tokens: 10, cost: 0 }]);
  assert.deepEqual(tokenOnly[0], { date: 'a', tokens: 10, cost: 0, intensity: 0, costIntensity: 0, tokenIntensity: 4 });
  const costOnly = computeHeatmapIntensities([{ date: 'a', tokens: 0, cost: 2 }]);
  assert.deepEqual(costOnly[0], { date: 'a', tokens: 0, cost: 2, intensity: 4, costIntensity: 4, tokenIntensity: 0 });
});

test('weekStartKey returns the Monday of the given date (UTC)', () => {
  assert.equal(weekStartKey('2026-06-08'), '2026-06-08'); // Monday -> itself
  assert.equal(weekStartKey('2026-06-07'), '2026-06-01'); // Sunday -> prior Monday
  assert.equal(weekStartKey('2026-06-03'), '2026-06-01'); // Wednesday -> Monday
});

const BAR_OPTS = { width: 100, height: 100, padTop: 0, padRight: 0, padBottom: 0, padLeft: 0, gap: 0 };

test('dailyBarsChart stacks segments bottom-up in global key order, scaled to max total', () => {
  const series = [
    { date: 'd1', perClient: { claude: { tokens: 50 }, codex: { tokens: 50 } } }, // total 100 (the max)
    { date: 'd2', perClient: { claude: { tokens: 25 } } }                          // total 25
  ];
  const c = dailyBarsChart(series, { ...BAR_OPTS, stackBy: 'client', metric: 'tokens' });

  assert.equal(c.maxTotal, 100);
  assert.deepEqual(c.keys, ['claude', 'codex']); // claude 75 total > codex 50
  assert.equal(c.bars.length, 2);

  const b0 = c.bars[0];
  assert.equal(b0.label, 'd1');
  assert.equal(b0.x, 0);
  assert.equal(b0.width, 50);
  assert.equal(b0.total, 100);
  assert.deepEqual(b0.segments[0], { key: 'claude', value: 50, x: 0, width: 50, y: 50, height: 50 });
  assert.deepEqual(b0.segments[1], { key: 'codex', value: 50, x: 0, width: 50, y: 0, height: 50 });

  const b1 = c.bars[1];
  assert.equal(b1.x, 50);
  assert.deepEqual(b1.segments, [{ key: 'claude', value: 25, x: 50, width: 50, y: 75, height: 25 }]);
});

test('dailyBarsChart tolerates empty series', () => {
  const c = dailyBarsChart([], BAR_OPTS);
  assert.deepEqual(c.bars, []);
  assert.deepEqual(c.keys, []);
  assert.equal(c.maxTotal, 1); // never divides by zero
});

// A legacy or older-Hub history payload can still carry the raw Tokscale alias
// beside its canonical id (coerceHistory() does not canonicalize). The chart is
// the only place the Trends legend reads its keys and segments from, so folding
// here is what keeps the chart and the breakdown agreeing on one Antigravity row.
test('dailyBarsChart folds a legacy client alias into one canonical series', () => {
  const series = [{
    date: '2026-09-18',
    tokens: 30,
    perClient: { antigravity: { tokens: 10, cost: 1 }, 'antigravity-cli': { tokens: 20, cost: 2 } },
    perModel: { 'gemini-3.8-flash': { tokens: 30 } }
  }];

  const c = dailyBarsChart(series, { ...BAR_OPTS, stackBy: 'client', metric: 'tokens' });
  assert.deepEqual(c.keys, ['antigravity']);
  assert.deepEqual(c.bars[0].segments.map((s) => ({ key: s.key, value: s.value })), [{ key: 'antigravity', value: 30 }]);
  assert.equal(c.bars[0].total, 30);

  // The model axis has its own key space and must be left alone.
  const byModel = dailyBarsChart(series, { ...BAR_OPTS, stackBy: 'model', metric: 'tokens' });
  assert.deepEqual(byModel.keys, ['gemini-3.8-flash']);
});

// The chart must fold exactly what the breakdown beside it folds. A wider fold
// here would make the two disagree about the same day: the chart would show one
// series while the breakdown kept the raw id as a second row.
test('dailyBarsChart leaves raw ids the breakdown does not fold as separate series', () => {
  const series = [{
    date: '2026-09-18',
    tokens: 30,
    perClient: { pi: { tokens: 10 }, omp: { tokens: 20 } },
    perModel: {}
  }];

  const c = dailyBarsChart(series, { ...BAR_OPTS, stackBy: 'client', metric: 'tokens' });
  assert.deepEqual(c.keys.slice().sort(), ['omp', 'pi']);
  assert.equal(c.bars[0].total, 30);
});

test('candleChart groups days into bucketDays-wide OHLC candles anchored to the latest day', () => {
  // 9 consecutive days, values 1..9, bucketed 3-at-a-time anchored to 06-09:
  //   [06-01,02,03] [06-04,05,06] [06-07,08,09]
  const daily = Array.from({ length: 9 }, (_, i) => ({ date: `2026-06-0${i + 1}`, tokens: i + 1 }));
  const c = candleChart(daily, { width: 100, height: 100, padTop: 0, padRight: 0, padBottom: 0, padLeft: 0, gap: 0, metric: 'tokens', bucketDays: 3 });

  assert.equal(c.bucketDays, 3);
  assert.equal(c.maxVal, 9);
  assert.equal(c.candles.length, 3);

  const b0 = c.candles[0]; // oldest bucket, left-most
  assert.deepEqual([b0.key, b0.endKey, b0.days], ['2026-06-01', '2026-06-03', 3]);
  assert.deepEqual([b0.open, b0.high, b0.low, b0.close, b0.up], [1, 3, 1, 3, true]);

  const b2 = c.candles[2]; // newest bucket, right-most
  assert.deepEqual([b2.key, b2.endKey], ['2026-06-07', '2026-06-09']);
  assert.deepEqual([b2.open, b2.high, b2.low, b2.close], [7, 9, 7, 9]);
  assert.equal(b2.yHigh, 0); // high == maxVal → top of plot
});

test('candleChart high/low protrude past the body when a mid-bucket day spikes', () => {
  // open=1, close=2, but the middle day spikes to 9 → upper wick reaches 9.
  const daily = [
    { date: '2026-06-07', tokens: 1 },
    { date: '2026-06-08', tokens: 9 },
    { date: '2026-06-09', tokens: 2 }
  ];
  const c = candleChart(daily, { metric: 'tokens', bucketDays: 3 });
  assert.equal(c.candles.length, 1);
  assert.deepEqual(
    [c.candles[0].open, c.candles[0].high, c.candles[0].low, c.candles[0].close],
    [1, 9, 1, 2]
  );
  assert.ok(c.candles[0].high > Math.max(c.candles[0].open, c.candles[0].close)); // real wick
});

test('candleChart tolerates empty input', () => {
  const c = candleChart([], { metric: 'tokens' });
  assert.deepEqual(c.candles, []);
  assert.equal(c.maxVal, 1);
});

test('contribHeatmap lays days on a Sunday-started week grid, filling gaps with 0', () => {
  const daily = [
    { date: '2026-06-01', intensity: 4 }, // Mon -> col 0, row 1
    { date: '2026-06-07', intensity: 2 }, // Sun -> col 1, row 0
    { date: '2026-06-08', intensity: 1 }  // Mon -> col 1, row 1
  ];
  const h = contribHeatmap(daily, { cell: 11, gap: 2 });

  assert.equal(h.cells.length, 9);   // 05-31 (prior Sunday) .. 06-08 inclusive
  assert.equal(h.weeks, 2);

  const byDate = Object.fromEntries(h.cells.map((c) => [c.date, c]));
  assert.deepEqual(
    { col: byDate['2026-06-01'].col, row: byDate['2026-06-01'].row, intensity: byDate['2026-06-01'].intensity, x: byDate['2026-06-01'].x, y: byDate['2026-06-01'].y },
    { col: 0, row: 1, intensity: 4, x: 0, y: 13 }
  );
  assert.equal(byDate['2026-05-31'].row, 0);     // grid starts on the prior Sunday
  assert.equal(byDate['2026-06-07'].col, 1);
  assert.equal(byDate['2026-06-07'].row, 0);
  assert.equal(byDate['2026-06-07'].tokens, 0);
  assert.equal(byDate['2026-06-08'].col, 1);
  assert.equal(byDate['2026-06-08'].x, 13);
  assert.equal(byDate['2026-06-03'].intensity, 0); // gap day filled with 0
  // June is labelled at the column that contains the 1st (col 0 here), so the first
  // month sits flush at the grid's left edge; cell/gap are exposed for label placement.
  assert.deepEqual(h.monthLabels, [{ col: 0, label: '2026-06' }]);
  assert.equal(h.cell, 11);
  assert.equal(h.gap, 2);
});

test('contribHeatmap carries daily token values for hover titles', () => {
  const h = contribHeatmap([{ date: '2026-06-01', intensity: 4, tokens: 1234, cost: 0.5 }], { cell: 11, gap: 2 });
  const cell = h.cells.find((c) => c.date === '2026-06-01');
  assert.equal(cell.tokens, 1234);
  assert.equal(cell.cost, 0.5);
});

test('contribHeatmap tolerates empty input', () => {
  const h = contribHeatmap([], {});
  assert.deepEqual(h.cells, []);
  assert.equal(h.weeks, 0);
});

test('heatmapSvg scales its corner radius for compact variants', () => {
  const svg = heatmapSvg({
    width: 9,
    height: 9,
    cell: 9,
    gap: 3,
    cells: [{ date: '2026-06-22', intensity: 4, x: 0, y: 0, size: 9 }],
    monthLabels: []
  }, { radius: 2 });

  assert.match(svg, /rx="2"/);
});

test('heatmapSvg keeps normal geometry without directional hover scaling', () => {
  const svg = heatmapSvg({
    width: 24,
    height: 21,
    cell: 9,
    gap: 3,
    cells: [
      { date: '2026-06-22', intensity: 4, x: 0, y: 0, size: 9 },
      { date: '2026-06-30', intensity: 3, x: 15, y: 12, size: 9 }
    ],
    monthLabels: [{ col: 0, label: '2026-06' }]
  }, { spotlightId: 'testSpotlight' });

  assert.match(svg, /viewBox="0 0 24 37" width="24" height="37"/);
  assert.match(svg, /class="heat lvl-4" data-d="2026-06-22"[^>]*x="0" y="0" width="9" height="9"/);
  assert.match(svg, /class="heat lvl-3" data-d="2026-06-30"[^>]*x="15" y="12" width="9" height="9"/);
  assert.match(svg, /class="heat heat-bright lvl-4" x="0" y="0" width="9" height="9"/);
  assert.match(svg, /<mask id="testSpotlightMask"><rect x="0" y="0" width="24" height="21"/);
  assert.match(svg, /class="heat-month" x="0" y="33"/);
});

test('heatmapSvg embeds escaped per-cell descriptions when supplied', () => {
  const svg = heatmapSvg({
    width: 9,
    height: 9,
    cell: 9,
    gap: 3,
    cells: [{ date: '2026-06-22', intensity: 4, tokens: 1234, x: 0, y: 0, size: 9 }],
    monthLabels: []
  }, { titleOf: (cell) => `${cell.date} < ${cell.tokens}` });

  assert.match(svg, /<desc>2026-06-22 &lt; 1234<\/desc>/);
});

test('heatmapSvg can include a glow filter for hovered cells', () => {
  const svg = heatmapSvg({
    width: 9,
    height: 9,
    cell: 9,
    gap: 3,
    cells: [{ date: '2026-06-22', intensity: 4, tokens: 1234, x: 0, y: 0, size: 9 }],
    monthLabels: []
  }, { glowFilterId: 'homeActivityHeatGlow' });

  assert.match(svg, /<defs><filter id="homeActivityHeatGlow"/);
  assert.match(svg, /<feDropShadow/);
  assert.equal((svg.match(/flood-color="rgb\(var\(--chart-heat-2-rgb, 120, 190, 255\)\)"/g) || []).length, 2);
});

test('heatmapSvg can include a spotlight layer with cell data attributes', () => {
  const svg = heatmapSvg({
    width: 9,
    height: 9,
    cell: 9,
    gap: 3,
    cells: [{ date: '2026-06-22', intensity: 4, tokens: 1234, cost: 0.25, x: 0, y: 0, size: 9 }],
    monthLabels: []
  }, { spotlightId: 'homeActivitySpotlight' });

  assert.match(svg, /id="homeActivitySpotlightGradient"/);
  assert.match(svg, /id="homeActivitySpotlightMask"/);
  assert.match(svg, /class="heat-base-layer"/);
  assert.match(svg, /class="heat-bright-layer"/);
  assert.match(svg, /data-d="2026-06-22"/);
  assert.match(svg, /data-t="1234"/);
});

test('statsCards returns ordered descriptors with kinds and coerced values', () => {
  const cards = statsCards({
    totalTokens: 100, totalCost: 1.5, activeDays: 3, currentStreak: 2,
    activeTimeMs: 3600000, longestStreak: 5, peakDayTokens: 40, favoriteModel: 'opus', messages: 12
  });
  assert.deepEqual(cards.map((c) => c.key),
    ['totalTokens', 'totalCost', 'activeDays', 'currentStreak', 'activeTimeMs', 'peakDayTokens', 'favoriteModel', 'messages']);
  assert.deepEqual(cards[0], { key: 'totalTokens', kind: 'tokens', value: 100 });
  assert.deepEqual(cards.find((c) => c.key === 'activeTimeMs'), { key: 'activeTimeMs', kind: 'duration', value: 3600000 });
  assert.equal(cards.find((c) => c.key === 'longestStreak'), undefined);
  assert.deepEqual(cards.find((c) => c.key === 'favoriteModel'), { key: 'favoriteModel', kind: 'model', value: 'opus' });
  assert.deepEqual(cards.find((c) => c.key === 'messages'), { key: 'messages', kind: 'count', value: 12 });
});

test('statsCards coerces a missing/empty summary to zeros and empty model', () => {
  const cards = statsCards(undefined);
  assert.equal(cards.find((c) => c.key === 'totalTokens').value, 0);
  assert.equal(cards.find((c) => c.key === 'favoriteModel').value, '');
});

test('sparklinePreview builds scaled mini bars and flags the last one', () => {
  const points = [{ tokens: 10 }, { tokens: 20 }, { tokens: 5 }];
  const s = sparklinePreview(points, { width: 30, height: 10, gap: 0, metric: 'tokens' });

  assert.equal(s.maxVal, 20);
  assert.equal(s.bars.length, 3);
  assert.deepEqual(s.bars[1], { value: 20, x: 10, width: 10, y: 0, height: 10, last: false });
  assert.equal(s.bars[0].height, 5);  // 10/20 * 10
  assert.equal(s.bars[0].y, 5);
  assert.equal(s.bars[2].last, true);
});

test('sparklinePreview keeps zero values at true zero height', () => {
  const s = sparklinePreview([{ tokens: 0 }, { tokens: 10 }, { tokens: 0 }], {
    width: 30, height: 10, gap: 0, metric: 'tokens'
  });

  assert.deepEqual(s.bars.map((bar) => [bar.value, bar.y, bar.height]), [
    [0, 10, 0], [10, 0, 10], [0, 10, 0]
  ]);
});

test('sparklinePreview tolerates empty input', () => {
  const s = sparklinePreview([], {});
  assert.deepEqual(s.bars, []);
  assert.equal(s.maxVal, 1);
});

test('areaLineChart maps daily values into bounded points and paths', () => {
  const model = areaLineChart([
    { date: '2026-06-01', tokens: 10 },
    { date: '2026-06-02', tokens: 20 },
    { date: '2026-06-03', tokens: 0 }
  ], { width: 120, height: 60, padTop: 0, padRight: 0, padBottom: 0, padLeft: 0, metric: 'tokens' });

  assert.equal(model.maxVal, 20);
  assert.equal(model.points.length, 3);
  assert.deepEqual(model.points.map((p) => p.value), [10, 20, 0]);
  assert.ok(model.linePath.startsWith('M'));
  assert.ok(model.areaPath.endsWith('Z'));
  assert.ok(model.points.every((p) => p.y >= 0 && p.y <= 60));
});

test('areaLineSvg renders line and filled area paths', () => {
  const model = areaLineChart([{ date: '2026-06-01', tokens: 5 }], { width: 80, height: 40 });
  const svg = areaLineSvg(model);
  assert.match(svg, /^<svg /);
  assert.match(svg, /viewBox="0 0 80 40"/);
  assert.match(svg, /class="area-line-fill"/);
  assert.match(svg, /class="area-line-stroke"/);
  // The fill is a blue vertical gradient (defined in styles.css), not the accent slab.
  assert.match(svg, /<linearGradient id="area-line-grad"/);
  assert.match(svg, /fill="url\(#area-line-grad\)"|class="area-line-fill"/);
});

test('stretched area line keeps a uniform on-screen stroke width', () => {
  // areaLineSvg stretches a fixed viewBox with preserveAspectRatio="none"; without a
  // non-scaling stroke a wide window turns the line into a thick-on-slopes ribbon.
  const model = areaLineChart([{ date: '2026-06-01', tokens: 5 }, { date: '2026-06-02', tokens: 9 }], { width: 300, height: 70 });
  assert.match(areaLineSvg(model), /preserveAspectRatio="none"/);
  const css = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/styles.css'), 'utf8');
  const rule = css.match(/\.area-line-stroke \{[^}]*\}/)?.[0] || '';
  assert.match(rule, /vector-effect: non-scaling-stroke/);
});

test('areaLineChart can smooth a compact trend path', () => {
  const model = areaLineChart([
    { date: '2026-06-01', tokens: 10 },
    { date: '2026-06-02', tokens: 30 },
    { date: '2026-06-03', tokens: 15 }
  ], { width: 120, height: 60, curve: true });

  assert.match(model.linePath, / C/);
  assert.match(model.areaPath, / C/);
});

test('rollingYearHeatmap keeps a full 12-month, seven-row grid at normal cell size', () => {
  const model = rollingYearHeatmap([
    { date: '2025-07-01', intensity: 1 },
    { date: '2026-06-20', intensity: 4 }
  ], { endDate: '2026-06-20', cell: 8, gap: 3 });

  assert.equal(model.height, 74);
  assert.ok(model.weeks >= 51 && model.weeks <= 54);
  assert.ok(model.width > 500);
  assert.equal(model.monthLabels.length, 12);
  assert.ok(model.cells.every((cell) => cell.row >= 0 && cell.row < 7));
});

const { selectPreviewSeries, patchTodayBar, sparklineSvg, entryDetailForChart } = require('../../src/electron/renderer/usageCharts');

const PREVIEW = {
  daily: [
    { date: '2026-05-31', tokens: 1, cost: 0 },
    { date: '2026-06-01', tokens: 2, cost: 0 }, { date: '2026-06-02', tokens: 3, cost: 0 },
    { date: '2026-06-03', tokens: 4, cost: 0 }, { date: '2026-06-04', tokens: 5, cost: 0 },
    { date: '2026-06-05', tokens: 6, cost: 0 }, { date: '2026-06-06', tokens: 7, cost: 0 },
    { date: '2026-06-07', tokens: 8, cost: 0 }, { date: '2026-06-08', tokens: 9, cost: 0 }
  ],
  monthly: [{ month: '2026-05', tokens: 50, cost: 0 }, { month: '2026-06', tokens: 44, cost: 0 }]
};

test('selectPreviewSeries maps period to the right points', () => {
  const day = selectPreviewSeries(PREVIEW, 'today');
  assert.equal(day.points.length, 7);                       // last 7 daily
  assert.deepEqual(day.points.map((p) => p.date), ['2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08']);

  const month = selectPreviewSeries(PREVIEW, 'month');
  assert.deepEqual(month.points.map((p) => p.date), ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08']);

  const total = selectPreviewSeries(PREVIEW, 'allTime');
  assert.deepEqual(total.points.map((p) => p.month), ['2026-05', '2026-06']);
});

test('patchTodayBar updates the local today row without mutating history', () => {
  const points = [{ date: '2026-06-07', tokens: 1 }, { date: '2026-06-08', tokens: 2 }];
  const out = patchTodayBar(points, 99, '2026-06-08');
  assert.deepEqual(out.map((point) => point.date), [
    '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08'
  ]);
  assert.deepEqual(out[6], { date: '2026-06-08', tokens: 99 });
  assert.equal(points[1].tokens, 2);          // original not mutated
});

test('patchTodayBar builds a calendar window from empty history when live usage exists', () => {
  const out = patchTodayBar([], 99, '2026-06-08');

  assert.deepEqual(out.map((point) => point.date), [
    '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08'
  ]);
  assert.deepEqual(out.map((point) => point.tokens), [0, 0, 0, 0, 0, 0, 99]);
});

test('patchTodayBar keeps empty state when history and live usage are both empty', () => {
  assert.deepEqual(patchTodayBar([], 0, '2026-06-08'), []);
});

test('patchTodayBar fills missing calendar days in a sparse history', () => {
  const points = [{ date: '2026-08-01', tokens: 21000 }];
  const out = patchTodayBar(points, 0, '2026-08-05');

  assert.deepEqual(out.map((point) => point.date), [
    '2026-07-30', '2026-07-31', '2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05'
  ]);
  assert.deepEqual(out.map((point) => point.tokens), [0, 0, 21000, 0, 0, 0, 0]);
  assert.deepEqual(points, [{ date: '2026-08-01', tokens: 21000 }]); // original not mutated
});

test('patchTodayBar keeps earlier values while replacing an existing today row', () => {
  const points = [{ date: '2026-08-01', tokens: 21000 }, { date: '2026-08-05', tokens: 2 }];
  const out = patchTodayBar(points, 0, '2026-08-05');

  assert.equal(out.find((point) => point.date === '2026-08-05').tokens, 0);
  assert.equal(out.find((point) => point.date === '2026-08-01').tokens, 21000);
  assert.equal(points[1].tokens, 2);          // original not mutated
});

test('cross-day live bar keeps the current date and description on the same slot', () => {
  const points = patchTodayBar([
    { date: '2026-08-04', tokens: 500 },
    { date: '2026-08-05', tokens: 507_800_000 }
  ], 11_751_310, '2026-08-06');
  const model = sparklinePreview(points, { width: 300, height: 120, gap: 0.3, metric: 'tokens' });
  const titles = points.map((point) => `${point.date} · ${point.tokens}`);
  const svg = sparklineSvg(model, { titles });

  assert.deepEqual(points.slice(-2), [
    { date: '2026-08-05', tokens: 507_800_000 },
    { date: '2026-08-06', tokens: 11_751_310 }
  ]);
  assert.deepEqual([...svg.matchAll(/<desc>([^<]+)/g)].map((match) => match[1]).slice(-2), [
    '2026-08-05 · 507800000',
    '2026-08-06 · 11751310'
  ]);
});

test('sparklineSvg renders one rect per bar and marks the last', () => {
  const model = sparklinePreview([{ tokens: 1 }, { tokens: 2 }], { width: 20, height: 10, gap: 0, metric: 'tokens' });
  const svg = sparklineSvg(model);
  assert.match(svg, /^<svg /);
  assert.match(svg, /viewBox="0 0 20 10"/);
  assert.equal((svg.match(/<rect /g) || []).length, 2);
  assert.match(svg, /spark-bar--last/);
  assert.doesNotMatch(svg, /<desc>/); // no titles unless provided
});

test('sparklineSvg can mark zero-value trend dates without changing bar height', () => {
  const model = sparklinePreview([{ tokens: 0 }, { tokens: 2 }], {
    width: 20, height: 10, gap: 0, metric: 'tokens'
  });
  const svg = sparklineSvg(model, { titles: ['zero', 'two'], showZeroMarkers: true });
  assert.match(svg, /class="spark-zero-marker"/);
  assert.match(svg, /<desc>zero<\/desc>/);
  assert.match(svg, /class="spark-bar spark-bar--last"/);
  assert.doesNotMatch(svg, /spark-zero-marker--last/);
});

test('sparklineSvg marks a trailing zero-value date as the last marker', () => {
  const model = sparklinePreview([{ tokens: 2 }, { tokens: 0 }], {
    width: 20, height: 10, gap: 0, metric: 'tokens'
  });
  const svg = sparklineSvg(model, { titles: ['two', 'zero'], showZeroMarkers: true });

  assert.equal(model.bars[1].height, 0);
  assert.match(svg, /class="spark-zero-marker spark-zero-marker--last"/);
  assert.match(svg, /<desc>zero<\/desc>/);
});

test('sparklineSvg embeds per-bar descriptions when supplied and escapes them', () => {
  const model = sparklinePreview([{ tokens: 1 }, { tokens: 2 }], { width: 20, height: 10, gap: 0, metric: 'tokens' });
  const svg = sparklineSvg(model, { titles: ['6/7 · 1', 'a<b&c'] });
  assert.match(svg, /<desc>6\/7 · 1<\/desc>/);
  assert.match(svg, /<desc>a&lt;b&amp;c<\/desc>/);
});

// The snapshot-level compatibility guard judges detail against the Today
// chart's live-patched window; entryDetailForChart re-checks it against the
// points the rendered chart actually plots (preview rows elsewhere).
test('entryDetailForChart withholds a day that outcounts the plotted point', () => {
  const days = {
    '2026-06-07': { sessions: { s1: { totalTokens: 40, sessionEntry: 'codex-cli' } } },
    '2026-06-08': { sessions: { s2: { totalTokens: 101, sessionEntry: 't3' } } }
  };
  const out = entryDetailForChart(
    [{ date: '2026-06-07', tokens: 40 }, { date: '2026-06-08', tokens: 100 }], days);
  assert.deepEqual(Object.keys(out.days), ['2026-06-07']);
  assert.equal(out.withheld, true);
  // The same detail fits the Today chart's live-patched point.
  const today = entryDetailForChart([{ date: '2026-06-08', tokens: 101 }], days);
  assert.equal(today.withheld, false);
  assert.ok(today.days['2026-06-08']);
  // The retained detail itself is never mutated.
  assert.equal(days['2026-06-08'].sessions.s2.totalTokens, 101);
});

test('entryDetailForChart judges a month point across its covered days', () => {
  const days = {
    '2026-06-07': { sessions: { a: { totalTokens: 60, sessionEntry: 't3' } } },
    '2026-06-08': { sessions: { b: { totalTokens: 81, sessionEntry: 't3' } } }
  };
  const out = entryDetailForChart([{ month: '2026-06', tokens: 140 }], days, { labelKey: 'month' });
  assert.equal(out.withheld, true);
  assert.deepEqual(Object.keys(out.days), []);
  const fits = entryDetailForChart([{ month: '2026-06', tokens: 141 }], days, { labelKey: 'month' });
  assert.equal(fits.withheld, false);
  assert.ok(fits.days['2026-06-07'] && fits.days['2026-06-08']);
});

test('entryDetailForChart keeps detail its points do not cover', () => {
  const days = { '2026-05-30': { sessions: { a: { totalTokens: 5, sessionEntry: 't3' } } } };
  const out = entryDetailForChart([{ date: '2026-06-08', tokens: 10 }], days);
  assert.equal(out.withheld, false);
  assert.ok(out.days['2026-05-30']);
});
