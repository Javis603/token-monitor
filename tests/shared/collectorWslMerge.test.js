'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { collectUsageOnce: collectUsage, localTodayKey, startCollector } = require('../../src/shared/collector');
const { emptyPeriod } = require('../../src/shared/usage');

// These cases exercise the optional WSL path; callers must opt in explicitly.
const collectUsageOnce = (options) => collectUsage({ wslScanEnabled: true, ...options });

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

function residentWsl(t, options) {
  const runtime = startCollector({
    clients: 'codex,gemini', platform: 'win32', allTimeSince: '2025-01-01', intervalMs: 3600000,
    wslScanEnabled: true, watchEnabled: false, historyEnabled: false, limitsEnabled: false,
    anchorPersistenceEnabled: false, sessionActivityPolling: false, projectsEnabled: false,
    probeWslState: () => 'ok', ...options
  });
  t.after(async () => { runtime.stop(); await runtime.whenIdle(); });
  return runtime;
}

test('slow WSL does not block native publication or Live deltas and merges once when ready', { timeout: 6000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const first = Promise.withResolvers();
  const merged = Promise.withResolvers();
  const summaries = [];
  let scans = 0, tokens = 10;
  const runtime = residentWsl(t, {
    runTokscale: async ({ flags }) => ({ entries: [{ client: 'codex', model: 'm', sessionId: 'local',
      input: tokens + (flags.includes('--today') ? 0 : flags.includes('--month') ? 100 : 200) }] }),
    collectWslUsage: async () => { scans++; started.resolve(); await gate.promise; return { bundle: bundleWith(9), detected: ['gemini'] }; },
    onUpdate: summary => {
      summaries.push(summary);
      first.resolve();
      if (summary.today.clients.gemini) merged.resolve();
    }
  });
  try {
    await started.promise;
    t.mock.timers.tick(1000);
    await first.promise;
    assert.equal(summaries[0].sessionUsageArchiveFullScan, false);
    assert.equal(summaries[0].today.totalTokens, 10, 'native usage reaches publication before WSL finishes');
    tokens = 17;
    await runtime.tick('watch:codex', { todayOnly: true, targetClients: ['codex'] });
    await runtime.tick('manual', { todayOnly: true, refreshWsl: true });
    const latest = summaries.at(-1);
    assert.deepEqual([latest.today.totalTokens, latest.month.totalTokens, latest.allTime.totalTokens], [17, 117, 217]);
    assert.equal(scans, 1);
  } finally {
    gate.resolve();
  }
  await merged.promise;
  await runtime.whenIdle();
  const final = summaries.at(-1);
  assert.deepEqual([final.today.totalTokens, final.month.totalTokens, final.allTime.totalTokens], [26, 126, 226]);
  assert.equal(final.wslStatus.state, 'active');
  assert.equal(final.sessionUsageArchiveFullScan, true);
  assert.equal(scans, 1);
  assert.equal(summaries.length, 4);
});

test('a slow refresh retains the same-day WSL bundle and cannot cross midnight', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const summaries = [];
  let now = new Date(2026, 11, 25, 12), scans = 0, oldSignal;
  const runtime = residentWsl(t, {
    now: () => now,
    runTokscale: async () => ({ entries: [] }),
    collectWslUsage: async ({ signal }) => {
      if (++scans === 2) {
        oldSignal = signal;
        started.resolve();
        await release.promise;
        return { bundle: bundleWith(99), detected: ['gemini'] };
      }
      return { bundle: bundleWith(scans === 1 ? 9 : 3), detected: ['gemini'] };
    },
    onUpdate: summary => summaries.push(summary)
  });
  try {
    await runtime.whenIdle();
    const manual = runtime.tick('manual', { todayOnly: true, refreshWsl: true });
    await started.promise;
    t.mock.timers.tick(1000);
    await manual;
    assert.equal(summaries.at(-1).today.totalTokens, 9);
    assert.equal(summaries.at(-1).wslStatus.state, 'active');
    now = new Date(2026, 11, 26, 12);
    const next = runtime.tick('watch:codex', { todayOnly: true });
    await new Promise(resolve => oldSignal.addEventListener('abort', resolve, { once: true }));
    assert.equal(scans, 2, 'replacement waits for the superseded scan to exit');
    release.resolve();
    await next;
    assert.deepEqual(summaries.map(summary => summary.today.totalTokens), [9, 9, 3]);
    assert.equal(scans, 3);
  } finally { release.resolve(); }
});

test('shutdown aborts and drains deferred WSL work without a late publication', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const summaries = [];
  const runtime = residentWsl(t, {
    runTokscale: async () => ({ entries: [] }),
    collectWslUsage: async ({ signal }) => {
      started.resolve(signal);
      await release.promise;
      return { bundle: bundleWith(9), detected: ['gemini'] };
    },
    onUpdate: summary => summaries.push(summary)
  });
  try {
    const signal = await started.promise;
    t.mock.timers.tick(1000);
    await runtime.whenIdle();
    runtime.stop();
    assert.ok(signal.aborted);
    let drained = false;
    const idle = runtime.whenIdle().then(() => { drained = true; });
    await new Promise(setImmediate);
    assert.equal(drained, false);
    release.resolve();
    await idle;
    assert.equal(summaries.length, 1);
  } finally { release.resolve(); }
});

