'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { startCollector } = require('../../src/shared/collector');
const { retainLiveDailyHistory } = require('../../src/shared/dailyHistoryArchive');
const { collectWslUsage, emptyWslBundle } = require('../../src/shared/wslUsage');

function setupArchiveEnv(t, prefix) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, prefix));
  const archivePath = path.join(home, 'daily-history-calendars.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  let handle;
  t.after(async () => {
    try {
      handle?.stop();
      await handle?.whenIdle();
    } finally {
      if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
      else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
      assert.ok(path.resolve(home).startsWith(path.resolve(temp) + path.sep));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  process.env.TOKEN_MONITOR_SHARED_DIR = path.join(home, 'shared');
  const readTodayLive = () => {
    const doc = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    const scope = Object.values(doc.calendars || {})[0] || doc;
    const todayLive = Object.values(scope.liveDays || {})[0];
    return Object.values(todayLive?.observations || {}).reduce((sum, row) => sum + row.tokens, 0);
  };
  return {
    home,
    archivePath,
    readTodayLive,
    setHandle: (next) => { handle = next; }
  };
}

test('startCollector rebases liveDays[today] on clean full scans while preserving max-wins on anchored ticks', { timeout: 12000 }, async (t) => {
  const env = setupArchiveEnv(t, 'tm-livedays-rebase-');
  const nowIso = new Date().toISOString();
  let phase = 'spike';
  const handle = startCollector({
    clients: 'claude', homeDir: env.home, env: {}, projectsEnabled: false,
    historyEnabled: true, dailyHistoryArchiveEnabled: true, dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: env.archivePath },
    codexLocalUsageEnabled: false, wslScanEnabled: false, osInfo: {},
    allTimeSince: '2024-01-01', watchEnabled: false, intervalMs: 60_000,
    runTokscale: async () => {
      if (phase === 'spike') {
        return { entries: [
          { client: 'claude', model: 'opus-a', sessionId: 's1', input: 600, output: 0, lastUsedAt: nowIso },
          { client: 'claude', model: 'opus-b', sessionId: 's2', input: 600, output: 0, lastUsedAt: nowIso }
        ] };
      }
      return { entries: [
        { client: 'claude', model: 'opus-b', sessionId: 's2', input: 600, output: 0, lastUsedAt: nowIso }
      ] };
    },
    runGraph: async () => ({ contributions: [] })
  });
  env.setHandle(handle);
  await handle.whenIdle();
  assert.equal(env.readTodayLive(), 1200);

  // Anchored today-only refresh must keep max-wins.
  phase = 'clean';
  await handle.tick('manual', { todayOnly: true });
  assert.equal(env.readTodayLive(), 1200);

  // Clean full scan covering the same client set rebases liveDays[today] down.
  await handle.tick('manual', { todayOnly: false });
  assert.equal(env.readTodayLive(), 600);
});

test('startCollector reads baseline from daily-history-calendars.json when no explicit path is given', { timeout: 12000 }, async (t) => {
  const env = setupArchiveEnv(t, 'tm-livedays-default-path-');
  const sharedDir = path.join(env.home, 'shared');
  const defaultArchivePath = path.join(sharedDir, 'daily-history-calendars.json');
  const readDefaultTodayLive = () => {
    const doc = JSON.parse(fs.readFileSync(defaultArchivePath, 'utf8'));
    const scope = Object.values(doc.calendars || {})[0] || doc;
    const todayLive = Object.values(scope.liveDays || {})[0];
    return Object.values(todayLive?.observations || {}).reduce((sum, row) => sum + row.tokens, 0);
  };
  const nowIso = new Date().toISOString();
  let phase = 'spike';
  const handle = startCollector({
    clients: 'claude', homeDir: env.home, env: {}, projectsEnabled: false,
    historyEnabled: true, dailyHistoryArchiveEnabled: true, dailyHistoryArchiveWriteEnabled: true,
    codexLocalUsageEnabled: false, wslScanEnabled: false, osInfo: {},
    allTimeSince: '2024-01-01', watchEnabled: false, intervalMs: 60_000,
    runTokscale: async () => ({
      entries: phase === 'spike'
        ? [
          { client: 'claude', model: 'opus-a', sessionId: 's1', input: 600, output: 0, lastUsedAt: nowIso },
          { client: 'claude', model: 'opus-b', sessionId: 's2', input: 600, output: 0, lastUsedAt: nowIso }
        ]
        : [{ client: 'claude', model: 'opus-b', sessionId: 's2', input: 600, output: 0, lastUsedAt: nowIso }]
    }),
    runGraph: async () => ({ contributions: [] })
  });
  env.setHandle(handle);
  await handle.whenIdle();
  assert.equal(readDefaultTodayLive(), 1200);

  phase = 'clean';
  await handle.tick('manual', { todayOnly: false });
  assert.equal(readDefaultTodayLive(), 600, 'default calendar archive path must match baseline and retention scope');
});

test('startCollector withholds downward rebase when a peer writes during onUpdate', { timeout: 12000 }, async (t) => {
  const env = setupArchiveEnv(t, 'tm-livedays-race-');
  const nowIso = new Date().toISOString();
  let phase = 'initial';
  let injectPeerWrite = false;
  const handle = startCollector({
    clients: 'claude', homeDir: env.home, env: {}, projectsEnabled: false,
    historyEnabled: true, dailyHistoryArchiveEnabled: true, dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: env.archivePath },
    codexLocalUsageEnabled: false, wslScanEnabled: false, osInfo: {},
    allTimeSince: '2024-01-01', watchEnabled: false, intervalMs: 60_000,
    onUpdate: async (summary) => {
      if (injectPeerWrite) {
        injectPeerWrite = false;
        retainLiveDailyHistory({
          totalTokens: 1200,
          costUsd: 12,
          clients: { claude: 1200 },
          clientCosts: { claude: 12 },
          models: { 'opus-b': 1200 },
          modelCosts: { 'opus-b': 12 },
          clientModels: { claude: { 'opus-b': 1200 } },
          clientModelCosts: { claude: { 'opus-b': 12 } }
        }, {
          path: env.archivePath,
          timeZone: summary.periodWindows.timeZone,
          todayKey: summary.periodWindows.today.key
        });
      }
      return summary;
    },
    runTokscale: async () => ({
      entries: [{
        client: 'claude',
        model: 'opus-b',
        sessionId: 's2',
        input: phase === 'initial' ? 700 : 600,
        output: 0,
        lastUsedAt: nowIso
      }]
    }),
    runGraph: async () => ({ contributions: [] })
  });
  env.setHandle(handle);
  await handle.whenIdle();
  assert.equal(env.readTodayLive(), 700);

  phase = 'lower';
  injectPeerWrite = true;
  await handle.tick('manual', { todayOnly: false });
  assert.equal(env.readTodayLive(), 1200, 'concurrent peer write during scan window must not be overwritten');
});

test('startCollector requires complete WSL coverage before allowing downward rebase on Windows', { timeout: 12000 }, async (t) => {
  const env = setupArchiveEnv(t, 'tm-livedays-wsl-');
  const nowIso = new Date().toISOString();
  const wslBundleWith = (tokens) => {
    const bundle = emptyWslBundle();
    if (tokens > 0) {
      bundle.today = {
        ...bundle.today,
        totalTokens: tokens,
        clients: { claude: tokens },
        models: { 'opus-wsl': tokens },
        clientModels: { claude: { 'opus-wsl': tokens } }
      };
    }
    return bundle;
  };
  let wslMode = 'full';
  const handle = startCollector({
    platform: 'win32',
    clients: 'claude', homeDir: env.home, env: {}, projectsEnabled: false,
    historyEnabled: true, dailyHistoryArchiveEnabled: true, dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: env.archivePath },
    codexLocalUsageEnabled: false, wslScanEnabled: true, osInfo: {},
    allTimeSince: '2024-01-01', watchEnabled: false, intervalMs: 60_000,
    runTokscale: async () => ({
      entries: [{ client: 'claude', model: 'opus-host', sessionId: 's1', input: 600, output: 0, lastUsedAt: nowIso }]
    }),
    collectWslUsage: async () => {
      if (wslMode === 'full') return { bundle: wslBundleWith(600), detected: ['claude'], state: 'ok', complete: true };
      if (wslMode === 'not-running') return { bundle: emptyWslBundle(), detected: [], state: 'not-running', complete: false };
      if (wslMode === 'partial') return { bundle: emptyWslBundle(), detected: ['claude'], state: 'ok', complete: false };
      return { bundle: emptyWslBundle(), detected: [], state: 'ok', complete: true };
    },
    runGraph: async () => ({ contributions: [] })
  });
  env.setHandle(handle);
  await handle.whenIdle();
  assert.equal(env.readTodayLive(), 1200);

  // Incomplete WSL states must withhold downward rebasing.
  wslMode = 'not-running';
  await handle.tick('manual', { todayOnly: false, refreshWsl: true });
  assert.equal(env.readTodayLive(), 1200);

  wslMode = 'partial';
  await handle.tick('manual', { todayOnly: false, refreshWsl: true });
  assert.equal(env.readTodayLive(), 1200);

  // A complete WSL scan confirming 0 WSL tokens permits rebasing down to host total.
  wslMode = 'clean-empty';
  await handle.tick('manual', { todayOnly: false, refreshWsl: true });
  assert.equal(env.readTodayLive(), 600);
});

test('collectWslUsage marks complete false when WSL home discovery hits EACCES', async () => {
  const result = await collectWslUsage({
    trackedClients: 'claude',
    clients: 'claude',
    allTimeSince: '2024-01-01',
    runTokscale: async () => ({ entries: [] })
  }, {
    platform: 'win32',
    exec: async (_cmd, args) => (args[0] === 'reg' ? 'ok' : 'Ubuntu\r\n'),
    exists: async () => false,
    readdir: async (target) => {
      if (String(target).endsWith('\\home')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return [];
    }
  });
  assert.equal(result.state, 'ok');
  assert.equal(result.complete, false);
});
