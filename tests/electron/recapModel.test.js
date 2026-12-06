'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { GRID_WEEKS, shortModelLabel, buildRecapSnapshot } = require('../../src/electron/renderer/dashboard/recapModel');

function isoDay(year, month1, day) {
  return `${year}-${String(month1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDayIso(iso, delta) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

test('recapModel handles empty and invalid histories safely', () => {
  const empty = buildRecapSnapshot(null, { todayKey: '2026-12-06' });
  assert.equal(empty.hasData, false);
  assert.equal(empty.stackAngle, 'none');
  assert.equal(empty.archetypeId, 'explorer');
  assert.equal(empty.cells.length, GRID_WEEKS * 7);
  for (const cell of empty.cells) {
    assert.equal(new Date(`${cell.date}T00:00:00Z`).getUTCDay(), cell.row);
  }
});

test('shortModelLabel strips vendor prefix, date stamps, and :latest safely', () => {
  assert.equal(shortModelLabel('anthropic/claude-opus-4-5-20251101'), 'claude-opus-4-5');
  assert.equal(shortModelLabel('openai/gpt-5.3-codex'), 'gpt-5.3-codex');
  assert.equal(shortModelLabel('qwen3-coder:latest'), 'qwen3-coder');
  assert.equal(shortModelLabel('20250514'), '20250514');
  assert.equal(shortModelLabel(''), '');
});

test('recapModel aligns 52x7 grid to Sun..Sat, picks range cleanly, and tracks streak + peak forensics', () => {
  const daily = [];
  // Feb early peak (2026-02-10 Tuesday) inside 12-day streak + a gap before March
  for (let d = 1; d <= 12; d += 1) {
    daily.push({
      date: isoDay(2026, 2, d),
      tokens: d === 10 ? 50_000_000 : 5_000_000,
      cost: 12,
      outputTokens: 400_000,
      cacheReadTokens: 4_000_000,
      messages: 10,
      activeTimeMs: 3_600_000,
      perClient: { claude: { tokens: d === 10 ? 50_000_000 : 5_000_000 } },
      perModel: { 'anthropic/claude-opus-4-5-20251101': { tokens: d === 10 ? 50_000_000 : 5_000_000 } }
    });
  }
  daily.push({ date: '2026-02-20', tokens: 2_000_000, cost: 2, perClient: { claude: { tokens: 2_000_000 } } });
  const earlySnap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' });
  assert.equal(earlySnap.hasData, true);
  assert.equal(earlySnap.rangeId, '2026');
  assert.equal(earlySnap.isPartialCoverage, true);
  assert.equal(earlySnap.longestStreak, 12);
  assert.equal(earlySnap.longestBreakDays, 7); // Feb 13..Feb 19
  assert.equal(earlySnap.streakStartDate, '2026-02-01');
  assert.equal(earlySnap.streakEndDate, '2026-02-12');
  assert.equal(earlySnap.peak?.date, '2026-02-10');
  assert.equal(earlySnap.peak?.inStreak, true);
  assert.equal(earlySnap.peak?.streakDay, 10);
  assert.equal(earlySnap.peak?.topModelLabel, 'claude-opus-4-5');
  assert.ok((earlySnap.peak?.shareOfMonthPct || 0) >= 45);
  assert.equal(earlySnap.peakAngle, 'streakPeak');
  assert.ok(earlySnap.peakFocusPanX > 150, `early peak panX should shift right: ${earlySnap.peakFocusPanX}`);
  assert.equal(new Date(`${earlySnap.cells[earlySnap.peak.col * 7 + earlySnap.peak.row].date}T00:00:00Z`).getUTCDay(), earlySnap.peak.row);

  // Late-year peak should shift panX negative to keep right side in view
  const lateDaily = [
    { date: '2026-01-05', tokens: 2_000_000, cost: 2, perClient: { claude: { tokens: 2_000_000 } } },
    { date: '2026-11-18', tokens: 80_000_000, cost: 80, perClient: { codex: { tokens: 80_000_000 } } }
  ];
  const lateSnap = buildRecapSnapshot({ daily: lateDaily }, { todayKey: '2026-12-06' });
  assert.ok(lateSnap.peakFocusPanX < 0, `late peak panX should shift left: ${lateSnap.peakFocusPanX}`);
});

test('recapModel computes trajectoryKinds, daysToHalf, daysPerWeek, and busiestMonth', () => {
  // Accelerated: >= 60d span, >= 3 months, 2nd half >= 1.6x 1st half
  const accelDaily = [
    { date: '2026-01-10', tokens: 5_000_000 },
    { date: '2026-01-15', tokens: 5_000_000 },
    { date: '2026-03-10', tokens: 8_000_000 },
    { date: '2026-05-10', tokens: 20_000_000 },
    { date: '2026-05-11', tokens: 25_000_000 }
  ];
  const accel = buildRecapSnapshot({ daily: accelDaily }, { todayKey: '2026-12-06' });
  assert.equal(accel.trajectoryKind, 'accelerated');
  assert.ok(accel.accelerationRatio >= 1.6);
  assert.equal(accel.busiestMonth?.month, '2026-05');

  // Frontloaded: >= 60d span, >= 3 months, 1st half >= 1.6x 2nd half
  const frontDaily = [
    { date: '2026-01-10', tokens: 25_000_000 },
    { date: '2026-01-11', tokens: 20_000_000 },
    { date: '2026-03-10', tokens: 8_000_000 },
    { date: '2026-05-10', tokens: 5_000_000 },
    { date: '2026-05-15', tokens: 5_000_000 }
  ];
  const front = buildRecapSnapshot({ daily: frontDaily }, { todayKey: '2026-12-06' });
  assert.equal(front.trajectoryKind, 'frontloaded');
  assert.ok(front.decelerationRatio >= 1.6);

  // Concentrated: >= 15 active days, top <= 22% of days produce 50% of total
  const concDaily = [];
  for (let d = 1; d <= 20; d += 1) {
    concDaily.push({ date: isoDay(2026, 4, d), tokens: d <= 2 ? 30_000_000 : 1_000_000 });
  }
  const conc = buildRecapSnapshot({ daily: concDaily }, { todayKey: '2026-12-06' });
  assert.equal(conc.daysToHalf, 2);
  assert.equal(conc.daysToHalfPct, 10);
  assert.equal(conc.trajectoryKind, 'concentrated');

  // Relentless: >= 28 active days and >= 5.2 days/week
  const relDaily = [];
  for (let i = 0; i < 32; i += 1) {
    relDaily.push({ date: addDayIso('2026-07-01', i), tokens: 4_000_000 });
  }
  const rel = buildRecapSnapshot({ daily: relDaily }, { todayKey: '2026-12-06' });
  assert.equal(rel.trajectoryKind, 'relentless');
  assert.ok(rel.daysPerWeek >= 5.2);

  // Steady vs early
  const steadyDaily = Array.from({ length: 8 }, (_, i) => ({ date: isoDay(2026, 8, i * 3 + 1), tokens: 3_000_000 }));
  assert.equal(buildRecapSnapshot({ daily: steadyDaily }, { todayKey: '2026-12-06' }).trajectoryKind, 'steady');
  assert.equal(buildRecapSnapshot({ daily: [{ date: '2026-08-01', tokens: 1_000_000 }] }, { todayKey: '2026-12-06' }).trajectoryKind, 'early');
});

test('recapModel derives session anatomy, readToWriteRatio, turnDepthGrowth, and depthAngles', () => {
  // deeperTurns: >= 12 message days, >= 40 messages, early >= 1000, >= 1.5x growth
  const deeperDaily = [];
  for (let i = 0; i < 15; i += 1) {
    const isLate = i >= 10;
    const tokens = isLate ? 30_000_000 : 10_000_000;
    deeperDaily.push({
      date: addDayIso('2026-03-01', i * 3),
      tokens,
      outputTokens: isLate ? 1_000_000 : 500_000,
      cacheReadTokens: isLate ? 24_000_000 : 7_000_000,
      cacheWriteTokens: 1_000_000,
      tokenComponentsAvailable: true,
      messages: 500
    });
  }
  const deeper = buildRecapSnapshot({ daily: deeperDaily }, { todayKey: '2026-12-06' });
  assert.equal(deeper.depthAngle, 'deeperTurns');
  assert.equal(deeper.turnDepthGrowth, 3);
  assert.equal(deeper.hasAnatomy, true);
  assert.equal(deeper.anatomySegments.reduce((s, x) => s + x.pct, 0), 100);
  assert.ok(deeper.readToWriteRatio >= 10);

  // contextLeverage: cacheHitPct >= 60 & readToWriteRatio >= 6 without turn growth
  const ctxLev = buildRecapSnapshot({
    daily: [{
      date: '2026-06-01',
      tokens: 20_000_000,
      cacheReadTokens: 16_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 1_000_000,
      tokenComponentsAvailable: true
    }]
  }, { todayKey: '2026-12-06' });
  assert.equal(ctxLev.depthAngle, 'contextLeverage');
  assert.ok(ctxLev.readToWriteRatio >= 19);

  // heavyTurns & compact dailyTotals fallback (hasAnatomy === false, monthlyPace populated)
  const heavy = buildRecapSnapshot({
    daily: [{ date: '2026-06-02', tokens: 200_000, messages: 10 }]
  }, { todayKey: '2026-12-06' });
  assert.equal(heavy.depthAngle, 'heavyTurns');
  assert.equal(heavy.tokensPerMessage, 20_000);

  const compact = buildRecapSnapshot({
    dailyTotals: [
      { date: '2026-01-10', tokens: 2_000_000 },
      { date: '2026-02-10', tokens: 5_000_000 }
    ]
  }, { todayKey: '2026-12-06' });
  assert.equal(compact.hasAnatomy, false);
  assert.equal(compact.depthAngle, 'busiestWeek');
  assert.equal(compact.monthlyPace.length, 2);
});

test('recapModel derives chronological phases, toolTakeover, modelShift, costVolumeSplit, and stackAngles', () => {
  const daily = [
    {
      date: '2026-01-15',
      tokens: 10_000_000,
      cost: 10,
      perClient: { claude: { tokens: 9_000_000, cost: 20 }, synthetic: { tokens: 99_000_000 } },
      perModel: { 'anthropic/claude-opus-4-5-20251101': { tokens: 9_000_000 } }
    },
    {
      date: '2026-06-15',
      tokens: 12_000_000,
      cost: 12,
      perClient: { codex: { tokens: 8_000_000, cost: 4 }, claude: { tokens: 4_000_000, cost: 16 } },
      perModel: { 'openai/gpt-5.3-codex': { tokens: 8_000_000 } }
    },
    {
      date: '2026-11-10',
      tokens: 20_000_000,
      cost: 20,
      perClient: { 'antigravity-cli': { tokens: 10_000_000, cost: 2 }, claude: { tokens: 6_000_000, cost: 18 }, hermes: { tokens: 4_000_000, cost: 1 } },
      perModel: { 'gemini-3.1-pro': { tokens: 10_000_000 } }
    }
  ];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' });
  assert.equal(snap.phases.length, 3);
  assert.equal(snap.evolutionKind, 'expanded');
  assert.equal(snap.stackAngle, 'takeover');
  assert.equal(snap.toolTakeover?.fromId, 'claude');
  assert.equal(snap.toolTakeover?.toId, 'antigravity');
  assert.equal(snap.toolTakeover?.month, '2026-11');
  assert.equal(snap.breakoutTool?.id, 'antigravity');
  assert.equal(snap.modelShift?.fromLabel, 'claude-opus-4-5');
  assert.equal(snap.modelShift?.toLabel, 'gemini-3.1-pro');
  assert.equal(snap.modelCount, 3);
  assert.equal(snap.topModel?.label, 'gemini-3.1-pro');
  assert.equal(snap.phases[0].topClient, 'claude');
  assert.equal(snap.phases[0].topModelLabel, 'claude-opus-4-5');
  assert.equal(snap.phases[1].topClient, 'codex');
  assert.equal(snap.phases[2].topClient, 'antigravity');
  assert.equal(snap.costVolumeSplit, null); // claude led both volume and cost here
  assert.ok(snap.tools.every((t) => t.id !== 'synthetic' && t.id !== 'antigravity-cli'));
  assert.equal(snap.tools.reduce((s, t) => s + t.pct, 0), 100);

  // Explicit costVolumeSplit divergence (vol #1 codex, cost #1 claude)
  const splitSnap = buildRecapSnapshot({
    daily: [{
      date: '2026-09-01',
      tokens: 100_000_000,
      cost: 100,
      perClient: {
        codex: { tokens: 70_000_000, cost: 25 },
        claude: { tokens: 30_000_000, cost: 75 }
      }
    }]
  }, { todayKey: '2026-12-06' });
  assert.equal(splitSnap.costVolumeSplit?.volId, 'codex');
  assert.equal(splitSnap.costVolumeSplit?.costId, 'claude');
  assert.equal(splitSnap.stackAngle, 'duo');

  // expanded without client takeover (claude stays #1, hermes breaks out >= 15%)
  const expandedSnap = buildRecapSnapshot({
    daily: [
      { date: '2026-01-15', tokens: 10_000_000, perClient: { claude: { tokens: 10_000_000 } } },
      { date: '2026-06-15', tokens: 10_000_000, perClient: { claude: { tokens: 6_000_000 }, hermes: { tokens: 4_000_000 } } }
    ]
  }, { todayKey: '2026-12-06' });
  assert.equal(expandedSnap.stackAngle, 'expanded');
  assert.equal(expandedSnap.breakoutTool?.id, 'hermes');

  // modelUpgrade without client takeover
  const modelUpSnap = buildRecapSnapshot({
    daily: [
      { date: '2026-02-01', tokens: 5_000_000, perClient: { claude: { tokens: 5_000_000 } }, perModel: { 'claude-sonnet-4-20250514': { tokens: 5_000_000 } } },
      { date: '2026-05-01', tokens: 5_000_000, perClient: { claude: { tokens: 5_000_000 } }, perModel: { 'claude-opus-4-5': { tokens: 5_000_000 } } }
    ]
  }, { todayKey: '2026-12-06' });
  assert.equal(modelUpSnap.stackAngle, 'modelUpgrade');

  // loyalist (>= 75% single tool, no model shift)
  const loyalistSnap = buildRecapSnapshot({
    daily: [{ date: '2026-02-01', tokens: 5_000_000, perClient: { claude: { tokens: 4_500_000 }, codex: { tokens: 500_000 } } }]
  }, { todayKey: '2026-12-06' });
  assert.equal(loyalistSnap.stackAngle, 'loyalist');
});

test('recapModel filters partial/current months out of peakBeatsMonth and computes weekly shifts', () => {
  // May has only 3 active days (must be rejected), Dec is todayKey month (must be rejected),
  // July has 6 active days totaling 40M (< Aug peak 50M) -> should match peakBeatsMonth!
  const daily = [
    { date: '2026-05-01', tokens: 1_000_000 },
    { date: '2026-05-02', tokens: 1_000_000 },
    { date: '2026-05-03', tokens: 1_000_000 },
    { date: '2026-07-01', tokens: 6_000_000, perClient: { claude: { tokens: 6_000_000 } } },
    { date: '2026-07-02', tokens: 6_000_000, perClient: { claude: { tokens: 6_000_000 } } },
    { date: '2026-07-03', tokens: 6_000_000, perClient: { claude: { tokens: 6_000_000 } } },
    { date: '2026-07-04', tokens: 8_000_000, perClient: { codex: { tokens: 8_000_000 } } },
    { date: '2026-07-05', tokens: 8_000_000, perClient: { codex: { tokens: 8_000_000 } } },
    { date: '2026-07-06', tokens: 6_000_000, perClient: { claude: { tokens: 6_000_000 } } },
    { date: '2026-08-12', tokens: 50_000_000, perClient: { claude: { tokens: 50_000_000 } } },
    { date: '2026-12-01', tokens: 1_000_000 },
    { date: '2026-12-02', tokens: 1_000_000 },
    { date: '2026-12-03', tokens: 1_000_000 },
    { date: '2026-12-04', tokens: 1_000_000 },
    { date: '2026-12-05', tokens: 1_000_000 }
  ];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' });
  assert.equal(snap.peakBeatsMonth?.month, '2026-07');
  assert.equal(snap.peakAngle, 'beatMonth');

  // Weekend-heavy with weekday/weekend tool shift
  const weShift = buildRecapSnapshot({
    daily: [
      { date: '2026-07-06', tokens: 10_000_000, perClient: { claude: { tokens: 10_000_000 } } }, // Mon
      { date: '2026-07-11', tokens: 10_000_000, perClient: { codex: { tokens: 10_000_000 } } }   // Sat
    ]
  }, { todayKey: '2026-12-06' });
  assert.equal(weShift.weekendSharePct, 50);
  assert.equal(weShift.rhythmAngle, 'weekendHeavy');
  assert.equal(weShift.weekendToolShift?.weekdayId, 'claude');
  assert.equal(weShift.weekendToolShift?.weekendId, 'codex');

  // weekdayStrict (<= 10% weekend share, >= 14 active days)
  const wdStrictDaily = [];
  for (let i = 0; i < 20; i += 1) {
    const dt = addDayIso('2026-07-06', i);
    const wd = new Date(`${dt}T00:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6) wdStrictDaily.push({ date: dt, tokens: 5_000_000 });
  }
  assert.equal(buildRecapSnapshot({ daily: wdStrictDaily }, { todayKey: '2026-12-06' }).rhythmAngle, 'weekdayStrict');
});

