'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  buildLiveActivityContentState,
  liveActivityRefreshAt,
  normalizeLiveActivityRegistration
} = require('../../src/shared/liveActivity');

const basePreferences = {
  liveActivityEnabled: true,
  hiddenLimitProviders: [],
  providerIDs: [],
  accountKeys: []
};

test('normalizes a Live Activity registration without retaining presentation or arbitrary preferences', () => {
  const registration = normalizeLiveActivityRegistration({
    activityID: 'activity-1',
    token: 'A'.repeat(64),
    locale: 'en-US',
    preferences: {
      ...basePreferences,
      hiddenLimitProviders: ['Cursor', 'cursor', '', 42, 'opencode'],
      providerIDs: ['Claude', 'claude'],
      accountKeys: [' key-1 ', 7],
      liveProviderID: 'codex',
      liveCompactLeading: 'ring',
      languageCode: 'en',
      unexpected: 'should not persist'
    }
  });

  assert.equal(registration.activityID, 'activity-1');
  assert.equal(registration.token, 'a'.repeat(64));
  assert.equal(registration.locale, undefined);
  assert.deepEqual(registration.preferences, {
    ...basePreferences,
    hiddenLimitProviders: ['cursor', 'opencode'],
    providerIDs: ['claude'],
    accountKeys: ['key-1']
  });
});

test('builds a compact ContentState v4 — data only, null fields omitted', () => {
  const stats = {
    updatedAt: '2026-08-01T00:00:00.000Z',
    periods: {
      today: { totalTokens: 62_800_000, costUsd: 2.5, models: { 'gpt-5': 1 } }
    },
    limits: {
      providers: [{
        provider: 'codex',
        status: 'ok',
        accountLabel: 'Plus',
        updatedAt: '2026-08-01T00:00:00.000Z',
        windows: [{ kind: 'weekly', usedPercent: 25, remainingPercent: 75, windowMinutes: 10080 }]
      }]
    }
  };

  const state = buildLiveActivityContentState(
    stats,
    normalizeLiveActivityRegistration({
      activityID: 'activity-1',
      token: 'a'.repeat(64),
      preferences: basePreferences
    }),
    Date.parse('2026-08-01T00:00:00.000Z')
  );

  assert.deepEqual(state, {
    updatedAt: 807235200,
    sourceStale: false,
    usage: {
      today: { tokens: 62_800_000, costUSD: 2.5 },
      month: {}
    },
    quotas: [{
      providerID: 'codex',
      planLabel: 'Plus',
      updatedAt: 807235200,
      windows: [{
        label: 'Weekly',
        kind: 'weekly',
        remainingPercent: 75,
        windowMinutes: 10080
      }]
    }],
    agents: { running: 0, clients: [] }
  });
});

test('registration rejects unremovable IDs and truncated or non-byte tokens', () => {
  for (const activityID of ['a/b', 'x'.repeat(129), {}, '', ['valid']]) {
    assert.throws(() => normalizeLiveActivityRegistration({ activityID, token: 'a'.repeat(64) }), /invalid_live_activity_registration/);
  }
  for (const token of ['a'.repeat(4098), 'a'.repeat(33), ['a'.repeat(64)]]) {
    assert.throws(() => normalizeLiveActivityRegistration({ activityID: 'valid', token }), /invalid_live_activity_registration/);
  }
});

