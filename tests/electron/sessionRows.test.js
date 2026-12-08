'use strict';
// Presentation doubles delegate child commits; native fixtures exercise reconciliation.
const rendererDom = { clear: node => node.replaceChildren(), reconcileChildren: (node, nodes) => node.replaceChildren(...nodes), placeChildren: (node, nodes) => node.replaceChildren(...nodes) };

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  applyBreakdownRowSemantics,
  archivedSessionCount,
  groupBackgroundReviewRows,
  groupSessionRows,
  handleBreakdownRowKeydown,
  sessionBreakdownIncomplete,
  sessionToolSubtotal,
  sessionIdLabel,
  sessionDetailIdLabel,
  sessionListRows,
  sessionListSnapshot,
  sessionModelTooltipEntries,
  sessionRowsForPeriod
} = require('../../src/electron/renderer/sessionRows');

test('a subagent group carries one entry label across its members', () => {
  // With a T3 root and a Codex CLI child the entry filter keeps the whole
  // group, so the rebuilt group row must name the entry like its members do;
  // members spanning several entries get the neutral mixed label.
  const base = { kind: 'session', backgroundReview: false, grokBot: false, archived: false,
    activityTime: '', activity: '', sortTime: 1000, value: 10, cost: 0.1, modelTokens: { m: 10 } };
  const t3Root = { ...base, key: 'session:t3-root', client: 'codex', clientLabel: 'Codex',
    t3ThreadId: 'thread-1', sessionEntry: 'codex-cli', entryLabel: 'Codex CLI', titled: false, name: 'Root' };
  const cliChild = { ...base, key: 'session:cli-child', client: 'codex', clientLabel: 'Codex',
    nativeSessionId: 'child-1', parentKey: 'session:t3-root', sessionEntry: 'codex-cli',
    entryLabel: 'Codex CLI', titled: false, name: 'Child' };
  const secondChild = { ...cliChild, key: 'session:cli-child-2', nativeSessionId: 'child-2',
    sessionEntry: 'codex-cli', entryLabel: 'Codex CLI' };
  // Mirror the production wiring: the group builder reads the labels from
  // the same subagents options object app.js passes.
  const build = rows => groupSessionRows(rows, {
    subagents: {
      countLabel: n => n + ' subagents',
      entryLabels: { 't3': 'T3', 'codex-cli': 'Codex CLI', mixed: 'Mixed entries', unknown: 'Unknown' }
    }
  }).find(row => row.kind === 'summary' && String(row.key).startsWith('session-group:'));

  const singleEntry = build([t3Root, cliChild]);
  assert.equal(singleEntry.sessionEntry, 'codex-cli',
    'the group row keeps the only entry its members hold');
  assert.equal(singleEntry.entryLabel, 'Codex CLI');

  // A T3-owned root with CLI children spans several entries; the neutral
  // mixed label keeps the group reachable without singling one entry out.
  const mixedT3Root = { ...t3Root, sessionEntry: 't3', entryLabel: 'T3' };
  const mixed = build([mixedT3Root, cliChild, secondChild]);
  assert.equal(mixed.sessionEntry, '',
    'a mixed group filters like the unattributed remainder');
  assert.equal(mixed.entryLabel, 'Mixed entries');
  // The production options build the label map with the mixed key present;
  // a map without it must not silently drop the explanation.
  const productionOptions = rows2 => groupSessionRows(rows2, {
    subagents: {
      countLabel: n => n + ' subagents',
      entryLabels: {
        t3: 'T3', 'codex-cli': 'Codex CLI', 'antigravity-cli': 'Antigravity CLI',
        mixed: 'Mixed entries', unknown: 'Unknown'
      }
    }
  }).find(row => row.kind === 'summary' && String(row.key).startsWith('session-group:'));
  assert.equal(productionOptions([mixedT3Root, cliChild, secondChild]).entryLabel, 'Mixed entries',
    'the production-shaped options include the mixed key');

  // The production wiring itself: sessionPresentationOptions() must supply
  // the same map while an entry filter is active, or the group row renders
  // no explanation again. Drive the extracted app.js source the way
  // recentSessionGroups.test.js does, so omitting mixed in app.js fails here.
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const source = [
    app.slice(app.indexOf('function entryFilterLabels()'), app.indexOf('function sessionEntryLabels()')),
    app.slice(app.indexOf('function sessionEntryLabels()'), app.indexOf('// The entry values a row and its folded group members carry')),
    app.slice(app.indexOf('function sessionPresentationOptions()'), app.indexOf('function rawSessionRowsForPeriod('))
  ].join(String.fromCharCode(10));
  const { CLIENT_LABELS } = require('../../src/shared/clientCatalog');
  const { clientColors } = require('../../src/electron/renderer/usageCharts');
  const { translate: localize } = require('../../src/electron/renderer/i18n');
  const buildFromApp = state => Function('clientLabels', 'clientColors', 'modelColor', 'stableColor', 'fallbackModelColors', 't',
    'state', 'formatCompact', 'effectiveCompactTokenUnits', 'currentLocale', 'formatDetailTokens', 'detailTokenDisplaySignature',
    `${source}; return sessionPresentationOptions();`)(  
    CLIENT_LABELS, clientColors, () => '', () => '', [], (key, params) => localize('zh-TW', key, params),
    state, value => value, () => '', () => 'zh-TW', String, () => '0:0:western:zh-TW'
  );
  const active = buildFromApp({ breakdown: 'session', sessionEntryFilter: 't3', stats: {}, settings: {} });
  assert.equal(active.entryLabels.mixed, '混合入口',
    'the production wiring supplies the mixed key while a filter is active');
  assert.equal(active.entryLabels.unknown, '未知');
  const inactive = buildFromApp({ breakdown: 'session', sessionEntryFilter: '', stats: {}, settings: {} });
  assert.equal(inactive.entryLabels, undefined,
    'an unfiltered list keeps rendering exactly as before');
  assert.equal(inactive.subagents.entryLabels, undefined,
    'the unfiltered subagent options carry no entry labels either');
  assert.equal(inactive.backgroundReviews.entryLabels, undefined,
    'the unfiltered background-review options carry no entry labels either');
  assert.equal(inactive.grokBot.entryLabels, undefined,
    'the unfiltered Grok Bot options carry no entry labels either');

  // End to end: the production options object itself must drive the group,
  // or a dropped subagents.entryLabels would pass this test again.
  const mixedFromProduction = groupSessionRows([mixedT3Root, cliChild, secondChild], active)
    .find(row => row.kind === 'summary' && String(row.key).startsWith('session-group:'));
  assert.equal(mixedFromProduction.entryLabel, '混合入口',
    'the production options render the mixed label on the group row');
  assert.equal(mixedFromProduction.sessionEntry, '',
    'the production-driven group filters like the unattributed remainder');

  // The background-review summary reads the same map through its own
  // options object; the production wiring must supply it there too.
  const reviewRow = { ...base, key: 'session:review-1', client: 'codex', clientLabel: 'Codex',
    sessionEntry: 't3', backgroundReview: true, titled: false, name: 'Review' };
  const reviewRow2 = { ...reviewRow, key: 'session:review-2', sessionEntry: 'codex-cli' };
  const reviewOptions = buildFromApp({ breakdown: 'session', sessionEntryFilter: 't3', stats: {}, settings: {} });
  const reviewGroup = groupSessionRows([reviewRow, reviewRow2], reviewOptions)
    .find(row => row.kind === 'summary' && String(row.key).startsWith('session-group:'));
  assert.match(reviewGroup.subtitle, /混合入口/,
    'the production wiring supplies the mixed label to background-review groups');

  // The Grok Bot summary reads the same map through its own options
  // object; the production wiring must supply it there too, or an
  // unattributed bot group kept by the Unknown filter renders no
  // explanation.
  const botRow = { ...base, key: 'session:bot-1', client: 'cursor', clientLabel: 'Cursor',
    grokBot: true, titled: false, name: 'Grok chat' };
  const botOptions = buildFromApp({ breakdown: 'session', sessionEntryFilter: 'unknown', stats: {}, settings: {} });
  const botGroup = groupSessionRows([botRow], botOptions).find(row => row.kind === 'summary');
  assert.match(botGroup.subtitle, /未知/,
    'the production wiring supplies the unknown label to Grok Bot groups');
});
test('selected tool subtotal fills missing metrics from its session group members', () => {
  const rows = [{
    kind: 'summary', client: 'codex', value: 1500, cost: 0.3,
    groupRows: [
      { kind: 'session', client: 'codex', value: 500, cost: 0.1, unpricedTokens: 25 },
      { kind: 'session', client: 'claude', value: 1000, cost: 0.2 }
    ]
  }];
  const period = { clients: { codex: 600 }, clientCosts: { claude: 0.2 } };
  assert.deepEqual(sessionToolSubtotal(period, rows, 'codex', false), { tokens: 600, cost: 0.1, unpriced: 25 });
  assert.deepEqual(sessionToolSubtotal({}, rows, 'codex', false), { tokens: 500, cost: 0.1, unpriced: 25 });
  assert.deepEqual(sessionToolSubtotal(period, rows, 'codex', true), { tokens: 600, cost: null, unpriced: null });
  const complete = { ...period, clientCosts: { codex: 0 }, clientUnpricedTokens: { codex: 0 } };
  assert.deepEqual(sessionToolSubtotal(complete, rows, 'codex', false), { tokens: 600, cost: 0, unpriced: 0 });
});

test('native placeholder rows cannot fill missing selected-tool totals', () => {
  const rows = [
    { kind: 'session', client: 'codex', value: 500, cost: 0.1 },
    { kind: 'session', client: 'codex', value: 0, cost: 0, tokenDataUnavailable: true }
  ];
  assert.deepEqual(sessionToolSubtotal({}, rows, 'codex', false), { tokens: null, cost: null, unpriced: null });
  const period = { clients: { codex: 800 }, costUsd: 0 };
  assert.deepEqual(sessionToolSubtotal(period, rows, 'codex', false), { tokens: 800, cost: 0, unpriced: null });
});

test('Reasonix period subtotal does not use local sidecar telemetry for missing metrics', () => {
  const period = { clients: { reasonix: 800 }, costUsd: 0 };
  const rows = [{ kind: 'session', client: 'reasonix', value: 500, cost: 0.2, unpricedTokens: 25 }];
  assert.deepEqual(sessionToolSubtotal(period, rows, 'reasonix', false), { tokens: 800, cost: 0, unpriced: null });
  const offset = { ...period, clientCosts: { codex: 0.2 } };
  assert.deepEqual(sessionToolSubtotal(offset, rows, 'reasonix', false), { tokens: 800, cost: null, unpriced: null });
});

