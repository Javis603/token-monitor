'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const vm = require('node:vm');
const { readCodexSideChatParents, projectCodexSideChatStats, projectCodexSideChatSessions } = require('../../src/electron/codexSideChats');
const { groupSessionRows, sessionRowsForPeriod } = require('../../src/electron/renderer/sessionRows');
const { recentSessionRows, waitingSessionSummary } = require('../../src/electron/renderer/edgeDock/presentation');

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

  assert.equal(projected.periods.today.sessions['codex:child'].sideChatParentId, parent);
  assert.equal(groupSessionRows(sessionRowsForPeriod(projected.periods.today)).length, 1);
  assert.equal(sessions['codex:child'].sideChatParentId, undefined);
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

test('a saved side chat and a remotely delegated task keep distinct roles in the same group', () => {
  const local = { deviceId: 'local' };
  const remote = { deviceId: 'remote' };
  const rows = groupSessionRows(sessionRowsForPeriod({ sessions: {
    'codex:main': { client: 'codex', sessionId: 'main', nativeSessionId: parent,
      t3ThreadId: 'parent-thread', sourceDevice: local, totalTokens: 100 },
    'codex:child': { client: 'codex', sessionId: 'child', nativeSessionId: child,
      sideChatParentId: parent, sourceDevice: local, totalTokens: 40 },
    'codex:agent': { client: 'codex', sessionId: 'agent', nativeSessionId: agent,
      t3ParentThreadId: 'parent-thread', sourceDevice: remote, totalTokens: 15 }
  } }));

  assert.equal(rows.length, 1);
  const [group] = rows;
  assert.equal(group.value, 155);
  assert.equal(group.sideChatCount, 1);
  assert.equal(group.subagentCount, 1);
  assert.deepEqual(Object.fromEntries(group.groupRows.map(row => [row.key, row.groupRole])), {
    'session:codex:main': 'main', 'session:codex:child': 'side-chat', 'session:codex:agent': 'subagent'
  });
});

test('links synced rows only when the catalog belongs to both session records', () => {
  const parents = new Map([[child, parent]]);
  const main = { client: 'codex', sessionId: 'main', nativeSessionId: parent, sourceDevice: { deviceId: 'local' } };
  const secondary = { client: 'codex', sessionId: 'child', nativeSessionId: child, sourceDevice: { deviceId: 'local' } };
  const sessions = { 'codex:main': main, 'codex:child': secondary };
  const options = { deviceId: 'local' };
  const projected = projectCodexSideChatSessions(sessions, parents, options);
  assert.equal(projected['codex:child'].sideChatParentId, parent);

  // A later page can replace the parent's provenance after we added the
  // reference. The renderer must use the ownership it sees at grouping time.
  main.totalTokens = 20;
  secondary.totalTokens = 10;
  const local = projectCodexSideChatSessions(sessions, parents, options);
  assert.equal(groupSessionRows(sessionRowsForPeriod({ sessions: local }))[0].sideChatCount, 1);
  for (const sourceDevice of [{ deviceId: 'remote' }, { ambiguous: true }, undefined]) {
    const foreign = { ...local, 'codex:main': { ...main, sourceDevice } };
    const rows = groupSessionRows(sessionRowsForPeriod({ sessions: foreign }));
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => !row.groupRows));
  }
});


test('groups a visible native-only side chat before its first usage scan', () => {
  const main = { client: 'codex', sessionId: 'main', nativeSessionId: parent, totalTokens: 25, costUsd: 0.125 };
  const pending = { client: 'codex', sessionId: 'child', nativeSessionId: child, totalTokens: 0, tokenDataUnavailable: true,
    lastUsedAt: new Date().toISOString() };
  const snapshot = { periods: { today: { sessions: { 'codex:main': main } } },
    nativeSessions: { today: { 'codex:child': pending } } };
  const projected = projectCodexSideChatStats(snapshot, new Map([[child, parent]]), { local: true });
  const rows = groupSessionRows(sessionRowsForPeriod(projected.periods.today, { nativeSessions: projected.nativeSessions.today }));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].groupRows[1].groupRole, 'side-chat');
  assert.equal(rows[0].groupRows[1].tokenDataUnavailable, true);
  assert.equal(rows[0].value, main.totalTokens);
  assert.equal(rows[0].cost, main.costUsd);
});

