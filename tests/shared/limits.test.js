'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  aggregateLimits,
  mergeCodexTransientWindows,
  normalizeLimitProvider,
  normalizeLimitWindow,
  publicLimits,
  syncLimits
} = require('../../src/shared/limits/core');
const { collectLimitsOnce } = require('../../src/shared/limits/collector');
const { codexAccountKey } = require('../../src/shared/providers/codex/auth');
const { hashKey } = require('../../src/shared/hashKey');
const { aggregateDevices: aggregateNodeDevices } = require('../../src/shared/usage');
const { aggregateDevices: aggregateWorkerDevices } = require('../../worker/src/shared/usage');
const { aggregateLimits: aggregateWorkerLimits } = require('../../worker/src/shared/limits/core');

function codexProvider(accountKey, accountEmail, remainingPercent, updatedAt) {
  return {
    provider: 'codex',
    accountKey,
    accountName: accountEmail.split('@')[0],
    accountEmail,
    accountLabel: 'Plus',
    status: 'ok',
    source: 'rpc',
    sourceDetail: 'managed',
    updatedAt,
    windows: [
      {
        kind: 'session',
        usedPercent: 100 - remainingPercent,
        remainingPercent,
        resetsAt: '2026-06-14T18:00:00.000Z',
        windowMinutes: 300
      }
    ]
  };
}

function mimoProvider(accountKey, accountName, usedPercent, updatedAt) {
  return {
    provider: 'mimo',
    accountKey,
    accountName,
    accountLabel: 'Token Plan',
    status: 'ok',
    source: 'web',
    updatedAt,
    windows: [
      {
        kind: 'billing',
        usedPercent,
        remainingPercent: 100 - usedPercent,
        resetsAt: '',
        windowMinutes: null
      }
    ]
  };
}

function claudeProvider(accountKey, accountEmail, remainingPercent, updatedAt) {
  return {
    provider: 'claude',
    accountKey,
    accountName: accountEmail.split('@')[0],
    accountEmail,
    accountLabel: 'Max 5x',
    status: 'ok',
    source: 'oauth',
    updatedAt,
    windows: [{
      kind: 'session',
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      resetsAt: '2026-07-25T15:00:00.000Z',
      windowMinutes: 300
    }]
  };
}

test('aggregateLimits keeps distinct Claude accounts and dedupes each one across devices', () => {
  const aggregate = aggregateLimits([
    {
      deviceId: 'macbook',
      limits: {
        updatedAt: '2026-07-25T10:01:00.000Z',
        providers: [
          claudeProvider('sha256:claude-a', 'a@example.com', 18, '2026-07-25T10:00:00.000Z'),
          claudeProvider('sha256:claude-b', 'b@example.com', 72, '2026-07-25T10:01:00.000Z')
        ]
      }
    },
    {
      deviceId: 'desktop',
      limits: {
        updatedAt: '2026-07-25T10:05:00.000Z',
        providers: [
          claudeProvider('sha256:claude-a', 'a@example.com', 48, '2026-07-25T10:04:00.000Z'),
          claudeProvider('sha256:claude-b', 'b@example.com', 82, '2026-07-25T10:05:00.000Z')
        ]
      }
    }
  ], 0, Date.parse('2026-07-25T10:06:00.000Z'));

  const providers = aggregate.providers.filter((provider) => provider.provider === 'claude');
  assert.equal(providers.length, 2);
  assert.deepEqual(
    new Set(providers.map((provider) => provider.accountKey)),
    new Set(['sha256:claude-a', 'sha256:claude-b'])
  );
  assert.equal(
    providers.find((provider) => provider.accountKey === 'sha256:claude-a').windows[0].remainingPercent,
    48
  );
  assert.equal(
    providers.find((provider) => provider.accountKey === 'sha256:claude-b').windows[0].remainingPercent,
    82
  );
});

test('aggregateLimits preserves distinct Codex accounts by hashed account key', () => {
  const aggregate = aggregateLimits([
    {
      deviceId: 'macbook',
      limits: {
        updatedAt: '2026-06-14T10:00:00.000Z',
        providers: [
          codexProvider('sha256:codex-a', 'a@example.com', 18, '2026-06-14T10:00:00.000Z'),
          codexProvider('sha256:codex-b', 'b@example.com', 72, '2026-06-14T10:01:00.000Z')
        ]
      }
    }
  ], 0, Date.parse('2026-06-14T10:02:00.000Z'));

  const codexProviders = aggregate.providers.filter((provider) => provider.provider === 'codex');
  assert.equal(codexProviders.length, 2);
  assert.deepEqual(
    new Set(codexProviders.map((provider) => provider.accountKey)),
    new Set(['sha256:codex-a', 'sha256:codex-b'])
  );
  assert.deepEqual(
    new Set(codexProviders.map((provider) => provider.accountEmail)),
    new Set(['a@example.com', 'b@example.com'])
  );
});

test('aggregateLimits preserves same-email Codex workspaces by hashed account key', () => {
  const aggregate = aggregateLimits([{
    deviceId: 'macbook',
    limits: {
      updatedAt: '2026-06-14T10:01:00.000Z',
      providers: [
        codexProvider('sha256:personal', 'member@example.com', 18, '2026-06-14T10:00:00.000Z'),
        codexProvider('sha256:team', 'member@example.com', 72, '2026-06-14T10:01:00.000Z')
      ]
    }
  }], 0, Date.parse('2026-06-14T10:02:00.000Z'));

  const codexProviders = aggregate.providers.filter((provider) => provider.provider === 'codex');
  assert.equal(codexProviders.length, 2);
  assert.deepEqual(
    new Set(codexProviders.map((provider) => provider.accountKey)),
    new Set(['sha256:personal', 'sha256:team'])
  );
});

test('aggregateLimits dedupes same-email Personal and Team workspaces independently across devices', () => {
  const email = 'member@example.com';
  const personalKey = codexAccountKey(email, 'workspace-personal');
  const teamKey = codexAccountKey(email, 'workspace-team');
  const aggregate = aggregateLimits([
    {
      deviceId: 'macbook',
      limits: {
        updatedAt: '2026-07-24T10:01:00.000Z',
        providers: [
          codexProvider(personalKey, email, 18, '2026-07-24T10:00:00.000Z'),
          codexProvider(teamKey, email, 72, '2026-07-24T10:01:00.000Z')
        ]
      }
    },
    {
      deviceId: 'desktop',
      limits: {
        updatedAt: '2026-07-24T10:05:00.000Z',
        providers: [
          codexProvider(personalKey, email, 48, '2026-07-24T10:04:00.000Z'),
          codexProvider(teamKey, email, 82, '2026-07-24T10:05:00.000Z')
        ]
      }
    }
  ], 0, Date.parse('2026-07-24T10:06:00.000Z'));

  const codexProviders = aggregate.providers.filter((provider) => provider.provider === 'codex');
  assert.equal(codexProviders.length, 2);
  assert.deepEqual(
    new Set(codexProviders.map((provider) => provider.accountKey)),
    new Set([personalKey, teamKey])
  );
  assert.equal(
    codexProviders.find((provider) => provider.accountKey === personalKey).windows[0].remainingPercent,
    48
  );
  assert.equal(
    codexProviders.find((provider) => provider.accountKey === teamKey).windows[0].remainingPercent,
    82
  );
  assert.ok(codexProviders.every((provider) => provider.sourceDeviceId === 'desktop'));
});

test('aggregateLimits preserves distinct MiMo accounts by hashed account key', () => {
  const aggregate = aggregateLimits([
    {
      deviceId: 'macbook',
      limits: {
        updatedAt: '2026-07-08T10:00:00.000Z',
        providers: [
          mimoProvider('sha256:mimo-a', 'alpha', 10, '2026-07-08T10:00:00.000Z'),
          mimoProvider('sha256:mimo-b', 'beta', 30, '2026-07-08T10:01:00.000Z')
        ]
      }
    }
  ], 0, Date.parse('2026-07-08T10:02:00.000Z'));

  const mimoProviders = aggregate.providers.filter((provider) => provider.provider === 'mimo');
  assert.equal(mimoProviders.length, 2);
  assert.deepEqual(
    new Set(mimoProviders.map((provider) => provider.accountKey)),
    new Set(['sha256:mimo-a', 'sha256:mimo-b'])
  );
});

test('aggregateLimits preserves distinct OpenRouter accounts and public stats scrub profile identity', () => {
  const providers = ['work', 'personal'].map((accountName, index) => ({
    provider: 'openrouter',
    accountKey: `sha256:openrouter-${index}`,
    accountName,
    accountLabel: accountName,
    status: 'ok',
    source: 'api',
    updatedAt: `2026-07-23T10:0${index}:00.000Z`,
    windows: [{
      kind: 'billing',
      metric: 'credits',
      label: 'Account credit',
      used: index + 1,
      limit: 10,
      remaining: 9 - index
    }],
    balance: {
      amount: 9 - index,
      currency: 'USD',
      todaySpend: index + 0.25,
      weekSpend: index + 1.25,
      monthSpend: index + 2.25,
      allTimeSpend: index + 3.25
    }
  }));
  const aggregate = aggregateLimits([{
    deviceId: 'macbook',
    limits: { updatedAt: '2026-07-23T10:02:00.000Z', providers }
  }], 0, Date.parse('2026-07-23T10:03:00.000Z'));
  const openrouter = aggregate.providers.filter((provider) => provider.provider === 'openrouter');
  assert.equal(openrouter.length, 2);
  assert.deepEqual(new Set(openrouter.map((provider) => provider.accountName)), new Set(['work', 'personal']));
  const work = openrouter.find((provider) => provider.accountName === 'work');
  assert.equal(work.balance.amount, 9);
  assert.equal(work.balance.currency, 'USD');
  assert.equal(work.balance.todaySpend, 0.25);
  assert.equal(work.balance.weekSpend, 1.25);
  assert.equal(work.balance.monthSpend, 2.25);
  assert.equal(work.balance.allTimeSpend, 3.25);
  assert.equal(work.windows[0].metric, 'credits');
  assert.equal(work.windows[0].label, 'Account credit');

  const publicPayload = publicLimits({ providers: openrouter });
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider, 'accountKey')));
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider, 'accountName')));
  assert.ok(publicPayload.providers.every((provider) => provider.windows[0].metric === 'credits'));
});

