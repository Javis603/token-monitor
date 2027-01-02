"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const usageItems = require("../../src/shared/limits/usageItems");
const { historyRowKey } = require("../../src/electron/limits/historyIdentity");
const {
  createLimitsHistoryStore,
} = require("../../src/electron/limits/historyStore");
const { normalizeReading } = require("../../src/electron/plugins/limits");
const {
  historyReadings,
} = require("../../src/electron/renderer/limits/historyModel");
const balanceDisplay = require("../../src/shared/limits/balanceDisplay");

const main = fs.readFileSync(
  path.join(__dirname, "../../src/electron/main.js"),
  "utf8",
);
const dock = fs.readFileSync(
  path.join(__dirname, "../../src/electron/renderer/edgeDock/dock.js"),
  "utf8",
);
const payloadSource = main.slice(
  main.indexOf("async function limitsHistoryPayload("),
  main.indexOf("\nfunction getLimitsHistoryController("),
);

const now = Date.now();
const pluginId = "plugin:sample:credits";

const pluginRow = (remaining, at = now) => ({
  provider: pluginId,
  status: "ok",
  updatedAt: new Date(at).toISOString(),
  planLabel: "Plus",
  windows: [
    {
      kind: "billing",
      metric: "credits",
      label: "API credits",
      creditsDisplay: "percent",
      remaining,
      limit: 100,
      currency: "USD",
      resetsAt: new Date(at + 86400_000).toISOString(),
      windowMinutes: 1440,
    },
  ],
});
const moduleInfo = {
  id: pluginId,
  label: "Sample Credits",
  presentation: { color: { hex: "#0b7a6e" } },
};
const builtIn = {
  provider: "codex",
  accountKey: "codex-a",
  status: "ok",
  updatedAt: new Date(now).toISOString(),
  windows: [
    {
      kind: "weekly",
      label: "Weekly",
      usedPercent: 10,
      remainingPercent: 90,
      resetsAt: new Date(now + 86400_000).toISOString(),
    },
  ],
};

function context({
  stats = [builtIn],
  plugin = { modules: [moduleInfo], providers: [pluginRow(80)] },
  store,
  settings = {},
} = {}) {
  const ctx = {
    latestStats: { limits: { providers: stats } },
    statsPushSource: null,
    hubModeGeneration: 0,
    currentHubStatsIdentity: () => "local",
    electronPresentationStats: (value) => value,
    edgeDockHasCurrentManualStats: () => false,
    pluginRuntime: { limitsSnapshot: () => plugin },
    accountSlotService: undefined,
    applyAccountOrder: (records) => records,
    historyRowKey,
    getLimitsHistoryStore: () => store,
    limitsHistoryWindow: usageItems.limitsHistoryWindow,
    settings: { limitProviderHiddenItems: {}, ...settings },
    historyWindowHidden: usageItems.isLimitWindowHidden,
    historyMaskEmail: (value) => value,
    historyProviderCatalog: [{ id: "codex", label: "Codex" }],
    historyVendorColors: () => ({ default: "#999999" }),
    fontSettingsApi: require("../../src/shared/fontSettings"),
    trayMenuLocale: () => "en",
    windowsFontContext: (locale) => ({
      platform: "win32",
      locale,
      preferredLanguages: ["en"],
    }),
    crypto: require("node:crypto"),
    systemPreferences: {},
  };
  vm.runInNewContext(
    `${payloadSource}; this.read = limitsHistoryPayload;`,
    ctx,
  );
  return ctx;
}

function tempStore(t) {
  const os = require("node:os");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-history-"));
  const store = createLimitsHistoryStore(
    path.join(directory, "history.sqlite"),
  );
  t.after(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

test("plugin rows with distinct account keys keep separate history series", async (t) => {
  const store = tempStore(t);
  const rowA = { ...pluginRow(80), accountKey: "acct-a" };
  const rowB = { ...pluginRow(20), accountKey: "acct-b" };
  await store.record("plugin|desktop", { providers: [rowA] });
  await store.record("plugin|desktop", { providers: [rowB] });
  const a = await store.query("plugin|desktop", rowA);
  const b = await store.query("plugin|desktop", rowB);
  assert.equal(a.windows.length, 1);
  assert.equal(b.windows.length, 1);
  assert.equal(Math.round(a.windows[0].points.at(-1).value), 20);
  assert.equal(Math.round(b.windows[0].points.at(-1).value), 80);
});

test("plugin quota rows read the native history payload with module label and color", async (t) => {
  const store = tempStore(t);
  await store.record("local", { providers: [builtIn] });
  await store.record("plugin|desktop", { providers: [pluginRow(80)] });
  const ctx = context({ store });
  const key = historyRowKey(pluginRow(80));
  const result = await ctx.read(key);
  assert.ok(result, "plugin row resolves a history payload");
  assert.equal(result.provider, pluginId);
  assert.equal(result.label, "Sample Credits");
  assert.equal(result.color, "#0b7a6e");
  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].window.metric, "credits");
  assert.equal(
    Math.round(result.windows[0].points.at(-1).value),
    20,
    "used-percentage history stream recorded for the plugin row",
  );
  // Built-in rows keep their own lookup and Hub identity scope.
  const builtInResult = await ctx.read(historyRowKey(builtIn));
  assert.equal(builtInResult.label, "Codex");
  // Plugin rows keep one desktop-local scope when the Hub source changes.
  ctx.currentHubStatsIdentity = () => "client|https://hub.example";
  const switched = await ctx.read(key);
  assert.equal(switched.provider, pluginId);
  assert.equal(switched.source, result.source);
  assert.equal(switched.windows.length, 1);
  assert.equal(
    Math.round(switched.windows[0].points.at(-1).value),
    20,
    "plugin history survives a Hub identity switch",
  );
  // Unknown keys still return null.
  assert.equal(await ctx.read('["missing"]'), null);
});

