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
  readRecentTurns,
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
  // Hooks run in registration order, so databases opened later in a test are
  // closed here before Windows is asked to remove the directory holding them.
  const handles = [];
  const close = () => {
    if (closed) return;
    db.close();
    closed = true;
  };
  t.after(() => {
    for (const handle of handles.splice(0)) handle.close();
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
  return { home, dir, db, dbPath, put, close, handles, deps: { sqlite, env: {}, antigravityTitleCache: new Map() } };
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

test('Antigravity ends a fully idle subagent with no user input without advancing activity', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const now = Date.parse('2026-10-09T09:00:30Z');
  const modified = '2026-10-09T09:00:20Z';
  for (const id of ['child', 'empty', 'pending', 'running']) store.put.run(id, id, '', null, modified);
  store.db.exec(`
    ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT;
    ALTER TABLE conversation_summaries ADD COLUMN agent_name TEXT;
    ALTER TABLE conversation_summaries ADD COLUMN status TEXT;
    ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER;
    ALTER TABLE conversation_summaries ADD COLUMN last_user_input_time TEXT;
  `);
  const update = store.db.prepare(`UPDATE conversation_summaries SET parent_conversation_id = ?, agent_name = ?,
    status = ?, not_fully_idle = ?, last_user_input_time = '0001-01-01 00:00:00+00:00' WHERE conversation_id = ?`);
  update.run('parent', 'browser', 'CASCADE_RUN_STATUS_IDLE', 0, 'child');
  update.run(null, null, 'CASCADE_RUN_STATUS_IDLE', 0, 'empty');
  update.run('parent', 'browser', 'CASCADE_RUN_STATUS_IDLE', 1, 'pending');
  update.run('parent', 'browser', 'CASCADE_RUN_STATUS_RUNNING', 1, 'running');

  const metadata = resolveSessionMetadata(new Set(['child', 'empty', 'pending', 'running']), {
    home: store.home, deps: store.deps, now
  });
  const recent = readRecentTurns(store.home, store.deps, now);
  assert.equal(metadata.get('child')?.turnEnded, true);
  assert.equal(metadata.get('child')?.lastUsedAt, undefined);
  assert.equal(recent.get('child')?.turnEnded, true);
  assert.equal(recent.get('child')?.inputAt, 0);
  assert.equal(metadata.get('empty')?.turnEnded, undefined);
  assert.equal(recent.has('empty'), false);
  for (const id of ['pending', 'running']) {
    assert.equal(metadata.get(id)?.turnEnded, false);
    assert.equal(recent.get(id)?.turnEnded, false);
  }

  const session = { client: 'antigravity', sessionId: 'child', lastUsedAt: modified };
  const periods = { today: { sessions: { 'antigravity:child': session } } };
  applySessionMetadata(periods, store.home, store.deps);
  assert.equal(session.turnEnded, true);
  update.run('parent', 'browser', 'CASCADE_RUN_STATUS_IDLE', 1, 'child');
  applySessionMetadata(periods, store.home, store.deps);
  assert.equal(session.turnEnded, false);
  assert.equal(readRecentTurns(store.home, store.deps, now).get('child')?.turnEnded, false);
  assert.equal(session.lastUsedAt, modified);
});

test('Antigravity picks the newest subagent status and retains the real prompt time across catalogs', { skip: !sqlite }, (t) => {
  const promptStore = summaryStore(t);
  const completedStore = summaryStore(t);
  const input = '2026-10-09T09:00:00.000Z';
  const modified = '2026-10-09T09:00:20.000Z';
  const now = Date.parse('2026-10-09T09:00:30Z');
  addParentSummaryColumns(promptStore.db).putSummary.run(
    'child', 'Browser', '', null, input, 'parent', 'browser', 'CASCADE_RUN_STATUS_RUNNING', 1, input, null
  );
  addParentSummaryColumns(completedStore.db).putSummary.run(
    'child', 'Browser', '', null, modified, 'parent', 'browser', 'CASCADE_RUN_STATUS_IDLE', 0, '0001-01-01 00:00:00+00:00', null
  );
  function assertCatalogs(turnEnded) {
    for (const [primary, other] of [[promptStore, completedStore], [completedStore, promptStore]]) {
      const deps = { ...primary.deps, env: { ANTIGRAVITY_HOME: other.dir } };
      const meta = resolveSessionMetadata(new Set(['child']), { home: primary.home, deps, now }).get('child');
      assert.equal(meta?.turnEnded, turnEnded);
      assert.equal(meta?.lastUsedAt, input);
      const recent = readRecentTurns(primary.home, deps, now).get('child');
      assert.equal(recent?.turnEnded, turnEnded);
      assert.equal(recent?.inputAt, Date.parse(input));
    }
  }
  assertCatalogs(true);
  promptStore.db.prepare('UPDATE conversation_summaries SET last_modified_time = ? WHERE conversation_id = ?')
    .run('2026-10-09T09:00:25.000Z', 'child');
  assertCatalogs(false);

  const anchor = {};
  const deps = { ...promptStore.deps, env: { ANTIGRAVITY_HOME: completedStore.dir } };
  const watch = () => readRecentTurns(promptStore.home, deps, now, anchor).get('child');
  assert.equal(watch()?.turnEnded, false);
  promptStore.close();
  fs.renameSync(promptStore.dbPath, promptStore.dbPath + '.unavailable');
  assert.equal(watch()?.turnEnded, true, 'a readable completion takes precedence over a cached open status');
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

test('a retained Antigravity subagent keeps its confirmed turn status through missed catalog reads', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const { putSummary } = addParentSummaryColumns(store.db);
  const key = 'antigravity:child';
  const now = new Date(2026, 10, 24, 0, 1);
  const used = new Date(now.getTime() - 120_000).toISOString();
  const reopenedAt = new Date(now.getTime() - 1_000).toISOString();
  putSummary.run('child', 'Subagent', '', null, used, 'parent', 'Worker', 'CASCADE_RUN_STATUS_IDLE', 0, null, null);
  const update = store.db.prepare('UPDATE conversation_summaries SET not_fully_idle = ?, last_modified_time = ?');
  let captured;
  const options = {
    clients: 'antigravity', homeDir: store.home, now, projectsEnabled: false,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
    wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
    deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
    sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
    runTokscale: async ({ flags }) => ({ entries: flags.includes('--today') ? [] : [
      { client: 'antigravity', sessionId: 'child', input: 10, output: 2, lastUsedAt: used }
    ] }),
    onAnchorComputed: (value) => { captured = value; }
  };
  const makeAnchor = (summary) => ({ dateKey: localTodayKey(now), today: summary.today, month: summary.month,
    allTime: summary.allTime, todayPartitions: captured.todayPartitions });
  const initial = await collectUsageOnce(options);
  const anchor = makeAnchor(initial);
  const watch = (deps = store.deps, time = now, baseline = anchor) => collectUsageOnce({
    ...options, now: time, sessionMetadataDeps: deps, todayOnlyAnchor: baseline, targetClients: ['antigravity']
  });
  const assertState = (summary, turnEnded, state, time = now) => {
    assert.equal(summary.today.sessions[key], undefined);
    for (const name of ['month', 'allTime']) {
      const row = summary[name].sessions[key];
      assert.equal(row.turnEnded, turnEnded, name);
      assert.equal(sessionActivityState(row, time), state, name);
      assert.equal(row.lastUsedAt, used, name);
      assert.equal(summary[name].totalTokens, 12, name);
    }
  };
  assertState(initial, true, 'ended');
  update.run(1, reopenedAt);
  assertState(await watch(), false, 'running');

  // Change the catalog stamp, then make this refresh unable to open the database.
  update.run(1, now.toISOString());
  const unreadable = { ...store.deps, sqlite: { DatabaseSync: class {
    constructor() { throw new Error('SQLITE_BUSY'); }
  } } };
  assertState(await watch(unreadable), false, 'running');
  assert.equal(anchor.month.sessions[key].turnEnded, true);
  assert.equal(anchor.allTime.sessions[key].turnEnded, true);
  store.close();
  const unavailablePath = store.dbPath + '.unavailable';
  fs.renameSync(store.dbPath, unavailablePath);
  assertState(await watch(), false, 'running');
  const later = new Date(now.getTime() + 11 * 60_000);
  assertState(await watch(store.deps, later), true, 'idle', later);

  fs.renameSync(unavailablePath, store.dbPath);
  const restored = new sqlite.DatabaseSync(store.dbPath);
  store.handles.push(restored);
  const reopenedAgain = new Date(now.getTime() + 1_000);
  assertState(await watch(store.deps, reopenedAgain), false, 'running', reopenedAgain);
  const completedAt = new Date(now.getTime() + 2_000);
  restored.prepare('UPDATE conversation_summaries SET not_fully_idle = 0, last_modified_time = ?')
    .run(completedAt.toISOString());
  const refreshed = await collectUsageOnce({ ...options, now: completedAt });
  assertState(refreshed, true, 'ended', completedAt);
  const refreshedAnchor = makeAnchor(refreshed);
  assertState(await watch(unreadable, completedAt, refreshedAnchor), true, 'ended', completedAt);
  assertState(await watch(store.deps, completedAt), true, 'ended', completedAt);

  const reopen = restored.prepare('UPDATE conversation_summaries SET not_fully_idle = ?, last_modified_time = ?');
  reopen.run(1, completedAt.toISOString());
  const running = await collectUsageOnce({ ...options, now: completedAt });
  assertState(running, false, 'running', completedAt);
  const runningAnchor = makeAnchor(running);
  assertState(await watch(store.deps, completedAt, runningAnchor), false, 'running', completedAt);

  const finishedAt = new Date(now.getTime() + 3_000);
  reopen.run(0, finishedAt.toISOString());
  assertState(await watch(store.deps, finishedAt, runningAnchor), true, 'ended', finishedAt);
  restored.close();
  store.handles.pop();
  fs.renameSync(store.dbPath, unavailablePath);
  assertState(await watch(store.deps, finishedAt, runningAnchor), true, 'ended', finishedAt);
  assert.equal(runningAnchor.month.sessions[key].turnEnded, false, 'the usage anchor still holds the older running status');
});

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

// Side questions (`/btw`) record usage and their own conversation database but
// no conversation_summaries row, so only the conversation's newest step can end them.
function uncataloguedConversation(store, id = '6a1f8c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b') {
  const dir = path.join(store.dir, 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.db`);
  const db = new sqlite.DatabaseSync(file);
  store.handles.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);
    INSERT INTO trajectory_meta VALUES ('${id}', '${id}', 22, 1);`);
  const step = db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?)');
  return { id, file, key: `antigravity:${id}`, step };
}

function countingSqlite(file) {
  const counter = { opens: 0 };
  counter.sqlite = { DatabaseSync: class {
    constructor(target, options) {
      if (target === file) counter.opens += 1;
      return new sqlite.DatabaseSync(target, options);
    }
  } };
  return counter;
}

function sideQuestionPeriods(key, id, lastUsedAt) {
  return { today: { sessions: { [key]: { client: 'antigravity', sessionId: id, lastUsedAt } } } };
}

test('Antigravity ends an uncatalogued side question only on a finished planner response', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const conversation = uncataloguedConversation(store);
  const now = Date.now();
  const lastUsedAt = new Date(now - 5_000).toISOString();
  conversation.step.run(0, 14, 3);
  // The collector decorates the same Today rows again within one scan.
  const periods = sideQuestionPeriods(conversation.key, conversation.id, lastUsedAt);
  const read = () => {
    applySessionMetadata(periods, store.home, { ...store.deps, now, antigravityConversationTurnCache: new Map() });
    const session = periods.today.sessions[conversation.key];
    return [session.turnEnded, sessionActivityState(session, now)];
  };
  // In progress, tool or trailing system steps, and a reply that failed stay on the estimate.
  for (const [type, status] of [[15, 2], [15, 6], [23, 3], [17, 3], [14, 3]]) {
    conversation.step.run(1, type, status);
    assert.deepEqual(read(), [undefined, 'running'], `${type}/${status}`);
  }
  conversation.step.run(1, 15, 3);
  assert.deepEqual(read(), [true, 'ended']);
  conversation.step.run(2, 14, 3);
  assert.deepEqual(read(), [undefined, 'running'], 'a follow-up prompt reopens the turn');
  conversation.step.run(3, 15, 3);
  assert.deepEqual(read(), [true, 'ended']);
  conversation.step.run(4, 15, 2);
  assert.deepEqual(read(), [undefined, 'running'], 'an in-progress reply revokes the completion');
});

