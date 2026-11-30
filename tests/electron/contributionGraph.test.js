'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const graph = require('../../src/electron/renderer/contributionGraph');

test('contribution levels are quartiles of the busiest day, with zero empty', () => {
  assert.equal(graph.contributionLevel(0, 100), 0);
  assert.equal(graph.contributionLevel(-4, 100), 0);
  assert.equal(graph.contributionLevel(1, 100), 1);
  assert.equal(graph.contributionLevel(25, 100), 1);
  assert.equal(graph.contributionLevel(26, 100), 2);
  assert.equal(graph.contributionLevel(50, 100), 2);
  assert.equal(graph.contributionLevel(51, 100), 3);
  assert.equal(graph.contributionLevel(75, 100), 3);
  assert.equal(graph.contributionLevel(76, 100), 4);
  assert.equal(graph.contributionLevel(100, 100), 4);
  assert.equal(graph.contributionLevel(5, 0), 0);
});

test('the grid is Sunday-start week columns covering the last 53 GitHub weeks', () => {
  const model = graph.contributionGrid([{ date: '2026-06-01', tokens: 8 }], { endDate: '2026-06-07' });

  assert.equal(model.weeks, graph.WEEK_COLUMNS);
  assert.equal(model.cells[0].date, '2025-06-08');
  assert.equal(model.cells[0].row, 0);
  assert.equal(model.cells.at(-1).date, '2026-06-07');
  assert.equal(model.cells.at(-1).row, 0);
  assert.equal(model.cells.some((cell) => cell.date > '2026-06-07'), false);

  const monday = model.cells.find((cell) => cell.date === '2026-06-01');
  const saturday = model.cells.find((cell) => cell.date === '2026-06-06');
  assert.equal(monday.row, 1);
  assert.equal(saturday.row, 6);
  assert.equal(saturday.col, monday.col);
  assert.equal(model.cells.at(-1).col, monday.col + 1);
});

test('month labels sit on the week that contains the 1st', () => {
  const model = graph.contributionGrid([], { endDate: '2026-06-07' });
  const juneFirst = model.cells.find((cell) => cell.date === '2026-06-01');
  const decemberFirst = model.cells.find((cell) => cell.date === '2025-12-01');
  assert.equal(model.monthLabels.find((mark) => mark.col === juneFirst.col).label, 'Jun');
  assert.equal(model.monthLabels.find((mark) => mark.col === decemberFirst.col).label, 'Dec');

  // 2025-11-30 is the opening Sunday and 2025-12-01 is the Monday of that same
  // week, so November has no room and December keeps the column.
  const opening = graph.contributionGrid([], { endDate: '2026-11-30' });
  assert.equal(opening.cells[0].date, '2025-11-30');
  assert.equal(opening.cells.find((cell) => cell.date === '2025-12-01').col, 0);
  assert.equal(opening.monthLabels[0].label, 'Dec');
  assert.equal(opening.monthLabels[0].col, 0);
});

test('levels use the busiest shown day and ignore tokens outside the range', () => {
  const model = graph.contributionGrid([
    { date: '2026-06-01', tokens: 10 },
    { date: '2026-06-02', tokens: 3 },
    { date: '2026-06-01', tokens: 10 },
    { date: '2020-01-01', tokens: 10000 }
  ], { endDate: '2026-06-07' });

  const first = model.cells.find((cell) => cell.date === '2026-06-01');
  const second = model.cells.find((cell) => cell.date === '2026-06-02');
  assert.equal(first.tokens, 20);
  assert.equal(first.level, 4);
  assert.equal(second.level, 1);
  assert.equal(model.maxTokens, 20);
  assert.equal(model.activeDays, 2);
  assert.equal(model.totalTokens, 23);
});

test('tooltips and the summary count nonzero days in the shown range', () => {
  assert.equal(graph.contributionTooltip(12345, '2026-11-29'), '12,345 tokens on November 29, 2026');
  assert.equal(graph.contributionTooltip(1, '2026-11-29'), '1 token on November 29, 2026');
  assert.equal(graph.contributionTooltip(0, '2026-11-29'), 'No tokens on November 29, 2026');
  assert.equal(graph.contributionSummary(77, 12345), '77 active days · 12,345 tokens');
  assert.equal(graph.contributionSummary(1, 1), '1 active day · 1 token');
  assert.equal(graph.contributionSummary(0, 0), '0 active days · 0 tokens');
});

test('the svg draws weekday labels, month labels, and a five-step legend', () => {
  const model = graph.contributionGraph([{ date: '2026-11-29', tokens: 12345 }], { endDate: '2026-11-30', cell: 9, gap: 3, radius: 2 });
  const weekdays = [...model.weekdayHtml.matchAll(/class="gh-dow"[^>]*>([^<]+)/g)].map((match) => match[1]);
  assert.deepEqual(weekdays, ['Mon', 'Wed', 'Fri']);
  assert.doesNotMatch(model.svg, /class="gh-dow"/);
  assert.match(model.svg, /class="gh-month"[^>]*>Nov</);
  assert.match(model.svg, /data-tip="12,345 tokens on November 29, 2026"/);
  assert.match(model.svg, /data-level="4"/);
  assert.match(model.svg, /No tokens on November 30, 2026/);
  assert.equal(model.summary, '1 active day · 12,345 tokens');
  assert.equal((model.legendHtml.match(/class="gh-swatch"/g) || []).length, 5);
  assert.match(model.legendHtml, /^<span class="gh-legend-label">Less<\/span>/);
  assert.match(model.legendHtml, /<span class="gh-legend-label">More<\/span>$/);
});

test('Home swaps the activity heatmap for the contribution graph', () => {
  const renderer = path.join(__dirname, '../../src/electron/renderer');
  const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(renderer, 'styles.css'), 'utf8');
  const body = app.slice(app.indexOf('function renderHomeTrendsModule'), app.indexOf('function renderHomePluginModule'));
  assert.match(body, /TokenMonitorContributionGraph\.contributionGraph\(/);
  assert.doesNotMatch(body, /heatmapSvg\(/);
  assert.match(app, /\.gh-day\[data-d\]/);
  assert.match(app, /cell\.dataset\.tip/);
  assert.match(html, /<script src="contributionGraph\.js"><\/script>/);
  assert.match(css, /--gh-0: light-dark\(#ebedf0, #161b22\)/);
  assert.match(css, /--gh-4: light-dark\(#216e39, #39d353\)/);
  assert.match(css, /\.home-activity-tooltip\.is-contrib/);
});
