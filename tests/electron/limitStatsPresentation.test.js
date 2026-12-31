'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  nextLimitPresentationExpiry,
  projectLimitProviderForDisplay,
  projectLimitStatsForDisplay
} = require('../../src/electron/limits/statsPresentation');
const { composeLocalSyncStats } = require('../../src/electron/syncDisplayStats');
const { createStatsPresentationCache } = require('../../src/electron/statsPublisher');
const { homeLimitAccountsForProviders } = require('../../src/electron/renderer/homeOverview');
const { collectLimitsOnce: collectLimitsOnceRaw } = require('../../src/shared/limits/collector');
const { aggregateLimits } = require('../../src/shared/limits/core');
const { cliDeviceKey } = require('../../src/shared/providers/antigravity/cliDeviceKey');
const { buildMacWidgetSnapshot } = require('../../src/shared/macWidgetSnapshot');
const { formatTrayText } = require('../../src/shared/trayText');
const { projectLimitPlanLabels } = require('../../src/shared/limits/core');

const projectRoot = path.join(__dirname, '..', '..');
const updatedAt = '2026-08-09T08:03:00.000Z';

// See tests/shared/limitCollector.opencode.test.js: the Go usage API needs no
// configuration, so it must be stubbed out or it reads the developer's own
// auth.json and probes opencode.ai.
const collectLimitsOnce = (options, deps = {}) => collectLimitsOnceRaw(options, {
  opencodeCollectGoApi: async () => ({ status: 'notConfigured', windows: [], identity: '' }),
  // Without this the ambient key adds a second account to every fixture here.
  opencodeReadGoApiKey: () => '',
  ...deps
});

function opencodeProvider({
  accountKey = 'shared-account',
  webAccountKey = '',
  accountKeyAliases = [],
  remainingPercent,
  source = 'local',
  windowSource = source,
  status = 'ok',
  providerUpdatedAt = updatedAt,
  balanceUsd = null
}) {
  return {
    provider: 'opencode',
    source,
    accountKey,
    webAccountKey,
    accountKeyAliases,
    status,
    updatedAt: providerUpdatedAt,
    windows: remainingPercent === null ? [] : [{
      kind: 'session',
      source: windowSource,
      usedPercent: 100 - remainingPercent
    }],
    balanceUsd
  };
}

function deviceWithProviders(deviceId, providers, extra = {}) {
  return {
    deviceId,
    updatedAt,
    limits: { updatedAt, providers },
    ...extra
  };
}

function statsWithDevices(devices) {
  const emptyPeriod = { totalTokens: 0, costUsd: 0, clients: {}, clientCosts: {}, models: {}, modelCosts: {} };
  return {
    updatedAt,
    staleAfterMs: 0,
    periods: {
      today: { ...emptyPeriod },
      month: { ...emptyPeriod },
      allTime: { ...emptyPeriod }
    },
    devices,
    limits: aggregateLimits(devices, 0, Date.parse(updatedAt))
  };
}

test('a manual Antigravity CLI plan follows the reporting row to another device', () => {
  const cli = { provider: 'antigravity', source: 'cli', status: 'ok', updatedAt,
    accountKey: 'cli-a', windows: [{ kind: 'weekly', usedPercent: 25 }] };
  const otherCli = { ...cli, accountKey: 'cli-b' };
  const oauth = { ...cli, source: 'oauth', accountKey: 'saved', accountLabel: 'Google AI Ultra' };
  const stats = statsWithDevices([deviceWithProviders('a', [cli, oauth]), deviceWithProviders('b', [otherCli])]);
  const options = { localDeviceId: 'b', syncActive: true, antigravityQuotaSource: 'auto',
    accountPresentation: { antigravity: { planLabels: { 'cli-a': 'Google AI Pro', saved: 'Ignore' } } } };
  const result = projectLimitStatsForDisplay(stats, options);
  const byKey = key => result.limits.providers.find(row => row.accountKey === key);
  assert.equal(byKey('cli-a').planLabel, 'Google AI Pro');
  assert.equal(byKey('cli-b').planLabel, '');
  assert.equal(byKey('saved').accountLabel, 'Google AI Ultra');
  assert.equal(result.devices[0].limits.providers[0].planLabel, 'Google AI Pro');
  assert.equal(cli.planLabel, undefined);
  options.accountPresentation.antigravity.planLabels['cli-a'] = '';
  assert.equal(projectLimitStatsForDisplay(result, options).limits.providers.find(row => row.accountKey === 'cli-a').planLabel, '');
});