test('lazy views reuse catalog evidence from their accounting snapshot', () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const start = source.indexOf('const codexSideChatCatalogs =');
  const end = source.indexOf('// Every input besides', start);
  let current = new Map([[child, parent]]);
  const settings = { customScanPaths: { codex: [] } };
  const parentsFor = vm.runInNewContext(source.slice(start, end) + '\ndesktopCodexSideChatParents;', {
    settings,
    codexSideChatCatalogState: () => ({ dbPaths: [], stamp: 'fixture' }),
    readCodexSideChatParents: () => current
  });
  const oldSnapshot = {};
  assert.equal(parentsFor(oldSnapshot).get(child), parent);
  current = new Map([[child, fork]]);
  assert.equal(parentsFor(oldSnapshot).get(child), parent);
  assert.equal(parentsFor({}).get(child), fork);
  settings.customScanPaths = { codex: ['/another-home'] };
  assert.equal(parentsFor(oldSnapshot).get(child), fork);
});


test('a catalog-only attachment refreshes the current view without rewriting an issued snapshot', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-side-chat-refresh-'));
  const dbPath = path.join(dir, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE threads (id TEXT PRIMARY KEY, attached_thread_parent_id TEXT)');
  db.prepare('INSERT INTO threads VALUES (?, NULL)').run(child);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

  const { codexSideChatCatalogState } = require('../../src/electron/codexSideChats');
  const { createRendererSnapshots, createStatsPresentationCache } = require('../../src/electron/statsPublisher');
  const source = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const start = source.indexOf('const codexSideChatCatalogs =');
  const end = source.indexOf('const allTimeSessionsCache =', start);
  const identity = value => value;
  let reads = 0;
  let deliveries = 0;
  const dock = [];
  const renderer = vm.runInNewContext(source.slice(start, end)
    + '\n({ electronPresentationStats, desktopCodexSideChatParents, refreshDesktopCodexSideChats });', {
    settings: {}, codexSideChatOptions: () => ({ local: true }), syncProvenanceActive: () => false,
    codexSideChatCatalogState: () => codexSideChatCatalogState({ dbPaths: [dbPath] }),
    readCodexSideChatParents: () => { reads++; return readCodexSideChatParents({ dbPaths: [dbPath] }); },
    projectCodexSideChatStats, projectSessionDeviceStats: identity, projectLimitStatsForDisplay: identity,
    projectModelAliasStats: identity, presentationCache: createStatsPresentationCache(),
    updateEdgeDockCells: view => dock.push(view), sendStatsPresentationToRenderer: () => { deliveries++; }
  });
  const row = { client: 'codex', nativeSessionId: child, totalTokens: 40, costUsd: 0.125 };
  const stats = { periods: { today: { sessions: { child: row }, totalTokens: 40 } } };
  const snapshots = createRendererSnapshots({ source: () => 1,
    detailsFor: value => renderer.desktopCodexSideChatParents(value) });

  const before = renderer.electronPresentationStats(stats);
  const original = snapshots.stamp(stats, {}, before).snapshot;
  assert.strictEqual(renderer.electronPresentationStats(stats), before);
  db.prepare('UPDATE threads SET attached_thread_parent_id = ? WHERE id = ?').run(parent, child);
  renderer.refreshDesktopCodexSideChats(stats);
  const after = renderer.electronPresentationStats(stats);
  const updated = snapshots.stamp(stats, {}, after).snapshot;

  assert.equal(after.periods.today.sessions.child.sideChatParentId, parent);
  assert.equal(after.periods.today.sessions.child.totalTokens, 40);
  assert.equal(after.periods.today.sessions.child.costUsd, 0.125);
  assert.notEqual(updated.id, original.id);
  assert.equal(snapshots.getDetails(original.id, 1).has(child), false);
  assert.equal(snapshots.getDetails(updated.id, 1).get(child), parent);
  assert.equal(row.sideChatParentId, undefined);

  renderer.refreshDesktopCodexSideChats(stats);
  assert.strictEqual(renderer.electronPresentationStats(stats), after);
  assert.strictEqual(dock[0], after);
  assert.equal(deliveries, 1, 'only a change in links republishes the view');
  assert.equal(reads, 2, 'stable databases do not need another SQL query');

  db.exec('PRAGMA journal_mode = DELETE');
  db.prepare('UPDATE threads SET attached_thread_parent_id = ? WHERE id = ?').run(fork, child);
  db.exec('BEGIN EXCLUSIVE');
  renderer.refreshDesktopCodexSideChats(stats);
  assert.strictEqual(renderer.electronPresentationStats(stats), after, 'a busy catalog keeps the last complete evidence');
  assert.equal(deliveries, 1);

  const nextStats = { ...stats };
  const duringLock = renderer.electronPresentationStats(nextStats);
  assert.equal(duringLock.periods.today.sessions.child.sideChatParentId, parent, 'new accounting keeps the last catalog evidence');
  const locked = snapshots.stamp(nextStats, {}, duringLock).snapshot;
  assert.equal(snapshots.getDetails(locked.id, 1).get(child), parent);
  db.exec('ROLLBACK');

  renderer.refreshDesktopCodexSideChats(nextStats);
  assert.equal(renderer.electronPresentationStats(nextStats).periods.today.sessions.child.sideChatParentId, fork);
  assert.equal(snapshots.getDetails(locked.id, 1).get(child), parent);
  assert.equal(deliveries, 2);
  assert.equal(reads, 5, 'releasing a lock is enough to retry the catalog');
});

