'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tokscaleHomeDir } = require('./tokscaleConfig');
const { profileOnlyAcpPaths } = require('./providers/antigravity/acpPaths');
const { CLIENT_IDS, FORK_ONLY_CLIENT_IDS } = require('./clientCatalog');
const { LEGACY_CLIENT_ID_ALIASES } = require('./clientTracking');
const { tokscaleCustomScanClientIds } = require('./tokscaleClientMapping');

const MAX_CUSTOM_SCAN_PATHS = 64;
const MAX_CUSTOM_SCAN_PATHS_PER_CLIENT = 16;
const MAX_CUSTOM_SCAN_PATH_LENGTH = 4096;
const CUSTOM_SCAN_PATH_LIMIT_ERRORS = Object.freeze({
  GLOBAL: 'custom-scan-path-limit-global',
  PER_CLIENT: 'custom-scan-path-limit-per-client'
});
// Tokscale exposes extra roots for its recursive/file scanners. Fork-only
// clients are parsed outside that scanner, so they never see those roots. OpenCode's generic extra-root scanner
// covers only its legacy JSON storage; modern SQLite databases require the
// separate scanner.opencodeDbPaths setting, which TOKSCALE_EXTRA_DIRS cannot
// express. Cursor's scanner accepts only Tokscale's generated usage cache, not
// native Cursor session data, so an arbitrary user-selected Cursor data root is
// similarly misleading. Keep both controls hidden rather than accepting paths
// that appear healthy but contribute no usage. Token Monitor's Kilo row combines
// the `kilo` CLI database and `kilocode` extension sources; the former rejects
// extra roots, so persisted Kilo roots are forwarded to the latter.
// Goose selects one database from its fixed/env candidates; extra directories
// are ignored by the pinned scanner. Proma never offered extra roots while it
// was fork-only; offering them is a separate feature from moving its parser
// upstream, so they stay hidden.
const UNSUPPORTED_CUSTOM_SCAN_CLIENTS = new Set([
  ...FORK_ONLY_CLIENT_IDS,
  'opencode',
  'cursor',
  'goose',
  'proma'
]);
const CUSTOM_SCAN_CLIENT_IDS = Object.freeze(
  CLIENT_IDS.filter((id) => !UNSUPPORTED_CUSTOM_SCAN_CLIENTS.has(id))
);
const TOKSCALE_CLIENTS = new Set(CUSTOM_SCAN_CLIENT_IDS);
// Paths are keyed by tracked-client id, so a persisted object written before an
// id was renamed still carries the old key. The same aliases that migrate the
// saved client selection fold those keys onto their current id here; without
// them a renamed client's roots would be dropped silently on the next read.
const LEGACY_KEYS_BY_CLIENT = Object.entries(LEGACY_CLIENT_ID_ALIASES).reduce((keys, [legacy, id]) => {
  (keys[id] ||= []).push(legacy);
  return keys;
}, {});

function isAbsolutePath(value, platform = process.platform) {
  if (platform === 'win32') {
    return path.win32.isAbsolute(value) && (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value));
  }
  return path.posix.isAbsolute(value);
}

function validCustomScanPaths(value, options = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const platform = options.platform || process.platform;
  const allowedClients = options.allowedClients || TOKSCALE_CLIENTS;
  const result = {};
  for (const client of CLIENT_IDS) {
    if (!allowedClients.has(client)) continue;
    const rawPaths = [client, ...(LEGACY_KEYS_BY_CLIENT[client] || [])]
      .flatMap((key) => (Array.isArray(value[key]) ? value[key] : []));
    const paths = [];
    const seen = new Set();
    for (const rawPath of rawPaths) {
      const dir = typeof rawPath === 'string' ? rawPath.trim() : '';
      if (!dir || dir.length > MAX_CUSTOM_SCAN_PATH_LENGTH || !isAbsolutePath(dir, platform)) continue;
      // TOKSCALE_EXTRA_DIRS is comma-separated and has no escaping syntax.
      // Reject values the bundled CLI could split into a different source.
      if (dir.includes(',') || dir.includes('\0') || /[\r\n]/.test(dir)) continue;
      const key = platform === 'win32' ? dir.toLowerCase() : dir;
      if (seen.has(key)) continue;
      seen.add(key);
      paths.push(dir);
    }
    if (paths.length > 0) result[client] = paths;
  }
  return result;
}

