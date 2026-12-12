'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  activeClientsInPeriod,
  composeRolling24h,
  computeRolling24hWindow,
  nextLocalHourBoundaryMs,
  parseHourlyClientEntries
} = require('../../src/shared/usage/rolling24h');
const { emptyPeriod, extractUsageFromTokscale } = require('../../src/shared/usage');
const { syncPayload } = require('../../src/shared/syncPayload');
const { attachLocalNativeRanges, composeLocalSyncStats } = require('../../src/electron/syncDisplayStats');
const { deviceRecordFromAnchor } = require('../../src/shared/anchorSeed');
const { filterExchangesByPeriod } = require('../../src/shared/sessionDetail');
const { applyActivityPatch, materializeActivity } = require('../../src/shared/sessionActivityProjection');

const collectorPath = require.resolve('../../src/shared/collector');

function freshCollector() {
  delete require.cache[collectorPath];
  return require(collectorPath);
}

test('computeRolling24hWindow and nextLocalHourBoundaryMs compute exact local hour bounds', () => {
  const morning = new Date(2026, 11, 9, 9, 25, 10, 200);
  const wMorning = computeRolling24hWindow(morning);
  assert.equal(wMorning.todayKey, '2026-12-09');
  assert.equal(wMorning.yesterdayKey, '2026-12-08');
  assert.equal(wMorning.hour, 9);
  assert.equal(wMorning.startHourKey, '2026-12-08 10:00');
  assert.equal(wMorning.endHourKey, '2026-12-09 09:00');
  assert.equal(wMorning.endsAtMs, new Date(2026, 11, 9, 10, 0, 0, 0).getTime());
  assert.equal(nextLocalHourBoundaryMs(new Date(2026, 11, 9, 9, 59, 59, 999)), new Date(2026, 11, 9, 10, 0, 0, 0).getTime());

  const late = new Date(2026, 11, 9, 23, 15, 0, 0);
  const wLate = computeRolling24hWindow(late);
  assert.equal(wLate.startHourKey, '2026-12-09 00:00');
  assert.equal(wLate.endHourKey, '2026-12-09 23:00');
});

test('parseHourlyClientEntries filters by day, merges duplicate hours, and normalizes model aliases', () => {
  const buckets = parseHourlyClientEntries({
    entries: [
      { hour: '2026-12-07 23:00', models: ['gemini-4-neon'], input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: 1, messageCount: 1 },
      { hour: '2026-12-08 10:00', models: ['gemini-pro-orchestrator-neon'], input: 50, output: 5, cacheRead: 20, cacheWrite: 0, cost: 0.25, messageCount: 2 },
      { hour: '2026-12-08 10:00', models: ['gemini-4-hydrogen'], input: 30, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.15, messageCount: 1 },
      { hour: '2026-12-08 11:00', models: ['gemini-4-neon'], input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, messageCount: 0 }
    ]
  }, '2026-12-08', 'antigravity');

  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].hour, 10);
  assert.equal(buckets[0].input, 80);
  assert.equal(buckets[0].output, 10);
  assert.equal(buckets[0].cacheRead, 20);
  assert.equal(buckets[0].cost, 0.4);
  assert.equal(buckets[0].messageCount, 3);
  assert.deepEqual(buckets[0].models, ['gemini-4-hydrogen', 'gemini-4-neon']);
});

