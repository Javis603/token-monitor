'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { startCollector, isSelfWatchSqliteSidecarEvent, watchIgnoreMatcher } = require('../../src/shared/collector');

installSourceEnvGuard(test);
installInProcessWatchHost(test);

// Native macOS scans of unchanged WAL databases rewrite these SHM files.
// OpenCode and MiMo do so on the first read before their source cache is warm.
const sources = [
  ['kilo', '.local/share/kilo/kilo.db'],
  ['kiro', '.local/share/kiro-cli/data.sqlite3'],
  ['zed', '.local/share/zed/threads/threads.db'],
  ['hermes', '.hermes/state.db'],
  ['copilot', '.copilot/session-store.db'],
  ['unsloth', '.unsloth/studio/studio.db'],
  ['devin', '.local/share/devin/cli/sessions.db'],
  ['openclaw', '.openclaw/agents/main/agent/openclaw-agent.sqlite'],
  ['opencode', '.local/share/opencode/opencode.db'],
  ['mimo', '.local/share/mimocode/mimocode.db'],
  ['qoder', 'Library/Application Support/com.qoder.stable/sessionMigration.sqlite']
];

for (const [client, relative] of sources) {
  test(`${client} scan sidecars cannot feed another live scan, while DB and WAL changes still refresh`, async (t) => {
    // Match the canonical paths emitted by the native watcher on Windows,
    // where the temporary directory can otherwise retain an 8.3 alias.
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-sqlite-watch-')));
    const qoder = client === 'qoder';
    const customAppData = path.join(home, 'custom-app-data');
    // Only discovery gets this platform override. The watcher must use the
    // captured paths instead of rediscovering from its own process platform.
    const qoderDiscovery = process.platform === 'linux'
      ? { platform: 'win32', env: { APPDATA: customAppData } }
      : { platform: 'linux', env: { XDG_CONFIG_HOME: customAppData } };
    const database = qoder
      ? path.join(customAppData, 'com.qoder.stable', 'sessionMigration.sqlite')
      : path.join(home, relative);
    fs.mkdirSync(path.dirname(database), { recursive: true });
    fs.writeFileSync(database, '');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    t.mock.method(os, 'homedir', () => home);
    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');
    const previousSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
    process.env.TOKEN_MONITOR_SHARED_DIR = home;
    t.after(() => {
      if (previousSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
      else process.env.TOKEN_MONITOR_SHARED_DIR = previousSharedDir;
    });

    const chokidar = require('../../src/shared/fileWatcher');
    let onEvent;
    let ignored;
    t.mock.method(chokidar, 'watch', (_dirs, options) => {
      ignored = options.ignored;
      const watcher = {
        on(event, handler) { if (event === 'all') onEvent = handler; return watcher; },
        close() {}
      };
      return watcher;
    });
    let scans = 0;
    let graphScans = 0;
    let failNextScan = false;
    let failNextGraph = false;
    let qoderModel = 'gpt-5';
    let qoderTokens = 9;
    const historyDate = '2026-01-03';
    const historyToday = '2026-01-04';
    const archivePath = path.join(home, 'history.json');
    let latestHistory;
    if (qoder) {
      const { retainDailyHistory, retainLiveDailyHistory } = require('../../src/shared/dailyHistoryArchive');
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      retainLiveDailyHistory({
        totalTokens: 22, costUsd: 1, outputTokens: 2, capabilities: { tokenComponents: true },
        clients: { qoder: 9, claude: 13 }, clientCosts: { qoder: 1 }, clientOutputs: { qoder: 2 },
        models: { 'gpt-5': 9, opus: 13 }, modelOutputs: { 'gpt-5': 2 },
        clientModels: { qoder: { 'gpt-5': 9 }, claude: { opus: 13 } }, clientModelCosts: { qoder: { 'gpt-5': 1 } }
      }, { path: archivePath, timeZone, todayKey: historyDate });
      retainDailyHistory({ contributions: [
        { date: '2026-01-02', clients: [{ client: 'qoder', modelId: 'retained', tokens: { input: 7 }, messages: 1 }] },
        { date: historyDate, clients: [{ client: 'claude', modelId: 'opus', tokens: { input: 13 }, messages: 1 }] }
      ] }, { path: archivePath, timeZone, todayKey: historyToday });
    }
    const updates = [];
    const overlap = client === 'hermes';
    const runtime = startCollector({
      clients: overlap ? 'hermes,antigravity' : client, homeDir: home, allTimeSince: '2024-01-01',
      ...(overlap ? { env: { ANTIGRAVITY_HOME: home } } : {}),
      ...(qoder ? { ...qoderDiscovery, now: new Date(`${historyToday}T12:00:00`) } : {}),
      deviceId: 'sqlite-sidecar-test', agentVersion: 'test', commandTimeoutMs: 1000,
      // Keeps the longest rest between watch ticks (20 debounces) inside the
      // fixed waits below, however slowly the runner scans.
      intervalMs: 3600000, watchEnabled: true, watchDebounceMs: 1,
      historyEnabled: qoder, dailyHistoryArchiveEnabled: qoder,
      dailyHistoryArchiveOptions: { path: archivePath },
      anchorPersistenceEnabled: false, projectsEnabled: false,
      wslScanEnabled: false, sessionActivityPolling: false,
      async runTokscale() {
        scans += 1;
        if (failNextScan) {
          failNextScan = false;
          throw new Error('transient scan failure');
        }
        // Model the measured SQLite read side effects, with no client writing usage.
        onEvent('change', `${database}-shm`);
        if (scans === 1) {
          fs.writeFileSync(`${database}-wal`, '');
          onEvent('add', `${database}-wal`);
        }
        return { entries: [] };
      },
      async runGraph() {
        graphScans += 1;
        if (failNextGraph) {
          failNextGraph = false;
          throw new Error('transient History failure');
        }
        return { contributions: qoder ? [{ date: historyDate, clients: [
          { client: 'qoder', modelId: qoderModel, tokens: { input: qoderTokens - 2, output: 2 },
            cost: qoderModel === 'auto' ? 0 : 1, messages: 1 }
        ] }] : [] };
      },
      onUpdate(summary, reason) {
        updates.push(reason);
        if (summary.history) latestHistory = summary.history;
      }
    });
    t.after(async () => { runtime.stop(); await runtime.whenIdle(); });
    await runtime.whenIdle();
    assert.equal(ignored?.(`${database}-shm`), true);
    if (qoder) {
      assert.equal(ignored?.(path.join(path.dirname(database), 'settings.json')) ?? false, true,
        'the watcher prunes unrelated files using the same discovery snapshot');
      assert.equal(ignored(`${database}-wal`), false);
    }
    assert.equal(scans, 3, 'startup scans Today, Month and All Time serially');
    await delay(60);
    assert.equal(scans, 3, 'scanner SHM and empty WAL writes must not start a feedback loop');
    assert.equal(updates.length, 1);

    if (overlap) {
      fs.unlinkSync(`${database}-wal`);
      onEvent('unlink', `${database}-wal`);
      await delay(40);
      await runtime.whenIdle();
      assert.equal(scans, 4, 'an Antigravity catalog parent cannot swallow a Hermes WAL removal');
    }

    for (const suffix of ['-wal', '']) {
      const previous = scans;
      const expected = previous + (client === 'qoder' ? 3 : 1);
      if (suffix === '-wal') fs.writeFileSync(`${database}-wal`, Buffer.alloc(64, 1));
      onEvent('change', database + suffix);
      await delay(40);
      await runtime.whenIdle();
      assert.equal(scans, expected,
        `${suffix || 'database'} changes refresh the affected report windows`);
      await delay(30);
      assert.equal(scans, expected, 'the resulting scan cannot trigger itself');
    }
    if (client === 'qoder') {
      const assertHistory = (tokens, models) => {
        const { daily } = latestHistory;
        assert.equal(daily.find(day => day.date === '2026-01-02').perClient.qoder.tokens, 7);
        const day = daily.find(day => day.date === historyDate);
        assert.equal(day.perClient.claude.tokens, 13);
        assert.equal(day.perClient.qoder.tokens, tokens);
        assert.deepEqual(Object.fromEntries(Object.entries(day.perModel).map(([id, row]) => [id, row.tokens])),
          { opus: 13, ...models });
      };
      qoderModel = 'auto';
      failNextScan = true;
      onEvent('change', database);
      await delay(40);
      await runtime.whenIdle();
      const afterFailure = scans;
      const historyBeforeRetry = graphScans;
      failNextGraph = true;
      assert.equal(await runtime.refreshClient('qoder'), true);
      assert.equal(scans, afterFailure + 3, 'retry all windows after a failed ledger refresh');
      assert.equal(graphScans, historyBeforeRetry + 1, 'rescan History with the windows');
      assert.equal(await runtime.refreshClient('qoder'), true);
      assert.equal(scans, afterFailure + 6, 'retry all windows after a failed History refresh');
      assert.equal(graphScans, historyBeforeRetry + 2, 'retry History after a graph failure');
      assertHistory(9, { auto: 9 });
      assert.equal(await runtime.refreshClient('qoder'), true);
      assert.equal(scans, afterFailure + 7, 'return to a Today scan after successful reconciliation');
      qoderModel = 'gpt-5';
      qoderTokens = 5;
      await runtime.tick('manual', { forceHistory: true });
      assertHistory(9, { auto: 9 });
      const { readDailyHistoryArchive } = require('../../src/shared/dailyHistoryArchive');
      const archived = readDailyHistoryArchive({ path: archivePath });
      const scoped = archived.calendars[Intl.DateTimeFormat().resolvedOptions().timeZone];
      const qoderRows = Object.values(scoped.liveDays[historyDate].observations).filter(row => row.client === 'qoder');
      assert.deepEqual(qoderRows.map(row => [row.modelId, row.tokens, row.cost]), [['auto', 9, 0]]);
    }
  });
}

test('SQLite self-scan filtering keeps real data, unrelated files and other client roots', () => {
  const root = path.resolve('/sqlite-sidecar-fixture');
  for (const [client, relative] of sources) {
    const name = path.basename(relative);
    const roots = { [client]: [root] };
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(root, `${name}-shm`), roots), true);
    for (const suffix of ['', '-wal', '-journal']) {
      assert.equal(isSelfWatchSqliteSidecarEvent(path.join(root, name + suffix), roots), false);
    }
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(root, 'runtime-shm'), roots), false);
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(`${root}-other`, `${name}-shm`), roots), false);
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(root, `${name}-shm`), { codex: [root] }), false);
  }
});

