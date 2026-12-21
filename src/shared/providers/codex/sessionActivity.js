'use strict';

const fs = require('node:fs');
const { normalizeLatestModel } = require('../../usage');
const path = require('node:path');
const { resolveSqlite, openDb } = require('../../sqliteReadOnly');
const { nativeIdForFile } = require('./sessionIdentity');
const { readT3Activity } = require('../../t3/sessionActivity');
const { clientSourceRoots } = require('../../clientSources');
const { codexSessionFile, codexSessionHomes, preferredCodexSessionFile } = require('../../sessionFiles');
const { RUNNING_WINDOW_MS, isArchivedSession, sessionActivityState } = require('../../sessionLive');
const { readCodexSessionState } = require('./sessionContext');
const { codexHomeDir, discoverDbPaths, readSessionMeta, readT3SessionMeta } = require('./sessionMetadata');

const { hasKnownSession, nativeSessionsForPeriod, activityEntries, codexActivityCandidates, rememberProjection } = require('../../sessionActivityProjection');

const MAX_SESSIONS = 256;
const RENEW_INTERVAL_MS = 10_000;
const discoveryCache = new WeakMap();

function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (_) { return ''; }
}

function isPathInside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}



function realPathOrResolved(dir) {
  try { return fs.realpathSync(dir); } catch (_) { return path.resolve(dir); }
}

function sessionRoots(options, homes = codexSessionHomes(options)) {
  const custom = (clientSourceRoots('codex', options).codex || []).filter((root) => root.custom).map((root) => root.dir);
  return [...new Set([
    path.join(codexHomeDir(options), 'sessions'),
    ...homes.map((home) => path.join(home, 'sessions')),
    ...custom
  ].map((root) => path.resolve(root)))];
}

