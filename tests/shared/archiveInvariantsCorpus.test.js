'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixedRangeUploadPages } = require('../../src/shared/fixedRangeClient');
const {
  admitFixedRangeIndex, admitFixedRangePage, decodeFixedRangePeriod, rangesMatchDeviceDay
} = require('../../src/shared/fixedRangeSync');
const { serializeSyncPayload } = require('../../src/shared/syncPayload');
const { projectDailySessionPeriods } = require('../../src/shared/usage/usageTransform');
const { createArchiveFixture, row, TODAY, PERIODS } = require('../fixtures/archiveAccounting');

// These are independent golden values for replaying the same scans against
// another archive. Only USD aggregates allow half a Hub microdollar of noise.
function usd(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= 0.0000005,
    'expected $' + expected + ' within $0.0000005, got $' + actual);
}

function tokensByKey(rows) {
  return Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, value.totalTokens]));
}

function checkPeriod(period, total, cost, sessions, projectTokens = total) {
  assert.equal(period.totalTokens, total);
  usd(period.costUsd, cost);
  assert.deepEqual(tokensByKey(period.sessions), sessions);
  assert.deepEqual(Object.keys(period.projects), ['app']);
  assert.equal(period.projects.app.tokens, projectTokens);
}

function checkHistory(history, daily, total, cost) {
  assert.deepEqual(Object.fromEntries(history.daily.map(day => [day.date, day.tokens])), daily);
  assert.equal(history.summary.totalTokens, total);
  usd(history.summary.totalCost, cost);
}

test('S1 pruned sources survive restart in each open window, History, Sessions and Projects', async t => {
  const archive = createArchiveFixture(t);
  await archive.scan([
    row('old', 70, { date: '2026-02-08', cost: 0.7 }),
    row('earlier', 20, { date: '2026-03-12', cost: 0.2 }),
    row('latest', 10, { cost: 0.1 })
  ]);
  const lifetime = { 'claude:old': 70, 'claude:earlier': 20, 'claude:latest': 10 };
  const daily = { '2026-02-08': 70, '2026-03-12': 20, [TODAY]: 10 };
  archive.restart();
  const retained = await archive.scan([]);
  checkPeriod(retained.today, 10, 0.1, { 'claude:latest': 10 });
  checkPeriod(retained.month, 30, 0.3, { 'claude:earlier': 20, 'claude:latest': 10 });
  checkPeriod(retained.allTime, 100, 1, lifetime);
  checkHistory(retained.history, daily, 100, 1);
  assert.ok(Object.values(retained.allTime.sessions).every(session => session.archived));

  archive.restart();
  const later = await archive.scan([], { today: '2026-06-01' });
  assert.equal(later.today.totalTokens, 0);
  assert.equal(later.month.totalTokens, 0);
  checkPeriod(later.allTime, 100, 1, lifetime);
  checkHistory(later.history, daily, 100, 1);
});

test('S2 a lower observation and then an explicit zero replace only the matching identity', async t => {
  const archive = createArchiveFixture(t);
  const edited = row('edited', 100, { cost: 1 });
  await archive.scan([edited, row('peer', 40, { cost: 0.4 })]);
  const lower = await archive.scan([row('edited', 15, { cost: 0.15 })]);
  archive.restart();
  const absent = await archive.scan([]);
  for (const name of PERIODS) {
    for (const scan of [lower, absent]) {
      checkPeriod(scan[name], 55, 0.55, { 'claude:edited': 15, 'claude:peer': 40 });
    }
  }
  const cleared = await archive.scan([], { zero: edited });
  archive.restart();
  const saved = archive.sessions()['claude:edited'].periods;
  const replay = await archive.scan([]);
  for (const name of PERIODS) {
    checkPeriod(cleared[name], 40, 0.4, { 'claude:edited': 0, 'claude:peer': 40 });
    assert.equal(saved[name].totalTokens, 0);
    assert.equal(saved[name].costUsd, 0);
    checkPeriod(replay[name], 40, 0.4, { 'claude:peer': 40 });
  }
});

