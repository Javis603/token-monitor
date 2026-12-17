'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sqlite = require('node:sqlite');

const { collectUsageOnce: collectUsage, localTodayKey, startCollector } = require('../../src/shared/collector');
const { emptyPeriod, mergePeriodsRecordingConflicts } = require('../../src/shared/usage');

// These cases exercise the optional WSL path; callers must opt in explicitly.
const collectUsageOnce = (options) => collectUsage({ wslScanEnabled: true, ...options });

// Seeds a WSL home's own T3 catalog (statev2.sqlite) with thread claims:
// [threadId, providerId, nativeId] tuples, each a strong codex binding.
function seedT3Catalog(statePath, claims) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const db = new sqlite.DatabaseSync(statePath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  for (const [threadId, providerId, nativeId] of claims) {
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
      .run(threadId, 'New thread', JSON.stringify({ lineage: { parentThreadId: null, relationshipToParent: null } }));
    db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
      .run(providerId, threadId, 'codex', JSON.stringify({ nativeThreadRef: { nativeId, driver: 'codex', strength: 'strong' } }));
  }
  db.close();
}

function homeCatalogStatePath(wslHome) {
  return path.join(wslHome, '.t3', 'userdata', 'statev2.sqlite');
}

test('omitting the WSL setting skips discovery and ignores a saved WSL anchor', async () => {
  const summary = await collectUsage({
    clients: 'claude,gemini', platform: 'win32', limitsEnabled: false,
    runTokscale: windowsTokscale, wslAnchor: bundleWith(9), refreshWsl: true,
    collectWslUsage: () => { assert.fail('must not scan WSL without opt-in'); },
    probeWslState: () => { assert.fail('must not probe WSL without opt-in'); }
  });
  assert.equal(summary.today.totalTokens, 20);
  assert.deepEqual(summary.wslStatus, { state: 'disabled', detected: [], withData: [] });
});

function bundleWith(clientTokens) {
  const mk = () => { const p = emptyPeriod(); p.totalTokens = clientTokens; p.clients = { gemini: clientTokens }; return p; };
  return { today: mk(), month: mk(), allTime: mk() };
}

// Stub tokscale so the Windows scan reports only claude usage.
async function windowsTokscale() {
  return { entries: [{ client: 'claude', sessionId: 's1', model: 'claude-opus-4-8', input: 20, output: 0, cost: 0 }] };
}

test('full tick merges WSL bundle and marks WSL-only client active', async () => {
  let anchorCaptured = null;
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
    onAnchorComputed: (x) => { anchorCaptured = x; }
  });
  // merged totals: windows 20 + wsl 9
  assert.equal(summary.today.totalTokens, 29);
  assert.deepEqual(summary.today.clients, { claude: 20, gemini: 9 });
  // gemini has no Windows data dir but has WSL usage -> active
  assert.equal(summary.clientStatus.gemini, 'active');
  // anchor basis is Windows-only
  assert.equal(anchorCaptured.windowsPeriods.today.totalTokens, 20);
  assert.equal(anchorCaptured.wslBundle.today.totalTokens, 9);
});

test('WSL scans receive fork-only Proma like any other tokscale client', async () => {
  let wslOptions = null;
  await collectUsageOnce({
    clients: 'claude,proma',
    env: {},
    allTimeSince: '2025-01-01',
    now: '2026-07-10T08:00:00.000Z',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    collectWslUsage: async (options) => {
      wslOptions = options;
      return { bundle: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, detected: [] };
    }
  });
  assert.equal(wslOptions.commandTimeoutMs, 1000);
  assert.equal(wslOptions.allTimeTimeoutMs, 300000);
  assert.equal(wslOptions.clients, 'claude,proma');
  assert.equal(wslOptions.trackedClients, 'claude,proma');
});

test('watch tick reuses wslAnchor and does not rescan WSL', async () => {
  let wslCalls = 0;
  const anchor = { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    todayOnlyAnchor: anchor,
    wslAnchor: bundleWith(9),
    collectWslUsage: async () => { wslCalls += 1; return { bundle: bundleWith(0), detected: [] }; }
  });
  assert.equal(wslCalls, 0); // reused, not rescanned
  assert.equal(summary.today.clients.gemini, 9); // frozen WSL contribution present
});

