'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { fetchAntigravityLimits } = require('../../src/shared/limits/collector');
const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
const { nextLimitsResetBoundary } = require('../../src/shared/limits/resetBoundary');
const { _quotaSummaryWindows } = require('../../src/shared/providers/antigravity/probe');
const { daily: quotaSummary } = require('../fixtures/antigravityQuotaSummaryArgon.json');

function fakeQuotaCli(t, elapsedMs, version = '1.5.22') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-quota-'));
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const report = JSON.stringify({
    status: 'SUCCESS', num_turns: 0,
    command: { data: { groups: [{ name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0.75 }
    ] }] } }
  });
  const kills = [];
  const deps = {
    env: { PATH: dir },
    execFile(_command, args, options, callback) {
      if (args[0] === '--version') {
        assert.equal(options.timeout, 3000);
        queueMicrotask(() => callback(null, version));
        return { kill: () => {} };
      }
      const expectedArgs = version === '1.5.21'
        ? ['-p', '/usage', '--output-format', 'json', '--log-file', os.devNull]
        : ['usage', '--json'];
      assert.deepEqual(args, expectedArgs);
      assert.equal(options.timeout, 20_000);
      assert.equal(options.killSignal, 'SIGKILL');
      const timer = setTimeout(() => {
        if (elapsedMs < options.timeout) callback(null, report);
        else callback(Object.assign(new Error('CLI timed out'), { killed: true, signal: options.killSignal }));
      }, Math.min(elapsedMs, options.timeout));
      return {
        kill(signal) {
          kills.push(signal);
          clearTimeout(timer);
          queueMicrotask(() => callback(new Error('CLI was killed')));
        }
      };
    }
  };
  return { deps, kills };
}

for (const version of ['1.5.21', '1.5.22']) test(`Antigravity ${version} publishes CLI quota that arrives after fifteen seconds`, async (t) => {
  const { deps } = fakeQuotaCli(t, 15_001, version);
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' }, {
    ...deps,
    autoRetry: false
  });
  t.after(() => runtime.stop());
  const refresh = runtime.refresh({ provider: 'antigravity' }, 'manual');
  await new Promise(setImmediate);
  t.mock.timers.tick(15_001);
  await refresh;
  const [row] = runtime.getSnapshot().providers;
  assert.equal(row.status, 'ok');
  assert.equal(row.source, 'cli');
  assert.equal(row.windows[0].remainingPercent, 75);
});

test('Antigravity CLI quota still times out and is killed on caller abort', async (t) => {
  const { deps, kills } = fakeQuotaCli(t, 20_001);
  const pending = fetchAntigravityLimits({ antigravityQuotaSource: 'cli' }, deps);
  await new Promise(setImmediate);
  t.mock.timers.tick(20_000);
  assert.equal((await pending).status, 'unavailable');

  const controller = new AbortController();
  const abortable = fetchAntigravityLimits({ antigravityQuotaSource: 'cli' }, { ...deps, signal: controller.signal });
  await new Promise(setImmediate);
  const reason = new Error('quota refresh cancelled');
  controller.abort(reason);
  await assert.rejects(abortable, error => error === reason);
  assert.deepEqual(kills, ['SIGKILL']);
});

test('fetchAntigravityLimits returns notConfigured when probe says LS not running', async () => {
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => {
      const err = new Error('not running');
      err.status = 'notConfigured';
      throw err;
    }
  });
  assert.equal(result.provider, 'antigravity');
  assert.equal(result.status, 'notConfigured');
  assert.equal(result.windows.length, 0);
});

test('fetchAntigravityLimits maps quota summary to two session and weekly groups', async () => {
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'a@b.com',
      sourceDetail: 'app',
      windows: [
        { name: 'Gemini 5-hour', kind: 'session', remainingFraction: 0.65, resetTime: '2026-06-03T02:00:00Z', resetDescription: 'Refreshes soon.' },
        { name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.92, resetTime: '2026-06-09T02:00:00Z' },
        { name: 'Claude/GPT 5-hour', kind: 'session', remainingFraction: 1, resetTime: '2026-06-03T04:00:00Z' },
        { name: 'Claude/GPT weekly', kind: 'weekly', remainingFraction: 1, resetTime: '2026-06-09T04:00:00Z' }
      ]
    })
  });

  assert.equal(result.provider, 'antigravity');
  assert.equal(result.status, 'ok');
  assert.equal(result.source, 'rpc');
  assert.equal(result.sourceDetail, 'app');
  assert.equal(result.accountLabel, 'Pro');
  assert.equal(result.accountEmail, 'a@b.com');
  assert.deepEqual(result.windows.map((window) => [window.label, window.kind, window.windowMinutes]), [
    ['Gemini 5-hour', 'session', 300],
    ['Gemini weekly', 'weekly', 10_080],
    ['Claude/GPT 5-hour', 'session', 300],
    ['Claude/GPT weekly', 'weekly', 10_080]
  ]);
  assert.deepEqual(result.windows.map((window) => window.remainingPercent), [65, 92, 100, 100]);
  assert.equal(result.windows[0].resetDescription, 'Refreshes soon.');
});

test('fetchAntigravityLimits preserves Antigravity IDE source detail', async () => {
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      sourceDetail: 'ide',
      windows: [
        { name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.8 }
      ]
    })
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.sourceDetail, 'ide');
});

test('fetchAntigravityLimits does not invent session windows for Starter accounts', async () => {
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Antigravity Starter Quota',
      accountEmail: 'free@example.com',
      windows: [
        { name: 'Gemini weekly', kind: 'weekly', remainingFraction: 1 },
        { name: 'Claude/GPT weekly', kind: 'weekly', remainingFraction: 1 }
      ]
    })
  });

  assert.equal(result.accountLabel, 'Antigravity Starter Quota');
  assert.deepEqual(result.windows.map((window) => [window.label, window.kind]), [
    ['Gemini weekly', 'weekly'],
    ['Claude/GPT weekly', 'weekly']
  ]);
});

