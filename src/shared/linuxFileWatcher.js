// @ts-check
'use strict';

// Native Linux watcher behind openWatch(), with the part of chokidar's surface
// that openWatch() and its owners use. It relies only on public fs.watch().
//
// Linux inotify watches directories non-recursively and shares one kernel
// inotify instance across all fs.watch() handles in the process via libuv.
// Unlike macOS FSEvents and Windows deferred-flush WALs, inotify delivers
// open-handle writes (IN_MODIFY) immediately on the containing directory.
// Watching only non-ignored directories keeps descriptor usage minimal while
// handling each event in O(1) via single-path lstat — avoiding chokidar 6's
// full-directory readDirectory() sweeps when transient SQLite WAL/SHM sidecars
// vanish before stat.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const LINUX_WATCH_FAILED = 'LINUX_WATCH_FAILED';
const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const UNREADABLE = new Set(['EACCES', 'EPERM']);
const DESCRIPTOR_CODES = new Set(['EMFILE', 'ENFILE', 'ENOSPC']);
const RETRY_MS = 1000;
const RECONCILE_INTERVAL_MS = 30000;
const SLICE_MS = 12;

/**
 * @typedef {{persistent?: boolean, ignored?: (file: string, stats?: fs.Stats) => boolean,
 *   awaitWriteFinish?: false | {stabilityThreshold?: number},
 *   reconcileIntervalMs?: number}} WatchOptions
 * @typedef {{mtimeMs: number, ctimeMs: number, nlink: number}} DirListing
 * @typedef {{file: string, stats: fs.Stats, link: fs.Stats, children?: Set<string>,
 *   listed?: DirListing, pendingAddDir?: boolean, targetReal?: string,
 *   pending?: {event: 'add' | 'change', timer: NodeJS.Timeout}}} Entry
 * @typedef {{watcher: fs.FSWatcher, real: string, possibleSelfRename?: string, overflow?: NodeJS.Timeout}} DirWatch
 * @typedef {{watcher: fs.FSWatcher, dirStats: fs.Stats, links: Map<string, Set<string>>,
 *   allLinks: Set<string>, overflow?: NodeJS.Timeout}} TargetDirWatch
 * @typedef {{notified: boolean, rescan: boolean, membership: boolean}} Work
 */

/** @param {unknown} error */
const codeOf = error => String(/** @type {NodeJS.ErrnoException} */ (error)?.code || '');
/** @param {fs.Stats} a @param {fs.Stats} b */
const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev;
/** @param {string} root @param {string} file */
const inside = (root, file) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

