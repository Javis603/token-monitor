'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// This suite reaches into the renderer for the dock's own row/paint rules.
const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');

function readRendererFile(name) {
  return fs.readFileSync(path.join(rendererDir, name), 'utf8');
}

test('detail cards keep an exact headline while the rail and list rows stay compact', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const formatCardTokens = Function(`return (${dock.match(/function formatCardTokens\(value\) \{[^}]+\}/)[0]})`)();
  assert.equal(formatCardTokens(216_935_653), '216,935,653');
  assert.equal(formatCardTokens(162_821_017), '162,821,017');
  // The breakdown rows read like the widget's home list: one-decimal compact
  // tokens with trailing zeros stripped, not the rail's two-decimal tray style.
  const breakdownSource = dock.slice(
    dock.indexOf('function formatBreakdownTokens('),
    dock.indexOf('function compactCardTotal(')
  ).trim();
  const formatBreakdownTokens = Function('appearance', 'state', 'compactTokenApi', 'return (' + breakdownSource + ')')(
    () => ({ compactTokenUnits: 'western' }), { locale: 'en' }, require('../../src/shared/compactTokens')
  );
  assert.equal(formatBreakdownTokens(216_935_653), '216.9M');
  assert.equal(formatBreakdownTokens(1_234_567_890), '1.2B');
  assert.equal(formatBreakdownTokens(512), '512');
  assert.match(dock, /edge-dock-stat-value', formatTokens\(cell\.totalTokens\)/);
  assert.match(dock, /edge-dock-total-row'[\s\S]*?formatCardTokens\(cell\.totalTokens\)/);
  assert.match(dock, /edge-dock-client-tokens', formatBreakdownTokens\(entry\.tokens\)/);
  // Session rows and the period tiles read compact like the breakdown rows —
  // the exact-count rule from #784 covers the headline only.
  assert.match(dock, /edge-dock-session-tokens', formatBreakdownTokens\(session\.totalTokens\)/);
  assert.match(dock, /edge-dock-usage-tokens', usage \? formatBreakdownTokens\(usage\.tokens\) : '—'/);
});

test('rail money compacts through the shared helper so it follows the token units', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  assert.match(dock, /const compactMoneyApi = window\.TokenMonitorCompactMoney;/);
  const source = dock.slice(
    dock.indexOf('function formatRailCost('),
    dock.indexOf('function statShortLabel(')
  ).trim();
  const build = () => Function(
    'appearance', 'state', 'currencyApi', 'compactMoneyApi', 'return (' + source + ')'
  );
  const currency = require('../../src/shared/currency');
  const compactMoney = require('../../src/shared/compactMoney');
  const localized = build()(
    () => ({ currency: 'HKD', compactTokenUnits: 'localized' }),
    { locale: 'zh-TW' },
    currency,
    compactMoney
  );
  assert.equal(localized(15_846), 'HK$12.4萬');
  const western = build()(
    () => ({ currency: 'HKD', compactTokenUnits: 'western' }),
    { locale: 'zh-TW' },
    currency,
    compactMoney
  );
  assert.equal(western(15_846), 'HK$123.6K');
  assert.equal(western(72.697), 'HK$567'); // sub-10k keeps the fixed-digit path
});

test('rail cost respects whole-currency precision and preserves catalogue prefixes', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('function formatRailCost('), dock.indexOf('function statShortLabel(')).trim();
  const currency = require('../../src/shared/currency');
  const compactMoney = require('../../src/shared/compactMoney');
  currency.configureRates(null);
  for (const [code, value, expected] of [
    ['HKD', 0, 'HK$0.00'], ['HKD', 0.0049 / 7.8, 'HK$0.00'],
    ['HKD', 0.005 / 7.8, 'HK$0.01'], ['HKD', 0.008 / 7.8, 'HK$0.01'],
    ['HKD', 0.015 / 7.8, 'HK$0.02'], ['HKD', 0.01 / 7.8, 'HK$0.01'],
    ['HKD', 0.45 / 7.8, 'HK$0.45'], ['USD', 0.0000001, '$0.00'],
    ['JPY', 0.00001, 'JP¥0'], ['KRW', 0.000001, '₩0'],
    ['JPY', 0.1, 'JP¥16'], ['KRW', 0.01, '₩14'], ['CHF', 10, 'CHF 8.20'],
    ['USD', 0.1, '$0.10'], ['HKD', 10, 'HK$78.0'],
    ['CNY', 10, '¥68.0'], ['TWD', 10, 'NT$315']
  ]) {
    const format = Function('appearance', 'state', 'currencyApi', 'compactMoneyApi', 'return (' + source + ')')(
      () => ({ currency: code }), { locale: 'en' }, currency, compactMoney
    );
    assert.equal(format(value), expected, code);
    assert.equal(format(value, 1), '—', code);
  }
});

test('the detail total follows the main app compact toggle and unit threshold', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const main = fs.readFileSync(path.join(rendererDir, '..', 'main.js'), 'utf8');
  const source = dock.slice(dock.indexOf('function compactCardTotal('), dock.indexOf('function formatCost(')).trim();
  const appearance = { showCompactTotalTokens: false, compactTokenUnits: 'western' };
  const state = { locale: 'zh-TW' };
  const compactCardTotal = Function('appearance', 'state', 'compactTokenApi', `return (${source})`)(
    () => appearance, state, require('../../src/shared/compactTokens')
  );
  assert.equal(compactCardTotal(223_451_737), '');
  appearance.showCompactTotalTokens = true;
  assert.equal(compactCardTotal(223_451_737), '≈ 223.5M');
  assert.equal(compactCardTotal(999), '');
  appearance.compactTokenUnits = 'localized';
  assert.equal(compactCardTotal(9_999), '');
  assert.equal(compactCardTotal(223_451_737), '≈ 2.23億');
  assert.match(main, /function edgeDockAppearance\([\s\S]*?showCompactTotalTokens: source\.showCompactTotalTokens/);
  assert.match(dock, /if \(compact\) \{[\s\S]*?el\('span', 'edge-dock-total-compact', compact\)[\s\S]*?totalRow\.append\(compactNode\)/);
});

const cardLayoutApi = require('../../src/electron/renderer/cardLayout');
const cardMotionApi = require('../../src/electron/renderer/cardMotion');

test('a long detail total shrinks beside its compact reading instead of wrapping', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const css = readRendererFile(path.join('edgeDock', 'dock.css'));
  const source = dock.slice(dock.indexOf('function fitCardTotal('), dock.indexOf('const bubbleLayout =')).trim();
  const fitCardTotal = Function('getComputedStyle', `return (${source})`)((node) => (
    node.columnGap === undefined ? { fontSize: '30px' } : { columnGap: '8px' }
  ));
  const number = { style: {}, getBoundingClientRect: () => ({ width: 236 }) };
  const compact = { getBoundingClientRect: () => ({ width: 47 }) };
  const row = {
    clientWidth: 252,
    columnGap: '8px',
    querySelector: (selector) => selector === 'strong' ? number : compact
  };
  fitCardTotal({ querySelector: () => row });
  assert.equal(number.style.fontSize, '24px');
  number.style = {};
  number.getBoundingClientRect = () => ({ width: 236 * 1.6 });
  compact.getBoundingClientRect = () => ({ width: 47 * 1.6 });
  fitCardTotal({ querySelector: () => row }, 1.6);
  assert.equal(number.style.fontSize, '24px', 'text zoom must not change the logical fit');
  number.getBoundingClientRect = () => ({ width: 236 });
  compact.getBoundingClientRect = () => ({ width: 47 });
  number.style = {};
  row.querySelector = (selector) => selector === 'strong' ? number : null;
  fitCardTotal({ querySelector: () => row });
  assert.equal(number.style.fontSize, '');
  assert.match(css, /\.edge-dock-total-row \{[^}]*white-space: nowrap/);
  const bubble = dock.slice(dock.indexOf('function renderBubble('));
  const freshCard = bubble.slice(bubble.indexOf('let card = cell.kind'));
  assert.ok(freshCard.indexOf('fitCardTotal(card);') >= 0);
  assert.ok(freshCard.indexOf('fitCardTotal(card);') < freshCard.indexOf('bubbleLayout.prepare('));
});

test('a card commits after its reported height is clamped to the work area', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('const bubbleLayout ='), dock.indexOf('const bubbleSizeObserver ='));
  for (const kind of ['provider', 'stat']) {
    for (const { measured, maxCardHeight, expected } of [
      // Chromium at 175% scaling can measure a max-height: 851px card this way.
      { measured: 851.000061, maxCardHeight: 851, expected: 851 },
      { measured: 260.25, maxCardHeight: 851, expected: 261 },
      { measured: 260.25, expected: 261 }
    ]) {
      let visibleId = 'previous-card';
      const reports = [];
      const card = { dataset: {}, style: {}, getBoundingClientRect: () => ({ height: measured }) };
      const renderBubble = Function('deps', `
        const window = { TokenMonitorCardLayout: deps.cardLayoutApi };
        const { root, contentLayer, stagingLayer, providerCard, statCard, fitCardTotal,
          clampBreakdownList, reserveAccountHeight, bridge, commitCard } = deps;
        const dockHistory = null;
        let observedResizableCard = null, cardPaintReport = 0;
        const bubbleSizeObserver = null, pluginContent = null;
        const cardDom = { reconcile: (_previous, next) => next }, cardResetAnimator = { capture() {} }, pendingResetSnapshots = new WeakMap();
        ${source}
        return renderBubble;
      `)({
        cardLayoutApi,
        root: { dataset: {}, style: { setProperty() {} }, classList: { toggle() {} } },
        contentLayer: { querySelector: () => null },
        stagingLayer: { replaceChildren() {} },
        providerCard: () => card,
        statCard: () => card,
        fitCardTotal() {},
        clampBreakdownList() {},
        reserveAccountHeight() {},
        bridge: { reportBubbleSize: (cellId, height) => reports.push({ cellId, height }) },
        commitCard: (_card, cellId) => { visibleId = cellId; }
      });
      const cell = { id: `next-${kind}`, kind };
      const payload = { side: 'right', cell, maxCardHeight, zoom: 1.25, shape: { contentTarget: { y: 250, height: expected } } };
      renderBubble(payload);
      assert.equal(card.style.transform, '', 'the reading follows its shared moving layer');
      assert.deepEqual(reports, [{ cellId: cell.id, height: expected }]);
      assert.equal(visibleId, 'previous-card', 'wait for the main process to place the new card');
      // Mirror the main process acknowledgement, including its height cap.
      renderBubble({ ...payload, placed: {
        cellId: cell.id, height: Math.min(reports[0].height, maxCardHeight || Infinity)
      } });
      assert.equal(visibleId, cell.id, `${kind} card must replace the previous card`);
      assert.equal(reports.length, 1, 'a placed card must not keep reporting its size');
    }
  }
});

test('folding history measures natural content before clamping the card height', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('const bubbleLayout ='), dock.indexOf('function renderBubble('));
  const { measure } = Function('window', 'dockHistory', 'settledHistoryDelta', `${source}; return bubbleLayout;`)(
    { TokenMonitorCardLayout: { createCardLayout: layout => layout } }, true, () => -110
  );
  for (const [naturalHeight, expected] of [[490, 360], [410, 300]]) {
    const card = {
      style: { maxHeight: '360px' },
      querySelectorAll: () => [],
      getBoundingClientRect() { return { height: this.style.maxHeight === 'none' ? naturalHeight : 360 }; }
    };
    assert.equal(measure({ card, payload: { maxCardHeight: 360 } }), expected);
    assert.equal(card.style.maxHeight, '360px');
  }
});

test('sidebar history retries a superseded open and discards a refresh after folding', async () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('const dockHistory ='), dock.indexOf('async function openDockHistory('));
  const reads = [];
  const choices = [];
  let fold;
  const fixture = Function('deps', `
    const { bridge, setTimeout, clearTimeout } = deps;
    const surface = 'bubble', state = { payload: { cell: { id: 'codex' }, reveal: 1 } };
    let inlineHistory = null, pendingHistory = null;
    function openDockHistory() {}
    function renderBubble() {}
    ${source}
    return { read: readDockHistory, enter: dockHistory.enter, leave: dockHistory.leave,
      rememberWindow: dockHistory.rememberWindow, expanded: () => inlineHistory };
  `)({
    bridge: {
      readLimitHistory: request => new Promise(resolve => reads.push({ request, resolve })),
      rememberLimitHistoryWindow: request => choices.push(request)
    },
    setTimeout: callback => { fold = callback; },
    clearTimeout: () => { fold = null; }
  });
  const explicit = fixture.read('a', true);
  reads[0].resolve(undefined);
  await Promise.resolve();
  assert.deepEqual(reads[1].request, reads[0].request);
  const data = { key: 'a' };
  reads[1].resolve(data);
  await explicit;
  assert.deepEqual(fixture.expanded(), { data, interactive: true });
  fixture.rememberWindow('codex', 'weekly');
  assert.deepEqual(choices, [{ ...reads[1].request, windowKey: 'weekly' }]);
  fixture.leave('a');
  assert.equal(fold, undefined, 'clicked history stays pinned');

  const hover = fixture.read('b', false);
  reads[2].resolve({ key: 'b' });
  await hover;
  fixture.leave('b');
  fixture.enter('c');
  assert.equal(fold, null, 'entering another account cancels the fold');
  fixture.leave('c');
  const refresh = fixture.read('b', false, fixture.expanded());
  fold();
  reads[3].resolve({ key: 'b', updated: true });
  await refresh;
  assert.equal(fixture.expanded(), null);
  fixture.rememberWindow('codex', 'session');
  assert.equal(choices.length, 1, 'a folded history section cannot save a choice');
});

test('reopening hides the previous reading before a delayed placement acknowledgement', () => {
  const { Element } = require('../helpers/notchPanel');
  const document = { createElement: tag => new Element(tag, document) };
  const contentLayer = document.createElement('div'), stagingLayer = document.createElement('div');
  const root = document.createElement('main'); root.append(contentLayer, stagingLayer);
  const reports = [], switches = [], painted = [], frames = [];
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const commitSource = dock.slice(dock.indexOf('function commitCard('), dock.indexOf('// The period card'));
  const renderSource = dock.slice(dock.indexOf('const bubbleLayout ='), dock.indexOf('const bubbleSizeObserver ='));
  const renderBubble = Function('deps', `
    const { document, root, contentLayer, stagingLayer, reports, switches, painted, frames } = deps;
    const window = { TokenMonitorCardLayout: deps.cardLayoutApi };
    const requestAnimationFrame = callback => frames.push(callback);
    const CARD_SCROLL_SELECTOR = '.scroll';
    const overflowText = { refresh() {}, preserveReading() {} };
    const cardResetAnimator = { capture() {}, animate() {} };
    const clearCardSwitch = () => {};
    const state = { payload: {} };
    const captureCardSwitch = (_old, _same, opening) => { switches.push(opening); return null; };
    const animateCardSwitch = () => {};
    const animateSessionActivity = () => {};
    const providerCard = cell => {
      const node = document.createElement('section'); node.className = 'edge-dock-card';
      node.getBoundingClientRect = () => ({ height: cell.height });
      return node;
    };
    const statCard = providerCard;
    const fitCardTotal = () => {}, clampBreakdownList = () => {}, reserveAccountHeight = () => {};
    const bridge = { reportBubbleSize: (cellId, height) => reports.push({ cellId, height }),
      bubblePainted: (reveal, cellId) => painted.push([reveal, cellId]) };
    const pluginContent = null, bubbleSizeObserver = null;
    const cardDom = { reconcile: (_previous, next) => next }, pendingResetSnapshots = new WeakMap();
    const dockHistory = null;
    let observedResizableCard = null;
    const detachedSpendTooltip = null;
    ${commitSource}
    ${renderSource}
    return renderBubble;
  `)({ document, root, contentLayer, stagingLayer, reports, switches, painted, frames, cardLayoutApi });
  const flushFrames = () => { while (frames.length) frames.shift()(); };
  const today = { id: 'today', kind: 'stat', height: 180 };
  const month = { id: 'month', kind: 'stat', height: 240 };
  const paint = (cell, reveal, placed) => renderBubble({ side: 'right', cell, reveal, placed });
  const placed = cell => ({ cellId: cell.id, height: cell.height });
  paint(today, 1, placed(today));
  const old = contentLayer.children[0];
  // Delay the ACK: the native window can already be opaque at this point,
  // particularly with reduced motion, so the old DOM must not be paintable.
  paint(month, 2, placed(today));
  assert.deepEqual(reports, [placed(month)]);
  assert.equal(contentLayer.children[0], old, 'retain DOM until the measured size is accepted');
  assert.equal(old.style.visibility, 'hidden', 'old content cannot flash while waiting for placement');
  flushFrames();
  painted.length = 0;
  paint(month, 2, placed(month));
  const current = contentLayer.children[0];
  assert.equal(current.dataset.cellId, 'month');
  assert.notEqual(current.style.visibility, 'hidden', 'the committed reading is visible');
  assert.equal(switches.at(-1), true, 'reopening does not crossfade the hidden old reading');
  assert.deepEqual(painted, [], 'the opening is reported only after the committed reading has painted');
  // A data refresh re-measures the card before that report fires.
  const taller = { ...month, height: 300 };
  paint(taller, 2, null);
  flushFrames();
  assert.deepEqual(painted, [], 'a re-measured card drops the paint report of the reading it replaces');
  paint(taller, 2, placed(taller));
  flushFrames();
  assert.deepEqual(painted, [[2, 'month']], 'the painted opening reports its reveal and card');
  paint(today, 2, placed(month));
  assert.notEqual(current.style.visibility, 'hidden', 'a continuous switch keeps the current reading visible while measuring');
  paint(today, 2, placed(today));
  assert.equal(switches.at(-1), false, 'continuous switches retain their animation');
  paint(month, 2, placed(month));
  flushFrames();
  assert.deepEqual(painted, [[2, 'month'], [2, 'month']], 'a commit superseded before it painted is not reported');
});

test('a no-cell payload unmounts committed and staged plugin cards and removes their header actions', async () => {
  const { Element } = require('../helpers/notchPanel');
  const { createHost } = require('../../src/electron/renderer/pluginUi');
  const document = { createElement: tag => new Element(tag, document) };
  document.body = document.createElement('body'); document.head = document.createElement('head');
  const root = document.createElement('main'), contentLayer = document.createElement('div'), stagingLayer = document.createElement('div');
  document.body.append(root); root.append(contentLayer, stagingLayer);
  let disposals = 0;
  const pluginHost = createHost({ document, window: {}, bridge: {}, importModule: async () => ({ mount(_body, context) {
    context.headerActions.append(document.createElement('button'));
    return { dispose() { disposals++; } };
  } }) });
  const cards = [];
  for (const layer of [contentLayer, stagingLayer]) {
    const card = document.createElement('section'), actions = document.createElement('div'), body = document.createElement('div');
    card.className = 'edge-dock-card edge-dock-card-plugin'; body.className = 'edge-dock-plugin-card';
    card.append(actions, body); layer.append(card); cards.push({ card, actions, body });
    await pluginHost.mount(body, { pluginId: 'fixture', ref: 'fixture/view', revision: 'one', entry: 'fixture' }, { headerActions: actions });
    assert.equal(actions.children[0].children.length, 1);
  }
  const retained = [], unobserved = [];
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('const bubbleLayout ='), dock.indexOf('const bubbleSizeObserver ='));
  const { renderBubble, observed } = Function('deps', `
    const window = { TokenMonitorCardLayout: deps.cardLayoutApi };
    const { root, contentLayer, stagingLayer, pluginHost, pluginContent, bubbleSizeObserver } = deps;
    const detachedSpendTooltip = null, dockHistory = null;
    let observedResizableCard = deps.card;
    const clearCardSwitch = () => {};
    ${source}
    return { renderBubble, observed: () => observedResizableCard };
  `)({ cardLayoutApi, root, contentLayer, stagingLayer, pluginHost, card: cards[1].card,
    pluginContent: { retain: targets => retained.push(targets) },
    bubbleSizeObserver: { unobserve: card => unobserved.push(card) } });
  renderBubble({ side: 'right', cell: null });
  assert.equal(contentLayer.children.length, 0); assert.equal(stagingLayer.children.length, 0);
  assert.ok(cards.every(({ actions }) => actions.children.length === 0), 'header ownership must be released, not just detached');
  assert.deepEqual(retained, [[]]); assert.deepEqual(unobserved, [cards[1].card]); assert.equal(observed(), null);
  await new Promise(setImmediate); assert.equal(disposals, 2);
  renderBubble({ side: 'right', cell: null }); await new Promise(setImmediate);
  assert.equal(disposals, 2, 'repeated empty payloads do not dispose an old mount twice');
  await pluginHost.dispose();
});

const {
  EDGE_DOCK_METRICS,
  EDGE_DOCK_TIMING,
  createEdgeDockIntent,
  edgeDockBubbleBounds,
  edgeDockCellAt,
  edgeDockCellLayout,
  edgeDockCorridorBounds,
  edgeDockHandleBounds,
  edgeDockHandleZones,
  edgeDockPeekBounds,
  edgeDockPlacementForDrop,
  edgeDockRailBounds,
  edgeDockRefreshBounds,
  edgeDockRefreshCorridor,
  edgeDockTriggerBounds,
  edgeDockOvershootBounds,
  normalizeEdgeDockDisplayId,
  normalizeEdgeDockOffset,
  edgeDockFittingScale,
  edgeDockScale,
  edgeDockBubbleScale,
  normalizeEdgeDockBubbleSize,
  normalizeEdgeDockCustomScale,
  normalizeEdgeDockSide,
  normalizeEdgeDockSize,
  railLength,
  scaledEdgeDockMetrics
} = require('../../src/electron/edgeDock/geometry');
const { canUseEdgeDock } = require('../../src/electron/edgeDock/controller');
const { bubbleCommands, peekCommands, railCommands, toPolygons, toSvgPath } = require('../../src/electron/renderer/edgeDock/shapes');
const { rasterizeMask, shapeRectsFromPolygons } = require('../../src/electron/edgeDock/mask');
const { DEFAULT_LIMIT_COUNT, limitWindowKey, normalizeEdgeDockItems, reorderEdgeDockItems } = require('../../src/electron/renderer/edgeDock/items');
const { SESSIONS_METRIC } = require('../../src/electron/renderer/edgeDock/presentation');
const edgeDockPresentation = require('../../src/electron/renderer/edgeDock/presentation');
// The predicate the projection, the rail and the card all answer with, so these
// tests assert the same reading a surface would.
const sessionLive = require('../../src/shared/sessionLive');
const verticalDragSort = require('../../src/electron/renderer/verticalDragSort');
const { matchProviderAccount, needsRebinding } = require('../../src/shared/subscriptionDisplay');
const { aggregateLimits } = require('../../src/shared/limits/core');
const accountIdentity = require('../../src/electron/renderer/accountIdentity');
const {
  buildEdgeDockCells,
  displayPercent,
  edgeDockCellSignature,
  remainingSeverity
} = require('../../src/electron/renderer/edgeDock/presentation');

const workArea = { x: 0, y: 25, width: 1440, height: 875 };
const displayBounds = { x: 0, y: 0, width: 1440, height: 900 };

test('every renderer stylesheet is brace-balanced', () => {
  // A splice that leaves an orphaned rule tail unbalances the file, and a stray
  // closing brace makes every later rule parse as part of a bogus block. That is
  // what silently stripped the Codex card's account-row rules and pushed the plan
  // label onto its own line: nothing failed, one brace was just off.
  for (const name of ['styles.css', path.join('edgeDock', 'dock.css')]) {
    const css = readRendererFile(name);
    let depth = 0;
    let firstUnbalanced = 0;
    let line = 1;
    for (const char of css) {
      if (char === '\n') line += 1;
      if (char === '{') depth += 1;
      if (char === '}') {
        depth -= 1;
        if (depth < 0 && !firstUnbalanced) firstUnbalanced = line;
      }
    }
    assert.equal(firstUnbalanced, 0, `${name} closes a block that was never opened (line ${firstUnbalanced})`);
    assert.equal(depth, 0, `${name} ends with ${depth} unclosed block(s)`);
  }
});

test('the card edge spends none of the quota row separator the page needs', () => {
  const css = readRendererFile(path.join('edgeDock', 'dock.css'));
  const rule = css.match(/\.edge-dock-accounts > \.limit-row:last-child\s*\{([^}]*)\}/);
  assert.ok(rule, 'the last row in a card must reset what the shared row brings');
  // A `.limit-row` ends with a rule and 13px under it, which is the *inter-card*
  // separator on the page: the panel goes on below the row, so the rule marks
  // where the next card starts and the padding is the room it gets. The card ends
  // at the row, so both are spent on nothing — the rule becomes a line drawn under
  // the last thing the card says, and the padding pushed the section below it to
  // 23px against the card's own 10px gap (319px against the pre-refactor card's
  // 307px, for the same account and nothing else changed).
  assert.match(rule[1], /border-bottom: 0;/);
  assert.match(rule[1], /padding-bottom: 0;/);
});

test('the card takes the forecast separator from the page instead of redrawing it', () => {
  // The rule above the reset forecast belongs to the Limits view — styles.css
  // draws it for both of the shapes the forecast is appended to — and the card
  // is built on that same row in a document that loads that stylesheet, so the
  // card needs no rule of its own. A second copy is only a thing to drift: the
  // page's rule used to be scoped to `.limit-row-group`, and the card's own copy
  // existed to cover the single-account shape that scoping left out.
  const css = readRendererFile(path.join('edgeDock', 'dock.css')).replace(/\/\*[\s\S]*?\*\//g, ' ');
  assert.doesNotMatch(css, /\.codex-reset-forecast::before/);
  assert.match(
    readRendererFile(path.join('edgeDock', 'index.html')),
    /<link rel="stylesheet" href="\.\.\/styles\.css" \/>/
  );
});

test('the Sessions list keeps the running dot and adds a static waiting mark', () => {
  // This row already leads with the client's own icon, so a spinner or check
  // drawn at its corner reads as part of that logo. The card has no such icon,
  // which is why the richer states live there and the old dot idiom stays here.
  const app = readRendererFile('app.js');
  const styles = readRendererFile('styles.css');
  assert.match(app, /rowLiveMarkup = '<span class="row-live-dot"><\/span><span class="row-live-waiting"><\/span>'/);
  const sessionList = app.slice(app.indexOf('function updateRowLive('), app.indexOf('function updateRow(', app.indexOf('function updateRowLive(')));
  assert.doesNotMatch(sessionList, /sessionStateMarkup\(\{/);
  assert.doesNotMatch(styles, /row-live-spin|row-live-check|row-live-idle/);
  assert.match(styles, /\.row-live-dot\s*\{[\s\S]*?background: var\(--success\)/);
  // The dot is drawn only while the agent works, so a quiet row shows nothing.
  assert.match(app, /dot\.classList\.toggle\('is-active', active\)/);
  assert.match(app, /const active = activityState === 'running'/);
});

test('both surfaces decide the context readout with one shared gate', () => {
  // The dock card was showing a gauge for a session the Sessions list had
  // already dropped it from, because the two gated on different states.
  const sessionLive = require('../../src/shared/sessionLive');
  const now = Date.parse('2026-09-18T12:00:00.000Z');
  const fresh = new Date(now - 30_000).toISOString();
  const old = new Date(now - sessionLive.RUNNING_WINDOW_MS - 1).toISOString();
  const withContext = (extra) => ({ contextTokens: 150_000, contextWindow: 200_000, ...extra });
  // Working: shown.
  assert.equal(sessionLive.sessionContextForRow(withContext({ lastUsedAt: fresh }), now).percentUsed, 75);
  // Turn just ended: still shown. The reading outlives the run, so the gauge
  // does not blink away the moment an answer lands.
  assert.ok(sessionLive.sessionContextForRow(withContext({ lastUsedAt: fresh, turnEnded: true }), now));
  // Gone quiet: dropped. Nothing about it is current any more.
  assert.equal(sessionLive.sessionContextForRow(withContext({ lastUsedAt: old }), now), undefined);
  assert.equal(sessionLive.sessionContextForRow(withContext({ lastUsedAt: old, turnEnded: true }), now), undefined);
  // Both renderers call it rather than gating on the running boolean.
  const rows = readRendererFile('sessionRows.js');
  const presentation = readRendererFile(path.join('edgeDock', 'presentation.js'));
  assert.match(rows, /context: sessionContextForRow\(session, now\)/);
  assert.match(presentation, /context: sessionLive\.sessionContextForRow\(session\)/);
});
test('the dock state mark is one stroked ring shared by running and ended', () => {
  const markup = require('../../src/shared/sessionLive').sessionStateMarkup({
    spin: 'edge-dock-session-spin',
    arc: 'edge-dock-session-spin-arc',
    check: 'edge-dock-session-check',
    idle: 'edge-dock-session-idle'
  });
  // The open ring sits in a <span> that CSS rotates: Chromium
  // composites a transform animation on an HTML box but restyles the page every
  // frame when the same animation sits on the <svg> itself. The tick lives in
  // the same element, so finishing a turn closes this ring rather than swapping
  // in a second picture.
  const ring = markup.match(/^<span class="edge-dock-session-spin">([\s\S]*?<\/svg>)<\/span><span class="edge-dock-session-idle">/);
  assert.ok(ring, 'the ring wraps its arc and tick');
  assert.equal(ring[1].match(/<span class="edge-dock-session-spin-arc"><svg [^>]*>/g)?.length, 1);
  assert.doesNotMatch(ring[1], /<svg class="edge-dock-session-spin-arc"/);
  assert.equal(ring[1].match(/<circle cx="12" cy="12" r="9" pathLength="100"\/>/g)?.length, 1);
  assert.match(ring[1], /<svg class="edge-dock-session-check"[^>]*><path d="m8\.7 12\.2 2\.1 2\.1 4\.5-4\.6" pathLength="1"\/><\/svg>/);
  // Strokes, not fills: a filled ring scaled down to 10px leaves its edges about
  // half a pixel apart, which reads as roughness.
  assert.match(markup, /<svg class="edge-dock-session-check"[^>]*fill="none"[^>]*stroke="currentColor"/);
  assert.doesNotMatch(markup, /fill="currentColor"/);
  assert.match(markup, /<span class="edge-dock-session-idle"><\/span>/);
});
test('the dock keeps the token total, adds headroom, and dots running rows instead of recolouring them', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const css = readRendererFile(path.join('edgeDock', 'dock.css'));
  const app = readRendererFile('app.js');
  // The token total must survive: headroom is additional, not a replacement for
  // the figure the row already carried.
  assert.match(dock, /el\('span', 'edge-dock-session-tokens', formatBreakdownTokens\(session\.totalTokens\)\)/);
  // ...and both live on the same row, with the context reading appended to the
  // meta line rather than taking the token column.
  const sessions = dock.slice(dock.indexOf('function sessionsNode('), dock.indexOf('function providerCard('));
  assert.match(sessions, /edge-dock-session-meta/);
  // The meta line must compose through the shared helper — a projection that
  // still handed the card a flattened top model would pass the map assertions.
  assert.match(sessions, /sessionRowsApi\.sessionModelLabel\(session\)/);
  // The context gauge or cache badge comes from the one builder every compact
  // session row shares, so the card cannot drift from the Home list or Notch.
  assert.match(sessions, /sessionRowsApi\.sessionStatusNode\(document, session, \{ prefix: 'edge-dock-session'/);
  assert.match(sessions, /if \(status\) meta\.append\(status\)/);
  // Running is a dot beside the name, not a recoloured title.
  assert.match(sessions, /nameNode\.append\(stateMark\(session, key, activityState\)\)/);
  assert.match(sessions, /el\('span', 'edge-dock-session-title', name\)/);
  assert.match(sessions, /overflowText\.bind\(title\)/);
  assert.match(sessions, /nameNode\.append\(title\)/);
  assert.doesNotMatch(css, /\.edge-dock-session\.is-running \.edge-dock-session-name\s*\{[^}]*color/);
  // Three states: a turning ring while working, the same ring closed with a
  // tick once the transcript said the turn finished, and a faint dot for a
  // session that has gone quiet. The running ring is monochrome like the other
  // two — its motion already says the state — but it wears the card's primary
  // ink rather than `--muted`, so the live row is not weighed the same as the
  // finished one.
  assert.match(css, /\.edge-dock-session-spin \{\n {2}color: var\(--text\);/);
  assert.doesNotMatch(css, /\.edge-dock-session-spin \{[^}]*--success/);
  assert.match(css, /edge-dock-session-dot\[data-state="ended"\] \.edge-dock-session-spin \{ color: var\(--muted\); \}/);
  assert.match(css, /\.edge-dock-session-idle::before/);
  assert.match(css, /edge-dock-session-dot\[data-state="running"\] \.edge-dock-session-spin/);
  assert.match(css, /edge-dock-session-dot\[data-state="ended"\] \.edge-dock-session-spin \{ opacity: 1; transform: none; \}/);
  assert.match(css, /edge-dock-session-dot\[data-state="idle"\] \.edge-dock-session-idle/);
  // The ring is drawn by hand rather than masked from icons/actions/spinner.svg,
  // whose SMIL kept the main thread busy every frame. Only the arc's transform
  // animates; the gap closes and the tick draws as one-shot transitions.
  assert.doesNotMatch(css, /edge-dock-session-spin[^{]*\{[^}]*spinner\.svg/);
  const arcRule = css.match(/\.edge-dock-session-spin-arc \{([^}]*)\}/)?.[1] || '';
  assert.match(arcRule, /stroke-dasharray: 80 20;/);
  // Both rings complete a turn every 1.4 seconds with 30 angle changes per second.
  assert.match(arcRule, /animation: edge-dock-session-ring-turn 1\.4s steps\(42\) infinite paused;/);
  assert.match(css, /@keyframes edge-dock-session-ring-turn \{ to \{ transform: rotate\(360deg\); \} \}/);
  assert.match(css, /data-state="ended"\] \.edge-dock-session-spin-arc \{ stroke-dasharray: 100 0; \}/);
  assert.match(css, /data-state="ended"\] \.edge-dock-session-check \{\s*stroke-dashoffset: 0;/);
  // The slot is reserved on EVERY row and only painted while running, so the
  // titles of running and idle rows start at the same x.
  assert.match(sessions, /const activityState = stateByKey\.get\(key\) \|\| 'idle'/);
  // The flare is one-shot, so an idle card animates nothing.
  // The flare rides along with the spin rather than replacing it, and adds no
  // `infinite` of its own: a flare always means a write.
  assert.match(css, /\.edge-dock-session-dot\.pulse \.edge-dock-session-spin \{/);
  // Its glow is neutral too, so the flare cannot be the loudest green thing in a
  // card whose running state no longer uses green at all.
  assert.match(css, /@keyframes edge-dock-session-pulse \{[\s\S]*?rgba\(var\(--overlay-rgb\), 0\.62\)/);
  assert.doesNotMatch(css, /@keyframes edge-dock-session-pulse \{[^}]*--success-rgb/);
  // Reduced motion needs no swap: the blanket rule stops the ring where it
  // stands, and an open ring still reads apart from the closed one with a tick.
  assert.doesNotMatch(css, /reduce[^{]*data-state="running"\] \.edge-dock-session-idle/);
  assert.doesNotMatch(css, /edge-dock-session-(spin|idle)[^;]*--success/);
  // The context reading carries a bar plus the number, and the tone rule is
  // keyed on headroom so a healthy reading stays neutral.
  assert.match(css, /edge-dock-session-context-meter/);
  assert.match(css, /edge-dock-session-context\[data-tone="low"\]/);
  // `calls` stays English on purpose, matching the Limits view's fixed wording:
  // it is a billing unit, and every Chinese candidate reads as a different
  // measure (closer to "invocations") than to billable calls.
  assert.equal(sessionLive.messageLabel({ messageCount: 1 }), '1 call');
  assert.equal(sessionLive.messageLabel({ messageCount: 1234 }), '1,234 calls');
  assert.doesNotMatch(app, /callsLabel/);
  const i18n = readRendererFile('i18n.js');
  assert.doesNotMatch(i18n, /'session\.calls':/);
  assert.doesNotMatch(i18n, /'session\.callsOne':/);
});

test('Home session preview uses the sidebar timeline and keeps running rows within its cap', () => {
  const now = Date.now();
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const session = (id, minutesAgo, extra = {}) => ({
    client: 'codex', sessionId: id, lastUsedAt: at(minutesAgo),
    title: id, totalTokens: minutesAgo * 100, models: { 'gpt-6-sol': 1 }, ...extra
  });
  const stats = {
    periods: {
      month: { sessions: {
        'codex:new': session('new', 1),
        'codex:running': session('running', 9),
        'codex:old-running': session('old-running', 8),
        'codex:quiet': session('quiet', 40),
        'codex:older': session('older', 50),
        'codex:oldest': session('oldest', 60),
        'codex:review': session('review', 0, { sessionKind: 'background-review' })
      } },
      today: { sessions: {
        'codex:new': session('new', 1, { totalTokens: 999_999 }),
        'codex:today-only': session('today-only', 30)
      } }
    },
    limits: { providers: [] }
  };
  const sidebar = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] })[0].sessions;
  assert.deepEqual(edgeDockPresentation.recentSessionRows(stats), sidebar);
  const home = edgeDockPresentation.recentSessionRows(stats, 5);
  assert.deepEqual(home.map((row) => row.sessionId), ['new', 'old-running', 'running', 'today-only', 'quiet']);
  assert.equal(home[0].totalTokens, 100, 'the month record wins when today has a different total');
  assert.equal(home.filter((row) => row.running).length, 3);

  const lateRunning = { periods: { month: { sessions: {} }, today: { sessions: {} } } };
  for (let index = 0; index < 6; index++) {
    lateRunning.periods.month.sessions[`codex:${index}`] = session(String(index), index + 1, {
      turnEnded: index < 5
    });
  }
  assert.deepEqual(
    edgeDockPresentation.recentSessionRows(lateRunning, 5, { includeRunningBeyondCap: true })
      .map((row) => row.sessionId),
    ['0', '1', '2', '3', '4', '5']
  );
});

test('Home and Dock group raw history without building session detail DTOs', () => {
  const sessionRows = require('../../src/electron/renderer/sessionRows');
  const original = sessionRows.sessionRowsForPeriod;
  sessionRows.sessionRowsForPeriod = () => assert.fail('recent cards must not format historical detail DTOs');
  try {
    const now = Date.now();
    const sessions = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`codex:history-${i}`, {
      client: 'codex', sessionId: `history-${i}`, totalTokens: 10, costUsd: 1,
      models: { a: 10 }, lastUsedAt: new Date(now - 86400000 - i).toISOString(), turnEnded: true
    }]));
    sessions['codex:old-main'] = { client: 'codex', sessionId: 'old-main', t3ThreadId: 'app-main',
      totalTokens: 500, costUsd: 2, models: { a: 500 }, lastUsedAt: new Date(now - 60000).toISOString(), turnEnded: true };
    sessions['claude:new-main'] = { client: 'claude', sessionId: 'new-main', t3ThreadId: 'app-main',
      totalTokens: 0, tokenDataUnavailable: true, lastUsedAt: new Date(now).toISOString(), turnEnded: true };
    sessions['codex:child'] = { client: 'codex', sessionId: 'child', t3ThreadId: 'app-child',
      parentSessionId: 'old-main', totalTokens: 100, costUsd: 1, models: { b: 100 }, lastUsedAt: new Date(now).toISOString() };
    const stats = { periods: { today: { sessions: {} }, month: { sessions } } };
    const home = edgeDockPresentation.recentSessionRows(stats, 5);
    const dock = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] })[0].sessions;
    for (const rows of [home, dock]) {
      const group = rows.find(row => row.subagentGroup);
      assert.ok(group);
      assert.equal(group.groupRows.length, 3);
      assert.equal(group.subagentCount, 1);
      assert.equal(group.totalTokens, 600);
      assert.equal(group.costUsd, 3);
      assert.equal(group.tokenDataUnavailable, false, 'a new pre-token main does not hide accounted members');
      assert.deepEqual(group.models, { a: 500, b: 100 });
      assert.equal(group.running, true);
      assert.equal(group.summary, undefined, 'full detail presentation stays in Sessions');
    }
    assert.equal(home.length, 5);
  } finally {
    sessionRows.sessionRowsForPeriod = original;
  }
});

