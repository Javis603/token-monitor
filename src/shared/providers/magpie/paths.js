'use strict';

// @ts-check

const os = require('node:os');
const path = require('node:path');
const { tokscaleHomeDir } = require('../../tokscaleConfig');

const MAGPIE_USAGE_CHECK_ID = 'magpie-usage';

/**
 * Resolve Magpie's `usage.jsonl` ledger path, mirroring `token_monitor::magpie`
 * in the tokscale fork (`TOKEN_MONITOR_MAGPIE_USAGE_PATH` -> `$XDG_CONFIG_HOME/magpie/usage.jsonl`
 * when `XDG_CONFIG_HOME` is absolute -> `<home>/.config/magpie/usage.jsonl`).
 *
 * Explicit `--home` scans (`useEnvRoots: false`, such as WSL) ignore host
 * environment overrides.
 */
function resolveMagpieUsagePath(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const useEnvRoots = options.useEnvRoots !== false;
  if (useEnvRoots) {
    const explicit = String(env.TOKEN_MONITOR_MAGPIE_USAGE_PATH || '').trim();
    if (explicit) return path.resolve(explicit);
    const xdg = String(env.XDG_CONFIG_HOME || '').trim();
    if (xdg && path.isAbsolute(xdg)) {
      return path.join(xdg, 'magpie', 'usage.jsonl');
    }
  }
  const requestedHome = options.homeDir || os.homedir();
  const home = useEnvRoots
    ? tokscaleHomeDir({ ...options, homeDir: requestedHome, env, platform })
    : requestedHome;
  return path.join(home, '.config', 'magpie', 'usage.jsonl');
}

module.exports = {
  MAGPIE_USAGE_CHECK_ID,
  resolveMagpieUsagePath
};
