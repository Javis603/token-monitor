'use strict';
// Presentation doubles delegate child commits; native fixtures exercise reconciliation.
const rendererDom = { clear: node => node.replaceChildren(), reconcileChildren: (node, nodes) => node.replaceChildren(...nodes), placeChildren: (node, nodes) => node.replaceChildren(...nodes) };

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { filterSessionRows } = require('../../src/electron/renderer/sessionRows');

const rows = [
  {
    key: 'session:codex:review',
    name: 'Review PR 1449',
    title: 'Codex session 019e76fc-aaaa-bbbb-cccc-111111111111',
    detail: '019e76fc-aaaa-bbbb-cccc-111111111111',
    client: 'codex',
    clientLabel: 'Codex',
    modelLabel: 'gpt-6.1-sol',
    subtitle: '09:33 · 100 calls'
  },
  {
    key: 'session-group:codex:daily',
    name: '每日課程與待辦提醒',
    client: 'codex',
    clientLabel: 'Codex',
    modelLabel: 'deepseek-v4.1-flash',
    subtitle: '07:38 · 213 calls',
    groupRows: [
      { name: '每日課程與待辦提醒', detail: 'main-id' },
      { name: '子代理檢查排程', detail: 'child-id', clientLabel: 'Codex' }
    ]
  }
];

test('session search matches titles, tools, models and ids without case sensitivity', () => {
  assert.strictEqual(filterSessionRows(rows, ''), rows);
  assert.deepEqual(filterSessionRows(rows, 'review').map((row) => row.key), ['session:codex:review']);
  assert.deepEqual(filterSessionRows(rows, 'REVIEW 1449').map((row) => row.key), ['session:codex:review']);
  assert.deepEqual(filterSessionRows(rows, '019e76fc').map((row) => row.key), ['session:codex:review']);
  assert.deepEqual(filterSessionRows(rows, 'deepseek').map((row) => row.key), ['session-group:codex:daily']);
});

test('session search reaches folded subagent titles and returns no matches cleanly', () => {
  assert.deepEqual(filterSessionRows(rows, '子代理').map((row) => row.key), ['session-group:codex:daily']);
  assert.deepEqual(filterSessionRows(rows, 'child-id').map((row) => row.key), ['session-group:codex:daily']);
  assert.deepEqual(filterSessionRows(rows, 'does-not-exist'), []);
  assert.deepEqual(filterSessionRows(null, 'review'), []);
});

function searchControls() {
  const { create } = require('../../src/electron/renderer/breakdownSearch');
  const view = { breakdown: 'session', openSession: null, sessionSort: 'recent' };
  const changes = [];
  let focused;
  function control() {
    const classes = new Set();
    return Object.assign(new EventTarget(), {
      classes, attributes: {}, value: '',
      classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
      setAttribute(name, value) { this.attributes[name] = value; },
      focus() { focused = this; },
      emit(type, values = {}) {
        const event = Object.assign(new Event(type, { cancelable: true }), values);
        this.dispatchEvent(event);
        return event;
      }
    });
  }
  const els = {
    sessionSortToggle: control(), sessionSearchToggle: control(), sessionSearchInput: control(),
    sessionSearchClear: control(), sessionSearchHost: control(), sessionSearchStatus: control()
  };
  const api = create({
    els, getView: () => view,
    t: key => ({ sortNewest: '↕ Newest', sortMostTokens: '↕ Most tokens' })[key] ?? key,
    onChange(kind) { changes.push([kind, api.query()]); api.sync(); }
  });
  api.sync();
  return { api, view, changes, els, focused: () => focused };
}

