'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { antigravityDataRoots } = require('./selfSync');
const { discoverAntigravityAcpPaths, t3AcpRoots } = require('./acpPaths');
const { additionalAntigravityExtensionDirs, antigravityCliDataDir } = require('../../clientSources');
const { readT3SessionRelationResult } = require('../../t3/sessionMetadata');
const { RUNNING_WINDOW_MS } = require('../../sessionLive');
const { normalizeSessionContext } = require('../../sessionContext');
const { cliContextPath, readCliContext } = require('./cliContext');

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

function cleanTitle(value) {
  return typeof value === 'string'
    ? [...value.replace(/\s+/g, ' ').trim()].slice(0, TITLE_MAX_CODE_POINTS).join('')
    : '';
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

    // Older schemas may lack subagent or turn data. Detect the columns up
    // front so a transient prepare failure is never read as an older schema.
    const optional = [
      'parent_conversation_id', 'agent_name', 'status', 'not_fully_idle', 'last_user_input_time'
    ].filter((name) => columns.has(name));
    let stmt = null;
    try {
      stmt = db.prepare(
        `SELECT ${['title', 'preview', 'workspace_uris', ...optional].join(', ')} FROM conversation_summaries WHERE conversation_id = ?`
      );
    } catch (_) {
      return null;
    }

    for (const id of wantedIds) {
      try {
        const row = stmt.get(id);
        if (!row) {
          misses.add(id);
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

function resolveSessionMetadata(sessionIds, context = {}) {
  const result = new Map();
  const sqlite = resolveSqlite(context.deps);

  const home = context.home || os.homedir();
  const env = context.deps?.scopedHome ? {} : (context.deps?.env || process.env);
  const acpDirs = Array.isArray(context.deps?.antigravityAcpPaths)
    ? context.deps.antigravityAcpPaths
    : discoverAntigravityAcpPaths({ homeDir: home, env, useEnvRoot: !context.deps?.scopedHome });
  const candidates = antigravityConversationSummaryCandidates({
    home,
    env,
    useEnvRoot: !context.deps?.scopedHome,
    antigravityAcpPaths: acpDirs
  });
  // T3's ACP provider keeps its own conversation catalog beside its transcript
  // directories. A row selected from one of those stores is directory evidence
  // that the conversation was launched through T3 Code; a row from any other
  // store names the native CLI instead. Orca's agy-sessions stores join the
  // candidate scan for titles and usage, but a validated row there does not
  // identify the launch surface — Orca can copy an existing CLI conversation —
  // so only stores under the T3-owned roots count. A verified catalog binding
  // stays valid for either layout.
  const t3AcpRootList = t3AcpRoots({ homeDir: home, env, useEnvRoot: !context.deps?.scopedHome });
  // Ownership follows the resolved store, not the lexical path: discovery can
  // reach a linked profile whose T3-owned path resolves to an Orca store, and
  // a row read through that link identifies no launch surface. Title reads
  // keep the link; only directory evidence requires the resolved db to sit
  // under a resolved T3-owned root. A db that cannot be resolved yet keeps the
  // lexical verdict — it supplies no row until it exists, and the fingerprint
  // gate re-checks it on every read.
  const realT3AcpRoots = t3AcpRootList.map((root) => {
    try { return fs.realpathSync(root); } catch (_) { return root; }
  });
  const underT3AcpRoot = (dbPath) => {
    let probe = dbPath;
    try { probe = fs.realpathSync(dbPath); } catch (_) { /* keep the lexical path */ }
    return realT3AcpRoots.some((root) => {
      const rel = path.relative(root, probe);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
  };
  const acpSummaryDbs = new Set(acpDirs
    .map((dir) => path.join(path.dirname(dir), 'conversation_summaries.db'))
    .filter(underT3AcpRoot));
  const cache = context.deps?.antigravityTitleCache || titleCache;
  const unresolved = new Set();
  const unresolvedNativeSources = new Set();
  const priorities = new Map();
  const turns = new Map();
  const sourceFor = key => context.metadata?.get(key)?.catalogTitleSource || context.deps?.catalogTitleSources?.[key];
  const nativeSourceFor = key => {
    const source = sourceFor(key);
    return typeof source === 'string' ? source : source?.native;
  };
  // Directory evidence for the launch entry, from the store this pass selected
  // the session's catalog row from. A T3 ACP store row — or a title the T3
  // thread catalog joined this pass — is positive T3 evidence; a validated row
  // from any other store names the native CLI. A session with no row anywhere,
  // a stale read or an unresolved store claims nothing — only something this
  // pass actually read is evidence. The values spell the evidence contract
  // shared with `usage.js` (SESSION_ENTRY_EVIDENCE); this module stays out of
  // the wire graph, so the watch policy can keep loading it.
  // Sessions whose T3-owned ACP store row was read and validated this pass,
  // recorded during the candidate scan. Title selection may pick another
  // store's row — or reapply a retained source whose store went unreadable —
  // but the ACP read itself is the evidence, so it must not depend on which
  // source the title came from.
  const acpEntrySessions = new Set();
  const nativeEvidence = (sessionId, nativeSource) => {
    if (typeof nativeSource !== 'string' || !nativeSource) return '';
    // The persisted source is only evidence while this pass still sees the
    // store and a validated row for the session: a confirmed miss or an
    // unreadable store claims nothing, so an attribution already held can
    // survive as unavailable instead of being re-proven by stale rows.
    if (!validatedRow(sessionId, nativeSource)) return '';
    return acpSummaryDbs.has(nativeSource) ? 'verified-t3' : 'native';
  };
  const entryEvidenceFor = (sessionId, source) => {
    // A validated row in a T3-owned ACP store read this pass is the strongest
    // directory evidence and stands regardless of the title source.
    if (acpEntrySessions.has(sessionId)) return 'verified-t3';
    if (source && typeof source === 'object') {
      // A retained title source is not this tick's evidence: only a title the
      // catalog read joined this pass proves t3, or a current validated ACP
      // row in the object's native source when the T3 catalog is unavailable.
      if (source.t3) {
        const match = t3Relations.get(`antigravity:${sessionId}`);
        if (match?.title && match.titleStore === source.t3) return 'verified-t3';
      }
      return nativeEvidence(sessionId, source.native);
    }
    return nativeEvidence(sessionId, source);
  };

  const currentStamps = new Map();
  // The fingerprint is size and mtime, not a successful read: a store whose
  // stamp is unchanged but that cannot be opened this pass must not re-prove
  // its cached rows. A row read this pass proves the store readable; when
  // every session is already cached the pass would otherwise skip the open,
  // so a store whose cached rows still matter is probed once instead: a
  // T3-owned ACP store can re-establish t3, and a store facing competition
  // needs validation to outrank the retained source. A lone native store has
  // no competition and its cached rows only fill titles, so it keeps its
  // no-reopen contract, as does a store holding misses only.
  const readableStores = new Set();
  // Per-store read outcomes: the ids this pass's read actually fetched, and
  // whether the loop-start fingerprint survived that read. Cached rows may
  // claim launch evidence only through the latter — a read that proved the
  // store readable re-proved only the rows it fetched, not the rows a writer
  // may have removed behind that fingerprint.
  const passReads = new Map();
  // A row this pass may treat as validated launch evidence: the store was
  // read (or probed with an unchanged fingerprint), the row is validated,
  // and a cached row also needs its store's fingerprint to have survived the
  // read that put the store in readableStores.
  const validatedRow = (sessionId, dbPath) => {
    const selected = cache.get(dbPath);
    if (!selected || !readableStores.has(dbPath) || !selected.validatedIds.has(sessionId)) return false;
    const read = passReads.get(dbPath);
    if (!read) return true;
    // A row the pass actually read is its own evidence; a cached row needs the
    // fingerprint to have survived a read that completed at least one lookup.
    return read.freshIds.has(sessionId) || (read.stampCurrent && read.completed);
  };
  // Competition is real only against stores that exist: the unconditional
  // data-root candidates are mostly paths that were never created, and a
  // missing peer cannot supply a row, so it must not force a probe.
  const stampedPeers = candidates.filter((candidate) => databaseStamp(candidate)).length;
  const canOpenStore = (dbPath) => {
    if (typeof sqlite?.DatabaseSync !== 'function') return false;
    let db;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      return true;
    } catch (_) {
      return false;
    } finally {
      try { db?.close(); } catch (_) { /* A failed read must not fail collection. */ }
    }
  };
  for (const dbPath of candidates) {
    const canReadTurn = canReadTurns(dbPath);
    const stamp = databaseStamp(dbPath);
    currentStamps.set(dbPath, stamp);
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
        readableStores.add(dbPath);
        // The rows this read just fetched are their own evidence. Cached rows
        // reuse the loop-start stamp, and a writer can commit between that
        // stamp and this read — a successful read of a new session does not
        // re-prove them. Re-check the fingerprint before cached rows may
        // claim launch evidence this pass; a moved fingerprint revalidates
        // them on the next pass. A read whose every lookup failed — a locked
        // store can fail a query and still leave the fingerprint unchanged —
        // re-proves nothing at all, so cached rows need at least one completed
        // lookup (a hit or a definitive miss) behind the unchanged stamp.
        passReads.set(dbPath, {
          freshIds: new Set(read.summaries.keys()),
          stampCurrent: databaseStamp(dbPath) === stamp,
          completed: read.summaries.size + read.misses.size > 0
        });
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
    // Every session already cached: the read above never opened the store. A
    // store whose validated cached rows can still matter probes readability
    // once: a T3-owned ACP store can re-establish t3 from them, and a store
    // facing a second existing store needs validation to outrank the retained
    // source. A lone native store has nothing to outrank and a store with
    // misses only has nothing to re-prove — both keep their no-reopen
    // contracts.
    if (stamp && wanted.size === 0 && cached.validatedIds.size > 0
      && (acpSummaryDbs.has(dbPath) || stampedPeers > 1)
      && !readableStores.has(dbPath) && canOpenStore(dbPath)) {
      // The probe only proves the store opens: a writer can commit between
      // the loop-start stamp and the probe, so the cached rows the stamp
      // vouched for may no longer exist behind it. A store whose fingerprint
      // moved again is revalidated on the next pass; this pass keeps no
      // launch evidence from it.
      if (databaseStamp(dbPath) === stamp) readableStores.add(dbPath);
    }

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
      // A validated row is one this pass could still read: the fingerprint is
      // size and mtime, so an unchanged stamp alone re-proves nothing, and a
      // pass that read a new session re-proves only the rows it read — a
      // cached row also needs the fingerprint to have survived that read.
      const validated = stamp && validatedRow(sessionId, dbPath);
      // Record T3-owned directory evidence during the scan: the row was read
      // and validated this pass, which is evidence in its own right even when
      // title selection later picks another store or a retained source.
      if (validated && acpSummaryDbs.has(dbPath)) acpEntrySessions.add(sessionId);
      // Turn state splits from launch-entry evidence. The fingerprint already
      // vouches that this cached row still describes the catalog bytes, so
      // its finished-turn state and input timestamp stay usable even when the
      // no-reopen contract skipped the readability probe this pass — losing
      // them would drop turnEnded from a row already in Today, which the
      // retained-turn projection cannot repair. Launch-entry evidence keeps
      // the stronger check: only a store this pass actually read may claim
      // the attribution.
      if (stamp && cached.validatedIds.has(sessionId) && canReadTurn) {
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
      const identity = projectFromWorkspaceUris(row?.workspace_uris, context);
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
    // A successful missing-row query can revoke a persisted override even
    // on a cold cache. Check all candidate stores before deciding absence.
    const confirmedMissing = !unresolved.has(sessionId) && candidates.some((dbPath) => cache.get(dbPath)?.misses.has(sessionId));
    if (!result.has(sessionId)) {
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
    const conflict = ambiguous?.has(key);
    if (conflict || (ownershipComplete && !match && (!previousT3Store || completedStores?.has(previousT3Store)))) {
      result.set(sessionId, {
        catalogOnly: true,
        ...result.get(sessionId),
        t3ThreadRevoked: true,
        ...(conflict ? { t3ThreadConflict: true } : {})
      });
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
    const meta = result.get(sessionId);
    const turn = turns.get(sessionId);
    if (meta && turn) {
      meta.turnEnded = turn.turnEnded;
      if (turn.inputAt) meta.lastUsedAt = new Date(turn.inputAt).toISOString();
    }
    if (meta && previous && Object.prototype.hasOwnProperty.call(previous, 'titleFallback')) meta.titleFallback = previous.titleFallback;
    if (meta) {
      const entrySource = Object.prototype.hasOwnProperty.call(meta, 'catalogTitleSource')
        ? meta.catalogTitleSource : sourceFor(key);
      const entryEvidence = entryEvidenceFor(sessionId, entrySource);
      if (entryEvidence) meta.sessionEntryEvidence = entryEvidence;
    }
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