test('interval anchored tick with refreshWsl rescans WSL and updates anchor', async () => {
  let wslCalls = 0;
  let capturedWsl = null;
  const anchor = { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
  const firstBundle = bundleWith(9);
  const secondBundle = bundleWith(15);
  let useSecond = false;

  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    todayOnlyAnchor: anchor,
    wslAnchor: bundleWith(3),     // frozen snapshot that would be used by a watch tick
    refreshWsl: true,             // interval tick: refresh WSL independently
    collectWslUsage: async () => {
      wslCalls += 1;
      const b = useSecond ? secondBundle : firstBundle;
      useSecond = true;
      return { bundle: b, detected: ['gemini'] };
    },
    onAnchorComputed: (x) => { capturedWsl = x.wslBundle; }
  });

  // WSL was rescanned (not reused from wslAnchor)
  assert.equal(wslCalls, 1, 'interval anchored tick must rescan WSL');

  // The frozen anchor had gemini=3, but fresh scan returned gemini=9
  assert.equal(summary.today.clients.gemini, 9, 'fresh WSL data must be used');

  // onAnchorComputed must reflect the freshly scanned WSL data
  assert.equal(capturedWsl.today.clients.gemini, 9, 'anchor callback must have fresh WSL');

  // Second call: verify refreshWsl=false (watch mode) reuses wslAnchor instead
  wslCalls = 0;
  await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    todayOnlyAnchor: anchor,
    wslAnchor: capturedWsl,        // updated anchor from the interval refresh
    collectWslUsage: async () => { wslCalls += 1; return { bundle: bundleWith(0), detected: [] }; }
  });
  assert.equal(wslCalls, 0, 'watch tick must reuse wslAnchor, not rescan');
});

test('a coalesced manual refresh reads fresh WSL usage with a valid Today anchor', async (t) => {
  let releaseScan;
  let scanStarted;
  const scanBlocked = new Promise((resolve) => { scanStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseScan = resolve; });
  let blockNext = false;
  let tokens = 9;
  let lastSummary;
  const runtime = startCollector({
    clients: 'claude,gemini', platform: 'win32', allTimeSince: '2025-01-01', intervalMs: 3600000,
    wslScanEnabled: true, watchEnabled: false, historyEnabled: false, limitsEnabled: false,
    anchorPersistenceEnabled: false, sessionActivityPolling: false,
    runTokscale: async () => {
      if (blockNext) {
        blockNext = false;
        scanStarted();
        await blocked;
      }
      return windowsTokscale();
    },
    collectWslUsage: async () => ({ bundle: bundleWith(tokens), detected: ['gemini'] }),
    probeWslState: () => 'ok',
    onUpdate: (summary) => { lastSummary = summary; }
  });
  t.after(async () => { releaseScan(); await runtime.stop(); });
  await runtime.whenIdle();
  assert.equal(lastSummary.today.clients.gemini, 9);
  blockNext = true;
  const inFlight = runtime.tick('watch', { todayOnly: true });
  await scanBlocked;
  tokens = 15;
  const manual = runtime.tick('manual', { todayOnly: true, refreshTodayHistory: true, refreshWsl: true });
  releaseScan();
  assert.deepEqual(await Promise.all([inFlight, manual]), [true, true]);
  assert.equal(lastSummary.today.clients.gemini, 15);
});

test('wslScanEnabled:false skips the WSL scan entirely', async () => {
  let wslCalls = 0;
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    wslScanEnabled: false,
    runTokscale: windowsTokscale,
    collectWslUsage: async () => { wslCalls += 1; return { bundle: bundleWith(9), detected: ['gemini'] }; }
  });
  assert.equal(wslCalls, 0); // WSL scan never invoked
  assert.equal(summary.today.totalTokens, 20); // windows-only, no WSL contribution
  assert.deepEqual(summary.today.clients, { claude: 20 }); // gemini (WSL-only) absent
  assert.notEqual(summary.clientStatus.gemini, 'active'); // not active without WSL usage
});

test('wslStatus active lists detected and withData when WSL has usage', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    platform: 'win32',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
    probeWslState: () => 'ok'
  });
  assert.equal(summary.wslStatus.state, 'active');
  assert.deepEqual(summary.wslStatus.detected, ['gemini']);
  assert.deepEqual(summary.wslStatus.withData, ['gemini']);
});

test('wslStatus is null on non-Windows platforms', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    platform: 'darwin',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
    probeWslState: () => 'ok'
  });
  assert.equal(summary.wslStatus, null);
});

test('wslStatus is not-installed when WSL is absent (still a non-null panel state)', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    platform: 'win32',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(0), detected: [] }),
    probeWslState: () => 'not-installed'
  });
  assert.deepEqual(summary.wslStatus, { state: 'not-installed', detected: [], withData: [] });
});

test('watch tick preserves wslStatus.detected from the frozen anchor', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    platform: 'win32',
    todayOnlyAnchor: { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() },
    wslAnchor: bundleWith(9),
    wslStatus: { state: 'active', detected: ['gemini'], withData: ['gemini'] }, // frozen from the last full scan
    collectWslUsage: async () => ({ bundle: bundleWith(0), detected: [] }),
    probeWslState: () => 'ok'
  });
  assert.deepEqual(summary.wslStatus.detected, ['gemini']); // not [] despite frozen tick
});

