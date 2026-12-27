'use strict';

const fs = require('node:fs');
const path = require('node:path');

// CodeBuddy keeps each sub-agent's conversation beside the session that spawned it:
//
//   <projectsRoot>/<mangled-cwd>/<parentSessionId>/subagents/agent-{agentId}.jsonl
//
// tokscale reports every one of those files as its own `codebuddy` session,
// keyed on the top-level `sessionId` its ordinary records carry — the
// sub-agent's own UUIDv7 session id, which appears nowhere in the file name.
// The name-based findSessionFiles therefore cannot resolve one, and Session
// Detail for a scan-reported sub-agent session reads as missing even though
// the transcript is on disk.
//
// Two fields look like the answer and are not:
//   - `_meta.baggage`'s `codebuddy.session_id` is the PARENT session id;
//     matching on it would resolve every sub-agent session to its parent file.
//   - a `session-meta` record's `sessionId` is the agent id
//     (`agent-{agentId}`), not a session id.
//
// Sub-agent usage is the scan's own per-session accounting; nothing here
// merges it into the parent, which would double-count against tokscale.
//
// Detail and activity share the walk and the bounded read of each candidate's first
// records. Session Detail opens on demand, considers every transcript and caches
// nothing. The collector asks per tick, so its lookup opens only transcripts
// written since a cutoff and remembers what each one states. The client nests
// sub-agents up to a fixed depth, so the walk is depth-agnostic rather than tied
// to the observed layout.

const FIRST_READ_BYTES = 256 * 1024;
const MAX_SCAN_LINES = 16;

// A single path segment only — separators would let the walk escape the root.
function isSingleSegmentId(sessionId) {
  const id = String(sessionId || '');
  return Boolean(id)
    && id !== '.'
    && id !== '..'
    && !id.includes('\0')
    && !/[\\/]/.test(id);
}

// The session id a record identifies, or '' when it identifies none. A
// `session-meta` record is skipped on purpose: its sessionId is the agent id.
function sessionIdOfRecord(raw) {
  let entry;
  try { entry = JSON.parse(raw.toString('utf8')); } catch (_) { return ''; }
  if (!entry || typeof entry !== 'object' || entry.type === 'session-meta') return '';
  const sessionId = entry.sessionId;
  return typeof sessionId === 'string' && sessionId ? sessionId : '';
}

// The first stated session id in a transcript, read from one bounded chunk.
// Empty lines and torn writes are skipped rather than treated as an answer:
// the writer may still be mid-record when the detail opens.
function sessionIdOfFile(filePath, fsApi) {
  let fd;
  try {
    fd = fsApi.openSync(filePath, 'r');
    const buffer = Buffer.alloc(FIRST_READ_BYTES);
    const bytesRead = fsApi.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return '';
    const chunk = buffer.subarray(0, bytesRead);
    let start = 0;
    for (let line = 0; line < MAX_SCAN_LINES && start < chunk.length; line += 1) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      const raw = chunk.subarray(start, end);
      start = newline === -1 ? chunk.length : newline + 1;
      if (raw.length === 0) continue;
      const sessionId = sessionIdOfRecord(raw);
      if (sessionId) return sessionId;
    }
    return '';
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fsApi.closeSync(fd); } catch (_) {}
    }
  }
}

// Visits sub-agent transcripts until `visit` returns true. Candidates are the
// `.jsonl` files under any `subagents` directory, plus any `agent-*.jsonl`
// elsewhere in the tree, so a layout the client has not been observed to emit
// still resolves; a file that states no session id simply never matches.
function visitSubagentFiles(dir, fsApi, visit, underSubagents = false) {
  let entries;
  try { entries = fsApi.readdirSync(dir, { withFileTypes: true }); } catch (_) { return false; }
  for (const entry of entries) {
    const nextPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (visitSubagentFiles(nextPath, fsApi, visit, underSubagents || entry.name === 'subagents')) return true;
    } else if (
      entry.isFile()
      && entry.name.endsWith('.jsonl')
      && (underSubagents || /^agent-.+\.jsonl$/.test(entry.name))
      && visit(nextPath)
    ) return true;
  }
  return false;
}

// The sub-agent transcript reported under `sessionId`, or '' when the projects
// root holds none.
function findSubagentSessionFile(root, sessionId, options = {}) {
  if (!isSingleSegmentId(sessionId)) return '';
  const rootDir = String(root || '');
  if (!rootDir) return '';
  const fsApi = options.fs || fs;

  let found = '';
  visitSubagentFiles(rootDir, fsApi, (file) => {
    if (sessionIdOfFile(file, fsApi) !== sessionId) return false;
    found = file;
    return true;
  });
  return found;
}

// root -> transcript path -> { identity, sessionId }. A transcript never changes
// the session it belongs to, so an entry holds until the file is replaced.
const recentFileCache = new Map();
// Grouping can read idle duplicates that never qualified for live lookup.
const groupingFileCache = new Map();

function fileStat(filePath, fsApi) {
  try {
    const stat = fsApi.statSync(filePath);
    return { identity: `${stat.dev}:${stat.ino}`, mtimeMs: stat.mtimeMs };
  } catch (_) {
    return null;
  }
}

function cachedSessionId(file, stat, known, fsApi) {
  const entry = known.get(file);
  if (entry?.identity === stat.identity) return entry.sessionId;
  const sessionId = sessionIdOfFile(file, fsApi);
  // Nothing stated yet: the writer may still be on the first record.
  if (sessionId) known.set(file, { identity: stat.identity, sessionId });
  return sessionId;
}

// Reuse the ordinary filename walk. Only inspect
// families represented in the scan, even when the child is long since idle.
function subagentParents(root, candidates, parents, { fs: fsApi = fs, groupingCache: cache = groupingFileCache } = {}) {
  const known = cache.get(root) || new Map();
  cache.set(root, known);
  for (const [file, parent] of candidates) {
    const stat = fileStat(file, fsApi);
    if (!stat) continue;
    const id = cachedSessionId(file, stat, known, fsApi);
    if (!id || id === parent) continue;
    parents.set(id, parents.has(id) && parents.get(id) !== parent ? '' : parent);
  }
}

// The transcripts of `sessionIds` in any of `roots`, as sessionId -> path. Ids
// already located cost one stat each. Only when one is still missing are the
// roots walked, in order, and a walk opens only transcripts written at or after
// `since`. The cutoff bounds that search, not the answer: a located transcript
// that has since gone quiet still states its session's turn.
function findRecentSubagentSessionFiles(roots, sessionIds, { since, fs: fsApi = fs, cache = recentFileCache }) {
  const wanted = new Set(sessionIds);
  const found = new Map();
  if (wanted.size === 0) return found;

  for (const root of roots) {
    const known = cache.get(root) || new Map();
    cache.set(root, known);
    for (const [file, entry] of known) {
      if (!wanted.has(entry.sessionId)) continue;
      if (fileStat(file, fsApi)?.identity !== entry.identity) {
        known.delete(file);
        continue;
      }
      found.set(entry.sessionId, file);
      wanted.delete(entry.sessionId);
    }
  }

  for (const root of roots) {
    if (wanted.size === 0) break;
    const known = cache.get(root);
    visitSubagentFiles(root, fsApi, (file) => {
      const stat = fileStat(file, fsApi);
      if (!stat || stat.mtimeMs < since) return false;
      const sessionId = cachedSessionId(file, stat, known, fsApi);
      if (sessionId && wanted.delete(sessionId)) found.set(sessionId, file);
      return wanted.size === 0;
    });
  }
  return found;
}

module.exports = { findRecentSubagentSessionFiles, findSubagentSessionFile, subagentParents };
