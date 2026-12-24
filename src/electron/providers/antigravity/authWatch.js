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
  now = Date.now,
  onSwitch
} = {}) {
  const specs = buildWatchSpecs(env, homeDir);
  let active = false;
  /** @type {fs.FSWatcher[]} */
  let watchers = [];
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let cooldownTimer = null;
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

  function start() {
    if (active) return;
    active = true;
    for (const spec of specs) {
      try {
        const watcher = watch(spec.dir, { persistent: false }, (_eventType, filename) => {
          const name = typeof filename === 'string'
            ? filename
            : (filename ? String(filename) : '');
          if (!name || !spec.admits(name)) return;
          schedule();
        });
        watcher.on?.('error', () => {});
        watchers.push(watcher);
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
        if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') continue;
        throw error;
      }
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
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore teardown errors from already-closed watchers.
      }
    }
    watchers = [];
  }

  function isActive() {
    return active;
  }

  return { start, stop, isActive };
}

module.exports = { createAntigravityAuthWatcher };
