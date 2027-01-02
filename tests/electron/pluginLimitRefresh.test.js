"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {
  limitRefreshOutcome,
} = require("../../src/electron/deviceRuntimeCoordinator");

const root = path.join(__dirname, "../..");
const main = fs.readFileSync(path.join(root, "src/electron/main.js"), "utf8");
const app = fs.readFileSync(
  path.join(root, "src/electron/renderer/app.js"),
  "utf8",
);
const dock = fs.readFileSync(
  path.join(root, "src/electron/renderer/edgeDock/dock.js"),
  "utf8",
);
const pluginId = "plugin:sample:quota";
const plain = (value) => JSON.parse(JSON.stringify(value));
const isPluginLimitModuleId = (value) =>
  /^plugin:[a-z0-9][a-z0-9-]{1,39}:[a-z][a-z0-9-]{0,31}$/.test(
    String(value || ""),
  );

const providerSource = main.slice(
  main.indexOf("async function refreshLimitProvider("),
  main.indexOf("\n// The limits probes running right now"),
);

function providerContext({
  pluginRuntime = null,
  deviceRuntimeHandle = null,
  now = null,
  setTimer = null,
} = {}) {
  const calls = { runtime: [], demand: [] };
  if (pluginRuntime && typeof pluginRuntime.demandLimits !== "function") {
    pluginRuntime.demandLimits = (active, owner) =>
      calls.demand.push([active, owner]);
  }
  const ctx = {
    pluginRuntime,
    deviceRuntimeHandle,
    isPluginLimitModuleId,
    parseLimitProviders: (value) =>
      String(value || "")
        .split(",")
        .filter(Boolean),
    limitAccountRefreshScope: (provider) => ({ provider }),
    limitRefreshOutcome,
    setTimeout: setTimer || setTimeout,
    ...(now ? { Date: { now, parse: Date.parse } } : {}),
    runLimitInvalidation: async (runtime, scope) => {
      calls.runtime.push(scope);
      return { superseded: false };
    },
  };
  vm.runInNewContext(
    `${providerSource}\nthis.refresh = refreshLimitProvider;`,
    ctx,
  );
  return { ctx, calls };
}

test("row refresh for a plugin module id runs the plugin runtime probe", async () => {
  const probeCalls = [];
  const { ctx, calls } = providerContext({
    pluginRuntime: {
      refreshLimits: async (provider) => {
        probeCalls.push(provider);
        return { superseded: false };
      },
    },
  });
  assert.deepEqual(
    plain(await ctx.refresh(pluginId, { accountKey: "account" })),
    {
      ok: true,
    },
  );
  assert.deepEqual(probeCalls, [pluginId]);
  assert.equal(calls.demand.length, 2);
  assert.deepEqual(calls.demand.map((entry) => entry[0]), [true, false]);
  assert.equal(calls.demand[0][1], calls.demand[1][1]);
  assert.match(calls.demand[0][1], /^manual\.row-refresh:plugin:sample:quota:/);
});

test("plugin row refresh reports unavailable, cooldown and failure outcomes", async () => {
  let returnValue = { superseded: true, reason: "disabled" };
  const { ctx } = providerContext({
    pluginRuntime: { refreshLimits: async () => returnValue },
  });
  assert.deepEqual(plain(await ctx.refresh(pluginId)), {
    ok: false,
    reason: "unavailable",
  });
  returnValue = { deferred: true, retryAt: "2027-01-02T00:00:00.000Z" };
  assert.deepEqual(plain(await ctx.refresh(pluginId)), {
    ok: false,
    reason: "cooldown",
    retryAt: "2027-01-02T00:00:00.000Z",
  });
  returnValue = { superseded: true, reason: "runtime stopped" };
  assert.deepEqual(plain(await ctx.refresh(pluginId)), {
    ok: false,
    reason: "unavailable",
  });
  returnValue = { error: new Error("probe failed") };
  assert.deepEqual(plain(await ctx.refresh(pluginId)), {
    ok: false,
    reason: "failed",
    error: "probe failed",
  });
  const missing = providerContext({ pluginRuntime: null });
  assert.equal((await missing.ctx.refresh(pluginId)).reason, "unavailable");
  const rejected = providerContext({
    pluginRuntime: {
      refreshLimits: async () => {
        throw Error("boom");
      },
    },
  });
  assert.deepEqual(plain(await rejected.ctx.refresh(pluginId)), {
    ok: false,
    reason: "failed",
    error: "boom",
  });
});

