'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  volcengineCredentials,
  parseVolcengineCodingPlanUsage,
  parseVolcengineAgentPlanUsage,
  signVolcengineRequest,
  fetchVolcengineLimits
} = require('../../src/shared/providers/volcengine/limits');

test('volcengineCredentials accepts Volcengine Ark Coding Plan credentials', () => {
  assert.deepEqual(
    volcengineCredentials({
      VOLCENGINE_ACCESS_KEY_ID: '  "AKLT-env"  ',
      VOLCENGINE_SECRET_ACCESS_KEY: 'sk',
      VOLCENGINE_REGION: 'cn-shanghai'
    }),
    { mode: 'signed', accessKeyId: 'AKLT-env', secretAccessKey: 'sk', apiKey: '', region: 'cn-shanghai' }
  );
  assert.deepEqual(
    volcengineCredentials({}, {
      volcengineAccessKeyId: 'AKLT-settings',
      volcengineSecretAccessKey: 'settings-sk'
    }),
    { mode: 'signed', accessKeyId: 'AKLT-settings', secretAccessKey: 'settings-sk', apiKey: '', region: 'cn-beijing' }
  );
  assert.deepEqual(
    volcengineCredentials({ ARK_API_KEY: 'ark-env' }),
    { mode: 'ark', apiKey: 'ark-env', region: 'cn-beijing' }
  );
  assert.deepEqual(
    volcengineCredentials({ VOLCENGINE_ACCESS_KEY_ID: 'ark-env' }),
    { mode: 'ark', apiKey: 'ark-env', region: 'cn-beijing' }
  );
  assert.deepEqual(
    volcengineCredentials({ VOLCENGINE_SECRET_ACCESS_KEY: 'env-sk' }, { volcengineAccessKeyId: 'ark-settings' }),
    { mode: 'ark', apiKey: 'ark-settings', region: 'cn-beijing' }
  );
  assert.equal(volcengineCredentials({ VOLCENGINE_ACCESS_KEY_ID: 'AKLT-env' }), null);
});

test('parseVolcengineCodingPlanUsage maps Volcengine Coding Plan quota windows', () => {
  const usage = parseVolcengineCodingPlanUsage({
    Result: {
      Status: 'Active',
      UpdateTimestamp: 1_783_296_000,
      QuotaUsage: [
        { Level: 'session', Percent: 17, ResetTimestamp: 1_783_314_000 },
        { Level: 'weekly', Percent: 22, ResetTimestamp: 1_783_900_800 },
        { Level: 'monthly', Percent: 31, ResetTimestamp: 1_785_542_400 }
      ]
    }
  });

  assert.equal(usage.status, 'Active');
  assert.equal(usage.plan, '');
  assert.equal(usage.updatedAt, '2026-07-06T00:00:00.000Z');
  assert.equal(usage.windows.length, 3);
  assert.equal(usage.windows[0].kind, 'session');
  assert.equal(usage.windows[0].label, '5-hour');
  assert.equal(usage.windows[0].usedPercent, 17);
  assert.equal(usage.windows[0].windowMinutes, 5 * 60);
  assert.equal(usage.windows[1].kind, 'weekly');
  assert.equal(usage.windows[1].usedPercent, 22);
  assert.equal(usage.windows[2].kind, 'billing');
  assert.equal(usage.windows[2].label, 'Monthly');
  assert.equal(usage.windows[2].usedPercent, 31);
});

