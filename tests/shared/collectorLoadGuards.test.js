'use strict';

// Guards against the runaway-collection loop from issue #15: watching our own
// sync-cache dirs re-triggered ticks forever, and each tick spawned concurrent
// tokscale scans plus an unconditional antigravity sync.

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { emptyPeriod } = require('../../src/shared/usage');
const {
  clampTimerDelayMs, SYNC_MIN_INTERVAL_MS, SYNC_SOURCE_EVENT_MIN_INTERVAL_MS
} = require('../../src/shared/selfSyncThrottle');

const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { withoutWindowedScan } = require('../helpers/tokscaleWithoutWindows');

const collectorPath = require.resolve('../../src/shared/collector');

installSourceEnvGuard(test);
installInProcessWatchHost(test);

function freshCollector() {
  delete require.cache[collectorPath];
  const collector = require(collectorPath);
  return {
    ...collector,
    // These tests count usage/self-sync spawns. Catalog scheduling is covered
    // separately, and must not consume their synthetic source-event clocks.
    // Persistence tests opt in so background writes cannot race fixture cleanup.
    startCollector: options => collector.startCollector({
      anchorPersistenceEnabled: false,
      ...options, pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} }
    })
  };
}

// realpath the base: a real os.homedir() is already canonical, but os.tmpdir()
// is an 8.3 short path on the Windows CI runner. Without this the fixture home
// differs from the canonical root the collector watches, so the synthetic event
// paths below would stop mapping back to their client on Windows only.
function withTmpHome(prepare) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'token-monitor-home-'));
  for (const dir of prepare) fs.mkdirSync(path.join(tmp, dir), { recursive: true });
  return tmp;
}

function recordingSpawn(calls) {
  return withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    });
    return child;
  });
}

function wslBundleWith(client, tokens) {
  const period = () => {
    const value = emptyPeriod();
    value.totalTokens = tokens;
    value.clients = { [client]: tokens };
    return value;
  };
  return { today: period(), month: period(), allTime: period() };
}

