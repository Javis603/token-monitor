/* eslint-disable no-unused-vars, no-undef -- Evaluated beside extracted app.js functions by test-home-dom.cjs. */
'use strict';
const assert = require('node:assert/strict');
const load = file => require(root + '/src/electron/renderer/' + file);
const charts = load('usageCharts');
let heatmapBuilds = 0;
const rendererCharts = {
  ...charts,
  heatmapSvg(...args) {
    heatmapBuilds++;
    return charts.heatmapSvg(...args);
  }
};
window.TokenMonitorUsageCharts = rendererCharts;
window.TokenMonitorHomeActivityHeatmap = load('home/activityHeatmap');
window.TokenMonitorHomeTrendTooltip = load('home/trendTooltip');
window.TokenMonitorSessionLive = require(root + '/src/shared/sessionLive');
const homeOverviewApi = load('homeOverview');
const usageAttributionRowsApi = load('usageAttributionRows');
const homeModulePreferencesApi = load('homeModulePreferences');
const sessionRowsApi = load('sessionRows');
const limitProviderPresentationApi = load('limits/providerPresentation');
const { clientColors, fallbackModelColors } = charts;
const { limitFillPercent } = load('limits/displayMode');
const optionalFiniteNumber = n => n == null ? null : Number(n);
const isCreditsWindow = w => w.metric === 'credits';
let homeSessionRenderPending = false;
const pluginContent = null;
const homeActivityProgrammaticScrollers = new WeakSet();
window.TokenMonitorDomReconcile = load('domReconcile');
const rendererDom = window.TokenMonitorDomReconcile.create();
let homeActivityScroller = null;
const t = (key, args) => key + (args ? ' ' + Object.values(args).join(' ') : '');
const formatCompact = n => String(n), formatPercent = n => n.toFixed(1) + '%';
const formatNumber = n => Number(n).toLocaleString('en-US');
const currencyApi = require(root + '/src/shared/currency');
const stableColor = () => '#abcdef', deviceAccent = '#abc', deviceStaleColor = '#888';
const VIEW_ICON_CLASSES = {};
const renderBreakdownChange = () => {}, openHomeSettings = () => {}, openTrendCollectionSettings = () => {};
const loadHomeHistory = () => {};
const visibleStatsSurface = () => 'main';
const prefersReducedMotion = () => false;
const sessionTooltipShouldHoldRender = () => false;
const sessionPresentationOptions = () => ({});
const trendShortLabel = value => value;
let locale = 'en';
const currentLocale = () => locale;
const formatLimitBoundary = () => '2h', formatHomeLimitWindowValue = w => w.remainingPercent + '%';
const iconKindFor = () => 'dot';
const applyHomeListMark = mark => { mark.className = 'home-list-mark'; };
const now = Date.now();
const tools = Array.from({ length: 10 }, (_, i) => ({ key: 'tool-' + i, name: 'Tool ' + i, value: (10 - i) * 100000, color: '#abc' }));
const models = Array.from({ length: 10 }, (_, i) => ({ key: 'model-' + i, name: 'Model ' + i, value: (10 - i) * 100000, color: '#abc' }));
const sessions = Array.from({ length: 20 }, (_, i) => ({ key: 'session-' + i, client: 'codex', title: 'A long ongoing engineering task with a title that overflows the card ' + i, totalTokens: 100000 + i, model: 'gpt-5', models: { 'gpt-5': 100000 }, lastUsedAt: new Date(now - i * 60000).toISOString() }));
const devices = Array.from({ length: 8 }, (_, i) => ({ deviceId: 'device-' + i, displayName: 'Computer ' + i, platform: 'darwin', periods: { today: { totalTokens: 10000 * (8 - i) } } }));
const limits = Array.from({ length: 6 }, (_, i) => ({ key: 'account-' + i, providerId: 'codex', name: 'Account ' + i, color: '#abc', windows: [{ kind: 'session', label: 'Session', remainingPercent: 75, detailEntries: [['Used', '25%']] }, { kind: 'weekly', label: 'Weekly', remainingPercent: 60, detailEntries: [['Used', '40%']] }] }));
const daily = Array.from({ length: 365 }, (_, i) => ({ date: charts.localDayKey(new Date(now - (364 - i) * 86400000)), tokens: 100000 + i * 300, costUsd: 2 + i / 100 }));
const state = { period: 'today', breakdown: 'home', settings: { historyEnabled: true, homeModuleCounts: { tool: 10, model: 10, device: 8, session: 20 }, homeLimitDisplayMode: 'bars' }, stats: { periods: { today: { totalTokens: 5500000, clients: Object.fromEntries(tools.map(r => [r.key, r.value])) } }, historyPreview: { daily, summary: { activeDays: 365, activeDaysComplete: true } } }, homeActivityScrollLeft: null, homeActivityFollowEnd: true };
const limitWindowsView = load('limits/windowsView').createLimitWindowsView({ document, t, tooltip: { hasOpened: () => false, markOpened() {}, release() {} }, settings: () => state.settings, presentation: limitProviderPresentationApi, formatCompact, formatPercent, optionalFiniteNumber, limitFillPercent, colorWithAlpha: color => color, applyBarScale: (node, scale) => node.style.setProperty('--bar-scale', scale) });
const tokenNumberAnimationApi = require(root + '/src/electron/tokenNumberAnimation');
const homeLimitMotion = load('limits/homeMotion').createHomeLimitMotion({ motion: load('limits/resetMotion'), resetEasing: load('limits/resetAnimator').EASING, numbers: tokenNumberAnimationApi, prefersReducedMotion, formatPercent });
const overflowText = load('overflowText').create({ document, window, prefersReducedMotion: () => false });
const bindHoverMarquee = node => overflowText.bind(node);
const homeLimitRows = () => limits;
const homeToolSourceRows = () => tools;
const modelRowsForPeriod = () => models;
const fixedPeriodDevices = () => devices;
const ids = ['limits', 'tool', 'model', 'session', 'device', 'trends'];
const homeModuleIds = () => ids;
window.TokenMonitorEdgeDockPresentation = { ...load('edgeDock/presentation'), recentSessionRows: () => sessions };
document.head.innerHTML = '<link rel="stylesheet" href="file://' + root + '/src/electron/renderer/styles.css">';
document.body.innerHTML = '<div class="home-panel" style="height:700px;overflow:auto"><div class="recap-card" hidden></div></div>';
const els = { homePanel: document.querySelector('.home-panel'), recapCard: document.querySelector('.recap-card') };
async function check() {
  renderHome();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(document.querySelector('.home-activity-scroll').scrollWidth > document.querySelector('.home-activity-scroll').clientWidth, 'real heatmap overflow');
  assert.ok(els.homePanel.scrollHeight > els.homePanel.clientHeight, 'real panel overflow');
  const row = document.querySelector('.home-session-row');
  const trigger = document.querySelector('.home-limit-window .limit-detail-tooltip-trigger');
  const tooltip = trigger.parentNode.querySelector('[popover]');
  const scroller = document.querySelector('.home-activity-scroll');
  const cell = scroller.querySelector('.heat[data-d]');
  const marquee = row.querySelector('.home-list-name');
  trigger.focus();
  trigger.parentNode.dispatchEvent(new PointerEvent('pointerenter'));
  marquee.dispatchEvent(new MouseEvent('mouseenter', { clientX: 30, clientY: 30 }));
  scroller.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 40, bubbles: true }));
  cell.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 40, bubbles: true }));
  els.homePanel.scrollTop = 140;
  if (baseline) homeActivityProgrammaticScrollers.delete(scroller);
  scroller.scrollLeft = 100;
  for (let i = 0; state.homeActivityScrollLeft !== 100 && i < 60; i++) {
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
  assert.equal(state.homeActivityScrollLeft, 100, 'the renderer recorded the user scroll');
  // A user scroll dismisses the heatmap tooltip; open it again before pushes.
  cell.dispatchEvent(new PointerEvent('pointermove', { clientX: 40, clientY: 40, bubbles: true }));
  const scrollLeft = scroller.scrollLeft, scrollTop = els.homePanel.scrollTop;
  assert.ok(scrollLeft > 0 && scrollTop > 0, 'both scroll positions are nonzero');
  const identities = [...els.homePanel.querySelectorAll('.home-module, .home-list-row, .home-limit-account, .home-limit-window, .heat[data-d]')];
  const buildsBeforePushes = heatmapBuilds;
  for (let i = 0; i < 2; i++) {
    sessions[0].totalTokens++;
    tools[0].value++;
    limits[0].windows[0].detailEntries = [['Used', (26 + i) + '%']];
    state.stats.historyPreview.daily = state.stats.historyPreview.daily.map(day => ({ ...day }));
    renderHome();
  }
  const survived = { nodes: identities.every(node => node.isConnected), focus: document.activeElement === trigger, popover: tooltip.matches(':popover-open'), scroller: document.querySelector('.home-activity-scroll') === scroller, scroll: scroller.scrollLeft === scrollLeft && els.homePanel.scrollTop === scrollTop, heatmapTooltip: document.querySelector('.home-heatmap-tooltip').dataset.visible === 'true' };
  if (assertPreservation) {
    assert.equal(heatmapBuilds, buildsBeforePushes, 'unchanged heatmap inputs skip SVG construction');
    const todayCell = scroller.querySelector(`.heat[data-d="${charts.localDayKey()}"]`);
    state.stats.periods.today.totalTokens++;
    renderHome();
    assert.equal(heatmapBuilds, buildsBeforePushes + 1, 'live today usage invalidates the heatmap');
    assert.ok(todayCell.isConnected, 'live usage patches the date cell in place');
    assert.equal(Number(todayCell.dataset.t), state.stats.periods.today.totalTokens);
    state.settings.heatmapMetric = 'tokens';
    renderHome();
    assert.equal(heatmapBuilds, buildsBeforePushes + 2, 'heatmap metric changes invalidate the heatmap');
    const month = scroller.querySelector('.heat-month');
    const oldMonthLabel = month.textContent;
    locale = 'zh-TW';
    renderHome();
    assert.equal(heatmapBuilds, buildsBeforePushes + 3, 'locale changes invalidate the heatmap');
    assert.ok(month.isConnected);
    assert.notEqual(month.textContent, oldMonthLabel, 'month labels follow the active locale');
    for (const [name, ok] of Object.entries(survived)) assert.ok(ok, name);
    assert.equal(tooltip.textContent.includes('27%'), true, 'open tooltip content updates');
    assert.equal(row.querySelector('.home-list-value').textContent, String(sessions[0].totalTokens));
    assert.ok(marquee.classList.contains('is-hover-reading'), 'marquee keeps reading');
    // Adding/removing tooltip capability changes its event-listener lifecycle.
    for (const modelCount of [2, 1, 2]) {
      sessions[0].models = modelCount === 1 ? { 'gpt-5': 100000 } : { 'gpt-5': 100000, 'gpt-5-mini': 5000 };
      renderHome();
      assert.equal(document.querySelector('.home-session-row'), row);
      const label = row.querySelector('.session-models');
      const popover = label.querySelector('[popover]');
      if (modelCount === 1) { assert.equal(popover, null); continue; }
      label.dispatchEvent(new PointerEvent('pointerenter'));
      assert.equal(popover.matches(':popover-open'), true, 'new model tooltip opens on hover');
      label.dispatchEvent(new PointerEvent('pointerleave'));
      assert.equal(popover.matches(':popover-open'), false);
      label.focus();
      assert.equal(popover.matches(':popover-open'), true, 'new model tooltip opens on focus');
      const content = popover.textContent;
      sessions[0].models['gpt-5-mini']++;
      renderHome();
      assert.equal(row.querySelector('.session-models'), label);
      assert.equal(label.querySelector('[popover]'), popover);
      assert.equal(document.activeElement, label);
      assert.equal(popover.matches(':popover-open'), true);
      assert.notEqual(popover.textContent, content, 'open model tooltip updates in place');
      label.blur();
    }
    sessions[0].models = { 'gpt-5': 100000 }; renderHome();
    // A new weekly column changes content width, not the observed viewport.
    let day = '2026-11-14';
    window.TokenMonitorUsageCharts = { ...rendererCharts, localDayKey: () => day };
    renderHome();
    state.homeActivityFollowEnd = true; updateHomeActivity();
    const oldWidth = scroller.scrollWidth;
    day = '2026-11-15'; renderHome();
    assert.ok(scroller.scrollWidth > oldWidth, 'new week grows the heatmap');
    // Compare rendered edges to avoid rounding each scroll metric at fractional display scales.
    const grid = scroller.querySelector('.heat-base-layer');
    assert.ok(Math.abs(grid.getBoundingClientRect().right - scroller.getBoundingClientRect().right) < 1, 'following newest week stays at the right edge');
    state.homeActivityFollowEnd = false;
    state.homeActivityScrollLeft = 100; scroller.scrollLeft = 100;
    day = '2026-11-22'; renderHome();
    assert.equal(scroller.scrollLeft, 100, 'manual scrollback stays put across new weeks');

    // Widen beyond a full year when the newest month has only one column.
    day = '2026-12-01'; renderHome();
    const narrowWidth = grid.getBoundingClientRect().width;
    const lastMonth = scroller.querySelector('.heat-month:last-child');
    const labelHeight = lastMonth.getBoundingClientRect().height;
    els.homePanel.style.width = '1000px';
    const wide = scroller.getBoundingClientRect();
    const wideLabel = lastMonth.getBoundingClientRect();
    assert.ok(Math.abs(grid.getBoundingClientRect().width - wide.width) < 1, 'the grid fills a wide Activity panel');
    assert.ok(wideLabel.right <= wide.right + 1, 'the newest month fits inside the panel');
    assert.ok(Math.abs(wideLabel.height - labelHeight) < 2, 'month labels keep their text size');
    els.homePanel.style.removeProperty('width');
    assert.equal(grid.getBoundingClientRect().width, narrowWidth, 'narrowing restores the scrollable grid');
    window.TokenMonitorUsageCharts = rendererCharts; renderHome();


    // Ranking changes and optional fields must not move focus to a different row.
    const firstTool = document.querySelector('.home-tool-row'); firstTool.tabIndex = 0; firstTool.focus();
    tools[1].value = tools[0].value + 100;
    renderHome();
    assert.equal(document.activeElement, firstTool);
    assert.equal(document.querySelectorAll('.home-tool-row')[1], firstTool);
    // Exercise the real clock callback without waiting a minute.
    const sessionName = row.querySelector('.home-list-name'); sessionName.tabIndex = 0; sessionName.focus();
    const originalSetTimeout = window.setTimeout;
    let repaint;
    window.setTimeout = callback => { repaint = callback; return 0; };
    try {
      scheduleHomeSessionRepaint(sessions);
      for (let i = 0; i < 2; i++) {
        sessions[0].totalTokens++; repaint();
        assert.equal(document.activeElement, sessionName, 'clock repaint preserves focused session name');
        assert.equal(document.querySelector('.home-session-row'), row);
        assert.equal(row.querySelector('.home-list-value').textContent, String(sessions[0].totalTokens));
      }
    } finally { window.setTimeout = originalSetTimeout; }
    // A removed logical row must really disappear, not be recycled as its neighbour.
    const removed = document.querySelector('.home-tool-row');
    tools.splice(1, 1); renderHome(); assert.equal(removed.isConnected, false);
    tools.splice(1, 0, { key: 'replacement', name: 'Replacement', value: 999999, color: '#abc' }); renderHome();
    assert.equal(document.querySelectorAll('.home-tool-row').length, 10);
    // Optional siblings do not replace the next stable slot.
    const windows = document.querySelector('.home-limit-windows');
    limits[0].plan = 'Pro'; renderHome(); assert.equal(document.querySelector('.home-limit-windows'), windows);
    delete limits[0].plan; renderHome(); assert.equal(document.querySelector('.home-limit-windows'), windows);
    state.animateChartsOnRender = true; renderHome();
    assert.equal(state.animateChartsOnRender, false, 'returning to a retained activity module still reveals its charts');
    const oldChart = els.homePanel.querySelector('.home-area-chart');
    const trendTip = document.querySelector('.home-trend-tooltip');
    oldChart.dispatchEvent(new PointerEvent('pointerenter', { clientX: 40 }));
    assert.equal(trendTip.dataset.visible, 'true');
    ids.splice(0, ids.length); renderHome();
    assert.equal(trendTip.dataset.visible, 'false');
    const empty = document.querySelector('.home-empty'); empty.querySelector('button').focus();
    renderHome(); assert.equal(document.querySelector('.home-empty'), empty);
    assert.equal(document.activeElement, empty.querySelector('button'), 'empty Home action retains focus');
    ids.push('limits', 'tool', 'model', 'session', 'device', 'trends'); renderHome();
    assert.ok(els.homePanel.querySelector('.home-activity-canvas .dash-heatmap'), 'showing Activity again mounts its heatmap');
    const newChart = els.homePanel.querySelector('.home-area-chart');
    const activity = newChart.closest('.home-module');
    activity.focus({ preventScroll: true });
    activity.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    assert.equal(trendTip.dataset.visible, 'true');
    const selectedDate = trendTip.querySelector('[data-home-activity-tooltip-date]').textContent;
    renderHome();
    assert.equal(document.activeElement, activity);
    assert.equal(trendTip.querySelector('[data-home-activity-tooltip-date]').textContent, selectedDate);
    if (!baseline) {
      oldChart.dispatchEvent(new PointerEvent('pointerleave'));
      assert.equal(trendTip.dataset.visible, 'true', 'an old chart cannot dismiss the new reading');
      const nextScroller = activity.querySelector('.home-activity-scroll');
      const nextCell = nextScroller.querySelector('.heat[data-d]');
      const heatTip = document.querySelector('.home-heatmap-tooltip');
      assert.notEqual(scroller, nextScroller);
      const hover = () => new PointerEvent('pointermove', { clientX: 40, clientY: 40, bubbles: true });
      nextCell.dispatchEvent(hover());
      assert.equal(heatTip.dataset.visible, 'true');
      assert.equal(heatTip.querySelector('[data-home-activity-tooltip-count]').textContent, formatCompact(Number(nextCell.dataset.t)));
      assert.equal(heatTip.querySelector('[data-home-activity-tooltip-label]').textContent, 'tokens');
      assert.equal(heatTip.querySelector('[data-home-activity-tooltip-date]').textContent, nextCell.dataset.d);
      scroller.dispatchEvent(new PointerEvent('pointerleave'));
      scroller.dispatchEvent(new Event('scroll'));
      assert.equal(heatTip.dataset.visible, 'true', 'a retired heatmap cannot dismiss the new reading');
      nextScroller.dispatchEvent(new PointerEvent('pointerleave'));
      assert.equal(heatTip.dataset.visible, 'false');
      cell.dispatchEvent(hover());
      assert.equal(heatTip.dataset.visible, 'false', 'a retired heatmap cannot reopen the tooltip');
    }
    activity.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    assert.equal(trendTip.querySelector('[data-home-activity-tooltip-date]').textContent, charts.localDayKey());
    activity.blur();
    assert.equal(trendTip.dataset.visible, 'false');
    const history = state.stats.historyPreview.daily;
    state.stats.historyPreview.daily = [null, ...history];
    renderHome();
    assert.ok(els.homePanel.querySelector('.home-activity-scroll .heat[data-d]'), 'nullable history rows do not break Home');
    state.stats.historyPreview.daily = history;
    state.settings.historyEnabled = false;
    renderHome();
    const ghost = els.homePanel.querySelector('.home-ghost-activity .dash-heatmap');
    assert.ok(ghost, 'disabled history shows an empty heatmap');
    const buildsBeforeGhostPush = heatmapBuilds;
    renderHome();
    assert.equal(heatmapBuilds, buildsBeforeGhostPush, 'unrelated refreshes skip the placeholder SVG');
    assert.ok(ghost.isConnected);
    locale = 'en';
    renderHome();
    assert.equal(heatmapBuilds, buildsBeforeGhostPush + 1, 'placeholder labels follow locale changes');
    state.settings.historyEnabled = true;
    renderHome();
    const snapshot = html => { const element = document.createElement('div'); element.innerHTML = html; return element; };
    const controls = rendererDom.reconcile(null, snapshot('<input data-key="draft" class="draft" aria-invalid="true" style="opacity:.5"><button data-key="action">Old</button>'));
    document.body.append(controls);
    const input = controls.firstChild; input.value = 'unsubmitted'; input.focus();
    input.classList.add('is-reading'); input.style.transform = 'translateX(4px)';
    rendererDom.reconcile(controls, snapshot('<button data-key="action">New</button><input data-key="draft" class="draft is-disabled" style="opacity:1">'));
    assert.equal(controls.lastChild, input); assert.equal(document.activeElement, input);
    assert.equal(input.value, 'unsubmitted'); assert.equal(input.hasAttribute('aria-invalid'), false);
    assert.ok(input.classList.contains('is-reading') && input.classList.contains('is-disabled'));
    assert.equal(input.style.transform, 'translateX(4px)'); assert.equal(input.style.opacity, '1');
    controls.remove();


  }
  tools.splice(0, tools.length, ...Array.from({ length: 10 }, (_, i) => ({ key: 'tool-' + i, name: 'Tool ' + i, value: (10 - i) * 100000, color: '#abc' })));
  renderHome();
  stopHomeSessionRepaint();
  // Time the actual Home render including subtree creation, reconciliation and
  // synchronous layout. Alternate token values; do not benchmark a no-op cache.
  const times = [];
  for (let i = 0; i < 120; i++) {
    sessions[0].totalTokens++;
    const start = performance.now(); renderHome(); void els.homePanel.offsetHeight;
    if (i >= 20) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  stopHomeSessionRepaint();
  return { baseline, survived, payload: { bytes: JSON.stringify({ stats: state.stats, tools, models, sessions, devices, limits }).length, limits: 6, windows: 12, tools: 10, models: 10, sessions: 20, devices: 8, days: 365 }, renderMs: { samples: times.length, median: times[50], p95: times[95] }, elements: els.homePanel.querySelectorAll('*').length };
}
