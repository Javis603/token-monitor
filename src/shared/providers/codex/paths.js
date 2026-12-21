// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { orcaUserDataDir } = require('../antigravity/acpPaths');

/**
 * @typedef {object} CodexHomeOptions
 * @property {string} [homeDir]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {NodeJS.Platform} [platform]
 * @property {boolean} [useEnvRoot]
 * @property {boolean} [useEnvRoots]
 * @property {string} [codexHome]
 */

// Codex Profiles / codex-profiles style directories (`~/.codex-work`,
// `~/.codex-personal`) and app-managed homes all write normal Codex rollouts
// outside `CODEX_HOME`. Tokscale only scans one Codex home, so the collector
// discovers these sibling homes and passes them as extra Codex scan roots.
const CODEX_PROFILE_PREFIX = '.codex-';

/**
 * @param {unknown} [value]
 * @param {string} [homeDir]
 * @returns {string}
 */
function expandHomePath(value, homeDir = os.homedir()) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text === '~') return homeDir;
  if (text.startsWith('~/') || text.startsWith('~\\')) return path.join(homeDir, text.slice(2));
  return text;
}

/**
 * @param {CodexHomeOptions} [options]
 * @returns {string}
 */
function codexHomeDir({ homeDir, env, useEnvRoot, useEnvRoots } = {}) {
  const home = homeDir || os.homedir();
  const configured = useEnvRoot !== false && useEnvRoots !== false
    ? expandHomePath((env || process.env).CODEX_HOME, home)
    : '';
  return configured ? path.resolve(configured) : path.join(home, '.codex');
}

/**
 * @param {string} dir
 * @returns {string}
 */
function canonicalHomeKey(dir) {
  const resolved = path.resolve(dir);
  try { return fs.realpathSync.native(resolved); } catch (_) { return resolved; }
}

/**
 * @param {string} dir
 * @returns {boolean}
 */
function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; }
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function childDirectories(root) {
  const names = (() => {
    try { return fs.readdirSync(root).sort(); } catch (_) { return []; }
  })();
  return names.map((name) => path.join(root, name)).filter(isDirectory);
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function isCodexProfileDirName(name) {
  return name.startsWith(CODEX_PROFILE_PREFIX) && name.length > CODEX_PROFILE_PREFIX.length;
}

/**
 * @param {string} dir
 * @returns {boolean}
 */
function looksLikeCodexHome(dir) {
  if (['sessions', 'archived_sessions', 'auth.json', 'config.toml'].some((name) => {
    try { return fs.existsSync(path.join(dir, name)); } catch (_) { return false; }
  })) return true;
  try { return fs.readdirSync(dir).some((name) => /^state_\d+\.sqlite2?$/.test(name)); } catch (_) { return false; }
}

/**
 * @param {{ homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform }} options
 * @returns {string[]}
 */
function codexmProfileHomes({ homeDir, env, platform }) {
  const home = homeDir || os.homedir();
  const configure = env.CODEXM_PROFILES_HOME || '';
  /** @type {string[]} */
  const roots = [];
  if (configure.trim()) roots.push(expandHomePath(configure, home));
  if (platform === 'darwin') {
    roots.push(path.join(home, 'Library', 'Application Support', 'codexm', 'profiles'));
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || '';
    roots.push(path.join(path.isAbsolute(local) ? local : path.join(home, 'AppData', 'Local'), 'codexm', 'profiles'));
  } else {
    const xdg = env.XDG_DATA_HOME || '';
    roots.push(path.join(path.isAbsolute(xdg) ? xdg : path.join(home, '.local', 'share'), 'codexm', 'profiles'));
  }
  /** @type {string[]} */
  const homes = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const root of roots) {
    if (!root) continue;
    const resolvedRoot = path.resolve(root);
    if (seen.has(resolvedRoot)) continue;
    seen.add(resolvedRoot);
    homes.push(...childDirectories(resolvedRoot));
  }
  return homes;
}

/**
 * @param {CodexHomeOptions} options
 * @returns {string[]}
 */
function orcaManagedCodexHomes(options) {
  const home = options.homeDir || os.homedir();
  /** @type {Set<string>} */
  const roots = new Set();
  for (const userData of [orcaUserDataDir(options), path.join(home, '.local', 'share', 'orca')]) {
    for (const account of childDirectories(path.join(userData, 'codex-accounts'))) {
      const managedHome = path.join(account, 'home');
      if (isDirectory(managedHome)) roots.add(managedHome);
      else if (looksLikeCodexHome(account)) roots.add(account);
    }
    const runtimeHome = path.join(userData, 'codex-runtime-home', 'home');
    if (isDirectory(runtimeHome)) roots.add(runtimeHome);
  }
  return [...roots];
}

/**
 * @param {CodexHomeOptions} [options]
 * @returns {string[]}
 */
function discoverCodexProfileHomes(options = {}) {
  if (options.useEnvRoot === false || options.useEnvRoots === false) return [];
  const home = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const primary = options.codexHome || codexHomeDir({ homeDir: home, env, platform });
  const seen = new Set([canonicalHomeKey(primary)]);
  /** @type {string[]} */
  const candidates = [];
  try {
    for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
      if (entry.name.startsWith(CODEX_PROFILE_PREFIX) && isCodexProfileDirName(entry.name)) {
        candidates.push(path.join(home, entry.name));
      }
    }
  } catch (_) { /* A missing home has no sibling profiles. */ }
  candidates.sort();
  candidates.push(...codexmProfileHomes({ homeDir: home, env, platform }));
  candidates.push(...orcaManagedCodexHomes({ ...options, homeDir: home, env, platform }));
  for (const key of ['ORCA_CODEX_HOME', 'OCX_CLIENT_CODEX_HOME']) {
    const configured = expandHomePath(env[key], home);
    if (configured) candidates.push(configured);
  }
  /** @type {string[]} */
  const homes = [];
  for (const candidate of candidates) {
    if (!isDirectory(candidate)) continue;
    // TOKSCALE_EXTRA_DIRS is comma-separated with no escaping. Do not report a
    // profile as discoverable when tokscale can never receive its path.
    if (/[,\0\r\n]/.test(candidate)) continue;
    const resolved = path.resolve(candidate);
    const key = canonicalHomeKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    homes.push(resolved);
  }
  return homes;
}

module.exports = {
  CODEX_PROFILE_PREFIX,
  expandHomePath,
  codexHomeDir,
  canonicalHomeKey,
  isCodexProfileDirName,
  discoverCodexProfileHomes
};
