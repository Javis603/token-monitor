// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { CredentialStore, persistSettingsAndCredentials } = require('../../src/shared/credentialStore');

const {
  MAX_PINNED_ROWS,
  displayPinnedRowKeys,
  isRowPinned,
  migratePinnedRowKeys,
  normalizePinnedRowKeys,
  orderRowsWithPins,
  rowPinKeys,
  togglePinnedRowKey
} = require('../../src/electron/renderer/rowPinPreferences');
const {
  groupSessionRows,
  handleBreakdownRowKeydown,
  sessionListRows,
  sessionRowsForPeriod
} = /** @type {{
  groupSessionRows: (rows: any[], options?: Record<string, any>) => any[],
  handleBreakdownRowKeydown: (event: { key: string, target: { dataset: { rowPin: string }, closest: (selector: string) => ({ click: () => void } | null) }, preventDefault: () => void }) => boolean,
  sessionListRows: (rows: any[], options?: Record<string, any>) => any[],
  sessionRowsForPeriod: (period: Record<string, any>, options?: Record<string, any>) => any[]
}} */ (require('../../src/electron/renderer/sessionRows'));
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
  /** @type {string[]} */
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

test('pinnedProjects and pinnedSessions persist through main settings normalization round-trip', (t) => {
  const main = fs.readFileSync(path.join(electronDir, 'main.js'), 'utf8');
  const defaults = fs.readFileSync(path.join(electronDir, 'settings', 'defaults.mts'), 'utf8');
  const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
  assert.ok(html.indexOf('rowPinPreferences.js') >= 0);
  assert.ok(html.indexOf('rowPinPreferences.js') < html.indexOf('sessionRows.js'));
  assert.ok(html.indexOf('rowPinPreferences.js') < html.indexOf('projectRows.js'));

  assert.match(defaults, /pinnedProjects:\s*\[\]\s*as string\[\]/);
  assert.match(defaults, /pinnedSessions:\s*\[\]\s*as string\[\]/);

  const loadStart = main.indexOf('    merged.pinnedProjects = normalizePinnedRowKeys(');
  const loadEnd = main.indexOf('    if (saved.sessionUsageArchiveEnabled !== undefined)', loadStart);
  const patchStart = main.indexOf('      pinnedProjects: normalizePinnedRowKeys(');
  const patchEnd = main.indexOf('      historyIntervalMs:', patchStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart);
  assert.ok(patchStart >= 0 && patchEnd > patchStart);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pin-settings-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const settingsPath = path.join(tmpDir, 'settings.json');
  const store = new CredentialStore(tmpDir);

  /** @param {Record<string, any>} current @param {Record<string, any>} patch */
  const applyMainPinPatch = (current, patch) => {
    const normalizedPatch = { ...patch };
    /** @type {any} */
    const patchCtx = {
      settings: current,
      normalizedPatch,
      normalizePinnedRowKeys
    };
    const merged = vm.runInNewContext(`({ ${main.slice(patchStart, patchEnd)} showToolIcons: normalizedPatch.showToolIcons ?? settings.showToolIcons })`, patchCtx);
    const next = { ...current, ...merged };
    persistSettingsAndCredentials({ store, settingsPath, settings: next, previousSettings: current });
    return next;
  };
  const reloadFromDisk = () => {
    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    /** @type {any} */
    const loadCtx = {
      merged: { pinnedProjects: [], pinnedSessions: [], showToolIcons: true, ...saved },
      normalizePinnedRowKeys
    };
    vm.runInNewContext(main.slice(loadStart, loadEnd), loadCtx);
    return loadCtx.merged;
  };

  let state = applyMainPinPatch({ pinnedProjects: [], pinnedSessions: [], showToolIcons: true }, {
    pinnedProjects: ['alpha', 'beta', 'alpha'],
    pinnedSessions: Array.from({ length: 12 }, (_, index) => `session:codex:id-${index}`)
  });
  let reloaded = reloadFromDisk();
  assert.deepEqual(reloaded.pinnedProjects, ['alpha', 'beta']);
  assert.equal(reloaded.pinnedSessions.length, 10);
  assert.equal(reloaded.pinnedSessions[0], 'session:codex:id-2');
  assert.equal(reloaded.pinnedSessions[9], 'session:codex:id-11');

  // An unrelated settings update preserves both pinned lists on disk.
  applyMainPinPatch(state, { showToolIcons: false });
  reloaded = reloadFromDisk();
  assert.equal(reloaded.showToolIcons, false);
  assert.deepEqual(reloaded.pinnedProjects, ['alpha', 'beta']);
  assert.equal(reloaded.pinnedSessions.length, 10);
  assert.equal(reloaded.pinnedSessions[0], 'session:codex:id-2');
});

test('Projects view exposes the sort toggle independently of Sessions sort and search', () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const breakdownSearchPath = path.join(rendererDir, 'breakdownSearch.js');
  const breakdownSearchSource = fs.readFileSync(breakdownSearchPath, 'utf8');
  const clickStart = app.indexOf("els.sessionSortToggle.addEventListener('click'");
  const clickEnd = app.indexOf('els.sessionToolFilterItems.addEventListener', clickStart);

  /**
   * @returns {{
   *   classes: Set<string>,
   *   attributes: Record<string, string>,
   *   ownerDocument: { createElement: () => any },
   *   value: string,
   *   textContent: string,
   *   classList: { toggle: (name: string, enabled?: boolean) => void },
   *   setAttribute: (name: string, value: string) => void,
   *   addEventListener: (type: string, fn: () => void) => void,
   *   dispatch: (type: string) => void
   * }}
   */
  const node = () => {
    const classes = new Set();
    /** @type {Record<string, () => void>} */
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
  /** @type {{ sync: () => void }} */
  let searchApi;
  /** @type {{ window: any, state: typeof state, els: typeof els, t: (key: string) => string, render: () => void }} */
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

  // When projectSortAvailable is false (e.g. remote allTime without lifetime recency), hide the sort toggle.
  let projectSortAvailable = false;
  let projectSortPending = false;
  const gatedSearch = ctx.window.TokenMonitorBreakdownSearch.create({
    els,
    getView: () => ({ ...state, projectSortAvailable, projectSortPending }),
    t: ctx.t,
    onChange() {}
  });
  state.breakdown = 'project';
  gatedSearch.sync();
  assert.equal(els.sessionSortToggle.classes.has('hidden'), true);
  projectSortAvailable = true;
  projectSortPending = true;
  state.projectSort = 'recent';
  gatedSearch.sync();
  assert.equal(els.sessionSortToggle.classes.has('hidden'), false);
  assert.equal(els.sessionSortToggle.classes.has('is-pending'), true);
  assert.equal(els.sessionSortToggle.attributes['aria-busy'], 'true');
  assert.equal(els.sessionSortToggle.textContent, 'Newest…');
  projectSortPending = false;
  gatedSearch.sync();
  assert.equal(els.sessionSortToggle.classes.has('is-pending'), false);
  assert.equal(els.sessionSortToggle.textContent, 'Newest');

  // When readAllTimeProjects clears projectsIncomplete on the recovered copy, click activation uses the recovered snapshot.
  const recoveredStats = {
    projectsIncomplete: false,
    devices: [{ deviceId: 'local-dev', periods: { month: { totalTokens: 100 }, allTime: { totalTokens: 500 } } }]
  };
  /** @type {any} */
  const recoveredCtx = {
    state: { breakdown: 'project', period: 'allTime', projectSort: 'tokens', stats: { projectsIncomplete: true }, settings: { deviceId: 'local-dev' } },
    els: { breakdown: { scrollTop: 10 }, sessionSortToggle: node() },
    render: () => {},
    readAllTimeProjects: () => recoveredStats,
    isProjectSortAvailable: (/** @type {{ projectsIncomplete?: boolean }} */ stats) => stats?.projectsIncomplete !== true
  };
  vm.runInNewContext(app.slice(clickStart, clickEnd), recoveredCtx);
  recoveredCtx.els.sessionSortToggle.dispatch('click');
  assert.equal(recoveredCtx.state.projectSort, 'recent');

  // Unrecovered project stats keep blocking clicks.
  recoveredCtx.readAllTimeProjects = () => ({ projectsIncomplete: true });
  recoveredCtx.state.projectSort = 'tokens';
  recoveredCtx.els.sessionSortToggle.dispatch('click');
  assert.equal(recoveredCtx.state.projectSort, 'tokens');
});

