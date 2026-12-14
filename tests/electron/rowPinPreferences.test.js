'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  MAX_PINNED_ROWS,
  isRowPinned,
  normalizePinnedRowKeys,
  orderRowsWithPins,
  rowPinKeys,
  togglePinnedRowKey
} = require('../../src/electron/renderer/rowPinPreferences');
const { translate } = require('../../src/electron/renderer/i18n');

const rootDir = path.join(__dirname, '..', '..');
const electronDir = path.join(rootDir, 'src', 'electron');
const rendererDir = path.join(electronDir, 'renderer');

test('rowPinPreferences normalizes, deduplicates, preserves case and caps at MAX_PINNED_ROWS', () => {
  assert.equal(MAX_PINNED_ROWS, 10);
  assert.deepEqual(normalizePinnedRowKeys(null), []);
  assert.deepEqual(normalizePinnedRowKeys('not-an-array'), []);
  assert.deepEqual(
    normalizePinnedRowKeys(['  session:claude:AbC  ', '', 'session:claude:AbC', 42, 'project-a']),
    ['session:claude:AbC', 'project-a']
  );

  const overLimit = Array.from({ length: 13 }, (_, index) => `item-${index}`);
  assert.deepEqual(
    normalizePinnedRowKeys(overLimit),
    Array.from({ length: 10 }, (_, index) => `item-${index + 3}`)
  );
});

test('togglePinnedRowKey adds, removes and evicts oldest entry beyond limit', () => {
  let pinned = [];
  for (let index = 0; index < 10; index += 1) {
    pinned = togglePinnedRowKey(pinned, `proj-${index}`);
  }
  assert.equal(pinned.length, 10);
  assert.equal(isRowPinned(pinned, 'proj-0'), true);

  // Adding an 11th item keeps count bounded at 10 and drops the oldest pin.
  pinned = togglePinnedRowKey(pinned, 'proj-10');
  assert.equal(pinned.length, 10);
  assert.equal(isRowPinned(pinned, 'proj-0'), false);
  assert.equal(isRowPinned(pinned, 'proj-10'), true);

  // Toggling an existing pin removes it.
  pinned = togglePinnedRowKey(pinned, 'proj-5');
  assert.equal(pinned.length, 9);
  assert.equal(isRowPinned(pinned, 'proj-5'), false);
});

test('rowPinPreferences resolves stable alias keys across grouped/standalone rows', () => {
  const groupRow = {
    key: 'session-group:subagents:claude:p',
    pinKey: 'session:claude:p',
    pinMatchKeys: ['session:claude:p', 'session-group:subagents:claude:p']
  };
  assert.deepEqual(rowPinKeys(groupRow), ['session:claude:p', 'session-group:subagents:claude:p']);
  assert.equal(isRowPinned(['session:claude:p'], groupRow), true);
  assert.equal(isRowPinned(['session-group:subagents:claude:p'], groupRow), true);
  assert.deepEqual(togglePinnedRowKey(['session:claude:p'], groupRow), []);
  assert.deepEqual(togglePinnedRowKey([], groupRow), ['session:claude:p']);
  assert.deepEqual(
    orderRowsWithPins([{ key: 'other' }, groupRow], ['session:claude:p']).map((row) => row.key),
    ['session-group:subagents:claude:p', 'other']
  );
});

test('orderRowsWithPins floats pinned rows ahead while preserving unpinned order', () => {
  const rows = [
    { key: 'a', value: 300 },
    { key: 'b', value: 200 },
    { key: 'c', value: 100 }
  ];
  assert.deepEqual(orderRowsWithPins(rows, []).map((row) => row.key), ['a', 'b', 'c']);
  assert.deepEqual(orderRowsWithPins(rows, ['c', 'b']).map((row) => row.key), ['b', 'c', 'a']);
});