test('Antigravity chooses the synced plan independently of the winning quota', () => {
  const cli = { provider: 'antigravity', source: 'cli', accountKey: 'a', accountEmail: 'a@example.com',
    status: 'ok', updatedAt, windows: [{ kind: 'weekly', usedPercent: 25 }] };
  const remote = { ...cli, source: 'oauth', accountLabel: 'Pro', updatedAt: '2026-08-09T08:02:59.000Z',
    windows: [{ kind: 'weekly', usedPercent: 75 }] };
  const labels = { a: 'Ultra', [cliDeviceKey('mac')]: 'Legacy' };
  const options = { localDeviceId: 'mac', syncActive: true, antigravityQuotaSource: 'cli',
    accountPresentation: { antigravity: { planLabels: labels } } };
  function read(other, reverse = false) {
    const devices = [deviceWithProviders('mac', [cli]), deviceWithProviders('pc', [other])];
    const stats = statsWithDevices(reverse ? devices.reverse() : devices);
    return projectLimitStatsForDisplay(stats, options).limits.providers.filter(row => row.accountKey === 'a');
  }
  for (const source of ['oauth', 'rpc']) {
    for (const reverse of [true, false]) {
      const rows = read({ ...remote, source }, reverse);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].source, 'cli');
      assert.equal(rows[0].windows[0].usedPercent, 25);
      assert.equal(rows[0].planLabel || rows[0].accountLabel, 'Pro');
    }
  }
  assert.equal(read({ ...remote, updatedAt: '2026-08-08T08:00:00.000Z' })[0].planLabel, 'Ultra');
  const newer = { ...remote, updatedAt: '2026-08-09T08:03:01.000Z', accountLabel: '' };
  assert.equal(read(newer)[0].planLabel, 'Ultra');
  assert.equal(read({ ...remote, accountKey: 'b', accountEmail: 'b@example.com' })[0].planLabel, 'Ultra');
  delete labels.a;
  assert.equal(read(newer)[0].planLabel, '');
  labels.a = '';
  assert.equal(read(newer)[0].planLabel, '');
  assert.equal(read(remote)[0].accountLabel, 'Pro');
});

test('a stale Antigravity quota winner yields to the saved plan without changing device data', () => {
  for (const source of ['oauth', 'rpc']) {
    const row = { provider: 'antigravity', source, accountKey: 'a', accountEmail: 'a@example.com',
      accountLabel: 'Pro', updatedAt: '2026-08-08T08:00:00.000Z', status: 'ok',
      windows: [{ kind: 'weekly', usedPercent: 25 }] };
    const stats = statsWithDevices([deviceWithProviders('pc', [row])]);
    const result = projectLimitPlanLabels(stats, { antigravity: { planLabels: { a: 'Ultra' } } });
    const [winner] = result.limits.providers;
    assert.equal(winner.stale, true);
    assert.equal(winner.planLabel || winner.accountLabel, 'Ultra');
    assert.equal(winner.windows[0].usedPercent, 25);
    assert.equal(result.devices[0].limits.providers[0], row);
  }
});

test('identified Antigravity CLI accounts never inherit the device or another account’s plan', () => {
  const cli = { provider: 'antigravity', source: 'cli', status: 'ok',
    accountKey: 'identified-account', accountEmail: 'fixture@example.com',
    windows: [{ kind: 'weekly', usedPercent: 25 }] };
  const stats = { limits: { providers: [cli] } };
  const planLabels = { [cliDeviceKey('this-mac')]: 'Manual plan' };
  const options = { localDeviceId: 'this-mac', accountPresentation: { antigravity: { planLabels } } };
  const reading = () => projectLimitStatsForDisplay(stats, options).limits.providers[0];
  assert.equal(reading().accountKey, cli.accountKey);
  assert.ok(!reading().planLabel);
  planLabels[cli.accountKey] = 'Pro';
  assert.equal(reading().planLabel, 'Pro');
  stats.limits.providers = [{ ...cli, accountKey: 'other', accountEmail: 'other@example.com' }];
  assert.ok(!reading().planLabel);
  stats.limits.providers = [cli];
  planLabels[cli.accountKey] = '';
  assert.equal(reading().planLabel, '');
  assert.equal(cli.planLabel, undefined);
});

test('Antigravity device plan labels do not leak onto identified OAuth rows', () => {
  const oauth = { provider: 'antigravity', source: 'oauth', status: 'ok', accountKey: 'oauth-account', accountEmail: 'oauth@example.com',
    windows: [{ kind: 'weekly', usedPercent: 25 }] };
  const projected = projectLimitPlanLabels({ devices: [deviceWithProviders('this-mac', [oauth])] },
    { antigravity: { planLabels: { [cliDeviceKey('this-mac')]: 'CLI plan' } } });
  const row = projected.devices[0].limits.providers[0];
  assert.ok(!row.planLabel);
});

