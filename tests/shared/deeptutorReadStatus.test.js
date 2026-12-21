'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { collectHistoryOnce, collectUsageOnce, resetTokscaleCapabilityCache } = require('../../src/shared/collector');
const { normalizeClientHealth } = require('../../src/shared/clientHealth');
const { clientHealthDetail } = require('../../src/electron/renderer/clientHealthPresentation');

const ledger = ['deeptutor', 'deeptutor-estimated'];
const options = {
  clients: [...ledger, 'claude'].join(','), allTimeSince: '2024-01-01', commandTimeoutMs: 2000,
  env: { TOKEN_MONITOR_DEEPTUTOR_DB_PATH: __filename },
  deviceId: 'test-device', agentVersion: 'test', limitsEnabled: false, projectsEnabled: false,
  wslScanEnabled: false, historyEnabled: false, now: new Date('2026-01-04T12:00:00')
};
const entries = [{ client: 'deeptutor', modelId: 'test', input: 23 }];

function checkFailure(summary, status) {
  const health = normalizeClientHealth(summary.clientHealth);
  for (const id of ledger) {
    const detail = clientHealthDetail(health, id);
    assert.equal(detail.overall, 'attention');
    assert.deepEqual(detail.notes, [{ code: 'source-read-' + status, group: 'collection', tone: 'warn' }]);
  }
  assert.equal(health.clients.claude.collection.state, 'direct');
  assert.doesNotMatch(JSON.stringify(summary), /private-path|TOKSCALE_DEEPTUTOR_STATUS|deepTutorReadStatus/);
}

test('windowed scans preserve a split ledger warning beyond the stderr cap and clear it on recovery', async t => {
  let chunks = ['private-path'.repeat(6000) + '\nTOKSCALE_DEEP', 'TUTOR_STATUS=stale\r\n'];
  t.mock.method(require('node:child_process'), 'spawn', (_bin, args) => {
    assert.ok(args.includes('--window'));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const windows = { today: { entries }, month: { entries }, allTime: { entries } };
    setImmediate(() => {
      for (const chunk of chunks) child.stderr.emit('data', Buffer.from(chunk));
      child.stdout.emit('data', Buffer.from(JSON.stringify({ schemaVersion: 1, windows })));
      child.emit('close', 0);
    });
    return child;
  });
  const stale = await collectUsageOnce(options);
  assert.equal(stale.allTime.totalTokens, 23);
  checkFailure(stale, 'stale');
  chunks = ['ignored TOKSCALE_DEEPTUTOR_STATUS=stale\nTOKSCALE_DEEPTUTOR_STATUS=unavailable-extra\n'];
  const fresh = await collectUsageOnce(options);
  assert.equal(fresh.clientHealth.clients.deeptutor.overall, 'healthy');
  assert.equal(fresh.clientHealth.clients['deeptutor-estimated'].overall, 'waiting');
});

