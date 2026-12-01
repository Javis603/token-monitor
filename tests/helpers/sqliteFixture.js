'use strict';

let nextSavepoint = 0;

function withTransaction(db, write) {
  const nested = db.isTransaction;
  const savepoint = `fixture_${process.pid}_${++nextSavepoint}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN');
  try {
    const result = write();
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    try { db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK'); } catch (_) { /* the original failure is the fixture failure */ }
    throw error;
  }
}

module.exports = { withTransaction };
