'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  createAllTimeSessionsLoader,
  withAllTimeSessions
} = require('../../src/electron/renderer/allTimeSessions');

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(options = {}) {
  const calls = [];
  const loaded = [];
  const errors = [];
  let needed = options.needed ?? true;
  let current = { id: 1, source: 0 };
  const loader = createAllTimeSessionsLoader({
    fetchSessions: (id) => new Promise((resolve, reject) => calls.push({ id, resolve, reject })),
    currentSnapshot: () => current,
    needed: () => needed,
    onLoaded: () => loaded.push(loader.attach(stats(current))),
    onError: (error) => errors.push(error)
  });
  return {
    loader,
    calls,
    loaded,
    errors,
    setNeeded: (value) => { needed = value; },
    // A new snapshot is adopted: the renderer's stats change, then invalidate.
    adopt: (snapshot) => { current = snapshot; loader.invalidate(); }
  };
}

function stats(snapshot = { id: 1, source: 0 }) {
  return { periods: { today: { sessions: {} }, allTime: { totalTokens: 9 } }, limits: {}, snapshot };
}

test('attaching copies the pulled list onto new stats without touching them', () => {
  const input = stats();
  assert.equal(withAllTimeSessions(input, null), input, 'nothing pulled yet');
  const sessions = { 'claude:a': { totalTokens: 9 } };
  const result = withAllTimeSessions(input, sessions);
  assert.equal(result.periods.allTime.sessions, sessions);
  assert.equal(result.periods.allTime.totalTokens, 9);
  assert.equal(result.periods.today, input.periods.today);
  assert.equal(result.limits, input.limits);
  assert.equal(Object.hasOwn(input.periods.allTime, 'sessions'), false);
  const noAllTime = { periods: { today: {} } };
  assert.equal(withAllTimeSessions(noAllTime, sessions), noAllTime);
  assert.equal(withAllTimeSessions(null, sessions), null);
});

test('a pull starts only when the list is stale and something shows it', async () => {
  const { loader, calls, loaded, setNeeded, adopt } = harness({ needed: false });
  loader.ensure();
  await settle();
  assert.equal(calls.length, 0, 'not needed');

  setNeeded(true);
  loader.ensure();
  await settle();
  assert.equal(calls.length, 1);
  calls[0].resolve({ 'claude:a': { totalTokens: 9 } });
  await settle();
  assert.equal(loaded.length, 1);
  assert.equal(loader.loaded(), true);
  assert.deepEqual(loaded[0].periods.allTime.sessions, { 'claude:a': { totalTokens: 9 } });

  loader.ensure();
  await settle();
  assert.equal(calls.length, 1, 'fresh until new stats arrive');
  adopt({ id: 2, source: 0 });
  loader.ensure();
  await settle();
  assert.deepEqual(calls.map((call) => call.id), [1, 2], 'each pull names the snapshot on screen');
});

test('stats that arrive during a pull are read by one more pull, not by parallel ones', async () => {
  const { loader, calls, adopt } = harness();
  loader.ensure();
  await settle();
  adopt({ id: 2, source: 0 });
  loader.ensure();
  adopt({ id: 3, source: 0 });
  loader.ensure();
  await settle();
  assert.equal(calls.length, 1, 'one pull in flight');

  calls[0].resolve({ old: {} });
  await settle();
  assert.equal(calls.length, 2, 'the newer stats are pulled once');
  assert.equal(calls[1].id, 3);
  calls[1].resolve({ fresh: {} });
  await settle();
  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys(loader.attach(stats({ id: 3, source: 0 })).periods.allTime.sessions), ['fresh']);
});

test('a list never crosses to another source, even when it lands after the switch', async () => {
  const { loader, calls, loaded, adopt } = harness();
  loader.ensure();
  await settle();
  calls[0].resolve({ 'hub-a': {} });
  await settle();
  assert.ok(loader.attach(stats({ id: 2, source: 0 })).periods.allTime.sessions, 'same source: kept until the next pull');
  const otherHub = stats({ id: 5, source: 1 });
  assert.equal(loader.attach(otherHub), otherHub, 'another source gets nothing attached');

  adopt({ id: 2, source: 0 });
  loader.ensure();
  await settle();
  adopt({ id: 5, source: 1 });
  calls[1].resolve({ 'hub-a-late': {} });
  await settle();
  assert.equal(loaded.length, 1, 'the late list from the old source is dropped');
  assert.equal(loader.loaded(), false);
  assert.equal(calls.length, 3, 'and the new source is pulled instead');
  assert.equal(calls[2].id, 5);
  calls[2].resolve({ 'hub-b': {} });
  await settle();
  assert.deepEqual(Object.keys(loader.attach(otherHub).periods.allTime.sessions), ['hub-b']);
});