test('Antigravity keeps quota failures scoped across endpoint fallbacks and the probe deadline', async (t) => {
  let appStatus = 200;
  let cliStatus = null;
  let cliDiscoveryHangs = false;
  let nowMs = Date.now();
  const probeTimeoutMs = 1000;
  const deps = {
    probeTimeoutMs,
    antigravityCliQuota: async () => null,
    detectProcessInfos: async () => [
      { pid: 1, kind: 'app', csrfToken: 'app-fixture', desktopRpcPort: 54733 },
      ...(cliStatus === null ? [] : [{
        pid: 2, kind: 'cli', csrfToken: 'cli-fixture', hubPort: cliDiscoveryHangs ? null : 54734
      }])
    ],
    listeningPorts: async (pid) => {
      if (pid === 1) return [54733];
      if (cliDiscoveryHangs) {
        t.mock.timers.tick(probeTimeoutMs);
        return new Promise(() => {});
      }
      return [54735];
    },
    callLs: async ({ method, port, scheme }) => {
      if (scheme === 'https') throw new Error('HTTP-only listener');
      if (method === 'GetUnleashData') return {};
      const status = port === 54733 ? appStatus : port === 54734 ? cliStatus : 503;
      if (method === 'RetrieveUserQuotaSummary') {
        if (status !== 200) throw Object.assign(new Error(`RPC ${status}`), {
          status: status === 401 ? 'unauthorized' : 'unavailable', httpStatus: status
        });
        return { groups: [{ displayName: 'Gemini Models', buckets: [
          { window: 'session', remainingFraction: 0.7 },
          { window: 'weekly', remainingFraction: 0.9 }
        ] }] };
      }
      return { userStatus: { email: port === 54733 ? 'app@example.com' : 'cli@example.com' } };
    }
  };
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' }, {
    ...deps,
    now: () => nowMs,
    autoStart: false,
    autoRetry: false
  });
  async function refresh(reason = 'manual') {
    nowMs += 60_000;
    await runtime.refresh({ provider: 'antigravity' }, reason);
    return runtime.getSnapshot().providers;
  }
  try {
    const [first] = await refresh('startup');
    assert.equal(first.status, 'ok');
    assert.deepEqual(first.windows.map(window => window.windowMinutes), [300, 10_080]);
    const assertRetainedDesktop = (rows) => {
      const app = rows.find(row => row.accountKey === first.accountKey);
      assert.equal(app?.status, 'unavailable');
      assert.equal(app.updatedAt, first.updatedAt);
      assert.deepEqual(app.windows, first.windows);
    };

    appStatus = 503;
    assertRetainedDesktop(await refresh());

    cliStatus = 200;
    const cliReading = (await refresh()).find(row => row.sourceDetail === 'cli');
    assert.equal(cliReading?.status, 'ok');
    cliStatus = 401;
    const rows = await refresh();
    assertRetainedDesktop(rows);
    const cli = rows.find(row => row.accountKey === cliReading.accountKey);
    assert.equal(cli?.status, 'unauthorized');
    assert.deepEqual(cli.windows, []);

    appStatus = 401;
    cliDiscoveryHangs = true;
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const desktopAfterTimeout = (await refresh()).find(row => row.accountKey === first.accountKey);
    assert.equal(desktopAfterTimeout?.status, 'unauthorized');
    assert.deepEqual(desktopAfterTimeout.windows, []);
  } finally {
    runtime.stop();
  }
});

test('Antigravity clears quota only for the account observed on the rejected RPC process', async () => {
  const processFor = (pid) => ({ pid, kind: 'app', csrfToken: `fixture-${pid}`, desktopRpcPort: 54732 + pid });
  let processes = [processFor(1)];
  let statusByPort = new Map();
  let nowMs = Date.now();
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' }, {
    autoStart: false, autoRetry: false, now: () => nowMs,
    antigravityCliQuota: async () => null,
    detectProcessInfos: async () => processes,
    listeningPorts: async processId => [54732 + processId],
    callLs: async ({ method, port }) => {
      if (method === 'GetUnleashData') return {};
      if (method === 'GetUserStatus') return { userStatus: { email: `app-${port}@example.com` } };
      const status = statusByPort.get(port) ?? 200;
      if (status !== 200) {
        throw Object.assign(new Error(`RPC ${status}`), {
          status: status === 401 ? 'unauthorized' : 'unavailable',
          httpStatus: status
        });
      }
      return { groups: quotaSummary.groups };
    }
  });
  async function refresh() {
    nowMs += 60_000;
    await runtime.refresh({ provider: 'antigravity' }, 'manual');
    return runtime.getSnapshot().providers;
  }
  try {
    const [first] = await refresh();
    assert.equal(first.status, 'ok');

    // A process without a known binding rejects authentication: keep the reading.
    processes = [processFor(2)];
    statusByPort = new Map([[54734, 401]]);
    const [retained] = await refresh();
    assert.equal(retained.status, 'unavailable');
    assert.deepEqual(retained.windows, first.windows);

    statusByPort = new Map();
    const second = (await refresh()).find(row => row.status === 'ok');
    assert.notEqual(second.accountKey, first.accountKey);

    // Both processes answer: each rejection stays on the account it replaces.
    processes = [processFor(1), processFor(2)];
    statusByPort = new Map([[54733, 401], [54734, 503]]);
    const rows = await refresh();
    const rejected = rows.find(row => row.accountKey === first.accountKey);
    assert.equal(rejected?.status, 'unauthorized');
    assert.deepEqual(rejected.windows, []);
    const unavailable = rows.find(row => row.accountKey === second.accountKey);
    assert.equal(unavailable?.status, 'unavailable');
    assert.deepEqual(unavailable.windows, second.windows);

  } finally {
    runtime.stop();
  }
});

test('Antigravity commits RPC source bindings only for accepted readings', { timeout: 5000 }, async (t) => {
  let nowMs = Date.now();
  let sourceKey = 'A';
  let failures;
  const accountEmail = 'same@example.com';
  const accounts = [{ id: 'managed', accountEmail, credentials: { accessToken: 'fixture', projectId: 'fixture-project' } }];
  const oauthQuota = { groups: quotaSummary.groups.filter(group => group.displayName === 'Gemini 4 Argon') };
  const oauthStarted = Promise.withResolvers();
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' }, {
    autoStart: false, autoRetry: false, now: () => nowMs,
    resolveConfigSnapshot: () => ({ antigravityQuotaSource: 'auto', antigravityManagedAccounts: failures ? [] : accounts }),
    fetch: async (url, { signal }) => {
      signal.throwIfAborted();
      if (url.endsWith(':loadCodeAssist')) return { ok: true, json: async () => ({}) };
      if (!url.endsWith(':retrieveUserQuotaSummary')) throw new Error(`Unexpected URL ${url}`);
      if (sourceKey === 'B') {
        oauthStarted.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return { ok: true, json: async () => oauthQuota };
    },
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => {
      if (failures) {
        const sourceFailures = new Map(failures.map(([key, status]) => [key, { source: 'app', error: { status } }]));
        throw Object.assign(new Error('RPC sources failed'), { sourceFailures });
      }
      return {
        accountEmail, sourceDetail: 'app', sourceKey,
        windows: [{ name: 'Gemini 5-hour', kind: 'session', remainingFraction: 0.72 }]
      };
    }
  });
  t.after(() => runtime.stop());
  const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'credential-edit');
  const reading = () => runtime.getSnapshot().providers[0];

  await refresh();
  const first = reading();
  assert.equal(first.windows.length, 2);

  sourceKey = 'B';
  nowMs += 60_000;
  const superseded = refresh();
  await oauthStarted.promise;

  failures = [['A', 'unavailable'], ['B', 'unauthorized']];
  const next = refresh();
  assert.equal((await superseded).superseded, true);
  await next;
  assert.equal(reading().status, 'unavailable');
  assert.equal(reading().updatedAt, first.updatedAt);
  assert.deepEqual(reading().windows, first.windows);

  failures = [['A', 'unauthorized'], ['B', 'unavailable']];
  await refresh();
  assert.equal(reading().status, 'unauthorized');
  assert.deepEqual(reading().windows, []);
});

