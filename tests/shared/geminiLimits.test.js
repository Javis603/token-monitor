'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  geminiCookie, geminiAccountIndex, parseGeminiUsageResponse, fetchGeminiLimits
} = require('../../src/shared/providers/gemini/limits');

// Response shapes follow the UsagePageQuery replies CodexBar pins in its
// Gemini web plugin tests; values are invented.
const pools = (fiveHour = 0.24, weekly = 0.01786011) => [
  { poolType: 'GXU_FIVE_HOURLY', percentageUsed: fiveHour, gxu: { windowRefreshesAt: '2026-10-15T05:43:53.558200Z' } },
  { poolType: 'GXU_WEEKLY', percentageUsed: weekly, gxu: { windowRefreshesAt: '2026-10-21T04:43:53.558273Z' } }
];
const legacyUsage = `)]}'\n${JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER1', pools: pools() } } } },
  errors: [{ message: 'Unrelated upsell unavailable' }] }])}`;
const nestedUsage = JSON.stringify([{ data: { viewer: {
  status: { featureGates: { canSeeUsageLimits: true } },
  if_can_see_usage_limits: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER1', pools: [
    { poolType: 'GXU_WEEKLY', percentageUsed: 0.0342, remainingCredits: '9001', gxu: { windowRefreshesAt: '2026-12-12T10:00:00.000000Z' } },
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: 0.12, remainingCredits: '42', gxu: { windowRefreshesAt: '2026-12-09T10:00:00.000000Z' } }
  ] } } },
  if_extra_usage_enabled: { rpcs: { getUsageInfo: { pools: [{ poolType: 'GXU_WEEKLY', remainingCredits: '9001' }] } } }
} }, path: [] }]);
const deferredUsage = JSON.stringify([
  { data: { viewer: { status: { featureGates: { canSeeUsageLimits: true } } } }, path: [] },
  { data: { viewer: { if_can_see_usage_limits: { rpcs: { getUsageInfo: { pools: pools(0.08, 0.02) } } } } }, path: ['viewer'] }
]);
const denied = (path, code = 7) => ({ path, extensions: { status: { code } } });
const permissionAnswer = JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: null } } },
  errors: [denied(['viewer', 'rpcs', 'getUsageInfo']), denied(['viewer', 'if_workspace_upsell_enabled', 'rpcs', 'fetchRecommendations'], 16)] }]);
const nestedPermissionAnswer = JSON.stringify([{ data: { viewer: { if_can_see_usage_limits: { rpcs: { getUsageInfo: null } } } },
  errors: [denied(['viewer', 'if_can_see_usage_limits', 'rpcs', 'getUsageInfo'])] }]);
const deniedContainer = (code = 7) => JSON.stringify([
  { data: { viewer: { status: {} } }, path: [] },
  { data: { viewer: { if_can_see_usage_limits: null } }, errors: [denied(['viewer', 'if_can_see_usage_limits', 'rpcs', 'getUsageInfo'], code)] }
]);
const signedOut = JSON.stringify([{ data: { viewer: null } }]);

const response = (body, status = 200, headers = {}, type = 'basic') => ({ ok: status === 200, status, type, headers: new Headers(headers), text: async () => body });
const options = { geminiCookie: 'SID=sid; __Secure-1PSID=psid; NID=other' };
const recorder = (...replies) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    return reply;
  };
  return { calls, fetch };
};

test('cookie normalization requires a Google session cookie and rejects header injection', () => {
  assert.equal(geminiCookie({}, { geminiCookie: 'Cookie: SID=a=b; NID=c' }), 'SID=a=b; NID=c');
  assert.equal(geminiCookie({}, { geminiCookie: '__Secure-1PSID=x; ' }), '__Secure-1PSID=x');
  assert.equal(geminiCookie({ TOKEN_MONITOR_GEMINI_COOKIE: '__Secure-3PSID=env' }), '__Secure-3PSID=env');
  for (const value of ['key', 'NID=c', 'SID=', 'SID=a\r\nInjected: yes', 'SID=a; malformed', 'SSID=a']) {
    assert.equal(geminiCookie({}, { geminiCookie: value }), '', value);
  }
});

test('account index accepts one /u/N slot and otherwise means automatic', () => {
  assert.equal(geminiAccountIndex({}, { geminiAccountIndex: ' 6 ' }), '6');
  assert.equal(geminiAccountIndex({}, { geminiAccountIndex: '/u/2' }), '2');
  assert.equal(geminiAccountIndex({ TOKEN_MONITOR_GEMINI_ACCOUNT_INDEX: '0' }), '0');
  for (const value of ['', '10', '-1', 'a', '1.5']) assert.equal(geminiAccountIndex({}, { geminiAccountIndex: value }), '', value);
});

