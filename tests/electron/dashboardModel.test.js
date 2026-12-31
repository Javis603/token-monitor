'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const model = require('../../src/electron/renderer/dashboard/dashboardModel');
const usageCharts = require('../../src/electron/renderer/usageCharts');

test('buildFleetModel detects single-device vs multi-device fleet and computes active workspace & shares', () => {
  const single = model.buildFleetModel({
    stats: {
      localDeviceId: 'mac-1',
      devices: [{ deviceId: 'mac-1', displayName: 'MacBook Pro', platform: 'darwin', deviceKind: 'laptop', periods: { today: { totalTokens: 1200, costUsd: 0.4, clients: { claude: 1200 } } } }],
      periods: {
        today: {
          totalTokens: 1200,
          sessions: {
            'claude:s1': { client: 'claude', projectLabel: 'token-monitor', lastUsedAt: new Date().toISOString(), sourceDevice: { deviceId: 'mac-1' } }
          }
        }
      }
    },
    periodKey: 'today'
  });
  assert.equal(single.isFleetMode, false);
  assert.equal(single.machines.length, 1);
  assert.equal(single.machines[0].deviceKind, 'laptop');
  assert.equal(single.machines[0].activeWorkspace, 'token-monitor');
  assert.equal(single.machines[0].share, 1);

  const multi = model.buildFleetModel({
    stats: {
      localDeviceId: 'mac-1',
      devices: [
        { deviceId: 'mac-1', displayName: 'Mac Studio', platform: 'darwin', periods: { today: { totalTokens: 3000, costUsd: 1.5, clients: { codex: 3000 } } } },
        { deviceId: 'srv-1', displayName: 'Linux GPU', platform: 'linux', deviceKind: 'server', stale: false, periods: { today: { totalTokens: 1000, costUsd: 0.5, clients: { claude: 1000 } } } }
      ],
      periods: {
        today: {
          sessions: {
            'claude:remote': { client: 'claude', projectLabel: 'gpu-train', lastUsedAt: new Date().toISOString(), sourceDevice: { deviceId: 'srv-1' } }
          }
        }
      }
    },
    periodKey: 'today',
    liveRatesByDevice: { 'srv-1': 84.5 }
  });
  assert.equal(multi.isFleetMode, true);
  assert.equal(multi.machines.length, 2);
  const srv = multi.machines.find((m) => m.deviceId === 'srv-1');
  const mac = multi.machines.find((m) => m.deviceId === 'mac-1');
  assert.equal(srv.share, 0.25);
  assert.equal(mac.share, 0.75);
  assert.equal(srv.liveTokPerSec, 84.5);
  assert.equal(srv.activeSessionCount, 1);
  assert.equal(srv.activeWorkspace, 'gpu-train');
});

test('device cards prefer the latest active project and fall back to a named recent project', () => {
  const nowMs = Date.parse('2026-11-28T12:00:00Z');
  const session = (projectLabel, ageSeconds, activity = {}) => ({
    client: 'codex',
    projectLabel,
    lastUsedAt: new Date(nowMs - ageSeconds * 1000).toISOString(),
    sourceDevice: { deviceId: 'mac-1' },
    ...activity
  });
  const projectFor = (sessions, devices = [{ deviceId: 'mac-1' }]) => model.buildScopedOverview({
    nowMs,
    stats: {
      localDeviceId: 'mac-1',
      devices,
      periods: { today: { totalTokens: 100, sessions } }
    }
  }).topology.devices[0].cardProject;
  const running = session('Token Monitor', 10, { turnEnded: false });
  const waiting = session('Docs', 5, { waitingForInput: true });
  const ended = session('Website', 3, { turnEnded: true });
  const unnamed = session('', 1, { title: 'Session title' });

  assert.equal(projectFor({ running, ended }), 'Token Monitor');
  assert.equal(projectFor({ running, waiting, ended, unnamed }), 'Docs');
  assert.equal(projectFor({ ended, unnamed }), 'Website');
  assert.equal(projectFor({ unnamed }), '');
  assert.equal(projectFor({ running, ended }, []), 'Token Monitor');
  assert.equal(projectFor({
    'codex:parent': { ...ended, sessionId: 'parent' },
    'codex:child': { ...running, sessionId: 'child', parentSessionId: 'parent', parentClient: 'codex' }
  }), 'Token Monitor');
});

test('selectScopedHistory and buildScopedOverview isolate a selected machine without cross-machine leaks', () => {
  const history = {
    daily: [
      { date: '2026-11-24', tokens: 5000, cost: 2.0, perClient: { claude: { tokens: 3000, cost: 1.2 }, codex: { tokens: 2000, cost: 0.8 } } }
    ],
    deviceHistories: [
      {
        deviceId: 'mac-1',
        displayName: 'Mac',
        historyAvailable: true,
        history: { daily: [{ date: '2026-11-24', tokens: 3000, cost: 1.2, perClient: { claude: { tokens: 3000, cost: 1.2 } } }] }
      },
      {
        deviceId: 'pc-2',
        displayName: 'Workstation',
        historyAvailable: true,
        history: { daily: [{ date: '2026-11-24', tokens: 2000, cost: 0.8, perClient: { codex: { tokens: 2000, cost: 0.8 } } }] }
      }
    ]
  };
  const stats = {
    localDeviceId: 'mac-1',
    devices: [
      { deviceId: 'mac-1', displayName: 'Mac', periods: { today: { totalTokens: 3000, costUsd: 1.2, clients: { claude: 3000 } } } },
      { deviceId: 'pc-2', displayName: 'Workstation', periods: { today: { totalTokens: 2000, costUsd: 0.8, clients: { codex: 2000 } } } }
    ],
    periods: {
      today: {
        totalTokens: 5000,
        costUsd: 2.0,
        sessions: {
          'claude:a': { client: 'claude', projectLabel: 'repo-mac', totalTokens: 3000, sourceDevice: { deviceId: 'mac-1' } },
          'codex:b': { client: 'codex', projectLabel: 'repo-pc', totalTokens: 2000, sourceDevice: { deviceId: 'pc-2' } }
        }
      }
    }
  };

  const scoped = model.buildScopedOverview({ stats, history, periodKey: 'today', selectedDeviceId: 'pc-2' });
  assert.equal(scoped.hero.tokens, 2000);
  assert.equal(scoped.tools.map((t) => t.id).join(','), 'codex');
  assert.deepEqual(scoped.sessions.map((s) => s.key), ['codex:b']);
  assert.equal(scoped.sessions[0].deviceName, 'Workstation');
  assert.equal(scoped.sessions[0].isLocalDevice, false);
  assert.deepEqual(scoped.workspaces.map((w) => w.name), ['repo-pc']);
  assert.deepEqual(scoped.workspaces[0].devices, ['Workstation']);
  assert.equal(scoped.scopedHistory.daily.length, 1);
  assert.equal(scoped.scopedHistory.daily[0].tokens, 2000);
  const historyOnly = model.buildFleetModel({ history });
  assert.equal(historyOnly.machines.length, 2);
  assert.equal(historyOnly.fleetTotals.onlineCount, 0);
});

test('workspace attribution follows each member of a cross-project session group', () => {
  const first = { projectLabel: 'First', totalTokens: 120, sourceDevice: { deviceId: 'a', name: 'Mac' } };
  const second = { projectLabel: 'Second', totalTokens: 60, sourceDevice: { deviceId: 'b', name: 'PC' } };
  const rows = model.buildWorkspaceList({
    statsMode: 'sync',
    periodData: { sessions: { first, second } },
    sessions: [{ groupRows: [first, second] }]
  });
  assert.deepEqual(rows.map(row => [row.name, row.deviceIds, row.devices]), [
    ['First', ['a'], ['Mac']], ['Second', ['b'], ['PC']]
  ]);
});

test('cost-only attribution survives empty token maps without adding Live Flow nodes', () => {
  const today = { totalTokens: 0, costUsd: 2.5, clients: {}, clientCosts: { codex: 2.5 }, modelCosts: { GPT: 2.5 } };
  const stats = { periods: { today }, devices: [{ deviceId: 'mac', periods: { today } }] };
  const overview = model.buildScopedOverview({ stats, periodKey: 'today' });
  assert.deepEqual(overview.tools.map(r => [r.id, r.tokens, r.cost]), [['codex', 0, 2.5]]);
  assert.deepEqual(overview.models.map(r => [r.id, r.tokens, r.cost]), [['GPT', 0, 2.5]]);
  assert.equal(overview.topology.devices.length, 1);
  assert.equal(overview.topology.hubs.length, 0);
  assert.equal(overview.topology.endpoints.length, 0);
});

test('workspace model fallback uses the selected device project coverage', () => {
  const session = {
    client: 'codex', projectLabel: 'Repo', sourceDevice: { deviceId: 'mac' },
    totalTokens: 40, models: { A: 30, B: 10 }
  };
  const stats = {
    mode: 'sync', periods: { today: { sessions: { s: session } } }, periodProjectsOmitted: { today: 1 },
    devices: [{ deviceId: 'mac', periodProjectsOmitted: { today: 0 } }, { deviceId: 'pc', periodProjectsOmitted: { today: 1 } }]
  };
  const models = () => model.buildWorkspaceList({ stats, selectedDeviceId: 'mac' })[0].modelTokens;
  assert.deepEqual({ ...models() }, { A: 30, B: 10 });
  stats.devices[0].periodProjectsOmitted.today = 1;
  assert.deepEqual({ ...models() }, {});
});

test('all-time workspace model attribution follows the selected device coverage', () => {
  const session = {
    client: 'codex', projectLabel: 'Repo', sourceDevice: { deviceId: 'mac' },
    totalTokens: 40, models: { A: 30, B: 10 }
  };
  const stats = {
    mode: 'sync', projectsIncomplete: true, periods: { allTime: { sessions: { s: session } } },
    devices: [{ deviceId: 'mac', periods: { allTime: { totalTokens: 40 } } }, { deviceId: 'pc', allTimeProjectsOmitted: true }]
  };
  const models = () => model.buildWorkspaceList({ stats, selectedDeviceId: 'mac', periodKey: 'allTime' })[0].modelTokens;
  assert.deepEqual({ ...models() }, { A: 30, B: 10 });
  for (const flag of ['allTimeProjectsOmitted', 'allTimeProjectsIncomplete']) {
    stats.devices[0][flag] = true;
    assert.deepEqual({ ...models() }, {}, flag);
    delete stats.devices[0][flag];
  }
  stats.devices[0].projectsEnabled = false;
  assert.deepEqual({ ...models() }, {});
});

test('workspace composition follows scoped members across devices, projects and periods', () => {
  const first = {
    client: 'codex', sessionId: 'first', projectLabel: 'Café', sourceDevice: { deviceId: 'a' },
    totalTokens: 100, inputTokens: 10, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20
  };
  const second = {
    client: 'claude', sessionId: 'second', projectLabel: 'CAFE\u0301', sourceDevice: { deviceId: 'b' },
    totalTokens: 50, inputTokens: 20, cacheReadTokens: 20, outputTokens: 10
  };
  const other = { ...first, sessionId: 'other', projectLabel: 'Other', parentSessionId: 'first' };
  const today = { totalTokens: 250, sessions: { 'codex:first': first, 'claude:second': second, 'codex:other': other } };
  const month = { totalTokens: 200, sessions: { 'codex:first': { ...first, totalTokens: 200, cacheReadTokens: 160 } } };
  const stats = {
    mode: 'sync', localDeviceId: 'a', periods: { today, month },
    devices: ['a', 'b'].map(deviceId => ({ deviceId, periods: { today: { totalTokens: deviceId === 'a' ? 200 : 50 }, month } }))
  };
  const read = (selectedDeviceId, periodKey) => {
    const overview = model.buildScopedOverview({ stats, selectedDeviceId, periodKey });
    const ws = overview.workspaces.find(row => row.key === 'café');
    return model.computeWorkspaceAnatomy(ws, overview.sessions);
  };
  const fleet = model.buildScopedOverview({ stats, periodKey: 'today' });
  assert.deepEqual(fleet.workspaces.find(w => w.key === 'café').deviceTokens, { a: 100, b: 50 });
  assert.deepEqual(fleet.topology.hubs.map(h => h.id).sort(), ['ws:café', 'ws:other']);
  const all = read('all', 'today');
  assert.deepEqual(all.segments.map(s => s.tokens), [30, 80, 10, 30]);
  assert.equal(all.cacheHitRate, 80 / 120);
  assert.equal(read('a', 'today').cacheHitRate, 60 / 80);
  assert.equal(read('b', 'today').cacheHitRate, 20 / 40);
  assert.equal(read('all', 'month').cacheHitRate, 160 / 180);
});

test('workspace model shares use scoped project totals and only fall back to members on session-only hubs', () => {
  const session = { client: 'codex', sessionId: 'one', projectLabel: 'Repo', totalTokens: 40, models: { A: 30, B: 10 }, sourceDevice: { deviceId: 'a' } };
  const stats = {
    mode: 'sync', localDeviceId: 'a',
    periods: { today: {
      totalTokens: 150, sessions: { 'codex:one': session },
      projects: { repo: { label: 'Repo', tokens: 150, models: { A: 100, B: 50 } } }
    } },
    devices: [
      { deviceId: 'a', periods: { today: { totalTokens: 100, projects: { repo: { label: 'Repo', tokens: 100, models: { A: 75, B: 15 } } } } } },
      { deviceId: 'b', periods: { today: { totalTokens: 50 } } }
    ]
  };
  const read = selectedDeviceId => {
    const overview = model.buildScopedOverview({ stats, selectedDeviceId });
    return model.workspaceModelRows(overview.workspaces[0], overview.sessions).map(r => [r.label, r.tokens]);
  };
  assert.deepEqual(read('all'), [['A', 100], ['B', 50]]);
  assert.deepEqual(read('a'), [['A', 75], ['B', 15]]);
  const hub = { name: 'Repo', tokens: 40 };
  const rows = model.workspaceModelRows(hub, [{ groupRows: [
    session, { ...session, projectLabel: 'Other' }, { ...session, totalTokens: 0 }
  ] }]);
  assert.deepEqual(rows.map(r => [r.label, r.tokens]), [['A', 30], ['B', 10]]);
  assert.deepEqual(model.workspaceModelRows({ ...hub, modelTokens: {} }, [session]), []);
});

test('selected workspace and Flow use the device rollup when session details are truncated', () => {
  const session = { client: 'codex', sessionId: 'one', projectLabel: 'Repo', totalTokens: 40, sourceDevice: { deviceId: 'a' } };
  const stats = {
    mode: 'sync', localDeviceId: 'a',
    periods: { today: { totalTokens: 120, sessions: { 'codex:one': session } } },
    devices: [
      { deviceId: 'a', periods: { today: { totalTokens: 100, projects: { repo: { label: 'Repo', tokens: 100 } } } } },
      { deviceId: 'b', periods: { today: { totalTokens: 20 } } }
    ]
  };
  const overview = model.buildScopedOverview({ stats, selectedDeviceId: 'a' });
  assert.equal(overview.workspaces[0].tokens, 100);
  assert.equal(model.computeWorkspaceAnatomy(overview.workspaces[0], overview.sessions), null);
  assert.equal(overview.topology.devToHub[0].tokens, 100);
  assert.equal(overview.topology.hubToEnd[0].tokens, 40);
  const capped = model.buildTopologyGraph({
    ...overview,
    sessions: [...overview.sessions, { ...overview.sessions[0], key: 'two', totalTokens: 60 }]
  }, { maxEndpoints: 1 });
  assert.equal(capped.endpoints.length, 1);
  assert.equal(capped.devToHub[0].tokens, 100);
  assert.equal(capped.hubToEnd[0].tokens, 40);
});

test('Live Flow retains a confirmed device-to-workspace edge without session details', () => {
  const usage = { totalTokens: 100, clients: { codex: 100 }, models: { 'gpt-5': 100 } };
  const device = {
    deviceId: 'a',
    periods: { today: { ...usage, projects: { repo: { label: 'Repo', tokens: 100 } } } }
  };
  const stats = { mode: 'sync', periods: { today: usage }, devices: [device, { deviceId: 'b' }] };
  const { topology } = model.buildScopedOverview({ stats, selectedDeviceId: 'a' });
  assert.equal(topology.mode, 'sessions');
  assert.deepEqual(topology.hubs.map(hub => [hub.id, hub.tokens]), [['ws:repo', 100]]);
  assert.deepEqual(topology.devToHub.map(edge => [edge.from, edge.to, edge.tokens]), [['a', 'ws:repo', 100]]);
  assert.deepEqual(topology.endpoints, []);

  device.periods.today.projects = {};
  const fallback = model.buildScopedOverview({ stats, selectedDeviceId: 'a' }).topology;
  assert.deepEqual(fallback.hubs.map(hub => hub.id), ['tool:codex']);
  assert.deepEqual(fallback.endpoints.map(endpoint => endpoint.id), ['model:gpt-5']);
});

test('selected-device workspace totals use recovered sessions when the project rollup is incomplete', () => {
  const session = (id, projectLabel, totalTokens) => ({
    sessionId: id, client: 'codex', projectLabel, totalTokens, sourceDevice: { deviceId: 'a' }
  });
  const sessions = { 'codex:inline': session('inline', 'Inline', 40), 'codex:paged': session('paged', 'Paged', 60) };
  const projects = { inline: { label: 'Inline', tokens: 40 } };
  const period = { totalTokens: 100, projects };
  const stats = {
    mode: 'sync',
    periods: { month: { totalTokens: 100, sessions }, allTime: { totalTokens: 100, sessions } },
    devices: [
      {
        deviceId: 'a', periodProjectsOmitted: { month: 1 }, allTimeProjectsIncomplete: true,
        periods: { month: period, allTime: period }
      },
      { deviceId: 'b' }
    ]
  };
  for (const periodKey of ['month', 'allTime']) {
    const overview = model.buildScopedOverview({ stats, selectedDeviceId: 'a', periodKey, syncedPagesLoaded: true });
    assert.deepEqual(overview.workspaces.map(row => [row.name, row.tokens]), [['Paged', 60], ['Inline', 40]]);
  }
});

test('selected-device workspace rollups respect both stamped and legacy native period expiry', () => {
  const nowMs = Date.parse('2026-11-27T00:00:00Z');
  const period = { totalTokens: 100, projects: { repo: { label: 'Repo', tokens: 100 } } };
  const device = { deviceId: 'a', updatedAt: '2026-10-31T23:30:00Z', periods: { today: period, month: period } };
  const stats = { mode: 'sync', periods: { today: {}, month: {} }, devices: [device, { deviceId: 'b' }] };
  const workspaces = (periodKey) => model.buildScopedOverview({ stats, selectedDeviceId: 'a', periodKey, nowMs }).workspaces;
  for (const periodKey of ['today', 'month']) assert.deepEqual(workspaces(periodKey), []);

  device.periodWindows = {
    today: { endsAt: '2026-11-27T00:00:00Z' },
    month: { endsAt: '2026-12-01T00:00:00Z' }
  };
  device.updatedAt = '2026-11-27T00:00:00Z';
  assert.deepEqual(workspaces('today'), []);
  device.updatedAt = '2026-10-31T23:30:00Z';
  assert.deepEqual(workspaces('month').map(row => [row.name, row.tokens]), [['Repo', 100]]);
});

test('selected-device workspaces and Flow omit stale sessions when a displayed snapshot rolls over', () => {
  const endsAt = '2026-12-01T00:00:00Z';
  const boundary = Date.parse(endsAt);
  const updatedAt = new Date(boundary - 1000).toISOString();
  const period = {
    totalTokens: 100,
    clients: { codex: 100 },
    models: { 'gpt-5': 100 },
    clientModels: { codex: { 'gpt-5': 100 } },
    projects: { repo: { label: 'Repo', tokens: 100 } },
    sessions: { 'codex:one': {
      client: 'codex', sessionId: 'one', projectLabel: 'Repo', totalTokens: 100,
      lastUsedAt: updatedAt, turnEnded: true, sourceDevice: { deviceId: 'a' }
    } }
  };
  const periods = { today: period, month: period };
  const stats = {
    mode: 'sync', periods,
    devices: [
      { deviceId: 'a', updatedAt, periods, periodWindows: { today: { endsAt }, month: { endsAt } } },
      { deviceId: 'b' }
    ]
  };
  for (const periodKey of ['today', 'month']) {
    const options = { stats, selectedDeviceId: 'a', periodKey };
    const before = model.buildScopedOverview({ ...options, nowMs: boundary - 1 });
    assert.equal(before.workspaces[0]?.tokens, 100);
    assert.equal(before.topology.hubs[0]?.tokens, 100);
    const after = model.buildScopedOverview({ ...options, nowMs: boundary });
    assert.equal(after.hero.tokens, 0);
    assert.equal(after.activeMachine.tokens, 0);
    assert.equal(after.topology.devices[0]?.tokens, 0);
    assert.deepEqual(after.workspaces, []);
    assert.deepEqual(after.topology.hubs, []);
    assert.deepEqual(after.topology.endpoints, []);
    assert.deepEqual(after.topology.devToHub, []);
    assert.deepEqual(after.sessions, []);
  }
  period.sessions['codex:one'].turnEnded = false;
  const running = model.buildScopedOverview({ stats, selectedDeviceId: 'a', periodKey: 'today', nowMs: boundary });
  assert.equal(running.sessions[0]?.resumedFromPriorPeriod, true);
  assert.equal(running.sessions[0]?.totalTokens, 0);
  assert.equal(running.topology.hubs[0]?.tokens, 0);
});

test('a fresh native activity row survives expiry of the local usage snapshot', () => {
  const endsAt = '2026-12-01T00:00:00Z';
  const observedAt = '2026-12-01T00:00:01Z';
  const activity = {
    client: 'codex', sessionId: 'new', totalTokens: 0, costUsd: 0, lastUsedAt: observedAt,
    liveActivity: { state: 'running', observedAt }
  };
  const periods = { today: { totalTokens: 50 }, month: { totalTokens: 50 } };
  const stats = {
    mode: 'sync', localDeviceId: 'a', periods,
    nativeSessions: { today: { 'codex:new': activity }, month: { 'codex:new': activity } },
    devices: [
      { deviceId: 'a', periods, periodWindows: { today: { endsAt }, month: { endsAt } } },
      { deviceId: 'b' }
    ]
  };
  for (const periodKey of ['today', 'month']) {
    const overview = model.buildScopedOverview({ stats, periodKey, selectedDeviceId: 'a', nowMs: Date.parse(observedAt) });
    const active = overview.sessions.find(row => row.sessionId === 'new');
    assert.equal(active?.activityState, 'running');
    assert.equal(active?.totalTokens, 0);
    assert.equal(overview.topology.endpoints[0]?.id, 'codex:new');
    assert.equal(overview.hero.tokens, 0);
  }
});

test('aggregate Today and Month wait for a fresh publication after a contributing device rolls over', () => {
  const endsAt = '2026-12-01T00:00:00Z';
  const boundary = Date.parse(endsAt);
  const capturedAt = new Date(boundary - 1000).toISOString();
  const period = {
    totalTokens: 100, clients: { codex: 100 }, models: { 'gpt-5': 100 },
    projects: { repo: { label: 'Old Repo', tokens: 100 } },
    sessions: { 'codex:old': {
      client: 'codex', sessionId: 'old', projectLabel: 'Old Repo', totalTokens: 100,
      turnEnded: true, lastUsedAt: capturedAt, sourceDevice: { deviceId: 'a' }
    } }
  };
  const a = { deviceId: 'a', periods: { today: period, month: period }, periodWindows: { today: { endsAt }, month: { endsAt } } };
  const fresh = { totalTokens: 25, clients: { claude: 25 } };
  const b = { deviceId: 'b', periods: { today: fresh, month: fresh }, updatedAt: endsAt,
    periodWindows: { today: { endsAt: '2026-12-01T08:00:00Z' }, month: { endsAt: '2026-12-02T08:00:00Z' } } };
  for (const devices of [[a], [a, b]]) {
    for (const periodKey of ['today', 'month']) {
      const aggregate = { ...period, totalTokens: devices.length > 1 ? 125 : 100 };
      const stats = { mode: 'sync', updatedAt: capturedAt, periods: { [periodKey]: aggregate }, devices };
      const before = model.buildScopedOverview({ stats, periodKey, nowMs: boundary - 1 });
      assert.equal(before.hero.tokens, aggregate.totalTokens);
      assert.equal(before.nextAccountingExpiryAt, boundary);
      const expired = model.buildScopedOverview({ stats, periodKey, nowMs: boundary });
      assert.equal(expired.accountingExpired, true);
      assert.equal(expired.hero.tokens, 0);
      assert.deepEqual(expired.sessions, []);
      assert.deepEqual(expired.workspaces, []);
      assert.deepEqual(expired.topology.hubs, []);
      if (devices.length > 1) {
        const selected = model.buildScopedOverview({ stats, periodKey, selectedDeviceId: 'b', nowMs: boundary });
        assert.equal(selected.hero.tokens, 25);
        assert.equal(selected.hero.accountingStatus, 'ready');
        const expiredDevice = model.buildScopedOverview({ stats, periodKey, selectedDeviceId: 'a', nowMs: boundary });
        assert.equal(expiredDevice.hero.accountingStatus, 'unavailable');
        assert.equal(expiredDevice.periodData, null);
      }
      const nextPeriod = devices.length > 1 ? fresh : { totalTokens: 0 };
      const next = model.buildScopedOverview({
        stats: { ...stats, updatedAt: endsAt, periods: { [periodKey]: nextPeriod } }, periodKey, nowMs: boundary
      });
      assert.equal(next.accountingExpired, false);
      assert.equal(next.hero.tokens, nextPeriod.totalTokens);
    }
  }
});

test('a native-only session disappears when its live activity expires after rollover', () => {
  const endsAt = '2026-12-01T00:00:00Z';
  const observedAt = '2026-11-30T23:59:40Z';
  const leaseEnd = Date.parse(observedAt) + 30_000;
  const session = {
    client: 'antigravity', sessionId: 'acp', native: true, totalTokens: 0, lastUsedAt: observedAt,
    liveActivity: { state: 'running', observedAt }
  };
  const periods = { today: { totalTokens: 50 }, month: { totalTokens: 50 } };
  const native = { 'antigravity:acp': session };
  const stats = {
    mode: 'sync', localDeviceId: 'a', periods, nativeSessions: { today: native, month: native },
    devices: [
      { deviceId: 'a', periods, periodWindows: { today: { endsAt }, month: { endsAt } } },
      { deviceId: 'b' }
    ]
  };
  for (const periodKey of ['today', 'month']) {
    const options = { stats, periodKey, selectedDeviceId: 'a' };
    const active = model.buildScopedOverview({ ...options, nowMs: leaseEnd - 1 });
    assert.equal(active.sessions[0]?.activityState, 'running');
    assert.equal(active.topology.endpoints[0]?.id, 'antigravity:acp');
    const expired = model.buildScopedOverview({ ...options, nowMs: leaseEnd });
    assert.deepEqual(expired.sessions, []);
    assert.deepEqual(expired.topology.endpoints, []);
  }
});