test('disabling Antigravity local detection hides cached local CLI and RPC rows', () => {
  const row = (source, accountKey, accountEmail = '') => ({
    provider: 'antigravity', source, accountKey, accountEmail, updatedAt, status: 'ok',
    windows: [{ kind: 'weekly', usedPercent: 25 }]
  });
  const localRpc = row('rpc', 'local');
  const localCli = row('cli', 'local-cli');
  const oauth = row('oauth', 'saved', 'oauth@example.com');
  const remoteRpc = row('rpc', 'remote');
  const stats = statsWithDevices([
    deviceWithProviders('local-device', [localRpc, localCli, oauth]),
    deviceWithProviders('remote-device', [remoteRpc])
  ]);
  const options = { localDeviceId: 'local-device', syncActive: true, antigravityQuotaSource: 'oauth' };
  assert.equal(projectLimitStatsForDisplay(stats, { ...options, antigravityQuotaSource: 'auto' }), stats);
  const visible = projectLimitStatsForDisplay(stats, options);
  assert.deepEqual(visible.devices[0].limits.providers, [oauth]);
  assert.equal(visible.devices[1], stats.devices[1]);
  assert.deepEqual(visible.limits.providers.map(provider => provider.accountKey).sort(), ['remote', 'saved']);
  const cachedAggregate = { ...stats, devices: visible.devices };
  assert.deepEqual(projectLimitStatsForDisplay(cachedAggregate, options).limits.providers, visible.limits.providers);
  const aggregateOnly = { limits: stats.limits };
  assert.deepEqual(projectLimitStatsForDisplay(aggregateOnly, options).limits.providers, visible.limits.providers);
  const cliOnly = projectLimitStatsForDisplay(stats, { ...options, antigravityQuotaSource: 'cli' });
  assert.deepEqual(cliOnly.devices[0].limits.providers, [localCli]);
  assert.equal(cliOnly.devices[1], stats.devices[1]);
  const defaultSource = projectLimitStatsForDisplay(stats, { localDeviceId: 'local-device', syncActive: true });
  assert.deepEqual(defaultSource.devices[0].limits.providers, [localCli]);
  assert.equal(defaultSource.devices[1], stats.devices[1]);
});

// Snapshot of the limits fields retained by Hubs before component provenance
// was added. Collector output is already normalized, so this executable
// round-trip models the legacy schema boundary that stripped only the new
// private identity fields and windows[].source.
function roundTripThroughLegacyHub(summary) {
  return {
    ...summary,
    providers: summary.providers.map((provider) => {
      const { webAccountKey: _webAccountKey, accountKeyAliases: _accountKeyAliases, ...legacy } = provider;
      return {
        ...legacy,
        windows: provider.windows.map(({ source: _source, ...window }) => window)
      };
    })
  };
}

test('OpenCode OAuth and saved API key stay separate with local estimates disabled', () => {
  const oauth = {
    ...opencodeProvider({
      accountKey: 'detected-oauth',
      source: 'oauth',
      windowSource: 'web',
      remainingPercent: 45
    }),
    accountName: 'Auto-detected',
    sourceDetail: 'managed'
  };
  const api = {
    ...opencodeProvider({
      accountKey: 'saved-api',
      source: 'api',
      windowSource: 'web',
      remainingPercent: 80
    }),
    accountName: 'Saved',
    sourceDetail: 'managed'
  };
  const current = { updatedAt, providers: [api, oauth] };
  const legacy = roundTripThroughLegacyHub(current);

  for (const local of [current, legacy]) {
    const stats = statsWithDevices([
      deviceWithProviders('local-device', local.providers),
      deviceWithProviders('remote-device', [api])
    ]);
    const visible = projectLimitStatsForDisplay(stats, {
      localDeviceId: 'local-device',
      syncActive: true,
      opencodeLocalLimitsEnabled: false
    });
    const rows = new Map(visible.limits.providers.map(provider => [provider.accountKey, provider]));
    assert.equal(visible.limits.providers.length, 2);
    assert.equal(rows.get('detected-oauth')?.source, 'oauth');
    assert.equal(rows.get('detected-oauth')?.windows[0]?.remainingPercent, 45);
    assert.equal(rows.get('saved-api')?.windows[0]?.remainingPercent, 80);
    assert.deepEqual(visible.devices[0].limits.providers, local.providers);
  }
});

