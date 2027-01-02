'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { antigravityDataRoots } = require('./selfSync');
const { discoverAntigravityAcpPaths, inspectAntigravityAcpPaths } = require('./acpPaths');
const { additionalAntigravityExtensionDirs, antigravityCliDataDir } = require('../../clientSources');
const { normalizeCustomScanPaths } = require('../../customScanPaths');
const { tokscaleScanClientIds } = require('../../tokscaleClientMapping');
const { readT3SessionRelationResult } = require('../../t3/sessionMetadata');
const { RUNNING_WINDOW_MS } = require('../../sessionLive');
const { normalizeSessionContext } = require('../../sessionContext');
const { cliContextPath, readCliContext } = require('./cliContext');
const { PLANNER_RESPONSE, inspectConversationDbs, resolveConversationDbs } = require('./sessionDetail');
const { openDb } = require('../../sqliteReadOnly');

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
const retainedTurnsByAnchor = new WeakMap();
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

function catalogTime(value) {
  // Use ISO parsing for SQLite's space-separated timestamps. V8 otherwise
  // interprets the year-0001 sentinel as 2001.
  return typeof value === 'string' ? Date.parse(value.replace(' ', 'T')) : NaN;
}

const subagentColumns = ['parent_conversation_id', 'agent_name'];

function isCatalogSubagent(row) {
  return subagentColumns.some((column) => typeof row[column] === 'string' && row[column].trim());
}

function readTurn(row) {
  const inputAt = Math.max(0, catalogTime(row.last_user_input_time) || 0);
  const isSubagent = isCatalogSubagent(row);
  // Copies of a subagent can disagree on whether there was a user prompt.
  // Compare their status by catalog modification time and keep inputAt separate.
  const modifiedAt = isSubagent ? catalogTime(row.last_modified_time) : NaN;
  const observedAt = modifiedAt > 0 ? modifiedAt : inputAt;
  const idle = row.status === 'CASCADE_RUN_STATUS_IDLE';
  if (row.status === 'CASCADE_RUN_STATUS_RUNNING' || (idle && isSubagent && row.not_fully_idle === 1 && observedAt > 0)) {
    return { turnEnded: false, inputAt, observedAt };
  }
  if (idle && row.not_fully_idle === 0 && observedAt > 0) {
    return { turnEnded: true, inputAt, observedAt };
  }
  return null;
}

function rememberTurn(turns, id, turn) {
  if (!turn) return;
  const previous = turns.get(id);
  if (!previous) {
    turns.set(id, turn);
    return;
  }
  // A newer status can lack a prompt timestamp still present in another catalog.
  const status = turn.observedAt > previous.observedAt ? turn : previous;
  turns.set(id, { ...status, inputAt: Math.max(previous.inputAt, turn.inputAt) });
}

function canReadTurns(dbPath) {
  return path.basename(path.dirname(dbPath)) !== 'antigravity-backup';
}

