'use strict';

// Reads OpenCode session metadata + per-exchange detail from opencode.db (SQLite).
// This is the only place that reads the DB for *sessions*; it mirrors the discovery and
// feature-detection used by ./opencodeLimits (node:sqlite, read-only, deps.sqlite seam).
// OpenCode has no jsonl transcript like Claude/Codex — everything lives in the DB.

const fs = require('node:fs');
const { discoverDbPaths } = require('./goLimits');
const path = require('node:path');
const { openDb } = require('../../sqliteReadOnly');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isoFromMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString();
}

function cleanText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function resolveSqlite(deps) {
  return deps.sqlite !== undefined ? deps.sqlite : sqlite;
}

function resolvePaths(deps) {
  return deps.dbPaths || discoverDbPaths(deps.env || process.env);
}

// ---------------------------------------------------------------------------
// Storage shapes
// ---------------------------------------------------------------------------
// OpenCode 2.x keeps a session row in `session_v2` and every message in
// `session_message`, where a message row carries its own content items. 1.x wrote
// the parallel `session`/`message`/`part` triple instead and 2.x stopped updating
// it, so that triple is frozen at the upgrade while `session_message` keeps
// growing. Prefer current messages, but the v1 migration replaces a compaction
// prompt and its paid summary with one compaction row that omits usage, and drops
// task assistants. Restore only verified omitted usage; the two histories cannot
// simply be added together. Unmigrated sessions still use the legacy triple.
function tableColumnInfo(db, table) {
  const columns = new Set();
  const notNullColumns = new Set();
  for (const column of db.prepare(`PRAGMA table_info(${table})`).all()) {
    const name = String(column.name);
    columns.add(name);
    if (column.notnull) notNullColumns.add(name);
  }
  return { columns, notNullColumns };
}

function tableColumns(db, table) {
  return tableColumnInfo(db, table).columns;
}