test('Sessions and Models share search controls and reset the query when switching views', () => {
  const { api, els, view, focused } = searchControls();
  const { sessionSortToggle: sort, sessionSearchToggle: toggle, sessionSearchHost: host,
    sessionSearchInput: input, sessionSearchClear: clear } = els;
  assert.equal(sort.textContent, 'Newest');
  assert.equal(sort.classes.has('hidden'), false);
  assert.equal(toggle.classes.has('hidden'), false);
  assert.equal(toggle.attributes['aria-label'], 'sessions.search');
  assert.equal(host.inert, true);
  assert.equal(host.attributes['aria-hidden'], 'true');
  toggle.emit('click');
  assert.equal(focused(), input);
  view.sessionSort = 'tokens';
  input.value = '  review ';
  input.emit('input');
  assert.equal(sort.textContent, 'Most tokens');
  assert.equal(api.query(), 'review');
  assert.equal(host.inert, false);
  assert.equal(host.classes.has('is-open'), true);
  assert.equal(host.attributes['aria-hidden'], 'false');
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  assert.equal(clear.classes.has('hidden'), false);
  view.openSession = {};
  api.sync();
  assert.ok([host, toggle, sort].every(element => element.classes.has('hidden')));
  assert.equal(host.inert, true);
  view.openSession = null;
  api.sync();
  assert.equal(input.value, '  review ', 'returning from details keeps the search');
  api.reset();
  view.breakdown = 'model';
  api.sync();
  assert.equal(input.value, '');
  assert.equal(host.inert, true);
  assert.equal(sort.classes.has('hidden'), true);
  assert.equal(toggle.classes.has('hidden'), false);
  assert.equal(toggle.attributes['aria-label'], 'models.filter');
  assert.equal(input.placeholder, 'models.filter');
  view.breakdown = 'tool';
  api.sync();
  assert.equal(toggle.classes.has('hidden'), true);
});

test('background renders preserve IME composition and only commit the completed query once', () => {
  const { api, els, changes } = searchControls();
  const input = els.sessionSearchInput;
  els.sessionSearchToggle.emit('click');
  input.emit('compositionstart');
  input.value = '中文';
  input.emit('input', { isComposing: true });
  input.emit('search');
  assert.equal(input.emit('keydown', { key: 'Escape', isComposing: true }).defaultPrevented, false);
  api.sync();
  assert.equal(input.value, '中文');
  assert.equal(api.query(), '');
  input.emit('compositionend');
  input.emit('input');
  assert.equal(api.query(), '中文');
  assert.deepEqual(changes, [['toggle', ''], ['query', '中文']]);
});

test('clear and Escape retain focus until closing search returns it to the toggle', () => {
  const { els, changes, focused, api } = searchControls();
  const { sessionSearchToggle: toggle, sessionSearchInput: input } = els;
  toggle.emit('click');
  input.value = 'first';
  input.emit('input');
  els.sessionSearchClear.emit('click');
  assert.equal(focused(), input);
  assert.equal(input.value, '');
  input.value = 'second';
  input.emit('search');
  assert.equal(input.emit('keydown', { key: 'Escape' }).defaultPrevented, true);
  assert.equal(input.value, '');
  assert.equal(api.isOpen(), true);
  assert.equal(focused(), input);
  input.emit('keydown', { key: 'Escape' });
  assert.equal(focused(), toggle);
  assert.equal(api.isOpen(), false);
  assert.deepEqual(changes, [['toggle', ''], ['query', 'first'], ['query', ''], ['query', 'second'],
    ['query', ''], ['toggle', '']]);
});

function sessionListFixture({ paged, nativeSessions, reasonixSessions } = {}) {
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const state = { stats: {}, period: 'today', breakdown: 'session', settings: {}, detailsAvailable: true, surface: 'main', periodLoadingReason: '', openSession: null };
  const rendered = [], full = [], plugins = new Set();
  const dependencies = {
    state, els: { breakdown: { scrollTop: 120 } },
    sessionRowsApi: { ...require('../../src/electron/renderer/sessionRows'), sessionBreakdownIncomplete: () => true },
    sessionPresentationOptions: () => ({ nativeSessions }),
    syncedSessionPeriod: () => paged && { period: { sessions: paged }, detailsAvailable: state.detailsAvailable },
    reasonixSessionList: { titlesEnabled: true, periods: { today: reasonixSessions } },
    clientRowTracked: id => id === 'reasonix',
    visibleStatsSurface: () => state.surface,
    renderRows: (rows, options) => rendered.push({ rows, options }),
    syncSessionSearchChrome: () => {},
    pluginContent: { hasTarget: target => plugins.has(target) },
    overflowText: { batch: callback => callback() },
    render: options => full.push(options)
  };
  const functions = ['localDayKey', 'displayedSessions', 'projectSessionList', 'stopSessionStatusRepaint',
    'renderSessionList', 'renderListChange', 'sessionBreakdownIncomplete', 'cacheSearchRows'].map(name => {
    const start = app.indexOf('function ' + name + '(');
    return app.slice(start, app.indexOf('\n}', start) + 2);
  });
  const api = Function(...Object.keys(dependencies),
    `let sessionStatusRepaintTimer;
    const sessionRowLabelCache = {};
    ${functions.join('\n')}
    return { renderSessionList, renderListChange, cacheSearchRows };`)(...Object.values(dependencies));
  return { ...api, state, rendered, full, plugins, els: dependencies.els };
}

