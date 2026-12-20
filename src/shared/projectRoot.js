'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, sharedDataDir, writeJsonAtomic } = require('./config');

// A linked git worktree is its own directory but not its own project: every
// worktree of a repository shares one common git dir, and that is the
// repository's identity. Resolving to it keeps a session run in
// `~/.t3/worktrees/app/fix-login` in the same project as one run in `app`.
//
// A worktree's `.git` is a file (`gitdir: <repo>/.git/worktrees/<name>`) and
// that directory's `commondir` file points back at the shared git dir. A
// submodule's `.git` file has no `commondir`, so it stays its own project.
//
// Worktrees are routinely deleted once their branch lands, and with them the
// files that prove the relationship. Every resolved mapping is therefore kept
// in a small file beside the other shared state, so history recorded from a
// worktree that is gone still groups with its repository.
const MAX_REMEMBERED = 2000;
const AUTOFS_MISSING_TTL_MS = 60_000;
const AUTOFS_CACHE_MAX = 512;

function linkedWorktreeRoot(dir, stat) {
  let gitFile;
  try {
    gitFile = path.join(dir, '.git');
    if (!stat(gitFile).isFile()) return { known: true, root: dir };
  } catch (_) { return { known: false }; }
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(gitFile, 'utf8'));
    if (!pointer) return { known: true, root: dir };
    const gitDir = path.resolve(dir, pointer[1]);
    const common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    return { known: true, root: path.basename(common) === '.git' ? path.dirname(common) : common };
  } catch (_) {
    // No readable commondir: a submodule, or a worktree whose git dir was pruned.
    return { known: false };
  }
}

function createProjectRootResolver({
  cacheFile = () => path.join(sharedDataDir(), 'project-roots.json'),
  platform = process.platform,
  now = Date.now,
  lstatSync = null
} = {}) {
  let remembered = null;
  let unsaved = false;
  const missingAutofsRoots = new Map();
  const stat = (target) => (lstatSync || fs.lstatSync)(target);

  // On macOS, /home and /net are autofs mount points (auto_home / -hosts).
  // Probing foreign Linux/SSH paths such as /home/<user>/.../.git via lstatSync
  // triggers a 7-15ms automountd IPC timeout per call. Probe the top-level
  // mount entry (/home/<segment>) once and cache misses briefly so missing
  // remote paths do not stall multi-window scans while real mounts keep working.
  function isMissingMacAutofsRoot(dir) {
    if (platform !== 'darwin') return false;
    const match = /^(\/(?:home|net)\/[^/]+)(?:\/|$)/.exec(dir);
    if (!match) return false;
    const root = match[1];
    const currentTime = now();
    const cachedUntil = missingAutofsRoots.get(root);
    if (cachedUntil !== undefined && currentTime < cachedUntil) {
      // Refresh recency on a hit so a hot missing mount does not evict newer roots.
      missingAutofsRoots.delete(root);
      missingAutofsRoots.set(root, cachedUntil);
      return true;
    }
    try {
      stat(root);
      missingAutofsRoots.delete(root);
      return false;
    } catch (_) {
      missingAutofsRoots.delete(root);
      missingAutofsRoots.set(root, currentTime + AUTOFS_MISSING_TTL_MS);
      while (missingAutofsRoots.size > AUTOFS_CACHE_MAX) {
        missingAutofsRoots.delete(missingAutofsRoots.keys().next().value);
      }
      return true;
    }
  }

  function loadRemembered() {
    if (remembered) return remembered;
    const saved = readJson(cacheFile(), null);
    remembered = new Map(saved && typeof saved === 'object' ? Object.entries(saved).filter(([, root]) => typeof root === 'string') : []);
    return remembered;
  }

  function remember(key, root) {
    const map = loadRemembered();
    if (map.get(key) === root && !unsaved) return;
    // Another process may have recorded worktrees since this one loaded.
    const onDisk = readJson(cacheFile(), null);
    for (const [saved, value] of Object.entries(onDisk && typeof onDisk === 'object' ? onDisk : {})) {
      if (typeof value === 'string' && !map.has(saved)) map.set(saved, value);
    }
    map.delete(key);
    map.set(key, root);
    while (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value);
    try {
      writeJsonAtomic(cacheFile(), Object.fromEntries(map), 0);
      unsaved = false;
    } catch (_) {
      // Usage is unaffected; the next resolve of any worktree retries the write.
      unsaved = true;
    }
  }

  // `key` names the directory in the remembered mappings. It defaults to the
  // path itself; a caller whose filesystem ignores case passes a folded one.
  return function resolveProjectRoot(dir, key = dir) {
    if (!dir) return dir;
    const live = isMissingMacAutofsRoot(dir) ? { known: false } : linkedWorktreeRoot(dir, stat);
    if (!live.known) return loadRemembered().get(key) || dir;
    if (live.root !== dir) remember(key, live.root);
    return live.root;
  };
}

module.exports = { createProjectRootResolver, resolveProjectRoot: createProjectRootResolver() };
