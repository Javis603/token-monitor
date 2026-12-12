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
  const hasMiss = index => [...sessionIds].some(id => !index.has(id));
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
    // An unreadable replacement may acquire a different ID on repair.
    const unknown = previous.byId.get('');
    if (unknown) {
      const miss = hasMiss(previous.byId);
      for (const file of unknown) {
        const cached = entries.get(file);
        if (!cached?.cliSessionId || (miss && unrequested(cached))) refresh(file, cached);
      }
    }
    for (const id of sessionIds) {
      for (const file of previous.byId.get(id) || []) refresh(file, entries.get(file));
    }
  }

  // On a miss, check for same-name replacements once per changed directory.
  // Other directories keep their listings and need no extra file stats.
  byId ||= indexFiles(entries, removedSessionIds);
  for (const dir of directories.values()) {
    if (!dir.recheck || !hasMiss(byId)) continue;
    for (const file of dir.files) {
      const cached = previous.entries.get(file);
      if (unrequested(cached) && !cached.retry) refresh(file, cached);
    }
    dir.recheck = false;
    byId ||= indexFiles(entries, removedSessionIds);
  }
  return { directories, entries, byId, removedSessionIds };
}

function readDesktopSessionMetadata(homeDir, sessionIds, localAppData) {
  const metadata = new Map();
  const removedSessionIds = new Set();
  let complete = true;
  let hasStore = false;
  const onReadError = () => { complete = false; };
  for (const root of sessionRoots(homeDir, localAppData, onReadError)) {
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
