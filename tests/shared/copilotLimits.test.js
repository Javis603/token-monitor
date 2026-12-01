'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  copilotToken,
  copilotAccountKey,
  normalizedEnterpriseHost,
  copilotApiHost,
  copilotUsageUrl,
  parseQuotaSnapshot,
  isPlaceholder,
  parseCopilotUsageResponse,
  parseQuotaResetDate,
  mapCopilotUsageToProvider,
  fetchCopilotLimits
} = require('../../src/shared/providers/copilot/limits');
const { parseLimitProviders } = require('../../src/shared/limits/collector');

test('parseLimitProviders includes Copilot in the default provider set', () => {
  assert.ok(parseLimitProviders().includes('copilot'));
});

test('copilotToken prefers explicit settings over env', () => {
  assert.equal(copilotToken({ COPILOT_API_TOKEN: 'env-token' }, { copilotApiToken: 'settings-token' }), 'settings-token');
  assert.equal(copilotToken({ COPILOT_API_TOKEN: 'env-token' }), 'env-token');
});

test('copilotToken accepts CodexBar-compatible Copilot env names only', () => {
  assert.equal(copilotToken({ GITHUB_COPILOT_TOKEN: '  "gho-copilot"  ' }), 'gho-copilot');
  assert.equal(copilotToken({ GITHUB_TOKEN: 'gho-generic' }), '');
});

test('normalizedEnterpriseHost accepts hostnames and URLs', () => {
  assert.equal(normalizedEnterpriseHost(''), 'github.com');
  assert.equal(normalizedEnterpriseHost('https://octocorp.ghe.com/login'), 'octocorp.ghe.com');
  assert.equal(copilotApiHost('octocorp.ghe.com'), 'api.octocorp.ghe.com');
  assert.equal(copilotUsageUrl('octocorp.ghe.com'), 'https://api.octocorp.ghe.com/copilot_internal/user');
});

test('parseQuotaSnapshot derives percent remaining from entitlement and remaining', () => {
  const snapshot = parseQuotaSnapshot({
    entitlement: 500,
    remaining: 450,
    quota_id: 'premium_interactions'
  });
  assert.equal(snapshot.percentRemaining, 90);
  assert.equal(snapshot.hasPercentRemaining, true);
});

test('isPlaceholder drops zero-entitlement business billing placeholders', () => {
  const snapshot = parseQuotaSnapshot({
    entitlement: 0,
    remaining: 0,
    percent_remaining: 100,
    quota_id: 'premium_interactions'
  });
  assert.equal(isPlaceholder(snapshot), true);
});

test('parseCopilotUsageResponse maps premium and chat windows', () => {
  const usage = parseCopilotUsageResponse({
    copilot_plan: 'pro',
    quota_reset_date: '2026-07-01',
    quota_snapshots: {
      premium_interactions: {
        entitlement: 500,
        remaining: 400,
        percent_remaining: 80,
        quota_id: 'premium_interactions'
      },
      chat: {
        entitlement: 300,
        remaining: 150,
        percent_remaining: 50,
        quota_id: 'chat'
      }
    }
  });
  assert.equal(usage.copilotPlan, 'pro');
  assert.equal(usage.premium.remaining, 400);
  assert.equal(usage.chat.remaining, 150);
});

test('parseCopilotUsageResponse falls back to monthly and limited quotas', () => {
  const usage = parseCopilotUsageResponse({
    copilot_plan: 'free',
    monthly_quotas: { chat: 500, completions: 300 },
    limited_user_quotas: { chat: 125, completions: 60 }
  });
  assert.equal(usage.chat.percentRemaining, 25);
  assert.equal(usage.premium.percentRemaining, 20);
});

test('parseCopilotUsageResponse keeps unlimited chat quotas', () => {
  const usage = parseCopilotUsageResponse({
    copilot_plan: 'individual',
    quota_snapshots: {
      chat_messages: {
        entitlement: 0,
        remaining: 0,
        quota_id: 'chat_messages',
        unlimited: true
      }
    }
  });
  assert.equal(usage.premium, null);
  assert.equal(usage.chat.unlimited, true);
  assert.equal(usage.chat.percentRemaining, 100);
});

