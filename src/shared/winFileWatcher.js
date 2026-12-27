// @ts-check
'use strict';

// One ReadDirectoryChangesW stream per root or linked directory. Windows
// reports flushed writes through open handles. SQLite can also defer flushing
// its WAL until checkpoint, so check existing WALs without holding them open.
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const WINDOWS_WATCH_FAILED = 'WINDOWS_WATCH_FAILED';
const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const RETRY_MS = 1000;
const SLICE_MS = 12;

/**
 * @typedef {{persistent?: boolean, ignored?: (file: string, stats?: fs.BigIntStats) => boolean,
 *   awaitWriteFinish?: false | {stabilityThreshold?: number}}} WatchOptions
 * @typedef {{file: string, stats: fs.BigIntStats, children?: Map<string, string>,
 *   pending?: {event: 'add' | 'change', timer: NodeJS.Timeout}}} Entry
 * @typedef {{watcher: fs.FSWatcher, overflow?: NodeJS.Timeout}} Tree
 * @typedef {{file: string, notified: boolean, rescan: boolean}} Work
 */

/** Compare Windows paths without changing the spelling used for events. @param {string} file */
const keyOf = file => path.win32.normalize(file).toLowerCase();
/** @param {unknown} error */
const codeOf = error => String(/** @type {NodeJS.ErrnoException} */ (error)?.code);
// NTFS file ids exceed 2^53, so as numbers two directories made one after the
// other can look like the same one. Every stat here is therefore a BigInt one.
const EXACT = /** @type {const} */ ({ bigint: true });
/** @param {fs.BigIntStats} a @param {fs.BigIntStats} b */
const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev;

class WinFileWatcher extends EventEmitter {
  /** @param {string | string[]} paths @param {WatchOptions} [options] */
  constructor(paths, options = {}) {
    super();
    this.options = options;
    this.settleMs = options.awaitWriteFinish ? options.awaitWriteFinish.stabilityThreshold ?? 2000 : 0;
    /** @type {Map<string, string>} */
    this.roots = new Map();
    /** @type {Map<string, string>} Directory links can outlive their targets. */
    this.links = new Map();
    /** @type {Map<string, string>} Directories still missing a successful listing. */
    this.unread = new Map();
    /** @type {Set<string>} */
    this.wals = new Set();
    /** @type {Map<string, Entry>} */
    this.entries = new Map();
    /** @type {Map<string, Tree>} */
    this.trees = new Map();
    /** @type {Map<string, Work>} */
    this.queue = new Map();
    /** @type {NodeJS.Immediate | undefined} */
    this.drainTimer = undefined;
    /** @type {Promise<void> | undefined} */
    this.closing = undefined;
    this.ready = false;
    for (const dir of [paths].flat()) {
      const file = path.resolve(dir);
      if (!this.roots.has(keyOf(file))) this.roots.set(keyOf(file), file);
    }
    // A renamed root can leave a live stream on the old directory without
    // any notification. Probe the roots themselves, never their parents.
    this.retry = setInterval(() => {
      if (!this.ready) return;
      for (const file of this.roots.values()) this.enqueue(file);
      for (const file of this.links.values()) this.enqueue(file);
      for (const file of this.unread.values()) this.enqueue(file);
      // synchronous=NORMAL can grow a WAL with no notification at all.
      // No work per database or historical transcript on an idle tree.
      for (const file of this.wals) this.enqueue(file);
    }, RETRY_MS);
    if (options.persistent === false) this.retry.unref();
    for (const file of this.roots.values()) this.enqueue(file);
    this.schedule();
  }

  /** @param {string} file @param {boolean} [notified] @param {boolean} [rescan] */
  enqueue(file, notified = false, rescan = false) {
    if (this.closing) return;
    const key = keyOf(file);
    const work = this.queue.get(key);
    if (work) {
      work.notified ||= notified;
      work.rescan ||= rescan;
    } else this.queue.set(key, { file, notified, rescan });
    this.schedule();
  }

  schedule() {
    if (this.drainTimer || this.closing) return;
    this.drainTimer = setImmediate(() => {
      const deadline = performance.now() + SLICE_MS;
      for (const [key, work] of this.queue) {
        this.queue.delete(key);
        this.examine(key, work);
        if (this.closing) return;
        if (performance.now() >= deadline) break;
      }
      this.drainTimer = undefined;
      if (this.queue.size) this.schedule();
      else if (!this.ready) {
        this.ready = true;
        this.emit('ready');
      }
    });
  }