// Anchored scans only reload today's usage. A resumed conversation can still
// have all its tokens in earlier days, so query running rows and recent idle updates
// instead of looking up every historical session on each watch tick.
function readRecentTurns(home, deps, now, anchor) {
  const turns = new Map();
  const sqlite = resolveSqlite(deps);
  if (typeof sqlite?.DatabaseSync !== 'function') return turns;
  const since = now - RUNNING_WINDOW_MS;
  const previousTurns = retainedTurnsByAnchor.get(anchor);
  const unreadableTurns = new Map();
  for (const dbPath of antigravityConversationSummaryCandidates({ home, env: deps.env, antigravityAcpPaths: deps.antigravityAcpPaths })) {
    if (!canReadTurns(dbPath)) continue;
    const stamp = databaseStamp(dbPath);
    let cached = recentTurnCache.get(dbPath);
    let readable = Boolean(stamp);
    if (readable && (cached?.stamp !== stamp || cached.since > since)) {
      let db;
      try {
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        const columns = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((column) => column.name));
        const fields = ['conversation_id', 'status', 'not_fully_idle', 'last_user_input_time', 'last_modified_time',
          ...subagentColumns.filter((column) => columns.has(column))];
        const rows = db.prepare(`
          SELECT ${fields.join(', ')}
          FROM conversation_summaries
          WHERE status = 'CASCADE_RUN_STATUS_RUNNING'
            OR julianday(last_user_input_time) >= julianday(?1)
            OR (status = 'CASCADE_RUN_STATUS_IDLE' AND not_fully_idle IN (0, 1)
              AND julianday(last_modified_time) >= julianday(?1))
        `).all({ '?1': new Date(since).toISOString() });
        cached = { stamp, since, rows };
        recentTurnCache.set(dbPath, cached);
      } catch (_) {
        readable = false;
      } finally {
        try { db?.close(); } catch (_) { /* A failed read must not fail collection. */ }
      }
    }
    for (const row of cached?.rows || []) {
      const turn = readTurn(row);
      if (!readable) {
        // Keep a recent status only if it was already confirmed for this anchor.
        const previous = previousTurns?.get(row.conversation_id);
        if (previous && turn && turn.turnEnded === previous.turnEnded
          && turn.observedAt === previous.observedAt && turn.observedAt >= since && isCatalogSubagent(row)) {
          rememberTurn(unreadableTurns, row.conversation_id, { ...turn, inputAt: 0 });
        }
        continue;
      }
      // RUNNING can reach the catalog before either timestamp updates. The
      // displayed state still expires based on the session's activity time.
      if (turn && (!turn.turnEnded || turn.inputAt >= since || catalogTime(row.last_modified_time) >= since)) {
        rememberTurn(turns, row.conversation_id, turn);
      }
    }
  }
  // A cached status fills a gap only when no readable catalog reports a turn.
  for (const [id, turn] of unreadableTurns) {
    if (!turns.has(id)) turns.set(id, turn);
  }
  if (anchor) retainedTurnsByAnchor.set(anchor, turns);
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
      ...subagentColumns, 'status', 'not_fully_idle', 'last_user_input_time', 'last_modified_time'
    ].filter((name) => columns.has(name));
    let stmt = null;
    let parentLinkStmt = null;
    let parentSummaryStmt = null;
    try {
      stmt = db.prepare(
        `SELECT ${['title', 'preview', 'workspace_uris', ...optional].join(', ')} FROM conversation_summaries WHERE conversation_id = ?`
      );
      if (hasParentColumns) {
        const parentSelect = columns.has('raw_summary')
          ? `workspace_uris, CASE WHEN length(raw_summary) <= ${MAX_RAW_SUMMARY_BYTES} THEN raw_summary END AS raw_summary`
          : 'workspace_uris';
        parentLinkStmt = db.prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?');
        parentSummaryStmt = db.prepare(`SELECT ${parentSelect} FROM conversation_summaries WHERE conversation_id = ?`);
      }
    } catch (_) {
      return null;
    }

    // Cache decoded parent rows for this read so multiple side questions under
    // one parent share a single SQLite lookup and protobuf decode.
    // `parentSummaryStmt` selects only `workspace_uris` and bounded
    // `raw_summary`, never parent title, preview, status or turn timestamps.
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
            parent = summary
              ? {
                workspace_uris: summary.workspace_uris || '',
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
            fromParentCatalog: true
          });
          continue;
        }
        // Cache source fields, not a projection tied to this tick's Projects
        // setting or path platform. Even an empty row is a definitive read.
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

const ANTIGRAVITY_EXTRA_DIR_CLIENT_IDS = new Set(tokscaleScanClientIds('antigravity'));

