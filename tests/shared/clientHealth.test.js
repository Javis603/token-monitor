'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');

const {
  CLIENT_SYNC_DETAIL_CODES,
  CLIENT_HEALTH_OVERALL_STATES,
  CLIENT_HEALTH_VERSION,
  CLIENT_SOURCE_CHECK_IDS,
  MAX_SYNC_DETAIL_INPUT_LENGTH,
  MAX_CHECKS_PER_CLIENT,
  MAX_DIAGNOSTICS_PER_CLIENT,
  MAX_TRACKED_CLIENTS,
  countOverall,
  deriveClientOverall,
  deriveLegacyClientStatus,
  classifyClientSyncDetailCode,
  normalizeClientHealth
} = require('../../src/shared/clientHealth');
const { antigravitySyncLockPath } = require('../../src/shared/providers/antigravity/selfSync');
const {
  clientActivityDaysFromHistory,
  clientDataDirPresence,
  clientDiagnosticRoots,
  clientSourceChecks,
  clientSourceRoots,
  clientWatchCandidates,
  deriveClientHealth,
  deriveClientStatus,
  mergeClientActivityDays,
  visibleDiagnosticRoots,
  watchIgnoreMatcher
} = require('../../src/shared/collector');
const { KNOWN_CLIENTS } = require('../../src/shared/clientTracking');
const {
  clientsForWatchPath, watchAttributionRootsForClients, watchClientRootsForClients
} = require('../../src/shared/watchPolicy');
const { createSelfSyncThrottle } = require('../../src/shared/selfSyncThrottle');
const { applySessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
const { aggregateDevices, mergeDeviceRecord, normalizeDeviceRecord } = require('../../src/shared/usage');

installSourceEnvGuard(test);

const core = (overrides = {}) => ({
  source: { state: 'detected', detectedCount: 1, checkedCount: 1 },
  collection: { state: 'direct' },
  data: { liveTokens: 0 },
  ...overrides
});

test('deriveClientOverall reads the fixed core', () => {
  assert.equal(deriveClientOverall(core({ data: { liveTokens: 10 } })), 'healthy');
  assert.equal(deriveClientOverall(core()), 'waiting');
  assert.equal(deriveClientOverall(core({ source: { state: 'missing', detectedCount: 0, checkedCount: 2 } })), 'unavailable');
  assert.equal(deriveClientOverall(core({ source: { state: 'unknown', detectedCount: 0, checkedCount: 0 } })), 'unknown');
  assert.equal(deriveClientOverall({}), 'unknown');
});

// A sync is never attempted for a client whose sources are absent, so reaching
// the failed branch means there is something actionable to say — which is why it
// is checked before the missing-source branch and before any usage.
test('deriveClientOverall lets a failing self-sync outrank usage and a missing source', () => {
  assert.equal(deriveClientOverall(core({ collection: { state: 'failed' }, data: { liveTokens: 900 } })), 'attention');
  assert.equal(deriveClientOverall({
    source: { state: 'missing', detectedCount: 0, checkedCount: 1 },
    collection: { state: 'failed' },
    data: { liveTokens: 0 }
  }), 'attention');
  // But an unreadable source outranks everything: there is nothing to report on.
  assert.equal(deriveClientOverall({
    source: { state: 'unknown', detectedCount: 0, checkedCount: 0 },
    collection: { state: 'failed' },
    data: { liveTokens: 0 }
  }), 'unknown');
});

test('deriveLegacyClientStatus mirrors the three-state view a pre-health consumer expects', () => {
  assert.equal(deriveLegacyClientStatus(core({ data: { liveTokens: 3 } })), 'active');
  assert.equal(deriveLegacyClientStatus(core()), 'waiting');
  assert.equal(deriveLegacyClientStatus(core({ source: { state: 'missing', detectedCount: 0, checkedCount: 1 } })), 'missing');
  // Deliberately NOT derived from `overall`: a client whose sync is failing but
  // whose earlier tokens still count reads `attention` there and `active` here.
  const failing = core({ collection: { state: 'failed' }, data: { liveTokens: 7 } });
  assert.equal(deriveClientOverall(failing), 'attention');
  assert.equal(deriveLegacyClientStatus(failing), 'active');
});

test('normalizeClientHealth downgrades every value it does not recognise', () => {
  const health = normalizeClientHealth({
    version: 99,
    clients: {
      CLAUDE: {
        source: { state: 'brand-new-state', detectedCount: 1, checkedCount: 2, checks: [{ id: 'made-up-root', exists: true }, { id: 'claude-projects', exists: true }] },
        collection: { state: 'quantum', lastAttemptAt: 'not a date', lastSuccessAt: '2026-08-01T10:00:00.000Z' },
        data: { liveTokens: 5, lastActivityDay: '01/08/2026' },
        diagnostics: [{ code: 'source-missing' }, { code: 'invented-code' }],
        overall: 'healthy'
      }
    }
  });

  const claude = health.clients.claude;
  assert.equal(health.version, CLIENT_HEALTH_VERSION);
  // The counts decide the source state, so the invented one is simply not read.
  assert.equal(claude.source.state, 'detected');
  assert.equal(claude.collection.state, 'unknown');
  assert.equal(Object.hasOwn(claude.collection, 'lastAttemptAt'), false);
  assert.equal(claude.collection.lastSuccessAt, '2026-08-01T10:00:00.000Z');
  assert.equal(Object.hasOwn(claude.data, 'lastActivityDay'), false);
  // One check was dropped by the allowlist, so the array no longer describes the
  // counts the hub recomputes `overall` from — the whole array goes rather than
  // leaving a renderer holding two numbers that disagree.
  assert.equal(Object.hasOwn(claude.source, 'checks'), false);
  // `source-missing` contradicts a detected source and goes with the made-up code.
  assert.equal(Object.hasOwn(claude, 'diagnostics'), false);
  // The producer claimed healthy on a collection state this build cannot read.
  assert.equal(claude.overall, 'unknown');
});

// `direct` is a positive claim — "there is no fetch step here to fail". A future
// producer's `blocked` collapsed onto it would tell an older hub that a client
// whose sync is wedged is fine, and any earlier tokens would carry it to
// `healthy`.
test('an unrecognised collection state never resolves to a working one', () => {
  const health = normalizeClientHealth({
    clients: {
      cursor: { ...core({ collection: { state: 'blocked' }, data: { liveTokens: 900_000 } }), overall: 'healthy' }
    }
  });
  assert.equal(health.clients.cursor.collection.state, 'unknown');
  assert.equal(health.clients.cursor.overall, 'unknown');
});

test('normalizeClientHealth canonicalizes a record instead of clamping it field by field', () => {
  // Counts that contradict each other, and a source state that contradicts both.
  const clamped = normalizeClientHealth({
    clients: { codex: { ...core({ source: { state: 'missing', detectedCount: 9, checkedCount: 1 } }) } }
  });
  assert.equal(clamped.clients.codex.source.detectedCount, 1);
  assert.equal(clamped.clients.codex.source.checkedCount, 1);
  assert.equal(clamped.clients.codex.source.state, 'detected');

  // Nothing probed at all is `unknown`, not `missing`.
  const nothing = normalizeClientHealth({
    clients: { codex: { ...core({ source: { state: 'detected', detectedCount: 0, checkedCount: 0 } }) } }
  });
  assert.equal(nothing.clients.codex.source.state, 'unknown');
  assert.equal(nothing.clients.codex.overall, 'unknown');

  // A calendar that has no such day.
  const dated = normalizeClientHealth({
    clients: { codex: { ...core({ data: { liveTokens: 1, lastActivityDay: '2026-99-99' } }) } }
  });
  assert.equal(Object.hasOwn(dated.clients.codex.data, 'lastActivityDay'), false);
  const real = normalizeClientHealth({
    clients: { codex: { ...core({ data: { liveTokens: 1, lastActivityDay: '2026-02-29' } }) } }
  });
  assert.equal(Object.hasOwn(real.clients.codex.data, 'lastActivityDay'), false, '2026 is not a leap year');
  const valid = normalizeClientHealth({
    clients: { codex: { ...core({ data: { liveTokens: 1, lastActivityDay: '2026-08-04' } }) } }
  });
  assert.equal(valid.clients.codex.data.lastActivityDay, '2026-08-04');
});

// The counts are the core; `checks` is evidence for them. Evidence that
// contradicts the thing it supports is worse than none, because a renderer has
// no way to tell which half to believe.
test('normalizeClientHealth keeps source checks only while they match the counts', () => {
  const withChecks = (source) => normalizeClientHealth({ clients: { antigravity: { ...core(), source } } }).clients.antigravity.source;

  const agreeing = withChecks({
    state: 'detected',
    detectedCount: 1,
    checkedCount: 2,
    checks: [{ id: 'antigravity-cli-data', exists: true }, { id: 'antigravity-ide-source', exists: false }]
  });
  assert.equal(agreeing.checks.length, 2);

  // Same array, but the counts claim two roots were found.
  const disagreeing = withChecks({
    state: 'detected',
    detectedCount: 2,
    checkedCount: 2,
    checks: [{ id: 'antigravity-cli-data', exists: true }, { id: 'antigravity-ide-source', exists: false }]
  });
  assert.equal(Object.hasOwn(disagreeing, 'checks'), false);
  assert.equal(disagreeing.detectedCount, 2, 'the core survives; the evidence is what goes');
});

// Health can be carried across a limits-only ingest, which moves `updatedAt`
// without re-observing anything — so the record has to carry its own age.
test('clientHealth stamps one observation time for the whole record', () => {
  const observedAt = '2026-08-04T13:43:02.000Z';
  const health = normalizeClientHealth({ observedAt, clients: { codex: core() } });
  assert.equal(health.observedAt, observedAt);
  assert.equal(Object.hasOwn(normalizeClientHealth({ observedAt: 'yesterday', clients: { codex: core() } }), 'observedAt'), false);
  // The producer stamps it from the scan it belongs to.
  const produced = deriveClientHealth('codex', { clients: {} }, {
    sourceChecks: { codex: [{ id: 'codex-sessions', exists: true }] },
    observedAt: new Date(observedAt)
  });
  assert.equal(produced.observedAt, observedAt);
});

test('normalizeClientHealth refuses shapes that would be stored as clients', () => {
  // An array passes `typeof === 'object'`; its indices would become client ids.
  assert.equal(normalizeClientHealth({ clients: [core()] }), null);
  assert.equal(normalizeClientHealth([{ clients: { codex: core() } }]), null);
  assert.equal(normalizeClientHealth({ clients: { codex: [core()] } }), null);
  // A `__proto__` key would reassign the map's prototype rather than add an
  // entry, leaving a record that is retained and empty.
  const polluted = normalizeClientHealth({ clients: JSON.parse('{"__proto__": {"source": {"state": "detected", "detectedCount": 1, "checkedCount": 1}}}') });
  assert.equal(polluted, null);
  assert.equal({}.source, undefined, 'Object.prototype must be untouched');
  // One key just under the ingest body limit still reaches storage without a cap.
  assert.equal(normalizeClientHealth({ clients: { ['x'.repeat(500)]: core() } }), null);
});

// A diagnostic the rest of the entry does not support is dropped: the hub stores
// a record that is internally consistent, not one that merely passes per-field
// range checks.
test('normalizeClientHealth drops diagnostics its own record contradicts', () => {
  const health = normalizeClientHealth({
    clients: {
      codex: {
        ...core({ data: { liveTokens: 4000 } }),
        diagnostics: [{ code: 'sync-timeout' }, { code: 'source-missing' }, { code: 'no-usage-observed' }]
      }
    }
  });
  assert.equal(Object.hasOwn(health.clients.codex, 'diagnostics'), false);
  assert.equal(health.clients.codex.overall, 'healthy');

  const failing = normalizeClientHealth({
    clients: { cursor: { ...core({ collection: { state: 'failed' } }), diagnostics: [{ code: 'sync-timeout' }] } }
  });
  assert.deepEqual(failing.clients.cursor.diagnostics, [{ code: 'sync-timeout' }]);
  assert.equal(failing.clients.cursor.overall, 'attention');
});

test('normalizeClientHealth recomputes overall instead of trusting the producer', () => {
  const health = normalizeClientHealth({
    clients: {
      codex: { ...core({ source: { state: 'missing', detectedCount: 0, checkedCount: 1 } }), overall: 'healthy' }
    }
  });
  assert.equal(health.clients.codex.overall, 'unavailable');
});

test('normalizeClientHealth rejects documents with nothing usable in them', () => {
  assert.equal(normalizeClientHealth(null), null);
  assert.equal(normalizeClientHealth({}), null);
  assert.equal(normalizeClientHealth({ clients: {} }), null);
  assert.equal(normalizeClientHealth({ clients: { '': core() } }), null);
  assert.equal(normalizeClientHealth({ clients: { codex: 'not an object' } }), null);
});

test('normalizeClientHealth caps every list a hostile ingest could grow', () => {
  const clients = {};
  for (let index = 0; index < MAX_TRACKED_CLIENTS + 20; index += 1) clients[`client-${index}`] = core();
  assert.equal(Object.keys(normalizeClientHealth({ clients }).clients).length, MAX_TRACKED_CLIENTS);

  const checks = CLIENT_SOURCE_CHECK_IDS.map((id) => ({ id, exists: true }));
  assert.ok(checks.length > MAX_CHECKS_PER_CLIENT, 'the allowlist must be able to overflow the per-client cap');
  const capped = normalizeClientHealth({
    clients: { codex: { ...core(), source: { state: 'detected', detectedCount: MAX_CHECKS_PER_CLIENT, checkedCount: MAX_CHECKS_PER_CLIENT, checks } } }
  });
  assert.equal(capped.clients.codex.source.checks.length, MAX_CHECKS_PER_CLIENT);
  // Counts are bounded too — they are what a renderer draws a ratio from.
  const inflated = normalizeClientHealth({ clients: { codex: { ...core(), source: { state: 'detected', detectedCount: 9e9, checkedCount: 9e9 } } } });
  assert.equal(inflated.clients.codex.source.detectedCount, MAX_CHECKS_PER_CLIENT);

  // All five agree with a failed collection, so the cap is what trims them.
  const diagnostics = ['sync-failed', 'sync-timeout', 'sync-spawn-failed', 'sync-exit-error', 'no-usage-observed'].map((code) => ({ code }));
  assert.ok(diagnostics.length > MAX_DIAGNOSTICS_PER_CLIENT);
  const trimmed = normalizeClientHealth({
    clients: { cursor: { ...core({ collection: { state: 'failed' } }), diagnostics } }
  });
  assert.equal(trimmed.clients.cursor.diagnostics.length, MAX_DIAGNOSTICS_PER_CLIENT);
});

test('normalizeClientHealth folds tokscale aliases onto the client id they belong to', () => {
  const { normalizeClientName } = require('../../src/shared/usage');
  const health = normalizeClientHealth({
    clients: { 'antigravity-cli': core({ data: { liveTokens: 4 } }) }
  }, normalizeClientName);
  assert.deepEqual(Object.keys(health.clients), ['antigravity']);
});

test('countOverall tallies by headline state', () => {
  const counts = countOverall({
    clients: {
      a: { overall: 'healthy' },
      b: { overall: 'healthy' },
      c: { overall: 'attention' },
      d: { overall: 'not-a-state' }
    }
  });
  assert.equal(counts.healthy, 2);
  assert.equal(counts.attention, 1);
  assert.equal(counts.unknown, 1);
  assert.deepEqual(Object.keys(counts).sort(), [...CLIENT_HEALTH_OVERALL_STATES].sort());
});

// The producer assigns check ids in collector.js and the hub validates them
// against the allowlist in clientHealth.js. The two lists live in different
// files for a reason (one needs `fs`, the other ships to the Worker), so nothing
// but this test stops a new client's root from being silently dropped on ingest.
test('every source-root id the collector emits is in the allowlist', () => {
  const roots = clientSourceRoots(KNOWN_CLIENTS, {
    antigravityAcpPaths: [path.resolve('tmp', 'antigravity-acp')],
    customScanPaths: { codex: [path.resolve('tmp', 'codex-extra')] }
  });
  const emitted = new Set();
  for (const entries of Object.values(roots)) {
    for (const { id, dir } of entries) {
      assert.equal(typeof dir, 'string');
      assert.ok(dir.length > 0, `${id} must resolve to a path`);
      emitted.add(id);
    }
  }
  for (const id of emitted) {
    assert.ok(CLIENT_SOURCE_CHECK_IDS.includes(id), `${id} is missing from CLIENT_SOURCE_CHECK_IDS`);
  }
  // The two antigravity roots that only clientSourceChecks() adds.
  for (const id of ['antigravity-ide-source', 'antigravity-cli-data']) {
    assert.ok(CLIENT_SOURCE_CHECK_IDS.includes(id));
  }
  // And nothing in the allowlist is dead weight. Some ids are exempt because no
  // client can construct them here: `copilot-otel-exporter` and `hermes-profile`
  // come from files found on disk, `wsl-home` only appears on Windows with a
  // running distro, and CatPaw is both platform- and discovery-conditional —
  // `catpaw-data` is built only on darwin/win32, and `catpaw-db` only once an
  // account database is actually found. qodercn-db is accepted only for older
  // device snapshots; current clients no longer probe it.
  const discoveryDependent = new Set([
    'copilot-otel-exporter', 'hermes-profile', 'wsl-home', 'catpaw-data', 'catpaw-db', 'qodercn-db'
  ]);
  const checked = new Set([...emitted, 'antigravity-ide-source', 'antigravity-cli-data']);
  for (const id of CLIENT_SOURCE_CHECK_IDS) {
    if (discoveryDependent.has(id)) continue;
    assert.ok(checked.has(id), `${id} is in the allowlist but no client probes it`);
  }
});

test('Qoder watches exact Desktop migration ledgers and their WALs under the scanner roots', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-qoder-migration-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const xdg = path.join(homeDir, 'xdg-config');
  const profiles = [
    path.join(homeDir, 'Library', 'Application Support', 'com.qoder.stable'),
    path.join(homeDir, 'AppData', 'Roaming', 'com.Qoder.stable'),
    path.join(homeDir, '.config', 'com.qoder.beta'),
    path.join(xdg, 'com.qoder.dev')
  ];
  const cnProfile = path.join(xdg, 'com.QoderCN.stable');
  for (const dir of [...profiles, cnProfile, path.join(xdg, 'com.other.stable')]) fs.mkdirSync(dir, { recursive: true });
  const cnDb = path.join(cnProfile, 'sessionMigration.sqlite');
  fs.writeFileSync(cnDb, '');
  const options = { homeDir, platform: 'linux', env: { XDG_CONFIG_HOME: xdg } };
  const roots = clientSourceRoots('qoder,qodercn', options);
  const dbs = profiles.map((dir) => path.join(dir, 'sessionMigration.sqlite'));
  assert.deepEqual(roots.qoder.map(({ id }) => id), ['qoder-projects']);
  assert.deepEqual(roots.qodercn.map(({ id }) => id), ['qodercn-projects']);
  fs.writeFileSync(dbs[1], '');
  assert.deepEqual(clientSourceChecks('qoder,qodercn', options), {
    qoder: [{ id: 'qoder-projects', exists: false }],
    qodercn: [{ id: 'qodercn-projects', exists: false }]
  });
  assert.deepEqual(clientDiagnosticRoots('qoder', options).qoder.map(({ id, exists }) => ({ id, exists })), [
    { id: 'qoder-projects', exists: false }
  ]);

  const watchRoots = watchClientRootsForClients('qoder,qodercn', options);
  const attribution = watchAttributionRootsForClients('qoder,qodercn', watchRoots, options);
  const ignore = watchIgnoreMatcher('qoder', options);
  assert.ok(!watchRoots.qoder.includes(cnProfile));
  assert.deepEqual(clientsForWatchPath(cnDb, attribution), []);
  assert.deepEqual(clientsForWatchPath(`${cnDb}-wal`, attribution), []);
  for (const db of dbs) {
    assert.equal(ignore(db), false);
    assert.equal(ignore(`${db}-wal`), false);
    assert.deepEqual(clientsForWatchPath(`${db}-wal`, attribution), ['qoder']);
    assert.deepEqual(clientsForWatchPath(`${db}-shm`, attribution), []);
    assert.equal(ignore(path.join(path.dirname(db), 'settings.json')), true);
  }
});