test('Antigravity retires anonymous quota when the same RPC source recovers its identity', async (t) => {
  const accountEmail = 'same@example.com';
  let rpcEmail = '';
  let sourceKey = 'A';
  const runtime = createLimitsRuntime({
    limitProviders: ['antigravity'],
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{ id: 'managed', accountEmail, credentials: { accessToken: 'fixture', projectId: 'fixture' } }]
  }, {
    autoStart: false, autoRetry: false,
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountEmail: rpcEmail, sourceDetail: 'app', sourceKey,
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.7 }]
    }),
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) return Response.json({});
      assert.ok(url.endsWith(':retrieveUserQuotaSummary'), url);
      return Response.json(quotaSummary);
    }
  });
  t.after(() => runtime.stop());
  async function refresh(scope = {}) {
    await runtime.refresh({ provider: 'antigravity', ...scope }, 'manual');
    return runtime.getSnapshot().providers;
  }

  const split = await refresh();
  const { accountKey } = split.find(row => row.source === 'oauth');
  const anonymous = split.find(row => row.source === 'rpc' && !row.accountEmail);
  assert.ok(anonymous);

  rpcEmail = accountEmail;
  sourceKey = 'B';
  assert.ok((await refresh()).some(row => row.accountKey === anonymous.accountKey));

  sourceKey = 'A';
  const scoped = await refresh({ accountKey });
  assert.equal(scoped.find(row => row.accountKey === accountKey)?.source, 'oauth');
  assert.deepEqual((await refresh()).map(row => [row.source, row.accountEmail]), [['rpc', accountEmail]]);
});

test('Antigravity can switch sources while retaining quota from eligible readings', async (t) => {
  let rpcCalls = 0;
  let rpcStarted;
  let pendingRpc;
  let oauthAvailable = true;
  let oauthCalls = 0;
  let cliAvailable = false;
  let localEmail = '';
  const options = {
    limitProviders: ['antigravity'],
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'managed', accountEmail: 'oauth@example.com', credentials: { accessToken: 'fixture', projectId: 'fixture' }
    }]
  };
  const localSnapshot = {
    sourceDetail: 'app', sourceKey: 'local',
    windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.7 }]
  };
  const deps = {
    autoStart: false, autoRetry: false,
    antigravityCliQuota: async () => cliAvailable ? localSnapshot : null,
    antigravityProbe: async () => {
      rpcCalls++;
      rpcStarted?.();
      return pendingRpc || { ...localSnapshot, accountEmail: localEmail };
    },
    fetch: async (url) => {
      oauthCalls++;
      if (url.endsWith(':loadCodeAssist')) return Response.json({});
      assert.ok(url.endsWith(':retrieveUserQuotaSummary'), url);
      if (!oauthAvailable) throw Object.assign(new Error('offline'), { status: 'unavailable' });
      return Response.json(quotaSummary);
    }
  };
  const runtime = createLimitsRuntime(options, deps);
  t.after(() => runtime.stop());
  const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'settings-change');
  const rows = () => runtime.getSnapshot().providers;
  const sources = () => rows().map(row => row.source).sort();

  await refresh();
  assert.deepEqual(sources(), ['oauth', 'rpc']);
  const previousLimits = runtime.getSnapshot();

  const started = new Promise(resolve => { rpcStarted = resolve; });
  let finishRpc;
  pendingRpc = new Promise(resolve => { finishRpc = resolve; });
  const inFlight = refresh();
  await started;
  runtime.reconfigure({ antigravityQuotaSource: 'oauth' });
  assert.deepEqual(sources(), ['oauth']);
  assert.equal((await inFlight).superseded, true);
  finishRpc(localSnapshot);
  pendingRpc = null;
  rpcStarted = null;

  oauthAvailable = false;
  await refresh();
  assert.equal(rpcCalls, 2);
  assert.deepEqual(sources(), ['oauth']);
  assert.ok(rows()[0].windows.length > 0);

  oauthAvailable = true;
  runtime.reconfigure({ antigravityQuotaSource: 'auto' });
  await refresh();
  assert.equal(rpcCalls, 3);
  assert.deepEqual(sources(), ['oauth', 'rpc']);

  localEmail = 'oauth@example.com';
  await refresh();
  assert.deepEqual(sources(), ['rpc']);
  runtime.reconfigure({ antigravityQuotaSource: 'oauth' });
  assert.deepEqual(sources(), ['oauth']);
  const lastGoodOAuth = rows()[0];
  assert.equal(lastGoodOAuth.status, 'unavailable');
  assert.ok(lastGoodOAuth.windows.length > 1);
  oauthAvailable = false;
  await refresh();
  assert.deepEqual(rows()[0].windows, lastGoodOAuth.windows);

  const restarted = createLimitsRuntime({ ...options, previousLimits, antigravityQuotaSource: 'oauth' }, deps);
  t.after(() => restarted.stop());
  assert.deepEqual(restarted.getSnapshot().providers.map(row => row.source), ['oauth']);

  const previousOAuthCalls = oauthCalls;
  const previousRpcCalls = rpcCalls;
  runtime.reconfigure({ antigravityQuotaSource: 'cli' });
  assert.deepEqual(sources(), []);
  cliAvailable = true;
  await refresh();
  assert.deepEqual(sources(), ['cli']);
  assert.equal(rows()[0].status, 'ok');
  cliAvailable = false;
  await refresh();
  assert.deepEqual(sources(), ['cli']);
  assert.equal(rows()[0].status, 'unavailable');
  assert.ok(rows()[0].windows.length);
  assert.equal(oauthCalls, previousOAuthCalls);
  assert.equal(rpcCalls, previousRpcCalls);
});

test('Antigravity Linked accounts only skips both local readers without saved accounts', async () => {
  let rpcCalls = 0;
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'oauth' }, {
    antigravityCliQuota: async () => assert.fail('disabled local detection must skip CLI'),
    antigravityProbe: async () => { rpcCalls++; }
  });
  assert.equal(rpcCalls, 0);
  assert.deepEqual(result, []);
});

