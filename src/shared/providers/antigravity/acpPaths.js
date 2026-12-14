// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { t3HomeDir } = require('../../t3/sessionMetadata');

// Both hosts use the existing auto-discovered Antigravity source group.
const ANTIGRAVITY_ACP_SOURCE_ID = 't3-antigravity-acp';

/** @typedef {{ homeDir?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, useEnvRoot?: boolean }} AcpOptions */

/** @param {AcpOptions} [options] */
function orcaUserDataDirs(options = {}) {
  const home = options.homeDir || os.homedir();
  const platform = options.platform || process.platform;
  const env = options.useEnvRoot === false ? {} : options.env || process.env;
  // Tokscale scans all conventional layouts, including offline home copies.
  const roots = new Set([
    path.join(home, 'AppData', 'Roaming', 'orca'),
    path.join(home, 'Library', 'Application Support', 'orca'),
    path.join(home, '.config', 'orca')
  ]);
  const base = platform === 'win32' ? env.APPDATA : platform === 'linux' ? env.XDG_CONFIG_HOME : '';
  if (base && path.isAbsolute(base)) roots.add(path.join(base, 'orca'));
  const dirs = [...roots].map(dir => ({ dir, requiresExtraDirs: false }));
  const override = env.ORCA_USER_DATA_PATH;
  if (override && path.isAbsolute(override) && !roots.has(override) && !/[,\r\n]/.test(override)) {
    dirs.push({ dir: override, requiresExtraDirs: true });
  }
  return dirs;
}

/** @param {AcpOptions} [options] */
function discoverAntigravityAcpPaths(options = {}) {
  const layouts = [
    { root: path.join(t3HomeDir(options), 'userdata', 'providers', 'antigravity'), suffix: ['antigravity-acp', 'conversations'], requiresExtraDirs: false },
    ...orcaUserDataDirs(options).map(({ dir, requiresExtraDirs }) => ({
      root: path.join(dir, 'agy-sessions'), suffix: ['conversations'], requiresExtraDirs
    }))
  ];
  const paths = [];
  const seen = new Set();
  for (const { root, suffix, requiresExtraDirs } of layouts) {
    try {
      for (const profile of fs.readdirSync(root).sort()) {
        const dir = path.join(root, profile, ...suffix);
        // Only a custom Orca root relies on Tokscale's comma-separated extra-dir transport.
        if (requiresExtraDirs && /[,\r\n]/.test(dir)) continue;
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

module.exports = { ANTIGRAVITY_ACP_SOURCE_ID, discoverAntigravityAcpPaths, orcaUserDataDirs };
