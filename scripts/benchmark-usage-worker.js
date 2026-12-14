#!/usr/bin/env node
'use strict';

// Compare the current worker message with a lossless, benchmark-only replacement
// of allTime.sessions. Include comparison, reconstruction and DeviceState's copy.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { isDeepStrictEqual } = require('node:util');
const { Worker, parentPort, workerData } = require('node:worker_threads');
const { applyPeriodDelta, extractUsageFromTokscale } = require('../src/shared/usage');
const { createDeviceState } = require('../src/shared/usage/deviceState');
const { createUsageTransform } = require('../src/shared/usage/usageTransform');

const warmup = 3;
const rounds = 31;

function period(count, tick = 0) {
  return extractUsageFromTokscale({
    entries: Array.from({ length: count }, (_, i) => ({
      client: 'claude', sessionId: `session-${i}`, model: `model-${i % 6}`, provider: 'anthropic',
      input: 1200 + i, output: 350 + (i < 2 ? tick : 0), cacheRead: 8000, cacheWrite: 400,
      cost: 0.04, performance: { timedTokens: 1550 + i, timedOutputTokens: 350, totalDurationMs: 2400 }
    }))
  });
}

function snapshots(count) {
  const transform = createUsageTransform({ getSettings: () => ({ sessionUsageArchiveEnabled: false }) });
  const base = { today: period(500), month: period(2500), allTime: period(count) };
  return tick => {
    const today = period(500, tick);
    const summary = {
      deviceId: 'synthetic', updatedAt: new Date(Date.UTC(2026, 10, 5, 10, 0, tick)).toISOString(),
      today, month: applyPeriodDelta(base.month, today, base.today),
      allTime: applyPeriodDelta(base.allTime, today, base.today)
    };
    return transform.transform(summary, 'watch:claude');
  };
}

function sendFrames(port) {
  const build = snapshots(workerData.count);
  let previous, summary, lastTick;
  port.on('message', ({ tick, mode }) => {
    // Prepare the same transformed object for both paths, outside the timer.
    if (tick !== lastTick) {
      summary = build(tick);
      lastTick = tick;
    }
    const rows = summary.allTime.sessions;
    const cpu = process.cpuUsage();
    const start = performance.now();
    if (mode === 'incremental' && previous) {
      // A complete key list preserves ordering and represents deletions.
      const keys = Object.keys(rows);
      const changed = Object.create(null);
      for (const key of keys) {
        if (!isDeepStrictEqual(rows[key], previous[key])) changed[key] = rows[key];
      }
      const slim = { ...summary, allTime: { ...summary.allTime, sessions: changed } };
      port.postMessage({ summary: slim, keys, start, cpu, sent: performance.now() });
    } else {
      port.postMessage({ summary, start, cpu, sent: start });
    }
    if (mode === 'incremental') previous = rows;
  });
}

function medians(samples) {
  const result = {};
  for (const key of Object.keys(samples[0])) {
    const values = samples.map(s => s[key]).sort((a, b) => a - b);
    result[key] = Number(values[Math.floor(values.length / 2)].toFixed(2));
  }
  return result;
}

async function run(count) {
  const worker = new Worker(__filename, { workerData: { count } });
  const states = { full: createDeviceState(), incremental: createDeviceState() };
  const samples = { full: [], incremental: [] };
  let previous;
  try {
    for (let tick = 0; tick <= warmup + rounds; tick++) {
      const records = {};
      // Alternate first sender and wait for each delivery before timing the next.
      for (const mode of tick % 2 ? ['incremental', 'full'] : ['full', 'incremental']) {
        const reply = once(worker, 'message');
        worker.postMessage({ tick, mode });
        const [{ summary, keys, start, cpu, sent }] = await reply;
        const received = performance.now();
        const changes = summary.allTime.sessions;
        if (keys) {
          summary.allTime.sessions = Object.fromEntries(keys.map(key => [
            key, Object.hasOwn(changes, key) ? changes[key] : previous[key]
          ]));
        }
        if (mode === 'incremental') previous = summary.allTime.sessions;
        const rebuilt = performance.now();
        records[mode] = states[mode].updateUsage(summary, 'watch', { ownsSummary: true });
        const end = performance.now();
        const used = process.cpuUsage(cpu);
        const rowsSent = Object.keys(changes).length;
        assert.equal(rowsSent, mode === 'incremental' && tick ? 2 : count);
        if (tick > warmup) samples[mode].push({
          rowsSent, cpuMs: (used.user + used.system) / 1000, compareMs: sent - start,
          transferMs: received - sent, rebuildMs: rebuilt - received,
          publishMs: end - rebuilt, totalMs: end - start
        });
      }
      assert.deepEqual(records.incremental, records.full);
      assert.equal(Object.keys(records.full.allTime.sessions).length, count);
      // Downstream callers may mutate a published record. An unchanged row
      // must still be intact when the next incremental message reuses it.
      records.incremental.allTime.sessions['claude:session-999'].totalTokens = -1;
    }
    return { allTimeSessions: count, full: medians(samples.full), incremental: medians(samples.incremental) };
  } finally {
    await worker.terminate();
  }
}

async function main() {
  const results = [];
  for (const count of [3000, 10000]) results.push(await run(count));
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, rounds, results }, null, 2));
}

if (parentPort) sendFrames(parentPort);
else main().catch(error => { console.error(error); process.exitCode = 1; });