  /** @param {string} key @param {Work} work */
  examine(key, { file, notified, rescan }) {
    let entry = this.entries.get(key);
    const root = this.roots.has(key);
    const parent = this.entries.get(keyOf(path.dirname(file)));
    if (!root && (!parent?.children || (!entry && this.options.ignored?.(file)))) {
      this.links.delete(key);
      return;
    }
    let link;
    let stats;
    try {
      link = fs.lstatSync(file, { ...EXACT, throwIfNoEntry: false });
      if (!link) return this.remove(key);
      stats = link.isSymbolicLink() ? fs.statSync(file, EXACT) : link;
    } catch (error) {
      // Short-lived sidecars frequently vanish before the first stat. This
      // says nothing about their siblings, even for a rename notification.
      if (GONE.has(codeOf(error))) {
        this.remove(key);
        if (!root && link?.isSymbolicLink()) this.links.set(key, file);
      } else if (root && !entry) this.fail(error);
      return;
    }
    const directory = stats.isDirectory();
    const linked = !root && directory && link.isSymbolicLink();
    if (entry && (directory !== Boolean(entry.children)
      || (directory && (!sameFile(entry.stats, stats) || linked !== this.links.has(key))))) {
      this.remove(key);
      entry = undefined;
    }
    if ((!directory && !stats.isFile()) || this.options.ignored?.(file, link)) return this.remove(key);
    if (!linked) this.links.delete(key);
    const previous = entry?.stats;
    if (!entry) {
      entry = { file, stats, children: directory ? new Map() : undefined };
      this.entries.set(key, entry);
      if (!directory && key.endsWith('-wal')) this.wals.add(file);
      if (!root) parent?.children?.set(key, path.basename(file));
    }
    entry.stats = stats;
    if (entry.children) {
      if ((root || linked) && !this.trees.has(key)) {
        if (!this.attach(key, file, stats)) {
          this.remove(key, false);
          return;
        }
        if (linked) this.links.set(key, file);
      }
      // Windows also reports the containing directory for ordinary writes.
      // Only a successful listing establishes coverage. A failed overflow
      // recovery must also revisit the descendants on its next attempt.
      rescan ||= this.unread.has(key);
      if (previous && !rescan) return;
      if (!previous && this.ready) this.publish('addDir', file, stats);
      let names;
      try { names = fs.readdirSync(file); } catch (error) {
        if (GONE.has(codeOf(error))) this.remove(key);
        else this.unread.set(key, file);
        return;
      }
      this.unread.delete(key);
      const missing = new Set(entry.children.keys());
      for (const name of names) {
        const child = path.join(file, name);
        missing.delete(keyOf(child));
        this.enqueue(child, false, rescan);
      }
      for (const child of missing) this.remove(child);
    } else if (this.ready && (notified || !previous || !sameFile(previous, stats)
      || previous.size !== stats.size || previous.mtimeNs !== stats.mtimeNs || previous.ctimeNs !== stats.ctimeNs)) {
      this.settle(key, entry, previous ? 'change' : 'add');
    }
  }