test('new pure-Web OpenCode quota survives a pre-provenance Hub round-trip', async () => {
  const summary = await collectLimitsOnce(
    { limitProviders: 'opencode', limitsEnabled: true, opencodeCookie: 'sess=1' },
    {
      now: () => Date.parse(updatedAt),
      opencodeFetchGoWeb: async () => ({
        status: 'ok',
        workspaceId: 'workspace-web',
        windows: [{ kind: 'session', usedPercent: 30 }]
      }),
      opencodeFetchZen: async () => ({
        status: 'notConfigured',
        workspaceId: '',
        windows: [],
        balanceUsd: null
      })
    }
  );
  const legacyLimits = roundTripThroughLegacyHub(summary);
  const legacyProvider = legacyLimits.providers[0];
  assert.equal(legacyProvider.source, 'web');
  assert.equal(legacyProvider.sourceDetail, 'managed');
  assert.equal(Object.hasOwn(legacyProvider.windows[0], 'source'), false);
  assert.equal(Object.hasOwn(legacyProvider, 'webAccountKey'), false);
  assert.equal(Object.hasOwn(legacyProvider, 'accountKeyAliases'), false);

  const rawStats = statsWithDevices([
    deviceWithProviders('local-device', legacyLimits.providers)
  ]);
  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });
  const visible = visibleStats.limits.providers[0];

  assert.equal(visible.status, 'ok');
  assert.equal(visible.source, 'web');
  assert.equal(visible.windows.length, 1);
  assert.equal(visible.windows[0].remainingPercent, 70);
});

test('mixed local and Web OpenCode quota fails closed through a pre-provenance Hub', async () => {
  const summary = await collectLimitsOnce(
    {
      limitProviders: 'opencode',
      limitsEnabled: true,
      opencodeCookie: 'sess=1',
      opencodeLocalLimitsEnabled: true
    },
    {
      now: () => Date.parse(updatedAt),
      opencodeCollectGo: () => ({
        status: 'ok',
        identity: 'go:/local/opencode.db',
        windows: [{ kind: 'session', usedPercent: 75 }]
      }),
      opencodeFetchGoWeb: async () => ({
        status: 'unavailable',
        workspaceId: '',
        windows: []
      }),
      opencodeFetchZen: async () => ({
        status: 'ok',
        workspaceId: 'workspace-web',
        windows: [{ kind: 'weekly', usedPercent: 10 }],
        balanceUsd: 5
      })
    }
  );
  const collected = summary.providers[0];
  assert.equal(collected.source, 'local');
  assert.deepEqual(collected.windows.map((window) => window.source), ['local', 'web', 'web']);

  const legacyLimits = roundTripThroughLegacyHub(summary);
  assert.equal(legacyLimits.providers[0].source, 'local');
  assert.equal(legacyLimits.providers[0].sourceDetail, 'managed');
  assert.equal(legacyLimits.providers[0].windows.every((window) => !Object.hasOwn(window, 'source')), true);

  const rawStats = statsWithDevices([
    deviceWithProviders('local-device', legacyLimits.providers)
  ]);
  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });
  const visibleDeviceProvider = visibleStats.devices[0].limits.providers[0];
  const visible = visibleStats.limits.providers[0];

  assert.equal(visibleDeviceProvider.windows.length, 0);
  assert.equal(visible.status, 'ok');
  assert.equal(visible.source, 'web');
  assert.equal(visible.windows.length, 0);
  assert.equal(visible.balanceUsd, 5);
});

test('pre-marker legacy mixed OpenCode record never trusts provider-level Web source', () => {
  // Shape captured from the pre-provenance collector: local Go won the quota
  // fallback, Zen added Web data, and the provider envelope became source:web.
  // The old schema has neither windows[].source nor the compatibility marker.
  const legacyMixed = {
    provider: 'opencode',
    accountKey: 'legacy-device-local-key',
    accountLabel: 'Go',
    source: 'web',
    sourceDetail: '',
    status: 'ok',
    updatedAt,
    windows: [
      { kind: 'session', usedPercent: 75 },
      { kind: 'weekly', usedPercent: 10 }
    ],
    balanceUsd: 5
  };
  const rawStats = statsWithDevices([
    deviceWithProviders('local-device', [legacyMixed])
  ]);
  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });
  const visible = visibleStats.limits.providers[0];

  assert.equal(visible.status, 'ok');
  assert.equal(visible.source, 'web');
  assert.equal(visible.windows.length, 0);
  assert.equal(visible.balanceUsd, 5);
});

