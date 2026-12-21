'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { collectHistoryOnce, collectUsageOnce, startCollector } = require('../../src/shared/collector');
const { retainLiveDailyHistory, readDailyHistoryArchive } = require('../../src/shared/dailyHistoryArchive');

installSourceEnvGuard(test);
installInProcessWatchHost(test);

const estimated = 'deeptutor-estimated';
const reported = 'deeptutor';

function ledgerWatchFixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-deeptutor-watch-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const database = path.join(home, 'usage.sqlite3');
  const wal = database + '-wal';
  const archivePath = path.join(home, 'history.json');
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  fs.writeFileSync(database, '');
  fs.writeFileSync(wal, Buffer.alloc(64, 1));
  const claudeDir = path.join(home, '.claude', 'projects');
  fs.mkdirSync(claudeDir, { recursive: true });
  t.mock.method(os, 'homedir', () => home);
  process.env.HOME = home;
  const previousSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = home;
  t.after(() => {
    if (previousSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = previousSharedDir;
  });
  let onEvent;
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', () => {
    const watcher = {
      on(event, handler) { if (event === 'all') onEvent = handler; return watcher; },
      close() {}
    };
    return watcher;
  });
  let runtime;
  const start = async options => {
    runtime = startCollector({
      homeDir: home, allTimeSince: '2024-01-01',
      env: { TOKEN_MONITOR_DEEPTUTOR_DB_PATH: database }, now: new Date('2026-01-04T12:00:00'),
      intervalMs: 3600000, watchEnabled: true, watchDebounceMs: 10,
      historyEnabled: true, dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: archivePath },
      anchorPersistenceEnabled: false, projectsEnabled: false, wslScanEnabled: false, sessionActivityPolling: false,
      ...options
    });
    t.after(async () => { runtime.stop(); await runtime.whenIdle(); });
    await runtime.whenIdle();
    return runtime;
  };
  const change = async file => {
    onEvent('change', file);
    await delay(40);
    await runtime.whenIdle();
  };
  return { start, change, home, database, wal, archivePath, timeZone, claudeDir };
}

for (const paired of [false, true]) test(`restart respects the last live scan's ledger coverage (paired=${paired})`, async t => {
  const { archivePath, timeZone, database, home } = ledgerWatchFixture(t);
  const todayKey = '2026-01-04';
  const options = {
    clients: [reported, estimated, 'claude'].join(','), todayKey, timeZone, homeDir: home,
    env: { TOKEN_MONITOR_DEEPTUTOR_DB_PATH: database },
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: archivePath }
  };
  const graph = clients => ({ contributions: [{ date: todayKey, clients }] });
  // A confirmed correction can shrink the entire live day.
  await collectHistoryOnce({
    ...options, runGraph: async () => graph([{ client: estimated, modelId: 'old', tokens: { input: paired ? 40 : 10 } }])
  });
  await collectUsageOnce({
    ...options, clients: paired ? options.clients : 'deeptutor,claude',
    historyEnabled: true, includeHistory: false, wslScanEnabled: false, projectsEnabled: false,
    now: new Date('2026-01-04T12:00:00'), allTimeSince: '2024-01-01',
    runTokscale: async () => ({ entries: [
      { client: reported, modelId: 'fixture', input: 8 }, { client: 'claude', modelId: 'shared', input: 25 }
    ] })
  });
  const result = await collectHistoryOnce({
    ...options, deepTutorHistory: {}, runGraph: async () => ({
      ...graph([{ client: 'claude', modelId: 'shared', tokens: { input: 26 } }]),
      deepTutorReadStatus: 'unavailable'
    })
  });
  assert.equal(result.daily[0].tokens, paired ? 34 : 44);
  assert.equal(result.daily[0].perClient[estimated]?.tokens || 0, paired ? 0 : 10);
  assert.equal(result.daily[0].perClient[reported].tokens, 8);
});

test('a successful empty DeepTutor period scan clears the live ledger between graphs', async t => {
  const { start, change, wal, archivePath, timeZone } = ledgerWatchFixture(t);
  const date = '2026-01-04';
  let empty = false;
  let latest;
  let graphs = 0;
  const runtime = await start({
    clients: reported,
    async runTokscale() { return { entries: empty ? [] : [{ client: reported, model: 'fixture', input: 8 }] }; },
    async runGraph() {
      graphs += 1;
      return { contributions: empty ? [] : [{ date, clients: [{ client: reported, modelId: 'fixture', tokens: { input: 8 } }] }] };
    },
    onUpdate(summary) { if (summary.history) latest = summary.history; }
  });
  assert.equal(latest.daily[0].tokens, 8);
  empty = true;
  await runtime.tick();
  assert.equal(graphs, 1);
  const scope = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone];
  assert.equal(scope.liveDays?.[date], undefined);
  assert.equal(scope.days[date], undefined);
  await change(wal);
  assert.deepEqual(latest.daily, [], 'the next graph must also clear the published history');
});

