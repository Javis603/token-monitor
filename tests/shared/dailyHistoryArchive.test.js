'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  captureDailyHistoryArchive,
  captureLiveDailyHistory,
  clearDailyHistoryArchive,
  graphFromDailyHistoryArchive,
  normalizeDailyHistoryArchive,
  retainDailyHistory,
  retainLiveDailyHistory
} = require('../../src/shared/dailyHistoryArchive');
const { normalizeHistory, parseGraphResult } = require('../../src/shared/history');

function graph(date, clients, extra = {}) {
  return {
    contributions: [{ date, activeTimeMs: extra.activeTimeMs || 0, clients }],
    ...(extra.timeMetrics ? { timeMetrics: extra.timeMetrics } : {})
  };
}

function client(clientId, modelId, tokens, cost, messages, extra = {}) {
  return {
    client: clientId,
    modelId,
    ...(extra.providerId ? { providerId: extra.providerId } : {}),
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: extra.reasoning || 0 },
    cost,
    messages
  };
}

function historyFrom(graphValue, todayKey = '2026-07-18') {
  return normalizeHistory(parseGraphResult(graphValue), { todayKey, capDays: 370 });
}

function inMemoryArchiveOptions(options) {
  return options;
}

function livePeriod(totalTokens, costUsd = 0) {
  return {
    totalTokens,
    costUsd,
    clients: { claude: totalTokens },
    clientCosts: { claude: costUsd },
    models: { opus: totalTokens },
    modelCosts: { opus: costUsd },
    clientModels: { claude: { opus: totalTokens } },
    clientModelCosts: { claude: { opus: costUsd } }
  };
}

test('fresh pricing replaces stale live costs in either direction, including zero, without losing archive-only usage', () => {
  for (const cost of [0, 0.01, 9]) {
    const date = '2026-08-18';
    const archivedOnly = '2026-08-17';
    const previous = captureLiveDailyHistory({}, livePeriod(100, 2), { todayKey: date });
    previous.days[archivedOnly] = { date: archivedOnly, observations: [{ client: 'claude', modelId: 'opus', tokens: 50, cost: 5 }] };
    const incoming = graph(date, [client('claude', 'opus', 100, cost, 1)]);
    const options = { todayKey: date, reprice: true };
    const next = captureDailyHistoryArchive(previous, incoming, options);
    assert.equal(Object.values(next.liveDays[date].observations)[0].cost, cost);
    const visible = graphFromDailyHistoryArchive(incoming, next, options);
    const day = visible.contributions.find(row => row.date === date);
    assert.equal(day.clients[0].cost, cost);
    assert.equal(day.clients[0].tokens.input, 100);
    assert.equal(visible.contributions.find(row => row.date === archivedOnly).clients[0].cost, 5);
    assert.equal(graphFromDailyHistoryArchive([], next, options).contributions.find(row => row.date === date).clients[0].cost, cost);
  }
});

test('archive pricing revisions reconcile legacy prices without overrides and preserve stamps after empty scans', () => {
  const date = '2026-08-18';
  const previous = captureLiveDailyHistory({}, livePeriod(100, 2), { todayKey: date });
  const zeroGraph = graph(date, [client('claude', 'opus', 100, 0, 1)]);
  const first = captureDailyHistoryArchive(previous, zeroGraph, { todayKey: date, pricingRevision: 'first', customPricingActive: false });
  assert.equal(Object.values(first.liveDays[date].observations)[0].cost, 0, 'unversioned live prices are legacy even without custom overrides');
  assert.equal(first.pricingRevision, 'first');
  const failed = captureDailyHistoryArchive(first, [], { todayKey: date, pricingRevision: 'second', customPricingActive: true });
  assert.equal(failed.pricingRevision, 'first', 'an empty graph cannot confirm a new price revision');
  const repriced = captureDailyHistoryArchive(failed, zeroGraph, { todayKey: date, pricingRevision: 'second', customPricingActive: true });
  assert.equal(Object.values(repriced.liveDays[date].observations)[0].cost, 0);
  assert.equal(repriced.pricingRevision, 'second');
});

test('legacy live metadata cannot override corrected binary graph prices, including zero', () => {
  const date = '2026-08-18';
  for (const cost of [0, 1]) {
    const previous = { liveDays: { [date]: { date, observations: [
      { client: 'claude', modelId: 'opus', tokens: 100, cost: 2, tokenComponentsAvailable: true, outputTokens: 20 },
      { client: 'claude', modelId: 'deleted', tokens: 50, cost: 3, tokenComponentsAvailable: true }
    ] } } };
    const fresh = graph(date, [client('claude', 'opus', 100, cost, 1)]);
    const options = { todayKey: date, pricingRevision: 'new-binary', customPricingActive: false };
    const next = captureDailyHistoryArchive(previous, fresh, options);
    const live = Object.values(next.liveDays[date].observations);
    assert.equal(live.find(row => row.modelId === 'opus').cost, cost);
    assert.equal(live.find(row => row.modelId === 'deleted').cost, 3);
    const displayed = graphFromDailyHistoryArchive(fresh, next, options).contributions[0].clients;
    assert.equal(displayed.find(row => row.modelId === 'opus').cost, cost);
    assert.equal(displayed.find(row => row.modelId === 'deleted').cost, 3);
    const returned = captureDailyHistoryArchive(JSON.parse(JSON.stringify(next)), graph(date, [client('claude', 'deleted', 50, 0, 1)]), options);
    assert.equal(Object.values(returned.liveDays[date].observations).find(row => row.modelId === 'deleted').cost, 0);
  }
});

test('a source returning after a partial pricing scan still replaces its stale live price', () => {
  const date = '2026-08-18';
  const previous = { pricingRevision: 'old', liveDays: { [date]: { date, observations: [
    { client: 'claude', modelId: 'opus', tokens: 100, cost: 2 },
    { client: 'claude', modelId: 'sonnet', tokens: 50, cost: 3 }
  ] } } };
  const options = { todayKey: date, pricingRevision: 'new', customPricingActive: true };
  const partial = captureDailyHistoryArchive(previous, graph(date, [client('claude', 'opus', 100, 1, 1)]), options);
  assert.equal(partial.pricingRevision, 'new');
  const missing = Object.values(partial.liveDays[date].observations).find(row => row.modelId === 'sonnet');
  assert.equal(missing.pricingRevision, 'old');
  assert.equal(missing.cost, 3);
  const returnedGraph = graph(date, [client('claude', 'opus', 100, 1, 1), client('claude', 'sonnet', 50, 0, 1)]);
  const returned = captureDailyHistoryArchive(JSON.parse(JSON.stringify(partial)), returnedGraph, options);
  const observation = Object.values(returned.liveDays[date].observations).find(row => row.modelId === 'sonnet');
  assert.equal(observation.cost, 0);
  assert.equal(observation.pricingRevision, 'new');
  assert.equal(graphFromDailyHistoryArchive([], returned, options).contributions[0].clients.find(row => row.modelId === 'sonnet').cost, 0);
});

test('an equal live snapshot persists its current pricing revision', () => {
  const date = '2026-08-18';
  const old = captureLiveDailyHistory({}, livePeriod(100, 2), { todayKey: date, pricingRevision: 'old' });
  const next = captureLiveDailyHistory(old, livePeriod(100, 2), { todayKey: date, pricingRevision: 'new' });
  assert.equal(Object.values(normalizeDailyHistoryArchive(next).liveDays[date].observations)[0].pricingRevision, 'new');
});

test('repricing an equal live snapshot keeps richer retained token components', () => {
  const date = '2026-08-18';
  const previous = { liveDays: { [date]: { date, observations: [
    { client: 'claude', modelId: 'opus', tokens: 100, cost: 2, pricingRevision: 'old',
      tokenComponentsAvailable: true, outputTokens: 20, cacheWriteTokens: 30 }
  ] } } };
  const next = captureLiveDailyHistory(previous, livePeriod(100, 0), { todayKey: date, pricingRevision: 'new' });
  const [observation] = Object.values(next.liveDays[date].observations);
  assert.equal(observation.cost, 0);
  assert.equal(observation.pricingRevision, 'new');
  assert.equal(observation.outputTokens, 20);
  assert.equal(observation.cacheWriteTokens, 30);
  assert.equal(observation.tokenComponentsAvailable, true);
});

for (const revision of ['same', 'new']) {
  test(`equal-token model reattribution keeps incoming identities with ${revision} pricing revision`, () => {
    const date = '2026-08-18';
    const previous = { liveDays: { [date]: { date, observations: [
      { client: 'claude', modelId: 'opus', tokens: 60, cost: 2, pricingRevision: 'same', tokenComponentsAvailable: true, outputTokens: 20 },
      { client: 'claude', modelId: 'haiku', tokens: 40, cost: 1, pricingRevision: 'same', tokenComponentsAvailable: true, cacheWriteTokens: 10 }
    ] } } };
    const period = {
      totalTokens: 100, costUsd: 3, clients: { claude: 100 }, clientCosts: { claude: 3 },
      models: { sonnet: 60, haiku: 40 }, modelCosts: { sonnet: 2, haiku: 1 },
      clientModels: { claude: { sonnet: 60, haiku: 40 } }, clientModelCosts: { claude: { sonnet: 2, haiku: 1 } }
    };
    const next = captureLiveDailyHistory(previous, period, { todayKey: date, pricingRevision: revision });
    const rows = Object.values(normalizeDailyHistoryArchive(JSON.parse(JSON.stringify(next))).liveDays[date].observations);
    assert.deepEqual(rows.map(row => row.modelId).sort(), ['haiku', 'sonnet']);
    const sonnet = rows.find(row => row.modelId === 'sonnet');
    assert.equal(sonnet.tokens, 60);
    assert.equal(sonnet.cost, 2);
    assert.equal(sonnet.outputTokens, undefined, 'components from a different model are not transferred');
    assert.equal(rows.find(row => row.modelId === 'haiku').cacheWriteTokens, 10);
    assert.ok(rows.every(row => row.pricingRevision === revision));
  });
}

test('normalizeDailyHistoryArchive rejects malformed days and observations', () => {
  assert.deepEqual(normalizeDailyHistoryArchive({ days: { nope: {}, '2026-07-18': { observations: [{}] } } }), {
    version: 1,
    days: {}
  });
});

test('Cursor Auto archive observations normalize old default keys before a new graph capture', () => {
  const date = '2026-09-27';
  const stored = { days: { [date]: { observations: [
    { client: 'cursor', modelId: 'default', tokens: 5, cost: 0.01 },
    { client: 'claude', modelId: 'default', tokens: 11, cost: 0.03 }
  ] } } };
  const incoming = graph(date, [client('cursor', 'default', 5, 0.01, 1)]);
  const archive = captureDailyHistoryArchive(stored, incoming, { todayKey: '2026-09-28' });
  const visible = graphFromDailyHistoryArchive([], archive, { todayKey: '2026-09-28' });
  const rows = visible.contributions[0].clients;

  assert.equal(rows.find((row) => row.client === 'cursor').modelId, 'cursor-auto');
  assert.equal(rows.find((row) => row.client === 'cursor').tokens.input, 5);
  assert.equal(rows.find((row) => row.client === 'claude').modelId, 'default');
});

test('Cursor Auto archive summary moves exact model components only when attribution is unambiguous', () => {
  const date = '2026-09-27';
  const cursor = { client: 'cursor', modelId: 'default', tokens: 5, cost: 0.01 };
  const summary = {
    tokenComponentsAvailable: true,
    outputTokens: 5,
    perClient: { cursor: { outputTokens: 5 } },
    perModel: { default: { outputTokens: 5 } }
  };
  const one = normalizeDailyHistoryArchive({ liveDays: { [date]: {
    observations: [cursor], componentSummary: summary
  } } }).liveDays[date];
  assert.equal(one.componentSummary.perModel['cursor-auto'].outputTokens, 5);
  assert.equal(one.componentSummary.tokenComponentsAvailable, true);

  const mixed = normalizeDailyHistoryArchive({ liveDays: { [date]: {
    observations: [cursor, { client: 'claude', modelId: 'default', tokens: 11 }],
    componentSummary: summary
  } } }).liveDays[date];
  assert.equal(mixed.componentSummary, undefined);
});

