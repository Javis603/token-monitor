'use strict';

function withTransaction(db, write) {
  db.exec('BEGIN');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) { /* the original failure is the fixture failure */ }
    throw error;
  }
}

module.exports = { withTransaction };