class LinuxFileWatcher extends EventEmitter {
  /** @param {string | string[]} paths @param {WatchOptions} [options] */
  constructor(paths, options = {}) {
    super();
    this.options = options;
    this.settleMs = options.awaitWriteFinish ? options.awaitWriteFinish.stabilityThreshold ?? 2000 : 0;
    // Shorter roots first, so nested roots register cleanly beneath tracked ancestors.
    this.roots = new Set(
      [paths].flat().map(dir => path.resolve(dir)).sort((a, b) => a.length - b.length)
    );
    /** @type {Map<string, Entry>} */
    this.entries = new Map();
    /** @type {Map<string, DirWatch>} One non-recursive inotify watch per tracked directory. */
    this.dirWatches = new Map();
    /** @type {Map<string, TargetDirWatch>} Ref-counted target-parent watches for file symlinks. */
    this.targetDirWatches = new Map();
    /** @type {Set<string>} Symlinks (directory or file) that can outlive or retarget their targets. */
    this.links = new Set();
    /** @type {Set<string>} Directories whose listing or watch transiently failed. */
    this.unread = new Set();
    /** @type {Set<string>} */
    this.reportedCodes = new Set();
    /** @type {Map<string, Work>} */
    this.queue = new Map();
    /** @type {NodeJS.Immediate | undefined} */
    this.drainTimer = undefined;
    /** @type {Promise<void> | undefined} */
    this.closing = undefined;
    this.ready = false;

    // Probe roots (missing at startup or moved via an unwatched ancestor),
    // symlinks (dangling or retargeted through intermediate links) and
    // transiently unreadable directories without touching ordinary files.
    this.retry = setInterval(() => {
      if (!this.ready || this.closing) return;
      for (const file of this.roots) this.enqueue(file);
      for (const file of this.links) this.enqueue(file);
      for (const file of this.unread) this.enqueue(file);
    }, RETRY_MS);
    if (options.persistent === false) this.retry.unref();

    // libuv discards kernel IN_Q_OVERFLOW events (wd == -1) without invoking
    // fs.watch callbacks. Periodically check tracked directories' metadata and
    // reconcile only changed directory memberships so missed creations/removals
    // (especially new subdirectories) recover without re-statting unchanged files.
    const reconcileMs = typeof options.reconcileIntervalMs === 'number'
      ? options.reconcileIntervalMs
      : RECONCILE_INTERVAL_MS;
    /** @type {NodeJS.Timeout | undefined} */
    this.reconcileTimer = reconcileMs > 0 ? setInterval(() => {
      if (!this.ready || this.closing) return;
      for (const dir of this.dirWatches.keys()) this.enqueue(dir, false, false, true);
    }, reconcileMs) : undefined;
    if (this.reconcileTimer && options.persistent === false) this.reconcileTimer.unref();

    for (const file of this.roots) this.enqueue(file);
    this.schedule();
  }

  /** @param {string} file @param {boolean} [notified] @param {boolean} [rescan] @param {boolean} [membership] */
  enqueue(file, notified = false, rescan = false, membership = false) {
    if (this.closing) return;
    const work = this.queue.get(file);
    if (work) {
      work.notified ||= notified;
      work.rescan ||= rescan;
      work.membership ||= membership;
    } else this.queue.set(file, { notified, rescan, membership });
    this.schedule();
  }