test('composeRolling24h reconciles exact hourly totals, per-model splits, disjoint reasoning, and session eligibility', () => {
  const yesterday = extractUsageFromTokscale({
    groupBy: 'client,workspace,session,model',
    entries: [
      {
        client: 'codex', sessionId: 'early', projectId: 'p-a', projectLabel: 'repo-a',
        model: 'gpt-6.2-astra', input: 1000, output: 200, cacheRead: 800, cacheWrite: 0, cost: 2.0, messageCount: 4,
        startedAt: new Date(2026, 11, 8, 1, 0).toISOString(), lastUsedAt: new Date(2026, 11, 8, 2, 0).toISOString()
      },
      {
        client: 'codex', sessionId: 'late', projectId: 'p-b', projectLabel: 'repo-b',
        model: 'gpt-6.2-sol', input: 500, output: 100, cacheRead: 400, cacheWrite: 0, cost: 1.0, messageCount: 3,
        startedAt: new Date(2026, 11, 8, 15, 0).toISOString(), lastUsedAt: new Date(2026, 11, 8, 15, 30).toISOString()
      },
      {
        client: 'antigravity-extension', sessionId: 'agy-early', projectId: 'p-c', projectLabel: 'repo-c',
        model: 'gemini-4-neon', input: 100, output: 50, reasoning: 50, cacheRead: 200, cacheWrite: 0, cost: 0.5, messageCount: 1,
        startedAt: new Date(2026, 11, 8, 8, 0).toISOString(), lastUsedAt: new Date(2026, 11, 8, 8, 15).toISOString()
      },
      {
        client: 'antigravity-extension', sessionId: 'agy-late', projectId: 'p-c', projectLabel: 'repo-c',
        model: 'gemini-4-neon', input: 300, output: 150, reasoning: 150, cacheRead: 600, cacheWrite: 0, cost: 1.5, messageCount: 2,
        startedAt: new Date(2026, 11, 8, 18, 0).toISOString(), lastUsedAt: new Date(2026, 11, 8, 18, 20).toISOString()
      }
    ]
  });

  const today = extractUsageFromTokscale({
    groupBy: 'client,workspace,session,model',
    entries: [
      {
        client: 'codex', sessionId: 'today-s1', projectId: 'p-b', projectLabel: 'repo-b',
        model: 'gpt-6.2-sol', input: 200, output: 50, cacheRead: 100, cacheWrite: 0, cost: 0.4, messageCount: 2,
        startedAt: new Date(2026, 11, 9, 9, 0).toISOString(), lastUsedAt: new Date(2026, 11, 9, 9, 10).toISOString()
      }
    ]
  });

  const yesterdayHourly = {
    dayKey: '2026-12-08',
    clients: {
      codex: [
        { hour: 1, input: 1000, output: 200, cacheRead: 800, cacheWrite: 0, cost: 2.0, messageCount: 4, models: ['gpt-6.2-astra'] },
        { hour: 15, input: 500, output: 100, cacheRead: 400, cacheWrite: 0, cost: 1.0, messageCount: 3, models: ['gpt-6.2-sol'] }
      ],
      antigravity: [
        { hour: 8, input: 100, output: 50, cacheRead: 200, cacheWrite: 0, cost: 0.5, messageCount: 1, models: ['gemini-4-neon'] },
        { hour: 18, input: 300, output: 150, cacheRead: 600, cacheWrite: 0, cost: 1.5, messageCount: 2, models: ['gemini-4-neon'] }
      ]
    }
  };

  assert.deepEqual(activeClientsInPeriod(yesterday), ['antigravity', 'codex']);

  // At 09:25 local time, cutoff is 2026-12-08 10:00 -> keeps codex:late (1000), agy-late (1200 incl. 150 reasoning), and today-s1 (350).
  const composed = composeRolling24h({
    yesterday,
    yesterdayHourly,
    today,
    now: new Date(2026, 11, 9, 9, 25, 0)
  });

  assert.ok(composed);
  const { rolling24hPeriod: p, rolling24hWindow: w } = composed;
  assert.equal(w.startHourKey, '2026-12-08 10:00');
  assert.equal(p.totalTokens, 1000 + 1200 + 350);
  assert.equal(p.costUsd, 2.9);
  assert.equal(p.clients.codex, 1350);
  assert.equal(p.clients.antigravity, 1200);
  assert.equal(p.models['gpt-6.2-sol'], 1350);
  assert.equal(p.models['gpt-6.2-astra'], undefined);
  assert.equal(p.models['gemini-4-neon'], 1200);
  // Disjoint reasoning folded into outputTokens closes cacheRead + cacheMiss + output === totalTokens.
  assert.equal(p.outputTokens, 100 + 300 + 50);
  assert.equal(p.cacheReadTokens, 400 + 600 + 100);
  assert.equal(p.last24hSessionsExact, true);
  assert.deepEqual(Object.keys(p.sessions).sort(), ['antigravity:agy-late', 'codex:late', 'codex:today-s1']);
  assert.equal(p.projects['repo-b'].tokens, 1350);
  assert.equal(p.messageCount, 3 + 2 + 2);
});