test('a Qoder migration ledger linked into its projects tree keeps transcript watching', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-qoder-linked-ledger-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const projects = path.join(homeDir, '.qoder', 'projects');
  const db = path.join(projects, 'linked.sqlite');
  const profile = path.join(homeDir, '.config', 'com.qoder.stable');
  const aliasDir = path.join(homeDir, 'xdg-alias');
  fs.mkdirSync(projects, { recursive: true });
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(db, '');
  try {
    fs.symlinkSync(db, path.join(profile, 'sessionMigration.sqlite'));
    fs.symlinkSync(path.dirname(profile), aliasDir, 'junction');
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('Symlinks require Windows Developer Mode or elevation');
    throw error;
  }

  const options = { homeDir, platform: 'linux', env: { XDG_CONFIG_HOME: aliasDir } };
  const roots = watchClientRootsForClients('qoder', options);
  const attribution = watchAttributionRootsForClients('qoder', roots, options);
  const transcript = path.join(projects, 'fixture', 'session.jsonl');
  assert.equal(watchIgnoreMatcher('qoder', options)(transcript), false);
  assert.deepEqual(clientsForWatchPath(transcript, attribution), ['qoder']);
  assert.deepEqual(clientsForWatchPath(`${db}-wal`, attribution), ['qoder']);
  assert.deepEqual(new Set(roots.qoder), new Set([projects, profile]));
});