for (const missing of [ledger, ['deeptutor-estimated']]) {
  test('capability fallback keeps ledger data when the binary rejects ' + missing.join(','), async t => {
    resetTokscaleCapabilityCache();
    t.after(resetTokscaleCapabilityCache);
    const date = '2026-01-04';
    const old = [...entries, { client: 'deeptutor-estimated', modelId: 'test', input: 7 }];
    let anchor;
    await collectUsageOnce({
      ...options, runTokscale: async () => ({ entries: old }),
      onAnchorComputed(value) { anchor = { ...value, ...value.windowsPeriods, dateKey: date }; }
    });
    const claude = { client: 'claude', modelId: 'shared', input: 9 };
    t.mock.method(require('node:child_process'), 'spawn', (_bin, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      const clients = args[args.indexOf('--client') + 1].split(',');
      const rejected = clients.find(id => missing.includes(id));
      const rows = clients.includes('claude') ? [claude] : [];
      setImmediate(() => {
        if (args.includes('--help')) {
          child.stdout.emit('data', Buffer.from('--client [possible values: claude]'));
        } else if (rejected) {
          child.stderr.emit('data', Buffer.from("error: invalid value '" + rejected + "' for --client"));
          child.emit('close', 2);
          return;
        } else if (args.includes('--window')) {
          const windows = { today: { entries: rows }, month: { entries: rows }, allTime: { entries: rows } };
          child.stdout.emit('data', Buffer.from(JSON.stringify({ schemaVersion: 1, windows })));
        } else {
          if (clients.includes('deeptutor') && !args.includes('--home')) {
            child.stderr.emit('data', Buffer.from('TOKSCALE_DEEPTUTOR_STATUS=stale\n'));
          }
          const payload = args.includes('graph')
            ? { contributions: rows.map(row => ({ date, clients: [{ ...row, tokens: { input: row.input } }] })) }
            : { entries: rows };
          child.stdout.emit('data', Buffer.from(JSON.stringify(payload)));
        }
        child.emit('close', 0);
      });
      return child;
    });

    for (const targetClients of [['deeptutor'], ledger, [...ledger, 'claude']]) {
      const summary = await collectUsageOnce({ ...options, targetClients, todayOnlyAnchor: anchor });
      checkFailure(summary, 'unavailable');
      assert.equal(summary.today.clients.deeptutor, 23);
      assert.equal(summary.today.clients['deeptutor-estimated'], 7);
      if (targetClients.includes('claude')) assert.equal(summary.today.clients.claude, 9);
    }
    const windows = await collectUsageOnce(options);
    checkFailure(windows, 'unavailable');
    assert.equal(windows.month.clients.claude, 9);
    resetTokscaleCapabilityCache();
    const deepTutorHistory = { contributions: [{ date, clients: old.map(row => ({
      client: row.client, modelId: row.modelId, tokens: { input: row.input }
    })) }] };
    for (const clients of [options.clients, ledger.join(','), options.clients]) {
      let status;
      const history = await collectHistoryOnce({
        clients, todayKey: date, deepTutorHistory, onHistoryStatus(value) { status = value; }
      });
      assert.equal(status.failureCode, 'history-graph-failed');
      assert.equal(history.daily[0].perClient.deeptutor.tokens, 23);
      assert.equal(history.daily[0].perClient['deeptutor-estimated'].tokens, 7);
      if (clients === options.clients) assert.equal(history.daily[0].perClient.claude.tokens, 9);
    }
  });
}

test('a failed range read is not an empty ledger and unrelated watch ticks preserve the warning', async () => {
  let captured;
  const snapshot = await collectUsageOnce({
    ...options,
    runTokscale: async ({ flags }) => ({
      entries: [], deepTutorReadStatus: flags.includes('--month') ? 'unavailable' : 'stale'
    }),
    onAnchorComputed(anchor) { captured = anchor; }
  });
  checkFailure(snapshot, 'unavailable');
  const updated = await collectUsageOnce({
    ...options, targetClients: ['claude'],
    todayOnlyAnchor: { ...captured, ...captured.windowsPeriods, dateKey: '2026-01-04' },
    runTokscale: async ({ clients }) => {
      assert.equal(clients, 'claude');
      return { entries: [] };
    }
  });
  checkFailure(updated, 'unavailable');
});

