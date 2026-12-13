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
    log: { warn() {} }, cancel() {}, outro() {} };
}

test('combined mode keeps the remote Agent settings separate and respects cancellation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-roles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { TOKEN_MONITOR_SHARED_DIR: dir };
  const file = path.join(dir, 'cli-config.json');
  const agent = { deviceId: 'local', secret: 'remote' };
  assert.equal(readRole(env), null);
  await configureRole(null, agent, env, prompts('both', '127.0.0.1', '', '', true));
  const saved = readRole(env);
  assert.deepEqual(saved, { version: 1, role: 'both', deviceId: 'local',
    hub: { host: '127.0.0.1', port: 17321, secret: '' } });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(await configureRole(saved, agent, env, prompts('hub', '0.0.0.0', '4567', 'new', false)), false);
  assert.deepEqual(readRole(env), saved);
  await configureRole(saved, agent, env, prompts('hub', '0.0.0.0', '4567', 'new', true));
  assert.deepEqual(readRole(env).hub, { host: '0.0.0.0', port: 4567, secret: 'new' });
  fs.writeFileSync(file, '{"secret":"private"');
  assert.throws(() => readRole(env), /^Error: Invalid cli-config.json/);
});