test('a symlinked Qoder custom root prunes dependencies unless it is a built-in source', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-qoder-custom-root-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const target = path.join(homeDir, 'real-qoder-config');
  const alias = path.join(homeDir, 'linked-qoder-config');
  const projects = path.join(target, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  fs.symlinkSync(target, alias, 'junction');

  const options = { homeDir, env: {}, customScanPaths: { qoder: [path.join(alias, 'projects')] } };
  const dependency = path.join(projects, 'node_modules', 'session.jsonl');
  const transcript = path.join(projects, 'workspace', 'session.jsonl');
  assert.deepEqual(watchClientRootsForClients('qoder', options).qoder, [projects]);
  const ignored = watchIgnoreMatcher('qoder', options);
  assert.equal(ignored?.(dependency) ?? false, true);
  assert.equal(ignored(transcript), false);

  const builtIn = watchIgnoreMatcher('qoder', { ...options, env: { QODER_CONFIG_DIR: alias } });
  assert.equal(builtIn?.(dependency) ?? false, false);
});

test('senpi watches the OmO tree and the legacy senpi root, and the agent dir replaces only the latter', () => {
  const homeDir = path.join(path.sep, 'tmp', 'source-home');
  const options = { homeDir, platform: 'linux', env: {}, cwdDir: homeDir };
  assert.deepEqual(clientSourceRoots('senpi', options).senpi, [
    { id: 'senpi-sessions', dir: path.join(homeDir, '.senpi', 'agent', 'sessions') },
    { id: 'senpi-omo-sessions', dir: path.join(homeDir, '.omo', 'agent', 'sessions') },
    { id: 'senpi-omo-memory', dir: path.join(homeDir, '.omo', 'memory') },
    { id: 'senpi-task-children', dir: path.join(homeDir, '.omo', 'senpi-task', 'children') }
  ]);
  const relocated = clientSourceRoots('senpi', {
    ...options,
    env: { SENPI_CODING_AGENT_DIR: '/custom/senpi-agent', SENPI_CODING_AGENT_SESSION_DIR: '/custom/sessions' }
  }).senpi;
  assert.equal(relocated[0].dir, path.join('/custom/senpi-agent', 'sessions'));
  assert.equal(relocated[1].dir, path.join(homeDir, '.omo', 'agent', 'sessions'));
  assert.equal(relocated.at(-1).dir, '/custom/sessions');
});

test('shared home-relative directories retain exact source roots, checks and watch candidates', () => {
  const homeDir = path.join(path.sep, 'tmp', 'source-home');
  const clients = 'droid,qwen,omp,commandcode';
  const expected = {
    droid: [{ id: 'droid-sessions', dir: path.join(homeDir, '.factory', 'sessions') }],
    qwen: [{ id: 'qwen-projects', dir: path.join(homeDir, '.qwen', 'projects') }],
    omp: [{ id: 'omp-sessions', dir: path.join(homeDir, '.omp', 'agent', 'sessions') }],
    commandcode: [{ id: 'commandcode-projects', dir: path.join(homeDir, '.commandcode', 'projects') }]
  };
  for (const platform of ['darwin', 'linux', 'win32']) {
    const options = { homeDir, platform, env: {} };
    assert.deepEqual(clientSourceRoots(clients, options), expected);
    const candidates = clientWatchCandidates(clients, options);
    for (const [client, roots] of Object.entries(expected)) {
      assert.deepEqual(candidates[client], roots.map(({ dir }) => dir));
      assert.deepEqual(clientSourceChecks(client, options)[client].map(({ id }) => id), roots.map(({ id }) => id));
      for (const { id } of roots) assert.ok(CLIENT_SOURCE_CHECK_IDS.includes(id));
    }
  }
});

test('Pi watches transcripts and Pi Roam worker stores in every supported profile layout', () => {
  const homeDir = path.resolve('pi-home');
  const transcripts = path.join(homeDir, '.pi', 'agent', 'sessions');
  const mac = path.join(homeDir, 'Library', 'Application Support', 'Pi', 'pis');
  const windows = path.join(homeDir, 'AppData', 'Local', 'Pi', 'pis');
  const linux = path.join(homeDir, '.local', 'share', 'pi', 'pis');
  const xdg = path.join(homeDir, 'xdg');
  const local = path.join(homeDir, 'local');
  for (const platform of ['darwin', 'linux', 'win32']) {
    const roots = clientWatchCandidates('pi', { homeDir, platform, env: {} });
    assert.deepEqual(roots.pi, [transcripts, mac, windows, linux]);
    assert.deepEqual(clientSourceRoots('pi', { homeDir, platform, env: {} }).pi, [
      { id: 'pi-sessions', dir: transcripts },
      ...[mac, windows, linux].map(dir => ({ id: 'pi-sessions', dir, optional: true }))
    ]);
    const options = { homeDir, platform, env: { XDG_DATA_HOME: xdg, LOCALAPPDATA: local } };
    const watched = clientWatchCandidates('pi', options);
    const stores = [mac, windows, path.join(xdg, 'pi', 'pis')];
    if (platform === 'win32') stores.push(path.join(local, 'Pi', 'pis'));
    assert.deepEqual(watched.pi, [transcripts, ...stores]);
    const ignore = { pi: watchIgnoreMatcher('pi', options) };
    assert.deepEqual(clientsForWatchPath(path.join(transcripts, 'project', 'session.jsonl'), watched, ignore), ['pi']);
    for (const root of stores) {
      const file = path.join(root, 'agent-1', 'workers', 'session', 'store.sqlite');
      for (const suffix of ['', '-wal', '-shm']) {
        assert.deepEqual(clientsForWatchPath(file + suffix, watched), ['pi']);
      }
      assert.deepEqual(clientsForWatchPath(file, watched, ignore), ['pi']);
      assert.deepEqual(clientsForWatchPath(file + '-wal', watched, ignore), ['pi']);
      for (const relative of ['agent-1/server/store.sqlite', 'agent-1.migrating/workers/session/store.sqlite',
        'agent-1/workers/session/backup/store.sqlite', 'agent-1/workers/session/other.sqlite']) {
        assert.deepEqual(clientsForWatchPath(path.join(root, relative), watched, ignore), []);
      }
    }
  }
});

