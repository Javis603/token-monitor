// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { codexHomeDir } = require('./sessionMetadata');

const KEY_PREFIX = 'thread-client-id-v1:';

/**
 * The ChatGPT desktop app records `client-new-thread:<id>` under
 * `thread-client-id-v1:local:<threadId>` when this computer creates a thread.
 * Opening a thread created elsewhere does not add the entry, which makes it the
 * only available evidence that a cloud task belongs to this device.
 * @param {Array<{ key: string, value: string }>} rows
 * @returns {Set<string>}
 */
function threadIdsCreatedHere(rows) {
  const ids = new Set();
  for (const { key, value } of rows) {
    if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) continue;
    let parsed;
    try { parsed = JSON.parse(value); } catch (_) { continue; }
    if (typeof parsed !== 'string' || !parsed.startsWith('client-new-thread:')) continue;
    let host;
    try { host = decodeURIComponent(key.slice(KEY_PREFIX.length)); } catch (_) { continue; }
    const match = /^local:([A-Za-z0-9-]+)$/.exec(host);
    if (match) ids.add(match[1]);
  }
  return ids;
}

/**
 * Reads the desktop app's global state read-only. Returns null when the file
 * exists but cannot be read, so callers keep their previous answer.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [options]
 */
function createCloudOwnershipReader(options = {}) {
  const file = path.join(codexHomeDir(options), '.codex-global-state.sqlite');
  /** @type {string | null} */
  let signature = null;
  /** @type {Set<string>} */
  let ids = new Set();
  /** @returns {Set<string> | null} */
  return function read() {
    const parts = [];
    for (const name of [file, `${file}-wal`]) {
      try {
        const stat = fs.statSync(name);
        parts.push(`${stat.mtimeMs}:${stat.size}`);
      } catch (error) {
        // Only confirmed absence is an answer; a transient access failure keeps
        // the previous ownership so active cloud subscriptions survive it.
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') return null;
        parts.push('-');
      }
    }
    const next = parts.join('|');
    if (next === signature) return ids;
    if (next.startsWith('-|')) {
      signature = next;
      ids = new Set();
      return ids;
    }
    let database = null;
    try {
      database = new DatabaseSync(file, { readOnly: true });
      const rows = /** @type {Array<{ key: string, value: string }>} */ (/** @type {unknown} */ (database
        .prepare(`SELECT key, value FROM settings WHERE key LIKE '${KEY_PREFIX}%'`).all()));
      ids = threadIdsCreatedHere(rows);
      signature = next;
      return ids;
    } catch (_) {
      return null;
    } finally {
      try { database?.close(); } catch (_) { /* Already closed. */ }
    }
  };
}

module.exports = { createCloudOwnershipReader, threadIdsCreatedHere };
