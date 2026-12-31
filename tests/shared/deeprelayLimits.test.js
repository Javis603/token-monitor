"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { hashKey } = require("../../src/shared/hashKey");
const {
  DEEPRELAY_SUBSCRIPTION_URL,
  deeprelayApiKey,
  fetchDeeprelayLimits,
  normalizeDeeprelayApiKey,
} = require("../../src/shared/providers/deeprelay/limits");
const {
  windowRank,
} = require("../../src/shared/providers/deeprelay/corePolicy");
const { limitWindowText } = require("../../src/shared/limits/windowText");

const key = "deeprelay_live_fixture";
const now = () => Date.parse("2026-11-02T00:00:00Z");

// Synthetic contract fixture from the published OpenAPI shape; not a captured
// or independently verified account response.
const validBody = () => ({
  subscribed: true,
  status: "active",
  current_period_end: "2026-12-01T00:00:00Z",
  plan: { key: "plus", name: "Plus" },
  quota: {
    input_tokens_monthly: 500_000_000,
    output_tokens_monthly: 50_000_000,
    weekly_input_tokens: 125_000_000,
    weekly_output_tokens: 12_500_000,
  },
  usage: {
    weighted_input_tokens: 100_000_000,
    weighted_output_tokens: 2_000_000,
    weekly_weighted_input_tokens: 24_000_000,
    weekly_weighted_output_tokens: 1_000_000,
    week_start: "2026-10-29T10:14:00Z",
    week_resets_at: "2026-11-05T10:14:00Z",
    period_end: "2026-11-30T00:00:00Z",
  },
});

function responder(body, status = 200, deps = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      env: {},
      now,
      fetch: async (url, init) => {
        calls.push({ url, init });
        assert.equal(url, DEEPRELAY_SUBSCRIPTION_URL);
        assert.equal(init.method, "GET");
        assert.equal(init.headers.Authorization, `Bearer ${key}`);
        assert.equal(init.headers.Accept, "application/json");
        assert.equal(init.headers.Cookie, undefined);
        assert.equal(init.credentials, "omit");
        assert.equal(init.redirect, "error");
        assert.ok(init.signal);
        if (body instanceof Error) throw body;
        return typeof body === "string"
          ? new Response(body, { status })
          : Response.json(body, { status });
      },
      ...deps,
    },
  };
}

const get = (body, status = 200, deps = {}) => {
  const r = responder(body, status, deps);
  return fetchDeeprelayLimits({ deeprelayApiKey: key }, r.deps);
};

test("DeepRelay reads four weighted token windows in fixed order, scoped to the key", async () => {
  const requests = [];
  const fetchByKey = async (_url, init) => {
    requests.push(init.headers.Authorization);
    return Response.json(validBody());
  };
  const otherKey = "deeprelay_live_other";
  const a = await fetchDeeprelayLimits(
    { deeprelayApiKey: key },
    { env: {}, now, fetch: fetchByKey },
  );
  const b = await fetchDeeprelayLimits(
    { deeprelayApiKey: otherKey },
    { env: {}, now, fetch: fetchByKey },
  );
  assert.deepEqual(requests, [`Bearer ${key}`, `Bearer ${otherKey}`]);
  assert.equal(a.status, "ok");
  assert.equal(b.status, "ok");
  assert.equal(a.source, "api");
  assert.equal(a.accountKey, hashKey("deeprelay", key));
  assert.equal(b.accountKey, hashKey("deeprelay", otherKey));
  assert.notEqual(a.accountKey, b.accountKey);
  assert.equal(a.planLabel, "Plus");
  assert.equal(a.updatedAt, "2026-11-02T00:00:00.000Z");
  const expectedWindows = [
    [
      "billing",
      "deeprelay-monthly-input",
      "Monthly Input",
      null,
      100_000_000,
      500_000_000,
      400_000_000,
      20,
      80,
      true,
      "2026-12-01T00:00:00.000Z",
    ],
    [
      "billing",
      "deeprelay-monthly-output",
      "Monthly Output",
      null,
      2_000_000,
      50_000_000,
      48_000_000,
      4,
      96,
      true,
      "2026-12-01T00:00:00.000Z",
    ],
    [
      "weekly",
      "deeprelay-weekly-input",
      "Weekly Input",
      null,
      24_000_000,
      125_000_000,
      101_000_000,
      19.2,
      80.8,
      true,
      "2026-11-05T10:14:00.000Z",
    ],
    [
      "weekly",
      "deeprelay-weekly-output",
      "Weekly Output",
      null,
      1_000_000,
      12_500_000,
      11_500_000,
      8,
      92,
      true,
      "2026-11-05T10:14:00.000Z",
    ],
  ];
  const columns = (windows) =>
    windows.map((w) => [
      w.kind,
      w.limitId,
      w.label,
      w.metric || null,
      w.used,
      w.limit,
      w.remaining,
      w.usedPercent,
      w.remainingPercent,
      w.showMeter,
      w.resetsAt,
    ]);
  assert.deepEqual(columns(a.windows), expectedWindows);
  assert.deepEqual(columns(b.windows), expectedWindows);
});