test('pinnedProjects and pinnedSessions persist through main settings normalization round-trip', () => {
  const main = fs.readFileSync(path.join(electronDir, 'main.js'), 'utf8');
  const defaults = fs.readFileSync(path.join(electronDir, 'settings', 'defaults.mts'), 'utf8');
  const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
  assert.ok(html.indexOf('rowPinPreferences.js') >= 0);
  assert.ok(html.indexOf('rowPinPreferences.js') < html.indexOf('sessionRows.js'));
  assert.ok(html.indexOf('rowPinPreferences.js') < html.indexOf('projectRows.js'));

  assert.match(defaults, /pinnedProjects:\s*\[\]\s*as string\[\]/);
  assert.match(defaults, /pinnedSessions:\s*\[\]\s*as string\[\]/);
  assert.match(main, /merged\.pinnedProjects\s*=\s*normalizePinnedRowKeys\(merged\.pinnedProjects\)/);
  assert.match(main, /merged\.pinnedSessions\s*=\s*normalizePinnedRowKeys\(merged\.pinnedSessions\)/);
  assert.match(main, /pinnedProjects:\s*normalizePinnedRowKeys\('pinnedProjects' in normalizedPatch/);
  assert.match(main, /pinnedSessions:\s*normalizePinnedRowKeys\('pinnedSessions' in normalizedPatch/);

  // Simulate persisted settings reload round-trip.
  const saved = {
    pinnedProjects: ['alpha', 'beta', 'alpha'],
    pinnedSessions: Array.from({ length: 12 }, (_, index) => `session:codex:id-${index}`)
  };
  const reloaded = {
    pinnedProjects: normalizePinnedRowKeys(saved.pinnedProjects),
    pinnedSessions: normalizePinnedRowKeys(saved.pinnedSessions)
  };
  assert.deepEqual(reloaded.pinnedProjects, ['alpha', 'beta']);
  assert.equal(reloaded.pinnedSessions.length, 10);
  assert.equal(reloaded.pinnedSessions[0], 'session:codex:id-2');
  assert.equal(reloaded.pinnedSessions[9], 'session:codex:id-11');
});

test('Projects view exposes the sort toggle independently of Sessions sort and search', () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const breakdownSearchPath = path.join(rendererDir, 'breakdownSearch.js');
  const breakdownSearchSource = fs.readFileSync(breakdownSearchPath, 'utf8');
  const clickStart = app.indexOf("els.sessionSortToggle.addEventListener('click'");
  const clickEnd = app.indexOf('els.sessionToolFilterItems.addEventListener', clickStart);

  const node = () => {
    const classes = new Set();
    const listeners = {};
    return {
      classes,
      attributes: {},
      ownerDocument: { createElement: () => node() },
      value: '',
      textContent: '',
      classList: { toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); } },
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(type, fn) { listeners[type] = fn; },
      dispatch(type) { listeners[type]?.(); }
    };
  };
  const els = {
    sessionSortToggle: node(),
    sessionSearchToggle: node(),
    sessionSearchHost: node(),
    sessionSearchInput: node(),
    sessionSearchClear: node(),
    sessionSearchStatus: { textContent: '' },
    breakdown: { scrollTop: 120 }
  };
  const state = {
    breakdown: 'project',
    openSession: null,
    sessionPage: 2,
    projectSort: 'tokens',
    sessionSort: 'recent',
    searchRowsCache: null
  };
  let renders = 0;
  let searchApi;
  const ctx = {
    window: {},
    state,
    els,
    t: (key) => ({ sortNewest: '↕ Newest', sortMostTokens: '↕ Most tokens' })[key] ?? key,
    render: () => { renders += 1; searchApi.sync(); }
  };
  vm.runInNewContext(breakdownSearchSource, ctx);
  searchApi = ctx.window.TokenMonitorBreakdownSearch.create({
    els,
    getView: () => state,
    t: ctx.t,
    onChange() {}
  });
  vm.runInNewContext(app.slice(clickStart, clickEnd), ctx);

  searchApi.sync();
  assert.equal(els.sessionSortToggle.classes.has('hidden'), false);
  assert.equal(els.sessionSortToggle.textContent, 'Most tokens');
  assert.equal(els.sessionSearchToggle.classes.has('hidden'), true);

  els.sessionSortToggle.dispatch('click');
  assert.equal(state.projectSort, 'recent');
  assert.equal(state.sessionSort, 'recent');
  assert.equal(state.sessionPage, 2, 'project sort toggle leaves session page untouched');
  assert.equal(els.breakdown.scrollTop, 0);
  assert.equal(els.sessionSortToggle.textContent, 'Newest');
  assert.equal(renders, 1);

  state.breakdown = 'session';
  searchApi.sync();
  assert.equal(els.sessionSortToggle.textContent, 'Newest');
  els.sessionSortToggle.dispatch('click');
  assert.equal(state.sessionSort, 'tokens');
  assert.equal(state.projectSort, 'recent');
  assert.equal(state.sessionPage, 0);
});

