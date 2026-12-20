'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { startCollector } = require('../../src/shared/collector');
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
