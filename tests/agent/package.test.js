'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { stageCli } = require('../../scripts/pack-cli');

test('Agent and Hub share an executable CLI without checkout files or desktop lifecycle scripts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agent-package-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stage = path.join(dir, 'package');
  stageCli(stage);
  const manifest = JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8'));
  assert.equal(manifest.version, require('../../package.json').version);
  assert.equal(manifest.dependencies.tokscale, undefined);
  assert.deepEqual(require(path.join(stage, 'scripts/engine/pin.json')), {
    engineHash: require('../../scripts/engine/identity').engineHash(),
    targets: require('../../scripts/engine/targets').TARGETS
  });
  for (const file of ['engine/THIRD_PARTY_NOTICES.md', 'engine/licenses', 'scripts/engine/manifest-public.pem']) {
    assert.ok(fs.existsSync(path.join(stage, file)));
  }
  const cacheDir = path.join(dir, 'absent');
  const { ensureEngine } = require(path.join(stage, 'scripts/engine/ensure'));
  for (const target of require('../../scripts/engine/targets').TARGETS) {
    const status = await ensureEngine({ checkOnly: true, cacheDir, target, override: '' });
    assert.equal(status.source, 'missing');
    assert.equal(fs.existsSync(cacheDir), false);
  }
  for (const name of ['ink', 'react', '@clack/prompts']) {
    assert.ok(manifest.dependencies[name]);
    assert.equal(require('../../package.json').dependencies[name], undefined);
  }
  assert.equal(manifest.scripts, undefined);
  assert.equal(manifest.dependencies.electron, undefined);
  assert.deepEqual(fs.readdirSync(stage).sort(), ['LICENSE', 'README.md', 'engine', 'package.json', 'scripts', 'src']);
  assert.deepEqual(fs.readdirSync(path.join(stage, 'src')).sort(), ['agent', 'hub', 'shared']);
  assert.equal(manifest.name, 'token-monitor-cli');
  assert.equal(manifest.bin.tm, manifest.bin['token-monitor-cli']);
  const bin = path.join(stage, manifest.bin.tm);
  assert.match(fs.readFileSync(bin, 'utf8'), /^#!\/usr\/bin\/env node/);
  if (process.platform !== 'win32') fs.accessSync(bin, fs.constants.X_OK);
  const run = (...args) => execFileSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe', timeout: 10000 });
  assert.match(run('--help'), /Usage: tm [\s\S]*settings +Edit individual/);
  assert.throws(() => run('settings'), /Run tm settings in a terminal/);
  assert.match(run('hub', '--help'), /tm hub .*--port/);
  assert.match(run('agent', '--help'), /preview/);
  assert.equal(run('hub', '--version').trim(), manifest.version);
  assert.throws(() => run('hub', '--secret'), /argument|value/i);
  assert.throws(() => run('agent', 'hub'), /Use tm --help/);
  assert.equal(run('--version').trim(), manifest.version);
  assert.equal(run('version').trim(), manifest.version);
});

test('bare tm dispatches a saved Hub before reading an unrelated Agent profile', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-hub-dispatch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  stageCli(dir);
  fs.writeFileSync(path.join(dir, 'cli-config.json'), JSON.stringify({
    version: 1, role: 'hub', hub: { host: '127.0.0.1', port: 17321, secret: '' }
  }));
  fs.writeFileSync(path.join(dir, 'agent-config.json'), '{');
  const stub = path.join(dir, 'stub.cjs');
  fs.writeFileSync(stub, `
    require('./src/shared/config').loadDotEnv = () => {};
    require('./src/agent/hubCli').startHub = () => console.log('hub');
  `);
  const run = (...args) => execFileSync(process.execPath, ['--require', stub, path.join(dir, 'src/agent/cli.js'), ...args], {
    env: { ...process.env, TOKEN_MONITOR_SHARED_DIR: dir }, encoding: 'utf8', stdio: 'pipe', timeout: 10000
  });
  assert.equal(run().trim(), 'hub');
  assert.throws(() => run('agent'), /Invalid agent settings/);
});
