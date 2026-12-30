'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeCustomScanPaths } = require('./customScanPaths');
const { claudeExtraSessionRoots, claudeSessionRoots } = require('./providers/claude/paths');
const { codebuddyProjectsRoot } = require('./providers/codebuddy/paths');
const { resolvePiSessionsDir } = require('./providers/pi/paths');
const { resolveOmpSessionsDir } = require('./providers/omp/paths');
const { findOmpSubagentSessionFile } = require('./providers/omp/subagents');
const { resolveSenpiSessionsDirs } = require('./providers/senpi/paths');
const { findSubagentSessionFile } = require('./providers/codebuddy/subagents');
const { discoverOrcaCodexHomes } = require('./providers/antigravity/acpPaths');

// 5.5 moved the WorkBuddy home to ~/.workbuddy-ai and tokscale still scans
// both, so a session reported from either root resolves from either.
function workbuddyProjectsRoots(home) {
  return [path.join(home, '.workbuddy', 'projects'), path.join(home, '.workbuddy-ai', 'projects')];
}

function isSafeSessionId(sessionId) {
  const id = String(sessionId || '');
  if (!id || id === '.' || id === '..') return false;
  if (id.includes('\0')) return false;
  // A single path segment only — separators would let path.join walk out.
  if (/[\\/]/.test(id)) return false;
  return path.basename(id) === id;
}

function isPathInside(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function findSessionFiles(root, sessionIds, { maxDepth = Infinity, maxEntries = Infinity, skipDirectories, onFile } = {}) {
  const wanted = new Set();
  for (const sessionId of sessionIds) {
    if (!isSafeSessionId(sessionId)) continue;
    wanted.add(`${sessionId}.jsonl`);
  }
  const found = new Map();
  if (wanted.size === 0) return found;

  let entriesLeft = maxEntries;
  function walk(dir, depth) {
    if (depth > maxDepth || entriesLeft <= 0) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (wanted.size === 0 || entriesLeft-- <= 0) return;
      if (entry.isDirectory()) {
        if (!skipDirectories?.has(entry.name)) walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        onFile?.(dir, entry.name);
        if (wanted.delete(entry.name)) found.set(entry.name.slice(0, -'.jsonl'.length), path.join(dir, entry.name));
      }
    }
  }

  walk(root, 0);
  return found;
}

const CLAUDE_EXTRA_WALK_OPTIONS = {
  maxDepth: 32,
  maxEntries: 100_000,
  skipDirectories: new Set(['subagents', 'model-calls'])
};

function findClaudeExtraSessionFiles(root, sessionIds) {
  return findSessionFiles(root, sessionIds, CLAUDE_EXTRA_WALK_OPTIONS);
}

// Pi and OMP name transcripts `<ISO-timestamp>_<sessionId>.jsonl`, so the id
// is a filename suffix rather than the whole basename matched by findSessionFiles.
function findTimestampedSessionFiles(root, sessionIds) {
  const wanted = new Map();
  for (const sessionId of sessionIds) {
    if (isSafeSessionId(sessionId)) wanted.set(`${sessionId}.jsonl`, sessionId);
  }
  const found = new Map();
  if (wanted.size === 0) return found;

  function walk(dir) {
    if (found.size >= wanted.size) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (found.size >= wanted.size) return;
      const nextPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(nextPath);
      } else if (entry.isFile()) {
        for (const [filename, sessionId] of wanted) {
          if (entry.name === filename || entry.name.endsWith(`_${filename}`)) {
            found.set(sessionId, nextPath);
            break;
          }
        }
      }
    }
  }

  walk(root);
  return found;
}

function codexHomeDir({ homeDir, env, useEnvRoot } = {}) {
  const configured = useEnvRoot !== false ? String((env || process.env).CODEX_HOME || '').trim() : '';
  return configured ? path.resolve(configured) : path.join(homeDir || os.homedir(), '.codex');
}

// Metadata and detail lookups use the same home order. An explicitly scoped
// lookup (WSL or a remote mirror) never inherits the host's additional homes.
function codexSessionHomes(options = {}) {
  const primary = options.codexHome || codexHomeDir(options);
  if (options.useEnvRoot === false) return [primary];
  const env = options.env || process.env;
  const configured = normalizeCustomScanPaths(options.customScanPaths).codex || [];
  const inherited = String(env.TOKSCALE_EXTRA_DIRS || '').split(',').map((entry) => {
    const separator = entry.indexOf(':');
    return separator !== -1 && entry.slice(0, separator).trim() === 'codex'
      ? entry.slice(separator + 1).trim() : '';
  });
  const orca = discoverOrcaCodexHomes({ homeDir: options.homeDir, env, platform: options.platform });
  const extra = [...configured, ...inherited, ...orca].filter(Boolean).map((dir) => path.resolve(dir));
  return [...new Set([primary, ...extra])];
}