test('Antigravity CLI-only ignores scoped OAuth invalidations and reports empty/error states', async (t) => {
  const oauthAccount = {
    id: 'managed',
    accountKey: 'oauth-account-key',
    accountEmail: 'oauth@example.com',
    credentials: { accessToken: 'fixture', projectId: 'fixture' }
  };
  const scoped = await fetchAntigravityLimits({
    antigravityQuotaSource: 'cli',
    antigravityManagedAccounts: [oauthAccount],
    limitRefreshScope: {
      provider: 'antigravity',
      accountKey: oauthAccount.accountKey,
      accountEmail: oauthAccount.accountEmail,
      sourceDetail: 'oauth'
    }
  }, {
    antigravityCliQuota: async () => assert.fail('scoped OAuth invalidation must not read CLI')
  });
  assert.deepEqual(scoped, []);

  let cliCalls = 0;
  const runtime = createLimitsRuntime({
    limitProviders: ['antigravity'],
    antigravityQuotaSource: 'cli',
    antigravityManagedAccounts: [oauthAccount]
  }, {
    autoStart: false, autoRetry: false,
    antigravityCliQuota: async () => {
      cliCalls++;
      return { sourceDetail: 'cli', windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.8 }] };
    },
    antigravityProbe: async () => assert.fail('CLI-only must skip RPC'),
    fetch: async () => assert.fail('CLI-only must skip OAuth')
  });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  assert.equal(cliCalls, 1);
  assert.deepEqual(runtime.getSnapshot().providers.map(row => row.source), ['cli']);

  await runtime.refresh({
    provider: 'antigravity',
    accountKey: oauthAccount.accountKey,
    accountEmail: oauthAccount.accountEmail,
    sourceDetail: 'oauth'
  }, 'account-added');
  assert.equal(cliCalls, 1);
  assert.deepEqual(runtime.getSnapshot().providers.map(row => [row.source, row.accountKey]), [
    ['cli', runtime.getSnapshot().providers[0].accountKey]
  ]);
  assert.equal(runtime.getSnapshot().providers.some(row => row.accountKey === oauthAccount.accountKey), false);

  const missingCli = await fetchAntigravityLimits({ antigravityQuotaSource: 'cli' }, {
    antigravityCliQuota: async () => null
  });
  assert.equal(missingCli.source, 'cli');
  assert.equal(missingCli.status, 'notConfigured');

  const failingCli = await fetchAntigravityLimits({ antigravityQuotaSource: 'cli' }, {
    antigravityCliQuota: async () => { throw new Error('timeout'); }
  });
  assert.equal(failingCli.source, 'cli');
  assert.equal(failingCli.status, 'unavailable');
});

test('switching Antigravity from CLI-only to Auto retires CLI when managed OAuth accounts fail', async (t) => {
  const oauthAccount = {
    id: 'managed',
    accountEmail: 'oauth@example.com',
    credentials: { accessToken: 'fixture', projectId: 'fixture' }
  };
  let quotaSource = 'cli';
  const runtime = createLimitsRuntime({
    limitProviders: ['antigravity'],
    antigravityQuotaSource: quotaSource,
    antigravityManagedAccounts: [oauthAccount]
  }, {
    resolveConfigSnapshot: () => ({ antigravityQuotaSource: quotaSource, antigravityManagedAccounts: [oauthAccount] }),
    autoStart: false, autoRetry: false,
    antigravityCliQuota: async () => ({
      sourceDetail: 'cli',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.7 }]
    }),
    antigravityProbe: async () => { throw Object.assign(new Error('absent'), { status: 'notConfigured' }); },
    fetch: async () => ({ ok: false, status: 401, json: async () => ({ error: 'expired' }) })
  });
  t.after(() => runtime.stop());

  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  assert.deepEqual(runtime.getSnapshot().providers.map(row => row.source), ['cli']);

  quotaSource = 'auto';
  runtime.reconfigure({ antigravityQuotaSource: 'auto' });
  await runtime.refresh({ provider: 'antigravity' }, 'settings-change');
  assert.deepEqual(runtime.getSnapshot().providers.map(row => [row.source, row.status, row.accountEmail]), [
    ['oauth', 'unauthorized', 'oauth@example.com']
  ]);
});

test('switching Antigravity to Auto retires a keyless CLI status when Auto skips CLI', async (t) => {
  for (const oauthAvailable of [true, false]) {
    await t.test(oauthAvailable ? 'OAuth succeeds' : 'OAuth is rejected', async (t) => {
      const runtime = createLimitsRuntime({
        limitProviders: ['antigravity'],
        antigravityManagedAccounts: [{
          id: 'managed', accountEmail: 'oauth@example.com', credentials: { accessToken: 'fixture', projectId: 'fixture' }
        }]
      }, {
        autoStart: false, autoRetry: false,
        antigravityCliQuota: async () => null,
        antigravityProbe: async () => { throw Object.assign(new Error('absent'), { status: 'notConfigured' }); },
        fetch: async url => {
          if (!oauthAvailable) return new Response('{}', { status: 401 });
          if (url.endsWith(':loadCodeAssist')) return Response.json({});
          assert.ok(url.endsWith(':retrieveUserQuotaSummary'), url);
          return Response.json(quotaSummary);
        }
      });
      t.after(() => runtime.stop());
      const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'settings-change');
      const rows = () => runtime.getSnapshot().providers.map(row => [row.source, row.status]);

      await refresh();
      assert.deepEqual(rows(), [['cli', 'notConfigured']]);
      assert.ok(!runtime.getSnapshot().providers[0].accountKey);

      runtime.reconfigure({ antigravityQuotaSource: 'auto' });
      await refresh();
      assert.deepEqual(rows(), [['oauth', oauthAvailable ? 'ok' : 'unauthorized']]);
      const { lastFailureDetail } = runtime.getDiagnostics().providers[0];
      assert.ok(!lastFailureDetail?.failures.some(failure => failure.kind === 'not-returned'));
    });
  }
});

test('Antigravity keeps the previous account read when a process switches accounts', async () => {
  let suffix = '';
  let rpcStatus = 200;
  let nowMs = Date.now();
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' }, {
    autoStart: false, autoRetry: false, now: () => nowMs,
    antigravityCliQuota: async () => null,
    detectProcessInfos: async () => [{ pid: 2, kind: 'app', csrfToken: 'fixture', desktopRpcPort: 54734 }],
    listeningPorts: async () => [54734],
    callLs: async ({ method, port }) => {
      if (method === 'GetUnleashData') return {};
      if (method === 'GetUserStatus') return { userStatus: { email: `app-${port}${suffix}@example.com` } };
      if (rpcStatus !== 200) throw Object.assign(new Error('RPC 401'), { status: 'unauthorized', httpStatus: 401 });
      return { groups: quotaSummary.groups };
    }
  });
  async function refresh() {
    nowMs += 60_000;
    await runtime.refresh({ provider: 'antigravity' }, 'manual');
    return runtime.getSnapshot().providers;
  }
  try {
    const [first] = await refresh();
    assert.equal(first.status, 'ok');

    // The same process signs into another account.
    suffix = '-b';
    const second = (await refresh()).find(row => row.status === 'ok');
    assert.notEqual(second.accountKey, first.accountKey);

    // A rejection belongs to the account the process serves now, not the previous one.
    rpcStatus = 401;
    const rows = await refresh();
    const previous = rows.find(row => row.accountKey === first.accountKey);
    assert.equal(previous?.status, 'unavailable');
    assert.deepEqual(previous.windows, first.windows);
    const switched = rows.find(row => row.accountKey === second.accountKey);
    assert.equal(switched?.status, 'unauthorized');
    assert.deepEqual(switched.windows, []);
  } finally {
    runtime.stop();
  }
});