test('a first empty graph publishes the removal of the last archived DeepTutor day', async t => {
  const { archivePath, timeZone } = ledgerWatchFixture(t);
  const todayKey = '2026-01-04';
  const options = {
    clients: reported, todayKey, timeZone, dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath }
  };
  const empty = async () => ({ contributions: [] });
  assert.deepEqual((await collectHistoryOnce({ ...options, runGraph: empty })).daily, []);
  await collectHistoryOnce({ ...options, runGraph: async () => ({ contributions: [
    { date: todayKey, clients: [{ client: reported, modelId: 'fixture', tokens: { input: 8 } }] }
  ] }) });
  const unavailable = await collectHistoryOnce({
    ...options, runGraph: async () => ({ contributions: [], deepTutorReadStatus: 'unavailable' })
  });
  assert.equal(unavailable.daily[0].tokens, 8);
  const history = await collectHistoryOnce({ ...options, deepTutorHistory: {}, runGraph: empty });
  assert.deepEqual(history?.daily, []);
  assert.equal(history.summary.totalTokens, 0);
  const replay = await collectHistoryOnce({ ...options, deepTutorHistory: {}, runGraph: empty });
  assert.deepEqual(replay?.daily, [], 'restart after disk removal must still publish the empty graph');
  assert.equal(readDailyHistoryArchive({ path: archivePath }).calendars[timeZone].days[todayKey], undefined);
});

test('a different unavailable ledger never inherits the previous source on disk', async t => {
  const { archivePath, timeZone, database, home } = ledgerWatchFixture(t);
  const todayKey = '2026-01-04';
  const read = (file, graph) => collectHistoryOnce({
    clients: reported, todayKey, timeZone, dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath }, deepTutorHistory: {},
    env: { TOKEN_MONITOR_DEEPTUTOR_DB_PATH: file }, runGraph: async () => graph
  });
  const original = await read(database, { contributions: [
    { date: todayKey, clients: [{ client: reported, modelId: 'fixture', tokens: { input: 8 } }] }
  ] });
  assert.equal(original.daily[0].tokens, 8);
  const unavailable = { contributions: [], deepTutorReadStatus: 'unavailable' };
  assert.deepEqual((await read(path.join(home, 'other.sqlite3'), unavailable))?.daily, []);
  assert.doesNotMatch(fs.readFileSync(archivePath, 'utf8'), /usage\.sqlite3|other\.sqlite3/);
  assert.equal((await read(database, unavailable)).daily[0].tokens, 8);
});

test('a valid empty DeepTutor graph clears the live day even after a nonempty Today scan', async t => {
  const { start, change, wal, archivePath, timeZone } = ledgerWatchFixture(t);
  const date = '2026-01-04';
  let empty = false;
  let latest;
  await start({
    clients: [reported, estimated].join(','),
    async runTokscale() { return { entries: [{ client: estimated, model: 'fixture', input: 10 }] }; },
    async runGraph() {
      return { contributions: empty ? [] : [
        { date, clients: [{ client: reported, modelId: 'fixture', tokens: { input: 8 } }] }
      ] };
    },
    onUpdate(summary) { if (summary.history) latest = summary.history; }
  });
  assert.equal(latest.daily[0].perClient[reported].tokens, 8);
  empty = true;
  await change(wal);
  const scope = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone];
  assert.equal(scope.days[date], undefined);
  assert.equal(scope.liveDays?.[date], undefined);
  assert.deepEqual(latest.daily, [], 'an empty history replaces the previous device snapshot');
});

