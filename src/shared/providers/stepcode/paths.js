// @ts-check
'use strict';

// Step Code (StepFun's coding agent) stores one JSONL transcript per session
// under `<agentDir>/sessions/<encoded-project>/<timestamp>_<sessionId>.jsonl`.
// The directory resolution mirrors the CLI's own `resolveStepSessionDir`:
// `STEP_CODING_AGENT_SESSION_DIR` wins, then `STEP_CODING_AGENT_DIR`, then
// `<home>/<STEPCODE_CONFIG_DIR || .stepcode>/agent`.
//
// Keep this module free of Node built-ins so it can be vendored into the Worker
// shared closure.

const STEPCODE_CLIENT = 'stepcode';
const STEPCODE_SOURCE_CHECK_ID = 'stepcode-sessions';

/** @param {unknown} value */
function nonEmpty(value) {
  return String(value ?? '').trim();
}

/**
 * @param {string} platform
 * @param {...unknown} parts
 */
function joinPath(platform, ...parts) {
  let current = '';
  for (const part of parts) {
    const next = nonEmpty(part);
    if (!next) continue;
    if (!current) {
      current = next;
      continue;
    }
    // A POSIX home (for example a WSL `--home /home/me` scan on Windows) keeps
    // forward slashes even when the host platform is win32.
    const separator = current.startsWith('/') || platform !== 'win32' ? '/' : '\\';
    current = `${current.replace(/[\\/]+$/, '')}${separator}${next.replace(/^[\\/]+/, '')}`;
  }
  return current;
}

/**
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, platform?: string }} [options]
 */
function resolveStepCodeAgentDir(options = {}) {
  const env = options.env || {};
  const platform = options.platform || '';
  const configured = nonEmpty(env.STEP_CODING_AGENT_DIR);
  if (configured) return configured;
  const home = nonEmpty(options.homeDir) || (platform === 'win32' ? nonEmpty(env.USERPROFILE) || nonEmpty(env.HOME) : nonEmpty(env.HOME));
  return joinPath(platform, home, nonEmpty(env.STEPCODE_CONFIG_DIR) || '.stepcode', 'agent');
}

/**
 * @param {{ homeDir?: string, env?: Record<string, string | undefined>, platform?: string }} [options]
 */
function resolveStepCodeSessionsDir(options = {}) {
  const env = options.env || {};
  const configured = nonEmpty(env.STEP_CODING_AGENT_SESSION_DIR);
  if (configured) return configured;
  return joinPath(options.platform || '', resolveStepCodeAgentDir(options), 'sessions');
}

module.exports = {
  STEPCODE_CLIENT,
  STEPCODE_SOURCE_CHECK_ID,
  resolveStepCodeAgentDir,
  resolveStepCodeSessionsDir
};