test('aggregateLimits preserves distinct Third-party API accounts while keeping Base URLs off the wire', () => {
  const providers = ['工作', 'personal'].map((accountName, index) => normalizeLimitProvider({
    provider: 'thirdparty',
    adapterId: index === 0 ? 'sub2api' : 'custom',
    accountKey: `sha256:thirdparty-${index}`,
    accountName,
    accountLabel: accountName,
    planLabel: `token-${index}`,
    status: 'ok',
    source: 'api',
    updatedAt: `2026-07-24T10:0${index}:00.000Z`,
    windows: [{
      kind: 'billing',
      metric: 'credits',
      label: 'Token quota',
      used: index,
      limit: 50,
      remaining: 50 - index
    }],
    balance: {
      amount: 50 - index,
      currency: 'USD',
      allTimeSpend: index,
      requestCount: index + 10,
      quotaGroup: index === 0 ? 'default' : 'vip',
      expiresAt: '2027-01-15T08:00:00.000Z'
    },
    ...(index === 0 ? {
      usageSummary: {
        period: 'month',
        requests: 10,
        inputTokens: 200,
        standardCost: 12,
        actualCost: 3,
        averageDurationMs: 400
      }
    } : {})
  }));
  const aggregate = aggregateLimits([{
    deviceId: 'macbook',
    limits: { updatedAt: '2026-07-24T10:02:00.000Z', providers }
  }], 0, Date.parse('2026-07-24T10:03:00.000Z'));
  const thirdparty = aggregate.providers.filter((provider) => provider.provider === 'thirdparty');
  assert.equal(thirdparty.length, 2);
  assert.deepEqual(new Set(thirdparty.map((provider) => provider.accountName)), new Set(['工作', 'personal']));
  const work = thirdparty.find((provider) => provider.accountName === '工作');
  assert.equal(work.balance.requestCount, 10);
  assert.equal(work.balance.quotaGroup, 'default');
  assert.equal(work.balance.expiresAt, '2027-01-15T08:00:00.000Z');
  assert.equal(work.adapterId, 'sub2api');
  assert.equal(work.usageSummary.actualCost, 3);
  assert.equal(JSON.stringify(thirdparty).includes('http'), false);

  const publicPayload = publicLimits({ providers: thirdparty });
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider, 'accountKey')));
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider, 'accountName')));
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider, 'accountLabel')));
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider, 'planLabel')));
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider, 'usageSummary')));
  assert.ok(publicPayload.providers.every((provider) => !Object.hasOwn(provider.balance, 'quotaGroup')));
  assert.ok(publicPayload.providers.every((provider) => Object.hasOwn(provider.balance, 'requestCount')));
});

test('limit provider normalization rejects oversized account text before Unicode normalization', () => {
  const provider = normalizeLimitProvider({
    provider: 'thirdparty',
    accountLabel: 'x'.repeat(257),
    accountName: 'x'.repeat(513),
    status: 'ok',
    source: 'api',
    windows: []
  });
  assert.equal(provider.accountLabel, '');
  assert.equal(provider.accountName, '');
});

test('limit provider normalization strips upstream punctuation while preserving Unicode text', () => {
  const provider = normalizeLimitProvider({
    provider: 'thirdparty',
    accountLabel: 'Coding Plan/Pro',
    accountName: 'Team: Enterprise',
    planLabel: 'Pro (Trial) 工作',
    status: 'ok',
    source: 'api',
    windows: []
  });
  assert.equal(provider.accountLabel, 'Coding PlanPro');
  assert.equal(provider.accountName, 'Team Enterprise');
  assert.equal(provider.planLabel, 'Pro Trial 工作');
});

test('limit provider normalization rejects Unicode emails and embedded endpoint text', () => {
  for (const value of [
    'user＠example.com',
    'Plan https://relay.example/path',
    '前綴 ＨＴＴＰＳ：／／relay.example/path'
  ]) {
    const provider = normalizeLimitProvider({
      provider: 'thirdparty',
      accountLabel: value,
      accountName: value,
      planLabel: value,
      status: 'ok',
      source: 'api',
      windows: []
    });
    assert.equal(provider.accountLabel, '');
    assert.equal(provider.accountName, '');
    assert.equal(provider.planLabel, '');
  }
});

test('publicLimits preserves MiMo plan status while removing account identity', () => {
  const payload = publicLimits({
    providers: [{
      ...mimoProvider('sha256:mimo-a', 'alpha', 0, '2026-07-10T00:00:00.000Z'),
      balance: { amount: 7.51, currency: 'CNY', planStatus: 'expired' }
    }]
  });

  assert.equal(payload.providers[0].balance.planStatus, 'expired');
  assert.equal(Object.hasOwn(payload.providers[0], 'accountKey'), false);
  assert.equal(Object.hasOwn(payload.providers[0], 'accountName'), false);
});

test('publicLimits preserves a bounded window detail for shared quota composition', () => {
  const payload = publicLimits({
    providers: [{
      provider: 'kimi',
      status: 'ok',
      source: 'web',
      windows: [{
        kind: 'billing',
        metric: 'provider-private-value',
        usedPercent: 16.12,
        detail: 'Kimi 11.12% · Code 5%\n'
      }]
    }]
  });

  assert.equal(payload.providers[0].windows[0].detail, 'Kimi 11.12% · Code 5%');
  assert.equal(Object.hasOwn(payload.providers[0].windows[0], 'metric'), false);
});

test('aggregateLimits merges the same Codex account across devices and keeps distinct ones', () => {
  const aggregate = aggregateLimits([
    {
      deviceId: 'macbook',
      limits: {
        updatedAt: '2026-06-14T10:01:00.000Z',
        providers: [
          codexProvider('sha256:codex-a', 'a@example.com', 18, '2026-06-14T10:00:00.000Z'),
          codexProvider('sha256:codex-b', 'b@example.com', 72, '2026-06-14T10:01:00.000Z')
        ]
      }
    },
    {
      deviceId: 'desktop',
      limits: {
        updatedAt: '2026-06-14T10:05:00.000Z',
        providers: [
          codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:05:00.000Z'),
          codexProvider('sha256:codex-c', 'c@example.com', 30, '2026-06-14T10:03:00.000Z')
        ]
      }
    }
  ], 0, Date.parse('2026-06-14T10:06:00.000Z'));

  const codexProviders = aggregate.providers.filter((provider) => provider.provider === 'codex');
  assert.deepEqual(
    new Set(codexProviders.map((provider) => provider.accountKey)),
    new Set(['sha256:codex-a', 'sha256:codex-b', 'sha256:codex-c'])
  );
  // The account both devices report merges into one, keeping the freshest snapshot.
  const accountA = codexProviders.find((provider) => provider.accountKey === 'sha256:codex-a');
  assert.equal(accountA.windows[0].remainingPercent, 50);
  assert.equal(accountA.sourceDeviceId, 'desktop');
});

test('aggregateLimits keeps Codex quota windows over a newer empty transient snapshot', () => {
  const withWindows = codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:00:00.000Z');
  const emptyTransient = {
    ...codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:05:00.000Z'),
    windows: []
  };
  const aggregate = aggregateLimits([
    {
      deviceId: 'macbook',
      limits: {
        updatedAt: '2026-06-14T10:00:00.000Z',
        providers: [withWindows]
      }
    },
    {
      deviceId: 'desktop',
      limits: {
        updatedAt: '2026-06-14T10:05:00.000Z',
        providers: [emptyTransient]
      }
    }
  ], 0, Date.parse('2026-06-14T10:06:00.000Z'));

  const accountA = aggregate.providers.find((provider) => provider.accountKey === 'sha256:codex-a');
  assert.equal(accountA.sourceDeviceId, 'macbook');
  assert.equal(accountA.windows.length, 1);
  assert.equal(accountA.windows[0].remainingPercent, 50);
});

test('aggregateLimits keeps usable quota when another device reports no setup', () => {
  const staleAt = '2026-07-10T02:48:00.000Z';
  const freshAt = '2026-07-10T02:59:00.000Z';
  const now = Date.parse('2026-07-10T03:00:00.000Z');
  const accountKey = 'sha256:codex-a';
  for (const [provider, readingKey, setupKey, readingStatus] of [
    ['codex', accountKey, '', 'ok'],
    ['codex', accountKey, accountKey, 'ok'],
    ['deepseek', '', '', 'ok'],
    ['antigravity', '', '', 'ok'],
    ['opencode', 'sha256:opencode-a', '', 'rateLimited']
  ]) {
    for (const setupStatus of ['notConfigured', 'disabled']) {
      const reading = { provider, accountKey: readingKey, status: readingStatus, updatedAt: staleAt,
        windows: [{ kind: 'weekly', usedPercent: 41 }] };
      const setup = { provider, accountKey: setupKey, status: setupStatus, updatedAt: freshAt, windows: [] };
      const devices = [
        { deviceId: 'reading-device', limits: { providers: [reading] } },
        { deviceId: 'setup-device', limits: { providers: [setup] } }
      ];
      for (const aggregate of [aggregateLimits, aggregateWorkerLimits]) {
        for (const order of [devices, [...devices].reverse()]) {
          const { providers } = aggregate(order, 600_000, now);
          assert.deepEqual(providers.map(row => [row.sourceDeviceId, row.status, row.stale, row.updatedAt, row.windows[0]?.usedPercent]),
            [['reading-device', readingStatus, true, staleAt, 41]], `${provider}: ${readingStatus} vs ${setupStatus}`);
        }
      }
    }
  }
});

test('aggregateLimits keeps separate account state and prefers a fresh quota observation', () => {
  const staleAt = '2026-07-10T02:48:00.000Z';
  const freshAt = '2026-07-10T02:59:00.000Z';
  const now = Date.parse('2026-07-10T03:00:00.000Z');
  const accountA = codexProvider('sha256:codex-a', 'a@example.com', 41, staleAt);
  const accountB = { provider: 'codex', accountKey: 'sha256:codex-b', status: 'disabled', updatedAt: freshAt, windows: [] };
  const offline = { deviceId: 'offline', limits: { providers: [accountA] } };
  const online = { deviceId: 'online', limits: { multiAccountProviders: ['codex'], providers: [accountB] } };
  const { providers } = aggregateLimits([offline, online], 600_000, now);
  assert.deepEqual(providers.map(row => [row.accountKey, row.status, row.stale]).sort(), [
    [accountA.accountKey, 'ok', true], [accountB.accountKey, 'disabled', false]
  ]);

  for (const status of ['ok', 'error', 'rateLimited', 'sourceRateLimited']) {
    const fresh = { ...accountA, updatedAt: freshAt, status, windows: [{ kind: 'weekly', usedPercent: 55 }] };
    const { providers: merged } = aggregateLimits([offline, { ...online, limits: { providers: [fresh] } }], 600_000, now);
    assert.deepEqual(merged.map(row => [row.sourceDeviceId, row.status, row.stale, row.windows[0].usedPercent]),
      [['online', status, false, 55]]);
  }

  const missingQuota = { ...accountA, status: 'rateLimited', windows: [] };
  const { providers: withoutReading } = aggregateLimits([
    { ...offline, limits: { providers: [missingQuota] } },
    { ...online, limits: { providers: [{ ...accountB, accountKey: '' }] } }
  ], 600_000, now);
  assert.deepEqual(withoutReading.map(row => [row.sourceDeviceId, row.status]), [['online', 'disabled']]);
});

test('aggregateLimits still exposes stale configured Codex quota when no fresh observation exists', () => {
  const aggregate = aggregateLimits([
    {
      deviceId: 'offline-device',
      stale: true,
      limits: {
        updatedAt: '2026-07-08T13:04:49.000Z',
        providers: [codexProvider(
          'sha256:codex-a',
          'a@example.com',
          41,
          '2026-07-08T13:04:49.000Z'
        )]
      }
    }
  ], 10 * 60 * 1000, Date.parse('2026-07-10T03:00:00.000Z'));

  assert.equal(aggregate.providers.length, 1);
  assert.equal(aggregate.providers[0].status, 'ok');
  assert.equal(aggregate.providers[0].stale, true);
  assert.equal(aggregate.providers[0].windows[0].remainingPercent, 41);
});

