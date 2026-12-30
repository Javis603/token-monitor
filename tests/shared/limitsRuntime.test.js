'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const test = require('node:test');

const { createLimitsRuntime } = require('../../src/shared/limits/runtime');

// These cases reach the MiMo provider, whose console ledger defaults to the
// app's own data directory; a test must never write there. The same isolation
// the archive tests make with this variable, for the whole file (node runs each
// test file in its own process).
const testDataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mimo-ledger-tests-'));
process.env.TOKEN_MONITOR_SHARED_DIR = testDataDir;
test.after(() => fs.rmSync(testDataDir, { recursive: true, force: true }));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, reject, resolve };
}

// Bounded by elapsed time, not by a poll count. Several of these conditions are
// reached by a timer the runtime sets, and a fixed number of setImmediate turns
// buys an amount of wall-clock that depends entirely on how fast the machine is:
// 100 of them cover barely over a millisecond here, so a runner even slightly
// quicker exhausted them before a `setTimeout(..., 1)` could fire. Polling on a
// timer also guarantees the timers phase runs between checks. The 2 s / 5 ms
// shape and the monotonic clock match the other polling helpers in tests/shared.
async function waitFor(predicate, message = 'condition', timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (performance.now() >= deadline) assert.fail(`Timed out waiting for ${message} after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function providerRow(provider, accountKey, label, options = {}) {
  return {
    provider,
    accountKey,
    accountLabel: label,
    source: 'api',
    status: options.status || 'ok',
    updatedAt: options.updatedAt || '2026-07-21T00:00:00.000Z',
    windows: options.windows === undefined
      ? [{ kind: 'session', label: '5-hour', usedPercent: 20, resetsAt: options.resetsAt }]
      : options.windows
  };
}

function runtimeDeps(overrides = {}) {
  return {
    autoStart: false,
    cleanupGraceMs: 0,
    maxConcurrency: 1,
    providerPhysicalBoundMs: () => 100,
    ...overrides
  };
}

function fakeClock(startMs = 0) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout(fn, delayMs) {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, Number(delayMs) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    jump(ms) {
      current += ms;
    },
    advance(ms) {
      current += ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= current)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
    delays() {
      return [...timers.values()].map((timer) => timer.at - current).sort((a, b) => a - b);
    }
  };
}

test('same-scope A to B supersession discards A and runs B as the trailing job', async () => {
  const jobs = [];
  let credential = 'A';
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    resolveConfigSnapshot: () => ({ credential }),
    probeProvider: (_provider, config) => {
      const job = deferred();
      jobs.push({ credential: config.credential, job });
      return job.promise;
    }
  }));

  const first = runtime.refresh({ provider: 'kimi' }, 'credential-edit');
  await waitFor(() => jobs.length === 1, 'A dispatch');
  credential = 'B';
  const second = runtime.refresh({ provider: 'kimi' }, 'credential-edit');
  assert.equal((await first).superseded, true);

  jobs[0].job.resolve([providerRow('kimi', 'account', 'A')]);
  await waitFor(() => jobs.length === 2, 'B trailing dispatch');
  assert.equal(jobs[1].credential, 'B');
  jobs[1].job.resolve([providerRow('kimi', 'account', 'B')]);
  await second;

  assert.equal(runtime.getSnapshot().providers[0].accountLabel, 'B');
  runtime.stop();
});

test('provider probes share runtime-local state across refreshes', async () => {
  const runtimeStates = [];
  const runtime = createLimitsRuntime({ limitProviders: ['claude'] }, runtimeDeps({
    probeProvider: async (_provider, _config, _context, deps) => {
      runtimeStates.push(deps.providerRuntimeState);
      return [providerRow('claude', 'account', 'Claude')];
    }
  }));

  await runtime.refresh({}, 'first');
  await runtime.refresh({}, 'second');

  assert.equal(runtimeStates.length, 2);
  assert.equal(runtimeStates[0] instanceof Map, true);
  assert.equal(runtimeStates[1], runtimeStates[0]);
  runtime.stop();
});

test('different account scopes stay independent inside one provider lane', async () => {
  const jobs = [];
  const runtime = createLimitsRuntime({ limitProviders: ['mimo'] }, runtimeDeps({
    probeProvider: (_provider, _config, context) => {
      const job = deferred();
      jobs.push({ scope: context.scope, job });
      return job.promise;
    }
  }));

  const accountA = runtime.refresh({ provider: 'mimo', accountKey: 'A' }, 'edit');
  await waitFor(() => jobs.length === 1, 'account A dispatch');
  const accountB = runtime.refresh({ provider: 'mimo', accountKey: 'B' }, 'edit');
  jobs[0].job.resolve([providerRow('mimo', 'A', 'Account A')]);
  await accountA;
  await waitFor(() => jobs.length === 2, 'account B dispatch');
  jobs[1].job.resolve([providerRow('mimo', 'B', 'Account B')]);
  await accountB;

  assert.deepEqual(
    runtime.getSnapshot().providers.map((row) => row.accountKey).sort(),
    ['A', 'B']
  );
  runtime.stop();
});

test('probe events list every probe in flight by the account it is for', async () => {
  const events = [];
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    onEvent: (event) => events.push(event),
    probeProvider: async () => [providerRow('kimi', 'account', 'Kimi')]
  }));

  await runtime.refresh({ provider: 'kimi', accountKey: 'Key-1', credential: 'secret-cookie' }, 'credential-edit');
  await runtime.refresh({ provider: 'kimi' }, 'manual');

  const probes = events.map((event) => [event.type, event.probes]);
  assert.deepEqual(probes, [
    ['probe-start', [{ provider: 'kimi', account: { field: 'accountKey', value: 'key-1' } }]],
    ['probe-finish', []],
    ['probe-start', [{ provider: 'kimi', account: null }]],
    ['probe-finish', []]
  ]);
  assert.ok(!JSON.stringify(events).includes('secret-cookie'));
  runtime.stop();
});

test('diagnostic events expose queue state without leaking scoped credentials', async () => {
  const events = [];
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    onEvent: (event) => events.push(event),
    probeProvider: async () => [providerRow('kimi', 'account', 'Kimi')]
  }));

  await runtime.refresh({ provider: 'kimi', credential: 'secret-cookie' }, 'credential-edit');

  assert.deepEqual(events.map((event) => event.type), ['probe-start', 'probe-finish']);
  assert.ok(events.every((event) => event.provider === 'kimi'));
  assert.ok(events.every((event) => Number.isInteger(event.active) && Number.isInteger(event.queued)));
  assert.ok(!JSON.stringify(events).includes('secret-cookie'));
  await waitFor(() => runtime.getDiagnostics().active === 0, 'executor to become idle');
  const diagnostics = runtime.getDiagnostics();
  assert.equal(diagnostics.enabled, true);
  assert.equal(diagnostics.active, 0);
  assert.equal(diagnostics.maxConcurrency, 1);
  assert.equal(diagnostics.queued, 0);
  assert.deepEqual(diagnostics.providers[0], {
    provider: 'kimi',
    configured: true,
    active: false,
    pending: 0,
    accountCount: 1,
    retryAttempt: 0,
    retryAt: null,
    lastAttemptAt: diagnostics.providers[0].lastAttemptAt,
    lastSuccessAt: '2026-07-21T00:00:00.000Z',
    lastFailureCode: null,
    lastFailureDetail: null
  });
  assert.match(diagnostics.providers[0].lastAttemptAt, /^\d{4}-\d{2}-\d{2}T/);
  runtime.stop();
});

test('a throwing diagnostic observer cannot break collection', async () => {
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    onEvent: () => { throw new Error('observer failed'); },
    probeProvider: async () => [providerRow('kimi', 'account', 'Kimi')]
  }));

  const result = await runtime.refresh({ provider: 'kimi' }, 'manual');
  assert.equal(result.superseded, false);
  assert.equal(runtime.getSnapshot().providers[0].status, 'ok');
  runtime.stop();
});

test('a later account edit trails an active provider-wide job without discarding other accounts', async () => {
  const jobs = [];
  const runtime = createLimitsRuntime({ limitProviders: ['mimo'] }, runtimeDeps({
    probeProvider: (_provider, _config, context) => {
      const job = deferred();
      jobs.push({ scope: context.scope, job });
      return job.promise;
    }
  }));

  const full = runtime.refresh({ provider: 'mimo' }, 'manual');
  await waitFor(() => jobs.length === 1, 'full dispatch');
  const accountB = runtime.refresh({ provider: 'mimo', accountKey: 'B' }, 'edit');
  jobs[0].job.resolve([
    providerRow('mimo', 'A', 'Account A'),
    providerRow('mimo', 'B', 'Old B')
  ]);
  await full;
  await waitFor(() => jobs.length === 2, 'account B trailing dispatch');
  jobs[1].job.resolve([providerRow('mimo', 'B', 'New B')]);
  await accountB;

  const byKey = Object.fromEntries(runtime.getSnapshot().providers.map((row) => [row.accountKey, row]));
  assert.equal(byKey.A.accountLabel, 'Account A');
  assert.equal(byKey.B.accountLabel, 'New B');
  runtime.stop();
});

test('provider-wide pending work supersedes older account-scoped pending work', async () => {
  const jobs = [];
  const runtime = createLimitsRuntime({ limitProviders: ['claude', 'mimo'] }, runtimeDeps({
    probeProvider: (provider, _config, context) => {
      const job = deferred();
      jobs.push({ provider, scope: context.scope, job });
      return job.promise;
    }
  }));

  const blocker = runtime.refresh({ provider: 'claude' }, 'manual');
  await waitFor(() => jobs.length === 1, 'executor blocker');
  const account = runtime.refresh({ provider: 'mimo', accountKey: 'A' }, 'edit');
  const full = runtime.refresh({ provider: 'mimo' }, 'manual');
  assert.equal((await account).superseded, true);
  jobs[0].job.resolve([providerRow('claude', 'claude', 'Claude')]);
  await blocker;
  await waitFor(() => jobs.length === 2, 'provider-wide MiMo dispatch');
  assert.deepEqual(jobs[1].scope, { provider: 'mimo' });
  jobs[1].job.resolve([providerRow('mimo', 'A', 'Account A')]);
  await full;
  assert.equal(jobs.length, 2);
  runtime.stop();
});

test('the shared limits executor runs up to its configured bound', async () => {
  const jobs = [];
  let active = 0;
  let maximum = 0;
  const runtime = createLimitsRuntime({ limitProviders: ['claude', 'kimi', 'mimo'] }, runtimeDeps({
    maxConcurrency: 2,
    probeProvider: (provider) => {
      active += 1;
      maximum = Math.max(maximum, active);
      const job = deferred();
      jobs.push({ provider, job });
      return job.promise.finally(() => { active -= 1; });
    }
  }));

  const refresh = runtime.refresh({}, 'manual');
  await waitFor(() => jobs.length === 2, 'first bounded provider batch');
  assert.equal(active, 2);
  jobs[0].job.resolve([providerRow(jobs[0].provider, 'one', 'One')]);
  await waitFor(() => jobs.length === 3, 'next provider dispatch');
  jobs[1].job.resolve([providerRow(jobs[1].provider, 'two', 'Two')]);
  jobs[2].job.resolve([providerRow(jobs[2].provider, 'three', 'Three')]);
  await refresh;

  assert.equal(maximum, 2);
  runtime.stop();
});

test('a provider lane stays serial while other providers use executor capacity', async () => {
  const jobs = [];
  const activeByProvider = new Map();
  let sameProviderOverlap = false;
  const runtime = createLimitsRuntime({ limitProviders: ['claude', 'kimi'] }, runtimeDeps({
    maxConcurrency: 2,
    probeProvider: (provider, _config, context) => {
      const active = (activeByProvider.get(provider) || 0) + 1;
      activeByProvider.set(provider, active);
      if (active > 1) sameProviderOverlap = true;
      const job = deferred();
      jobs.push({ provider, reason: context.reason, job });
      return job.promise.finally(() => activeByProvider.set(provider, active - 1));
    }
  }));

  const firstClaude = runtime.refresh({ provider: 'claude' }, 'manual');
  const kimi = runtime.refresh({ provider: 'kimi' }, 'manual');
  await waitFor(() => jobs.length === 2, 'cross-provider concurrency');
  const secondClaude = runtime.refresh({ provider: 'claude' }, 'credential-save');
  assert.equal((await firstClaude).superseded, true);
  assert.equal(jobs.filter((job) => job.provider === 'claude').length, 1);

  jobs.find((job) => job.provider === 'claude').job.resolve([providerRow('claude', 'old', 'Old')]);
  await waitFor(() => jobs.filter((job) => job.provider === 'claude').length === 2, 'trailing Claude dispatch');
  jobs.find((job) => job.provider === 'kimi').job.resolve([providerRow('kimi', 'kimi', 'Kimi')]);
  jobs.filter((job) => job.provider === 'claude')[1].job.resolve([providerRow('claude', 'new', 'New')]);
  await Promise.all([kimi, secondClaude]);

  assert.equal(sameProviderOverlap, false);
  runtime.stop();
});

test('a fast provider publishes before a slower provider finishes', async () => {
  const jobs = new Map();
  const updates = [];
  const runtime = createLimitsRuntime({ limitProviders: ['claude', 'kimi'] }, runtimeDeps({
    maxConcurrency: 2,
    onUpdate: (summary) => updates.push(summary.providers.map((row) => row.provider)),
    probeProvider: (provider) => {
      const job = deferred();
      jobs.set(provider, job);
      return job.promise;
    }
  }));

  const refresh = runtime.refresh({}, 'manual');
  await waitFor(() => jobs.size === 2, 'parallel provider dispatches');
  jobs.get('kimi').resolve([providerRow('kimi', 'kimi', 'Kimi')]);
  await waitFor(() => updates.some((providers) => providers.includes('kimi')), 'incremental Kimi publication');
  assert.equal(updates.at(-1).includes('claude'), false);
  jobs.get('claude').resolve([providerRow('claude', 'claude', 'Claude')]);
  await refresh;
  assert.deepEqual(runtime.getSnapshot().providers.map((row) => row.provider).sort(), ['claude', 'kimi']);
  runtime.stop();
});

test('a quota row refresh during a cooldown or a failed probe reports why nothing new is coming', async () => {
  const { limitRefreshOutcome } = require('../../src/electron/deviceRuntimeCoordinator');
  const clock = fakeClock(10_000);
  let mode = 'rate-limited';
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: () => 0,
    probeProvider: async (_provider, _config, context) => {
      if (mode === 'throws') throw new Error('socket hang up');
      if (mode === 'rate-limited') {
        context.onRetryAfter(30_000);
        return [{ provider: 'kimi', status: 'sourceRateLimited', windows: [] }];
      }
      return [providerRow('kimi', 'account', 'Kimi')];
    }
  }));

  await runtime.refresh({ provider: 'kimi' }, 'interval');
  // The row button's reason does not bypass a provider's Retry-After.
  assert.deepEqual(limitRefreshOutcome(await runtime.refresh({ provider: 'kimi', accountKey: 'account' }, 'account-panel')), {
    ok: false, reason: 'cooldown', retryAt: new Date(40_000).toISOString()
  });
  clock.advance(30_000);
  mode = 'ok';
  await waitFor(() => runtime.getSnapshot().providers.some((row) => row.status === 'ok'), 'cooldown retry');
  assert.deepEqual(limitRefreshOutcome(await runtime.refresh({ provider: 'kimi', accountKey: 'account' }, 'account-panel')), { ok: true });
  mode = 'throws';
  const failed = limitRefreshOutcome(await runtime.refresh({ provider: 'kimi', accountKey: 'account' }, 'account-panel'));
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'failed');
  runtime.stop();
  assert.deepEqual(limitRefreshOutcome(false), { ok: false, reason: 'unavailable' });
});

test('Retry-After defers the provider retry and manual refresh does not bypass it', async () => {
  const clock = fakeClock(10_000);
  const calls = [];
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: () => 0,
    probeProvider: async (_provider, _config, context) => {
      calls.push(context.reason);
      if (calls.length === 1) {
        context.onRetryAfter(30_000);
        return [{ provider: 'kimi', status: 'sourceRateLimited', windows: [] }];
      }
      return [providerRow('kimi', 'account', 'Kimi')];
    }
  }));

  await runtime.refresh({ provider: 'kimi' }, 'interval');
  assert.deepEqual(clock.delays(), [30_000]);
  const manual = await runtime.refresh({ provider: 'kimi' }, 'manual');
  assert.equal(manual.deferred, true);
  assert.equal(calls.length, 1);
  clock.advance(29_999);
  assert.equal(calls.length, 1);
  clock.advance(1);
  await waitFor(() => calls.length === 2, 'Retry-After dispatch');
  assert.deepEqual(calls, ['interval', 'retry']);
  assert.deepEqual(clock.delays(), []);
  runtime.stop();
});

test('transient failures use exponential jittered backoff and reset after success', async () => {
  const clock = fakeClock(0);
  let calls = 0;
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    retryBaseMs: 1_000,
    retryMaxMs: 10_000,
    random: () => 0,
    probeProvider: async () => {
      calls += 1;
      if (calls < 3) return [{ provider: 'kimi', status: 'unavailable', windows: [] }];
      return [providerRow('kimi', 'account', 'Kimi')];
    }
  }));

  await runtime.refresh({ provider: 'kimi' }, 'interval');
  assert.deepEqual(clock.delays(), [500]);
  clock.advance(500);
  await waitFor(() => calls === 2, 'first retry');
  assert.deepEqual(clock.delays(), [1_000]);
  clock.advance(1_000);
  await waitFor(() => calls === 3, 'second retry');
  assert.deepEqual(clock.delays(), []);
  runtime.stop();
});

test('credential and account lifecycle changes clear an old provider cooldown', async () => {
  for (const reason of [
    'credential-save',
    'account-added',
    'account-state',
    'system-account-switch',
    'settings-change'
  ]) {
    const clock = fakeClock(0);
    const calls = [];
    const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      random: () => 0,
      probeProvider: async (_provider, _config, context) => {
        calls.push(context.reason);
        if (calls.length === 1) {
          context.onRetryAfter(60_000);
          return [{ provider: 'kimi', status: 'sourceRateLimited', windows: [] }];
        }
        return [providerRow('kimi', 'new', 'New credential')];
      }
    }));

    await runtime.refresh({ provider: 'kimi' }, 'interval');
    assert.deepEqual(clock.delays(), [60_000], reason);
    await runtime.refresh({ provider: 'kimi', accountKey: 'new' }, reason);
    assert.deepEqual(calls, ['interval', reason], reason);
    assert.deepEqual(clock.delays(), [], reason);
    runtime.stop();
  }
});

test('a transient failure retains matching lastGood windows with the latest status', async () => {
  const results = [
    [providerRow('kimi', 'account', 'Kimi', { updatedAt: '2026-07-21T00:00:00.000Z' })],
    [{ provider: 'kimi', status: 'unavailable', updatedAt: '2026-07-21T00:05:00.000Z', windows: [] }]
  ];
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    probeProvider: async () => results.shift()
  }));

  await runtime.refresh({ provider: 'kimi' }, 'startup');
  await runtime.refresh({ provider: 'kimi' }, 'interval');
  const row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'unavailable');
  assert.equal(row.updatedAt, '2026-07-21T00:00:00.000Z');
  assert.equal(row.windows.length, 1);
  runtime.stop();
});

test('a generic cache invalidation cannot clear known accounts in a provider lane', async (t) => {
  const seed = providerRow('cursor', 'account', 'Cursor', {
    windows: [{ kind: 'billing', label: 'Cursor Models', usedPercent: 0 }]
  });
  const runtime = createLimitsRuntime({
    limitProviders: ['cursor'], previousLimits: { providers: [seed] }
  }, runtimeDeps({
    autoRetry: false,
    probeProvider: async () => [{
      provider: 'cursor', status: 'unavailable', windows: [],
      invalidateCachedWindowLabels: ['Cursor Models']
    }]
  }));
  t.after(() => runtime.stop());
  const before = runtime.getSnapshot().providers[0];
  await runtime.refresh({ provider: 'cursor' }, 'interval');
  assert.equal(runtime.getSnapshot().providers[0].status, 'unavailable');
  assert.deepEqual(runtime.getSnapshot().providers[0].windows, before.windows);
});

test('a Codex source-rate-limited response retains the last known quota windows', async () => {
  const results = [
    [providerRow('codex', 'account', 'Plus', { updatedAt: '2026-07-21T00:00:00.000Z' })],
    [providerRow('codex', 'account', 'Plus', {
      status: 'sourceRateLimited',
      updatedAt: '2026-07-21T00:05:00.000Z',
      windows: []
    })]
  ];
  const runtime = createLimitsRuntime({ limitProviders: ['codex'] }, runtimeDeps({
    probeProvider: async () => results.shift()
  }));

  await runtime.refresh({ provider: 'codex' }, 'startup');
  await runtime.refresh({ provider: 'codex' }, 'interval');
  const row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'sourceRateLimited');
  assert.equal(row.updatedAt, '2026-07-21T00:00:00.000Z');
  assert.equal(row.windows.length, 1);
  runtime.stop();
});

test('a mixed full result marks an expected missing identity unavailable without losing its lastGood', async () => {
  const results = [
    [providerRow('mimo', 'A', 'Account A'), providerRow('mimo', 'B', 'Account B')],
    [providerRow('mimo', 'A', 'Account A')]
  ];
  const runtime = createLimitsRuntime({ limitProviders: ['mimo'] }, runtimeDeps({
    probeProvider: async () => results.shift()
  }));

  await runtime.refresh({ provider: 'mimo' }, 'startup');
  await runtime.refresh({ provider: 'mimo' }, 'interval');
  const byKey = Object.fromEntries(runtime.getSnapshot().providers.map((row) => [row.accountKey, row]));
  assert.equal(byKey.A.status, 'ok');
  assert.equal(byKey.B.status, 'unavailable');
  assert.equal(byKey.B.windows.length, 1);
  runtime.stop();
});

test('an explicit identity removal drops a disappeared automatic account without publishing a marker', async () => {
  const uploadDeferrals = [];
  const results = [
    [providerRow('mimo', 'A', 'Account A'), providerRow('mimo', 'B', 'Account B')],
    [providerRow('mimo', 'A', 'Account A'), { provider: 'mimo', accountKey: 'B', removed: true }]
  ];
  const runtime = createLimitsRuntime({ limitProviders: ['mimo'] }, runtimeDeps({
    probeProvider: async () => results.shift(),
    onUpdate: (_summary, { deferUpload }) => uploadDeferrals.push(deferUpload)
  }));

  await runtime.refresh({ provider: 'mimo' }, 'startup');
  await runtime.refresh({ provider: 'mimo' }, 'interval');
  assert.deepEqual(runtime.getSnapshot().providers.map((row) => row.accountKey), ['A']);
  assert.equal(JSON.stringify(runtime.getSnapshot()).includes('removed'), false);
  assert.deepEqual(uploadDeferrals, [false, true, false]);
  runtime.stop();
});

test('a repeated keyless notConfigured result can be batched after the prior quota clears', async (t) => {
  const uploadDeferrals = [];
  const notConfigured = { provider: 'deepseek', source: 'api', status: 'notConfigured', windows: [] };
  const results = [[providerRow('deepseek', '', '')], [notConfigured], [notConfigured]];
  const runtime = createLimitsRuntime({ limitProviders: ['deepseek'] }, runtimeDeps({
    probeProvider: async () => results.shift(),
    onUpdate: (_summary, { deferUpload }) => uploadDeferrals.push(deferUpload)
  }));
  t.after(() => runtime.stop());

  await runtime.refresh({ provider: 'deepseek' }, 'startup');
  await runtime.refresh({ provider: 'deepseek' }, 'interval');
  await runtime.refresh({ provider: 'deepseek' }, 'interval');
  assert.equal(runtime.getSnapshot().providers[0].status, 'notConfigured');
  assert.deepEqual(uploadDeferrals, [false, true, false, true]);
});

test('a superseded Ollama identity lookup cannot consume the accepted account removal', async (t) => {
  const { hashKey } = require('../../src/shared/hashKey');
  let at = Date.parse('2026-10-25T00:00:00Z');
  let identityPending = false;
  const key = 'fixture-ollama-superseded-identity';
  const runtime = createLimitsRuntime({ limitProviders: ['ollama'], ollamaApiKey: key }, runtimeDeps({
    autoRetry: false,
    env: {},
    now: () => at,
    fetch: async (url, init) => {
      if (String(url).endsWith('/api/balance')) {
        return { ok: true, status: 200, json: async () => ({ included: { balance_usd: 40, allowance_usd: 60 } }) };
      }
      if (at === Date.parse('2026-10-25T00:00:00Z')) {
        return { ok: true, status: 200, json: async () => ({ Email: 'fixture@example.com', Plan: 'pro' }) };
      }
      identityPending = true;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('superseded'), { name: 'AbortError' })), { once: true });
      });
    }
  }));
  t.after(() => runtime.stop());

  await runtime.refresh({ provider: 'ollama' }, 'manual');
  assert.equal(runtime.getSnapshot().providers[0].accountKey, hashKey('ollama', 'fixture@example.com'));
  at += 6 * 60 * 60 * 1000 + 1;
  const superseded = runtime.refresh({ provider: 'ollama' }, 'manual');
  await waitFor(() => identityPending, 'expired identity lookup');
  const trailing = runtime.refresh({ provider: 'ollama' }, 'manual');
  assert.equal((await superseded).superseded, true);
  await trailing;

  const rows = runtime.getSnapshot().providers;
  assert.equal(rows.length, 1, 'the last accepted email identity must be retired even after a discarded lookup');
  assert.equal(rows[0].accountKey, hashKey('ollama', `api-key:${key}`));
  assert.equal(rows[0].status, 'ok');
  assert.equal(rows[0].windows[0].remaining, 40);
  assert.equal(JSON.stringify(rows).includes('removed'), false, 'control rows never enter the snapshot');
});

test('a new identity failure never retains the removed identity windows', async () => {
  const results = [
    [providerRow('mimo', 'A', 'Account A')],
    [{ provider: 'mimo', status: 'unavailable', windows: [] }]
  ];
  const runtime = createLimitsRuntime({ limitProviders: ['mimo'] }, runtimeDeps({
    probeProvider: async () => results.shift()
  }));

  await runtime.refresh({ provider: 'mimo', accountKey: 'A' }, 'startup');
  runtime.clear({ provider: 'mimo', accountKey: 'A' }, 'identity-switch');
  await runtime.refresh({ provider: 'mimo', accountKey: 'B' }, 'identity-switch');
  const row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'unavailable');
  assert.equal(row.windows.length, 0);
  runtime.stop();
});

test('clearing an identity removes old windows synchronously and blocks late commit', async () => {
  const job = deferred();
  const runtime = createLimitsRuntime({ limitProviders: ['mimo'] }, runtimeDeps({
    probeProvider: () => job.promise
  }));

  const pending = runtime.refresh({ provider: 'mimo', accountKey: 'A' }, 'edit');
  await waitFor(() => true);
  runtime.clear({ provider: 'mimo', accountKey: 'A' }, 'logout');
  assert.deepEqual(runtime.getSnapshot().providers, []);
  job.resolve([providerRow('mimo', 'A', 'Old account')]);
  assert.equal((await pending).superseded, true);
  assert.deepEqual(runtime.getSnapshot().providers, []);
  runtime.stop();
});

test('replacing a MiMo membership clears only that member, not the console balance', () => {
  const member = providerRow('mimo', 'member-A', 'Membership');
  const consoleAccount = providerRow('mimo', 'console-B', 'Pay-as-you-go', {
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 9, currency: 'CNY' }]
  });
  const runtime = createLimitsRuntime({
    limitProviders: ['mimo'],
    previousLimits: { providers: [member, consoleAccount] }
  }, runtimeDeps());

  runtime.clear({ provider: 'mimo', accountKey: 'member-A' }, 'credential-save');
  assert.deepEqual(runtime.getSnapshot().providers.map((row) => row.accountKey), ['console-B']);
  assert.equal(runtime.getSnapshot().providers[0].windows[0].remaining, 9);
  runtime.stop();
});

test('a never-resolving adapter times out logically and receives an aborted signal', async () => {
  let signal;
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    providerPhysicalBoundMs: () => 5,
    probeProvider: (_provider, _config, context) => {
      signal = context.signal;
      return new Promise(() => {});
    }
  }));

  const result = await runtime.refresh({ provider: 'kimi' }, 'manual');
  assert.equal(result.superseded, false);
  assert.equal(signal.aborted, true);
  assert.equal(runtime.getSnapshot().providers[0].status, 'error');
  runtime.stop();
});

test('stop invalidates a cold-start dispatch before its late result can publish', async () => {
  const job = deferred();
  const updates = [];
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'] }, runtimeDeps({
    onUpdate: (summary) => updates.push(summary),
    probeProvider: () => job.promise
  }));

  const pending = runtime.refresh({ provider: 'kimi' }, 'startup');
  await waitFor(() => updates.length >= 1, 'initial publication');
  runtime.stop();
  job.resolve([providerRow('kimi', 'account', 'Late')]);
  assert.equal((await pending).superseded, true);
  assert.equal(updates.some((summary) => summary.providers.some((row) => row.accountLabel === 'Late')), false);
});

test('reconfigure removes providers immediately, adds them with a scoped refresh, and disable clears all rows', async () => {
  const calls = [];
  const runtime = createLimitsRuntime({ limitProviders: ['claude', 'kimi'] }, runtimeDeps({
    probeProvider: async (provider) => {
      calls.push(provider);
      return [providerRow(provider, provider, provider)];
    }
  }));

  await runtime.refresh({}, 'startup');
  runtime.reconfigure({ limitProviders: ['claude'] });
  assert.deepEqual(runtime.getSnapshot().providers.map((row) => row.provider), ['claude']);
  runtime.reconfigure({ limitProviders: ['claude', 'kimi'] });
  await waitFor(() => calls.filter((provider) => provider === 'kimi').length === 2, 'new provider refresh');
  assert.deepEqual(runtime.getSnapshot().providers.map((row) => row.provider).sort(), ['claude', 'kimi']);
  runtime.reconfigure({ limitsEnabled: false });
  assert.deepEqual(runtime.getSnapshot().providers, []);
  runtime.stop();
});

test('limitsRefreshMs reconfigures only one runtime timer using elapsed cadence', async () => {
  const clock = fakeClock(1_000);
  let calls = 0;
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'], limitsRefreshMs: 120_000 }, runtimeDeps({
    autoStart: true,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    probeProvider: async () => {
      calls += 1;
      return [providerRow('kimi', 'account', 'Kimi')];
    }
  }));

  await waitFor(() => calls === 1, 'startup refresh');
  assert.deepEqual(clock.delays(), [120_000]);
  clock.jump(90_000);
  runtime.reconfigure({ limitsRefreshMs: 60_000 });
  await waitFor(() => calls === 2, 'overdue shortened cadence refresh');
  assert.deepEqual(clock.delays(), [60_000]);

  runtime.reconfigure({ limitsRefreshMs: 300_000 });
  assert.deepEqual(clock.delays(), [300_000]);
  clock.advance(299_999);
  assert.equal(calls, 2);
  clock.advance(1);
  await waitFor(() => calls === 3, 'rescheduled interval refresh');
  assert.deepEqual(clock.delays(), [300_000]);
  runtime.stop();
});

function burnRateRuntime(clock, usedPercent, overrides = {}, config = {}) {
  const calls = [];
  const runtime = createLimitsRuntime(
    { limitProviders: ['claude', 'kimi'], limitsRefreshMode: 'adaptive', ...config },
    runtimeDeps({
      autoStart: true,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      probeProvider: async (provider, _config, context) => {
        calls.push({ provider, reason: context.reason, scope: context.scope });
        return [providerRow(provider, 'acct', 'Account', {
          updatedAt: new Date(clock.now()).toISOString(),
          windows: [{ kind: 'session', label: '5-hour', usedPercent: usedPercent(provider) }]
        })];
      },
      ...overrides
    })
  );
  return { calls, runtime };
}

// A quota burning 20 points per 5-minute interval has 12 left, so it runs out in
// three minutes. Waiting a full base interval would show that 12% right up to
// the moment it became 0; the early probe bounds the error to the floor instead.
test('a burning quota gets an early provider-scoped refresh before the base interval', async () => {
  const clock = fakeClock(1_000);
  const used = { claude: 68, kimi: 10 };
  const { calls, runtime } = burnRateRuntime(clock, (provider) => used[provider]);

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    assert.deepEqual(clock.delays(), [300_000]);

    used.claude = 88;
    used.kimi = 20;
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');
    // Only the claude lane is close enough to exhaustion to earn one: kimi burned
    // the same 10 points but has 80% left, so the base cadence still covers it.
    assert.deepEqual(clock.delays(), [60_000, 300_000]);

    clock.advance(60_000);
    await waitFor(() => calls.length === 5, 'burn-rate refresh');
    assert.equal(calls[4].provider, 'claude');
    assert.equal(calls[4].reason, 'burn-rate');
    assert.equal(calls[4].scope.provider, 'claude');
    assert.equal(calls[4].scope.accountKey, 'acct');
  } finally {
    runtime.stop();
  }
  assert.deepEqual(clock.delays(), []);
});

test('adaptive Antigravity refresh reads the local CLI again before the base interval', async t => {
  const clock = fakeClock(1_000);
  let remainingFraction = 0.32;
  let cliReads = 0;
  const events = [];
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], limitsRefreshMode: 'adaptive' }, runtimeDeps({
    autoStart: true,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onEvent: event => events.push(event),
    antigravityCliQuota: async () => {
      cliReads += 1;
      return { windows: [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction }] };
    },
    antigravityProbe: async () => assert.fail('healthy CLI must skip RPC')
  }));
  t.after(() => runtime.stop());
  const reading = () => runtime.getSnapshot().providers[0];
  await waitFor(() => reading()?.windows[0]?.remainingPercent === 32, 'initial CLI quota');
  remainingFraction = 0.12;
  clock.advance(300_000);
  await waitFor(() => reading()?.windows[0]?.remainingPercent === 12, 'second CLI quota');
  assert.deepEqual(clock.delays(), [60_000, 300_000]);

  remainingFraction = 0.08;
  clock.advance(60_000);
  await waitFor(() => events.some(event => event.type === 'probe-finish' && event.reason === 'burn-rate'), 'adaptive probe');
  assert.deepEqual([cliReads, reading()?.source, reading()?.status, reading()?.windows[0]?.remainingPercent], [3, 'cli', 'ok', 8]);
});

test('Antigravity retries a cached CLI reset while RPC quota is also cached', async t => {
  const clock = fakeClock(1_000);
  const events = [];
  let cliMode = 'absent';
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' }, runtimeDeps({
    autoStart: true,
    autoRetry: false,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onEvent: event => events.push(event),
    antigravityCliQuota: async () => {
      if (cliMode === 'absent') return null;
      if (cliMode === 'offline') throw new Error('CLI offline');
      return { windows: [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction: 0.75,
        resetTime: new Date(clock.now() + 90_000).toISOString() }] };
    },
    antigravityProbe: async () => {
      if (cliMode === 'offline') throw Object.assign(new Error('RPC offline'), { sourceFailures: new Map() });
      return { accountEmail: 'local@example.com', windows: [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction: 0.5 }] };
    }
  }));
  t.after(() => runtime.stop());
  await waitFor(() => runtime.getSnapshot().providers.some(row => row.source === 'rpc'), 'initial named RPC quota');
  cliMode = 'live';
  clock.jump(60_000);
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  cliMode = 'offline';
  clock.jump(60_000);
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  assert.deepEqual(runtime.getSnapshot().providers.map(row => `${row.source}:${row.status}`).sort(), [
    'cli:unavailable', 'rpc:unavailable'
  ]);
  assert.ok(clock.delays().includes(60_000), 'the cached CLI reset timer is scheduled');

  cliMode = 'live';
  clock.advance(60_000);
  await new Promise(setImmediate);
  assert.ok(events.some(event => event.type === 'probe-finish' && event.reason === 'reset-boundary'));
  assert.deepEqual(runtime.getSnapshot().providers.map(row => `${row.source}:${row.status}`), ['cli:ok']);
});

// A provider lane is latest-wins, so scheduling a scope whose probe is still
// running aborts that probe. A provider slower than the 60s floor would publish
// nothing at all and only emit cancelled requests, which is worse than the base
// cadence it replaced.
test('a probe slower than the floor is never superseded by the next urgency tick', async () => {
  const clock = fakeClock(1_000);
  const used = { claude: 68, kimi: 10 };
  const aborted = [];
  let release = null;
  const { calls, runtime } = burnRateRuntime(clock, (provider) => used[provider], {
    probeProvider: async (provider, _config, context) => {
      calls.push({ provider, reason: context.reason });
      const rows = [providerRow(provider, 'acct', 'Account', {
        updatedAt: new Date(clock.now()).toISOString(),
        windows: [{ kind: 'session', label: '5-hour', usedPercent: used[provider] }]
      })];
      if (context.reason !== 'burn-rate') return rows;
      return new Promise((resolve, reject) => {
        context.signal?.addEventListener('abort', () => {
          aborted.push(provider);
          reject(new Error('aborted'));
        });
        release = () => resolve(rows);
      });
    }
  });

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    used.claude = 88;
    used.kimi = 20;
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');

    clock.advance(60_000);
    await waitFor(() => calls.length === 5, 'burn-rate probe');
    assert.equal(calls[4].reason, 'burn-rate');
    // The probe is still running. No second urgency probe may be armed for it.
    assert.equal(clock.delays().includes(60_000), false);

    clock.advance(120_000);
    assert.equal(calls.length, 5);
    assert.deepEqual(aborted, []);

    release();
    await waitFor(
      () => clock.delays().some((delay) => delay < 300_000),
      'urgency re-armed after settle'
    );
  } finally {
    release?.();
    runtime.stop();
  }
});

// Lanes are per provider and the executor is concurrent, so one provider holding
// a probe open must not push another past its own deadline.
test('a second provider still fires while the first urgency probe is in flight', async () => {
  const clock = fakeClock(1_000);
  const used = { claude: 60, kimi: 60 };
  let release = null;
  const { calls, runtime } = burnRateRuntime(clock, (provider) => used[provider], {
    probeProvider: async (provider, _config, context) => {
      calls.push({ provider, reason: context.reason });
      const rows = [providerRow(provider, 'acct', 'Account', {
        updatedAt: new Date(clock.now()).toISOString(),
        windows: [{ kind: 'session', label: '5-hour', usedPercent: used[provider] }]
      })];
      if (context.reason !== 'burn-rate' || provider !== 'claude') return rows;
      return new Promise((resolve) => { release = () => resolve(rows); });
    }
  });

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    // claude runs out in 128s (floored to a 60s deadline), kimi in 300s (75s).
    used.claude = 88;
    used.kimi = 80;
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');
    assert.deepEqual(clock.delays(), [60_000, 300_000]);

    clock.advance(60_000);
    await waitFor(() => calls.length === 5, 'claude burn-rate probe');
    assert.equal(calls[4].provider, 'claude');
    // claude is still running, so the next timer belongs to kimi, 15s away.
    assert.equal(clock.delays().includes(15_000), true);

    clock.advance(15_000);
    await waitFor(() => calls.length === 6, 'kimi burn-rate probe');
    assert.equal(calls[5].provider, 'kimi');
    assert.equal(calls[5].reason, 'burn-rate');
  } finally {
    release?.();
    runtime.stop();
  }
});

// previousLimits seeds lastGood rows that can be hours old, and a failed probe
// republishes them under the failure status. Sampling one would date an offline
// session's consumption to startup and invent an enormous burn rate.
test('a retained row from a failed probe never becomes the burn-rate baseline', async () => {
  const clock = fakeClock(1_000);
  const previousLimits = {
    providers: [providerRow('claude', 'acct', 'Account', {
      updatedAt: '2026-08-13T00:00:00.000Z',
      windows: [{ kind: 'session', label: '5-hour', usedPercent: 30 }]
    })]
  };
  let attempt = 0;
  const calls = [];
  const runtime = createLimitsRuntime(
    { limitProviders: ['claude'], limitsRefreshMode: 'adaptive', previousLimits },
    runtimeDeps({
      autoStart: true,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      autoRetry: false,
      probeProvider: async (provider, _config, context) => {
        calls.push(context.reason);
        attempt += 1;
        if (attempt === 1) throw new Error('offline');
        return [providerRow(provider, 'acct', 'Account', {
          updatedAt: new Date(clock.now()).toISOString(),
          windows: [{ kind: 'session', label: '5-hour', usedPercent: 70 }]
        })];
      }
    })
  );

  try {
    await waitFor(() => calls.length === 1, 'failed startup probe');
    clock.advance(60_000);
    await runtime.refresh({ provider: 'claude' }, 'manual');
    // 30% -> 70% spans the offline gap, not the minute between these two probes,
    // so the successful row is the first baseline and no rate exists yet. Only
    // the base interval stays armed.
    assert.deepEqual(clock.delays(), [240_000]);
  } finally {
    runtime.stop();
  }
});

test('partial cached quotas retry without becoming a burn-rate baseline', async () => {
  const clock = fakeClock(1_000);
  const calls = [];
  const events = [];
  const included = (usedPercent) => ({ kind: 'weekly', label: 'Included usage', usedPercent });
  const team = (usedPercent) => ({ kind: 'billing', label: 'Team pool', usedPercent });
  const previous = providerRow('cursor', 'acct', 'Account', { windows: [included(30), team(10)] });
  const runtime = createLimitsRuntime({
    limitProviders: ['cursor'], limitsRefreshMode: 'adaptive', previousLimits: { providers: [previous] }
  }, runtimeDeps({
    autoStart: true,
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    retryBaseMs: 60_000, random: () => 0.5,
    onEvent: (event) => events.push(event),
    probeProvider: async (provider, _config, context) => {
      calls.push(context.reason);
      const partial = calls.length === 1;
      return [{
        ...providerRow(provider, 'acct', 'Account', {
          updatedAt: new Date(clock.now()).toISOString(),
          windows: partial ? [team(75)] : [included(88), team(90)]
        }),
        ...(partial ? { invalidateCachedWindowLabels: ['Cursor Models', 'Other Models'] } : {})
      }];
    }
  }));
  try {
    await waitFor(() => events.some((event) => event.type === 'retry-scheduled'), 'partial-result retry');
    const partial = runtime.getSnapshot().providers[0];
    assert.equal(partial.status, 'unavailable');
    assert.equal(partial.updatedAt, previous.updatedAt);
    assert.deepEqual(partial.windows.map((window) => [window.label, window.usedPercent]), [['Included usage', 30], ['Team pool', 75]]);
    clock.advance(60_000);
    await waitFor(() => runtime.getSnapshot().providers[0]?.status === 'ok', 'retry recovery');
    assert.deepEqual(calls, ['startup', 'retry']);
    // Neither the persisted included quota nor the partially refreshed team
    // quota is a fresh baseline. Recovery starts sampling, without an early
    // urgency refresh inferred from the gap before it.
    assert.deepEqual(clock.delays(), [240_000]);
    assert.equal(runtime.getSnapshot().providers[0].updatedAt, new Date(clock.now()).toISOString());
  } finally {
    runtime.stop();
  }
});

// Any provider committing rebuilds the whole snapshot, which still holds the
// persisted rows of providers that have not answered yet. Sampling one of those
// would date a previous session's usage to now and invent a huge burn rate.
test('a seeded row is never sampled because another provider committed first', async () => {
  const clock = fakeClock(1_000);
  const previousLimits = {
    providers: [
      providerRow('claude', 'acct', 'Account', { windows: [{ kind: 'session', label: '5-hour', usedPercent: 30 }] }),
      providerRow('kimi', 'acct', 'Account', { windows: [{ kind: 'session', label: '5-hour', usedPercent: 20 }] })
    ]
  };
  const used = { claude: 32, kimi: 60 };
  const calls = [];
  const runtime = createLimitsRuntime(
    { limitProviders: ['claude', 'kimi'], limitsRefreshMode: 'adaptive', previousLimits },
    runtimeDeps({
      autoStart: true,
      maxConcurrency: 1,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      probeProvider: async (provider) => {
        calls.push(provider);
        // Claude answers first and rebuilds the snapshot while kimi still shows
        // its seed; kimi then answers a minute later, 20% -> 60%.
        if (provider === 'kimi') clock.jump(60_000);
        return [providerRow(provider, 'acct', 'Account', {
          updatedAt: new Date(clock.now()).toISOString(),
          windows: [{ kind: 'session', label: '5-hour', usedPercent: used[provider] }]
        })];
      }
    })
  );

  try {
    await waitFor(() => calls.length === 2, 'both startup probes');
    assert.deepEqual(calls, ['claude', 'kimi']);
    assert.deepEqual(clock.delays(), [240_000]);
  } finally {
    runtime.stop();
  }
});

// An intent superseded by another refresh resolves its promise at once while the
// physical probe keeps running, so inFlight alone would clear early and let the
// next urgency tick abort a probe that another reason had legitimately started.
test('an urgency tick never aborts a probe another reason is still running', async () => {
  const clock = fakeClock(1_000);
  const used = { claude: 68, kimi: 10 };
  const aborted = [];
  const started = [];
  let releaseAccount = null;
  const { calls, runtime } = burnRateRuntime(clock, (provider) => used[provider], {
    probeProvider: async (provider, _config, context) => {
      calls.push({ provider, reason: context.reason });
      started.push(context.reason);
      const rows = [providerRow(provider, 'acct', 'Account', {
        updatedAt: new Date(clock.now()).toISOString(),
        windows: [{ kind: 'session', label: '5-hour', usedPercent: used[provider] }]
      })];
      if (context.reason !== 'burn-rate' && context.reason !== 'account-state') return rows;
      return new Promise((resolve) => {
        context.signal?.addEventListener('abort', () => aborted.push(context.reason));
        if (context.reason === 'account-state') releaseAccount = () => resolve(rows);
      });
    }
  });

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    used.claude = 88;
    used.kimi = 20;
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');

    clock.advance(60_000);
    await waitFor(() => started.includes('burn-rate'), 'burn-rate probe');
    // Supersedes the burn-rate intent, so its promise settles while this probe runs.
    void runtime.refresh({ provider: 'claude', accountKey: 'acct' }, 'account-state');
    await waitFor(() => started.includes('account-state'), 'account refresh probe');

    clock.advance(120_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(aborted.includes('account-state'), false);
    assert.equal(started.filter((reason) => reason === 'burn-rate').length, 1);
  } finally {
    releaseAccount?.();
    runtime.stop();
  }
});

// A tick can land while the executor is saturated, so the lane is not active yet
// but already holds queued work for this scope. Superseding it would replace a
// real account refresh with a scheduler optimisation.
test('an urgency tick never supersedes a refresh already queued for its scope', async () => {
  const clock = fakeClock(1_000);
  const used = { claude: 60, kimi: 10 };
  const started = [];
  let releaseKimi = null;
  const { calls, runtime } = burnRateRuntime(clock, (provider) => used[provider], {
    probeProvider: async (provider, _config, context) => {
      calls.push({ provider, reason: context.reason });
      started.push(`${provider}:${context.reason}`);
      const rows = [providerRow(provider, 'acct', 'Account', {
        updatedAt: new Date(clock.now()).toISOString(),
        windows: [{ kind: 'session', label: '5-hour', usedPercent: used[provider] }]
      })];
      if (provider !== 'kimi' || context.reason !== 'manual') return rows;
      return new Promise((resolve) => { releaseKimi = () => resolve(rows); });
    }
  });

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    used.claude = 88;
    used.kimi = 20;
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');

    // Occupies the single executor slot, so claude's own refresh can only queue.
    void runtime.refresh({ provider: 'kimi' }, 'manual');
    await waitFor(() => started.includes('kimi:manual'), 'kimi probe holding the slot');
    void runtime.refresh({ provider: 'claude', accountKey: 'acct' }, 'account-state');

    clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseKimi();

    await waitFor(() => started.some((entry) => entry.startsWith('claude:')
      && !entry.endsWith(':startup') && !entry.endsWith(':interval')), 'queued claude probe');
    assert.equal(started.includes('claude:account-state'), true);
    assert.equal(started.includes('claude:burn-rate'), false);
  } finally {
    releaseKimi?.();
    runtime.stop();
  }
});

// An account is addressable by several aliases, and callers enqueue whichever
// one they hold: a profile refresh uses accountName while the row itself also
// carries an accountKey. Comparing identity keys reads those as two accounts.
test('queued work is matched by account alias, not by identity key', async () => {
  const clock = fakeClock(1_000);
  const used = { claude: 60, kimi: 10 };
  const started = [];
  let releaseKimi = null;
  const row = (provider) => ({
    provider,
    accountKey: 'acct-key',
    accountName: 'profile-one',
    accountLabel: 'Account',
    source: 'api',
    status: 'ok',
    updatedAt: new Date(clock.now()).toISOString(),
    windows: [{ kind: 'session', label: '5-hour', usedPercent: used[provider] }]
  });
  const { calls, runtime } = burnRateRuntime(clock, (provider) => used[provider], {
    probeProvider: async (provider, _config, context) => {
      calls.push({ provider, reason: context.reason });
      started.push(`${provider}:${context.reason}`);
      if (provider !== 'kimi' || context.reason !== 'manual') return [row(provider)];
      return new Promise((resolve) => { releaseKimi = () => resolve([row(provider)]); });
    }
  });

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    used.claude = 88;
    used.kimi = 20;
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');

    void runtime.refresh({ provider: 'kimi' }, 'manual');
    await waitFor(() => started.includes('kimi:manual'), 'kimi probe holding the slot');
    // Enqueued by name; the urgency scope for the same account resolves by key.
    void runtime.refresh({ provider: 'claude', accountName: 'profile-one' }, 'profile-state');

    clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseKimi();

    await waitFor(() => started.includes('claude:profile-state'), 'queued profile refresh');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(started.includes('claude:burn-rate'), false);
  } finally {
    releaseKimi?.();
    runtime.stop();
  }
});

// Accounts on one lane queue behind each other without cancelling, so a probe
// for a different account is not a reason to make an urgent one forfeit its turn
// and wait another floor.
test('an urgent account queues behind a different account on the same lane', async () => {
  const clock = fakeClock(1_000);
  const used = { a: 60, b: 10 };
  const started = [];
  const aborted = [];
  let releaseB = null;
  const rowFor = (key) => ({
    provider: 'claude',
    accountKey: key,
    accountLabel: `Account ${key}`,
    source: 'api',
    status: 'ok',
    updatedAt: new Date(clock.now()).toISOString(),
    windows: [{ kind: 'session', label: '5-hour', usedPercent: used[key] }]
  });
  const runtime = createLimitsRuntime(
    { limitProviders: ['claude'], limitsRefreshMode: 'adaptive' },
    runtimeDeps({
      autoStart: true,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      probeProvider: async (_provider, _config, context) => {
        const scoped = context.scope?.accountKey;
        started.push(`${scoped || '*'}:${context.reason}`);
        if (scoped !== 'b') return scoped ? [rowFor(scoped)] : [rowFor('a'), rowFor('b')];
        return new Promise((resolve) => {
          context.signal?.addEventListener('abort', () => aborted.push('b'));
          releaseB = () => resolve([rowFor('b')]);
        });
      }
    })
  );

  try {
    await waitFor(() => started.length === 1, 'startup refresh');
    used.a = 88;
    used.b = 20;
    clock.advance(300_000);
    await waitFor(() => started.length === 2, 'interval refresh');

    // Only account a is close to exhaustion; b holds the lane with a slow probe.
    void runtime.refresh({ provider: 'claude', accountKey: 'b' }, 'manual');
    await waitFor(() => started.includes('b:manual'), 'account b probe');

    clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(aborted, []);

    releaseB();
    await waitFor(() => started.includes('a:burn-rate'), 'account a urgency probe');
  } finally {
    releaseB?.();
    runtime.stop();
  }
});

test('fixed mode never schedules an early refresh', async () => {
  const clock = fakeClock(1_000);
  const used = { claude: 68, kimi: 10 };
  const { calls, runtime } = burnRateRuntime(
    clock,
    (provider) => used[provider],
    {},
    { limitsRefreshMode: 'fixed', limitsRefreshMs: 300_000 }
  );

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    used.claude = 88;
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');
    assert.deepEqual(clock.delays(), [300_000]);
    clock.advance(300_000);
    await waitFor(() => calls.length === 6, 'second interval refresh');
    assert.deepEqual(clock.delays(), [300_000]);
  } finally {
    runtime.stop();
  }
});

// Adaptive replaces the stored interval with its own baseline rather than
// modifying it, so a device saved at 30 minutes polls at 5 while adaptive.
test('adaptive uses its own baseline and ignores the stored interval', async () => {
  const clock = fakeClock(1_000);
  const { calls, runtime } = burnRateRuntime(
    clock,
    () => 10,
    {},
    { limitsRefreshMode: 'adaptive', limitsRefreshMs: 1_800_000 }
  );

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    assert.deepEqual(clock.delays(), [300_000]);
    assert.equal(runtime.getSnapshot().refreshMs, 300_000);
  } finally {
    runtime.stop();
  }
});

// The stored interval surviving a trip through adaptive is the whole reason the
// mode is a separate setting, so it is pinned rather than left to the reader of
// the two assignments in the runtime.
test('switching to adaptive and back restores the stored interval', async () => {
  const clock = fakeClock(1_000);
  const { calls, runtime } = burnRateRuntime(
    clock,
    () => 10,
    {},
    { limitsRefreshMode: 'fixed', limitsRefreshMs: 1_800_000 }
  );

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    assert.deepEqual(clock.delays(), [1_800_000]);

    runtime.reconfigure({ limitsRefreshMode: 'adaptive' });
    assert.equal(runtime.getSnapshot().refreshMs, 300_000);
    assert.deepEqual(clock.delays(), [300_000]);

    // Only the mode is sent back, exactly as the settings dropdown does.
    runtime.reconfigure({ limitsRefreshMode: 'fixed' });
    assert.equal(runtime.getSnapshot().refreshMs, 1_800_000);
    assert.deepEqual(clock.delays(), [1_800_000]);
  } finally {
    runtime.stop();
  }
});

// The case a "remaining < N%" threshold gets wrong: low, but nothing is
// consuming it, so nothing is gained by probing more often than configured.
test('a low but idle quota keeps the base cadence', async () => {
  const clock = fakeClock(1_000);
  const { calls, runtime } = burnRateRuntime(clock, () => 88);

  try {
    await waitFor(() => calls.length === 2, 'startup refresh');
    clock.advance(300_000);
    await waitFor(() => calls.length === 4, 'interval refresh');
    assert.deepEqual(clock.delays(), [300_000]);
    clock.advance(300_000);
    await waitFor(() => calls.length === 6, 'second interval refresh');
    assert.deepEqual(clock.delays(), [300_000]);
  } finally {
    runtime.stop();
  }
});

test('reset boundaries enqueue the exact provider/account scope only once', async () => {
  const calls = [];
  const resetsAt = '2026-07-21T01:00:00.000Z';
  const boundaryKey = `mimo:A::Account A:session:${resetsAt}`;
  const runtime = createLimitsRuntime({ limitProviders: ['mimo'], limitsRefreshMs: 60_000 }, runtimeDeps({
    autoStart: true,
    nextLimitsResetBoundary(summary, _now, attempted) {
      if (summary.providers.length === 0 || attempted.has(boundaryKey)) return null;
      return {
        delayMs: 1,
        keys: [boundaryKey],
        scopes: [{ provider: 'mimo', accountKey: 'A' }]
      };
    },
    probeProvider: async (_provider, _config, context) => {
      calls.push(context);
      return [providerRow('mimo', 'A', 'Account A', { resetsAt })];
    }
  }));

  try {
    await waitFor(() => calls.length >= 2, 'reset-boundary dispatch');
    assert.equal(calls[1].reason, 'reset-boundary');
    assert.deepEqual(calls[1].scope, { provider: 'mimo', accountKey: 'A' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(calls.length, 2);
  } finally {
    runtime.stop();
  }
});

for (const withDaily of [false, true]) test(`ZCode grants expire during an outage and reappear on their next grant (${withDaily ? 'mixed pool' : 'Weekend only'})`, async () => {
  const expires = Date.parse('2026-12-28T01:00:00Z');
  const clock = fakeClock(expires - 1000);
  const promo = (showName, remaining, expiry) => ({
    show_name: showName, plan_id: 'promo', period: 'one_time', total_units: 100, remaining_units: remaining, expires_at: expiry / 1000
  });
  const promos = (remaining, expiry) => [
    promo('Weekend only', remaining, expiry), ...(withDaily ? [promo('Mixed model', remaining, expiry)] : [])
  ];
  const first = promos(52, expires);
  const files = {
    'setting.json': { providerFamilyDomain: 'zai', providerFamilyConnectionSelections: { zai: { kind: 'start-plan' } } },
    'config.json': { provider: { 'builtin:zai-start-plan': { enabled: true, options: { apiKey: 'test-billing-token' } } } }
  };
  let balances = first;
  let dailyReset = expires - 31_000;
  let billingFailed = false;
  const runtime = createLimitsRuntime({ limitProviders: ['zai'] }, runtimeDeps({
    ...clock, autoStart: true, autoRetry: false, env: {},
    readFileSync: file => JSON.stringify(files[path.basename(file)] || {}),
    fetch: async () => billingFailed ? new Response(null, { status: 503 }) : Response.json({ data: { balances: [
      ...balances,
      ...(withDaily ? [{ show_name: 'Mixed model', plan_id: 'daily', period: 'daily',
        total_units: 10, remaining_units: 4, expires_at: dailyReset / 1000 }] : [])
    ] } })
  }));
  const reading = () => runtime.getSnapshot().providers.find(row => row.source === 'oauth');
  const quota = () => reading().windows.map(window => [window.label, window.kind, window.limit, window.remaining]);
  const dailyOnly = withDaily ? [['Mixed model', 'daily', 10, 4]] : [];
  const withPromo = remaining => [
    ...(withDaily ? [['Mixed model', 'billing', 110, remaining + 4]] : []), ['Weekend only', 'billing', 100, remaining]
  ];
  try {
    await waitFor(() => reading()?.status === 'ok', 'the initial ZCode grant');
    const firstReading = reading();
    clock.advance(999);
    assert.deepEqual(quota(), withPromo(52));
    billingFailed = true;
    clock.advance(1);
    assert.deepEqual(quota(), dailyOnly);
    await waitFor(() => reading()?.status === 'unavailable', 'the failed expiry probe');
    assert.deepEqual(quota(), dailyOnly);
    assert.equal(reading().updatedAt, firstReading.updatedAt);

    const week = 7 * 86_400_000;
    const nextExpiry = expires + week + 3_600_000;
    // The gateway may return the old and new buckets under the same plan ID.
    balances = [...first, ...promos(75, nextExpiry)];
    dailyReset = nextExpiry + 86_400_000;
    billingFailed = false;
    clock.advance(week);
    await waitFor(() => reading()?.status === 'ok', 'the next scheduled ZCode reading');
    assert.equal(reading().accountKey, firstReading.accountKey);
    assert.deepEqual(quota(), withPromo(75));
    const nextWeekend = reading().windows.at(-1);
    assert.equal(nextWeekend.limitId, firstReading.windows.at(-1).limitId);
    assert.equal(Date.parse(nextWeekend.resetsAt), nextExpiry);
    clock.advance(nextExpiry - clock.now());
    assert.deepEqual(quota(), dailyOnly);
  } finally {
    runtime.stop();
  }
});

for (const scenario of [
  { name: 'promotion only, coincident reset', coincident: true },
  { name: 'mixed promotion and daily grant, coincident reset', coincident: true, daily: true },
  { name: 'promotion only, separate reset', coincident: false }
]) test(`ZCode partial quota crosses grant expiry (${scenario.name})`, async () => {
  const { fetchZaiLimits } = require('../../src/shared/providers/zai/limits');
  const expiry = Date.parse('2026-12-28T01:00:00Z');
  const clock = fakeClock(expiry - 1000);
  const quotaGate = deferred();
  let billingFailed = false;
  let quotaStarted = false;
  let probeCount = 0;
  const results = [];
  const probe = options => fetchZaiLimits(options, {
    now: clock.now, env: {}, accountSlotDiscovered: true, readFileSync: () => '{}',
    accountSlotDiscovery: {
      kind: 'coding-quota', entitled: true,
      credential: { token: 'test-coding-key' },
      billing: { credential: { token: 'test-billing-token' } }
    },
    fetch: async url => {
      if (url.includes('/billing/balance')) return billingFailed ? new Response(null, { status: 503 }) : Response.json({
        data: { balances: [
          { show_name: 'Mixed model', plan_id: 'promo', period: 'one_time',
            total_units: 100, remaining_units: 52, expires_at: expiry / 1000 },
          ...(scenario.daily ? [{ show_name: 'Mixed model', plan_id: 'daily', period: 'daily',
            total_units: 10, remaining_units: 4, expires_at: expiry / 1000 + 3600 }] : [])
        ] }
      });
      if (url.includes('/quota/limit')) {
        if (billingFailed) {
          quotaStarted = true;
          await quotaGate.promise;
        }
        return Response.json({ data: { limits: [{
          type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: billingFailed ? 35 : 25,
          nextResetTime: (expiry + (billingFailed ? 3_600_000 : scenario.coincident ? 0 : 120_000)) / 1000
        }] } });
      }
      return Response.json({ data: {} });
    }
  });
  const initial = await probe({});
  const runtime = createLimitsRuntime({ limitProviders: ['zai'], previousLimits: { providers: [initial] } }, runtimeDeps({
    ...clock, autoRetry: false, providerPhysicalBoundMs: () => 5000,
    probeProvider: async (_provider, options) => {
      probeCount += 1;
      const result = await probe(options);
      results.push(result);
      return [result];
    }
  }));
  const reading = () => runtime.getSnapshot().providers[0];
  const grants = () => reading().windows.filter(window => window.limitId);
  const expectedGrants = scenario.daily ? [['Mixed model', 'daily', 10, 4]] : [];
  try {
    assert.equal(grants()[0].remaining, scenario.daily ? 56 : 52);
    clock.advance(800);
    billingFailed = true;
    runtime.start();
    await waitFor(() => quotaStarted, 'the in-flight quota request');
    clock.advance(200);
    // Expiry publication is independent of the network request's completion.
    assert.deepEqual(grants().map(window => [window.label, window.kind, window.limit, window.remaining]), expectedGrants);
    assert.equal(probeCount, 1);
    if (scenario.coincident) assert.equal(runtime.getDiagnostics().providers[0].pending, 0);

    clock.advance(100);
    quotaGate.resolve();
    await waitFor(() => {
      const lane = runtime.getDiagnostics().providers[0];
      return !lane.active && !lane.pending && results.length >= (scenario.coincident ? 1 : 2);
    }, 'the completed quota request');
    assert.equal(results[0].status, 'ok');
    assert.ok(results[0].retainCachedWindowLimitIds?.length);
    assert.deepEqual(grants().map(window => [window.label, window.kind, window.limit, window.remaining]), expectedGrants);
    assert.equal(reading().windows.find(window => window.label === '5-hour').usedPercent, 35);
    assert.equal(reading().status, scenario.daily ? 'unavailable' : 'ok');
    assert.equal(reading().updatedAt, scenario.daily ? initial.updatedAt : results.at(-1).updatedAt);
    assert.equal(probeCount, scenario.coincident ? 1 : 2);
  } finally {
    quotaGate.resolve();
    runtime.stop();
  }
});

for (const scenario of [
  { label: 'GLM', name: 'unrelated label' },
  { label: 'MCP', name: 'same-name MCP removed' },
  { label: 'MCP', mcpAfter: true, name: 'same-name MCP refreshed' },
  { label: 'Balance', cashBefore: true, cashAfter: true, name: 'same-name cash refreshed' },
  { label: 'Balance', cashBefore: true, name: 'same-name cash removed' },
  { label: '5-hour', name: 'same-name session quota refreshed' },
  { label: 'MCP', sharedPlan: true, mcpAfter: true, name: 'different models with one plan id' }
]) test(`unavailable ZCode billing preserves daily grants alongside a newly read Coding Plan quota (${scenario.name})`, async () => {
  const { fetchZaiLimits } = require('../../src/shared/providers/zai/limits');
  const expiry = Date.parse('2026-12-28T01:00:00Z');
  const clock = fakeClock(expiry - 1000);
  const models = scenario.sharedPlan ? ['GLM', scenario.label] : [scenario.label];
  let billingAvailable = true;
  let billingFailed = false;
  let billingCalls = 0;
  let billingEmpty = false;
  const probe = options => fetchZaiLimits({
    ...options, ...(scenario.cashBefore ? { zaiApiKey: 'test-coding-key', zaiApiRegion: 'global' } : {})
  }, {
    now: clock.now, env: {}, accountSlotDiscovered: !scenario.cashBefore, readFileSync: () => '{}',
    accountSlotDiscovery: {
      kind: 'coding-quota', entitled: true,
      credential: { token: 'test-coding-key' },
      ...(billingAvailable ? { billing: { credential: { token: 'test-billing-token' } } } : {})
    },
    fetch: async url => {
      if (url.includes('/billing/balance')) {
        billingCalls += 1;
        if (billingFailed) return new Response(null, { status: 503 });
        if (billingEmpty) return Response.json({ data: { balances: [] } });
        return Response.json({ data: { balances: [
          { show_name: scenario.sharedPlan ? 'Weekend' : scenario.label, plan_id: 'promo', period: 'one_time', total_units: 100, remaining_units: 52, expires_at: expiry / 1000 },
          ...models.map(show_name => ({ show_name, plan_id: 'daily', period: 'daily', total_units: 10, remaining_units: 4, expires_at: expiry / 1000 + 3600 }))
        ] } });
      }
      if (url.includes('/quota/limit')) return Response.json({ data: { limits: [
        { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: billingFailed ? 35 : 25 },
        ...(!billingFailed || scenario.mcpAfter ? [{ type: 'TIME_LIMIT', percentage: billingFailed ? 20 : 10 }] : [])
      ] } });
      if (url.endsWith('/query-customer-account-report') && scenario.cashBefore) {
        return Response.json({ data: !billingFailed || scenario.cashAfter
          ? { availableBalance: billingFailed ? 7 : 12 } : {} });
      }
      return Response.json({ data: {} });
    }
  });
  const initial = await probe({});
  const runtime = createLimitsRuntime({ limitProviders: ['zai'], previousLimits: { providers: [initial] } }, runtimeDeps({
    ...clock, autoRetry: false, probeProvider: async (_id, options) => [await probe(options)]
  }));
  try {
    billingFailed = true;
    clock.advance(1000);
    await runtime.refresh({ provider: 'zai' }, 'manual');
    const verifyPartialReading = () => {
      const [row] = runtime.getSnapshot().providers;
      const grants = row.windows.filter(window => window.limitId);
      assert.deepEqual(grants.map(window => [window.label, window.kind, window.limit, window.usedPercent, window.remaining]).sort(),
        models.map(model => [model, 'daily', 10, 60, 4]).sort());
      if (scenario.sharedPlan) assert.deepEqual(grants.map(window => window.limitId), ['daily', 'daily']);
      assert.equal(row.status, 'unavailable');
      assert.equal(row.updatedAt, initial.updatedAt);
      assert.deepEqual(row.windows.filter(window => !window.limitId).map(window => [window.label, window.metric, window.usedPercent, window.remaining]).sort(), [
        ['5-hour', undefined, 35, null],
        ...(scenario.mcpAfter ? [['MCP', undefined, 20, null]] : []),
        ...(scenario.cashAfter ? [['Balance', 'credits', null, 7]] : [])
      ].sort());
      if (scenario.cashBefore) assert.equal(row.balance?.amount ?? null, scenario.cashAfter ? 7 : null);
      assert.equal(Object.hasOwn(row, 'retainCachedWindowLimitIds'), false);
    };
    assert.equal(billingCalls, 2);
    verifyPartialReading();

    billingAvailable = false;
    await runtime.refresh({ provider: 'zai' }, 'account-state');
    assert.equal(billingCalls, 2);
    verifyPartialReading();

    billingAvailable = true;
    billingFailed = false;
    billingEmpty = true;
    await runtime.refresh({ provider: 'zai' }, 'account-state');
    assert.equal(billingCalls, 3);
    const [recovered] = runtime.getSnapshot().providers;
    assert.equal(recovered.status, 'ok');
    assert.equal(recovered.windows.some(window => window.limitId), false);
  } finally {
    runtime.stop();
  }
});

test('explicit cached grant retention is scoped to one account and requires a valid limit id', async () => {
  const grant = { kind: 'daily', label: 'MCP', limitId: 'shared-plan', limit: 10, used: 6, remaining: 4 };
  const a = providerRow('zai', 'account-A', 'Account A', {
    windows: [grant, { kind: 'billing', label: 'MCP', usedPercent: 10 },
      { kind: 'daily', label: 'Old unkeyed grant', limitId: 'x'.repeat(129), usedPercent: 10 }]
  });
  const b = providerRow('zai', 'account-B', 'Account B', {
    windows: [{ ...grant, used: 1, remaining: 9 }]
  });
  const runtime = createLimitsRuntime({ limitProviders: ['zai'], previousLimits: { providers: [a, b] } }, runtimeDeps({
    autoRetry: false,
    probeProvider: async () => [{
      ...providerRow('zai', 'account-A', 'Account A', { windows: [{ kind: 'session', label: '5-hour', usedPercent: 35 }] }),
      retainCachedWindowLimitIds: ['shared-plan', '', 42]
    }]
  }));
  try {
    const beforeB = runtime.getSnapshot().providers.find(row => row.accountKey === b.accountKey);
    assert.ok(beforeB);
    await runtime.refresh({ provider: 'zai', accountKey: a.accountKey }, 'manual');
    const [afterA, afterB] = [a, b].map(account => runtime.getSnapshot().providers.find(row => row.accountKey === account.accountKey));
    assert.equal(afterA.status, 'unavailable');
    assert.deepEqual(afterA.windows.map(window => [window.label, window.limitId, window.remaining]), [
      ['5-hour', undefined, null], ['MCP', 'shared-plan', 4]
    ]);
    assert.deepEqual(afterB, beforeB);
  } finally {
    runtime.stop();
  }
});

test('a mismatched returned account cannot retain grants under the requested account identity', async () => {
  const grant = { kind: 'daily', label: 'MCP', limitId: 'shared-plan', limit: 10, used: 6, remaining: 4 };
  const a = providerRow('zai', 'account-A', 'Account A', { windows: [grant] });
  const b = providerRow('zai', 'account-B', 'Account B', { windows: [{ ...grant, used: 1, remaining: 9 }] });
  const runtime = createLimitsRuntime({ limitProviders: ['zai'], previousLimits: { providers: [a, b] } }, runtimeDeps({
    autoRetry: false,
    probeProvider: async () => [{
      ...providerRow('zai', b.accountKey, b.accountLabel, { windows: [{ kind: 'session', label: '5-hour', usedPercent: 35 }] }),
      retainCachedWindowLimitIds: ['shared-plan']
    }]
  }));
  try {
    await runtime.refresh({ provider: 'zai', accountKey: a.accountKey }, 'manual');
    const grants = runtime.getSnapshot().providers.flatMap(row => row.windows.filter(window => window.limitId));
    assert.equal(grants.some(window => window.remaining === 4), false);
  } finally {
    runtime.stop();
  }
});

test('clearing OpenCode by account name removes a row keyed by account key', () => {
  const runtime = createLimitsRuntime({
    limitProviders: ['opencode'],
    previousLimits: {
      providers: [{
        provider: 'opencode',
        accountKey: 'opencode-key',
        accountName: 'Work',
        status: 'ok',
        updatedAt: '2026-07-21T00:00:00.000Z',
        windows: [{ kind: 'session', usedPercent: 10 }]
      }]
    }
  }, runtimeDeps());

  assert.equal(runtime.getSnapshot().providers.length, 1);
  runtime.clear({ provider: 'opencode', accountName: 'Work' }, 'logout');
  assert.deepEqual(runtime.getSnapshot().providers, []);
  runtime.stop();
});

test('a retained transient previous row seeds lastGood windows after restart', () => {
  const runtime = createLimitsRuntime({
    limitProviders: ['kimi'],
    previousLimits: {
      providers: [providerRow('kimi', 'account', 'Kimi', { status: 'unavailable' })]
    }
  }, runtimeDeps());

  const row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'unavailable');
  assert.equal(row.windows.length, 1);
  assert.equal(row.windows[0].usedPercent, 20);
  runtime.stop();
});

test('unauthorized status clears lastGood so UI shows fresh failure state', async () => {
  const results = [
    [providerRow('antigravity', 'account', 'Account', { status: 'ok' })],
    { error: new Error('unauthorized'), errorStatus: 'unauthorized' }
  ];
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'] }, runtimeDeps({
    probeProvider: async () => {
      const next = results.shift();
      if (next.error) {
        const err = next.error;
        err.status = next.errorStatus;
        throw err;
      }
      return next;
    }
  }));

  await runtime.refresh({ provider: 'antigravity' }, 'startup');
  let row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'ok');
  assert.equal(row.windows.length, 1);

  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'unauthorized');
  assert.equal(row.windows.length, 0);
  runtime.stop();
});

test('transient status (unavailable) preserves lastGood windows so stale data is visible', async () => {
  const results = [
    [providerRow('antigravity', 'account', 'Account', { status: 'ok' })],
    { error: new Error('unavailable'), errorStatus: 'unavailable' }
  ];
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'] }, runtimeDeps({
    probeProvider: async () => {
      const next = results.shift();
      if (next.error) {
        const err = next.error;
        err.status = next.errorStatus;
        throw err;
      }
      return next;
    }
  }));

  await runtime.refresh({ provider: 'antigravity' }, 'startup');
  let row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'ok');
  assert.equal(row.windows.length, 1);
  assert.equal(row.windows[0].usedPercent, 20);

  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  row = runtime.getSnapshot().providers[0];
  assert.equal(row.status, 'unavailable');
  assert.equal(row.windows.length, 1);
  assert.equal(row.windows[0].usedPercent, 20);
  runtime.stop();
});

test('MiniMax API-only dispatch reaches the collector without changing other probe scopes', async () => {
  const seen = [];
  const runtime = createLimitsRuntime({ limitProviders: ['minimax', 'claude'] }, runtimeDeps({
    autoRetry: false,
    probeProvider: async (provider, config) => {
      seen.push([provider, config.limitRefreshScope]);
      return [];
    }
  }));
  try {
    await runtime.refresh({ provider: 'minimax' }, 'manual');
    await runtime.refresh({ provider: 'minimax', source: 'api' }, 'settings-change');
    await runtime.refresh({ provider: 'claude', source: 'web' }, 'manual');
    await runtime.refresh({ provider: 'claude', accountKey: 'work' }, 'account-state');
    assert.deepEqual(seen, [
      ['minimax', undefined],
      ['minimax', { provider: 'minimax', source: 'api' }],
      ['claude', undefined],
      ['claude', { provider: 'claude', accountKey: 'work' }]
    ]);
  } finally {
    runtime.stop();
  }
});

test('MiniMax API-only refresh leaves Code identities unchanged across outcomes', async () => {
  const code = { ...providerRow('minimax', 'code-A', 'MiniMax Code'), source: 'oauth' };
  const api = providerRow('minimax', 'api-A', 'Pay-as-you-go');
  for (const outcome of ['throw', 'api-only', 'not-configured', 'transient']) {
    const runtime = createLimitsRuntime({ limitProviders: ['minimax'] }, runtimeDeps({
      autoRetry: false,
      probeProvider: async (_provider, _config, context) => {
        if (context.scope.source !== 'api') return [code, api];
        if (outcome === 'throw') {
          const error = new Error('API offline');
          error.status = 'unavailable';
          throw error;
        }
        if (outcome === 'api-only') return [api];
        return [{ provider: 'minimax', source: 'api', status: outcome === 'transient'
          ? 'unavailable' : 'notConfigured', windows: [] }];
      }
    }));
    try {
      await runtime.refresh({ provider: 'minimax' }, 'manual');
      await runtime.refresh({ provider: 'minimax', source: 'api' }, 'settings-change');
      for (const afterClear of [false, true]) {
        if (afterClear) runtime.clear({ provider: 'minimax', source: 'api' }, 'settings-change');
        const retained = runtime.getSnapshot().providers.find(row => row.accountKey === 'code-A');
        assert.equal(retained?.status, 'ok', `${outcome} / clear=${afterClear}`);
        assert.equal(retained?.source, 'oauth', outcome);
        assert.equal(retained?.windows[0]?.usedPercent, 20, outcome);
      }
    } finally {
      runtime.stop();
    }
  }
});

test('clearing MiniMax API preserves a Code lane whose last good result was API', async () => {
  const row = providerRow('minimax', 'shared', 'MiniMax Code', { windows: [] });
  const runtime = createLimitsRuntime({ limitProviders: ['minimax'] }, runtimeDeps({
    autoRetry: false,
    probeProvider: async (_provider, _config, context) => {
      if (context.scope.source === 'oauth') {
        const error = new Error('offline');
        error.status = 'unavailable';
        throw error;
      }
      return [row];
    }
  }));
  await runtime.refresh({ provider: 'minimax', accountKey: 'shared', source: 'api' }, 'manual');
  await runtime.refresh({ provider: 'minimax', accountKey: 'shared', source: 'oauth' }, 'login');
  runtime.clear({ provider: 'minimax', source: 'api' }, 'settings-change');
  const [retained] = runtime.getSnapshot().providers;
  assert.equal(retained.accountKey, 'shared');
  assert.equal(retained.status, 'unavailable');
  runtime.stop();
});

test('a MiniMax API placeholder that hides itself clears the previous failure detail', async () => {
  let apiOutcome = 'error';
  const runtime = createLimitsRuntime({ limitProviders: ['minimax'] }, runtimeDeps({
    probeProvider: async (_provider, _config, context) => {
      if (context.scope.source === 'oauth') {
        return [{ ...providerRow('minimax', 'shared', 'MiniMax Code', { windows: [] }), source: 'oauth' }];
      }
      if (apiOutcome === 'error') {
        const error = new Error('api offline');
        error.status = 'unavailable';
        throw error;
      }
      return [{ provider: 'minimax', status: 'notConfigured' }];
    }
  }));
  try {
    await runtime.refresh({ provider: 'minimax', accountKey: 'shared', source: 'oauth' }, 'login');
    await runtime.refresh({ provider: 'minimax', source: 'api' }, 'settings-change');
    assert.ok(runtime.getDiagnostics().providers[0].lastFailureDetail, 'the API outage is on record');

    apiOutcome = 'placeholder';
    await runtime.refresh({ provider: 'minimax', source: 'api' }, 'settings-change');
    assert.equal(runtime.getDiagnostics().providers[0].lastFailureDetail, null);
  } finally {
    runtime.stop();
  }
});

test('Muse anonymous source reset refreshes stay provider-wide without duplicate or retained identities', async () => {
  for (const sources of [['web'], ['cli', 'web']]) {
    const clock = fakeClock(Date.parse('2026-11-01T00:00:00Z'));
    const reset = new Date(clock.now() + 1000).toISOString();
    const calls = [];
    let hasWeb = true;
    const runtime = createLimitsRuntime({ limitProviders: ['muse'], limitsRefreshMs: 60_000 }, runtimeDeps({
      autoStart: true, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      probeProvider: async (_provider, _config, context) => {
        calls.push(context);
        return sources.map((source) => source === 'web' && !hasWeb
          ? { provider: 'muse', source, removed: true }
          : { provider: 'muse', source, status: 'ok', accountLabel: '',
            updatedAt: new Date(clock.now()).toISOString(), windows: [{ kind: 'weekly', usedPercent: calls.length, resetsAt: reset }] });
      }
    }));
    try {
      await waitFor(() => runtime.getSnapshot().providers.length === sources.length, 'Muse startup');
      clock.advance(31_000);
      await waitFor(() => calls.length >= 2, 'Muse reset dispatch');
      await waitFor(() => runtime.getSnapshot().providers.some((row) => row.updatedAt === new Date(clock.now()).toISOString()), 'Muse reset commit');
      assert.equal(runtime.getSnapshot().providers.length, sources.length);
      assert.deepEqual(calls[1].scope, { provider: 'muse' });
      assert.equal(calls.length, 2, 'simultaneous anonymous boundaries need one full-provider refresh');
      await runtime.refresh({ provider: 'muse' }, 'manual');
      assert.equal(runtime.getSnapshot().providers.length, sources.length);
      hasWeb = false;
      await runtime.refresh({ provider: 'muse' }, 'credential-save');
      assert.deepEqual(runtime.getSnapshot().providers.map((row) => row.source), sources.filter((source) => source !== 'web'));
    } finally {
      runtime.stop();
    }
  }
});

test('anonymous removal markers cannot erase provider-wide state on failed or account-scoped probes', async () => {
  for (const accountScoped of [false, true]) {
    const runtime = createLimitsRuntime({ limitProviders: ['kimi'], previousLimits: { providers: [{
      provider: 'kimi', source: 'api', status: 'unavailable', updatedAt: new Date().toISOString(), windows: []
    }] } }, runtimeDeps({
      probeProvider: async () => [
        providerRow('kimi', 'A', 'Account A', { status: accountScoped ? 'ok' : 'unavailable' }),
        { provider: 'kimi', removed: true }
      ]
    }));
    try {
      await runtime.refresh(accountScoped ? { provider: 'kimi', accountKey: 'A' } : { provider: 'kimi' }, 'manual');
      const rows = runtime.getSnapshot().providers;
      assert.equal(rows.length, 2);
      assert.ok(rows.some(row => !row.accountKey && row.status === 'unavailable'));
      assert.equal(JSON.stringify(rows).includes('removed'), false);
    } finally { runtime.stop(); }
  }
});


test('anonymous quota remains when its successful replacement was cleared during the probe', async () => {
  const job = deferred();
  let started = false;
  const runtime = createLimitsRuntime({ limitProviders: ['kimi'], previousLimits: { providers: [{
    provider: 'kimi', source: 'api', status: 'ok', updatedAt: new Date().toISOString(),
    windows: [{ kind: 'session', usedPercent: 25 }]
  }] } }, runtimeDeps({ probeProvider: async () => { started = true; return job.promise; } }));
  try {
    const pending = runtime.refresh({ provider: 'kimi' }, 'manual');
    await waitFor(() => started);
    runtime.clear({ provider: 'kimi', accountKey: 'A' });
    job.resolve([providerRow('kimi', 'A', 'Account A'), { provider: 'kimi', removed: true }]);
    await pending;
    const rows = runtime.getSnapshot().providers;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accountKey, '');
    assert.equal(rows[0].status, 'unavailable');
    assert.equal(rows[0].windows[0].usedPercent, 25);
  } finally { runtime.stop(); }
});
