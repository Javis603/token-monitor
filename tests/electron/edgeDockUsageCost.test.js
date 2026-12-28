'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Element } = require('../helpers/notchPanel');
const { desktopSettings } = require('../fixtures/desktopSettings');
const { resettableSettingsDefaults } = require('../../src/electron/settings/defaults.mts');
const { normalizeEdgeDockPreferences } = require('../../src/electron/settings/desktopSurfaces.mts');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');
const presentation = require(path.join(rendererDir, 'edgeDock', 'presentation'));
const { LANGUAGE_OPTIONS, MESSAGES } = require(path.join(rendererDir, 'i18n'));

// dock.js boots against Electron, so run its production builders on their own.
function dock(settings) {
  const source = fs.readFileSync(path.join(rendererDir, 'edgeDock', 'dock.js'), 'utf8');
  const ast = require('espree').parse(source, { ecmaVersion: 'latest', range: true });
  const wanted = new Set(['showsUsageCost', 'usageCostNode', 'markLongFigure', 'statCellNode', 'usageTile', 'statCard', 'statLabel', 'createCardWindowsView']);
  const functions = ast.body.filter(node => node.type === 'FunctionDeclaration' && wanted.has(node.id.name))
    .map(node => source.slice(...node.range)).join('\n');
  const document = {};
  const el = (tag, className, text) => {
    const node = new Element(tag, document);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  // Only the options under test matter; every other dependency of the card view is inert.
  const inert = new Proxy({}, { has: (_target, key) => typeof key === 'string' && key !== 'deps' && !(key in globalThis), get: () => () => ({}) });
  return Function('deps', 'inert', `with (inert) {
    const { el, presentation, t, appearance } = deps;
    const state = { locale: 'en' };
    const limitWindowsView = { setDetailTooltip() {} };
    const formatTokens = String, formatCardTokens = String, formatBreakdownTokens = String;
    const compactCardTotal = () => '', statShortLabel = () => 'TODAY', markRoll = node => node;
    const runningSessionSummary = presentation.runningSessionSummary, runningMarksNode = () => null;
    const formatRate = String, rollSnapshot = new Map();
    const formatCost = value => '$' + value, formatRailCost = formatCost;
    const limitWindowsViewApi = { createLimitWindowsView: options => options };
    ${functions}
    return { statCellNode: cell => statCellNode(cell, rollSnapshot), usageTile, statCard, createCardWindowsView };
  }`)({ el, presentation, t: key => MESSAGES.en[key] || key, appearance: () => settings }, inert);
}

const period = { id: 'stat:today', metric: 'today', available: true, totalTokens: 1200, costUsd: 3.5, clients: [], models: [] };
const monthClientCosts = { claude: 12 };

test('the Edge Dock shows usage costs by default', () => {
  const view = dock({});
  const cell = view.statCellNode(period);
  assert.equal(cell.querySelector('.edge-dock-stat-cost').textContent, '$3.5');
  assert.match(cell.getAttribute('aria-label'), /\$3\.5/);
  assert.equal(view.usageTile('Today', { tokens: 1200, costUsd: 3.5 }).querySelectorAll('.edge-dock-cost-reading').length, 1);
  assert.equal(view.statCard(period).querySelectorAll('.edge-dock-cost-reading').length, 1);
  assert.deepEqual(view.createCardWindowsView(() => ({ monthClientCosts })).monthClientCosts(), monthClientCosts);
});

test('hiding usage costs keeps the tokens and leaves no money on the rail or cards', () => {
  const view = dock({ edgeDockShowCost: false });
  const cell = view.statCellNode(period);
  assert.equal(cell.querySelector('.edge-dock-stat-value').textContent, '1200');
  assert.equal(cell.querySelector('.edge-dock-stat-cost'), null);
  assert.doesNotMatch(cell.getAttribute('aria-label'), /\$/);
  const tile = view.usageTile('Today', { tokens: 1200, costUsd: 3.5, unpricedTokens: 10 });
  assert.equal(tile.querySelector('.edge-dock-usage-tokens').textContent, '1200');
  assert.equal(tile.querySelector('.edge-dock-cost-reading'), null);
  const card = view.statCard(period);
  assert.equal(card.querySelector('.edge-dock-total-row').textContent, '1200');
  assert.equal(card.querySelector('.edge-dock-cost-reading'), null);
  // The subscription tooltip prices the month's tokens from this map.
  assert.equal(view.createCardWindowsView(() => ({ monthClientCosts })).monthClientCosts(), undefined);
});

test('two-line rail readouts grow only while costs are hidden, and sessions keep their third line', () => {
  const roomy = (settings, cell) => dock(settings).statCellNode(cell).classList.contains('is-roomy');
  const unavailable = { id: 'stat:month', metric: 'month', available: false };
  const sessions = { id: 'stat:sessions', metric: 'sessions', sessions: [] };
  for (const cell of [period, unavailable]) {
    assert.equal(roomy({}, cell), false);
    assert.equal(roomy({ edgeDockShowCost: false }, cell), true);
  }
  assert.equal(roomy({ edgeDockShowCost: false }, sessions), false);
  // A figure too wide for the larger type would be clipped and lose its unit.
  const long = totalTokens => dock({ edgeDockShowCost: false }).statCellNode({ ...period, totalTokens })
    .querySelector('.edge-dock-stat-value').classList.contains('is-long');
  assert.equal(long('912.0M'), false);
  assert.equal(long('123.46B'), true);
  const rate = value => dock({ edgeDockShowCost: false }).statCellNode({ id: 'stat:liveRate', metric: 'liveRate', rate: value })
    .querySelector('.edge-dock-stat-value').classList.contains('is-long');
  assert.equal(rate('154'), false);
  assert.equal(rate('1234.6萬'), true);
});

test('the cost preference defaults on, survives unrelated edits and can be reset', () => {
  assert.equal(normalizeEdgeDockPreferences({}).edgeDockShowCost, true);
  const hidden = normalizeEdgeDockPreferences({}, { edgeDockShowCost: false });
  assert.equal(hidden.edgeDockShowCost, false);
  assert.equal(normalizeEdgeDockPreferences(hidden, { edgeDockHaptic: false }).edgeDockShowCost, false);
  assert.equal(resettableSettingsDefaults(desktopSettings()).edgeDockShowCost, true);
});

test('the cost preference is named in every language', () => {
  for (const { value } of LANGUAGE_OPTIONS) {
    if (value !== 'auto') assert.ok(MESSAGES[value]['settings.edgeDock.showCost']?.trim(), value);
  }
});
