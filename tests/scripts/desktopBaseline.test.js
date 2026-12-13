'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { measureProcesses } = require('../../scripts/desktop-baseline.cjs');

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
