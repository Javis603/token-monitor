'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { readCodexSideChatParents, projectCodexSideChatStats, projectCodexSideChatSessions } = require('../../src/electron/codexSideChats');
const { groupSessionRows, sessionRowsForPeriod } = require('../../src/electron/renderer/sessionRows');

const parent = '12345678-0000-4000-8000-000000000001';
const child = '12345678-0000-4000-8000-000000000002';
const fork = '12345678-0000-4000-8000-000000000003';
const agent = '12345678-0000-4000-8000-000000000004';

test('groups saved side chats with the parent without changing token or cost totals', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-side-chats-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, 'state_5.sqlite');
  const oldPath = path.join(directory, 'state_4.sqlite');
  const db = new DatabaseSync(dbPath);
  const oldDb = new DatabaseSync(oldPath);
  oldDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY)');
  oldDb.close();
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, attached_thread_parent_id TEXT, forked_from_id TEXT)');
  const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?)');
  insert.run(child, parent, parent);
  insert.run(fork, null, parent);
  db.close();

  const parents = readCodexSideChatParents({ dbPaths: [oldPath, dbPath] });
  assert.deepEqual([...parents], [[child, parent]]);
  const makeSession = (sessionId, nativeSessionId, totalTokens, costUsd) =>
    ({ client: 'codex', sessionId, nativeSessionId, totalTokens, costUsd });
  const sessions = Object.freeze({
    'codex:main-1': makeSession('main-1', parent, 100, 0.125),
    'codex:main-2': makeSession('main-2', parent, 50, 0.25),
    'codex:child': Object.freeze(makeSession('child', child, 40, 0.5)),
    'codex:fork': makeSession('fork', fork, 17, 0.25),
    'codex:agent': { ...makeSession('agent', agent, 15, 0.125), parentSessionId: 'main-2' }
  });
  const period = { sessions, totalTokens: 222, costUsd: 1.25 };
  const stats = { periods: { month: period, today: { sessions: { 'codex:child': sessions['codex:child'] } } } };
  const projected = projectCodexSideChatStats(stats, parents, { local: true });
  const month = projected.periods.month;

  assert.strictEqual(projected.periods.today, stats.periods.today);
  assert.equal(sessions['codex:child'].parentSessionId, undefined);
  assert.strictEqual(month.sessions['codex:fork'], sessions['codex:fork']);
  assert.equal(month.totalTokens, period.totalTokens);
  assert.equal(month.costUsd, period.costUsd);

  const rows = groupSessionRows(sessionRowsForPeriod(month));
  const group = rows.find(row => row.sideChatCount > 0);
  assert.equal(group.sideChatCount, 1);
  assert.equal(group.subagentCount, 1);
  assert.deepEqual(Object.fromEntries(group.groupRows.map(row => [row.key, row.groupRole])), {
    'session:codex:main-1': 'main', 'session:codex:main-2': 'main',
    'session:codex:child': 'side-chat', 'session:codex:agent': 'subagent'
  });
  assert.equal(rows.reduce((total, row) => total + row.value, 0), period.totalTokens);
  assert.equal(rows.reduce((total, row) => total + row.cost, 0), period.costUsd);
});

test('links synced rows only when the catalog belongs to both session records', () => {
  const parents = new Map([[child, parent]]);
  const main = { client: 'codex', sessionId: 'main', nativeSessionId: parent, sourceDevice: { deviceId: 'local' } };
  const secondary = { client: 'codex', sessionId: 'child', nativeSessionId: child, sourceDevice: { deviceId: 'local' } };
  const sessions = { 'codex:main': main, 'codex:child': secondary };
  const options = { deviceId: 'local' };
  const projected = projectCodexSideChatSessions(sessions, parents, options);
  assert.equal(projected['codex:child'].parentSessionId, main.sessionId);

  for (const sourceDevice of [{ deviceId: 'remote' }, { ambiguous: true }, undefined]) {
    const foreign = { ...sessions, 'codex:main': { ...main, sourceDevice } };
    assert.strictEqual(projectCodexSideChatSessions(foreign, parents, options), foreign);
  }
});
