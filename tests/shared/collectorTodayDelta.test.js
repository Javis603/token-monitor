'use strict';

// Watch-triggered ticks scan only --today and derive month/allTime exactly from
// the last full-scan anchor (issue #15 follow-up): one tokscale spawn per watch
// tick instead of three, with no loss of accuracy.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { installInProcessWatchHost } = require('../helpers/watchHost');

installInProcessWatchHost(test);

const collectorPath = require.resolve('../../src/shared/collector');

function freshCollector() {
  delete require.cache[collectorPath];
  return require(collectorPath);
}

function recordingSpawn(calls, tokens = 50, sessionMeta = {}) {
  return (_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    const report = {
      entries: [{
        client: 'claude',
        sessionId: 's1',
        model: 'claude-opus-4-8',
        input: tokens,
        output: 0,
        cost: tokens / 100,
        ...sessionMeta
      }]
    };
    // A full tick asks for every period in one `--window NAME:SINCE:UNTIL` scan.
    const windows = args.flatMap((arg, index) => (args[index - 1] === '--window' ? [arg.split(':')[0]] : []));
    const payload = windows.length
      ? { schemaVersion: 1, windows: Object.fromEntries(windows.map((name) => [name, report])) }
      : report;
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify(payload)));
      child.emit('close', 0);
    });
    return child;
  };
}

function waitForUpdates(updates, count) {
  if (updates.length >= count) return Promise.resolve();
  return new Promise((resolve) => {
    const interval = setInterval(() => {
      if (updates.length >= count) {
        clearInterval(interval);
        resolve();
      }
    }, 5);
  });
}

const baseOptions = {
  codexLocalUsageEnabled: false, // Synthetic scans must not import a real supplementary ledger.
  clients: 'claude',
  allTimeSince: '2024-01-01',
  commandTimeoutMs: 1000,
  deviceId: 'test-device',
  agentVersion: 'test',
  limitsEnabled: false
};

function clientPeriod(client, totalTokens) {
  const { emptyPeriod } = require('../../src/shared/usage');
  return {
    ...emptyPeriod(),
    totalTokens,
    clients: { [client]: totalTokens }
  };
}

function combinedPeriod(clientTokens) {
  const { emptyPeriod } = require('../../src/shared/usage');
  return {
    ...emptyPeriod(),
    totalTokens: Object.values(clientTokens).reduce((sum, value) => sum + value, 0),
    clients: { ...clientTokens }
  };
}

function tokscaleRows(clientTokens) {
  return {
    entries: Object.entries(clientTokens).map(([client, input]) => ({
      client,
      sessionId: `${client}-session`,
      model: `${client}-model`,
      input,
      output: 0,
      cost: 0
    }))
  };
}

test('collectUsageOnce with a valid anchor runs a single --today scan and derives the broader periods', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls, 50);
  try {
    const { collectUsageOnce, localTodayKey } = freshCollector();
    const { emptyPeriod } = require('../../src/shared/usage');
    const anchor = {
      dateKey: localTodayKey(),
      today: { ...emptyPeriod(), totalTokens: 30, clients: { claude: 30 } },
      month: { ...emptyPeriod(), totalTokens: 100, clients: { claude: 100 } },
      allTime: { ...emptyPeriod(), totalTokens: 1000, clients: { claude: 1000 } }
    };
    const summary = await collectUsageOnce({ ...baseOptions, todayOnlyAnchor: anchor });

    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('--today'));
    assert.equal(summary.today.totalTokens, 50);
    assert.equal(summary.month.totalTokens, 120);
    assert.equal(summary.allTime.totalTokens, 1020);
    assert.equal(summary.month.clients.claude, 120);
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('a watch tick matches a full scan when a model and provider are named throughput', async t => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const now = new Date(2026, 10, 15, 12);
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-delta-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const options = {
    ...baseOptions, now, homeDir, historyEnabled: false, projectsEnabled: false,
    sessionMetadataDeps: { sessionMetadataResolvers: new Map([['claude', () => new Map()]]) }
  };
  const report = n => ({ entries: [{
    client: 'claude', sessionId: 's1', model: 'throughput', provider: 'throughput',
    input: n * 4, output: n, cost: n / 4,
    performance: { timedTokens: n * 5, timedOutputTokens: n, totalDurationMs: n * 100 }
  }] });
  const full = (n, onAnchorComputed) => collectUsageOnce({
    ...options, onAnchorComputed,
    runTokscale: async () => assert.fail('expected a windowed scan'),
    runTokscaleWindows: async () => ({ today: report(n), month: report(n + 4), allTime: report(n + 8) })
  });

  let anchor;
  await full(3, ({ windowsPeriods, sessionIdentityVersion }) => {
    anchor = { dateKey: localTodayKey(now), sessionIdentityVersion, ...windowsPeriods };
  });
  const calls = [];
  const watch = await collectUsageOnce({
    ...options, todayOnlyAnchor: anchor,
    runTokscale: async ({ flags }) => { calls.push(flags); return report(5); }
  });
  const rescan = await full(5);
  assert.deepEqual(calls, [['--today']]);
  for (const [period, tokens] of [['today', 25], ['month', 45], ['allTime', 65]]) {
    assert.equal(watch[period].models.throughput, tokens, period);
    assert.deepEqual(watch[period], rescan[period], period);
  }
});

