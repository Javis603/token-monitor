// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { resolveCompleteHistoryWithDevices } = require('../../src/electron/historySource');
const { mergeHistories, normalizeHistory } = require('../../src/shared/history');
const { isGrokBotSession } = require('../../src/shared/sessionLive');
const { aggregateHistory } = require('../../src/shared/usage');
const { addDays, buildRecapSnapshot, noteYear, shortModelLabel, weighSessions } = require('../../src/electron/renderer/dashboard/recap/model');

const MILLION = 1_000_000;
/** @param {number} actual @param {number} expected */
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6 * Math.max(1, Math.abs(expected)), `${actual} is not ${expected}`);

/** @param {string} date @param {number} tokens @param {any} [extra] */
const day = (date, tokens, extra = {}) => ({ date, tokens, perClient: { codex: { tokens } }, perModel: { 'gpt-6': { tokens } }, ...extra });
/** @param {string} from @param {number} count @param {(i: number) => number} [tokens] */
const run = (from, count, tokens = () => MILLION) => Array.from({ length: count }, (_, i) => day(addDays(from, i), tokens(i)));
/** A local-time session. @param {string} date @param {number} hour @param {any} [extra] */
const session = (date, hour, extra = {}) => ({ title: 'Work', totalTokens: 1000, client: 'codex', projectLabel: 'app', startedAt: new Date(`${date}T${String(hour).padStart(2, '0')}:30:00`).toISOString(), ...extra });

test('an empty or malformed history has no story to tell', () => {
  for (const history of [null, undefined, {}, { daily: 'x' }, { daily: [{ date: 'never', tokens: 5 }, { date: '2026-02-01', tokens: 0 }] }]) {
    const snap = buildRecapSnapshot(history, { todayKey: '2026-12-06' });
    assert.equal(snap.hasData, false);
    assert.deepEqual(snap.chapterIds, []);
  }
});

test('model names lose vendor prefixes, date stamps and :latest', () => {
  assert.equal(shortModelLabel('anthropic/claude-opus-4-5-20251101'), 'claude-opus-4-5');
  assert.equal(shortModelLabel('openai/gpt-5.3-codex'), 'gpt-5.3-codex');
  assert.equal(shortModelLabel('qwen3-coder:latest'), 'qwen3-coder');
  assert.equal(shortModelLabel('20250514'), '20250514');
  assert.equal(shortModelLabel(''), '');
});

test('January looks back on the finished year, and then the range is this year', () => {
  const lastYear = run('2025-11-01', 40);
  const settled = { daily: [...lastYear, ...run('2026-01-01', 40)] };
  const opens = (/** @type {string} */ todayKey, /** @type {any} */ history = settled, rangeId = '') => buildRecapSnapshot(history, { todayKey, rangeId });
  for (const todayKey of ['2026-01-01', '2026-01-03', '2026-01-31']) assert.equal(opens(todayKey).rangeId, '2025');
  assert.deepEqual(opens('2026-01-03').availableRanges.map((/** @type {any} */ r) => r.id), ['2026', '2025', 'rolling365']);
  assert.deepEqual([opens('2026-01-20').startDate, opens('2026-01-20').endDate, opens('2026-01-20').activeDays], ['2025-01-01', '2025-12-31', 40]);
  assert.equal(opens('2026-01-20', settled, '2026').rangeId, '2026');
  assert.equal(opens('2026-02-01').rangeId, '2026');
  assert.equal(opens('2026-02-01', settled, '1999').rangeId, '2026');

  // Neither year has a week in it yet, or the new one is only just back at work.
  assert.equal(opens('2026-01-03', { daily: [...run('2025-12-28', 4), ...run('2026-01-01', 3)] }).rangeId, 'rolling365');
  assert.equal(opens('2026-02-03', { daily: [...lastYear, ...run('2026-02-01', 3)] }).rangeId, 'rolling365');

  // One year of history offers nothing to choose between.
  assert.deepEqual(buildRecapSnapshot({ daily: run('2026-03-01', 20) }, { todayKey: '2026-12-06' }).availableRanges, [{ id: '2026', kind: 'year' }]);
  // Rows dated ahead of today are not part of it.
  assert.equal(buildRecapSnapshot({ daily: run('2026-12-01', 10) }, { todayKey: '2026-12-06' }).activeDays, 6);
});