test('unavailable windows combine only the last ledger history with the most recent Today', async () => {
  let captured;
  const remember = anchor => { captured = { ...anchor, ...anchor.windowsPeriods, dateKey: '2026-01-04' }; };
  const row = (client, output) => ({ client, model: 'shared', output });
  const windows = failed => {
    const report = past => ({ entries: [
      row('claude', failed ? 9 : 3), row('deeptutor', failed ? 99 : 8 + past)
    ] });
    return { today: report(0), month: report(10), allTime: report(20),
      ...(failed ? { deepTutorReadStatus: 'unavailable' } : {}) };
  };
  await collectUsageOnce({ ...options, runTokscaleWindows: async () => windows(false), onAnchorComputed: remember });
  const base = captured;
  await collectUsageOnce({
    ...options, todayOnlyAnchor: base, targetClients: ledger,
    runTokscale: async () => ({ entries: [row('deeptutor-estimated', 2)] }),
    onAnchorComputed: anchor => { base.todayPartitions = anchor.todayPartitions; }
  });
  const full = await collectUsageOnce({
    ...options, deepTutorAnchor: base, runTokscaleWindows: async () => windows(true), onAnchorComputed: remember
  });
  checkFailure(full, 'unavailable');
  for (const [key, past] of [['today', 0], ['month', 10], ['allTime', 20]]) {
    const period = full[key];
    assert.equal(period.clients.claude, 9);
    assert.equal(period.clients.deeptutor || 0, past);
    assert.equal(period.clients['deeptutor-estimated'], 2);
    assert.equal(period.modelOutputs.shared, 11 + past);
    assert.equal(period.totalTokens, 11 + past);
  }
  // One failed serial window cannot override a later successful one, or
  // resurrect today's usage after a confirmed empty read.
  const serial = await collectUsageOnce({
    ...options, deepTutorAnchor: captured,
    runTokscale: async ({ flags }) => flags.includes('--month')
      ? { entries: [row('claude', 12)], deepTutorReadStatus: 'unavailable' }
      : { entries: flags.includes('--today') ? [] : [row('deeptutor', 30)] }
  });
  assert.equal(serial.today.totalTokens, 0);
  assert.equal(serial.month.totalTokens, 22);
  assert.equal(serial.allTime.totalTokens, 30);
});

test('serial range recovery never classifies a later Today commit as past usage', async () => {
  let anchor;
  const read = async failed => collectUsageOnce({
    ...options, allTimeSince: '2024-01', deepTutorAnchor: anchor,
    onAnchorComputed(value) { anchor = { ...value, dateKey: '2026-01-04' }; },
    runTokscale: async ({ flags }) => {
      const today = flags.includes('--today');
      const unavailable = failed && !today;
      return {
        entries: [
          { client: 'claude', modelId: 'shared', input: failed ? 5 : 3 },
          ...unavailable ? [] : [{ client: 'deeptutor', modelId: 'shared', input: today && !failed ? 10 : 12 }]
        ],
        ...(unavailable ? { deepTutorReadStatus: 'unavailable' } : {})
      };
    }
  });
  assert.equal((await read(false)).today.clients.deeptutor, 10);
  for (let i = 0; i < 2; i++) {
    const recovered = await read(true);
    checkFailure(recovered, 'unavailable');
    for (const key of ['today', 'month', 'allTime']) {
      assert.equal(recovered[key].clients.deeptutor, 12, key);
      assert.equal(recovered[key].totalTokens, 17, key);
    }
  }
});

test('a targeted refresh follows the same call between both tracked ledger partitions', async () => {
  let captured;
  let current = 'deeptutor-estimated';
  const seen = [];
  const scan = {
    ...options,
    runTokscale: async ({ clients }) => {
      seen.push(clients.split(',').sort());
      return { entries: [{ client: current, input: 10 }, { client: 'claude', input: 3 }]
        .filter(row => clients.split(',').includes(row.client)).map(row => ({ ...row, modelId: 'test' })) };
    },
    onAnchorComputed(anchor) { captured = anchor; }
  };
  await collectUsageOnce(scan);
  for (const client of ledger) {
    current = client;
    seen.length = 0;
    const summary = await collectUsageOnce({
      ...scan, targetClients: [client],
      todayOnlyAnchor: { ...captured, ...captured.windowsPeriods, dateKey: '2026-01-04' }
    });
    for (const period of [summary.today, summary.month, summary.allTime]) {
      assert.equal(period.totalTokens, 13);
      assert.equal(period.clients.claude, 3);
      assert.equal(period.clients[client], 10);
    }
    assert.deepEqual(seen, [ledger]);
  }
});

