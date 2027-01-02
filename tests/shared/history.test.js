'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  sumTokens, sumOutputTokens, num, parseGraphResult, computeIntensities, localDayKey,
  computeStreaks, monthlyRollup, normalizeHistory, mergeHistories
} = require('../../src/shared/history');

function graphFromDays(days) {
  return {
    timeMetrics: {
      totalActiveTimeMs: days.reduce((sum, d) => sum + (d.activeTimeMs || 0), 0),
      longestContinuousMs: 1234,
      maxConcurrentSessions: 2,
      sessionCount: days.length
    },
    contributions: days.map((d) => ({
      date: d.date,
      activeTimeMs: d.activeTimeMs,
      clients: [{ client: d.client || 'claude', modelId: d.model || 'opus', providerId: 'p',
        tokens: { input: d.tokens || 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        cost: d.cost || 0, messages: d.messages || 0 }]
    }))
  };
}

test('num coerces finite numbers and strings, else 0', () => {
  assert.equal(num(5), 5);
  assert.equal(num('12'), 12);
  assert.equal(num('$1,234'), 1234);
  assert.equal(num('nope'), 0);
  assert.equal(num(NaN), 0);
  assert.equal(num(undefined), 0);
});

test('sumTokens adds disjoint Tokscale reasoning only for opted-in clients', () => {
  const b = { input: 10, output: 20, cacheRead: 100, cacheWrite: 5, reasoning: 999 };
  assert.equal(sumTokens(b), 135);
  assert.equal(sumTokens(b, 'codex'), 1134);
  for (const client of ['antigravity', 'antigravity-cli', 'antigravity-extension']) assert.equal(sumTokens(b, client), 1134);
  assert.equal(sumTokens(b, 'dsh'), 1134);
  assert.equal(sumTokens(b, 'reasonix'), 1134);
  assert.equal(sumTokens(b, 'zcode'), 1134);
  assert.equal(sumTokens(b, 'opencode'), 1134);
  assert.equal(sumTokens(b, 'muse'), 1134);
  assert.equal(sumTokens(b, 'grok'), 1134);
  assert.equal(sumTokens(b, 'hermes'), 1134);
  assert.equal(sumTokens(b, 'claude'), 135);
  assert.equal(sumTokens({}), 0);
  assert.equal(sumTokens(null), 0);
});

test('sumOutputTokens folds disjoint reasoning into output only for opted-in clients', () => {
  const b = { input: 10, output: 20, cacheRead: 100, cacheWrite: 5, reasoning: 999 };
  assert.equal(sumOutputTokens(b), 20);
  assert.equal(sumOutputTokens(b, 'zcode'), 1019);
  for (const client of ['antigravity', 'antigravity-cli', 'antigravity-extension']) assert.equal(sumOutputTokens(b, client), 1019);
  assert.equal(sumOutputTokens(b, 'opencode'), 1019);
  assert.equal(sumOutputTokens(b, 'muse'), 1019);
  assert.equal(sumOutputTokens(b, 'grok'), 1019);
  assert.equal(sumOutputTokens(b, 'hermes'), 1019);
  assert.equal(sumOutputTokens(b, 'claude'), 20);
});

const SAMPLE = {
  summary: { totalTokens: 1, clients: ['claude', 'codex'], models: [] },
  contributions: [
    {
      date: '2026-06-06',
      totals: { tokens: 9999, cost: 1.5, messages: 4 },
      intensity: 3,
      activeTimeMs: 3600000,
      clients: [
        { client: 'claude', modelId: 'opus', providerId: 'anthropic',
          tokens: { input: 5, output: 20, cacheRead: 4, cacheWrite: 1, reasoning: 7 }, cost: 1.0, messages: 3 },
        { client: 'codex', modelId: 'gpt', providerId: 'openai',
          tokens: { input: 2, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0 }, cost: 0.5, messages: 1 }
      ]
    }
  ]
};

test('parseGraphResult folds client rows into perClient/perModel and derives day totals', () => {
  const { contributions } = parseGraphResult(SAMPLE);
  assert.equal(contributions.length, 1);
  const day = contributions[0];
  assert.equal(day.date, '2026-06-06');
  // day.tokens is derived from perClient (reasoning excluded), NOT totals.tokens
  assert.equal(day.tokens, 40);
  assert.equal(day.cost, 1.5);
  assert.equal(day.messages, 4);
  assert.equal(day.activeTimeMs, 3600000);
  assert.equal(day.cacheReadTokens, 6);
  assert.equal(day.cacheWriteTokens, 2);
  assert.equal(day.outputTokens, 25);
  assert.equal(day.unclassifiedTokens, 0);
  assert.equal(day.tokenComponentsAvailable, true);
  assert.deepEqual(day.perClient.claude, {
    tokens: 30, cost: 1.0, messages: 3,
    unclassifiedTokens: 0,
    cacheReadTokens: 4, cacheWriteTokens: 1, outputTokens: 20
  });
  assert.deepEqual(day.perClient.codex, {
    tokens: 10, cost: 0.5, messages: 1,
    unclassifiedTokens: 0,
    cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 5
  });
  assert.deepEqual(day.perModel.opus, {
    tokens: 30, cost: 1.0,
    unclassifiedTokens: 0,
    cacheReadTokens: 4, cacheWriteTokens: 1, outputTokens: 20
  });
  assert.deepEqual(day.perModel.gpt, {
    tokens: 10, cost: 0.5,
    unclassifiedTokens: 0,
    cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 5
  });
});

test('Hermes graph reasoning is folded once across daily, monthly and summary totals', () => {
  const raw = { contributions: [{ date: '2026-10-12', clients: [{
    client: 'hermes', modelId: 'claude-sonnet-4-5',
    tokens: { input: 1000, output: 250, cacheRead: 200, cacheWrite: 50, reasoning: 150 },
    cost: 1.25, messages: 1
  }] }] };
  const parsed = parseGraphResult(raw);
  const day = parsed.contributions[0];
  assert.equal(day.tokens, 1650);
  assert.equal(day.outputTokens, 400);
  assert.equal(day.cost, 1.25);
  for (const breakdown of [day.perClient.hermes, day.perModel['claude-sonnet-4-5']]) {
    assert.equal(breakdown.tokens, 1650);
    assert.equal(breakdown.outputTokens, 400);
    assert.equal(breakdown.cacheReadTokens, 200);
    assert.equal(breakdown.cacheWriteTokens, 50);
  }
  const history = normalizeHistory(parsed, { todayKey: '2026-10-13' });
  assert.equal(history.monthly[0].tokens, 1650);
  assert.equal(history.summary.totalTokens, 1650);
  const merged = mergeHistories([history], { todayKey: '2026-10-13' });
  assert.equal(merged.daily[0].tokens, 1650);
  assert.equal(merged.daily[0].outputTokens, 400);
  assert.equal(merged.daily[0].perClient.hermes.outputTokens, 400);
  assert.equal(merged.monthly[0].tokens, 1650);
  assert.equal(merged.summary.totalTokens, 1650);
  assert.equal(merged.summary.totalCost, 1.25);
});

test('Cursor Auto and default graph rows share one model without renaming other clients', () => {
  const rows = [
    { client: 'cursor', modelId: 'auto', tokens: { input: 3 }, cost: 0.01 },
    { client: 'cursor', modelId: 'default', tokens: { input: 7 }, cost: 0.02 },
    { client: 'claude', modelId: 'default', tokens: { input: 11 }, cost: 0.03 }
  ];
  const graph = { contributions: [{ date: '2026-09-27', clients: rows }] };
  const day = normalizeHistory(parseGraphResult(graph), { todayKey: '2026-09-28' }).daily[0];

  assert.equal(day.perModel['cursor-auto'].tokens, 10);
  assert.equal(day.perModel.default.tokens, 11);
  assert.equal(day.perModel['cursor-auto'].cost, 0.03);
  assert.equal(day.tokens, 21);
});

test('Cursor graph summary retains exact components after default is renamed', () => {
  const row = {
    date: '2026-09-27',
    clients: [{ client: 'cursor', modelId: 'default', tokens: { input: 2, output: 3 } }],
    tokenComponentSummary: {
      tokenComponentsAvailable: true,
      outputTokens: 3,
      perClient: { cursor: { outputTokens: 3 } },
      perModel: { default: { outputTokens: 3 } }
    }
  };
  const day = parseGraphResult({ contributions: [row] }).contributions[0];
  assert.equal(day.perModel['cursor-auto'].outputTokens, 3);
  assert.equal(day.outputTokens, 3);

  const mixed = parseGraphResult({ contributions: [{
    ...row,
    clients: [...row.clients, { client: 'claude', modelId: 'default', tokens: { input: 1, output: 4 } }]
  }] }).contributions[0];
  assert.equal(mixed.perModel['cursor-auto'].outputTokens, 3);
  assert.equal(mixed.perModel.default.outputTokens, 4);
});

test('parseGraphResult keeps Oh My Pi and Pi as separate history identities', () => {
  const { contributions } = parseGraphResult({
    contributions: [{
      date: '2026-08-25',
      clients: [
        {
          client: 'pi', modelId: 'gpt-5',
          tokens: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 1, messages: 1
        },
        {
          client: 'omp', modelId: 'gpt-5',
          tokens: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 2, messages: 1
        }
      ]
    }]
  });

  assert.deepEqual(contributions[0].perClient, {
    pi: { tokens: 10, cost: 1, messages: 1, unclassifiedTokens: 0 },
    omp: { tokens: 20, cost: 2, messages: 1, unclassifiedTokens: 0 }
  });
});

test('parseGraphResult folds Kilo extension and CLI rows into one history identity', () => {
  const { contributions } = parseGraphResult({
    contributions: [{
      date: '2026-09-07',
      clients: [
        {
          client: 'kilo', modelId: 'gpt-5',
          tokens: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 1, messages: 1
        },
        {
          client: 'kilocode', modelId: 'gpt-5',
          tokens: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 2, messages: 1
        }
      ]
    }]
  });

  assert.deepEqual(contributions[0].perClient, {
    kilo: { tokens: 30, cost: 3, messages: 2, unclassifiedTokens: 0 }
  });
  assert.equal(Object.hasOwn(contributions[0].perClient, 'kilocode'), false);
});

test('parseGraphResult folds Antigravity CLI and extension graph rows into the tracked identity', () => {
  const { contributions } = parseGraphResult({
    contributions: [{
      date: '2026-09-18',
      clients: [
        {
          client: 'antigravity', modelId: 'gemini-3.8-flash',
          tokens: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 1, messages: 1
        },
        {
          client: 'antigravity-cli', modelId: 'gemini-3.8-flash',
          tokens: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 2, messages: 1
        },
        {
          client: 'antigravity-extension', modelId: 'gemini-3.8-flash',
          tokens: { input: 30, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 3, messages: 1
        }
      ]
    }]
  });

  assert.deepEqual(contributions[0].perClient, {
    antigravity: { tokens: 60, cost: 6, messages: 3, unclassifiedTokens: 0 }
  });
  assert.equal(Object.hasOwn(contributions[0].perClient, 'antigravity-cli'), false);
  assert.equal(Object.hasOwn(contributions[0].perClient, 'antigravity-extension'), false);
});

test('parseGraphResult is defensive about missing/garbage input', () => {
  assert.deepEqual(parseGraphResult(null), { contributions: [] });
  assert.deepEqual(parseGraphResult({}), { contributions: [] });
  assert.deepEqual(parseGraphResult({ contributions: 'x' }), { contributions: [] });
  const out = parseGraphResult({ contributions: [{ date: '2026-01-01' }] });
  assert.deepEqual(out.contributions[0], {
    date: '2026-01-01', tokens: 0, cost: 0, messages: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, unclassifiedTokens: 0,
    tokenComponentsAvailable: true,
    activeTimeMs: 0, perClient: {}, perModel: {}
  });
});

test('computeIntensities keeps legacy cost intensity and exposes explicit metrics', () => {
  const days = [
    { date: 'a', tokens: 0, cost: 0 },
    { date: 'b', tokens: 100, cost: 1 },
    { date: 'c', tokens: 50, cost: 4 },
    { date: 'd', tokens: 25, cost: 0.2 }
  ];
  const out = computeIntensities(days);
  assert.deepEqual(out.map((d) => d.tokenIntensity), [0, 4, 3, 2]);
  assert.deepEqual(out.map((d) => d.costIntensity), [0, 2, 4, 1]);
  assert.deepEqual(out.map((d) => d.intensity), [0, 2, 4, 1]);
  // returns the same array reference, mutated in place
  assert.equal(out, days);
});

test('computeIntensities handles token-only and cost-only data independently', () => {
  const tokenOnly = computeIntensities([
    { date: 'a', tokens: 0, cost: 0 },
    { date: 'b', tokens: 10, cost: 0 }
  ]);
  assert.deepEqual(tokenOnly.map((d) => d.tokenIntensity), [0, 4]);
  assert.deepEqual(tokenOnly.map((d) => d.costIntensity), [0, 0]);
  assert.deepEqual(tokenOnly.map((d) => d.intensity), [0, 0]);

  const costOnly = computeIntensities([
    { date: 'a', tokens: 0, cost: 0 },
    { date: 'b', tokens: 0, cost: 10 }
  ]);
  assert.deepEqual(costOnly.map((d) => d.tokenIntensity), [0, 0]);
  assert.deepEqual(costOnly.map((d) => d.costIntensity), [0, 4]);
  assert.deepEqual(costOnly.map((d) => d.intensity), [0, 4]);
});

test('computeIntensities sets all-zero when no tokens and no cost', () => {
  const days = [{ date: 'a', tokens: 0, cost: 0 }, { date: 'b', tokens: 0, cost: 0 }];
  const out = computeIntensities(days);
  assert.deepEqual(out.map((d) => d.intensity), [0, 0]);
  assert.deepEqual(out.map((d) => d.tokenIntensity), [0, 0]);
  assert.deepEqual(out.map((d) => d.costIntensity), [0, 0]);
});

test('computeStreaks counts the run ending at todayKey', () => {
  const days = [
    { date: '2026-06-03', tokens: 5 },
    { date: '2026-06-04', tokens: 5 },
    { date: '2026-06-05', tokens: 0 },   // gap
    { date: '2026-06-06', tokens: 5 },
    { date: '2026-06-07', tokens: 5 }
  ];
  assert.deepEqual(computeStreaks(days, '2026-06-07'), { currentStreak: 2, longestStreak: 2 });
});

test('computeStreaks current=0 when today is inactive', () => {
  const days = [{ date: '2026-06-06', tokens: 5 }];
  assert.deepEqual(computeStreaks(days, '2026-06-07'), { currentStreak: 0, longestStreak: 1 });
});

test('computeStreaks handles empty', () => {
  assert.deepEqual(computeStreaks([], '2026-06-07'), { currentStreak: 0, longestStreak: 0 });
});

test('monthlyRollup sums tokens/cost and merges perClient/perModel by month', () => {
  const days = [
    { date: '2026-05-30', tokens: 10, cost: 1, messages: 2,
      perClient: { claude: { tokens: 10, cost: 1, messages: 2 } },
      perModel: { opus: { tokens: 10, cost: 1 } } },
    { date: '2026-06-01', tokens: 5, cost: 0.5, messages: 1,
      perClient: { claude: { tokens: 5, cost: 0.5, messages: 1 } },
      perModel: { opus: { tokens: 5, cost: 0.5 } } },
    { date: '2026-06-02', tokens: 7, cost: 0.7, messages: 1,
      perClient: { codex: { tokens: 7, cost: 0.7, messages: 1 } },
      perModel: { gpt: { tokens: 7, cost: 0.7 } } }
  ];
  const out = monthlyRollup(days);
  assert.equal(out.length, 2);
  assert.equal(out[0].month, '2026-05');
  assert.equal(out[1].month, '2026-06');
  assert.equal(out[1].tokens, 12);
  assert.deepEqual(out[1].perClient.claude, { tokens: 5, cost: 0.5, messages: 1 });
  assert.deepEqual(out[1].perClient.codex, { tokens: 7, cost: 0.7, messages: 1 });
  assert.deepEqual(out[1].perModel.opus, { tokens: 5, cost: 0.5 });
});

test('normalizeHistory caps daily but keeps monthly/summary full', () => {
  const graph = graphFromDays([
    { date: '2024-01-01', tokens: 100, cost: 5, model: 'opus', messages: 1, activeTimeMs: 60000 },  // old
    { date: '2026-06-06', tokens: 10, cost: 1, model: 'sonnet', messages: 2, activeTimeMs: 120000 },
    { date: '2026-06-07', tokens: 30, cost: 3, model: 'opus', messages: 2, activeTimeMs: 180000 }
  ]);
  const h = normalizeHistory(parseGraphResult(graph), { capDays: 30, todayKey: '2026-06-07' });

  // daily: old day dropped by the 30-day cap, recent two kept, asc
  assert.deepEqual(h.daily.map((d) => d.date), ['2026-06-06', '2026-06-07']);
  assert.equal(h.daily[1].intensity, 4); // highest cost day
  assert.equal(h.daily[1].activeTimeMs, 180000);
  assert.deepEqual(h.dailyTotals, [
    { date: '2024-01-01', tokens: 100, cost: 5, activeTimeMs: 60000 },
    { date: '2026-06-06', tokens: 10, cost: 1, activeTimeMs: 120000 },
    { date: '2026-06-07', tokens: 30, cost: 3, activeTimeMs: 180000 }
  ]);

  // monthly: uncapped -> includes 2024-01
  assert.deepEqual(h.monthly.map((m) => m.month), ['2024-01', '2026-06']);
  assert.equal(h.monthly[1].activeTimeMs, 300000);

  // summary: lifetime figures from the full set
  assert.equal(h.summary.totalTokens, 140);
  assert.equal(h.summary.totalCost, 9);
  assert.equal(h.summary.activeDays, 3);
  assert.equal(h.summary.activeDaysComplete, true);
  assert.equal(h.summary.peakDayTokens, 100);
  assert.equal(h.summary.messages, 5);
  assert.equal(h.summary.favoriteModel, 'opus'); // 100 + 30 tokens
  assert.equal(h.summary.currentStreak, 2);      // 06-06 & 06-07 consecutive, ending today
  assert.equal(h.summary.longestStreak, 2);      // 06-06,06-07
  assert.equal(h.summary.activeTimeMs, 360000);
  assert.deepEqual(h.summary.timeMetrics, {
    totalActiveTimeMs: 360000,
    longestContinuousMs: 1234,
    maxConcurrentSessions: 2,
    sessionCount: 3
  });
});

test('normalizeHistory tolerates empty', () => {
  const h = normalizeHistory({ contributions: [] }, { todayKey: '2026-06-07' });
  assert.deepEqual(h.daily, []);
  assert.deepEqual(h.monthly, []);
  assert.equal(h.summary.totalTokens, 0);
  assert.equal(h.summary.favoriteModel, '');
});

test('mergeHistories sums daily across devices and recomputes derived fields', () => {
  const dev1 = normalizeHistory(parseGraphResult(graphFromDays([
    { date: '2026-06-06', tokens: 10, cost: 1, model: 'opus', client: 'claude', messages: 1, activeTimeMs: 60000 },
    { date: '2026-06-07', tokens: 20, cost: 2, model: 'opus', client: 'claude', messages: 1, activeTimeMs: 120000 }
  ])), { todayKey: '2026-06-07' });
  const dev2 = normalizeHistory(parseGraphResult(graphFromDays([
    { date: '2026-06-07', tokens: 5, cost: 0.5, model: 'gpt', client: 'codex', messages: 1, activeTimeMs: 30000 }
  ])), { todayKey: '2026-06-07' });

  const m = mergeHistories([dev1, dev2], { todayKey: '2026-06-07' });

  assert.deepEqual(m.daily.map((d) => d.date), ['2026-06-06', '2026-06-07']);
  const d7 = m.daily.find((d) => d.date === '2026-06-07');
  assert.equal(d7.tokens, 25);                         // 20 + 5
  assert.equal(d7.activeTimeMs, 150000);                // 120000 + 30000
  assert.deepEqual(d7.perClient.claude, { tokens: 20, cost: 2, messages: 1, unclassifiedTokens: 0 });
  assert.deepEqual(d7.perClient.codex, { tokens: 5, cost: 0.5, messages: 1, unclassifiedTokens: 0 });
  assert.equal(d7.intensity, 4);                       // highest-cost merged day
  assert.deepEqual(m.dailyTotals.map((d) => d.date), ['2026-06-06', '2026-06-07']);
  assert.equal(m.summary.totalTokens, 35);
  assert.equal(m.summary.activeDays, 2);
  assert.equal(m.summary.activeDaysComplete, true);
  assert.equal(m.summary.currentStreak, 2);
  assert.equal(m.summary.peakDayTokens, 25);
  assert.equal(m.summary.activeTimeMs, 210000);
});

test('mergeHistories preserves known components beside legacy unclassified usage', () => {
  const exact = {
    daily: [{
      date: '2026-06-07',
      tokens: 100,
      cost: 1,
      cacheReadTokens: 60,
      cacheWriteTokens: 10,
      outputTokens: 20,
      unclassifiedTokens: 0,
      tokenComponentsAvailable: true,
      perClient: { claude: {
        tokens: 100, cost: 1, messages: 1,
        cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20,
        unclassifiedTokens: 0
      } },
      perModel: { opus: {
        tokens: 100, cost: 1,
        cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20,
        unclassifiedTokens: 0
      } }
    }],
    monthly: [{ month: '2026-06', tokens: 100, cost: 1, perClient: {}, perModel: {} }],
    summary: {}
  };
  const legacy = {
    daily: [{
      date: '2026-06-07',
      tokens: 50,
      cost: 0.5,
      perClient: { claude: { tokens: 50, cost: 0.5, messages: 1 } },
      perModel: { opus: { tokens: 50, cost: 0.5 } }
    }],
    monthly: [{ month: '2026-06', tokens: 50, cost: 0.5, perClient: {}, perModel: {} }],
    summary: {}
  };

  const merged = mergeHistories([exact, legacy], { todayKey: '2026-06-07' });
  const day = merged.daily[0];

  assert.equal(day.tokens, 150);
  assert.equal(day.cacheReadTokens, 60);
  assert.equal(day.cacheWriteTokens, 10);
  assert.equal(day.outputTokens, 20);
  assert.equal(day.unclassifiedTokens, 50);
  assert.equal(day.tokenComponentsAvailable, false);
  assert.equal(day.perClient.claude.cacheReadTokens, 60);
  assert.equal(day.perClient.claude.unclassifiedTokens, 50);
  assert.equal(day.perModel.opus.outputTokens, 20);
  assert.equal(day.perModel.opus.unclassifiedTokens, 50);
});

test('mergeHistories handles empty list', () => {
  const m = mergeHistories([], { todayKey: '2026-06-07' });
  assert.deepEqual(m.daily, []);
  assert.deepEqual(m.monthly, []);
  assert.equal(m.summary.totalTokens, 0);
  assert.equal(m.summary.activeDaysComplete, false);
});

// A formatter smoke test: it derives `expected` the same way localDayKey() does, so it
// pins the zero-padded shape and nothing about which calendar the key belongs to. The
// local-vs-UTC behaviour is covered in historyDayBoundary.test.js, which fixes the
// timezone and the instant so the two calendars actually disagree.
test('localDayKey renders a zero-padded calendar day', () => {
  const at = new Date('2026-06-07T23:30:00.000Z');
  const expected = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
  assert.equal(localDayKey(at), expected);
  assert.match(localDayKey(), /^\d{4}-\d{2}-\d{2}$/);
});

// aggregateHistory() calls mergeHistories() with no todayKey, so the default decides the
// rolling window and the streak walk for every widget, hub and Worker read. Contributions
// are keyed by local day, so a UTC default drops the current local day east of UTC and
// starts the streak walk on an empty day west of it.
test('mergeHistories defaults todayKey to the local day', () => {
  const history = {
    daily: [{ date: localDayKey(), tokens: 10, cost: 1, perClient: {}, perModel: {} }],
    monthly: [],
    summary: {}
  };
  const defaulted = mergeHistories([history]);
  assert.deepEqual(defaulted.daily.map((d) => d.date), [localDayKey()]);
  assert.equal(defaulted.summary.currentStreak, 1);
  assert.deepEqual(defaulted, mergeHistories([history], { todayKey: localDayKey() }));
});

test('normalizeHistory defaults todayKey to the local day', () => {
  const graph = parseGraphResult(graphFromDays([{ date: localDayKey(), tokens: 10, cost: 1, messages: 1 }]));
  assert.deepEqual(normalizeHistory(graph).daily.map((d) => d.date), [localDayKey()]);
  assert.deepEqual(normalizeHistory(graph), normalizeHistory(graph, { todayKey: localDayKey() }));
});

const {
  coerceHistory, deviceHistoryRevision, historyPreview, historyRevision
} = require('../../src/shared/history');

test('mergeHistories deduplicates all-time active dates outside the rolling window', () => {
  const dev1 = normalizeHistory(parseGraphResult(graphFromDays([
    { date: '2024-01-01', tokens: 100, cost: 5, activeTimeMs: 60000 },
    { date: '2026-06-07', tokens: 10, cost: 1, activeTimeMs: 120000 }
  ])), { todayKey: '2026-06-07', capDays: 30 });
  const dev2 = normalizeHistory(parseGraphResult(graphFromDays([
    { date: '2024-01-01', tokens: 50, cost: 2, activeTimeMs: 30000 },
    { date: '2025-01-02', tokens: 25, cost: 1, activeTimeMs: 45000 }
  ])), { todayKey: '2026-06-07', capDays: 30 });

  const merged = mergeHistories([dev1, dev2], { todayKey: '2026-06-07', capDays: 30 });

  assert.deepEqual(merged.daily.map((day) => day.date), ['2026-06-07']);
  assert.deepEqual(merged.dailyTotals, [
    { date: '2024-01-01', tokens: 150, cost: 7, activeTimeMs: 90000 },
    { date: '2025-01-02', tokens: 25, cost: 1, activeTimeMs: 45000 },
    { date: '2026-06-07', tokens: 10, cost: 1, activeTimeMs: 120000 }
  ]);
  assert.equal(merged.summary.activeDays, 3);
  assert.equal(merged.summary.activeDaysComplete, true);
  assert.equal(merged.summary.peakDayTokens, 150);
});

test('mergeHistories re-caps stale device daily rows without losing lifetime totals', () => {
  const history = {
    daily: [
      { date: '2025-05-01', tokens: 100, cost: 5, perClient: {}, perModel: {} },
      { date: '2026-06-07', tokens: 10, cost: 1, perClient: {}, perModel: {} }
    ],
    monthly: [
      { month: '2025-05', tokens: 100, cost: 5, perClient: {}, perModel: {} },
      { month: '2026-06', tokens: 10, cost: 1, perClient: {}, perModel: {} }
    ],
    summary: {}
  };
  const merged = mergeHistories([history], { todayKey: '2026-06-07', capDays: 370 });
  assert.deepEqual(merged.daily.map((day) => day.date), ['2026-06-07']);
  assert.equal(Object.hasOwn(merged, 'dailyTotals'), false);
  assert.equal(merged.summary.activeDays, 1);
  assert.equal(merged.summary.activeDaysComplete, false);
  assert.equal(merged.summary.peakDayTokens, 10);
  assert.equal(merged.summary.totalTokens, 110);
});

test('mergeHistories fails closed when any device lacks complete daily totals', () => {
  const current = normalizeHistory(parseGraphResult(graphFromDays([
    { date: '2024-01-01', tokens: 100, cost: 5 },
    { date: '2026-06-07', tokens: 10, cost: 1 }
  ])), { todayKey: '2026-06-07', capDays: 30 });
  const legacy = {
    daily: [{ date: '2026-06-06', tokens: 5, cost: 0.5, perClient: {}, perModel: {} }],
    monthly: [{ month: '2026-06', tokens: 5, cost: 0.5, perClient: {}, perModel: {} }],
    summary: { activeDays: 200 }
  };

  const merged = mergeHistories([current, legacy], { todayKey: '2026-06-07', capDays: 30 });

  assert.equal(Object.hasOwn(merged, 'dailyTotals'), false);
  assert.equal(merged.summary.activeDays, 2);
  assert.equal(merged.summary.activeDaysComplete, false);
});

test('historyRevision is key-order stable and tracks breakdown changes', () => {
  const first = { daily: [{ date: '2026-06-07', tokens: 10, perClient: { codex: { tokens: 10 } } }], monthly: [], summary: { totalTokens: 10 } };
  const reordered = { summary: { totalTokens: 10 }, monthly: [], daily: [{ perClient: { codex: { tokens: 10 } }, tokens: 10, date: '2026-06-07' }] };
  const changed = { ...first, daily: [{ date: '2026-06-07', tokens: 10, perClient: { claude: { tokens: 10 } } }] };
  assert.equal(historyRevision(first), historyRevision(reordered));
  assert.notEqual(historyRevision(first), historyRevision(changed));
});

test('deviceHistoryRevision tracks device identity and explicit History state', () => {
  const history = { daily: [{ date: '2026-06-07', tokens: 10 }], monthly: [], summary: {} };
  const first = deviceHistoryRevision([
    { deviceId: 'mac', history },
    { deviceId: 'pc', history: null }
  ]);
  assert.equal(first, deviceHistoryRevision([
    { deviceId: 'pc', history: null },
    { deviceId: 'mac', history }
  ]));
  assert.notEqual(first, deviceHistoryRevision([
    { deviceId: 'mac', history: null },
    { deviceId: 'pc', history }
  ]));
  assert.notEqual(
    deviceHistoryRevision([{ deviceId: 'mac' }]),
    deviceHistoryRevision([{ deviceId: 'mac', history: null }])
  );
  assert.notEqual(
    deviceHistoryRevision([{ deviceId: 'mac', historyAvailable: false, history: null }]),
    deviceHistoryRevision([{ deviceId: 'mac', historyAvailable: true, history }])
  );
});

test('coerceHistory normalizes shape and drops garbage', () => {
  assert.deepEqual(coerceHistory(null), { daily: [], monthly: [], summary: {} });
  assert.deepEqual(coerceHistory({ daily: 'x' }), { daily: [], monthly: [], summary: {} });
  const ok = {
    daily: [{ date: '2026-06-07', tokens: 1 }],
    dailyTotals: [{ date: '2024-01-01', tokens: 1, cost: 0, activeTimeMs: 0 }],
    monthly: [{ month: '2026-06', tokens: 1 }],
    summary: { totalTokens: 1, activeDaysComplete: true }
  };
  assert.deepEqual(coerceHistory(ok), ok);
});

test('historyPreview keeps recent totals only (no per-client)', () => {
  const daily = [];
  for (let i = 1; i <= 40; i++) {
    const date = `2026-06-${String(i).padStart(2, '0')}`;
    daily.push({ date, tokens: i, cost: i / 10, activeTimeMs: i * 1000, intensity: 1, perClient: { claude: { tokens: i } }, perModel: {} });
  }
  const history = {
    daily,
    dailyTotals: [{ date: '2024-01-01', tokens: 1, cost: 0.1, activeTimeMs: 1000 }],
    monthly: [{ month: '2026-05', tokens: 9, cost: 1, perClient: { claude: { tokens: 9 } } }],
    summary: { totalTokens: 100, activeDaysComplete: true }
  };
  const p = historyPreview(history, { dailyDays: 30, monthlyMonths: 12 });
  assert.equal(p.daily.length, 30);                 // last 30 of 40
  assert.equal(p.daily[0].date, '2026-06-11');      // 40 - 30 + 1 = 11th
  assert.deepEqual(p.daily[29], { date: '2026-06-40', tokens: 40, cost: 4, activeTimeMs: 40000 });
  assert.equal(p.daily[0].perClient, undefined);    // stripped
  assert.equal(Object.hasOwn(p, 'dailyTotals'), false);
  assert.deepEqual(p.monthly[0], { month: '2026-05', tokens: 9, cost: 1, activeTimeMs: 0 });
  assert.deepEqual(p.summary, { totalTokens: 100, activeDaysComplete: true });
});

test('historyPreview defaults to the compact 30-day daily window', () => {
  const history = {
    daily: Array.from({ length: 31 }, (_, index) => ({
      date: `2026-07-${String(index + 1).padStart(2, '0')}`,
      tokens: index + 1
    })),
    monthly: [],
    summary: {}
  };
  const preview = historyPreview(history);
  assert.equal(preview.daily.length, 30);
  assert.equal(preview.daily[0].date, '2026-07-02');
});

test('mergeHistories accepts compact calendars larger than the engine argument limit', () => {
  const history = {
    daily: [], monthly: [], summary: { activeDaysComplete: true },
    dailyTotals: [...Array.from({ length: 200000 }, () => ({})), { date: '2024-01-01', tokens: 10 }]
  };
  const wire = JSON.stringify({ deviceId: 'large-calendar', history });
  assert.ok(Buffer.byteLength(wire) < require('../../src/shared/http').MAX_JSON_BODY_BYTES);
  for (const merge of [mergeHistories, require('../../worker/src/shared/history').mergeHistories]) {
    const result = merge([JSON.parse(wire).history]);
    assert.equal(result.summary.activeDaysComplete, true);
    assert.equal(result.summary.activeDays, 1);
    assert.deepEqual(result.dailyTotals, [{ date: '2024-01-01', tokens: 10, cost: 0, activeTimeMs: 0 }]);
  }
});

test('normalizeAntigravityModelId folds display labels, -tiered routing suffixes, and placeholder casing', () => {
  const { normalizeAntigravityModelId, normalizeTokscaleModelNameForClient } = require('../../src/shared/history');
  const cases = [
    ['Gemini 4 Neon (High)', 'gemini-4-neon'],
    ['Gemini Neon (XHigh)', 'gemini-4-neon'],
    ['Gemini Carbon (High)', 'gemini-4-carbon'],
    ['gemini-helium-medium', 'gemini-4-helium'],
    ['gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen'],
    ['gemini-4-hydrogen-tiered', 'gemini-4-hydrogen'],
    ['Gemini 4 Hydrogen (Low)', 'gemini-4-hydrogen'],
    ['gemini-argon-low', 'gemini-4-argon'],
    ['MODEL_PLACEHOLDER_M537', 'gemini-4-neon'],
    ['model_placeholder_m669', 'gemini-4-hydrogen'],
    ['model-placeholder-m537', 'gemini-4-neon'],
    ['MODEL_PLACEHOLDER_M669 (High)', 'gemini-4-hydrogen'],
    ['Gemini-Pro-Orchestrator-Neon', 'gemini-4-neon'],
    ['gemini-4-neon', 'gemini-4-neon'],
    ['gemini-3.8-flash', 'gemini-3.8-flash'],
    ['claude-sonnet-4-5', 'claude-sonnet-4-5'],
    ['Claude Sonnet 4.5 (High)', 'Claude Sonnet 4.5 (High)'],
    ['gemini-high', 'gemini-high'],
    ['', '']
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeAntigravityModelId(input), expected, `input=${input}`);
    assert.equal(normalizeAntigravityModelId(expected), expected, `idempotent=${expected}`);
    assert.equal(normalizeTokscaleModelNameForClient(input, 'antigravity-cli'), expected, `client=antigravity-cli input=${input}`);
  }
  assert.equal(normalizeTokscaleModelNameForClient('Gemini Neon (XHigh)', 'codex'), 'Gemini Neon (XHigh)');
  assert.equal(normalizeTokscaleModelNameForClient('gemini-4-hydrogen-tiered-high', 'claude'), 'gemini-4-hydrogen-tiered-high');
});

test('parseGraphResult folds Antigravity usage.jsonl variants into one canonical model bucket', () => {
  const { contributions } = parseGraphResult({
    contributions: [{
      date: '2027-01-02',
      clients: [
        { client: 'antigravity', modelId: 'Gemini 4 Neon (High)', tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 1, messages: 1 },
        { client: 'antigravity-cli', modelId: 'Gemini Neon (XHigh)', tokens: { input: 50, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.5, messages: 2 },
        { client: 'antigravity', modelId: 'MODEL_PLACEHOLDER_M537', tokens: { input: 25, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.25, messages: 1 },
        { client: 'antigravity', modelId: 'gemini-4-hydrogen-tiered-high', tokens: { input: 40, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.4, messages: 1 },
        { client: 'antigravity', modelId: 'gemini-helium-medium', tokens: { input: 15, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, cost: 0.15, messages: 1 }
      ]
    }]
  });
  assert.deepEqual(contributions[0].perModel, {
    'gemini-4-neon': { tokens: 175, cost: 1.75, unclassifiedTokens: 0 },
    'gemini-4-hydrogen': { tokens: 40, cost: 0.4, unclassifiedTokens: 0 },
    'gemini-4-helium': { tokens: 15, cost: 0.15, unclassifiedTokens: 0 }
  });
  assert.equal(contributions[0].messages, 6);
});