test('mergeCodexTransientWindows keeps recent Codex windows when the same account reads empty', () => {
  const previous = {
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [{
      ...codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:00:00.000Z'),
      planLabel: 'Plus'
    }]
  };
  const current = {
    updatedAt: '2026-06-14T10:05:00.000Z',
    providers: [
      {
        ...codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:05:00.000Z'),
        planLabel: '',
        windows: []
      }
    ]
  };

  const merged = mergeCodexTransientWindows(previous, current, Date.parse('2026-06-14T10:05:00.000Z'));

  assert.equal(merged.updatedAt, '2026-06-14T10:05:00.000Z');
  assert.equal(merged.providers.length, 1);
  assert.equal(merged.providers[0].windows.length, 1);
  assert.equal(merged.providers[0].windows[0].remainingPercent, 50);
  assert.equal(merged.providers[0].planLabel, 'Plus');
  assert.equal(merged.providers[0].updatedAt, '2026-06-14T10:00:00.000Z');
});

test('mergeCodexTransientWindows keeps recent Codex windows across a transient read error', () => {
  const previous = {
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:00:00.000Z')]
  };
  const current = {
    updatedAt: '2026-06-14T10:05:00.000Z',
    providers: [{
      ...codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:05:00.000Z'),
      status: 'unavailable',
      windows: []
    }]
  };

  const merged = mergeCodexTransientWindows(previous, current, Date.parse('2026-06-14T10:05:00.000Z'));

  assert.equal(merged.providers[0].status, 'ok');
  assert.equal(merged.providers[0].windows[0].remainingPercent, 50);
  assert.equal(merged.providers[0].updatedAt, '2026-06-14T10:00:00.000Z');
});

test('mergeCodexTransientWindows does not hide a real Codex sign-out', () => {
  const previous = {
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:00:00.000Z')]
  };
  const current = {
    updatedAt: '2026-06-14T10:05:00.000Z',
    providers: [{
      ...codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:05:00.000Z'),
      status: 'notConfigured',
      windows: []
    }]
  };

  const merged = mergeCodexTransientWindows(previous, current, Date.parse('2026-06-14T10:05:00.000Z'));

  assert.equal(merged.providers[0].status, 'notConfigured');
  assert.deepEqual(merged.providers[0].windows, []);
  assert.equal(merged.providers[0].updatedAt, '2026-06-14T10:05:00.000Z');
});

test('mergeCodexTransientWindows accepts a successful quota increase within the same reset window', () => {
  const previousProvider = codexProvider('sha256:codex-a', 'a@example.com', 99, '2026-06-14T10:00:00.000Z');
  const currentProvider = codexProvider('sha256:codex-a', 'a@example.com', 100, '2026-06-14T10:05:00.000Z');
  const merged = mergeCodexTransientWindows(
    { updatedAt: previousProvider.updatedAt, providers: [previousProvider] },
    { updatedAt: currentProvider.updatedAt, providers: [currentProvider] },
    Date.parse('2026-06-14T10:05:00.000Z')
  );

  assert.equal(merged.providers[0].windows[0].remainingPercent, 100);
  assert.equal(merged.providers[0].updatedAt, '2026-06-14T10:05:00.000Z');
});

test('mergeCodexTransientWindows accepts a successful reset-target change before the previous reset', () => {
  const previousProvider = codexProvider('sha256:codex-a', 'a@example.com', 97, '2026-06-14T10:00:00.000Z');
  const currentProvider = codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:05:00.000Z');
  currentProvider.windows[0].resetsAt = '2026-06-14T10:10:00.000Z';
  const merged = mergeCodexTransientWindows(
    { updatedAt: previousProvider.updatedAt, providers: [previousProvider] },
    { updatedAt: currentProvider.updatedAt, providers: [currentProvider] },
    Date.parse('2026-06-14T10:05:00.000Z')
  );

  assert.equal(merged.providers[0].windows[0].remainingPercent, 0);
  assert.equal(merged.providers[0].windows[0].resetsAt, '2026-06-14T10:10:00.000Z');
  assert.equal(merged.providers[0].updatedAt, '2026-06-14T10:05:00.000Z');
});

test('mergeCodexTransientWindows does not backfill missing windows into a successful non-empty snapshot', () => {
  const previousProvider = codexProvider('sha256:codex-a', 'a@example.com', 97, '2026-06-14T10:00:00.000Z');
  previousProvider.windows.push({
    kind: 'weekly',
    usedPercent: 40,
    remainingPercent: 60,
    resetsAt: '2026-06-20T00:00:00.000Z',
    windowMinutes: 10_080
  });
  const currentProvider = codexProvider('sha256:codex-a', 'a@example.com', 96, '2026-06-14T10:05:00.000Z');
  const merged = mergeCodexTransientWindows(
    { updatedAt: previousProvider.updatedAt, providers: [previousProvider] },
    { updatedAt: currentProvider.updatedAt, providers: [currentProvider] },
    Date.parse('2026-06-14T10:05:00.000Z')
  );

  assert.deepEqual(merged.providers[0].windows.map((window) => window.kind), ['session']);
  assert.equal(merged.providers[0].windows[0].remainingPercent, 96);
  assert.equal(merged.providers[0].updatedAt, '2026-06-14T10:05:00.000Z');
});

test('mergeCodexTransientWindows does not guess an identity when multiple previous Codex accounts are eligible', () => {
  const previous = {
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [
      codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:00:00.000Z'),
      codexProvider('sha256:codex-b', 'b@example.com', 75, '2026-06-14T10:00:00.000Z')
    ]
  };
  const current = {
    updatedAt: '2026-06-14T10:05:00.000Z',
    providers: [{ provider: 'codex', status: 'unavailable', updatedAt: '2026-06-14T10:05:00.000Z', windows: [] }]
  };

  const merged = mergeCodexTransientWindows(previous, current, Date.parse('2026-06-14T10:05:00.000Z'));

  assert.equal(merged.providers[0].status, 'unavailable');
  assert.equal(merged.providers[0].accountKey, '');
  assert.deepEqual(merged.providers[0].windows, []);
});

test('mergeCodexTransientWindows rejects conflicting account key and email matches', () => {
  const previous = {
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [
      codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:00:00.000Z'),
      codexProvider('sha256:codex-b', 'b@example.com', 75, '2026-06-14T10:00:00.000Z')
    ]
  };
  const current = {
    updatedAt: '2026-06-14T10:05:00.000Z',
    providers: [{
      ...codexProvider('sha256:codex-a', 'b@example.com', 0, '2026-06-14T10:05:00.000Z'),
      status: 'unavailable',
      windows: []
    }]
  };

  const merged = mergeCodexTransientWindows(previous, current, Date.parse('2026-06-14T10:05:00.000Z'));

  assert.equal(merged.providers[0].status, 'unavailable');
  assert.deepEqual(merged.providers[0].windows, []);
});

test('mergeCodexTransientWindows keeps the effective successful summary timestamp during retention', () => {
  const previousProvider = codexProvider('sha256:codex-a', 'a@example.com', 50, '');
  const first = mergeCodexTransientWindows(
    { updatedAt: '2026-06-14T10:00:00.000Z', providers: [previousProvider] },
    {
      updatedAt: '2026-06-14T10:05:00.000Z',
      providers: [{
        ...codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:05:00.000Z'),
        status: 'unavailable',
        windows: []
      }]
    },
    Date.parse('2026-06-14T10:05:00.000Z')
  );

  assert.equal(first.providers[0].updatedAt, '2026-06-14T10:00:00.000Z');

  const expired = mergeCodexTransientWindows(
    first,
    {
      updatedAt: '2026-06-14T10:11:00.000Z',
      providers: [{
        ...codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:11:00.000Z'),
        status: 'unavailable',
        windows: []
      }]
    },
    Date.parse('2026-06-14T10:11:00.000Z')
  );

  assert.equal(expired.providers[0].status, 'unavailable');
  assert.deepEqual(expired.providers[0].windows, []);
});

test('mergeCodexTransientWindows stops keeping old Codex windows after retention expires', () => {
  const previous = {
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [codexProvider('sha256:codex-a', 'a@example.com', 50, '2026-06-14T10:00:00.000Z')]
  };
  const current = {
    updatedAt: '2026-06-14T10:12:00.000Z',
    providers: [
      {
        ...codexProvider('sha256:codex-a', 'a@example.com', 0, '2026-06-14T10:12:00.000Z'),
        windows: []
      }
    ]
  };

  const merged = mergeCodexTransientWindows(previous, current, Date.parse('2026-06-14T10:12:00.000Z'), 10 * 60 * 1000);

  assert.equal(merged.providers[0].windows.length, 0);
  assert.equal(merged.providers[0].updatedAt, '2026-06-14T10:12:00.000Z');
});

test('syncLimits carries Codex account identity and legacy plan label to the authenticated hub', () => {
  const payload = syncLimits({
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [
      {
        ...codexProvider('sha256:codex-a', 'a@example.com', 18, '2026-06-14T10:00:00.000Z'),
        workspaceKind: 'personal',
        resetCredits: {
          availableCount: 2,
          nextExpiresAt: '2026-07-18T23:00:00Z',
          expirations: [
            '2026-07-18T23:00:00Z',
            '2026-07-19T01:00:00Z'
          ]
        }
      }
    ]
  });

  assert.equal(payload.providers.length, 1);
  assert.equal(payload.providers[0].provider, 'codex');
  assert.equal(payload.providers[0].accountKey, 'sha256:codex-a');
  assert.equal(payload.providers[0].accountName, 'a');
  assert.equal(payload.providers[0].accountEmail, 'a@example.com');
  assert.equal(payload.providers[0].accountLabel, 'Plus');
  assert.equal(payload.providers[0].planLabel, '');
  assert.equal(payload.providers[0].workspaceKind, 'personal');
  assert.deepEqual(payload.providers[0].resetCredits, {
    availableCount: 2,
    nextExpiresAt: '2026-07-18T23:00:00.000Z',
    expirations: [
      '2026-07-18T23:00:00.000Z',
      '2026-07-19T01:00:00.000Z'
    ]
  });
});

test('publicLimits strips Codex account identity fields', () => {
  const payload = publicLimits({
    updatedAt: '2026-06-14T10:00:00.000Z',
    providers: [
      {
        ...codexProvider('sha256:codex-a', 'a@example.com', 18, '2026-06-14T10:00:00.000Z'),
        workspaceKind: 'personal'
      }
    ]
  });

  assert.equal(payload.providers.length, 1);
  assert.equal(payload.providers[0].provider, 'codex');
  assert.equal(Object.hasOwn(payload.providers[0], 'accountKey'), false);
  assert.equal(Object.hasOwn(payload.providers[0], 'accountName'), false);
  assert.equal(Object.hasOwn(payload.providers[0], 'accountEmail'), false);
  assert.equal(Object.hasOwn(payload.providers[0], 'accountLabel'), false);
  assert.equal(Object.hasOwn(payload.providers[0], 'planLabel'), false);
  assert.equal(Object.hasOwn(payload.providers[0], 'workspaceKind'), false);
});

