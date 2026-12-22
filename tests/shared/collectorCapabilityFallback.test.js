'use strict';

// End-to-end coverage for the reactive tokscale --client capability fallback
// (src/shared/tokscaleCapabilities.js): a binary that supports every
// requested client must never pay for an extra --help spawn, and a binary
// that rejects an unsupported id (tokscale's real exit code 2 contract) must
// recover by probing once, then filtering proactively for the rest of the
// tick instead of failing and probing again on every scan.

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { referencedTerminationOptions } = require('../helpers/referencedTerminationTimers');
const { withoutWindowedScan } = require('../helpers/tokscaleWithoutWindows');

const collectorPath = require.resolve('../../src/shared/collector');

function freshCollector() {
  delete require.cache[collectorPath];
  return require(collectorPath);
}

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error('Timed out waiting for capability probe state');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function jsonChild(payload) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: () => {} };
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from(JSON.stringify(payload)));
    child.emit('close', 0);
  });
  return child;
}

function exitChild(code, stderr = '') {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: () => {} };
  child.kill = () => {};
  setImmediate(() => {
    if (stderr) child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', code);
  });
  return child;
}

// The capability probe also runs one empty scan of the fork-only ids, which
// never appear in --help (see forkOnlyClientsAccepted in collector.js).
function isForkOnlyProbe(args) {
  return args.includes('--home');
}

function helpChild(possibleValues) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: () => {} };
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from(`--client [possible values: ${possibleValues.join(', ')}]`));
    child.emit('close', 0);
  });
  return child;
}