test('an anchored watch tick does not re-read session files that only appear in the derived periods', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls, 50, {
    startedAt: '2026-07-13T08:00:00.000Z',
    lastUsedAt: '2026-07-13T08:30:00.000Z'
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-home-'));
  const realOpen = fs.openSync;
  try {
    const dir = path.join(home, '.claude', 'projects', '-p');
    fs.mkdirSync(dir, { recursive: true });
    const s1File = path.join(dir, 's1.jsonl');
    const s2File = path.join(dir, 's2.jsonl');
    const line = (cwd, ts) => `${JSON.stringify({ cwd, timestamp: ts })}\n`;
    fs.writeFileSync(s1File, line('/work/one', '2026-07-13T10:00:00.000Z'));
    fs.writeFileSync(s2File, line('/work/two', '2026-07-13T09:00:00.000Z'));

    const { collectUsageOnce, localTodayKey } = freshCollector();
    const { emptyPeriod } = require('../../src/shared/usage');
    // s2 is only in the broader windows, already resolved at the last full scan.
    const withS2 = (totalTokens) => ({
      ...emptyPeriod(),
      totalTokens,
      clients: { claude: totalTokens },
      sessions: { 'claude:s2': { client: 'claude', sessionId: 's2', totalTokens, projectId: 'pid2', projectLabel: 'two' } }
    });
    const anchor = {
      dateKey: localTodayKey(),
      today: { ...emptyPeriod(), totalTokens: 30, clients: { claude: 30 } },
      month: withS2(100),
      allTime: withS2(1000)
    };

    let s1Opens = 0;
    let s2Opens = 0;
    fs.openSync = (target, ...rest) => {
      if (target === s1File) s1Opens += 1;
      if (target === s2File) s2Opens += 1;
      return realOpen(target, ...rest);
    };

    const summary = await collectUsageOnce({ ...baseOptions, homeDir: home, todayOnlyAnchor: anchor });

    assert.ok(s1Opens > 0, "today's own session must still be decorated on a watch tick");
    assert.equal(s2Opens, 0, 'a session only in the derived periods must not be re-read on a watch tick');
    assert.equal(summary.month.sessions['claude:s2'].projectLabel, 'two');
    const todayS1 = summary.today.sessions['claude:s1'];
    assert.ok(todayS1.projectId, "today's new session must be decorated");
    assert.equal(todayS1.projectLabel, 'one');
    assert.equal(todayS1.startedAt, '2026-07-13T08:00:00.000Z');
    assert.equal(todayS1.lastUsedAt, '2026-07-13T10:00:00.000Z');
    for (const period of [summary.month, summary.allTime]) {
      const derivedS1 = period.sessions['claude:s1'];
      assert.equal(derivedS1.projectId, todayS1.projectId);
      assert.equal(derivedS1.projectLabel, todayS1.projectLabel);
      assert.equal(derivedS1.startedAt, todayS1.startedAt);
      assert.equal(derivedS1.lastUsedAt, todayS1.lastUsedAt);
    }
  } finally {
    fs.openSync = realOpen;
    childProcess.spawn = originalSpawn;
    fs.rmSync(home, { recursive: true, force: true });
    delete require.cache[collectorPath];
  }
});

test('an all-client fallback refreshes fork-only partitions from the same tokscale scan', async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const calls = [];
  const anchorClients = { claude: 10, codex: 20, proma: 5 };
  const anchor = {
    dateKey: localTodayKey(),
    today: combinedPeriod(anchorClients),
    month: combinedPeriod(anchorClients),
    allTime: combinedPeriod(anchorClients),
    todayPartitions: {
      claude: clientPeriod('claude', 10),
      codex: clientPeriod('codex', 20),
      proma: clientPeriod('proma', 5)
    }
  };
  const runTokscale = async ({ clients }) => {
    calls.push(clients);
    if (clients === 'codex') return tokscaleRows({ claude: 99 });
    return tokscaleRows({ claude: 10, codex: 20, proma: 7 });
  };

  const summary = await collectUsageOnce({
    ...baseOptions,
    clients: 'claude,codex,proma',
    targetClients: ['codex'],
    todayOnlyAnchor: anchor,
    runTokscale,
    historyEnabled: false,
    projectsEnabled: false
  });

  assert.deepEqual(calls, ['codex', 'claude,codex,proma']);
  assert.equal(summary.today.totalTokens, 37);
  assert.equal(summary.today.clients.proma, 7);
  assert.equal(summary.month.clients.proma, 7);
  assert.equal(summary.allTime.clients.proma, 7);
});

