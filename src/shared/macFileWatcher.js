// @ts-check
'use strict';

// Native macOS watcher behind openWatch(), with the part of chokidar's surface
// that openWatch() and its owners use. It relies only on public fs.watch().
//
// macOS needs two sources. A recursive directory watch reports files that are
// created, replaced or removed, but it reports a write only once the writer
// closes the file, and agents hold their SQLite WALs open for hours. A watch on
// the file itself reports that write immediately.
//
// Directories must not be watched one by one: every directory watch in a
// process joins one FSEvents stream, and FSEvents rejects a stream with more
// than 4096 paths. One recursive watch per root covers any number of them.
// FSEvents does not follow symbolic links, so a linked directory gets its own.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// A stream refused by FSEvents arrives as EMFILE although descriptors remain.
const FSEVENTS_LIMIT_CODE = 'FSEVENTS_LIMIT';
// Replacing a file by rename can expose a moment in which it does not exist.
const UNLINK_GRACE_MS = 100;
// Nothing announces a root missing at discovery or a watched link's new target
// that does not exist yet. Watching the parent instead could mean receiving
// every event in the home directory.
const MISSING_RETRY_MS = 1000;
// The in-process fallback shares this thread with the UI, so discovery and
// teardown of a large tree yield between slices.
const SLICE_MS = 12;
const GONE_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const UNREADABLE_CODES = new Set(['EACCES', 'EPERM']);

/**
 * `stats` describes a link's target and `link` the path itself.
 * @typedef {{ kind: 'dir', stats: fs.Stats, link: fs.Stats, children: Set<string> }} DirEntry
 * @typedef {{ kind: 'file', stats: fs.Stats, link: fs.Stats, watcher: fs.FSWatcher | null }} FileEntry
 * @typedef {{ path: string, target: string | null, real: string, watcher: fs.FSWatcher | null }} Tree
 * @typedef {{ event: 'add' | 'change', lastChange: number, timer: NodeJS.Timeout }} PendingWrite
 * @typedef {{
 *   persistent?: boolean,
 *   ignored?: (file: string, stats?: fs.Stats) => boolean,
 *   awaitWriteFinish?: false | { stabilityThreshold?: number }
 * }} WatchOptions
 */

/** @param {fs.Stats} a @param {fs.Stats} b */
const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev;
/** @param {fs.Stats} a @param {fs.Stats} b */
const sameContent = (a, b) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
/** @param {string} root @param {string} file */
const inside = (root, file) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
/** Where a link points, or null for anything else. @param {string} file */
function linkTarget(file) {
  try { return fs.readlinkSync(file); } catch (_) { return null; }
}
/** @param {unknown} error */
const errorCode = (error) => String(/** @type {NodeJS.ErrnoException} */ (error)?.code || '');

class MacFileWatcher extends EventEmitter {
  /** @param {string | string[]} paths @param {WatchOptions} [options] */
  constructor(paths, options = {}) {
    super();
    this.options = options;
    this.settleMs = options.awaitWriteFinish ? options.awaitWriteFinish.stabilityThreshold ?? 2000 : 0;
    // Shorter roots first, so a nested root can share its parent's stream.
    this.roots = new Set([paths].flat().map((root) => path.resolve(root)).sort((a, b) => a.length - b.length));
    /** @type {Map<string, DirEntry | FileEntry>} */
    this.entries = new Map();
    /** @type {Map<string, Tree>} */
    this.trees = new Map();
    /** @type {Map<string, PendingWrite>} */
    this.pendingWrites = new Map();
    /** @type {Map<string, NodeJS.Timeout>} */
    this.pendingUnlinks = new Map();
    /** @type {Map<string, NodeJS.Timeout>} */
    this.missing = new Map();
    this.fileWatches = 0;
    /** @type {Set<string>} */
    this.reportedCodes = new Set();
    this.isReady = false;
    /** @type {Promise<void> | null} */
    this.closing = null;
    // Every path to examine goes through one queue, so discovery and events
    // cannot interleave and a burst for one path collapses into one stat.
    /** @type {Set<string>} */
    this.queue = new Set(this.roots);
    /** @type {NodeJS.Immediate | null} */
    this.drainTimer = null;
    this.scheduleDrain();
  }

  scheduleDrain() {
    if (!this.drainTimer && !this.closing) this.drainTimer = setImmediate(() => this.drain());
  }

  /** @param {string} file */
  enqueue(file) {
    this.queue.add(file);
    this.scheduleDrain();
  }

