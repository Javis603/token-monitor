'use strict';

const fs = require('node:fs');
const {
  SESSION_ENTRY_EVIDENCE, SESSION_ENTRY_T3, normalizeLatestModel, sessionEntryForEvidence
} = require('./usage');
const { isCompressedCodexTranscript, readCompressedCodexTranscript } = require('./providers/codex/transcript');
const os = require('node:os');
const { hashKey } = require('./hashKey');
const { resolveProjectRoot } = require('./projectRoot');
const { normalizeSessionContext, shouldReadSessionContext } = require('./sessionContext');
const { normalizeReasoningEffort, isSessionReasoningEffortClient } = require('./sessionLive');
const claudeSessionMetadata = require('./providers/claude/sessionMetadata');
const antigravitySessionMetadata = require('./providers/antigravity/sessionMetadata');
const catpawSessionMetadata = require('./providers/catpaw/sessionMetadata');
const codebuddySession = require('./providers/codebuddy/sessionMetadata');
const codexSession = require('./providers/codex/sessionMetadata');
const cursorSessionMetadata = require('./providers/cursor/sessionMetadata');
const droidSessionMetadata = require('./providers/droid/sessionMetadata');
const opencodeSession = require('./providers/opencode/session');
const kimiSessionMetadata = require('./providers/kimi/sessionMetadata');
const dshSessionMetadata = require('./providers/dsh/sessionMetadata');
const workbuddySession = require('./providers/workbuddy/sessionMetadata');
const devinSessionMetadata = require('./providers/devin/sessionMetadata');
const grokSessionMetadata = require('./providers/grok/sessionMetadata');
const zcodeSessionMetadata = require('./providers/zcode/sessionMetadata');
const { readT3SessionRelationResult } = require('./t3/sessionMetadata');
const { revokeT3SessionLinks, supportsT3SessionClient, nativeAccountingId } = require('./t3/sessionIdentity');

function isoFromDate(value) {
  const date = value instanceof Date ? value : new Date(value || '');
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function isoFromMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? isoFromDate(new Date(ms)) : '';
}

function timestampFromSessionId(id) {
  const raw = String(id || '');
  const isoMatch = raw.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
  if (isoMatch) return isoFromDate(isoMatch[0]);
  const localMatch = raw.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2})[:-](\d{2})(?:[:-](\d{2}))?/);
  if (!localMatch) return '';
  const [, year, month, day, hour, minute, second = '0'] = localMatch;
  return isoFromDate(new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)));
}