test('offline Hub cache filters local candidates before aggregation so a same-account remote estimate survives everywhere', () => {
  const remote = deviceWithProviders('remote-device', [opencodeProvider({
    remainingPercent: 60,
    providerUpdatedAt: '2026-08-09T08:01:00.000Z'
  })]);
  const local = deviceWithProviders('local-device', [opencodeProvider({
    remainingPercent: 20,
    providerUpdatedAt: '2026-08-09T08:02:00.000Z'
  })]);
  const cachedHubStats = statsWithDevices([remote, local]);

  assert.equal(cachedHubStats.limits.providers.length, 1);
  assert.equal(cachedHubStats.limits.providers[0].sourceDeviceId, 'local-device');
  assert.equal(cachedHubStats.limits.providers[0].windows[0].remainingPercent, 20);

  const visibleStats = projectLimitStatsForDisplay(cachedHubStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });

  assert.notEqual(visibleStats, cachedHubStats);
  assert.equal(cachedHubStats.devices[1].limits.providers[0].status, 'ok');
  assert.equal(cachedHubStats.devices[1].limits.providers[0].windows.length, 1);
  assert.equal(visibleStats.devices[1].limits.providers[0].status, 'disabled');
  assert.equal(visibleStats.devices[1].limits.providers[0].windows.length, 0);
  assert.equal(visibleStats.limits.providers.length, 1);
  assert.equal(visibleStats.limits.providers[0].sourceDeviceId, 'remote-device');
  assert.equal(visibleStats.limits.providers[0].windows[0].remainingPercent, 60);

  const homeRows = homeLimitAccountsForProviders({
    providers: visibleStats.limits.providers,
    providerOptions: [{ id: 'opencode', label: 'OpenCode' }],
    enabledProviderIds: ['opencode'],
    colors: { opencode: '#9aa0aa' },
    limit: 5
  });
  assert.equal(homeRows.length, 1);
  assert.equal(homeRows[0].lowestRemaining, 60);

  assert.equal(formatTrayText(visibleStats, 'limitsAllSessions', 'USD', {
    limitProviderOrder: 'opencode',
    limitProviders: 'opencode',
    showLimitUsed: false
  }), '60%');

  const snapshot = buildMacWidgetSnapshot(visibleStats, {
    now: '2026-08-09T08:03:01.000Z'
  });
  const widgetWindows = snapshot.quota
    .filter((provider) => provider.provider === 'opencode')
    .flatMap((provider) => provider.windows);
  assert.deepEqual(widgetWindows.map((window) => window.remainingPercent), [60]);
});

test('mixed local and Web OpenCode provider removes only local windows and keeps Web status actionable', () => {
  const mixed = opencodeProvider({
    accountKey: 'local-db-key',
    webAccountKey: 'zen-web-key',
    remainingPercent: 25,
    source: 'web',
    windowSource: 'local',
    balanceUsd: 5
  });
  mixed.windows.push({ kind: 'weekly', source: 'web', usedPercent: 10 });
  const rawStats = statsWithDevices([deviceWithProviders('local-device', [mixed])]);

  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });
  const visible = visibleStats.limits.providers[0];

  assert.equal(rawStats.devices[0].limits.providers[0].windows.length, 2);
  assert.equal(visible.status, 'ok');
  assert.equal(visible.source, 'web');
  assert.equal(visible.accountKey, 'zen-web-key');
  assert.equal(visible.balanceUsd, 5);
  assert.deepEqual(visible.windows.map((window) => [window.kind, window.source]), [['weekly', 'web']]);
});

test('mixed same-account observations merge Web balance with a remote local quota', () => {
  const local = opencodeProvider({
    accountKey: 'workspace-web-key',
    webAccountKey: 'workspace-web-key',
    accountKeyAliases: ['legacy-go-key', 'legacy-zen-key'],
    remainingPercent: 25,
    source: 'web',
    windowSource: 'local',
    providerUpdatedAt: '2026-08-09T08:02:00.000Z',
    balanceUsd: 5
  });
  local.windows.push({ kind: 'weekly', source: 'web', usedPercent: 10 });
  const remote = opencodeProvider({
    accountKey: 'legacy-go-key',
    remainingPercent: 60,
    source: 'web',
    windowSource: 'local',
    providerUpdatedAt: '2026-08-09T08:01:00.000Z',
    balanceUsd: 4
  });
  remote.windows.push({ kind: 'weekly', source: 'web', usedPercent: 20 });
  const rawStats = statsWithDevices([
    deviceWithProviders('remote-device', [remote]),
    deviceWithProviders('local-device', [local])
  ]);

  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });
  const providers = visibleStats.limits.providers.filter((provider) => provider.provider === 'opencode');

  assert.equal(providers.length, 1);
  assert.equal(providers[0].accountKey, 'workspace-web-key');
  assert.equal(providers[0].balanceUsd, 5);
  assert.equal(providers[0].windows.find((window) => window.kind === 'session').remainingPercent, 60);
  assert.equal(providers[0].windows.find((window) => window.kind === 'weekly').remainingPercent, 90);
});

