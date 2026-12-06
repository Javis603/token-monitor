'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { sharedDataDir } = require('../config');
const {
  normalizeSessionUsageArchive,
  readSessionUsageArchive,
  sessionUsageArchivePath,
  updateSessionUsageArchive
} = require('./sessionUsageArchive');

const SESSION_ARCHIVE_DATABASE_VERSION = 1;

function sessionUsageArchiveDatabasePath(options = {}) {
  return options.databasePath || path.join(sharedDataDir(options), 'session-usage-archive.sqlite');
}

function removeIfPresent(filePath, unlinkSync = fs.unlinkSync) {
  try {
    unlinkSync(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function parseArchiveRow(row) {
  try {
    const normalized = normalizeSessionUsageArchive({ sessions: { [row.session_key]: JSON.parse(row.entry_json) } });
    return normalized.sessions[row.session_key] || Object.values(normalized.sessions)[0] || null;
  } catch (_) {
    return null;
  }
}

function archiveFileExists(filePath, options) {
  if (options.existsSync) return options.existsSync(filePath);
  if (!options.strict) return fs.existsSync(filePath);
  try { fs.statSync(filePath); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Release the SQLite read cursor even when next() throws. for-of alone only
// closes an iterator when its body exits early, not when stepping it fails.
function* iterateSessionRows(statement, ...parameters) {
  const rows = statement.iterate(...parameters);
  try {
    for (const row of rows) yield row;
  } finally {
    rows.return();
  }
}

function readMigratedArchiveSnapshot(options = {}) {
  const databasePath = sessionUsageArchiveDatabasePath(options);
  const Database = options.DatabaseSync || DatabaseSync;
  const existsSync = (filePath) => archiveFileExists(filePath, options);
  if (!existsSync(databasePath)) return null;

  let database = null;
  try {
    database = new Database(databasePath, { readOnly: true });
    const rows = database.prepare(`
      SELECT key, value
      FROM metadata
      WHERE key IN ('schema-version', 'legacy-migrated', 'pruned-day', 'pruned-month', 'pruned-before')
    `).all();
    const metadata = new Map(rows.map((row) => [row.key, row.value]));
    if (options.strict && metadata.has('schema-version')
      && Number(metadata.get('schema-version')) !== SESSION_ARCHIVE_DATABASE_VERSION) {
      throw new Error('unsupported session archive database version');
    }
    if (Number(metadata.get('schema-version')) !== SESSION_ARCHIVE_DATABASE_VERSION
      || metadata.get('legacy-migrated') !== '1') return null;

    const archive = normalizeSessionUsageArchive({});
    if (metadata.get('pruned-day')) archive.prunedDay = metadata.get('pruned-day');
    if (metadata.get('pruned-month')) archive.prunedMonth = metadata.get('pruned-month');
    if (metadata.get('pruned-before')) archive.prunedBefore = metadata.get('pruned-before');
    for (const row of iterateSessionRows(database.prepare('SELECT session_key, entry_json FROM sessions'))) {
      const entry = parseArchiveRow(row);
      if (entry) archive.sessions[row.session_key] = entry;
    }
    return archive;
  } catch (error) {
    if (options.strict) throw error;
    return null;
  } finally {
    try { database?.close(); } catch (_) {}
  }
}

function readSessionUsageArchiveSnapshot(options = {}) {
  const migrated = readMigratedArchiveSnapshot(options);
  if (migrated) return migrated;

  const legacyPath = sessionUsageArchivePath(options);
  const existsSync = (filePath) => archiveFileExists(filePath, options);
  if (!existsSync(legacyPath)) {
    const snapshot = readMigratedArchiveSnapshot(options);
    if (snapshot) return snapshot;
    if (options.strict && existsSync(sessionUsageArchiveDatabasePath(options))) {
      throw new Error('session archive database is not ready');
    }
    return normalizeSessionUsageArchive({});
  }

  // The default snapshot remains best-effort for existing readers. Usage
  // publication must distinguish a missing archive from failed/corrupt reads.
  const legacyValue = options.strict
    ? JSON.parse((options.readFileSync || fs.readFileSync)(legacyPath, 'utf8'))
    : null;
  if (options.strict && (!legacyValue || typeof legacyValue !== 'object' || Array.isArray(legacyValue)
    || (legacyValue.version !== undefined && legacyValue.version !== SESSION_ARCHIVE_DATABASE_VERSION)
    || (Object.hasOwn(legacyValue, 'sessions') && (!legacyValue.sessions
      || typeof legacyValue.sessions !== 'object' || Array.isArray(legacyValue.sessions))))) {
    throw new Error('invalid session archive snapshot');
  }
  const legacy = options.strict
    ? normalizeSessionUsageArchive(legacyValue)
    : readSessionUsageArchive({ ...options, path: legacyPath });
  return readMigratedArchiveSnapshot(options) || legacy;
}

function createSessionUsageArchiveStore(options = {}) {
  const databasePath = sessionUsageArchiveDatabasePath(options);
  const legacyPath = sessionUsageArchivePath(options);
  const Database = options.DatabaseSync || DatabaseSync;
  const existsSync = options.existsSync || fs.existsSync;
  const readFileSync = options.readFileSync || fs.readFileSync;
  const unlinkSync = options.unlinkSync || fs.unlinkSync;
  let database = null;
  let archive = null;
  let archiveSource = null;
  let revision = 0;
  let reloadRequired = false;

  function metadataValue(key) {
    return database.prepare('SELECT value FROM metadata WHERE key = ?').get(key)?.value;
  }

  function setMetadataValue(key, value) {
    database.prepare(`
      INSERT INTO metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  function loadRevisedRows(sinceRevision) {
    // Stage parsed entries, never raw JSON rows. An interrupted cursor must not
    // expose a partial catch-up through the archive held by existing callers.
    const changes = new Map();
    for (const row of iterateSessionRows(database.prepare(`
      SELECT session_key, entry_json
      FROM sessions
      WHERE revision > ?
      ORDER BY revision, session_key
    `), sinceRevision)) {
      changes.set(row.session_key, parseRow(row));
    }
    for (const [key, entry] of changes) {
      if (entry) archive.sessions[key] = entry;
      else delete archive.sessions[key];
    }
  }

  function upsertEntries(keys, nextRevision) {
    const upsert = database.prepare(`
      INSERT INTO sessions (session_key, entry_json, revision)
      VALUES (?, ?, ?)
      ON CONFLICT(session_key) DO UPDATE SET
        entry_json = excluded.entry_json,
        revision = excluded.revision
    `);
    for (const key of keys) {
      const entry = archive.sessions[key];
      // An explicit null distinguishes an intentional clear from an older writer.
      upsert.run(key, JSON.stringify({ ...entry, calendars: entry.calendars || null }), nextRevision);
    }
  }

  function migrateLegacyArchive() {
    if (metadataValue('legacy-migrated') === '1') return;
    database.exec('BEGIN IMMEDIATE');
    try {
      if (metadataValue('legacy-migrated') === '1') {
        database.exec('COMMIT');
        return;
      }
      const legacy = existsSync(legacyPath)
        ? normalizeSessionUsageArchive(JSON.parse(readFileSync(legacyPath, 'utf8')))
        : normalizeSessionUsageArchive({});
      archive = legacy;
      const keys = Object.keys(legacy.sessions);
      const upsert = database.prepare(`
        INSERT INTO sessions (session_key, entry_json, revision)
        VALUES (?, ?, 1)
        ON CONFLICT(session_key) DO UPDATE SET entry_json = excluded.entry_json, revision = 1
      `);
      for (const key of keys) upsert.run(key, JSON.stringify(legacy.sessions[key]));
      setMetadataValue('revision', keys.length > 0 ? 1 : 0);
      setMetadataValue('legacy-migrated', 1);
      const count = Number(database.prepare('SELECT COUNT(*) AS count FROM sessions').get()?.count || 0);
      if (count !== keys.length) throw new Error(`session archive migration count mismatch (${count}/${keys.length})`);
      database.exec('COMMIT');
      revision = keys.length > 0 ? 1 : 0;
      archiveSource = 'database';
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch (_) {}
      archive = null;
      archiveSource = null;
      throw error;
    }
    if (existsSync(legacyPath)) {
      try {
        removeIfPresent(legacyPath, unlinkSync);
      } catch (error) {
        // SQLite is already committed and marked migrated. Leaving the legacy
        // file behind costs disk space but cannot be allowed to disable usage.
        options.onError?.(error, 'legacy-cleanup');
      }
    }
  }

  function ensureDatabase() {
    if (database) return database;
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    database = new Database(databasePath);
    try {
      database.exec('PRAGMA journal_mode = WAL');
      // The one-time migration deletes the legacy JSON after its transaction
      // commits. FULL makes that handoff durable across an OS crash or power
      // loss; steady-state row updates return to NORMAL below.
      database.exec('PRAGMA synchronous = FULL');
      database.exec('PRAGMA busy_timeout = 5000');
      database.exec(`
        CREATE TABLE IF NOT EXISTS metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          session_key TEXT PRIMARY KEY,
          entry_json TEXT NOT NULL,
          revision INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sessions_revision_idx
          ON sessions(revision, session_key);
      `);
      const storedVersion = metadataValue('schema-version');
      if (storedVersion && Number(storedVersion) !== SESSION_ARCHIVE_DATABASE_VERSION) {
        throw new Error(`unsupported session archive database version: ${storedVersion}`);
      }
      // An old writer strips calendar metadata. Use its rolling observations'
      // capture stamps to restore metadata only for windows it did not replace.
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS preserve_session_calendars
        AFTER UPDATE OF entry_json ON sessions
        WHEN json_valid(OLD.entry_json) AND json_valid(NEW.entry_json)
          AND json_type(NEW.entry_json, '$.calendars') IS NULL
          AND (
            json_type(OLD.entry_json, '$.calendars') = 'object'
            OR json_type(OLD.entry_json, '$.timeZone') = 'text'
            OR json_type(OLD.entry_json, '$.periodWindows.today.timeZone') = 'text'
            OR json_type(OLD.entry_json, '$.periodWindows.month.timeZone') = 'text'
          )
        BEGIN
          UPDATE sessions
          SET entry_json = json_set(
            NEW.entry_json,
            '$.calendars', json_extract(OLD.entry_json, '$.calendars'),
            '$.timeZone', CASE WHEN NOT EXISTS (
              SELECT 1 FROM json_each(NEW.entry_json, '$.periodWindows') AS incoming
              WHERE incoming.key IN ('today', 'month') AND json_extract(NEW.entry_json, incoming.fullkey || '.capturedAt')
                IS NOT json_extract(OLD.entry_json, incoming.fullkey || '.capturedAt')
            ) THEN json_extract(OLD.entry_json, '$.timeZone') END,
            '$.periodWindows', json((
              SELECT json_group_object(incoming.key, json(CASE
                WHEN incoming.key IN ('today', 'month') AND json_extract(NEW.entry_json, incoming.fullkey || '.capturedAt')
                  = json_extract(OLD.entry_json, incoming.fullkey || '.capturedAt') THEN OLD.entry_json -> incoming.fullkey
                ELSE NEW.entry_json -> incoming.fullkey END))
              FROM json_each(NEW.entry_json, '$.periodWindows') AS incoming
            ))
          )
          WHERE session_key = NEW.session_key;
        END;
      `);
      if (!storedVersion) setMetadataValue('schema-version', SESSION_ARCHIVE_DATABASE_VERSION);
      migrateLegacyArchive();
      database.exec('PRAGMA synchronous = NORMAL');
      return database;
    } catch (error) {
      try { database.close(); } catch (_) {}
      database = null;
      throw error;
    }
  }

  function parseRow(row) {
    return parseArchiveRow(row);
  }

  function loadRows() {
    ensureDatabase();
    if (archiveSource !== 'database' || reloadRequired) {
      // Record the metadata boundary before scanning rows. A concurrent commit
      // can then make this revision temporarily stale, but never make it skip a
      // row that the scan did not load; refresh will safely replay newer rows.
      const loadedRevision = Number(metadataValue('revision') || 0);
      const prunedDay = metadataValue('pruned-day');
      const prunedMonth = metadataValue('pruned-month');
      const prunedBefore = metadataValue('pruned-before');
      const loadedArchive = normalizeSessionUsageArchive({});
      for (const row of iterateSessionRows(database.prepare('SELECT session_key, entry_json FROM sessions'))) {
        const entry = parseRow(row);
        if (entry) loadedArchive.sessions[row.session_key] = entry;
      }
      if (prunedDay) loadedArchive.prunedDay = prunedDay;
      if (prunedMonth) loadedArchive.prunedMonth = prunedMonth;
      if (prunedBefore) loadedArchive.prunedBefore = prunedBefore;
      archive = loadedArchive;
      revision = loadedRevision;
      archiveSource = 'database';
      reloadRequired = false;
    }
    return archive;
  }

  function loadAll(now = new Date()) {
    loadRows();
    return mutateArchive((current) => updateSessionUsageArchive(current, null, now)).archive;
  }

  function databaseIsMigrated() {
    let candidate = null;
    try {
      candidate = new Database(databasePath, { readOnly: true });
      const rows = candidate.prepare(`
        SELECT key, value
        FROM metadata
        WHERE key IN ('schema-version', 'legacy-migrated')
      `).all();
      const metadata = new Map(rows.map((row) => [row.key, row.value]));
      return Number(metadata.get('schema-version')) === SESSION_ARCHIVE_DATABASE_VERSION
        && metadata.get('legacy-migrated') === '1';
    } catch (_) {
      return false;
    } finally {
      try { candidate?.close(); } catch (_) {}
    }
  }

  function refresh(_now, readOptions = {}) {
    // A widget that yielded ownership to the headless agent must not race that
    // agent's one-time migration. Until the writer commits the migration marker,
    // the legacy JSON remains an atomic, read-only fallback.
    if (!database && (!existsSync(databasePath) || !databaseIsMigrated())) {
      const snapshot = readSessionUsageArchiveSnapshot({ ...options, ...readOptions, databasePath, path: legacyPath });
      if (!existsSync(databasePath) || !databaseIsMigrated()) {
        archive = snapshot;
        archiveSource = 'legacy';
        return archive;
      }
    }
    ensureDatabase();
    loadRows();
    const storedRevision = Number(metadataValue('revision') || 0);
    if (storedRevision > revision) {
      loadRevisedRows(revision);
      revision = storedRevision;
    }
    return archive;
  }

  function snapshot(readOptions = {}) {
    // Reuse an open reader's revision checks, but never initialize the writer,
    // migrate legacy JSON or prune periods just to project a preview.
    if (database) return refresh(undefined, readOptions);
    return readSessionUsageArchiveSnapshot({ ...options, ...readOptions, databasePath, path: legacyPath });
  }

  function mutateArchive(mutate) {
    database.exec('BEGIN IMMEDIATE');
    try {
      const storedRevision = Number(metadataValue('revision') || 0);
      if (storedRevision > revision) loadRevisedRows(revision);
      const pruningFields = [['pruned-day', 'prunedDay'], ['pruned-month', 'prunedMonth'], ['pruned-before', 'prunedBefore']];
      const storedPruning = Object.fromEntries(database.prepare(`
        SELECT key, value FROM metadata WHERE key IN ('pruned-day', 'pruned-month', 'pruned-before')
      `).all().map(({ key, value }) => [key, value]));
      for (const [key, field] of pruningFields) {
        const stored = storedPruning[key];
        if (stored && (!archive[field] || archive[field] < stored)) archive[field] = stored;
      }
      const result = mutate(archive);
      const keys = [...result.changedKeys].filter((key) => archive?.sessions?.[key]);
      let nextRevision = storedRevision;
      if (keys.length > 0) {
        nextRevision = storedRevision + 1;
        upsertEntries(keys, nextRevision);
        setMetadataValue('revision', nextRevision);
      }
      for (const [key, field] of pruningFields) {
        if (archive[field] && archive[field] !== storedPruning[key]) setMetadataValue(key, archive[field]);
      }
      database.exec('COMMIT');
      revision = nextRevision;
      return result;
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch (_) {}
      // The in-memory entries may already contain a mutation that SQLite did
      // not commit. Keep that snapshot available to the current caller, but
      // reload the database before another mutation instead of retrying a
      // materialized row that can no longer be safely rebased.
      reloadRequired = true;
      throw error;
    }
  }

  function capture(deviceRecord, capturedAt = new Date()) {
    let current;
    try {
      current = loadRows();
    } catch (error) {
      return {
        archive: archive || normalizeSessionUsageArchive({}),
        changedKeys: new Set(),
        error
      };
    }
    let pruned = { archive: current, changedKeys: new Set() };
    let result = { archive: current, changedKeys: new Set() };
    let error = null;
    try {
      mutateArchive((latest) => {
        pruned = updateSessionUsageArchive(latest, null, capturedAt);
        result = updateSessionUsageArchive(latest, deviceRecord, capturedAt, {
          canonicalSummary: true,
          cursorUsageEvents: options.cursorUsageEvents,
          homeDir: options.homeDir
        });
        return {
          archive: result.archive,
          changedKeys: new Set([...pruned.changedKeys, ...result.changedKeys])
        };
      });
    } catch (cause) {
      error = cause;
    }
    return {
      archive: result.archive,
      changedKeys: new Set([...pruned.changedKeys, ...result.changedKeys]),
      error
    };
  }

  function clear() {
    close();
    archive = normalizeSessionUsageArchive({});
    archiveSource = null;
    revision = 0;
    reloadRequired = false;
    let removed = false;
    for (const filePath of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`, legacyPath]) {
      removed = removeIfPresent(filePath, unlinkSync) || removed;
    }
    return removed;
  }

  function close() {
    if (!database) return;
    database.close();
    database = null;
  }

  // Relinquish this reader's materialized rows without touching persistence.
  // Reset the revision/source together: fallback must reload a complete archive
  // before replaying any writes the worker committed while it owned the store.
  function release() {
    try {
      close();
    } finally {
      archive = null;
      archiveSource = null;
      revision = 0;
      reloadRequired = false;
    }
  }

  return {
    capture,
    clear,
    close,
    release,
    read: loadAll,
    refresh,
    snapshot,
    databasePath,
    legacyPath
  };
}

module.exports = {
  SESSION_ARCHIVE_DATABASE_VERSION,
  createSessionUsageArchiveStore,
  readSessionUsageArchiveSnapshot,
  sessionUsageArchiveDatabasePath
};
