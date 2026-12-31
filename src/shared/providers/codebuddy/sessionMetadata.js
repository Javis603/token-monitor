'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { findExtensionSessions } = require('./extension');
const { findSessionFiles } = require('../../sessionFiles');
const { codebuddyProjectsRoots } = require('./paths');
const { findRecentSubagentSessionFiles, subagentParents } = require('./subagents');
const { RUNNING_WINDOW_MS } = require('../../sessionLive');
const {
  assistantStatus,
  cleanTitle,
  isTurnStepRecord,
  isTurnTerminalRecord,
  isUserPromptRecord
} = require('./transcript');

// One bounded pass over a transcript answers both things the scan cannot:
// the title (an `ai-title` record the client writes when it names a session)
// and the turn boundary (response statuses, tool steps and terminal records).
// They ride together because they must — a second pass would re-read every transcript per
// tick for a field that sits in the same file, which is the same reason
// providers/claude/sessionMetadata.js reads its two fields out of one scan.
//
// The cache intentionally outlives one collection tick: a tick asks about every
// session the scan reported, and an idle transcript must not be re-read for
// each one. Size+mtime (plus the file identity, so a replaced file with equal
// size and timestamp is not mistaken for the old one) is the whole invalidation
// policy — a transcript that changed is re-read in full rather than resumed
// from its last offset. That costs one full read per *changed* file per tick,
// which is the session being written right now, while the scan-all cost the
// cache exists to avoid stays a stat per session.
const metadataCache = new Map();
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 64 * 1024;

function emptyState() {
  return {
    customTitle: '',
    title: '',
    status: '',
    userSinceStop: false,
    trailing: Buffer.alloc(0),
    droppingLongLine: false
  };
}

function applyLine(state, line) {
  if (line.length === 0) return;
  let entry;
  try {
    entry = JSON.parse(line.toString('utf8'));
  } catch (_) {
    return; // a torn trailing write, or a record this reader has no use for
  }
  if (entry?.type === 'custom-title' || entry?.type === 'ai-title') {
    // WorkBuddy lets the user rename a conversation (`custom-title`), which
    // outranks the generated one; the client otherwise rewrites `ai-title` as
    // the session evolves, so the newest non-empty one wins. A record that
    // cleans down to nothing is not an answer and must not erase the title
    // already read.
    const title = cleanTitle(entry.customTitle ?? entry.aiTitle);
    if (!title) return;
    if (entry.type === 'custom-title') state.customTitle = title;
    else state.title = title;
    return;
  }
  const status = assistantStatus(entry);
  if (status) {
    state.status = status;
    // The response answered, so any prompt the user sent before it belongs to
    // the turn this record closes.
    state.userSinceStop = false;
    return;
  }
  if (isTurnTerminalRecord(entry)) {
    state.status = 'terminal';
    state.userSinceStop = false;
    return;
  }
  if (isTurnStepRecord(entry)) {
    // A cancelled call's result can land after the terminal record. A result
    // never starts a turn, so only a new call or new reasoning reopens one.
    if (state.status === 'terminal' && entry.type === 'function_call_result') return;
    state.status = 'working';
    return;
  }
  if (isUserPromptRecord(entry)) {
    // A prompt accepted after the last response means that response no longer
    // describes the current turn: without this the finished status would latch
    // and a session that had just been prompted would keep reading as finished
    // until the model answered again.
    state.userSinceStop = true;
  }
}

function consumeBytes(state, chunk) {
  const bytes = state.trailing.length > 0
    ? Buffer.concat([state.trailing, chunk])
    : chunk;
  let lineStart = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue;
    if (!state.droppingLongLine) {
      let lineEnd = index;
      if (lineEnd > lineStart && bytes[lineEnd - 1] === 0x0d) lineEnd -= 1;
      const line = bytes.subarray(lineStart, lineEnd);
      // The bound is applied per record rather than per read chunk, so a record
      // is dropped on its own length and never on where a chunk happened to end.
      // Records over it are dropped, not retained: a transcript holds arbitrary
      // sizes — tool output is what every oversized record is, and one
      // `function_call_result` on a real machine was 2 MB — while the reading
      // that can be lost is a turn boundary, never a title (an `ai-title` record
      // is a few hundred bytes). Measured over 53248 records, 313 exceeded this
      // bound and only 3 of those were `message` records. Dropping leaves the
      // previous reading in place, where a client that states nothing at all
      // falls back to the recency window.
      if (line.length <= MAX_LINE_BYTES) applyLine(state, line);
    }
    state.droppingLongLine = false;
    lineStart = index + 1;
  }

  const remainder = bytes.subarray(lineStart);
  if (remainder.length > MAX_LINE_BYTES) {
    // A record still being written is already over the bound, so it is dropped
    // now and its remaining bytes are discarded until its newline arrives.
    state.droppingLongLine = true;
    state.trailing = Buffer.alloc(0);
  } else {
    state.trailing = Buffer.from(remainder);
  }
}