test("DeepRelay includes the metered-usage backstop and web-search allowance when reported", async () => {
  const body = validBody();
  body.quota.max_usage_micro_cents = 50_000_000_000;
  body.quota.searches_monthly = 500;
  body.usage.cost_micro_cents = 5_000_000_000;
  body.usage.searches = 12;
  const row = await get(body);
  assert.equal(row.status, "ok");
  assert.deepEqual(
    row.windows.slice(4).map((w) => ({
      kind: w.kind,
      metric: w.metric || null,
      limitId: w.limitId,
      label: w.label,
      used: w.used,
      limit: w.limit,
      remaining: w.remaining,
      currency: w.currency || null,
      resetsAt: w.resetsAt,
      usedPercent: w.usedPercent,
      remainingPercent: w.remainingPercent,
    })),
    [
      {
        kind: "billing",
        metric: "spend",
        limitId: "deeprelay-usage-backstop",
        label: "Usage backstop",
        used: 50,
        limit: 500,
        remaining: 450,
        currency: "USD",
        resetsAt: "2026-12-01T00:00:00.000Z",
        usedPercent: 10,
        remainingPercent: 90,
      },
      {
        kind: "billing",
        metric: null,
        limitId: "deeprelay-web-searches",
        label: "Web searches",
        used: 12,
        limit: 500,
        remaining: 488,
        currency: null,
        resetsAt: "2026-12-01T00:00:00.000Z",
        usedPercent: 2.4,
        remainingPercent: 97.6,
      },
    ],
  );
  assert.equal(
    limitWindowText({ provider: "deeprelay" }, row.windows[4], {}).value,
    "$50.00 / $500.00",
  );
  assert.equal(
    limitWindowText({ provider: "deeprelay" }, row.windows[5], {
      formatCompact: (value) => `${value}`,
    }).detail,
    "488 / 500",
  );

  // A zero cap means no backstop / no search allowance, so neither row appears.
  const disabled = validBody();
  disabled.quota.max_usage_micro_cents = 0;
  disabled.quota.searches_monthly = 0;
  disabled.usage.cost_micro_cents = 5_000_000_000;
  disabled.usage.searches = 1;
  assert.equal((await get(disabled)).windows.length, 4);
});

test("DeepRelay over-cap counted detail uses reported usage in used mode", async () => {
  const body = validBody();
  body.usage.weekly_weighted_input_tokens = 150_000_000;
  const row = await get(body);
  const window = row.windows[2];
  assert.equal(window.used, 150_000_000);
  assert.equal(window.remaining, 0);
  assert.equal(
    limitWindowText({ provider: "deeprelay" }, window, {
      showLimitUsed: true,
      formatCompact: (value) => `${value}`,
    }).detail,
    "150000000 / 125000000",
  );
  assert.equal(
    limitWindowText({ provider: "deeprelay" }, window, {
      formatCompact: (value) => `${value}`,
    }).detail,
    "0 / 125000000",
  );
});

test("DeepRelay api key resolution accepts header forms and env fallbacks", async () => {
  assert.equal(
    normalizeDeeprelayApiKey(" Authorization: Bearer deeprelay_live_x "),
    "deeprelay_live_x",
  );
  assert.equal(
    normalizeDeeprelayApiKey('"Bearer deeprelay_live_y"'),
    "deeprelay_live_y",
  );
  assert.equal(
    normalizeDeeprelayApiKey("deeprelay_live_z"),
    "deeprelay_live_z",
  );
  assert.equal(
    deeprelayApiKey({ DEEPRELAY_API_KEY: "Bearer deeprelay_live_env" }, ""),
    "deeprelay_live_env",
  );
  assert.equal(
    deeprelayApiKey(
      {
        TOKEN_MONITOR_DEEPRELAY_API_KEY: "deeprelay_live_tm",
        DEEPRELAY_API_KEY: "other",
      },
      "",
    ),
    "deeprelay_live_tm",
  );
  assert.equal(
    deeprelayApiKey(
      { TOKEN_MONITOR_DEEPRELAY_API_KEY: "deeprelay_live_tm" },
      " explicit ",
    ),
    "explicit",
  );

  const seen = [];
  const result = await fetchDeeprelayLimits(
    {},
    {
      env: { DEEPRELAY_API_KEY: "Bearer deeprelay_live_env" },
      now,
      fetch: async (_url, init) => {
        seen.push(init.headers.Authorization);
        return Response.json(validBody());
      },
    },
  );
  assert.equal(result.status, "ok");
  assert.equal(result.accountKey, hashKey("deeprelay", "deeprelay_live_env"));
  assert.deepEqual(seen, ["Bearer deeprelay_live_env"]);
});