  schedule() {
    if (this.drainTimer || this.closing) return;
    this.drainTimer = setImmediate(() => {
      const deadline = performance.now() + SLICE_MS;
      for (const [file, work] of this.queue) {
        this.queue.delete(file);
        this.examine(file, work);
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

  /** @param {string} file @param {Work} work */
  examine(file, { notified, rescan, membership }) {
    let entry = this.entries.get(file);
    const root = this.roots.has(file);
    const parentDir = path.dirname(file);
    const parent = parentDir !== file ? this.entries.get(parentDir) : undefined;
    if (!root && (!parent?.children || (!entry && this.options.ignored?.(file)))) {
      this.links.delete(file);
      this.unread.delete(file);
      return;
    }
    let link;
    let stats;
    try {
      link = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!link) return this.remove(file);
      stats = link.isSymbolicLink() ? fs.statSync(file) : link;
    } catch (error) {
      // Short-lived sidecars frequently vanish before the first stat. This
      // says nothing about their siblings, even for a rename notification.
      if (GONE.has(codeOf(error))) {
        this.remove(file);
        if (!root && link?.isSymbolicLink() && !this.options.ignored?.(file, link)) {
          this.links.add(file);
        }
      } else if (UNREADABLE.has(codeOf(error))) this.unread.add(file);
      else if (root && !entry) this.fail(error);
      return;
    }
    const directory = stats.isDirectory();
    const isSymlink = link.isSymbolicLink();
    const linkedDir = !root && directory && isSymlink;
    const linkChanged = entry !== undefined && !sameFile(entry.link, link);
    if (entry && (directory !== Boolean(entry.children)
      || (directory && (!sameFile(entry.stats, stats) || linkedDir !== this.links.has(file)))
      || (linkChanged && this.options.ignored?.(file, link)))) {
      this.remove(file);
      entry = undefined;
    }
    // Before `ready`, also pass updated file stats through `ignored` so
    // openWatch()'s startupChanges filter observes writes landing between slices.
    if ((!directory && !stats.isFile())
      || ((!entry || linkChanged || (!this.ready && !directory)) && this.options.ignored?.(file, link))) {
      return this.remove(file);
    }

    const previous = entry?.stats;
    if (!entry) {
      entry = {
        file,
        stats,
        link,
        children: directory ? new Set() : undefined,
        pendingAddDir: directory && this.ready ? true : undefined
      };
      this.entries.set(file, entry);
      if (parent?.children) parent.children.add(path.basename(file));
    } else {
      entry.stats = stats;
      entry.link = link;
      if (parent?.children) parent.children.add(path.basename(file));
    }

    if (entry.children) {
      if (!linkedDir) this.links.delete(file);
      const watch = this.dirWatches.get(file);
      if (watch?.possibleSelfRename) {
        // A deleted watch stays dead even if ext4 immediately reuses its inode.
        // Re-arm before listing. A same-named child also produces this event,
        // so keep its ordinary single-path lookup when the child is present.
        this.detachDir(file);
        rescan ||= previous?.birthtimeMs !== stats.birthtimeMs || !fs.existsSync(watch.possibleSelfRename);
      }
      if (!this.dirWatches.has(file)) {
        const attached = this.attachDir(file, stats, isSymlink);
        if (attached === 'cycle' || attached === 'gone' || attached === 'failed') {
          this.remove(file, false);
          return;
        }
        if (attached === 'unread') {
          this.unread.add(file);
          return;
        }
        if (linkedDir) this.links.add(file);
      }
      if (entry.pendingAddDir) {
        entry.pendingAddDir = false;
        this.publish('addDir', file, stats);
      }
      rescan ||= this.unread.has(file);
      if (previous && !rescan) {
        if (!membership) return;
        if (entry.listed && entry.listed.mtimeMs === stats.mtimeMs
          && entry.listed.ctimeMs === stats.ctimeMs && entry.listed.nlink === stats.nlink) {
          return;
        }
        // Membership-only reconciliation after directory metadata changed:
        // inspect only untracked additions and missing entries without re-statting
        // unchanged siblings.
        let names;
        try { names = fs.readdirSync(file); } catch (error) {
          if (GONE.has(codeOf(error))) this.remove(file);
          else this.unread.add(file);
          return;
        }
        entry.listed = { mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, nlink: stats.nlink };
        const missing = new Set(entry.children);
        for (const name of names) {
          missing.delete(name);
          if (entry.children.has(name)) continue;
          const child = path.join(file, name);
          if (!this.options.ignored?.(child)) this.enqueue(child);
        }
        for (const name of missing) this.remove(path.join(file, name));
        return;
      }
      let names;
      try { names = fs.readdirSync(file); } catch (error) {
        if (GONE.has(codeOf(error))) this.remove(file);
        else this.unread.add(file);
        return;
      }
      this.unread.delete(file);
      entry.listed = { mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, nlink: stats.nlink };
      const missing = new Set(entry.children);
      for (const name of names) {
        missing.delete(name);
        this.enqueue(path.join(file, name), false, rescan);
      }
      for (const name of missing) this.remove(path.join(file, name));
      return;
    }

    this.unread.delete(file);

    // Track external file symlink targets via their target parent directory
    // so writes and unlinks on the target surface under the watched link path.
    if (isSymlink) {
      let real;
      try { real = fs.realpathSync.native(file); } catch (error) {
        if (GONE.has(codeOf(error))) {
          this.remove(file);
          if (!root) this.links.add(file);
        }
        return;
      }
      const targetDir = path.dirname(real);
      if (entry.targetReal === real && this.isTargetDirStale(targetDir)) {
        this.reconcileTargetDirWatch(targetDir);
      }
      if (entry.targetReal !== real) {
        this.unwatchFileTarget(file, entry);
        this.watchFileTarget(file, entry, real);
      }
      this.links.add(file);
    } else {
      if (entry.targetReal) this.unwatchFileTarget(file, entry);
      this.links.delete(file);
    }

    if (this.ready && (notified || !previous || !sameFile(previous, stats)
      || previous.size !== stats.size || previous.mtimeMs !== stats.mtimeMs || previous.ctimeMs !== stats.ctimeMs)) {
      this.settle(file, entry, previous ? 'change' : 'add');
    }
  }

  /**
   * Attach one non-recursive inotify watch to a directory.
   * @param {string} file
   * @param {fs.Stats} stats
   * @param {boolean} isSymlink
   * @returns {'ok' | 'cycle' | 'gone' | 'unread' | 'failed'}
   */
  attachDir(file, stats, isSymlink) {
    let real;
    try { real = fs.realpathSync.native(file); } catch (error) {
      if (GONE.has(codeOf(error))) return 'gone';
      if (UNREADABLE.has(codeOf(error))) return 'unread';
      this.fail(error);
      return 'failed';
    }
    // Reject directory symlink cycles that loop back to any ancestor on this branch.
    if (isSymlink && !this.roots.has(file)) {
      for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
        const ancestor = this.entries.get(dir);
        if (!ancestor) break;
        if (sameFile(ancestor.stats, stats)) return 'cycle';
        const ancWatch = this.dirWatches.get(dir);
        if (ancWatch && inside(real, ancWatch.real)) return 'cycle';
        if (dir === path.dirname(dir)) break;
      }
    }
    try {
      const realBase = path.basename(real);
      const dirBase = path.basename(file);
      const watcher = fs.watch(real, { persistent: this.options.persistent !== false }, (event, name) => {
        const current = this.dirWatches.get(file);
        if (this.closing || current?.watcher !== watcher) return;
        if (!name) {
          // Coalesce inotify queue overflow into at most one rescan per retry interval.
          current.overflow ??= setTimeout(() => {
            current.overflow = undefined;
            if (!this.closing) this.enqueue(file, false, true);
          }, RETRY_MS);
          return;
        }
        const nameStr = typeof name === 'string' ? name : String(name);
        // On Linux, libuv reports IN_DELETE_SELF / IN_MOVE_SELF as ('rename', basename).
        if (nameStr === '.' || nameStr === '..' || nameStr.includes(path.sep)) return;
        const child = path.join(file, nameStr);
        if (event === 'rename' && (nameStr === realBase || nameStr === dirBase)) {
          current.possibleSelfRename = child;
          this.enqueue(file);
        }
        this.enqueue(child, true);
      });
      this.dirWatches.set(file, { watcher, real });
      watcher.on('error', error => {
        if (this.closing || this.dirWatches.get(file)?.watcher !== watcher) return;
        this.detachDir(file);
        const code = codeOf(error);
        if (GONE.has(code)) {
          this.remove(file);
          this.enqueue(file);
        } else if (UNREADABLE.has(code)) {
          this.unread.add(file);
        } else {
          this.fail(error);
        }
      });
      return 'ok';
    } catch (error) {
      const code = codeOf(error);
      if (GONE.has(code)) return 'gone';
      if (UNREADABLE.has(code)) return 'unread';
      this.fail(error);
      return 'failed';
    }
  }

  /** @param {string} targetDir */
  isTargetDirStale(targetDir) {
    const watch = this.targetDirWatches.get(targetDir);
    if (!watch) return false;
    try {
      const current = fs.statSync(targetDir);
      return !sameFile(watch.dirStats, current);
    } catch (_) {
      return true;
    }
  }

  /**
   * Close a target-parent watch whose underlying directory inode disappeared
   * or was replaced, and re-examine its mapped links so they reattach or unlink.
   * @param {string} targetDir
   */
  reconcileTargetDirWatch(targetDir) {
    const current = this.targetDirWatches.get(targetDir);
    if (!current || !this.isTargetDirStale(targetDir)) return false;
    this.targetDirWatches.delete(targetDir);
    clearTimeout(current.overflow);
    current.watcher.close();
    for (const logical of current.allLinks) {
      const linkedEntry = this.entries.get(logical);
      if (linkedEntry && linkedEntry.targetReal && path.dirname(linkedEntry.targetReal) === targetDir) {
        linkedEntry.targetReal = undefined;
      }
      this.enqueue(logical, true);
    }
    return true;
  }

  /** @param {string} file @param {Entry} entry @param {string} real */
  watchFileTarget(file, entry, real) {
    const targetDir = path.dirname(real);
    const targetBase = path.basename(real);
    let watch = this.targetDirWatches.get(targetDir);
    if (!watch) {
      try {
        const dirStats = fs.statSync(targetDir);
        const targetDirBase = path.basename(targetDir);
        const links = new Map();
        const allLinks = new Set();
        const watcher = fs.watch(targetDir, { persistent: this.options.persistent !== false }, (event, name) => {
          const current = this.targetDirWatches.get(targetDir);
          if (this.closing || current?.watcher !== watcher) return;
          if (!name) {
            current.overflow ??= setTimeout(() => {
              current.overflow = undefined;
              if (this.closing) return;
              for (const logical of current.allLinks) this.enqueue(logical, true);
            }, RETRY_MS);
            return;
          }
          const nameStr = typeof name === 'string' ? name : String(name);
          if (event === 'rename' && nameStr === targetDirBase) {
            if (this.reconcileTargetDirWatch(targetDir)) return;
            for (const logical of current.allLinks) this.enqueue(logical, true);
          }
          const matched = current.links.get(nameStr);
          if (!matched) return;
          for (const logical of matched) this.enqueue(logical, true);
        });
        watch = { watcher, dirStats, links, allLinks };
        this.targetDirWatches.set(targetDir, watch);
        watcher.on('error', error => {
          const current = this.targetDirWatches.get(targetDir);
          if (this.closing || current?.watcher !== watcher) return;
          this.targetDirWatches.delete(targetDir);
          clearTimeout(current.overflow);
          watcher.close();
          for (const logical of current.allLinks) {
            const linkedEntry = this.entries.get(logical);
            if (linkedEntry && linkedEntry.targetReal && path.dirname(linkedEntry.targetReal) === targetDir) {
              linkedEntry.targetReal = undefined;
            }
            this.enqueue(logical, true);
          }
          const code = codeOf(error);
          if (!GONE.has(code) && !UNREADABLE.has(code)) this.fail(error);
        });
      } catch (error) {
        const code = codeOf(error);
        if (!GONE.has(code) && !UNREADABLE.has(code)) this.fail(error);
        return;
      }
    }
    let bucket = watch.links.get(targetBase);
    if (!bucket) {
      bucket = new Set();
      watch.links.set(targetBase, bucket);
    }
    bucket.add(file);
    watch.allLinks.add(file);
    entry.targetReal = real;
  }

  /** @param {string} file @param {Entry} entry */
  unwatchFileTarget(file, entry) {
    if (!entry.targetReal) return;
    const targetDir = path.dirname(entry.targetReal);
    const targetBase = path.basename(entry.targetReal);
    entry.targetReal = undefined;
    const watch = this.targetDirWatches.get(targetDir);
    if (!watch) return;
    const bucket = watch.links.get(targetBase);
    if (bucket) {
      bucket.delete(file);
      if (bucket.size === 0) watch.links.delete(targetBase);
    }
    watch.allLinks.delete(file);
    if (watch.allLinks.size === 0) {
      this.targetDirWatches.delete(targetDir);
      clearTimeout(watch.overflow);
      watch.watcher.close();
    }
  }

  /** @param {unknown} cause */
  fail(cause) {
    if (this.closing) return;
    const code = codeOf(cause);
    const reported = DESCRIPTOR_CODES.has(code) ? code : LINUX_WATCH_FAILED;
    if (this.reportedCodes.has(reported)) return;
    this.reportedCodes.add(reported);
    this.emit('error', Object.assign(new Error(String(cause), { cause }), {
      code: reported,
      directoryWatches: this.dirWatches.size + this.targetDirWatches.size,
      fileWatches: 0
    }));
  }

  /** @param {string} file @param {Entry} entry @param {'add' | 'change'} event */
  settle(file, entry, event) {
    if (!this.settleMs) return this.publish(event, entry.file, entry.stats);
    if (entry.pending) {
      entry.pending.timer.refresh();
      return;
    }
    const check = () => {
      if (this.closing || this.entries.get(file) !== entry) return;
      let stats;
      try { stats = fs.statSync(entry.file); } catch (error) {
        if (GONE.has(codeOf(error))) {
          const dangling = entry.link.isSymbolicLink()
            && Boolean(fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink());
          this.remove(file);
          if (dangling && !this.roots.has(file)) this.links.add(file);
        } else entry.pending?.timer.refresh();
        return;
      }
      if (!stats.isFile() || !sameFile(entry.stats, stats)
        || stats.size !== entry.stats.size || stats.mtimeMs !== entry.stats.mtimeMs) {
        entry.pending?.timer.refresh();
        this.enqueue(entry.file, true);
        return;
      }
      entry.pending = undefined;
      entry.stats = stats;
      this.publish(event, entry.file, stats);
    };
    entry.pending = { event, timer: setTimeout(check, this.settleMs) };
  }

  /** @param {string} file */
  detachDir(file) {
    const watch = this.dirWatches.get(file);
    if (!watch) return;
    this.dirWatches.delete(file);
    clearTimeout(watch.overflow);
    watch.watcher.close();
  }

  /** @param {string} file @param {boolean} [publish] */
  remove(file, publish = true) {
    this.links.delete(file);
    this.unread.delete(file);
    const entry = this.entries.get(file);
    if (!entry) return;
    this.detachDir(file);
    this.unwatchFileTarget(file, entry);
    clearTimeout(entry.pending?.timer);
    if (entry.children) {
      for (const name of [...entry.children]) this.remove(path.join(file, name), publish);
      for (const link of [...this.links]) if (link !== file && inside(file, link)) this.links.delete(link);
      for (const dir of [...this.unread]) if (dir !== file && inside(file, dir)) this.unread.delete(dir);
    }
    this.entries.delete(file);
    this.entries.get(path.dirname(file))?.children?.delete(path.basename(file));
    if (publish && this.ready && entry.pending?.event !== 'add') {
      this.publish(entry.children ? 'unlinkDir' : 'unlink', file);
    }
  }

  /** @param {string} event @param {string} file @param {fs.Stats} [stats] */
  publish(event, file, stats) {
    this.emit(event, file, stats);
    this.emit('all', event, file, stats);
  }

  getWatched() {
    /** @type {Record<string, string[]>} */
    const watched = {};
    for (const { file, children } of this.entries.values()) {
      if (children) watched[file] = [...children].sort();
    }
    return watched;
  }

  close() {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve();
    this.removeAllListeners();
    clearInterval(this.retry);
    clearInterval(this.reconcileTimer);
    if (this.drainTimer) clearImmediate(this.drainTimer);
    for (const file of [...this.dirWatches.keys()]) this.detachDir(file);
    for (const watch of this.targetDirWatches.values()) {
      clearTimeout(watch.overflow);
      watch.watcher.close();
    }
    this.targetDirWatches.clear();
    for (const entry of this.entries.values()) clearTimeout(entry.pending?.timer);
    this.entries.clear();
    this.links.clear();
    this.unread.clear();
    this.queue.clear();
    return this.closing;
  }
}

/** @param {string | string[]} paths @param {WatchOptions} [options] */
function watch(paths, options) {
  return new LinuxFileWatcher(paths, options);
}

module.exports = { LINUX_WATCH_FAILED, watch };