test('empty DeepTutor reads clear only selected live partitions and preserve closed dates', async t => {
  const { start, change, wal, archivePath, timeZone } = ledgerWatchFixture(t);
  const date = '2026-01-04';
  const past = '2026-01-03';
  const row = (client, input) => ({ client, modelId: 'shared', tokens: { input } });
  const claude = row('claude', 5);
  let state = 'initial';
  let latest;
  await start({
    clients: [reported, 'claude'].join(','),
    async runTokscale() {
      return { entries: [{ client: 'claude', model: 'shared', input: 5 }],
        ...(state === 'failed' ? { deepTutorReadStatus: 'unavailable' } : {}) };
    },
    async runGraph() {
      const contributions = state === 'initial'
        ? [{ date: past, clients: [row(reported, 7)] }, { date, clients: [row(reported, 8), claude] }]
        : [{ date, clients: [claude] }];
      return { contributions, ...(state === 'failed' ? { deepTutorReadStatus: 'unavailable' } : {}) };
    },
    onUpdate(summary) { if (summary.history) latest = summary.history; }
  });
  const check = expected => {
    const scope = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone];
    for (const days of [scope.days, scope.liveDays]) {
      assert.deepEqual(Object.fromEntries(Object.values(days[date].observations).map(row => [row.client, row.tokens])), expected);
    }
    assert.equal(latest.daily.find(day => day.date === past).perClient[reported].tokens, 7);
    assert.equal(latest.daily.find(day => day.date === date).perClient[reported]?.tokens, expected[reported]);
  };
  state = 'failed';
  await change(wal);
  check({ [reported]: 8, claude: 5 });
  state = 'empty';
  await change(wal);
  check({ claude: 5 });
});

test('switching DeepTutor ledgers in one directory replaces the watched DB and WAL', async t => {
  const { start, change, home, database, wal } = ledgerWatchFixture(t);
  const next = path.join(home, 'other.sqlite3');
  fs.writeFileSync(next, '');
  fs.writeFileSync(next + '-wal', Buffer.alloc(64, 1));
  const env = { TOKEN_MONITOR_DEEPTUTOR_DB_PATH: database };
  let scans = 0;
  const runtime = await start({
    clients: reported, env,
    async runTokscale() { scans += 1; return { entries: [] }; },
    async runGraph() { return { contributions: [] }; }
  });

  env.TOKEN_MONITOR_DEEPTUTOR_DB_PATH = next;
  await runtime.tick();
  const baseline = scans;
  await change(database);
  await change(wal);
  assert.equal(scans, baseline, 'previous ledger no longer triggers scans');
  await change(next);
  assert.equal(scans, baseline + 3, 'new DB updates all periods');
  await change(next + '-wal');
  assert.equal(scans, baseline + 6, 'new WAL updates all periods');
});

test('DeepTutor DB and WAL writes move prior-day usage between partitions without doubling history', async t => {
  const { start, change, home, database, wal, archivePath, timeZone, claudeDir } = ledgerWatchFixture(t);
  const date = '2026-01-03';
  retainLiveDailyHistory({
    totalTokens: 23, costUsd: 0, outputTokens: 2, capabilities: { tokenComponents: true },
    clients: { [estimated]: 10, claude: 13 }, clientOutputs: { [estimated]: 2 },
    models: { fixture: 10, opus: 13 }, modelOutputs: { fixture: 2 },
    clientModels: { [estimated]: { fixture: 10 }, claude: { opus: 13 } }
  }, { path: archivePath, todayKey: date, timeZone });

  let partition = estimated;
  let failGraph = false;
  let status;
  const graphs = [];
  const scans = [];
  let latest;
  const runtime = await start({
    clients: [estimated, reported, 'claude'].join(','),
    async runTokscale(options) {
      scans.push(options);
      return { entries: [] };
    },
    async runGraph(options) {
      graphs.push(options.day);
      if (failGraph) throw new Error('transient graph failure');
      return { deepTutorReadStatus: status, contributions: options.day ? [] : [{ date, clients: [
        { client: partition, modelId: 'fixture', tokens: { input: 8, output: 2 }, messages: 1 },
        { client: 'claude', modelId: 'opus', tokens: { input: 13 }, messages: 1 }
      ] }] };
    },
    onUpdate(summary) { if (summary.history) latest = summary.history; }
  });
  const checkDay = client => {
    const day = latest.daily.find(row => row.date === date);
    assert.equal(day.perClient.claude.tokens, 13);
    assert.equal(day.perClient[client].tokens, 10);
    assert.equal(day.perClient[client].outputTokens, 2);
    assert.equal(day.perClient[client === reported ? estimated : reported], undefined);
    assert.equal(day.perModel.fixture.tokens, 10);
    const scope = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone];
    for (const saved of [scope.days[date], scope.liveDays[date]]) {
      assert.deepEqual(Object.values(saved.observations).map(row => row.client).sort(), ['claude', client]);
    }
  };

  checkDay(estimated);
  assert.equal(scans.length, 3);
  await change(database + '-shm');
  await change(path.join(home, 'settings.json'));
  assert.equal(scans.length, 3, 'ignore sidecars and unrelated files');
  await change(path.join(claudeDir, 'other.jsonl'));
  assert.equal(scans.length, 4, 'unrelated client writes keep the Today shortcut');
  partition = reported;
  await change(wal);
  assert.equal(scans.length, 7, 'a ledger write refreshes Today, Month and All Time');
  assert.deepEqual(graphs, [undefined, undefined], 'both graphs cover closed days');
  checkDay(reported);

  partition = estimated;
  failGraph = true;
  await change(database);
  failGraph = false;
  assert.equal(scans.length, 10);
  status = 'stale';
  await runtime.refreshClient(reported);
  assert.equal(scans.length, 13, 'retry a failed historical reconciliation');
  checkDay(reported);
  status = null;
  await runtime.refreshClient(reported);
  assert.equal(scans.length, 16, 'a stale snapshot cannot acknowledge the ledger change');
  checkDay(estimated);
  await runtime.refreshClient(reported);
  assert.equal(scans.length, 17, 'successful reconciliation restores Today-only refresh');
});