for (const missingClientHasUsage of [false, true]) {
  test(`a missing previously empty target ${missingClientHasUsage ? 'with new usage still needs a full fallback' : 'is checked without scanning unrelated clients'}`, async () => {
    const { collectUsageOnce, localTodayKey } = freshCollector();
    const calls = [];
    const anchor = {
      dateKey: localTodayKey(),
      today: combinedPeriod({ codex: 20, proma: 5 }),
      month: combinedPeriod({ claude: 50, codex: 40, proma: 5 }),
      allTime: combinedPeriod({ claude: 100, codex: 80, proma: 10 }),
      todayPartitions: {
        claude: clientPeriod('claude', 0),
        codex: clientPeriod('codex', 20),
        proma: clientPeriod('proma', 5)
      }
    };
    const runTokscale = async ({ clients, flags }) => {
      assert.deepEqual(flags, ['--today']);
      calls.push(clients);
      if (clients === 'claude,codex') return tokscaleRows({ codex: missingClientHasUsage ? 37 : 30 });
      if (clients === 'claude') return tokscaleRows(missingClientHasUsage ? { claude: 7 } : {});
      return tokscaleRows(missingClientHasUsage ? { claude: 7, codex: 30, proma: 5 } : { codex: 30, proma: 5 });
    };

    const summary = await collectUsageOnce({
      ...baseOptions,
      clients: 'claude,codex,proma',
      targetClients: ['claude', 'codex'],
      todayOnlyAnchor: anchor,
      runTokscale,
      historyEnabled: false,
      projectsEnabled: false
    });

    const expectedCalls = ['claude,codex', 'claude'];
    if (missingClientHasUsage) expectedCalls.push('claude,codex,proma');
    const newClaudeTokens = missingClientHasUsage ? 7 : 0;
    assert.deepEqual(calls, expectedCalls);
    assert.deepEqual(summary.today.clients, missingClientHasUsage
      ? { claude: 7, codex: 30, proma: 5 }
      : { codex: 30, proma: 5 });
    assert.deepEqual(summary.month.clients, { claude: 50 + newClaudeTokens, codex: 50, proma: 5 });
    assert.deepEqual(summary.allTime.clients, { claude: 100 + newClaudeTokens, codex: 90, proma: 10 });
  });
}

test('a partial multi-target union falls back instead of trusting a polluted partition', async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const calls = [];
  const anchorClients = { claude: 10, codex: 20 };
  const anchor = {
    dateKey: localTodayKey(),
    today: combinedPeriod(anchorClients),
    month: combinedPeriod(anchorClients),
    allTime: combinedPeriod(anchorClients),
    todayPartitions: {
      claude: clientPeriod('claude', 10),
      codex: clientPeriod('codex', 20)
    }
  };
  const runTokscale = async ({ clients }) => {
    calls.push(clients);
    if (calls.length === 1) return tokscaleRows({ codex: 30 });
    return tokscaleRows({ claude: 10, codex: 20 });
  };

  const summary = await collectUsageOnce({
    ...baseOptions,
    clients: 'claude,codex',
    targetClients: ['claude', 'codex'],
    todayOnlyAnchor: anchor,
    runTokscale,
    historyEnabled: false,
    projectsEnabled: false
  });

  assert.deepEqual(calls, ['claude,codex', 'claude,codex']);
  assert.equal(summary.today.totalTokens, 30);
  assert.deepEqual(summary.today.clients, anchorClients);
  assert.deepEqual(summary.month.clients, anchorClients);
  assert.deepEqual(summary.allTime.clients, anchorClients);
});

test('an empty multi-target union falls back before clearing live partitions', async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const calls = [];
  const anchorClients = { claude: 10, codex: 20 };
  const anchor = {
    dateKey: localTodayKey(),
    today: combinedPeriod(anchorClients),
    month: combinedPeriod(anchorClients),
    allTime: combinedPeriod(anchorClients),
    todayPartitions: {
      claude: clientPeriod('claude', 10),
      codex: clientPeriod('codex', 20)
    }
  };
  const runTokscale = async ({ clients }) => {
    calls.push(clients);
    return calls.length === 1 ? tokscaleRows({}) : tokscaleRows(anchorClients);
  };

  const summary = await collectUsageOnce({
    ...baseOptions,
    clients: 'claude,codex',
    targetClients: ['claude', 'codex'],
    todayOnlyAnchor: anchor,
    runTokscale,
    historyEnabled: false,
    projectsEnabled: false
  });

  assert.deepEqual(calls, ['claude,codex', 'claude,codex']);
  assert.equal(summary.today.totalTokens, 30);
  assert.deepEqual(summary.today.clients, anchorClients);
  assert.deepEqual(summary.month.clients, anchorClients);
  assert.deepEqual(summary.allTime.clients, anchorClients);
});