for (const [runtime, api] of [
  ['Node', require('../../src/shared/liveActivity')],
  ['Worker', require('../../worker/src/shared/liveActivity')]
]) {
  const now = Date.parse('2026-10-05T00:00:00Z');
  const appleSeconds = (iso) => Date.parse(iso) / 1000 - 978307200;
  const registration = (preferences = {}) => ({
    preferences: { ...basePreferences, ...preferences }
  });

  test(`${runtime} uses the newest valid device source, never the transport timestamp`, () => {
    const stats = {
      updatedAt: new Date(now).toISOString(),
      devices: [
        { updatedAt: '2026-10-01T00:00:00Z', stale: true },
        { updatedAt: '2026-10-03T00:00:00Z', stale: true },
        { updatedAt: '2099-01-01T00:00:00Z' },
        { updatedAt: 'invalid' }
      ]
    };
    const before = structuredClone(stats);
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.equal(state.updatedAt, appleSeconds('2026-10-03T00:00:00Z'));
    assert.equal(state.sourceStale, true);
    assert.deepEqual(stats, before);
    assert.ok(api.liveActivityStaleDate(state, now / 1000) < now / 1000);
  });

  test(`${runtime} only falls back to stats time when devices are absent or empty`, () => {
    for (const devices of [undefined, []]) {
      const state = api.buildLiveActivityContentState({ updatedAt: new Date(now).toISOString(), devices }, registration(), now);
      assert.equal(state.updatedAt, now / 1000 - 978307200);
      assert.equal(state.sourceStale, false);
    }
    for (const stats of [
      {}, { updatedAt: 'invalid' }, { updatedAt: '2099-01-01T00:00:00Z' },
      { updatedAt: new Date(now).toISOString(), devices: [{ updatedAt: 'invalid' }] },
      { updatedAt: new Date(now).toISOString(), devices: [{ updatedAt: '2099-01-01T00:00:00Z' }] }
    ]) {
      const state = api.buildLiveActivityContentState(stats, registration(), now);
      assert.equal(state.sourceStale, true);
      assert.ok(api.liveActivityStaleDate(state, now / 1000) <= now / 1000);
    }
  });

  test(`${runtime} fifteen-minute age marks the source stale and sets stale-date`, () => {
    const stats = { updatedAt: '2026-10-04T23:40:00Z' }; // 20 minutes before now
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.equal(state.sourceStale, true);
    const fresh = api.buildLiveActivityContentState(
      { updatedAt: '2026-10-04T23:55:00Z' }, registration(), now
    );
    assert.equal(fresh.sourceStale, false);
    assert.equal(
      api.liveActivityStaleDate(fresh, now / 1000),
      Date.parse('2026-10-04T23:55:00Z') / 1000 + 900
    );
  });

  test(`${runtime} preserves missing prices for the period and most recent tool`, () => {
    const today = { totalTokens: 150, costUsd: 1, unpricedTokens: 100,
      clients: { codex: 100 }, clientCosts: { codex: 0 }, clientUnpricedTokens: { codex: 100 },
      sessions: { session: { client: 'codex', lastUsedAt: new Date(now).toISOString() } } };
    const state = api.buildLiveActivityContentState({ periods: { today } }, registration(), now);
    assert.equal(state.usage.today.unpricedTokens, 100);
    assert.deepEqual(state.recent.today, { tokens: 100, costUSD: 0, unpricedTokens: 100 });
  });

  test(`${runtime} keeps reported zero separate from unknown tokens and cost`, () => {
    for (const value of [undefined, null, '', ' ', NaN, Infinity, 'invalid']) {
      const stats = { periods: { today: { totalTokens: value, costUsd: value } } };
      const state = api.buildLiveActivityContentState(stats, registration(), now);
      assert.equal(state.usage.today.tokens, undefined);
      assert.equal(state.usage.today.costUSD, undefined);
    }
    for (const value of [0, '0']) {
      const state = api.buildLiveActivityContentState({ periods: { today: { totalTokens: value, costUsd: value } } }, registration(), now);
      assert.equal(state.usage.today.tokens, 0);
      assert.equal(state.usage.today.costUSD, 0);
    }
  });

  test(`${runtime} quota carries its own freshness, never borrowing the usage source`, () => {
    const stats = {
      updatedAt: new Date(now).toISOString(),
      devices: [{ updatedAt: new Date(now).toISOString(), stale: false }],
      limits: { providers: [{
        provider: 'codex',
        status: 'ok',
        updatedAt: '2026-10-03T00:00:00Z',
        windows: [{ remainingPercent: 75 }]
      }] }
    };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.equal(state.quotas[0].providerID, 'codex');
    assert.equal(state.quotas[0].updatedAt, appleSeconds('2026-10-03T00:00:00Z'));
    assert.equal(state.updatedAt, now / 1000 - 978307200);
    stats.limits.providers[0].stale = true;
    assert.equal(api.buildLiveActivityContentState(stats, registration(), now).quotas[0].stale, true);
    for (const updatedAt of [undefined, 'invalid', '2099-01-01T00:00:00Z']) {
      stats.limits.providers[0].updatedAt = updatedAt;
      assert.equal(api.buildLiveActivityContentState(stats, registration(), now).quotas[0].updatedAt, undefined);
    }
  });

  test(`${runtime} auto selection picks the lowest remaining among ok, non-stale providers`, () => {
    const stats = {
      limits: { providers: [
        { provider: 'cursor', status: 'notConfigured', windows: [{ remainingPercent: 5 }] },
        { provider: 'claude', status: 'ok', updatedAt: new Date(now).toISOString(), windows: [{ remainingPercent: 40 }] },
        { provider: 'codex', status: 'ok', updatedAt: new Date(now).toISOString(), windows: [{ remainingPercent: 10 }] },
        { provider: 'opencode', status: 'ok', stale: true, windows: [{ remainingPercent: 2 }] }
      ] }
    };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    // Cursor (notConfigured) and OpenCode (stale) are skipped despite lower usage.
    assert.equal(state.quotas[0].providerID, 'codex');
  });

  test(`${runtime} auto selection ties and empty quota fall back to catalog order`, () => {
    const stats = {
      limits: { providers: [
        { provider: 'cursor', status: 'ok', windows: [] },
        { provider: 'codex', status: 'ok', windows: [{ remainingPercent: 50 }] },
        { provider: 'claude', status: 'ok', windows: [{ remainingPercent: 50 }] }
      ] }
    };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.equal(state.quotas[0].providerID, 'claude');
    const none = api.buildLiveActivityContentState(
      { limits: { providers: [{ provider: 'cursor', status: 'notConfigured' }] } },
      registration(), now
    );
    assert.equal(none.quotas[0].providerID, 'cursor');
  });

  test(`${runtime} named providers and accounts ride along with the ranked records`, () => {
    const stats = {
      limits: { providers: [
        { provider: 'codex', accountKey: 'a', windows: [{ remainingPercent: 90 }] },
        { provider: 'codex', accountKey: 'b', windows: [{ remainingPercent: 30 }] },
        { provider: 'claude', windows: [{ remainingPercent: 10 }] },
        { provider: 'kiro', windows: [{ remainingPercent: 20 }] },
        { provider: 'cursor', windows: [{ remainingPercent: 95 }] },
        { provider: 'zai', accountKey: 'z', windows: [{ remainingPercent: 99 }] }
      ] }
    };
    const ranked = api.buildLiveActivityContentState(stats, registration(), now);
    assert.deepEqual(ranked.quotas.map((quota) => quota.providerID), ['claude', 'kiro', 'codex']);
    assert.equal(ranked.quotas[2].accountKey, 'b');
    const named = api.buildLiveActivityContentState(
      stats, registration({ providerIDs: ['cursor', 'codex'], accountKeys: ['z'] }), now
    );
    assert.deepEqual(
      named.quotas.map((quota) => `${quota.providerID}:${quota.accountKey || ''}`),
      ['claude:', 'kiro:', 'codex:b', 'codex:a', 'cursor:', 'zai:z']
    );
  });

  test(`${runtime} quota windows are canonical, capped at three and carry structured fields`, () => {
    const stats = {
      limits: { providers: [{
        provider: 'commandcode',
        planLabel: '',
        accountLabel: 'GOAT',
        windows: [
          { kind: 'session', remainingPercent: 70, resetsAt: '2026-10-05T05:00:00Z' },
          { kind: 'weekly', usedPercent: 50 },
          { kind: 'weekly', label: 'Promo', remainingPercent: 99, additional: true },
          { kind: 'daily', remainingPercent: 10 }
        ]
      }] }
    };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.equal(state.quotas[0].planLabel, 'GOAT');
    assert.deepEqual(state.quotas[0].windows, [
      { label: '5-hour', kind: 'session', remainingPercent: 70, resetsAt: appleSeconds('2026-10-05T05:00:00Z') },
      { label: 'Weekly', kind: 'weekly', remainingPercent: 50 },
      { label: 'Daily', kind: 'daily', remainingPercent: 10 }
    ]);
  });

  test(`${runtime} credits windows expose amount and currency without display-only meters`, () => {
    const stats = {
      limits: { providers: [{
        provider: 'deepseek',
        balance: { amount: 30, currency: 'USD', monthSpend: 10 },
        windows: [{ metric: 'credits' }]
      }] }
    };
    const before = structuredClone(stats);
    const state = api.buildLiveActivityContentState(
      stats, registration(), now
    );
    assert.equal(state.quotas[0].windows[0].creditsAmount, 30);
    assert.equal(state.quotas[0].windows[0].creditsCurrency, 'USD');
    assert.equal(state.quotas[0].windows[0].remainingPercent, 75);
    assert.deepEqual(stats, before);
    stats.limits.providers[0].windows[0] = { metric: 'credits', remaining: 0, currency: 'CNY' };
    const zero = api.buildLiveActivityContentState(
      stats, registration(), now
    );
    assert.equal(zero.quotas[0].windows[0].creditsAmount, 0);
    assert.equal(zero.quotas[0].windows[0].creditsCurrency, 'CNY');
  });

  test(`${runtime} Ollama wallets retain money without inventing a quota denominator`, () => {
    const stats = { limits: { providers: [{
      provider: 'ollama', balance: { amount: 20, monthSpend: 80, currency: 'USD' },
      windows: [
        { kind: 'billing', metric: 'credits', label: 'Included credits', remaining: 5, remainingPercent: 25, showMeter: true },
        { kind: 'billing', metric: 'credits', label: 'Credit balance', remaining: 20, showMeter: false }
      ]
    }] } };
    const before = structuredClone(stats);
    const windows = api.buildLiveActivityContentState(stats, registration(), now).quotas[0].windows;
    assert.equal(windows[0].remainingPercent, 25);
    assert.equal(windows[1].remainingPercent, undefined);
    assert.equal(windows[1].creditsAmount, 20);
    assert.deepEqual(stats, before);
    stats.limits.providers[0].provider = 'mistral';
    assert.equal(api.buildLiveActivityContentState(stats, registration(), now).quotas[0].windows[1].remainingPercent, undefined);
    stats.limits.providers[0].provider = 'thirdparty';
    assert.equal(api.buildLiveActivityContentState(stats, registration(), now).quotas[0].windows[1].remainingPercent, 20);
  });

  test(`${runtime} automatic activity keeps waiting distinct and prioritizes its client`, () => {
    const timestamp = new Date(now).toISOString();
    const stats = { periods: { today: { sessions: {
      running: { client: 'claude', lastUsedAt: timestamp, turnEnded: false },
      waiting: { client: 'codex', lastUsedAt: timestamp, waitingForInput: true }
    } } } };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.equal(state.agents.running, 1);
    assert.equal(state.agents.waiting, 1);
    assert.deepEqual(state.agents.clients, ['codex', 'claude']);
    assert.equal(api.buildLiveActivityContentState(stats, registration(), now + 601000).agents.waiting, undefined);
  });

  test(`${runtime} all stale devices override a recent source without rewriting its date`, () => {
    const stats = { devices: [{ updatedAt: new Date(now).toISOString(), stale: true }] };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.equal(state.updatedAt, now / 1000 - 978307200);
    assert.equal(state.sourceStale, true);
    assert.equal(api.liveActivityStaleDate(state, now / 1000), now / 1000);
    stats.devices.push({ updatedAt: new Date(now).toISOString(), stale: false });
    assert.equal(api.buildLiveActivityContentState(stats, registration(), now).sourceStale, false);
  });

  test(`${runtime} ranks three quotas with hidden providers out`, () => {
    const stats = {
      limits: { providers: [
        { provider: 'cursor', status: 'ok', windows: [{ remainingPercent: 1 }] },
        { provider: 'claude', status: 'ok', windows: [{ remainingPercent: 40 }] },
        { provider: 'codex', status: 'ok', windows: [{ remainingPercent: 10 }] },
        { provider: 'opencode', status: 'ok', stale: true, windows: [{ remainingPercent: 2 }] },
        { provider: 'kiro', status: 'ok', windows: [{ remainingPercent: 60 }] }
      ] }
    };
    const auto = api.buildLiveActivityContentState(
      stats, registration({ hiddenLimitProviders: ['cursor'] }), now
    );
    assert.deepEqual(auto.quotas.map((quota) => quota.providerID), ['codex', 'claude', 'kiro']);
  });

  test(`${runtime} the most recent client carries its own share of usage and its quota`, () => {
    const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
    const stats = {
      periods: {
        today: {
          clients: { cursor: 400, claude: 900 },
          clientCosts: { cursor: 1.25 },
          sessions: {
            'claude:a': { client: 'claude', lastUsedAt: at(30) },
            'cursor:b': { client: 'cursor', lastUsedAt: at(2), turnEnded: true }
          }
        },
        month: { clients: { cursor: 4000 } }
      },
      limits: { providers: [
        { provider: 'claude', windows: [{ remainingPercent: 10 }] },
        { provider: 'codex', windows: [{ remainingPercent: 20 }] },
        { provider: 'kiro', windows: [{ remainingPercent: 30 }] },
        { provider: 'cursor', windows: [{ remainingPercent: 90 }] }
      ] }
    };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.deepEqual(state.recent, {
      client: 'cursor',
      today: { tokens: 400, costUSD: 1.25 },
      month: { tokens: 4000 }
    });
    assert.deepEqual(state.quotas.map((quota) => quota.providerID), ['claude', 'codex', 'kiro', 'cursor']);
    assert.equal(api.buildLiveActivityContentState({}, registration(), now).recent, undefined);
  });

  test(`${runtime} output speed only counts timed output, capped at the period output`, () => {
    const period = { timedOutputTokens: 1000, timedDurationMs: 20_000, outputTokens: 500 };
    let state = api.buildLiveActivityContentState({ periods: { today: period } }, registration(), now);
    assert.equal(state.usage.today.outputTPS, 25);
    for (const changes of [{ timedDurationMs: 0 }, { timedOutputTokens: 0 }, { capabilities: { throughput: false } }]) {
      state = api.buildLiveActivityContentState({ periods: { today: { ...period, ...changes } } }, registration(), now);
      assert.equal(state.usage.today.outputTPS, undefined);
    }
  });

  test(`${runtime} counts running sessions once and schedules the refresh at the earliest expiry`, () => {
    const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
    const stats = {
      periods: {
        today: { sessions: {
          'claude:a': { client: 'claude', lastUsedAt: at(1) },
          'codex:b': { client: 'codex', lastUsedAt: at(4) },
          'claude:c': { client: 'claude', lastUsedAt: at(2) },
          'claude:done': { client: 'claude', lastUsedAt: at(1), turnEnded: true },
          'cursor:old': { client: 'cursor', lastUsedAt: at(30) },
          'codex:gone': { client: 'codex', lastUsedAt: at(1), archived: true }
        } },
        month: { sessions: { 'claude:a': { client: 'claude', lastUsedAt: at(1) } } }
      }
    };
    const state = api.buildLiveActivityContentState(stats, registration(), now);
    assert.deepEqual(state.agents, { running: 3, clients: ['claude', 'codex'] });
    assert.equal(api.liveActivityRefreshAt(stats, now), now - 4 * 60_000 + 10 * 60_000 + 1);
    assert.equal(api.liveActivityRefreshAt({ periods: {} }, now), null);
  });
}