test('signVolcengineRequest signs the empty POST body with Volcengine V4 headers', () => {
  const signed = signVolcengineRequest({
    url: 'https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01',
    method: 'POST',
    body: '',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    region: 'cn-beijing',
    date: new Date('2026-07-06T00:00:00Z')
  });

  assert.equal(signed.headers['X-Date'], '20260706T000000Z');
  assert.equal(signed.headers['X-Content-Sha256'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.match(
    signed.headers.Authorization,
    /^HMAC-SHA256 Credential=ak\/20260706\/cn-beijing\/ark\/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=[a-f0-9]{64}$/
  );
});

// `host` is signed but must never be handed to a transport: Chromium refuses a
// manual Host header outright (net::ERR_INVALID_ARGUMENT), and undici replaces
// it with the URL's host, so it was already inert. The pinned signature is the
// point of this test — it proves dropping the wire header leaves the canonical
// request, and therefore the signature, untouched.
test('signVolcengineRequest signs host without sending it as a wire header', () => {
  const signed = signVolcengineRequest({
    url: 'https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01',
    method: 'POST',
    body: '',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    region: 'cn-beijing',
    date: new Date('2026-07-06T00:00:00Z')
  });

  assert.deepEqual(Object.keys(signed.headers).filter((name) => name.toLowerCase() === 'host'), []);
  assert.match(signed.headers.Authorization, /SignedHeaders=content-type;host;x-content-sha256;x-date/);
  assert.equal(
    signed.headers.Authorization.split('Signature=')[1],
    '68ffeb3bf30b0dc6b2bf535890a9dea4390245346b12a8035b940b83043cf7c0'
  );
});

test('fetchVolcengineLimits returns notConfigured with CLI detection disabled', async () => {
  const [provider] = await fetchVolcengineLimits({}, { env: { TOKEN_MONITOR_VOLCENGINE_ARKCLI: '0' }, now: () => Date.parse('2026-07-06T00:00:00Z') });
  assert.equal(provider.provider, 'volcengine');
  assert.equal(provider.source, 'api');
  assert.equal(provider.status, 'notConfigured');
});

test('fetchVolcengineLimits posts the signed Volcengine Coding Plan request', async () => {
  const requests = [];
  const [provider] = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-test', volcengineSecretAccessKey: 'sk', volcengineRegion: 'cn-beijing' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url, init) => {
        requests.push({ url: String(url), init });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            Result: {
              Status: 'Active',
              PlanName: 'ark pro',
              UpdateTimestamp: 1_783_296_000,
              QuotaUsage: [
                { Level: 'session', Percent: 10, ResetTimestamp: 1_783_314_000 }
              ]
            }
          })
        };
      }
    }
  );

  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountLabel, 'Ark Pro');
  assert.equal(provider.windows.length, 1);
  assert.equal(requests[0].url, 'https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01');
  assert.equal(requests[0].init.method, 'POST');
  assert.match(requests[0].init.headers.Authorization, /^HMAC-SHA256 Credential=AKLT-test\//);
});

test('fetchVolcengineLimits probes Ark API key request headers with current Coding Plan models', async () => {
  const requests = [];
  const [provider] = await fetchVolcengineLimits(
    { volcengineApiKey: 'ark-test' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url, init) => {
        const { model } = JSON.parse(init.body);
        requests.push({ url: String(url), init, model });
        if (model !== 'doubao-seed-2.1-lite') return new Response(null, { status: 404 });
        return {
          ok: true,
          status: 200,
          headers: {
            get(name) {
              return {
                'x-ratelimit-remaining-requests': '7',
                'x-ratelimit-limit-requests': '10',
                'x-ratelimit-reset-requests': '2h'
              }[String(name).toLowerCase()] || null;
            }
          },
          json: async () => ({ usage: { total_tokens: 1 } })
        };
      }
    }
  );

  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountLabel, 'Ark API');
  assert.equal(provider.windows.length, 1);
  assert.equal(provider.windows[0].label, 'Requests');
  assert.equal(provider.windows[0].used, 3);
  assert.equal(provider.windows[0].limit, 10);
  assert.equal(provider.windows[0].remaining, 7);
  assert.equal(provider.windows[0].usedPercent, 30);
  assert.equal(provider.windows[0].resetsAt, '2026-07-06T02:00:00.000Z');
  assert.equal(requests[0].url, 'https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions');
  assert.deepEqual(requests.map(request => request.model), ['ark-code-latest', 'doubao-seed-2.1-lite']);
  assert.equal(requests[0].init.headers.Authorization, 'Bearer ark-test');
});

