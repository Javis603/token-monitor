// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Kettu's harness ids and configDir semantics (shared/agents.ts and
// main/agent-folders.ts). Never hand the recursive scanner a profile root:
// .kettu-usage-probe can contain real-looking transcripts beside these trees.
const layouts = [
  { harness: 'antigravity', client: 'antigravity', trees: ['.gemini/antigravity-cli/conversations'] },
  { harness: 'claude-code', client: 'claude', trees: ['projects', 'transcripts'] },
  { harness: 'codex', client: 'codex', trees: ['sessions', 'archived_sessions'] },
  { harness: 'codebuddy', client: 'codebuddy', trees: ['projects'] },
  { harness: 'deepseek', client: 'dsh', trees: ['sessions'] }
];

/** @typedef {{profile: string, dirs: string[], links?: Record<string, string>}} KettuProfile */
/** @typedef {Record<string, KettuProfile[]>} KettuPaths */
/** @typedef {{homeDir?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, useEnvRoot?: boolean, useEnvRoots?: boolean, kettuPaths?: KettuPaths}} Options */
/** @typedef {{dir: string, kind: 'settings' | 'agents' | 'pending'}} KettuWatch */

/** @param {string} id */
function kettuHarness(id) {
  return typeof id === 'string' ? /^([a-z][a-z0-9-]*)~[a-z0-9][a-z0-9-]{0,39}$/.exec(id)?.[1] : undefined;
}

/** @param {string} dir */
function isDirectory(dir) {
  try { return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true; }
  catch { return false; }
}

/** @param {string} home @param {Options} options */
function settingsDirectory(home, { env = process.env, platform = process.platform }) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Kettu');
  const win = platform === 'win32';
  const base = win ? env.APPDATA : env.XDG_CONFIG_HOME;
  const fallback = win ? path.join(home, 'AppData', 'Roaming') : path.join(home, '.config');
  return path.join(base && path.isAbsolute(base) ? base : fallback, 'Kettu');
}

/** @param {string} dir */
function readIndex(dir) {
  const file = path.join(dir, 'settings.json');
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null;
    const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
    const { agents, addedAgents } = settings;
    if (addedAgents !== undefined && !Array.isArray(addedAgents)) return null;
    return { agents, addedAgents };
  } catch { return null; } // A broken index cannot authorize a fallback to removed agents.
}

/** @param {unknown} value @returns {value is string} */
function usablePath(value) {
  // TOKSCALE_EXTRA_DIRS has no escaping for separators. Reject root-relative
  // Windows paths as well as paths into Kettu's disposable usage probe.
  return typeof value === 'string' && path.isAbsolute(value)
    && (process.platform !== 'win32' || path.parse(value).root.length > 1)
    && !/[,\0\r\n]/.test(value) && !/(^|[\\/])\.kettu-usage-probe([\\/]|$)/i.test(value);
}

/** @param {string} clientsCsv @param {Options} [options] */
function discoverKettuSources(clientsCsv, options = {}) {
  /** @type {KettuPaths} */
  const paths = {};
  /** @type {KettuWatch[]} */
  const watch = [];
  const clients = new Set(clientsCsv.split(',').map(id => id.trim()));
  const enabled = layouts.filter(layout => clients.has(layout.client));
  if (!enabled.length || options.useEnvRoot === false || options.useEnvRoots === false) return { paths, watch };
  const home = options.homeDir || os.homedir();
  const settings = settingsDirectory(home, options);
  const agents = path.join(home, '.kettu', 'agents');
  const index = readIndex(settings);
  if (isDirectory(settings)) watch.push({ dir: settings, kind: 'settings' });
  if (!index) return { paths, watch };
  // Removing an agent can leave its folder intact. A saved array, even an
  // empty one, supersedes enumeration and any stale pre-migration copies.
  let added = index.addedAgents;
  if (!added) {
    added = [];
    if (isDirectory(agents)) {
      watch.push({ dir: agents, kind: 'agents' });
      try {
        added = fs.readdirSync(agents).map(id => ({ id, configDir: path.join(agents, id) }));
      } catch { /* The directory may have disappeared. */ }
    }
  }
  const pending = new Set();
  for (const { harness, client, trees } of enabled) {
    const primary = index.agents?.[harness];
    /** @type {Set<string>} */
    const profiles = new Set();
    if (primary?.enabled !== false && usablePath(primary?.configDir)) profiles.add(primary.configDir);
    const ids = new Set();
    for (const agent of added) {
      if (kettuHarness(agent?.id) !== harness || !usablePath(agent.configDir) || ids.has(agent.id)) continue;
      ids.add(agent.id);
      profiles.add(agent.configDir);
    }
    const seenProfiles = new Set();
    const seenTrees = new Set();
    for (const profile of [...profiles].sort()) {
      if (!isDirectory(profile)) {
        if (index.addedAgents || profile === primary?.configDir) {
          for (const tree of trees) pending.add(path.join(profile, tree));
        }
        continue;
      }
      let canonical;
      try { canonical = fs.realpathSync.native(profile); } catch { continue; }
      const profileKey = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (!usablePath(canonical) || seenProfiles.has(profileKey)) continue;
      seenProfiles.add(profileKey);
      // A registered but empty profile can already contain a usage probe.
      // Keep it out of recursive manual scans until the first real session.
      /** @type {KettuProfile} */
      const entry = { profile: canonical, dirs: [] };
      (paths[client] ||= []).push(entry);
      for (const tree of trees) {
        const dir = path.join(canonical, tree);
        if (!isDirectory(dir)) {
          pending.add(dir);
          continue;
        }
        try {
          const real = fs.realpathSync.native(dir);
          const key = process.platform === 'win32' ? real.toLowerCase() : real;
          if (!usablePath(real) || seenTrees.has(key)) continue;
          seenTrees.add(key);
          // Keep the logical tree for sibling catalogs, and fingerprint the
          // target so a retargeted junction cannot reuse the previous anchor.
          entry.dirs.push(dir);
          if (path.relative(dir, real)) (entry.links ||= {})[tree] = real;
        } catch { /* The agent can move during discovery. */ }
      }
    }
  }
  // Native watchers probe missing roots. An empty profile can acquire its
  // first session long after registration, without another settings change.
  for (const dir of pending) watch.push({ dir, kind: 'pending' });
  return { paths, watch };
}

/** @param {string} client @param {Options} [options] */
function kettuPathsFor(client, options = {}) {
  if (options.useEnvRoot === false || options.useEnvRoots === false) return [];
  const paths = options.kettuPaths ?? discoverKettuSources(client, options).paths;
  return paths[client]?.flatMap(entry => entry.dirs) || [];
}

/** @param {string} id @param {string[]} clients */
function matchesKettuAgent(id, clients) {
  const harness = kettuHarness(id);
  return layouts.some(layout => layout.harness === harness && clients.includes(layout.client));
}

// A user may already have added an entire profile as a recursive scan path.
// Only the session trees are eligible when Kettu's probe lives alongside them.
/** @param {string} client @param {string} dir @param {KettuPaths} [paths] */
function isKettuProfile(client, dir, paths) {
  if (!Array.isArray(paths?.[client])) return false;
  let real;
  try { real = fs.realpathSync.native(dir); } catch { return false; }
  return paths[client].some(entry => path.relative(entry.profile, real) === '');
}

module.exports = { discoverKettuSources, matchesKettuAgent, kettuPathsFor, isKettuProfile };
