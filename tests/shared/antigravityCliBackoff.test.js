'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');

const MINUTE = 60_000;

// Runs the real scheduler against a fake clock and a fake `agy`.
function fixture(t, options = {}, extraDeps = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-backoff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.writeFileSync(executable, '');
  // macOS also looks in fixed install folders. Ignore a real CLI there.
  const { existsSync } = fs;
  t.mock.method(fs, 'existsSync', file => (path.basename(String(file)) !== path.basename(executable) || file === executable) && existsSync(file));

  let now = Date.parse('2027-01-01T00:00:00Z');
  const timers = new Map();
  let timerId = 0;
  // 'signed-out' fails, 'empty' answers without quota, 'ok' has quota and
  // 'hang' runs until it is killed.
  const agy = { mode: 'signed-out', launches: 0, usage: 0 };

  const runtime = createLimitsRuntime({
    limitProviders: ['antigravity'], limitsRefreshMs: MINUTE, ...options
  }, {
    now: () => now,
    setTimeout: (callback, delay) => { timers.set(++timerId, { at: now + delay, callback }); return timerId; },
    clearTimeout: id => timers.delete(id),
    random: () => 0.5,
    autoStart: false,
    env: { PATH: dir },
    execFile(_command, args, _options, callback) {
      agy.launches++;
      const answer = (...result) => queueMicrotask(() => callback(...result));
      if (args[0] === '--version') answer(null, '1.6.3');
      else if (args[0] === 'help') answer(null, 'Usage: agy login');
      else {
        agy.usage++;
        if (agy.mode === 'hang') return { kill: () => answer(new Error('killed')) };
        if (agy.mode === 'signed-out') answer(new Error('You are not logged into Antigravity.'));
        else answer(null, JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { data: {
          groups: agy.mode === 'ok' ? [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.4 }] }] : []
        } } }));
      }
      return { kill() {} };
    },
    ...extraDeps
  });
  t.after(() => runtime.stop());

  async function settle() {
    do await new Promise(setImmediate);
    while (runtime.getDiagnostics().active || runtime.getDiagnostics().queued);
  }
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].callback();
      await settle();
    }
    now = end;
  }
  return {
    agy, advance, executable, runtime, settle,
    row: () => runtime.getSnapshot().providers[0],
    retryAt: () => runtime.getDiagnostics().providers[0].retryAt
  };
}

for (const mode of ['signed-out', 'empty']) {
  test(`CLI only asks a failing CLI (${mode}) about every ten minutes and keeps retrying`, async t => {
    const { agy, advance, row, retryAt, runtime, settle } = fixture(t, { antigravityQuotaSource: 'cli' });
    agy.mode = mode;
    runtime.start();
    await settle();
    await advance(MINUTE);
    assert.equal(agy.usage, 2);
    await advance(8 * MINUTE);
    assert.equal(agy.usage, 2, 'no launch during the cooldown');
    for (let minute = 9; minute < 60; minute++) {
      assert.equal(row().status, 'unavailable', `minute ${minute}`);
      assert.ok(retryAt(), 'a retry stays scheduled');
      await advance(MINUTE);
    }
    assert.ok(agy.usage >= 5 && agy.usage <= 7, `${agy.usage} quota commands in an hour`);

    agy.mode = 'ok';
    await advance(15 * MINUTE);
    assert.equal(row().status, 'ok');
    assert.equal(row().source, 'cli');
  });
}

test('Auto reads local RPC at every interval while the CLI backs off, then returns to the CLI', async t => {
  let rpcReads = 0;
  const { agy, advance, row, runtime, settle } = fixture(t, { antigravityQuotaSource: 'auto' }, {
    antigravityProbe: async () => {
      rpcReads++;
      return { sourceDetail: 'app', windows: [{ name: 'Gemini Models', kind: 'weekly', remainingFraction: 0.7, showMeter: true }] };
    }
  });
  runtime.start();
  await settle();
  for (let minute = 0; minute < 60; minute++) {
    assert.deepEqual([row().status, row().source], ['ok', 'rpc']);
    await advance(MINUTE);
  }
  assert.equal(rpcReads, 61);
  assert.ok(agy.usage >= 6 && agy.usage <= 8, `${agy.usage} quota commands in an hour`);

  agy.mode = 'ok';
  await advance(10 * MINUTE);
  assert.deepEqual([row().status, row().source], ['ok', 'cli']);
});

for (const source of ['cli', 'auto']) {
  for (const reason of ['manual', 'account-panel', 'settings-change', 'system-account-switch', 'account-added']) {
    test(`${source}: refresh reason ${reason} ends the CLI cooldown`, async t => {
      const { agy, advance, row, runtime, settle } = fixture(t, { antigravityQuotaSource: source }, {
        antigravityProbe: async () => { throw new Error('rpc unavailable'); }
      });
      runtime.start();
      await settle();
      await advance(2 * MINUTE);
      assert.equal(agy.usage, 2);
      agy.mode = 'ok';
      await runtime.refresh({ provider: 'antigravity' }, 'interval');
      assert.equal(agy.usage, 2, 'an automatic refresh still waits');
      // The toolbar refresh covers every provider, a row's button only its own.
      await runtime.refresh(reason === 'manual' ? {} : { provider: 'antigravity' }, reason);
      assert.equal(agy.usage, 3);
      assert.equal(row().status, 'ok');
    });
  }
}