test('a startedAt-only session keeps its display age without becoming running', () => {
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  const stats = { periods: { month: { sessions: {
    'codex:new': { client: 'codex', sessionId: 'new', startedAt, lastUsedAt: '', totalTokens: 0 }
  } } } };
  const original = stats.periods.month.sessions['codex:new'];
  assert.equal(sessionLive.sessionActivityState(original), 'idle');

  const [home] = edgeDockPresentation.recentSessionRows(stats, 5, { includeRunningBeyondCap: true });
  const [sidebar] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] })[0].sessions;
  for (const row of [home, sidebar]) {
    assert.equal(row.lastUsedAt, null);
    assert.equal(row.startedAt, startedAt);
    assert.equal(row.running, false);
    assert.equal(sessionLive.sessionActivityState(row), 'idle');
  }
  assert.equal(edgeDockPresentation.runningSessionSummary([home]).count, 0);
  assert.equal(edgeDockPresentation.nextRunningExpiryAt([home]), 0);
  assert.match(readRendererFile('app.js'), /const ageAt = Date\.parse\(row\.lastUsedAt \|\| row\.startedAt \|\| ''\);/);
  assert.match(readRendererFile('app.js'), /sessionAgeShort\(ageAt, now\)/);
  assert.match(readRendererFile(path.join('edgeDock', 'dock.js')), /relativeAgo\(ageSource, now\)/);
  assert.match(readRendererFile(path.join('edgeDock', 'dock.js')), /sessionRowsApi\.sessionAgeShort\(ageSource, now\)/);
});

test('running sessions are never truncated by the recent cap, and the count matches the rows', () => {
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 90 * 60_000).toISOString();
  const session = (id, lastUsedAt, extra = {}) => ({ client: 'codex', sessionId: id, lastUsedAt, totalTokens: 10, models: { 'gpt-5': 10 }, ...extra });
  const stats = {
    periods: {
      month: { sessions: {
        'codex:run1': session('run1', nowIso, { contextTokens: 281_012, contextWindow: 950_000, title: 'live one' }),
        'codex:run2': session('run2', nowIso),
        'codex:run3': session('run3', nowIso),
        'codex:run4': session('run4', nowIso),
        'codex:quiet1': session('quiet1', oldIso),
        'codex:quiet2': session('quiet2', oldIso)
      } },
      today: { sessions: {} }
    },
    limits: { providers: [provider('codex')] }
  };
  const [codex] = buildEdgeDockCells(stats, {});
  // Four running sessions exceed the recent cap of three, so all four appear and
  // the list scrolls: the cap must never hide live work. No quiet row fits in
  // the budget they consume.
  assert.deepEqual(codex.sessions.map((entry) => entry.sessionId), ['run1', 'run2', 'run3', 'run4']);
  assert.equal(codex.sessions.filter((entry) => entry.running).length, 4);
  // Context rides the row for a session whose transcript stated a window, and
  // is absent (not zero) for one that has gone quiet.
  assert.deepEqual(codex.sessions[0].context, { contextTokens: 281_012, contextWindow: 950_000, percentLeft: 70, percentUsed: 30, tone: '' });
  // Nothing running is a real answer, not a missing one.
  const [quietOnly] = buildEdgeDockCells({
    periods: { month: { sessions: { 'codex:q': session('q', oldIso) } }, today: { sessions: {} } },
    limits: { providers: [provider('codex')] }
  }, {});
  assert.equal(quietOnly.sessions.filter((entry) => entry.running).length, 0);
  // A quiet row has no reading to carry, which is a distinct fact from having
  // one that rounds to nothing.
  assert.equal(quietOnly.sessions[0].context, null);
});

test('the session cap is a total budget, so one going live does not add a row', () => {
  // The card showed three idle rows and then four the moment one of them started
  // running, because the running rows were added on top of a full quiet list.
  // The cap bounds the whole list; running rows are kept preferentially and the
  // tail fills only what they leave.
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 90 * 60_000).toISOString();
  const session = (id, lastUsedAt) => ({ client: 'codex', sessionId: id, lastUsedAt, totalTokens: 10, models: { 'gpt-5': 10 } });
  const build = (sessions) => buildEdgeDockCells({
    periods: { month: { sessions }, today: { sessions: {} } },
    limits: { providers: [provider('codex')] }
  }, {})[0];

  // Three quiet sessions: three rows, as before.
  const quiet = build({
    'codex:q1': session('q1', oldIso),
    'codex:q2': session('q2', oldIso),
    'codex:q3': session('q3', oldIso),
    'codex:q4': session('q4', oldIso)
  });
  assert.deepEqual(quiet.sessions.map((entry) => entry.sessionId), ['q1', 'q2', 'q3']);

  // The same list with one of them running still totals three, not four: the
  // session that started was already one of the three.
  const oneLive = build({
    'codex:q1': session('q1', nowIso),
    'codex:q2': session('q2', oldIso),
    'codex:q3': session('q3', oldIso),
    'codex:q4': session('q4', oldIso)
  });
  assert.equal(oneLive.sessions.length, 3, 'one live session must not grow the list');
  assert.deepEqual(oneLive.sessions.map((entry) => entry.sessionId), ['q1', 'q2', 'q3']);
  assert.equal(oneLive.sessions.filter((entry) => entry.running).length, 1);
  assert.equal(oneLive.sessions.filter((entry) => !entry.running).length, 2);

  // Two live: one quiet row is left to fill the remaining slot.
  const twoLive = build({
    'codex:q1': session('q1', nowIso),
    'codex:q2': session('q2', nowIso),
    'codex:q3': session('q3', oldIso),
    'codex:q4': session('q4', oldIso)
  });
  assert.deepEqual(twoLive.sessions.map((entry) => entry.sessionId), ['q1', 'q2', 'q3']);
  assert.equal(twoLive.sessions.filter((entry) => entry.running).length, 2);

  // Exactly the cap running: no quiet row fits.
  const threeLive = build({
    'codex:q1': session('q1', nowIso),
    'codex:q2': session('q2', nowIso),
    'codex:q3': session('q3', nowIso),
    'codex:q4': session('q4', oldIso)
  });
  assert.deepEqual(threeLive.sessions.map((entry) => entry.sessionId), ['q1', 'q2', 'q3']);
  assert.equal(threeLive.sessions.filter((entry) => !entry.running).length, 0);

  // Fewer sessions than the cap are all shown.
  const small = build({ 'codex:q1': session('q1', oldIso), 'codex:q2': session('q2', nowIso) });
  assert.equal(small.sessions.length, 2);
});
test('an archived session never counts as running on a dock card', () => {
  const nowIso = new Date().toISOString();
  const stats = {
    periods: {
      month: { sessions: { 'codex:a': { client: 'codex', sessionId: 'a', lastUsedAt: nowIso, totalTokens: 10, models: { 'gpt-5': 10 }, archived: true } } },
      today: { sessions: {} }
    },
    limits: { providers: [provider('codex')] }
  };
  const [codex] = buildEdgeDockCells(stats, {});
  assert.equal(codex.sessions[0].running, false);
});

// The grouped layout and the timeline put the running count in different places,
// and printing it in both is the bug this locks: with one tool running, the
// section's "1 running" and the card's "1 running" were literally the same
// number twice. The rule is one statement of the count per layout, not per card.
test('the running count is stated once per layout, and the group header centers its mark', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const css = readRendererFile(path.join('edgeDock', 'dock.css'));
  const card = dock.slice(dock.indexOf('function sessionsCard('), dock.indexOf('// Cards are built in a hidden staging layer'));
  // Ungrouped: the card head states the total, and the list under it stays quiet.
  assert.match(card, /if \(running\.length > 0 && cell\.groupBy !== 'client'\) \{/);
  assert.match(card, /sessionsContainer\(sessions, \{ showClientMark: true, showCount: false \}\)/);
  // Grouped: each section states its own, and only when it has one - a per-tool
  // "0 running" on every idle tool would be noise, not information.
  assert.match(card, /if \(liveCount > 0\) groupHead\.append/);
  assert.doesNotMatch(card, /edge-dock-card-status[\s\S]{0,400}groupBy === 'client'/);
  // A mask-drawn mark has no text baseline, so a baseline-aligned header row
  // floats it above its own label. The group header is its own centered row.
  assert.match(card, /const groupHead = el\('div', 'edge-dock-session-group-head'\)/);
  assert.doesNotMatch(card, /groupHead = el\('div', 'edge-dock-section-head'\)/);
  assert.match(css, /\.edge-dock-session-group-head \{[\s\S]*?align-items: center;/);
  assert.doesNotMatch(css, /\.edge-dock-session-group-head \{[^}]*align-items: baseline/);
  // The name yields space so a long tool name ellipsizes instead of pushing the
  // count off the row, and the mark never shrinks.
  assert.match(css, /\.edge-dock-session-group-head \.edge-dock-section-title \{[\s\S]*?text-overflow: ellipsis;/);
  assert.match(css, /\.edge-dock-session-group-head \.edge-dock-mark \{[\s\S]*?flex: 0 0 auto;/);
});


// The Sessions item exists for the clients no quota card can show. A cell whose
// rows all came from providers would be the same per-provider list again, one
// level up, and would leave those clients with no surface at all.
test('the sessions item lists every tracked client, including one with no limits provider', () => {
  const nowIso = new Date().toISOString();
  const session = (client, id, extra = {}) => ({
    client, sessionId: id, lastUsedAt: nowIso, totalTokens: 10, models: { 'some-model': 10 }, ...extra
  });
  const stats = {
    periods: {
      month: { sessions: {
        'codex:r1': session('codex', 'r1', { title: 'Dock work' }),
        'kilo:r2': session('kilo', 'r2'),
        'lmstudio:r3': session('lmstudio', 'r3')
      } },
      today: { sessions: { 'dsh:r4': session('dsh', 'r4') } }
    },
    // Only Codex has a quota record; the other three clients have none at all.
    limits: { providers: [provider('codex')] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  assert.equal(cell.kind, 'stat');
  assert.equal(cell.metric, SESSIONS_METRIC);
  assert.deepEqual(cell.sessions.map((row) => row.client), ['codex', 'kilo', 'lmstudio', 'dsh']);
  // Every row names its own tool, because this list mixes them.
  assert.deepEqual([...new Set(cell.sessions.map((row) => row.client))].sort(), ['codex', 'dsh', 'kilo', 'lmstudio']);
  // The rail's reading is derived from these rows at paint time rather than frozen
  // into the cell, so what the cell owes its renderer is the rows plus the moment
  // that reading changes (see the expiry test below).
  const summary = edgeDockPresentation.runningSessionSummary(cell.sessions);
  assert.equal(summary.count, 4);
  assert.deepEqual(summary.clients, ['codex', 'kilo', 'lmstudio', 'dsh']);
  assert.equal(summary.clientCount, 4);
  assert.equal(cell.runningExpiresAt > Date.now(), true);
});

// The standalone item repeats none of a provider card's job, so its two options
// have to change what it lists without changing what running means.
test('the sessions item honours runningOnly and groupBy without changing the run predicate', () => {
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 90 * 60_000).toISOString();
  const session = (client, id, lastUsedAt) => ({ client, sessionId: id, lastUsedAt, totalTokens: 10, models: { m: 10 } });
  const stats = {
    periods: {
      month: { sessions: {
        'codex:live': session('codex', 'live', nowIso),
        'kilo:quiet': session('kilo', 'quiet', oldIso),
        'dsh:live2': session('dsh', 'live2', nowIso)
      } },
      today: { sessions: {} }
    },
    limits: { providers: [] }
  };
  const build = (item) => buildEdgeDockCells(stats, { items: [item] })[0];

  // The timeline keeps the quiet row, and the running count is the same number
  // the rail shows, from one derivation.
  const timeline = build({ type: 'stat', metric: SESSIONS_METRIC });
  assert.deepEqual(timeline.sessions.map((row) => row.sessionId), ['live', 'live2', 'quiet']);
  assert.equal(edgeDockPresentation.runningSessionSummary(timeline.sessions).count, 2);
  assert.equal(timeline.runningOnly, false);
  assert.equal(timeline.groupBy, 'none');

  // runningOnly is a list filter, not a second definition of running: the quiet
  // row is gone and the counting is untouched.
  const onlyRunning = build({ type: 'stat', metric: SESSIONS_METRIC, runningOnly: true });
  assert.deepEqual(onlyRunning.sessions.map((row) => row.sessionId), ['live', 'live2']);
  assert.equal(edgeDockPresentation.runningSessionSummary(onlyRunning.sessions).count, 2);
  assert.equal(onlyRunning.runningOnly, true);

  // An empty running list is a real answer, not a missing one: still no rows.
  const quietStats = {
    periods: { month: { sessions: { 'codex:q': session('codex', 'q', oldIso) } }, today: { sessions: {} } },
    limits: { providers: [] }
  };
  const [empty] = buildEdgeDockCells(quietStats, { items: [{ type: 'stat', metric: SESSIONS_METRIC, runningOnly: true }] });
  assert.deepEqual(empty.sessions, []);
  assert.equal(edgeDockPresentation.runningSessionSummary(empty.sessions).count, 0);

  // groupBy is carried to the card, which is what draws one section per tool.
  const grouped = build({ type: 'stat', metric: SESSIONS_METRIC, groupBy: 'client' });
  assert.equal(grouped.groupBy, 'client');
});

// Running rows are selected ahead of quiet ones, but the list is still a timeline: it
// prints newest activity first. Composing the selection as running-then-quiet hoisted
// every running row above every quiet one, so a session active nine minutes ago was
// listed above one active a minute ago - and the grouped layout inherited that as its
// group order, since groups form from first appearance.
test('the timeline keeps newest-first order even when a quiet row is the newer one', () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const stats = {
    periods: {
      month: { sessions: {
        // Active a minute ago, but its turn ended: quiet, and the newer of the two.
        'codex:newer-quiet': { client: 'codex', sessionId: 'newer-quiet', lastUsedAt: iso(now - 60_000),
          totalTokens: 20, models: { m: 20 }, turnEnded: true },
        // Active nine minutes ago and still inside the running window: older, running.
        'kilo:older-running': { client: 'kilo', sessionId: 'older-running', lastUsedAt: iso(now - 9 * 60_000),
          totalTokens: 10, models: { m: 10 } }
      } },
      today: { sessions: {} }
    },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  // The quiet one is newer, so it leads - the running row is not hoisted.
  assert.deepEqual(cell.sessions.map((row) => row.sessionId), ['newer-quiet', 'older-running']);
  assert.equal(cell.sessions[0].running, false);
  assert.equal(cell.sessions[1].running, true);
  // And the running reading itself is unchanged by the ordering: it counts, not sorts.
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions).count, 1);
  // The cap still prefers running rows: with room for one, the running row is kept even
  // though it is the older one, and it is printed at its own position in the timeline.
  const [capped] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC, runningOnly: true }] });
  assert.deepEqual(capped.sessions.map((row) => row.sessionId), ['older-running']);
  // A provider card keeps the running-first order it has always had. The timeline is the
  // Sessions item's own order, so the shared selection cannot hand it to both: the same
  // fixture through a provider card must come out the other way round.
  // Both rows belong to Codex here: a provider card only lists its own clients, so the
  // fixture above (one codex row, one kilo row) would leave it a single row to order.
  const codexOnly = {
    periods: {
      month: { sessions: {
        'codex:newer-quiet': stats.periods.month.sessions['codex:newer-quiet'],
        'codex:older-running': { ...stats.periods.month.sessions['kilo:older-running'], client: 'codex' }
      } },
      today: { sessions: {} }
    },
    limits: { providers: [{ provider: 'codex', status: 'ok', accountKey: 'k', windows: [] }] }
  };
  const [provider] = buildEdgeDockCells(codexOnly, { items: [{ type: 'limit', provider: 'codex' }] });
  assert.deepEqual(
    provider.sessions.map((row) => row.sessionId),
    ['older-running', 'newer-quiet'],
    'a provider card stays running-first'
  );
});

// A running-only card re-applies its filter as it paints, because the renderer repaints
// from the payload it holds the moment a running window expires - before the main
// process re-projects. Filtering only at projection time left a row that had just gone
// idle sitting in a card titled "only show running sessions", until the next push.
test('a running-only card drops a row the moment its window expires', () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const stats = {
    periods: {
      month: { sessions: {
        'codex:soon-quiet': { client: 'codex', sessionId: 'soon-quiet', lastUsedAt: iso(now - 9 * 60_000),
          totalTokens: 20, models: { m: 20 } }
      } },
      today: { sessions: {} }
    },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC, runningOnly: true }] });
  assert.equal(cell.runningOnly, true);
  assert.deepEqual(cell.sessions.map((row) => row.sessionId), ['soon-quiet']);
  // The projection carried it because it was running then; this is the payload the card
  // repaints from after the window passes, with no new push.
  const atExpiry = edgeDockPresentation.runningSessionSummary(cell.sessions, cell.runningExpiresAt).rows;
  assert.deepEqual(atExpiry, [], 'the window this cell reported is the one that empties it');
  // Re-applying the filter at paint time is what the card does with that.
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const card = dock.slice(dock.indexOf('function sessionsCard('), dock.indexOf('// Cards are built in a hidden staging layer'));
  assert.match(card, /const sessions = cell\.runningOnly === true \? running : pushed;/);
  // And the empty state it then renders is the running-only wording, not the generic one.
  assert.match(card, /cell\.runningOnly \? 'edgeDock\.sessionsNoneRunning' : 'edgeDock\.sessionsNone'/);
});

// The rail cell's third line is the item's own choice. Showing the live rate there
// must not disturb the card, and the sample has to ride the cell: the dock window
// holds no settings and no stats, so it cannot derive a rate for itself.
test('a sessions item can put the live rate on its rail cell instead of tool marks', () => {
  const nowIso = new Date().toISOString();
  const session = (client, id) => ({ client, sessionId: id, lastUsedAt: nowIso, totalTokens: 10, models: { m: 10 } });
  const stats = {
    periods: { month: { sessions: { 'codex:a': session('codex', 'a') } }, today: { sessions: {} } },
    limits: { providers: [] }
  };
  const liveRate = { speed: 184, burn: 11_040, deviceCount: 1, idle: false };
  const cells = (item, options) => buildEdgeDockCells(stats, { items: [item], liveRate, ...options });

  // Default: the cell names the working tools and carries no rate at all.
  const [marks] = cells({ type: 'stat', metric: SESSIONS_METRIC });
  assert.equal(marks.cellDetail, 'clients');
  assert.deepEqual(edgeDockPresentation.runningSessionSummary(marks.sessions).clients, ['codex']);
  assert.equal(marks.rate, null);

  // Opt-in: the same cell carries the sample, in the mode the item is in.
  const [rate] = cells({ type: 'stat', metric: SESSIONS_METRIC, cellDetail: 'rate' });
  assert.equal(rate.cellDetail, 'rate');
  assert.equal(rate.rate, 184);
  assert.equal(rate.rateMode, 'speed');
  assert.equal(rate.rateIdle, false);
  // The marks still ride the cell, because the card and the item's other
  // surfaces read the same projection; only which one the rail draws changes.
  assert.deepEqual(edgeDockPresentation.runningSessionSummary(rate.sessions).clients, ['codex']);

  // Burn mode reads the other figure, from the same sample.
  const [burn] = cells({ type: 'stat', metric: SESSIONS_METRIC, cellDetail: 'rate' }, { tokenRateMode: 'burn' });
  assert.equal(burn.rate, 11_040);
  assert.equal(burn.rateMode, 'burn');

  // No sample is an absence, not a zero: the cell draws its placeholder and
  // reports idle, rather than a confident 0 tok/s.
  const [none] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC, cellDetail: 'rate' }] });
  assert.equal(none.rate, null);
  assert.equal(none.rateIdle, true);

  // A plain sessions item keeps the old stored shape exactly: adding this option
  // must not rewrite what an existing item normalizes to beyond the new field.
  assert.deepEqual(normalizeEdgeDockItems([{ type: 'stat', metric: 'sessions' }])[0], {
    type: 'stat', metric: 'sessions', runningOnly: false, groupBy: 'none', cellDetail: 'clients'
  });
  assert.equal(normalizeEdgeDockItems([{ type: 'stat', metric: 'sessions', cellDetail: 'nope' }])[0].cellDetail, 'clients');
});

// Blocker: the projection dropped the archive flags, so a row that reads idle in
// the rail's own derivation came back running in the card, which re-derives state
// from the projected row. `sessionActivityState` reads those flags first, and its
// archived rule is absolute, so losing them is a predicate violation rather than a
// display difference. The old test only checked the projection's own boolean, which
// is exactly the reading the renderer does not use.
test('a projected session row keeps the archive flags the card re-derives state from', () => {
  const nowIso = new Date().toISOString();
  const base = { lastUsedAt: nowIso, totalTokens: 10, models: { 'gpt-5': 10 } };
  const stats = {
    periods: {
      month: { sessions: {
        // Fresh timestamp, no turnEnded: running by time alone, and idle only
        // because it is archived.
        'codex:arch': { client: 'codex', sessionId: 'arch', ...base, archived: true },
        'codex:gone': { client: 'codex', sessionId: 'gone', ...base, deleted: true },
        'codex:src': { client: 'codex', sessionId: 'src', ...base, sourceDeleted: true },
        'codex:live': { client: 'codex', sessionId: 'live', ...base }
      } },
      today: { sessions: {} }
    },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  const byId = new Map(cell.sessions.map((row) => [row.sessionId, row]));
  // The projection's own reading is 1 running, and the renderer must agree with it
  // on every single row - the disagreements were the bug.
  assert.equal(cell.sessions.filter((row) => row.running).length, 1);
  for (const id of ['arch', 'gone', 'src']) {
    assert.equal(sessionLive.sessionActivityState(byId.get(id)), 'idle', `${id} must stay idle after projection`);
  }
  assert.equal(sessionLive.sessionActivityState(byId.get('live')), 'running');
  // All three flags ride the row: the predicate reads three separate fields, so
  // carrying one alias would leave the other two able to resurrect a session.
  assert.deepEqual(
    [byId.get('arch').archived, byId.get('gone').deleted, byId.get('src').sourceDeleted],
    [true, true, true]
  );
  assert.deepEqual(
    [byId.get('live').archived, byId.get('live').deleted, byId.get('live').sourceDeleted],
    [false, false, false]
  );
  // And the shared summary the rail draws from must agree with the projection too.
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions).count, 1);
});

// Blocker: running expires on a clock, so a count frozen at projection time goes
// stale on a rail that nothing re-projects - the cell would claim a running session
// and the card it opened would show none. These lock the two halves: the reading is
// derived at the clock it is asked about, and the cell says when it must be asked
// again.
test('a sessions cell re-derives running at the clock it is asked, and reports when that changes', () => {
  const { RUNNING_WINDOW_MS } = sessionLive;
  // A real clock, not a fixed date: `buildEdgeDockCells()` computes
  // `runningExpiresAt` from `Date.now()`, so pinning the sessions to an absolute
  // timestamp made this test pass only until the wall clock reached that date.
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const stats = {
    periods: {
      month: { sessions: {
        'codex:a': { client: 'codex', sessionId: 'a', lastUsedAt: iso(now - 60_000), totalTokens: 10, models: { m: 10 } },
        'codex:b': { client: 'codex', sessionId: 'b', lastUsedAt: iso(now - 9 * 60_000), totalTokens: 10, models: { m: 10 } }
      } },
      today: { sessions: {} }
    },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  // Both were inside the window when the cell was built.
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions, now).count, 2);
  assert.deepEqual(edgeDockPresentation.runningSessionSummary(cell.sessions, now).clients, ['codex']);
  // `b` expires first, one minute before `a`. The expiry is the first millisecond at
  // which the row is NOT running, so the inclusive predicate's boundary (`last +
  // window`, still running) is one millisecond before it.
  const bBoundary = Date.parse(iso(now - 9 * 60_000)) + RUNNING_WINDOW_MS;
  assert.equal(cell.runningExpiresAt, bBoundary + 1);
  assert.equal(sessionLive.sessionActivityState(cell.sessions.find((row) => row.sessionId === 'b'), bBoundary), 'running');
  assert.equal(sessionLive.sessionActivityState(cell.sessions.find((row) => row.sessionId === 'b'), bBoundary + 1), 'idle');
  // So a scheduler that wakes exactly at the reported moment sees the drop, which is
  // the whole point of reporting it: waking at the boundary itself would re-project a
  // cell that still counts the row.
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions, cell.runningExpiresAt).count, 1);
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions, bBoundary).count, 2);
  // Past both they read none, which is the state the rail has to stop contradicting.
  const afterAll = now + RUNNING_WINDOW_MS;
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions, afterAll).count, 0);
  assert.equal(cell.runningExpiresAt <= afterAll, true);
  // Nothing running is 0 rather than a time, so a scheduler reading it cannot arm a
  // timer for a row that can only get quieter.
  const [quiet] = buildEdgeDockCells({
    // Relative to the real clock the projection reads, not to this test's fixed
    // `now`: `runningExpiresAt` is computed at projection time.
    periods: { month: { sessions: { 'codex:q': { client: 'codex', sessionId: 'q', lastUsedAt: new Date(Date.now() - RUNNING_WINDOW_MS - 1).toISOString(), totalTokens: 5, models: { m: 5 } } } }, today: { sessions: {} } },
    limits: { providers: [] }
  }, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  assert.equal(quiet.runningExpiresAt, 0);
  assert.equal(edgeDockPresentation.runningSessionSummary(quiet.sessions).count, 0);
});