test('anchored watch tick reuses frozen wslStatus without re-probing', async () => {
  let probes = 0;
  const frozen = { state: 'no-data', detected: ['hermes'], withData: [] };
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    platform: 'win32',
    todayOnlyAnchor: { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() },
    wslAnchor: bundleWith(9),
    wslStatus: frozen,                // frozen snapshot from the last full scan
    collectWslUsage: async () => ({ bundle: bundleWith(0), detected: [] }),
    probeWslState: () => { probes += 1; return 'ok'; }
  });
  assert.equal(probes, 0, 'anchored watch tick must NOT spawn the WSL readiness probe');
  assert.deepEqual(summary.wslStatus, frozen); // reused verbatim, not recomputed
});

test('wslStatus disabled when wslScanEnabled is false (no scan run)', async () => {
  let called = 0;
  const summary = await collectUsageOnce({
    clients: 'claude',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    wslScanEnabled: false,
    platform: 'win32',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => { called += 1; return { bundle: bundleWith(9), detected: ['gemini'] }; }
  });
  assert.equal(called, 0);
  assert.deepEqual(summary.wslStatus, { state: 'disabled', detected: [], withData: [] });
});

test('a WSL refresh keeps held attribution when the WSL catalog goes unavailable', async (t) => {
  // WSL rows decorate against the WSL home's own catalog, so the fixture mounts
  // a real one under a plain directory; the scan is stubbed at collectWslUsage
  // and calls the real decoration hook the collector supplies.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-restore-'));
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const wslHome = path.join(host, 'wsl-home');
  const statePath = homeCatalogStatePath(wslHome);
  seedT3Catalog(statePath, [['app-thread', 'p1', 'wsl-s1']]);

  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:wsl-s1': { client: 'codex', sessionId: 'wsl-s1', totalTokens: 9 } };
    return period;
  };
  let captured = null;
  const base = {
    clients: 'codex,claude',
    platform: 'win32',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    historyEnabled: false,
    runTokscale: windowsTokscale,
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: wslRow(), month: wslRow(), allTime: wslRow() };
      // The real decoration hook, scoped to the WSL home's own catalog.
      options.decoratePeriods(bundle, wslHome);
      return { bundle, detected: ['codex'] };
    },
    onAnchorComputed: (x) => { captured = x; }
  };

  // The WSL catalog binds the session, so the fresh scan establishes t3.
  const first = await collectUsageOnce(base);
  assert.equal(first.today.sessions['codex:wsl-s1'].sessionEntry, 't3');
  const wslAnchor = captured.wslBundle;
  const heldAttribution = { [wslHome]: { 'codex:wsl-s1': 't3' } };
  assert.deepEqual(captured.wslHomeAttribution, heldAttribution,
    'the scan persists the home\'s confirmed entries as its prior state');

  // The WSL catalog disappears: the fresh scan derives nothing, and the home's
  // confirmed entry rides back instead of publishing Unknown and replacing
  // the anchor that held it.
  fs.rmSync(statePath);
  const unavailable = await collectUsageOnce({ ...base, wslAnchor, wslEntryAttribution: heldAttribution, refreshWsl: true });
  assert.equal(unavailable.today.sessions['codex:wsl-s1'].sessionEntry, 't3',
    'the held WSL entry survives an unavailable WSL catalog');
  assert.equal(captured.wslBundle.today.sessions['codex:wsl-s1'].sessionEntry, 't3',
    'the refreshed WSL anchor keeps the held entry');
  assert.deepEqual(captured.wslHomeAttribution, heldAttribution,
    'the restored entry is re-persisted for the next scan');

  // A verified conflict read by the WSL pass itself still clears the entry.
  seedT3Catalog(statePath, [['thread-a', 'pa', 'wsl-s1'], ['thread-b', 'pb', 'wsl-s1']]);
  const conflict = await collectUsageOnce({ ...base, wslAnchor: captured.wslBundle, wslEntryAttribution: heldAttribution, refreshWsl: true });
  assert.equal(conflict.today.sessions['codex:wsl-s1'].sessionEntry, undefined,
    'the WSL pass owns its verified conflicts');
  assert.equal(captured.wslBundle.today.sessions['codex:wsl-s1']?.sessionEntry, undefined,
    'the refreshed WSL anchor does not resurrect the revoked entry');
  assert.deepEqual(captured.wslHomeAttribution, { [wslHome]: {} },
    'a revoked key leaves the home\'s persisted attribution');
});

