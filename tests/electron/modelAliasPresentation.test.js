'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  normalizeModelAliases,
  createModelAliasResolver,
  projectModelAliasStats,
  projectModelAliasSessions,
  projectModelAliasHistory
} = require('../../src/electron/modelAliasPresentation');

const aliases = { 'anthropic/claude-opus-5': 'claude-opus-5' };

test('hourly model groups follow manual and automatic aliases without losing accounting details', () => {
  const perModel = {
    'anthropic/claude-opus-5': {
      tokens: 40, cost: 1, unpricedTokens: 10, messageCount: 2, turnCount: null,
      tokenBreakdown: { input: 30, output: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0 }
    },
    'claude-opus-5': {
      tokens: 60, cost: 2, unpricedTokens: 20, messageCount: 3, turnCount: 1,
      tokenBreakdown: { input: 35, output: 15, cacheRead: 5, cacheWrite: 5, cacheWrite1h: 2, reasoning: 0 }
    }
  };
  const perClient = { claude: { tokens: 100 } };
  const missing = { start: 1, tokens: null, perModel: null };
  const hourly = { bars: [{ start: 0, tokens: 100, cost: 3, perModel, perClient }, missing], incomplete: true };
  const stats = { localRecentTokenUsage: hourly };
  const before = structuredClone(stats);
  for (const [settings, options] of [[aliases, {}], [{}, { grouping: 'duplicates' }]]) {
    const projected = projectModelAliasStats(stats, settings, options).localRecentTokenUsage;
    assert.equal(projected.incomplete, true);
    assert.strictEqual(projected.bars[1], missing);
    assert.strictEqual(projected.bars[0].perClient, perClient);
    assert.deepEqual(projected.bars[0].perModel, {
      'claude-opus-5': {
        tokens: 100, cost: 3, unpricedTokens: 30, messageCount: 5, turnCount: null,
        tokenBreakdown: { input: 65, output: 25, cacheRead: 5, cacheWrite: 5, cacheWrite1h: 2, reasoning: 0 }
      }
    });
  }
  assert.deepEqual(stats, before);
  assert.strictEqual(projectModelAliasStats(stats, { other: 'else' }).localRecentTokenUsage, hourly);
});

test('projection results follow each alias policy without retaining another plan', () => {
  const model = 'vendor/GPT.X';
  const stats = { periods: { today: { models: { [model]: 10 } } } };
  const sessions = { one: { model, models: { [model]: 10 } } };
  const history = { daily: [{ date: '2026-10-31', perModel: { [model]: { tokens: 10 } } }] };
  const before = JSON.stringify([stats, sessions, history]);
  const project = [
    (aliases, grouping) => projectModelAliasStats(stats, aliases, { grouping }).periods.today.models,
    (aliases, grouping) => projectModelAliasSessions(stats, sessions, aliases, { grouping }).one.models,
    (aliases, grouping) => projectModelAliasHistory(history, aliases, { grouping }).daily[0].perModel
  ];
  const policies = [
    [{ [model]: 'first' }, 'off', 'first'],
    [{ [model]: 'second' }, 'off', 'second'],
    [{}, 'off', model],
    [{}, 'prefix', 'GPT.X'],
    [{}, 'off', model],
    [{ [model]: 'first' }, 'off', 'first']
  ];
  for (const projection of project) {
    for (const [aliases, grouping, expected] of policies) {
      assert.deepEqual(Object.keys(projection(aliases, grouping)), [expected]);
    }
  }
  assert.equal(JSON.stringify([stats, sessions, history]), before);
});