test('a finished year that lost its first days gives way to the last twelve months', () => {
  const contributions = [...run('2025-01-01', 30), ...run('2025-11-01', 40), ...run('2026-01-01', 20)];
  const at = (/** @type {string} */ todayKey, /** @type {boolean} */ oldDevice, rangeId = '') => {
    const { dailyTotals, ...device } = normalizeHistory({ contributions }, { todayKey });
    return buildRecapSnapshot(mergeHistories([oldDevice ? device : { ...device, dailyTotals }], { todayKey }), { todayKey, rangeId });
  };
  const ids = (/** @type {any} */ snap) => snap.availableRanges.map((/** @type {any} */ r) => r.id);

  const full = at('2026-01-20', false);
  assert.deepEqual([full.rangeId, full.totalTokens, ids(full)], ['2025', 70 * MILLION, ['2026', '2025', 'rolling365']]);
  // The detailed days still reach 1 January.
  assert.deepEqual([at('2026-01-03', true).rangeId, at('2026-01-03', true).totalTokens], ['2025', 70 * MILLION]);

  for (const asked of ['', '2025']) {
    const cut = at('2026-01-20', true, asked);
    assert.deepEqual([cut.rangeId, cut.startDate, ids(cut)], ['rolling365', '2025-01-21', ['2026', 'rolling365']]);
    assert.equal(cut.totalTokens, (10 + 40 + 20) * MILLION);
  }
  assert.equal(at('2026-03-01', true).rangeId, '2026');

  // However little those days used, the days themselves are counted too.
  contributions.splice(0, 30, ...run('2025-01-01', 30, () => 100));
  assert.deepEqual(ids(at('2026-01-20', true)), ['2026', 'rolling365']);
  assert.equal(at('2026-01-20', false).activeDays, 70);
});

test('days kept only as totals take their mix from the month', () => {
  const snap = buildRecapSnapshot({
    dailyTotals: [{ date: '2026-02-10', tokens: 300 }, { date: '2026-02-11', tokens: 100 }, { date: '2026-05-01', tokens: 999 }],
    monthly: [{ month: '2026-02', perClient: { codex: { tokens: 300 }, claude: { tokens: 100 } }, perModel: { 'gpt-6': { tokens: 400 } } }],
    // A detailed row replaces the compact one for the same day.
    daily: [{ date: '2026-05-01', tokens: 600, perClient: { claude: { tokens: 600 } }, perModel: { 'claude-x': { tokens: 600 } } }]
  }, { todayKey: '2026-12-06' });
  assert.equal(snap.totalTokens, 1000);
  assert.deepEqual(snap.tools.map((/** @type {any} */ tool) => [tool.id, Math.round(tool.tokens)]), [['claude', 700], ['codex', 300]]);
  assert.deepEqual(snap.models.map((/** @type {any} */ m) => [m.id, Math.round(m.tokens)]), [['claude-x', 600], ['gpt-6', 400]]);
});

test('totals beside detailed days share only what those days leave of the month', () => {
  const snap = buildRecapSnapshot({
    dailyTotals: [{ date: '2026-02-01', tokens: 100 }, { date: '2026-02-20', tokens: 200 }],
    monthly: [{ month: '2026-02', tokens: 300, perClient: { claude: { tokens: 100 }, codex: { tokens: 200 } }, perModel: { opus: { tokens: 100 }, 'gpt-6': { tokens: 150 }, unknown: { tokens: 50 } } }],
    daily: [{ date: '2026-02-01', tokens: 100, perClient: { claude: { tokens: 100 } }, perModel: { opus: { tokens: 100 } } }]
  }, { todayKey: '2026-12-06' });
  assert.deepEqual(snap.tools.map((/** @type {any} */ tool) => [tool.id, tool.tokens]), [['codex', 200], ['claude', 100]]);
  // What the month could not name stays unnamed.
  assert.deepEqual(snap.models.map((/** @type {any} */ m) => [m.id, m.tokens]), [['gpt-6', 150], ['opus', 100]]);
});

test('a month whose names are all spoken for lends none to its other days', () => {
  const mix = { tokens: 100, cost: 1 };
  const snap = buildRecapSnapshot({
    dailyTotals: [{ date: '2026-02-01', tokens: 100 }, { date: '2026-02-20', tokens: 900 }],
    monthly: [{ month: '2026-02', tokens: 1000, cost: 1, perClient: { codex: mix, unknown: { tokens: 900 } }, perModel: { 'gpt-6': mix, unknown: { tokens: 900 } } }],
    daily: [{ date: '2026-02-01', tokens: 100, cost: 1, perClient: { codex: mix }, perModel: { 'gpt-6': mix } }]
  }, { todayKey: '2026-12-06' });
  assert.deepEqual([snap.tools[0].tokens, snap.tools[0].pct], [100, 10]);
  assert.deepEqual([snap.models[0].tokens, snap.models[0].pct], [100, 10]);
});

