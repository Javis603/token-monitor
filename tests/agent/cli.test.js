'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const test = require('node:test');
const { normalizeHubUrl, readSettings, resolveSettings, saveSettings, settingsPath } = require('../../src/agent/settings');
const { setup } = require('../../src/agent/setup');
const { checkHub } = require('../../src/agent/diagnostics');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agent-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { TOKEN_MONITOR_SHARED_DIR: dir };
  return { dir, env, file: settingsPath(env) };
}

const profile = { hubUrl: 'https://example.org/hub', deviceId: 'server', secret: 'test-secret', clients: ['pi'] };

test('agent settings survive replacement, honor CLI and environment precedence and scope credentials to the Hub', t => {
  const { file, env, dir } = fixture(t);
  assert.equal(readSettings(file), null);
  saveSettings(file, { ...profile, deviceId: 'old' });
  saveSettings(file, profile);
  assert.deepEqual(fs.readdirSync(dir), ['agent-config.json']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(resolveSettings({}, env), { ...profile, selectedClients: ['pi'], clients: undefined });
  assert.equal(resolveSettings({ hub: profile.hubUrl + '/' }, env).secret, profile.secret);
  for (const hub of ['https://another.example', 'http://example.org/hub', 'https://example.org/other']) {
    assert.equal(resolveSettings({ hub }, env).secret, '');
    assert.equal(resolveSettings({}, { ...env, TOKEN_MONITOR_HUB_URL: hub }).secret, '');
  }
  const overrides = { ...env, TOKEN_MONITOR_HUB_URL: 'https://env', TOKEN_MONITOR_SECRET: 'environment',
    TOKEN_MONITOR_DEVICE_ID: 'other', TOKEN_MONITOR_CLIENTS: '' };
  assert.deepEqual(resolveSettings({}, overrides), { hubUrl: 'https://env', secret: 'environment', deviceId: 'other', clients: '', selectedClients: undefined });
  assert.deepEqual(resolveSettings({ hubUrl: 'https://cli', secret: 'flag', device: 'cli', clients: 'codex' }, overrides),
    { hubUrl: 'https://cli', secret: 'flag', deviceId: 'cli', clients: 'codex', selectedClients: undefined });
});

test('rejects malformed settings without echoing credentials or silently choosing another Hub', t => {
  const { file } = fixture(t);
  for (const value of ['test-secret', JSON.stringify({ ...profile, version: 1, clients: [42] })]) {
    fs.writeFileSync(file, value);
    assert.throws(() => readSettings(file), error => /Invalid agent settings/.test(error.message) && !error.message.includes(profile.secret));
  }
  for (const url of ['ftp://hub', 'https://u:p@host', 'https://host?key=test', 'https://host/#secret', 'host']) {
    assert.equal(normalizeHubUrl(url), null);
  }
});

function cli(t, ...args) {
  const { dir, env } = fixture(t);
  const result = spawnSync(process.execPath, [require.resolve('../../src/agent/cli'), ...args], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, ...env, HOME: dir }
  });
  assert.ifError(result.error);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.doesNotMatch(result.stdout + result.stderr, /Ensuring vendored|Token Monitor agent device=/);
  return result;
}

test('unknown Agent options fail before setup, diagnostics or collection without echoing values', t => {
  for (const [command, flag, ...args] of [
    ['setup', '--clietns', 'codex'],
    ['run', '--clietns', 'codex'],
    ['doctor', '--hubb', 'http://127.0.0.1:1'],
    ['once', '--secrett=test-secret'],
    ['preview', '--watch', 'false', '--unknown']
  ]) {
    const result = cli(t, command, flag, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option --(clietns|hubb|secrett|unknown)\b/);
    assert.doesNotMatch(result.stdout + result.stderr, /test-secret|127\.0\.0\.1/);
  }
});