for (const labels of [['__proto__', 'app'], ['app', '__proto__']]) {
  for (const aliasedProject of labels) {
    test(`project aliases retain reserved rollup keys with ${labels.join(', ')} and ${aliasedProject} aliased`, () => {
      const { projectRollupFromSessions } = require('../../src/shared/usage');
      const { projectRowsForPeriod } = require('../../src/electron/renderer/projectRows');
      const sessions = Object.fromEntries(labels.map((label, index) => [`session-${index}`, {
        client: 'codex', projectLabel: label, totalTokens: 100, costUsd: 1,
        models: { [label === aliasedProject ? 'anthropic/claude-opus-5' : 'gpt-5']: 100 }
      }]));
      const projects = projectRollupFromSessions(sessions);
      const stats = { periods: { allTime: { totalTokens: 200, costUsd: 2, projects } } };
      const before = JSON.stringify(stats);
      const projected = projectModelAliasStats(stats, aliases).periods.allTime;

      assert.equal(Object.hasOwn(projected.projects, '__proto__'), true);
      assert.deepEqual(Object.keys(projected.projects), labels);
      assert.deepEqual(projected.projects[aliasedProject].models, { 'claude-opus-5': 100 });
      const rows = projectRowsForPeriod(projected, { shareBy: 'model' });
      assert.deepEqual(rows.map(row => row.name).sort(), [...labels].sort());
      assert.equal(rows.reduce((sum, row) => sum + row.value, 0), 200);
      assert.equal(rows.reduce((sum, row) => sum + row.cost, 0), 2);
      assert.equal(JSON.stringify(stats), before, 'alias projection leaves the source rollup intact');
      assert.strictEqual(projectModelAliasStats(stats, { absent: 'other' }).periods.allTime.projects, projects);
    });
  }
}

test('bot conversation grouping survives model aliases in stats and pulled session lists', () => {
  const { groupSessionRows, sessionRowsForPeriod } = require('../../src/electron/renderer/sessionRows');
  const sessions = {
    'cursor:bot': { client: 'cursor', sessionId: 'bot', totalTokens: 40, costUsd: 2,
      models: { 'grok-bot-default': 30, 'claude-opus-5-5-medium': 10 } },
    'cursor:ordinary': { client: 'cursor', sessionId: 'ordinary', totalTokens: 20,
      models: { 'claude-opus-5-5-medium': 20 } }
  };
  const before = structuredClone(sessions);
  const aliases = { 'grok-bot-default': 'My Model' };
  const today = { sessions };
  const projected = projectModelAliasStats({ periods: { today }, devices: [{ periods: { today } }] }, aliases);
  for (const list of [projected.periods.today.sessions, projected.devices[0].periods.today.sessions,
    projectModelAliasSessions({}, sessions, aliases)]) {
    const grouped = groupSessionRows(sessionRowsForPeriod({ sessions: list }));
    const bot = grouped.find(row => row.sessionGroup === 'cursor-grok-bot');
    assert.equal(bot.value, 40);
    assert.equal(bot.groupRows.length, 1);
    assert.equal(list['cursor:bot'].grokBotSession, true);
    assert.deepEqual(list['cursor:bot'].models, { 'My Model': 30, 'claude-opus-5-5-medium': 10 });
    assert.equal(grouped.find(row => row.key === 'session:cursor:ordinary').value, 20);
  }
  const misleadingAlias = projectModelAliasSessions({}, sessions, { 'claude-opus-5-5-medium': 'grok-bot-user-label' });
  const ordinary = sessionRowsForPeriod({ sessions: misleadingAlias }).find(row => row.key === 'session:cursor:ordinary');
  assert.equal(ordinary.grokBot, undefined, 'a display alias must not invent bot provenance');
  assert.deepEqual(sessions, before);
});

