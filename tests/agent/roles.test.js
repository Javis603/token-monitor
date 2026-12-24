'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configureRole, readRole } = require('../../src/agent/roles');

function prompts(...answers) {
  const next = () => answers.shift();
  return { intro() {}, select: next, text: next, password: next, confirm: next, isCancel: () => false,
    log: { warn() {}, info() {} }, cancel() {}, outro() {} };
}

test('combined mode keeps the remote Agent settings separate and respects cancellation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-roles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { TOKEN_MONITOR_SHARED_DIR: dir };
  const file = path.join(dir, 'cli-config.json');
  const agent = { deviceId: 'local', secret: 'remote' };
  assert.equal(readRole(env), null);
  await configureRole(null, agent, env, prompts('both', '127.0.0.1', '', '', '', 'default', false, false, false, true));
  const saved = readRole(env);
  assert.deepEqual(saved, { version: 1, role: 'both', deviceId: 'local', local: { syncSessionTitles: false },
    hub: { host: '127.0.0.1', port: 17321, secret: '', syncSessionTitles: false } });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(await configureRole(saved, agent, env, prompts('hub', '0.0.0.0', '4567', 'new', false, false, false)), false);
  assert.deepEqual(readRole(env), saved);
  await configureRole(saved, agent, env, prompts('hub', '0.0.0.0', '4567', 'new', false, false, true));
  assert.deepEqual(readRole(env).hub, { host: '0.0.0.0', port: 4567, secret: 'new', syncSessionTitles: false });
  fs.writeFileSync(file, '{"secret":"private"');
  assert.throws(() => readRole(env), /^Error: Invalid cli-config.json/);
});

const { editSettings } = require('../../src/agent/editSettings');
const { settingsPath, resolveSettings, saveSettings, saveAgentSettings, readSettings } = require('../../src/agent/settings');
const { validDatabase } = require('../../src/agent/preferences');

function profileEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { TOKEN_MONITOR_SHARED_DIR: dir };
}

test('editing the port of an authenticated loopback Hub keeps its secret by default', async t => {
  const env = profileEnv(t);
  const hub = { host: '127.0.0.1', port: 17321, secret: 'saved' };
  saveSettings(path.join(env.TOKEN_MONITOR_SHARED_DIR, 'cli-config.json'), { role: 'hub', hub });
  const ui = prompts('network', '17322', 'save');
  ui.password = () => assert.fail('keeping a secret should not request its value');
  const select = ui.select;
  ui.select = prompt => ['Who can connect?', 'Hub secret'].includes(prompt.message) ? prompt.initialValue : select();
  await editSettings(env, ui);
  assert.deepEqual(readRole(env).hub, { ...hub, port: 17322 });
});

test('combined setup can save an optional secret without enabling network access', async t => {
  const env = profileEnv(t);
  const ui = prompts('both', '127.0.0.1', '', 'local', 'default', false, false, false, true);
  const select = ui.select;
  ui.select = prompt => {
    if (prompt.message === 'Who can connect?') {
      assert.deepEqual(prompt.options.map(option => option.label), ['This machine only', 'Other devices']);
    }
    return select();
  };
  ui.password = ({ message, validate }) => {
    assert.equal(message, 'Hub secret (optional, press Enter to skip)');
    assert.equal(validate(''), undefined);
    return ' shared ';
  };
  await configureRole(null, null, env, ui);
  const saved = readRole(env);
  assert.deepEqual(saved.hub, { host: '127.0.0.1', port: 17321, secret: 'shared', syncSessionTitles: false });

  await editSettings(env, prompts('network', '127.0.0.1', '', 'remove', 'exit'));
  assert.deepEqual(readRole(env), saved);
  await editSettings(env, prompts('network', '127.0.0.1', '', 'remove', 'save'));
  assert.equal(readRole(env).hub.secret, '');
});

test('replacing a loopback secret requires a new value and cancellation leaves the profile unchanged', async t => {
  const env = profileEnv(t);
  const file = path.join(env.TOKEN_MONITOR_SHARED_DIR, 'cli-config.json');
  const hub = { host: '127.0.0.1', port: 17321, secret: 'old' };
  saveSettings(file, { role: 'hub', hub });
  const saved = fs.readFileSync(file);
  const cancelled = Symbol('cancel');
  const cancel = prompts('network', hub.host, '17322', 'replace', cancelled);
  cancel.isCancel = value => value === cancelled;
  assert.equal(await editSettings(env, cancel), false);
  assert.deepEqual(fs.readFileSync(file), saved);

  const ui = prompts('network', hub.host, '', 'replace', 'save');
  ui.password = ({ validate }) => {
    assert.ok(validate('  '));
    return ' new ';
  };
  await editSettings(env, ui);
  assert.deepEqual(readRole(env).hub, { ...hub, secret: 'new' });
});