test('session groups can rank by tokens with recent activity breaking ties', () => {
  const rows = [
    { key: 'small', name: 'Small', value: 100, sortTime: 30 },
    { key: 'older', name: 'Older', value: 500, sortTime: 10 },
    { key: 'newer', name: 'Newer', value: 500, sortTime: 20 }
  ];
  assert.deepEqual(groupSessionRows(rows).map(row => row.key), ['small', 'newer', 'older']);
  assert.deepEqual(groupSessionRows(rows, { sortBy: 'tokens' }).map(row => row.key), ['newer', 'older', 'small']);
});

test('reuses unchanged row labels across snapshots while the activity state and labels stay current', () => {
  const rowLabelCache = {};
  const lastUsedAt = '2026-10-10T00:00:00Z';
  const session = { client: 'codex', sessionId: 'model-mix', totalTokens: 100,
    latestModel: 'gpt-5', models: { 'gpt-5': 60, 'gpt-5-mini': 40 }, lastUsedAt };
  const rows = (source, now, latestModelLabel = 'Latest') => sessionRowsForPeriod({
    sessions: { 'codex:model-mix': structuredClone(source) }
  }, { rowLabelCache, now: new Date(now), latestModelLabel });
  const [first] = rows(session, lastUsedAt);
  const [later] = rows(session, '2026-10-10T00:11:00Z');

  assert.equal(first.activityState, 'running');
  assert.equal(later.activityState, 'idle');
  assert.equal(first.modelTooltipEntries, later.modelTooltipEntries);
  const [translated] = rows(session, lastUsedAt, 'Last used');
  assert.deepEqual(translated.modelTooltipEntries[0], { full: 'Last used: gpt-5' });
  const usage = { ...session, totalTokens: 140 };
  const [updated] = rows(usage, lastUsedAt, 'Last used');
  assert.deepEqual(updated.modelTooltipEntries.at(-1), ['Unclassified', '40', '29%']);
  const [attributed] = rows({ ...usage, models: { ...session.models, 'gpt-5': 100 } }, lastUsedAt, 'Last used');
  assert.deepEqual(attributed.modelTooltipEntries.slice(1), [
    ['gpt-5', '100', '71%'],
    ['gpt-5-mini', '40', '29%']
  ]);
  sessionRowsForPeriod({}, { rowLabelCache });
  assert.equal(rowLabelCache.entries.size, 0);
});

test('archived usage joins only matching active native state while retaining its token and cost values', () => {
  const now = new Date('2026-10-10T00:00:00Z');
  const key = 'claude:resumed';
  const accounting = { client: 'claude', sessionId: 'resumed', totalTokens: 100, costUsd: 1,
    archived: true, turnEnded: true, lastUsedAt: '2026-10-09T00:00:00Z' };
  const native = { client: 'claude', sessionId: 'resumed', native: true, totalTokens: 0, costUsd: 0,
    liveActivity: { state: 'waiting', observedAt: now.toISOString() } };
  for (const [candidate, state] of [[native, 'waiting'], [{ ...native, client: 'codex' }, 'idle'],
    [{ ...native, sessionId: 'another' }, 'idle'],
    [{ ...native, liveActivity: { state: 'idle', observedAt: now.toISOString() } }, 'idle']]) {
    const [row, ...others] = sessionRowsForPeriod({ sessions: { [key]: accounting } }, {
      now, nativeSessions: { [key]: candidate }
    });
    assert.equal(row.activityState, state); assert.equal(others.length, 0);
    assert.equal(row.value, 100); assert.equal(row.cost, 1);
    assert.equal(accounting.archived, true); assert.equal(accounting.liveActivity, undefined);
  }
});

const clientLabels = { claude: 'Claude Code', codex: 'Codex' };
const clientColors = { claude: '#cc7c5e', codex: '#49a3b0', default: '#6ab4f0' };

test('session rows prefer the title, then the project name, and refresh cached project labels', () => {
  const rowLabelCache = {};
  const session = { client: 'antigravity', sessionId: 'conversation', totalTokens: 100, messageCount: 2,
    models: { 'gemini-pro': 60, 'gemini-flash': 40 } };
  const row = (metadata) => sessionListRows(sessionRowsForPeriod({
    sessions: { 'antigravity:conversation': { ...session, ...metadata } }
  }, { rowLabelCache, clientLabels: { antigravity: 'Antigravity' } }))[0];

  assert.equal(row({ title: 'Add session titles', projectLabel: 'Token Monitor' }).name, 'Add session titles');
  const fallback = row({ title: ' ', projectLabel: 'Token Monitor' });
  assert.equal(fallback.name, 'Token Monitor');
  assert.equal(fallback.subtitle, 'Antigravity · 2 models');
  assert.equal(fallback.activity, '2 calls');
  assert.equal(fallback.sessionDetailHeading, 'Antigravity · 2 models');
  assert.equal(row({ title: ' ', projectLabel: 'Renamed project' }).name, 'Renamed project');
  assert.equal(row({ title: ' ' }).name, 'Antigravity · 2 models');
});

test('project names leave the subagent summary and member headings alone', () => {
  const parent = { client: 'codex', sessionId: 'parent', projectLabel: 'Token Monitor', totalTokens: 100,
    models: { 'gpt-5': 100 } };
  const child = { ...parent, sessionId: 'child', parentSessionId: 'parent' };
  const [summary] = sessionListRows(sessionRowsForPeriod({
    sessions: { 'codex:parent': parent, 'codex:child': child }
  }, { clientLabels }));
  assert.equal(summary.name, 'Codex · gpt-5');
  assert.deepEqual(summary.groupRows.map(row => row.name), ['Codex · gpt-5', 'Codex · gpt-5']);
});

function localIso(year, month, day, hour, minute) {
  return new Date(year, month - 1, day, hour, minute).toISOString();
}

test('session rows sort by latest activity and keep subtitles compact', () => {
  const rows = sessionRowsForPeriod({
    sessions: {
      'codex:old': {
        client: 'codex',
        sessionId: 'rollout-2026-05-30T09-47-36-019e76fc-aaaa-bbbb-cccc-111111111111',
        totalTokens: 20548311,
        costUsd: 17.59,
        models: { 'gpt-5.5': 20548311 },
        messageCount: 160,
        lastUsedAt: localIso(2026, 5, 30, 11, 34)
      },
      'claude:newer': {
        client: 'claude',
        sessionId: '214c24d5-aaaa-bbbb-cccc-f87e',
        totalTokens: 21637,
        costUsd: 0.0812,
        models: { 'claude-opus-4-8': 21637 },
        messageCount: 1,
        lastUsedAt: localIso(2026, 5, 30, 12, 7)
      },
      'codex:newest': {
        client: 'codex',
        sessionId: 'rollout-2026-05-30T11-44-50-019e76fc-dddd-eeee-ffff-222222222222',
        totalTokens: 24870232,
        costUsd: 21.91,
        models: { 'gpt-5.5': 24870232 },
        messageCount: 184,
        lastUsedAt: localIso(2026, 5, 30, 12, 25)
      }
    }
  }, {
    clientLabels,
    clientColors,
    now: new Date(2026, 4, 30, 12, 30)
  });

  assert.deepEqual(rows.map((row) => row.key), [
    'session:codex:newest',
    'session:claude:newer',
    'session:codex:old'
  ]);
  assert.equal(rows[0].name, 'Codex · gpt-5.5');
  assert.equal(rows[0].subtitle, '12:25 · 184 calls');
  assert.equal(rows[0].detail, '019e76fc-dddd-eeee-ffff-222222222222');
  assert.equal(rows[0].kind, 'session');
  assert.equal(rows[1].subtitle, '12:07 · 1 call');
  assert.equal(rows[1].detail, '214c24d5-aaaa-bbbb-cccc-f87e');
});

test('session rows fall back to month and day for older activity', () => {
  const rows = sessionRowsForPeriod({
    sessions: {
      'claude:older': {
        client: 'claude',
        sessionId: '214c24d5-aaaa-bbbb-cccc-f87e',
        totalTokens: 21637,
        models: { 'claude-opus-4-8': 21637 },
        lastUsedAt: localIso(2026, 5, 29, 23, 8)
      }
    }
  }, {
    clientLabels,
    clientColors,
    now: new Date(2026, 4, 30, 12, 30)
  });

  assert.equal(rows[0].subtitle, '05/29 23:08');
  assert.equal(rows[0].detail, '214c24d5-aaaa-bbbb-cccc-f87e');
});

test('session rows group client and model apart from activity metadata', () => {
  const [row] = sessionRowsForPeriod({ sessions: {
    'codex:titled': {
      client: 'codex',
      sessionId: 'titled',
      title: '修復 session detail',
      totalTokens: 120,
      models: { 'gpt-5.6-sol': 120 },
      messageCount: 4,
      lastUsedAt: localIso(2026, 5, 30, 12, 7)
    }
  } }, {
    clientLabels,
    clientColors,
    now: new Date(2026, 4, 30, 12, 30)
  });

  assert.equal(row.name, '修復 session detail');
  assert.equal(row.subtitle, 'Codex · gpt-5.6-sol');
  assert.equal(row.activity, '12:07 · 4 calls');
  assert.equal(row.detail, 'titled');
});

test('session activity ends with the share of input served from cache', () => {
  const now = new Date(2026, 4, 30, 12, 30);
  const session = (id, fields) => ({
    client: 'codex',
    sessionId: id,
    title: id,
    totalTokens: 1_000,
    models: { 'gpt-5.6-sol': 1_000 },
    messageCount: 4,
    lastUsedAt: localIso(2026, 5, 30, 12, 7),
    ...fields
  });
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:warm': session('warm', { inputTokens: 40, cacheReadTokens: 940, cacheWriteTokens: 20, outputTokens: 50 }),
    'codex:sliver': session('sliver', { inputTokens: 995, cacheReadTokens: 5, outputTokens: 50 }),
    // Writes with no reads is a real cold start, so it reads 0%.
    'codex:cold': session('cold', { inputTokens: 500, cacheWriteTokens: 500, outputTokens: 50 }),
    // No cache traffic at all says nothing about caching: no reading.
    'codex:unreported': session('unreported', { inputTokens: 950, outputTokens: 50 })
  } }, {
    clientLabels,
    clientColors,
    now
  });
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));

  assert.equal(byName.warm.activity, '12:07 · 4 calls · 94%');
  assert.equal(byName.sliver.activity, '12:07 · 4 calls · <1%');
  assert.equal(byName.cold.activity, '12:07 · 4 calls · 0%');
  assert.equal(byName.unreported.activity, '12:07 · 4 calls');
});