test('a full DeepTutor snapshot only replaces selected partitions on positively observed days', () => {
  const { captureDailyHistoryArchive } = require('../../src/shared/dailyHistoryArchive');
  const row = (client, input) => ({ client, modelId: 'shared', tokens: { input }, messages: 1 });
  const source = captureDailyHistoryArchive(null, { contributions: [
    { date: '2026-01-01', clients: [row('deeptutor-estimated', 5)] },
    { date: '2026-01-02', clients: [row('deeptutor-estimated', 7), row('deeptutor', 15)] },
    { date: '2026-01-03', clients: [row('deeptutor', 10), row('claude', 20)] }
  ] });
  const next = captureDailyHistoryArchive(source, { contributions: [
    { date: '2026-01-02', clients: [row('deeptutor', 9)] },
    { date: '2026-01-03', clients: [row('claude', 2)] }
  ] }, { reconcileDeepTutorClients: ['deeptutor'] });
  assert.deepEqual(next.days['2026-01-01'], source.days['2026-01-01']);
  assert.deepEqual(next.days['2026-01-03'], source.days['2026-01-03']);
  assert.deepEqual(Object.fromEntries(Object.values(next.days['2026-01-02'].observations)
    .map(item => [item.client, item.tokens])), { 'deeptutor-estimated': 7, deeptutor: 9 });
});

test('a stale Today scan cannot put a larger estimate back after a successful ledger graph', async t => {
  const { start, change, wal, archivePath, timeZone } = ledgerWatchFixture(t);
  const date = '2026-01-04';
  let corrected = false;
  let staleToday = false;
  let scans = 0;
  let latest;
  const graphs = [];
  const runtime = await start({
    clients: [estimated, reported].join(','),
    async runTokscale({ flags }) {
      scans += 1;
      const stale = staleToday && flags.includes('--today');
      const fresh = corrected && !stale;
      return {
        entries: [{ client: fresh ? reported : estimated, model: 'fixture', input: fresh ? 8 : 10 }],
        ...(stale ? { deepTutorReadStatus: 'stale' } : {})
      };
    },
    async runGraph({ day }) {
      graphs.push(day);
      return { contributions: [{ date, clients: [{
        client: corrected ? reported : estimated, modelId: 'fixture', tokens: { input: corrected ? 8 : 10 }, messages: 1
      }] }] };
    },
    onUpdate(summary) { latest = summary; }
  });
  const checkArchive = (client, tokens) => {
    const scope = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone];
    for (const key of ['days', 'liveDays']) {
      const rows = Object.values(scope[key][date].observations).map(row => [row.client, row.tokens]);
      assert.deepEqual(rows, [[client, tokens]], key);
    }
  };

  checkArchive(estimated, 10);
  corrected = true;
  staleToday = true;
  await change(wal);
  assert.equal(latest.clientHealth.clients[estimated].collection.state, 'failed');
  assert.equal(latest.history.daily.find(row => row.date === date).perClient[reported].tokens, 8);
  checkArchive(reported, 8);

  staleToday = false;
  await runtime.refreshClient(reported);
  assert.equal(scans, 9, 'the stale Today read leaves the full reconciliation due');
  assert.deepEqual(graphs, [undefined, undefined, undefined]);
  assert.equal(latest.clientHealth.clients[reported].collection.state, 'direct');
  assert.equal(latest.today.totalTokens, 8);
  checkArchive(reported, 8);
  await runtime.refreshClient(reported);
  assert.equal(scans, 10, 'healthy publication restores targeted Today updates');
  assert.equal(latest.today.totalTokens, 8);
  checkArchive(reported, 8);
});