test('composeRolling24h marks sessions/projects unavailable when a yesterday session straddles the 24h cutoff', () => {
  const yesterday = extractUsageFromTokscale({
    groupBy: 'client,workspace,session,model',
    entries: [
      {
        client: 'codex', sessionId: 'straddle', workspaceKey: '/repo', workspaceLabel: 'repo',
        model: 'gpt-6.2-sol', input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1.0, messageCount: 10,
        startedAt: new Date(2026, 11, 8, 2, 0).toISOString(), lastUsedAt: new Date(2026, 11, 8, 18, 0).toISOString()
      }
    ]
  });
  const today = extractUsageFromTokscale({
    groupBy: 'client,workspace,session,model',
    entries: [
      {
        client: 'codex', sessionId: 'today-only', workspaceKey: '/repo', workspaceLabel: 'repo',
        model: 'gpt-6.2-sol', input: 200, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.2, messageCount: 2,
        startedAt: new Date(2026, 11, 9, 9, 0).toISOString(), lastUsedAt: new Date(2026, 11, 9, 9, 5).toISOString()
      }
    ]
  });
  const yesterdayHourly = {
    dayKey: '2026-12-08',
    clients: {
      codex: [
        { hour: 2, input: 700, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.7, messageCount: 7, models: ['gpt-6.2-sol'] },
        { hour: 18, input: 300, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.3, messageCount: 3, models: ['gpt-6.2-sol'] }
      ]
    }
  };

  const composed = composeRolling24h({
    yesterday,
    yesterdayHourly,
    today,
    now: new Date(2026, 11, 9, 9, 25, 0)
  });

  assert.equal(composed.rolling24hPeriod.totalTokens, 500);
  assert.equal(composed.rolling24hPeriod.costUsd, 0.5);
  assert.equal(composed.rolling24hPeriod.last24hSessionsExact, false);
  assert.deepEqual(composed.rolling24hPeriod.sessions, {});
  assert.deepEqual(composed.rolling24hPeriod.projects, {});
  assert.equal(composed.rolling24hPeriod.messageCount, 5);
});

test('composeRolling24h at 23:xx equals today with exact sessions and fails closed on missing hourly or WSL', () => {
  const today = extractUsageFromTokscale({
    groupBy: 'client,workspace,session,model',
    entries: [{ client: 'claude', sessionId: 's1', workspaceKey: '/r', workspaceLabel: 'r', model: 'opus', input: 400, output: 100, cost: 0.5, messageCount: 2 }]
  });
  const at23 = composeRolling24h({
    yesterday: emptyPeriod(),
    yesterdayHourly: null,
    today,
    now: new Date(2026, 11, 9, 23, 15, 0)
  });
  assert.equal(at23.rolling24hPeriod.totalTokens, 500);
  assert.equal(at23.rolling24hPeriod.last24hSessionsExact, true);
  assert.ok(at23.rolling24hPeriod.sessions['claude:s1']);

  const nonEmptyYesterday = extractUsageFromTokscale({
    entries: [{ client: 'claude', sessionId: 'y1', model: 'opus', input: 100, output: 0, cost: 0.1 }]
  });
  // Snapshot-only client returning 0 hourly buckets fails closed.
  assert.equal(composeRolling24h({
    yesterday: nonEmptyYesterday,
    yesterdayHourly: { dayKey: '2026-12-08', clients: { claude: [] } },
    today,
    now: new Date(2026, 11, 9, 9, 0, 0)
  }), null);
  // WSL usage fails closed.
  assert.equal(composeRolling24h({
    yesterday: emptyPeriod(),
    yesterdayHourly: { dayKey: '2026-12-08', clients: {} },
    today,
    wslAllTime: { totalTokens: 10, costUsd: 0.01 },
    now: new Date(2026, 11, 9, 9, 0, 0)
  }), null);
});