function localDayParts(clock, offset = 0) {
  const date = new Date(clock);
  date.setDate(date.getDate() - offset);
  return [String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')];
}

function discoverFilesUncached(options, activity, summary) {
  const files = new Map();
  const homes = codexSessionHomes(options);
  const roots = sessionRoots(options, homes);
  const realRoots = roots.flatMap((root) => {
    try { return [fs.realpathSync(root)]; } catch (_) { return []; }
  });
  const homeRoots = homes.map((home, index) => ({
    index,
    sessions: realPathOrResolved(path.join(home, 'sessions')),
    archived: realPathOrResolved(path.join(home, 'archived_sessions'))
  }));
  const rawRoots = roots.map((root, index) => ({ index, real: realPathOrResolved(root) }));
  const selectionRank = (real, file) => {
    const extensionRank = file.endsWith('.zst') ? 2 : 0;
    for (const home of homeRoots) {
      if (isPathInside(home.sessions, real)) return home.index * 4 + extensionRank;
      if (isPathInside(home.archived, real)) return home.index * 4 + 1 + extensionRank;
    }
    const rawIndex = rawRoots.findIndex((root) => isPathInside(root.real, real));
    return rawIndex === -1 ? Number.MAX_SAFE_INTEGER : homes.length * 4 + rawIndex;
  };
  const ranks = new Map();
  const accepted = new Set();
  const now = Number(new Date(options.now ?? Date.now()));
  const accept = (file, catalogActive = false) => {
    if (!/^rollout-.+\.jsonl(?:\.zst)?$/.test(path.basename(file))) return;
    file = preferredCodexSessionFile(file);
    if (!file) return;
    const id = path.basename(file).replace(/\.jsonl(?:\.zst)?$/, '');
    if (!files.has(id) && files.size >= MAX_SESSIONS) return;
    // Today's usage rows get native metadata through the normal collector.
    // A historical session resumed without new tokens still needs a Today row.
    if (!activity.size && hasKnownSession(summary, 'codex', id, 'today', false)) return;
    try {
      const real = fs.realpathSync(file);
      if (!realRoots.some((root) => isPathInside(root, real))) return;
      if (accepted.has(real)) return;
      accepted.add(real);
      // Match Session Details' home precedence regardless of whether a
      // catalog row or date-folder discovery produced this candidate first.
      const rank = selectionRank(real, file);
      if (ranks.has(id) && ranks.get(id) <= rank) return;
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.mtimeMs > now + 1000) return;
      if (now - stat.mtimeMs > RUNNING_WINDOW_MS && !catalogActive
        && ![...activity.keys()].some((nativeId) => id.includes(nativeId))) return;
      const nativeId = nativeIdForFile(real);
      const reading = activity.get(nativeId);
      if (now - stat.mtimeMs > RUNNING_WINDOW_MS && !['running', 'waiting'].includes(reading?.state)) return;
      files.set(id, { file: real, sourcePath: file,
        sourceSignature: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
        nativeId, lastUsedAt: new Date(stat.mtimeMs).toISOString() });
      ranks.set(id, rank);
    } catch (_) { /* Removed, unreadable and out-of-scope files are ignored. */ }
  };
  const sqlite = resolveSqlite(options);
  if (sqlite) for (const file of discoverDbPaths(options)) {
    let db;
    try {
      db = openDb(file, sqlite);
      const ids = [...activity.keys()];
      const rows = db.prepare(`SELECT id, rollout_path FROM threads
        WHERE updated_at >= ? ${ids.length ? `OR id IN (${ids.map(() => '?').join(',')})` : ''}
        ORDER BY updated_at DESC LIMIT ?`).all(Math.floor((now - RUNNING_WINDOW_MS) / 1000), ...ids, MAX_SESSIONS);
      for (const row of rows) if (typeof row.rollout_path === 'string') accept(row.rollout_path, activity.has(row.id));
    } catch (_) { /* Date-folder discovery also works without a native catalog. */ }
    finally { if (db) { try { db.close(); } catch (_) {} } }
  }
  // New sessions need not be registered with usage or the thread catalog yet.
  // Scan just the current/previous date folders, not the whole transcript tree.
  for (const root of roots) for (const offset of [0, 1]) {
    const dir = path.join(root, ...localDayParts(now, offset));
    try {
      const names = [...new Set(fs.readdirSync(dir)
        .filter((name) => /^rollout-.+\.jsonl(?:\.zst)?$/.test(name))
        .map((name) => name.replace(/\.zst$/, '')))].sort().reverse().slice(0, MAX_SESSIONS);
      for (const name of names) accept(path.join(dir, name));
    } catch (_) { /* No session on this date. */ }
  }
  return files;
}

function discoverFiles(options, activity, summary) {
  const clock = Number(new Date(options.now ?? Date.now()));
  const roots = sessionRoots(options);
  const catalogs = discoverDbPaths(options);
  const maps = ['today', 'month', 'allTime'].map((name) => summary[name]?.sessions);
  const key = maps[2] || maps[1] || maps[0] || summary;
  const config = JSON.stringify([roots, catalogs, localDayParts(clock),
    [...activity].map(([id, reading]) => [id, reading.state]).sort(([a], [b]) => a.localeCompare(b))]);
  const previous = discoveryCache.get(key);
  const sqlite = resolveSqlite(options);
  if (previous && previous.config === config && previous.sqlite === sqlite
    && maps.every((map, index) => map === previous.maps[index])
    && clock >= previous.clock && clock - previous.clock < RENEW_INTERVAL_MS
    && previous.signatures.every(([file, signature]) => fileSignature(file) === signature)) return previous.files;

  const paths = new Set([...roots, ...catalogs.flatMap((file) => [file, `${file}-wal`])]);
  for (const root of roots) for (const offset of [0, 1]) {
    paths.add(path.join(root, ...localDayParts(clock, offset)));
  }
  const signatures = new Map([...paths].map((file) => [file, fileSignature(file)]));
  const files = discoverFilesUncached(options, activity, summary);
  // This cache holds at most the bounded discovery set, never historical usage
  // identities. Native DB/WAL, date folders and accepted source paths invalidate
  // it; T3 WAL alone does not. Requests/PID validation remain fresh every read.
  // A file/catalog that changes during discovery must not seed a fresh cache
  // fingerprint with identities read from its older contents.
  for (const file of files.values()) signatures.set(file.sourcePath, file.sourceSignature);
  if (signatures.size <= 1024 && [...signatures].every(([file, signature]) => fileSignature(file) === signature)) {
    discoveryCache.set(key, { config, sqlite, maps, clock, files, signatures: [...signatures] });
  }
  else discoveryCache.delete(key);
  return files;
}

