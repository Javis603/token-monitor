'use strict';

// A full tick asks tokscale for Today, Month and All Time in one windowed scan
// (`--window NAME:SINCE:UNTIL`, vendored fork) instead of three serial scans
// that each pay the same full load. Binaries without the flag keep the serial
// scans, and that answer is remembered per binary.

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');

const collectorPath = require.resolve('../../src/shared/collector');

function freshCollector() {
  delete require.cache[collectorPath];
  return require(collectorPath);
}

const WINDOW_FLAGS = [
  '--window', 'today:2026-11-24:2026-11-24',
  '--window', 'month:2026-11-01:2026-11-24',
  '--window', 'allTime:2024-01-01:'
];

function report(input) {
  return {
    groupBy: 'client,session,model',
    entries: [{ client: 'claude', sessionId: `s-${input}`, model: 'claude-sonnet-4-5', input, output: 0, cost: 0 }]
  };
}

const WINDOWED = {
  schemaVersion: 1,
  windows: { today: report(1), month: report(20), allTime: report(300) }
};

function baseOptions(extra = {}) {
  return {
    clients: 'claude',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'windowed-scan-test',
    agentVersion: 'test',
    limitsEnabled: false,
    historyEnabled: false,
    // Build a local test instant using the timezone in effect for this call.
    now: new Date(2026, 10, 24, 12, 0, 0),
    collectWslUsage: async () => ({ bundle: { today: {}, month: {}, allTime: {} }, detected: [] }),
    ...extra
  };
}

function assertPeriods(result) {
  assert.equal(result.today.totalTokens, 1);
  assert.equal(result.month.totalTokens, 20);
  assert.equal(result.allTime.totalTokens, 300);
}

function child({ code = 0, stdout = '', stderr = '' }) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { end: () => {} };
  proc.kill = () => {};
  setImmediate(() => {
    if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
    if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
    proc.emit('close', code);
  });
  return proc;
}

// What a pre-`--window` build prints. clap's usage line names `--client`, which
// must not read as an unknown-client rejection.
const OLD_BINARY_REJECTION = "error: unexpected argument '--window' found\n\n"
  + 'Usage: tokscale --json --client <CLIENTS>\n\n'
  + "For more information, try '--help'.\n";

function serialReport(args) {
  if (args.includes('--today')) return report(1);
  if (args.includes('--month')) return report(20);
  return report(300);
}

async function withSpawn(handler, run) {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = (_bin, args) => {
    calls.push(args);
    return child(handler(args));
  };
  try {
    await run(calls, freshCollector());
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
}

const scanCalls = (calls) => calls.filter((args) => !args.includes('--help'));

test('a full tick reads every period from one windowed scan in the captured calendar', async () => {
  const requests = [];
  const { collectUsageOnce } = freshCollector();
  const result = await collectUsageOnce(baseOptions({
    runTokscaleWindows: async (input) => {
      requests.push(input);
      return WINDOWED.windows;
    },
    runTokscale: async () => assert.fail('the serial scans must not run')
  }));

  assertPeriods(result);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].windows, [
    { name: 'today', since: '2026-11-24', until: '2026-11-24' },
    { name: 'month', since: '2026-11-01', until: '2026-11-24' },
    { name: 'allTime', since: '2024-01-01', until: '' }
  ]);
  assert.equal(requests[0].clients, 'claude');
});