test('session activity ends with the session own generation speed after its cache hit', () => {
  const now = new Date(2026, 4, 30, 12, 30);
  const base = {
    client: 'codex',
    totalTokens: 1_000,
    models: { 'gpt-5.6-sol': 1_000 },
    messageCount: 4,
    lastUsedAt: localIso(2026, 5, 30, 12, 7),
    inputTokens: 40,
    cacheReadTokens: 940,
    cacheWriteTokens: 20,
    outputTokens: 50
  };
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:timed': { ...base, sessionId: 'timed', title: 'timed', outputTokens: 1_850, timedOutputTokens: 1_850, timedDurationMs: 20_000 },
    // The client reported no durations: no reading rather than "0 tok/s".
    'codex:untimed': { ...base, sessionId: 'untimed', title: 'untimed' },
    // Untitled rows carry the same line as their subtitle.
    'codex:untitled': { ...base, sessionId: 'untitled', outputTokens: 1_200, timedOutputTokens: 1_200, timedDurationMs: 1_000 }
  } }, { clientLabels, clientColors, now });
  const byId = Object.fromEntries(rows.map((row) => [row.detail, row]));

  // Cache before speed: in a window too narrow for the line, the fade eats the
  // `tok/s` unit rather than the percentage's digits.
  assert.equal(byId.timed.activity, '12:07 · 4 calls · 94% · 93 tok/s');
  assert.equal(byId.untimed.activity, '12:07 · 4 calls · 94%');
  assert.equal(byId.untitled.subtitle, '12:07 · 4 calls · 94% · 1,200 tok/s');
});

test('session rows bound malformed generation speeds even without wire normalization', () => {
  for (const [outputTokens, timedOutputTokens, timedDurationMs, expected] of [
    [10, 1_000_000, 1000, '10 tok/s'],
    [10, 6, 1000, '6 tok/s'],
    [undefined, 1_000_000, 1000, ''],
    [10, -1, 1000, ''],
    [10, 10, 0, '']
  ]) {
    const [row] = sessionRowsForPeriod({ sessions: {
      'codex:malformed': { client: 'codex', sessionId: 'malformed', totalTokens: 100, outputTokens, timedOutputTokens, timedDurationMs }
    } });
    assert.equal(row.subtitle, expected);
  }
});

test('multi-model sessions expose every model with its tokens and share of the session', () => {
  const session = {
    totalTokens: 100,
    models: { 'gpt-5.6-sol': 70, 'claude-opus-5': 20 }
  };
  assert.deepEqual(sessionModelTooltipEntries(session), [
    ['gpt-5.6-sol', '70', '70%'],
    ['claude-opus-5', '20', '20%'],
    ['Unclassified', '10', '10%']
  ]);
  assert.deepEqual(sessionModelTooltipEntries(session, { unattributedLabel: '未分類' }).at(-1), [
    '未分類', '10', '10%'
  ]);
  // The rows follow the heaviest model first, not the models map's order,
  // with the tokens no model claimed trailing them.
  assert.deepEqual(
    sessionModelTooltipEntries({ totalTokens: 100, models: { 'claude-opus-5': 20, 'gpt-5.6-sol': 70 } })
      .map(([model]) => model),
    ['gpt-5.6-sol', 'claude-opus-5', 'Unclassified']
  );
});

test('model tooltip shares read the session total and floor at a real sliver', () => {
  // Models can out-sum the recorded total (overlapping reads); the share is
  // then of the attributed tokens rather than over 100% each.
  assert.deepEqual(sessionModelTooltipEntries({ totalTokens: 30, models: { a: 30, b: 10 } }), [
    ['a', '30', '75%'],
    ['b', '10', '25%']
  ]);
  assert.deepEqual(sessionModelTooltipEntries({ totalTokens: 1000, models: { a: 999, b: 1 } }), [
    ['a', '999', '100%'],
    ['b', '1', '<1%']
  ]);
  // Fewer than two models never abbreviates to "N models", so there is no
  // tooltip behind a label that names the model already.
  assert.deepEqual(sessionModelTooltipEntries({ totalTokens: 10, models: { a: 10 } }), []);
  assert.deepEqual(sessionModelTooltipEntries({ totalTokens: 10, models: { a: 10, b: 0 } }), []);
  assert.deepEqual(sessionModelTooltipEntries(null), []);
});

test('session rows carry the model tooltip entries behind the "N models" label', () => {
  const [row] = sessionRowsForPeriod({ sessions: {
    'codex:mixed': {
      client: 'codex',
      sessionId: 'mixed',
      title: 'Mixed run',
      totalTokens: 100,
      models: { 'gpt-5.6-sol': 60, 'gpt-5.6': 40 },
      lastUsedAt: localIso(2026, 5, 30, 12, 7)
    }
  } }, {
    clientLabels,
    clientColors,
    now: new Date(2026, 4, 30, 12, 30),
    unattributedLabel: 'Unclassified'
  });
  assert.equal(row.modelLabel, '2 models');
  assert.equal(row.subtitle, 'Codex · 2 models');
  assert.deepEqual(row.modelTooltipEntries, [
    ['gpt-5.6-sol', '60', '60%'],
    ['gpt-5.6', '40', '40%']
  ]);
});





test('Codex merged rollout labels contain UUIDs only', () => {
  const first = '01a084ff-20ff-7563-beb4-045b31e5a47a';
  const second = '01a0876b-d178-7be2-a485-529a745ea1b0';
  assert.equal(
    sessionIdLabel(`rollout-2026-09-10T02-33-00-${first}_rollout-2026-09-10T02-40-00-${second}`),
    `${first} · ${second}`
  );
});

test('detail identities use Codex metadata without guessing a UUID position', () => {
  const first = '01a084ff-20ff-7563-beb4-045b31e5a47a';
  const second = '01a0876b-d178-7be2-a485-529a745ea1b0';
  for (const [raw, expected] of [
    [`rollout-2026-09-10T02-33-00-${first}_rollout-2026-09-10T02-40-00-${second}`, [first, second]],
    [`rollout-2026-09-10T02-33-00-${first}`, [first]],
    [first, [first]],
    ['ordinary · label', ['ordinary · label']],
    ['reasonix:ABC123', ['ABC123']],
    ['reasonix-stats:/private/stats/day.jsonl', []],
    ['reasonix:reasonix-stats:/private/stats/day.jsonl', []],
    ['2026-09-10T02-33-00', []],
    ['', []],
    [undefined, []]
  ]) {
    assert.equal(sessionIdLabel(raw), expected.join(' · '));
    assert.equal(sessionDetailIdLabel('claude', raw), expected.join(' · '));
    assert.equal(sessionDetailIdLabel('codex', raw), expected.length === 1 ? expected[0] : '');
  }
  const raw = `rollout-2026-09-10T02-33-00-${first}_${second}`;
  for (const canonicalSessionId of [first, second]) {
    assert.equal(sessionDetailIdLabel('codex', raw, { found: true, canonicalSessionId }), canonicalSessionId);
  }
  for (const detail of [undefined, { found: false, canonicalSessionId: first },
    { found: true }, { found: true, canonicalSessionId: `${first} · ${second}` }]) {
    assert.equal(sessionDetailIdLabel('codex', raw, detail), '');
  }
});

test('background review sessions collapse into one interactive aggregate row with newest-run context', () => {
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:ordinary': {
      client: 'codex', sessionId: 'ordinary', totalTokens: 100,
      models: { 'gpt-5.6-sol': 100 }, lastUsedAt: localIso(2026, 5, 30, 12, 30)
    },
    'codex:review-a': {
      client: 'codex', sessionId: 'review-a', totalTokens: 20, costUsd: 0.1,
      sessionKind: 'background-review', models: { 'codex-auto-review': 20 },
      lastUsedAt: localIso(2026, 5, 30, 12, 20)
    },
    'codex:review-b': {
      client: 'codex', sessionId: 'review-b', totalTokens: 30, costUsd: 0.2,
      sessionKind: 'background-review', models: { 'gpt-5.6-sol': 30 },
      lastUsedAt: localIso(2026, 5, 30, 12, 10)
    }
  } }, { clientLabels, clientColors, now: new Date(2026, 4, 30, 12, 30) });

  const collapsed = groupBackgroundReviewRows(rows, {
    label: 'Background reviews',
    countLabel: (count) => `Sessions: ${count}`,
    summaryLabel: ({ latestTime, latestValue }) => `${latestTime} · ${latestValue}`,
    now: new Date(2026, 4, 30, 12, 30)
  });
  assert.deepEqual(collapsed.map((row) => row.key), [
    'session:codex:ordinary',
    'session-group:codex-auto-review'
  ]);
  assert.equal(collapsed[1].value, 50);
  assert.equal(collapsed[1].kind, 'summary');
  assert.ok(Math.abs(collapsed[1].cost - 0.3) < 1e-9);
  assert.equal(collapsed[1].barValue, 50);
  assert.equal(collapsed[1].subtitle, '12:20 · 20');
  assert.equal(collapsed[1].detail, 'Sessions: 2');
  assert.equal(collapsed[1].sessionGroup, 'codex-auto-review');
  assert.deepEqual(collapsed[1].groupRows.map((row) => row.key), [
    'session:codex:review-a',
    'session:codex:review-b'
  ]);
  assert.deepEqual(collapsed[1].groupRows.map((row) => row.modelLabel), [
    'codex-auto-review',
    'gpt-5.6-sol'
  ]);
  assert.equal(Object.hasOwn(collapsed[1], 'sessionGroupExpanded'), false);
  assert.equal(Object.hasOwn(collapsed[1], 'sessionDetailAvailable'), false);
});

test('the review summary row names the entry that its members share and stays neutral across several', () => {
  const reviewRow = (sessionId, sessionEntry) => sessionRowsForPeriod({ sessions: {
    [`codex:${sessionId}`]: {
      client: 'codex', sessionId, totalTokens: 20, sessionEntry,
      sessionKind: 'background-review', lastUsedAt: localIso(2026, 5, 30, 12, 20)
    }
  } }, { clientLabels, clientColors, now: new Date(2026, 4, 30, 12, 30) });
  const group = (rows) => groupBackgroundReviewRows(rows, {
    label: 'Background reviews',
    summaryLabel: ({ latestTime }) => latestTime,
    entryLabels: { t3: 'T3 Code', 'codex-cli': 'Codex CLI', unknown: 'Unknown', mixed: 'Mixed entries' }
  })[0];

  // Every member from one entry names it.
  const allT3 = group(reviewRow('review-a', 't3'));
  assert.equal(allT3.subtitle, '05/30 12:20 · T3 Code');
  const allUnknown = group(reviewRow('review-b', ''));
  assert.equal(allUnknown.subtitle, '05/30 12:20 · Unknown');
  // Members spanning several entries get a label that does not single one out.
  const mixed = group([...reviewRow('review-a', 't3'), ...reviewRow('review-b', 'codex-cli')]);
  assert.equal(mixed.subtitle, '05/30 12:20 · Mixed entries');
  const mixedWithUnknown = group([...reviewRow('review-a', 't3'), ...reviewRow('review-b', '')]);
  assert.equal(mixedWithUnknown.subtitle, '05/30 12:20 · Mixed entries');
  // Without an active entry filter the summary renders exactly as before.
  const unfiltered = groupBackgroundReviewRows(reviewRow('review-a', 't3'), {
    label: 'Background reviews',
    summaryLabel: ({ latestTime }) => latestTime
  })[0];
  assert.equal(unfiltered.subtitle, '05/30 12:20');
});