test('capture preserves a larger prior observation as one coherent record', () => {
  const first = captureDailyHistoryArchive({}, graph('2026-07-17', [
    client('claude', 'opus', 100, 4, 5, { providerId: 'anthropic', reasoning: 7 })
  ]), { todayKey: '2026-07-18' });
  const next = captureDailyHistoryArchive(first, graph('2026-07-17', [
    client('claude', 'opus', 40, 99, 2, { providerId: 'wrong', reasoning: 1 })
  ]), { todayKey: '2026-07-18' });
  const [stored] = Object.values(next.days['2026-07-17'].observations);
  assert.deepEqual(stored, {
    client: 'claude', modelId: 'opus', providerId: 'anthropic',
    tokens: 100, cost: 4, messages: 5, tokenComponentsAvailable: true, reasoningTokens: 7
  });
});

test('capture updates identities independently without synthesizing token and cost fields', () => {
  const first = captureDailyHistoryArchive({}, graph('2026-07-17', [
    client('claude', 'opus', 100, 4, 5),
    client('codex', 'gpt', 50, 2, 3)
  ]), { todayKey: '2026-07-18' });
  const next = captureDailyHistoryArchive(first, graph('2026-07-17', [
    client('codex', 'gpt', 60, 2.5, 4)
  ]), { todayKey: '2026-07-18' });
  const restored = historyFrom(graphFromDailyHistoryArchive([], next, { todayKey: '2026-07-18' }));
  assert.equal(restored.daily[0].tokens, 160);
  assert.deepEqual(restored.daily[0].perClient.claude, {
    tokens: 100, cost: 4, messages: 5, unclassifiedTokens: 0
  });
  assert.deepEqual(restored.daily[0].perClient.codex, {
    tokens: 60, cost: 2.5, messages: 4, unclassifiedTokens: 0
  });
});

test('capture replaces the whole observation when usage grows and refreshes equal-usage pricing', () => {
  const first = captureDailyHistoryArchive({}, graph('2026-07-17', [
    client('claude', 'opus', 100, 4, 5)
  ]), { todayKey: '2026-07-18' });
  const grown = captureDailyHistoryArchive(first, graph('2026-07-17', [
    client('claude', 'opus', 120, 4.8, 6)
  ]), { todayKey: '2026-07-18' });
  const repriced = captureDailyHistoryArchive(grown, graph('2026-07-17', [
    client('claude', 'opus', 120, 5.2, 6)
  ]), { todayKey: '2026-07-18' });
  const [stored] = Object.values(repriced.days['2026-07-17'].observations);
  assert.deepEqual(stored, {
    client: 'claude', modelId: 'opus', tokens: 120, cost: 5.2, messages: 6,
    tokenComponentsAvailable: true
  });
});

test('archive preserves exact graph token components and marks legacy totals unavailable', () => {
  const exact = captureDailyHistoryArchive({}, graph('2026-07-17', [{
    client: 'claude',
    modelId: 'opus',
    tokens: { input: 10, output: 20, cacheRead: 60, cacheWrite: 10, reasoning: 0 },
    cost: 1,
    messages: 1
  }]), { todayKey: '2026-07-18' });
  const restoredExact = historyFrom(graphFromDailyHistoryArchive([], exact, {
    todayKey: '2026-07-18'
  }));
  assert.equal(restoredExact.daily[0].tokenComponentsAvailable, true);
  assert.equal(restoredExact.daily[0].cacheReadTokens, 60);
  assert.equal(restoredExact.daily[0].cacheWriteTokens, 10);
  assert.equal(restoredExact.daily[0].outputTokens, 20);
  assert.equal(restoredExact.daily[0].perClient.claude.cacheReadTokens, 60);
  assert.equal(restoredExact.daily[0].perModel.opus.outputTokens, 20);

  const legacy = normalizeDailyHistoryArchive({
    version: 1,
    days: {
      '2026-07-17': {
        date: '2026-07-17',
        observations: [{ client: 'claude', modelId: 'opus', tokens: 100, cost: 1, messages: 1 }]
      }
    }
  });
  const restoredLegacy = historyFrom(graphFromDailyHistoryArchive([], legacy, {
    todayKey: '2026-07-18'
  }));
  assert.equal(restoredLegacy.daily[0].tokens, 100);
  assert.equal(restoredLegacy.daily[0].tokenComponentsAvailable, false);
  assert.equal(restoredLegacy.daily[0].unclassifiedTokens, 100);
  assert.equal(restoredLegacy.daily[0].perClient.claude.unclassifiedTokens, 100);
  assert.equal(restoredLegacy.daily[0].perModel.opus.unclassifiedTokens, 100);
});

test('legacy zero-token synthetic observations have an exact empty component breakdown', () => {
  const archive = normalizeDailyHistoryArchive({
    version: 1,
    days: {
      '2026-07-17': {
        date: '2026-07-17',
        observations: [{
          client: 'claude',
          modelId: '<synthetic>',
          tokens: 0,
          cost: 0,
          messages: 1
        }]
      }
    }
  });
  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-07-18'
  }));

  assert.equal(restored.daily[0].tokens, 0);
  assert.equal(restored.daily[0].tokenComponentsAvailable, true);
});

test('live today snapshot wins over a smaller graph value after date rollover', () => {
  const archive = captureLiveDailyHistory({}, livePeriod(645_957_554, 62.42), {
    todayKey: '2026-08-05'
  });
  const lowerGraph = graph('2026-08-05', [client('claude', 'opus', 507_800_000, 40, 5)]);
  const restored = historyFrom(graphFromDailyHistoryArchive(lowerGraph, archive, {
    todayKey: '2026-08-06'
  }), '2026-08-06');

  assert.equal(restored.daily[0].date, '2026-08-05');
  assert.equal(restored.daily[0].tokens, 645_957_554);
  assert.equal(restored.daily[0].perClient.claude.tokens, 645_957_554);

  const lowerLive = captureLiveDailyHistory(archive, livePeriod(507_800_000, 40), {
    todayKey: '2026-08-05'
  });
  assert.equal(dayObservation(lowerLive, '2026-08-05').tokens, 645_957_554);
});

test('live rollover keeps graph components and classifies only the later delta as unknown', () => {
  const exactGraph = graph('2026-08-05', [{
    client: 'claude',
    modelId: 'opus',
    tokens: { input: 10, output: 20, cacheRead: 60, cacheWrite: 10, reasoning: 0 },
    cost: 1,
    messages: 1
  }]);
  let archive = captureDailyHistoryArchive({}, exactGraph, { todayKey: '2026-08-05' });
  archive = captureLiveDailyHistory(archive, livePeriod(120, 1.2), {
    todayKey: '2026-08-05'
  });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-06'
  }), '2026-08-06');
  const day = restored.daily[0];

  assert.equal(day.tokens, 120);
  assert.equal(day.cacheReadTokens, 60);
  assert.equal(day.cacheWriteTokens, 10);
  assert.equal(day.outputTokens, 20);
  assert.equal(day.unclassifiedTokens, 20);
  assert.equal(day.tokenComponentsAvailable, false);
  assert.equal(day.perClient.claude.cacheReadTokens, 60);
  assert.equal(day.perClient.claude.unclassifiedTokens, 20);
  assert.equal(day.perModel.opus.outputTokens, 20);
  assert.equal(day.perModel.opus.unclassifiedTokens, 20);
});

test('live-only archive preserves native day, client, and model components', () => {
  const archive = captureLiveDailyHistory({}, {
    capabilities: { tokenComponents: true },
    totalTokens: 100,
    costUsd: 1,
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    outputTokens: 20,
    clients: { claude: 100 },
    clientCosts: { claude: 1 },
    clientCacheReads: { claude: 60 },
    clientCacheWrites: { claude: 10 },
    clientOutputs: { claude: 20 },
    models: { opus: 100 },
    modelCosts: { opus: 1 },
    modelCacheReads: { opus: 60 },
    modelCacheWrites: { opus: 10 },
    modelOutputs: { opus: 20 },
    clientModels: { claude: { opus: 100 } },
    clientModelCosts: { claude: { opus: 1 } }
  }, { todayKey: '2026-08-05' });
  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-05'
  }), '2026-08-05');
  const day = restored.daily[0];

  assert.equal(day.tokens, 100);
  assert.equal(day.cacheReadTokens, 60);
  assert.equal(day.cacheWriteTokens, 10);
  assert.equal(day.outputTokens, 20);
  assert.equal(day.unclassifiedTokens, 0);
  assert.equal(day.tokenComponentsAvailable, true);
  assert.equal(day.perClient.claude.cacheReadTokens, 60);
  assert.equal(day.perModel.opus.outputTokens, 20);
});

test('live archive round-trip preserves known components in a partial native period', () => {
  const archive = captureLiveDailyHistory({}, {
    capabilities: { tokenComponents: false },
    totalTokens: 200,
    costUsd: 2,
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    outputTokens: 20,
    unclassifiedTokens: 110,
    clients: { codex: 100, wsl: 100 },
    clientCosts: { codex: 1, wsl: 1 },
    clientCacheReads: { codex: 60 },
    clientCacheWrites: { codex: 10 },
    clientOutputs: { codex: 20 },
    clientUnclassifiedTokens: { codex: 10, wsl: 100 },
    models: { gpt: 100, unknown: 100 },
    modelCosts: { gpt: 1, unknown: 1 },
    modelCacheReads: { gpt: 60 },
    modelCacheWrites: { gpt: 10 },
    modelOutputs: { gpt: 20 },
    modelUnclassifiedTokens: { gpt: 10, unknown: 100 },
    clientModels: { codex: { gpt: 100 }, wsl: { unknown: 100 } },
    clientModelCosts: { codex: { gpt: 1 }, wsl: { unknown: 1 } }
  }, { todayKey: '2026-08-05' });
  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-05'
  }), '2026-08-05');
  const day = restored.daily[0];

  assert.equal(day.tokens, 200);
  assert.equal(day.cacheReadTokens, 60);
  assert.equal(day.cacheWriteTokens, 10);
  assert.equal(day.outputTokens, 20);
  assert.equal(day.unclassifiedTokens, 110);
  assert.equal(day.tokenComponentsAvailable, false);
  assert.equal(day.perClient.codex.cacheReadTokens, 60);
  assert.equal(day.perClient.codex.unclassifiedTokens, 10);
  assert.equal(day.perClient.wsl.unclassifiedTokens, 100);
  assert.equal(day.perModel.gpt.outputTokens, 20);
  assert.equal(day.perModel.unknown.unclassifiedTokens, 100);
});

test('equal-token live capture upgrades an earlier aggregate-only snapshot', () => {
  let archive = captureLiveDailyHistory({}, {
    ...livePeriod(100, 1),
    capabilities: { tokenComponents: false }
  }, { todayKey: '2026-08-05' });
  archive = captureLiveDailyHistory(archive, {
    ...livePeriod(100, 1),
    capabilities: { tokenComponents: true },
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    outputTokens: 20,
    clientCacheReads: { claude: 60 },
    clientCacheWrites: { claude: 10 },
    clientOutputs: { claude: 20 },
    modelCacheReads: { opus: 60 },
    modelCacheWrites: { opus: 10 },
    modelOutputs: { opus: 20 }
  }, { todayKey: '2026-08-05' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-05'
  }), '2026-08-05');
  assert.equal(restored.daily[0].tokenComponentsAvailable, true);
  assert.equal(restored.daily[0].cacheReadTokens, 60);
});

test('live rollover never inflates a shrinking attribution bucket', () => {
  const exactGraph = graph('2026-08-05', [{
    client: 'claude',
    modelId: 'opus',
    tokens: { input: 10, output: 20, cacheRead: 60, cacheWrite: 10, reasoning: 0 },
    cost: 1,
    messages: 1
  }]);
  let archive = captureDailyHistoryArchive({}, exactGraph, { todayKey: '2026-08-05' });
  archive = captureLiveDailyHistory(archive, {
    totalTokens: 150,
    costUsd: 1.5,
    clients: { claude: 50, codex: 100 },
    clientCosts: { claude: 0.5, codex: 1 },
    models: { opus: 50, gpt: 100 },
    modelCosts: { opus: 0.5, gpt: 1 },
    clientModels: { claude: { opus: 50 }, codex: { gpt: 100 } },
    clientModelCosts: { claude: { opus: 0.5 }, codex: { gpt: 1 } },
    capabilities: { tokenComponents: false }
  }, { todayKey: '2026-08-05' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-06'
  }), '2026-08-06');
  const day = restored.daily[0];

  assert.equal(day.tokens, 150);
  assert.equal(day.perClient.claude.tokens, 50);
  assert.equal(day.perClient.codex.tokens, 100);
  assert.equal(day.unclassifiedTokens, 150);
  assert.equal(day.cacheReadTokens, 0);
  assert.equal(day.outputTokens, 0);
});

