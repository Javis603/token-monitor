'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { antigravityDataRoots } = require('./selfSync');
const { discoverAntigravityAcpPaths } = require('./acpPaths');
const { additionalAntigravityExtensionDirs, antigravityCliDataDir } = require('../../clientSources');
const { readT3SessionRelationResult } = require('../../t3/sessionMetadata');
const { RUNNING_WINDOW_MS } = require('../../sessionLive');
const { normalizeSessionContext } = require('../../sessionContext');
const { cliContextPath, readCliContext } = require('./cliContext');
const { PLANNER_RESPONSE, resolveConversationDbs } = require('./sessionDetail');
const { openDb } = require('../../sqliteReadOnly');
const { hashKey } = require('../../hashKey');

// Deferred like cursor: importing this resolver must not emit Node's
// experimental node:sqlite warning for collectors that never see an Antigravity row.
let defaultSqlite;
function resolveSqlite(deps = {}) {
  if (deps?.sqlite !== undefined) return deps.sqlite;
  if (defaultSqlite === undefined) {
    try { defaultSqlite = require('node:sqlite'); } catch (_) { defaultSqlite = null; }
  }
  return defaultSqlite;
}

const titleCache = new Map();
const recentTurnCache = new Map();
const conversationTurnCache = new Map();
const STEP_DONE = 3;

function fileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    return error.code === 'ENOENT' ? '' : null;
  }
}

function databaseStamp(dbPath) {
  const main = fileStamp(dbPath);
  return main ? `${main}|${fileStamp(`${dbPath}-wal`)}` : main;
}

const TITLE_MAX_CODE_POINTS = 96;
// Antigravity stores side-question titles in the parent conversation's
// `conversation_summaries.raw_summary` blob (`CascadeTrajectorySummary`):
// field #15 embeds the parent annotation (`ConversationAnnotation`), which
// holds repeated field #18 entries for `map<string, string> side_question_titles`
// (entry field #1 = side-question conversation id, field #2 = title).
// Cap blob decoding at 16 MiB to guard against oversized or corrupt rows.
const MAX_RAW_SUMMARY_BYTES = 16 * 1024 * 1024;
const ANNOTATION_FIELD = 15;
const SIDE_QUESTION_TITLE_FIELD = 18;
const MAP_ENTRY_KEY_FIELD = 1;
const MAP_ENTRY_VALUE_FIELD = 2;

function cleanTitle(value) {
  return typeof value === 'string'
    ? [...value.replace(/\s+/g, ' ').trim()].slice(0, TITLE_MAX_CODE_POINTS).join('')
    : '';
}

function readProtoVarint(bytes, offset) {
  let value = 0n;
  for (let shift = 0n; offset < bytes.length && shift <= 63n; shift += 7n) {
    const byte = bytes[offset++];
    if (shift === 63n && byte > 1) return null;
    value |= BigInt(byte & 127) << shift;
    if (byte < 128) return { value, offset };
  }
  return null;
}

// Preserve repeated length-delimited fields in order instead of collapsing into
// a first-wins Map: protobuf encodes each `map<string, string>` entry as a
// repeated #18 submessage and allows repeated #15 annotation submessages to
// merge. Any truncated, >64-bit, or unsupported wire type fails closed with
// null so malformed blobs never yield partial garbage.
function readProtoFields(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  const fields = [];
  if (bytes.length === 0) return fields;
  let offset = 0;
  while (offset < bytes.length) {
    const key = readProtoVarint(bytes, offset);
    if (!key) return null;
    const number = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    offset = key.offset;
    if (number < 1 || number > 0x1fffffff) return null;
    if (wire === 0) {
      const value = readProtoVarint(bytes, offset);
      if (!value) return null;
      offset = value.offset;
    } else if (wire === 2) {
      const size = readProtoVarint(bytes, offset);
      if (!size || size.value > BigInt(bytes.length - size.offset)) return null;
      const length = Number(size.value);
      offset = size.offset;
      fields.push({ number, value: bytes.subarray(offset, offset + length) });
      offset += length;
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4;
      if (width > bytes.length - offset) return null;
      offset += width;
    } else {
      return null;
    }
  }
  return fields;
}