test('Pi Roam alone enables the Pi source and restricts traversal to worker sessions', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-roam-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const options = { homeDir, platform: 'win32', env: { LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local') } };
  const root = path.join(options.env.LOCALAPPDATA, 'Pi', 'pis');
  const pi = path.join(root, 'default');
  const workers = path.join(pi, 'workers');
  const session = path.join(workers, 'session');
  fs.mkdirSync(session, { recursive: true });
  assert.equal(clientWatchCandidates('pi', options).pi.filter(dir => dir === root).length, 1);
  assert.deepEqual(watchClientRootsForClients('pi', options).pi, [root]);
  assert.deepEqual(clientSourceChecks('pi', options).pi, [{ id: 'pi-sessions', exists: true }]);
  const ignore = watchIgnoreMatcher('pi', options);
  for (const dir of [root, pi, workers, session]) assert.equal(ignore(dir), false);
  const server = path.join(pi, 'server');
  fs.mkdirSync(server);
  assert.equal(ignore(server), true);
  if (process.platform !== 'win32') {
    const linked = path.join(workers, 'linked');
    fs.symlinkSync(server, linked);
    assert.equal(ignore(linked), true);
    const store = path.join(session, 'store.sqlite');
    fs.symlinkSync(path.join(server, 'store.sqlite'), store);
    assert.equal(ignore(store), true);
  }
});

test('Claude source roots follow CLAUDE_CONFIG_DIR like tokscale', () => {
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalHomedir = os.homedir;
  os.homedir = () => path.join(path.sep, 'home', 'alice');
  process.env.CLAUDE_CONFIG_DIR = path.join(path.sep, 'srv', 'claude-config');
  try {
    assert.deepEqual(clientSourceRoots('claude').claude.filter(({ optional }) => !optional), [
      { id: 'claude-projects', dir: path.join(path.sep, 'srv', 'claude-config', 'projects') },
      { id: 'claude-transcripts', dir: path.join(path.sep, 'srv', 'claude-config', 'transcripts') }
    ]);
  } finally {
    os.homedir = originalHomedir;
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  }
});

// The two self-synced caches resolve differently upstream and the difference is
// load-bearing on Windows without an override: Cursor stays home-relative, while
// antigravity.rs routes through get_config_dir(). Assert both in one place so a
// future tidy-up cannot quietly collapse them onto whichever one it noticed.
test('the default Cursor cache stays home-relative while Antigravity follows the config dir', () => {
  const homeDir = 'C:\\Users\\alice';
  const appData = 'C:\\Users\\alice\\AppData\\Roaming';
  const configAppData = process.platform === 'win32'
    ? (require('../../src/shared/windowsKnownFolders').nativeWindowsFolders().roaming || appData)
    : appData;
  const env = { APPDATA: appData };
  const roots = clientSourceRoots('cursor,antigravity', { homeDir, platform: 'win32', env });

  assert.deepEqual(roots.cursor, [{
    id: 'tokscale-cursor-cache',
    dir: path.join(homeDir, '.config', 'tokscale', 'cursor-cache')
  }]);
  assert.deepEqual(roots.antigravity, [{
    id: 'tokscale-antigravity-cache',
    dir: path.join(configAppData, 'tokscale', 'antigravity-cache')
  }, {
    id: 'antigravity-extension-data',
    dir: path.join(homeDir, '.gemini', 'antigravity', 'conversations')
  }, {
    id: 'antigravity-extension-data',
    dir: path.win32.join(homeDir, '.gemini', 'antigravity-ide', 'conversations'),
    optional: true
  }, {
    id: 'antigravity-extension-data',
    dir: path.win32.join(homeDir, '.gemini', 'antigravity-insiders', 'conversations'),
    optional: true
  }]);
  // The sync lock lives inside the Antigravity cache, so it has to move with it.
  assert.equal(
    antigravitySyncLockPath(homeDir, env, 'win32'),
    path.join(configAppData, 'tokscale', 'antigravity-cache', 'sync.lock')
  );
});

test('TOKSCALE_CONFIG_DIR moves both self-synced caches', () => {
  const homeDir = 'C:\\Users\\alice';
  const env = {
    APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
    TOKSCALE_CONFIG_DIR: 'C:\\iso\\tokscale'
  };
  const roots = clientSourceRoots('cursor,antigravity', { homeDir, platform: 'win32', env });

  assert.deepEqual(roots.cursor, [{
    id: 'tokscale-cursor-cache',
    dir: path.join(env.TOKSCALE_CONFIG_DIR, 'cursor-cache')
  }]);
  assert.deepEqual(roots.antigravity, [{
    id: 'tokscale-antigravity-cache',
    dir: path.join('C:\\iso\\tokscale', 'antigravity-cache')
  }, {
    id: 'antigravity-extension-data',
    dir: path.join(homeDir, '.gemini', 'antigravity', 'conversations')
  }, {
    id: 'antigravity-extension-data',
    dir: path.win32.join(homeDir, '.gemini', 'antigravity-ide', 'conversations'),
    optional: true
  }, {
    id: 'antigravity-extension-data',
    dir: path.win32.join(homeDir, '.gemini', 'antigravity-insiders', 'conversations'),
    optional: true
  }]);
});

// Tokscale resolves Proma and the fork's Qoder CN from tokscale-core home_dir()
// too, so their watch roots must follow the same redirect rather than the Win32
// profile.
test('home-relative Proma and Qoder CN roots follow an absolute Windows HOME override', () => {
  const roots = clientSourceRoots('proma,qodercn', {
    homeDir: 'C:\\Users\\alice',
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming', HOME: 'D:\\profiles\\alice' }
  });

  assert.deepEqual(roots.proma, ['.proma', '.proma-dev'].flatMap((base) => [
    ['agent-sessions'], ['sdk-config', 'sessions'], ['sdk-config', 'projects']
  ].map((dir) => ({ id: 'proma-sessions', dir: path.join('D:\\profiles\\alice', base, ...dir) }))));
  assert.deepEqual(roots.qodercn.find(({ id }) => id === 'qodercn-projects'), {
    id: 'qodercn-projects',
    dir: path.join('D:\\profiles\\alice', '.qoder-cn', 'projects')
  });
});

// tokscale-core home_dir() prefers an absolute $HOME on Windows, and cursor.rs
// builds its cache path on top of it, so the probe has to follow that redirect.
test('the Cursor cache follows an absolute Windows HOME override', () => {
  const roots = clientSourceRoots('cursor', {
    homeDir: 'C:\\Users\\alice',
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming', HOME: 'D:\\profiles\\alice' }
  });

  assert.deepEqual(roots.cursor, [{
    id: 'tokscale-cursor-cache',
    dir: path.join('D:\\profiles\\alice', '.config', 'tokscale', 'cursor-cache')
  }]);
});

test('source resolution feeds watcher paths and exact-file diagnostics without changing the root contract', () => {
  const homeDir = path.join(os.tmpdir(), 'source-resolution');
  const env = { XDG_DATA_HOME: path.join(homeDir, 'xdg') };
  const options = {
    homeDir,
    platform: process.platform,
    env,
    customScanPaths: { codex: [path.join(homeDir, 'extra-codex')] }
  };
  const roots = clientSourceRoots('copilot,codex,amp,zcode', options);
  assert.deepEqual(roots.codex.slice(0, 2), [
    { id: 'codex-sessions', dir: path.join(homeDir, '.codex', 'sessions') },
    { id: 'codex-sessions', dir: path.join(homeDir, '.codex', 'archived_sessions') }
  ]);
  assert.deepEqual(roots.codex.at(-1), { id: 'custom-scan-path', dir: path.join(homeDir, 'extra-codex'), custom: true });
  assert.ok(roots.amp.some(({ dir }) => dir === path.join(homeDir, 'xdg', 'amp', 'threads')));
  assert.equal(roots.amp.at(-1).optional, true);
  const zcodeDb = roots.zcode.find((root) => root.id === 'zcode-cli-db');
  assert.deepEqual(zcodeDb, {
    id: 'zcode-cli-db',
    dir: path.join(homeDir, '.zcode', 'cli', 'db'),
    sourcePath: path.join(homeDir, '.zcode', 'cli', 'db', 'db.sqlite')
  });
  assert.deepEqual(clientWatchCandidates('zcode,codex,amp', options).zcode, roots.zcode.map((root) => root.dir));
  assert.deepEqual(clientSourceChecks('zcode', options).zcode.map((check) => check.id), ['zcode-projects', 'zcode-cli-db']);
  assert.equal(clientDiagnosticRoots('zcode', options).zcode.find((root) => root.id === 'zcode-cli-db').dir, zcodeDb.sourcePath);
});

test('Muse watches the same XDG sessions root used for source detection', () => {
  const homeDir = path.join(os.tmpdir(), 'muse-source-home');
  const env = { XDG_DATA_HOME: path.join(homeDir, 'xdg') };
  const options = { homeDir, env };
  const dir = path.join(env.XDG_DATA_HOME, 'muse', 'sessions');
  assert.deepEqual(clientSourceRoots('muse', options).muse, [{ id: 'muse-sessions', dir }]);
  assert.deepEqual(clientWatchCandidates('muse', options).muse, [dir]);
  assert.deepEqual(clientSourceChecks('muse', options).muse.map((check) => check.id), ['muse-sessions']);
});

test('fx watches the home-relative sessions root used for source detection', () => {
  const homeDir = path.join(os.tmpdir(), 'fx-source-home');
  const options = { homeDir };
  const dir = path.join(homeDir, '.fx', 'sessions');
  assert.deepEqual(clientSourceRoots('fx', options).fx, [{ id: 'fx-sessions', dir }]);
  assert.deepEqual(clientWatchCandidates('fx', options).fx, [dir]);
  assert.deepEqual(clientSourceChecks('fx', options).fx.map((check) => check.id), ['fx-sessions']);
});

test('MiniMax Code watches every runtime store and the headless captures', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-mcode-source-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-mcode-linked-'));
  try {
    fs.mkdirSync(path.join(homeDir, '.minimax-work'));
    fs.mkdirSync(path.join(homeDir, '.minimax'));
    fs.symlinkSync(path.join(homeDir, '.minimax'), path.join(homeDir, '.mavis'), 'junction');
    // A profile that is itself a link is still read by the fork, so it is watched too.
    fs.symlinkSync(elsewhere, path.join(homeDir, '.mavis-team'), 'junction');
    const env = { HOME: homeDir };
    const options = { homeDir, env };
    const sessions = (name) => path.join(homeDir, name, 'v2', 'sessions');
    const headless = (...parts) => path.join(homeDir, ...parts, 'tokscale', 'headless', 'mcode');
    assert.deepEqual(clientSourceRoots('mcode', options).mcode, [
      { id: 'mcode-sessions', dir: sessions('.minimax') },
      { id: 'mcode-sessions', dir: sessions('.mavis-team'), optional: true },
      { id: 'mcode-sessions', dir: sessions('.minimax-work'), optional: true },
      { id: 'mcode-sessions', dir: headless('.config'), optional: true },
      { id: 'mcode-sessions', dir: headless('Library', 'Application Support'), optional: true }
    ]);

    const custom = path.join(homeDir, 'custom-data');
    const overridden = clientSourceRoots('mcode', { homeDir, env: { ...env, MAVIS_DATA_DIR: custom } }).mcode;
    assert.deepEqual(overridden.slice(0, 1), [{ id: 'mcode-sessions', dir: path.join(custom, 'v2', 'sessions') }]);

    const relocated = path.join(homeDir, 'relocated-minimax');
    const withCustom = clientSourceRoots('mcode', { ...options, customScanPaths: { mcode: [relocated] } }).mcode;
    assert.deepEqual(withCustom.slice(-1), [{ id: 'custom-scan-path', dir: relocated, custom: true }]);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('source observations keep exact files, optional roots and WSL health in sync with diagnostics', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-source-observations-'));
  const previousHome = os.homedir;
  const previousGeminiHome = process.env.GEMINI_CLI_HOME;
  os.homedir = () => homeDir;
  delete process.env.GEMINI_CLI_HOME;
  try {
    // On Windows the tokscale config root comes from the native Roaming folder,
    // not the stubbed home, so name it here to keep the cache check hermetic.
    const env = { TOKSCALE_CONFIG_DIR: path.join(homeDir, '.config', 'tokscale') };
    const options = { homeDir, platform: process.platform, env, wslDetected: ['hermes'] };
    const dbDir = path.join(homeDir, '.zcode', 'cli', 'db');
    const capture = path.join(homeDir, '.config', 'tokscale', 'headless', 'codex');
    fs.mkdirSync(dbDir, { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });
    const observe = () => ({
      checks: clientSourceChecks('zcode,codex,antigravity,hermes', options),
      diagnostics: clientDiagnosticRoots('zcode,codex,antigravity,hermes', options),
      visible: visibleDiagnosticRoots('zcode,codex,antigravity,hermes', options)
    });
    const missing = observe();
    const zcode = missing.diagnostics.zcode.find((root) => root.id === 'zcode-cli-db');
    assert.equal(zcode.dir, path.join(dbDir, 'db.sqlite'));
    assert.equal(zcode.exists, false, 'a watch parent is not an existing database');
    assert.deepEqual(missing.checks.zcode.find((check) => check.id === 'zcode-cli-db'), { id: 'zcode-cli-db', exists: false });
    assert.equal(missing.visible.codex.some((root) => root.dir === capture), false);
    assert.equal(missing.diagnostics.codex.find((root) => root.dir === capture).optional, true);
    assert.equal(missing.checks.codex.some((check) => check.id === 'codex-sessions'), true);
    assert.deepEqual(missing.checks.hermes.at(-1), { id: 'wsl-home', exists: true });
    assert.equal(deriveClientHealth('hermes', { clients: {} }, { sourceChecks: missing.checks }).clients.hermes.overall, 'waiting');
    assert.deepEqual(missing.checks.antigravity.map(({ id, exists }) => ({ id, exists })), [
      { id: 'tokscale-antigravity-cache', exists: false },
      { id: 'antigravity-extension-data', exists: false },
      { id: 'antigravity-ide-source', exists: true },
      { id: 'antigravity-cli-data', exists: false }
    ]);
    assert.equal(clientDataDirPresence('antigravity', { sourceChecks: missing.checks }).antigravity, true);

    fs.writeFileSync(path.join(dbDir, 'db.sqlite'), '');
    fs.mkdirSync(capture, { recursive: true });
    const extensionDir = path.join(homeDir, '.gemini', 'antigravity', 'conversations');
    fs.mkdirSync(extensionDir, { recursive: true });
    const present = observe();
    assert.deepEqual(present.checks.zcode.find((check) => check.id === 'zcode-cli-db'), { id: 'zcode-cli-db', exists: true });
    assert.equal(present.diagnostics.zcode.find((root) => root.id === 'zcode-cli-db').exists, true);
    assert.equal(present.visible.codex.some((root) => root.dir === capture), true);
    assert.equal(clientDataDirPresence('zcode', { sourceChecks: present.checks }).zcode, true);
    assert.deepEqual(present.checks.antigravity.find((check) => check.id === 'antigravity-extension-data'),
      { id: 'antigravity-extension-data', exists: true });
    assert.equal(present.diagnostics.antigravity.find((root) => root.id === 'antigravity-extension-data').dir, extensionDir);
  } finally {
    os.homedir = previousHome;
    if (previousGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = previousGeminiHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('Copilot and CodeBuddy source roots follow the injected platform and AppData', () => {
  const homeDir = path.resolve('fixture-home');
  const env = {
    APPDATA: path.join(homeDir, 'roaming'),
    LOCALAPPDATA: path.join(homeDir, 'local')
  };
  const rootsFor = (platform) => clientSourceRoots('copilot,codebuddy', { homeDir, platform, env });
  const workspace = path.join(env.APPDATA, 'Code', 'User', 'workspaceStorage');
  const windowsLogs = path.join(env.LOCALAPPDATA, 'CodeBuddyExtension', 'Logs');
  const windows = rootsFor('win32');
  assert.ok(windows.copilot.some(({ dir }) => dir === workspace));
  assert.ok(windows.codebuddy.some(({ dir }) => dir === windowsLogs));

  const mac = rootsFor('darwin');
  const macLogs = path.join(homeDir, 'Library', 'Application Support', 'CodeBuddyExtension', 'Logs');
  assert.ok(mac.codebuddy.some(({ dir }) => dir === macLogs));
  assert.ok(!mac.copilot.some(({ dir }) => dir === workspace));
  assert.ok(!mac.codebuddy.some(({ dir }) => dir === windowsLogs));
});

test('labelling roots keeps diagnostics separate from watcher roots', () => {
  const roots = clientSourceRoots(KNOWN_CLIENTS);
  const candidates = clientWatchCandidates(KNOWN_CLIENTS);
  assert.deepEqual(Object.keys(candidates).sort(), Object.keys(roots).sort());
  for (const [client, dirs] of Object.entries(candidates)) {
    const expected = roots[client]
      .filter((root) => (
        !(client === 'copilot' && ['copilot-otel', 'copilot-session-state'].includes(root.id))
        && root.id !== 'kiro-ide-globalstorage'
        && !(client === 'amp' && root.id === 'amp-threads' && root.optional)
      ))
      .map((root) => root.dir);
    if (client === 'senpi') {
      // Discovery ancestors are watch targets, while diagnostics continue to
      // describe only the transcript sources. Their pruning is covered by
      // senpiSources.test.js.
      for (const dir of expected) assert.ok(dirs.includes(dir));
    } else assert.deepEqual(dirs, expected);
  }
});

// Several paths of the same kind are one check: Copilot's workspaceStorage has a
// variant per platform and only one of them can exist, so reporting four checks
// with three absent would read as breakage on a healthy machine.
test('clientSourceChecks collapses same-kind roots into one entry', () => {
  const checks = clientSourceChecks('copilot,zed,cline,antigravity', { antigravityAcpPaths: [] });
  const ids = (client) => checks[client].map((check) => check.id);
  // The desktop and CLI databases are distinct sources, not same-kind variants:
  // both can exist at once, so each reports its own check.
  assert.deepEqual(ids('copilot'), ['copilot-otel', 'copilot-session-state', 'copilot-data', 'copilot-session-store', 'vscode-workspace-storage', 'vscode-empty-window-sessions']);
  assert.deepEqual(ids('zed'), ['zed-threads']);
  assert.deepEqual(ids('cline'), ['cline-tasks', 'cline-cli-sessions']);
  // The extension database is a direct parser source alongside the synced IDE
  // cache and the separate CLI database.
  assert.deepEqual(ids('antigravity'), [
    'tokscale-antigravity-cache', 'antigravity-extension-data', 'antigravity-ide-source', 'antigravity-cli-data'
  ]);
  for (const list of Object.values(checks)) {
    for (const check of list) assert.equal(typeof check.exists, 'boolean');
  }
});

test('Kilo source health covers its CLI database and extension tasks', () => {
  assert.deepEqual(
    clientSourceChecks('kilo').kilo.map((check) => check.id),
    ['kilo-db', 'kilocode-tasks']
  );
});

test('Qoder CN source health checks only current JSONL projects', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-qodercn-health-'));
  const projectsPath = path.join(tempRoot, 'projects');
  const options = { homeDir: tempRoot, env: {
    TOKEN_MONITOR_QODER_CN_DB_PATH: path.join(tempRoot, 'retired', 'local.db'),
    TOKEN_MONITOR_QODER_CN_PROJECTS_PATH: projectsPath
  } };
  try {
    const roots = clientSourceRoots('qodercn', options).qodercn;
    assert.deepEqual(roots.map(root => root.id), ['qodercn-projects']);
    assert.equal(roots[0].dir, projectsPath);
    assert.deepEqual(clientSourceChecks('qodercn', options).qodercn, [{ id: 'qodercn-projects', exists: false }]);
    fs.mkdirSync(projectsPath);
    assert.deepEqual(clientSourceChecks('qodercn', options).qodercn, [{ id: 'qodercn-projects', exists: true }]);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('Qoder CN roots honor the injected environment over process globals', () => {
  const roots = clientSourceRoots('qodercn', { homeDir: '/inject', platform: 'darwin',
    env: { TOKEN_MONITOR_QODER_CN_PROJECTS_PATH: '/inject/cn/projects' } }).qodercn;
  assert.equal(roots[0].id, 'qodercn-projects');
  assert.equal(roots[0].dir, path.resolve('/inject/cn/projects'));
});

test('diagnostic roots expose antigravity native sources without treating them as watch roots', () => {
  const options = { antigravityAcpPaths: [] };
  const diagnostics = clientDiagnosticRoots('antigravity', options).antigravity;
  assert.deepEqual(diagnostics.map(({ id }) => id), [
    'antigravity-ide-source',
    'antigravity-ide-source',
    'antigravity-ide-source',
    'antigravity-cli-data',
    'tokscale-antigravity-cache',
    'antigravity-extension-data',
    'antigravity-extension-data',
    'antigravity-extension-data'
  ]);
  assert.deepEqual(
    diagnostics.slice(0, 3).map(({ dir }) => dir.split(/[\\/]/).at(-1)),
    ['antigravity', 'antigravity-ide', 'antigravity-backup']
  );
  assert.equal(diagnostics[3].dir.split(/[\\/]/).at(-1), 'conversations');
  assert.equal(diagnostics[5].dir, path.join(os.homedir(), '.gemini', 'antigravity', 'conversations'));
  for (const root of diagnostics) {
    assert.equal(typeof root.dir, 'string');
    assert.equal(typeof root.exists, 'boolean');
  }
  assert.deepEqual(
    clientWatchCandidates('antigravity', options).antigravity,
    clientSourceRoots('antigravity', options).antigravity.map(({ dir }) => dir),
    'the native source roots add diagnostics, not duplicate watches'
  );
});

// Every `overall` turns on whether a directory exists, so the filesystem is
// stated rather than depended on: a developer machine with Claude installed and
// a CI runner without it must not disagree about the same input.
const SOURCE_CHECKS = {
  claude: [{ id: 'claude-projects', exists: true }, { id: 'claude-transcripts', exists: false }],
  codex: [{ id: 'codex-sessions', exists: true }],
  cursor: [{ id: 'tokscale-cursor-cache', exists: false }],
  antigravity: [
    { id: 'tokscale-antigravity-cache', exists: true },
    { id: 'antigravity-ide-source', exists: true },
    { id: 'antigravity-cli-data', exists: false }
  ]
};

test('deriveClientHealth reports every tracked client within the declared shape', () => {
  const health = deriveClientHealth('claude,codex,cursor,antigravity', { clients: { claude: 1234 } }, { sourceChecks: SOURCE_CHECKS });
  assert.equal(health.version, CLIENT_HEALTH_VERSION);
  assert.deepEqual(Object.keys(health.clients), ['claude', 'codex', 'cursor', 'antigravity']);
  for (const [client, entry] of Object.entries(health.clients)) {
    assert.ok(CLIENT_HEALTH_OVERALL_STATES.includes(entry.overall), `${client} overall`);
    assert.equal(entry.overall, deriveClientOverall(entry), `${client} overall must follow its own core`);
    for (const check of entry.source.checks || []) {
      assert.ok(CLIENT_SOURCE_CHECK_IDS.includes(check.id), `${client} emitted ${check.id}`);
    }
  }
  // Claude's second root is absent, but it has usage — so no detail is attached.
  assert.equal(health.clients.claude.data.liveTokens, 1234);
  assert.equal(health.clients.claude.overall, 'healthy');
  assert.equal(Object.hasOwn(health.clients.claude.source, 'checks'), false);
  assert.equal(Object.hasOwn(health.clients.claude, 'diagnostics'), false);
  // Antigravity has the same partial source and no usage. Its roots are
  // alternatives rather than dependencies, so a missing one is evidence in
  // `checks`, never a fault of its own.
  assert.deepEqual(health.clients.antigravity.source.checks, SOURCE_CHECKS.antigravity);
  assert.deepEqual(health.clients.antigravity.diagnostics, [{ code: 'no-usage-observed' }]);
  assert.equal(health.clients.cursor.overall, 'unavailable');
  assert.deepEqual(health.clients.cursor.diagnostics, [{ code: 'source-missing' }]);
  // The two self-synced clients report their sync lane; everyone else is direct.
  assert.equal(health.clients.claude.collection.state, 'direct');
  assert.equal(health.clients.codex.collection.state, 'direct');
  assert.ok(['idle', 'pending', 'ok', 'failed'].includes(health.clients.cursor.collection.state));
  assert.equal(deriveClientHealth('', {}), null);
});

// The same shape rules, against whatever this machine actually has. Asserts only
// what holds on any filesystem — the test above pins the values.
test('deriveClientHealth holds its own invariants against a real machine', () => {
  const health = deriveClientHealth(KNOWN_CLIENTS, { clients: {} });
  const checks = clientSourceChecks(KNOWN_CLIENTS);
  for (const [client, entry] of Object.entries(health.clients)) {
    assert.equal(entry.overall, deriveClientOverall(entry), `${client} overall must follow its own core`);
    assert.equal(entry.source.checkedCount, (checks[client] || []).length);
    for (const check of entry.source.checks || []) {
      assert.ok(CLIENT_SOURCE_CHECK_IDS.includes(check.id), `${client} emitted ${check.id}`);
    }
    if (entry.overall === 'healthy') {
      assert.equal(Object.hasOwn(entry, 'diagnostics'), false, `${client} healthy but carries diagnostics`);
      assert.equal(Object.hasOwn(entry.source, 'checks'), false, `${client} healthy but carries checks`);
    }
  }
});

test('deriveClientHealth carries the self-sync lane into the record', () => {
  const clock = { now: 1_700_000_000_000 };
  const throttle = createSelfSyncThrottle({ now: () => clock.now });
  const options = {
    selfSyncThrottle: throttle,
    sourceChecks: { cursor: [{ id: 'tokscale-cursor-cache', exists: true }] }
  };

  assert.equal(deriveClientHealth('cursor', {}, options).clients.cursor.collection.state, 'idle');

  const attempt = throttle.beginAttempt('cursor');
  const pending = deriveClientHealth('cursor', {}, options).clients.cursor;
  assert.equal(pending.collection.state, 'pending');
  assert.equal(pending.collection.lastAttemptAt, new Date(clock.now).toISOString());
  assert.equal(Object.hasOwn(pending.collection, 'lastSuccessAt'), false);

  clock.now += 5000;
  throttle.completeAttempt('cursor', attempt, true, 'sync-timeout');
  const failed = deriveClientHealth('cursor', { clients: { cursor: 500 } }, options).clients.cursor;
  assert.equal(failed.collection.state, 'failed');
  assert.equal(failed.collection.syncFailureStage, 'timeout');
  assert.equal(failed.collection.syncDetailCode, 'unknown');
  assert.equal(Object.hasOwn(failed.collection, 'syncExitCode'), false);
  assert.equal(failed.overall, 'attention');
  assert.deepEqual(failed.diagnostics, [{ code: 'sync-timeout' }]);

  clock.now += 5000;
  const second = throttle.beginAttempt('cursor');
  throttle.completeAttempt('cursor', second, false);
  const ok = deriveClientHealth('cursor', { clients: { cursor: 500 } }, options).clients.cursor;
  assert.equal(ok.collection.state, 'ok');
  assert.equal(ok.collection.lastSuccessAt, new Date(clock.now).toISOString());
  assert.equal(Object.hasOwn(ok.collection, 'syncFailureStage'), false);
  assert.equal(Object.hasOwn(ok.collection, 'syncDetailCode'), false);
  assert.equal(Object.hasOwn(ok.collection, 'syncExitCode'), false);
  assert.equal(ok.overall, 'healthy');
  // A healthy client keeps its sync stamps: "last synced two minutes ago" is the
  // answer to "why is today still 0", not a fault report.
  assert.ok(ok.collection.lastAttemptAt);
});

test('a self-sync failure reports a code and never its stderr', () => {
  const throttle = createSelfSyncThrottle({ now: () => 1 });
  const attempt = throttle.beginAttempt('antigravity');
  throttle.completeAttempt('antigravity', attempt, true, 'ENOENT: /Users/alice/.gemini missing');
  assert.equal(throttle.syncStatus('antigravity').failureCode, 'sync-failed');
  const later = throttle.beginAttempt('antigravity');
  throttle.completeAttempt('antigravity', later, true, 'sync-exit-error');
  assert.equal(throttle.syncStatus('antigravity').failureCode, 'sync-exit-error');
});

test('client health preserves safe process-exit evidence and drops unsafe metadata', () => {
  const valid = normalizeClientHealth({
    clients: {
      antigravity: {
        ...core({
          collection: {
            state: 'failed',
            syncFailureStage: 'process-exit',
            syncDetailCode: 'rpc-failed',
            syncExitCode: 17
          }
        }),
        diagnostics: [{ code: 'sync-exit-error' }]
      }
    }
  });
  assert.equal(valid.clients.antigravity.collection.syncFailureStage, 'process-exit');
  assert.equal(valid.clients.antigravity.collection.syncDetailCode, 'rpc-failed');
  assert.equal(valid.clients.antigravity.collection.syncExitCode, 17);

  const unsafe = normalizeClientHealth({
    clients: {
      antigravity: {
        ...core({
          collection: {
            state: 'failed',
            syncFailureStage: '/Users/alice/private',
            syncDetailCode: '/Users/alice/private',
            syncExitCode: '17; rm -rf'
          }
        }),
        diagnostics: [{ code: 'sync-exit-error' }]
      }
    }
  });
  assert.equal(unsafe.clients.antigravity.collection.syncFailureStage, 'unknown');
  assert.equal(unsafe.clients.antigravity.collection.syncDetailCode, 'unknown');
  assert.equal(Object.hasOwn(unsafe.clients.antigravity.collection, 'syncExitCode'), false);
});

test('sync detail classification is conservative and emits only closed codes', () => {
  assert.deepEqual([...CLIENT_SYNC_DETAIL_CODES].sort(), [
    'authentication-failed',
    'cache-write-failed',
    'invalid-response',
    'language-server-not-found',
    'network-failed',
    'network-timeout',
    'permission-denied',
    'rpc-failed',
    'sync-lock-present',
    'unknown'
  ].sort());
  assert.equal(
    classifyClientSyncDetailCode({
      client: 'antigravity',
      text: 'Failed to connect to Antigravity RPC on port 12345'
    }),
    'rpc-failed'
  );
  assert.equal(
    classifyClientSyncDetailCode({
      client: 'antigravity',
      text: 'Windows process discovery returned no data; cannot discover Antigravity language servers'
    }),
    'language-server-not-found'
  );
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'Cursor API returned status 401' }), 'authentication-failed');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'Invalid response from Cursor API - expected CSV format' }), 'invalid-response');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'Failed to persist file: Permission denied /Users/alice' }), 'permission-denied');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'spawn EPERM' }), 'permission-denied');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'Failed to write to cache manifest' }), 'cache-write-failed');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'Connection refused by Cursor API' }), 'network-failed');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'The request timed out' }), 'network-timeout');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'HTTPS request timed out' }), 'network-timeout');
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'tokscale cursor sync timed out after 30000ms' }), null);
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'ETIMEDOUT while connecting to Cursor API' }), 'network-timeout');
  assert.equal(
    classifyClientSyncDetailCode({
      client: 'antigravity',
      text: "Error: Antigravity sync lock at '/Users/alice/.config/tokscale/antigravity-cache/sync.lock' already exists."
    }),
    'sync-lock-present'
  );
  assert.equal(
    classifyClientSyncDetailCode({ client: 'cursor', text: 'Cursor sync lock at /tmp/sync.lock already exists.' }),
    null,
    'the lock code is scoped to the upstream Antigravity wording'
  );
  assert.equal(classifyClientSyncDetailCode({ client: 'cursor', text: 'new upstream wording with no known meaning' }), null);
  assert.equal(
    classifyClientSyncDetailCode({
      client: 'cursor',
      text: `${'x'.repeat(MAX_SYNC_DETAIL_INPUT_LENGTH + 1)}connection refused`
    }),
    null
  );
});

