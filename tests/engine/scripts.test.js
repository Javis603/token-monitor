'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const packageJson = require('../../package.json');

const runtimeScripts = [
  'widget',
  'dev',
  'pack',
  'pack:mac:widget',
  'pack:mac:widget:x64',
  'dist:mac',
  'dist:mac:x64',
  'dist:mac:widget',
  'dist:mac:widget:x64',
  'dist:win',
  'dist:win:dir',
  'dist:linux'
];

test('runtime and packaging scripts explicitly ensure the engine', () => {
  for (const name of runtimeScripts) {
    assert.match(packageJson.scripts[name], /ensure:engine/, name);
  }
  assert.match(packageJson.scripts['pack:mac:widget'], /--platform=darwin-arm64/);
  assert.match(packageJson.scripts['pack:mac:widget:x64'], /--platform=darwin-x64/);
  assert.match(packageJson.scripts['dist:win:dir'], /--platform=win32-x64/);
  assert.match(packageJson.scripts['dist:linux'], /--platform=linux-x64/);
});

test('npm start runs development preparation before Electron', () => {
  assert.equal(packageJson.scripts.start, 'node scripts/prepare-dev.js && electron .');
});

test('agent CLI ensures the pinned binary before starting collection', () => {
  assert.equal(packageJson.scripts.agent, 'node src/agent/cli.js');
  assert.equal(packageJson.scripts['agent:once'], 'node src/agent/cli.js once');
  const cli = fs.readFileSync(path.resolve(__dirname, '../../src/agent/cli.js'), 'utf8');
  assert.match(cli, /await ensureEngine\([\s\S]*?require\('\.\/agent'\)/);
});

test('ordinary install-adjacent scripts do not pull the engine', () => {
  for (const name of ['hub', 'test', 'lint', 'typecheck', 'verify', 'build:mac-widget', 'dist:win:prepackaged']) {
    assert.doesNotMatch(packageJson.scripts[name], /ensure:engine/, name);
  }
  assert.equal(packageJson.scripts.postinstall, undefined);
  assert.equal(packageJson.scripts.prepack, undefined);
});

test('only the two local Widget commands opt in to the Widget CI staging path', () => {
  for (const name of runtimeScripts.filter(name => /^(pack|dist)/.test(name))) {
    const mode = name.startsWith('pack:mac:widget') ? '--stage-widget' : '--stage';
    assert.ok(packageJson.scripts[name].startsWith(`npm run ensure:engine -- ${mode} `), name);
  }
});