test('live snapshot keeps model-less remainder under its original client', () => {
  const archive = captureLiveDailyHistory({}, {
    totalTokens: 150,
    costUsd: 15,
    clients: { claude: 150 },
    clientCosts: { claude: 15 },
    clientModels: { claude: { opus: 100 } },
    clientModelCosts: { claude: { opus: 10 } }
  }, { todayKey: '2026-08-05' });
  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-05'
  }), '2026-08-05');

  assert.equal(restored.daily[0].tokens, 150);
  assert.equal(restored.daily[0].perClient.claude.tokens, 150);
  assert.equal(restored.daily[0].perModel.opus.tokens, 100);
  assert.equal(restored.daily[0].perModel.unknown.tokens, 50);
  assert.equal(dayObservation(archive, '2026-08-05').tokens, 100);
  assert.equal(
    Object.values(archive.liveDays['2026-08-05'].observations)
      .find((observation) => observation.modelId === 'unknown').tokens,
    50
  );
});

function dayObservation(archive, date) {
  return Object.values(archive.liveDays[date].observations)[0];
}

test('a non-writing live retention updates the in-memory maximum without reading or writing the archive', () => {
  const date = '2026-08-18';
  let reads = 0;
  let writes = 0;
  const options = {
    todayKey: date,
    timeZone: 'UTC',
    pricingRevision: 'rev',
    writeEnabled: false,
    readJson: () => { reads += 1; return {}; },
    writeJsonAtomic: () => { writes += 1; }
  };
  const first = retainLiveDailyHistory(livePeriod(100, 2), options);
  assert.equal(reads, 1, 'the first tick populates the in-memory maximum from the archive');
  assert.equal(writes, 0, 'a non-writing tick does not write the archive');
  assert.equal(dayObservation(first.calendars.UTC, date).tokens, 100);

  const liveDays = first.calendars.UTC.liveDays;
  reads = 0;
  const lower = retainLiveDailyHistory(livePeriod(80, 1), { ...options, liveDays });
  assert.equal(reads, 0, 'once the live days are known a non-writing tick does not read the archive');
  assert.equal(writes, 0, 'a non-writing tick does not write the archive');
  assert.equal(dayObservation(lower.calendars.UTC, date).tokens, 100, 'a lower later reading cannot lower the live maximum');

  const higher = retainLiveDailyHistory(livePeriod(140, 2.8), { ...options, liveDays });
  assert.equal(dayObservation(higher.calendars.UTC, date).tokens, 140, 'a higher reading advances the maximum');

  let archive = normalizeDailyHistoryArchive({ liveDays });
  const written = retainLiveDailyHistory(livePeriod(140, 2.8), {
    ...options,
    liveDays,
    writeEnabled: true,
    readJson: () => archive,
    writeJsonAtomic: (_file, value) => { archive = value; }
  });
  assert.deepEqual(written.calendars.UTC.liveDays, higher.calendars.UTC.liveDays, 'the pure path matches the writing path');

  const noZone = retainLiveDailyHistory(livePeriod(100, 2), { ...options, timeZone: undefined });
  assert.equal(dayObservation(noZone, date).tokens, 100);
});