test('a partial graph on startup combines valid rows with a live-only ledger day', async t => {
  const { archivePath, timeZone } = ledgerWatchFixture(t);
  const date = '2026-01-03';
  retainLiveDailyHistory({
    totalTokens: 13, outputTokens: 2, capabilities: { tokenComponents: true },
    clients: { [reported]: 8, claude: 5 }, clientOutputs: { [reported]: 2 },
    models: { shared: 13 }, modelOutputs: { shared: 2 },
    clientModels: { [reported]: { shared: 8 }, claude: { shared: 5 } }
  }, { path: archivePath, todayKey: date, timeZone });
  let lastStatus;
  const history = await collectHistoryOnce({
    clients: [reported, 'claude'].join(','), todayKey: '2026-01-04', timeZone,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: archivePath },
    runGraph: async () => ({ deepTutorReadStatus: 'unavailable', contributions: [
      { date, clients: [{ client: 'claude', modelId: 'shared', tokens: { input: 9 } }] }
    ] }),
    onHistoryStatus(status) { lastStatus = status; }
  });
  assert.equal(history.daily[0].perModel.shared.tokens, 17);
  assert.equal(history.daily[0].perClient[reported].outputTokens, 2);
  assert.equal(history.daily[0].perClient.claude.tokens, 9);
  assert.equal(lastStatus.successAt, null);
  assert.equal(lastStatus.failureCode, 'history-graph-failed');
});

test('a live-only partial ledger keeps known components when a larger graph replaces the day', () => {
  const {
    captureLiveDailyHistory, captureDailyHistoryArchive, graphFromDailyHistoryArchive
  } = require('../../src/shared/dailyHistoryArchive');
  const { parseGraphResult } = require('../../src/shared/history');
  const date = '2026-01-03';
  const saved = captureLiveDailyHistory(null, {
    totalTokens: 8, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 2, unclassifiedTokens: 1,
    capabilities: { tokenComponents: false },
    clients: { [reported]: 8 }, clientModels: { [reported]: { shared: 8 } },
    clientOutputs: { [reported]: 2 }, clientUnclassifiedTokens: { [reported]: 1 },
    clientCacheReads: { [reported]: 1 }, clientCacheWrites: { [reported]: 2 }
  }, { todayKey: date });
  const options = { todayKey: '2026-01-04', preserveDeepTutor: true };
  const graph = { contributions: [{ date, clients: [
    { client: 'claude', modelId: 'shared', tokens: { input: 9 } }
  ] }] };
  const archive = captureDailyHistoryArchive(saved, graph, options);
  const [day] = parseGraphResult(graphFromDailyHistoryArchive(graph, archive, options)).contributions;
  const ledger = day.perClient[reported];
  assert.equal(ledger.outputTokens, 2);
  assert.equal(ledger.cacheReadTokens, 1);
  assert.equal(ledger.cacheWriteTokens, 2);
  assert.equal(ledger.unclassifiedTokens, 1);
  assert.equal(day.tokens, 17);
  assert.equal(day.tokenComponentsAvailable, false);
});

test('a stale Today graph keeps unrelated rows, Cursor and the closed-day baseline', async () => {
  const today = '2026-01-04';
  const previous = '2026-01-03';
  const row = (client, input) => ({ client, modelId: 'shared', tokens: { input } });
  const history = await collectHistoryOnce({
    clients: [reported, 'claude'].join(','), todayKey: today,
    historyBaseline: { contributions: [{ date: previous, tokens: 8, perClient: {}, perModel: {} }] },
    runGraph: async () => ({ deepTutorReadStatus: 'stale', contributions: [
      { date: today }, { date: today, clients: [null, row(' DeepTutor ', 50), row('claude', 7)] },
      { date: previous, clients: [row('claude', 99)] }
    ] }),
    cursorGraph: { contributions: [{ date: today, clients: [row('cursor', 3)] }] }
  });
  const day = history.daily.find(item => item.date === today);
  assert.equal(day.perClient[reported], undefined);
  assert.equal(day.perClient.claude.tokens, 7);
  assert.equal(day.perClient.cursor.tokens, 3);
  assert.equal(day.perModel.shared.tokens, 10);
  assert.equal(history.daily.find(item => item.date === previous).tokens, 8);
  assert.equal(history.summary.activeDaysComplete, false);
});