test('a custom MiniMax Code data dir drops only runtime-state.sqlite-shm', () => {
  const root = path.resolve('/mcode-custom-data');
  const roots = { mcode: [root] };
  const db = path.join(root, 'v2', 'sqlite', 'runtime-state.sqlite');
  const session = path.join(root, 'v2', 'sessions', 'a.jsonl');
  assert.equal(isSelfWatchSqliteSidecarEvent(`${db}-shm`, roots), true);
  assert.equal(isSelfWatchSqliteSidecarEvent(db, roots), false);
  assert.equal(isSelfWatchSqliteSidecarEvent(`${db}-wal`, roots), false);
  assert.equal(isSelfWatchSqliteSidecarEvent(session, roots), false);
  assert.equal(
    isSelfWatchSqliteSidecarEvent(`${db}-shm`, { mcode: [path.join(root, 'v2', 'sessions')] }),
    false
  );
});

test('empty 0-byte WAL creations from read-only scans are dropped while non-empty WAL writes still trigger', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-empty-wal-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const [client, walPath] of [
    ['antigravity', path.join(root, 'conversations', 'session-1.db-wal')],
    ['cursor', path.join(root, 'state.vscdb-wal')]
  ]) {
    fs.mkdirSync(path.dirname(walPath), { recursive: true });
    fs.writeFileSync(walPath, '');
    const roots = { [client]: [root] };
    assert.equal(isSelfWatchSqliteSidecarEvent(walPath, roots, 'add'), true, `${client} 0-byte WAL add`);
    assert.equal(isSelfWatchSqliteSidecarEvent(walPath, roots, 'change'), true, `${client} 0-byte WAL change`);
    assert.equal(isSelfWatchSqliteSidecarEvent(walPath, roots, 'unlink'), false, `${client} WAL unlink`);
    assert.equal(isSelfWatchSqliteSidecarEvent(walPath, { codex: [root] }, 'add'), false, 'non-sidecar client');

    fs.writeFileSync(walPath, Buffer.alloc(64, 1));
    assert.equal(isSelfWatchSqliteSidecarEvent(walPath, roots, 'add'), false, `${client} non-empty WAL add`);
    assert.equal(isSelfWatchSqliteSidecarEvent(walPath, roots, 'change'), false, `${client} non-empty WAL change`);
  }
});

