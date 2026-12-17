// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokscaleHomeDir } = require('../../tokscaleConfig');
const { t3HomeDir } = require('../../t3/sessionMetadata');

// Both hosts use the existing auto-discovered Antigravity source group.
const ANTIGRAVITY_ACP_SOURCE_ID = 't3-antigravity-acp';

/** @typedef {{ homeDir?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, useEnvRoot?: boolean }} AcpOptions */

/** @param {AcpOptions} [options] */
function acpHomes(options = {}) {
  const profile = options.homeDir || os.homedir();
  const native = options.useEnvRoot === false ? profile : tokscaleHomeDir(options);
  return native === profile ? [native] : [native, profile];
}

/** @param {AcpOptions} [options] */
function orcaUserDataDirs(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.useEnvRoot === false ? {} : options.env || process.env;
  // Tokscale scans all conventional layouts, including offline home copies.
  const roots = new Set(acpHomes(options).flatMap(home => [
    path.join(home, 'AppData', 'Roaming', 'orca'),
    path.join(home, 'Library', 'Application Support', 'orca'),
    path.join(home, '.config', 'orca')
  ]));
  const base = platform === 'win32' ? env.APPDATA : platform === 'linux' ? env.XDG_CONFIG_HOME : '';
  // Discovery walks the local filesystem even when a different platform
  // selects the environment variable. Keep native drive paths for Windows.
  const mod = platform === 'win32' ? path.win32 : path;
  if (base && mod.isAbsolute(base)) roots.add(path.join(base, 'orca'));
  const override = env.ORCA_USER_DATA_PATH;
  if (override && mod.isAbsolute(override)) roots.add(override);
  return [...roots];
}

// T3-owned ACP layout roots. Only a store under one of these roots proves a
// T3 launch: Orca's agy-sessions stores stay in discovery for titles and
// usage reads, but Orca can copy an existing CLI conversation, so a row there
// identifies no launch surface.
/** @param {AcpOptions} [options] */
function t3AcpRoots(options = {}) {
  const t3Homes = new Set(acpHomes(options).map(homeDir => t3HomeDir({ ...options, homeDir })));
  return [...t3Homes].map(dir => path.join(dir, 'userdata', 'providers', 'antigravity'));
}

/** @param {AcpOptions} options */
function acpLayouts(options) {
  return [
    ...t3AcpRoots(options).map(root => ({ root, suffix: ['antigravity-acp', 'conversations'] })),
    ...orcaUserDataDirs(options).map(dir => ({
      root: path.join(dir, 'agy-sessions'), suffix: ['conversations']
    }))
  ];
}

// Windows tools may still write under USERPROFILE when HOME redirects
// Tokscale. Keep those previously collected profiles without forwarding any
// root the scanner already discovers (including APPDATA and explicit overrides).
/** @param {string[]} dirs @param {AcpOptions} options */
function profileOnlyAcpPaths(dirs, options) {
  if (!dirs.length) return [];
  const homes = acpHomes(options);
  if (homes.length === 1) return [];
  const native = acpLayouts({ ...options, homeDir: homes[0] });
  return dirs.filter(dir => !/[,\r\n]/.test(dir) && !native.some(({ root, suffix }) => {
    const parts = path.win32.relative(root, dir).split(path.win32.sep);
    return parts.length === suffix.length + 1 && parts[0] !== '..'
      && suffix.every((part, i) => parts[i + 1].toLowerCase() === part);
  }));
}

/** @param {AcpOptions} [options] */
function discoverAntigravityAcpPaths(options = {}) {
  const layouts = acpLayouts(options);
  const paths = [];
  const seen = new Set();
  for (const { root, suffix } of layouts) {
    try {
      for (const profile of fs.readdirSync(root).sort()) {
        const dir = path.join(root, profile, ...suffix);
        try {
          if (!fs.statSync(dir).isDirectory()) continue;
          const canonical = fs.realpathSync(dir);
          if (!seen.has(canonical)) paths.push(dir);
          seen.add(canonical);
        } catch (_) {
          // A profile can disappear or become inaccessible during discovery.
        }
      }
    } catch (_) {
      // ACP may never have been used in this application.
    }
  }
  return paths;
}

module.exports = { ANTIGRAVITY_ACP_SOURCE_ID, discoverAntigravityAcpPaths, orcaUserDataDirs, profileOnlyAcpPaths, t3AcpRoots };