test('row pin button toggles pin settings without triggering row detail or accordion clicks', async () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const helperStart = app.indexOf('function effectivePinnedKeys(');
  const helperEnd = app.indexOf('function prefersReducedMotion(', helperStart);
  const toggleStart = app.indexOf('async function togglePinnedBreakdownRow(');
  const toggleEnd = app.indexOf("els.breakdown.addEventListener('scroll'", toggleStart);
  const clickStart = app.indexOf("els.breakdown.addEventListener('click'", toggleEnd);
  const clickEnd = app.indexOf("els.breakdown.addEventListener('keydown'", clickStart);

  const pushStart = app.indexOf('function setRendererSettings(');
  const pushEnd = app.indexOf('function periodContentAvailability(', pushStart);

  /** @type {any[]} */
  const saves = [];
  /** @type {Set<Record<string, any>>} */
  const pendingSettingsPatches = new Set();
  let renders = 0;
  let openedDetail = 0;
  let holdSave = false;
  let failSave = false;
  /** @type {() => void} */
  let releaseSave = () => {};
  /** @type {(reason?: any) => void} */
  let rejectSave = () => {};
  /** @type {{ breakdown: string, period: string, sessionPage: number, searchRowsCache: any, stats: any, currentTotal: number, openSession: any, settings: { pinnedProjects: string[], pinnedSessions: string[] } }} */
  const state = {
    breakdown: 'project',
    period: 'today',
    sessionPage: 3,
    searchRowsCache: null,
    stats: { periods: { today: {} } },
    currentTotal: 0,
    openSession: null,
    settings: { pinnedProjects: [], pinnedSessions: [] }
  };
  /** @type {(event: any) => void} */
  let breakdownClick = () => {};
  const els = {
    totalTokens: { textContent: '' },
    breakdown: {
      /** @param {string} type @param {(event: any) => void} fn */
      addEventListener(type, fn) {
        if (type === 'click') breakdownClick = fn;
      }
    }
  };
  /** @type {any} */
  const ctx = {
    state,
    els,
    pendingSettingsPatches,
    failedPinnedSessionMigration: '',
    rowPinPreferencesApi: require('../../src/electron/renderer/rowPinPreferences'),
    tokenNumberAnimationApi: { normalize: () => 'none' },
    fixedPeriodRangesApi: { slotForSelection: () => '', normalizeMonthMode: () => 'month' },
    detailTokenDisplayApi: { reset() {} },
    allTimeSessions: { invalidate() {}, ensure() {} },
    currentLocale: () => 'en',
    updateTotalCompact() {},
    settleOffscreenBreakdownNumbers() {},
    render: () => { renders += 1; },
    /** @param {Record<string, any>} patch */
    saveSettings: async (patch) => {
      pendingSettingsPatches.add(patch);
      saves.push(patch);
      if (holdSave) {
        try {
          await new Promise((resolve, reject) => {
            releaseSave = () => resolve(true);
            rejectSave = reject;
          });
        } finally {
          pendingSettingsPatches.delete(patch);
        }
        return true;
      }
      pendingSettingsPatches.delete(patch);
      if (failSave) {
        state.settings = { pinnedProjects: [], pinnedSessions: [] };
        throw new Error('disk full');
      }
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
    `${app.slice(helperStart, helperEnd)}\n${app.slice(pushStart, pushEnd)}\n${app.slice(toggleStart, toggleEnd)}\n${app.slice(clickStart, clickEnd)}\nglobalThis.effectivePinnedKeys = effectivePinnedKeys;\nglobalThis.setRendererSettings = setRendererSettings;\nglobalThis.pinErrorState = () => (pinSaveErrors.pinnedProjects ? 'pinnedProjects' : pinSaveErrors.pinnedSessions ? 'pinnedSessions' : '');\nglobalThis.pinErrors = () => ({ ...pinSaveErrors });`,
    ctx
  );

  const projectRow = { dataset: { key: 'alpha' } };
  const pinButton = { dataset: { rowPin: 'true' }, closest: (/** @type {string} */ sel) => (sel === '.row' ? projectRow : null) };
  breakdownClick({ target: pinButton });
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.effectivePinnedKeys('pinnedProjects'))), ['alpha']);
  assert.deepEqual(JSON.parse(JSON.stringify(saves)), [{ pinnedProjects: ['alpha'] }]);
  assert.equal(renders, 1);
  assert.equal(openedDetail, 0);
  assert.equal(state.sessionPage, 3);

  // An older push containing [alpha] arrives through setRendererSettings while beta is still pending: UI keeps [alpha, beta].
  holdSave = true;
  const betaRow = { dataset: { key: 'beta' } };
  const betaPinButton = { dataset: { rowPin: 'true' }, closest: (/** @type {string} */ sel) => (sel === '.row' ? betaRow : null) };
  breakdownClick({ target: betaPinButton });
  ctx.setRendererSettings({ pinnedProjects: ['alpha'], pinnedSessions: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedProjects)), ['alpha', 'beta']);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.effectivePinnedKeys('pinnedProjects'))), ['alpha', 'beta']);
  assert.deepEqual(JSON.parse(JSON.stringify(saves[1])), { pinnedProjects: ['alpha', 'beta'] });
  holdSave = false;
  releaseSave();
  await Promise.resolve();

  // Failed persistence records pinSaveFailedField for both Projects and Sessions so the user sees an error to retry.
  failSave = true;
  const gammaRow = { dataset: { key: 'gamma' } };
  const gammaPinButton = { dataset: { rowPin: 'true' }, closest: (/** @type {string} */ sel) => (sel === '.row' ? gammaRow : null) };
  breakdownClick({ target: gammaPinButton });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.pinErrorState(), 'pinnedProjects');
  failSave = false;
  assert.equal(typeof rejectSave, 'function');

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
  const sessionPinButton = { dataset: { rowPin: 'true' }, closest: (/** @type {string} */ sel) => (sel === '.row' ? sessionRow : null) };
  breakdownClick({ target: sessionPinButton });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(saves[3])), { pinnedSessions: ['session:claude:p'] });
  // Successful pinnedSessions save clears only its own field error while preserving unresolved pinnedProjects error.
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.pinErrors())), { pinnedProjects: true, pinnedSessions: false });
  assert.equal(state.sessionPage, 0);

  failSave = true;
  breakdownClick({ target: sessionPinButton });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.pinErrors())), { pinnedProjects: true, pinnedSessions: true });
  failSave = false;
  assert.equal(openedDetail, 0);
  pendingSettingsPatches.clear();

  // A newer successful pinnedProjects write clears the prior error and ignores an older in-flight rejection.
  state.breakdown = 'project';
  /** @type {Array<{ resolve: (v: boolean) => void, reject: (err: Error) => void }>} */
  const deferredSaves = [];
  ctx.saveSettings = (/** @type {Record<string, any>} */ patch) => {
    saves.push(patch);
    return new Promise((resolve, reject) => {
      deferredSaves.push({ resolve, reject });
    });
  };
  breakdownClick({ target: gammaPinButton });
  breakdownClick({ target: gammaPinButton });
  assert.equal(deferredSaves.length, 2);
  deferredSaves[1].resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.pinErrors().pinnedProjects, false);
  deferredSaves[0].reject(new Error('stale failure'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.pinErrors().pinnedProjects, false);

  // Unpinning a focused session row that moves off page 1 keeps keyboard focus in the breakdown list.
  state.breakdown = 'session';
  state.settings = { ...state.settings, pinnedSessions: ['session:claude:p'] };
  let focusedTarget = /** @type {any} */ (null);
  const movedButton = { dataset: { rowPin: 'true' }, closest: (/** @type {string} */ sel) => (sel === '.row' ? movedRow : null) };
  const movedRow = { dataset: { key: 'session:claude:p', pinKey: 'session:claude:p' } };
  const remainingPinBtn = { focus(/** @type {any} */ opts) { focusedTarget = { target: 'remaining-pin', opts }; } };
  const remainingRow = {
    dataset: { key: 'session:claude:other' },
    querySelector: (/** @type {string} */ sel) => (sel === '.row-pin-button:not(.hidden)' ? remainingPinBtn : null)
  };
  const hasPinnedRow = () => (state.settings?.pinnedSessions || []).includes('session:claude:p');
  ctx.els.breakdown = {
    contains: (/** @type {any} */ node) => (hasPinnedRow() ? node === movedButton : node === remainingPinBtn),
    querySelectorAll: () => (hasPinnedRow() ? [movedRow, remainingRow] : [remainingRow])
  };
  let focusRenders = 0;
  ctx.render = () => { focusRenders += 1; };
  ctx.saveSettings = async (/** @type {Record<string, any>} */ patch) => {
    saves.push(patch);
    return true;
  };
  ctx.document = /** @type {any} */ ({ activeElement: movedButton });
  try {
    breakdownClick({ target: movedButton });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    delete ctx.document;
  }
  assert.deepEqual(JSON.parse(JSON.stringify(saves.at(-1))), { pinnedSessions: [] });
  assert.equal(focusRenders >= 1, true);
  assert.deepEqual(JSON.parse(JSON.stringify(focusedTarget)), { target: 'remaining-pin', opts: { preventScroll: true } });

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
      constructor() { /** @type {Set<string>} */ this.set = new Set(); }
      /** @param {...string} names */
      add(...names) { for (const n of names) if (n) this.set.add(n); }
      /** @param {...string} names */
      remove(...names) { for (const n of names) this.set.delete(n); }
      /** @param {string} name @param {boolean} [force] @returns {boolean} */
      toggle(name, force) {
        const next = force === undefined ? !this.set.has(name) : Boolean(force);
        if (next) this.set.add(name); else this.set.delete(name);
        return next;
      }
      /** @param {string} name @returns {boolean} */
      contains(name) { return this.set.has(name); }
    }
    class El {
      /** @param {string} [tag] */
      constructor(tag = 'div') {
        this.tagName = tag.toUpperCase();
        /** @type {El[]} */
        this.children = [];
        /** @type {Record<string, string>} */
        this.dataset = {};
        this.style = { setProperty() {}, removeProperty() {} };
        /** @type {Map<string, string>} */
        this.attributes = new Map();
        this.classList = new ClassList();
        this._text = '';
      }
      set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
      get className() { return [...this.classList.set].join(' '); }
      set textContent(v) { this._text = String(v ?? ''); this.children = []; }
      /** @returns {string} */
      get textContent() { return this.children.length ? this.children.map((/** @type {El} */ c) => c.textContent).join('') : (this._text || ''); }
      /** @param {string} markup */
      set innerHTML(markup) {
        this.children = [];
        /** @type {El[]} */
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
      /** @param {...El} nodes */
      replaceChildren(...nodes) { this.children = nodes; }
      /** @param {string} n @param {string | boolean | number} v */
      setAttribute(n, v) { this.attributes.set(n, String(v)); }
      /** @param {string} n @returns {string | null} */
      getAttribute(n) { return this.attributes.get(n) ?? null; }
      /** @param {string} n */
      removeAttribute(n) { this.attributes.delete(n); }
      /** @param {string} sel @returns {El | null} */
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
  /** @type {{ breakdown: string, openSession: any, settings: { pinnedProjects: string[], pinnedSessions: string[] } }} */
  const state = {
    breakdown: 'project',
    openSession: null,
    settings: { pinnedProjects: ['token-monitor'], pinnedSessions: ['session:claude:p'] }
  };
  const ctx = /** @type {any} */ ({
    document: { createElement: (/** @type {string} */ tag) => new FakeElement(tag), createTextNode: (/** @type {string} */ text) => { const el = new FakeElement('#text'); el._text = text; return el; } },
    rendererDom: { reconcileChildren: (/** @type {any} */ p, /** @type {any[]} */ n) => p.replaceChildren(...n), data: () => ({}) },
    window: { TokenMonitorDomReconcile: { data: () => ({}) } },
    state,
    pendingSettingsPatches,
    failedPinnedSessionMigration: '',
    rowPinPreferencesApi: require('../../src/electron/renderer/rowPinPreferences'),
    rowLiveMarkup: '',
    overflowText: { update() {} },
    bindHoverMarquee() {},
    setHoverMarqueeText(/** @type {any} */ el, /** @type {string} */ text) { el.textContent = text || ''; },
    rowWidth: () => 50,
    iconKindFor: () => ({ kind: 'dot' }),
    rowNumberAnimations: new Map(),
    cancelRowNumberAnimation() {},
    updateRowContext() {},
    updateRowLive() {},
    applyBarScale() {},
    sessionRowsApi: require('../../src/electron/renderer/sessionRows'),
    formatNumber: (/** @type {number} */ n) => String(n),
    formatDetailTokens: (/** @type {number} */ n) => String(n),
    decorateDetailTokenElement() {},
    formatCost: (/** @type {number} */ n) => `$${Number(n || 0).toFixed(2)}`,
    t: (/** @type {string} */ key, /** @type {Record<string, any>} */ params) => translate('en', key, params),
    renderToolDetailAccordion() {},
    renderDeviceAccordion() {},
    detailTokenDisplaySignature: () => 'sig'
  });
  const context = ctx;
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

test('projects Newest sort recovers omitted session pages for today and month recency', async () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const helperStart = app.indexOf('function effectivePinnedKeys(');
  const helperEnd = app.indexOf('function prefersReducedMotion(', helperStart);
  const needsStart = app.indexOf('function needsPagedSessions(');
  const needsEnd = app.indexOf('function sessionBreakdownIncomplete(', needsStart);
  const displayedStart = app.indexOf('function displayedSessions(');
  const displayedEnd = app.indexOf('const sessionRowLabelCache', displayedStart);
  const projectRowsStart = app.indexOf('function projectSortContext(');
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
  /** @type {{ breakdown: string, period: string, projectSort: string, stats: any, settings: { pinnedProjects: string[], deviceId?: string }, syncedFixedPeriod: any }} */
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
  /** @type {any} */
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
    t: (/** @type {string} */ key) => key,
    syncedFixedPeriodKey: () => 'month-key'
  };
  vm.runInNewContext(
    `${app.slice(helperStart, helperEnd)}\n${app.slice(needsStart, needsEnd)}\n${app.slice(displayedStart, displayedEnd)}\n${app.slice(projectRowsStart, projectRowsEnd)}\nglobalThis.needsPagedSessions = needsPagedSessions;\nglobalThis.projectRowsForPeriod = projectRowsForPeriod;`,
    context
  );

  // Token sorting works immediately without fetching session pages.
  assert.equal(context.needsPagedSessions(), false);
  assert.deepEqual(context.projectRowsForPeriod(monthPeriod).map((/** @type {{ key?: string }} */ row) => row.key), ['project a', 'project c', 'project b']);

  // Switching to Newest marks paged sessions needed and keeps token fallback until pages arrive.
  state.projectSort = 'recent';
  assert.equal(context.needsPagedSessions(), true);
  assert.deepEqual(context.projectRowsForPeriod(monthPeriod).map((/** @type {{ key?: string }} */ row) => row.key), ['project a', 'project c', 'project b']);

  // Once paged sessions arrive, Project B (09:00, 1 token) precedes Project C (08:00, 100 tokens).
  state.syncedFixedPeriod = { key: 'month-key', snapshot: { detailsAvailable: true, period: { sessions: pagedSessions } } };
  assert.deepEqual(context.projectRowsForPeriod(monthPeriod).map((/** @type {{ key?: string }} */ row) => row.key), ['project b', 'project c', 'project a']);

  // Unrecoverable Today/Month omission hides Newest sort instead of advertising Newest while stuck on token sort.
  vm.runInNewContext('globalThis.isProjectSortAvailable = isProjectSortAvailable; globalThis.isProjectSortPending = isProjectSortPending;', context);
  state.period = 'month';
  state.syncedFixedPeriod = null;
  state.stats = {
    snapshot: { id: 0, source: 'sync' },
    sessionDetailsOmitted: { month: 2 },
    periods: { month: monthPeriod }
  };
  assert.equal(context.isProjectSortAvailable(), false);
  // Once published fixed-range revisions make recovery possible, Newest is available and marked pending until pages arrive.
  state.stats = {
    snapshot: { id: 0, source: 'sync' },
    sessionDetailsOmitted: { month: 2 },
    fixedRangeRevisions: { 'local-dev': 'rev-1' },
    devices: [{ deviceId: 'local-dev', sessionDetailsOmitted: { month: 2 }, periodWindows: { today: { key: '2026-12-14' } } }],
    periods: { month: monthPeriod }
  };
  state.projectSort = 'recent';
  assert.equal(context.isProjectSortAvailable(), true);
  assert.equal(context.isProjectSortPending(), true);
  // Once requestSyncedFixedPeriod exhausts retries (retryAt: Infinity, pending: false), stop showing pending and hide Newest.
  state.syncedFixedPeriod = { key: 'month-key', pending: false, retryAt: Infinity, snapshot: null };
  assert.equal(context.isProjectSortAvailable(), false);
  assert.equal(context.isProjectSortPending(), false);
  state.syncedFixedPeriod = null;

  // All Time with omitted Month sessions where main fell back to withoutConfirmedOwners (all sourceDevice.ambiguous) disables Newest.
  state.period = 'allTime';
  state.stats = {
    snapshot: { id: 0, source: 'sync' },
    sessionDetailsOmitted: { month: 2 },
    fixedRangeRevisions: { 'remote-dev': 'rev-1' },
    devices: [{ deviceId: 'remote-dev', periods: { month: { totalTokens: 600 }, allTime: { totalTokens: 600 } } }],
    periods: {
      allTime: {
        totalTokens: 600,
        projects: { a: { label: 'Project A', tokens: 500 }, b: { label: 'Project B', tokens: 100 } },
        sessions: {
          'claude:a1': { client: 'claude', projectLabel: 'Project A', totalTokens: 500, lastUsedAt: '2026-12-14T07:00:00Z', sourceDevice: { ambiguous: true } },
          'claude:b1': { client: 'claude', projectLabel: 'Project B', totalTokens: 100, lastUsedAt: '2026-12-14T09:00:00Z', sourceDevice: { ambiguous: true } }
        }
      }
    }
  };
  assert.equal(context.isProjectSortAvailable(), false);
  assert.deepEqual(context.projectRowsForPeriod(state.stats.periods.allTime).map((/** @type {{ key?: string }} */ row) => row.key), ['project a', 'project b']);

  // Remote allTime lifetime activity without pre-month sessions keeps token sorting active and hides Newest sort.
  const allTimePeriod = {
    totalTokens: 1000,
    projects: {
      a: { label: 'Project A', tokens: 500 },
      b: { label: 'Project B', tokens: 100 },
      c: { label: 'Project C', tokens: 300 }
    },
    sessions: {
      'claude:b1': { client: 'claude', projectLabel: 'Project B', totalTokens: 100, lastUsedAt: '2026-12-14T09:00:00Z' }
    }
  };
  state.period = 'allTime';
  state.projectSort = 'recent';
  state.settings = { pinnedProjects: [], deviceId: 'local-dev' };
  state.stats = {
    snapshot: { id: 1, source: 'sync' },
    devices: [
      { deviceId: 'local-dev', periods: { month: { totalTokens: 100 }, allTime: { totalTokens: 100 } } },
      { deviceId: 'remote-dev', periods: { month: { totalTokens: 100 }, allTime: { totalTokens: 900 } } }
    ],
    periods: { allTime: allTimePeriod }
  };
  vm.runInNewContext('globalThis.isProjectSortAvailable = isProjectSortAvailable;', context);
  assert.equal(context.isProjectSortAvailable(), false);
  assert.deepEqual(context.projectRowsForPeriod(allTimePeriod).map((/** @type {{ key?: string }} */ row) => row.key), ['project a', 'project c', 'project b']);

  // Single local device waits for current() allTime session pull even when an older pull from the same source loaded.
  let isAllTimeCurrent = false;
  context.allTimeSessions = { loaded: () => true, current: () => isAllTimeCurrent };
  state.stats = {
    snapshot: { id: 2, source: 'local' },
    devices: [
      { deviceId: 'local-dev', periods: { month: { totalTokens: 100 }, allTime: { totalTokens: 900 } } }
    ],
    periods: {
      allTime: {
        ...allTimePeriod,
        sessions: {
          ...allTimePeriod.sessions,
          'claude:a1': { client: 'claude', projectLabel: 'Project A', totalTokens: 500, lastUsedAt: '2026-11-10T09:00:00Z' },
          'claude:c1': { client: 'claude', projectLabel: 'Project C', totalTokens: 300, lastUsedAt: '2026-11-20T09:00:00Z' }
        }
      }
    }
  };
  assert.equal(context.isProjectSortAvailable(), true);
  assert.equal(context.isProjectSortPending(), true);
  assert.deepEqual(context.projectRowsForPeriod(state.stats.periods.allTime).map((/** @type {{ key?: string }} */ row) => row.key), ['project a', 'project c', 'project b']);
  isAllTimeCurrent = true;
  assert.equal(context.isProjectSortPending(), false);
  assert.equal(context.isProjectSortAvailable(), true);
  assert.deepEqual(context.projectRowsForPeriod(state.stats.periods.allTime).map((/** @type {{ key?: string }} */ row) => row.key), ['project b', 'project c', 'project a']);

  // Once allTime sessions are current, an untimestamped positive-token project disables Newest sort.
  state.stats = {
    snapshot: { id: 3, source: 'local' },
    devices: [{ deviceId: 'local-dev', periods: { month: { totalTokens: 100 }, allTime: { totalTokens: 900 } } }],
    periods: {
      allTime: {
        ...allTimePeriod,
        sessions: {
          ...allTimePeriod.sessions,
          'claude:a1': { client: 'claude', projectLabel: 'Project A', totalTokens: 500, lastUsedAt: '2026-11-10T09:00:00Z' }
        }
      }
    }
  };
  assert.equal(context.isProjectSortAvailable(), false);

  // Failed allTime session read triggers settled repaint, clears busy state, and hides Newest sort.
  const { createAllTimeSessionsLoader } = require('../../src/electron/renderer/allTimeSessions');
  let rejectAllTimeRead = /** @type {((err: Error) => void) | null} */ (null);
  let settledRepaints = 0;
  const loader = createAllTimeSessionsLoader({
    fetchSessions: () => new Promise((_, reject) => { rejectAllTimeRead = reject; }),
    currentSnapshot: () => state.stats?.snapshot,
    needed: () => true,
    onLoaded: () => {},
    onError: () => {},
    onSettled: () => {
      if (loader.hasFailed()) settledRepaints += 1;
    }
  });
  context.allTimeSessions = loader;
  state.stats = {
    snapshot: { id: 5, source: 'local' },
    devices: [{ deviceId: 'local-dev', periods: { month: { totalTokens: 100 }, allTime: { totalTokens: 900 } } }],
    periods: {
      allTime: {
        ...allTimePeriod,
        sessions: {
          ...allTimePeriod.sessions,
          'claude:a1': { client: 'claude', projectLabel: 'Project A', totalTokens: 500, lastUsedAt: '2026-11-10T09:00:00Z' },
          'claude:c1': { client: 'claude', projectLabel: 'Project C', totalTokens: 300, lastUsedAt: '2026-11-20T09:00:00Z' }
        }
      }
    }
  };
  loader.ensure();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.isProjectSortPending(), true);
  assert.equal(context.isProjectSortAvailable(), true);
  assert.equal(typeof rejectAllTimeRead, 'function');
  rejectAllTimeRead?.(new Error('allTime read failed'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settledRepaints, 1);
  assert.equal(context.isProjectSortPending(), false);
  assert.equal(context.isProjectSortAvailable(), false);

  // Multi-device month recovery requires EVERY non-expired omitted-session device to have a revision.
  const projectRowsApi = require('../../src/electron/renderer/projectRows');
  const multiDeviceBase = {
    snapshot: { id: 4, source: 'sync' },
    fixedRangeRevisions: { 'dev-a': 'rev-a' },
    devices: [
      { deviceId: 'dev-a', sessionDetailsOmitted: { month: 2 }, periodWindows: { today: { key: '2026-12-15' }, month: { endsAt: '2027-01-01T00:00:00Z' } } },
      { deviceId: 'dev-b', sessionDetailsOmitted: { month: 1 }, periodWindows: { today: { key: '2026-12-15' }, month: { endsAt: '2027-01-01T00:00:00Z' } } }
    ]
  };
  const nowMs = Date.parse('2026-12-15T12:00:00Z');
  assert.equal(projectRowsApi.canRecoverPeriodSessionDetails(multiDeviceBase, 'month', { hubMode: 'sync', hasPagedSessionReader: true, nowMs }), false);
  // Expired omitted device without a revision does not block recovery for active devices.
  const withExpiredDevice = {
    ...multiDeviceBase,
    devices: [
      multiDeviceBase.devices[0],
      { deviceId: 'dev-b', sessionDetailsOmitted: { month: 1 }, periodWindows: { today: { key: '2026-12-15' }, month: { endsAt: '2026-12-01T00:00:00Z' } } }
    ]
  };
  assert.equal(projectRowsApi.canRecoverPeriodSessionDetails(withExpiredDevice, 'month', { hubMode: 'sync', hasPagedSessionReader: true, nowMs }), true);
});

