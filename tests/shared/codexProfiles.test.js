'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { clientSourceRoots } = require('../../src/shared/clientSources');
const { codexSessionHomes, resolveSessionFile } = require('../../src/shared/sessionFiles');
const { discoverCodexProfileHomes } = require('../../src/shared/providers/codex/paths');
const { configFingerprint, tokscaleCommand } = require('../../src/shared/collector');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-codex-profiles-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { root, home };
}

test('Codex sibling profile homes feed source roots, metadata and tokscale scans', (t) => {
  const { root, home } = fixture(t);
  const options = { homeDir: home, env: {} };
  const profileHome = path.join(home, '.codex-work');
  const nativeId = '11111111-1111-4111-8111-111111111111';
  const sessionId = `rollout-2026-12-16T10-00-00-${nativeId}`;
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex-not-a-directory'), '');

  const beforeProfile = configFingerprint('codex', '2024-01-01', true, null, 'pricing', options);
  assert.equal(beforeProfile.includes('codexProfiles'), false);
  fs.mkdirSync(path.join(profileHome, 'sessions', '2026', '12', '16'), { recursive: true });
  fs.writeFileSync(
    path.join(profileHome, 'sessions', '2026', '12', '16', `${sessionId}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: nativeId } }) + '\n'
  );
  fs.mkdirSync(path.join(home, '.codex-personal'), { recursive: true });
  const afterProfile = configFingerprint('codex', '2024-01-01', true, null, 'pricing', options);
  assert.notEqual(afterProfile, beforeProfile);
  assert.match(afterProfile, /codexProfiles/);

  assert.deepEqual(discoverCodexProfileHomes(options), [path.join(home, '.codex-personal'), profileHome]);
  assert.deepEqual(codexSessionHomes(options), [path.join(home, '.codex'), path.join(home, '.codex-personal'), profileHome]);
  assert.deepEqual(codexSessionHomes({ ...options, useEnvRoot: false }), [path.join(home, '.codex')]);
  assert.equal(
    resolveSessionFile('codex', sessionId, home, { env: {} }),
    path.join(profileHome, 'sessions', '2026', '12', '16', `${sessionId}.jsonl`)
  );

  const roots = clientSourceRoots('codex', options).codex.map((entry) => entry.dir);
  assert.ok(roots.includes(path.join(profileHome, 'sessions')));
  assert.ok(roots.includes(path.join(profileHome, 'archived_sessions')));

  const extraDirs = tokscaleCommand({ ...options, env: { TOKSCALE_EXTRA_DIRS: `claude:${root}` } }).env.TOKSCALE_EXTRA_DIRS;
  assert.ok(extraDirs.includes(`claude:${root}`));
  assert.ok(extraDirs.includes(`codex:${profileHome}`));
  assert.ok(extraDirs.includes(`codex:${path.join(home, '.codex-personal')}`));
  const deduped = tokscaleCommand({ ...options, customScanPaths: { codex: [profileHome] } }).env.TOKSCALE_EXTRA_DIRS;
  assert.equal(deduped.split(',').filter((entry) => entry === `codex:${profileHome}`).length, 1);
});

test('Codex profile discovery honors an explicit CODEX_HOME without re-adding it', (t) => {
  const { root, home } = fixture(t);
  const customHome = path.join(root, 'custom-codex');
  fs.mkdirSync(path.join(customHome, 'sessions'), { recursive: true });
  const otherProfile = path.join(home, '.codex-personal');
  fs.mkdirSync(otherProfile, { recursive: true });
  const options = { homeDir: home, env: { CODEX_HOME: customHome } };
  assert.deepEqual(codexSessionHomes(options), [customHome, otherProfile]);
  assert.equal(clientSourceRoots('codex', options).codex[0].dir, path.join(customHome, 'sessions'));
});