test('Antigravity sync-lock detail replaces the generic process-exit diagnostic', () => {
  const health = deriveClientHealth('antigravity', { clients: {} }, {
    sourceChecks: { antigravity: [{ id: 'antigravity-ide-source', exists: true }] },
    selfSyncThrottle: {
      syncStatus() {
        return {
          state: 'failed',
          failureCode: 'sync-exit-error',
          failureStage: 'process-exit',
          detailCode: 'sync-lock-present',
          exitCode: 1
        };
      }
    }
  });
  const entry = health.clients.antigravity;
  assert.equal(entry.collection.syncDetailCode, 'sync-lock-present');
  assert.deepEqual(entry.diagnostics, [
    { code: 'sync-lock-present' },
    { code: 'no-usage-observed' }
  ]);
});

// lastSyncAt is the rate-limit anchor that claim() moves; a completion never
// touches it. Reading it as "when did a sync last work" is the mistake the
// separate reporting fields exist to prevent.
test('a throttled sync that never runs leaves the success stamp alone', () => {
  const clock = { now: 1_000_000 };
  const throttle = createSelfSyncThrottle({ now: () => clock.now });
  const attempt = throttle.beginAttempt('cursor');
  throttle.completeAttempt('cursor', attempt, false);
  const successAt = throttle.syncStatus('cursor').lastSuccessAt;

  clock.now += 1000;
  assert.equal(throttle.claim('cursor'), true);
  assert.equal(throttle.syncStatus('cursor').lastSuccessAt, successAt);
  assert.equal(throttle.syncStatus('cursor').state, 'ok');
});

