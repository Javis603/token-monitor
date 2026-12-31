'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, once } = require('node:events');
const { installInProcessWatchHost } = require('../helpers/watchHost');
const { discoverKettuSources, kettuPathsFor } = require('../../src/shared/kettuPaths');
const { tokscaleExtraDirsEnv } = require('../../src/shared/customScanPaths');
const { clientSourceRoots, collectUsageOnce, configFingerprint, startCollector } = require('../../src/shared/collector');
const {
  watchClientRootsForClients, watchAttributionRootsForClients, watchIgnoreMatcher, clientsForWatchPath, selfSyncSourceRootsForClients
} = require('../../src/shared/watchPolicy');

installInProcessWatchHost(test);
const clients = 'antigravity,claude,codex,codebuddy,dsh';
const conversations = '.gemini/antigravity-cli/conversations';

function fixture(t, platform = process.platform) {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-kettu-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const mkdir = (...parts) => {
    const dir = path.join(homeDir, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const env = { APPDATA: path.join(homeDir, 'roaming'), XDG_CONFIG_HOME: path.join(homeDir, 'xdg') };
  const settings = path.join(mkdir(platform === 'win32' ? 'roaming' : platform === 'darwin'
    ? 'Library/Application Support' : 'xdg', 'Kettu'), 'settings.json');
  const save = (addedAgents, agents = {}) => fs.writeFileSync(settings, JSON.stringify({ agents, addedAgents }));
  const options = { homeDir, platform, env };
  const roots = (id, ...parts) => mkdir('.kettu', 'agents', id, ...parts);
  const discover = () => discoverKettuSources(clients, options).paths;
  return { options, mkdir, roots, settings, save, discover };
}

test('Kettu discovers only supported session trees and keeps usage probes and temporary copies out of scans', t => {
  const { options, roots, discover } = fixture(t);
  const agy = roots('antigravity~one', conversations);
  const sessions = roots('codex~two', 'sessions');
  const archived = roots('codex~two', 'archived_sessions');
  const projects = roots('claude-code~three', 'projects');
  const transcripts = roots('claude-code~three', 'transcripts');
  const buddy = roots('codebuddy~four', 'projects');
  const dsh = roots('deepseek~five', 'sessions');
  for (const name of ['.kettu-usage-probe', 'codex~a.tmp', 'codex~', '.codex~a', 'unknown~one']) roots(name, 'sessions');
  roots('codex~two', '.kettu-usage-probe', 'sessions');
  roots('codex~two', 'log');
  roots('opencode~six', 'data', 'opencode');
  const kettuPaths = discover();
  assert.deepEqual(tokscaleExtraDirsEnv({}, '', { ...options, home: options.homeDir, kettuPaths }).split(','), [
    'antigravity-cli:' + agy, 'claude:' + projects, 'claude:' + transcripts,
    'codex:' + sessions, 'codex:' + archived, 'codebuddy:' + buddy, 'dsh:' + dsh
  ]);
  assert.deepEqual(discoverKettuSources('opencode,pi,omp', options), { paths: {}, watch: [] });
  assert.deepEqual(kettuPathsFor('codex', { ...options, useEnvRoot: false, kettuPaths }), []);
  const watched = watchClientRootsForClients(clients, options);
  const attribution = watchAttributionRootsForClients(clients, watched, options);
  for (const [client, dir] of [['antigravity', agy], ['codex', archived], ['claude', transcripts], ['codebuddy', buddy], ['dsh', dsh]]) {
    assert.ok(clientSourceRoots(clients, options)[client].some(root => root.optional && root.dir === dir));
    assert.ok(watched[client].includes(dir));
    assert.deepEqual(clientsForWatchPath(path.join(dir, 'file'), attribution), [client]);
  }
  assert.equal(selfSyncSourceRootsForClients('antigravity', options).antigravity, undefined);
  const ignore = watchIgnoreMatcher(clients, options);
  assert.equal(ignore(path.join(agy, 'one.db-wal')), false);
  assert.equal(ignore(path.join(agy, 'one.db-shm')), true);
  assert.equal(ignore(path.join(path.dirname(agy), 'conversation_summaries.db-wal')), false);
  assert.equal(ignore(path.join(path.dirname(agy), 'unrelated.db')), true);
});

test('Kettu Antigravity sends a database to just one parser and retains the sibling transcript fallback', t => {
  const { options, roots, discover } = fixture(t);
  const profile = roots('antigravity~work');
  const dir = roots('antigravity~work', conversations);
  const kettuPaths = discover();
  const env = (id, root, manual = {}) => tokscaleExtraDirsEnv(manual, id + ':' + root, {
    home: options.homeDir, env: options.env, kettuPaths
  }).split(',');
  for (const id of ['antigravity-cli', 'antigravity-extension']) {
    assert.deepEqual(env(id, profile), ['antigravity-cli:' + dir]);
    assert.deepEqual(env(id, dir), [id + ':' + dir]);
  }
  assert.deepEqual(env('antigravity-extension', dir, { antigravity: [dir] }),
    ['antigravity-extension:' + dir, 'antigravity:' + dir]);
  assert.ok(env('antigravity-cli', path.join(profile, '.gemini')).includes('antigravity-cli:' + dir));
});

test('a broken Kettu index cannot reactivate stale agent directories', t => {
  const { roots, discover, save, settings } = fixture(t);
  const old = roots('codex~old', 'sessions');
  save([]);
  assert.deepEqual(discover(), {});
  for (const invalid of ['{', '[]', 'null', '{"addedAgents":null}', '{"addedAgents":{}}']) {
    fs.writeFileSync(settings, invalid);
    assert.deepEqual(discover(), {});
  }
  save(undefined);
  assert.deepEqual(discover().codex[0].dirs, [old], 'old settings without an agent list still enumerate');
});

for (const platform of ['linux', 'darwin', 'win32']) {
  test('Kettu reads registered and relocated agents from Electron userData on ' + platform, t => {
    const { options, roots, mkdir, settings, save } = fixture(t, platform);
    const old = roots('codex~work', 'sessions');
    const moved = mkdir('moved profile', 'sessions');
    const primary = mkdir('primary', 'archived_sessions');
    const profile = { id: 'codex~work', configDir: path.dirname(moved) };
    const agents = { codex: { configDir: path.dirname(primary) } };
    const key = () => configFingerprint('codex', '', true, null, 'fixed', options);
    const original = key();
    assert.deepEqual(kettuPathsFor('codex', options), [old]);
    save([profile, { ...profile, configDir: path.dirname(old) }], agents);
    fs.writeFileSync(settings, '\uFEFF' + fs.readFileSync(settings, 'utf8'));
    assert.deepEqual(kettuPathsFor('codex', options).sort(), [primary, moved].sort());
    const afterMove = key();
    assert.notEqual(afterMove, original);
    save([{ ...profile, name: 'unrelated display change' }], agents);
    assert.equal(key(), afterMove);
    save([], { codex: { ...agents.codex, enabled: false } });
    assert.deepEqual(kettuPathsFor('codex', options), []);
    assert.notEqual(key(), afterMove);
    assert.ok(fs.existsSync(old) && fs.existsSync(moved));
  });
}

test('Kettu rejects unsafe entries, deduplicates aliases and does not consume the manual scan budget', t => {
  const { options, mkdir, save, discover } = fixture(t);
  const entries = Array.from({ length: 18 }, (_, i) => ({ id: 'codex~' + i, configDir: path.dirname(mkdir('account-' + i, 'sessions')) }));
  const alias = path.join(options.homeDir, 'junction');
  fs.symlinkSync(entries[0].configDir, alias, 'junction');
  const invalid = ['relative', mkdir('bad,path'), mkdir('nested', '.kettu-usage-probe'), null];
  save([...entries, ...invalid.map((configDir, i) => ({ id: 'codex~bad-' + i, configDir })),
    { id: 'codex~alias', configDir: alias }, { id: 'codex~bad.tmp', configDir: mkdir('invalid') }, null]);
  const kettuPaths = discover();
  assert.equal(kettuPaths.codex.length, 18);
  const inherited = 'codex:' + path.join(entries[1].configDir, 'sessions');
  const manual = { codex: [alias, path.join(entries[2].configDir, 'sessions')] };
  const env = { CODEX_HOME: entries[3].configDir };
  const extra = tokscaleExtraDirsEnv(manual, inherited, { home: options.homeDir, env, kettuPaths });
  assert.equal(new Set(extra.split(',')).size, 17);
  assert.equal(extra.split(',').length, 17);
  assert.ok(extra.split(',').every(entry => entry.endsWith(path.sep + 'sessions')));
  assert.ok(!extra.includes(entries[3].configDir));
  const inheritedAlias = 'codex:' + alias + ',constructor:' + alias;
  const filtered = tokscaleExtraDirsEnv({}, inheritedAlias, { home: options.homeDir, env, kettuPaths });
  assert.equal(filtered.split(',')[0], 'constructor:' + alias);
  assert.ok(!filtered.includes('codex:' + alias));
  const watched = watchClientRootsForClients('codex', { ...options, customScanPaths: manual });
  assert.ok(!watched.codex.includes(alias));
});

test('explicit homes do not inherit the host Kettu index in windowed or serial scans', async t => {
  const { options, roots } = fixture(t);
  const sessions = roots('codex~work', 'sessions');
  const calls = [];
  await collectUsageOnce({ ...options, clients: 'codex', allTimeSince: '2024-01-01', historyEnabled: false,
    wslScanEnabled: true, sessionActivityPolling: false,
    runTokscale: async input => { calls.push(input); return { entries: [] }; },
    runTokscaleWindows: async input => { calls.push(input); return null; },
    collectWslUsage: async ({ runWindows, runTokscale }) => {
      await runWindows('codex', 'scoped');
      await runTokscale({ clients: 'codex', flags: ['--home', 'scoped', '--today'] });
      return { bundle: { today: {}, month: {}, allTime: {} }, detected: [] };
    }
  });
  assert.equal(calls.length, 6);
  for (const { flags = [], kettuPaths } of calls) {
    assert.deepEqual(kettuPathsFor('codex', { kettuPaths }), flags.includes('--home') ? [] : [sessions]);
  }
});

test('Kettu settings and first session events replace watches, all windows and History', async t => {
  const { options, mkdir, settings, save } = fixture(t);
  save([]);
  let watched;
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', (dirs, opts) => {
    const watcher = new EventEmitter();
    watcher.close = async () => {};
    watched = { dirs, ignored: opts.ignored, watcher };
    return watcher;
  });
  const updates = new EventEmitter();
  const scans = [];
  const graphs = [];
  const handle = startCollector({ ...options, clients: 'codex', allTimeSince: '2024-01-01',
    anchorPersistenceEnabled: false, dailyHistoryArchiveEnabled: false, sessionActivityPolling: false,
    watchEnabled: true, watchDebounceMs: 25, intervalMs: 3600000,
    runTokscale: async ({ flags, kettuPaths }) => { scans.push([flags, kettuPathsFor('codex', { kettuPaths })]); return { entries: [] }; },
    runGraph: async ({ kettuPaths }) => { graphs.push(kettuPathsFor('codex', { kettuPaths })); return { contributions: [] }; },
    onUpdate: () => updates.emit('done'), onError: error => updates.emit('error', error)
  });
  t.after(async () => { handle.stop(); await handle.whenIdle(); });
  await handle.whenIdle();
  const change = async (event, file, expected, pendingOnly = false) => {
    assert.equal(watched.ignored(file), false);
    const before = scans.length;
    const ready = once(updates, 'done', { signal: AbortSignal.timeout(8000) });
    if (event === 'ready') watched.watcher.emit('ready');
    else watched.watcher.emit('all', event, file);
    await ready;
    await handle.whenIdle();
    const periods = pendingOnly ? [['--today']] : [['--today'], ['--month'], ['--since', '2024-01-01']];
    assert.deepEqual(scans.slice(before), periods.map(flags => [flags, expected]));
    assert.deepEqual(graphs.at(-1), expected);
  };
  assert.ok(watched.dirs.includes(path.dirname(settings)));
  assert.equal(watched.ignored(path.join(path.dirname(settings), 'other.json')), true);
  const profile = { id: 'codex~work', configDir: path.join(options.homeDir, 'registered') };
  save([profile]);
  await change('change', settings, [], true);
  const sessions = mkdir('registered', 'sessions');
  assert.ok(watched.dirs.includes(sessions));
  // An initial directory listing can suppress addDir before the watcher is ready.
  await change('ready', sessions, [sessions]);
  const archived = mkdir('registered', 'archived_sessions');
  await change('addDir', archived, [sessions, archived]);
  const moved = mkdir('replacement', 'archived_sessions');
  save([{ ...profile, configDir: path.dirname(moved) }]);
  await change('change', settings, [moved]);
  assert.ok(!watched.dirs.includes(sessions));
  save([]);
  await change('change', settings, []);
  assert.ok(!watched.dirs.includes(moved));
  assert.equal(graphs.length, 5);
});