  drain() {
    this.drainTimer = null;
    const deadline = performance.now() + SLICE_MS;
    for (const file of this.queue) {
      if (this.closing) return;
      this.queue.delete(file);
      this.examine(file);
      if (performance.now() >= deadline) break;
    }
    // A listener may have closed the watcher.
    if (this.closing) return;
    if (this.queue.size) this.scheduleDrain();
    else if (!this.isReady) {
      this.isReady = true;
      this.emit('ready');
    }
  }

  /** Bring one path's entry in line with the filesystem. @param {string} file */
  examine(file) {
    let entry = this.entries.get(file);
    const awaited = this.missing.get(file);
    clearTimeout(awaited);
    this.missing.delete(file);
    if (!entry && this.options.ignored?.(file)) return;
    let link;
    let stats;
    try {
      link = fs.lstatSync(file);
      stats = link.isSymbolicLink() ? fs.statSync(file) : link;
    } catch (error) {
      if (!GONE_CODES.has(errorCode(error))) return;
      this.remove(file);
      this.unwatchTreesBelow(file);
      // FSEvents watches a path, so the stream reports the return of a removed
      // root or link target, unless the link has gone or points elsewhere.
      const tree = this.trees.get(file);
      const moved = tree && tree.target !== linkTarget(file);
      if (moved) this.unwatchTree(file);
      if ((this.roots.has(file) && !this.trees.has(file)) || (link && (moved || awaited))) this.retry(file);
      return;
    }
    const kind = stats.isDirectory() ? 'dir' : stats.isFile() ? 'file' : null;
    // A replacement can be a link that the policy would not have followed.
    if (entry && (entry.kind !== kind || (!sameFile(entry.link, link) && this.options.ignored?.(file, link)))) {
      this.remove(file, true);
      this.unwatchTree(file);
      this.unwatchTreesBelow(file);
      entry = undefined;
    }
    if (!kind || (!entry && this.options.ignored?.(file, link))) return;
    const linkedDirectory = kind === 'dir' && (link.isSymbolicLink() || this.roots.has(file));
    if (!linkedDirectory) this.unwatchTree(file);
    else if (!this.watchTree(file)) {
      if (this.roots.has(file)) this.retry(file);
      return;
    }
    if (kind === 'dir') {
      // A link with a new target was removed above, so read its entry again.
      this.updateDirectory(file, /** @type {DirEntry | undefined} */ (this.entries.get(file)), stats, link);
    } else this.updateFile(file, /** @type {FileEntry | undefined} */ (entry), stats, link);
  }

  /** @param {string} file */
  retry(file) {
    this.missing.set(file, setTimeout(() => this.enqueue(file), MISSING_RETRY_MS));
  }

  /** @param {string} dir @param {DirEntry | undefined} entry @param {fs.Stats} stats @param {fs.Stats} link */
  updateDirectory(dir, entry, stats, link) {
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    const replaced = Boolean(entry) && !sameFile(/** @type {DirEntry} */ (entry).stats, stats);
    const current = entry || { kind: /** @type {const} */ ('dir'), stats, link, children: new Set() };
    current.stats = stats;
    current.link = link;
    this.track(dir, current);
    if (!entry && this.isReady) this.publish('addDir', dir, stats);
    const present = new Set(names);
    for (const name of names) if (replaced || !current.children.has(name)) this.enqueue(path.join(dir, name));
    for (const name of current.children) if (!present.has(name)) this.enqueue(path.join(dir, name));
  }

  /** @param {string} file @param {FileEntry | undefined} entry @param {fs.Stats} stats @param {fs.Stats} link */
  updateFile(file, entry, stats, link) {
    const current = entry || { kind: /** @type {const} */ ('file'), stats, link, watcher: null };
    // No watcher means the file was missing a moment ago.
    const replaced = !current.watcher || !sameFile(current.stats, stats);
    if (replaced) {
      this.watchFile(file, current);
      // A write between the first stat and the watch would otherwise go unseen.
      let attached;
      try { attached = fs.statSync(file); } catch (_) {
        if (entry) this.remove(file);
        else this.unwatchFile(current);
        return;
      }
      // Replaced around the attach, so the watch may hold the previous file.
      if (!sameFile(stats, attached)) {
        this.unwatchFile(current);
        this.enqueue(file);
      }
      stats = attached;
    }
    const changed = replaced || !sameContent(current.stats, stats);
    current.stats = stats;
    current.link = link;
    this.track(file, current);
    clearTimeout(this.pendingUnlinks.get(file));
    this.pendingUnlinks.delete(file);
    if (!entry) {
      if (this.isReady) this.settle('add', file);
    } else if (changed) this.settle('change', file);
  }

