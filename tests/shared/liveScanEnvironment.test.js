// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { liveScanEnvironment } = require('../../src/shared/tokscaleProcess');

test('Live scan parallelism is scoped to the scanner on Apple silicon', () => {
  const env = Object.freeze({ TOKSCALE_CURSOR_SKIP_DESKTOP_IMPORT: '1', ELECTRON_RUN_AS_NODE: '1' });
  assert.deepEqual(liveScanEnvironment(env, 'darwin', 'arm64', 10), { ...env, RAYON_NUM_THREADS: '4' });
  assert.equal(liveScanEnvironment(env, 'darwin', 'arm64', 4), env);
  assert.equal(liveScanEnvironment(env, 'darwin', 'x64', 10), env);
  assert.equal(liveScanEnvironment(env, 'linux', 'arm64', 10), env);
  assert.equal(liveScanEnvironment(env, 'win32', 'arm64', 10), env);
  for (const name of ['RAYON_NUM_THREADS', 'RAYON_RS_NUM_CPUS']) {
    for (const value of ['2', '0', '12', '']) {
      const explicit = { [name]: value };
      assert.equal(liveScanEnvironment(explicit, 'darwin', 'arm64', 10), explicit);
    }
  }
});