test('shares are of all usage, named or not', () => {
  const mix = { codex: { tokens: 90 }, claude: { tokens: 10 }, unknown: { tokens: 900 } };
  const snap = buildRecapSnapshot({
    monthly: [{ month: '2026-02', tokens: 2000, perClient: { codex: { tokens: 2000 } }, perModel: { 'gpt-6': { tokens: 2000 } } }],
    daily: [{ date: '2026-02-01', tokens: 1000, perClient: mix, perModel: { 'gpt-6': { tokens: 300 }, unknown: { tokens: 700 } } }, { date: '2026-02-02', tokens: 1000, perClient: mix, perModel: { unknown: { tokens: 1000 } } }]
  }, { todayKey: '2026-12-06' });
  assert.deepEqual(snap.tools.map((/** @type {any} */ tool) => [tool.id, tool.pct]), [['codex', 9], ['claude', 1]]);
  assert.deepEqual(snap.models.map((/** @type {any} */ m) => [m.id, m.pct]), [['gpt-6', 15]]);
});

test('a range with nothing in it is never the one offered', () => {
  const snap = buildRecapSnapshot({ daily: [...run('2024-06-01', 9), ...run('2025-06-01', 9)] }, { todayKey: '2026-12-06' });
  assert.deepEqual([snap.hasData, snap.rangeId], [true, '2025']);
  assert.deepEqual(snap.availableRanges.map((/** @type {any} */ r) => r.id), ['2025', '2024']);
});

test('streak and peak come from the days themselves', () => {
  const daily = [
    ...run('2026-02-01', 12, (i) => (i === 9 ? 50 * MILLION : 5 * MILLION)), day('2026-02-20', 2 * MILLION),
    ...run('2026-03-01', 4, () => 5 * MILLION), ...run('2026-04-01', 2, () => 11 * MILLION)
  ];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' });
  assert.deepEqual(snap.streak, { length: 12, startDate: '2026-02-01', endDate: '2026-02-12' });
  assert.equal(snap.peak.date, '2026-02-10');
  assert.equal(snap.peak.medianTokens, 5 * MILLION);
  close(snap.peak.ratio, 10);
  // The largest whole month that one day still beats.
  assert.deepEqual(snap.peak.beatenMonth, { month: '2026-04', tokens: 22 * MILLION });
});

test('the beaten month is never a partial one', () => {
  const daily = [day('2026-03-30', 1), ...run('2026-04-01', 5), day('2026-04-10', 90 * MILLION), day('2026-05-02', 2)];
  // March began mid-month and May is still running, so neither can be compared.
  assert.equal(buildRecapSnapshot({ daily }, { todayKey: '2026-05-03' }).peak.beatenMonth, null);
});

test('sessions count once, by local start time, without subagents or automated runs', () => {
  const daily = run('2026-06-01', 30);
  const sessions = [
    ...Array.from({ length: 18 }, (_, i) => session(addDays('2026-06-01', i), 21)),
    ...Array.from({ length: 6 }, (_, i) => session('2026-06-01', 9, { title: `Morning ${i}`, totalTokens: 100 * (i + 1) })),
    session('2026-06-03', 3, { isSubagent: true, totalTokens: 9e9 }),
    session('2026-06-03', 3, { groupKind: 'background-review', projectLabel: 'reviews', totalTokens: 24_000 }),
    session('2025-06-03', 3)
  ];
  const snap = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions });
  assert.equal(snap.clock.count, 24);
  // One that only says when it was last used has no hour, but it was a session.
  const undated = session('2026-06-04', 9, { startedAt: undefined, lastUsedAt: new Date('2026-06-04T09:30:00').toISOString() });
  const { sessionCount, clock } = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions: [...sessions, undated] });
  assert.deepEqual([snap.sessionCount, sessionCount, clock.count], [24, 25, 24]);
  assert.equal(snap.clock.peakHour, 21);
  assert.equal(snap.clock.peakCount, 18);
  assert.equal(snap.clock.hours[3], 0);
  assert.equal(snap.clock.bins.reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0), 24);
  // Automated work is still usage in its project.
  assert.deepEqual(snap.projects.top.map((/** @type {any} */ p) => p.name), ['reviews', 'app']);

  // The busiest day lists its largest sessions and counts all of them.
  const peaked = buildRecapSnapshot({ daily: [...run('2026-06-02', 29), day('2026-06-01', 9 * MILLION)] }, { todayKey: '2026-12-06', sessions });
  assert.equal(peaked.peak.sessionCount, 7);
  assert.deepEqual(peaked.peak.sessions.map((/** @type {any} */ s) => s.title), ['Work', 'Morning 5', 'Morning 4', 'Morning 3']);

  assert.equal(buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions: sessions.slice(0, 19) }).clock, null, 'too few sessions to describe a habit');
});