test('pinned sessions stay at the top across sort toggles while unpinned order matches existing sorting', () => {
  const rows = [
    { key: 'session:codex:small-new', kind: 'session', name: 'Small New', value: 100, cost: 1, sortTime: 30 },
    { key: 'session:claude:big-old', kind: 'session', name: 'Big Old', value: 500, cost: 2, sortTime: 10 },
    { key: 'session:codex:mid-mid', kind: 'session', name: 'Mid', value: 300, cost: 1.5, sortTime: 20 }
  ];

  // Unpinned matches existing Newest and Most tokens orders.
  assert.deepEqual(groupSessionRows(rows, { sortBy: 'recent' }).map((/** @type {{ key: string }} */ row) => row.key), [
    'session:codex:small-new', 'session:codex:mid-mid', 'session:claude:big-old'
  ]);
  assert.deepEqual(groupSessionRows(rows, { sortBy: 'tokens' }).map((/** @type {{ key: string }} */ row) => row.key), [
    'session:claude:big-old', 'session:codex:mid-mid', 'session:codex:small-new'
  ]);

  // Pinned rows stay ahead under both sort modes.
  assert.deepEqual(groupSessionRows(rows, { sortBy: 'recent', pinnedKeys: ['session:claude:big-old'] }).map((/** @type {{ key: string }} */ row) => row.key), [
    'session:claude:big-old', 'session:codex:small-new', 'session:codex:mid-mid'
  ]);
  assert.deepEqual(groupSessionRows(rows, { sortBy: 'tokens', pinnedKeys: ['session:codex:small-new'] }).map((/** @type {{ key: string }} */ row) => row.key), [
    'session:codex:small-new', 'session:claude:big-old', 'session:codex:mid-mid'
  ]);
});

