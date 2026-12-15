'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const sqlite = require('node:sqlite');
const {
  applyPeriodDelta,
  mergePeriods,
  normalizePeriod,
  SESSION_ENTRY_EVIDENCE,
  sessionEntryForEvidence
} = require('../../src/shared/usage');
const { applyT3SessionParents, sessionMetadataMap } = require('../../src/shared/sessionMetadata');
const antigravitySessionMetadata = require('../../src/shared/providers/antigravity/sessionMetadata');
const { collectUsageOnce, localTodayKey, startCollector } = require('../../src/shared/collector');
const {
  applySessionUsageArchive,
  normalizeSessionUsageArchive
} = require('../../src/shared/usage/sessionUsageArchive');
const { entryTrendPoints } = require('../../src/electron/renderer/usageCharts');

test('entry mapping keeps verified T3 universal and native entries client-scoped', () => {
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.verifiedT3, 'codex'), 't3');
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.verifiedT3, 'claude'), 't3');
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.verifiedT3, 'antigravity'), 't3');
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.native, 'codex'), 'codex-cli');
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.native, 'antigravity'), 'antigravity-cli');
  // Clients without a native entry stay unattributed instead of guessing one.
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.native, 'claude'), '');
  // Inherited Object.prototype names are not client mappings.
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.native, 'constructor'), '');
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.native, 'toString'), '');
  assert.equal(sessionEntryForEvidence(SESSION_ENTRY_EVIDENCE.unavailable, 'codex'), '');
  assert.equal(sessionEntryForEvidence('nonsense', 'codex'), '');
});

test('conflicting T3 identities revoke the t3 entry even when both sources agree on it', () => {
  const first = normalizePeriod({ sessions: {
    s: { client: 'codex', sessionId: 'x', totalTokens: 5, t3ThreadId: 'app-thread-a', sessionEntry: 't3' }
  } });
  const second = normalizePeriod({ sessions: {
    s: { client: 'codex', sessionId: 'x', totalTokens: 7, t3ThreadId: 'app-thread-b', sessionEntry: 't3' }
  } });
  const merged = mergePeriods(first, second);
  const row = merged.sessions['codex:x'];
  assert.equal(row.t3ThreadId, undefined, 'the conflicting identity is dropped');
  assert.equal(row.sessionEntry, undefined,
    'the t3 entry loses the identity that proved it and must not stay in the T3 filter');

  // Agreeing identities keep their attribution: only a conflict revokes it.
  const agree = mergePeriods(first, normalizePeriod({ sessions: {
    s: { client: 'codex', sessionId: 'x', totalTokens: 9, t3ThreadId: 'app-thread-a', sessionEntry: 't3' }
  } }));
  const kept = agree.sessions['codex:x'];
  assert.equal(kept.t3ThreadId, 'app-thread-a');
  assert.equal(kept.sessionEntry, 't3');
});

function t3Store(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-attribution-'));
  const dir = path.join(home, '.t3', 'userdata');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'statev2.sqlite');
  const db = new sqlite.DatabaseSync(file);
  t.after(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
  `);
  const thread = (id) => db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
    .run(id, 'New thread', JSON.stringify({ lineage: { parentThreadId: null, relationshipToParent: null } }));
  const provider = (id, app, nativeId, driver = 'codex') => db.prepare(
    'INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)'
  ).run(id, app, driver, JSON.stringify({ nativeThreadRef: { nativeId, driver, strength: 'strong' } }));
  return { home, db, file, thread, provider };
}

test('a bound session attributes T3 while a read catalog without a binding names the native CLI', t => {
  const s = t3Store(t);
  s.thread('app-thread');
  s.provider('p1', 'app-thread', 'bound-native');
  const periods = { today: normalizePeriod({ sessions: {
    bound: { client: 'codex', sessionId: 'bound-native', totalTokens: 10 },
    unbound: { client: 'codex', sessionId: 'unbound-native', totalTokens: 20 },
    claudeNative: { client: 'claude', sessionId: 'claude-native', totalTokens: 30 }
  } }) };
  applyT3SessionParents(periods, s.home, { env: {} });
  const sessions = periods.today.sessions;
  assert.equal(sessions['codex:bound-native'].sessionEntry, 't3');
  assert.equal(sessions['codex:bound-native'].t3ThreadId, 'app-thread');
  assert.equal(sessions['codex:unbound-native'].sessionEntry, 'codex-cli');
  assert.equal(sessions['codex:unbound-native'].t3ThreadId, undefined);
  // No native entry value is defined for Claude, so the unattributed answer wins.
  assert.equal(sessions['claude:claude-native'].sessionEntry, undefined);
  const wire = normalizePeriod(periods.today);
  assert.equal(wire.sessions['codex:bound-native'].sessionEntry, 't3');
  assert.equal(wire.sessions['codex:unbound-native'].sessionEntry, 'codex-cli');
});

test('T3CODE_HOME reroutes the catalog the entry evidence is read from', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-attribution-'));
  const custom = path.join(home, 'custom-t3');
  const dir = path.join(custom, 'userdata');
  fs.mkdirSync(dir, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(dir, 'statev2.sqlite'));
  t.after(() => {
    try { db.close(); } catch (_) {}
    fs.rmSync(home, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
  `);
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
    .run('app-thread', 'New thread', JSON.stringify({ lineage: {} }));
  db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
    .run('p1', 'app-thread', 'codex', JSON.stringify({ nativeThreadRef: { nativeId: 'bound-native', driver: 'codex', strength: 'strong' } }));
  const periods = { today: normalizePeriod({ sessions: {
    bound: { client: 'codex', sessionId: 'bound-native', totalTokens: 10 }
  } }) };
  applyT3SessionParents(periods, home, { env: { T3CODE_HOME: custom } });
  assert.equal(periods.today.sessions['codex:bound-native'].sessionEntry, 't3');
});

test('an unreadable or missing T3 catalog leaves entries unattributed instead of native', t => {
  // No store at all: T3 was never installed here.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-attribution-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const periods = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'native-x', totalTokens: 10 }
  } }) };
  applyT3SessionParents(periods, home, { env: {} });
  assert.equal(periods.today.sessions['codex:native-x'].sessionEntry, undefined);

  // A corrupt store cannot prove "unbound" either.
  const corrupt = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-attribution-'));
  t.after(() => fs.rmSync(corrupt, { recursive: true, force: true }));
  const dir = path.join(corrupt, '.t3', 'userdata');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'statev2.sqlite'), 'this is not a database');
  const corruptPeriods = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'native-x', totalTokens: 10 }
  } }) };
  applyT3SessionParents(corruptPeriods, corrupt, { env: {} });
  assert.equal(corruptPeriods.today.sessions['codex:native-x'].sessionEntry, undefined);
});

test('an ambiguous Codex filename cannot claim a native entry without a searchable identity', t => {
  const s = t3Store(t);
  const native = '019a0000-1234-7000-8000-000000000001';
  const sessionId = `rollout-2026-10-11T00-00-00-${native}-019a0000-1234-7000-8000-000000000002`;
  const periods = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId, totalTokens: 10 }
  } }) };
  applyT3SessionParents(periods, s.home, { env: {} });
  assert.equal(periods.today.sessions[`codex:${sessionId}`].sessionEntry, undefined);
});

test('antigravity keeps a retained T3 entry when the catalog stops binding it', t => {
  const s = t3Store(t);
  s.thread('app-thread');
  s.provider('p1', 'app-thread', 'ag-native', 'antigravity');
  const periods = { today: normalizePeriod({ sessions: {
    ag: { client: 'antigravity', sessionId: 'ag-native', totalTokens: 10, t3ThreadId: 'app-thread', sessionEntry: 't3' }
  } }) };
  s.db.prepare("DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'p1'").run();
  applyT3SessionParents(periods, s.home, { env: {} });
  const session = periods.today.sessions['antigravity:ag-native'];
  assert.equal(session.t3ThreadId, 'app-thread', 'antigravity keeps its app link');
  assert.equal(session.sessionEntry, 't3');
  // The same situation revokes a codex attribution instead of keeping it.
  const codexPeriods = { today: normalizePeriod({ sessions: {
    c: { client: 'codex', sessionId: 'ag-native', totalTokens: 10, t3ThreadId: 'app-thread', sessionEntry: 't3' }
  } }) };
  applyT3SessionParents(codexPeriods, s.home, { env: {} });
  assert.equal(codexPeriods.today.sessions['codex:ag-native'].sessionEntry, undefined);
  assert.equal(codexPeriods.today.sessions['codex:ag-native'].t3ThreadId, undefined);
});

test('a verified identity conflict revokes the entry attribution', t => {
  const s = t3Store(t);
  s.thread('thread-a');
  s.thread('thread-b');
  const conflictId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeee0002';
  s.provider('p1', 'thread-a', 'dup-native');
  s.provider('p2', 'thread-b', 'dup-native');
  s.provider('p3', 'thread-a', conflictId);
  s.provider('p4', 'thread-b', conflictId);
  const periods = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'dup-native', totalTokens: 10, t3ThreadId: 'thread-a', sessionEntry: 't3' },
    // A record may arrive holding only the entry, with no stored link; the
    // conflict still unattributes it.
    b: { client: 'codex', sessionId: conflictId, totalTokens: 5, sessionEntry: 't3' }
  } }) };
  const revokedT3ThreadKeys = new Set();
  applyT3SessionParents(periods, s.home, { env: {}, revokedT3ThreadKeys });
  const session = periods.today.sessions['codex:dup-native'];
  assert.equal(session.t3ThreadId, undefined);
  assert.equal(session.sessionEntry, undefined);
  assert.equal(periods.today.sessions[`codex:${conflictId}`].sessionEntry, undefined);
  // The entry-only conflict is recorded, so the collector's retained-range
  // refresh can clear the stale attribution from anchor and past-day rows.
  assert.ok(revokedT3ThreadKeys.has(`codex:${conflictId}`));
});

