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

function conflict() {
  return Object.assign(new Error('Token Monitor is already collecting. Quit the desktop app or stop the running agent before starting another collector.'), { code: 'COLLECTOR_BUSY' });
}

function claimCollector() {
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
      db.exec('BEGIN IMMEDIATE');
      locked.add(root);
    }
    // Older agents advertise their PID but do not participate in the lock.
    if (externalAgentActive(pidFilePath())) throw conflict();
  } catch (error) {
    for (const db of held.splice(0)) db.close();
    if (error instanceof Error && 'errcode' in error && error.errcode === SQLITE_BUSY) throw conflict();
    throw error;
  }
}

module.exports = { claimCollector };
