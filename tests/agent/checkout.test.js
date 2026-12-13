'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scripts } = require('../../package.json');

function checkout(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'launch.cjs');
  fs.writeFileSync(stub, `
    const config = require(process.cwd() + '/src/shared/config');
    config.loadDotEnv = () => { process.env.TOKEN_MONITOR_PORT = '17890'; };
    const server = require(process.cwd() + '/src/hub/server');
    server.runStandalone = (args, file) => {
      const { port, dataFile, host, syncSessionTitles } = server.standaloneOptions(args, file);
      console.log(JSON.stringify({ port, dataFile, host, syncSessionTitles }));
    };
  `);
  fs.writeFileSync(path.join(dir, 'cli-config.json'), JSON.stringify({
    version: 1, role: 'hub', hub: { host: '127.0.0.1', port: 12345, dataFile: path.join(dir, 'saved.sqlite'), secret: '' }
  }));
  fs.writeFileSync(path.join(dir, 'agent-config.json'), '{');
  const run = (script, ...args) => execFileSync(process.execPath, ['-r', stub, ...scripts[script].split(' ').slice(1), ...args], {
    cwd: path.resolve(__dirname, '../..'), stdio: 'pipe', timeout: 10000, encoding: 'utf8',
    env: { ...process.env, TOKEN_MONITOR_SHARED_DIR: dir, TOKEN_MONITOR_DATA_FILE: '', TOKEN_MONITOR_HOST: '' }
  });
  return { run, dir };
}

test('checkout Hub keeps project defaults and ignores saved CLI roles', t => {
  const { run } = checkout(t);
  assert.match(run('hub', '--help'), /npm run hub -- .*--plain/);
  assert.throws(() => run('hub', '--secret'), /argument|value/i);
  assert.equal(JSON.parse(run('hub', '--sync-session-titles')).syncSessionTitles, true);
  assert.equal(JSON.parse(run('hub')).dataFile, path.resolve(__dirname, '../../data/devices.sqlite'));
  assert.equal(JSON.parse(run('hub', '--plain')).port, 17890);
  assert.equal(JSON.parse(run('hub', '--port', '17891')).port, 17891);
});

test('checkout tm supports roles and settings without npm self-update', t => {
  const { run, dir } = checkout(t);
  const help = run('tm', '--help');
  assert.match(help, /npm run tm -- .*\[command\]/);
  assert.match(help, /settings +Edit/);
  assert.doesNotMatch(help, /Update the CLI with npm/);
  assert.throws(() => run('tm', 'settings'), /npm run tm -- settings/);
  assert.equal(JSON.parse(run('tm')).dataFile, path.join(dir, 'saved.sqlite'));
  assert.equal(JSON.parse(run('tm', 'hub')).port, 17890);
  assert.match(run('agent', '--help'), /npm run agent --/);
});