test('Antigravity side question follow-up during a full scan does not publish a stale completion', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const conversation = uncataloguedConversation(store);
  conversation.step.run(0, 14, 3);
  conversation.step.run(1, 15, 3);
  const now = Date.now();
  const lastUsedAt = new Date(now - 5_000).toISOString();
  const progress = [];
  const summary = await collectUsageOnce({
    clients: 'antigravity', homeDir: store.home, projectsEnabled: false,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
    wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
    deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
    sessionMetadataDeps: { ...store.deps, antigravityConversationTurnCache: new Map() }, runAntigravitySync: async () => {},
    // Progress decorates Today after its scan; the final pass decorates the same rows.
    onProgress: (partial) => progress.push(partial.today.sessions[conversation.key].turnEnded),
    runTokscale: async ({ flags }) => {
      if (flags.includes('--month')) conversation.step.run(2, 14, 3);
      return { entries: [{ client: 'antigravity', sessionId: conversation.id, input: 10, output: 2, cost: 0.5, lastUsedAt }] };
    }
  });
  assert.equal(progress[0], true);
  for (const period of ['today', 'month', 'allTime']) {
    const session = summary[period].sessions[conversation.key];
    assert.equal(session.turnEnded, undefined, period);
    assert.equal(sessionActivityState(session, now), 'running', period);
  }
});

