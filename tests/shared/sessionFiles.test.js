'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { findTimestampedSessionFiles, findSessionFiles, isSafeSessionId, resolveSessionFile } = require('../../src/shared/sessionFiles');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tm-home-'));
}

function cleanup(home) {
  fs.rmSync(home, { recursive: true, force: true });
}

test('resolves a claude session file by walking projects', () => {
  const home = tmpHome();
  try {
    const dir = path.join(home, '.claude', 'projects', '-some-project');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'abc-123.jsonl');
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('claude', 'abc-123', home), file);
  } finally { cleanup(home); }
});

test('resolves a claude session file from the alternate transcripts root', () => {
  const home = tmpHome();
  try {
    const dir = path.join(home, '.claude', 'transcripts');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'alternate-123.jsonl');
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('claude', 'alternate-123', home), file);
  } finally { cleanup(home); }
});

test('resolves Claude sessions from CLAUDE_CONFIG_DIR', () => {
  const home = tmpHome();
  const configDir = path.join(home, 'relocated-claude');
  try {
    const dir = path.join(configDir, 'projects', '-some-project');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'configured-123.jsonl');
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('claude', 'configured-123', home, {
      env: { CLAUDE_CONFIG_DIR: configDir }
    }), file);
  } finally { cleanup(home); }
});

test('an explicit scoped home ignores the host CLAUDE_CONFIG_DIR', () => {
  const home = tmpHome();
  const hostConfigDir = path.join(home, 'host-claude');
  try {
    const dir = path.join(home, '.claude', 'projects', '-scoped-home');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'scoped-123.jsonl');
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('claude', 'scoped-123', home, {
      env: { CLAUDE_CONFIG_DIR: hostConfigDir },
      useEnvRoots: false
    }), file);
  } finally { cleanup(home); }
});

test('resolves Claude sessions from custom scan paths and inherited extra dirs', () => {
  const home = tmpHome();
  try {
    const teamProjects = path.join(home, '.claude-team', 'projects', '-team-project');
    const inheritedProjects = path.join(home, '.claude-other', 'projects', '-other-project');
    fs.mkdirSync(teamProjects, { recursive: true });
    fs.mkdirSync(inheritedProjects, { recursive: true });
    const teamFile = path.join(teamProjects, 'team-123.jsonl');
    const inheritedFile = path.join(inheritedProjects, 'other-123.jsonl');
    fs.writeFileSync(teamFile, '{}\n');
    fs.writeFileSync(inheritedFile, '{}\n');
    const options = {
      env: { TOKSCALE_EXTRA_DIRS: `claude:${path.join(home, '.claude-other', 'projects')}` },
      customScanPaths: { claude: [path.join(home, '.claude-team')] }
    };
    assert.equal(resolveSessionFile('claude', 'team-123', home, options), teamFile);
    assert.equal(resolveSessionFile('claude', 'other-123', home, options), inheritedFile);
    assert.equal(resolveSessionFile('claude', 'team-123', home, { ...options, useEnvRoots: false }), '');
  } finally { cleanup(home); }
});

test('a wide Claude extra-root miss prunes auxiliary directories and stops at the entry budget', (t) => {
  const home = tmpHome();
  t.after(() => cleanup(home));
  const extra = path.join(home, '.claude-team');
  const directory = name => ({ name, isDirectory: () => true, isFile: () => false });
  const rootEntries = [directory('subagents'), directory('model-calls'),
    ...Array.from({ length: 2_000 }, (_, i) => directory(`project-${i}`))];
  const projectEntries = Array.from({ length: 100 }, (_, i) => ({
    name: `transcript-${i}.jsonl`, isDirectory: () => false, isFile: () => true
  }));
  const reads = [];
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, options) => {
    if (dir === extra) return rootEntries;
    if (path.dirname(dir) === extra) {
      reads.push(path.basename(dir));
      return projectEntries;
    }
    return readdirSync(dir, options);
  });

  assert.equal(resolveSessionFile('claude', 'unresolved-id', home, {
    env: {}, customScanPaths: { claude: [extra] }
  }), '');
  assert.deepEqual(reads.filter(name => !name.startsWith('project-')), []);
  // Each visited project costs one directory entry plus 100 file entries.
  assert.equal(reads.length, Math.ceil((100_000 - 2) / 101));
});

test('resolves a codex rollout via the dated path', () => {
  const home = tmpHome();
  try {
    const id = 'rollout-2026-05-30T11-44-50-019e76fc-0d58';
    const dir = path.join(home, '.codex', 'sessions', '2026', '05', '30');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('codex', id, home), file);
  } finally { cleanup(home); }
});

test('resolves a codex session via the walk fallback when the id is not a dated rollout', () => {
  const home = tmpHome();
  try {
    const id = 'legacy-session-xyz';
    const dir = path.join(home, '.codex', 'sessions', 'archive');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('codex', id, home), file);
  } finally { cleanup(home); }
});