test('fetchVolcengineLimits omits ambiguous repeated Ark zero remaining windows', async () => {
  const requests = [];
  const [provider] = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'ark-test' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url, init) => {
        requests.push({ url: String(url), init });
        return {
          ok: true,
          status: 200,
          headers: {
            get(name) {
              return {
                'x-ratelimit-remaining-requests': '0',
                'x-ratelimit-limit-requests': '1000',
                'x-ratelimit-reset-requests': '2h'
              }[String(name).toLowerCase()] || null;
            }
          },
          json: async () => ({})
        };
      }
    }
  );

  assert.equal(provider.status, 'unavailable');
  assert.equal(provider.windows.length, 0);
  assert.equal(requests.length, 2);
});

test('fetchVolcengineLimits preserves exhausted Ark quota when confirmation is rate limited', async () => {
  const requests = [];
  const [provider] = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'ark-test' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url, init) => {
        requests.push({ url: String(url), init });
        const status = requests.length === 1 ? 200 : 429;
        return {
          ok: status === 200,
          status,
          headers: {
            get(name) {
              return {
                'x-ratelimit-remaining-requests': '0',
                'x-ratelimit-limit-requests': '1000',
                'x-ratelimit-reset-requests': '2h'
              }[String(name).toLowerCase()] || null;
            }
          },
          json: async () => ({})
        };
      }
    }
  );

  assert.equal(provider.status, 'ok');
  assert.equal(provider.windows.length, 1);
  assert.equal(provider.windows[0].usedPercent, 100);
  assert.equal(provider.windows[0].used, 1000);
  assert.equal(provider.windows[0].remaining, 0);
  assert.equal(requests.length, 2);
});

test('fetchVolcengineLimits falls back from signed Coding Plan to Ark API key', async () => {
  const requests = [];
  const [provider] = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-test', volcengineSecretAccessKey: 'sk' },
    {
      env: { ARK_API_KEY: 'ark-env' },
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url, init) => {
        requests.push({ url: String(url), init });
        if (String(url).startsWith('https://open.volcengineapi.com/')) {
          return { ok: false, status: 500, json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          headers: {
            get(name) {
              return {
                'x-ratelimit-remaining-requests': '8',
                'x-ratelimit-limit-requests': '10'
              }[String(name).toLowerCase()] || null;
            }
          },
          json: async () => ({})
        };
      }
    }
  );

  assert.equal(provider.status, 'ok');
  assert.equal(provider.accountLabel, 'Ark API');
  assert.equal(requests.length, 3);
  const urls = requests.map((request) => request.url);
  assert.ok(urls.includes('https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01'));
  assert.ok(urls.includes('https://open.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01'));
  // The Ark probe only runs once both OpenAPI actions have failed.
  assert.equal(urls.at(-1), 'https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions');
});

test('fetchVolcengineLimits physically aborts a hung request within its configured bound', async () => {
  let signal;
  const [provider] = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-hung', volcengineSecretAccessKey: 'sk' },
    {
      env: {},
      volcengineFetchTimeoutMs: 5,
      fetch: async (_url, init) => {
        signal = init.signal;
        return new Promise(() => {});
      }
    }
  );

  assert.equal(provider.status, 'unavailable');
  assert.equal(signal.aborted, true);
});

test('fetchVolcengineLimits keeps the response body read inside the deadline', async () => {
  let signal;
  const [provider] = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-hung-body', volcengineSecretAccessKey: 'sk' },
    {
      env: {},
      volcengineFetchTimeoutMs: 5,
      fetch: async (_url, init) => {
        signal = init.signal;
        return {
          ok: true,
          status: 200,
          json: () => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        };
      }
    }
  );

  assert.equal(provider.status, 'unavailable');
  assert.equal(signal.aborted, true);
});

