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

test('collector import needs no binary and packaged resolution ignores overrides and reports to diagnostics', t => {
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
  fs.writeFileSync(path.join(dir, 'engine/version.json'), JSON.stringify('1.2.3'));
  const environment = JSON.parse(execFileSync(process.execPath, ['-e', `
    process.resourcesPath = process.cwd();
    const { getTokscaleStatus } = require(${JSON.stringify(collector)});
    const { diagnosticTokscaleInfo } = require(${JSON.stringify(require.resolve('../../src/electron/diagnosticSnapshot'))});
    console.log(JSON.stringify(diagnosticTokscaleInfo(getTokscaleStatus)));
  `], { cwd: dir, encoding: 'utf8' }));
  assert.deepEqual(environment, { version: '1.2.3', source: 'bundled', build: 'a'.repeat(64) });
});

function setEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
}

function checkout(t) {
  const { dir } = fixture(t);
  const root = path.resolve(__dirname, '../..');
  for (const file of ['scripts/engine', 'src/shared/config.js', 'package.json', 'engine/build-recipe.json', 'engine/Cargo.toml']) {
    fs.cpSync(path.join(root, file), path.join(dir, file), { recursive: true });
  }
  const state = { edited: false, builds: [], emit: true };
  const workspace = fs.realpathSync(path.join(dir, 'engine'));
  setEnv(t, { TM_ENGINE_SOURCE_HASH: 'stale environment value' });
  const name = process.platform === 'win32' ? 'tm-engine.exe' : 'tm-engine';
  const stale = path.join(workspace, 'target/debug', name);
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, 'stale', { mode: 0o755 });
  t.mock.method(require('node:child_process'), 'spawnSync', (program, args, options) => {
    if (program === 'git') {
      assert.deepEqual(args, ['status', '--porcelain', '--untracked-files=all', '--', 'engine/']);
      return { status: 0, stdout: state.edited ? '?? engine/new.rs' : '' };
    }
    assert.equal(program, 'cargo');
    assert.equal(options.cwd, workspace);
    assert.equal(options.env.TM_ENGINE_SOURCE_HASH, engineHash(workspace));
    assert.deepEqual(args.slice(0, 4), ['build', '--locked', '-p', 'tm-cli']);
    assert.ok(args.includes('--target'));
    assert.ok(args.includes('--message-format=json-render-diagnostics'));
    const triple = args[args.indexOf('--target') + 1];
    state.builds.push(triple);
    const file = path.join(workspace, 'target', triple, 'debug', triple.includes('windows') ? 'tm-engine.exe' : 'tm-engine');
    if (state.emit) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, triple, { mode: 0o755 });
    }
    const artifact = { reason: 'compiler-artifact', target: { name: 'tm-engine', kind: ['bin'] }, executable: file };
    return { status: 0, stdout: state.emit ? JSON.stringify(artifact) + '\n' : '{"reason":"build-finished"}\n' };
  });
  const dev = require(path.join(dir, 'scripts/engine/ensure'));
  const options = { cacheDir: path.join(dir, 'cache'), override: '', registry: {
    async pullTarget() { throw new Error('Invalid signature'); }
  } };
  return { dev, options, state, stale, workspace };
}

test('local edits use the Cargo target artifact and never stamp a stale debug executable', async t => {
  const { dev, options, state, stale, workspace } = checkout(t);
  state.edited = true;
  const { triple } = require('../../engine/build-recipe.json').targets[selectTarget()];
  setEnv(t, { CARGO_BUILD_TARGET: triple });
  const result = await dev.ensureEngine(options);
  assert.equal(result.path, path.join(workspace, 'target', triple, 'debug', path.basename(stale)));
  assert.equal(dev.resolvePrepared(options).path, result.path);
  assert.equal(fs.existsSync(stale + '.hash'), false);
  state.emit = false;
  await assert.rejects(dev.ensureEngine(options), /Cargo.*tm-engine.*artifact/);
});

test('an unpublished clean checkout reuses its prepared local engine offline without masking integrity failures', async t => {
  const { dev, options, state } = checkout(t);
  await assert.rejects(dev.ensureEngine(options), /Invalid signature/);
  assert.equal(state.builds.length, 0);
  options.registry.pullTarget = async () => null;
  const first = await dev.ensureEngine(options);
  assert.equal(first.source, 'local');
  options.registry.pullTarget = async () => { throw new Error('offline'); };
  assert.equal((await dev.ensureEngine(options)).path, first.path);
  assert.equal(dev.resolvePrepared(options).path, first.path);
  fs.appendFileSync(first.path, 'different build');
  await assert.rejects(dev.ensureEngine(options), /offline/);
  assert.equal(state.builds.length, 1);
});