test('Antigravity reads a conversation database only for a recent uncatalogued today session', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const conversation = uncataloguedConversation(store);
  conversation.step.run(0, 15, 3);
  const now = Date.now();
  const run = (periods, catalogued = false) => {
    const counter = countingSqlite(conversation.file);
    const deps = { ...store.deps, sqlite: counter.sqlite, now, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() };
    if (catalogued) store.put.run(conversation.id, 'Main', '', null, null);
    const meta = resolveSessionMetadata(new Set([conversation.id]), { deps, home: store.home, now, periods });
    store.db.prepare('DELETE FROM conversation_summaries').run();
    return [counter.opens, meta.get(conversation.id)?.turnEnded];
  };
  const recent = new Date(now - 60_000).toISOString();
  assert.deepEqual(run(sideQuestionPeriods(conversation.key, conversation.id, recent)), [1, true]);
  assert.deepEqual(run(sideQuestionPeriods(conversation.key, conversation.id, recent), true), [0, undefined], 'catalog rows keep their own reading');
  const stale = new Date(now - 11 * 60_000).toISOString();
  assert.deepEqual(run(sideQuestionPeriods(conversation.key, conversation.id, stale)), [0, undefined], 'outside the running window');
  const month = { month: sideQuestionPeriods(conversation.key, conversation.id, recent).today };
  assert.deepEqual(run(month), [0, undefined], 'not in today');
});

test('Antigravity caches uncatalogued turn readings per database fingerprint and fails open', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const conversation = uncataloguedConversation(store);
  conversation.step.run(0, 15, 2);
  const now = Date.now();
  const periods = sideQuestionPeriods(conversation.key, conversation.id, new Date(now - 5_000).toISOString());
  const counter = countingSqlite(conversation.file);
  const cache = new Map();
  const deps = { ...store.deps, sqlite: counter.sqlite, now, antigravityConversationTurnCache: cache };
  const turnEnded = () => resolveSessionMetadata(new Set([conversation.id]), { deps, home: store.home, now, periods }).get(conversation.id)?.turnEnded;
  // A readable unfinished step is an explicit unknown that revokes a completion.
  assert.equal(turnEnded(), null);
  assert.equal(turnEnded(), null);
  assert.equal(counter.opens, 1, 'an unchanged fingerprint reuses the reading');
  conversation.step.run(1, 15, 3);
  assert.equal(turnEnded(), true);
  assert.equal(counter.opens, 2, 'a WAL write revalidates the reading');

  const failing = { ...deps, antigravityConversationTurnCache: new Map(), sqlite: { DatabaseSync: class {
    constructor(target, options) {
      if (target === conversation.file) throw new Error('SQLITE_BUSY');
      return new sqlite.DatabaseSync(target, options);
    }
  } } };
  assert.equal(resolveSessionMetadata(new Set([conversation.id]), { deps: failing, home: store.home, now, periods }).get(conversation.id)?.turnEnded, undefined);

  const other = '7b2e9d3f-4c5e-4f60-9bac-1d2e3f4a5b6c';
  const otherPeriods = sideQuestionPeriods(`antigravity:${other}`, other, new Date(now - 5_000).toISOString());
  const otherFile = path.join(store.dir, 'conversations', `${other}.db`);
  const read = () => resolveSessionMetadata(new Set([other]), { deps: { ...deps, sqlite, antigravityConversationTurnCache: new Map() }, home: store.home, now, periods: otherPeriods }).get(other)?.turnEnded;
  assert.equal(read(), undefined, 'missing database');
  fs.writeFileSync(otherFile, 'not a database');
  assert.equal(read(), undefined, 'corrupt database');
  fs.rmSync(otherFile);
  const empty = new sqlite.DatabaseSync(otherFile);
  empty.exec('CREATE TABLE trajectory_meta (trajectory_type INTEGER)');
  empty.close();
  assert.equal(read(), undefined, 'no steps table');
});

test('Antigravity side question finishes on a watch tick before the running window expires', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const conversation = uncataloguedConversation(store);
  conversation.step.run(0, 14, 3);
  conversation.step.run(1, 15, 2);
  const now = Date.now();
  const lastUsedAt = new Date(now - 5_000).toISOString();
  let captured;
  const options = {
    clients: 'antigravity', homeDir: store.home, projectsEnabled: false,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
    wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
    deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
    sessionMetadataDeps: { ...store.deps, antigravityConversationTurnCache: new Map() }, runAntigravitySync: async () => {},
    runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: conversation.id, input: 10, output: 2, cost: 0.5, lastUsedAt }] }),
    onAnchorComputed: (value) => { captured = value; }
  };
  const initial = await collectUsageOnce(options);
  for (const period of ['today', 'month', 'allTime']) {
    assert.equal(sessionActivityState(initial[period].sessions[conversation.key], now), 'running', period);
  }
  conversation.step.run(1, 15, 3);
  const anchor = { dateKey: localTodayKey(), today: initial.today, month: initial.month, allTime: initial.allTime,
    todayPartitions: captured.todayPartitions };
  const finished = await collectUsageOnce({ ...options, todayOnlyAnchor: anchor, targetClients: ['antigravity'] });
  for (const period of ['today', 'month', 'allTime']) {
    const session = finished[period].sessions[conversation.key];
    assert.equal(session.turnEnded, true, period);
    assert.equal(session.lastUsedAt, lastUsedAt, period);
    assert.equal(sessionActivityState(session, now), 'ended', period);
    assert.equal(finished[period].totalTokens, 12, period);
  }
});

test('Antigravity ends an uncatalogued conversation only when every copied store has finished', { skip: !sqlite }, (t) => {
  const store = summaryStore(t, '.gemini/antigravity-cli');
  const cli = uncataloguedConversation(store);
  // Orca keeps a copy of the CLI conversation and either copy can take new turns.
  const orca = uncataloguedConversation({ dir: path.join(store.home, 'orca-profile'), handles: store.handles }, cli.id);
  cli.step.run(0, 14, 3);
  cli.step.run(1, 15, 3);
  orca.step.run(0, 14, 3);
  orca.step.run(1, 15, 3);
  orca.step.run(2, 14, 3);
  const now = Date.now();
  const periods = sideQuestionPeriods(cli.key, cli.id, new Date(now - 5_000).toISOString());
  const read = (deps = store.deps) => {
    applySessionMetadata(periods, store.home, {
      ...deps, now, antigravityConversationTurnCache: new Map(),
      antigravityAcpPaths: [path.join(store.home, 'orca-profile', 'conversations')]
    });
    return periods.today.sessions[cli.key].turnEnded;
  };
  assert.equal(read(), undefined, 'the copy taking the follow-up keeps the turn open');
  orca.step.run(3, 15, 3);
  assert.equal(read(), true);
  orca.step.run(4, 14, 3);
  assert.equal(read(), undefined, 'a follow-up in either copy revokes the completion');
  orca.step.run(5, 15, 3);
  assert.equal(read(), true);
  const busy = { ...store.deps, sqlite: { DatabaseSync: class {
    constructor(target, options) {
      if (target === orca.file) throw new Error('SQLITE_BUSY');
      return new sqlite.DatabaseSync(target, options);
    }
  } } };
  delete periods.today.sessions[cli.key].turnEnded;
  assert.equal(read(busy), undefined, 'an unreadable copy cannot vouch for a finished turn');
});

