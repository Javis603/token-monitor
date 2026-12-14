// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { sharedDataDir, pidFilePath } = require('../config');
const { externalAgentActive } = require('./agentPid');

const SQLITE_BUSY = 5;
// Keep the handles alive through worker shutdown, mode changes and cancelled
// update quits. The OS releases the locks on process exit, including crashes.
/** @type {DatabaseSync[]} */
const held = [];

/** @param {unknown} error */
function isBusy(error) {
  return error instanceof Error && 'errcode' in error && error.errcode === SQLITE_BUSY;
}

/** @param {DatabaseSync} db */
function collectorOwner(db) {
  // This empty lock database uses SQLite's default rollback journal. An
  // IMMEDIATE transaction permits readers, an EXCLUSIVE one blocks them.
  // Only use this distinction for the message, never to grant access.
  try {
    db.exec('SELECT count(*) FROM sqlite_schema');
    return 'agent';
  } catch (error) {
    return isBusy(error) ? 'widget' : 'unknown';
  }
}

/** @param {'agent' | 'widget' | 'unknown'} owner */
function conflict(owner) {
  const messages = {
    widget: 'Token Monitor Widget is already collecting. Quit the Widget before starting the Agent.',
    agent: 'Token Monitor Agent is already collecting. Stop it before starting another Agent.',
    unknown: 'Token Monitor is already collecting. Quit the Widget or stop the running Agent.'
  };
  return Object.assign(new Error(messages[owner]), { code: 'COLLECTOR_BUSY', owner });
}

/** @param {'agent' | 'widget'} role */
function claimCollector(role = 'agent') {
  if (held.length) return;
  // Changing the archive location does not change which user's tools are
  // scanned. Also guard the archive when different homes point at one store.
  const roots = new Set([sharedDataDir({ env: {} }), sharedDataDir()]);
  const locked = new Set();
  try {
    for (const dir of roots) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const root = fs.realpathSync.native(dir);
      if (locked.has(root)) continue;
      // No application data goes in this database. Never unlink the file:
      // a second process could then take a lock on a different inode.
      const db = new DatabaseSync(path.join(root, 'collector-lock.sqlite'));
      held.push(db);
      try {
        db.exec(role === 'widget' ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
      } catch (error) {
        if (isBusy(error)) throw conflict(collectorOwner(db));
        throw error;
      }
      locked.add(root);
    }
    // Older agents advertise their PID but do not participate in the lock.
    if (externalAgentActive(pidFilePath())) throw conflict('agent');
  } catch (error) {
    for (const db of held.splice(0)) db.close();
    throw error;
  }
}

module.exports = { claimCollector };