// The expiry a cell reports has to be the first millisecond at which the row is NOT
// running. Reporting the inclusive boundary (`last + window`, still running) let a
// stats push land on exactly that millisecond, re-project a cell that still counted
// the row, and carry no next expiry for it - so the reading stuck until the next real
// push, which in running-only mode is a row that should not be there.
test('a reported expiry is the first millisecond the row is not running', () => {
  const { RUNNING_WINDOW_MS } = sessionLive;
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const last = now - 9 * 60_000;
  const stats = {
    periods: {
      month: { sessions: { 'codex:x': { client: 'codex', sessionId: 'x', lastUsedAt: iso(last), totalTokens: 5, models: { m: 5 } } } },
      today: { sessions: {} }
    },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  const boundary = last + RUNNING_WINDOW_MS;
  const row = cell.sessions[0];
  // The predicate is inclusive at the boundary, so that instant still counts.
  assert.equal(sessionLive.sessionActivityState(row, boundary), 'running');
  assert.equal(sessionLive.sessionActivityState(row, boundary + 1), 'idle');
  // And the reported expiry is the other side of it, so waking there sees the drop.
  assert.equal(cell.runningExpiresAt, boundary + 1);
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions, cell.runningExpiresAt).count, 0);
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions, cell.runningExpiresAt - 1).count, 1);
});

// The client mark is a mask-painted span with no text, so the tool it names is
// invisible to assistive technology. The mixed list is exactly where that matters:
// naming the tool is the feature's whole point, and a screen reader saw only the
// session title. Asserted on the source, since the marks are painted in Electron.
test('the sessions rail and mixed rows name their tools for assistive technology', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  // The rail cell's accessible name is built from the same summary the marks are
  // drawn from, so the spoken tools and the drawn ones cannot disagree - and read
  // from the rows rather than a frozen field, so it ages with them.
  const statCell = dock.slice(dock.indexOf('function statCellNode('), dock.indexOf('let railNode = null;'));
  assert.match(statCell, /runningSessionSummary\(cell\.sessions\)\.clients\.map\(\(client\) => clientLabel\(client\)\)/);
  assert.match(statCell, /node\.setAttribute\('aria-label', spoken\)/);
  // A mixed row states its own client in text, and does so only when it draws the
  // mark: a provider card's rows are all one client and the card header names it.
  const container = dock.slice(dock.indexOf('function sessionsContainer('), dock.indexOf('function providerCard('));
  assert.match(container, /nameNode\.append\(el\('span', 'sr-only', `\$\{clientLabel\(session\.client\)\} `\)\)/);
  assert.match(container, /if \(options\.showClientMark && session\.client\) \{/);
  // The label is the client's own display name, not its raw id.
  assert.doesNotMatch(container, /sr-only', `\$\{session\.client\}/);
});

// A card switch is laid out while the card springs. Building every collapsed
// group's hidden rows stalled the page for several frames, so the card defers
// them until the group opens.
test('the detail card builds collapsed session groups only once opened', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const container = dock.slice(dock.indexOf('function sessionsContainer('), dock.indexOf('function providerCard('));
  assert.match(container, /if \(surface !== 'bubble' \|\| family\.open\) \{\s*family\.append\(sessionsContainer\(session\.groupRows/);
  // Opening the group re-renders the card, which builds its rows.
  assert.match(container, /if \(state\.payload\?\.cell && surface === 'bubble'\) renderBubble\(state\.payload\);/);
});

// A collapsed group's rows are not built, but their writes still count as seen:
// opening the group must flare only writes that arrive after that.
test('a write seen while its group was collapsed does not flare when the group opens', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('const lastActivityBySession ='), dock.indexOf('const sessionActivityPulses ='));
  const { rememberActivity, stateMark } = Function('el', 't', 'presentation',
    `const SESSION_STATE_GLYPHS = ''; ${source}; return { rememberActivity, stateMark };`)(
    () => ({ dataset: {}, setAttribute() {} }), key => key, {});
  const member = at => ({ key: 'child', lastUsedAt: new Date(at).toISOString() });
  stateMark(member(1000), 'child', 'running');
  rememberActivity(member(2000));
  assert.equal(stateMark(member(2000), 'child', 'running').dataset.activityPulse, undefined);
  assert.equal(stateMark(member(3000), 'child', 'running').dataset.activityPulse, '3000');
});

// The tooltip was wrong twice over: its wording belonged to the live-rate item, whose
// readout really does toggle on click, and a `title` needs the pointer to rest while
// hovering this cell opens a card after 70ms. It is gone, and the toggle wording stays
// with the readout that toggles.
test('the sessions rate line carries no unreachable tooltip', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const controller = fs.readFileSync(path.join(rendererDir, '..', 'edgeDock', 'controller.js'), 'utf8');
  const rateNode = dock.slice(dock.indexOf('function cellRateNode('), dock.indexOf('// The tools with a session running'));
  // No tooltip at all on this line. A `title` needs the pointer to rest, but hovering
  // this cell opens its card after bubbleDelayMs (70ms in EDGE_DOCK_TIMING), so a
  // tooltip here is unreachable - and the wording it would carry belongs to the
  // live-rate item, whose readout really does toggle while this cell opens its card.
  assert.doesNotMatch(rateNode, /node\.title =/);
  assert.doesNotMatch(rateNode, /edgeDock\.rate\.(switch|reading)/);
  // The toggle wording is still used by the cell that really does toggle, so this
  // is a scoping fix rather than a removal of the affordance.
  const liveRateCard = dock.slice(dock.indexOf('function appendLiveRate('), dock.indexOf('function statCard('));
  assert.match(liveRateCard, /const cardApi = window\.TokenMonitorLiveRateCard;[\s\S]*cardApi\.render\(card,/);
  assert.match(readRendererFile('liveRateCard.js'), /t\('edgeDock\.rate\.switch'\)/);
  const toggle = controller.slice(controller.indexOf("ipc.on('edgeDock:click'"), controller.indexOf("ipc.on('edgeDock:dragStart'"));
  assert.match(toggle, /metric === 'liveRate'/);
  assert.doesNotMatch(toggle, /cellDetail/);
  // And the retired key is gone from every locale rather than left as dead copy.
  const i18n = readRendererFile('i18n.js');
  assert.doesNotMatch(i18n, /'edgeDock\.rate\.reading'/);
});

// A repaint rebuilds the card and restores the scroll of the container that scrolls.
// That container differs by card: a provider card and the grouped Sessions card use
// `.edge-dock-accounts`, while the ungrouped Sessions card's list is
// `.edge-dock-session-list` - and that is the one which overflows there, because running
// rows are never capped. Reading only the first selector meant every clock repaint of
// that card reset it to the top, mid-read.
test('provider detail reserves natural account height without exceeding half the card', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('function reserveAccountHeight('), dock.indexOf('function fitCardTotal('));
  const reserve = Function(`const dockHistory = null; ${source}; return reserveAccountHeight;`)();
  for (const [natural, cap, expected] of [[75.15, 570, '76px'], [1200, 570, '285px'], [75.15, 228, '76px']]) {
    const accounts = { style: { flexShrink: '' }, scrollHeight: natural };
    const card = { querySelector: selector => selector.endsWith('accounts') ? accounts : selector.endsWith('sessions') ? {} : null };
    reserve(card, cap);
    assert.equal(accounts.style.minHeight, expected);
    assert.equal(accounts.style.flexShrink, '', 'keep the original shared scrolling/flex rule');
  }
  const accounts = { style: {}, getBoundingClientRect: () => { throw new Error('no need to measure without sessions'); } };
  reserve({ querySelector: selector => selector.endsWith('accounts') ? accounts : null }, 570);
  assert.equal(accounts.style.minHeight, undefined);
});





// The self-repaint scheduler replaced the card's fixed 30s interval, and its first
// shape changed behaviour it had no business touching: the card fell back to 60s (a
// regression against the period reset countdowns are drawn at) and the rail, which was
// push-driven, started rebuilding its children every minute for nothing. Per surface,
// because the two wake for different reasons.
test('the self-repaint cadence matches what each surface actually needs', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const period = dock.slice(dock.indexOf('const BUBBLE_REPAINT_MS'), dock.indexOf('function repaintSelf('));
  // The card keeps the 30s it always had.
  assert.match(period, /const BUBBLE_REPAINT_MS = 30_000;/);
  assert.match(period, /notchRenderer\.needsClock\(\)/);
  // A rail only wakes for a sessions expiry, and reports 0 when there is none - which
  // is what leaves its timer unarmed rather than polling it.
  assert.match(period, /if \(!surfacesShowingSessions\(\)\) return 0;/);
  assert.match(period, /if \(!soonest\) return 0;/);
  assert.match(period, /return waits\.length \? Math\.min\(\.\.\.waits\) : 0;/);
  // An expiry may shorten a wait but never lower the period after it: the shortest of
  // the two applies to this one wake only, and the timer re-arms from a fresh read.
  // Sliced to the end of the function body rather than to the first call of it, which
  // is the recursive one inside and cut the slice before the lines under test.
  const scheduler = dock.slice(dock.indexOf('function scheduleSelfRepaint('), dock.indexOf('bridge.ready();'));
  assert.match(scheduler, /if \(!delay\) return;/);
  assert.match(scheduler, /repaintSelf\(\);/);
  assert.match(scheduler, /scheduleSelfRepaint\(\);/);
  // The old fixed interval is gone, so nothing repaints a surface on a blind period.
  assert.doesNotMatch(dock, /setInterval\(/);
});

test('retained Edge Dock surfaces stop self-repaint timers while hidden', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const cadence = dock.slice(dock.indexOf('function selfRepaintDelayMs('), dock.indexOf('function repaintSelf('));
  const scheduler = dock.slice(dock.indexOf('let selfRepaintTimer ='), dock.indexOf('bridge.ready();'));
  let hidden = false;
  let onVisibility;
  let repaintCount = 0;
  const timers = new Map();
  const payload = { cell: null };
  const arm = Function('surface', 'root', 'state', 'BUBBLE_REPAINT_MS', 'sessionsExpiryDelayMs', 'repaintSelf', 'setTimeout', 'clearTimeout', 'bridge',
    `${cadence}\n${scheduler}\nreturn scheduleSelfRepaint;`)(
    'bubble', { classList: { contains: () => hidden, toggle: (_name, value) => { hidden = value; } } },
    { payload }, 30_000, () => 0, () => { repaintCount++; },
    (callback, delay) => { assert.equal(delay, 30_000); timers.set(callback, delay); return callback; },
    timer => timers.delete(timer), { onVisibility: (callback) => { onVisibility = callback; } });

  assert.equal(timers.size, 0, 'an empty card does not start a clock');
  payload.cell = { id: 'codex' };
  arm();
  assert.equal(timers.size, 1);
  onVisibility({ hidden: true });
  assert.equal(timers.size, 0, 'fade-out cancels the clock');
  assert.equal(repaintCount, 0, 'hiding does not repaint');
  arm();
  assert.equal(timers.size, 0, 'hidden pushes do not start it again');
  onVisibility({ hidden: false });
  assert.equal(repaintCount, 1, 'reveal repaints the stale card immediately');
  assert.equal(timers.size, 1, 'reveal restores the countdown clock');
  [...timers.keys()][0]();
  assert.equal(repaintCount, 2);
});

// The wait has to be recomputed from the rows, not read off the cell. `runningExpiresAt`
// describes the payload as it was projected and a repaint does not re-project, so once
// the soonest expiry passed that field stayed in the past: the surface woke once and then
// stopped, and a second session's expiry never fired. Measured on the real renderer
// before the fix - two sessions expiring at 2s and 6s produced one repaint in eight
// seconds and left the cell claiming a session that had gone quiet.
test('the session wait is recomputed from the rows so every expiry wakes the surface', () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const stats = {
    periods: {
      month: { sessions: {
        'codex:a': { client: 'codex', sessionId: 'a', lastUsedAt: iso(now - 60_000), totalTokens: 10, models: { m: 10 } },
        'kilo:b': { client: 'kilo', sessionId: 'b', lastUsedAt: iso(now - 5 * 60_000), totalTokens: 10, models: { m: 10 } }
      } },
      today: { sessions: {} }
    },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  // The cell reports the first expiry, which is what the surface wakes on...
  assert.equal(cell.runningExpiresAt, edgeDockPresentation.nextRunningExpiryAt(cell.sessions, now));
  // ...and asking the same rows again after it passes answers with the second one, which
  // reading the cell's own field could not do.
  const second = edgeDockPresentation.nextRunningExpiryAt(cell.sessions, cell.runningExpiresAt + 1);
  assert.ok(second > cell.runningExpiresAt, 'a later expiry should be found after the first passes');
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions, cell.runningExpiresAt + 1).count, 1);
  // And the scheduler asks the rows, not the cell.
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const scheduler = dock.slice(dock.indexOf('function sessionsExpiryDelayMs('), dock.indexOf('function repaintSelf('));
  assert.match(scheduler, /presentation\.nextRunningExpiryAt\(cell\.sessions, now\)/);
  assert.doesNotMatch(scheduler, /cell\.runningExpiresAt/);
});

// The flare cache keeps one entry per session it has seen, so a long-lived card has
// to prune it against the whole list. Pruning per group would delete every other
// group's entries, which is why this asserts the call sits in sessionsCard().
test('the standalone sessions card prunes the activity cache against its whole list', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const card = dock.slice(dock.indexOf('function sessionsCard('), dock.indexOf('// Cards are built in a hidden staging layer'));
  // The grouped branch is the leak: it renders one section per tool, so the prune
  // must happen before the split rather than inside it.
  const beforeSplit = card.slice(0, card.indexOf('const groups = new Map()'));
  // Pruned against everything the card was handed rather than the list it will draw: a
  // row that is merely quiet keeps its flare entry, so it flares on its next write
  // instead of being treated as newly seen when it starts running again.
  assert.match(card, /pruneActivity\(pushed\);/);
  assert.doesNotMatch(card, /pruneActivity\(rows\);/);
  assert.match(beforeSplit, /pruneActivity\(pushed\);/);
});

// The main process only keeps the live-rate tracker alive for items that show a
// rate. A sessions item in rate mode is one of those, and missing it left the cell
// permanently blank - the cell existed but nothing ever computed its sample.
test('the live-rate tracker is kept alive by a rate-mode sessions item', () => {
  const main = fs.readFileSync(path.join(rendererDir, '..', 'main.js'), 'utf8');
  const gate = main.slice(main.indexOf('function edgeDockShowsLiveRate()'), main.indexOf('function desktopLiveRateDemand('));
  assert.match(gate, /item\.metric === 'liveRate'/);
  assert.match(gate, /item\.metric === 'sessions' && item\.cellDetail === 'rate'/);
});

// The cell already prints one number above this line (the running count), so a
// stacked figure-over-unit made the rate read as a second, unrelated number. The
// unit has to sit on the same line as the figure it belongs to.
test('the rail cell rate is one line at one size, below the count it sits under', () => {
  const css = readRendererFile(path.join('edgeDock', 'dock.css'));
  const row = css.match(/\.edge-dock-cell-rate \{([^}]*)\}/);
  assert.ok(row, 'the rate row should be styled');
  assert.match(row[1], /display: flex;/);
  assert.match(row[1], /align-items: baseline;/);
  assert.doesNotMatch(row[1], /display: grid;/);
  assert.doesNotMatch(row[1], /flex-direction: column;/);
  assert.match(row[1], /font-family: var\(--display-font/);
  const value = css.match(/\.edge-dock-cell-rate-value \{([^}]*)\}/);
  assert.ok(value, 'the rate figure should be styled');
  assert.match(value[1], /font-weight: 650;/);
  const unit = css.match(/\.edge-dock-cell-rate-unit \{([^}]*)\}/);
  assert.ok(unit, 'the rate unit should be styled');
  // The figure and its unit share ONE size, and neither may reintroduce a size of its
  // own. That is the reading this line is for: it sits under the running count, so a
  // larger figure reads as a second headline beside that count rather than as the
  // reading under it. The live-rate cell below is the opposite case and keeps its own
  // larger number, which is why this is asserted as sameness rather than a value.
  const size = row[1].match(/font-size: ([\d.]+px);/);
  assert.ok(size, 'the rate row owns the size both parts share');
  assert.doesNotMatch(value[1], /font-size:/);
  assert.doesNotMatch(unit[1], /font-size:/);
  // The unit still carries the hierarchy the size no longer does.
  // The unit IS the live-rate cell's label treatment, because it names the same unit
  // for the same measurement: same size, weight and colour as that cell's `tok/s`.
  // Read from that cell's own rule so this is an agreement rather than a value typed
  // twice - the failure this replaced was the unit being restyled in passing.
  const liveLabel = css.match(/\.edge-dock-stat-label \{([^}]*)\}/);
  assert.ok(liveLabel, 'the live-rate cell keeps its own label style');
  // Size lives on the row (both parts inherit it); weight and colour are the unit's
  // own. Compared property by property against the label's declarations.
  const liveSize = liveLabel[1].match(/font-size: ([^;]+);/)[1];
  assert.equal(size[1], liveSize, 'the rate line should use the live-rate label size');
  for (const property of ['font-weight', 'color']) {
    const expected = liveLabel[1].match(new RegExp(`${property}: ([^;]+);`))[1];
    assert.ok(
      new RegExp(`${property}: ${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')};`).test(unit[1]),
      `the rate unit should keep the live-rate label's ${property} (${expected})`
    );
  }
  // And the live-rate cell keeps its own scale: it is the headline of its cell, so the
  // two must not be pulled to one number.
  const liveValue = css.match(/\.edge-dock-stat-value \{([^}]*)\}/);
  assert.ok(liveValue, 'the live-rate cell keeps its own type scale');
  const liveFigureSize = liveValue[1].match(/font-size: ([\d.]+px);/);
  assert.ok(liveFigureSize, 'the live-rate figure is sized');
  assert.notEqual(liveFigureSize[1], size[1]);
});

// A stored item round-trips through its own normalizer, or the choice the user
// made in the composer is silently reset the next time the dock is rebuilt.
test('a sessions item normalizes its options and defaults them off', () => {
  const item = (raw) => normalizeEdgeDockItems([{ type: 'stat', metric: 'sessions', ...raw }])[0];
  assert.deepEqual(item({}), { type: 'stat', metric: 'sessions', runningOnly: false, groupBy: 'none', cellDetail: 'clients' });
  assert.deepEqual(item({ runningOnly: true, groupBy: 'client', cellDetail: 'rate' }), {
    type: 'stat', metric: 'sessions', runningOnly: true, groupBy: 'client', cellDetail: 'rate'
  });
  // Unknown values fall back rather than surviving into the renderer.
  assert.deepEqual(item({ runningOnly: 'yes', groupBy: 'provider', cellDetail: 'maybe' }), {
    type: 'stat', metric: 'sessions', runningOnly: false, groupBy: 'none', cellDetail: 'clients'
  });
  // Every other stat metric stays exactly as it was: no options are invented.
  assert.deepEqual(normalizeEdgeDockItems([{ type: 'stat', metric: 'today' }])[0], { type: 'stat', metric: 'today' });
});

test('edge dock is opt-in and limited to macOS and Windows', () => {
  assert.equal(canUseEdgeDock({}, 'darwin'), false);
  assert.equal(canUseEdgeDock({ edgeDockEnabled: true }, 'darwin'), true);
  assert.equal(canUseEdgeDock({ edgeDockEnabled: true }, 'win32'), true);
  assert.equal(canUseEdgeDock({ edgeDockEnabled: true }, 'linux'), false);
});

test('placement settings normalize to a known side and a 0..1 offset', () => {
  assert.equal(normalizeEdgeDockSide('left'), 'left');
  assert.equal(normalizeEdgeDockSide('top'), 'top');
  assert.equal(normalizeEdgeDockSide('bottom'), 'bottom');
  assert.equal(normalizeEdgeDockSide('middle'), 'right');
  assert.equal(normalizeEdgeDockOffset(null), 0.3);
  assert.equal(normalizeEdgeDockOffset('0.5'), 0.5);
  assert.equal(normalizeEdgeDockOffset(4), 1);
  assert.equal(normalizeEdgeDockOffset(-1), 0);
  assert.equal(normalizeEdgeDockDisplayId(null), null);
  assert.equal(normalizeEdgeDockDisplayId(42), '42');
  assert.equal(normalizeEdgeDockDisplayId('  secondary  '), 'secondary');
});

test('rail hugs the chosen edge and its peek handle is flush with it', () => {
  const right = edgeDockRailBounds({ workArea, side: 'right', offset: 0, cellCount: 3 });
  assert.equal(right.x + right.width + EDGE_DOCK_METRICS.edgeInset, workArea.width);
  assert.equal(right.y, workArea.y + EDGE_DOCK_METRICS.screenMargin);
  assert.equal(right.height, railLength(3));
  const peek = edgeDockPeekBounds({ workArea, side: 'right', railBounds: right });
  assert.equal(peek.x + peek.width, workArea.width);
  assert.equal(peek.height, EDGE_DOCK_METRICS.peekLength);
  assert.equal(peek.y + peek.height / 2, right.y + right.height / 2);

  const left = edgeDockRailBounds({ workArea, side: 'left', offset: 1, cellCount: 3 });
  assert.equal(left.x, EDGE_DOCK_METRICS.edgeInset);
  assert.equal(left.y + left.height, workArea.y + workArea.height - EDGE_DOCK_METRICS.screenMargin);
  assert.equal(edgeDockPeekBounds({ workArea, side: 'left', railBounds: left }).x, 0);
});

test('trigger strip reaches the physical display edge past a side Dock', () => {
  const narrowed = { x: 0, y: 25, width: 1380, height: 875 };
  const rail = edgeDockRailBounds({ workArea: narrowed, side: 'right', offset: 0.5, cellCount: 2 });
  const trigger = edgeDockTriggerBounds({ workArea: narrowed, displayBounds, side: 'right', railBounds: rail });
  assert.equal(trigger.x, 1380 - EDGE_DOCK_METRICS.triggerDepth);
  assert.equal(trigger.x + trigger.width, 1440);
  assert.equal(trigger.y, rail.y);
  assert.equal(trigger.height, rail.height);
});

test('overshoot band extends the trigger past the edge onto a neighbouring display', () => {
  const { triggerDepth, overshootDepth } = EDGE_DOCK_METRICS;
  const leftRail = edgeDockRailBounds({ workArea, side: 'left', offset: 0.5, cellCount: 2 });
  const leftTrigger = edgeDockTriggerBounds({ workArea, displayBounds, side: 'left', railBounds: leftRail });
  const left = edgeDockOvershootBounds({ side: 'left', triggerBounds: leftTrigger });
  assert.equal(left.x, -overshootDepth);
  assert.equal(left.x + left.width, triggerDepth);
  assert.equal(left.y, leftRail.y);
  assert.equal(left.height, leftRail.height);

  const rightRail = edgeDockRailBounds({ workArea, side: 'right', offset: 0.5, cellCount: 2 });
  const rightTrigger = edgeDockTriggerBounds({ workArea, displayBounds, side: 'right', railBounds: rightRail });
  const right = edgeDockOvershootBounds({ side: 'right', triggerBounds: rightTrigger });
  assert.equal(right.x, 1440 - triggerDepth);
  assert.equal(right.x + right.width, 1440 + overshootDepth);
});

test('cursor resolves to the cell under it, including the gap below a cell', () => {
  const rail = edgeDockRailBounds({ workArea, side: 'right', offset: 0, cellCount: 3 });
  const { shoulder, padding, cellHeight, cellGap } = EDGE_DOCK_METRICS;
  const top = shoulder + padding;
  const at = (dy) => edgeDockCellAt({ x: rail.x + 10, y: rail.y + dy }, rail, 3);
  // The shoulders belong to the rail window but hold no cell.
  assert.equal(at(shoulder / 2), null);
  assert.equal(at(top - 1), null);
  assert.equal(at(top + 1), 0);
  assert.equal(at(top + cellHeight + cellGap / 2), 0);
  assert.equal(at(top + cellHeight + cellGap + 1), 1);
  assert.equal(edgeDockCellAt({ x: rail.x - 1, y: rail.y + top + 1 }, rail, 3), null);
});

test('only the column around the marks is a hover target, not the screen edge', () => {
  const rail = edgeDockRailBounds({ workArea, side: 'right', offset: 0, cellCount: 2 });
  const y = rail.y + EDGE_DOCK_METRICS.shoulder + EDGE_DOCK_METRICS.padding + 20;
  const centerX = rail.x + rail.width / 2;
  assert.equal(edgeDockCellAt({ x: centerX, y }, rail, 2), 0);
  assert.equal(edgeDockCellAt({ x: centerX + EDGE_DOCK_METRICS.hitRadius, y }, rail, 2), 0);
  assert.equal(edgeDockCellAt({ x: rail.x + rail.width - 1, y }, rail, 2), null);
});

test('the leave corridor is only the gap between card and rail, not their bounding box', () => {
  const rail = { x: 1376, y: 100, width: 64, height: 700 };
  const bubble = { x: 1080, y: 120, width: 292, height: 200 };
  const corridor = edgeDockCorridorBounds(rail, bubble);
  assert.deepEqual(corridor, { x: 1366, y: 120, width: 16, height: 200 });
  // A point below the card and left of the rail is outside, not "between".
  const below = { x: 1200, y: 600 };
  assert.equal(below.x >= corridor.x && below.x < corridor.x + corridor.width && below.y >= corridor.y && below.y < corridor.y + corridor.height, false);
  const left = edgeDockCorridorBounds({ x: 0, y: 0, width: 64, height: 700 }, { x: 68, y: 50, width: 292, height: 100 });
  assert.deepEqual(left, { x: 58, y: 50, width: 16, height: 100 });
});

test('stat readouts are shorter than rings and the layout compresses before overflowing', () => {
  const m = EDGE_DOCK_METRICS;
  const mixed = edgeDockCellLayout(workArea, ['stat', 'provider']);
  assert.deepEqual(mixed.heights, [m.statHeight, m.cellHeight]);
  assert.equal(mixed.tops[1], m.shoulder + m.padding + m.statHeight + m.cellGap);
  const rail = edgeDockRailBounds({ workArea, side: 'right', offset: 0, cellKinds: ['stat', 'provider'] });
  assert.equal(edgeDockCellAt({ x: rail.x + 32, y: rail.y + mixed.tops[1] + 5 }, rail, 2), 1);
  const crowded = edgeDockCellLayout(workArea, Array.from({ length: 14 }, () => 'provider'));
  assert.equal(crowded.compact, true);
  assert.equal(crowded.heights[0], m.minCellHeight);
});

test('an explicit empty cell list keeps the rail empty instead of reserving a cell', () => {
  const empty = edgeDockCellLayout(workArea, []);
  assert.deepEqual(empty.kinds, []);
  assert.deepEqual(empty.tops, []);
  // Only the chrome above and below the cells remains.
  assert.equal(empty.length, EDGE_DOCK_METRICS.shoulder * 2 + EDGE_DOCK_METRICS.padding * 2);
  const rail = edgeDockRailBounds({ workArea, side: 'right', offset: 0, cellKinds: [] });
  assert.equal(rail.cells.kinds.length, 0);
  assert.equal(rail.height, empty.length);
  // A count fallback still synthesizes providers when no list is supplied.
  assert.equal(edgeDockCellLayout(workArea, null).kinds.length, 1);
});

test('the handle sits flush and centred inside its larger window, and grows in place', () => {
  const m = EDGE_DOCK_METRICS;
  const rail = edgeDockRailBounds({ workArea, side: 'right', offset: 0.5, cellCount: 3 });
  const peek = edgeDockPeekBounds({ workArea, side: 'right', railBounds: rail });
  const rest = edgeDockHandleBounds({ side: 'right', peekBounds: peek });
  assert.equal(rest.x + rest.width, peek.x + peek.width);
  assert.equal(rest.y + rest.height / 2, peek.y + peek.height / 2);
  assert.deepEqual([rest.width, rest.height], [m.handleWidth, m.handleLength]);
  assert.ok(rest.width < peek.width && rest.height < peek.height, 'the window margin is not the handle');
  const near = edgeDockHandleBounds({ side: 'right', peekBounds: peek, handle: { width: m.handleNearWidth, length: m.handleNearLength } });
  assert.equal(near.x, peek.x + peek.width - m.handleNearWidth);
  const leftPeek = edgeDockPeekBounds({ workArea, side: 'left', railBounds: rail });
  assert.equal(edgeDockHandleBounds({ side: 'left', peekBounds: leftPeek }).x, leftPeek.x);
});

test('handle zones reach into the desktop from the handle, not along the whole rail', () => {
  const m = EDGE_DOCK_METRICS;
  const rail = edgeDockRailBounds({ workArea, side: 'right', offset: 0.5, cellCount: 3 });
  const peek = edgeDockPeekBounds({ workArea, side: 'right', railBounds: rail });
  const right = edgeDockHandleZones({ side: 'right', peekBounds: peek });
  assert.deepEqual(right.wake, { x: workArea.x + workArea.width - m.wakeDepth, y: peek.y, width: m.wakeDepth, height: peek.height });
  assert.equal(right.approach.x + right.approach.width, workArea.x + workArea.width);
  assert.equal(right.approach.width, m.approachDepth);
  assert.equal(right.approach.y, peek.y - m.approachSlack);
  assert.equal(right.approach.height, peek.height + m.approachSlack * 2);
  assert.ok(right.approach.height < rail.height);

  const leftPeek = edgeDockPeekBounds({ workArea, side: 'left', railBounds: rail });
  const left = edgeDockHandleZones({ side: 'left', peekBounds: leftPeek });
  assert.equal(left.wake.x, workArea.x);
  assert.equal(left.approach.x, workArea.x);
  assert.equal(left.approach.width, m.approachDepth);
  assert.equal(edgeDockHandleZones({ side: 'right', peekBounds: null }), null);
});

test('intent: the wake zone reveals after the deliberate delay, not the handle fast path', () => {
  const intent = createEdgeDockIntent();
  assert.deepEqual(intent.tick({ inWake: true }, 0), []);
  assert.deepEqual(intent.tick({ inWake: true }, 60), []);
  assert.deepEqual(intent.tick({ inWake: true }, EDGE_DOCK_TIMING.revealDelayMs), [{ type: 'reveal' }]);
});

test('intent: always-visible mode reveals once and only lets the card go', () => {
  const intent = createEdgeDockIntent();
  assert.deepEqual(intent.setAlways(true), [{ type: 'reveal' }]);
  intent.focusCell(1);
  assert.deepEqual(intent.tick({}, 0), []);
  assert.deepEqual(intent.tick({}, EDGE_DOCK_TIMING.hideDelayMs), [{ type: 'bubble', cell: null }]);
  assert.deepEqual(intent.tick({}, 60_000), []);
  assert.equal(intent.snapshot().revealed, true);
  assert.deepEqual(intent.retract(), []);
  assert.equal(intent.snapshot().revealed, true);
});

test('bubble opens inward with its tail aimed at the cell, even when clamped', () => {
  const m = EDGE_DOCK_METRICS;
  const rail = edgeDockRailBounds({ workArea, side: 'right', offset: 0.5, cellCount: 3 });
  const bubble = edgeDockBubbleBounds({ railBounds: rail, cellIndex: 1, height: 120, workArea, side: 'right' });
  assert.equal(bubble.width, m.bubbleWidth + m.bubbleTail);
  assert.equal(bubble.x + bubble.width + m.bubbleGap, rail.x);
  const cellCenter = rail.y + m.shoulder + m.padding + m.cellHeight + m.cellGap + m.cellHeight / 2;
  assert.equal(bubble.y + bubble.height / 2, cellCenter);
  assert.equal(bubble.y + bubble.tailY, cellCenter);

  const expanded = edgeDockBubbleBounds({ railBounds: rail, cellIndex: 1, height: 240, anchorHeight: 120, workArea, side: 'right' });
  assert.deepEqual(expanded, { ...bubble, height: 240 });

  const top = edgeDockRailBounds({ workArea, side: 'left', offset: 0, cellCount: 3 });
  const tall = edgeDockBubbleBounds({ railBounds: top, cellIndex: 0, height: 600, workArea, side: 'left' });
  assert.equal(tall.x, top.x + top.width + m.bubbleGap);
  assert.equal(tall.y, workArea.y + m.screenMargin);
  assert.equal(tall.y + tall.tailY, top.y + m.shoulder + m.padding + m.cellHeight / 2);

  const fitHeight = workArea.height - 2 * m.screenMargin;
  const fitted = edgeDockBubbleBounds({ railBounds: rail, cellIndex: 1, height: fitHeight, anchorHeight: 120, workArea, side: 'right' });
  assert.equal(fitted.y, workArea.y + m.screenMargin);
  assert.equal(fitted.y + fitted.tailY, cellCenter);
});

test('rail silhouette starts and ends on the screen edge and mirrors for the left', () => {
  const right = railCommands({ width: 64, height: 300, side: 'right', shoulder: 28, radius: 20 });
  assert.deepEqual(right[0], ['M', 64, 0]);
  assert.deepEqual(right.at(-2).slice(-2), [64, 300]);
  assert.deepEqual(right.at(-1), ['Z']);
  // The open outline never strokes along the display edge.
  assert.notDeepEqual(railCommands({ width: 64, height: 300, shoulder: 28, radius: 20, open: true }).at(-1), ['Z']);
  const left = railCommands({ width: 64, height: 300, side: 'left', shoulder: 28, radius: 20 });
  assert.deepEqual(left[0], ['M', 0, 0]);
  assert.match(toSvgPath(right), /^M64 0 C/);
});