  /** @param {string} key @param {string} file @param {fs.BigIntStats} stats */
  attach(key, file, stats) {
    try {
      const real = fs.realpathSync.native(file);
      // A junction can lead back to any directory on the current branch.
      if (!this.roots.has(key)) {
        for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
          const ancestor = this.entries.get(keyOf(dir));
          if (!ancestor) break;
          if (sameFile(ancestor.stats, stats)) return false;
          if (this.trees.has(keyOf(dir))) {
            const relative = path.relative(real, fs.realpathSync.native(dir));
            if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) return false;
          }
          if (dir === path.dirname(dir)) break;
        }
      }
      const watcher = fs.watch(real, { recursive: true, persistent: this.options.persistent !== false },
        (_event, name) => {
          const tree = this.trees.get(key);
          if (tree?.watcher !== watcher) return;
          if (!name) {
            // Multiple lost buffers cost at most one reconciliation per
            // stream per retry interval. Discovery remains time-sliced.
            tree.overflow ??= setTimeout(() => {
              tree.overflow = undefined;
              this.enqueue(file, false, true);
            }, RETRY_MS);
            return;
          }
          // Absolute notifications refer to the physical stream. Project
          // them back through the watched alias, including namespaced paths.
          const relative = path.isAbsolute(name)
            ? path.relative(path.toNamespacedPath(real), path.toNamespacedPath(name))
            : path.normalize(name);
          // libuv repeats the root's own name on deletion until we close it.
          if (!relative || relative === '.') return this.enqueue(file);
          if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
          let child = path.join(file, relative);
          // A directory can be moved in with all its contents. Discover the
          // first unknown component so a deep event cannot bypass pruning.
          while (keyOf(path.dirname(child)) !== key && !this.entries.has(keyOf(path.dirname(child)))) {
            child = path.dirname(child);
          }
          this.enqueue(child, true);
        });
      this.trees.set(key, { watcher });
      watcher.on('error', error => {
        if (this.trees.get(key)?.watcher !== watcher) return;
        this.detach(key);
        // Windows reports EPERM when a watched directory is deleted.
        if (codeOf(error) === 'EPERM') {
          try {
            if (sameFile(fs.statSync(file, EXACT), stats)) return this.fail(error);
          } catch (_) { /* Deleted or delete-pending. */ }
        }
        if (GONE.has(codeOf(error)) || codeOf(error) === 'EPERM') {
          this.remove(key);
          this.enqueue(file);
        } else this.fail(error);
      });
      return true;
    } catch (error) {
      if (!GONE.has(codeOf(error))) this.fail(error);
      return false;
    }
  }

  /** @param {unknown} cause */
  fail(cause) {
    const code = codeOf(cause);
    this.emit('error', Object.assign(new Error(String(cause), { cause }), {
      code: ['EMFILE', 'ENFILE', 'ENOSPC'].includes(code) ? code : WINDOWS_WATCH_FAILED
    }));
  }

  /** @param {string} key @param {Entry} entry @param {'add' | 'change'} event */
  settle(key, entry, event) {
    if (!this.settleMs) return this.publish(event, entry.file, entry.stats);
    if (entry.pending) {
      entry.pending.timer.refresh();
      return;
    }
    const check = () => {
      let stats;
      try { stats = fs.statSync(entry.file, EXACT); } catch (error) {
        if (GONE.has(codeOf(error))) this.remove(key);
        else entry.pending?.timer.refresh();
        return;
      }
      if (!stats.isFile() || !sameFile(entry.stats, stats) || stats.size !== entry.stats.size) {
        this.enqueue(entry.file, true);
        return;
      }
      entry.pending = undefined;
      entry.stats = stats;
      this.publish(event, entry.file, stats);
    };
    entry.pending = { event, timer: setTimeout(check, this.settleMs) };
  }

  /** @param {string} key */
  detach(key) {
    const tree = this.trees.get(key);
    if (!tree) return;
    this.trees.delete(key);
    clearTimeout(tree.overflow);
    tree.watcher.close();
  }

  /** @param {string} key @param {boolean} [publish] */
  remove(key, publish = true) {
    this.links.delete(key);
    this.unread.delete(key);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.detach(key);
    this.wals.delete(entry.file);
    clearTimeout(entry.pending?.timer);
    if (entry.children) for (const child of entry.children.keys()) this.remove(child);
    this.entries.delete(key);
    this.entries.get(keyOf(path.dirname(entry.file)))?.children?.delete(key);
    if (publish && this.ready && entry.pending?.event !== 'add') this.publish(entry.children ? 'unlinkDir' : 'unlink', entry.file);
  }

  /** @param {string} event @param {string} file @param {fs.BigIntStats} [stats] */
  publish(event, file, stats) {
    this.emit(event, file, stats);
    this.emit('all', event, file, stats);
  }

  getWatched() {
    /** @type {Record<string, string[]>} */
    const watched = {};
    for (const { file, children } of this.entries.values()) {
      if (children) watched[file] = [...children.values()].sort();
    }
    return watched;
  }

  close() {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve();
    this.removeAllListeners();
    clearInterval(this.retry);
    clearImmediate(this.drainTimer);
    for (const key of this.trees.keys()) this.detach(key);
    for (const entry of this.entries.values()) clearTimeout(entry.pending?.timer);
    this.entries.clear();
    this.links.clear();
    this.unread.clear();
    this.wals.clear();
    this.queue.clear();
    return this.closing;
  }
}

/** @param {string | string[]} paths @param {WatchOptions} [options] */
function watch(paths, options) {
  return new WinFileWatcher(paths, options);
}

module.exports = { WINDOWS_WATCH_FAILED, watch, keyOf };
