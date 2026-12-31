"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  limitProviderCompactWindows,
  limitProviderHomeWindow,
  limitProviderStatusLabel,
} = require("../../src/electron/renderer/limits/providerPresentation");
const {
  compactWindowRank,
  homeLimitAccountsForProviders,
} = require("../../src/electron/renderer/homeOverview");

const windows = [
  {
    kind: "billing",
    limitId: "deeprelay-monthly-input",
    label: "Monthly Input",
    remainingPercent: 80,
    showMeter: true,
  },
  {
    kind: "billing",
    limitId: "deeprelay-monthly-output",
    label: "Monthly Output",
    remainingPercent: 96,
    showMeter: true,
  },
  {
    kind: "weekly",
    limitId: "deeprelay-weekly-input",
    label: "Weekly Input",
    remainingPercent: 80.8,
    showMeter: true,
  },
  {
    kind: "weekly",
    limitId: "deeprelay-weekly-output",
    label: "Weekly Output",
    remainingPercent: 92,
    showMeter: true,
  },
];

test("DeepRelay presents API-key setup status copy", () => {
  assert.deepEqual(
    limitProviderStatusLabel({
      provider: "deeprelay",
      status: "notConfigured",
    }),
    { label: "Add API key", tone: "setup" },
  );
  assert.deepEqual(
    limitProviderStatusLabel({ provider: "deeprelay", status: "unauthorized" }),
    { label: "Update API key", tone: "setup" },
  );
});

test("DeepRelay homeWindow mirrors unlimited allowances into a Home value without replacing window identity", () => {
  const unlimited = {
    kind: "billing",
    limitId: "deeprelay-monthly-input",
    label: "Monthly Input",
    detail: "Unlimited",
    used: 12,
    resetDescription: "Unlimited",
    showMeter: false,
    remainingPercent: null,
  };
  const [kept, finite] = limitProviderCompactWindows("deeprelay", [
    unlimited,
    windows[1],
  ]);
  // Selection keeps the original objects so the Notch compact pick still
  // recognizes an unlimited window by identity.
  assert.equal(kept, unlimited);
  assert.equal(finite, windows[1]);
  const mapped = limitProviderHomeWindow("deeprelay", unlimited, {});
  assert.equal(mapped.value, "Unlimited · 12 used");
  assert.equal(mapped.resetDescription, "");
  assert.equal(mapped.detail, "Unlimited");
  assert.equal(mapped.used, 12);
  assert.equal(mapped.showMeter, false);
  assert.equal(mapped.remainingPercent, null);
  assert.equal(
    limitProviderHomeWindow("deeprelay", { ...unlimited, used: 0 }, {}).value,
    "Unlimited · 0 used",
  );
  assert.equal(
    limitProviderHomeWindow("deeprelay", windows[0], {}),
    windows[0],
  );
});

test("DeepRelay keeps its fixed window order on Home, including unlimited rows", () => {
  assert.equal(
    compactWindowRank("deeprelay", windows[2]),
    compactWindowRank("deeprelay", windows[0]),
  );
  const [account] = homeLimitAccountsForProviders({
    providers: [
      { provider: "deeprelay", status: "ok", accountKey: "key", windows },
    ],
    providerOptions: [{ id: "deeprelay", label: "DeepRelay" }],
    enabledProviderIds: ["deeprelay"],
    limit: 5,
  });
  assert.deepEqual(
    account.windows.map((w) => w.label),
    ["Monthly Input", "Monthly Output", "Weekly Input", "Weekly Output"],
  );
  assert.equal(account.windows.length, 4);

  const [unlimited] = homeLimitAccountsForProviders({
    providers: [
      {
        provider: "deeprelay",
        status: "ok",
        accountKey: "key",
        windows: limitProviderCompactWindows("deeprelay", [
          {
            kind: "billing",
            limitId: "deeprelay-monthly-input",
            label: "Monthly Input",
            detail: "Unlimited",
            used: 5,
            showMeter: false,
            remainingPercent: null,
          },
        ]).map((window) => limitProviderHomeWindow("deeprelay", window, {})),
      },
    ],
    providerOptions: [{ id: "deeprelay", label: "DeepRelay" }],
    enabledProviderIds: ["deeprelay"],
    limit: 5,
  });
  assert.equal(unlimited.windows.length, 1);
  assert.equal(unlimited.windows[0].value, "Unlimited · 5 used");
  assert.equal(unlimited.windows[0].remainingPercent, null);
});