test('resolves Codex sessions from CODEX_HOME and ignores it for a scoped home', () => {
  const home = tmpHome();
  const configured = path.join(home, 'configured-codex');
  try {
    const id = 'custom-codex-session';
    const dir = path.join(configured, 'sessions', '2026', '09', '10');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, '{}\n');

    assert.equal(resolveSessionFile('codex', id, home, {
      env: { CODEX_HOME: configured },
      useEnvRoots: true
    }), file);
    assert.equal(resolveSessionFile('codex', id, home, {
      env: { CODEX_HOME: configured },
      useEnvRoots: false
    }), '');
  } finally { cleanup(home); }
});

test('a scoped Codex detail lookup ignores configured and inherited extra homes', () => {
  const home = tmpHome();
  try {
    const extra = path.join(home, 'extra-codex');
    const dir = path.join(extra, 'sessions');
    const id = 'extra-session';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n');
    assert.equal(resolveSessionFile('codex', id, home, {
      useEnvRoots: false,
      customScanPaths: { codex: [extra] },
      env: { TOKSCALE_EXTRA_DIRS: `codex:${extra}` }
    }), '');
  } finally { cleanup(home); }
});

test('resolves a codebuddy session by walking the projects tree', () => {
  // CodeBuddy stores one transcript per session in a directory named after the
  // working directory it ran in, so the id alone does not say where it lives.
  const home = tmpHome();
  try {
    const dir = path.join(home, '.codebuddy', 'projects', 'd-some-project');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '01a07fd0-dc59-7af6-afa5-ef402c7a91ff.jsonl');
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('codebuddy', '01a07fd0-dc59-7af6-afa5-ef402c7a91ff', home), file);
  } finally { cleanup(home); }
});

test('ignores CODEBUDDY_CONFIG_DIR, which the scan does not read either', () => {
  // The CLI itself honours the variable, but tokscale declares no override for
  // this client. Following the client instead of the scan would let the readers
  // answer for sessions nothing reported, so the scoped home stays
  // authoritative and a relocated config directory resolves to nothing.
  const home = tmpHome();
  const configured = path.join(home, 'relocated-codebuddy');
  try {
    const dir = path.join(configured, 'projects', 'd-some-project');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'relocated-1.jsonl'), '{}\n');
    assert.equal(resolveSessionFile('codebuddy', 'relocated-1', home, {
      env: { CODEBUDDY_CONFIG_DIR: configured },
      useEnvRoots: true
    }), '');
  } finally { cleanup(home); }
});

test('returns empty string when not found or unknown client', () => {
  const home = tmpHome();
  try {
    assert.equal(resolveSessionFile('claude', 'missing', home), '');
    assert.equal(resolveSessionFile('codebuddy', 'missing', home), '');
    assert.equal(resolveSessionFile('hermes', 'whatever', home), '');
  } finally { cleanup(home); }
});

test('isSafeSessionId allows a single segment and rejects empty or parent refs', () => {
  assert.equal(isSafeSessionId('abc-123'), true);
  assert.equal(isSafeSessionId('rollout-2026-05-30T11-44-50-019e76fc-0d58'), true);
  assert.equal(isSafeSessionId('legacy-session-xyz'), true);
  assert.equal(isSafeSessionId('.hidden-id'), true);
  assert.equal(isSafeSessionId('..not-parent'), true);
  assert.equal(isSafeSessionId(''), false);
  assert.equal(isSafeSessionId(undefined), false);
  assert.equal(isSafeSessionId(null), false);
  assert.equal(isSafeSessionId('.'), false);
  assert.equal(isSafeSessionId('..'), false);
  assert.equal(isSafeSessionId('../secret'), false);
  assert.equal(isSafeSessionId('foo/bar'), false);
  assert.equal(isSafeSessionId('foo\\bar'), false);
  assert.equal(isSafeSessionId('foo/../bar'), false);
  assert.equal(isSafeSessionId('/etc/passwd'), false);
  assert.equal(isSafeSessionId('\\Windows\\system32'), false);
  assert.equal(isSafeSessionId('C:\\Windows\\secret'), false);
  assert.equal(isSafeSessionId('foo\0bar'), false);
});

test('resolveSessionFile rejects empty, absolute, and parent-segment ids', () => {
  const home = tmpHome();
  try {
    assert.equal(resolveSessionFile('codex', '', home), '');
    assert.equal(resolveSessionFile('codex', '.', home), '');
    assert.equal(resolveSessionFile('codex', '..', home), '');
    assert.equal(resolveSessionFile('codex', '/etc/passwd', home), '');
    assert.equal(resolveSessionFile('claude', '/tmp/secret', home), '');
    assert.equal(resolveSessionFile('codex', path.join(home, 'secret'), home), '');
    assert.equal(resolveSessionFile('claude', null, home), '');
    assert.equal(resolveSessionFile('claude', undefined, home), '');
  } finally { cleanup(home); }
});