test('a failed Today scan keeps the pending Kettu watcher replacement due', async t => {
  const { options, save } = fixture(t);
  save([]);
  let watched;
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', dirs => {
    watched = dirs;
    return Object.assign(new EventEmitter(), { close: async () => {} });
  });
  let fail = false;
  const errors = [];
  const handle = startCollector({ ...options, clients: 'codex', allTimeSince: '2024-01-01',
    anchorPersistenceEnabled: false, historyEnabled: false, sessionActivityPolling: false,
    watchEnabled: true, intervalMs: 3600000,
    runTokscale: async () => {
      if (fail) throw new Error('scan failed');
      return { entries: [] };
    },
    onUpdate: () => {}, onError: error => errors.push(error.message)
  });
  t.after(async () => { handle.stop(); await handle.whenIdle(); });
  await handle.whenIdle();
  const configDir = path.join(options.homeDir, 'pending');
  const sessions = path.join(configDir, 'sessions');
  save([{ id: 'codex~work', configDir }]);
  fail = true;
  assert.equal(await handle.tick('watch:kettu', { todayOnly: true }), false);
  assert.deepEqual(errors, ['scan failed']);
  assert.ok(!watched.includes(sessions));
  fail = false;
  assert.equal(await handle.tick('watch:kettu', { todayOnly: true }), true);
  assert.ok(watched.includes(sessions));
});