function antigravityFixture(t, { corruptState = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-ag-dir-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  const convDir = path.join(acpRoot, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  // An installed T3 with an empty catalog: readable this tick, so a native
  // store row may claim the native entry, but with no bindings in it. A
  // corrupt store instead leaves the binding check inconclusive, and native
  // evidence must not overcome that.
  if (corruptState) {
    fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
    const acpDb = new sqlite.DatabaseSync(path.join(acpRoot, 'conversation_summaries.db'));
    const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
    t.after(() => {
      for (const db of [acpDb, nativeDb]) { try { db.close(); } catch (_) {} }
      fs.rmSync(home, { recursive: true, force: true });
    });
    for (const db of [acpDb, nativeDb]) {
      db.exec(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
        workspace_uris TEXT, last_modified_time TEXT,
        parent_conversation_id TEXT, agent_name TEXT
      )`);
    }
    nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('nat-conv', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
    return { home, t3Home, env: { T3CODE_HOME: t3Home } };
  }
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  const acpDb = new sqlite.DatabaseSync(path.join(acpRoot, 'conversation_summaries.db'));
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  t.after(() => {
    for (const db of [stateDb, acpDb, nativeDb]) { try { db.close(); } catch (_) {} }
    fs.rmSync(home, { recursive: true, force: true });
  });
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('nat-conv', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  return { home, t3Home, env: { T3CODE_HOME: t3Home } };
}

test('T3 ACP directory rows attribute t3 and native store rows attribute the CLI', t => {
  const fixture = antigravityFixture(t);
  const deps = {
    sqlite,
    env: fixture.env,
    antigravityTitleCache: new Map(),
    metadataCache: new Map(),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    sessionMetadataResolvers: new Map([
      ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
    ])
  };
  const periods = { today: normalizePeriod({ sessions: {
    acp: { client: 'antigravity', sessionId: 'acp-conv', totalTokens: 10 },
    native: { client: 'antigravity', sessionId: 'nat-conv', totalTokens: 20 },
    nowhere: { client: 'antigravity', sessionId: 'nowhere-conv', totalTokens: 30 }
  } }) };
  // sessionMetadataMap bridges the resolver's per-session evidence into the
  // metadata cache the attribution pass reads, exactly like a collection tick.
  sessionMetadataMap(periods, fixture.home, deps);
  applyT3SessionParents(periods, fixture.home, deps);
  const sessions = periods.today.sessions;
  assert.equal(sessions['antigravity:acp-conv'].sessionEntry, 't3');
  assert.equal(sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');
  // A session with no row in any store still reads as native once the binding
  // check completed: the readable catalog proves it unbound (spec scenario 2).
  assert.equal(sessions['antigravity:nowhere-conv'].sessionEntry, 'antigravity-cli');
  const wire = normalizePeriod(periods.today);
  assert.equal(wire.sessions['antigravity:acp-conv'].sessionEntry, 't3');
  assert.equal(wire.sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');
});

test('an Orca ACP row attributes the CLI and a T3-owned row still proves t3', t => {
  // Orca can copy an existing CLI conversation, so a validated row in its
  // agy-sessions store does not identify the launch surface: it names the
  // native CLI, while a row in a T3-owned store still proves t3.
  const fixture = antigravityFixture(t);
  const orcaRoot = path.join(fixture.home, 'orca-data');
  const orcaSlot = path.join(orcaRoot, 'agy-sessions', 'slot');
  fs.mkdirSync(path.join(orcaSlot, 'conversations'), { recursive: true });
  const orcaDb = new sqlite.DatabaseSync(path.join(orcaSlot, 'conversation_summaries.db'));
  orcaDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  orcaDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('orca-conv', 'Orca Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  // The fixture cleanup removes the directory: close before its hook runs.
  orcaDb.close();
  const deps = {
    sqlite,
    env: { ...fixture.env, ORCA_USER_DATA_PATH: orcaRoot },
    antigravityTitleCache: new Map(),
    metadataCache: new Map(),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    sessionMetadataResolvers: new Map([
      ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
    ])
  };
  const periods = { today: normalizePeriod({ sessions: {
    orca: { client: 'antigravity', sessionId: 'orca-conv', totalTokens: 10 },
    acp: { client: 'antigravity', sessionId: 'acp-conv', totalTokens: 20 }
  } }) };
  sessionMetadataMap(periods, fixture.home, deps);
  applyT3SessionParents(periods, fixture.home, deps);
  const sessions = periods.today.sessions;
  assert.equal(deps.metadataCache.get('antigravity:orca-conv')?.sessionEntryEvidence, 'native',
    'the Orca store stays in the candidate scan and its row names the native CLI');
  assert.equal(deps.metadataCache.get('antigravity:acp-conv')?.sessionEntryEvidence, 'verified-t3',
    'a T3-owned store row still carries the directory evidence');
  assert.equal(sessions['antigravity:orca-conv'].sessionEntry, 'antigravity-cli',
    'an Orca row names the native CLI instead of proving a T3 launch');
  assert.equal(sessions['antigravity:acp-conv'].sessionEntry, 't3',
    'a T3-owned store row still attributes t3');
});

test('native directory rows stay unattributed when the binding check is inconclusive', t => {
  // The T3 state catalog is corrupt, so this tick cannot prove the session is
  // unbound; a validated row from the native store is not enough on its own.
  const fixture = antigravityFixture(t, { corruptState: true });
  const deps = {
    sqlite,
    env: fixture.env,
    antigravityTitleCache: new Map(),
    metadataCache: new Map(),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    sessionMetadataResolvers: new Map([
      ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
    ])
  };
  const periods = { today: normalizePeriod({ sessions: {
    native: { client: 'antigravity', sessionId: 'nat-conv', totalTokens: 20 }
  } }) };
  sessionMetadataMap(periods, fixture.home, deps);
  applyT3SessionParents(periods, fixture.home, deps);
  assert.equal(periods.today.sessions['antigravity:nat-conv'].sessionEntry, undefined);
});

test('session archives round-trip the entry and leave old entries unknown', () => {
  const now = new Date().toISOString();
  const archive = normalizeSessionUsageArchive({ sessions: {
    'codex:rt': { capturedAt: now, periods: { today: { client: 'codex', sessionId: 'rt', totalTokens: 10, sessionEntry: 't3' } } },
    'codex:old': { capturedAt: now, periods: { today: { client: 'codex', sessionId: 'old', totalTokens: 5 } } }
  } });
  assert.equal(archive.sessions['codex:rt'].periods.today.sessionEntry, 't3');
  assert.equal('sessionEntry' in archive.sessions['codex:old'].periods.today, false);
  const summary = { periods: { today: { totalTokens: 0, costUsd: 0, sessions: {} } } };
  // Capture and replay share one instant so a local midnight between the two
  // cannot turn the replay's Today into a different day than the archive's.
  const next = applySessionUsageArchive(summary, archive, { now: new Date(now) });
  assert.equal(next.periods.today.sessions['codex:rt']?.sessionEntry, 't3');
  assert.equal('sessionEntry' in (next.periods.today.sessions['codex:old'] || {}), false);
  assert.equal(next.periods.today.totalTokens, 15);
});

test('entry trend splits add back up to the untouched total curve', () => {
  const points = [{ date: '2026-11-25', tokens: 100 }, { date: '2026-11-20', tokens: 50 }];
  const days = {
    '2026-11-25': { sessions: {
      a: { totalTokens: 40, sessionEntry: 't3' },
      b: { totalTokens: 30, sessionEntry: 'codex-cli' },
      c: { totalTokens: 30 }
    } }
  };
  const t3 = entryTrendPoints(points, days, 't3');
  const cli = entryTrendPoints(points, days, 'codex-cli');
  const unknown = entryTrendPoints(points, days, 'unknown');
  assert.equal(t3[0].tokens, 40);
  assert.equal(cli[0].tokens, 30);
  assert.equal(unknown[0].tokens, 30);
  assert.equal(t3[0].tokens + cli[0].tokens + unknown[0].tokens, points[0].tokens);
  // A day without session detail counts entirely as unknown, never as zero.
  assert.equal(unknown[1].tokens, 50);
  assert.equal(t3[1].tokens, 0);
  assert.equal(cli[1].tokens, 0);
  // No filter returns the points untouched.
  assert.equal(entryTrendPoints(points, days, ''), points);
  // Detail that does not account for the whole day rides the remainder in the
  // unknown bucket, so the entry splits still sum to the day's trend value.
  const partialDays = { '2026-11-25': { sessions: {
    a: { totalTokens: 40, sessionEntry: 't3' },
    b: { totalTokens: 30, sessionEntry: 'codex-cli' }
  } } };
  const partialUnknown = entryTrendPoints(points, partialDays, 'unknown');
  assert.equal(partialUnknown[0].tokens, 100 - 70);
  assert.equal(t3[0].tokens + 30 + partialUnknown[0].tokens, points[0].tokens);
});

test('trend entry chips reconcile by entry so focus survives a re-sort', () => {
  // The chip buttons share one class and no reconciliation key, so the
  // matcher pairs them positionally: a new entry changing the sorted order
  // moves focus onto a different entry's button.
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  assert.match(app, /trend-entry-chip" data-key="entry:\$\{choice\}"/,
    'the chip buttons must key their reconciliation on the entry choice');
});


test('monthly trend points resolve through the retained daily detail of their days', () => {
  const days = {
    '2026-11-25': { sessions: {
      a: { totalTokens: 40, sessionEntry: 't3' },
      b: { totalTokens: 30, sessionEntry: 'codex-cli' }
    } },
    '2026-11-20': { sessions: {
      c: { totalTokens: 60, sessionEntry: 't3' }
    } },
    // A covered month outside the daily window keeps its own answer.
    '2026-10-04': { sessions: {
      d: { totalTokens: 80, sessionEntry: 'antigravity-cli' }
    } }
  };
  const monthly = [
    { month: '2026-11', tokens: 500 },
    { month: '2026-10', tokens: 80 },
    { month: '2026-09', tokens: 200 }
  ];
  const t3 = entryTrendPoints(monthly, days, 't3', { labelKey: 'month' });
  const cli = entryTrendPoints(monthly, days, 'codex-cli', { labelKey: 'month' });
  const ag = entryTrendPoints(monthly, days, 'antigravity-cli', { labelKey: 'month' });
  const unknown = entryTrendPoints(monthly, days, 'unknown', { labelKey: 'month' });
  // Covered days split by their sessions; the month the detail undercounts
  // rides the remainder in the unknown bucket.
  assert.equal(t3[0].tokens, 100);
  assert.equal(cli[0].tokens, 30);
  assert.equal(unknown[0].tokens, 500 - 130);
  assert.equal(t3[0].tokens + cli[0].tokens + unknown[0].tokens, 500);
  // A fully covered month needs no unknown remainder.
  assert.equal(ag[1].tokens, 80);
  assert.equal(unknown[1].tokens, 0);
  // A month without any covered day counts entirely as unknown.
  assert.equal(unknown[2].tokens, 200);
  assert.equal(t3[2].tokens, 0);
});

test('entry trend choices expose the entries the detail attributes and the unknown remainder', () => {
  const charts = require('../../src/electron/renderer/usageCharts');
  const { entryTrendChoices } = charts;
  // A day whose detail undercounts still offers unknown.
  const partial = [{ date: '2026-11-25', tokens: 100 }];
  const partialDays = { '2026-11-25': { sessions: {
    a: { totalTokens: 40, sessionEntry: 't3' },
    b: { totalTokens: 30, sessionEntry: 'codex-cli' }
  } } };
  assert.deepEqual(entryTrendChoices(partial, partialDays), ['codex-cli', 't3', 'unknown']);
  // Fully covered detail with unattributed sessions keeps offering unknown.
  const fullDays = { '2026-11-25': { sessions: {
    a: { totalTokens: 40, sessionEntry: 't3' },
    b: { totalTokens: 60 }
  } } };
  assert.deepEqual(entryTrendChoices(partial, fullDays), ['t3', 'unknown']);
  // A day with usage and no detail offers unknown alone.
  const bareDays = { '2026-11-24': { sessions: {
    a: { totalTokens: 40, sessionEntry: 't3' }
  } } };
  assert.deepEqual(entryTrendChoices([{ date: '2026-11-23', tokens: 50 }], bareDays), ['unknown']);
  // Monthly points aggregate the choices of their covered days.
  const monthlyDays = {
    '2026-11-25': { sessions: { a: { totalTokens: 40, sessionEntry: 't3' } } },
    '2026-11-20': { sessions: { b: { totalTokens: 30, sessionEntry: 'codex-cli' } } }
  };
  assert.deepEqual(
    entryTrendChoices([{ month: '2026-11', tokens: 200 }], monthlyDays, { labelKey: 'month' }),
    ['codex-cli', 't3', 'unknown']
  );
  // A month covered exactly, with every session attributed, offers no unknown.
  const exactDays = { '2026-11-25': { sessions: { a: { totalTokens: 40, sessionEntry: 't3' } } } };
  assert.deepEqual(
    entryTrendChoices([{ month: '2026-11', tokens: 40 }], exactDays, { labelKey: 'month' }),
    ['t3']
  );
});

test('a link refresh moves the anchor row to the confirmed entry', t => {
  const s = t3Store(t);
  s.thread('app-thread');
  s.provider('p1', 'app-thread', 'bound-native');
  // The anchor row still carries the native CLI label from an earlier tick
  // without the binding; this tick's pass confirmed T3. The anchored update
  // copies the confirmed entry with its link, so a later unavailable read
  // cannot resurrect the stale native label.
  const periods = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'bound-native', totalTokens: 10, sessionEntry: 'codex-cli' }
  } }) };
  applyT3SessionParents(periods, s.home, { env: {} });
  const session = periods.today.sessions['codex:bound-native'];
  assert.equal(session.t3ThreadId, 'app-thread');
  assert.equal(session.sessionEntry, 't3');
  // Revocation still clears the entry with the link.
  s.db.prepare("DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'p1'").run();
  const revokePeriods = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'bound-native', totalTokens: 10, t3ThreadId: 'app-thread', sessionEntry: 't3' }
  } }) };
  applyT3SessionParents(revokePeriods, s.home, { env: {} });
  const revoked = revokePeriods.today.sessions['codex:bound-native'];
  assert.equal(revoked.t3ThreadId, undefined);
  assert.equal(revoked.sessionEntry, undefined);
});

test('a conclusive full-scan read revokes through the prior verified binding', t => {
  const s = t3Store(t);
  s.thread('app-thread');
  s.provider('p1', 'app-thread', 'bound-native');
  // The catalog drops the binding: a complete unbind.
  s.db.prepare("DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'p1'").run();
  // Warm scan: the retained row still carries the link, so the conclusive
  // no-binding read revokes the entry directly.
  const warm = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'bound-native', totalTokens: 10, t3ThreadId: 'app-thread', sessionEntry: 't3' }
  } }) };
  const warmKeys = new Set();
  applyT3SessionParents(warm, s.home, { env: {}, revokedT3ThreadKeys: warmKeys });
  assert.equal(warm.today.sessions['codex:bound-native'].sessionEntry, undefined);
  assert.ok(warmKeys.has('codex:bound-native'));

  // Full scan: the rebuilt row never carries the edge, so the same conclusive
  // read would derive the native label without recording a revocation and the
  // held-entry pass would resurrect the old t3 into the replacement anchor.
  // The prior verified binding recognizes the complete unbind instead.
  const fresh = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'bound-native', totalTokens: 10 }
  } }) };
  const fullScanKeys = new Set();
  applyT3SessionParents(fresh, s.home, {
    env: {}, revokedT3ThreadKeys: fullScanKeys, priorT3Bindings: new Set(['codex:bound-native'])
  });
  assert.ok(fullScanKeys.has('codex:bound-native'),
    'the complete unbind is recorded so the held pass skips the key');
  assert.equal(fresh.today.sessions['codex:bound-native'].sessionEntry, 'codex-cli',
    'the fresh native label stands where the held t3 used to be restored');

  // An inconclusive read records no revocation: the fresh row derives nothing
  // and the held pass can still restore the held entry.
  const held = { today: normalizePeriod({ sessions: {
    a: { client: 'codex', sessionId: 'bound-native', totalTokens: 10 }
  } }) };
  const heldKeys = new Set();
  applyT3SessionParents(held, path.join(s.home, 'no-catalog-here'), {
    env: {}, revokedT3ThreadKeys: heldKeys, priorT3Bindings: new Set(['codex:bound-native'])
  });
  assert.equal(heldKeys.size, 0, 'an unavailable read records no revocation');
});

test('a retained T3 title source is not evidence and a held entry survives an unavailable read', t => {
  const fixture = antigravityFixture(t, { corruptState: true });
  const staleSource = { native: null, t3: path.join(fixture.t3Home, 'userdata', 'statev2.sqlite') };
  const makeDeps = (extraPrevious) => ({
    sqlite,
    env: fixture.env,
    antigravityTitleCache: new Map(),
    catalogTitleSources: { 'antigravity:stale-conv': staleSource },
    metadataCache: new Map(extraPrevious ? [['antigravity:stale-conv', extraPrevious]] : []),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    sessionMetadataResolvers: new Map([
      ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
    ])
  });
  const staleDeps = makeDeps({
    catalogTitle: 'Old T3 title',
    catalogTitleSource: staleSource
  });
  const stalePeriods = { today: normalizePeriod({ sessions: {
    a: { client: 'antigravity', sessionId: 'stale-conv', totalTokens: 20 }
  } }) };
  sessionMetadataMap(stalePeriods, fixture.home, staleDeps);
  assert.equal(staleDeps.metadataCache.get('antigravity:stale-conv')?.sessionEntryEvidence, undefined,
    'a retained title source alone is not this tick\'s evidence');
  applyT3SessionParents(stalePeriods, fixture.home, staleDeps);
  assert.equal(stalePeriods.today.sessions['antigravity:stale-conv'].sessionEntry, undefined,
    'no entry is established from old state');
  // A held entry survives the unavailable read instead of being dropped.
  const heldDeps = makeDeps({
    catalogTitle: 'Old T3 title',
    catalogTitleSource: staleSource
  });
  const heldPeriods = { today: normalizePeriod({ sessions: {
    a: { client: 'antigravity', sessionId: 'stale-conv', totalTokens: 20, sessionEntry: 't3' }
  } }) };
  sessionMetadataMap(heldPeriods, fixture.home, heldDeps);
  applyT3SessionParents(heldPeriods, fixture.home, heldDeps);
  assert.equal(heldPeriods.today.sessions['antigravity:stale-conv'].sessionEntry, 't3');
});

test('a title the T3 catalog joined this pass is positive object-source evidence', t => {
  const fixture = antigravityFixture(t);
  const stateDb = new sqlite.DatabaseSync(path.join(fixture.t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.prepare('INSERT INTO orchestration_v2_projection_threads (thread_id, title, deleted_at, payload_json) VALUES (?, ?, NULL, ?)')
    .run('app-thread', 'T3 Task', JSON.stringify({ lineage: {} }));
  stateDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, driver, payload_json) VALUES (?, ?, ?, ?)')
    .run('p1', 'app-thread', 'antigravity', JSON.stringify({ nativeThreadRef: { nativeId: 'title-conv', driver: 'antigravity', strength: 'strong' } }));
  // Close before the fixture's cleanup removes the directory.
  stateDb.close();
  const deps = {
    sqlite,
    env: fixture.env,
    antigravityTitleCache: new Map(),
    metadataCache: new Map(),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    sessionMetadataResolvers: new Map([
      ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
    ])
  };
  const periods = { today: normalizePeriod({ sessions: {
    // No ACP directory row exists for this id, so a passing assertion can
    // only come from the catalog title join, not from directory evidence.
    titled: { client: 'antigravity', sessionId: 'title-conv', totalTokens: 10 }
  } }) };
  sessionMetadataMap(periods, fixture.home, deps);
  const meta = deps.metadataCache.get('antigravity:title-conv');
  assert.equal(meta?.catalogTitle, 'T3 Task',
    'the title join resolved the catalog row this pass');
  assert.equal(meta?.sessionEntryEvidence, 'verified-t3');
  applyT3SessionParents(periods, fixture.home, deps);
  assert.equal(periods.today.sessions['antigravity:title-conv'].sessionEntry, 't3');
});

test('retained T3 title still recognizes current validated ACP evidence when the catalog is unavailable', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-acp-retain-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  t.after(() => {
    try { acpDb.close(); } catch (_) {}
    fs.rmSync(home, { recursive: true, force: true });
  });
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:00:00Z', '', '');

  const staleSource = { native: acpPath, t3: path.join(t3Home, 'userdata', 'statev2.sqlite') };
  const makeDeps = (key, previous) => ({
    sqlite,
    env: { T3CODE_HOME: t3Home },
    antigravityTitleCache: new Map(),
    catalogTitleSources: { [key]: staleSource },
    metadataCache: new Map([[key, { catalogTitle: 'Old T3 title', catalogTitleSource: staleSource, ...previous }]]),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    sessionMetadataResolvers: new Map([
      ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
    ])
  });

  // Current validated ACP row proves verified-t3 even while retaining a stale T3 title.
  const validatedDeps = makeDeps('antigravity:acp-conv');
  const validatedPeriods = { today: normalizePeriod({ sessions: {
    a: { client: 'antigravity', sessionId: 'acp-conv', totalTokens: 10 }
  } }) };
  sessionMetadataMap(validatedPeriods, home, validatedDeps);
  assert.equal(validatedDeps.metadataCache.get('antigravity:acp-conv')?.sessionEntryEvidence, 'verified-t3');
  applyT3SessionParents(validatedPeriods, home, validatedDeps);
  assert.equal(validatedPeriods.today.sessions['antigravity:acp-conv'].sessionEntry, 't3');

  // A retained ACP source without a current validated row still claims nothing.
  const missingDeps = makeDeps('antigravity:missing-conv');
  const missingPeriods = { today: normalizePeriod({ sessions: {
    b: { client: 'antigravity', sessionId: 'missing-conv', totalTokens: 10 }
  } }) };
  sessionMetadataMap(missingPeriods, home, missingDeps);
  assert.equal(missingDeps.metadataCache.get('antigravity:missing-conv')?.sessionEntryEvidence, undefined);
  applyT3SessionParents(missingPeriods, home, missingDeps);
  assert.equal(missingPeriods.today.sessions['antigravity:missing-conv'].sessionEntry, undefined);
});

test('a validated ACP row proves t3 even when the retained native source went unreadable', t => {
  // The binding check is inconclusive (corrupt T3 catalog), and the retained
  // source's native leg points at a native store this pass cannot read. The
  // T3-owned ACP store, however, is readable and holds the session, so the
  // scan's own validated row — not the title-selected source — proves t3.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-acp-scan-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
  const nativePath = path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
  fs.writeFileSync(nativePath, 'this is not a database either');
  const acpDb = new sqlite.DatabaseSync(path.join(acpRoot, 'conversation_summaries.db'));
  t.after(() => {
    try { acpDb.close(); } catch (_) {}
    fs.rmSync(home, { recursive: true, force: true });
  });
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:00:00Z', '', '');

  const staleSource = { native: nativePath, t3: path.join(t3Home, 'userdata', 'statev2.sqlite') };
  const deps = {
    sqlite,
    env: { T3CODE_HOME: t3Home },
    antigravityTitleCache: new Map(),
    catalogTitleSources: { 'antigravity:acp-conv': staleSource },
    metadataCache: new Map([['antigravity:acp-conv', { catalogTitle: 'Old T3 title', catalogTitleSource: staleSource }]]),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set(),
    sessionMetadataResolvers: new Map([
      ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
    ])
  };
  const periods = { today: normalizePeriod({ sessions: {
    a: { client: 'antigravity', sessionId: 'acp-conv', totalTokens: 10 }
  } }) };
  sessionMetadataMap(periods, home, deps);
  assert.equal(deps.metadataCache.get('antigravity:acp-conv')?.sessionEntryEvidence, 'verified-t3',
    'the scan read and validated the ACP row this pass');
  applyT3SessionParents(periods, home, deps);
  assert.equal(periods.today.sessions['antigravity:acp-conv'].sessionEntry, 't3',
    'a session with no held entry is attributed from this pass, not left unknown');
});

test('an unreadable ACP store stops re-proving its cached rows while the fingerprint is unchanged', t => {
  // The fingerprint is size and mtime, not a successful read: a store that
  // turns unreadable without changing either must lose its evidentiary power,
  // because this pass cannot read its rows and the cached copies carry only
  // titles. The all-cached pass never re-opens the store for a row read, so
  // the open probe is what detects the loss — and what restores confidence
  // once the same fingerprint is readable again.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-acp-cache-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
  const acpDbPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpDbPath);
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv2', 'Second T3 Task', '', '[]', '2026-11-25T09:00:00Z', '', '');
  acpDb.close();
  // Pin an integral mtime: a Date round-trip cannot carry NTFS sub-millisecond
  // precision, so the corrupt/restore below needs a stamp it can reproduce.
  fs.utimesSync(acpDbPath, new Date(0), new Date(1732531200000));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const titleCache = new Map();
  const runPass = (sessions) => {
    const deps = {
      sqlite,
      env: { T3CODE_HOME: t3Home },
      antigravityTitleCache: titleCache,
      metadataCache: new Map(),
      resolvedSessionKeys: new Set(),
      attemptedSessionKeys: new Set(),
      sessionMetadataResolvers: new Map([
        ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
      ])
    };
    const periods = { today: normalizePeriod({ sessions }) };
    sessionMetadataMap(periods, home, deps);
    applyT3SessionParents(periods, home, deps);
    return { deps, periods };
  };

  // The first pass reads and validates both rows: T3-owned ACP evidence.
  const first = runPass({
    a: { client: 'antigravity', sessionId: 'acp-conv', totalTokens: 10 },
    b: { client: 'antigravity', sessionId: 'acp-conv2', totalTokens: 10 }
  });
  assert.equal(first.deps.metadataCache.get('antigravity:acp-conv')?.sessionEntryEvidence, 'verified-t3');
  assert.equal(first.periods.today.sessions['antigravity:acp-conv'].sessionEntry, 't3');

  // Corrupt the store without changing size or mtime, so the fingerprint that
  // gates the row cache still matches and only the open probe can tell.
  const stampBefore = fs.statSync(acpDbPath);
  const original = fs.readFileSync(acpDbPath);
  fs.writeFileSync(acpDbPath, Buffer.alloc(stampBefore.size, 0x58));
  fs.utimesSync(acpDbPath, stampBefore.atime, stampBefore.mtime);
  assert.equal(fs.statSync(acpDbPath).mtimeMs, stampBefore.mtimeMs,
    'the corruption leaves the fingerprint unchanged');

  // Second pass: every row is cached and the unreadable store proves nothing.
  // Titles still come from the cached rows; a held t3 stays put because the
  // read is unavailable rather than contradicting, while a fresh row is not
  // attributed from cached rows alone.
  const second = runPass({
    a: { client: 'antigravity', sessionId: 'acp-conv', totalTokens: 10 },
    b: { client: 'antigravity', sessionId: 'acp-conv2', totalTokens: 10, sessionEntry: 't3' }
  });
  assert.equal(second.deps.metadataCache.get('antigravity:acp-conv')?.catalogTitle, 'T3 ACP Task',
    'cached rows still carry titles while the store is unreadable');
  assert.equal(second.deps.metadataCache.get('antigravity:acp-conv')?.sessionEntryEvidence, undefined,
    'the unreadable store no longer re-proves verified-t3');
  assert.equal(second.periods.today.sessions['antigravity:acp-conv'].sessionEntry, undefined,
    'a fresh row is not attributed from cached rows alone');
  assert.equal(second.periods.today.sessions['antigravity:acp-conv2'].sessionEntry, 't3',
    'an already held attribution stays as it is');

  // Restoring the same bytes and mtime restores the evidence: the probe proves
  // the healthy store again even though every row is cached and never re-read.
  fs.writeFileSync(acpDbPath, original);
  fs.utimesSync(acpDbPath, stampBefore.atime, stampBefore.mtime);
  const third = runPass({
    a: { client: 'antigravity', sessionId: 'acp-conv', totalTokens: 10 }
  });
  assert.equal(third.deps.metadataCache.get('antigravity:acp-conv')?.sessionEntryEvidence, 'verified-t3',
    'a readable all-cached store keeps its evidence through the open probe');
  assert.equal(third.periods.today.sessions['antigravity:acp-conv'].sessionEntry, 't3');
});

test('anchored Antigravity ticks preserve CLI and ACP entries while revoking entry-only conflicts across ranges', async t => {
  const fixture = antigravityFixture(t);
  const stateDbPath = path.join(fixture.t3Home, 'userdata', 'statev2.sqlite');
  // One fixed date for the full scan, the anchor key and both watch scans, so a
  // midnight rollover cannot put the scans on a day the anchor does not cover.
  const pinnedNow = new Date(2026, 10, 25, 12, 0, 0);
  let captured;
  const report = () => ({ entries: [
    { client: 'antigravity', sessionId: 'acp-conv', model: 'm', input: 10 },
    { client: 'antigravity', sessionId: 'nat-conv', model: 'm', input: 20 }
  ] });
  const options = {
    clients: 'antigravity',
    homeDir: fixture.home,
    env: fixture.env,
    osInfo: {},
    now: pinnedNow,
    historyEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: fixture.env },
    onAnchorComputed: value => { captured = value; },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, report()]))
  };
  const full = await collectUsageOnce(options);
  const fullCaptured = captured;
  const closedDay = full.nativeRangeWindows.yesterday.start;
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(full[period].sessions['antigravity:acp-conv'].sessionEntry, 't3');
    assert.equal(full[period].sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');
  }
  assert.equal(full.dailySessionPeriods[closedDay].sessions['antigravity:acp-conv'].sessionEntry, 't3');
  assert.equal(full.dailySessionPeriods[closedDay].sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');

  // Watch tick without conflicts keeps both the ACP-attributed t3 entry and the CLI entry.
  const makeAnchor = () => ({
    dateKey: localTodayKey(pinnedNow),
    today: full.today,
    month: full.month,
    allTime: full.allTime,
    todayPartitions: fullCaptured.todayPartitions,
    sessionIdentityVersion: fullCaptured.sessionIdentityVersion,
    nativePastRanges: fullCaptured.nativePastRanges,
    dailySessionPastDays: fullCaptured.dailySessionPastDays
  });
  const watchClean = await collectUsageOnce({ ...options, todayOnlyAnchor: makeAnchor() });
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(watchClean[period].sessions['antigravity:acp-conv'].sessionEntry, 't3');
    assert.equal(watchClean[period].sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');
  }
  assert.equal(watchClean.dailySessionPeriods[closedDay].sessions['antigravity:acp-conv'].sessionEntry, 't3');
  assert.equal(watchClean.dailySessionPeriods[closedDay].sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');

  // A verified conflict on the entry-only ACP row must record the revocation key and clear all retained copies.
  const stateDb = new sqlite.DatabaseSync(stateDbPath);
  try {
    stateDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
      .run('thread-a', 'Thread A', JSON.stringify({ lineage: {} }));
    stateDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
      .run('thread-b', 'Thread B', JSON.stringify({ lineage: {} }));
    stateDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
      .run('pa', 'thread-a', 'antigravity', JSON.stringify({ nativeThreadRef: { nativeId: 'acp-conv', driver: 'antigravity', strength: 'strong' } }));
    stateDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
      .run('pb', 'thread-b', 'antigravity', JSON.stringify({ nativeThreadRef: { nativeId: 'acp-conv', driver: 'antigravity', strength: 'strong' } }));
  } finally {
    stateDb.close();
  }
  const watchConflict = await collectUsageOnce({ ...options, todayOnlyAnchor: makeAnchor() });
  assert.ok(captured.revokedT3ThreadKeys.includes('antigravity:acp-conv'));
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(watchConflict[period].sessions['antigravity:acp-conv'].sessionEntry, undefined);
    assert.equal(watchConflict[period].sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');
  }
  assert.equal(watchConflict.nativeRanges.yesterday.sessions['antigravity:acp-conv'].sessionEntry, undefined);
  assert.equal(watchConflict.dailySessionPeriods[closedDay].sessions['antigravity:acp-conv'].sessionEntry, undefined);
});

test('a Codex conflict clears the closed-day copy and an unavailable tick cannot resurrect it', async t => {
  // The anchor persistence and the cleanup gates live in the collector's tick
  // loop, so this drives a real handle instead of a bare collectUsageOnce.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-codex-conflict-'));
  const dir = path.join(home, '.t3', 'userdata');
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'statev2.sqlite');
  const stateDb = new sqlite.DatabaseSync(statePath);
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
    .run('app-thread', 'New thread', JSON.stringify({ lineage: { parentThreadId: null, relationshipToParent: null } }));
  stateDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
    .run('p1', 'app-thread', 'codex', JSON.stringify({ nativeThreadRef: { nativeId: 'bound-native', driver: 'codex', strength: 'strong' } }));
  stateDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  // The targeted refresh runs for another client while the Codex session is
  // idle today: its partition row survives the tick only through the anchor.
  let entries = [
    { client: 'codex', sessionId: 'bound-native', model: 'm', input: 10 },
    { client: 'claude', sessionId: 'claude-s1', model: 'm', input: 5 }
  ];
  const report = () => ({ entries });
  handle = startCollector({
    clients: 'codex,claude',
    homeDir: home,
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, report()])),
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const full = updates[0];
  const closedDay = full.nativeRangeWindows.yesterday.start;
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(full[period].sessions['codex:bound-native'].sessionEntry, 't3');
  }
  assert.equal(full.today.sessions['codex:bound-native'].totalTokens, 10);
  assert.equal(full.dailySessionPeriods[closedDay].sessions['codex:bound-native'].sessionEntry, 't3');
  await handle.whenIdle();

  // A second T3 claim on the same Codex session makes the identity ambiguous.
  const conflictDb = new sqlite.DatabaseSync(statePath);
  conflictDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
    .run('thread-b', 'Thread B', JSON.stringify({ lineage: {} }));
  conflictDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
    .run('pb', 'thread-b', 'codex', JSON.stringify({ nativeThreadRef: { nativeId: 'bound-native', driver: 'codex', strength: 'strong' } }));
  conflictDb.close();
  entries = [{ client: 'claude', sessionId: 'claude-s1', model: 'm', input: 5 }];
  assert.ok(await handle.tick('watch', { todayOnly: true, targetClients: ['claude'] }), 'the conflict tick must succeed');
  const conflict = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(conflict[period].sessions['codex:bound-native'].sessionEntry, undefined);
  }
  assert.equal(conflict.dailySessionPeriods[closedDay].sessions['codex:bound-native'].sessionEntry, undefined,
    'the closed-day copy does not keep the revoked entry');
  await handle.whenIdle();
  // queueAnchorWrite never serializes todayPartitions — the saved file carries
  // the frozen windows and the daily copies, so the saved daily copy is the
  // persisted surface to pin here. The row itself must survive: an optional
  // chain would pass vacuously if the collector dropped the session or the
  // whole saved day.
  const savedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  const savedDayRow = savedAnchor.dailySessionPastDays?.[closedDay]?.sessions?.['codex:bound-native'];
  assert.ok(savedDayRow, 'the saved daily copy keeps the session row');
  assert.equal(savedDayRow.totalTokens, 10, 'the saved daily copy keeps the original tokens');
  assert.equal(savedDayRow.sessionEntry, undefined,
    'the saved daily copy does not keep the revoked entry');

  // A later tick whose catalog read is unavailable must not resurrect t3 from
  // the partitions or the frozen windows the merge and the held pass read.
  fs.writeFileSync(statePath, 'this is not a database');
  const updatesBeforeUnavailable = updates.length;
  assert.ok(await handle.tick('watch', { todayOnly: true, targetClients: ['claude'] }), 'the unavailable tick must succeed');
  for (let attempt = 0; attempt < 200 && updates.length === updatesBeforeUnavailable; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.notEqual(updates.length, updatesBeforeUnavailable, 'the unavailable tick publishes its own update');
  const unavailable = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(unavailable[period].sessions['codex:bound-native']?.sessionEntry, undefined,
      'an unavailable read cannot restore the revoked entry');
  }
  // The targeted refresh never rescans Codex, so its Today row reaches the
  // update merged back from the partition: the original tokens stay intact
  // and no held entry rides along.
  assert.equal(unavailable.today.sessions['codex:bound-native'].totalTokens, 10,
    'the merged-back partition row keeps its original tokens');
  await handle.whenIdle();
});

test('a watch-first Codex binding is evidence for the full-scan unbind', async t => {
  // A Codex session first seen on a watch tick has a verified link in its
  // rolling Today partition and its confirmed entry in the separate map, but
  // no frozen row. When the binding disappears before the next full scan, the
  // rebuilt row derives codex-cli without a link — and only the map can prove
  // the prior binding, so the conclusive read records the unbind instead of
  // letting the held-entry pass resurrect the old t3 into the new anchor.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-codex-watchfirst-'));
  const dir = path.join(home, '.t3', 'userdata');
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'statev2.sqlite');
  const stateDb = new sqlite.DatabaseSync(statePath);
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
    .run('app-thread', 'New thread', JSON.stringify({ lineage: { parentThreadId: null, relationshipToParent: null } }));
  stateDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
    .run('p1', 'app-thread', 'codex', JSON.stringify({ nativeThreadRef: { nativeId: 'bound-native', driver: 'codex', strength: 'strong' } }));
  stateDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  // The first full scan runs before the Codex session exists, so the session
  // never gets a frozen row.
  let entries = [{ client: 'claude', sessionId: 'claude-s1', model: 'm', input: 5 }];
  const report = () => ({ entries });
  handle = startCollector({
    clients: 'codex,claude',
    homeDir: home,
    env: {},
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, report()])),
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  assert.ok(!JSON.parse(fs.readFileSync(anchorPath, 'utf8')).today?.sessions?.['codex:bound-native'],
    'the fixture must start without a frozen Codex row');

  // The session appears on a watch tick and the catalog verifies its link.
  entries = [
    { client: 'codex', sessionId: 'bound-native', model: 'm', input: 10 },
    { client: 'claude', sessionId: 'claude-s1', model: 'm', input: 5 }
  ];
  assert.ok(await handle.tick('watch', { todayOnly: true, targetClients: ['codex'] }), 'the watch tick must succeed');
  assert.equal(updates.at(-1).today.sessions['codex:bound-native'].sessionEntry, 't3');
  await handle.whenIdle();
  const savedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(savedAnchor.sessionEntries?.['codex:bound-native'], 't3',
    'the confirmed entry of a window-less session is persisted separately');
  assert.ok(!savedAnchor.today?.sessions?.['codex:bound-native'],
    'the watch-first session still has no frozen row');

  // The binding disappears and the next full scan rebuilds every row without
  // the stored edge. The persisted confirmed entry proves the prior verified
  // binding, so the conclusive read records the complete unbind and the fresh
  // native label stands.
  const unbindDb = new sqlite.DatabaseSync(statePath);
  unbindDb.prepare("DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'p1'").run();
  unbindDb.close();
  assert.ok(await handle.tick('manual'), 'the full scan must succeed');
  const fullScan = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(fullScan[period].sessions['codex:bound-native'].sessionEntry, 'codex-cli',
      'the conclusive unbind keeps the derived native label');
  }
  await handle.whenIdle();
  const unboundAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.notEqual(unboundAnchor.sessionEntries?.['codex:bound-native'], 't3',
    'the replacement anchor does not save the unbound t3 again');
});

test('a repricing rebuild recognizes the conclusive unbind without the frozen anchor', async t => {
  // A pricing change invalidates the anchor before its rebuild scan runs, so
  // the rebuild has no frozen state at all — only the detached confirmed-entry
  // map rides along. The unbind check must consult that map, or a complete
  // catalog read that finds no link derives codex-cli while the held-entry
  // pass upgrades it back to t3 and the replacement anchor saves it again.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-reprice-unbind-'));
  const dir = path.join(home, '.t3', 'userdata');
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'statev2.sqlite');
  const stateDb = new sqlite.DatabaseSync(statePath);
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
    .run('app-thread', 'New thread', JSON.stringify({ lineage: { parentThreadId: null, relationshipToParent: null } }));
  stateDb.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
    .run('p1', 'app-thread', 'codex', JSON.stringify({ nativeThreadRef: { nativeId: 'bound-native', driver: 'codex', strength: 'strong' } }));
  stateDb.close();
  const pricingPath = path.join(home, 'pricing.json');
  fs.writeFileSync(pricingPath, JSON.stringify({ models: {} }));
  let handle;
  t.after(() => {
    handle?.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  let failNextScan = false;
  const report = () => ({ entries: [{ client: 'codex', sessionId: 'bound-native', model: 'm', input: 10 }] });
  handle = startCollector({
    clients: 'codex',
    homeDir: home,
    env: {},
    // The test needs only the in-memory anchor: persistence would read and
    // overwrite the developer's real collector-anchor.json, because the
    // anchor path comes from the shared data dir, not from homeDir.
    anchorPersistenceEnabled: false,
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: false,
    dailySessionSyncEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: {} },
    pricingPath,
    runTokscale: async () => {
      if (failNextScan) {
        failNextScan = false;
        throw new Error('fixture scan failure');
      }
      return report();
    },
    runTokscaleWindows: async ({ windows }) => {
      if (failNextScan) {
        failNextScan = false;
        throw new Error('fixture scan failure');
      }
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(updates[0][period].sessions['codex:bound-native'].sessionEntry, 't3');
  }

  // The pricing change invalidates the anchor; the first rebuild fails, so the
  // retry starts with no anchor at all — only the detached confirmed-entry map
  // rides along. The binding disappears while the catalog itself stays
  // readable: the retry's read is conclusive.
  fs.writeFileSync(pricingPath, JSON.stringify({ models: { fixture: { input_cost_per_million_tokens: 2 } } }));
  const unbindDb = new sqlite.DatabaseSync(statePath);
  unbindDb.prepare("DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'p1'").run();
  unbindDb.close();
  failNextScan = true;
  assert.equal(await handle.tick('manual'), false, 'the failed rebuild reports an unsuccessful tick');
  assert.equal(updates.length, 1, 'the failed rebuild publishes no update');
  assert.ok(await handle.tick('manual'), 'the retry must succeed');
  assert.equal(updates.length, 2, 'the retry publishes the rebuilt update');
  const rebuilt = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(rebuilt[period].sessions['codex:bound-native'].sessionEntry, 'codex-cli',
      'the detached map proves the prior binding, so the conclusive unbind stands');
  }
  await handle.whenIdle();
});

test('an entry-only upgrade syncs the saved Yesterday range and survives an unavailable next tick', async t => {
  // The saved anchor carries the pre-upgrade CLI label in yesterday's range;
  // the fresh today window proves t3. The upgrade must join the saved range,
  // or an unavailable read on the next tick resurfaces the old label. The
  // fill loop lives in the collector's anchored-tick path, so this drives a
  // real handle.tick instead of a bare collectUsageOnce.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-yd-upgrade-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  const nativeRoot = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(nativeRoot, { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const nativePath = path.join(nativeRoot, 'conversation_summaries.db');
  const nativeDb = new sqlite.DatabaseSync(nativePath);
  nativeDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  // The conversation is first known only to the native CLI store, so the full
  // scan attributes the CLI entry — including yesterday's saved range.
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  const report = () => ({ entries: [
    { client: 'antigravity', sessionId: 'acp-conv', model: 'm', input: 10 }
  ] });
  let windowsScans = 0;
  handle = startCollector({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      windowsScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].today.sessions['antigravity:acp-conv'].sessionEntry, 'antigravity-cli');
  const windowsScansBaseline = windowsScans;
  await handle.whenIdle();
  const savedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  const savedEntries = Object.values(savedAnchor.nativePastRanges?.periods || {})
    .map(period => period.sessions?.['antigravity:acp-conv']?.sessionEntry).filter(Boolean);
  assert.ok(savedEntries.length > 0, 'the fixture saved past-range rows for the session');
  assert.ok(savedEntries.every(entry => entry === 'antigravity-cli'),
    'the pre-upgrade label is what the saved ranges hold');

  // The T3-owned ACP store gains the conversation; the anchored tick proves
  // t3 and must upgrade today plus every saved range, not only the windows.
  const acpDb = new sqlite.DatabaseSync(acpPath);
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  acpDb.close();
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] });
  assert.equal(windowsScans, windowsScansBaseline,
    'the upgrade tick must reuse the anchor instead of running a full-window scan');
  const upgraded = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(upgraded[period].sessions['antigravity:acp-conv'].sessionEntry, 't3');
  }
  await handle.whenIdle();
  const upgradedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  // Yesterday's own disk row, asserted directly: an aggregate over all saved
  // ranges (or a later range composition from Today) could mask a missing
  // saved value here.
  assert.equal(upgradedAnchor.nativePastRanges?.periods?.yesterday?.sessions?.['antigravity:acp-conv']?.sessionEntry, 't3',
    'the confirmed upgrade joins the saved Yesterday row itself, not only the live windows');

  // The next read goes unavailable: the ACP row becomes a confirmed miss
  // (the catalog stays unreadable). Nothing fresh is established this pass,
  // and the held attribution survives on the served rows.
  const acpWrite = new sqlite.DatabaseSync(acpPath);
  acpWrite.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('acp-conv');
  acpWrite.close();
  const nativeWrite = new sqlite.DatabaseSync(nativePath);
  nativeWrite.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('acp-conv');
  nativeWrite.close();
  // A different stamp from the upgrade tick's, or the retained validation
  // cache would keep treating the deleted rows as current evidence.
  const later = new Date(Date.now() + 15000);
  fs.utimesSync(acpPath, later, later);
  fs.utimesSync(nativePath, later, later);
  // The catalog goes unreadable too, so the binding read is genuinely
  // unavailable instead of completing and deriving a native label.
  fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
  const unavailableBefore = updates.length;
  assert.ok(await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] }), 'the unavailable tick must succeed');
  assert.equal(updates.length, unavailableBefore + 1, 'the unavailable tick must publish a new update');
  assert.equal(windowsScans, windowsScansBaseline,
    'the unavailable tick must stay anchored too');
  const unavailable = updates.at(-1);
  assert.equal(unavailable.today.sessions['antigravity:acp-conv'].sessionEntry, 't3',
    'the held attribution survives the unavailable read on Today too');
  assert.equal(unavailable.nativeRanges?.yesterday?.sessions['antigravity:acp-conv']?.sessionEntry, 't3',
    'yesterday keeps the upgraded label instead of resurfacing the CLI one');
  // The final anchor write is async: wait for the drain before cleanup, or
  // an in-flight write holds the directory and rmSync fails with ENOTEMPTY.
  await handle.whenIdle();
});

test('a first Unknown-to-t3 confirmation on a frozen row persists and survives an unavailable read', async t => {
  // The anchor's frozen Today row exists but carries no entry. The anchored
  // windows confirm t3 this tick, so the fill must cover the key even though
  // the attributed-key index does not know it yet — the next unavailable read
  // otherwise erases a confirmed entry that no revocation removed.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-unknown-up-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`
CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )
  `);
  }
  // Only the native store knows the conversation at full-scan time, and the
  // T3 catalog is unreadable, so the binding check is inconclusive: the row
  // freezes without any entry at all (the true first-attribution case).
  fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('first-conv', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  let windowsScans = 0;
  const report = () => ({ entries: [
    { client: 'antigravity', sessionId: 'first-conv', model: 'm', input: 10 }
  ] });
  handle = startCollector({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      windowsScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  await handle.whenIdle();
  const preAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(preAnchor.today.sessions['antigravity:first-conv']?.sessionEntry, undefined,
    'the frozen row starts unattributed — the true first-attribution case');

  // The T3-owned ACP store gains the conversation; the anchored tick confirms
  // t3 and the frozen row must join the save even though the key was not in
  // the attributed-key index before this tick.
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('first-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  acpDb.close();
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] });
  assert.equal(windowsScans, 1, 'the anchored tick must reuse the anchor');
  const upgraded = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(upgraded[period].sessions['antigravity:first-conv'].sessionEntry, 't3');
  }
  await handle.whenIdle();
  const upgradedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(upgradedAnchor.today.sessions['antigravity:first-conv'].sessionEntry, 't3',
    'the first confirmation persists on the frozen row itself');

  // The next read goes unavailable: the held attribution survives everywhere.
  fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
  const acpWrite = new sqlite.DatabaseSync(acpPath);
  acpWrite.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('first-conv');
  acpWrite.close();
  const later = new Date(Date.now() + 15000);
  fs.utimesSync(acpPath, later, later);
  const unavailableBefore = updates.length;
  assert.ok(await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] }), 'the watch tick must succeed');
  assert.equal(updates.length, unavailableBefore + 1, 'the watch tick must publish a new update');
  const unavailable = updates.at(-1);
  assert.equal(unavailable.today.sessions['antigravity:first-conv'].sessionEntry, 't3',
    'the held attribution survives the unavailable read');
});

test('delta and anchor persistence upgrade a saved native-CLI entry when T3 is confirmed without a link change', async t => {
  // Delta path upgrades native CLI -> t3 and keeps t3 against a native observation.
  const base = normalizePeriod({ sessions: {
    s: { client: 'antigravity', sessionId: 'conv-1', totalTokens: 20, sessionEntry: 'antigravity-cli' },
    keep: { client: 'antigravity', sessionId: 'conv-2', totalTokens: 15, sessionEntry: 't3' }
  } });
  const anchor = normalizePeriod({ sessions: {
    s: { client: 'antigravity', sessionId: 'conv-1', totalTokens: 10, sessionEntry: 'antigravity-cli' },
    keep: { client: 'antigravity', sessionId: 'conv-2', totalTokens: 10, sessionEntry: 't3' }
  } });
  const fresh = normalizePeriod({ sessions: {
    s: { client: 'antigravity', sessionId: 'conv-1', totalTokens: 15, sessionEntry: 't3' },
    keep: { client: 'antigravity', sessionId: 'conv-2', totalTokens: 12, sessionEntry: 'antigravity-cli' }
  } });
  const delta = applyPeriodDelta(base, fresh, anchor);
  assert.equal(delta.sessions['antigravity:conv-1'].sessionEntry, 't3');
  assert.equal(delta.sessions['antigravity:conv-2'].sessionEntry, 't3');

  // Anchor update path upgrades saved anchor rows and persists the change to disk.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-anchor-upgrade-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  nativeDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const updates = [];
  const report = () => ({ entries: [
    { client: 'antigravity', sessionId: 'upgrade-conv', model: 'm', input: 20 }
  ] });
  let windowsScans = 0;
  handle = startCollector({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      windowsScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].month.sessions['antigravity:upgrade-conv'].sessionEntry, 'antigravity-cli');

  // ACP row arrives without a statev2 link change; an anchored watch tick upgrades the saved anchor to t3.
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('upgrade-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  acpDb.close();
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  const windowsScansBeforeTick = windowsScans;
  await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] });
  // The disk assertion below only proves the anchored persistence path if
  // this tick really was anchored: a full scan would rewrite every window.
  assert.equal(windowsScans, windowsScansBeforeTick,
    'the anchored tick must reuse the anchor instead of running a full-window scan');
  const upgraded = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(upgraded[period].sessions['antigravity:upgrade-conv'].sessionEntry, 't3');
  }
  await handle.whenIdle();
  const savedAnchor = JSON.parse(fs.readFileSync(path.join(shared, 'collector-anchor.json'), 'utf8'));
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(savedAnchor[period].sessions['antigravity:upgrade-conv'].sessionEntry, 't3');
  }
});

test('a first t3 on a broader-only frozen row persists without a Today row', async t => {
  // A session idle at the full scan has Month/All Time rows but no Today row;
  // when it resumes with ACP-only t3 evidence, the save must reach the
  // broader frozen rows even though neither the index nor anchor.today knows
  // the key — an unavailable read would otherwise erase the confirmation.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-broader-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  // Only the native store knows the conversation, and the T3 catalog is
  // unreadable, so the binding check is inconclusive: the windows freeze it
  // without any entry — the true unindexed first-attribution case. The today
  // scan omits it entirely (idle today).
  fs.writeFileSync(path.join(t3Home, 'userdata', 'statev2.sqlite'), 'this is not a database');
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('idle-conv', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  let windowsScans = 0;
  let todayEntries = [];
  const windowsReport = (name) => name === 'today' ? { entries: [] } : { entries: [
    { client: 'antigravity', sessionId: 'idle-conv', model: 'm', input: 30 }
  ] };
  handle = startCollector({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => ({ entries: todayEntries }),
    runTokscaleWindows: async ({ windows }) => {
      windowsScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, windowsReport(name)]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  const windowsScansBaseline = windowsScans;
  assert.equal(updates[0].today.sessions['antigravity:idle-conv'], undefined,
    'the idle session has no Today row');
  await handle.whenIdle();
  const preAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  // Presence first, then the entry: optional chaining would let a missing row
  // masquerade as an unattributed one and hollow out the regression.
  assert.ok(preAnchor.month.sessions['antigravity:idle-conv'], 'Month holds the frozen row');
  assert.ok(preAnchor.allTime.sessions['antigravity:idle-conv'], 'All Time holds the frozen row');
  assert.equal(preAnchor.month.sessions['antigravity:idle-conv'].sessionEntry, undefined,
    'Month starts unattributed — only the new unindexed path can fill it');
  assert.equal(preAnchor.allTime.sessions['antigravity:idle-conv'].sessionEntry, undefined,
    'All Time starts unattributed too');
  assert.equal(preAnchor.sessionEntries?.['antigravity:idle-conv'], undefined,
    'the entry map does not hold the key — the frozen rows are the only copy');

  // The session resumes today with T3-owned ACP evidence; the windows confirm
  // t3 and the broader frozen rows must join the save.
  todayEntries = [{ client: 'antigravity', sessionId: 'idle-conv', model: 'm', input: 10 }];
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('idle-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  acpDb.close();
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] });
  assert.equal(windowsScans, windowsScansBaseline,
    'the anchored tick must reuse the anchor instead of running a full-window scan');
  const resumed = updates.at(-1);
  assert.equal(resumed.today.sessions['antigravity:idle-conv'].sessionEntry, 't3');
  await handle.whenIdle();
  const upgradedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(upgradedAnchor.month.sessions['antigravity:idle-conv'].sessionEntry, 't3',
    'the first confirmation reaches the broader frozen row without a Today row');
});

test('a failed anchor write is retried by a later unchanged anchored tick', async t => {
  // Same skeleton as the anchor-upgrade test: readable empty T3 catalog with
  // the T3-owned ACP store beside the native store.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-anchor-retry-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const updates = [];
  const report = () => ({ entries: [
    { client: 'antigravity', sessionId: 'retry-conv', model: 'm', input: 20 }
  ] });
  // The clock is pinned so no tick can roll the date over: a rollover would
  // invalidate the anchor and let a full scan write the expected file even
  // with the pending-write retry broken.
  let windowsScans = 0;
  handle = startCollector({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      windowsScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  const windowsScansBaseline = windowsScans;

  // Block the anchor write: the saved path now points at a directory, so
  // the write fails after the in-memory anchor has already changed. The
  // first tick's async write must land before the path becomes a directory.
  await handle.whenIdle();
  fs.rmSync(anchorPath);
  fs.mkdirSync(anchorPath);

  // The ACP row arrives and the anchored tick upgrades every period in
  // memory, while the blocked write leaves the saved copy behind.
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('retry-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  acpDb.close();
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] });
  assert.equal(windowsScans, windowsScansBaseline,
    'the first watch tick must stay anchored instead of running a full-window scan');
  // The blocked drain must finish (and park) before the path is freed: a
  // late write could otherwise land after the directory is removed, and
  // the retry tick would then assert against that stray write instead of
  // its own retry.
  await handle.whenIdle();
  const upgraded = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(upgraded[period].sessions['antigravity:retry-conv'].sessionEntry, 't3');
  }
  assert.equal(fs.statSync(anchorPath).isDirectory(), true,
    'the failed write must not have replaced the blocked path');

  // A later tick with nothing new to save still retries the pending write,
  // so a restart cannot load an older attribution than the one being served.
  fs.rmSync(anchorPath, { recursive: true });
  await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] });
  assert.equal(windowsScans, windowsScansBaseline,
    'the retry tick must stay anchored too');
  await handle.whenIdle();
  const savedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(savedAnchor[period].sessions['antigravity:retry-conv'].sessionEntry, 't3');
  }
});

test('a same-tick revocation and upgrade both land in the saved Yesterday range', async t => {
  // The captured ranges are built before this tick's entry fill, and a
  // revocation replaces the saved ranges wholesale. The saved-range sync
  // must run after that replacement, or the upgrade is lost from Yesterday.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-yd-order-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const statePath = path.join(t3Home, 'userdata', 'statev2.sqlite');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  // acp-conv is T3-owned from the start; nat-conv is a plain CLI run.
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('acp-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('nat-conv', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  const report = () => ({ entries: [
    { client: 'antigravity', sessionId: 'acp-conv', model: 'm', input: 10 },
    { client: 'antigravity', sessionId: 'nat-conv', model: 'm', input: 20 }
  ] });
  let windowsScans = 0;
  handle = startCollector({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      windowsScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].today.sessions['antigravity:acp-conv'].sessionEntry, 't3');
  const windowsScansBaseline = windowsScans;
  assert.equal(updates[0].today.sessions['antigravity:nat-conv'].sessionEntry, 'antigravity-cli');

  // One tick carries both a verified conflict (two T3 threads claim
  // acp-conv) and an upgrade (nat-conv gains a T3-owned ACP row).
  const stateWrite = new sqlite.DatabaseSync(statePath);
  try {
    stateWrite.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
      .run('thread-a', 'Thread A', JSON.stringify({ lineage: {} }));
    stateWrite.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)')
      .run('thread-b', 'Thread B', JSON.stringify({ lineage: {} }));
    stateWrite.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
      .run('pa', 'thread-a', 'antigravity', JSON.stringify({ nativeThreadRef: { nativeId: 'acp-conv', driver: 'antigravity', strength: 'strong' } }));
    stateWrite.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
      .run('pb', 'thread-b', 'antigravity', JSON.stringify({ nativeThreadRef: { nativeId: 'acp-conv', driver: 'antigravity', strength: 'strong' } }));
  } finally {
    stateWrite.close();
  }
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('nat-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  fs.utimesSync(statePath, future, future);
  await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] });
  assert.equal(windowsScans, windowsScansBaseline,
    'the revocation tick must stay anchored instead of running a full-window scan');
  const mixed = updates.at(-1);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(mixed[period].sessions['antigravity:acp-conv'].sessionEntry, undefined,
      'the verified conflict revokes the entry');
    assert.equal(mixed[period].sessions['antigravity:nat-conv'].sessionEntry, 't3',
      'the confirmed ACP row upgrades the CLI entry');
  }
  await handle.whenIdle();
  const savedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  const yesterday = savedAnchor.nativePastRanges?.periods?.yesterday?.sessions || {};
  assert.equal(yesterday['antigravity:nat-conv']?.sessionEntry, 't3',
    'the upgrade lands in the saved range even when a revocation replaced it');
  // Revocation is attribution-only: the accounting row itself must survive
  // with its original tokens, then lose its sessionEntry.
  assert.ok(yesterday['antigravity:acp-conv'], 'the revoked session keeps its usage row');
  assert.equal(yesterday['antigravity:acp-conv'].totalTokens, 10,
    'the revoked session keeps its original token count');
  assert.equal(yesterday['antigravity:acp-conv'].sessionEntry, undefined,
    'the revocation clears the saved range too');
});

test('a watch-first-seen session keeps its confirmed entry across a restart', async t => {
  // A session that first appears on a watch tick has no row in the frozen
  // anchor windows, so its confirmed entry persists in a separate display
  // map and is restored by key after the anchor validates — never as a warm
  // usage row in the delta baseline.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-map-restart-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('conv-a', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  let windowsScans = 0;
  const sessions = ['conv-a'];
  const report = () => ({ entries: sessions.map(id => ({ client: 'antigravity', sessionId: id, model: 'm', input: 10 })) });
  const collectorOptions = (updateSink = updates) => ({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      windowsScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updateSink.push(value)
  });
  handle = startCollector(collectorOptions());
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates[0].today.sessions['antigravity:conv-a'].sessionEntry, 'antigravity-cli');

  // conv-b appears on a watch tick with T3-owned ACP evidence and no row in
  // any frozen anchor window.
  sessions.push('conv-b');
  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('conv-b', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  const seenBefore = updates.length;
  assert.ok(await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] }), 'the watch tick must succeed');
  assert.equal(updates.length, seenBefore + 1, 'the watch tick must publish a new update');
  const seen = updates.at(-1);
  assert.equal(seen.today.sessions['antigravity:conv-b'].sessionEntry, 't3');
  await handle.whenIdle();
  const savedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(savedAnchor.sessionEntries?.['antigravity:conv-b'], 't3',
    'the confirmed entry of a window-less session is persisted separately');

  // The evidence disappears (a confirmed miss) and the collector restarts.
  // A trusted anchor makes the restarted collector's first tick anchored, so
  // the map is what can carry the attribution across the restart.
  acpDb.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('conv-b');
  const later = new Date(Date.now() + 15000);
  fs.utimesSync(acpPath, later, later);
  handle.stop();
  // Pin the restart to the full-scan path: fullScanAt after the pinned now
  // makes the trust check reject the anchor deterministically, so the restart
  // always runs the full-scan startup and restores attribution from the map.
  await handle.whenIdle();
  const pinnedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  pinnedAnchor.fullScanAt = new Date(2026, 10, 25, 12, 30, 0).toISOString();
  fs.writeFileSync(anchorPath, JSON.stringify(pinnedAnchor));
  const restartUpdates = [];
  const restartScansBaseline = windowsScans;
  handle = startCollector(collectorOptions(restartUpdates));
  for (let attempt = 0; attempt < 200 && !restartUpdates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(windowsScans, restartScansBaseline + 1,
    'the full-scan restart must run the one expected full-window scan');
  const restarted = restartUpdates.at(-1);
  assert.equal(restarted.today.sessions['antigravity:conv-b'].sessionEntry, 't3',
    'the restarted collector restores the held entry from the persisted map');
  await handle.whenIdle();
  const carriedAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  // The full-scan restart restores the served rows from the map and saves the
  // restored entry on the fresh windows; the map keeps the value for any
  // later tick whose windows do not cover it.
  assert.equal(carriedAnchor.today?.sessions?.['antigravity:conv-b']?.sessionEntry, 't3',
    'the restored entry rides the saved windows after the full-scan restart');

  // A further anchored tick keeps the restored attribution serving.
  const restoredBefore = restartUpdates.length;
  assert.ok(await handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] }), 'the restoration tick must succeed');
  assert.equal(restartUpdates.length, restoredBefore + 1, 'the restoration tick must publish a new update');
  const restored = restartUpdates.at(-1);
  assert.equal(restored.today.sessions['antigravity:conv-b'].sessionEntry, 't3',
    'the map keeps restoring the held entry after the anchor validates');
  assert.equal(restored.month.sessions['antigravity:conv-b'].sessionEntry, 't3',
    'the broader served periods restore the held entry too');
  assert.equal(restored.today.sessions['antigravity:conv-a'].sessionEntry, 'antigravity-cli',
    'a covered session re-establishes its native entry from fresh evidence');
});

test('a corrupt persisted past-day entry is dropped at the anchor restore', async t => {
  // dailySessionPastDays rides the same anchor file; an invalid entry on a
  // past-day row must not reach the Trends entry chips, which insert the
  // value into HTML without escaping.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-pastday-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpDb = new sqlite.DatabaseSync(path.join(acpRoot, 'conversation_summaries.db'));
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('conv-a', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  let sink;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  sink = updates;
  let pastDayScans = 0;
  const sessions = ['conv-a'];
  const report = () => ({ entries: sessions.map(id => ({ client: 'antigravity', sessionId: id, model: 'm', input: 10 })) });
  handle = startCollector({
        clients: 'antigravity', homeDir: home, env: { T3CODE_HOME: t3Home }, osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false, historyEnabled: false, dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false, limitsEnabled: false, wslScanEnabled: false,
    sessionActivityPolling: false, watchEnabled: false,
    nativeRangesEnabled: true, dailySessionSyncEnabled: true,
    intervalMs: 3600000, allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      pastDayScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => sink.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  handle.stop();
  const savedOnce = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.ok(Object.keys(savedOnce.dailySessionPastDays || {}).length,
    'the fixture must produce past-day rows');

  // Corrupt a past-day row's entry the way a locally edited anchor could.
  const dayKey = Object.keys(savedOnce.dailySessionPastDays)[0];
  const rowKey = Object.keys(savedOnce.dailySessionPastDays[dayKey].sessions)[0];
  savedOnce.dailySessionPastDays[dayKey].sessions[rowKey].sessionEntry = '<img src=x onerror=alert(1)>';
  savedOnce.fullScanAt = new Date(2026, 10, 25, 11, 0, 0).toISOString();
  fs.writeFileSync(anchorPath, JSON.stringify(savedOnce));

  // Pin both clocks: the injected clock drives the collector, and the real
  // Date.now() (which the full-scan-due check uses) is frozen 30 minutes
  // after the saved fullScanAt — inside the hour, so the restart must stay
  // anchored and the restored rows are what the assertions see, regardless
  // of the wall clock this test runs under.
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 25, 11, 30, 0) });

  const restartUpdates = [];
  sink = restartUpdates;
  // The first collector's startup full scan also counts; the restart must
  // not add another one.
  const pastDayScansBaseline = pastDayScans;
  handle = startCollector({
        clients: 'antigravity', homeDir: home, env: { T3CODE_HOME: t3Home }, osInfo: {},
    now: new Date(2026, 10, 25, 12, 5, 0),
    projectsEnabled: false, historyEnabled: false, dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false, limitsEnabled: false, wslScanEnabled: false,
    sessionActivityPolling: false, watchEnabled: false,
    nativeRangesEnabled: true, dailySessionSyncEnabled: true,
    intervalMs: 3600000, allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    // The replacement collector must count its own window scans too, or a
    // full-window scan on restart would slip past the count assertion.
    runTokscaleWindows: async ({ windows }) => {
      pastDayScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => sink.push(value)
  });
  for (let attempt = 0; attempt < 200 && !restartUpdates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  handle.stop();
  // The restore boundary fixes the in-memory anchor; an anchored tick with
  // nothing to save does not rewrite the file, so the served record is what
  // the renderer would consume. The pinned clocks keep the tick anchored,
  // so this publication is built from the restored rows — a full-window
  // scan would have replaced them wholesale (and would show here as a
  // scan count).
  assert.equal(pastDayScans, pastDayScansBaseline,
    'the pinned clocks keep the restart anchored instead of rescanning');
  const served = restartUpdates.at(-1).dailySessionPeriods?.[dayKey];
  assert.ok(served, 'the restarted collector publishes the retained day');
  // The corrupt value is gone: the restore drops it, and the row carries
  // at most a bounded fresh label (the native store re-derives its own)
  // — never the unbounded string the file held.
  assert.notEqual(served.sessions[rowKey].sessionEntry, '<img src=x onerror=alert(1)>',
    'the invalid past-day entry does not reach the served record');
  assert.ok(served.sessions[rowKey].sessionEntry === undefined
    || served.sessions[rowKey].sessionEntry === 'antigravity-cli',
    'any surviving value is the row\'s own native entry — the fixture has no verified T3 binding, so t3 must fail');
  assert.ok(served.sessions[rowKey].totalTokens > 0,
    'the row keeps its usage; only the entry is dropped');
});

test('a corrupt persisted row entry cannot erase frozen-row attribution across a full scan', async t => {
  // An anchor written outside the widget may hold an invalid entry on a
  // frozen row. The load boundary must drop it, or the Today row's invalid
  // value shadows the valid Month entry in the held-value lookup and a full
  // scan that omits the session erases the attribution entirely.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-rowfix-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpDb = new sqlite.DatabaseSync(path.join(acpRoot, 'conversation_summaries.db'));
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('conv-a', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  const sessions = ['conv-a'];
  const report = () => ({ entries: sessions.map(id => ({ client: 'antigravity', sessionId: id, model: 'm', input: 10 })) });
  const collectorOptions = (updateSink = updates) => ({
    clients: 'antigravity',
    homeDir: home,
    env: { T3CODE_HOME: t3Home },
    osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false,
    historyEnabled: false,
    dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false,
    limitsEnabled: false,
    wslScanEnabled: false,
    sessionActivityPolling: false,
    watchEnabled: false,
    nativeRangesEnabled: true,
    dailySessionSyncEnabled: true,
    intervalMs: 3600000,
    allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updateSink.push(value)
  });
  handle = startCollector(collectorOptions());
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].today.sessions['antigravity:conv-a'].sessionEntry, 'antigravity-cli');
  await handle.whenIdle();
  handle.stop();

  // Corrupt the persisted Today row the way external input could, and pin
  // fullScanAt inside the trust window so the restart adopts the anchor and
  // its immediately due full scan replaces it.
  const saved = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(saved.month.sessions['antigravity:conv-a'].sessionEntry, 'antigravity-cli');
  saved.today.sessions['antigravity:conv-a'].sessionEntry = '';
  saved.fullScanAt = new Date(2026, 10, 25, 11, 0, 0).toISOString();
  fs.writeFileSync(anchorPath, JSON.stringify(saved));

  // The restart's full scan omits the session entirely.
  sessions.length = 0;
  const restartUpdates = [];
  const restartOptions = collectorOptions(restartUpdates);
  const restartWindows = [];
  const restartWindowsScan = restartOptions.runTokscaleWindows;
  restartOptions.runTokscaleWindows = async ({ windows }) => {
    restartWindows.push(...windows.map(({ name }) => name));
    return restartWindowsScan({ windows });
  };
  // Only the anchor-trust window takes the injected clock; loop() judges the
  // saved fullScanAt with the wall clock. Pin it past the fixture's noon so
  // the restart takes the full-scan path on any day this test runs — a wall
  // clock inside the fixture hour would run Today-only and never exercise
  // the intended rebuild.
  const realNow = Date.now;
  Date.now = () => new Date(2026, 10, 25, 12, 30, 0).getTime();
  t.after(() => {
    Date.now = realNow;
  });
  handle = startCollector(restartOptions);
  for (let attempt = 0; attempt < 200 && !restartUpdates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(restartUpdates.length, 1);
  assert.ok(restartWindows.includes('month'),
    'the restart takes the full-scan path and rescans the month window');
  const restarted = restartUpdates.at(-1);
  assert.equal(restarted.today.sessions['antigravity:conv-a'], undefined,
    'the scan omits the session, so no served row carries it');
  await handle.whenIdle();
  const carried = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(carried.sessionEntries?.['antigravity:conv-a'], 'antigravity-cli',
    'the Month-held attribution survives the omitting scan through the carried prior');
});

test('a corrupt entry in the saved native range is dropped at the anchor restore', async t => {
  // An invalid entry on a saved native range row must not come back as a
  // filter choice in the Sessions list. The saved session projection rides
  // the same restore sanitize, but the served projection rebuilds from each
  // tick's own scan — the anchor copy only feeds revocation cleanup and
  // persistence — so this fixture asserts the row the restore publishes.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-nativeviews-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpDb = new sqlite.DatabaseSync(path.join(acpRoot, 'conversation_summaries.db'));
  const nativeDb = new sqlite.DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('conv-a', 'Native Task', '', '[]', '2026-11-25T08:00:00Z', '', '');
  nativeDb.close();
  acpDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { nativeDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  let nativeRangeScans = 0;
  const report = () => ({ entries: [{ client: 'antigravity', sessionId: 'conv-a', model: 'm', input: 10 }] });
  handle = startCollector({
    clients: 'antigravity', homeDir: home, env: { T3CODE_HOME: t3Home }, osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false, historyEnabled: false, dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false, limitsEnabled: false, wslScanEnabled: false,
    sessionActivityPolling: false, watchEnabled: false,
    nativeRangesEnabled: true, dailySessionSyncEnabled: true,
    intervalMs: 3600000, allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => {
      nativeRangeScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  handle.stop();
  const savedOnce = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  const savedRange = Object.entries(savedOnce.nativePastRanges?.periods || {})
    .find(([, period]) => Object.keys(period?.sessions || {}).length > 0);
  assert.ok(savedRange, 'the fixture must save at least one native range row');
  const [rangeName, rowKey] = [savedRange[0], Object.keys(savedRange[1].sessions)[0]];
  const savedTokens = savedRange[1].sessions[rowKey].totalTokens;
  savedOnce.nativePastRanges.periods[rangeName].sessions[rowKey].sessionEntry = 'imported-entry';
  savedOnce.fullScanAt = new Date(2026, 10, 25, 11, 0, 0).toISOString();
  fs.writeFileSync(anchorPath, JSON.stringify(savedOnce));

  // Pin both clocks so the restart stays anchored and the restored rows are
  // what the assertions see (see the past-day restore test for the reasoning).
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 25, 11, 30, 0) });
  const restartUpdates = [];
  // The first collector's startup full scan also counts; the restart must
  // not add another one.
  const nativeRangeScansBaseline = nativeRangeScans;
  handle = startCollector({
    clients: 'antigravity', homeDir: home, env: { T3CODE_HOME: t3Home }, osInfo: {},
    now: new Date(2026, 10, 25, 12, 5, 0),
    projectsEnabled: false, historyEnabled: false, dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false, limitsEnabled: false, wslScanEnabled: false,
    sessionActivityPolling: false, watchEnabled: false,
    nativeRangesEnabled: true, dailySessionSyncEnabled: true,
    intervalMs: 3600000, allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    // The replacement collector must count its own window scans too, or a
    // full-window scan on restart would slip past the count assertion.
    runTokscaleWindows: async ({ windows }) => {
      nativeRangeScans += 1;
      return Object.fromEntries(windows.map(({ name }) => [name, report()]));
    },
    onUpdate: value => restartUpdates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !restartUpdates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();
  handle.stop();
  // An unexpected full-window scan would rebuild the same row with the same
  // tokens and no entry, so the restore assertions below would pass without
  // testing the restored row. The pinned clocks keep the restart anchored.
  assert.equal(nativeRangeScans, nativeRangeScansBaseline,
    'the pinned clocks keep the restart anchored instead of rescanning');
  const served = restartUpdates.at(-1);
  // The entry check only means something if the restored row is actually
  // served: the row must exist with the tokens the scan produced, so a
  // dropped row cannot pass the assertion vacuously.
  const servedRow = served.nativeRanges?.[rangeName]?.sessions?.[rowKey];
  assert.ok(servedRow, 'the restored native range must still publish the row');
  assert.equal(servedRow.totalTokens, savedTokens, 'the restore keeps the row accounting');
  assert.notEqual(servedRow.sessionEntry, 'imported-entry',
    'the saved native range must not serve the invalid entry');
});

test('a failed anchor write after stop() gets one further attempt', async t => {
  // stop()'s last-chance check runs before the in-flight drain fails; without
  // a further attempt the parked snapshot never reaches disk and a graceful
  // replacement reads the older file.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-entry-stopwrite-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
  const nativeRoot = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(nativeRoot, { recursive: true });
  const stateDb = new sqlite.DatabaseSync(path.join(t3Home, 'userdata', 'statev2.sqlite'));
  stateDb.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, provider_thread_id TEXT, root_node_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
  `);
  stateDb.close();
  const acpPath = path.join(acpRoot, 'conversation_summaries.db');
  const acpDb = new sqlite.DatabaseSync(acpPath);
  const nativeDb = new sqlite.DatabaseSync(path.join(nativeRoot, 'conversation_summaries.db'));
  for (const db of [acpDb, nativeDb]) {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
      workspace_uris TEXT, last_modified_time TEXT,
      parent_conversation_id TEXT, agent_name TEXT
    )`);
  }
  nativeDb.close();
  const shared = path.join(home, 'shared');
  const anchorPath = path.join(shared, 'collector-anchor.json');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    try { acpDb.close(); } catch (_) {}
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const updates = [];
  const report = () => ({ entries: [{ client: 'antigravity', sessionId: 'stop-conv', model: 'm', input: 20 }] });
  handle = startCollector({
    clients: 'antigravity', homeDir: home, env: { T3CODE_HOME: t3Home }, osInfo: {},
    now: new Date(2026, 10, 25, 12, 0, 0),
    projectsEnabled: false, historyEnabled: false, dailyHistoryArchiveEnabled: false,
    codexLocalUsageEnabled: false, limitsEnabled: false, wslScanEnabled: false,
    sessionActivityPolling: false, watchEnabled: false,
    intervalMs: 3600000, allTimeSince: '2024-01-01',
    sessionMetadataDeps: { sqlite, env: { T3CODE_HOME: t3Home } },
    runTokscale: async () => report(),
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(({ name }) => [name, report()])),
    onUpdate: value => updates.push(value)
  });
  for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await handle.whenIdle();

  // Block the saved path, then let the first rename attempt hang so stop()
  // can run while the drain is still in flight — the exact window where the
  // parked retry would be lost.
  fs.rmSync(anchorPath);
  fs.mkdirSync(anchorPath);
  const realRename = fs.promises.rename;
  let renameCalls = 0;
  let releaseFirstRename = () => {};
  const firstRenameGate = new Promise((resolve) => { releaseFirstRename = resolve; });
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    renameCalls += 1;
    if (renameCalls === 1) {
      await firstRenameGate;
      throw Object.assign(new Error('blocked'), { code: 'EPERM' });
    }
    if (renameCalls <= 4) throw Object.assign(new Error('blocked'), { code: 'EPERM' });
    // The retry after stop(): free the blocked path and let the real write through.
    fs.rmSync(anchorPath, { recursive: true, force: true });
    return realRename(from, to);
  });

  acpDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('stop-conv', 'T3 ACP Task', '', '[]', '2026-11-25T08:05:00Z', '', '');
  acpDb.close();
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(acpPath, future, future);
  const tickPromise = handle.tick('watch', { todayOnly: true, targetClients: ['antigravity'] })
    .catch(() => {});
  for (let attempt = 0; attempt < 200 && renameCalls === 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(renameCalls >= 1, 'the tick must reach the rename before stop()');
  handle.stop();
  releaseFirstRename();
  await tickPromise;
  await handle.whenIdle();

  const finalAnchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  assert.equal(finalAnchor.month.sessions['antigravity:stop-conv']?.sessionEntry, 't3',
    'the snapshot parked after stop() still reaches disk');
});
