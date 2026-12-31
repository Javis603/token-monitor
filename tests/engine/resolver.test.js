'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ensureEngine } = require('../../scripts/engine/ensure');
const { engineHash } = require('../../scripts/engine/identity');
const { TARGETS, assetName, selectTarget } = require('../../scripts/engine/targets');
const { createManifest } = require('../../scripts/engine/verify-release');
const { embeddedEngine } = require('../../src/shared/engine/resolver');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-engine-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const hash = engineHash();
  for (const target of TARGETS) fs.writeFileSync(path.join(dir, assetName(target)), target);
  const bytes = createManifest(dir, hash);
  const signature = sign(null, bytes, privateKey);
  const registry = {
    pulls: 0,
    async pullTarget(requested, target) {
      assert.equal(requested, hash);
      this.pulls++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return { bytes, signature, binary: Buffer.from(target) };
    }
  };
  const options = {
    cacheDir: path.join(dir, 'data'), stageRoot: path.join(dir, 'stage'), override: '',
    target: selectTarget() === 'win32-x64' ? 'darwin-arm64' : 'win32-x64', key: publicKey, registry
  };
  return { dir, hash, registry, options };
}

test('check-only never installs, concurrent installs share a pull, and corrupt cache entries are replaced', async t => {
  const { hash, registry, options } = fixture(t);
  const check = () => ensureEngine({ ...options, checkOnly: true });
  assert.equal((await check()).source, 'missing');
  assert.equal(fs.existsSync(options.cacheDir), false);
  const [a, b] = await Promise.all([ensureEngine(options), ensureEngine(options)]);
  assert.equal(a.path, b.path);
  const file = options.target.startsWith('win32') ? 'tm-engine.exe' : 'tm-engine';
  assert.equal(a.path, path.join(options.cacheDir, 'engine', hash, options.target, file));
  assert.equal((await check()).path, a.path);
  assert.equal(registry.pulls, 1);
  for (const [name, failure] of [[file, /SHA-256/], ['manifest.json.sig', /signature/], ['manifest.json', /signature/]]) {
    fs.appendFileSync(path.join(path.dirname(a.path), name), 'tampered');
    await assert.rejects(check(), failure);
    await ensureEngine(options);
    assert.equal((await check()).source, 'cache');
  }
  assert.equal(registry.pulls, 4);
  assert.ok(!fs.readdirSync(path.dirname(a.path)).some(name => name.endsWith('.tmp')));
});

test('offline misses are actionable and overrides do not affect release staging', async t => {
  const { registry, options } = fixture(t);
  registry.pullTarget = async () => { throw new Error('offline'); };
  await assert.rejects(ensureEngine(options), /No verified tm-engine cache.*ghcr.io.*offline/);
  assert.equal((await ensureEngine({ ...options, override: process.execPath })).path, process.execPath);
  await assert.rejects(ensureEngine({ ...options, stage: true, override: process.execPath }), /offline/);
  await assert.rejects(ensureEngine({ ...options, stage: true, target: 'linux-arm64' }), /Unsupported desktop/);
  await assert.rejects(ensureEngine({ ...options, target: '../other' }), /Unsupported engine/);
});