for (const [runtime, api] of [
  ['Node', require('../../src/shared/liveActivity')],
  ['Worker', require('../../worker/src/shared/liveActivity')]
]) {
  test(`${runtime} bounded pushes preserve explicitly selected accounts before fillers`, () => {
    const now = Date.now();
    const providers = [
      ...['claude', 'codex', 'cursor'].map((provider, index) => ({ provider, accountKey: `ranked-${index}`, windows: [{ remainingPercent: index }] })),
      ...['kiro', 'zai'].flatMap((provider) => [0, 1, 2, 3].map((index) => ({ provider, accountKey: `${provider}-${index}`, windows: [{ remainingPercent: 50 + index }] })))
    ];
    const state = api.buildLiveActivityContentState({ limits: { providers } },
      { preferences: { providerIDs: ['kiro', 'zai'], accountKeys: ['kiro-3'] } }, now);
    assert(state.quotas.some((quota) => quota.accountKey === 'kiro-3'));
    assert(state.quotas.some((quota) => quota.providerID === 'zai'));
    assert(state.quotas.length <= 8);
  });

  test(`${runtime} Unicode multi-account states and the full APNs body stay inside their byte budgets`, () => {
    const now = Date.now();
    const ids = ['claude', 'codex', 'cursor', 'kiro', 'zai', 'alibaba', 'commandcode', 'volcengine'];
    const providers = ids.map((provider, index) => ({
      provider, status: 'ok', updatedAt: new Date(now).toISOString(),
      accountKey: 'x'.repeat(63) + index, planLabel: '方案'.repeat(35),
      windows: ['session', 'weekly', 'billing'].map((kind) => ({ kind,
        remainingPercent: index + 50, resetsAt: '2026-11-01T00:00:00Z', windowMinutes: 10080 }))
    }));
    const state = api.buildLiveActivityContentState({ updatedAt: new Date(now).toISOString(), limits: { providers } },
      { preferences: { providerIDs: ids, accountKeys: [providers.at(-1).accountKey] } }, now);
    assert(state.quotas.some((quota) => quota.accountKey === providers.at(-1).accountKey));
    assert(Buffer.byteLength(JSON.stringify(state)) <= api.MAX_CONTENT_STATE_BYTES);
    const body = api.liveActivityPushBody(state, Math.floor(now / 1000));
    assert(Buffer.byteLength(body) <= 4096);
    assert.deepEqual(JSON.parse(body).aps['content-state'], state);
  });

  test(`${runtime} provider lease expiry schedules both running and non-running fallback transitions`, () => {
    const now = Date.now();
    for (const state of ['running', 'waiting', 'idle']) {
      const lastUsedAt = new Date(now - (state === 'running' ? 20 * 60_000 : 1000)).toISOString();
      const stats = { periods: { today: { sessions: { one: { client: 'claude', lastUsedAt,
        liveActivity: { state, observedAt: new Date(now).toISOString() } } } } } };
      const before = api.buildLiveActivityContentState(stats, {}, now).agents.running;
      const after = api.buildLiveActivityContentState(stats, {}, now + 30_000).agents.running;
      assert.equal(before, state === 'running' ? 1 : 0);
      assert.equal(after, state === 'running' ? 0 : 1);
      assert.equal(api.liveActivityRefreshAt(stats, now), now + 30_000);
    }
  });
}