async function withArchiveFile(content, callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-archive-'));
  const archivePath = path.join(directory, 'daily-history-archive.json');
  fs.writeFileSync(archivePath, content, 'utf8');
  try {
    return await callback(archivePath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

for (const [name, retain] of [
  ['retainDailyHistory', (options) => retainDailyHistory(graph('2026-08-05', [
    client('claude', 'opus', 120, 4.8, 6)
  ]), options)],
  ['retainLiveDailyHistory', (options) => retainLiveDailyHistory(livePeriod(120, 1.2), options)]
]) {
  test(`${name} treats only a missing archive as empty`, async () => {
    await withArchiveFile('   \n', async (archivePath) => {
      assert.throws(
        () => retain({ path: archivePath, todayKey: '2026-08-05' }),
        (error) => error.message.includes(archivePath) && error.message.includes('empty')
      );
      assert.equal(fs.readFileSync(archivePath, 'utf8'), '   \n');
    });

    await withArchiveFile('{"days":', async (archivePath) => {
      assert.throws(
        () => retain({ path: archivePath, todayKey: '2026-08-05' }),
        (error) => error.message.includes(archivePath) && error.cause instanceof SyntaxError
      );
      assert.equal(fs.readFileSync(archivePath, 'utf8'), '{"days":');
    });

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-archive-'));
    const archivePath = path.join(directory, 'missing.json');
    try {
      await retain({ path: archivePath, todayKey: '2026-08-05' });
      assert.equal(fs.existsSync(archivePath), true);
      const created = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
      assert.ok(created.days?.['2026-08-05'] || created.liveDays?.['2026-08-05']);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

for (const [name, retain] of [
  ['retainDailyHistory', (options) => retainDailyHistory(graph('2026-08-05', [
    client('claude', 'opus', 120, 4.8, 6)
  ]), options)],
  ['retainLiveDailyHistory', (options) => retainLiveDailyHistory(livePeriod(120, 1.2), options)]
]) {
  test(`${name} leaves the archive untouched when the prewrite rebase read fails`, async () => {
    const initial = captureDailyHistoryArchive({}, graph('2026-08-04', [
      client('codex', 'gpt', 50, 2, 3)
    ]), { todayKey: '2026-08-05' });
    await withArchiveFile(`${JSON.stringify(initial)}\n`, async (archivePath) => {
      const before = fs.readFileSync(archivePath);
      const beforeMtime = fs.statSync(archivePath).mtimeMs;
      let writeChecks = 0;
      let writes = 0;
      let failedMtime;
      const options = {
        path: archivePath,
        todayKey: '2026-08-05',
        writeEnabled: () => {
          writeChecks += 1;
          if (writeChecks === 1) {
            fs.writeFileSync(archivePath, '{"days":', 'utf8');
            failedMtime = fs.statSync(archivePath).mtimeMs;
          }
          return true;
        },
        writeJsonAtomic: () => { writes += 1; }
      };
      assert.throws(() => retain(options), (error) => error.cause instanceof SyntaxError);
      const failedBytes = fs.readFileSync(archivePath, 'utf8');
      assert.equal(failedBytes, '{"days":');
      assert.notEqual(failedBytes, before.toString('utf8'));
      assert.equal(failedMtime >= beforeMtime, true);
      assert.equal(writes, 0);
      assert.equal(fs.readFileSync(archivePath, 'utf8'), failedBytes);
      assert.equal(fs.statSync(archivePath).mtimeMs, failedMtime);

      const repaired = captureDailyHistoryArchive({}, graph('2026-08-04', [
        client('codex', 'gpt', 50, 2, 3)
      ]), { todayKey: '2026-08-05' });
      fs.writeFileSync(archivePath, `${JSON.stringify(repaired)}\n`, 'utf8');
      await retain({ path: archivePath, todayKey: '2026-08-05' });
      const recovered = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
      assert.ok(recovered.days['2026-08-04']);
      assert.ok(recovered.days['2026-08-05'] || recovered.liveDays?.['2026-08-05']);
    });
  });
}

test('strict archive reader rejects invalid container shapes while preserving compatibility', async () => {
  await withArchiveFile('null', async (archivePath) => {
    assert.throws(() => retainDailyHistory([], { path: archivePath }), (error) => error.message.includes('root'));
  });
  await withArchiveFile('{"days":[]}', async (archivePath) => {
    assert.throws(() => retainDailyHistory([], { path: archivePath }), (error) => error.message.includes('days'));
  });
  await retainDailyHistory([], inMemoryArchiveOptions({ readJson: () => ({}) }));
});

const ioRetainCases = [
  ['retainDailyHistory', (options) => retainDailyHistory(graph('2026-08-05', [
    client('claude', 'opus', 120, 4.8, 6)
  ]), options)],
  ['retainLiveDailyHistory', (options) => retainLiveDailyHistory(livePeriod(120, 1.2), options)]
];

for (const [name, retain] of ioRetainCases) {
  for (const [phase, failingRead] of [['initial', 1], ['prewrite rebase', 2]]) {
    for (const code of ['EACCES', 'EBUSY', 'EPERM']) {
      test(`${name} propagates ${code} from the ${phase} archive read`, async (t) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-archive-'));
        const archivePath = path.join(directory, 'daily-history-archive.json');
        const initial = captureDailyHistoryArchive({}, graph('2026-08-04', [
          client('codex', 'gpt', 50, 2, 3)
        ]), { todayKey: '2026-08-05' });
        const before = Buffer.from(`${JSON.stringify(initial)}\n`);
        fs.writeFileSync(archivePath, before);
        const beforeMtime = fs.statSync(archivePath).mtimeMs;
        const originalReadFileSync = fs.readFileSync;
        let reads = 0;
        let writes = 0;
        const readError = Object.assign(new Error(code), { code });
        t.mock.method(fs, 'readFileSync', (filePath, encoding) => {
          if (filePath === archivePath && ++reads === failingRead) throw readError;
          return originalReadFileSync(filePath, encoding);
        });
        try {
          assert.throws(
            () => retain({
              path: archivePath,
              todayKey: '2026-08-05',
              writeJsonAtomic: () => { writes += 1; }
            }),
            (error) => error === readError
          );
          assert.equal(writes, 0);
          assert.deepEqual(originalReadFileSync(archivePath), before);
          assert.equal(fs.statSync(archivePath).mtimeMs, beforeMtime);
          t.mock.restoreAll();
          await retain({ path: archivePath, todayKey: '2026-08-05' });
          const recovered = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
          assert.deepEqual(recovered.days['2026-08-04'], initial.days['2026-08-04']);
          assert.ok(recovered.days?.['2026-08-05'] || recovered.liveDays?.['2026-08-05']);
        } finally {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      });
    }
  }
}

test('retainLiveDailyHistory persists only a higher live snapshot', async () => {
  let stored = {};
  let writes = 0;
  const options = inMemoryArchiveOptions({
    todayKey: '2026-08-05',
    readJson: () => stored,
    writeJsonAtomic: (_path, value) => { stored = value; writes += 1; }
  });

  await retainLiveDailyHistory(livePeriod(645_957_554), options);
  await retainLiveDailyHistory(livePeriod(507_800_000), options);

  assert.equal(writes, 1);
  assert.equal(dayObservation(stored, '2026-08-05').tokens, 645_957_554);
});

test('capture keeps all observed past days beyond the presentation window', () => {
  const archive = captureDailyHistoryArchive({}, [
    graph('2024-01-01', [client('claude', 'opus', 10, 1, 1)]),
    graph('2026-07-17', [client('claude', 'opus', 20, 2, 2)]),
    graph('2026-07-18', [client('claude', 'opus', 30, 3, 3)]),
    graph('2026-07-19', [client('claude', 'opus', 40, 4, 4)])
  ], { todayKey: '2026-07-18', capDays: 2 });
  assert.deepEqual(Object.keys(archive.days).sort(), ['2024-01-01', '2026-07-17', '2026-07-18']);
});

test('graph reconstruction exposes the rolling daily window but keeps older rollups', () => {
  const archive = captureDailyHistoryArchive({}, [
    graph('2025-06-01', [client('codex', 'gpt', 25, 1, 2)]),
    graph('2026-07-18', [client('claude', 'opus', 100, 4, 5)])
  ], { todayKey: '2026-07-18' });
  const combined = graphFromDailyHistoryArchive([], archive, { todayKey: '2026-07-18' });
  const normalized = historyFrom(combined);
  assert.deepEqual(normalized.daily.map((day) => day.date), ['2026-07-18']);
  assert.deepEqual(normalized.monthly.map((month) => month.month), ['2025-06', '2026-07']);
  assert.equal(normalized.summary.totalTokens, 125);
});

test('reading archived Qoder History preserves a newer live day and its prices', () => {
  const todayKey = '2026-07-18';
  const retained = captureLiveDailyHistory({}, {
    totalTokens: 100,
    costUsd: 1.2,
    capabilities: { tokenComponents: true },
    clients: { qoder: 100 },
    clientCosts: { qoder: 1.2 },
    clientModels: { qoder: { auto: 100 } },
    clientModelCosts: { qoder: { auto: 1.2 } }
  }, { todayKey });
  for (const model of ['gpt-5', 'auto']) {
    const archive = captureDailyHistoryArchive(retained, graph(todayKey, [client('qoder', model, 100, 0.9, 1)]), { todayKey });
    const [day] = historyFrom(graphFromDailyHistoryArchive([], archive, { todayKey }), todayKey).daily;
    assert.equal(day.tokens, 100);
    assert.equal(day.cost, 1.2);
    assert.equal(day.perModel.auto.tokens, 100);
    assert.equal(day.perModel['gpt-5'], undefined);
  }
});

test('Qoder import reconciliation updates a matching live snapshot and shared model components', () => {
  const date = '2026-07-17';
  const timeZone = 'Asia/Hong_Kong';
  const todayKey = '2026-07-18';
  const retained = captureLiveDailyHistory({}, {
    totalTokens: 27,
    costUsd: 4,
    capabilities: { tokenComponents: true },
    outputTokens: 7,
    clients: { qoder: 14, codex: 13 },
    clientCosts: { qoder: 2, codex: 2 },
    clientModels: { qoder: { 'gpt-5': 9, 'qoder-pro': 5 }, codex: { 'gpt-5': 13 } },
    clientModelCosts: { qoder: { 'gpt-5': 1, 'qoder-pro': 1 }, codex: { 'gpt-5': 2 } },
    clientOutputs: { qoder: 4, codex: 3 },
    models: { 'gpt-5': 22, 'qoder-pro': 5 },
    modelOutputs: { 'gpt-5': 5, 'qoder-pro': 2 }
  }, { todayKey: date, timeZone });
  const corrected = { ...client('qoder', 'auto', 14, 0, 1), tokens: { input: 10, output: 4 } };
  const options = { todayKey, timeZone, reconcileQoderHistory: true };
  const aggregateOnly = { ...client('codex', 'gpt-5', 13, 1, 1), tokenComponentsAvailable: false };
  const differentComponents = { ...client('codex', 'gpt-5', 13, 1, 1), tokens: { input: 12, output: 1 } };
  const startingArchive = captureDailyHistoryArchive(retained, graph(date, [aggregateOnly]), { todayKey, timeZone });
  for (const codexRows of [[differentComponents], [], [aggregateOnly]]) {
    const archive = captureDailyHistoryArchive(startingArchive, graph(date, [corrected, ...codexRows]), options);
    const [day] = historyFrom(graphFromDailyHistoryArchive([], archive, { todayKey, timeZone }), todayKey).daily;
    assert.equal(day.tokens, 27);
    assert.equal(day.outputTokens, 7);
    assert.equal(day.perModel.auto?.tokens, 14);
    assert.equal(day.perModel.auto.outputTokens, 4);
    assert.equal(day.perModel.auto.cost, 0);
    assert.equal(day.perClient.codex.outputTokens, 3);
    assert.equal(day.perModel['gpt-5'].tokens, 13);
    assert.equal(day.perModel['gpt-5'].outputTokens, 3);
    assert.equal(day.perModel['gpt-5'].cost, 2);
    assert.equal(day.perModel['qoder-pro'], undefined);
  }
});

test('retainDailyHistory persists only changes and can serve the archive when a scan is empty', async () => {
  let stored = {};
  let writes = 0;
  const options = inMemoryArchiveOptions({
    todayKey: '2026-07-18',
    readJson: () => stored,
    writeJsonAtomic: (_path, value) => { stored = value; writes += 1; }
  });
  await retainDailyHistory(graph('2026-07-17', [client('claude', 'opus', 100, 4, 5)]), options);
  await retainDailyHistory(graph('2026-07-17', [client('claude', 'opus', 100, 4, 5)]), options);
  const restored = historyFrom(await retainDailyHistory([], options));
  assert.equal(writes, 1);
  assert.equal(restored.daily[0].tokens, 100);
});

test('retainDailyHistory rebases on archive changes made during the graph scan', async () => {
  const initial = captureDailyHistoryArchive({}, graph('2026-07-17', [
    client('claude', 'opus', 100, 4, 5)
  ]), { todayKey: '2026-07-18' });
  const handedOff = captureDailyHistoryArchive(initial, graph('2026-07-17', [
    client('codex', 'gpt', 50, 2, 3)
  ]), { todayKey: '2026-07-18' });
  let reads = 0;
  let stored;
  const retained = await retainDailyHistory(graph('2026-07-17', [
    client('claude', 'opus', 120, 4.8, 6)
  ]), inMemoryArchiveOptions({
    todayKey: '2026-07-18',
    readJson: () => (++reads === 1 ? initial : handedOff),
    writeJsonAtomic: (_path, value) => { stored = value; }
  }));

  assert.equal(reads, 2);
  assert.deepEqual(
    Object.values(stored.days['2026-07-17'].observations).map((item) => item.client).sort(),
    ['claude', 'codex']
  );
  assert.equal(historyFrom(retained).daily[0].tokens, 170);
});

test('captureLiveDailyHistory prunes future snapshots even when today has no usage', () => {
  const future = captureLiveDailyHistory({}, livePeriod(100), { todayKey: '2026-08-06' });
  const pruned = captureLiveDailyHistory(future, { totalTokens: 0 }, { todayKey: '2026-08-05' });
  assert.equal(pruned.liveDays?.['2026-08-06'], undefined);
});

test('a read-only capture leaves the stored daily history untouched', async () => {
  let stored = {};
  let writes = 0;
  const storage = inMemoryArchiveOptions({
    todayKey: '2026-07-18',
    readJson: () => stored,
    writeJsonAtomic: (_path, value) => { stored = value; writes += 1; }
  });

  await retainDailyHistory(graph('2026-07-17', [
    client('claude', 'opus', 100, 4, 5)
  ]), { ...storage, writeEnabled: true });

  const widgetGraph = await retainDailyHistory(graph('2026-07-17', [
    client('codex', 'gpt', 50, 2, 3)
  ]), { ...storage, writeEnabled: () => false });
  const widgetHistory = historyFrom(widgetGraph);

  assert.equal(writes, 1);
  assert.deepEqual(Object.values(stored.days['2026-07-17'].observations).map((item) => item.client), ['claude']);
  assert.equal(widgetHistory.daily[0].tokens, 150);

  await retainDailyHistory(graph('2026-07-17', [
    client('claude', 'opus', 100, 4, 5),
    client('codex', 'gpt', 50, 2, 3)
  ]), { ...storage, writeEnabled: true });

  assert.equal(writes, 2);
  assert.deepEqual(
    Object.values(stored.days['2026-07-17'].observations).map((item) => item.client).sort(),
    ['claude', 'codex']
  );
});

test('lazy write ownership is checked after the archive read', async () => {
  let canWrite = true;
  let writes = 0;
  await retainDailyHistory(graph('2026-07-17', [client('claude', 'opus', 100, 4, 5)]), inMemoryArchiveOptions({
    todayKey: '2026-07-18',
    readJson: () => { canWrite = false; return {}; },
    writeJsonAtomic: () => { writes += 1; },
    writeEnabled: () => canWrite
  }));
  assert.equal(writes, 0);
});


test('durable archive keeps Oh My Pi and Pi as separate clients', () => {
  const archive = captureDailyHistoryArchive({}, graph('2026-07-18', [
    client('pi', 'gpt', 10, 1, 1),
    client('omp', 'gpt', 20, 2, 1)
  ]), { todayKey: '2026-07-18' });
  const observations = Object.values(archive.days['2026-07-18'].observations);
  assert.equal(observations.length, 2);
  const byClient = Object.fromEntries(observations.map((o) => [o.client, o.tokens]));
  assert.deepEqual(byClient, { pi: 10, omp: 20 });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, { todayKey: '2026-07-18' }));
  assert.equal(restored.daily[0].perClient.pi.tokens, 10);
  assert.equal(restored.daily[0].perClient.omp.tokens, 20);
});

// The split reverses a merge, so a day the archive already holds under the
// merged id cannot be replayed as two rows: the merged row already contains the
// split client, and adding it again would count that usage twice. Days captured
// while the two ids were one therefore keep the merged identity.
test('durable archive folds a merged-era day back together instead of double counting', () => {
  const mergedArchive = {
    version: 1,
    days: {
      '2026-08-01': {
        date: '2026-08-01',
        activeTimeMs: 0,
        observations: [{ client: 'pi', modelId: 'gpt', tokens: 30, cost: 3, messages: 2 }]
      }
    }
  };
  const archive = captureDailyHistoryArchive(mergedArchive, graph('2026-08-01', [
    client('pi', 'gpt', 10, 1, 1),
    client('omp', 'gpt', 20, 2, 1)
  ]), { todayKey: '2026-08-25' });
  const day = archive.days['2026-08-01'];
  const total = Object.values(day.observations).reduce((sum, o) => sum + o.tokens, 0);
  assert.equal(total, 30, 'the merged day must not gain a second row for the same usage');
  assert.equal(Object.keys(day.observations).length, 1);
});

// A day the archive never saw is not retroactively merged: nothing merged
// exists to be counted twice, so the scan keeps reporting the real split.
test('durable archive does not merge a day it never observed', () => {
  const archive = captureDailyHistoryArchive({ version: 1, days: {} }, graph('2026-08-01', [
    client('pi', 'gpt', 10, 1, 1),
    client('omp', 'gpt', 20, 2, 1)
  ]), { todayKey: '2026-08-25' });
  const day = archive.days['2026-08-01'];
  assert.equal(Object.keys(day.observations).length, 2);
});

test('durable archive canonicalizes antigravity-cli into antigravity before identity and reconstruction', () => {
  const archive = captureDailyHistoryArchive({}, graph('2026-07-18', [
    client('antigravity', 'gemini-3.8-flash', 10, 1, 1),
    client('antigravity-cli', 'gemini-3.8-flash', 20, 2, 1)
  ]), { todayKey: '2026-07-18' });
  const observations = Object.values(archive.days['2026-07-18'].observations);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].client, 'antigravity');
  assert.equal(observations[0].tokens, 30);

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, { todayKey: '2026-07-18' }));
  assert.equal(restored.daily[0].perClient.antigravity.tokens, 30);
  assert.equal(Object.hasOwn(restored.daily[0].perClient, 'antigravity-cli'), false);
});

test('durable reconstruction preserves client-specific reasoning output without recounting it', () => {
  const archive = captureDailyHistoryArchive({}, graph('2026-07-18', [
    client('codex', 'gpt', 100, 1, 1, { reasoning: 30 }),
    client('dsh', 'deepseek', 50, 1, 1, { reasoning: 20 }),
    client('claude', 'opus', 100, 1, 1, { reasoning: 30 })
  ]), { todayKey: '2026-07-18' });
  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, { todayKey: '2026-07-18' }));
  assert.equal(restored.daily[0].tokens, 300);
  assert.equal(restored.daily[0].outputTokens, 50);
  assert.equal(restored.daily[0].perClient.codex.tokens, 130);
  assert.equal(restored.daily[0].perClient.codex.outputTokens, 30);
  assert.equal(restored.daily[0].perClient.dsh.tokens, 70);
  assert.equal(restored.daily[0].perClient.dsh.outputTokens, 20);
  assert.equal(restored.daily[0].perClient.claude.tokens, 100);
  assert.equal(restored.daily[0].perClient.claude.outputTokens, undefined);
});

test('clearDailyHistoryArchive removes persisted data and accepts a missing file', async () => {
  let calls = 0;
  assert.equal(await clearDailyHistoryArchive(inMemoryArchiveOptions({ unlinkSync: () => { calls += 1; } })), true);
  assert.equal(calls, 2);
  assert.equal(await clearDailyHistoryArchive(inMemoryArchiveOptions({ unlinkSync: () => {
    const error = new Error('missing');
    error.code = 'ENOENT';
    throw error;
  } })), false);
});

// The rule that keeps a post-split day from being absorbed into Pi forever.
// Every test above starts from an empty archive and sees Pi and Oh My Pi in the
// same scan, which is the easy case. In real use a day is captured the first time
// either client is seen, and Pi being seen first used to be enough to fold Oh My
// Pi into it for good: the archive held `pi`, not `omp`, so every later scan of
// that day was folded. Provenance is what separates the two cases now — a day
// this version wrote carries its generation, and only a day without one may fold.
test('durable archive keeps a day separate when Pi is captured before Oh My Pi', () => {
  // Morning: only Pi. This is a legitimate post-split state, not a merged day.
  const morning = captureDailyHistoryArchive({ version: 1, days: {} }, graph('2026-09-20', [
    client('pi', 'gpt', 10, 1, 1)
  ]), { todayKey: '2026-09-20' });
  assert.equal(
    morning.days['2026-09-20'].clientIdentityGeneration, 2,
    'a day this version writes must be marked, or it can never be split again'
  );

  // Afternoon: both clients. Oh My Pi must stay its own row.
  const archive = captureDailyHistoryArchive(morning, graph('2026-09-20', [
    client('pi', 'gpt', 10, 1, 1),
    client('omp', 'gpt', 20, 2, 1)
  ]), { todayKey: '2026-09-20' });
  const observations = Object.values(archive.days['2026-09-20'].observations);
  const byClient = Object.fromEntries(observations.map((o) => [o.client, o.tokens]));
  assert.deepEqual(byClient, { pi: 10, omp: 20 });
});