test('a binary that supports every requested client never spawns a capability probe', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    return jsonChild({ entries: [] });
  });

  try {
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false
    });
    assert.equal(calls.length, 3, 'today/month/allTime — no extra --help spawn');
    assert.ok(calls.every((args) => !args.includes('--help')));
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('an unknown-client rejection probes once, retries, then filters proactively for later scans', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let helpProbes = 0;
  let forkOnlyProbes = 0;

  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    if (args.includes('--help')) {
      helpProbes += 1;
      return helpChild(['claude']);
    }
    if (isForkOnlyProbe(args)) forkOnlyProbes += 1;
    const clientIndex = args.indexOf('--client');
    const requested = args[clientIndex + 1];
    if (requested.split(',').includes('dsh')) {
      return exitChild(2, 'error: invalid value \'dsh\' for --client');
    }
    return jsonChild({ entries: [] });
  });

  try {
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce({
      clients: 'claude,dsh',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false
    });
    // today: fail(1) + help(2) + fork-only scan(3) + retry-success(4);
    // month/allTime: filtered up front, one spawn each — 6 total, one probe.
    assert.equal(helpProbes, 1, 'the binary is probed exactly once for its whole identity');
    assert.equal(forkOnlyProbes, 1, 'fork-only acceptance is probed once alongside --help');
    assert.equal(calls.length, 6);
    const clientArgsList = calls
      .filter((args) => !args.includes('--help') && !isForkOnlyProbe(args))
      .map((args) => args[args.indexOf('--client') + 1]);
    assert.equal(clientArgsList.filter((csv) => csv.includes('dsh')).length, 1, 'only the first scan ever asks for the unsupported id');
    // The first scan's own retry plus the two later scans (filtered proactively
    // once the identity's capability set is known) — three filtered spawns.
    assert.equal(clientArgsList.filter((csv) => csv === 'claude').length, 3);
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('an exit-2 failure unrelated to --client never triggers a probe', async () => {
  // clap's exit code 2 is a generic argument-parsing failure, not specific to
  // --client — e.g. a malformed --since date would exit the same way. Only a
  // failure whose stderr actually names --client should spend a probe.
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  let helpProbes = 0;

  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    if (args.includes('--help')) { helpProbes += 1; return jsonChild({}); }
    return exitChild(2, 'error: invalid value for --since');
  });

  try {
    const { collectUsageOnce } = freshCollector();
    await assert.rejects(
      collectUsageOnce({
        clients: 'claude',
        allTimeSince: '2024-01-01',
        commandTimeoutMs: 1000,
        deviceId: 'test-device',
        agentVersion: 'test',
        limitsEnabled: false
      }),
      /tokscale exited with code 2/
    );
    assert.equal(helpProbes, 0, 'an unrelated usage error must not spend a capability probe');
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('a probe that itself fails surfaces the original tokscale error, not a silent empty result', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;

  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    if (args.includes('--help')) return jsonChild({ not: 'a help payload' });
    return exitChild(2, 'error: invalid value \'dsh\' for --client');
  });

  try {
    const { collectUsageOnce } = freshCollector();
    await assert.rejects(
      collectUsageOnce({
        clients: 'claude,dsh',
        allTimeSince: '2024-01-01',
        commandTimeoutMs: 1000,
        deviceId: 'test-device',
        agentVersion: 'test',
        limitsEnabled: false
      }),
      /tokscale exited with code 2/
    );
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('an unparseable help probe preserves fork clients when the scan misidentifies one', async (t) => {
  const childProcess = require('node:child_process');
  const date = '2026-06-07';
  const scans = [];
  const entries = [
    { client: 'claude', modelId: 'opus', input: 10 },
    { client: 'qodercn', modelId: 'qoder', input: 100 }
  ];
  let helpProbes = 0;
  let forkProbes = 0;

  t.mock.method(childProcess, 'spawn', withoutWindowedScan((_bin, args) => {
    if (args.includes('--help')) {
      helpProbes += 1;
      return jsonChild({ not: 'a help payload' });
    }
    if (isForkOnlyProbe(args)) {
      forkProbes += 1;
      return jsonChild({ entries: [] });
    }
    const csv = args[args.indexOf('--client') + 1];
    scans.push(csv);
    const requested = csv.split(',');
    if (requested.includes('dsh')) {
      // The fork's second parse reports its own id when it appears before the
      // unsupported upstream id. Its enum values omit the fork-only ids.
      const named = requested.includes('qodercn') ? 'qodercn' : 'dsh';
      return exitChild(2, `error: invalid value '${named}' for '--client <CLIENTS>'\n  [possible values: claude, codex]`);
    }
    const accepted = entries.filter(({ client }) => requested.includes(client));
    if (args[0] === 'graph') {
      const clients = accepted.map(({ client, modelId, input }) => ({
        client, modelId, tokens: { input }
      }));
      return jsonChild({ contributions: [{ date, clients }] });
    }
    return jsonChild({ entries: accepted });
  }));
  t.after(() => { delete require.cache[collectorPath]; });

  const { collectUsageOnce, collectHistoryOnce } = freshCollector();
  const options = {
    clients: 'claude,qodercn,dsh',
    todayKey: date,
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'test-device',
    agentVersion: 'test',
    limitsEnabled: false
  };
  const usage = await collectUsageOnce(options);
  const history = await collectHistoryOnce(options);
  assert.deepEqual(
    [usage.today.totalTokens, usage.month.totalTokens, usage.allTime.totalTokens, history?.summary.totalTokens],
    [110, 110, 110, 110]
  );
  assert.equal(helpProbes, 1);
  assert.equal(forkProbes, 1);
  assert.deepEqual(scans, [
    'claude,qodercn,dsh',
    'claude,qodercn',
    'claude,qodercn',
    'claude,qodercn',
    'claude,qodercn'
  ]);
});

test('a timed-out capability probe waits through forced termination until close', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: () => {} };
  const signals = [];
  child.kill = (signal) => { signals.push(signal); return true; };
  childProcess.spawn = () => child;

  try {
    const { spawnTokscaleHelp } = freshCollector();
    const pending = spawnTokscaleHelp(
      { bin: 'tokscale', prefixArgs: [], env: {}, identity: 'test' },
      { timeoutMs: 1, terminationOptions: { graceMs: 1 } }
    );
    let settled = false;
    pending.catch(() => { settled = true; });

    await waitFor(() => signals.includes('SIGKILL'));
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(settled, false, 'probe remains in flight until physical close');
    child.stdout.emit('data', Buffer.alloc(1024 * 1024, 120));
    child.stderr.emit('data', Buffer.alloc(1024 * 1024, 121));
    child.emit('close', null, 'SIGKILL');

    await assert.rejects(pending, /capability probe timed out after 1ms/);
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('a capability probe cannot hold the process-wide resolver forever after SIGKILL', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: () => {} };
  const signals = [];
  const diagnostics = [];
  child.kill = (signal) => { signals.push(signal); return true; };
  childProcess.spawn = () => child;

  try {
    const { spawnTokscaleHelp } = freshCollector();
    const pending = spawnTokscaleHelp(
      { bin: 'tokscale', prefixArgs: [], env: {}, identity: 'unconfirmed-test' },
      {
        timeoutMs: 1,
        terminationOptions: referencedTerminationOptions({ graceMs: 1, closeGraceMs: 1 }),
        onTerminationUnconfirmed: (error) => diagnostics.push(error.code)
      }
    );

    await assert.rejects(pending, (error) => error.code === 'termination-unconfirmed');
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    assert.deepEqual(diagnostics, ['termination-unconfirmed']);

    child.emit('close', null, 'SIGKILL');
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('an old binary that rejects both the join and a client retries once per rejection, not once per pair', async () => {
  // A build old enough to lack the workspace join is also old enough to lack a
  // recently added client, so both rejections land in the same scan. Each one
  // is remembered on its own; the client retry must not re-offer a grouping
  // the same binary just rejected.
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];

  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    if (args.includes('--help')) return helpChild(['claude']);
    const groupBy = args[args.indexOf('--group-by') + 1];
    if (groupBy.includes('workspace')) {
      return exitChild(2, `Error: Invalid group-by value: '${groupBy}'.`);
    }
    const requested = args[args.indexOf('--client') + 1];
    if (requested.split(',').includes('dsh')) {
      return exitChild(2, 'error: invalid value \'dsh\' for --client');
    }
    return jsonChild({ entries: [] });
  });

  try {
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce({
      clients: 'claude,dsh',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false
    });

    const groupings = calls
      .filter((args) => !args.includes('--help') && !isForkOnlyProbe(args))
      .map((args) => args[args.indexOf('--group-by') + 1]);
    // today: joined(rejected) → plain(unknown client) → plain(retry, ok);
    // month/allTime: both rejections already known, one plain scan each.
    assert.deepEqual(groupings, [
      'client,workspace,session,model',
      'client,session,model',
      'client,session,model',
      'client,session,model',
      'client,session,model'
    ]);
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

async function collectWithFallback(clients, acceptsForkOnly, rejectedForkClients = ['catpaw', 'qodercn']) {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    if (args.includes('--help')) return helpChild(['claude', 'dsh']);
    const requested = args[args.indexOf('--client') + 1].split(',');
    if (!isForkOnlyProbe(args)) calls.push(requested.join(','));
    if (requested.includes('amp')) return exitChild(2, "error: invalid value 'amp' for --client");
    if (!acceptsForkOnly && requested.some((id) => rejectedForkClients.includes(id))) {
      const rejected = requested.find((id) => rejectedForkClients.includes(id));
      return exitChild(2, "error: invalid value '" + rejected + "' for --client");
    }
    return jsonChild({ entries: [] });
  });
  try {
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce({
      clients,
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false
    });
    return calls;
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
}

test('fork-only clients survive a capability fallback on the pinned fork', async () => {
  // They are absent from --help by design, so filtering by --help alone would
  // drop them for the binary's whole lifetime once any other id is rejected.
  const calls = await collectWithFallback('claude,amp,catpaw,qodercn', true);
  assert.deepEqual(calls, [
    'claude,amp,catpaw,qodercn',
    'claude,catpaw,qodercn',
    'claude,catpaw,qodercn',
    'claude,catpaw,qodercn'
  ]);
});

test('an upstream binary that rejects fork-only ids drops them like any unsupported id', async () => {
  const calls = await collectWithFallback('claude,amp,catpaw,qodercn', false);
  assert.deepEqual(calls, ['claude,amp,catpaw,qodercn', 'claude', 'claude', 'claude']);
});

test('an older fork missing CatPaw retains its supported Qoder CN client', async () => {
  const calls = await collectWithFallback('claude,catpaw,qodercn', false, ['catpaw']);
  assert.deepEqual(calls, [
    'claude,catpaw,qodercn',
    'claude,qodercn',
    'claude,qodercn',
    'claude,qodercn'
  ]);
});

test('a pre-DeepTutor fork retains Qoder CN when the ledger clients are rejected', async () => {
  const calls = await collectWithFallback('claude,amp,qodercn', false,
    ['deeptutor', 'deeptutor-estimated']);
  assert.deepEqual(calls, [
    'claude,amp,qodercn',
    'claude,qodercn',
    'claude,qodercn',
    'claude,qodercn'
  ]);
});

test('a binary missing a selected DeepTutor partition fails the scan', async () => {
  await assert.rejects(
    collectWithFallback('claude,deeptutor,deeptutor-estimated', false, ['deeptutor-estimated']),
    /cannot read all requested DeepTutor usage/
  );
});

test('an unsupported Qoder CN is removed even when the DeepTutor clients are supported', async () => {
  const calls = await collectWithFallback('claude,amp,qodercn', false, ['catpaw', 'qodercn']);
  assert.deepEqual(calls, ['claude,amp,qodercn', 'claude', 'claude', 'claude']);
});