test('rolling hours use the existing full and targeted scans and replace each client partition', async () => {
  const { collectUsageOnce } = freshCollector();
  const now = new Date(2026, 10, 24, 12, 40, 25);
  const tokens = (input, reasoning = 0) => ({ input, output: 0, cache_read: 0, cache_write: 0, reasoning });
  const models = (input, reasoning, model, cost, messageCount, turnCount, unpriced = 0) => {
    const totals = { ...tokens(input, reasoning), cost, messageCount, turnCount };
    return { ...totals, models: { [model]: { ...totals, unpriced: tokens(unpriced) } } };
  };
  const calls = [];
  let captured;
  const cursor = { entries: [] };
  const options = baseOptions({
    now,
    clients: 'claude,codex,cursor',
    cursorSnapshot: { today: cursor, month: cursor, allTime: cursor },
    codexLocalUsageEnabled: false,
    nativeRangesEnabled: true,
    recentTokenUsageEnabled: true,
    onAnchorComputed: (value) => { captured = value; },
    runTokscaleWindows: async ({ windows, includeHourly, onHourly }) => {
      calls.push('windowed');
      assert.equal(includeHourly, true);
      onHourly({
        '2026-11-23 13:00': { claude: tokens(10) },
        '2026-11-24 12:00': { claude: models(20, 1, 'claude-sonnet', 0.25, 3, 1), codex: models(30, 2, 'gpt-5.4', 0.5, 4, 2, 5) }
      });
      return {
        ...Object.fromEntries(windows.map(({ name }) => [name, { entries: [] }])),
        today: report(1),
        month: report(20),
        allTime: report(300)
      };
    },
    runTokscale: async ({ clients, flags, includeHourly }) => {
      calls.push(flags.join(' '));
      assert.equal(clients, 'claude');
      assert.equal(includeHourly, true);
      return { ...report(40), hourly: { '2026-11-24 12:00': { claude: models(40, 1, 'claude-opus', 1, 6, 2) } } };
    }
  });
  const full = await collectUsageOnce(options);
  const { bars } = full.localRecentTokenUsage;
  const { syncPayload } = require('../../src/shared/syncPayload');
  assert.equal(Object.hasOwn(syncPayload(full), 'localRecentTokenUsage'), false);
  assert.equal(bars.length, 24);
  assert.equal(bars[0].start, +new Date(2026, 10, 23, 13));
  assert.equal(bars[0].tokens, 10);
  assert.equal(bars[0].perClient.claude.tokens, 10);
  assert.equal(bars[0].perModel, null);
  assert.equal(bars[0].cost, null);
  assert.equal(bars[0].messageCount, null);
  assert.equal(bars[0].turnCount, null);
  assert.equal(bars.at(-1).end, +now);
  assert.equal(bars.at(-1).tokens, 52);
  assert.equal(bars.at(-1).cost, 0.75);
  assert.equal(bars.at(-1).unpricedTokens, 5);
  assert.equal(bars.at(-1).messageCount, 7);
  assert.equal(bars.at(-1).turnCount, 3);
  assert.deepEqual(bars.at(-1).tokenBreakdown, { input: 50, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 3 });
  assert.deepEqual(bars.at(-1).perModel['gpt-5.4'], {
    tokens: 32, cost: 0.5, unpricedTokens: 5, messageCount: 4, turnCount: 2,
    tokenBreakdown: { input: 30, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 2 }
  });
  assert.equal(bars[1].tokens, 0);
  assert.equal(bars[1].messageCount, 0);
  assert.equal(bars[1].turnCount, 0);
  const anchor = {
    dateKey: '2026-11-24',
    ...captured.windowsPeriods,
    todayPartitions: captured.todayPartitions,
    recentPast: captured.recentPast,
    recentToday: captured.recentToday,
    hourlyTiming: captured.hourlyTiming
  };
  const refresh = () => collectUsageOnce({ ...options, todayOnlyAnchor: anchor, targetClients: ['claude'] });
  const first = await refresh();
  const repeated = await refresh();
  assert.equal(first.localRecentTokenUsage.bars[0].tokens, 10);
  assert.equal(first.localRecentTokenUsage.bars.at(-1).tokens, 72);
  assert.equal(first.localRecentTokenUsage.bars.at(-1).cost, 1.5);
  assert.equal(first.localRecentTokenUsage.bars.at(-1).messageCount, 10);
  assert.equal(first.localRecentTokenUsage.bars.at(-1).turnCount, 4);
  assert.equal(first.localRecentTokenUsage.bars.at(-1).perClient.codex.messageCount, 4);
  assert.equal(first.localRecentTokenUsage.bars.at(-1).perClient.claude.messageCount, 6);
  assert.deepEqual(Object.keys(first.localRecentTokenUsage.bars.at(-1).perModel).sort(), ['claude-opus', 'gpt-5.4']);
  assert.deepEqual(repeated.localRecentTokenUsage, first.localRecentTokenUsage);
  const cursorOnly = await collectUsageOnce({ ...options, targetClients: ['cursor'], todayOnlyAnchor: anchor });
  assert.deepEqual(cursorOnly.localRecentTokenUsage.bars, bars);
  assert.equal(cursorOnly.localRecentTokenUsage.incomplete, true);
  assert.deepEqual(calls, ['windowed', '--today', '--today']);
});

