// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readRegularFileNoFollow, writePrivateJsonAtomic } = require('../../credentialStore');
const { abortError } = require('../../probeDeadline');
const { startLinuxStatusLine, startMacStatusLine } = require('./cliPty');

const startNativeStatusLine = process.platform === 'darwin' ? startMacStatusLine
  : process.platform === 'linux' ? startLinuxStatusLine : null;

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

/** @param {unknown} value */
function isQuotaFraction(value) {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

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
    const usable = isQuotaFraction(fraction);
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
    const payload = JSON.parse(readRegularFileNoFollow(file, { maxBytes: 8192 }));
    if (payload?.unsupportedWindows === true) return false;
    snapshot = normalizeFrame(payload);
  } catch (_) {
    return null;
  }
  if (!snapshot) return null;
  const groups = [];
  for (const [id, displayName] of GROUPS) {
    const bucketIds = [`${id}-5h`, `${id}-weekly`];
    const buckets = bucketIds.flatMap(bucketId => {
      const bucket = snapshot.quota[bucketId];
      if (!bucket) return [];
      const resetElapsed = bucket.reset_time && Date.parse(bucket.reset_time) <= now;
      // Replenished and disabled buckets can still carry their previous reset time.
      if (resetElapsed && !bucket.disabled && bucket.remaining_fraction !== 1) return [];
      return [{
        bucketId,
        remainingFraction: bucket.remaining_fraction,
        resetTime: resetElapsed ? null : bucket.reset_time,
        disabled: bucket.disabled
      }];
    });
    if (!buckets.length && bucketIds.some(bucketId => snapshot.quota[bucketId])) return false;
    groups.push({ displayName, buckets });
  }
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
    const hook = [process.execPath, __filename, file].map(shellQuote).join(' ');
    const settings = JSON.stringify({
      title: { enabled: false },
      statusLine: { type: 'command', command: hook, enabled: true }
    });
    const probe = start(command, ['--settings', settings, '--log-file', os.devNull], {
      cwd: directory,
      env: {
        ...deps.env,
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
        if (reading !== null) {
          clearInterval(interval);
          probe.stop();
        }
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
    return (reading ?? readSnapshot(file, now())) || null;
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
      const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      const input = normalizeFrame(payload);
      if (input) {
        // A snapshot that cannot represent a reported percentage bucket must
        // yield to the CLI report rather than publish a partial group set.
        const unsupported = Object.keys(payload.quota).some(id => !BUCKET_IDS.includes(id)
          && (isQuotaFraction(payload.quota[id]?.remaining_fraction) || payload.quota[id]?.disabled === true));
        writePrivateJsonAtomic(file, unsupported ? { unsupportedWindows: true } : input);
      }
    } catch (_) { /* Retry on the next frame. */ }
  }
}

module.exports = { readStatusLineQuota };