for (const [runtime, api] of [
  ['Node', require('../../src/shared/liveActivity')],
  ['Worker', require('../../worker/src/shared/liveActivity')]
]) {
  test(`${runtime} optional plan labels never evict another referenced account`, () => {
    const quotas = Array.from({ length: 5 }, (_, index) => ({
      providerID: 'codex', accountKey: 'x'.repeat(63) + index,
      planLabel: '方案'.repeat(60), updatedAt: 800000000.123, stale: false,
      windows: ['session', 'weekly', 'billing'].map((kind) => ({
        label: kind, kind, remainingPercent: 20.123, resetsAt: 800010000.123, windowMinutes: 10080
      }))
    }));
    const state = { updatedAt: 800000000.123, usage: { today: { tokens: 100, costUSD: 1 }, month: {} }, quotas, agents: { running: 0, clients: [] } };
    assert(Buffer.byteLength(JSON.stringify(state)) > api.MAX_CONTENT_STATE_BYTES);
    const fitted = api.fitLiveActivityContentState(state, { accountKeys: quotas.map((quota) => quota.accountKey) });
    assert.deepEqual(fitted.quotas.map((quota) => quota.accountKey), quotas.map((quota) => quota.accountKey));
    assert(fitted.quotas.every((quota) => quota.planLabel === undefined));
    assert(Buffer.byteLength(JSON.stringify(fitted)) <= api.MAX_CONTENT_STATE_BYTES);
  });
}

