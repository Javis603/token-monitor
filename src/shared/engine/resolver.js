// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson } = require('../config');

const root = path.resolve(__dirname, '../../..');

/** Electron workers may omit process.resourcesPath and process.defaultApp. */
function packagedResources() {
  if (path.basename(root) === 'app.asar') return path.dirname(root);
  const electron = /** @type {NodeJS.Process & { resourcesPath?: string, defaultApp?: boolean }} */ (process);
  return electron.defaultApp || !require('node:worker_threads').isMainThread ? undefined : electron.resourcesPath;
}

/** The staged executable is sealed by platform signing. On macOS signing changes
 * its bytes after the signed distribution manifest has been checked.
 * @param {string} resources @param {NodeJS.Platform} [platform] */
function embeddedEngine(resources, platform = process.platform) {
  if (!path.isAbsolute(resources)) throw new Error('Expected an absolute Electron resources path');
  const dir = path.join(resources, 'engine');
  const file = path.join(dir, platform === 'win32' ? 'tm-engine.exe' : 'tm-engine');
  if (!fs.lstatSync(file).isFile()) throw new Error('Invalid embedded engine');
  fs.accessSync(file, fs.constants.X_OK);
  const { engineHash } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(engineHash)) throw new Error('Invalid embedded engine manifest');
  return { path: file, hash: String(engineHash), source: 'bundled' };
}

/** @typedef {{path: string, source: string, hash: string | null}} Binary */
/** @type {Binary | undefined} */
let prepared;

// No engine lookup during import. Only the checkout and standalone CLI ship
// the preparation scripts. Neither the desktop nor its workers can install.
function resolvePlatformBinary() {
  if (!prepared) {
    const resources = packagedResources();
    prepared = resources ? embeddedEngine(resources) : require('../../../scripts/engine/ensure').resolvePrepared();
  }
  return prepared;
}

function getTokscaleStatus() {
  try {
    const binary = resolvePlatformBinary();
    const version = binary.source === 'bundled'
      ? readJson(path.join(path.dirname(binary.path), 'version.json')) : null;
    return {
      supported: true,
      current: { source: binary.source, path: binary.path, version },
      bundledBuild: binary.hash ? { engineHash: binary.hash } : null
    };
  } catch {
    return { supported: false };
  }
}

module.exports = { resolvePlatformBinary, embeddedEngine, getTokscaleStatus };