test('recapModel aggregates top-4 tools + other, weekday cadence, and prompt cache efficiency', () => {
  const daily = [
    // 2026-06-02 (Tue), 2026-06-06 (Sat)
    {
      date: '2026-06-02',
      tokens: 60_000_000,
      cost: 0,
      unpricedTokens: 60_000_000,
      cacheReadTokens: 48_000_000,
      perClient: {
        claude: { tokens: 20_000_000 },
        codex: { tokens: 15_000_000 },
        antigravity: { tokens: 10_000_000 },
        hermes: { tokens: 8_000_000 },
        cursor: { tokens: 4_000_000 },
        opencode: { tokens: 3_000_000 }
      }
    },
    {
      date: '2026-06-06',
      tokens: 40_000_000,
      cost: 0,
      unpricedTokens: 40_000_000,
      cacheReadTokens: 32_000_000,
      perClient: { claude: { tokens: 40_000_000 } }
    }
  ];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' });
  assert.equal(snap.hasCost, false);
  assert.equal(snap.hasCache, true);
  assert.equal(snap.cacheHitPct, 80);
  assert.equal(snap.cacheReuseFactor, 5);
  assert.equal(snap.topWeekday, 2); // Tuesday
  assert.equal(snap.quietWeekday, 6); // Saturday
  assert.equal(snap.topVsQuietRatio, 1.5);
  assert.ok(snap.weekendActivePct > 0);
  assert.equal(snap.tools.length, 5);
  assert.equal(snap.tools[4].isOther, true);
  assert.equal(snap.tools.reduce((s, x) => s + x.pct, 0), 100);
});

