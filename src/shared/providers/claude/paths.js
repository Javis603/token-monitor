'use strict';

const path = require('node:path');
const { normalizeCustomScanPaths } = require('../../customScanPaths');
const { discoverKettuSources, isKettuProfile, kettuPathsFor } = require('../../kettuPaths');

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

// Further roots Tokscale reads Claude usage from: Kettu, custom scan paths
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
  const kettuPaths = options.kettuPaths ?? discoverKettuSources('claude', options).paths;
  const extra = [...configured, ...inherited].filter(dir => dir && !isKettuProfile('claude', dir, kettuPaths));
  extra.push(...kettuPathsFor('claude', { kettuPaths }));
  return [...new Set(extra.map((dir) => path.resolve(dir)))];
}

module.exports = { claudeExtraSessionRoots, claudeSessionRoots, resolveClaudeConfigDir };