test('an empty multi-target union and full snapshot clear genuinely deleted usage', async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const calls = [];
  const anchorClients = { claude: 10, codex: 20 };
  const anchor = {
    dateKey: localTodayKey(),
    today: combinedPeriod(anchorClients),
    month: combinedPeriod(anchorClients),
    allTime: combinedPeriod(anchorClients),
    todayPartitions: {
      claude: clientPeriod('claude', 10),
      codex: clientPeriod('codex', 20)
    }
  };
  const runTokscale = async ({ clients }) => {
    calls.push(clients);
    return tokscaleRows({});
  };

  const summary = await collectUsageOnce({
    ...baseOptions,
    clients: 'claude,codex',
    targetClients: ['claude', 'codex'],
    todayOnlyAnchor: anchor,
    runTokscale,
    historyEnabled: false,
    projectsEnabled: false
  });

  assert.deepEqual(calls, ['claude,codex', 'claude,codex']);
  assert.equal(summary.today.totalTokens, 0);
  assert.equal(summary.month.totalTokens, 0);
  assert.equal(summary.allTime.totalTokens, 0);
});

test('an unsafe unattributed union falls back without intermediate scans', async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const calls = [];
  const anchorClients = { claude: 10, codex: 20 };
  const anchor = {
    dateKey: localTodayKey(),
    today: combinedPeriod(anchorClients),
    month: combinedPeriod(anchorClients),
    allTime: combinedPeriod(anchorClients),
    todayPartitions: {
      claude: clientPeriod('claude', 10),
      codex: clientPeriod('codex', 20)
    }
  };
  const runTokscale = async ({ clients }) => {
    calls.push(clients);
    if (calls.length > 1) return tokscaleRows({ claude: 10, codex: 20 });
    const partial = tokscaleRows({ codex: 20 });
    partial.entries.push({ model: 'unknown-model', input: 99, output: 0, cost: 0 });
    return partial;
  };

  const summary = await collectUsageOnce({
    ...baseOptions,
    clients: 'claude,codex',
    targetClients: ['claude', 'codex'],
    todayOnlyAnchor: anchor,
    runTokscale,
    historyEnabled: false,
    projectsEnabled: false
  });

  assert.deepEqual(calls, ['claude,codex', 'claude,codex']);
  assert.equal(summary.today.totalTokens, 30);
  assert.deepEqual(summary.today.clients, anchorClients);
});

test('a multi-target full fallback still clears genuinely deleted usage', async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const calls = [];
  const anchorClients = { claude: 10, codex: 20 };
  const anchor = {
    dateKey: localTodayKey(),
    today: combinedPeriod(anchorClients),
    month: combinedPeriod(anchorClients),
    allTime: combinedPeriod(anchorClients),
    todayPartitions: {
      claude: clientPeriod('claude', 10),
      codex: clientPeriod('codex', 20)
    }
  };
  const runTokscale = async ({ clients }) => {
    calls.push(clients);
    return tokscaleRows({ codex: 20 });
  };

  const summary = await collectUsageOnce({
    ...baseOptions,
    clients: 'claude,codex',
    targetClients: ['claude', 'codex'],
    todayOnlyAnchor: anchor,
    runTokscale,
    historyEnabled: false,
    projectsEnabled: false
  });

  assert.deepEqual(calls, ['claude,codex', 'claude,codex']);
  assert.equal(summary.today.totalTokens, 20);
  assert.equal(summary.today.clients.claude || 0, 0);
  assert.equal(summary.month.clients.claude || 0, 0);
  assert.equal(summary.allTime.clients.claude || 0, 0);
});

test('collectUsageOnce ignores a stale anchor from a previous day and runs the full scan', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls, 50);
  try {
    const { collectUsageOnce } = freshCollector();
    const { emptyPeriod } = require('../../src/shared/usage');
    const anchor = { dateKey: '2020-01-01', today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
    await collectUsageOnce({ ...baseOptions, todayOnlyAnchor: anchor });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('--window'));
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('startCollector: watch ticks reuse the full-scan anchor, manual ticks rescan everything', async t => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  const liveCalls = [];
  const record = recordingSpawn(calls, 50);
  childProcess.spawn = (bin, args, options) => {
    if (options.env.TEST_LIVE_SCAN) liveCalls.push(args);
    return record(bin, args);
  };
  // Mark the command even on a CI host where the native policy is inactive.
  t.mock.method(require('../../src/shared/tokscaleProcess'), 'liveScanEnvironment',
    env => ({ ...env, TEST_LIVE_SCAN: '1' }));
  // Use an isolated shared data dir so the test doesn't pick up a real
  // collector-anchor.json left by the actual app (anchor persistence).
  const tmpShared = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-shared-'));
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmpShared;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    const handle = startCollector({
      ...baseOptions,
      intervalMs: 60 * 60 * 1000,
      watchEnabled: false,
      watchDebounceMs: 10,
      historyEnabled: false,
      pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });
    t.after(() => handle.stop());

    await waitForUpdates(updates, 1);
    const fullScans = calls.length;
    assert.equal(fullScans, 1);
    assert.ok(calls[0].includes('--window'));

    await handle.tick('watch:change:file.jsonl', { todayOnly: true });
    await waitForUpdates(updates, 2);
    assert.equal(calls.length, fullScans + 1);
    assert.ok(calls.at(-1).includes('--today'));
    // Same fake data both rounds: delta is zero, broader periods match the anchor.
    assert.equal(updates[1].summary.month.totalTokens, updates[0].summary.month.totalTokens);
    assert.equal(updates[1].summary.allTime.totalTokens, updates[0].summary.allTime.totalTokens);
    assert.equal(updates[1].summary.today.totalTokens, 50);

    await handle.tick('manual');
    await waitForUpdates(updates, 3);
    assert.equal(calls.length, fullScans + 1 + 1);
    assert.ok(calls.at(-1).includes('--window'));

    await handle.tick('watch:change:file.jsonl', { todayOnly: true, targetClients: ['claude'] });
    assert.ok(calls.at(-1).includes('--today'));
    assert.equal(liveCalls.length, 1);
    assert.equal(updates.at(-1).summary.today.totalTokens, 50);
    await handle.tick('interval', { todayOnly: true, targetClients: ['claude'] });
    await handle.tick('manual', { todayOnly: true, targetClients: ['claude'] });
    assert.equal(calls.length, 6);
    assert.deepEqual(liveCalls, [calls[3]], 'only the targeted watch tick uses the Live pool');

    handle.stop();
  } finally {
    childProcess.spawn = originalSpawn;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    fs.rmSync(tmpShared, { recursive: true, force: true });
    delete require.cache[collectorPath];
  }
});