test('conflicting verified WSL homes are not restored from the anchor', async (t) => {
  // Each WSL home decorates against its own catalog, so two running homes can
  // verify the same session key against different T3 threads. The cross-home
  // merge drops the conflicting identity and entry, and the held-entry
  // restore — which runs per home, before that merge — must not copy the
  // anchor's stale value back over the withheld evidence.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-homes-'));
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const homeA = path.join(host, 'home-a');
  const homeB = path.join(host, 'home-b');
  seedT3Catalog(homeCatalogStatePath(homeA), [['thread-a', 'pa', 'wsl-s1']]);
  seedT3Catalog(homeCatalogStatePath(homeB), [['thread-b', 'pb', 'wsl-s1']]);

  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:wsl-s1': { client: 'codex', sessionId: 'wsl-s1', totalTokens: 9 } };
    return period;
  };
  let captured = null;
  let homes = [];
  const base = {
    clients: 'codex,claude',
    platform: 'win32',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    historyEnabled: false,
    runTokscale: windowsTokscale,
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      // Same merge the real scan performs as it walks the running homes.
      const bundle = { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
      for (const home of homes) {
        const periods = { today: wslRow(), month: wslRow(), allTime: wslRow() };
        options.decoratePeriods(periods, home);
        bundle.today = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.today, periods.today);
        bundle.month = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.month, periods.month);
        bundle.allTime = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.allTime, periods.allTime);
      }
      return { bundle, detected: ['codex'] };
    },
    onAnchorComputed: (x) => { captured = x; }
  };

  // Only home A is running: the scan verifies the session against thread-a
  // and the frozen bundle holds t3 for the key.
  homes = [homeA];
  await collectUsageOnce(base);
  assert.equal(captured.wslBundle.today.sessions['codex:wsl-s1'].sessionEntry, 't3');
  const wslAnchor = captured.wslBundle;
  const heldAttribution = captured.wslHomeAttribution;
  assert.deepEqual(heldAttribution, { [homeA]: { 'codex:wsl-s1': 't3' } });

  // Home B joins, reporting the same session id against thread-b. Both homes
  // verify conclusively, so the merge withholds the conflicting identity and
  // entry instead of letting one home's claim win.
  homes = [homeA, homeB];
  const conflict = await collectUsageOnce({ ...base, wslAnchor, wslEntryAttribution: heldAttribution, refreshWsl: true });
  assert.equal(conflict.today.sessions['codex:wsl-s1'].sessionEntry, undefined,
    'conflicting verified identities across homes withhold the entry');
  assert.equal(conflict.today.sessions['codex:wsl-s1'].t3ThreadId, undefined,
    'the conflicting identity itself is withheld');
  assert.equal(captured.wslBundle.today.sessions['codex:wsl-s1']?.sessionEntry, undefined,
    'the refreshed WSL anchor does not carry the stale held value back');
});

test('a WSL entry is restored only for the home that confirmed it', async (t) => {
  // Home A verifies the session and its entry joins A's persisted attribution.
  // When A stops running and home B reports the same session id with an
  // unavailable catalog, B's row must not receive A's held value: the restore
  // looks up the prior state of B's own home. A's attribution survives A's
  // downtime so its held entries come back when A does.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-scope-'));
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const homeA = path.join(host, 'home-a');
  const homeB = path.join(host, 'home-b');
  seedT3Catalog(homeCatalogStatePath(homeA), [['thread-a', 'pa', 'wsl-s1']]);

  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:wsl-s1': { client: 'codex', sessionId: 'wsl-s1', totalTokens: 9 } };
    return period;
  };
  let captured = null;
  let homes = [];
  const base = {
    clients: 'codex,claude',
    platform: 'win32',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    historyEnabled: false,
    runTokscale: windowsTokscale,
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
      for (const home of homes) {
        const periods = { today: wslRow(), month: wslRow(), allTime: wslRow() };
        options.decoratePeriods(periods, home);
        bundle.today = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.today, periods.today);
        bundle.month = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.month, periods.month);
        bundle.allTime = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.allTime, periods.allTime);
      }
      return { bundle, detected: ['codex'] };
    },
    onAnchorComputed: (x) => { captured = x; }
  };

  homes = [homeA];
  await collectUsageOnce(base);
  assert.equal(captured.wslBundle.today.sessions['codex:wsl-s1'].sessionEntry, 't3');
  const heldAttribution = captured.wslHomeAttribution;

  homes = [homeB];
  const others = await collectUsageOnce({ ...base, wslEntryAttribution: heldAttribution, refreshWsl: true });
  assert.equal(others.today.sessions['codex:wsl-s1'].sessionEntry, undefined,
    'another home\'s unavailable read does not receive home A\'s held entry');
  assert.equal(others.today.sessions['codex:wsl-s1'].t3ThreadId, undefined,
    'no identity carries over either');
  assert.deepEqual(captured.wslHomeAttribution[homeB], {},
    'home B persists no entries of its own');
  assert.deepEqual(captured.wslHomeAttribution[homeA], heldAttribution[homeA],
    'home A\'s attribution survives its downtime');
});