function transcriptReading(state, lastUsedAt, clock) {
  const modifiedAt = Date.parse(lastUsedAt);
  if (!Number.isFinite(modifiedAt) || modifiedAt > clock || clock - modifiedAt > RUNNING_WINDOW_MS
    || (typeof state.turnEnded !== 'boolean' && state.waitingForInput !== true)) return undefined;
  const nativeState = sessionActivityState({ client: 'codex', lastUsedAt,
    turnEnded: state.turnEnded, waitingForInput: state.waitingForInput }, clock);
  const idle = nativeState === 'ended' || nativeState === 'idle';
  return { state: idle ? 'idle' : nativeState, observedAt: new Date(idle ? modifiedAt : clock).toISOString() };
}

async function readSessionActivity(summary, options = {}) {
  const clock = Number(new Date(options.now ?? Date.now()));
  const activity = await readT3Activity(options);
  const files = discoverFiles(options, activity, summary);
  const readings = new Map();
  const candidates = codexActivityCandidates(summary, activity.keys(), files);
  for (const id of candidates) {
    const session = { sessionId: id };
    // Indexed filename hints and bounded catalog candidates narrow the lookup;
    // only a verified session_meta header establishes the native identity.
    const file = files.get(session.sessionId)?.file || codexSessionFile(options.homeDir, session.sessionId, {
      codexHome: codexHomeDir(options)
    });
    const nativeId = files.get(session.sessionId)?.nativeId || (file && nativeIdForFile(file));
    let reading = activity.get(nativeId);
    if (reading?.state === 'idle') {
      const lastUsedAt = files.get(session.sessionId)?.lastUsedAt;
      let modifiedAt = Date.parse(lastUsedAt);
      if (!Number.isFinite(modifiedAt)) {
        try { modifiedAt = fs.statSync(file).mtimeMs; } catch (_) { /* No newer native evidence. */ }
      }
      if (modifiedAt > Date.parse(reading.observedAt)) {
        reading = transcriptReading(readCodexSessionState(file, options.codexDeps), new Date(modifiedAt).toISOString(), clock);
      }
    }
    if (reading) readings.set(session.sessionId, reading);
  }
  const ids = new Set([...files]
    .filter(([id, file]) => file.nativeId && !hasKnownSession(summary, 'codex', id, 'today', false))
    .map(([id]) => id));
  const generatedTitleIds = new Map();
  const metadata = readSessionMeta(ids, { ...options, titleSourceById: generatedTitleIds });
  const t3Metadata = readT3SessionMeta(ids, options);
  const sessions = {};
  for (const id of ids) {
    const { file, nativeId, lastUsedAt } = files.get(id);
    const state = readCodexSessionState(file, options.codexDeps);
    const t3Reading = activity.get(nativeId);
    const reading = readings.get(id) || (t3Reading?.state === 'idle'
      && Date.parse(lastUsedAt) > Date.parse(t3Reading.observedAt) ? undefined : t3Reading);
    // A resumed historical rollout can report a question before today's first
    // token. Project that same protocol state onto its existing accounting rows.
    if (!reading && hasKnownSession(summary, 'codex', id)) {
      const nativeReading = transcriptReading(state, lastUsedAt, clock);
      if (nativeReading) readings.set(id, nativeReading);
    }
    if (state.turnEnded !== false && !reading) continue;
    const session = {
      client: 'codex', sessionId: id, nativeSessionId: nativeId, totalTokens: 0, costUsd: 0, models: {},
      native: true, tokenDataUnavailable: true, sessionDetailAvailable: true,
      lastUsedAt, lastMessageAt: lastUsedAt,
      ...metadata.get(id),
      ...(!generatedTitleIds.get(id) ? t3Metadata.get(id) : {}),
      turnEnded: state.turnEnded, waitingForInput: state.waitingForInput,
      ...(Object.prototype.hasOwnProperty.call(state, 'latestModel') ? { latestModel: normalizeLatestModel(state.latestModel, 'codex') } : {}),
      ...(Object.prototype.hasOwnProperty.call(state, 'reasoningEffort') ? { reasoningEffort: state.reasoningEffort } : {}),
      ...(reading ? { liveActivity: reading } : {})
    };
    if (!['running', 'waiting'].includes(sessionActivityState(session, options.now))) continue;
    sessions[`codex:${id}`] = session;
  }
  return { readings, sessions };
}