test('anchored watch updates carry cache observations and cold clears into broader periods', async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const { emptyPeriod } = require('../../src/shared/usage');
  const observedAt = new Date().toISOString();
  const warm = { observedAt, ttlSeconds: 3600 };
  const makePeriod = () => ({ ...emptyPeriod(), totalTokens: 50, clients: { claude: 50 }, sessions: {
    'claude:s1': { client: 'claude', sessionId: 's1', totalTokens: 50, lastUsedAt: observedAt, promptCache: warm }
  } });
  for (const promptCache of [{ observedAt, ttlSeconds: 300 }, null, undefined]) {
    const anchor = { dateKey: localTodayKey(), today: makePeriod(), month: makePeriod(), allTime: makePeriod() };
    const summary = await collectUsageOnce({
      ...baseOptions, todayOnlyAnchor: anchor,
      runTokscale: async () => ({ entries: [{ client: 'claude', sessionId: 's1', model: 'claude-opus-4-8', input: 60, output: 0 }] }),
      sessionMetadataDeps: { sessionMetadataResolvers: new Map([['claude', () => new Map([['s1', { lastUsedAt: observedAt, ...(promptCache === undefined ? {} : { promptCache }) }]])]]) }
    });
    for (const name of ['today', 'month', 'allTime']) {
      const expected = promptCache === undefined && name !== 'today' ? warm : promptCache;
      assert.deepEqual(summary[name].sessions['claude:s1'].promptCache, expected, name);
    }
  }
});

for (const client of ['codex', 'claude']) test(`anchored watch updates replace and clear ${client} effort in all displayed periods`, async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const { emptyPeriod } = require('../../src/shared/usage');
  const observedAt = new Date().toISOString();
  const makePeriod = () => ({ ...emptyPeriod(), totalTokens: 50, clients: { [client]: 50 }, sessions: {
    [`${client}:s1`]: { client, sessionId: 's1', totalTokens: 50, lastUsedAt: observedAt, reasoningEffort: 'high' }
  } });
  for (const reasoningEffort of ['low', null]) {
    const anchor = { dateKey: localTodayKey(), today: makePeriod(), month: makePeriod(), allTime: makePeriod() };
    const summary = await collectUsageOnce({
      ...baseOptions, clients: client, todayOnlyAnchor: anchor,
      runTokscale: async () => ({ entries: [{ client, sessionId: 's1', model: 'fixture', input: 60 }] }),
      sessionMetadataDeps: { sessionMetadataResolvers: new Map([[client, () => new Map([['s1', { lastUsedAt: observedAt, reasoningEffort }]])]]) }
    });
    for (const name of ['today', 'month', 'allTime']) {
      assert.equal(summary[name].sessions[`${client}:s1`].reasoningEffort, reasoningEffort, name);
    }
  }
});

for (const client of ['codex', 'claude']) test(`${client} anchored effort misses preserve only the same observation through archive capture`, async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const { emptyPeriod } = require('../../src/shared/usage');
  const { updateSessionUsageArchive, normalizeSessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
  const observedAt = new Date().toISOString();
  const newer = new Date(Date.parse(observedAt) + 1000).toISOString();
  const older = new Date(Date.parse(observedAt) - 1000).toISOString();
  const makePeriod = () => ({ ...emptyPeriod(), totalTokens: 50, clients: { [client]: 50 }, sessions: {
    [`${client}:s1`]: { client, sessionId: 's1', totalTokens: 50, lastUsedAt: observedAt, reasoningEffort: 'high' }
  } });
  const cases = [
    [observedAt, {}, 'high'], [observedAt, { reasoningEffort: null }, null],
    [observedAt, { reasoningEffort: 'low' }, 'low'], [newer, {}, null],
    [older, {}, 'high'], [older, { reasoningEffort: 'low' }, 'high']
  ];
  for (const rawTimestamp of [false, true]) for (const [lastUsedAt, fields, expected] of cases) {
    const anchor = { dateKey: localTodayKey(), today: makePeriod(), month: makePeriod(), allTime: makePeriod() };
    const saved = updateSessionUsageArchive(null, anchor, new Date(observedAt)).archive;
    const summary = await collectUsageOnce({
      ...baseOptions, clients: client, todayOnlyAnchor: anchor,
      runTokscale: async () => ({ entries: [{ client, sessionId: 's1', model: 'fixture', input: 50,
        ...(rawTimestamp ? { lastUsedAt } : {}) }] }),
      sessionMetadataDeps: { sessionMetadataResolvers: new Map([[client, () => new Map([['s1', { lastUsedAt, ...fields }]])]]) }
    });
    updateSessionUsageArchive(saved, summary, new Date(newer));
    const archive = normalizeSessionUsageArchive(saved);
    for (const name of ['month', 'allTime']) {
      assert.equal(summary[name].sessions[`${client}:s1`].reasoningEffort, expected, `${name}: ${lastUsedAt} ${JSON.stringify(fields)} raw=${rawTimestamp}`);
      assert.equal(archive.sessions[`${client}:s1`].periods[name].reasoningEffort, expected);
      assert.equal(summary[name].totalTokens, 50);
    }
  }
});