test('fleet keeps the verified aggregate when a zero-use device crosses its own boundary', () => {
  const endsAt = '2026-12-01T00:00:00Z';
  const nowMs = Date.parse(endsAt);
  for (const periodKey of ['today', 'month']) {
    const stats = {
      mode: 'sync', updatedAt: '2026-11-30T23:59:00Z', periods: { [periodKey]: { totalTokens: 100 } },
      devices: [
        { deviceId: 'mac', periods: { [periodKey]: { totalTokens: 0 } }, periodWindows: { [periodKey]: { endsAt } } },
        { deviceId: 'pc', periods: { [periodKey]: { totalTokens: 100 } },
          periodWindows: { [periodKey]: { endsAt: '2026-12-01T08:00:00Z' } } }
      ]
    };
    const all = model.buildScopedOverview({ stats, periodKey, nowMs });
    const mac = model.buildScopedOverview({ stats, periodKey, nowMs, selectedDeviceId: 'mac' });
    assert.equal(all.hero.accountingStatus, 'ready');
    assert.equal(all.hero.tokens, 100);
    assert.deepEqual(all.fleet.aggregateAccounting, { accountingStatus: 'ready', tokens: 100, hasShares: false });
    assert.deepEqual(mac.fleet.aggregateAccounting, all.fleet.aggregateAccounting);
    assert.equal(mac.hero.accountingStatus, 'unavailable');
    assert.equal(all.accountingWindows.get('mac').expired, true);
    assert.equal(all.accountingWindows.get('pc').expired, false);
    assert.ok(all.topology.devices.every(device => device.share === 0));
  }
});

test('zero-use local rollover expires native activity without withholding fleet accounting', () => {
  const endsAt = '2026-12-01T00:00:00Z';
  const observedAt = '2026-11-30T23:59:40Z';
  const leaseEnd = Date.parse(observedAt) + 30_000;
  const today = { totalTokens: 0 };
  const native = {
    client: 'antigravity', sessionId: 'acp', native: true, totalTokens: 0, lastUsedAt: observedAt,
    liveActivity: { state: 'running', observedAt }
  };
  const stats = {
    mode: 'sync', localDeviceId: 'a', periods: { today },
    nativeSessions: { today: { 'antigravity:acp': native } },
    devices: [{ deviceId: 'a', periods: { today }, periodWindows: { today: { endsAt } } }]
  };
  const options = { stats, periodKey: 'today' };
  const live = model.buildScopedOverview({ ...options, nowMs: leaseEnd - 1 });
  assert.equal(live.sessions[0]?.activityState, 'running');
  const expired = model.buildScopedOverview({ ...options, nowMs: leaseEnd });
  assert.equal(expired.hero.accountingStatus, 'ready');
  assert.equal(expired.hero.tokens, 0);
  assert.deepEqual(expired.sessions, []);
  assert.deepEqual(expired.topology.endpoints, []);
});

test('missing device History does not turn a known local aggregate into a device zero', () => {
  const nowMs = new Date(2026, 10, 27, 12).getTime();
  const stats = { mode: 'local', localDeviceId: 'a', devices: [{ deviceId: 'a' }] };
  const daily = [{ date: '2026-11-26', tokens: 100 }];
  const history = { daily, fixedPeriods: { historyTransportAvailable: true } };
  const options = { stats, history, nowMs, periodKey: 'yesterday' };
  const missing = model.buildScopedOverview(options);
  assert.equal(missing.hero.tokens, 100);
  assert.equal(missing.hero.accountingStatus, 'ready');
  assert.equal(missing.fleet.machines[0].accountingStatus, 'unavailable');
  assert.equal(missing.fleet.accountingComplete, false);
  assert.equal(missing.topology.devices[0].accountingStatus, 'unavailable');
  const ready = model.buildScopedOverview({
    ...options, history: { ...history, deviceHistories: [{ deviceId: 'a', historyAvailable: true, history: { daily } }] }
  });
  assert.equal(ready.fleet.machines[0].accountingStatus, 'ready');
  assert.equal(ready.fleet.machines[0].tokens, 100);
});

test('verified empty synced History keeps device zeroes available', () => {
  const devices = [{ deviceId: 'a' }, { deviceId: 'b' }];
  const view = model.buildScopedOverview({
    stats: { mode: 'sync', devices },
    history: {
      fixedPeriods: { historyTransportAvailable: true },
      deviceHistories: devices.map(device => ({ ...device, historyAvailable: true, history: { daily: [] } }))
    },
    selectedDeviceId: 'a',
    periodKey: 'yesterday'
  });
  assert.equal(view.fleet.accountingComplete, true);
  assert.equal(view.activeMachine.accountingStatus, 'ready');
  assert.equal(view.hero.accountingStatus, 'ready');
  assert.equal(view.hero.tokens, 0);
});

test('cold native periods withhold accounting until a source confirms a total', () => {
  for (const periodKey of ['today', 'month', 'allTime']) {
    const options = { periodKey };
    assert.equal(model.buildScopedOverview(options).hero.accountingStatus, 'unavailable');
    const known = model.buildScopedOverview({ ...options, stats: { periods: { [periodKey]: { totalTokens: 0 } } } });
    assert.equal(known.hero.accountingStatus, 'ready');
    assert.equal(known.hero.tokens, 0);
  }
  const retained = model.buildScopedOverview({
    periodKey: 'allTime',
    history: { daily: [{ date: '2026-11-26', tokens: 100 }] }
  });
  assert.equal(retained.hero.accountingStatus, 'partial');
  assert.equal(retained.hero.tokens, 100);
});

test('All Time fallback uses the uncapped History summary for aggregate and device totals', () => {
  const { normalizeHistory } = require('../../src/shared/history');
  const complete = normalizeHistory({ contributions: [
    { date: '2024-01-01', tokens: 90, cost: 9 },
    { date: '2026-11-26', tokens: 10, cost: 1 }
  ] }, { todayKey: '2026-11-27' });
  assert.equal(complete.daily.reduce((sum, day) => sum + day.tokens, 0), 10);
  const devices = [{ deviceId: 'mac' }, { deviceId: 'pc' }];
  const stats = { mode: 'sync', devices };
  const all = historyData => ({
    ...historyData,
    deviceHistories: [{ deviceId: 'mac', historyAvailable: true, history: historyData }]
  });
  for (const [history, tokens, status] of [
    [all(complete), 100, 'ready'],
    [all({ daily: [], summary: { totalTokens: 90, totalCost: 9, activeDaysComplete: false } }), 90, 'partial']
  ]) {
    for (const selectedDeviceId of ['all', 'mac']) {
      const view = model.buildScopedOverview({ stats, history, periodKey: 'allTime', selectedDeviceId });
      assert.equal(view.hero.tokens, tokens);
      assert.equal(view.hero.accountingStatus, status);
      assert.equal(view.fleet.aggregateAccounting.tokens, tokens);
      const mac = view.fleet.machines.find(machine => machine.deviceId === 'mac');
      assert.equal(mac.tokens, tokens);
      assert.equal(mac.accountingStatus, status);
    }
  }
  const local = model.buildScopedOverview({ periodKey: 'allTime', history: { daily: [{ date: '2026-11-26', tokens: 100 }] } });
  assert.equal(local.topology.devices[0].share, 0);
});

test('all-time History fallback preserves missing lifetime coverage', () => {
  const devices = [{ deviceId: 'mac' }, { deviceId: 'pc' }];
  for (const [daily, complete, expected, tokens] of [
    [[], false, 'unavailable', 0],
    [[{ date: '2026-11-26', tokens: 100 }], false, 'partial', 100],
    [[], true, 'ready', 0]
  ]) {
    const historyData = { daily, summary: { activeDaysComplete: complete } };
    const history = {
      ...historyData, fixedPeriods: { historyTransportAvailable: true },
      deviceHistories: devices.map(device => ({ ...device, historyAvailable: true, history: historyData }))
    };
    for (const selectedDeviceId of ['all', 'mac']) {
      const { hero } = model.buildScopedOverview({ stats: { devices }, history, periodKey: 'allTime', selectedDeviceId });
      assert.equal(hero.accountingStatus, expected);
      assert.equal(hero.tokens, tokens);
    }
  }
});

test('computeTokenAnatomy fails closed on unclassifiedTokens and computes cacheHitRate accurately', () => {
  const exact = model.computeTokenAnatomy({
    totalTokens: 1000,
    cacheReadTokens: 600,
    cacheWriteTokens: 100,
    outputTokens: 100,
    capabilities: { tokenComponents: true }
  });
  assert.equal(exact.cacheRead, 600);
  assert.equal(exact.cacheMiss, 200);
  assert.equal(exact.unclassified, 0);
  assert.equal(Math.round(exact.cacheHitRate * 100), 67);
  assert.deepEqual(exact.segments.map((s) => s.labelKey), [
    'dashboard.anatomy.input',
    'dashboard.anatomy.cacheRead',
    'dashboard.anatomy.cacheWrite',
    'dashboard.tooltip.output'
  ]);

  const partial = model.computeTokenAnatomy({
    totalTokens: 1000,
    cacheReadTokens: 300,
    outputTokens: 100,
    unclassifiedTokens: 400,
    capabilities: { tokenComponents: false }
  });
  assert.equal(partial.unclassified, 400);
  assert.equal(partial.cacheMiss, 200);
  assert.equal(partial.segments.find((s) => s.key === 'unclassified').tokens, 400);

  const mixed = { totalTokens: 1000, cacheReadTokens: 300, outputTokens: 100, capabilities: { tokenComponents: false } };
  assert.equal(model.computeTokenAnatomy(mixed).unclassified, 600);
  assert.equal(model.computeTokenAnatomy({ ...mixed, unclassifiedTokens: 0 }).cacheMiss, 600);
});

test('buildQuotaAccounts keys credits formatting off metric === credits across any provider', () => {
  const quotas = model.buildQuotaAccounts({
    limits: {
      providers: [
        {
          provider: 'openrouter',
          accountKey: 'or-1',
          windows: [{ kind: 'billing', metric: 'credits', label: 'Credits', remaining: 42.5, currency: 'USD', remainingPercent: 85 }]
        },
        {
          provider: 'claude',
          accountKey: 'cl-1',
          resetCredits: { availableCount: 2 },
          planLabel: 'pro 100',
          windows: [{ kind: 'session', label: 'Session', remainingPercent: 60, windowMinutes: 300, resetsAt: new Date(Date.now() + 90 * 60_000).toISOString() }]
        },
        {
          provider: 'antigravity',
          accountKey: 'ag-1',
          accountEmail: 'javis3@gmail.com',
          plan: 'pro',
          windows: [{ kind: 'session', label: 'Gemini', remainingPercent: 78 }]
        },
        {
          provider: 'antigravity',
          accountKey: 'ag-2',
          accountEmail: 'linus8@gmail.com',
          plan: 'ultra',
          windows: [{ kind: 'session', label: 'Gemini', remainingPercent: 45 }]
        }
      ]
    }
  }, { maskLimitAccountEmails: true }, Date.now());

  const or = quotas.find((q) => q.providerId === 'openrouter');
  const cl = quotas.find((q) => q.providerId === 'claude');
  const ags = quotas.filter((q) => q.providerId === 'antigravity');
  assert.ok(or);
  assert.equal(or.windows[0].isCredits, true);
  assert.equal(or.windows[0].creditsText, '$42.50');
  assert.ok(cl);
  assert.equal(cl.name, 'Claude');
  assert.equal(cl.plan, 'Pro 100');
  assert.equal(cl.resetCount, 2);
  assert.equal(cl.iconClass, 'home-list-mark row-icon row-icon-claude limit-icon');
  assert.ok(cl.windows[0].pacePercent >= 29 && cl.windows[0].pacePercent <= 31);
  assert.equal(ags.length, 2);
  assert.equal(ags[0].name, 'l***8@gmail.com');
  assert.equal(ags[0].plan, 'Ultra');
  assert.equal(ags[1].name, 'j***3@gmail.com');
  assert.equal(ags[1].plan, 'Pro');
});

test('buildLiveVelocityModel projects Edge Dock speed/burn telemetry and scopes to selected machine', () => {
  const now = 1_760_000_000_000;
  const sample = {
    speed: 140,
    burn: 8400,
    deviceCount: 2,
    idle: false,
    devices: [
      { id: 'mac-1', name: 'Mac', models: [{ model: 'claude-sonnet-4-5', speed: 80, burn: 4800 }] },
      { id: 'pc-2', name: 'Workstation', models: [{ model: 'gpt-5', speed: 60, burn: 3600 }] }
    ]
  };
  const rateSamples = [
    { at: now - 4000, speed: 90, burn: 5400 },
    { at: now - 1000, speed: 140, burn: 8400 }
  ];

  const fleetVel = model.buildLiveVelocityModel({ sample, rateSamples, rateMode: 'speed', selectedDeviceId: 'all', now });
  assert.equal(fleetVel.hasSample, true);
  assert.equal(fleetVel.primaryValue, 140);
  assert.equal(fleetVel.secondaryValue, 8400);
  assert.equal(fleetVel.points.length, 2);
  assert.equal(fleetVel.models.length, 2);

  const scopedBurn = model.buildLiveVelocityModel({ sample, rateSamples, rateMode: 'burn', selectedDeviceId: 'pc-2', now });
  assert.equal(scopedBurn.hasSample, true);
  assert.equal(scopedBurn.primaryValue, 3600);
  assert.equal(scopedBurn.secondaryValue, 60);
  assert.deepEqual(scopedBurn.models.map((m) => m.id), ['gpt-5']);
  assert.deepEqual(scopedBurn.models[0].deviceRates, [], 'one device needs no device label');
});

test('buildLiveVelocityModel keeps one row per model and names the devices it runs on', () => {
  const now = 1_760_000_000_000;
  const sample = {
    speed: 56,
    burn: 3360,
    deviceCount: 2,
    idle: false,
    devices: [
      { id: 'mac', name: 'macbook-m5', models: [{ model: 'gpt-6.2-sol', speed: 30, burn: 1800 }, { model: 'codex-auto-review', speed: 4, burn: 240 }] },
      { id: 'imac', name: 'imac-m1', models: [{ model: 'gpt-6.2-sol', speed: 22, burn: 1320 }] }
    ]
  };
  const vel = model.buildLiveVelocityModel({ sample, rateMode: 'speed', selectedDeviceId: 'all', now });
  assert.deepEqual(vel.models.map((m) => [m.id, m.value, m.deviceRates]), [
    ['gpt-6.2-sol', 52, [{ name: 'macbook-m5', value: 30 }, { name: 'imac-m1', value: 22 }]],
    ['codex-auto-review', 4, [{ name: 'macbook-m5', value: 4 }]]
  ]);

  const sameNames = model.buildLiveVelocityModel({
    sample: {
      speed: 30,
      devices: [
        { id: 'a', name: 'MacBook', models: [{ model: 'gpt-6.2-sol', speed: 20 }] },
        { id: 'b', name: 'MacBook', models: [{ model: 'gpt-6.2-sol', speed: 10 }] }
      ]
    },
    rateMode: 'speed',
    selectedDeviceId: 'all',
    now
  });
  assert.deepEqual(sameNames.models[0].deviceRates, [{ name: 'MacBook', value: 20 }, { name: 'MacBook', value: 10 }],
    'devices sharing a display name stay separate');

  const unattributed = model.buildLiveVelocityModel({
    sample: {
      speed: 30,
      devices: [
        { id: 'a', name: 'macbook-m5', models: [{ model: 'gpt-6.2-sol', speed: 20 }] },
        { id: 'b', name: 'imac-m1', speed: 10, models: [] }
      ]
    },
    rateMode: 'speed',
    selectedDeviceId: 'all',
    now
  });
  assert.deepEqual(unattributed.models[0].deviceRates, [{ name: 'macbook-m5', value: 20 }],
    'a second producing device without a model breakdown still labels the row');

  // The rate tracker lists only devices with a model breakdown and counts the rest.
  const trackerShape = model.buildLiveVelocityModel({
    sample: { speed: 30, deviceCount: 2, devices: [{ id: 'a', name: 'macbook-m5', models: [{ model: 'gpt-6.2-sol', speed: 20 }] }] },
    rateMode: 'speed',
    selectedDeviceId: 'all',
    now
  });
  assert.deepEqual(trackerShape.models[0].deviceRates, [{ name: 'macbook-m5', value: 20 }]);
});

test('isometricHeatmapSvg renders a CSP-safe 3D skyline sorted back-to-front with gradients and month labels', () => {
  const daily = usageCharts.computeHeatmapIntensities([
    { date: '2026-11-01', tokens: 1200, cost: 0.45 },
    { date: '2026-11-15', tokens: 24000, cost: 8.4 }
  ]);
  const heat = usageCharts.contribHeatmap(daily, { startDate: '2026-10-01', endDate: '2026-11-26', intensityKey: 'costIntensity' });
  const svg = model.isometricHeatmapSvg(heat, {
    monthLabel: (m) => m.label,
    metric: 'cost',
    uid: 'testIso'
  });

  assert.match(svg, /^<svg class="dash-heatmap dash-heatmap--iso"/);
  assert.match(svg, /class="iso-base-plate"/);
  assert.match(svg, /<linearGradient id="testIso-top-4"/);
  assert.match(svg, /class="iso-col lvl-4"[^>]*data-d="2026-11-15"/);
  assert.match(svg, /class="heat-month iso-month"[^>]*>2026-11<\/text>/);
  assert.doesNotMatch(svg, /\sstyle\s*=/i, '3D heatmap SVG must stay free of inline style attributes for CSP');
});

test('buildActivityInsights computes weekday rhythm, busiest day, and peak days with tool attribution', () => {
  const sampleDaily = [
    // 2026-11-23 is Monday, 2026-11-24 is Tuesday, 2026-11-25 is Wednesday
    { date: '2026-11-16', tokens: 1000, cost: 1.0, perClient: { codex: { tokens: 1000, cost: 1.0 } } },
    { date: '2026-11-23', tokens: 3000, cost: 3.0, perClient: {
      claude: { tokens: 1000, cost: 3.0 }, codex: { tokens: 2000, cost: 0 }
    } },
    { date: '2026-11-24', tokens: 5000, cost: 2.0, perClient: { antigravity: { tokens: 5000, cost: 2.0 } } },
    { date: '2026-11-25', tokens: 0, cost: 0 }
  ];

  const costInsights = model.buildActivityInsights(sampleDaily, { metric: 'cost', topLimit: 2 });
  assert.equal(costInsights.activeDays, 3);
  assert.equal(costInsights.busiestWeekday.dayOfWeek, 1); // Monday avg cost (1+3)/2 = 2.0 === Tuesday 2.0 (first max wins)
  assert.equal(costInsights.weekdays[1].avg, 2.0);
  assert.equal(costInsights.weekdays[2].avg, 2.0);
  assert.deepEqual(costInsights.peakDays.map((d) => d.date), ['2026-11-23', '2026-11-24']);
  assert.equal(costInsights.peakDays[0].topClient.id, 'claude');

  const tokenInsights = model.buildActivityInsights(sampleDaily, { metric: 'tokens', topLimit: 2 });
  assert.equal(tokenInsights.busiestWeekday.dayOfWeek, 2); // Tuesday avg tokens 5000 > Monday avg 2000
  assert.deepEqual(tokenInsights.peakDays.map((d) => d.date), ['2026-11-24', '2026-11-23']);
  assert.equal(tokenInsights.peakDays[0].topClient.id, 'antigravity');

  const emptyInsights = model.buildActivityInsights([], { metric: 'cost' });
  assert.equal(emptyInsights.activeDays, 0);
  assert.equal(emptyInsights.busiestWeekday, null);
  assert.deepEqual(emptyInsights.peakDays, []);
});

test('buildTopologyGraph links devices, workspaces, and sessions cleanly and falls back to tools -> models', () => {
  const nowIso = new Date().toISOString();
  const sessionOverview = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac-1',
      devices: [
        { deviceId: 'mac-1', displayName: 'MacBook M5', platform: 'darwin', deviceKind: 'laptop', periods: { today: { totalTokens: 6000, costUsd: 2.4, clients: { codex: 6000 } } } },
        { deviceId: 'imac-1', displayName: 'iMac M1', platform: 'darwin', deviceKind: 'desktop', periods: { today: { totalTokens: 2000, costUsd: 0.8, clients: { claude: 2000 } } } }
      ],
      periods: {
        today: {
          totalTokens: 8000,
          costUsd: 3.2,
          sessions: {
            'codex:live': { client: 'codex', projectLabel: 'Token Monitor', totalTokens: 6000, costUsd: 2.4, updatedAt: nowIso, lastUsedAt: nowIso, status: 'running', sourceDevice: { deviceId: 'mac-1' } },
            'claude:unassigned': { client: 'claude', totalTokens: 2000, costUsd: 0.8, lastUsedAt: '2026-01-01T00:00:00.000Z', sourceDevice: { deviceId: 'imac-1' } }
          }
        }
      }
    },
    periodKey: 'today',
    liveRatesByDevice: { 'mac-1': 72 }
  });

  const graph = sessionOverview.topology;
  assert.equal(graph.mode, 'sessions');
  assert.equal(graph.devices.length, 2);
  assert.equal(graph.hubs.length, 1);
  assert.equal(graph.endpoints.length, 2);
  assert.equal(graph.endpoints.find((ep) => ep.id === 'claude:unassigned').hubId, '');
  const liveEdge = graph.hubToEnd.find((e) => e.to === 'codex:live');
  assert.equal(liveEdge.active, true);
  assert.equal(liveEdge.liveRate, 72);

  const toolOverview = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac-1',
      devices: [
        { deviceId: 'mac-1', displayName: 'MacBook M5', periods: { allTime: { totalTokens: 9000, costUsd: 3.0, clients: { codex: 9000 } } } }
      ],
      periods: {
        allTime: {
          totalTokens: 9000,
          costUsd: 3.0,
          clients: { codex: 9000 },
          clientCosts: { codex: 3.0 },
          models: { 'gpt-6.2-sol': 9000 },
          modelCosts: { 'gpt-6.2-sol': 3.0 },
          clientModels: { codex: { 'gpt-6.2-sol': 9000 } }
        }
      }
    },
    periodKey: 'allTime'
  });

  assert.equal(toolOverview.topology.mode, 'tools');
  assert.equal(toolOverview.topology.hubs[0].toolId, 'codex');
  assert.equal(toolOverview.topology.endpoints[0].modelId, 'gpt-6.2-sol');
  assert.equal(toolOverview.topology.hubToEnd.length, 1);
  assert.equal(toolOverview.topology.hubToEnd[0].from, 'tool:codex');
  assert.equal(toolOverview.topology.hubToEnd[0].to, 'model:gpt-6.2-sol');
  assert.deepEqual(toolOverview.topology.totals, { devices: 1, hubs: 1, endpoints: 1 });
  assert.deepEqual(toolOverview.topology.overflow, { devices: 0, hubs: 0, endpoints: 0 });
});

test('buildTopologyGraph includes all 6+ devices and 9 sessions by default, and respects explicit caps without misattribution', () => {
  const devices = Array.from({ length: 6 }, (_, i) => ({
    deviceId: `dev-${i + 1}`,
    displayName: `Host ${i + 1}`,
    deviceKind: i % 2 === 0 ? 'laptop' : 'desktop',
    periods: { today: { totalTokens: (10 - i) * 1000, costUsd: (10 - i) * 0.5, clients: { codex: 1000 } } }
  }));
  const sessions = Array.from({ length: 9 }, (_, i) => ({
    key: `codex:s-${i + 1}`,
    title: `Session ${i + 1}`,
    client: 'codex',
    projectLabel: `Repo ${(i % 6) + 1}`,
    totalTokens: (20 - i) * 500,
    costUsd: 1.2,
    sourceDevice: { deviceId: i === 7 ? 'dev-6' : `dev-${(i % 4) + 1}` }
  })).reduce((acc, item) => {
    const { key, ...rest } = item;
    acc[key] = rest;
    return acc;
  }, {});

  const stats = {
    localDeviceId: 'dev-1',
    devices,
    periods: {
      today: {
        totalTokens: 45000,
        costUsd: 15,
        sessions
      }
    }
  };

  const full = model.buildScopedOverview({ stats, periodKey: 'today' }).topology;
  assert.deepEqual(full.counts, { devices: 6, hubs: 6, endpoints: 9, activeEdges: 0 });
  assert.deepEqual(full.totals, { devices: 6, hubs: 6, endpoints: 9 });
  assert.deepEqual(full.overflow, { devices: 0, hubs: 0, endpoints: 0 });
  assert.ok(full.devToHub.some((edge) => edge.from === 'dev-6'), 'scrollable default includes 6th device edges directly');

  const compact = model.buildScopedOverview({
    stats,
    periodKey: 'today',
    topology: { maxDevices: 4, maxHubs: 4, maxEndpoints: 5 }
  }).topology;
  assert.deepEqual(compact.counts, { devices: 4, hubs: 4, endpoints: 5, activeEdges: 0 });
  assert.deepEqual(compact.totals, { devices: 6, hubs: 6, endpoints: 9 });
  assert.deepEqual(compact.overflow, { devices: 2, hubs: 2, endpoints: 4 });
  assert.equal(
    compact.endpoints.some((ep) => ep.raw?.sourceDevice?.deviceId === 'dev-6' && ep.deviceId === 'dev-1'),
    false,
    'sessions from a hidden device must not misattribute onto devices[0]'
  );
});