test('awaited anchored WSL refresh survives the next watch tick', async t => {
  let scans = 0, latest;
  const runtime = residentWsl(t, {
    awaitWslScan: true,
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({
      bundle: bundleWith(++scans * 9), detected: scans === 1 ? [] : ['gemini']
    }),
    onUpdate: summary => { latest = summary; }
  });
  await runtime.whenIdle();
  assert.equal(latest.today.clients.gemini, 9);
  await runtime.tick('manual', { todayOnly: true, refreshWsl: true });
  assert.equal(latest.today.clients.gemini, 18);
  await runtime.tick('watch', { todayOnly: true });
  assert.equal(scans, 2);
  assert.equal(latest.today.clients.gemini, 18);
  assert.deepEqual(latest.wslStatus.detected, ['gemini']);
});

test('Smart interval retries a ready WSL result after a failed publication tick', { timeout: 6000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers(), gate = Promise.withResolvers(), failed = Promise.withResolvers();
  let failNext = false, scans = 0, latest;
  const runtime = residentWsl(t, {
    intervalMs: 5000, intervalRequiresActivity: true, watchTriggersCollection: false,
    runTokscale: async () => {
      if (failNext) {
        failNext = false;
        failed.resolve();
        throw new Error('transient native scan failure');
      }
      return windowsTokscale();
    },
    collectWslUsage: async () => {
      scans++;
      started.resolve();
      await gate.promise;
      return { bundle: bundleWith(9), detected: ['gemini'] };
    },
    onUpdate: summary => { latest = summary; }
  });
  await started.promise;
  t.mock.timers.tick(1000);
  await runtime.whenIdle();
  failNext = true;
  gate.resolve();
  await failed.promise;
  await runtime.whenIdle();
  assert.equal(latest.today.clients.gemini, undefined);
  t.mock.timers.tick(5000);
  await runtime.whenIdle();
  assert.equal(latest.today.clients.gemini, 9);
  assert.equal(scans, 1);
});

test('discarding a ready WSL tick preserves its result and full reconciliation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  let scans = 0, replacement, latest;
  const runtime = residentWsl(t, {
    runTokscale: windowsTokscale,
    collectWslUsage: async () => {
      scans++;
      started.resolve();
      await gate.promise;
      return { bundle: bundleWith(9), detected: ['gemini'] };
    },
    probeWslState: () => {
      replacement ||= runtime.setCodexDotsVisible(false);
      return 'ok';
    },
    onUpdate: summary => { latest = summary; }
  });
  await started.promise;
  t.mock.timers.tick(1000);
  await runtime.whenIdle();
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await runtime.whenIdle();
  assert.ok(replacement);
  await replacement;
  assert.equal(latest.today.clients.gemini, 9);
  assert.equal(latest.sessionUsageArchiveFullScan, true);
  assert.equal(scans, 1);
});