for (const client of ['codex', 'claude']) test(`${client} anchored latest-model misses preserve only the same observation through archive capture`, async () => {
  const { collectUsageOnce, localTodayKey } = freshCollector();
  const { emptyPeriod } = require('../../src/shared/usage');
  const { updateSessionUsageArchive, normalizeSessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
  const observedAt = new Date().toISOString();
  const newer = new Date(Date.parse(observedAt) + 1000).toISOString();
  const older = new Date(Date.parse(observedAt) - 1000).toISOString();
  const makePeriod = () => ({ ...emptyPeriod(), totalTokens: 50, clients: { [client]: 50 }, sessions: {
    [`${client}:s1`]: { client, sessionId: 's1', totalTokens: 50, lastUsedAt: observedAt, latestModel: 'older' }
  } });
  const cases = [
    [observedAt, {}, 'older'], [observedAt, { latestModel: null }, null],
    [observedAt, { latestModel: 'newer' }, 'newer'], [newer, {}, null],
    [older, {}, 'older'], [older, { latestModel: 'newer' }, 'older']
  ];
  for (const rawTimestamp of [false, true]) for (const [lastUsedAt, fields, expected] of cases) {
    const anchor = { dateKey: localTodayKey(), today: makePeriod(), month: makePeriod(), allTime: makePeriod() };
    const saved = updateSessionUsageArchive(null, anchor, new Date(observedAt)).archive;
    const summary = await collectUsageOnce({
      ...baseOptions, clients: client, todayOnlyAnchor: anchor,
      runTokscale: async () => ({ entries: [{ client, sessionId: 's1', model: 'fixture', input: 50,
        ...(rawTimestamp ? { lastUsedAt } : {}) }] }),
      sessionMetadataDeps: { sessionMetadataResolvers: new Map([[client, () => new Map([['s1', { lastUsedAt, ...fields }]])]]) }
    });
    updateSessionUsageArchive(saved, summary, new Date(newer));
    const archive = normalizeSessionUsageArchive(saved);
    for (const name of ['month', 'allTime']) {
      assert.equal(summary[name].sessions[`${client}:s1`].latestModel, expected, `${name}: ${lastUsedAt} ${JSON.stringify(fields)} raw=${rawTimestamp}`);
      assert.equal(archive.sessions[`${client}:s1`].periods[name].latestModel, expected);
      assert.equal(summary[name].totalTokens, 50);
    }
  }
});

test('additive Orca agy-sessions slot preserves anchor and routes to targeted antigravity today scan', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-orca-additive-'));
  const slot1 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-1', 'conversations');
  const slot2 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-2', 'conversations');
  fs.mkdirSync(slot1, { recursive: true });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls, 50);

  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmpHome;
  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      ...baseOptions,
      clients: 'claude,antigravity',
      homeDir: tmpHome,
      env: {},
      intervalMs: 60 * 60 * 1000,
      watchEnabled: false,
      watchDebounceMs: 10,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });
    t.after(() => handle.stop());

    await waitForUpdates(updates, 1);
    const fullCallsBefore = calls.filter((args) => args.includes('--window')).length;
    assert.equal(fullCallsBefore, 1, 'initial tick runs one full windowed scan');

    // Adding a brand-new Orca slot must preserve the anchor and only add
    // antigravity to the targeted --today scan.
    fs.mkdirSync(slot2, { recursive: true });
    await handle.tick('watch:change:claude.jsonl', { todayOnly: true, targetClients: ['claude'] });
    await waitForUpdates(updates, 2);
    assert.equal(
      calls.filter((args) => args.includes('--window')).length,
      fullCallsBefore,
      'additive Orca slot must not trigger a full multi-window rescan'
    );
    const targetedArgs = calls.at(-1);
    assert.ok(targetedArgs.includes('--today'), 'additive Orca slot stays on targeted --today scan');
    assert.ok(
      targetedArgs.some((arg) => arg.includes('antigravity')),
      'additive Orca slot includes antigravity in the targeted today scan'
    );

    // Removing an existing Orca slot is non-additive and must invalidate the anchor.
    fs.rmSync(slot2, { recursive: true, force: true });
    await handle.tick('watch:change:claude.jsonl', { todayOnly: true, targetClients: ['claude'] });
    await waitForUpdates(updates, 3);
    assert.equal(
      calls.filter((args) => args.includes('--window')).length,
      fullCallsBefore + 1,
      'removing an Orca slot must invalidate the anchor and run a full scan'
    );
  } finally {
    if (handle) handle.stop();
    childProcess.spawn = originalSpawn;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    delete require.cache[collectorPath];
  }
});