// The other direction: a true pre-split day must keep folding, or replaying its
// post-split scan would count Oh My Pi twice.
test('durable archive still folds a pre-split day that carries no generation', () => {
  const legacy = {
    version: 1,
    days: {
      '2026-09-01': {
        date: '2026-09-01',
        activeTimeMs: 0,
        // No clientIdentityGeneration: written before the split existed.
        observations: [{ client: 'pi', modelId: 'gpt', tokens: 100, cost: 1, messages: 3 }]
      }
    }
  };
  const archive = captureDailyHistoryArchive(legacy, graph('2026-09-01', [
    client('pi', 'gpt', 60, 0.6, 2),
    client('omp', 'gpt', 40, 0.4, 1)
  ]), { todayKey: '2026-09-16' });
  const observations = Object.values(archive.days['2026-09-01'].observations);
  assert.equal(observations.length, 1, 'the merged day must stay one row');
  assert.equal(observations[0].tokens, 100, 'the merged total must be preserved, not doubled');
  assert.equal(
    archive.days['2026-09-01'].clientIdentityGeneration, undefined,
    'folding a legacy day must not silently promote it to a post-split day'
  );
});

function cursorLivePeriod(totalTokens, costUsd) {
  return {
    capabilities: { tokenComponents: true },
    totalTokens,
    costUsd,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    clients: { cursor: totalTokens },
    clientCosts: { cursor: costUsd },
    models: { 'cursor-grok-4.6-high': totalTokens },
    modelCosts: { 'cursor-grok-4.6-high': costUsd },
    clientModels: { cursor: { 'cursor-grok-4.6-high': totalTokens } },
    clientModelCosts: { cursor: { 'cursor-grok-4.6-high': costUsd } }
  };
}

test('equal-token liveDays snapshot does not inflate cost over the graph archive', () => {
  let archive = captureDailyHistoryArchive({}, graph('2026-08-18', [
    client('cursor', 'cursor-grok-4.6-high', 202_924_472, 141.5175, 91)
  ]), { todayKey: '2026-08-18' });
  archive = captureLiveDailyHistory(archive, cursorLivePeriod(202_924_472, 243.0328), {
    todayKey: '2026-08-18'
  });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-19'
  }), '2026-08-19');
  const day = restored.daily.find((row) => row.date === '2026-08-18');
  assert.equal(day.tokens, 202_924_472);
  assert.equal(day.cost, 141.5175);
  assert.equal(day.perModel['cursor-grok-4.6-high'].cost, 141.5175);
});

test('equal-token liveDays may lower cost when the graph later corrects pricing', () => {
  let archive = captureLiveDailyHistory({}, cursorLivePeriod(100, 2), { todayKey: '2026-08-18' });
  archive = captureDailyHistoryArchive(archive, graph('2026-08-18', [
    client('cursor', 'cursor-grok-4.6-high', 100, 1, 1)
  ]), { todayKey: '2026-08-18' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-19'
  }), '2026-08-19');
  const day = restored.daily.find((row) => row.date === '2026-08-18');
  assert.equal(day.tokens, 100);
  assert.equal(day.cost, 1);
});

test('live day with more tokens does not inflate an equal-token model price', () => {
  let archive = captureDailyHistoryArchive({}, graph('2026-08-28', [
    client('cursor', 'cursor-grok-4.6-high', 83_478_257, 60.45, 10),
    client('cursor', 'gpt-5.5', 95_000_000, 27.55, 5)
  ]), { todayKey: '2026-08-28' });
  archive = captureLiveDailyHistory(archive, {
    capabilities: { tokenComponents: true },
    totalTokens: 234_765_552,
    costUsd: 141.62,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    clients: { cursor: 234_765_552 },
    clientCosts: { cursor: 141.62 },
    models: {
      'cursor-grok-4.6-high': 83_478_257,
      'gpt-5.5': 151_287_295
    },
    modelCosts: {
      'cursor-grok-4.6-high': 109.99,
      'gpt-5.5': 31.63
    },
    clientModels: {
      cursor: {
        'cursor-grok-4.6-high': 83_478_257,
        'gpt-5.5': 151_287_295
      }
    },
    clientModelCosts: {
      cursor: {
        'cursor-grok-4.6-high': 109.99,
        'gpt-5.5': 31.63
      }
    }
  }, { todayKey: '2026-08-28' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-29'
  }), '2026-08-29');
  const day = restored.daily.find((row) => row.date === '2026-08-28');
  assert.equal(day.perModel['cursor-grok-4.6-high'].tokens, 83_478_257);
  assert.equal(day.perModel['cursor-grok-4.6-high'].cost, 60.45);
  assert.equal(day.tokens, 234_765_552);
});

test('equal-token liveDays fills in a missing price without requiring more tokens', () => {
  let archive = captureDailyHistoryArchive({}, graph('2026-08-18', [
    client('cursor', 'cursor-grok-4.6-high', 100, 0, 1)
  ]), { todayKey: '2026-08-18' });
  archive = captureLiveDailyHistory(archive, cursorLivePeriod(100, 1.5), {
    todayKey: '2026-08-18'
  });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-19'
  }), '2026-08-19');
  const day = restored.daily.find((row) => row.date === '2026-08-18');
  assert.equal(day.tokens, 100);
  assert.equal(day.cost, 1.5);
});

test('a Cursor liveDay takes the graph cost after the graph reprices the same usage upward', () => {
  let archive = captureLiveDailyHistory({}, cursorLivePeriod(100, 1), { todayKey: '2026-08-18' });
  archive = captureDailyHistoryArchive(archive, graph('2026-08-18', [
    client('cursor', 'cursor-grok-4.6-high', 100, 1.2, 1)
  ]), { todayKey: '2026-08-18' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-19'
  }), '2026-08-19');
  assert.equal(restored.daily.find((row) => row.date === '2026-08-18').cost, 1.2);
});

function claudeLivePeriod(totalTokens, costUsd) {
  const period = cursorLivePeriod(totalTokens, costUsd);
  return {
    ...period,
    clients: { claude: totalTokens },
    clientCosts: { claude: costUsd },
    models: { 'claude-sonnet-5': totalTokens },
    modelCosts: { 'claude-sonnet-5': costUsd },
    clientModels: { claude: { 'claude-sonnet-5': totalTokens } },
    clientModelCosts: { claude: { 'claude-sonnet-5': costUsd } }
  };
}

test('other clients keep repricing equal-token live days in either direction', () => {
  let archive = captureLiveDailyHistory({}, claudeLivePeriod(100, 1), { todayKey: '2026-08-18' });
  archive = captureLiveDailyHistory(archive, claudeLivePeriod(100, 1.2), { todayKey: '2026-08-18' });
  archive = captureDailyHistoryArchive(archive, graph('2026-08-18', [
    client('claude', 'claude-sonnet-5', 100, 0.9, 1)
  ]), { todayKey: '2026-08-18' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-19'
  }), '2026-08-19');
  assert.equal(restored.daily.find((row) => row.date === '2026-08-18').cost, 1.2);
});

test('a live day fills one model price while another model on that day is already priced', () => {
  const liveDay = {
    ...claudeLivePeriod(300, 3),
    clients: { claude: 300 },
    clientCosts: { claude: 3 },
    models: { 'claude-sonnet-5': 100, 'claude-haiku-4-5': 200 },
    modelCosts: { 'claude-sonnet-5': 1, 'claude-haiku-4-5': 2 },
    clientModels: { claude: { 'claude-sonnet-5': 100, 'claude-haiku-4-5': 200 } },
    clientModelCosts: { claude: { 'claude-sonnet-5': 1, 'claude-haiku-4-5': 2 } }
  };
  let archive = captureDailyHistoryArchive({}, graph('2026-08-18', [
    client('claude', 'claude-sonnet-5', 100, 1, 1),
    client('claude', 'claude-haiku-4-5', 200, 0, 1)
  ]), { todayKey: '2026-08-18' });
  archive = captureLiveDailyHistory(archive, liveDay, { todayKey: '2026-08-18' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-19'
  }), '2026-08-19');
  assert.equal(restored.daily.find((row) => row.date === '2026-08-18').cost, 3);
});

test('a Cursor graph day kept on a tied aggregate cost still fills a price only the liveDay has', () => {
  let archive = captureDailyHistoryArchive({}, graph('2026-08-18', [
    client('cursor', 'cursor-grok-4.6-high', 100, 0, 1),
    client('cursor', 'gpt-5.5', 200, 3, 1)
  ]), { todayKey: '2026-08-18' });
  archive = captureLiveDailyHistory(archive, {
    ...cursorLivePeriod(300, 3),
    models: { 'cursor-grok-4.6-high': 100, 'gpt-5.5': 200 },
    modelCosts: { 'cursor-grok-4.6-high': 1, 'gpt-5.5': 2 },
    clientModels: { cursor: { 'cursor-grok-4.6-high': 100, 'gpt-5.5': 200 } },
    clientModelCosts: { cursor: { 'cursor-grok-4.6-high': 1, 'gpt-5.5': 2 } }
  }, { todayKey: '2026-08-18' });

  const restored = historyFrom(graphFromDailyHistoryArchive([], archive, {
    todayKey: '2026-08-19'
  }), '2026-08-19');
  const day = restored.daily.find((row) => row.date === '2026-08-18');
  assert.equal(day.perModel['cursor-grok-4.6-high'].cost, 1);
  assert.equal(day.perModel['gpt-5.5'].cost, 3);
  assert.equal(day.cost, 4);
});

test('new calendar captures leave unknown legacy history untouched, without recovery', () => {
  const legacy = captureLiveDailyHistory({}, livePeriod(1300), { todayKey: '2026-11-07' });
  const historical = captureDailyHistoryArchive(legacy, graph('2026-11-06', [client('claude', 'opus', 900, 1, 1)]));
  const next = captureLiveDailyHistory(historical, livePeriod(550), { todayKey: '2026-11-07', timeZone: 'Asia/Taipei' });
  assert.deepEqual(next.days, historical.days);
  assert.deepEqual(next.liveDays, historical.liveDays);
  const visible = historyFrom(graphFromDailyHistoryArchive([], next, { todayKey: '2026-11-07', timeZone: 'Asia/Taipei' }), '2026-11-07');
  assert.equal(visible.daily.find(day => day.date === '2026-11-06').tokens, 900);
  assert.equal(visible.daily.find(day => day.date === '2026-11-07').tokens, 1300);
});

for (const legacyKind of ['graph', 'live']) {
  for (const firstCapture of ['graph', 'live']) {
    test(`upgrade retains source-deleted ${legacyKind} usage through a first ${firstCapture} capture, once only`, t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-calendar-upgrade-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const date = '2026-11-07';
      const legacyPath = path.join(dir, 'daily-history-archive.json');
      const legacy = legacyKind === 'graph'
        ? captureDailyHistoryArchive({}, graph(date, [client('claude', 'opus', 100, 2, 1)]), { todayKey: date })
        : captureLiveDailyHistory({}, livePeriod(100, 2), { todayKey: date });
      const original = JSON.stringify(legacy);
      fs.writeFileSync(legacyPath, original);
      const options = { env: { TOKEN_MONITOR_SHARED_DIR: dir }, timeZone: 'Asia/Taipei', todayKey: date };
      const daily = (opts = options) => historyFrom(retainDailyHistory([], opts), opts.todayKey).daily;
      const tokens = (opts = options) => daily(opts).find(day => day.date === date)?.tokens || 0;

      // There are no source transcripts or session archives to rebuild this day.
      if (firstCapture === 'graph') retainDailyHistory([], options);
      else retainLiveDailyHistory(livePeriod(0), options);
      assert.equal(tokens(), 100);
      assert.equal(daily()[0].cost, 2);
      assert.equal(fs.readFileSync(legacyPath, 'utf8'), original);

      // Each call reloads the persisted calendar archive. Lower/overlapping
      // scans retain the original maximum rather than summing the old baseline.
      retainLiveDailyHistory(livePeriod(50, 1), options);
      assert.equal(tokens(), 100);
      retainLiveDailyHistory(livePeriod(150, 3), options);
      assert.equal(tokens(), 150);

      const west = { ...options, timeZone: 'America/Los_Angeles' };
      assert.equal(tokens(west), 0, 'a second timezone must not import the legacy baseline');
      assert.equal(tokens(), 150, 'returning to the first calendar retains its own observation');
      retainLiveDailyHistory(livePeriod(20), { ...options, todayKey: '2026-11-08' });
      assert.equal(tokens({ ...options, todayKey: '2026-11-08' }), 150);
      assert.equal(tokens({ ...west, todayKey: '2026-11-08' }), 150);
      assert.equal(fs.readFileSync(legacyPath, 'utf8'), original);
    });
  }
}