test('dashboard session resolution honors sessionWithActivity overlays and projects resumed active sessions into today with zero accounting', () => {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  // 1. Live activity overlay overrides raw transcript recency
  const overlayOverview = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac-1',
      devices: [
        { deviceId: 'mac-1', displayName: 'Mac', periods: { today: { totalTokens: 2000, costUsd: 1.0, clients: { codex: 2000 } } } }
      ],
      periods: {
        today: {
          totalTokens: 2000,
          costUsd: 1.0,
          sessions: {
            'codex:overridden-idle': {
              client: 'codex',
              projectLabel: 'proj-idle',
              totalTokens: 1200,
              lastUsedAt: nowIso,
              sourceDevice: { deviceId: 'mac-1' }
            },
            'codex:overridden-waiting': {
              client: 'codex',
              projectLabel: 'proj-wait',
              totalTokens: 800,
              lastUsedAt: new Date(now - 60 * 60 * 1000).toISOString(),
              sourceDevice: { deviceId: 'mac-1' }
            }
          },
          sessionActivity: {
            'codex:overridden-idle': { state: 'idle', observedAt: nowIso },
            'codex:overridden-waiting': { state: 'waiting', observedAt: nowIso }
          }
        }
      }
    },
    periodKey: 'today',
    nowMs: now
  });

  const idleSession = overlayOverview.sessions.find((s) => s.key === 'codex:overridden-idle');
  const waitSession = overlayOverview.sessions.find((s) => s.key === 'codex:overridden-waiting');
  assert.equal(idleSession.activityState, 'idle');
  assert.equal(idleSession.isActive, false);
  assert.equal(waitSession.activityState, 'waiting');
  assert.equal(waitSession.isActive, true);
  assert.equal(overlayOverview.fleet.fleetTotals.activeSessions, 1);

  // 2. Cross-day resumed Antigravity turn appears as active with zero tokens in today only
  const baseStats = {
    localDeviceId: 'mac-1',
    devices: [
      {
        deviceId: 'mac-1',
        displayName: 'Mac',
        periods: {
          today: { totalTokens: 1000, costUsd: 0.4, clients: { codex: 1000 } },
          yesterday: { totalTokens: 2000, costUsd: 0.8, clients: { antigravity: 2000 } }
        }
      }
    ],
    periods: {
      today: {
        totalTokens: 1000,
        costUsd: 0.4,
        sessions: {
          'codex:today-1': {
            client: 'codex',
            projectLabel: 'today-repo',
            totalTokens: 1000,
            costUsd: 0.4,
            lastUsedAt: nowIso,
            turnEnded: true,
            sourceDevice: { deviceId: 'mac-1' }
          }
        }
      },
      yesterday: {
        totalTokens: 2000,
        costUsd: 0.8,
        sessions: {}
      },
      month: {
        totalTokens: 60000,
        costUsd: 15,
        sessions: {
          'antigravity:resumed-running': {
            client: 'antigravity',
            title: 'Resumed AG Task',
            projectLabel: 'Token Monitor',
            latestModel: 'gemini-3-pro',
            totalTokens: 50000,
            costUsd: 12.5,
            unpricedTokens: 4000,
            lastUsedAt: nowIso,
            turnEnded: false,
            sourceDevice: { deviceId: 'mac-1' }
          },
          'antigravity:resumed-finished': {
            client: 'antigravity',
            title: 'Finished AG Task',
            totalTokens: 9000,
            costUsd: 2.1,
            lastUsedAt: nowIso,
            turnEnded: true,
            sourceDevice: { deviceId: 'mac-1' }
          }
        }
      }
    }
  };

  const todayOverview = model.buildScopedOverview({ stats: baseStats, periodKey: 'today', nowMs: now });
  const resumedRow = todayOverview.sessions.find((s) => s.key === 'antigravity:resumed-running');
  assert.ok(resumedRow, 'resumed running Antigravity session projects into today');
  assert.equal(resumedRow.activityState, 'running');
  assert.equal(resumedRow.totalTokens, 0);
  assert.equal(resumedRow.costUsd, 0);
  assert.equal(resumedRow.unpricedTokens, 0);
  assert.equal(resumedRow.resumedFromPriorPeriod, true);
  assert.equal(todayOverview.hero.tokens, 1000, 'prior-day tokens do not leak into today hero');
  assert.equal(todayOverview.sessions.some((s) => s.key === 'antigravity:resumed-finished'), false);
  assert.equal(todayOverview.fleet.fleetTotals.activeSessions, 1);
  assert.equal(todayOverview.topology.hubToEnd.find((e) => e.to === 'antigravity:resumed-running')?.active, true);

  // Yesterday must not inherit today/resumed live projections
  const yesterdayOverview = model.buildScopedOverview({ stats: baseStats, periodKey: 'yesterday', nowMs: now });
  assert.equal(yesterdayOverview.sessions.some((s) => s.key === 'antigravity:resumed-running'), false);

  // Once today records new usage for the same key, today wins without duplication
  const statsWithTodayUsage = {
    ...baseStats,
    periods: {
      ...baseStats.periods,
      today: {
        ...baseStats.periods.today,
        totalTokens: 1300,
        sessions: {
          ...baseStats.periods.today.sessions,
          'antigravity:resumed-running': {
            client: 'antigravity',
            title: 'Resumed AG Task',
            projectLabel: 'Token Monitor',
            totalTokens: 300,
            costUsd: 0.12,
            lastUsedAt: nowIso,
            turnEnded: false,
            sourceDevice: { deviceId: 'mac-1' }
          }
        }
      }
    }
  };
  const settledOverview = model.buildScopedOverview({ stats: statsWithTodayUsage, periodKey: 'today', nowMs: now });
  const matches = settledOverview.sessions.filter((s) => s.key === 'antigravity:resumed-running');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].totalTokens, 300);
  assert.equal(matches[0].resumedFromPriorPeriod, false);
});

test('buildQuotaAccounts respects canonical limitProviderHiddenItems keys from limitUsageItemId', () => {
  const usageItems = require('../../src/shared/limits/usageItems');
  const sessionWin = { kind: 'session', label: 'Session', remainingPercent: 80 };
  const weeklyWin = { kind: 'weekly', label: 'Weekly', remainingPercent: 55 };
  const creditsWin = { kind: 'billing', label: 'Credits', metric: 'credits', remaining: 12.5, currency: 'USD' };

  const stats = {
    limits: {
      providers: [
        {
          provider: 'codex',
          accountKey: 'cx-1',
          windows: [sessionWin, weeklyWin, creditsWin]
        }
      ]
    }
  };
  const settings = {
    limitProviderHiddenItems: {
      codex: [
        usageItems.limitUsageItemId(sessionWin, 'codex'),
        'credits'
      ]
    }
  };

  const accounts = model.buildQuotaAccounts(stats, settings, Date.now());
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0].windows.map((w) => w.kind), ['weekly']);
});

test('missing period never substitutes sessions from today or month', () => {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const statsMissingYesterday = {
    localDeviceId: 'mac-1',
    devices: [{ deviceId: 'mac-1', displayName: 'MacBook', periods: { today: { totalTokens: 500 }, month: { totalTokens: 5000 } } }],
    periods: {
      today: {
        totalTokens: 500,
        sessions: { 'codex:t1': { client: 'codex', title: 'Today Session', totalTokens: 500, lastUsedAt: nowIso, sourceDevice: { deviceId: 'mac-1' } } }
      },
      month: {
        totalTokens: 5000,
        sessions: { 'codex:m1': { client: 'codex', title: 'Month Session', totalTokens: 5000, lastUsedAt: '2026-11-01T10:00:00.000Z', sourceDevice: { deviceId: 'mac-1' } } }
      }
    }
  };

  const ydayOverview = model.buildScopedOverview({ stats: statsMissingYesterday, periodKey: 'yesterday', nowMs: now });
  assert.equal(ydayOverview.sessions.length, 0);
  assert.equal(ydayOverview.fleet.machines[0].sessionCount, 0);

  // When today itself is missing while month has historical sessions, month sessions must not leak into today.
  const statsMissingToday = {
    localDeviceId: 'mac-1',
    devices: [{ deviceId: 'mac-1', displayName: 'MacBook', periods: { month: { totalTokens: 5000 } } }],
    periods: {
      month: {
        totalTokens: 5000,
        sessions: { 'codex:m1': { client: 'codex', title: 'Old Month Session', totalTokens: 5000, lastUsedAt: '2026-11-01T10:00:00.000Z', sourceDevice: { deviceId: 'mac-1' } } }
      }
    }
  };
  const todayOverview = model.buildScopedOverview({ stats: statsMissingToday, periodKey: 'today', nowMs: now });
  assert.equal(todayOverview.sessions.some((s) => s.key === 'codex:m1'), false);
});

test('buildLiveVelocityModel isolates sparkline history per selected device without leaking fleet aggregate points', () => {
  const now = 1_760_000_000_000;
  const sample = {
    speed: 140,
    burn: 8400,
    deviceCount: 2,
    idle: false,
    devices: [
      { id: 'mac-1', name: 'Mac', models: [{ model: 'claude-sonnet-4-5', speed: 80, burn: 4800 }] },
      { id: 'pc-2', name: 'Workstation', models: [{ model: 'gpt-5', speed: 60, burn: 3600 }] }
    ]
  };
  const fleetSamples = [
    { at: now - 4000, speed: 90, burn: 5400 },
    { at: now - 1000, speed: 140, burn: 8400 }
  ];

  // Unattributed fleet sample array must not be drawn when viewing a single machine.
  const noDeviceSeries = model.buildLiveVelocityModel({ sample, rateSamples: fleetSamples, rateMode: 'speed', selectedDeviceId: 'pc-2', now });
  assert.deepEqual(noDeviceSeries.points, []);

  // Device-scoped series should render its own sparkline.
  const withDeviceSeries = model.buildLiveVelocityModel({
    sample,
    rateSamples: fleetSamples,
    rateSamplesByDevice: {
      'pc-2': [
        { at: now - 5000, speed: 30, burn: 1800 },
        { at: now - 2000, speed: 60, burn: 3600 }
      ]
    },
    rateMode: 'speed',
    selectedDeviceId: 'pc-2',
    now
  });
  assert.equal(withDeviceSeries.points.length, 2);
  assert.ok(withDeviceSeries.points[0].y > withDeviceSeries.points[1].y);

  // Per-sample `.devices` metadata also projects cleanly per selected machine.
  const embeddedSamples = [
    { at: now - 5000, speed: 90, burn: 5400, devices: [{ id: 'mac-1', models: [{ speed: 90, burn: 5400 }] }] },
    { at: now - 2000, speed: 140, burn: 8400, devices: [{ id: 'mac-1', models: [{ speed: 80, burn: 4800 }] }, { id: 'pc-2', models: [{ speed: 60, burn: 3600 }] }] }
  ];
  const projectedSeries = model.buildLiveVelocityModel({ sample, rateSamples: embeddedSamples, rateMode: 'speed', selectedDeviceId: 'pc-2', now });
  assert.equal(projectedSeries.points.length, 1);
});

test('group composition counts each member once and ignores historical counters on zero-usage members', () => {
  const parent = { totalTokens: 80, raw: { inputTokens: 10, cacheReadTokens: 65, outputTokens: 5 } };
  const child = { totalTokens: 20, raw: { inputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 4, outputTokens: 2 } };
  const group = {
    totalTokens: 100, raw: parent.raw,
    groupRows: [parent, child, { totalTokens: 0, raw: { cacheReadTokens: 500 } }]
  };
  const anatomy = model.computeSessionGroupAnatomy(group);
  assert.deepEqual(anatomy.segments.map(s => [s.key, s.tokens, s.share]), [
    ['cacheMiss', 14, 0.14], ['cacheRead', 75, 0.75], ['cacheWrite', 4, 0.04], ['output', 7, 0.07]
  ]);
  assert.equal(model.computeSessionGroupAnatomy({ ...group, totalTokens: 99 }), null);
  assert.equal(model.computeSessionGroupAnatomy({ totalTokens: 0, groupRows: [{ totalTokens: 0 }] }), null);
  assert.equal(model.computeSessionGroupAnatomy({ ...group, groupRows: [parent, { totalTokens: 20 }] }), null);
  assert.equal(model.computeSessionGroupAnatomy({
    ...group, groupRows: [{ ...parent, totalTokens: 79 }, { ...child, totalTokens: 21 }]
  }), null);
});

test('computeSessionDetailAnatomy aggregates exchanges[].tokens from session:getDetail payloads', () => {
  const anatomy = model.computeSessionDetailAnatomy({
    found: true,
    totals: { totalTokens: 1000, costUsd: 0.4, exchangeCount: 2, turnCount: 2 },
    exchanges: [
      { tokens: { input: 100, cacheRead: 400, cacheWrite: 50, output: 150, total: 700 } },
      { tokens: { input: 50, cacheRead: 200, cacheWrite: 0, output: 50, total: 300 } }
    ]
  });
  assert.equal(anatomy.totalTokens, 1000);
  assert.equal(anatomy.cacheRead, 600);
  assert.equal(anatomy.cacheWrite, 50);
  assert.equal(anatomy.cacheMiss, 150);
  assert.equal(anatomy.output, 200);
  assert.equal(anatomy.unclassified, 0);
  assert.equal(anatomy.cacheHitRate, 600 / 800);
  assert.deepEqual(anatomy.segments.map(s => [s.key, s.tokens]), [
    ['cacheMiss', 150], ['cacheRead', 600], ['cacheWrite', 50], ['output', 200]
  ]);

  const fallback = model.computeSessionDetailAnatomy({
    found: true,
    totals: { totalTokens: 450, costUsd: 0, exchangeCount: 0, turnCount: 0 },
    exchanges: []
  });
  assert.equal(fallback.totalTokens, 450);
  assert.equal(fallback.unclassified, 450);
  assert.equal(fallback.segments[0].key, 'unclassified');
});

test('buildTopologyGraph tools mode does not fabricate device or model links for unattributed entries', () => {
  const overview = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac-1',
      devices: [
        { deviceId: 'mac-1', displayName: 'Mac', periods: { allTime: { totalTokens: 5000, costUsd: 1.5, clients: { codex: 5000 } } } },
        { deviceId: 'pc-2', displayName: 'Linux Box', periods: { allTime: { totalTokens: 1000, costUsd: 0.3 } } }
      ],
      periods: {
        allTime: {
          totalTokens: 6000,
          costUsd: 1.8,
          clients: { codex: 5000, claude: 1000 },
          clientModels: { codex: { 'gpt-6.2-sol': 5000 } },
          models: { 'gpt-6.2-sol': 5000, 'claude-sonnet-4-5': 1000 }
        }
      }
    },
    periodKey: 'allTime'
  });

  const graph = overview.topology;
  assert.equal(graph.mode, 'tools');
  assert.equal(graph.devToHub.some((e) => e.from === 'pc-2'), false, 'real device with no client attribution must not inherit fleet tools');
  assert.equal(graph.hubToEnd.some((e) => e.to === 'model:claude-sonnet-4-5'), false, 'unmapped models must not be attributed to hubs[0]');
});

test('buildQuotaAccounts normalizes CSV limitProviders and respects limitsEnabled: false', () => {
  const stats = {
    limits: {
      providers: [
        { provider: 'claude', accountKey: 'cl-1', windows: [{ kind: 'session', label: 'Session', remainingPercent: 80 }] },
        { provider: 'codex', accountKey: 'cx-1', windows: [{ kind: 'session', label: 'Session', remainingPercent: 45 }] }
      ]
    }
  };

  const onlyCodex = model.buildQuotaAccounts(stats, { limitProviders: 'codex' }, Date.now());
  assert.deepEqual(onlyCodex.map((a) => a.providerId), ['codex']);

  const noneSelected = model.buildQuotaAccounts(stats, { limitProviders: '' }, Date.now());
  assert.deepEqual(noneSelected, []);

  const masterOff = model.buildQuotaAccounts(stats, { limitsEnabled: false, limitProviders: 'claude,codex' }, Date.now());
  assert.deepEqual(masterOff, []);

  const settings = { limitProviders: 'claude,codex', homeLimitProviderOrder: 'claude,codex' };
  const quotaOrder = (dashboardQuotaProviderOrder) => model.buildQuotaAccounts(stats, {
    ...settings, dashboardQuotaProviderOrder
  }).map(account => account.providerId);
  assert.deepEqual(quotaOrder(undefined), ['codex', 'claude']);
  assert.deepEqual(quotaOrder('claude,codex'), ['claude', 'codex']);
  assert.deepEqual(quotaOrder(''), ['codex', 'claude']);
});

test('buildQuotaAccounts preserves MiMo expired plan metadata without fabricating zero percent', () => {
  const accounts = model.buildQuotaAccounts({
    limits: {
      providers: [
        {
          provider: 'mimo',
          accountKey: 'mimo-1',
          balance: { planStatus: 'expired' },
          windows: [{ kind: 'billing', label: 'Credits', metric: 'credits', remaining: 5.25, currency: 'USD' }]
        }
      ]
    }
  }, {}, Date.now());

  assert.equal(accounts.length, 1);
  const expiredWin = accounts[0].windows[0];
  assert.equal(expiredWin.planStatus, 'expired');
  assert.equal(expiredWin.showMeter, false);
  assert.equal(expiredWin.remainingPercent, null);
});

test('buildQuotaAccounts keeps anonymous Muse Web and Code distinguishable while honoring named slots', () => {
  const stats = {
    limits: {
      providers: [
        { provider: 'muse', source: 'cli', status: 'ok', windows: [{ kind: 'weekly', label: 'Weekly', remainingPercent: 20 }] },
        { provider: 'muse', source: 'web', status: 'ok', windows: [{ kind: 'weekly', label: 'Weekly', remainingPercent: 90 }] }
      ]
    }
  };
  const iconOnly = model.buildQuotaAccounts(stats, { limitProviders: 'muse' }, Date.now());
  assert.deepEqual(iconOnly.map((account) => account.name), ['Code', 'Web']);

  const withTitles = model.buildQuotaAccounts(stats, {
    limitProviders: 'muse',
    showHomeLimitProviderNames: true
  }, Date.now());
  assert.deepEqual(withTitles.map((account) => account.name), ['Muse · Code', 'Muse · Web']);

  const namedStats = {
    limits: {
      providers: [
        { provider: 'muse', source: 'cli', status: 'ok', windows: [{ kind: 'weekly', label: 'Weekly', remainingPercent: 20 }] },
        { provider: 'muse', source: 'web', accountKey: 'slot-1', accountDisplayName: 'Work', status: 'ok', windows: [{ kind: 'weekly', label: 'Weekly', remainingPercent: 90 }] }
      ]
    }
  };
  const named = model.buildQuotaAccounts(namedStats, {
    limitProviders: 'muse',
    showHomeLimitProviderNames: true
  }, Date.now());
  assert.deepEqual(named.map((account) => account.name), ['Muse · Code', 'Muse · Work']);
});

test('buildQuotaAccounts keeps unlimited DeepRelay allowances and shows their used counts', () => {
  const resetsMonthly = '2026-12-31T00:00:00.000Z';
  const resetsWeekly = '2026-12-24T00:00:00.000Z';
  const accounts = model.buildQuotaAccounts({
    limits: {
      providers: [{
        provider: 'deeprelay',
        status: 'ok',
        accountKey: 'dr-1',
        planLabel: 'Plus',
        windows: [
          { kind: 'billing', limitId: 'deeprelay-monthly-input', label: 'Monthly Input', detail: 'Unlimited', used: 0, showMeter: false, remainingPercent: null, resetsAt: resetsMonthly },
          { kind: 'billing', limitId: 'deeprelay-monthly-output', label: 'Monthly Output', detail: 'Unlimited', used: 500, showMeter: false, remainingPercent: null, resetsAt: resetsMonthly },
          { kind: 'weekly', limitId: 'deeprelay-weekly-input', label: 'Weekly Input', detail: 'Unlimited', used: 12000, showMeter: false, remainingPercent: null, resetsAt: resetsWeekly },
          { kind: 'weekly', limitId: 'deeprelay-weekly-output', label: 'Weekly Output', detail: 'Unlimited', used: 1, showMeter: false, remainingPercent: null, resetsAt: resetsWeekly }
        ]
      }]
    }
  }, { limitProviders: 'deeprelay' }, Date.now());

  assert.equal(accounts.length, 1);
  assert.deepEqual(
    accounts[0].windows.map((window) => window.label),
    ['Monthly Input', 'Monthly Output', 'Weekly Input', 'Weekly Output'],
  );
  assert.deepEqual(
    accounts[0].windows.map((window) => window.value),
    ['Unlimited · 0 used', 'Unlimited · 500 used', 'Unlimited · 12K used', 'Unlimited · 1 used'],
  );
  for (const window of accounts[0].windows) {
    assert.equal(window.showMeter, false);
    assert.equal(window.remainingPercent, null);
    assert.ok(window.resetsAt);
  }

  const jaAccounts = model.buildQuotaAccounts({
    limits: {
      providers: [{
        provider: 'deeprelay',
        status: 'ok',
        accountKey: 'dr-1',
        windows: [
          { kind: 'weekly', limitId: 'deeprelay-weekly-input', label: 'Weekly Input', detail: 'Unlimited', used: 12000, showMeter: false, remainingPercent: null, resetsAt: resetsWeekly }
        ]
      }]
    }
  }, { limitProviders: 'deeprelay', compactTokenUnits: 'localized', locale: 'ja' }, Date.now());
  assert.equal(jaAccounts[0].windows[0].value, 'Unlimited · 1.2万 used');
});

test('buildLiveVelocityModel computes exact per-device totals from real tracker samples including unattributed devices', () => {
  const { createLiveTokenRateGroupTracker } = require('../../src/electron/renderer/tokenRatePresentation');
  let now = 1_760_000_000_000;
  const baseDev1 = {
    timedOutputTokens: 0,
    timedTokens: 0,
    timedDurationMs: 0,
    modelThroughput: {
      'm-1': { timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0 },
      'm-2': { timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0 }
    }
  };
  const nextDev1 = {
    timedOutputTokens: 150,
    timedTokens: 600,
    timedDurationMs: 1000,
    modelThroughput: {
      'm-1': { timedOutputTokens: 150, timedTokens: 600, timedDurationMs: 1000 },
      'm-2': { timedOutputTokens: 150, timedTokens: 600, timedDurationMs: 1000 }
    }
  };
  const baseDev2 = { timedOutputTokens: 0, timedTokens: 0, timedDurationMs: 0 };
  const nextDev2 = { timedOutputTokens: 100, timedTokens: 400, timedDurationMs: 1000 };

  const fleetTracker = createLiveTokenRateGroupTracker({ now: () => now, activeMs: 12_000 });
  const dev1Tracker = createLiveTokenRateGroupTracker({ now: () => now, activeMs: 12_000 });
  const dev2Tracker = createLiveTokenRateGroupTracker({ now: () => now, activeMs: 12_000 });

  fleetTracker.observe([{ id: 'dev-1', name: 'Dev 1', period: baseDev1 }, { id: 'dev-2', name: 'Dev 2', period: baseDev2 }]);
  dev1Tracker.observe([{ id: 'dev-1', name: 'Dev 1', period: baseDev1 }]);
  dev2Tracker.observe([{ id: 'dev-2', name: 'Dev 2', period: baseDev2 }]);

  now += 1000;
  const fleetSample = fleetTracker.observe([{ id: 'dev-1', name: 'Dev 1', period: nextDev1 }, { id: 'dev-2', name: 'Dev 2', period: nextDev2 }]).sample;
  const dev1Sample = dev1Tracker.observe([{ id: 'dev-1', name: 'Dev 1', period: nextDev1 }]).sample;
  const dev2Sample = dev2Tracker.observe([{ id: 'dev-2', name: 'Dev 2', period: nextDev2 }]).sample;

  const deviceRateSamples = { 'dev-1': dev1Sample, 'dev-2': dev2Sample };
  const rateSamplesByDevice = {
    'dev-1': [{ at: dev1Sample.sampledAt, speed: dev1Sample.speed, burn: dev1Sample.burn }],
    'dev-2': [{ at: dev2Sample.sampledAt, speed: dev2Sample.speed, burn: dev2Sample.burn }]
  };

  const fleetVel = model.buildLiveVelocityModel({ sample: fleetSample, deviceRateSamples, rateSamplesByDevice, selectedDeviceId: 'all', now });
  assert.equal(fleetVel.primaryValue, 250);

  const dev1Vel = model.buildLiveVelocityModel({ sample: fleetSample, deviceRateSamples, rateSamplesByDevice, selectedDeviceId: 'dev-1', now });
  assert.equal(dev1Vel.hasSample, true);
  assert.equal(dev1Vel.primaryValue, 150);

  const dev2Vel = model.buildLiveVelocityModel({ sample: fleetSample, deviceRateSamples, rateSamplesByDevice, selectedDeviceId: 'dev-2', now });
  assert.equal(dev2Vel.hasSample, true);
  assert.equal(dev2Vel.primaryValue, 100);
  assert.equal(dev2Vel.points.length, 1);
});

test('buildScopedOverview dailyLedger leaves deltaPercent null across missing calendar days', () => {
  const overview = model.buildScopedOverview({
    history: {
      daily: [
        { date: '2026-11-10', tokens: 1000, cost: 1 },
        { date: '2026-11-25', tokens: 2000, cost: 2 },
        { date: '2026-11-26', tokens: 3000, cost: 3 }
      ]
    },
    periodKey: 'allTime'
  });

  const nov26 = overview.dailyLedger.find((r) => r.date === '2026-11-26');
  const nov25 = overview.dailyLedger.find((r) => r.date === '2026-11-25');
  const nov10 = overview.dailyLedger.find((r) => r.date === '2026-11-10');
  assert.equal(nov26.deltaPercent, 50);
  assert.equal(nov25.deltaPercent, null, 'Nov 25 compared to non-adjacent Nov 10 must not report a daily delta');
  assert.equal(nov10.deltaPercent, null);
});

test('synced topology and session scoping leave ambiguous and unproven sessions unassigned and never fabricate a local machine', () => {
  const { projectSessionDeviceStats } = require('../../src/electron/sessionDeviceSources');
  const nowIso = new Date().toISOString();
  const rawStats = {
    localDeviceId: 'mac-local',
    devices: [
      {
        deviceId: 'mac-local',
        displayName: 'MacBook',
        platform: 'darwin',
        periods: {
          today: {
            totalTokens: 3000,
            costUsd: 1.5,
            clients: { codex: 3000 },
            sessions: {
              'codex:shared': { client: 'codex', sessionId: 'shared', totalTokens: 500 },
              'codex:local-only': { client: 'codex', sessionId: 'local-only', totalTokens: 2500 }
            }
          }
        }
      },
      {
        deviceId: 'linux-remote',
        displayName: 'Linux Box',
        platform: 'linux',
        periods: {
          today: {
            totalTokens: 500,
            costUsd: 0.2,
            clients: { codex: 500 },
            sessions: {
              'codex:shared': { client: 'codex', sessionId: 'shared', totalTokens: 500 }
            }
          }
        }
      }
    ],
    periods: {
      today: {
        totalTokens: 3900,
        costUsd: 1.9,
        clients: { codex: 3900 },
        sessions: {
          'codex:shared': { client: 'codex', sessionId: 'shared', projectLabel: 'SharedRepo', totalTokens: 1000, costUsd: 0.5, lastUsedAt: nowIso },
          'codex:explicit-ambig': { client: 'codex', sessionId: 'explicit-ambig', projectLabel: 'AmbigRepo', totalTokens: 400, costUsd: 0.2, lastUsedAt: nowIso, sourceDevice: { ambiguous: true } },
          'codex:local-only': { client: 'codex', sessionId: 'local-only', projectLabel: 'LocalRepo', totalTokens: 2500, costUsd: 1.2, lastUsedAt: nowIso }
        }
      }
    }
  };

  const projected = projectSessionDeviceStats(rawStats, 'mac-local');
  assert.equal(projected.periods.today.sessions['codex:shared'].sourceDevice, undefined);
  assert.equal(projected.periods.today.sessions['codex:local-only'].sourceDevice?.deviceId, 'mac-local');

  const syncedSettings = { hubMode: 'client', hubUrl: 'https://hub.example', deviceId: 'mac-local' };
  const allOverview = model.buildScopedOverview({ stats: projected, periodKey: 'today', settings: syncedSettings });
  assert.equal(allOverview.topology.mode, 'sessions');
  const sharedEp = allOverview.topology.endpoints.find((e) => e.id === 'codex:shared');
  const ambigEp = allOverview.topology.endpoints.find((e) => e.id === 'codex:explicit-ambig');
  const localEp = allOverview.topology.endpoints.find((e) => e.id === 'codex:local-only');
  assert.equal(sharedEp?.deviceId, '', 'shared synced session without positive owner must remain unassigned');
  assert.equal(ambigEp?.deviceId, '', 'explicitly ambiguous session must remain unassigned');
  assert.equal(localEp?.deviceId, 'mac-local');
  assert.equal(allOverview.topology.devToHub.some((e) => e.to === 'ws:sharedrepo' || e.to === 'ws:ambigrepo'), false);
  assert.equal(allOverview.topology.devToHub.some((e) => e.from === 'mac-local' && e.to === 'ws:localrepo'), true);

  const localOverview = model.buildScopedOverview({
    stats: projected,
    periodKey: 'today',
    selectedDeviceId: 'mac-local',
    settings: syncedSettings
  });
  assert.deepEqual(localOverview.sessions.map((s) => s.key), ['codex:local-only']);

  const syncedNoDevices = model.buildScopedOverview({
    stats: { localDeviceId: 'mac-local', devices: [], periods: { today: { totalTokens: 500, sessions: {} } } },
    periodKey: 'today',
    settings: syncedSettings
  });
  assert.deepEqual(syncedNoDevices.topology.devices, [], 'synced view with no devices must not fabricate a local node');
});