test('watchPathsForClients excludes the tokscale cache dirs our own syncs write', () => {
  const tmp = withTmpHome([
    path.join('.claude', 'projects'),
    path.join('.config', 'tokscale', 'cursor-cache'),
    path.join('.config', 'tokscale', 'antigravity-cache')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('claude,cursor,antigravity');
    assert.ok(dirs.includes(path.join(tmp, '.claude', 'projects')));
    assert.equal(dirs.filter((dir) => dir.includes(path.join('.config', 'tokscale'))).length, 0);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients watches both MiMo roots tokscale scans', () => {
  // Tokscale unions the XDG data dir with orca's hook-sandbox copy, and
  // that copy can hold sessions the XDG one is missing. Watching only XDG would
  // leave an orca-driven install without the seconds-level refresh.
  const orcaRoot = path.join('Library', 'Application Support', 'orca', 'mimocode-hooks', 'shared', 'data');
  const tmp = withTmpHome([path.join('.local', 'share', 'mimocode'), orcaRoot]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('mimo');
    assert.ok(dirs.includes(path.join(tmp, '.local', 'share', 'mimocode')));
    assert.ok(dirs.includes(path.join(tmp, orcaRoot)));
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Command Code watches its transcript tree and prunes non-transcript events', () => {
  const workspace = path.join('.commandcode', 'projects', 'workspace');
  const tmp = withTmpHome([workspace]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchPathsForClients, watchIgnoreMatcher } = freshCollector();
    const projects = path.join(tmp, '.commandcode', 'projects');
    const workspaceDir = path.join(tmp, workspace);
    const transcript = path.join(workspaceDir, 'session.jsonl');
    const checkpoint = path.join(workspaceDir, 'session.checkpoints.jsonl');
    const metadata = path.join(workspaceDir, 'metadata.json');
    fs.writeFileSync(transcript, '');
    fs.writeFileSync(checkpoint, '');
    fs.writeFileSync(metadata, '');

    assert.deepEqual(watchPathsForClients('commandcode'), [projects]);
    const ignored = watchIgnoreMatcher('commandcode');
    assert.equal(ignored(projects), false);
    assert.equal(ignored(workspaceDir), false);
    assert.equal(ignored(transcript), false);
    assert.equal(ignored(checkpoint), true);
    assert.equal(ignored(metadata), true);
    assert.equal(ignored(path.join(workspaceDir, 'removed.jsonl')), false);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher keeps every direct Tokscale MiMo database variant but prunes logs', () => {
  const orcaRoot = path.join('Library', 'Application Support', 'orca', 'mimocode-hooks', 'shared', 'data');
  const tmp = withTmpHome([path.join('.local', 'share', 'mimocode'), orcaRoot]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('mimo');
    const roots = [
      path.join(tmp, '.local', 'share', 'mimocode'),
      path.join(tmp, orcaRoot)
    ];
    const dbFamily = [
      'mimocode.db',
      'mimocode.db-wal',
      'mimocode-nightly.db',
      'mimocode-nightly.db-wal'
    ];
    for (const root of roots) {
      assert.equal(ignored(root), false);
      for (const name of dbFamily) assert.equal(ignored(path.join(root, name)), false);
      assert.equal(ignored(path.join(root, 'mimocode.db-shm')), true);
      assert.equal(ignored(path.join(root, 'mimocode-nightly.db-shm')), true);
      assert.equal(ignored(path.join(root, 'log')), true);
      assert.equal(ignored(path.join(root, 'log', 'mimocode-nightly.db')), true);
      assert.equal(ignored(path.join(root, 'other.txt')), true);
    }
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher bounds OpenClaw to its per-agent usage sources', () => {
  const root = path.join('.openclaw', 'agents');
  const tmp = withTmpHome([
    path.join(root, 'main', 'sessions'),
    path.join(root, 'main', 'session-sqlite-import-archive'),
    path.join(root, 'main', 'agent', 'codex-home', 'sessions', '2026', '09', '07'),
    path.join(root, 'main', 'agent', 'codex-home', 'archived_sessions'),
    path.join(root, 'main', 'agent', 'cli-auth', 'codex', 'default', 'sessions', '2026', '08', '30'),
    path.join(root, 'main', 'agent', 'cli-auth', 'codex', 'default', 'archived_sessions'),
    path.join(root, 'main', 'agent', 'cli-auth', 'other', 'default', 'sessions'),
    path.join(root, 'main', 'workspace', 'node_modules', 'package', 'cache'),
    path.join(root, 'main', 'logs')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher, watchPathsForClients } = freshCollector();
    const agents = path.join(tmp, root);
    const ignored = watchIgnoreMatcher('openclaw');

    assert.deepEqual(watchPathsForClients('openclaw'), [agents]);
    assert.equal(typeof ignored, 'function');

    const kept = [
      agents,
      path.join(agents, 'main'),
      path.join(agents, 'main', 'sessions'),
      path.join(agents, 'main', 'sessions', 'session.jsonl'),
      path.join(agents, 'main', 'sessions', 'session.jsonl.deleted.123'),
      path.join(agents, 'main', 'session-sqlite-import-archive'),
      path.join(agents, 'main', 'session-sqlite-import-archive', 'archive-tier.session.jsonl.imported-123'),
      path.join(agents, 'main', 'agent'),
      path.join(agents, 'main', 'agent', 'openclaw-agent.sqlite'),
      path.join(agents, 'main', 'agent', 'openclaw-agent.sqlite-wal'),
      path.join(agents, 'main', 'agent', 'codex-home'),
      path.join(agents, 'main', 'agent', 'codex-home', 'sessions'),
      path.join(agents, 'main', 'agent', 'codex-home', 'sessions', '2026', '09', '07', 'rollout.jsonl'),
      path.join(agents, 'main', 'agent', 'codex-home', 'archived_sessions'),
      path.join(agents, 'main', 'agent', 'codex-home', 'archived_sessions', 'rollout.jsonl'),
      // Legacy per-profile CLI homes hold Codex rollouts OpenClaw owns too. The
      // `codex` and `<profile>` levels are kept so a login added after startup
      // still reports.
      path.join(agents, 'main', 'agent', 'cli-auth'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'codex'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'codex', 'default'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'codex', 'default', 'sessions'),
      path.join(
        agents, 'main', 'agent', 'cli-auth', 'codex', 'default',
        'sessions', '2026', '08', '30', 'rollout.jsonl'
      ),
      path.join(agents, 'main', 'agent', 'cli-auth', 'codex', 'default', 'archived_sessions'),
      path.join(
        agents, 'main', 'agent', 'cli-auth', 'codex', 'default',
        'archived_sessions', 'rollout.jsonl'
      )
    ];
    for (const target of kept) assert.equal(ignored(target), false, target);

    const pruned = [
      path.join(agents, 'main', 'workspace'),
      path.join(agents, 'main', 'workspace', 'node_modules'),
      path.join(agents, 'main', 'workspace', 'node_modules', 'package', 'cache'),
      path.join(agents, 'main', 'logs'),
      path.join(agents, 'main', 'logs', 'runtime.log'),
      path.join(agents, 'main', 'agent', 'runtime'),
      path.join(agents, 'main', 'agent', 'runtime', 'session.jsonl'),
      path.join(agents, 'main', 'agent', 'openclaw-agent.sqlite-shm'),
      path.join(agents, 'main', 'agent', 'incognito-openclaw-agent.sqlite'),
      path.join(agents, 'main', 'agent', 'codex-home', 'history.jsonl'),
      path.join(agents, 'main', 'agent', 'codex-home', 'tmp'),
      path.join(agents, 'main', 'agent', 'codex-home', 'tmp', 'rollout.jsonl'),
      // `cli-auth/<other>` is an authentication profile, not a Codex home, and
      // `history.jsonl` beside the session dirs is not a rollout.
      path.join(agents, 'main', 'agent', 'cli-auth', 'other'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'other', 'default'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'other', 'default', 'sessions'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'codex', 'default', 'history.jsonl'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'codex', 'default', 'tmp'),
      path.join(agents, 'main', 'agent', 'cli-auth', 'codex', 'default', 'tmp', 'rollout.jsonl')
    ];
    for (const target of pruned) assert.equal(ignored(target), true, target);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher bounds OpenCode to its database family and legacy message source', () => {
  const root = path.join('.local', 'share', 'opencode');
  const tmp = withTmpHome([
    root,
    path.join(root, 'storage', 'message'),
    path.join(root, 'storage', 'message', 'session-1'),
    path.join(root, 'storage', 'session_diff'),
    path.join(root, 'log'),
    path.join(root, 'snapshot')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher, watchPathsForClients } = freshCollector();
    const ignored = watchIgnoreMatcher('opencode');
    const dataRoot = path.join(tmp, root);
    assert.deepEqual(watchPathsForClients('opencode'), [dataRoot]);
    assert.equal(typeof ignored, 'function');

    const kept = [
      dataRoot,
      path.join(dataRoot, 'opencode.db'),
      path.join(dataRoot, 'opencode.db-wal'),
      path.join(dataRoot, 'opencode-stable.db'),
      path.join(dataRoot, 'opencode-nightly.db-wal'),
      path.join(dataRoot, 'storage'),
      path.join(dataRoot, 'storage', 'message'),
      path.join(dataRoot, 'storage', 'message', 'session-1'),
      path.join(dataRoot, 'storage', 'message', 'session-1', 'msg.json'),
      path.join(dataRoot, 'storage', 'message', 'legacy.json')
    ];
    for (const target of kept) assert.equal(ignored(target), false, target);

    const pruned = [
      path.join(dataRoot, 'account.json'),
      path.join(dataRoot, 'other.db'),
      path.join(dataRoot, 'opencode.db-shm'),
      path.join(dataRoot, 'opencode.db-journal'),
      path.join(dataRoot, 'log'),
      path.join(dataRoot, 'log', 'runtime.log'),
      path.join(dataRoot, 'snapshot'),
      path.join(dataRoot, 'storage', 'session_diff'),
      path.join(dataRoot, 'storage', 'message', 'session-1', 'nested'),
      path.join(dataRoot, 'storage', 'message', 'session-1', 'nested', 'msg.json'),
      path.join(dataRoot, 'storage', 'message', 'session-1', 'not-json.txt')
    ];
    for (const target of pruned) assert.equal(ignored(target), true, target);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher bounds Kiro CLI, Zed, and CodeBuddy extension roots', () => {
  const codebuddyLogs = process.platform === 'win32'
    ? path.join('AppData', 'Local', 'CodeBuddyExtension', 'Logs')
    : process.platform === 'darwin'
      ? path.join('Library', 'Application Support', 'CodeBuddyExtension', 'Logs')
      : path.join('.local', 'share', 'CodeBuddyExtension', 'Logs');
  const tmp = withTmpHome([
    path.join('.local', 'share', 'kiro-cli'),
    path.join('.local', 'share', 'zed', 'threads'),
    codebuddyLogs
  ]);
  const originalHomedir = os.homedir;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  os.homedir = () => tmp;
  try {
    if (process.platform === 'win32') {
      process.env.LOCALAPPDATA = path.join(tmp, 'AppData', 'Local');
    }
    const { watchIgnoreMatcher, watchPathsForClients } = freshCollector();
    const ignored = watchIgnoreMatcher('kiro,zed,codebuddy');
    const kiroRoot = path.join(tmp, '.local', 'share', 'kiro-cli');
    const zedRoot = path.join(tmp, '.local', 'share', 'zed', 'threads');
    const codebuddyRoot = path.join(tmp, codebuddyLogs);
    assert.ok(watchPathsForClients('kiro,zed,codebuddy').includes(kiroRoot));
    assert.ok(watchPathsForClients('kiro,zed,codebuddy').includes(zedRoot));
    assert.ok(watchPathsForClients('kiro,zed,codebuddy').includes(codebuddyRoot));

    assert.equal(ignored(kiroRoot), false);
    assert.equal(ignored(path.join(kiroRoot, 'data.sqlite3')), false);
    assert.equal(ignored(path.join(kiroRoot, 'data.sqlite3-wal')), false);
    assert.equal(ignored(path.join(kiroRoot, 'data.sqlite3-shm')), true);
    assert.equal(ignored(path.join(kiroRoot, 'logs')), true);
    assert.equal(ignored(path.join(kiroRoot, 'logs', 'runtime.log')), true);

    assert.equal(ignored(zedRoot), false);
    assert.equal(ignored(path.join(zedRoot, 'threads.db')), false);
    assert.equal(ignored(path.join(zedRoot, 'threads.db-wal')), false);
    assert.equal(ignored(path.join(zedRoot, 'threads.db-shm')), true);
    assert.equal(ignored(path.join(zedRoot, 'cache')), true);

    assert.equal(ignored(codebuddyRoot), false);
    assert.equal(ignored(path.join(codebuddyRoot, 'CodeBuddyIDE')), false);
    assert.equal(ignored(path.join(codebuddyRoot, 'CodeBuddyIDE', 'session.log')), false);
    assert.equal(ignored(path.join(codebuddyRoot, 'VSCode', 'extension.log')), false);
    assert.equal(ignored(path.join(codebuddyRoot, 'Other', 'runtime.log')), true);
  } finally {
    os.homedir = originalHomedir;
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients watches Antigravity source and CLI data but not the sync cache', () => {
  // The IDE source roots are read by `antigravity sync`, while the CLI writes
  // parse-local SQLite that we do not touch. Both are safe watch inputs; the
  // normalized cache remains excluded to avoid the issue #15 loop.
  const tmp = withTmpHome([
    path.join('.gemini', 'antigravity', 'brain'),
    path.join('.gemini', 'antigravity-ide', 'conversations'),
    path.join('.gemini', 'antigravity-cli', 'conversations'),
    path.join('.config', 'tokscale', 'antigravity-cache')
  ]);
  const originalHomedir = os.homedir;
  const previousGeminiHome = process.env.GEMINI_CLI_HOME;
  os.homedir = () => tmp;
  try {
    delete process.env.GEMINI_CLI_HOME;
    const { watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('antigravity');
    assert.ok(dirs.includes(path.join(tmp, '.gemini', 'antigravity')));
    assert.ok(dirs.includes(path.join(tmp, '.gemini', 'antigravity-ide')));
    assert.ok(dirs.includes(path.join(tmp, '.gemini', 'antigravity-cli', 'conversations')));
    assert.equal(dirs.filter((dir) => dir.includes(path.join('.config', 'tokscale'))).length, 0);
  } finally {
    os.homedir = originalHomedir;
    if (previousGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = previousGeminiHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher bounds Antigravity roots to source and metadata inputs', () => {
  // Top-level names here are the real ones an Antigravity IDE home carries, so
  // the pruned side of the assertion keeps meaning something: builtin/ alone
  // churns more than brain/ does.
  const root = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([
    path.join(root, 'brain'),
    path.join(root, 'conversations'),
    path.join(root, 'annotations'),
    path.join(root, 'agyhub_summaries_proto.pb'),
    path.join(root, 'builtin'),
    path.join(root, 'crashes'),
    path.join('.config', 'tokscale', 'antigravity-cache')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('antigravity');
    assert.equal(ignored(path.join(tmp, root)), false);
    assert.equal(ignored(path.join(tmp, root, 'brain')), false);
    assert.equal(ignored(path.join(tmp, root, 'conversations', 'session-a.db-wal')), false);
    assert.equal(ignored(path.join(tmp, root, 'annotations', 'session-a.pbtxt')), false);
    assert.equal(ignored(path.join(tmp, root, 'agyhub_summaries_proto.pb')), true);
    assert.equal(ignored(path.join(tmp, root, 'conversation_summaries.db')), false);
    assert.equal(ignored(path.join(tmp, root, 'conversation_summaries.db-wal')), false);
    assert.equal(ignored(path.join(tmp, root, 'conversation_summaries.db-shm')), true);
    assert.equal(ignored(path.join(tmp, root, 'builtin', 'keep.txt')), true);
    assert.equal(ignored(path.join(tmp, root, 'crashes', 'crash_1.log')), true);
    assert.equal(ignored(path.join(tmp, root, 'antigravity_state.pbtxt')), true);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity summary overrides watch and attribute only their exact database files', () => {
  const tmp = withTmpHome(['catalog', path.join('.gemini', 'antigravity-cli', 'conversations')]);
  const originalHome = os.homedir;
  os.homedir = () => tmp;
  try {
    process.env.ANTIGRAVITY_HOME = path.join(tmp, 'catalog');
    process.env.ANTIGRAVITY_DATA_DIR = tmp;
    const { watchPathsForClients, watchAttributionRootsForClients, watchIgnoreMatcher, clientsForWatchPath } = freshCollector();
    const roots = { antigravity: watchPathsForClients('antigravity') };
    const attributed = watchAttributionRootsForClients('antigravity', roots);
    const ignored = watchIgnoreMatcher('antigravity');
    for (const dir of [tmp, path.join(tmp, 'catalog'), path.join(tmp, '.gemini', 'antigravity-cli')]) {
      assert.ok(roots.antigravity.includes(dir), 'the parent is watched before the DB exists');
      for (const suffix of ['', '-wal']) {
        const file = path.join(dir, `conversation_summaries.db${suffix}`);
        assert.equal(ignored(file), false);
        assert.deepEqual(clientsForWatchPath(file, attributed), ['antigravity']);
      }
      assert.equal(ignored(path.join(dir, 'conversation_summaries.db-shm')), true);
      assert.deepEqual(clientsForWatchPath(path.join(dir, 'unrelated.json'), attributed), []);
    }
    assert.equal(ignored(path.join(tmp, 'catalog', 'runtime', 'nested.db')), true);
    const cliWrite = path.join(tmp, '.gemini', 'antigravity-cli', 'conversations', 'session.db-wal');
    assert.equal(ignored(cliWrite), false, 'the CLI transcript root retains its recursive policy');
    assert.deepEqual(clientsForWatchPath(cliWrite, attributed), ['antigravity']);
    assert.equal(watchPathsForClients('claude').includes(path.join(tmp, 'catalog')), false);
  } finally {
    os.homedir = originalHome;
    delete require.cache[collectorPath];
    const temp = fs.realpathSync.native(os.tmpdir());
    assert.ok(path.resolve(tmp).startsWith(path.resolve(temp) + path.sep));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity summary watches follow homeDir without replacing the process home', () => {
  const roots = [path.join('.gemini', 'antigravity'), path.join('.gemini', 'antigravity-cli')];
  const homeDir = withTmpHome(roots);
  try {
    const { watchPathsForClients, watchAttributionRootsForClients, watchIgnoreMatcher, clientsForWatchPath } = freshCollector();
    const options = { homeDir, env: {} };
    const watched = { antigravity: watchPathsForClients('antigravity', options) };
    const attributed = watchAttributionRootsForClients('antigravity', watched, options);
    const ignored = watchIgnoreMatcher('antigravity', options);
    for (const root of roots) {
      const dir = path.join(homeDir, root);
      assert.ok(watched.antigravity.includes(dir));
      for (const suffix of ['', '-wal']) {
        const file = path.join(dir, `conversation_summaries.db${suffix}`);
        assert.equal(ignored(file), false);
        assert.deepEqual(clientsForWatchPath(file, attributed), ['antigravity']);
      }
      assert.equal(ignored(path.join(dir, 'conversation_summaries.db-shm')), true);
      assert.equal(ignored(path.join(dir, 'unrelated.json')), true);
      assert.deepEqual(clientsForWatchPath(path.join(dir, 'unrelated.json'), attributed),
        root === path.join('.gemini', 'antigravity') ? ['antigravity'] : []);
    }
  } finally {
    delete require.cache[collectorPath];
    const temp = fs.realpathSync.native(os.tmpdir());
    assert.ok(path.resolve(homeDir).startsWith(path.resolve(temp) + path.sep));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

for (const source of ['native', 'override', 'configured-home', 'injected-env', 'metadata-env', 'env-precedence', 'cli-home']) {
  test(`Antigravity ${source} summary WAL events refresh titles without rescanning usage`, async (t) => {
    // Keep both 11-second advances on one local day, even at midnight.
    t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 9, 11, 12, 0).getTime() });
    let sqlite;
    try { sqlite = require('node:sqlite'); } catch (_) { t.skip('node:sqlite unavailable'); return; }
    const sourceRoot = path.join('.gemini', 'antigravity');
    const tmp = withTmpHome([sourceRoot, 'catalog', path.join('.config', 'tokscale', 'antigravity-cache')]);
    const originalHome = os.homedir;
    const chokidar = require('../../src/shared/fileWatcher');
    const originalWatch = chokidar.watch;
    let handle;
    let db;
    t.after(async () => {
      handle?.stop();
      await handle?.whenIdle();
      db?.close();
      os.homedir = originalHome;
      chokidar.watch = originalWatch;
      delete require.cache[collectorPath];
      const temp = fs.realpathSync.native(os.tmpdir());
      assert.ok(path.resolve(tmp).startsWith(path.resolve(temp) + path.sep));
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    if (source !== 'configured-home') os.homedir = () => tmp;
    const cliHome = path.join(tmp, 'relocated-gemini');
    if (source === 'cli-home') {
      process.env.GEMINI_CLI_HOME = cliHome;
      fs.mkdirSync(path.join(cliHome, 'antigravity-cli', 'conversations'), { recursive: true });
    }
    const dir = ['override', 'injected-env', 'metadata-env', 'env-precedence'].includes(source) ? path.join(tmp, 'catalog')
      : source === 'cli-home' ? path.join(cliHome, 'antigravity-cli') : path.join(tmp, sourceRoot);
    const depsDir = source === 'env-precedence' ? path.join(tmp, 'deps-catalog') : dir;
    if (source === 'env-precedence') fs.mkdirSync(depsDir);
    if (source === 'override') process.env.ANTIGRAVITY_HOME = dir;
    const dbPath = path.join(dir, 'conversation_summaries.db');
    db = new sqlite.DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT)');
    db.exec('CREATE TABLE maintenance (heartbeat INTEGER); INSERT INTO maintenance VALUES (0)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('title-session', 'Old title', '', null);
    let watchHandler;
    let ignored;
    chokidar.watch = (dirs, options) => {
      assert.ok(dirs.includes(dir), 'the summary parent is passed to the watch host');
      if (source === 'env-precedence') assert.equal(dirs.includes(depsDir), false, 'top-level env takes precedence over metadata deps');
      ignored = options.ignored;
      const watcher = {
        on(event, callback) { if (event === 'all') watchHandler = callback; return watcher; },
        close() {}
      };
      return watcher;
    };
    const calls = [];
    let syncs = 0;
    let output = 30;
    const updates = [];
    const { startCollector } = freshCollector();
    handle = startCollector({
      clients: 'antigravity', allTimeSince: '2024-01-01', commandTimeoutMs: 1000,
      homeDir: source === 'configured-home' ? tmp : undefined,
      env: source === 'injected-env' || source === 'env-precedence' ? { ANTIGRAVITY_HOME: dir } : undefined,
      deviceId: 'fixture-device', agentVersion: 'fixture', intervalMs: 60 * 60 * 1000,
      watchEnabled: true, watchUsePolling: false, watchTriggersCollection: true, watchDebounceMs: 10,
      historyEnabled: false, dailyHistoryArchiveEnabled: false, anchorPersistenceEnabled: false,
      codexLocalUsageEnabled: false, wslScanEnabled: false,
      sessionMetadataDeps: {
        sqlite, antigravityTitleCache: new Map(),
        ...(['metadata-env', 'env-precedence'].includes(source) ? { env: { ANTIGRAVITY_HOME: depsDir } } : {})
      }, runAntigravitySync: async () => { syncs += 1; },
      runTokscale: async (input) => {
        calls.push(input);
        return { entries: [{ client: 'antigravity', sessionId: 'title-session', model: 'fixture-model', input: 100, output, cost: 0.5 }] };
      },
      onUpdate: (summary) => updates.push(summary)
    });
    await waitForCondition(() => updates.length === 1);
    assert.equal(updates[0].today.sessions['antigravity:title-session'].title, 'Old title');
    assert.equal(calls.length, 3);
    const initialSyncs = syncs;
    const debounce = () => new Promise(resolve => setTimeout(resolve, handle.getDiagnostics().watchDebounceMs + 30));
    t.mock.timers.tick(11000);
    if (source === 'cli-home') {
      const wal = path.join(dir, 'conversations', 'title-session.db-wal');
      assert.equal(ignored(wal), false, 'conversation WALs stay watched for usage writes');
      fs.writeFileSync(wal, '');
      watchHandler('add', wal);
      fs.unlinkSync(wal);
      watchHandler('unlink', wal);
    }
    db.exec('UPDATE maintenance SET heartbeat = heartbeat + 1');
    watchHandler('change', `${dbPath}-wal`);
    await debounce();
    await handle.whenIdle();
    assert.equal(calls.length, 3, 'background catalog writes never rescan usage');
    assert.equal(updates.length, 1, 'identical catalog metadata does not republish usage');

    db.prepare('UPDATE conversation_summaries SET title = ?').run('Renamed title');
    assert.equal(ignored(`${dbPath}-wal`), false);
    watchHandler('change', `${dbPath}-wal`);
    await waitForCondition(() => updates.length === 2);
    assert.equal(calls.length, 3, 'a catalog rename reuses the last scan');
    assert.equal(syncs, initialSyncs, 'a pure summary rename never earns a source self-sync');
    assert.equal(ignored(path.join(dir, 'runtime.json')), true, 'the watch host receives the same environment as discovery');
    for (const name of ['today', 'month', 'allTime']) {
      assert.equal(updates[1][name].sessions['antigravity:title-session'].title, 'Renamed title');
      assert.equal(updates[1][name].totalTokens, updates[0][name].totalTokens);
      assert.equal(updates[1][name].costUsd, updates[0][name].costUsd);
    }
    assert.equal(ignored(`${dbPath}-shm`), true);
    await handle.whenIdle();
    watchHandler('change', `${dbPath}-shm`);
    await debounce();
    assert.equal(calls.length, 3, 'reader-created SHM writes never schedule another scan');
    if (source === 'native' || source === 'configured-home') {
      const summaryProto = path.join(dir, 'agyhub_summaries_proto.pb');
      assert.equal(ignored(summaryProto), true, 'summary proto mirrors stay unwatched');
      watchHandler('change', summaryProto);
      await debounce();
      assert.equal(calls.length, 3, 'summary proto writes never schedule a scan');
      assert.equal(syncs, initialSyncs, 'summary proto writes never request RPC self-sync');
      t.mock.timers.tick(11000);
      const usageFile = path.join(dir, 'conversations', 'title-session.pb');
      assert.equal(ignored(usageFile), false);
      output = 50;
      watchHandler('change', usageFile);
      db.prepare('UPDATE conversation_summaries SET title = ?').run('Title after usage');
      watchHandler('change', `${dbPath}-wal`);
      await waitForCondition(() => updates.length === 3);
      assert.equal(calls.length, 4, 'a conversation event still scans if a catalog write follows it');
      assert.deepEqual(calls[3].flags, ['--today']);
      assert.equal(calls[3].clients, 'antigravity');
      assert.equal(updates[2].today.totalTokens, updates[0].today.totalTokens + 20);
      assert.equal(updates[2].today.sessions['antigravity:title-session'].title, 'Title after usage');
      assert.equal(syncs, initialSyncs + 1, 'genuine conversation writes retain source self-sync');
    }
  });
}

test('watchIgnoreMatcher watches brain session dirs but never recurses into them', () => {
  // A new session shows up as a new brain/<id> directory, so brain/ itself has
  // to stay watched. Its contents are plans, uploads and screenshots — hundreds
  // of directories per home for a handful of writes a week — and each one costs
  // an inotify descriptor on Linux, which is what pushes the watcher into the
  // sticky polling fallback where the whole tree then gets stat'd every pass.
  const root = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([path.join(root, 'brain', 'session-a', '.system_generated')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('antigravity');
    assert.equal(ignored(path.join(tmp, root, 'brain')), false);
    assert.equal(ignored(path.join(tmp, root, 'brain', 'session-a')), false);
    assert.equal(ignored(path.join(tmp, root, 'brain', 'session-a', 'media__1.png')), true);
    assert.equal(ignored(path.join(tmp, root, 'brain', 'session-a', '.system_generated')), true);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity source events target its umbrella client without watching sync cache', async () => {
  const sourceRoot = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([
    path.join(sourceRoot, 'brain'),
    path.join('.config', 'tokscale', 'antigravity-cache')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  let watchedDirs = null;
  let ignored = null;
  chokidar.watch = (dirs, options) => {
    watchedDirs = dirs;
    ignored = options.ignored;
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    });
    return child;
  });

  // Pinned to a captured instant, not `originalNow() + offset`: the floor is
  // measured from the startup sync, so letting real time leak into the elapsed
  // would make "inside the floor" depend on how long the startup tick took —
  // flaky on a loaded CI host. waitForCondition runs off performance.now, so
  // freezing Date.now does not stall the polling.
  const originalNow = Date.now;
  const baseNow = originalNow();
  let clockOffsetMs = 0;
  Date.now = () => baseNow + clockOffsetMs;

  let handle = null;
  let syncCalls = 0;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      runAntigravitySync: async () => { syncCalls += 1; },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(syncCalls, 1, 'startup sync still runs while the IDE source exists');
    assert.ok(watchedDirs.includes(path.join(tmp, sourceRoot)));
    assert.equal(
      watchedDirs.some((dir) => dir.includes(path.join('.config', 'tokscale'))),
      false,
      'the sync output cache remains outside the watcher'
    );
    assert.equal(ignored(path.join(tmp, sourceRoot, 'brain', 'session-a')), false);
    assert.equal(ignored(path.join(tmp, sourceRoot, 'builtin', 'keep.txt')), true);
    assert.ok(watchHandler, 'watcher handler captured');

    // The floor is shorter than the idle cadence, not absent: `antigravity sync`
    // re-fetches over RPC and rewrites every known session artifact on every run,
    // and the per-turn source file is a SQLite WAL that churns for the whole
    // turn, so an unrationed sync would spawn one of those per quiet gap.
    assert.ok(SYNC_SOURCE_EVENT_MIN_INTERVAL_MS < 60 * 1000);
    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS - 300;
    watchHandler('change', path.join(tmp, sourceRoot, 'annotations', 'session-a.pbtxt'));
    await waitForCondition(() => updates.length === 2);
    assert.equal(syncCalls, 1, 'a source event inside the floor reuses the fresh cache');
    const targeted = calls[calls.length - 1];
    assert.equal(targeted[targeted.indexOf('--client') + 1], 'antigravity,antigravity-cli,antigravity-extension');
    assert.ok(targeted.includes('--today'));

    // The floor defers that sync, it does not drop it. No second event follows —
    // a turn that ends inside the floor must not sit on stale numbers until the
    // fallback interval, so the catch-up has to fire on its own.
    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS + 1000;
    await waitForCondition(() => syncCalls === 2);
    await waitForCondition(() => updates.length === 3);
    const caughtUp = calls[calls.length - 1];
    assert.equal(caughtUp[caughtUp.indexOf('--client') + 1], 'antigravity,antigravity-cli,antigravity-extension');
    assert.ok(caughtUp.includes('--today'), 'the catch-up rescans behind the sync it waited for');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    Date.now = originalNow;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a catch-up that comes due mid-tick keeps its targeted scan scope', async () => {
  // runTick's coalesce state carries the sync selections but not targetClients,
  // so folding the catch-up into an in-flight tick would silently widen it from
  // one client's --today partition to every tracked client's. Two clients here
  // precisely so a widened scan is distinguishable from a targeted one.
  const sourceRoot = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([path.join(sourceRoot, 'conversations')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let holdNextSpawn = null;
  let heldSpawns = 0;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    const hold = holdNextSpawn;
    holdNextSpawn = null;
    if (hold) heldSpawns += 1;
    Promise.resolve(hold).then(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    });
    return child;
  });

  const originalNow = Date.now;
  const baseNow = originalNow();
  let clockOffsetMs = 0;
  Date.now = () => baseNow + clockOffsetMs;

  let handle = null;
  let syncCalls = 0;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude,antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 5000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      runAntigravitySync: async () => { syncCalls += 1; },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(syncCalls, 1);

    // A source event inside the floor, so the sync is deferred rather than run.
    // The remaining floor becomes the catch-up's real timer delay, so it doubles
    // as the deadline the hold below has to outlive.
    const catchUpDelayMs = 400;
    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS - catchUpDelayMs;
    watchHandler('change', path.join(tmp, sourceRoot, 'conversations', 'session-a.db-wal'));
    const armedAt = performance.now();
    await waitForCondition(() => updates.length === 2);
    assert.equal(syncCalls, 1);

    // Hold a tokscale child open so the tick is provably still in flight when the
    // catch-up comes due. Both halves matter: the latch keeps the tick running so
    // the ordinary drain path is unreachable, and the hold outlives the armed
    // deadline by construction — mocking Date.now does not move a real
    // setTimeout, so releasing early would assert against a callback that had not
    // run yet and prove nothing about the re-arm.
    let releaseInFlight = null;
    holdNextSpawn = new Promise((resolve) => { releaseInFlight = resolve; });
    const inFlight = handle.tick('manual');
    await waitForCondition(() => heldSpawns === 1);
    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS + 1000;
    await waitForCondition(() => performance.now() - armedAt > catchUpDelayMs + 150, 4000);
    assert.equal(syncCalls, 1, 'the catch-up waits rather than folding into the in-flight tick');

    releaseInFlight();
    await inFlight;
    await waitForCondition(() => syncCalls === 2, 4000);
    const caughtUp = calls[calls.length - 1];
    const scanned = caughtUp[caughtUp.indexOf('--client') + 1];
    assert.equal(scanned, 'antigravity,antigravity-cli,antigravity-extension', 'the catch-up stays targeted');
    assert.equal(scanned.includes('claude'), false, 'and never widens to every tracked client');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    Date.now = originalNow;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a manual refresh satisfies a deferred source sync instead of adding one', async () => {
  // The user reaches for refresh precisely when the number looks stale, which is
  // when a source event is most likely to still be sitting inside the floor. The
  // forced sync re-reads the IDE from scratch, so the deferred catch-up would be
  // a second full `antigravity sync` for a change already picked up.
  const sourceRoot = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([path.join(sourceRoot, 'conversations'), path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  const originalNow = Date.now;
  const baseNow = originalNow();
  let clockOffsetMs = 0;
  Date.now = () => baseNow + clockOffsetMs;

  let handle = null;
  let syncCalls = 0;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      runAntigravitySync: async () => { syncCalls += 1; },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(syncCalls, 1);

    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS - 300;
    watchHandler('change', path.join(tmp, sourceRoot, 'conversations', 'session-a.db-wal'));
    await waitForCondition(() => updates.length === 2);
    assert.equal(syncCalls, 1, 'the source event is deferred, not run');

    await handle.tick('manual', { forceSelfSync: true });
    assert.equal(syncCalls, 2, 'the manual refresh syncs immediately');

    // Well past the floor: a still-pending catch-up would fire straight away.
    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS * 3;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(syncCalls, 2, 'the deferred sync was satisfied, not queued behind the manual one');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    Date.now = originalNow;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a failed forced sync hands the source event back instead of eating it', async (t) => {
  // maybeSyncAntigravity resolves on every outcome so a stuck sync cannot hold
  // the tick open, which means a timeout or non-zero exit is indistinguishable
  // from success unless it reports. It has to: the tick already consumed the
  // source event on its behalf, and swallowing the failure would put the refresh
  // back on the fallback interval — the latency this path exists to remove.
  const sourceRoot = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([path.join(sourceRoot, 'conversations')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  const originalNow = Date.now;
  const baseNow = originalNow();
  let clockOffsetMs = 0;
  Date.now = () => baseNow + clockOffsetMs;

  let handle = null;
  let syncCalls = 0;
  let failNextSync = false;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      runAntigravitySync: async () => {
        syncCalls += 1;
        if (failNextSync) throw new Error('language server went away');
      },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(syncCalls, 1);

    // A source event still inside the floor, so its sync is deferred.
    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS - 300;
    watchHandler('change', path.join(tmp, sourceRoot, 'conversations', 'session-a.db-wal'));
    await waitForCondition(() => updates.length === 2);
    assert.equal(syncCalls, 1);

    // The manual refresh claims that pending event, then fails. The restored
    // catch-up is armed a full floor out — the failed attempt still stamped the
    // rate limit, deliberately, so a wedged language server cannot be retried in
    // a loop — so the timer is mocked rather than waited on. waitForCondition
    // runs off setInterval and stays real.
    failNextSync = true;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await handle.tick('manual', { forceSelfSync: true });
    assert.equal(syncCalls, 2, 'the forced sync was attempted');

    // The change is still uncollected, so the catch-up has to come back for it —
    // on the idle cadence, because the attempt that consumed it failed.
    failNextSync = false;
    clockOffsetMs = SYNC_MIN_INTERVAL_MS * 2;
    t.mock.timers.tick(SYNC_MIN_INTERVAL_MS + 1000);
    t.mock.timers.reset();
    await waitForCondition(() => syncCalls === 3, 4000);
    const retried = calls[calls.length - 1];
    assert.equal(retried[retried.indexOf('--client') + 1], 'antigravity,antigravity-cli,antigravity-extension');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    Date.now = originalNow;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a source event that keeps failing backs off to the idle cadence', async (t) => {
  // Restoring a consumed event on failure is what stops a change being stranded,
  // but the restore must not re-enter the ten-second floor: a sync that keeps
  // failing would then drive its own next attempt for as long as the process
  // lives. The first retry is fast, and a failure drops the client back to the
  // idle cadence — which is exactly where it sat before any of this existed.
  const sourceRoot = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([path.join(sourceRoot, 'conversations')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);

  const originalNow = Date.now;
  const baseNow = originalNow();
  let clockOffsetMs = 0;
  Date.now = () => baseNow + clockOffsetMs;

  let handle = null;
  let syncCalls = 0;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      runAntigravitySync: async () => {
        syncCalls += 1;
        // The startup sync succeeds: the client has to be on the fast floor for
        // the source event below to be the thing that trips the backoff.
        if (syncCalls > 1) throw new Error('language server unreachable');
      },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(syncCalls, 1, 'the startup sync succeeded');

    // Mocked before the event, not after: the restore arms a real timer, and
    // enabling the mock afterwards would leave that timer outside its control —
    // the assertion would then pass because nothing could fire, proving nothing.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS + 1000;
    watchHandler('change', path.join(tmp, sourceRoot, 'conversations', 'session-a.db-wal'));
    t.mock.timers.tick(50);
    await waitForCondition(() => syncCalls === 2, 4000);

    // Nothing further happens: no new events, just time. Advancing past the
    // source floor must not produce another attempt — the restored event is
    // parked on the idle cadence, so only a far larger jump would reach it.
    clockOffsetMs += SYNC_SOURCE_EVENT_MIN_INTERVAL_MS + 1000;
    t.mock.timers.tick(SYNC_SOURCE_EVENT_MIN_INTERVAL_MS + 1000);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.reset();
    assert.equal(syncCalls, 2, 'a failing sync does not drive its own next attempt');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    Date.now = originalNow;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unrelated client event does not bypass a source-sync backoff', async () => {
  // scheduleTick drains the pending source set on *every* watcher event, so the
  // backoff cannot live in the catch-up timer alone: a client the user happens to
  // be working in would drain the failed one straight back out and retry it on
  // the fast floor — the same retry loop, driven by someone else's activity.
  const sourceRoot = path.join('.gemini', 'antigravity');
  const tmp = withTmpHome([
    path.join(sourceRoot, 'conversations'),
    path.join('.claude', 'projects')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  const originalNow = Date.now;
  const baseNow = originalNow();
  let clockOffsetMs = 0;
  Date.now = () => baseNow + clockOffsetMs;

  let handle = null;
  let syncCalls = 0;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude,antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      runAntigravitySync: async () => {
        syncCalls += 1;
        if (syncCalls > 1) throw new Error('language server unreachable');
      },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(syncCalls, 1, 'the startup sync succeeded');

    clockOffsetMs = SYNC_SOURCE_EVENT_MIN_INTERVAL_MS + 1000;
    watchHandler('change', path.join(tmp, sourceRoot, 'conversations', 'session-a.db-wal'));
    await waitForCondition(() => syncCalls === 2, 4000);

    // Far past the source floor, so only the backoff can hold it back now.
    clockOffsetMs += SYNC_SOURCE_EVENT_MIN_INTERVAL_MS * 4;
    const updatesBefore = updates.length;
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'a', 'session.jsonl'));
    await waitForCondition(() => updates.length > updatesBefore, 4000);
    assert.equal(syncCalls, 2, 'the unrelated event did not retry the backed-off sync');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    Date.now = originalNow;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a failed sync moves the client off the fast source floor', async () => {
  // The backoff is one decision, read by all three schedulers — the drain, the
  // catch-up arm and the sync itself. Pinning the decision rather than each
  // caller is what stops them disagreeing: an earlier version backed off only
  // the timer, and an unrelated client's watch event still drained the failed
  // client on the fast floor, consuming a pending event for a sync that would
  // then be refused.
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-floor-'));
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });

  try {
    const { collectUsageOnce, selfSyncThrottle } = freshCollector();
    const sourceSyncFloorMs = (kind) => selfSyncThrottle.sourceFloorMs(kind);
    const options = {
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'usage-only',
      historyEnabled: false,
      homeDir: home,
      runTokscale: async () => ({ entries: [] })
    };

    assert.equal(sourceSyncFloorMs('antigravity'), SYNC_SOURCE_EVENT_MIN_INTERVAL_MS);

    await collectUsageOnce({
      ...options,
      forceSelfSync: true,
      runAntigravitySync: async () => { throw new Error('language server unreachable'); }
    });
    assert.equal(sourceSyncFloorMs('antigravity'), SYNC_MIN_INTERVAL_MS, 'a failure backs the client off');

    await collectUsageOnce({
      ...options,
      forceSelfSync: true,
      runAntigravitySync: async () => {}
    });
    assert.equal(
      sourceSyncFloorMs('antigravity'),
      SYNC_SOURCE_EVENT_MIN_INTERVAL_MS,
      'and a working sync earns the fast floor back'
    );
  } finally {
    delete require.cache[collectorPath];
    fs.rmSync(home, { recursive: true, force: true });
  }
});

for (const failed of [false, true]) test(
  `overlapping forced Antigravity syncs share one ${failed ? 'failed' : 'successful'} attempt and its backoff`,
  async t => {
    const homeDir = withTmpHome([path.join('.gemini', 'antigravity')]);
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const { collectUsageOnce, selfSyncThrottle } = freshCollector();
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let attempts = 0;
    let scans = 0;
    let failures = 0;
    const options = {
      clients: 'antigravity', allTimeSince: '2024-01-01', deviceId: 'test',
      homeDir, historyEnabled: false, forceSelfSync: true,
      async runAntigravitySync() {
        attempts++;
        started.resolve();
        await finish.promise;
        if (failed) throw new Error('language server unavailable');
      },
      onSelfSyncFailed() { failures++; },
      async runTokscale() { scans++; return { entries: [] }; }
    };
    const first = collectUsageOnce(options);
    await started.promise;
    const second = collectUsageOnce(options);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(scans, 0, 'each scan waits for the checkpoint');
    finish.resolve();
    await Promise.all([first, second]);
    assert.equal(attempts, 1);
    assert.equal(failures, failed ? 2 : 0, 'each caller can restore its own pending source');
    assert.equal(selfSyncThrottle.sourceFloorMs('antigravity'),
      failed ? SYNC_MIN_INTERVAL_MS : SYNC_SOURCE_EVENT_MIN_INTERVAL_MS);
    await collectUsageOnce(options);
    assert.equal(attempts, 2, 'a new explicit refresh still bypasses the floor');
  }
);

test('a misbehaving sync child reports failure exactly once', async () => {
  // A child reports more than once: a SIGTERM'd timeout still emits close, and
  // error is normally followed by close. That was harmless while every path only
  // resolved a promise, but onFailure re-arms the catch-up — and a late duplicate
  // could land after a later catch-up already succeeded, putting the same source
  // event back into a set with nothing left to collect.
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-sync-once-'));
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  let emitAfterError = false;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    const isSync = args.includes('sync');
    setImmediate(() => {
      if (!isSync) {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
        child.emit('close', 0);
        return;
      }
      if (emitAfterError) child.emit('error', new Error('spawn failed'));
      child.emit('close', 1);
    });
    return child;
  });

  try {
    const { collectUsageOnce } = freshCollector();
    for (const withError of [false, true]) {
      emitAfterError = withError;
      const failures = [];
      await collectUsageOnce({
        clients: 'antigravity',
        allTimeSince: '2024-01-01',
        commandTimeoutMs: 1000,
        deviceId: 'usage-only',
        historyEnabled: false,
        homeDir: home,
        forceSelfSync: true,
        onSelfSyncFailed: (kind) => failures.push(kind)
      });
      assert.deepEqual(failures, ['antigravity'], withError ? 'error then close' : 'non-zero close');
    }
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an unusable watch debounce cannot turn the catch-up retry into a spin', () => {
  // setTimeout rewrites a non-finite or oversized delay to 1ms, so an env-set
  // TOKEN_MONITOR_WATCH_DEBOUNCE_MS of Infinity would make the mid-tick retry
  // fire hundreds of times per second for the length of the tick.
  assert.equal(clampTimerDelayMs(Infinity, 1000), 1000);
  assert.equal(clampTimerDelayMs(-Infinity, 1000), 1000);
  assert.equal(clampTimerDelayMs(NaN, 1000), 1000);
  assert.equal(clampTimerDelayMs(undefined, 1000), 1000);
  assert.equal(clampTimerDelayMs(0, 1000), 1000);
  assert.equal(clampTimerDelayMs(-5, 1000), 1000);
  assert.equal(clampTimerDelayMs(2 ** 32, 1000), 2 ** 31 - 1);
  assert.equal(clampTimerDelayMs(1500, 1000), 1500);
});

test('an Antigravity CLI event rescans without paying for an IDE sync', async () => {
  // Both roots share the umbrella client id, so the scan target is the same for
  // either. Only the IDE roots feed `antigravity sync`; the CLI writes
  // parse-local SQLite tokscale reads directly, so a CLI write has nothing to
  // re-sync and must not skip the idle cadence to spawn one.
  const sourceRoot = path.join('.gemini', 'antigravity');
  const cliRoot = path.join('.gemini', 'antigravity-cli');
  const tmp = withTmpHome([
    path.join(sourceRoot, 'conversations'),
    path.join(cliRoot, 'conversations')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  const previousGeminiHome = process.env.GEMINI_CLI_HOME;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;
  delete process.env.GEMINI_CLI_HOME;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  let syncCalls = 0;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: false,
      runAntigravitySync: async () => { syncCalls += 1; },
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(syncCalls, 1, 'startup sync still runs');

    watchHandler('change', path.join(tmp, cliRoot, 'conversations', 'state.db'));
    await waitForCondition(() => updates.length === 2);
    assert.equal(syncCalls, 1, 'a CLI-only event leaves the sync on its idle cadence');
    const targeted = calls[calls.length - 1];
    assert.equal(targeted[targeted.indexOf('--client') + 1], 'antigravity,antigravity-cli,antigravity-extension');
    assert.ok(targeted.includes('--today'));
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    if (previousGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = previousGeminiHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('selfSyncSourceRootsForClients covers the IDE roots and excludes the CLI dir', () => {
  const tmp = withTmpHome([
    path.join('.gemini', 'antigravity', 'brain'),
    path.join('.gemini', 'antigravity-ide', 'conversations'),
    path.join('.gemini', 'antigravity-cli', 'conversations'),
    path.join('.config', 'tokscale', 'antigravity-cache')
  ]);
  const originalHomedir = os.homedir;
  const previousGeminiHome = process.env.GEMINI_CLI_HOME;
  os.homedir = () => tmp;
  try {
    delete process.env.GEMINI_CLI_HOME;
    const { selfSyncSourceRootsForClients } = freshCollector();
    assert.deepEqual(selfSyncSourceRootsForClients('antigravity'), {
      antigravity: [
        path.join(tmp, '.gemini', 'antigravity'),
        path.join(tmp, '.gemini', 'antigravity-ide')
      ]
    });
    assert.deepEqual(selfSyncSourceRootsForClients('claude'), {});
  } finally {
    os.homedir = originalHomedir;
    if (previousGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = previousGeminiHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients watches only Proma data that is currently parsed', () => {
  const tmp = withTmpHome([
    path.join('.proma', 'agent-sessions'),
    path.join('.proma', 'conversations')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchPathsForClients } = freshCollector();
    assert.deepEqual(watchPathsForClients('proma'), [path.join(tmp, '.proma', 'agent-sessions')]);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Both caches follow TOKSCALE_CONFIG_DIR when it is configured.
test('clientDataDirPresence still detects cursor/antigravity via their cache dirs', () => {
  const tmp = withTmpHome([path.join('.config', 'tokscale', 'cursor-cache')]);
  const configDir = path.join(tmp, 'tokscale-config');
  fs.mkdirSync(path.join(configDir, 'antigravity-cache'), { recursive: true });
  fs.mkdirSync(path.join(configDir, 'cursor-cache'), { recursive: true });
  const originalHomedir = os.homedir;
  const previousConfigDir = process.env.TOKSCALE_CONFIG_DIR;
  // The Windows runner exports an absolute HOME, which tokscale's home_dir()
  // prefers over the profile — point it at the fixture too, or the Cursor probe
  // would look outside the temp home on that leg only.
  const previousHome = process.env.HOME;
  os.homedir = () => tmp;
  process.env.TOKSCALE_CONFIG_DIR = configDir;
  process.env.HOME = tmp;
  try {
    const { clientDataDirPresence } = freshCollector();
    const presence = clientDataDirPresence('cursor,antigravity');
    assert.equal(presence.cursor, true);
    assert.equal(presence.antigravity, true);
  } finally {
    os.homedir = originalHomedir;
    if (previousConfigDir === undefined) delete process.env.TOKSCALE_CONFIG_DIR;
    else process.env.TOKSCALE_CONFIG_DIR = previousConfigDir;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('clientDataDirPresence detects Antigravity native source roots', () => {
  const tmp = withTmpHome([path.join('.gemini', 'antigravity', 'brain')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientDataDirPresence } = freshCollector();
    assert.deepEqual(clientDataDirPresence('antigravity'), { antigravity: true });
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Kimi Work roots are shared by source checks and watcher attribution', () => {
  if (!['darwin', 'win32'].includes(process.platform)) return;
  const originalHomedir = os.homedir;
  const previousAppData = process.env.APPDATA;
  const tmp = withTmpHome([]);
  os.homedir = () => tmp;
  try {
    if (process.platform === 'win32') {
      process.env.APPDATA = path.join(tmp, 'host-appdata');
      const configPath = path.join(process.env.APPDATA, 'kimi-desktop', 'daimon-storage.json');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ shareDir: path.join(tmp, 'relocated-share') }));
    }
    const { clientSourceRoots, clientSourceChecks, clientsForWatchPath, kimiWorkSessionsRoots, watchPathsForClients } = freshCollector();
    const kimiWorkRoots = kimiWorkSessionsRoots(tmp, process.platform);
    for (const root of kimiWorkRoots) fs.mkdirSync(root, { recursive: true });
    const kimiRoots = clientSourceRoots('kimi').kimi;
    assert.deepEqual(kimiRoots.filter((root) => root.id === 'kimi-code-sessions').map((root) => root.dir), [
      path.join(tmp, '.kimi-code', 'sessions'),
      ...kimiWorkRoots
    ]);
    assert.equal(kimiRoots.at(-1).optional, true);
    for (const root of kimiWorkRoots) assert.ok(watchPathsForClients('kimi').includes(root));
    assert.deepEqual(clientsForWatchPath(path.join(kimiWorkRoots[0], 'wd_workspace', 'conv-1', 'agents', 'main', 'wire.jsonl'), { kimi: kimiWorkRoots }), ['kimi']);
    assert.deepEqual(clientSourceChecks('kimi').kimi, [{ id: 'kimi-sessions', exists: false }, { id: 'kimi-code-sessions', exists: true }]);
  } finally {
    os.homedir = originalHomedir;
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Kimi sessions gain project identity from sibling state.json', () => {
  const originalHomedir = os.homedir;
  const tmp = withTmpHome([]);
  os.homedir = () => tmp;
  const previousKimiCodeHome = process.env.KIMI_CODE_HOME;
  try {
    delete process.env.KIMI_CODE_HOME;
    const { applySessionTimestamps } = freshCollector();
    const { TITLE_MAX_CODE_POINTS } = require('../../src/shared/providers/kimi/sessionMetadata');
    const period = { sessions: {} };
    // Kimi Code CLI: ~/.kimi-code/sessions/<workspace>/<session_*>/state.json
    const cliSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_xyz');
    fs.mkdirSync(cliSess, { recursive: true });
    fs.writeFileSync(path.join(cliSess, 'state.json'), JSON.stringify({ workDir: path.join(tmp, 'CliProj') }));
    period.sessions['kimi:session_xyz'] = { client: 'kimi', sessionId: 'session_xyz', totalTokens: 200 };
    const fallbackSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_fallback');
    fs.mkdirSync(fallbackSess, { recursive: true });
    fs.writeFileSync(path.join(fallbackSess, 'state.json'), JSON.stringify({
      workDir: '   ',
      custom: { workspacePath: path.join(tmp, 'FallbackProj') },
      createdAt: { malformed: true },
      updatedAt: []
    }));
    period.sessions['kimi:session_fallback'] = { client: 'kimi', sessionId: 'session_fallback', totalTokens: 100 };
    const malformedSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_malformed');
    fs.mkdirSync(malformedSess, { recursive: true });
    fs.writeFileSync(path.join(malformedSess, 'state.json'), JSON.stringify({ workDir: { malformed: true } }));
    period.sessions['kimi:session_malformed'] = { client: 'kimi', sessionId: 'session_malformed', totalTokens: 100 };
    // Kimi Code (CLI and desktop alike) writes the current `version: 2`
    // document: `cwd` plus epoch-millisecond timestamps, with no `workDir`.
    const v2Sess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_v2');
    fs.mkdirSync(v2Sess, { recursive: true });
    fs.writeFileSync(path.join(v2Sess, 'state.json'), JSON.stringify({
      id: 'session_v2',
      version: 2,
      cwd: path.join(tmp, 'V2Proj'),
      createdAt: Date.parse('2000-01-01T07:20:51.201Z'),
      updatedAt: Date.parse('2000-01-01T07:21:09.024Z')
    }));
    period.sessions['kimi:session_v2'] = { client: 'kimi', sessionId: 'session_v2', totalTokens: 100 };
    // A document migrated from the legacy shape keeps both spellings until its
    // next write; the runtime prefers `cwd`, so this reader has to as well.
    const migratedSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_migrated');
    fs.mkdirSync(migratedSess, { recursive: true });
    fs.writeFileSync(path.join(migratedSess, 'state.json'), JSON.stringify({
      version: 2,
      workDir: path.join(tmp, 'LegacyWorkDir'),
      cwd: path.join(tmp, 'V2Cwd'),
      createdAt: '2000-01-01T00:00:00.000Z',
      updatedAt: '2000-01-01T01:00:00.000Z'
    }));
    period.sessions['kimi:session_migrated'] = { client: 'kimi', sessionId: 'session_migrated', totalTokens: 100 };
    // The runtime's own session name, in all three kinds. Only `generated` (its
    // `chat_title` summary) and `custom` (a user rename) are names; `replaceable`
    // holds whatever the caller called a prompt, so that one — and the
    // placeholder further down — must stay title-less.
    const titledSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_titled');
    fs.mkdirSync(titledSess, { recursive: true });
    fs.writeFileSync(path.join(titledSess, 'state.json'), JSON.stringify({
      version: 2,
      cwd: path.join(tmp, 'TitledProj'),
      title: '  explain the collector pipeline  ',
      titleKind: 'replaceable',
      createdAt: Date.parse('2000-01-01T02:00:00.000Z'),
      updatedAt: Date.parse('2000-01-01T02:00:00.000Z')
    }));
    period.sessions['kimi:session_titled'] = { client: 'kimi', sessionId: 'session_titled', totalTokens: 100 };
    const generatedSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_generated');
    fs.mkdirSync(generatedSess, { recursive: true });
    fs.writeFileSync(path.join(generatedSess, 'state.json'), JSON.stringify({
      version: 2,
      cwd: path.join(tmp, 'TitledProj'),
      title: '  Collector pipeline walkthrough  ',
      titleKind: 'generated',
      createdAt: Date.parse('2000-01-01T03:00:00.000Z'),
      updatedAt: Date.parse('2000-01-01T03:00:00.000Z')
    }));
    period.sessions['kimi:session_generated'] = { client: 'kimi', sessionId: 'session_generated', totalTokens: 100 };
    const customTitleSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_custom_title');
    fs.mkdirSync(customTitleSess, { recursive: true });
    fs.writeFileSync(path.join(customTitleSess, 'state.json'), JSON.stringify({
      workDir: path.join(tmp, 'CliProj'),
      title: 'renamed by hand',
      isCustomTitle: true,
      createdAt: '2000-01-01T04:00:00.000Z',
      updatedAt: '2000-01-01T04:00:00.000Z'
    }));
    period.sessions['kimi:session_custom_title'] = { client: 'kimi', sessionId: 'session_custom_title', totalTokens: 100 };
    // The v2 spelling of a user rename — the path a rename in the Kimi app takes
    // today, and the one that carries dirty text if the value was ever edited by
    // hand: the persistence layer stores it verbatim, so the reader owns the
    // display cleaning (collapse to one line, cap the length).
    const customV2Sess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_custom_v2');
    fs.mkdirSync(customV2Sess, { recursive: true });
    fs.writeFileSync(path.join(customV2Sess, 'state.json'), JSON.stringify({
      version: 2,
      cwd: path.join(tmp, 'TitledProj'),
      titleKind: 'custom',
      title: `  renamed\n\tby   hand ${'x'.repeat(200)}  `,
      createdAt: Date.parse('2000-01-01T04:30:00.000Z'),
      updatedAt: Date.parse('2000-01-01T04:30:00.000Z')
    }));
    period.sessions['kimi:session_custom_v2'] = { client: 'kimi', sessionId: 'session_custom_v2', totalTokens: 100 };
    const badTypeSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_title_type');
    fs.mkdirSync(badTypeSess, { recursive: true });
    fs.writeFileSync(path.join(badTypeSess, 'state.json'), JSON.stringify({
      version: 2,
      cwd: path.join(tmp, 'TitledProj'),
      titleKind: 'custom',
      title: { malformed: true },
      createdAt: Date.parse('2000-01-01T04:45:00.000Z'),
      updatedAt: Date.parse('2000-01-01T04:45:00.000Z')
    }));
    period.sessions['kimi:session_title_type'] = { client: 'kimi', sessionId: 'session_title_type', totalTokens: 100 };
    // `Number.MAX_VALUE` is finite and positive, so it passes the numeric guard
    // while landing outside the Date range; converting it must leave the field
    // unset rather than throw, or one corrupt document takes the pass down.
    const outOfRangeSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_out_of_range');
    fs.mkdirSync(outOfRangeSess, { recursive: true });
    fs.writeFileSync(path.join(outOfRangeSess, 'state.json'), JSON.stringify({
      version: 2,
      cwd: path.join(tmp, 'OutOfRangeProj'),
      createdAt: Number.MAX_VALUE,
      updatedAt: 1e16,
      title: 'still resolved',
      titleKind: 'generated'
    }));
    period.sessions['kimi:session_out_of_range'] = { client: 'kimi', sessionId: 'session_out_of_range', totalTokens: 100 };
    // The pre-prompt placeholder is what an unnamed session holds, and must not
    // become a row label even when it is marked custom-proof (it is not custom).
    const placeholderSess = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'session_placeholder');
    fs.mkdirSync(placeholderSess, { recursive: true });
    fs.writeFileSync(path.join(placeholderSess, 'state.json'), JSON.stringify({
      version: 2,
      cwd: path.join(tmp, 'TitledProj'),
      title: 'New Session',
      titleKind: 'replaceable',
      createdAt: Date.parse('2000-01-01T05:00:00.000Z'),
      updatedAt: Date.parse('2000-01-01T05:00:00.000Z')
    }));
    period.sessions['kimi:session_placeholder'] = { client: 'kimi', sessionId: 'session_placeholder', totalTokens: 100 };
    // Kimi Work: the envelope shape and the generator prompt are taken from a
    // live install (the timestamps are synthesised). A conversation's
    // `replaceable` title is the daimon kernel's prompt envelope, and the
    // `ctitle-*` sessions the runtime spawns to name it carry the title
    // generator's system prompt. Neither is a session name, so neither may
    // reach a row.
    const workConv = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'conv-envelope');
    fs.mkdirSync(workConv, { recursive: true });
    fs.writeFileSync(path.join(workConv, 'state.json'), JSON.stringify({
      workDir: path.join(tmp, 'WorkConvProj'),
      title: '<meta awareness="low" timestamp="2000-01-01 00:00" /> hi',
      isCustomTitle: false,
      createdAt: '2000-01-01T00:00:00.000Z',
      updatedAt: '2000-01-01T00:00:00.000Z'
    }));
    period.sessions['kimi:conv-envelope'] = { client: 'kimi', sessionId: 'conv-envelope', totalTokens: 100 };
    const workTitleJob = path.join(tmp, '.kimi-code', 'sessions', 'wd_cli_b', 'ctitle-generator');
    fs.mkdirSync(workTitleJob, { recursive: true });
    fs.writeFileSync(path.join(workTitleJob, 'state.json'), JSON.stringify({
      workDir: path.join(tmp, 'WorkConvProj'),
      title: 'Generate a concise title for the conversation below in the user\'s primary language.',
      isCustomTitle: false,
      createdAt: '2000-01-01T00:01:00.000Z',
      updatedAt: '2000-01-01T00:01:00.000Z'
    }));
    period.sessions['kimi:ctitle-generator'] = { client: 'kimi', sessionId: 'ctitle-generator', totalTokens: 100 };
    // Kimi Work: <desktop runtime>/sessions/<workspace>/<conv-*>/state.json,
    // only reachable on darwin because kimiWorkSessionsRoots follows process.platform.
    if (process.platform === 'darwin') {
      const workConv = path.join(tmp, 'Library', 'Application Support', 'kimi-desktop', 'daimon-share', 'daimon', 'runtime', 'kimi-code', 'home', 'sessions', 'wd_work_a', 'conv-abc');
      fs.mkdirSync(workConv, { recursive: true });
      fs.writeFileSync(path.join(workConv, 'state.json'), JSON.stringify({
        workDir: path.join(tmp, 'WorkProj'),
        custom: { workspacePath: path.join(tmp, 'WorkProj') },
        createdAt: '2026-08-18T00:00:00.000Z',
        updatedAt: '2026-08-18T01:00:00.000Z'
      }));
      period.sessions['kimi:conv-abc'] = { client: 'kimi', sessionId: 'conv-abc', totalTokens: 100 };
    }
    period.sessions['kimi:conv-missing'] = { client: 'kimi', sessionId: 'conv-missing', totalTokens: 50 };

    applySessionTimestamps({ today: period }, tmp, { resolveProjects: true });
    assert.equal(period.sessions['kimi:session_xyz'].projectLabel, 'CliProj');
    assert.ok(period.sessions['kimi:session_xyz'].projectId, 'CLI session_* session should resolve a projectId');
    assert.equal(period.sessions['kimi:session_fallback'].projectLabel, 'FallbackProj');
    assert.equal(period.sessions['kimi:session_fallback'].startedAt || '', '', 'malformed timestamps must stay unset');
    assert.equal(period.sessions['kimi:session_fallback'].lastUsedAt || '', '', 'malformed timestamps must stay unset');
    assert.equal(period.sessions['kimi:session_malformed'].projectId || '', '', 'non-string project metadata must stay unset');
    assert.equal(period.sessions['kimi:session_v2'].projectLabel, 'V2Proj');
    assert.ok(period.sessions['kimi:session_v2'].projectId, 'v2 session should resolve a projectId');
    assert.equal(period.sessions['kimi:session_v2'].startedAt, '2000-01-01T07:20:51.201Z', 'epoch-millisecond timestamps must be read');
    assert.equal(period.sessions['kimi:session_v2'].lastUsedAt, '2000-01-01T07:21:09.024Z', 'epoch-millisecond timestamps must be read');
    assert.equal(period.sessions['kimi:session_migrated'].projectLabel, 'V2Cwd', 'cwd must outrank the legacy workDir');
    assert.equal(period.sessions['kimi:session_migrated'].startedAt, '2000-01-01T00:00:00.000Z');
    assert.equal(period.sessions['kimi:session_generated'].title, 'Collector pipeline walkthrough', 'a generated name must be read and trimmed');
    assert.equal(period.sessions['kimi:session_custom_title'].title, 'renamed by hand', 'a v1 isCustomTitle rename must be read');
    const customV2Title = period.sessions['kimi:session_custom_v2'].title;
    assert.ok(customV2Title.startsWith('renamed by hand xxx'), `a v2 custom rename must be read and collapsed: ${customV2Title}`);
    assert.ok(!/\s\s|\n|\t/.test(customV2Title), 'a dirty title must be collapsed to one line');
    assert.equal(
      Array.from(customV2Title).length,
      TITLE_MAX_CODE_POINTS,
      'a title must be capped at the resolver family’s code-point limit'
    );
    assert.ok(customV2Title.endsWith('…'), 'a capped title must be marked as truncated');
    assert.equal(period.sessions['kimi:session_title_type'].title || '', '', 'a non-string title must stay unset');
    assert.equal(period.sessions['kimi:session_out_of_range'].startedAt || '', '', 'an out-of-range timestamp must stay unset');
    assert.equal(period.sessions['kimi:session_out_of_range'].lastUsedAt || '', '', 'an out-of-range timestamp must stay unset');
    assert.equal(period.sessions['kimi:session_out_of_range'].projectLabel, 'OutOfRangeProj', 'one bad timestamp must not abort the rest of the document');
    assert.equal(period.sessions['kimi:session_out_of_range'].title, 'still resolved', 'one bad timestamp must not abort the rest of the document');
    assert.equal(period.sessions['kimi:session_titled'].title || '', '', 'a replaceable prompt copy must stay unset');
    assert.equal(period.sessions['kimi:session_placeholder'].title || '', '', 'the "New Session" placeholder must stay unset');
    assert.equal(period.sessions['kimi:conv-envelope'].title || '', '', 'the Work prompt envelope must stay unset');
    assert.equal(period.sessions['kimi:ctitle-generator'].title || '', '', 'the title generator system prompt must stay unset');
    assert.equal(period.sessions['kimi:session_xyz'].title || '', '', 'sessions without a title must stay title-less');
    assert.equal(period.sessions['kimi:conv-missing'].projectId || '', '', 'sessions without state.json must stay project-less');
    if (process.platform === 'darwin') {
      assert.equal(period.sessions['kimi:conv-abc'].projectLabel, 'WorkProj');
      assert.ok(period.sessions['kimi:conv-abc'].projectId, 'Kimi Work conv-* session should resolve a projectId');
    }

    // Projects opt-out must strip identity, not just skip it (issue #182) — and
    // must keep the session name, which is not identity.
    const disabled = {
      sessions: {
        'kimi:session_xyz': { client: 'kimi', sessionId: 'session_xyz', totalTokens: 100 },
        'kimi:session_generated': { client: 'kimi', sessionId: 'session_generated', totalTokens: 100 }
      }
    };
    applySessionTimestamps({ today: disabled }, tmp, { resolveProjects: false });
    assert.equal(disabled.sessions['kimi:session_xyz'].projectId || '', '', 'resolveProjects=false must not attach a projectId');
    assert.equal(disabled.sessions['kimi:session_generated'].title, 'Collector pipeline walkthrough', 'resolveProjects=false must keep the session name');
  } finally {
    os.homedir = originalHomedir;
    if (previousKimiCodeHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previousKimiCodeHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Kimi metadata discovery indexes session directories instead of probing every requested id', () => {
  const originalHomedir = os.homedir;
  const originalStatSync = fs.statSync;
  const tmp = withTmpHome([]);
  os.homedir = () => tmp;
  try {
    const sessionsRoot = path.join(tmp, '.kimi-code', 'sessions');
    for (let index = 0; index < 20; index += 1) {
      fs.mkdirSync(path.join(sessionsRoot, `workspace-${index}`), { recursive: true });
    }
    const period = { sessions: {} };
    for (let index = 0; index < 100; index += 1) {
      period.sessions[`kimi:missing-${index}`] = { client: 'kimi', sessionId: `missing-${index}`, totalTokens: 1 };
    }
    let statCalls = 0;
    let t3StoreProbes = 0;
    fs.statSync = (...args) => {
      if (String(args[0]).endsWith(`${path.sep}statev2.sqlite`) || String(args[0]).endsWith(`${path.sep}state.sqlite`)) t3StoreProbes += 1;
      else statCalls += 1;
      return originalStatSync(...args);
    };
    const { applySessionTimestamps } = freshCollector();
    applySessionTimestamps({ allTime: period }, tmp, { resolveProjects: true });
    assert.equal(statCalls, 0, 'missing ids should not trigger workspace x session state.json probes');
    assert.ok(t3StoreProbes <= 6, 'T3 discovery stays bounded independently of session count');
  } finally {
    fs.statSync = originalStatSync;
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoped Kimi metadata ignores host Work and KIMI_CODE_HOME roots', () => {
  const tmp = withTmpHome([]);
  const scopedHome = path.join(tmp, 'wsl-home');
  const hostKimiHome = path.join(tmp, 'host-kimi-code');
  const hostAppData = path.join(tmp, 'host-appdata');
  const writeState = (root, workspace, sessionId, project) => {
    const sessionDir = path.join(root, workspace, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'state.json'), JSON.stringify({
      workDir: path.join(tmp, project),
      createdAt: '2026-08-18T00:00:00.000Z'
    }));
  };
  writeState(path.join(hostKimiHome, 'sessions'), 'host-workspace', 'host-only', 'HostOnlyProject');
  writeState(path.join(hostKimiHome, 'sessions'), 'host-workspace', 'shared-session', 'HostProject');
  writeState(path.join(scopedHome, '.kimi-code', 'sessions'), 'wsl-workspace', 'shared-session', 'WslProject');
  const period = { sessions: {
    'kimi:host-only': { client: 'kimi', sessionId: 'host-only', totalTokens: 1 },
    'kimi:shared-session': { client: 'kimi', sessionId: 'shared-session', totalTokens: 1 }
  } };
  try {
    const { applySessionTimestamps } = freshCollector();
    applySessionTimestamps({ allTime: period }, scopedHome, {
      scopedHome: true,
      resolveProjects: true,
      platform: 'win32',
      env: { APPDATA: hostAppData, KIMI_CODE_HOME: hostKimiHome }
    });
    assert.equal(period.sessions['kimi:host-only'].projectId || '', '', 'host-only metadata must stay outside the scoped home');
    assert.equal(period.sessions['kimi:shared-session'].projectLabel, 'WslProject');
  } finally {
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients includes Kimi, Qwen, and Grok Build local roots', () => {
  const tmp = withTmpHome([
    path.join('.kimi', 'sessions'),
    path.join('.kimi-code', 'sessions'),
    path.join('.qwen', 'projects'),
    path.join('.grok', 'sessions')
  ]);
  const originalHomedir = os.homedir;
  const previousKimiCodeHome = process.env.KIMI_CODE_HOME;
  const previousGrokHome = process.env.GROK_HOME;
  os.homedir = () => tmp;
  try {
    delete process.env.KIMI_CODE_HOME;
    delete process.env.GROK_HOME;
    const { clientDataDirPresence, watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('kimi,qwen,grok');
    assert.ok(dirs.includes(path.join(tmp, '.kimi', 'sessions')));
    assert.ok(dirs.includes(path.join(tmp, '.kimi-code', 'sessions')));
    assert.ok(dirs.includes(path.join(tmp, '.qwen', 'projects')));
    assert.ok(dirs.includes(path.join(tmp, '.grok', 'sessions')));
    assert.deepEqual(clientDataDirPresence('kimi,qwen,grok'), { kimi: true, qwen: true, grok: true });
  } finally {
    os.homedir = originalHomedir;
    if (previousKimiCodeHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previousKimiCodeHome;
    if (previousGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previousGrokHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients includes GitHub Copilot CLI and VS Code chat roots', () => {
  const tmp = withTmpHome([
    path.join('.copilot', 'otel'),
    path.join('Library', 'Application Support', 'Code', 'User', 'workspaceStorage')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientDataDirPresence, watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('copilot');
    assert.ok(dirs.includes(path.join(tmp, '.copilot')));
    assert.ok(!dirs.includes(path.join(tmp, '.copilot', 'otel')));
    assert.ok(dirs.includes(path.join(tmp, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage')));
    assert.deepEqual(clientDataDirPresence('copilot'), { copilot: true });
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients includes Tokscale auxiliary source roots', () => {
  const codexHome = path.join('custom-codex');
  const headlessRoot = path.join('custom-headless');
  const clineRoot = path.join('custom-cline-sessions');
  const exporter = path.join('custom-export', 'copilot.jsonl');
  const tmp = withTmpHome([
    path.join('.copilot', 'otel'),
    path.join('.zcode', 'cli', 'db'),
    path.join('.grok', 'sessions'),
    path.join('.grok', 'logs'),
    path.join(codexHome, 'sessions'),
    path.join(codexHome, 'archived_sessions'),
    path.join(headlessRoot, 'codex'),
    clineRoot,
    path.dirname(exporter)
  ]);
  const originalHomedir = os.homedir;
  const previousCodexHome = process.env.CODEX_HOME;
  const previousHeadlessRoot = process.env.TOKSCALE_HEADLESS_DIR;
  const previousClineRoot = process.env.CLINE_SESSION_DATA_DIR;
  const previousExporter = process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
  os.homedir = () => tmp;
  try {
    process.env.CODEX_HOME = path.join(tmp, codexHome);
    process.env.TOKSCALE_HEADLESS_DIR = path.join(tmp, headlessRoot);
    process.env.CLINE_SESSION_DATA_DIR = path.join(tmp, clineRoot);
    process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = path.join(tmp, exporter);
    fs.writeFileSync(path.join(tmp, '.copilot', 'data.db'), '');
    fs.writeFileSync(path.join(tmp, '.zcode', 'cli', 'db', 'db.sqlite'), '');
    fs.writeFileSync(path.join(tmp, '.grok', 'logs', 'unified.jsonl'), '');
    fs.writeFileSync(path.join(tmp, exporter), '');

    const { clientDataDirPresence, watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('copilot,zcode,grok,codex,cline');
    assert.ok(dirs.includes(path.join(tmp, '.copilot')));
    assert.ok(!dirs.includes(path.join(tmp, '.copilot', 'otel')));
    assert.ok(dirs.includes(path.join(tmp, '.zcode', 'cli', 'db')));
    assert.ok(dirs.includes(path.join(tmp, '.grok', 'logs')));
    assert.ok(dirs.includes(path.join(tmp, codexHome, 'sessions')));
    assert.ok(dirs.includes(path.join(tmp, codexHome, 'archived_sessions')));
    assert.ok(dirs.includes(path.join(tmp, headlessRoot, 'codex')));
    assert.ok(dirs.includes(path.join(tmp, clineRoot)));
    assert.ok(dirs.includes(path.join(tmp, path.dirname(exporter))));
    assert.deepEqual(clientDataDirPresence('copilot,zcode,grok,codex,cline'), {
      copilot: true, zcode: true, grok: true, codex: true, cline: true
    });
  } finally {
    os.homedir = originalHomedir;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (previousHeadlessRoot === undefined) delete process.env.TOKSCALE_HEADLESS_DIR;
    else process.env.TOKSCALE_HEADLESS_DIR = previousHeadlessRoot;
    if (previousClineRoot === undefined) delete process.env.CLINE_SESSION_DATA_DIR;
    else process.env.CLINE_SESSION_DATA_DIR = previousClineRoot;
    if (previousExporter === undefined) delete process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
    else process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = previousExporter;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher bounds Copilot data, Grok unified, ZCode, and exporter roots', () => {
  const exporter = path.join('.copilot', 'custom-export', 'copilot.jsonl');
  const tmp = withTmpHome([
    path.join('.copilot', 'otel'),
    path.join('.grok', 'logs'),
    path.join('.zcode', 'cli', 'db'),
    path.dirname(exporter)
  ]);
  const originalHomedir = os.homedir;
  const previousExporter = process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
  os.homedir = () => tmp;
  try {
    process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = `  ${path.join(tmp, exporter)}  `;
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('copilot,grok,zcode');
    const copilotRoot = path.join(tmp, '.copilot');
    const grokLogs = path.join(tmp, '.grok', 'logs');
    const zcodeDb = path.join(tmp, '.zcode', 'cli', 'db');
    const exporterRoot = path.join(tmp, path.dirname(exporter));

    assert.equal(ignored(copilotRoot), false);
    assert.equal(ignored(path.join(copilotRoot, 'data.db')), false);
    assert.equal(ignored(path.join(copilotRoot, 'data.db-wal')), false);
    assert.equal(ignored(path.join(copilotRoot, 'data.db-shm')), true);
    // The CLI database sits beside the desktop one under the same watch root.
    // Pruning it here would leave tokscale parsing session-store.db while the
    // widget only noticed on a full tick.
    assert.equal(ignored(path.join(copilotRoot, 'session-store.db')), false);
    assert.equal(ignored(path.join(copilotRoot, 'session-store.db-wal')), false);
    assert.equal(ignored(path.join(copilotRoot, 'session-store.db-shm')), true);
    assert.equal(ignored(path.join(copilotRoot, 'otel', 'trace.jsonl')), false);
    assert.equal(ignored(path.join(copilotRoot, 'cache')), true);

    assert.equal(ignored(grokLogs), false);
    assert.equal(ignored(path.join(grokLogs, 'unified.jsonl')), false);
    assert.equal(ignored(path.join(grokLogs, 'other.log')), true);
    assert.equal(ignored(path.join(grokLogs, 'archive', 'unified.jsonl')), true);

    assert.equal(ignored(zcodeDb), false);
    assert.equal(ignored(path.join(zcodeDb, 'db.sqlite')), false);
    assert.equal(ignored(path.join(zcodeDb, 'db.sqlite-wal')), false);
    assert.equal(ignored(path.join(zcodeDb, 'cache')), true);

    assert.equal(ignored(exporterRoot), false);
    assert.equal(ignored(path.join(exporterRoot, 'copilot.jsonl')), false);
    assert.equal(ignored(path.join(exporterRoot, 'other.jsonl')), true);
  } finally {
    os.homedir = originalHomedir;
    if (previousExporter === undefined) delete process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
    else process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = previousExporter;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher preserves recursive client roots under an exporter parent', () => {
  const tmp = withTmpHome([path.join('.codex', 'sessions')]);
  const originalHomedir = os.homedir;
  const previousExporter = process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
  os.homedir = () => tmp;
  try {
    process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = path.join(tmp, 'copilot.jsonl');
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('copilot,codex');
    const codexRoot = path.join(tmp, '.codex', 'sessions');

    assert.equal(ignored(codexRoot), false);
    assert.equal(ignored(path.join(codexRoot, 'session.jsonl')), false);
    assert.equal(ignored(path.join(tmp, 'unrelated')), true);
  } finally {
    os.homedir = originalHomedir;
    if (previousExporter === undefined) delete process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
    else process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = previousExporter;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher preserves bounded sources under an exporter parent', () => {
  const opencodeRoot = path.join('.local', 'share', 'opencode');
  const exporter = path.join(opencodeRoot, 'copilot.jsonl');
  const tmp = withTmpHome([opencodeRoot]);
  const originalHomedir = os.homedir;
  const previousExporter = process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
  os.homedir = () => tmp;
  try {
    process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = path.join(tmp, exporter);
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('copilot,opencode');
    const root = path.join(tmp, opencodeRoot);

    assert.equal(ignored(path.join(root, 'opencode.db')), false);
    assert.equal(ignored(path.join(root, 'opencode.db-wal')), false);
    assert.equal(ignored(path.join(root, 'log')), true);
    assert.equal(ignored(path.join(root, 'copilot.jsonl')), false);
  } finally {
    os.homedir = originalHomedir;
    if (previousExporter === undefined) delete process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
    else process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = previousExporter;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher preserves recursive sources nested under bounded roots', () => {
  const opencodeRoot = path.join('.local', 'share', 'opencode');
  const tmp = withTmpHome([path.join(opencodeRoot, 'sessions')]);
  const originalHomedir = os.homedir;
  const previousCodexHome = process.env.CODEX_HOME;
  os.homedir = () => tmp;
  try {
    process.env.CODEX_HOME = path.join(tmp, opencodeRoot);
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('opencode,codex');
    const codexRoot = path.join(tmp, opencodeRoot, 'sessions');
    const opencodeRootPath = path.join(tmp, opencodeRoot);

    assert.equal(ignored(codexRoot), false);
    assert.equal(ignored(path.join(codexRoot, 'session.jsonl')), false);
    assert.equal(ignored(path.join(opencodeRootPath, 'opencode.db')), false);
    assert.equal(ignored(path.join(opencodeRootPath, 'log')), true);
  } finally {
    os.homedir = originalHomedir;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The three ways two source roots can overlap. `ignored` is one predicate for
// the whole chokidar instance, so each of these is a case where two clients
// need different answers about the same path and only one can be given: the
// union of what they read. An ordered branch chain answered from whichever root
// it happened to test first, which is why all three are pinned here.

test('watchIgnoreMatcher keeps a recursive source rooted on a bounded root', () => {
  const shared = 'shared-root';
  const tmp = withTmpHome([shared]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    // Hermes prunes everything but its SQLite trio; the Cline CLI session dir is
    // a recursive transcript tree. Pointed at one directory, Hermes' rule would
    // erase Cline's source unless the recursive root gets a say at equal depth.
    process.env.HERMES_HOME = path.join(tmp, shared);
    process.env.CLINE_SESSION_DATA_DIR = path.join(tmp, shared);
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('hermes,cline');
    const root = path.join(tmp, shared);

    assert.equal(ignored(root), false);
    assert.equal(ignored(path.join(root, 'state.db')), false);
    assert.equal(ignored(path.join(root, 'session.messages.json')), false);
    assert.equal(ignored(path.join(root, 'nested', 'task.messages.json')), false);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher lets a recursive ancestor override a bounded root inside it', () => {
  const tmp = withTmpHome([path.join('nest', 'sessions', 'grok', 'logs')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    // Grok keeps only logs/unified.jsonl, but here that log dir sits inside a
    // Codex transcript tree, which tokscale walks in full. Pruning Grok's
    // siblings would drop paths Codex reads, so the ancestor wins.
    process.env.CODEX_HOME = path.join(tmp, 'nest');
    process.env.GROK_HOME = path.join(tmp, 'nest', 'sessions', 'grok');
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('codex,grok,zcode');
    const grokLogs = path.join(tmp, 'nest', 'sessions', 'grok', 'logs');

    assert.equal(ignored(path.join(grokLogs, 'unified.jsonl')), false);
    assert.equal(ignored(path.join(grokLogs, 'other.log')), false);
    assert.equal(ignored(path.join(grokLogs, 'archive', 'unified.jsonl')), false);
    // An ancestor suspends pruning under itself, not everywhere: ZCode's root is
    // home-relative, so it sits outside the Codex tree and still prunes. Asserting
    // this on another Codex root would prove nothing — the ancestor covers those.
    const zcodeDb = path.join(tmp, '.zcode', 'cli', 'db');
    assert.equal(ignored(path.join(zcodeDb, 'db.sqlite')), false);
    assert.equal(ignored(path.join(zcodeDb, 'cache')), true);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher unions two bounded roots on one directory', () => {
  const tmp = withTmpHome([path.join('shared', 'logs')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    // Both clients bound the same directory to a different single file. Neither
    // rule may answer for the other, and what neither wants is still pruned —
    // the union must not degrade into watching everything.
    process.env.HERMES_HOME = path.join(tmp, 'shared', 'logs');
    process.env.GROK_HOME = path.join(tmp, 'shared');
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('hermes,grok');
    const root = path.join(tmp, 'shared', 'logs');

    assert.equal(ignored(root), false);
    assert.equal(ignored(path.join(root, 'state.db')), false);
    assert.equal(ignored(path.join(root, 'state.db-wal')), false);
    assert.equal(ignored(path.join(root, 'unified.jsonl')), false);
    assert.equal(ignored(path.join(root, 'other.log')), true);
    assert.equal(ignored(path.join(root, 'archive', 'unified.jsonl')), true);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher keeps an exporter file after Windows path canonicalization', () => {
  const exporter = path.join('.copilot', 'custom-export', 'copilot.jsonl');
  const { base, alias, real } = withAliasedTmpHome([path.dirname(exporter)]);
  const originalHomedir = os.homedir;
  const previousExporter = process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
  os.homedir = () => alias;
  try {
    process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = path.join(alias, exporter);
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('copilot');
    const eventRoot = process.platform === 'win32' ? real : alias;
    assert.equal(ignored(path.join(eventRoot, exporter)), false);
    assert.equal(ignored(path.join(eventRoot, path.dirname(exporter), 'other.jsonl')), true);
  } finally {
    os.homedir = originalHomedir;
    if (previousExporter === undefined) delete process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
    else process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = previousExporter;
    delete require.cache[collectorPath];
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('watchPathsForClients follows XDG_DATA_HOME for OpenCode, MiMo, and Zed', () => {
  const xdgRoot = path.join('custom-xdg');
  const tmp = withTmpHome([
    path.join(xdgRoot, 'opencode'),
    path.join(xdgRoot, 'mimocode'),
    path.join(xdgRoot, 'zed', 'threads')
  ]);
  const originalHomedir = os.homedir;
  const previousXdg = process.env.XDG_DATA_HOME;
  os.homedir = () => tmp;
  try {
    process.env.XDG_DATA_HOME = path.join(tmp, xdgRoot);
    const { clientDataDirPresence, watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('opencode,mimo,zed');
    assert.ok(dirs.includes(path.join(tmp, xdgRoot, 'opencode')));
    assert.ok(dirs.includes(path.join(tmp, xdgRoot, 'mimocode')));
    assert.ok(dirs.includes(path.join(tmp, xdgRoot, 'zed', 'threads')));
    assert.ok(!dirs.includes(path.join(tmp, '.local', 'share', 'opencode')));
    assert.deepEqual(clientDataDirPresence('opencode,mimo,zed'), {
      opencode: true, mimo: true, zed: true
    });
  } finally {
    os.homedir = originalHomedir;
    if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previousXdg;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher prunes unrelated VS Code workspace state but keeps Copilot chats', () => {
  const tmp = withTmpHome([
    path.join('Library', 'Application Support', 'Code', 'User', 'workspaceStorage', 'abc', 'chatSessions')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher } = freshCollector();
    const root = path.join(tmp, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage');
    const ignored = watchIgnoreMatcher('copilot');
    assert.equal(ignored(root), false);
    assert.equal(ignored(path.join(root, 'abc')), false);
    assert.equal(ignored(path.join(root, 'abc', 'chatSessions')), false);
    assert.equal(ignored(path.join(root, 'abc', 'chatSessions', 'session.jsonl')), false);
    assert.equal(ignored(path.join(root, 'abc', 'workspace.json')), false);
    assert.equal(ignored(path.join(root, 'abc', 'state.vscdb')), true);
    assert.equal(ignored(path.join(root, 'abc', 'other', 'cache.bin')), true);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('clientDataDirPresence requires an actual VS Code Copilot chat source', () => {
  const tmp = withTmpHome([
    path.join('Library', 'Application Support', 'Code', 'User', 'workspaceStorage', 'plain-workspace')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientDataDirPresence } = freshCollector();
    assert.deepEqual(clientDataDirPresence('copilot'), { copilot: false });
    fs.mkdirSync(path.join(tmp, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage', 'copilot-workspace', 'chatSessions'), { recursive: true });
    assert.deepEqual(clientDataDirPresence('copilot'), { copilot: true });
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients keeps bounded tool roots but leaves Kiro IDE globalStorage to interval scans', () => {
  const tmp = withTmpHome([
    path.join('.pi', 'agent', 'sessions'),
    path.join('.omp', 'agent', 'sessions'),
    path.join('.local', 'share', 'zed', 'threads'),
    path.join('Library', 'Application Support', 'Zed', 'threads'),
    path.join('.local', 'share', 'kilo'),
    path.join('.config', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks'),
    path.join('.vscode-server', 'data', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks'),
    path.join('Library', 'Application Support', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks'),
    path.join('AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks'),
    path.join('.local', 'share', 'mimocode'),
    path.join('.zcode', 'projects'),
    path.join('.kiro', 'sessions', 'workspace-a', 'sess_123'),
    path.join('Library', 'Application Support', 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent'),
    path.join('.local', 'share', 'kiro-cli'),
    path.join('.codebuddy', 'projects'),
    path.join('.workbuddy', 'projects'),
    path.join('.workbuddy-ai', 'projects')
  ]);
  fs.writeFileSync(path.join(tmp, '.local', 'share', 'kilo', 'kilo.db'), '');
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientDataDirPresence, watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('pi,omp,zed,kilo,mimo,zcode,kiro,codebuddy,workbuddy');
    assert.ok(dirs.includes(path.join(tmp, '.pi', 'agent', 'sessions')));
    assert.ok(dirs.includes(path.join(tmp, '.omp', 'agent', 'sessions')));
    assert.ok(dirs.includes(path.join(tmp, '.local', 'share', 'zed', 'threads')));
    assert.ok(dirs.includes(path.join(tmp, 'Library', 'Application Support', 'Zed', 'threads')));
    assert.ok(dirs.includes(path.join(tmp, '.local', 'share', 'kilo')));
    assert.ok(dirs.includes(path.join(tmp, '.config', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks')));
    assert.ok(dirs.includes(path.join(tmp, '.vscode-server', 'data', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks')));
    assert.ok(dirs.includes(path.join(tmp, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks')));
    assert.ok(dirs.includes(path.join(tmp, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', 'kilocode.kilo-code', 'tasks')));
    assert.ok(dirs.includes(path.join(tmp, '.local', 'share', 'mimocode')));
    assert.ok(dirs.includes(path.join(tmp, '.zcode', 'projects')));
    // Kiro sessions and CLI keep live updates. GlobalStorage remains covered
    // by interval/manual collection without a recursive watcher.
    assert.ok(dirs.includes(path.join(tmp, '.kiro', 'sessions')));
    assert.ok(!dirs.includes(path.join(tmp, 'Library', 'Application Support', 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent')));
    assert.ok(dirs.includes(path.join(tmp, '.local', 'share', 'kiro-cli')));
    // CodeBuddy/WorkBuddy: assert the platform-agnostic roots. CodeBuddy's
    // extension-log root is process.platform-specific, so it's covered by the
    // collector code, not this cross-platform test.
    assert.ok(dirs.includes(path.join(tmp, '.codebuddy', 'projects')));
    assert.ok(dirs.includes(path.join(tmp, '.workbuddy', 'projects')));
    assert.ok(dirs.includes(path.join(tmp, '.workbuddy-ai', 'projects')));
    assert.deepEqual(clientDataDirPresence('pi,omp,zed,kilo,mimo,zcode,kiro,codebuddy,workbuddy'), {
      pi: true, omp: true, zed: true, kilo: true, mimo: true, zcode: true, kiro: true, codebuddy: true, workbuddy: true
    });
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Kiro IDE globalStorage stays a health source when it is the only Kiro root', () => {
  const globalStorage = path.join('Library', 'Application Support', 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent');
  const tmp = withTmpHome([globalStorage]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientDataDirPresence, clientSourceChecks, watchPathsForClients } = freshCollector();
    assert.deepEqual(watchPathsForClients('kiro'), []);
    assert.deepEqual(clientDataDirPresence('kiro'), { kiro: true });
    assert.deepEqual(
      clientSourceChecks('kiro').kiro.find((check) => check.id === 'kiro-ide-globalstorage'),
      { id: 'kiro-ide-globalstorage', exists: true }
    );
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients watches Hermes profile dirs alongside the home root', () => {
  const tmp = withTmpHome([path.join('.hermes', 'hermes-agent', 'node_modules')]);
  const hermesRoot = path.join(tmp, '.hermes');
  fs.writeFileSync(path.join(hermesRoot, 'state.db'), '');
  const profileDir = path.join(hermesRoot, 'profiles', 'research');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'state.db'), '');
  const originalHomedir = os.homedir;
  const previousHermesHome = process.env.HERMES_HOME;
  os.homedir = () => tmp;
  try {
    delete process.env.HERMES_HOME;
    const { clientDataDirPresence, watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('hermes');
    assert.deepEqual(dirs, [hermesRoot, profileDir]);
    assert.deepEqual(clientDataDirPresence('hermes'), { hermes: true });
  } finally {
    os.homedir = originalHomedir;
    if (previousHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHermesHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchPathsForClients watches the Hermes home dir so new state.db sidecars are picked up', () => {
  // Hermes keeps usage in a single SQLite db at the root of HERMES_HOME, but that
  // dir also holds the Desktop App runtime (hermes-agent/node_modules/venv: GBs /
  // 150k+ files). We watch the dir (not the db files directly) so a state.db-wal
  // created after startup is still seen; the recursive poll that pegged CPU at
  // 100%+ (issue #38) is avoided by the watchIgnoreMatcher pruning below.
  const tmp = withTmpHome([path.join('.hermes', 'hermes-agent', 'node_modules')]);
  fs.writeFileSync(path.join(tmp, '.hermes', 'state.db'), '');
  const originalHomedir = os.homedir;
  const previousHermesHome = process.env.HERMES_HOME;
  os.homedir = () => tmp;
  try {
    delete process.env.HERMES_HOME;
    const { clientDataDirPresence, watchPathsForClients } = freshCollector();
    const dirs = watchPathsForClients('hermes');
    assert.deepEqual(dirs, [path.join(tmp, '.hermes')]);
    assert.deepEqual(clientDataDirPresence('hermes'), { hermes: true });
  } finally {
    os.homedir = originalHomedir;
    if (previousHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHermesHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher prunes the Hermes runtime but keeps the state.db family and the watch root', () => {
  const tmp = withTmpHome([path.join('.hermes', 'hermes-agent', 'node_modules')]);
  const originalHomedir = os.homedir;
  const previousHermesHome = process.env.HERMES_HOME;
  os.homedir = () => tmp;
  try {
    delete process.env.HERMES_HOME;
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('claude,hermes');
    const hermes = path.join(tmp, '.hermes');
    // The watch root itself and the db family are kept.
    assert.equal(ignored(hermes), false);
    assert.equal(ignored(path.join(hermes, 'state.db')), false);
    assert.equal(ignored(path.join(hermes, 'state.db-wal')), false);
    assert.equal(ignored(path.join(hermes, 'state.db-shm')), true);
    // Runtime, non-usage logs and cache stay pruned. Agent call logs are sources.
    assert.equal(ignored(path.join(hermes, 'hermes-agent')), true);
    assert.equal(ignored(path.join(hermes, 'hermes-agent', 'node_modules')), true);
    assert.equal(ignored(path.join(hermes, 'logs')), false);
    assert.equal(ignored(path.join(hermes, 'logs', 'debug.log')), true);
    assert.equal(ignored(path.join(hermes, 'cache', 'blob')), true);
    // Other clients' paths are never touched by the matcher.
    assert.equal(ignored(path.join(tmp, '.claude', 'projects', 'p', 'a.jsonl')), false);
  } finally {
    os.homedir = originalHomedir;
    if (previousHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHermesHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher keeps profile dirs and their db family so profile changes still fire', () => {
  // A profile dir lives under the Hermes home root, so the child-prune must not
  // ignore it just because its basename isn't a db file — chokidar would then
  // refuse to watch the explicit profile watch root and profile-db edits would
  // only surface on the next interval scan, not the promised 3-5 s refresh.
  const tmp = withTmpHome([path.join('.hermes', 'hermes-agent', 'node_modules')]);
  const hermesRoot = path.join(tmp, '.hermes');
  fs.writeFileSync(path.join(hermesRoot, 'state.db'), '');
  const profileDir = path.join(hermesRoot, 'profiles', 'research');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'state.db'), '');
  const originalHomedir = os.homedir;
  const previousHermesHome = process.env.HERMES_HOME;
  os.homedir = () => tmp;
  try {
    delete process.env.HERMES_HOME;
    const { watchIgnoreMatcher } = freshCollector();
    const ignored = watchIgnoreMatcher('hermes');
    // The profile dir (an explicit watch root) and its db family stay watched.
    assert.equal(ignored(profileDir), false);
    assert.equal(ignored(path.join(profileDir, 'state.db')), false);
    assert.equal(ignored(path.join(profileDir, 'state.db-wal')), false);
    assert.equal(ignored(path.join(profileDir, 'state.db-shm')), true);
    // Profiles retain direct agent logs without admitting unrelated logs.
    assert.equal(ignored(path.join(profileDir, 'logs')), false);
    assert.equal(ignored(path.join(profileDir, 'logs', 'agent.log.1')), false);
    assert.equal(ignored(path.join(profileDir, 'logs', 'debug.log')), true);
  } finally {
    os.homedir = originalHomedir;
    if (previousHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHermesHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher honors HERMES_HOME and is absent when Hermes is not tracked', () => {
  const tmp = withTmpHome([]);
  const hermesHome = path.join(tmp, 'custom-hermes');
  fs.mkdirSync(path.join(hermesHome, 'logs'), { recursive: true });
  const originalHomedir = os.homedir;
  const previousHermesHome = process.env.HERMES_HOME;
  os.homedir = () => tmp;
  try {
    process.env.HERMES_HOME = hermesHome;
    const { watchPathsForClients, watchIgnoreMatcher } = freshCollector();
    assert.deepEqual(watchPathsForClients('hermes'), [hermesHome]);
    const ignored = watchIgnoreMatcher('hermes');
    assert.equal(ignored(path.join(hermesHome, 'state.db-wal')), false);
    assert.equal(ignored(path.join(hermesHome, 'logs')), false);
    assert.equal(ignored(path.join(hermesHome, 'logs', 'agent.log')), false);
    // Codex now carries its own archive policy; it must not pick up Hermes'
    // pruning for paths under a Hermes home, which it has no root over.
    const codexIgnored = watchIgnoreMatcher('codex');
    assert.equal(codexIgnored(path.join(hermesHome, 'logs', 'agent.log')), false);
  } finally {
    os.homedir = originalHomedir;
    if (previousHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHermesHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectUsageOnce skips antigravity sync when no antigravity data root exists', async () => {
  const tmp = withTmpHome([]);
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);
  try {
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce({
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false,
      homeDir: tmp
    });
    assert.equal(calls.filter((args) => args.includes('sync')).length, 0);
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('antigravity sync runs at most once per throttle window across ticks', async () => {
  const tmp = withTmpHome([path.join('.gemini', 'antigravity')]);
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);
  try {
    const { collectUsageOnce } = freshCollector();
    const options = {
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false,
      homeDir: tmp
    };
    await collectUsageOnce(options);
    await collectUsageOnce(options);
    assert.equal(calls.filter((args) => args.includes('sync')).length, 1);
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectUsageOnce scans tokscale for both Antigravity parse-local clients when tracked', async () => {
  // tokscale 4.x exposes Antigravity CLI (`agy`) under its own parse-local client
  // id `antigravity-cli`; our tracked-client list only knows the umbrella
  // `antigravity` id, so the scan filter must be widened or the CLI rows are
  // dropped and never reach extractUsageFromTokscale (which folds them back in).
  const tmp = withTmpHome([]);
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);
  try {
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce({
      clients: 'antigravity',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false,
      homeDir: tmp
    });
    const scanFilters = calls
      .filter((args) => args.includes('--client'))
      .map((args) => args[args.indexOf('--client') + 1]);
    assert.ok(scanFilters.length > 0, 'expected at least one tokscale scan');
    for (const filter of scanFilters) {
      const ids = filter.split(',');
      assert.ok(ids.includes('antigravity'), `antigravity missing from --client ${filter}`);
      assert.ok(ids.includes('antigravity-cli'), `antigravity-cli missing from --client ${filter}`);
      assert.ok(ids.includes('antigravity-extension'), `antigravity-extension missing from --client ${filter}`);
    }
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cursor sync runs at most once per throttle window across ticks', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalReadActiveAccount = cursorAuth.readActiveAccount;
  const originalRunCursorSync = cursorAuth.runCursorSync;
  let syncCalls = 0;
  cursorAuth.readActiveAccount = () => ({ accessToken: 'token' });
  cursorAuth.runCursorSync = async () => { syncCalls += 1; };
  try {
    const { collectUsageOnce } = freshCollector();
    const options = {
      clients: 'cursor',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false
    };
    await collectUsageOnce(options);
    await collectUsageOnce(options);
    assert.equal(syncCalls, 1);
  } finally {
    childProcess.spawn = originalSpawn;
    cursorAuth.readActiveAccount = originalReadActiveAccount;
    cursorAuth.runCursorSync = originalRunCursorSync;
    delete require.cache[collectorPath];
  }
});

test('forced Cursor sync bypasses signed-out throttling without saved credentials', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalReadActiveAccount = cursorAuth.readActiveAccount;
  const originalRunCursorSync = cursorAuth.runCursorSync;
  let syncCalls = 0;
  cursorAuth.readActiveAccount = () => null;
  cursorAuth.runCursorSync = async () => {
    syncCalls += 1;
    return { synced: false, notAuthenticated: true };
  };
  try {
    const { collectUsageOnce } = freshCollector();
    const options = {
      clients: 'cursor',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      forceSelfSync: true,
      limitsEnabled: false
    };
    await collectUsageOnce(options);
    await collectUsageOnce(options);
    assert.equal(syncCalls, 2);
  } finally {
    childProcess.spawn = originalSpawn;
    cursorAuth.readActiveAccount = originalReadActiveAccount;
    cursorAuth.runCursorSync = originalRunCursorSync;
    delete require.cache[collectorPath];
  }
});

test('cursor discovery retries after a transient sync failure', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalReadActiveAccount = cursorAuth.readActiveAccount;
  const originalRunCursorSync = cursorAuth.runCursorSync;
  let syncCalls = 0;
  cursorAuth.readActiveAccount = () => null;
  cursorAuth.runCursorSync = async () => {
    syncCalls += 1;
    if (syncCalls === 1) throw new Error('temporary network failure');
    return { synced: false, notAuthenticated: true };
  };
  try {
    const { collectUsageOnce } = freshCollector();
    const options = {
      clients: 'cursor',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      forceSelfSync: true,
      limitsEnabled: false
    };
    await collectUsageOnce(options);
    await collectUsageOnce(options);
    assert.equal(syncCalls, 2);
  } finally {
    childProcess.spawn = originalSpawn;
    cursorAuth.readActiveAccount = originalReadActiveAccount;
    cursorAuth.runCursorSync = originalRunCursorSync;
    delete require.cache[collectorPath];
  }
});

test('cursor sync failure metadata reaches client health without stderr or paths', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalReadActiveAccount = cursorAuth.readActiveAccount;
  const originalRunCursorSync = cursorAuth.runCursorSync;
  cursorAuth.readActiveAccount = () => ({ accessToken: 'token' });
  cursorAuth.runCursorSync = async () => {
    const error = new Error('tokscale cursor sync exited 17: /Users/alice/.config/tokscale/private');
    error.syncFailureStage = 'process-exit';
    error.syncDetailCode = 'authentication-failed';
    error.syncExitCode = 17;
    throw error;
  };
  try {
    const { collectUsageOnce } = freshCollector();
    const summary = await collectUsageOnce({
      clients: 'cursor',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      forceSelfSync: true,
      limitsEnabled: false
    });
    const entry = summary.clientHealth.clients.cursor;
    assert.equal(entry.collection.state, 'failed');
    assert.equal(entry.collection.syncFailureStage, 'process-exit');
    assert.equal(entry.collection.syncDetailCode, 'authentication-failed');
    assert.equal(entry.collection.syncExitCode, 17);
    assert.equal(JSON.stringify(summary).includes('/Users/alice'), false);
  } finally {
    childProcess.spawn = originalSpawn;
    cursorAuth.readActiveAccount = originalReadActiveAccount;
    cursorAuth.runCursorSync = originalRunCursorSync;
    delete require.cache[collectorPath];
  }
});

test('a Cursor report with implicit sync blocks logout until the report closes', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalReadActiveAccount = cursorAuth.readActiveAccount;
  const originalRunCursorSync = cursorAuth.runCursorSync;
  let reportChild;
  let reportStarted;
  const reportStart = new Promise((resolve) => { reportStarted = resolve; });
  let reportCalls = 0;
  let logoutStarted = false;

  childProcess.spawn = withoutWindowedScan(() => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    reportCalls += 1;
    if (reportCalls === 1) {
      reportChild = child;
      reportStarted();
    } else {
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
        child.emit('close', 0);
      });
    }
    return child;
  });
  cursorAuth.readActiveAccount = () => ({ accessToken: 'token' });
  cursorAuth.runCursorSync = async () => { throw new Error('explicit sync failed'); };

  try {
    const { collectUsageOnce } = freshCollector();
    const collection = collectUsageOnce({
      clients: 'cursor',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 60_000,
      deviceId: 'test-device',
      agentVersion: 'test',
      forceSelfSync: true,
      historyEnabled: false,
      limitsEnabled: false
    });
    await reportStart;

    const logout = cursorAuth.runCursorLogout({
      accountId: 'user_b',
      runSubcommand: async () => { logoutStarted = true; }
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(logoutStarted, false);

    reportChild.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
    reportChild.emit('close', 0);
    await logout;
    assert.equal(logoutStarted, true);
    await collection;
  } finally {
    childProcess.spawn = originalSpawn;
    cursorAuth.readActiveAccount = originalReadActiveAccount;
    cursorAuth.runCursorSync = originalRunCursorSync;
    delete require.cache[collectorPath];
  }
});

test('a targeted tick does not sync an unrelated self-synced client', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalReadActiveAccount = cursorAuth.readActiveAccount;
  const originalRunCursorSync = cursorAuth.runCursorSync;
  let syncCalls = 0;
  cursorAuth.readActiveAccount = () => ({ accessToken: 'token' });
  cursorAuth.runCursorSync = async () => { syncCalls += 1; };
  try {
    const { collectUsageOnce, localTodayKey } = freshCollector();
    const claude = emptyPeriod();
    const cursor = emptyPeriod();
    await collectUsageOnce({
      clients: 'claude,cursor',
      targetClients: ['claude'],
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false,
      todayOnlyAnchor: {
        dateKey: localTodayKey(),
        today: emptyPeriod(),
        month: emptyPeriod(),
        allTime: emptyPeriod(),
        todayPartitions: { claude, cursor }
      }
    });
    assert.equal(syncCalls, 0);
  } finally {
    childProcess.spawn = originalSpawn;
    cursorAuth.readActiveAccount = originalReadActiveAccount;
    cursorAuth.runCursorSync = originalRunCursorSync;
    delete require.cache[collectorPath];
  }
});

test('collectUsageOnce runs the three tokscale scans serially, not concurrently', async () => {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  let active = 0;
  let maxActive = 0;
  childProcess.spawn = withoutWindowedScan(() => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      active -= 1;
      child.emit('close', 0);
    });
    return child;
  });
  try {
    const { collectUsageOnce } = freshCollector();
    await collectUsageOnce({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      limitsEnabled: false
    });
    assert.equal(maxActive, 1);
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[collectorPath];
  }
});

test('collector exposes no watch-cooldown knob (refresh cadence is debounce-only)', () => {
  const collector = freshCollector();
  assert.equal(collector.watchDelayMs, undefined);
});

function waitForCondition(predicate, timeoutMs = 2000) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const interval = setInterval(() => {
      if (predicate()) {
        clearInterval(interval);
        resolve();
      } else if (performance.now() - startedAt > timeoutMs) {
        clearInterval(interval);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 5);
  });
}

test('a watch event during an in-flight tick re-arms the debounce instead of coalescing into a full rescan', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let spawnDelayMs = 5;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    }, spawnDelayMs);
    return child;
  });

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 5000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    // Initial interval tick: full serial scan (3 spawns).
    await waitForCondition(() => updates.length === 1);
    assert.equal(calls.length, 3);
    assert.ok(watchHandler, 'watcher handler captured');

    // Slow ticks down so the second watch event lands while one is in flight.
    spawnDelayMs = 150;
    watchHandler('change', '/fake/session.jsonl');
    await waitForCondition(() => calls.length === 4);
    watchHandler('change', '/fake/session.jsonl');

    await waitForCondition(() => updates.length === 3);
    // Re-armed tick stays a today-only single scan; the old coalesce path
    // would have run a full 3-scan tick with reason 'coalesced'.
    assert.equal(calls.length, 5);
    assert.ok(!updates.includes('coalesced'), `unexpected coalesced tick in: ${updates.join(', ')}`);
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('live watch events scan only changed clients and preserve the other client partitions', async () => {
  const tmp = withTmpHome([
    path.join('.claude', 'projects'),
    path.join('.codex', 'sessions')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() {}
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let codexDeleted = false;
  let codexUnattributed = false;
  let codexUnexpectedClient = false;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const selected = String(args[args.indexOf('--client') + 1] || '').split(',').filter(Boolean);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      const entries = codexUnattributed && selected.length === 1 && selected[0] === 'codex'
        ? [{ model: 'unknown', totalTokens: 99 }]
        : codexUnexpectedClient && selected.length === 1 && selected[0] === 'codex'
          ? [{ client: 'claude', model: 'unexpected-model', totalTokens: 99 }]
        : selected.filter((client) => !(codexDeleted && client === 'codex')).map((client) => {
            const tokens = client === 'codex' && selected.length === 1 ? 30 : (client === 'codex' ? 20 : 10);
            return {
              client,
              sessionId: `${client}-session`,
              model: `${client}-model`,
              totalTokens: tokens,
              input: tokens,
              cacheRead: tokens,
              output: tokens,
              cost: tokens / 100
            };
          });
      child.stdout.emit('data', Buffer.from(JSON.stringify({
        entries
      })));
      child.emit('close', 0);
    });
    return child;
  });

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude,codex',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (summary, reason) => updates.push({ summary, reason })
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(calls.length, 3, 'startup still performs one serial full scan');
    assert.ok(watchHandler, 'watcher handler captured');

    watchHandler('change', path.join(tmp, '.codex', 'sessions', 'active.jsonl'));
    await waitForCondition(() => updates.length === 2);

    const targeted = calls[3];
    assert.equal(targeted[targeted.indexOf('--client') + 1], 'codex');
    assert.ok(targeted.includes('--today'));
    assert.equal(updates[1].summary.today.totalTokens, 40);
    assert.equal(updates[1].summary.today.clients.claude, 10);
    assert.equal(updates[1].summary.today.clients.codex, 30);
    assert.equal(updates[1].summary.today.models['claude-model'], 10);
    assert.equal(updates[1].summary.today.models['codex-model'], 30);
    assert.equal(updates[1].summary.today.cacheReadTokens, 40);
    assert.equal(updates[1].summary.month.totalTokens, 40);
    assert.equal(updates[1].summary.allTime.totalTokens, 40);

    // Multiple clients changing inside one debounce window become one targeted
    // scan containing the union, not two subprocesses or an all-client fallback.
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'a.jsonl'));
    watchHandler('change', path.join(tmp, '.codex', 'sessions', 'b.jsonl'));
    await waitForCondition(() => updates.length === 3);
    const union = calls[4];
    assert.equal(union[union.indexOf('--client') + 1], 'claude,codex');
    assert.equal(calls.length, 5);

    watchHandler('change', path.join(tmp, 'unmapped', 'unknown.jsonl'));
    await waitForCondition(() => updates.length === 4);
    const fallback = calls[5];
    assert.equal(fallback[fallback.indexOf('--client') + 1], 'claude,codex');

    codexUnattributed = true;
    watchHandler('change', path.join(tmp, '.codex', 'sessions', 'unattributed.jsonl'));
    await waitForCondition(() => updates.length === 5);
    assert.equal(calls[6][calls[6].indexOf('--client') + 1], 'codex');
    assert.equal(calls[7][calls[7].indexOf('--client') + 1], 'claude,codex');
    assert.equal(updates[4].summary.today.totalTokens, 30);

    // An attributed row outside the requested client set is just as unsafe as
    // an unattributed row: applying it would clear codex and replace claude with
    // a partial targeted result. Rebuild today from an all-client scan instead.
    codexUnattributed = false;
    codexUnexpectedClient = true;
    watchHandler('change', path.join(tmp, '.codex', 'sessions', 'unexpected.jsonl'));
    await waitForCondition(() => updates.length === 6);
    assert.equal(calls[8][calls[8].indexOf('--client') + 1], 'codex');
    assert.equal(calls[9][calls[9].indexOf('--client') + 1], 'claude,codex');
    assert.equal(updates[5].summary.today.totalTokens, 30);
    assert.equal(updates[5].summary.today.clients.claude, 10);
    assert.equal(updates[5].summary.today.clients.codex, 20);

    // A targeted scan that returns no rows replaces that client's partition
    // with empty usage, so deletes do not leave stale totals behind.
    codexUnexpectedClient = false;
    codexDeleted = true;
    watchHandler('unlink', path.join(tmp, '.codex', 'sessions', 'active.jsonl'));
    await waitForCondition(() => updates.length === 7);
    const deletion = calls[10];
    assert.equal(deletion[deletion.indexOf('--client') + 1], 'codex');
    assert.equal(updates[6].summary.today.totalTokens, 10);
    assert.equal(updates[6].summary.today.clients.claude, 10);
    assert.equal(updates[6].summary.today.clients.codex, undefined);
    assert.equal(updates[6].summary.month.totalTokens, 10);
    assert.equal(updates[6].summary.allTime.totalTokens, 10);
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('smart collection uses native watching and skips idle intervals after startup', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchOptions = null;
  chokidar.watch = (_dirs, options) => {
    watchOptions = options;
    return { on: () => {}, close: () => {} };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 25,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(calls.length, 3, 'startup performs one full serial collection');
    assert.equal(watchOptions?.usePolling, false);
    assert.equal(watchOptions?.interval, undefined);
    assert.equal(watchOptions?.binaryInterval, undefined);

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls.length, 3, 'clean smart intervals do not spawn tokscale');
    assert.equal(updates.length, 1, 'clean smart intervals do not publish updates');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Our own read-only SQLite scan recreates the wal-index, and that write reaches
// the watcher as a normal change. If the sidecar is watched, the collector
// re-triggers itself: measured 20/20 scans rewrote zcode's db.sqlite-shm while
// idle time rewrote it 0 times in 40s.
test('self-watch db-shm events are ignored for every client whose scan recreates the sidecar', () => {
  const { isSelfWatchSqliteSidecarEvent } = freshCollector();
  const zcodeRoot = path.join(os.tmpdir(), 'zcode', 'cli', 'db');
  const antigravityRoot = path.join(os.tmpdir(), '.gemini', 'antigravity');
  const antigravityConversation = path.join(antigravityRoot, 'conversations');
  const cherryRoot = path.join(os.tmpdir(), 'CherryStudio', 'Data');
  const roots = { antigravity: [antigravityRoot], cherrystudio: [cherryRoot], zcode: [zcodeRoot] };

  // Each SQLite client keeps its own database basename; Antigravity names
  // one per conversation below its watch root.
  for (const [root, base] of [
    [zcodeRoot, 'db.sqlite'],
    [antigravityConversation, '1f17ba78-fe78-4ed6-9f69-07387625fdad.db'],
    [cherryRoot, 'cherrystudio.sqlite']
  ]) {
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(root, base + '-shm'), roots), true);
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(root, base + '-wal'), roots), false,
      'the -wal carries real data and must still trigger a scan');
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(root, base), roots), false,
      'the database itself must still trigger a scan');
  }
  assert.equal(isSelfWatchSqliteSidecarEvent(path.join(os.tmpdir(), 'Other', 'db.sqlite-shm'), roots), false);

  // The wal-index suffix has to be recognised by its SQLite shape rather than
  // one client's database basename (ZCode's db.sqlite-shm contains no '.db-'),
  // and matching it must not widen into unrelated sidecars.
  const zcodeOnly = { zcode: [zcodeRoot] };
  for (const name of ['db.sqlite-shm', 'local.db-shm', 'state.db-shm', 'data.sqlite3-shm']) {
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(zcodeRoot, name), zcodeOnly), true, name);
  }
  for (const name of ['db.sqlite-shm-journal', 'db.sqlite-wal', 'db.sqlite', 'notes-shm', 'db.sqlite-shm.bak']) {
    assert.equal(isSelfWatchSqliteSidecarEvent(path.join(zcodeRoot, name), zcodeOnly), false, name);
  }
});

// The unit test above proves the predicate; this proves the consequence the bug
// was actually about. A suppressed shm event must not spawn a scan, while a real
// -wal change from the same directory still must — otherwise the fix would have
// traded a runaway loop for silent staleness.
for (const client of ['zcode', 'cherrystudio', 'goose']) {
  test(`a ${client} shm event does not spawn a scan while WAL and database changes still do`, async () => {
    const tmp = withTmpHome([]);
    const originalHomedir = os.homedir;
    const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
    os.homedir = () => tmp;
    process.env.TOKEN_MONITOR_SHARED_DIR = tmp;
    // Without APPDATA, Windows Goose roots fall back to the native Roaming
    // folder, which would put this fixture in the developer's real profile.
    process.env.APPDATA = path.join(tmp, 'AppData', 'Roaming');
    const { clientSourceRoots } = freshCollector();
    const dbDir = clientSourceRoots(client)[client].find((root) => root.id === `${client}-db`)?.dir
      || path.join(tmp, '.zcode', 'cli', 'db');
    fs.mkdirSync(dbDir, { recursive: true });
    const dbName = { zcode: 'db.sqlite', cherrystudio: 'cherrystudio.sqlite', goose: 'sessions.db' }[client];

    const chokidar = require('../../src/shared/fileWatcher');
    const originalWatch = chokidar.watch;
    let watchHandler = null;
    chokidar.watch = () => {
      const watcher = {
        on(event, handler) {
          if (event === 'all') watchHandler = handler;
          return watcher;
        },
        close() {}
      };
      return watcher;
    };

    const childProcess = require('node:child_process');
    const originalSpawn = childProcess.spawn;
    const calls = [];
    childProcess.spawn = recordingSpawn(calls);

    let handle = null;
    try {
      const { startCollector } = freshCollector();
      const updates = [];
      handle = startCollector({
        clients: client,
        allTimeSince: '2024-01-01',
        commandTimeoutMs: 5000,
        deviceId: 'test-device',
        agentVersion: 'test',
        intervalMs: 60 * 60 * 1000,
        watchEnabled: true,
        watchUsePolling: false,
        watchTriggersCollection: true,
        watchDebounceMs: 10,
        limitsEnabled: false,
        historyEnabled: false,
        anchorPersistenceEnabled: false,
        onUpdate: (summary, reason) => updates.push({ summary, reason })
      });

      await waitForCondition(() => updates.length === 1);
      const afterInitialTick = calls.length;

      // Our own scan recreates this sidecar, so it must not schedule another scan.
      watchHandler('change', path.join(dbDir, dbName + '-shm'));
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      assert.equal(calls.length, afterInitialTick,
        'a self-watch shm event must not spawn another scan');

      // The same directory, but the write that carries real data.
      watchHandler('change', path.join(dbDir, dbName + '-wal'));
      await waitForCondition(() => calls.length > afterInitialTick, 4000);
      assert.ok(calls.length > afterInitialTick, 'a -wal change must still spawn a scan');
      await waitForCondition(() => updates.length >= 2);
      const afterWalTick = calls.length;
      watchHandler('change', path.join(dbDir, dbName));
      await waitForCondition(() => calls.length > afterWalTick, 4000);
      assert.ok(calls.length > afterWalTick, 'a database change must still spawn a scan');
    } finally {
      if (handle) {
        handle.stop();
        await handle.whenIdle();
      }
      childProcess.spawn = originalSpawn;
      chokidar.watch = originalWatch;
      os.homedir = originalHomedir;
      if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
      else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
      delete require.cache[collectorPath];
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test('collector does not reuse a persisted anchor with a retired Qoder CN database source', async () => {
  const tmp = withTmpHome([]);
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  const previousDbOverride = process.env.TOKEN_MONITOR_QODER_CN_DB_PATH;
  const oldDbPath = path.join(tmp, 'old', 'local.db');
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;
  process.env.TOKEN_MONITOR_QODER_CN_DB_PATH = oldDbPath;

  const initialCollector = freshCollector();
  const oldQoderCnPeriod = emptyPeriod();
  oldQoderCnPeriod.totalTokens = 9;
  oldQoderCnPeriod.clients = { qodercn: 9 };
  fs.writeFileSync(path.join(tmp, 'collector-anchor.json'), JSON.stringify({
    dateKey: initialCollector.localTodayKey(),
    calendarKey: initialCollector.collectionCalendarKey(),
    sessionIdentityVersion: 3,
    today: emptyPeriod(),
    month: oldQoderCnPeriod,
    allTime: oldQoderCnPeriod,
    configFingerprint: `claude,qodercn|2024-01-01|projects:on|qodercn:${path.resolve(oldDbPath)}|qodercnProjects:${path.resolve(initialCollector.clientSourceRoots('qodercn').qodercn.find(root => root.id === 'qodercn-projects').dir)}|pricing:${initialCollector.pricingFingerprint()}`,
    fullScanAt: new Date(Date.now() - 5 * 60 * 1000).toISOString()
  }));

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude,qodercn',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: false,
      limitsEnabled: false,
      historyEnabled: false,
      anchorPersistenceEnabled: true,
      runTokscale: async () => ({ entries: [{ client: 'claude', model: 'm', input: 3 }] }),
      onUpdate: (summary) => updates.push(summary)
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(updates.at(-1).today.clients.claude, 3);
    assert.equal(updates.at(-1).month.clients.qodercn || 0, 0, 'the old-path anchor must not leak into the new path');
    assert.equal(updates.at(-1).allTime.clients.qodercn || 0, 0, 'the old-path anchor must not leak into the new path');
  } finally {
    handle?.stop();
    await handle?.whenIdle();
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    if (previousDbOverride === undefined) delete process.env.TOKEN_MONITOR_QODER_CN_DB_PATH;
    else process.env.TOKEN_MONITOR_QODER_CN_DB_PATH = previousDbOverride;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('smart collection coalesces watch events into one targeted interval tick', async () => {
  const tmp = withTmpHome([
    path.join('.claude', 'projects'),
    path.join('.codex', 'sessions')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalRunCursorSync = cursorAuth.runCursorSync;
  cursorAuth.runCursorSync = async () => {};

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude,codex,cursor',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 80,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    // Cursor publishes its offline cache independently of the local startup.
    // Settle both the initial and post-sync cache reads before measuring the
    // activity batch; each complete Cursor read scans three periods.
    await waitForCondition(() => calls.filter(args => args[args.indexOf('--client') + 1] === 'cursor').length === 6);
    await new Promise(resolve => setImmediate(resolve));
    await handle.whenIdle();
    const startupCalls = calls.length;
    const startupUpdates = updates.length;
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'one.jsonl'));
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'two.jsonl'));
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'three.jsonl'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, startupCalls, 'watch events never scan immediately in smart mode');

    await waitForCondition(() => updates.length === startupUpdates + 1);
    const activityCalls = calls.slice(startupCalls);
    assert.equal(activityCalls.length, 2, 'one targeted tick acknowledges the event batch');
    assert.equal(activityCalls[0][activityCalls[0].indexOf('--client') + 1], 'claude');
    assert.equal(activityCalls[1][activityCalls[1].indexOf('--client') + 1], 'claude,codex');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls.length, startupCalls + 2, 'the acknowledged batch does not repeat');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    cursorAuth.runCursorSync = originalRunCursorSync;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('smart collection keeps events received during a scan pending', async (t) => {
  // Freeze the calendar (timers stay real): a scan that crosses local midnight
  // is legitimately promoted to a full rescan.
  t.mock.timers.enable({ apis: ['Date'], now: new Date().setHours(12, 0, 0, 0) });
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let spawnDelayMs = 0;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    }, spawnDelayMs);
    return child;
  });

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 40,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => updates.length === 1);
    spawnDelayMs = 80;
    watchHandler('change', '/fake/before.jsonl');
    await waitForCondition(() => calls.length === 4);
    watchHandler('change', '/fake/during.jsonl');

    await waitForCondition(() => updates.length === 3);
    assert.equal(calls.length, 5, 'the during-scan event causes a second interval scan');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('smart collection retries a failed activity scan on the next interval', async () => {
  const tmp = withTmpHome([
    path.join('.claude', 'projects'),
    path.join('.codex', 'sessions')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let failNext = false;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      if (!failNext) child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', failNext ? 1 : 0);
      failNext = false;
    });
    return child;
  });
  const cursorAuth = require('../../src/shared/providers/cursor/auth');
  const originalRunCursorSync = cursorAuth.runCursorSync;
  cursorAuth.runCursorSync = async () => {};

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    const errors = [];
    handle = startCollector({
      clients: 'claude,codex,cursor',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 40,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason),
      onError: (error) => errors.push(error.message)
    });

    await waitForCondition(() => calls.filter(args => args[args.indexOf('--client') + 1] === 'cursor').length === 6);
    await new Promise(resolve => setImmediate(resolve));
    await handle.whenIdle();
    const startupCalls = calls.length;
    const startupUpdates = updates.length;
    failNext = true;
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'session.jsonl'));
    await waitForCondition(() => errors.length === 1);
    await waitForCondition(() => updates.length === startupUpdates + 1);
    const activityCalls = calls.slice(startupCalls);
    assert.equal(activityCalls.length, 2, 'failed and successful activity attempts each spawn once');
    assert.equal(activityCalls[0][activityCalls[0].indexOf('--client') + 1], 'claude');
    assert.equal(
      activityCalls[1][activityCalls[1].indexOf('--client') + 1],
      'claude,codex',
      'a failed targeted scan retries all local clients instead of acknowledging partial data'
    );
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    cursorAuth.runCursorSync = originalRunCursorSync;
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('TOKEN_MONITOR_WATCH_POLLING overrides the native watch default', () => {
  const { resolveWatchUsePolling } = freshCollector();

  // Default is native events, and it is deliberately not platform-dependent:
  // chokidar 4 has one backend for every platform.
  assert.equal(resolveWatchUsePolling(undefined, {}), false);
  // A caller that states a preference wins over the default.
  assert.equal(resolveWatchUsePolling(true, {}), true);
  // The escape hatch beats both, in both directions — its whole purpose is
  // rescuing a filesystem whose native events never arrive.
  assert.equal(resolveWatchUsePolling(false, { TOKEN_MONITOR_WATCH_POLLING: '1' }), true);
  assert.equal(resolveWatchUsePolling(true, { TOKEN_MONITOR_WATCH_POLLING: '0' }), false);
  // Unset must stay tri-state: an empty value is not "false".
  assert.equal(resolveWatchUsePolling(false, { TOKEN_MONITOR_WATCH_POLLING: '' }), false);
  assert.equal(resolveWatchUsePolling(true, { TOKEN_MONITOR_WATCH_POLLING: '' }), true);
});

for (const { code, counts } of [
  { code: 'ENOSPC', counts: {} },
  { code: 'WINDOWS_WATCH_FAILED', counts: {} },
  { code: 'FSEVENTS_LIMIT', counts: { directoryWatches: 4097, fileWatches: 12 } }
]) test(`${code} degrades to polling and stays there`, async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  const watchOptions = [];
  const errorHandlers = [];
  let closed = 0;
  chokidar.watch = (_dirs, options) => {
    watchOptions.push(options);
    return {
      on: (event, handler) => { if (event === 'error') errorHandlers.push(handler); },
      close: () => { closed += 1; }
    };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  const logs = [];
  try {
    const { startCollector } = freshCollector();
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 1000,
      watchEnabled: true,
      limitsEnabled: false,
      historyEnabled: false,
      logger: (line) => logs.push(line),
      onUpdate: () => {}
    });

    await waitForCondition(() => errorHandlers.length === 1);
    assert.equal(watchOptions[0].usePolling, false, 'starts on native events');

    // inotify exhaustion is reported asynchronously on the watcher; without the
    // fallback the watch simply stops delivering events.
    errorHandlers[0](Object.assign(new Error('native watch refused'), { code, ...counts }));

    await waitForCondition(() => watchOptions.length === 2);
    const diagnostics = handle.getDiagnostics();
    assert.equal(diagnostics.watchFallbackCode, code);
    assert.equal(diagnostics.watchFallbackDirectoryWatches, counts.directoryWatches);
    assert.equal(diagnostics.watchFallbackFileWatches, counts.fileWatches);
    assert.equal(watchOptions[1].usePolling, true, 'rebuilds the watcher with polling');
    assert.equal(watchOptions[1].interval, 2000);
    assert.equal(closed, 1, 'the exhausted native watcher is closed');
    assert.ok(logs.some((line) => line.includes(code)));

    // A later rebuild (a client gaining a data directory) must not retry native
    // events — the budget that failed is machine-wide, not ours to reclaim.
    fs.mkdirSync(path.join(tmp, '.claude', 'transcripts'), { recursive: true });
    await handle.tick('manual');
    await waitForCondition(() => watchOptions.length === 3);
    assert.equal(watchOptions[2].usePolling, true, 'the fallback is sticky');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('descriptor exhaustion over a tree too large to poll degrades to interval collection', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  for (let index = 0; index < 5; index += 1) {
    fs.writeFileSync(path.join(tmp, '.claude', 'projects', `session-${index}.jsonl`), '');
  }
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  const watchOptions = [];
  const errorHandlers = [];
  let closed = 0;
  chokidar.watch = (_dirs, options) => {
    watchOptions.push(options);
    return {
      on: (event, handler) => { if (event === 'error') errorHandlers.push(handler); },
      close: () => { closed += 1; }
    };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  const logs = [];
  const events = [];
  const updates = [];
  try {
    const { startCollector } = freshCollector();
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 80,
      watchEnabled: true,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      watchPollingEntryLimit: 3,
      limitsEnabled: false,
      historyEnabled: false,
      logger: (line) => logs.push(line),
      onDiagnosticEvent: (event) => events.push(event),
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => errorHandlers.length === 1 && updates.length === 1);
    const emfile = new Error('EMFILE: too many open files, watch');
    emfile.code = 'EMFILE';
    errorHandlers[0](emfile);

    await waitForCondition(() => events.some((event) => event.code === 'watcher-interval-fallback'));
    assert.equal(watchOptions.length, 1, 'no polling watcher is built over the oversized tree');
    assert.equal(closed, 1, 'the exhausted native watcher is still released');
    assert.deepEqual(events.at(-1), { subsystem: 'watcher', code: 'watcher-interval-fallback', detailCode: 'EMFILE' });
    const diagnostics = handle.getDiagnostics();
    assert.equal(diagnostics.watchMode, 'interval');
    assert.equal(diagnostics.watchFallbackCode, 'EMFILE');
    assert.ok(logs.some((line) => line.includes('Cannot watch safely')));

    // Smart mode would otherwise wait for watch activity that can no longer
    // arrive, and scan nothing but the hourly reconciliation.
    const scansBefore = calls.length;
    await waitForCondition(() => calls.length > scansBefore);
    const interval = calls.at(-1);
    assert.equal(interval.includes('--client') ? interval[interval.indexOf('--client') + 1] : 'claude', 'claude');

    // Sticky: a later rebuild must not bring a watcher back.
    fs.mkdirSync(path.join(tmp, '.claude', 'transcripts'), { recursive: true });
    await handle.tick('manual');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(watchOptions.length, 1);
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a successful watcher rebuild clears the current watcher failure', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchCalls = 0;
  chokidar.watch = () => {
    watchCalls += 1;
    if (watchCalls === 1) throw new Error('temporary watcher setup failure');
    return { on: () => {}, close: () => {} };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 1000,
      watchEnabled: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    assert.equal(handle.getDiagnostics().lastWatchFailureCode, 'watcher-rebuild-failed');
    await waitForCondition(() => updates.length === 1);
    assert.equal(watchCalls, 2);
    assert.equal(handle.getDiagnostics().lastWatchFailureCode, null);
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The two tests below need a home that is definitely NOT its own canonical
// path, because that is the only input under which canonicalWatchPath() does
// anything observable. Simply skipping realpath would not do it: that only
// works while os.tmpdir() happens to be non-canonical, which is true today
// (macOS /var -> /private/var, an 8.3 short path on the Windows runner) but is
// a property of the runner image rather than of this test. A fixture that can
// stop being able to fail when an image changes is exactly what this file
// refuses to rely on elsewhere.
//
// So build the real home under a canonicalised base and hand back an alias to
// it. Junction rather than symlink on Windows: junctions need neither elevation
// nor developer mode, and a junction is one of the two things
// canonicalWatchPath() exists to resolve.
function withAliasedTmpHome(prepare) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'token-monitor-alias-'));
  const real = path.join(base, 'real-home');
  const alias = path.join(base, 'alias-home');
  fs.mkdirSync(real, { recursive: true });
  for (const dir of prepare) fs.mkdirSync(path.join(real, dir), { recursive: true });
  fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  // Guard the fixture itself: if the alias ever stopped being non-canonical the
  // tests below would silently lose their teeth, which is the failure mode this
  // whole approach exists to avoid.
  assert.notEqual(alias, fs.realpathSync.native(alias));
  return { base, alias, real };
}

test('watch roots reach the backend canonicalised on Windows and untouched elsewhere', async () => {
  const { base, alias, real } = withAliasedTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => alias;
  process.env.TOKEN_MONITOR_SHARED_DIR = alias;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchedDirs = null;
  let watchOptions = null;
  chokidar.watch = (dirs, options) => {
    watchedDirs = dirs;
    watchOptions = options;
    return { on: () => {}, close: () => {} };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 1000,
      watchEnabled: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: () => {}
    });

    await waitForCondition(() => Array.isArray(watchedDirs) && watchedDirs.length > 0);
    if (process.platform === 'win32') {
      // The junction must have been resolved away. Handing libuv a path it will
      // report events under in a different form is what fires the fs-event
      // assert, and that abort is not something the watcher can recover from.
      assert.deepEqual(watchedDirs, [path.join(real, '.claude')]);
      assert.equal(watchOptions.ignored(path.join(real, '.claude', 'sessions', '123.json')), false);
    } else {
      // Off Windows this must be identity: resolving here would make the watch
      // roots disagree with the paths tokscale is pointed at.
      assert.deepEqual(watchedDirs, [path.join(alias, '.claude')]);
      assert.equal(watchOptions.ignored(path.join(alias, '.claude', 'sessions', '123.json')), false);
    }
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the ignore matcher agrees with the roots chokidar was actually handed', async () => {
  // The dangerous half of the invariant: chokidar reports events under the root
  // it was handed, so canonicalising the roots without canonicalising the
  // matcher would leave it comparing against a path no event ever carries. The
  // watch would keep working while the Hermes runtime silently stopped being
  // pruned (issue #38, 150k+ files).
  //
  // Both halves are read back off the same chokidar.watch call rather than
  // recomputed here, which is what makes this hold on every platform: it asserts
  // that the two agree, not which form they agree on.
  const { base, alias } = withAliasedTmpHome([]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  const originalHermesHome = process.env.HERMES_HOME;
  os.homedir = () => alias;
  process.env.TOKEN_MONITOR_SHARED_DIR = alias;
  const hermesHome = path.join(alias, '.hermes');
  fs.mkdirSync(hermesHome, { recursive: true });
  process.env.HERMES_HOME = hermesHome;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchedDirs = null;
  let ignored = null;
  chokidar.watch = (dirs, options) => {
    watchedDirs = dirs;
    ignored = options?.ignored;
    return { on: () => {}, close: () => {} };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    handle = startCollector({
      clients: 'hermes',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 1000,
      watchEnabled: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: () => {}
    });

    await waitForCondition(() => Array.isArray(watchedDirs) && watchedDirs.length > 0);
    assert.equal(typeof ignored, 'function', 'a Hermes watch must carry the prune matcher');
    const watchedHome = watchedDirs[0];
    assert.equal(
      ignored(path.join(watchedHome, 'node_modules', 'anything.js')),
      true,
      'runtime files under the watched Hermes root must be pruned'
    );
    assert.equal(ignored(watchedHome), false, 'the root itself stays watched');
    assert.equal(ignored(path.join(watchedHome, 'state.db-wal')), false, 'db sidecars stay watched');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    if (originalHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = originalHermesHome;
    delete require.cache[collectorPath];
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// chokidar's own variable forbids polling just as ours does: it overrides the
// options chokidar is handed, so a fallback that asked for polling would still
// run native while diagnostics claimed otherwise.
for (const pollingEnv of ['TOKEN_MONITOR_WATCH_POLLING', 'CHOKIDAR_USEPOLLING']) test(`${pollingEnv}=0 opts out of the descriptor fallback`, async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  const originalPolling = process.env[pollingEnv];
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;
  process.env[pollingEnv] = '0';

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  const watchOptions = [];
  const errorHandlers = [];
  chokidar.watch = (_dirs, options) => {
    watchOptions.push(options);
    return {
      on: (event, handler) => { if (event === 'error') errorHandlers.push(handler); },
      close: () => {}
    };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 1000,
      watchEnabled: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: () => {}
    });

    await waitForCondition(() => errorHandlers.length === 1);
    const enospc = new Error('ENOSPC: System limit for number of file watchers reached');
    enospc.code = 'ENOSPC';
    errorHandlers[0](enospc);

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(watchOptions.length, 1, 'an explicit "never poll" must survive descriptor exhaustion');
    assert.equal(handle.getDiagnostics().watchMode, 'native');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    if (originalPolling === undefined) delete process.env[pollingEnv];
    else process.env[pollingEnv] = originalPolling;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a non-descriptor watch error is logged without degrading to polling', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  const watchOptions = [];
  const errorHandlers = [];
  chokidar.watch = (_dirs, options) => {
    watchOptions.push(options);
    return {
      on: (event, handler) => { if (event === 'error') errorHandlers.push(handler); },
      close: () => {}
    };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  const logs = [];
  try {
    const { startCollector } = freshCollector();
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 1000,
      watchEnabled: true,
      limitsEnabled: false,
      historyEnabled: false,
      logger: (line) => logs.push(line),
      onUpdate: () => {}
    });

    await waitForCondition(() => errorHandlers.length === 1);
    const transient = new Error('EACCES: permission denied');
    transient.code = 'EACCES';
    errorHandlers[0](transient);

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(watchOptions.length, 1, 'a permission error must not cost every user native events');
    assert.ok(logs.some((line) => line.includes('EACCES')));
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('live collection retries all clients after a failed targeted watch scan', async () => {
  const tmp = withTmpHome([
    path.join('.claude', 'projects'),
    path.join('.codex', 'sessions')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  let failNext = false;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setImmediate(() => {
      if (!failNext) child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', failNext ? 1 : 0);
      failNext = false;
    });
    return child;
  });

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    const errors = [];
    handle = startCollector({
      clients: 'claude,codex',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      // Long enough that the interval reconciliation cannot be what recovers
      // the failed client: only the next watch event may do it.
      intervalMs: 60000,
      watchEnabled: true,
      watchDebounceMs: 10,
      watchUsePolling: false,
      watchTriggersCollection: true,
      intervalRequiresActivity: false,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason),
      onError: (error) => errors.push(error.message)
    });

    await waitForCondition(() => updates.length === 1);
    const afterStartup = calls.length;

    failNext = true;
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'session.jsonl'));
    await waitForCondition(() => errors.length === 1);

    // An unrelated client changes next. Without an unconditional full-scan
    // flag this tick targets only codex, leaving claude on the stale anchor
    // partition until the 5–30 minute interval — the live-mode gap.
    watchHandler('change', path.join(tmp, '.codex', 'sessions', 'rollout.jsonl'));
    await waitForCondition(() => calls.length === afterStartup + 2);

    const failed = calls[afterStartup];
    const recovery = calls[afterStartup + 1];
    assert.equal(failed[failed.indexOf('--client') + 1], 'claude');
    assert.equal(
      recovery[recovery.indexOf('--client') + 1],
      'claude,codex',
      'a failed live targeted scan retries every client on the next watch event'
    );
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('idle smart collection still performs the hourly full reconciliation', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalNow = Date.now;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  let nowMs = originalNow();
  os.homedir = () => tmp;
  Date.now = () => nowMs;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  chokidar.watch = () => ({ on: () => {}, close: () => {} });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 20,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(calls.length, 3, 'startup performs a full scan');

    nowMs += 60 * 60 * 1000 + 1;
    await waitForCondition(() => updates.length === 2);
    assert.equal(calls.length, 6, 'hourly reconciliation performs all three period scans');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    Date.now = originalNow;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hourly smart reconciliation refreshes WSL-only usage without a host event', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalNow = Date.now;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  let nowMs = originalNow();
  os.homedir = () => tmp;
  Date.now = () => nowMs;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  chokidar.watch = () => ({ on: () => {}, close: () => {} });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = recordingSpawn([]);

  let handle = null;
  let wslCalls = 0;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude,gemini',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      platform: 'win32',
      intervalMs: 20,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      probeWslState: () => 'ok',
      wslScanEnabled: true,
      collectWslUsage: async () => {
        wslCalls += 1;
        return { bundle: wslBundleWith('gemini', wslCalls === 1 ? 5 : 9), detected: ['gemini'] };
      },
      onUpdate: (summary) => updates.push(summary)
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(updates[0].today.clients.gemini, 5);

    nowMs += 60 * 60 * 1000 + 1;
    await waitForCondition(() => updates.length === 2);
    assert.equal(wslCalls, 2, 'hourly fallback rescans WSL');
    assert.equal(updates[1].today.clients.gemini, 9, 'fresh WSL-only usage reaches the summary');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    Date.now = originalNow;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hourly smart reconciliation starts watching a client directory created after startup', async () => {
  const tmp = withTmpHome([]);
  const originalHomedir = os.homedir;
  const originalNow = Date.now;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  let nowMs = originalNow();
  os.homedir = () => tmp;
  Date.now = () => nowMs;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchCalls = 0;
  let watchHandler = null;
  chokidar.watch = () => {
    watchCalls += 1;
    return {
      on: (event, handler) => { if (event === 'all') watchHandler = handler; },
      close: () => {}
    };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 20,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (summary) => updates.push(summary)
    });

    await waitForCondition(() => updates.length === 1);
    assert.equal(watchCalls, 0, 'no watcher exists for a directory absent at startup');
    assert.equal(updates[0].clientStatus.claude, 'missing');

    fs.mkdirSync(path.join(tmp, '.claude', 'projects'), { recursive: true });
    nowMs += 60 * 60 * 1000 + 1;
    await waitForCondition(() => updates.length === 2);
    assert.equal(calls.length, 6, 'missed activity is recovered by a full scan');
    assert.equal(updates[1].clientStatus.claude, 'waiting', 'new client directory is discovered');
    await waitForCondition(() => typeof watchHandler === 'function');
    assert.equal(watchCalls, 1, 'the successful full scan adds a watcher for the new directory');

    watchHandler('change', path.join(tmp, '.claude', 'projects', 'new.jsonl'));
    await waitForCondition(() => updates.length === 3);
    assert.equal(calls.length, 7, 'later activity in the new directory uses the smart interval scan');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    Date.now = originalNow;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A root becomes a Codex home when Codex first writes there, usually between
// hourly full scans. The Today tick that write triggers must swap in the home
// policy, or idle title lookups re-trigger collection until the next full scan.
test('a custom Codex root that becomes a Codex home rebuilds the watcher on a Today tick', async (t) => {
  const tmp = withTmpHome([path.join('.codex', 'sessions')]);
  const customHome = path.join(tmp, 'task', 'codex-home');
  fs.mkdirSync(customHome, { recursive: true });
  const originalHomedir = os.homedir;
  const originalCodexHome = process.env.CODEX_HOME;
  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let handle;
  t.after(async () => {
    handle?.stop();
    await handle?.whenIdle();
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  os.homedir = () => tmp;
  delete process.env.CODEX_HOME;
  const ignoredByWatcher = [];
  let watchHandler;
  chokidar.watch = (_dirs, options) => {
    ignoredByWatcher.push(options.ignored);
    const watcher = {
      on(event, callback) { if (event === 'all') watchHandler = callback; return watcher; },
      close() {}
    };
    return watcher;
  };
  const calls = [];
  const updates = [];
  const { startCollector } = freshCollector();
  handle = startCollector({
    clients: 'codex', customScanPaths: { codex: [customHome] },
    allTimeSince: '2024-01-01', commandTimeoutMs: 1000,
    deviceId: 'fixture-device', agentVersion: 'fixture', intervalMs: 60 * 60 * 1000,
    watchEnabled: true, watchUsePolling: false, watchTriggersCollection: true, watchDebounceMs: 10,
    historyEnabled: false, dailyHistoryArchiveEnabled: false, anchorPersistenceEnabled: false,
    codexLocalUsageEnabled: false, wslScanEnabled: false,
    runTokscale: async (input) => { calls.push(input); return { entries: [] }; },
    onUpdate: (summary) => updates.push(summary)
  });
  const sidecar = path.join(customHome, 'state_5.sqlite-shm');
  await waitForCondition(() => updates.length === 1 && ignoredByWatcher.length === 1);
  assert.equal(ignoredByWatcher[0]?.(sidecar) ?? false, false, 'an empty custom root is not a Codex home yet');

  fs.writeFileSync(path.join(customHome, 'state_5.sqlite'), '');
  watchHandler('add', path.join(customHome, 'state_5.sqlite'));
  await waitForCondition(() => updates.length === 2 && ignoredByWatcher.length === 2);
  assert.deepEqual(calls.at(-1).flags, ['--today'], 'the rebuild happens on the anchored Today tick');
  assert.equal(ignoredByWatcher[1](sidecar), true, 'the rebuilt watcher ignores the home catalog sidecars');
  assert.equal(ignoredByWatcher[1](path.join(customHome, 'sessions', 'rollout.jsonl')), false);
});

test('smart collection lets a successful manual refresh acknowledge existing activity', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => updates.length === 1);
    watchHandler('change', '/fake/before-manual.jsonl');
    await handle.tick('manual');
    assert.deepEqual(updates, ['interval', 'manual']);
    assert.equal(calls.length, 6, 'startup and manual refresh are full scans');

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(updates, ['interval', 'manual'], 'the next smart interval does not repeat covered activity');
    assert.equal(calls.length, 6, 'the covered activity does not cause another scan');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('smart collection acknowledges the latest activity revision after tick coalescing', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  // A held scan stays in flight until the test releases it, so the watch event
  // lands mid-tick however slow the runner is.
  let heldScan = null;
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    const finish = () => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    };
    if (heldScan) heldScan.then(finish); else setTimeout(finish, 0);
    return child;
  });

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 1000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 40,
      watchEnabled: true,
      watchUsePolling: false,
      watchTriggersCollection: false,
      intervalRequiresActivity: true,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => updates.length === 1);
    await new Promise((resolve) => setImmediate(resolve));
    let releaseScan;
    heldScan = new Promise((resolve) => { releaseScan = resolve; });
    const manualTick = handle.tick('manual');
    await waitForCondition(() => calls.length === 4);
    // Let the 40ms interval come due while the manual scan is held.
    await new Promise((resolve) => setTimeout(resolve, 50));
    watchHandler('change', '/fake/during-manual.jsonl');
    // The next smart interval check must see that activity while the scan is
    // still held, so it queues behind the manual tick instead of running alone.
    await new Promise((resolve) => setTimeout(resolve, 200));
    heldScan = null;
    releaseScan();

    await manualTick;
    await waitForCondition(() => updates.length === 3);
    assert.deepEqual(updates, ['interval', 'manual', 'coalesced']);
    // 3 + 3 + 1: the replay honours what the ticks folded into it actually
    // asked for. Only the anchored interval tick was pending here, so it stays
    // the `--today` scan it would have been on its own. A pending manual tick,
    // or an interval tick due for its hourly reconciliation, omits todayOnly
    // and drags the replay back to a full scan.
    assert.equal(calls.length, 7, 'the coalesced replay is the warm scan the pending interval tick requested');

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(updates.length, 3, 'coalesced scan acknowledges activity and prevents a redundant interval');
    assert.equal(calls.length, 7, 'no redundant scan runs on the next interval');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// tokscale resolves opencode, zed, micode and amp through `PathRoot::XdgData`
// (clients.rs) and the CodeBuddy extension logs through `dirs::data_local_dir()`,
// which is the XDG data home on Linux. Kiro's CLI database is the deliberate
// exception: tokscale spells it as a home-relative literal, so following XDG
// there would watch a directory it never reads.
test('XDG_DATA_HOME moves exactly the roots tokscale resolves through it', () => {
  const tmp = withTmpHome([]);
  const xdg = path.join(tmp, 'custom-xdg');
  for (const dir of ['opencode', 'zed/threads', 'mimocode', 'amp/threads', 'CodeBuddyExtension/Logs']) {
    fs.mkdirSync(path.join(xdg, dir), { recursive: true });
  }
  fs.mkdirSync(path.join(tmp, '.local', 'share', 'kiro-cli'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'AppData', 'Local', 'CodeBuddyExtension', 'Logs'), { recursive: true });
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  process.env.XDG_DATA_HOME = xdg;
  try {
    const { watchPathsForClients } = freshCollector();
    const roots = watchPathsForClients('opencode,zed,mimo,amp,codebuddy,kiro');
    assert.ok(roots.includes(path.join(xdg, 'opencode')));
    assert.ok(roots.includes(path.join(xdg, 'zed', 'threads')));
    assert.ok(roots.includes(path.join(xdg, 'mimocode')));
    assert.ok(roots.includes(path.join(xdg, 'amp', 'threads')));
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      assert.ok(roots.includes(path.join(xdg, 'CodeBuddyExtension', 'Logs')));
    }
    // tokscale seeds its CodeBuddy log list with the home-relative
    // Windows-shaped path on every platform, so a home carried over from
    // Windows has to be watched here too, not only scanned periodically.
    assert.ok(roots.includes(path.join(tmp, 'AppData', 'Local', 'CodeBuddyExtension', 'Logs')));
    // Home-relative in tokscale, so it must NOT follow XDG.
    assert.ok(roots.includes(path.join(tmp, '.local', 'share', 'kiro-cli')));
    assert.ok(!roots.includes(path.join(xdg, 'kiro-cli')));
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unset XDG_DATA_HOME falls back to the .local/share roots', () => {
  const tmp = withTmpHome([
    path.join('.local', 'share', 'opencode'),
    path.join('.local', 'share', 'zed', 'threads'),
    path.join('.local', 'share', 'mimocode'),
    path.join('.local', 'share', 'amp', 'threads')
  ]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchPathsForClients } = freshCollector();
    const roots = watchPathsForClients('opencode,zed,mimo,amp');
    assert.ok(roots.includes(path.join(tmp, '.local', 'share', 'opencode')));
    assert.ok(roots.includes(path.join(tmp, '.local', 'share', 'zed', 'threads')));
    assert.ok(roots.includes(path.join(tmp, '.local', 'share', 'mimocode')));
    assert.ok(roots.includes(path.join(tmp, '.local', 'share', 'amp', 'threads')));
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// tokscale treats a whitespace-only KIMI_CODE_HOME as unset because it joins
// `sessions` onto the raw value: a blank export would resolve to the root-level
// /sessions, hiding the real one and pointing the walker somewhere unrelated.
test('a whitespace-only KIMI_CODE_HOME falls back instead of watching /sessions', () => {
  const tmp = withTmpHome([path.join('.kimi-code', 'sessions')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  process.env.KIMI_CODE_HOME = '   ';
  try {
    const { watchPathsForClients } = freshCollector();
    const roots = watchPathsForClients('kimi');
    assert.ok(roots.includes(path.join(tmp, '.kimi-code', 'sessions')));
    assert.ok(!roots.some((root) => root.trim().startsWith(path.sep + 'sessions')));
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A custom exporter's parent has to be watched (the file may not exist yet) but
// must never become a copilot attribution prefix: pointed at a file in $HOME it
// would make every other client's event target copilot too, turning each
// targeted --today scan into a two-client scan.
test('a custom Copilot exporter watches its parent without attributing it', () => {
  const tmp = withTmpHome([path.join('.claude', 'projects'), '.copilot']);
  const exporter = path.join(tmp, 'copilot-otel.jsonl');
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = exporter;
  try {
    const { watchPathsForClients, watchAttributionRootsForClients, clientsForWatchPath } = freshCollector();
    const clients = 'claude,copilot';
    // The parent is still watched, otherwise a later-created file is invisible.
    assert.ok(watchPathsForClients(clients).includes(tmp));

    const attribution = watchAttributionRootsForClients(clients);
    assert.ok(!attribution.copilot.includes(tmp), 'the exporter parent must not be an attribution prefix');
    assert.ok(attribution.copilot.some((root) => path.resolve(root) === path.resolve(exporter)));

    // A Claude transcript write targets Claude alone.
    assert.deepEqual(
      clientsForWatchPath(path.join(tmp, '.claude', 'projects', 'a.jsonl'), attribution),
      ['claude']
    );
    // The exporter file itself is what makes an event a Copilot event.
    assert.deepEqual(clientsForWatchPath(exporter, attribution), ['copilot']);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// An exporter written straight into ~/.copilot shares its parent with the
// copilot-data root, which owns that prefix for `otel/`. Dropping it there would
// silence the OTel tree, so the parent survives when another source owns it.
test('an exporter inside ~/.copilot keeps the data root as an attribution prefix', () => {
  const tmp = withTmpHome([path.join('.copilot', 'otel')]);
  const exporter = path.join(tmp, '.copilot', 'custom.jsonl');
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  process.env.COPILOT_OTEL_FILE_EXPORTER_PATH = exporter;
  try {
    const { watchAttributionRootsForClients, clientsForWatchPath } = freshCollector();
    const attribution = watchAttributionRootsForClients('copilot');
    assert.deepEqual(
      clientsForWatchPath(path.join(tmp, '.copilot', 'otel', 'a.jsonl'), attribution),
      ['copilot']
    );
    assert.deepEqual(clientsForWatchPath(exporter, attribution), ['copilot']);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The diagnostics panel prints `dir` and colours it by `exists`. For an
// exact-file source those have to describe the same filesystem entity, or the
// panel calls a directory that is plainly there missing.
test('exact-file sources report the file they probed, not the watch parent', () => {
  const tmp = withTmpHome(['.copilot', path.join('.grok', 'logs'), path.join('.zcode', 'cli', 'db')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientDiagnosticRoots } = freshCollector();
    const roots = clientDiagnosticRoots('copilot,grok,zcode');
    const find = (client, id) => (roots[client] || []).find((root) => root.id === id);

    const copilotData = find('copilot', 'copilot-data');
    assert.equal(copilotData.dir, path.join(tmp, '.copilot', 'data.db'));
    assert.equal(copilotData.exists, false);
    assert.equal(copilotData.sourcePath, path.join(tmp, '.copilot', 'data.db'));

    assert.equal(find('grok', 'grok-unified-log').dir, path.join(tmp, '.grok', 'logs', 'unified.jsonl'));
    assert.equal(find('zcode', 'zcode-cli-db').dir, path.join(tmp, '.zcode', 'cli', 'db', 'db.sqlite'));

    fs.writeFileSync(path.join(tmp, '.copilot', 'data.db'), '');
    const afterCreate = clientDiagnosticRoots('copilot').copilot.find((root) => root.id === 'copilot-data');
    assert.equal(afterCreate.exists, true);

    // A directory source keeps reporting its directory and carries no sourcePath,
    // which is what makes the reveal handler pick openPath over showItemInFolder.
    const otel = find('copilot', 'copilot-otel');
    assert.equal(otel.dir, path.join(tmp, '.copilot', 'otel'));
    assert.equal(otel.sourcePath, undefined);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tokscale headless capture roots are optional only while they are the defaults', () => {
  const tmp = withTmpHome([path.join('.codex', 'sessions')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientDiagnosticRoots, clientSourceChecks, visibleDiagnosticRoots } = freshCollector();
    const headless = (roots) => roots.filter((root) => root.dir.includes('headless'));
    const capture = path.join(tmp, '.config', 'tokscale', 'headless', 'codex');

    const probed = clientDiagnosticRoots('codex').codex;
    assert.deepEqual(headless(probed).map((root) => root.dir), [
      capture,
      path.join(tmp, 'Library', 'Application Support', 'tokscale', 'headless', 'codex')
    ]);
    assert.ok(headless(probed).every((root) => root.optional === true));
    // The roots Codex itself writes are never optional: their absence is the
    // one thing the panel exists to report.
    assert.ok(probed.filter((root) => !root.dir.includes('headless')).every((root) => root.optional === undefined));

    // The panel-facing list drops them while they are absent...
    assert.deepEqual(visibleDiagnosticRoots('codex').codex.map((root) => root.dir), [
      path.join(tmp, '.codex', 'sessions'),
      path.join(tmp, '.codex', 'archived_sessions')
    ]);

    // ...and stops dropping one the moment it exists, because by then it is
    // contributing tokens. Nothing else has to change for it to reappear.
    fs.mkdirSync(capture, { recursive: true });
    assert.deepEqual(visibleDiagnosticRoots('codex').codex.map((root) => root.dir), [
      path.join(tmp, '.codex', 'sessions'),
      path.join(tmp, '.codex', 'archived_sessions'),
      capture
    ]);
    fs.rmSync(capture, { recursive: true, force: true });

    // Hiding is a display choice, so the health check is untouched either way —
    // one id for every Codex root, still detected because ~/.codex/sessions is there.
    assert.deepEqual(clientSourceChecks('codex').codex, [{ id: 'codex-sessions', exists: true }]);

    // An explicitly configured root replaces the pair and is not optional, so it
    // survives the panel-facing filter while missing: the user named that path.
    process.env.TOKSCALE_HEADLESS_DIR = path.join(tmp, 'capture');
    const configured = visibleDiagnosticRoots('codex').codex;
    assert.deepEqual(headless(configured), []);
    const named = configured.find((root) => root.dir.startsWith(path.join(tmp, 'capture')));
    assert.equal(named.dir, path.join(tmp, 'capture', 'codex'));
    assert.equal(named.exists, false);
    assert.equal(named.optional, undefined);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('custom Tokscale scan paths stay visible and use recursive extra-root watcher semantics', () => {
  const tmp = withTmpHome([]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { clientSourceChecks, visibleDiagnosticRoots, watchIgnoreMatcher, watchPathsForClients } = freshCollector();
    const custom = path.join(tmp, 'relocated', 'codex');
    const options = { customScanPaths: { codex: [custom] } };

    const missing = visibleDiagnosticRoots('codex', options).codex.find((root) => root.custom === true);
    assert.deepEqual(missing, {
      id: 'custom-scan-path',
      dir: custom,
      custom: true,
      exists: false
    });
    assert.deepEqual(clientSourceChecks('codex', options).codex.at(-1), {
      id: 'custom-scan-path',
      exists: false
    });
    assert.equal(watchPathsForClients('codex', options).includes(custom), false);

    fs.mkdirSync(custom, { recursive: true });
    assert.equal(watchPathsForClients('codex', options).includes(custom), true);

    const openclawOptions = { customScanPaths: { openclaw: [custom] } };
    const ignored = watchIgnoreMatcher('openclaw', openclawOptions);
    assert.equal(ignored(path.join(custom, 'direct.json')), false);
    assert.equal(ignored(path.join(custom, 'nested')), false);
    assert.equal(ignored(path.join(custom, 'nested', 'session.json')), false);

    const copilotCustom = path.join(tmp, '.copilot', 'imported-sessions');
    fs.mkdirSync(copilotCustom, { recursive: true });
    const copilotIgnored = watchIgnoreMatcher('copilot', {
      customScanPaths: { copilot: [copilotCustom] }
    });
    assert.equal(copilotIgnored(path.join(tmp, '.copilot', 'cache')), true);
    assert.equal(copilotIgnored(path.join(copilotCustom, 'direct.jsonl')), false);
    assert.equal(copilotIgnored(path.join(copilotCustom, 'nested')), false);
    assert.equal(copilotIgnored(path.join(copilotCustom, 'nested', 'session.jsonl')), false);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Title lookups read a custom Codex home's catalog every tick. While Codex is
// idle that read recreates the -wal/-shm sidecars, so watching them would
// re-trigger the collector forever. A custom home keeps the built-in contract.
test('a custom Codex home watches only its transcript trees', () => {
  const tmp = withTmpHome([path.join('.codex', 'sessions')]);
  const originalHomedir = os.homedir;
  const originalCodexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher } = freshCollector();
    const taskHome = path.join(tmp, 'task', 'codex-home');
    fs.mkdirSync(path.join(taskHome, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(taskHome, 'state_5.sqlite'), '');
    const catalogOnly = path.join(tmp, 'fresh', 'codex-home');
    fs.mkdirSync(catalogOnly, { recursive: true });
    fs.writeFileSync(path.join(catalogOnly, 'state_5.sqlite'), '');
    const ignored = watchIgnoreMatcher('codex', { customScanPaths: { codex: [taskHome, catalogOnly] } });

    assert.equal(ignored(taskHome), false, 'the root itself is always kept');
    assert.equal(ignored(path.join(taskHome, 'sessions')), false);
    assert.equal(ignored(path.join(taskHome, 'sessions', '2026', '11', '01', 'rollout-x.jsonl')), false);
    assert.equal(ignored(path.join(taskHome, 'archived_sessions', 'rollout-y.jsonl')), false);
    assert.equal(ignored(path.join(taskHome, 'sessions', 'app', 'node_modules')), true);
    for (const runtime of ['state_5.sqlite', 'state_5.sqlite-shm', 'state_5.sqlite-wal', 'logs_2.sqlite', 'history.jsonl']) {
      assert.equal(ignored(path.join(taskHome, runtime)), true, `${runtime} is not a live source`);
    }
    assert.equal(ignored(path.join(taskHome, 'sqlite', 'state_5.sqlite-shm')), true);
    // A home whose transcript tree does not exist yet is recognised by its catalog.
    assert.equal(ignored(path.join(catalogOnly, 'state_5.sqlite-shm')), true);
    assert.equal(ignored(path.join(catalogOnly, 'sessions')), false);

    // A custom transcript tree and a directory of homes keep the generic policy,
    // even when that directory has its own `sessions` folder.
    const sessionsRoot = path.join(taskHome, 'sessions');
    const tasks = path.join(tmp, 'task');
    fs.mkdirSync(path.join(tasks, 'sessions'));
    const generic = watchIgnoreMatcher('codex', { customScanPaths: { codex: [sessionsRoot, tasks] } });
    assert.equal(generic(path.join(sessionsRoot, '2026', 'rollout-x.jsonl')), false);
    assert.equal(generic(path.join(tasks, 'other', 'codex-home', 'state_5.sqlite-shm')), false);
    assert.equal(generic(path.join(taskHome, 'sessions', '2026', 'rollout-x.jsonl')), false, 'nested homes stay live');
  } finally {
    os.homedir = originalHomedir;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('custom roots prune dependency and VCS trees without touching built-in roots', () => {
  const tmp = withTmpHome([path.join('.codex', 'sessions')]);
  const originalHomedir = os.homedir;
  const originalCodexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  os.homedir = () => tmp;
  try {
    const { watchIgnoreMatcher } = freshCollector();
    // #857: the custom root was a whole projects directory.
    const projects = path.join(tmp, 'projects');
    fs.mkdirSync(projects, { recursive: true });
    const ignored = watchIgnoreMatcher('codex', { customScanPaths: { codex: [projects] } });

    assert.equal(ignored(projects), false, 'the root itself is always kept');
    assert.equal(ignored(path.join(projects, 'agent', 'sessions', 'rollout.jsonl')), false);
    for (const pruned of ['node_modules', '.git', '.venv', '__pycache__']) {
      assert.equal(ignored(path.join(projects, 'app', pruned)), true, `${pruned} is pruned`);
      assert.equal(ignored(path.join(projects, 'app', pruned, 'deep', 'x.jsonl')), true, `below ${pruned} is pruned`);
    }

    // The built-in root beside it keeps its whole-tree contract.
    const builtIn = path.join(tmp, '.codex', 'sessions');
    assert.equal(ignored(path.join(builtIn, 'node_modules', 'x.jsonl')), false);

    // A custom root nested in a pruned directory is its own source and survives.
    const nested = path.join(projects, 'app', '.git', 'captured');
    fs.mkdirSync(nested, { recursive: true });
    const nestedIgnored = watchIgnoreMatcher('codex', { customScanPaths: { codex: [projects, nested] } });
    assert.equal(nestedIgnored(path.join(nested, 'rollout.jsonl')), false);
    assert.equal(nestedIgnored(path.join(projects, 'app', '.git', 'objects')), true);

    // A client naming its own built-in root as a custom path does not turn
    // that root into a pruned one.
    const duplicateIgnored = watchIgnoreMatcher('codex', { customScanPaths: { codex: [projects, builtIn] } });
    assert.equal(duplicateIgnored(path.join(builtIn, 'node_modules', 'x.jsonl')), false);
    assert.equal(duplicateIgnored(path.join(projects, 'node_modules')), true);

    // A directory that is a built-in root for any client keeps everything, even
    // where another client names it as a custom root.
    const sharedIgnored = watchIgnoreMatcher('codex,claude', { customScanPaths: { codex: [projects], claude: [builtIn] } });
    assert.equal(sharedIgnored(path.join(builtIn, 'node_modules', 'x.jsonl')), false);
    assert.equal(sharedIgnored(path.join(projects, 'node_modules')), true);
  } finally {
    os.homedir = originalHomedir;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity CLI polling counts overlapping summary parents and conversation roots once', () => {
  const tmp = withTmpHome([path.join('.gemini', 'antigravity-cli', 'conversations')]);
  try {
    const { openWatch, watchPathsForClients } = freshCollector();
    const conversations = path.join(tmp, '.gemini', 'antigravity-cli', 'conversations');
    for (let index = 0; index < 10001; index += 1) fs.writeFileSync(path.join(conversations, `${index}.db`), '');
    const options = { homeDir: tmp, env: {} };
    const dirs = watchPathsForClients('antigravity', options);
    assert.ok(dirs.includes(conversations));
    assert.ok(dirs.includes(path.dirname(conversations)));
    let opened = 0;
    const chokidar = { watch: () => { opened += 1; return {}; } };
    assert.doesNotThrow(() => openWatch(chokidar, { ...options, dirs, clients: 'antigravity', usePolling: true }));
    assert.equal(opened, 1);
    assert.throws(() => openWatch(chokidar, { ...options, dirs, clients: 'antigravity', usePolling: true, pollingEntryLimit: 10000 }), { code: 'watch-polling-limit' });
  } finally {
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the polling bound follows symlinked directories the way chokidar does', () => {
  const tmp = withTmpHome([]);
  try {
    const { openWatch } = freshCollector();
    const root = path.join(tmp, 'root');
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(elsewhere, { recursive: true });
    for (let index = 0; index < 10; index += 1) fs.writeFileSync(path.join(elsewhere, `f${index}`), '');
    const built = [];
    const chokidar = { watch: (dirs, options) => { built.push(options); return {}; } };
    const config = { dirs: [root], clients: 'claude', usePolling: true, pollingEntryLimit: 15 };

    // chokidar follows symlinks by default, so a link into a large tree counts
    // toward the bound like the tree itself.
    fs.symlinkSync(elsewhere, path.join(root, 'first'), 'junction');
    openWatch(chokidar, config);
    assert.equal(built.length, 1, 'one link into a 10-entry tree fits under 15');

    // chokidar dedupes links by their own path, not their target, so a second
    // alias of the same tree is a second tree to poll.
    fs.symlinkSync(elsewhere, path.join(root, 'second'), 'junction');
    assert.throws(() => openWatch(chokidar, config), { code: 'watch-polling-limit' });
    assert.equal(built.length, 1);

    // Native watching is not bounded here; the descriptor fallback covers it.
    openWatch(chokidar, { ...config, usePolling: false });
    assert.equal(built.length, 2);
  } finally {
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a symlink cycle ends the polling count instead of hanging it', () => {
  const tmp = withTmpHome([]);
  try {
    const { openWatch } = freshCollector();
    const root = path.join(tmp, 'root');
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(root, path.join(root, 'loop'), 'junction');
    const chokidar = { watch: () => ({}) };
    // Where the walk stops is the platform's symlink limit or the counter,
    // whichever comes first; either answer is acceptable, never returning is not.
    try {
      openWatch(chokidar, { dirs: [root], clients: 'claude', usePolling: true, pollingEntryLimit: 20000 });
    } catch (error) {
      assert.equal(error.code, 'watch-polling-limit');
    }
  } finally {
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CHOKIDAR_USEPOLLING cannot switch chokidar to polling around the bound', () => {
  const tmp = withTmpHome([]);
  const original = process.env.CHOKIDAR_USEPOLLING;
  try {
    const { openWatch, resolveWatchUsePolling } = freshCollector();
    const root = path.join(tmp, 'root');
    fs.mkdirSync(root, { recursive: true });
    for (let index = 0; index < 5; index += 1) fs.writeFileSync(path.join(root, `f${index}`), '');
    const built = [];
    const chokidar = { watch: (dirs, options) => { built.push(options); return {}; } };
    const config = { dirs: [root], clients: 'claude', usePolling: false, pollingEntryLimit: 3 };

    process.env.CHOKIDAR_USEPOLLING = 'true';
    // chokidar applies the variable after our options, so native was asked for
    // and polling is what would run.
    assert.throws(() => openWatch(chokidar, config), { code: 'watch-polling-limit' });
    assert.equal(built.length, 0);
    // Diagnostics must report the mode chokidar really runs, over our own
    // override as well.
    assert.equal(resolveWatchUsePolling(false, { CHOKIDAR_USEPOLLING: '1', TOKEN_MONITOR_WATCH_POLLING: '0' }), true);
    assert.equal(resolveWatchUsePolling(true, { CHOKIDAR_USEPOLLING: 'false' }), false);

    process.env.CHOKIDAR_USEPOLLING = '0';
    openWatch(chokidar, { ...config, usePolling: true });
    assert.equal(built.length, 1, 'turned off, a polling request over the limit runs native');
    assert.equal(built[0].usePolling, false);
    // A host that must not open native descriptors gets no watcher at all.
    assert.throws(
      () => openWatch(chokidar, { ...config, usePolling: true, requirePolling: true }),
      { code: 'watch-polling-unavailable' }
    );
    assert.equal(built.length, 1);

    // chokidar's variable outranks ours, so it can still permit what ours forbids.
    process.env.CHOKIDAR_USEPOLLING = '1';
    const originalOwn = process.env.TOKEN_MONITOR_WATCH_POLLING;
    process.env.TOKEN_MONITOR_WATCH_POLLING = '0';
    try {
      openWatch(chokidar, { ...config, pollingEntryLimit: 100, requirePolling: true });
      assert.equal(built.at(-1).usePolling, true);
    } finally {
      if (originalOwn === undefined) delete process.env.TOKEN_MONITOR_WATCH_POLLING;
      else process.env.TOKEN_MONITOR_WATCH_POLLING = originalOwn;
    }
  } finally {
    if (original === undefined) delete process.env.CHOKIDAR_USEPOLLING;
    else process.env.CHOKIDAR_USEPOLLING = original;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('custom Antigravity roots remain watchable without watching its self-sync cache', () => {
  const tmp = withTmpHome([]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  try {
    const { watchPathsForClients } = freshCollector();
    const customAntigravity = path.join(tmp, 'relocated', 'antigravity');
    fs.mkdirSync(customAntigravity, { recursive: true });

    const roots = watchPathsForClients('antigravity', {
      customScanPaths: { antigravity: [customAntigravity] }
    });
    assert.deepEqual(roots, [customAntigravity]);
  } finally {
    os.homedir = originalHomedir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the quit variant of stop() skips the watcher walk and leans on `stopped`', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  let closeCalls = 0;
  chokidar.watch = () => {
    const watcher = {
      on(event, handler) {
        if (event === 'all') watchHandler = handler;
        return watcher;
      },
      close() { closeCalls += 1; }
    };
    return watcher;
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  const collectorOptions = {
    clients: 'claude',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'test-device',
    agentVersion: 'test',
    intervalMs: 60 * 60 * 1000,
    watchEnabled: true,
    watchUsePolling: false,
    watchTriggersCollection: true,
    watchDebounceMs: 10,
    limitsEnabled: false,
    historyEnabled: false,
    anchorPersistenceEnabled: false
  };

  let replaced = null;
  let quitting = null;
  try {
    const { startCollector } = freshCollector();

    // A mode switch has to hand the same paths to a new watcher, so the old one
    // is really closed even though chokidar's close() walks the whole tree.
    const replacedUpdates = [];
    replaced = startCollector({ ...collectorOptions, onUpdate: () => replacedUpdates.push(1) });
    await waitForCondition(() => replacedUpdates.length === 1);
    assert.ok(watchHandler, 'watcher handler captured');
    replaced.stop();
    assert.equal(closeCalls, 1);

    // Quit teardown runs inline ahead of the exit, where that same walk reads as a
    // hang, so it is skipped and the OS reclaims the handles at exit instead.
    const quittingUpdates = [];
    quitting = startCollector({ ...collectorOptions, onUpdate: () => quittingUpdates.push(1) });
    await waitForCondition(() => quittingUpdates.length === 1);
    const spawnsBeforeStop = calls.length;
    quitting.stop({ skipCloseWatchers: true });
    assert.equal(closeCalls, 1, 'the quit path never walks the watch tree');

    // Leaving the watcher open is only safe because `stopped` severs it: an event
    // that lands in the gap before the process goes must not start another scan.
    watchHandler('change', path.join(tmp, '.claude', 'projects', 'demo.jsonl'));
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    assert.equal(calls.length, spawnsBeforeStop, 'a late event cannot spawn another scan');
    assert.equal(quittingUpdates.length, 1);
  } finally {
    if (replaced) {
      replaced.stop();
      await replaced.whenIdle();
    }
    if (quitting) {
      quitting.stop({ skipCloseWatchers: true });
      await quitting.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A watch event clears the pending debounce timer and re-arms a fresh window, so
// a source that changes more often than once per `watchDebounceMs` defers the
// watch tick until the interval fallback runs. `watchMaxWaitMs` caps the
// total deferral: once a storm has held the tick back for that long, the tick
// runs even though events are still arriving.
test('a watch-event storm faster than the debounce still ticks within the max-wait ceiling', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    }, 5);
    return child;
  });

  let handle = null;
  let storm = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 5000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchDebounceMs: 10,
      // Every other case here runs a 10ms debounce, so a ceiling left at its
      // 5000ms default would never come due inside the test's own timeout.
      watchMaxWaitMs: 50,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    // The startup tick is the interval one and says so. Every assertion below
    // counts only `watch:` reasons, so a tick from startup — or from the hourly
    // reconciliation — cannot stand in for a ceiling that never fired.
    await waitForCondition(() => updates.length === 1);
    assert.deepEqual(updates, ['interval']);
    assert.ok(watchHandler, 'watcher handler captured');

    // Events every 5ms, faster than the 10ms debounce: the un-ceilinged timer
    // is cleared and re-armed before it can ever come due.
    storm = setInterval(() => {
      if (watchHandler) watchHandler('change', '/fake/session.jsonl');
    }, 5);

    const watchTicks = () => updates.filter((reason) => reason.startsWith('watch:'));
    // Wide bound on purpose: this pins that the ceiling fires at all, not when.
    // The ceiling is 50ms and the window is 40x that, so CI scheduling noise on
    // Node 22 or 24 cannot decide the outcome.
    const ticked = await waitForCondition(() => watchTicks().length > 0, 2000)
      .then(() => true, () => false);
    clearInterval(storm);
    storm = null;

    assert.ok(
      ticked,
      `no watch tick in 2000ms of a 5ms event storm against a 50ms ceiling; reasons: ${updates.join(', ') || '(none)'}`
    );
    assert.ok(calls.length > 3, 'the ceiling tick spawned a scan');
  } finally {
    if (storm) clearInterval(storm);
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The ceiling bounds a storm and must not touch the ordinary path: one event
// with nothing behind it still waits out the whole debounce before it scans.
test('a single watch event still waits out the debounce and does not fire early', async () => {
  const tmp = withTmpHome([path.join('.claude', 'projects')]);
  const originalHomedir = os.homedir;
  os.homedir = () => tmp;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchHandler = null;
  chokidar.watch = () => ({
    on: (event, handler) => { if (event === 'all') watchHandler = handler; },
    close: () => {}
  });

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = withoutWindowedScan((_bin, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: () => {} };
    child.kill = () => {};
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ entries: [] })));
      child.emit('close', 0);
    }, 5);
    return child;
  });

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 5000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      // A 10ms debounce leaves no honest window to observe "not yet", so this
      // case runs a slower one. The ceiling sits above it, where a ceiling
      // floored at the debounce has to sit.
      watchDebounceMs: 120,
      watchMaxWaitMs: 400,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => updates.length === 1);
    assert.deepEqual(updates, ['interval']);
    assert.ok(watchHandler, 'watcher handler captured');

    const watchTicks = () => updates.filter((reason) => reason.startsWith('watch:'));
    watchHandler('change', '/fake/session.jsonl');
    // Well inside the 120ms debounce. Timers never fire early, so a short wait
    // here is a real observation rather than a race.
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    assert.equal(watchTicks().length, 0, 'a lone event scanned before its debounce elapsed');

    await waitForCondition(() => watchTicks().length > 0, 2000);
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher bounds omp and pi sessions to .jsonl transcripts', () => {
  const tmp = withTmpHome([
    path.join('.omp', 'agent', 'sessions', 'proj-a'),
    path.join('.pi', 'agent', 'sessions', 'proj-b')
  ]);
  try {
    const { watchIgnoreMatcher } = require('../../src/shared/watchPolicy');
    const ompDir = path.join(tmp, '.omp', 'agent', 'sessions', 'proj-a');
    const piDir = path.join(tmp, '.pi', 'agent', 'sessions', 'proj-b');
    fs.writeFileSync(path.join(ompDir, 'session.jsonl'), '{}\n');
    fs.writeFileSync(path.join(ompDir, 'blob.png'), 'png');
    fs.writeFileSync(path.join(piDir, 'session.jsonl'), '{}\n');
    fs.writeFileSync(path.join(piDir, 'cache.bin'), 'bin');

    const ignored = watchIgnoreMatcher('omp,pi', { homeDir: tmp, env: {} });
    assert.equal(typeof ignored, 'function');
    assert.equal(ignored(ompDir), false);
    assert.equal(ignored(path.join(ompDir, 'session.jsonl')), false);
    assert.equal(ignored(path.join(ompDir, 'blob.png')), true);
    assert.equal(ignored(piDir), false);
    assert.equal(ignored(path.join(piDir, 'session.jsonl')), false);
    assert.equal(ignored(path.join(piDir, 'cache.bin')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('custom Codex home prunes compressed .jsonl.zst archives while keeping live rollouts', () => {
  const tmp = withTmpHome([
    path.join('custom-codex', 'sessions', '2026', '10', '12'),
    path.join('custom-codex', 'archived_sessions')
  ]);
  try {
    const customCodex = path.join(tmp, 'custom-codex');
    fs.writeFileSync(path.join(customCodex, 'state_1.sqlite'), '');
    const liveFile = path.join(customCodex, 'sessions', '2026', '10', '12', 'rollout-live.jsonl');
    const zstFile = path.join(customCodex, 'sessions', '2026', '10', '12', 'rollout-old.jsonl.zst');
    const archivedZst = path.join(customCodex, 'archived_sessions', 'rollout-legacy.jsonl.zst');
    fs.writeFileSync(liveFile, '{}\n');
    fs.writeFileSync(zstFile, '');
    fs.writeFileSync(archivedZst, '');

    const { watchIgnoreMatcher } = require('../../src/shared/watchPolicy');
    const ignored = watchIgnoreMatcher('codex', {
      homeDir: tmp,
      env: {},
      customScanPaths: { codex: [customCodex] }
    });
    assert.equal(typeof ignored, 'function');
    assert.equal(ignored(liveFile), false);
    assert.equal(ignored(zstFile), true);
    assert.equal(ignored(archivedZst), true);
    assert.equal(ignored(path.join(customCodex, 'history.jsonl')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('watchIgnoreMatcher ancestor lookup matches linear prefix semantics across nested and sibling roots', () => {
  const tmp = withTmpHome([
    path.join('.opencode-data', 'storage', 'message', 'ses-1'),
    path.join('.omp', 'agent', 'sessions', 'ws'),
    path.join('custom-parent', 'node_modules', 'pkg'),
    path.join('custom-parent', 'sub', 'keep')
  ]);
  try {
    const { watchIgnoreMatcher } = require('../../src/shared/watchPolicy');
    const opencodeDir = path.join(tmp, '.opencode-data');
    const customParent = path.join(tmp, 'custom-parent');
    const ignored = watchIgnoreMatcher('opencode,omp,claude', {
      homeDir: tmp,
      env: { XDG_DATA_HOME: tmp },
      customScanPaths: { claude: [customParent] }
    });
    assert.equal(typeof ignored, 'function');
    // Watch roots themselves are never ignored; unrelated paths outside roots are never ignored.
    assert.equal(ignored(customParent), false);
    assert.equal(ignored(path.join(tmp, '.omp', 'agent', 'sessions')), false);
    assert.equal(ignored(path.parse(tmp).root), false);
    assert.equal(ignored(path.join(tmp, 'outside-everything.txt')), false);
    // Pruned vs accepted descendants under distinct roots.
    assert.equal(ignored(path.join(customParent, 'node_modules', 'pkg', 'index.js')), true);
    assert.equal(ignored(path.join(customParent, 'sub', 'keep', 'trace.jsonl')), false);
    assert.equal(ignored(path.join(tmp, '.omp', 'agent', 'sessions', 'ws', 'trace.jsonl')), false);
    assert.equal(ignored(path.join(tmp, '.omp', 'agent', 'sessions', 'ws', 'noise.tmp')), true);
    assert.equal(ignored(path.join(opencodeDir, 'unrelated.txt')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('custom Antigravity agy-sessions path does not break built-in Orca watch pruning or duplicate watch roots', () => {
  const orcaBase = path.join('Library', 'Application Support', 'orca');
  const slotDir = path.join(orcaBase, 'agy-sessions', 'slot-1');
  const tmp = withTmpHome([
    path.join(slotDir, 'conversations'),
    path.join(slotDir, 'brain'),
    path.join(slotDir, 'logs')
  ]);
  try {
    const orcaDir = path.join(tmp, orcaBase);
    const agySessionsDir = path.join(orcaDir, 'agy-sessions');
    const convDb = path.join(tmp, slotDir, 'conversations', 'c1.db');
    const summaryDb = path.join(tmp, slotDir, 'conversation_summaries.db');
    const brainNote = path.join(tmp, slotDir, 'brain', 'scratch.md');
    const logFile = path.join(tmp, slotDir, 'logs', 'app.log');
    fs.writeFileSync(convDb, '');
    fs.writeFileSync(summaryDb, '');
    fs.writeFileSync(brainNote, 'note');
    fs.writeFileSync(logFile, 'log');

    const { watchClientRootsForClients, watchIgnoreMatcher } = require('../../src/shared/watchPolicy');
    const opts = {
      homeDir: tmp,
      env: {},
      orcaUserDataDirs: [orcaDir],
      customScanPaths: { antigravity: [agySessionsDir] }
    };
    const roots = watchClientRootsForClients('antigravity', opts).antigravity || [];
    assert.equal(roots.includes(orcaDir), true, 'parent Orca root stays watched');
    assert.equal(roots.includes(agySessionsDir), false, 'redundant agy-sessions custom root is deduplicated');
    assert.equal(roots.includes(path.join(tmp, slotDir, 'conversations')), false, 'Orca-covered conversations subroot is deduplicated');
    assert.equal(roots.includes(path.join(tmp, slotDir)), false, 'Orca-covered summary subroot is deduplicated');

    const ignored = watchIgnoreMatcher('antigravity', opts);
    assert.equal(typeof ignored, 'function');
    assert.equal(ignored(convDb), false, 'conversation DB remains watched');
    assert.equal(ignored(summaryDb), false, 'summary DB remains watched');
    assert.equal(ignored(brainNote), true, 'brain artifacts remain pruned despite custom agy-sessions entry');
    assert.equal(ignored(logFile), true, 'slot logs remain pruned despite custom agy-sessions entry');

    // Persisting the parent Orca data directory itself as a custom scan path
    // must likewise keep built-in Orca pruning intact rather than dropping both
    // the built-in and custom policies.
    const parentIgnored = watchIgnoreMatcher('antigravity', {
      ...opts,
      customScanPaths: { antigravity: [orcaDir] }
    });
    assert.equal(typeof parentIgnored, 'function');
    assert.equal(parentIgnored(convDb), false, 'conversation DB stays watched with parent Orca custom path');
    assert.equal(parentIgnored(summaryDb), false, 'summary DB stays watched with parent Orca custom path');
    assert.equal(parentIgnored(brainNote), true, 'brain artifacts remain pruned with parent Orca custom path');
    assert.equal(parentIgnored(logFile), true, 'slot logs remain pruned with parent Orca custom path');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('non-senpi watch ticks do not rebuild watchers when senpi is tracked', async () => {
  const tmp = withTmpHome([
    path.join('.claude', 'projects'),
    path.join('.senpi', 'agent', 'sessions')
  ]);
  const originalHomedir = os.homedir;
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  os.homedir = () => tmp;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmp;

  const chokidar = require('../../src/shared/fileWatcher');
  const originalWatch = chokidar.watch;
  let watchCount = 0;
  chokidar.watch = () => {
    watchCount += 1;
    return { on() { return this; }, close() {} };
  };

  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const calls = [];
  childProcess.spawn = recordingSpawn(calls);

  let handle = null;
  try {
    const { startCollector } = freshCollector();
    const updates = [];
    handle = startCollector({
      clients: 'claude,senpi',
      allTimeSince: '2024-01-01',
      commandTimeoutMs: 5000,
      deviceId: 'test-device',
      agentVersion: 'test',
      intervalMs: 60 * 60 * 1000,
      watchEnabled: true,
      watchDebounceMs: 10,
      limitsEnabled: false,
      historyEnabled: false,
      onUpdate: (_summary, reason) => updates.push(reason)
    });

    await waitForCondition(() => updates.length === 1);
    const afterInitial = watchCount;
    assert.ok(afterInitial >= 1, 'initial full tick sets up watchers');

    // A new Senpi child tree appears on disk; a targeted claude watch tick must
    // not pay for setupWatchers() / senpiWatchSources() just because senpi is enabled.
    fs.mkdirSync(path.join(tmp, '.omo', 'agent', 'projects', 'p1', 'senpi-task', 'children'), { recursive: true });
    await handle.tick('watch:change:claude.jsonl', { todayOnly: true, targetClients: ['claude'] });
    await waitForCondition(() => updates.length === 2);
    assert.equal(watchCount, afterInitial, 'non-senpi watch tick must not trigger setupWatchers');

    // A targeted watch tick that includes senpi still refreshes watchers and picks up the new tree.
    await handle.tick('watch:change:senpi.jsonl', { todayOnly: true, targetClients: ['senpi'] });
    await waitForCondition(() => updates.length === 3);
    assert.equal(watchCount, afterInitial + 1, 'senpi watch tick still refreshes watchers');

    // An empty target set means the watch tick scans every tracked client. It
    // must refresh Senpi sources as well, even though no explicit target is listed.
    fs.mkdirSync(path.join(tmp, '.omo', 'agent', 'projects', 'p2', 'senpi-task', 'children'), { recursive: true });
    await handle.tick('watch:change:all.jsonl', { todayOnly: true, targetClients: [] });
    await waitForCondition(() => updates.length === 4);
    assert.equal(watchCount, afterInitial + 2, 'all-client watch tick must refresh Senpi watchers');
  } finally {
    if (handle) {
      handle.stop();
      await handle.whenIdle();
    }
    childProcess.spawn = originalSpawn;
    chokidar.watch = originalWatch;
    os.homedir = originalHomedir;
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    delete require.cache[collectorPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

for (const [timeoutMs, budget] of [[undefined, 25_000], [12_000, 7_000], [4_000, 2_000], [2, 1]]) {
  test(`Antigravity reserves checkpoint time under a ${timeoutMs ?? 'default'} ms timeout`, async t => {
    const homeDir = withTmpHome([path.join('.gemini', 'antigravity')]);
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const { createAntigravitySelfSync } = require('../../src/shared/providers/antigravity/selfSync');
    const { createSelfSyncThrottle } = require('../../src/shared/selfSyncThrottle');
    const selfSyncThrottle = createSelfSyncThrottle();
    const { maybeSyncAntigravity } = createAntigravitySelfSync({
      selfSyncThrottle, tokscaleCommand: () => ({ bin: 'node', prefixArgs: ['bin.js'], env: {} })
    });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = t.mock.fn(() => true);
    const spawn = t.mock.method(require('node:child_process'), 'spawn', () => child);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sync = maybeSyncAntigravity('antigravity', null, homeDir, { timeoutMs });
    const args = spawn.mock.calls[0].arguments[1];
    t.mock.timers.tick((timeoutMs ?? 30_000) - 1);
    child.emit('close', 0);
    assert.equal(await sync, true);
    assert.equal(child.kill.mock.callCount(), 0);
    assert.deepEqual(args, ['bin.js', 'antigravity', 'sync', '--budget-ms', String(budget)]);
    assert.equal(selfSyncThrottle.syncStatus('antigravity').state, 'ok');
  });
}