test('first calendar persists previously unseen historical graph days after the source disappears', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-calendar-first-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { path: path.join(dir, 'history.json'), todayKey: '2026-11-07', timeZone: 'Asia/Taipei' };
  retainDailyHistory(graph('2026-11-06', [client('claude', 'opus', 100, 2, 1)]), options);
  // Reload from disk without the source graph, as after transcript deletion
  // or a failed graph scan. A fresh profile must retain its historical scan.
  const visible = historyFrom(retainDailyHistory([], options), options.todayKey);
  assert.equal(visible.daily.find(day => day.date === '2026-11-06')?.tokens, 100);
  assert.equal(visible.daily.find(day => day.date === '2026-11-06')?.cost, 2);
});

test('late-discovered historical days persist without replacing any previously retained date', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-calendar-late-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.json');
  const date = '2026-11-07';
  const options = { path: file, todayKey: date, timeZone: 'Asia/Taipei' };
  const legacy = captureDailyHistoryArchive({}, graph('2026-11-03', [client('claude', 'opus', 90, 1, 1)]));
  fs.writeFileSync(file, JSON.stringify(legacy));
  retainLiveDailyHistory(livePeriod(10), options);
  retainDailyHistory(graph('2026-11-05', [client('claude', 'opus', 200, 2, 1)]), options);
  const west = { ...options, timeZone: 'America/Los_Angeles', todayKey: '2026-11-09' };
  retainDailyHistory({ contributions: [
    ...graph('2026-11-03', [client('claude', 'opus', 999, 9, 1)]).contributions,
    ...graph('2026-11-04', [client('claude', 'opus', 300, 3, 1)]).contributions,
    ...graph('2026-11-05', [client('claude', 'opus', 999, 9, 1)]).contributions
  ] }, west);
  const assertSaved = (opts) => {
    const days = historyFrom(retainDailyHistory([], opts), opts.todayKey).daily;
    assert.equal(days.find(day => day.date === '2026-11-03')?.tokens, 90);
    assert.equal(days.find(day => day.date === '2026-11-04')?.tokens, 300);
    assert.equal(days.find(day => day.date === '2026-11-05')?.tokens, 200);
  };
  assertSaved(west);
  assertSaved({ ...options, todayKey: '2026-11-10' });
  assertSaved({ ...west, todayKey: '2026-11-11' });
});

for (const legacy of [true, false]) {
  test(`calendar merge includes active time from ${legacy ? 'legacy history' : 'another calendar'} in its summary`, () => {
    const previous = { todayKey: '2026-11-06', ...(legacy ? {} : { timeZone: 'America/Los_Angeles' }) };
    const options = { todayKey: '2026-11-07', timeZone: 'Asia/Taipei' };
    let archive = captureDailyHistoryArchive({}, graph('2026-11-06', [client('claude', 'opus', 100, 1, 1)], {
      activeTimeMs: 3_600_000
    }), previous);
    archive = captureLiveDailyHistory(archive, livePeriod(20), options);
    for (const sourceTotal of [0, 7_200_000]) {
      const timeMetrics = { totalActiveTimeMs: sourceTotal, longestContinuousMs: 0, maxConcurrentSessions: 0, sessionCount: 0 };
      const restored = graphFromDailyHistoryArchive({ contributions: [], timeMetrics }, archive, options);
      const history = historyFrom(restored, options.todayKey);
      assert.equal(history.daily.find(day => day.date === '2026-11-06').activeTimeMs, 3_600_000);
      assert.equal(history.summary.activeTimeMs, Math.max(sourceTotal, 3_600_000));
      assert.deepEqual(restored.timeMetrics, { ...timeMetrics, totalActiveTimeMs: Math.max(sourceTotal, 3_600_000) });
    }
  });
}

test('timezone round trips never max-win across calendars and retain same-calendar maxima', () => {
  const date = '2026-11-07';
  const east = { todayKey: date, timeZone: 'Asia/Taipei' };
  const west = { todayKey: date, timeZone: 'America/Los_Angeles' };
  let archive = captureLiveDailyHistory({}, livePeriod(500), east);
  archive = captureLiveDailyHistory(archive, livePeriod(1300), west);
  archive = captureLiveDailyHistory(archive, livePeriod(550), east);
  const tokens = options => historyFrom(graphFromDailyHistoryArchive([], archive, options), date).daily[0].tokens;
  assert.equal(tokens(east), 550);
  assert.equal(tokens(west), 1300);
  archive = captureLiveDailyHistory(archive, livePeriod(400), east);
  assert.equal(tokens(east), 550);
  assert.equal(Object.values(archive.calendars['America/Los_Angeles'].liveDays[date].observations)[0].tokens, 1300);
});

test('calendar graph capture starts at the cutover date and preserves past archived-only observations', () => {
  const west = { todayKey: '2026-11-07', timeZone: 'America/Los_Angeles' };
  let archive = captureDailyHistoryArchive({}, graph('2026-11-07', [client('claude', 'opus', 1300, 1, 1)]), west);
  const east = { todayKey: '2026-11-08', timeZone: 'Asia/Taipei' };
  archive = captureDailyHistoryArchive(archive, {
    contributions: [
      ...graph('2026-11-07', [client('claude', 'opus', 2000, 2, 2)]).contributions,
      ...graph('2026-11-08', [client('claude', 'opus', 100, 1, 1)]).contributions
    ]
  }, east);
  assert.equal(archive.calendars['Asia/Taipei'].days['2026-11-07'], undefined);
  const visible = historyFrom(graphFromDailyHistoryArchive([], archive, east), '2026-11-08');
  assert.equal(visible.daily.find(day => day.date === '2026-11-07').tokens, 1300);
  assert.equal(visible.daily.find(day => day.date === '2026-11-08').tokens, 100);
  const back = { ...west, todayKey: '2026-11-09' };
  archive = captureLiveDailyHistory(archive, livePeriod(50), back);
  const returned = historyFrom(graphFromDailyHistoryArchive([], archive, back), '2026-11-09');
  assert.equal(returned.daily.find(day => day.date === '2026-11-08').tokens, 100);
});

test('calendar archives survive persistence, rebase on concurrent captures and clear together', () => {
  let stored = {};
  const common = { todayKey: '2026-11-07', readJson: () => stored, writeJsonAtomic: (_file, value) => { stored = value; } };
  retainLiveDailyHistory(livePeriod(1300), { ...common, timeZone: 'America/Los_Angeles' });
  retainLiveDailyHistory(livePeriod(550), { ...common, timeZone: 'Asia/Taipei' });
  const visible = retainDailyHistory([], { ...common, timeZone: 'Asia/Taipei' });
  assert.equal(historyFrom(visible, common.todayKey).daily[0].tokens, 550);
  assert.deepEqual(Object.keys(stored.calendars).sort(), ['America/Los_Angeles', 'Asia/Taipei']);
  assert.deepEqual(normalizeDailyHistoryArchive(stored), stored);
  retainLiveDailyHistory(livePeriod(9999), { ...common, timeZone: 'Asia/Taipei', writeEnabled: false });
  assert.equal(historyFrom(retainDailyHistory([], { ...common, timeZone: 'Asia/Taipei' }), common.todayKey).daily[0].tokens, 550);
});

test('calendar-aware persistence never overwrites the legacy archive file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-calendar-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacyPath = path.join(dir, 'daily-history-archive.json');
  const legacy = captureLiveDailyHistory({}, livePeriod(1300), { todayKey: '2026-11-06' });
  const original = JSON.stringify(legacy, null, 2);
  fs.writeFileSync(legacyPath, original);
  const options = { env: { TOKEN_MONITOR_SHARED_DIR: dir }, timeZone: 'Asia/Taipei', todayKey: '2026-11-07' };
  retainLiveDailyHistory(livePeriod(550), options);
  assert.equal(fs.readFileSync(legacyPath, 'utf8'), original);
  const visible = historyFrom(retainDailyHistory([], options), options.todayKey);
  assert.equal(visible.daily.find(day => day.date === '2026-11-06').tokens, 1300);
  assert.equal(visible.daily.find(day => day.date === '2026-11-07').tokens, 550);
  assert.equal(fs.existsSync(path.join(dir, 'daily-history-calendars.json')), true);
  assert.equal(clearDailyHistoryArchive(options), true);
  assert.equal(fs.existsSync(legacyPath), false);
  assert.equal(fs.existsSync(path.join(dir, 'daily-history-calendars.json')), false);
});

test('calendar capture rebases on another calendar written during the read/write boundary', () => {
  const date = '2026-11-07';
  const west = { todayKey: date, timeZone: 'America/Los_Angeles' };
  let stored = captureLiveDailyHistory({}, livePeriod(1300), west);
  let reads = 0;
  retainLiveDailyHistory(livePeriod(550), {
    todayKey: date, timeZone: 'Asia/Taipei',
    readJson: () => {
      reads += 1;
      if (reads === 2) stored = captureLiveDailyHistory(stored, livePeriod(99), { todayKey: date, timeZone: 'UTC' });
      return stored;
    },
    writeJsonAtomic: (_file, value) => { stored = value; }
  });
  assert.deepEqual(Object.keys(stored.calendars).sort(), ['America/Los_Angeles', 'Asia/Taipei', 'UTC']);
});

test('returning to a known calendar still reprices matching earlier scoped observations', () => {
  const west = { todayKey: '2026-11-07', timeZone: 'America/Los_Angeles' };
  let archive = captureDailyHistoryArchive({}, graph('2026-11-07', [client('claude', 'opus', 100, 1, 1)]), west);
  archive = captureLiveDailyHistory(archive, livePeriod(20), { todayKey: '2026-11-08', timeZone: 'Asia/Taipei' });
  archive = captureDailyHistoryArchive(archive, graph('2026-11-07', [client('claude', 'opus', 100, 0, 1)]), { ...west, todayKey: '2026-11-09', reprice: true });
  assert.equal(Object.values(archive.calendars['America/Los_Angeles'].days['2026-11-07'].observations)[0].cost, 0);
});

test('later calendar activations cannot change which observation a past date displays', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-calendar-selection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.json');
  const capture = (timeZone, todayKey, tokens) => retainLiveDailyHistory(livePeriod(tokens), { path: file, timeZone, todayKey });
  const previousDay = (timeZone, todayKey) => historyFrom(retainDailyHistory([], { path: file, timeZone, todayKey }), todayKey)
    .daily.find(day => day.date === '2026-11-07').tokens;
  capture('Asia/Taipei', '2026-11-07', 100);
  capture('America/Los_Angeles', '2026-11-07', 200);
  capture('Asia/Taipei', '2026-11-09', 300);
  assert.equal(previousDay('Asia/Taipei', '2026-11-09'), 200);
  capture('America/Los_Angeles', '2026-11-10', 400);
  assert.equal(previousDay('America/Los_Angeles', '2026-11-10'), 200);
  assert.equal(previousDay('Asia/Taipei', '2026-11-10'), 200);
});