function encodeVarint(value) {
  const bytes = [];
  let n = BigInt(value);
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeFieldBytes(fieldNumber, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(buf.length), buf]);
}

// Encodes a minimal synthetic CascadeTrajectorySummary: field #15 embeds the
// parent annotation carrying repeated field #18 `{ 1: id, 2: title }` map
// entries. Sibling varint (0), fixed64 (1) and fixed32 (5) fields are included
// to exercise wire-type skipping in readProtoFields().
function encodeParentRawSummary(parentTitle, sideQuestionTitles) {
  const annotationParts = [
    encodeFieldBytes(1, parentTitle),
    Buffer.from([2 << 3, 1]),
    Buffer.concat([Buffer.from([(3 << 3) | 1]), Buffer.alloc(8)]),
    Buffer.concat([Buffer.from([(4 << 3) | 5]), Buffer.alloc(4)]),
    ...Object.entries(sideQuestionTitles).map(([id, title]) => encodeFieldBytes(18, Buffer.concat([
      encodeFieldBytes(1, id),
      encodeFieldBytes(2, title)
    ])))
  ];
  return Buffer.concat([
    encodeFieldBytes(1, parentTitle),
    Buffer.from([2 << 3, 10]),
    encodeFieldBytes(15, Buffer.concat(annotationParts))
  ]);
}

