// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { GRID_WEEKS, shortModelLabel, buildFinaleTileSlots, buildRecapSnapshot } = require('../../src/electron/renderer/dashboard/recap/model');

/** @param {number} year @param {number} month1 @param {number} day */
function isoDay(year, month1, day) {
  return `${year}-${String(month1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** @param {string} iso @param {number} delta */
function addDayIso(iso, delta) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

test('recapModel handles empty and invalid histories safely', () => {
  const empty = buildRecapSnapshot(null, { todayKey: '2026-12-06' });
  assert.equal(empty.hasData, false);
  assert.equal(empty.journey, null);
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
  /** @type {Record<string, string>} */
  const labels = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', clientLabel: (id) => labels[id] || id });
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
  /** @type {Record<string, string>} */
  const labels = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', clientLabel: (id) => labels[id] || id });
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
  /** @type {Record<string, string>} */
  const labels = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', clientLabel: (id) => labels[id] || id });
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

test('recapModel translates physical scale and aggregates in-scope session projects & fallback gates', () => {
  const daily = [
    { date: '2026-05-01', tokens: 50_000_000, outputTokens: 16_000_000, cost: 25 },
    { date: '2026-05-02', tokens: 50_000_000, outputTokens: 16_000_000, cost: 25 }
  ];
  /** @param {number} y @param {number} m @param {number} d @param {number} hh @param {number} mm */
  const mkLocalTs = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh, mm, 0).toISOString();
  const sessions = [
    { totalTokens: 40_000_000, lastUsedAt: mkLocalTs(2026, 5, 1, 10, 0), client: 'claude', latestModel: 'anthropic/claude-sonnet-4-6-20250929', projectLabel: 'Alpha' },
    { totalTokens: 10_000_000, lastUsedAt: mkLocalTs(2026, 5, 2, 11, 0), client: 'codex', latestModel: 'gpt-5', projectLabel: 'Alpha' },
    { totalTokens: 20_000_000, lastUsedAt: mkLocalTs(2026, 5, 1, 14, 0), client: 'codex', projectLabel: 'Beta' },
    { totalTokens: 12_000_000, lastUsedAt: mkLocalTs(2026, 5, 2, 15, 0), client: 'claude', projectLabel: 'Gamma' },
    { totalTokens: 8_000_000, lastUsedAt: mkLocalTs(2026, 5, 2, 16, 0), client: 'claude', projectLabel: 'Delta' },
    { totalTokens: 6_000_000, lastUsedAt: mkLocalTs(2026, 5, 2, 17, 0), client: 'cursor', projectLabel: 'Epsilon' },
    { totalTokens: 4_000_000, lastUsedAt: mkLocalTs(2026, 5, 2, 18, 0), client: 'hermes', projectLabel: 'Zeta' },
    // Subagent and out-of-window sessions must be excluded from project totals
    { isSubagent: true, totalTokens: 99_000_000, lastUsedAt: mkLocalTs(2026, 5, 2, 19, 0), client: 'claude', projectLabel: 'SubProject' },
    { totalTokens: 99_000_000, lastUsedAt: mkLocalTs(2025, 1, 1, 12, 0), client: 'claude', projectLabel: 'OldProject' }
  ];

  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions });
  assert.equal('booksCount' in snap, false);
  assert.equal('estCodeLines' in snap, false);
  assert.equal('reactMultiples' in snap, false);
  assert.equal(snap.hasProjects, true);
  assert.equal(snap.projectCount, 6);
  assert.equal(snap.projects.length, 5);
  assert.equal(snap.topProject.name, 'Alpha');
  assert.equal(snap.topProject.days, 2);
  assert.equal(snap.topProject.topModelLabel, 'claude-sonnet-4-6');
  assert.deepEqual(snap.topProject.toolMix.map((t) => t.pct), [80, 20]);
  assert.equal(snap.projects[4].isOther, true);
  assert.equal(snap.projects[4].otherCount, 2);
  assert.equal(snap.projects.reduce((s, p) => s + p.pct, 0), 100);

  // Fallback to options.projects only when period covers >= 80% of all-time summary
  const fallbackProjects = [{ name: 'FallbackRepo', tokens: 80_000_000, clientTokens: { claude: 80_000_000 } }];
  const withFallback = buildRecapSnapshot({ daily, summary: { totalTokens: 100_000_000 } }, {
    todayKey: '2026-12-06',
    projects: fallbackProjects
  });
  assert.equal(withFallback.hasProjects, true);
  assert.equal(withFallback.topProject.name, 'FallbackRepo');

  const gatedOutFallback = buildRecapSnapshot({ daily, summary: { totalTokens: 500_000_000 } }, {
    todayKey: '2026-12-06',
    projects: fallbackProjects
  });
  assert.equal(gatedOutFallback.hasProjects, false);
});

test('recapModel gates 24h local clock at 5 sessions, bounds bossThread duration, and maps monthly river', () => {
  const daily = [
    {
      date: '2026-06-10',
      tokens: 30_000_000,
      cost: 12,
      perClient: { claude: { tokens: 24_000_000 }, codex: { tokens: 6_000_000 } },
      perModel: { 'claude-sonnet-4-6': { tokens: 24_000_000 } }
    },
    {
      date: '2026-07-10',
      tokens: 30_000_000,
      cost: 15,
      perClient: { claude: { tokens: 9_000_000 }, codex: { tokens: 21_000_000 } },
      perModel: { 'gpt-5': { tokens: 21_000_000 } }
    }
  ];
  /** @param {number} y @param {number} m @param {number} d @param {number} hh @param {number} mm */
  const mkLocalTs = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh, mm, 0).toISOString();

  // < 5 timestamped sessions -> hasHourly remains false
  const underThreshold = buildRecapSnapshot({ daily }, {
    todayKey: '2026-12-06',
    sessions: [
      { totalTokens: 5_000_000, lastUsedAt: mkLocalTs(2026, 6, 10, 23, 0), client: 'claude' },
      { totalTokens: 5_000_000, lastUsedAt: '2026-06-10', client: 'claude' }
    ]
  });
  assert.equal(underThreshold.hasHourly, false);

  const sessions = [
    // Night-heavy sessions + latest post-midnight wrap (02:15) should beat late evening (23:45)
    {
      totalTokens: 12_000_000,
      lastUsedAt: mkLocalTs(2026, 6, 10, 23, 45),
      raw: { startedAt: mkLocalTs(2026, 6, 10, 22, 0), reasoningTokens: 400_000 },
      client: 'claude',
      projectLabel: 'MidnightApp',
      subagentCount: 4
    },
    {
      totalTokens: 8_000_000,
      lastUsedAt: mkLocalTs(2026, 6, 11, 2, 15),
      client: 'claude',
      projectLabel: 'PostMidnight'
    },
    // Heaviest overall is subagent -> bossThread must ignore it and pick the 18M main thread with out-of-range duration zeroed
    {
      isSubagent: true,
      totalTokens: 50_000_000,
      lastUsedAt: mkLocalTs(2026, 7, 10, 1, 0),
      client: 'codex'
    },
    {
      totalTokens: 18_000_000,
      lastUsedAt: mkLocalTs(2026, 7, 10, 0, 30),
      raw: { startedAt: mkLocalTs(2026, 6, 1, 0, 0), reasoningTokens: 1_200_000 },
      client: 'codex',
      latestModel: 'openai/gpt-5:latest',
      projectLabel: 'Core',
      subagentCount: 3
    },
    {
      totalTokens: 2_000_000,
      lastUsedAt: mkLocalTs(2026, 7, 10, 9, 0),
      client: 'claude'
    },
    {
      totalTokens: 3_000_000,
      lastUsedAt: mkLocalTs(2026, 7, 10, 22, 30),
      client: 'claude'
    }
  ];

  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions });
  assert.equal(snap.hasHourly, true);
  assert.equal(snap.chronotype, 'nightOwl');
  assert.deepEqual(
    [snap.nightSharePct, snap.morningSharePct, snap.afternoonSharePct, snap.eveningSharePct],
    [60, 5, 0, 35]
  );
  assert.ok(snap.nightVsMorningRatio >= 10);
  assert.ok(snap.latestNightSession);
  assert.equal(snap.latestNightSession.timeText, '02:15');
  assert.equal(snap.latestNightSession.projectLabel, 'PostMidnight');

  assert.ok(snap.bossThread);
  assert.equal(snap.bossThread.tokens, 18_000_000);
  assert.equal(snap.bossThread.subagentCount, 3);
  assert.equal(snap.bossThread.modelLabel, 'gpt-5');
  assert.equal(snap.bossThread.durationMs, 0); // > 48h clamped to 0
  assert.equal(snap.reasoningTokens, 1_600_000);

  assert.equal(snap.monthlyRiver.hasRiver, true);
  assert.equal(snap.monthlyRiver.months.length, 2);
  assert.equal(snap.monthlyRiver.crossoverIndex, 1);
  assert.equal(snap.monthlyRiver.months[1].shares.reduce((s, x) => s + x, 0), 100);
});

test('recapModel derives chronological origin journey, tool debut timeline, and no-client fallback', () => {
  const daily = [
    { date: '2026-02-04', tokens: 20_000_000, perClient: { claude: { tokens: 20_000_000 } }, perModel: { 'anthropic/claude-sonnet-4-5': { tokens: 20_000_000 } } },
    { date: '2026-03-15', tokens: 25_000_000, perClient: { claude: { tokens: 25_000_000 } } },
    { date: '2026-04-20', tokens: 30_000_000, perClient: { claude: { tokens: 20_000_000 }, codex: { tokens: 10_000_000 } } },
    { date: '2026-05-12', tokens: 45_000_000, perClient: { claude: { tokens: 10_000_000 }, codex: { tokens: 35_000_000 } } },
    { date: '2026-06-18', tokens: 50_000_000, perClient: { codex: { tokens: 40_000_000 }, gemini: { tokens: 10_000_000 } }, perModel: { 'openai/gpt-5': { tokens: 40_000_000 } } }
  ];
  /** @type {Record<string, string>} */
  const labels = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI' };
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', clientLabel: (id) => labels[id] || id });
  assert.ok(snap.journey);
  assert.equal(snap.journey.startDate, '2026-02-04');
  assert.equal(snap.journey.endDate, '2026-06-18');
  assert.equal(snap.journey.firstToolId, 'claude');
  assert.equal(snap.journey.firstToolLabel, 'Claude Code');
  assert.equal(snap.journey.firstModelLabel, 'claude-sonnet-4-5');
  assert.equal(snap.journey.latestToolId, 'codex');
  assert.equal(snap.journey.latestModelLabel, 'gpt-5');

  const tl = snap.journey.toolTimeline;
  assert.deepEqual(tl.map((n) => n.id), ['claude', 'codex', 'gemini']);
  assert.equal(tl[0].firstDate, '2026-02-04');
  assert.equal(tl[0].isOrigin, true);
  assert.equal(tl[1].firstDate, '2026-04-20');
  assert.equal(tl[1].isTakeoverWinner, true);
  assert.equal(tl[1].takeoverMonth, '2026-05');
  assert.equal(tl[2].firstDate, '2026-06-18');

  const noClientSnap = buildRecapSnapshot({
    daily: [{ date: '2026-03-01', tokens: 5_000_000 }]
  }, { todayKey: '2026-12-06' });
  assert.ok(noClientSnap.journey);
  assert.equal(noClientSnap.journey.startDate, '2026-03-01');
  assert.equal(noClientSnap.journey.firstToolId, '');
  assert.deepEqual(noClientSnap.journey.toolTimeline, []);
});

test('recapModel computes telemetry, per-model costs, multi-device shares, dynamic chapters, highlights, and 6 finale slots', () => {
  const daily = [
    {
      date: '2026-03-01',
      tokens: 100_000_000,
      inputTokens: 20_000_000,
      outputTokens: 10_000_000,
      cacheReadTokens: 70_000_000,
      messages: 400,
      activeTimeMs: 4 * 3_600_000,
      cost: 120,
      perClient: { claude: { tokens: 80_000_000 }, codex: { tokens: 20_000_000 } },
      perModel: {
        'anthropic/claude-opus-4-6': { tokens: 80_000_000, cost: 100 },
        'openai/gpt-5': { tokens: 20_000_000, cost: 20 }
      }
    },
    {
      date: '2026-04-02',
      tokens: 200_000_000,
      inputTokens: 40_000_000,
      outputTokens: 20_000_000,
      cacheReadTokens: 140_000_000,
      messages: 600,
      activeTimeMs: 8 * 3_600_000,
      cost: 240,
      perClient: { claude: { tokens: 150_000_000 }, codex: { tokens: 50_000_000 } },
      perModel: {
        'anthropic/claude-opus-4-6': { tokens: 150_000_000, cost: 190 },
        'openai/gpt-5': { tokens: 50_000_000, cost: 50 }
      }
    },
    {
      date: '2026-05-03',
      tokens: 600_000_000,
      inputTokens: 100_000_000,
      outputTokens: 50_000_000,
      cacheReadTokens: 450_000_000,
      messages: 1000,
      activeTimeMs: 12 * 3_600_000,
      cost: 600,
      perClient: { claude: { tokens: 400_000_000 }, codex: { tokens: 200_000_000 } },
      perModel: {
        'anthropic/claude-opus-4-6': { tokens: 400_000_000, cost: 480 },
        'openai/gpt-5': { tokens: 200_000_000, cost: 120 }
      }
    }
  ];
  /** @param {number} m @param {number} d @param {number} h */
  const mkTs = (m, d, h) => new Date(2026, m - 1, d, h, 30, 0).toISOString();
  const sessions = [
    { totalTokens: 300_000_000, lastUsedAt: mkTs(5, 3, 23), client: 'claude', latestModel: 'anthropic/claude-opus-4-6', projectLabel: 'TokenMonitor', durationMs: 3_600_000 },
    { totalTokens: 150_000_000, lastUsedAt: mkTs(5, 3, 14), client: 'codex', latestModel: 'openai/gpt-5', projectLabel: 'TokenMonitor', durationMs: 2_400_000 },
    { totalTokens: 80_000_000, lastUsedAt: mkTs(4, 2, 10), client: 'claude', latestModel: 'anthropic/claude-opus-4-6', projectLabel: 'TokenMonitor', durationMs: 1_800_000 },
    { totalTokens: 60_000_000, lastUsedAt: mkTs(3, 1, 9), client: 'claude', latestModel: 'anthropic/claude-opus-4-6', projectLabel: 'TokenMonitor', durationMs: 1_200_000 },
    { totalTokens: 40_000_000, lastUsedAt: mkTs(4, 2, 19), client: 'codex', latestModel: 'openai/gpt-5', projectLabel: 'Alpha', durationMs: 900_000 }
  ];
  const deviceHistories = [
    { deviceId: 'dev-a', history: { daily: [{ date: '2026-05-03', tokens: 600_000_000 }] } },
    { deviceId: 'dev-b', history: { daily: [{ date: '2026-04-02', tokens: 300_000_000 }] } }
  ];

  const summary = {
    totalTokens: 900_000_000,
    timeMetrics: {
      sessionCount: 6,
      maxConcurrentSessions: 3,
      longestContinuousMs: 7_200_000
    }
  };

  const heavy = buildRecapSnapshot({ daily, deviceHistories, summary }, {
    todayKey: '2026-12-06',
    sessions,
    deviceNames: { 'dev-a': 'MacBook Pro', 'dev-b': 'Linux Box' }
  });
  assert.equal(heavy.hasActiveTime, true);
  assert.equal(heavy.agentHours, 24);
  assert.equal(heavy.agentWorkDays, 3);
  assert.equal(heavy.agentHoursPerActiveDay, 8);
  assert.ok(heavy.tokensPerActiveSecond > 10_000);
  assert.equal(heavy.avgSessionDurationMs, Math.round((24 * 3_600_000) / 6));
  assert.equal(heavy.messagesPerActiveDay, Math.round(2000 / 3));
  assert.ok(heavy.secondsPerTurn > 40);
  assert.equal(heavy.monthlyMessages.find((m) => m.month === '2026-05')?.messages, 1000);
  assert.equal(heavy.models[0].cost, 770);
  assert.equal(heavy.models[1].cost, 190);
  assert.ok(Array.isArray(heavy.modelShowcase) && heavy.modelShowcase.length === 2);
  assert.equal(heavy.medianActiveDayTokens, 200_000_000);
  assert.equal(heavy.peakVsMedianRatio, 3);
  assert.equal(heavy.peakSharePct, Math.round((600 / 900) * 1000) / 10);
  assert.equal(heavy.costPerActiveDay, 320);
  assert.equal(heavy.costPerAgentHour, 40);
  assert.equal(heavy.deviceCount, 2);
  assert.equal(heavy.deviceShares[0].name, 'MacBook Pro');
  assert.equal(heavy.deviceShares[1].name, 'Linux Box');
  assert.deepEqual(
    heavy.chapterIds,
    ['prologue', 'agentTime', 'conversation', 'sessions', 'rhythm', 'journey', 'models', 'clock', 'bossFight', 'engineRoom', 'territory', 'finale']
  );
  assert.ok(heavy.bestHighlight && typeof heavy.bestHighlight.kind === 'string');
  assert.ok(heavy.earnedStamps.length >= 1 && heavy.earnedStamps.length <= 4);
  assert.equal(heavy.finaleTileIds.length, 6);
  assert.equal(new Set(heavy.finaleTileIds).size, 6);

  // Light single-day user: omits zero-data chapters, keeps cohesive arc and 6 unique tiles
  const light = buildRecapSnapshot({
    daily: [{ date: '2026-06-10', tokens: 25_000, perClient: { claude: { tokens: 25_000 } } }]
  }, { todayKey: '2026-12-06' });
  assert.deepEqual(light.chapterIds, ['prologue', 'rhythm', 'journey', 'finale']);
  assert.ok(light.earnedStamps.length >= 1 && light.earnedStamps.length <= 4);
  const lightTiles = buildFinaleTileSlots(light);
  assert.equal(lightTiles.length, 6);
  assert.equal(new Set(lightTiles).size, 6);
});

test('recapModel counts sessions from the loaded list when time metrics are absent and keeps automated groups out of the showcase', () => {
  const daily = [
    { date: '2026-06-10', tokens: 50_000_000, perClient: { codex: { tokens: 50_000_000 } }, perModel: { 'gpt-5': { tokens: 50_000_000 } } },
    { date: '2026-06-11', tokens: 30_000_000, perClient: { claude: { tokens: 30_000_000 } }, perModel: { 'claude-opus-5': { tokens: 30_000_000 } } }
  ];
  const at = (/** @type {number} */ d, /** @type {number} */ hh) => new Date(2026, 5, d, hh, 0, 0).toISOString();
  const sessions = [
    // Thousands of automated review runs folded into one row: usage, not a session.
    { client: 'codex', title: 'Codex Auto Review', totalTokens: 40_000_000, lastUsedAt: at(10, 9), groupKind: 'background-review', backgroundReview: true, groupCount: 5775 },
    { client: 'claude', title: 'Refactor the limits pipeline', totalTokens: 20_000_000, lastUsedAt: at(11, 14), subagentCount: 8, latestModel: 'claude-opus-5', projectLabel: 'Token Monitor' },
    { client: 'codex', title: 'Fix flaky test', totalTokens: 6_000_000, lastUsedAt: at(10, 16), latestModel: 'gpt-5' },
    { client: 'codex', title: 'codex:rollout-abc', titled: false, totalTokens: 3_000_000, lastUsedAt: at(10, 18), latestModel: 'gpt-5' },
    { client: 'codex', title: 'A helper thread', totalTokens: 9_000_000, lastUsedAt: at(10, 17), isSubagent: true },
    { client: 'codex', title: 'Last year', totalTokens: 9_000_000, lastUsedAt: new Date(2025, 5, 10, 9).toISOString() }
  ];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions });
  assert.equal(snap.sessionCount, 3);
  assert.equal(snap.sessionsWithSubagents, 1);
  assert.deepEqual(snap.sessionShowcase.map((/** @type {any} */ row) => [row.title, row.tokens, row.date, row.client]), [
    ['Refactor the limits pipeline', 20_000_000, '2026-06-11', 'claude'],
    ['Fix flaky test', 6_000_000, '2026-06-10', 'codex'],
    ['', 3_000_000, '2026-06-10', 'codex']
  ]);
  assert.equal(snap.bossThread?.title, 'Refactor the limits pipeline');
  assert.equal(snap.bossThread?.subagentCount, 8);
  assert.ok(snap.chapterIds.includes('sessions'));

  // An exact count from the collector wins over the loaded list.
  const measured = buildRecapSnapshot(
    { daily, summary: { totalTokens: 80_000_000, timeMetrics: { sessionCount: 42, maxConcurrentSessions: 2, longestContinuousMs: 3_600_000 } } },
    { todayKey: '2026-12-06', sessions }
  );
  assert.equal(measured.sessionCount, 42);

  // No sessions loaded: no count, and no chapter to show it in.
  const bare = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' });
  assert.equal(bare.sessionCount, 0);
  assert.deepEqual(bare.sessionShowcase, []);
  assert.ok(!bare.chapterIds.includes('sessions'));
});

test('recapModel counts how often the month\'s leading model changed hands', () => {
  /** @param {string} date @param {string} model */
  const day = (date, model) => ({ date, tokens: 10_000_000, perClient: { codex: { tokens: 10_000_000 } }, perModel: { [model]: { tokens: 10_000_000 } } });
  const daily = [
    day('2026-03-05', 'gpt-5.4'),
    day('2026-04-05', 'gpt-5.4'),
    day('2026-05-05', 'gpt-5.5'),
    day('2026-06-05', 'claude-opus-5'),
    day('2026-07-05', 'gpt-5.5')
  ];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' });
  assert.deepEqual(snap.modelRelay, { switches: 3, firstLabel: 'gpt-5.4', lastLabel: 'gpt-5.5' });
  // A single month has nothing to hand over.
  assert.equal(buildRecapSnapshot({ daily: daily.slice(0, 1) }, { todayKey: '2026-12-06' }).modelRelay, null);
});

test('recapModel names the chronotype after the busiest quarter of the day, not a late-night threshold', () => {
  const daily = [{ date: '2026-06-10', tokens: 100_000_000, perClient: { claude: { tokens: 100_000_000 } }, perModel: { 'claude-sonnet-4-6': { tokens: 100_000_000 } } }];
  /** @param {number} hh @param {number} tokens */
  const at = (hh, tokens) => ({ totalTokens: tokens, lastUsedAt: new Date(2026, 5, 10, hh, 30, 0).toISOString(), client: 'claude' });
  // A sizeable late-night share used to win outright; the afternoon still carries the most.
  const sessions = [at(16, 20_000_000), at(15, 16_000_000), at(1, 25_000_000), at(22, 20_000_000), at(9, 19_000_000)];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions });
  assert.equal(snap.hasHourly, true);
  assert.deepEqual(
    [snap.nightSharePct, snap.morningSharePct, snap.afternoonSharePct, snap.eveningSharePct],
    [25, 19, 36, 20]
  );
  assert.equal(snap.chronotype, 'afternoon');
  assert.ok(!snap.earnedStamps?.some((/** @type {any} */ s) => s.id === 'nightOwl'));
});