test('omitted closed dates never replace a new live day or double-count a later scan', async t => {
  const { archivePath, timeZone } = ledgerWatchFixture(t);
  const past = '2026-01-03';
  const today = '2026-01-04';
  const day = (date, input) => ({ date, clients: [{ client: reported, modelId: 'shared', tokens: { input } }] });
  for (const dailyHistoryArchiveEnabled of [true, false]) {
    const deepTutorHistory = {};
    const read = contributions => collectHistoryOnce({
      clients: reported, todayKey: today, timeZone, deepTutorHistory,
      dailyHistoryArchiveEnabled, dailyHistoryArchiveWriteEnabled: false, dailyHistoryArchiveOptions: { path: archivePath },
      runGraph: async () => ({ contributions })
    });
    await read([day(past, 8), day(today, 3)]);
    assert.equal((await read([day(today, 2)])).summary.totalTokens, 10);
    assert.equal((await read([])).summary.totalTokens, 8);
    assert.equal((await read([day(past, 7)])).summary.totalTokens, 7);
  }
});

test('read-only corrections survive a failed graph and rollover until the ledger supplies new rows', async t => {
  const { archivePath, timeZone } = ledgerWatchFixture(t);
  const yesterday = '2026-01-03';
  const today = '2026-01-04';
  const tomorrow = '2026-01-05';
  const day = (date, client, input) => ({ date, clients: [{ client, modelId: 'shared', tokens: { input } }] });
  const options = {
    clients: [estimated, reported, 'claude'].join(','), todayKey: today, timeZone,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: archivePath }
  };
  await collectHistoryOnce({ ...options, runGraph: async () => ({
    contributions: [day(yesterday, estimated, 19), day(today, estimated, 18)]
  }) });
  const original = fs.readFileSync(archivePath);
  const readOnly = { ...options, deepTutorHistory: {}, dailyHistoryArchiveWriteEnabled: false };
  const scan = (todayKey, ...contributions) => collectHistoryOnce({
    ...readOnly, todayKey, runGraph: async () => ({ contributions })
  });
  assert.equal((await scan(today, day(yesterday, reported, 8))).summary.totalTokens, 8);
  const failed = await collectHistoryOnce({ ...readOnly, runGraph: async () => { throw new Error('offline'); } });
  assert.equal(failed.summary.activeDaysComplete, false);
  assert.equal(failed.summary.totalTokens, 8);
  const next = await scan(tomorrow, day(tomorrow, 'claude', 3));
  assert.equal(next.summary.totalTokens, 11);
  assert.equal(next.daily.some(row => row.date === today), false);
  const restored = await scan(tomorrow, day(today, reported, 2));
  assert.equal(restored.daily.find(row => row.date === today).perClient[reported].tokens, 2);
  assert.deepEqual(fs.readFileSync(archivePath), original);
});

test('read-only History keeps local corrections ahead of older archived ledger rows', async t => {
  const { start, change, wal, archivePath, timeZone, database } = ledgerWatchFixture(t);
  const date = '2026-01-03';
  const row = (client, input) => ({ client, modelId: 'shared', tokens: { input } });
  await collectHistoryOnce({
    clients: [estimated, reported, 'claude'].join(','), todayKey: '2026-01-04', timeZone,
    env: { TOKEN_MONITOR_DEEPTUTOR_DB_PATH: database },
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: { path: archivePath },
    runGraph: async () => ({ contributions: [
      { date, clients: [row(estimated, 10), row('claude', 5)] },
      { date: '2026-01-02', clients: [row(estimated, 17)] }
    ] })
  });
  const original = fs.readFileSync(archivePath);
  let status;
  let history;
  await start({
    clients: [reported, estimated, 'claude'].join(','), dailyHistoryArchiveWriteEnabled: false,
    async runTokscale() { return { entries: [] }; },
    async runGraph() {
      const ledger = status === 'omitted' ? [] : status ? [row(estimated, 90)] : [row(reported, 8)];
      return { deepTutorReadStatus: status === 'omitted' ? undefined : status, contributions: [
        { date, clients: [...ledger, row('claude', status ? 9 : 5)] }
      ] };
    },
    onUpdate(summary) { if (summary.history) history = summary.history; }
  });
  assert.equal(history.daily.find(day => day.date === date).perClient[reported].tokens, 8);
  for (status of ['omitted', 'stale', 'unavailable']) {
    await change(wal);
    const day = history.daily.find(item => item.date === date);
    assert.equal(day.perClient[estimated], undefined);
    assert.equal(day.perClient[reported].tokens, 8);
    assert.equal(day.perClient.claude.tokens, 9);
    assert.equal(day.perModel.shared.tokens, 17);
    assert.equal(history.daily.find(item => item.date === '2026-01-02').perClient[estimated].tokens, 17);
    assert.deepEqual(fs.readFileSync(archivePath), original);
  }
});