test('a persistent watcher failure does not turn idle Smart intervals into full scans', async t => {
  const { options, mkdir, roots } = fixture(t);
  mkdir('.codex', 'sessions');
  let attempts = 0;
  let scans = 0;
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', () => {
    attempts++;
    throw new Error('watch unavailable');
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handle = startCollector({ ...options, clients: 'codex', allTimeSince: '2024-01-01',
    anchorPersistenceEnabled: false, historyEnabled: false, sessionActivityPolling: false,
    watchEnabled: true, watchTriggersCollection: false, intervalRequiresActivity: true, intervalMs: 600000,
    runTokscale: async () => { scans++; return { entries: [] }; },
    onUpdate: () => {}, onError: assert.fail
  });
  t.after(async () => { handle.stop(); await handle.whenIdle(); });
  async function idle() {
    await handle.whenIdle();
    await new Promise(resolve => setImmediate(resolve));
  }
  await idle();
  assert.equal(handle.getDiagnostics().lastWatchFailureCode, 'watcher-rebuild-failed');
  const startupAttempts = attempts;
  const initial = scans;
  t.mock.timers.tick(600000);
  await idle();
  assert.equal(scans, initial);
  await handle.tick('manual', { todayOnly: true });
  assert.equal(attempts, startupAttempts);
  roots('codex~work', 'sessions');
  t.mock.timers.tick(600000);
  await idle();
  assert.equal(attempts, startupAttempts + 1);
  assert.equal(scans, initial + 4);
  t.mock.timers.tick(600000);
  await idle();
  assert.equal(scans, initial + 4);
});