test('fleet and topology agree on shared running sessions, remote-only local badges, and local mode with saved hubUrl', () => {
  const { projectSessionDeviceStats } = require('../../src/electron/sessionDeviceSources');
  const nowIso = new Date().toISOString();

  // 1. Shared running session leaves mac-local fleet summary free of unowned active agent/workspace
  const sharedRunningRaw = {
    localDeviceId: 'mac-local',
    devices: [
      {
        deviceId: 'mac-local',
        displayName: 'MacBook',
        platform: 'darwin',
        periods: {
          today: {
            totalTokens: 1000,
            costUsd: 0.5,
            clients: { codex: 1000 },
            sessions: { 'codex:shared': { client: 'codex', sessionId: 'shared', totalTokens: 500 } }
          }
        }
      },
      {
        deviceId: 'linux-remote',
        displayName: 'Linux Box',
        platform: 'linux',
        periods: {
          today: {
            totalTokens: 500,
            costUsd: 0.25,
            clients: { codex: 500 },
            sessions: { 'codex:shared': { client: 'codex', sessionId: 'shared', totalTokens: 500 } }
          }
        }
      }
    ],
    periods: {
      today: {
        totalTokens: 1500,
        costUsd: 0.75,
        clients: { codex: 1500 },
        sessions: {
          'codex:shared': {
            client: 'codex',
            sessionId: 'shared',
            projectLabel: 'SharedWorkspace',
            totalTokens: 1000,
            status: 'running',
            lastUsedAt: nowIso
          }
        }
      }
    }
  };
  const sharedProjected = projectSessionDeviceStats(sharedRunningRaw, 'mac-local');
  const sharedOverview = model.buildScopedOverview({
    stats: sharedProjected,
    periodKey: 'today',
    settings: { hubMode: 'client', hubUrl: 'https://hub.example', deviceId: 'mac-local' },
    nowMs: Date.parse(nowIso)
  });
  const macMachine = sharedOverview.fleet.machines.find((m) => m.deviceId === 'mac-local');
  assert.equal(macMachine.activeSessionCount, 0, 'fleet mac summary must not count shared unowned running session');
  assert.equal(macMachine.sessionCount, 0);
  assert.equal(macMachine.activeWorkspace, '');
  assert.equal(sharedOverview.topology.endpoints.find((e) => e.id === 'codex:shared')?.deviceId, '');

  // 2. Single remote machine + local native session never marks remote machine local or routes native session through it
  const remoteWithNative = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac-local',
      devices: [
        { deviceId: 'linux-remote', displayName: 'Linux Box', platform: 'linux', periods: { today: { totalTokens: 400, clients: { codex: 400 } } } }
      ],
      nativeSessions: {
        today: {
          'reasonix:n1': {
            client: 'reasonix',
            sessionId: 'n1',
            projectLabel: 'LocalNative',
            totalTokens: 300,
            lastUsedAt: nowIso
          }
        }
      },
      periods: {
        today: { totalTokens: 700, costUsd: 0.3, sessions: {} }
      }
    },
    periodKey: 'today',
    settings: { hubMode: 'client', hubUrl: 'https://hub.example', deviceId: 'mac-local' },
    statsMode: 'sync'
  });
  const remoteMachine = remoteWithNative.fleet.machines.find((m) => m.deviceId === 'linux-remote');
  assert.equal(remoteMachine.isLocal, false, 'single remote machine must not be labeled local');
  assert.equal(remoteWithNative.topology.devices.find((d) => d.id === 'linux-remote')?.isLocal, false);
  assert.equal(
    remoteWithNative.topology.devToHub.some((e) => e.from === 'linux-remote' && e.to === 'ws:localnative'),
    false,
    'local native session must not connect through remote machine'
  );

  // 3. Switched to Local Only while retaining saved hubUrl still attributes local last7 session cleanly
  const { rangeForSelection } = require('../../src/electron/renderer/fixedPeriodRanges');
  const now = Date.parse(nowIso);
  const localLast7Window = rangeForSelection('last7', { now });
  const localWithSavedUrl = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac-local',
      nativeRangeWindows: { last7: localLast7Window },
      devices: [
        { deviceId: 'mac-local', displayName: 'MacBook', platform: 'darwin', periods: { last7: { totalTokens: 500, clients: { codex: 500 } } } }
      ],
      periods: {
        last7: {
          totalTokens: 500,
          costUsd: 0.2,
          sessions: {
            'codex:l7': { client: 'codex', sessionId: 'l7', projectLabel: 'Local7Repo', totalTokens: 500, lastUsedAt: nowIso }
          }
        }
      }
    },
    periodKey: 'last7',
    nowMs: now,
    settings: { hubMode: 'local', hubUrl: 'https://hub.example', deviceId: 'mac-local' },
    statsMode: 'local'
  });
  assert.equal(localWithSavedUrl.isSynced, false);
  assert.equal(localWithSavedUrl.sessions[0]?.isLocalDevice, true);
  assert.equal(localWithSavedUrl.topology.endpoints[0]?.deviceId, 'mac-local');
});

test('Dashboard keeps reasoning effort on sessions and their Live Flow endpoints', () => {
  const nowMs = Date.parse('2026-11-28T12:00:00Z');
  const session = (client, sessionId, latestModel, metadata = {}) => ({
    client,
    sessionId,
    title: sessionId,
    projectLabel: 'Repo',
    latestModel,
    models: { [latestModel]: 100 },
    totalTokens: 100,
    lastUsedAt: new Date(nowMs).toISOString(),
    ...metadata
  });
  const overview = model.buildScopedOverview({
    nowMs,
    periodKey: 'today',
    stats: {
      localDeviceId: 'mac-1',
      periods: {
        today: {
          totalTokens: 400,
          sessions: {
            'codex:main': session('codex', 'main', 'gpt-6.2-sol', { reasoningEffort: 'high' }),
            'claude:parent': session('claude', 'parent', 'claude-sonnet-4-5', { reasoningEffort: 'medium' }),
            'claude:child': session('claude', 'child', 'claude-haiku-4-5', { parentClient: 'claude', parentSessionId: 'parent', reasoningEffort: 'low' }),
            'codex:legacy': session('codex', 'legacy', 'gpt-6.2-sol')
          }
        }
      }
    }
  });

  for (const [title, effort] of [['main', 'high'], ['parent', 'medium'], ['legacy', null]]) {
    const row = overview.sessions.find(sessionRow => sessionRow.title === title);
    assert.equal(row?.reasoningEffort, effort);
    assert.equal(overview.topology.endpoints.find(endpoint => endpoint.id === row.key)?.reasoningEffort, effort);
  }
});

test('Live Flow counts models across main runs independently of visible subagent branches', () => {
  const nowMs = Date.now();
  const run = (sessionId, latestModel, extra) => ({
    client: 'codex', sessionId, title: sessionId, projectLabel: 'Repo',
    latestModel, models: { [latestModel]: 100 }, totalTokens: 100, ...extra
  });
  for (const idle of [false, true]) {
    const time = nowMs - (idle ? 3_600_000 : 0);
    const lastUsedAt = new Date(time).toISOString();
    const sessions = {
      'codex:old': run('old', 'earlier', { t3ThreadId: 'thread', lastUsedAt: new Date(time - 30000).toISOString() }),
      'codex:main': run('main', 'current', { t3ThreadId: 'thread', lastUsedAt }),
      'codex:child': run('child', 'helper', { parentSessionId: 'main', lastUsedAt, models: { helper: 90, earlier: 10 } })
    };
    const { topology } = model.buildScopedOverview({
      nowMs, periodKey: 'today', stats: { localDeviceId: 'mac', periods: { today: { totalTokens: 300, sessions } } }
    });
    const [card] = model.buildTopologyFlowView(topology).endpoints;
    assert.equal(card.branches, idle ? 0 : 1);
    assert.equal(card.mainModelLabel, 'current +1');
    assert.equal(card.modelLabel, 'current +2');
    assert.equal(card.totalTokens, 300);
  }
});

test('buildSessionList folds subagents, background reviews, and Grok Bot runs while preserving Fleet and Topology parity', () => {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const earlierIso = new Date(now - 60_000).toISOString();

  const stats = {
    localDeviceId: 'mac-1',
    devices: [
      { deviceId: 'mac-1', displayName: 'MacBook', platform: 'darwin', periods: { today: { totalTokens: 6000, costUsd: 3.0, clients: { antigravity: 4500, codex: 1000, cursor: 500 } } } },
      { deviceId: 'linux-2', displayName: 'Linux Box', platform: 'linux', periods: { today: { totalTokens: 400, costUsd: 0.2, clients: { codex: 400 } } } }
    ],
    periods: {
      today: {
        totalTokens: 6400,
        costUsd: 3.2,
        clients: { antigravity: 4500, codex: 1400, cursor: 500 },
        sessions: {
          'antigravity:parent-1': {
            client: 'antigravity',
            sessionId: 'parent-1',
            title: 'Parent Orchestrator',
            projectLabel: 'Token Monitor',
            latestModel: 'gemini-3-pro',
            models: { 'gemini-3-pro': 2000 },
            totalTokens: 2000,
            costUsd: 1.0,
            lastUsedAt: earlierIso,
            turnEnded: true,
            sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
          },
          'antigravity:child-1': {
            client: 'antigravity',
            sessionId: 'child-1',
            title: 'Worker Alpha',
            projectLabel: 'Token Monitor',
            parentClient: 'antigravity',
            parentSessionId: 'parent-1',
            latestModel: 'gemini-3-flash',
            models: { 'gemini-3-flash': 1500 },
            totalTokens: 1500,
            costUsd: 0.75,
            lastUsedAt: nowIso,
            turnEnded: false,
            sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
          },
          'antigravity:child-2': {
            client: 'antigravity',
            sessionId: 'child-2',
            title: 'Worker Beta',
            projectLabel: 'Token Monitor',
            parentClient: 'antigravity',
            parentSessionId: 'parent-1',
            latestModel: 'claude-sonnet-4-5',
            models: { 'claude-sonnet-4-5': 1000 },
            totalTokens: 1000,
            costUsd: 0.5,
            lastUsedAt: earlierIso,
            turnEnded: true,
            sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
          },
          'codex:rev-1': {
            client: 'codex',
            sessionId: 'rev-1',
            sessionKind: 'background-review',
            projectLabel: 'RepoA',
            latestModel: 'gpt-6.2-sol',
            totalTokens: 1000,
            costUsd: 0.5,
            lastUsedAt: nowIso,
            turnEnded: true,
            sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
          },
          'codex:rev-2': {
            client: 'codex',
            sessionId: 'rev-2',
            sessionKind: 'background-review',
            projectLabel: 'RepoB',
            latestModel: 'gpt-6.2-sol',
            totalTokens: 400,
            costUsd: 0.2,
            lastUsedAt: earlierIso,
            turnEnded: true,
            sourceDevice: { deviceId: 'linux-2', name: 'Linux Box' }
          },
          'cursor:grok-1': {
            client: 'cursor',
            sessionId: 'grok-1',
            latestModel: 'grok-bot-1',
            models: { 'grok-bot-1': 500 },
            totalTokens: 500,
            costUsd: 0.25,
            lastUsedAt: earlierIso,
            sourceDevice: { deviceId: 'mac-1', name: 'MacBook' }
          },
          'reasonix:synth-1': {
            client: 'reasonix',
            sessionId: 'reasonix-stats:hidden',
            totalTokens: 9999,
            lastUsedAt: nowIso
          }
        }
      }
    }
  };

  const overview = model.buildScopedOverview({
    stats,
    periodKey: 'today',
    nowMs: now,
    sessionLabels: {
      subagent: 'Subagent',
      subagentCount: (c) => `${c} subagents`,
      backgroundReviews: 'Codex Auto Review',
      backgroundReviewCount: (c) => `${c} background runs`,
      grokBot: 'Grok Bot',
      grokBotCount: (c) => `${c} activity records`
    }
  });

  // Only 3 top-level rows: parent subagent group, Codex Auto Review, Grok Bot (Reasonix synthetic row excluded)
  assert.equal(overview.sessions.length, 3);
  const parentGroup = overview.sessions.find((s) => s.subagentGroup);
  assert.ok(parentGroup, 'parent + 2 children should fold into one subagent group');
  assert.equal(parentGroup.title, 'Parent Orchestrator');
  assert.equal(parentGroup.totalTokens, 4500);
  assert.equal(parentGroup.costUsd, 2.25);
  assert.equal(parentGroup.subagentCount, 2);
  assert.equal(parentGroup.modelLabel, 'gemini-3-pro +2');
  assert.equal(parentGroup.isActive, true, 'running child propagates running state onto parent group');
  assert.equal(parentGroup.groupRows.length, 3);
  assert.equal(parentGroup.sourceDevice?.deviceId, 'mac-1');

  const reviewGroup = overview.sessions.find((s) => s.groupKind === 'background-review');
  assert.ok(reviewGroup);
  assert.equal(reviewGroup.title, 'Codex Auto Review');
  assert.equal(reviewGroup.totalTokens, 1400);
  assert.equal(reviewGroup.groupCount, 2);
  assert.equal(reviewGroup.projectLabel, '', 'multi-workspace synthetic group leaves projectLabel empty');
  assert.equal(reviewGroup.sourceDevice, null, 'multi-device synthetic group leaves sourceDevice null');

  const grokGroup = overview.sessions.find((s) => s.groupKind === 'grok-bot');
  assert.ok(grokGroup);
  assert.equal(grokGroup.title, 'Grok Bot');
  assert.equal(grokGroup.groupCount, 1);
  assert.equal(grokGroup.sourceDevice?.deviceId, 'mac-1', 'single-owner synthetic group preserves owner device');

  const mac = overview.fleet.machines.find((m) => m.deviceId === 'mac-1');
  assert.equal(mac.activeSessionCount, 1, 'fleet active count reflects folded parent group rather than individual children');
  assert.equal(mac.sessionCount, 3, 'mac owns parent group + its review group + grok group');

  const ep = overview.topology.endpoints.find((e) => e.id === parentGroup.key);
  assert.ok(ep);
  assert.equal(ep.subagentCount, 2);
  assert.equal(ep.modelLabel, 'gemini-3-pro +2');

  // Conversations are the list's top-level rows; automated groups are not conversations.
  const { status, conversations } = overview.sessionSummary;
  assert.deepEqual({ status, conversations }, { status: 'ready', conversations: 1 });
  const antigravity = overview.tools.find((row) => row.id === 'antigravity');
  assert.equal(antigravity.sessionCount, 1);
  const codex = overview.tools.find((row) => row.id === 'codex');
  assert.equal(codex.sessionCount, undefined, 'automated runs alone give a tool no conversations');
});

test('session summary counts only complete session lists', () => {
  const now = Date.now();
  const lastUsedAt = new Date(now).toISOString();
  const session = (id) => ({ client: 'claude', sessionId: id, totalTokens: 10, lastUsedAt, title: id });
  const today = (sessions) => ({ totalTokens: 20, clients: { claude: 20 }, ...(sessions ? { sessions } : {}) });
  const summary = (stats) => model.buildScopedOverview({ stats, periodKey: 'today', nowMs: now }).sessionSummary;

  const complete = summary({ periods: { today: today({ 'claude:a': session('a'), 'claude:b': session('b') }) } });
  assert.equal(complete.status, 'ready');
  assert.equal(complete.conversations, 2);

  const truncated = summary({
    periods: { today: today({ 'claude:a': session('a') }) },
    sessionDetailsOmitted: { today: 4 }
  });
  assert.equal(truncated.status, 'unavailable', 'a truncated list is not a floor: orphaned subagents can fold later');

  assert.equal(summary({ periods: { today: today(null) } }).status, 'unavailable');
  assert.equal(summary({ periods: { today: today({}) } }).status, 'unavailable', 'a Hub-normalized empty map with usage is not zero');
  assert.equal(summary({ periods: { today: { totalTokens: 0 } } }).status, 'ready', 'no usage is a real zero');
  assert.equal(summary(null).status, 'unavailable', 'a period not loaded yet is not a zero');
  assert.equal(summary({ periods: { today: { totalTokens: 0, costUsd: 2.5, sessions: {} } } }).status, 'unavailable',
    'cost-only usage without session rows is not a zero');

  const syncedAllTime = model.buildScopedOverview({
    stats: { mode: 'sync', periods: { allTime: { ...today({ 'claude:a': session('a') }) } } },
    periodKey: 'allTime',
    nowMs: now
  }).sessionSummary;
  assert.equal(syncedAllTime.status, 'unavailable', "synced all-time lists lack other devices' older sessions");

  const pending = model.buildScopedOverview({
    stats: { periods: { today: today({ 'claude:a': session('a') }) } },
    periodKey: 'today',
    sessionsPending: true,
    nowMs: now
  }).sessionSummary;
  assert.equal(pending.status, 'unavailable', 'a list still being pulled is not counted');

  const detailMissing = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac',
      devices: [
        { deviceId: 'mac', displayName: 'Mac', periods: { today: { totalTokens: 10, clients: { claude: 10 } } } },
        { deviceId: 'pc', displayName: 'PC', periods: { today: { totalTokens: 10, clients: { claude: 10 } } } }
      ],
      periods: { today: today({ 'claude:a': { ...session('a'), sourceDevice: { deviceId: 'mac', name: 'Mac' } } }) }
    },
    periodKey: 'today',
    nowMs: now
  }).sessionSummary;
  assert.equal(detailMissing.status, 'unavailable', 'a device with usage but no session rows leaves the count incomplete');

  const carriedOver = model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac',
      devices: [{ deviceId: 'pc', displayName: 'PC', periods: { today: { totalTokens: 10, clients: { claude: 10 } } } }],
      periods: {
        today: { totalTokens: 10, clients: { claude: 10 }, sessions: {} },
        month: { totalTokens: 50, sessions: { 'claude:old': { ...session('old'), totalTokens: 40, turnEnded: false, sourceDevice: { deviceId: 'pc', name: 'PC' } } } }
      }
    },
    periodKey: 'today',
    selectedDeviceId: 'pc',
    nowMs: now
  });
  assert.equal(carriedOver.sessions.length, 1, 'the still-running month session is carried into today');
  assert.equal(carriedOver.sessionSummary.status, 'unavailable', "a carried-over row does not stand in for today's missing detail");
});

test('a grouped conversation counts once under each tool it ran in', () => {
  const now = Date.now();
  const lastUsedAt = new Date(now).toISOString();
  const overview = model.buildScopedOverview({
    stats: {
      periods: {
        today: {
          totalTokens: 600,
          clients: { claude: 100, codex: 500 },
          sessions: {
            'claude:p': { client: 'claude', sessionId: 'p', totalTokens: 100, lastUsedAt, turnEnded: true, title: 'parent' },
            'codex:c': { client: 'codex', sessionId: 'c', parentClient: 'claude', parentSessionId: 'p', totalTokens: 500, lastUsedAt, turnEnded: true, title: 'child' }
          }
        }
      }
    },
    periodKey: 'today',
    nowMs: now
  });
  assert.equal(overview.sessionSummary.conversations, 1);
  const byId = Object.fromEntries(overview.tools.map((row) => [row.id, row.sessionCount]));
  assert.deepEqual(byId, { claude: 1, codex: 1 });
});

test('running sessions follow live activity rather than the selected period', () => {
  const now = Date.now();
  const running = { client: 'claude', sessionId: 'live', totalTokens: 10, lastUsedAt: new Date(now).toISOString(), turnEnded: false, title: 'live' };
  const stats = {
    localDeviceId: 'mac',
    devices: [{ deviceId: 'mac', displayName: 'Mac', periods: { today: { totalTokens: 10, clients: { claude: 10 } } } }],
    periods: {
      today: { totalTokens: 10, clients: { claude: 10 }, sessions: { 'claude:live': running } },
      month: { totalTokens: 10, clients: { claude: 10 }, sessions: { 'claude:live': running } },
      yesterday: { totalTokens: 0, sessions: {} }
    }
  };
  for (const periodKey of ['today', 'month', 'yesterday']) {
    assert.equal(model.buildScopedOverview({ stats, periodKey, nowMs: now }).runningSessions, 1, periodKey);
  }
  const yesterday = model.buildScopedOverview({ stats, periodKey: 'yesterday', nowMs: now });
  assert.deepEqual(yesterday.liveSessions.map((s) => s.key), ['claude:live'], 'the counted rows are returned for expiry scheduling');

  const noDevices = { periods: stats.periods };
  for (const periodKey of ['today', 'yesterday']) {
    assert.equal(model.buildScopedOverview({ stats: noDevices, periodKey, nowMs: now }).runningSessions, 1,
      `${periodKey} without device metadata`);
  }

  const review = (id, deviceId) => ({
    client: 'codex', sessionId: id, sessionKind: 'background-review', totalTokens: 10,
    lastUsedAt: new Date(now).toISOString(), turnEnded: false, sourceDevice: { deviceId, name: deviceId }
  });
  const twoDevices = {
    localDeviceId: 'mac',
    devices: ['mac', 'pc'].map((deviceId) => ({ deviceId, displayName: deviceId, periods: { today: { totalTokens: 10, clients: { codex: 10 } } } })),
    periods: {
      today: { totalTokens: 20, clients: { codex: 20 }, sessions: { 'codex:r1': review('r1', 'mac'), 'codex:r2': review('r2', 'pc') } },
      yesterday: { totalTokens: 0, sessions: {} }
    }
  };
  const todayRunning = model.buildScopedOverview({ stats: twoDevices, periodKey: 'today', nowMs: now }).runningSessions;
  assert.equal(todayRunning, 2);
  assert.equal(model.buildScopedOverview({ stats: twoDevices, periodKey: 'yesterday', nowMs: now }).runningSessions, todayRunning,
    'background runs on two devices count per device on every period');
});

test('work delegated to another device counts as one running session in the all-devices view', () => {
  const now = Date.now();
  const session = (sessionId, deviceId, extra = {}) => ({
    client: 'codex', sessionId, title: sessionId, totalTokens: 10, turnEnded: false,
    lastUsedAt: new Date(now).toISOString(), sourceDevice: { deviceId, name: deviceId }, ...extra
  });
  const parent = { parentClient: 'codex', parentSessionId: 'parent' };
  const stats = {
    localDeviceId: 'mac',
    devices: ['mac', 'pc'].map((deviceId) => ({ deviceId, displayName: deviceId, periods: { today: { totalTokens: 20, clients: { codex: 20 } } } })),
    periods: {
      today: {
        totalTokens: 40,
        clients: { codex: 40 },
        sessions: {
          'codex:parent': session('parent', 'mac'),
          'codex:h1': session('h1', 'pc', parent),
          'codex:h2': session('h2', 'pc', parent),
          'codex:own': session('own', 'pc')
        }
      },
      yesterday: { totalTokens: 0, sessions: {} }
    }
  };
  for (const periodKey of ['today', 'yesterday']) {
    assert.equal(model.buildScopedOverview({ stats, periodKey, nowMs: now }).runningSessions, 2, periodKey);
    assert.equal(model.buildScopedOverview({ stats, periodKey, selectedDeviceId: 'pc', nowMs: now }).runningSessions,
      model.buildScopedOverview({ stats, periodKey: 'today', nowMs: now }).fleet.machines.find((m) => m.deviceId === 'pc').activeSessionCount,
      `${periodKey} keeps the device's own count`);
  }
  const today = model.buildScopedOverview({ stats, periodKey: 'today', nowMs: now });
  assert.equal(today.sessions.filter((s) => s.isActive).length, 2, 'the session list shows the same number');

  // Another device can contradict a link, so a group in one device's list may be split in the full list.
  const idle = { turnEnded: true, lastUsedAt: new Date(now - 3 * 3600e3).toISOString() };
  const split = structuredClone(stats);
  split.periods.today.sessions = {
    'codex:x': session('x', 'mac', { t3ThreadId: 'tx' }),
    'codex:r3': session('r3', 'mac', { t3ThreadId: 'shared', parentClient: 'codex', parentSessionId: 'x', ...idle }),
    'codex:a': session('a', 'pc', { t3ThreadId: 'ta', t3ParentThreadId: 'tx', ...idle }),
    'codex:r1': session('r1', 'pc', { t3ThreadId: 'shared' }),
    'codex:r2': session('r2', 'pc', { t3ThreadId: 'shared', parentClient: 'codex', parentSessionId: 'a', ...idle })
  };
  const listed = model.buildScopedOverview({ stats: split, periodKey: 'today', nowMs: now }).sessions.filter((s) => s.isActive);
  assert.equal(listed.length, 2);
  for (const periodKey of ['today', 'yesterday']) {
    assert.equal(model.buildScopedOverview({ stats: split, periodKey, nowMs: now }).runningSessions, 2, `${periodKey} follows the full list's grouping`);
  }
});