test('Antigravity keeps new service-named quota groups and their periods together through normalization', async () => {
  const buckets = [
    { window: 'weekly', remainingFraction: 0.6 },
    { window: 'session', remainingFraction: 0.4 },
    { window: 'daily', remainingFraction: 0.8 }
  ];
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    detectProcessInfo: async () => ({ pid: 1, csrfToken: 'test-token' }),
    listeningPorts: async () => [54733],
    callLs: async ({ method }) => method === 'RetrieveUserQuotaSummary' ? {
      groups: [
        { displayName: 'Gemini 5 Ultra', buckets },
        ...quotaSummary.groups
      ]
    } : {}
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.windows.map(window => window.label), [
    'Gemini 5-hour', 'Gemini weekly',
    'Gemini 4 Argon weekly',
    'Claude/GPT 5-hour', 'Claude/GPT weekly',
    'Gemini 5 Ultra 5-hour', 'Gemini 5 Ultra weekly'
  ]);
});

test('fetchAntigravityLimits refreshes all enabled OAuth accounts and keeps per-account errors', async () => {
  const accounts = [
    {
      id: 'one',
      accountEmail: 'one@example.com',
      enabled: true,
      credentials: {
        accessToken: 'token-one',
        refreshToken: 'refresh-one',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-one'
      }
    },
    {
      id: 'two',
      accountEmail: 'two@example.com',
      enabled: true,
      credentials: {
        accessToken: 'token-two',
        refreshToken: 'refresh-two',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-two'
      }
    },
    {
      id: 'disabled',
      accountEmail: 'disabled@example.com',
      enabled: false,
      credentials: { accessToken: 'never-used' }
    }
  ];
  const requestedTokens = [];
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto', antigravityManagedAccounts: accounts }, {
    antigravityCliQuota: async () => assert.fail('anonymous CLI cannot stand in for linked accounts'),
    antigravityProbe: async () => {
      const error = new Error('not running');
      error.status = 'notConfigured';
      throw error;
    },
    fetch: async (url, init) => {
      const token = init.headers.authorization.replace('Bearer ', '');
      requestedTokens.push(token);
      if (token === 'token-two') return { ok: false, status: 401, json: async () => ({ error: 'expired' }) };
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
      }
      if (url.endsWith(':fetchAvailableModels')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: {
              'gemini-2.5-pro': {
                displayName: 'Gemini Pro',
                quotaInfo: { remainingFraction: 0.6, resetTime: '2026-09-01T00:00:00Z' }
              }
            }
          })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 2);
  assert.deepEqual(result.map((provider) => [provider.accountEmail, provider.status, provider.source]), [
    ['one@example.com', 'ok', 'oauth'],
    ['two@example.com', 'unauthorized', 'oauth']
  ]);
  assert.equal(requestedTokens.includes('never-used'), false);
  assert.equal(result[0].windows[0].label, 'Gemini Pro');
  assert.equal(result[0].windows[0].remainingPercent, 60);
});

test('fetchAntigravityLimits keeps managed accounts with missing credentials actionable', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'missing-credential',
      accountEmail: 'missing@example.com',
      enabled: true,
      credentials: null
    }]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => {
      const error = new Error('not running');
      error.status = 'notConfigured';
      throw error;
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].accountEmail, 'missing@example.com');
  assert.equal(result[0].status, 'unauthorized');
});

test('fetchAntigravityLimits marks Google verification as an actionable account state', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'verify-account',
      accountEmail: 'verify@example.com',
      enabled: true,
      credentials: {
        accessToken: 'access',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-1'
      }
    }]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => {
      const error = new Error('not running');
      error.status = 'notConfigured';
      throw error;
    },
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'To continue, verify your account at https://accounts.google.com/signin/continue?token=private'
            }
          })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'unauthorized');
  assert.equal(result[0].actionRequired, 'accountVerification');
});

test('fetchAntigravityLimits replaces the matching OAuth account with the live RPC snapshot', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'same-account',
      accountEmail: 'Same@Example.com',
      enabled: true,
      credentials: {
        accessToken: 'token-same',
        refreshToken: 'refresh-same',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-same'
      }
    }]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'same@example.com',
      sourceDetail: 'app',
      windows: [
        { name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.73 }
      ]
    }),
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [{
              displayName: 'Gemini Models',
              buckets: [{ displayName: 'Weekly Limit', window: 'weekly', remainingFraction: 0.41 }]
            }]
          })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].accountEmail, 'same@example.com');
  assert.equal(result[0].source, 'rpc');
  assert.equal(result[0].sourceDetail, 'app');
  assert.equal(result[0].windows[0].remainingPercent, 73);
});

test('fetchAntigravityLimits keeps the OAuth plan when quota data is unavailable', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'one',
      accountEmail: 'one@example.com',
      accountKey: 'account-key',
      enabled: true,
      credentials: {
        accessToken: 'token-one',
        refreshToken: 'refresh-one',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-one'
      }
    }]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => {
      const error = new Error('not running');
      error.status = 'notConfigured';
      throw error;
    },
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
      }
      if (url.endsWith(':fetchAvailableModels') || url.endsWith(':retrieveUserQuota')) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ error: { message: 'The caller does not have permission' } })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].accountEmail, 'one@example.com');
  assert.equal(result[0].accountLabel, 'Paid');
  assert.equal(result[0].status, 'unavailable');
  assert.deepEqual(result[0].windows, []);
});

test('fetchAntigravityLimits does not replace healthy OAuth quota when local RPC returns empty windows', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'same-account',
      accountEmail: 'Same@Example.com',
      enabled: true,
      credentials: {
        accessToken: 'token-same',
        refreshToken: 'refresh-same',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-same'
      }
    }]
  }, {
    // An empty local snapshot must leave the usable OAuth quota in place.
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'same@example.com',
      sourceDetail: 'app',
      windows: []
    }),
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [{
              displayName: 'Gemini Models',
              buckets: [{ displayName: 'Weekly Limit', window: 'weekly', remainingFraction: 0.41 }]
            }]
          })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].accountEmail, 'same@example.com');
  assert.equal(result[0].source, 'oauth');
  assert.equal(result[0].status, 'ok');
  assert.equal(result[0].windows[0].remainingPercent, 41);
});

test('fetchAntigravityLimits replaces grouped OAuth quota with a healthier grouped RPC snapshot', async () => {
  // When both local RPC and OAuth return grouped windows, the live local result
  // (localIsHealthy && localHasGrouped) should win — it is more real-time.
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'same-account',
      accountEmail: 'Same@Example.com',
      enabled: true,
      credentials: {
        accessToken: 'token-same',
        refreshToken: 'refresh-same',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-same'
      }
    }]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'same@example.com',
      sourceDetail: 'app',
      windows: [
        { name: 'Session', kind: 'session', remainingFraction: 0.55 },
        { name: 'Weekly', kind: 'weekly', remainingFraction: 0.80 }
      ]
    }),
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [{
              displayName: 'Gemini Models',
              buckets: [
                { displayName: '5-Hour Limit', window: 'session', remainingFraction: 0.30 },
                { displayName: 'Weekly Limit', window: 'weekly', remainingFraction: 0.60 }
              ]
            }]
          })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].accountEmail, 'same@example.com');
  // Local RPC wins because it is healthy and also has grouped windows.
  assert.equal(result[0].source, 'rpc');
  assert.equal(result[0].windows.some((w) => w.windowMinutes === 300), true);
  assert.equal(result[0].windows[0].remainingPercent, 55); // remainingFraction: 0.55 → remainingPercent: 55
});

