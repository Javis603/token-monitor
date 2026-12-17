'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { applySessionMetadata, projectIdentity } = require('../../src/shared/sessionMetadata');
const { collectUsageOnce, localTodayKey, startCollector } = require('../../src/shared/collector');
const { sessionActivityState } = require('../../src/shared/sessionLive');
const { projectRollupFromSessions } = require('../../src/shared/usage');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { cliContextPath } = require('../../src/shared/providers/antigravity/cliContext');
const { watchIgnoreMatcher } = require('../../src/shared/watchPolicy');
const {
  cleanTitle,
  antigravityConversationSummaryCandidates,
  resolveSessionMetadata
} = require('../../src/shared/providers/antigravity/sessionMetadata');

let sqlite;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

installSourceEnvGuard(test);
installInProcessWatchHost(test);

function summaryStore(t, source = '.gemini/antigravity') {
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'antigravity-metadata-'));
  const dir = path.join(home, source);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);
  let closed = false;
  const close = () => {
    if (closed) return;
    db.close();
    closed = true;
  };
  t.after(() => {
    close();
    assert.ok(path.resolve(home).startsWith(path.resolve(temp) + path.sep));
    fs.rmSync(home, { recursive: true, force: true });
  });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT
  )`);
  const put = db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  return { home, dir, db, dbPath, put, close, deps: { sqlite, env: {}, antigravityTitleCache: new Map() } };
}

test('cleanTitle strips whitespace and limits code points', () => {
  assert.equal(cleanTitle('  Hello   World  '), 'Hello World');
  assert.equal(cleanTitle(''), '');
  assert.equal(cleanTitle(null), '');
  const long = 'a'.repeat(200);
  assert.equal(cleanTitle(long).length, 96);
});

test('T3 context-only WAL writes refresh Antigravity without changing usage totals', { skip: !sqlite, timeout: 12000 }, async t => {
  let handle;
  let db;
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  // Register before summaryStore removes the directory. Windows cannot remove
  // the SQLite files while the collector or the fixture still has them open.
  t.after(async () => {
    try {
      handle?.stop();
      await handle?.whenIdle();
    } finally {
      db?.close();
      if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
      else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    }
  });
  const store = summaryStore(t);
  const id = '1349661f-2212-4dae-b0b5-000000000001';
  const key = `antigravity:${id}`;
  const dir = path.join(store.home, '.t3', 'userdata');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'statev2.sqlite');
  db = new sqlite.DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES ('app', 'T3 title', NULL, '{}');`);
  db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)').run(
    'provider', 'app', 'antigravity', JSON.stringify({
      nativeThreadRef: { nativeId: id, driver: 'antigravity', strength: 'strong' },
      contextUsage: { usedTokens: 100, maxTokens: 1048576 }
    })
  );
  db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)').run(
    'malformed', 'app', 'antigravity', JSON.stringify({
      nativeThreadRef: { nativeId: Number.MAX_SAFE_INTEGER + 1, driver: 'antigravity', strength: 'strong' }
    })
  );
  const update = db.prepare("UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.contextUsage.usedTokens', CAST(? AS INTEGER)) WHERE provider_thread_id = 'provider'");
  process.env.TOKEN_MONITOR_SHARED_DIR = path.join(store.home, 'shared');
  const updates = [];
  let onEvent;
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', () => {
    const watcher = {
      on(event, handler) { if (event === 'all') onEvent = handler; return watcher; },
      close() {}
    };
    return watcher;
  });
  const lastUsedAt = new Date().toISOString();
  handle = startCollector({
    clients: 'antigravity', homeDir: store.home, projectsEnabled: false, historyEnabled: false,
    dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
    osInfo: {}, allTimeSince: '2024-01-01', watchEnabled: true, intervalMs: 3600000, watchDebounceMs: 20,
    sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
    runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: id, input: 12, output: 2, lastUsedAt }] }),
    onUpdate: (value) => updates.push(value)
  });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const walEventPath = process.platform === 'win32' ? `${file.toUpperCase()}-WAL` : `${file}-wal`;
  await handle.whenIdle();
  assert.equal(updates[0]?.today.sessions[key]?.contextTokens, 100);
  db.prepare("UPDATE orchestration_v2_projection_threads SET title = 'Renamed'").run();
  onEvent('change', walEventPath);
  await pause(60);
  assert.equal(updates.length, 1);
  update.run(250);
  onEvent('change', walEventPath);
  for (let i = 0; i < 100 && updates.length < 2; i += 1) await pause(20);
  assert.equal(updates.at(-1).today.sessions[key]?.contextTokens, 250);
  assert.equal(updates.at(-1).month.totalTokens, updates[0].month.totalTokens);
});

test('CLI status-line readings reach recent session rows and clear without changing usage', { skip: !sqlite }, t => {
  const s = summaryStore(t, 'gemini-profile/antigravity-cli');
  const env = { GEMINI_CLI_HOME: path.dirname(s.dir) };
  const script = require.resolve('../../src/shared/providers/antigravity/cliContext');
  const id = '1349661f-2212-4dae-b0b5-000000000001';
  const otherId = '1349661f-2212-4dae-b0b5-000000000002';
  const statusLine = (conversationId, percent, product = 'antigravity') => {
    const child = spawnSync(process.execPath, [script], {
      env: { ...process.env, ...env },
      input: JSON.stringify({ product, conversation_id: conversationId, email: 'private@example.com',
        context_window: { context_window_size: 1048576, used_percentage: percent, total_input_tokens: 5000000 } })
    });
    assert.equal(child.status, 0, child.stderr?.toString());
    assert.equal(child.stdout.toString(), '');
  };
  const deps = { ...s.deps, env };
  const row = { client: 'antigravity', sessionId: id, lastUsedAt: new Date().toISOString(), totalTokens: 100 };
  const periods = { today: { sessions: { [`antigravity:${id}`]: row } } };
  const file = cliContextPath({ homeDir: s.home, env });
  statusLine(id, 25, 'other');
  assert.equal(fs.existsSync(file), false);
  statusLine(id, 25);
  statusLine(otherId, 50);
  applySessionMetadata(periods, s.home, deps);
  assert.equal(row.contextTokens, 262144);
  assert.equal(row.contextWindow, 1048576);
  assert.equal(row.totalTokens, 100);
  assert.equal(watchIgnoreMatcher('antigravity', { homeDir: s.home, env })(file), false);

  statusLine(id, 0);
  applySessionMetadata(periods, s.home, deps);
  assert.equal(row.contextTokens, 0);
  assert.equal(row.contextWindow, 0);
  statusLine(id, 12.5);
  applySessionMetadata(periods, s.home, { ...deps, now: Date.now() + 31 * 60_000 });
  assert.equal(row.contextWindow, 0);
});