test('a replayed All Time pull keeps the side-chat evidence of its published ID', async () => {
  const main = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const publisher = fs.readFileSync(require.resolve('../../src/electron/statsPublisher'), 'utf8');
  const entry = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  let collected = false;
  class TestWeakRef {
    constructor(value) { this.value = value; }
    deref() { return collected ? undefined : this.value; }
  }
  const createSnapshots = vm.runInNewContext(entry(publisher, 'function createRendererSnapshots', 'module.exports')
    + '\ncreateRendererSnapshots', { WeakRef: TestWeakRef });
  const sessions = { 'codex:child': { client: 'codex', sessionId: 'child', nativeSessionId: child, totalTokens: 40, costUsd: 0.125 } };
  const stats = { periods: { allTime: { sessions } } };
  let evidence = { parents: new Map([[child, parent]]), options: { local: true } };
  const snapshots = createSnapshots({
    source: () => 1, replayFor: () => () => ({ ...stats }),
    detailsFor: () => evidence
  });
  const initial = snapshots.stamp(stats, {}, {}).snapshot;
  evidence = { parents: new Map([[child, fork]]), options: { local: true } };
  const updated = snapshots.stamp(stats, {}, {}).snapshot;
  assert.notEqual(initial.id, updated.id);
  const pull = vm.runInNewContext(entry(main, 'function rendererAllTimeSessions(', 'let codexPresentationPendingSince')
    + '\nrendererAllTimeSessions', {
    settings: { customScanPaths: { codex: ['/new-home'] } },
    allTimeSessionsCache: require('../../src/electron/statsPublisher').createStatsPresentationCache(),
    completeLocalSyncStats: value => value,
    snapshotLocalDevices: new WeakMap(),
    projectSessionDeviceSessions: rows => rows,
    projectModelAliasSessions: (_stats, rows) => rows,
    projectCodexSideChatSessions
  });
  collected = true;
  for (const [id, expected] of [[initial.id, parent], [updated.id, fork]]) {
    const record = snapshots.get(id, 1);
    assert.notEqual(record, stats);
    const rows = await pull(record, id, snapshots.getDetails(id, 1));
    assert.equal(rows['codex:child'].sideChatParentId, expected);
    assert.equal(rows['codex:child'].totalTokens, 40);
    assert.equal(rows['codex:child'].costUsd, 0.125);
  }
});

test('Edge Dock keeps resumed activity without moving usage owned by a different device', () => {
  const lastUsedAt = new Date().toISOString();
  const sourceDevice = { deviceId: 'local' };
  const main = { client: 'codex', sessionId: 'main', nativeSessionId: parent, lastUsedAt, sourceDevice, totalTokens: 20, turnEnded: true };
  const live = { client: 'codex', sessionId: 'child', nativeSessionId: child, lastUsedAt, sourceDevice,
    liveActivity: { state: 'waiting', observedAt: lastUsedAt }, sideChatParentId: parent, totalTokens: 0 };
  for (const owner of [{ deviceId: 'local' }, { deviceId: 'remote' }, { ambiguous: true }]) {
    const archived = { client: 'codex', sessionId: 'child', nativeSessionId: child, lastUsedAt, archived: true,
      sourceDevice: owner, totalTokens: 7, costUsd: 0.125 };
    const rows = recentSessionRows({
      periods: { month: { sessions: { 'codex:main': main, 'codex:child': archived } } },
      nativeSessions: { today: { 'codex:child': live } }
    });
    assert.equal(rows.reduce((tokens, row) => tokens + row.totalTokens, 0), 27);
    assert.equal(rows.length, owner.deviceId === 'local' ? 1 : 2);
    assert.equal(waitingSessionSummary(rows).count, 1);
  }
});
