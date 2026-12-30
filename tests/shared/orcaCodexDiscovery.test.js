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

  const roots = clientSourceRoots('codex', { homeDir: home, env: {}, platform: 'win32' });
  const codexDirs = (roots.codex || []).map((r) => ({ dir: r.dir, optional: r.optional }));
  assert.ok(codexDirs.some((r) => r.dir === path.join(orcaCodexHome, 'sessions') && r.optional === true));
  assert.ok(codexDirs.some((r) => r.dir === path.join(orcaCodexHome, 'archived_sessions') && r.optional === true));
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

  // Skip when already covered by CODEX_HOME.
  assert.equal(
    tokscaleExtraDirsEnv({}, '', { ...baseOptions, env: { CODEX_HOME: orcaHome } }),
    ''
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