test('subagents fold under their visible parent while reviews keep the global group', () => {
  const now = new Date(2026, 9, 11, 12, 30);
  const session = (id, tokens, minute, extra = {}) => ({ client: 'codex', sessionId: id, totalTokens: tokens,
    costUsd: tokens / 100, models: { 'gpt-5.6-sol': tokens }, lastUsedAt: localIso(2026, 10, 11, 12, minute), ...extra });
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:main': session('main', 100, 5, { title: 'Ship the feature' }),
    'codex:worker': session('worker', 40, 20, { parentSessionId: 'main', title: 'Explore the parser' }),
    'codex:nested': session('nested', 10, 25, { parentSessionId: 'worker' }),
    'codex:review': session('review', 30, 28, { parentSessionId: 'main', sessionKind: 'background-review' }),
    'codex:orphan': session('orphan', 7, 1, { parentSessionId: 'outside-period' }),
    'codex:other': session('other', 50, 10)
  } }, { clientLabels, clientColors, now, subagentLabel: 'Subagent' });
  const grouped = groupSessionRows(rows, {
    subagents: { countLabel: count => `${count} subagents` },
    backgroundReviews: { now }
  });

  assert.deepEqual(grouped.map(row => row.key), [
    'session-group:codex-auto-review',
    'session-group:subagents:codex:main',
    'session:codex:other',
    'session:codex:orphan'
  ]);
  const group = grouped[1];
  assert.equal(group.kind, 'summary');
  assert.equal(group.name, 'Ship the feature');
  assert.equal(group.sessionGroup, 'subagents:codex:main');
  assert.equal(group.subagentGroup, true);
  // Members are disjoint sessions: the group is their plain sum, reviews excluded.
  assert.equal(group.value, 150);
  assert.ok(Math.abs(group.cost - 1.5) < 1e-9);
  assert.equal(group.sortTime, Date.parse(localIso(2026, 10, 11, 12, 25)));
  assert.equal(group.groupDetail, '2 subagents');
  assert.match(group.subtitle, /^Codex .* · 2 subagents$/);
  assert.equal(group.detail, '');
  assert.deepEqual(group.groupRows.map(row => row.key),
    ['session:codex:main', 'session:codex:nested', 'session:codex:worker']);
  assert.match(group.groupRows[2].activity, /^Subagent/);
  assert.equal(group.groupRows[2].activitySummary, '12:20');
  assert.equal(group.groupRows[1].activitySummary, '12:25');
  assert.deepEqual(grouped[0].groupRows.map(row => row.key), ['session:codex:review']);
  const orphan = grouped[3];
  assert.equal(orphan.kind, 'session');
  assert.match(orphan.subtitle, /^Subagent/);
  const visible = grouped.reduce((sum, row) => sum + row.value, 0);
  assert.equal(visible, rows.reduce((sum, row) => sum + row.value, 0), 'grouping never changes the list total');
});

test('a subagent group labels and breaks down every member model, not only the parent', () => {
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:main': { client: 'codex', sessionId: 'main', totalTokens: 100, title: 'Ship it',
      models: { 'gpt-5.6-sol': 60, 'gpt-5.6-mini': 40 } },
    'codex:child': { client: 'codex', sessionId: 'child', totalTokens: 50, parentSessionId: 'main',
      models: { 'gpt-5.6-sol': 20, 'gpt-5.6-nano': 30 } },
    'codex:bare': { client: 'codex', sessionId: 'bare', totalTokens: 10, models: { 'gpt-5.6-sol': 10 } },
    'codex:bare-child': { client: 'codex', sessionId: 'bare-child', totalTokens: 5, parentSessionId: 'bare',
      models: { 'gpt-5.6-mini': 5 } }
  } }, { clientLabels, clientColors });
  const grouped = groupSessionRows(rows, { subagents: { countLabel: count => `${count} subagents`, unattributedLabel: 'Other' } });
  const titled = grouped.find(row => row.key === 'session-group:subagents:codex:main');
  assert.equal(titled.value, 150);
  assert.equal(titled.modelLabel, '3 models');
  assert.equal(titled.subtitle, 'Codex · 3 models · 1 subagents');
  assert.deepEqual(titled.modelTooltipEntries, [
    ['gpt-5.6-sol', '80', '53%'], ['gpt-5.6-mini', '40', '27%'], ['gpt-5.6-nano', '30', '20%']
  ]);
  const untitled = grouped.find(row => row.key === 'session-group:subagents:codex:bare');
  assert.equal(untitled.name, 'Codex · 2 models', 'an untitled group is named by the group models');
  assert.deepEqual(untitled.modelTooltipEntries.map(entry => entry[0]), ['gpt-5.6-sol', 'gpt-5.6-mini']);
  assert.equal(untitled.groupRows[0].modelLabel, 'gpt-5.6-sol', 'members keep their own labels');
});

test('family activity sums calls and weights cache and speed across continuations and nested cross-client children', () => {
  const now = new Date(2026, 9, 11, 12, 30);
  for (const title of ['Ship it', '']) {
    const session = (client, id, minute, extra) => ({ client, sessionId: id, totalTokens: 2_000,
      models: { model: 2_000 }, lastUsedAt: localIso(2026, 10, 11, 12, minute), ...extra });
    const period = { sessions: {
      'codex:main': session('codex', 'main', 5, { title, t3ThreadId: 'main-thread',
        messageCount: 10, inputTokens: 100, cacheReadTokens: 900,
        outputTokens: 100, timedOutputTokens: 100, timedDurationMs: 1_000 }),
      'codex:continuation': session('codex', 'continuation', 10, { title, t3ThreadId: 'main-thread',
        messageCount: 2, inputTokens: 100, cacheReadTokens: 100,
        outputTokens: 100, timedOutputTokens: 100, timedDurationMs: 0 }),
      'claude:worker': session('claude', 'worker', 20, { parentClient: 'codex', parentSessionId: 'main',
        messageCount: 3, inputTokens: 100, cacheWriteTokens: 100,
        outputTokens: 300, timedOutputTokens: 999, timedDurationMs: 9_000 }),
      'codex:nested': session('codex', 'nested', 25, { parentClient: 'claude', parentSessionId: 'worker',
        messageCount: 4, inputTokens: 600, outputTokens: 900, timedOutputTokens: 900 }),
      'codex:review': session('codex', 'review', 28, { parentSessionId: 'main', sessionKind: 'background-review',
        messageCount: 100, inputTokens: 10_000, outputTokens: 10_000, timedOutputTokens: 10_000, timedDurationMs: 1 })
    } };
    const before = JSON.stringify(period);
    const rows = sessionRowsForPeriod(period, { clientLabels, now });
    // Repeated presentation input must not count the same accounting key twice.
    const grouped = groupSessionRows([...rows, rows.find(row => row.key === 'session:claude:worker')]);
    const group = grouped.find(row => row.subagentGroup);
    assert.equal(group.value, 8_000);
    assert.equal(group.subagentCount, 2);
    assert.equal(group.groupRows.length, 4);
    assert.equal(group.activitySummary, '12:25 · 19 calls · 50% · 40 tok/s');
    if (title) assert.equal(group.activity, group.activitySummary);
    else assert.equal(group.subtitle, `${group.activitySummary} · 2 subagents`);
    assert.equal(group.groupRows.find(row => row.key === 'session:codex:main').activitySummary,
      '12:05 · 10 calls · 90% · 100 tok/s');
    assert.equal(JSON.stringify(period), before);
  }
});

test('continuation summaries omit unreported cache and speed rather than inheriting main metrics', () => {
  const now = new Date(2026, 9, 11, 12, 30);
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:one': { client: 'codex', sessionId: 'one', t3ThreadId: 'same', title: 'Run',
      totalTokens: 100, messageCount: 1, lastUsedAt: localIso(2026, 10, 11, 12, 5) },
    'codex:two': { client: 'codex', sessionId: 'two', t3ThreadId: 'same', title: 'Run',
      totalTokens: 100, messageCount: 2, lastUsedAt: localIso(2026, 10, 11, 12, 10),
      outputTokens: 100, timedOutputTokens: 100, timedDurationMs: 0 }
  } }, { now });
  const [group] = groupSessionRows(rows);
  assert.equal(group.subagentCount, 0);
  assert.equal(group.activity, '12:10 · 3 calls');
});

test('native children keep unavailable token counters out of family rates', () => {
  const now = new Date(2026, 9, 11, 12, 30);
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:main': { client: 'codex', sessionId: 'main', title: 'Run', totalTokens: 100,
      messageCount: 2, inputTokens: 100, outputTokens: 20, timedOutputTokens: 20, timedDurationMs: 1_000,
      lastUsedAt: localIso(2026, 10, 11, 12, 5) }
  } }, { now, nativeSessions: {
    'claude:child': { client: 'claude', sessionId: 'child', parentClient: 'codex', parentSessionId: 'main',
      totalTokens: 200, messageCount: 3, inputTokens: 100, cacheReadTokens: 0, cacheReported: true,
      outputTokens: 30, timedOutputTokens: 30, timedDurationMs: 1_000,
      lastUsedAt: localIso(2026, 10, 11, 12, 10) },
    'codex:pending': { client: 'codex', sessionId: 'pending', parentSessionId: 'main',
      tokenDataUnavailable: true, messageCount: 1, outputTokens: 999, timedOutputTokens: 999, timedDurationMs: 1,
      lastUsedAt: localIso(2026, 10, 11, 12, 15) }
  } });
  const [group] = groupSessionRows(rows);
  assert.equal(group.value, 300);
  assert.equal(group.activity, '12:15 · 6 calls · 0% · 25 tok/s');
});