test('usage maps fractions to 5-hour and weekly windows from current and legacy shapes', () => {
  const legacy = parseGeminiUsageResponse(legacyUsage);
  assert.equal(legacy.result, 'ok');
  assert.equal(legacy.planLabel, 'Pro');
  assert.deepEqual(legacy.windows.map(({ kind, label, windowMinutes, resetsAt }) => ({ kind, label, windowMinutes, resetsAt })), [
    { kind: 'session', label: '5-hour', windowMinutes: 300, resetsAt: '2026-10-15T05:43:53.558Z' },
    { kind: 'weekly', label: 'Weekly', windowMinutes: 10080, resetsAt: '2026-10-21T04:43:53.558Z' }
  ]);
  assert.equal(legacy.windows[0].usedPercent, 24);
  assert.ok(Math.abs(legacy.windows[1].usedPercent - 1.786011) < 1e-6);

  const nested = parseGeminiUsageResponse(nestedUsage);
  assert.deepEqual(nested.windows.map(({ kind, usedPercent }) => [kind, usedPercent]), [['session', 12], ['weekly', 3.42]]);

  const deferred = parseGeminiUsageResponse(deferredUsage);
  assert.deepEqual(deferred.windows.map(({ usedPercent }) => usedPercent), [8, 2]);
  assert.equal(deferred.planLabel, '');
});

test('usage keeps zero, caps overage and tolerates a missing reset or one missing pool', () => {
  const body = (list) => JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { pools: list } } } } }]);
  const parsed = parseGeminiUsageResponse(body([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: 0 },
    { poolType: 'GXU_WEEKLY', percentageUsed: 1.4, gxu: { windowRefreshesAt: 'soon' } }
  ]));
  assert.deepEqual(parsed.windows.map(({ usedPercent, resetsAt }) => [usedPercent, resetsAt]), [[0, null], [100, null]]);
  assert.deepEqual(parseGeminiUsageResponse(body([pools()[1]])).windows.map(({ kind }) => kind), ['weekly']);
  for (const list of [[], [{ poolType: 'GXU_WEEKLY', percentageUsed: -1 }], [{ poolType: 'GXU_WEEKLY', percentageUsed: '0.1' }]]) {
    assert.throws(() => parseGeminiUsageResponse(body(list)), (error) => error.status === 'unavailable');
  }
});

test('permission answers are skippable only with gRPC 7/16 on the matching usage path', () => {
  assert.equal(parseGeminiUsageResponse(permissionAnswer).result, 'denied');
  assert.equal(parseGeminiUsageResponse(nestedPermissionAnswer).result, 'denied');
  assert.equal(parseGeminiUsageResponse(deniedContainer()).result, 'denied');
  assert.equal(parseGeminiUsageResponse(signedOut).result, 'signedOut');
  const drift = [
    deniedContainer(13),
    JSON.stringify([{ data: { viewer: { if_can_see_usage_limits: null } }, errors: [denied(['viewer', 'if_can_see_usage_limits', 'rpcs', 'otherRpc'])] }]),
    JSON.stringify([{ data: { viewer: { if_can_see_usage_limits: { rpcs: { getUsageInfo: null } } } }, errors: [denied(['viewer', 'rpcs', 'getUsageInfo'])] }]),
    JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: null } } } }]),
    JSON.stringify([{ data: { viewer: { if_can_see_usage_limits: {} } } }]),
    JSON.stringify([{ data: { viewer: { if_extra_usage_enabled: { rpcs: { getUsageInfo: { pools: [] } } } } } }]),
    JSON.stringify([{ data: null, errors: [{ message: 'field does not exist', extensions: { status: { code: 3 } } }] }]),
    'not json',
    '{}'
  ];
  for (const body of drift) assert.throws(() => parseGeminiUsageResponse(body), (error) => error.status === 'unavailable', body);
});

test('collection sends the pinned query with the cookie, and never browser-managed credentials', async () => {
  const { calls, fetch } = recorder(response(legacyUsage), response('must not be requested'));
  const result = await fetchGeminiLimits(options, { fetch, env: {}, now: () => Date.parse('2026-10-15T00:00:00Z') });
  assert.equal(result.status, 'ok');
  assert.equal(result.provider, 'gemini');
  assert.equal(result.source, 'web');
  assert.equal(result.planLabel, 'Pro');
  assert.match(result.accountKey, /^sha256:[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(result).includes('SID=sid'), false);
  assert.deepEqual(result.windows.map(({ kind }) => kind), ['session', 'weekly']);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url.origin + url.pathname, 'https://gemini.google.com/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery');
  assert.equal(url.searchParams.get('query_signature'), '2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=');
  assert.equal(JSON.parse(url.searchParams.get('variables')).includeUsageLimits, true);
  assert.equal(init.headers.Cookie, 'SID=sid; __Secure-1PSID=psid; NID=other');
  assert.equal(init.headers.Referer, 'https://gemini.google.com/usage');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'manual');
  assert.equal('Host' in init.headers, false);
  assert.equal(JSON.stringify(result).includes('psid'), false);
});

test('automatic selection tries /u/1../u/3 after a denied default account and stops on usage', async () => {
  const { calls, fetch } = recorder(response(permissionAnswer), response(nestedPermissionAnswer), response(nestedUsage));
  const result = await fetchGeminiLimits(options, { fetch, env: {} });
  assert.equal(result.status, 'ok');
  assert.deepEqual(calls.map(({ url }) => url.pathname.split('/_/')[0]), ['', '/u/1', '/u/2']);
});