test('handleBreakdownRowKeydown ignores Enter/Space inside nested pin button', () => {
  for (const key of ['Enter', ' ']) {
    let clicked = 0;
    let prevented = false;
    /** @typedef {{ dataset: { rowPin: string }, closest: (selector: string) => ({ click: () => void } | null) }} PinButtonDouble */
    /** @typedef {{ key: string, target: PinButtonDouble, preventDefault: () => void }} BreakdownKeydownEvent */
    const row = {
      click() { clicked += 1; }
    };
    /** @type {PinButtonDouble} */
    const pinButton = {
      dataset: { rowPin: 'true' },
      closest(selector) {
        if (selector.includes('.row[role="button"]')) return row;
        return null;
      }
    };
    /** @type {BreakdownKeydownEvent} */
    const event = {
      key,
      target: pinButton,
      preventDefault() { prevented = true; }
    };
    const result = handleBreakdownRowKeydown(event);
    assert.equal(result, false);
    assert.equal(prevented, false);
    assert.equal(clicked, 0);
  }
});

test('pinned standalone session retains pin precedence when grouped with subagent', () => {
  const standalone = [
    { key: 'session:claude:other', kind: 'session', client: 'claude', name: 'Other', value: 900, cost: 9, sortTime: 300 },
    { key: 'session:claude:p', kind: 'session', client: 'claude', name: 'Parent', value: 100, cost: 1, sortTime: 100 }
  ];
  const withSubagent = [
    ...standalone,
    { key: 'session:claude:child', kind: 'session', client: 'claude', parentKey: 'session:claude:p', name: 'Child', value: 150, cost: 1.5, sortTime: 200 }
  ];

  // Standalone pin keeps parent first before grouping.
  assert.deepEqual(
    groupSessionRows(standalone, { sortBy: 'tokens', pinnedKeys: ['session:claude:p'] }).map((/** @type {{ key: string }} */ row) => row.key),
    ['session:claude:p', 'session:claude:other']
  );

  // Once child subagent groups under parent, group retains pin precedence and stable pinKey.
  const grouped = groupSessionRows(withSubagent, { sortBy: 'tokens', pinnedKeys: ['session:claude:p'] });
  assert.deepEqual(grouped.map((/** @type {{ key: string }} */ row) => row.key), ['session-group:subagents:claude:p', 'session:claude:other']);
  assert.equal(grouped[0].pinKey, 'session:claude:p');
  assert.equal(isRowPinned(['session:claude:p'], grouped[0]), true);

  // Pinning while grouped stores standalone parent key so reverting to standalone keeps pin; unpinning clears it.
  const pinnedFromGroup = togglePinnedRowKey([], grouped[0]);
  assert.deepEqual(pinnedFromGroup, ['session:claude:p']);
  assert.deepEqual(togglePinnedRowKey(pinnedFromGroup, grouped[0]), []);
});