test('automated runs sharing one row count in their own project and year', () => {
  /** @param {string} date @param {string} projectLabel @param {number} totalTokens */
  const review = (date, projectLabel, totalTokens) => session(date, 9, { backgroundReview: true, projectLabel, totalTokens, costUsd: totalTokens / 1000 });
  const groupRows = [review('2026-06-01', 'App', 600), review('2026-06-02', 'Site', 400), review('2025-11-05', 'Old', 5000)];
  // As the session list builds it: the first run's start, and no project once they differ.
  const group = { ...groupRows[0], groupKind: 'background-review', projectLabel: '', totalTokens: 6000, costUsd: 6, groupRows };
  const history = { daily: [...run('2025-11-01', 10), ...run('2026-06-01', 10)] };
  const projects = (/** @type {string} */ rangeId) => buildRecapSnapshot(history, { todayKey: '2026-12-06', rangeId, sessions: [group] }).projects;
  assert.deepEqual(projects('2026').top.map((/** @type {any} */ p) => [p.name, p.tokens]), [['App', 600], ['Site', 400]]);
  assert.deepEqual(projects('2025').top.map((/** @type {any} */ p) => [p.name, p.tokens]), [['Old', 5000]]);
});

test('projects merge by name and never show an id as one', () => {
  const sessions = [
    session('2026-06-01', 9, { projectLabel: 'App', totalTokens: 500 }), session('2026-06-01', 9, { projectLabel: 'app', totalTokens: 100 }),
    session('2026-06-01', 9, { projectLabel: 'site', totalTokens: 200 }), session('2026-06-01', 9, { projectLabel: '', totalTokens: 900 }),
    session('2026-06-01', 9, { projectLabel: '3f2b8c1e-0a4d-4f6b-9c7e-1d2e3f4a5b6c', totalTokens: 200 })
  ];
  const { projects } = buildRecapSnapshot({ daily: run('2026-06-01', 10) }, { todayKey: '2026-12-06', sessions });
  assert.equal(projects.count, 2);
  assert.deepEqual(projects.top.map((/** @type {any} */ p) => [p.name, p.tokens, p.pct]), [['App', 600, 0.006], ['site', 200, 0.002]], 'shares are of all usage');
});

test('the output share only speaks when most of the year is classified', () => {
  const parts = { cacheReadTokens: 900, cacheWriteTokens: 40, outputTokens: 10 };
  const known = run('2026-06-01', 9, () => 1000).map((row) => ({ ...row, ...parts }));
  const { anatomy } = buildRecapSnapshot({ daily: [...known, day('2026-06-10', 1000)] }, { todayKey: '2026-12-06' });
  assert.deepEqual([anatomy.classified, anatomy.read, anatomy.write, anatomy.fresh, anatomy.output], [9000, 8100, 360, 450, 90]);
  close(anatomy.outputPct, 1);
  close(anatomy.cachePct, (8100 / 8910) * 100);
  const patchy = buildRecapSnapshot({ daily: [...known, day('2026-06-10', 9000)] }, { todayKey: '2026-12-06' });
  assert.equal(patchy.anatomy, null);
  assert.ok(!patchy.chapterIds.includes('output'));
});

test('lifetime records are only quoted for the whole history', () => {
  const summary = { activeDaysComplete: true, timeMetrics: { maxConcurrentSessions: 47, longestContinuousMs: 7_200_000 } };
  const daily = run('2026-06-01', 10).map((row) => ({ ...row, activeTimeMs: 3_600_000 }));
  const whole = buildRecapSnapshot({ daily, summary }, { todayKey: '2026-12-06' });
  assert.deepEqual(whole.agent, { hours: 10, maxConcurrent: 47, longestMs: 7_200_000 });
  const partial = buildRecapSnapshot({ daily: [...daily, day('2025-06-01', 5)], summary }, { todayKey: '2026-12-06', rangeId: '2026' });
  assert.deepEqual(partial.agent, { hours: 10, maxConcurrent: 0, longestMs: 0 });
  // A hub without every device's calendar cannot say which year its records fell in.
  const gaps = { daily, summary: { ...summary, activeDaysComplete: false } };
  assert.deepEqual(buildRecapSnapshot(gaps, { todayKey: '2026-12-06' }).agent, { hours: 10, maxConcurrent: 0, longestMs: 0 });
  assert.deepEqual(noteYear(gaps), {});
});