test('row pin button toggles pin settings without triggering row detail or accordion clicks', async () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const helperStart = app.indexOf('function effectivePinnedKeys(');
  const helperEnd = app.indexOf('function prefersReducedMotion(', helperStart);
  const toggleStart = app.indexOf('async function togglePinnedBreakdownRow(');
  const toggleEnd = app.indexOf("els.breakdown.addEventListener('scroll'", toggleStart);
  const clickStart = app.indexOf("els.breakdown.addEventListener('click'", toggleEnd);
  const clickEnd = app.indexOf("els.breakdown.addEventListener('keydown'", clickStart);

  const saves = [];
  const pendingSettingsPatches = new Set();
  let renders = 0;
  let openedDetail = 0;
  const state = {
    breakdown: 'project',
    period: 'today',
    sessionPage: 3,
    stats: { periods: { today: {} } },
    settings: { pinnedProjects: [], pinnedSessions: [] }
  };
  let breakdownClick;
  const els = {
    breakdown: {
      addEventListener(type, fn) {
        if (type === 'click') breakdownClick = fn;
      }
    }
  };
  const ctx = {
    state,
    els,
    pendingSettingsPatches,
    rowPinPreferencesApi: require('../../src/electron/renderer/rowPinPreferences'),
    settleOffscreenBreakdownNumbers() {},
    render: () => { renders += 1; },
    saveSettings: async (patch) => {
      pendingSettingsPatches.add(patch);
      saves.push(patch);
      return true;
    },
    sessionRowsApi: { sessionRowDetailAvailable: () => true },
    openSessionDetail: () => { openedDetail += 1; },
    renderSessionGroupDetail() {},
    sessionRowsForPeriod: () => [],
    displayedSessions: () => ({}),
    reasonixSessionList: null,
    window: { TokenMonitorDomReconcile: { data: () => ({}) } }
  };
  vm.runInNewContext(
    `${app.slice(helperStart, helperEnd)}\n${app.slice(toggleStart, toggleEnd)}\n${app.slice(clickStart, clickEnd)}\nglobalThis.effectivePinnedKeys = effectivePinnedKeys;`,
    ctx
  );

  const projectRow = { dataset: { key: 'alpha' } };
  const pinButton = { dataset: { rowPin: 'true' }, closest: (sel) => (sel === '.row' ? projectRow : null) };
  breakdownClick({ target: pinButton });
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.effectivePinnedKeys('pinnedProjects'))), ['alpha']);
  assert.deepEqual(JSON.parse(JSON.stringify(saves)), [{ pinnedProjects: ['alpha'] }]);
  assert.equal(renders, 1);
  assert.equal(openedDetail, 0);
  assert.equal(state.sessionPage, 3);

  // An older push containing [alpha] arrives while beta is still pending: UI keeps [alpha, beta].
  state.settings.pinnedProjects = ['alpha'];
  const betaRow = { dataset: { key: 'beta' } };
  const betaPinButton = { dataset: { rowPin: 'true' }, closest: (sel) => (sel === '.row' ? betaRow : null) };
  breakdownClick({ target: betaPinButton });
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.effectivePinnedKeys('pinnedProjects'))), ['alpha', 'beta']);
  assert.deepEqual(JSON.parse(JSON.stringify(saves[1])), { pinnedProjects: ['alpha', 'beta'] });
  pendingSettingsPatches.clear();

  // Clicking a grouped subagent row uses its stable alias target stored on row.dataset.
  state.breakdown = 'session';
  const sessionRow = {
    dataset: {
      key: 'session-group:subagents:claude:p',
      client: 'claude',
      sessionGroup: 'subagents:claude:p',
      pinKey: 'session:claude:p',
      pinMatchKeys: JSON.stringify(['session:claude:p', 'session-group:subagents:claude:p'])
    }
  };
  const sessionPinButton = { dataset: { rowPin: 'true' }, closest: (sel) => (sel === '.row' ? sessionRow : null) };
  breakdownClick({ target: sessionPinButton });
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(saves[2])), { pinnedSessions: ['session:claude:p'] });
  assert.equal(state.sessionPage, 0);
  assert.equal(openedDetail, 0);
  pendingSettingsPatches.clear();

  // Verify row pin translations exist in every locale with {name} placeholder.
  for (const locale of ['en', 'zh-TW', 'zh-CN', 'ko', 'ja', 'es', 'pt-BR']) {
    assert.match(translate(locale, 'rows.pin', { name: 'Demo' }), /Demo/);
    assert.match(translate(locale, 'rows.unpin', { name: 'Demo' }), /Demo/);
  }
});