// A client installed only inside WSL has no host directory, but its usage is
// merged into the same periods before either derivation runs — so reading the
// host filesystem alone produced a record saying `unavailable` about a client
// the very same snapshot counted half a million tokens for.
test('a WSL-only client is a client with a source, not a missing one', () => {
  const hostOnly = { hermes: [{ id: 'hermes-home', exists: false }] };
  const wslStatus = { state: 'active', detected: ['hermes'], withData: ['hermes'] };

  const withoutWsl = deriveClientHealth('hermes', { clients: { hermes: 500_000 } }, { sourceChecks: hostOnly });
  assert.equal(withoutWsl.clients.hermes.overall, 'unavailable', 'the shape this test exists to prevent');

  const checks = clientSourceChecks('hermes', { wslDetected: wslStatus.detected });
  assert.ok(checks.hermes.some((check) => check.id === 'wsl-home' && check.exists));

  const withWsl = deriveClientHealth('hermes', { clients: { hermes: 500_000 } }, {
    sourceChecks: { hermes: [...hostOnly.hermes, { id: 'wsl-home', exists: true }] },
    wslStatus
  });
  assert.equal(withWsl.clients.hermes.source.state, 'detected');
  assert.equal(withWsl.clients.hermes.overall, 'healthy');
  assert.equal(Object.hasOwn(withWsl.clients.hermes, 'diagnostics'), false);
  // And it agrees with the legacy field derived from the same signals.
  assert.equal(deriveLegacyClientStatus(withWsl.clients.hermes), 'active');
});