test('fetchAntigravityLimits unshifts local RPC when account does not match managed OAuth accounts', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'oauth-account',
      accountEmail: 'oauth@example.com',
      enabled: true,
      credentials: {
        accessToken: 'token-oauth',
        refreshToken: 'refresh-oauth',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-oauth'
      }
    }]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'local@example.com',
      sourceDetail: 'app',
      windows: [
        { name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.73 }
      ]
    }),
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [{
              displayName: 'Gemini Models',
              buckets: [{ displayName: 'Weekly Limit', window: 'weekly', remainingFraction: 0.41 }]
            }]
          })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 2);
  assert.equal(result[0].accountEmail, 'local@example.com');
  assert.equal(result[0].source, 'rpc');
  assert.equal(result[1].accountEmail, 'oauth@example.com');
  assert.equal(result[1].source, 'oauth');
});

test('fetchAntigravityLimits returns unauthorized when probe throws unauthorized status', async () => {
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => {
      const err = new Error('missing CSRF token');
      err.status = 'unauthorized';
      throw err;
    }
  });
  assert.equal(result.provider, 'antigravity');
  assert.equal(result.status, 'unauthorized');
  assert.equal(result.windows.length, 0);
});

test('fetchAntigravityLimits keeps OAuth-only groups when service names share a long prefix', async () => {
  const group = (suffix, remainingFraction) => ({
    displayName: `Claude 5 Experimental Models ${suffix}`,
    buckets: [{ window: 'session', remainingFraction }]
  });
  const localGroup = group('Alpha', 0.28);
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{
      id: 'same-account',
      accountEmail: 'Same@Example.com',
      enabled: true,
      credentials: {
        accessToken: 'token-same',
        refreshToken: 'refresh-same',
        expiresAt: Date.now() + 3600_000,
        clientId: 'client',
        clientSecret: 'secret',
        projectId: 'project-same'
      }
    }]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'same@example.com',
      sourceDetail: 'app',
      windows: [
        { name: 'Gemini 5-hour', kind: 'session', remainingFraction: 0.90 },
        { name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.95 },
        { name: 'Claude/GPT 5-hour', kind: 'session', remainingFraction: null, showMeter: false },
        { name: 'Claude/GPT weekly', kind: 'weekly', remainingFraction: 0 },
        ..._quotaSummaryWindows({ groups: [localGroup] })
      ]
    }),
    fetch: async (url) => {
      if (url.endsWith(':loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ paidTier: { id: 'g1-pro-tier' } }) };
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.80 },
                  { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.85 }
                ]
              },
              {
                displayName: 'Claude and GPT models',
                buckets: [
                  { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, disabled: true },
                  { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0 }
                ]
              },
              {
                displayName: 'Gemini 4 Argon',
                buckets: [
                  {
                    bucketId: 'gemini-argon-wtu-weekly',
                    displayName: 'Gemini 4 Argon Weekly Limit',
                    window: 'weekly',
                    remainingFraction: 0.74,
                    resetTime: '2026-10-23T00:33:37Z'
                  }
                ]
              },
              group('Alpha', 0.10),
              group('Beta', 0.74)
            ]
          })
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].source, 'rpc');
  assert.deepEqual(result[0].windows.slice(0, 5).map((window) => [window.label, window.kind, window.remainingPercent, window.showMeter]), [
    ['Gemini 5-hour', 'session', 90, true],
    ['Gemini weekly', 'weekly', 95, true],
    ['Gemini 4 Argon weekly', 'weekly', 74, true],
    ['Claude/GPT 5-hour', 'session', null, false],
    ['Claude/GPT weekly', 'weekly', 0, true]
  ]);
  const extra = result[0].windows.slice(5);
  assert.deepEqual(extra.map(window => window.remainingPercent), [28, 74]);
  assert.ok(extra.every(({ label }) => label.endsWith(' 5-hour') && label.length <= 32));
  assert.notEqual(extra[0].label, extra[1].label);
});

test('local Antigravity uses CLI quota before RPC', async () => {
  const { hashKey } = require('../../src/shared/hashKey');
  const probe = deviceId => fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    deviceId,
    previousLimits: {
      providers: [{ provider: 'antigravity', source: 'rpc', accountKey: 'old-local' }]
    }
  }, {
    antigravityCliQuota: async () => ({
      sourceDetail: 'cli',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.75 }]
    }),
    antigravityProbe: async () => assert.fail('successful CLI must skip RPC')
  });
  const result = await probe('test-device-a');
  assert.equal(result.source, 'cli');
  assert.equal(result.accountEmail, '');
  assert.equal(result.accountKey, hashKey('antigravity', 'agy-cli', 'test-device-a'));
  assert.equal((await probe('test-device-a')).accountKey, result.accountKey);
  assert.notEqual((await probe('test-device-b')).accountKey, result.accountKey);
  assert.equal(result.windows[0].remainingPercent, 75);
});

test('an unavailable Antigravity CLI falls back to RPC in order', async () => {
  const calls = [];
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => {
      calls.push('cli');
      return null;
    },
    antigravityProbe: async () => {
      calls.push('rpc');
      return { windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.5 }] };
    }
  });
  assert.deepEqual(calls, ['cli', 'rpc']);
  assert.equal(result.source, 'rpc');
});

for (const cliUnavailable of ['missing', 'timeout']) test(`Antigravity keeps the previous CLI quota when CLI is ${cliUnavailable} and RPC is absent`, async () => {
  const previous = {
    provider: 'antigravity', source: 'cli', accountKey: 'CLI', updatedAt: '2026-11-30T00:00:00Z',
    windows: [{ kind: 'weekly', label: 'Gemini weekly', remainingPercent: 75 }]
  };
  const row = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto', previousLimits: { providers: [previous] } }, {
    antigravityCliQuota: async () => {
      if (cliUnavailable === 'timeout') throw new Error('timeout');
      return null;
    },
    antigravityProbe: async () => { throw Object.assign(new Error('absent'), { status: 'notConfigured' }); }
  });
  assert.deepEqual(row, { ...previous, status: 'unavailable' });
});