test('late Orca additions stay pending until a covering Today scan succeeds', async () => {
  const tmpHome = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-orca-late-'));
  const slot1 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-1', 'conversations');
  const slot2 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-2', 'conversations');
  fs.mkdirSync(slot1, { recursive: true });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let lateAdditionCreated = false;
  let failFirstAntigravityScan = true;
  let antigravityTodayScans = 0;
  childProcess.spawn = (_bin, args) => {
    calls.push(args);
    const targetedAntigravity = args.includes('--today') && args.some((arg) => arg.includes('antigravity'));
    if (!lateAdditionCreated && calls.length > 1) {
      fs.mkdirSync(slot2, { recursive: true });
      lateAdditionCreated = true;
    }
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    if (targetedAntigravity) antigravityTodayScans += 1;
    setImmediate(() => {
      if (targetedAntigravity && failFirstAntigravityScan) {
        failFirstAntigravityScan = false;
        child.stderr.emit('data', Buffer.from('transient scan failure'));
        child.emit('close', 1);
        return;
      }
      const report = { entries: [{
        client: targetedAntigravity ? 'antigravity' : 'claude',
        sessionId: targetedAntigravity ? 'agy-s1' : 's1',
        model: 'fixture', input: 1, output: 0, cost: 0
      }] };
      const windows = args.flatMap((arg, index) => (args[index - 1] === '--window' ? [arg.split(':')[0]] : []));
      const payload = windows.length
        ? { schemaVersion: 1, windows: Object.fromEntries(windows.map((name) => [name, report])) }
        : report;
      child.stdout.emit('data', Buffer.from(JSON.stringify(payload)));
      child.emit('close', 0);
    });
    return child;
  };

  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmpHome;
  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      ...baseOptions,
      clients: 'claude,antigravity',
      homeDir: tmpHome,
      env: {},
      intervalMs: 60 * 60 * 1000,
      watchEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} },
      onUpdate: (summary) => updates.push(summary)
    });

    await waitForUpdates(updates, 1);
    const firstResult = await handle.tick('watch:change:claude.jsonl', { todayOnly: true, targetClients: ['claude'] });
    assert.equal(firstResult, false, 'failed covering scan must not publish the stale tick');
    assert.equal(antigravityTodayScans, 1, 'late discovery must queue one targeted Antigravity scan');

    const retryResult = await handle.tick('watch:change:claude.jsonl', { todayOnly: true, targetClients: ['claude'] });
    assert.equal(retryResult, true, 'the next targeted tick must retry the pending Antigravity scan');
    assert.ok(antigravityTodayScans >= 2, 'pending source must be retried after the failed covering scan');
    assert.equal(updates.length, 2);
  } finally {
    if (handle) handle.stop();
    childProcess.spawn = originalSpawn;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    delete require.cache[collectorPath];
  }
});