function customScanPathLimitError(value, options = {}) {
  const pathsByClient = validCustomScanPaths(value, options);
  let total = 0;
  for (const paths of Object.values(pathsByClient)) {
    if (paths.length > MAX_CUSTOM_SCAN_PATHS_PER_CLIENT) {
      return CUSTOM_SCAN_PATH_LIMIT_ERRORS.PER_CLIENT;
    }
    total += paths.length;
  }
  return total > MAX_CUSTOM_SCAN_PATHS ? CUSTOM_SCAN_PATH_LIMIT_ERRORS.GLOBAL : '';
}

function normalizeCustomScanPaths(value, options = {}) {
  const pathsByClient = validCustomScanPaths(value, options);
  const result = {};
  let total = 0;
  // Catalog order makes the persisted object and usage fingerprint stable even
  // if the renderer or an imported settings file supplied keys in another order.
  for (const [client, rawPaths] of Object.entries(pathsByClient)) {
    const remaining = MAX_CUSTOM_SCAN_PATHS - total;
    if (remaining <= 0) break;
    const paths = rawPaths.slice(0, Math.min(MAX_CUSTOM_SCAN_PATHS_PER_CLIENT, remaining));
    if (paths.length > 0) result[client] = paths;
    total += paths.length;
  }
  return result;
}

function customScanPathEntries(value, options = {}) {
  const normalized = normalizeCustomScanPaths(value, options);
  return Object.entries(normalized).flatMap(([client, paths]) => (
    paths.map((dir) => ({ client, dir }))
  ));
}

// Stable key for the collector-anchor config fingerprint. Custom scan paths
// change which files Tokscale reads (through TOKSCALE_EXTRA_DIRS), so an anchor
// captured before a path was added must not be trusted for month/allTime. Empty
// when no paths are configured, so the fingerprint of the common no-paths case
// is unchanged and existing anchors stay valid across upgrade. normalizeCustomScanPaths
// already emits catalog-ordered keys and deduped paths, so JSON.stringify is
// deterministic for a given configuration.
function customScanPathsFingerprint(value, options = {}) {
  const normalized = normalizeCustomScanPaths(value, options);
  return Object.keys(normalized).length > 0 ? JSON.stringify(normalized) : '';
}

function tokscaleExtraDirsEnv(value, inherited = '', options = {}) {
  const entries = customScanPathEntries(value, options);
  const additions = entries.flatMap(({ client, dir }) =>
    suppressedCustomScanIds(client, dir, options).map(id => ({ id, dir }))
  );
  const profilePaths = profileOnlyAcpPaths(options.antigravityAcpPaths || [], { ...options, homeDir: options.home });
  for (const dir of profilePaths) {
    const target = canonicalDir(dir, options);
    if (additions.some(entry => entry.id === 'antigravity-cli' &&
      dirContains(canonicalDir(entry.dir, options), target, path.win32))) continue;
    if (!coveredByAntigravityExtension(target, options)) additions.push({ id: 'antigravity-cli', dir });
  }
  const orcaCodexHomes = Array.isArray(options.orcaCodexHomes) ? options.orcaCodexHomes : [];
  if (orcaCodexHomes.length > 0 && options.useEnvRoot !== false) {
    const mod = platformPath(options.platform || process.platform);
    const env = options.env || process.env;
    const configuredCodex = typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
      ? env.CODEX_HOME.trim()
      : '';
    const primaryCodex = canonicalDir(configuredCodex || mod.join(options.home || os.homedir(), '.codex'), options);
    const primaryCodexTranscriptRoots = [
      canonicalDir(mod.join(primaryCodex, 'sessions'), options),
      canonicalDir(mod.join(primaryCodex, 'archived_sessions'), options)
    ];
    const inheritedCodex = String(inherited || '').split(',').map((entry) => {
      const separator = entry.indexOf(':');
      return separator !== -1 && entry.slice(0, separator).trim() === 'codex'
        ? entry.slice(separator + 1).trim() : '';
    }).filter(Boolean).map((dir) => canonicalDir(dir, options));
    for (const rawDir of orcaCodexHomes) {
      const dir = typeof rawDir === 'string' ? rawDir.trim() : '';
      if (!dir || /[,\0\r\n]/.test(dir)) continue;
      const target = canonicalDir(dir, options);
      // Primary Codex scans only `<CODEX_HOME>/sessions` and `<CODEX_HOME>/archived_sessions`,
      // not arbitrary descendants, whereas extra-directory roots recurse.
      if (target === primaryCodex || primaryCodexTranscriptRoots.some(root => dirContains(root, target, mod))) continue;
      if (inheritedCodex.some(root => dirContains(root, target, mod))) continue;
      if (additions.some(entry => entry.id === 'codex' &&
        dirContains(canonicalDir(entry.dir, options), target, mod))) continue;
      additions.push({ id: 'codex', dir });
    }
  }
  return [String(inherited || '').trim(), ...additions.map(({ id, dir }) => `${id}:${dir}`)].filter(Boolean).join(',');
}