test('the handle is a tab flush with either screen edge, centred in its window', () => {
  const right = peekCommands({ width: 10, height: 88, handleWidth: 6, handleLength: 72 });
  assert.deepEqual(right[0], ['M', 10, 8]);
  assert.deepEqual(right.at(-2), ['L', 10, 80]);
  assert.deepEqual(right.at(-1), ['Z']);
  assert.notDeepEqual(peekCommands({ width: 10, height: 88, open: true }).at(-1), ['Z']);
  assert.deepEqual(peekCommands({ width: 10, height: 88, side: 'left', handleWidth: 6, handleLength: 72 })[0], ['M', 0, 8]);
  const { buffer, pixelWidth } = rasterizeMask(toPolygons(right), 10, 88);
  const alpha = (x, y) => buffer[(y * pixelWidth + x) * 4 + 3];
  assert.equal(alpha(9, 4), 0, 'the window leaves room around the resting handle');
  assert.equal(alpha(3, 44), 0);
  assert.equal(alpha(4, 8), 0, 'the corner facing the desktop is rounded');
  assert.equal(alpha(9, 9), 255, 'the screen-edge side stays square');
  assert.equal(alpha(4, 44), 255);
  const near = rasterizeMask(toPolygons(peekCommands({ width: 10, height: 88, handleWidth: 8, handleLength: 80 })), 10, 88);
  assert.equal(near.buffer[(44 * near.pixelWidth + 3) * 4 + 3], 255, 'the approached handle reaches further in');
});

test('bubble tail tip lands on tailY and stays clear of the corners', () => {
  const tip = (commands) => commands.find(([op, ...p]) => op === 'C' && p[4] === 291);
  const right = bubbleCommands({ width: 292, height: 160, side: 'right', tail: 12, tailY: 90, neck: 18, radius: 18 });
  assert.equal(tip(right)[6], 90);
  const clamped = bubbleCommands({ width: 292, height: 160, side: 'right', tail: 12, tailY: 2, neck: 18, radius: 18 });
  assert.equal(tip(clamped)[6], 36);
  const left = bubbleCommands({ width: 292, height: 160, side: 'left', tail: 12, tailY: 90, neck: 18, radius: 18 });
  assert.ok(left.some(([op, ...p]) => op === 'C' && p[4] === 1 && p[5] === 90));
});

test('mask rasterizes the silhouette with soft edges and empty outside corners', () => {
  const commands = railCommands({ width: 64, height: 200, side: 'right', shoulder: 28, radius: 20 });
  const { buffer, pixelWidth, pixelHeight } = rasterizeMask(toPolygons(commands), 64, 200, 2);
  assert.equal(pixelWidth, 128);
  assert.equal(pixelHeight, 400);
  const alpha = (x, y) => buffer[(y * pixelWidth + x) * 4 + 3];
  assert.equal(alpha(64, 200), 255);  // body
  assert.equal(alpha(2, 2), 0);       // above the top shoulder, away from the edge
  assert.equal(alpha(127, 30), 255);  // the shoulder widens into the screen edge
  // The shoulder's curved boundary is anti-aliased rather than stair-stepped.
  const row = Array.from({ length: pixelWidth }, (_, x) => alpha(x, 30));
  assert.ok(row.some((value) => value > 0 && value < 255));
});

test('Windows shape regions follow the silhouette without one rectangle per pixel', () => {
  const commands = railCommands({ width: 64, height: 200, side: 'right', shoulder: 28, radius: 20 });
  const rects = shapeRectsFromPolygons(toPolygons(commands), 64, 200);
  assert.ok(rects.length > 1);
  assert.ok(rects.length < 100);
  assert.ok(rects.every((rect) => rect.width > 0 && rect.height > 0));
  assert.ok(rects.some((rect) => rect.x > 0), 'the outer corner remains outside the native region');
  assert.ok(rects.some((rect) => rect.x + rect.width === 64), 'the region still reaches the screen edge');
});

test('dropping a dragged rail picks the nearer side and a normalized offset', () => {
  const placement = edgeDockPlacementForDrop({ workArea, pointer: { x: 100, y: 500 }, grabOffsetY: 30, cellCount: 2 });
  assert.equal(placement.side, 'left');
  assert.ok(placement.offset > 0 && placement.offset < 1);
  const back = edgeDockRailBounds({ workArea, side: placement.side, offset: placement.offset, cellCount: 2 });
  assert.ok(Math.abs(back.y - 470) <= 1);
  assert.equal(edgeDockPlacementForDrop({ workArea, pointer: { x: 1400, y: 0 }, grabOffsetY: 0, cellCount: 2 }).offset, 0);
});

test('intent: a brief touch of the edge does not reveal; a dwell does', () => {
  const intent = createEdgeDockIntent();
  assert.deepEqual(intent.tick({ inTrigger: true }, 0), []);
  assert.deepEqual(intent.tick({}, 50), []);
  assert.deepEqual(intent.tick({ inTrigger: true }, 100), []);
  assert.deepEqual(intent.tick({ inTrigger: true }, 100 + EDGE_DOCK_TIMING.revealDelayMs), [{ type: 'reveal' }]);
});

test('intent: hovering a cell opens its card after a delay, then switches instantly', () => {
  const intent = createEdgeDockIntent();
  intent.reveal();
  assert.deepEqual(intent.tick({ inRail: true, cellIndex: 0 }, 0), []);
  assert.deepEqual(intent.tick({ inRail: true, cellIndex: 0 }, EDGE_DOCK_TIMING.bubbleDelayMs), [{ type: 'bubble', cell: 0 }]);
  assert.deepEqual(intent.tick({ inRail: true, cellIndex: 1 }, EDGE_DOCK_TIMING.bubbleDelayMs + 10), [{ type: 'bubble', cell: 1 }]);
  // Moving into the card keeps it open.
  assert.deepEqual(intent.tick({ inBubble: true }, 1000), []);
});

test('intent: leaving retracts after the grace period unless pinned', () => {
  const intent = createEdgeDockIntent();
  intent.reveal();
  intent.tick({ inRail: true, cellIndex: 0 }, 0);
  intent.tick({ inRail: true, cellIndex: 0 }, EDGE_DOCK_TIMING.bubbleDelayMs);
  assert.deepEqual(intent.tick({}, 200), []);
  assert.deepEqual(intent.tick({ inCorridor: true }, 300), []);
  assert.deepEqual(intent.tick({}, 400), []);
  assert.deepEqual(
    intent.tick({}, 400 + EDGE_DOCK_TIMING.hideDelayMs),
    [{ type: 'bubble', cell: null }, { type: 'retract' }]
  );

  const pinned = createEdgeDockIntent();
  pinned.reveal({ pinned: true });
  pinned.focusCell(0);
  assert.deepEqual(pinned.tick({}, 0), []);
  // The pin keeps the rail but lets the card go once the pointer has left.
  assert.deepEqual(pinned.tick({}, EDGE_DOCK_TIMING.hideDelayMs), [{ type: 'bubble', cell: null }]);
  assert.equal(pinned.snapshot().revealed, true);
  assert.deepEqual(pinned.togglePin(), []);
  assert.deepEqual(pinned.tick({}, 5000), []);
  assert.deepEqual(pinned.tick({}, 5000 + EDGE_DOCK_TIMING.hideDelayMs), [{ type: 'retract' }]);
});

test('intent: a drag never retracts and a shrinking cell list closes a stale card', () => {
  const intent = createEdgeDockIntent();
  intent.reveal();
  intent.focusCell(2);
  assert.deepEqual(intent.tick({ dragging: true }, 0), []);
  assert.deepEqual(intent.tick({ dragging: true }, 10_000), []);
  assert.deepEqual(intent.clampCell(2), [{ type: 'bubble', cell: null }]);
});

function provider(id, overrides = {}) {
  return {
    provider: id,
    status: 'ok',
    stale: false,
    windows: [
      { kind: 'session', label: '', remainingPercent: 40, resetsAt: '2026-09-17T12:00:00.000Z' },
      { kind: 'weekly', label: 'Weekly', remainingPercent: 70 }
    ],
    ...overrides
  };
}

test('edge dock keeps anonymous Muse accounts from every synced device', () => {
  const museRow = (remainingPercent, updatedAt, overrides = {}) => provider('muse', {
    accountKey: '',
    updatedAt,
    windows: [{ kind: 'session', label: 'Session', remainingPercent, resetsAt: '2026-09-17T12:00:00.000Z' }],
    ...overrides
  });
  // Local raw row (41%) differs from its aggregate copy (40%) so the surviving
  // subscription account proves the local copy won without being duplicated.
  const devices = [
    { deviceId: 'device-a', limits: { providers: [museRow(41, '2026-08-31T10:00:00.000Z')] } },
    { deviceId: 'device-b', limits: { providers: [museRow(70, '2026-08-31T10:02:00.000Z')] } }
  ];
  const aggregate = aggregateLimits([
    { deviceId: 'device-a', limits: { providers: [museRow(40, '2026-08-31T10:00:00.000Z')] } },
    devices[1]
  ], 0, Date.parse('2026-08-31T10:03:00.000Z'));
  const stats = { devices, limits: aggregate };
  const [cell] = buildEdgeDockCells(stats, {
    items: [{ type: 'limit', provider: 'muse' }],
    localDeviceId: 'device-a'
  });

  // The drawn card reads the raw aggregate: both devices display.
  assert.equal(cell.accountCount, 2);
  assert.deepEqual(cell.accounts.map((account) => account.record.sourceDeviceId), ['device-a', 'device-b']);
  // The subscription universe dedupes local + aggregate per device: exactly
  // A and B, local first, no local duplicate.
  assert.deepEqual(cell.subscriptionAccounts.map((account) => account.sourceDeviceId), ['device-a', 'device-b']);
  assert.equal(cell.subscriptionAccounts[0].windows[0].remainingPercent, 41);
  assert.equal(devices[0].limits.providers[0].sourceDeviceId, undefined, 'stats are not mutated');

  const anonymous = { provider: 'muse', binding: { accountKey: '', accountEmail: '', profileName: '' } };
  assert.equal(matchProviderAccount(anonymous, cell.subscriptionAccounts), null);
  assert.equal(needsRebinding(anonymous, cell.subscriptionAccounts), true);
});

test('automatic items follow the limits order and enabled set, capped at the default count', () => {
  const stats = {
    periods: { today: { totalTokens: 1200, costUsd: 2.5, clients: { codex: 200, claude: 1000 }, clientCosts: { claude: 2 } } },
    limits: { providers: ['claude', 'codex', 'cursor', 'grok', 'kimi', 'zai'].map((id) => provider(id)) }
  };
  const cells = buildEdgeDockCells(stats, { limitProviders: 'codex,claude', limitProviderOrder: 'codex,claude,cursor' });
  assert.equal(edgeDockCellSignature(cells), 'codex,claude');
  assert.equal(cells[0].remainingPercent, 40);
  assert.equal(cells[0].windowKind, 'session');
  const all = buildEdgeDockCells(stats, {});
  assert.equal(all.length, DEFAULT_LIMIT_COUNT);
  assert.equal(edgeDockCellSignature(buildEdgeDockCells(stats, { limitsEnabled: false })), '');
});

test('the rail headline reports the pool that gates the account, not just the session', () => {
  const exhausted = provider('codex', {
    windows: [
      { kind: 'session', label: '', remainingPercent: 100 },
      { kind: 'weekly', label: 'Weekly', remainingPercent: 0 }
    ]
  });
  const stats = { limits: { providers: [exhausted] } };
  const cells = buildEdgeDockCells(stats, { limitProviders: 'codex' });
  // A full session bar beside an empty weekly pool is still a blocked account:
  // the rail must say so, the way the tray's worst-window headline does.
  assert.equal(cells[0].remainingPercent, 0);
  assert.equal(cells[0].windowKind, 'weekly');
  assert.equal(cells[0].severityPercent, 0);

  const drained = provider('codex', {
    windows: [
      { kind: 'session', label: '', remainingPercent: 90 },
      { kind: 'weekly', label: 'Weekly', remainingPercent: 30 }
    ]
  });
  const cells2 = buildEdgeDockCells({ limits: { providers: [drained] } }, { limitProviders: 'codex' });
  // A partially-used weekly pool does not gate the account, so the rail keeps
  // reading the primary session window; only an empty pool overrides it.
  assert.equal(cells2[0].remainingPercent, 90);
  assert.equal(cells2[0].windowKind, 'session');
  // ...but the warn colour follows the tightest window, so an almost-gated
  // account still flags before its headline flips to 0%.
  assert.equal(cells2[0].severityPercent, 30);

  const drainedMonthly = provider('codex', {
    windows: [
      { kind: 'session', label: '', remainingPercent: 80 },
      { kind: 'billing', label: 'Monthly', remainingPercent: 0 }
    ]
  });
  const cells3 = buildEdgeDockCells({ limits: { providers: [drainedMonthly] } }, { limitProviders: 'codex' });
  assert.equal(cells3[0].remainingPercent, 0);
  assert.equal(cells3[0].windowKind, 'billing');

  // A spent money figure is not a spent quota: balances can bill past zero or
  // share funding with a top-up pool, so credits windows never exhaust the
  // headline even when their meter reads 0%.
  const brokeBalance = provider('codex', {
    windows: [
      { kind: 'session', label: '', remainingPercent: 80 },
      { kind: 'billing', metric: 'credits', label: 'Balance', remainingPercent: 0, showMeter: true }
    ]
  });
  const cells4 = buildEdgeDockCells({ limits: { providers: [brokeBalance] } }, { limitProviders: 'codex' });
  assert.equal(cells4[0].remainingPercent, 80);
  assert.equal(cells4[0].windowKind, 'session');
  // The warn colour still follows the tightest pool, money included.
  assert.equal(cells4[0].severityPercent, 0);

  // A scoped or model-specific pool is not the account gate: Claude's Fable
  // weekly at 0% leaves every other Claude model usable, so the canonical
  // weekly stays the headline. The tightest-pool severity still sees it.
  const scopedOut = provider('claude', {
    windows: [
      { kind: 'weekly', label: 'Weekly', remainingPercent: 80 },
      { kind: 'weekly', label: 'Fable', remainingPercent: 0 }
    ]
  });
  const cells5 = buildEdgeDockCells({ limits: { providers: [scopedOut] } }, { limitProviders: 'claude' });
  assert.equal(cells5[0].remainingPercent, 80);
  assert.equal(cells5[0].windowKind, 'weekly');
  assert.equal(cells5[0].severityPercent, 0);

  // The same scoped pool is still not a gate when it has no aggregate sibling:
  // preferredWindow() returns a lone window without checking its label, so
  // gatingWindow() re-checks canonical labels for the single-window case.
  const fableOnly = provider('claude', {
    windows: [
      { kind: 'session', label: '', remainingPercent: 80 },
      { kind: 'weekly', label: 'Fable', remainingPercent: 0 }
    ]
  });
  const cells5b = buildEdgeDockCells({ limits: { providers: [fableOnly] } }, { limitProviders: 'claude' });
  assert.equal(cells5b[0].remainingPercent, 80);
  assert.equal(cells5b[0].windowKind, 'session');

  // Provider-declared additional pools never gate either: Factory's Core
  // Monthly carries additional: true, so a drained Core pool beside a live
  // aggregate Monthly leaves the headline at the aggregate's figure.
  const factoryAdditional = provider('factory', {
    windows: [
      { kind: 'billing', label: 'Monthly', remainingPercent: 50 },
      { kind: 'billing', label: 'Core Monthly', remainingPercent: 0, additional: true }
    ]
  });
  const cells5c = buildEdgeDockCells({ limits: { providers: [factoryAdditional] } }, { limitProviders: 'factory' });
  assert.equal(cells5c[0].remainingPercent, 50);
  assert.equal(cells5c[0].severityPercent, 0);

  // Several same-kind pools with no canonical sibling can also hide a scoped
  // 0%: per-model pools (Antigravity's Gemini/Claude weeklies) have no
  // aggregate, and the tightest one must not be read as the account gate.
  const modelPools = provider('antigravity', {
    windows: [
      { kind: 'session', label: 'Gemini', remainingPercent: 80 },
      { kind: 'weekly', label: 'Gemini Pro', remainingPercent: 72 },
      { kind: 'weekly', label: 'Gemini Flash', remainingPercent: 0 },
      { kind: 'weekly', label: 'Claude', remainingPercent: 35 }
    ]
  });
  const cells5d = buildEdgeDockCells({ limits: { providers: [modelPools] } }, { limitProviders: 'antigravity' });
  assert.equal(cells5d[0].remainingPercent, 80);
  assert.equal(cells5d[0].severityPercent, 0);

  // Codex additional pools are invisible to the headline entirely, but the
  // warn colour still sees a drained one — the same contract Factory's
  // additional pools get.
  const codexAdditional = provider('codex', {
    windows: [
      { kind: 'weekly', label: 'Weekly', remainingPercent: 70 },
      { kind: 'weekly', label: 'GPT reserve', remainingPercent: 0, additional: true }
    ]
  });
  const cells5e = buildEdgeDockCells({ limits: { providers: [codexAdditional] } }, { limitProviders: 'codex' });
  assert.equal(cells5e[0].remainingPercent, 70);
  assert.equal(cells5e[0].severityPercent, 0);

  // A hub older than the spend metric strips it but keeps the window, so the
  // same money figure arrives unlabeled. It must still not read as an
  // exhausted quota — identity, not the metric flag, is what excludes it.
  const legacySpend = provider('codex', {
    windows: [
      { kind: 'session', label: '', remainingPercent: 80 },
      { kind: 'billing', label: 'Usage credits', usedPercent: 100 }
    ]
  });
  const cells6 = buildEdgeDockCells({ limits: { providers: [legacySpend] } }, { limitProviders: 'codex' });
  assert.equal(cells6[0].remainingPercent, 80);
  assert.equal(cells6[0].windowKind, 'session');
});

test('a money-only account prints its balance on the rail without inventing a percentage', () => {
  // A Sub2API or custom third-party account reports a balance and no quota total,
  // so its credits window ships showMeter: false and the compact selection finds
  // no pool. That left the rail cell an error printing `--` while the card, the
  // tray and the Limits page all showed the balance.
  //
  // The money is the answer, so the cell prints it. The percentage is not: the
  // meters exclude this window precisely because there is no denominator, which
  // is what Claude's own collector says where it emits the window. Inferring one
  // here would give the rail a figure no other surface agrees with, so the
  // headline carries the window and no remaining.
  const sub2api = provider('thirdparty', {
    planLabel: 'Account',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 12.5, showMeter: false }],
    balance: { amount: 12.5, currency: 'USD', monthSpend: 2.5 }
  });
  const [cell] = buildEdgeDockCells({ limits: { providers: [sub2api] } }, { limitProviders: 'thirdparty' });
  assert.equal(cell.status, 'ok');
  assert.equal(cell.windowKind, 'billing');
  assert.deepEqual(cell.credits, { amount: 12.5, currency: 'USD' });
  assert.equal(cell.remainingPercent, null);
  assert.equal(cell.severityPercent, null);

  // Claude's prepaid credits are the same shape and the case that matters most:
  // an independently expiring tranche must not read as a percentage that only
  // this one surface derived.
  const claude = provider('claude', {
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 30, currency: 'CREDITS', showMeter: false }],
    balance: { amount: 30, currency: 'CREDITS' }
  });
  const [credits] = buildEdgeDockCells({ limits: { providers: [claude] } }, { limitProviders: 'claude' });
  assert.equal(credits.status, 'ok');
  assert.deepEqual(credits.credits, { amount: 30, currency: 'CREDITS' });
  assert.equal(credits.remainingPercent, null);

  // A metered credits window keeps the reading it already had: OpenRouter derives
  // a real percentage from an explicit total, and that path is untouched.
  const metered = provider('openrouter', {
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 12.5, limit: 25, usedPercent: 50, showMeter: true }],
    balance: { amount: 12.5, currency: 'USD' }
  });
  const [pct] = buildEdgeDockCells({ limits: { providers: [metered] } }, { limitProviders: 'openrouter' });
  assert.equal(pct.remainingPercent, 50);
  assert.deepEqual(pct.credits, { amount: 12.5, currency: 'USD' });

  // Unlimited is the other money answer, and it has no amount to print.
  const unlimited = provider('thirdparty', {
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', detail: 'Unlimited', showMeter: false }],
    balance: { amount: null, currency: 'USD' }
  });
  const [blank] = buildEdgeDockCells({ limits: { providers: [unlimited] } }, { limitProviders: 'thirdparty' });
  assert.equal(blank.credits, null);
  assert.equal(blank.remainingPercent, null);

  // A real quota pool always wins, in one account or across two: a money-only
  // row cannot take the headline from a metered one, because it has no figure to
  // lose the race on.
  const mixed = provider('thirdparty', {
    windows: [
      { kind: 'billing', metric: 'credits', label: 'Balance', remaining: 12.5, showMeter: false },
      { kind: 'weekly', label: 'Weekly', remainingPercent: 40 }
    ],
    balance: { amount: 12.5, currency: 'USD' }
  });
  const [quota] = buildEdgeDockCells({ limits: { providers: [mixed] } }, { limitProviders: 'thirdparty' });
  assert.equal(quota.windowKind, 'weekly');
  assert.equal(quota.remainingPercent, 40);
  assert.equal(quota.credits, null);

  const twoAccounts = provider('thirdparty', {
    accountKey: 'sha256:money',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 12.5, showMeter: false }],
    balance: { amount: 12.5, currency: 'USD' }
  });
  const [paired] = buildEdgeDockCells(
    { limits: { providers: [twoAccounts, provider('thirdparty', { accountKey: 'sha256:quota', windows: [{ kind: 'weekly', label: 'Weekly', remainingPercent: 65 }] })] } },
    { limitProviders: 'thirdparty' }
  );
  assert.equal(paired.windowKind, 'weekly');
  assert.equal(paired.remainingPercent, 65);

  // An account that failed to answer keeps its error cell; the fallback reads the
  // collector's status, not just the presence of a window.
  const failed = provider('thirdparty', {
    status: 'unauthorized',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 12.5, showMeter: false }],
    balance: { amount: 12.5, currency: 'USD' }
  });
  const [error] = buildEdgeDockCells({ limits: { providers: [failed] } }, { limitProviders: 'thirdparty' });
  assert.equal(error.status, 'error');
  assert.equal(error.credits, null);
  assert.equal(error.remainingPercent, null);
});

test('two balance-only accounts leave the one closest to empty on the rail', () => {
  // One cell per provider, so a money-only pair still needs a single headline.
  // The app's account rule is "the lowest"; for a balance the lowest reading is
  // the least money left, so the account closest to empty wins and the order the
  // collector returned them in does not decide it.
  const money = (name, accountKey, amount, currency = 'USD') => provider('thirdparty', {
    accountKey,
    accountName: name,
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: amount, currency, showMeter: false }],
    balance: { amount, currency }
  });
  const build = (records) => buildEdgeDockCells({ limits: { providers: records } }, { limitProviders: 'thirdparty' })[0];
  assert.equal(build([money('rich', 'sha256:r', 21.53), money('poor', 'sha256:p', 0.18)]).credits.amount, 0.18);
  assert.equal(build([money('poor', 'sha256:p', 0.18), money('rich', 'sha256:r', 21.53)]).credits.amount, 0.18);

  // Balances in different units share no scale, and no exchange rate reaches this
  // projection, so those keep the collector's order rather than comparing figures
  // that mean different things.
  assert.equal(build([
    money('usd', 'sha256:u', 5),
    money('points', 'sha256:c', 900, 'CREDITS')
  ]).credits.amount, 5);

  // Money still never outranks a metered pool.
  const quota = provider('thirdparty', {
    accountKey: 'sha256:q',
    windows: [{ kind: 'weekly', label: 'Weekly', remainingPercent: 80 }],
    balance: { amount: 999, currency: 'USD' }
  });
  const [mixed] = buildEdgeDockCells({ limits: { providers: [money('poor', 'sha256:p', 0.18), quota] } }, { limitProviders: 'thirdparty' });
  assert.equal(mixed.windowKind, 'weekly');
  assert.equal(mixed.credits, null);
});

test('active Codex credits-only account stays the rail headline in active account mode', () => {
  const activeCredits = provider('codex', {
    accountKey: 'sha256:active',
    accountEmail: 'cbp@example.com',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Credits', remaining: 320.5, currency: 'CREDITS', showMeter: false }]
  });
  const managedQuota = provider('codex', {
    accountKey: 'sha256:managed',
    accountEmail: 'plus@example.com',
    sourceDetail: 'managed',
    windows: [{ kind: 'session', label: 'Session', remainingPercent: 80 }]
  });
  const [wallet] = activeCredits.windows;
  const cellFor = (window, { hiddenItems, accountMode = 'active', sibling = managedQuota } = {}) => {
    const active = { ...activeCredits, windows: [window] };
    return buildEdgeDockCells({ limits: { providers: [active, sibling] } }, {
      items: normalizeEdgeDockItems([{ type: 'limit', provider: 'codex', accountMode }]),
      limitProviderHiddenItems: hiddenItems
    })[0];
  };
  const funded = cellFor(wallet);
  assert.equal(funded.status, 'ok');
  assert.equal(funded.remainingPercent, null);
  assert.deepEqual(funded.credits, { amount: 320.5, currency: 'CREDITS' });

  const unlimitedWindow = { ...wallet, remaining: null, detail: 'Unlimited' };
  const unlimited = cellFor(unlimitedWindow);
  assert.equal(unlimited.creditsUnlimited, true);
  assert.equal(unlimited.remainingPercent, null);

  const lowest = cellFor(unlimitedWindow, {
    accountMode: 'lowest',
    sibling: { ...managedQuota, windows: [{ ...wallet, remaining: 13 }] }
  });
  assert.deepEqual(lowest.credits, { amount: 13, currency: 'CREDITS' });

  const zeroWindow = { ...wallet, remaining: 0 };
  const zero = cellFor(zeroWindow);
  assert.equal(zero.remainingPercent, null);
  assert.deepEqual(zero.credits, { amount: 0, currency: 'CREDITS' });

  for (const fallback of [
    cellFor(wallet, { hiddenItems: { codex: ['credits'] } }),
    cellFor(unlimitedWindow, { hiddenItems: { codex: ['credits'] } }),
    cellFor(zeroWindow, { hiddenItems: { codex: ['credits'] } })
  ]) {
    assert.equal(fallback.remainingPercent, 80);
    assert.equal(fallback.credits, null);
  }
});

test('a pinned rail window ignores automatic exhaustion and keeps its identity across refreshes', () => {
  const session = { kind: 'session', label: 'Session', remainingPercent: 85 };
  const weekly = { kind: 'weekly', label: 'Weekly', remainingPercent: 0 };
  const scoped = { kind: 'session', label: 'Fable', remainingPercent: 35 };
  const record = provider('claude', { windows: [session, weekly, scoped] });
  const key = limitWindowKey(session);
  const items = normalizeEdgeDockItems([{ type: 'limit', provider: 'claude', windowKey: key }]);
  const build = (windows) => buildEdgeDockCells({ limits: { providers: [provider('claude', { windows })] } }, { items })[0];
  const pinned = build(record.windows);
  assert.equal(pinned.remainingPercent, 85);
  assert.equal(pinned.windowKind, 'session');
  assert.equal(pinned.severityPercent, 85);
  assert.equal(build([scoped, weekly, { ...session, remainingPercent: 72 }]).remainingPercent, 72);
  assert.equal(build([scoped, weekly]).remainingPercent, null);
  assert.equal(build([scoped, weekly]).status, 'error');
});

test('an Antigravity group pin uses only that group across visible accounts', () => {
  const geminiSession = { kind: 'session', label: 'Gemini 5-hour', remainingPercent: 85 };
  const geminiWeekly = { kind: 'weekly', label: 'Gemini weekly', remainingPercent: 55 };
  const claudeSession = { kind: 'session', label: 'Claude/GPT 5-hour', remainingPercent: 0 };
  const main = provider('antigravity', { accountKey: 'main', windows: [geminiSession, geminiWeekly, claudeSession] });
  const other = provider('antigravity', { accountKey: 'other', windows: [
    { ...geminiSession, remainingPercent: 70 },
    { ...geminiWeekly, remainingPercent: 60 }
  ] });
  const unrelated = provider('antigravity', { accountKey: 'unrelated', windows: [claudeSession] });
  const stats = { limits: { providers: [main, other, unrelated] } };
  const build = (options) => buildEdgeDockCells(stats, { items: normalizeEdgeDockItems([
    { type: 'limit', provider: 'antigravity', ...options }
  ]) })[0];
  const windowKey = JSON.stringify(['group', 'Gemini']);

  assert.equal(build({}).remainingPercent, 0);
  assert.equal(build({ windowKey }).remainingPercent, 70);
  const pinned = build({ windowKey, hiddenAccounts: ['other'] });
  assert.equal(pinned.remainingPercent, 85);
  assert.equal(pinned.severityPercent, 55);
  assert.equal(pinned.windowKind, 'session');
  assert.deepEqual(pinned.accounts[0].record, main);
  assert.equal(build({ windowKey: limitWindowKey(geminiWeekly) }).remainingPercent, 55);

  main.windows = [geminiSession, { ...geminiWeekly, remainingPercent: 5 }, claudeSession];
  const lowWeekly = build({ windowKey });
  assert.equal(lowWeekly.remainingPercent, 70);
  assert.equal(lowWeekly.severityPercent, 5);

  main.windows = [geminiSession, { ...geminiWeekly, remainingPercent: 0 }, claudeSession];
  const exhausted = build({ windowKey });
  assert.equal(exhausted.remainingPercent, 0);
  assert.equal(exhausted.windowKind, 'weekly');

  main.windows = [claudeSession];
  other.stale = true;
  assert.equal(build({ windowKey }).remainingPercent, null);
  assert.equal(normalizeEdgeDockItems([{ type: 'limit', provider: 'claude', windowKey }])[0].windowKey, '');
});

test('backend identity separates same-label windows and survives label changes', () => {
  const first = { kind: 'session', label: 'Some quota', limitId: 'feature-a', windowMinutes: 300, additional: true, remainingPercent: 30 };
  const second = { ...first, limitId: 'feature-b', remainingPercent: 70 };
  const secondary = { ...second, windowMinutes: 600, remainingPercent: 55 };
  const items = normalizeEdgeDockItems([{ type: 'limit', provider: 'codex', windowKey: limitWindowKey(second) }]);
  assert.notEqual(limitWindowKey(first), limitWindowKey(second));
  assert.notEqual(limitWindowKey(second), limitWindowKey(secondary));
  assert.equal(items[0].windowKey, limitWindowKey(second));
  const renamed = { ...second, label: 'New display name' };
  assert.equal(limitWindowKey(second), limitWindowKey(renamed));
  const [cell] = buildEdgeDockCells({ limits: { providers: [provider('codex', { windows: [secondary, renamed, first] })] } }, { items });
  assert.equal(cell.remainingPercent, 70);
  assert.equal(cell.accounts[0].headlineWindow.label, 'New display name');

  // A saved pre-identity pin is safe only when its structural match is unique.
  const legacyItems = [{ ...items[0], windowKey: JSON.stringify(['session', 'Some quota', '', true]) }];
  const build = (windows) => buildEdgeDockCells({ limits: { providers: [provider('codex', { windows })] } }, { items: legacyItems })[0];
  assert.equal(build([second]).remainingPercent, 70);
  assert.equal(build([first, second]).remainingPercent, null);
});

test('turning off Codex additional limits suspends a pinned window until re-enabled', () => {
  const additional = { kind: 'session', label: 'Some quota', limitId: 'feature-a', windowMinutes: 300, additional: true, remainingPercent: 30 };
  const canonical = { kind: 'session', label: 'Session', remainingPercent: 90 };
  const stats = { limits: { providers: [provider('codex', { windows: [canonical, additional] })] } };
  const items = normalizeEdgeDockItems([{ type: 'limit', provider: 'codex', windowKey: limitWindowKey(additional) }]);
  const build = (showCodexAdditionalLimits) => buildEdgeDockCells(stats, { items, showCodexAdditionalLimits })[0];
  assert.equal(build(true).remainingPercent, 30);
  assert.equal(build(false).remainingPercent, null);
  assert.equal(build(false).severityPercent, null);
  assert.equal(build(false).accounts[0].headlineWindow, null);
  assert.equal(build(true).remainingPercent, 30);
  const automatic = buildEdgeDockCells(stats, { showCodexAdditionalLimits: false })[0];
  assert.equal(automatic.remainingPercent, 90);
});

