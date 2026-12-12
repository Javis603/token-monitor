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
// Filenames do not encode cliSessionId. Index each store once and recheck
// requested files even when in-place writes leave directory timestamps alone.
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
    if (!cliSessionId && previous?.cliSessionId) return unavailable();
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

function indexFiles(entries, removedSessionIds) {
  const byId = new Map();
  const add = (id, file) => {
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(file);
  };
  for (const [file, entry] of entries) {
    const id = entry?.cliSessionId || '';
    if (removedSessionIds.size) removedSessionIds.delete(id);
    add(id, file);
    // Keep the last usable ID visible while a replacement is unreadable.
    if (id && entry.retry) add('', file);
  }
  return byId;
}

function refreshStore(accounts, previous, sessionIds, onReadError) {
  const removedSessionIds = previous?.removedSessionIds || new Set();
  const directories = new Map();
  let changed = false;
  for (const account of accounts) {
    for (const dir of childDirs(account) || []) {
      const stat = fs.statSync(dir, { bigint: true });
      // Windows can give consecutive directory mutations the same timestamp.
      const recent = process.platform === 'win32' && Date.now() - Number(stat.mtimeMs) < 20;
      const stamp = recent ? Symbol() : `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
      const old = previous?.directories.get(dir);
      if (old?.stamp === stamp) directories.set(dir, old);
      else {
        changed = true;
        directories.set(dir, { stamp, files: sessionFiles(dir), recheck: !!old });
      }
    }
  }

  const rebuild = changed || directories.size !== previous?.directories.size;
  const entries = rebuild ? new Map() : previous.entries;
  let byId = rebuild ? null : previous.byId;
  const refresh = (file, cached) => {
    const entry = readEntry(file, cached, onReadError);
    entries.set(file, entry);
    if (cached?.cliSessionId && cached.cliSessionId !== entry?.cliSessionId) removedSessionIds.add(cached.cliSessionId);
    if (entry?.cliSessionId !== cached?.cliSessionId || entry?.retry !== cached?.retry) byId = null;
  };
  const unrequested = entry => entry?.cliSessionId && !sessionIds.has(entry.cliSessionId);
  if (rebuild) {
    for (const { files } of directories.values()) {
      for (const file of files) {
        const cached = previous?.entries.get(file);
        if (unrequested(cached) && !cached.retry) entries.set(file, cached);
        else refresh(file, cached);
      }
    }
    for (const [file, entry] of previous?.entries || []) {
      if (entry?.cliSessionId && !entries.has(file)) removedSessionIds.add(entry.cliSessionId);
    }
  } else {
    // Retry incomplete files once, even when the requested ID is known.
    for (const file of previous.byId.get('') || []) {
      const cached = entries.get(file);
      if (!sessionIds.has(cached?.cliSessionId)) refresh(file, cached);
    }
    for (const id of sessionIds) {
      for (const file of previous.byId.get(id) || []) refresh(file, entries.get(file));
    }
  }

  // Resolve all same-name replacements before choosing among duplicate IDs.
  byId ||= indexFiles(entries, removedSessionIds);
  const recheck = [...directories.values()].filter(dir => dir.recheck);
  const requested = [...sessionIds];
  const missing = requested.some(id => !byId.has(id));
  let probe = rebuild ? entries.keys() : previous.probe;
  // A newly added file can answer its first lookup directly. An existing
  // match can be superseded by a later file replaced under the same name.
  const matchedExisting = id => byId.get(id)?.some(file => previous.entries.has(file));
  if (recheck.length && (missing || requested.some(matchedExisting))) {
    for (const changedDir of recheck) {
      for (const file of changedDir.files) {
        const cached = previous.entries.get(file);
        if (unrequested(cached) && !cached.retry) refresh(file, cached);
      }
      changedDir.recheck = false;
    }
  } else if (missing && !rebuild && entries.size) {
    // In-place ID changes leave no directory signal. Advance one file per
    // miss, regardless of how many CLI sessions have no Desktop record.
    let file = probe.next().value;
    if (!file) {
      probe = entries.keys();
      file = probe.next().value;
    }
    const cached = entries.get(file);
    if (unrequested(cached) && !cached.retry) refresh(file, cached);
  }
  byId ||= indexFiles(entries, removedSessionIds);
  return { directories, entries, byId, removedSessionIds, probe };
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
    let store = rootCache.get(root);
    try {
      const accounts = childDirs(root);
      if (accounts) {
        hasStore = true;
        store = refreshStore(accounts, store, ids, onReadError);
        rootCache.set(root, store);
      } else if (store?.entries.size) {
        onReadError();
      }
    } catch (_) {
      // An incomplete directory walk keeps this root's last successful scan.
      onReadError();
    }
    if (!store) return;
    if (store.byId.has('')) onReadError();
    const removed = cowork ? removedCowork : removedCode;
    for (const id of ids) {
      if (store.removedSessionIds.has(id)) removed.add(id);
      for (const file of store.byId.get(id) || []) {
        const entry = store.entries.get(file);
        const match = metadata.get(id) || { title: '', cowork: false };
        const title = entry.title.trim();
        if (cowork) {
          match.cowork = true;
          match.outputCwd = entry.outputCwd;
          match.userSelectedFolders = entry.userSelectedFolders;
          if (title) match.coworkTitle = title;
        }
        if (!cowork || title) match.title = title;
        metadata.set(id, match);
      }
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
  for (const [id, entry] of metadata) titles.set(id, entry.title);
  return { titles, unavailableSessionIds };
}

module.exports = { readDesktopSessionMetadata, readDesktopSessionTitles };