function scanRange(fd, size, state, fsApi) {
  let position = 0;
  let remaining = size;
  while (remaining > 0) {
    const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, remaining));
    const bytesRead = fsApi.readSync(fd, buffer, 0, buffer.length, position);
    if (bytesRead <= 0) break;
    consumeBytes(state, buffer.subarray(0, bytesRead));
    position += bytesRead;
    remaining -= bytesRead;
  }
  // A complete final record is valid even when the writer has not emitted its
  // newline yet.
  if (!state.droppingLongLine && state.trailing.length > 0) applyLine(state, state.trailing);
}

// `true` is a finished turn, `false` one that is open, and `undefined` a
// transcript that states no boundary at all. The three are forwarded as they
// are: only the last may leave an earlier reading in place.
function turnEndedOf(state) {
  if (!state.status) return undefined;
  if (state.userSinceStop) return false;
  return state.status === 'completed' || state.status === 'terminal';
}

function readSessionMetadata(filePath, deps = {}) {
  const file = String(filePath || '');
  if (!file) return { title: '', turnEnded: undefined };
  const cache = deps.cache || metadataCache;
  const fsApi = deps.fs || fs;
  const cached = cache.get(file);
  let fd;
  let stat;
  try {
    stat = fsApi.statSync(file);
    const identity = `${String(stat.dev ?? '')}:${String(stat.ino ?? '')}`;
    if (
      cached
      && cached.identity === identity
      && cached.size === stat.size
      && cached.mtimeMs === stat.mtimeMs
    ) {
      return { title: cached.title, turnEnded: cached.turnEnded };
    }
    const state = emptyState();
    fd = fsApi.openSync(file, 'r');
    scanRange(fd, stat.size, state, fsApi);
    const metadata = { title: state.customTitle || state.title, turnEnded: turnEndedOf(state) };
    cache.set(file, { ...metadata, identity, size: stat.size, mtimeMs: stat.mtimeMs });
    return metadata;
  } catch (_) {
    // A successful stat means the file is not the one the cache describes, and
    // what was written since may have reopened the turn. Its title still stands.
    return { title: cached?.title || '', turnEnded: stat ? undefined : cached?.turnEnded };
  } finally {
    if (fd !== undefined) {
      try { fsApi.closeSync(fd); } catch (_) {}
    }
  }
}

// Sub-agent transcripts are named after the agent, so the name lookup misses
// them. Only the turn state is taken from one: usage, times and project are the
// scan's own, and a value read only inside this window would change once the
// session leaves it. Past the window the row reads as idle either way.
function applySubagentTurns(roots, sessionIds, context, result) {
  const { deps, now, periods, client = 'codebuddy' } = context;
  const today = periods?.today?.sessions;
  const since = now - RUNNING_WINDOW_MS;
  const wanted = [...sessionIds].filter((sessionId) => (
    !result.has(sessionId) && Date.parse(today?.[`${client}:${sessionId}`]?.lastUsedAt) >= since
  ));
  const files = findRecentSubagentSessionFiles(roots, wanted, { since, ...deps.codebuddySubagentDeps });
  for (const [sessionId, filePath] of files) {
    const { turnEnded } = readSessionMetadata(filePath, deps.codebuddyMetadataDeps);
    result.set(sessionId, turnEnded === undefined ? {} : { turnEnded });
  }
}

