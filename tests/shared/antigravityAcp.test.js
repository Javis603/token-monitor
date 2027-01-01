'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, once } = require('node:events');
const { clientSourceRoots } = require('../../src/shared/clientSources');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const {
  discoverAntigravityAcpPaths,
  discoverOrcaOpenCodeDataDirs,
  ANTIGRAVITY_ACP_SOURCE_ID
} = require('../../src/shared/providers/antigravity/acpPaths');
const { clientSourceChecks, visibleDiagnosticRoots } = require('../../src/shared/clientSourceObservations');
const { antigravityDataPresent } = require('../../src/shared/providers/antigravity/selfSync');
const { tokscaleExtraDirsEnv } = require('../../src/shared/customScanPaths');
const { deriveClientHealth, startCollector } = require('../../src/shared/collector');
const { normalizeClientHealth } = require('../../src/shared/clientHealth');
const { clientHealthDetail } = require('../../src/electron/renderer/clientHealthPresentation');
const {
  watchClientRootsForClients, watchAttributionRootsForClients, watchIgnoreMatcher,
  clientsForWatchPath, selfSyncSourceRootsForClients, isSelfWatchSqliteSidecarEvent
} = require('../../src/shared/watchPolicy');

installInProcessWatchHost(test);

function fixture(t) {
  // Use the same long, real paths the Windows watcher emits for temp roots.
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-t3-acp-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const env = { T3CODE_HOME: '~/t3 profiles' };
  const addProfile = (profile, create = true) => {
    const dir = path.join(homeDir, 't3 profiles', 'userdata', 'providers', 'antigravity', profile, 'antigravity-acp', 'conversations');
    if (create) fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { homeDir, env, addProfile };
}

test('a Gemini home alias does not duplicate the extension roots', t => {
  const { homeDir } = fixture(t);
  const base = path.join(homeDir, '.gemini');
  const link = path.join(homeDir, 'alias');
  fs.mkdirSync(base);
  fs.symlinkSync(base, link, 'junction');
  for (const value of [base + path.sep, link]) {
    const options = { homeDir, env: { GEMINI_CLI_HOME: value } };
    const roots = clientSourceRoots('antigravity', options).antigravity;
    assert.equal(roots.filter(root => root.id === 'antigravity-extension-data').length, 3);
  }
});

test('Insiders and relocated extension databases refresh local usage without triggering desktop sync', t => {
  const { homeDir, env } = fixture(t);
  const custom = path.join(homeDir, 'custom');
  const options = { homeDir, env: { ...env, GEMINI_CLI_HOME: custom } };
  const dirs = [
    path.join(homeDir, '.gemini', 'antigravity-insiders', 'conversations'),
    path.join(custom, 'antigravity', 'conversations'),
    path.join(custom, 'antigravity-ide', 'conversations'),
    path.join(custom, 'antigravity-insiders', 'conversations')
  ];
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  const watched = watchClientRootsForClients('antigravity', options).antigravity;
  const ignore = watchIgnoreMatcher('antigravity', options);
  for (const dir of dirs) {
    assert.ok(watched?.includes(dir));
    assert.equal(ignore(path.join(dir, 'chat.db-wal')), false);
  }
  assert.deepEqual(selfSyncSourceRootsForClients('antigravity', options), {});
  assert.ok(clientSourceChecks('antigravity', options).antigravity.some(check =>
    check.id === 'antigravity-extension-data' && check.exists));
});

test('an Insiders install permits a scheduled sync on macOS only', t => {
  const { homeDir } = fixture(t);
  assert.equal(antigravityDataPresent(homeDir, 'darwin'), false);
  fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity-insiders'), { recursive: true });
  assert.equal(antigravityDataPresent(homeDir, 'darwin'), true);
  assert.equal(antigravityDataPresent(homeDir, 'linux'), false);
  assert.equal(antigravityDataPresent(homeDir, 'win32'), false);
});

test('extension conversations created after startup are attributed without admitting sibling databases', t => {
  const { homeDir, env } = fixture(t);
  const custom = path.join(homeDir, 'custom');
  const options = { homeDir, env: { ...env, GEMINI_CLI_HOME: custom } };
  const parents = [
    path.join(homeDir, '.gemini', 'antigravity-insiders'),
    path.join(custom, 'antigravity'),
    path.join(custom, 'antigravity-ide'),
    path.join(custom, 'antigravity-insiders')
  ];
  for (const parent of parents) fs.mkdirSync(parent, { recursive: true });
  const roots = watchClientRootsForClients('antigravity', options);
  const attribution = watchAttributionRootsForClients('antigravity', roots, options);
  const ignore = watchIgnoreMatcher('antigravity', options);
  const clients = file => clientsForWatchPath(file, attribution, { antigravity: ignore });
  for (const parent of parents) {
    const dir = path.join(parent, 'conversations');
    assert.ok(roots.antigravity.includes(parent));
    assert.ok(!roots.antigravity.includes(dir));
    fs.mkdirSync(dir);
    assert.equal(ignore(dir), false);
    for (const name of ['chat.db', 'chat.db-wal']) {
      assert.deepEqual(clients(path.join(dir, name)), ['antigravity']);
    }
    assert.deepEqual(clients(path.join(dir, 'chat.db-shm')), []);
    assert.deepEqual(clients(path.join(parent, 'unrelated.db')), []);
    assert.deepEqual(clients(path.join(parent, 'conversation_summaries.db-wal')), ['antigravity']);
  }
});

test('ACP discovers only conversation directories, watches database updates, and keeps the Tools source count independent', t => {
  const { addProfile, ...options } = fixture(t);
  assert.deepEqual(discoverAntigravityAcpPaths(options), []);
  const second = addProfile('second');
  const first = addProfile('first');
  const invalid = addProfile('invalid', false);
  fs.mkdirSync(path.dirname(invalid), { recursive: true });
  fs.writeFileSync(invalid, '');
  assert.deepEqual(discoverAntigravityAcpPaths(options), [first, second]);
  const sources = visibleDiagnosticRoots('antigravity', options).antigravity;
  assert.deepEqual(sources.filter(source => source.id === ANTIGRAVITY_ACP_SOURCE_ID).map(source => source.dir), [first, second]);
  const checks = clientSourceChecks('antigravity', options);
  const health = normalizeClientHealth(deriveClientHealth('antigravity', { clients: { antigravity: 10 } }, { sourceChecks: checks }));
  assert.equal(health.clients.antigravity.overall, 'healthy');
  assert.ok(health.clients.antigravity.source.checks.some(check => check.id === ANTIGRAVITY_ACP_SOURCE_ID));
  const sourceGroup = clientHealthDetail(health, 'antigravity').groups[0];
  assert.equal(sourceGroup.checkedCount, checks.antigravity.length - 1);
  assert.equal(sourceGroup.detectedCount, checks.antigravity.filter(check => check.exists).length - 1);
  assert.ok(!sourceGroup.checks.some(check => check.id === ANTIGRAVITY_ACP_SOURCE_ID));

  const roots = watchClientRootsForClients('antigravity', options);
  assert.ok(roots.antigravity.includes(first));
  assert.ok(!selfSyncSourceRootsForClients('antigravity', options).antigravity?.includes(first));
  const attribution = watchAttributionRootsForClients('antigravity', roots, options);
  const ignore = watchIgnoreMatcher('antigravity', options);
  const wal = path.join(first, 'session.db-wal');
  assert.deepEqual(clientsForWatchPath(wal, attribution, { antigravity: ignore }), ['antigravity']);
  assert.equal(isSelfWatchSqliteSidecarEvent(path.join(first, 'session.db-shm'), roots), true);
  assert.ok(!watchClientRootsForClients('codex', options).antigravity);
});

test('automatically discovered ACP roots overlap safely with manually configured paths', t => {
  const { addProfile, homeDir, env } = fixture(t);
  const first = addProfile('first');
  const child = path.join(first, 'nested');
  fs.mkdirSync(child);
  const parent = path.dirname(first);
  const options = { home: homeDir, env, antigravityAcpPaths: [first] };
  const cliRoots = manual => tokscaleExtraDirsEnv({ antigravity: manual }, '', options)
    .split(',').filter(entry => entry.startsWith('antigravity-cli:'));
  assert.deepEqual(cliRoots([]), []);
  assert.deepEqual(cliRoots([first, child]), []);
  assert.deepEqual(cliRoots([parent]), [`antigravity-cli:${parent}`]);

  const extension = path.join(homeDir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(path.dirname(extension), { recursive: true });
  fs.symlinkSync(first, extension, 'junction');
  assert.deepEqual(cliRoots([first]), []);
  assert.deepEqual(cliRoots([]), []);
});

test('Orca ACP discovers the platform profile and watches it under Antigravity', t => {
  const { addProfile, homeDir, env } = fixture(t);
  const t3 = addProfile('first');
  const roaming = path.join(homeDir, 'redirected AppData');
  const xdgConfig = path.join(homeDir, 'xdg');
  const orcaDir = root => {
    const dir = path.join(root, 'agy-sessions', 'slot-1', 'conversations');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const mac = orcaDir(path.join(homeDir, 'Library', 'Application Support', 'orca'));
  const win = orcaDir(path.join(roaming, 'orca'));
  const linux = orcaDir(path.join(xdgConfig, 'orca'));
  const custom = orcaDir(path.join(homeDir, 'custom Orca'));
  const windowsOptions = { homeDir, platform: 'win32', env: { ...env, APPDATA: roaming } };
  const linuxOptions = { homeDir, platform: 'linux', env: { ...env, XDG_CONFIG_HOME: xdgConfig } };

  assert.deepEqual(discoverAntigravityAcpPaths({ homeDir, env, platform: 'darwin' }), [t3, mac]);
  assert.deepEqual(discoverAntigravityAcpPaths(windowsOptions), [t3, mac, win]);
  assert.deepEqual(discoverAntigravityAcpPaths(linuxOptions), [t3, mac, linux]);
  assert.deepEqual(discoverAntigravityAcpPaths({
    ...linuxOptions, env: { ...linuxOptions.env, ORCA_USER_DATA_PATH: path.join(homeDir, 'custom Orca') }
  }), [t3, mac, linux, custom]);

  const roots = watchClientRootsForClients('antigravity', windowsOptions);
  assert.ok(roots.antigravity.includes(path.join(roaming, 'orca')), 'parent Orca root covers nested slot conversations');
  assert.ok(!roots.antigravity.includes(win), 'Orca-covered slot subroot is not duplicated as a separate watch root');
  const sources = visibleDiagnosticRoots('antigravity', windowsOptions).antigravity;
  assert.deepEqual(sources.filter(source => source.id === ANTIGRAVITY_ACP_SOURCE_ID).map(source => source.dir), [t3, mac, win]);
  const attribution = watchAttributionRootsForClients('antigravity', roots, windowsOptions);
  const ignore = watchIgnoreMatcher('antigravity', windowsOptions);
  for (const wal of [path.join(mac, 'session.db-wal'), path.join(win, 'session.db-wal'), path.join(path.dirname(win), 'conversation_summaries.db-wal')]) {
    assert.deepEqual(clientsForWatchPath(wal, attribution, { antigravity: ignore }), ['antigravity']);
  }
  assert.equal(ignore(path.join(win, 'chat.db-shm')), true);
  assert.equal(ignore(path.join(path.dirname(win), 'brain', 'attachment.db')), true);
  assert.equal(ignore(path.join(roaming, 'orca', 'unrelated.db')), true);
});

test('native T3 and Orca roots stay out of extra dirs, including relocated paths with commas', t => {
  const { addProfile, homeDir, env } = fixture(t);
  const t3 = addProfile('primary');
  const custom = path.join(homeDir, 'Orca, custom');
  const standard = path.join(homeDir, '.config', 'orca');
  const slot = root => path.join(root, 'agy-sessions', 'slot', 'conversations');
  for (const dir of [standard, custom]) fs.mkdirSync(slot(dir), { recursive: true });
  const options = { homeDir, env: { ...env, ORCA_USER_DATA_PATH: custom } };
  const paths = discoverAntigravityAcpPaths(options);
  assert.deepEqual(paths, [t3, slot(standard), slot(custom)]);
  assert.deepEqual(discoverAntigravityAcpPaths({ ...options, useEnvRoot: false }), [slot(standard)]);
  const roots = watchClientRootsForClients('antigravity', options).antigravity;
  assert.ok(roots.includes(t3), 'non-Orca T3 ACP root stays watched directly');
  assert.ok(roots.includes(standard) && roots.includes(custom), 'Orca roots cover their nested slot conversations');
  assert.ok(!roots.includes(slot(standard)) && !roots.includes(slot(custom)), 'Orca-covered slots are not duplicated as watch roots');
  assert.equal(watchIgnoreMatcher('antigravity', options)(path.join(slot(custom), 'a.db-wal')), false);
  const args = { home: homeDir, env: options.env, antigravityAcpPaths: paths };
  assert.equal(tokscaleExtraDirsEnv({}, 'claude:/inherited', args), 'claude:/inherited');
  const manual = path.join(homeDir, 'manual');
  assert.deepEqual(tokscaleExtraDirsEnv({ antigravity: [slot(standard), manual] }, '', args)
    .split(',').filter(value => value.startsWith('antigravity-cli:')), [`antigravity-cli:${manual}`]);
});

test('ACP watches a profile with a comma without sending it through the extra-dir transport', t => {
  const { addProfile, ...options } = fixture(t);
  const dir = addProfile('one,two');
  const discovered = discoverAntigravityAcpPaths(options);
  assert.deepEqual(discovered, [dir]);
  assert.ok(watchClientRootsForClients('antigravity', options).antigravity.includes(dir));
  assert.equal(tokscaleExtraDirsEnv({}, '', { antigravityAcpPaths: discovered }), '');
});

test('an Orca slot under a shared catalog root refreshes all windows and History', async t => {
  const { homeDir } = fixture(t);
  const orcaRoot = path.join(homeDir, 'orca');
  // The watch host must use the collector's resolved Orca root when their
  // platform options differ.
  const options = process.platform === 'linux'
    ? { homeDir, platform: 'win32', env: { APPDATA: homeDir, ANTIGRAVITY_HOME: orcaRoot } }
    : { homeDir, platform: 'linux', env: { XDG_CONFIG_HOME: homeDir, ANTIGRAVITY_HOME: orcaRoot } };
  const sessions = path.join(orcaRoot, 'agy-sessions');
  const first = path.join(sessions, 'first', 'conversations');
  const second = path.join(sessions, 'second', 'conversations');
  fs.mkdirSync(first, { recursive: true });
  const chokidar = require('../../src/shared/fileWatcher');
  const watcher = new EventEmitter();
  watcher.close = async () => {};
  let watchDirs;
  let ignored;
  t.mock.method(chokidar, 'watch', (dirs, options) => {
    watchDirs = dirs;
    ignored = options.ignored;
    return watcher;
  });
  const updates = new EventEmitter();
  const scans = [];
  const graphs = [];
  const errors = [];
  const runtime = startCollector({
    ...options,
    clients: 'antigravity',
    allTimeSince: '2024-01-01',
    anchorPersistenceEnabled: false,
    dailyHistoryArchiveEnabled: false,
    watchEnabled: true,
    watchDebounceMs: 100,
    sessionActivityPolling: false,
    intervalMs: 3600000,
    pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} },
    runTokscale: async ({ flags, antigravityAcpPaths }) => {
      scans.push([flags, antigravityAcpPaths]);
      return { entries: [] };
    },
    runGraph: async ({ antigravityAcpPaths }) => {
      graphs.push(antigravityAcpPaths);
      return { contributions: [] };
    },
    onUpdate: (_summary, reason) => {
      if (reason.startsWith('watch:')) updates.emit('watch');
    },
    onError: error => errors.push(error)
  });
  try {
    await runtime.whenIdle();
    assert.equal(scans.length, 3);
    assert.ok(watchDirs.includes(orcaRoot), 'Orca root is watched before its new slot exists');
    fs.mkdirSync(second, { recursive: true });
    const chat = path.join(second, 'chat.db');
    fs.writeFileSync(chat, 'fixture');
    for (const entry of [sessions, path.dirname(second), second, chat]) assert.equal(ignored?.(entry), false);
    assert.equal(ignored?.(path.join(path.dirname(second), 'brain', 'attachment.db')), true);
    const nextScan = once(updates, 'watch', { signal: AbortSignal.timeout(8000) });
    watcher.emit('all', 'add', chat);
    await nextScan;
    await runtime.whenIdle();
    assert.deepEqual(errors, []);
    assert.deepEqual(scans.slice(3), [
      [['--today'], [first, second]], [['--month'], [first, second]], [['--since', '2024-01-01'], [first, second]]
    ]);
    assert.deepEqual(graphs, [[first], [first, second]]);
  } finally {
    runtime.stop();
    await runtime.whenIdle();
  }
});

test('redirected Windows HOME keeps scanner roots distinct from profile-only ACP paths', () => {
  const home = 'C:\\Users\\alice';
  const env = { HOME: 'D:\\data', APPDATA: home + '\\AppData\\Roaming' };
  const options = { platform: 'win32', homeDir: home, env };
  const { additionalAntigravityExtensionDirs } = require('../../src/shared/customScanPaths');
  const extension = (base, name) => path.win32.join(base, '.gemini', name, 'conversations');
  const stable = extension(env.HOME, 'antigravity');
  const ide = extension(env.HOME, 'antigravity-ide');
  const insiders = extension(env.HOME, 'antigravity-insiders');
  assert.deepEqual(additionalAntigravityExtensionDirs(options), [stable, ide, insiders]);
  assert.deepEqual(additionalAntigravityExtensionDirs({ ...options, useEnvRoot: false }),
    [extension(home, 'antigravity-ide'), extension(home, 'antigravity-insiders')]);
  const t3 = base => path.win32.join(base, '.t3', 'userdata', 'providers', 'antigravity', 'one', 'antigravity-acp', 'conversations');
  const orca = base => path.win32.join(base, 'orca', 'agy-sessions', 'one', 'conversations');
  const orcaChat = base => path.win32.join(base, 'orca', 'antigravity-chat', 'one', 'conversations');
  const directAcp = base => path.win32.join(base, '.gemini', 'antigravity-acp', 'conversations');
  const profile = t3(home);
  const profileDirectAcp = directAcp(home);
  const antigravityAcpPaths = [
    directAcp(env.HOME),
    t3(env.HOME),
    orca(env.APPDATA),
    orcaChat(env.APPDATA),
    profile,
    profileDirectAcp,
    orca(home + '\\.config')
  ];
  const args = { ...options, home, antigravityAcpPaths };
  const parent = path.win32.dirname(profile);
  assert.equal(tokscaleExtraDirsEnv({ antigravity: [parent] }, '', { ...args, antigravityAcpPaths: [profile] }),
    `antigravity:${parent},antigravity-cli:${parent}`);
  assert.equal(tokscaleExtraDirsEnv({ antigravity: [insiders, ide, profile] }, '', args),
    [
      `antigravity:${insiders}`,
      `antigravity:${ide}`,
      `antigravity:${profile}`,
      `antigravity-cli:${profile}`,
      `antigravity-cli:${profileDirectAcp}`,
      `antigravity-cli:${orca(home + '\\.config')}`
    ].join(','));
});

test('standalone antigravity-acp conversations follow GEMINI_CLI_HOME and avoid duplicate CLI legs', t => {
  const { homeDir, env } = fixture(t);
  const defaultAcp = path.join(homeDir, '.gemini', 'antigravity-acp', 'conversations');
  const customGemini = path.join(homeDir, 'custom-gemini');
  const customAcp = path.join(customGemini, 'antigravity-acp', 'conversations');
  fs.mkdirSync(defaultAcp, { recursive: true });
  fs.mkdirSync(customAcp, { recursive: true });

  assert.deepEqual(discoverAntigravityAcpPaths({ homeDir, env }), [defaultAcp]);
  assert.deepEqual(discoverAntigravityAcpPaths({ homeDir, env: { ...env, GEMINI_CLI_HOME: '   ' } }), [defaultAcp]);
  const customOptions = { homeDir, env: { ...env, GEMINI_CLI_HOME: customGemini } };
  assert.deepEqual(discoverAntigravityAcpPaths(customOptions), [customAcp]);
  assert.deepEqual(discoverAntigravityAcpPaths({ ...customOptions, useEnvRoot: false }), [defaultAcp]);
  if (process.platform !== 'win32') {
    const trailingSpaceGemini = `${customGemini} `;
    const trailingSpaceAcp = path.join(trailingSpaceGemini, 'antigravity-acp', 'conversations');
    fs.mkdirSync(trailingSpaceAcp, { recursive: true });
    assert.deepEqual(
      discoverAntigravityAcpPaths({ homeDir, env: { ...env, GEMINI_CLI_HOME: trailingSpaceGemini } }),
      [trailingSpaceAcp]
    );
  }

  const roots = watchClientRootsForClients('antigravity', customOptions);
  assert.ok(roots.antigravity.includes(customAcp));
  const attribution = watchAttributionRootsForClients('antigravity', roots, customOptions);
  const ignore = watchIgnoreMatcher('antigravity', customOptions);
  assert.deepEqual(clientsForWatchPath(path.join(customAcp, 'chat.db-wal'), attribution, { antigravity: ignore }), ['antigravity']);
  assert.deepEqual(
    clientsForWatchPath(path.join(path.dirname(customAcp), 'conversation_summaries.db-wal'), attribution, { antigravity: ignore }),
    ['antigravity']
  );
  assert.equal(ignore(path.join(customAcp, 'chat.db-shm')), true);
  assert.equal(tokscaleExtraDirsEnv({ antigravity: [customAcp] }, '', {
    home: homeDir, env: customOptions.env, antigravityAcpPaths: [customAcp]
  }), `antigravity:${customAcp}`);
});

test('Orca antigravity-chat and managed OpenCode accounts discover and attribute cleanly without overlap', t => {
  const { homeDir } = fixture(t);
  const orcaRoot = path.join(homeDir, 'custom-orca');
  const chatDir = path.join(orcaRoot, 'antigravity-chat', 'slot-1', 'conversations');
  const openCodeDir = path.join(orcaRoot, 'managed-data-accounts', 'opencode', 'acct-1', 'data', 'opencode');
  fs.mkdirSync(chatDir, { recursive: true });
  fs.mkdirSync(openCodeDir, { recursive: true });
  const options = { homeDir, env: { ORCA_USER_DATA_PATH: orcaRoot } };

  assert.deepEqual(discoverAntigravityAcpPaths(options), [chatDir]);
  assert.deepEqual(discoverOrcaOpenCodeDataDirs(options), [openCodeDir]);
  assert.ok(clientSourceChecks('opencode', options).opencode.some(check => check.id === 'opencode-data' && check.exists));

  const roots = watchClientRootsForClients('antigravity,opencode', options);
  assert.ok(roots.antigravity.includes(orcaRoot));
  assert.ok(!roots.antigravity.includes(chatDir), 'Orca-covered antigravity-chat slot is not duplicated as a separate watch root');
  assert.ok(roots.opencode.includes(orcaRoot));
  assert.ok(roots.opencode.includes(openCodeDir));

  const attribution = watchAttributionRootsForClients('antigravity,opencode', roots, options);
  const ignoreByClient = {
    antigravity: watchIgnoreMatcher('antigravity', options),
    opencode: watchIgnoreMatcher('opencode', options)
  };
  const sharedIgnore = watchIgnoreMatcher('antigravity,opencode', options);

  const newChatWal = path.join(orcaRoot, 'antigravity-chat', 'slot-2', 'conversations', 'chat.db-wal');
  const newChatSummaryWal = path.join(orcaRoot, 'antigravity-chat', 'slot-2', 'conversation_summaries.db-wal');
  const newOpenCodeDb = path.join(orcaRoot, 'managed-data-accounts', 'opencode', 'acct-2', 'data', 'opencode', 'opencode.db-wal');
  const newOpenCodeLegacy = path.join(orcaRoot, 'managed-data-accounts', 'opencode', 'acct-2', 'data', 'opencode', 'storage', 'message', 'sess', 'msg.json');

  for (const file of [newChatWal, newChatSummaryWal, newOpenCodeDb, newOpenCodeLegacy]) {
    assert.equal(sharedIgnore(file), false, `shared watcher admits ${file}`);
  }
  assert.deepEqual(clientsForWatchPath(newChatWal, attribution, ignoreByClient), ['antigravity']);
  assert.deepEqual(clientsForWatchPath(newChatSummaryWal, attribution, ignoreByClient), ['antigravity']);
  assert.deepEqual(clientsForWatchPath(newOpenCodeDb, attribution, ignoreByClient), ['opencode']);
  assert.deepEqual(clientsForWatchPath(newOpenCodeLegacy, attribution, ignoreByClient), ['opencode']);

  // Pruned files never trigger either client.
  for (const ignoredPath of [
    path.join(orcaRoot, 'antigravity-chat', 'slot-2', 'conversations', 'chat.db-shm'),
    path.join(orcaRoot, 'antigravity-chat', 'slot-2', 'brain', 'attachment.db'),
    path.join(orcaRoot, 'managed-data-accounts', 'opencode', 'acct-2', 'data', 'opencode', 'opencode.db-shm'),
    path.join(orcaRoot, 'managed-data-accounts', 'opencode', 'acct-2', 'config', 'settings.json'),
    path.join(orcaRoot, 'managed-data-accounts', 'claude', 'acct-1', 'data', 'opencode', 'opencode.db'),
    path.join(orcaRoot, 'unrelated.db')
  ]) {
    assert.equal(sharedIgnore(ignoredPath), true, `shared watcher prunes ${ignoredPath}`);
    assert.deepEqual(clientsForWatchPath(ignoredPath, attribution, ignoreByClient), []);
  }
});