test('updateRow toggles pin button visibility and aria state for application-owned rows only', () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const helperStart = app.indexOf('function effectivePinnedKeys(');
  const helperEnd = app.indexOf('function prefersReducedMotion(', helperStart);
  const rowTemplateStart = app.indexOf('function rowTemplate(');
  const rowTemplateEnd = app.indexOf('const DEVICE_DELETE_CONFIRMATION_MS', rowTemplateStart);
  const updateRowStart = app.indexOf('function updateRow(');
  const updateRowEnd = app.indexOf('function applyHomeListMark(', updateRowStart);
  const { FakeElement } = (() => {
    class ClassList {
      constructor() { this.set = new Set(); }
      add(...names) { for (const n of names) if (n) this.set.add(n); }
      remove(...names) { for (const n of names) this.set.delete(n); }
      toggle(name, force) {
        const next = force === undefined ? !this.set.has(name) : Boolean(force);
        if (next) this.set.add(name); else this.set.delete(name);
        return next;
      }
      contains(name) { return this.set.has(name); }
    }
    class El {
      constructor(tag = 'div') {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.dataset = {};
        this.style = { setProperty() {}, removeProperty() {} };
        this.attributes = new Map();
        this.classList = new ClassList();
      }
      set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
      get className() { return [...this.classList.set].join(' '); }
      set textContent(v) { this._text = String(v ?? ''); this.children = []; }
      get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : (this._text || ''); }
      set innerHTML(markup) {
        this.children = [];
        const stack = [this];
        for (const match of markup.matchAll(/<\/?([a-z0-9-]+)([^>]*)>/gi)) {
          const [full, tag, attrs] = match;
          if (full.startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
          const child = new El(tag);
          const cls = attrs.match(/class="([^"]*)"/);
          if (cls) child.className = cls[1];
          const pin = attrs.match(/data-row-pin="([^"]*)"/);
          if (pin) child.dataset.rowPin = pin[1];
          stack[stack.length - 1].children.push(child);
          if (!full.endsWith('/>')) stack.push(child);
        }
      }
      replaceChildren(...nodes) { this.children = nodes; }
      setAttribute(n, v) { this.attributes.set(n, String(v)); }
      getAttribute(n) { return this.attributes.get(n) ?? null; }
      removeAttribute(n) { this.attributes.delete(n); }
      querySelector(sel) {
        for (const child of this.children) {
          if (sel.startsWith('.') && child.classList.contains(sel.slice(1))) return child;
          const nested = child.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      }
    }
    return { FakeElement: El };
  })();

  const pendingSettingsPatches = new Set();
  const state = {
    breakdown: 'project',
    settings: { pinnedProjects: ['token-monitor'], pinnedSessions: ['session:claude:p'] }
  };
  const context = {
    document: { createElement: tag => new FakeElement(tag), createTextNode: text => { const el = new FakeElement('#text'); el._text = text; return el; } },
    rendererDom: { reconcileChildren: (p, n) => p.replaceChildren(...n), data: () => ({}) },
    window: { TokenMonitorDomReconcile: { data: () => ({}) } },
    state,
    pendingSettingsPatches,
    rowPinPreferencesApi: require('../../src/electron/renderer/rowPinPreferences'),
    rowLiveMarkup: '',
    overflowText: { update() {} },
    bindHoverMarquee() {},
    setHoverMarqueeText(el, text) { el.textContent = text || ''; },
    rowWidth: () => 50,
    iconKindFor: () => ({ kind: 'dot' }),
    rowNumberAnimations: new Map(),
    cancelRowNumberAnimation() {},
    updateRowContext() {},
    updateRowLive() {},
    applyBarScale() {},
    sessionRowsApi: require('../../src/electron/renderer/sessionRows'),
    formatNumber: n => String(n),
    formatDetailTokens: n => String(n),
    decorateDetailTokenElement() {},
    formatCost: n => `$${Number(n || 0).toFixed(2)}`,
    t: (key, params) => translate('en', key, params),
    renderToolDetailAccordion() {},
    renderDeviceAccordion() {},
    detailTokenDisplaySignature: () => 'sig'
  };
  vm.runInNewContext(
    `${app.slice(helperStart, helperEnd)}\n${app.slice(rowTemplateStart, rowTemplateEnd)}\n${app.slice(updateRowStart, updateRowEnd)}\nglobalThis.rowTemplate = rowTemplate;\nglobalThis.updateRow = updateRow;`,
    context
  );

  // Application-owned project row shows pin button.
  const projectRow = context.rowTemplate({ key: 'token-monitor', name: 'Token Monitor' });
  context.updateRow(projectRow, { name: 'Token Monitor', value: 100, cost: 1, max: 100, barValue: 100, color: '#6ab4f0', allowPin: true });
  const projectPin = projectRow.querySelector('.row-pin-button');
  assert.equal(projectPin.dataset.rowPin, 'true');
  assert.equal(projectPin.classList.contains('hidden'), false);
  assert.equal(projectPin.classList.contains('is-pinned'), true);
  assert.equal(projectRow.classList.contains('is-pinned'), true);
  assert.equal(projectPin.getAttribute('aria-pressed'), 'true');
  assert.equal(projectPin.getAttribute('aria-label'), 'Unpin Token Monitor');

  // Pending pin patches are reflected immediately even before settings:update push includes them.
  pendingSettingsPatches.add({ pinnedProjects: ['token-monitor', 'other-proj'] });
  const pendingRow = context.rowTemplate({ key: 'other-proj', name: 'Other Project' });
  context.updateRow(pendingRow, { name: 'Other Project', value: 80, cost: 1, max: 100, barValue: 80, color: '#6ab4f0', allowPin: true });
  assert.equal(pendingRow.querySelector('.row-pin-button').classList.contains('is-pinned'), true);
  pendingSettingsPatches.clear();

  // Plugin rows calling ctx.native.usageRow omit allowPin and stay unpinnable even in Projects view.
  const pluginRow = context.rowTemplate({ key: 'plugin-usage', name: 'Plugin Metric' });
  context.updateRow(pluginRow, { name: 'Plugin Metric', value: 50, cost: 0.5, max: 100, barValue: 50, color: '#6ab4f0' });
  assert.equal(pluginRow.querySelector('.row-pin-button').classList.contains('hidden'), true);
  assert.equal(pluginRow.querySelector('.row-pin-button').getAttribute('aria-pressed'), null);
  assert.match(app, /usageRow:\s*data\s*=>\s*\{[^}]*allowPin:\s*false/);
  assert.match(app, /updateUsageRow:\s*\(row,\s*data\)\s*=>\s*updateRow\(row,\s*\{\s*\.\.\.data,\s*allowPin:\s*false\s*\}\)/);

  // Session-group row matches a saved standalone session pin via pinKey / pinMatchKeys.
  state.breakdown = 'session';
  const groupedRow = context.rowTemplate({ key: 'session-group:subagents:claude:p', name: 'Parent Chat', kind: 'summary' });
  context.updateRow(groupedRow, {
    name: 'Parent Chat',
    kind: 'summary',
    client: 'claude',
    value: 90,
    cost: 1,
    max: 100,
    barValue: 90,
    color: '#6ab4f0',
    allowPin: true,
    pinKey: 'session:claude:p',
    pinMatchKeys: ['session:claude:p', 'session-group:subagents:claude:p']
  });
  assert.equal(groupedRow.querySelector('.row-pin-button').classList.contains('is-pinned'), true);
  assert.equal(groupedRow.querySelector('.row-pin-button').getAttribute('aria-pressed'), 'true');
  assert.equal(groupedRow.dataset.pinKey, 'session:claude:p');
  assert.deepEqual(JSON.parse(groupedRow.dataset.pinMatchKeys), ['session:claude:p', 'session-group:subagents:claude:p']);

  const sessionRow = context.rowTemplate({ key: 'session:codex:s2', name: 'Other Session', kind: 'session' });
  context.updateRow(sessionRow, { name: 'Other Session', kind: 'session', client: 'codex', value: 50, cost: 0.5, max: 100, barValue: 50, color: '#6ab4f0', allowPin: true });
  const sessionPin = sessionRow.querySelector('.row-pin-button');
  assert.equal(sessionPin.classList.contains('hidden'), false);
  assert.equal(sessionPin.classList.contains('is-pinned'), false);
  assert.equal(sessionPin.getAttribute('aria-pressed'), 'false');
  assert.equal(sessionPin.getAttribute('aria-label'), 'Pin Other Session to top');

  // Inside an open session-group detail view, member rows hide the pin button.
  state.openSession = { kind: 'session-group' };
  const memberRow = context.rowTemplate({ key: 'session:claude:p', name: 'Member', kind: 'session' });
  context.updateRow(memberRow, { name: 'Member', kind: 'session', client: 'claude', value: 50, cost: 0.5, max: 100, barValue: 50, color: '#6ab4f0' });
  const memberPin = memberRow.querySelector('.row-pin-button');
  assert.equal(memberPin.classList.contains('hidden'), true);
  assert.equal(memberRow.classList.contains('is-pinned'), false);
  state.openSession = null;

  state.breakdown = 'tool';
  const toolRow = context.rowTemplate({ key: 'codex', name: 'Codex' });
  context.updateRow(toolRow, { name: 'Codex', value: 50, cost: 0.5, max: 100, barValue: 50, color: '#6ab4f0', allowPin: true });
  const toolPin = toolRow.querySelector('.row-pin-button');
  assert.equal(toolPin.classList.contains('hidden'), true);
  assert.equal(toolPin.getAttribute('aria-pressed'), null);
});

