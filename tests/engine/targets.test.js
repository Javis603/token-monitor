'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const recipe = require('../../engine/build-recipe.json');
const { TARGETS, assetName, buildMatrix, selectTarget } = require('../../scripts/engine/targets');

test('all eight targets map to unique build triples and isolated asset names', () => {
  assert.deepEqual(TARGETS, ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-arm64-musl',
    'linux-x64', 'linux-x64-musl', 'win32-arm64', 'win32-x64']);
  const { include } = buildMatrix();
  assert.equal(new Set(include.map(entry => entry.triple)).size, 8);
  assert.deepEqual(include.map(entry => entry.target), TARGETS);
  for (const { target, asset, binary } of include) {
    const [platform, arch, libc = 'gnu'] = target.split('-');
    assert.equal(selectTarget({ platform, arch, env: {}, libc: () => libc }), target);
    const extension = platform === 'win32' ? '.exe' : '';
    assert.equal(asset, 'tm-engine-' + target + extension);
    assert.equal(binary, 'tm-engine' + extension);
  }
  const toolchain = fs.readFileSync(path.resolve(__dirname, '../../engine/rust-toolchain.toml'), 'utf8');
  assert.ok(toolchain.includes('channel = "' + recipe.rust + '"'));
});

test('Android and Termux are rejected before Linux libc detection', () => {
  const libc = () => assert.fail('must not inspect libc on Android');
  for (const env of [{ ANDROID_ROOT: '/system' }, { PREFIX: '/data/data/com.termux/files/usr' }]) {
    assert.throws(() => selectTarget({ platform: 'linux', arch: 'arm64', env, libc }), /Unsupported/);
  }
  assert.throws(() => selectTarget({ platform: 'android', arch: 'arm64', env: {}, libc }), /Unsupported/);
  assert.throws(() => assetName('android-arm64'), /Unsupported/);
});

test('unsupported platforms, architectures, ABIs and names fail closed', () => {
  assert.throws(() => selectTarget({ platform: 'android', arch: 'x64' }), /Unsupported/);
  assert.throws(() => selectTarget({ platform: 'linux', arch: 'arm64', env: {}, libc: () => 'other' }), /Unsupported/);
  assert.throws(() => selectTarget({ platform: 'darwin', arch: 'ia32' }), /Unsupported/);
  assert.throws(() => assetName('../linux-x64'), /Unsupported/);
});

for (const runtime of [
  { name: 'Linux musl', platform: 'linux', arch: 'x64', header: {}, ldd: 'musl libc', key: 'linux-x64-musl' },
  { name: 'Linux glibc', platform: 'linux', arch: 'x64', header: { glibcVersionRuntime: '2.39' }, key: 'linux-x64' },
  { name: 'static glibc Node on glibc', platform: 'linux', arch: 'x64', header: { glibcVersionCompiler: '2.39' }, ldd: '# This file is part of the GNU C Library.', key: 'linux-x64' },
  { name: 'static glibc Node on musl', platform: 'linux', arch: 'x64', header: { glibcVersionCompiler: '2.39' }, ldd: 'musl libc', key: 'linux-x64-musl' },
  { name: 'macOS', platform: 'darwin', arch: 'arm64', header: {}, key: 'darwin-arm64' }
]) {
  test(`select the native engine on ${runtime.name}`, (t) => {
    const descriptors = ['platform', 'arch'].map(key => [key, Object.getOwnPropertyDescriptor(process, key)]);
    t.after(() => {
      for (const [key, descriptor] of descriptors) Object.defineProperty(process, key, descriptor);
    });
    Object.defineProperty(process, 'platform', { value: runtime.platform });
    Object.defineProperty(process, 'arch', { value: runtime.arch });
    t.mock.method(process.report, 'getReport', () => ({ header: runtime.header }));
    const readFile = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === '/usr/bin/ldd') {
        assert.equal(typeof runtime.ldd, 'string', 'known runtime reports must not need the ldd fallback');
        return runtime.ldd;
      }
      return readFile(file, ...args);
    });

    assert.equal(selectTarget({ env: {} }), runtime.key);
  });
}