test('antigravityConversationSummaryCandidates includes data roots and env', () => {
  const home = '/fake/home';
  const candidates = antigravityConversationSummaryCandidates({
    home,
    env: { ANTIGRAVITY_HOME: '/custom/antigravity' }
  });
  assert.ok(candidates.includes(path.join('/custom/antigravity', 'conversation_summaries.db')));
  assert.ok(candidates.includes(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db')));
  assert.ok(candidates.includes(path.join(home, '.gemini', 'antigravity-ide', 'conversation_summaries.db')));
});

test('Antigravity joins conversation_summaries titles by conversation id and sees later updates', { skip: !sqlite }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-titles-'));
  const dbDir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);

  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT,
      last_modified_time TEXT
    )
  `);

  const put = db.prepare(`
    INSERT OR REPLACE INTO conversation_summaries
    (conversation_id, title, preview, workspace_uris, last_modified_time)
    VALUES (?, ?, ?, ?, ?)
  `);

  const workspaceDir = path.join(home, 'my-project');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const workspaceUri = pathToFileURL(workspaceDir).href;

  put.run('session-1', '  Fix   auth  bug  ', '', JSON.stringify([workspaceUri]), '2026-10-09 10:00:00.000+00:00');
  put.run('session-2', '', 'Fallback preview title', null, '2026-10-09 11:00:00.000+00:00');
  put.run('session-3', '', '', null, null);

  const cache = new Map();
  const projectIdentity = (dir) => ({ projectId: `proj:${path.basename(dir)}`, projectLabel: path.basename(dir) });
  const deps = { sqlite, antigravityTitleCache: cache };
  const context = { home, deps, resolveProjects: true, projectIdentity };

  const resolved = resolveSessionMetadata(new Set(['session-1', 'session-2', 'session-3', 'missing']), context);
  assert.equal(resolved.get('session-1')?.title, 'Fix auth bug');
  assert.equal(resolved.get('session-1')?.projectLabel, 'my-project');
  assert.equal(resolved.get('session-1')?.lastUsedAt, undefined, 'catalog modification time is not generation activity');
  assert.equal(resolved.get('session-2')?.title, 'Fallback preview title');
  assert.equal(resolved.get('session-3')?.catalogTitle, null, 'a successful empty row is clearing evidence');
  assert.equal(resolved.has('missing'), false);

  const periods = {
    today: {
      sessions: {
        'antigravity:session-1': { client: 'antigravity', sessionId: 'session-1' },
        'antigravity:session-2': { client: 'antigravity', sessionId: 'session-2' },
        'antigravity:missing': { client: 'antigravity', sessionId: 'missing' }
      }
    }
  };

  const metadataCache = new Map();
  const sharedDeps = { ...deps, metadataCache, resolvedSessionKeys: new Set(), attemptedSessionKeys: new Set(), retryMisses: true };
  applySessionMetadata(periods, home, sharedDeps);

  assert.equal(periods.today.sessions['antigravity:session-1'].title, 'Fix auth bug');
  assert.equal(periods.today.sessions['antigravity:session-1'].projectLabel, 'my-project');
  assert.equal(periods.today.sessions['antigravity:session-2'].title, 'Fallback preview title');
  assert.equal(periods.today.sessions['antigravity:missing'].title, undefined);

  // Update conversation title (simulating rename in Antigravity in the next collector tick)
  put.run('session-1', 'Renamed auth bug title', '', JSON.stringify([workspaceUri]), '2026-10-09 12:00:00.000+00:00');
  const nextTickDeps = { ...deps, metadataCache: new Map(), resolvedSessionKeys: new Set(), attemptedSessionKeys: new Set(), retryMisses: true };
  applySessionMetadata(periods, home, nextTickDeps);
  assert.equal(periods.today.sessions['antigravity:session-1'].title, 'Renamed auth bug title');
});

test('Antigravity resolves parent_conversation_id and agent_name from conversation_summaries', { skip: !sqlite }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-subagents-'));
  const dbDir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);

  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT,
      last_modified_time TEXT,
      parent_conversation_id TEXT,
      agent_name TEXT
    )
  `);

  const put = db.prepare(`
    INSERT INTO conversation_summaries
    (conversation_id, title, preview, workspace_uris, last_modified_time, parent_conversation_id, agent_name)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  put.run('parent-1', 'Main Task', '', null, null, null, null);
  put.run('child-1', '', '', null, null, 'parent-1', 'report-humanizer');
  put.run('child-2', 'Child Task', '', null, null, 'parent-1', 'browser-inspector');
  put.run('self-parent', 'Self', '', null, null, 'self-parent', null);

  const deps = { sqlite, antigravityTitleCache: new Map() };
  const context = { home, deps, resolveProjects: false };

  const resolved = resolveSessionMetadata(new Set(['parent-1', 'child-1', 'child-2', 'self-parent']), context);
  assert.equal(resolved.get('parent-1')?.parentSessionId, undefined);
  assert.equal(resolved.get('child-1')?.parentSessionId, 'parent-1');
  assert.equal(resolved.get('child-1')?.title, 'report-humanizer');
  assert.equal(resolved.get('child-2')?.parentSessionId, 'parent-1');
  assert.equal(resolved.get('self-parent')?.parentSessionId, undefined, 'self-parent link is ignored');

  const periods = {
    today: {
      sessions: {
        'antigravity:parent-1': { client: 'antigravity', sessionId: 'parent-1' },
        'antigravity:child-1': { client: 'antigravity', sessionId: 'child-1' },
        'antigravity:child-2': { client: 'antigravity', sessionId: 'child-2' }
      }
    }
  };

  applySessionMetadata(periods, home, { ...deps, metadataCache: new Map(), resolvedSessionKeys: new Set(), attemptedSessionKeys: new Set() });

  assert.equal(periods.today.sessions['antigravity:parent-1'].parentSessionId, undefined);
  assert.equal(periods.today.sessions['antigravity:child-1'].parentSessionId, 'parent-1');
  assert.equal(periods.today.sessions['antigravity:child-1'].title, 'report-humanizer', 'agent_name falls back as session title when title/preview are missing');
  assert.equal(periods.today.sessions['antigravity:child-2'].parentSessionId, 'parent-1');
  assert.equal(periods.today.sessions['antigravity:child-2'].title, 'Child Task', 'explicit title takes precedence over agent_name');
});

test('Antigravity does not mistake a transient prepare failure for the legacy schema', (t) => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'antigravity-schema-'));
  const dir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'conversation_summaries.db'), 'stub');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let busy = true;
  const deps = {
    env: {}, antigravityTitleCache: new Map(),
    sqlite: { DatabaseSync: class {
      exec() {}
      close() {}
      prepare(sql) {
        if (sql.includes('table_info')) {
          return { all: () => ['conversation_id', 'title', 'preview', 'workspace_uris', 'parent_conversation_id', 'agent_name'].map(name => ({ name })) };
        }
        if (sql.includes('sqlite_master')) return { get: () => ({ 1: 1 }) };
        if (sql.includes('parent_conversation_id') && busy) {
          busy = false;
          throw new Error('SQLITE_BUSY');
        }
        return { get: () => ({ title: 'Child', preview: '', workspace_uris: null, parent_conversation_id: 'parent-1', agent_name: 'research' }) };
      }
    } }
  };
  const context = { home, deps, resolveProjects: false };

  assert.equal(resolveSessionMetadata(new Set(['child-1']), context).get('child-1')?.parentSessionId, undefined);
  assert.equal(resolveSessionMetadata(new Set(['child-1']), context).get('child-1')?.parentSessionId, 'parent-1',
    'the busy read is retried rather than cached without its parent link');
});

test('Antigravity returns empty when database or table is missing', { skip: !sqlite }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-empty-'));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  const deps = { sqlite, antigravityTitleCache: new Map() };
  const resolved = resolveSessionMetadata(new Set(['some-id']), { home, deps });
  assert.equal(resolved.size, 0);

  // Database exists but table does not
  const dbDir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dbDir, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(dbDir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY)');
  db.close();

  const resolved2 = resolveSessionMetadata(new Set(['some-id']), { home, deps });
  assert.equal(resolved2.size, 0);
});

test('Antigravity does not reopen the database for sessions the fingerprint already missed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-miss-'));
  const dbDir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'conversation_summaries.db');
  fs.writeFileSync(dbPath, 'stub');
  let opens = 0;
  let queries = 0;
  const fakeSqlite = {
    DatabaseSync: class {
      constructor() { opens += 1; }
      prepare(sql) {
        return {
          all: () => [],
          get: () => {
            queries += 1;
            if (sql.includes('sqlite_master')) return { 1: 1 };
            return undefined;
          }
        };
      }
      exec() {}
      close() {}
    }
  };

  const deps = { sqlite: fakeSqlite, antigravityTitleCache: new Map() };
  const first = resolveSessionMetadata(new Set(['no-summary']), { home, deps });
  assert.equal(first.size, 0);
  assert.equal(opens, 1);

  const second = resolveSessionMetadata(new Set(['no-summary']), { home, deps });
  assert.equal(second.size, 0);
  assert.equal(opens, 1, 'a definitive miss is cached per fingerprint, so the DB is not reopened');
  assert.ok(queries > 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Antigravity cached turn state survives a second collection the probe skips', { skip: !sqlite }, (t) => {
  // A lone native store with an unchanged fingerprint is neither reopened nor
  // probed on a later collection, but its cached rows still describe the
  // catalog bytes: the finished-turn state and input timestamp ride that
  // fingerprint, because a row already in Today has no retained-turn
  // projection to repair it. Launch-entry evidence stays stricter — without a
  // store read this pass, the cached row claims no attribution.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-turns-'));
  const dbDir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);

  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT,
      last_modified_time TEXT,
      status TEXT,
      not_fully_idle INTEGER,
      last_user_input_time TEXT
    )
  `);
  db.prepare(`
    INSERT INTO conversation_summaries
    (conversation_id, title, status, not_fully_idle, last_user_input_time)
    VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-12-14 10:00:00.000+00:00')
  `).run('turn-1', 'Cached turn');

  let opens = 0;
  const countingSqlite = {
    DatabaseSync: class {
      constructor(openPath, options) {
        opens += 1;
        return new sqlite.DatabaseSync(openPath, options);
      }
    }
  };

  // One cache across both collections, like the module-level cache ticks share.
  // env:{} keeps a developer's own T3CODE_HOME catalog out of the counting
  // driver, the way summaryStore isolates its fixtures.
  const deps = { sqlite: countingSqlite, antigravityTitleCache: new Map(), env: {} };
  const ids = new Set(['turn-1']);

  const first = resolveSessionMetadata(ids, { home, deps });
  assert.equal(first.get('turn-1')?.turnEnded, true, 'the first read proves the turn state');
  assert.equal(first.get('turn-1')?.lastUsedAt, '2026-12-14T10:00:00.000Z');
  assert.equal(first.get('turn-1')?.sessionEntryEvidence, 'native');
  assert.equal(opens, 1);

  const second = resolveSessionMetadata(ids, { home, deps });
  assert.equal(opens, 1, 'the unchanged lone native store is not reopened or probed');
  assert.equal(second.get('turn-1')?.turnEnded, true,
    'cached turn state rides the unchanged fingerprint');
  assert.equal(second.get('turn-1')?.lastUsedAt, '2026-12-14T10:00:00.000Z');
  assert.equal(second.get('turn-1')?.sessionEntryEvidence, undefined,
    'launch-entry evidence still requires a store read this pass');
});

test('Antigravity withholds cached launch evidence when the store changes behind the probe', { skip: !sqlite }, (t) => {
  // The readability probe only proves the store opens. If the ACP writer
  // commits a deletion between the loop-start fingerprint read and the probe,
  // the cached rows the fingerprint vouched for no longer exist behind it —
  // the probe must not combine the earlier stamp with its own later read into
  // launch evidence for rows it never revalidated.
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'antigravity-probe-race-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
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
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    status TEXT, not_fully_idle INTEGER, last_user_input_time TEXT
  )`);
  acpDb.prepare(`INSERT INTO conversation_summaries
    (conversation_id, title, status, not_fully_idle, last_user_input_time)
    VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-12-14 10:00:00.000+00:00')`).run('acp-conv', 'T3 Task');
  acpDb.close();
  // Pin the fingerprint inputs: the resolver stamps size and mtime, so the
  // writer's commit must move the mtime by a distinct, fixed step rather than
  // hoping the filesystem clock advanced between two same-tick writes.
  const baseStamp = new Date( Date.UTC(2026, 11, 14, 9, 0, 0));
  const afterWriteStamp = new Date(Date.UTC(2026, 11, 14, 11, 0, 0));
  fs.utimesSync(acpPath, baseStamp, baseStamp);

  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // From the second pass on, opening the ACP store first commits the writer's
  // deletion — the store changes between the collector's stamp read and the
  // probe open, which is exactly the race the re-stamp check covers.
  let pass = 0;
  const mutatingSqlite = {
    DatabaseSync: class {
      constructor(openPath, options) {
        if (pass > 0 && openPath === acpPath) {
          const writer = new sqlite.DatabaseSync(acpPath);
          writer.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('acp-conv');
          writer.close();
          fs.utimesSync(acpPath, afterWriteStamp, afterWriteStamp);
        }
        return new sqlite.DatabaseSync(openPath, options);
      }
    }
  };
  const deps = { sqlite: mutatingSqlite, env: { T3CODE_HOME: t3Home }, antigravityTitleCache: new Map() };
  const ids = new Set(['acp-conv']);

  const first = resolveSessionMetadata(ids, { home, deps });
  assert.equal(first.get('acp-conv')?.sessionEntryEvidence, 'verified-t3',
    'the first read validates the T3-owned ACP row');

  pass = 1;
  const second = resolveSessionMetadata(ids, { home, deps });
  assert.equal(second.get('acp-conv')?.sessionEntryEvidence, undefined,
    'a store that changed behind the probe yields no launch evidence');
  assert.equal(second.get('acp-conv')?.turnEnded, true,
    'the cached turn state still rides the fingerprint the pass started with');
});