test('mid-scan Orca slot replays original targets plus Antigravity and preserves combined additive revisions', async () => {
  const tmpHome = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-orca-replay-targets-'));
  const slot1 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-1', 'conversations');
  const slot2 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-2', 'conversations');
  const slot3 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-3', 'conversations');
  const slot4 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-4', 'conversations');
  const slot5 = path.join(tmpHome, 'Library', 'Application Support', 'orca', 'agy-sessions', 'slot-5', 'conversations');
  const allSlots = [slot1, slot2, slot3, slot4, slot5];
  fs.mkdirSync(slot1, { recursive: true });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  const antigravitySlotSnapshots = [];
  let claudeTokens = 1;
  let createSlot2OnNextClaudeScan = false;
  let createSlot3OnNextAntigravityScan = false;
  let createSlot5OnNextFullScan = false;
  let failNextPublish = false;
  childProcess.spawn = (_bin, args) => {
    calls.push(args);
    const todayScan = args.includes('--today');
    const hasClaude = !todayScan || args.some((arg) => arg.includes('claude'));
    const hasAntigravity = !todayScan || args.some((arg) => arg.includes('antigravity'));
    // Snapshot the slot directories present when the scan starts, before any
    // mid-scan filesystem addition occurs.
    const slotsAtSpawn = allSlots.filter((dir) => fs.existsSync(dir));
    if (hasAntigravity) antigravitySlotSnapshots.push(slotsAtSpawn);
    if (createSlot2OnNextClaudeScan && todayScan && hasClaude && !hasAntigravity) {
      createSlot2OnNextClaudeScan = false;
      fs.mkdirSync(slot2, { recursive: true });
    } else if (createSlot3OnNextAntigravityScan && todayScan && hasAntigravity) {
      createSlot3OnNextAntigravityScan = false;
      fs.mkdirSync(slot3, { recursive: true });
    } else if (createSlot5OnNextFullScan && !todayScan) {
      createSlot5OnNextFullScan = false;
      fs.mkdirSync(slot5, { recursive: true });
    }
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      const entries = [];
      if (hasClaude) {
        entries.push({ client: 'claude', sessionId: 's1', model: 'fixture', input: claudeTokens, output: 0, cost: 0 });
      }
      if (hasAntigravity) {
        entries.push({ client: 'antigravity', sessionId: 'agy-s1', model: 'fixture', input: slotsAtSpawn.length * 10, output: 0, cost: 0 });
      }
      const report = { entries };
      const windows = args.flatMap((arg, index) => (args[index - 1] === '--window' ? [arg.split(':')[0]] : []));
      const payload = windows.length
        ? { schemaVersion: 1, windows: Object.fromEntries(windows.map((name) => [name, report])) }
        : report;
      child.stdout.emit('data', Buffer.from(JSON.stringify(payload)));
      child.emit('close', 0);
    });
    return child;
  };

  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmpHome;
  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      ...baseOptions,
      clients: 'claude,antigravity',
      homeDir: tmpHome,
      env: {},
      intervalMs: 60 * 60 * 1000,
      watchEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} },
      onUpdate: (summary) => {
        if (failNextPublish) {
          failNextPublish = false;
          throw new Error('transient publish failure');
        }
        updates.push(summary);
      }
    });

    await waitForUpdates(updates, 1);
    const fullCallsBefore = calls.filter((args) => args.includes('--window')).length;
    assert.equal(fullCallsBefore, 1);
    assert.equal(updates[0].today.clients.claude, 1);
    assert.equal(updates[0].today.clients.antigravity, 10);

    // 1. Mid-scan slot2 during a Claude-only refresh must replay BOTH claude and antigravity.
    claudeTokens = 2;
    createSlot2OnNextClaudeScan = true;
    const ok1 = await handle.tick('watch:change:claude.jsonl', { todayOnly: true, targetClients: ['claude'] });
    assert.equal(ok1, true);
    assert.equal(updates.length, 2);
    assert.equal(updates[1].today.clients.claude, 2, 'replay must preserve the initiating Claude refresh');
    assert.equal(updates[1].today.clients.antigravity, 20, 'replay must include the newly added Orca slot');
    assert.deepEqual(antigravitySlotSnapshots.at(-1), [slot1, slot2]);
    assert.equal(calls.filter((args) => args.includes('--window')).length, fullCallsBefore);

    // 2. Simultaneous pre-tick addition (slot4) + mid-scan slot3 during an Antigravity scan
    //    must replay with both slots, and a failed publication must not commit revision.
    failNextPublish = true;
    createSlot3OnNextAntigravityScan = true;
    fs.mkdirSync(slot4, { recursive: true });
    const failedPub = await handle.tick('watch:change:antigravity.db', { todayOnly: true, targetClients: ['antigravity'] });
    assert.equal(failedPub, false, 'failed publication must not report success or commit revision');
    assert.equal(updates.length, 2);
    assert.deepEqual(antigravitySlotSnapshots.at(-1), [slot1, slot2, slot3, slot4], 'replay scan must see both pre-tick and mid-scan slots');

    // Next tick sees the uncommitted additive slots and publishes them on targeted Today without a full scan.
    const ok2 = await handle.tick('watch:change:claude.jsonl', { todayOnly: true, targetClients: ['claude'] });
    assert.equal(ok2, true);
    assert.equal(updates.length, 3);
    assert.equal(updates[2].today.clients.antigravity, 40, 'reconciled tick must cover all added Orca slots');
    assert.deepEqual(antigravitySlotSnapshots.at(-1), [slot1, slot2, slot3, slot4]);
    assert.equal(
      calls.filter((args) => args.includes('--window')).length,
      fullCallsBefore,
      'pre-tick + mid-scan additive Orca slots must never desync revision and force a full scan'
    );

    // 3. A manual full scan (todayOnly: false) encountering a mid-scan Orca slot
    //    must replay as a full windowed scan rather than downgrading to Today-only.
    createSlot5OnNextFullScan = true;
    const okFull = await handle.tick('manual-full', { todayOnly: false, forceHistory: true });
    assert.equal(okFull, true);
    assert.equal(updates.length, 4);
    assert.equal(updates[3].today.clients.antigravity, 50);
    assert.deepEqual(antigravitySlotSnapshots.at(-1), [slot1, slot2, slot3, slot4, slot5]);
    assert.equal(
      calls.filter((args) => args.includes('--window')).length,
      fullCallsBefore + 2,
      'manual full scan with a mid-scan Orca slot must replay as a full windowed scan'
    );
  } finally {
    if (handle) handle.stop();
    childProcess.spawn = originalSpawn;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    delete require.cache[collectorPath];
  }
});
