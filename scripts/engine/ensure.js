// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { sharedDataDir } = require('../../src/shared/config');
const { createRegistry } = require('./oci');
const { TARGETS, assetName, selectTarget } = require('./targets');
const { MANIFEST, SIGNATURE, sha256, verifyManifest } = require('./verify-release');

const root = path.resolve(__dirname, '../..');
const workspace = path.join(root, 'engine');
const installed = require('../../package.json').name === 'token-monitor-cli';
const desktopTargets = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'];

/** @param {string} target */
function binaryName(target) {
  return target.startsWith('win32-') ? 'tm-engine.exe' : 'tm-engine';
}

function pinnedHash() {
  if (!installed) return require('./identity').engineHash();
  const pin = JSON.parse(fs.readFileSync(path.join(__dirname, 'pin.json'), 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(pin.engineHash) || JSON.stringify(pin.targets) !== JSON.stringify(TARGETS)) {
    throw new Error('Invalid token-monitor-cli engine pin');
  }
  return String(pin.engineHash);
}

/** @param {string} file */
function executable(file) {
  if (!fs.statSync(file).isFile()) throw new Error('Expected an engine executable at ' + file);
  fs.accessSync(file, fs.constants.X_OK);
}

/** @param {string} file @param {Buffer | string} bytes @param {number} mode */
function install(file, bytes, mode) {
  const tmp = file + '.' + require('node:crypto').randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** @typedef {import('node:crypto').KeyObject} PublicKey */
/** @param {string} file @param {string} hash @param {string} target @param {PublicKey} [key] */
function readVerified(file, hash, target, key) {
  const dir = path.dirname(file);
  const bytes = fs.readFileSync(path.join(dir, MANIFEST));
  const signature = fs.readFileSync(path.join(dir, SIGNATURE));
  const manifest = verifyManifest(bytes, signature, hash, key);
  executable(file);
  const binary = fs.readFileSync(file);
  if (sha256(binary) !== manifest.targets[target].sha256) throw new Error('Cached engine SHA-256 mismatch');
  return { bytes, binary };
}

function edited() {
  const result = spawnSync('git', ['status', '--porcelain', '--untracked-files=all', '--', 'engine/'],
    { cwd: root, encoding: 'utf8', windowsHide: true });
  return result.status === 0 && Boolean(result.stdout.trim());
}

/** @param {string} file @param {string} hash */
function build(file, hash) {
  const result = spawnSync('cargo', ['build', '--locked', '-p', 'tm-cli'], {
    cwd: workspace, stdio: ['ignore', 2, 2], env: { ...process.env, CARGO_TARGET_DIR: path.join(workspace, 'target') }
  });
  if (result.status !== 0) throw new Error('Local engine changes or unpublished hash ' + hash +
    ' require cargo build --locked -p tm-cli in engine/. ' + (result.error?.message || 'Build failed.'));
  executable(file);
  install(file + '.hash', hash, 0o600);
  return { path: file, source: 'local', hash };
}

/** @typedef {{target?: string, cacheDir?: string, stage?: boolean, stageRoot?: string, checkOnly?: boolean,
 * override?: string, key?: PublicKey, registry?: Pick<ReturnType<typeof createRegistry>, 'pullTarget'>}} Options */

/** Synchronous, read-only selection for the collector and its worker threads.
 * @param {Options} [options] */
function selection({ target, cacheDir = sharedDataDir(), stage, override = process.env.TM_ENGINE_BIN } = {}) {
  if (!stage && override) return { path: path.resolve(override), source: 'override', hash: null };
  target ??= selectTarget();
  assetName(target);
  const hash = pinnedHash();
  const name = binaryName(target);
  const local = path.join(workspace, 'target/debug', name);
  const file = path.resolve(cacheDir, 'engine', hash, target, name);
  return { path: file, source: 'cache', hash, local, target };
}

/** @param {ReturnType<typeof selection>} selected @param {PublicKey} [key] */
function inspect(selected, key) {
  const { path: file, hash, target } = selected;
  if (!hash || !target) {
    executable(file);
    return selected;
  }
  if (!fs.existsSync(file)) return { ...selected, source: 'missing' };
  readVerified(file, hash, target, key);
  return selected;
}

/** @param {Options} [options] */
function resolvePrepared(options = {}) {
  const selected = selection(options);
  if (!installed && selected.local && selected.target === selectTarget() && fs.existsSync(selected.local + '.hash') &&
      fs.readFileSync(selected.local + '.hash', 'utf8') === selected.hash &&
      (edited() || !fs.existsSync(selected.path))) {
    executable(selected.local);
    return { ...selected, path: selected.local, source: 'local' };
  }
  return inspect(selected, options.key);
}

// SQLite releases the per-target lock on process death. Poll asynchronously so
// two callers in the same process can finish without blocking the event loop.
/** @param {string} dir @param {() => Promise<void>} operation */
async function withInstallLock(dir, operation) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'install.sqlite'));
  try {
    const deadline = Date.now() + 120000;
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if (!(error instanceof Error && 'errcode' in error && error.errcode === 5) || Date.now() >= deadline) throw error;
        await delay(100);
      }
    }
    await operation();
  } finally {
    db.close();
  }
}