// Return Map<sideConversationId, title> from a parent row's `raw_summary`.
// Titles are read via primary-key lookups (`conversation_parents` -> parent
// `conversation_summaries`) rather than `conversations_fts`, because querying
// FTS5 by unindexed `conversation_id` forces a full virtual-table scan while
// `raw_summary` stays in sync on UI renames.
function extractSideQuestionTitles(rawSummary) {
  const titles = new Map();
  if (!(rawSummary instanceof Uint8Array) || rawSummary.length === 0 || rawSummary.length > MAX_RAW_SUMMARY_BYTES) {
    return titles;
  }
  const topFields = readProtoFields(rawSummary);
  if (!topFields) return new Map();
  for (const topField of topFields) {
    if (topField.number !== ANNOTATION_FIELD) continue;
    const annotationFields = readProtoFields(topField.value);
    if (!annotationFields) return new Map();
    for (const annotationField of annotationFields) {
      if (annotationField.number !== SIDE_QUESTION_TITLE_FIELD) continue;
      const entryFields = readProtoFields(annotationField.value);
      if (!entryFields) return new Map();
      let key = '';
      let title = '';
      for (const entryField of entryFields) {
        if (entryField.number === MAP_ENTRY_KEY_FIELD) key = Buffer.from(entryField.value).toString('utf8').trim();
        else if (entryField.number === MAP_ENTRY_VALUE_FIELD) title = Buffer.from(entryField.value).toString('utf8');
      }
      if (key) titles.set(key, title);
    }
  }
  return titles;
}

function antigravityConversationSummaryCandidates({ home = os.homedir(), env = process.env, useEnvRoot = true, antigravityAcpPaths } = {}) {
  const candidates = [];
  const explicit = typeof env.ANTIGRAVITY_HOME === 'string' ? env.ANTIGRAVITY_HOME.trim() : '';
  if (explicit) {
    candidates.push(path.join(explicit, 'conversation_summaries.db'));
  }
  const explicitData = typeof env.ANTIGRAVITY_DATA_DIR === 'string' ? env.ANTIGRAVITY_DATA_DIR.trim() : '';
  if (explicitData) {
    candidates.push(path.join(explicitData, 'conversation_summaries.db'));
  }
  for (const root of antigravityDataRoots(home)) {
    candidates.push(path.join(root, 'conversation_summaries.db'));
  }
  candidates.push(path.join(path.dirname(antigravityCliDataDir({ homeDir: home, env, useEnvRoot })), 'conversation_summaries.db'));
  for (const dir of additionalAntigravityExtensionDirs({ homeDir: home, env, useEnvRoot })) {
    candidates.push(path.join(path.dirname(dir), 'conversation_summaries.db'));
  }
  const acpDirs = Array.isArray(antigravityAcpPaths)
    ? antigravityAcpPaths
    : discoverAntigravityAcpPaths({ homeDir: home, env, useEnvRoot });
  for (const dir of acpDirs) {
    candidates.push(path.join(path.dirname(dir), 'conversation_summaries.db'));
  }
  return [...new Set(candidates)];
}

function projectFromWorkspaceUris(workspaceUris, context) {
  if (!context?.resolveProjects || typeof context?.projectIdentity !== 'function') return null;
  if (!workspaceUris) return null;
  let uris;
  try {
    uris = typeof workspaceUris === 'string' ? JSON.parse(workspaceUris) : workspaceUris;
  } catch (_) {
    return null;
  }
  if (!Array.isArray(uris) || uris.length === 0) return null;
  const windows = !context.deps?.scopedHome && (context.deps?.platform || process.platform) === 'win32';
  for (const uriStr of uris) {
    if (typeof uriStr !== 'string' || !uriStr.trim()) continue;
    try {
      const parsedUrl = new URL(uriStr);
      let localPath = '';
      if (parsedUrl.protocol === 'file:') {
        localPath = fileURLToPath(parsedUrl, { windows });
      }
      if (localPath) {
        return context.projectIdentity(localPath);
      }
    } catch (_) {}
  }
  return null;
}