// --- Agent Plan (GetAFPUsage) ------------------------------------------------
// Coding Plan and Agent Plan are two subscriptions on ONE Volcengine account and
// share the AK/SK, so fetchVolcengineLimits reports them as two rows of a single
// provider rather than as two providers.

test('parseVolcengineAgentPlanUsage maps a real Agent Plan Medium response', () => {
  const usage = parseVolcengineAgentPlanUsage({
    ResponseMetadata: {
      Action: 'GetAFPUsage',
      Version: '2024-01-01',
      Service: 'ark',
      Region: 'cn-beijing'
    },
    Result: {
      PlanType: 'medium',
      AFPFiveHour: { Quota: 10000, Used: 0, SubscribeTime: -1, ResetTime: -1 },
      AFPWeekly: { Quota: 35000, Used: 11239.7161, SubscribeTime: 1787500800000, ResetTime: 1788105600000 },
      AFPMonthly: { Quota: 100000, Used: 11239.7161, SubscribeTime: 1787708301000, ResetTime: 1790438399000 },
      AFPDaily: { Quota: 50000, Used: 0, SubscribeTime: 1787846400000, ResetTime: 1787932800000 }
    }
  });

  assert.equal(usage.plan, 'Medium');
  assert.deepEqual(usage.windows.map((w) => w.kind), ['session', 'daily', 'weekly', 'billing']);
  assert.deepEqual(usage.windows.map((w) => w.label), ['5-hour', 'Daily', 'Weekly', 'Monthly']);
  const session = usage.windows[0];
  assert.equal(session.used, 0);
  assert.equal(session.remaining, 10000);
  assert.equal(session.resetsAt, null);
  const daily = usage.windows[1];
  assert.equal(daily.used, 0);
  assert.equal(daily.limit, 50000);
  assert.equal(daily.remaining, 50000);
  assert.equal(daily.usedPercent, 0);
  assert.equal(daily.resetsAt, '2026-08-28T16:00:00.000Z');
  assert.equal(daily.windowMinutes, 1440);
  const weekly = usage.windows[2];
  assert.equal(weekly.used, 11239.7161);
  assert.equal(weekly.limit, 35000);
  assert.ok(Math.abs(weekly.remaining - 23760.2839) < 1e-9);
  assert.ok(Math.abs(weekly.usedPercent - 32.11347457142857) < 1e-12);
  assert.equal(weekly.resetsAt, '2026-08-30T16:00:00.000Z');
  assert.equal(usage.windows[3].resetsAt, '2026-09-26T15:59:59.000Z');
});

test('parseVolcengineAgentPlanUsage drops windows the plan tier does not include', () => {
  const usage = parseVolcengineAgentPlanUsage({
    Result: {
      PlanType: 'Lite',
      AFPFiveHour: { Quota: 100, Used: 10, ResetTime: 1_783_314_000 },
      AFPDaily: { Quota: 0, Used: 0 },
      AFPWeekly: { Quota: -1, Used: 0 }
    }
  });

  assert.deepEqual(usage.windows.map((w) => w.kind), ['session']);
});

test('fetchVolcengineLimits reports Coding Plan and Agent Plan as separate rows', async () => {
  const requests = [];
  const providers = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-test', volcengineSecretAccessKey: 'sk' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => {
        requests.push(String(url));
        const body = String(url).includes('GetAFPUsage')
          ? { Result: { PlanType: 'Medium', AFPFiveHour: { Quota: 200, Used: 50, ResetTime: 1_783_314_000 } } }
          : {
            Result: {
              Status: 'Active',
              UpdateTimestamp: 1_783_296_000,
              QuotaUsage: [{ Level: 'session', Percent: 10, ResetTimestamp: 1_783_314_000 }]
            }
          };
        return { ok: true, status: 200, json: async () => body };
      }
    }
  );

  assert.equal(providers.length, 2);
  assert.deepEqual(providers.map((p) => p.provider), ['volcengine', 'volcengine']);
  assert.equal(providers[0].accountLabel, 'Coding Plan');
  assert.equal(providers[1].accountLabel, 'Agent Plan Medium');
  // Both rows must survive dedupe, which keys on `provider:accountKey`.
  assert.notEqual(providers[0].accountKey, providers[1].accountKey);
  assert.ok(requests.some((url) => url.includes('GetCodingPlanUsage')));
  assert.ok(requests.some((url) => url.includes('GetAFPUsage')));
});