test('mapCopilotUsageToProvider renders Premium and Chat windows', () => {
  const provider = mapCopilotUsageToProvider({
    premium: parseQuotaSnapshot({
      entitlement: 500,
      remaining: 400,
      percent_remaining: 80,
      quota_id: 'premium_interactions'
    }),
    chat: parseQuotaSnapshot({
      entitlement: 300,
      remaining: 150,
      percent_remaining: 50,
      quota_id: 'chat'
    }),
    copilotPlan: 'pro',
    tokenBasedBilling: false,
    quotaResetDate: '2026-07-01'
  }, {
    accountKey: 'sha256:test',
    updatedAt: '2026-06-25T00:00:00.000Z',
    source: 'api'
  });

  assert.equal(provider.provider, 'copilot');
  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountLabel, 'Pro');
  assert.equal(provider.windows.length, 2);
  assert.equal(provider.windows[0].kind, 'billing');
  assert.equal(provider.windows[0].label, 'Premium');
  assert.equal(provider.windows[0].usedPercent, 20);
  assert.equal(provider.windows[1].kind, 'billing');
  assert.equal(provider.windows[1].label, 'Chat');
  assert.equal(provider.windows[1].usedPercent, 50);
  assert.equal(parseQuotaResetDate('2026-07-01'), provider.windows[0].resetsAt);
});

test('mapCopilotUsageToProvider marks token-based billing without quotas unavailable', () => {
  const provider = mapCopilotUsageToProvider({
    premium: null,
    chat: null,
    copilotPlan: 'business',
    tokenBasedBilling: true,
    quotaResetDate: null
  }, { updatedAt: '2026-06-25T00:00:00.000Z' });
  assert.equal(provider.status, 'unavailable');
  assert.equal(provider.accountLabel, 'Business');
  assert.deepEqual(provider.windows, []);
});

test('fetchCopilotLimits returns notConfigured without a token', async () => {
  const provider = await fetchCopilotLimits({}, { env: {}, now: () => Date.parse('2026-06-25T00:00:00.000Z') });
  assert.equal(provider.provider, 'copilot');
  assert.equal(provider.status, 'notConfigured');
});

test('fetchCopilotLimits uses the GitHub OAuth token directly for Copilot internal usage', async () => {
  const authorizations = [];
  const provider = await fetchCopilotLimits(
    { copilotApiToken: 'gho-token' },
    {
      env: {},
      now: () => Date.parse('2026-06-25T00:00:00.000Z'),
      fetch: async (url, init) => {
        authorizations.push(init.headers.Authorization);
        if (String(url).includes('/copilot_internal/user')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              copilot_plan: 'free',
              quota_reset_date: '2026-07-01',
              quota_snapshots: {
                premium_interactions: {
                  entitlement: 500,
                  remaining: 450,
                  percent_remaining: 90,
                  quota_id: 'premium_interactions'
                },
                chat: {
                  entitlement: 300,
                  remaining: 150,
                  percent_remaining: 50,
                  quota_id: 'chat'
                }
              }
            })
          };
        }
        if (String(url) === 'https://api.github.com/user') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ login: 'octocat', id: 42 })
          };
        }
        throw new Error(`unexpected fetch url: ${url}`);
      }
    }
  );

  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountName, 'octocat');
  assert.equal(provider.accountKeyPortable, true);
  assert.equal(provider.accountLabel, 'Free');
  assert.equal(provider.accountEmail, '');
  assert.equal(provider.windows.length, 2);
  assert.equal(provider.windows[0].usedPercent, 10);
  assert.equal(provider.windows[1].usedPercent, 50);
  assert.equal(authorizations[0], 'token gho-token');
  assert.equal(authorizations[1], 'token gho-token');
});