function hasWorkspaceUrisValue(workspaceUris) {
  if (!workspaceUris) return false;
  if (Array.isArray(workspaceUris)) return workspaceUris.length > 0;
  const trimmed = String(workspaceUris).trim();
  return Boolean(trimmed && trimmed !== '[]');
}

function projectFromSummaryRow(row, context) {
  const fromUri = projectFromWorkspaceUris(row?.workspace_uris, context);
  if (fromUri) return fromUri;
  if (!context?.resolveProjects) return null;
  const label = typeof row?.project_name === 'string' ? row.project_name.trim().normalize('NFC') : '';
  if (!label) return null;
  const projectIdRaw = typeof row?.project_id === 'string' ? row.project_id.trim() : '';
  const keySource = projectIdRaw
    ? `antigravity-project:${projectIdRaw}`
    : `antigravity-project-name:${label.toLowerCase()}`;
  return { projectId: hashKey('project', keySource), projectLabel: label };
}

function catalogTime(value) {
  // Use ISO parsing for SQLite's space-separated timestamps. V8 otherwise
  // interprets the year-0001 sentinel as 2001.
  return typeof value === 'string' ? Date.parse(value.replace(' ', 'T')) : NaN;
}

function readTurn(row) {
  const inputAt = catalogTime(row.last_user_input_time);
  if (row.status === 'CASCADE_RUN_STATUS_RUNNING') {
    return { turnEnded: false, inputAt: inputAt > 0 ? inputAt : 0 };
  }
  // The catalog also contains idle conversations that have never had a local
  // turn. Antigravity stores a year-1 timestamp when it has no user input.
  if (row.status === 'CASCADE_RUN_STATUS_IDLE' && row.not_fully_idle === 0 && inputAt > 0) {
    return { turnEnded: true, inputAt };
  }
  return null;
}

function rememberTurn(turns, id, turn) {
  if (turn && turn.inputAt > (turns.get(id)?.inputAt ?? -1)) turns.set(id, turn);
}

function canReadTurns(dbPath) {
  return path.basename(path.dirname(dbPath)) !== 'antigravity-backup';
}

// Anchored scans only reload today's usage. A resumed conversation can still
// have all its tokens in earlier days, so query running rows and recent idle updates
// instead of looking up every historical session on each watch tick.
function readRecentTurns(home, deps, now) {
  const turns = new Map();
  const sqlite = resolveSqlite(deps);
  if (typeof sqlite?.DatabaseSync !== 'function') return turns;
  const since = now - RUNNING_WINDOW_MS;
  for (const dbPath of antigravityConversationSummaryCandidates({ home, env: deps.env, antigravityAcpPaths: deps.antigravityAcpPaths })) {
    if (!canReadTurns(dbPath)) continue;
    const stamp = databaseStamp(dbPath);
    if (!stamp) continue;
    let cached = recentTurnCache.get(dbPath);
    if (cached?.stamp !== stamp || cached.since > since) {
      let db;
      try {
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        const rows = db.prepare(`
          SELECT conversation_id, status, not_fully_idle, last_user_input_time, last_modified_time
          FROM conversation_summaries
          WHERE status = 'CASCADE_RUN_STATUS_RUNNING'
            OR julianday(last_user_input_time) >= julianday(?1)
            OR (status = 'CASCADE_RUN_STATUS_IDLE' AND not_fully_idle = 0
              AND julianday(last_modified_time) >= julianday(?1))
        `).all({ '?1': new Date(since).toISOString() });
        cached = { stamp, since, rows };
        recentTurnCache.set(dbPath, cached);
      } catch (_) {
        // Older schemas and temporarily unreadable catalogs have no reading.
        continue;
      } finally {
        try { db?.close(); } catch (_) { /* A failed read must not fail collection. */ }
      }
    }
    for (const row of cached.rows) {
      const turn = readTurn(row);
      // RUNNING can reach the catalog before either timestamp updates. The
      // displayed state still expires based on the session's activity time.
      if (turn && (!turn.turnEnded || turn.inputAt >= since || catalogTime(row.last_modified_time) >= since)) {
        rememberTurn(turns, row.conversation_id, turn);
      }
    }
  }
  return turns;
}

