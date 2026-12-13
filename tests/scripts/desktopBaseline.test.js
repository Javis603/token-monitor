// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { baselineOptions, createBaseline, measureProcesses } = require('../../scripts/desktop-baseline.cjs');

test('the original stress sample has no extra measurements or native tray by default', () => {
  assert.deepEqual(baselineOptions('changing', {}, 'linux'), {
    seconds: 30, intervalMs: 500, trayMode: '0', checkpoints: []
  });
});

test('recovery includes each requested boundary once, even when stopping between checkpoints', () => {
  /** @param {number} seconds */
  const options = seconds => baselineOptions('changing', {
    TM_BASELINE_TRAY: 'prepare', TM_BASELINE_INTERVAL_MS: '4000',
    TM_BASELINE_RECOVERY_SECONDS: String(seconds)
  }, 'darwin');
  assert.deepEqual(options(190), { seconds: 30, intervalMs: 4000, trayMode: 'prepare', checkpoints: [10, 60, 190] });
  assert.deepEqual(options(8).checkpoints, [8]);
  assert.deepEqual(options(75).checkpoints, [10, 60, 75]);
  assert.deepEqual(options(1800).checkpoints, [10, 60, 190, 600, 1800]);
});

test('invalid cadence or tray options cannot silently produce a different workload', () => {
  for (const env of [
    { TM_BASELINE_INTERVAL_MS: '0' }, { TM_BASELINE_INTERVAL_MS: '5001' },
    { TM_BASELINE_RECOVERY_SECONDS: '-1' }, { TM_BASELINE_RECOVERY_SECONDS: '1801' },
    { TM_BASELINE_TRAY: 'typo' }
  ]) assert.throws(() => baselineOptions('changing', env, 'darwin'), /choose/);
  for (const mode of ['prepare', '1']) {
    assert.throws(() => baselineOptions('changing', { TM_BASELINE_TRAY: mode }, 'win32'), /macOS only/);
  }
});

for (const { name, recovery, stalled } of [
  { name: 'a late image confirms progress without a recovery sample', recovery: 0 },
  { name: 'a late image only counts in the recovery sample that received it', recovery: 10 },
  { name: 'duplicates and a later idle transition cannot hide a stalled renderer', recovery: 10, stalled: true }
]) {
  test(name, async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const baseline = createBaseline('changing', {
      app: { getAppMetrics: () => [] }, screen: { getAllDisplays: () => [] }
    }, {
      TM_BASELINE_SECONDS: '5', TM_BASELINE_INTERVAL_MS: '5000',
      TM_BASELINE_RECOVERY_SECONDS: String(recovery)
    });
    const today = { totalTokens: 0, timedDurationMs: 0, timedOutputTokens: 0, timedTokens: 0, outputTokens: 0 };
    let receivedTokens = 0;
    const result = baseline.run({ webContents: {
      /** @param {string} channel */
      send(channel) {
        if (channel === 'stats:push') receivedTokens = today.totalTokens;
      },
      /** @param {string} expression */
      executeJavaScript: expression => expression === 'isRendererWindowHidden()' ? true : receivedTokens
    } }, { periods: { today } });
    const clock = t.mock.timers;
    clock.tick(5000);
    baseline.onIcons(null, { liveTokenRate: 'warmup' });
    await nextTurn();
    clock.tick(5000);
    await nextTurn();
    assert.equal(receivedTokens, 21);
    if (stalled) {
      baseline.onIcons(null, { liveTokenRate: 'warmup' });
      clock.tick(8000);
      baseline.onIcons(null, { liveTokenRate: 'idle' });
      clock.tick(2000);
      await assert.rejects(result, /no live-rate image changes/);
      return;
    }
    baseline.onIcons(null, { liveTokenRate: 'changed' });
    clock.tick(recovery * 1000);
    const sample = await result;
    assert.equal(sample.pushes, 1);
    assert.equal(sample.imageChanges, 0);
    assert.deepEqual(sample.recovery.map(row => row.imageChanges), recovery ? [1] : []);
  });
}

/**
 * @param {number} pid
 * @param {number | undefined} seconds
 */
function metric(pid, seconds) {
  return {
    type: 'Tab', pid, creationTime: 40,
    cpu: { cumulativeCPUUsage: seconds, percentCPUUsage: 0.25, idleWakeupsPerSecond: 0 },
    memory: { workingSetSize: 2048 }
  };
}

test('desktop measurements pair processes by identity and only report the sampling interval', () => {
  const rows = measureProcesses([metric(1, 3), metric(2, 5)], [metric(2, 5.25), metric(1, 3)], 'darwin');
  assert.deepEqual(rows, [
    { type: 'Tab', cpuSeconds: 0.25, cpuPercent: 0.25, wakeupsPerSecond: 0, workingSetMiB: 2 },
    { type: 'Tab', cpuSeconds: 0, cpuPercent: 0.25, wakeupsPerSecond: 0, workingSetMiB: 2 }
  ]);
});

test('unsupported CPU, wakeup and memory counters stay distinct from an observed zero', () => {
  const { type, pid, creationTime, cpu } = metric(1, undefined);
  const sample = { type, pid, creationTime, cpu };
  const [row] = measureProcesses([sample], [sample], 'win32');
  assert.equal(row.cpuSeconds, null);
  assert.equal(row.wakeupsPerSecond, null);
  assert.equal(row.workingSetMiB, null);
});

test('a changed process set or reused PID invalidates the measurement', () => {
  const start = metric(1, 1);
  assert.throws(() => measureProcesses([start], [], 'darwin'), /count changed/);
  assert.throws(() => measureProcesses([start], [{ ...start, creationTime: 50 }], 'darwin'), /restarted/);
});