function preferredCodexSessionFile(file) {
  const plain = String(file).replace(/\.jsonl\.zst$/, '.jsonl');
  if (!plain.endsWith('.jsonl')) return '';
  for (const candidate of [plain, `${plain}.zst`]) {
    try {
      const stat = candidate.endsWith('.zst') ? fs.lstatSync(candidate) : fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch (_) { /* Try the sibling. */ }
  }
  return '';
}

// Both spellings share the accounting key. Plain JSONL wins deterministically
// across roots; within one spelling, live sessions precede archived sessions.
function findCodexSessionFiles(codexHome, sessionIds) {
  const wanted = new Set([...sessionIds].filter(isSafeSessionId));
  const found = new Map();
  const ranks = new Map();
  let entriesLeft = 100_000;
  function walk(dir, rootRank, depth = 0) {
    if (depth > 32 || entriesLeft <= 0 || (found.size === wanted.size && [...ranks.values()].every(rank => rank === 0))) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (--entriesLeft < 0) return;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file, rootRank, depth + 1);
      else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) {
        const id = entry.name.replace(/\.jsonl(?:\.zst)?$/, '');
        const rank = (entry.name.endsWith('.zst') ? 2 : 0) + rootRank;
        if (wanted.has(id) && (!found.has(id) || rank < ranks.get(id))) {
          found.set(id, file);
          ranks.set(id, rank);
        }
      }
    }
  }
  if (wanted.size) {
    walk(path.join(codexHome, 'sessions'), 0);
    walk(path.join(codexHome, 'archived_sessions'), 1);
  }
  return found;
}

function codexSessionFile(home, sessionId, options = {}) {
  if (!isSafeSessionId(sessionId)) return '';
  const match = String(sessionId).match(/^rollout-(\d{4})-(\d{2})-(\d{2})T/);
  if (!match) return '';
  const codexHome = options.codexHome || codexHomeDir({ homeDir: home, env: options.env, useEnvRoot: options.useEnvRoots });
  const sessionsRoot = path.join(codexHome, 'sessions');
  const filePath = path.join(sessionsRoot, match[1], match[2], match[3], `${sessionId}.jsonl`);
  if (!isPathInside(sessionsRoot, filePath)) return '';
  const archivedRoot = path.join(codexHome, 'archived_sessions');
  const archived = path.join(archivedRoot, match[1], match[2], match[3], `${sessionId}.jsonl`);
  const flatArchived = path.join(archivedRoot, `${sessionId}.jsonl`);
  for (const suffix of ['', '.zst']) for (const candidate of [filePath, archived, flatArchived]) {
    try {
      const stat = suffix ? fs.lstatSync(candidate + suffix) : fs.statSync(candidate);
      if (stat.isFile()) return candidate + suffix;
    } catch (_) { /* Try the next location. */ }
  }
  return '';
}

function resolveSessionFile(client, sessionId, home, options = {}) {
  const id = String(sessionId || '');
  if (!isSafeSessionId(id)) return '';
  if (client === 'claude') {
    const { projects, transcripts } = claudeSessionRoots({
      homeDir: home,
      env: options.env,
      useEnvRoots: options.useEnvRoots
    });
    const extraRoots = claudeExtraSessionRoots({
      env: options.env,
      useEnvRoots: options.useEnvRoots,
      customScanPaths: options.customScanPaths
    });
    for (const root of [projects, transcripts]) {
      const file = findSessionFiles(root, [id]).get(id);
      if (file) return file;
    }
    for (const root of extraRoots) {
      const file = findClaudeExtraSessionFiles(root, [id]).get(id);
      if (file) return file;
    }
    return '';
  }
  if (client === 'codebuddy') {
    const projectsRoot = codebuddyProjectsRoot({ homeDir: home });
    // A sub-agent conversation is the scan's own reported session, but its file
    // is named after the agent id, so the name-based lookup cannot find it. The
    // fallback reads the first record of each sub-agent transcript and runs only
    // when the session's own file is absent — a parent session always resolves
    // to its own transcript. The collector's per-tick path has its own bounded
    // lookup in the same module. Sub-agent usage stays the scan's
    // separate sessions; nothing here merges it into the parent.
    return findSessionFiles(projectsRoot, [id]).get(id)
      || findSubagentSessionFile(projectsRoot, id, { fs: options.fs })
      || '';
  }
  if (client === 'workbuddy') {
    const roots = workbuddyProjectsRoots(home);
    for (const root of roots) {
      const found = findSessionFiles(root, [id]).get(id);
      if (found) return found;
    }
    for (const root of roots) {
      const found = findSubagentSessionFile(root, id, { fs: options.fs });
      if (found) return found;
    }
    return '';
  }
  if (client === 'codex') {
    const homes = codexSessionHomes({
      homeDir: home, env: options.env, useEnvRoot: options.useEnvRoots,
      codexHome: options.codexHome, customScanPaths: options.customScanPaths
    });
    for (const codexHome of homes) {
      const file = codexSessionFile(home, id, { codexHome }) || findCodexSessionFiles(codexHome, [id]).get(id);
      if (file) return file;
    }
    return '';
  }
  if (client === 'pi') {
    const sessionsDir = resolvePiSessionsDir({ homeDir: home });
    return findTimestampedSessionFiles(sessionsDir, [id]).get(id) || '';
  }
  if (client === 'omp') {
    const sessionsDir = resolveOmpSessionsDir({ homeDir: home });
    return findTimestampedSessionFiles(sessionsDir, [id]).get(id)
      || findOmpSubagentSessionFile(sessionsDir, id, { fs: options.fs })
      || '';
  }
  if (client === 'senpi') {
    for (const sessionsDir of resolveSenpiSessionsDirs({
      homeDir: home,
      env: options.env,
      useEnvRoots: options.useEnvRoots
    })) {
      const found = findTimestampedSessionFiles(sessionsDir, [id]).get(id);
      if (found) return found;
    }
    return '';
  }
  return '';
}

module.exports = { findSessionFiles, findClaudeExtraSessionFiles, findTimestampedSessionFiles, findCodexSessionFiles, preferredCodexSessionFile, codexSessionFile, codexHomeDir, codexSessionHomes, resolveSessionFile, isSafeSessionId };