for (const titled of [true, false]) {
  for (const missingParent of [true, false]) {
    test(`${titled ? 'titled' : 'untitled'} family ${missingParent ? 'retains its root subagent role when the ancestor is outside the period' : 'does not label an ordinary root as a subagent'}`, () => {
      const now = new Date(2026, 9, 11, 12, 30);
      const rows = sessionRowsForPeriod({ sessions: {
        'codex:b': { client: 'codex', sessionId: 'b', title: titled ? 'Family root' : '',
          totalTokens: 20, messageCount: 2, models: { 'gpt-6.1-sol': 20 },
          parentSessionId: missingParent ? 'a' : '', lastUsedAt: localIso(2026, 10, 11, 12, 10) },
        'codex:c': { client: 'codex', sessionId: 'c', parentSessionId: 'b',
          totalTokens: 30, messageCount: 3, models: { 'gpt-6.1-sol': 30 },
          lastUsedAt: localIso(2026, 10, 11, 12, 20) },
        'codex:review': { client: 'codex', sessionId: 'review', sessionKind: 'background-review', totalTokens: 20 },
        'cursor:bot': { client: 'cursor', sessionId: 'sand-subagent-bot', totalTokens: 20 }
      } }, { clientLabels, now, subagentLabel: '子代理' });
      const root = rows.find(row => row.key === 'session:codex:b');
      const grouped = groupSessionRows(rows, { subagents: { countLabel: count => `${count} 個子代理` } });
      const group = grouped.find(row => row.subagentGroup);
      const activity = `${missingParent ? '子代理 · ' : ''}12:20 · 5 calls`;
      assert.equal(titled ? group.activity : group.subtitleIdentity, activity);
      if (!titled) assert.equal(group.subtitle, `${activity} · 1 個子代理`);
      assert.equal(group.activitySummary, '12:20 · 5 calls', 'expanded members receive metrics without duplicate role labels');
      assert.equal(group.subagent, root.subagent);
      assert.equal(group.parentKey, root.parentKey);
      assert.equal(group.value, 50);
      assert.equal(group.groupRows.length, 2);
      assert.equal(titled ? root.activity : root.subtitle, `${missingParent ? '子代理 · ' : ''}12:10 · 2 calls`);
      assert.equal(grouped.reduce((sum, row) => sum + row.value, 0), 90, 'review and Grok Bot usage stays visible');
    });
  }
}

function delegatedRootFixture({ titled, native, canonicalWithoutParent, relation = 'external', label = '子代理' }) {
  const now = new Date(2026, 9, 11, 12, 30);
  const rootId = canonicalWithoutParent ? 'zzz' : 'b';
  const continuationId = canonicalWithoutParent ? 'aaa' : 'b2';
  const session = (id, minute, tokens, calls, extra = {}) => ({ client: 'codex', sessionId: id,
    title: titled ? 'Root conversation' : '', totalTokens: tokens, costUsd: tokens / 100,
    messageCount: calls, models: { 'gpt-6.1-sol': tokens },
    lastUsedAt: localIso(2026, 10, 11, 12, minute), ...extra });
  const family = {
    [`codex:${rootId}`]: session(rootId, 10, 20, 2, { t3ThreadId: 'conversation-b',
      parentSessionId: ['ordinary', 'internal'].includes(relation) ? '' : 'a' }),
    [`codex:${continuationId}`]: session(continuationId, 15, 30, 3, { t3ThreadId: 'conversation-b',
      parentSessionId: relation === 'conflicting' ? 'different-ancestor' : relation === 'internal' ? rootId : '' }),
    'codex:c': session('c', 20, 40, 4, { parentSessionId: rootId })
  };
  const period = { sessions: {
    ...(!native ? family : {}),
    'codex:review': session('review', 25, 20, 1, { sessionKind: 'background-review' }),
    'cursor:bot': { client: 'cursor', sessionId: 'sand-subagent-bot', totalTokens: 20 }
  } };
  const rows = sessionRowsForPeriod(period, { clientLabels, now, subagentLabel: label,
    nativeSessions: native ? family : {} });
  return { rows, rootId, grouped: groupSessionRows(rows) };
}

for (const native of [false, true]) {
  for (const titled of [true, false]) {
    for (const canonicalWithoutParent of [false, true]) {
      test(`${native ? 'native' : 'accounting'} ${titled ? 'titled' : 'untitled'} delegated root keeps its localized role across ${canonicalWithoutParent ? 'aaa/zzz canonical aliases' : 'a newer unlinked continuation'}`, () => {
        const { rows, rootId, grouped } = delegatedRootFixture({ native, titled, canonicalWithoutParent,
          label: 'Delegierter Agent' });
        const group = grouped.find(row => row.subagentGroup);
        assert.equal(rows.find(row => row.key === `session:codex:${rootId}`).subagentLabel, 'Delegierter Agent');
        assert.equal(group.activity || group.subtitleIdentity, 'Delegierter Agent · 12:20 · 9 calls');
        assert.equal(group.activitySummary, '12:20 · 9 calls');
        assert.equal(group.value, 90);
        assert.equal(group.cost, 0.9);
        assert.equal(group.subagentCount, 1);
        assert.equal(group.groupRows.length, 3);
        assert.equal(group.groupRows[0].activitySummary, '12:15 · 3 calls');
        assert.equal(grouped.reduce((sum, row) => sum + row.value, 0), 130);
        assert.deepEqual(grouped.filter(row => !row.subagentGroup).map(row => row.sessionGroup).sort(),
          ['codex-auto-review', 'cursor-grok-bot']);
      });
    }
    for (const relation of ['ordinary', 'internal', 'conflicting']) {
      test(`${native ? 'native' : 'accounting'} ${titled ? 'titled' : 'untitled'} ${relation} root relationship does not invent a family role`, () => {
        const { grouped } = delegatedRootFixture({ native, titled, relation, canonicalWithoutParent: true });
        const group = grouped.find(row => row.subagentGroup);
        const calls = relation === 'conflicting' ? 6 : 9;
        assert.equal(group.activity || group.subtitleIdentity, `12:20 · ${calls} calls`);
        assert.equal(group.subagentLabel, undefined);
        assert.equal(group.value, relation === 'conflicting' ? 60 : 90);
        assert.equal(grouped.reduce((sum, row) => sum + row.value, 0), 130);
      });
    }
  }
}

test('a parent cycle leaves both sessions as their own rows', () => {
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:a': { client: 'codex', sessionId: 'a', totalTokens: 1, parentSessionId: 'b' },
    'codex:b': { client: 'codex', sessionId: 'b', totalTokens: 2, parentSessionId: 'a' }
  } }, { clientLabels, clientColors });
  assert.deepEqual(groupSessionRows(rows).map(row => row.key).sort(), ['session:codex:a', 'session:codex:b']);
});

test('pre-token native Codex reviews join the existing background group without hiding ordinary sessions', () => {
  const now = new Date(2026, 9, 9, 12);
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:accounted-review': { client: 'codex', sessionId: 'accounted-review',
      sessionKind: 'background-review', totalTokens: 15, costUsd: 0.1, lastUsedAt: now.toISOString() }
  } }, { clientLabels, clientColors, now, nativeSessions: {
    'codex:native-review': { client: 'codex', sessionId: 'native-review', sessionKind: 'background-review',
      tokenDataUnavailable: true, totalTokens: 0, lastUsedAt: now.toISOString() },
    'codex:ordinary': { client: 'codex', sessionId: 'ordinary', model: 'codex-auto-review',
      tokenDataUnavailable: true, totalTokens: 0, lastUsedAt: now.toISOString() }
  } });
  const review = rows.find((row) => row.key === 'session:codex:native-review');
  assert.equal(review.backgroundReview, true);
  assert.equal(review.tokenDataUnavailable, true);
  const collapsed = groupBackgroundReviewRows(rows, { now });
  assert.deepEqual(collapsed.map((row) => row.key), ['session:codex:ordinary', 'session-group:codex-auto-review']);
  const group = collapsed[1];
  assert.deepEqual(group.groupRows.map((row) => row.key).sort(),
    ['session:codex:accounted-review', 'session:codex:native-review']);
  assert.equal(group.value, 15);
  assert.equal(group.cost, 0.1);
});

// Exercise the adapter with the same row contract consumed by the shared
// template/update renderer (covered by overflowText and the rendered UI proof).
function groupMemberRenderer(onOpen = () => {}) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const body = source.slice(source.indexOf('function sessionGroupRunNode('), source.indexOf('function renderSessionGroupDetail('));
  const api = require('../../src/electron/renderer/sessionRows');
  return Function('rowTemplate', 'updateRow', 'sessionRowsApi', 't', 'formatDetailTokens', 'openSessionDetail', 'window',
    `${body}\nreturn sessionGroupRunNode;`)(
    data => ({ data, dataset: {}, events: {}, classes: new Set(['row']),
      classList: { add() {} },
      addEventListener(type, handler) { this.events[type] = handler; },
      click() { this.events.click?.({ currentTarget: this }); },
      closest() { return this.interactive ? this : null; }
    }),
    (node, data) => { node.data = data; node.interactive = api.sessionRowDetailAvailable(data); },
    api, key => ({ 'sessions.mainSession': '主會話', 'sessions.subagent': '子代理',
      'sessions.backgroundReviews': 'Codex Auto Review' })[key] || key, String, onOpen, { TokenMonitorDomReconcile: require('../../src/electron/renderer/domReconcile') }
  );
}

test('background review rows retain model/time headings and their return target', () => {
  let opened;
  const render = groupMemberRenderer(request => { opened = request; });
  for (const models of [{ 'gpt-5.6-sol': 30 }, { 'gpt-5.6-sol': 20, 'gpt-5.6': 10 }, {}]) {
    const [row] = sessionRowsForPeriod({ sessions: { 'codex:review': {
      client: 'codex', sessionId: 'review', title: 'Automatic review', sessionKind: 'background-review',
      totalTokens: 30, models, lastUsedAt: new Date().toISOString()
    } } });
    const parent = { kind: 'session-group' };
    const node = render(row, 30, parent);
    const time = require('../../src/electron/renderer/sessionRows').compactSessionTime(row.sortTime);
    assert.equal(node.data.name, [row.modelLabel, time].filter(Boolean).join(' · '));
    node.click();
    assert.equal(opened.title, node.data.name);
    assert.equal(opened.sessionId, 'review');
    assert.equal(opened.returnTo, parent);
  }
});

test('subagent members share Sessions metrics without repeating section roles', () => {
  let opened;
  const render = groupMemberRenderer(request => { opened = request; });
  const now = new Date(2026, 9, 11, 12, 30);
  for (const title of ['Session title', '']) {
    const rows = sessionRowsForPeriod({ sessions: {
      'codex:main': { client: 'codex', sessionId: 'main', title, totalTokens: 20,
        models: { 'gpt-6.1-sol': 20 }, lastUsedAt: now.toISOString(), messageCount: 2 },
      'codex:child': { client: 'codex', sessionId: 'child', title, parentSessionId: 'main', archived: true,
        totalTokens: 10, models: { 'gpt-6.1-sol': 10 }, lastUsedAt: now.toISOString(), messageCount: 1 }
    } }, { clientLabels: { codex: 'Codex' }, subagentLabel: '子代理', archivedLabel: '已封存', now });
    const main = rows.find(row => row.key === 'session:codex:main');
    const parent = { kind: 'session-group', summary: { subagentGroup: true, groupRows: [main] } };
    for (const row of rows) {
      const node = render(row, 20, parent);
      assert.equal(node.data.name, row.name);
      assert.equal(node.data.subtitle, 'Codex · gpt-6.1-sol');
      assert.equal(node.data.activity, row.activitySummary);
      for (const field of ['key', 'detail', 'value', 'cost', 'context', 'promptCache', 'activityState']) {
        assert.deepEqual(node.data[field], row[field], `preserve member ${field}`);
      }
      node.events.keydown({ key: 'Enter', target: node, preventDefault() {} });
      assert.equal(opened.sessionId, row === main ? 'main' : 'child');
      assert.equal(opened.returnTo, parent);
    }
  }
});