test('nothing is pulled before the renderer holds a stamped snapshot', async () => {
  const calls = [];
  const loader = createAllTimeSessionsLoader({
    fetchSessions: (id) => { calls.push(id); return {}; },
    currentSnapshot: () => undefined,
    needed: () => true,
    onLoaded: () => {}
  });
  loader.ensure();
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(loader.loaded(), false);
});

test('a hidden list is only marked stale, and pulled once it shows again', async () => {
  const { loader, calls, setNeeded } = harness();
  loader.ensure();
  await settle();
  calls[0].resolve({});
  await settle();

  setNeeded(false);
  loader.invalidate();
  loader.ensure();
  await settle();
  assert.equal(calls.length, 1);

  setNeeded(true);
  loader.ensure();
  await settle();
  assert.equal(calls.length, 2);
});

test('a failed or empty pull waits for the next stats instead of retrying', async () => {
  const { loader, calls, errors, loaded } = harness();
  loader.ensure();
  await settle();
  calls[0].reject(new Error('main busy'));
  await settle();
  assert.equal(errors.length, 1);
  assert.equal(calls.length, 1, 'no retry loop');
  assert.equal(loader.loaded(), false);

  loader.invalidate();
  loader.ensure();
  await settle();
  calls[1].resolve(null);
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(loaded.length, 0, 'main had no stats yet');
  assert.equal(loader.loaded(), false);
});