test('model aliases keep unpriced attribution attached to the displayed model', () => {
  const today = {
    totalTokens: 100, costUsd: 0, unpricedTokens: 100,
    models: { 'anthropic/claude-opus-5': 40, 'claude-opus-5': 60 },
    modelUnpricedTokens: { 'anthropic/claude-opus-5': 40, 'claude-opus-5': 60 },
    clientModelUnpricedTokens: { codex: { 'anthropic/claude-opus-5': 40, 'claude-opus-5': 60 } }
  };
  const projected = projectModelAliasStats({ periods: { today } }, aliases).periods.today;
  assert.deepEqual(projected.modelUnpricedTokens, { 'claude-opus-5': 100 });
  assert.deepEqual(projected.clientModelUnpricedTokens, { codex: { 'claude-opus-5': 100 } });
  assert.equal(projected.unpricedTokens, 100);
  assert.equal(today.modelUnpricedTokens['anthropic/claude-opus-5'], 40, 'presentation does not mutate source attribution');
});
const period = {
  totalTokens: 100, costUsd: 7, clients: { claude: 60, opencode: 40 }, clientCosts: { claude: 3, opencode: 4 },
  models: { 'anthropic/claude-opus-5': 40, 'claude-opus-5': 30, 'gpt-5.5-pro': 30 },
  modelCosts: { 'anthropic/claude-opus-5': 2, 'claude-opus-5': 1, 'gpt-5.5-pro': 4 },
  modelCacheReads: { 'anthropic/claude-opus-5': 4, 'claude-opus-5': 3 },
  modelCacheWrites: { 'anthropic/claude-opus-5': 2, 'claude-opus-5': 1 },
  modelOutputs: { 'anthropic/claude-opus-5': 8, 'claude-opus-5': 6 },
  modelUnclassifiedTokens: { 'anthropic/claude-opus-5': 1, 'claude-opus-5': 2 },
  clientModels: { claude: { 'anthropic/claude-opus-5': 40, 'claude-opus-5': 20 }, opencode: { 'claude-opus-5': 10, 'gpt-5.5-pro': 30 } },
  clientModelCosts: { claude: { 'anthropic/claude-opus-5': 2, 'claude-opus-5': 1 }, opencode: { 'gpt-5.5-pro': 4 } },
  sessions: { s1: { client: 'claude', sessionId: 's1', totalTokens: 40, costUsd: 2, models: { 'anthropic/claude-opus-5': 40 }, modelCosts: { 'anthropic/claude-opus-5': 2 } } },
  projects: { p1: { projectId: 'p1', models: { 'anthropic/claude-opus-5': 40, 'claude-opus-5': 30 } } }
};

test('model throughput aliases sum matched raw counters for each device and preserve no-op identity', () => {
  const modelThroughput = { 'anthropic/claude-opus-5': { timedTokens: 100, timedOutputTokens: 40, timedDurationMs: 1000 },
    'claude-opus-5': { timedTokens: 200, timedOutputTokens: 20, timedDurationMs: 2000 } };
  const today = { modelThroughput };
  const stats = { periods: { today }, devices: [{ deviceId: 'a', periods: { today } }] };
  const before = structuredClone(stats);
  for (const [settings, options] of [[aliases, {}], [{}, { grouping: 'duplicates' }]]) {
    const projected = projectModelAliasStats(stats, settings, options);
    for (const value of [projected.periods.today, projected.devices[0].periods.today]) {
      assert.deepEqual(value.modelThroughput, { 'claude-opus-5': { timedTokens: 300, timedOutputTokens: 60, timedDurationMs: 3000 } });
      const { tokenRatePerSecond } = require('../../src/electron/renderer/tokenRatePresentation');
      assert.equal(tokenRatePerSecond(value.modelThroughput['claude-opus-5']), 20, 'sum counters before dividing');
    }
  }
  assert.deepEqual(stats, before);
  assert.strictEqual(projectModelAliasStats(stats, {}).periods.today, today);
  const noMatch = projectModelAliasStats(stats, { absent: 'other' });
  assert.strictEqual(noMatch.periods.today.modelThroughput, modelThroughput);
  assert.strictEqual(noMatch.devices, stats.devices);
});

test('empty or malformed alias settings are a no-op until automatic grouping is on', () => {
  const stats = { periods: { today: period } };
  for (const input of [undefined, null, [], 'x', {}, { x: 3, ' ': 'x', y: '' }]) {
    assert.deepEqual(normalizeModelAliases(input), {});
    assert.strictEqual(projectModelAliasStats(stats, input), stats);
    assert.deepEqual(projectModelAliasStats(stats, input, { grouping: 'duplicates' }).periods.today.models, {
      'claude-opus-5': 70,
      'gpt-5.5-pro': 30
    });
  }
});

