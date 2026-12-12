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
const DESKTOP_SESSION_STORE_NAMES = ['claude-code-sessions', 'local-agent-mode-sessions'];
const MAX_METADATA_FILE_BYTES = 2 * 1024 * 1024;

function sanitizeSelectedFolders(value) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const folders = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!path.posix.isAbsolute(trimmed) && !/^(?:[a-z]:[\\/]|\\\\)/i.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    folders.push(trimmed);
  }
  // Only an explicit empty list confirms removal. Invalid data is a read miss.
  return value.length && !folders.length ? undefined : folders;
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

function readEntry(file, previous, pending, onReadError) {
  // Preserve the old identity for display, but retry on a miss until the
  // replacement is readable or its removal is confirmed.
  const unavailable = () => {
    if (previous?.cliSessionId) pending.add(file);
    onReadError();
    return previous;
  };
  try {
    const stat = fs.statSync(file);
    if (previous && previous.ino === stat.ino && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
      pending.delete(file);
      return previous;
    }
    if (stat.size > MAX_METADATA_FILE_BYTES) return unavailable();
    const session = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cliSessionId = typeof session?.cliSessionId === 'string' ? session.cliSessionId.trim() : '';
    if (!cliSessionId && previous?.cliSessionId) return unavailable();
    pending.delete(file);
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
    pending.delete(file);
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
    ? publishers
      .filter(dir => path.basename(dir).startsWith('claude_'))
      .flatMap(dir => DESKTOP_SESSION_STORE_NAMES.map(store => path.join(dir, store)))
    : [...rootCache.keys()].filter(root => path.dirname(path.dirname(root)) === msixData);
  const appRoots = CLAUDE_DESKTOP_APP_ROOTS.flatMap((appRoot) => [appRoot, `${appRoot}-3p`]);
  return [
    ...appRoots.flatMap((appRoot) => DESKTOP_SESSION_STORE_NAMES.map((store) => path.join(homeDir, ...appRoot.split('/'), store))),
    ...msixRoots
  ];
}

function indexFiles(entries) {
  const byId = new Map();
  for (const [file, entry] of entries) {
    const id = entry?.cliSessionId || '';
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(file);
  }
  return byId;
}

function refreshStore(accounts, previous, sessionIds, onReadError) {
  const removedSessionIds = previous?.removedSessionIds || new Set();
  const directories = new Map();
  for (const account of accounts) {
    for (const dir of childDirs(account) || []) {
      const stat = fs.statSync(dir, { bigint: true });
      // Windows can give consecutive directory mutations the same timestamp.
      // Recheck a listing made within one clock tick before trusting its stamp.
      const recent = process.platform === 'win32' && Date.now() - Number(stat.mtimeMs) < 20;
      directories.set(dir, recent ? Symbol() : `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`);
    }
  }
  const unchanged = previous && directories.size === previous.directories.size
    && [...directories].every(([dir, stamp]) => previous.directories.get(dir) === stamp);
  if (!unchanged) {
    const entries = new Map();
    const pending = new Set();
    for (const dir of directories.keys()) {
      const changed = previous?.directories.get(dir) !== directories.get(dir);
      for (const file of sessionFiles(dir)) {
        const cached = previous?.entries.get(file);
        if (cached?.cliSessionId && !sessionIds.has(cached.cliSessionId)) {
          entries.set(file, cached);
          if (changed || previous.pending.has(file)) pending.add(file);
        } else {
          entries.set(file, readEntry(file, cached, pending, onReadError));
        }
      }
    }
    if (previous) {
      for (const [file, entry] of previous.entries) {
        if (entry?.cliSessionId && entries.get(file)?.cliSessionId !== entry.cliSessionId) {
          removedSessionIds.add(entry.cliSessionId);
        }
      }
    }
    previous = { directories, entries, byId: indexFiles(entries), pending, removedSessionIds };
  }

  // A torn write or an initially absent cliSessionId can recover without
  // creating a new directory entry. Retry those files alongside known hits.
  let relinked = false;
  const refresh = file => {
    const cached = previous.entries.get(file);
    const entry = readEntry(file, cached, previous.pending, onReadError);
    previous.entries.set(file, entry);
    if (entry?.cliSessionId !== cached?.cliSessionId) {
      if (cached?.cliSessionId) removedSessionIds.add(cached.cliSessionId);
      relinked = true;
    }
  };
  if (unchanged) {
    for (const file of previous.byId.get('') || []) refresh(file);
    for (const id of sessionIds) {
      for (const file of previous.byId.get(id) || []) refresh(file);
    }
  }
  // A new file and an atomic replacement can land together. On the first
  // unresolved lookup check the skipped identities once, even on a later tick.
  if (previous.pending.size && [...sessionIds].some(id => !previous.byId.has(id))) {
    for (const file of previous.pending) {
      if (!sessionIds.has(previous.entries.get(file)?.cliSessionId)) refresh(file);
    }
  }
  if (relinked) previous.byId = indexFiles(previous.entries);
  if (!unchanged || relinked) {
    for (const id of removedSessionIds) {
      if (previous.byId.has(id)) removedSessionIds.delete(id);
    }
  }
  return previous;
}

function readDesktopSessionMetadata(homeDir, sessionIds, localAppData) {
  const metadata = new Map();
  const removedSessionIds = new Set();
  let complete = true;
  let hasStore = false;
  const onReadError = () => { complete = false; };
  const roots = sessionRoots(homeDir, localAppData, onReadError);
  for (const root of roots) {
    let store = rootCache.get(root);
    try {
      const accounts = childDirs(root);
      if (accounts) {
        hasStore = true;
        store = refreshStore(accounts, store, sessionIds, onReadError);
        rootCache.set(root, store);
      } else if (store?.entries.size) {
        onReadError();
      }
    } catch (_) {
      // An incomplete directory walk keeps this root's last successful scan.
      onReadError();
    }
    if (!store) continue;
    if (store.byId.has('')) onReadError();
    const cowork = path.basename(root) === 'local-agent-mode-sessions';
    for (const id of sessionIds) {
      if (store.removedSessionIds.has(id)) removedSessionIds.add(id);
      for (const file of store.byId.get(id) || []) {
        const entry = store.entries.get(file);
        const existing = metadata.get(id);
        if (existing?.cowork && !cowork) break;
        const title = entry.title || existing?.title || '';
        const userSelectedFolders = cowork ? entry.userSelectedFolders : undefined;
        metadata.set(id, { title, userSelectedFolders, cowork, outputCwd: cowork ? entry.outputCwd : '' });
      }
    }
  }
  // A partial read in any Desktop store keeps misses ambiguous. Preserve
  // confirmed deletions across unrelated lookups until all stores are readable.
  if (complete) for (const root of roots) rootCache.get(root)?.removedSessionIds.clear();
  // No accessible store is not evidence that a previously saved title is gone.
  // A successfully listed root can still confirm removal of a known file even
  // when an unrelated file is unreadable. Never revive those removed entries.
  const unavailableSessionIds = complete && hasStore ? new Set()
    : new Set([...sessionIds].filter(id => !removedSessionIds.has(id)));
  return { metadata, unavailableSessionIds };
}

function readDesktopSessionTitles(homeDir, sessionIds, localAppData) {
  const { metadata, unavailableSessionIds } = readDesktopSessionMetadata(homeDir, sessionIds, localAppData);
  const titles = new Map();
  for (const [id, entry] of metadata) titles.set(id, entry.title);
  return { titles, unavailableSessionIds };
}

module.exports = { readDesktopSessionMetadata, readDesktopSessionTitles };