test('recapModel gates timeMetrics cleanly and distinguishes all 7 behavioral archetypes', () => {
  const daily = [];
  for (let i = 1; i <= 25; i += 1) {
    daily.push({
      date: isoDay(2026, 3, i),
      tokens: 4_000_000,
      cost: 5,
      perClient: { claude: { tokens: 2_000_000 }, codex: { tokens: 1_200_000 }, hermes: { tokens: 800_000 } }
    });
  }
  const conductor = buildRecapSnapshot({
    daily,
    summary: { totalTokens: 100_000_000, timeMetrics: { maxConcurrentSessions: 6, longestContinuousMs: 14_400_000, sessionCount: 320 } }
  }, { todayKey: '2026-12-06' });
  assert.equal(conductor.intensityMode, 'concurrency');
  assert.equal(conductor.depthAngle, 'parallel');
  assert.equal(conductor.maxConcurrentSessions, 6);
  assert.equal(conductor.archetypeId, 'conductor');

  // Viewing an older year when summary.totalTokens is much larger drops timeMetrics safely -> purist
  const pastSlice = buildRecapSnapshot({
    daily: [{ date: '2025-05-10', tokens: 2_000_000, cost: 2, perClient: { claude: { tokens: 2_000_000 } } }],
    summary: { totalTokens: 100_000_000, timeMetrics: { maxConcurrentSessions: 6, longestContinuousMs: 14_400_000, sessionCount: 320 } }
  }, { todayKey: '2026-12-06', rangeId: '2025' });
  assert.equal(pastSlice.intensityMode, 'multitool');
  assert.equal(pastSlice.maxConcurrentSessions, 0);
  assert.equal(pastSlice.archetypeId, 'purist');

  const relentlessDaily = daily.map((d) => ({
    ...d,
    perClient: { claude: { tokens: 2_500_000 }, codex: { tokens: 1_500_000 } }
  }));
  const relentless = buildRecapSnapshot({ daily: relentlessDaily }, { todayKey: '2026-12-06' });
  assert.equal(relentless.archetypeId, 'relentless');

  const architect = buildRecapSnapshot({
    daily: [{
      date: '2026-04-01',
      tokens: 60_000_000,
      cacheReadTokens: 48_000_000,
      perClient: { claude: { tokens: 35_000_000 }, codex: { tokens: 25_000_000 } }
    }]
  }, { todayKey: '2026-12-06' });
  assert.equal(architect.archetypeId, 'architect');

  const burstDaily = Array.from({ length: 16 }, (_, idx) => ({
    date: addDayIso('2026-05-01', idx * 2),
    tokens: idx === 0 ? 40_000_000 : 1_000_000,
    perClient: { claude: { tokens: idx === 0 ? 25_000_000 : 500_000 }, codex: { tokens: idx === 0 ? 15_000_000 : 500_000 } }
  }));
  assert.equal(buildRecapSnapshot({ daily: burstDaily }, { todayKey: '2026-12-06' }).archetypeId, 'burst');

  const polyglot = buildRecapSnapshot({
    daily: [{ date: '2026-04-02', tokens: 1_000_000, perClient: { claude: { tokens: 600_000 }, codex: { tokens: 400_000 } } }]
  }, { todayKey: '2026-12-06' });
  assert.equal(polyglot.archetypeId, 'polyglot');

  const explorer = buildRecapSnapshot({
    daily: [{ date: '2026-04-03', tokens: 1_000_000 }]
  }, { todayKey: '2026-12-06' });
  assert.equal(explorer.archetypeId, 'explorer');
});