test('collector caches yesterdayHourly on full scan, reuses it on watch ticks, drops expired hours, and stays off wire', async () => {
  const { collectUsageOnce } = freshCollector();
  const TODAY = '2026-11-24';
  const YESTERDAY = '2026-11-23';
  const hourlyCalls = [];

  const windowReports = (windows) => Object.fromEntries(windows.map(({ name }) => {
    if (name === 'today') {
      return [name, { groupBy: 'client,session,model', entries: [{ client: 'claude', sessionId: 't1', model: 'opus', input: 100, output: 0, cost: 0.1 }] }];
    }
    if (name === `d${YESTERDAY}`) {
      return [name, {
        groupBy: 'client,session,model',
        entries: [
          { client: 'claude', sessionId: 'y-early', model: 'opus', input: 500, output: 0, cost: 0.5 },
          { client: 'claude', sessionId: 'y-late', model: 'opus', input: 300, output: 0, cost: 0.3 }
        ],
        sessions: [
          { client: 'claude', sessionId: 'y-early', firstActiveMs: new Date(2026, 10, 23, 10, 0).getTime(), lastActiveMs: new Date(2026, 10, 23, 10, 30).getTime() },
          { client: 'claude', sessionId: 'y-late', firstActiveMs: new Date(2026, 10, 23, 20, 0).getTime(), lastActiveMs: new Date(2026, 10, 23, 20, 30).getTime() }
        ]
      }];
    }
    return [name, { groupBy: 'client,session,model', entries: [] }];
  }));

  let captured = null;
  const full = await collectUsageOnce({
    clients: 'claude',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'rolling-24h-test',
    agentVersion: 'test',
    limitsEnabled: false,
    historyEnabled: false,
    nativeRangesEnabled: true,
    now: new Date(2026, 10, 24, 9, 30, 0),
    collectWslUsage: async () => ({ bundle: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, detected: [] }),
    runTokscaleWindows: async ({ windows }) => windowReports(windows),
    runTokscaleHourly: async ({ clients, day }) => {
      hourlyCalls.push({ clients, day });
      return {
        entries: [
          { hour: `${YESTERDAY} 10:00`, clients: ['claude'], models: ['opus'], input: 500, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5, messageCount: 2 },
          { hour: `${YESTERDAY} 20:00`, clients: ['claude'], models: ['opus'], input: 300, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.3, messageCount: 1 }
        ]
      };
    },
    runTokscale: async () => assert.fail('serial scans must not run'),
    onAnchorComputed: (value) => { captured = value; }
  });

  assert.deepEqual(hourlyCalls, [{ clients: 'claude', day: YESTERDAY }]);
  // At 09:30, startHour is 10:00 -> includes both 10:00 (500) and 20:00 (300) plus today (100).
  assert.equal(full.rolling24hPeriod.totalTokens, 900);
  assert.equal(full.rolling24hWindow.startHourKey, `${YESTERDAY} 10:00`);

  // Wire payload must strip rolling24hPeriod / rolling24hWindow.
  const payload = syncPayload(full);
  assert.equal(payload.rolling24hPeriod, undefined);
  assert.equal(payload.rolling24hWindow, undefined);

  // Watch tick at 10:05 reuses anchor.yesterdayHourly with 0 hourly scans and drops yesterday 10:00!
  const watch = await collectUsageOnce({
    clients: 'claude',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'rolling-24h-test',
    agentVersion: 'test',
    limitsEnabled: false,
    historyEnabled: false,
    nativeRangesEnabled: true,
    now: new Date(2026, 10, 24, 10, 5, 0),
    todayOnlyAnchor: {
      dateKey: TODAY,
      today: captured.windowsPeriods.today,
      month: captured.windowsPeriods.month,
      allTime: captured.windowsPeriods.allTime,
      todayPartitions: captured.todayPartitions,
      nativePastRanges: captured.nativePastRanges,
      yesterdayHourly: captured.yesterdayHourly
    },
    collectWslUsage: async () => ({ bundle: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, detected: [] }),
    runTokscaleWindows: async () => assert.fail('watch tick must not run full windows'),
    runTokscaleHourly: async () => assert.fail('watch tick must reuse anchored yesterdayHourly'),
    runTokscale: async () => ({
      groupBy: 'client,session,model',
      entries: [{ client: 'claude', sessionId: 't1', model: 'opus', input: 250, output: 0, cost: 0.25 }]
    })
  });

  // At 10:05, startHour is 11:00 -> yesterday 10:00 (500) dropped; yesterday 20:00 (300) + fresh today (250) = 550.
  assert.equal(watch.rolling24hPeriod.totalTokens, 550);
  assert.equal(watch.rolling24hWindow.startHourKey, `${YESTERDAY} 11:00`);

  // Display projection attaches last24h locally and in single-device sync, but omits it in multi-device sync.
  const localDisplay = attachLocalNativeRanges({ periods: {} }, watch);
  assert.equal(localDisplay.periods.last24h.totalTokens, 550);
  assert.equal(localDisplay.rolling24hWindow.hour, 10);

  const singleSync = composeLocalSyncStats({ devices: [] }, watch, { nowMs: new Date(2026, 10, 24, 10, 5, 0).getTime() });
  assert.equal(singleSync.periods.last24h.totalTokens, 550);
  const multiSync = composeLocalSyncStats({
    devices: [{ deviceId: 'remote-mac', updatedAt: new Date(2026, 10, 24, 10, 4, 0).toISOString(), periods: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() } }]
  }, watch, { nowMs: new Date(2026, 10, 24, 10, 5, 0).getTime() });
  assert.equal(multiSync.periods.last24h, undefined);
  assert.equal(multiSync.rolling24hWindow, undefined);
});