test('hour rollover keeps unscanned client buckets unknown across targeted refreshes', async () => {
  const { collectUsageOnce } = freshCollector();
  let now = new Date(2026, 10, 24, 12, 59, 59);
  let captured;
  const calls = [];
  const options = baseOptions({
    now: () => now,
    clients: 'claude,codex',
    codexLocalUsageEnabled: false,
    recentTokenUsageEnabled: true,
    onAnchorComputed: value => { captured = value; },
    runTokscaleWindows: async ({ onHourly }) => {
      now = new Date(2026, 10, 24, 13, 0, 1);
      onHourly({});
      return WINDOWED.windows;
    },
    runTokscale: async ({ clients }) => {
      calls.push(clients);
      return { entries: [], hourly: {} };
    }
  });
  const result = await collectUsageOnce(options);
  const { bars, incomplete } = result.localRecentTokenUsage;
  assert.equal(bars[0].start, +new Date(2026, 10, 23, 14));
  assert.equal(bars[0].tokens, 0);
  assert.equal(bars.at(-1).tokens, null);
  assert.equal(bars.at(-1).end, +now);
  assert.equal(incomplete, true);
  const refresh = async clients => collectUsageOnce({
    ...options, targetClients: clients, todayOnlyAnchor: {
      dateKey: '2026-11-24',
      ...captured.windowsPeriods,
      todayPartitions: captured.todayPartitions,
      recentPast: captured.recentPast,
      recentToday: captured.recentToday,
      hourlyTiming: captured.hourlyTiming
    }
  });
  const claude = await refresh(['claude']);
  assert.equal(claude.localRecentTokenUsage.bars.at(-1).tokens, null);
  assert.equal(claude.localRecentTokenUsage.incomplete, true);
  const codex = await refresh(['codex']);
  assert.equal(codex.localRecentTokenUsage.bars.at(-1).tokens, 0);
  assert.equal(codex.localRecentTokenUsage.incomplete, false);
  assert.deepEqual(calls, ['claude', 'codex']);
});

test('local clock hours match Tokscale across daylight-saving transitions', () => {
  const { coverTodayHours, hourlyKey, recentTokenUsage } = require('../../src/shared/usage/recentTokenUsage');
  const chart = (counts, now) => recentTokenUsage(null, coverTodayHours(counts, hourlyKey(now)), now, false);
  const oldZone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const spring = chart({}, new Date('2026-03-08T16:00:00Z'));
    assert.equal(spring.bars.length, 23);
    assert.ok(spring.bars.every(bar => new Date(bar.start).getHours() !== 2 || new Date(bar.start).getDate() !== 8));
    const fall = chart({ claude: { '2026-11-01 01:00': 120 } }, new Date('2026-11-01T17:00:00Z'));
    assert.equal(fall.bars.length, 24);
    const repeated = fall.bars.filter(bar => bar.tokens === 120);
    assert.equal(repeated.length, 1);
    assert.equal(repeated[0].end - repeated[0].start, 2 * 3_600_000);
    process.env.TZ = 'Pacific/Chatham';
    const now = new Date('2026-09-26T14:05:00Z');
    const chatham = chart({ claude: { '2026-09-27 03:00': 123 } }, now);
    assert.equal(chatham.bars.at(-1).tokens, 123);
    assert.equal(chatham.bars.at(-1).start, Date.parse('2026-09-26T14:00:00Z'));
    assert.equal(chatham.bars.at(-1).end, +now);
  } finally {
    if (oldZone === undefined) delete process.env.TZ;
    else process.env.TZ = oldZone;
  }
});