test('MiniMax peer links survive sync without merging identities or leaking through public stats', () => {
  const codeKey = `sha256:${'a'.repeat(64)}`;
  const apiKey = `sha256:${'b'.repeat(64)}`;
  const limits = { providers: [
    { provider: 'minimax', accountKey: codeKey, source: 'oauth', status: 'ok', region: 'cn', windows: [] },
    { provider: 'minimax', accountKey: apiKey, relatedAccountKey: codeKey, source: 'api', status: 'ok', region: 'cn', windows: [] }
  ] };
  assert.equal(syncLimits(limits).providers[1].relatedAccountKey, codeKey);
  assert.equal(Object.hasOwn(publicLimits(limits).providers[1], 'relatedAccountKey'), false);
  const aggregate = aggregateLimits([{ deviceId: 'mini', limits, receivedAt: new Date().toISOString() }]);
  assert.equal(aggregate.providers.length, 2);
  assert.deepEqual(new Set(aggregate.providers.map(row => row.accountKey)), new Set([codeKey, apiKey]));
  assert.equal(aggregate.providers.find(row => row.source === 'api').relatedAccountKey, codeKey);

  // A fresher unlinked observation of the same identity must not erase the link.
  const later = new Date(Date.now() + 1000).toISOString();
  const crossDevice = aggregateLimits([
    { deviceId: 'mini', limits },
    { deviceId: 'win', limits: { providers: [
      { provider: 'minimax', accountKey: apiKey, source: 'api', status: 'ok', region: 'cn', updatedAt: later,
        windows: [{ kind: 'weekly', usedPercent: 40 }] }
    ] } }
  ], 0, Date.parse(later) + 1);
  const crossApi = crossDevice.providers.find(row => row.accountKey === apiKey);
  assert.equal(crossApi.sourceDeviceId, 'win');
  assert.equal(crossApi.relatedAccountKey, codeKey);
  assert.equal(crossDevice.providers.some(row => row.accountKey === codeKey), true);
});

test('aggregateLimits drops a stale keyless MiniMax sentinel once a keyed identity exists', () => {
  const apiKey = `sha256:${'c'.repeat(64)}`;
  const rows = aggregateLimits([
    { deviceId: 'mini', limits: { providers: [
      { provider: 'minimax', source: 'api', accountKey: apiKey, status: 'ok', region: 'cn', windows: [] }
    ] } },
    { deviceId: 'win', limits: { providers: [
      { provider: 'minimax', status: 'unavailable', windows: [] }
    ] } }
  ]).providers;
  assert.deepEqual(rows.map(row => row.accountKey), [apiKey]);
});

test('OpenCode sync keeps the legacy profile label and explicit plan while public stats scrub both', () => {
  const limits = {
    providers: [{
      provider: 'opencode',
      accountKey: 'sha256:opencode-work',
      webAccountKey: 'sha256:opencode-work',
      accountKeyAliases: ['sha256:opencode-work-legacy'],
      accountName: 'work',
      accountLabel: 'work',
      planLabel: 'Go',
      status: 'ok',
      source: 'web',
      updatedAt: '2026-07-20T00:00:00.000Z',
      windows: []
    }]
  };

  const synced = syncLimits(limits).providers[0];
  assert.equal(synced.accountName, 'work');
  assert.equal(synced.accountLabel, 'work');
  assert.equal(synced.planLabel, 'Go');
  assert.equal(synced.webAccountKey, 'sha256:opencode-work');
  assert.deepEqual(synced.accountKeyAliases, ['sha256:opencode-work-legacy']);

  const publicProvider = publicLimits(limits).providers[0];
  assert.equal(Object.hasOwn(publicProvider, 'accountName'), false);
  assert.equal(Object.hasOwn(publicProvider, 'accountLabel'), false);
  assert.equal(Object.hasOwn(publicProvider, 'planLabel'), false);
  assert.equal(Object.hasOwn(publicProvider, 'webAccountKey'), false);
  assert.equal(Object.hasOwn(publicProvider, 'accountKeyAliases'), false);
});

test('aggregateLimits merges complementary OpenCode components for one account', () => {
  const aggregate = aggregateLimits([
    {
      deviceId: 'remote-device',
      limits: {
        updatedAt: '2026-08-09T08:01:00.000Z',
        providers: [{
          provider: 'opencode',
          accountKey: 'sha256:shared',
          webAccountKey: 'sha256:shared',
          status: 'ok',
          source: 'web',
          updatedAt: '2026-08-09T08:01:00.000Z',
          windows: [
            { kind: 'session', source: 'local', usedPercent: 40 },
            { kind: 'weekly', source: 'web', usedPercent: 20 }
          ],
          balanceUsd: 4
        }]
      }
    },
    {
      deviceId: 'local-device',
      limits: {
        updatedAt: '2026-08-09T08:02:00.000Z',
        providers: [{
          provider: 'opencode',
          accountKey: 'sha256:shared',
          webAccountKey: 'sha256:shared',
          status: 'ok',
          source: 'web',
          updatedAt: '2026-08-09T08:02:00.000Z',
          windows: [{ kind: 'weekly', source: 'web', usedPercent: 10 }],
          balanceUsd: 5
        }]
      }
    }
  ], 0, Date.parse('2026-08-09T08:03:00.000Z'));

  assert.equal(aggregate.providers.length, 1);
  assert.equal(aggregate.providers[0].balanceUsd, 5);
  assert.equal(aggregate.providers[0].windows.find((window) => window.kind === 'session').remainingPercent, 60);
  assert.equal(aggregate.providers[0].windows.find((window) => window.kind === 'weekly').remainingPercent, 90);
});

test('aggregateLimits resolves OpenCode components independently of device order', () => {
  const newer = {
    deviceId: 'newer-device',
    limits: {
      updatedAt: '2026-08-09T08:02:00.000Z',
      providers: [{
        provider: 'opencode',
        accountKey: 'sha256:shared',
        status: 'ok',
        source: 'web',
        updatedAt: '2026-08-09T08:02:00.000Z',
        windows: [
          { kind: 'session', source: 'web', usedPercent: 30 },
          { kind: 'weekly', source: 'web', usedPercent: 40 }
        ]
      }]
    }
  };
  const older = {
    deviceId: 'older-device',
    limits: {
      updatedAt: '2026-08-09T08:01:00.000Z',
      providers: [{
        provider: 'opencode',
        accountKey: 'sha256:shared',
        status: 'ok',
        source: 'web',
        updatedAt: '2026-08-09T08:01:00.000Z',
        windows: [
          { kind: 'session', source: 'web', usedPercent: 10 },
          { kind: 'weekly', source: 'web', usedPercent: 20 },
          { kind: 'monthly', source: 'web', usedPercent: 50 }
        ]
      }]
    }
  };
  const now = Date.parse('2026-08-09T08:03:00.000Z');
  const forward = aggregateLimits([newer, older], 0, now);
  const reverse = aggregateLimits([older, newer], 0, now);
  const percentages = (aggregate) => Object.fromEntries(
    aggregate.providers[0].windows.map((window) => [window.kind, window.usedPercent])
  );

  assert.deepEqual(percentages(forward), { session: 30, weekly: 40, billing: 50 });
  assert.equal(forward.providers[0].updatedAt, '2026-08-09T08:02:00.000Z');
  assert.equal(forward.providers[0].sourceDeviceId, 'newer-device');
  assert.deepEqual(reverse, forward);
});

test('aggregateLimits preserves Go authority within one legacy OpenCode observation', () => {
  const aggregateLegacy = (windows) => aggregateLimits([{
    deviceId: 'legacy-device',
    limits: {
      updatedAt: '2026-08-09T08:00:00.000Z',
      providers: [{
        provider: 'opencode',
        accountKey: 'sha256:legacy',
        status: 'ok',
        source: 'web',
        updatedAt: '2026-08-09T08:00:00.000Z',
        windows
      }]
    }
  }], 0, Date.parse('2026-08-09T08:01:00.000Z')).providers[0];

  const largerSubscriptionDuplicate = aggregateLegacy([
    // Released collectors appended Go Web first, then subscription.get.
    { kind: 'session', usedPercent: 40 },
    { kind: 'session', usedPercent: 90 },
    // A non-overlapping subscription window must remain available as a supplement.
    { kind: 'weekly', usedPercent: 25 }
  ]);
  assert.deepEqual(
    Object.fromEntries(largerSubscriptionDuplicate.windows.map((window) => [window.kind, window.usedPercent])),
    { session: 40, weekly: 25 }
  );

  const smallerSubscriptionDuplicates = aggregateLegacy([
    { kind: 'session', usedPercent: 80 },
    { kind: 'weekly', usedPercent: 70 },
    { kind: 'session', usedPercent: 9 },
    { kind: 'weekly', usedPercent: 6 }
  ]);
  assert.deepEqual(
    Object.fromEntries(smallerSubscriptionDuplicates.windows.map((window) => [window.kind, window.usedPercent])),
    { session: 80, weekly: 70 }
  );
});

test('aggregateLimits merges legacy OpenCode Go and Zen identities into the canonical workspace account', () => {
  const workspaceId = 'wrk_rolling_upgrade';
  const canonical = hashKey('opencode', `workspace:${workspaceId}`);
  const legacyKeys = [
    hashKey('opencode', `go:${workspaceId}`),
    hashKey('opencode', `zen:${workspaceId}`)
  ];
  const current = {
    deviceId: 'current-device',
    limits: {
      providers: [{
        provider: 'opencode',
        accountKey: canonical,
        webAccountKey: canonical,
        accountKeyAliases: legacyKeys,
        status: 'ok',
        source: 'web',
        updatedAt: '2026-08-09T08:02:00.000Z',
        windows: [{ kind: 'session', source: 'web', usedPercent: 30 }]
      }]
    }
  };

  for (const [index, legacyKey] of legacyKeys.entries()) {
    const legacy = {
      deviceId: `legacy-device-${index}`,
      limits: {
        providers: [{
          provider: 'opencode',
          accountKey: legacyKey,
          status: 'ok',
          source: 'web',
          updatedAt: '2026-08-09T08:01:00.000Z',
          windows: [{ kind: 'monthly', source: 'web', usedPercent: 50 }]
        }]
      }
    };
    const forward = aggregateLimits([current, legacy], 0, Date.parse('2026-08-09T08:03:00.000Z'));
    const reverse = aggregateLimits([legacy, current], 0, Date.parse('2026-08-09T08:03:00.000Z'));

    assert.equal(forward.providers.length, 1);
    assert.equal(forward.providers[0].accountKey, canonical);
    assert.equal(forward.providers[0].windows.find((window) => window.kind === 'session').usedPercent, 30);
    assert.equal(forward.providers[0].windows.find((window) => window.kind === 'billing').usedPercent, 50);
    assert.deepEqual(reverse, forward);
  }
});

test('aggregateLimits keeps merged OpenCode account aliases bounded and deterministic', () => {
  const canonical = 'sha256:canonical-workspace';
  const provider = (deviceId, aliases) => ({
    deviceId,
    limits: {
      providers: [{
        provider: 'opencode',
        accountKey: canonical,
        webAccountKey: canonical,
        accountKeyAliases: aliases,
        status: 'ok',
        source: 'web',
        updatedAt: '2026-08-09T08:02:00.000Z',
        windows: [{ kind: 'session', source: 'web', usedPercent: 30 }]
      }]
    }
  });
  const firstAliases = Array.from({ length: 8 }, (_, index) => `sha256:legacy-${String(index).padStart(2, '0')}`);
  const secondAliases = Array.from({ length: 8 }, (_, index) => `sha256:legacy-${String(index + 8).padStart(2, '0')}`);
  const first = provider('first-device', firstAliases);
  const second = provider('second-device', secondAliases);
  const now = Date.parse('2026-08-09T08:03:00.000Z');
  const forward = aggregateLimits([first, second], 0, now);
  const reverse = aggregateLimits([second, first], 0, now);

  assert.deepEqual(forward.providers[0].accountKeyAliases, firstAliases);
  assert.equal(forward.providers[0].accountKeyAliases.length, 8);
  assert.deepEqual(reverse, forward);
});