// WorkBuddy writes the same transcript family under its own roots, so both
// clients share this reader and differ only in where their projects live and
// in whether the VS Code extension store exists for them.
function createProjectsResolver(projectsRoots, { extension = false } = {}) {
  return (sessionIds, context) => {
    const { deps, metadata, client = 'codebuddy' } = context;
    const result = new Map();
    const files = new Map();
    const roots = projectsRoots(context);
    const candidates = new Map();
    const periods = [
      ...Object.values(context.periods || {}),
      ...Object.values(deps.retainedProjectPeriods || {})
    ];
    for (const root of roots) {
      const children = new Map();
      const onFile = client === 'workbuddy' ? (dir, name) => {
        if (!/^agent-.+\.jsonl$/.test(name)) return;
        const parts = path.relative(root, dir).split(path.sep);
        const index = parts.indexOf('subagents', 2);
        if (index < 0) return;
        const parent = parts[index - 1];
        // A previous metadata pass may have resolved the parent already.
        if (periods.some(period => period?.sessions?.[`workbuddy:${parent}`])) {
          children.set(path.join(dir, name), parent);
        }
      } : undefined;
      if (onFile) candidates.set(root, children);
      for (const [sessionId, filePath] of findSessionFiles(root, sessionIds, { onFile })) {
        if (!files.has(sessionId)) files.set(sessionId, filePath);
      }
    }
    for (const [sessionId, filePath] of files) {
      const local = readSessionMetadata(filePath, deps.codebuddyMetadataDeps);
      // Timestamps and project attribution come from the shared helper, which
      // reads `cwd` out of the same transcript the scan already reported a
      // project for — so only the two fields the scan cannot answer are added
      // here.
      const meta = context.fileSessionMetadata(
        sessionId,
        filePath,
        metadata.get(`${client}:${sessionId}`)
      );
      // A named WorkBuddy transcript supersedes any earlier directory inference.
      if (client === 'workbuddy') {
        delete meta.parentSessionId;
        deps.rejectedWorkBuddyParents?.add(`workbuddy:${sessionId}`);
      }
      result.set(sessionId, {
        ...meta,
        ...(local.title ? { title: local.title } : {}),
        ...(local.turnEnded === undefined ? {} : { turnEnded: local.turnEnded })
      });
    }
    applySubagentTurns(roots, sessionIds, context, result);
    if (files.size < sessionIds.size && candidates.size) {
      const parents = new Map();
      for (const [root, children] of candidates) subagentParents(root, children, parents, deps.codebuddySubagentDeps);
      for (const [id, parentSessionId] of parents) {
        if (!sessionIds.has(id) || files.has(id)) continue;
        if (!parentSessionId) deps.rejectedWorkBuddyParents?.add(`workbuddy:${id}`);
        // Don't mask the session-id timestamp fallback for a first-pass conflict.
        if (!parentSessionId && !metadata.get(`workbuddy:${id}`)?.parentSessionId) continue;
        result.set(id, { ...result.get(id), parentSessionId: parentSessionId || undefined });
      }
    }
    if (extension) applyExtensionMetadata(sessionIds, context, result);
    return result;
  };
}

function resolveSessionMetadata(sessionIds, context) {
  return createProjectsResolver(
    ({ home, deps }) => codebuddyProjectsRoots({
      homeDir: home, env: deps.env, platform: deps.platform, kettuPaths: deps.kettuPaths, useEnvRoots: !deps.scopedHome
    }),
    { extension: true }
  )(sessionIds, context);
}

// Sessions reported from the VS Code extension's own store have no CLI
// transcript to find, so the projects walk above answers nothing for them.
// Their title and workspace come from the extension's two index levels, and
// the turn boundary from the request's own completion state — a state field
// the client maintains per model call, in the role of the CLI transcript's
// assistant `status`.
function applyExtensionMetadata(sessionIds, context, result) {
  const { deps, home } = context;
  const options = {
    homeDir: home,
    env: deps.env,
    platform: deps.platform,
    fs: deps.fs,
    dataRoots: deps.codebuddyExtensionDataRoots
  };
  const unresolved = Array.from(sessionIds).filter((sessionId) => !result.has(sessionId));
  for (const [sessionId, extension] of findExtensionSessions(unresolved, options)) {
    const identity = extension.workspaceFolder
      && context.resolveProjects !== false
      && typeof context.projectIdentity === 'function'
      ? context.projectIdentity(extension.workspaceFolder)
      : {};
    // `complete` is a finished model call; a stated other state is one still
    // running, and no request at all is no evidence — the same three states
    // the CLI transcript reader forwards.
    const turnEnded = !extension.state
      ? undefined
      : extension.state === 'complete';
    result.set(sessionId, {
      ...(identity.projectId ? { projectId: identity.projectId, projectLabel: identity.projectLabel } : {}),
      ...(extension.title ? { title: extension.title } : {}),
      ...(turnEnded === undefined ? {} : { turnEnded })
    });
  }
}

module.exports = { createProjectsResolver, readSessionMetadata, resolveSessionMetadata };