test("built-in row refresh still runs through the limits runtime invalidation", async () => {
  const { ctx, calls } = providerContext({ deviceRuntimeHandle: {} });
  assert.deepEqual(plain(await ctx.refresh("codex", null)), { ok: true });
  assert.deepEqual(plain(calls.runtime), [{ provider: "codex" }]);
  const noRuntime = providerContext();
  assert.equal((await noRuntime.ctx.refresh("codex")).reason, "unavailable");
});

test("temporary plugin refresh holds its demand until the retry attempt finishes", async () => {
  let clock = 1_000;
  let scheduled = null;
  const seen = [];
  let state = {
    provider: pluginId,
    retryAt: new Date(2_000).toISOString(),
    active: false,
    pending: 0,
    lastAttemptAt: "t0",
  };
  const pluginRuntime = {
    refreshLimits: async () => ({ superseded: false }),
    limitDiagnostics: () => ({ providers: [state] }),
    demandLimits: (active, owner) => seen.push([active, owner]),
  };
  const { ctx } = providerContext({
    pluginRuntime,
    now: () => clock,
    setTimer: (fn, ms) => {
      scheduled = { at: clock + ms, fn, unref() {} };
      return scheduled;
    },
  });
  assert.deepEqual(plain(await ctx.refresh(pluginId)), { ok: true });
  assert.deepEqual(seen.map((entry) => entry[0]), [true], "lease stays held for the cooldown");
  assert.equal(scheduled.at, 2_025);

  // First check fires at the retry time while the retry probe is active.
  clock = scheduled.at;
  state = { ...state, retryAt: null, active: true, pending: 1 };
  const retryCheck = scheduled.fn;
  scheduled = null;
  retryCheck();
  assert.deepEqual(seen.map((entry) => entry[0]), [true], "lease remains while the retry runs");
  assert.equal(scheduled.at, clock + 200);

  // The retry finished; the next check releases the lease.
  clock = scheduled.at;
  state = { ...state, active: false, pending: 0, lastAttemptAt: "t1" };
  const finishedCheck = scheduled.fn;
  scheduled = null;
  finishedCheck();
  assert.deepEqual(seen.map((entry) => entry[0]), [true, false]);
  assert.equal(seen[0][1], seen[1][1]);
  assert.equal(scheduled, null);
});

function availabilitySource(source) {
  const start = source.indexOf("accountRefresh: {");
  const probes = source.indexOf("probes:", start);
  assert.ok(start >= 0 && probes > start, "accountRefresh block exists");
  return (
    source
      .slice(start, probes)
      .replace(/,\s*$/, "")
      .replace(/^accountRefresh:\s*\{/, "const accountRefresh = {") + "\n};"
  );
}

test("main Limits row refresh is offered for plugin module rows", () => {
  const ctx = vm.createContext({
    LIMIT_PROVIDER_IDS: ["codex"],
    window: {
      TokenMonitorLimitProviders: { isPluginLimitModuleId },
      tokenMonitor: { limits: { refresh() {} } },
    },
  });
  vm.runInContext(
    `${availabilitySource(app)}\nthis.available = accountRefresh.available;`,
    ctx,
  );
  assert.equal(ctx.available({ provider: "codex" }), true);
  assert.equal(ctx.available({ provider: pluginId }), true);
  assert.equal(ctx.available({ provider: "unknown" }), false);
  vm.runInContext("window.tokenMonitor = {};", ctx);
  assert.equal(ctx.available({ provider: pluginId }), false);
  assert.equal(ctx.available({ provider: "codex" }), false);
});

test("Edge Dock row refresh is offered for plugin module rows", () => {
  const ctx = vm.createContext({
    LIMIT_PROVIDER_IDS: ["codex"],
    isPluginProvider: (value) => isPluginLimitModuleId(value),
    bridge: { refreshLimitAccount() {} },
  });
  vm.runInContext(
    `${availabilitySource(dock)}\nthis.available = accountRefresh.available;`,
    ctx,
  );
  assert.equal(ctx.available({ provider: "codex" }), true);
  assert.equal(ctx.available({ provider: pluginId }), true);
  assert.equal(ctx.available({ provider: "unknown" }), false);
  vm.runInContext("bridge = {};", ctx);
  assert.equal(ctx.available({ provider: pluginId }), false);
});
