// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { collectUsageOnce, localTodayKey } = require('../../src/shared/collector');
const { sessionModelMatches } = require('../../src/shared/plugins/businessData');
const { applyPeriodDelta, extractUsageFromTokscale } = require('../../src/shared/usage');

/** @param {number} day @param {number} hour */
const at = (day, hour) => new Date(2026, 10, day, hour).toISOString();

/** @param {string} model @param {number} units @param {number} day @param {number} hour */
function entry(model, units, day, hour) {
  return {
    client: 'codex', sessionId: 'task', model, provider: `provider-${model}`,
    input: units * 4, output: units * 2, reasoning: units, cacheRead: units, cacheWrite: units,
    cost: units / 4, messageCount: units, startedAt: at(day, hour - 1), lastUsedAt: at(day, hour),
    performance: { timedTokens: units * 8, timedOutputTokens: units, totalDurationMs: units * 200 }
  };
}

test('a corrected session matches a rescan and only keeps models still used in that period', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-session-delta-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const now = new Date(2026, 10, 15, 12);
  const options = {
    homeDir, now, clients: 'codex', allTimeSince: '2024-01-01', deviceId: 'fixture',
    codexLocalUsageEnabled: false, historyEnabled: false, limitsEnabled: false, projectsEnabled: false
  };
  // The model being corrected also has genuine usage last month in the same session.
  const lastMonth = entry('original', 4, 0, 12);
  const earlier = entry('other', 5, 10, 14);
  const initial = entry('original', 8, 15, 9);
  const replacement = entry('replacement', 3, 15, 11);
  /** @param {boolean} corrected */
  function metadata(corrected) {
    const observation = {
      title: corrected ? 'Renamed' : 'Initial', latestModel: corrected ? 'replacement' : 'original',
      reasoningEffort: corrected ? 'low' : 'high', turnEnded: !corrected, waitingForInput: !corrected,
      contextTokens: corrected ? 300 : 10000, contextWindow: corrected ? 32000 : 64000
    };
    return { sessionMetadataResolvers: new Map([['codex', () => new Map([['task', observation]])]]) };
  }
  /** @param {boolean} corrected */
  function scan(corrected) {
    const row = corrected ? replacement : initial;
    return {
      ...options, sessionMetadataDeps: metadata(corrected),
      runTokscale: async () => assert.fail('expected one windowed scan'),
      runTokscaleWindows: async () => ({
        today: { entries: [row] }, month: { entries: [earlier, row] },
        allTime: { entries: [lastMonth, earlier, row] }
      })
    };
  }
  let anchor;
  await collectUsageOnce({
    ...scan(false),
    /** @param {{ windowsPeriods: object, sessionIdentityVersion: number }} snapshot */
    onAnchorComputed({ windowsPeriods, sessionIdentityVersion }) {
      anchor = { dateKey: localTodayKey(now), sessionIdentityVersion, ...windowsPeriods };
    }
  });
  assert.ok(anchor);
  const before = JSON.stringify(anchor);
  /** @type {string[][]} */
  const calls = [];
  const watch = await collectUsageOnce({
    ...options, todayOnlyAnchor: anchor, sessionMetadataDeps: metadata(true),
    /** @param {{ flags: string[] }} request */
    async runTokscale({ flags }) {
      calls.push(flags);
      return { entries: [replacement] };
    }
  });
  const rescan = await collectUsageOnce(scan(true));
  assert.deepEqual(calls, [['--today']]);
  assert.equal(sessionModelMatches(watch.month.sessions['codex:task'], 'original'), false);
  assert.equal(sessionModelMatches(watch.allTime.sessions['codex:task'], 'original'), true);
  for (const period of ['today', 'month', 'allTime']) {
    assert.deepEqual(watch[period].sessions, rescan[period].sessions, period);
  }
  assert.equal(JSON.stringify(anchor), before);
});

test('removing the last model drops its components but preserves explicitly reported zeroes', () => {
  const anchor = extractUsageFromTokscale({ entries: [entry('original', 4, 15, 9)] });
  const fresh = extractUsageFromTokscale({ entries: [{ ...entry('', 4, 15, 11), provider: '' }] });
  const key = 'codex:task';
  const session = applyPeriodDelta(anchor, fresh, anchor).sessions[key];
  assert.deepEqual(session.models, {});
  assert.deepEqual(session.providers, {});
  assert.deepEqual(session.modelCosts, {});
  assert.equal(Object.hasOwn(session, 'modelTokenComponents'), false);

  const row = {
    client: 'codex', sessionId: 'task', totalTokens: 0,
    models: { original: 0 }, providers: { 'provider-original': 0 }, modelCosts: { original: 0 }
  };
  const explicit = applyPeriodDelta(anchor, { sessions: { [key]: row } }, anchor).sessions[key];
  assert.deepEqual(explicit.models, row.models);
  assert.deepEqual(explicit.providers, row.providers);
  assert.deepEqual(explicit.modelCosts, row.modelCosts);
});
