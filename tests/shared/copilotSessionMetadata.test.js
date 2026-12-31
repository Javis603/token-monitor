'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { runningSessionSummary } = require('../../src/electron/renderer/edgeDock/presentation');
const { collectUsageOnce } = require('../../src/shared/collector');
const { localDayKey } = require('../../src/shared/history');
const { RUNNING_WINDOW_MS, sessionActivityState } = require('../../src/shared/sessionLive');
const { applySessionMetadata } = require('../../src/shared/sessionMetadata');

const ID = 'session-1';
const KEY = 'copilot:' + ID;
const NOW = Date.parse('2026-12-30T12:00:00Z');
const lastUsedAt = new Date(NOW - 4 * 60_000).toISOString();
const start = { type: 'assistant.turn_start', data: { turnId: '1' } };
const end = { type: 'assistant.turn_end', data: { turnId: '1' } };

function fixture(t, { custom = false, legacy = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-copilot-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, custom ? 'custom' : '.copilot');
  const env = custom ? { COPILOT_HOME: root } : {};
  const file = path.join(root, 'session-state', legacy ? ID + '.jsonl' : path.join(ID, 'events.jsonl'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  function append(...events) {
    fs.appendFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  }
  function read(deps = {}, row = {}) {
    const session = { client: 'copilot', sessionId: ID, lastUsedAt, ...row };
    const today = { sessions: { ['copilot:' + session.sessionId]: session } };
    applySessionMetadata({ today }, home, { now: NOW, env, ...deps });
    return session;
  }
  return { home, file, env, append, read };
}

test('Copilot CLI completion and the next turn reach the running count and anchored periods without new usage', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const { home, env, append } = fixture(t);
  append({ type: 'session.start', data: { sessionId: ID } }, start, end,
    { type: 'session.usage_checkpoint' }, { type: 'hook.end' });
  const options = {
    clients: 'copilot', homeDir: home, env, now: new Date(NOW), limitsEnabled: false, historyEnabled: false,
    runTokscale: async () => ({ entries: [{ client: 'copilot', sessionId: ID, lastUsedAt, model: 'gpt-5', input: 10, output: 5 }] }),
    collectWslUsage: async () => ({ bundle: { today: {}, month: {}, allTime: {} }, detected: [] })
  };
  const full = await collectUsageOnce(options);
  const row = full.today.sessions[KEY];
  assert.equal(sessionActivityState(row, NOW), 'ended');
  assert.equal(runningSessionSummary([row], NOW).count, 0);

  append({ type: 'assistant.turn_start', data: { turnId: '2' } });
  const todayOnlyAnchor = {
    dateKey: localDayKey(new Date(NOW)), today: full.today, month: full.month, allTime: full.allTime,
    todayPartitions: { copilot: full.today }
  };
  const warm = await collectUsageOnce({ ...options, todayOnlyAnchor });
  for (const period of [warm.today, warm.month, warm.allTime]) {
    const session = period.sessions[KEY];
    assert.equal(session.turnEnded, false);
    assert.equal(session.lastUsedAt, lastUsedAt);
    assert.equal(runningSessionSummary([session], NOW).count, 1);
    assert.equal(period.totalTokens, 15);
  }
});

test('Copilot abort and shutdown close the turn even with trailing usage or a torn write', t => {
  for (const type of ['abort', 'session.shutdown']) {
    const { append, read, file } = fixture(t);
    append(start, { type }, { type: 'session.usage_record' });
    fs.appendFileSync(file, '{"type":"assistant.turn_start"');
    assert.equal(read().turnEnded, true, type);
  }
});

test('Copilot subagent and replay events do not change the main turn', t => {
  const { append, read } = fixture(t);
  append(start, { ...end, agentId: 'child' }, { ...end, data: { parentToolCallId: 'tool' } });
  assert.equal(read().turnEnded, false);
  append(end, { ...start, checkpoint: true }, { ...start, agentId: 'child' });
  assert.equal(read().turnEnded, true);
});

test('Copilot finds the last complete boundary around large tool and hook events', t => {
  const { append, read, file } = fixture(t);
  const data = { output: 'x'.repeat(300 * 1024) };
  append(start, { type: 'tool.execution_complete', data }, end, { type: 'hook.end', data });
  assert.equal(read().turnEnded, true);
  // Split the boundary across the two newest read blocks.
  append(start);
  fs.appendFileSync(file, ' '.repeat(64 * 1024 - 12) + '\n');
  assert.equal(read().turnEnded, false);
  fs.appendFileSync(file, JSON.stringify(end));
  assert.equal(read().turnEnded, true);
});

test('Copilot does not use a journal that declares a different session ID', t => {
  const { append, read } = fixture(t);
  append({ type: 'session.start', data: { sessionId: 'another-session' } }, end);
  assert.equal(read().turnEnded, undefined);
});

test('Copilot respects COPILOT_HOME and keeps scoped homes separate', t => {
  const { append, read } = fixture(t, { custom: true, legacy: true });
  append(end);
  assert.equal(read().turnEnded, true);
  assert.equal(read({ scopedHome: true }).turnEnded, undefined);
});

test('Copilot keeps the recency fallback when the CLI transcript gives no reliable boundary', t => {
  const { append, read, file } = fixture(t);
  assert.equal(read().turnEnded, undefined);
  append({ type: 'session.usage_checkpoint', data: { type: 'assistant.turn_end' } });
  assert.equal(sessionActivityState(read(), NOW), 'running');
  const metadataCache = new Map();
  append(end);
  assert.equal(read({ metadataCache }).turnEnded, true);
  fs.writeFileSync(file, 'corrupt\n');
  assert.equal(read({ metadataCache, retryMisses: true }).turnEnded, undefined);
  // A targeted scan of another client can reuse a decorated Copilot row.
  const retained = read({}, { turnEnded: true });
  assert.equal(retained.turnEnded, undefined);
  assert.equal(sessionActivityState(retained, NOW), 'running');
});

test('Copilot only reads recent sessions with a safe session ID', t => {
  const { append, read } = fixture(t);
  append(end);
  const old = new Date(NOW - RUNNING_WINDOW_MS - 1).toISOString();
  assert.equal(read({}, { lastUsedAt: old }).turnEnded, undefined);
  assert.equal(read({}, { sessionId: 'other/../' + ID }).turnEnded, undefined);
});