test("DeepRelay missing key makes no request", async () => {
  let called = false;
  const row = await fetchDeeprelayLimits(
    {},
    {
      env: {},
      fetch: async () => {
        called = true;
      },
    },
  );
  assert.equal(row.status, "notConfigured");
  assert.equal(called, false);
  assert.equal(row.accountKey, "");
});

test("DeepRelay unsubscribed is an ok row with no windows and no Base plan label", async () => {
  const body = {
    subscribed: false,
    status: "none",
    plan: { key: "flat", name: "Base" },
    quota: {
      input_tokens_monthly: 1000,
      output_tokens_monthly: 1000,
      weekly_input_tokens: 100,
      weekly_output_tokens: 100,
    },
  };
  for (const payload of [
    body,
    { ...body, usage: null },
    { ...body, usage: { weighted_input_tokens: 999 } },
  ]) {
    const row = await get(payload);
    assert.equal(row.status, "ok");
    assert.deepEqual(row.windows, []);
    assert.equal(row.planLabel, "");
    assert.equal(row.accountKey, hashKey("deeprelay", key));
  }
});

test("DeepRelay subscribed without readable usage is unavailable and never zero", async () => {
  const failures = [];
  for (const usage of [undefined, null, [], "none", 0, false]) {
    const body = validBody();
    if (usage === undefined) delete body.usage;
    else body.usage = usage;
    const row = await get(body, 200, {
      noteLimitFailure: (err) => failures.push(err),
    });
    assert.equal(row.status, "unavailable", JSON.stringify(usage));
    assert.deepEqual(row.windows, []);
  }
  assert.ok(failures.length >= 6);
  assert.ok(failures.every((error) => error.status === "unavailable"));
});

test("DeepRelay rejects missing, unreadable or wrong-type required figures", async () => {
  const quotaKeys = [
    "input_tokens_monthly",
    "output_tokens_monthly",
    "weekly_input_tokens",
    "weekly_output_tokens",
  ];
  const usageKeys = [
    "weighted_input_tokens",
    "weighted_output_tokens",
    "weekly_weighted_input_tokens",
    "weekly_weighted_output_tokens",
  ];
  const badValues = [
    undefined,
    null,
    true,
    {},
    [],
    "",
    "NaN",
    "Infinity",
    "  ",
  ];
  for (const [section, keys] of [
    ["quota", quotaKeys],
    ["usage", usageKeys],
  ]) {
    for (const field of keys) {
      for (const value of badValues) {
        const body = validBody();
        if (value === undefined) delete body[section][field];
        else body[section][field] = value;
        const row = await get(body);
        assert.equal(
          row.status,
          "unavailable",
          `${section}.${field}=${JSON.stringify(value)}`,
        );
        assert.deepEqual(row.windows, []);
      }
    }
  }
  for (const quota of [undefined, null, [], "bad"]) {
    const body = validBody();
    if (quota === undefined) delete body.quota;
    else body.quota = quota;
    assert.equal((await get(body)).status, "unavailable");
  }
});

