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
const recipe = require('../../engine/build-recipe.json');
/** @type {Record<string, {triple: string}>} */
const targets = recipe.targets;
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

/** @param {string} target */
function cargoPath(target) {
  return path.join(workspace, 'target', targets[target].triple, 'debug', binaryName(target));
}

// Specify the target even on the host so Cargo config cannot redirect the build.
// A previous executable at the expected path is not proof this build emitted it.
/** @param {string} target @param {string} hash */
function cargoBuild(target, hash) {
  const args = ['build', '--locked', '-p', recipe.package, '--bin', recipe.binary,
    '--target', targets[target].triple, '--message-format=json-render-diagnostics'];
  const result = spawnSync('cargo', args, {
    cwd: workspace, stdio: ['ignore', 'pipe', 2], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, CARGO_TARGET_DIR: path.join(workspace, 'target'), TM_ENGINE_SOURCE_HASH: hash }
  });
  if (result.status !== 0) throw new Error('Local engine build requires cargo ' + args.join(' ') +
    ' in engine/. ' + (result.error?.message || 'Build failed.'));
  const file = cargoPath(target);
  const emitted = result.stdout.split('\n').some(line => {
    if (!line.trim()) return false;
    const message = JSON.parse(line);
    return message.reason === 'compiler-artifact' && message.target?.name === recipe.binary &&
      message.target.kind.includes('bin') && message.executable === file;
  });
  if (!emitted || !fs.existsSync(file)) throw new Error('Cargo did not emit the expected tm-engine artifact at ' + file);
  executable(file);
  return file;
}

/** @param {string} target @param {string} hash */
function buildLocal(target, hash) {
  const file = cargoBuild(target, hash);
  install(file + '.hash', hash + '\n' + sha256(fs.readFileSync(file)), 0o600);
  return { path: file, source: 'local', hash };
}

/** @param {string} target @param {string} hash */
function preparedLocal(target, hash) {
  const file = cargoPath(target);
  if (!fs.existsSync(file + '.hash') || !fs.existsSync(file)) return;
  const [sourceHash, digest] = fs.readFileSync(file + '.hash', 'utf8').split('\n');
  if (sourceHash !== hash || digest !== sha256(fs.readFileSync(file))) return;
  executable(file);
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
  const file = path.resolve(cacheDir, 'engine', hash, target, name);
  return { path: file, source: 'cache', hash, target };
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
  if (!installed && !options.stage && selected.hash && (options.target == null || selected.target === selectTarget())) {
    const local = preparedLocal(selected.target, selected.hash);
    if (local && (!fs.existsSync(selected.path) || edited())) return local;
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
  const { path: file, hash, target } = selected;
  if (!hash || !target) return inspect(selected);
  if (stage && !desktopTargets.includes(target)) throw new Error('Unsupported desktop target: ' + target);
  const canBuild = !installed && !stage && (options.target == null || target === selectTarget());
  if (canBuild) {
    if (edited()) return buildLocal(target, hash);
    if (!fs.existsSync(file)) {
      const local = preparedLocal(target, hash);
      if (local) return local;
    }
  }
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
      if (canBuild) return buildLocal(target, hash);
      throw new Error('No published tm-engine for ' + hash + ' on GHCR');
    }
  }
  if (stage) {
    const { bytes, binary } = readVerified(file, hash, target, key);
    return stageFiles(target, hash, bytes, binary, options.stageRoot);
  }
  return selected;
}

/** @param {string} target @param {string} hash @param {Buffer} bytes @param {Buffer} binary @param {string} [stageRoot] */
function stageFiles(target, hash, bytes, binary, stageRoot) {
  // electron-builder's os macro follows the target. platform follows the host.
  const builderTarget = target.replace(/^darwin-/, 'mac-').replace(/^win32-/, 'win-');
  const dir = path.join(stageRoot ?? path.join(root, 'build/engine'), builderTarget);
  fs.mkdirSync(dir, { recursive: true });
  const version = fs.readFileSync(path.join(workspace, 'Cargo.toml'), 'utf8').match(/^version = "([^"]+)"/m)?.[1];
  if (!version) throw new Error('Missing engine workspace version');
  install(path.join(dir, 'version.json'), JSON.stringify(version), 0o644);
  install(path.join(dir, MANIFEST), bytes, 0o644);
  const staged = path.join(dir, binaryName(target));
  install(staged, binary, 0o755);
  return { path: staged, source: 'staged', hash };
}

// Only the read-only Widget CI job builds unpublished inputs. Never put these
// bytes in the verified cache or let release --stage enter this branch.
/** @param {Options} options */
async function stageWidget(options) {
  const { target } = options;
  if (installed || options.stage || options.checkOnly || !target || !['darwin-arm64', 'darwin-x64'].includes(target)) {
    throw new Error('--stage-widget requires a Mac target in a checkout and cannot be combined with other modes');
  }
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_JOB !== 'widget' ||
      process.env.TM_WIDGET_BUILD_ENGINE !== 'true') {
    return ensureEngine({ ...options, stage: true });
  }
  const hash = pinnedHash();
  const binary = fs.readFileSync(cargoBuild(target, hash));
  const manifest = Buffer.from(JSON.stringify({ engineHash: hash, source: 'widget-ci', target, sha256: sha256(binary) }));
  return stageFiles(target, hash, manifest, binary, options.stageRoot);
}

if (require.main === module) {
  const { values } = require('node:util').parseArgs({ options: {
    platform: { type: 'string' }, stage: { type: 'boolean' }, 'stage-widget': { type: 'boolean' }, 'check-only': { type: 'boolean' }
  } });
  const prepare = values['stage-widget'] ? stageWidget : ensureEngine;
  if (!installed && !values.stage && !values['stage-widget'] && fs.existsSync(path.join(root, '.env'))) require('../../src/shared/config').loadDotEnv();
  prepare({ target: values.platform, stage: values.stage, checkOnly: values['check-only'] })
    .then(result => {
      console.log(result.source, result.path);
      if (result.source === 'missing') process.exitCode = 1;
    }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { ensureEngine, resolvePrepared, stageWidget };
