'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const lock = require.resolve('../../src/shared/usage/collectorLock');
const cli = require.resolve('../../src/agent/cli');
const direct = require.resolve('../../src/agent/agent');
const claim = `require(${JSON.stringify(lock)}).claimCollector();`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-lock-'));
  const env = { ...process.env, HOME: root, USERPROFILE: root, TOKEN_MONITOR_SHARED_DIR: root };
  const children = [];
  // Windows cannot remove the SQLite file until every lock holder exits.
  t.after(async () => {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { env, contender: role => startContender(env, children, role) };
}

function run(env, ...args) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env, timeout: 15000 });
  assert.ifError(result.error);
  return result;
}

async function startContender(env, children, role = 'agent') {
  const acquire = `require(${JSON.stringify(lock)}).claimCollector(${JSON.stringify(role)});`;
  const child = spawn(process.execPath, ['-e', `
    try {
      ${acquire}
      ${acquire}
      process.send('acquired');
      process.on('message', () => process.exit(0));
    } catch (error) { process.send(error.code); }
  `], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  children.push({ child, exited });
  const [result] = await once(child, 'message');
  return { child, result, exited };
}

test('simultaneous claims admit one collector and process death permits immediate recovery', async t => {
  const { env, contender } = fixture(t);
  const contenders = await Promise.all([contender(), contender()]);
  assert.deepEqual(contenders.map(c => c.result).sort(), ['COLLECTOR_BUSY', 'acquired']);
  const owner = contenders.find(c => c.result === 'acquired');
  const changedDir = { ...env, TOKEN_MONITOR_SHARED_DIR: path.join(env.HOME, 'different') };
  assert.match(run(changedDir, '-e', claim).stderr, /already collecting/);
  const { env: other } = fixture(t);
  assert.match(run({ ...other, TOKEN_MONITOR_SHARED_DIR: env.HOME }, '-e', claim).stderr, /already collecting/);
  assert.equal(run(other, '-e', claim).status, 0);
  owner.child.kill('SIGKILL');
  await owner.exited;
  assert.equal(run(env, '-e', claim).status, 0);
});

test('a desktop claim rejects agent runs before scanner preparation, state changes or Hub requests', async t => {
  const { env, contender } = fixture(t);
  const owner = await contender('widget');
  assert.equal(owner.result, 'acquired');
  for (const args of [['run'], ['once'], ['preview'], ['--once', '--dry-run'], []]) {
    const result = run(env, cli, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Widget is already collecting.*Quit the Widget/);
    assert.doesNotMatch(result.stderr + result.stdout, /tm-engine|agent device=/);
  }
  assert.match(run(env, direct, '--once', '--dry-run').stderr, /already collecting/);
  assert.equal(run(env, cli, '--help').status, 0);
  assert.match(run(env, cli, 'setup').stderr, /terminal/);
  assert.match(run(env, cli, 'doctor', '--hub=invalid').stderr, /HTTP\(S\)/);
  assert.equal(fs.existsSync(path.join(env.HOME, 'agent.pid')), false);
  assert.equal(fs.existsSync(path.join(env.HOME, 'seeded-client-splits.json')), false);
  owner.child.send('stop');
  await owner.exited;
  assert.equal(run(env, '-e', claim).status, 0);
});

test('a running Agent is identified to both a second Agent and the Widget', async t => {
  const { env, contender } = fixture(t);
  const owner = await contender();
  assert.equal(owner.result, 'acquired');
  assert.match(run(env, cli, 'once').stderr, /Agent is already collecting.*Stop/);
  const widget = run(env, '-e', `
    try { require(${JSON.stringify(lock)}).claimCollector('widget'); }
    catch (error) { console.log(error.code, error.owner); }
  `);
  assert.equal(widget.stdout.trim(), 'COLLECTOR_BUSY agent');
});

test('startup honors a live legacy agent PID and ignores a stale one', t => {
  const { env } = fixture(t);
  const pid = path.join(env.HOME, 'agent.pid');
  fs.writeFileSync(pid, String(process.pid));
  assert.match(run(env, '-e', claim).stderr, /Agent is already collecting/);
  fs.writeFileSync(pid, process.pid + ' sqlite');
  assert.equal(run(env, '-e', claim).status, 0);
  fs.writeFileSync(pid, '2147483647');
  assert.equal(run(env, '-e', claim).status, 0);
});

test('desktop acquires before opening settings, workers or windows and exits on conflict', () => {
  const main = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
  const start = main.slice(main.indexOf('app.whenReady().then(() => {'));
  assert.match(start, /if \(!gotLock\) return;\s*try \{\s*claimCollector\('widget'\);[\s\S]*?dialog.showErrorBox[\s\S]*?app.exit\(1\);\s*\}\);\s*return;\s*\}\s*ensureSettingsLoaded\(\);/);
  assert.doesNotMatch(main, /isExternalAgentActive|agentPidPath/);
});