test('a full scan restores held WSL attribution without the frozen usage bundle', async (t) => {
  // performTick passes wslEntryAttribution on every tick but wslAnchor only
  // when anchored, so the periodic full scan — which rescans WSL fresh and
  // receives no frozen usage bundle — still knows what the last scan
  // confirmed.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-full-'));
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const wslHome = path.join(host, 'wsl-home');
  const statePath = homeCatalogStatePath(wslHome);
  seedT3Catalog(statePath, [['app-thread', 'p1', 'wsl-s1']]);

  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:wsl-s1': { client: 'codex', sessionId: 'wsl-s1', totalTokens: 9 } };
    return period;
  };
  let captured = null;
  const base = {
    clients: 'codex,claude',
    platform: 'win32',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    historyEnabled: false,
    runTokscale: windowsTokscale,
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: wslRow(), month: wslRow(), allTime: wslRow() };
      // The real decoration hook, scoped to the WSL home's own catalog.
      options.decoratePeriods(bundle, wslHome);
      return { bundle, detected: ['codex'] };
    },
    onAnchorComputed: (x) => { captured = x; }
  };

  // The first full scan verifies the binding and freezes the WSL bundle.
  await collectUsageOnce(base);
  assert.equal(captured.wslBundle.today.sessions['codex:wsl-s1'].sessionEntry, 't3');

  // The next full scan runs without a todayOnlyAnchor or a frozen usage
  // bundle — exactly what performTick passes — and the catalog is gone. The
  // held entry still rides back from the prior per-home attribution.
  fs.rmSync(statePath);
  const full = await collectUsageOnce({ ...base, wslEntryAttribution: captured.wslHomeAttribution });
  assert.equal(full.today.sessions['codex:wsl-s1'].sessionEntry, 't3',
    'the full scan restores the held WSL entry from the prior attribution');
  assert.equal(captured.wslBundle.today.sessions['codex:wsl-s1'].sessionEntry, 't3',
    'the full-scan WSL anchor keeps the held entry');
});

test('a WSL entry revocation reaches the saved anchor', async (t) => {
  // An anchored interval refresh that reads a verified WSL conflict clears the
  // entry and updates the in-memory anchor. The change must also mark the
  // anchor dirty: a same-day restart otherwise loads the older bundle and its
  // attribution, and an unavailable catalog read then restores the revoked t3.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-anchor-'));
  const wslHome = path.join(host, 'wsl-home');
  const statePath = homeCatalogStatePath(wslHome);
  seedT3Catalog(statePath, [['app-thread', 'p1', 'wsl-s1']]);
  const shared = path.join(host, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  // The shared-directory override and the fixture must be restored even when
  // an assertion fails: later tests in this process would otherwise read or
  // write this fixture's anchor.
  t.after(async () => {
    handle?.stop();
    await handle?.whenIdle();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(host, { recursive: true, force: true });
  });
  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:wsl-s1': { client: 'codex', sessionId: 'wsl-s1', totalTokens: 9 } };
    return period;
  };
  const updates = [];
  handle = startCollector({
    clients: 'codex,claude',
    homeDir: path.join(host, 'device-home'),
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: true,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: windowsTokscale,
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }])),
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: wslRow(), month: wslRow(), allTime: wslRow() };
      // The real decoration hook, scoped to the WSL home's own catalog.
      options.decoratePeriods(bundle, wslHome);
      return { bundle, detected: ['codex'] };
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  const saved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(saved.wslHomeAttribution?.[wslHome]?.['codex:wsl-s1'], 't3',
    'the confirmed WSL entry is persisted per home');
  assert.equal(saved.wslBundle?.today?.sessions?.['codex:wsl-s1']?.sessionEntry, 't3');

  // The WSL pass reads a verified conflict on the next refresh: the entry is
  // cleared, and the anchor change reaches disk.
  fs.rmSync(statePath, { force: true });
  seedT3Catalog(statePath, [['thread-a', 'pa', 'wsl-s1'], ['thread-b', 'pb', 'wsl-s1']]);
  assert.ok(await handle.tick('watch', { todayOnly: true, refreshWsl: true }), 'the refresh tick must succeed');
  await handle.whenIdle();
  const revoked = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(revoked.wslHomeAttribution?.[wslHome]?.['codex:wsl-s1'], undefined,
    'the revoked entry leaves the saved per-home attribution');
  assert.equal(revoked.wslBundle?.today?.sessions?.['codex:wsl-s1']?.sessionEntry, undefined,
    'the saved bundle row drops the revoked entry too');
});