test('restart reconciles a pending WSL checkpoint once before resuming Today scans', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tm-wsl-restart-'));
  const original = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = dir;
  t.after(() => {
    if (original === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const options = { anchorPersistenceEnabled: true, runTokscale: windowsTokscale };
  const first = residentWsl(t, {
    ...options,
    collectWslUsage: ({ signal }) => new Promise((resolve, reject) => {
      started.resolve();
      signal.addEventListener('abort', () => reject(signal.reason));
    })
  });
  await started.promise;
  t.mock.timers.tick(1000);
  await first.whenIdle();
  first.stop();
  await first.whenIdle();
  const checkpoint = () => JSON.parse(fs.readFileSync(path.join(dir, 'collector-anchor.json'), 'utf8'));
  const pending = checkpoint();
  const failed = residentWsl(t, {
    ...options,
    collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
    onUpdate: () => { throw new Error('publication failed'); }
  });
  await failed.whenIdle();
  failed.stop();
  await failed.whenIdle();
  assert.equal(checkpoint().wslCoverageIncomplete, true);
  for (const full of [true, false]) {
    let latest;
    const runtime = residentWsl(t, {
      ...options,
      collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
      onUpdate: summary => { latest = summary; }
    });
    await runtime.whenIdle();
    runtime.stop();
    await runtime.whenIdle();
    assert.equal(latest.sessionUsageArchiveFullScan, full);
    assert.equal(latest.today.clients.gemini, 9);
    assert.ok(!checkpoint().wslCoverageIncomplete);
  }
  assert.equal(pending.wslCoverageIncomplete, true);
});

test('mergeWslPeriod deduplicates mirrored Codex and Antigravity sessions across host and WSL', async () => {
  const { extractUsageFromTokscale, mergeWslPeriod } = require('../../src/shared/usage');
  const sharedCodexId = 'rollout-2026-10-26T10-00-00-019b0000-0000-7000-8000-000000000001';
  const continuedCodexId = 'rollout-2026-10-26T11-00-00-019b0000-0000-7000-8000-000000000002';
  const hostLargerCodexId = 'rollout-2026-10-26T12-00-00-019b0000-0000-7000-8000-000000000003';
  const wslOnlyCodexId = 'rollout-2026-11-29T12-00-00-019b0000-0000-7000-8000-000000000004';
  const agyId = '11111111-1111-4111-8111-111111111111';

  const hostEntries = [
    { client: 'codex', sessionId: sharedCodexId, model: 'gpt-5', input: 300, output: 0, cost: 3, lastUsedAt: '2026-10-26T10:05:00Z' },
    { client: 'codex', sessionId: continuedCodexId, model: 'gpt-5', input: 100, output: 0, cost: 1, lastUsedAt: '2026-10-26T11:05:00Z' },
    { client: 'codex', sessionId: hostLargerCodexId, model: 'gpt-5', input: 250, output: 0, cost: 2.5, lastUsedAt: '2026-10-27T11:05:00Z' },
    { client: 'antigravity', sessionId: agyId, model: 'gemini-4-neon', input: 80, output: 0, cost: 0.8, lastUsedAt: '2026-11-01T10:00:00Z' }
  ];
  const wslEntries = [
    { client: 'codex', sessionId: sharedCodexId, model: 'gpt-5', input: 300, output: 0, cost: 3, lastUsedAt: '2026-10-26T10:05:00Z' },
    { client: 'codex', sessionId: continuedCodexId, model: 'gpt-5', input: 100, output: 0, cost: 1, lastUsedAt: '2026-10-26T11:05:00Z' },
    { client: 'codex', sessionId: continuedCodexId, model: 'gpt-6', input: 150, output: 0, cost: 1.5, lastUsedAt: '2026-11-29T10:00:00Z' },
    { client: 'codex', sessionId: hostLargerCodexId, model: 'gpt-5', input: 120, output: 0, cost: 1.2, lastUsedAt: '2026-10-26T12:05:00Z' },
    { client: 'codex', sessionId: wslOnlyCodexId, model: 'gpt-6', input: 50, output: 0, cost: 0.5, lastUsedAt: '2026-11-29T12:05:00Z' },
    { client: 'antigravity', sessionId: agyId, model: 'gemini-4-neon', input: 120, output: 0, cost: 1.2, lastUsedAt: '2026-11-02T10:00:00Z' },
    { client: 'codebuddy', sessionId: 'cb-1', model: 'glm-5', input: 40, output: 0, cost: 0.4, lastUsedAt: '2026-11-29T13:00:00Z' }
  ];

  const hostPeriod = extractUsageFromTokscale({ groupBy: 'client,session,model', entries: hostEntries });
  const wslPeriod = extractUsageFromTokscale({ groupBy: 'client,session,model', entries: wslEntries });
  const hostTotalBefore = hostPeriod.totalTokens;
  const wslTotalBefore = wslPeriod.totalTokens;

  const merged = mergeWslPeriod(hostPeriod, wslPeriod);
  // Codex: 300 (shared) + 250 (WSL continued) + 250 (host larger) + 50 (WSL only) = 850
  // Antigravity: 80 (host authoritative)
  // CodeBuddy: 40 (WSL only)
  // Total: 850 + 80 + 40 = 970
  assert.equal(merged.totalTokens, 970);
  assert.deepEqual(merged.clients, { codex: 850, antigravity: 80, codebuddy: 40 });
  assert.equal(merged.costUsd, 9.7);
  assert.equal(merged.models['gpt-5'], 650);
  assert.equal(merged.models['gpt-6'], 200);
  assert.equal(merged.sessions[`codex:${sharedCodexId}`].totalTokens, 300);
  assert.equal(merged.sessions[`codex:${continuedCodexId}`].totalTokens, 250);
  assert.equal(merged.sessions[`codex:${continuedCodexId}`].lastUsedAt, '2026-11-29T10:00:00.000Z');
  assert.equal(merged.sessions[`codex:${hostLargerCodexId}`].totalTokens, 250);
  assert.equal(merged.sessions[`antigravity:${agyId}`].totalTokens, 80);
  // Caller inputs must stay unmutated for safe reuse across anchored ticks.
  assert.equal(hostPeriod.totalTokens, hostTotalBefore);
  assert.equal(wslPeriod.totalTokens, wslTotalBefore);

  // Full collectUsageOnce path applies deduplication and preserves raw anchor periods.
  let anchorCaptured = null;
  const summary = await collectUsageOnce({
    clients: 'codex,antigravity,codebuddy',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: async () => ({ entries: hostEntries }),
    collectWslUsage: async () => ({
      bundle: { today: wslPeriod, month: wslPeriod, allTime: wslPeriod },
      detected: ['codex', 'antigravity', 'codebuddy']
    }),
    onAnchorComputed: (x) => { anchorCaptured = x; }
  });
  assert.equal(summary.allTime.totalTokens, 970);
  assert.equal(summary.today.totalTokens, 970);
  assert.equal(anchorCaptured.windowsPeriods.allTime.totalTokens, hostTotalBefore);
  assert.equal(anchorCaptured.wslBundle.allTime.totalTokens, wslTotalBefore);
});