test('refreshing the only tracked ledger partition does not opt in to the other', async () => {
  let captured;
  const seen = [];
  const scan = {
    ...options, clients: 'deeptutor,claude',
    runTokscale: async ({ clients }) => { seen.push(clients); return { entries }; },
    onAnchorComputed(anchor) { captured = anchor; }
  };
  await collectUsageOnce(scan);
  await collectUsageOnce({
    ...scan, targetClients: ['deeptutor'],
    todayOnlyAnchor: { ...captured, ...captured.windowsPeriods, dateKey: '2026-01-04' }
  });
  assert.deepEqual(seen, ['deeptutor,claude', 'deeptutor,claude', 'deeptutor,claude', 'deeptutor']);
});

test('a failed targeted ledger read retains both partitions while a confirmed empty ledger clears them', async () => {
  let captured;
  const initial = [{ client: 'deeptutor', input: 10 }, { client: 'deeptutor-estimated', input: 15 },
    { client: 'claude', input: 3 }].map(row => ({ ...row, modelId: 'same-model' }));
  const refresh = async (targetClients, report) => collectUsageOnce({
    ...options, targetClients, runTokscale: async () => report,
    todayOnlyAnchor: captured && { ...captured, ...captured.windowsPeriods, dateKey: '2026-01-04' },
    onAnchorComputed(anchor) { captured = anchor; }
  });
  await refresh([], { entries: initial });
  const unavailable = await refresh(['deeptutor'], { entries: [], deepTutorReadStatus: 'unavailable' });
  checkFailure(unavailable, 'unavailable');
  for (const period of [unavailable.today, unavailable.month, unavailable.allTime]) {
    assert.equal(period.totalTokens, 28);
    assert.equal(period.clients.deeptutor, 10);
    assert.equal(period.clients['deeptutor-estimated'], 15);
  }
  const healthy = await refresh(['claude'], { entries: [{ ...initial[2], input: 13 }] });
  assert.equal(healthy.today.totalTokens, 38);
  checkFailure(healthy, 'unavailable');
  const empty = await refresh(['deeptutor-estimated'], { entries: [] });
  for (const period of [empty.today, empty.month, empty.allTime]) {
    assert.equal(period.totalTokens, 13);
    assert.equal(period.clients.claude, 13);
  }
  assert.equal(empty.clientHealth.clients.deeptutor.overall, 'waiting');
});

test('a full Today retry supersedes an inherited unavailable ledger on an unrelated refresh', async () => {
  let captured;
  const scan = { ...options, onAnchorComputed(anchor) { captured = anchor; } };
  await collectUsageOnce({
    ...scan,
    runTokscale: async () => ({
      entries: [{ client: 'deeptutor-estimated', modelId: 'test', input: 8 }],
      deepTutorReadStatus: 'unavailable'
    })
  });
  const anchor = { ...captured, ...captured.windowsPeriods, dateKey: '2026-01-04', preserveDeepTutor: true };
  for (const fresh of [entries, []]) {
    const seen = [];
    const summary = await collectUsageOnce({
      ...scan, targetClients: ['claude'], todayOnlyAnchor: anchor,
      runTokscale: async ({ clients }) => {
        seen.push(clients);
        if (clients === 'claude') return { entries: [{ model: 'unknown-model', input: 4, output: 0, cost: 0 }] };
        return { entries: [...fresh, { client: 'claude', modelId: 'test', input: 4 }] };
      }
    });
    assert.deepEqual(seen, ['claude', options.clients]);
    for (const period of [summary.today, summary.month, summary.allTime]) {
      assert.equal(period.totalTokens, fresh.length ? 27 : 4);
      assert.equal(period.clients['deeptutor-estimated'] || 0, 0);
      assert.equal(period.clients.deeptutor || 0, fresh.length ? 23 : 0);
    }
    assert.equal(captured.deepTutorReadStatus, undefined);
    assert.ok(!captured.preserveDeepTutor);
    assert.equal(summary.clientHealth.clients.deeptutor.overall, fresh.length ? 'healthy' : 'waiting');
  }
});
