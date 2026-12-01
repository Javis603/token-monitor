// @ts-check
'use strict';

const os = require('node:os');
const path = require('node:path');
const { antigravityCliDataDir } = require('../../clientSources');
const { discoverAntigravityAcpPaths } = require('./acpPaths');

// tokscale's antigravity sync reads the IDE's native session roots under
// ~/.gemini/; when none exist there is nothing to sync, so don't spawn at all.
const ANTIGRAVITY_DATA_ROOTS = ['antigravity', 'antigravity-ide', 'antigravity-backup'];

/** @param {string} [home] */
function antigravityDataRoots(home = os.homedir()) {
  return ANTIGRAVITY_DATA_ROOTS.map((name) => path.join(home, '.gemini', name));
}

/** @param {{ home?: string, env?: NodeJS.ProcessEnv, useEnvRoot?: boolean, antigravityAcpPaths?: string[] }} [options] */
function antigravityConversationSummaryCandidates({ home = os.homedir(), env = process.env, useEnvRoot = true, antigravityAcpPaths } = {}) {
  const candidates = [];
  const explicit = typeof env.ANTIGRAVITY_HOME === 'string' ? env.ANTIGRAVITY_HOME.trim() : '';
  if (explicit) {
    candidates.push(path.join(explicit, 'conversation_summaries.db'));
  }
  const explicitData = typeof env.ANTIGRAVITY_DATA_DIR === 'string' ? env.ANTIGRAVITY_DATA_DIR.trim() : '';
  if (explicitData) {
    candidates.push(path.join(explicitData, 'conversation_summaries.db'));
  }
  for (const root of antigravityDataRoots(home)) {
    candidates.push(path.join(root, 'conversation_summaries.db'));
  }
  candidates.push(path.join(path.dirname(antigravityCliDataDir({ homeDir: home, env })), 'conversation_summaries.db'));
  const acpDirs = Array.isArray(antigravityAcpPaths)
    ? antigravityAcpPaths
    : discoverAntigravityAcpPaths({ homeDir: home, env, useEnvRoot });
  for (const dir of acpDirs) {
    candidates.push(path.join(path.dirname(dir), 'conversation_summaries.db'));
  }
  return [...new Set(candidates)];
}

module.exports = {
  ANTIGRAVITY_DATA_ROOTS,
  antigravityConversationSummaryCandidates,
  antigravityDataRoots
};