for (const archive of [true, false]) {
  test('a degraded ledger keeps prior history while other sources advance (archive=' + archive + ')', async t => {
    const { start, change, wal, archivePath, timeZone } = ledgerWatchFixture(t);
    const date = '2026-01-03';
    let status;
    let tokens = 5;
    let latest;
    await start({
      clients: [reported, estimated, 'claude'].join(','), dailyHistoryArchiveEnabled: archive,
      async runTokscale() { return { entries: [] }; },
      async runGraph() {
        const ledger = { client: status ? estimated : reported, modelId: 'shared',
          tokens: { input: status ? 90 : 6, output: 2 } };
        return { deepTutorReadStatus: status, contributions: [
          { date, clients: [
            { client: 'claude', modelId: 'shared', tokens: { input: tokens } },
            ...(status === 'unavailable' ? [] : [ledger])
          ] },
          ...(status ? [] : [{ date: '2026-01-02', clients: [ledger] }])
        ] };
      },
      onUpdate(summary) { if (summary.history) latest = summary; }
    });
    for (status of ['stale', 'unavailable', null]) {
      tokens += 4;
      await change(wal);
      const day = latest.history.daily.find(row => row.date === date);
      assert.equal(day.perClient.claude.tokens, tokens);
      assert.equal(day.perClient[reported].outputTokens, 2);
      assert.equal(day.perClient[estimated], undefined);
      assert.equal(day.perModel.shared.tokens, tokens + 8);
      assert.equal(latest.history.daily.find(row => row.date === '2026-01-02').tokens, 8);
      assert.equal(latest.clientHealth.clients[reported].collection.state, status ? 'failed' : 'direct');
      if (status) assert.equal(latest.history.summary.activeDaysComplete, false);
      if (archive) {
        const saved = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone].days[date];
        assert.deepEqual(Object.fromEntries(Object.values(saved.observations).map(row => [row.client, row.tokens])),
          { [reported]: 8, claude: tokens });
      }
    }
  });
}

test('a failed DeepTutor read retains its last snapshot without freezing other live clients', async t => {
  const { start, change, wal, archivePath, timeZone } = ledgerWatchFixture(t);
  const date = '2026-01-04';
  let failed = false;
  await start({
    clients: [estimated, reported, 'claude'].join(','),
    async runTokscale() {
      return {
        entries: [
          { client: failed ? estimated : reported, model: 'shared', input: 6, output: failed ? 4 : 2 },
          { client: 'claude', model: 'shared', input: failed ? 6 : 4, output: failed ? 3 : 1 }
        ],
        ...(failed ? { deepTutorReadStatus: 'stale' } : {})
      };
    },
    async runGraph() {
      if (failed) return { deepTutorReadStatus: 'stale', contributions: [] };
      return { contributions: [{ date, clients: [
        { client: reported, modelId: 'shared', tokens: { input: 6, output: 2 } },
        { client: 'claude', modelId: 'shared', tokens: { input: 4, output: 1 } }
      ] }] };
    }
  });
  failed = true;
  await change(wal);
  const live = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone].liveDays[date];
  assert.deepEqual(Object.fromEntries(Object.values(live.observations).map(row => [row.client, row.tokens])),
    { [reported]: 8, claude: 9 });
  const summary = live.componentSummary;
  assert.equal(summary.perClient[reported].outputTokens, 2);
  assert.equal(summary.perClient[estimated], undefined);
  assert.equal(summary.perClient.claude.outputTokens, 3);
  assert.equal(summary.perModel.shared.outputTokens, 5);
  assert.equal(summary.outputTokens, 5);
});