test('the account key follows the stored cookie and the chosen /u/N, on success and failure alike', async () => {
  const keyFor = async (values, reply = legacyUsage) => (await fetchGeminiLimits(values, { fetch: recorder(response(reply)).fetch, env: {} })).accountKey;
  const base = await keyFor(options);
  assert.equal(await keyFor(options, '<html>'), base);
  assert.notEqual(await keyFor({ ...options, geminiAccountIndex: '2' }), base);
  assert.notEqual(await keyFor({ geminiCookie: 'SID=other' }), base);
});

test('a chosen account index requests only that slot', async () => {
  const { calls, fetch } = recorder(response(permissionAnswer));
  const result = await fetchGeminiLimits({ ...options, geminiAccountIndex: '6' }, { fetch, env: {} });
  assert.equal(result.status, 'unauthorized');
  assert.deepEqual(calls.map(({ url }) => url.pathname.split('/_/')[0]), ['/u/6']);
});

test('signed-out sessions, exhausted slots, redirects and HTML classify as unauthorized', async () => {
  const cases = [
    [response(signedOut)],
    [response(permissionAnswer), response(permissionAnswer), response(deniedContainer()), response(permissionAnswer)],
    [response('', 302, { location: 'https://accounts.google.com/ServiceLogin' })],
    [response('', 0, {}, 'opaqueredirect')],
    [response('<!doctype html><title>Sign in</title>')],
    [response('', 401)],
    [response('', 403)]
  ];
  for (const replies of cases) {
    const { calls, fetch } = recorder(...replies);
    const result = await fetchGeminiLimits(options, { fetch, env: {} });
    assert.equal(result.status, 'unauthorized', JSON.stringify(replies.map(({ status }) => status)));
    assert.equal(calls.length, replies.length);
  }
});

test('verification challenges, throttling, outages and drift do not condemn the cookie', async () => {
  const cases = [
    [response('', 302, { location: 'https://www.google.com/sorry/index?continue=x' }), 'unavailable'],
    [response('', 429), 'sourceRateLimited'],
    [response('', 503), 'unavailable'],
    [response('[{"data":null}]'), 'unavailable']
  ];
  for (const [reply, status] of cases) {
    const { calls, fetch } = recorder(reply);
    const result = await fetchGeminiLimits(options, { fetch, env: {} });
    assert.equal(result.status, status);
    assert.equal(calls.length, 1, 'a non-permission failure must not walk on to other accounts');
  }
});

test('unconfigured provider never requests data', async () => {
  const { calls, fetch } = recorder();
  assert.equal((await fetchGeminiLimits({}, { fetch, env: {} })).status, 'notConfigured');
  assert.equal((await fetchGeminiLimits({ geminiCookie: 'NID=only' }, { fetch, env: {} })).status, 'notConfigured');
  assert.equal(calls.length, 0);
});

test('cancellation aborts the injected transport and does not publish success', async () => {
  const controller = new AbortController();
  const fetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    controller.abort(new Error('cancelled'));
  });
  await assert.rejects(fetchGeminiLimits(options, { fetch, env: {}, signal: controller.signal }));
});

test('Gemini cookie save validates the submitted credential before selecting the provider', async () => {
  const { createCredentialCommands } = require('../../src/electron/limits/credentialCommands');
  const { accountFieldProjection, accountStatusProjection } = require('../../src/electron/limits/accountSettings');
  let settings = { limitProviders: 'codex', geminiCookie: 'SID=stored' };
  let body = signedOut;
  const commands = createCredentialCommands({
    getSettings: () => settings,
    env: { TOKEN_MONITOR_GEMINI_COOKIE: 'SID=env' },
    applySettingsPatch: async (patch) => { settings = { ...settings, ...patch }; return settings; },
    probeDeps: () => ({ fetch: async (_url, init) => {
      assert.equal(init.headers.Cookie, 'SID=submitted');
      return response(body);
    } })
  });
  const mistyped = await commands.saveCredential('gemini', { geminiCookie: 'SID=submitted', geminiAccountIndex: '10' });
  assert.equal(mistyped.saved, false);
  assert.equal(mistyped.status, 'invalidFormat');
  const rejected = await commands.saveCredential('gemini', { geminiCookie: 'SID=submitted' });
  assert.equal(rejected.saved, false);
  assert.equal(rejected.verdict, 'invalid');
  assert.equal(settings.geminiCookie, 'SID=stored');
  body = legacyUsage;
  const accepted = await commands.saveCredential('gemini', { geminiCookie: 'SID=submitted' });
  assert.equal(accepted.saved, true);
  assert.ok(settings.limitProviders.split(',').includes('gemini'));
  assert.equal(settings.geminiCookie, 'SID=submitted');
  assert.notEqual(accountFieldProjection(settings, {}).geminiCookie, settings.geminiCookie);
  assert.equal(accountStatusProjection(settings, {}, {}).geminiCookieConfigured, true);
});