function hasInheritedAntigravityExtraDir(env) {
  const raw = env?.TOKSCALE_EXTRA_DIRS;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  return raw.split(',').some((entry) => {
    const separator = entry.indexOf(':');
    if (separator === -1) return false;
    return ANTIGRAVITY_EXTRA_DIR_CLIENT_IDS.has(entry.slice(0, separator).trim())
      && Boolean(entry.slice(separator + 1).trim());
  });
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
      cached = {
        stamp,
        summaries: cached?.summaries || new Map(),
        seenNativeIds: cached?.seenNativeIds || new Set(),
        validatedIds: new Set(),
        misses: new Set()
      };
    }

    const wanted = new Set([...sessionIds].filter((id) => !cached.validatedIds.has(id) && !cached.misses.has(id)));
    if (stamp && wanted.size > 0 && typeof sqlite?.DatabaseSync === 'function') {
      const read = readSummaries(dbPath, sqlite, wanted);
      if (read) {
        for (const [id, row] of read.summaries) {
          cached.summaries.set(id, row);
          (cached.seenNativeIds ||= new Set()).add(id);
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
      const identity = projectFromWorkspaceUris(row?.workspace_uris, context);
      const parentSessionId = typeof row?.parent_conversation_id === 'string'
        ? row.parent_conversation_id.trim()
        : '';
      result.set(sessionId, {
        catalogOnly: true,
        catalogTitle: title || null,
        catalogProjectResolved: true,
        catalogTitleSource: dbPath,
        nativeCatalogBacked: true,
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
  const hasCustomAntigravityRoots = !context.deps?.scopedHome && (
    (normalizeCustomScanPaths(context.deps?.customScanPaths, { platform: context.deps?.platform }).antigravity?.length || 0) > 0
    || hasInheritedAntigravityExtraDir(env)
  );
  const cliReadings = readCliContext(sqlite, cliContextPath({ homeDir: home, env }), sessionIds, context.now ?? Date.now());
  for (const sessionId of sessionIds) {
    const key = `antigravity:${sessionId}`;
    const previous = context.metadata?.get(key);
    const anchored = context.deps?.t3Titles?.[key];
    const retained = previous && Object.prototype.hasOwnProperty.call(previous, 'catalogTitle')
      ? previous.catalogTitle : anchored;
    const previousNativeSource = nativeSourceFor(key);
    const previousT3Store = sourceFor(key)?.t3;
    const hasAnchoredProject = Boolean(context.deps?.catalogProjects?.today?.[key]);
    const hadNativeCatalog = Boolean(
      previous?.nativeCatalogBacked
      || previousNativeSource
      || hasAnchoredProject
      || candidates.some((dbPath) => cache.get(dbPath)?.seenNativeIds?.has(sessionId))
    );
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
    let deletedCatalogSession = false;
    if (!result.has(sessionId)) {
      // A successful missing-row query can revoke a persisted override even
      // on a cold cache. Check all candidate stores before deciding absence.
      const confirmedMissing = !unresolved.has(sessionId) && candidates.some((dbPath) => cache.get(dbPath)?.misses.has(sessionId));
      const knownSummary = candidates.some((dbPath) => cache.get(dbPath)?.summaries.has(sessionId));
      if (confirmedMissing && (retained !== undefined || hasAnchoredProject || knownSummary || hadNativeCatalog)) {
        for (const dbPath of candidates) {
          const cached = cache.get(dbPath);
          if (cached?.misses.has(sessionId)) cached.summaries.set(sessionId, null);
        }
        result.set(sessionId, {
          catalogOnly: true,
          catalogTitle: null,
          catalogProjectResolved: true,
          ...(hadNativeCatalog ? { nativeCatalogBacked: true } : {})
        });
        deletedCatalogSession = hadNativeCatalog;
      } else if (typeof retained === 'string' && retained && !previousT3Store) {
        result.set(sessionId, { catalogOnly: true, catalogTitle: retained, title: retained });
      } else if (retained === null) result.set(sessionId, { catalogOnly: true, catalogTitle: null });
      else if (hasAnchoredProject) result.set(sessionId, { catalogOnly: true });
    }
    const nativeMeta = result.get(sessionId);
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
    const t3OwnerAbsent = !match
      && !ambiguous?.has(key)
      && !retainT3Title
      && t3Status === 'complete'
      && (!previousT3Store || (ownershipComplete && completedStores?.has(previousT3Store)));
    const turn = turns.get(sessionId);
    if (turn && !result.has(sessionId)) result.set(sessionId, { catalogOnly: true });
    const meta = result.get(sessionId);
    if (meta && turn) {
      meta.turnEnded = turn.turnEnded;
      if (turn.inputAt) meta.lastUsedAt = new Date(turn.inputAt).toISOString();
    } else if (meta && deletedCatalogSession && t3OwnerAbsent && !hasCustomAntigravityRoots) {
      const acpCheck = inspectAntigravityAcpPaths({ homeDir: home, env });
      const dbCheck = inspectConversationDbs(sessionId, home, env, context.deps?.antigravityAcpPaths ?? acpCheck.paths);
      if (!acpCheck.lookupFailed && !dbCheck.lookupFailed && dbCheck.files.length === 0) {
        // A conversation previously backed by a native catalog store that is now
        // confirmed absent from every readable catalog, unowned by T3, and has no
        // local conversation DB copy has been deleted; do not leave it falling
        // back to the 10-minute running window.
        meta.turnEnded = true;
        meta.turnEndedInferred = true;
      } else if (previous?.turnEndedInferred) {
        // Deletion evidence no longer holds (e.g. a conversation DB reappeared
        // unreadable), so revoke the earlier inferred completion.
        meta.turnEnded = null;
      }
    } else if (previous?.turnEndedInferred) {
      const target = meta || { catalogOnly: true };
      target.turnEnded = null;
      if (!meta) result.set(sessionId, target);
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