test('local Reasonix rows expire without a stats push and search reuses the idle row', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-01T12:00:00Z') });
  const { RUNNING_WINDOW_MS } = require('../../src/shared/sessionLive');
  const lastUsedAt = new Date(Date.now() - RUNNING_WINDOW_MS + 2000).toISOString();
  const local = { client: 'reasonix', sessionId: 'reasonix:local', totalTokens: 5, native: true, lastUsedAt };
  const api = sessionListFixture({ reasonixSessions: { 'reasonix:local': local } });
  api.renderSessionList({}, { incompleteHint: 'sessions.incomplete' });
  assert.equal(api.rendered[0].rows[0].activityState, 'running');
  t.mock.timers.tick(2000);
  assert.equal(api.rendered.length, 1);
  t.mock.timers.tick(100);
  assert.equal(api.rendered[1].rows[0].activityState, 'idle');
  assert.equal(api.rendered[1].options.incompleteHint, 'sessions.incomplete');
  api.renderListChange('query');
  assert.equal(api.rendered[2].rows, api.rendered[1].rows);
  assert.equal(api.els.breakdown.scrollTop, 0);
  t.mock.timers.tick(60_000);
  assert.equal(api.rendered.length, 3, 'no timer remains after the last expiry');
});

test('paged usage and native sessions expire in order and refresh the cached context', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-01T12:00:00Z') });
  const { RUNNING_WINDOW_MS } = require('../../src/shared/sessionLive');
  const session = (id, delay) => ({ client: 'codex', sessionId: id, totalTokens: 5, contextTokens: 50,
    contextWindow: 100, lastUsedAt: new Date(Date.now() - RUNNING_WINDOW_MS + delay).toISOString() });
  const api = sessionListFixture({ paged: { 'codex:one': session('one', 2000) },
    nativeSessions: { 'codex:two': { ...session('two', 4000), native: true } } });
  api.renderSessionList({});
  const active = () => api.state.searchRowsCache.rows.filter(row => row.running).map(row => row.key).sort();
  assert.deepEqual(active(), ['session:codex:one', 'session:codex:two']);
  assert.ok(api.state.searchRowsCache.rows.every(row => row.context));
  t.mock.timers.tick(2100);
  assert.deepEqual(active(), ['session:codex:two']);
  t.mock.timers.tick(2000);
  assert.deepEqual(active(), []);
  api.renderListChange('query');
  assert.equal(api.rendered[3].rows, api.rendered[2].rows);
  assert.ok(api.rendered[3].rows.every(row => !row.context));
});

test('an old expiry cannot overwrite a newer snapshot, another period or session details', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-01T12:00:00Z') });
  const { RUNNING_WINDOW_MS } = require('../../src/shared/sessionLive');
  for (const change of [{ stats: {} }, { period: 'month' }, { openSession: {} }]) {
    const api = sessionListFixture();
    const lastUsedAt = new Date(Date.now() - RUNNING_WINDOW_MS + 2000).toISOString();
    api.renderSessionList({ sessions: { 'codex:one': { client: 'codex', totalTokens: 5, lastUsedAt } } });
    Object.assign(api.state, change, { searchRowsCache: null });
    t.mock.timers.tick(2100);
    assert.equal(api.rendered.length, 1);
    assert.equal(api.state.searchRowsCache, null);
  }
});