test('buildScopedOverview keeps mixed-device subagent group unowned and splits Live Flow edges by member device', () => {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  const stats = {
    localDeviceId: 'dev-mac',
    devices: [
      { deviceId: 'dev-mac', displayName: 'Mac', platform: 'darwin', periods: { today: { totalTokens: 100, costUsd: 0.1, clients: { codex: 100 } } } },
      { deviceId: 'dev-pc', displayName: 'PC', platform: 'win32', periods: { today: { totalTokens: 900, costUsd: 0.9, clients: { codex: 900 } } } }
    ],
    periods: {
      today: {
        totalTokens: 1000,
        costUsd: 1.0,
        sessions: {
          'codex:p1': {
            client: 'codex',
            sessionId: 'p1',
            title: 'Mixed Parent',
            projectLabel: 'Token Monitor',
            latestModel: 'gpt-6.2-sol',
            models: { 'gpt-6.2-sol': 100 },
            totalTokens: 100,
            costUsd: 0.1,
            lastUsedAt: nowIso,
            turnEnded: true,
            sourceDevice: { deviceId: 'dev-mac', name: 'Mac' }
          },
          'codex:c1': {
            client: 'codex',
            sessionId: 'c1',
            title: 'Mixed Child',
            projectLabel: 'Token Monitor',
            parentClient: 'codex',
            parentSessionId: 'p1',
            latestModel: 'gpt-6.2-sol',
            models: { 'gpt-6.2-sol': 900 },
            totalTokens: 900,
            costUsd: 0.9,
            lastUsedAt: nowIso,
            turnEnded: false,
            sourceDevice: { deviceId: 'dev-pc', name: 'PC' }
          }
        }
      }
    }
  };

  const overview = model.buildScopedOverview({ stats, periodKey: 'today', nowMs: now });
  const mixedGroup = overview.sessions.find((s) => s.subagentGroup);
  assert.ok(mixedGroup);
  assert.equal(mixedGroup.totalTokens, 1000);
  assert.equal(mixedGroup.sourceDevice, null, 'mixed-device subagent group must not claim single owner');
  assert.equal(mixedGroup.deviceName, '');

  const ep = overview.topology.endpoints.find((e) => e.id === mixedGroup.key);
  assert.ok(ep);
  assert.equal(ep.deviceId, '');
  assert.deepEqual(ep.memberDeviceIds.sort(), ['dev-mac', 'dev-pc']);

  const macEdge = overview.topology.devToHub.find((e) => e.from === 'dev-mac' && e.to === 'ws:token monitor');
  const pcEdge = overview.topology.devToHub.find((e) => e.from === 'dev-pc' && e.to === 'ws:token monitor');
  assert.equal(macEdge?.tokens, 100, 'Mac-to-workspace edge should attribute only Mac member tokens');
  assert.equal(pcEdge?.tokens, 900, 'PC-to-workspace edge should attribute only PC member tokens');

  assert.deepEqual(overview.workspaces[0]?.devices?.slice().sort(), ['Mac', 'PC']);

  stats.periods.today.sessions['codex:c1'].projectLabel = 'Second';
  const split = model.buildScopedOverview({ stats, periodKey: 'today', nowMs: now });
  const expected = [['ws:second', 900, true], ['ws:token monitor', 100, false]];
  assert.deepEqual(split.topology.devToHub.map(e => [e.to, e.tokens, e.active]).sort(), expected);
  assert.deepEqual(split.topology.hubToEnd.map(e => [e.from, e.tokens, e.active]).sort(), expected);
  assert.deepEqual(split.topology.hubToEnd.map(e => [e.from, e.deviceIds]).sort(), [
    ['ws:second', ['dev-pc']], ['ws:token monitor', ['dev-mac']]
  ]);
  assert.deepEqual(split.workspaces.map(w => [w.name, w.activeSessionCount]).sort(), [
    ['Second', 1], ['Token Monitor', 0]
  ]);
  assert.deepEqual(split.topology.hubs.map(w => [w.id, w.activeSessionCount]).sort(), [
    ['ws:second', 1], ['ws:token monitor', 0]
  ]);
});

test('buildScopedOverview ignores stale selectedDeviceId when fleet shrinks to one surviving device', () => {
  const today = new Date().toISOString().slice(0, 10);
  const stats = {
    localDeviceId: 'dev-a',
    devices: [
      { deviceId: 'dev-a', displayName: 'Mac', platform: 'darwin', periods: { today: { totalTokens: 300, costUsd: 0.3 } } }
    ],
    periods: {
      today: { totalTokens: 300, costUsd: 0.3, sessions: {} }
    }
  };
  const history = {
    daily: [{ date: today, tokens: 900, cost: 0.9 }],
    deviceHistories: [
      { deviceId: 'dev-a', history: { daily: [{ date: today, tokens: 300, cost: 0.3 }] } }
    ]
  };

  const overview = model.buildScopedOverview({
    stats,
    history,
    periodKey: 'today',
    selectedDeviceId: 'dev-a'
  });
  assert.equal(overview.fleet.isFleetMode, false);
  assert.equal(overview.activeMachine, null, 'single-device fleet must not produce a machine-scoped activeMachine');
  assert.equal(overview.dailyLedger[0]?.tokens, 900, 'daily ledger must use aggregate tokens matching All Devices Trends');
});

test('buildTopologyGraph does not attribute duplicate-named Desktop workspace edges to an unowning device', () => {
  const nowIso = new Date().toISOString();
  const stats = {
    localDeviceId: 'dev-1',
    devices: [
      { deviceId: 'dev-1', displayName: 'Desktop', platform: 'win32', periods: { today: { totalTokens: 0, costUsd: 0 } } },
      { deviceId: 'dev-2', displayName: 'Desktop', platform: 'linux', periods: { today: { totalTokens: 100, costUsd: 0.1, clients: { codex: 100 } } } }
    ],
    periods: {
      today: {
        totalTokens: 100,
        costUsd: 0.1,
        sessions: {
          'codex:s1': {
            client: 'codex',
            sessionId: 's1',
            title: 'Remote Desktop Task',
            projectLabel: 'Repo',
            latestModel: 'gpt-6.2-sol',
            totalTokens: 100,
            costUsd: 0.1,
            lastUsedAt: nowIso,
            sourceDevice: { deviceId: 'dev-2', name: 'Desktop' }
          }
        }
      }
    }
  };

  const overview = model.buildScopedOverview({ stats, periodKey: 'today', settings: { hubMode: 'client' } });
  assert.equal(overview.topology.devToHub.length, 1);
  assert.equal(overview.topology.devToHub[0].from, 'dev-2');
  assert.equal(overview.topology.devToHub[0].tokens, 100);

  // Even when endpoints are omitted (workspace fallback path), duplicate display names must not manufacture a dev-1 edge
  const fallbackTopo = model.buildTopologyGraph({
    ...overview,
    sessions: [{ ...overview.sessions[0], key: 'first', projectLabel: 'Other', totalTokens: 200 }, ...overview.sessions]
  }, { maxEndpoints: 1 });
  assert.deepEqual(fallbackTopo.endpoints.map(endpoint => endpoint.id), ['first']);
  const repo = fallbackTopo.hubs.find(hub => hub.name === 'Repo');
  const repoEdges = fallbackTopo.devToHub.filter(edge => edge.to === repo.id);
  assert.deepEqual(repoEdges.map(edge => [edge.from, edge.tokens]), [['dev-2', 100]]);
});


test('a hidden zero-token session retains its edge without borrowing unrelated live activity', () => {
  const overview = {
    fleet: { machines: [{ deviceId: 'a', tokens: 40 }, { deviceId: 'b', tokens: 0, liveTokPerSec: 10 }] },
    sessions: [
      { key: 'a', projectLabel: 'Repo', sourceDevice: { deviceId: 'a' }, totalTokens: 40, isActive: true },
      { key: 'b', projectLabel: 'Repo', sourceDevice: { deviceId: 'b' }, totalTokens: 0 }
    ],
    workspaces: [{ name: 'Repo', tokens: 40, activeSessionCount: 1,
      deviceIds: ['a', 'b'], deviceTokens: { a: 40, b: 0 }, activeDeviceIds: ['a'] }],
    hero: { tokens: 40 }
  };
  const graph = model.buildTopologyGraph(overview, { maxEndpoints: 1 });
  assert.deepEqual(graph.endpoints.map(endpoint => endpoint.id), ['a']);
  assert.equal(graph.devToHub.find(edge => edge.from === 'a')?.tokens, 40);
  const hidden = graph.devToHub.find(edge => edge.from === 'b');
  assert.equal(hidden?.tokens, 0);
  assert.equal(hidden.active, false);
  assert.equal(hidden.liveRate, 0);
});

test('synced Week History fallback uses the published Monday calendar in an en-US dashboard', () => {
  const device = {
    deviceId: 'mac',
    periodWindows: { today: { key: '2026-11-23', endsAt: '2026-11-24T00:00:00Z' } },
    periods: { today: { totalTokens: 60 } }
  };
  const daily = [{ date: '2026-11-22', tokens: 40 }, { date: '2026-11-23', tokens: 60 }];
  const view = model.buildScopedOverview({
    stats: { mode: 'sync', devices: [device], periods: { today: { totalTokens: 60 } } },
    history: { daily, fixedPeriods: { historyTransportAvailable: true },
      deviceHistories: [{ deviceId: device.deviceId, historyAvailable: true, history: { daily } }] },
    periodKey: 'week', statsMode: 'sync', settings: { locale: 'en-US', syncWeekStartsOn: 1 },
    nowMs: Date.parse('2026-11-23T12:00:00Z')
  });
  assert.equal(view.hero.tokens, 60);
  assert.equal(view.fleet.machines[0].tokens, 60);
  assert.equal(view.sessionsIncomplete, true);
});


test('a synced fixed page keeps uncovered device History without counting covered devices twice', () => {
  const periodWindows = { today: { key: '2026-11-24', endsAt: '2026-11-25T00:00:00Z' } };
  const mac = { deviceId: 'mac', periodWindows, periods: { today: { totalTokens: 1 } } };
  const stats = { mode: 'sync', devices: [mac], periods: { today: { totalTokens: 1 } } };
  const history = {
    fixedPeriods: { historyTransportAvailable: true },
    deviceHistories: [['mac', 100000], ['pc', 200000]].map(([deviceId, tokens]) => ({
      deviceId, periodWindows, historyAvailable: true,
      history: { daily: [{ date: '2026-11-23', tokens, cost: 2, messages: 3, activeTimeMs: 1000, perClient: { codex: { tokens, cost: 2 } } }] }
    }))
  };
  const view = (snapshot, selectedDeviceId = 'all') => model.buildScopedOverview({
    stats: snapshot, selectedDeviceId, history, periodKey: 'yesterday', nowMs: Date.parse('2026-11-24T12:00:00Z')
  });
  assert.equal(view(stats).hero.tokens, 300000);

  const exact = {
    totalTokens: 110000, costUsd: 3, clients: { codex: 110000 },
    capabilities: { tokenComponents: true },
    clientCacheReads: { codex: 70000 }, clientOutputs: { codex: 10000 },
    projects: { repo: { label: 'Mac Repo', tokens: 110000 } },
    sessions: { 'codex:mac': { client: 'codex', sessionId: 'mac', totalTokens: 110000,
      projectLabel: 'Mac Repo', sourceDevice: { deviceId: 'mac' } } }
  };
  const paged = {
    ...stats, periods: { ...stats.periods, yesterday: exact },
    devices: [{ ...mac, periods: { ...mac.periods, yesterday: exact } }],
    syncedFixedPeriodDeviceWindows: { yesterday: { mac: { start: '2026-11-23', end: '2026-11-23' } } }
  };
  const overview = view(paged);
  assert.equal(overview.hero.tokens, 310000);
  assert.equal(overview.hero.cost, 5);
  assert.equal(overview.tools.find(row => row.id === 'codex').tokens, 310000);
  const combinedTool = model.attributionAnatomy(overview.periodData, 'client', 'codex');
  assert.equal(combinedTool.unclassified, 200000);
  assert.equal(combinedTool.cacheMiss, 30000);
  assert.equal(overview.sessionsIncomplete, true);
  assert.equal(overview.hero.messages, 6);
  assert.equal(overview.hero.activeTimeMs, 2000);
  assert.deepEqual(overview.sessions, []);
  assert.deepEqual(overview.workspaces, []);
  assert.equal(overview.fleet.machines.reduce((sum, row) => sum + row.tokens, 0), 310000);
  assert.equal(view(paged, 'pc').hero.tokens, 200000);
  const macView = view(paged, 'mac');
  assert.equal(macView.hero.tokens, 110000);
  assert.equal(macView.hero.messages, 3);
  assert.equal(macView.hero.activeTimeMs, 1000);
  assert.equal(macView.sessionsIncomplete, false);
  assert.equal(macView.sessions.length, 1);
  assert.deepEqual(macView.workspaces.map(row => row.name), ['Mac Repo']);

  history.deviceHistories.push({ deviceId: 'undated', historyAvailable: true,
    history: { daily: [{ date: '2026-11-23', tokens: 40000, cost: 1 }] } });
  assert.equal(view(paged).hero.tokens, 310000);
  assert.equal(view(paged, 'pc').hero.tokens, 200000);
  const unverifiedView = view(paged);
  assert.equal(unverifiedView.hero.accountingStatus, 'partial');
  assert.equal(view(paged, 'undated').hero.accountingStatus, 'unavailable');
  assert.equal(view(paged, 'pc').hero.accountingStatus, 'ready');
  assert.equal(view(paged, 'mac').hero.accountingStatus, 'ready');
  assert.equal(unverifiedView.sessionsIncomplete, true);
  assert.deepEqual(unverifiedView.sessions, []);
  assert.deepEqual(unverifiedView.workspaces, []);
  history.deviceHistories.pop();
  assert.deepEqual(exact.clients, { codex: 110000 });

  const fullPage = {
    ...paged,
    periods: { ...paged.periods, yesterday: { totalTokens: 330000 } },
    devices: [...paged.devices, { deviceId: 'pc', periods: { yesterday: { totalTokens: 220000 } } }],
    syncedFixedPeriodDeviceWindows: { yesterday: {
      ...paged.syncedFixedPeriodDeviceWindows.yesterday,
      pc: { start: '2026-11-23', end: '2026-11-23' }
    } }
  };
  assert.equal(view(fullPage).hero.tokens, 330000);
  assert.equal(view(fullPage).sessionsIncomplete, false);
  assert.equal(view(fullPage).hero.accountingStatus, 'ready');
  assert.equal(view(fullPage).hero.messages, 6);
  assert.equal(view(fullPage).hero.activeTimeMs, 2000);
});

test('activity-only uncovered History uses the device calendar or marks activity unavailable', () => {
  const stats = {
    mode: 'sync',
    devices: [{ deviceId: 'utc', periods: { yesterday: { totalTokens: 100 } } }],
    periods: { yesterday: { totalTokens: 100 } },
    syncedFixedPeriodDeviceWindows: { yesterday: { utc: { start: '2026-11-23', end: '2026-11-23' } } }
  };
  const tokyo = {
    deviceId: 'tokyo', historyAvailable: true,
    periodWindows: { timeZone: 'Asia/Tokyo', today: { key: '2026-11-25', endsAt: '2026-11-25T15:00:00Z' } },
    history: { daily: [
      { date: '2026-11-23', tokens: 0, messages: 2, activeTimeMs: 1000 },
      { date: '2026-11-24', tokens: 0, messages: 7, activeTimeMs: 4000 }
    ] }
  };
  const history = { fixedPeriods: { historyTransportAvailable: true }, deviceHistories: [
    { deviceId: 'utc', historyAvailable: true, history: { daily: [
      { date: '2026-11-23', tokens: 100, messages: 3, activeTimeMs: 1000 }
    ] } }, tokyo
  ] };
  const activity = (selectedDeviceId, snapshot = stats) => {
    const { hero } = model.buildScopedOverview({ stats: snapshot, history, periodKey: 'yesterday', selectedDeviceId,
      nowMs: Date.parse('2026-11-24T18:00:00Z') });
    return [hero.messages, hero.activeTimeMs];
  };
  assert.deepEqual(activity('tokyo'), [7, 4000]);
  assert.deepEqual(activity('all'), [10, 5000]);
  const cold = { mode: 'sync', devices: [], periods: {} };
  history.deviceHistories[0].periodWindows = { today: { key: '2026-11-24', endsAt: '2026-11-25T00:00:00Z' } };
  assert.deepEqual(activity('tokyo', cold), [7, 4000]);
  assert.deepEqual(activity('all', cold), [10, 5000]);

  delete tokyo.periodWindows;
  assert.deepEqual(activity('tokyo', cold), [null, null]);
  assert.deepEqual(activity('all', cold), [null, null]);
  assert.deepEqual(activity('utc', cold), [3, 1000]);
  assert.deepEqual(activity('tokyo'), [null, null]);
  assert.deepEqual(activity('all'), [null, null]);
  assert.deepEqual(activity('utc'), [3, 1000]);
});

test('fixed-period accounting distinguishes unavailable History from a verified zero', () => {
  const options = { stats: { mode: 'sync', devices: [] }, periodKey: 'yesterday' };
  assert.equal(model.buildScopedOverview(options).hero.accountingStatus, 'unavailable');
  const { hero } = model.buildScopedOverview({ ...options,
    history: { fixedPeriods: { historyTransportAvailable: true }, deviceHistories: [] }
  });
  assert.equal(hero.accountingStatus, 'ready');
  assert.equal(hero.tokens, 0);
});

test('a synced fixed period renders without totals while device History is pending or unavailable', () => {
  const stats = {
    mode: 'sync',
    devices: [{ deviceId: 'mac', periods: { today: { totalTokens: 60 } } }],
    periods: { today: { totalTokens: 60 } }
  };
  for (const history of [null, {
    daily: [{ date: '2026-11-23', tokens: 60 }],
    summary: { totalTokens: 60 },
    deviceHistories: [{ deviceId: 'mac', historyAvailable: false }]
  }]) {
    const view = model.buildScopedOverview({ stats, history, periodKey: 'week', statsMode: 'sync' });
    assert.equal(view.hero.tokens, 0);
    assert.equal(view.fleet.machines[0].tokens, 0);
    assert.equal(view.sessionsIncomplete, true);
    assert.deepEqual(view.tools, []);
  }
});


test('Today without Stats never substitutes unrestricted History totals', () => {
  const daily = [{ date: '2026-11-22', tokens: 900, perClient: { codex: { tokens: 900 } } }];
  const history = { daily, summary: { totalTokens: 900 } };
  const today = model.buildScopedOverview({ history, periodKey: 'today' });
  assert.equal(today.hero.tokens, 0);
  assert.deepEqual(today.tools, []);
  assert.equal(model.buildScopedOverview({ history, periodKey: 'allTime' }).hero.tokens, 900);
});

test('summary activity uses the selected calendar range and keeps missing metrics distinct from zero', () => {
  const history = {
    daily: [
      { date: '2026-10-30', activeTimeMs: 60000, messages: 2 },
      { date: '2026-11-01', activeTimeMs: 120000, messages: 4 },
      { date: '2026-11-23', activeTimeMs: 240000, messages: 8 },
      { date: '2026-11-24', activeTimeMs: 0, messages: 0 },
      { date: '2026-11-25', activeTimeMs: 480000, messages: 16 }
    ],
    summary: { activeTimeMs: 3600000, messages: 80 }
  };
  const options = {
    history,
    nowMs: new Date(2026, 10, 24, 12).getTime(),
    settings: { calendarLocale: 'en-GB' }
  };
  const activity = (periodKey, override) => {
    const { activeTimeMs, messages } = model.buildScopedOverview({ ...options, periodKey, ...override }).hero;
    return [activeTimeMs, messages];
  };
  assert.deepEqual(activity('today'), [0, 0]);
  assert.deepEqual(activity('yesterday'), [240000, 8]);
  assert.deepEqual(activity('week'), [240000, 8]);
  assert.deepEqual(activity('last7'), [240000, 8]);
  assert.deepEqual(activity('last30'), [420000, 14]);
  assert.deepEqual(activity('month'), [360000, 12]);
  assert.deepEqual(activity('allTime'), [3600000, 80]);
  assert.deepEqual(activity('today', { history: null }), [null, null]);
  const pendingToday = {
    stats: { periods: { today: { totalTokens: 900 } } },
    history: { ...history, daily: history.daily.filter(row => row.date !== '2026-11-24') }
  };
  assert.deepEqual(activity('week', pendingToday), [null, null]);
  assert.deepEqual(activity('month', pendingToday), [null, null]);
  assert.deepEqual(activity('yesterday', pendingToday), [240000, 8]);
  const pendingCostOnly = { ...pendingToday, stats: { periods: { today: { totalTokens: 0, costUsd: 1 } } } };
  assert.deepEqual(activity('week', pendingCostOnly), [null, null]);
  assert.deepEqual(activity('month', pendingCostOnly), [null, null]);
  assert.deepEqual(activity('today', { settings: { historyEnabled: false } }), [null, null]);
  assert.deepEqual(activity('today', {
    history: { daily: [{ date: '2026-11-24', messages: 2 }] }
  }), [null, 2]);
});

test('synced summary activity applies device calendars and never fills missing device history with fleet totals', () => {
  const window = (key, endsAt) => ({ today: { key, endsAt } });
  const devices = [
    { deviceId: 'east', periodWindows: window('2026-11-24', '2026-11-24T16:00:00Z'), periods: { today: { totalTokens: 300 } } },
    { deviceId: 'west', periodWindows: window('2026-11-23', '2026-11-24T08:00:00Z'), periods: { today: { totalTokens: 200 } } }
  ];
  const history = {
    daily: [{ date: '2026-11-24', activeTimeMs: 600000, messages: 999 }],
    deviceHistories: [
      { deviceId: 'east', historyAvailable: true, history: { daily: [
        { date: '2026-11-23', tokens: 50, activeTimeMs: 60000, messages: 1 },
        { date: '2026-11-24', tokens: 300, activeTimeMs: 180000, messages: 3 }
      ] } },
      { deviceId: 'west', historyAvailable: true, history: { daily: [
        { date: '2026-11-23', tokens: 200, activeTimeMs: 120000, messages: 2 }
      ] } }
    ],
    fixedPeriods: { historyTransportAvailable: true }
  };
  const stats = { mode: 'sync', devices, periods: { today: { totalTokens: 500 } } };
  const options = {
    stats, history, nowMs: Date.parse('2026-11-24T02:00:00Z'),
    settings: { locale: 'en-US', syncWeekStartsOn: 1 }
  };
  const activity = (periodKey, selectedDeviceId, override) => {
    const { activeTimeMs, messages } = model.buildScopedOverview({
      ...options, periodKey, selectedDeviceId, ...override
    }).hero;
    return [activeTimeMs, messages];
  };
  assert.deepEqual(activity('today', 'all'), [300000, 5]);
  assert.deepEqual(activity('today', 'west'), [120000, 2]);
  assert.deepEqual(activity('week', 'all'), [360000, 6]);
  assert.deepEqual(activity('week', 'east'), [240000, 4]);
  const lagging = {
    ...history,
    deviceHistories: [
      { ...history.deviceHistories[0], history: { daily: history.deviceHistories[0].history.daily.slice(0, 1) } },
      history.deviceHistories[1]
    ]
  };
  assert.deepEqual(activity('week', 'all', { history: lagging }), [null, null]);
  assert.deepEqual(activity('week', 'west', { history: lagging }), [120000, 2]);
  const costOnly = { ...stats, devices: [
    { ...devices[0], periods: { today: { totalTokens: 0, costUsd: 1 } } },
    devices[1]
  ] };
  assert.deepEqual(activity('week', 'all', { stats: costOnly, history: lagging }), [null, null]);
  assert.deepEqual(activity('week', 'east', { stats: costOnly, history: lagging }), [null, null]);

  const partial = { ...history, deviceHistories: history.deviceHistories.slice(0, 1) };
  assert.deepEqual(activity('today', 'east', { history: partial }), [180000, 3]);
  assert.deepEqual(activity('today', 'west', { history: partial }), [null, null]);
  assert.deepEqual(activity('today', 'all', { history: partial }), [null, null]);
  assert.deepEqual(activity('week', 'all', { history: partial }), [null, null]);
});

test('legacy and current client model attribution merge without dropping either count', () => {
  const today = { totalTokens: 30, clients: { antigravity: 10, 'antigravity-cli': 20 },
    clientModels: { antigravity: { gemini: 10 }, 'antigravity-cli': { gemini: 20 } } };
  const view = model.buildScopedOverview({ stats: { periods: { today } }, periodKey: 'today' });
  assert.deepEqual(view.tools[0].models.map(({ id, tokens }) => [id, tokens]), [['gemini', 30]]);
});

test('Live Flow keeps unassigned sessions in order without a synthetic workspace or links', () => {
  const graph = model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', isLocal: true }] },
    sessions: [
      { key: 'review', backgroundReview: true, totalTokens: 20 },
      { key: 'named', projectLabel: '__general', totalTokens: 10 },
      { key: 'grok', grokBot: true, totalTokens: 30 }
    ]
  });
  assert.deepEqual(graph.endpoints.map(endpoint => endpoint.id), ['review', 'named', 'grok']);
  assert.deepEqual(graph.hubs.map(hub => [hub.id, hub.tokens]), [['ws:__general', 10]]);
  assert.deepEqual(graph.devToHub.map(edge => edge.to), ['ws:__general']);
  assert.deepEqual(graph.hubToEnd.map(edge => edge.to), ['named']);
});


test('local fixed ranges reject carried periods after rollover and use the current calendar history', () => {
  const nowMs = new Date(2026, 10, 23, 12).getTime(); // Monday
  const stale = {
    totalTokens: 900, clients: { codex: 900 },
    sessions: { 'codex:stale': {
      client: 'codex', sessionId: 'stale', projectLabel: 'Stale workspace',
      lastUsedAt: new Date(nowMs).toISOString(), totalTokens: 900
    } }
  };
  const stats = {
    mode: 'local', localDeviceId: 'local',
    nativeRangeWindows: { week: { start: '2026-11-16', end: '2026-11-22' } },
    devices: [{ deviceId: 'local', periods: { week: stale } }],
    periods: { week: stale }
  };
  const daily = [{ date: '2026-11-22', tokens: 100 }, { date: '2026-11-23', tokens: 40 }];
  const view = model.buildScopedOverview({
    stats, periodKey: 'week', nowMs, settings: { locale: 'en-US', calendarLocale: 'en-GB' },
    history: {
      daily,
      fixedPeriods: { historyTransportAvailable: true },
      deviceHistories: [{ deviceId: 'local', historyAvailable: true, history: { daily } }]
    }
  });
  assert.equal(view.hero.tokens, 40);
  assert.equal(view.fleet.machines[0].tokens, 40);
  assert.equal(view.fleet.machines[0].sessionCount, 0);
  assert.deepEqual(view.sessions, []);
  assert.deepEqual(view.workspaces, []);
  assert.equal(view.sessionsIncomplete, true);

  stats.nativeRangeWindows.week = { start: '2026-11-23', end: '2026-11-23' };
  const fresh = model.buildScopedOverview({
    stats, periodKey: 'week', nowMs, settings: { locale: 'en-US', calendarLocale: 'en-GB' }
  });
  assert.equal(fresh.hero.tokens, 900);
  assert.equal(fresh.fleet.machines[0].tokens, 900);
  assert.equal(fresh.sessions[0].sessionId, 'stale');
  assert.equal(fresh.sessionsIncomplete, false);
});