test('anchorSeed restores rolling24h from saved yesterdayHourly and sessionDetail filters time:<start>:<end>', () => {
  const { collectionCalendarKey, configFingerprint } = freshCollector();
  const now = new Date(2026, 10, 24, 10, 5, 0);
  const TODAY = '2026-11-24';
  const YESTERDAY = '2026-11-23';
  const today = extractUsageFromTokscale({
    entries: [{ client: 'claude', sessionId: 't1', model: 'opus', input: 100, output: 0, cost: 0.1 }]
  });
  const yesterday = extractUsageFromTokscale({
    entries: [{ client: 'claude', sessionId: 'y1', model: 'opus', input: 300, output: 0, cost: 0.3 }]
  });
  const saved = {
    dateKey: TODAY,
    calendarKey: collectionCalendarKey(now),
    configFingerprint: configFingerprint('claude', '2024-01-01', true),
    fullScanAt: now.toISOString(),
    today,
    month: today,
    allTime: today,
    nativePastRanges: {
      todayKey: TODAY,
      weekStartsOn: 1,
      starts: { yesterday: YESTERDAY, week: '2026-11-23', last7: '2026-11-18', last30: '2026-10-26' },
      periods: { yesterday, week: yesterday, last7: yesterday, last30: yesterday },
      codexDotsUsage: false
    },
    yesterdayHourly: {
      dayKey: YESTERDAY,
      clients: {
        claude: [{ hour: 20, input: 300, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.3, messageCount: 1, models: ['opus'] }]
      }
    }
  };
  const seeded = deviceRecordFromAnchor(saved, {
    clients: 'claude',
    allTimeSince: '2024-01-01',
    projectsEnabled: true,
    nativeRangesEnabled: true,
    weekStartsOn: 1,
    now
  });
  assert.equal(seeded.rolling24hPeriod.totalTokens, 400);
  assert.equal(seeded.rolling24hWindow.hour, 10);

  // Activity overlay reaches rolling24hPeriod on collector summaries.
  const liveAt = now.toISOString();
  const patched = materializeActivity(applyActivityPatch(
    { today, month: today, allTime: today, rolling24hPeriod: seeded.rolling24hPeriod },
    { observations: [{ client: 'claude', sessionId: 't1', liveActivity: { state: 'running', observedAt: liveAt, source: 'process' } }] }
  ));
  assert.equal(patched.rolling24hPeriod.sessions['claude:t1'].liveActivity.state, 'running');

  // Session detail `time:<startsAtMs>:<endsAtMs>` filters turns inside the 24h window.
  const startMs = new Date(2026, 10, 23, 11, 0, 0).getTime();
  const endMs = new Date(2026, 10, 24, 11, 0, 0).getTime();
  const filtered = filterExchangesByPeriod([
    {
      turns: [
        { timestamp: new Date(2026, 10, 23, 10, 59, 0).toISOString(), tokens: 10 },
        { timestamp: new Date(2026, 10, 23, 11, 0, 0).toISOString(), tokens: 20 },
        { timestamp: new Date(2026, 10, 24, 9, 0, 0).toISOString(), tokens: 30 }
      ]
    }
  ], `time:${startMs}:${endMs}`, now);
  assert.equal(filtered.length, 1);
  assert.deepEqual(filtered[0].turns.map((turn) => turn.tokens), [20, 30]);
});