test('Antigravity hides RPC cache while CLI is live and preserves it for fallback', async t => {
  const { hashKey } = require('../../src/shared/hashKey');
  const deviceId = 'registered-alt-device';
  let cli = false;
  let email = 'first@example.com';
  let now = Date.now();
  const windows = [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction: 0.75 }];
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto', deviceId }, {
    resolveConfigSnapshot: () => ({ antigravityQuotaSource: 'auto' }),
    autoStart: false, autoRetry: false, now: () => now,
    antigravityCliQuota: async () => cli ? { windows } : null,
    antigravityProbe: async () => ({ accountEmail: email, windows })
  });
  t.after(() => runtime.stop());
  async function refresh() {
    now += 60_000;
    await runtime.refresh({ provider: 'antigravity' }, 'manual');
    return runtime.getSnapshot().providers;
  }
  await refresh();
  email = 'second@example.com';
  await refresh();
  cli = true;
  const cliRows = await refresh();
  assert.deepEqual(cliRows.map(row => row.source), ['cli']);
  assert.equal(cliRows[0].accountKey, hashKey('antigravity', 'agy-cli', deviceId));
  const [diagnostics] = runtime.getDiagnostics().providers;
  assert.equal(diagnostics.lastFailureCode, null);
  assert.equal(diagnostics.lastFailureDetail, null);
  cli = false;
  assert.deepEqual((await refresh()).map(row => row.accountEmail).sort(), [
    'first@example.com', 'second@example.com'
  ]);
});

test('Antigravity CLI reset timer still refreshes after an absent then named RPC reading', async t => {
  let now = Date.now();
  let rpcAvailable = false;
  let cliAvailable = false;
  let cliReads = 0;
  const timers = new Map();
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' }, {
    autoStart: false, autoRetry: false, now: () => now,
    setTimeout(callback, delayMs) {
      timers.set(callback, now + delayMs);
      return callback;
    },
    clearTimeout(callback) { timers.delete(callback); },
    antigravityCliQuota: async () => {
      if (!cliAvailable) return null;
      cliReads += 1;
      return { windows: [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction: 0.75,
        resetTime: new Date(now + 30_000).toISOString() }] };
    },
    antigravityProbe: async () => {
      if (!rpcAvailable) throw Object.assign(new Error('absent'), { status: 'notConfigured' });
      return { accountEmail: 'local@example.com', windows: [{ kind: 'weekly', name: 'Gemini weekly', remainingFraction: 0.5 }] };
    }
  });
  t.after(() => runtime.stop());
  const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'manual');
  runtime.start();
  await new Promise(setImmediate);
  assert.equal(runtime.getSnapshot().providers[0].status, 'notConfigured');
  rpcAvailable = true;
  now += 60_000;
  await refresh();
  assert.ok(runtime.getSnapshot().providers.some(row => row.accountEmail === 'local@example.com' && row.status === 'ok'));
  cliAvailable = true;
  now += 60_000;
  await refresh();

  const beforeReset = runtime.getSnapshot();
  assert.deepEqual(beforeReset.providers.map(row => row.source), ['cli']);
  assert.equal(runtime.getDiagnostics().providers[0].lastFailureCode, null);
  const { refreshAt } = nextLimitsResetBoundary(beforeReset, now);
  const timer = [...timers].find(([, at]) => at === refreshAt)?.[0];
  assert.ok(timer, 'the reset timer is scheduled');
  now = refreshAt;
  timers.delete(timer);
  timer();
  await new Promise(setImmediate);
  const [diagnostics] = runtime.getDiagnostics().providers;
  const sources = runtime.getSnapshot().providers.map(row => row.source);
  assert.deepEqual({ cliReads, sources, failure: diagnostics.lastFailureCode, detail: diagnostics.lastFailureDetail }, {
    cliReads: 2, sources: ['cli'], failure: null, detail: null
  });
});

test('omitted Antigravity quota source defaults to CLI-only and skips RPC and OAuth', async (t) => {
  const oauthAccount = {
    id: 'managed',
    accountKey: 'oauth-account-key',
    accountEmail: 'oauth@example.com',
    credentials: { accessToken: 'fixture', projectId: 'fixture' }
  };
  const cliReading = await fetchAntigravityLimits({
    antigravityManagedAccounts: [oauthAccount]
  }, {
    antigravityCliQuota: async () => ({
      sourceDetail: 'cli',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.65 }]
    }),
    antigravityProbe: async () => assert.fail('default CLI mode must skip RPC'),
    fetch: async () => assert.fail('default CLI mode must skip OAuth')
  });
  assert.equal(cliReading.source, 'cli');
  assert.equal(cliReading.status, 'ok');

  const missingCli = await fetchAntigravityLimits({
    antigravityManagedAccounts: [oauthAccount]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => assert.fail('default CLI mode must not fall back to RPC'),
    fetch: async () => assert.fail('default CLI mode must not query OAuth')
  });
  assert.equal(missingCli.source, 'cli');
  assert.equal(missingCli.status, 'notConfigured');

  const runtime = createLimitsRuntime({
    limitProviders: ['antigravity'],
    antigravityManagedAccounts: [oauthAccount],
    previousLimits: {
      providers: [
        { provider: 'antigravity', source: 'cli', accountKey: 'cli-row', status: 'ok', updatedAt: '2026-12-01T00:00:00Z', windows: [{ kind: 'weekly', label: 'Gemini weekly', remainingPercent: 80 }] },
        { provider: 'antigravity', source: 'rpc', accountKey: 'rpc-row', status: 'ok', updatedAt: '2026-12-01T00:00:00Z', windows: [{ kind: 'weekly', label: 'Gemini weekly', remainingPercent: 50 }] },
        { provider: 'antigravity', source: 'oauth', accountKey: oauthAccount.accountKey, accountEmail: oauthAccount.accountEmail, status: 'ok', updatedAt: '2026-12-01T00:00:00Z', windows: [{ kind: 'weekly', label: 'Gemini weekly', remainingPercent: 30 }] }
      ]
    }
  }, {
    autoStart: false,
    autoRetry: false,
    antigravityCliQuota: async () => ({
      sourceDetail: 'cli',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.75 }]
    }),
    antigravityProbe: async () => assert.fail('default CLI mode must skip RPC'),
    fetch: async () => assert.fail('default CLI mode must skip OAuth')
  });
  t.after(() => runtime.stop());
  assert.deepEqual(runtime.getSnapshot().providers.map(row => row.source), ['cli']);
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  assert.deepEqual(runtime.getSnapshot().providers.map(row => row.source), ['cli']);
  assert.equal(runtime.getSnapshot().providers[0].windows[0].remainingPercent, 75);
});

const antigravityOAuthForTests = require('../../src/shared/providers/antigravity/oauth');

function notRunningProbe() {
  return async () => {
    const err = new Error('not running');
    err.status = 'notConfigured';
    throw err;
  };
}

function oauthQuotaFetch() {
  return async (url) => {
    if (url.endsWith(':loadCodeAssist')) {
      return { ok: true, status: 200, json: async () => ({ currentTier: { id: 'standard-tier' } }) };
    }
    if (url.endsWith(':retrieveUserQuotaSummary')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          groups: [{
            displayName: 'Gemini Models',
            buckets: [{ displayName: 'Weekly Limit', window: 'weekly', remainingFraction: 0.41 }]
          }]
        })
      };
    }
    throw new Error(`Unexpected URL ${url}`);
  };
}