test('a windowed result missing a window fails the tick instead of publishing the rest', async () => {
  // Absent, or present without the entries every report carries: neither may
  // publish as zero All Time usage.
  for (const allTime of [undefined, {}, []]) {
    const { collectUsageOnce } = freshCollector();
    await assert.rejects(collectUsageOnce(baseOptions({
      runTokscaleWindows: async () => ({ today: report(1), month: report(20), ...(allTime ? { allTime } : {}) }),
      runTokscale: async () => assert.fail('the serial scans must not run')
    })), /missing the allTime window/);
  }
});

test('a binary without windowed mode keeps the serial scans', async () => {
  const flags = [];
  const { collectUsageOnce } = freshCollector();
  const result = await collectUsageOnce(baseOptions({
    runTokscaleWindows: async () => null,
    runTokscale: async (input) => {
      flags.push(input.flags);
      return serialReport(input.flags);
    }
  }));

  assertPeriods(result);
  assert.deepEqual(flags, [['--today'], ['--month'], ['--since', '2024-01-01']]);
});

test('an All Time start that is not a calendar day keeps the serial scans', async () => {
  // `--window` rejects both; a plain `--since` compares them as strings.
  for (const allTimeSince of ['2024-01', '2026-02-30']) {
    const flags = [];
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce(baseOptions({
      allTimeSince,
      runTokscaleWindows: async () => assert.fail('the windowed scan needs calendar-day bounds'),
      runTokscale: async (input) => {
        flags.push(input.flags);
        return serialReport(input.flags);
      }
    }));
    assert.deepEqual(flags, [['--today'], ['--month'], ['--since', allTimeSince]], allTimeSince);
  }
});

test('the windowed binary is spawned once with the production grouping', () => withSpawn(
  () => ({ stdout: JSON.stringify(WINDOWED) }),
  async (calls, { collectUsageOnce }) => {
    assertPeriods(await collectUsageOnce(baseOptions()));
    const scans = scanCalls(calls);
    assert.equal(scans.length, 1);
    // Before `--client`, so an older binary reports the unknown flag rather
    // than a fork-only client it can only accept once the rest parses.
    const client = scans[0].indexOf('--client');
    assert.deepEqual(scans[0].slice(client - WINDOW_FLAGS.length, client), WINDOW_FLAGS);
    assert.equal(scans[0][scans[0].indexOf('--group-by') + 1], 'client,workspace,session,model');
    assert.ok(!scans[0].includes('--today'));
  }
));

// clap reports the first argument it cannot parse. The pinned fork accepts a
// fork-only client such as qodercn only when the rest of the command line
// parses, so an unknown flag placed after `--client` surfaces as a bad client.
function olderBinary(args) {
  const window = args.indexOf('--window');
  if (window < 0) return { stdout: JSON.stringify(serialReport(args)) };
  const client = args.indexOf('--client');
  if (client < window && args[client + 1].split(',').includes('qodercn')) {
    return { code: 2, stderr: "error: invalid value 'qodercn' for '--client <CLIENTS>'\n" };
  }
  return { code: 2, stderr: OLD_BINARY_REJECTION };
}

test('a binary that rejects --window falls back without a capability probe and is remembered', () => withSpawn(
  olderBinary,
  async (calls, { collectUsageOnce }) => {
    assertPeriods(await collectUsageOnce(baseOptions({ clients: 'claude,qodercn' })));
    assertPeriods(await collectUsageOnce(baseOptions({ clients: 'claude,qodercn' })));
    assert.ok(!calls.some((args) => args.includes('--help')), 'no --client capability probe');
    const windowed = calls.filter((args) => args.includes('--window'));
    assert.equal(windowed.length, 1, 'the rejection is cached per binary');
    assert.equal(scanCalls(calls).length, 1 + 3 + 3);
  }
));

