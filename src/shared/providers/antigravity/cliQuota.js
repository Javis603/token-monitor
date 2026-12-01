// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { abortError } = require('../../probeDeadline');
const { _quotaSummaryWindows } = require('./probe');

const PROBE_SECONDS = 8;

/** @typedef {{ env?: NodeJS.ProcessEnv, signal?: AbortSignal, execFile?: typeof execFile, platform?: NodeJS.Platform }} CliDeps */

function parseStatusLine(/** @type {string} */ stdout) {
  const report = JSON.parse(stdout);
  if (!report?.quota || typeof report.quota !== 'object' || Array.isArray(report.quota)) return null;
  const groups = new Map();
  for (const [id, value] of Object.entries(report.quota)) {
    const bucket = /** @type {any} */ (value);
    const match = /^(.+)-(5h|5-hour|session|weekly)$/.exec(id.toLowerCase().replaceAll('_', '-'));
    if (!match) continue;
    const group = match[1];
    const displayName = group === '3p' ? 'Claude/GPT' : group.replaceAll('-', ' ');
    const buckets = groups.get(displayName) || [];
    buckets.push({
      bucketId: id,
      remainingFraction: bucket?.remaining_fraction,
      resetTime: typeof bucket?.reset_time === 'string' ? bucket.reset_time : null,
      disabled: bucket?.disabled
    });
    groups.set(displayName, buckets);
  }
  const windows = _quotaSummaryWindows({
    groups: [...groups].map(([displayName, buckets]) => ({ displayName, buckets }))
  });
  if (!windows.some(window => window.showMeter)) return null;
  return {
    sourceDetail: 'cli',
    accountEmail: typeof report.email === 'string' && /^[^@\s]+@[^@\s]+$/.test(report.email.trim()) ? report.email.trim() : '',
    accountPlan: typeof report.plan_tier === 'string' ? report.plan_tier.trim() : '',
    windows
  };
}

/** @param {NodeJS.ProcessEnv} env */
function findAgy(env) {
  const dirs = (env.PATH || '').split(path.delimiter);
  if (env.HOME) dirs.push(path.join(env.HOME, '.local', 'bin'));
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  return dirs.filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'agy'))
    .find(file => fs.existsSync(file));
}

/** @param {string} python @param {string} command @param {string} script @param {CliDeps} deps */
function runStatusLine(python, command, script, deps) {
  if (deps.signal?.aborted) return Promise.reject(abortError(deps.signal));
  return new Promise((resolve, reject) => {
    const child = (deps.execFile || execFile)(python, ['-I', '-c', script, command, String(PROBE_SECONDS)], {
      cwd: os.tmpdir(),
      env: { ...deps.env, TERM: 'xterm-256color', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      encoding: 'utf8',
      timeout: (PROBE_SECONDS + 2) * 1000,
      killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024
    }, (error, stdout) => {
      deps.signal?.removeEventListener('abort', onAbort);
      if (deps.signal?.aborted) reject(abortError(deps.signal));
      else if (error) reject(error);
      else resolve(stdout);
    });
    // The bridge treats stdin closure as cancellation and reaps its PTY.
    const onAbort = () => child.stdin?.end();
    child.stdin?.on('error', () => {});
    deps.signal?.addEventListener('abort', onAbort, { once: true });
    if (deps.signal?.aborted) onAbort();
  });
}

/** @param {CliDeps} [deps] */
async function readAntigravityCliQuota(deps = {}) {
  if (!['darwin', 'linux'].includes(deps.platform || process.platform)) return null;
  const env = deps.env || process.env;
  const command = findAgy(env);
  if (!command) return null;
  // Read through Node so the bridge also works from Electron's asar package.
  const script = fs.readFileSync(path.join(__dirname, 'cliQuotaPty.py'), 'utf8');
  for (const python of ['python3', 'python']) {
    let stdout;
    try {
      stdout = await runStatusLine(python, command, script, { ...deps, env });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') continue;
      throw error;
    }
    const reading = stdout.trim() && parseStatusLine(stdout);
    if (!reading) throw new Error('Antigravity CLI returned no usable status line quota');
    return reading;
  }
  return null;
}

module.exports = { readAntigravityCliQuota };
