'use strict';

// Lazy-load node:sqlite on first read so importing path helpers or metadata
// modules does not trigger Node 22's ExperimentalWarning for collectors that
// never touch a SQLite-backed client.
let sqlite;

function resolveSqlite(deps) {
  if (deps && deps.sqlite !== undefined) return deps.sqlite;
  if (sqlite === undefined) {
    try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }
  }
  return sqlite;
}

function openDb(dbPath, sqliteMod) {
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 250');
    db.exec('PRAGMA query_only = ON');
    // Keep read-only metadata sorts and window functions off disk so large
    // client databases cannot spill temp B-trees into SQLITE_TMPDIR.
    db.exec('PRAGMA temp_store = MEMORY');
    return db;
  } catch (error) {
    // The caller only owns the connection after initialization succeeds.
    try { db.close(); } catch (_) { /* preserve the initialization error */ }
    throw error;
  }
}

module.exports = { resolveSqlite, openDb };
