'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  indexDshSessionHeaders,
  preferredDshSessionFileInDirectory,
  readDshSessionHeader,
  readDshSessionState,
  resolveDshSessionsRoots
} = require('./sessionFiles');
const { shouldReadSessionContext } = require('../../sessionContext');

// This cache intentionally outlives one collection tick. The resolved sessions
// root is part of the key because one process decorates the native home and
// multiple WSL homes; the same id may exist in more than one after a clone or
// migration.
const sessionFileCache = new Map();

function directoryStatFingerprint(dir) {
  try {
    const stat = fs.statSync(dir, { bigint: true });
    return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (_) {
    return '';
  }
}

function resolveSessionMetadata(sessionIds, context) {
  const { deps, home, isoFromDate, resolveProjects, projectIdentity } = context;
  const result = new Map();
  const fileCache = deps.dshSessionFileCache || sessionFileCache;
  // Windows directory timestamps can remain unchanged across a create observed
  // in the same collection window. Verify the preferred generation in
  // this one already-known session directory instead of trusting that stat as
  // an invalidation signal. This is still bounded per session and never walks
  // the whole DSH sessions tree.
  const directoryFingerprintsReliable = deps.dshDirectoryFingerprintsReliable
    ?? (process.platform !== 'win32');
  const roots = resolveDshSessionsRoots({
    homeDir: home, env: deps.env, platform: deps.platform, kettuPaths: deps.kettuPaths, useEnvRoots: !deps.scopedHome
  });
  // A migrated profile can leave its old, still readable file behind. Rebuild
  // the index on a root change without retaining one cache per configuration.
  const sources = JSON.stringify(roots);
  const cacheKey = (id) => `${roots[0]}\u0000${id}`;
  const cached = (key) => {
    const entry = fileCache.get(key);
    return entry?.sources === sources ? entry : undefined;
  };
  if ([...sessionIds].some(id => !cached(cacheKey(id)))) {
    const buildIndex = deps.indexDshSessionHeaders || indexDshSessionHeaders;
    const index = buildIndex({ sessionsRoots: roots });
    for (const [sessionId, indexedEntry] of index) {
      const key = cacheKey(sessionId);
      if (cached(key)) continue;
      const directory = path.dirname(indexedEntry.filePath);
      // Capture this before the final per-directory selection. A generation
      // created during the whole-tree index is selected now; one landing after
      // this point changes the fingerprint and is promoted on the next tick.
      const directoryFingerprint = directoryStatFingerprint(directory);
      let entry = indexedEntry;
      const preferredPath = preferredDshSessionFileInDirectory(directory);
      if (preferredPath && preferredPath !== indexedEntry.filePath) {
        const preferredHeader = readDshSessionHeader(preferredPath);
        if (preferredHeader?.id === sessionId) {
          entry = { filePath: preferredPath, createdAt: preferredHeader.createdAt, cwd: preferredHeader.cwd };
        }
      }
      let statFingerprint = '';
      try {
        const stat = fs.statSync(entry.filePath);
        statFingerprint = `${stat.size}:${stat.mtimeMs}`;
      } catch (_) { /* file vanished mid-scan */ }
      fileCache.set(key, { ...entry, sources, statFingerprint, directoryFingerprint });
    }
  }

  for (const sessionId of sessionIds) {
    const key = cacheKey(sessionId);
    let entry = cached(key);
    if (!entry) continue;
    const directoryFingerprint = directoryStatFingerprint(path.dirname(entry.filePath));
    const directoryFingerprintChanged = directoryFingerprint
      && entry.directoryFingerprint
      && directoryFingerprint !== entry.directoryFingerprint;
    if (directoryFingerprintChanged || !directoryFingerprintsReliable) {
      const preferredPath = preferredDshSessionFileInDirectory(path.dirname(entry.filePath));
      if (preferredPath && preferredPath !== entry.filePath) {
        const preferredHeader = readDshSessionHeader(preferredPath);
        if (preferredHeader?.id === sessionId) {
          entry = {
            sources,
            filePath: preferredPath,
            createdAt: preferredHeader.createdAt,
            cwd: preferredHeader.cwd,
            statFingerprint: '',
            directoryFingerprint,
            sessionState: undefined
          };
          fileCache.set(key, entry);
        }
      }
    }
    if (directoryFingerprint && entry.directoryFingerprint !== directoryFingerprint) {
      entry.directoryFingerprint = directoryFingerprint;
      fileCache.set(key, entry);
    }

    let lastUsedAt = '';
    let statFingerprint = '';
    try {
      const stat = fs.statSync(entry.filePath);
      lastUsedAt = isoFromDate(stat.mtime);
      statFingerprint = `${stat.size}:${stat.mtimeMs}`;
    } catch (_) { /* file vanished mid-scan */ }
    // A torn initial header may become readable after the file changes. Known
    // createdAt values are immutable in DSH's append-only log and need no retry.
    if (entry.createdAt === undefined && statFingerprint && statFingerprint !== entry.statFingerprint) {
      const refreshed = readDshSessionHeader(entry.filePath);
      if (refreshed?.id === sessionId) {
        entry = { ...entry, createdAt: refreshed.createdAt, cwd: refreshed.cwd, statFingerprint };
      } else {
        entry.statFingerprint = statFingerprint;
      }
      fileCache.set(key, entry);
    }
    const readState = deps.readDshSessionState || readDshSessionState;
    const sessionState = readState(entry.filePath, entry.sessionState);
    if (sessionState !== entry.sessionState) {
      entry = { ...entry, sessionState };
      fileCache.set(key, entry);
    }
    const startedAt = isoFromDate(Number(entry.createdAt));
    if (!startedAt && !lastUsedAt) continue;
    // The context window and its occupancy come out of the same incremental
    // fold as the title, so nothing is re-read to obtain them — the recency
    // gate here only decides whether a reading is still describing something
    // current enough to report, and is shared with the providers whose
    // readings do cost a file read.
    const live = shouldReadSessionContext(lastUsedAt || startedAt, context.now);
    // The turn boundary comes out of the same fold as the title and the context
    // pair, so no extra read is spent on it. It is reported for every session,
    // not only a recent one: whether the transcript said the turn finished is
    // what stops a session reading as running, and the recency window would
    // otherwise keep it green for its whole length.
    result.set(sessionId, {
      // The directory bucket is opaque; only the transcript's workspace path
      // can join DSH usage to the same project as other tracked tools.
      ...(resolveProjects && typeof entry.cwd === 'string' ? projectIdentity(entry.cwd) : {}),
      startedAt: startedAt || lastUsedAt,
      lastUsedAt: lastUsedAt || startedAt,
      ...(sessionState?.title ? { title: sessionState.title } : {}),
      // Forwarded in both directions, as with the other readers: `false`
      // records an open turn and has to clear a `true` from an earlier tick.
      ...(typeof sessionState?.turnEnded === 'boolean' ? { turnEnded: sessionState.turnEnded } : {}),
      ...(live ? { contextWindow: sessionState?.contextWindow, contextTokens: sessionState?.contextTokens } : {})
    });
  }
  return result;
}

module.exports = { resolveSessionMetadata };