// An override that was actually typed in is a claim that a second account
// exists. Swallowing its failure leaves the user with no way to tell a wrong
// key from an account that simply has no Agent Plan.
test('fetchVolcengineLimits surfaces a failure of explicitly configured Agent credentials', async () => {
  const providers = await fetchVolcengineLimits(
    {
      volcengineAccessKeyId: 'AKLT-coding',
      volcengineSecretAccessKey: 'sk',
      volcengineAgentAccessKeyId: 'AKLT-agent',
      volcengineAgentSecretAccessKey: 'agent-sk'
    },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => {
        if (String(url).includes('GetAFPUsage')) {
          return { ok: false, status: 401, json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            Result: {
              Status: 'Active',
              UpdateTimestamp: 1_783_296_000,
              QuotaUsage: [{ Level: 'session', Percent: 10, ResetTimestamp: 1_783_314_000 }]
            }
          })
        };
      }
    }
  );

  assert.equal(providers.length, 2);
  assert.equal(providers[0].status, 'ok');
  assert.equal(providers[1].status, 'unauthorized');
  // Its own identity, so the runtime cannot smear the Agent failure onto the
  // Coding Plan row that succeeded.
  assert.ok(providers[1].accountKey);
  assert.notEqual(providers[0].accountKey, providers[1].accountKey);
});

// A 429 or a socket failure says nothing about whether the account owns an Agent
// Plan, so suppressing it would make a real Agent Plan blink out of the card the
// first time Volcengine throttles the probe.
test('fetchVolcengineLimits keeps an Agent row when an inherited key hits a transient failure', async () => {
  const codingResponse = {
    ok: true,
    status: 200,
    json: async () => ({
      Result: {
        Status: 'Active',
        UpdateTimestamp: 1_783_296_000,
        QuotaUsage: [{ Level: 'session', Percent: 10, ResetTimestamp: 1_783_314_000 }]
      }
    })
  };

  const throttled = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-test', volcengineSecretAccessKey: 'sk' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => (String(url).includes('GetAFPUsage')
        ? { ok: false, status: 429, json: async () => ({}) }
        : codingResponse)
    }
  );

  assert.equal(throttled.length, 2);
  assert.equal(throttled[1].status, 'sourceRateLimited');

  const broken = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-test', volcengineSecretAccessKey: 'sk' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => {
        if (String(url).includes('GetAFPUsage')) throw new Error('socket hang up');
        return codingResponse;
      }
    }
  );

  assert.equal(broken.length, 2);
  assert.equal(broken[1].status, 'unavailable');
});

// An Ark API key cannot sign the OpenAPI request, so an override holding one
// resolves to no signed credential. Falling back to the Coding Plan key would
// report a different account's Agent Plan while the settings panel still shows
// the override as set.
test('fetchVolcengineLimits refuses an Agent override that cannot sign the request', async () => {
  const requests = [];
  const providers = await fetchVolcengineLimits(
    {
      volcengineAccessKeyId: 'AKLT-coding',
      volcengineSecretAccessKey: 'sk',
      volcengineAgentAccessKeyId: 'ark-not-an-access-key',
      volcengineAgentSecretAccessKey: 'agent-sk'
    },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => {
        requests.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            Result: {
              Status: 'Active',
              UpdateTimestamp: 1_783_296_000,
              QuotaUsage: [{ Level: 'session', Percent: 10, ResetTimestamp: 1_783_314_000 }]
            }
          })
        };
      }
    }
  );

  assert.equal(providers.length, 2);
  assert.equal(providers[1].accountLabel, 'Agent Plan');
  assert.equal(providers[1].status, 'unauthorized');
  // Never signed with the Coding Plan key, which would have reported the wrong
  // account as though the override had worked.
  assert.equal(requests.filter((url) => url.includes('GetAFPUsage')).length, 0);
});