test('typing reuses the current list only while its view, period, data and settings still match', () => {
  const api = sessionListFixture();
  const { state, rendered, els } = api;
  const rows = [{ key: 'model-1' }];
  state.breakdown = 'model';
  api.cacheSearchRows(rows);
  state.sessionPage = 3;
  state.rowSignature = 'previous';
  api.renderListChange('query');
  assert.equal(rendered[0].rows, rows);
  assert.equal(rendered[0].options.fromSearch, true);
  assert.equal(state.sessionPage, 0);
  assert.equal(state.rowSignature, 'previous');
  assert.equal(els.breakdown.scrollTop, 0);
  const invalidations = [{ stats: {} }, { period: 'month' }, { settings: {} }, { breakdown: 'session' },
    { openSession: {} }, { surface: 'bubble' }, { periodLoadingReason: 'pending' }];
  for (const change of invalidations) {
    const original = { ...state };
    Object.assign(state, change);
    api.renderListChange('query');
    assert.deepEqual(api.full.at(-1), { fromSearch: true });
    Object.assign(state, original);
  }
  api.plugins.add('main.model.content');
  api.renderListChange('query');
  assert.equal(api.full.length, invalidations.length + 1);
  api.plugins.clear();
  api.renderListChange('toggle');
  assert.equal(state.rowSignature, '');
  assert.equal(api.full.length, invalidations.length + 2);
  assert.equal(rendered.length, 1);
});

test('paging keeps the selected page and tool changes refresh the subtotal without rebuilding sessions', () => {
  const api = sessionListFixture();
  const rows = [{ kind: 'session', client: 'claude' }];
  api.cacheSearchRows(rows);
  api.state.sessionPage = 2;
  api.renderListChange('page');
  assert.equal(api.state.sessionPage, 2);
  assert.equal(api.els.breakdown.scrollTop, 0);
  assert.equal(api.rendered[0].rows, rows);
  assert.equal(api.rendered[0].options.reuseToolFilter, true);
  api.els.breakdown.scrollTop = 45;
  api.renderListChange('tool');
  assert.equal(api.state.sessionPage, 0);
  assert.equal(api.els.breakdown.scrollTop, 0);
  assert.equal(api.rendered[1].rows, rows);
  assert.equal(api.rendered[1].options.reuseToolFilter, false);
  assert.equal(api.rendered[1].options.fromSearch, false);
  assert.equal(api.full.length, 0);
});

test('navigation respects pending status changes, page plugins and new snapshots', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  for (const change of ['page', 'tool', 'query']) {
    const api = sessionListFixture();
    api.cacheSearchRows([], Date.now() + 100);
    t.mock.timers.tick(100);
    api.renderListChange(change);
    api.cacheSearchRows([]);
    api.plugins.add('main.session.content');
    api.renderListChange(change);
    api.plugins.clear();
    api.state.stats = {};
    api.renderListChange(change);
    assert.equal(api.full.length, 3);
    assert.equal(api.rendered.length, 0);
  }
});

test('idle session timestamps are refreshed on the first navigation after local midnight', t => {
  const now = new Date(2026, 11, 1, 23, 59, 59).getTime();
  const lastUsedAt = new Date(2026, 11, 1, 12).toISOString();
  const period = { sessions: { 'codex:one': { client: 'codex', totalTokens: 5, lastUsedAt } } };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  for (const range of ['month', 'allTime']) {
    for (const change of ['page', 'tool', 'query']) {
      t.mock.timers.setTime(now);
      const api = sessionListFixture();
      api.state.period = range;
      api.renderSessionList(period);
      assert.equal(api.rendered[0].rows[0].subtitle, '12:00');
      assert.equal(api.state.searchRowsCache.nextChangeAt, 0);
      api.renderListChange(change);
      assert.equal(api.rendered[1].rows, api.rendered[0].rows);
      t.mock.timers.tick(1000);
      api.renderListChange(change);
      assert.deepEqual(api.full, [{ fromSearch: change === 'query' }]);
      api.renderSessionList(period);
      assert.equal(api.rendered.at(-1).rows[0].subtitle, '12/01 12:00');
    }
  }
});

test('a fixed range replaced in place needs new rows before the scheduled repaint', () => {
  const api = sessionListFixture();
  api.state.stats.periods = { today: {} };
  api.cacheSearchRows([]);
  api.state.stats.periods.today = {};
  api.renderListChange('query');
  assert.deepEqual(api.full, [{ fromSearch: true }]);
  assert.equal(api.rendered.length, 0);
});