test('an older windowed binary keeps its reports after rejecting --include-hourly once', () => withSpawn(
  args => args.includes('--include-hourly')
    ? { code: 2, stderr: "error: unexpected argument '--include-hourly' found" }
    : { stdout: JSON.stringify(WINDOWED) },
  async (calls, { collectUsageOnce }) => {
    for (let tick = 0; tick < 2; tick++) {
      const result = await collectUsageOnce(baseOptions({ recentTokenUsageEnabled: true }));
      assertPeriods(result);
      assert.equal(result.localRecentTokenUsage, undefined);
    }
    assert.equal(calls.filter(args => args.includes('--include-hourly')).length, 1);
    assert.equal(scanCalls(calls).length, 3);
  }
));

test('a windowed report in another shape fails the tick', () => withSpawn(
  () => ({ stdout: JSON.stringify(report(1)) }),
  async (calls, { collectUsageOnce }) => {
    await assert.rejects(collectUsageOnce(baseOptions()), /unsupported shape/);
    assert.equal(scanCalls(calls).length, 1);
  }
));

test('exact last 24 hours shares the calendar scan and advances every tracked client on watch ticks', async () => {
  const { collectUsageOnce } = freshCollector();
  const calls = [];
  let now = new Date(2026, 10, 24, 0, 37, 19, 510);
  let captured;
  const options = baseOptions({
    now: () => now,
    clients: 'claude,codex',
    codexLocalUsageEnabled: false,
    rolling24hActive: true,
    onAnchorComputed: (value) => { captured = value; },
    runTokscale: async () => assert.fail('rolling and Today must share the scan'),
    runTokscaleWindows: async ({ clients, windows }) => {
      calls.push({ clients, windows });
      const start = +now - 86_400_000;
      assert.deepEqual(windows.find(({ name }) => name === 'last24h'), {
        name: 'last24h', since: `@${start}`, until: `@${+now}`
      });
      const input = calls.length === 1 ? 30 : 12;
      return {
        ...WINDOWED.windows,
        last24h: {
          entries: [{ client: 'claude', sessionId: 'timed', model: 'claude-sonnet-4-5', input, cost: 0.125 }],
          timedActivity: { hourlyTokens: { [start]: { claude: { input, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 } } }, activeTimeMs: 10_000, incomplete: false }
        }
      };
    }
  });
  const first = await collectUsageOnce(options);
  assertPeriods(first);
  assert.equal(first.localRollingUsage.period.totalTokens, 30);
  assert.equal(first.localRollingUsage.period.sessions['claude:timed'].costUsd, 0.125);
  assert.equal(first.localRollingUsage.activeTimeMs, 10_000);
  assert.equal(first.localRollingUsage.hourlyTokens[first.localRollingUsage.start], 30);
  assert.equal(first.localRollingUsage.end - first.localRollingUsage.start, 86_400_000);
  assert.equal(Object.hasOwn(require('../../src/shared/syncPayload').syncPayload(first), 'localRollingUsage'), false);
  const anchor = {
    dateKey: '2026-11-24', ...captured.windowsPeriods, todayPartitions: captured.todayPartitions
  };
  now = new Date(+now + 30_000);
  const next = await collectUsageOnce({ ...options, todayOnlyAnchor: anchor, targetClients: ['claude'] });
  assertPeriods(next);
  assert.equal(next.localRollingUsage.period.totalTokens, 12);
  assert.equal(next.localRollingUsage.end, +now);
  assert.deepEqual(calls.map(({ clients }) => clients), ['claude,codex', 'claude,codex']);
  assert.deepEqual(calls[1].windows.map(({ name }) => name).sort(), ['last24h', 'today']);
});