test('fetchVolcengineLimits stays silent when the inherited key has no Agent Plan', async () => {
  const providers = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-test', volcengineSecretAccessKey: 'sk' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => {
        if (String(url).includes('GetAFPUsage')) {
          return { ok: false, status: 401, json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            Result: {
              Status: 'Active',
              UpdateTimestamp: 1_783_296_000,
              QuotaUsage: [{ Level: 'session', Percent: 10, ResetTimestamp: 1_783_314_000 }]
            }
          })
        };
      }
    }
  );

  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountLabel, 'Coding Plan');
});

test('fetchVolcengineLimits omits the Agent Plan row when the account has no Agent subscription', async () => {
  const providers = await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-test', volcengineSecretAccessKey: 'sk' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => {
        if (String(url).includes('GetAFPUsage')) {
          return { ok: false, status: 404, json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            Result: {
              Status: 'Active',
              UpdateTimestamp: 1_783_296_000,
              QuotaUsage: [{ Level: 'session', Percent: 10, ResetTimestamp: 1_783_314_000 }]
            }
          })
        };
      }
    }
  );

  // A missing Agent Plan is not an error: existing Coding Plan users must not
  // grow a permanently failing second row.
  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountLabel, 'Coding Plan');
});

test('fetchVolcengineLimits queries the Agent Plan with its own credentials when they are set', async () => {
  const authorizations = [];
  await fetchVolcengineLimits(
    {
      volcengineAccessKeyId: 'AKLT-coding',
      volcengineSecretAccessKey: 'coding-sk',
      volcengineAgentAccessKeyId: 'AKLT-agent',
      volcengineAgentSecretAccessKey: 'agent-sk'
    },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url, init) => {
        authorizations.push({ url: String(url), auth: init.headers.Authorization });
        return { ok: true, status: 200, json: async () => ({ Result: {} }) };
      }
    }
  );

  const coding = authorizations.find((r) => r.url.includes('GetCodingPlanUsage'));
  const agent = authorizations.find((r) => r.url.includes('GetAFPUsage'));
  assert.match(coding.auth, /Credential=AKLT-coding\//);
  assert.match(agent.auth, /Credential=AKLT-agent\//);
});

test('fetchVolcengineLimits signs the Agent Plan with the Coding Plan key when no override is set', async () => {
  const authorizations = [];
  await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'AKLT-shared', volcengineSecretAccessKey: 'shared-sk' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url, init) => {
        authorizations.push({ url: String(url), auth: init.headers.Authorization });
        return { ok: true, status: 200, json: async () => ({ Result: {} }) };
      }
    }
  );

  const agent = authorizations.find((r) => r.url.includes('GetAFPUsage'));
  assert.match(agent.auth, /Credential=AKLT-shared\//);
});

test('fetchVolcengineLimits never queries the Agent Plan with an Ark API key', async () => {
  const requests = [];
  await fetchVolcengineLimits(
    { volcengineAccessKeyId: 'ark-test' },
    {
      env: {},
      now: () => Date.parse('2026-07-06T00:00:00Z'),
      fetch: async (url) => {
        requests.push(String(url));
        return { ok: true, status: 200, json: async () => ({ choices: [] }), headers: { get: () => null } };
      }
    }
  );

  // GetAFPUsage is OpenAPI-only; an Ark key cannot sign it.
  assert.ok(!requests.some((url) => url.includes('GetAFPUsage')));
});

