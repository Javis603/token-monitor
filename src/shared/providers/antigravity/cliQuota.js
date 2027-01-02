// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { abortError } = require('../../probeDeadline');
const { _quotaSummaryWindows } = require('./probe');

/** @typedef {{version?: Promise<string>, help?: Promise<string>, signal?: AbortSignal}} CliCapabilities */
/** @typedef {{ capabilities?: CliCapabilities, env?: NodeJS.ProcessEnv, signal?: AbortSignal, now?: () => number, providerRuntimeState?: Map<string, unknown>, liveLoginKey?: string, execFile?: typeof execFile, resolveLimitsCliEnv?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<NodeJS.ProcessEnv> }} CliDeps */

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
    }, (error, stdout, stderr) => {
      deps.signal?.removeEventListener('abort', onAbort);
      if (deps.signal?.aborted) reject(abortError(deps.signal));
      else if (error) reject(error);
      else resolve(args[0] === 'help' ? stdout + (stderr || '') : stdout);
    });
    const onAbort = () => child.kill('SIGKILL');
    deps.signal?.addEventListener('abort', onAbort, { once: true });
    if (deps.signal?.aborted) onAbort();
    child.stdin?.end();
  });
}

/**
 * Strip the agent-session credential-store override at the inherited-process
 * boundary on macOS so explicit per-call `deps.env` overrides stay intact.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {NodeJS.ProcessEnv}
 */
function inheritedCliEnv(env = process.env, platform = process.platform) {
  if (platform !== 'darwin' || !env.ANTIGRAVITY_AGENT?.trim()
    || !Object.prototype.hasOwnProperty.call(env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')) {
    return env;
  }
  const next = { ...env };
  delete next.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
  return next;
}

/** @param {CliDeps & { platform?: NodeJS.Platform }} [deps] @param {string} [expectedEmail] */
async function readAntigravityCliQuota(deps = {}, expectedEmail) {
  const env = deps.env || inheritedCliEnv(process.env);
  const command = findAgy(env);
  if (!command) return null;
  const childEnv = deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(env, deps.signal) : env;
  const cliDeps = { ...deps, env: childEnv };
  // Share only executable metadata within a refresh. The lifetime of these
  // commands belongs to the batch, not the first account that needs them.
  const capabilities = deps.capabilities ?? { signal: deps.signal };
  const version = await (capabilities.version ??= runAgy(command, ['--version'], 3000, { ...cliDeps, signal: capabilities.signal }));
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  const [major, minor, patch] = match.slice(1).map(Number);
  // Older versions can interpret /usage as a model prompt.
  if (major < 1 || (major === 1 && (minor < 1 || (minor === 1 && patch < 11)))) return null;
  const supportsUsageSubcommand = major > 1 || minor > 5 || (minor === 5 && patch >= 22);
  // agy creates the log file's parent directory. On Windows, Node's os.devNull
  // (\\.\nul) makes that mkdir fail, while NUL has "." as its parent.
  const logFile = (deps.platform || process.platform) === 'win32' ? 'NUL' : '/dev/null';
  const usageArgs = supportsUsageSubcommand
    ? ['--log-file', logFile, 'usage', '--json']
    : ['-p', '/usage', '--output-format', 'json', '--log-file', logFile];
  // Saved profiles require file-store isolation and the dedicated usage
  // command. Serialize status and usage so token renewals cannot race.
  if (expectedEmail) {
    if (!supportsUsageSubcommand || await readLoginEmail(command, cliDeps) !== expectedEmail) return null;
    const reading = parseCliUsage(await runAgy(command, usageArgs, 20_000, cliDeps));
    // The isolated caller re-reads the actual credential after usage.
    return reading && { ...reading, accountEmail: expectedEmail };
  }
  // The usage report has no identity. Ask the same CLI once alongside it.
  // An older or signed-out CLI can still supply device-scoped quota.
  const cancel = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, cancel.signal]) : cancel.signal;
  const usage = runAgy(command, usageArgs, 20_000, cliDeps);
  const status = readLoginEmail(command, { ...cliDeps, signal }).catch(() => null);
  const [stdout, accountEmail] = await Promise.all([usage, status]).finally(() => {
    // On usage failure wait for the status process to exit before allowing
    // a new sign-in to replace the live credential.
    cancel.abort();
    return status;
  });
  deps.signal?.throwIfAborted();
  const reading = parseCliUsage(stdout);
  if (!reading) throw new Error('Antigravity CLI returned no usable quota');
  return accountEmail ? { ...reading, accountEmail } : reading;
}