test('explicit aliases match case and separators once, without stripping versions or tiers', () => {
  const resolve = createModelAliasResolver({ ' OPENAI/GPT-5-5 ': 'gpt-5.5', 'gpt-5.5': 'next', next: 'OPENAI/GPT-5-5' });
  assert.equal(resolve('openai/gpt-5.5'), 'gpt-5.5');
  assert.equal(resolve('gpt-5.5'), 'next');
  for (const model of ['gpt-5.6', 'gpt-5.5-pro', 'gpt-5.5 (ExtraHigh)', 'openai/gpt-5.5-20260901']) assert.equal(resolve(model), model);
  assert.equal(createModelAliasResolver({ toString: 'safe' })('toString'), 'safe');
  assert.equal(createModelAliasResolver({})('constructor'), 'constructor');
  const parsed = JSON.parse('{"__proto__":"safe"}');
  assert.equal(createModelAliasResolver(parsed)('__proto__'), 'safe');
});

test('projection conserves priced totals and components in every period, client, session and device', () => {
  const stats = { periods: { today: period, month: period, allTime: period }, devices: [{ deviceId: 'one', periods: { today: period } }], nativeSessions: { today: period.sessions }, nativeProjects: { today: period.projects }, limits: { providers: [{ provider: 'anthropic', model: 'anthropic/claude-opus-5' }] } };
  const before = structuredClone(stats);
  const projected = projectModelAliasStats(stats, aliases);
  for (const row of [...Object.values(projected.periods), projected.devices[0].periods.today]) {
    assert.deepEqual(row.models, { 'claude-opus-5': 70, 'gpt-5.5-pro': 30 });
    assert.deepEqual(row.modelCosts, { 'claude-opus-5': 3, 'gpt-5.5-pro': 4 });
    assert.deepEqual([row.modelCacheReads, row.modelCacheWrites, row.modelOutputs, row.modelUnclassifiedTokens], [{ 'claude-opus-5': 7 }, { 'claude-opus-5': 3 }, { 'claude-opus-5': 14 }, { 'claude-opus-5': 3 }]);
    assert.deepEqual(row.clientModels.claude, { 'claude-opus-5': 60 });
    assert.deepEqual(row.clientModelCosts.claude, { 'claude-opus-5': 3 });
    assert.deepEqual(row.sessions.s1.models, { 'claude-opus-5': 40 });
    assert.deepEqual(row.projects.p1.models, { 'claude-opus-5': 70 });
    assert.deepEqual([row.totalTokens, row.costUsd, row.clients, row.clientCosts], [100, 7, period.clients, period.clientCosts]);
  }
  assert.deepEqual(projected.nativeSessions.today.s1.models, { 'claude-opus-5': 40 });
  assert.deepEqual(projected.nativeProjects.today.p1.models, { 'claude-opus-5': 70 });
  assert.deepEqual(projected.limits, stats.limits);
  assert.deepEqual(stats, before);
  assert.deepEqual(projectModelAliasStats(stats, {}, { grouping: 'duplicates' }).periods.today.models, { 'claude-opus-5': 70, 'gpt-5.5-pro': 30 });
  assert.deepEqual(projectModelAliasStats(stats, { 'anthropic/claude-opus-5': 'separate' }).periods.today.models, { separate: 40, 'claude-opus-5': 30, 'gpt-5.5-pro': 30 });
});

