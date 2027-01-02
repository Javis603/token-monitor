// @ts-check
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { antigravityCliDataDir } = require('../../clientSources');
const { resolveSqlite } = require('../../sqliteReadOnly');
const { databaseStamp, readSummaries } = require('./sessionMetadata');
const { readT3Activity } = require('../../t3/sessionActivity');
const { nativeAccountingId } = require('../../t3/sessionIdentity');
const { activityEntries, applyActivityPatch, projectNativeActivitySessions, rememberProjection } = require('../../sessionActivityProjection');
const { liveActivityExpiryAt } = require('../../sessionLive');

const CLIENT = 'antigravity';
const RENEW_INTERVAL_MS = 10_000;

/**
 * @typedef {{ homeDir?: string, env?: NodeJS.ProcessEnv, platform?: string, now?: number,
 *   sqlite?: unknown, readOpenFiles?: () => Promise<string> }} CliActivityOptions
 */

/** @type {{ stamp: string, at: number, openFiles: Promise<string> } | null} */
let lastLook = null;

/** @returns {Promise<string>} */
function readCliOpenFiles() {
  return new Promise((resolve) => {
    // -b avoids kernel calls that can block on an unreachable mount.
    execFile('lsof', ['-b', '-nP', '-w', '-c', 'agy', '-Fin'], {
      timeout: 2000, windowsHide: true, env: { ...process.env, LC_ALL: 'C' }
    }, (_error, stdout) => resolve(String(stdout || '')));
  });
}

/** @param {Record<string, unknown>} row */
function cliState(row) {
  if (row.has_waiting_steps === 1) return 'waiting';
  // An idle conversation is still busy while a background command runs, and
  // continues by itself when the command ends.
  if (row.status === 'CASCADE_RUN_STATUS_RUNNING' || row.not_fully_idle === 1) return 'running';
  return row.status === 'CASCADE_RUN_STATUS_IDLE' && row.not_fully_idle === 0 ? 'idle' : null;
}

// The CLI locks presence/<conversation>.lock while a conversation is open. The
// file outlives it and a crash leaves RUNNING in the catalog, so only an open
// file proves a live owner. Never test the lock itself: the CLI could then
// report the conversation as already open.
/** @param {CliActivityOptions} options */
async function readCliActivity(options) {
  /** @type {Map<string, { state: string, observedAt: string }>} */
  const readings = new Map();
  const root = path.dirname(antigravityCliDataDir(options));
  if ((options.platform || process.platform) === 'win32' || !fs.existsSync(path.join(root, 'presence'))) return readings;
  const catalogPath = path.join(root, 'conversation_summaries.db');
  const stamp = `${catalogPath}|${databaseStamp(catalogPath)}`;
  const now = options.now ?? Date.now();
  // Every client's file events refresh activity, and lsof takes about 30 ms on
  // macOS. A prompt writes to the catalog, so while that is unchanged the list
  // only has to be recent enough to notice a closed conversation.
  if (lastLook?.stamp !== stamp || Math.abs(now - lastLook.at) >= RENEW_INTERVAL_MS) {
    lastLook = { stamp, at: now, openFiles: (options.readOpenFiles || readCliOpenFiles)() };
  }
  const openFiles = await lastLook.openFiles;
  // A copy of the CLI data has the same conversation ids, so count only the lock
  // files of this folder. Compare inodes: lsof escapes non-ASCII letters in paths.
  // With an NFS mount on Linux, `lsof -b` has no inodes and the id has to do.
  const ids = new Set();
  for (const [, inode, id] of openFiles.matchAll(/^(?:i(\d+)\n)?n.*\/presence\/([\w-]+)\.lock$/gm)) {
    try {
      if (!inode || fs.statSync(path.join(root, 'presence', `${id}.lock`)).ino === Number(inode)) ids.add(id);
    } catch (_) { /* Missing and unreadable files prove nothing. */ }
  }
  if (!ids.size) return readings;
  const catalog = readSummaries(catalogPath, resolveSqlite(options), ids);
  const observedAt = new Date(now).toISOString();
  for (const [id, row] of catalog?.summaries || []) {
    const state = cliState(row);
    if (state) readings.set(id, { state, observedAt });
  }
  return readings;
}

/**
 * @param {Parameters<typeof activityEntries>[0]} summary
 * @param {Parameters<typeof readT3Activity>[0] & CliActivityOptions} options
 */
async function readActivity(summary, options) {
  const readings = await readCliActivity(options);
  for (const [id, reading] of await readT3Activity(options, CLIENT)) {
    // Keep T3's permission and input prompts outside its running/idle scope.
    if (reading.state !== 'waiting') readings.set(id, reading);
  }
  const sessions = [];
  for (const [sessionId, liveActivity] of readings) {
    if (liveActivity.state === 'idle' || nativeAccountingId(CLIENT, sessionId) !== sessionId) continue;
    const key = `${CLIENT}:${sessionId}`;
    sessions.push([key, {
      client: CLIENT, sessionId, native: true,
      totalTokens: 0, costUsd: 0, models: {}, tokenDataUnavailable: true,
      lastUsedAt: summary.nativeSessions?.today?.[key]?.lastUsedAt || liveActivity.observedAt,
      liveActivity
    }]);
  }
  return { readings, sessions: Object.fromEntries(sessions) };
}

/**
 * @param {Parameters<typeof activityEntries>[0]} summary
 * @param {Awaited<ReturnType<typeof readActivity>>} activity
 * @param {number} now
 */
function projectActivity(summary, { readings, sessions }, now = Date.now()) {
  const observations = new Map();
  for (const { session } of activityEntries(summary, CLIENT, readings.keys())) {
    const { sessionId, liveActivity: previous } = session;
    if (observations.has(sessionId)) continue;
    const reading = readings.get(sessionId);
    // In the absence of live evidence, restore the ordinary turn state.
    const hasLiveReading = reading && liveActivityExpiryAt({ ...session, liveActivity: reading }, now);
    let liveActivity = hasLiveReading
      ? reading
      : { state: 'unknown', observedAt: new Date(now).toISOString() };
    // T3 only returns recent completions. A recovered completion can replace
    // the clearance once without advancing its clock on subsequent reads.
    if (liveActivity.state === 'idle' && previous?.state === 'unknown') {
      const clearedAt = Date.parse(previous.observedAt);
      if (clearedAt <= now && Date.parse(liveActivity.observedAt) < clearedAt) {
        liveActivity = { ...liveActivity, observedAt: previous.observedAt };
      }
    }
    if (!previous && liveActivity.state === 'unknown') continue;
    if (previous?.state === liveActivity.state && (liveActivity.state === 'unknown'
      || Date.parse(liveActivity.observedAt) - Date.parse(previous.observedAt) < RENEW_INTERVAL_MS)) continue;
    observations.set(sessionId, { client: CLIENT, sessionId, liveActivity });
  }
  const next = applyActivityPatch(summary, { observations: [...observations.values()] });
  // The lease can expire between reading SQLite and publishing the view.
  const activeSessions = Object.fromEntries(Object.entries(sessions).filter(([, row]) => liveActivityExpiryAt(row, now)));
  const nativeSessions = projectNativeActivitySessions(next, CLIENT, activeSessions, now, RENEW_INTERVAL_MS);
  if (!nativeSessions) return next;
  const projected = { ...next, nativeSessions };
  rememberProjection(next, projected);
  return projected;
}

module.exports = { readActivity, projectActivity };