test('switching Hub access to other devices requires a secret and offers no removal', async t => {
  const env = profileEnv(t);
  const local = { host: '127.0.0.1', port: 17321, secret: '' };
  const remoteHost = '0.0.0.0';
  saveSettings(path.join(env.TOKEN_MONITOR_SHARED_DIR, 'cli-config.json'), { role: 'hub', hub: local });
  const ui = prompts('network', remoteHost, '', 'save');
  ui.password = ({ message, validate }) => {
    assert.equal(message, 'Hub secret (required)');
    assert.ok(validate(''));
    assert.ok(validate('  '));
    assert.equal(validate('network'), undefined);
    return 'network';
  };
  await editSettings(env, ui);
  const remote = { ...local, host: remoteHost, secret: 'network' };
  assert.deepEqual(readRole(env).hub, remote);

  await editSettings(env, prompts('network', remoteHost, '17322', '', 'save'));
  assert.deepEqual(readRole(env).hub, { ...remote, port: 17322 });

  await editSettings(env, prompts('network', local.host, '', 'keep', 'save'));
  assert.deepEqual(readRole(env).hub, { ...local, port: 17322, secret: remote.secret });
});

test('first combined setup keeps Agent switches without copying its connection or title consent', async t => {
  const env = profileEnv(t);
  const features = { watch: false, limits: false, history: false, projects: false, sessionArchive: false, wslScan: true };
  const remote = { deviceId: 'lab', hubUrl: 'https://example.org', secret: 'remote', syncSessionTitles: true,
    clients: ['codex'], ...features };
  saveSettings(settingsPath(env), remote);
  const setup = previous => {
    const ui = prompts('both', '127.0.0.1', '', previous?.hub ? 'keep' : 'local', '', 'custom');
    ui.confirm = prompt => prompt.initialValue ?? true;
    ui.multiselect = prompt => prompt.initialValues;
    return configureRole(previous, readSettings(settingsPath(env)), env, ui);
  };
  await setup({ role: 'agent' });
  const saved = readRole(env);
  assert.deepEqual(saved.local, { clients: ['codex'], ...features, syncSessionTitles: false });
  assert.equal(saved.hub.secret, 'local');
  assert.deepEqual(readSettings(settingsPath(env)), { version: 1, ...remote });

  await editSettings(env, prompts('history', 'save'));
  await setup(readRole(env));
  assert.deepEqual(readRole(env).local, { ...saved.local, history: true });
});

test('combined setup and edits isolate title permission, local consent and the remote Agent', async t => {
  const env = profileEnv(t);
  const remote = { deviceId: 'remote', hubUrl: 'https://example.org', secret: 'remote-secret', syncSessionTitles: true };
  saveSettings(settingsPath(env), remote);
  const file = path.join(env.TOKEN_MONITOR_SHARED_DIR, 'original.sqlite');
  const ui = prompts('both', '127.0.0.1', '', '', 'local', 'default', true, false, true, file, true);
  ui.multiselect = () => ['limits'];
  await configureRole(null, remote, env, ui);
  const saved = readRole(env);
  assert.equal(saved.hub.dataFile, file);
  assert.equal(saved.hub.syncSessionTitles, true);
  assert.equal(saved.local.syncSessionTitles, false);
  assert.equal(saved.local.watch, false);
  assert.equal(saved.local.limits, true);
  assert.equal(fs.existsSync(file), false);
  await editSettings(env, prompts('share', true, 'watch', 'exit'));
  assert.deepEqual(readRole(env), saved);
  await editSettings(env, prompts('share', true, 'watch', 'receive', false, 'save'));
  assert.equal(readRole(env).local.syncSessionTitles, true);
  assert.equal(readRole(env).local.watch, true);
  assert.equal(readRole(env).hub.syncSessionTitles, false);
  await editSettings(env, prompts('device', 'changed', 'save'));
  assert.equal(readRole(env).local.syncSessionTitles, false);
  assert.deepEqual(readSettings(settingsPath(env)), { version: 1, ...remote });
});

test('Agent settings never carry saved title consent across destinations or device IDs', async t => {
  const env = profileEnv(t);
  saveSettings(path.join(env.TOKEN_MONITOR_SHARED_DIR, 'cli-config.json'), { role: 'agent' });
  saveSettings(settingsPath(env), { deviceId: 'lab', hubUrl: 'https://example.org', secret: 'private' });
  await editSettings(env, prompts('share', true, 'history', 'save'));
  assert.deepEqual(resolveSettings({}, env).preferences, { syncSessionTitles: true, history: false });
  for (const args of [{ hub: 'https://other.example' }, { device: 'other' }]) {
    assert.deepEqual(resolveSettings(args, env).preferences, { history: false });
  }
  const cancel = prompts('share', Symbol('cancel'));
  cancel.isCancel = value => typeof value === 'symbol';
  assert.equal(await editSettings(env, cancel), false);
  assert.equal(readSettings(settingsPath(env)).syncSessionTitles, true);
  saveSettings(settingsPath(env), { ...readSettings(settingsPath(env)), syncSessionTitles: 'false' });
  assert.throws(() => readSettings(settingsPath(env)), /Invalid agent/);
});