test('device identity stays case-sensitive so a differently-cased remote device is preserved', () => {
  const rawStats = statsWithDevices([
    deviceWithProviders('MacBook', [opencodeProvider({ accountKey: 'local', remainingPercent: 20 })]),
    deviceWithProviders('macbook', [opencodeProvider({ accountKey: 'remote', remainingPercent: 70 })])
  ]);

  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'MacBook',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });

  assert.equal(visibleStats.devices.find((device) => device.deviceId === 'MacBook').limits.providers[0].status, 'disabled');
  assert.equal(visibleStats.devices.find((device) => device.deviceId === 'macbook').limits.providers[0].status, 'ok');
  assert.equal(visibleStats.limits.providers.find((provider) => provider.accountKey === 'remote').windows[0].remainingPercent, 70);
});

test('legacy Hub projection keeps default-threshold OpenCode fresh without an upload interval', () => {
  const nowMs = Date.parse('2026-08-09T08:40:00.000Z');
  const remoteUpdatedAt = '2026-08-09T08:35:00.000Z';
  const devices = [
    deviceWithProviders('remote-device', [opencodeProvider({
      accountKey: 'remote',
      remainingPercent: 60,
      providerUpdatedAt: remoteUpdatedAt
    })], {
      updatedAt: remoteUpdatedAt,
      receivedAt: remoteUpdatedAt
    }),
    deviceWithProviders('local-device', [opencodeProvider({
      accountKey: 'local',
      remainingPercent: 20,
      providerUpdatedAt: new Date(nowMs).toISOString()
    })], {
      updatedAt: new Date(nowMs).toISOString(),
      receivedAt: new Date(nowMs).toISOString()
    })
  ];
  devices[0].limits.refreshMs = 60 * 1000;
  const rawStats = statsWithDevices(devices);
  rawStats.limits = aggregateLimits(devices, 10 * 60 * 1000, nowMs);
  delete rawStats.staleAfterMs;

  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false,
    nowMs
  });

  const remote = visibleStats.limits.providers.find((provider) => provider.accountKey === 'remote');
  assert.equal(remote?.stale, false);
  assert.equal(remote?.windows[0].remainingPercent, 60);
});

test('legacy Hub projection keeps interval-synced OpenCode fresh and preserves other provider aggregates', () => {
  const nowMs = Date.parse('2026-08-09T08:40:00.000Z');
  const remoteOpenCode = opencodeProvider({
    accountKey: 'remote',
    remainingPercent: 60,
    providerUpdatedAt: '2026-08-09T08:15:00.000Z'
  });
  const devices = [
    deviceWithProviders('remote-device', [remoteOpenCode], {
      updatedAt: '2026-08-09T08:15:00.000Z',
      receivedAt: '2026-08-09T08:15:00.000Z',
      syncUploadIntervalMs: 20 * 60 * 1000
    }),
    deviceWithProviders('local-device', [opencodeProvider({ accountKey: 'local', remainingPercent: 20 })])
  ];
  const rawStats = statsWithDevices(devices);
  rawStats.limits = aggregateLimits(devices, 10 * 60 * 1000, nowMs);
  rawStats.limits.providers.push({ provider: 'codex', status: 'ok', source: 'rpc', accountKey: 'unchanged' });
  delete rawStats.staleAfterMs;
  const originalCodex = rawStats.limits.providers.find((provider) => provider.provider === 'codex');

  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false,
    nowMs
  });

  assert.equal(visibleStats.limits.providers.find((provider) => provider.accountKey === 'remote').stale, false);
  assert.equal(visibleStats.limits.providers.find((provider) => provider.provider === 'codex'), originalCodex);
});