test('all group members pass model tooltips unchanged to the shared row renderer', () => {
  const render = groupMemberRenderer();
  for (const group of ['subagents', 'cursor-grok-bot', 'reviews']) {
    for (const titled of [true, false]) {
      const entries = [['model-a', '20', '67%'], ['model-b', '10', '33%']];
      const row = { key: 'session:codex:child', client: 'codex', clientLabel: 'Codex',
        name: titled ? 'Check the report' : 'Codex · 2 models', titled,
        subtitle: titled ? 'Codex · 2 models' : '12:30 · 2 calls',
        activity: titled ? '12:30 · 2 calls' : undefined, activitySummary: '12:30 · 2 calls',
        modelLabel: '2 models', modelTooltipEntries: entries, detail: 'child', value: 30, cost: 0.1 };
      const parent = { kind: 'session-group', summary: { subagentGroup: group === 'subagents',
        sessionGroup: group === 'cursor-grok-bot' ? group : '', groupRows: [] } };
      const node = render(row, 30, parent);
      assert.equal(node.data.modelLabel, row.modelLabel);
      assert.equal(node.data.modelTooltipEntries, entries);
      assert.equal(node.data.max, 30);
      assert.equal(node.data.barValue, 30);
      assert.equal(node.data.subtitle, group === 'subagents' ? 'Codex · 2 models' : row.subtitle);
    }
  }
});

test('model name alone does not hide an ordinary Codex session in background reviews', () => {
  const rows = sessionRowsForPeriod({ sessions: {
    'codex:user-selected-review-model': {
      client: 'codex',
      sessionId: 'user-selected-review-model',
      totalTokens: 20,
      models: { 'codex-auto-review': 20 },
      lastUsedAt: localIso(2026, 5, 30, 12, 20)
    }
  } }, { clientLabels, clientColors, now: new Date(2026, 4, 30, 12, 30) });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].backgroundReview, undefined);
  assert.deepEqual(groupBackgroundReviewRows(rows).map((row) => row.key), [
    'session:codex:user-selected-review-model'
  ]);
});

