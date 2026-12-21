'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { collectUsageOnce } = require('../../src/shared/collector');
const { normalizeClientHealth } = require('../../src/shared/clientHealth');
const { clientHealthDetail } = require('../../src/electron/renderer/clientHealthPresentation');

const ledger = ['deeptutor', 'deeptutor-estimated'];
const options = {
  clients: [...ledger, 'claude'].join(','), allTimeSince: '2024-01-01',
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