function addParentSummaryColumns(db) {
  db.exec(`
    ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT;
    ALTER TABLE conversation_summaries ADD COLUMN agent_name TEXT;
    ALTER TABLE conversation_summaries ADD COLUMN status TEXT;
    ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER;
    ALTER TABLE conversation_summaries ADD COLUMN last_user_input_time TEXT;
    ALTER TABLE conversation_summaries ADD COLUMN raw_summary BLOB;
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  return {
    putSummary: db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, workspace_uris, last_modified_time, parent_conversation_id, agent_name, status, not_fully_idle, last_user_input_time, raw_summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    putParent: db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)')
  };
}

test('Antigravity resolves multiple side question titles and projects from parent raw_summary without parentSessionId', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const { putSummary, putParent } = addParentSummaryColumns(store.db);
  const parentId = '11111111-1111-4111-8111-111111111111';
  const sideA = '22222222-2222-4222-8222-222222222222';
  const sideB = '33333333-3333-4333-8333-333333333333';
  const workspaceDir = path.join(store.home, 'side-project');
  const expectedProject = projectIdentity(workspaceDir);
  const workspaceUris = JSON.stringify([pathToFileURL(workspaceDir).href]);
  const rawSummary = encodeParentRawSummary('Main Task', {
    [sideA]: '  Side   Question A  ',
    [sideB]: 'Side Question B - Debug'
  });

  putSummary.run(parentId, 'Main Task', 'Main preview', workspaceUris, '2026-10-10T10:00:00Z', '', '', 'CASCADE_RUN_STATUS_IDLE', 0, '2026-10-10T10:00:00Z', rawSummary);
  putParent.run(sideA, parentId);
  putParent.run(sideB, parentId);

  const context = { home: store.home, deps: store.deps, resolveProjects: true, projectIdentity };
  const resolved = resolveSessionMetadata(new Set([sideA, sideB]), context);

  assert.equal(resolved.get(sideA)?.title, 'Side Question A');
  assert.equal(resolved.get(sideA)?.catalogTitle, 'Side Question A');
  assert.equal(resolved.get(sideA)?.parentSessionId, undefined);
  assert.equal(resolved.get(sideA)?.projectId, expectedProject.projectId);
  assert.equal(resolved.get(sideA)?.projectLabel, 'side-project');
  assert.equal(resolved.get(sideA)?.catalogTitleSource, store.dbPath);

  assert.equal(resolved.get(sideB)?.title, 'Side Question B - Debug');
  assert.equal(resolved.get(sideB)?.catalogTitle, 'Side Question B - Debug');
  assert.equal(resolved.get(sideB)?.parentSessionId, undefined);
  assert.equal(resolved.get(sideB)?.projectId, expectedProject.projectId);
  assert.equal(resolved.get(sideB)?.projectLabel, 'side-project');
  assert.equal(resolved.get(sideB)?.catalogTitleSource, store.dbPath);

  // Renaming a side question updates the parent's raw_summary blob; reusing the cache must pick it up.
  const renamedRawSummary = encodeParentRawSummary('Main Task', {
    [sideA]: 'Renamed Side Question A',
    [sideB]: 'Side Question B - Debug'
  });
  store.db.prepare('UPDATE conversation_summaries SET raw_summary = ? WHERE conversation_id = ?').run(renamedRawSummary, parentId);
  const updated = resolveSessionMetadata(new Set([sideA, sideB]), context);
  assert.equal(updated.get(sideA)?.title, 'Renamed Side Question A');
  assert.equal(updated.get(sideB)?.title, 'Side Question B - Debug');
});

test('Antigravity side question does not inherit parent IDLE state and still reads its own conversation DB', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const { putSummary, putParent } = addParentSummaryColumns(store.db);
  const parentId = '44444444-4444-4444-8444-444444444444';
  const side = uncataloguedConversation(store, '55555555-5555-4555-8555-555555555555');
  const now = Date.now();
  const recent = new Date(now - 5_000).toISOString();
  const rawSummary = encodeParentRawSummary('Main Task', { [side.id]: 'Active Side Question' });

  // Keep the parent IDLE with a recent prompt while the side question's own DB
  // moves from an in-progress planner step (15, 2) to a completed planner response (15, 3).
  putSummary.run(parentId, 'Main Task', '', null, recent, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, recent, rawSummary);
  putParent.run(side.id, parentId);

  side.step.run(0, 14, 3);
  side.step.run(1, 15, 2);

  const periods = sideQuestionPeriods(side.key, side.id, recent);
  const deps = { ...store.deps, now, antigravityConversationTurnCache: new Map() };
  const unfinished = resolveSessionMetadata(new Set([side.id]), { home: store.home, deps, now, periods });
  assert.equal(unfinished.get(side.id)?.title, 'Active Side Question');
  assert.equal(unfinished.get(side.id)?.parentSessionId, undefined);
  assert.equal(unfinished.get(side.id)?.turnEnded, null, 'unfinished side question must not inherit parent IDLE');
  assert.equal(unfinished.get(side.id)?.lastUsedAt, undefined, 'side question must not inherit parent last_user_input_time');

  side.step.run(1, 15, 3);
  const finished = resolveSessionMetadata(new Set([side.id]), { home: store.home, deps, now, periods });
  assert.equal(finished.get(side.id)?.title, 'Active Side Question');
  assert.equal(finished.get(side.id)?.turnEnded, true, 'completed side question ends via its own conversation DB');
});

test('Antigravity side question edge cases and legacy schemas fail gracefully', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const { putSummary, putParent } = addParentSummaryColumns(store.db);
  const parentNoEntry = '66666666-6666-4666-8666-666666666666';
  const parentNullRaw = '77777777-7777-4777-8777-777777777777';
  const parentMalformed = '88888888-8888-4888-8888-888888888888';
  const deletedParent = '99999999-9999-4999-8999-999999999999';
  const sideNoEntry = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sideNullRaw = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const sideMalformed = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const sideOrphan = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const sideSelf = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const workspaceDir = path.join(store.home, 'edge-project');
  const workspaceUris = JSON.stringify([pathToFileURL(workspaceDir).href]);

  // Empty side_question_titles map, NULL raw_summary, truncated top-level bytes,
  // valid annotation followed by a truncated annotation, valid entry followed by
  // a truncated entry, and valid repeated #15 annotations.
  const parentBadSecondAnnotation = '12121212-1212-4212-8212-121212121212';
  const parentBadEntry = '34343434-3434-4434-8434-343434343434';
  const parentRepeated = '56565656-5656-4656-8656-565656565656';
  const sideBadSecondAnnotation = '13131313-1313-4313-8313-131313131313';
  const sideBadEntry = '35353535-3535-4535-8535-353535353535';
  const sideRepeatA = '57575757-5757-4757-8757-575757575757';
  const sideRepeatB = '58585858-5858-4858-8858-585858585858';

  const badSecondRaw = Buffer.concat([
    encodeParentRawSummary('Parent Bad Second', { [sideBadSecondAnnotation]: 'Valid First Title' }),
    Buffer.from([0x7a, 0x01, 0x80])
  ]);
  const badEntryRaw = encodeFieldBytes(15, Buffer.concat([
    encodeFieldBytes(18, Buffer.concat([
      encodeFieldBytes(1, sideBadEntry),
      encodeFieldBytes(2, 'Valid First Entry')
    ])),
    encodeFieldBytes(18, Buffer.from([0x0a, 0x05]))
  ]));
  const repeatedRaw = Buffer.concat([
    encodeFieldBytes(15, encodeFieldBytes(18, Buffer.concat([
      encodeFieldBytes(1, sideRepeatA),
      encodeFieldBytes(2, 'Repeated A')
    ]))),
    encodeFieldBytes(15, encodeFieldBytes(18, Buffer.concat([
      encodeFieldBytes(1, sideRepeatB),
      encodeFieldBytes(2, 'Repeated B')
    ])))
  ]);

  putSummary.run(parentNoEntry, 'Parent No Entry', '', workspaceUris, null, '', '', null, 0, null, encodeParentRawSummary('Parent No Entry', {}));
  putSummary.run(parentNullRaw, 'Parent Null Raw', '', workspaceUris, null, '', '', null, 0, null, null);
  putSummary.run(parentMalformed, 'Parent Malformed', '', workspaceUris, null, '', '', null, 0, null, Buffer.from([0x7a, 0xff, 0xff]));
  putSummary.run(parentBadSecondAnnotation, 'Parent Bad Second', '', workspaceUris, null, '', '', null, 0, null, badSecondRaw);
  putSummary.run(parentBadEntry, 'Parent Bad Entry', '', workspaceUris, null, '', '', null, 0, null, badEntryRaw);
  putSummary.run(parentRepeated, 'Parent Repeated', '', workspaceUris, null, '', '', null, 0, null, repeatedRaw);

  putParent.run(sideNoEntry, parentNoEntry);
  putParent.run(sideNullRaw, parentNullRaw);
  putParent.run(sideMalformed, parentMalformed);
  putParent.run(sideBadSecondAnnotation, parentBadSecondAnnotation);
  putParent.run(sideBadEntry, parentBadEntry);
  putParent.run(sideRepeatA, parentRepeated);
  putParent.run(sideRepeatB, parentRepeated);
  // Deleted parent row (orphan) and self-parent cycle.
  putParent.run(sideOrphan, deletedParent);
  putParent.run(sideSelf, sideSelf);

  const resolved = resolveSessionMetadata(
    new Set([
      sideNoEntry,
      sideNullRaw,
      sideMalformed,
      sideBadSecondAnnotation,
      sideBadEntry,
      sideRepeatA,
      sideRepeatB,
      sideOrphan,
      sideSelf
    ]),
    { home: store.home, deps: store.deps, resolveProjects: true, projectIdentity }
  );

  for (const id of [sideNoEntry, sideNullRaw, sideMalformed, sideBadSecondAnnotation, sideBadEntry]) {
    assert.equal(resolved.get(id)?.parentSessionId, undefined);
    assert.equal(resolved.get(id)?.projectLabel, 'edge-project');
    assert.equal(resolved.get(id)?.catalogTitle, null);
    assert.equal(resolved.get(id)?.title, undefined);
  }
  assert.equal(resolved.get(sideRepeatA)?.title, 'Repeated A');
  assert.equal(resolved.get(sideRepeatB)?.title, 'Repeated B');
  assert.equal(resolved.has(sideOrphan), false, 'orphan side question without parent summary is a miss');
  assert.equal(resolved.has(sideSelf), false, 'self-parent link is ignored');

  // Legacy store without raw_summary column but with conversation_parents table.
  const noRawStore = summaryStore(t);
  noRawStore.db.exec('CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID');
  noRawStore.put.run(parentNoEntry, 'Legacy Parent', '', workspaceUris, null);
  noRawStore.db.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(sideNoEntry, parentNoEntry);
  const noRawResolved = resolveSessionMetadata(new Set([sideNoEntry]), {
    home: noRawStore.home, deps: noRawStore.deps, resolveProjects: true, projectIdentity
  });
  assert.equal(noRawResolved.get(sideNoEntry)?.parentSessionId, undefined);
  assert.equal(noRawResolved.get(sideNoEntry)?.projectLabel, 'edge-project');
  assert.equal(noRawResolved.get(sideNoEntry)?.catalogTitle, null);

  // Legacy store without conversation_parents table still resolves main rows and ignores missing side rows.
  const noParentsStore = summaryStore(t);
  noParentsStore.put.run(parentNoEntry, 'Oldest Parent', '', workspaceUris, null);
  const noParentsResolved = resolveSessionMetadata(new Set([parentNoEntry, sideNoEntry]), {
    home: noParentsStore.home, deps: noParentsStore.deps, resolveProjects: true, projectIdentity
  });
  assert.equal(noParentsResolved.get(parentNoEntry)?.title, 'Oldest Parent');
  assert.equal(noParentsResolved.has(sideNoEntry), false);
});

function createIdeSummaryStore(store) {
  const ideDir = path.join(store.home, '.gemini', 'antigravity-ide');
  fs.mkdirSync(ideDir, { recursive: true });
  const idePath = path.join(ideDir, 'conversation_summaries.db');
  const ideDb = new sqlite.DatabaseSync(idePath);
  store.handles.push(ideDb);
  ideDb.exec('PRAGMA journal_mode = WAL');
  ideDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT,
    workspace_uris TEXT, last_modified_time TEXT
  )`);
  return addParentSummaryColumns(ideDb);
}