test('Antigravity conversation WAL removals require a prior empty observation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-antigravity-wal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const roots = { antigravity: [root] };
  const emptyWals = new Set();
  const wal = path.join(root, 'session.db-wal');
  const ignore = (event, file = wal) => isSelfWatchSqliteSidecarEvent(file, roots, event, emptyWals);

  for (const event of ['unlink', 'unlinkDir']) {
    assert.equal(ignore(event), false, 'an unobserved removal still triggers');
    fs.writeFileSync(wal, '');
    assert.equal(ignore('add'), true);
    fs.unlinkSync(wal);
    assert.equal(ignore(event), true, `a previously empty WAL is ignored on ${event}`);
    assert.equal(ignore(event), false, 'an observation applies to one file lifetime');
  }

  fs.writeFileSync(wal, '');
  assert.equal(ignore('add'), true);
  fs.writeFileSync(wal, Buffer.alloc(64, 1));
  assert.equal(ignore('change'), false, 'a WAL with contents still triggers');
  fs.unlinkSync(wal);
  assert.equal(ignore('unlink'), false, 'a non-empty write clears the old observation');

  const catalogWal = path.join(root, 'conversation_summaries.db-wal');
  fs.writeFileSync(catalogWal, '');
  assert.equal(ignore('add', catalogWal), true);
  fs.unlinkSync(catalogWal);
  assert.equal(ignore('unlink', catalogWal), false, 'catalog removal still refreshes metadata');
});