test('a WSL marker with no usage waits rather than reading as absent', () => {
  const health = deriveClientHealth('hermes', { clients: {} }, {
    sourceChecks: { hermes: [{ id: 'hermes-home', exists: false }, { id: 'wsl-home', exists: true }] },
    wslStatus: { state: 'active', detected: ['hermes'], withData: [] }
  });
  assert.equal(health.clients.hermes.source.state, 'detected');
  assert.equal(health.clients.hermes.overall, 'waiting');
  assert.deepEqual(health.clients.hermes.diagnostics, [{ code: 'no-usage-observed' }, { code: 'wsl-detected-no-data' }]);
  assert.equal(deriveLegacyClientStatus(health.clients.hermes), 'waiting');
});

// One probe per tick feeds both derivations. Two probes cost a second pass over
// every client's roots and let one snapshot call a directory both present and
// absent when it appeared between them.
test('the legacy status and the health record read the same source checks', () => {
  const sourceChecks = { codex: [{ id: 'codex-sessions', exists: true }], cursor: [{ id: 'tokscale-cursor-cache', exists: false }] };
  const status = deriveClientStatus('codex,cursor', { clients: { codex: 12 } }, { sourceChecks });
  const health = deriveClientHealth('codex,cursor', { clients: { codex: 12 } }, { sourceChecks });
  assert.deepEqual(status, { codex: 'active', cursor: 'missing' });
  for (const client of ['codex', 'cursor']) {
    assert.equal(deriveLegacyClientStatus(health.clients[client]), status[client], client);
  }
});

test('clientActivityDaysFromHistory takes the newest day with usage per client', () => {
  const days = clientActivityDaysFromHistory({
    daily: [
      { date: '2026-07-30', perClient: { codex: { tokens: 10 }, claude: { tokens: 4 } } },
      { date: '2026-08-02', perClient: { codex: { tokens: 0 }, 'antigravity-cli': { tokens: 9 } } },
      { date: '2026-08-01', perClient: { codex: { tokens: 7 } } }
    ]
  });
  assert.equal(days.codex, '2026-08-01');
  assert.equal(days.claude, '2026-07-30');
  // Aliases fold onto the umbrella id the health record is keyed on.
  assert.equal(days.antigravity, '2026-08-02');
  assert.deepEqual(clientActivityDaysFromHistory(null), {});
});

// collectHistoryOnce() survives one source failing while another succeeds, so a
// refresh can legitimately come back holding only Proma's days. Swapping the map
// wholesale on any non-empty result made a *successful* refresh report less than
// the one before it.
test('a partial history refresh updates the days it knows and keeps the rest', () => {
  const previous = { codex: '2026-08-01', claude: '2026-07-30' };
  const partial = { daily: [{ date: '2026-08-04', perClient: { proma: { tokens: 12 } } }] };
  assert.deepEqual(mergeClientActivityDays(previous, partial), {
    codex: '2026-08-01',
    claude: '2026-07-30',
    proma: '2026-08-04'
  });
  // A tick that collected no history at all keeps everything.
  assert.deepEqual(mergeClientActivityDays(previous, null), previous);
  // And a client present in both moves forward.
  assert.equal(mergeClientActivityDays(previous, {
    daily: [{ date: '2026-08-04', perClient: { codex: { tokens: 9 } } }]
  }).codex, '2026-08-04');
});

test('today usage advances activity without waiting for the next history scan', () => {
  const previous = { codex: '2026-08-04', claude: '2026-08-03' };
  const days = mergeClientActivityDays(
    previous,
    { daily: [{ date: '2026-08-04', perClient: { antigravity: { tokens: 8 } } }] },
    { clients: { codex: 12, 'antigravity-cli': 9, claude: 0 } },
    '2026-08-05'
  );
  assert.deepEqual(days, {
    codex: '2026-08-05',
    claude: '2026-08-03',
    antigravity: '2026-08-05'
  });
});

test('today usage cannot move a known activity day backwards', () => {
  assert.deepEqual(
    mergeClientActivityDays(
      { codex: '2026-08-06' },
      null,
      { clients: { codex: 12 } },
      '2026-08-05'
    ),
    { codex: '2026-08-06' }
  );
});

test('the hub keeps a valid health record and drops an unusable one', () => {
  const now = new Date().toISOString();
  const base = { deviceId: 'macbook', updatedAt: now, receivedAt: now };
  const kept = normalizeDeviceRecord({
    ...base,
    clientHealth: { clients: { codex: { ...core({ data: { liveTokens: 5 } }), overall: 'unavailable' } } }
  });
  assert.equal(kept.clientHealth.clients.codex.overall, 'healthy');
  assert.equal(Object.hasOwn(normalizeDeviceRecord({ ...base, clientHealth: { clients: {} } }), 'clientHealth'), false);
  assert.equal(Object.hasOwn(normalizeDeviceRecord(base), 'clientHealth'), false);
});

// A limits-only ingest carries the previous usage forward, so the fields that
// describe where that usage came from have to travel with it — otherwise the
// diagnosis blinks out on every limits refresh and comes back on the next full
// upload. Deliberately scoped to that branch: a *full* update from an agent too
// old to send these fields is stating it has none, and preserving them there
// would strand a permanently stale diagnosis on a reused device id.
test('a limits-only ingest keeps the attribution describing the usage it carries', () => {
  const now = new Date().toISOString();
  const existing = {
    deviceId: 'macbook',
    updatedAt: now,
    receivedAt: now,
    clientStatus: { codex: 'active' },
    wslStatus: { state: 'active', detected: ['codex'], withData: ['codex'] },
    clientHealth: { clients: { codex: core({ data: { liveTokens: 5 } }) } },
    today: { totalTokens: 5, clients: { codex: 5 } }
  };

  const limitsOnly = mergeDeviceRecord(existing, {
    deviceId: 'macbook', updatedAt: now, limitsOnly: true, limits: { updatedAt: now, providers: [] }
  });
  assert.equal(limitsOnly.clientHealth.clients.codex.overall, 'healthy');
  assert.deepEqual(limitsOnly.clientStatus, { codex: 'active' });
  assert.deepEqual(limitsOnly.wslStatus.withData, ['codex']);

  // A full update that simply does not carry the fields drops them, as before.
  const full = mergeDeviceRecord(existing, { deviceId: 'macbook', updatedAt: now, today: { totalTokens: 5 } });
  assert.equal(Object.hasOwn(full, 'clientHealth'), false);
  // And an incoming health record still wins over the stored one.
  const replaced = mergeDeviceRecord(existing, {
    deviceId: 'macbook',
    updatedAt: now,
    limitsOnly: true,
    clientHealth: { clients: { codex: core({ source: { state: 'missing', detectedCount: 0, checkedCount: 1 } }) } }
  });
  assert.equal(replaced.clientHealth.clients.codex.overall, 'unavailable');
});

// `liveTokens` is what the collector scanned; the record's periods can hold more
// by the time it ships. Two restorations run afterwards, in the widget and the
// agent — and the session one, unlike the untracked-client one, does not filter
// by tracked client. This test exists because the subtraction looks like a way
// to derive archived usage and is not one.
test('liveTokens is a lower bound on the shipped period, not a copy of it', () => {
  const now = new Date('2026-08-04T12:00:00.000Z');
  const summary = {
    allTime: { totalTokens: 0, clients: {}, clientCosts: {}, models: {}, modelCosts: {}, sessions: {} }
  };
  const health = deriveClientHealth('codex', summary.allTime, {
    sourceChecks: { codex: [{ id: 'codex-sessions', exists: true }] }
  });
  assert.equal(health.clients.codex.data.liveTokens, 0);
  assert.equal(health.clients.codex.overall, 'waiting');

  const restored = applySessionUsageArchive(summary, {
    version: 1,
    sessions: {
      'codex:gone': {
        client: 'codex',
        sessionId: 'gone',
        capturedAt: now.toISOString(),
        periods: { allTime: { client: 'codex', sessionId: 'gone', totalTokens: 100, models: { 'gpt-5': 100 } } }
      }
    }
  }, { now });

  // A tracked client with a health entry, whose shipped total exceeds it.
  assert.equal(restored.allTime.clients.codex, 100);
  assert.ok(restored.allTime.clients.codex > health.clients.codex.data.liveTokens);
});