test('an Antigravity route rename retains one daily baseline across rescans', () => {
  const date = '2026-11-28';
  const oldRoute = 'gemini-pro-orchestrator-neon';
  const model = 'gemini-4-neon';
  const day = {
    date, clientIdentityGeneration: 2,
    observations: {
      first: { client: 'antigravity-cli', modelId: oldRoute, tokens: 100, cost: 1, messages: 1 },
      second: { client: 'antigravity', modelId: model, tokens: 40, cost: 0.4, messages: 1 },
      third: { client: 'codex', modelId: oldRoute, tokens: 10, messages: 1 }
    }
  };
  const options = { todayKey: date, timeZone: 'Asia/Hong_Kong', pricingRevision: 'current' };
  // Serialized by an older collector, before either archive reads or new scans canonicalized these IDs.
  const scope = { days: { [date]: day }, liveDays: { [date]: day } };
  const saved = { version: 1, ...scope, calendars: { [options.timeZone]: { ...scope, since: date } } };
  const restored = normalizeDailyHistoryArchive(saved);
  for (const archive of [restored, restored.calendars[options.timeZone]]) {
    for (const days of [archive.days, archive.liveDays]) {
      assert.deepEqual(Object.values(days[date].observations).map(row => [row.client, row.modelId, row.tokens]),
        [['antigravity', model, 140], ['codex', oldRoute, 10]]);
    }
  }
  const fresh = graph(date, [client('antigravity', model, 140, 2, 2)]);
  const rescanned = captureDailyHistoryArchive(saved, fresh, options);
  const rows = graphFromDailyHistoryArchive(fresh, rescanned, options).contributions[0].clients;
  assert.deepEqual(rows.map(row => [row.client, row.modelId, row.tokens.input, row.cost]), [
    ['antigravity', 'gemini-4-neon', 140, 2],
    ['codex', 'gemini-pro-orchestrator-neon', 10, 0]
  ]);
  assert.deepEqual(captureDailyHistoryArchive(rescanned, fresh, options), rescanned);
});

test('native Vibe completions retain disjoint reasoning in sessions and daily history', () => {
  const { extractUsageFromTokscale } = require('../../src/shared/usage');
  const tokens = { input: 180, output: 150, cacheRead: 1000, cacheWrite: 20, reasoning: 50 };
  const row = { client: 'vibe', model: 'codestral-latest', sessionId: 'resumed', ...tokens };
  const period = extractUsageFromTokscale({ groupBy: 'client,session,model', entries: [row, row] });
  assert.equal(period.totalTokens, 2800);
  assert.equal(period.sessions['mistral:resumed'].totalTokens, 2800);
  const dates = ['2026-11-28', '2026-11-30'];
  const raw = { contributions: dates.map(date => ({ date, clients: [{ client: 'vibe', modelId: row.model, tokens }] })) };
  const options = { todayKey: dates[1] };
  const archive = captureDailyHistoryArchive({}, raw, options);
  for (const date of dates) {
    assert.equal(Object.values(archive.days[date].observations)[0].tokens, 1400);
    assert.equal(historyFrom(raw, dates[1]).daily.find(day => day.date === date).tokens, 1400);
  }
});

function archivedFxDay(date, model, tokens) {
  const saved = captureDailyHistoryArchive({}, graph(date, [
    client('fx', model, tokens, 4, 1), client('codex', 'shared', 13, 2, 1)
  ]));
  return captureLiveDailyHistory(saved, {
    totalTokens: tokens + 13,
    clients: { fx: tokens, codex: 13 },
    clientModels: { fx: { [model]: tokens }, codex: { shared: 13 } },
    models: { [model]: tokens, shared: 13 },
    outputTokens: 7,
    clientOutputs: { fx: 4, codex: 3 },
    modelOutputs: { [model]: 4, shared: 3 },
    capabilities: { tokenComponents: true }
  }, { todayKey: date });
}

test('Fx migration replaces inflated native totals across days and retains unavailable history', () => {
  const date = '2026-07-18';
  const old = archivedFxDay(date, 'fx-unknown', 2120);
  const saved = captureDailyHistoryArchive(old, [
    graph('2026-07-15', [client('fx', 'fx-unknown', 55, 1, 0)]),
    graph(date, [client('fx', 'fx-unknown', 2120, 4, 1), client('fx', 'deleted-source', 10, 1, 1)])
  ]);
  const scans = [
    graph('2026-07-17', [client('fx', 'first', 1000, 1, 1)]),
    graph(date, [{ ...client('fx', 'shared', 540, 2, 1), tokens: { input: 200, output: 280, reasoning: 60 } }])
  ];
  const next = captureDailyHistoryArchive(saved, scans, { todayKey: date });
  const days = historyFrom(graphFromDailyHistoryArchive([], next)).daily;
  assert.deepEqual(days.map(day => [day.date, day.tokens]), [
    ['2026-07-15', 55], ['2026-07-17', 1000], [date, 563]
  ]);
  assert.equal(days[2].perModel['fx-unknown'], undefined);
  assert.equal(days[2].perModel.shared.tokens, 553);
  assert.equal(days[2].perClient.codex.tokens, 13);
  const live = next.liveDays[date];
  assert.equal(live.componentSummary.outputTokens, 343);
  assert.equal(live.componentSummary.perModel.shared.outputTokens, 343);
  assert.equal(live.componentSummary.perModel['fx-unknown'], undefined);
});

test('an Fx upgrade still replaces the legacy snapshot when live capture precedes the graph', () => {
  const todayKey = '2026-07-18';
  const old = archivedFxDay(todayKey, 'fx-unknown', 2120);
  const live = captureLiveDailyHistory(old, {
    totalTokens: 1553, clients: { fx: 1540, codex: 13 },
    clientModels: { fx: { named: 1540 }, codex: { shared: 13 } }
  }, { todayKey });
  const next = captureDailyHistoryArchive(live, graph(todayKey, [client('fx', 'named', 1540, 2, 1)]));
  for (const day of [next.days[todayKey], next.liveDays[todayKey]]) {
    const fx = Object.values(day.observations).filter(row => row.client === 'fx');
    assert.deepEqual(fx.map(row => [row.modelId, row.tokens]), [['named', 1540]]);
  }
});

test('an Fx model_call replaces the provisional row on disk and in the live overlay', () => {
  const date = '2026-07-18';
  let stored = archivedFxDay(date, 'fx-unknown', 120);
  let liveDays = stored.liveDays;
  const options = {
    todayKey: date, readJson: () => stored,
    writeJsonAtomic: (_, value) => { stored = value; },
    onReconciledLiveDays: days => { liveDays = days; }
  };
  const scan = graph(date, [client('fx', 'resolved', 120, 1, 1)]);
  for (const incoming of [scan, [], scan]) {
    const [day] = historyFrom(retainDailyHistory(incoming, { ...options, liveDays })).daily;
    assert.equal(day.tokens, 133);
    assert.equal(day.perModel.resolved.tokens, 120);
    assert.equal(day.perModel['fx-unknown'], undefined);
    assert.equal(day.perClient.codex.tokens, 13);
    assert.equal(liveDays[date].componentSummary.perModel['fx-unknown'], undefined);
  }
});

test('Fx retains the concrete model total when one of two sessions disappears', () => {
  const date = '2026-07-18';
  const session = (sessionId, tokens) => ({
    ...client('fx', 'model', tokens, tokens / 100, 1, { providerId: 'openai' }), sessionId
  });
  const surviving = session('first', 100);
  const original = captureDailyHistoryArchive({}, graph(date, [surviving, session('second', 200)]));
  const saved = captureLiveDailyHistory(original, {
    totalTokens: 300, costUsd: 3, clients: { fx: 300 }, clientCosts: { fx: 3 },
    clientModels: { fx: { model: 300 } }, clientModelCosts: { fx: { model: 3 } }
  }, { todayKey: date });
  const next = captureDailyHistoryArchive(saved, graph(date, [surviving]));
  for (const day of [next.days[date], next.liveDays[date]]) {
    const [row] = Object.values(day.observations);
    assert.equal(row.tokens, 300);
    assert.equal(row.cost, 3);
  }
  assert.equal(Object.values(next.days[date].observations)[0].messages, 2);
  assert.equal(historyFrom(graphFromDailyHistoryArchive([], next)).daily[0].tokens, 300);
});

test('Fx live reconciliation preserves components for retained models and updates changed models', () => {
  const date = '2026-07-18';
  let saved = captureLiveDailyHistory({}, {
    totalTokens: 100, clients: { fx: 100 }, clientModels: { fx: { retained: 100 } },
    models: { retained: 100 }, outputTokens: 20, clientOutputs: { fx: 20 },
    modelOutputs: { retained: 20 }, capabilities: { tokenComponents: true }
  }, { todayKey: date });
  for (const output of [5, 10]) {
    saved = captureDailyHistoryArchive(saved, graph(date, [
      { ...client('fx', 'fresh', 0, 0, 1), tokens: { input: 45, output } }
    ]));
    const summary = saved.liveDays[date].componentSummary;
    assert.equal(summary.outputTokens, 20 + output);
    assert.equal(summary.perClient.fx.outputTokens, 20 + output);
    assert.equal(summary.perModel.retained.outputTokens, 20);
    assert.equal(summary.perModel.fresh.outputTokens, output);
    assert.equal(summary.unclassifiedTokens || 0, 0);
  }
});

test('Fx can retain shared model buckets without inferring their individual client splits', () => {
  const date = '2026-07-18';
  const saved = captureLiveDailyHistory({}, {
    totalTokens: 100, clients: { fx: 50, codex: 50 },
    clientModels: { fx: { a: 20, b: 30 }, codex: { a: 30, b: 20 } },
    models: { a: 50, b: 50 }, outputTokens: 20, clientOutputs: { fx: 12, codex: 8 },
    modelOutputs: { a: 5, b: 15 }, capabilities: { tokenComponents: true }
  }, { todayKey: date });
  const next = captureDailyHistoryArchive(saved, graph(date, [
    { ...client('fx', 'fresh', 0, 0, 1), tokens: { input: 10, output: 5 } }
  ]));
  const summary = next.liveDays[date].componentSummary;
  assert.equal(summary.outputTokens, 25);
  assert.equal(summary.perClient.fx.outputTokens, 17);
  assert.equal(summary.perClient.codex.outputTokens, 8);
  assert.equal(summary.perModel.a.outputTokens, 5);
  assert.equal(summary.perModel.b.outputTokens, 15);
});

test('independent Fx growth past the missing session total preserves 350 tokens on disk and live', () => {
  const todayKey = '2026-07-18';
  const initial = captureDailyHistoryArchive({}, graph(todayKey, [
    { ...client('fx', 'fx-unknown', 120, 0, 0), sessionId: 'A', tokens: { input: 100, output: 20 } },
    { ...client('fx', 'named', 100, 0, 1), sessionId: 'B' }
  ]));
  const saved = captureLiveDailyHistory(initial, {
    totalTokens: 220, clients: { fx: 220 }, clientModels: { fx: { 'fx-unknown': 120, named: 100 } },
    models: { 'fx-unknown': 120, named: 100 }, outputTokens: 20, clientOutputs: { fx: 20 },
    modelOutputs: { 'fx-unknown': 20 }, capabilities: { tokenComponents: true },
    sessions: {
      'fx:A': { client: 'fx', sessionId: 'A', models: { 'fx-unknown': 120 } },
      'fx:B': { client: 'fx', sessionId: 'B', models: { named: 100 } }
    }
  }, { todayKey });
  const scan = graph(todayKey, [
    { ...client('fx', 'named', 230, 0, 2), sessionId: 'B', tokens: { input: 200, output: 30 } }
  ]);
  const next = captureDailyHistoryArchive(JSON.parse(JSON.stringify(saved)), scan);
  for (const day of [next.days[todayKey], next.liveDays[todayKey]]) {
    assert.equal(Object.values(day.observations).reduce((sum, row) => sum + row.tokens, 0), 350);
  }
  assert.equal(next.liveDays[todayKey].componentSummary.outputTokens, 50);
  assert.equal(next.liveDays[todayKey].componentSummary.perModel['fx-unknown'].outputTokens, 20);
  assert.equal(historyFrom(graphFromDailyHistoryArchive([], next)).daily[0].tokens, 350);
});

test('Fx promotions consume only the matching provisional session, including after a restart', () => {
  const date = '2026-07-18';
  const pending = (sessionId, input, output) => ({
    ...client('fx', 'fx-unknown', 0, 0, 0), sessionId, tokens: { input, output }
  });
  const original = captureDailyHistoryArchive({}, graph(date, [pending('A', 100, 20), pending('S', 120, 0)]));
  for (const tokens of [120, 150]) {
    const scan = graph(date, [{ ...client('fx', 'named', tokens, 1, 1), sessionId: 'S' }]);
    const single = captureDailyHistoryArchive({}, graph(date, [pending('S', 120, 0)]));
    const promoted = captureDailyHistoryArchive(single, scan);
    assert.equal(historyFrom(graphFromDailyHistoryArchive([], promoted)).daily[0].tokens, tokens);
    let saved = original;
    for (let i = 0; i < 2; i++) {
      saved = captureDailyHistoryArchive(JSON.parse(JSON.stringify(saved)), scan);
      const [day] = historyFrom(graphFromDailyHistoryArchive([], saved)).daily;
      assert.equal(day.tokens, 120 + tokens);
      assert.equal(day.perModel['fx-unknown'].tokens, 120);
      assert.equal(day.perModel['fx-unknown'].outputTokens, 20);
    }
  }
});