test('the history the app loads keeps the records of its devices', async () => {
  const todayKey = '2026-12-06';
  /** @param {string} deviceId @param {[number, number] | null} records @param {number} [tokens] */
  const device = (deviceId, records, tokens = MILLION) => {
    const daily = run('2026-06-01', 10, () => tokens).map((row) => ({ ...row, activeTimeMs: 3_600_000 }));
    const timeMetrics = records && { maxConcurrentSessions: records[0], longestContinuousMs: records[1] };
    return { deviceId, historyAvailable: true, history: { daily, dailyTotals: daily, monthly: [], summary: { activeDaysComplete: true, ...(timeMetrics ? { timeMetrics } : {}) } } };
  };
  /** @param {any[]} devices */
  const load = async (...devices) => {
    const history = await resolveCompleteHistoryWithDevices({
      hubMode: 'host', embeddedHub: { hub: { getDevices: async () => devices } },
      aggregateHistory: (/** @type {any[]} */ records) => aggregateHistory(records, { todayKey })
    }).then((loaded) => ({ ...loaded.history, deviceHistories: loaded.deviceHistories }));
    const { agent } = buildRecapSnapshot(history, { todayKey });
    return { records: [agent.maxConcurrent, agent.longestMs], noted: noteYear(history)[2026] };
  };
  const alone = await load(device('a', [47, 7_200_000]));
  assert.deepEqual(alone.records, [47, 7_200_000]);
  assert.deepEqual(alone.noted, { lastDay: '2026-06-10', maxConcurrent: 47, longestMs: 7_200_000 });

  // Peaks on two devices need not have met, so they are never added up.
  const pair = [device('a', [47, 7_200_000]), device('b', [6, 9_000_000])];
  assert.deepEqual((await load(...pair)).records, [47, 9_000_000]);
  assert.deepEqual((await load(...pair, device('unused', null, 0))).records, [47, 9_000_000]);
  const older = await load(...pair, device('older', null));
  assert.deepEqual([older.records, older.noted], [[0, 0], undefined], 'a device without them could hold the record');
});

test('a finished year keeps the records noted while it was all there was', () => {
  const metrics = (/** @type {number} */ most, /** @type {number} */ longest) => ({ activeDaysComplete: true, timeMetrics: { maxConcurrentSessions: most, longestContinuousMs: longest } });
  const daily = run('2026-12-22', 10).map((row) => ({ ...row, activeTimeMs: 3_600_000 }));
  const january = [...daily, ...run('2027-01-01', 5)];
  const notes = noteYear({ daily, summary: metrics(47, 7_200_000) });
  assert.deepEqual(notes, { 2026: { lastDay: '2026-12-31', maxConcurrent: 47, longestMs: 7_200_000 } });
  assert.equal(noteYear({ daily, summary: metrics(47, 7_200_000) }, notes), notes, 'nothing new is nothing to save');
  // Once the next year has begun, the figure on hand is no longer that year's.
  assert.equal(noteYear({ daily: january, summary: metrics(60, 9_000_000) }, notes), notes);
  assert.deepEqual(noteYear({ daily }), {});

  const agent = (/** @type {any} */ yearNotes, /** @type {any} */ summary) => buildRecapSnapshot({ daily: january, summary }, { todayKey: '2027-01-05', yearNotes }).agent;
  assert.deepEqual(agent(notes, metrics(60, 9_000_000)), { hours: 10, maxConcurrent: 47, longestMs: 7_200_000 });
  assert.deepEqual(agent(undefined, metrics(60, 9_000_000)), { hours: 10, maxConcurrent: 0, longestMs: 0 });
  // Noted a week before the year ended: only what has not moved since is still certain.
  const early = noteYear({ daily: daily.slice(0, 3), summary: metrics(47, 7_200_000) });
  assert.deepEqual(agent(early, metrics(47, 9_000_000)), { hours: 10, maxConcurrent: 47, longestMs: 0 });
});