test('value options require an operand before setup, diagnostics or collection', t => {
  for (const args of [['setup', '--device'], ['preview', '--device'], ['once', '--hub', '--dry-run'],
    ['doctor', '--secret'], ['run', '--watch', '--intervalMs'], ['preview', '--clients', '']]) {
    const result = cli(t, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expected a value for --/);
  }
  assert.match(cli(t, 'setup', '--device', 'preview', '--secret=').stderr, /Run setup in a terminal/);
});

test('help, version, invalid commands and unattended setup never enter the collector', t => {
  assert.match(cli(t, '--help').stdout, /setup[\s\S]*doctor/);
  for (const arg of ['version', '--version', '-v']) {
    assert.equal(cli(t, arg).stdout.trim(), require('../../package.json').version);
  }
  assert.match(cli(t, 'setup', '--device', 'version').stderr, /Run setup in a terminal/);
  assert.equal(cli(t, 'version', 'run').status, 1);
  assert.equal(cli(t, 'typo').status, 1);
  assert.equal(cli(t, 'once', 'preview').status, 1);
  assert.equal(cli(t, '--hub=http://localhost', 'preview').status, 1);
  assert.match(cli(t, '--sync-session-titles', 'preview').stderr, /Expected a boolean/);
  assert.match(cli(t, '--limits=doctor').stderr, /Expected a boolean/);
  const unattended = cli(t, 'setup');
  assert.equal(unattended.status, 1);
  assert.match(unattended.stderr, /terminal/);
});

async function hubFixture(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/health') return res.end('{"role":"hub","ok":true}');
    if (req.url === '/redirect/api/health') {
      res.writeHead(302, { location: '/api/health' });
    } else if (req.headers.authorization !== 'Bearer test-secret') res.statusCode = 401;
    res.end('{"devices":[]}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { hubUrl: 'http://127.0.0.1:' + server.address().port, requests };
}

test('setup verifies credentials before saving, respects cancellation and never uploads', async t => {
  const { hubUrl, requests } = await hubFixture(t);
  const { file, env } = fixture(t);
  const ui = {
    intro() {}, outro() {}, note() {}, cancel() {}, log: { info() {} },
    isCancel: v => typeof v === 'symbol',
    text: ({ message, validate }) => {
      assert.equal(validate(''), undefined, 'Enter accepts the displayed default');
      assert.ok(validate('   '));
      return message === 'Hub URL' ? hubUrl : 'server';
    },
    password: () => profile.secret,
    select: () => 'custom', multiselect: () => ['pi'], confirm: ({ message }) => {
      if (message !== 'Save Agent settings?') return false;
      return true;
    },
    spinner: () => ({ start() {}, stop() {} })
  };
  assert.equal(await setup(file, null, env, ui), true);
  assert.deepEqual(readSettings(file), { version: 1, ...profile, hubUrl, syncSessionTitles: false });
  assert.deepEqual(requests, [['GET', '/api/health', undefined], ['GET', '/api/sync/content', 'Bearer test-secret']]);
  const before = fs.readFileSync(file, 'utf8');
  const rerun = overrides => setup(file, readSettings(file), env, { ...ui, ...overrides });
  assert.equal(await rerun({ password: () => Symbol('cancel') }), false);
  assert.equal(await rerun({ password: () => '', select: () => 'default', confirm: () => false }), false);
  assert.equal(await rerun({ password: () => 'wrong', confirm: () => false }), false);
  let attempts = 0;
  assert.equal(await rerun({
    password: () => ++attempts === 1 ? 'wrong' : profile.secret,
    confirm: ({ message }) => message.includes('retry')
  }), false);
  assert.equal(attempts, 2);
  await assert.rejects(checkHub({ hubUrl, secret: 'wrong' }), /rejected access/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  await assert.rejects(checkHub({ hubUrl: hubUrl + '/redirect', secret: profile.secret }), /Cannot verify/);
  assert.deepEqual(requests.at(-1), ['GET', '/redirect/api/health', undefined]);
});