test("DeepRelay accepts snake_case aliases, numeric strings and camelCase", async () => {
  const snake = validBody();
  snake.quota.input_tokens_monthly = "500";
  snake.quota.output_tokens_monthly = " 50 ";
  snake.quota.weekly_input_tokens = "125";
  snake.quota.weekly_output_tokens = "12.5";
  snake.usage.weighted_input_tokens = "100";
  snake.usage.weighted_output_tokens = "2";
  snake.usage.weekly_weighted_input_tokens = "24";
  snake.usage.weekly_weighted_output_tokens = "1";
  const snakeRow = await get(snake);
  assert.deepEqual(
    snakeRow.windows.map((w) => [w.used, w.limit, w.remaining]),
    [
      [100, 500, 400],
      [2, 50, 48],
      [24, 125, 101],
      [1, 12.5, 11.5],
    ],
  );

  const camel = {
    subscribed: true,
    status: "active",
    currentPeriodEnd: "2026-12-02T00:00:00Z",
    plan: { key: "plus", name: "Plus" },
    quota: {
      inputTokensMonthly: 500,
      outputTokensMonthly: 50,
      weeklyInputTokens: 125,
      weeklyOutputTokens: 12.5,
    },
    usage: {
      weightedInputTokens: 100,
      weightedOutputTokens: 2,
      weeklyWeightedInputTokens: 24,
      weeklyWeightedOutputTokens: 1,
      weekResetsAt: "2026-11-06T10:14:00Z",
    },
  };
  const camelRow = await get(camel);
  assert.equal(camelRow.status, "ok");
  assert.deepEqual(
    camelRow.windows.map((w) => w.limitId),
    [
      "deeprelay-monthly-input",
      "deeprelay-monthly-output",
      "deeprelay-weekly-input",
      "deeprelay-weekly-output",
    ],
  );
  assert.equal(camelRow.windows[0].resetsAt, "2026-12-02T00:00:00.000Z");
  assert.equal(camelRow.windows[2].resetsAt, "2026-11-06T10:14:00.000Z");
});

test("DeepRelay clamps negative and over-large numbers and falls back to usage.period_end", async () => {
  const body = validBody();
  delete body.current_period_end;
  body.usage.period_end = "2026-11-30T12:00:00Z";
  body.quota.input_tokens_monthly = "1e30";
  body.usage.weighted_input_tokens = -50;
  body.quota.output_tokens_monthly = 50;
  body.usage.weighted_output_tokens = "1e30";
  const row = await get(body);
  assert.equal(row.status, "ok");
  assert.equal(row.windows[0].limit, Number.MAX_SAFE_INTEGER);
  assert.equal(row.windows[0].used, 0);
  assert.equal(row.windows[0].remaining, Number.MAX_SAFE_INTEGER);
  assert.equal(row.windows[1].used, Number.MAX_SAFE_INTEGER);
  assert.equal(row.windows[1].remaining, 0);
  assert.equal(row.windows[2].remainingPercent, 80.8);
  assert.equal(row.windows[0].resetsAt, "2026-11-30T12:00:00.000Z");
  assert.equal(row.windows[2].resetsAt, "2026-11-05T10:14:00.000Z");
});

test("DeepRelay zero or negative quota is unlimited, not exhausted", async () => {
  const body = validBody();
  body.quota.input_tokens_monthly = 0;
  body.quota.output_tokens_monthly = -1;
  body.quota.weekly_output_tokens = "0";
  body.usage.weighted_input_tokens = 500;
  body.usage.weighted_output_tokens = 2;
  body.usage.weekly_weighted_output_tokens = 1;
  const row = await get(body);
  assert.equal(row.status, "ok");
  for (const [index, info] of [
    [0, "deeprelay-monthly-input"],
    [1, "deeprelay-monthly-output"],
    [3, "deeprelay-weekly-output"],
  ]) {
    const w = row.windows[index];
    assert.equal(w.limitId, info);
    assert.equal(w.detail, "Unlimited");
    assert.equal(w.showMeter, false);
    assert.equal(w.limit, null);
    assert.equal(w.remaining, null);
    assert.equal(w.remainingPercent, null);
  }
  assert.equal(row.windows[0].used, 500);
  assert.equal(row.windows[2].limit, 125_000_000);
  assert.equal(row.windows[2].showMeter, true);
  // Unlimited windows still show their reported usage beside the translated
  // Unlimited/reset display; finite windows keep absolute token counts.
  const compact = (value) => `${value}`;
  assert.equal(
    limitWindowText({ provider: "deeprelay" }, row.windows[0], {
      formatCompact: compact,
    }).detail,
    "500 used",
  );
  assert.equal(
    limitWindowText({ provider: "deeprelay" }, row.windows[0], {
      showLimitUsed: true,
      formatCompact: compact,
    }).detail,
    "500 used",
  );
  const text = limitWindowText({ provider: "deeprelay" }, row.windows[2], {
    formatCompact: compact,
  });
  assert.deepEqual(text, {
    value: null,
    detail: "101000000 / 125000000",
    percentLeads: false,
  });
  const usedText = limitWindowText({ provider: "deeprelay" }, row.windows[2], {
    showLimitUsed: true,
    formatCompact: compact,
  });
  assert.equal(usedText.detail, "24000000 / 125000000");
});

