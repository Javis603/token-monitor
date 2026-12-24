// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GEMINI_HOME_FILES = new Set([
  'antigravity-unified-session',
  'google_accounts.json',
  'oauth_creds.json'
]);
const ANTIGRAVITY_DIR_FILES = new Set(['antigravity_state.pbtxt']);
const ANTIGRAVITY_CLI_FILES = new Set(['jetski_state.pbtxt']);
const DAEMON_HUB_RE = /^hub_\d+\.json$/;

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} homeDir
 * @returns {Array<{ dir: string, admits: (name: string) => boolean }>}
 */
function buildWatchSpecs(env, homeDir) {
  const geminiHome = env.GEMINI_CLI_HOME || path.join(homeDir, '.gemini');
  const antigravityDir = env.ANTIGRAVITY_HOME || env.ANTIGRAVITY_DATA_DIR || path.join(homeDir, '.gemini', 'antigravity');
  /** @type {Array<{ dir: string, admits: (name: string) => boolean }>} */
  const raw = [
    { dir: geminiHome, admits: (name) => GEMINI_HOME_FILES.has(name) },
    { dir: antigravityDir, admits: (name) => ANTIGRAVITY_DIR_FILES.has(name) },
    { dir: path.join(antigravityDir, 'daemon'), admits: (name) => DAEMON_HUB_RE.test(name) },
    { dir: path.join(geminiHome, 'antigravity-cli'), admits: (name) => ANTIGRAVITY_CLI_FILES.has(name) }
  ];
  /** @type {Map<string, { dir: string, matchers: Array<(name: string) => boolean> }>} */
  const deduped = new Map();
  for (const spec of raw) {
    const resolved = path.resolve(spec.dir);
    let entry = deduped.get(resolved);
    if (!entry) {
      entry = { dir: spec.dir, matchers: [] };
      deduped.set(resolved, entry);
    }
    entry.matchers.push(spec.admits);
  }
  return [...deduped.values()].map(({ dir, matchers }) => ({
    dir,
    admits: (name) => matchers.some((fn) => fn(name))
  }));
}

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   watch?: typeof fs.watch,
 *   debounceMs?: number,
 *   cooldownMs?: number,
 *   retryMs?: number,
 *   now?: () => number,
 *   onSwitch?: () => void
 * }} [options]
 */