for (const [runtime, modulePath] of [
  ['Node', '../../src/shared/liveActivity'], ['Worker', '../../worker/src/shared/liveActivity']
]) {
  test(`${runtime} activity counts match macOS conversation groups, not accounting records`, () => {
    const api = require(modulePath);
    const presentation = require('../../src/electron/renderer/edgeDock/presentation');
    const now = Date.now();
    const at = new Date(now - 1000).toISOString();
    const session = (id, extra = {}) => ({ client: 'codex', sessionId: id, totalTokens: 1,
      lastUsedAt: at, turnEnded: false, ...extra });
    const base = { 'codex:a': session('a'), 'codex:b': session('b'), 'codex:c': session('c'),
      'codex:child-a': session('child-a', { parentSessionId: 'a' }),
      'codex:child-b': session('child-b', { parentSessionId: 'b' }) };
    const conversation = '11111111-1111-4111-8111-111111111111';
    const cases = [
      ['five accounting records / three conversations', { today: { sessions: base } }, 3, 0],
      ['same T3 conversation', { today: { sessions: {
        'codex:a': session('a', { t3ThreadId: conversation }),
        'codex:b': session('b', { t3ThreadId: conversation }) } } }, 1, 0],
      ['native Codex continuation', { today: { sessions: {
        'codex:a': session('a', { nativeSessionId: conversation }),
        'codex:b': session('b', { nativeSessionId: conversation }) } } }, 1, 0],
      ['background reviews excluded', { today: { sessions: {
        'codex:a': session('a'), 'codex:review': session('review', { sessionKind: 'background-review' }) } } }, 1, 0],
      ['waiting child of running parent', { today: { sessions: {
        'codex:a': session('a'), 'codex:child': session('child', { parentSessionId: 'a', waitingForInput: true }) } } }, 1, 0],
      ['waiting parent and child', { today: { sessions: {
        'codex:a': session('a', { waitingForInput: true }),
        'codex:child': session('child', { parentSessionId: 'a', waitingForInput: true }) } } }, 0, 1],
      ['missing parent remains independent', { today: { sessions: {
        'codex:a': session('a'), 'codex:child': session('child', { parentSessionId: 'missing' }) } } }, 2, 0],
      ['month source retained, accounting duplicate counted once', {
        today: { sessions: { 'codex:a': session('a', { turnEnded: true }) } },
        month: { sessions: { 'codex:a': session('a') } } }, 1, 0],
      ['idle activity overlay', { today: { sessions: { 'codex:a': session('a') },
        sessionActivity: { 'codex:a': { state: 'idle', observedAt: at } } } }, 0, 0],
      ['zero-token accounted row', { today: { sessions: { 'codex:a': session('a', { totalTokens: 0 }) } } }, 1, 0],
      ['Grok Bot without explicit open turn', { today: { sessions: {
        'cursor:sand-subagent-a': { client: 'cursor', sessionId: 'sand-subagent-a', totalTokens: 1, lastUsedAt: at } } } }, 0, 0],
      ['Grok Bot group', { today: { sessions: {
        'cursor:sand-subagent-a': { client: 'cursor', sessionId: 'sand-subagent-a', totalTokens: 1, lastUsedAt: at, turnEnded: false },
        'cursor:sand-subagent-b': { client: 'cursor', sessionId: 'sand-subagent-b', totalTokens: 1, lastUsedAt: at, turnEnded: false } } } }, 1, 0]
    ];
    for (const [name, periods, expectedRunning, expectedWaiting] of cases) {
      const stats = { periods };
      const original = structuredClone(stats);
      const [cell] = presentation.buildEdgeDockCells(stats,
        { items: [{ type: 'stat', metric: presentation.SESSIONS_METRIC }] });
      const desktop = { running: presentation.runningSessionSummary(cell.sessions, now).count,
        waiting: presentation.waitingSessionSummary(cell.sessions, now).count };
      const pushed = api.buildLiveActivityContentState(stats, {}, now).agents;
      assert.deepEqual(desktop, { running: expectedRunning, waiting: expectedWaiting }, `${name}: desktop oracle`);
      assert.deepEqual({ running: pushed.running, waiting: pushed.waiting || 0 }, desktop, name);
      assert.deepEqual(stats, original, `${name}: no accounting mutation`);
    }
  });
}