test('retargeting a Kettu session tree invalidates the anchor and refreshes History', async t => {
  const { options, roots, mkdir } = fixture(t);
  const sessions = path.join(roots('codex~work'), 'sessions');
  const first = mkdir('first');
  const second = mkdir('second');
  fs.symlinkSync(first, sessions, 'junction');
  const scans = [];
  const graphs = [];
  const key = () => configFingerprint('codex', '', true, null, 'fixed', options);
  const original = key();
  const handle = startCollector({ ...options, clients: 'codex', allTimeSince: '2024-01-01',
    anchorPersistenceEnabled: false, dailyHistoryArchiveEnabled: false, sessionActivityPolling: false,
    watchEnabled: false, intervalMs: 3600000,
    runTokscale: async ({ flags }) => { scans.push(flags); return { entries: [] }; },
    runGraph: async () => { graphs.push(fs.realpathSync.native(sessions)); return { contributions: [] }; },
    onUpdate: () => {}, onError: assert.fail
  });
  t.after(async () => { handle.stop(); await handle.whenIdle(); });
  await handle.whenIdle();
  fs.unlinkSync(sessions);
  fs.symlinkSync(second, sessions, 'junction');
  assert.deepEqual(kettuPathsFor('codex', options), [sessions]);
  assert.notEqual(key(), original);
  assert.equal(await handle.tick('watch:codex', { todayOnly: true }), true);
  const periods = [['--today'], ['--month'], ['--since', '2024-01-01']];
  assert.deepEqual(scans, [...periods, ...periods]);
  assert.deepEqual(graphs, [first, second]);
});

test('a Kettu move mid-scan discards the old snapshot and retries every period together', async t => {
  const { options, roots, mkdir, save } = fixture(t);
  const old = roots('codex~work', 'sessions');
  const moved = mkdir('replacement', 'sessions');
  const scans = [];
  const updates = [];
  const handle = startCollector({ ...options, clients: 'codex', allTimeSince: '2024-01-01',
    anchorPersistenceEnabled: false, historyEnabled: false, sessionActivityPolling: false, watchEnabled: false,
    runTokscale: async ({ kettuPaths }) => {
      const [root] = kettuPathsFor('codex', { kettuPaths });
      scans.push(root);
      if (scans.length === 1) save([{ id: 'codex~work', configDir: path.dirname(moved) }]);
      return { entries: [{ client: 'codex', sessionId: 's', model: 'auto', input: root === old ? 10 : 50, output: 0, cost: 0 }] };
    },
    onUpdate: summary => updates.push(summary), onError: assert.fail
  });
  t.after(() => handle.stop());
  await handle.whenIdle();
  assert.deepEqual(scans, [old, old, old, moved, moved, moved]);
  assert.equal(updates.length, 1);
  for (const period of ['today', 'month', 'allTime']) assert.equal(updates[0][period].totalTokens, 50);
});
