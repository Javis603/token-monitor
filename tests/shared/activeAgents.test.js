'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const sessionLive = require('../../src/shared/sessionLive');
const activeAgents = require('../../src/shared/activeAgents');
const { modelVendorFor } = require('../../src/electron/renderer/usageCharts');

const now = Date.parse('2026-11-30T08:00:00.000Z');
const at = (msAgo) => new Date(now - msAgo).toISOString();

test('active agents count every running session across the rate periods', () => {
  const local = { sessions: {
    'claude:a': { client: 'claude', lastUsedAt: at(5_000), turnEnded: false, models: { 'claude-opus-4-1': 900 } },
    'codex:b': { client: 'codex', lastUsedAt: at(2_000), latestModel: 'gpt-5-codex', models: { 'gpt-5-codex': 10 } },
    'codex:c': { client: 'codex', lastUsedAt: at(1_000), turnEnded: true, models: { 'gpt-5': 10 } },
    'claude:old': { client: 'claude', lastUsedAt: at(sessionLive.RUNNING_WINDOW_MS + 1), models: { 'claude-sonnet-4': 1 } },
    'codex:wait': { client: 'codex', lastUsedAt: at(1_000), waitingForInput: true, models: { 'gpt-5': 1 } }
  } };
  const remote = { sessions: {
    'cursor:sand-subagent-1': { client: 'cursor', sessionId: 'sand-subagent-1', lastUsedAt: at(3_000), turnEnded: false, models: { 'grok-bot-default': 5 } },
    'cursor:sand-subagent-2': { client: 'cursor', sessionId: 'sand-subagent-2', lastUsedAt: at(3_000), models: { 'grok-bot-default': 5 } }
  } };
  const summary = activeAgents.activeAgentSummary([{ id: 'local', period: local }, { id: 'device:mini', period: remote }], now);
  // Running only: ended, waiting, idle and a finished bot run are excluded.
  assert.equal(summary.count, 3);
  assert.deepEqual(summary.agents, [
    { client: 'claude', model: 'claude-opus-4-1', grokBot: false },
    { client: 'codex', model: 'gpt-5-codex', grokBot: false },
    { client: 'cursor', model: 'grok-bot-default', grokBot: true }
  ]);
  assert.ok(summary.changeAt > now);
  assert.equal(activeAgents.activeAgentSummary([], now).count, 0);
  assert.equal(activeAgents.activeAgentSummary([{ id: 'x', period: local }], now, { max: 1 }).agents.length, 1);
});

test('active agent marks group by model vendor and fall back to the tool mark', () => {
  const marks = activeAgents.activeAgentMarks([
    { client: 'claude', model: 'claude-opus-4-1' },
    { client: 'cursor', model: 'claude-sonnet-4' },
    { client: 'codex', model: 'gpt-5-codex' },
    { client: 'cursor', model: 'grok-bot-default', grokBot: true },
    { client: 'opencode', model: null },
    { client: 'mystery', model: 'unknown-model-x' }
  ], modelVendorFor, (id) => ['claude', 'codex', 'cursor', 'xai', 'grok', 'opencode', 'thirdparty'].includes(id));
  assert.deepEqual(marks.map(m => [m.id, m.count]), [
    ['claude', 2], ['codex', 1], ['opencode', 1], ['thirdparty', 1], ['xai', 1]
  ]);
  assert.deepEqual(marks[0].models, ['claude-opus-4-1', 'claude-sonnet-4']);
});

test('the liveRate resource and the Activity card share one active-agent reading', () => {
  const liveRate = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'plugins', 'liveRate.js'), 'utf8');
  assert.match(liveRate, /activeAgentSummary\(entries, now/);
  const app = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'app.js'), 'utf8');
  assert.match(app, /TokenMonitorActiveAgents\.activeAgentSummary\(entries, now/);
  // Renderer device records have no sessions; the card reads today's aggregate.
  assert.match(app, /state\.stats\?\.periods\?\.today;\n  const entries = today/);
  assert.match(app, /renderActivityAgents\(contributionSummary\)/);
  // Repainted in place, so the reconciler must treat it as an island.
  assert.match(app, /contributionSummary\.dataset\.domIsland = 'activity-agents';/);
  // The year total is no longer the visible headline.
  assert.doesNotMatch(app, /contributionSummary\.textContent = contribution\.summary/);
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.indexOf('shared/sessionLive.js') < html.indexOf('shared/activeAgents.js'));
  assert.ok(html.indexOf('shared/activeAgents.js') < html.indexOf('app.js'));
});