test('local fixed fallback needs History coverage and retains only confirmed Today accounting when unavailable', () => {
  const nowMs = new Date(2026, 10, 27, 12).getTime();
  const today = { totalTokens: 100, costUsd: 2 };
  const stats = {
    mode: 'local', localDeviceId: 'local',
    periods: { today },
    devices: [{ deviceId: 'local', periods: { today } }]
  };
  const view = (periodKey, overrides = {}) => model.buildScopedOverview({ stats, periodKey, nowMs, ...overrides });
  assert.equal(view('yesterday').hero.accountingStatus, 'unavailable');

  const failedHistory = { fixedPeriods: { historyTransportAvailable: false }, daily: [] };
  const partial = view('last7', { history: failedHistory });
  assert.equal(partial.hero.accountingStatus, 'partial');
  assert.equal(partial.hero.tokens, 100);
  assert.equal(partial.hero.cost, 2);
  assert.equal(partial.fleet.machines[0].tokens, 100);
  assert.deepEqual(partial.sessions, []);
  assert.equal(view('yesterday', { settings: { historyEnabled: false } }).hero.accountingStatus, 'unavailable');

  const verified = view('yesterday', { history: { fixedPeriods: { historyTransportAvailable: true }, daily: [] } });
  assert.equal(verified.hero.accountingStatus, 'ready');
  assert.equal(verified.hero.tokens, 0);

  const stale = { ...stats, periodWindows: { today: { key: '2026-11-26' } } };
  assert.equal(view('last7', { stats: stale }).hero.accountingStatus, 'unavailable');
});

test('Flow accents use active tools in each device and workspace even when endpoints are offscreen', () => {
  const session = (key, client, deviceId, isActive = true) => ({
    key, client, isActive, sourceDevice: { deviceId }, projectLabel: 'Repo'
  });
  const graph = model.buildTopologyGraph({
    isSynced: true,
    fleet: { machines: [{ deviceId: 'mac' }, { deviceId: 'pc' }, { deviceId: 'idle' }] },
    sessions: [
      { ...session('group', 'codex', 'mac'), groupRows: [
        session('codex', 'codex', 'mac'),
        session('claude', 'claude', 'mac')
      ] },
      session('gemini', 'gemini', 'pc'),
      { ...session('other-repo', 'cursor', 'pc'), projectLabel: 'Other' },
      session('history', 'gemini', 'mac', false),
      session('inactive-tool', 'opencode', 'mac', false),
      { ...session('ambiguous', 'claude', 'pc'), sourceDevice: { ambiguous: true } }
    ]
  }, { maxEndpoints: 1 });
  const devices = Object.fromEntries(graph.devices.map(device => [device.id, device.activeToolColors]));
  assert.deepEqual(graph.endpoints.map(endpoint => endpoint.id), ['group']);
  assert.equal(devices.mac.length, 2);
  assert.equal(devices.pc.length, 2);
  assert.notEqual(devices.mac[0], devices.mac[1]);
  assert.ok(!devices.mac.includes(devices.pc[0]));
  assert.deepEqual(devices.idle, []);
  const hubs = Object.fromEntries(graph.hubs.map(hub => [hub.id, hub.activeToolColors]));
  const { claude, codex, cursor, gemini } = usageCharts.clientColors;
  assert.deepEqual(hubs['ws:repo'], [claude, codex, gemini].sort());
  assert.deepEqual(hubs['ws:other'], [cursor]);
});

test('Flow device-to-workspace links carry every active tool in a stable order', () => {
  const session = (key, client, isActive = true) => ({
    key, client, isActive, sourceDevice: { deviceId: 'mac' }, projectLabel: 'Repo'
  });
  const build = (sessions) => model.buildTopologyGraph({
    isSynced: true,
    fleet: { machines: [{ deviceId: 'mac' }] },
    sessions
  }, { maxEndpoints: 1 }).devToHub.find(edge => edge.from === 'mac' && edge.to === 'ws:repo');
  const { claude, codex } = usageCharts.clientColors;
  const rows = [session('codex', 'codex'), session('claude', 'claude'), session('old', 'gemini', false)];
  const edge = build(rows);
  assert.deepEqual(edge.toolColors, [claude, codex].sort());
  assert.equal(edge.color, edge.toolColors[0]);
  // Endpoint order (and hidden endpoints) must not change the link's colour.
  const reversed = build([rows[1], rows[0], rows[2]]);
  assert.deepEqual(reversed.toolColors, edge.toolColors);
  assert.equal(reversed.color, edge.color);
});

test('buildTopologyGraph defaults to sync flowMode and assigns stable phases per active workspace in stagger mode', () => {
  const mkSession = (key, client, deviceId, projectLabel, totalTokens) => ({
    key,
    client,
    isActive: true,
    totalTokens,
    sourceDevice: { deviceId },
    projectLabel
  });

  const syncGraph = model.buildTopologyGraph({
    isSynced: true,
    fleet: {
      machines: [
        { deviceId: 'alpha', name: 'Alpha', tokens: 100, share: 0.1 },
        { deviceId: 'beta', name: 'Beta', tokens: 900, share: 0.9 }
      ]
    },
    sessions: [
      mkSession('s-a', 'codex', 'alpha', 'RepoA', 100),
      mkSession('s-b', 'claude', 'beta', 'RepoB', 900)
    ]
  });
  assert.equal(syncGraph.flowMode, 'sync');
  for (const col of ['devices', 'hubs', 'endpoints', 'devToHub', 'hubToEnd']) {
    for (const item of syncGraph[col]) assert.equal(item.flowPhase ?? 0, 0);
  }

  // Each workspace keeps both legs in phase regardless of display order or token totals.
  const lowFirst = model.buildTopologyGraph({
    isSynced: true,
    fleet: {
      machines: [
        { deviceId: 'alpha', name: 'Alpha', tokens: 100, share: 0.1 },
        { deviceId: 'beta', name: 'Beta', tokens: 900, share: 0.9 }
      ]
    },
    sessions: [
      mkSession('s-a', 'codex', 'alpha', 'RepoA', 100),
      mkSession('s-b', 'claude', 'beta', 'RepoB', 900)
    ]
  }, { flowMode: 'stagger' });
  const highFirst = model.buildTopologyGraph({
    isSynced: true,
    fleet: {
      machines: [
        { deviceId: 'alpha', name: 'Alpha', tokens: 900, share: 0.9 },
        { deviceId: 'beta', name: 'Beta', tokens: 100, share: 0.1 }
      ]
    },
    sessions: [
      mkSession('s-a', 'codex', 'alpha', 'RepoA', 900),
      mkSession('s-b', 'claude', 'beta', 'RepoB', 100)
    ]
  }, { flowMode: 'stagger' });

  assert.equal(lowFirst.flowMode, 'stagger');
  const phaseById = (graph, col) => Object.fromEntries(graph[col].map((item) => [item.id, item.flowPhase]));
  const { alpha, beta } = phaseById(lowFirst, 'devices');
  assert.notEqual(alpha, beta);
  assert.equal(phaseById(lowFirst, 'hubs')['ws:repoa'], alpha);
  assert.equal(phaseById(lowFirst, 'endpoints')['s-a'], alpha);
  assert.equal(phaseById(lowFirst, 'devices').beta, beta);
  assert.equal(phaseById(lowFirst, 'hubs')['ws:repob'], beta);
  assert.equal(phaseById(lowFirst, 'endpoints')['s-b'], beta);
  assert.deepEqual(phaseById(lowFirst, 'devToHub'), {
    'd2h:alpha->ws:repoa': alpha,
    'd2h:beta->ws:repob': beta
  });
  assert.deepEqual(phaseById(lowFirst, 'hubToEnd'), {
    'h2e:ws:repoa->s-a': alpha,
    'h2e:ws:repob->s-b': beta
  });
  assert.deepEqual(phaseById(lowFirst, 'devices'), phaseById(highFirst, 'devices'));

  // Two devices feeding the same workspace keep both input beams in phase.
  const shared = model.buildTopologyGraph({
    isSynced: true,
    fleet: {
      machines: [
        { deviceId: 'alpha', name: 'Alpha', tokens: 500, share: 0.5 },
        { deviceId: 'beta', name: 'Beta', tokens: 500, share: 0.5 }
      ]
    },
    sessions: [
      mkSession('s-a', 'codex', 'alpha', 'SharedRepo', 500),
      mkSession('s-b', 'claude', 'beta', 'SharedRepo', 500)
    ]
  }, { flowMode: 'stagger' });
  const sharedPhase = phaseById(shared, 'hubs')['ws:sharedrepo'];
  assert.deepEqual(phaseById(shared, 'devices'), { alpha: sharedPhase, beta: sharedPhase });
  assert.ok(shared.devToHub.every((edge) => edge.flowPhase === sharedPhase));

  const singleDevice = model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'alpha', name: 'Alpha', tokens: 1000, share: 1 }] },
    sessions: [
      mkSession('s-a', 'codex', 'alpha', 'RepoA', 100),
      mkSession('s-b', 'claude', 'alpha', 'RepoB', 900),
      { ...mkSession('s-c', 'codex', 'alpha', 'RepoC', 40), isActive: false }
    ]
  }, { flowMode: 'stagger' });
  assert.equal(phaseById(singleDevice, 'devices').alpha, null);
  assert.deepEqual(phaseById(singleDevice, 'hubs'), { 'ws:repoa': alpha, 'ws:repob': beta, 'ws:repoc': 0 });
  assert.deepEqual(phaseById(singleDevice, 'endpoints'), { 's-a': alpha, 's-b': beta, 's-c': 0 });
  assert.deepEqual(phaseById(singleDevice, 'devToHub'), {
    'd2h:alpha->ws:repoa': alpha,
    'd2h:alpha->ws:repob': beta,
    'd2h:alpha->ws:repoc': 0
  });
  assert.deepEqual(phaseById(singleDevice, 'hubToEnd'), {
    'h2e:ws:repoa->s-a': alpha,
    'h2e:ws:repob->s-b': beta,
    'h2e:ws:repoc->s-c': 0
  });

  const memberA = mkSession('s-a', 'codex', 'alpha', 'RepoA', 100);
  const memberB = mkSession('s-b', 'codex', 'beta', 'RepoB', 900);
  const grouped = model.buildTopologyGraph({
    isSynced: true,
    fleet: { machines: lowFirst.devices },
    sessions: [{ ...memberA, key: 'group', groupRows: [memberA, memberB] }]
  }, { flowMode: 'stagger' });
  assert.equal(phaseById(grouped, 'endpoints').group, null);
  assert.deepEqual(phaseById(grouped, 'hubToEnd'), {
    'h2e:ws:repoa->group': alpha,
    'h2e:ws:repob->group': beta
  });

  // buildScopedOverview defaults to sync and propagates stagger when dashboardFlowMode === 'stagger'.
  const overviewStats = {
    devices: [
      { deviceId: 'alpha', deviceName: 'Alpha' },
      { deviceId: 'beta', deviceName: 'Beta' }
    ],
    periods: { today: { totalTokens: 1000, sessions: {} } }
  };
  const defaultOverview = model.buildScopedOverview({ stats: overviewStats, statsMode: 'sync' });
  assert.equal(defaultOverview.topology.flowMode, 'sync');
  const staggerOverview = model.buildScopedOverview({
    stats: overviewStats,
    statsMode: 'sync',
    settings: { dashboardFlowMode: 'stagger' }
  });
  assert.equal(staggerOverview.topology.flowMode, 'stagger');
});

test('stagger separates nearby workspace names without retiming a surviving route', () => {
  const session = (label, isActive = true) => ({
    key: label, client: 'codex', isActive, totalTokens: 100,
    sourceDevice: { deviceId: 'alpha' }, projectLabel: label
  });
  const sdk = session('sdk');
  const workspaceFlowOffsets = new Map();
  const graph = (sessions) => model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'alpha', tokens: 200 }] },
    sessions
  }, { flowMode: 'stagger', workspaceFlowOffsets });
  const phaseBundle = (result) => [
    result.hubs.find(hub => hub.id === 'ws:sdk')?.flowPhase,
    result.endpoints.find(endpoint => endpoint.id === 'sdk')?.flowPhase,
    result.devToHub.find(edge => edge.to === 'ws:sdk')?.flowPhase,
    result.hubToEnd.find(edge => edge.from === 'ws:sdk')?.flowPhase
  ];
  const original = phaseBundle(graph([sdk]));
  assert.ok(original.every(phase => phase < 0 && phase === original[0]));
  const both = graph([session('client'), sdk]);
  assert.deepEqual(phaseBundle(both), original);
  const clientPhase = both.hubs.find(hub => hub.id === 'ws:client')?.flowPhase;
  assert.ok(clientPhase < 0);
  const difference = Math.abs(clientPhase - original[0]);
  assert.ok(Math.min(difference, 1 - difference) >= 0.25);
  assert.deepEqual(phaseBundle(graph([session('client', false), sdk])), original);
  assert.deepEqual(phaseBundle(graph([sdk])), original);

  const resumed = graph([session('client'), sdk]);
  assert.deepEqual(phaseBundle(resumed), original);
  assert.equal(resumed.hubs.find(hub => hub.id === 'ws:client')?.flowPhase, clientPhase);
});

test('workspace stagger timing survives a ranking change across the display cap', () => {
  const graph = (hiddenIndex) => model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'alpha', tokens: 1000 }] },
    sessions: Array.from({ length: 33 }, (_, index) => {
      const label = String(index).padStart(2, '0');
      return {
        key: `s-${label}`, client: 'codex', isActive: true,
        totalTokens: index === hiddenIndex ? 1 : 10,
        sourceDevice: { deviceId: 'alpha' }, projectLabel: `Repo${label}`
      };
    })
  }, { flowMode: 'stagger' });
  const before = graph(32);
  const after = graph(0);
  assert.equal(before.hubs.length, 32);
  assert.equal(after.hubs.length, 32);
  assert.ok(before.hubs.some(hub => hub.id === 'ws:repo00'));
  assert.ok(after.hubs.some(hub => hub.id === 'ws:repo32'));
  assert.ok(!before.hubs.some(hub => hub.id === 'ws:repo32'));
  assert.ok(!after.hubs.some(hub => hub.id === 'ws:repo00'));
  const visiblePhase = (result) => [
    result.hubs.find(hub => hub.id === 'ws:repo01')?.flowPhase,
    result.devToHub.find(edge => edge.to === 'ws:repo01')?.flowPhase,
    result.hubToEnd.find(edge => edge.from === 'ws:repo01')?.flowPhase
  ];
  assert.ok(visiblePhase(before).every(phase => phase < 0));
  assert.deepEqual(visiblePhase(after), visiblePhase(before));
});

test('stagger mode keeps fallback tool links in phase with their shared device', () => {
  const graph = model.buildTopologyGraph({
    hero: { liveTokPerSec: 20 },
    tools: [{ id: 'codex', tokens: 100 }, { id: 'claude', tokens: 100 }]
  }, { flowMode: 'stagger' });
  assert.equal(graph.mode, 'tools');
  assert.equal(graph.devToHub.length, 2);
  const [device] = graph.devices;
  assert.ok(device.flowPhase < 0);
  assert.ok(graph.devToHub.every(edge => edge.active && edge.flowPhase === device.flowPhase));
});

test('workspace and Flow hub client marks use canonical ids ordered by tokens', () => {
  const session = (key, client, totalTokens) => ({ key, client, clientLabel: `${client} label`, projectLabel: 'Repo', totalTokens });
  const graph = model.buildTopologyGraph({
    sessions: [session('a', 'codex', 10), session('b', 'claude', 40), session('c', 'antigravity-cli', 5), session('d', 'antigravity', 30)]
  });
  assert.deepEqual(graph.hubs[0].clientMarks.map(mark => mark.id), ['claude', 'antigravity', 'codex']);
  assert.ok(graph.hubs[0].clientMarks.every(mark => mark.label && !mark.label.endsWith(' label')));

  const rows = model.buildWorkspaceList({
    periodData: { sessions: { a: session('a', 'codex', 10), b: session('b', 'claude', 40) } }
  });
  assert.deepEqual(rows[0].clientMarks.map(mark => mark.id), ['claude', 'codex']);
  assert.deepEqual(rows[0].clientMarks.map(mark => mark.share), [0.8, 0.2]);
  assert.deepEqual(rows[0].clientMarks.map(mark => mark.color), [usageCharts.clientColors.claude, usageCharts.clientColors.codex]);

  const partial = model.buildWorkspaceList({
    periodData: { sessions: { a: session('a', 'codex', 50), b: { projectLabel: 'Repo', totalTokens: 50 } } }
  });
  assert.deepEqual(partial[0].clientMarks.map(mark => [mark.id, mark.share]), [['codex', 0.5]]);

  const legacy = model.buildWorkspaceList({ periodData: { sessions: {
    l: session('l', 'antigravity-cli', 10), g: session('g', 'antigravity', 20), c: session('c', 'claude', 30)
  } } });
  const bar = new Map(legacy[0].accordionRows.map(share => [share.key, share]));
  assert.deepEqual(legacy[0].clientMarks.map(mark => [mark.id, mark.share, mark.color]), [
    ['antigravity', 0.5, bar.get('antigravity').color], ['claude', 0.5, bar.get('claude').color]
  ]);
  assert.equal(bar.has('antigravity-cli'), false);

  const unknown = model.buildWorkspaceList({ periodData: { sessions: { k: session('k', 'constructor', 5) } } });
  assert.deepEqual(unknown[0].clientMarks.map(mark => [mark.label, typeof mark.color]), [['constructor', 'string']]);

  const unpriced = model.buildTopologyGraph({ sessions: [{ ...session('u', 'codex', 10), unpricedTokens: 10 }] });
  assert.equal(unpriced.hubs[0].unpricedTokens, 10);
});

test('Trends tool selection folds legacy aliases and projects the same accounting for charts and ledger', () => {
  const history = [
    { date: '2026-11-26', tokens: 40, cost: 1, perClient: { codex: { tokens: 40, cost: 1 } } },
    {
      date: '2026-11-28', tokens: 200, cost: 7, unpricedTokens: 21,
      perClient: {
        antigravity: { tokens: 20, cost: 1, unpricedTokens: 4 },
        'antigravity-cli': { tokens: 10, cost: 2, unpricedTokens: 6 },
        codex: { tokens: 30, cost: 1, unpricedTokens: 3 },
        claude: { tokens: 140, cost: 3, unpricedTokens: 8 }
      }
    }
  ];
  const selected = model.filterTrendDaily(history, 'client', new Set(['antigravity', 'codex']));
  const daily = usageCharts.dailyWindow(selected, { todayKey: '2026-11-28' });
  const bars = usageCharts.dailyBarsChart(daily);
  const candles = usageCharts.candleChart(daily, { metric: 'cost', bucketDays: 3 });
  const ledger = model.buildDailyLedger(selected);
  assert.deepEqual(bars.bars.map(row => [row.total, row.hasRecord]), [[40, true], [0, false], [60, true]]);
  assert.deepEqual(bars.keys, ['codex', 'antigravity']);
  assert.equal(candles.candles[0].close, 4);
  assert.equal(ledger[0].tokens, 60);
  assert.equal(ledger[0].cost, 4);
  assert.equal(ledger[0].unpricedTokens, 13);
  assert.equal(ledger[0].deltaPercent, null);
  assert.equal(history[1].tokens, 200);
  assert.strictEqual(model.filterTrendDaily(history, 'client', new Set()), history);
});

test('Trends model selection uses model accounting and recalculates the ledger day change', () => {
  const history = [
    { date: '2026-11-27', tokens: 20, cost: 1, perModel: { 'gpt-5': { tokens: 20, cost: 1 } } },
    {
      date: '2026-11-28', tokens: 100, cost: 4,
      perClient: { codex: { tokens: 100, cost: 4 } },
      perModel: { 'gpt-5': { tokens: 30, cost: 2 }, 'gpt-5-mini': { tokens: 70, cost: 2 } }
    },
    { date: '2026-11-29', tokens: 80, cost: 3, perModel: { 'gpt-5-mini': { tokens: 80, cost: 3 } } }
  ];
  const selected = model.filterTrendDaily(history, 'model', new Set(['gpt-5']));
  const ledger = model.buildDailyLedger(selected, 'model');
  assert.deepEqual(ledger.map(row => row.tokens), [0, 30, 20]);
  assert.deepEqual(ledger.map(row => row.deltaPercent), [-100, 50, null]);
  assert.equal(ledger[0].topClient, null);
  assert.equal(ledger[1].topClient.label, 'gpt-5');
  assert.deepEqual(ledger[1].raw.perModel, { 'gpt-5': { tokens: 30, cost: 2 } });
  assert.deepEqual(usageCharts.dailyBarsChart(selected, { stackBy: 'model', metric: 'cost' }).bars.map(row => row.total), [1, 2, 0]);
});

test('attribution anatomy folds tool aliases, counts prompt tokens only and preserves missing data', () => {
  const period = {
    capabilities: { tokenComponents: true },
    clients: { antigravity: 60, 'antigravity-cli': 40 },
    clientCacheReads: { antigravity: 40, 'antigravity-cli': 20 },
    clientOutputs: { antigravity: 20 }, clientCacheWrites: { 'antigravity-cli': 10 },
    models: { A: 80 }, modelCacheReads: { A: 30 }, modelOutputs: { A: 20 }
  };
  const tool = model.attributionAnatomy(period, 'client', 'antigravity');
  assert.equal(tool.cacheHitRate, 0.75);
  assert.equal(tool.cacheWrite, 10);
  assert.equal(model.attributionAnatomy(period, 'model', 'A').cacheHitRate, 0.5);
  assert.equal(model.attributionAnatomy({ models: { A: 100 } }, 'model', 'A').unclassified, 100);
  const uncached = { models: { A: 100 }, capabilities: { tokenComponents: true } };
  assert.equal(model.attributionAnatomy(uncached, 'model', 'A').cacheHitRate, 0);
});

test('attribution anatomy treats history without component counters as unknown alongside exact usage', () => {
  const mixed = {
    capabilities: { tokenComponents: true },
    models: { A: 140 }, modelCacheReads: { A: 30 }, modelOutputs: { A: 20 },
    modelUnclassifiedTokens: { A: 60 },
    clients: { codex: 140 }, clientCacheReads: { codex: 30 }, clientOutputs: { codex: 20 },
    clientUnclassifiedTokens: { codex: 60 }
  };
  for (const [axis, id] of [['model', 'A'], ['client', 'codex']]) {
    const { unclassified, cacheMiss } = model.attributionAnatomy(mixed, axis, id);
    assert.deepEqual({ unclassified, cacheMiss }, { unclassified: 60, cacheMiss: 30 });
  }
});

test('linked sessions use just the model portion of mixed sessions and exclude other periods', () => {
  const sessions = [
    { key: 'a', client: 'codex', totalTokens: 100, models: { A: 5, B: 95 } },
    { key: 'b', client: 'codex', totalTokens: 50, models: { A: 50 } },
    { key: 'c', client: 'codex', totalTokens: 200, models: { A: 200 }, sourcePeriodKey: 'month' }
  ];
  const group = { groupRows: sessions, models: { A: 255 } };
  assert.equal(model.attributedTokens(group, 'today', 'model', 'A'), 55);
  const overview = { periodKey: 'today', sessions };
  assert.deepEqual(model.attributionSessions(overview, 'model', 'A').map(r => [r.key, r.tokens]), [['b', 50], ['a', 5]]);
  assert.deepEqual(model.attributionSessions(overview, 'client', 'codex').map(r => r.tokens), [100, 50]);
});

test('buildQuotaAccounts titles a sole third-party account by name and leaves groups unchanged', () => {
  const row = (accountName, adapterId = 'custom') => ({
    provider: 'thirdparty', adapterId, accountKey: `key-${accountName}`, accountName, accountLabel: accountName,
    planLabel: adapterId === 'custom' ? 'Custom' : 'Account', status: 'ok',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 45.99, currency: 'CNY', showMeter: false }]
  });
  const names = (providers, settings = {}, labels = {}) => model.buildQuotaAccounts({ limits: { providers } }, {
    limitProviders: 'thirdparty', limitAccountPresentation: { thirdparty: { labels } }, ...settings
  }).map((account) => account.name);
  assert.deepEqual(names([row('Kimi')]), ['Kimi']);
  assert.equal(model.buildQuotaAccounts({ limits: { providers: [row('Kimi')] } }, { limitProviders: 'thirdparty' })[0].plan, 'Custom');
  assert.deepEqual(names([row('Kimi')], {}, { 'key-Kimi': 'Moonshot' }), ['Moonshot']);
  assert.deepEqual(names([row('Kimi')], {}, { 'key-Kimi': '' }), ['Kimi']);
  assert.deepEqual(names([row('Kimi')], { maskLimitAccountEmails: true }, { 'key-Kimi': 'someone@example.com' }), ['s***e@example.com']);
  assert.deepEqual(names([row('work', 'newapi-account')]), ['Third-party APIs']);
  assert.deepEqual(names([row('work', 'newapi-account')], {}, { 'key-work': 'Relay' }), ['Relay']);
  assert.deepEqual(names([row('environment', 'newapi-token')]), ['Third-party APIs']);
  assert.deepEqual(names([row('Kimi')], { showHomeLimitProviderNames: true }), ['Third-party APIs · Kimi']);
  assert.deepEqual(names([row('Kimi')], { showToolIcons: false }), ['Third-party APIs · Kimi']);
  assert.deepEqual(names([row('Kimi'), row('DeepSeek')]), ['Kimi', 'DeepSeek']);
});

test('a missing peer History leaves verified device totals and activity accessible without a fleet total', () => {
  const periodWindows = { today: { key: '2026-11-25', endsAt: '2026-11-26T00:00:00Z' } };
  const devices = ['healthy', 'pending', 'idle'].map(deviceId => ({ deviceId, periods: {}, periodWindows }));
  const stats = { mode: 'sync', devices };
  const history = {
    fixedPeriods: { historyTransportAvailable: true },
    deviceHistories: [
      { ...devices[0], historyAvailable: true, history: { daily: [
        { date: '2026-11-24', tokens: 42, cost: 3, messages: 5, activeTimeMs: 1000 }
      ] } },
      { ...devices[1], historyAvailable: false },
      { ...devices[2], historyAvailable: true, history: { daily: [] } }
    ]
  };
  for (const periodKey of ['yesterday', 'week', 'last7', 'last30']) {
    const view = selectedDeviceId => model.buildScopedOverview({
      stats, history, periodKey, selectedDeviceId, nowMs: Date.parse('2026-11-25T12:00:00Z')
    });
    const selected = view('healthy');
    assert.equal(selected.hero.accountingStatus, 'ready');
    assert.equal(selected.hero.tokens, 42);
    assert.equal(selected.hero.cost, 3);
    assert.equal(selected.hero.messages, 5);
    assert.equal(selected.sessionsIncomplete, true);
    assert.equal(selected.fleet.accountingComplete, false);
    assert.equal(view('all').hero.accountingStatus, 'unavailable');
    assert.equal(view('pending').hero.accountingStatus, 'unavailable');
    assert.equal(view('idle').hero.accountingStatus, 'ready');
    assert.equal(view('idle').hero.tokens, 0);
  }
});