test('legacy untagged windows fall back to provider source only for the local device record', () => {
  const localLegacy = opencodeProvider({ remainingPercent: 25, source: 'local', windowSource: 'local' });
  const remoteLegacy = opencodeProvider({
    accountKey: 'remote-account',
    remainingPercent: 70,
    source: 'web',
    windowSource: 'web'
  });
  delete localLegacy.windows[0].source;
  delete remoteLegacy.windows[0].source;
  const rawStats = statsWithDevices([
    deviceWithProviders('local-device', [localLegacy]),
    deviceWithProviders('remote-device', [remoteLegacy])
  ]);

  const visibleStats = projectLimitStatsForDisplay(rawStats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  });

  assert.equal(visibleStats.devices[0].limits.providers[0].status, 'disabled');
  assert.equal(visibleStats.devices[1], rawStats.devices[1]);
  assert.equal(visibleStats.limits.providers.some((provider) => provider.accountKey === 'remote-account'), true);
});

test('empty local notConfigured sentinel stays actionable instead of becoming Disabled', () => {
  const provider = opencodeProvider({ remainingPercent: null, status: 'notConfigured' });

  assert.equal(projectLimitProviderForDisplay(provider, {
    localDeviceProvider: true,
    opencodeLocalLimitsEnabled: false
  }), provider);
});

test('legacy aggregate provenance is conservative in sync mode and local in standalone mode', () => {
  const provider = opencodeProvider({ remainingPercent: 62 });

  assert.equal(projectLimitProviderForDisplay(provider, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: false
  }), provider);
  assert.equal(projectLimitProviderForDisplay(provider, {
    localDeviceId: 'local-device',
    syncActive: false,
    opencodeLocalLimitsEnabled: false
  }).status, 'disabled');
});

test('enabled fallback returns the original stats object without cloning', () => {
  const stats = statsWithDevices([deviceWithProviders('local-device', [opencodeProvider({
    remainingPercent: 75
  })])]);
  assert.equal(projectLimitStatsForDisplay(stats, {
    localDeviceId: 'local-device',
    syncActive: true,
    opencodeLocalLimitsEnabled: true
  }), stats);
});

test('the same cached remote quota is reprojected at expiry without a new device update', () => {
  const expiry = Date.parse(updatedAt) + 60_000;
  const resetsAt = new Date(expiry).toISOString();
  const dailyReset = new Date(expiry + 86_400_000).toISOString();
  const grants = [{
    period: 'one_time', resetsAt, limit: 100, used: 48, remaining: 52
  }, {
    period: 'daily', resetsAt: dailyReset, limit: 10, used: 6, remaining: 4
  }];
  const remote = deviceWithProviders('remote', [{
    provider: 'zai', accountKey: 'remote-zcode', source: 'oauth', status: 'ok', updatedAt,
    windows: [
      { kind: 'billing', label: 'Weekend only', limitId: 'weekend', limit: 100, used: 48, remaining: 52, boundaryKind: 'expiry', resetsAt },
      { kind: 'billing', label: 'GLM', limitId: 'zcode-model:glm', limit: 110, used: 54, remaining: 56, boundaryKind: 'expiry', resetsAt, zcodeGrants: grants }
    ]
  }]);
  const stats = { devices: [remote], limits: aggregateLimits([remote], 0, expiry - 1) };
  const options = { syncActive: true, localDeviceId: 'local' };
  const before = projectLimitStatsForDisplay(stats, { ...options, expiryNowMs: expiry - 1 });
  assert.equal(nextLimitPresentationExpiry(before), expiry);
  const after = projectLimitStatsForDisplay(stats, { ...options, expiryNowMs: expiry });
  for (const limits of [after.limits, after.devices[0].limits]) {
    assert.deepEqual(limits.providers[0].windows.map(window => [window.label, window.kind, window.remaining]), [
      ['GLM', 'daily', 4]
    ]);
    assert.equal(limits.providers[0].updatedAt, updatedAt);
  }
  assert.equal(nextLimitPresentationExpiry(after), Infinity);
  assert.equal(stats.limits.providers[0].windows.length, 2);
});

for (const localAccount of ['hub-zcode', 'other-zcode']) {
  test(`expiry preserves the legacy Hub account when the local account is ${localAccount}`, () => {
    const expiry = Date.parse(updatedAt) + 60_000;
    const daily = { kind: 'daily', label: 'GLM', limitId: 'daily', limit: 10, remaining: 4 };
    const weekend = {
      kind: 'billing', label: 'Weekend', limitId: 'weekend', limit: 100, remaining: 52,
      boundaryKind: 'expiry', resetsAt: new Date(expiry).toISOString()
    };
    const hubRow = { provider: 'zai', accountKey: 'hub-zcode', source: 'oauth', status: 'ok', updatedAt, windows: [daily, weekend] };
    const hubDevice = deviceWithProviders('local', [hubRow]);
    const local = deviceWithProviders('local', [
      { ...hubRow, accountKey: localAccount, windows: [{ ...daily, remaining: 8 }] }
    ]);
    const hub = { devices: [hubDevice], limits: { updatedAt, providers: [hubRow] } };
    const stats = composeLocalSyncStats(hub, local, { nowMs: expiry });
    const display = projectLimitStatsForDisplay(stats, { localDeviceId: 'local', syncActive: true, expiryNowMs: expiry });
    assert.deepEqual(display.limits.providers.map(row => [row.accountKey, row.windows.map(window => [window.label, window.remaining])]), [
      ['hub-zcode', [['GLM', 4]]]
    ]);
    const [localRow] = display.devices[0].limits.providers;
    assert.equal(localRow.accountKey, localAccount);
    assert.equal(localRow.windows[0].remaining, 8);
  });
}