test('pending ACP observations reach authenticated devices and expire without increasing accounting totals', () => {
  const { syncPayload } = require('../../src/shared/syncPayload');
  const { aggregateDevices, mergeDeviceRecord } = require('../../src/shared/usage');
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  const summary = { deviceId: 'source', updatedAt: observedAt, today: { totalTokens: 0 },
    nativeSessions: { today: { 'antigravity:session': { sessionId: 'session', client: 'antigravity',
      native: true, tokenDataUnavailable: true, title: 'private', liveActivity: { state: 'running', observedAt } } } } };
  const wire = syncPayload(summary);
  assert.deepEqual(wire.pendingAntigravityActivity, { session: observedAt });
  assert.equal(wire.nativeSessions, undefined);
  const record = mergeDeviceRecord(null, wire);
  const stats = aggregateDevices([record], 60000, now);
  assert.equal(stats.periods.today.totalTokens, 0);
  assert.deepEqual(stats.periods.today.sessions && Object.keys(stats.periods.today.sessions), []);
  assert.equal(buildLiveActivityContentState(stats, {}, now).agents.running, 1);
  assert.equal(buildLiveActivityContentState(stats, {}, now + 30000).agents.running, 0);
  assert.equal(liveActivityRefreshAt(stats, now), now + 30000);
  assert.equal(mergeDeviceRecord(record, { ...summary, nativeSessions: undefined }).pendingAntigravityActivity, undefined);
});