function projectSessionActivity(summary, activity, now = Date.now()) {
  let next = null;
  const observations = [];
  const entries = activityEntries(summary, 'codex', activity.readings.keys());
  for (const name of ['today', 'month', 'allTime']) {
    let sessions = null;
    for (const { key, session } of entries.filter((row) => row.name === name)) {
      if (session.client !== 'codex' || isArchivedSession(session)) continue;
      const reading = activity.readings.get(session.sessionId);
      const previous = session.liveActivity;
      const state = reading?.state || 'unknown';
      const observedAt = state === 'idle' && reading ? reading.observedAt : new Date(now).toISOString();
      if (previous?.state === state && previous.observedAt === observedAt) continue;
      if ((!reading && (!previous || previous.state === 'unknown'))
        || (previous?.state === state && (state === 'unknown' || now - Date.parse(previous.observedAt) < RENEW_INTERVAL_MS))) continue;
      sessions ||= require('../../sessionActivityProjection').compactActivity(summary[name], now);
      const liveActivity = { state, observedAt };
      sessions[key] = liveActivity;
      observations.push({ client: 'codex', sessionId: session.sessionId, liveActivity });
    }
    if (!sessions) continue;
    next ||= { ...summary };
    next[name] = { ...summary[name], sessionActivity: sessions };
  }
  // Suppress unchanged observations between renewals, just like usage rows.
  const withoutClock = (views) => JSON.stringify(views, (key, value) =>
    ['observedAt', 'lastUsedAt', 'lastMessageAt'].includes(key) ? undefined : value);
  const oldNative = summary.nativeSessions || { today: {}, month: {}, allTime: {} };
  const codexOnly = (view) => Object.fromEntries(Object.entries(view || {}).filter(([, session]) => session.client === 'codex'));
  const byPeriod = Object.fromEntries(['today', 'month', 'allTime'].map((name) =>
    [name, nativeSessionsForPeriod(summary, 'codex', activity.sessions, name)]));
  const changed = ['today', 'month', 'allTime'].some((name) => withoutClock(codexOnly(oldNative[name])) !== withoutClock(byPeriod[name]));
  const oldCodex = Object.values(codexOnly(oldNative.today));
  const renew = oldCodex.some((session) => session.liveActivity
    ? now - Date.parse(session.liveActivity.observedAt) >= RENEW_INTERVAL_MS
    : Date.parse(activity.sessions[`codex:${session.sessionId}`]?.lastUsedAt) - Date.parse(session.lastUsedAt) >= RENEW_INTERVAL_MS);
  if (changed || renew) {
    next ||= { ...summary };
    next.nativeSessions = { ...summary.nativeSessions };
    for (const name of ['today', 'month', 'allTime']) {
      const existing = Object.fromEntries(Object.entries(oldNative[name] || {}).filter(([, session]) => session.client !== 'codex'));
      next.nativeSessions[name] = { ...existing, ...byPeriod[name] };
    }
  }
  if (next) next.updatedAt = new Date(now).toISOString();
  rememberProjection(summary, next, observations);
  return next;
}

module.exports = { readT3Activity, readSessionActivity, projectSessionActivity,
  readActivity: readSessionActivity, projectActivity: projectSessionActivity };