test('watchIgnoreMatcher prunes SQLite SHM sidecars across Antigravity, standalone mcode, and custom roots', (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-shm-ignore-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cliDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  const mcodeDir = path.join(home, '.minimax', 'v2', 'sessions');
  const customDir = path.join(home, 'custom-antigravity');
  const dirs = [path.join(home, '.gemini', 'antigravity', 'conversations'), cliDir, customDir];
  for (const dir of [...dirs, mcodeDir]) fs.mkdirSync(dir, { recursive: true });
  const options = { homeDir: home, env: {}, customScanPaths: { antigravity: [customDir] } };
  const ignored = watchIgnoreMatcher('antigravity', options);
  for (const dir of dirs) {
    for (const suffix of ['', '-wal', '-shm']) assert.equal(ignored(path.join(dir, `s.db${suffix}`)), suffix === '-shm');
  }
  assert.equal(watchIgnoreMatcher('mcode', { homeDir: home, env: {} })(path.join(mcodeDir, 'runtime-state.sqlite-shm')), true);
  const shmDir = path.join(customDir, 'nested.db-shm');
  fs.mkdirSync(shmDir, { recursive: true });
  assert.equal(ignored(shmDir), false);
  assert.equal(ignored(path.join(shmDir, 's.db-shm')), true);
  const overlap = watchIgnoreMatcher('antigravity,claude', { ...options, customScanPaths: { antigravity: [customDir], claude: [customDir, cliDir] } });
  assert.equal(overlap(path.join(customDir, 's.db-shm')), false);
  assert.equal(overlap(path.join(cliDir, 's.db-shm')), false);
});