test('push uses complete daily session detail or marks activity unknown without changing accounting', async () => {
  const { aggregateDevices, normalizeDeviceRecord } = require('../../src/shared/usage');
  const { dailyRangeKeys, encodeFixedRangeSnapshot } = require('../../src/shared/fixedRangeSync');
  const { recoverActivityDevice } = require('../../src/shared/liveActivity');
  const observedAt = '2026-12-02T12:00:00Z';
  const now = Date.parse(observedAt);
  const day = '2026-12-02';
  const period = { totalTokens: 51, sessions: {
    'codex:work': {client: 'codex', sessionId: 'work', totalTokens: 51, lastUsedAt: observedAt}
  } };
  const device = normalizeDeviceRecord({
    deviceId: 'desk', updatedAt: observedAt, today: {totalTokens: 51}, month: {totalTokens: 51},
    sessionDetailsOmitted: { today: 1, month: 1 },
    periodWindows: { today: { key: day, endsAt: '2026-12-03T00:00:00Z' },
      month: { key: '2026-12', endsAt: '2027-01-01T00:00:00Z' } }
  });
  const dates = dailyRangeKeys({start: '2026-11-02', end: day});
  const snapshot = { ...encodeFixedRangeSnapshot({ dailySessionPeriods:
    Object.fromEntries(dates.map(key => [key, key === day ? period : {totalTokens: 0}])) },
  {maxPageBytes: 65536}), observedAt: device.updatedAt, revision: 'current' };
  const state = dev => buildLiveActivityContentState(aggregateDevices([dev], 60000, now), {}, now);
  const incomplete = state(device);
  assert.equal(incomplete.agents.incomplete, true);
  assert.equal(incomplete.recent, undefined);
  const recovered = await recoverActivityDevice(device, snapshot, i => snapshot.pages[i], now);
  assert.equal(state(recovered).agents.running, 1);
  assert.equal(state(recovered).recent.client, 'codex');
  assert.equal(state(recovered).agents.incomplete, undefined);
  assert.deepEqual(state(recovered).usage, incomplete.usage);
  const stale = await recoverActivityDevice(device, {...snapshot, observedAt: 'stale'}, i => snapshot.pages[i], now);
  assert.equal(state(stale).agents.incomplete, true);
  const missing = await recoverActivityDevice(device, snapshot, () => undefined, now);
  assert.equal(state(missing).agents.incomplete, true);
});