test('named Copilot profiles keep the provenance of their actual key across GitHub identity lookup outcomes', async () => {
  const { aggregateLimits, withLimitAccountLinks } = require('../../src/shared/limits/core');
  const now = Date.parse('2026-06-25T00:00:00.000Z');
  let identityAvailable = false;
  const deps = {
    env: {}, now: () => now, providerRuntimeState: new Map(),
    fetch: async (url, init) => {
      if (url === 'https://api.github.com/user') {
        if (!identityAvailable) return { ok: false, status: 503, json: async () => ({}) };
        const login = init.headers.Authorization.endsWith('fixture-a') ? 'alice' : 'bob';
        return { ok: true, status: 200, json: async () => ({ login }) };
      }
      assert.equal(url, 'https://api.github.com/copilot_internal/user');
      return { ok: true, status: 200, json: async () => ({
        copilot_plan: 'free', quota_snapshots: { chat: { entitlement: 100, remaining: 80, percent_remaining: 80 } }
      }) };
    }
  };
  const profiles = ['a', 'b'].map(id => ({ token: `fixture-${id}`, accountName: 'octocat' }));
  const collect = async profile => (await fetchCopilotLimits({ copilotProfiles: { saved: profile } }, deps))[0];
  const aggregate = rows => aggregateLimits(rows.map((row, index) => ({
    deviceId: `device-${index}`, limits: { providers: [row] }
  })), 0, now, { copilot: { labels: Object.fromEntries(rows.map(row => [row.accountKey, 'Work'])), order: [] } });

  const fallbacks = await Promise.all(profiles.map(collect));
  for (const [index, row] of fallbacks.entries()) {
    assert.equal(row.status, 'ok');
    assert.equal(row.accountName, 'octocat');
    assert.equal(row.accountKey, copilotAccountKey(profiles[index].token));
  }
  assert.equal(aggregate(fallbacks).linkCandidates?.length ?? 0, 2);
  assert.deepEqual(fallbacks.map(row => row.accountKeyPortable), [false, false]);

  const previousTokenKey = copilotAccountKey('previous-fixture-token');
  const unknown = await collect({ ...profiles[0], accountKey: previousTokenKey });
  assert.equal(unknown.accountKey, previousTokenKey);
  assert.equal(unknown.accountKeyPortable, undefined);
  assert.equal(aggregate([unknown]).linkCandidates, undefined);

  const verifiedKey = copilotAccountKey('octocat');
  const verified = await collect({ ...profiles[0], accountKey: verifiedKey });
  assert.equal(verified.accountKey, verifiedKey);
  assert.equal(verified.accountKeyPortable, true);
  const mixed = aggregate([verified, fallbacks[1]]);
  assert.equal(mixed.providers.length, 2);
  assert.deepEqual(mixed.linkCandidates.map(row => row.accountKey), [fallbacks[1].accountKey]);

  identityAvailable = true;
  const restored = await Promise.all(profiles.map(profile => collect({ ...profile, accountKey: copilotAccountKey(profile.token) })));
  assert.deepEqual(restored.map(row => row.accountName), ['alice', 'bob']);
  assert.deepEqual(restored.map(row => row.accountKey), fallbacks.map(row => row.accountKey));
  const limits = aggregate(restored);
  const [{ scope }] = aggregate(fallbacks).linkCandidates;
  const value = [{ provider: 'copilot', scope, keys: restored.map(row => row.accountKey) }];
  assert.equal(withLimitAccountLinks({ limits }, { value }).limits.providers.length, 2);
  assert.equal(limits.linkCandidates, undefined);

  identityAvailable = false;
  const duringOutage = await Promise.all(profiles.map(profile => collect({ ...profile, accountKey: copilotAccountKey(profile.token) })));
  assert.deepEqual(duringOutage.map(row => row.accountKey), fallbacks.map(row => row.accountKey));
  const refreshed = aggregate(duringOutage);
  assert.equal(withLimitAccountLinks({ limits: refreshed }, { value }).limits.providers.length, 2);
  assert.equal(refreshed.linkCandidates, undefined);
  const replacement = await collect({ token: 'replacement-token' });
  assert.equal(replacement.accountKeyPortable, false);

  // Restart with only the saved profiles and the old Hub link available.
  identityAvailable = false;
  const restarted = await Promise.all(profiles.map(async profile => {
    const [row] = await fetchCopilotLimits({
      copilotProfiles: { saved: { ...profile, accountKey: copilotAccountKey(profile.token) } }
    }, { ...deps, providerRuntimeState: new Map() });
    return row;
  }));
  const afterRestart = aggregate(restarted);
  assert.equal(withLimitAccountLinks({ limits: afterRestart }, { value }).limits.providers.length, 2);
  assert.equal(afterRestart.linkCandidates, undefined);
});

test('fetchCopilotLimits surfaces unauthorized responses', async () => {
  const provider = await fetchCopilotLimits(
    { copilotApiToken: 'bad-token' },
    {
      env: {},
      now: () => Date.parse('2026-06-25T00:00:00.000Z'),
      fetch: async () => ({
        ok: false,
        status: 401,
        json: async () => ({})
      })
    }
  );
  assert.equal(provider.status, 'unauthorized');
});

// The fetch timeout has to stay armed while the body is read, otherwise a response whose
// head arrives and whose body never does is unbounded by it.
test('fetchCopilotLimits bounds a body that stalls after the headers', { timeout: 5000 }, async () => {
  const provider = await fetchCopilotLimits(
    { copilotApiToken: 'gho-token' },
    {
      env: {},
      now: () => Date.parse('2026-06-25T00:00:00.000Z'),
      fetchTimeoutMs: 10,
      fetch: async (_url, init) => ({
        ok: true,
        status: 200,
        json: () => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        })
      })
    }
  );
  assert.equal(provider.status, 'unavailable');
});
