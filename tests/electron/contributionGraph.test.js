'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const graph = require('../../src/electron/renderer/contributionGraph');

test('levels are quartiles of the nonzero days, and a tied count stays on one level', () => {
  // Ranks: ceil(n * 0.25|0.5|0.75) - 1. Documented by GitHub's ContributionLevel enum.
  const thresholds = graph.quartileThresholds([1, 2, 3, 4, 10]);
  assert.deepEqual(thresholds, { q1: 2, q2: 3, q3: 4 });
  assert.equal(graph.contributionLevel(0, thresholds), 0);
  assert.equal(graph.contributionLevel(1, thresholds), 1);
  assert.equal(graph.contributionLevel(2, thresholds), 1);
  assert.equal(graph.contributionLevel(3, thresholds), 2);
  assert.equal(graph.contributionLevel(4, thresholds), 3);
  assert.equal(graph.contributionLevel(10, thresholds), 4);
  const tied = graph.quartileThresholds([5, 5]);
  assert.equal(graph.contributionLevel(5, tied), 1);
  assert.equal(graph.quartileThresholds([]), null);
  assert.equal(graph.contributionLevel(4, null), 0);
});

test('the window is today back one year, with a partial last week and no later days', () => {
  const model = graph.contributionGrid([], { endDate: '2026-11-30' });
  assert.deepEqual(graph.contributionRange('2026-11-30'), { start: '2025-11-30', end: '2026-11-30' });
  assert.equal(model.cells[0].date, '2025-11-30');
  assert.equal(model.cells[0].row, 0);
  assert.equal(model.cells.at(-1).date, '2026-11-30');
  assert.equal(model.cells.at(-1).row, 1);
  assert.equal(model.cells.some((cell) => cell.date > '2026-11-30'), false);
  const lastColumn = model.columns[model.weeks - 1];
  assert.equal(lastColumn[0].date, '2026-11-29');
  assert.equal(lastColumn[1].date, '2026-11-30');
  assert.equal(lastColumn[2], null);
  assert.equal(graph.contributionRange('2024-02-29').start, '2023-02-28');
});

test('month labels use the week columns a month owns and skip a month with fewer than two', () => {
  const model = graph.contributionGrid([], { endDate: '2026-11-30' });
  assert.deepEqual(model.monthLabels.map((mark) => [mark.label, mark.span]), [
    ['Dec', 4], ['Jan', 4], ['Feb', 4], ['Mar', 5], ['Apr', 4], ['May', 5],
    ['Jun', 4], ['Jul', 4], ['Aug', 5], ['Sep', 4], ['Oct', 4], ['Nov', 5]
  ]);
});

test('levels ignore days outside the window', () => {
  const model = graph.contributionGrid([
    { date: '2026-11-29', tokens: 4 },
    { date: '2026-11-30', tokens: 4 },
    { date: '2020-01-01', tokens: 10000 }
  ], { endDate: '2026-11-30' });
  const shown = model.cells.filter((cell) => cell.tokens > 0);
  assert.deepEqual(shown.map((cell) => cell.date), ['2026-11-29', '2026-11-30']);
  assert.equal(shown[0].level, 1);
  assert.equal(model.activeDays, 2);
  assert.equal(model.totalTokens, 8);
});

test('tooltips and the summary use GitHub wording adapted to tokens', () => {
  assert.equal(graph.contributionTooltip(0, '2026-11-29'), 'No tokens on November 29th.');
  assert.equal(graph.contributionTooltip(5, '2026-11-29'), '5 tokens on November 29th.');
  assert.equal(graph.contributionTooltip(1, '2026-11-01'), '1 token on November 1st.');
  assert.equal(graph.contributionTooltip(2, '2026-11-02'), '2 tokens on November 2nd.');
  assert.equal(graph.contributionTooltip(3, '2026-11-03'), '3 tokens on November 3rd.');
  assert.equal(graph.contributionTooltip(11, '2026-11-11'), '11 tokens on November 11th.');
  assert.equal(graph.contributionTooltip(12345, '2026-11-29'), '12,345 tokens on November 29th.');
  assert.equal(graph.contributionSummary(235, 1085545), '1,085,545 tokens in the last year · 235 active days');
  assert.equal(graph.contributionSummary(1, 1), '1 token in the last year · 1 active day');
});

test('the table matches GitHub markup: weekday labels, grid cells, and the legend', () => {
  const model = graph.contributionGraph([{ date: '2026-11-29', tokens: 12345 }], { endDate: '2026-11-30' });
  assert.match(model.tableHtml, /role="grid"/);
  assert.match(model.tableHtml, /role="gridcell"/);
  assert.match(model.tableHtml, /class="gh-dow-text">Mon</);
  assert.match(model.tableHtml, /class="gh-dow-text">Wed</);
  assert.match(model.tableHtml, /class="gh-dow-text">Fri</);
  assert.match(model.tableHtml, /class="gh-dow-text gh-dow-clip">Sun</);
  assert.match(model.tableHtml, /data-tip="12,345 tokens on November 29th\."/);
  assert.match(model.tableHtml, /aria-label="No tokens on November 30th\."/);
  assert.doesNotMatch(model.tableHtml, /2026-12-01/);
  assert.equal(model.summary, '12,345 tokens in the last year · 1 active day');
  assert.equal((model.legendHtml.match(/class="gh-swatch"/g) || []).length, 5);
  assert.match(model.legendHtml, /^<span class="gh-legend-label">Less<\/span>/);
  assert.match(model.legendHtml, /<span class="gh-legend-label">More<\/span>$/);
  assert.equal(model.cell, 10);
  assert.equal(model.gap, 3);
  assert.equal(model.radius, 2);
});

test('Home and the dashboard Activity tab both render this graph', () => {
  const renderer = path.join(__dirname, '../../src/electron/renderer');
  const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
  const dashboard = fs.readFileSync(path.join(renderer, 'dashboard.js'), 'utf8');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const dashHtml = fs.readFileSync(path.join(renderer, 'dashboard.html'), 'utf8');
  const css = fs.readFileSync(path.join(renderer, 'styles.css'), 'utf8');
  const home = app.slice(app.indexOf('function renderHomeTrendsModule'), app.indexOf('function renderHomePluginModule'));
  const activity = dashboard.slice(dashboard.indexOf('function renderActivity'), dashboard.indexOf('function renderNow'));
  assert.match(home, /TokenMonitorContributionGraph\.contributionGraph\(/);
  assert.match(activity, /TokenMonitorContributionGraph\.contributionGraph\(/);
  assert.doesNotMatch(home, /homeModuleShell\('trends', t\('home\.activity'\), 'trends', activeDaysLabel\)/);
  assert.match(html, /<script src="contributionGraph\.js"><\/script>/);
  assert.match(dashHtml, /<script src="contributionGraph\.js"><\/script>/);
  assert.match(css, /--gh-0: light-dark\(#eff2f5, #151b23\)/);
  assert.match(css, /--gh-1: light-dark\(#aceebb, #033a16\)/);
  assert.match(css, /--gh-2: light-dark\(#4ac26b, #196c2e\)/);
  assert.match(css, /--gh-3: light-dark\(#2da44e, #2ea043\)/);
  assert.match(css, /--gh-4: light-dark\(#116329, #56d364\)/);
  assert.match(css, /--gh-border: light-dark\(#1f23280d, #0104090d\)/);
  assert.match(app, /setTimeout\(\(\) => showAtPoint\(event\.clientX, event\.clientY, event\.target\), 100\)/);
});