/** @param {Options} [options] */
async function ensureEngine(options = {}) {
  const { stage, checkOnly, key } = options;
  if (stage && (installed || checkOnly)) throw new Error('Staging requires a checkout and cannot use --check-only');
  if (checkOnly) return resolvePrepared(options);
  const selected = selection(options);
  const { path: file, hash, target, local } = selected;
  if (!hash || !target) return inspect(selected);
  if (stage && !desktopTargets.includes(target)) throw new Error('Unsupported desktop target: ' + target);
  const canBuild = !installed && !stage && target === selectTarget();
  if (canBuild && edited()) return build(local, hash);
  const valid = () => {
    try { return inspect(selected, key).source === 'cache'; }
    catch { return false; }
  };
  if (!valid()) {
    const dir = path.dirname(file);
    let unpublished = false;
    await withInstallLock(dir, async () => {
      if (valid()) return;
      const registry = options.registry || createRegistry({ repository: 'Javis603/token-monitor' });
      const result = await registry.pullTarget(hash, target, key).catch(error => {
        throw new Error('No verified tm-engine cache for ' + target + ' (' + hash +
          '). Check network access to ghcr.io and retry. ' + error.message, { cause: error });
      });
      if (!result) {
        unpublished = true;
        return;
      }
      install(path.join(dir, MANIFEST), result.bytes, 0o600);
      install(path.join(dir, SIGNATURE), result.signature, 0o600);
      install(file, result.binary, 0o755);
    });
    if (unpublished) {
      if (canBuild) return build(local, hash);
      throw new Error('No published tm-engine for ' + hash + ' on GHCR');
    }
  }
  if (stage) {
    const { bytes, binary } = readVerified(file, hash, target, key);
    // electron-builder's os macro follows the target. platform follows the host.
    const builderTarget = target.replace(/^darwin-/, 'mac-').replace(/^win32-/, 'win-');
    const dir = path.join(options.stageRoot ?? path.join(root, 'build/engine'), builderTarget);
    fs.mkdirSync(dir, { recursive: true });
    const version = fs.readFileSync(path.join(workspace, 'Cargo.toml'), 'utf8').match(/^version = "([^"]+)"/m)?.[1];
    if (!version) throw new Error('Missing engine workspace version');
    install(path.join(dir, 'version.json'), JSON.stringify(version), 0o644);
    install(path.join(dir, MANIFEST), bytes, 0o644);
    const staged = path.join(dir, binaryName(target));
    install(staged, binary, 0o755);
    return { path: staged, source: 'staged', hash };
  }
  return selected;
}

if (require.main === module) {
  const { values } = require('node:util').parseArgs({ options: {
    platform: { type: 'string' }, stage: { type: 'boolean' }, 'check-only': { type: 'boolean' }
  } });
  if (!installed && !values.stage && fs.existsSync(path.join(root, '.env'))) require('../../src/shared/config').loadDotEnv();
  ensureEngine({ target: values.platform, stage: values.stage, checkOnly: values['check-only'] })
    .then(result => {
      console.log(result.source, result.path);
      if (result.source === 'missing') process.exitCode = 1;
    }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { ensureEngine, resolvePrepared };