test("DeepRelay windowRank keeps all allowances in fixed order", () => {
  const windows = [
    { kind: "billing", limitId: "deeprelay-web-searches" },
    { kind: "weekly", limitId: "deeprelay-weekly-input" },
    { kind: "billing", limitId: "deeprelay-monthly-output" },
    { kind: "billing", limitId: "deeprelay-usage-backstop" },
    { kind: "weekly", limitId: "deeprelay-weekly-output" },
    { kind: "billing", limitId: "deeprelay-monthly-input" },
  ];
  assert.deepEqual(
    windows
      .slice()
      .sort((a, b) => windowRank(a) - windowRank(b))
      .map((w) => w.limitId),
    [
      "deeprelay-monthly-input",
      "deeprelay-monthly-output",
      "deeprelay-weekly-input",
      "deeprelay-weekly-output",
      "deeprelay-usage-backstop",
      "deeprelay-web-searches",
    ],
  );
  assert.equal(windowRank({ kind: "billing" }), 0);
  assert.equal(windowRank({ kind: "weekly" }), 2);
  assert.equal(windowRank({ kind: "daily" }), 4);
});

test("DeepRelay rejects non-subscription bodies and API error envelopes", async () => {
  for (const body of [
    null,
    [],
    "text",
    42,
    {},
    { subscribed: "true" },
    { subscribed: 1 },
    { error: { type: "unauthorized", message: "bad key" } },
    { error: { type: "unknown" }, subscribed: true },
  ]) {
    const result = await get(body);
    assert.equal(result.status, "unavailable", JSON.stringify(body));
    assert.deepEqual(result.windows, []);
  }
});

test("DeepRelay maps HTTP, non-JSON, network and timeout failures without exposing the key", async () => {
  for (const [code, status] of [
    [401, "unauthorized"],
    [403, "unauthorized"],
    [429, "sourceRateLimited"],
    [404, "unavailable"],
    [500, "unavailable"],
  ]) {
    const failures = [];
    const result = await get({ error: "nope" }, code, {
      noteLimitFailure: (error) => failures.push(error),
    });
    assert.equal(result.status, status, String(code));
    assert.equal(failures.length, 1);
    assert.equal(failures[0].httpStatus, code);
    assert.equal(failures[0].status, status);
    assert.ok(!JSON.stringify(result).includes(key));
  }
  for (const failure of [
    new SyntaxError("truncated"),
    new Error(`network ${key}`),
  ]) {
    const result = await get("not json", 200, { noteLimitFailure: () => {} });
    assert.equal(result.status, "unavailable");
    assert.ok(!JSON.stringify(result).includes(key));
    const network = await fetchDeeprelayLimits(
      { deeprelayApiKey: key },
      {
        env: {},
        now,
        noteLimitFailure: () => {},
        fetch: async () => {
          throw failure;
        },
      },
    );
    assert.equal(network.status, "unavailable");
    assert.ok(!JSON.stringify(network).includes(key));
  }
  const timedOut = await fetchDeeprelayLimits(
    { deeprelayApiKey: key },
    {
      env: {},
      now,
      fetchTimeoutMs: 5,
      noteLimitFailure: () => {},
      fetch: (_url, { signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        ),
    },
  );
  assert.equal(timedOut.status, "unavailable");
});

test("DeepRelay retains the last good reading when usage becomes unreadable", async (t) => {
  const { createLimitsRuntime } = require("../../src/shared/limits/runtime");
  let clock = Date.parse("2026-11-01T00:00:00Z");
  let body;
  const current = () => clock;
  const runtime = createLimitsRuntime(
    { limitProviders: ["deeprelay"] },
    {
      autoStart: false,
      now: current,
      probeProvider: async () => [await get(body, 200, { now: current })],
    },
  );
  t.after(() => runtime.stop());
  async function refresh(payload) {
    body = payload;
    clock += 60_000;
    await runtime.refresh({ provider: "deeprelay" }, "credential-edit");
    return runtime.getSnapshot().providers[0];
  }
  const initial = await refresh(validBody());
  assert.equal(initial.status, "ok");
  assert.equal(initial.windows.length, 4);
  // The fixture omits the optional backstop and search fields, so the four
  // required token windows remain the whole reading.

  const missingUsage = validBody();
  missingUsage.usage.weighted_output_tokens = null;
  const unavailable = await refresh(missingUsage);
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.updatedAt, initial.updatedAt);
  assert.deepEqual(unavailable.windows, initial.windows);

  const cancelled = await refresh({
    subscribed: false,
    plan: { key: "flat", name: "Base" },
    quota: {
      input_tokens_monthly: 1000,
      output_tokens_monthly: 1000,
      weekly_input_tokens: 100,
      weekly_output_tokens: 100,
    },
  });
  assert.equal(cancelled.status, "ok");
  assert.deepEqual(cancelled.windows, []);
  assert.equal(cancelled.planLabel, "");
});