test('builder copies only the matching verified executable, manifest and licensing for each desktop', async t => {
  const { getFileMatchers, copyFiles } = require('app-builder-lib/out/fileMatcher');
  const { expandMacro } = require('app-builder-lib/out/util/macroExpander');
  const { build } = require('../../package.json');
  const { dir, options, hash } = fixture(t);
  for (const [target, osName] of [['darwin-arm64', 'mac'], ['darwin-x64', 'mac'], ['linux-x64', 'linux'], ['win32-x64', 'win']]) {
    const arch = target.split('-')[1];
    const staged = await ensureEngine({ ...options, override: process.execPath, target, stage: true });
    const resources = path.join(dir, 'resources', target);
    const matchers = getFileMatchers(build, 'extraResources', resources, {
      defaultSrc: path.resolve(__dirname, '../..'), globalOutDir: path.join(dir, 'dist'), customBuildOptions: {},
      macroExpander: value => expandMacro(value, arch, {}, { os: osName })
    });
    assert.equal(path.basename(matchers[0].from), path.basename(path.dirname(staged.path)));
    matchers[0].from = path.dirname(staged.path);
    await copyFiles(matchers);
    const result = embeddedEngine(resources, target.split('-')[0]);
    assert.equal(result.hash, hash);
    assert.equal(fs.readFileSync(result.path, 'utf8'), target);
    assert.deepEqual(fs.readdirSync(path.join(resources, 'engine')).sort(),
      ['THIRD_PARTY_NOTICES.md', 'licenses', 'manifest.json', path.basename(result.path), 'version.json'].sort());
    assert.deepEqual(fs.readdirSync(path.join(resources, 'engine/licenses')).sort(),
      fs.readdirSync(path.resolve(__dirname, '../../engine/licenses')).sort());
  }
});

test('collector import needs no binary and packaged resolution ignores overrides and the working directory', t => {
  const { dir } = fixture(t);
  const resolver = require.resolve('../../src/shared/engine/resolver');
  const collector = require.resolve('../../src/shared/collector');
  const run = () => execFileSync(process.execPath, ['-e', `
    process.resourcesPath = process.cwd();
    require(${JSON.stringify(collector)});
    const { resolvePlatformBinary } = require(${JSON.stringify(resolver)});
    try { console.log(resolvePlatformBinary().path); } catch (error) { console.log(error.code); }
  `], { cwd: dir, encoding: 'utf8', env: { ...process.env, TM_ENGINE_BIN: process.execPath } }).trim();
  const name = process.platform === 'win32' ? 'tm-engine.exe' : 'tm-engine';
  fs.writeFileSync(path.join(dir, name), 'wrong', { mode: 0o755 });
  assert.equal(run(), 'ENOENT');
  const file = path.join(fs.realpathSync(dir), 'engine', name);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'right', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'engine/manifest.json'), JSON.stringify({ engineHash: 'a'.repeat(64) }));
  assert.equal(run(), file);
});

test('development builds only for local edits or confirmed absence, never on failed verification', async t => {
  const { dir } = fixture(t);
  const root = path.resolve(__dirname, '../..');
  for (const file of ['scripts/engine', 'src/shared/config.js', 'package.json', 'engine/build-recipe.json']) {
    fs.cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
  }
  let edited = true;
  const commands = [];
  t.mock.method(require('node:child_process'), 'spawnSync', (program, args, options) => {
    commands.push(program);
    if (program === 'git') {
      assert.deepEqual(args, ['status', '--porcelain', '--untracked-files=all', '--', 'engine/']);
      return { status: 0, stdout: edited ? '?? engine/new.rs' : '' };
    }
    assert.equal(program, 'cargo');
    assert.deepEqual(args, ['build', '--locked', '-p', 'tm-cli']);
    assert.equal(options.cwd, fs.realpathSync(path.join(dir, 'engine')));
    const debug = path.join(dir, 'engine/target/debug');
    fs.mkdirSync(debug, { recursive: true });
    fs.writeFileSync(path.join(debug, process.platform === 'win32' ? 'tm-engine.exe' : 'tm-engine'), 'local', { mode: 0o755 });
    return { status: 0 };
  });
  const dev = require(path.join(dir, 'scripts/engine/ensure'));
  const options = { cacheDir: path.join(dir, 'cache'), override: '', registry: {
    async pullTarget() { throw new Error('Invalid signature'); }
  } };
  assert.equal((await dev.ensureEngine(options)).source, 'local');
  assert.equal(dev.resolvePrepared(options).source, 'local');
  edited = false;
  await assert.rejects(dev.ensureEngine(options), /Invalid signature/);
  assert.equal(commands.filter(program => program === 'cargo').length, 1);
  options.registry.pullTarget = async () => null;
  assert.equal((await dev.ensureEngine(options)).source, 'local');
  assert.equal(commands.filter(program => program === 'cargo').length, 2);
});