test('an automatic refresh that supersedes a manual one still probes the CLI', async t => {
  const { agy, advance, row, runtime, settle } = fixture(t, { antigravityQuotaSource: 'cli' });
  runtime.start();
  await settle();
  await advance(2 * MINUTE);
  agy.mode = 'ok';
  const manual = runtime.refresh({ provider: 'antigravity' }, 'manual');
  await runtime.refresh({ provider: 'antigravity' }, 'interval');
  assert.equal((await manual).superseded, true);
  assert.equal(agy.usage, 3);
  assert.equal(row().status, 'ok');
});

// The RPC limit is visible as the row status, hidden behind the last CLI
// reading, or known only from the response's Retry-After header.
for (const [name, previousReading, retryAfter] of [
  ['without an earlier reading', false, ''],
  ['behind an earlier CLI reading', true, ''],
  ['with Retry-After', false, '120']
]) {
  for (const reason of ['manual', 'account-panel']) {
    test(`Auto: refresh reason ${reason} waits out an RPC rate limit ${name}`, async t => {
      let rpcReads = 0;
      const { agy, advance, retryAt, row, runtime, settle } = fixture(t, { antigravityQuotaSource: 'auto' }, {
        fetch: async () => new Response('', { status: 429, headers: { 'retry-after': retryAfter } }),
        antigravityProbe: async deps => {
          rpcReads++;
          if (retryAfter) {
            await deps.fetch('http://127.0.0.1/');
            throw new Error('rpc unavailable');
          }
          throw Object.assign(new Error('rpc rate limited'), { status: 'sourceRateLimited' });
        }
      });
      if (previousReading) agy.mode = 'ok';
      runtime.start();
      await settle();
      if (previousReading) {
        agy.mode = 'signed-out';
        await advance(MINUTE);
      }
      assert.equal(row().status, previousReading || retryAfter ? 'unavailable' : 'sourceRateLimited');
      assert.equal(rpcReads, 1);
      const waitUntil = retryAt();
      for (let click = 0; click < 3; click++) {
        const result = await runtime.refresh({ provider: 'antigravity' }, reason);
        assert.equal(rpcReads, 1, 'no RPC before the wait ends');
        assert.deepEqual([result.deferred, result.retryAt], [true, waitUntil]);
      }
      // The same wait then covers both sources, without a leftover CLI cooldown.
      const usage = agy.usage;
      agy.mode = 'ok';
      await advance(retryAfter ? 130_000 : 10_000);
      assert.equal(agy.usage > usage, true);
      assert.deepEqual([row().status, row().source], ['ok', 'cli']);
    });
  }
}

test('a manual refresh of linked accounts still waits out a rate limit', async t => {
  let calls = 0;
  const { runtime } = fixture(t, { antigravityQuotaSource: 'oauth' }, {
    providerFetchers: { antigravity: async (_options, deps) => {
      calls++;
      await deps.fetch('https://example.test/');
      return { provider: 'antigravity', source: 'oauth', status: 'sourceRateLimited', windows: [] };
    } },
    fetch: async () => new Response('', { status: 429, headers: { 'retry-after': '60' } })
  });
  await runtime.refresh({ provider: 'antigravity' }, 'interval');
  assert.equal((await runtime.refresh({ provider: 'antigravity' }, 'manual')).deferred, true);
  assert.equal(calls, 1);
});

test('cancelled checks do not count toward the cooldown', async t => {
  const { agy, advance, runtime, settle } = fixture(t, { antigravityQuotaSource: 'cli' });
  const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'interval');
  agy.mode = 'hang';
  for (let started = 1; started <= 3; started++) {
    void refresh();
    for (let i = 0; i < 50 && agy.usage < started; i++) await new Promise(setImmediate);
    assert.equal(agy.usage, started, 'each check starts after the previous one was cancelled');
  }
  agy.mode = 'signed-out';
  await refresh();
  await settle();
  assert.equal(agy.usage, 4);
  await advance(10_000);
  assert.equal(agy.usage, 5, 'the first real failure is retried without a cooldown');
  await advance(MINUTE);
  assert.equal(agy.usage, 5);
});

test('a missing CLI is not set up, and a new install is read at the next refresh', async t => {
  const { agy, advance, executable, row, runtime, settle } = fixture(t, { antigravityQuotaSource: 'cli' });
  fs.unlinkSync(executable);
  runtime.start();
  await settle();
  await advance(3 * MINUTE);
  assert.equal(row().status, 'notConfigured');
  assert.equal(agy.launches, 0);
  fs.writeFileSync(executable, '');
  agy.mode = 'ok';
  await advance(MINUTE);
  assert.equal(row().status, 'ok');
});