test('a repricing rebuild keeps held WSL attribution', async (t) => {
  // A pricing change clears the usage anchor before its rebuild scan runs. The
  // per-home WSL attribution survives that invalidation on purpose, so the
  // rebuild — whose WSL catalog read is unavailable — restores the held entry
  // exactly like an ordinary full scan does, instead of publishing Unknown
  // and replacing the bundle that held it.
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-reprice-'));
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const wslHome = path.join(host, 'wsl-home');
  const statePath = homeCatalogStatePath(wslHome);
  seedT3Catalog(statePath, [['app-thread', 'p1', 'wsl-s1']]);
  const pricingPath = path.join(host, 'pricing.json');
  fs.writeFileSync(pricingPath, JSON.stringify({ models: {} }));
  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:wsl-s1': { client: 'codex', sessionId: 'wsl-s1', totalTokens: 9 } };
    return period;
  };
  const updates = [];
  const handle = startCollector({
    clients: 'codex,claude',
    homeDir: path.join(host, 'device-home'),
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: true,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    pricingPath,
    anchorPersistenceEnabled: false,
    runTokscale: windowsTokscale,
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }])),
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: wslRow(), month: wslRow(), allTime: wslRow() };
      // The real decoration hook, scoped to the WSL home's own catalog.
      options.decoratePeriods(bundle, wslHome);
      return { bundle, detected: ['codex'] };
    },
    onUpdate: value => updates.push(value)
  });
  t.after(async () => { handle.stop(); await handle.whenIdle(); });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  assert.equal(updates.at(-1).today.sessions['codex:wsl-s1'].sessionEntry, 't3');

  // The pricing change invalidates the usage anchor and the WSL catalog goes
  // unavailable; the rebuild must still hold the confirmed entry.
  fs.writeFileSync(pricingPath, JSON.stringify({ models: { fixture: { input_cost_per_million_tokens: 2 } } }));
  fs.rmSync(statePath);
  assert.ok(await handle.tick('manual'), 'the invalidated rebuild must succeed');
  const rebuilt = updates.at(-1);
  assert.equal(rebuilt.today.sessions['codex:wsl-s1'].sessionEntry, 't3',
    'the rebuild restores the held WSL entry from the surviving attribution');
  await handle.whenIdle();
});

// An unreadable ACP store does not disprove the launch a prior scan proved: a
// readable catalog that reports no binding derives the antigravity-cli
// fallback, and the fill-only restore would let that weaker label replace the
// held t3 and become the home's new prior state.
test('a held WSL Antigravity t3 outranks the native fallback', async (t) => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-ag-held-'));
  const wslHome = path.join(host, 'wsl-home');
  const t3Root = path.join(wslHome, '.t3');
  fs.mkdirSync(path.join(t3Root, 'userdata'), { recursive: true });
  const statePath = path.join(t3Root, 'userdata', 'statev2.sqlite');
  const stateDb = new sqlite.DatabaseSync(statePath);
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(t3Root, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp', 'conversation_summaries.db');
  fs.mkdirSync(path.join(path.dirname(acpPath), 'conversations'), { recursive: true });
  const acpDb = new sqlite.DatabaseSync(acpPath);
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    status TEXT, not_fully_idle INTEGER, last_user_input_time TEXT
  )`);
  acpDb.prepare(`INSERT INTO conversation_summaries
    (conversation_id, title, status, not_fully_idle, last_user_input_time)
    VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-11-25 10:00:00.000+00:00')`).run('conv-a', 'T3 Task');
  acpDb.close();
  const shared = path.join(host, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(async () => {
    handle?.stop();
    await handle?.whenIdle();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(host, { recursive: true, force: true });
  });
  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { antigravity: 9 };
    period.sessions = { 'antigravity:conv-a': { client: 'antigravity', sessionId: 'conv-a', totalTokens: 9 } };
    return period;
  };
  const updates = [];
  handle = startCollector({
    clients: 'antigravity',
    homeDir: path.join(host, 'device-home'),
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: true,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'conv-a', model: 'm', input: 9 }] }),
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, { entries: [{ client: 'antigravity', sessionId: 'conv-a', model: 'm', input: 9 }] }])),
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: wslRow(), month: wslRow(), allTime: wslRow() };
      options.decoratePeriods(bundle, wslHome);
      return { bundle, detected: ['antigravity'] };
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  assert.equal(updates[0].today.sessions['antigravity:conv-a']?.sessionEntry, 't3',
    'the readable T3-owned ACP row proves the launch');
  const saved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(saved.wslHomeAttribution?.[wslHome]?.['antigravity:conv-a'], 't3',
    'the confirmed launch is the home prior');

  // The ACP store disappears while the catalog stays readable: the fresh row
  // derives the antigravity-cli fallback, and the held t3 must outrank it.
  fs.rmSync(acpPath, { force: true });
  assert.ok(await handle.tick('watch', { todayOnly: true, refreshWsl: true }), 'the refresh tick must succeed');
  await handle.whenIdle();
  assert.equal(updates.at(-1).today.sessions['antigravity:conv-a']?.sessionEntry, 't3',
    'the held launch attribution outranks the native fallback');
  const kept = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(kept.wslHomeAttribution?.[wslHome]?.['antigravity:conv-a'], 't3',
    'the held attribution stays the home prior');
});

