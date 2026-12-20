'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

test('public stats periods strip every project identity field', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const periods = worker.publicPeriods({ today: {
    codexOllamaTokens: 1,
    projects: {
      'private-client': { label: 'Private-Client', tokens: 1, clients: { codex: 1 } }
    },
    sessions: { 'codex:s1': {
      client: 'codex', sessionId: 's1', totalTokens: 1,
      projectId: 'sha256:secret', projectLabel: 'Private-Client', projectPath: '/Users/alice/Private-Client',
      title: 'Private conversation', preview: 'Private preview', first_user_message: 'Private prompt'
    } }
  } });
  assert.deepEqual(periods.today.sessions['codex:s1'], { client: 'codex', sessionId: 's1', totalTokens: 1 });
  assert.equal(Object.hasOwn(periods.today, 'projects'), false);
  assert.equal(Object.hasOwn(periods.today, 'codexOllamaTokens'), false);
  const json = JSON.stringify(periods);
  assert.doesNotMatch(json, /Private-Client/);
  assert.doesNotMatch(json, /private-client/);
  assert.doesNotMatch(json, /Private conversation|Private preview|Private prompt/);
});

test('Worker keeps Codex provider usage on authenticated stats only', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const device = {
    deviceId: 'fixture',
    updatedAt: new Date().toISOString(),
    allTime: {
      totalTokens: 120,
      clients: { codex: 100, opencode: 20 },
      codexOllamaTokens: 40,
      clientModels: { codex: { 'ollama-model': 40, 'other-model': 60 } },
      codexOllamaModels: { 'ollama-model': 40 },
      sessions: {
        'codex:local': { client: 'codex', sessionId: 'local', totalTokens: 100, providers: { ollama: 40, openai: 60 } },
        'opencode:other': { client: 'opencode', sessionId: 'other', totalTokens: 20, providers: { openai: 20 } }
      }
    }
  };
  const hub = new worker.HubDO({ storage: {
    async get() { return undefined; },
    async list({ prefix }) { return prefix === 'dev:' ? new Map([['dev:fixture', device]]) : new Map(); }
  } }, { TOKEN_MONITOR_SECRET: 'secret', PUBLIC_STATS_ENABLED: '1' });

  const publicResponse = await hub.fetch(new Request('https://example.com/api/public/stats'));
  assert.equal(publicResponse.status, 200);
  const publicPeriod = (await publicResponse.json()).periods.allTime;
  assert.equal(Object.hasOwn(publicPeriod, 'codexOllamaTokens'), false);
  assert.equal(Object.hasOwn(publicPeriod, 'codexOllamaModels'), false);
  assert.equal(Object.hasOwn(publicPeriod.sessions['codex:local'], 'providers'), false);
  assert.equal(publicPeriod.sessions['codex:local'].totalTokens, 100);
  assert.deepEqual(publicPeriod.sessions['opencode:other'].providers, { openai: 20 });

  const authenticatedResponse = await hub.fetch(new Request('https://example.com/api/stats', {
    headers: { authorization: 'Bearer secret' }
  }));
  assert.equal(authenticatedResponse.status, 200);
  const authenticatedPeriod = (await authenticatedResponse.json()).periods.allTime;
  assert.equal(authenticatedPeriod.codexOllamaTokens, 40);
  assert.deepEqual(authenticatedPeriod.codexOllamaModels, { 'ollama-model': 40 });
  assert.deepEqual(authenticatedPeriod.sessions['codex:local'].providers, { ollama: 40, openai: 60 });
});

test('Worker ingest never stores conversation text from an untrusted sender', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const stored = new Map();
  const hub = new worker.HubDO({
    storage: {
      async get(key) { return stored.get(key); },
      async put(key, value) { stored.set(key, value); },
      async list({ prefix }) {
        return new Map([...stored].filter(([key]) => key.startsWith(prefix)));
      }
    }
  }, { TOKEN_MONITOR_SECRET: 'secret' });

  const response = await hub.fetch(new Request('https://example.com/api/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({
      deviceId: 'private-device',
      today: { totalTokens: 1, sessions: {
        'codex:review': {
          client: 'codex', sessionId: 'review', totalTokens: 1,
          title: 'Private title', preview: 'Private preview', first_user_message: 'Private prompt',
          sessionKind: 'background-review'
        }
      } }
    })
  }));

  assert.equal(response.status, 200);
  const session = stored.get('dev:private-device').periods.today.sessions['codex:review'];
  assert.equal(session.sessionKind, 'background-review');
  assert.equal(session.title, '');
  assert.doesNotMatch(JSON.stringify(stored.get('dev:private-device')), /Private title|Private preview|Private prompt/);
});