function flowFixture({ live = 0, ended = 0, idle = 0, subagents = [] } = {}) {
  const session = (key, activityState, extra = {}) => ({
    key, sessionId: key, title: key, client: 'claude', color: '#d97757', projectLabel: activityState === 'idle' ? 'repo-idle' : `repo-${key}`,
    totalTokens: 100, activityState, isActive: activityState === 'running', isNativeLocal: true, ...extra
  });
  const rows = (state, count) => Array.from({ length: count }, (_, i) => session(`${state}-${i}`, state));
  const sessions = [...rows('running', live), ...rows('ended', ended), ...rows('idle', idle)];
  if (subagents.length) {
    const parent = sessions[0];
    parent.subagentGroup = true;
    parent.groupRows = [
      { ...parent, key: 'main', groupRole: 'main', totalTokens: 40 },
      ...subagents.map((state, i) => session(`sub-${i}`, state, {
        groupRole: 'subagent', client: 'codex', color: '#10a37f', projectLabel: parent.projectLabel, totalTokens: 10
      }))
    ];
  }
  return model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }, { deviceId: 'pc', name: 'PC' }] },
    sessions
  });
}

test('buildTopologyFlowView keeps live and just-finished sessions on their own routes and counts the rest', () => {
  const graph = flowFixture({ live: 3, ended: 1, idle: 29 });
  const view = model.buildTopologyFlowView(graph);
  assert.deepEqual(view.endpoints.map((ep) => ep.id), ['running-0', 'running-1', 'running-2', 'ended-0']);
  assert.deepEqual(view.hubs.map((hub) => hub.id).sort(),
    ['ws:repo-ended-0', 'ws:repo-running-0', 'ws:repo-running-1', 'ws:repo-running-2']);
  assert.deepEqual(view.devices.map((device) => device.id), ['mac', 'pc'], 'a device without sessions still has its card');
  assert.equal(view.devToHub.length, 4);
  assert.equal(view.endpoints.some((ep) => ep.compact), false);
  assert.deepEqual(view.more, { hidden: 29, revealable: 29, running: 0, expanded: false, squeezed: false });
  assert.equal(graph.endpoints.length, 33, 'the full topology stays intact');
  assert.equal(view.hubToEnd.some((edge) => edge.to === 'more'), false, 'no drawn workspace leads to the folded sessions');

  const revealed = model.buildTopologyFlowView(graph, { idleLimit: 12 });
  assert.equal(revealed.endpoints.length, 16);
  assert.equal(revealed.endpoints.filter((ep) => ep.compact).length, 12, 'revealed idle sessions are one-line cards');
  assert.deepEqual(revealed.more, { hidden: 17, revealable: 17, running: 0, expanded: true, squeezed: false });
});

test('buildTopologyFlowView fills a quiet flow with recent sessions and workspaces', () => {
  const view = model.buildTopologyFlowView(flowFixture({ live: 1, idle: 9 }));
  assert.deepEqual(view.endpoints.map((ep) => ep.id), ['running-0', 'idle-0', 'idle-1', 'idle-2']);
  assert.equal(view.endpoints.some((ep) => ep.compact), false);
  assert.deepEqual(view.more, { hidden: 6, revealable: 6, running: 0, expanded: false, squeezed: false });

  // Four live sessions in one workspace leave room for the ones the fold card holds.
  // The most recent of those come first, however large an older workspace is.
  const session = (key, projectLabel, activityState, totalTokens = 100) => ({
    key, sessionId: key, title: key, client: 'claude', color: '#d97757', projectLabel, totalTokens,
    activityState, isActive: activityState === 'running', isNativeLocal: true
  });
  const shared = model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] },
    sessions: [...['a', 'b', 'c', 'd'].map((key) => session(key, 'app', 'running')),
      ...['e', 'f', 'g', 'h'].map((key) => session(key, `repo-${key}`, 'idle', key === 'h' ? 9000 : 100))]
  }));
  assert.equal(shared.endpoints.length, 4);
  assert.deepEqual(shared.hubs.map((hub) => hub.id), ['ws:app', 'ws:repo-e', 'ws:repo-f', 'ws:repo-g']);
  assert.equal(shared.devToHub.length, 4, 'a filled workspace keeps its device');
  assert.equal(shared.hubToEnd.filter((edge) => edge.to === 'more').length, 3, 'and leads to the folded sessions');
});

test('buildTopologyFlowView keeps idle devices and the routes of filled workspaces', () => {
  const now = Date.now();
  const flow = (rows, deviceIds) => model.buildTopologyFlowView(model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac',
      devices: deviceIds.map((deviceId) => ({ deviceId, displayName: deviceId, periods: { today: { totalTokens: 10 } } })),
      periods: { today: { totalTokens: 100, sessions: Object.fromEntries(rows.map(([id, projectLabel, deviceId, minutes, extra]) => [`codex:${id}`, {
        client: 'codex', sessionId: id, title: id, projectLabel, latestModel: 'm', models: { m: 10 }, totalTokens: 10, turnEnded: minutes > 0,
        lastUsedAt: new Date(now - minutes * 60_000).toISOString(), sourceDevice: { deviceId, name: deviceId }, ...extra
      }])) } }
    },
    periodKey: 'today', nowMs: now, liveRatesByDevice: {}
  }).topology);
  const ids = (view) => view.devices.map((device) => device.id).sort();
  const routes = (view) => view.devToHub.map((edge) => `${edge.from}->${edge.to.slice(3)}`).sort();
  const busy = Array.from({ length: 45 }, (_, i) => [`a${i}`, 'app', 'mac', i]);

  // The recent sessions are all in one workspace, past the topology's session cap.
  const filled = flow([...busy, ['old', 'repo', 'pc', 900]], ['mac', 'pc']);
  assert.deepEqual(routes(filled), ['mac->app', 'pc->repo']);
  assert.deepEqual(filled.hubToEnd.filter((edge) => edge.to === 'more').map((edge) => edge.from).sort(), ['ws:app', 'ws:repo']);

  const idle = flow([...busy, ['old', 'app', 'pc', 900]], ['mac', 'pc', 'd3', 'd4', 'd5']);
  assert.equal(idle.devices.length, 4, 'idle devices fill the column to four');
  assert.equal(flow([...busy, ['old', 'app', 'pc', 900]], ['mac', 'pc']).devToHub.length, 2, 'an idle device keeps its route to a drawn workspace');

  const parent = ['main', 'app', 'mac', 0, { t3ThreadId: 'main' }];
  const helper = ['help', 'app', 'pc', 60, { t3ThreadId: 'help', t3ParentThreadId: 'main' }];
  const helped = flow([parent, helper], ['mac', 'pc']);
  assert.deepEqual(ids(helped), ['mac', 'pc'], 'a device that only ever helped takes a free place');
  assert.deepEqual(routes(helped), ['mac->app'], 'without a route, since its work began elsewhere');
  const own = flow([parent, helper, ...busy.slice(1), ['own', 'site', 'pc', 900]], ['mac', 'pc']);
  assert.deepEqual(routes(own), ['mac->app', 'pc->site'], 'and its own work draws its own route only');
});

test('buildTopologyFlowView keeps its rules on random flows', () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const int = (low, high) => low + Math.floor(random() * (high - low + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const now = Date.now();
  for (let round = 0; round < 600; round += 1) {
    const deviceIds = Array.from({ length: int(1, 6) }, (_, i) => `d${i}`);
    const [workspaces, count, live] = [pick([1, 3, 5, 12, 45]), pick([1, 3, 6, 8, 20, 45, 90]), pick([0, 0, 1, 2, 5, 8])];
    // Often the recent sessions sit in a few workspaces, up to and past the topology's caps.
    const [focused, hot] = [pick([0, 0, 38, 42, 60]), int(1, 3)];
    const [delegating, most] = pick([[0.15, 4], [0.15, 4], [1, 1], [1, 3]]);
    const sessions = {};
    const add = (id, projectLabel, minutes, extra) => {
      const deviceId = pick(deviceIds);
      sessions[`codex:${id}`] = {
        client: 'codex', sessionId: id, title: id, projectLabel, latestModel: 'm', models: { m: 10 }, totalTokens: int(1, 1e6),
        turnEnded: minutes > 0, lastUsedAt: new Date(now - minutes * 60_000).toISOString(), sourceDevice: { deviceId, name: deviceId },
        t3ThreadId: `thread-${id}`, ...extra
      };
    };
    for (let i = 0; i < count; i += 1) {
      const minutes = i < live ? 0 : 20 + i * 7;
      const projectLabel = `w${int(0, (i < focused ? hot : workspaces) - 1)}`;
      add(`s${i}`, projectLabel, minutes);
      for (let child = random() < delegating ? int(1, most) : 0; child > 0; child -= 1) {
        add(`s${i}c${child}`, random() < 0.2 ? `w${int(0, workspaces - 1)}` : projectLabel, minutes,
          random() < 0.4 ? { t3ParentThreadId: `thread-s${i}` } : { parentSessionId: `s${i}`, sourceDevice: sessions[`codex:s${i}`].sourceDevice });
      }
    }
    const { sessions: list, topology } = model.buildScopedOverview({
      stats: {
        localDeviceId: 'd0',
        devices: deviceIds.map((deviceId) => ({ deviceId, displayName: deviceId, periods: { today: { totalTokens: 10 } } })),
        periods: { today: { totalTokens: 1e6, sessions } }
      },
      periodKey: 'today', nowMs: now, liveRatesByDevice: {}
    });
    const view = model.buildTopologyFlowView(topology);
    const at = (rule) => `round ${round}: ${rule}`;
    const endpointIds = view.endpoints.map((ep) => ep.id);
    const hubIds = new Set(view.hubs.map((hub) => hub.id));
    const drawnDevices = new Set(view.devices.map((device) => device.id));

    // The list has live sessions first, then the most recent.
    assert.deepEqual(endpointIds, list.slice(0, endpointIds.length).map((session) => session.key), at('no recent session is skipped'));
    assert.ok(endpointIds.length >= Math.min(4, list.length), at('four sessions'));

    // A workspace that is live only through delegated work does not take a free card.
    const delegated = new Set(topology.hubs.filter((hub) => hub.delegatedOnly).map((hub) => hub.id));
    const recent = [...new Set(list.map((session) => `ws:${(session.groupRows?.[0] || session).projectLabel}`))].filter((id) => hubIds.has(id) || !delegated.has(id));
    assert.ok(hubIds.size >= Math.min(4, recent.length), at('four workspaces'));
    const led = new Set(view.hubToEnd.filter((edge) => edge.to !== 'more').map((edge) => edge.from));
    const filled = view.hubs.filter((hub) => !led.has(hub.id) && !hub.activeSessionCount).map((hub) => recent.indexOf(hub.id));
    const skipped = recent.findIndex((id) => !hubIds.has(id));
    assert.ok(skipped < 0 || filled.every((rank) => rank >= 0 && rank < skipped), at('free cards go to the most recent workspaces'));

    for (const edge of view.devToHub) assert.ok(drawnDevices.has(edge.from) && hubIds.has(edge.to), at('device links join drawn cards'));
    for (const edge of view.hubToEnd) {
      assert.ok(hubIds.has(edge.from) && (edge.to === 'more' ? view.more.hidden > 0 : endpointIds.includes(edge.to)), at('session links join drawn cards'));
    }
    for (const id of hubIds) {
      assert.ok(view.devToHub.some((edge) => edge.to === id) && view.hubToEnd.some((edge) => edge.from === id), at('every workspace is linked on both sides'));
    }
    assert.ok(drawnDevices.size >= Math.min(4, topology.devices.length), at('four devices'));

    // Card heights with their gap, as dashboard.css draws them in its 312px frame.
    const height = (cards, full) => cards.reduce((sum, card) => sum + (card.compact ? 34 : full), 0);
    const folds = view.more.hidden > 0 ? 41 : 0;
    assert.ok(height(view.endpoints, 56) + folds <= 281, at('sessions fit the frame'));
    assert.ok(height(view.hubs, 62) <= 282 && height(view.devices, 62) <= 282, at('workspaces and devices fit the frame'));
    const branches = view.endpoints.filter((ep) => ep.branches > 0).map((ep) => {
      const subs = view.subagents.filter((sub) => sub.parentId === ep.id);
      const frames = new Set(subs.filter((sub) => sub.framed && sub.remoteDevice).map((sub) => sub.remoteDevice.id)).size;
      return subs.reduce((sum, sub) => sum + (sub.compact ? 29 : 45), 0) + frames * 31 + (ep.foldedBranches ? 34 : 0) + 7;
    });
    const column = branches.reduce((sum, branch) => sum + branch, 0);
    assert.ok(column <= 287, at('subagents fit the frame'));
    const cheapest = Math.min(...view.endpoints.filter((ep) => ep.foldedLive).map((ep) => Math.min(29, ep.foldedLive * 29 - 34)));
    assert.ok(column + cheapest > 284, at('no name folds while there is room for it'));
    const running = topology.endpoints.filter((ep) => ep.isActive);
    const full = view.more.hidden > 0 || view.endpoints.length > 5 ? 4 : 5;
    assert.ok(running.length > full || view.endpoints.every((ep) => !ep.isActive || !ep.compact), at('an idle session never shrinks a running one'));
    assert.equal(view.more.running, running.filter((ep) => !endpointIds.includes(ep.id)).length, at('folded running sessions are counted'));

    const cards = (flow) => ['devices', 'hubs', 'endpoints'].map((column) => flow[column].map((card) => `${card.id}${card.compact ? ' small' : ''}`));
    const opened = model.buildTopologyFlowView(topology, { open: true });
    const idle = (flow) => flow.endpoints.filter((ep) => !ep.isActive).length;
    assert.equal(idle(opened), idle(view), at('opening for running sessions adds no idle one'));
    const subagents = (flow) => flow.subagents.map((sub) => `${sub.id}${sub.compact ? ' small' : ''}`);
    if (!view.more.squeezed) {
      assert.deepEqual(cards(opened), cards(view), at('without the arrow nothing is held back'));
      assert.deepEqual(subagents(opened), subagents(view), at('without the arrow every subagent is as good as opened'));
    }
    assert.ok(view.endpoints.every((ep) => !ep.foldedLive) || view.subagents.every((sub) => sub.isActive), at('finished subagents fold before running ones'));
    const unfolded = model.buildTopologyFlowView(topology, { idleLimit: 12 });
    for (const flow of [opened, unfolded]) {
      const named = new Map(flow.subagents.map((sub) => [sub.id, sub]));
      assert.ok(view.subagents.every((sub) => named.has(sub.id) && (sub.compact || !named.get(sub.id).compact)), at('opening never folds or shrinks a subagent'));
      const names = flow.subagents.filter((sub) => sub.isActive).length;
      assert.ok(names >= 12 || flow.endpoints.every((ep) => !ep.foldedLive), at('opened, twelve running subagents are named'));
      assert.ok(running.every((ep) => flow.endpoints.some((card) => card.id === ep.id && !card.compact)), at('opened, every running session is drawn in full'));
      assert.equal(flow.devices.length, topology.devices.length, at('opened, every device is drawn'));
      for (const column of ['devices', 'hubs', 'endpoints']) {
        const small = new Set(flow[column].filter((card) => card.compact).map((card) => card.id));
        assert.ok(view[column].every((card) => card.compact || !small.has(card.id)), at(`opening never shrinks a card in ${column}`));
      }
    }
  }
});

// Draws the same flow over and over, handing each view's places to the next as the Dashboard does.
function flowDrawer(deviceIds = ['mac', 'pc']) {
  const now = Date.now();
  let previous;
  return (rows, tokPerSec = {}, { sessionsPending, ...options } = {}) => {
    const sessions = Object.fromEntries(rows.map(([id, state, secondsAgo, { on = 'mac', in: projectLabel = `repo-${id}`, ...extra } = {}]) => [`codex:${id}`, {
      client: 'codex', sessionId: id, title: id, projectLabel, latestModel: 'm', models: { m: 10 }, totalTokens: 10,
      turnEnded: state === 'ended', waitingForInput: state === 'waiting',
      lastUsedAt: new Date(now - (state === 'idle' ? 3_600_000 : 0) - secondsAgo * 1000).toISOString(),
      sourceDevice: { deviceId: on, name: on }, ...extra
    }]));
    const { topology } = model.buildScopedOverview({
      stats: {
        localDeviceId: 'mac',
        devices: deviceIds.map((deviceId) => ({ deviceId, displayName: deviceId, periods: { today: { totalTokens: 10 } } })),
        periods: { today: { totalTokens: 1000, sessions } }
      },
      periodKey: 'today', nowMs: now, liveRatesByDevice: tokPerSec, sessionsPending,
      topology: { endedPlaces: previous?.endedPlaces }
    });
    const view = model.buildTopologyFlowView(topology, { ...options, places: previous?.places });
    previous = view;
    return {
      sessions: view.endpoints.map((ep) => ep.title).join(' '),
      hubs: view.hubs.map((hub) => hub.id.replace(/^ws:(repo-)?/, '')).join(' '),
      devices: view.devices.map((device) => device.id).join(' '),
      subagents: view.subagents.map((sub) => sub.title).join(' ')
    };
  };
}

test('Live Flow cards move only when a session starts or stops', () => {
  const draw = flowDrawer();
  const pc = { on: 'pc' };
  assert.deepEqual(draw([['a', 'running', 5], ['b', 'running', 9, pc]]), { sessions: 'a b', hubs: 'a b', devices: 'mac pc', subagents: '' }, 'the first draw goes by recent use');
  const still = draw([['a', 'running', 30], ['b', 'running', 0, pc]], { pc: 900, mac: 1 });
  assert.deepEqual(still, { sessions: 'a b', hubs: 'a b', devices: 'mac pc', subagents: '' }, 'usage and speed move nothing');
  assert.equal(draw([['a', 'waiting', 30], ['b', 'running', 0, pc]]).sessions, 'a b', 'waiting for an answer keeps the place');
  assert.deepEqual(draw([['a', 'running', 30], ['b', 'running', 0, pc], ['c', 'running', 20, pc]]),
    { sessions: 'c a b', hubs: 'c a b', devices: 'pc mac', subagents: '' }, 'a new start goes on top, with its workspace and device');
  assert.deepEqual(draw([['a', 'running', 30], ['b', 'running', 9, pc], ['c', 'ended', 0, pc]]),
    { sessions: 'a b c', hubs: 'a b c', devices: 'mac pc', subagents: '' }, 'a finished one drops below the running ones');
  assert.equal(draw([['a', 'running', 0], ['b', 'running', 9, pc], ['c', 'running', 5, pc]]).sessions, 'c a b', 'and going on with it is a new start');
  assert.equal(draw([['b', 'running', 9, pc], ['c', 'running', 5, pc]]).sessions, 'c b');
  assert.equal(draw([['a', 'running', 0], ['b', 'running', 9, pc], ['c', 'running', 5, pc]]).sessions, 'c a b', 'one a filter left out has not stopped');
});

test('Live Flow keeps ended sessions in place through late usage and subagent updates', () => {
  const draw = flowDrawer();
  const ended = (id, age, extra) => [id, 'ended', age, extra];
  const child = age => ended('helper', age, { parentSessionId: 'c', in: 'repo-c' });
  const rows = [ended('a', 5), ended('b', 10, { on: 'pc' }), ended('c', 20), ended('d', 25)];
  const first = draw([...rows, child(30)]);
  assert.equal(first.sessions, 'a b c d');
  assert.deepEqual(draw([...rows, child(1)]), first, 'a late child update must not move its parent, workspace or device');
  assert.deepEqual(draw([ended('d', 0), ...rows.slice(0, 3), child(1)]), first, 'a second late update cannot promote another card');
  assert.deepEqual(draw([...rows, child(30)]), first, 'a refresh with the original usage keeps the same order');
  assert.equal(draw([['b', 'running', 2], rows[0], rows[2], rows[3]]).sessions, 'b a c d');
  assert.equal(draw([rows[0], ended('b', 1), rows[2], rows[3]]).sessions, 'b a c d', 'a fresh finish leads the ended sessions');
  assert.equal(draw([rows[0], ['b', 'idle', 1], rows[2], rows[3]]).sessions, 'a c d b', 'idle drops below ended');
});

test('Live Flow follows ended cards through identity updates, regrouping and partial sync', () => {
  const draw = flowDrawer();
  const a = ['a', 'ended', 10];
  const b = ['b', 'ended', 20];
  const c = ['c', 'ended', 30];
  const thread = { t3ThreadId: 'thread-b', on: 'pc' };
  const newer = ['b', 'ended', 2, thread];
  const child = ['x', 'ended', 1, { parentSessionId: 'b', on: 'mac' }];
  assert.equal(draw([a, b, c]).sessions, 'a b c');
  assert.equal(draw([a, newer, c, child]).sessions, 'a b c', 'late thread and child links keep the same main row');
  assert.equal(draw([a, ['b2', 'ended', 1, thread], c]).sessions, 'a b2 c', 'a new row can represent the same conversation');
  assert.equal(draw([a], {}, { sessionsPending: true }).sessions, 'a', 'missing rows are not displayed');
  assert.equal(draw([a, newer, ['c', 'ended', 0, { nativeSessionId: 'native-c' }]]).sessions, 'a b c');
});

test('Live Flow keeps the ended order before workspace and session caps and across fold changes', () => {
  for (const shared of [false, true]) {
    const draw = flowDrawer();
    const rows = Array.from({ length: 45 }, (_, i) => [String(i), 'ended', i + 10, shared ? { in: 'one' } : {}]);
    const first = draw(rows);
    assert.equal(first.sessions, '0 1 2 3');
    rows[44][2] = 1;
    assert.deepEqual(draw(rows), first);
    assert.equal(draw(rows, {}, { open: true, idleLimit: 4 }).sessions, '0 1 2 3 4 5 6 7');
    assert.deepEqual(draw(rows), first);
  }
});

test('Live Flow does not give a surviving ended card the place of a removed sibling in the same thread', () => {
  const draw = flowDrawer();
  const row = (id, age) => [id, 'ended', age, { t3ThreadId: 't', parentSessionId: 'gone-' + id }];
  const a = ['a', 'ended', 5];
  assert.equal(draw([row('m', 1), a, row('n', 10)]).sessions, 'm a n');
  assert.equal(draw([a, row('n', 2)]).sessions, 'a n');
});

test('Live Flow matches replacement rows to the right parent of a split thread across partial sync', () => {
  const draw = flowDrawer();
  const row = (id, parent, age) => [id, 'ended', age, { t3ThreadId: 't', parentSessionId: parent }];
  const a = ['a', 'ended', 5];
  assert.equal(draw([row('m', 'gone-m', 1), a, row('n', 'gone-n', 10)]).sessions, 'm a n');
  const next = row('n2', 'gone-n', 10);
  assert.equal(draw([a, next], {}, { sessionsPending: true }).sessions, 'a n2');
  assert.equal(draw([a, next]).sessions, 'a n2');
  assert.equal(draw([a, row('n3', 'gone-n', 2)]).sessions, 'a n3', 'a late update follows the matching parent');

  const ambiguous = flowDrawer();
  const sibling = row('s', 'gone-s', 20);
  assert.equal(ambiguous([row('m', 'gone-n', 1), a, next, sibling]).sessions, 'm a n2 s');
  assert.equal(ambiguous([a, row('n3', 'gone-n', 10), sibling]).sessions, 'a n3 s', 'two possible prior slots leave the replacement at its recency rank');
});

test('Live Flow remembers new and temporarily missing cards across consecutive partial pages', () => {
  const draw = flowDrawer();
  const page = (ids, sessionsPending = false) => draw(
    ids.split('').map((id, i) => [id, 'ended', i + 1]), {}, { sessionsPending }
  ).sessions;
  assert.equal(page('ab'), 'a b');
  assert.equal(page('ca', true), 'c a');
  assert.equal(page('ac', true), 'c a');
  assert.equal(page('abc'), 'c a b');
});

test('Live Flow releases an ended place when a replacement run starts during partial sync', () => {
  const draw = flowDrawer();
  const a = ['a', 'ended', 10];
  const c = ['c', 'ended', 30];
  const thread = { t3ThreadId: 'thread-b' };
  assert.equal(draw([a, ['b', 'ended', 20, thread], c]).sessions, 'a b c');
  assert.equal(draw([a, ['b2', 'running', 2, thread], c], {}, { sessionsPending: true }).sessions, 'b2 a c');
  assert.equal(draw([a, ['b2', 'ended', 1, thread], c]).sessions, 'b2 a c');
});

test('Live Flow restores filtered ended sessions by recency without promoting them as new starts', () => {
  const draw = flowDrawer();
  const rows = [['a', 'ended', 5], ['b', 'ended', 10, { on: 'pc' }], ['c', 'ended', 20]];
  assert.equal(draw(rows).sessions, 'a b c');
  assert.equal(draw([rows[0], rows[2]]).sessions, 'a c');
  assert.equal(draw(rows).sessions, 'a b c');
});

test('Live Flow keeps a session in place when it gets subagents, and them in theirs', () => {
  const draw = flowDrawer();
  const child = { in: 'repo-b', parentSessionId: 'b' };
  assert.equal(draw([['a', 'running', 5], ['b', 'running', 9]]).sessions, 'a b');
  assert.deepEqual(draw([['a', 'running', 5], ['b', 'running', 9], ['x', 'running', 0, child]]),
    { sessions: 'a b', hubs: 'a b', devices: 'mac pc', subagents: 'x' }, 'its first subagent does not make it a new start');
  assert.equal(draw([['a', 'running', 5], ['b', 'running', 9], ['x', 'running', 8, child], ['y', 'running', 9, child]]).subagents, 'y x');
  assert.equal(draw([['a', 'running', 5], ['b', 'running', 9], ['x', 'running', 0, child], ['y', 'running', 9, child]]).subagents, 'y x', 'usage moves no subagent');
  assert.equal(draw([['a', 'running', 5], ['b', 'running', 9], ['x', 'running', 9, child], ['y', 'ended', 0, child]]).subagents, 'x y', 'a finished one drops too');
  assert.equal(draw([['a', 'running', 5], ['b', 'running', 0]]).sessions, 'a b', 'nor does losing them');
});

test('Live Flow keeps a conversation in place under a new usage row, and its two workspaces in theirs', () => {
  const draw = flowDrawer();
  const thread = { in: 'repo-b', t3ThreadId: 'thread-b' };
  const child = { in: 'app', parentSessionId: 'b1' };
  assert.equal(draw([['a', 'running', 5], ['b1', 'running', 9, thread]]).sessions, 'a b1');
  assert.equal(draw([['a', 'running', 5], ['b1', 'idle', 9, thread], ['b2', 'running', 0, thread]]).sessions, 'a b2');
  assert.equal(draw([['a', 'running', 5], ['b2', 'running', 0, thread]]).sessions, 'a b2');
  const hubs = (repo, app) => draw([['a', 'running', 5], ['b1', 'running', 9, { ...thread, totalTokens: repo }], ['x', 'running', 9, { ...child, totalTokens: app }]]).hubs;
  assert.equal(hubs(10, 900), 'a app b');
  assert.equal(hubs(900, 10), 'a app b', 'usage does not swap workspaces of one session');
});

test('Live Flow keeps a continuing subagent and two rows of one conversation in place', () => {
  const child = { in: 'repo-p', parentSessionId: 'p' };
  const thread = { ...child, t3ThreadId: 'thread-x' };
  let draw = flowDrawer();
  assert.equal(draw([['p', 'running', 5], ['y', 'running', 1, child], ['x', 'running', 9, thread]]).subagents, 'y x');
  assert.equal(draw([['p', 'running', 5], ['y', 'running', 1, child], ['x2', 'running', 9, thread]]).subagents, 'y x2');
  // Rows of one thread that name different parents stay cards of their own.
  const rows = (m, n) => [['m', 'running', m, { t3ThreadId: 't', parentSessionId: 'gone-1' }], ['n', 'running', n, { t3ThreadId: 't', parentSessionId: 'gone-2' }]];
  draw = flowDrawer();
  assert.equal(draw(rows(1, 9)).sessions, 'm n');
  assert.equal(draw(rows(9, 1)).sessions, 'm n');
});

test('without sessions, Live Flow puts producing devices first, whatever their speed', () => {
  const devices = (a, b) => model.buildTopologyFlowView(model.buildTopologyGraph({
    sessions: [],
    fleet: { machines: [
      { deviceId: 'idle', name: 'Idle', tokens: 1000 },
      { deviceId: 'a', name: 'A', tokens: 20, liveTokPerSec: a },
      { deviceId: 'b', name: 'B', tokens: 10, liveTokPerSec: b }
    ] }
  })).devices.map((device) => device.id).join(' ');
  assert.equal(devices(5, 900), 'a b idle');
  assert.equal(devices(900, 5), 'a b idle');
});

test('buildTopologyFlowView links only workspaces that have folded sessions', () => {
  const row = (key) => ({
    key, sessionId: key, title: key, client: 'claude', color: '#d97757', projectLabel: 'app', totalTokens: 10,
    activityState: 'idle', isActive: false, isNativeLocal: true
  });
  // A project total can arrive without any of its sessions.
  const flow = (count) => model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] },
    workspaces: [{ name: 'repo', tokens: 900, deviceIds: ['mac'], clients: ['claude'] }],
    sessions: Array.from({ length: count }, (_, i) => row(`a${i}`))
  })).hubToEnd.filter((edge) => edge.to === 'more').map((edge) => edge.from);
  assert.deepEqual([flow(8), flow(1)], [['ws:app'], []]);
});