test('Agent settings retry a transient Windows replacement error', { skip: process.platform !== 'win32' }, t => {
  const env = profileEnv(t);
  const file = settingsPath(env);
  const saved = { version: 1, deviceId: 'lab', hubUrl: 'https://old.example', secret: 'old-secret' };
  const updated = { ...saved, hubUrl: 'https://new.example', secret: 'new-secret' };
  saveSettings(file, saved);

  const renameSync = fs.renameSync;
  let staged;
  const replace = t.mock.method(fs, 'renameSync', (source, target) => {
    if (target !== file) return renameSync(source, target);
    assert.deepEqual(readSettings(file), saved);
    assert.deepEqual(readSettings(source), updated);
    if (!staged) {
      staged = source;
      throw Object.assign(new Error('temporarily denied'), { code: 'EPERM' });
    }
    assert.equal(source, staged);
    renameSync(source, target);
  });

  saveAgentSettings(file, updated);

  assert.ok(replace.mock.callCount() >= 2);
  assert.deepEqual(readSettings(file), updated);
  assert.deepEqual(fs.readdirSync(env.TOKEN_MONITOR_SHARED_DIR), ['agent-config.json']);
});

test('Hub role settings report a Windows replacement error after one attempt', { skip: process.platform !== 'win32' }, async t => {
  const env = profileEnv(t);
  const file = path.join(env.TOKEN_MONITOR_SHARED_DIR, 'cli-config.json');
  saveSettings(file, { role: 'hub', hub: { host: '127.0.0.1', port: 17321, secret: '' } });
  const before = fs.readFileSync(file, 'utf8');
  const denied = Object.assign(new Error('temporarily denied'), { code: 'EPERM' });
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (staged, target) => {
    if (target === file && ++attempts === 1) throw denied;
    rename(staged, target);
  });

  await assert.rejects(editSettings(env, prompts('receive', true, 'save')), error => error === denied);
  assert.equal(attempts, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(env.TOKEN_MONITOR_SHARED_DIR), ['cli-config.json']);
});

test('Hub database requires a full SQLite path and title permission defaults off', async t => {
  const env = profileEnv(t);
  assert.equal(validDatabase('relative.sqlite'), false);
  assert.equal(validDatabase(path.join(env.TOKEN_MONITOR_SHARED_DIR, 'settings.json')), false);
  await configureRole(null, null, env, prompts('hub', '127.0.0.1', '', '', false, false, true));
  assert.equal(readRole(env).hub.syncSessionTitles, false);
  const file = path.join(env.TOKEN_MONITOR_SHARED_DIR, 'db.sqlite');
  await editSettings(env, prompts('database', file, 'receive', true, 'save'));
  assert.equal(readRole(env).hub.dataFile, file);
  assert.equal(readRole(env).hub.syncSessionTitles, true);
});

test('standalone Hub edits leave a malformed Agent profile untouched', async t => {
  const env = profileEnv(t);
  await configureRole(null, null, env, prompts('hub', '127.0.0.1', '', '', false, false, true));
  fs.writeFileSync(settingsPath(env), '{');
  await editSettings(env, prompts('receive', true, 'save'));
  assert.equal(readRole(env).hub.syncSessionTitles, true);
  assert.equal(readRole(env).hub.host, '127.0.0.1');
  assert.equal(fs.readFileSync(settingsPath(env), 'utf8'), '{');
});

test('legacy Hub settings are editable without saving environment secrets or writing on exit', async t => {
  const env = { ...profileEnv(t), TOKEN_MONITOR_PORT: '18900', TOKEN_MONITOR_SECRET: 'env-only' };
  await editSettings(env, prompts('exit'));
  assert.equal(readRole(env), null);
  await editSettings(env, prompts('receive', true, 'save'));
  const config = readRole(env);
  assert.equal(config.role, 'hub');
  assert.equal(config.hub.syncSessionTitles, true);
  assert.equal(config.hub.secret, '');
});

test('editing legacy title permissions preserves the default host for a later --secret', async t => {
  const { resolveBindHost } = require('../../src/hub/server');
  const env = { ...profileEnv(t), TOKEN_MONITOR_PORT: '18900' };
  await editSettings(env, prompts('receive', true, 'save'));
  const { host, secret } = readRole(env).hub;
  assert.equal(resolveBindHost(host, 'flag-secret'), '0.0.0.0');
  assert.equal(resolveBindHost(host, secret), '127.0.0.1');
});