test('rejects a sessionId that would leave the session root', () => {
  const home = tmpHome();
  try {
    const outside = path.join(home, 'secret.jsonl');
    fs.writeFileSync(outside, '{}\n');
    const escaped = 'rollout-2026-05-30T../../../../../secret';
    assert.equal(resolveSessionFile('codex', escaped, home), '');
    assert.equal(resolveSessionFile('codex', '../secret', home), '');
    assert.equal(resolveSessionFile('codex', '..\\secret', home), '');
    assert.equal(resolveSessionFile('codex', 'foo/../secret', home), '');
    assert.equal(resolveSessionFile('claude', '../secret', home), '');
    assert.equal(resolveSessionFile('claude', '..\\secret', home), '');
    assert.equal(resolveSessionFile('claude', 'proj/../secret', home), '');
  } finally { cleanup(home); }
});

test('findSessionFiles skips unsafe ids even when a sibling file exists', () => {
  const home = tmpHome();
  try {
    const root = path.join(home, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const safe = path.join(root, 'keep.jsonl');
    fs.writeFileSync(safe, '{}\n');
    fs.writeFileSync(path.join(home, 'secret.jsonl'), '{}\n');
    const found = findSessionFiles(root, ['keep', '../secret', '/etc/passwd', '.', '..', '']);
    assert.deepEqual([...found.keys()], ['keep']);
    assert.equal(found.get('keep'), safe);
  } finally { cleanup(home); }
});

test('resolves a pi session file by suffix inside its per-cwd folder', () => {
  const home = tmpHome();
  try {
    const dir = path.join(home, '.pi', 'agent', 'sessions', '--D--project--');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '2026-10-12T02-27-31-079Z_pi-session-1.jsonl');
    fs.writeFileSync(file, '{}\n');
    // A sibling whose name merely ends in the id without the `_` separator must not match.
    fs.writeFileSync(path.join(dir, 'otherpi-session-1.jsonl'), '{}\n');
    assert.equal(resolveSessionFile('pi', 'pi-session-1', home), file);
  } finally { cleanup(home); }
});

test('Pi detail keeps the scanner root despite PI_CODING_AGENT_DIR', () => {
  const home = tmpHome();
  const agentDir = path.join(home, 'relocated-pi');
  try {
    const dir = path.join(home, '.pi', 'agent', 'sessions', '--proj--');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '2026-10-12T02-27-31-079Z_cfg-session.jsonl');
    fs.writeFileSync(file, '{}\n');
    const relocated = path.join(agentDir, 'sessions', '--proj--');
    fs.mkdirSync(relocated, { recursive: true });
    fs.writeFileSync(path.join(relocated, path.basename(file)), '{}\n');
    assert.equal(resolveSessionFile('pi', 'cfg-session', home, {
      env: { PI_CODING_AGENT_DIR: agentDir }
    }), file);
    assert.equal(resolveSessionFile('pi', 'cfg-session', home, {
      env: { PI_CODING_AGENT_DIR: '~/relocated-pi' }
    }), file);
    fs.unlinkSync(file);
    assert.equal(resolveSessionFile('pi', 'cfg-session', home, {
      env: { PI_CODING_AGENT_DIR: agentDir }
    }), '', 'an unscanned override tree must not supply a different transcript');
  } finally { cleanup(home); }
});

test('an explicit scoped home ignores the host PI_CODING_AGENT_DIR', () => {
  const home = tmpHome();
  const hostDir = path.join(home, 'host-pi');
  try {
    const dir = path.join(home, '.pi', 'agent', 'sessions', '--proj--');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '2026-10-12T02-27-31-079Z_scoped.jsonl');
    fs.writeFileSync(file, '{}\n');
    assert.equal(resolveSessionFile('pi', 'scoped', home, {
      env: { PI_CODING_AGENT_DIR: hostDir },
      useEnvRoots: false
    }), file);
  } finally { cleanup(home); }
});

test('findTimestampedSessionFiles matches the id as a filename suffix', () => {
  const home = tmpHome();
  try {
    const root = path.join(home, 'sessions');
    const dir = path.join(root, '--proj--');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '2026-01-01T00-00-00-000Z_abc-123.jsonl');
    fs.writeFileSync(file, '{}\n');
    const found = findTimestampedSessionFiles(root, ['abc-123', '../secret', 'missing']);
    assert.deepEqual([...found.keys()], ['abc-123']);
    assert.equal(found.get('abc-123'), file);
  } finally { cleanup(home); }
});
