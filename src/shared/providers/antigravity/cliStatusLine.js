// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readRegularFileNoFollow, writePrivateJsonAtomic } = require('../../credentialStore');
const { abortError } = require('../../probeDeadline');
const { startLinuxStatusLine, startMacStatusLine } = require('./cliPty');
const { startWindowsStatusLine } = require('./cliWindowsPty');

const startNativeStatusLine = process.platform === 'darwin' ? startMacStatusLine
  : process.platform === 'linux' ? startLinuxStatusLine
    : process.platform === 'win32' ? startWindowsStatusLine : null;

const STATUS_LINE_TIMEOUT_MS = 6_000;
const GROUPS = [
  ['gemini', 'Gemini'],
  ['3p', 'Claude/GPT'],
  ['gemini-argon-wtu', 'Gemini 4 Argon']
];
const BUCKET_IDS = GROUPS.flatMap(([id]) => [`${id}-5h`, `${id}-weekly`]);

/** @typedef {{ remaining_fraction: number | null, reset_time: string | null, disabled: boolean }} Bucket */
/** @typedef {{ product: 'antigravity', email: string, plan_tier: string, quota: Record<string, Bucket> }} Frame */
/** @typedef {{ env: NodeJS.ProcessEnv, now?: () => number, signal?: AbortSignal, startAntigravityStatusLine?: typeof startMacStatusLine }} StatusLineDeps */

/** @param {unknown} payload @returns {Frame | null} */
function normalizeFrame(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const input = /** @type {Record<string, any>} */ (payload);
  if (input.product !== 'antigravity' || typeof input.email !== 'string') return null;
  const email = input.email.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

  /** @type {Record<string, Bucket>} */
  const quota = {};
  for (const id of BUCKET_IDS) {
    const bucket = input.quota?.[id];
    const disabled = bucket?.disabled === true;
    const fraction = bucket?.remaining_fraction;
    const usable = typeof fraction === 'number' && fraction >= 0 && fraction <= 1;
    if (!usable && !disabled) continue;
    const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
    quota[id] = {
      remaining_fraction: usable && !disabled ? fraction : null,
      reset_time: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      disabled
    };
  }
  if (!Object.values(quota).some(bucket => bucket.remaining_fraction !== null)) return null;
  const plan = typeof input.plan_tier === 'string' ? input.plan_tier.trim() : '';
  const plan_tier = /^[\p{L}\p{M}\p{N} ._+-]{1,64}$/u.test(plan) ? plan : '';
  return { product: 'antigravity', email, plan_tier, quota };
}

/** @param {string} file @param {number} now */
function readSnapshot(file, now) {
  let snapshot;
  try {
    snapshot = normalizeFrame(JSON.parse(readRegularFileNoFollow(file, { maxBytes: 8192 })));
  } catch (_) {
    return null;
  }
  if (!snapshot) return null;
  const groups = GROUPS.map(([id, displayName]) => ({
    displayName,
    buckets: [`${id}-5h`, `${id}-weekly`].flatMap(bucketId => {
      const bucket = snapshot.quota[bucketId];
      if (!bucket || (bucket.reset_time && Date.parse(bucket.reset_time) <= now)) return [];
      return [{
        bucketId,
        remainingFraction: bucket.remaining_fraction,
        resetTime: bucket.reset_time,
        disabled: bucket.disabled
      }];
    })
  }));
  const { _quotaSummaryWindows } = require('./probe');
  const windows = _quotaSummaryWindows({ groups });
  if (!windows.some(window => window.showMeter)) return null;
  return {
    sourceDetail: 'cli',
    observedAt: now,
    accountEmail: snapshot.email,
    accountPlan: snapshot.plan_tier,
    windows
  };
}

/** @param {string} arg */
function shellQuote(arg) {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

/** @param {string} command @param {StatusLineDeps} deps */
async function readStatusLineQuota(command, deps) {
  const start = deps.startAntigravityStatusLine || startNativeStatusLine;
  if (!start) return null;
  if (deps.signal?.aborted) throw abortError(deps.signal);
  let directory;
  try {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-quota-'));
    const file = path.join(directory, 'quota.json');
    const hookArgs = [process.execPath, __filename, file];
    // cmd expands the quoted command once; embedded percent signs in a path
    // remain literal because they come from the variable's value.
    const windows = process.platform === 'win32';
    const windowsHook = windows ? { TOKEN_MONITOR_AGY_HOOK: hookArgs.map(arg => `"${arg}"`).join(' ') } : {};
    const hook = windows ? '%TOKEN_MONITOR_AGY_HOOK%' : hookArgs.map(shellQuote).join(' ');
    const settings = JSON.stringify({ statusLine: { type: 'command', command: hook, enabled: true } });
    const probe = start(command, ['--settings', settings, '--log-file', os.devNull], {
      cwd: directory,
      env: {
        ...deps.env,
        ...windowsHook,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        TERM: 'xterm-256color',
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
      }
    });
    if (!probe) return null;

    const now = deps.now || Date.now;
    /** @type {ReturnType<typeof readSnapshot>} */
    let reading = null;
    await new Promise(resolve => {
      const interval = setInterval(() => {
        reading = readSnapshot(file, now());
        if (reading) probe.stop();
      }, 75);
      const timeout = setTimeout(probe.stop, STATUS_LINE_TIMEOUT_MS);
      probe.child.once('error', probe.stop);
      probe.child.once('close', () => {
        clearInterval(interval);
        clearTimeout(timeout);
        deps.signal?.removeEventListener('abort', probe.stop);
        // The helper can publish just before the CLI exits independently.
        resolve(null);
      });
      deps.signal?.addEventListener('abort', probe.stop, { once: true });
      if (deps.signal?.aborted) probe.stop();
    });
    if (deps.signal?.aborted) throw abortError(deps.signal);
    return reading || readSnapshot(file, now());
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    return null;
  } finally {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const file = process.argv[2];
  if (file && path.isAbsolute(file)) {
    // Retry with the next frame if the CLI has no quota yet.
    try {
      const input = normalizeFrame(JSON.parse(fs.readFileSync(0, 'utf8')));
      if (input) writePrivateJsonAtomic(file, input);
    } catch (_) { /* Retry on the next frame. */ }
  }
}

module.exports = { readStatusLineQuota };