function readFileTail(filePath, bytes = 64 * 1024) {
  let fd;
  try {
    if (isCompressedCodexTranscript(filePath)) {
      const decoded = readCompressedCodexTranscript(filePath);
      return decoded.subarray(Math.max(0, decoded.length - bytes)).toString('utf8');
    }
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const length = Math.min(bytes, stat.size);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
    return buffer.toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function timestampFromJsonLine(line) {
  try {
    const obj = JSON.parse(line);
    return isoFromDate(obj.timestamp || obj.updatedAt || obj.updated_at || obj.createdAt || obj.created_at);
  } catch (_) {
    return '';
  }
}

// Tokscale's session-grouped JSON carries per-session facts beside the rows:
// `sessions` (title and activity bounds per client and session id) and
// `workspaces` (each workspace key's label and the real path it decodes to).
// Folding them onto the rows lets the shared extractor read them through the
// aliases it already understands, so nothing downstream needs to know the scan
// supplied them. A binary that does not emit the arrays leaves every row
// untouched and the file-reading resolvers below still answer.
function applyTokscaleSessionMetadata(json, { resolveProjects = true } = {}) {
  const rows = Array.isArray(json?.entries) ? json.entries : [];
  const result = { sessions: 0, projects: 0 };
  if (rows.length === 0) return result;

  const sessionMeta = new Map();
  for (const entry of Array.isArray(json?.sessions) ? json.sessions : []) {
    const client = String(entry?.client || '').trim();
    const sessionId = String(entry?.sessionId ?? entry?.session_id ?? '').trim();
    if (client && sessionId) sessionMeta.set(`${client}:${sessionId}`, entry);
  }
  // Identity is resolved per workspace, not per row: a scan has far more rows
  // than workspaces, and projectIdentity hashes.
  const identities = new Map();
  for (const entry of Array.isArray(json?.workspaces) ? json.workspaces : []) {
    const key = String(entry?.workspaceKey ?? entry?.workspace_key ?? '').trim();
    if (!key || identities.has(key)) continue;
    // Only a decoded path is an answer. It is what makes Claude Code's
    // dash-mangled slug and Codex's plain path name one project, and tokscale
    // returns none when the key is opaque or its directory is gone — exactly
    // the cases where a transcript still records the real `cwd`, so hashing the
    // raw key here would both lose that answer and mint a second identity for a
    // directory that already has one. Leaving it unattributed hands the session
    // back to the file-reading resolvers.
    const path = String(entry?.path || '').trim();
    const identity = path ? projectIdentity(path) : {};
    identities.set(key, identity.projectId
      ? { projectId: identity.projectId, projectLabel: identity.projectLabel || String(entry?.label || '').trim() }
      : null);
  }
  if (sessionMeta.size === 0 && identities.size === 0) return result;

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const client = String(row.client || '').trim();
    const sessionId = String(row.sessionId ?? row.session_id ?? '').trim();
    const meta = client && sessionId ? sessionMeta.get(`${client}:${sessionId}`) : null;
    if (meta) {
      // 0 is tokscale's "no usable timestamp", not the epoch.
      const startedAt = isoFromMs(meta.firstActiveMs ?? meta.first_active_ms);
      const lastUsedAt = isoFromMs(meta.lastActiveMs ?? meta.last_active_ms);
      if (startedAt && !row.startedAt) row.startedAt = startedAt;
      if (lastUsedAt && !row.lastUsedAt) row.lastUsedAt = lastUsedAt;
      const title = String(meta.title || '').trim();
      if (title && !row.sessionTitle) row.sessionTitle = title;
      // A subagent or background review names the session that started it, in
      // the same client's id space. Kept as a fact on the row; grouping is the
      // renderer's decision.
      const parentSessionId = String(meta.parentSessionId ?? meta.parent_session_id ?? '').trim();
      if (parentSessionId && parentSessionId !== sessionId && !row.parentSessionId) row.parentSessionId = parentSessionId;
      result.sessions += 1;
    }
    if (!resolveProjects) continue;
    const workspaceKey = String(row.workspaceKey ?? row.workspace_key ?? '').trim();
    if (!workspaceKey || row.projectId) continue;
    const identity = identities.get(workspaceKey);
    if (!identity) continue;
    row.projectId = identity.projectId;
    row.projectLabel = identity.projectLabel;
    result.projects += 1;
  }
  return result;
}

const projectPathCache = new Map();

function projectPathFromJsonl(filePath) {
  let text;
  let cacheKey;
  try {
    const stat = fs.statSync(filePath);
    cacheKey = `${stat.size}:${stat.mtimeMs}`;
    const cached = projectPathCache.get(filePath);
    if (cached?.key === cacheKey) return cached.value;
    if (isCompressedCodexTranscript(filePath)) {
      text = readCompressedCodexTranscript(filePath).subarray(0, 256 * 1024).toString('utf8');
    } else {
      const fd = fs.openSync(filePath, 'r');
      try {
        const size = Math.min(256 * 1024, fs.fstatSync(fd).size);
        const buffer = Buffer.alloc(size);
        fs.readSync(fd, buffer, 0, size, 0);
        text = buffer.toString('utf8');
      } finally { fs.closeSync(fd); }
    }
  } catch (_) { return ''; }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : obj;
      const value = payload.cwd || payload.project_path || payload.projectPath || payload.workingDirectory || payload.working_directory;
      if (typeof value === 'string' && value.trim()) {
        const result = value.trim();
        projectPathCache.set(filePath, { key: cacheKey, value: result });
        return result;
      }
    } catch (_) { /* skip partial or non-JSON lines */ }
  }
  projectPathCache.set(filePath, { key: cacheKey, value: '' });
  return '';
}

