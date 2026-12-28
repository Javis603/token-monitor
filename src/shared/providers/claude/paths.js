'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeCustomScanPaths } = require('../../customScanPaths');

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

// Further roots Tokscale reads Claude usage from: configured custom scan paths
// and inherited `claude:` entries in TOKSCALE_EXTRA_DIRS (for example a second
// CLAUDE_CONFIG_DIR). Session lookups walk them recursively after the primary
// roots, so both a config dir and its `projects/` directory work. Scoped homes
// (WSL, remote mirrors) describe another machine and never use them.
function claudeExtraSessionRoots(options = {}) {
  if (options.useEnvRoots === false) return [];
  const env = options.env || process.env;
  const configured = normalizeCustomScanPaths(options.customScanPaths).claude || [];
  const inherited = String(env.TOKSCALE_EXTRA_DIRS || '').split(',').map((entry) => {
    const separator = entry.indexOf(':');
    return separator !== -1 && entry.slice(0, separator).trim() === 'claude'
      ? entry.slice(separator + 1).trim() : '';
  });
  return [...new Set([...configured, ...inherited].filter(Boolean).map((dir) => path.resolve(dir)))];
}

// Every profile whose live registry can describe a session here: the primary
// config dir, then each extra root. An extra root may name a config dir or its
// `projects/`; the registry is a sibling of the latter. A config dir can itself
// be named `projects`, and then it holds its own registry. The path is used as
// written, because a second profile can link `projects/` to the primary one
// while keeping its own registry.
function claudeConfigDirs(options = {}) {
  const lane = (options.platform || process.platform) === 'win32' ? /^(projects|transcripts)$/i : /^(projects|transcripts)$/;
  const isLane = (dir) => lane.test(path.basename(dir)) && !fs.existsSync(path.join(dir, 'sessions'));
  const extra = claudeExtraSessionRoots(options).map((dir) => (isLane(dir) ? path.dirname(dir) : dir));
  return [...new Set([path.resolve(resolveClaudeConfigDir(options)), ...extra])];
}

module.exports = { claudeConfigDirs, claudeExtraSessionRoots, claudeSessionRoots, resolveClaudeConfigDir };
