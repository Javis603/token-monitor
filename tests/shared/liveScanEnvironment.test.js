// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { liveScanEnvironment } = require('../../src/shared/tokscaleProcess');

test('Live scans cap the scanner pool on Apple silicon and Windows x64 with more than four available CPUs', () => {
  const env = Object.freeze({ TOKSCALE_CURSOR_SKIP_DESKTOP_IMPORT: '1', ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(liveScanEnvironment(env, 'darwin', 'arm64', 10), { ...env, RAYON_NUM_THREADS: '4' });
  assert.deepEqual(liveScanEnvironment(env, 'win32', 'x64', 32), { ...env, RAYON_NUM_THREADS: '4' });
  assert.deepEqual(liveScanEnvironment(env, 'win32', 'x64', 5), { ...env, RAYON_NUM_THREADS: '4' });
  assert.equal(liveScanEnvironment(env, 'win32', 'x64', 4), env);
  assert.equal(liveScanEnvironment(env, 'win32', 'x64', 2), env);
  assert.equal(liveScanEnvironment(env, 'darwin', 'arm64', 4), env);
  assert.equal(liveScanEnvironment(env, 'darwin', 'x64', 10), env);
  assert.equal(liveScanEnvironment(env, 'linux', 'arm64', 10), env);
  assert.equal(liveScanEnvironment(env, 'linux', 'x64', 32), env);
  assert.equal(liveScanEnvironment(env, 'win32', 'arm64', 10), env);
});

test('Live scans respect explicit Rayon settings, including mixed-case keys on Windows', () => {
  for (const name of ['RAYON_NUM_THREADS', 'RAYON_RS_NUM_CPUS']) {
    for (const value of ['2', '0', '12', '']) {
      const explicit = { [name]: value };
      assert.equal(liveScanEnvironment(explicit, 'darwin', 'arm64', 10), explicit);
      assert.equal(liveScanEnvironment(explicit, 'win32', 'x64', 32), explicit);
      const mixed = { ['Rayon' + name.slice(5)]: value };
      assert.equal(liveScanEnvironment(mixed, 'win32', 'x64', 32), mixed);
      assert.deepEqual(liveScanEnvironment(mixed, 'darwin', 'arm64', 10), { ...mixed, RAYON_NUM_THREADS: '4' });
    }
  }
});