test('Worker public stats strip every account identity and plan field', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const now = new Date().toISOString();
  const device = {
    deviceId: 'macbook',
    updatedAt: now,
    receivedAt: now,
    limits: {
      updatedAt: now,
      providers: [{
        provider: 'opencode',
        accountKey: 'sha256:private',
        webAccountKey: 'sha256:private-web',
        accountKeyAliases: ['sha256:private-legacy'],
        accountEmail: 'work@example.com',
        accountName: 'work',
        accountLabel: 'work',
        planLabel: 'Go',
        workspaceKind: 'personal',
        status: 'ok',
        source: 'web',
        updatedAt: now,
        windows: [],
        usageSummary: {
          period: 'month',
          requests: 12,
          inputTokens: 345,
          standardCost: 8,
          actualCost: 3
        }
      }]
    }
  };
  const hub = new worker.HubDO({
    storage: {
      // The one unauthenticated route must not reach for the document holding
      // what the user pays, not even to read a version off it and drop it again.
      async get(key) { throw new Error(`public stats must not read storage key: ${key}`); },
      async list(options) {
        assert.ok(['dev:', 'title-policy:'].includes(options.prefix));
        return options.prefix === 'dev:' ? new Map([['dev:macbook', device]]) : new Map();
      }
    }
  }, { PUBLIC_STATS_ENABLED: '1' });

  const response = await hub.fetch(new Request('https://example.com/api/public/stats'));
  assert.equal(response.status, 200);
  const payload = await response.json();
  const provider = payload.limits.providers[0];
  assert.equal(provider.provider, 'opencode');
  for (const field of ['accountKey', 'webAccountKey', 'accountKeyAliases', 'accountEmail', 'accountName', 'accountLabel', 'planLabel', 'workspaceKind']) {
    assert.equal(Object.hasOwn(provider, field), false, `${field} should stay private`);
  }
  assert.equal(Object.hasOwn(provider, 'usageSummary'), false, 'detailed usage should stay private');
  assert.equal(Object.hasOwn(payload, 'devices'), false);
  assert.equal(Object.hasOwn(payload, 'deviceHistoryRevision'), false);
});

// clientHealth says which of a machine's directories exist and whether a
// background sync is failing. It rides on the device record, which the public
// route drops wholesale — so the only way it could surface is a cross-device
// rollup at the top level, where `...rest` would carry it straight through.
test('Worker public stats carry no client health', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const now = new Date().toISOString();
  const device = {
    deviceId: 'macbook',
    updatedAt: now,
    receivedAt: now,
    clientHealth: {
      clients: {
        antigravity: {
          source: { state: 'detected', detectedCount: 1, checkedCount: 3, checks: [{ id: 'antigravity-cli-data', exists: false }] },
          collection: { state: 'failed', lastAttemptAt: now },
          data: { liveTokens: 0 },
          diagnostics: ['sync-timeout']
        }
      }
    }
  };
  // Guards only the public request: the authenticated read below legitimately
  // reaches for the subscription document to stamp its version.
  let publicRequestInFlight = true;
  const hub = new worker.HubDO({
    storage: {
      async get(key) {
        if (publicRequestInFlight) throw new Error(`public stats must not read storage key: ${key}`);
        return undefined;
      },
      async list() { return new Map([['dev:macbook', device]]); }
    }
  }, { PUBLIC_STATS_ENABLED: '1' });

  const payload = await (await hub.fetch(new Request('https://example.com/api/public/stats'))).json();
  publicRequestInFlight = false;
  assert.equal(Object.hasOwn(payload, 'clientHealth'), false);
  const json = JSON.stringify(payload);
  assert.doesNotMatch(json, /antigravity-cli-data/);
  assert.doesNotMatch(json, /sync-timeout/);

  // The authenticated route is where it belongs, and still per device only.
  const stats = await hub.statsWithSubscriptionVersion();
  assert.equal(stats.devices[0].clientHealth.clients.antigravity.overall, 'attention');
  assert.equal(Object.hasOwn(stats, 'clientHealth'), false);
});

test('Worker authenticated stats expose the effective staleness threshold', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const hub = new worker.HubDO({
    storage: { async get() { return undefined; }, async list() { return new Map(); } }
  }, { STALE_AFTER_MS: '7654321' });

  const stats = await hub.statsWithSubscriptionVersion();

  assert.equal(stats.staleAfterMs, 7654321);
  // A hub nobody has written to reports an empty version rather than omitting
  // the field, so a device holding nothing compares equal and asks for nothing.
  assert.equal(stats.subscriptionsUpdatedAt, '');
  // And the version is not on the shape the public route is built from.
  assert.equal('subscriptionsUpdatedAt' in await hub.getStats(), false);
});

test('Worker retains the device multi-account signal through ingest but omits it from public stats', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const stored = new Map();
  const hub = new worker.HubDO({ storage: {
    async get(key) { return stored.get(key); },
    async put(key, value) { stored.set(key, value); },
    async list({ prefix }) { return new Map([...stored].filter(([key]) => key.startsWith(prefix))); }
  } }, { TOKEN_MONITOR_SECRET: 'secret', PUBLIC_STATS_ENABLED: '1' });
  const response = await hub.fetch(new Request('https://example.com/api/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
    body: JSON.stringify({ deviceId: 'multi-device', limits: {
      multiAccountProviders: ['deepseek', 'unknown', 'deepseek'],
      providers: ['a', 'b'].map(accountKey => ({ provider: 'deepseek', accountKey, status: 'ok' }))
    } })
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(stored.get('dev:multi-device').limits.multiAccountProviders, ['deepseek']);
  const authenticated = await hub.statsWithSubscriptionVersion();
  assert.deepEqual(authenticated.devices[0].limits.multiAccountProviders, ['deepseek']);
  assert.equal(authenticated.limits.providers.length, 2);
  const publicResponse = await hub.fetch(new Request('https://example.com/api/public/stats'));
  assert.equal(publicResponse.status, 200);
  const payload = await publicResponse.json();
  assert.equal(payload.limits.providers.length, 2);
  assert.doesNotMatch(JSON.stringify(payload), /multiAccountProviders|accountKey/);
});