test('the subscriptions\' return belongs to its own year and to a gain', () => {
  const history = { daily: [...run('2025-06-01', 20), ...run('2026-06-01', 20)] };
  const value = { multiple: 3.5, paidUsd: 100, usageUsd: 350 };
  const at = (/** @type {string} */ rangeId, /** @type {any} */ v = value) => buildRecapSnapshot(history, { todayKey: '2026-12-06', rangeId, values: { 2026: v } });
  assert.deepEqual(at('2026').value, value);
  assert.ok(at('2026').chapterIds.includes('value'));
  assert.deepEqual(buildRecapSnapshot(history, { todayKey: '2026-12-06', rangeId: '2025', values: { 2025: value } }).value, value);
  for (const snap of [at('2025'), at('rolling365'), at('2026', { ...value, multiple: 0.6 }), at('2026', { ...value, paidUsd: 0 }), at('2026', null)]) {
    assert.equal(snap.value, null);
    assert.ok(!snap.chapterIds.includes('value'));
  }
  // Nine tenths without a price: no cost is shown, so no return on it either.
  const unpriced = { daily: run('2026-06-01', 10).map((/** @type {any} */ row, /** @type {number} */ i) => (i ? { ...row, unpricedTokens: row.tokens } : { ...row, cost: 5 })) };
  assert.equal(buildRecapSnapshot(unpriced, { todayKey: '2026-12-06', values: { 2026: value } }).value, null);
});

test('the relay follows the leading model month by month', () => {
  const lead = (/** @type {string} */ date, /** @type {Record<string, number>} */ mix) => day(date, 100, { perModel: Object.fromEntries(Object.entries(mix).map(([id, tokens]) => [id, { tokens }])) });
  const { relay } = buildRecapSnapshot({
    daily: [lead('2026-01-05', { a: 80, b: 20 }), lead('2026-02-05', { a: 60, b: 40 }), lead('2026-03-05', { a: 10, b: 90 }), lead('2026-04-05', { c: 70, b: 30 }), lead('2026-05-05', { b: 100 })]
  }, { todayKey: '2026-12-06' });
  assert.deepEqual(relay.leaders.map((/** @type {any} */ l) => l.id), ['a', 'a', 'b', 'c', 'b']);
  assert.deepEqual([relay.switches, relay.first, relay.last], [3, 'a', 'b']);
});

test('each axis sits where its own figure puts it', () => {
  const daily = run('2026-06-01', 20).map((row) => ({ ...row, perClient: { codex: { tokens: 700_000 }, claude: { tokens: 300_000 } } }));
  const nights = Array.from({ length: 8 }, (_, i) => session(addDays('2026-06-01', i), 23, { subagentCount: 2 }));
  const days = Array.from({ length: 16 }, (_, i) => session(addDays('2026-06-01', i), 14));
  const { axes } = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions: [...nights, ...days] });
  const by = Object.fromEntries(axes.map((/** @type {any} */ axis) => [axis.id, axis]));
  // Eight of 24 hours count as night, so a third of sessions is the midpoint.
  close(by.time.position, 0.5);
  close(by.focus.position, 0.7);
  assert.equal(by.focus.pole, 'focused');
  close(by.pace.value, 10);
  assert.equal(by.pace.pole, 'steady');
  // Those few thousand tokens cannot say who did a year of millions.
  assert.equal(by.crew, undefined);
  /** What each session used, and one automated run beside them. @param {number} each @param {number} [run] */
  const crew = (each, run = 0) => {
    const sessions = [...nights, ...days].map((row) => ({ ...row, totalTokens: each }));
    if (run) sessions.push(session('2026-06-01', 3, { totalTokens: run, backgroundReview: true }));
    return buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions }).axes.find((/** @type {any} */ axis) => axis.id === 'crew');
  };
  // Forked sessions can add up to more than the range did.
  close(crew(MILLION).position, 1 / 3);
  assert.equal(crew(MILLION).pole, 'solo');
  close(crew(800_000).value, 32);
  assert.equal(crew(600_000), undefined);
  close(crew(600_000, 5_600_000).value, 24);
  // A few days and sessions support only the axis that needs neither.
  assert.deepEqual(buildRecapSnapshot({ daily: run('2026-06-01', 5) }, { todayKey: '2026-12-06' }).axes.map((/** @type {any} */ a) => a.id), ['focus']);
  // Usage nobody can be named for says nothing about how many tools there were.
  for (const [named, ids] of /** @type {Array<[number, string[]]>} */ ([[0, []], [100, []], [790, []], [800, ['focus']]])) {
    const few = run('2026-06-01', 5).map((row) => ({ ...row, tokens: 1000, perClient: { codex: { tokens: named }, unknown: { tokens: 1000 - named } } }));
    assert.deepEqual(buildRecapSnapshot({ daily: few }, { todayKey: '2026-12-06' }).axes.map((/** @type {any} */ a) => a.id), ids, `${named} of 1000 named`);
  }
});