test('the renderer attaches the pulled list to every stats it adopts and pulls from render', () => {
  const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
  const preload = fs.readFileSync(path.join(rendererDir, '..', 'preload.js'), 'utf8');

  assert.ok(html.indexOf('<script src="allTimeSessions.js">') < html.indexOf('<script src="app.js">'));
  assert.match(preload, /getAllTimeSessions: \(snapshotId\) => ipcRenderer\.invoke\('stats:allTimeSessions', snapshotId\)/);
  assert.match(app, /fetchSessions: \(snapshotId\) => window\.tokenMonitor\.getAllTimeSessions\(snapshotId\),\s*currentSnapshot: \(\) => state\.stats\?\.snapshot,/);
  assert.equal((app.match(/allTimeSessions\.invalidate\(\);\s*state\.stats = sessionStatsForDisplay\(allTimeSessions\.attach\(/g) || []).length, 2, 'push and refresh');
  assert.doesNotMatch(app, /state\.stats = (payload\.data\.stats|nextStats);/);
  assert.match(app, /function render\([^)]*\) \{\s*renderAppContent\(/);
  assert.match(app, /function renderAppContent\([^)]*\) \{[\s\S]*?if \(pluginPage\) \{[\s\S]*?releaseUnusedAllTimeSessions\(\);[\s\S]*?return;\s*\}/);
  assert.match(app, /function renderAppContent\([^)]*\) \{[\s\S]*?if \(!state\.stats\) \{\s*renderStatsPending\(\);\s*return;\s*\}\s*allTimeSessions\.ensure\(\);/);
  const neededBody = app.slice(app.indexOf('function allTimeSessionsNeeded()'), app.indexOf('const allTimeSessions ='));
  assert.doesNotMatch(neededBody, /isSettingsPanelOpen|isSettingsSurfaceVisible/, 'an open Settings panel does not pull the list');
  assert.doesNotMatch(app, /allTimeSessions\.ensure\(\);\s*renderSessionUsageArchiveStatus\(\);/);
});

test('a title-bearing pull that lands after titles are hidden is projected using the current policy', async () => {
  const { withoutSessionTitles } = require('../../src/electron/sessionTitleDisplay');
  let hidden = false;
  let resolvePull;
  const input = stats();
  let adopted;
  let projections = 0;
  const loader = createAllTimeSessionsLoader({
    fetchSessions: () => new Promise((resolve) => { resolvePull = resolve; }),
    currentSnapshot: () => input.snapshot,
    needed: () => true,
    projectSessions: (value) => { projections += 1; return hidden ? withoutSessionTitles(value) : value; },
    projectionKey: () => hidden,
    onLoaded: () => { adopted = loader.attach(input); }
  });
  loader.ensure();
  await settle();
  hidden = true;
  resolvePull({ 'codex:s': { title: 'Private title', totalTokens: 9 } });
  await settle();
  assert.equal(adopted.periods.allTime.sessions['codex:s'].title, undefined);
  assert.equal(adopted.periods.allTime.sessions['codex:s'].totalTokens, 9);
  assert.equal(Object.hasOwn(input.periods.allTime, 'sessions'), false);
  const projectedSessions = adopted.periods.allTime.sessions;
  for (let tick = 0; tick < 5; tick += 1) {
    assert.strictEqual(loader.attach(stats({ id: tick + 2, source: 0 })).periods.allTime.sessions, projectedSessions);
  }
  assert.equal(projections, 1, 'successive pushes reuse the projected map');
  hidden = false;
  assert.equal(loader.attach(input).periods.allTime.sessions['codex:s'].title, 'Private title');
  assert.equal(projections, 2);
});


test('re-enabling re-pulls a titleless list for the same snapshot', async () => {
  const { loader, calls, loaded } = harness();
  loader.ensure();
  await settle();
  calls[0].resolve({ 'codex:s': { totalTokens: 9 } });
  await settle();
  assert.equal(loaded[0].periods.allTime.sessions['codex:s'].title, undefined);
  loader.invalidate();
  loader.ensure();
  await settle();
  assert.equal(calls[1].id, calls[0].id);
  calls[1].resolve({ 'codex:s': { title: 'Recovered title', totalTokens: 9 } });
  await settle();
  assert.equal(loaded[1].periods.allTime.sessions['codex:s'].title, 'Recovered title');
});

// Settings shows only a count of this machine's archived sessions. Pulling the
// whole all-time list for it on every push while the panel was open cloned
// megabytes per push and stalled scrolling there, so main counts it instead.
function archivedCountHarness({ visible = true } = {}) {
  const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const source = app.slice(app.indexOf('const archivedSessionCountState ='), app.indexOf('const HUB_DRAFT_FIELDS'));
  const requests = [];
  const env = {
    state: { settings: {}, stats: { snapshot: { id: 1, source: 0 } } },
    els: { sessionUsageArchiveStatus: { textContent: '' } },
    visible,
    t: (key, values) => (values ? `${key}:${values.count}` : key),
    console: { log() {} },
    window: { tokenMonitor: { getArchivedSessionCount: () => new Promise((resolve, reject) => requests.push({ id: env.state.stats.snapshot.id, resolve, reject })) } }
  };
  const api = Function('env', `const { state, els, t, console, window } = env;
    const isSettingsSurfaceVisible = () => env.visible;
    ${source}; return { renderSessionUsageArchiveStatus, archivedSessionCountCleared };`)(env);
  return { ...api, env, requests };
}

test('Settings asks main for the archived count once per snapshot', async () => {
  const h = archivedCountHarness();
  h.renderSessionUsageArchiveStatus();
  h.renderSessionUsageArchiveStatus();
  await settle();
  assert.deepEqual(h.requests.map(r => r.id), [1], 'one request per snapshot, not per render');
  assert.equal(h.env.els.sessionUsageArchiveStatus.textContent, '');

  h.env.state.stats = { snapshot: { id: 2, source: 0 } };
  h.renderSessionUsageArchiveStatus();
  await settle();
  assert.equal(h.requests.length, 1, 'a newer snapshot waits for the request in flight');
  h.requests[0].resolve(3);
  await settle();
  assert.equal(h.env.els.sessionUsageArchiveStatus.textContent, 'settings.collection.sessionArchiveActiveCount:3');
  assert.deepEqual(h.requests.map(r => r.id), [1, 2], 'then asks again for the snapshot now shown');

  h.requests[1].reject(new Error('gone'));
  await settle();
  h.renderSessionUsageArchiveStatus();
  await settle();
  assert.equal(h.requests.length, 2, 'a failed count waits for the next stats');
  assert.equal(h.env.els.sessionUsageArchiveStatus.textContent, 'settings.collection.sessionArchiveActiveCount:3');

  h.env.state.stats = { snapshot: { id: 3, source: 0 } };
  h.renderSessionUsageArchiveStatus();
  await settle();
  h.requests[2].resolve(0);
  await settle();
  assert.equal(h.env.els.sessionUsageArchiveStatus.textContent, 'settings.collection.sessionArchiveEmpty');

  h.env.state.stats = { snapshot: { id: 4, source: 0 } };
  h.renderSessionUsageArchiveStatus();
  await settle();
  h.requests[3].resolve(null);
  await settle();
  assert.equal(h.env.els.sessionUsageArchiveStatus.textContent, '', 'no local count blanks the previous one');
});

test('a successful Clear shows zero and drops a count asked for before it', async () => {
  const h = archivedCountHarness();
  h.renderSessionUsageArchiveStatus();
  await settle();
  h.requests[0].resolve(5);
  await settle();
  h.env.state.stats = { snapshot: { id: 2, source: 0 } };
  h.renderSessionUsageArchiveStatus();
  await settle();
  h.archivedSessionCountCleared();
  assert.equal(h.env.els.sessionUsageArchiveStatus.textContent, 'settings.collection.sessionArchiveEmpty');
  h.requests[1].resolve(5);
  await settle();
  assert.equal(h.env.els.sessionUsageArchiveStatus.textContent, 'settings.collection.sessionArchiveEmpty', 'the pre-clear count is dropped');
});

test('a hidden Settings panel does not ask for the archived count', async () => {
  const h = archivedCountHarness({ visible: false });
  h.renderSessionUsageArchiveStatus();
  await settle();
  assert.equal(h.requests.length, 0);
});

test('main answers the archived count from the local record, not a composed snapshot', () => {
  const electronDir = path.join(__dirname, '..', '..', 'src', 'electron');
  const main = fs.readFileSync(path.join(electronDir, 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(electronDir, 'preload.js'), 'utf8');
  assert.match(preload, /getArchivedSessionCount: \(\) => ipcRenderer\.invoke\('stats:archivedSessionCount'\)/);
  assert.match(main, /createLocalArchivedSessionCounter\(\(\) => lastCollectedDevice \|\| anchorSeedDevice\)/);
  assert.match(main, /ipcMain\.handle\('stats:archivedSessionCount', \(\) => \(\s*settings\?\.hubMode !== 'icloud' && !canRefreshUsageRuntime\(mode, isExternalAgentActive\)\s*\? null\s*: localArchivedSessionCount\(\)\s*\)\)/);
  assert.match(fs.readFileSync(path.join(electronDir, 'renderer', 'app.js'), 'utf8'), /clearSessionUsageArchive\(\);[\s\S]{0,300}archivedSessionCountCleared\(\);\s*await refreshStats\(\);/);
  assert.match(main, /sessionUsageArchiveStore\.clear\(\);[\s\S]{0,120}localArchivedSessionCount\.archiveCleared\(\);\s*return \{ ok: true \};/);
});

test('a later explicit ensure retries a failed snapshot without an immediate loop', async () => {
  let calls = 0;
  const current = { id: 1, source: 1 };
  const loader = createAllTimeSessionsLoader({
    currentSnapshot: () => current,
    needed: () => true,
    onLoaded() {},
    fetchSessions: async () => {
      if (++calls === 1) throw new Error('temporary failure');
      return {};
    }
  });
  loader.ensure();
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  assert.equal(loader.current(), false);
  loader.ensure();
  await new Promise(setImmediate);
  assert.equal(calls, 2);
  assert.equal(loader.current(), true);
});

test('release clears cached sessions and discards an in-flight pull', async () => {
  const h = harness();
  h.setNeeded(true);
  h.loader.ensure();
  await settle();
  h.calls[0].resolve({ s1: { totalTokens: 10 } });
  await settle();
  assert.equal(h.loader.loaded(), true);
  assert.equal(h.loader.current(), true);
  assert.deepEqual(h.loader.attach(stats()).periods.allTime.sessions, { s1: { totalTokens: 10 } });

  assert.equal(h.loader.release(), true);
  assert.equal(h.loader.loaded(), false);
  assert.equal(h.loader.current(), false);
  assert.equal(Object.hasOwn(h.loader.attach(stats()).periods.allTime, 'sessions'), false);
  assert.equal(h.loader.release(), false, 'releasing an empty cache returns false');

  h.loader.ensure();
  await settle();
  assert.equal(h.calls.length, 2, 'release allows a subsequent pull when needed again');
  h.setNeeded(false);
  h.loader.release();
  h.calls[1].resolve({ s2: { totalTokens: 20 } });
  await settle();
  assert.equal(h.loader.loaded(), false, 'an in-flight pull superseded by release is discarded');
  assert.equal(h.loaded.length, 1);
});

test('pending reports true only while a pull is in flight and treats authoritative responses as settled inside onLoaded', async () => {
  const h = harness();
  h.setNeeded(true);
  assert.equal(h.loader.pending(), false);
  h.loader.ensure();
  assert.equal(h.loader.pending(), true);
  await settle();
  h.calls[0].resolve({ s1: { totalTokens: 10 } });
  await settle();
  assert.equal(h.loader.pending(), false);

  const statesDuringOnLoaded = [];
  const calls = [];
  let current = { id: 1, source: 0 };
  const loader = createAllTimeSessionsLoader({
    fetchSessions: (id) => new Promise((resolve) => calls.push({ id, resolve })),
    currentSnapshot: () => current,
    needed: () => true,
    onLoaded: () => statesDuringOnLoaded.push({
      id: current.id,
      current: loader.current(),
      pending: loader.pending()
    })
  });
  loader.ensure();
  await settle();
  calls[0].resolve({ s1: { totalTokens: 10 } });
  await settle();
  assert.deepEqual(statesDuringOnLoaded[0], { id: 1, current: true, pending: false }, 'authoritative pull settles pending before onLoaded repaints');

  // Same-snapshot re-pull keeps pending true until its response arrives, then clears before onLoaded.
  loader.invalidate();
  loader.ensure();
  assert.equal(loader.pending(), true);
  await settle();
  assert.equal(loader.pending(), true);
  calls[1].resolve({ s1: { totalTokens: 11 } });
  await settle();
  assert.deepEqual(statesDuringOnLoaded[1], { id: 1, current: true, pending: false });

  // If a newer snapshot arrives mid-flight, pending stays true inside the older response's onLoaded.
  loader.invalidate();
  loader.ensure();
  await settle();
  current = { id: 3, source: 0 };
  loader.invalidate();
  calls[2].resolve({ s1: { totalTokens: 12 } });
  await settle();
  assert.deepEqual(statesDuringOnLoaded[2], { id: 3, current: false, pending: true }, 'stale response keeps pending true for the newer snapshot');
  assert.equal(calls.length, 4, 'queued follow-up pull starts for the newer snapshot');
  calls[3].resolve({ s3: { totalTokens: 30 } });
  await settle();
  assert.deepEqual(statesDuringOnLoaded[3], { id: 3, current: true, pending: false });
});

test('createPagedProjectReader clearMemo drops retained stats references without discarding fetched pages', async () => {
  const { createPagedProjectReader } = require('../../src/electron/renderer/projectRows');
  let reads = 0;
  const reader = createPagedProjectReader(async () => {
    reads += 1;
    return { p1: { label: 'Proj 1', tokens: 50, models: { 'gpt-5': 50 } } };
  }, () => {});
  const stats = {
    snapshot: { id: 1, source: 0 },
    allTimeProjectRevisions: { d1: 'rev-1' },
    devices: [{ deviceId: 'd1', allTimeProjectsOmitted: true }],
    periods: { allTime: { totalTokens: 50, projects: {}, sessions: { s1: { totalTokens: 50 } } } }
  };
  const settings = { projectsEnabled: true };
  assert.strictEqual(reader(stats, settings), stats, 'first call queues page read');
  await settle();
  const derived = reader(stats, settings);
  assert.notStrictEqual(derived, stats);
  assert.strictEqual(reader(stats, settings), derived, 'subsequent call hits memo');
  assert.equal(reads, 1);

  reader.clearMemo();
  const rebuilt = reader(stats, settings);
  assert.notStrictEqual(rebuilt, derived, 'clearMemo forces a fresh projection without keeping old memo alive');
  assert.equal(reads, 1, 'fetched project pages remain cached');
});

test('dashboard gates all-time session pulls on visibility and releases unused sessions, overview and project memo', async () => {
  const vm = require('node:vm');
  const dashboard = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/dashboard/dashboard.js'), 'utf8');
  const start = dashboard.indexOf('\nconst allTimeSessions =');
  const end = dashboard.indexOf('\nfunction isStaleStatsSnapshot(', start);
  const state = { periodKey: 'allTime', drawer: null, settings: {}, overview: null, stats: { snapshot: { id: 1, source: 'hub' }, periods: { allTime: {} } } };
  const calls = [];
  let memoClears = 0;
  let redrawRequests = 0;
  const doc = { hidden: true };
  const context = {
    state,
    document: doc,
    latestBaseStats: state.stats,
    allTimeSessionsApi: require('../../src/electron/renderer/allTimeSessions'),
    sessionTitleDisplayApi: null,
    readAllTimeProjects: Object.assign(() => state.stats, { clearMemo: () => { memoClears += 1; } }),
    dashboardRenderScheduler: { request: () => { redrawRequests += 1; } },
    attachSyncedSessionPages: s => s,
    applyLocalSessionActivity: s => s,
    syncOpenSessionDrawer() {},
    render() {},
    console,
    window: { tokenMonitor: { getAllTimeSessions: async id => { calls.push(id); return { 'codex:s1': { totalTokens: 5 } }; } } }
  };
  vm.runInNewContext(`${dashboard.slice(start, end)}\nglobalThis.__allTime = allTimeSessions;`, context);
  context.__allTime.ensure();
  await settle();
  assert.deepEqual(calls, [], 'hidden dashboard must not pull all-time sessions');

  doc.hidden = false;
  context.__allTime.ensure();
  await settle();
  assert.deepEqual(calls, [1]);
  assert.deepEqual(state.stats.periods.allTime.sessions, { 'codex:s1': { totalTokens: 5 } });
  state.overview = { periodKey: 'allTime', periodData: state.stats.periods.allTime, sessions: [{ key: 'codex:s1' }] };

  doc.hidden = true;
  context.releaseUnusedAllTimeSessions();
  assert.equal(context.__allTime.loaded(), false);
  assert.equal(Object.hasOwn(state.stats.periods.allTime, 'sessions'), false);
  assert.equal(state.overview, null);
  assert.equal(memoClears, 1);
  assert.equal(redrawRequests, 1);

  doc.hidden = false;
  context.state.stats = { snapshot: { id: 2, source: 'hub' }, periods: { allTime: {} } };
  context.__allTime.invalidate();
  context.__allTime.ensure();
  await settle();
  assert.deepEqual(calls, [1, 2]);
  state.overview = { periodKey: 'allTime', periodData: state.stats.periods.allTime, sessions: [{ key: 'codex:s1' }] };
  state.periodKey = 'today';
  context.releaseUnusedAllTimeSessions();
  assert.equal(context.__allTime.loaded(), false);
  assert.equal(Object.hasOwn(state.stats.periods.allTime, 'sessions'), false);
  assert.equal(state.overview, null);
  assert.equal(memoClears, 2);

  state.overview = { periodKey: 'today', periodData: {}, sessions: [] };
  doc.hidden = true;
  context.releaseUnusedAllTimeSessions();
  assert.notEqual(state.overview, null, 'non-allTime overview is preserved when hiding');
  assert.equal(memoClears, 3);
});

test('widget does not restart an all-time pull when hidden mid-flight and resumes on reveal', async () => {
  const vm = require('node:vm');
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const start = app.indexOf('function allTimeSessionsNeeded()');
  const end = app.indexOf('function handleWindowVisibilityChange()', start);
  const state = {
    period: 'allTime',
    breakdown: 'session',
    settings: {},
    sessionRowsCache: null,
    stats: { snapshot: { id: 1, source: 'local' }, periods: { allTime: { totalTokens: 5 } } }
  };
  let hidden = false;
  let memoClears = 0;
  const calls = [];
  const context = {
    state,
    allTimeSessionsApi: { createAllTimeSessionsLoader, withAllTimeSessions },
    readAllTimeProjects: Object.assign(() => state.stats, { clearMemo: () => { memoClears += 1; } }),
    isRendererWindowHidden: () => hidden,
    replaceDerivedStats: next => { state.stats = next; },
    sessionStatsForDisplay: next => next,
    statsRenderScheduler: { request() {} },
    console,
    window: { tokenMonitor: { getAllTimeSessions: id => new Promise(resolve => calls.push({ id, resolve })) } }
  };
  vm.runInNewContext(`${app.slice(start, end)}\nglobalThis.__allTime = allTimeSessions;`, context);

  context.__allTime.ensure();
  await settle();
  assert.equal(calls.length, 1);

  hidden = true;
  context.releaseUnusedAllTimeSessions();
  assert.equal(memoClears, 1);

  calls[0].resolve({ 'codex:s1': { totalTokens: 5 } });
  await settle();
  assert.equal(calls.length, 1, 'hidden widget must not restart a second pull after release');
  assert.equal(context.__allTime.loaded(), false);
  assert.equal(context.__allTime.pending(), false);
  assert.equal(Object.hasOwn(state.stats.periods.allTime, 'sessions'), false);

  hidden = false;
  context.__allTime.ensure();
  await settle();
  assert.equal(calls.length, 2, 'revealing widget on TOTAL restarts the pull');
  calls[1].resolve({ 'codex:s1': { totalTokens: 5 } });
  await settle();
  assert.equal(context.__allTime.loaded(), true);
  assert.deepEqual(state.stats.periods.allTime.sessions, { 'codex:s1': { totalTokens: 5 } });
});

test('collapsing into the floating bubble releases all-time sessions and expanding resumes pulling', async () => {
  const vm = require('node:vm');
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const bubbleStart = app.indexOf('function applyFloatingBubbleState(');
  const bubbleEnd = app.indexOf('\nconst BUBBLE_CONTENT_VALUES', bubbleStart);
  const loaderStart = app.indexOf('function allTimeSessionsNeeded()');
  const loaderEnd = app.indexOf('function handleWindowVisibilityChange()', loaderStart);
  const state = {
    period: 'allTime',
    breakdown: 'session',
    settings: {},
    floatingBubble: { collapsed: false, side: null },
    sessionRowsCache: new Map([['row', {}]]),
    stats: { snapshot: { id: 1, source: 'local' }, periods: { allTime: { totalTokens: 5 } } }
  };
  let memoClears = 0;
  let expandedRenders = 0;
  const calls = [];
  const noop = () => {};
  const toggleClass = () => ({ classList: { toggle: noop } });
  const context = {
    state,
    els: { floatingBubbleTab: { setAttribute: noop } },
    document: { documentElement: toggleClass(), body: toggleClass() },
    t: k => k,
    visibleStatsSurface: () => (state.floatingBubble.collapsed ? 'bubble' : 'main'),
    isRendererWindowHidden: () => false,
    isSettingsPanelOpen: () => false,
    isNativeWindowTransfer: () => false,
    syncPluginTrayDemand: noop,
    syncPluginLimitsDemand: noop,
    renderFloatingBubbleContent: noop,
    ensureServiceStatusTicker: noop,
    renderStatsUpdate: () => { expandedRenders += 1; context.__allTime.ensure(); },
    allTimeSessionsApi: { createAllTimeSessionsLoader, withAllTimeSessions },
    readAllTimeProjects: Object.assign(() => state.stats, { clearMemo: () => { memoClears += 1; } }),
    replaceDerivedStats: next => { state.stats = next; },
    sessionStatsForDisplay: next => next,
    statsRenderScheduler: { request: noop },
    console,
    window: { tokenMonitor: { getAllTimeSessions: id => new Promise(resolve => calls.push({ id, resolve })) } }
  };
  vm.runInNewContext(
    `${app.slice(loaderStart, loaderEnd)}\n${app.slice(bubbleStart, bubbleEnd)}\nglobalThis.__allTime = allTimeSessions;`,
    context
  );

  context.__allTime.ensure();
  await settle();
  calls[0].resolve({ 'codex:s1': { totalTokens: 5 } });
  await settle();
  assert.equal(context.__allTime.loaded(), true);
  assert.deepEqual(state.stats.periods.allTime.sessions, { 'codex:s1': { totalTokens: 5 } });

  context.applyFloatingBubbleState({ collapsed: true, side: 'left' });
  assert.equal(context.__allTime.loaded(), false);
  assert.equal(context.allTimeSessionsNeeded(), false);
  assert.equal(Object.hasOwn(state.stats.periods.allTime, 'sessions'), false);
  assert.equal(state.sessionRowsCache, null);
  assert.equal(memoClears, 1);

  context.applyFloatingBubbleState({ collapsed: false, side: null });
  assert.equal(expandedRenders, 1);
  assert.equal(context.allTimeSessionsNeeded(), true);
  await settle();
  assert.equal(calls.length, 2);
  calls[1].resolve({ 'codex:s1': { totalTokens: 5 } });
  await settle();
  assert.equal(context.__allTime.loaded(), true);
});