test('a pulled session list is grouped by the same plan as the stats it belongs to', () => {
  const sessions = structuredClone(period.sessions);
  const before = structuredClone(sessions);
  assert.deepEqual(projectModelAliasSessions({}, sessions, aliases).s1.models, { 'claude-opus-5': 40 });
  assert.deepEqual(sessions, before);
  assert.strictEqual(projectModelAliasSessions({}, sessions, undefined), sessions);
  // Only the stats hold the second spelling, so grouping the list alone would
  // leave its provider-qualified name standing.
  const stats = { periods: { allTime: { models: { 'claude-opus-5': 30 } } } };
  assert.deepEqual(projectModelAliasSessions(stats, sessions, {}, { grouping: 'duplicates' }).s1.models, { 'claude-opus-5': 40 });
  assert.strictEqual(projectModelAliasSessions({}, sessions, {}, { grouping: 'duplicates' }), sessions);
});

test('historical daily/monthly/device buckets and favorite model are regrouped without repricing', () => {
  const perModel = { 'anthropic/claude-opus-5': { tokens: 40, cost: 2, outputTokens: 8, cacheReadTokens: 4, cacheWriteTokens: 2, unclassifiedTokens: 1 }, 'claude-opus-5': { tokens: 30, cost: 1, outputTokens: 6, cacheReadTokens: 3, cacheWriteTokens: 1, unclassifiedTokens: 2 }, rival: { tokens: 60, cost: 7 } };
  const row = { tokens: 130, cost: 10, perClient: { claude: { tokens: 130, cost: 10 } }, perModel };
  const history = { daily: [{ date: '2026-09-10', ...row }], monthly: [{ month: '2026-09', ...row }], summary: { totalTokens: 130, totalCost: 10, favoriteModel: 'rival' } };
  const raw = structuredClone(history);
  history.deviceHistories = [{ deviceId: 'one', history: raw }];
  const projected = projectModelAliasHistory(history, aliases);
  assert.deepEqual(projected.daily[0].perModel['claude-opus-5'], { tokens: 70, cost: 3, outputTokens: 14, cacheReadTokens: 7, cacheWriteTokens: 3, unclassifiedTokens: 3 });
  assert.deepEqual(projected.monthly[0].perModel, projected.daily[0].perModel);
  assert.equal(projected.summary.favoriteModel, 'claude-opus-5');
  assert.equal(projected.deviceHistories[0].history.summary.favoriteModel, 'claude-opus-5');
  assert.deepEqual([projected.summary.totalTokens, projected.summary.totalCost, projected.daily[0].perClient], [130, 10, row.perClient]);
  assert.deepEqual(history.daily, raw.daily);
});

test('preview without model attribution does not invent a favorite from a truncated daily window', () => {
  const preview = { daily: [{ date: '2026-09-10', tokens: 2, cost: 1 }], monthly: [], summary: { favoriteModel: 'anthropic/claude-opus-5' } };
  assert.equal(projectModelAliasHistory(preview, aliases).summary.favoriteModel, 'claude-opus-5');
  const stats = { periods: { allTime: period }, historyPreview: preview, historyRevision: 'raw', deviceHistoryRevision: 'devices' };
  const projected = projectModelAliasStats(stats, aliases);
  assert.notEqual(projected.historyRevision, 'raw');
  assert.notEqual(projected.deviceHistoryRevision, 'devices');
  assert.equal(stats.historyRevision, 'raw');
});

test('fixed-range device histories project their live overlay periods as well as archived rows', () => {
  const history = { daily: [], monthly: [], summary: {}, deviceHistories: [{ deviceId: 'one', periods: { today: period }, history: null }] };
  const projected = projectModelAliasHistory(history, aliases);
  assert.deepEqual(projected.deviceHistories[0].periods.today.models, { 'claude-opus-5': 70, 'gpt-5.5-pro': 30 });
  assert.equal(projected.deviceHistories[0].history, null);
  assert.strictEqual(history.deviceHistories[0].periods.today, period);
});

test('merging a legacy unknown component bucket cannot turn its tokens into known input', () => {
  const history = { daily: [{ date: '2026-09-10', tokens: 70, perModel: { alias: { tokens: 20, cost: 2 }, canonical: { tokens: 50, cost: 3, outputTokens: 10, unclassifiedTokens: 0 } } }], monthly: [], summary: {} };
  const projected = projectModelAliasHistory(history, { alias: 'canonical' });
  assert.deepEqual(projected.daily[0].perModel.canonical, { tokens: 70, cost: 5, outputTokens: 10, unclassifiedTokens: 20 });
});

