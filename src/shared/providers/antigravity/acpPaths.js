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
function orcaUserDataDir(options = {}) {
  const home = options.homeDir || os.homedir();
  const platform = options.platform || process.platform;
  const env = options.useEnvRoot === false ? {} : options.env || process.env;
  const override = env.ORCA_USER_DATA_PATH || '';
  if (path.isAbsolute(override)) return override;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'orca');
  if (platform === 'win32') {
    const appData = env.APPDATA || '';
    const roaming = path.isAbsolute(appData) ? appData : path.join(home, 'AppData', 'Roaming');
    return path.join(roaming, 'orca');
  }
  const xdg = env.XDG_CONFIG_HOME || '';
  const config = path.isAbsolute(xdg) ? xdg : path.join(home, '.config');
  return path.join(config, 'orca');
}

/** @param {AcpOptions} [options] */
function discoverAntigravityAcpPaths(options = {}) {
  const layouts = [
    { root: path.join(t3HomeDir(options), 'userdata', 'providers', 'antigravity'), suffix: ['antigravity-acp', 'conversations'] },
    { root: path.join(orcaUserDataDir(options), 'agy-sessions'), suffix: ['conversations'], requiresExtraDirs: true }
  ];
  const paths = [];
  const seen = new Set();
  for (const { root, suffix, requiresExtraDirs } of layouts) {
    try {
      for (const profile of fs.readdirSync(root).sort()) {
        const dir = path.join(root, profile, ...suffix);
        // Orca relies on Tokscale's comma-separated extra-dir transport.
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

module.exports = { ANTIGRAVITY_ACP_SOURCE_ID, discoverAntigravityAcpPaths, orcaUserDataDir };
