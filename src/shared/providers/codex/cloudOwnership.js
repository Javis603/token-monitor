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
 * Reads the desktop app's global state read-only. Only SQLite lock contention
 * can retain the last successful answer.
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [options]
 */
function createCloudOwnershipReader(options = {}) {
  const file = path.join(codexHomeDir(options), '.codex-global-state.sqlite');
  /** @type {string | null} */
  let signature = null;
  /** @type {{ ids: Set<string>, state: 'ok' | 'missing' | 'unreadable' | 'incompatible' | 'stale' }} */
  let result = { ids: new Set(), state: 'missing' };
  /** @param {'missing' | 'unreadable' | 'incompatible'} state */
  function clear(state, next = /** @type {string | null} */ (null)) {
    signature = next;
    result = { ids: new Set(), state };
    return result;
  }
  return function read() {
    const parts = [];
    for (const name of [file, `${file}-wal`]) {
      try {
        const stat = fs.statSync(name);
        parts.push(`${stat.mtimeMs}:${stat.size}`);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') return clear('unreadable');
        parts.push('-');
      }
    }
    const next = parts.join('|');
    if (next === signature) return result;
    if (next.startsWith('-|')) return clear('missing', next);
    let database = null;
    try {
      database = new DatabaseSync(file, { readOnly: true });
      const rows = /** @type {Array<{ key: string, value: string }>} */ (/** @type {unknown} */ (database
        .prepare(`SELECT key, value FROM settings WHERE key LIKE '${KEY_PREFIX}%'`).all()));
      result = { ids: threadIdsCreatedHere(rows), state: 'ok' };
      signature = next;
      return result;
    } catch (error) {
      // Node exposes SQLite's numeric result code (including extended codes).
      const sqliteError = /** @type {NodeJS.ErrnoException & { errcode?: number }} */ (error);
      const code = sqliteError.code === 'ERR_SQLITE_ERROR' ? (sqliteError.errcode ?? 0) & 0xff : 0;
      if (code === 5 || code === 6) return { ids: result.ids, state: /** @type {const} */ ('stale') };
      if (sqliteError.code === 'ERR_SQLITE_ERROR' && (code === 1 || code === 17)) return clear('incompatible');
      return clear('unreadable');
    } finally {
      try { database?.close(); } catch (_) { /* Already closed. */ }
    }
  };
}

module.exports = { createCloudOwnershipReader, threadIdsCreatedHere };