test('collectLimitsOnce flattens multiple providers returned by a provider fetcher', async () => {
  const summary = await collectLimitsOnce({ limitProviders: 'codex' }, {
    now: () => Date.parse('2026-06-14T10:02:00.000Z'),
    providerFetchers: {
      codex: async () => [
        codexProvider('sha256:codex-a', 'a@example.com', 18, '2026-06-14T10:00:00.000Z'),
        codexProvider('sha256:codex-b', 'b@example.com', 72, '2026-06-14T10:01:00.000Z'),
        { provider: 'codex', accountKey: 'sha256:removed', removed: true }
      ]
    }
  });

  assert.equal(summary.providers.length, 2);
  assert.deepEqual(
    new Set(summary.providers.map((provider) => provider.accountKey)),
    new Set(['sha256:codex-a', 'sha256:codex-b'])
  );
  assert.equal(JSON.stringify(summary).includes('removed'), false, 'runtime removals never enter a one-shot wire snapshot');
});

test('aggregateLimits preserves distinct Cursor accounts and deduplicates the same account across devices', () => {
  const cursorProvider = (accountKey, accountEmail, planLabel, usedPercent, updatedAt) => ({
    provider: 'cursor',
    accountKey,
    accountEmail,
    accountLabel: accountEmail,
    planLabel,
    status: 'ok',
    source: 'web',
    updatedAt,
    windows: [{ kind: 'billing', label: 'Total', usedPercent }]
  });
  const aggregate = aggregateLimits([
    {
      deviceId: 'this-mac',
      limits: {
        providers: [
          cursorProvider('sha256:cursor-a', 'a@example.com', 'Free', 10, '2026-08-26T10:00:00.000Z'),
          cursorProvider('sha256:cursor-b', 'b@example.com', 'Pro', 20, '2026-08-26T10:01:00.000Z')
        ]
      }
    },
    {
      deviceId: 'office-pc',
      limits: {
        providers: [
          cursorProvider('sha256:cursor-a', 'a@example.com', 'Free', 30, '2026-08-26T10:02:00.000Z')
        ]
      }
    }
  ], 0, Date.parse('2026-08-26T10:03:00.000Z'));

  const cursorRows = aggregate.providers.filter((provider) => provider.provider === 'cursor');
  assert.equal(cursorRows.length, 2);
  assert.deepEqual(cursorRows.map((provider) => provider.accountEmail), ['a@example.com', 'b@example.com']);
  assert.deepEqual(cursorRows.map((provider) => provider.planLabel), ['Free', 'Pro']);
  assert.equal(cursorRows[0].sourceDeviceId, 'office-pc');
  assert.equal(cursorRows[0].windows[0].usedPercent, 30);
  assert.equal(cursorRows[1].sourceDeviceId, 'this-mac');
});

test('aggregateLimits preserves distinct Antigravity accounts and deduplicates trusted email identities across devices', () => {
  const antigravityProvider = (accountKey, accountEmail, source, remainingPercent, updatedAt) => ({
    provider: 'antigravity',
    accountKey,
    accountEmail,
    accountLabel: 'Pro',
    status: 'ok',
    source,
    sourceDetail: source === 'rpc' ? 'app' : 'oauth',
    updatedAt,
    windows: [{
      kind: 'weekly',
      label: 'Gemini weekly',
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      windowMinutes: 10_080
    }]
  });
  const aggregate = aggregateLimits([
    {
      deviceId: 'macbook',
      limits: {
        providers: [
          antigravityProvider('sha256:antigravity-a', ' A@Example.com ', 'oauth', 40, '2026-08-31T10:00:00.000Z')
        ]
      }
    },
    {
      deviceId: 'desktop',
      limits: {
        providers: [
          antigravityProvider('sha256:antigravity-a', 'a@example.com', 'rpc', 70, '2026-08-31T10:02:00.000Z'),
          antigravityProvider('sha256:antigravity-b', 'b@example.com', 'oauth', 80, '2026-08-31T10:01:00.000Z')
        ]
      }
    }
  ], 0, Date.parse('2026-08-31T10:03:00.000Z'));

  const antigravityRows = aggregate.providers.filter((provider) => provider.provider === 'antigravity');
  assert.equal(antigravityRows.length, 2);
  assert.deepEqual(antigravityRows.map((provider) => provider.accountEmail), ['a@example.com', 'b@example.com']);
  assert.equal(antigravityRows[0].sourceDeviceId, 'desktop');
  assert.equal(antigravityRows[0].source, 'rpc');
  assert.equal(antigravityRows[0].windows[0].remainingPercent, 70);
  assert.equal(antigravityRows[1].sourceDeviceId, 'desktop');
});

test('aggregateLimits collapses empty Antigravity sign-in states across devices', () => {
  const devices = ['device-a', 'device-b', 'device-c'].map((deviceId, index) => ({
    deviceId,
    limits: {
      providers: [{
        provider: 'antigravity',
        source: 'rpc',
        status: 'notConfigured',
        updatedAt: `2026-08-31T10:0${index}:00.000Z`,
        windows: []
      }]
    }
  }));
  const now = Date.parse('2026-08-31T10:03:00.000Z');
  const { providers } = aggregateLimits(devices, 0, now);
  assert.deepEqual(providers.map(row => [row.status, row.sourceDeviceId]), [['notConfigured', 'device-c']]);

  devices[0].limits.providers[0] = {
    ...devices[0].limits.providers[0],
    accountKey: 'sha256:antigravity-rpc-fallback',
    status: 'ok',
    windows: [{ kind: 'weekly', label: 'Gemini weekly', usedPercent: 60, remainingPercent: 40 }]
  };
  const mixed = aggregateLimits(devices, 0, now).providers;
  assert.deepEqual(mixed.map(row => [row.status, row.sourceDeviceId]), [['ok', 'device-a']]);
  assert.equal(mixed[0].windows[0].remainingPercent, 40);
});

test('aggregateLimits keeps anonymous Antigravity RPC fallback identities device-scoped', () => {
  const anonymousRpcProvider = (remainingPercent, updatedAt) => ({
    provider: 'antigravity',
    accountKey: 'sha256:antigravity-rpc-fallback',
    status: 'ok',
    source: 'rpc',
    sourceDetail: 'app',
    updatedAt,
    windows: [{
      kind: 'weekly',
      label: 'Gemini weekly',
      usedPercent: 100 - remainingPercent,
      remainingPercent
    }]
  });
  const aggregate = aggregateLimits([
    {
      deviceId: 'device-a',
      limits: { providers: [anonymousRpcProvider(40, '2026-08-31T10:00:00.000Z')] }
    },
    {
      deviceId: 'device-b',
      limits: { providers: [anonymousRpcProvider(70, '2026-08-31T10:02:00.000Z')] }
    }
  ], 0, Date.parse('2026-08-31T10:03:00.000Z'));

  const antigravityRows = aggregate.providers.filter((provider) => provider.provider === 'antigravity');
  assert.equal(antigravityRows.length, 2);
  assert.deepEqual(
    new Set(antigravityRows.map((provider) => provider.sourceDeviceId)),
    new Set(['device-a', 'device-b'])
  );
  assert.deepEqual(
    new Set(antigravityRows.map((provider) => provider.windows[0].remainingPercent)),
    new Set([40, 70])
  );
});

test('aggregateLimits keeps Muse rows device-scoped because the CLI exposes no account identity', () => {
  const museProvider = (remainingPercent, updatedAt) => ({
    provider: 'muse',
    accountKey: '',
    status: 'ok',
    source: 'cli',
    updatedAt,
    windows: [{
      kind: 'session',
      label: 'Session',
      usedPercent: 100 - remainingPercent,
      remainingPercent
    }]
  });
  const aggregate = aggregateLimits([
    {
      deviceId: 'device-a',
      limits: { providers: [museProvider(40, '2026-08-31T10:00:00.000Z')] }
    },
    {
      deviceId: 'device-b',
      limits: { providers: [museProvider(70, '2026-08-31T10:02:00.000Z')] }
    }
  ], 0, Date.parse('2026-08-31T10:03:00.000Z'));

  const museRows = aggregate.providers.filter((provider) => provider.provider === 'muse');
  assert.equal(museRows.length, 2);
  assert.deepEqual(
    new Set(museRows.map((provider) => provider.sourceDeviceId)),
    new Set(['device-a', 'device-b'])
  );
  assert.deepEqual(
    new Set(museRows.map((provider) => provider.windows[0].remainingPercent)),
    new Set([40, 70])
  );
});

test('Muse web selects one cross-device reading using shared ranking while CLI stays device-scoped', () => {
  const now = Date.parse('2026-11-01T10:03:00.000Z');
  const row = (source, usedPercent, updatedAt, status = 'ok') => ({
    provider: 'muse', source, status, updatedAt,
    windows: [{ kind: 'weekly', usedPercent }]
  });
  const devices = [
    { deviceId: 'a', limits: { providers: [
      row('cli', 40, '2026-11-01T10:00:00.000Z'),
      row('web', 20, '2026-11-01T10:02:00.000Z')
    ] } },
    { deviceId: 'b', limits: { providers: [
      row('cli', 70, '2026-11-01T10:02:00.000Z'),
      row('web', 10, '2026-11-01T10:00:00.000Z')
    ] } },
    { deviceId: 'failed', limits: { providers: [row('web', 90, '2026-11-01T10:03:00.000Z', 'unauthorized')] } },
    { deviceId: 'stale', stale: true, limits: { providers: [row('web', 99, '2026-11-01T10:04:00.000Z')] } }
  ];
  for (const input of [devices, [...devices].reverse()]) {
    const aggregate = aggregateLimits(input, 0, now);
    const cli = aggregate.providers.filter(p => p.source === 'cli');
    assert.deepEqual(cli.map(p => p.sourceDeviceId).sort(), ['a', 'b']);
    assert.deepEqual(aggregate.providers.filter(p => p.source === 'web').map(p => [p.sourceDeviceId, p.windows[0].usedPercent]), [['a', 20]]);
    assert.deepEqual(require('../../worker/src/shared/limits/core').aggregateLimits(input, 0, now).providers, aggregate.providers);
  }
});

test('aggregateLimits does not merge anonymous Antigravity RPC with managed OAuth', () => {
  const sharedFallbackKey = 'sha256:antigravity-shared-fallback';
  const aggregate = aggregateLimits([
    {
      deviceId: 'rpc-device',
      limits: {
        providers: [{
          provider: 'antigravity',
          accountKey: sharedFallbackKey,
          status: 'ok',
          source: 'rpc',
          sourceDetail: 'app',
          updatedAt: '2026-08-31T10:02:00.000Z',
          windows: [{ kind: 'weekly', label: 'Gemini weekly', remainingPercent: 70 }]
        }]
      }
    },
    {
      deviceId: 'oauth-device',
      limits: {
        providers: [{
          provider: 'antigravity',
          accountKey: sharedFallbackKey,
          accountEmail: 'managed@example.com',
          status: 'ok',
          source: 'oauth',
          sourceDetail: 'oauth',
          updatedAt: '2026-08-31T10:01:00.000Z',
          windows: [{ kind: 'weekly', label: 'Gemini weekly', remainingPercent: 80 }]
        }]
      }
    }
  ], 0, Date.parse('2026-08-31T10:03:00.000Z'));

  const antigravityRows = aggregate.providers.filter((provider) => provider.provider === 'antigravity');
  assert.equal(antigravityRows.length, 2);
  assert.deepEqual(
    new Set(antigravityRows.map((provider) => provider.sourceDeviceId)),
    new Set(['rpc-device', 'oauth-device'])
  );
});