function normalizeProjectPath(value) {
  let normalized = String(value || '').trim().replace(/\\/g, '/');
  if (!normalized) return '';
  const windows = /^[a-z]:\//i.test(normalized) || normalized.startsWith('//');
  const root = normalized === '/' || /^[a-z]:\/$/i.test(normalized);
  if (!root) normalized = normalized.replace(/\/+$/, '');
  return windows ? normalized.toLowerCase() : normalized;
}

// One spelling per path: the resolver remembers worktrees by it, so a trailing
// slash or backslashes must not make a second key for the same directory.
function spellProjectPath(value) {
  const spelled = String(value || '').trim().replace(/\\/g, '/');
  const normalized = normalizeProjectPath(spelled);
  const root = normalized === '/' || /^[a-z]:\/$/i.test(normalized);
  return { spelled: root ? spelled : spelled.replace(/\/+$/, ''), normalized, root };
}

// A directory's project is its repository: linked worktrees resolve to the
// repository they were created from instead of naming a project each.
function projectIdentity(value) {
  const typed = spellProjectPath(value);
  if (!typed.normalized) return {};
  const { spelled, normalized, root } = spellProjectPath(resolveProjectRoot(typed.spelled, typed.normalized));
  const label = root ? (normalized === '/' ? '/' : `${normalized[0].toUpperCase()}:\\`) : spelled.split('/').pop();
  return { projectId: hashKey('project', normalized), projectLabel: label };
}

// This cache intentionally outlives one collection tick, so idle JSONL
// sessions do not need to be reopened.
const jsonlTimestampCache = new Map();

function lastJsonlTimestamp(filePath) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (_) { return ''; }
  const cacheKey = `${stat.size}:${stat.mtimeMs}`;
  const cached = jsonlTimestampCache.get(filePath);
  if (cached?.key === cacheKey) return cached.value;
  const tail = readFileTail(filePath);
  if (isCompressedCodexTranscript(filePath) && !tail) return '';
  const lines = tail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let value = '';
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const timestamp = timestampFromJsonLine(lines[index]);
    if (timestamp) { value = timestamp; break; }
  }
  if (!value) value = stat.mtime.toISOString();
  jsonlTimestampCache.set(filePath, { key: cacheKey, value });
  return value;
}

function fileSessionMetadata(sessionId, filePath, context, existing = {}) {
  const { resolveProjects } = context;
  const startedAt = timestampFromSessionId(sessionId);
  const lastUsedAt = lastJsonlTimestamp(filePath) || startedAt;
  const identity = resolveProjects ? projectIdentity(projectPathFromJsonl(filePath)) : {};
  return {
    ...existing,
    startedAt,
    lastUsedAt,
    ...identity
  };
}