test('breakdown row semantics keep sessions keyboard-accessible without changing accordion ownership', () => {
  class FakeElement {
    constructor() { this.attributes = new Map(); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
  }

  const row = new FakeElement();
  const rowHead = new FakeElement();
  applyBreakdownRowSemantics(row, rowHead, {
    interactive: true,
    hasAccordion: false,
    ariaLabel: 'Codex session'
  });
  assert.equal(row.getAttribute('role'), 'button');
  assert.equal(row.getAttribute('tabindex'), '0');
  assert.equal(row.getAttribute('aria-label'), 'Codex session');
  assert.equal(rowHead.hasAttribute('role'), false);

  applyBreakdownRowSemantics(row, rowHead, {
    interactive: false,
    hasAccordion: true,
    expanded: true,
    ariaLabel: 'Codex, Total tokens: 10'
  });
  assert.equal(row.hasAttribute('role'), false);
  assert.equal(rowHead.getAttribute('role'), 'button');
  assert.equal(rowHead.getAttribute('tabindex'), '0');
  assert.equal(rowHead.getAttribute('aria-expanded'), 'true');
  assert.equal(rowHead.getAttribute('aria-label'), 'Codex, Total tokens: 10');
});

test('breakdown row keyboard activation handles Enter and Space', () => {
  let clicks = 0;
  let prevented = 0;
  const row = { click: () => { clicks += 1; } };
  const target = {
    closest: (selector) => selector === '.row[role="button"]' ? row : null
  };

  assert.equal(handleBreakdownRowKeydown({
    key: 'Enter', target, preventDefault: () => { prevented += 1; }
  }), true);
  assert.equal(handleBreakdownRowKeydown({
    key: ' ', target, preventDefault: () => { prevented += 1; }
  }), true);
  assert.equal(handleBreakdownRowKeydown({
    key: 'Escape', target, preventDefault: () => { prevented += 1; }
  }), false);
  assert.equal(clicks, 2);
  assert.equal(prevented, 2);
});

test('legacy Reasonix entries in nativeSessions produce no rows and legacy stats paths are stripped from sessionIdLabel', () => {
  const leakedPath = 'REASONIX:reasonix-stats:/Users/sunricardo/.reasonix/stats/2026-08-09.jsonl';
  const rows = sessionRowsForPeriod({ sessions: {} }, {
    nativeSessions: {
      'reasonix:ABC123': {
        client: 'reasonix',
        sessionId: 'reasonix:ABC123',
        model: 'deepseek/deepseek-v4-flash',
        totalTokens: 15382,
        lastUsedAt: localIso(2026, 8, 8, 14, 10)
      },
      'reasonix:legacy-path': {
        client: 'reasonix',
        sessionId: leakedPath,
        model: 'deepseek-v4-flash',
        totalTokens: 123,
        messageCount: 6
      }
    },
    clientLabels: { reasonix: 'Reasonix' }
  });

  assert.deepEqual(rows, []);
  assert.equal(sessionIdLabel(leakedPath), '');
  assert.equal(sessionIdLabel('reasonix-stats:/Users/sunricardo/.reasonix/stats/2026-08-09.jsonl'), '');
});

test('session rows label archived sessions without claiming the source was deleted', () => {
  const rows = sessionRowsForPeriod({
    sessions: {
      'opencode:deleted': {
        client: 'opencode',
        sessionId: 'deleted',
        totalTokens: 1200,
        models: { 'gpt-5': 1200 },
        messageCount: 3,
        lastUsedAt: localIso(2026, 5, 30, 12, 7),
        archived: true
      }
    }
  }, {
    clientLabels: { opencode: 'OpenCode' },
    now: new Date(2026, 4, 30, 12, 30),
    archivedLabel: 'Archived'
  });

  assert.equal(rows[0].archived, true);
  assert.equal(rows[0].subtitle, 'Archived · 12:07 · 3 calls');
  assert.equal(rows[0].title, 'OpenCode session deleted');
});

test('archived session count deduplicates retained sessions across periods', () => {
  assert.equal(archivedSessionCount({
    periods: {
      today: { sessions: {
        'claude:archived': { client: 'claude', sessionId: 'archived', archived: true },
        'claude:live': { client: 'claude', sessionId: 'live' }
      } },
      month: { sessions: {
        'claude:archived': { client: 'claude', sessionId: 'archived', archived: true },
        'codex:archived': { client: 'codex', sessionId: 'archived', archived: true }
      } },
      allTime: { sessions: {} }
    }
  }), 2);
  assert.equal(archivedSessionCount(null), 0);
});

test('session breakdown marks only periods affected by bounded sync detail', () => {
  const stats = { sessionDetailsOmitted: { today: 2, month: 7 } };
  assert.equal(sessionBreakdownIncomplete(stats, 'today'), true);
  assert.equal(sessionBreakdownIncomplete(stats, 'month'), true);
  assert.equal(sessionBreakdownIncomplete(stats, 'allTime'), false);
  assert.equal(sessionBreakdownIncomplete({ sessionDetailsOmitted: { today: 2 } }, 'allTime'), false);
  assert.equal(sessionBreakdownIncomplete({}, 'month'), false);
});

test('session layout keeps page chrome consistent and scrolls long labels on one line', () => {
  const styles = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'styles.css'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'app.js'), 'utf8');

  assert.doesNotMatch(styles, /\.shell\.session-mode\s*\{[^}]*gap:/);
  assert.doesNotMatch(styles, /\.shell\.session-mode \.total-panel/);
  assert.doesNotMatch(styles, /\.shell\.session-mode \.total-number/);
  assert.doesNotMatch(styles, /\.shell\.session-mode \.cost/);
  assert.doesNotMatch(styles, /\.shell\.session-mode \.row-title\s*\{[^}]*white-space:\s*normal;/s);
  assert.match(styles, /\.shell\.session-mode \.row-detail\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(styles, /\.shell\.session-mode \.row-title\.is-hover-scrolling,/);
  assert.match(styles, /\.shell\.session-mode \.row-detail\.is-hover-scrolling\s*\{[^}]*text-overflow:\s*clip;/s);
  // A clickable row is marked by a hover wash keyed off its button role, not by
  // a `›` that would collide with the third right-hand line.
  assert.doesNotMatch(styles, /\.row-metrics::after/);
  assert.match(styles, /\.shell\.session-mode \.row\[role="button"\]:hover::before,\s*\.shell\.session-mode \.row\[role="button"\]:focus-visible::before\s*\{[^}]*opacity:\s*1;/s);
  assert.match(renderer, /class="row-activity"/);
  assert.match(renderer, /function setHoverMarqueeText\([^]*?overflowText\.setText\(element, value\)/);
});

test('a session still being written to is marked running and shows its context headroom', () => {
  const now = new Date(2026, 8, 18, 12, 30);
  const minutesAgo = (minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const rows = sessionRowsForPeriod({
    sessions: {
      'codex:live': {
        client: 'codex',
        sessionId: 'rollout-2026-09-18T11-44-50-019e76fc-dddd-eeee-ffff-222222222222',
        totalTokens: 24_870_232,
        costUsd: 21.91,
        models: { 'gpt-5.5': 24_870_232 },
        messageCount: 184,
        contextTokens: 190_867,
        contextWindow: 950_000,
        lastUsedAt: minutesAgo(2)
      },
      'codex:quiet': {
        client: 'codex',
        sessionId: 'rollout-2026-09-18T09-47-36-019e76fc-aaaa-bbbb-cccc-111111111111',
        totalTokens: 20_548_311,
        costUsd: 17.59,
        models: { 'gpt-5.5': 20_548_311 },
        messageCount: 160,
        lastUsedAt: minutesAgo(90)
      }
    }
  }, { clientLabels, clientColors, now });

  const live = rows.find((row) => row.key === 'session:codex:live');
  assert.equal(live.running, true);
  assert.deepEqual(live.context, {
    contextTokens: 190_867,
    contextWindow: 950_000,
    percentLeft: 80,
    percentUsed: 20,
    tone: ''
  });
  // The activity line keeps exactly what it carried before: it is one
  // ellipsizing line, so a headroom reading appended here would be paid for by
  // dropping the timestamp.
  assert.match(live.subtitle, /^\d{2}:\d{2} · 184 calls$/);

  const quiet = rows.find((row) => row.key === 'session:codex:quiet');
  assert.equal(quiet.running, undefined);
  assert.equal(quiet.context, undefined);
});

test('context headroom only takes on a colour as it runs out', () => {
  const now = new Date(2026, 8, 18, 12, 30);
  const toneAt = (contextTokens) => {
    const rows = sessionRowsForPeriod({
      sessions: {
        'codex:tight': {
          client: 'codex',
          sessionId: 'rollout-2026-09-18T11-44-50-019e76fc-dddd-eeee-ffff-444444444444',
          totalTokens: 1_000,
          models: { 'gpt-5.5': 1_000 },
          contextTokens,
          contextWindow: 200_000,
          lastUsedAt: new Date(now.getTime() - 60_000).toISOString()
        }
      }
    }, { clientLabels, clientColors, now });
    return rows[0].context;
  };

  assert.equal(toneAt(40_000).tone, '');
  assert.equal(toneAt(140_000).tone, 'caution');
  assert.equal(toneAt(180_000).tone, 'low');
  // The boundaries themselves belong to the more serious tone.
  assert.equal(toneAt(200_000 * 0.7).tone, 'caution');
  assert.equal(toneAt(200_000 * 0.9).tone, 'low');
  // Both readings of the gauge are published so the Remaining/Used preference
  // can flip the label without the two ever disagreeing by a point.
  assert.deepEqual(toneAt(190_000), {
    contextTokens: 190_000,
    contextWindow: 200_000,
    percentLeft: 5,
    percentUsed: 95,
    tone: 'low'
  });
});

test('an archived session is never running and a half-read context is not shown', () => {
  const now = new Date(2026, 8, 18, 12, 30);
  const rows = sessionRowsForPeriod({
    sessions: {
      'codex:archived': {
        client: 'codex',
        sessionId: 'rollout-2026-09-18T12-20-00-019e76fc-aaaa-bbbb-cccc-333333333333',
        totalTokens: 100,
        models: { 'gpt-5.5': 100 },
        archived: true,
        contextTokens: 5_000,
        contextWindow: 200_000,
        lastUsedAt: new Date(now.getTime() - 60_000).toISOString()
      },
      'claude:windowless': {
        client: 'claude',
        sessionId: '214c24d5-aaaa-bbbb-cccc-f87e',
        totalTokens: 200,
        models: { 'claude-opus-5': 200 },
        contextTokens: 5_000,
        lastUsedAt: new Date(now.getTime() - 60_000).toISOString()
      }
    }
  }, { clientLabels, clientColors, now, archivedLabel: 'Archived' });

  const archived = rows.find((row) => row.key === 'session:codex:archived');
  assert.equal(archived.running, undefined);
  assert.equal(archived.context, undefined);

  const windowless = rows.find((row) => row.key === 'session:claude:windowless');
  assert.equal(windowless.running, true);
  assert.equal(windowless.context, undefined);
});

test('session rows keep a completed session cache when the recent context expires in every period', () => {
  const at = Date.parse('2026-09-30T09:00:00Z');
  const session = { client: 'claude', sessionId: 'cache-session', totalTokens: 100, lastUsedAt: new Date(at).toISOString(), turnEnded: true,
    contextTokens: 60, contextWindow: 100, promptCache: { observedAt: new Date(at).toISOString(), ttlSeconds: 3600 } };
  for (const period of ['today', 'month', 'allTime']) {
    const before = sessionRowsForPeriod({ sessions: { cache: session } }, { now: new Date(at + 600_000) })[0];
    assert.equal(before.context.percentUsed, 60, period);
    const after = sessionRowsForPeriod({ sessions: { cache: session } }, { now: new Date(at + 600_001) })[0];
    assert.equal(after.context, undefined, period);
    assert.equal(after.promptCache.minutes, 50, period);
    assert.equal(after.contextSnapshot.contextTokens, 60, period);
    assert.equal(after.contextSnapshot.contextWindow, 100, period);
    assert.equal(sessionRowsForPeriod({ sessions: { cache: session } }, { now: new Date(at + 3600_000) })[0].promptCache, null, period);
  }
});

test('session rows suppress legacy Codex cache countdowns in every period', () => {
  const at = Date.parse('2026-09-30T09:00:00Z');
  const session = { client: 'codex', sessionId: 'legacy', totalTokens: 100, lastUsedAt: new Date(at).toISOString(),
    contextTokens: 60, contextWindow: 100, promptCache: { observedAt: new Date(at).toISOString(), ttlSeconds: 1800 } };
  for (const period of ['today', 'month', 'allTime']) {
    const stats = { periods: { [period]: { sessions: { legacy: session } } } };
    for (const elapsed of [0, 600_001]) {
      const row = sessionRowsForPeriod(stats.periods[period], { now: new Date(at + elapsed) })[0];
      assert.equal(row.promptCache, null, period);
      assert.equal(row.contextSnapshot.contextTokens, 60, period);
    }
  }
});

test('the shared metrics slot restores its meter and tone after cache or empty states', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../../src/electron/renderer/app.js'), 'utf8');
  const body = source.slice(source.indexOf('function updateRowContext('), source.indexOf('// Flare the row', source.indexOf('function updateRowContext(')));
  const element = () => {
    const classes = new Set();
    return { dataset: {}, textContent: '', classList: { add: x => classes.add(x), remove: x => classes.delete(x), toggle: (x, on) => on ? classes.add(x) : classes.delete(x), contains: x => classes.has(x) }, removeAttribute(name) { delete this[name]; } };
  };
  const gauge = element(), meter = element(), value = element(), fill = { style: { setProperty() {} } };
  gauge.querySelector = selector => ({ '.row-context-meter': meter, '.row-context-value': value, '.row-context-fill': fill })[selector];
  const row = { querySelector: () => gauge };
  const update = Function('state', 't', 'sessionRowsApi', 'limitWindowsView', body + '\nreturn updateRowContext;')({ settings: {} }, (key, params) => `${key}:${JSON.stringify(params)}`, require('../../src/electron/renderer/sessionRows'), { setDetailTooltip(node, entries) { node.entries = entries; } });
  update(row, { percentLeft: 5, percentUsed: 95, tone: 'low' });
  assert.equal(gauge.dataset.tone, 'low');
  update(row, null, { minutes: 20, ttlSeconds: 1800 }, { contextTokens: 123000, contextWindow: 200000 });
  assert.equal(gauge.classList.contains('hidden'), false);
  assert.equal(meter.classList.contains('hidden'), true);
  assert.equal(gauge.dataset.tone, '');
  assert.match(value.textContent, /20/);
  assert.equal(gauge.entries[0].full, '123K / 200K');
  assert.match(gauge.entries[1].full, /20/);
  update(row, { percentLeft: 40, percentUsed: 60, tone: '' });
  assert.equal(meter.classList.contains('hidden'), false);
  assert.equal(value.textContent, '60%');
  update(row, { percentLeft: 40, percentUsed: 60, tone: '', contextTokens: 123000, contextWindow: 200000 }, { minutes: 29, ttlSeconds: 1800 });
  assert.equal(value.textContent, '60%');
  assert.match(gauge.entries.at(-1).full, /29/);
  assert.equal(gauge.entries[0].full, '123K / 200K');
  update(row, { percentLeft: 40, percentUsed: 60, tone: '' }, null, 'codex');
  assert.equal(gauge.entries.length, 0);
  update(row, null, null);
  assert.equal(gauge.classList.contains('hidden'), true);
  assert.equal(gauge.title, undefined);
  assert.deepEqual(gauge.entries, []);
});

test('Grok Bot groups all bot conversations by latest activity and conserves totals', () => {
  const now = new Date(2026, 4, 30, 12, 30);
  const at = localIso(2026, 5, 30, 12, 20);
  const bot = (id, patch = {}) => ({ client: 'cursor', sessionId: id, totalTokens: 20,
    costUsd: 0.1, models: { 'grok-bot-automation': 20 }, lastUsedAt: at, ...patch });
  const sessions = {
    'cursor:sand-subagent-a': bot('sand-subagent-a', { title: 'Renamed bot', unpricedTokens: 4 }),
    'cursor:sand-subagent-b': bot('sand-subagent-b', { archived: true, totalTokens: 30,
      models: { 'grok-bot-automation': 30 }, lastUsedAt: localIso(2026, 5, 30, 12, 10) }),
    'cursor:default': bot('default', { models: { 'grok-bot-default': 20 } }),
    'cursor:sand-subagent-knowledge': bot('sand-subagent-knowledge', { models: { 'grok-bot-knowledge-work': 20 } }),
    'cursor:sand-subagent-cua': bot('sand-subagent-cua', { models: { 'grok-bot-cua': 20 } }),
    'cursor:mixed': bot('mixed', { models: { 'grok-bot-default': 10, 'claude-opus-5-5-medium': 10 } }),
    'cursor:sand-subagent-claude': bot('sand-subagent-claude', { models: { 'claude-opus-5-5-medium': 20 } }),
    'cursor:ordinary-claude': bot('ordinary-claude', { models: { 'claude-opus-5-5-medium': 20 }, lastUsedAt: localIso(2026, 5, 30, 12, 30) }),
    'cursor:ordinary-grok': bot('ordinary-grok', { models: { 'cursor-grok-4.6-medium': 20 } }),
    'cursor:empty': bot('empty', { models: { 'grok-bot-default': 0, 'grok-4': 20 } }),
    'cursor:sand-subagent-': bot('sand-subagent-', { models: {} }),
    'claude:sand-subagent-other-client': bot('sand-subagent-other-client', { client: 'claude' }),
    'codex:review': { client: 'codex', sessionId: 'review', totalTokens: 10, costUsd: 0.2,
      sessionKind: 'background-review', models: { 'gpt-5': 10 }, lastUsedAt: localIso(2026, 5, 30, 12, 5) }
  };
  const before = JSON.stringify(sessions);
  for (const name of ['today', 'month', 'allTime']) {
    const rows = sessionRowsForPeriod({ sessions }, { now });
    const grouped = groupSessionRows(rows, { grokBot: { now, label: 'Grok Bot',
      countLabel: count => `${count} 筆活動記錄`, summaryLabel: ({ latestTime }) => `最近 ${latestTime}` } });
    const group = grouped.find(row => row.sessionGroup === 'cursor-grok-bot');
    assert.equal(group.name, 'Grok Bot');
    assert.equal(group.detail, '7 筆活動記錄');
    assert.equal(group.subtitle, '最近 12:20');
    assert.equal(group.value, 150);
    assert.ok(Math.abs(group.cost - 0.7) < 1e-9);
    assert.equal(group.unpricedTokens, 4);
    assert.equal(group.groupRows.length, 7);
    assert.equal(group.groupRows.at(-1).key, 'session:cursor:sand-subagent-b');
    assert.equal(group.groupRows.at(-1).archived, true);
    assert.equal(grouped[0].key, 'session:cursor:ordinary-claude');
    assert.ok(grouped.indexOf(group) < grouped.findIndex(row => row.sessionGroup === 'codex-auto-review'));
    assert.deepEqual(grouped.filter(row => !row.sessionGroup), rows.filter(row => !row.backgroundReview && !row.grokBot));
    assert.ok(grouped.every((row, i) => i === 0 || grouped[i - 1].sortTime >= row.sortTime), name);
    for (const metric of ['value', 'cost', 'unpricedTokens']) {
      const sum = list => list.reduce((n, row) => n + (Number(row[metric]) || 0), 0);
      assert.ok(Math.abs(sum(grouped) - sum(rows)) < 1e-9, `${name}: ${metric} counted once`);
    }
  }
  const rows = sessionRowsForPeriod({ sessions }, { now });
  const newest = rows.find(row => row.grokBot);
  const newer = rows.map(row => row === newest ? { ...row, sortTime: now.getTime() + 1000 } : row);
  assert.equal(groupSessionRows(newer)[0].sessionGroup, 'cursor-grok-bot');
  assert.equal(JSON.stringify(sessions), before, 'source sessions and identities remain untouched');
  assert.deepEqual(groupSessionRows([]), []);
  assert.deepEqual(groupSessionRows(undefined), []);
});

test('a Claude-only day joins a known bot conversation across period snapshots', () => {
  const claude = { client: 'cursor', sessionId: 'bot', totalTokens: 10, models: { 'claude-opus-5-5-medium': 10 } };
  const today = { sessions: { 'cursor:bot': claude, 'cursor:ordinary': { ...claude, sessionId: 'ordinary' } } };
  const month = { sessions: { 'cursor:bot': { ...claude, totalTokens: 20,
    models: { 'grok-bot-default': 10, 'claude-opus-5-5-medium': 10 } } } };
  const rows = groupSessionRows(sessionRowsForPeriod(today, { sourcePeriods: { today, month } }));
  assert.equal(rows.find(row => row.sessionGroup === 'cursor-grok-bot').value, 10);
  assert.equal(rows.find(row => row.key === 'session:cursor:ordinary').value, 10);
  assert.equal(groupSessionRows(sessionRowsForPeriod(today)).length, 2, 'missing evidence never guesses');
});

test('Grok group rows expose usage without an unsupported transcript action', () => {
  const [row] = sessionRowsForPeriod({ sessions: { 'cursor:sand-subagent-run': {
    client: 'cursor', sessionId: 'sand-subagent-run', totalTokens: 30, costUsd: 0.5,
    unpricedTokens: 4, models: { 'grok-bot-automation': 30 }, lastUsedAt: new Date().toISOString()
  } } });
  const node = groupMemberRenderer(() => assert.fail('Cursor has no transcript detail'))(row, 30,
    { kind: 'session-group', summary: { name: 'Grok Bot', sessionGroup: 'cursor-grok-bot' } });
  for (const field of ['name', 'subtitle', 'detail', 'value', 'cost', 'unpricedTokens']) {
    assert.equal(node.data[field], row[field]);
  }
  assert.equal(node.interactive, false);
  assert.deepEqual(node.events, {});
});

test('group sections keep main continuations above children without changing usage or counting runs as agents', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const body = source.slice(source.indexOf('function sessionDetailBackArrow('), source.indexOf('function sessionDetailBack(')) + source.slice(source.indexOf('function renderSessionGroupDetail('), source.indexOf('function detailNote('));
  const node = () => ({ children: [], dataset: {}, _text: '', get childNodes() { return this.children; },
    get textContent() { return this.children.length ? this.children.map(child => child.textContent).join('') : this._text; },
    set textContent(value) { this._text = String(value ?? ''); this.children = []; },
    selectors: new Map(), classList: { add() {}, remove() {} },
    replaceChildren(...items) { this.children = items; this._text = ''; }, append(...items) { this.children.push(...items); },
    setAttribute() {}, addEventListener() {}, querySelector(selector) {
      if (!this.selectors.has(selector)) this.selectors.set(selector, node());
      return this.selectors.get(selector);
    }
  });
  const els = { sessionToolFilter: node(), sessionEntryFilter: node(), breakdown: node(), sessionDetail: node(), sessionDetailHead: node() };
  const render = Function('els', 'document', 't', 'closeSessionDetail', 'bindHoverMarquee',
    'detailNote', 'formatNumber', 'formatDetailTokens', 'decorateDetailTokenElement', 'formatCost', 'sessionGroupRunNode', 'rendererDom', `${body}\nreturn renderSessionGroupDetail;`)(
    els, { createElement: node }, key => ({ 'sessions.mainSession': '主會話', 'sessions.subagent': '子代理' })[key] || key,
    () => {}, () => {}, node, String, String, () => {}, String, (row, max) => ({ row, max }), rendererDom);
  const main = { key: 'main-1', groupRole: 'main', value: 40 };
  const continuation = { key: 'main-2', groupRole: 'main', value: 30 };
  const child = { key: 'child-1', groupRole: 'subagent', value: 20 };
  const childContinuation = { key: 'child-2', groupRole: 'subagent', value: 10 };
  const rows = [main, child, continuation, childContinuation];
  const summary = { subagentGroup: true, name: 'Thread', groupRows: rows, subagentCount: 1, value: 100, cost: 2 };
  render({ summary });
  let content = els.sessionDetail.children;
  assert.equal(content[0].querySelector('.session-group-count').textContent, 'dashboard.stat.totalTokens');
  assert.equal(content[1].textContent, '主會話');
  assert.equal(content[0].querySelector('.session-group-totals').textContent, '100 · 2');
  assert.deepEqual(content.filter(item => item.row).map(item => item.row), [main, continuation, child, childContinuation]);
  assert.equal(content[4].className, 'session-group-section-heading');
  assert.equal(content[4].textContent, '子代理 · 1', 'count distinct agents, not two child accounting runs');
  assert.ok(content.filter(item => item.row).every(item => item.max === 40), 'one shared bar scale');
  assert.equal(content.filter(item => item.row).reduce((sum, item) => sum + item.row.value, 0), 100);
  assert.deepEqual(summary.groupRows, rows, 'rendering never mutates grouping/order');
  render({ summary: { ...summary, groupRows: [main, continuation], subagentCount: 0 } });
  assert.equal(els.sessionDetail.children.filter(item => item.className === 'session-group-section-heading').length, 0);
  render({ summary: { ...summary, subagentGroup: false, groupDetail: '4 records' } });
  content = els.sessionDetail.children;
  assert.equal(content[0].querySelector('.session-group-count').textContent, '4 records');
  assert.deepEqual(content.filter(item => item.row).map(item => item.row), rows, 'review/bot groups keep their order');
  assert.equal(content.filter(item => item.className === 'session-group-section-heading').length, 0);
});