test('devices are named and share the range\'s usage', () => {
  const snap = buildRecapSnapshot({
    daily: run('2026-06-01', 10),
    deviceHistories: [
      { deviceId: 'a', history: { daily: run('2026-06-01', 2) } }, { deviceId: 'b', history: { daily: run('2026-06-01', 8) } },
      { deviceId: 'old', history: { daily: run('2025-06-01', 8) } }
    ]
  }, { todayKey: '2026-12-06', deviceNames: { b: 'Studio' } });
  assert.deepEqual(snap.devices.map((/** @type {any} */ d) => [d.name, Math.round(d.pct)]), [['Studio', 80], ['a', 20]]);
});

test('a chapter appears only when its evidence does', () => {
  const ids = (/** @type {any} */ history, /** @type {any} */ options = {}) => buildRecapSnapshot(history, { todayKey: '2026-12-06', ...options }).chapterIds;
  assert.deepEqual(ids({ dailyTotals: [{ date: '2026-06-01', tokens: 10 }] }), ['open', 'year', 'finale']);
  // One tool has nothing to show in a few days, and even days have no peak.
  assert.deepEqual(ids({ daily: run('2026-06-01', 3) }), ['open', 'year', 'finale']);
  assert.deepEqual(ids({ daily: run('2026-06-01', 7) }), ['open', 'year', 'tools', 'finale']);
  assert.deepEqual(ids({ daily: run('2026-06-01', 7, (i) => (i === 3 ? 2 * MILLION : MILLION)) }), ['open', 'year', 'tools', 'peak', 'finale']);
  const rich = run('2026-06-01', 30).map((row, i) => ({
    ...row, tokens: i === 9 ? 3 * MILLION : row.tokens, cost: 2, activeTimeMs: 3_600_000, cacheReadTokens: 900_000, outputTokens: 5000, perModel: { [i < 15 ? 'a' : 'b']: { tokens: row.tokens } }
  }));
  const sessions = Array.from({ length: 24 }, (_, i) => session(addDays('2026-06-01', i), 10, { projectLabel: i % 2 ? 'app' : 'site' }));
  assert.deepEqual(ids({ daily: rich }, { sessions, values: { 2026: { multiple: 2, paidUsd: 10, usageUsd: 20 } } }),
    ['open', 'year', 'agent', 'tools', 'models', 'clock', 'peak', 'projects', 'output', 'value', 'finale']);
});

/** A day with one model at one price per million. @param {string} date @param {number} tokens @param {string} model @param {number | null} price */
const priced = (date, tokens, model, price) => {
  const cost = price === null ? 0 : (tokens * price) / 1e6;
  const entry = { tokens, cost, ...(price === null ? { unpricedTokens: tokens } : {}) };
  return { date, tokens, cost, ...(price === null ? { unpricedTokens: tokens } : {}), perClient: { codex: entry }, perModel: { [model]: entry } };
};

test('cost knows its price, its dearest day and who spent it', () => {
  const { cost, tools, models } = buildRecapSnapshot({
    daily: [priced('2026-02-03', 10 * MILLION, 'old', 3), priced('2026-03-03', 10 * MILLION, 'old', 2), priced('2026-06-03', 60 * MILLION, 'new', 0.5), priced('2026-06-04', 20 * MILLION, 'new', 0.5)]
  }, { todayKey: '2026-12-06' });
  close(cost.total, 90);
  close(cost.perMillion, 0.9);
  assert.equal(cost.unpricedPct, 0);
  // The dearest day is not one of the busiest.
  assert.deepEqual(cost.dearest, { date: '2026-02-03', cost: 30 });
  assert.deepEqual([cost.range.high.month, cost.range.low.month], ['2026-02', '2026-06']);
  close(cost.range.low.perMillion, 0.5);
  assert.deepEqual(tools.map((/** @type {any} */ tool) => [tool.id, tool.cost]), [['codex', 90]]);
  assert.deepEqual(models.map((/** @type {any} */ m) => [m.id, m.cost]), [['new', 40], ['old', 50]]);
  // Prices that hardly moved are not a story.
  const range = (/** @type {any[]} */ daily) => buildRecapSnapshot({ daily }, { todayKey: '2026-12-06' }).cost.range;
  assert.equal(range([priced('2026-12-01', MILLION, 'a', 1)]), null);
  assert.equal(range([priced('2026-10-01', MILLION, 'a', 1), priced('2026-11-01', MILLION, 'a', 1.1)]), null);
});