test('prototype-like canonical IDs remain ordinary grouped model names in history', () => {
  const perModel = { alias: { tokens: 70, cost: 5, unclassifiedTokens: 0 }, rival: { tokens: 60, cost: 1 } };
  const history = { daily: [{ date: '2026-09-10', perModel }], monthly: [{ month: '2026-09', perModel }], summary: { totalTokens: 130, totalCost: 6, favoriteModel: 'alias' } };
  const projected = projectModelAliasHistory(history, { alias: '__proto__' });
  assert.equal(projected.summary.favoriteModel, '__proto__');
  assert.deepEqual(Object.keys(projected.monthly[0].perModel), ['__proto__', 'rival']);
});

// mergeHistories() ranks summary.favoriteModel over its 370-day-capped daily tier
// while monthly stays uncapped, so a lifetime leader older than the cap is absent
// from the window that produced the stored value. daily and monthly agree here
// before the alias and disagree after it.
const divergentHistory = () => ({
  daily: [{ date: '2026-09-10', tokens: 130, perModel: { a: { tokens: 60 }, b: { tokens: 40 }, x: { tokens: 30 } } }],
  monthly: [
    { month: '2024-01', perModel: { a: { tokens: 100 } } },
    { month: '2026-09', perModel: { a: { tokens: 60 }, b: { tokens: 40 }, x: { tokens: 30 } } }
  ],
  summary: { totalTokens: 230, favoriteModel: 'a' }
});

test('an aggregate history takes its grouped leader from daily, not from uncapped monthly', () => {
  // aggregateHistory -> mergeHistories ranks the capped daily tier: b = 40 + 30 > a.
  assert.equal(projectModelAliasHistory(divergentHistory(), { x: 'b' }).summary.favoriteModel, 'b');
});

test('a device history keeps its stored leader when the capped and uncapped windows disagree', () => {
  // A device record is normalizeHistory (uncapped: a = 160 > b = 70) for one graph
  // source but mergeHistories (capped: b wins) for several, so neither window can be
  // assumed. Keep the stored leader rather than picking one of the two answers.
  const history = { daily: [], monthly: [], summary: {}, deviceHistories: [{ deviceId: 'one', history: divergentHistory() }] };
  assert.equal(projectModelAliasHistory(history, { x: 'b' }).deviceHistories[0].history.summary.favoriteModel, 'a');
  const stats = { devices: [{ deviceId: 'one', history: divergentHistory() }] };
  assert.equal(projectModelAliasStats(stats, { x: 'b' }).devices[0].history.summary.favoriteModel, 'a');
  // An alias that renames the stored leader still renames it inside a device history.
  assert.equal(projectModelAliasHistory(history, { a: 'anthropic/a' }).deviceHistories[0].history.summary.favoriteModel, 'anthropic/a');
});

test('an unrelated alias leaves the favorite model of a capped history alone', () => {
  const history = divergentHistory();
  const projected = projectModelAliasHistory(history, { 'totally/unrelated-model': 'whatever' });
  assert.equal(projected.summary.favoriteModel, 'a');
  assert.strictEqual(projected.summary, history.summary);
});

test('a compact preview only renames its stored leader and never ranks all-time models', () => {
  const stats = {
    periods: { allTime: { models: { x: 900, a: 10 } } },
    historyPreview: { daily: [{ date: '2026-09-10', tokens: 2 }], monthly: [], summary: { favoriteModel: 'a' } }
  };
  assert.equal(projectModelAliasStats(stats, { x: 'b' }).historyPreview.summary.favoriteModel, 'a');
  assert.equal(projectModelAliasStats(stats, { a: 'anthropic/a' }).historyPreview.summary.favoriteModel, 'anthropic/a');
});