test('Antigravity multi-store side question aligns direct catalog turn precedence with winning row', { skip: !sqlite }, (t) => {
  const now = Date.now();
  const recent = new Date(now - 5_000).toISOString();

  // Case A: a stale unvalidated direct row in store A (priority 4) loses to a
  // validated synthesized side-question row in store B (priority 6). Because
  // store B wins, readUncataloguedTurns() must still inspect conversations/<id>.db.
  const staleStore = summaryStore(t);
  const sideA = uncataloguedConversation(staleStore, '71717171-7171-4717-8717-717171717171');
  sideA.step.run(0, 14, 3);
  sideA.step.run(1, 15, 3);
  const ideA = createIdeSummaryStore(staleStore);
  const parentA = '70707070-7070-4707-8707-707070707070';
  ideA.putSummary.run(parentA, 'Main A', '', null, recent, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, recent, encodeParentRawSummary('Main A', { [sideA.id]: 'Fresh Side Title' }));
  ideA.putParent.run(sideA.id, parentA);

  staleStore.close();
  fs.rmSync(staleStore.dbPath, { force: true });
  fs.rmSync(`${staleStore.dbPath}-wal`, { force: true });
  fs.rmSync(`${staleStore.dbPath}-shm`, { force: true });
  staleStore.deps.antigravityTitleCache.set(staleStore.dbPath, {
    stamp: 'old',
    summaries: new Map([[sideA.id, { title: 'Stale Direct Title', preview: '', workspace_uris: null }]]),
    validatedIds: new Set(),
    misses: new Set()
  });

  const resolvedA = resolveSessionMetadata(new Set([sideA.id]), {
    home: staleStore.home,
    deps: { ...staleStore.deps, now, antigravityConversationTurnCache: new Map() },
    now,
    periods: sideQuestionPeriods(sideA.key, sideA.id, recent)
  });
  assert.equal(resolvedA.get(sideA.id)?.title, 'Fresh Side Title');
  assert.equal(resolvedA.get(sideA.id)?.turnEnded, true, 'winning synthesized row reads turn completion from its own conversation DB');

  // Case B: a validated untitled direct row in store A (priority 2) supplies
  // turnEnded = false, while a validated synthesized row in store B (priority 6)
  // wins the title. The fallback conversation-DB read must not overwrite store A's turn.
  const directTurnStore = summaryStore(t);
  const { putSummary: putDirectA } = addParentSummaryColumns(directTurnStore.db);
  const sideB = uncataloguedConversation(directTurnStore, '81818181-8181-4818-8818-818181818181');
  sideB.step.run(0, 14, 3);
  sideB.step.run(1, 15, 3);
  putDirectA.run(sideB.id, '', '', null, recent, '', '', 'CASCADE_RUN_STATUS_RUNNING', 1, recent, null);
  const ideB = createIdeSummaryStore(directTurnStore);
  const parentB = '80808080-8080-4808-8808-808080808080';
  ideB.putSummary.run(parentB, 'Main B', '', null, recent, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, recent, encodeParentRawSummary('Main B', { [sideB.id]: 'Winning Side Title' }));
  ideB.putParent.run(sideB.id, parentB);

  const resolvedB = resolveSessionMetadata(new Set([sideB.id]), {
    home: directTurnStore.home,
    deps: { ...directTurnStore.deps, now, antigravityConversationTurnCache: new Map() },
    now,
    periods: sideQuestionPeriods(sideB.key, sideB.id, recent)
  });
  assert.equal(resolvedB.get(sideB.id)?.title, 'Winning Side Title');
  assert.equal(resolvedB.get(sideB.id)?.turnEnded, false, 'validated direct turn must not be overwritten by fallback conversation DB');
});