test('usage without a price is never counted as free', () => {
  const cost = (/** @type {number} */ free, /** @type {number} */ paid) => {
    const snap = buildRecapSnapshot({ daily: [priced('2026-06-01', free * MILLION, 'local', null), priced('2026-06-02', paid * MILLION, 'gpt', 2)] }, { todayKey: '2026-12-06' });
    return snap.cost;
  };
  const most = cost(10, 90);
  close(most.unpricedPct, 10);
  close(most.perMillion, 2);
  assert.equal(cost(30, 70), null, 'too much is missing for a total');
  assert.equal(cost(10, 0), null);
  assert.equal(cost(0, 0.001), null, 'less than a cent');

  // Days kept only as totals do not say what had no price, but their month does.
  const kept = (/** @type {number} */ unpricedTokens) => buildRecapSnapshot({
    dailyTotals: [{ date: '2026-02-01', tokens: 60 * MILLION, cost: 12 }, { date: '2026-02-02', tokens: 40 * MILLION, cost: 8 }],
    monthly: [{ month: '2026-02', tokens: 100 * MILLION, cost: 20, unpricedTokens, perClient: { codex: { tokens: 100 * MILLION, cost: 20 } } }]
  }, { todayKey: '2026-12-06' }).cost;
  assert.equal(kept(90 * MILLION), null);
  close(kept(10 * MILLION).unpricedPct, 10);
});

test('projects and hours never add up to more than the year', () => {
  // A forked session carries its parent's history, so session books run over.
  const sessions = Array.from({ length: 24 }, (_, i) => session(addDays('2026-06-01', i), 10, { projectLabel: i % 3 ? 'app' : 'site', totalTokens: 2 * MILLION, costUsd: 4 }));
  const daily = Array.from({ length: 24 }, (_, i) => priced(addDays('2026-06-01', i), MILLION, 'gpt', 2));
  const { projects, clock, cost, totalTokens } = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions });
  close(projects.top.reduce((/** @type {number} */ s, /** @type {any} */ p) => s + p.tokens, 0), totalTokens);
  close(projects.top.reduce((/** @type {number} */ s, /** @type {any} */ p) => s + p.cost, 0), cost.total);
  close(projects.top[0].pct, 100 * (16 / 24));
  close(clock.peakCost, cost.total);
  // Books that fall short are left as they are.
  const partial = buildRecapSnapshot({ daily }, { todayKey: '2026-12-06', sessions: sessions.map((s) => ({ ...s, totalTokens: 10, costUsd: 0.1 })) });
  close(partial.projects.totalTokens, 240);
  close(partial.projects.top[0].pct, 100 * (160 / totalTokens));
  close(partial.clock.peakCost, 2.4);
});

test('sessions are weighed for the device on show without building their rows', () => {
  const own = (/** @type {string} */ deviceId, /** @type {number} */ totalTokens) => ({ totalTokens, sourceDevice: { deviceId } });
  const stats = {
    localDeviceId: 'mac',
    periods: { allTime: { sessions: { a: { totalTokens: 10 }, b: own('mac', 20), c: own('pc', 400) } } },
    nativeSessions: { allTime: { d: { totalTokens: 1 } } }
  };
  assert.deepEqual(weighSessions(stats, 'all'), [4, 431]);
  assert.deepEqual(weighSessions(stats, 'mac'), [3, 31], 'one without a device was made here');
  assert.deepEqual(weighSessions(stats, 'pc'), [1, 400]);
  assert.deepEqual(weighSessions(null, 'all'), [0, 0]);
  // Runs nobody began outnumber the rest, and would hide twice as many sessions as before.
  const automated = {
    review: { totalTokens: 2, sessionKind: 'background-review' }, part: { totalTokens: 1, parentSessionId: 'a' }, remote: { totalTokens: 2, t3ParentThreadId: 'a' },
    'cursor:sand-subagent-1': { client: 'cursor', totalTokens: 5 }
  };
  assert.deepEqual(weighSessions({ periods: { allTime: { sessions: { a: { totalTokens: 10 }, ...automated } } } }, 'all', isGrokBotSession), [1, 20]);
});