test('the session list tracks activity inside a folded group and then the next cache minute', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const { LIVE_ACTIVITY_TTL_MS } = require('../../src/shared/sessionLive');
  const parent = { client: 'claude', sessionId: 'a', totalTokens: 50,
    promptCache: { observedAt: now.toISOString(), ttlSeconds: 300 } };
  const period = {
    sessions: { 'claude:a': parent, 'claude:b': { client: 'claude', sessionId: 'b', parentSessionId: 'a', totalTokens: 5 } },
    sessionActivity: { 'claude:b': { state: 'waiting', observedAt: now.toISOString() } }
  };
  const first = sessionListSnapshot(period, { now });
  assert.equal(first.rows.length, 1);
  assert.equal(first.rows[0].activityState, 'waiting');
  assert.equal(first.nextChangeAt, now.getTime() + LIVE_ACTIVITY_TTL_MS);
  const after = sessionListSnapshot(period, { now: new Date(first.nextChangeAt) });
  assert.equal(after.rows[0].activityState, 'idle');
  assert.equal(after.nextChangeAt, now.getTime() + 60_000);
});

test('only admitted rows drive expiry, including a readable local Reasonix transcript without tokens', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const { RUNNING_WINDOW_MS } = require('../../src/shared/sessionLive');
  const recent = { client: 'reasonix', totalTokens: 10, lastUsedAt: now.toISOString() };
  const period = { sessions: { 'reasonix:legacy': recent, 'codex:a': { client: 'codex', totalTokens: 10 } } };
  const nativeSessions = {
    'codex:a': { ...recent, client: 'codex' },
    'reasonix:legacy': recent
  };
  const local = { ...recent, totalTokens: 0 };
  const project = extra => sessionListSnapshot(period, {
    now, nativeSessions, reasonixSessions: { 'reasonix:local': { ...local, ...extra } }
  });
  const rejected = project({});
  assert.deepEqual(rejected.rows.map(row => row.key), ['session:codex:a']);
  assert.equal(rejected.nextChangeAt, 0);
  const accepted = project({ sessionDetailAvailable: true });
  assert.equal(accepted.rows.length, 2);
  assert.equal(accepted.nextChangeAt, now.getTime() + RUNNING_WINDOW_MS + 1);
});

test('on-demand Reasonix rows show a session title or the client/model fallback', () => {
  const session = { client: 'reasonix', sessionId: 'reasonix:fixture', model: 'reasonix-test-model', totalTokens: 5 };
  const rows = (extra) => sessionRowsForPeriod({}, {
    clientLabels: { reasonix: 'Reasonix' },
    reasonixSessions: { 'reasonix:fixture': { ...session, ...extra } }
  });
  assert.equal(rows({ title: 'A local session' })[0].name, 'A local session');
  assert.equal(rows({})[0].name, 'Reasonix · reasonix-test-model');
});

test('on-demand Reasonix keeps zero-token rows when the transcript is readable', () => {
  const rows = sessionRowsForPeriod({}, {
    reasonixSessions: {
      'reasonix:readable': { client: 'reasonix', totalTokens: 0, sessionDetailAvailable: true },
      'reasonix:unreadable': { client: 'reasonix', totalTokens: 0 }
    }
  });
  assert.deepEqual(rows.map(row => [row.key, row.value, row.sessionDetailAvailable]),
    [['session:reasonix:readable', 0, true]]);
});

test('session rows carry their launch entry and label it only while an entry filter is active', () => {
  const period = { sessions: {
    a: { client: 'codex', sessionId: 'a', totalTokens: 30, lastUsedAt: '2026-11-25T08:00:00Z', sessionEntry: 't3' },
    b: { client: 'codex', sessionId: 'b', totalTokens: 20, lastUsedAt: '2026-11-25T07:00:00Z' }
  } };
  const [t3Row, unattributed] = sessionRowsForPeriod(period);
  assert.equal(t3Row.sessionEntry, 't3');
  assert.equal(unattributed.sessionEntry, '');
  // An unfiltered list renders exactly as before: no entry label anywhere.
  assert.equal(t3Row.activity, undefined);
  assert.ok(!String(t3Row.subtitle).includes('T3 Code'));
  assert.ok(!String(unattributed.subtitle).includes('Unknown'));
  // An active filter labels every surviving row, unattributed ones included.
  const labels = { t3: 'T3 Code', 'codex-cli': 'Codex CLI', 'antigravity-cli': 'Antigravity CLI', unknown: 'Unknown' };
  const [t3Labeled, unknownLabeled] = sessionRowsForPeriod(period, { entryLabels: labels });
  assert.ok(String(unknownLabeled.subtitle).endsWith('Unknown'));
  assert.ok(String(t3Labeled.subtitle).endsWith('T3 Code'));
});