  /** @param {string} file @param {DirEntry | FileEntry} entry */
  track(file, entry) {
    this.entries.set(file, entry);
    const parent = this.entries.get(path.dirname(file));
    if (parent?.kind === 'dir') parent.children.add(path.basename(file));
  }

  /** @param {string} file */
  untrack(file) {
    this.entries.delete(file);
    const parent = this.entries.get(path.dirname(file));
    if (parent?.kind === 'dir') parent.children.delete(path.basename(file));
  }

  /** @param {string} file @param {boolean} [confirmed] the path now holds something else */
  remove(file, confirmed = false) {
    const entry = this.entries.get(file);
    if (!entry) return;
    if (entry.kind === 'dir') {
      for (const name of entry.children) this.remove(path.join(file, name), confirmed);
      this.untrack(file);
      this.publish('unlinkDir', file);
      return;
    }
    this.unwatchFile(entry);
    const write = this.pendingWrites.get(file);
    if (write) clearTimeout(write.timer);
    this.pendingWrites.delete(file);
    clearTimeout(this.pendingUnlinks.get(file));
    this.pendingUnlinks.delete(file);
    // A file gone before its add was published never existed for the owner.
    if (write?.event === 'add') return this.untrack(file);
    const publishUnlink = () => {
      this.pendingUnlinks.delete(file);
      this.untrack(file);
      this.publish('unlink', file);
    };
    if (confirmed) return publishUnlink();
    this.pendingUnlinks.set(file, setTimeout(() => {
      if (fs.existsSync(file)) this.enqueue(file);
      else publishUnlink();
    }, UNLINK_GRACE_MS));
  }

  /** Hold an event until the file has been quiet for the stability threshold. @param {'add' | 'change'} event @param {string} file */
  settle(event, file) {
    if (!this.settleMs) return this.publish(event, file, this.entries.get(file)?.stats);
    const pending = this.pendingWrites.get(file);
    if (pending) {
      pending.lastChange = performance.now();
      return;
    }
    const check = () => {
      const quietMs = performance.now() - write.lastChange;
      if (quietMs < this.settleMs) {
        write.timer = setTimeout(check, this.settleMs - quietMs);
        return;
      }
      const entry = this.entries.get(file);
      let stats;
      try { stats = fs.statSync(file); } catch (_) { return this.remove(file); }
      this.pendingWrites.delete(file);
      // Writes during the wait only moved lastChange. Record their result, so
      // the directory stream's later report of them is not a second change.
      if (entry && sameFile(entry.stats, stats)) entry.stats = stats;
      else this.enqueue(file);
      this.publish(write.event, file, stats);
    };
    /** @type {PendingWrite} */
    const write = { event, lastChange: performance.now(), timer: setTimeout(check, this.settleMs) };
    this.pendingWrites.set(file, write);
  }

  /** @param {string} file @param {FileEntry} entry */
  watchFile(file, entry) {
    this.unwatchFile(entry);
    try {
      const watcher = fs.watch(file, { persistent: this.options.persistent !== false }, () => {
        if (entry.watcher !== watcher) return;
        const pending = this.pendingWrites.get(file);
        // While an event is already waiting, its final stat covers this write.
        // A replacement is reported by the directory stream.
        if (pending) pending.lastChange = performance.now();
        else this.enqueue(file);
      });
      watcher.on('error', (error) => this.report(error));
      entry.watcher = watcher;
      this.fileWatches += 1;
    } catch (error) { this.report(error); }
  }

  /** @param {FileEntry} entry */
  unwatchFile(entry) {
    if (!entry.watcher) return;
    entry.watcher.close();
    entry.watcher = null;
    this.fileWatches -= 1;
  }

  /** The recursive watch whose directory contains this path. @param {string} file */
  treeOf(file) {
    for (let dir = file; ; dir = path.dirname(dir)) {
      const tree = this.trees.get(dir);
      if (tree || dir === path.dirname(dir)) return tree;
    }
  }

  /** Cover a root or linked directory. False when following it would loop. @param {string} dir */
  watchTree(dir) {
    let real;
    try { real = fs.realpathSync.native(dir); } catch (_) { return false; }
    const target = linkTarget(dir);
    const existing = this.trees.get(dir);
    if (existing?.real === real) {
      existing.target = target;
      return true;
    }
    if (existing) {
      this.remove(dir, true);
      this.unwatchTree(dir);
      this.unwatchTreesBelow(dir);
    }
    for (let parent = path.dirname(dir), tree = this.treeOf(parent); tree;) {
      const parentReal = path.join(tree.real, path.relative(tree.path, parent));
      // A nested root that is not behind a link is already in this stream.
      if (path.join(parentReal, path.relative(parent, dir)) === real) return true;
      if (!this.roots.has(dir) && inside(real, parentReal)) return false;
      parent = path.dirname(tree.path);
      tree = this.treeOf(parent);
    }
    /** @type {Tree} */
    const tree = { path: dir, target, real, watcher: null };
    this.trees.set(dir, tree);
    try {
      tree.watcher = fs.watch(real, { recursive: true, persistent: this.options.persistent !== false },
        (event, name) => this.onTreeEvent(tree, event, name));
      tree.watcher.on('error', (error) => this.report(error, true));
    } catch (error) {
      if (GONE_CODES.has(errorCode(error))) {
        this.trees.delete(dir);
        return false;
      }
      this.report(error);
    }
    return true;
  }