test('Antigravity re-proves only the rows a mixed pass reads', { skip: !sqlite }, (t) => {
  // A pass that reads one new session marks the store readable, but the read
  // only re-proves the rows it fetched. If the ACP writer deletes a cached
  // row between the loop-start fingerprint and that read, the cached row
  // must not ride the fresh read into launch evidence — the fingerprint
  // recheck after the read keeps it out until the next pass revalidates it.
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'antigravity-mixed-race-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  fs.mkdirSync(path.join(acpRoot, 'conversations'), { recursive: true });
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
  acpDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    status TEXT, not_fully_idle INTEGER, last_user_input_time TEXT
  )`);
  const insertRow = acpDb.prepare(`INSERT INTO conversation_summaries
    (conversation_id, title, status, not_fully_idle, last_user_input_time)
    VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-12-14 10:00:00.000+00:00')`);
  insertRow.run('acp-a', 'T3 Task A');
  insertRow.run('acp-b', 'T3 Task B');
  acpDb.close();
  // Distinct, fixed mtimes: the writer's commit must move the stamped
  // mtime deterministically, not rely on filesystem clock resolution.
  const baseStamp = new Date(Date.UTC(2026, 11, 14, 9, 0, 0));
  const afterWriteStamp = new Date(Date.UTC(2026, 11, 14, 11, 0, 0));
  fs.utimesSync(acpPath, baseStamp, baseStamp);

  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // From the second pass on, the store open behind the read commits the
  // writer's deletion of the cached row — the fingerprint the pass started
  // with no longer describes what the read saw.
  let pass = 0;
  const mutatingSqlite = {
    DatabaseSync: class {
      constructor(openPath, options) {
        if (pass > 0 && openPath === acpPath) {
          const writer = new sqlite.DatabaseSync(acpPath);
          writer.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('acp-a');
          writer.close();
          fs.utimesSync(acpPath, afterWriteStamp, afterWriteStamp);
        }
        return new sqlite.DatabaseSync(openPath, options);
      }
    }
  };
  const deps = { sqlite: mutatingSqlite, env: { T3CODE_HOME: t3Home }, antigravityTitleCache: new Map() };

  const first = resolveSessionMetadata(new Set(['acp-a']), { home, deps });
  assert.equal(first.get('acp-a')?.sessionEntryEvidence, 'verified-t3',
    'the first read validates the cached row');

  pass = 1;
  const second = resolveSessionMetadata(new Set(['acp-a', 'acp-b']), { home, deps });
  assert.equal(second.get('acp-b')?.sessionEntryEvidence, 'verified-t3',
    'the row the mixed pass actually read still provides fresh evidence');
  assert.equal(second.get('acp-a')?.sessionEntryEvidence, undefined,
    'a cached row behind a moved fingerprint does not ride the fresh read into evidence');
  assert.equal(second.get('acp-a')?.turnEnded, true,
    'the cached turn state still rides the fingerprint the pass started with');
});

