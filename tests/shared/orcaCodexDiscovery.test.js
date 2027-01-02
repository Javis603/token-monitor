// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { discoverOrcaCodexHomes } = require('../../src/shared/providers/antigravity/acpPaths');
const { clientSourceRoots } = require('../../src/shared/clientSources');
const { tokscaleExtraDirsEnv } = require('../../src/shared/customScanPaths');
const { codexSessionHomes, findCodexSessionFiles } = require('../../src/shared/sessionFiles');
const { collectorAnchorTrust, configFingerprint, localTodayKey, startCollector } = require('../../src/shared/collector');
const { readSessionActivity } = require('../../src/shared/providers/codex/sessionActivity');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { installInProcessWatchHost } = require('../helpers/watchHost');

/** @type {typeof import('node:sqlite') | null} */
let sqlite;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

installSourceEnvGuard(test);
installInProcessWatchHost(test);

/**
 * @param {import('node:test').TestContext} t
 * @param {string} prefix
 */
function makeTempHome(t, prefix) {
  const tempRoot = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  t.after(() => {
    assert.ok(path.resolve(dir).startsWith(path.resolve(tempRoot) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('discoverOrcaCodexHomes finds Orca Codex runtime home across platform layouts and env overrides', (t) => {
  const home = makeTempHome(t, 'orca-codex-home-');
  const winCodexHome = path.join(home, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  fs.mkdirSync(path.join(winCodexHome, 'sessions', '2026', '12', '30'), { recursive: true });

  const discovered = discoverOrcaCodexHomes({ homeDir: home, env: {}, platform: 'win32' });
  assert.deepEqual(discovered, [winCodexHome]);

  const overrideRoot = makeTempHome(t, 'orca-codex-override-');
  const overrideCodexHome = path.join(overrideRoot, 'codex-runtime-home', 'home');
  fs.mkdirSync(overrideCodexHome, { recursive: true });

  const withOverride = discoverOrcaCodexHomes({
    homeDir: home,
    env: { ORCA_USER_DATA_PATH: overrideRoot },
    platform: process.platform
  });
  assert.deepEqual(withOverride, [winCodexHome, overrideCodexHome]);
});

test('clientSourceRoots watches Orca Codex sessions and archived_sessions as optional roots', (t) => {
  const home = makeTempHome(t, 'orca-codex-watch-');
  const orcaCodexHome = path.join(home, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  fs.mkdirSync(path.join(orcaCodexHome, 'sessions'), { recursive: true });

  const roots = /** @type {Record<string, Array<{ dir: string, optional?: boolean }>>} */ (
    clientSourceRoots('codex', { homeDir: home, env: {}, platform: 'win32' })
  );
  const codexDirs = (roots.codex || []).map((r) => ({ dir: r.dir, optional: r.optional }));
  assert.ok(codexDirs.some((r) => r.dir === path.join(orcaCodexHome, 'sessions') && r.optional === true));
  assert.ok(codexDirs.some((r) => r.dir === path.join(orcaCodexHome, 'archived_sessions') && r.optional === true));

  // Redirected Windows HOME without APPDATA must still watch the original profile's Orca home.
  const redirected = /** @type {Record<string, Array<{ dir: string, optional?: boolean }>>} */ (
    clientSourceRoots('codex', {
      homeDir: home,
      env: { HOME: path.join(home, 'redirected-home') },
      platform: 'win32'
    })
  );
  const redirectedDirs = (redirected.codex || []).map((r) => ({ dir: r.dir, optional: r.optional }));
  assert.ok(redirectedDirs.some((r) => r.dir === path.join(orcaCodexHome, 'sessions') && r.optional === true));
});

test('tokscaleExtraDirsEnv adds Orca Codex home while deduplicating primary, custom, inherited, and comma paths', () => {
  const orcaHome = 'C:\\Users\\Alice\\AppData\\Roaming\\Orca\\codex-runtime-home\\home';
  const baseOptions = {
    platform: 'win32',
    home: 'C:\\Users\\Alice',
    env: {},
    orcaCodexHomes: [orcaHome]
  };

  assert.equal(
    tokscaleExtraDirsEnv({}, '', baseOptions),
    `codex:${orcaHome}`
  );

  // Skip when already covered by CODEX_HOME or its transcript directories.
  assert.equal(
    tokscaleExtraDirsEnv({}, '', { ...baseOptions, env: { CODEX_HOME: orcaHome } }),
    ''
  );
  assert.equal(
    tokscaleExtraDirsEnv({}, '', {
      ...baseOptions,
      env: { CODEX_HOME: 'C:\\Users\\Alice\\.codex' },
      orcaCodexHomes: ['C:\\Users\\Alice\\.codex\\sessions\\nested']
    }),
    ''
  );
  assert.equal(
    tokscaleExtraDirsEnv({}, '', {
      ...baseOptions,
      env: { CODEX_HOME: 'C:\\Users\\Alice\\.codex' },
      orcaCodexHomes: ['C:\\Users\\Alice\\.codex\\archived_sessions\\nested']
    }),
    ''
  );

  // Do NOT suppress when CODEX_HOME is only an ancestor (primary Codex does not recurse arbitrary descendants).
  assert.equal(
    tokscaleExtraDirsEnv({}, '', { ...baseOptions, env: { CODEX_HOME: 'C:\\Users\\Alice\\AppData\\Roaming' } }),
    `codex:${orcaHome}`
  );

  // Skip when already covered recursively by a custom scan path or inherited extra dir.
  assert.equal(
    tokscaleExtraDirsEnv({ codex: ['C:\\Users\\Alice\\AppData\\Roaming'] }, '', baseOptions),
    'codex:C:\\Users\\Alice\\AppData\\Roaming'
  );
  assert.equal(
    tokscaleExtraDirsEnv({}, 'codex:C:\\Users\\Alice\\AppData\\Roaming', baseOptions),
    'codex:C:\\Users\\Alice\\AppData\\Roaming'
  );

  // Skip when already configured as a custom scan path (case-insensitive on Windows).
  assert.equal(
    tokscaleExtraDirsEnv({ codex: [orcaHome.toLowerCase()] }, '', baseOptions),
    `codex:${orcaHome.toLowerCase()}`
  );

  // Skip when already present in inherited TOKSCALE_EXTRA_DIRS.
  assert.equal(
    tokscaleExtraDirsEnv({}, `codex:${orcaHome}`, baseOptions),
    `codex:${orcaHome}`
  );

  // Skip paths containing commas so TOKSCALE_EXTRA_DIRS cannot split them.
  assert.equal(
    tokscaleExtraDirsEnv({}, '', { ...baseOptions, orcaCodexHomes: ['C:\\Users\\A,B\\AppData\\Roaming\\Orca\\codex-runtime-home\\home'] }),
    ''
  );
});

test('codexSessionHomes includes Orca Codex home after primary and stays isolated in scoped homes', (t) => {
  const home = makeTempHome(t, 'orca-codex-meta-');
  const primary = path.join(home, '.codex');
  const orcaCodexHome = path.join(home, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  const sessionId = 'rollout-2026-12-30T18-10-00-019b7a11-0000-7000-8000-000000000001';
  const rolloutDir = path.join(orcaCodexHome, 'sessions', '2026', '12', '30');
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(path.join(rolloutDir, `${sessionId}.jsonl`), '{}\n');

  const homes = codexSessionHomes({ homeDir: home, env: {}, platform: 'win32' });
  assert.equal(homes[0], path.resolve(primary));
  assert.ok(homes.includes(path.resolve(orcaCodexHome)));

  const found = findCodexSessionFiles(orcaCodexHome, new Set([sessionId]));
  assert.equal(found.get(sessionId), path.join(rolloutDir, `${sessionId}.jsonl`));

  // Scoped lookups (WSL / remote mirror) must not inherit host Orca paths.
  const scoped = codexSessionHomes({ homeDir: home, env: {}, platform: 'win32', useEnvRoot: false });
  assert.deepEqual(scoped, [path.resolve(primary)]);
});

test('configFingerprint and startCollector force full reconciliation when an Orca Codex home appears', { timeout: 12000 }, async (t) => {
  const home = makeTempHome(t, 'orca-codex-fingerprint-');
  const now = new Date();
  const sourceOptions = { homeDir: home, env: {}, platform: process.platform };
  const trustOptions = {
    clients: 'codex', allTimeSince: '2024-01-01', projectsEnabled: false,
    pricingRevision: 'rev1', homeDir: home, env: {}, platform: process.platform, now
  };
  const beforeFp = configFingerprint('codex', '2024-01-01', false, null, 'rev1', sourceOptions);
  const preUpgradeAnchor = {
    dateKey: localTodayKey(now),
    calendarKey: `${Intl.DateTimeFormat().resolvedOptions().timeZone}|${now.getTimezoneOffset()}`,
    today: { totalTokens: 10, sessions: {} },
    month: { totalTokens: 10, sessions: {} },
    allTime: { totalTokens: 10, sessions: {} },
    configFingerprint: beforeFp,
    fullScanAt: now.toISOString()
  };
  assert.ok(
    collectorAnchorTrust(preUpgradeAnchor, trustOptions),
    'an anchor with a matching calendarKey and configFingerprint must be trusted'
  );

  const orcaDir = path.join(home, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  fs.mkdirSync(orcaDir, { recursive: true });
  const afterFp = configFingerprint('codex', '2024-01-01', false, null, 'rev1', sourceOptions);
  assert.notEqual(afterFp, beforeFp, 'discovering an Orca Codex home must change configFingerprint');

  assert.equal(
    collectorAnchorTrust(preUpgradeAnchor, trustOptions),
    null,
    'a saved anchor captured before an Orca Codex home existed must be invalidated'
  );

  // Live collector: start without Orca home, capture anchor, then create Orca home
  // and verify the next interval tick performs a full reconciliation instead of delta-only.
  const liveHome = makeTempHome(t, 'orca-codex-live-');
  const oldShared = process.env.TOKEN_MONITOR_SHARED_DIR;
  /** @type {{ stop: () => void, whenIdle: () => Promise<void> } | undefined} */
  let handle;
  t.after(async () => {
    try {
      handle?.stop();
      await handle?.whenIdle();
    } finally {
      if (oldShared === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
      else process.env.TOKEN_MONITOR_SHARED_DIR = oldShared;
    }
  });
  process.env.TOKEN_MONITOR_SHARED_DIR = path.join(liveHome, 'shared');
  /** @type {any[]} */
  const updates = [];
  /** @type {boolean[]} */
  const fullMonthFlags = [];
  let hasOrca = false;
  handle = startCollector({
    clients: 'codex', homeDir: liveHome, env: {}, projectsEnabled: false, historyEnabled: false,
    dailyHistoryArchiveEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
    osInfo: {}, allTimeSince: '2024-01-01', watchEnabled: false, intervalMs: 50,
    runTokscale: async (/** @type {{ flags: string[] }} */ { flags }) => {
      if (flags.includes('--month')) fullMonthFlags.push(hasOrca);
      const todayIso = new Date().toISOString();
      const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString();
      if (flags.includes('--today')) {
        return { entries: [{ client: 'codex', sessionId: 'today-1', input: 10, output: 0, lastUsedAt: todayIso }] };
      }
      const entries = [{ client: 'codex', sessionId: 'today-1', input: 10, output: 0, lastUsedAt: todayIso }];
      if (hasOrca) {
        entries.push({ client: 'codex', sessionId: 'orca-hist-1', input: 500, output: 0, lastUsedAt: yesterdayIso });
      }
      return { entries };
    },
    onUpdate: (/** @type {any} */ summary) => updates.push(summary)
  });

  await handle.whenIdle();
  assert.equal(updates[0].month.totalTokens, 10);
  assert.equal(fullMonthFlags.length, 1);

  hasOrca = true;
  fs.mkdirSync(path.join(liveHome, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home', 'sessions'), { recursive: true });
  for (let i = 0; i < 60 && updates.at(-1).month.totalTokens !== 510; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(updates.at(-1).month.totalTokens, 510, 'new Orca Codex home must trigger full scan to reconcile historical Month/All Time totals');
  assert.equal(updates.at(-1).allTime.totalTokens, 510);
  assert.ok(fullMonthFlags.includes(true));
});

test('readSessionActivity discovers pre-token Orca Codex rollouts automatically', { skip: !sqlite }, async (t) => {
  const home = makeTempHome(t, 'orca-codex-activity-');
  const now = new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const nativeId = '019b7a11-0000-7000-8000-000000000099';
  const sessionId = `rollout-${yyyy}-${mm}-${dd}T12-00-00-${nativeId}`;
  const orcaHome = path.join(home, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  const rolloutDir = path.join(orcaHome, 'sessions', yyyy, mm, dd);
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutFile = path.join(rolloutDir, `${sessionId}.jsonl`);
  const ts = now.toISOString();
  fs.writeFileSync(rolloutFile, [
    JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: nativeId, cwd: path.join(home, 'workspace') } }),
    JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'call_1', arguments: '{}' } })
  ].join('\n') + '\n');
  fs.utimesSync(rolloutFile, now, now);

  const dbPath = path.join(orcaHome, 'state_5.sqlite');
  assert.ok(sqlite);
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, updated_at INTEGER, title TEXT)');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(
      nativeId, rolloutFile, Math.floor(now.getTime() / 1000), 'Orca pre-token session'
    );
  } finally {
    db.close();
  }

  const summary = {
    today: { sessions: {} },
    month: { sessions: {} },
    allTime: { sessions: {} }
  };
  const activity = /** @type {{ sessions: Record<string, any> }} */ (await readSessionActivity(summary, {
    homeDir: home,
    env: {},
    platform: process.platform,
    now,
    sqlite
  }));
  const nativeRow = activity.sessions[`codex:${sessionId}`];
  assert.ok(nativeRow, 'pre-token Orca Codex session must be discovered automatically without customScanPaths.codex');
  assert.equal(nativeRow.native, true);
  assert.equal(nativeRow.waitingForInput, true);
  assert.equal(nativeRow.title, 'Orca pre-token session');
});

test('readSessionActivity keeps the newer copy when primary and Orca share a session ID', async (t) => {
  const now = new Date();
  const older = new Date(now.getTime() - 60_000);
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const nativeId = '019b7a11-0000-7000-8000-000000000100';
  const sessionId = `rollout-${yyyy}-${mm}-${dd}T12-00-00-${nativeId}`;
  /**
   * @param {string} root
   * @param {string} eventType
   * @param {Date} mtime
   * @param {string} workspace
   */
  const writeRollout = (root, eventType, mtime, workspace) => {
    const dir = path.join(root, 'sessions', yyyy, mm, dd);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    const ts = mtime.toISOString();
    fs.writeFileSync(file, [
      JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: nativeId, cwd: workspace } }),
      JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: eventType } })
    ].join('\n') + '\n');
    fs.utimesSync(file, mtime, mtime);
  };
  const summary = { today: { sessions: {} }, month: { sessions: {} }, allTime: { sessions: {} } };

  // Case 1: Primary is newer and running; older Orca copy must not hide it.
  const home1 = makeTempHome(t, 'orca-codex-dup-primary-');
  const primary1 = path.join(home1, '.codex');
  const orca1 = path.join(home1, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  writeRollout(primary1, 'task_started', now, path.join(home1, 'primary-ws'));
  writeRollout(orca1, 'task_complete', older, path.join(home1, 'orca-ws'));
  const res1 = /** @type {{ sessions: Record<string, any> }} */ (await readSessionActivity(summary, {
    homeDir: home1, env: {}, platform: process.platform, now, sqlite: null
  }));
  assert.ok(res1.sessions[`codex:${sessionId}`], 'older Orca copy must not replace newer primary running rollout');
  assert.equal(res1.sessions[`codex:${sessionId}`].turnEnded, false);

  // Case 2: Orca is newer and running; older primary copy must not hide it.
  const home2 = makeTempHome(t, 'orca-codex-dup-orca-');
  const primary2 = path.join(home2, '.codex');
  const orca2 = path.join(home2, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  writeRollout(primary2, 'task_complete', older, path.join(home2, 'primary-ws'));
  writeRollout(orca2, 'task_started', now, path.join(home2, 'orca-ws'));
  const res2 = /** @type {{ sessions: Record<string, any> }} */ (await readSessionActivity(summary, {
    homeDir: home2, env: {}, platform: process.platform, now, sqlite: null
  }));
  assert.ok(res2.sessions[`codex:${sessionId}`], 'newer Orca running rollout must replace older primary ended copy');
  assert.equal(res2.sessions[`codex:${sessionId}`].turnEnded, false);

  // Case 3: Appending to a previously rejected older duplicate invalidates the
  // discovery cache immediately instead of waiting for the 10s renewal window.
  const home3 = makeTempHome(t, 'orca-codex-dup-cache-');
  const primary3 = path.join(home3, '.codex');
  const orca3 = path.join(home3, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  const t0 = new Date(now.getTime() - 20_000);
  const t1 = new Date(now.getTime() - 10_000);
  writeRollout(primary3, 'task_complete', t1, path.join(home3, 'primary-ws'));
  writeRollout(orca3, 'task_complete', t0, path.join(home3, 'orca-ws'));
  const cachedSummary = { today: { sessions: {} }, month: { sessions: {} }, allTime: { sessions: {} } };
  const initial = /** @type {{ sessions: Record<string, any> }} */ (await readSessionActivity(cachedSummary, {
    homeDir: home3, env: {}, platform: process.platform, now, sqlite: null
  }));
  assert.equal(initial.sessions[`codex:${sessionId}`], undefined, 'completed sessions should not surface as active');

  // Resume the older Orca copy 2 seconds later (within RENEW_INTERVAL_MS).
  const resumedAt = new Date(now.getTime() + 2_000);
  const orcaFile = path.join(orca3, 'sessions', yyyy, mm, dd, `${sessionId}.jsonl`);
  fs.appendFileSync(orcaFile, JSON.stringify({ timestamp: resumedAt.toISOString(), type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  fs.utimesSync(orcaFile, resumedAt, resumedAt);
  const refreshed = /** @type {{ sessions: Record<string, any> }} */ (await readSessionActivity(cachedSummary, {
    homeDir: home3, env: {}, platform: process.platform, now: resumedAt, sqlite: null
  }));
  assert.ok(refreshed.sessions[`codex:${sessionId}`], 'resumed rejected duplicate must invalidate cache immediately');
  assert.equal(refreshed.sessions[`codex:${sessionId}`].turnEnded, false);

  // Case 4: Newer primary copy with an incomplete session_meta header must not
  // hide an older valid Orca copy, and completing the header invalidates cache.
  const home4 = makeTempHome(t, 'orca-codex-dup-incomplete-');
  const primary4 = path.join(home4, '.codex');
  const orca4 = path.join(home4, 'AppData', 'Roaming', 'orca', 'codex-runtime-home', 'home');
  const incompleteDir = path.join(primary4, 'sessions', yyyy, mm, dd);
  fs.mkdirSync(incompleteDir, { recursive: true });
  const incompleteFile = path.join(incompleteDir, `${sessionId}.jsonl`);
  fs.writeFileSync(incompleteFile, '{"timestamp":"' + now.toISOString() + '","type":"session_meta","payload":{"id":"');
  fs.utimesSync(incompleteFile, now, now);
  writeRollout(orca4, 'task_started', older, path.join(home4, 'orca-ws'));
  const incompleteSummary = { today: { sessions: {} }, month: { sessions: {} }, allTime: { sessions: {} } };
  const res4 = /** @type {{ sessions: Record<string, any> }} */ (await readSessionActivity(incompleteSummary, {
    homeDir: home4, env: {}, platform: process.platform, now, sqlite: null
  }));
  assert.ok(res4.sessions[`codex:${sessionId}`], 'incomplete newer header must not suppress older valid copy');
  assert.equal(res4.sessions[`codex:${sessionId}`].turnEnded, false);

  const completedAt = new Date(now.getTime() + 1_000);
  writeRollout(primary4, 'task_complete', completedAt, path.join(home4, 'primary-ws'));
  const res4b = /** @type {{ sessions: Record<string, any> }} */ (await readSessionActivity(incompleteSummary, {
    homeDir: home4, env: {}, platform: process.platform, now: completedAt, sqlite: null
  }));
  assert.equal(res4b.sessions[`codex:${sessionId}`], undefined, 'completing the newer header must invalidate cache and win');
});