// The collapse-by-name pass exists because one OAuth account hashes differently
// per platform. Volcengine's accountKey is derived from the AK/SK and the
// region, so it is identical on every device — the only way one account yields
// two keys is the Coding/Agent plan split, which must survive to the hub.
test('aggregateLimits keeps the Volcengine Coding and Agent plans as two rows', () => {
  const now = '2026-06-24T10:00:00.000Z';
  const aggregate = aggregateLimits([
    {
      deviceId: 'this-mac',
      limits: {
        updatedAt: now,
        providers: [
          {
            provider: 'volcengine',
            accountKey: 'sha256:volc-coding',
            accountLabel: 'Coding Plan',
            status: 'ok',
            source: 'api',
            updatedAt: now,
            windows: [{ kind: 'session', label: '5-hour', usedPercent: 34 }]
          },
          {
            provider: 'volcengine',
            accountKey: 'sha256:volc-agent',
            accountLabel: 'Agent Plan Medium',
            status: 'ok',
            source: 'api',
            updatedAt: now,
            windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: 20 }]
          }
        ]
      }
    }
  ], 0, Date.parse('2026-06-24T10:02:00.000Z'));

  const volcengineRows = aggregate.providers.filter((provider) => provider.provider === 'volcengine');
  assert.equal(volcengineRows.length, 2);
  assert.deepEqual(volcengineRows.map((provider) => provider.accountLabel), ['Agent Plan Medium', 'Coding Plan']);
});

// Alibaba's accountKey is the console-issued account UID, so it is identical on
// every platform: two keys mean two accounts. Without provider-scoped collapse
// the second pass would fold them into one row and let whichever device synced
// last silently replace the other.
test('aggregateLimits keeps two Alibaba accounts apart and merges one across devices', () => {
  const now = '2026-06-24T10:00:00.000Z';
  const nowMs = Date.parse('2026-06-24T10:02:00.000Z');
  const alibabaRow = (accountKey, accountLabel) => ({
    provider: 'alibaba',
    accountKey,
    accountLabel,
    status: 'ok',
    source: 'web',
    updatedAt: now,
    windows: [{ kind: 'billing', used: 1, limit: 10 }]
  });
  const device = (deviceId, provider) => ({ deviceId, limits: { updatedAt: now, providers: [provider] } });
  const labels = (aggregate) => aggregate.providers
    .filter((provider) => provider.provider === 'alibaba')
    .map((provider) => provider.accountLabel)
    .sort();

  assert.deepEqual(
    labels(aggregateLimits([
      device('mac', alibabaRow('sha256:account-a', 'Team A')),
      device('win', alibabaRow('sha256:account-b', 'Team B'))
    ], 0, nowMs)),
    ['Team A', 'Team B']
  );

  assert.deepEqual(
    labels(aggregateLimits([
      device('mac', alibabaRow('sha256:account-a', 'Team A')),
      device('win', alibabaRow('sha256:account-a', 'Team A'))
    ], 0, nowMs)),
    ['Team A']
  );

  // One Alibaba Cloud account can hold a Team and a Personal subscription at
  // once, with quotas counted separately, so both rows carry the *same* account
  // id. Identity alone would collide here and drop one plan; the aggregate key
  // is scoped by the plan variant so both survive.
  assert.deepEqual(
    labels(aggregateLimits([
      device('mac', { ...alibabaRow('sha256:account-a', 'Team A'), region: 'cn' }),
      device('win', {
        provider: 'alibaba',
        accountKey: 'sha256:account-a',
        accountLabel: 'Pro',
        workspaceKind: 'personal',
        region: 'cn-personal',
        status: 'ok',
        source: 'web',
        updatedAt: now,
        windows: [{ kind: 'session', usedPercent: 40 }]
      })
    ], 0, nowMs)),
    ['Pro', 'Team A']
  );

  // The same plan seen from two devices still merges: scoping by variant must
  // not turn one subscription into two rows.
  assert.deepEqual(
    labels(aggregateLimits([
      device('mac', { ...alibabaRow('sha256:account-a', 'Team A'), region: 'cn' }),
      device('win', { ...alibabaRow('sha256:account-a', 'Team A'), region: 'cn' })
    ], 0, nowMs)),
    ['Team A']
  );
});

// Exercise both Hub entry points so a stale Worker mirror cannot hide behind
// passing canonical-core tests. Multiple rows in an envelope are a wire fixture,
// not a claim that the Cline collector discovers a local pool of keys.
for (const [runtime, aggregate, provider] of [
  ['Node Hub', aggregateNodeDevices, 'cline'],
  ['Node Hub', aggregateNodeDevices, 'minimax'],
  ['Worker', aggregateWorkerDevices, 'cline'],
  ['Worker', aggregateWorkerDevices, 'minimax']
]) {
  test(`${runtime} keeps ${provider} credential identities apart and merges matching identities`, () => {
    const now = '2026-06-24T10:00:00.000Z';
    const nowMs = Date.parse('2026-06-24T10:02:00.000Z');
    const accountRow = (accountKey, accountEmail, source = 'api') => ({
      provider,
      accountKey,
      accountLabel: '',
      accountEmail,
      status: 'ok',
      source,
      updatedAt: now,
      windows: [{ kind: 'weekly', used: 1, limit: 10 }]
    });
    const device = (deviceId, ...providers) => ({ deviceId, updatedAt: now, limits: { updatedAt: now, providers } });
    const rows = (devices) => aggregate(devices, 0, nowMs).limits.providers
      .filter((row) => row.provider === provider)
      .map(({ accountKey, accountEmail, source }) => ({ accountKey, accountEmail, source }))
      .sort((a, b) => a.accountKey.localeCompare(b.accountKey));
    const keyA = hashKey(provider, 'key-a');
    const keyB = hashKey(provider, 'key-b');
    const signInKey = hashKey(provider, 'usr-account-a');

    assert.deepEqual(
      rows([device('sg', accountRow(keyA, 'a@example.com'), accountRow(keyB, 'b@example.com'))]),
      [
        { accountKey: keyA, accountEmail: 'a@example.com', source: 'api' },
        { accountKey: keyB, accountEmail: 'b@example.com', source: 'api' }
      ].sort((a, b) => a.accountKey.localeCompare(b.accountKey))
    );

    // Each identity is portable within its own lane.
    for (const [accountKey, source] of [[keyA, 'api'], [signInKey, 'oauth']]) {
      assert.deepEqual(
        rows([
          device('mac', accountRow(accountKey, 'a@example.com', source)),
          device('sg', accountRow(accountKey, 'a@example.com', source))
        ]),
        [{ accountKey, accountEmail: 'a@example.com', source }]
      );
    }

    // Display email cannot join an API-key identity to a sign-in identity.
    assert.deepEqual(
      rows([
        device('mac', accountRow(keyA, 'a@example.com')),
        device('sg', accountRow(signInKey, 'a@example.com', 'oauth'))
      ]),
      [
        { accountKey: keyA, accountEmail: 'a@example.com', source: 'api' },
        { accountKey: signInKey, accountEmail: 'a@example.com', source: 'oauth' }
      ].sort((a, b) => a.accountKey.localeCompare(b.accountKey))
    );
  });
}


// Settings status must still use this device's raw rows: legacy providers can
// collapse by name, while multi-account providers retain each credential's own
// failure instead of treating a healthy sibling as evidence that it is linked.
function apikeyProvider(name, accountKey, status, updatedAt) {
  return {
    provider: name,
    accountKey,
    accountLabel: 'Plan',
    status,
    source: 'api',
    updatedAt,
    windows: []
  };
}

test('the local device raw limits still carry the unauthorized row the aggregate dropped', () => {
  // This is the data the renderer's localDeviceLimitsProviders() reads. It proves
  // the local unauthorized survives in stats.devices[..].limits.providers even
  // though aggregateLimits removed it from stats.limits.providers.
  const thisMac = {
    deviceId: 'this-mac',
    limits: {
      updatedAt: '2026-06-24T10:00:00.000Z',
      providers: [apikeyProvider('grok', 'sha256:local-bad-key', 'unauthorized', '2026-06-24T10:00:00.000Z')]
    }
  };
  const officePc = {
    deviceId: 'office-pc',
    limits: {
      updatedAt: '2026-06-24T10:01:00.000Z',
      providers: [apikeyProvider('grok', 'sha256:remote-good-key', 'ok', '2026-06-24T10:01:00.000Z')]
    }
  };

  // Aggregate: only remote ok.
  const aggregate = aggregateLimits([thisMac, officePc], 0, Date.parse('2026-06-24T10:02:00.000Z'));
  assert.equal(aggregate.providers.filter((provider) => provider.provider === 'grok').length, 1);

  // Raw local device limits: the unauthorized row is still here, so a card that
  // reads stats.devices (not stats.limits.providers) will correctly surface
  // 'unauthorized' for the local credential.
  const localGrok = thisMac.limits.providers.find((provider) => provider.provider === 'grok');
  assert.equal(localGrok.status, 'unauthorized');
  assert.equal(localGrok.accountKey, 'sha256:local-bad-key');
});

test('normalizeLimitWindow normalizes the window currency', () => {
  assert.equal(normalizeLimitWindow({ kind: 'billing', currency: ' cny ' }).currency, 'CNY');
  assert.equal(normalizeLimitWindow({ kind: 'billing', currency: 'usd' }).currency, 'USD');
  assert.equal(normalizeLimitWindow({ kind: 'billing', currency: 'verylongcurrencycode' }).currency, 'VERYLONG');
  assert.equal(normalizeLimitWindow({ kind: 'billing', currency: '   ' }).currency, null);
  assert.equal(normalizeLimitWindow({ kind: 'billing' }).currency, null);
});

test('normalizeLimitProvider preserves daily windows in canonical order', () => {
  const provider = normalizeLimitProvider({
    provider: 'volcengine',
    status: 'ok',
    windows: [
      { kind: 'billing', label: 'Monthly', usedPercent: 40 },
      { kind: 'daily', label: 'Daily', usedPercent: 20 },
      { kind: 'weekly', label: 'Weekly', usedPercent: 30 },
      { kind: 'session', label: '5-hour', usedPercent: 10 }
    ]
  });

  assert.deepEqual(provider.windows.map((window) => window.kind), ['session', 'daily', 'weekly', 'billing']);
});

test('normalizeLimitProvider preserves only the bounded account action hint', () => {
  const actionable = normalizeLimitProvider({
    provider: 'antigravity',
    status: 'unauthorized',
    actionRequired: 'accountVerification',
    windows: []
  });
  const unknown = normalizeLimitProvider({
    provider: 'antigravity',
    status: 'unauthorized',
    actionRequired: 'open-provider-url',
    windows: []
  });

  assert.equal(actionable.actionRequired, 'accountVerification');
  assert.equal(Object.hasOwn(unknown, 'actionRequired'), false);
});

test('normalizeLimitProvider keeps the WorkBuddy app-session action hint', () => {
  const sealed = normalizeLimitProvider({
    provider: 'workbuddy',
    status: 'notConfigured',
    actionRequired: 'appSessionEncrypted',
    windows: []
  });

  assert.equal(sealed.actionRequired, 'appSessionEncrypted');
});