test('explicit items keep their order, their empty providers, and add usage readouts', () => {
  const stats = {
    periods: {
      today: { totalTokens: 1200, costUsd: 2.5, clients: { codex: 200, claude: 1000, droid: 50 }, clientCosts: { claude: 2, codex: 0.5 } },
      month: { totalTokens: 9000, costUsd: 30, clients: { claude: 9000 }, clientCosts: { claude: 30 } }
    },
    limits: { providers: [provider('claude'), provider('factory')] }
  };
  const items = normalizeEdgeDockItems([
    { type: 'stat', metric: 'monthCost' },
    { type: 'limit', provider: 'codex' },
    { type: 'limit', provider: 'factory', showUsage: true },
    { type: 'limit', provider: 'claude', showUsage: false },
    { type: 'stat', metric: 'bogus' },
    { type: 'limit', provider: 'claude' }
  ]);
  assert.equal(items.length, 4);
  const cells = buildEdgeDockCells(stats, { items });
  // A legacy tokens/cost metric folds into its period.
  assert.deepEqual(cells.map((cell) => cell.id), ['stat:month', 'codex', 'factory', 'claude']);
  const [month, codex, factory, claude] = cells;
  assert.equal(month.kind, 'stat');
  assert.equal(month.available, true);
  assert.equal(month.totalTokens, 9000);
  assert.equal(month.costUsd, 30);
  assert.deepEqual(month.clients.map((client) => client.client), ['claude']);
  // A chosen provider with nothing to report still holds its slot.
  assert.equal(codex.remainingPercent, null);
  assert.equal(codex.status, 'error');
  // Tokens are attributed through the catalog's client→provider mapping.
  assert.deepEqual(factory.usage.today, { tokens: 50, costUsd: 0 });
  assert.equal(claude.usage, null);
});

test('period cells carry model rows without dropping unattributed usage', () => {
  const stats = {
    periods: {
      today: {
        totalTokens: 100,
        costUsd: 1,
        clients: { codex: 100 },
        models: { 'gpt-5': 60, 'claude-sonnet-4': 20 },
        modelCosts: { 'gpt-5': 0.6, 'claude-sonnet-4': 0.2 }
      }
    },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: 'today' }] });
  assert.deepEqual(cell.models, [
    { model: 'gpt-5', tokens: 60, costUsd: 0.6, unattributed: false },
    { model: 'claude-sonnet-4', tokens: 20, costUsd: 0.2, unattributed: false },
    { model: '__unattributed', tokens: 20, costUsd: 0.2, unattributed: true }
  ]);
  assert.deepEqual(cell.clients, [
    { client: 'codex', tokens: 100, costUsd: 0, unattributed: false }
  ]);
});

test('period cells keep rows beyond the six-row card viewport', () => {
  const clients = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`tool-${index + 1}`, index + 1]));
  const models = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`model-${index + 1}`, index + 1]));
  const stats = {
    periods: { today: { totalTokens: 36, costUsd: 0, clients, models } },
    limits: { providers: [] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: 'today' }] });
  assert.deepEqual(cell.clients.map((row) => row.client), [
    'tool-8', 'tool-7', 'tool-6', 'tool-5', 'tool-4', 'tool-3', 'tool-2', 'tool-1'
  ]);
  assert.deepEqual(cell.models.map((row) => row.model), [
    'model-8', 'model-7', 'model-6', 'model-5', 'model-4', 'model-3', 'model-2', 'model-1'
  ]);
});