test('a missing history revision stays missing so the Home signature keeps its preview fallback', () => {
  const stats = { periods: { allTime: period }, historyPreview: { daily: [{ date: '2026-09-10', tokens: 2 }], monthly: [], summary: {} } };
  const projected = projectModelAliasStats(stats, aliases);
  assert.ok(!('historyRevision' in projected), 'absent historyRevision must not be invented');
  assert.ok(!('deviceHistoryRevision' in projected), 'absent deviceHistoryRevision must not be invented');
  const decorated = projectModelAliasStats({ ...stats, historyRevision: 'raw' }, aliases);
  assert.ok(decorated.historyRevision.startsWith('raw:aliases:'));
  assert.notEqual(projectModelAliasStats({ ...stats, historyRevision: 'raw' }, { 'a/b': 'c' }).historyRevision, decorated.historyRevision);
});

test('an alias that matches nothing in the payload copies no part of the stats tree', () => {
  const unaliased = {
    totalTokens: 10, models: { 'gpt-5.5-pro': 10 }, modelCosts: { 'gpt-5.5-pro': 1 },
    clientModels: { opencode: { 'gpt-5.5-pro': 10 } },
    sessions: { s1: { models: { 'gpt-5.5-pro': 10 } } }
  };
  const history = { daily: [{ date: '2026-09-10', tokens: 10, perModel: { 'gpt-5.5-pro': { tokens: 10 } } }], monthly: [], summary: { favoriteModel: 'gpt-5.5-pro' } };
  const stats = {
    periods: { today: unaliased, allTime: unaliased },
    devices: [{ deviceId: 'one', periods: { today: unaliased }, history }],
    nativeSessions: { today: { s1: { models: { 'gpt-5.5-pro': 10 } } } },
    historyRevision: 'raw'
  };
  const projected = projectModelAliasStats(stats, { 'anthropic/claude-opus-5': 'claude-opus-5' });
  assert.strictEqual(projected.periods, stats.periods);
  assert.strictEqual(projected.devices, stats.devices);
  assert.strictEqual(projected.nativeSessions, stats.nativeSessions);
  // The root is the one object the projection must rebuild: it carries the
  // pricing-picker inventory and the decorated revision.
  assert.notStrictEqual(projected, stats);
  assert.deepEqual(projected.modelAliasSourceIds, ['gpt-5.5-pro']);
  assert.ok(projected.historyRevision.startsWith('raw:aliases:'));
});


test('latest session models share aliases and discovery with usage and pre-token models', () => {
  const { sessionModelLabel, sessionModelTooltipEntries } = require('../../src/electron/renderer/sessionRows');
  const sessions = { s: { client: 'codex', sessionId: 's', totalTokens: 100,
    latestModel: 'raw', models: { raw: 90, other: 10 } } };
  const before = structuredClone(sessions);
  const stats = { periods: { today: { sessions } }, nativeSessions: { today: sessions } };
  const projected = projectModelAliasStats(stats, { raw: 'canonical' });
  for (const list of [projected.periods.today.sessions, projected.nativeSessions.today,
    projectModelAliasSessions({}, sessions, { raw: 'canonical' })]) {
    assert.equal(sessionModelLabel(list.s), 'canonical +1');
    assert.deepEqual(sessionModelTooltipEntries(list.s).slice(0, 2), [
      { full: 'Last used: canonical' }, ['canonical', '90', '90%']
    ]);
  }
  const native = { s: { latestModel: 'anthropic/claude-opus-5', models: {} } };
  for (const list of [projectModelAliasStats({ nativeSessions: { today: native } }, {}, { grouping: 'prefix' }).nativeSessions.today,
    projectModelAliasSessions({}, native, {}, { grouping: 'prefix' })]) {
    assert.equal(list.s.latestModel, 'claude-opus-5', 'model discovery includes pre-token latest models');
  }
  assert.deepEqual(sessions, before);
});