  /** Release the linked directories below a path whose contents are gone. @param {string} file */
  unwatchTreesBelow(file) {
    for (const dir of [...this.trees.keys()]) {
      if (dir !== file && inside(file, dir) && !this.roots.has(dir)) this.unwatchTree(dir);
    }
  }

  /** @param {string} dir */
  unwatchTree(dir) {
    this.trees.get(dir)?.watcher?.close();
    this.trees.delete(dir);
  }

  /** @param {Tree} tree @param {string} event @param {string | null} name */
  onTreeEvent(tree, event, name) {
    if (this.closing || this.trees.get(tree.path) !== tree) return;
    // The directory itself is reported under its own basename.
    if (!name || name === path.basename(tree.real)) this.enqueue(tree.path);
    if (!name) return;
    let file = path.join(tree.path, name);
    if (event === 'rename') {
      for (const root of this.roots) if (root !== file && inside(file, root)) this.enqueue(root);
    }
    // Moving a directory in is one event, and a parent may not be tracked yet.
    // Start from the topmost untracked path. A pruned one ends the search.
    while (file !== tree.path && !this.roots.has(file) && !this.entries.has(path.dirname(file))) {
      file = path.dirname(file);
    }
    if (this.entries.has(file) || !this.options.ignored?.(file)) this.enqueue(file);
  }

  /** @param {unknown} cause @param {boolean} [stream] */
  report(cause, stream = false) {
    const code = errorCode(cause);
    if (this.closing || GONE_CODES.has(code) || UNREADABLE_CODES.has(code)) return;
    const refused = stream && code === 'EMFILE';
    const reported = refused ? FSEVENTS_LIMIT_CODE : code;
    // One shared stream or descriptor budget fails every watch at once.
    if (this.reportedCodes.has(reported)) return;
    this.reportedCodes.add(reported);
    const error = refused
      ? new Error(`FSEvents refused the directory watch (${this.trees.size} directory watches)`, { cause })
      : cause;
    this.emit('error', Object.assign(/** @type {Error} */ (error), {
      code: reported, directoryWatches: this.trees.size, fileWatches: this.fileWatches
    }));
  }

  /** @param {string} event @param {string} file @param {fs.Stats} [stats] */
  publish(event, file, stats) {
    this.emit(event, file, stats);
    this.emit('all', event, file, stats);
  }

  /** Tracked names by directory, as chokidar reports them. */
  getWatched() {
    /** @type {Record<string, string[]>} */
    const watched = {};
    for (const [dir, entry] of this.entries) {
      if (entry.kind === 'dir') watched[dir] = [...entry.children].sort();
    }
    return watched;
  }

  /** Stops all events synchronously. Resolves once every watch is released. */
  close() {
    if (this.closing) return this.closing;
    /** @type {() => void} */
    let released = () => {};
    this.closing = new Promise((resolve) => { released = resolve; });
    this.removeAllListeners();
    if (this.drainTimer) clearImmediate(this.drainTimer);
    this.queue.clear();
    for (const { timer } of this.pendingWrites.values()) clearTimeout(timer);
    for (const timer of this.pendingUnlinks.values()) clearTimeout(timer);
    for (const timer of this.missing.values()) clearTimeout(timer);
    this.missing.clear();
    this.pendingWrites.clear();
    this.pendingUnlinks.clear();
    for (const dir of [...this.trees.keys()]) this.unwatchTree(dir);
    const release = () => {
      const deadline = performance.now() + SLICE_MS;
      for (const [file, entry] of this.entries) {
        this.entries.delete(file);
        if (entry.kind === 'file') this.unwatchFile(entry);
        if (performance.now() >= deadline) break;
      }
      if (this.entries.size) setImmediate(release);
      else released();
    };
    release();
    return this.closing;
  }
}

/** @param {string | string[]} paths @param {WatchOptions} [options] */
function watch(paths, options) {
  return new MacFileWatcher(paths, options);
}

module.exports = { FSEVENTS_LIMIT_CODE, watch };