test('period and Fleet cards use the shared accessible view switch', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const switcher = dock.slice(dock.indexOf('function cardViewSwitcher('), dock.indexOf('function statCard('));
  const card = dock.slice(dock.indexOf('function statCard('), dock.indexOf('function sessionsCard('));
  assert.match(card, /cardViewSwitcher\('breakdownMode',[^\n]+\n\s+\['tools',[^\n]+\n\s+\['models',/);
  assert.match(card, /cardViewSwitcher\('fleetLayout',[^\n]+\n\s+\['compact',[^\n]+\n\s+\['detailed',/);
  assert.match(switcher, /option\.setAttribute\('aria-pressed', String\(active\)\)/);
  // The card is rebuilt on every repaint, so a click-only listener loses the
  // activation when a rebuild lands between press and release. The switch goes
  // through the shared press-activation helper instead.
  assert.match(switcher, /activateOnPress\(option, \(\) => \{/);
  assert.doesNotMatch(switcher, /option\.addEventListener\('click'/);
  assert.match(switcher, /state\[stateKey\] = value;\s+renderBubble\(state\.payload\);/);
  assert.match(card, /modelVendorFor\(model\.model\) \|\| 'token-monitor'/);
  assert.match(card, /t\('dashboard\.tooltip\.unclassified'\)/);
  assert.doesNotMatch(card, /edgeDock\.more(?:Models|Clients)/);
  const bubble = dock.slice(dock.indexOf('function clampBreakdownList('), dock.indexOf('// ---- Wiring'));
  assert.match(bubble, /rows\[BREAKDOWN_VISIBLE_ROWS - 1\]\.getBoundingClientRect\(\)/);
  assert.match(bubble, /list\.style\.maxHeight = `\$\{height\}px`/);
  assert.match(bubble, /stagingLayer\.replaceChildren\(card\);\s+fitCardTotal\(card\);\s+clampBreakdownList\(card\);/);
});

test('provider cards list the newest sessions of their own clients this month', (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-09-17T12:00:00Z'));
  const session = (client, id, lastUsedAt, extra = {}) => ({ client, sessionId: id, lastUsedAt, totalTokens: 10, models: { 'gpt-5': 10 }, ...extra });
  const stats = {
    periods: {
      month: {
        sessions: {
          'codex:a': session('codex', 'a', '2026-09-10T00:00:00Z'),
          'codex:b': session('codex', 'b', '2026-09-16T00:00:00Z', { projectLabel: 'token-monitor' }),
          'claude:c': session('claude', 'c', '2026-09-17T00:00:00Z', { models: { 'claude-opus-5-5': 8, 'swe-2': 2 } }),
          'codex:r': session('codex', 'r', '2026-09-17T01:00:00Z', { sessionKind: 'background-review' }),
          'codex:d': session('codex', 'd', '2026-09-15T00:00:00Z'),
          'codex:e': session('codex', 'e', '2026-09-01T00:00:00Z')
        }
      },
      today: { sessions: { 'codex:t': session('codex', 't', '2026-09-17T02:00:00Z', { title: 'Fix dock' }) } }
    },
    limits: { providers: [provider('codex')] }
  };
  const [codex] = buildEdgeDockCells(stats, {});
  assert.deepEqual(codex.sessions.map((entry) => entry.sessionId), ['t', 'b', 'd']);
  assert.equal(codex.sessions[0].title, 'Fix dock');
  assert.equal(codex.sessions[1].projectLabel, 'token-monitor');
  // The whole model map rides the row: the card labels it with the Sessions
  // list's own sessionModelLabel(), which a flattened top-model string could
  // never reproduce ("N models" for a multi-model session).
  assert.deepEqual(codex.sessions[1].models, { 'gpt-5': 10 });
  const [claude] = buildEdgeDockCells({ ...stats, limits: { providers: [provider('claude')] } }, {});
  assert.deepEqual(claude.sessions[0].models, { 'claude-opus-5-5': 8, 'swe-2': 2 });
  // The rows are the rail's activity reading as well as this card's list, so hiding
  // the list is a choice the cell carries rather than one it applies: the rows stay.
  const [hidden] = buildEdgeDockCells(stats, { items: [{ type: 'limit', provider: 'codex', showSessions: false }] });
  assert.equal(hidden.showSessions, false);
  assert.deepEqual(hidden.sessions.map((entry) => entry.sessionId), ['t', 'b', 'd']);
});

// The card's list and the rail's spinning arc read the same rows, so a switch
// labelled "Show recent sessions in card" is a choice about the card. Emptying the
// cell instead made it an off switch for the mark - a reading the label never
// mentions, and one the card was never asked about.
test('hiding a card\'s session list leaves the rail its running mark', () => {
  const live = { client: 'codex', sessionId: 'live', lastUsedAt: new Date().toISOString(), totalTokens: 10, models: { 'gpt-5': 10 } };
  const stats = {
    periods: {
      month: { sessions: { 'codex:live': live } },
      today: { sessions: { 'codex:live': live } }
    },
    limits: { providers: [provider('codex')] }
  };
  const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'limit', provider: 'codex', showSessions: false }] });

  assert.equal(cell.showSessions, false);
  // The mark is what the rail paints from, and these rows are also what arms the
  // rail's own repaint clock (dock.js's `cellReadsSessions`), so both have to
  // survive the card's list being switched off.
  assert.equal(edgeDockPresentation.runningSessionSummary(cell.sessions).count, 1);
  // And the switch lands on the card alone: the rows stay on the cell, and the
  // list is simply not drawn.
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const card = dock.slice(dock.indexOf('function providerCard('), dock.indexOf('function appendLiveRate('));
  assert.match(card, /const sessions = cell\.showSessions === false \? null : sessionsNode\(cell\.sessions\);/);
});

test('the live Codex account is marked from this device only', () => {
  const records = [
    provider('codex', { accountKey: 'sha256:a', sourceDetail: 'managed' }),
    provider('codex', { accountKey: 'sha256:b' })
  ];
  const stats = {
    limits: { providers: records },
    devices: [
      { deviceId: 'here', limits: { providers: [provider('codex', { accountKey: 'sha256:b' })] } },
      { deviceId: 'there', limits: { providers: [provider('codex', { accountKey: 'sha256:a' })] } }
    ]
  };
  const [codex] = buildEdgeDockCells(stats, { localDeviceId: 'here' });
  assert.deepEqual(codex.accounts.map((account) => account.active), [false, true]);
  assert.equal(codex.remainingPercent, 40, 'the current account supplies the default rail value');
});

test('Codex rail defaults to the current account and can opt into lowest remaining', () => {
  const records = [
    provider('codex', {
      accountKey: 'sha256:a',
      accountEmail: 'a@example.com',
      windows: [{ kind: 'session', remainingPercent: 5 }]
    }),
    provider('codex', {
      accountKey: 'sha256:b',
      accountEmail: 'b@example.com',
      windows: [{ kind: 'session', remainingPercent: 70 }]
    })
  ];
  const stats = {
    limits: { providers: records },
    devices: [{ deviceId: 'here', limits: { providers: [records[1]] } }]
  };
  const [current] = buildEdgeDockCells(stats, { localDeviceId: 'here' });
  assert.equal(current.remainingPercent, 70);

  const [lowest] = buildEdgeDockCells(stats, {
    localDeviceId: 'here',
    items: [{ type: 'limit', provider: 'codex', accountMode: 'lowest' }]
  });
  assert.equal(lowest.remainingPercent, 5);
});

test('an optimistic Codex account selection moves the active rail value before refreshed stats arrive', () => {
  const records = [
    provider('codex', { accountKey: 'sha256:a', windows: [{ kind: 'session', remainingPercent: 5 }] }),
    provider('codex', { accountKey: 'sha256:b', windows: [{ kind: 'session', remainingPercent: 70 }] })
  ];
  const stats = {
    limits: { providers: records },
    devices: [{ deviceId: 'here', limits: { providers: [records[0]] } }]
  };
  const [codex] = buildEdgeDockCells(stats, {
    localDeviceId: 'here',
    activeCodexAccountId: 'managed-b',
    codexManagedAccounts: [
      { id: 'managed-a', accountKey: 'sha256:a' },
      { id: 'managed-b', accountKey: 'sha256:b' }
    ]
  });
  assert.deepEqual(codex.accounts.map((account) => account.active), [false, true]);
  assert.equal(codex.remainingPercent, 70);
});

test('Antigravity card rows mark the CLI login in use and offer only enabled saved accounts', () => {
  const row = (accountKey) => provider('antigravity', { accountKey, windows: [{ kind: 'weekly', remainingPercent: 50 }] });
  const antigravityCli = { activeAccountKey: 'a', accounts: [
    { id: 'cli-a', accountKey: 'a', enabled: true },
    { id: 'cli-b', accountKey: 'b', enabled: true },
    { id: 'cli-c', accountKey: 'c', enabled: false }
  ] };
  const items = [{ type: 'limit', provider: 'antigravity' }];
  const stats = { limits: { providers: ['a', 'b', 'c', 'linked'].map(row) } };
  const project = (options) => buildEdgeDockCells(stats, { items, localDeviceId: 'here', ...options })[0].accounts;
  const accounts = project({ antigravityCli });
  assert.deepEqual(accounts.map((account) => account.active), [true, false, false, false]);
  assert.deepEqual(accounts.map((account) => account.switchAccountId), ['', 'cli-b', '', '']);
  assert.ok(project({}).every((account) => !account.active && !account.switchAccountId));
});

test('the Antigravity rail follows the CLI login unless the item asks for the lowest account', () => {
  const row = (accountKey, remainingPercent) => provider('antigravity', { accountKey, windows: [{ kind: 'weekly', remainingPercent }] });
  const stats = { limits: { providers: [row('a', 70), row('b', 5)] } };
  const value = (item, activeAccountKey) => buildEdgeDockCells(stats, { localDeviceId: 'here',
    items: [{ type: 'limit', provider: 'antigravity', ...item }],
    antigravityCli: { activeAccountKey, accounts: [] } })[0].remainingPercent;
  assert.equal(value({}, 'a'), 70);
  assert.equal(value({ accountMode: 'lowest' }, 'a'), 5);
  // Linked accounts have no login in use, and a hidden or missing one cannot leave the rail blank.
  assert.equal(value({}, null), 5);
  assert.equal(value({}, 'elsewhere'), 5);
  assert.equal(value({ hiddenAccounts: ['a'] }, 'a'), 5);
});

test('codex card rows resolve a switchable managed account, and never the live one', () => {
  const records = [
    provider('codex', { accountKey: 'sha256:a', accountEmail: 'a@example.com' }),
    provider('codex', { accountKey: 'sha256:b', accountEmail: 'b@example.com' })
  ];
  const stats = {
    limits: { providers: records },
    devices: [{ deviceId: 'here', limits: { providers: [provider('codex', { accountKey: 'sha256:b', accountEmail: 'b@example.com' })] } }]
  };
  const codexManagedAccounts = [
    { id: 'managed-a', accountKey: 'sha256:a', email: 'a@example.com' },
    { id: 'managed-b', accountKey: 'sha256:b', email: 'b@example.com' },
    { id: 'managed-disabled', accountKey: 'sha256:c', email: 'c@example.com', enabled: false }
  ];
  const [codex] = buildEdgeDockCells(stats, { localDeviceId: 'here', codexManagedAccounts });
  // a is not the live account here, so it can be switched to; b is live, so it
  // offers no switch meaning the button never appears on the account in use.
  assert.deepEqual(codex.accounts.map((account) => account.switchAccountId), ['managed-a', '']);
  // A row whose identity matches only a disabled managed login offers nothing,
  // even though it is not the live account.
  const [withDisabled] = buildEdgeDockCells(
    {
      limits: { providers: [provider('codex', { accountKey: 'sha256:b' }), provider('codex', { accountKey: 'sha256:c' })] },
      devices: [{ deviceId: 'here', limits: { providers: [provider('codex', { accountKey: 'sha256:b' })] } }]
    },
    { localDeviceId: 'here', codexManagedAccounts }
  );
  assert.deepEqual(withDisabled.accounts.map((account) => account.switchAccountId), ['', '']);
  // Providers other than Codex never carry the switch affordance.
  const [claude] = buildEdgeDockCells({ limits: { providers: [provider('claude')] } }, { codexManagedAccounts });
  assert.equal(claude.accounts[0].switchAccountId, '');
});

test('a lone account offers a switch only when it is not the login in use', () => {
  const record = provider('codex', { accountKey: 'sha256:a', accountEmail: 'a@example.com' });
  const codex = (liveKey, options) => buildEdgeDockCells({
    limits: { providers: [record] },
    devices: [{ deviceId: 'here', limits: { providers: liveKey ? [provider('codex', { accountKey: liveKey })] : [] } }]
  }, { localDeviceId: 'here', codexManagedAccounts: [{ id: 'managed-a', accountKey: 'sha256:a', email: 'a@example.com' }], ...options })[0].accounts;
  assert.deepEqual(codex('sha256:a').map((account) => account.switchAccountId), ['']);
  assert.deepEqual(codex('', { activeCodexAccountId: 'managed-a' }).map((account) => account.switchAccountId), ['']);
  // Signed out here, or signed in to an account without a row.
  assert.deepEqual(codex('').map((account) => account.switchAccountId), ['managed-a']);
  assert.deepEqual(codex('sha256:b').map((account) => account.switchAccountId), ['managed-a']);
});

test('automatic items default to three providers', () => {
  const stats = { limits: { providers: ['claude', 'codex', 'cursor', 'grok', 'kimi'].map((id) => provider(id)) } };
  const cells = buildEdgeDockCells(stats, {});
  assert.equal(DEFAULT_LIMIT_COUNT, 3);
  assert.equal(cells.length, 3);
});

test('hidden accounts are left out of the headline and the card', () => {
  const stats = {
    limits: {
      providers: [
        provider('codex', { accountKey: 'sha256:a', windows: [{ kind: 'session', remainingPercent: 5 }] }),
        provider('codex', { accountKey: 'sha256:b', windows: [{ kind: 'session', remainingPercent: 70 }] })
      ]
    }
  };
  const items = [{ type: 'limit', provider: 'codex', hiddenAccounts: ['sha256:a'], showUsage: true }];
  const [codex] = buildEdgeDockCells(stats, { items });
  assert.equal(codex.remainingPercent, 70);
  assert.deepEqual(codex.accounts.map((account) => account.accountKey), ['sha256:b']);
  // Hidden is about what the card draws. The subscription matcher is handed both
  // accounts, or a record bound to the one off screen would fall through
  // matchProviderAccount()'s sole-account fallback onto the one on it.
  assert.deepEqual(codex.subscriptionAccounts.map((account) => account.accountKey), ['sha256:a', 'sha256:b']);
});

test('an account the rail drops for reporting nothing still binds its subscription', () => {
  // The rail only lists accounts that report something, but a subscription is
  // bound to the account: a failing one with no last-known windows is still the
  // account the user recorded, and a matcher that cannot see it reads the one
  // account left as "no ambiguity" and puts its record on that row instead.
  const stats = {
    limits: {
      providers: [
        provider('codex', { accountKey: 'sha256:a', windows: [{ kind: 'session', remainingPercent: 5 }] }),
        provider('codex', { accountKey: 'sha256:b', status: 'error', windows: [] })
      ]
    }
  };
  const [codex] = buildEdgeDockCells(stats, {
    items: [{ type: 'limit', provider: 'codex', showUsage: true }]
  });
  assert.deepEqual(codex.accounts.map((account) => account.accountKey), ['sha256:a']);
  assert.deepEqual(codex.subscriptionAccounts.map((account) => account.accountKey), ['sha256:a', 'sha256:b']);
});

test('a provider with nothing to report still carries its accounts to the matcher', () => {
  const stats = {
    limits: { providers: [provider('codex', { accountKey: 'sha256:a', status: 'error', windows: [] })] }
  };
  const [codex] = buildEdgeDockCells(stats, {
    items: [{ type: 'limit', provider: 'codex', showUsage: true }]
  });
  assert.deepEqual(codex.accounts.map((account) => account.accountKey), ['sha256:a'], 'the card names the failing account');
  assert.deepEqual(codex.subscriptionAccounts.map((account) => account.accountKey), ['sha256:a']);
});

// The rail's provider list is the *aggregate*, and the aggregate drops an
// account the moment the same provider has a fresh one (limits/core.js collapses
// by provider name, and one login hashes differently per platform). A record
// bound to a dropped account is one the matcher cannot see, so it falls through
// matchProviderAccount()'s sole-account fallback onto the account left on
// screen — which is why the page reads the local device's own records beside the
// aggregate, and why the card has to as well.
test('the matcher sees the local accounts the aggregate collapsed away', () => {
  const local = provider('codex', { accountKey: 'sha256:local', status: 'unauthorized', windows: [] });
  const remote = provider('codex', { accountKey: 'sha256:remote', windows: [{ kind: 'session', remainingPercent: 60 }] });
  const stats = {
    devices: [
      { deviceId: 'this-mac', limits: { providers: [local] } },
      { deviceId: 'other-mac', limits: { providers: [remote] } }
    ],
    // What the aggregate holds: the stale local row is gone.
    limits: { providers: [remote] }
  };
  const [codex] = buildEdgeDockCells(stats, {
    localDeviceId: 'this-mac',
    items: [{ type: 'limit', provider: 'codex', showUsage: true }]
  });

  assert.deepEqual(
    codex.subscriptionAccounts.map((account) => account.accountKey),
    ['sha256:local', 'sha256:remote'],
    'both accounts reach the matcher, local first'
  );
  // The aggregate is still what the card draws: a collapsed account is not a row.
  assert.deepEqual(codex.accounts.map((account) => account.accountKey), ['sha256:remote']);
});

test('the same account in both lists is one candidate, not two', () => {
  const account = provider('codex', { accountKey: 'sha256:a', windows: [{ kind: 'session', remainingPercent: 60 }] });
  const stats = {
    devices: [{ deviceId: 'this-mac', limits: { providers: [account] } }],
    limits: { providers: [account] }
  };
  const [codex] = buildEdgeDockCells(stats, {
    localDeviceId: 'this-mac',
    items: [{ type: 'limit', provider: 'codex', showUsage: true }]
  });
  assert.deepEqual(codex.subscriptionAccounts.map((account) => account.accountKey), ['sha256:a']);
});

test('one account is one candidate however each copy of it reads', () => {
  // The two copies are two records: this device's own and the aggregate's. A key
  // that has rotated leaves the address behind, and the display name is not what
  // makes an account one — a candidate list that counted these twice is what the
  // matcher's sole-account fallback and its name rung are read against.
  const local = provider('codex', { accountKey: 'sha256:a', accountName: 'work', windows: [] });
  const aggregate = provider('codex', {
    accountKey: 'sha256:a',
    accountName: 'Work',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const stats = {
    devices: [{ deviceId: 'this-mac', limits: { providers: [local] } }],
    limits: { providers: [aggregate] }
  };
  const [codex] = buildEdgeDockCells(stats, {
    localDeviceId: 'this-mac',
    items: [{ type: 'limit', provider: 'codex', showUsage: true }]
  });
  assert.deepEqual(codex.subscriptionAccounts.map((account) => account.accountName), ['work']);
  // The aggregate is still what the card draws.
  assert.deepEqual(codex.accounts.map((account) => account.accountName), ['Work']);

  // Two keys are two accounts even on one address, which is the shape the hub
  // keeps apart on purpose: one address holds several Codex workspaces, and
  // aggregateLimits pins that (limits.test.js). An address read as sameness
  // dropped the second workspace out of the matcher universe, so a subscription
  // bound to it resolved onto the first.
  const personal = provider('codex', {
    accountKey: 'sha256:personal',
    accountEmail: 'member@example.com',
    accountName: 'Personal',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const team = provider('codex', {
    accountKey: 'sha256:team',
    accountEmail: 'member@example.com',
    accountName: 'Team',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const [workspaces] = buildEdgeDockCells(
    {
      devices: [{ deviceId: 'this-mac', limits: { providers: [personal] } }],
      limits: { providers: [personal, team] }
    },
    { localDeviceId: 'this-mac', items: [{ type: 'limit', provider: 'codex', showUsage: true }] }
  );
  assert.deepEqual(
    workspaces.subscriptionAccounts.map((account) => account.accountName),
    ['Personal', 'Team'],
    'two workspaces on one address stay two candidates'
  );
});

test('an account nobody is signed into does not stand in for the ones that are', () => {
  // The collector reports a provider with no credential as a bare
  // `notConfigured` row (aggregateLimits emits the same shape), and the dock
  // reads this device's own records. That record names nothing, so it cannot be
  // an answer about an account that names something — letting it be one emptied
  // the matcher universe of the accounts the hub does have.
  const signedOut = { provider: 'codex', status: 'notConfigured', updatedAt: '2026-07-10T02:55:17.000Z', windows: [] };
  const a = provider('codex', {
    accountKey: 'sha256:a',
    accountEmail: 'a@example.com',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const b = provider('codex', {
    accountKey: 'sha256:b',
    accountEmail: 'b@example.com',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const [codex] = buildEdgeDockCells(
    {
      devices: [{ deviceId: 'this-mac', limits: { providers: [signedOut] } }],
      limits: { providers: [a, b] }
    },
    { localDeviceId: 'this-mac', items: [{ type: 'limit', provider: 'codex', showUsage: true }] }
  );
  assert.ok(
    codex.subscriptionAccounts.some((account) => account.accountKey === 'sha256:a'),
    'the signed-out row must not drop the accounts the hub reports'
  );
  assert.ok(codex.subscriptionAccounts.some((account) => account.accountKey === 'sha256:b'));
  // And a binding to one of them lands on that one, rather than on whatever the
  // universe happened to collapse to.
  const bound = matchProviderAccount({ id: 's', provider: 'codex', binding: { accountKey: 'sha256:b' } }, codex.subscriptionAccounts);
  assert.equal(bound?.accountKey, 'sha256:b');
});

test('a copy with no key is a copy, and never the account a binding lands on', () => {
  // One address holds two Codex workspaces, which aggregateLimits keeps apart by
  // key (limits.test.js). A device can also report that address with no key at
  // all — that is what mapCodexRateLimitsToProvider() emits when the payload
  // carries an email and no account key (limitCollector.codex.test.js), and what
  // an older record posts. Read pair by pair the copy is the same account as
  // *both* workspaces, so whichever order the two lists arrived in decided which
  // of them survived; the losing order kept only the copy, a binding to the
  // second workspace landed on it through the sole-account fallback, and the row
  // lookup then answered yes for either workspace — one record drawing on two.
  const workspaces = [
    provider('codex', {
      accountKey: 'sha256:personal',
      accountEmail: 'member@example.com',
      accountName: 'Personal',
      windows: [{ kind: 'session', remainingPercent: 60 }]
    }),
    provider('codex', {
      accountKey: 'sha256:team',
      accountEmail: 'member@example.com',
      accountName: 'Team',
      windows: [{ kind: 'session', remainingPercent: 60 }]
    })
  ];
  const copy = provider('codex', {
    accountEmail: 'member@example.com',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const binding = { id: 's', provider: 'codex', binding: { accountKey: 'sha256:team' } };

  const orders = [
    ['the copy is this device\'s own record', [copy], workspaces],
    ['the copy is the aggregate\'s', [], [copy, ...workspaces]],
    ['the copy sits between them', [], [workspaces[0], copy, workspaces[1]]]
  ];
  for (const [label, local, aggregate] of orders) {
    const [codex] = buildEdgeDockCells(
      {
        devices: [{ deviceId: 'this-mac', limits: { providers: local } }],
        limits: { providers: aggregate }
      },
      { localDeviceId: 'this-mac', items: [{ type: 'limit', provider: 'codex', showUsage: true }] }
    );
    assert.deepEqual(
      codex.subscriptionAccounts.map((account) => account.accountKey).sort(),
      ['sha256:personal', 'sha256:team'],
      `${label}: both workspaces stay candidates`
    );
    const resolved = matchProviderAccount(binding, codex.subscriptionAccounts);
    assert.equal(resolved?.accountKey, 'sha256:team', `${label}: the binding lands on the workspace it names`);
    // What the rows are then drawn from: a subscription may only answer for the
    // account it resolved to.
    const drawnOn = codex.subscriptionAccounts
      .filter((account) => accountIdentity.sameAccount(resolved, account))
      .map((account) => account.accountKey);
    assert.deepEqual(drawnOn, ['sha256:team'], `${label}: the record draws on one workspace`);
  }

  // With one workspace on that address the copy is a second copy of it, and the
  // keyed record is the one that survives — it is the one a binding matches by key.
  const [single] = buildEdgeDockCells(
    {
      devices: [{ deviceId: 'this-mac', limits: { providers: [copy] } }],
      limits: { providers: [workspaces[0]] }
    },
    { localDeviceId: 'this-mac', items: [{ type: 'limit', provider: 'codex', showUsage: true }] }
  );
  assert.deepEqual(single.subscriptionAccounts.map((account) => account.accountKey), ['sha256:personal']);
});

test('one account keeps every key its copies were named by', () => {
  // One account, two copies that name it differently. This device holds an
  // opencode API key and no cookie, so its own row is keyed by the key's own
  // hash (providers/opencode/limits.js); the Hub's collapse of the same account
  // — merged from the machine that does hold the cookie — keeps the workspace id
  // as the canonical key and the key's hash beside it as an alias (limits/core.js,
  // and the comment where the producer publishes that alias). Deduping one
  // account down to one record must not be what decides which of the two keys
  // survives: a subscription bound on the cookie machine names the canonical id,
  // and a survivor left holding only this device's key stops resolving it.
  const keyOnly = provider('opencode', {
    accountKey: 'sha256:keyonly',
    accountName: 'Work',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const collapsed = provider('opencode', {
    accountKey: 'sha256:workspace',
    webAccountKey: 'sha256:workspace',
    accountKeyAliases: ['sha256:keyonly'],
    accountName: 'Work',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  // A second account, so the matcher's sole-account fallback cannot be what
  // answers: the key rung has to be the one that lands.
  const other = provider('opencode', {
    accountKey: 'sha256:other',
    accountName: 'Personal',
    windows: [{ kind: 'session', remainingPercent: 60 }]
  });
  const binding = { id: 's', provider: 'opencode', binding: { accountKey: 'sha256:workspace' } };

  const [opencode] = buildEdgeDockCells(
    {
      devices: [{ deviceId: 'this-mac', limits: { providers: [keyOnly] } }],
      limits: { providers: [collapsed, other] }
    },
    { localDeviceId: 'this-mac', items: [{ type: 'limit', provider: 'opencode', showUsage: true }] }
  );
  // One record per account, this device's copy first.
  assert.deepEqual(
    opencode.subscriptionAccounts.map((account) => account.accountKey),
    ['sha256:keyonly', 'sha256:other']
  );
  const resolved = matchProviderAccount(binding, opencode.subscriptionAccounts);
  assert.equal(resolved?.accountKey, 'sha256:keyonly', 'the canonical key still resolves');
  // And it resolves to one account: the row lookup asks the pairwise rule about
  // whatever the binding landed on, so the survivor has to answer for both
  // copies of the account it stands for, and for no other account.
  const drawnOn = opencode.subscriptionAccounts
    .filter((account) => accountIdentity.sameAccount(resolved, account))
    .map((account) => account.accountKey);
  assert.deepEqual(drawnOn, ['sha256:keyonly']);
  assert.equal(accountIdentity.sameAccount(resolved, other), false);
});

test('two accounts that are only addresses stay two candidates', () => {
  // Neither carries a key or a name, so an identity built out of those two fields
  // read both as the same account: one of them never reached the matcher, and a
  // record bound to it resolved to the other one instead.
  const local = provider('codex', { accountKey: '', accountEmail: 'a@example.com', status: 'unauthorized', windows: [] });
  const remote = provider('codex', { accountKey: '', accountEmail: 'b@example.com' });
  const stats = {
    devices: [{ deviceId: 'this-mac', limits: { providers: [local] } }],
    limits: { providers: [remote] }
  };
  const [codex] = buildEdgeDockCells(stats, {
    localDeviceId: 'this-mac',
    items: [{ type: 'limit', provider: 'codex', showUsage: true }]
  });
  assert.deepEqual(codex.subscriptionAccounts.map((account) => account.accountEmail), [
    'a@example.com',
    'b@example.com'
  ]);
});

test('item settings normalize to null for automatic and drop unknown entries', () => {
  assert.equal(normalizeEdgeDockItems(null), null);
  assert.equal(normalizeEdgeDockItems('nope'), null);
  assert.deepEqual(normalizeEdgeDockItems([]), []);
  assert.deepEqual(normalizeEdgeDockItems([{ type: 'limit', provider: 'not-a-provider' }, { type: 'stat', metric: 'liveRate' }]), [
    { type: 'stat', metric: 'liveRate' }
  ]);
  // Legacy split metrics collapse into one period item.
  assert.deepEqual(normalizeEdgeDockItems([{ type: 'stat', metric: 'todayTokens' }, { type: 'stat', metric: 'todayCost' }]), [
    { type: 'stat', metric: 'today' }
  ]);
  assert.deepEqual(
    normalizeEdgeDockItems([{ type: 'limit', provider: 'CODEX', hiddenAccounts: ['k', 'k', 7, ''] }]),
    [{ type: 'limit', provider: 'codex', hiddenAccounts: ['k', '7'], showUsage: true, showSessions: true, windowKey: '', accountMode: 'active' }]
  );
  assert.equal(normalizeEdgeDockItems([{ type: 'limit', provider: 'codex', windowKey: '["weekly","Weekly","",false]' }])[0].windowKey, '["weekly","Weekly","",false]');
  assert.equal(normalizeEdgeDockItems([{ type: 'limit', provider: 'codex', windowKey: 'junk' }])[0].windowKey, '');
  assert.equal(normalizeEdgeDockItems([{ type: 'limit', provider: 'codex', accountMode: 'lowest' }])[0].accountMode, 'lowest');
  assert.equal(normalizeEdgeDockItems([{ type: 'limit', provider: 'claude', accountMode: 'active' }])[0].accountMode, 'lowest');
  const antigravity = (accountMode) => normalizeEdgeDockItems([{ type: 'limit', provider: 'antigravity', accountMode }])[0].accountMode;
  assert.deepEqual(['active', undefined, 'lowest'].map(antigravity), ['active', 'active', 'lowest']);
});

test('a dragged usage item keeps its place in the saved order', () => {
  const items = [
    { type: 'limit', provider: 'claude', hiddenAccounts: [], showUsage: true },
    { type: 'limit', provider: 'codex', hiddenAccounts: [], showUsage: true },
    { type: 'stat', metric: 'liveRate' }
  ];
  // Drive the real drag sort: it lower-cases ids, which once dropped the item.
  const rows = [{ id: 'limit:claude', top: 0, height: 34 }, { id: 'limit:codex', top: 40, height: 34 }, { id: 'stat:liveRate', top: 80, height: 26 }];
  const { order } = verticalDragSort.resolveVerticalDrag(verticalDragSort.createVerticalDragSnapshot(rows, 'stat:liveRate', 10), -95);
  assert.deepEqual(reorderEdgeDockItems(items, order).map((item) => item.metric || item.provider), ['liveRate', 'claude', 'codex']);
  assert.equal(reorderEdgeDockItems(items, []).length, 3);
});

test('derived periods read History totals and stay unknown until they arrive', () => {
  const { DERIVED_PERIODS, USAGE_PERIODS } = require('../../src/electron/renderer/edgeDock/items');
  const { PERIOD_TAB_OPTIONS } = require('../../src/electron/renderer/fixedPeriodRanges');
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  assert.deepEqual([...USAGE_PERIODS].sort(), [...PERIOD_TAB_OPTIONS].sort());
  assert.deepEqual(DERIVED_PERIODS, ['yesterday', 'week', 'last7', 'last30']);
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    assert.ok(messages['edgeDock.period.yesterday']?.trim(), `${locale} missing edgeDock.period.yesterday`);
    assert.ok(messages['edgeDock.periodShort.yesterday']?.trim(), `${locale} missing edgeDock.periodShort.yesterday`);
  }
  const items = [{ type: 'stat', metric: 'yesterday' }, { type: 'stat', metric: 'last7' }, { type: 'stat', metric: 'allTime' }];
  const stats = { periods: { allTime: { totalTokens: 5, costUsd: 1, clients: { codex: 5 } } } };
  const [pendingYesterday, pending, total] = buildEdgeDockCells(stats, { items });
  assert.equal(pendingYesterday.available, false);
  assert.equal(pending.available, false);
  assert.equal(pending.totalTokens, null);
  assert.equal(total.available, true);
  const [readyYesterday, ready] = buildEdgeDockCells(stats, {
    items,
    derivedPeriods: {
      yesterday: { totalTokens: 25, costUsd: 2.5, clients: { codex: 25 }, clientCosts: { codex: 2.5 } },
      last7: { totalTokens: 70, costUsd: 7, clients: { claude: 70 }, clientCosts: { claude: 7 } }
    }
  });
  assert.equal(readyYesterday.totalTokens, 25);
  assert.equal(ready.totalTokens, 70);
  assert.deepEqual(ready.clients.map((client) => client.client), ['claude']);
});

// The card's quota rows are built by the Limits view's own builder, which reads
// the collector record. A projection here is what made the card a second,
// less-informed implementation of those rows — every field it forgot to copy
// was a row the card could not draw — so the record rides across untouched and
// the window-level decisions (ordering, Codex's additional-limit preference)
// stay in the one builder that makes them.
test('the card carries the collector record the shared Limits view renders from', () => {
  const windows = [
    { kind: 'session', label: 'Gemini 5-hour', remainingPercent: 90 },
    { kind: 'weekly', label: 'Gemini weekly', remainingPercent: 80 },
    { kind: 'session', label: 'Claude/GPT 5-hour', remainingPercent: 70 },
    { kind: 'weekly', label: 'Claude/GPT weekly', remainingPercent: 60 }
  ];
  const record = provider('antigravity', { windows });
  const [cell] = buildEdgeDockCells({ limits: { providers: [record] } }, {});
  assert.deepEqual(cell.accounts[0].record, record);

  const codexWindows = [
    { kind: 'session', label: 'Session', remainingPercent: 70 },
    { kind: 'daily', label: 'GPT-5.3-Codex-Spark', remainingPercent: 40, additional: true }
  ];
  const codexRecord = provider('codex', { windows: codexWindows });
  const [codex] = buildEdgeDockCells({ limits: { providers: [codexRecord] } }, {});
  assert.deepEqual(codex.accounts[0].record.windows, codexWindows);
});

test('live rate readout reports the selected mode and idle state', () => {
  const [speed] = buildEdgeDockCells({}, { items: [{ type: 'stat', metric: 'liveRate' }], liveRate: { speed: 42, burn: 2520, idle: false } });
  assert.equal(speed.rate, 42);
  assert.equal(speed.idle, false);
  const [burn] = buildEdgeDockCells({}, { items: [{ type: 'stat', metric: 'liveRate' }], liveRate: { speed: 42, burn: 2520, idle: true }, tokenRateMode: 'burn' });
  assert.equal(burn.rate, 2520);
  assert.equal(burn.idle, true);
  const [none] = buildEdgeDockCells({}, { items: [{ type: 'stat', metric: 'liveRate' }] });
  assert.equal(none.rate, null);
});

test('a provider cell headlines its tightest account and never invents 0% for missing data', () => {
  const stats = {
    limits: {
      providers: [
        provider('claude', { accountEmail: 'a@example.com' }),
        provider('claude', { accountEmail: 'b@example.com', windows: [{ kind: 'session', remainingPercent: 5 }] }),
        provider('codex', { status: 'error', windows: [{ kind: 'session', remainingPercent: null }] }),
        provider('grok', { status: 'unauthorized', windows: [] }),
        provider('zai', { status: 'notConfigured', windows: [] }),
        provider('cursor', { stale: true })
      ]
    }
  };
  const cells = buildEdgeDockCells(stats, {});
  // Rows that report nothing at all are not given a slot on the rail.
  assert.equal(edgeDockCellSignature(cells), 'claude,codex,cursor');
  const [claude, codex, cursor] = cells;
  assert.equal(claude.remainingPercent, 5);
  // Accounts keep the collector's order; only the rail headline picks the tightest.
  assert.deepEqual(claude.accounts.map((account) => account.accountEmail), ['a@example.com', 'b@example.com']);
  assert.equal(claude.accountCount, 2);
  assert.equal(codex.remainingPercent, null);
  assert.equal(codex.status, 'error');
  assert.equal(cursor.remainingPercent, null);
  assert.equal(cursor.status, 'stale');
});

test('credits windows headline money rather than a wire percentage', () => {
  const stats = {
    limits: {
      providers: [{
        provider: 'deepseek',
        status: 'ok',
        balance: { amount: 12.5, currency: 'CNY', monthSpend: 12.5 },
        windows: [{ kind: 'billing', metric: 'credits', remaining: 12.5, currency: 'CNY' }]
      }]
    }
  };
  const [cell] = buildEdgeDockCells(stats, {});
  assert.deepEqual(cell.credits, { amount: 12.5, currency: 'CNY' });
  assert.equal(cell.remainingPercent, 50);
});

test('display percent honours used mode while severity stays keyed on what is left', () => {
  assert.equal(displayPercent(30, false), 30);
  assert.equal(displayPercent(30, true), 70);
  assert.equal(displayPercent(null, true), null);
  assert.equal(remainingSeverity(30), 'ok');
  assert.equal(remainingSeverity(20), 'low');
  assert.equal(remainingSeverity(5), 'critical');
  assert.equal(remainingSeverity(null), 'unknown');
});

// The rail's entrance slides the whole surface, so it has to move the root - and a
// rule written as `.edge-dock-root *` does not match the element it hangs off. That
// left the one animation in this sheet that reduced motion would not have stopped,
// which is invisible until someone turns the setting on and watches the rail.
test('the rail entrance moves the whole surface and stops under reduced motion', () => {
  const css = readRendererFile(path.join('edgeDock', 'dock.css')).replace(/\/\*[\s\S]*?\*\//g, ' ');
  const reveal = css.slice(css.indexOf('@keyframes edge-dock-rail-in'), css.indexOf('@keyframes edge-dock-card-in'));
  assert.ok(reveal, 'the rail entrance should be keyed');
  // A transform, so it runs on the compositor and carries the drawn silhouette
  // with the cells inside it rather than sliding them within a fixed frame.
  assert.match(reveal, /from \{ transform: translate\(/);
  assert.match(reveal, /to \{ transform: none; \}/);
  assert.match(reveal, /\.edge-dock-root\.is-revealing \{ animation: edge-dock-rail-in /);
  // It starts from the side the edge is on: a left-edge dock sliding the right way
  // would read as leaving rather than arriving.
  for (const [side, shift] of [['left', '-14px, 0px'], ['top', '0px, -14px'], ['bottom', '0px, 14px']]) {
    assert.ok(css.includes(`.edge-dock-root[data-side="${side}"] { --edge-dock-rail-shift: ${shift}; }`), side);
  }

  const blanket = css.slice(css.indexOf('html[data-reduce-motion="on"] .edge-dock-root,'));
  const selectors = blanket.slice(0, blanket.indexOf('{'));
  assert.match(selectors, /html\[data-reduce-motion="on"\] \.edge-dock-root,/);
  assert.match(selectors, /html\[data-reduce-motion="on"\] \.edge-dock-root \*,/);
  assert.match(selectors, /html\.edge-dock-reduced-motion \.edge-dock-root,/);
  assert.match(selectors, /html\.edge-dock-reduced-motion \.edge-dock-root \*[,\s]/);

  // And the page plays it on the transition alone, so the push that re-renders this
  // surface every few seconds does not replay the slide. The transition is the count
  // moving, not the rail being up: the retract takes the window away without a
  // payload, so a page keying on the state would never see the rail leave and would
  // read the next reveal as no change at all - one entrance per page load. A rail
  // that unfurls by itself grows in place instead of sliding.
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  assert.match(dock, /const revealing = railReveal !== null && reveal !== railReveal;\s*(?:\/\/[^\n]*\n\s*)*if \(revealing && payload\.unfurling !== true\) playRailReveal\(\);/);
});

// The work indicator must fit between the provider mark and the quota reading,
// including the corners of a square mark as the arc rotates around it.
test('the running arc clears the mark and stays inside the quota ring', () => {
  const css = readRendererFile(path.join('edgeDock', 'dock.css')).replace(/\/\*[\s\S]*?\*\//g, ' ');
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const mark = Number(css.match(/\n\.edge-dock-mark \{[^}]*?width: ([\d.]+)px/)[1]);
  const quotaWidth = Number(css.match(/\n\.edge-dock-ring-fill \{[^}]*?stroke-width: ([\d.]+)/)[1]);
  const quotaRadius = Number(dock.match(/const RING_RADIUS = ([\d.]+);/)[1]);
  const spinRadius = Number(dock.match(/arc\.setAttribute\('r', '([\d.]+)'\)/)[1]);
  const spinWidth = Number(css.match(/\.edge-dock-ring-spinner circle \{[^}]*?stroke-width: ([\d.]+)/)[1]);
  assert.ok(spinRadius - spinWidth / 2 > mark / Math.sqrt(2), 'the rotating arc must clear the mark corners');
  assert.ok(spinRadius + spinWidth / 2 < quotaRadius - quotaWidth / 2, 'work and quota must have separate rings');
  const spinnerStart = css.indexOf('.edge-dock-ring-spinner {');
  const spinnerEnd = css.indexOf('.edge-dock-ring-complete {', spinnerStart);
  assert.ok(spinnerStart >= 0 && spinnerEnd > spinnerStart, 'spinner CSS must have valid boundaries');
  const spinner = css.slice(spinnerStart, spinnerEnd);
  assert.match(spinner, /stroke: var\(--text\)/);
  assert.match(spinner, /opacity: 0;/);
  assert.match(spinner, /data-running="yes"[^}]*opacity: 1;/);
  assert.doesNotMatch(spinner, /edge-dock-ring-fill/);
});

// Retained CSS animations keep their own clock across stats and hover pushes.
test('activity rings do not retime retained CSS animations on repaint', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const ring = dock.slice(dock.indexOf('function ringNode('), dock.indexOf('function providerCellNode('));
  assert.doesNotMatch(ring, /animationDelay/);
  assert.match(ring, /spinner\.setAttribute\('aria-hidden', 'true'\)/);
});

// The rail's indicators stay on screen whenever a session runs or waits, so
// they must animate on the compositor. Chromium only does that for an HTML box:
// the same animation on the <svg> restyled the page 60 times a second.
test('rail activity indicators animate an HTML wrapper, not the svg', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const css = readRendererFile(path.join('edgeDock', 'dock.css'));
  const ring = dock.slice(dock.indexOf('function ringNode('), dock.indexOf('function providerCellNode('));
  assert.match(ring, /const spinner = el\('span', 'edge-dock-ring-spinner'\);[\s\S]*?spinner\.append\(spinnerSvg\);/);
  assert.match(ring, /const waiting = el\('span', 'edge-dock-ring-waiting'\);[\s\S]*?waiting\.append\(waitingSvg\);/);
  assert.doesNotMatch(ring, /setAttribute\('class', 'edge-dock-ring-(spinner|waiting)'\)/);
  assert.match(css, /\.edge-dock-cell\[data-running="yes"\]:not\(\[data-waiting="yes"\]\) \.edge-dock-ring-spinner \{[^}]*animation: edge-dock-running-spin 1400ms steps\(42\) infinite;/);
  assert.match(css, /\.edge-dock-cell\[data-waiting="yes"\] \.edge-dock-ring-waiting \{[^}]*animation: edge-dock-waiting-pulse 2400ms steps\(4\) infinite;/);
  // The inner svg keeps the ring's static -90deg turn, so the wrapper sweeps
  // 0 to 360 and the arc travels the same -90 to 270 path as before.
  assert.match(css, /\.edge-dock-ring svg \{[^}]*transform: rotate\(-90deg\);/);
  assert.match(css, /@keyframes edge-dock-running-spin \{\n {2}from \{ transform: rotate\(0deg\); \}\n {2}to \{ transform: rotate\(360deg\); \}\n\}/);
  for (const name of ['spinner', 'waiting']) {
    assert.match(css, new RegExp(`\\.edge-dock-ring-${name} \\{\\n {2}position: absolute;\\n {2}inset: 0;`));
  }
});

// The handle's exit is a move now rather than a blink. The window's fade is the main
// process's and outlasts it, so the retreat leads the fade - shorter and front-loaded
// - or the glass dims past the movement before it has travelled, the same cancellation
// the rail's entrance is curved to avoid. The return keeps the window's own 150ms, so
// the retreat lives on the withdrawn state and one transition carries it both ways.
test('the handle retreats into the edge while the window can still show it', () => {
  const css = readRendererFile(path.join('edgeDock', 'dock.css')).replace(/\/\*[\s\S]*?\*\//g, ' ');
  assert.match(css, /\.edge-dock-root\[data-side="right"\] \{ --edge-dock-handle-retreat: 100%; \}/);
  assert.match(css, /\.edge-dock-root\[data-side="left"\] \{ --edge-dock-handle-retreat: -100%; \}/);
  assert.match(
    css,
    /\.is-handle-hidden \.edge-dock-shape \{\s*opacity: 0;\s*transform: translateX\(var\(--edge-dock-handle-retreat\)\) scaleY\(0\.2\);\s*transition: opacity 110ms ease-out, transform 110ms ease-out;/
  );
  assert.match(css, /transition: opacity 150ms ease, transform 150ms cubic-bezier\(0\.33, 1, 0\.68, 1\);/);

  // Held as a state rather than replayed, so it needs no animation-name bookkeeping
  // and a page that loads with the rail already open starts in the withdrawn pose.
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  assert.match(dock, /root\.classList\.toggle\('is-handle-hidden', payload\.peeking !== true\);/);
});

test('shared live rate card preserves the released Edge Dock labels and model details', () => {
  const devices = [{ id: 'a', name: 'MacBook', models: [{ model: 'gpt-6.1-sol', speed: 40, burn: 2400 }] }, { id: 'b', name: 'Desktop', models: Array.from({ length: 8 }, (_, i) => ({ model: `claude-${i}`, speed: i + 1, burn: 60 * (i + 1) })) }];
  const sample = { speed: 76, burn: 4560, idle: false, devices, deviceCount: 2 };
  const [cell] = buildEdgeDockCells({}, { items: [{ type: 'stat', metric: 'liveRate' }], liveRate: sample });
  assert.deepEqual(cell.rateDevices, devices);
  const { describe, render } = require('../../src/electron/renderer/liveRateCard');
  const { translate } = require('../../src/electron/renderer/i18n');
  const createNode = tag => {
    const classes = new Set();
    return {
      tag, ownerDocument: document, dataset: {}, classes, children: [], attributes: {},
      classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(name, value) { this.attributes[name] = value; }
    };
  };
  const document = { createElement: createNode, createElementNS: (_namespace, tag) => createNode(tag) };
  const draw = (sample, mode = 'speed') => {
    const card = createNode('section');
    const t = (key, values) => translate('en', key, values);
    const details = describe({ t, locale: 'en', mode, sample });
    return { card, ...details, ...render(card, { t, details, history: [] }) };
  };

  const footer = draw(sample);
  assert.equal(footer.reading, '76 tok/s');
  assert.equal(footer.secondary, '≈ 4.6K TPM');
  assert.equal(footer.figure.tag, 'button');
  assert.equal(footer.figure.children[2].textContent, '⇄');
  const idle = draw({ ...sample, idle: true }, 'burn');
  assert.equal(idle.secondary, '≈ 76 tok/s');
  assert.equal(idle.card.children[0].children[0].textContent, 'Live rate');
  assert.equal(idle.card.children[0].children[1].children[1].textContent, 'Idle');
  const modelList = footer.card.children[2];
  const rows = modelList.children.filter(row => row.className === 'live-rate-model');
  assert.equal(rows.length, 9);
  assert.match(rows[0].children[0].className, /row-icon-codex/);
  assert.equal(rows[0].children[2].textContent, '40 tok/s');
  assert.match(rows[1].children[0].className, /row-icon-claude/);
  const headings = modelList.children.filter(row => row.className === 'live-rate-device');
  assert.deepEqual(headings.map((row) => row.textContent), ['MacBook', 'Desktop']);
  assert.deepEqual(headings.map((row) => row.classes.has('is-separated')), [false, true]);
  const single = draw({ ...sample, speed: 40, devices: [devices[0]], deviceCount: 1 });
  assert.equal(single.card.children[2].children[0].children[2].textContent, '40 tok/s', 'the released card shows every model rate');
  const mixed = draw({ ...sample, devices: [devices[0]] });
  assert.equal(mixed.card.children[2].children[0].textContent, 'MacBook');
  assert.match(mixed.secondary, /2 devices/);
  const waiting = draw(null);
  assert.equal(waiting.card.children.length, 2);
  assert.equal(waiting.card.children[0].children[1].children[1].textContent, 'Waiting for activity');
});

test('refresh placement preserves rail bounds and stays accessible at either display edge', () => {
  const area = { x: -1200, y: 80, width: 1200, height: 700 };
  for (const side of ['left', 'right']) {
    for (const offset of [0, 0.3, 1]) {
      const rail = edgeDockRailBounds({ workArea: area, side, offset, cellKinds: ['provider', 'provider'] });
      const before = structuredClone(rail);
      const button = edgeDockRefreshBounds({ workArea: area, railBounds: rail });
      assert.deepEqual(rail, before);
      if (offset === 1) {
        assert.equal(button.y + button.height, rail.y + rail.height);
      } else {
        assert.equal(button.x + button.width / 2, rail.x + rail.width / 2);
        assert.equal(rail.y + rail.height - button.y, Math.round(EDGE_DOCK_METRICS.shoulder * 0.7) - EDGE_DOCK_METRICS.refreshGap);
      }
      assert.equal(button.x + button.width / 2, rail.x + rail.width / 2);
      assert.ok(button.y >= area.y + EDGE_DOCK_METRICS.screenMargin);
      assert.ok(button.y + button.height <= area.y + area.height - EDGE_DOCK_METRICS.screenMargin);
      const corridor = edgeDockRefreshCorridor(rail, button);
      assert.equal(corridor.width, 0);
    }
    const full = edgeDockRailBounds({ workArea: area, side, offset: 1, cellKinds: Array(30).fill('provider') });
    const button = edgeDockRefreshBounds({ workArea: area, railBounds: full });
    assert.equal(button.x + button.width / 2, full.x + full.width / 2);
    assert.ok(button.y + button.height <= area.y + area.height - EDGE_DOCK_METRICS.screenMargin);
    assert.equal(edgeDockRefreshCorridor(full, button).width, 0);
    for (const count of [2, 12, 30]) {
      for (const offset of [0, 0.3, 0.75, 0.95, 1]) {
        const rail = edgeDockRailBounds({ workArea: area, side, offset, cellKinds: Array(count).fill('provider') });
        const action = edgeDockRefreshBounds({ workArea: area, railBounds: rail });
        assert.equal(action.x + action.width / 2, rail.x + rail.width / 2);
        assert.ok(action.y >= rail.y + rail.height - action.height, 'refresh must stay at the bottom, never above the rail');
        assert.ok(action.y + action.height <= area.y + area.height - EDGE_DOCK_METRICS.screenMargin);
      }
    }
  }
});

test('refresh retains its original bottom position when the display extends below the work area', () => {
  const area = { x: 0, y: 24, width: 1200, height: 820 };
  const displayBounds = { x: 0, y: 0, width: 1200, height: 900 };
  for (const side of ['left', 'right']) {
    const rail = edgeDockRailBounds({ workArea: area, side, offset: 1, cellKinds: Array(12).fill('provider') });
    const button = edgeDockRefreshBounds({ workArea: area, displayBounds, railBounds: rail });
    assert.equal(button.x + button.width / 2, rail.x + rail.width / 2);
    assert.equal(button.y, rail.y + rail.height - Math.round(EDGE_DOCK_METRICS.shoulder * 0.7) + EDGE_DOCK_METRICS.refreshGap);
    assert.ok(button.y + button.height > area.y + area.height - EDGE_DOCK_METRICS.screenMargin);
    assert.ok(button.y + button.height <= displayBounds.y + displayBounds.height - EDGE_DOCK_METRICS.screenMargin);
  }
});

test('the dock size resolves to a preset or the custom scale, which survives a preset', () => {
  assert.equal(normalizeEdgeDockSize('large'), 'large');
  assert.equal(normalizeEdgeDockSize('huge'), 'medium');
  assert.equal(normalizeEdgeDockSize(undefined), 'medium');
  assert.equal(normalizeEdgeDockCustomScale(1.234), 1.25, 'snapped to the slider step');
  assert.equal(normalizeEdgeDockCustomScale(9), 1.5);
  assert.equal(normalizeEdgeDockCustomScale(0.1), 0.75);
  assert.equal(normalizeEdgeDockCustomScale('x'), 1);
  assert.equal(edgeDockScale({}), 1, 'settings from before the option keep today\'s size');
  assert.equal(edgeDockScale({ edgeDockSize: 'small' }), 0.85);
  assert.equal(edgeDockScale({ edgeDockSize: 'large', edgeDockCustomScale: 0.8 }), 1.25);
  assert.equal(edgeDockScale({ edgeDockSize: 'custom', edgeDockCustomScale: 0.8 }), 0.8);
});

test('scaled metrics grow the dock but not the distances the pointer opens it from', () => {
  assert.equal(scaledEdgeDockMetrics(1), EDGE_DOCK_METRICS);
  const large = scaledEdgeDockMetrics(1.5);
  assert.equal(large.railWidth, 96);
  assert.equal(large.cellHeight, 105);
  assert.equal(large.bubbleWidth, 420);
  for (const key of ['wakeDepth', 'approachDepth', 'approachSlack', 'triggerDepth', 'screenMargin', 'edgeInset']) {
    assert.equal(large[key], EDGE_DOCK_METRICS[key], key);
  }
  for (const value of Object.values(large)) assert.equal(Number.isInteger(value), true);

  const small = scaledEdgeDockMetrics(0.75);
  assert.equal(small.peekWidth, EDGE_DOCK_METRICS.peekWidth, 'the handle window stays as wide as AppKit allows');
  assert.ok(small.handleWidth >= 5, 'the handle stays wide enough to find');
  assert.ok(small.handleNearWidth > small.handleWidth, 'and still grows on approach');
});

test('a larger dock that would not fit shrinks to the largest size that keeps full density', () => {
  const kinds = ['stat', 'provider', 'provider', 'provider', 'provider', 'provider', 'provider', 'stat', 'stat'];
  const workArea = { x: 0, y: 33, width: 1280, height: 799 };
  const fitted = edgeDockFittingScale({ workArea, cellKinds: kinds, scale: 1.25 });
  assert.ok(fitted > 1 && fitted < 1.25, `fitted ${fitted}`);
  assert.equal(edgeDockCellLayout(workArea, kinds, scaledEdgeDockMetrics(fitted)).compact, false);
  assert.equal(edgeDockCellLayout(workArea, kinds, scaledEdgeDockMetrics(fitted + 0.01)).compact, true, 'and no larger');

  assert.equal(edgeDockFittingScale({ workArea, cellKinds: ['provider'], scale: 1.25 }), 1.25, 'a dock that fits keeps its size');
  assert.equal(edgeDockFittingScale({ workArea, cellKinds: kinds, scale: 0.85 }), 0.85, 'a smaller one is left alone');
  assert.equal(edgeDockFittingScale({ workArea: { ...workArea, height: 580 }, cellKinds: kinds, scale: 1.5 }), 1, 'one too long even at 100% takes the compressed density');
  const short = { ...workArea, height: 400 };
  const shrunk = edgeDockFittingScale({ workArea: short, cellKinds: kinds, scale: 1.5 });
  assert.ok(shrunk < 1, 'one that overflows that too shrinks further, rather than losing its last cells');
  assert.ok(edgeDockCellLayout(short, kinds, scaledEdgeDockMetrics(shrunk)).length <= short.height - EDGE_DOCK_METRICS.screenMargin * 2);
});


test('Notch detail can retain aggregate failures without changing rail visibility or hidden accounts', () => {
  const healthy = { provider: 'codex', status: 'ok', accountKey: 'healthy', windows: [{ kind: 'session', remainingPercent: 80 }] };
  const failures = ['unauthorized', 'rateLimited', 'sourceRateLimited', 'unavailable', 'error', 'notConfigured']
    .map((status) => ({ provider: 'codex', status, accountKey: status, windows: [] }));
  const localOnly = { provider: 'codex', status: 'unauthorized', accountKey: 'local-only', windows: [] };
  const stats = { limits: { providers: [healthy, ...failures] }, devices: [{ deviceId: 'here', limits: { providers: [localOnly] } }] };
  const options = { items: [{ type: 'limit', provider: 'codex', hiddenAccounts: ['error'] }], localDeviceId: 'here' };
  const rail = buildEdgeDockCells(stats, options)[0];
  const top = buildEdgeDockCells(stats, { ...options, includeUnavailableAccounts: true })[0];
  assert.deepEqual(rail.accounts.map((a) => a.accountKey), ['healthy']);
  assert.equal(top.accountCount, 6);
  assert.deepEqual(top.accounts.map((a) => a.accountKey), ['healthy', 'unauthorized', 'rateLimited', 'sourceRateLimited', 'unavailable', 'notConfigured']);
  assert.equal(top.headlineAccount, rail.headlineAccount);
  assert.equal(top.remainingPercent, 80);
  assert.ok(top.accounts.slice(1).every((a) => a.headlineRemaining === null));
  assert.ok(top.subscriptionAccounts.some((a) => a.accountKey === 'local-only'), 'identity-only records still cannot become display rows');
});



test('a rail card with nothing to report lists its failing accounts instead of going blank', () => {
  const signedOut = { provider: 'qoder', status: 'notConfigured', accountKey: 'signed-out', windows: [] };
  const hidden = { provider: 'qoder', status: 'error', accountKey: 'hidden', windows: [] };
  const stats = { limits: { providers: [signedOut, hidden] } };
  const cell = buildEdgeDockCells(stats, { items: [{ type: 'limit', provider: 'qoder', hiddenAccounts: ['hidden'] }] })[0];
  assert.deepEqual(cell.accounts.map((a) => a.accountKey), ['signed-out']);
  assert.equal(cell.status, 'error');
  assert.equal(cell.remainingPercent, null);
  assert.deepEqual(buildEdgeDockCells({ limits: { providers: [] } }, { items: [{ type: 'limit', provider: 'qoder' }] })[0].accounts, []);
});

test('recent cards project only selected display rows while aliases and cross-client children precede caps', (t) => {
  const now = Date.parse('2026-10-11T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const live = require('../../src/shared/sessionLive');
  const context = live.sessionContextForRow;
  const projectedIds = new Set();
  t.mock.method(live, 'sessionContextForRow', session => {
    projectedIds.add(session.sessionId);
    return context(session);
  });
  const sessions = {};
  const add = (client, id, minutes, extra = {}) => {
    sessions[`${client}:${id}`] = { client, sessionId: id, title: id, totalTokens: 10, costUsd: 1,
      models: { a: 10 }, lastUsedAt: new Date(now - minutes * 60_000).toISOString(), turnEnded: true, ...extra };
  };
  for (let i = 0; i < 100; i++) add('dsh', `history-${i}`, 60 + i);
  add('codex', 'main-old', 40, { t3ThreadId: 'app-main' });
  add('claude', 'main-new', 20, { t3ThreadId: 'app-main', totalTokens: 20, costUsd: 2, models: { b: 20 } });
  add('codex', 'child', 8, { parentClient: 'claude', parentSessionId: 'main-new', turnEnded: false });
  add('codex', 'waiting', 9, { turnEnded: false, waitingForInput: true });
  add('codex', 'running', 7, { turnEnded: false });
  add('codex', 'quiet', 1);
  const stats = { periods: { month: { sessions }, today: { sessions: {} } }, grokBotSessionIds: [] };
  const home = edgeDockPresentation.recentSessionRows(stats, 1, { includeRunningBeyondCap: true });
  assert.deepEqual(home.map(row => row.sessionId), ['quiet', 'running', 'main-new', 'waiting']);
  const group = home.find(row => row.subagentGroup);
  assert.deepEqual(group.groupRows.map(row => row.sessionId), ['main-new', 'main-old', 'child']);
  assert.equal(group.totalTokens, 40);
  assert.equal(group.costUsd, 4);
  assert.deepEqual(group.models, { b: 20, a: 20 });
  assert.equal(group.subagentCount, 1);
  assert.ok(![...projectedIds].some(id => id.startsWith('history-')), 'discarded history must not build context/display DTOs');
  const [dock] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC }] });
  assert.deepEqual(dock.sessions.map(row => row.sessionId), ['quiet', 'running', 'main-new', 'waiting', 'history-0', 'history-1']);
  assert.equal(dock.sessions.find(row => row.subagentGroup).totalTokens, 40);
  assert.ok(![...projectedIds].some(id => /^history-/.test(id) && !['history-0', 'history-1'].includes(id)));
});

test('an active Grok Bot group survives recent caps and running-only selection after deferred projection', (t) => {
  const now = Date.parse('2026-10-11T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const sessions = {
    'codex:quiet': { client: 'codex', sessionId: 'quiet', totalTokens: 1, turnEnded: true,
      lastUsedAt: new Date(now - 1000).toISOString() },
    'cursor:bot-a': { client: 'cursor', sessionId: 'bot-a', grokBotSession: true, turnEnded: false,
      totalTokens: 10, costUsd: 1, models: { 'grok-bot-test': 10 },
      lastUsedAt: new Date(now - 8 * 60_000).toISOString() },
    'cursor:bot-b': { client: 'cursor', sessionId: 'bot-b', grokBotSession: true, turnEnded: true,
      totalTokens: 20, costUsd: 2, models: { other: 20 },
      lastUsedAt: new Date(now - 9 * 60_000).toISOString() }
  };
  const stats = { periods: { month: { sessions }, today: { sessions: {} } } };
  const home = edgeDockPresentation.recentSessionRows(stats, 1, { includeRunningBeyondCap: true });
  assert.equal(home.length, 2);
  assert.equal(home[1].totalTokens, 30);
  assert.equal(home[1].costUsd, 3);
  assert.equal(home[1].groupRows.length, 2);
  const [dock] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC, runningOnly: true }] });
  assert.equal(dock.sessions.length, 1);
  assert.equal(dock.sessions[0].sessionGroup, 'cursor-grok-bot');
  assert.equal(dock.sessions[0].totalTokens, 30);
  assert.equal(edgeDockPresentation.sessionActivityState(dock.sessions[0], now + 1000), 'running');
});

for (const shape of ['independent', 'aliases', 'cross-client child', 'Grok Bot']) {
  test(`recent selection rechecks leases after grouping for ${shape} rows`, (t) => {
    const start = Date.parse('2026-10-11T12:00:00Z');
    let clock = start;
    t.mock.method(Date, 'now', () => clock);
    const rowsApi = require('../../src/electron/renderer/sessionRows');
    const group = rowsApi.groupSessionRows;
    t.mock.method(rowsApi, 'groupSessionRows', (...args) => {
      const result = group(...args);
      clock += 10;
      return result;
    });
    const sessions = {};
    const providerId = shape === 'Grok Bot' ? 'cursor' : shape === 'cross-client child' ? 'claude' : 'codex';
    for (let i = 0; i < 10; i++) sessions[`${providerId}:quiet-${i}`] = {
      client: providerId, sessionId: `quiet-${i}`, title: `quiet-${i}`, totalTokens: 1,
      lastUsedAt: new Date(start - 86400000 - i).toISOString()
    };
    const client = shape === 'Grok Bot' ? 'cursor' : 'codex';
    const active = { client, sessionId: 'expired', title: 'expired', totalTokens: 10,
      lastUsedAt: new Date(start - 2 * 86400000).toISOString(),
      liveActivity: { state: 'running', observedAt: new Date(start - 30000 + 5).toISOString() } };
    sessions[`${client}:expired`] = active;
    if (shape === 'aliases') {
      active.t3ThreadId = 'app';
      sessions['claude:alias'] = { ...active, client: 'claude', sessionId: 'alias', totalTokens: 20 };
    } else if (shape === 'cross-client child') {
      sessions['claude:parent'] = { client: 'claude', sessionId: 'parent', totalTokens: 20,
        lastUsedAt: active.lastUsedAt };
      active.parentClient = 'claude';
      active.parentSessionId = 'parent';
    } else if (shape === 'Grok Bot') active.grokBotSession = true;
    const stats = { periods: { month: { sessions }, today: { sessions: {} } } };
    for (const activity of ['running', 'waiting']) {
      active.liveActivity.state = activity;
      if (shape === 'aliases') sessions['claude:alias'].liveActivity.state = activity;
      clock = start;
      assert.deepEqual(edgeDockPresentation.recentSessionRows(stats, 1, { runningOnly: true }), []);
      clock = start;
      assert.deepEqual(edgeDockPresentation.recentSessionRows(stats, 1, { includeRunningBeyondCap: true })
        .map(row => row.sessionId), ['quiet-0']);
      clock = start;
      const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC, runningOnly: true }] });
      assert.deepEqual(cell.sessions, []);
      assert.equal(cell.runningExpiresAt, 0);
      clock = start;
      const [provider] = buildEdgeDockCells(stats, { items: [{ type: 'limit', provider: providerId }] });
      assert.ok(!provider.sessions.some(row => row.sessionId === 'expired' || row.groupRows),
        'expired active groups cannot bypass the provider quiet cap');
    }
  });
}

test('expired idle leases restore transcript running and waiting before Home and provider selection', (t) => {
  const start = Date.parse('2026-10-11T12:00:00Z');
  let clock = start;
  t.mock.method(Date, 'now', () => clock);
  const rowsApi = require('../../src/electron/renderer/sessionRows');
  const group = rowsApi.groupSessionRows;
  t.mock.method(rowsApi, 'groupSessionRows', (...args) => {
    const result = group(...args);
    clock += 10;
    return result;
  });
  for (const waitingForInput of [false, true]) {
    const sessions = {
      'codex:new': { client: 'codex', sessionId: 'new', totalTokens: 1, turnEnded: true,
        lastUsedAt: new Date(start - 1000).toISOString() },
      'codex:old': { client: 'codex', sessionId: 'old', totalTokens: 2, waitingForInput,
        lastUsedAt: new Date(start - 2000).toISOString(),
        liveActivity: { state: 'idle', observedAt: new Date(start - 30000 + 5).toISOString() } }
    };
    const stats = { periods: { month: { sessions }, today: { sessions: {} } } };
    clock = start;
    const home = edgeDockPresentation.recentSessionRows(stats, 1);
    assert.deepEqual(home.map(row => row.sessionId), ['old']);
    assert.equal(edgeDockPresentation.sessionActivityState(home[0]), waitingForInput ? 'waiting' : 'running');
    clock = start;
    const [cell] = buildEdgeDockCells(stats, { items: [{ type: 'stat', metric: SESSIONS_METRIC, runningOnly: true }] });
    assert.deepEqual(cell.sessions.map(row => row.sessionId), waitingForInput ? [] : ['old']);
    if (!waitingForInput) assert.ok(cell.runningExpiresAt > clock);
    clock = start;
    const [provider] = buildEdgeDockCells(stats, { items: [{ type: 'limit', provider: 'codex' }] });
    assert.deepEqual(provider.sessions.map(row => row.sessionId), ['old', 'new']);
  }
});

test('full plugin cards expose header actions beside identity while compact rail mounts stay minimal', () => {
  const source = readRendererFile(path.join('edgeDock', 'dock.js'));
  const { Element } = require('../helpers/notchPanel');
  const document = {};
  const el = (tag, className, value) => {
    const node = new Element(tag, document); node.className = className || '';
    if (value !== undefined) node.textContent = value;
    return node;
  };
  const mounts = [];
  const pluginHost = {
    state: () => ({ title: 'Routes', pluginName: 'Author' }),
    mount(...args) { mounts.push(args); }
  };
  const cardSource = source.slice(source.indexOf('function pluginCard('), source.indexOf('function createDockAccountControl(')).trim();
  const card = Function('el', 'pluginHost', `return (${cardSource})`)(el, pluginHost)({ ref: 'demo/routes' });
  const header = card.querySelector('.edge-dock-card-head');
  const slot = mounts[0][3].headerActions;
  assert.equal(slot.parentNode, header);
  assert.equal(header.querySelector('.edge-dock-stat-caption').textContent, 'Routes');
  assert.equal(header.querySelector('.edge-dock-plugin-owner').textContent, 'Author');
  assert.equal(mounts[0][0], card.querySelector('.edge-dock-plugin-card'));
  assert.equal(mounts[0][3].variant, 'full');
  const railSource = source.slice(source.indexOf('function pluginCellNode('), source.indexOf('function pluginCard(')).trim();
  Function('el', 'pluginHost', 'pluginCellLabel', `return (${railSource})`)(el, pluginHost, () => 'Routes')({ ref: 'demo/routes' });
  assert.deepEqual(mounts[1][3], { variant: 'compact' });
});

test('free drops retain the grab point on either axis and snap only near an edge', () => {
  const area = { x: -1200, y: 40, width: 1200, height: 860 };
  const drop = (x) => edgeDockPlacementForDrop({ workArea: area, pointer: { x, y: 400 }, grabOffsetX: 20, grabOffsetY: 30, cellCount: 3 });
  const free = drop(-600);
  const bounds = edgeDockRailBounds({ workArea: area, ...free, cellCount: 3 });
  assert.equal(bounds.x, -620);
  assert.equal(bounds.y, 370);
  assert.equal(drop(-1180).floatingX, null);
  assert.equal(drop(-20).floatingX, null);
  const resized = edgeDockRailBounds({ workArea: { x: 100, y: 0, width: 700, height: 500 }, ...free, cellCount: 3 });
  assert.ok(resized.x >= 108 && resized.x + resized.width <= 792);
  assert.ok(resized.y >= 8 && resized.y + resized.height <= 492);
});

test('floating placement rejects malformed persisted coordinates and closes its complete outline', () => {
  const { normalizeEdgeDockFloatingX } = require('../../src/electron/edgeDock/geometry');
  for (const input of [undefined, null, '', '0.5', NaN, Infinity, {}, false]) assert.equal(normalizeEdgeDockFloatingX(input), null);
  assert.equal(normalizeEdgeDockFloatingX(0), 0);
  assert.equal(normalizeEdgeDockFloatingX(2), 1);
  const options = { width: 64, height: 300, floating: true, shoulder: 28, radius: 20 };
  const commands = railCommands(options);
  assert.deepEqual(commands, railCommands({ ...options, open: true }));
  assert.deepEqual(commands.at(-1), ['Z']);
  assert.deepEqual(commands[0], ['M', 64, 60]);
  const points = toPolygons(commands)[0];
  assert.equal(Math.min(...points.map(point => point[1])), 28);
  assert.equal(Math.max(...points.map(point => point[1])), 272);
});

for (const platform of ['win32', 'darwin']) {
  test(`${platform} rail schedules drag frames only on Windows and stops after release or native completion`, () => {
    const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
    const source = dock.slice(dock.indexOf('let gesture = null;'), dock.indexOf('function indexFromTarget('));
    const handlers = new Map();
    const rail = { addEventListener: (name, fn) => handlers.set(name, fn), setPointerCapture() {}, classList: { add() {}, remove() {} } };
    const frames = [], starts = [], callbacks = [];
    let acknowledge;
    Function('bridge', 'railNode', 'indexFromTarget', 'DRAG_THRESHOLD_PX', 'state', 'requestAnimationFrame', `${source}; bindRailGestures(railNode);`)(
      {
        dragStart: (...args) => starts.push(args), dragFrame: id => frames.push(id), dragEnd() {},
        dragCaptureLost() {}, onDragEnded: fn => { acknowledge = fn; }
      }, rail, () => 0, 5, { payload: { platform } }, fn => callbacks.push(fn));
    const event = { button: 0, buttons: 1, pointerId: 1, screenX: 10, screenY: 20, clientX: 25, clientY: 40 };
    const start = () => {
      handlers.get('pointerdown')(event);
      assert.equal(callbacks.length, 0, 'a click does not start animation frames');
      handlers.get('pointermove')({ ...event, screenX: 100 });
    };
    const paint = () => callbacks.shift()?.();
    start();
    paint();
    assert.deepEqual(frames, platform === 'win32' ? [starts[0][2]] : []);
    handlers.get('lostpointercapture')(event);
    paint();
    assert.equal(frames.length, platform === 'win32' ? 2 : 0, 'capture loss keeps frames running until main confirms release');
    acknowledge({ gestureId: starts[0][2] });
    paint();
    assert.equal(callbacks.length, 0, 'native completion stops the loop');
    start();
    handlers.get('pointerup')({ ...event, type: 'pointerup' });
    paint();
    assert.equal(callbacks.length, 0, 'renderer release stops the loop');
    assert.equal(frames.length, platform === 'win32' ? 2 : 0, 'no stale frame crosses into another gesture');
  });
}

for (const platform of ['win32', 'darwin']) {
  test(`${platform} card transitions request renderer frames only on Windows`, () => {
    const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
    const source = dock.slice(dock.indexOf('const cardFrames ='), dock.indexOf('let gesture = null;'));
    const frames = [], callbacks = [];
    let motion;
    Function('bridge', 'state', 'window', `${source};`)(
      { cardFrame: id => frames.push(id), onCardMotion: fn => { motion = fn; } },
      { payload: { platform } },
      { TokenMonitorCardMotion: { createCardFrameLoop: options => cardMotionApi.createCardFrameLoop({ ...options, requestFrame: fn => callbacks.push(fn) }) } }
    );
    motion({ motionId: 42, active: true });
    assert.equal(callbacks.length, platform === 'win32' ? 1 : 0, 'only Windows starts a paint loop');
    callbacks.shift()?.();
    assert.deepEqual(frames, platform === 'win32' ? [42] : []);
    motion({ motionId: 42, active: false });
    callbacks.shift()?.();
    assert.deepEqual(frames, platform === 'win32' ? [42] : []);
    assert.equal(callbacks.length, 0, 'the native completion frame stops the loop');

    motion({ motionId: 42, active: true });
    motion({ motionId: 42, active: false });
    motion({ motionId: 43, active: true });
    assert.equal(callbacks.length, platform === 'win32' ? 1 : 0, 'retargeting keeps the pending paint loop');
    callbacks.shift()?.();
    assert.deepEqual(frames, platform === 'win32' ? [42, 43] : []);
    assert.equal(callbacks.length, platform === 'win32' ? 1 : 0, 'the pending callback uses the new motion');
    motion({ motionId: 43, active: false });
    callbacks.shift()?.();
    assert.equal(callbacks.length, 0, 'the retargeted native completion frame stops the loop');
  });
}

for (const eventType of ['lostpointercapture', 'pointercancel']) {
  test(`${eventType} while moving the rail does not end the held native drag`, () => {
    const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
    const source = dock.slice(dock.indexOf('let gesture = null;'), dock.indexOf('function indexFromTarget('));
    const handlers = new Map();
    const rail = { addEventListener: (name, fn) => handlers.set(name, fn), setPointerCapture() {}, classList: { add() {}, remove() {} } };
    const starts = [], ends = [], captureLosses = [];
    let acknowledge;
    const bind = Function('bridge', 'railNode', 'indexFromTarget', 'DRAG_THRESHOLD_PX', 'state', `${source}; return bindRailGestures;`)(
      { dragStart: (...args) => starts.push(args), dragEnd: (...args) => ends.push(args), dragCaptureLost: id => captureLosses.push(id), onDragEnded: fn => { acknowledge = fn; } }, rail, () => 0, 5, { payload: { platform: 'darwin' } });
    bind(rail);
    const event = { button: 0, pointerId: 1, screenX: 10, screenY: 20, clientX: 25, clientY: 40 };
    handlers.get('pointerdown')(event);
    handlers.get(eventType)({ ...event, type: eventType });
    handlers.get('pointermove')({ ...event, screenX: 100 });
    assert.equal(starts.length, 0, 'an interrupted click cannot leave a pending drag');
    handlers.get('pointerdown')(event);
    handlers.get('pointermove')({ ...event, screenX: 100 });
    assert.deepEqual(starts[0].slice(0, 2), [40, 25]);
    handlers.get(eventType)({ ...event, type: eventType });
    assert.equal(ends.length, 0, 'capture loss is not a release');
    assert.deepEqual(captureLosses, [starts[0][2]], 'main receives the matching lost-capture gesture');
    handlers.get('pointerdown')({ ...event, clientX: 8, clientY: 12 });
    handlers.get('pointermove')({ ...event, buttons: 1, screenX: 200 });
    assert.equal(starts.length, 1, 'a new press before native completion cannot replace the active drag');
    handlers.get('pointerdown')({ ...event, pointerId: 2 });
    handlers.get('pointermove')({ ...event, pointerId: 2, buttons: 1, screenX: 200 });
    assert.equal(starts.length, 1, 'another pointer cannot replace the active drag either');
    handlers.get(eventType)({ ...event, pointerId: 2, type: eventType });
    assert.equal(captureLosses.length, 1, 'another pointer cannot report capture loss for this drag');
    acknowledge({ gestureId: starts[0][2] + 1 });
    handlers.get('pointerup')({ ...event, type: 'pointerup', screenX: 110, screenY: 30 });
    assert.deepEqual(ends, [[starts[0][2], { x: 110, y: 30 }]], 'a stale acknowledgement cannot clear the drop at pointerup');
    handlers.get('pointerdown')(event);
    handlers.get('pointermove')({ ...event, screenX: 100 });
    acknowledge({ gestureId: starts[1][2] });
    handlers.get('pointerup')({ ...event, type: 'pointerup' });
    assert.equal(ends.length, 1, 'native completion clears the renderer gesture');
    handlers.get('pointerdown')(event);
    handlers.get('pointermove')({ ...event, screenX: 100, buttons: 1 });
    handlers.get(eventType)({ ...event, type: eventType });
    handlers.get('pointermove')({ ...event, pointerId: 2, buttons: 0 });
    assert.equal(ends.length, 1, 'another pointer cannot finish this drag');
    handlers.get('pointermove')({ ...event, type: 'pointermove', buttons: 0 });
    assert.deepEqual(ends[1], [starts[2][2]], 'an unpressed move confirms release without moving the drop');
    handlers.get('pointermove')({ ...event, type: 'pointermove', buttons: 0 });
    assert.equal(ends.length, 2, 'subsequent hover does not restart the release wait');
    handlers.get('pointerup')({ ...event, type: 'pointerup', screenX: 210, screenY: 40 });
    assert.deepEqual(ends[2], [starts[2][2], { x: 210, y: 40 }], 'the release can still supply its drop position');
  });
}

test('macOS rail forwards pointer reports using the existing bridge without affecting Windows', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const start = dock.indexOf('// On macOS the handle');
  const source = dock.slice(start, dock.indexOf('// The notch window', start));
  for (const platform of ['darwin', 'win32']) {
    const handlers = new Map();
    const reports = [];
    const document = { addEventListener: (name, fn) => handlers.set(name, fn), documentElement: { addEventListener: (name, fn) => handlers.set(name, fn) } };
    Function('surface', 'state', 'document', 'bridge', source)('rail', { payload: { platform } }, document, { pointer: () => reports.push(true) });
    handlers.get('mousemove')?.();
    handlers.get('mouseleave')?.();
    assert.equal(reports.length, platform === 'darwin' ? 2 : 0);
  }
});


test('bubble silhouette moves content and clips it in the same local coordinates', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('function updateShape('), dock.indexOf('// ---- Peek'));
  const style = {}, nodes = [];
  const shapeLayer = { dataset: {}, setAttribute() {}, replaceChildren() {}, append() {} };
  const document = { createElementNS(_namespace, name) {
    const node = { name, attributes: {}, setAttribute(key, value) { this.attributes[key] = value; }, append() {} };
    nodes.push(node);
    return node;
  } };
  const update = Function('surface', 'contentLayer', 'shapeLayer', 'document', 'SVG_NS', `${source}; return updateShape;`)(
    'bubble', { style }, shapeLayer, document, 'svg');
  update({ zoom: 1.25, shape: { key: 'frame-a', width: 365, height: 900, d: 'M 0 100 Z', contentBounds: { y: 100, height: 250 } } });
  assert.equal(style.transform, 'translateY(80px)');
  assert.equal(style.height, '');
  assert.equal(style.clipPath, 'url(#edge-dock-card-clip)');
  assert.equal(nodes.find(node => node.name === 'clipPath').attributes.clipPathUnits, 'userSpaceOnUse');
  assert.equal(nodes.find(node => node.name === 'path').attributes.transform, 'translate(0 -80) scale(0.8)');
  assert.equal(nodes.find(node => node.name === 'path').attributes.d, 'M 0 100 Z');
  nodes.length = 0;
  update({ zoom: 1.25, shape: { key: 'frame-b', width: 365, height: 900, d: 'M 0 150 Z', contentBounds: { y: 150, height: 300 } } });
  assert.equal(style.transform, 'translateY(120px)', 'the complete reading follows the painted frame');
  assert.equal(style.height, '');
  assert.equal(nodes.find(node => node.name === 'path').attributes.d, 'M 0 150 Z');
});

test('shape-only frames preserve the reading destination until its full payload arrives', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const start = dock.indexOf('bridge.onShapeFrame?.(');
  const source = dock.slice(start, dock.indexOf('// A repaint that no push triggers', start));
  const first = { y: 120, height: 280 }, next = { y: 250, height: 164 };
  const state = { payload: { cell: { id: 'claude' }, shape: { contentTarget: first } } };
  let receive, painted;
  Function('bridge', 'surface', 'state', 'root', 'updateShape', source)(
    { onShapeFrame: callback => { receive = callback; } }, 'bubble', state, { dataset: {} }, payload => { painted = payload; });
  receive({ side: 'left', shape: { key: 'moving', contentBounds: { y: 155, height: 249 }, contentTarget: next } });
  assert.equal(painted.shape.key, 'moving');
  assert.equal(state.payload.shape.contentTarget, first, 'an intervening self-repaint must keep the old reading at its own destination');
  state.payload = { cell: { id: 'codex' }, shape: { contentTarget: next } };
  receive({ side: 'left', shape: { key: 'later', contentBounds: { y: 187, height: 221 }, contentTarget: first } });
  assert.equal(state.payload.shape.contentTarget, next);
});

// The page's answer to main asking whether it has painted, on a clock the test turns.
function paintRequestFixture({ sized = true, platform = 'darwin', frames = true } = {}) {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('const FRAME_WAIT_MS'), dock.indexOf('// Main sets the native outline to go with'));
  const clock = { now: 0, timers: new Map(), next: 0 };
  const painted = [];
  const window = { innerWidth: 300, innerHeight: sized ? 200 : 190 };
  let ask;
  const page = Function('query', 'window', 'bridge', 'performance', 'requestAnimationFrame', 'setTimeout', 'clearTimeout',
    `let pendingSystemRender = null; ${source}; return { importing(value) { pendingSystemRender = value; } };`)(
    new URLSearchParams({ platform }), window, { onPaintRequest: callback => { ask = callback; }, windowPainted: token => painted.push([token, clock.now]) },
    { now: () => clock.now }, callback => { if (frames) clock.timers.set(++clock.next, [clock.now + 16, callback]); },
    (callback, ms) => { clock.timers.set(++clock.next, [clock.now + ms, callback]); return clock.next; }, id => clock.timers.delete(id));
  const advance = (ms) => {
    for (const end = clock.now + ms; clock.now < end;) {
      clock.now += 1;
      for (const [id, [at, callback]] of [...clock.timers]) if (at <= clock.now && clock.timers.delete(id)) callback();
    }
  };
  return { page, painted, advance, clock, ask: token => ask({ token, width: 300, height: 200 }) };
}

test('a page has painted two frames after it has the size it was given, or stops waiting for that size', () => {
  const ready = paintRequestFixture();
  ready.ask(1);
  ready.advance(100);
  assert.deepEqual(ready.painted, [[1, 32]]);
  const unsized = paintRequestFixture({ sized: false });
  unsized.ask(1);
  unsized.advance(240);
  assert.deepEqual(unsized.painted, []);
  unsized.advance(100);
  assert.equal(unsized.painted.length, 1);
});

test('a page on Windows gives what it painted the time to reach the screen', () => {
  const { painted, advance, ask } = paintRequestFixture({ platform: 'win32' });
  ask(1);
  advance(95);
  assert.deepEqual(painted, []);
  advance(5);
  assert.deepEqual(painted, [[1, 96]]);
});

test('a page on Windows that gets no frames and never its size answers before main gives up', () => {
  const { painted, advance, ask } = paintRequestFixture({ sized: false, platform: 'win32', frames: false });
  ask(1);
  advance(249);
  assert.deepEqual(painted, []);
  advance(230);
  assert.equal(painted.length, 1, `${painted}`);
});

test('a page on Windows that settles late still waits for its frames', () => {
  const { page, painted, advance, ask } = paintRequestFixture({ platform: 'win32' });
  page.importing({});
  ask(1);
  advance(380);
  page.importing(null);
  advance(95);
  assert.deepEqual(painted, []);
  advance(20);
  assert.equal(painted.length, 1);
});

test('a page still importing its system readings has not painted, however long that takes', () => {
  const { page, painted, advance, ask } = paintRequestFixture();
  page.importing({});
  ask(1);
  advance(400);
  assert.deepEqual(painted, [], 'past the wait for its size too');
  page.importing(null);
  advance(100);
  assert.equal(painted.length, 1, 'and says so once it has');
  const failed = paintRequestFixture();
  failed.page.importing({});
  failed.ask(1);
  failed.advance(1000);
  assert.deepEqual(failed.painted, []);
  assert.equal(failed.clock.timers.size, 0, 'an import that never ends does not keep the page busy');
});

// A card page's own choice of transition, on readings whose animations are held by the test.
function sweepFixture(payload, { reduced = false } = {}) {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('function captureCardSwitch('), dock.indexOf('function animateCardSwitch('));
  const { createCardSwitch } = require('../../src/electron/renderer/cardSwitch');
  const ghosts = new Set(), animations = [], clones = [];
  function card(cellIndex, style = { opacity: '1', transform: 'none', filter: 'none' }) {
    return { dataset: { cellIndex: String(cellIndex) }, computed: style, style: {}, offsetTop: 0, offsetLeft: 0,
      querySelectorAll: () => [], setAttribute() {}, removeAttribute() {},
      cloneNode() { const ghost = card(cellIndex); clones.push(ghost); return ghost; },
      remove() { ghosts.delete(this); },
      animate(frames, timing) {
        let finish, fail;
        const finished = new Promise((yes, no) => { finish = yes; fail = no; });
        finished.catch(() => {});
        const animation = { frames, timing, currentTime: 0, finished, live: true, finish,
          cancel() { this.live = false; fail(new Error('cancelled')); } };
        animations.push(animation);
        return animation;
      } };
  }
  const cardSwitch = createCardSwitch({ contentLayer: { append: ghost => ghosts.add(ghost) }, scrollSelector: '.scroll',
    reducedMotion: () => reduced, isHidden: () => false, readOpacity: node => node.computed.opacity, readStyle: node => node.computed });
  const state = { payload };
  const capture = Function('state', 'cardSwitch', `${source}; return captureCardSwitch;`)(state, cardSwitch);
  const go = (previous, next, { same = false, opening = false } = {}) => {
    const motion = capture(previous, same, opening, next);
    cardSwitch.play(next, motion);
    return motion;
  };
  return { card, go, ghosts, animations, clones };
}

for (const side of ['top', 'bottom']) {
  test(`a reading beside a ${side} rail leaves and arrives the way the pointer went`, async () => {
    for (const [from, to, direction] of [[1, 2, 1], [5, 0, -1], [3, 3, 0]]) {
      const { card, go, ghosts } = sweepFixture({ side, platform: 'darwin' });
      const motion = go(card(from), card(to));
      const { outgoing, incoming } = motion;
      assert.deepEqual([outgoing.timing.duration, incoming.timing.duration], [95, 195]);
      assert.deepEqual(outgoing.frames, [{ opacity: '1', transform: 'translate3d(0px, 0, 0)', filter: 'blur(0px)' },
        { opacity: 0, transform: `translate3d(${-direction * 10}px, 0, 0)`, filter: 'blur(2px)' }]);
      assert.deepEqual(incoming.frames, [{ opacity: 0, transform: `translate3d(${direction * 13}px, 0, 0)`, filter: 'blur(3px)' },
        { opacity: 1, transform: 'translate3d(0px, 0, 0)', filter: 'blur(0px)' }]);
      assert.equal(ghosts.size, 1);
      outgoing.finish();
      await Promise.resolve();
      assert.equal(ghosts.size, 0, 'the old reading is gone while the new one still settles');
      assert.equal(incoming.live, true);
      incoming.finish();
      await Promise.resolve();
      assert.equal(incoming.live, false, 'nothing is held once it has arrived');
    }
  });
}

test('scrubbing along ten cells leaves one old reading at most, and it goes on from where it was', async () => {
  const { card, go, ghosts, animations } = sweepFixture({ side: 'top', platform: 'darwin' });
  let current = card(0);
  for (const index of [1, 2, 3, 4, 5, 6, 7, 8, 9, 8, 7, 6]) {
    const next = card(index);
    const { outgoing } = go(current, next);
    assert.deepEqual(outgoing.frames[0], current.computed.transform === 'none' ? { opacity: '1', transform: 'translate3d(0px, 0, 0)', filter: 'blur(0px)' } : current.computed);
    assert.equal(ghosts.size, 1);
    assert.equal(animations.filter(({ live }) => live).length, 2);
    next.computed = { opacity: '0.4', transform: 'matrix(1, 0, 0, 1, 7, 0)', filter: 'blur(1.8px)' };
    current = next;
    await Promise.resolve();
  }
  for (const animation of animations.filter(({ live }) => live)) animation.finish();
  await new Promise(setImmediate);
  assert.equal(ghosts.size, 0);
  assert.equal(animations.some(({ live }) => live), false);
});

test('a reading repainted on its way in keeps its place, and one opened or without motion just shows', () => {
  const { card, go, ghosts, animations } = sweepFixture({ side: 'bottom', platform: 'darwin' });
  const first = card(1);
  const motion = go(card(0), first);
  const { outgoing } = motion;
  motion.incoming.currentTime = 80;
  assert.equal(go(first, card(1), { same: true }), motion);
  assert.equal(motion.incoming.currentTime, 80);
  assert.equal(motion.incoming.frames[0].transform, 'translate3d(13px, 0, 0)');
  assert.equal(motion.outgoing, outgoing);
  assert.equal(go(card(1), card(4), { opening: true }), null);
  assert.equal(ghosts.size, 0);
  assert.equal(animations.some(({ live }) => live), false);
  const still = sweepFixture({ side: 'bottom', platform: 'darwin' }, { reduced: true });
  assert.equal(still.go(still.card(0), still.card(1)), null);
  assert.equal(still.animations.length, 0);
});

test('on Windows only the new reading moves, without a copy or a blur', async () => {
  const { card, go, ghosts, animations, clones } = sweepFixture({ side: 'top', platform: 'win32' });
  let current = card(6);
  for (const index of [5, 4, 3, 2, 1, 0]) {
    const next = card(index);
    go(current, next);
    assert.equal(animations.filter(({ live }) => live).length, 1);
    current = next;
  }
  assert.deepEqual([clones.length, ghosts.size], [0, 0]);
  assert.deepEqual(animations.at(-1).frames, [{ opacity: 0, transform: 'translate3d(-13px, 0, 0)' }, { opacity: 1, transform: 'translate3d(0px, 0, 0)' }]);
  animations.at(-1).finish();
  await Promise.resolve();
  assert.equal(animations.some(({ live }) => live), false);
});

test('beside a left or right rail the readings still change over in place', () => {
  for (const side of ['left', 'right']) {
    const { card, go } = sweepFixture({ side, platform: 'darwin' });
    const { incoming, outgoing } = go(card(0), card(1));
    assert.deepEqual(incoming.frames, [{ opacity: 0 }, { opacity: 1 }]);
    assert.deepEqual(outgoing.frames, [{ opacity: '1' }, { opacity: 0 }]);
    assert.deepEqual(incoming.timing, { duration: 160, easing: 'ease-in-out', fill: 'both' });
    const windows = sweepFixture({ side, platform: 'win32' });
    assert.equal(windows.go(windows.card(0), windows.card(1)), null);
  }
});

test('whole-card transitions retain repaint progress and clean up interrupted outgoing content', async () => {
  const { createCardSwitch } = require('../../src/electron/renderer/cardSwitch');
  let reduced = false;
  const document = { visibilityState: 'visible' };
  const ghosts = new Set();
  function node(opacity = '1', scroll = 0, top = 0, left = 0, marginLeft = 0) {
    const list = { scrollTop: scroll };
    const value = { style: {}, opacity, offsetLeft: left, offsetTop: top, attributes: {}, animations: [],
      querySelectorAll: selector => selector === '.scroll' ? [list] : [],
      cloneNode: () => node(opacity, 0, top, left, marginLeft),
      getBoundingClientRect() {
        return { top, bottom: top + 120, left: this.style.position === 'absolute'
          ? parseFloat(this.style.left) + parseFloat(this.style.margin ?? marginLeft) : left };
      },
      setAttribute(name, text) { this.attributes[name] = text; },
      removeAttribute(name) { delete this.attributes[name]; },
      remove() { ghosts.delete(this); this.removed = true; },
      animate(frames, timing) {
        let resolve, reject;
        const finished = new Promise((yes, no) => { resolve = yes; reject = no; });
        // Browsers create the finished promise lazily; observe this eager fake.
        finished.catch(() => {});
        const animation = { frames, timing, currentTime: 0, finished,
          cancel() { this.cancelled = true; reject(new Error('cancelled')); },
          finish() { resolve(); } };
        this.animations.push(animation);
        return animation;
      }
    };
    return value;
  }
  const shared = createCardSwitch({ contentLayer: { append: ghost => ghosts.add(ghost) }, scrollSelector: '.scroll',
    reducedMotion: () => reduced, isHidden: () => document.visibilityState === 'hidden', readOpacity: card => card.opacity });
  const api = { captureCardSwitch: shared.capture, animateCardSwitch: shared.play, clearCardSwitch: shared.cancel };
  // The left sidebar's offsetLeft already includes its CSS margin-left.
  const leftCard = node('1', 0, 0, 12, 12);
  const leftMotion = api.captureCardSwitch(leftCard, false);
  api.animateCardSwitch(node('1', 0, 0, 12, 12), leftMotion);
  assert.equal(leftMotion.ghost.getBoundingClientRect().left, leftCard.getBoundingClientRect().left,
    'an outgoing left-sidebar card must retain its screen position without counting margin twice');
  api.clearCardSwitch();
  const first = node('1', 37), next = node();
  const motion = api.captureCardSwitch(first, false);
  api.animateCardSwitch(next, motion);
  assert.equal(ghosts.size, 1);
  assert.equal(motion.ghost.inert, true);
  assert.equal(motion.ghost.attributes['aria-hidden'], 'true');
  assert.equal(motion.ghost.style.pointerEvents, 'none');
  assert.equal(motion.ghost.querySelectorAll('.scroll')[0].scrollTop, 37);
  assert.deepEqual(next.animations[0].frames, [{ opacity: 0 }, { opacity: 1 }]);
  assert.equal(next.animations[0].timing.duration, 160);
  assert.equal(next.animations[0].timing.delay, undefined, 'both readings start together');
  const originalIncoming = motion.incoming, outgoing = motion.outgoing;
  originalIncoming.currentTime = 80;
  const repaint = api.captureCardSwitch(next, true);
  api.animateCardSwitch(node(), repaint);
  assert.equal(repaint, motion);
  assert.equal(repaint.incoming.currentTime, 80, 'a live repaint does not restart or snap the fade');
  assert.equal(repaint.outgoing, outgoing, 'the outgoing content keeps its original deadline');
  assert.equal(originalIncoming.cancelled, true);
  outgoing.finish();
  await Promise.resolve();
  const rapid = api.captureCardSwitch(node('0.4'), false);
  api.animateCardSwitch(node(), rapid);
  await Promise.resolve();
  assert.equal(ghosts.size, 1, 'an older completion cannot remove the latest transition');
  assert.equal(rapid.ghost.removed, undefined);
  assert.equal(rapid.outgoing.frames[0].opacity, '0.4', 'a rapid switch starts from the painted opacity');
  rapid.outgoing.finish();
  await Promise.resolve();
  assert.equal(ghosts.size, 0);
  assert.equal(rapid.incoming.cancelled, true, 'finishing releases the animation effect');
  // Native opacity is zero between hovers, but the page stays visible.
  // Reopening must discard the previous card instead of crossfading it back in.
  assert.equal(document.visibilityState, 'visible');
  assert.equal(api.captureCardSwitch(first, false, true), null, 'reopening never fades in the previous card');
  const pendingReopen = api.captureCardSwitch(first, false);
  api.animateCardSwitch(next, pendingReopen);
  assert.equal(api.captureCardSwitch(next, false, true), null, 'a new opening has no outgoing card');
  assert.equal(ghosts.size, 0);
  assert.equal(pendingReopen.incoming.cancelled, true);
  reduced = true;
  assert.equal(api.captureCardSwitch(first, false), null);
  reduced = false;
  document.visibilityState = 'hidden';
  assert.equal(api.captureCardSwitch(first, false), null, 'reopening starts without stale outgoing content');
  document.visibilityState = 'visible';
  for (const top of [504, -504, 120, -120]) {
    const pending = api.captureCardSwitch(first, false);
    api.animateCardSwitch(next, pending);
    assert.equal(api.captureCardSwitch(node('1', 0, top), false), null, 'interrupted fades hand off directly regardless of reading distance');
    assert.equal(ghosts.size, 0, 'a direct switch also clears any interrupted outgoing copy');
    assert.equal(pending.incoming.cancelled, true);
  }
  for (const elapsed of [0, 16, 40]) {
    const incoming = node();
    const pending = api.captureCardSwitch(first, false);
    api.animateCardSwitch(incoming, pending);
    pending.incoming.currentTime = elapsed;
    pending.outgoing.currentTime = elapsed;
    incoming.opacity = elapsed === 0 ? '0' : elapsed === 16 ? '0.0197225' : '0.129162';
    const latest = node();
    const interrupted = api.captureCardSwitch(incoming, false);
    assert.equal(interrupted, null, 'rapid selection displays the latest reading directly, without another fade from zero');
    api.animateCardSwitch(latest, interrupted);
    assert.equal(latest.animations.length, 0);
    assert.equal(ghosts.size, 0, 'interruption leaves no outgoing copy');
    assert.equal(pending.incoming.cancelled, true);
    assert.equal(pending.outgoing.cancelled, true);
    await Promise.resolve();
  }
});

for (const platform of ['win32', 'darwin']) for (const kind of ['provider', 'stat']) {
  for (const acknowledgeImmediately of [false, true]) {
    test(`switching plugin → ${kind} → plugin commits the live card (${platform}, ${acknowledgeImmediately ? 'placed' : 'awaiting size'})`, async () => {
      const { Element } = require('../helpers/notchPanel');
      class CardElement extends Element {
        querySelectorAll(selector) {
          const exclude = selector.match(/^(.*):not\(\[([^=]+)="([^"]+)"\]\)$/);
          if (exclude) return super.querySelectorAll(exclude[1]).filter(node => node.getAttribute(exclude[2]) !== exclude[3]);
          return super.querySelectorAll(selector);
        }
        cloneNode(deep) {
          const clone = new CardElement(this.tagName, this.ownerDocument);
          clone.className = this.className;
          Object.assign(clone.dataset, this.dataset);
          Object.assign(clone.attributes, this.attributes);
          Object.assign(clone.style, this.style);
          clone.value = this.value;
          if (deep) clone.append(...this.children.map(child => child.cloneNode(true)));
          return clone;
        }
        getBoundingClientRect() { return { height: this.classList.contains('edge-dock-card-plugin') ? 180 : 240 }; }
        animate() {
          let finish, cancel;
          const finished = new Promise((resolve, reject) => { finish = resolve; cancel = () => reject(new Error('cancelled')); });
          finished.catch(() => {});
          const animation = { finished, finish, cancel, currentTime: 0 };
          (this.animations ||= []).push(animation);
          return animation;
        }
      }
      const document = { visibilityState: 'visible', createElement: tag => new CardElement(tag, document) };
      const el = (tag, className, text) => {
        const node = document.createElement(tag); node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      };
      const root = el('main', ''), contentLayer = el('div', ''), stagingLayer = el('div', '');
      root.append(contentLayer, stagingLayer);
      const reports = [], painted = [];
      let mounts = 0;
      const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
      const source = dock.slice(dock.indexOf('const cardSwitch ='), dock.indexOf('const bubbleSizeObserver ='));
      const pluginSource = dock.slice(dock.indexOf('function pluginCard('), dock.indexOf('function createDockAccountControl('));
      const { renderBubble } = Function('deps', `
        const window = { TokenMonitorDomReconcile: { create: () => ({ reconcile: (_previous, next) => next }) }, TokenMonitorCardLayout: deps.cardLayoutApi, TokenMonitorCardSwitch: {
          createCardSwitch: options => deps.cardSwitchApi.createCardSwitch({ ...options,
            isHidden: () => false, readOpacity: () => '1' })
        } };
        const { document, el, root, contentLayer, stagingLayer, bridge, pluginHost } = deps;
        const state = { payload: { platform: deps.platform } };
        const surface = 'bubble', CARD_SCROLL_SELECTOR = '.edge-dock-accounts, .edge-dock-session-list', BREAKDOWN_VISIBLE_ROWS = 6;
        const prefersReducedMotion = () => false, requestAnimationFrame = () => {};
        const animateSessionActivity = () => {};
        const overflowText = { refresh() {}, preserveReading() {} };
        const cardResetAnimator = { capture() {}, animate() {} };
        const pluginContent = null, bubbleSizeObserver = null;
        const dockHistory = null;
        let observedResizableCard = null;
        const providerCard = cell => el('section', 'edge-dock-card', cell.id), statCard = providerCard;
        const detachedSpendTooltip = null;
        ${pluginSource}
        ${source}
        return { renderBubble };
      `)({ platform, cardLayoutApi, cardSwitchApi: require('../../src/electron/renderer/cardSwitch'), document, el, root, contentLayer, stagingLayer,
        bridge: { reportBubbleSize: (id, height) => reports.push({ id, height }), bubblePainted: (reveal, id) => painted.push([reveal, id]) },
        pluginHost: { state: () => ({ title: 'Plugin reading' }), mount: body => { mounts++; body.textContent = 'Live plugin content'; } }
      });
      const plugin = { id: 'plugin', kind: 'plugin', ref: 'fixture/view' };
      const other = { id: kind, kind };
      const paint = (cell, placed) => renderBubble({ side: 'right', cell, placed });
      paint(plugin, { cellId: plugin.id, height: 180 });
      const original = contentLayer.children[0];
      paint(other, { cellId: other.id, height: 240 });
      const ghost = contentLayer.children[1];
      if (platform === 'win32') assert.equal(ghost, undefined, 'never overlay the previous reading');
      else {
        assert.equal(ghost.dataset.cellId, plugin.id);
        assert.equal(ghost.classList.contains('edge-dock-card-plugin'), true);
        assert.equal(ghost.getAttribute('aria-hidden'), 'true');
        assert.equal(ghost.inert, true);
      }

      paint(plugin, acknowledgeImmediately ? { cellId: plugin.id, height: 180 } : { cellId: other.id, height: 240 });
      if (!acknowledgeImmediately) {
        assert.equal(contentLayer.children[0].dataset.cellId, other.id, 'keep the placed card until size confirmation');
        assert.equal(stagingLayer.children[0]?.dataset.cellId, plugin.id, 'build a real plugin card, not retain its fading clone');
        assert.deepEqual(reports, [{ id: plugin.id, height: 180 }]);
        paint(plugin, { cellId: plugin.id, height: 180 });
      }
      const active = contentLayer.children[0];
      assert.equal(active.dataset.cellId, plugin.id, 'the selected plugin must replace the provider/stat card');
      assert.notEqual(active, ghost);
      assert.notEqual(active, original);
      assert.equal(active.inert, undefined);
      assert.ok(active.textContent.includes('Live plugin content'));
      const mounted = mounts;
      paint(plugin, { cellId: plugin.id, height: 180 });
      assert.equal(contentLayer.children[0], active, 'normal live-plugin retention still preserves its mount');
      assert.equal(mounts, mounted);
      renderBubble({ side: 'right', cell: plugin, cellIndex: 1, placed: { cellId: plugin.id, height: 180 } });
      assert.equal(contentLayer.children[0], active);
      assert.equal(active.dataset.cellIndex, '1', 'it knows its place once cells before it are gone');
      await Promise.resolve();
      assert.deepEqual(contentLayer.children, [active], 'rapid selection cancels the outgoing copy without removing the live plugin');
      await new Promise(resolve => setTimeout(resolve, 60));
      renderBubble({ side: 'right', cell: plugin, reveal: 1, placed: { cellId: plugin.id, height: 180 } });
      painted.length = 0;
      renderBubble({ side: 'right', cell: plugin, reveal: 2, placed: { cellId: plugin.id, height: 180 } });
      assert.equal(contentLayer.children[0], active, 'reopening retains the selected plugin mount');
      assert.notEqual(active.style.visibility, 'hidden', 'retained plugin content is restored on reopening');
      assert.equal(mounts, mounted);
      renderBubble({ side: 'right', cell: plugin, reveal: 2, placed: { cellId: plugin.id, height: 180 } });
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.deepEqual(painted, [[2, plugin.id]], 'only the latest commit of the reopened plugin reports its reveal painted');
    });
  }
}

test('detail tooltip flipping uses the painted card top in CSS pixels', () => {
  const { detailTooltipOpensBelow } = require('../../src/electron/renderer/limits/windowsView');
  const source = fs.readFileSync(path.join(rendererDir, 'limits/windowsView.js'), 'utf8');
  const body = source.slice(source.indexOf('function attachLimitDetailTooltip('), source.indexOf('// Entries are rows'));
  for (const zoom of [1, 1.25]) {
    for (const cardY of [0, 400]) {
      for (const triggerY of [50, 150]) {
        const events = {}, flips = [];
        const attach = Function('deps', 'tooltipHost', 'positionCenteredDetailTooltip', 'detailTooltipOpensBelow',
          `let tooltipAnchorSeq = 0; ${body}; return attachLimitDetailTooltip;`)(
          { tooltipTop: () => cardY / zoom }, { markOpened() {}, release() {} }, () => {}, detailTooltipOpensBelow);
        const wrap = { setAttribute() {}, style: { setProperty() {} }, classList: { add() {} }, isConnected: true,
          getBoundingClientRect: () => ({ top: (cardY + triggerY) / zoom }), addEventListener: (name, fn) => { events[name] = fn; } };
        const tooltip = { style: { setProperty() {} }, setAttribute() {}, childElementCount: 1, offsetHeight: 120 / zoom,
          showPopover() {}, classList: { toggle: (_name, below) => flips.push(below) } };
        attach(wrap, tooltip); events.pointerenter();
        assert.deepEqual(flips, [triggerY < 120 + 8 * zoom]);
      }
    }
  }
});


test('an open spend tooltip moves to a popup when the card shrinks without changing its entries', () => {
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const source = dock.slice(dock.indexOf('function cardTooltipTop()'), dock.indexOf('function createCardWindowsView('));
  const entries = [['Week', '$1.44']];
  const payload = { cell: { id: 'thirdparty' }, shape: { contentBounds: { y: 0, height: 150 } } };
  const shown = [];
  const spend = Function('state', 'surface', 'bridge', 'document', 'window', 'getComputedStyle',
    `${source}; return detachedSpendTooltip;`)(
    { payload }, 'bubble', { showSpendTooltip: value => shown.push(value), hideSpendTooltip() {} },
    { documentElement: { clientWidth: 280 } }, { TokenMonitorDomReconcile: { data: () => entries } }, () => ({}));
  const anchor = { getBoundingClientRect: () => ({ x: 150, y: 60, width: 14, height: 14 }) };
  const tooltip = {
    getBoundingClientRect: () => ({ top: 80, bottom: 120, left: 100, right: 160 }),
    classList: { contains: () => true }
  };
  const measure = () => spend.openIfClipped(anchor, tooltip, entries, false, measure);
  assert.equal(measure(), false);
  payload.shape.contentBounds.height = 110;
  spend.sync({ contains: node => node === anchor });
  assert.deepEqual(shown.map(value => value.entries), [entries]);
  payload.appearance = { themeColors: { bg: '#f6f7f9' } };
  spend.sync({ contains: node => node === anchor });
  spend.sync({ contains: node => node === anchor });
  assert.equal(shown.length, 2);
  assert.deepEqual(shown[1], { ...shown[0], update: true });
});

test('a fixed third-party headline keeps sibling accounts in the card and never switches on failure', () => {
  const money = (accountKey, amount, extra = {}) => provider('thirdparty', {
    accountKey, windows: [{ kind: 'billing', metric: 'credits', remaining: amount, currency: 'USD', showMeter: false }], ...extra
  });
  const selected = money('chosen', 21.53);
  const sibling = money('sibling', 0.18);
  const item = { type: 'limit', provider: 'thirdparty', accountMode: 'specific', accountKey: 'chosen' };
  const build = (records, patch = {}) => buildEdgeDockCells({ limits: { providers: records } }, { items: [{ ...item, ...patch }] })[0];
  const fixed = build([sibling, selected]);
  assert.equal(fixed.credits.amount, 21.53);
  assert.equal(fixed.remainingPercent, null);
  assert.equal(fixed.accounts.length, 2);
  assert.equal(build([selected, sibling], { accountMode: 'lowest' }).credits.amount, 0.18);
  for (const status of ['unauthorized', 'unavailable']) {
    const failed = build([sibling, { ...selected, status, windows: [] }]);
    assert.equal(failed.status, 'error');
    assert.equal(failed.credits, null);
    assert.equal(failed.remainingPercent, null);
  }
  const stale = build([sibling, { ...selected, stale: true }]);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.credits, null);
  for (const records of [[sibling], []]) {
    const missing = build(records);
    assert.equal(missing.status, 'error');
    assert.equal(missing.credits, null);
  }
  const hidden = build([selected, sibling], { hiddenAccounts: ['chosen'] });
  assert.equal(hidden.credits, null);
  assert.equal(hidden.accounts.length, 1);
  assert.equal(build([money('', 99), sibling], { accountKey: '' }).credits, null);
  assert.equal(build([selected, sibling], { accountKey: 'sibling' }).credits.amount, 0.18);
});

test('a fixed third-party account owns quota selection as well as its balance', () => {
  const chosen = provider('thirdparty', { accountKey: 'chosen', windows: [
    { kind: 'weekly', label: 'Weekly', remainingPercent: 80 },
    { kind: 'billing', metric: 'credits', remaining: 20, showMeter: false }
  ] });
  const sibling = provider('thirdparty', { accountKey: 'sibling', windows: [{ kind: 'weekly', label: 'Weekly', remainingPercent: 5 }] });
  const [cell] = buildEdgeDockCells({ limits: { providers: [sibling, chosen] } }, {
    items: [{ type: 'limit', provider: 'thirdparty', accountMode: 'specific', accountKey: 'chosen' }]
  });
  assert.equal(cell.remainingPercent, 80);
  assert.equal(cell.credits, null);
  assert.equal(cell.accounts.length, 2);
});

test('third-party headline account settings survive normalization without changing other providers', () => {
  const [item] = normalizeEdgeDockItems([{ type: 'limit', provider: 'thirdparty', accountMode: 'specific', accountKey: '  sha256:chosen  ' }]);
  assert.equal(item.accountMode, 'specific');
  assert.equal(item.accountKey, 'sha256:chosen');
  assert.deepEqual(normalizeEdgeDockItems([item]), [item]);
  const [legacy] = normalizeEdgeDockItems([{ type: 'limit', provider: 'thirdparty' }]);
  assert.equal(legacy.accountMode, 'lowest');
  assert.equal(legacy.accountKey, '');
  assert.equal(normalizeEdgeDockItems([{ type: 'limit', provider: 'thirdparty', accountKey: {} }])[0].accountKey, '');
  assert.equal(normalizeEdgeDockItems([{ type: 'limit', provider: 'thirdparty', accountKey: 'x'.repeat(201) }])[0].accountKey.length, 200);
  const [codex, claude] = normalizeEdgeDockItems([
    { type: 'limit', provider: 'codex', accountMode: 'specific', accountKey: 'chosen' },
    { type: 'limit', provider: 'claude', accountMode: 'specific', accountKey: 'chosen' }
  ]);
  assert.equal(codex.accountMode, 'active');
  assert.equal(claude.accountMode, 'lowest');
  assert.equal(Object.hasOwn(codex, 'accountKey'), false);
});

test('detail size defaults to the fitted rail and validates its independent custom scale', () => {
  assert.equal(normalizeEdgeDockBubbleSize(undefined), 'inherit');
  assert.equal(normalizeEdgeDockBubbleSize('invalid'), 'inherit');
  assert.equal(normalizeEdgeDockBubbleSize('custom'), 'custom');
  assert.equal(edgeDockBubbleScale({ edgeDockSize: 'small' }), 0.85);
  assert.equal(edgeDockBubbleScale({ edgeDockBubbleSize: 'inherit' }, 0.9), 0.9);
  assert.equal(edgeDockBubbleScale({ edgeDockBubbleSize: 'large' }, 0.9), 1.25);
  assert.equal(edgeDockBubbleScale({ edgeDockBubbleSize: 'custom', edgeDockBubbleCustomScale: 1.234 }), 1.25);
  assert.equal(edgeDockBubbleScale({ edgeDockBubbleSize: 'custom', edgeDockBubbleCustomScale: 9 }), 1.5);
});

test('a remotely delegated session folds into its parent row, which keeps the device it started on', () => {
  const at = new Date().toISOString();
  const session = (client, id, deviceId, extra) => ({ client, sessionId: id, title: id, totalTokens: 10, costUsd: 1, models: { a: 10 },
    lastUsedAt: at, turnEnded: false, sourceDevice: { deviceId, name: deviceId }, ...extra });
  const rows = edgeDockPresentation.recentSessionRows({ localDeviceId: 'mac', periods: { today: { sessions: {} }, month: { sessions: {
    'claude:main': session('claude', 'main', 'mac', { t3ThreadId: 'thread-main' }),
    'codex:helper': session('codex', 'helper', 'pc', { t3ThreadId: 'thread-helper', t3ParentThreadId: 'thread-main' })
  } } } }, 5, { localDeviceId: 'mac' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].totalTokens, 20);
  assert.equal(rows[0].remoteDevice, undefined);
  assert.equal(rows[0].groupRows[1].remoteDevice?.deviceId, 'pc');
});

test('in-card view switches and session family toggles reuse card motion and spring sizing', async () => {
  const { Element } = require('../helpers/notchPanel');
  const domReconcile = require('../../src/electron/renderer/domReconcile');
  class MotionElement extends Element {
    get open() { return Object.hasOwn(this.attributes, 'open'); }
    set open(value) {
      if (value) this.setAttribute('open', '');
      else this.removeAttribute('open');
    }
    get isConnected() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur === root;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(selector) {
      const selectors = selector.split(',').map(s => s.trim());
      const matches = (node, sel) => {
        if (sel === 'details.edge-dock-session-family[data-key]') {
          return node.localName === 'details' && node.classList.contains('edge-dock-session-family') && node.dataset.key !== undefined;
        }
        if (sel === '[id]') return node.getAttribute('id') !== null;
        if (sel === 'system-meter') return node.localName === 'system-meter';
        if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
        return false;
      };
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (selectors.some(sel => matches(child, sel))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    cloneNode(deep) {
      const clone = new MotionElement(this.localName, this.ownerDocument);
      clone.className = this.className;
      Object.assign(clone.dataset, this.dataset);
      for (const [name, value] of Object.entries(this.attributes)) {
        if (name !== 'class' && !name.startsWith('data-')) clone.setAttribute(name, value);
      }
      for (const key of this.style) clone.style.setProperty(key, this.style.getPropertyValue(key));
      clone.value = this.value;
      clone._height = this._height;
      clone._top = this._top;
      clone._left = this._left;
      clone._width = this._width;
      if (deep) clone.append(...this.children.map(child => child.cloneNode(true)));
      return clone;
    }
    getBoundingClientRect() {
      if (this._height !== undefined) return { top: this._top || 0, left: this._left || 0, width: this._width || 252, height: this._height };
      let sum = 0;
      for (const child of this.children) {
        if (child.style?.position === 'absolute') continue;
        if (this.localName === 'details' && !this.open && child.localName !== 'summary') continue;
        sum += child.getBoundingClientRect().height;
      }
      return { top: this._top || 0, left: this._left || 0, width: this._width || 252, height: sum };
    }
    animate(frames, options) {
      let resolveFinish, rejectFinish;
      const finished = new Promise((resolve, reject) => { resolveFinish = resolve; rejectFinish = reject; });
      finished.catch(() => {});
      const animation = {
        frames, options, finished, cancelled: false,
        finish() { resolveFinish(); },
        cancel() { this.cancelled = true; rejectFinish(new Error('cancelled')); }
      };
      // Apply initial animated height so settledDelta observes frame-0 geometry.
      if (frames?.[0]?.height !== undefined) this._height = parseFloat(frames[0].height);
      (this.animations ||= []).push(animation);
      return animation;
    }
  }

  let root;
  const dock = readRendererFile(path.join('edgeDock', 'dock.js'));
  const motionSource = dock.slice(dock.indexOf('// In-card transitions'), dock.indexOf('const dockHistory ='));
  const renderSource = dock.slice(dock.indexOf('const bubbleLayout ='), dock.indexOf('const bubbleSizeObserver ='));
  const commitSource = dock.slice(dock.indexOf('function commitCard('), dock.indexOf('// The period card'));

  function setup(platform, reduced = false) {
    const document = { createElement: tag => new MotionElement(tag, document) };
    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    root = el('main', '');
    const contentLayer = el('div', ''), stagingLayer = el('div', '');
    root.append(contentLayer, stagingLayer);
    const reports = [], switches = [];
    const expandedSessionGroups = new Set();
    const state = { payload: null, breakdownMode: 'tools' };
    const buildStatCard = (cell) => {
      const card = el('section', 'edge-dock-card');
      if (cell.metric === 'sessions') {
        const list = el('div', 'edge-dock-session-list');
        for (const item of cell.sessions) {
          const family = el('details', 'edge-dock-session-family');
          family.dataset.key = item.key;
          family.open = expandedSessionGroups.has(`sessions|${item.key}`);
          const summary = el('summary', 'edge-dock-session', item.key);
          summary._height = 40;
          family.append(summary);
          if (family.open) {
            const nested = el('div', 'edge-dock-sessions is-plain');
            nested._height = item.nestedHeight;
            family.append(nested);
          }
          list.append(family);
        }
        card.append(list);
        return card;
      }
      card.dataset.viewMode = state.breakdownMode;
      const head = el('header', 'edge-dock-card-head is-breakdown');
      head._height = 30;
      const body = el('div', 'edge-dock-accounts edge-dock-clients');
      body.dataset.domKind = state.breakdownMode;
      body._top = 40;
      body._left = 14;
      body._width = 252;
      body._height = state.breakdownMode === 'models' ? cell.modelsHeight : cell.toolsHeight;
      card.append(head, body);
      return card;
    };
    const api = Function('deps', `
      const window = { TokenMonitorCardLayout: deps.cardLayoutApi, TokenMonitorDomReconcile: deps.domReconcile };
      const { document, el, root, contentLayer, stagingLayer, bridge, state, expandedSessionGroups, buildStatCard } = deps;
      const surface = 'bubble';
      const HISTORY_MOTION = { duration: 260, easing: 'cubic-bezier(0.2, 0, 0, 1)' };
      const historyMotions = new Set();
      const dockHistory = null;
      const prefersReducedMotion = () => deps.reduced();
      const sessionGroupExpansionKey = key => \`\${state.payload?.cell?.id || ''}|\${key}\`;
      const overflowText = { refresh() {} };
      const cardResetAnimator = { capture() {}, animate() {} };
      const pendingResetSnapshots = new WeakMap();
      const cardDom = deps.domReconcile.create();
      const clearCardSwitch = () => {};
      const captureCardSwitch = (_prev, same) => { deps.switches.push(same); return null; };
      const animateCardSwitch = () => {};
      const animateSessionActivity = () => {};
      const requestAnimationFrame = () => {};
      const fitCardTotal = () => {}, clampBreakdownList = () => {}, reserveAccountHeight = () => {};
      const pluginContent = null, bubbleSizeObserver = null, detachedSpendTooltip = null;
      let observedResizableCard = null;
      const providerCard = buildStatCard, statCard = buildStatCard;
      ${motionSource}
      ${commitSource}
      ${renderSource}
      return { renderBubble, cardInnerMotion };
    `)({
      cardLayoutApi, domReconcile, document, el, root, contentLayer, stagingLayer, state, expandedSessionGroups,
      buildStatCard, switches, reduced: () => reduced,
      bridge: { reportBubbleSize: (cellId, height, anchored, animating) => reports.push({ cellId, height, anchored, animating }) }
    });
    return { ...api, contentLayer, state, reports, switches, expandedSessionGroups };
  }

  // 1. View switch (Tools -> Models -> Tools) keeps card shell in place, animates body + spring sizing.
  for (const platform of ['darwin', 'win32']) {
    const env = setup(platform);
    const today = { id: 'today', kind: 'stat', metric: 'today', toolsHeight: 160, modelsHeight: 260 };
    env.state.payload = { side: 'right', platform, cell: today, reveal: 1, placed: { cellId: 'today', height: 190 } };
    env.renderBubble(env.state.payload);
    const cardNode = env.contentLayer.children[0];
    const headNode = cardNode.children[0];
    env.reports.length = 0;

    env.state.breakdownMode = 'models';
    env.renderBubble(env.state.payload);
    assert.equal(env.contentLayer.children[0], cardNode, 'view switch reconciles the card shell in place');
    assert.equal(cardNode.children[0], headNode, 'header and switcher stay mounted across view switches');
    const incoming = cardNode.querySelector('.edge-dock-clients');
    assert.equal(incoming.animations.length, 1);
    assert.deepEqual(incoming.animations[0].frames, [{ opacity: 0 }, { opacity: 1 }]);
    const ghosts = cardNode.children.filter(node => node.getAttribute('aria-hidden') === 'true');
    if (platform === 'win32') assert.equal(ghosts.length, 0, 'Windows skips outgoing view clones');
    else {
      assert.equal(ghosts.length, 1, 'macOS crossfades the outgoing view body');
      assert.deepEqual(ghosts[0].animations[0].frames, [{ opacity: '1' }, { opacity: 0 }]);
    }
    assert.deepEqual(env.reports, [{ cellId: 'today', height: 290, anchored: true, animating: true }]);

    // ACK keeps any active ghost attached and avoids a second size report.
    env.state.payload = { ...env.state.payload, placed: { cellId: 'today', height: 290, historyAnchor: 190 } };
    env.renderBubble(env.state.payload);
    assert.equal(env.reports.length, 1);
    if (platform === 'darwin') {
      ghosts[0].animations[0].finish();
      await Promise.resolve();
      assert.equal(cardNode.children.filter(node => node.getAttribute('aria-hidden') === 'true').length, 0);
    }

    // Switching back crossfades cleanly while staying anchored.
    env.state.breakdownMode = 'tools';
    env.renderBubble(env.state.payload);
    assert.deepEqual(cardNode.querySelector('.edge-dock-clients').animations[0].frames, [{ opacity: 0 }, { opacity: 1 }]);
    assert.deepEqual(env.reports.at(-1), { cellId: 'today', height: 190, anchored: true, animating: true });
  }

  // Equal-height view switch animates the body without an unnecessary bubble resize IPC.
  {
    const env = setup('darwin');
    const equal = { id: 'today', kind: 'stat', metric: 'today', toolsHeight: 200, modelsHeight: 200 };
    env.state.payload = { side: 'right', platform: 'darwin', cell: equal, reveal: 1, placed: { cellId: 'today', height: 230 } };
    env.renderBubble(env.state.payload);
    env.reports.length = 0;
    env.state.breakdownMode = 'models';
    env.renderBubble(env.state.payload);
    assert.deepEqual(env.reports, [], 'same-height view switch skips bubble resize IPC');
    assert.equal(env.contentLayer.children[0].querySelector('.edge-dock-clients').animations.length, 1);
  }

  // 2. Session family expand/collapse unfolds/folds height smoothly and reports settled size for the spring.
  {
    const env = setup('darwin');
    const sessions = { id: 'sessions', kind: 'stat', metric: 'sessions', sessions: [{ key: 'grok', nestedHeight: 120 }] };
    env.state.payload = { side: 'right', platform: 'darwin', cell: sessions, reveal: 1, placed: { cellId: 'sessions', height: 40 } };
    env.renderBubble(env.state.payload);
    env.reports.length = 0;

    // Expand: unfolds from 0 -> 120 while reporting settled height 160 immediately.
    env.expandedSessionGroups.add('sessions|grok');
    env.renderBubble(env.state.payload);
    const cardNode = env.contentLayer.children[0];
    const family = cardNode.querySelector('details.edge-dock-session-family[data-key]');
    const nested = family.children[1];
    assert.equal(nested.animations.length, 1);
    assert.equal(nested.animations[0].frames[0].height, '0px');
    assert.equal(nested.animations[0].frames[1].height, '120px');
    assert.deepEqual(env.reports, [{ cellId: 'sessions', height: 160, anchored: true, animating: true }]);

    // Finish unfold and acknowledge placement.
    nested._height = 120;
    nested.animations[0].finish();
    await Promise.resolve();
    env.state.payload = { ...env.state.payload, placed: { cellId: 'sessions', height: 160, historyAnchor: 40 } };
    env.reports.length = 0;

    // Collapse: keeps <details open data-folding="true"> with folding ghost, reports settled 40 immediately.
    env.expandedSessionGroups.delete('sessions|grok');
    env.renderBubble(env.state.payload);
    assert.equal(family.open, true, 'family stays open while its folding copy collapses');
    assert.equal(family.dataset.folding, 'true');
    const foldGhost = family.children[1];
    assert.equal(foldGhost.getAttribute('aria-hidden'), 'true');
    assert.equal(foldGhost.animations[0].frames[0].height, '120px');
    assert.equal(foldGhost.animations[0].frames[1].height, '0px');
    assert.deepEqual(env.reports, [{ cellId: 'sessions', height: 40, anchored: true, animating: true }]);

    // Interrupt mid-fold: re-expanding starts from the ghost's live height rather than snapping to 0.
    foldGhost._height = 55;
    env.expandedSessionGroups.add('sessions|grok');
    env.renderBubble({ ...env.state.payload, placed: { cellId: 'sessions', height: 40, historyAnchor: 40 } });
    assert.equal(foldGhost.animations[0].cancelled, true);
    assert.equal(family.dataset.folding, undefined);
    const resumed = family.children[1];
    assert.equal(resumed.animations[0].frames[0].height, '55px');
    assert.equal(resumed.animations[0].frames[1].height, '120px');

    // Finish and collapse cleanly to completion.
    resumed._height = 120;
    resumed.animations[0].finish();
    await Promise.resolve();
    env.state.payload = { ...env.state.payload, placed: { cellId: 'sessions', height: 160, historyAnchor: 40 } };
    env.expandedSessionGroups.delete('sessions|grok');
    env.renderBubble(env.state.payload);
    const finalGhost = family.children[1];
    finalGhost.animations[0].finish();
    await Promise.resolve();
    assert.equal(family.open, false, 'family closes once its fold completes');
    assert.equal(family.dataset.folding, undefined);
    assert.equal(family.children.length, 1, 'folding ghost is removed on completion');
  }

  // Reduced motion skips WAAPI animations and ghosts while still reporting size updates.
  {
    const env = setup('darwin', true);
    const today = { id: 'today', kind: 'stat', metric: 'today', toolsHeight: 160, modelsHeight: 260 };
    env.state.payload = { side: 'right', platform: 'darwin', cell: today, reveal: 1, placed: { cellId: 'today', height: 190 } };
    env.renderBubble(env.state.payload);
    env.reports.length = 0;
    env.state.breakdownMode = 'models';
    env.renderBubble(env.state.payload);
    const cardNode = env.contentLayer.children[0];
    assert.equal(cardNode.querySelector('.edge-dock-clients').animations, undefined);
    assert.equal(cardNode.children.filter(node => node.getAttribute('aria-hidden') === 'true').length, 0);
    assert.equal(env.reports[0].height, 290);
  }
});