test('only Widget CI stages local Mac builds, without trusting overrides or populating the release cache', async t => {
  const { dev, options, state } = checkout(t);
  setEnv(t, { GITHUB_ACTIONS: 'true', GITHUB_JOB: 'widget', TM_WIDGET_BUILD_ENGINE: 'true' });
  options.override = process.execPath;
  options.registry.pullTarget = async () => null;
  for (const target of ['darwin-arm64', 'darwin-x64']) {
    const result = await dev.stageWidget({ ...options, target });
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(result.path), 'manifest.json')));
    assert.equal(manifest.engineHash, result.hash);
    assert.equal(manifest.source, 'widget-ci');
    assert.equal(manifest.target, target);
    assert.equal(fs.readFileSync(result.path, 'utf8'), require('../../engine/build-recipe.json').targets[target].triple);
  }
  assert.equal(fs.existsSync(options.cacheDir), false);
  const target = 'darwin-arm64';
  await assert.rejects(dev.ensureEngine({ ...options, target, stage: true }), /No published/);
  await assert.rejects(dev.stageWidget({ ...options, target, stage: true }), /cannot be combined/);
  await assert.rejects(dev.stageWidget({ ...options, target: 'linux-x64' }), /Mac target/);
  process.env.GITHUB_JOB = 'build';
  await assert.rejects(dev.stageWidget({ ...options, target }), /No published/);
  process.env.GITHUB_JOB = 'widget';
  process.env.TM_WIDGET_BUILD_ENGINE = 'false';
  await assert.rejects(dev.stageWidget({ ...options, target }), /No published/);
  assert.deepEqual(state.builds, ['aarch64-apple-darwin', 'x86_64-apple-darwin']);
});

test('parity prefers the override and prepared engine before falling back to unprepared Cargo profiles', t => {
  const { dir } = fixture(t);
  const { parityBinary } = require('./fixtures');
  const release = path.join(dir, 'release', process.platform === 'win32' ? 'tm-engine.exe' : 'tm-engine');
  fs.mkdirSync(path.dirname(release));
  fs.writeFileSync(release, 'stale');
  const dev = require('../../scripts/engine/ensure');
  const prepared = path.join(dir, 'prepared');
  setEnv(t, { TM_ENGINE_BIN: process.execPath });
  assert.equal(parityBinary(dir), process.execPath);
  process.env.TM_ENGINE_BIN = '';
  let selected = { source: 'local', path: prepared };
  t.mock.method(dev, 'resolvePrepared', () => selected);
  assert.equal(parityBinary(dir), prepared);
  selected = { source: 'missing' };
  assert.equal(parityBinary(dir), release);
});

test('resolvePrepared calls selectTarget at most once and preserves target override semantics', t => {
  const { options, workspace } = checkout(t);
  const root = path.dirname(workspace);
  const targetsPath = require.resolve(path.join(root, 'scripts/engine/targets'));
  const ensurePath = require.resolve(path.join(root, 'scripts/engine/ensure'));
  const origTargetsExports = require(targetsPath);
  t.after(() => {
    delete require.cache[targetsPath];
    delete require.cache[ensurePath];
  });

  let calls = 0;
  const hostTarget = selectTarget();
  const otherTarget = hostTarget === 'win32-x64' ? 'darwin-arm64' : 'win32-x64';
  require.cache[targetsPath] = {
    id: targetsPath,
    filename: targetsPath,
    loaded: true,
    exports: {
      ...origTargetsExports,
      selectTarget: (...args) => {
        calls++;
        return origTargetsExports.selectTarget(...args);
      }
    }
  };
  delete require.cache[ensurePath];
  const { resolvePrepared } = require(ensurePath);

  const cacheDir = options.cacheDir;
  assert.equal(resolvePrepared({ cacheDir, override: '' }).target, hostTarget);
  assert.equal(calls, 1);

  calls = 0;
  assert.equal(resolvePrepared({ cacheDir, override: '', target: hostTarget }).target, hostTarget);
  assert.equal(calls, 1);

  calls = 0;
  assert.equal(resolvePrepared({ cacheDir, override: '', target: otherTarget }).target, otherTarget);
  assert.equal(calls, 1);
});