test('cached Sessions searches use current detail coverage without rebuilding the tool filter', () => {
  const api = sessionListFixture({ paged: {} });
  api.cacheSearchRows([]);
  for (const recovered of [true, false]) {
    api.state.detailsAvailable = recovered;
    api.renderListChange('query');
    assert.deepEqual(api.rendered.at(-1).options, {
      incompleteHint: recovered ? '' : 'sessions.incomplete', fromSearch: true, reuseToolFilter: true
    });
  }
  assert.equal(api.full.length, 0);
});

test('the search field expands and collapses with reduced-motion support', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/styles.css'), 'utf8');
  const hostStart = css.indexOf('.session-search-host {');
  const hostCss = css.slice(hostStart, css.indexOf('\n.session-search {', hostStart));
  const openStart = css.indexOf('.session-search-host.is-open {');
  const openCss = css.slice(openStart, css.indexOf('\n.session-search {', openStart));

  assert.match(hostCss, /height: 0;/);
  assert.match(hostCss, /margin-block: -4px;/);
  assert.match(hostCss, /transition:[\s\S]*?height 200ms cubic-bezier\(0\.22, 1, 0\.36, 1\),/);
  assert.match(openCss, /height: 30px;/);
  assert.match(openCss, /margin-block: -8px 4px;/);
  assert.match(openCss, /pointer-events: auto;/);
  assert.match(css, /:root\[data-reduce-motion="on"\] \.session-search-host \{ transition: none; \}/);
  assert.match(css,
    /@media \(prefers-reduced-motion: reduce\) \{\s*:root:not\(\[data-reduce-motion="off"\]\) \.session-search-host \{ transition: none; \}/);
});

