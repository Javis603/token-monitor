'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applySessionTimestamps, startCollector } = require('../../src/shared/collector');
const { resolveSessionFile } = require('../../src/shared/sessionFiles');
const { clientSourceChecks } = require('../../src/shared/clientSourceObservations');
const { MARKER_CLIENTS } = require('../../src/shared/clientSourceRegistration');
const {
  watchClientRootsForClients, watchIgnoreMatcher, clientsForWatchPath, watchAttributionRootsForClients
} = require('../../src/shared/watchPolicy');
const { installInProcessWatchHost } = require('../helpers/watchHost');

installInProcessWatchHost(test);

function fixture(t) {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-cc-mirror-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  function profile(name, metadata, config = path.join('.cc-mirror', name, 'config')) {
    const dir = path.join(homeDir, '.cc-mirror', name);
    fs.mkdirSync(dir, { recursive: true });
    if (metadata) fs.writeFileSync(path.join(dir, 'variant.json'), JSON.stringify(metadata));
    const projects = path.resolve(homeDir, config, 'projects');
    fs.mkdirSync(projects, { recursive: true });
    return projects;
  }
  return { homeDir, env: {}, profile };
}

test('Claude watches only valid CC Mirror projects, using Tokscale configDir rules', t => {
  const options = fixture(t);
  const { homeDir, profile } = options;
  const absolute = path.join(homeDir, 'absolute');
  const expected = [
    profile('default', {}),
    profile('blank', { configDir: ' ' }),
    profile('relative', { configDir: '../team' }, '.cc-mirror/team'),
    profile('home', { configDir: ' ~/other ' }, 'other'),
    profile('absolute', { configDir: absolute }, absolute)
  ];
  profile('duplicate', { configDir: absolute }, absolute);
  profile('absent');
  profile('invalid', { providerId: 42 });
  profile('missing-projects', { configDir: 'missing' });
  profile('broken', {});
  fs.writeFileSync(path.join(homeDir, '.cc-mirror/broken/variant.json'), '{');
  const roots = watchClientRootsForClients('claude', options);
  assert.deepEqual(roots.claude, expected.sort());
  const attribution = watchAttributionRootsForClients('claude', roots, options);
  const ignore = watchIgnoreMatcher('claude', options);
  for (const root of expected) {
    const file = path.join(root, '-work', 'session.jsonl');
    assert.deepEqual(clientsForWatchPath(file, attribution, { claude: ignore }), ['claude']);
    assert.equal(ignore(path.join(root, 'unrelated.log')), true);
  }
  assert.equal(watchClientRootsForClients('codex', options).claude, undefined);
  assert.ok(clientSourceChecks('claude', options).claude.find(check => check.id === 'claude-projects').exists);
  assert.equal(MARKER_CLIENTS['.cc-mirror'], 'claude');
});

test('Claude metadata and session detail resolve CC Mirror files without escaping a scoped home', t => {
  const { homeDir, profile } = fixture(t);
  const outside = fixture(t).homeDir;
  const roots = [
    profile('default', { name: 'kimi-code' }),
    profile('relocated', { configDir: '~/team' }, 'team'),
    profile('external', { configDir: outside }, outside)
  ];
  const sessions = {};
  for (const [index, root] of roots.entries()) {
    const sessionId = 'session-' + index;
    const file = path.join(root, '-work', sessionId + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ cwd: '/work/demo', timestamp: '2026-07-13T10:00:00.000Z' }) + '\n');
    sessions['claude:' + sessionId] = { client: 'claude', sessionId };
    assert.equal(resolveSessionFile('claude', sessionId, homeDir, { env: {} }), file);
    assert.equal(resolveSessionFile('claude', sessionId, homeDir, { useEnvRoots: false }), index === 2 ? '' : file);
  }
  applySessionTimestamps({ today: { sessions } }, homeDir, {
    env: {}, metadataCache: new Map(), resolvedSessionKeys: new Set(), attemptedSessionKeys: new Set()
  });
  for (const session of Object.values(sessions)) {
    assert.equal(session.projectLabel, 'demo');
    assert.equal(session.lastUsedAt, '2026-07-13T10:00:00.000Z');
  }
});

test('idle smart collection refreshes all periods and retargets watches when CC Mirror moves', async t => {
  const { homeDir, profile } = fixture(t);
  const original = profile('work', {});
  const watches = [];
  t.mock.method(require('../../src/shared/fileWatcher'), 'watch', dirs => {
    watches.push(dirs);
    return Object.assign(new EventEmitter(), { close: async () => {} });
  });
  const updates = new EventEmitter();
  const scans = [];
  let graphs = 0;
  const runtime = startCollector({
    clients: 'claude', homeDir, env: {}, allTimeSince: '2024-01-01',
    anchorPersistenceEnabled: false, dailyHistoryArchiveEnabled: false,
    watchEnabled: true, intervalRequiresActivity: true, watchTriggersCollection: false,
    sessionActivityPolling: false, intervalMs: 50,
    pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} },
    runTokscale: async ({ flags }) => { scans.push(flags); return { entries: [] }; },
    runGraph: async () => { graphs++; return { contributions: [] }; },
    onUpdate: (_summary, reason) => updates.emit(reason),
    onError: error => updates.emit('error', error)
  });
  try {
    await runtime.whenIdle();
    assert.ok(watches.at(-1).includes(original));
    const refreshed = once(updates, 'interval', { signal: AbortSignal.timeout(8000) });
    const moved = profile('work', { configDir: '~/new' }, 'new');
    await refreshed;
    await runtime.whenIdle();
    assert.deepEqual(scans.slice(3), [['--today'], ['--month'], ['--since', '2024-01-01']]);
    assert.equal(graphs, 2);
    assert.ok(watches.at(-1).includes(moved));
    assert.ok(!watches.at(-1).includes(original));
  } finally {
    runtime.stop();
    await runtime.whenIdle();
  }
});