function readSummaries(dbPath, sqlite, wantedIds) {
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250'); } catch (_) { /* Read-only WAL reads benefit on newer builds. */ }
    const summaries = new Map();
    const misses = new Set();

    let hasTable;
    let columns;
    try {
      hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'").get()
      );
      columns = hasTable
        ? new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((column) => String(column.name)))
        : null;
    } catch (_) {
      return null;
    }
    if (!hasTable) return null;

    // Older schemas may lack subagent, turn or side-question parent data. Detect
    // the tables and columns up front so a transient prepare failure is never
    // read as an older schema.
    let hasParentColumns = false;
    try {
      const hasParentsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'").get()
      );
      if (hasParentsTable) {
        const parentColumns = new Set(
          db.prepare('PRAGMA table_info(conversation_parents)').all().map((column) => String(column.name))
        );
        hasParentColumns = parentColumns.has('conversation_id') && parentColumns.has('parent_id');
      }
    } catch (_) {
      return null;
    }

    const optional = [
      'project_id', 'parent_conversation_id', 'agent_name', 'status', 'not_fully_idle', 'last_user_input_time'
    ].filter((name) => columns.has(name));
    let stmt = null;
    let parentLinkStmt = null;
    let parentSummaryStmt = null;
    try {
      stmt = db.prepare(
        `SELECT ${['title', 'preview', 'workspace_uris', ...optional].join(', ')} FROM conversation_summaries WHERE conversation_id = ?`
      );
      if (hasParentColumns) {
        const parentCols = ['workspace_uris'];
        if (columns.has('project_id')) parentCols.push('project_id');
        if (columns.has('raw_summary')) {
          parentCols.push(`CASE WHEN length(raw_summary) <= ${MAX_RAW_SUMMARY_BYTES} THEN raw_summary END AS raw_summary`);
        }
        const parentSelect = parentCols.join(', ');
        parentLinkStmt = db.prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?');
        parentSummaryStmt = db.prepare(`SELECT ${parentSelect} FROM conversation_summaries WHERE conversation_id = ?`);
      }
    } catch (_) {
      return null;
    }

    // Antigravity Hub projects store `project_id` on `conversation_summaries`
    // with an empty `workspace_uris`, while the display name lives in
    // `conversations_fts.project`. Scan FTS5 lazily at most once per read so
    // per-conversation lookups never trigger repeated full virtual-table scans.
    let ftsProjectLookup = null;
    const resolveFtsProjectName = (conversationId, projectId) => {
      if (ftsProjectLookup === null) {
        ftsProjectLookup = { byConversationId: new Map(), byProjectId: new Map() };
        try {
          const hasFtsTable = Boolean(
            db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversations_fts'").get()
          );
          if (hasFtsTable) {
            const ftsColumns = new Set(
              db.prepare('PRAGMA table_info(conversations_fts)').all().map((column) => String(column.name))
            );
            if (ftsColumns.has('conversation_id') && ftsColumns.has('project')) {
              const ftsRows = db.prepare(
                "SELECT conversation_id, project FROM conversations_fts WHERE project IS NOT NULL AND project != ''"
              ).all();
              for (const ftsRow of ftsRows) {
                const cid = typeof ftsRow?.conversation_id === 'string' ? ftsRow.conversation_id.trim() : '';
                const name = typeof ftsRow?.project === 'string' ? ftsRow.project.trim() : '';
                if (cid && name && !ftsProjectLookup.byConversationId.has(cid)) {
                  ftsProjectLookup.byConversationId.set(cid, name);
                }
              }
              if (columns.has('project_id') && ftsProjectLookup.byConversationId.size > 0) {
                const projectRows = db.prepare(
                  "SELECT conversation_id, project_id FROM conversation_summaries WHERE project_id IS NOT NULL AND project_id != ''"
                ).all();
                for (const pRow of projectRows) {
                  const cid = typeof pRow?.conversation_id === 'string' ? pRow.conversation_id.trim() : '';
                  const pid = typeof pRow?.project_id === 'string' ? pRow.project_id.trim() : '';
                  const name = cid ? ftsProjectLookup.byConversationId.get(cid) : '';
                  if (pid && name && !ftsProjectLookup.byProjectId.has(pid)) {
                    ftsProjectLookup.byProjectId.set(pid, name);
                  }
                }
              }
            }
          }
        } catch (_) {
          // Older schemas or temporarily locked FTS5 tables simply skip fallback.
        }
      }
      const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
      const pid = typeof projectId === 'string' ? projectId.trim() : '';
      return (cid && ftsProjectLookup.byConversationId.get(cid))
        || (pid && ftsProjectLookup.byProjectId.get(pid))
        || '';
    };

    // Cache decoded parent rows for this read so multiple side questions under
    // one parent share a single SQLite lookup and protobuf decode.
    // `parentSummaryStmt` selects only `workspace_uris`, optional `project_id`
    // and bounded `raw_summary`, never parent title, preview, status or turn timestamps.
    const parentCache = new Map();
    for (const id of wantedIds) {
      try {
        const row = stmt.get(id);
        if (!row) {
          const parentRow = parentLinkStmt?.get(id);
          const parentId = typeof parentRow?.parent_id === 'string' ? parentRow.parent_id.trim() : '';
          if (!parentId || parentId === id) {
            misses.add(id);
            continue;
          }
          let parent = parentCache.get(parentId);
          if (parent === undefined) {
            const summary = parentSummaryStmt.get(parentId);
            const parentProjectId = typeof summary?.project_id === 'string' ? summary.project_id.trim() : '';
            const parentProjectName = summary && !hasWorkspaceUrisValue(summary.workspace_uris)
              ? resolveFtsProjectName(parentId, parentProjectId)
              : '';
            parent = summary
              ? {
                workspace_uris: summary.workspace_uris || '',
                project_id: parentProjectId,
                project_name: parentProjectName,
                sideQuestionTitles: extractSideQuestionTitles(summary.raw_summary)
              }
              : null;
            parentCache.set(parentId, parent);
          }
          if (!parent) {
            misses.add(id);
            continue;
          }
          // Side questions (`/btw`) have no conversation_summaries row of their
          // own; attach only their title from the parent annotation and the
          // parent workspace. Leave `parent_conversation_id` unset so side
          // questions stay standalone (like human forks) instead of being
          // grouped under the parent as AI subagents. `fromParentCatalog` keeps
          // resolveSessionMetadata() checking their own conversation DB for turn state.
          summaries.set(id, {
            title: parent.sideQuestionTitles.get(id) || '',
            preview: '',
            workspace_uris: parent.workspace_uris,
            ...(parent.project_id ? { project_id: parent.project_id } : {}),
            ...(parent.project_name ? { project_name: parent.project_name } : {}),
            fromParentCatalog: true
          });
          continue;
        }
        // Cache source fields, not a projection tied to this tick's Projects
        // setting or path platform. Even an empty row is a definitive read.
        if (!hasWorkspaceUrisValue(row.workspace_uris)) {
          const projectName = resolveFtsProjectName(id, row.project_id)
            || resolveFtsProjectName(row.parent_conversation_id, '');
          if (projectName) row.project_name = projectName;
        }
        summaries.set(id, row);
      } catch (_) {
        // A transient failure is neither a hit nor a cached miss; retry next time.
      }
    }
    return { summaries, misses };
  } catch (_) {
    return null;
  } finally {
    try { db?.close(); } catch (_) { /* A failed read must not fail collection. */ }
  }
}

