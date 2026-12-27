'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeCustomScanPaths } = require('../../customScanPaths');
const { tokscaleHomeDir } = require('../../tokscaleConfig');

function nonBlank(value) {
  const text = String(value ?? '').trim();
  return text || '';
}

// Claude Code resolves both projects and transcript sessions from
// CLAUDE_CONFIG_DIR, falling back to ~/.claude. `useEnvRoots: false` is used
// for an explicit secondary home such as a WSL distro, where the scoped home
// must win over the host process environment.
function resolveClaudeConfigDir({ env, homeDir = '', useEnvRoots = true } = {}) {
  const configured = useEnvRoots ? nonBlank((env || process.env).CLAUDE_CONFIG_DIR) : '';
  return configured || path.join(homeDir, '.claude');
}

function claudeSessionRoots(options = {}) {
  const configDir = resolveClaudeConfigDir(options);
  return {
    projects: path.join(configDir, 'projects'),
    transcripts: path.join(configDir, 'transcripts')
  };
}

// Match tokscale-core's cc_mirror.rs. The Claude scan already includes these
// projects, so only local file lookups and watches need their paths.
function discoverClaudeMirrorProjects(options = {}) {
  const scoped = options.useEnvRoots === false;
  const home = scoped ? options.homeDir : tokscaleHomeDir(options);
  if (!home) return [];
  const root = path.join(home, '.cc-mirror');
  let variants;
  try { variants = fs.readdirSync(root); }
  catch (_) { return []; }
  const projects = new Set();
  for (const name of variants) {
    try {
      const variant = path.join(root, name);
      const file = path.join(variant, 'variant.json');
      if (scoped && !insideHome(home, file)) continue;
      if (!fs.statSync(file).isFile()) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      if (['name', 'provider', 'providerId', 'configDir'].some(key => data[key] != null && typeof data[key] !== 'string')) continue;
      const config = data.configDir?.trim() || 'config';
      const dir = config.startsWith('~/')
        ? path.resolve(home, config.slice(2), 'projects')
        : path.resolve(variant, config, 'projects');
      if (scoped && !insideHome(home, dir)) continue;
      if (fs.statSync(dir).isDirectory()) projects.add(dir);
    } catch (_) { /* An incomplete or unreadable variant does not invalidate its siblings. */ }
  }
  return [...projects].sort();
}

// A WSL or remote profile must never redirect a lookup into the host.
function insideHome(home, file) {
  const relative = path.relative(home, file);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return false;
  return fs.realpathSync.native(file).startsWith(fs.realpathSync.native(home) + path.sep);
}

// Further roots Tokscale reads Claude usage from: configured custom scan paths
// and inherited `claude:` entries in TOKSCALE_EXTRA_DIRS (for example a second
// CLAUDE_CONFIG_DIR). Session lookups walk them recursively after the primary
// roots, so both a config dir and its `projects/` directory work. Scoped homes
// use only their own CC Mirror profiles.
function claudeExtraSessionRoots(options = {}) {
  const mirrors = discoverClaudeMirrorProjects(options);
  if (options.useEnvRoots === false) return mirrors;
  const env = options.env || process.env;
  const configured = normalizeCustomScanPaths(options.customScanPaths).claude || [];
  const inherited = String(env.TOKSCALE_EXTRA_DIRS || '').split(',').map((entry) => {
    const separator = entry.indexOf(':');
    return separator !== -1 && entry.slice(0, separator).trim() === 'claude'
      ? entry.slice(separator + 1).trim() : '';
  });
  return [...new Set([...configured, ...inherited, ...mirrors].filter(Boolean).map((dir) => path.resolve(dir)))];
}

module.exports = { claudeExtraSessionRoots, claudeSessionRoots, discoverClaudeMirrorProjects, resolveClaudeConfigDir };