// True when `table` has a non-partial B-tree index whose leading key columns
// match `prefixColumns` with default BINARY collation and all trailing ORDER BY
// columns sharing one sort direction so SQLite can stream the newest row in
// O(log N) without a temp sort.
function hasLeadingOrderIndex(db, table, prefixColumns) {
  for (const index of db.prepare(`PRAGMA index_list(${table})`).all()) {
    if (index.partial) continue;
    const quoted = String(index.name).replace(/"/g, '""');
    const keyColumns = db.prepare(`PRAGMA index_xinfo("${quoted}")`).all()
      .filter((col) => col.key === 1)
      .sort((a, b) => a.seqno - b.seqno);
    if (keyColumns.length < prefixColumns.length) continue;
    if (!prefixColumns.every((name, i) => keyColumns[i].name === name
      && String(keyColumns[i].coll || 'BINARY').toUpperCase() === 'BINARY')) continue;
    const orderCols = keyColumns.slice(1, prefixColumns.length);
    if (orderCols.length <= 1 || orderCols.every((col) => col.desc === orderCols[0].desc)) {
      return true;
    }
  }
  return false;
}

function openCodeShapes(db) {
  const shapes = [];
  const sessionV2 = tableColumns(db, 'session_v2');
  const sessionMessageInfo = tableColumnInfo(db, 'session_message');
  const sessionMessage = sessionMessageInfo.columns;
  if (sessionV2.has('id')) {
    shapes.push({
      sessionTable: 'session_v2',
      messageTable: 'session_message',
      sessionColumns: sessionV2,
      messageColumns: sessionMessage,
      messageNotNullColumns: sessionMessageInfo.notNullColumns,
      role: 'type',
      contentInRow: true,
      // Metadata is readable from the session row alone; a database that never
      // wrote a message table still answers when the session appeared.
      readsMessages: sessionMessage.has('id') && sessionMessage.has('session_id')
        && sessionMessage.has('data') && sessionMessage.has('type')
        && sessionMessage.has('seq') && sessionMessage.has('time_created')
    });
  }
  const session = tableColumns(db, 'session');
  const messageInfo = tableColumnInfo(db, 'message');
  const message = messageInfo.columns;
  if (session.has('id')) {
    shapes.push({
      sessionTable: 'session',
      messageTable: 'message',
      sessionColumns: session,
      messageColumns: message,
      messageNotNullColumns: messageInfo.notNullColumns,
      role: "json_extract(data,'$.role')",
      contentInRow: false,
      readsMessages: message.has('session_id') && message.has('data')
    });
  }
  return shapes;
}

// A message's stored JSON time is the real activity stamp; the column beside it is
// the fallback for a row that predates that field.
function createdMsExpr(columns) {
  const jsonCreated = "CASE WHEN json_valid(data) THEN CAST(json_extract(data,'$.time.created') AS INTEGER) END";
  return `CAST(COALESCE(${jsonCreated}, ${columns.has('time_created') ? 'time_created' : 'NULL'}) AS INTEGER)`;
}

function applyTurnBoundary(turnEndedBySession, shape, sessionId, rawRole, rawFinish) {
  const role = String(rawRole || '');
  const finish = String(rawFinish || '');
  if (role === 'assistant') {
    // Missing finish is an active v2 assistant; older stores may never have
    // recorded this field, so preserve their unknown state.
    if (!finish) {
      if (shape.contentInRow) turnEndedBySession.set(sessionId, false);
      return;
    }
    // Only a pause to run tools leaves the turn open. Every other
    // reason OpenCode can record is terminal — it stops the loop and
    // waits for the next prompt — including `length` (the output
    // budget ran out) and `content-filter`. Treating those as
    // "still generating" held the running mark for the whole recency
    // window after the model had already stopped.
    turnEndedBySession.set(sessionId, finish !== 'tool-calls');
  } else if (role === 'user' || (shape.contentInRow && role === 'compaction')) {
    // A prompt or explicitly running compaction starts work. Completed/failed
    // compactions are excluded above; they are not conversation terminals.
    turnEndedBySession.set(sessionId, false);
  } else if (role === 'idle') {
    // The turn loop has stopped, including after a tool-calls pause.
    turnEndedBySession.set(sessionId, true);
  }
}

// ---------------------------------------------------------------------------
// Session metadata (for the list-row timestamps + title)
// ---------------------------------------------------------------------------
const QUERY_CHUNK_SIZE = 400;

function readMessageActivity(db, shape, ids) {
  const lastMessageBySession = new Map();
  const turnEndedBySession = new Map();
  if (!ids.length) return { lastMessageBySession, turnEndedBySession };
  const columns = shape.messageColumns || tableColumns(db, shape.messageTable);
  const notNullColumns = shape.messageNotNullColumns || new Set();
  if (!columns.has('session_id') || !columns.has('data') || (shape.contentInRow && !columns.has('type'))) {
    return { lastMessageBySession, turnEndedBySession };
  }

  const createdMs = createdMsExpr(columns);
  // Settings selections are persisted messages in v2, but do not represent new
  // work and must not renew the running window of an otherwise idle session.
  const activityFilter = shape.contentInRow
    ? "AND type NOT IN ('model-switched', 'agent-switched', 'location-switched')" : '';

  // Real OpenCode schemas index (session_id, time_created, id) with time_created
  // NOT NULL (matching $.time.created). Stepping backward with LIMIT 1 avoids
  // scanning and JSON-parsing every historical message blob in multi-GB DBs.
  const canUseTimeIndex = columns.has('time_created')
    && notNullColumns.has('time_created')
    && hasLeadingOrderIndex(db, shape.messageTable, ['session_id', 'time_created']);
  if (canUseTimeIndex) {
    const latestMessageStmt = db.prepare(`SELECT ${createdMs} AS lastMessageMs
                                          FROM ${shape.messageTable}
                                          WHERE session_id = ?
                                            ${activityFilter}
                                          ORDER BY time_created DESC
                                          LIMIT 1`);
    for (const id of ids) {
      const row = latestMessageStmt.get(id);
      if (row) lastMessageBySession.set(String(id), row.lastMessageMs);
    }
  } else {
    for (let offset = 0; offset < ids.length; offset += QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(offset, offset + QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const messageSql = `SELECT session_id AS sessionId,
                                 MAX(${createdMs}) AS lastMessageMs
                          FROM ${shape.messageTable}
                          WHERE session_id IN (${placeholders})
                            ${activityFilter}
                          GROUP BY session_id`;
      for (const row of db.prepare(messageSql).all(...chunk)) {
        lastMessageBySession.set(String(row.sessionId), row.lastMessageMs);
      }
    }
  }

  // v2's durable seq, not the clock or message id, defines conversation order.
  // Non-boundary messages leave the last real boundary intact. An unfinished
  // assistant or running manual compaction clears a prior idle without a prompt.
  const canUseSeqBoundaryIndex = shape.contentInRow
    && columns.has('seq')
    && hasLeadingOrderIndex(db, shape.messageTable, ['session_id', 'seq']);
  const canUseLegacyBoundaryIndex = !shape.contentInRow
    && canUseTimeIndex
    && columns.has('id')
    && hasLeadingOrderIndex(db, shape.messageTable, ['session_id', 'time_created', 'id']);

  if (canUseSeqBoundaryIndex) {
    // Evaluate `type` before `json_valid(data)` / `json_extract()` so trailing
    // non-boundary rows never decode large JSON payloads.
    const latestBoundaryStmt = db.prepare(`SELECT ${shape.role} AS role,
                                                  CASE WHEN json_valid(data) THEN json_extract(data,'$.finish') END AS finish
                                           FROM ${shape.messageTable}
                                           WHERE session_id = ?
                                             AND CASE
                                               WHEN type IN ('user', 'assistant', 'idle') THEN json_valid(data)
                                               WHEN type = 'compaction' THEN CASE WHEN json_valid(data) THEN json_extract(data,'$.status') = 'running' ELSE 0 END
                                               ELSE 0
                                             END
                                           ORDER BY seq DESC
                                           LIMIT 1`);
    for (const id of ids) {
      const row = latestBoundaryStmt.get(id);
      if (row) applyTurnBoundary(turnEndedBySession, shape, String(id), row.role, row.finish);
    }
  } else if (canUseLegacyBoundaryIndex) {
    const latestBoundaryStmt = db.prepare(`SELECT ${shape.role} AS role,
                                                  json_extract(data,'$.finish') AS finish
                                           FROM ${shape.messageTable}
                                           WHERE session_id = ?
                                             AND json_valid(data)
                                           ORDER BY time_created DESC, id DESC
                                           LIMIT 1`);
    for (const id of ids) {
      const row = latestBoundaryStmt.get(id);
      if (row) applyTurnBoundary(turnEndedBySession, shape, String(id), row.role, row.finish);
    }
  } else {
    const orderId = columns.has('id') ? 'id' : 'rowid';
    const order = shape.contentInRow && columns.has('seq') ? 'seq DESC' : `${createdMs} DESC, ${orderId} DESC`;
    const boundaryFilter = shape.contentInRow
      ? "AND (type IN ('user', 'assistant', 'idle') OR (type = 'compaction' AND json_extract(data,'$.status') = 'running'))" : '';
    for (let offset = 0; offset < ids.length; offset += QUERY_CHUNK_SIZE) {
      const chunk = ids.slice(offset, offset + QUERY_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const finishSql = `SELECT sessionId, role, finish FROM (
                           SELECT session_id AS sessionId,
                                  ${shape.role} AS role,
                                  json_extract(data,'$.finish') AS finish,
                                  ROW_NUMBER() OVER (
                                    PARTITION BY session_id
                                    ORDER BY ${order}
                                  ) AS rank
                           FROM ${shape.messageTable}
                           WHERE session_id IN (${placeholders})
                             AND json_valid(data)
                             ${boundaryFilter}
                         ) WHERE rank = 1`;
      for (const row of db.prepare(finishSql).all(...chunk)) {
        applyTurnBoundary(turnEndedBySession, shape, String(row.sessionId), row.role, row.finish);
      }
    }
  }
  return { lastMessageBySession, turnEndedBySession };
}

const OPENCODE_META_CACHE_MAX = 64;
const openCodeMetaCache = new Map();

function readHeaderHex(filePath, offset, length) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytes = fs.readSync(fd, buf, 0, length, offset);
    return bytes === length ? buf.toString('hex') : null;
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function dbStamp(dbPath) {
  let dbStat;
  try { dbStat = fs.statSync(dbPath, { bigint: true }); } catch (_) { return null; }
  // SQLite header bytes 24..27 hold the 32-bit file change counter, which
  // increments on main-DB writes even when size and coarse mtime are unchanged.
  const changeCounter = dbStat.size >= 28n ? readHeaderHex(dbPath, 24, 4) : '';
  if (changeCounter === null) return null;
  let walKey = '0:0:0:';
  try {
    const walPath = `${dbPath}-wal`;
    const walStat = fs.statSync(walPath, { bigint: true });
    if (walStat.size > 0n) {
      // WAL header bytes 16..23 hold salt-1 and salt-2, which rotate on reset.
      const walSalt = walStat.size >= 24n ? readHeaderHex(walPath, 16, 8) : '';
      if (walSalt === null) return null;
      walKey = `${walStat.ino}:${walStat.size}:${walStat.mtimeNs}:${walSalt}`;
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') return null;
  }
  return `${dbStat.ino}:${dbStat.size}:${dbStat.mtimeNs}:${changeCounter}|${walKey}`;
}

function rememberDbCacheEntry(metaCache, dbPath, entry) {
  metaCache.delete(dbPath);
  metaCache.set(dbPath, entry);
  while (metaCache.size > OPENCODE_META_CACHE_MAX) {
    metaCache.delete(metaCache.keys().next().value);
  }
}

function readSessionMeta(sessionIds, deps = {}) {
  const ids = Array.from(new Set(Array.from(sessionIds || []).filter(Boolean).map(String)));
  const out = new Map();
  if (ids.length === 0) return out;
  const sqliteMod = resolveSqlite(deps);
  if (!sqliteMod) return out;

  const paths = resolvePaths(deps);
  const metaCache = deps.metaCache instanceof Map ? deps.metaCache : openCodeMetaCache;
  const useCache = deps.cache !== false && (deps.metaCache instanceof Map || deps.sqlite === undefined || deps.sqlite === sqlite);

  for (const dbPath of paths) {
    const remaining = ids.filter((id) => !out.has(id));
    if (remaining.length === 0) break;

    let stamp = null;
    let cachedEntry = null;
    let queryIds = remaining;
    if (useCache) {
      stamp = dbStamp(dbPath);
      if (!stamp) metaCache.delete(dbPath);
      const existing = stamp ? metaCache.get(dbPath) : null;
      if (existing && existing.stamp === stamp) {
        rememberDbCacheEntry(metaCache, dbPath, existing);
        cachedEntry = existing;
        queryIds = [];
        for (const id of remaining) {
          if (existing.rows.has(id)) {
            out.set(id, { ...existing.rows.get(id) });
          } else if (!existing.misses.has(id)) {
            queryIds.push(id);
          }
        }
        if (queryIds.length === 0) continue;
      }
    }

    let db;
    const foundInDb = new Map();
    try {
      db = openDb(dbPath, sqliteMod);
      const shapes = openCodeShapes(db);
      for (const shape of shapes) {
        const missing = queryIds.filter((id) => !foundInDb.has(id));
        if (missing.length === 0) break;
        const columns = shape.sessionColumns;
        const title = columns.has('title') ? "COALESCE(title,'')" : "''";
        const directory = columns.has('directory') ? "COALESCE(directory,'')" : "''";
        const created = columns.has('time_created') ? 'time_created' : 'NULL';
        const parentId = columns.has('parent_id') ? "COALESCE(parent_id,'')" : "''";
        const sessionRows = [];
        for (let offset = 0; offset < missing.length; offset += QUERY_CHUNK_SIZE) {
          const chunk = missing.slice(offset, offset + QUERY_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(',');
          const sql = `SELECT id, ${title} AS title, ${directory} AS directory, ${created} AS created, ${parentId} AS parentId
                       FROM ${shape.sessionTable} WHERE id IN (${placeholders})`;
          for (const r of db.prepare(sql).all(...chunk)) {
            if (!foundInDb.has(String(r.id))) sessionRows.push(r);
          }
        }
        if (sessionRows.length === 0) continue;
        const matchedIds = sessionRows.map((r) => String(r.id));
        const { lastMessageBySession, turnEndedBySession } = readMessageActivity(db, shape, matchedIds);
        for (const r of sessionRows) {
          const id = String(r.id);
          if (foundInDb.has(id)) continue;
          const startedAt = isoFromMs(r.created);
          // session.time_updated can change for metadata/background work. Only a
          // persisted message is real usage activity; a message-less session
          // falls back to its creation time instead of masquerading as recent.
          const lastUsedAt = isoFromMs(lastMessageBySession.get(id)) || startedAt;
          const meta = { startedAt, lastUsedAt, title: String(r.title || '') };
          if (r.directory) meta.projectPath = String(r.directory);
          const parentSessionId = String(r.parentId || '').trim();
          if (parentSessionId && parentSessionId !== id) meta.parentSessionId = parentSessionId;
          // A completion ends the turn and a waiting prompt clears one; a
          // `tool-calls` pause is still work in progress (a `false`), and a session
          // whose newest row states nothing is left without evidence rather than
          // guessed at.
          const ended = turnEndedBySession.get(id);
          if (ended !== undefined) meta.turnEnded = ended;
          foundInDb.set(id, meta);
        }
      }
      for (const [id, meta] of foundInDb) out.set(id, meta);
      if (useCache && stamp) {
        const entry = cachedEntry || { stamp, rows: new Map(), misses: new Set() };
        for (const id of queryIds) {
          const meta = foundInDb.get(id);
          if (meta) {
            entry.rows.set(id, { ...meta });
            entry.misses.delete(id);
          } else {
            entry.misses.add(id);
          }
        }
        rememberDbCacheEntry(metaCache, dbPath, entry);
      }
    } catch (_) {
      // Skip unreadable databases without poisoning or mutating the cache.
    } finally {
      if (db) { try { db.close(); } catch (_) {} }
    }
  }
  return out;
}

function readSessionMetaForHome(sessionIds, home, deps = {}) {
  const env = deps.env || process.env;
  const scopedEnv = {
    ...env,
    OPENCODE_DB: '',
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    HOME: home,
    USERPROFILE: home
  };
  return readSessionMeta(sessionIds, { ...deps, dbPaths: discoverDbPaths(scopedEnv) });
}

function resolveSessionMetadata(sessionIds, context) {
  const { deps, home, projectIdentity, resolveProjects } = context;
  const readMetadata = deps.readOpencodeMeta || (deps.scopedHome
    ? (ids) => readSessionMetaForHome(ids, home, deps.opencodeDeps)
    : (ids) => readSessionMeta(ids, deps.opencodeDeps));
  const result = new Map();
  for (const [sessionId, meta] of readMetadata(sessionIds)) {
    const startedAt = meta.startedAt || '';
    const lastUsedAt = meta.lastUsedAt || startedAt;
    const identity = resolveProjects ? projectIdentity(meta.projectPath) : {};
    const title = String(meta.title || '').trim();
    const rawParentId = String(meta.parentSessionId || '').trim();
    const parentSessionId = rawParentId && rawParentId !== sessionId ? rawParentId : '';
    if (startedAt || lastUsedAt || identity.projectId || title || parentSessionId) {
      result.set(sessionId, {
        startedAt,
        lastUsedAt,
        ...identity,
        title,
        ...(parentSessionId ? { parentSessionId } : {}),
        // Forwarded in both directions: `false` is evidence of an active turn
        // and has to reach the merge to clear a `true` from an earlier tick.
        ...(meta.turnEnded === undefined ? {} : { turnEnded: meta.turnEnded === true })
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Session detail events (neutral shape consumed by sessionDetail.js)
// ---------------------------------------------------------------------------
const USAGE_COLUMNS_SQL =
  `json_extract(data,'$.cost')             AS cost,
          json_extract(data,'$.tokens.input')     AS tInput,
          json_extract(data,'$.tokens.output')    AS tOutput,
          json_extract(data,'$.tokens.reasoning') AS tReasoning,
          json_extract(data,'$.tokens.cache.read')  AS tCacheRead,
          json_extract(data,'$.tokens.cache.write') AS tCacheWrite`;

const MESSAGES_SQL =
  `SELECT id,
          CAST(COALESCE(json_extract(data,'$.time.created'), time_created) AS INTEGER) AS createdMs,
          json_extract(data,'$.role') AS role,
          ${USAGE_COLUMNS_SQL}
   FROM message
   WHERE session_id = ? AND json_valid(data)
   ORDER BY createdMs ASC, id ASC`;

const PARTS_SQL =
  `SELECT message_id AS messageId,
          json_extract(data,'$.type') AS type,
          json_extract(data,'$.text') AS text,
          json_extract(data,'$.tool') AS tool
   FROM part
   WHERE session_id = ? AND json_valid(data)
   ORDER BY time_created ASC, id ASC`;

// Project before crossing into JS: tool output, reasoning and answer text are
// unused by Session Detail and can dwarf the usage and tool names it needs.
const CURRENT_MESSAGES_SQL =
  `SELECT id,
          CAST(COALESCE(json_extract(data,'$.time.created'), time_created) AS INTEGER) AS createdMs,
          type AS role,
          json_type(data) AS payloadType,
          CASE WHEN type = 'user' THEN json_extract(data,'$.text') END AS text,
          ${USAGE_COLUMNS_SQL},
          (json_extract(data,'$.tokens') IS NOT NULL OR json_extract(data,'$.cost') IS NOT NULL) AS hasUsage,
          CASE WHEN type = 'assistant' THEN (
            SELECT json_group_array(json_extract(item.value,'$.name'))
            FROM json_each(CASE WHEN json_type(session_message.data,'$.content') = 'array'
              THEN json_extract(session_message.data,'$.content') ELSE '[]' END) AS item
            WHERE CASE WHEN item.type = 'object' THEN json_extract(item.value,'$.type') = 'tool' ELSE 0 END
          ) ELSE '[]' END AS toolsJson
   FROM session_message
   WHERE session_id = ? AND json_valid(data)
   ORDER BY seq ASC`;

function mapTokens(r) {
  const input = num(r.tInput);
  const output = num(r.tOutput);
  const reasoning = num(r.tReasoning);
  const cacheRead = num(r.tCacheRead);
  const cacheWrite = num(r.tCacheWrite);
  // Match how tokscale totals a session: input + output + cacheRead + cacheWrite. OpenCode's
  // stored `tokens.total` ADDS reasoning on top of that, so trusting it over-counts vs the
  // session card. Keep reasoning informational only — same convention as Claude/Codex.
  const total = input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, reasoning, total };
}

function readMigratedUsage(db, sessionId) {
  const supplements = new Map();
  const columns = tableColumns(db, 'message');
  if (!['id', 'session_id', 'data', 'time_created'].every((column) => columns.has(column))) return supplements;
  const partColumns = tableColumns(db, 'part');
  const currentId = `(SELECT current.id FROM session_message AS current
                     WHERE current.session_id = message.session_id AND current.id = message.id)`;
  const compactionId = `(SELECT current.id FROM session_message AS current
                        WHERE current.session_id = message.session_id AND current.type = 'compaction'
                          AND current.id = json_extract(message.data,'$.parentID'))`;
  const hasParts = ['message_id', 'session_id', 'data'].every((column) => partColumns.has(column));
  const parentHasPart = (type) => hasParts
    ? `EXISTS (SELECT 1 FROM message AS parent JOIN part ON part.message_id = parent.id AND part.session_id = parent.session_id
                  WHERE parent.session_id = message.session_id AND parent.id = json_extract(message.data,'$.parentID')
                    AND json_valid(parent.data) AND json_extract(parent.data,'$.role') = 'user'
                    AND json_valid(part.data) AND json_extract(part.data,'$.type') = '${type}')` : '0';
  const isSummary = `(json_extract(data,'$.summary') = 1 AND (${compactionId} IS NOT NULL OR ${parentHasPart('compaction')}))`;
  const isSubtask = hasParts
    ? `(${parentHasPart('subtask')} AND EXISTS (SELECT 1 FROM part AS owned
         WHERE owned.session_id = message.session_id AND owned.message_id = message.id AND json_valid(owned.data)
           AND json_extract(owned.data,'$.type') = 'tool' AND json_extract(owned.data,'$.tool') = 'task'))` : '0';
  const tools = hasParts
    ? `(SELECT json_group_array(json_extract(owned.data,'$.tool')) FROM part AS owned
        WHERE owned.session_id = message.session_id AND owned.message_id = message.id AND json_valid(owned.data)
          AND json_extract(owned.data,'$.type') = 'tool')` : "'[]'";
  const rows = db.prepare(`SELECT id, time_created AS orderMs, json_extract(data,'$.parentID') AS parentId,
                                 ${currentId} AS currentId, ${compactionId} AS compactionId,
                                 CASE WHEN ${isSummary} THEN 'compaction-summary' END AS type,
                                 CASE WHEN ${currentId} IS NULL THEN ${tools} ELSE '[]' END AS toolsJson,
                                 ${createdMsExpr(columns)} AS createdMs, ${USAGE_COLUMNS_SQL}
                          FROM message
                          WHERE session_id = ? AND json_valid(data)
                            AND (${currentId} IS NOT NULL OR (
                              json_extract(data,'$.role') = 'assistant' AND (${isSummary} OR ${isSubtask})))`).iterate(sessionId);
  const entries = [];
  try {
    for (const row of rows) entries.push(row);
  } finally {
    rows.return();
  }
  // Match upstream transformSession's stored-time/id order, including its JS
  // localeCompare tie-break. Failed/incomplete compactions and task assistants
  // have no new row: place their usage after the last surviving legacy id, without
  // reordering v2 seq or fabricating seq from clocks. A legacy-only prefix stays
  // ahead of messages appended after migration, even when no old id survived.
  entries.sort((a, b) => a.orderMs - b.orderMs || a.id.localeCompare(b.id));
  let anchor = null;
  for (const row of entries) {
    if (row.currentId) { anchor = row.currentId; continue; }
    const position = (row.type === 'compaction-summary' && row.compactionId) || anchor;
    if (!supplements.has(position)) supplements.set(position, []);
    supplements.get(position).push({ ...row, role: 'assistant' });
  }
  return supplements;
}

function readSessionEventsCurrent(db, sessionId) {
  const supplements = readMigratedUsage(db, sessionId);
  const rows = db.prepare(CURRENT_MESSAGES_SQL).iterate(sessionId);
  let found = false;
  const messages = [...(supplements.get(null) || [])];
  const parts = [];
  try {
    for (const row of rows) {
      found = true;
      if (!['object', 'array'].includes(row.payloadType)) continue;
      if (row.role === 'user') {
        if (typeof row.text === 'string' && row.text) parts.push({ messageId: row.id, type: 'text', text: row.text });
        messages.push(row);
      } else if (row.role === 'assistant') {
        messages.push(row);
      } else if (row.role === 'compaction') {
        // Native compactions may already carry the omitted summary's usage.
        if (row.hasUsage) messages.push({ ...row, role: 'assistant', type: 'compaction-summary' });
      }
      for (const supplement of supplements.get(row.id) || []) {
        if (row.role === 'compaction' && row.hasUsage && supplement.type === 'compaction-summary' && supplement.parentId === row.id) continue;
        messages.push(supplement);
      }
    }
  } finally {
    rows.return();
  }
  for (const message of messages) {
    for (const tool of JSON.parse(message.toolsJson || '[]')) {
      if (tool) parts.push({ messageId: message.id, type: 'tool', tool });
    }
  }
  return found ? { messages, parts } : null;
}

// The legacy shape keeps the role and token counts in the message payload and the
// prompt/answer text in separate `part` rows.
function readSessionEventsLegacy(db, sessionId) {
  const messages = db.prepare(MESSAGES_SQL).all(sessionId);
  if (messages.length === 0) return null;
  return { messages, parts: db.prepare(PARTS_SQL).all(sessionId) };
}

function buildEvents(messages, parts) {
  const textByMessage = new Map();
  const toolsByMessage = new Map();
  for (const p of parts) {
    if (p.type === 'text' && p.text) {
      if (!textByMessage.has(p.messageId)) textByMessage.set(p.messageId, []);
      textByMessage.get(p.messageId).push(String(p.text));
    } else if (p.type === 'tool' && p.tool) {
      if (!toolsByMessage.has(p.messageId)) toolsByMessage.set(p.messageId, []);
      toolsByMessage.get(p.messageId).push(String(p.tool));
    }
  }

  const events = [];
  let sessionCost = 0;
  for (const m of messages) {
    const timestamp = isoFromMs(m.createdMs);
    if (m.role === 'user') {
      // Each user message is one exchange boundary (even with empty text).
      const text = cleanText((textByMessage.get(m.id) || []).join(' '));
      events.push({ kind: 'prompt', timestamp, text });
    } else if (m.role === 'assistant') {
      const cost = num(m.cost);
      sessionCost += cost;
      const tools = Array.from(new Set(toolsByMessage.get(m.id) || []));
      events.push({ kind: 'turn', ...(m.type ? { type: m.type } : {}), timestamp, tokens: mapTokens(m), tools, cost });
    }
  }
  return { events, sessionCost };
}

function readSessionEvents(sessionId, deps = {}) {
  const empty = { found: false, events: [], sessionCost: 0 };
  const id = String(sessionId || '');
  if (!id) return empty;
  const sqliteMod = resolveSqlite(deps);
  if (!sqliteMod) return empty;

  for (const dbPath of resolvePaths(deps)) {
    let db;
    try {
      db = openDb(dbPath, sqliteMod);
      // Reconcile both shapes from one read snapshot while OpenCode appends.
      // Closing this read-only connection also ends the transaction.
      db.exec('BEGIN');
      for (const shape of openCodeShapes(db)) {
        if (!shape.readsMessages) continue;
        const transcript = shape.contentInRow
          ? readSessionEventsCurrent(db, id)
          : readSessionEventsLegacy(db, id);
        if (!transcript) continue;
        const { events, sessionCost } = buildEvents(transcript.messages, transcript.parts);
        return { found: true, events, sessionCost };
      }
    } catch (_) { /* skip unreadable db */ } finally {
      if (db) { try { db.close(); } catch (_) {} }
    }
  }
  return empty;
}

module.exports = { readSessionMeta, readSessionMetaForHome, readSessionEvents, resolveSessionMetadata };