function createAntigravityAuthWatcher({
  env = process.env,
  homeDir = os.homedir(),
  watch = fs.watch,
  debounceMs = 2500,
  cooldownMs = 15000,
  retryMs = 30000,
  now = Date.now,
  onSwitch
} = {}) {
  const specs = buildWatchSpecs(env, homeDir);
  /** @type {Map<string, { dir: string, admits: (name: string) => boolean }>} */
  const specByDir = new Map(specs.map((spec) => [path.resolve(spec.dir), spec]));
  let active = false;
  /** @type {Map<string, fs.FSWatcher>} */
  const activeWatchers = new Map();
  /** @type {Set<string>} */
  const missingSpecDirs = new Set();
  /** @type {Map<string, Set<string>>} */
  const ancestorChildNames = new Map();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let cooldownTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null;
  let pendingDuringCooldown = false;
  let lastFiredAt = Number.NEGATIVE_INFINITY;

  function fire() {
    lastFiredAt = now();
    try {
      onSwitch?.();
    } catch {
      // Listener errors must never destabilize the watcher.
    }
  }

  function flush() {
    debounceTimer = null;
    if (!active) return;
    const elapsed = now() - lastFiredAt;
    if (elapsed < cooldownMs) {
      pendingDuringCooldown = true;
      if (!cooldownTimer) {
        cooldownTimer = setTimeout(() => {
          cooldownTimer = null;
          if (!active || !pendingDuringCooldown) return;
          pendingDuringCooldown = false;
          fire();
        }, Math.max(0, cooldownMs - elapsed));
        cooldownTimer.unref?.();
      }
      return;
    }
    pendingDuringCooldown = false;
    fire();
  }

  function schedule() {
    if (!active) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flush, debounceMs);
    debounceTimer.unref?.();
  }

  /**
   * @param {string} resolvedDir
   * @param {string} rawDir
   * @returns {boolean}
   */
  function attachDir(resolvedDir, rawDir) {
    if (activeWatchers.has(resolvedDir)) return true;
    const watcher = watch(rawDir, { persistent: false }, (_eventType, filename) => {
      const name = typeof filename === 'string'
        ? filename
        : (filename ? String(filename) : '');
      const spec = specByDir.get(resolvedDir);
      if (spec && name && spec.admits(name)) {
        schedule();
      }
      const expectedChildren = ancestorChildNames.get(resolvedDir);
      if (expectedChildren && expectedChildren.size > 0 && (!name || expectedChildren.has(name))) {
        reconcile({ fromCreation: true });
      }
    });
    watcher.on?.('error', () => {});
    activeWatchers.set(resolvedDir, watcher);
    return true;
  }

  /** @param {{ fromCreation?: boolean }} [options] */
  function reconcile({ fromCreation = false } = {}) {
    if (!active) return;
    let attachedPreviouslyMissing = false;

    for (const [resolvedDir, spec] of specByDir) {
      if (activeWatchers.has(resolvedDir)) {
        if (missingSpecDirs.delete(resolvedDir)) attachedPreviouslyMissing = true;
        continue;
      }
      try {
        attachDir(resolvedDir, spec.dir);
        if (missingSpecDirs.delete(resolvedDir)) attachedPreviouslyMissing = true;
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
        if (code === 'ENOENT') {
          missingSpecDirs.add(resolvedDir);
          continue;
        }
        if (code === 'EACCES' || code === 'ENOTDIR') {
          missingSpecDirs.delete(resolvedDir);
          continue;
        }
        if (fromCreation) continue;
        throw error;
      }
    }

    ancestorChildNames.clear();
    for (const missingResolved of missingSpecDirs) {
      let child = missingResolved;
      let parent = path.dirname(child);
      while (parent !== child) {
        let attached = activeWatchers.has(parent);
        if (!attached) {
          try {
            attached = attachDir(parent, parent);
          } catch (error) {
            const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
            if (code === 'ENOENT') {
              child = parent;
              parent = path.dirname(child);
              continue;
            }
            if (code === 'EACCES' || code === 'ENOTDIR') break;
            if (fromCreation) break;
            throw error;
          }
        }
        if (attached) {
          let expected = ancestorChildNames.get(parent);
          if (!expected) {
            expected = new Set();
            ancestorChildNames.set(parent, expected);
          }
          expected.add(path.basename(child));
          break;
        }
      }
    }

    for (const [resolvedDir, watcher] of [...activeWatchers]) {
      if (specByDir.has(resolvedDir)) continue;
      if (ancestorChildNames.has(resolvedDir)) continue;
      activeWatchers.delete(resolvedDir);
      try {
        watcher.close();
      } catch {
        // Ignore teardown errors from already-closed watchers.
      }
    }

    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (missingSpecDirs.size > 0 && retryMs > 0) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        reconcile({ fromCreation: true });
      }, retryMs);
      retryTimer.unref?.();
    }

    if (fromCreation && attachedPreviouslyMissing) {
      schedule();
    }
  }

  function start() {
    if (active) return;
    active = true;
    try {
      reconcile();
    } catch (error) {
      stop();
      throw error;
    }
  }

  function stop() {
    active = false;
    pendingDuringCooldown = false;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (cooldownTimer) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    for (const watcher of activeWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore teardown errors from already-closed watchers.
      }
    }
    activeWatchers.clear();
    missingSpecDirs.clear();
    ancestorChildNames.clear();
  }

  function isActive() {
    return active;
  }

  return { start, stop, isActive };
}

module.exports = { createAntigravityAuthWatcher };