function managedOAuthAccount(email = 'oauth@example.com', id = 'oauth-account') {
  return {
    id,
    accountEmail: email,
    enabled: true,
    credentials: {
      accessToken: 'token-oauth',
      refreshToken: 'refresh-oauth',
      expiresAt: Date.now() + 3600_000,
      clientId: 'client',
      clientSecret: 'secret',
      projectId: 'project-oauth'
    }
  };
}

function managedOAuthSlot(email, { id = 'slot-account', enabled = true } = {}) {
  const account = managedOAuthAccount(email, id);
  return {
    id,
    enabled,
    values: {},
    accountKey: antigravityOAuthForTests.accountKey(email),
    owner: {
      metadata: { id, accountEmail: email, enabled },
      credential: account.credentials
    }
  };
}

test('fetchAntigravityLimits reports the live local account address to the host and skips anonymous or aborted probes', async () => {
  const observed = [];
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'local@example.com',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.7 }]
    }),
    onAntigravityLocalAccountObserved: (identity) => observed.push(identity)
  });
  assert.equal(result.accountEmail, 'local@example.com');
  assert.deepEqual(observed, [{ accountEmail: 'local@example.com' }]);

  await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.7 }]
    }),
    onAntigravityLocalAccountObserved: (identity) => observed.push(identity)
  });
  assert.equal(observed.length, 1);

  const controller = new AbortController();
  controller.abort(new Error('superseded'));
  await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    signal: controller.signal,
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'stale@example.com',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.7 }]
    }),
    onAntigravityLocalAccountObserved: (identity) => observed.push(identity)
  });
  assert.equal(observed.length, 1);
});

test('fetchAntigravityLimits keeps the remembered local account selectable while the language server is closed', async () => {
  const result = await fetchAntigravityLimits({ antigravityQuotaSource: 'auto' }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'Local@Example.com' })
  });
  assert.equal(result.provider, 'antigravity');
  assert.equal(result.status, 'notConfigured');
  assert.equal(result.accountEmail, 'local@example.com');
  assert.equal(result.accountKey, antigravityOAuthForTests.accountKey('local@example.com'));
  assert.equal(result.source, 'rpc');
  assert.equal(result.windows.length, 0);
});

test('fetchAntigravityLimits puts the remembered local account ahead of a different managed OAuth account', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com')]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  assert.equal(result.length, 2);
  assert.equal(result[0].accountEmail, 'local@example.com');
  assert.equal(result[0].source, 'rpc');
  assert.equal(result[0].status, 'notConfigured');
  assert.equal(result[1].accountEmail, 'oauth@example.com');
  assert.equal(result[1].source, 'oauth');
});

test('fetchAntigravityLimits does not duplicate a remembered local account that is already managed or in account slots', async () => {
  const disabled = { ...managedOAuthAccount('local@example.com', 'other'), enabled: false };
  const fromLegacy = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com'), disabled]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  assert.deepEqual(fromLegacy.map((row) => row.accountEmail), ['oauth@example.com']);

  const fromSlots = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityAccountSlots: [
      managedOAuthSlot('oauth@example.com', { id: 'slot-oauth', enabled: true }),
      managedOAuthSlot('local@example.com', { id: 'slot-local', enabled: false })
    ]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  assert.deepEqual(fromSlots.map((row) => row.accountEmail), ['oauth@example.com']);
});

test('fetchAntigravityLimits prefers the live local snapshot over the remembered address', async () => {
  const observed = [];
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com')]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({
      accountPlan: 'Google AI Pro',
      accountEmail: 'new-local@example.com',
      windows: [{ name: 'Gemini weekly', kind: 'weekly', remainingFraction: 0.7 }]
    }),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'old-local@example.com' }),
    onAntigravityLocalAccountObserved: (identity) => observed.push(identity),
    fetch: oauthQuotaFetch()
  });
  assert.deepEqual(result.map((row) => row.accountEmail), ['new-local@example.com', 'oauth@example.com']);
  assert.deepEqual(observed, [{ accountEmail: 'new-local@example.com' }]);
});

test('fetchAntigravityLimits skips the remembered local account when local detection is disabled', async (t) => {
  const standalone = await fetchAntigravityLimits({
    antigravityQuotaSource: 'oauth'
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' })
  });
  assert.deepEqual(standalone, []);

  const withManaged = await fetchAntigravityLimits({
    antigravityQuotaSource: 'oauth',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com')]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  assert.deepEqual(withManaged.map((row) => [row.accountEmail, row.source]), [['oauth@example.com', 'oauth']]);

  const runtime = createLimitsRuntime({
    limitProviders: ['antigravity'],
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com')]
  }, {
    autoStart: false,
    autoRetry: false,
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  assert.deepEqual(
    runtime.getSnapshot().providers.map((row) => [row.accountEmail, row.source, row.status]),
    [['local@example.com', 'rpc', 'notConfigured'], ['oauth@example.com', 'oauth', 'ok']]
  );
  runtime.reconfigure({ antigravityQuotaSource: 'oauth' });
  assert.deepEqual(
    runtime.getSnapshot().providers.map((row) => [row.accountEmail, row.source]),
    [['oauth@example.com', 'oauth']]
  );
});

test('fetchAntigravityLimits skips the remembered local account during an account-scoped refresh', async () => {
  const oauthKey = antigravityOAuthForTests.accountKey('oauth@example.com');
  const oauthScoped = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com')],
    limitRefreshScope: { provider: 'antigravity', accountKey: oauthKey, accountEmail: 'oauth@example.com', sourceDetail: 'oauth' }
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  assert.deepEqual(oauthScoped.map((row) => [row.accountEmail, row.source]), [['oauth@example.com', 'oauth']]);

  const keyScoped = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com')],
    limitRefreshScope: { provider: 'antigravity', accountKey: oauthKey }
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: notRunningProbe(),
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  assert.deepEqual(keyScoped.map((row) => [row.accountEmail, row.source]), [['oauth@example.com', 'oauth']]);
});

test('fetchAntigravityLimits keeps transient local failure status for remembered account alongside managed OAuth', async () => {
  const result = await fetchAntigravityLimits({
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [managedOAuthAccount('oauth@example.com')]
  }, {
    antigravityCliQuota: async () => null,
    antigravityProbe: async () => {
      const err = new Error('RPC 503');
      err.status = 'unavailable';
      throw err;
    },
    resolveAntigravityLocalAccount: () => ({ accountEmail: 'local@example.com' }),
    fetch: oauthQuotaFetch()
  });
  assert.deepEqual(
    result.map((row) => [row.accountEmail, row.source, row.status]),
    [['local@example.com', 'rpc', 'unavailable'], ['oauth@example.com', 'oauth', 'ok']]
  );
});