test('Fx promotion adds only the increase from a session with earlier named calls', () => {
  const date = '2026-07-18';
  const named = (sessionId, tokens) => ({ ...client('fx', 'named', tokens, tokens / 100, 1), sessionId });
  const provisional = { ...client('fx', 'fx-unknown', 120, 0, 0), sessionId: 'A' };
  let saved = {};
  for (const [rows, total] of [
    [[named('A', 50), named('B', 300)], 350],
    [[named('A', 50), named('B', 300), provisional], 470],
    [[named('A', 170)], 470],
    [[named('A', 200)], 500],
    [[named('B', 300)], 500],
    [[named('A', 200), named('B', 300)], 500]
  ]) {
    saved = captureDailyHistoryArchive(JSON.parse(JSON.stringify(saved)), graph(date, rows));
    const [day] = historyFrom(graphFromDailyHistoryArchive([], saved)).daily;
    assert.equal(day.tokens, total);
    assert.equal(day.cost, rows.includes(provisional) ? 3.5 : total / 100);
  }
});

function fxRow(sessionId, modelId, tokens, output = 0) {
  const named = modelId !== 'fx-unknown';
  return {
    ...client('fx', modelId, tokens, named ? tokens / 100 : 0, Number(named)),
    sessionId, tokens: { input: tokens - output, output }
  };
}

function rescanFx(saved, rows, options = {}) {
  return captureDailyHistoryArchive(JSON.parse(JSON.stringify(saved)), graph('2026-07-18', rows), options);
}

test('Fx retires a pre-4.29 snapshot when the first session scan was provisional', () => {
  const date = '2026-07-18';
  const old = captureDailyHistoryArchive({}, graph(date, [
    client('fx', 'fx-unknown', 2120, 0, 1, { providerId: 'unknown' })
  ]));
  const live = captureLiveDailyHistory(old, {
    totalTokens: 2120, clients: { fx: 2120 }, clientModels: { fx: { 'fx-unknown': 2120 } }
  }, { todayKey: date });
  const pending = rescanFx(live, [fxRow('A', 'fx-unknown', 120)]);
  for (const day of [pending.days[date], pending.liveDays[date]]) {
    assert.equal(day.fxLegacy[0].tokens, 2120);
    assert.equal(day.fxSessions.A[0].tokens, 120);
  }
  for (const [id, named, expected] of [['A', 120, 120], ['B', 230, 350]]) {
    const saved = rescanFx(pending, [fxRow(id, 'named', named)]);
    for (const day of [saved.days[date], saved.liveDays[date]]) {
      assert.equal(Object.values(day.observations).reduce((sum, row) => sum + row.tokens, 0), expected);
      assert.equal(day.fxLegacy, undefined);
    }
  }
});

test('Fx retains the unknown legacy floor across repeated identical named scans', () => {
  const date = '2026-07-18';
  const legacy = captureDailyHistoryArchive({}, graph(date, [
    client('fx', 'fx-unknown', 120, 0, 1, { providerId: 'unknown' }),
    client('fx', 'named', 100, 1, 1)
  ]));
  const saved = captureLiveDailyHistory(legacy, {
    totalTokens: 220, costUsd: 1, clients: { fx: 220 }, clientCosts: { fx: 1 },
    clientModels: { fx: { 'fx-unknown': 120, named: 100 } },
    models: { 'fx-unknown': 120, named: 100 }
  }, { todayKey: date });

  const first = rescanFx(saved, [fxRow('B', 'named', 100)]);
  for (const day of [first.days[date], first.liveDays[date]]) {
    assert.equal(Object.values(day.observations).reduce((sum, row) => sum + row.tokens, 0), 220);
  }

  const second = rescanFx(first, [fxRow('B', 'named', 100)]);
  for (const day of [second.days[date], second.liveDays[date]]) {
    assert.equal(Object.values(day.observations).reduce((sum, row) => sum + row.tokens, 0), 220);
  }
});

function promotedFxDay() {
  const initial = rescanFx({}, [fxRow('A', 'fx-unknown', 120), fxRow('B', 'named', 300, 30)]);
  const saved = captureLiveDailyHistory(initial, {
    totalTokens: 420, clients: { fx: 420 }, clientModels: { fx: { 'fx-unknown': 120, named: 300 } },
    models: { 'fx-unknown': 120, named: 300 }, outputTokens: 30, clientOutputs: { fx: 30 },
    modelOutputs: { named: 30 }, capabilities: { tokenComponents: true }
  }, { todayKey: '2026-07-18' });
  return rescanFx(saved, [fxRow('A', 'named', 120, 12)]);
}

test('Fx keeps C’s baseline while A is retained outside the current scan', () => {
  let saved = rescanFx(promotedFxDay(), [
    fxRow('B', 'named', 300, 30), fxRow('C', 'named', 50, 5), fxRow('C', 'fx-unknown', 80, 8)
  ]);
  assert.equal(historyFrom(graphFromDailyHistoryArchive([], saved)).daily[0].tokens, 550);
  for (let i = 0; i < 2; i++) {
    saved = rescanFx(saved, [fxRow('C', 'named', 130, 13)]);
    const [row] = Object.values(saved.days['2026-07-18'].observations);
    assert.equal(row.tokens, 550);
    assert.equal(row.outputTokens, 55);
    assert.equal(row.messages, 3);
    assert.equal(row.cost, 5.5);
    const live = saved.liveDays['2026-07-18'];
    assert.deepEqual(live.observations, saved.days['2026-07-18'].observations);
    assert.equal(live.componentSummary.outputTokens, 55);
    assert.equal(live.componentSummary.perClient.fx.outputTokens, 55);
    assert.equal(live.componentSummary.perModel.named.outputTokens, 55);
  }
});

test('Fx promotion replaces the earlier named call and retains the other session’s counters', () => {
  for (const other of ['x', 'y']) {
    let saved = rescanFx({}, [fxRow('A', 'x', 50), fxRow('A', 'fx-unknown', 120), fxRow('B', other, 300)]);
    for (let i = 0; i < 2; i++) {
      saved = rescanFx(saved, [fxRow('A', 'x', 170)]);
      const rows = Object.values(saved.days['2026-07-18'].observations);
      const x = rows.find(row => row.modelId === 'x');
      assert.deepEqual([x.tokens, x.cost, x.messages], other === 'x' ? [470, 4.7, 2] : [170, 1.7, 1]);
      assert.equal(historyFrom(graphFromDailyHistoryArchive([], saved)).daily[0].tokens, 470);
    }
  }
});

test('Fx rollover retains missing A across a larger graph-only update and later B scan', () => {
  const options = { todayKey: '2026-07-19' };
  const interim = rescanFx(promotedFxDay(), [client('fx', 'named', 430, 4.3, 1)], options);
  assert.equal(Object.values(interim.days['2026-07-18'].observations)[0].tokens, 430);
  for (const day of [interim.days['2026-07-18'], interim.liveDays['2026-07-18']]) {
    assert.deepEqual(Object.keys(day.fxSessions).sort(), ['A', 'B']);
  }
  const saved = rescanFx(interim, [fxRow('B', 'named', 430, 43)], options);
  const [row] = Object.values(saved.days['2026-07-18'].observations);
  assert.deepEqual([row.tokens, row.outputTokens, row.messages], [550, 55, 2]);
  assert.equal(saved.liveDays['2026-07-18'].componentSummary.outputTokens, 55);
});

test('Fx replaces every model of a returning session and keeps session IDs local', () => {
  const before = rescanFx({}, [
    fxRow('private-session-A', 'first', 50), fxRow('private-session-A', 'second', 20),
    fxRow('private-session-B', 'second', 80, 8)
  ]);
  const after = rescanFx(before, [fxRow('private-session-A', 'first', 30, 3)]);
  const projected = graphFromDailyHistoryArchive([], after);
  const [day] = historyFrom(projected).daily;
  assert.deepEqual([day.tokens, day.perModel.first.tokens, day.perModel.second.tokens], [110, 30, 80]);
  assert.equal(day.outputTokens, 11);
  assert.doesNotMatch(JSON.stringify(projected), /private-session|fxSessions|fxLegacy/);
  assert.doesNotMatch(JSON.stringify(historyFrom(projected)), /private-session|fxSessions|fxLegacy/);
});

test('a stale Fx period cannot attribute another session’s graph usage', () => {
  const date = '2026-07-18';
  const original = captureDailyHistoryArchive({}, graph(date, [
    { ...client('fx', 'fx-unknown', 120, 0, 0), sessionId: 'A' }
  ]));
  const next = captureDailyHistoryArchive(original, graph(date, [client('fx', 'named', 150, 0, 1)]), {
    dailyScanPeriods: { [date]: {
      sessions: { 'fx:A': { client: 'fx', sessionId: 'A', models: { different: 150 } } },
      clientModels: { fx: { different: 150 } }
    } }
  });
  assert.equal(historyFrom(graphFromDailyHistoryArchive([], next)).daily[0].tokens, 270);
});

test('Fx growth without session evidence cannot erase a missing log from the archive or live overlay', () => {
  const date = '2026-07-18';
  const original = captureDailyHistoryArchive({}, graph(date, [
    client('fx', 'fx-unknown', 120, 0, 0), client('fx', 'named', 100, 0, 1)
  ]));
  let saved = captureLiveDailyHistory(original, {
    totalTokens: 220, clients: { fx: 220 }, clientModels: { fx: { 'fx-unknown': 120, named: 100 } }
  }, { todayKey: date });
  for (const named of [110, 110, 230]) {
    saved = captureDailyHistoryArchive(saved, graph(date, [client('fx', 'named', named, 0, 2)]));
    for (const day of [saved.days[date], saved.liveDays[date]]) {
      const rows = Object.values(day.observations);
      assert.equal(rows.find(row => row.modelId === 'named').tokens, named);
      assert.equal(rows.find(row => row.modelId === 'fx-unknown')?.tokens, 120);
    }
    assert.equal(historyFrom(graphFromDailyHistoryArchive([], saved)).daily[0].tokens, named + 120);
  }
});

test('a smaller Fx scan cannot claim unrelated provisional usage', () => {
  const date = '2026-07-18';
  const old = captureDailyHistoryArchive({}, graph(date, [
    client('fx', 'model', 300, 3, 2), client('fx', 'fx-unknown', 20, 0, 0)
  ]));
  const next = captureDailyHistoryArchive(old, graph(date, [client('fx', 'model', 100, 1, 1)]));
  assert.equal(historyFrom(graphFromDailyHistoryArchive([], next)).daily[0].tokens, 320);
});

test('Fx keeps the unclaimed remainder on its own day and leaves a legacy snapshot intact', () => {
  const todayKey = '2026-07-18';
  const options = { todayKey, timeZone: 'UTC' };
  const session = (model, tokens, messages) => ({
    ...client('fx', model, tokens, 0, messages, { providerId: 'unknown' }), sessionId: 'S'
  });
  const before = captureDailyHistoryArchive({}, graph(todayKey, [session('fx-unknown', 120, 0)]), options);
  const after = captureDailyHistoryArchive(before, [
    graph('2026-07-17', [session('fx-unknown', 20, 0)]),
    graph(todayKey, [session('resolved', 90, 1), session('fx-unknown', 10, 0)])
  ], options);
  const days = historyFrom(graphFromDailyHistoryArchive([], after, options)).daily;
  assert.deepEqual(days.map(day => [day.date, day.tokens]), [['2026-07-17', 20], [todayKey, 100]]);
  assert.equal(days[1].perModel['fx-unknown'].tokens, 10);

  const snapshot = captureDailyHistoryArchive({}, graph(todayKey, [
    client('fx', 'fx-unknown', 25, 1, 1, { providerId: 'zai' })
  ]), options);
  const live = captureLiveDailyHistory(snapshot, {
    totalTokens: 25, clients: { fx: 25 }, clientModels: { fx: { 'fx-unknown': 25 } }
  }, options);
  const both = captureDailyHistoryArchive(live, graph(todayKey, [client('fx', 'resolved', 90, 1, 1)]), options);
  assert.equal(Object.keys(both.calendars.UTC.liveDays[todayKey].observations).length, 2);
  assert.equal(historyFrom(graphFromDailyHistoryArchive([], both, options)).daily[0].tokens, 115);
});