test('S3 History keeps message-only activity beside priced and unpriced sessions after restart', async t => {
  const archive = createArchiveFixture(t);
  const live = await archive.scan([
    row('chat', 0, { date: '2026-03-30', messages: 4, activeTimeMs: 12000 }),
    row('paid', 25, { cost: 0.25, messages: 2 }),
    row('unknown', 9, { model: 'unknown', unpricedTokens: 9 })
  ]);
  archive.restart();
  for (const scan of [live, await archive.scan([])]) {
    checkHistory(scan.history, { '2026-03-30': 0, [TODAY]: 34 }, 34, 0.25);
    const chat = scan.history.daily[0];
    assert.equal(chat.perClient.claude.messages, 4);
    assert.equal(chat.activeTimeMs, 12000);
    assert.equal(scan.history.summary.messages, 7);
    assert.equal(scan.history.summary.activeDays, 1);
    // Message-only graph observations do not manufacture token sessions.
    checkPeriod(scan.allTime, 34, 0.25, { 'claude:paid': 25, 'claude:unknown': 9 });
    assert.equal(scan.allTime.sessions['claude:unknown'].unpricedTokens, 9);
  }
});

test('S4 disabling a client freezes its contribution while a peer with the same ID grows', async t => {
  const archive = createArchiveFixture(t, 'claude,hermes');
  await archive.scan([row('shared', 60, { cost: 0.6 }), row('shared', 10, { client: 'hermes' })]);
  archive.track('hermes');
  const changed = [row('shared', 90, { cost: 0.9 }), row('shared', 30, { client: 'hermes' })];
  archive.restart();
  const frozen = await archive.scan(changed);
  archive.track('claude,hermes');
  const resumed = await archive.scan(changed);
  archive.restart();
  const replay = await archive.scan([]);
  for (const name of PERIODS) {
    checkPeriod(frozen[name], 90, 0.6, { 'claude:shared': 60, 'hermes:shared': 30 });
    for (const scan of [resumed, replay]) {
      checkPeriod(scan[name], 120, 0.9, { 'claude:shared': 90, 'hermes:shared': 30 });
    }
  }
  checkHistory(frozen.history, { [TODAY]: 90 }, 90, 0.6);
  checkHistory(resumed.history, { [TODAY]: 120 }, 120, 0.9);
});