// Side questions (`/btw`) and other trajectories without a catalog row still
// write their own conversation database. Its newest step can prove that the
// turn finished. Every other step stays unknown, so the activity estimate
// remains in charge rather than an inferred open turn. Returns null when the
// database gave no reading at all.
function readConversationTurnEnded(dbPath, sqlite, cache) {
  const stamp = databaseStamp(dbPath);
  if (!stamp) return null;
  const cached = cache.get(dbPath);
  if (cached?.stamp === stamp) return cached.ended;
  let db;
  try {
    db = openDb(dbPath, sqlite);
    const step = db.prepare('SELECT step_type, status FROM steps ORDER BY idx DESC LIMIT 1').get();
    const ended = step?.step_type === PLANNER_RESPONSE && step?.status === STEP_DONE;
    cache.set(dbPath, { stamp, ended });
    return ended;
  } catch (_) {
    // A busy, partial or foreign database has no reading; retry next tick.
    return null;
  } finally {
    try { db?.close(); } catch (_) { /* A failed read must not fail collection. */ }
  }
}

function readUncataloguedTurns(sessionIds, context, sqlite, home, env) {
  const readings = new Map();
  if (typeof sqlite?.DatabaseSync !== 'function') return readings;
  const today = context.periods?.today?.sessions;
  const now = context.now ?? Date.now();
  const cache = context.deps?.antigravityConversationTurnCache || conversationTurnCache;
  for (const sessionId of sessionIds) {
    const lastUsedAt = Date.parse(today?.[`antigravity:${sessionId}`]?.lastUsedAt);
    if (!(now - lastUsedAt <= RUNNING_WINDOW_MS)) continue;
    // Configured recursive scan roots are left to Session Details: walking
    // them on every watch tick would cost far more than the estimate saves.
    // A conversation copied between stores can continue in either copy. Any
    // unfinished copy keeps it open; an unreadable copy cannot vouch for an end.
    const copies = resolveConversationDbs(sessionId, home, env, context.deps?.antigravityAcpPaths)
      .map(dbPath => readConversationTurnEnded(dbPath, sqlite, cache));
    if (copies.includes(false)) readings.set(sessionId, false);
    else if (copies.length > 0 && !copies.includes(null)) readings.set(sessionId, true);
  }
  return readings;
}