test("plugin credit presentation derives history percentages from remaining and limit", () => {
  const reading = (window) =>
    normalizeReading(
      {
        status: "ok",
        windows: [
          {
            kind: "billing",
            metric: "credits",
            label: "API credits",
            remaining: 80,
            limit: 100,
            currency: "USD",
            usedPercent: 95,
            remainingPercent: 5,
            ...window,
          },
        ],
      },
      "plugin:sample:credits",
    ).windows[0];
  const percent = reading({ creditsDisplay: "percent" });
  assert.ok(Math.abs(percent.usedPercent - 20) < 1e-9);
  assert.equal(percent.remainingPercent, 80);
  assert.equal(historyReadings(percent).primary.unit, "pp");
  assert.equal(Math.round(historyReadings(percent).primary.value), 20);
  const fallback = reading({
    creditsDisplay: "percent",
    remaining: 800,
  });
  assert.equal(fallback.usedPercent, null);
  assert.equal(fallback.showMeter, true, "balance display stays eligible for tray layouts");
  assert.equal(historyReadings(fallback).primary.unit, "USD");
  assert.equal(historyReadings(fallback).primary.value, 800);
  const balance = reading({ creditsDisplay: "balance" });
  assert.ok(Math.abs(balance.usedPercent - 20) < 1e-9);
  assert.equal(balance.showMeter, true);
  assert.equal(historyReadings(balance).primary.unit, "USD");
  assert.equal(historyReadings(balance).primary.value, 80);
  assert.equal(
    balanceDisplay.creditsMeterPercent({ provider: "plugin:sample:credits" }, balance),
    80,
    "custom percentage sources keep the derived allowance percentage",
  );
  assert.equal(
    balanceDisplay.creditsMeterPercent({ provider: "plugin:sample:credits" }, balance, { respectDisplay: true }),
    null,
    "the balance headline itself stays percentage-free",
  );
  const keyed = normalizeReading(
    { status: "ok", accountKey: " wylon:org-1 ", windows: [] },
    "plugin:sample:credits",
  );
  assert.equal(keyed.accountKey, "wylon:org-1");
});

test("split built-in and plugin scopes keep independent deduplication", async (t) => {
  const os = require("node:os");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-history-dedup-"));
  let changes = 0;
  const store = createLimitsHistoryStore(path.join(directory, "history.sqlite"), {
    onChange: () => {
      changes += 1;
    },
  });
  t.after(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await store.record("local", { providers: [builtIn] });
  await store.record("plugin|desktop", { providers: [pluginRow(80)] });
  changes = 0;
  await store.record("local", { providers: [builtIn] });
  await store.record("plugin|desktop", { providers: [pluginRow(80)] });
  assert.equal(changes, 0, "unchanged split-scope snapshots do not rewrite history");
});

test("plugin quota history updates when a newer plugin snapshot supersedes the pending read", async () => {
  let releaseQuery;
  const pendingStore = {
    query: (_scope, provider) =>
      new Promise((resolve) => {
        releaseQuery = () =>
          resolve({
            persistent: true,
            windows: [{ key: "k", window: provider.windows[0], points: [] }],
          });
      }),
  };
  const key = historyRowKey(pluginRow(80));
  // Superseded by a newer plugin quota snapshot: ask the card to refresh.
  const ctx = context({ store: pendingStore });
  const pending = ctx.read(key);
  ctx.pluginRuntime = {
    limitsSnapshot: () => ({
      modules: [moduleInfo],
      providers: [pluginRow(70)],
    }),
  };
  releaseQuery();
  assert.equal(
    await pending,
    undefined,
    "superseded plugin read asks the card to refresh",
  );
  // The plugin row disappeared from the snapshot: close the card.
  const ctx2 = context({ store: pendingStore });
  const pending2 = ctx2.read(key);
  ctx2.pluginRuntime = {
    limitsSnapshot: () => ({ modules: [moduleInfo], providers: [] }),
  };
  releaseQuery();
  assert.equal(await pending2, null, "removed plugin row closes the card");
});

test("Edge Dock history key accepts plugin module rows alongside built-ins", () => {
  const start = dock.indexOf("const isPluginProvider");
  const end = dock.indexOf(
    "\n  activeKey: () => inlineHistory?.data.key,",
    start,
  );
  assert.ok(start > 0 && end > start, "dockHistory key block exists");
  const source = dock.slice(start, end) + "\n  activeKey: () => null\n} : null;";
  const context = vm.createContext({
    LIMIT_PROVIDER_IDS: ["codex"],
    surface: "bubble",
    bridge: { readLimitHistory() {} },
    window: {
      TokenMonitorLimitProviders: {
        isPluginLimitModuleId: (value) =>
          /^plugin:[a-z0-9][a-z0-9-]{1,39}:[a-z][a-z0-9-]{0,31}$/.test(value),
      },
      TokenMonitorLimitsHistoryIdentity: {
        historyRowKey: (provider) => JSON.stringify([provider.provider]),
      },
    },
  });
  vm.runInContext(`${source}\nthis.keyOf = dockHistory.key;`, context);
  assert.equal(context.keyOf({ provider: "codex" }), '["codex"]');
  assert.equal(
    context.keyOf({ provider: pluginId }),
    JSON.stringify([pluginId]),
  );
  assert.equal(
    context.keyOf({ provider: "plugin:other:credits" }),
    '["plugin:other:credits"]',
  );
  assert.equal(context.keyOf({ provider: "unknown" }), null);
});
