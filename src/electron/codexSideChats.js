// @ts-check
'use strict';

const fs = require('node:fs');
const { discoverDbPaths } = require('../shared/providers/codex/sessionMetadata');
const { openDb, resolveSqlite } = require('../shared/sqliteReadOnly');
const { nativeAccountingId } = require('../shared/t3/sessionIdentity');

/** @param {Parameters<typeof discoverDbPaths>[0]} [options] */
function codexSideChatCatalogState(options = {}) {
  const dbPaths = discoverDbPaths(options);
  const stamps = dbPaths.flatMap(file => [file, `${file}-wal`]).map(file => {
    try {
      const stat = fs.statSync(file);
      return [file, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
    } catch (_) { return [file]; }
  });
  const stamp = JSON.stringify(stamps);
  return { dbPaths, stamp };
}

/** @param {Parameters<typeof discoverDbPaths>[0] & {sqlite?: any}} [options] */
function readCodexSideChatParents(options = {}) {
  /** @type {Map<string, string | null>} */
  const parents = new Map();
  const sqlite = resolveSqlite(options);
  if (!sqlite) return parents;
  for (const file of discoverDbPaths(options)) {
    let db;
    try {
      db = openDb(file, sqlite);
      const columns = db.prepare('PRAGMA table_info(threads)').all();
      if (!columns.some((/** @type {{name: string}} */ column) => column.name === 'attached_thread_parent_id')) continue;
      // Use Codex's attached-parent index. A fork alone does not make a side chat.
      for (const row of db.prepare(`
        SELECT id, attached_thread_parent_id AS parent
        FROM threads WHERE attached_thread_parent_id > ''
      `).iterate()) {
        const id = nativeAccountingId('codex', row.id, true);
        const parent = nativeAccountingId('codex', row.parent, true);
        if (!id || !parent || id === parent) continue;
        parents.set(id, parents.has(id) && parents.get(id) !== parent ? null : parent);
      }
    } catch (_) {
      // A partial result can hide a valid link or miss a conflicting parent.
      return null;
    } finally {
      if (db) db.close();
    }
  }
  return parents;
}

/**
 * Presentation metadata only. The renderer still sums the original accounting rows.
 * @param {Record<string, any>} sessions
 * @param {Map<string, string | null>} parents
 * @param {{local?: boolean, deviceId?: string}} [options]
 */
function projectCodexSideChatSessions(sessions, parents, { local = false, deviceId } = {}) {
  if (!sessions || !parents.size) return sessions;
  let projected = sessions;
  for (const [key, session] of Object.entries(sessions)) {
    const isLocal = session.sourceDevice
      ? Boolean(deviceId && session.sourceDevice.deviceId === deviceId && !session.sourceDevice.ambiguous)
      : local;
    if (!isLocal || session.client !== 'codex' || session.parentSessionId) continue;
    const parent = parents.get(nativeAccountingId('codex', session.nativeSessionId, true));
    if (!parent) continue;
    if (projected === sessions) projected = { ...sessions };
    projected[key] = { ...session, sideChatParentId: parent };
  }
  return projected;
}

/** @param {any} stats @param {Parameters<typeof projectCodexSideChatSessions>[1]} parents @param {Parameters<typeof projectCodexSideChatSessions>[2]} options */
function projectCodexSideChatStats(stats, parents, options = {}) {
  if (!stats || !parents.size) return stats;
  /** @param {any} period @param {boolean} [local] */
  const projectPeriod = (period, local) => {
    const sessions = projectCodexSideChatSessions(period?.sessions, parents, { ...options, local });
    return sessions !== period?.sessions ? { ...period, sessions } : period;
  };
  /** @param {Record<string, any> | undefined} periods @param {boolean} [local] */
  const projectPeriods = (periods, local) => periods && Object.fromEntries(
    Object.entries(periods).map(([name, period]) => [name, projectPeriod(period, local)])
  );
  const devices = stats.devices?.map((/** @type {any} */ device) => {
    if (!options.deviceId || device.deviceId !== options.deviceId) return device;
    const projected = { ...device };
    if (device.periods) projected.periods = projectPeriods(device.periods, true);
    for (const name of ['today', 'month', 'allTime']) {
      if (device[name]) projected[name] = projectPeriod(device[name], true);
    }
    return projected;
  });
  const nativeSessions = stats.nativeSessions && Object.fromEntries(Object.entries(stats.nativeSessions)
    .map(([name, sessions]) => [name, projectCodexSideChatSessions(/** @type {Record<string, any>} */ (sessions),
      parents, { ...options, local: true })]));
  return { ...stats, periods: projectPeriods(stats.periods, options.local),
    ...(devices && { devices }), ...(nativeSessions && { nativeSessions }) };
}

module.exports = { codexSideChatCatalogState, readCodexSideChatParents, projectCodexSideChatSessions, projectCodexSideChatStats };