function resolveSessionMetadata(sessionIds, context = {}) {
  const result = new Map();
  const sqlite = resolveSqlite(context.deps);

  const home = context.home || os.homedir();
  const env = context.deps?.scopedHome ? {} : (context.deps?.env || process.env);
  const candidates = antigravityConversationSummaryCandidates({
    home,
    env,
    useEnvRoot: !context.deps?.scopedHome,
    antigravityAcpPaths: context.deps?.antigravityAcpPaths
  });
  const cache = context.deps?.antigravityTitleCache || titleCache;
  const unresolved = new Set();
  const unresolvedNativeSources = new Set();
  const priorities = new Map();
  const turns = new Map();
  // Track rows backed directly by `conversation_summaries` separately from
  // `result`: parent-synthesized side-question rows populate `result` for
  // title/project, yet still need `readUncataloguedTurns()` for turn state.
  const directCatalogIds = new Set();
  const sourceFor = key => context.metadata?.get(key)?.catalogTitleSource || context.deps?.catalogTitleSources?.[key];
  const nativeSourceFor = key => {
    const source = sourceFor(key);
    return typeof source === 'string' ? source : source?.native;
  };

  for (const dbPath of candidates) {
    const canReadTurn = canReadTurns(dbPath);
    const stamp = databaseStamp(dbPath);
    let cached = cache.get(dbPath);
    if (!stamp) {
      for (const id of sessionIds) {
        const previouslySelected = nativeSourceFor(`antigravity:${id}`) === dbPath;
        if (previouslySelected) unresolvedNativeSources.add(id);
        if (cached || stamp === null || previouslySelected) unresolved.add(id);
      }
      if (!cached) continue;
    }
    if (stamp && cached?.stamp !== stamp) {
      // Keep the last successful rows while revalidating this fingerprint.
      // A failed row is retried; it never becomes a definitive hit or miss.
      cached = { stamp, summaries: cached?.summaries || new Map(), validatedIds: new Set(), misses: new Set() };
    }

    const wanted = new Set([...sessionIds].filter((id) => !cached.validatedIds.has(id) && !cached.misses.has(id)));
    if (stamp && wanted.size > 0 && typeof sqlite?.DatabaseSync === 'function') {
      const read = readSummaries(dbPath, sqlite, wanted);
      if (read) {
        for (const [id, row] of read.summaries) {
          cached.summaries.set(id, row);
          cached.validatedIds.add(id);
        }
        for (const id of read.misses) {
          // This store's old row is no longer evidence, even if the file
          // disappears or a new fingerprint cannot be read on the next tick.
          if (cached.summaries.has(id)) cached.summaries.set(id, null);
          cached.misses.add(id);
        }
      }
    }
    cache.set(dbPath, cached);

    for (const id of wanted) {
      if (stamp && !cached.validatedIds.has(id) && !cached.misses.has(id)) {
        unresolved.add(id);
        if (nativeSourceFor(`antigravity:${id}`) === dbPath) unresolvedNativeSources.add(id);
      }
    }

    for (const sessionId of sessionIds) {
      const row = cached.summaries.get(sessionId);
      if (cached.misses.has(sessionId)) continue;
      if (!row) continue;
      const validated = stamp && cached.validatedIds.has(sessionId);
      const directRow = row.fromParentCatalog !== true;
      // Pick activity independently of the title. A richer title, backup, or
      // last-known row from an unreadable database never vouches for a turn.
      if (validated && canReadTurn && directRow) {
        rememberTurn(turns, sessionId, readTurn(row));
      }
      const title = cleanTitle(row?.title) || cleanTitle(row?.preview) || cleanTitle(row?.agent_name);
      const key = `antigravity:${sessionId}`;
      const selectedSource = nativeSourceFor(key);
      // Candidate order regains priority only with a validated row. If both
      // reads are stale, keep the source that last supplied the chosen value.
      const priority = (validated ? 2 : 0) + (title ? 4 : 0)
        + (!validated && selectedSource === dbPath ? 1 : 0);
      if (priorities.has(sessionId) && priorities.get(sessionId) >= priority) continue;
      priorities.set(sessionId, priority);
      if (directRow) directCatalogIds.add(sessionId);
      else directCatalogIds.delete(sessionId);
      const identity = projectFromSummaryRow(row, context);
      const parentSessionId = typeof row?.parent_conversation_id === 'string'
        ? row.parent_conversation_id.trim()
        : '';
      result.set(sessionId, {
        catalogOnly: true,
        catalogTitle: title || null,
        catalogProjectResolved: true,
        catalogTitleSource: dbPath,
        ...(title ? { title } : {}),
        ...(parentSessionId && parentSessionId !== sessionId ? { parentSessionId } : {}),
        ...(identity || {})
      });
    }
  }

  // Only sessions whose winning row is not backed directly by
  // `conversation_summaries` (and that have no validated direct turn from
  // another store) reach the conversation database. Checking `!turns.has(id)`
  // keeps a validated direct turn from being overwritten by the fallback read.
  // A later step revokes an earlier completion on rows decorated again in the
  // same scan, so a readable unfinished step is an explicit unknown (null).
  for (const [sessionId, ended] of readUncataloguedTurns(
    [...sessionIds].filter(id => !directCatalogIds.has(id) && !turns.has(id)),
    context, sqlite, home, env
  )) {
    turns.set(sessionId, { turnEnded: ended || null, inputAt: 0 });
  }

  const { facts: t3Relations, status: t3Status, completedStores, ambiguous, ownershipComplete } = readT3SessionRelationResult(sessionIds, {
    ...context.deps,
    includeAntigravityTitles: true,
    includeAntigravityContext: !context.deps?.scopedHome,
    includeOwnershipStatus: true,
    homeDir: home,
    useEnvRoot: !context.deps?.scopedHome
  });
  const cliReadings = readCliContext(sqlite, cliContextPath({ homeDir: home, env }), sessionIds, context.now ?? Date.now());
  for (const sessionId of sessionIds) {
    const key = `antigravity:${sessionId}`;
    const previous = context.metadata?.get(key);
    const anchored = context.deps?.t3Titles?.[key];
    const retained = previous && Object.prototype.hasOwnProperty.call(previous, 'catalogTitle')
      ? previous.catalogTitle : anchored;
    const previousT3Store = sourceFor(key)?.t3;
    const hasAnchoredProject = Boolean(context.deps?.catalogProjects?.today?.[key]);
    if (result.get(sessionId)?.catalogTitle === null && unresolved.has(sessionId) && retained
      && !previousT3Store) {
      const meta = result.get(sessionId);
      meta.catalogTitle = retained;
      meta.title = retained;
      delete meta.catalogProjectResolved;
      delete meta.catalogTitleSource;
      delete meta.projectId;
      delete meta.projectLabel;
    }
    if (!result.has(sessionId)) {
      // A successful missing-row query can revoke a persisted override even
      // on a cold cache. Check all candidate stores before deciding absence.
      const confirmedMissing = !unresolved.has(sessionId) && candidates.some((dbPath) => cache.get(dbPath)?.misses.has(sessionId));
      const knownSummary = candidates.some((dbPath) => cache.get(dbPath)?.summaries.has(sessionId));
      if (confirmedMissing && (retained !== undefined || hasAnchoredProject || knownSummary)) {
        for (const dbPath of candidates) {
          const cached = cache.get(dbPath);
          if (cached?.misses.has(sessionId)) cached.summaries.set(sessionId, null);
        }
        result.set(sessionId, { catalogOnly: true, catalogTitle: null, catalogProjectResolved: true });
      } else if (typeof retained === 'string' && retained && !previousT3Store) {
        result.set(sessionId, { catalogOnly: true, catalogTitle: retained, title: retained });
      } else if (retained === null) result.set(sessionId, { catalogOnly: true, catalogTitle: null });
      else if (hasAnchoredProject) result.set(sessionId, { catalogOnly: true });
    }
    const nativeMeta = result.get(sessionId);
    const previousNativeSource = nativeSourceFor(key);
    if (nativeMeta && previousNativeSource && unresolvedNativeSources.has(sessionId) && !nativeMeta.projectId
      && nativeMeta.catalogTitleSource !== previousNativeSource) {
      delete nativeMeta.catalogProjectResolved;
      nativeMeta.catalogTitleSource = previousNativeSource;
    }
    const previousT3Title = previousT3Store ? retained : null;
    const match = t3Relations.get(key);
    const retainT3Title = previousT3Title && !ambiguous?.has(key)
      && (t3Status === 'retryable' || (match?.titleStore !== previousT3Store && !completedStores?.has(previousT3Store)));
    const t3Title = match?.title || (retainT3Title ? previousT3Title : null);
    if (t3Title) {
      result.set(sessionId, {
        ...nativeMeta,
        catalogOnly: true,
        catalogTitle: t3Title,
        catalogTitleSource: { native: nativeMeta?.catalogTitleSource || nativeSourceFor(key), t3: match?.title ? match.titleStore : previousT3Store },
        title: t3Title
      });
    } else if (previousT3Title && !nativeMeta?.title) {
      result.set(sessionId, { ...nativeMeta, catalogOnly: true, catalogTitle: null });
    }
    if (ambiguous?.has(key) || (ownershipComplete && !match && (!previousT3Store || completedStores?.has(previousT3Store)))) {
      result.set(sessionId, { catalogOnly: true, ...result.get(sessionId), t3ThreadRevoked: true });
    }
    let contextReading = !match && !ambiguous?.has(key) ? cliReadings.get(sessionId) : undefined;
    if (match && Object.hasOwn(match, 'contextUsage')) {
      const { contextTokens, contextWindow } = match.contextUsage;
      contextReading = Number.isSafeInteger(contextTokens) && Number.isSafeInteger(contextWindow)
        ? normalizeSessionContext(match.contextUsage) : null;
    }
    if (contextReading !== undefined || Object.hasOwn(previous || {}, 'contextWindow')) {
      result.set(sessionId, {
        catalogOnly: true, ...result.get(sessionId),
        ...(contextReading || { contextTokens: 0, contextWindow: 0 })
      });
    }
    const turn = turns.get(sessionId);
    if (turn && !result.has(sessionId)) result.set(sessionId, { catalogOnly: true });
    const meta = result.get(sessionId);
    if (meta && turn) {
      meta.turnEnded = turn.turnEnded;
      if (turn.inputAt) meta.lastUsedAt = new Date(turn.inputAt).toISOString();
    }
    if (meta && previous && Object.prototype.hasOwnProperty.call(previous, 'titleFallback')) meta.titleFallback = previous.titleFallback;
    if (meta?.catalogTitle !== null) continue;
    context.deps?.invalidatedTitleKeys?.add(key);
    const oldTitle = previous?.catalogTitle || anchored;
    if (oldTitle) meta.invalidatedTitle = oldTitle;
  }

  return result;
}

module.exports = {
  cleanTitle,
  antigravityConversationSummaryCandidates,
  readSummaries,
  readRecentTurns,
  resolveSessionMetadata
};
