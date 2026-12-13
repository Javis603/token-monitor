'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { baselineOptions, measureProcesses } = require('../../scripts/desktop-baseline.cjs');

test('the original stress sample has no extra measurements or native tray by default', () => {
  assert.deepEqual(baselineOptions('changing', {}, 'linux'), {
    seconds: 30, intervalMs: 500, trayMode: '0', checkpoints: []
  });
});

test('recovery includes each requested boundary once, even when stopping between checkpoints', () => {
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
  const sample = metric(1, undefined);
  delete sample.memory;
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