test('projects Newest sort recovers omitted session pages for today and month recency', () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const helperStart = app.indexOf('function effectivePinnedKeys(');
  const helperEnd = app.indexOf('function prefersReducedMotion(', helperStart);
  const needsStart = app.indexOf('function needsPagedSessions(');
  const needsEnd = app.indexOf('function sessionBreakdownIncomplete(', needsStart);
  const displayedStart = app.indexOf('function displayedSessions(');
  const displayedEnd = app.indexOf('const sessionRowLabelCache', displayedStart);
  const projectRowsStart = app.indexOf('function projectRowsForPeriod(');
  const projectRowsEnd = app.indexOf('function rowsForPeriod(', projectRowsStart);

  const monthPeriod = {
    totalTokens: 101,
    projects: {
      a: { label: 'Project A', tokens: 500 },
      b: { label: 'Project B', tokens: 1 },
      c: { label: 'Project C', tokens: 100 }
    },
    sessions: {
      'claude:a1': { client: 'claude', projectLabel: 'Project A', totalTokens: 500, lastUsedAt: '2026-12-14T07:00:00Z' }
    }
  };
  const pagedSessions = {
    ...monthPeriod.sessions,
    'claude:b1': { client: 'claude', projectLabel: 'Project B', totalTokens: 1, lastUsedAt: '2026-12-14T09:00:00Z' },
    'claude:c1': { client: 'claude', projectLabel: 'Project C', totalTokens: 100, lastUsedAt: '2026-12-14T08:00:00Z' }
  };
  const state = {
    breakdown: 'project',
    period: 'month',
    projectSort: 'tokens',
    stats: {
      sessionDetailsOmitted: { month: 2 },
      periods: { month: monthPeriod }
    },
    settings: { pinnedProjects: [] },
    syncedFixedPeriod: null
  };
  const context = {
    state,
    pendingSettingsPatches: new Set(),
    rowPinPreferencesApi: require('../../src/electron/renderer/rowPinPreferences'),
    projectRowsApi: require('../../src/electron/renderer/projectRows'),
    clientLabels: { claude: 'Claude Code' },
    clientColors: { claude: '#f07178' },
    stableColor: () => '#73bdf5',
    modelColor: () => '#73bdf5',
    fallbackModelColors: ['#73bdf5'],
    t: (key) => key,
    syncedFixedPeriodKey: () => 'month-key'
  };
  vm.runInNewContext(
    `${app.slice(helperStart, helperEnd)}\n${app.slice(needsStart, needsEnd)}\n${app.slice(displayedStart, displayedEnd)}\n${app.slice(projectRowsStart, projectRowsEnd)}\nglobalThis.needsPagedSessions = needsPagedSessions;\nglobalThis.projectRowsForPeriod = projectRowsForPeriod;`,
    context
  );

  // Token sorting works immediately without fetching session pages.
  assert.equal(context.needsPagedSessions(), false);
  assert.deepEqual(context.projectRowsForPeriod(monthPeriod).map((row) => row.key), ['project a', 'project c', 'project b']);

  // Switching to Newest marks paged sessions needed and keeps token fallback until pages arrive.
  state.projectSort = 'recent';
  assert.equal(context.needsPagedSessions(), true);
  assert.deepEqual(context.projectRowsForPeriod(monthPeriod).map((row) => row.key), ['project a', 'project c', 'project b']);

  // Once paged sessions arrive, Project B (09:00, 1 token) precedes Project C (08:00, 100 tokens).
  state.syncedFixedPeriod = { key: 'month-key', snapshot: { detailsAvailable: true, period: { sessions: pagedSessions } } };
  assert.deepEqual(context.projectRowsForPeriod(monthPeriod).map((row) => row.key), ['project b', 'project c', 'project a']);
});