// The per-home map keeps the entry but not the verified thread ids that
// conflicted, so a conflict pass must drop the held value behind the merge
// conflict: an unavailable refresh would otherwise restore both claims and
// the merge could not compare the identities again.
test('a verified cross-home WSL conflict does not return as t3', async (t) => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-cross-home-'));
  const homeA = path.join(host, 'home-a');
  const homeB = path.join(host, 'home-b');
  const stateA = homeCatalogStatePath(homeA);
  const stateB = homeCatalogStatePath(homeB);
  seedT3Catalog(stateA, [['thread-a', 'pa', 's1']]);
  seedT3Catalog(stateB, [['thread-b', 'pb', 's1']]);
  const shared = path.join(host, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(async () => {
    handle?.stop();
    await handle?.whenIdle();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(host, { recursive: true, force: true });
  });
  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 9 } };
    return period;
  };
  const updates = [];
  handle = startCollector({
    clients: 'codex',
    homeDir: path.join(host, 'device-home'),
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: true,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: windowsTokscale,
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }])),
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
      for (const home of [homeA, homeB]) {
        const periods = { today: wslRow(), month: wslRow(), allTime: wslRow() };
        options.decoratePeriods(periods, home);
        bundle.today = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.today, periods.today);
        bundle.month = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.month, periods.month);
        bundle.allTime = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.allTime, periods.allTime);
      }
      return { bundle, detected: ['codex'] };
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  assert.equal(updates[0].today.sessions['codex:s1']?.sessionEntry, undefined,
    'the verified cross-home conflict drops the entry from the merged bundle');
  const saved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(saved.wslHomeAttribution?.[homeA]?.['codex:s1'], undefined,
    'the conflicting claim does not stay in home A prior');
  assert.equal(saved.wslHomeAttribution?.[homeB]?.['codex:s1'], undefined,
    'the conflicting claim does not stay in home B prior');

  // Both catalogs become unreadable: an unavailable read resolves nothing,
  // and no held claim may return for either home.
  fs.rmSync(stateA, { force: true });
  fs.rmSync(stateB, { force: true });
  assert.ok(await handle.tick('watch', { todayOnly: true, refreshWsl: true }), 'the refresh tick must succeed');
  await handle.whenIdle();
  assert.equal(updates.at(-1).today.sessions['codex:s1']?.sessionEntry, undefined,
    'an unavailable read does not resolve the verified conflict');
});

// A scan that omits a previously attributed session is not evidence that its
// launch is gone: the home map is seeded from its prior entries and only a
// verified revocation removes one, so the session can return under an
// unavailable catalog without publishing Unknown over the confirmed entry.
test('a WSL scan that omits a session keeps its held attribution', async (t) => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-omit-'));
  const wslHome = path.join(host, 'wsl-home');
  const statePath = homeCatalogStatePath(wslHome);
  seedT3Catalog(statePath, [['app-thread', 'p1', 's1']]);
  const shared = path.join(host, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(async () => {
    handle?.stop();
    await handle?.whenIdle();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(host, { recursive: true, force: true });
  });
  let serveSession = true;
  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = serveSession ? 9 : 0;
    period.clients = serveSession ? { codex: 9 } : {};
    if (serveSession) {
      period.sessions = { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 9 } };
    }
    return period;
  };
  const updates = [];
  handle = startCollector({
    clients: 'codex',
    homeDir: path.join(host, 'device-home'),
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: true,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: windowsTokscale,
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }])),
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: wslRow(), month: wslRow(), allTime: wslRow() };
      options.decoratePeriods(bundle, wslHome);
      return { bundle, detected: ['codex'] };
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  assert.equal(updates[0].today.sessions['codex:s1']?.sessionEntry, 't3',
    'the first scan confirms the launch');
  const saved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(saved.wslHomeAttribution?.[wslHome]?.['codex:s1'], 't3',
    'the confirmed launch is the home prior');

  // The next scan omits the session entirely; the held attribution survives
  // the omission. The omission itself must take effect in the publication: a
  // stale bundle reused here would keep both the row and the saved map.
  const updatesBeforeOmission = updates.length;
  serveSession = false;
  assert.ok(await handle.tick('watch', { todayOnly: true, refreshWsl: true }), 'the omitting tick must succeed');
  await handle.whenIdle();
  assert.equal(updates.length, updatesBeforeOmission + 1, 'the omission tick publishes a fresh update');
  assert.equal(updates.at(-1).today.sessions['codex:s1'], undefined,
    'the omission took effect: the published update has no WSL row for the session');
  const kept = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(kept.wslHomeAttribution?.[wslHome]?.['codex:s1'], 't3',
    'the omitting scan does not erase the held attribution');

  // The session returns while the catalog is unavailable: the held
  // attribution restores instead of publishing Unknown.
  serveSession = true;
  fs.rmSync(statePath, { force: true });
  assert.ok(await handle.tick('watch', { todayOnly: true, refreshWsl: true }), 'the returning tick must succeed');
  await handle.whenIdle();
  assert.equal(updates.at(-1).today.sessions['codex:s1']?.sessionEntry, 't3',
    'the held attribution restores when the session returns');
});


