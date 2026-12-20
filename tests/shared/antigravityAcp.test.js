'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, once } = require('node:events');
const { clientSourceRoots } = require('../../src/shared/clientSources');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { discoverAntigravityAcpPaths, ANTIGRAVITY_ACP_SOURCE_ID } = require('../../src/shared/providers/antigravity/acpPaths');
const { clientSourceChecks, visibleDiagnosticRoots } = require('../../src/shared/clientSourceObservations');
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
    assert.equal(roots.filter(root => root.id === 'antigravity-extension-data').length, 2);
  }
});

test('Insiders and relocated extension databases refresh local usage without triggering desktop sync', t => {
  const { homeDir, env } = fixture(t);
  const custom = path.join(homeDir, 'custom');
  const options = { homeDir, env: { ...env, GEMINI_CLI_HOME: custom } };
  const dirs = [
    path.join(homeDir, '.gemini', 'antigravity-insiders', 'conversations'),
    path.join(custom, 'antigravity', 'conversations'),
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

test('extension conversations created after startup are attributed without admitting sibling databases', t => {
  const { homeDir, env } = fixture(t);
  const custom = path.join(homeDir, 'custom');
  const options = { homeDir, env: { ...env, GEMINI_CLI_HOME: custom } };
  const parents = [
    path.join(homeDir, '.gemini', 'antigravity-insiders'),
    path.join(custom, 'antigravity'),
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

test('an additive Orca slot under a shared catalog root stays on targeted Today while removal reconciles all windows and History', async t => {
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
    // Adding a live Orca slot preserves the anchor and scans only --today with the new slot included.
    assert.deepEqual(scans.slice(3), [
      [['--today'], [first, second]]
    ]);
    assert.deepEqual(graphs, [[first]]);

    // Removing a slot is non-additive and still invalidates the anchor to reconcile all windows and History.
    fs.rmSync(second, { recursive: true, force: true });
    const removeScan = once(updates, 'watch', { signal: AbortSignal.timeout(8000) });
    watcher.emit('all', 'unlink', chat);
    await removeScan;
    await runtime.whenIdle();
    assert.deepEqual(errors, []);
    assert.deepEqual(scans.slice(4), [
      [['--today'], [first]], [['--month'], [first]], [['--since', '2024-01-01'], [first]]
    ]);
    assert.deepEqual(graphs, [[first], [first]]);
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
  const insiders = extension(env.HOME, 'antigravity-insiders');
  assert.deepEqual(additionalAntigravityExtensionDirs(options), [stable, insiders]);
  assert.deepEqual(additionalAntigravityExtensionDirs({ ...options, useEnvRoot: false }),
    [extension(home, 'antigravity-insiders')]);
  const t3 = base => path.win32.join(base, '.t3', 'userdata', 'providers', 'antigravity', 'one', 'antigravity-acp', 'conversations');
  const orca = base => path.win32.join(base, 'orca', 'agy-sessions', 'one', 'conversations');
  const profile = t3(home);
  const antigravityAcpPaths = [t3(env.HOME), orca(env.APPDATA), profile, orca(home + '\\.config')];
  const args = { ...options, home, antigravityAcpPaths };
  const parent = path.win32.dirname(profile);
  assert.equal(tokscaleExtraDirsEnv({ antigravity: [parent] }, '', { ...args, antigravityAcpPaths: [profile] }),
    `antigravity:${parent},antigravity-cli:${parent}`);
  assert.equal(tokscaleExtraDirsEnv({ antigravity: [insiders, profile] }, '', args),
    [`antigravity:${insiders}`, `antigravity:${profile}`, `antigravity-cli:${profile}`, `antigravity-cli:${orca(home + '\\.config')}`].join(','));
});