test('search renders reuse matching rows without layout motion or rebuilding tool filters', () => {
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const start = app.indexOf('function renderRows(');
  const end = app.indexOf('\n}', start) + 2;
  const policy = require('../../src/electron/renderer/breakdownRenderPolicy');
  const state = { breakdown: 'session', period: 'today', sessionSearchQuery: '', sessionToolFilter: '', sessionPage: 0 };
  const calls = { capture: 0, animate: 0, tools: 0, replace: 0, update: 0 };
  const breakdown = {
    children: [],
    dataset: {},
    replaceChildren(...children) { this.children = children; calls.replace++; },
    append(...children) { this.children.push(...children); }
  };
  const noop = () => {};
  const batch = { active: false, calls: 0 };
  const statuses = [];
  const reasonixSessionList = { failed: false };
  const dependencies = {
    rendererDom,
    state, els: { breakdown }, ...policy,
    reasonixSessionList,
    fixedPeriodRangesApi: { isDerived: period => period === 'last7days' },
    document: { createElement() {
      const node = { setAttribute() {} };
      node.classList = { contains: name => node.className === name };
      return node;
    } },
    sessionSearchQuery: () => state.sessionSearchQuery,
    sessionRowsApi: { filterSessionRows },
    window: { TokenMonitorSessionToolFilter: require('../../src/electron/renderer/sessionToolFilter') },
    sessionToolFilter: { render(data) { calls.tools++; return data; } },
    renderSessionToolSubtotal: noop,
    sessionEntryValues: row => [row.sessionEntry, ...(row.groupRows || []).map(member => member.sessionEntry)]
      .map(value => (typeof value === 'string' ? value : '')),
    renderSessionEntryFilter: data => { calls.entries = (calls.entries || 0) + 1; return data; },
    renderSessionPager: noop,
    setSessionSearchStatus: (query, count) => statuses.push({ query, count }),
    currentCurrency: () => 'USD',
    currentLocale: () => 'en',
    detailTokenDisplaySignature: () => '0:0:western:en',
    t: key => key,
    rowRenderFingerprints: new WeakMap(),
    captureBreakdownMotion: () => { calls.capture++; return new Map(); },
    animateBreakdownFrom: () => { calls.animate++; },
    cancelRowNumberAnimation: noop,
    rowTemplate: data => ({
      dataset: { key: data.key },
      classList: { contains: () => false },
      querySelector: () => null
    }),
    updateRow: () => {
      calls.update++;
      assert.equal(batch.active, true);
    },
    renderToolDetailFooter: noop,
    renderProjectBreakdownFooter: noop,
    breakdownGhostNodes: pending => [{ textContent: pending ? 'home.usageCollecting' : 'home.noSessions' }, { textContent: '' }],
    sessionSearchEmptyNode: query => ({
      query, dataset: {}, classList: { contains: () => false }, querySelector: () => null
    }),
    overflowText: { batch: callback => {
      batch.active = true;
      batch.calls++;
      try { return callback(); } finally { batch.active = false; }
    } }
  };
  const renderRows = Function(...Object.keys(dependencies),
    `${app.slice(start, end)}\nreturn renderRows;`)(...Object.values(dependencies));
  const data = [
    { key: 'review', kind: 'session', name: 'Review PR', client: 'codex', value: 100 },
    { key: 'release', kind: 'session', name: 'Release notes', client: 'claude', value: 50 },
    { key: 'group', kind: 'summary', name: 'Review group', client: 'claude', value: 25, groupRows: [{ client: 'codex' }] }
  ];

  renderRows(data);
  assert.equal(calls.capture, 1);
  assert.equal(calls.animate, 1);
  assert.equal(calls.tools, 1);
  assert.equal(batch.calls, 1);
  const retained = breakdown.children[0];

  state.sessionSearchQuery = 'review';
  state.sessionToolFilter = 'codex';

  renderRows(data, { fromSearch: true, reuseToolFilter: true });
  assert.deepEqual(breakdown.children.map(row => row.dataset.key), ['review', 'group']);
  assert.deepEqual(statuses.at(-1), { query: 'review', count: 2 });
  assert.equal(breakdown.children[0], retained);
  assert.equal(calls.capture, 1);
  assert.equal(calls.animate, 1);
  assert.equal(calls.tools, 1);
  assert.equal(batch.calls, 2);

  const replacements = calls.replace;
  const updates = calls.update;
  state.sessionSearchQuery = 'REVIEW';
  renderRows(data, { fromSearch: true, reuseToolFilter: true });
  assert.equal(calls.replace, replacements);
  assert.equal(calls.update, updates);

  state.sessionSearchQuery = 'not found';
  renderRows(data, { fromSearch: true, reuseToolFilter: true });
  assert.equal(breakdown.children.length, 1);
  assert.equal(breakdown.children[0].query, 'not found');
  state.sessionSearchQuery = '';
  state.sessionToolFilter = '';
  renderRows(data, { fromSearch: true, reuseToolFilter: true });
  assert.equal(breakdown.children.length, 3);
  assert.equal(calls.capture, 1);
  assert.equal(calls.animate, 1);
  assert.equal(calls.tools, 1);
  assert.equal(batch.calls, 4);

  renderRows(data, { fromSearch: true });
  assert.equal(calls.tools, 2);
  assert.equal(calls.capture, 1);
  assert.equal(calls.animate, 1);

  reasonixSessionList.failed = true;
  renderRows(data, { incompleteHint: 'sessions.incomplete', fromSearch: true });
  assert.equal(breakdown.children[0].textContent, 'sessions.incomplete sessions.reasonixReadFailed');
  assert.equal(breakdown.children.length, 4, 'other sessions remain visible');

  state.sessionSearchQuery = 'not found';
  renderRows(data, { fromSearch: true });
  assert.equal(breakdown.children[0].textContent, 'sessions.reasonixReadFailed');
  assert.equal(breakdown.children[1].query, 'not found');

  state.period = 'last7days';
  renderRows(data, { fromSearch: true });
  assert.equal(breakdown.children[0].query, 'not found', 'derived periods do not read local Reasonix sessions');

  state.period = 'today';
  state.sessionSearchQuery = '';
  renderRows([], { fromSearch: true });
  assert.deepEqual(breakdown.children.map(child => child.textContent), ['sessions.reasonixReadFailed', ''],
    'an empty list with a failure keeps the failure as its reason over the ghosts');

  state.stats = { nativeRangesPending: true };
  renderRows([], { fromSearch: true });
  assert.deepEqual(breakdown.children.map(child => child.textContent), ['home.usageCollecting sessions.reasonixReadFailed', ''],
    'during the first scan the failure line also says usage is still being collected');
  delete state.stats;

  reasonixSessionList.failed = false;
  renderRows([], { fromSearch: true });
  assert.deepEqual(breakdown.children.map(child => child.textContent), ['home.noSessions', ''],
    'a successful empty result shows its reason and ghosts, not a failure');
});