// Every provider adapter accepts (Set<sessionId>, context) and returns a Map
// keyed by bare session id. Storage-specific cache and refresh policy stays in
// the adapter; the registry only owns selection and the common row contract.
// retryAfterTimestampFallback preserves the providers whose metadata can arrive
// after tokscale first exposes a session id. Kimi and unknown clients retain the
// existing one-shot id-timestamp fallback.
const SESSION_METADATA_RESOLVERS = new Map([
  ['antigravity', { resolve: antigravitySessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['catpaw', { resolve: catpawSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['claude', { resolve: claudeSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['codebuddy', { resolve: codebuddySession.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['codex', { resolve: codexSession.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['cursor', { resolve: cursorSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['opencode', { resolve: opencodeSession.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['droid', { resolve: droidSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['kimi', { resolve: kimiSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: false }],
  ['dsh', { resolve: dshSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['devin', { resolve: devinSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  // Grok session ids are bare uuids, so the id-timestamp fallback above gives
  // them nothing and this flag only decides whether an unresolved id is retried
  // within the tick. grok writes `summary.json` after tokscale first exposes
  // the id, so it needs the retry.
  ['grok', { resolve: grokSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  ['workbuddy', { resolve: workbuddySession.resolveSessionMetadata, retryAfterTimestampFallback: true }],
  // ZCode keeps titles in its own CLI SQLite database, which tokscale's JSONL
  // scan never reads; the resolver shares the scan's home, and the retry
  // covers the tick where the database row lands after the usage does.
  ['zcode', { resolve: zcodeSessionMetadata.resolveSessionMetadata, retryAfterTimestampFallback: true }]
]);

function resolverDefinition(entry) {
  return typeof entry === 'function' ? { resolve: entry, retryAfterTimestampFallback: false } : entry;
}

function sessionRefsForPeriods(periods) {
  const refs = new Map();
  for (const period of Object.values(periods || {})) {
    for (const session of Object.values(period?.sessions || {})) {
      if (!session?.client || !session?.sessionId) continue;
      refs.set(`${session.client}:${session.sessionId}`, { client: session.client, sessionId: session.sessionId });
    }
  }
  return refs;
}

// Sessions the scan already attributed to a project, so the file-reading path
// can skip re-deriving one. Kept per session rather than as a single flag for
// the whole collection: a scan covers only the clients whose parser records a
// workspace, and one client answering must not stop another client's resolver
// from answering for itself.
function sessionsWithProject(periods) {
  const attributed = new Set();
  for (const period of Object.values(periods || {})) {
    for (const session of Object.values(period?.sessions || {})) {
      if (session?.client && session?.sessionId && session.projectId) {
        attributed.add(`${session.client}:${session.sessionId}`);
      }
    }
  }
  return attributed;
}

function sessionMetadataMap(periods, home = os.homedir(), deps = {}) {
  const refs = sessionRefsForPeriods(periods);
  const metadata = deps.metadataCache || new Map();
  const resolvedSessionKeys = deps.resolvedSessionKeys || new Set();
  const attemptedSessionKeys = deps.attemptedSessionKeys || new Set();
  const resolveProjects = deps.resolveProjects !== false;
  const byClient = new Map();
  for (const ref of refs.values()) {
    const key = `${ref.client}:${ref.sessionId}`;
    if (resolvedSessionKeys.has(key)) continue;
    if (!deps.retryMisses && attemptedSessionKeys.has(key)) continue;
    if (!byClient.has(ref.client)) byClient.set(ref.client, new Set());
    byClient.get(ref.client).add(ref.sessionId);
  }

  const resolvers = deps.sessionMetadataResolvers || SESSION_METADATA_RESOLVERS;
  const attributed = sessionsWithProject(periods);
  // One clock for the whole pass, so two providers resolved in the same tick
  // cannot disagree about whether a session is recent enough to read.
  const now = Number.isFinite(deps.now) ? deps.now : Date.now();
  const contextFor = (client) => ({
    client,
    deps,
    home,
    metadata,
    now,
    periods,
    resolveProjects,
    projectIdentity,
    isoFromDate,
    // Reading a transcript in full to recover its project path is the expensive
    // half of this pass, so it is skipped for the sessions that already have one.
    // Resolvers that carry their own path (it comes with the record they already
    // read) keep seeing `resolveProjects` itself and stay unconditional.
    fileSessionMetadata: (sessionId, filePath, existing) => fileSessionMetadata(
      sessionId,
      filePath,
      { deps, resolveProjects: resolveProjects && !attributed.has(`${client}:${sessionId}`) },
      existing
    )
  });
  for (const [client, entry] of resolvers) {
    const sessionIds = byClient.get(client);
    if (!sessionIds) continue;
    const definition = resolverDefinition(entry);
    if (typeof definition?.resolve !== 'function') continue;
    const resolved = definition.resolve(sessionIds, contextFor(client));
    for (const [sessionId, meta] of resolved) {
      const key = `${client}:${sessionId}`;
      metadata.set(key, meta);
      if (meta.projectId) resolvedSessionKeys.add(key);
    }
  }

  for (const ref of refs.values()) {
    const key = `${ref.client}:${ref.sessionId}`;
    if (resolvedSessionKeys.has(key) || metadata.has(key)) continue;
    const timestamp = timestampFromSessionId(ref.sessionId);
    if (timestamp) metadata.set(key, { startedAt: timestamp, lastUsedAt: timestamp });
    const definition = resolverDefinition(resolvers.get(ref.client));
    if (!definition?.retryAfterTimestampFallback) resolvedSessionKeys.add(key);
  }
  for (const ref of refs.values()) attemptedSessionKeys.add(`${ref.client}:${ref.sessionId}`);
  return metadata;
}

// Launch-entry attribution rides the same pass that resolves T3 bindings: the
// catalog this pass just read is what separates "read and unbound" (native)
// from "could not be read" (unavailable, which leaves an attribution already
// held in place rather than contradicting it). Directory evidence the provider
// resolvers recorded in the metadata cache joins here and wins over catalog
// absence, matching the binding's own evidence strength.
function applySessionEntryEvidence(session, evidence) {
  if (evidence === SESSION_ENTRY_EVIDENCE.verifiedT3) {
    session.sessionEntry = sessionEntryForEvidence(evidence, session.client);
    return;
  }
  if (evidence !== SESSION_ENTRY_EVIDENCE.native) return;
  // A retained T3 attribution is not contradicted by an unbound catalog:
  // Antigravity keeps its app link in the same situation, so the entry sticks
  // until a verified conflict revokes it.
  if (session.sessionEntry === SESSION_ENTRY_T3) return;
  const mapped = sessionEntryForEvidence(evidence, session.client);
  if (mapped) session.sessionEntry = mapped;
  else delete session.sessionEntry;
}

function applyT3SessionParents(periods, home = os.homedir(), deps = {}, targets, evidencePeriods = periods) {
  const candidates = (session) => {
    if (session.client !== 'codex') return [nativeAccountingId(session.client, session.sessionId)].filter(Boolean);
    if (session.nativeSessionId) return [nativeAccountingId('codex', session.nativeSessionId)].filter(Boolean);
    // A filename with several UUIDs is ambiguous without a verified header.
    const ids = String(session.sessionId).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
    return new Set(ids.map((id) => id.toLowerCase())).size > 1 ? []
      : [...new Set(codexSession.threadIdCandidates(session.sessionId).map(id => nativeAccountingId('codex', id)).filter(Boolean))];
  };
  const supported = (session) => supportsT3SessionClient(session?.client) && session.sessionId;
  function* sessions(period) {
    for (const key in period?.sessions || {}) yield period.sessions[key];
  }
  const children = targets ? [...targets].filter(supported)
    : Object.values(periods || {}).flatMap(period => [...sessions(period)]).filter(supported);
  if (!children.length) return true;
  const ids = new Map(children.map(session => [session, candidates(session)]));
  const nativeIds = [...new Set([...ids.values()].flat())];
  if (!nativeIds.length) return true;
  const { facts: relations, status, ownershipComplete, ambiguous, incompleteNativeIds, incompleteParentThreads } = readT3SessionRelationResult(nativeIds, {
    ...deps, homeDir: home, useEnvRoot: deps.scopedHome !== true,
    // Entry attribution derives from the same read, so the ownership status it
    // needs is always requested.
    includeOwnershipStatus: true
  });
  const links = new Map();
  const ownershipIsComplete = session =>
    ownershipComplete && !ids.get(session).some(id => incompleteNativeIds.has(id));
  const parentReadIsComplete = (session, link) =>
    ownershipIsComplete(session) && !incompleteParentThreads.has(link.threadId);
  for (const session of children) {
    const nativeKeys = ids.get(session).map(id => `${session.client}:${id}`);
    const matches = nativeKeys.map(key => relations.get(key)).filter(Boolean);
    const link = matches[0];
    const conflict = nativeKeys.some(key => ambiguous?.has(key))
      || matches.some(fact => fact.threadId !== link.threadId);
    if ((session.t3ThreadId || session.t3ParentLink)
      && (conflict || (session.client !== 'antigravity' && nativeKeys.length && !link && ownershipIsComplete(session)))) {
      revokeT3SessionLinks(session);
      delete session.sessionEntry;
      deps.revokedT3ThreadKeys?.add(`${session.client}:${session.sessionId}`);
      deps.entryRevokedKeys?.add(`${session.client}:${session.sessionId}`);
      continue;
    }
    // A conflict unattributes the session even when nothing links it yet: a
    // record that arrived holding only `sessionEntry: 't3'` loses that answer
    // the same way it would lose a stored thread id. Recording the key lets
    // the retained-range refresh clear the stale attribution from the anchor
    // and the past-day rows as well.
    if (conflict) {
      delete session.sessionEntry;
      deps.revokedT3ThreadKeys?.add(`${session.client}:${session.sessionId}`);
      deps.entryRevokedKeys?.add(`${session.client}:${session.sessionId}`);
      continue;
    }
    // A conclusive catalog read that finds no binding after a prior verified
    // one is a complete unbind, even when this fresh row never carried the
    // link: a full scan rebuilds rows without the stored edge, so only the
    // prior state can vouch for the binding. Recording the key keeps the
    // held-entry pass from resurrecting t3, while the conclusive
    // classification below still derives the native label. An inconclusive
    // read stays unavailable and retains the held entry, and Antigravity
    // keeps its independent ACP evidence.
    if (!link && !conflict && session.client !== 'antigravity'
      && nativeKeys.length && ownershipIsComplete(session) && status !== 'retryable'
      && deps.priorT3Bindings?.has(`${session.client}:${session.sessionId}`)) {
      if (session.sessionEntry === SESSION_ENTRY_T3) delete session.sessionEntry;
      deps.revokedT3ThreadKeys?.add(`${session.client}:${session.sessionId}`);
      deps.entryRevokedKeys?.add(`${session.client}:${session.sessionId}`);
    }
    if (link && matches.every(fact => fact.threadId === link.threadId)) {
      const completeParentRead = parentReadIsComplete(session, link);
      if (completeParentRead) deps.completeT3ParentRows?.add(session);
      if (session.t3ParentLink && (session.t3ThreadId !== link.threadId || (!link.parentThreadId && completeParentRead))) {
        delete session.parentSessionId;
        delete session.parentClient;
        delete session.t3ParentLink;
      }
      session.t3ThreadId = link.threadId;
    }
    const bound = link && matches.every(fact => fact.threadId === link.threadId);
    const directoryEvidence = deps.metadataCache?.get(`${session.client}:${session.sessionId}`)?.sessionEntryEvidence;
    // Positive directory evidence (a T3-owned store row) stands on its own.
    // Native evidence — from the catalog or from a native store row — still
    // needs this tick's binding check to have completed, because a native row
    // alone cannot prove the session is not bound in a catalog that was not
    // readable.
    applySessionEntryEvidence(session,
      bound || directoryEvidence === SESSION_ENTRY_EVIDENCE.verifiedT3
        ? SESSION_ENTRY_EVIDENCE.verifiedT3
        : (!nativeKeys.length || !ownershipIsComplete(session) || status === 'retryable'
          ? SESSION_ENTRY_EVIDENCE.unavailable
          : SESSION_ENTRY_EVIDENCE.native));
    // Native links, including Codex reviews, take precedence over app links.
    if ((!session.parentSessionId || session.t3ParentLink) && link?.parentThreadId
      && matches.every(fact => fact.parentThreadId === link.parentThreadId)) links.set(session, link);
  }
  if (status === 'retryable') return false;
  if (!links.size) return true;
  // History is parent evidence, never an additional lookup target on a watch
  // tick. Build only the requested parent indexes, and only when a link needs
  // resolution. Native-only refreshes share accounting maps rather than copy.
  const parentKeys = new Set([...links.values()].map(link => `${link.parentClient}:${link.parentNativeId}`));
  const parentThreads = new Set([...links.values()].map(link => link.parentThreadId));
  const parentClients = new Set([...links.values()].map(link => link.parentClient));
  const index = (sources) => {
    const native = new Map();
    const app = new Map();
    for (const period of new Set(sources)) for (const session of sessions(period)) {
      if (!supported(session)) continue;
      if (parentThreads.has(session.t3ThreadId)) app.set(session.t3ThreadId, session);
      if (!parentClients.has(session.client)) continue;
      for (const id of candidates(session)) {
        const key = `${session.client}:${id}`;
        if (!parentKeys.has(key)) continue;
        const previous = native.get(key);
        if (!previous || String(session.startedAt || session.sessionId).localeCompare(String(previous.startedAt || previous.sessionId)) < 0
          || (String(session.startedAt || session.sessionId) === String(previous.startedAt || previous.sessionId)
            && session.sessionId.localeCompare(previous.sessionId) < 0)) native.set(key, session);
      }
    }
    return { native, app };
  };
  let fallback;
  for (const [name, period] of Object.entries(periods || {})) {
    let local;
    for (const session of sessions(period)) {
      const link = links.get(session);
      if (!link) continue;
      const retainedParent = session.t3ParentLink
        && period.sessions?.[`${session.parentClient || session.client}:${session.parentSessionId}`];
      if (retainedParent?.t3ThreadId === link.parentThreadId) continue;
      local ||= index([evidencePeriods?.[name], period]);
      const key = `${link.parentClient}:${link.parentNativeId}`;
      let parent = local.native.get(key) || local.app.get(link.parentThreadId);
      if (!parent) {
        fallback ||= index([...Object.values(evidencePeriods || {}), ...Object.values(periods || {})]);
        parent = fallback.native.get(key) || fallback.app.get(link.parentThreadId);
      }
      if (!parent || (parent.client === session.client && parent.sessionId === session.sessionId)) {
        if (session.t3ParentLink && parentReadIsComplete(session, link)) {
          delete session.parentSessionId;
          delete session.parentClient;
          delete session.t3ParentLink;
        }
        continue;
      }
      session.parentSessionId = parent.sessionId;
      if (parent.client !== session.client) session.parentClient = parent.client;
      else delete session.parentClient;
      session.t3ParentLink = true;
    }
  }
  return true;
}

// Upgrade only identities in a retained anchor. Historical titles, projects,
// timestamps and live context must not be refreshed by this one-time pass.
function applySessionIdentities(periods, home, deps = {}) {
  const sessions = Object.values(periods || {}).flatMap(period => Object.values(period?.sessions || {}));
  const codexRows = sessions.filter(session => session.client === 'codex' && !session.nativeSessionId);
  const ids = new Set(codexRows.map(session => session.sessionId));
  const nativeIds = codexSession.resolveSessionIdentities(ids, { home, deps });
  for (const session of codexRows) {
    const nativeId = nativeIds.get(session.sessionId);
    if (nativeId) session.nativeSessionId = nativeId;
  }
  return deps.deferT3SessionParents || applyT3SessionParents(periods, home, deps);
}

function applySessionMetadata(periods, home, deps = {}) {
  const metadata = sessionMetadataMap(periods, home, deps);
  for (const [periodName, period] of Object.entries(periods || {})) {
    for (const [key, session] of Object.entries(period?.sessions || {})) {
      const meta = metadata.get(key);
      const scanTitleFallbacks = deps.scanTitleFallbacks;
      if (scanTitleFallbacks && !scanTitleFallbacks.has(session)) scanTitleFallbacks.set(session, session.title);
      const titleFallback = scanTitleFallbacks ? scanTitleFallbacks.get(session) : meta?.titleFallback;
      // Restore only the catalog title we replaced, leaving newer native labels.
      // A fresh scan's original title is native evidence, regardless of whether
      // its text equals the invalidated catalog title.
      if ((scanTitleFallbacks && (meta?.invalidatedTitle || deps.invalidatedTitleKeys?.has(key)))
        || (meta?.invalidatedTitle && session.title === meta.invalidatedTitle)
        || (deps.invalidatedTitleKeys?.has(key) && session.title === deps.t3Titles?.[key])) {
        if (titleFallback) session.title = titleFallback;
        else delete session.title;
      }
      if (!meta) continue;
      if ((meta.t3Title || meta.catalogTitle) && !Object.prototype.hasOwnProperty.call(meta, 'titleFallback')) {
        meta.titleFallback = session.title;
      }
      if (meta.parentSessionId && meta.parentSessionId !== session.sessionId && !session.parentSessionId) {
        session.parentSessionId = meta.parentSessionId;
      }
      if (meta.title) session.title = meta.title;
      if (session.client === 'codex' && meta.nativeSessionId) session.nativeSessionId = meta.nativeSessionId;
      // A catalog title is not evidence about transcript state or activity.
      if (meta.titleOnly === true) continue;
      if (meta.lastUsedAt && (!session.lastUsedAt || Date.parse(meta.lastUsedAt) > Date.parse(session.lastUsedAt))) session.lastUsedAt = meta.lastUsedAt;
      // A catalog can report the current context independently of its title.
      // An explicit empty reading clears an earlier reading after compaction.
      if (Object.hasOwn(meta, 'contextWindow')) {
        const sessionContext = !meta.catalogOnly || shouldReadSessionContext(session.lastUsedAt, deps.now)
          ? normalizeSessionContext(meta) : null;
        Object.assign(session, sessionContext || { contextTokens: 0, contextWindow: 0 });
      }
      if (meta.catalogOnly === true) {
        // Antigravity supplies a turn reading independently of its title and
        // workspace fields. Older catalogs may supply only the latter.
        if (typeof meta.turnEnded === 'boolean') session.turnEnded = meta.turnEnded;
        // A summary may supply a missing workspace, but a decoded scan path
        // remains authoritative.
        const sources = deps.catalogProjects?.[periodName];
        const owned = deps.catalogProjectRows?.has(session);
        if (meta.projectId && (!session.projectId || owned)) {
          session.projectId = meta.projectId;
          if (meta.projectLabel) session.projectLabel = meta.projectLabel;
          deps.catalogProjectRows?.add(session);
          if (sources) sources[key] = meta.projectId;
        } else if (owned && meta.catalogProjectResolved) {
          delete session.projectId;
          delete session.projectLabel;
          if (sources) delete sources[key];
        } else if (!session.projectId && !meta.catalogProjectResolved && sources?.[key]) {
          session.projectId = sources[key];
          session.projectLabel = deps.catalogProjects?.labels?.[sources[key]]
            || deps.catalogProjectFallbacks?.[periodName]?.sessions?.[key]?.projectLabel;
          deps.catalogProjectRows?.add(session);
        } else if (sources && !owned) {
          delete sources[key];
        }
        continue;
      }
      if (meta.startedAt && (!session.startedAt || Date.parse(meta.startedAt) < Date.parse(session.startedAt))) session.startedAt = meta.startedAt;
      if (meta.projectId) session.projectId = meta.projectId;
      if (meta.projectLabel) session.projectLabel = meta.projectLabel;
      if (meta.sessionKind) session.sessionKind = meta.sessionKind;
      if (Object.prototype.hasOwnProperty.call(meta, 'latestModel')) session.latestModel = normalizeLatestModel(meta.latestModel, session.client);
      if (Object.prototype.hasOwnProperty.call(meta, 'promptCache')) session.promptCache = meta.promptCache;
      if (isSessionReasoningEffortClient(session.client) && Object.prototype.hasOwnProperty.call(meta, 'reasoningEffort')) {
        session.reasoningEffort = normalizeReasoningEffort(meta.reasoningEffort);
      }
      if (session.client === 'codex' && typeof meta.waitingForInput === 'boolean') {
        session.waitingForInput = meta.waitingForInput;
      }
      // The three states mean different things and are copied as they are:
      // `true` is a finished turn, `false` is one that is open, and absent is a
      // client that reports no boundary at all. Only the last may leave an
      // earlier reading in place — a `false` has to reach the record so that
      // the merge can clear a `true` from a previous tick.
      if (meta.turnEnded === true || meta.turnEnded === false) {
        session.turnEnded = meta.turnEnded;
      } else {
        delete session.turnEnded;
      }
    }
  }
  return deps.deferT3SessionParents || applyT3SessionParents(periods, home, deps);
}

module.exports = {
  applySessionMetadata,
  applyT3SessionParents,
  applySessionIdentities,
  applyTokscaleSessionMetadata,
  // Compatibility aliases for existing callers; metadata now includes titles,
  // projects, and session kind in addition to timestamps.
  applySessionTimestamps: applySessionMetadata,
  projectIdentity,
  projectPathFromJsonl,
  sessionMetadataMap,
  sessionTimestampMap: sessionMetadataMap
};