test('S5 day 30 survives on the Hub, day 31 expires locally, incomplete scans fall back', async t => {
  const archive = createArchiveFixture(t);
  const before = await archive.scan([
    row('expired', 7, { date: '2026-02-28' }),
    row('edge', 11, { date: '2026-03-01' }),
    row('recent', 13, { date: '2026-03-30' })
  ], { today: '2026-03-30' });
  assert.equal(before.dailySessionPeriods['2026-02-28'].totalTokens, 7);
  archive.restart();
  const fresh = [row('fresh', 17)];
  const scan = await archive.scan(fresh);
  archive.restart();
  const saved = archive.sessions();
  assert.equal(saved['claude:expired'].days?.['2026-02-28'], undefined);
  assert.equal(saved['claude:edge'].days['2026-03-01'].session.totalTokens, 11);
  assert.equal(scan.allTime.totalTokens, 48);
  assert.equal(scan.month.totalTokens, 41);
  assert.equal(scan.nativeRanges.last30.totalTokens, 30);
  const march = Array.from({ length: 31 }, (_, i) => '2026-03-' + String(i + 1).padStart(2, '0'));
  assert.deepEqual(Object.keys(scan.dailySessionPeriods).sort(), march);

  const pages = JSON.parse(JSON.stringify([...fixedRangeUploadPages(scan)]));
  const { ranges, totalPages } = pages[0];
  assert.deepEqual(Object.keys(ranges), march);
  assert.equal(totalPages, pages.length);
  const index = admitFixedRangeIndex(ranges, totalPages);
  assert.ok(index);
  assert.equal(rangesMatchDeviceDay(index, TODAY), true);
  const { firstPage, pageCount } = index['2026-03-01'];
  const details = pages.slice(firstPage, firstPage + pageCount).map(page => admitFixedRangePage(page.rows));
  const edge = decodeFixedRangePeriod(index, details, '2026-03-01');
  assert.ok(edge);
  checkPeriod(edge, 11, 0, { 'claude:edge': 11 });
  const wire = JSON.parse(serializeSyncPayload(scan, { pagedSessions: true }).body);
  assert.equal(wire.history.summary.activeDaysComplete, true);
  assert.match(wire.history.dailyTotalsRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(wire.sessionDetailsOmitted, { today: 1, month: 3 });
  assert.equal(wire.history.dailyTotals[0].tokens, 7);
  assert.equal(wire.dailySessionPeriods, undefined);
  assert.equal(wire.nativeRangeDays, undefined);
  assert.equal(wire.allTime.sessions, undefined);

  // At zero we can test the inclusive USD boundary without cancellation
  // error. Even one token of disagreement must disable daily publication.
  for (const [extraTokens, costUsd, eligible] of [[0, 0.0000005, true], [0, 0.00000051, false], [1, 0, false]]) {
    const candidate = { ...scan, month: { ...scan.month, totalTokens: 41 + extraTokens, costUsd } };
    projectDailySessionPeriods(scan.dailySessionPeriods, candidate, null, { projectsEnabled: true });
    assert.equal(Boolean(candidate.dailySessionPeriods), eligible);
  }

  const partial = await archive.scan(fresh, { missingDay: '2026-03-01' });
  assert.equal(partial.dailySessionPeriods, undefined);
  assert.equal(partial.nativeRanges.last30.totalTokens, 30);
  const fallback = JSON.parse(serializeSyncPayload(partial).body);
  assert.equal(fallback.history.dailyTotalsRevision, undefined);
  assert.equal(fallback.sessionDetailsOmitted, undefined);
  assert.equal(fallback.month.sessions['claude:edge'].totalTokens, 11);
});

test('S6 equal Reasonix and session amounts remain separate without synthetic projects or sessions', async t => {
  const archive = createArchiveFixture(t, 'claude,reasonix');
  const live = await archive.scan([
    row('real', 50, { cost: 0.5 }),
    row(undefined, 50, { client: 'reasonix', cost: 0.5, messages: 9 })
  ]);
  archive.track('claude');
  archive.restart();
  for (const scan of [live, await archive.scan([])]) {
    for (const name of PERIODS) {
      checkPeriod(scan[name], 100, 1, { 'claude:real': 50 }, 50);
      assert.deepEqual(scan[name].clients, { claude: 50, reasonix: 50 });
      usd(scan[name].projects.app.costUsd, 0.5);
    }
    checkHistory(scan.history, { [TODAY]: 100 }, 100, 1);
    assert.equal(scan.history.daily[0].perClient.reasonix.messages, 0);
  }
  assert.deepEqual(Object.keys(archive.sessions()), ['claude:real']);
});

test('S7 exact components, unpriced coverage and selective repricing survive replay', async t => {
  const archive = createArchiveFixture(t, 'hermes');
  const priced = row('paid', 17, {
    client: 'hermes', model: 'priced', output: 5, cacheRead: 11, cacheWrite: 7, reasoning: 3, cost: 0.1
  });
  const live = await archive.scan([
    priced,
    row('unknown', 19, { client: 'hermes', model: 'unknown', unpricedTokens: 19 }),
    row('deleted', 23, { client: 'hermes', model: 'other', cost: 0.2 })
  ]);
  assert.equal(live.allTime.unpricedTokens, 19);
  assert.deepEqual(live.allTime.clientModelUnpricedTokens, { hermes: { unknown: 19 } });
  archive.restart();
  const replay = await archive.scan([], { pricingRevision: 'v2' });
  assert.equal(archive.history().pricingRevision, 'v1', 'empty scans cannot confirm new prices');
  await archive.scan([{ ...priced, cost: 0 }], { pricingRevision: 'v2' });
  archive.restart();
  const repriced = await archive.scan([], { pricingRevision: 'v2' });
  for (const [scan, cost] of [[live, 0.3], [replay, 0.3], [repriced, 0.2]]) {
    checkHistory(scan.history, { [TODAY]: 85 }, 85, cost);
    const day = scan.history.daily[0];
    assert.deepEqual([day.cacheReadTokens, day.cacheWriteTokens, day.outputTokens], [11, 7, 8]);
    for (const name of PERIODS) {
      const period = scan[name];
      checkPeriod(period, 85, cost, { 'hermes:paid': 43, 'hermes:unknown': 19, 'hermes:deleted': 23 });
      usd(period.projects.app.costUsd, cost);
      assert.deepEqual([period.cacheReadTokens, period.cacheWriteTokens, period.outputTokens], [11, 7, 8]);
      const paid = period.sessions['hermes:paid'];
      // Hermes reports disjoint reasoning. Public output includes it exactly once.
      assert.deepEqual([paid.inputTokens, paid.outputTokens, paid.cacheReadTokens, paid.cacheWriteTokens,
        paid.reasoningTokens], [17, 8, 11, 7, 3]);
      assert.deepEqual(paid.modelTokenComponents.priced, {
        totalTokens: 43, inputTokens: 17, outputTokens: 8, cacheReadTokens: 11, cacheWriteTokens: 7
      });
      assert.equal(period.unclassifiedTokens, 0);
      assert.equal(period.sessions['hermes:unknown'].unpricedTokens, 19);
      assert.equal(period.projects.app.unpricedTokens, 19);
    }
  }
  // JS retains unpriced evidence on sessions/projects only after replay.
  // Phase 2 must account explicitly for any gain in aggregate coverage.
  assert.equal(replay.allTime.unpricedTokens, undefined);
  assert.equal(replay.history.summary.unpricedTokens, undefined);
  assert.equal(repriced.allTime.sessions['hermes:paid'].costUsd, 0);
  assert.equal(repriced.allTime.sessions['hermes:paid'].unpricedTokens, undefined);
  const observations = Object.values(archive.history().liveDays[TODAY].observations);
  assert.deepEqual(Object.fromEntries(observations.map(o => [o.modelId, o.pricingRevision])),
    { priced: 'v2', unknown: 'v1', other: 'v1' });
});

test('S8 JS characterization: moving a disabled source leaves Sessions at 130 and History at 250', async t => {
  const archive = createArchiveFixture(t, 'claude,hermes');
  const monday = '2026-03-30';
  const moved = row('moved', 120, { date: monday, cost: 1.2 });
  const peer = row('peer', 10, { client: 'hermes', cost: 0.1 });
  const before = await archive.scan([moved, peer]);
  checkHistory(before.history, { [monday]: 120, [TODAY]: 10 }, 130, 1.3);
  archive.track('hermes');
  const corrected = [{ ...moved, date: TODAY }, peer];
  const disabled = await archive.scan(corrected);
  assert.equal(disabled.allTime.totalTokens, 130);
  assert.equal(disabled.today.totalTokens, 10);
  archive.track('claude,hermes');
  const enabled = await archive.scan(corrected);
  archive.restart();
  for (const scan of [enabled, await archive.scan([])]) {
    checkPeriod(scan.allTime, 130, 1.3, { 'claude:moved': 120, 'hermes:peer': 10 });
    assert.equal(scan.dailySessionPeriods[monday].totalTokens, 0);
    assert.equal(scan.dailySessionPeriods[TODAY].totalTokens, 130);
    // The JS History maximum has no identity tying Monday to Tuesday.
    // Phase 2 should move the 120 once, leaving Monday at 0, Tuesday at
    // 130 and both lifetime projections at 130. Change this golden value
    // only with the intentional reconciliation fix.
    checkHistory(scan.history, { [monday]: 120, [TODAY]: 130 }, 250, 2.5);
  }
});