test('Antigravity handles encoded file URIs and invalid JSON', { skip: !sqlite }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-uris-'));
  const dbDir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT,
      last_modified_time TEXT
    )
  `);
  const put = db.prepare(`
    INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time)
    VALUES (?, ?, ?, ?, ?)
  `);
  put.run('s-encoded', 'Encoded URI Title', '', JSON.stringify(['file:///e%3A/project/my-repo']), null);
  put.run('s-badjson', 'Bad JSON Title', '', '{invalid-json', null);
  put.run('s-nonfile', 'Non-file URI Title', '', JSON.stringify(['http://localhost:3000']), null);

  const deps = { sqlite, platform: 'win32', antigravityTitleCache: new Map() };
  const context = { home, deps, resolveProjects: true, projectIdentity };

  const resolved = resolveSessionMetadata(new Set(['s-encoded', 's-badjson', 's-nonfile']), context);
  assert.equal(resolved.get('s-encoded')?.title, 'Encoded URI Title');
  assert.equal(resolved.get('s-encoded')?.projectLabel, 'my-repo');
  assert.equal(resolved.get('s-encoded')?.projectId, projectIdentity('E:/project/my-repo').projectId);
  assert.equal(resolved.get('s-badjson')?.title, 'Bad JSON Title');
  assert.equal(resolved.get('s-badjson')?.projectId, undefined);
  assert.equal(resolved.get('s-nonfile')?.title, 'Non-file URI Title');
  assert.equal(resolved.get('s-nonfile')?.projectId, undefined);
});

test('Antigravity cached source rows follow Projects changes without reopening SQLite', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const workspace = path.join(store.home, 'project');
  const uris = JSON.stringify([pathToFileURL(workspace).href]);
  store.put.run('named', 'Project title', '', uris, null);
  store.put.run('workspace-only', '', '', uris, null);
  let opens = 0;
  const deps = {
    ...store.deps,
    sqlite: { DatabaseSync: class {
      constructor(...args) { opens += 1; return new sqlite.DatabaseSync(...args); }
    } }
  };
  const context = { home: store.home, deps, projectIdentity };
  const ids = new Set(['named', 'workspace-only']);
  for (const enabled of [false, true, false, true]) {
    const resolved = resolveSessionMetadata(ids, { ...context, resolveProjects: enabled });
    assert.equal(resolved.get('named').title, 'Project title');
    assert.equal(resolved.get('named').projectId, enabled ? projectIdentity(workspace).projectId : undefined);
    assert.equal(resolved.get('workspace-only')?.projectId, enabled ? projectIdentity(workspace).projectId : undefined);
    assert.equal(resolved.get('workspace-only')?.catalogTitle, null);
  }
  assert.equal(opens, 1, 'configuration changes re-project cached rows instead of querying again');
});

test('Antigravity project attribution recovers on a second real collector tick', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const workspace = path.join(store.home, 'project');
  store.put.run('collector-session', 'Collector title', '', JSON.stringify([pathToFileURL(workspace).href]), null);
  const options = {
    clients: 'antigravity', homeDir: store.home, allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000, deviceId: 'fixture-device', agentVersion: 'fixture',
    codexLocalUsageEnabled: false, wslScanEnabled: false,
    historyEnabled: false, dailyHistoryArchiveEnabled: false,
    sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
    runTokscale: async () => ({ entries: [{
      client: 'antigravity', sessionId: 'collector-session', model: 'fixture-model', input: 1, output: 1, cost: 0
    }] })
  };
  const first = await collectUsageOnce({ ...options, projectsEnabled: false });
  const second = await collectUsageOnce({ ...options, projectsEnabled: true });
  assert.equal(first.today.sessions['antigravity:collector-session'].projectId, '');
  for (const period of [second.today, second.month, second.allTime]) {
    assert.equal(period.sessions['antigravity:collector-session'].projectId, projectIdentity(workspace).projectId);
    assert.equal(period.totalTokens, 2);
  }
});

test('Antigravity scopedHome ignores both host overrides and decodes WSL workspaces as POSIX', { skip: !sqlite }, (t) => {
  const host = summaryStore(t);
  const wsl = summaryStore(t);
  host.put.run('shared-id', 'Host title', '', JSON.stringify([pathToFileURL(path.join(host.home, 'host-project')).href]), null);
  wsl.put.run('shared-id', 'WSL title', '', JSON.stringify(['file:///home/wsl/project%20name']), null);
  const deps = {
    ...host.deps, platform: 'win32',
    env: { ANTIGRAVITY_HOME: host.dir, ANTIGRAVITY_DATA_DIR: host.dir }
  };
  const ids = new Set(['shared-id']);
  assert.equal(resolveSessionMetadata(ids, { home: wsl.home, deps }).get('shared-id').title, 'Host title');
  const periods = { today: { sessions: { 'antigravity:shared-id': { client: 'antigravity', sessionId: 'shared-id' } } } };
  applySessionMetadata(periods, wsl.home, { ...deps, scopedHome: true });
  const session = periods.today.sessions['antigravity:shared-id'];
  assert.equal(session.title, 'WSL title');
  assert.equal(session.projectId, projectIdentity('/home/wsl/project name').projectId);
  assert.equal(session.projectLabel, 'project name');
});

test('Antigravity catalog renames preserve transcript activity, turn state and project attribution', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const now = Date.parse('2026-10-09T09:00:30Z');
  const sessions = {};
  const originals = {};
  for (const [id, lastUsedAt, turnEnded] of [
    ['ended', '2026-10-09T09:00:00Z', true], ['idle', '2026-10-08T00:00:00Z', false]
  ]) {
    store.put.run(id, 'Original title', '', JSON.stringify([pathToFileURL(path.join(store.home, 'catalog-project')).href]), '2026-10-09T09:00:00Z');
    originals[id] = {
      client: 'antigravity', sessionId: id, title: 'Native title',
      startedAt: '2026-10-08T00:00:00Z', lastUsedAt, turnEnded,
      ...projectIdentity(path.join(store.home, 'native-project')),
      contextTokens: 130, contextWindow: 200000,
      promptCache: { observedAt: '2026-10-09T09:00:00Z', ttlSeconds: 300 }
    };
    sessions[`antigravity:${id}`] = structuredClone(originals[id]);
  }
  const periods = { today: { sessions } };
  applySessionMetadata(periods, store.home, store.deps);
  store.db.prepare('UPDATE conversation_summaries SET title = ?, last_modified_time = ?').run('Renamed title', '2026-10-09T09:00:20Z');
  applySessionMetadata(periods, store.home, store.deps);
  for (const [id, original] of Object.entries(originals)) {
    const session = sessions[`antigravity:${id}`];
    assert.deepEqual(session, { ...original, title: 'Renamed title' });
    assert.equal(sessionActivityState(session, now), id);
  }
});

for (const [source, dir] of [
  ['Desktop', '.gemini/antigravity'],
  ['CLI', '.gemini/antigravity-cli'],
  ['ACP', '.t3/userdata/providers/antigravity/profile-a/antigravity-acp'],
  ['ACP with selected path', 'custom-acp']
]) {
  test(`Antigravity ${source} turn changes reach anchored periods before new usage arrives`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t, dir);
    fs.mkdirSync(path.join(store.dir, 'conversations'));
    store.put.run('turn', 'Title', '', null, null);
    store.db.exec(`
      ALTER TABLE conversation_summaries ADD COLUMN status TEXT;
      ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER;
      ALTER TABLE conversation_summaries ADD COLUMN last_user_input_time TEXT;
    `);
    const write = store.db.prepare('UPDATE conversation_summaries SET status = ?, not_fully_idle = ?, last_user_input_time = ?, last_modified_time = ?');
    const now = Date.now();
    const prior = new Date(now - 60_000).toISOString();
    const input = new Date(now - 30_000).toISOString();
    const modified = new Date(now - 10_000).toISOString();
    const key = 'antigravity:turn';
    let captured;
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: false,
      historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
      wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
      deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
      sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
      runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'turn', input: 10, output: 2, cost: 0.5, lastUsedAt: prior }] }),
      onAnchorComputed: (value) => { captured = value; }
    };
    if (dir === 'custom-acp') options.antigravityAcpPaths = [path.join(store.dir, 'conversations')];
    write.run('CASCADE_RUN_STATUS_IDLE', 0, prior, prior);
    const initial = await collectUsageOnce(options);
    const anchor = {
      dateKey: localTodayKey(), today: initial.today, month: initial.month, allTime: initial.allTime,
      todayPartitions: captured.todayPartitions
    };
    const watch = () => collectUsageOnce({ ...options, todayOnlyAnchor: anchor, targetClients: ['antigravity'] });
    const expectState = (summary, state, turnEnded, lastUsedAt) => {
      for (const period of ['today', 'month', 'allTime']) {
        const session = summary[period].sessions[key];
        assert.equal(sessionActivityState(session, now), state, period);
        assert.equal(session.turnEnded, turnEnded, period);
        assert.equal(session.lastUsedAt, lastUsedAt, period);
        assert.equal(summary[period].totalTokens, 12, period);
      }
    };
    expectState(initial, 'ended', true, prior);
    // Desktop and ACP can write RUNNING before the next input timestamp.
    write.run('CASCADE_RUN_STATUS_RUNNING', 1, prior, prior);
    expectState(await watch(), 'running', false, prior);
    write.run('CASCADE_RUN_STATUS_RUNNING', 1, input, input);
    expectState(await watch(), 'running', false, input);
    write.run('CASCADE_RUN_STATUS_IDLE', 0, input, modified);
    expectState(await watch(), 'ended', true, input);
    write.run('CASCADE_RUN_STATUS_IDLE', 1, input, modified);
    expectState(await watch(), 'running', undefined, prior);
    write.run('CASCADE_RUN_STATUS_IDLE', 0, '0001-01-01 00:00:00+00:00', modified);
    expectState(await watch(), 'running', undefined, prior);

    const yesterday = new Date(now - 86_400_000).toISOString();
    options.runTokscale = async ({ flags }) => ({ entries: flags.includes('--today') ? [] : [
      { client: 'antigravity', sessionId: 'turn', input: 10, output: 2, cost: 0.5, lastUsedAt: yesterday }
    ] });
    write.run('CASCADE_RUN_STATUS_IDLE', 0, yesterday, yesterday);
    const retained = await collectUsageOnce(options);
    const retainedAnchor = { dateKey: localTodayKey(), today: retained.today, month: retained.month,
      allTime: retained.allTime, todayPartitions: captured.todayPartitions };
    for (const [status, pending, expected] of [
      ['CASCADE_RUN_STATUS_RUNNING', 1, 'running'], ['CASCADE_RUN_STATUS_IDLE', 0, 'ended']
    ]) {
      write.run(status, pending, input, modified);
      const resumed = await collectUsageOnce({ ...options, todayOnlyAnchor: retainedAnchor, targetClients: ['antigravity'] });
      assert.equal(resumed.today.sessions[key], undefined);
      for (const period of ['month', 'allTime']) {
        assert.equal(sessionActivityState(resumed[period].sessions[key], now), expected, period);
        assert.equal(resumed[period].sessions[key].lastUsedAt, input, period);
        assert.equal(resumed[period].totalTokens, 12, period);
        assert.equal(retainedAnchor[period].sessions[key].lastUsedAt, yesterday, 'keep the accounting anchor unchanged');
      }
    }

    // A turn spans midnight. Its last usage is recent but its prompt is not,
    // and it completes before the scanner reports any usage for the new day.
    const afterMidnight = new Date();
    afterMidnight.setHours(0, 1, 0, 0);
    const clock = afterMidnight.getTime();
    const beforeMidnight = new Date(clock - 120_000).toISOString();
    const oldPrompt = new Date(clock - 30 * 60_000).toISOString();
    options.now = afterMidnight;
    options.runTokscale = async ({ flags }) => ({ entries: flags.includes('--today') ? [] : [
      { client: 'antigravity', sessionId: 'turn', input: 10, output: 2, cost: 0.5, lastUsedAt: beforeMidnight }
    ] });
    write.run('CASCADE_RUN_STATUS_IDLE', 0, oldPrompt, oldPrompt);
    const overnight = await collectUsageOnce(options);
    assert.equal(sessionActivityState(overnight.month.sessions[key], clock), 'ended');
    const overnightAnchor = { dateKey: localTodayKey(afterMidnight), today: overnight.today, month: overnight.month,
      allTime: overnight.allTime, todayPartitions: captured.todayPartitions };
    // The provider may flip status before updating either timestamp.
    write.run('CASCADE_RUN_STATUS_RUNNING', 1, oldPrompt, oldPrompt);
    const restarted = await collectUsageOnce({ ...options, todayOnlyAnchor: overnightAnchor, targetClients: ['antigravity'] });
    for (const period of ['month', 'allTime']) {
      assert.equal(sessionActivityState(restarted[period].sessions[key], clock), 'running', period);
      assert.equal(restarted[period].sessions[key].lastUsedAt, beforeMidnight);
    }
    write.run('CASCADE_RUN_STATUS_IDLE', 0, oldPrompt, afterMidnight.toISOString());
    const finished = await collectUsageOnce({ ...options, todayOnlyAnchor: overnightAnchor, targetClients: ['antigravity'] });
    assert.equal(finished.today.sessions[key], undefined);
    for (const period of ['month', 'allTime']) {
      assert.equal(sessionActivityState(finished[period].sessions[key], clock), 'ended', period);
      assert.equal(finished[period].sessions[key].lastUsedAt, beforeMidnight, 'the catalog modification time is not activity');
    }
  });
}

test('Antigravity retries failed rows without losing successful cached titles', (t) => {
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'antigravity-retry-'));
  const dir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'conversation_summaries.db'), 'stub');
  t.after(() => {
    assert.ok(path.resolve(home).startsWith(path.resolve(temp) + path.sep));
    fs.rmSync(home, { recursive: true, force: true });
  });
  let fail = true;
  const queried = [];
  const deps = {
    env: {}, antigravityTitleCache: new Map(),
    sqlite: { DatabaseSync: class {
      constructor(_file, options) { assert.equal(options.readOnly, true); }
      exec() {}
      close() {}
      prepare(sql) {
        return { all: () => [], get(id) {
          if (sql.includes('sqlite_master')) return { 1: 1 };
          queried.push(id);
          if (id === 'retry' && fail) throw new Error('SQLITE_BUSY');
          return { title: `${id} title`, preview: '', workspace_uris: null };
        } };
      }
    } }
  };
  const ids = new Set(['good', 'retry']);
  const first = resolveSessionMetadata(ids, { home, deps });
  assert.equal(first.get('good').title, 'good title');
  assert.equal(first.has('retry'), false);
  fail = false;
  const second = resolveSessionMetadata(ids, { home, deps });
  assert.equal(second.get('retry').title, 'retry title');
  assert.deepEqual(queried, ['good', 'retry', 'retry']);
});

test('Antigravity watch renames and confirmed removals survive read misses and cold metadata caches', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  store.put.run('watch-session', 'Full title', '', null, null);
  const key = 'antigravity:watch-session';
  let captured;
  const options = {
    clients: 'antigravity', homeDir: store.home, projectsEnabled: false,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
    wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
    deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
    sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
    runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'watch-session', model: 'fixture', input: 10, output: 2, cost: 0.5 }] }),
    onAnchorComputed: (value) => { captured = value; }
  };
  const initial = await collectUsageOnce(options);
  const anchor = {
    dateKey: localTodayKey(), today: initial.today, month: initial.month, allTime: initial.allTime,
    todayPartitions: captured.todayPartitions, t3Titles: captured.t3Titles
  };
  const watch = async (deps = store.deps) => {
    const summary = await collectUsageOnce({ ...options, sessionMetadataDeps: deps, todayOnlyAnchor: anchor, targetClients: ['antigravity'] });
    anchor.todayPartitions = captured.todayPartitions;
    anchor.todayT3Titles = captured.t3Titles;
    return summary;
  };
  const expectTitle = (summary, title) => {
    for (const period of ['today', 'month', 'allTime']) {
      assert.equal(summary[period].sessions[key].title || '', title);
      assert.equal(summary[period].totalTokens, initial[period].totalTokens);
      assert.equal(summary[period].costUsd, initial[period].costUsd);
      assert.equal(summary[period].sessions[key].catalogTitle, undefined, 'provenance stays local');
    }
  };
  store.db.prepare('UPDATE conversation_summaries SET title = ?').run('Watch title');
  expectTitle(await watch(), 'Watch title');
  store.db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');
  store.db.prepare('UPDATE conversation_summaries SET title = ?').run('After lock');
  store.db.exec('COMMIT');
  expectTitle(await watch(), 'Watch title');
  store.db.exec('PRAGMA locking_mode = NORMAL; BEGIN; SELECT 1 FROM conversation_summaries; COMMIT');
  expectTitle(await watch(), 'After lock');
  const unavailable = { ...store.deps, sqlite: null, antigravityTitleCache: new Map() };
  expectTitle(await watch(unavailable), 'After lock');
  store.db.prepare('UPDATE conversation_summaries SET title = ?, preview = ?').run('', 'Preview fallback');
  expectTitle(await watch(), 'Preview fallback');
  store.db.prepare('UPDATE conversation_summaries SET title = ?, preview = ?').run('', '');
  expectTitle(await watch(), '');
  expectTitle(await watch(unavailable), '');
  store.db.prepare('UPDATE conversation_summaries SET title = ?').run('Revived title');
  expectTitle(await watch(), 'Revived title');
  store.db.exec('DELETE FROM conversation_summaries');
  expectTitle(await watch(), '');
  expectTitle(await watch(), '');
  expectTitle(await watch(unavailable), '');
});

test('Antigravity clears only its catalog override and restores a native fallback', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  store.put.run('native-session', 'Catalog title', '', null, null);
  const session = { client: 'antigravity', sessionId: 'native-session', title: 'Native title', turnEnded: true };
  const periods = { today: { sessions: { 'antigravity:native-session': session } } };
  const deps = { ...store.deps, metadataCache: new Map(), retryMisses: true };
  applySessionMetadata(periods, store.home, deps);
  assert.equal(session.title, 'Catalog title');
  store.db.prepare('UPDATE conversation_summaries SET title = ?').run('Renamed catalog title');
  applySessionMetadata(periods, store.home, deps);
  assert.equal(session.title, 'Renamed catalog title');
  store.db.prepare('UPDATE conversation_summaries SET title = ?').run('');
  applySessionMetadata(periods, store.home, deps);
  assert.equal(session.title, 'Native title');
  assert.equal(session.turnEnded, true);
  session.title = 'Newer native title';
  applySessionMetadata(periods, store.home, deps);
  assert.equal(session.title, 'Newer native title');
});

for (const update of ['renamed', 'cleared', 'deleted-while-stopped']) {
  test(`Antigravity ${update} titles survive persisted-anchor restart without moving usage baselines`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t);
    store.put.run('persisted', 'Original title', '', null, null);
    const shared = path.join(store.home, 'shared');
    const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
    process.env.TOKEN_MONITOR_SHARED_DIR = shared;
    const key = 'antigravity:persisted';
    const expected = update === 'renamed' ? 'Renamed title' : '';
    const updates = [];
    let scans = 0;
    let inputToday = 10;
    let handle;
    t.after(() => {
      handle?.stop();
      if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
      else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    });
    const options = {
      clients: 'antigravity', homeDir: store.home, allTimeSince: '2024-01-01',
      projectsEnabled: false, historyEnabled: false, dailyHistoryArchiveEnabled: false,
      codexLocalUsageEnabled: false, wslScanEnabled: false, sessionActivityPolling: false,
      watchEnabled: false, intervalMs: 60 * 60 * 1000, commandTimeoutMs: 1000,
      deviceId: 'fixture-device', agentVersion: 'fixture', osInfo: {},
      sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
      runTokscale: async ({ flags }) => {
        scans += 1;
        const input = flags.includes('--month') ? 100 : flags.includes('--since') ? 1000 : inputToday;
        return { entries: [{ client: 'antigravity', sessionId: 'persisted', model: 'fixture', input, output: 0, cost: input / 100 }] };
      },
      onUpdate: (summary) => updates.push(summary)
    };
    const waitForUpdate = async (count) => {
      for (let attempt = 0; attempt < 200 && updates.length < count; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(updates.length, count);
    };
    handle = startCollector(options);
    await waitForUpdate(1);
    await handle.whenIdle();
    const file = path.join(shared, 'collector-anchor.json');
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(original.catalogTitleSources[key], store.dbPath);
    if (update === 'deleted-while-stopped') {
      handle.stop();
      handle = null;
      store.db.exec('DELETE FROM conversation_summaries');
      const beforeRestart = scans;
      handle = startCollector({ ...options, sessionMetadataDeps: { ...store.deps, antigravityTitleCache: new Map() } });
      await waitForUpdate(2);
      await handle.whenIdle();
      assert.equal(scans - beforeRestart, 1);
      for (const period of ['today', 'month', 'allTime']) {
        assert.equal(updates.at(-1)[period].sessions[key].title || '', '');
        assert.equal(updates.at(-1)[period].totalTokens, original[period].totalTokens);
        assert.equal(updates.at(-1)[period].costUsd, original[period].costUsd);
      }
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(saved.t3Titles[key], null);
      assert.equal(saved.fullScanAt, original.fullScanAt);
      handle.stop();
      handle = null;
      handle = startCollector({ ...options, sessionMetadataDeps: { ...store.deps, sqlite: null, antigravityTitleCache: new Map() } });
      await waitForUpdate(3);
      for (const period of ['today', 'month', 'allTime']) assert.equal(updates.at(-1)[period].sessions[key].title || '', '');
      return;
    }
    inputToday = 20;
    store.db.prepare('UPDATE conversation_summaries SET title = ?').run(expected);
    await handle.refreshClient('antigravity');
    const check = (summary) => {
      for (const [period, tokens] of [['today', 20], ['month', 110], ['allTime', 1010]]) {
        assert.equal(summary[period].sessions[key].title || '', expected);
        assert.equal(summary[period].totalTokens, tokens);
        assert.ok(Math.abs(summary[period].costUsd - tokens / 100) < 1e-10);
      }
    };
    check(updates.at(-1));
    await handle.whenIdle();
    const savedText = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(savedText);
    assert.equal(saved.todayT3Titles[key], expected || null);
    assert.equal(saved.fullScanAt, original.fullScanAt);
    for (const period of ['today', 'month', 'allTime']) {
      const { title: _oldTitle, ...before } = original[period].sessions[key];
      const { title: _newTitle, ...after } = saved[period].sessions[key];
      assert.deepEqual(after, before);
      assert.equal(saved[period].sessions[key].title || '', expected);
    }
    handle.stop();
    handle = null;
    const beforeRestart = scans;
    handle = startCollector({ ...options, sessionMetadataDeps: { ...store.deps, sqlite: null, antigravityTitleCache: new Map() } });
    await waitForUpdate(3);
    await handle.whenIdle();
    assert.equal(scans - beforeRestart, 1, 'restart reuses the baseline and scans only today');
    check(updates.at(-1));
    assert.equal(fs.readFileSync(file, 'utf8'), savedText, 'reader failures do not rewrite unchanged title state');
  });
}

for (const unavailable of ['renamed-file', 'stat-error']) {
  test(`Antigravity full scans retain cached titles when the database has a temporary ${unavailable}`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t);
    store.put.run('unavailable', 'Known title', '', null, null);
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: false,
      historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
      wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
      deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
      sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
      runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'unavailable', model: 'fixture', input: 12, output: 0, cost: 0.5 }] })
    };
    const first = await collectUsageOnce(options);
    let restore;
    if (unavailable === 'renamed-file') {
      store.close();
      fs.renameSync(store.dbPath, `${store.dbPath}.moved`);
      restore = () => fs.renameSync(`${store.dbPath}.moved`, store.dbPath);
    } else {
      const original = fs.statSync;
      fs.statSync = function (file, ...args) {
        if (file === store.dbPath) throw Object.assign(new Error('fixture permission failure'), { code: 'EACCES' });
        return original.call(this, file, ...args);
      };
      restore = () => { fs.statSync = original; };
    }
    try {
      const next = await collectUsageOnce(options);
      for (const period of ['today', 'month', 'allTime']) {
        assert.equal(next[period].sessions['antigravity:unavailable'].title, 'Known title');
        assert.equal(next[period].totalTokens, first[period].totalTokens);
        assert.equal(next[period].costUsd, first[period].costUsd);
      }
    } finally { restore(); }
    const writer = new sqlite.DatabaseSync(store.dbPath);
    try { writer.prepare('UPDATE conversation_summaries SET title = ?').run('Recovered title'); }
    finally { writer.close(); }
    const recovered = await collectUsageOnce(options);
    assert.equal(recovered.today.sessions['antigravity:unavailable'].title, 'Recovered title');
  });
}

test('Antigravity summary workspace changes reach all watch periods without changing accounting', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const projectA = path.join(store.home, 'project-a');
  const projectB = path.join(store.home, 'project-b');
  store.put.run('moving', 'Workspace title', '', JSON.stringify([pathToFileURL(projectA).href]), null);
  let captured;
  const options = {
    clients: 'antigravity', homeDir: store.home, projectsEnabled: true,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
    wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
    deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
    sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
    runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'moving', model: 'fixture', input: 12, output: 0, cost: 0.5 }] }),
    onAnchorComputed: (value) => { captured = value; }
  };
  const first = await collectUsageOnce(options);
  const anchor = {
    dateKey: localTodayKey(), today: first.today, month: first.month, allTime: first.allTime,
    todayPartitions: captured.todayPartitions, t3Titles: captured.t3Titles, catalogProjects: captured.catalogProjects
  };
  store.db.prepare('UPDATE conversation_summaries SET workspace_uris = ?').run(JSON.stringify([pathToFileURL(projectB).href]));
  const next = await collectUsageOnce({ ...options, todayOnlyAnchor: anchor, targetClients: ['antigravity'] });
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(next[period].sessions['antigravity:moving'].projectId, projectIdentity(projectB).projectId);
    assert.equal(next[period].totalTokens, first[period].totalTokens);
    assert.equal(next[period].costUsd, first[period].costUsd);
    assert.equal(next[period].sessions['antigravity:moving'].catalogProject, undefined);
  }
  // Even a native path equal to the old catalog association stays authoritative.
  const native = projectB;
  options.runTokscale = async () => ({ entries: [{ client: 'antigravity', sessionId: 'moving', workspaceKey: 'native', model: 'fixture', input: 12, output: 0, cost: 0.5 }],
    sessions: [{ client: 'antigravity', sessionId: 'moving', workspaceKey: 'native' }],
    workspaces: [{ workspaceKey: 'native', path: native }] });
  const nativeFirst = await collectUsageOnce({ ...options, todayOnlyAnchor: anchor, targetClients: ['antigravity'] });
  const nativeAnchor = { dateKey: localTodayKey(), today: nativeFirst.today, month: nativeFirst.month, allTime: nativeFirst.allTime,
    todayPartitions: captured.todayPartitions, t3Titles: captured.t3Titles, catalogProjects: captured.catalogProjects };
  assert.equal(captured.catalogProjects.today['antigravity:moving'], undefined);
  store.db.prepare('UPDATE conversation_summaries SET workspace_uris = ?').run(JSON.stringify([pathToFileURL(projectA).href]));
  const nativeNext = await collectUsageOnce({ ...options, todayOnlyAnchor: nativeAnchor, targetClients: ['antigravity'] });
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(nativeNext[period].sessions['antigravity:moving'].projectId, projectIdentity(native).projectId);
  }
});

test('Antigravity workspace provenance persists across restart without moving usage anchors', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const projectA = path.join(store.home, 'project-a');
  const projectB = path.join(store.home, 'project-b');
  store.put.run('moving', 'Stable title', '', JSON.stringify([pathToFileURL(projectA).href]), null);
  const shared = path.join(store.home, 'shared');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  t.after(() => {
    handle?.stop();
    if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
  });
  const updates = [];
  let scans = 0;
  const options = {
    clients: 'antigravity', homeDir: store.home, projectsEnabled: true,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
    wslScanEnabled: false, sessionActivityPolling: false, watchEnabled: false, intervalMs: 60 * 60 * 1000,
    osInfo: {}, allTimeSince: '2024-01-01', deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
    sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
    runTokscale: async () => { scans += 1; return { entries: [{ client: 'antigravity', sessionId: 'moving', model: 'fixture', input: 12, output: 0, cost: 0.5 }] }; },
    onUpdate: (summary) => updates.push(summary)
  };
  const wait = async (count) => {
    for (let attempt = 0; attempt < 200 && updates.length < count; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(updates.length, count);
  };
  handle = startCollector(options);
  await wait(1);
  await handle.whenIdle();
  const file = path.join(shared, 'collector-anchor.json');
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  store.db.prepare('UPDATE conversation_summaries SET workspace_uris = ?').run(JSON.stringify([pathToFileURL(projectB).href]));
  await handle.refreshClient('antigravity');
  await handle.whenIdle();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.fullScanAt, original.fullScanAt);
  assert.equal(saved.catalogProjects.today['antigravity:moving'], projectIdentity(projectB).projectId);
  for (const period of ['today', 'month', 'allTime']) {
    const { projectId: _oldId, projectLabel: _oldLabel, ...before } = original[period].sessions['antigravity:moving'];
    const { projectId: _newId, projectLabel: _newLabel, ...after } = saved[period].sessions['antigravity:moving'];
    assert.deepEqual(after, before);
    assert.equal(updates.at(-1)[period].sessions['antigravity:moving'].projectId, projectIdentity(projectB).projectId);
  }
  handle.stop();
  handle = null;
  const beforeRestart = scans;
  handle = startCollector({ ...options, sessionMetadataDeps: { ...store.deps, antigravityTitleCache: new Map() } });
  await wait(3);
  assert.equal(scans - beforeRestart, 1);
  for (const period of ['today', 'month', 'allTime']) assert.equal(updates.at(-1)[period].sessions['antigravity:moving'].projectId, projectIdentity(projectB).projectId);
});

test('Antigravity confirmed misses do not shadow a later store or a temporarily unreadable store', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const otherDir = path.join(store.home, '.gemini', 'antigravity-ide');
  fs.mkdirSync(otherDir, { recursive: true });
  const otherPath = path.join(otherDir, 'conversation_summaries.db');
  const other = new sqlite.DatabaseSync(otherPath);
  try {
    other.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT)');
    other.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('later', 'Later store title', '', null);
    const ids = new Set(['later']);
    const deps = { ...store.deps, t3Titles: { 'antigravity:later': 'Anchor title' }, invalidatedTitleKeys: new Set() };
    const result = resolveSessionMetadata(ids, { home: store.home, deps });
    assert.equal(result.get('later').title, 'Later store title');
    const unavailable = { ...deps, antigravityTitleCache: new Map(), sqlite: { DatabaseSync: class {
      constructor(file, options) {
        if (file === otherPath) throw new Error('SQLITE_BUSY');
        return new sqlite.DatabaseSync(file, options);
      }
    } } };
    assert.equal(resolveSessionMetadata(ids, { home: store.home, deps: unavailable }).get('later').title, 'Anchor title');
  } finally { other.close(); }
});

test('Antigravity revalidates changed fingerprints per row and retains failed rows until retry succeeds', (t) => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'antigravity-fingerprint-'));
  const dir = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'conversation_summaries.db');
  fs.writeFileSync(file, 'stub');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let revision = 1;
  let fail = false;
  const queried = [];
  const deps = {
    env: {}, antigravityTitleCache: new Map(),
    sqlite: { DatabaseSync: class {
      exec() {}
      close() {}
      prepare(sql) {
        return { all: () => [], get(id) {
          if (sql.includes('sqlite_master')) return { 1: 1 };
          queried.push(id);
          if (fail && id === 'retry') throw new Error('SQLITE_BUSY');
          return { title: `${id} v${revision}`, preview: '', workspace_uris: null };
        } };
      }
    } }
  };
  const ids = new Set(['good', 'retry']);
  const context = { home, deps };
  assert.equal(resolveSessionMetadata(ids, context).get('retry').title, 'retry v1');
  fs.appendFileSync(file, 'changed');
  revision = 2;
  fail = true;
  const partial = resolveSessionMetadata(ids, context);
  assert.equal(partial.get('good').title, 'good v2');
  assert.equal(partial.get('retry').title, 'retry v1');
  fail = false;
  const retried = resolveSessionMetadata(ids, context);
  assert.equal(retried.get('retry').title, 'retry v2');
  assert.deepEqual(queried, ['good', 'retry', 'good', 'retry', 'retry']);
});

test('Antigravity CLI summary candidates follow GEMINI_CLI_HOME while scoped homes stay isolated', () => {
  const home = path.resolve('/fixture/home');
  const relocated = path.resolve('/fixture/relocated-gemini');
  const candidates = antigravityConversationSummaryCandidates({ home, env: { GEMINI_CLI_HOME: relocated } });
  for (const app of ['antigravity-cli', 'antigravity', 'antigravity-insiders']) {
    assert.ok(candidates.includes(path.join(relocated, app, 'conversation_summaries.db')));
  }
  const scoped = antigravityConversationSummaryCandidates({ home, env: { GEMINI_CLI_HOME: relocated }, useEnvRoot: false });
  assert.ok(scoped.includes(path.join(home, '.gemini', 'antigravity-insiders', 'conversation_summaries.db')));
  assert.equal(scoped.some(dir => dir.startsWith(relocated)), false);
  assert.ok(candidates.includes(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db')));
  assert.equal(candidates.includes(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')), false);
});


for (const failure of ['stat-error', 'missing-file', 'busy']) {
  test(`Antigravity multiple stores preserve the title on ${failure} and prefer a fresh later row`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t);
    const dir = path.join(store.home, '.gemini', 'antigravity-ide');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'conversation_summaries.db');
    const other = new sqlite.DatabaseSync(file);
    other.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT)');
    other.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('multi', 'Known later title', '', null);
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: false,
      historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
      osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps,
      runAntigravitySync: async () => {}, runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'multi', input: 12, output: 0, cost: 0.5 }] })
    };
    const originalStat = fs.statSync;
    try {
      const first = await collectUsageOnce(options);
      assert.equal(first.today.sessions['antigravity:multi'].title, 'Known later title');
      if (failure === 'missing-file') { other.close(); fs.renameSync(file, `${file}.moved`); }
      else if (failure === 'stat-error') fs.statSync = function (target, ...args) {
        if (target === file) throw Object.assign(new Error('permission failure'), { code: 'EACCES' });
        return originalStat.call(this, target, ...args);
      };
      else {
        other.prepare('UPDATE conversation_summaries SET title = ?').run('Unread revision');
        options.sessionMetadataDeps = { ...store.deps, sqlite: { DatabaseSync: class {
          constructor(target, config) { if (target === file) throw new Error('SQLITE_BUSY'); return new sqlite.DatabaseSync(target, config); }
        } } };
      }
      const unavailable = await collectUsageOnce(options);
      for (const period of ['today', 'month', 'allTime']) assert.equal(unavailable[period].sessions['antigravity:multi'].title, 'Known later title');
      const cold = await collectUsageOnce({ ...options,
        sessionMetadataDeps: { ...options.sessionMetadataDeps, antigravityTitleCache: new Map() },
        todayOnlyAnchor: { dateKey: localTodayKey(), today: first.today, month: first.month, allTime: first.allTime,
          t3Titles: { 'antigravity:multi': 'Known later title' }, catalogTitleSources: { 'antigravity:multi': file } }
      });
      for (const period of ['today', 'month', 'allTime']) assert.equal(cold[period].sessions['antigravity:multi'].title, 'Known later title');
    } finally {
      fs.statSync = originalStat;
      if (other.isOpen) other.close();
    }
  });
}

test('Antigravity cached removals and stale first-store rows cannot shadow a valid later title', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  store.put.run('multi', 'First title', '', null, null);
  const dir = path.join(store.home, '.gemini', 'antigravity-ide');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'conversation_summaries.db');
  const other = new sqlite.DatabaseSync(file);
  try {
    other.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT)');
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: false, historyEnabled: false,
      dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
      osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps,
      runAntigravitySync: async () => {}, runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'multi', input: 12, output: 0, cost: 0.5 }] })
    };
    assert.equal((await collectUsageOnce(options)).today.sessions['antigravity:multi'].title, 'First title');
    store.db.exec('DELETE FROM conversation_summaries');
    await collectUsageOnce(options);
    other.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('multi', 'Fresh later title', '', null);
    store.db.exec('CREATE TABLE fingerprint_change(value TEXT)');
    options.sessionMetadataDeps = { ...store.deps, sqlite: { DatabaseSync: class {
      constructor(target, config) { if (target === store.dbPath) throw new Error('SQLITE_BUSY'); return new sqlite.DatabaseSync(target, config); }
    } } };
    const later = await collectUsageOnce(options);
    for (const period of ['today', 'month', 'allTime']) assert.equal(later[period].sessions['antigravity:multi'].title, 'Fresh later title');
    store.put.run('multi', 'Stale first title', '', null, null);
    await collectUsageOnce({ ...options, sessionMetadataDeps: store.deps });
    store.put.run('multi', 'Unvalidated change', '', null, null);
    assert.equal((await collectUsageOnce(options)).today.sessions['antigravity:multi'].title, 'Fresh later title');
  } finally { other.close(); }
});

for (const nativeHistory of [false, true]) {
  test(`Antigravity workspace removal preserves period sources (native history: ${nativeHistory})`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t);
    const key = 'antigravity:workspace';
    const projectA = path.join(store.home, 'project-a');
    const projectB = path.join(store.home, 'project-b');
    store.put.run('workspace', 'Workspace title', '', JSON.stringify([pathToFileURL(projectA).href]), null);
    const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
    const shared = path.join(store.home, 'shared');
    process.env.TOKEN_MONITOR_SHARED_DIR = shared;
    let handle;
    t.after(() => { handle?.stop(); if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR; else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared; });
    const updates = [];
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: true, historyEnabled: false,
      dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false, sessionActivityPolling: false,
      osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps, watchEnabled: false, intervalMs: 3600000,
      runAntigravitySync: async () => {}, runTokscale: async ({ flags }) => ({
        entries: [{ client: 'antigravity', sessionId: 'workspace', input: flags.includes('--today') ? 12 : 120, output: 0, cost: 0.5,
          ...(nativeHistory && !flags.includes('--today') ? { workspaceKey: 'native' } : {}) }],
        workspaces: [{ workspaceKey: 'native', path: projectA }]
      }), onUpdate: (value) => updates.push(value)
    };
    handle = startCollector(options);
    for (let attempt = 0; attempt < 200 && updates.length < 1; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(updates.length, 1);
    await handle.whenIdle();
    const file = path.join(shared, 'collector-anchor.json');
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    store.db.prepare('UPDATE conversation_summaries SET title = ?, workspace_uris = ?').run('Renamed', JSON.stringify([pathToFileURL(projectB).href]));
    await handle.refreshClient('antigravity');
    for (const period of ['today', 'month', 'allTime']) {
      const expected = nativeHistory && period !== 'today' ? projectA : projectB;
      assert.equal(updates.at(-1)[period].sessions[key].projectId, projectIdentity(expected).projectId);
    }
    store.db.prepare('UPDATE conversation_summaries SET workspace_uris = ?').run('[]');
    await handle.refreshClient('antigravity');
    const check = (value) => {
      for (const period of ['today', 'month', 'allTime']) {
        assert.equal(value[period].sessions[key].projectId || '', nativeHistory && period !== 'today' ? projectIdentity(projectA).projectId : '');
        assert.equal(value[period].sessions[key].title, 'Renamed');
        assert.equal(value[period].totalTokens, original[period].totalTokens);
      }
    };
    check(updates.at(-1));
    await handle.whenIdle();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.fullScanAt, original.fullScanAt);
    for (const period of ['today', 'month', 'allTime']) {
      assert.equal(saved.catalogProjects[period][key], undefined);
      assert.equal(saved[period].sessions[key].projectId || '', nativeHistory && period !== 'today' ? projectIdentity(projectA).projectId : '');
      assert.equal(saved[period].costUsd, original[period].costUsd);
    }
    handle.stop(); handle = null;
    handle = startCollector({ ...options, sessionMetadataDeps: { ...store.deps, sqlite: null, antigravityTitleCache: new Map() } });
    for (let attempt = 0; attempt < 200 && updates.length < 4; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(updates.length, 4);
    check(updates.at(-1));
  });
}


test('Antigravity an empty first-store row cannot clear a title while a later store is unreadable', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  store.put.run('multi', '', '', null, null);
  const dir = path.join(store.home, '.gemini', 'antigravity-ide');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'conversation_summaries.db');
  const other = new sqlite.DatabaseSync(file);
  try {
    other.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT)');
    other.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('multi', 'Valid later title', '', null);
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: false, historyEnabled: false,
      dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
      osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps,
      runAntigravitySync: async () => {}, runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'multi', input: 12, output: 0, cost: 0.5 }] })
    };
    const first = await collectUsageOnce(options);
    assert.equal(first.today.sessions['antigravity:multi'].title, 'Valid later title');
    const next = await collectUsageOnce({ ...options,
      sessionMetadataDeps: { ...store.deps, antigravityTitleCache: new Map(), sqlite: { DatabaseSync: class {
        constructor(target, config) { if (target === file) throw new Error('SQLITE_BUSY'); return new sqlite.DatabaseSync(target, config); }
      } } },
      todayOnlyAnchor: { dateKey: localTodayKey(), today: first.today, month: first.month, allTime: first.allTime,
        t3Titles: { 'antigravity:multi': 'Valid later title' } }
    });
    for (const period of ['today', 'month', 'allTime']) assert.equal(next[period].sessions['antigravity:multi'].title, 'Valid later title');
  } finally { other.close(); }
});


test('Antigravity full-scan deletion stays cleared through a later fingerprint read failure', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  store.put.run('deleted', 'Original title', '', null, null);
  const options = {
    clients: 'antigravity', homeDir: store.home, projectsEnabled: false, historyEnabled: false,
    dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
    osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps,
    runAntigravitySync: async () => {}, runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'deleted', input: 12, output: 0, cost: 0.5 }] })
  };
  assert.equal((await collectUsageOnce(options)).today.sessions['antigravity:deleted'].title, 'Original title');
  store.db.exec('DELETE FROM conversation_summaries');
  assert.equal((await collectUsageOnce(options)).today.sessions['antigravity:deleted'].title || '', '');
  store.db.exec('CREATE TABLE fingerprint_change(value TEXT)');
  const failed = await collectUsageOnce({ ...options, sessionMetadataDeps: { ...store.deps, sqlite: { DatabaseSync: class {
    constructor() { throw new Error('SQLITE_BUSY'); }
  } } } });
  for (const period of ['today', 'month', 'allTime']) assert.equal(failed[period].sessions['antigravity:deleted'].title || '', '');
});


for (const secondFailure of ['missing-file', 'changed-fingerprint-busy']) {
  test(`Antigravity per-store confirmed deletion survives ${secondFailure} without shadowing fallback`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t);
    store.put.run('removed', 'Old primary title', '', null, null);
    const dir = path.join(store.home, '.gemini', 'antigravity-ide');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'conversation_summaries.db');
    const other = new sqlite.DatabaseSync(file);
    try {
      other.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT)');
      other.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('removed', 'Fallback title', '', null);
      const options = {
        clients: 'antigravity', homeDir: store.home, projectsEnabled: false, historyEnabled: false,
        dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
        osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps,
        runAntigravitySync: async () => {}, runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: 'removed', input: 12, output: 0, cost: 0.5 }] })
      };
      const original = await collectUsageOnce(options);
      assert.equal(original.today.sessions['antigravity:removed'].title, 'Old primary title');
      store.db.exec('DELETE FROM conversation_summaries');
      assert.equal((await collectUsageOnce(options)).today.sessions['antigravity:removed'].title, 'Fallback title');
      if (secondFailure === 'missing-file') {
        store.close(); other.close();
        fs.renameSync(store.dbPath, `${store.dbPath}.moved`);
        fs.renameSync(file, `${file}.moved`);
      } else {
        store.db.exec('CREATE TABLE fingerprint_change(value TEXT)');
        options.sessionMetadataDeps = { ...store.deps, sqlite: { DatabaseSync: class {
          constructor(target, config) { if (target === store.dbPath) throw new Error('SQLITE_BUSY'); return new sqlite.DatabaseSync(target, config); }
        } } };
      }
      const unavailable = await collectUsageOnce(options);
      for (const period of ['today', 'month', 'allTime']) {
        assert.equal(unavailable[period].sessions['antigravity:removed'].title, 'Fallback title');
        assert.equal(unavailable[period].totalTokens, original[period].totalTokens);
        assert.equal(unavailable[period].costUsd, original[period].costUsd);
      }
    } finally { if (other.isOpen) other.close(); }
  });
}

test('Antigravity post-anchor sessions retain project labels and rollups through unavailable-store restart', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const key = 'antigravity:new-session';
  const project = path.join(store.home, 'new-project');
  const shared = path.join(store.home, 'shared');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = shared;
  let handle;
  let includeNew = false;
  const updates = [];
  t.after(() => { handle?.stop(); if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR; else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared; });
  const options = {
    clients: 'antigravity', homeDir: store.home, projectsEnabled: true, historyEnabled: false,
    dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false, sessionActivityPolling: false,
    osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps, watchEnabled: false, intervalMs: 3600000,
    runAntigravitySync: async () => {}, runTokscale: async () => ({ entries: includeNew ? [{ client: 'antigravity', sessionId: 'new-session', input: 12, output: 0, cost: 0.5 }] : [] }),
    onUpdate: (value) => updates.push(value)
  };
  const wait = async (count) => {
    for (let attempt = 0; attempt < 200 && updates.length < count; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(updates.length, count);
  };
  handle = startCollector(options);
  await wait(1);
  await handle.whenIdle();
  const file = path.join(shared, 'collector-anchor.json');
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  includeNew = true;
  store.put.run('new-session', 'New title', '', JSON.stringify([pathToFileURL(project).href]), null);
  await handle.refreshClient('antigravity');
  await handle.whenIdle();
  const learned = updates.at(-1);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.fullScanAt, original.fullScanAt);
  assert.equal(saved.today.sessions[key], undefined, 'metadata persistence leaves the usage baseline frozen');
  assert.equal(saved.catalogProjects.labels[projectIdentity(project).projectId], 'new-project');
  handle.stop(); handle = null;
  store.close();
  fs.renameSync(store.dbPath, `${store.dbPath}.moved`);
  handle = startCollector({ ...options, sessionMetadataDeps: { ...store.deps, antigravityTitleCache: new Map() } });
  await wait(3);
  for (const period of ['today', 'month', 'allTime']) {
    const session = updates.at(-1)[period].sessions[key];
    assert.equal(session.projectId, projectIdentity(project).projectId);
    assert.equal(session.projectLabel, 'new-project');
    assert.deepEqual(projectRollupFromSessions(updates.at(-1)[period].sessions), projectRollupFromSessions(learned[period].sessions));
    assert.equal(updates.at(-1)[period].totalTokens, learned[period].totalTokens);
    assert.equal(updates.at(-1)[period].costUsd, learned[period].costUsd);
  }
});

for (const refreshMode of ['targeted', 'full-warm', 'full-cold']) {
  test(`Antigravity retains the selected source through unavailable stores (${refreshMode}) and restores a revalidated primary`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t);
    const key = 'antigravity:source-order';
    const projectA = path.join(store.home, 'primary-project');
    const projectB = path.join(store.home, 'fallback-project');
    store.put.run('source-order', 'Primary title', '', JSON.stringify([pathToFileURL(projectA).href]), null);
    const dir = path.join(store.home, '.gemini', 'antigravity-ide');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'conversation_summaries.db');
    const other = new sqlite.DatabaseSync(file);
    const shared = path.join(store.home, 'shared');
    const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
    process.env.TOKEN_MONITOR_SHARED_DIR = shared;
    let handle;
    t.after(() => { handle?.stop(); if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR; else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared; });
    const updates = [];
    const scans = [];
    let tokenCount = 12;
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: true, historyEnabled: false,
      dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false, sessionActivityPolling: false,
      osInfo: {}, allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps, watchEnabled: false, intervalMs: 3600000,
      runAntigravitySync: async () => {}, runTokscale: async ({ flags }) => { scans.push(flags); return { entries: [{ client: 'antigravity', sessionId: 'source-order', input: tokenCount, output: 0, cost: tokenCount / 24 }] }; },
      onUpdate: (value) => updates.push(value)
    };
    const wait = async (count) => {
      for (let attempt = 0; attempt < 200 && updates.length < count; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(updates.length, count);
    };
    const check = (title, project) => {
      for (const period of ['today', 'month', 'allTime']) {
        const current = updates.at(-1)[period];
        assert.equal(current.sessions[key].title, title);
        assert.equal(current.sessions[key].projectId, projectIdentity(project).projectId);
        assert.equal(current.sessions[key].projectLabel, path.basename(project));
        assert.equal(current.totalTokens, tokenCount);
        assert.equal(current.costUsd, tokenCount / 24);
        assert.equal(projectRollupFromSessions(current.sessions)[path.basename(project)].tokens, tokenCount);
      }
    };
    try {
      other.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT)');
      other.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('source-order', 'Fallback title', '', JSON.stringify([pathToFileURL(projectB).href]));
      handle = startCollector(options);
      await wait(1);
      await handle.whenIdle();
      const anchorFile = path.join(shared, 'collector-anchor.json');
      const initialAnchor = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
      check('Primary title', projectA);
      store.db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');
      store.db.prepare('UPDATE conversation_summaries SET title = ?').run('Recovered primary');
      store.db.exec('COMMIT');
      await handle.refreshClient('antigravity');
      await handle.whenIdle();
      check('Fallback title', projectB);
      const selected = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
      assert.equal(selected.catalogTitleSources[key], file);
      store.close(); other.close();
      fs.renameSync(store.dbPath, `${store.dbPath}.moved`);
      fs.renameSync(file, `${file}.moved`);
      await handle.refreshClient('antigravity');
      await handle.whenIdle();
      check('Fallback title', projectB);
      const unavailable = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
      assert.equal(unavailable.fullScanAt, initialAnchor.fullScanAt);
      assert.equal(unavailable.catalogTitleSources[key], file);
      if (refreshMode === 'full-warm') {
        tokenCount = 24;
        scans.length = 0;
        await handle.tick();
        await handle.whenIdle();
        assert.deepEqual(scans, [['--today'], ['--month'], ['--since', '2024-01-01']]);
        check('Fallback title', projectB);
        assert.equal(JSON.parse(fs.readFileSync(anchorFile, 'utf8')).catalogTitleSources[key], file);
      }
      handle.stop(); handle = null;
      if (refreshMode === 'full-cold') {
        // The hourly reconciliation is due after restart. No SQLite row cache
        // remains, so only the existing persisted metadata can recover labels.
        const saved = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
        saved.fullScanAt = new Date(Date.now() - 3600001).toISOString();
        fs.writeFileSync(anchorFile, JSON.stringify(saved));
        tokenCount = 24;
      }
      scans.length = 0;
      const restartUpdate = updates.length + 1;
      handle = startCollector({ ...options, sessionMetadataDeps: { ...store.deps, antigravityTitleCache: new Map() } });
      await wait(restartUpdate);
      assert.equal(scans.length, refreshMode === 'full-cold' ? 3 : 1);
      check('Fallback title', projectB);
      fs.renameSync(`${store.dbPath}.moved`, store.dbPath);
      fs.renameSync(`${file}.moved`, file);
      await handle.tick();
      await handle.whenIdle();
      check('Recovered primary', projectA);
      const recovered = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
      assert.equal(recovered.catalogTitleSources[key], store.dbPath);
    } finally {
      handle?.stop(); handle = null;
      if (other.isOpen) other.close();
    }
  });
}


for (const removal of ['deletion', 'blanking']) {
  test(`Antigravity full scans preserve equal native titles after catalog ${removal}`, { skip: !sqlite }, async (t) => {
    const store = summaryStore(t);
    const ids = ['equal-native', 'different-native', 'no-native'];
    for (const id of ids) store.put.run(id, 'Catalog title', '', null, null);
    const shared = path.join(store.home, 'shared');
    const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
    process.env.TOKEN_MONITOR_SHARED_DIR = shared;
    let handle;
    t.after(() => { handle?.stop(); if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR; else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared; });
    const updates = [];
    const scans = [];
    const options = {
      clients: 'antigravity', homeDir: store.home, projectsEnabled: false, historyEnabled: false,
      dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
      sessionActivityPolling: false, watchEnabled: false, intervalMs: 3600000, osInfo: {},
      allTimeSince: '2024-01-01', sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
      runTokscale: async ({ flags }) => {
        scans.push(flags);
        return {
          entries: ids.map((sessionId) => ({ client: 'antigravity', sessionId, input: 10, output: 2, cost: 0.5 })),
          sessions: [{ client: 'antigravity', sessionId: ids[0], title: 'Catalog title' },
            { client: 'antigravity', sessionId: ids[1], title: 'Other native title' }]
        };
      },
      onUpdate: (value) => updates.push(value)
    };
    try {
      handle = startCollector(options);
      for (let attempt = 0; attempt < 200 && !updates.length; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(updates.length, 1);
      const initial = updates[0];
      if (removal === 'deletion') store.db.exec('DELETE FROM conversation_summaries');
      else store.db.exec("UPDATE conversation_summaries SET title = '', preview = ''");
      for (let refresh = 0; refresh < 2; refresh += 1) {
        scans.length = 0;
        await handle.tick();
        assert.deepEqual(scans, [['--today'], ['--month'], ['--since', '2024-01-01']]);
        for (const period of ['today', 'month', 'allTime']) {
          const current = updates.at(-1)[period];
          assert.equal(current.sessions[`antigravity:${ids[0]}`].title, 'Catalog title');
          assert.equal(current.sessions[`antigravity:${ids[1]}`].title, 'Other native title');
          assert.equal(current.sessions[`antigravity:${ids[2]}`].title || '', '');
          assert.equal(current.totalTokens, initial[period].totalTokens);
          assert.equal(current.costUsd, initial[period].costUsd);
        }
        await handle.whenIdle();
        const saved = JSON.parse(fs.readFileSync(path.join(shared, 'collector-anchor.json'), 'utf8'));
        for (const id of ids) assert.equal(saved.t3Titles[`antigravity:${id}`], null);
      }
    } finally { handle?.stop(); handle = null; }
  });
}

test('Antigravity reads and watches T3 Code ACP conversation_summaries.db without leaking T3CODE_HOME in scopedHome', { skip: !sqlite }, (t) => {
  const {
    watchClientRootsForClients,
    watchAttributionRootsForClients,
    watchIgnoreMatcher,
    clientsForWatchPath
  } = require('../../src/shared/watchPolicy');
  const temp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(temp, 'antigravity-acp-meta-'));
  const t3Home = path.join(home, 'custom-t3');
  const acpRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity', 'profile-a', 'antigravity-acp');
  const convDir = path.join(acpRoot, 'conversations');
  const workspaceDir = path.join(home, 'my-t3-repo');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const dbPath = path.join(acpRoot, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);
  t.after(() => {
    try { db.close(); } catch (_) {}
    fs.rmSync(home, { recursive: true, force: true });
  });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT,
    parent_conversation_id TEXT, agent_name TEXT
  )`);
  const put = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)');
  const workspaceUri = pathToFileURL(workspaceDir).href;
  put.run('acp-parent', 'T3 ACP Task', '', JSON.stringify([workspaceUri]), '2026-11-25T08:00:00Z', '', '');
  put.run('acp-child', '', '', JSON.stringify([workspaceUri]), '2026-11-25T08:05:00Z', 'acp-parent', 'self');

  const env = { T3CODE_HOME: t3Home };
  const projectIdentity = (dir) => ({ projectId: `proj:${path.basename(dir)}`, projectLabel: path.basename(dir) });
  const resolved = resolveSessionMetadata(new Set(['acp-parent', 'acp-child']), {
    home,
    deps: { sqlite, env, antigravityTitleCache: new Map() },
    resolveProjects: true,
    projectIdentity
  });
  assert.equal(resolved.get('acp-parent')?.title, 'T3 ACP Task');
  assert.equal(resolved.get('acp-parent')?.projectLabel, 'my-t3-repo');
  assert.equal(resolved.get('acp-child')?.parentSessionId, 'acp-parent');
  assert.equal(resolved.get('acp-child')?.title, 'self');

  // Scoped lookups (e.g. WSL) must not inherit host T3CODE_HOME.
  const scoped = resolveSessionMetadata(new Set(['acp-parent']), {
    home,
    deps: { sqlite, scopedHome: true, env, antigravityTitleCache: new Map() },
    resolveProjects: true,
    projectIdentity
  });
  assert.equal(scoped.size, 0);

  // Watch attribution admits conversation_summaries.db(-wal) and conversations/*.db-wal,
  // but ignores unrelated files inside antigravity-acp/.
  const watchOpts = { homeDir: home, env };
  const roots = watchClientRootsForClients('antigravity', watchOpts);
  assert.ok(roots.antigravity.includes(convDir));
  assert.ok(roots.antigravity.includes(acpRoot));
  const attribution = watchAttributionRootsForClients('antigravity', roots, watchOpts);
  const ignore = watchIgnoreMatcher('antigravity', watchOpts);
  assert.deepEqual(clientsForWatchPath(`${dbPath}-wal`, attribution, { antigravity: ignore }), ['antigravity']);
  assert.deepEqual(clientsForWatchPath(path.join(convDir, 'acp-parent.db-wal'), attribution, { antigravity: ignore }), ['antigravity']);
  assert.deepEqual(clientsForWatchPath(path.join(acpRoot, 'jetski_state.pbtxt'), attribution, { antigravity: ignore }), []);
});