for (const failure of ['http503', 'empty', 'arkFallbackFailed']) test(`Volcengine slots retain Coding Plan quota after ${failure} with a healthy Agent Plan`, async () => {
  const { createAccountSlotFetcher } = require('../../src/shared/limits/accountSlotFetcher');
  const { limitProviderEntry } = require('../../src/shared/limits/registry');
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const fetcher = createAccountSlotFetcher(limitProviderEntry('volcengine'));
  const values = { volcengineAccessKeyId: 'AKLT-partial', volcengineSecretAccessKey: 'test-secret',
    ...(failure === 'arkFallbackFailed' ? { volcengineApiKey: 'test-ark' } : {}) };
  const options = { limitProviders: ['volcengine'], volcengineAccountSlots: [{ id: 'saved', enabled: true, values }] };
  let failing = false;
  const requests = [];
  let now = Date.parse('2026-07-06T00:00:00Z');
  // Saved keys only: keep the local arkcli lane out of the snapshot.
  const deps = { env: { TOKEN_MONITOR_VOLCENGINE_ARKCLI: '0' }, now: () => now, providerRuntimeState: new Map(), fetch: async url => {
    requests.push(String(url));
    const agent = String(url).includes('GetAFPUsage');
    if (failing && !agent && failure !== 'empty') return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => agent
      ? { Result: { PlanType: 'Medium', AFPFiveHour: { Quota: 200, Used: failing ? 60 : 50 } } }
      : failing ? {} : { Result: { QuotaUsage: [{ Level: 'session', Percent: 10 }] } } };
  } };
  const previous = await fetcher(options, deps);
  assert.equal(previous.length, 2);
  const coding = previous.find(row => row.windows.some(window => window.productId === 'coding-plan'));
  const agent = previous.find(row => row.windows.some(window => window.productId === 'agent-plan'));
  failing = true; now += 1000;
  const nextOptions = { ...options, previousLimits: { providers: previous } };
  const rows = await fetcher(nextOptions, deps);
  assert.equal(requests.some(url => url.includes('/chat/completions')), failure === 'arkFallbackFailed');
  assert.equal(rows.some(row => row.removed), false, 'a partial failure is not confirmed product removal');
  assert.equal(rows.find(row => row.accountKey === coding.accountKey)?.status, 'unavailable');
  assert.equal(rows.find(row => row.accountKey === agent.accountKey)?.status, 'ok');
  const scoped = await fetcher({ ...nextOptions, limitRefreshScope: { provider: 'volcengine', accountKey: coding.accountKey } }, deps);
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].accountKey, coding.accountKey);
  assert.equal(scoped[0].status, 'unavailable');
  const runtime = createLimitsRuntime(nextOptions, { ...deps, autoStart: false, autoRetry: false,
    providerFetchers: { volcengine: fetcher } });
  try {
    await runtime.refresh({ provider: 'volcengine' }, 'credential-edit');
    const snapshot = runtime.getSnapshot().providers;
    assert.equal(snapshot.length, 2);
    const retained = snapshot.find(row => row.accountKey === coding.accountKey);
    assert.equal(retained.status, 'unavailable');
    assert.deepEqual(retained.windows, coding.windows);
    assert.equal(snapshot.find(row => row.accountKey === agent.accountKey).windows[0].used, 60);
  } finally { runtime.stop(); }
  const fresh = await fetcher(options, { ...deps, providerRuntimeState: new Map() });
  assert.equal(fresh.filter(row => !row.removed).length, 1, 'an Agent-only account does not acquire a phantom Coding Plan');
  const removed = await fetcher({ ...nextOptions, volcengineAccountSlots: [{ ...options.volcengineAccountSlots[0], enabled: false }] }, deps);
  assert.deepEqual(new Set(removed.filter(row => row.removed).map(row => row.accountKey)), new Set(previous.map(row => row.accountKey)));
});