test('normalizeLimitProvider keeps canonical Codex lanes ahead of named additional windows', () => {
  const provider = normalizeLimitProvider({
    provider: 'codex',
    status: 'ok',
    windows: [
      { kind: 'weekly', label: 'Weekly', limitId: 'gpt-reserve', additional: true, usedPercent: 5 },
      { kind: 'weekly', limitId: 'codex', usedPercent: 40 },
      { kind: 'session', label: 'Session', limitId: 'gpt-reserve', additional: true, usedPercent: 10 },
      { kind: 'session', limitId: 'codex', usedPercent: 20 }
    ]
  });

  assert.deepEqual(provider.windows.map((window) => [window.kind, window.label, window.limitId, window.additional]), [
    ['session', '', 'codex', undefined],
    ['weekly', '', 'codex', undefined],
    ['session', 'Session', 'gpt-reserve', true],
    ['weekly', 'Weekly', 'gpt-reserve', true]
  ]);
});

test('normalizeLimitWindow preserves bounded quota identity independently of its display label', () => {
  const window = normalizeLimitWindow({
    kind: 'weekly',
    label: 'A backend quota name that is longer than thirty-two characters',
    limitId: ' codex_special ',
    additional: true
  });

  assert.equal(window.label, '');
  assert.equal(window.limitId, 'codex_special');
  assert.equal(window.additional, true);
  assert.equal('additional' in normalizeLimitWindow({ kind: 'weekly', limitId: 'codex' }), false);
  assert.equal('limitId' in normalizeLimitWindow({ kind: 'weekly', limitId: 'x'.repeat(129) }), false);
});

test('normalizeLimitProvider keeps Cursor dashboard quota order across window kinds', () => {
  const provider = normalizeLimitProvider({
    provider: 'cursor',
    status: 'ok',
    windows: [
      { kind: 'billing', metric: 'spend', label: 'On-demand spend', used: 2, limit: 20, showMeter: false },
      { kind: 'weekly', label: 'Grok Bot', usedPercent: 30 },
      { kind: 'billing', label: 'Other Models', usedPercent: 20 },
      { kind: 'billing', label: 'Cursor Models', usedPercent: 10 }
    ]
  });

  assert.deepEqual(
    provider.windows.map((window) => window.label),
    ['Cursor Models', 'Other Models', 'Grok Bot', 'On-demand spend']
  );
});

test('normalizeLimitWindow preserves only documented component sources', () => {
  assert.equal(normalizeLimitWindow({ kind: 'session', source: ' local ' }).source, 'local');
  assert.equal(normalizeLimitWindow({ kind: 'weekly', source: 'WEB' }).source, 'web');
  assert.equal('source' in normalizeLimitWindow({ kind: 'session', source: 'oauth' }), false);
  assert.equal('source' in normalizeLimitWindow({ kind: 'session' }), false);
});

test('normalizeLimitWindow preserves only documented quota boundary kinds', () => {
  assert.equal(normalizeLimitWindow({ kind: 'billing', boundaryKind: ' expiry ' }).boundaryKind, 'expiry');
  assert.equal(normalizeLimitWindow({ kind: 'daily', boundary_kind: 'RESET' }).boundaryKind, 'reset');
  assert.equal(normalizeLimitWindow({ kind: 'billing', boundaryKind: 'mixed' }).boundaryKind, 'mixed');
  assert.equal('boundaryKind' in normalizeLimitWindow({ kind: 'billing', boundaryKind: 'renewal' }), false);
  assert.equal('boundaryKind' in normalizeLimitWindow({ kind: 'billing' }), false);
});

test('normalizeLimitWindow preserves WorkBuddy credits on the shared credits contract', () => {
  const window = normalizeLimitWindow({
    kind: 'billing',
    label: 'Credits',
    metric: 'credits',
    currency: 'CREDITS',
    used: 580.41,
    limit: 1650,
    remaining: 1069.59
  });

  assert.equal(window.metric, 'credits');
  assert.equal(window.currency, 'CREDITS');
  assert.equal(window.remaining, 1069.59);
  assert.equal(window.remainingPercent, 64.824);
});

test('normalizeLimitProvider restores a balance window for pre-credits-window devices', () => {
  // An older device posts DeepSeek as a balance with no windows at all.
  const legacy = normalizeLimitProvider({
    provider: 'deepseek',
    accountKey: 'ds1',
    status: 'ok',
    source: 'api',
    updatedAt: '2026-07-26T00:00:00.000Z',
    windows: [],
    balance: { amount: 4, currency: 'CNY', monthSpend: 6 }
  });

  assert.equal(legacy.windows.length, 1);
  assert.equal(legacy.windows[0].metric, 'credits');
  assert.equal(legacy.windows[0].label, 'Balance');
  assert.equal(legacy.windows[0].remaining, 4);
  assert.equal(legacy.windows[0].currency, 'CNY');
  // Only the amount is restored — no percentage is invented on the wire.
  assert.equal(legacy.windows[0].usedPercent, null);
  assert.equal(legacy.windows[0].remainingPercent, null);
});

test('normalizeLimitProvider never duplicates an existing credits window', () => {
  const current = normalizeLimitProvider({
    provider: 'thirdparty',
    accountKey: 'tp1',
    status: 'ok',
    updatedAt: '2026-07-26T00:00:00.000Z',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Token quota', remaining: 12.5 }],
    balance: { amount: 12.5, currency: 'USD' }
  });

  assert.equal(current.windows.length, 1);
  assert.equal(current.windows[0].label, 'Token quota');
});

test('normalizeLimitProvider never duplicates a WorkBuddy balance window', () => {
  const current = normalizeLimitProvider({
    provider: 'workbuddy',
    accountKey: 'wb1',
    status: 'ok',
    updatedAt: '2026-07-26T00:00:00.000Z',
    windows: [{
      kind: 'billing',
      label: 'Credits',
      metric: 'credits',
      currency: 'CREDITS',
      remaining: 1069.59,
      limit: 1650,
      used: 580.41
    }],
    balance: { amount: 1069.59, currency: 'CREDITS' }
  });

  assert.equal(current.windows.length, 1);
  assert.equal(current.windows[0].metric, 'credits');
  assert.equal(current.windows[0].currency, 'CREDITS');
  assert.equal(current.balance.currency, 'CREDITS');
});

test('normalizeLimitProvider leaves percentage-only providers alone', () => {
  const claude = normalizeLimitProvider({
    provider: 'claude',
    accountKey: 'c1',
    status: 'ok',
    updatedAt: '2026-07-26T00:00:00.000Z',
    windows: [{ kind: 'session', usedPercent: 8 }]
  });

  assert.equal(claude.windows.length, 1);
  assert.equal(claude.windows[0].metric, undefined);
});

test('normalizeLimitProvider keeps a restored balance behind the MiMo token plan', () => {
  const mimo = normalizeLimitProvider({
    provider: 'mimo',
    accountKey: 'm1',
    status: 'ok',
    updatedAt: '2026-07-26T00:00:00.000Z',
    windows: [{ kind: 'billing', label: 'Token Plan', used: 22, limit: 100 }],
    balance: { amount: 12.5, currency: 'CNY' }
  });

  assert.deepEqual(mimo.windows.map((window) => window.label), ['Token Plan', 'Balance']);
});

test('balance tranches normalize, sort by expiry, and drop amountless entries', () => {
  const provider = normalizeLimitProvider({
    provider: 'claude',
    status: 'ok',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 113.44, currency: 'USD', showMeter: false }],
    balance: {
      amount: 113.44,
      currency: 'USD',
      tranches: [
        { amount: 100, currency: 'usd', expiresAt: '2026-09-19T00:00:00Z' },
        { amount: 13.43, currency: 'usd', expires_at: '2026-08-09T00:00:00Z' },
        { amount: 5, currency: 'usd' },
        { currency: 'usd', expiresAt: '2026-08-01T00:00:00Z' }
      ]
    }
  });
  assert.deepEqual(provider.balance.tranches, [
    { amount: 13.43, currency: 'USD', expiresAt: '2026-08-09T00:00:00.000Z' },
    { amount: 100, currency: 'USD', expiresAt: '2026-09-19T00:00:00.000Z' },
    { amount: 5, currency: 'USD', expiresAt: null }
  ]);
});

test('balance without tranches omits the field entirely', () => {
  const provider = normalizeLimitProvider({
    provider: 'deepseek',
    status: 'ok',
    windows: [],
    balance: { amount: 10, currency: 'CNY' }
  });
  assert.equal('tranches' in provider.balance, false);
});

test('public limits drop per-grant balance tranches and console tool fees but keep the amount', () => {
  const summary = publicLimits({
    providers: [{
      provider: 'claude',
      accountKey: 'sha256:private',
      status: 'ok',
      source: 'web',
      windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 113.44, currency: 'USD', showMeter: false }],
      balance: {
        amount: 113.44,
        currency: 'USD',
        quotaGroup: 'default',
        tranches: [{ amount: 13.43, currency: 'USD', expiresAt: '2026-08-09T00:00:00Z' }],
        searchSpend: 0.1,
        fetchSpend: 0.2
      }
    }]
  });
  const balance = summary.providers[0].balance;
  assert.equal(balance.amount, 113.44);
  assert.equal(balance.currency, 'USD');
  assert.equal(Object.hasOwn(balance, 'tranches'), false, 'per-grant expiry detail must stay private');
  assert.equal(Object.hasOwn(balance, 'quotaGroup'), false);
  assert.equal(Object.hasOwn(balance, 'searchSpend'), false);
  assert.equal(Object.hasOwn(balance, 'fetchSpend'), false);
});

function claudeDeviceRecord({ deviceId, source, agoMs, balance, nowMs }) {
  const at = new Date(nowMs - agoMs).toISOString();
  return {
    deviceId,
    receivedAt: at,
    limits: {
      updatedAt: at,
      providers: [{
        provider: 'claude',
        accountKey: 'sha256:same-account',
        accountEmail: 'me@example.com',
        status: 'ok',
        source,
        updatedAt: at,
        windows: [
          { kind: 'session', usedPercent: 8 },
          { kind: 'weekly', usedPercent: 49 },
          { kind: 'billing', label: 'Usage credits', used: 2.35, limit: 20, currency: 'USD' },
          ...(balance
            ? [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 113.44, currency: 'USD', showMeter: false }]
            : [])
        ],
        ...(balance ? { balance: { amount: 113.44, currency: 'USD' } } : {})
      }]
    }
  };
}

// Only a device with a claude.ai Web session can read the prepaid pool. The same
// account collected over OAuth on another machine reports no balance, and that
// record is usually the freshest — so without carry-forward the row blinks in
// and out as devices take turns posting.
test('a fresher device without a Claude balance does not erase another device\'s', () => {
  const nowMs = Date.parse('2026-07-27T12:00:00Z');
  const aggregate = aggregateLimits([
    claudeDeviceRecord({ deviceId: 'macbook', source: 'web', agoMs: 5000, balance: true, nowMs }),
    claudeDeviceRecord({ deviceId: 'winbox', source: 'oauth', agoMs: 0, balance: false, nowMs })
  ], 600_000, nowMs);

  const claude = aggregate.providers.filter((provider) => provider.provider === 'claude');
  assert.equal(claude.length, 1);
  assert.equal(claude[0].source, 'oauth', 'the freshest record still wins for usage');
  assert.equal(claude[0].balance.amount, 113.44, 'but its missing balance is carried over');
  assert.equal(claude[0].windows.some((window) => window.metric === 'credits'), true);
});