test('a busy Cursor account does not block 24H and Copilot reasoning matches the headline', async () => {
  const { collectUsageOnce } = freshCollector();
  const { withCursorLifecycle } = require('../../src/shared/providers/cursor/lifecycle');
  let release;
  const held = withCursorLifecycle(() => new Promise(resolve => { release = resolve; }));
  try {
    const options = baseOptions({
      clients: 'copilot,cursor',
      cursorSnapshot: WINDOWED.windows,
      rolling24hActive: true,
      runTokscaleWindows: async ({ clients }) => {
        assert.equal(clients, 'copilot');
        return {
          ...WINDOWED.windows,
          last24h: {
            entries: [{ client: 'copilot', sessionId: 'timed', model: 'gpt-5.4', input: 100, output: 60, reasoning: 20 }],
            timedActivity: {
              hourlyTokens: { [+baseOptions().now - 86_400_000]: {
                copilot: { input: 100, output: 60, cache_read: 0, cache_write: 0, reasoning: 20 }
              } },
              activeTimeMs: 0
            }
          }
        };
      }
    });
    const result = await collectUsageOnce(options);
    assert.equal(result.localRollingUsage.incomplete, true);
    assert.equal(result.localRollingUsage.period.totalTokens, 160);
    assert.equal(result.localRollingUsage.hourlyTokens[result.localRollingUsage.start], 160);
  } finally {
    release();
    await held;
  }
});

test('rolling scans only read the Cursor cache when its account lane is idle', async () => {
  const { collectUsageOnce } = freshCollector();
  const options = baseOptions({
    clients: 'claude,cursor',
    rolling24hActive: true,
    cursorSnapshot: { today: { entries: [] }, month: { entries: [] }, allTime: { entries: [] } },
    runTokscaleWindows: async ({ clients, offline }) => {
      assert.equal(clients, 'claude,cursor');
      assert.equal(offline, true);
      return { ...WINDOWED.windows, last24h: { entries: [], timedActivity: { hourlyTokens: {}, activeTimeMs: 0 } } };
    }
  });
  const result = await collectUsageOnce(options);
  assertPeriods(result);
  assert.equal(result.localRollingUsage.incomplete, false);
});

test('a calendar-only scanner rejects the timestamp before scanning and keeps the calendar reports', async () => {
  let rejections = 0;
  await withSpawn((args) => {
    const timed = args.find(arg => arg.startsWith('last24h:'));
    if (timed) {
      rejections += 1;
      return { code: 1, stderr: "Error: --window 'last24h' bound must be YYYY-MM-DD or empty, got '@1'" };
    }
    assert.deepEqual(args.filter((arg, index) => arg === '--window' || args[index - 1] === '--window'), WINDOW_FLAGS);
    return { stdout: JSON.stringify(WINDOWED) };
  }, async (calls, { collectUsageOnce }) => {
    const options = baseOptions({ rolling24hActive: true });
    for (let i = 0; i < 2; i += 1) {
      const result = await collectUsageOnce(options);
      assertPeriods(result);
      assert.equal(result.localRollingUsage, null);
    }
    assert.equal(rejections, 1);
    assert.equal(calls.length, 3);
  });
});

test('a scanner that excludes every requested client leaves 24H unavailable', () => withSpawn(
  (args) => {
    if (args.includes('--help')) return { stdout: '--client [possible values: claude]' };
    const clients = args[args.indexOf('--client') + 1];
    if (clients.split(',').includes('qodercn')) {
      return { code: 2, stderr: "error: invalid value 'qodercn' for '--client <CLIENTS>'" };
    }
    return { stdout: JSON.stringify({ entries: [] }) };
  },
  async (calls, { collectUsageOnce }) => {
    const options = baseOptions({ clients: 'qodercn' });
    assert.equal((await collectUsageOnce(options)).today.totalTokens, 0);
    const callCount = calls.length;
    const rolling = await collectUsageOnce({ ...options, rolling24hActive: true });
    assert.equal(rolling.localRollingUsage, null);
    assert.equal(calls.length, callCount, 'the cached client filter skips the subprocess');

    const empty = await collectUsageOnce({ ...options, clients: '', rolling24hActive: true });
    assert.equal(empty.localRollingUsage.period.totalTokens, 0);
    assert.equal(empty.localRollingUsage.incomplete, false);
  }
));
