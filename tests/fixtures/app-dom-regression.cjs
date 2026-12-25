/* global rowNumberAnimations, settleRowNumberAnimations, renderBreakdownChange, KeyboardEvent, render, renderSubscriptionsPanel, renderHomeSubscriptionsModule, state, els, renderLimits, renderTrends, renderSessionDetail, renderRows, updateRow, sessionRowsForPeriod, setRendererSettings, renderSessionGroupDetail, sessionRowsApi, rendererDom, document, getComputedStyle, PointerEvent, requestAnimationFrame */
/* global deliverTrayProviderIcons, trayProviderImages, trayLayoutApi, providerImageToPngDataUrl, trayDataUrlForMode */
'use strict';
(async () => {
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  if (state.appInfo.platform === 'darwin') {
    // Main reuses standalone templates while the custom tray renderer sleeps.
    await deliverTrayProviderIcons(false);
    const colors = window.TokenMonitorTrayText.trayGeneratedIconColors('darwin', state.systemDarkUi);
    for (const provider of ['app', 'codex']) {
      const item = trayLayoutApi.createTrayLayoutItem(provider === 'app' ? 'appIcon' : 'providerIcon');
      item.source.provider = provider;
      const image = trayProviderImages[provider];
      assert(image, `loaded ${provider} tray mark`);
      const standalone = providerImageToPngDataUrl(image, 44, false, { trayInk: true, standalone: true });
      const custom = trayDataUrlForMode('custom', 44, colors, { trayInk: true, layout: { items: [item] } });
      assert(custom === standalone, `single ${provider} tray icon matches the cached macOS template`);
    }
  }
  state.breakdown = 'limits'; state.settings.limitProviders = ['codex']; state.settings.limitsEnabled = true;
  const record = { provider: 'codex', status: 'ok', accountKey: 'fixture', resetCredits: { availableCount: 2, expirations: [new Date(Date.now() + 86400000).toISOString()] }, windows: [
    { kind: 'session', label: 'Session', remainingPercent: 75, usedPercent: 25, infoRows: [{ label: 'Requests', value: '1' }] }
  ] };
  state.stats.limits = { providers: [record] };
  els.limitsPanel.classList.remove('hidden');
  renderLimits();
  const limitRow = els.limitsPanel.querySelector('.limit-row');
  const trigger = limitRow.querySelector('.limit-detail-tooltip-trigger');
  assert(trigger, 'limits tooltip exists');
  const popover = trigger.parentNode.querySelector('[popover]');
  const refreshButton = limitRow.querySelector('.limit-refresh-button');
  trigger.focus();
  for (let i = 2; i < 4; i++) {
    const before = popover.textContent;
    record.windows[0].remainingPercent--; record.resetCredits.expirations = [new Date(Date.now() + i * 86400000).toISOString()];
    state.stats.limits.providers = [{ ...record, accountLabel: `Updated ${i}` }]; renderLimits();
    assert(els.limitsPanel.querySelector('.limit-row') === limitRow, 'limits account stays connected');
    assert(document.activeElement === trigger && popover.matches(':popover-open'), 'limits focus/popover survives pushes');
    assert(popover.textContent !== before, 'open limits tooltip updates');
    assert(limitRow.querySelector('.limit-refresh-button') === refreshButton, 'refresh button retained');
    assert(window.TokenMonitorDomReconcile.data(refreshButton).accountLabel === `Updated ${i}`, 'retained refresh button receives current provider DTO');
  }
  const refreshStatus = limitRow.querySelector('.limit-refresh-status'); refreshButton.focus();
  assert(refreshStatus.textContent === '', 'refresh live region starts empty');
  for (const message of ['Refresh failed', 'Retry failed']) {
    // syncLimitRefreshButton writes its asynchronous outcome via textContent.
    refreshStatus.textContent = message;
    for (const nextMessage of [message, message, '']) {
      const next = refreshStatus.cloneNode(false); next.textContent = nextMessage;
      rendererDom.reconcile(refreshStatus, next);
      assert(refreshStatus.textContent === nextMessage, 'refresh status contains one current outcome');
      assert(limitRow.querySelector('.limit-refresh-status') === refreshStatus && document.activeElement === refreshButton, 'refresh status and focused control survive scalar outcome updates');
    }
  }
  const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  state.settings.reduceMotion = 'off'; state.settings.showLimitUsed = false;
  document.documentElement.dataset.reduceMotion = 'off';
  const quota = record.windows[0];
  const publishQuota = (remaining, resetsAt) => {
    Object.assign(quota, { remainingPercent: remaining, usedPercent: 100 - remaining, resetsAt });
    state.stats.limits.providers = [record]; renderLimits();
  };
  publishQuota(5, '2026-11-12T00:00:00Z');
  const quotaValue = limitRow.querySelector('[data-limit-motion-value]'), quotaFill = limitRow.querySelector('.limit-meter-fill');
  await new Promise(resolve => setTimeout(resolve, 450));
  limitRow.classList.add('is-history-active'); await settle();
  const hover = quotaFill.parentElement.getAnimations().find(animation => animation.transitionProperty === 'filter');
  assert(hover, 'App quota hover really transitions');
  const quotaMeterStyle = getComputedStyle(quotaFill.parentElement);
  assert(quotaMeterStyle.overflow === 'hidden' && quotaMeterStyle.filter.startsWith('drop-shadow('), 'App quota hover glows without unclipping the rounded meter');
  hover.pause(); hover.currentTime = 40;
  record.updatedAt = '2026-11-16T10:00:01Z';
  renderLimits(); await settle();
  assert(limitRow.querySelector('.limit-meter-fill') === quotaFill, 'App data refresh retains the hovered quota fill');
  assert(hover.playState === 'paused' && hover.currentTime === 40, 'App data refresh preserves the hover timeline');
  hover.finish(); limitRow.classList.remove('is-history-active');
  for (const switchMode of [false, true]) {
    publishQuota(100, switchMode ? '2026-11-14T00:00:00Z' : '2026-11-13T00:00:00Z'); await settle();
    assert(quotaFill.getAnimations().some(animation => !('animationName' in animation) && !('transitionProperty' in animation)), 'App refill really starts');
    if (switchMode) state.settings.showLimitUsed = true;
    publishQuota(switchMode ? 100 : 20, quota.resetsAt);
    const expected = quotaValue.textContent;
    assert(limitRow.querySelector('[data-limit-motion-value]') === quotaValue && limitRow.querySelector('.limit-meter-fill') === quotaFill, 'App retains animated quota nodes');
    assert(quotaValue.dataset.limitMotionValue === (switchMode ? '0' : '20'), 'App commits the new quota presentation');
    assert(!quotaFill.getAnimations({ subtree: true }).some(animation => !('animationName' in animation) && !('transitionProperty' in animation)), 'App cancels superseded fill and glow');
    await new Promise(resolve => setTimeout(resolve, 1800));
    assert(quotaValue.textContent === expected, 'App superseded quota animation cannot overwrite a fresh reading or mode');
  }
  state.settings.reduceMotion = 'on'; state.settings.showLimitUsed = false;
  state.settings.limitsHistoryOpenMode = 'hover'; state.settings.limitProviders = ['mimo'];
  const mimo = { provider: 'mimo', status: 'ok', accountKey: 'mimo-dom', windows: [{ kind: 'weekly', remainingPercent: 75, usedPercent: 25 }] };
  state.stats.limits.providers = [mimo]; renderLimits();
  const mimoRow = els.limitsPanel.querySelector('.limit-row');
  mimo.balance = { remaining: 100, currency: 'CNY', cashBalance: 80, giftBalance: 20 };
  mimo.windows.push({ kind: 'billing', metric: 'credits', remaining: 100, limit: 200, currency: 'CNY' });
  renderLimits(); assert(els.limitsPanel.querySelector('.limit-row') === mimoRow, 'MiMo account retained when a balance appears');
  const balanceInfo = mimoRow.querySelector('[data-usage-item="credits"] .limit-detail-tooltip-wrap');
  assert(balanceInfo, 'new MiMo balance disclosure exists');
  const historyCount = () => window.tokenMonitor.limits.openHistory('__dom_probe__', { x: 0, y: 0, width: 0, height: 0 });
  const opens = await historyCount();
  mimoRow.dispatchEvent(new PointerEvent('pointerenter'));
  balanceInfo.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  balanceInfo.dispatchEvent(new PointerEvent('pointerenter'));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert(await historyCount() === opens, 'a newly inserted balance disclosure suppresses its retained row history timer');
  mimoRow.dispatchEvent(new PointerEvent('pointerleave'));

  const initialStats = state.stats;
  const rect = node => node.getBoundingClientRect();
  const assertListActions = ({ backVisible, sortVisible }) => {
    const back = rect(els.backHomeButton);
    const sort = rect(els.sessionSortToggle);
    const search = rect(els.sessionSearchToggle);
    assert(Boolean(back.width) === backVisible && Boolean(sort.width) === sortVisible && search.width,
      'list actions keep their own visibility when the return button is hidden');
    assert(document.querySelectorAll('#sessionSortToggle, #sessionSearchToggle').length === 2, 'list actions exist once');
    assert(search.right === rect(els.cost.closest('.total-panel')).right + 2,
      'search keeps one horizontal position, optically aligned with the numbers, in both rows');
    assert(search.right < rect(els.shell).right && document.documentElement.scrollWidth <= window.innerWidth,
      'list actions stay inside the window');
    if (backVisible) {
      assert(back.right < search.left && back.top < search.bottom && search.top < back.bottom,
        'list actions share the return row');
      assert(rect(els.cost).bottom < search.top, 'list actions sit below the total cost');
    } else {
      const cost = rect(els.cost);
      assert(!rect(document.querySelector('.view-back-row')).height, 'the return row takes no space without Back to Home');
      assert(cost.right < (sortVisible ? sort : search).left && Math.abs((cost.top + cost.bottom - search.top - search.bottom) / 2) <= 1,
        'list actions share the total cost row');
      const actions = document.querySelector('.view-list-actions');
      const list = rect(els.breakdown);
      actions.style.display = 'none';
      const bare = rect(els.breakdown);
      actions.style.display = '';
      assert(list.top === bare.top && list.height === bare.height, 'list actions take no height from the list');
    }
    if (sortVisible) assert(sort.right < search.left, 'sorting sits to the left of search');
  };
  function setModels(models) {
    const today = { ...initialStats.periods.today, models, modelCosts: {}, sessions: {}, totalTokens: 100 };
    state.stats = { ...initialStats, periods: { ...initialStats.periods, today } };
  }
  setModels({ 'demo-alpha': 60, 'demo-beta': 40 });
  renderBreakdownChange('home');
  renderBreakdownChange('model', { fromHome: true });
  assertListActions({ backVisible: true, sortVisible: false });
  els.backHomeButton.click();
  assert(state.breakdown === 'home' && !rect(els.sessionSearchToggle).width, 'returning Home hides list actions');
  renderBreakdownChange('model');
  assertListActions({ backVisible: false, sortVisible: false });
  els.sessionSearchToggle.click();
  const search = els.sessionSearchInput;
  const searchModels = query => {
    search.value = query;
    search.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const modelList = state.searchRowsCache;
  assert(modelList?.breakdown === 'model', 'opening Models search prepares the list');
  searchModels('ALPHA');
  assert(els.breakdown.querySelector('.row-title')?.textContent === 'demo-alpha', 'model search ignores case');
  searchModels('nothing-matches');
  els.breakdown.querySelector('.session-search-empty-clear').click();
  assert(document.activeElement === search && !search.value, 'empty result action clears and refocuses search');
  assert(state.searchRowsCache === modelList, 'filtering and clearing reuse the model list');
  setModels({ 'new-model': 100 });
  searchModels('new-model');
  assert(els.breakdown.querySelector('.row-title')?.textContent === 'new-model', 'typing after a stats push uses fresh rows');
  // Fixed-range history can replace just one period before the scheduled repaint.
  state.stats.periods.today = { ...state.stats.periods.today, models: { 'revised-model': 100 } };
  searchModels('revised-model');
  assert(els.breakdown.querySelector('.row-title')?.textContent === 'revised-model', 'a replaced period invalidates the model list');
  const escape = () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  escape();
  assert(!search.value && document.activeElement === search, 'first Escape clears the query');
  escape();
  assert(els.sessionSearchHost.inert && document.activeElement === els.sessionSearchToggle, 'second Escape closes search');
  assert(!state.searchRowsCache, 'closing model search releases the list');

  // Session navigation reuses the projected rows until a new snapshot arrives.
  const sessions = {};
  for (let i = 0; i < 204; i++) {
    const client = i % 2 ? 'claude' : 'codex';
    sessions[client + ':' + i] = { client, sessionId: String(i), title: 'Test ' + i, totalTokens: 1,
      models: { 'gpt-5': 1 }, lastUsedAt: new Date(1700000000000 - i * 1000).toISOString() };
  }
  const listPeriod = { ...initialStats.periods.today, sessions, clients: { claude: 102, codex: 102 }, totalTokens: 204 };
  state.stats = { ...initialStats, periods: { ...initialStats.periods, today: listPeriod } };
  renderBreakdownChange('home');
  renderBreakdownChange('session', { fromHome: true });
  assertListActions({ backVisible: true, sortVisible: true });
  els.backHomeButton.click();
  renderBreakdownChange('session');
  assertListActions({ backVisible: false, sortVisible: true });
  const labels = els.breakdown.querySelectorAll('.row-title > .overflow-text-content');
  assert(labels.length === 100 && [...labels].every(label => !label.style.transform),
    'resting session titles have no per-label transform');
  const list = state.searchRowsCache;
  const next = els.sessionPagerHost.querySelector('.session-page-next');
  next.click();
  assert(state.sessionPage === 1 && els.breakdown.querySelector('.row')?.dataset.key === 'session:codex:100', 'second page starts with the next session');
  const tool = id => els.sessionToolFilterItems.querySelector('[data-client="' + id + '"]');
  els.breakdown.scrollTop = 50;
  tool('codex').focus();
  tool('codex').click();
  assert(state.sessionPage === 0 && els.breakdown.scrollTop === 0, 'tool switch resets pagination and scroll');
  assert(document.activeElement === tool('codex') && tool('codex').getAttribute('aria-pressed') === 'true', 'selected tool retains focus');
  assert(els.sessionToolSubtotalTokens.textContent === '102', 'subtotal covers every matching session');
  next.click();
  assert(next.disabled && els.breakdown.querySelectorAll('.row').length === 2, 'last page reflects the active tool');
  assert(list && list === state.searchRowsCache, 'tool switches and paging reuse the same session list');
  state.stats = { ...initialStats, periods: { ...initialStats.periods, today: { ...listPeriod,
    sessions: { 'claude:1': sessions['claude:1'] }, totalTokens: 1, clients: { claude: 1 } } } };
  els.sessionPagerHost.querySelector('.session-page-previous').click();
  assert(!state.sessionToolFilter && els.sessionToolSubtotal.classList.contains('hidden'), 'a fresh snapshot drops an unavailable tool');
  assert(els.breakdown.querySelector('.row')?.dataset.key === 'session:claude:1', 'navigation cannot bring back stale sessions');

  state.stats = initialStats;
  const untitled = { client: 'codex', sessionId: 'project-test', projectLabel: 'Token Monitor',
    totalTokens: 100, models: { 'gpt-5': 100 }, messageCount: 2 };
  state.stats.periods.today.sessions = { 'codex:project-test': untitled };
  els.breakdown.classList.remove('hidden');
  renderRows(sessionRowsForPeriod(state.stats.periods.today));
  const projectRow = els.breakdown.querySelector('[data-key="session:codex:project-test"]');
  const projectId = projectRow.querySelector('.row-detail');
  assert(projectRow.querySelector('.row-title').textContent === 'Token Monitor', 'untitled session uses the project name');
  assert(!projectId.classList.contains('hidden') && projectId.textContent === 'project-test', 'project-labelled row retains its visible session ID');

  // A metadata repaint can land between two usage updates in the same frame.
  const [projectData] = sessionRowsForPeriod(state.stats.periods.today);
  const savedSettings = state.settings;
  state.settings = { ...savedSettings, reduceMotion: 'off', tokenNumberAnimation: 'count' };
  const reading = projectRow.querySelector('.row-value');
  renderRows([{ ...projectData, value: 160 }]);
  const counter = rowNumberAnimations.get(reading);
  assert(counter && reading.textContent === '100', 'Count begins at the previous value');
  renderRows([{ ...projectData, value: 160, detail: 'updated detail' }]);
  assert(rowNumberAnimations.get(reading) === counter, 'a metadata repaint keeps the current Count');
  renderRows([{ ...projectData, value: 310 }]);
  assert(reading.textContent === '100', 'retargeting before the next frame keeps the visible value');
  settleRowNumberAnimations();
  assert(reading.textContent === '310', 'the replacement Count settles on the new value');
  state.settings = savedSettings;
  renderRows([projectData]);

  // Reduced motion allows manual horizontal scrolling. A changed reading
  // starts at the beginning while an unchanged one keeps its scroll position.
  const longId = 'project-test-'.repeat(12);
  renderRows([{ ...projectData, detail: longId }]);
  projectId.scrollLeft = 40;
  assert(projectId.scrollLeft > 0, 'a long session ID can be scrolled manually');
  renderRows([{ ...projectData, detail: longId, value: 101 }]);
  assert(projectId.scrollLeft > 0, 'a token update keeps the manual reading position');
  renderRows([{ ...projectData, detail: longId + 'changed' }]);
  assert(projectId.scrollLeft === 0 && projectId.classList.contains('has-overflow-fade'), 'changed text resets before measuring the fade');
  renderRows([projectData]);
  assert(!projectId.classList.contains('has-overflow-fade'), 'a short ID clears the fade');
  projectRow.click();
  assert(els.sessionDetailHead.querySelector('.detail-heading')?.textContent === 'Codex · gpt-5', 'Details retains the tool/model heading');
  state.openSession = null;

  const settingsWithTitles = { ...state.settings, sessionTitlesEnabled: true };
  const statsWithTitles = state.stats;
  const titled = { ...untitled, title: 'Project work', reasoningEffort: 'high' };
  statsWithTitles.periods.today.sessions = { 'codex:project-test': titled };
  renderRows(sessionRowsForPeriod(state.stats.periods.today));
  assert(projectRow.querySelector('.row-title').textContent === 'Project work', 'enabled titles show the session title');
  assert(projectId.classList.contains('hidden'), 'titled session moves the ID into Details');

  setRendererSettings({ ...settingsWithTitles, sessionTitlesEnabled: false });
  renderRows(sessionRowsForPeriod(state.stats.periods.today));
  assert(projectRow.querySelector('.row-title').textContent === 'Codex · gpt-5 · high', 'disabling titles restores the tool/model/effort heading');
  assert(projectRow.querySelector('.row-subtitle').textContent === '2 calls', 'disabling titles restores the activity subtitle');
  assert(projectRow.querySelector('.row-activity').classList.contains('hidden'), 'disabling titles removes the separate activity line');
  assert(!projectId.classList.contains('hidden') && projectId.textContent === 'project-test', 'disabling titles shows the session ID');

  setRendererSettings(settingsWithTitles);
  state.stats = statsWithTitles;
  renderRows(sessionRowsForPeriod(state.stats.periods.today));
  assert(projectRow.querySelector('.row-title').textContent === 'Project work', 're-enabling titles restores the session title after stats refresh');

  const raw = { client: 'codex', sessionId: 'test', title: 'Test session', totalTokens: 100,
    models: { 'gpt-5': 70, 'gpt-5-mini': 30 }, lastUsedAt: new Date().toISOString() };
  state.stats.periods.today.sessions = { 'codex:test': raw };
  els.breakdown.classList.remove('hidden');
  renderRows(sessionRowsForPeriod(state.stats.periods.today));
  const row = els.breakdown.querySelector('[data-key]');
  const model = row.querySelector('.session-models');
  assert(model, 'sessions list has multi-model metadata');
  model.focus();
  const modelPopover = model.querySelector('[popover]');
  for (let i = 0; i < 2; i++) {
    const before = modelPopover.textContent;
    raw.models['gpt-5-mini'] += 1000; raw.totalTokens += 1000;
    state.stats = { ...state.stats, periods: { ...state.stats.periods, today: { ...state.stats.periods.today, sessions: { 'codex:test': { ...raw, models: { ...raw.models } } } } } };
    state.searchRowsCache = null;
    renderRows(sessionRowsForPeriod(state.stats.periods.today));
    assert(els.breakdown.querySelector('[data-key]') === row, 'session list row identity');
    assert(row.querySelector('.session-models') === model, 'session metadata identity');
    assert(document.activeElement === model && modelPopover.matches(':popover-open'), 'session list focused tooltip survives');
    assert(modelPopover.textContent !== before, 'focused model tooltip gets new data');
  }
  const metadata = { client: 'codex', modelLabel: 'gpt', reasoningEffort: 'high' };
  const label = sessionRowsApi.sessionModelMetadataLabel(metadata);
  const options = { ...metadata, name: 'Test session', subtitle: `Codex · ${label}`, value: 100, max: 100, color: '#abc' };
  for (let i = 0; i < 2; i++) {
    updateRow(row, options);
    updateRow(row, { ...options, subtitle: '12:00 · 2 calls', reasoningEffort: '', modelLabel: '' });
    updateRow(row, options);
    assert(row.querySelector('.row-subtitle').textContent === options.subtitle, 'metadata/plain/metadata transition leaves no stale plain text');
    updateRow(row, { ...options, subagentCountLabel: '2 agents', subtitleIdentity: options.subtitle });
    updateRow(row, options);
    assert(!row.querySelector('.session-subagent-count') && row.querySelector('.row-subtitle').textContent === options.subtitle, 'split metadata subtitle toggles without stale text or counts');
  }
  state.openSession = { kind: 'session', client: 'codex', sessionId: 'test', period: 'today', title: 'Test session' };
  const detail = { found: true, exchanges: [{ promptPreview: 'Keep my exchange open', startedAt: '2026-11-13T10:00:00Z',
    tokens: { total: 100 }, turns: [{ startedAt: '2026-11-13T10:00:01Z', tokens: { total: 100, input: 70, output: 30 }, model: 'gpt-5' }], turnCount: 1 }] };
  renderSessionDetail({ detail });
  const exchange = els.sessionDetail.querySelector('.detail-exchange');
  exchange.querySelector('.detail-ex-head').click();
  const heading = els.sessionDetailHead.querySelector('.detail-heading'); heading.tabIndex = 0; heading.focus();
  const turn = exchange.querySelector('.detail-turn');
  for (let i = 0; i < 2; i++) {
    detail.exchanges[0].tokens.total++; detail.exchanges[0].turns[0].tokens.total++;
    renderSessionDetail({ detail, preserveScroll: true });
    assert(els.sessionDetail.querySelector('.detail-exchange') === exchange, 'exchange identity');
    assert(exchange.querySelector('.detail-turn') === turn, 'turn identity');
    assert(exchange.classList.contains('expanded'), 'exchange stays expanded');
    assert(document.activeElement === heading, 'detail heading retains focus');
  }
  exchange.querySelector('.detail-ex-head').click();
  assert(!exchange.classList.contains('expanded'), 'retained exchange handler still toggles current turns');
  const rawMember = { ...raw, sessionKind: 'background-review', costUsd: 1 };
  const parent = { kind: 'session-group', summary: { name: 'Reviews', groupRows: sessionRowsApi.sessionRowsForPeriod({ sessions: { 'codex:test': rawMember } }) } };
  state.openSession = parent; renderSessionGroupDetail(parent);
  const member = els.sessionDetail.querySelector('.session-group-run');
  const memberModel = member.querySelector('.session-models'); memberModel.focus();
  for (let i = 2; i < 4; i++) {
    parent.summary.groupRows = sessionRowsApi.sessionRowsForPeriod({ sessions: { 'codex:test': { ...rawMember, costUsd: i, totalTokens: 4000 + i } } });
    renderSessionGroupDetail(parent);
    assert(els.sessionDetail.querySelector('.session-group-run') === member, 'review group member identity');
    assert(member.querySelector('.session-models') === memberModel && document.activeElement === memberModel, 'review group focused model identity');
  }
  member.click();
  assert(state.openSession.sessionCost === 3, 'retained navigation handler uses current row data');
  state.breakdown = 'trends'; state.period = 'today';
  els.trendsPanel.classList.remove('hidden');
  renderTrends();
  const spark = els.trendsPanel.querySelector('.trends-spark'); spark.focus();
  const trendTooltip = document.querySelector('.trends-tooltip');
  for (let i = 0; i < 2; i++) {
    const before = trendTooltip.textContent;
    state.stats.periods.today.totalTokens += 100000; renderTrends();
    assert(els.trendsPanel.querySelector('.trends-spark') === spark, 'Trends chart retained');
    assert(document.activeElement === spark && trendTooltip.dataset.visible === 'true', 'Trends focus and tooltip survive pushes');
    assert(trendTooltip.textContent !== before, 'Trends reading updates while focused');
  }
  // Use the real widget, including its editor sheet and the renderer script order.
  state.openSession = null;
  state.breakdown = 'subscriptions';
  const records = Array.from({ length: 16 }, (_, i) => ({
    id: 'fixture-' + i, provider: 'codex', bindingMode: 'none', customAccountName: 'Account ' + i,
    planName: 'Pro', interval: 'month', amountMinor: 2000, currency: 'USD', startDate: '2025-01-05',
    note: 'Original ' + i
  }));
  state.settings.subscriptions = records;
  render();
  await settle();
  const panel = els.subscriptionsPanel;
  const account = () => panel.querySelector('.subs-acc[data-key="fixture-3"]');
  assert(account() && els.subscriptionTotalPanel.querySelector('.subs-amount-value'), 'subscription page loaded');
  assert(renderHomeSubscriptionsModule().querySelector('.subs-row'), 'Home subscription module loaded');
  account().focus({ preventScroll: true });
  panel.scrollTop = 80;
  const position = panel.scrollTop;
  assert(position > 0, 'subscription panel scrolls');
  renderSubscriptionsPanel();
  assert(document.activeElement === account() && panel.scrollTop === position, 'subscription focus and scroll survive repaint');
  account().click();
  await settle();
  els.subscriptionEditorHost.querySelector('.subs-editor-primary:not(.hidden)').click();
  await settle();
  const note = [...els.subscriptionEditorHost.querySelectorAll('input')].find(input => input.value === 'Original 3');
  assert(note && els.subscriptionAddDetails.matches(':popover-open'), 'record opens its own editor');
  note.value = 'Unsaved change';
  note.focus();
  assert(document.activeElement === note, 'note field takes focus in edit mode');
  note.setSelectionRange(2, 7);
  const base = state.subscriptionFormBase;
  state.settings.subscriptions = records.map(item => ({ ...item, amountMinor: 3000 }));
  render();
  assert(document.activeElement === note && note.value === 'Unsaved change', 'background render preserves the draft');
  assert(note.selectionStart === 2 && note.selectionEnd === 7 && state.subscriptionFormBase === base, 'selection and write base stay with the editor');
  els.subscriptionCloseEditor.click();
  await settle();
  assert(!els.subscriptionAddDetails.matches(':popover-open'), 'sheet closed');
  account().focus({ preventScroll: true });
  state.settings.subscriptions = [];
  renderSubscriptionsPanel();
  assert(document.activeElement === panel.querySelector('.home-empty-action'), 'clearing the list returns focus to Add');
  assert(renderHomeSubscriptionsModule() === null, 'empty subscriptions take no Home space');
  return 'PASS actual App Limits, Sessions list, review groups, transcript, Trends and Subscriptions DOM retention';
})()
