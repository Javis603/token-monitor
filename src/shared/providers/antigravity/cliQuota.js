// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { abortError } = require('../../probeDeadline');
const { _quotaSummaryWindows } = require('./probe');
const { readStatusLineQuota } = require('./cliStatusLine');

/** @typedef {Partial<Parameters<typeof readStatusLineQuota>[1]> & { execFile?: typeof execFile, resolveLimitsCliEnv?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<NodeJS.ProcessEnv> }} CliDeps */

function parseCliUsage(/** @type {string} */ stdout) {
  const report = JSON.parse(stdout);
  const groups = report?.command?.data?.groups;
  if (report?.status !== 'SUCCESS' || report.num_turns !== 0 || report.conversation_id || !Array.isArray(groups)) return null;
  const windows = _quotaSummaryWindows({
    groups: groups.map(group => ({
      displayName: group?.name,
      buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map((/** @type {any} */ bucket) => ({
        bucketId: bucket?.id,
        window: bucket?.window,
        remainingFraction: bucket?.remaining_fraction,
        resetTime: Date.parse(bucket?.reset_time) > 0 ? bucket.reset_time : null,
        description: bucket?.description,
        disabled: bucket?.disabled
      }))
    }))
  });
  return windows.some(window => window.showMeter) ? { sourceDetail: 'cli', windows } : null;
}

/** @param {NodeJS.ProcessEnv} env */
function findAgy(env) {
  const dirs = (env.PATH || env.Path || '').split(path.delimiter);
  const home = env.HOME || env.USERPROFILE;
  if (home) dirs.push(path.join(home, '.local', 'bin'));
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  return dirs.filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name))
    .find(file => fs.existsSync(file));
}

/** @param {string} command @param {string[]} args @param {number} timeout @param {CliDeps} deps */
function runAgy(command, args, timeout, deps) {
  if (deps.signal?.aborted) return Promise.reject(abortError(deps.signal));
  return new Promise((resolve, reject) => {
    const child = (deps.execFile || execFile)(command, args, {
      cwd: os.tmpdir(),
      env: { ...deps.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024,
      windowsHide: true
    }, (error, stdout) => {
      deps.signal?.removeEventListener('abort', onAbort);
      if (deps.signal?.aborted) reject(abortError(deps.signal));
      else if (error) reject(error);
      else resolve(stdout);
    });
    const onAbort = () => child.kill('SIGKILL');
    deps.signal?.addEventListener('abort', onAbort, { once: true });
    if (deps.signal?.aborted) onAbort();
    child.stdin?.end();
  });
}

/** @param {CliDeps} [deps] */
async function readAntigravityCliQuota(deps = {}) {
  const env = deps.env || process.env;
  const command = findAgy(env);
  if (!command) return null;
  const childEnv = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(env, deps.signal) : env;
  const cliDeps = { ...deps, env: childEnv };
  const version = await runAgy(command, ['--version'], 3000, cliDeps);
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  const [major, minor, patch] = match.slice(1).map(Number);
  // Older versions can interpret /usage as a model prompt.
  if (major < 1 || (major === 1 && (minor < 1 || (minor === 1 && patch < 11)))) return null;
  const modern = major > 1 || minor > 5 || (minor === 5 && patch >= 22);
  if (modern) {
    const snapshot = await readStatusLineQuota(command, cliDeps);
    if (snapshot) return snapshot;
  }
  const usageArgs = modern ? ['usage', '--json'] : ['-p', '/usage', '--output-format', 'json', '--log-file', os.devNull];
  const stdout = await runAgy(command, usageArgs, 20_000, cliDeps);
  const reading = parseCliUsage(stdout);
  if (!reading) throw new Error('Antigravity CLI returned no usable quota');
  return reading;
}

module.exports = { readAntigravityCliQuota };