test('resumed pending Antigravity replaces archived presentation while preserving measured usage', () => {
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  const stats = { devices: [{pendingAntigravityActivity:{abc:observedAt}}], periods: {today:{
    totalTokens:155, sessions:{'antigravity:abc':{client:'antigravity',sessionId:'abc',totalTokens:155,
      archived:true,lastUsedAt:observedAt}}
  }}};
  const state = buildLiveActivityContentState(stats, {}, now);
  assert.equal(state.agents.running, 1);
  assert.equal(state.usage.today.tokens, 155);
  assert.equal(buildLiveActivityContentState(stats, {}, now + 30000).agents.running, 0);
});

test('explicit Alibaba plan survives crowded regional selections; old unscoped keys still resolve', () => {
  const accounts = Array.from({length:9}, (_, i) => ({provider:'alibaba',
    accountKey:i < 2 ? 'uid' : 'other-'+i, region:i === 1 ? 'intl' : 'cn',
    windows:[{kind:'weekly', remainingPercent:i === 1 ? 99 : i}]}));
  const stats = {limits:{providers:accounts}};
  const select = key => buildLiveActivityContentState(stats,
    {preferences:{providerIDs:['alibaba'],accountKeys:[key]}}).quotas;
  assert(select('uid:intl').some(row => row.accountKey === 'uid' && row.region === 'intl'));
  assert(select('uid').some(row => row.accountKey === 'uid' && row.region === 'cn'));
});

test('ActivityKit uses the newest valid observation across periods independently of the accounting row', () => {
  const now = Date.now();
  const at = delta => new Date(now + delta).toISOString();
  const key = 'codex:x';
  const complete = { client: 'codex', sessionId: 'x', lastUsedAt: at(-60000), turnEnded: true, totalTokens: 100 };
  const waiting = { state: 'waiting', observedAt: at(-1000) };
  const idle = { state: 'idle', observedAt: at(-3000) };
  const month = { sessions: { [key]: { ...complete, liveActivity: idle } } };
  const cases = [
    {month, today:{sessions:{[key]:{...complete, liveActivity:waiting}}}, expected:'waiting'},
    {month, today:{sessionActivity:{[key]:waiting}}, expected:'waiting'},
    {month:{sessions:{[key]:{...complete,liveActivity:waiting}}}, today:{sessionActivity:{[key]:idle}}, expected:'waiting'},
    {month, today:{sessions:{[key]:{...complete,archived:true,liveActivity:waiting}}}, expected:'idle'},
    {month, today:{sessionActivity:{[key]:{...waiting,observedAt:at(5000)}}}, expected:'idle'},
    {month:{sessions:{[key]:{...complete,liveActivity:{...idle,observedAt:waiting.observedAt}}}},
      today:{sessionActivity:{[key]:waiting}}, expected:'waiting'}
  ];
  for (const {month, today, expected} of cases) {
    const stats = { periods: {today, month} };
    const agents = buildLiveActivityContentState(stats, {}, now).agents;
    assert.equal(agents.waiting || 0, expected === 'waiting' ? 1 : 0);
    assert.equal(agents.running, 0);
    const lease = expected === 'waiting' ? waiting : idle;
    assert.equal(liveActivityRefreshAt(stats, now), Date.parse(lease.observedAt) + 30000);
  }
});