test('Antigravity marks a deleted catalog conversation as ended when its conversation DB is also gone', { skip: !sqlite }, async (t) => {
  const store = summaryStore(t);
  const { putSummary } = addParentSummaryColumns(store.db);
  const id = '91919191-9191-4919-8919-919191919191';
  const key = `antigravity:${id}`;
  const now = new Date(2026, 11, 30, 12, 0);
  const recent = new Date(now.getTime() - 30_000).toISOString();

  // Start with a recently finished conversation backed by conversation_summaries.db.
  putSummary.run(id, 'Short lived chat', '', null, recent, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, recent, null);
  let captured;
  const options = {
    clients: 'antigravity', homeDir: store.home, now, projectsEnabled: false,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false,
    wslScanEnabled: false, osInfo: {}, allTimeSince: '2024-01-01',
    deviceId: 'fixture-device', agentVersion: 'fixture', commandTimeoutMs: 1000,
    sessionMetadataDeps: store.deps, runAntigravitySync: async () => {},
    runTokscale: async () => ({ entries: [{ client: 'antigravity', sessionId: id, input: 10, output: 5, lastUsedAt: recent }] }),
    onAnchorComputed: (value) => { captured = value; }
  };

  const initial = await collectUsageOnce(options);
  assert.equal(initial.today.sessions[key].turnEnded, true);
  assert.equal(sessionActivityState(initial.today.sessions[key], now), 'ended');

  // Delete the conversation from conversation_summaries.db (and no conversations/<id>.db exists).
  store.db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(id);
  const anchor = {
    dateKey: localTodayKey(now),
    today: initial.today,
    month: initial.month,
    allTime: initial.allTime,
    todayPartitions: captured.todayPartitions
  };

  // Both immediate watch tick and subsequent full scan must keep the deleted
  // session ended rather than falling back to the 10-minute running window.
  const tick1 = await collectUsageOnce({
    ...options,
    now: new Date(now.getTime() + 5_000),
    todayOnlyAnchor: anchor,
    targetClients: ['antigravity']
  });
  assert.equal(tick1.today.sessions[key].turnEnded, true);
  assert.equal(sessionActivityState(tick1.today.sessions[key], new Date(now.getTime() + 5_000)), 'ended');

  const tick2 = await collectUsageOnce({
    ...options,
    now: new Date(now.getTime() + 10_000),
    sessionMetadataDeps: { ...store.deps, antigravityTitleCache: new Map() }
  });
  // Cold cache with no retained metadata treats an uncatalogued session conservatively
  // (custom scan roots), while a session with retained metadata remains ended.
  assert.equal(tick2.today.sessions[key].turnEnded, undefined);

  const retainedMetadata = new Map([[key, { catalogTitle: null, catalogTitleSource: store.dbPath }]]);
  const resolvedRetained = resolveSessionMetadata(new Set([id]), {
    home: store.home,
    deps: { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
    metadata: retainedMetadata,
    now: now.getTime() + 15_000,
    periods: sideQuestionPeriods(key, id, recent)
  });
  assert.equal(resolvedRetained.get(id)?.turnEnded, true);
  assert.equal(resolvedRetained.get(id)?.nativeCatalogBacked, true);

  // Rechecking the deleted session with the returned metadata (without catalogTitleSource)
  // must preserve native provenance and keep it ended.
  const recheck = resolveSessionMetadata(new Set([id]), {
    home: store.home,
    deps: { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
    metadata: new Map([[key, resolvedRetained.get(id)]]),
    now: now.getTime() + 20_000,
    periods: sideQuestionPeriods(key, id, recent)
  });
  assert.equal(recheck.get(id)?.turnEnded, true);
});

test('Antigravity does not mark a catalog-removed conversation as ended while a local conversation DB still exists', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const now = Date.now();
  const recent = new Date(now - 30_000).toISOString();
  const id = '92929292-9292-4929-8929-929292929292';
  const key = `antigravity:${id}`;
  const convDir = path.join(store.home, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  // Write an unreadable conversation DB so readConversationTurnEnded returns null
  // (simulating a busy/unreadable local DB file that still exists on disk).
  fs.writeFileSync(path.join(convDir, `${id}.db`), 'not-a-sqlite-db');

  const resolved = resolveSessionMetadata(new Set([id]), {
    home: store.home,
    deps: { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
    metadata: new Map([[key, { catalogTitle: 'Previous title', catalogTitleSource: store.dbPath }]]),
    now,
    periods: sideQuestionPeriods(key, id, recent)
  });
  assert.equal(resolved.get(id)?.catalogTitle, null);
  assert.equal(resolved.get(id)?.turnEnded, undefined, 'present-but-unreadable DB must not be treated as deleted');
});

test('Antigravity checks ANTIGRAVITY_HOME and ANTIGRAVITY_DATA_DIR conversation copies before marking deleted', { skip: !sqlite }, (t) => {
  for (const envVar of ['ANTIGRAVITY_HOME', 'ANTIGRAVITY_DATA_DIR']) {
    const store = summaryStore(t);
    const customRoot = path.join(store.home, `explicit-${envVar.toLowerCase()}`);
    const convDir = path.join(customRoot, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const now = Date.now();
    const recent = new Date(now - 30_000).toISOString();
    const id = '93939393-9393-4939-8939-939393939393';
    const key = `antigravity:${id}`;
    fs.writeFileSync(path.join(convDir, `${id}.db`), 'not-a-sqlite-db');

    const resolved = resolveSessionMetadata(new Set([id]), {
      home: store.home,
      deps: { ...store.deps, env: { [envVar]: customRoot }, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
      metadata: new Map([[key, { catalogTitle: 'Previous title', catalogTitleSource: store.dbPath }]]),
      now,
      periods: sideQuestionPeriods(key, id, recent)
    });
    assert.equal(resolved.get(id)?.turnEnded, undefined, `${envVar} conversation copy must block deletion`);
  }
});

test('Antigravity preserves activity fallback when custom scan paths or path-lookup errors prevent ruling out a conversation DB', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const now = Date.now();
  const recent = new Date(now - 30_000).toISOString();
  const id = '94949494-9494-4949-8949-949494949494';
  const key = `antigravity:${id}`;
  const customDir = path.join(store.home, 'custom-antigravity-root');
  fs.mkdirSync(customDir, { recursive: true });

  // Custom Antigravity scan root configured: preserve activity fallback.
  const withCustom = resolveSessionMetadata(new Set([id]), {
    home: store.home,
    deps: {
      ...store.deps,
      customScanPaths: { antigravity: [customDir] },
      antigravityTitleCache: new Map(),
      antigravityConversationTurnCache: new Map()
    },
    metadata: new Map([[key, { catalogTitle: 'Previous title', catalogTitleSource: store.dbPath }]]),
    now,
    periods: sideQuestionPeriods(key, id, recent)
  });
  assert.equal(withCustom.get(id)?.turnEnded, undefined, 'configured custom Antigravity scan roots must preserve activity fallback');

  // Inherited TOKSCALE_EXTRA_DIRS Antigravity entry: preserve activity fallback.
  for (const extraDirs of [
    `antigravity:${customDir}`,
    `claude:${customDir}, antigravity-cli:${customDir}`,
    `antigravity-extension:${customDir}`
  ]) {
    const withInherited = resolveSessionMetadata(new Set([id]), {
      home: store.home,
      deps: {
        ...store.deps,
        env: { TOKSCALE_EXTRA_DIRS: extraDirs },
        antigravityTitleCache: new Map(),
        antigravityConversationTurnCache: new Map()
      },
      metadata: new Map([[key, { catalogTitle: 'Previous title', catalogTitleSource: store.dbPath }]]),
      now,
      periods: sideQuestionPeriods(key, id, recent)
    });
    assert.equal(withInherited.get(id)?.turnEnded, undefined, `inherited ${extraDirs} must preserve activity fallback`);
  }

  // Unrelated or malformed TOKSCALE_EXTRA_DIRS entries do not block deletion inference.
  const withUnrelatedExtraDirs = resolveSessionMetadata(new Set([id]), {
    home: store.home,
    deps: {
      ...store.deps,
      env: { TOKSCALE_EXTRA_DIRS: `claude:${customDir},antigravity-cli: ,antigravity` },
      antigravityTitleCache: new Map(),
      antigravityConversationTurnCache: new Map()
    },
    metadata: new Map([[key, { catalogTitle: 'Previous title', catalogTitleSource: store.dbPath }]]),
    now,
    periods: sideQuestionPeriods(key, id, recent)
  });
  assert.equal(withUnrelatedExtraDirs.get(id)?.turnEnded, true, 'unrelated or blank TOKSCALE_EXTRA_DIRS entries must not block deletion');

  // Permission / transient path lookup error (EACCES): do not mistake lookup failure for absence.
  const convDir = path.join(store.home, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const originalRealpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', (target, ...args) => {
    if (String(target).includes(id)) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return originalRealpath(target, ...args);
  });
  const withEacces = resolveSessionMetadata(new Set([id]), {
    home: store.home,
    deps: { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
    metadata: new Map([[key, { catalogTitle: 'Previous title', catalogTitleSource: store.dbPath }]]),
    now,
    periods: sideQuestionPeriods(key, id, recent)
  });
  assert.equal(withEacces.get(id)?.turnEnded, undefined, 'EACCES during DB lookup must not mark conversation as deleted');
});

test('Antigravity requires native catalog provenance and confirmed T3 revocation before marking deleted', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const now = Date.now();
  const recent = new Date(now - 30_000).toISOString();
  const t3OnlyId = '95959595-9595-4959-8959-959595959595';
  const t3OnlyKey = `antigravity:${t3OnlyId}`;
  const t3Dir = path.join(store.home, '.t3', 'userdata');
  fs.mkdirSync(t3Dir, { recursive: true });
  const t3File = path.join(t3Dir, 'statev2.sqlite');
  const t3Db = new sqlite.DatabaseSync(t3File);
  store.handles.push(t3Db);
  t3Db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, root_node_id TEXT, kind TEXT, provider_thread_id TEXT);
  `);

  // Case 1: T3-only session (no native catalog provenance) after T3 ownership is removed.
  const t3OnlyResolved = resolveSessionMetadata(new Set([t3OnlyId]), {
    home: store.home,
    deps: { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
    metadata: new Map([[t3OnlyKey, { catalogTitle: 'T3 only title', catalogTitleSource: { t3: t3File } }]]),
    now,
    periods: sideQuestionPeriods(t3OnlyKey, t3OnlyId, recent)
  });
  assert.equal(t3OnlyResolved.get(t3OnlyId)?.turnEnded, undefined, 'T3-only session without native catalog provenance must not be marked deleted');

  // Case 2: Native-catalog-backed session with a previous T3 owner when T3 lookup fails with SQLITE_BUSY.
  const nativeWithT3Id = '96969696-9696-4969-8969-969696969696';
  const nativeWithT3Key = `antigravity:${nativeWithT3Id}`;
  const busySqlite = {
    DatabaseSync: class {
      constructor(filePath, opts) {
        if (path.resolve(filePath) === path.resolve(t3File)) {
          throw Object.assign(new Error('database is locked'), { errcode: 5 });
        }
        return new sqlite.DatabaseSync(filePath, opts);
      }
    }
  };
  const busyResolved = resolveSessionMetadata(new Set([nativeWithT3Id]), {
    home: store.home,
    deps: {
      ...store.deps,
      sqlite: busySqlite,
      antigravityTitleCache: new Map(),
      antigravityConversationTurnCache: new Map()
    },
    metadata: new Map([[nativeWithT3Key, {
      catalogTitle: 'Retained T3 title',
      catalogTitleSource: { native: store.dbPath, t3: t3File },
      nativeCatalogBacked: true
    }]]),
    now,
    periods: sideQuestionPeriods(nativeWithT3Key, nativeWithT3Id, recent)
  });
  assert.equal(busyResolved.get(nativeWithT3Id)?.title, 'Retained T3 title');
  assert.equal(busyResolved.get(nativeWithT3Id)?.turnEnded, undefined, 'SQLITE_BUSY on T3 store must not treat T3 ownership as revoked');

  // Once T3 lookup succeeds and confirms revocation, the deleted native conversation is marked ended.
  const revokedResolved = resolveSessionMetadata(new Set([nativeWithT3Id]), {
    home: store.home,
    deps: { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
    metadata: new Map([[nativeWithT3Key, {
      catalogTitle: 'Retained T3 title',
      catalogTitleSource: { native: store.dbPath, t3: t3File },
      nativeCatalogBacked: true
    }]]),
    now,
    periods: sideQuestionPeriods(nativeWithT3Key, nativeWithT3Id, recent)
  });
  assert.equal(revokedResolved.get(nativeWithT3Id)?.turnEnded, true);
});

test('Antigravity skips deletion inference on ACP discovery errors and revokes inferred completion when a DB reappears', { skip: !sqlite }, (t) => {
  const store = summaryStore(t);
  const now = Date.now();
  const recent = new Date(now - 30_000).toISOString();

  // Case 1: ACP root lookup throws EACCES during discovery -> do not infer deletion.
  const acpId = '97979797-9797-4979-8979-979797979797';
  const acpKey = `antigravity:${acpId}`;
  const acpConvDir = path.join(store.home, '.gemini', 'antigravity-acp', 'conversations');
  fs.mkdirSync(acpConvDir, { recursive: true });
  const originalStatSync = fs.statSync;
  t.mock.method(fs, 'statSync', (target, ...args) => {
    if (path.resolve(String(target)) === path.resolve(acpConvDir)) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return originalStatSync(target, ...args);
  });
  const withAcpEacces = resolveSessionMetadata(new Set([acpId]), {
    home: store.home,
    deps: { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map() },
    metadata: new Map([[acpKey, { catalogTitle: 'ACP session', catalogTitleSource: store.dbPath }]]),
    now,
    periods: sideQuestionPeriods(acpKey, acpId, recent)
  });
  assert.equal(withAcpEacces.get(acpId)?.turnEnded, undefined, 'EACCES during ACP discovery must not mark conversation as deleted');
  t.mock.restoreAll();

  // Case 2: Reused session gets inferred turnEnded: true, then an unreadable DB reappears -> revoked to running.
  const id = '98989898-9898-4989-8989-989898989898';
  const key = `antigravity:${id}`;
  const session = { client: 'antigravity', sessionId: id, lastUsedAt: recent, totalTokens: 100 };
  const periods = { today: { sessions: { [key]: session } } };
  const metadataCache = new Map([[key, { catalogTitle: 'Gone session', catalogTitleSource: store.dbPath }]]);
  const deps = { ...store.deps, antigravityTitleCache: new Map(), antigravityConversationTurnCache: new Map(), metadataCache, now };
  applySessionMetadata(periods, store.home, deps);
  assert.equal(session.turnEnded, true);
  assert.equal(metadataCache.get(key)?.turnEndedInferred, true);
  assert.equal(sessionActivityState(session, now), 'ended');

  const convDir = path.join(store.home, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(convDir, `${id}.db`), 'not a sqlite db');
  applySessionMetadata(periods, store.home, { ...deps, antigravityConversationTurnCache: new Map() });
  assert.equal(session.turnEnded, undefined, 'reappearing unreadable DB must revoke inferred completion');
  assert.equal(metadataCache.get(key)?.turnEndedInferred, undefined);
  assert.equal(sessionActivityState(session, now), 'running');
});