// A third home merging onto the rebuilt intermediate row must not resurrect
// the label a two-home conflict dropped: the fold's sequential merges lose
// the object-local conflict marker, so the recorded keys scrub the merged
// rows and every home's held claim for the key.
test('a third WSL home cannot resurrect a conflicted entry', async (t) => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-third-home-'));
  const homeA = path.join(host, 'home-a');
  const homeB = path.join(host, 'home-b');
  const homeC = path.join(host, 'home-c');
  seedT3Catalog(homeCatalogStatePath(homeA), [['thread-a', 'pa', 's1']]);
  seedT3Catalog(homeCatalogStatePath(homeB), [['thread-b', 'pb', 's1']]);
  seedT3Catalog(homeCatalogStatePath(homeC), [['thread-c', 'pc', 's1']]);
  const shared = path.join(host, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(async () => {
    handle?.stop();
    await handle?.whenIdle();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(host, { recursive: true, force: true });
  });
  const wslRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 9 } };
    return period;
  };
  const updates = [];
  handle = startCollector({
    clients: 'codex',
    homeDir: path.join(host, 'device-home'),
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: true,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: windowsTokscale,
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }])),
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
      for (const home of [homeA, homeB, homeC]) {
        const periods = { today: wslRow(), month: wslRow(), allTime: wslRow() };
        options.decoratePeriods(periods, home);
        bundle.today = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.today, periods.today);
        bundle.month = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.month, periods.month);
        bundle.allTime = mergePeriodsRecordingConflicts(options.conflictKeys, bundle.allTime, periods.allTime);
      }
      return { bundle, detected: ['codex'] };
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  assert.equal(updates[0].today.sessions['codex:s1']?.sessionEntry, undefined,
    'the third claim does not resurrect the label the conflict dropped');
  const saved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.ok(saved.wslEntryConflicts?.includes('codex:s1'),
    'the verified conflict is persisted');
  for (const home of [homeA, homeB, homeC]) {
    assert.equal(saved.wslHomeAttribution?.[home]?.['codex:s1'], undefined,
      'no home keeps a held claim for the conflicted key');
  }
});

// A host row can contradict the WSL fold's surviving identity even when the
// homes agree. The conflict must outlive unavailable reads: neither source
// may republish its claim until a conclusive read re-establishes one
// identity, and a later verified read resolves the conflict for good.
test('a host-versus-WSL conflict stays withheld until a conclusive read resolves it', async (t) => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-host-conflict-'));
  const wslHome = path.join(host, 'wsl-home');
  const deviceHome = path.join(host, 'device-home');
  const hostCatalog = path.join(deviceHome, '.t3', 'userdata', 'statev2.sqlite');
  const wslCatalog = homeCatalogStatePath(wslHome);
  seedT3Catalog(hostCatalog, [['host-thread', 'hp', 's1']]);
  seedT3Catalog(wslCatalog, [['wsl-thread', 'wp', 's1']]);
  const shared = path.join(host, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(async () => {
    handle?.stop();
    await handle?.whenIdle();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(host, { recursive: true, force: true });
  });
  const usageRow = () => {
    const period = emptyPeriod();
    period.totalTokens = 9;
    period.clients = { codex: 9 };
    period.sessions = { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 9 } };
    return period;
  };
  const updates = [];
  handle = startCollector({
    clients: 'codex',
    homeDir: deviceHome,
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: true,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: async () => ({ entries: [{ client: 'codex', sessionId: 's1', model: 'm', input: 9 }] }),
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, { entries: [{ client: 'codex', sessionId: 's1', model: 'm', input: 9 }] }])),
    probeWslState: () => 'ok',
    collectWslUsage: async (options) => {
      const bundle = { today: usageRow(), month: usageRow(), allTime: usageRow() };
      options.decoratePeriods(bundle, wslHome);
      return { bundle, detected: ['codex'] };
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  assert.equal(updates[0].today.sessions['codex:s1']?.sessionEntry, undefined,
    'the host and WSL identities conflict, so the entry stays withheld');
  const saved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.ok(saved.wslEntryConflicts?.includes('codex:s1'),
    'the host-versus-WSL conflict is persisted');

  // Both catalogs become unavailable: restores stay blocked, so neither
  // claim republishes its label without new evidence.
  fs.rmSync(hostCatalog, { force: true });
  fs.rmSync(wslCatalog, { force: true });
  assert.ok(await handle.tick('watch', { todayOnly: true, refreshWsl: true }), 'the unavailable tick must succeed');
  await handle.whenIdle();
  assert.equal(updates.at(-1).today.sessions['codex:s1']?.sessionEntry, undefined,
    'an unavailable read resolves nothing and restores no claim');

  // The host catalog becomes readable again: its conclusive read
  // re-establishes one verified identity, and the conflict resolves.
  fs.rmSync(path.dirname(hostCatalog), { recursive: true, force: true });
  seedT3Catalog(hostCatalog, [['host-thread', 'hp', 's1']]);
  assert.ok(await handle.tick('watch', { todayOnly: true, refreshWsl: true }), 'the resolving tick must succeed');
  await handle.whenIdle();
  assert.equal(updates.at(-1).today.sessions['codex:s1']?.sessionEntry, 't3',
    'the conclusive host read resolves the conflict');
  const resolved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(resolved.wslEntryConflicts?.includes('codex:s1') ?? false, false,
    'the resolved conflict leaves the persistent set');
});