test('buildTopologyFlowView keeps recent sessions when many larger workspaces are older', () => {
  const row = (key, projectLabel, totalTokens, extra = {}) => ({
    key, sessionId: key, title: key, client: 'claude', color: '#d97757', projectLabel, totalTokens,
    activityState: 'idle', isActive: false, isNativeLocal: true, ...extra
  });
  const recent = [1, 2, 3, 4].map((i) => row(`new-${i}`, `new-${i}`, 5));
  // One group whose older rows alone would fill the topology's workspace cap.
  const reviews = row('reviews', 'review-0', 40, { groupRows: Array.from({ length: 40 }, (_, i) => row(`r${i}`, `review-${i}`, 1)) });
  const old = Array.from({ length: 60 }, (_, i) => row(`old-${i}`, `old-${i}`, 9000 - i));
  const flow = (sessions) => model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] }, sessions
  }));
  const names = (view) => [view.endpoints.map((ep) => ep.id), view.hubs.map((hub) => hub.id.slice(3)).sort()];

  assert.deepEqual(names(flow([reviews, ...recent, ...old])),
    [['reviews', 'new-1', 'new-2', 'new-3'], ['new-1', 'new-2', 'new-3', 'review-0']]);
  const live = row('live', 'app', 5, { activityState: 'running', isActive: true });
  assert.deepEqual(names(flow([live, ...recent, ...old])),
    [['live', 'new-1', 'new-2', 'new-3'], ['app', 'new-1', 'new-2', 'new-3']]);
});

test('buildTopologyFlowView shows recent sessions when nothing is live, and counts the live ones it folds', () => {
  const quiet = model.buildTopologyFlowView(flowFixture({ idle: 9 }));
  assert.equal(quiet.endpoints.length, 4);
  assert.equal(quiet.more.hidden, 5);

  const busy = model.buildTopologyFlowView(flowFixture({ live: 6 }));
  assert.equal(busy.endpoints.length, 6);
  assert.ok(busy.endpoints.every((ep) => ep.compact));
  assert.equal(busy.more.hidden, 0);

  assert.deepEqual(quiet.hubToEnd.filter((edge) => edge.to === 'more').map((edge) => [edge.from, edge.active, edge.deviceIds]),
    [['ws:repo-idle', false, ['mac']]], 'folded sessions stay on their workspace route');

  const crowd = flowFixture({ live: 18, idle: 3 });
  const crowded = model.buildTopologyFlowView(crowd);
  assert.equal(crowded.endpoints.length, 7);
  assert.deepEqual([crowded.more.hidden, crowded.more.running], [14, 11]);
  assert.deepEqual(crowded.hubToEnd.filter((edge) => edge.to === 'more').map((edge) => edge.active), [true], 'the fold card is lit by the live work it holds');
  const opened = model.buildTopologyFlowView(crowd, { open: true });
  assert.deepEqual(opened.endpoints.map((ep) => [ep.isActive, ep.compact]), Array(18).fill([true, false]), 'opened, it draws every running session in full and no idle one');
  assert.deepEqual([crowded.more.squeezed, opened.more.expanded, opened.more.hidden], [true, true, 3]);

  const five = model.buildTopologyFlowView(flowFixture({ live: 5 }));
  assert.ok(five.endpoints.every((ep) => !ep.compact), 'without a fold card the fifth fits in full too');
  const single = model.buildTopologyFlowView(flowFixture({ live: 5, idle: 1 }));
  assert.equal(single.endpoints.length, 6, 'one leftover session is drawn, not folded');
  assert.deepEqual(single.more, { hidden: 0, revealable: 0, running: 0, expanded: false, squeezed: true });

  // Past the topology's own cap the remainder is only in the session list.
  const all = model.buildTopologyFlowView(flowFixture({ idle: 60 }), { idleLimit: 48 });
  assert.equal(all.endpoints.length, 40);
  assert.equal(all.more.revealable, 0);
  assert.equal(all.more.hidden, 20);
});

test('buildTopologyFlowView shrinks running cards only for other running ones', () => {
  const cards = (options) => model.buildTopologyFlowView(flowFixture(options)).endpoints.map((ep) => `${ep.id}${ep.compact ? ' small' : ''}`);
  assert.deepEqual(cards({ live: 3, ended: 4, idle: 5 }), ['running-0', 'running-1', 'running-2', 'ended-0']);
  assert.deepEqual(cards({ live: 4, ended: 4 }), ['running-0', 'running-1', 'running-2', 'running-3']);
  assert.deepEqual(cards({ live: 5, ended: 4 }), [0, 1, 2, 3, 4].map((i) => `running-${i} small`));

  // Three running workspaces keep both lines beside two idle ones that a session needs.
  const row = (key, projectLabel, activityState, extra = {}) => ({
    key, sessionId: key, title: key, client: 'claude', color: '#d97757', projectLabel, totalTokens: 10,
    activityState, isActive: activityState === 'running', isNativeLocal: true, ...extra
  });
  const view = model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] },
    sessions: [...['a', 'b', 'c'].map((key) => row(key, key, 'running')), row('d', 'd', 'ended'), row('e', 'e', 'idle')]
  }));
  assert.deepEqual(view.hubs.map((hub) => [hub.name, Boolean(hub.compact)]), [['a', false], ['b', false], ['c', false], ['d', true], ['e', true]]);
});

test('buildTopologyFlowView draws only the current workspaces of a group that spans many', () => {
  const row = (key, projectLabel, activityState, extra = {}) => ({
    key, sessionId: key, title: key, client: 'codex', color: '#10a37f', projectLabel, totalTokens: 10,
    activityState, isActive: activityState === 'running', isNativeLocal: true, ...extra
  });
  const old = Array.from({ length: 12 }, (_, i) => row(`old-${i}`, `repo-${i}`, 'idle'));
  const flow = (sessions) => model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] }, sessions
  }));
  const hubs = (view) => view.hubs.map((hub) => hub.id).sort();
  const live = ['repo-3', 'site', 'docs'].map((label) => row(`live-${label}`, label, 'running'));

  const reviews = flow([...live, row('reviews', '', 'ended', {
    groupKind: 'background-review', groupCount: 13, groupRows: [row('latest', 'app', 'ended'), ...old]
  })]);
  assert.deepEqual(hubs(reviews), ['ws:app', 'ws:docs', 'ws:repo-3', 'ws:site']);
  assert.deepEqual(reviews.hubToEnd.filter((edge) => edge.to === 'reviews').map((edge) => edge.from).sort(),
    ['ws:app', 'ws:repo-3'], 'a past workspace still links to it when another session draws it');

  const parent = flow([...live, row('parent', 'app', 'running', {
    subagentGroup: true,
    groupRows: [row('main', 'app', 'idle', { groupRole: 'main' }), row('busy', 'checkout', 'running', { groupRole: 'subagent' }),
      ...old.map((member) => ({ ...member, groupRole: 'subagent' }))]
  })]);
  assert.deepEqual(hubs(parent), ['ws:app', 'ws:checkout', 'ws:docs', 'ws:repo-3', 'ws:site'], 'finished subagents do not bring their workspaces along');

  const quiet = flow([row('reviews', '', 'idle', {
    groupKind: 'background-review', groupCount: 13, groupRows: [row('latest', 'app', 'idle'), ...old]
  })]);
  assert.equal(quiet.hubs.length, 4, 'nor does a quiet flow draw them all');
});

test('buildTopologyFlowView branches subagents off their parent, live ones first', () => {
  const view = model.buildTopologyFlowView(flowFixture({
    live: 1, subagents: ['idle', 'running', 'ended', 'idle', 'running']
  }));
  assert.deepEqual(view.subagents.map((sub) => [sub.id, sub.isActive]),
    [['sub-1', true], ['sub-4', true], ['sub-0', false]]);
  assert.ok(view.subagents.every((sub) => sub.parentId === 'running-0'));
  assert.deepEqual(view.endToSub.map((edge) => [edge.from, edge.to, edge.active]),
    [['running-0', 'sub-1', true], ['running-0', 'sub-4', true], ['running-0', 'sub-0', false],
      ['running-0', 'more:running-0', false]]);
  assert.equal(view.endToSub[0].color, '#10a37f', 'the branch takes the colour of the tool it runs on');
  assert.equal(view.endpoints[0].foldedBranches, 2);
  assert.equal(view.endpoints[0].foldedTokens, 20);
  assert.equal(view.counts.subagents, 5);

  const many = model.buildTopologyFlowView(flowFixture({ live: 1, subagents: Array(7).fill('running') }));
  assert.equal(many.subagents.length, 7);
  assert.equal(many.endpoints[0].foldedBranches, 0);

  const single = model.buildTopologyFlowView(flowFixture({ live: 1, subagents: ['running', 'running', 'running', 'idle'] }));
  assert.equal(single.subagents.length, 4, 'one finished subagent is drawn, not folded');

  const dense = model.buildTopologyFlowView(flowFixture({ live: 6, subagents: ['running', 'idle', 'idle'] }));
  assert.deepEqual(dense.subagents.map((sub) => sub.id), ['sub-0'], 'a crowded flow folds finished ones');
  assert.equal(dense.endpoints[0].foldedBranches, 2);
  const done = model.buildTopologyFlowView(flowFixture({ live: 6, subagents: ['idle', 'idle'] }));
  assert.deepEqual(done.endToSub, [], 'and opens no branch for finished ones alone');

  const quiet = model.buildTopologyFlowView(flowFixture({ idle: 2, subagents: ['idle'] }));
  assert.deepEqual(quiet.subagents, [], 'nothing live keeps three columns');
});

test('buildTopologyFlowView makes the subagent column give way to the frame in steps', () => {
  const row = (key, activityState, extra = {}) => ({
    key, sessionId: key, title: key, client: 'claude', color: '#d97757', projectLabel: 'app', totalTokens: 10,
    activityState, isActive: activityState === 'running', isNativeLocal: true, ...extra
  });
  const parent = (key, states) => row(key, 'running', {
    subagentGroup: true,
    groupRows: [row(`${key}-main`, 'running', { groupRole: 'main' }),
      ...states.map((state, i) => row(`${key}-${i}`, state, { groupRole: 'subagent' }))]
  });
  const flow = (sessions) => model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] }, sessions
  }));
  const running = (count) => Array(count).fill('running');

  const roomy = flow([parent('a', running(5)), parent('b', running(4))]);
  assert.equal(roomy.subagents.length, 9, 'nine rows still name every subagent');

  const crowded = flow([parent('a', [...running(8), 'idle', 'idle']), parent('b', running(4)), parent('c', ['running'])]);
  assert.deepEqual(crowded.subagents.map((sub) => sub.id), ['a-0', 'a-1', 'a-2', 'b-0', 'b-1', 'c-0'], 'every session keeps the names that fit');
  assert.deepEqual(crowded.endpoints.map((ep) => [ep.id, ep.branches, ep.foldedLive, ep.foldedBranches]),
    [['a', 4, 5, 7], ['b', 3, 2, 2], ['c', 1, 0, 0]]);
  assert.deepEqual(crowded.endToSub.filter((edge) => edge.to.startsWith('more:')).map((edge) => [edge.to, edge.active]), [['more:a', true], ['more:b', true]]);
  assert.equal(crowded.counts.subagents, 15);
  const lopsided = flow([parent('a', running(12)), parent('b', ['running'])]);
  assert.deepEqual(lopsided.endpoints.map((ep) => [ep.branches, ep.foldedLive]), [[8, 5], [1, 0]], 'the longest list folds first');

  const undone = flow([parent('a', running(6)), parent('b', running(5))]);
  assert.deepEqual(undone.endpoints.map((ep) => [ep.branches, ep.foldedLive]), [[4, 3], [5, 0]], 'a fold that no longer saves the room goes');

  // Running subagents keep both lines while they fit, and finished ones give way first.
  const states = (view) => view.subagents.map((sub) => `${sub.id}${sub.compact ? ' small' : ''}`);
  assert.deepEqual(states(flow([parent('a', ['running', 'idle'])])), ['a-0', 'a-1 small']);
  const finished = Array(5).fill('idle');
  const waiting = flow(['a', 'b', 'c', 'd'].map((key) => parent(key, ['running', ...finished])));
  assert.deepEqual(states(waiting), ['a-0', 'b-0', 'c-0', 'd-0'], 'finished subagents never shrink running ones');
  assert.deepEqual(waiting.endpoints.map((ep) => [ep.foldedBranches, ep.foldedLive]), Array(4).fill([0, 0]));
  assert.equal(waiting.more.squeezed, true, 'the arrow leads to the finished ones');
  const long = flow([parent('a', ['running', ...Array(15).fill('idle')]), parent('b', [...running(6), ...Array(52).fill('idle')])]);
  assert.equal(long.subagents.filter((sub) => sub.isActive).length, 7, 'nor do their cards push running names out');

  // It takes a step back only once there is clear room, not when one subagent finishes.
  const alone = (count) => model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] }, sessions: [parent('a', running(count))]
  });
  const at = (count, subagentStep) => model.buildTopologyFlowView(alone(count), { subagentStep }).subagentStep;
  assert.deepEqual([at(6), at(7), at(9), at(10)], [0, 3, 3, 4]);
  assert.deepEqual([at(9, 4), at(8, 4), at(7, 4)], [4, 4, 3]);
  assert.deepEqual([at(6, 3), at(5, 3), at(4, 3)], [3, 3, 0]);

  // An opened flow names twelve in full. The next ones fold without taking those names away.
  const press = (count) => {
    const [closed, opened] = [{}, { open: true }].map((options) => model.buildTopologyFlowView(alone(count), options));
    assert.ok(opened.subagents.every((sub) => !sub.compact));
    return [closed.subagents.length, closed.more.squeezed, opened.subagents.length, opened.endpoints[0].foldedLive];
  };
  assert.deepEqual(press(6), [6, false, 6, 0]);
  assert.deepEqual(press(9), [9, true, 9, 0]);
  assert.deepEqual(press(13), [8, true, 13, 0], 'folding just one saves nothing');
  assert.deepEqual(press(20), [8, true, 12, 8]);
  const shared = model.buildTopologyFlowView(model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] },
    sessions: [parent('a', running(12)), parent('b', ['running']), parent('c', running(3))]
  }), { open: true });
  assert.deepEqual(shared.endpoints.map((ep) => [ep.branches, ep.foldedLive]), [[12, 0], [1, 0], [1, 3]], 'a lone subagent keeps its name past twelve');
});

test('buildTopologyFlowView stays open until it is closed', () => {
  const [busy, calm] = [6, 2].map((live) => flowFixture({ live, idle: 0 }));
  assert.equal(model.buildTopologyFlowView(busy, { open: true }).more.expanded, true);
  assert.equal(model.buildTopologyFlowView(calm, { open: true }).more.expanded, true, 'work that finishes does not close it');
  assert.equal(model.buildTopologyFlowView(calm).more.expanded, false);
});

test('buildTopologyFlowView names a helping device beside its subagent, and on the left only for its own work', () => {
  const now = Date.now();
  const session = (client, id, deviceId, extra = {}) => [`${client}:${id}`, {
    client, sessionId: id, title: id, projectLabel: 'app', latestModel: 'm', models: { m: 100 }, totalTokens: 100,
    lastUsedAt: new Date(now).toISOString(), turnEnded: false, sourceDevice: { deviceId, name: deviceId }, ...extra
  }];
  const flow = (rows, { helperId = 'pc', idle = [], native = {} } = {}) => model.buildTopologyFlowView(model.buildScopedOverview({
    stats: {
      localDeviceId: 'mac',
      nativeSessions: { today: native },
      devices: ['mac', ...idle, helperId].map((deviceId) => ({ deviceId, displayName: deviceId, platform: deviceId === 'mac' ? 'darwin' : 'win32',
        periods: { today: { totalTokens: 500, clients: { codex: 500 } } } })),
      periods: { today: { totalTokens: 1000, sessions: Object.fromEntries(rows) } }
    },
    periodKey: 'today', nowMs: now, liveRatesByDevice: { mac: 5, [helperId]: 5 }
  }).topology);
  const main = session('claude', 'main', 'mac', { t3ThreadId: 'thread-main' });
  const helper = session('codex', 'helper', 'pc', { t3ThreadId: 'thread-helper', t3ParentThreadId: 'thread-main' });
  const local = session('codex', 'local', 'mac', { parentClient: 'claude', parentSessionId: 'main' });
  const routes = (view) => view.devToHub.map((edge) => `${edge.from}->${edge.to}`).sort();

  const helping = flow([main, helper, local]);
  assert.deepEqual(helping.devices.map((device) => device.id), ['mac', 'pc'], 'a helping device has a card while a place is free');
  assert.deepEqual(routes(helping), ['mac->ws:app']);
  assert.deepEqual(helping.subagents.map((sub) => [sub.title, sub.remoteDevice?.id]), [['local', undefined], ['helper', 'pc']]);
  assert.deepEqual(helping.hubToEnd[0].deviceIds, ['mac'], 'hovering a route stays with the device that started it');

  const finished = flow([main, session('codex', 'helper', 'pc', { ...helper[1], turnEnded: true })]);
  assert.deepEqual(routes(finished), ['mac->ws:app'], 'a run that just finished draws no route for its device');

  const crowdedOut = flow([main, helper, local], { idle: ['i1', 'i2', 'i3', 'i4'] });
  assert.equal(crowdedOut.devices.length, 4);
  assert.deepEqual(crowdedOut.devices.slice(0, 2).map((device) => device.id), ['mac', 'pc'], 'helping comes before idling');

  const elsewhere = flow([main, session('codex', 'helper', 'pc', { ...helper[1], projectLabel: 'app-checkout' })]);
  assert.deepEqual(elsewhere.hubs.map((hub) => hub.id), ['ws:app'], 'no workspace is left without a device');

  const unplaced = flow([session('claude', 'main', 'mac', { ...main[1], projectLabel: '' }), helper]);
  assert.deepEqual(unplaced.hubs, [], 'a workspace only the helper uses is not a stand-in for an unknown one');

  const both = flow([main, helper, session('codex', 'own', 'pc', { projectLabel: 'site' })]);
  assert.deepEqual(both.devices.map((device) => device.id).sort(), ['mac', 'pc']);
  assert.deepEqual(routes(both), ['mac->ws:app', 'pc->ws:site']);
  assert.equal(both.devices.find((device) => device.id === 'pc').cardProject, 'site');
  assert.equal(both.subagents[0].remoteDevice.id, 'pc');

  // One frame per session needs the room of a card, so past four only its icon stays.
  const delegating = (count) => flow(Array.from({ length: count }, (_, i) => [
    session('claude', `m${i}`, 'mac', { t3ThreadId: `t${i}` }),
    session('codex', `h${i}`, 'pc', { t3ThreadId: `th${i}`, t3ParentThreadId: `t${i}` })
  ]).flat()).subagents.map((sub) => [sub.framed, sub.remoteDevice.id]);
  assert.deepEqual(delegating(4), Array(4).fill([true, 'pc']));
  assert.deepEqual(delegating(6), Array(6).fill([false, 'pc']), 'every helper keeps its name and device');

  const shared = flow([main, helper, session('codex', 'own', 'pc')]);
  assert.deepEqual(routes(shared), ['mac->ws:app', 'pc->ws:app']);

  const [nativeKey, nativeRow] = session('codex', 'helper', 'mac', { ...helper[1], sourceDevice: undefined });
  const here = flow([session('claude', 'main', 'pc', { t3ThreadId: 'thread-main' })], { native: { [nativeKey]: nativeRow } });
  assert.deepEqual(routes(here), ['pc->ws:app']);
  assert.equal(here.subagents[0].remoteDevice?.id, 'mac', 'this computer is named when it is the one helping');

  const sameName = flow([main, session('codex', 'helper', 'ws:app', { t3ThreadId: 'thread-helper', t3ParentThreadId: 'thread-main' })], { helperId: 'ws:app' });
  assert.deepEqual(routes(sameName), ['mac->ws:app'], 'a device id that reads like a workspace id is still a device');

  // Summed up, the card names only who is still helping.
  const crew = Array.from({ length: 13 }, (_, i) => session('codex', `local-${i}`, 'mac', { parentClient: 'claude', parentSessionId: 'main' }));
  const helpersOf = (rows) => flow(rows).endpoints[0].foldedHelpers.map((device) => device.id);
  assert.deepEqual(helpersOf([main, ...crew, helper]), ['pc']);
  assert.deepEqual(helpersOf([main, ...crew, session('codex', 'helper', 'pc', { ...helper[1], turnEnded: true })]), []);

  const orphan = flow([helper]);
  assert.deepEqual(orphan.devices.map((device) => device.id).includes('pc'), true, 'without its parent the run stands on its own');
  assert.deepEqual(routes(orphan), ['pc->ws:app']);
});

test('buildTopologyFlowView branches every live session once opened', () => {
  const now = Date.now();
  const sessions = Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['parent', 'child'].map((role) => [`codex:${role}-${i}`, {
    client: 'codex', sessionId: `${role}-${i}`, title: `${role} ${i}`, projectLabel: 'app', latestModel: 'm', models: { m: 10 }, totalTokens: 10,
    lastUsedAt: new Date(now).toISOString(), turnEnded: false, ...(role === 'child' ? { parentSessionId: `parent-${i}` } : {})
  }])).flat());
  const { topology } = model.buildScopedOverview({
    stats: { devices: [{ deviceId: 'mac', displayName: 'Mac', periods: { today: { totalTokens: 340 } } }], localDeviceId: 'mac', periods: { today: { totalTokens: 340, sessions } } },
    periodKey: 'today', nowMs: now
  });
  const view = model.buildTopologyFlowView(topology, { idleLimit: 12 });
  assert.equal(view.endpoints.length, 17);
  assert.equal(view.subagents.length, 17);
  assert.equal(view.endToSub.length, 17);
});

test('buildTopologyFlowView keeps a low-ranked tool that is the only source of a shown model', () => {
  const tools = Array.from({ length: 10 }, (_, i) => ({ id: `tool-${i}`, label: `Tool ${i}`, tokens: 100 - i,
    models: i === 9 ? [{ id: 'rare', tokens: 91 }] : i === 8 ? [] : [{ id: 'common', tokens: 100 - i }] }));
  const topology = model.buildTopologyGraph({
    fleet: { machines: [{ deviceId: 'mac', name: 'Mac', isLocal: true }] }, tools,
    models: [{ id: 'common', label: 'Common', tokens: 772 }, { id: 'rare', label: 'Rare', tokens: 91 }]
  });
  const view = model.buildTopologyFlowView(topology);
  assert.equal(view.mode, 'tools');
  assert.deepEqual(view.hubs.map((hub) => hub.id), [0, 1, 2, 9].map((i) => `tool:tool-${i}`));
  assert.ok(view.hubToEnd.some((edge) => edge.from === 'tool:tool-9' && edge.to === 'model:rare'));

  // Tools have no fold card, so the arrow is the only way to the other six.
  assert.equal(view.more.squeezed, true);
  const opened = model.buildTopologyFlowView(topology, { open: true });
  assert.equal(opened.hubs.length, 10, 'a tool without a model is drawn too');
  assert.deepEqual([opened.more.expanded, opened.more.squeezed], [true, false]);
});

test('buildSessionList keeps delegated work marked as a subagent when it has subagents but no listed parent', () => {
  const now = Date.now();
  const session = (id, extra) => ({ client: 'codex', sessionId: id, title: id, totalTokens: 10, models: { m: 10 },
    lastUsedAt: new Date(now).toISOString(), ...extra });
  const list = (extra) => model.buildScopedOverview({ stats: { localDeviceId: 'pc', devices: [{ deviceId: 'pc', displayName: 'PC' }],
    periods: { today: { totalTokens: 20, sessions: {
      'codex:run': session('run', { t3ThreadId: 'thread-run', ...extra }), 'codex:nested': session('nested', { parentSessionId: 'run' })
    } } } }, periodKey: 'today', nowMs: now }).sessions.map((row) => [row.subagentGroup, row.isSubagent]);
  assert.deepEqual(list({ t3ParentThreadId: 'elsewhere' }), [[true, true]]);
  assert.deepEqual(list({}), [[true, false]]);
});

test('alignTopologyBranches pulls branches to their sessions without overlap or leaving the column', () => {
  assert.deepEqual(model.alignTopologyBranches([10, 40], 100), [10, 40], 'free branches reach their session');
  assert.deepEqual(model.alignTopologyBranches([30, 10, 60], 100), [20, 20, 60], 'colliding branches meet halfway');
  assert.deepEqual(model.alignTopologyBranches([-20, 80], 50), [0, 50]);
  assert.deepEqual(model.alignTopologyBranches([15], -4), [0]);
});