test('a dock-only manual reading schedules its own expiry and repaints without a published snapshot', () => {
  const expiry = Date.parse(updatedAt) + 60_000;
  const limits = { providers: [{ provider: 'zai', source: 'oauth', windows: [
    { kind: 'billing', label: 'Weekend only', limitId: 'weekend', boundaryKind: 'expiry', resetsAt: new Date(expiry).toISOString() },
    { kind: 'daily', label: 'Daily', limitId: 'daily', remaining: 4, boundaryKind: 'reset', resetsAt: new Date(expiry + 86_400_000).toISOString() }
  ] }] };
  const main = fs.readFileSync(path.join(projectRoot, 'src', 'electron', 'main.js'), 'utf8');
  const start = main.indexOf('function cancelLimitPresentationExpiry()');
  const end = main.indexOf('const allTimeSessionsCache', start);
  let now = expiry - 10;
  let pending;
  let repainted;
  let historyChanges = 0;
  const context = {
    Date: { now: () => now },
    setTimeout(callback, delay) { pending = { callback, delay, unref() {} }; return pending; },
    clearTimeout() { pending = null; },
    nextLimitPresentationExpiry,
    electronPresentationStats: stats => context.presentationCache.get(stats, null, () => projectLimitStatsForDisplay(stats, { expiryNowMs: now })),
    latestStatsMatchCurrentSource: () => false,
    createStatsPresentationCache,
    presentationCache: createStatsPresentationCache(),
    limitPresentationExpiryTimer: null,
    edgeDockHasCurrentManualStats: () => true,
    edgeDockManualStats: { stats: { limits } },
    repaintDockSurfaces() { repainted = context.electronPresentationStats(context.edgeDockManualStats.stats); },
    limitsHistoryController: { refresh() { historyChanges += 1; } },
    edgeDockController: { notifyHistoryChanged() { historyChanges += 1; } }
  };
  vm.runInNewContext(`${main.slice(start, end)}\nscheduleLimitPresentationExpiry();`, context);
  assert.equal(pending.delay, 10);
  const callback = pending.callback;
  pending = null;
  now = expiry;
  callback();
  assert.deepEqual(repainted.limits.providers[0].windows.map(window => window.label), ['Daily']);
  assert.equal(historyChanges, 2);
  assert.equal(pending, null);
});

test('Electron routes cached stats through the presentation projection', () => {
  const main = fs.readFileSync(path.join(projectRoot, 'src', 'electron', 'main.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(projectRoot, 'src', 'electron', 'renderer', 'app.js'), 'utf8');

  assert.match(main, /function electronPresentationStats\(stats\)[\s\S]*projectLimitStatsForDisplay/);
  assert.match(
    main,
    /const visibleStats = electronPresentationStats\(latestStats\);[\s\S]*scheduleMacWidgetSnapshot\(visibleStats, options\.widgetProducerOwner\)/
  );
  assert.match(main, /function updateTrayDisplay\([^)]*\)[\s\S]*formatTrayText\(visibleStats, mode/);
  assert.match(main, /function sendStatsPresentationToRenderer\([^)]*\)[\s\S]*reason: 'presentation'/);
  assert.match(main, /function refreshLimitStatsPresentation\([\s\S]*sendStatsPresentationToRenderer\(\);/);
  assert.match(main, /ipcMain\.handle\('stats:get'[\s\S]*const visibleStats = electronPresentationStats\(stats\);[\s\S]*stampRendererStats\(rendererSnapshots, stats, visibleStats, dashboard\)[\s\S]*return copy;/);
  assert.doesNotMatch(renderer, /function displayLimitProvider\(/);
  assert.match(renderer, /!\['local', 'presentation', 'read'\]\.includes\(payload\.data\?\.reason\)/);
});