test('an earlier successful Today read cannot overwrite a later graph correction on the same tick', async t => {
  const { start, change, wal, archivePath, timeZone } = ledgerWatchFixture(t);
  const date = '2026-01-04';
  let corrected = false;
  await start({
    clients: [estimated, reported].join(','),
    async runTokscale() {
      return { entries: [{ client: estimated, model: 'fixture', input: 10 }] };
    },
    async runGraph() {
      return { contributions: [{ date, clients: [{
        client: corrected ? reported : estimated, modelId: 'fixture', tokens: { input: corrected ? 8 : 10 }
      }] }] };
    }
  });
  corrected = true;
  await change(wal);
  const scope = readDailyHistoryArchive({ path: archivePath }).calendars[timeZone];
  for (const key of ['days', 'liveDays']) {
    const rows = Object.values(scope[key][date].observations).map(row => [row.client, row.tokens]);
    assert.deepEqual(rows, [[reported, 8]], key);
  }
});

test('a first graph seeds the ledger and later memory-only updates keep unrelated live maxima', () => {
  const { captureDailyHistoryArchive } = require('../../src/shared/dailyHistoryArchive');
  const date = '2026-01-04';
  const snapshot = captureDailyHistoryArchive(null, { contributions: [{ date, clients: [
    { client: reported, modelId: 'shared', tokens: { input: 6, output: 2 } }
  ] }] }, { todayKey: date, reconcileDeepTutorClients: [estimated, reported] });
  const options = { todayKey: date, preserveDeepTutor: true, writeEnabled: false };
  const period = {
    totalTokens: 19, outputTokens: 7, capabilities: { tokenComponents: true },
    clients: { [estimated]: 10, claude: 9 }, clientOutputs: { [estimated]: 4, claude: 3 },
    clientModels: { [estimated]: { shared: 10 }, claude: { shared: 9 } },
    models: { shared: 19 }, modelOutputs: { shared: 7 }
  };
  const live = retainLiveDailyHistory(period, { ...options, liveDays: snapshot.liveDays });
  const day = live.liveDays[date];
  assert.deepEqual(Object.fromEntries(Object.values(day.observations).map(row => [row.client, row.tokens])),
    { [reported]: 8, claude: 9 });
  assert.equal(day.componentSummary.perModel.shared.outputTokens, 5);
  const smaller = retainLiveDailyHistory({ totalTokens: 1, clients: { claude: 1 } }, { ...options, liveDays: live.liveDays });
  assert.deepEqual(smaller.liveDays[date], day);
});

test('a failed ledger read retains known DeepTutor output on a partially classified live day', () => {
  const { captureLiveDailyHistory } = require('../../src/shared/dailyHistoryArchive');
  const date = '2026-01-04';
  const period = (client, output, unknown, ledgerUnknown = 0) => ({
    totalTokens: 8 + unknown, outputTokens: output, unclassifiedTokens: unknown + ledgerUnknown,
    capabilities: { tokenComponents: false },
    clients: { [client]: 8, claude: unknown }, clientOutputs: { [client]: output },
    clientUnclassifiedTokens: { [client]: ledgerUnknown, claude: unknown },
    clientModels: { [client]: { shared: 8 }, claude: { shared: unknown } },
    models: { shared: 8 + unknown }, modelOutputs: { shared: output },
    modelUnclassifiedTokens: { shared: unknown + ledgerUnknown }
  });
  const options = { todayKey: date, preserveDeepTutor: true };
  const stale = period(estimated, 4, 9);
  for (const unknown of [0, 1]) {
    const saved = captureLiveDailyHistory(null, period(reported, 2, 5, unknown), { todayKey: date });
    const memory = retainLiveDailyHistory(stale, { ...options, writeEnabled: false, liveDays: saved.liveDays });
    const restored = captureLiveDailyHistory(JSON.parse(JSON.stringify(saved)), stale, options);
    for (const archive of [memory, restored]) {
      const day = archive.liveDays[date];
      const summary = day.componentSummary;
      assert.equal(summary.perClient[reported]?.outputTokens, 2);
      assert.equal(summary.perClient[estimated], undefined);
      assert.equal(summary.perClient.claude.unclassifiedTokens, 9);
      assert.equal(summary.perModel.shared.outputTokens, 2);
      assert.equal(summary.outputTokens, 2);
      assert.equal(summary.unclassifiedTokens, 9 + unknown);
      assert.equal(summary.tokenComponentsAvailable, false);
      const ledger = Object.values(day.observations).find(row => row.client === reported);
      assert.equal(ledger.tokenComponentsAvailable === true, unknown === 0);
    }
  }
});