test('multi-rollout conversation pins stay stable across periods with disjoint rollouts', () => {
  const monthSessions = {
    'codex:a': { client: 'codex', sessionId: 'a', t3ThreadId: 'thread-1', totalTokens: 100, costUsd: 1, lastUsedAt: '2026-12-13T08:00:00Z' },
    'codex:c': { client: 'codex', sessionId: 'c', t3ThreadId: 'thread-1', totalTokens: 120, costUsd: 1, lastUsedAt: '2026-12-13T09:00:00Z' },
    'codex:b': { client: 'codex', sessionId: 'b', t3ThreadId: 'thread-1', totalTokens: 80, costUsd: 1, lastUsedAt: '2026-12-14T10:00:00Z' },
    'claude:other': { client: 'claude', sessionId: 'other', totalTokens: 9000, costUsd: 9, lastUsedAt: '2026-12-14T11:00:00Z' }
  };
  const dec13Sessions = {
    'codex:a': monthSessions['codex:a'],
    'codex:c': monthSessions['codex:c'],
    'claude:other': monthSessions['claude:other']
  };
  const todaySessions = {
    'codex:b': monthSessions['codex:b'],
    'claude:other': monthSessions['claude:other']
  };

  // Pinning in Month stores the stable conversation-group key instead of newest rollout B.
  const monthInitial = sessionListRows(sessionRowsForPeriod({ sessions: monthSessions }), { sortBy: 'tokens' });
  const monthGroup = monthInitial.find((/** @type {{ key: string }} */ row) => row.key === 'session-group:subagents:t3:thread-1');
  const savedPins = togglePinnedRowKey([], monthGroup);
  assert.deepEqual(savedPins, ['session-group:subagents:t3:thread-1']);

  // Month, Dec 13 range (excluding rollout B), and Today (standalone B) all remain pinned first.
  const monthPinned = sessionListRows(sessionRowsForPeriod({ sessions: monthSessions }), { sortBy: 'tokens', pinnedKeys: savedPins });
  assert.deepEqual(monthPinned.map((/** @type {{ key: string }} */ row) => row.key), ['session-group:subagents:t3:thread-1', 'session:claude:other']);
  assert.equal(isRowPinned(savedPins, monthPinned[0]), true);

  const dec13Pinned = sessionListRows(sessionRowsForPeriod({ sessions: dec13Sessions }), { sortBy: 'tokens', pinnedKeys: savedPins });
  assert.deepEqual(dec13Pinned.map((/** @type {{ key: string }} */ row) => row.key), ['session-group:subagents:t3:thread-1', 'session:claude:other']);
  assert.equal(isRowPinned(savedPins, dec13Pinned[0]), true);

  const todayPinned = sessionListRows(sessionRowsForPeriod({ sessions: todaySessions }), { sortBy: 'tokens', pinnedKeys: savedPins });
  assert.deepEqual(todayPinned.map((/** @type {{ key: string }} */ row) => row.key), ['session:codex:b', 'session:claude:other']);
  assert.equal(isRowPinned(savedPins, todayPinned[0]), true);

  // Standalone rollout keys continue matching as aliases when present in the visible range.
  const dec13Alias = sessionListRows(sessionRowsForPeriod({ sessions: dec13Sessions }), { sortBy: 'tokens', pinnedKeys: ['session:codex:c'] });
  assert.deepEqual(dec13Alias.map((/** @type {{ key: string }} */ row) => row.key), ['session-group:subagents:t3:thread-1', 'session:claude:other']);
});

