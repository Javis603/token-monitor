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
const DESKTOP_SESSION_STORE_NAMES = ['claude-code-sessions', 'local-agent-mode-sessions'];
const MAX_METADATA_FILE_BYTES = 2 * 1024 * 1024;

function sanitizeSelectedFolders(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const folders = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    folders.push(trimmed);
  }
  return folders;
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
  try {
    const stat = fs.statSync(file);
    if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) return previous;
    if (stat.size > MAX_METADATA_FILE_BYTES) {
      return { size: stat.size, mtimeMs: stat.mtimeMs, cliSessionId: '', title: '', userSelectedFolders: [] };
    }
    const session = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      cliSessionId: typeof session?.cliSessionId === 'string' ? session.cliSessionId.trim() : '',
      title: typeof session?.title === 'string' ? session.title : '',
      userSelectedFolders: sanitizeSelectedFolders(session?.userSelectedFolders)
    };
  } catch (error) {
    // Missing files confirm removal; other failures cannot invalidate a saved
    // title, including after restart when no parsed entry is cached yet.
    if (error?.code === 'ENOENT') return undefined;
    onReadError();
    return previous;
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

function readDesktopSessionMetadata(homeDir, sessionIds, localAppData) {
  const titles = new Map();
  const metadata = new Map();
  const removedSessionIds = new Set();
  let complete = true;
  let hasStore = false;
  const onReadError = () => { complete = false; };
  for (const root of sessionRoots(homeDir, localAppData, onReadError)) {
    const previous = rootCache.get(root) || new Map();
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
        for (const [file, entry] of previous) {
          if (next.get(file)?.cliSessionId !== entry.cliSessionId) removedSessionIds.add(entry.cliSessionId);
        }
        entries = next;
        if (next.size) rootCache.set(root, next);
        else rootCache.delete(root);
      } else if (previous.size) {
        onReadError();
      }
    } catch (_) {
      // An incomplete directory walk keeps this root's last successful scan.
      onReadError();
    }
    for (const entry of entries.values()) {
      if (!sessionIds.has(entry.cliSessionId)) continue;
      const existing = metadata.get(entry.cliSessionId);
      const title = entry.title || existing?.title || '';
      const userSelectedFolders = entry.userSelectedFolders?.length
        ? entry.userSelectedFolders
        : (existing?.userSelectedFolders || []);
      metadata.set(entry.cliSessionId, { title, userSelectedFolders });
      if (title || !titles.has(entry.cliSessionId)) titles.set(entry.cliSessionId, title);
    }
  }
  // No accessible store is not evidence that a previously saved title is gone.
  // A successfully listed root can still confirm removal of a known file even
  // when an unrelated file is unreadable. Never revive those removed entries.
  const unavailableSessionIds = complete && hasStore ? new Set()
    : new Set([...sessionIds].filter(id => !removedSessionIds.has(id)));
  return { titles, metadata, unavailableSessionIds };
}

function readDesktopSessionTitles(homeDir, sessionIds, localAppData) {
  const { titles, unavailableSessionIds } = readDesktopSessionMetadata(homeDir, sessionIds, localAppData);
  return { titles, unavailableSessionIds };
}

module.exports = { readDesktopSessionMetadata, readDesktopSessionTitles };