test('a stale balance observer does not pin an outdated Claude balance', () => {
  const nowMs = Date.parse('2026-07-27T12:00:00Z');
  const aggregate = aggregateLimits([
    claudeDeviceRecord({ deviceId: 'macbook', source: 'web', agoMs: 900_000, balance: true, nowMs }),
    claudeDeviceRecord({ deviceId: 'winbox', source: 'oauth', agoMs: 0, balance: false, nowMs })
  ], 600_000, nowMs);

  const claude = aggregate.providers.filter((provider) => provider.provider === 'claude');
  assert.equal(claude.length, 1);
  assert.equal(claude[0].balance, null);
  assert.equal(claude[0].windows.some((window) => window.metric === 'credits'), false);
});

test('window metric accepts only the documented machine-readable roles', () => {
  assert.equal(normalizeLimitWindow({ kind: 'billing', metric: 'credits' }).metric, 'credits');
  assert.equal(normalizeLimitWindow({ kind: 'billing', metric: 'spend' }).metric, 'spend');
  // Anything else is dropped rather than carried onto the wire as a free-form tag.
  assert.equal('metric' in normalizeLimitWindow({ kind: 'billing', metric: 'whatever' }), false);
});

// Two devices reading the same account, one through the usage API and one
// through the go-page scrape. Both read the same server-side counters, so the
// newer reading is the better one and the merged row's provenance follows
// whichever it was.
function openCodeServerObservationDevices({ apiAt, webAt }) {
  const window = (percent, source) => ({ kind: 'weekly', source, usedPercent: percent });
  return [
    {
      deviceId: 'api-device',
      limits: {
        updatedAt: apiAt,
        providers: [{
          provider: 'opencode',
          accountKey: 'sha256:shared',
          webAccountKey: 'sha256:shared',
          status: 'ok',
          // API windows are tagged `web` on the wire so a Hub predating that
          // value cannot rank them below a local estimate; the provider-level
          // field is the only thing that says which server source produced them.
          source: 'api',
          updatedAt: apiAt,
          windows: [window(57, 'web')],
          balanceUsd: null
        }]
      }
    },
    {
      deviceId: 'cookie-device',
      limits: {
        updatedAt: webAt,
        providers: [{
          provider: 'opencode',
          accountKey: 'sha256:shared',
          webAccountKey: 'sha256:shared',
          status: 'ok',
          source: 'web',
          updatedAt: webAt,
          windows: [window(11, 'web')],
          balanceUsd: 4
        }]
      }
    }
  ];
}

test('aggregateLimits shows the freshest OpenCode server reading whichever source took it', () => {
  const apiNewer = aggregateLimits(openCodeServerObservationDevices({
    apiAt: '2026-08-09T08:00:01.000Z',
    webAt: '2026-08-09T08:00:00.000Z'
  }), 0, Date.parse('2026-08-09T08:00:10.000Z'));
  const fromApi = apiNewer.providers.find((entry) => entry.provider === 'opencode');
  assert.equal(fromApi.windows.find((window) => window.kind === 'weekly').remainingPercent, 43);
  assert.equal(fromApi.source, 'api');
  // The cookie is still the only source for the balance.
  assert.equal(fromApi.balanceUsd, 4);

  const cookieNewer = aggregateLimits(openCodeServerObservationDevices({
    apiAt: '2026-08-09T08:00:00.000Z',
    webAt: '2026-08-09T08:00:01.000Z'
  }), 0, Date.parse('2026-08-09T08:00:10.000Z'));
  const fromWeb = cookieNewer.providers.find((entry) => entry.provider === 'opencode');
  assert.equal(fromWeb.windows.find((window) => window.kind === 'weekly').remainingPercent, 89);
  assert.equal(fromWeb.source, 'web');
});

// A device is live until the staleness threshold, which reaches an hour on the
// longest refresh interval. Preferring the API within that whole span would show
// an hour-old reading beside a current one, so the skew has to lose to freshness
// well before the API device goes stale.
test('aggregateLimits prefers a current OpenCode cookie reading over a much older live API one', () => {
  const devices = openCodeServerObservationDevices({
    apiAt: '2026-08-09T07:32:00.000Z',
    webAt: '2026-08-09T08:00:00.000Z'
  });
  for (const device of devices) device.limits.refreshMs = 30 * 60 * 1000;
  devices[0].receivedAt = Date.parse('2026-08-09T07:32:00.000Z');
  devices[1].receivedAt = Date.parse('2026-08-09T08:00:00.000Z');
  const aggregate = aggregateLimits(devices, 10 * 60 * 1000, Date.parse('2026-08-09T08:00:10.000Z'));
  const provider = aggregate.providers.find((entry) => entry.provider === 'opencode');
  assert.equal(provider.windows.find((window) => window.kind === 'weekly').remainingPercent, 89);
  assert.equal(provider.source, 'web');
});

test('aggregateLimits resolves the OpenCode merge independently of device order', () => {
  const forward = openCodeServerObservationDevices({
    apiAt: '2026-08-09T08:00:01.000Z',
    webAt: '2026-08-09T08:00:00.000Z'
  });
  const aggregate = aggregateLimits(forward, 0, Date.parse('2026-08-09T08:00:10.000Z'));
  const provider = aggregate.providers.find((entry) => entry.provider === 'opencode');
  assert.equal(provider.windows.find((window) => window.kind === 'weekly').remainingPercent, 43);
  assert.equal(provider.source, 'api');

  const reversed = aggregateLimits([...forward].reverse(), 0, Date.parse('2026-08-09T08:00:10.000Z'));
  const reversedProvider = reversed.providers.find((entry) => entry.provider === 'opencode');
  assert.equal(reversedProvider.windows.find((window) => window.kind === 'weekly').remainingPercent, 43);
  assert.equal(reversedProvider.source, 'api');
});

// Freshness decides between two server readings, but only among devices still
// reporting: the merge drops stale providers first, so an API device that went
// away cannot hold the row against a live cookie one.
test('aggregateLimits lets a live OpenCode cookie observation beat a stale API one', () => {
  const devices = openCodeServerObservationDevices({
    apiAt: '2026-08-09T07:00:00.000Z',
    webAt: '2026-08-09T08:00:00.000Z'
  });
  devices[0].receivedAt = Date.parse('2026-08-09T07:00:00.000Z');
  devices[1].receivedAt = Date.parse('2026-08-09T08:00:00.000Z');
  const aggregate = aggregateLimits(devices, 10 * 60 * 1000, Date.parse('2026-08-09T08:00:10.000Z'));
  const provider = aggregate.providers.find((entry) => entry.provider === 'opencode');
  assert.equal(provider.windows.find((window) => window.kind === 'weekly').remainingPercent, 89);
  assert.equal(provider.source, 'web');
});

// The provider-level source is the envelope a Hub predating windows[].source
// ranks on, so it may not claim a server reading while an estimate is in the
// row. One local window makes the whole row an estimate, however fresh the Web
// observation beside it is — the collector already states that rule for a
// single device, and the merge has to keep it.
test('aggregateLimits never labels a merged OpenCode row Web while a local window is in it', () => {
  const aggregate = aggregateLimits([
    {
      deviceId: 'web-device',
      limits: {
        updatedAt: '2026-08-09T08:00:00.000Z',
        providers: [{
          provider: 'opencode', accountKey: 'sha256:shared', webAccountKey: 'sha256:shared',
          status: 'ok', source: 'web', updatedAt: '2026-08-09T08:00:00.000Z',
          windows: [{ kind: 'weekly', source: 'web', usedPercent: 20 }], balanceUsd: null
        }]
      }
    },
    {
      deviceId: 'local-device',
      limits: {
        updatedAt: '2026-08-09T08:00:01.000Z',
        providers: [{
          provider: 'opencode', accountKey: 'sha256:shared', webAccountKey: 'sha256:shared',
          status: 'ok', source: 'local', updatedAt: '2026-08-09T08:00:01.000Z',
          windows: [{ kind: 'session', source: 'local', usedPercent: 90 }], balanceUsd: null
        }]
      }
    }
  ], 0, Date.parse('2026-08-09T08:00:10.000Z'));
  const provider = aggregate.providers.find((entry) => entry.provider === 'opencode');
  assert.equal(provider.windows.length, 2);
  assert.equal(provider.source, 'local');
});

test('Muse CLI and Web retain stale last-good independently when the other source refreshes', () => {
  const now = Date.parse('2026-11-01T10:30:00Z');
  for (const failedSource of ['cli', 'web']) {
    const devices = [{ deviceId: 'a', limits: { refreshMs: 60_000, providers: ['cli', 'web'].map(source => ({
      provider: 'muse', source, status: source === failedSource ? 'unavailable' : 'ok',
      updatedAt: new Date(now - (source === failedSource ? 600_000 : 0)).toISOString(),
      windows: [{ kind: 'weekly', usedPercent: source === failedSource ? 35 : 70 }]
    })) } }];
    for (const aggregate of [aggregateLimits, require('../../worker/src/shared/limits/core').aggregateLimits]) {
      const rows = aggregate(devices, 0, now).providers;
      assert.equal(rows.length, 2, `${failedSource} last-good survives its fresh sibling`);
      const retained = rows.find(row => row.source === failedSource);
      assert.equal(retained.stale, true);
      assert.equal(retained.status, 'unavailable');
      assert.equal(retained.windows[0].usedPercent, 35);
    }
  }
});

test('MiniMax sync retains stale accounts independently of refreshed sources and siblings', () => {
  const now = Date.parse('2026-11-01T10:30:00Z');
  for (const [staleSource, freshSource] of [['api', 'oauth'], ['oauth', 'api'], ['api', 'api'], ['oauth', 'oauth']]) {
    for (const freshStatus of ['ok', 'notConfigured']) {
      // Each device still has just one configured credential per source.
      const devices = [staleSource, freshSource].map((source, index) => ({ deviceId: String(index), limits: { refreshMs: 60_000, providers: [{
        provider: 'minimax', source, status: index === 0 ? 'unavailable' : freshStatus,
        accountKey: index === 1 && freshStatus === 'notConfigured' ? '' : hashKey('minimax', String(index)),
        updatedAt: new Date(now - (index === 0 ? 600_000 : 0)).toISOString(),
        windows: index === 1 && freshStatus === 'notConfigured' ? [] : [{ kind: 'weekly', usedPercent: 35 }]
      }] } }));
      for (const aggregate of [aggregateLimits, require('../../worker/src/shared/limits/core').aggregateLimits]) {
        const rows = aggregate(devices, 0, now).providers;
        const retained = rows.find(row => row.sourceDeviceId === '0');
        assert.ok(retained, `${staleSource} quota survives a fresh ${freshStatus} sibling`);
        assert.equal(retained.stale, true);
        assert.equal(retained.status, 'unavailable');
        assert.equal(retained.windows[0].usedPercent, 35);
        assert.equal(rows.length, staleSource === freshSource && freshStatus === 'notConfigured' ? 1 : 2);
      }
    }
  }
});

test('public limits carry no third-party account name or rename', () => {
  const published = publicLimits({ providers: [{
    provider: 'thirdparty', adapterId: 'custom', accountKey: 'sha256:a', accountName: 'Kimi', accountLabel: 'Kimi',
    accountDisplayName: 'Moonshot', planLabel: 'Custom', status: 'ok',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 45.99, currency: 'CNY' }]
  }] });
  assert.equal(published.providers.length, 1);
  assert.doesNotMatch(JSON.stringify(published), /Kimi|Moonshot/);
});