test('saved Codex native pin survives T3 linkage across periods and migrates canonically', async () => {
  const beforeLink = {
    'codex:n1': { client: 'codex', sessionId: 'n1', nativeSessionId: 'N', totalTokens: 50, costUsd: 0.5, lastUsedAt: '2026-12-13T09:00:00Z' },
    'claude:big': { client: 'claude', sessionId: 'big', totalTokens: 5000, costUsd: 5, lastUsedAt: '2026-12-14T10:00:00Z' }
  };
  const standaloneBefore = sessionListRows(sessionRowsForPeriod({ sessions: beforeLink }), { sortBy: 'tokens' });
  const savedPins = togglePinnedRowKey([], standaloneBefore.find((/** @type {{ key: string }} */ row) => row.key === 'session:codex:n1'));
  assert.deepEqual(savedPins, ['session-group:subagents:codex:N']);

  // Period contains only linked rollout N2 while N still exists in month fallback sessions.
  const monthWithBoth = {
    'codex:n1': { ...beforeLink['codex:n1'], t3ThreadId: 'T' },
    'codex:n2': { client: 'codex', sessionId: 'n2', nativeSessionId: 'N2', t3ThreadId: 'T', totalTokens: 40, costUsd: 0.4, lastUsedAt: '2026-12-14T11:00:00Z' },
    'claude:big': beforeLink['claude:big']
  };
  const todayOnlyN2 = {
    'codex:n2': monthWithBoth['codex:n2'],
    'claude:big': beforeLink['claude:big']
  };
  // While N is visible alongside N2 (in month), N2 carries N's alias directly in pinMatchKeys.
  const rowsInMonth = sessionListRows(
    sessionRowsForPeriod({ sessions: monthWithBoth }),
    { sortBy: 'tokens', pinnedKeys: savedPins }
  );
  assert.equal(rowsInMonth[0].key, 'session-group:subagents:t3:T');
  assert.equal(isRowPinned(savedPins, rowsInMonth[0]), true);
  // Native Codex group pin stays preserved on disk while displayPinnedRowKeys expands T3 display alias.
  assert.deepEqual(migratePinnedRowKeys(savedPins, rowsInMonth), { next: ['session-group:subagents:codex:N'], changed: false });
  assert.deepEqual(displayPinnedRowKeys(savedPins, rowsInMonth), ['session-group:subagents:codex:N', 'session-group:subagents:t3:T']);
  // Revoking T3 linkage keeps the native Codex conversation pinned via its preserved native key.
  const revokedRows = sessionListRows(
    sessionRowsForPeriod({ sessions: { 'codex:n1': beforeLink['codex:n1'], 'claude:big': beforeLink['claude:big'] } }),
    { sortBy: 'tokens', pinnedKeys: savedPins }
  );
  assert.equal(revokedRows[0].key, 'session:codex:n1');
  assert.equal(isRowPinned(savedPins, revokedRows[0]), true);

  // Even when Today contains only N2, app.js migratePinnedSessionAliases resolves N -> T from month grouping.
  const rawTodayRows = sessionListRows(sessionRowsForPeriod({ sessions: todayOnlyN2 }), { sortBy: 'tokens' });
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const helperStart = app.indexOf('function effectivePinnedKeys(');
  const helperEnd = app.indexOf('function prefersReducedMotion(', helperStart);
  const migrateStart = app.indexOf('let failedPinnedSessionMigration =');
  const migrateEnd = app.indexOf("els.breakdown.addEventListener('scroll'", migrateStart);
  /** @type {any[]} */
  const saves = [];
  let shouldFailSave = false;
  /** @type {{ breakdown: string, period: string, sessionSort: string, stats: any, settings: { pinnedSessions: string[] } }} */
  const state = {
    breakdown: 'session',
    period: 'today',
    sessionSort: 'tokens',
    stats: { periods: { month: { sessions: monthWithBoth } } },
    settings: { pinnedSessions: ['session-group:subagents:codex:N'] }
  };
  /** @type {any} */
  const vmCtx = {
    state,
    pendingSettingsPatches: new Set(),
    rowPinPreferencesApi: require('../../src/electron/renderer/rowPinPreferences'),
    sessionRowsApi: require('../../src/electron/renderer/sessionRows'),
    sessionPresentationOptions: () => ({}),
    render() {},
    /** @param {Record<string, any>} patch */
    saveSettings: async (patch) => {
      saves.push(patch);
      if (shouldFailSave) throw new Error('disk full');
      return true;
    }
  };
  vm.runInNewContext(
    `${app.slice(helperStart, helperEnd)}\n${app.slice(migrateStart, migrateEnd)}\nglobalThis.migratePinnedSessionAliases = migratePinnedSessionAliases;\nglobalThis.resolveDisplayPinnedSessionKeys = resolveDisplayPinnedSessionKeys;\nglobalThis.togglePinnedBreakdownRow = togglePinnedBreakdownRow;`,
    vmCtx
  );
  assert.equal(vmCtx.migratePinnedSessionAliases(rawTodayRows), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session-group:subagents:codex:N']);
  assert.deepEqual(vmCtx.resolveDisplayPinnedSessionKeys(rawTodayRows), ['session-group:subagents:codex:N', 'session-group:subagents:t3:T']);

  // Split identities in month are preserved without rewriting to a shared T3 group key.
  const splitSessions = {
    'codex:a': { client: 'codex', sessionId: 'a', t3ThreadId: 'T-split', totalTokens: 50, costUsd: 0.5, lastUsedAt: '2026-12-13T09:00:00Z' },
    'codex:a-child': { client: 'codex', sessionId: 'a-child', t3ThreadId: 'T-split', parentClient: 'codex', parentSessionId: 'p1', totalTokens: 20, costUsd: 0.2, lastUsedAt: '2026-12-13T09:05:00Z' },
    'codex:b-child': { client: 'codex', sessionId: 'b-child', t3ThreadId: 'T-split', parentClient: 'codex', parentSessionId: 'p2', totalTokens: 30, costUsd: 0.3, lastUsedAt: '2026-12-13T09:10:00Z' }
  };
  state.stats = { periods: { month: { sessions: splitSessions } } };
  state.settings.pinnedSessions = ['session:codex:a'];
  assert.equal(vmCtx.migratePinnedSessionAliases(rawTodayRows), false);
  // Even when Today contains only unconflicted codex:a (matching T-split), Month conflict preserves session:codex:a.
  const todayOnlySplitA = sessionListRows(sessionRowsForPeriod({ sessions: { 'codex:a': splitSessions['codex:a'] } }), { sortBy: 'tokens' });
  assert.equal(vmCtx.migratePinnedSessionAliases(todayOnlySplitA), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a']);
  assert.equal(saves.length, 0);

  // Conversely, when Today has conflicting split rows and truncated Month only retains codex:a,
  // session-group:subagents:codex:N still stays preserved on disk while display resolution expands t3:T.
  state.stats = { periods: { month: { sessions: { ...monthWithBoth, 'codex:a': splitSessions['codex:a'] } } } };
  state.settings.pinnedSessions = ['session:codex:a', 'session-group:subagents:codex:N'];
  const todaySplitRows = sessionListRows(sessionRowsForPeriod({ sessions: { ...splitSessions, 'codex:n2': monthWithBoth['codex:n2'] } }), { sortBy: 'tokens' });
  assert.equal(vmCtx.migratePinnedSessionAliases(todaySplitRows), false);
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a', 'session-group:subagents:codex:N']);
  assert.deepEqual(vmCtx.resolveDisplayPinnedSessionKeys(todaySplitRows), ['session:codex:a', 'session-group:subagents:codex:N', 'session-group:subagents:t3:T']);
  assert.equal(saves.length, 0);
  saves.length = 0;

  // Loaded allTime conflicts (older than Month) also protect split pin session:codex:a even when Today and Month only retain a.
  state.stats = {
    periods: {
      month: { sessions: { 'codex:a': splitSessions['codex:a'] } },
      allTime: { sessions: splitSessions }
    }
  };
  state.settings.pinnedSessions = ['session:codex:a'];
  assert.equal(vmCtx.migratePinnedSessionAliases(todayOnlySplitA), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a']);
  assert.equal(saves.length, 0);

  // Synced cached allTime conflicts also protect split pin session:codex:a when stats.periods.allTime is empty.
  state.stats = { periods: { month: { sessions: { 'codex:a': splitSessions['codex:a'] } }, allTime: { sessions: {} } } };
  vmCtx.state.syncedFixedPeriodCache = new Map([['allTime', { snapshot: { period: { sessions: splitSessions } } }]]);
  assert.equal(vmCtx.migratePinnedSessionAliases(todayOnlySplitA), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a']);
  vmCtx.state.syncedFixedPeriodCache = null;

  // Switching from Today (retaining split conflicts) to Month (retaining only codex:a) also preserves session:codex:a.
  state.period = 'month';
  state.stats = {
    periods: {
      today: { sessions: splitSessions },
      month: { sessions: { 'codex:a': splitSessions['codex:a'] } },
      allTime: { sessions: { 'codex:a': splitSessions['codex:a'] } }
    }
  };
  assert.equal(vmCtx.migratePinnedSessionAliases(todayOnlySplitA), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a']);
  state.period = 'today';

  // Loaded derived periods (e.g. last7 in stats.periods and cached week snapshot) also protect split pin session:codex:a.
  state.stats = {
    periods: {
      today: { sessions: { 'codex:a': splitSessions['codex:a'] } },
      month: { sessions: { 'codex:a': splitSessions['codex:a'] } },
      allTime: { sessions: { 'codex:a': splitSessions['codex:a'] } },
      last7: { sessions: splitSessions }
    }
  };
  assert.equal(vmCtx.migratePinnedSessionAliases(todayOnlySplitA), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a']);

  state.stats = {
    periods: {
      today: { sessions: { 'codex:a': splitSessions['codex:a'] } },
      month: { sessions: { 'codex:a': splitSessions['codex:a'] } },
      allTime: { sessions: { 'codex:a': splitSessions['codex:a'] } }
    }
  };
  vmCtx.state.syncedFixedPeriodCache = new Map([['week', { snapshot: { period: { sessions: splitSessions } } }]]);
  assert.equal(vmCtx.migratePinnedSessionAliases(todayOnlySplitA), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a']);
  vmCtx.state.syncedFixedPeriodCache = null;

  // Clicking Pin on standalone T3 rollout codex:a preserves session:codex:a so split Month rows keep A pinned.
  const clickedPins = togglePinnedRowKey([], todayOnlySplitA.find((/** @type {{ key: string }} */ row) => row.key === 'session:codex:a'));
  assert.deepEqual(clickedPins, ['session:codex:a']);
  const splitMonthAfterClick = sessionListRows(sessionRowsForPeriod({ sessions: splitSessions }), { sortBy: 'tokens', pinnedKeys: clickedPins });
  assert.equal(splitMonthAfterClick[0].key, 'session:codex:a');
  assert.equal(isRowPinned(clickedPins, splitMonthAfterClick[0]), true);

  // Opening an unconflicted period before Month loads expands T-split for display only without discarding session:codex:a.
  const unsplitDisjoint = {
    'codex:a': { client: 'codex', sessionId: 'a', t3ThreadId: 'T-split', totalTokens: 50, costUsd: 0.5, lastUsedAt: '2026-12-13T09:00:00Z' },
    'codex:b': { client: 'codex', sessionId: 'b', t3ThreadId: 'T-split', totalTokens: 40, costUsd: 0.4, lastUsedAt: '2026-12-14T09:00:00Z' }
  };
  const unsplitGroupRows = sessionListRows(sessionRowsForPeriod({ sessions: unsplitDisjoint }), { sortBy: 'tokens' });
  const onlyB = sessionListRows(sessionRowsForPeriod({ sessions: { 'codex:b': unsplitDisjoint['codex:b'] } }), { sortBy: 'tokens' });
  state.period = 'today';
  state.stats = { periods: { month: { sessions: unsplitDisjoint } } };
  state.settings.pinnedSessions = ['session:codex:a'];
  vm.runInNewContext('globalThis.resolveDisplayPinnedSessionKeys = resolveDisplayPinnedSessionKeys;', vmCtx);
  assert.equal(vmCtx.migratePinnedSessionAliases(todayOnlySplitA), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session:codex:a']);
  const displayPins = vmCtx.resolveDisplayPinnedSessionKeys(onlyB);
  assert.deepEqual(JSON.parse(JSON.stringify(displayPins)), ['session:codex:a', 'session-group:subagents:t3:T-split']);
  assert.equal(isRowPinned(displayPins, onlyB[0]), true);
  assert.deepEqual(displayPinnedRowKeys(['session:codex:a'], onlyB, undefined, unsplitGroupRows), ['session:codex:a', 'session-group:subagents:t3:T-split']);
  // Unpinning via the display-aliased disjoint rollout removes the underlying saved rollout key cleanly,
  // even when B's own rollout key is ALSO saved alongside A's rollout key.
  state.settings.pinnedSessions = ['session:codex:a', 'session:codex:b'];
  await vmCtx.togglePinnedBreakdownRow(onlyB[0]);
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), []);
  saves.length = 0;
  state.settings.pinnedSessions = ['session:codex:a'];

  // Standalone row appearing before the shared group row in referenceRows still resolves the shared T3 key so B stays pinned.
  const standaloneABeforeGroup = [
    ...todayOnlySplitA,
    ...unsplitGroupRows
  ];
  assert.deepEqual(
    displayPinnedRowKeys(['session:codex:a'], onlyB, undefined, standaloneABeforeGroup),
    ['session:codex:a', 'session-group:subagents:t3:T-split']
  );

  // Per-row alias metadata remains O(1) even when a T3 thread has many rollouts in the period.
  /** @type {Record<string, any>} */
  const manyRollouts = {};
  for (let index = 0; index < 25; index += 1) {
    manyRollouts[`codex:r-${index}`] = {
      client: 'codex',
      sessionId: `r-${index}`,
      t3ThreadId: 'T-many',
      totalTokens: 10,
      costUsd: 0.1,
      lastUsedAt: '2026-12-14T09:00:00Z'
    };
  }
  const manyStandaloneRows = sessionRowsForPeriod({ sessions: manyRollouts });
  assert.ok(manyStandaloneRows.every((row) => (row.pinMatchKeys || []).length <= 4));

  // Cached session search renders restore the resolved display pin state from searchRowsCache.
  const cacheStart = app.indexOf('function cacheSearchRows(');
  const cacheEnd = app.indexOf('const BREAKDOWN_EMPTY_KEYS =', cacheStart);
  /** @type {any} */
  const cacheCtx = {
    state: {
      breakdown: 'session',
      period: 'today',
      sessionPage: 0,
      rowSignature: '',
      openSession: null,
      periodLoadingReason: '',
      searchRowsCache: null,
      stats: { periods: { today: { sessions: { 'codex:b': unsplitDisjoint['codex:b'] } } } },
      settings: { pinnedSessions: ['session:codex:a'] }
    },
    els: { breakdown: { scrollTop: 0 } },
    activeDisplayPinnedSessions: null,
    pluginContent: null,
    visibleStatsSurface: () => 'main',
    localDayKey: () => '2026-12-14',
    syncSessionSearchChrome() {},
    sessionBreakdownIncomplete: () => false,
    overflowText: { batch: (/** @type {() => void} */ fn) => fn() },
    render() {},
    /** @type {string[] | null} */
    seenDisplayPins: null,
    renderRows: () => { cacheCtx.seenDisplayPins = cacheCtx.activeDisplayPinnedSessions; }
  };
  vm.runInNewContext(`${app.slice(cacheStart, cacheEnd)}\nglobalThis.cacheSearchRows = cacheSearchRows;\nglobalThis.renderListChange = renderListChange;`, cacheCtx);
  cacheCtx.cacheSearchRows(onlyB, 0, '2026-12-14', ['session:codex:a', 'session-group:subagents:t3:T-split']);
  cacheCtx.renderListChange('query');
  assert.deepEqual(JSON.parse(JSON.stringify(cacheCtx.seenDisplayPins)), ['session:codex:a', 'session-group:subagents:t3:T-split']);
  assert.equal(cacheCtx.activeDisplayPinnedSessions, null);
  // Once Month loads with split conflicts, persisted session:codex:a restores the split row pin directly.
  const lateSplitMonth = sessionListRows(sessionRowsForPeriod({ sessions: splitSessions }), { sortBy: 'tokens', pinnedKeys: state.settings.pinnedSessions });
  assert.equal(isRowPinned(state.settings.pinnedSessions, lateSplitMonth.find((/** @type {{ key: string }} */ row) => row.key === 'session:codex:a')), true);

  // Failed persistence stops write retries on subsequent renders while keeping resolved aliases active for display.
  const legacyAliasRows = [
    {
      key: 'session-group:subagents:t3:T-new',
      pinKey: 'session-group:subagents:t3:T-new',
      pinMatchKeys: ['session-group:subagents:t3:T-new', 'session-group:subagents:legacy:L']
    },
    ...rawTodayRows
  ];
  state.stats = { periods: { month: { sessions: {} } } };
  state.settings.pinnedSessions = ['session-group:subagents:legacy:L'];
  shouldFailSave = true;
  assert.equal(vmCtx.migratePinnedSessionAliases(legacyAliasRows), true);
  await Promise.resolve();
  assert.equal(saves.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(saves[0])), { pinnedSessions: ['session-group:subagents:t3:T-new'] });
  // Simulate saveSettings catch reloading persisted settings and rendering again.
  state.settings.pinnedSessions = ['session-group:subagents:legacy:L'];
  assert.equal(vmCtx.migratePinnedSessionAliases(legacyAliasRows), true);
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session-group:subagents:t3:T-new']);
  assert.equal(saves.length, 1);

  // Explicit user toggle clears the failure latched state, and successful migration upgrades legacy -> T-new cleanly.
  state.settings.pinnedSessions = ['session-group:subagents:legacy:L'];
  shouldFailSave = false;
  await vmCtx.togglePinnedBreakdownRow({ key: 'session:claude:big' });
  await vmCtx.togglePinnedBreakdownRow({ key: 'session:claude:big' });
  const savesAfterToggle = saves.length;
  assert.equal(vmCtx.migratePinnedSessionAliases(legacyAliasRows), true);
  await Promise.resolve();
  assert.deepEqual(JSON.parse(JSON.stringify(state.settings.pinnedSessions)), ['session-group:subagents:t3:T-new']);
  assert.deepEqual(JSON.parse(JSON.stringify(saves[savesAfterToggle])), { pinnedSessions: ['session-group:subagents:t3:T-new'] });

  // Once migrated, no further writes occur when the canonical key is already saved.
  assert.equal(vmCtx.migratePinnedSessionAliases(legacyAliasRows), false);
  assert.equal(saves.length, savesAfterToggle + 1);
});