function platformPath(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function canonicalDir(dir, options = {}) {
  const platform = options.platform || process.platform;
  const mod = platformPath(platform);
  // realpathSync resolves on the host's actual filesystem, so only apply it when
  // the target platform is the host; a Windows path cannot be resolved here.
  let resolved = platform === process.platform
    ? (() => { try { return fs.realpathSync(dir); } catch { return dir; } })()
    : dir;
  resolved = mod.normalize(mod.resolve(resolved));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Tokscale walks every scan root recursively, so a root already covers any
// directory inside it. `..` needs the separator suffix: a child literally named
// `..cache` is still inside the root, while `..` alone or `../x` escapes it.
function dirContains(root, leaf, mod) {
  const rel = mod.relative(root, leaf);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${mod.sep}`) && !mod.isAbsolute(rel));
}

// The desktop watcher already covers Stable under the profile. Scan-path
// suppression also needs that root when Tokscale uses the same home.
function antigravityExtensionDirs(options, includeProfileStable) {
  const mod = platformPath(options.platform || process.platform);
  const profile = options.homeDir || os.homedir();
  const home = options.useEnvRoot === false ? profile : tokscaleHomeDir(options);
  const base = mod.join(home, '.gemini');
  const dirs = [];
  if (includeProfileStable || mod.relative(profile, home)) dirs.push(mod.join(base, 'antigravity', 'conversations'));
  for (const app of ['antigravity-ide', 'antigravity-insiders']) dirs.push(mod.join(base, app, 'conversations'));
  const configured = (options.env || process.env).GEMINI_CLI_HOME;
  if (options.useEnvRoot !== false && configured?.trim() && canonicalDir(configured, options) !== canonicalDir(base, options)) {
    for (const app of ['antigravity', 'antigravity-ide', 'antigravity-insiders']) {
      dirs.push(mod.join(configured, app, 'conversations'));
    }
  }
  return dirs;
}

function additionalAntigravityExtensionDirs(options = {}) {
  return antigravityExtensionDirs(options, false);
}

function coveredByAntigravityExtension(target, options) {
  const mod = platformPath(options.platform || process.platform);
  return antigravityExtensionDirs({ ...options, homeDir: options.home }, true)
    .some(root => dirContains(canonicalDir(root, options), target, mod));
}

// Persisted Antigravity roots may name the built-in extension directory: before
// the IDE extension source existed, that was the workaround for reading its
// generation databases through the CLI parser. The built-in scan now covers it,
// so the CLI leg is suppressed only when the built-in root already contains the
// custom one. The reverse containment must keep the leg: a custom root holding
// the extension directory may also hold databases elsewhere under it, and
// dropping the leg would silently lose that usage.
function suppressedCustomScanIds(client, dir, options = {}) {
  const ids = tokscaleCustomScanClientIds(client);
  if (client !== 'antigravity') return ids;
  const mod = platformPath(options.platform || process.platform);
  const target = canonicalDir(dir, options);
  const coveredByAcp = options.antigravityAcpPaths?.some(root => dirContains(canonicalDir(root, options), target, mod));
  if (!coveredByAcp && !coveredByAntigravityExtension(target, options)) return ids;
  return ids.filter((id) => id !== 'antigravity-cli');
}

module.exports = {
  additionalAntigravityExtensionDirs,
  CUSTOM_SCAN_PATH_LIMIT_ERRORS,
  CUSTOM_SCAN_CLIENT_IDS,
  MAX_CUSTOM_SCAN_PATHS,
  MAX_CUSTOM_SCAN_PATHS_PER_CLIENT,
  customScanPathLimitError,
  customScanPathEntries,
  customScanPathsFingerprint,
  normalizeCustomScanPaths,
  tokscaleExtraDirsEnv
};