const LIVE_BACKOFF_STATE_KEY = 'antigravity.cli-live-backoff';
const LIVE_BACKOFF_FAILURES = 2;
const LIVE_BACKOFF_MS = 10 * 60_000;

/**
 * Reads the login `agy` is using. Every launch can start work of the CLI's own,
 * such as plugin downloads, so a login that keeps failing is asked less often.
 * While waiting, this repeats the last outcome, so callers see the same status.
 * Saved profiles call readAntigravityCliQuota directly and never wait.
 * @param {CliDeps} [deps]
 * @returns {ReturnType<typeof readAntigravityCliQuota>}
 */
async function readLiveCliQuota(deps = {}) {
  if (deps.signal?.aborted) throw abortError(deps.signal);
  const state = deps.providerRuntimeState;
  if (!(state instanceof Map)) return readAntigravityCliQuota(deps);
  // Looking for the executable launches nothing. Notice a new install at once.
  if (!findAgy(deps.env || process.env)) {
    state.delete(LIVE_BACKOFF_STATE_KEY);
    return null;
  }
  const now = deps.now || Date.now;
  const loginKey = typeof deps.liveLoginKey === 'string' && deps.liveLoginKey ? deps.liveLoginKey : '';
  const stored = /** @type {{failures: number, retryAt: number, error: unknown, loginKey?: string} | undefined} */ (state.get(LIVE_BACKOFF_STATE_KEY));
  const changed = Boolean(stored && loginKey && (stored.loginKey || '') !== loginKey);
  const backoff = changed ? undefined : stored;
  if (changed) state.delete(LIVE_BACKOFF_STATE_KEY);
  if (backoff && now() < backoff.retryAt) {
    if (backoff.error) throw backoff.error;
    return null;
  }
  let error = null;
  try {
    const reading = await readAntigravityCliQuota(deps);
    if (reading) {
      state.delete(LIVE_BACKOFF_STATE_KEY);
      return reading;
    }
  } catch (cause) {
    // A superseded refresh or an account change says nothing about the login.
    if (deps.signal?.aborted) throw cause;
    error = cause;
  }
  const failures = (backoff?.failures ?? 0) + 1;
  state.set(LIVE_BACKOFF_STATE_KEY, {
    failures, error, loginKey: loginKey || backoff?.loginKey || '', retryAt: failures >= LIVE_BACKOFF_FAILURES ? now() + LIVE_BACKOFF_MS : 0
  });
  if (error) throw error;
  return null;
}

/** @param {Map<string, unknown>} providerRuntimeState @returns {boolean} Whether the live CLI was failing. */
function endLiveCliBackoff(providerRuntimeState) {
  return providerRuntimeState.delete(LIVE_BACKOFF_STATE_KEY);
}

/** @param {CliDeps} [deps] */
async function readAntigravityCliEmail(deps = {}) {
  const env = deps.env || inheritedCliEnv(process.env);
  const command = findAgy(env);
  if (!command) return null;
  const cliDeps = { ...deps, env: deps.resolveLimitsCliEnv ? await deps.resolveLimitsCliEnv(env, deps.signal) : env };
  return readLoginEmail(command, cliDeps);
}

/** @param {string} command @param {CliDeps} cliDeps */
async function readLoginEmail(command, cliDeps) {
  // Never start interactive login on builds without the status flag.
  const capabilities = cliDeps.capabilities ?? { signal: cliDeps.signal };
  const help = await (capabilities.help ??= runAgy(command, ['help', 'login'], 3000, { ...cliDeps, signal: capabilities.signal }));
  if (!/^\s*--status\b/m.test(help)) return null;
  const status = await runAgy(command, ['login', '--status'], 12000, cliDeps);
  const match = /^Signed in as ([^@\s]+@[^@\s]+) \(Google OAuth\)\.?$/i.exec(status.trim());
  return match && match[1].length <= 254 ? match[1].toLowerCase() : null;
}

module.exports = { endLiveCliBackoff, findAgy, inheritedCliEnv, readAntigravityCliQuota, readAntigravityCliEmail, readLiveCliQuota };
