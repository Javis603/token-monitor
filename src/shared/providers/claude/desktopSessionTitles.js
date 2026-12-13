'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CLAUDE_DESKTOP_APP_ROOTS } = require('../../clientSourceRegistration');

// Claude Desktop keeps Code and Cowork session metadata in
// `claude-code-sessions/<account>/<org>/local_<id>.json` and
// `local-agent-mode-sessions/<account>/<org>/local_<id>.json`, linked to the
// CLI transcript by `cliSessionId`. Sessions spawned through Remote Control or
// Cowork may not write that title into a `~/.claude` transcript, and Cowork
// metadata carries `userSelectedFolders` for the user-selected project paths.
// Parsed entries are reused while a file's size and mtime are unchanged; each
// root's map is rebuilt per read, so removed sessions drop out.
const rootCache = new Map();
const MAX_METADATA_FILE_BYTES = 2 * 1024 * 1024;

function sanitizeSelectedFolders(value) {
  if (!Array.isArray(value)) return undefined;
  const folders = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!path.posix.isAbsolute(trimmed) && !/^(?:[a-z]:[\\/]|\\\\)/i.test(trimmed)) continue;
    folders.add(trimmed);
  }
  // Only an explicit empty list confirms removal. Invalid data is a read miss.
  return value.length && !folders.size ? undefined : [...folders];
}

function childDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function sessionFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^local_.+\.json$/.test(entry.name))
      .map((entry) => path.join(dir, entry.name));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function readEntry(file, previous, onReadError) {
  const unavailable = () => {
    onReadError();
    // A torn replacement still belongs to the old ID until it can be read.
    return previous && { ...previous, retry: true };
  };
  try {
    const stat = fs.statSync(file);
    if (previous && !previous.retry && previous.ino === stat.ino && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
      return previous;
    }
    if (stat.size > MAX_METADATA_FILE_BYTES) return unavailable();
    const session = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cliSessionId = typeof session?.cliSessionId === 'string' ? session.cliSessionId.trim() : '';
    if (!cliSessionId) return unavailable();
    return {
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      cliSessionId,
      outputCwd: typeof session?.cwd === 'string' && /[\\/]outputs[\\/]*$/i.test(session.cwd) ? session.cwd : '',
      title: typeof session?.title === 'string' ? session.title : '',
      userSelectedFolders: sanitizeSelectedFolders(session?.userSelectedFolders)
    };
  } catch (error) {
    // Missing files confirm removal; other failures cannot invalidate a saved
    // title, including after restart when no parsed entry is cached yet.
    if (error?.code !== 'ENOENT') return unavailable();
    return undefined;
  }
}

// Windows MSIX builds keep this store outside the app roots, under
// `%LOCALAPPDATA%\Claude-Data\claude_<publisher id>\` (seen on 4.4212.0.0).
// The caller passes the host's LocalAppData, or none for a scoped home.
function sessionRoots(homeDir, localAppData, onReadError) {
  const msixData = path.join(localAppData || path.join(homeDir, 'AppData', 'Local'), 'Claude-Data');
  let publishers;
  try { publishers = childDirs(msixData); } catch (_) { onReadError(); }
  const msixRoots = publishers
    ? publishers.filter(dir => path.basename(dir).startsWith('claude_'))
    : new Set([...rootCache.keys()].map(root => path.dirname(root)).filter(dir => path.dirname(dir) === msixData));
  const appRoots = CLAUDE_DESKTOP_APP_ROOTS.map(root => path.join(homeDir, root));
  return [...appRoots.flatMap(root => [root, `${root}-3p`]), ...msixRoots];
}

function readDesktopSessionMetadata(homeDir, sessionIds, localAppData, transcripts) {
  const metadata = new Map();
  const removedCode = new Set();
  const removedCowork = new Set();
  let complete = true;
  let hasStore = false;
  const onReadError = () => { complete = false; };
  const roots = sessionRoots(homeDir, localAppData, onReadError);
  const readStore = (root, ids, cowork) => {
    const cached = rootCache.get(root);
    const previous = cached?.entries || new Map();
    const removed = cached?.removed || new Set();
    let entries = previous;
    try {
      const accounts = childDirs(root);
      if (accounts) {
        hasStore = true;
        const next = new Map();
        for (const orgDir of accounts.flatMap(account => childDirs(account) || [])) {
          for (const file of sessionFiles(orgDir)) {
            const entry = readEntry(file, previous.get(file), onReadError);
            if (entry) next.set(file, entry);
          }
        }
        // Keep confirmed removals across unrelated reads until the ID returns.
        for (const [file, entry] of previous) {
          if (next.get(file)?.cliSessionId !== entry.cliSessionId) removed.add(entry.cliSessionId);
        }
        for (const entry of next.values()) removed.delete(entry.cliSessionId);
        entries = next;
        if (next.size || removed.size) rootCache.set(root, { entries, removed });
        else rootCache.delete(root);
      } else if (previous.size) {
        onReadError();
      }
    } catch (_) {
      // An incomplete directory walk keeps this root's last successful scan.
      onReadError();
    }
    const removals = cowork ? removedCowork : removedCode;
    for (const id of ids) if (removed.has(id)) removals.add(id);
    for (const entry of entries.values()) {
      const id = entry.cliSessionId;
      if (!ids.has(id)) continue;
      const match = metadata.get(id) || { cowork: false };
      const title = entry.title.trim();
      if (cowork) {
        match.cowork = true;
        match.outputCwd = entry.outputCwd;
        match.userSelectedFolders = entry.userSelectedFolders;
        if (title) match.coworkTitle = title;
      }
      // An empty Code title is a clear. A project-only Cowork match leaves the title absent.
      if (!cowork || title) match.title = title;
      metadata.set(id, match);
    }
  };
  // Cowork can override a native title and supply a project. Code only fills gaps.
  for (const dir of roots) readStore(path.join(dir, 'local-agent-mode-sessions'), sessionIds, true);
  const missing = new Set([...sessionIds].filter(id => !transcripts?.get(id)?.title && !metadata.get(id)?.title));
  if (missing.size) {
    for (const dir of roots) readStore(path.join(dir, 'claude-code-sessions'), missing, false);
  } else if (complete && !hasStore) {
    // A Code-only installation still confirms a missing Cowork store after
    // restart. Check directory presence without opening the Code catalog.
    hasStore = roots.some(dir => {
      try { return fs.statSync(path.join(dir, 'claude-code-sessions'), { throwIfNoEntry: false })?.isDirectory(); }
      catch (_) { return false; }
    });
  }
  // No accessible store is not evidence that a previously saved title is gone.
  // A successfully listed root can still confirm removal of a known file even
  // when an unrelated file is unreadable. Never revive those removed entries.
  const unavailable = !complete || !hasStore;
  const unavailableSessionIds = unavailable
    ? new Set([...sessionIds].filter(id => !removedCode.has(id) && !removedCowork.has(id))) : new Set();
  return {
    metadata, unavailableSessionIds,
    coworkUnavailable: id => unavailable && !removedCowork.has(id),
    codeUnavailable: id => unavailable && !removedCode.has(id)
  };
}

function readDesktopSessionTitles(homeDir, sessionIds, localAppData) {
  const { metadata, unavailableSessionIds } = readDesktopSessionMetadata(homeDir, sessionIds, localAppData);
  const titles = new Map();
  for (const [id, entry] of metadata) titles.set(id, entry.title ?? '');
  return { titles, unavailableSessionIds };
}

module.exports = { readDesktopSessionMetadata, readDesktopSessionTitles };