test('aggregateDevices carries health per device and never rolls it up', () => {
  const now = new Date().toISOString();
  const health = { clients: { codex: core({ data: { liveTokens: 5 } }) } };
  const aggregate = aggregateDevices([
    { deviceId: 'macbook', updatedAt: now, receivedAt: now, clientHealth: health },
    { deviceId: 'desktop', updatedAt: now, receivedAt: now }
  ], 600000);

  const byId = Object.fromEntries(aggregate.devices.map((device) => [device.deviceId, device]));
  assert.equal(byId.macbook.clientHealth.clients.codex.overall, 'healthy');
  assert.equal(Object.hasOwn(byId.desktop, 'clientHealth'), false);
  // A top-level rollup is the one shape that would reach /api/public/stats,
  // which drops `devices` and spreads everything else.
  assert.equal(Object.hasOwn(aggregate, 'clientHealth'), false);
});


test('older devices can still upload retired Qoder CN database health checks', () => {
  const source = { state: 'detected', detectedCount: 1, checkedCount: 2,
    checks: [{ id: 'qodercn-db', exists: true }, { id: 'qodercn-projects', exists: false }] };
  const health = normalizeClientHealth({ clients: { qodercn: { ...core(), source } } });
  assert.deepEqual(health.clients.qodercn.source.checks, source.checks);
});

test('Junie and OpenCodeReview source checks and watches follow their separate session trees', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-review-sources-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const options = { homeDir, env: { XDG_DATA_HOME: path.join(homeDir, 'xdg') } };
  const clients = 'junie,opencodereview';
  const junie = path.join(homeDir, '.junie', 'sessions');
  const review = path.join(homeDir, '.opencodereview', 'sessions');
  fs.mkdirSync(path.join(junie, 'session'), { recursive: true });
  fs.mkdirSync(path.join(review, 'nested', 'session'), { recursive: true });
  assert.deepEqual(clientWatchCandidates(clients, options), { junie: [junie], opencodereview: [review] });
  assert.deepEqual(clientSourceChecks(clients, options), {
    junie: [{ id: 'junie-sessions', exists: true }],
    opencodereview: [{ id: 'opencodereview-sessions', exists: true }]
  });
  const ignored = watchIgnoreMatcher(clients, options);
  assert.equal(ignored(path.join(junie, 'session', 'events.jsonl')), false);
  assert.equal(ignored(path.join(junie, 'session', 'other.jsonl')), true);
  assert.equal(ignored(path.join(review, 'nested', 'session', 'run.jsonl')), false);
  assert.equal(ignored(path.join(review, 'nested', 'session', 'config.json')), true);
});

test('Raven and Augment Code watches match their Tokscale source roots', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-raven-augment-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const clients = 'raven,augment';
  const defaultRaven = path.join(homeDir, '.raven', 'telemetry');
  const override = path.join(homeDir, 'raven data');
  const raven = path.join(override, 'telemetry');
  const augment = path.join(homeDir, '.augment', 'sessions');
  const options = { homeDir, env: { RAVEN_HOME: override, XDG_DATA_HOME: path.join(homeDir, 'xdg') } };
  for (const dir of [defaultRaven, raven, path.join(augment, 'nested')]) fs.mkdirSync(dir, { recursive: true });

  assert.deepEqual(clientWatchCandidates(clients, options), { raven: [raven], augment: [augment] });
  assert.deepEqual(clientWatchCandidates(clients, { ...options, env: { RAVEN_HOME: '   ' } }),
    { raven: [defaultRaven], augment: [augment] });
  assert.deepEqual(clientSourceChecks(clients, options), {
    raven: [{ id: 'raven-telemetry', exists: true }],
    augment: [{ id: 'augment-sessions', exists: true }]
  });

  const ignored = watchIgnoreMatcher(clients, options);
  assert.equal(ignored(path.join(raven, 'usage-2026-10-10.jsonl')), false);
  assert.equal(ignored(path.join(raven, 'usage-backup.jsonl')), true);
  assert.equal(ignored(path.join(raven, 'nested', 'usage-2026-10-10.jsonl')), true);
  assert.equal(ignored(path.join(augment, 'nested', 'session.json')), false);
  assert.equal(ignored(path.join(augment, 'nested', 'session.json.bak')), true);
});

test('Grok source checks and watches follow GROK_HOME and keep legacy and agent-host session rules separate', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-sources-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  // Name GROK_HOME `agent-host` to ensure legacy `sessions/` is never
  // misclassified by parent directory basename.
  const grokHome = path.join(homeDir, 'agent-host');
  const legacySessions = path.join(grokHome, 'sessions');
  const agentHostSessions = path.join(grokHome, 'agent-host', 'sessions');
  fs.mkdirSync(path.join(agentHostSessions, 'sess-1'), { recursive: true });
  const options = { homeDir, env: { GROK_HOME: grokHome } };

  const checks = clientSourceChecks('grok', options).grok;
  assert.deepEqual(checks, [
    { id: 'grok-sessions', exists: true },
    { id: 'grok-unified-log', exists: false }
  ]);
  // Absent optional agent-host root stays hidden from visible diagnostics until created.
  const blankHomeOptions = { homeDir, env: {} };
  assert.ok(!visibleDiagnosticRoots('grok', blankHomeOptions).grok.some(({ dir }) => dir.includes('agent-host')));
  assert.ok(visibleDiagnosticRoots('grok', options).grok.some(({ dir }) => dir === agentHostSessions));

  fs.mkdirSync(path.join(legacySessions, 'proj', 'sess-legacy'), { recursive: true });
  const ignored = watchIgnoreMatcher('grok', options);
  assert.equal(ignored(path.join(agentHostSessions, 'sess-1', 'usage.json')), false);
  assert.equal(ignored(path.join(agentHostSessions, 'sess-1', 'meta.json')), false);
  assert.equal(ignored(path.join(agentHostSessions, 'sess-1', 'grok-session-model')), false);
  assert.equal(ignored(path.join(agentHostSessions, 'sess-1', 'updates.jsonl')), true);
  assert.equal(ignored(path.join(legacySessions, 'proj', 'sess-legacy', 'updates.jsonl')), false);
  assert.equal(ignored(path.join(legacySessions, 'proj', 'sess-legacy', 'usage.json')), true);
});

test('Copilot source roots, watch policy, and OTel exporter follow COPILOT_HOME with blank fallback', (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-copilot-home-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const customHome = path.join(homeDir, 'custom-copilot');
  const insideOtel = path.join(customHome, 'otel', 'spans.jsonl');
  const outsideExporter = path.join(homeDir, 'external', 'otel.jsonl');
  fs.mkdirSync(path.join(customHome, 'otel'), { recursive: true });
  fs.mkdirSync(path.join(customHome, 'session-state', 'sess-1'), { recursive: true });
  fs.mkdirSync(path.dirname(outsideExporter), { recursive: true });

  const { copilotExporterWatch } = require('../../src/shared/clientSources');
  const { watchClientRootsForClients, watchAttributionRootsForClients, clientsForWatchPath } = require('../../src/shared/watchPolicy');

  const customEnv = { COPILOT_HOME: customHome, COPILOT_OTEL_FILE_EXPORTER_PATH: insideOtel };
  const customOptions = { homeDir, env: customEnv };
  const customRoots = clientSourceRoots('copilot', customOptions).copilot;
  assert.equal(customRoots.find(({ id }) => id === 'copilot-otel').dir, path.join(customHome, 'otel'));
  assert.equal(customRoots.find(({ id }) => id === 'copilot-session-state').dir, path.join(customHome, 'session-state'));
  assert.equal(customRoots.find(({ id }) => id === 'copilot-data').dir, customHome);
  assert.equal(customRoots.find(({ id }) => id === 'copilot-session-store').sourcePath, path.join(customHome, 'session-store.db'));
  // An exporter inside $COPILOT_HOME/otel is already covered recursively.
  assert.equal(copilotExporterWatch(homeDir, customEnv), null);
  assert.equal(customRoots.some(({ id }) => id === 'copilot-otel-exporter'), false);

  const externalEnv = { COPILOT_HOME: customHome, COPILOT_OTEL_FILE_EXPORTER_PATH: outsideExporter };
  assert.equal(copilotExporterWatch(homeDir, externalEnv)?.file, outsideExporter);

  const watchRoots = watchClientRootsForClients('copilot', customOptions);
  assert.ok(watchRoots.copilot.includes(customHome));
  const attribution = watchAttributionRootsForClients('copilot', watchRoots, customOptions);
  const ignored = watchIgnoreMatcher('copilot', customOptions);
  assert.deepEqual(clientsForWatchPath(insideOtel, attribution, { copilot: ignored }), ['copilot']);
  assert.deepEqual(clientsForWatchPath(path.join(customHome, 'session-state', 'sess-1', 'events.jsonl'), attribution, { copilot: ignored }), ['copilot']);
  assert.deepEqual(clientsForWatchPath(path.join(customHome, 'data.db-wal'), attribution, { copilot: ignored }), ['copilot']);
  assert.deepEqual(clientsForWatchPath(path.join(customHome, 'unrelated.txt'), attribution, { copilot: ignored }), []);

  // Blank/whitespace COPILOT_HOME falls back to ~/.copilot.
  const blankRoots = clientSourceRoots('copilot', { homeDir, env: { COPILOT_HOME: '   ' } }).copilot;
  assert.equal(blankRoots.find(({ id }) => id === 'copilot-data').dir, path.join(homeDir, '.copilot'));
});
