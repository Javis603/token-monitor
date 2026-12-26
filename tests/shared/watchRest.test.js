'use strict';

// Pacing of watch ticks under continuous writes, on a virtual clock: a scan
// costs exactly `scanMs`, so every bound below is exact up to one clock step.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installInProcessWatchHost } = require('../helpers/watchHost');

installInProcessWatchHost(test);

const collectorPath = require.resolve('../../src/shared/collector');
const STEP_MS = 50;
const DEBOUNCE_MS = 1500;
const settled = () => new Promise((resolve) => { setImmediate(resolve); });

async function collectorOnVirtualClock(t, { intervalMs = 24 * 60 * 60 * 1000 } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-rest-'));
  const root = path.join(homeDir, '.claude', 'projects');
  fs.mkdirSync(root, { recursive: true });

  const noon = new Date(2026, 5, 15, 12).getTime();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: noon });
  let clock = 1;
  t.mock.method(performance, 'now', () => clock);

  const chokidar = require('../../src/shared/fileWatcher');
  let emit;
  t.mock.method(chokidar, 'watch', () => {
    const watcher = { on(event, handler) { if (event === 'all') emit = handler; return watcher; }, close() {} };
    return watcher;
  });

  const world = {
    scanMs: 0, writeEveryMs: 0, tokens: 0, scans: [], updates: [],
    get now() { return clock; },
    write() { world.tokens += 1; emit('change', path.join(root, 'project', 'session.jsonl')); }
  };
  let nextWriteAt = 0;
  function pass(ms) {
    for (const end = clock + ms; clock < end;) {
      clock += STEP_MS;
      t.mock.timers.tick(STEP_MS);
      if (world.writeEveryMs && clock >= nextWriteAt) {
        nextWriteAt = clock + world.writeEveryMs;
        world.write();
      }
    }
  }

  delete require.cache[collectorPath];
  const { startCollector } = require(collectorPath);
  const handle = startCollector({
    clients: 'claude', allTimeSince: '2024-01-01', deviceId: 'rest-fixture', agentVersion: 'test',
    homeDir, intervalMs, watchEnabled: true, watchDebounceMs: DEBOUNCE_MS,
    historyEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false, codexLocalUsageEnabled: false,
    async runTokscale({ flags }) {
      const scan = { flags, startedAt: clock };
      world.scans.push(scan);
      const input = world.tokens;
      pass(world.scanMs);
      scan.endedAt = clock;
      return { entries: input ? [{ client: 'claude', sessionId: 's1', model: 'fixture-model', input, output: 0, cost: 0 }] : [] };
    },
    onUpdate: (summary, reason) => { world.updates.push({ reason, tokens: summary.today.totalTokens }); }
  });
  t.after(async () => {
    handle.stop();
    await handle.whenIdle();
    delete require.cache[collectorPath];
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  world.handle = handle;
  world.run = async (ms) => {
    for (const end = clock + ms; clock < end;) {
      pass(STEP_MS);
      await settled();
      await handle.whenIdle();
    }
  };
  await settled();
  await handle.whenIdle();
  assert.deepEqual(world.updates.map(({ reason }) => reason), ['interval']);
  world.scans.length = 0;
  return world;
}

const idleGaps = (scans) => scans.slice(1).map((scan, index) => scan.startedAt - scans[index].endedAt);

function assertWithinStep(actual, expected, message) {
  assert.ok(actual >= expected && actual <= expected + 2 * STEP_MS, `${message}: expected ${expected}ms, got ${actual}ms`);
}

test('continuous writes space watch scans by ten times what the last one cost', async (t) => {
  const world = await collectorOnVirtualClock(t);
  world.scanMs = 1200;
  world.writeEveryMs = 500;
  const stormAt = world.now;
  await world.run(60_000);

  assertWithinStep(world.scans[0].startedAt - stormAt, 5000, 'the first scan of a storm keeps the max-wait ceiling');
  assert.ok(world.scans.length >= 4, 'the numbers keep moving during the storm');
  for (const gap of idleGaps(world.scans)) assertWithinStep(gap, 12_000, 'rest after a 1.2s scan');
});

test('the rest is capped so a very slow scan still refreshes', async (t) => {
  const world = await collectorOnVirtualClock(t);
  world.scanMs = 8000;
  world.writeEveryMs = 500;
  await world.run(120_000);

  assert.ok(world.scans.length >= 3);
  for (const gap of idleGaps(world.scans)) assertWithinStep(gap, 30_000, 'rest after an 8s scan');
});

test('cheap scans keep the plain debounce cadence', async (t) => {
  const world = await collectorOnVirtualClock(t);
  world.scanMs = 100;
  world.writeEveryMs = 2000;
  await world.run(40_000);

  // Writes further apart than the debounce each earn their own scan.
  assert.ok(world.scans.length >= 19, `expected a scan per write, got ${world.scans.length}`);
  for (const gap of idleGaps(world.scans)) assert.ok(gap <= 2000, `a cheap scan was postponed by ${gap}ms`);
});

test('the last write is always scanned, once, wherever the storm stops', async (t) => {
  for (const [name, stop] of [
    ['during a rest', async (world) => { await world.run(9000); }],
    ['during a scan', async (world) => { while (world.scans.length < 2) await world.run(STEP_MS); }]
  ]) {
    await t.test(name, async (st) => {
      const world = await collectorOnVirtualClock(st);
      world.scanMs = 1200;
      world.writeEveryMs = 500;
      await stop(world);
      world.writeEveryMs = 0;
      const stoppedAt = world.now;
      await world.run(90_000);

      const after = world.scans.filter((scan) => scan.endedAt > stoppedAt);
      assert.equal(after.length, 1, 'one closing scan, then silence');
      assert.ok(after[0].startedAt - stoppedAt <= 12_000 + STEP_MS);
      assert.equal(world.updates.at(-1).tokens, world.tokens, 'the final total covers every write');
    });
  }
});

test('the first write after a quiet spell waits only for the debounce', async (t) => {
  const world = await collectorOnVirtualClock(t);
  world.scanMs = 1200;
  world.write();
  await world.run(20_000);
  const wroteAt = world.now;
  world.write();
  await world.run(5000);

  assert.equal(world.scans.length, 2);
  assertWithinStep(world.scans[1].startedAt - wroteAt, DEBOUNCE_MS, 'quiet write');
});

test('a manual refresh ignores the rest and does not start one', async (t) => {
  const world = await collectorOnVirtualClock(t);
  world.scanMs = 1200;
  world.write();
  await world.run(3000);
  assert.equal(world.scans.length, 1, 'resting after the first watch scan');

  const askedAt = world.now;
  await world.handle.tick('manual');
  assert.equal(world.updates.at(-1).reason, 'manual');
  assert.equal(world.scans[1].startedAt, askedAt);

  await world.run(12_000);
  world.scans.length = 0;
  world.scanMs = 8000;
  await world.handle.tick('manual');
  const wroteAt = world.now;
  world.write();
  await world.run(2000);
  assertWithinStep(world.scans.at(-1).startedAt - wroteAt, DEBOUNCE_MS, 'write after a slow manual refresh');
});

test('the hourly full scan stays on schedule during a storm', async (t) => {
  const world = await collectorOnVirtualClock(t, { intervalMs: 5 * 60 * 1000 });
  world.scanMs = 2000;
  world.writeEveryMs = 1000;
  const startedAt = world.now;
  await world.run(62 * 60 * 1000);

  const full = world.scans.filter(({ flags }) => flags.includes('--month'));
  assert.equal(full.length, 1);
  const lateMs = full[0].startedAt - startedAt - 60 * 60 * 1000;
  // Interval ticks are re-armed when the previous one ends, so 12 of them drift
  // by their own scan time and by at most one watch scan they queue behind.
  assert.ok(lateMs >= 0 && lateMs < 60_000, `full scan ran ${lateMs}ms after the hour`);
});
