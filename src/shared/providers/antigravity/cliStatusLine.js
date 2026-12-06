// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readRegularFileNoFollow, writePrivateJsonAtomic } = require('../../credentialStore');

const STATUS_LINE_FILE_ENV = 'TOKEN_MONITOR_ANTIGRAVITY_STATUSLINE_FILE';
const MAX_AGE_MS = 10 * 60_000;
const REPEAT_WRITE_MS = 60_000;
const GROUPS = [
  ['gemini', 'Gemini'],
  ['3p', 'Claude/GPT'],
  ['gemini-argon-wtu', 'Gemini 4 Argon']
];
const BUCKET_IDS = GROUPS.flatMap(([id]) => [`${id}-5h`, `${id}-weekly`]);

/** @typedef {{ remaining_fraction: number | null, reset_time: string | null, disabled: boolean }} Bucket */
/** @typedef {{ product: 'antigravity', email: string, plan_tier: string, quota: Record<string, Bucket> }} Frame */
/** @typedef {Frame & { observedAt: number }} Snapshot */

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

/** @param {string} file @returns {Snapshot | null} */
function readSnapshot(file) {
  try {
    const input = JSON.parse(readRegularFileNoFollow(file, { maxBytes: 8192 }));
    const frame = normalizeFrame(input);
    return frame && Number.isSafeInteger(input.observedAt) ? { ...frame, observedAt: input.observedAt } : null;
  } catch (_) {
    return null;
  }
}

/** @param {string} file @param {unknown} input @param {number} [now] */
function writeStatusLineSnapshot(file, input, now = Date.now()) {
  if (!path.isAbsolute(file)) return;
  const frame = normalizeFrame(input);
  if (!frame) return;
  const previous = readSnapshot(file);
  if (previous && previous.observedAt <= now && now - previous.observedAt < REPEAT_WRITE_MS
    && JSON.stringify(previous) === JSON.stringify({ ...frame, observedAt: previous.observedAt })) return;
  writePrivateJsonAtomic(file, { ...frame, observedAt: now });
}

/** @param {NodeJS.ProcessEnv} env @param {number} now */
function readStatusLineQuota(env, now) {
  const file = env[STATUS_LINE_FILE_ENV];
  if (!file || !path.isAbsolute(file)) return null;
  const snapshot = readSnapshot(file);
  if (!snapshot || snapshot.observedAt > now || now - snapshot.observedAt >= MAX_AGE_MS) return null;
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
    observedAt: snapshot.observedAt,
    accountEmail: snapshot.email,
    accountPlan: snapshot.plan_tier,
    windows
  };
}

if (require.main === module) {
  const file = process.argv[2];
  if (file && path.isAbsolute(file)) {
    // Leave the built-in status line in place, even if a frame cannot be saved.
    try {
      writeStatusLineSnapshot(file, JSON.parse(fs.readFileSync(0, 'utf8')));
    } catch (_) { /* Retry on the next frame. */ }
  }
}

module.exports = { readStatusLineQuota, writeStatusLineSnapshot };
