// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const { conversationRoots, readUsageResponseIds, resolveConversationDbs } = require('./sessionDetail');

/** @param {string} dir */
function listNames(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
}

/**
 * @param {string[]} sessionIds
 * @param {string[]} liveSessionIds
 * @param {{ homeDir?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Map<string, string>}
 */
function resolveAntigravityForkParents(sessionIds, liveSessionIds, options = {}) {
  const home = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const parents = new Map();
  const roots = conversationRoots(home, env);
  const present = new Set(roots.flatMap(listNames).map(name => name.toLowerCase()));
  /** @param {string} sessionId */
  const conversationDbs = (sessionId) => present.has(`${sessionId}.db`.toLowerCase())
    ? resolveConversationDbs(sessionId, home, env, undefined, roots) : [];
  /** @type {Array<[string, Set<string>]> | undefined} */
  let live;
  for (const sessionId of sessionIds) {
    const copies = conversationDbs(sessionId).map(readUsageResponseIds);
    const responses = copies.flatMap(ids => ids ?? []);
    if (copies.includes(null) || !responses.length || responses.includes('')) continue;
    live ??= liveSessionIds.map(id => [id, new Set(conversationDbs(id)
      .flatMap(file => readUsageResponseIds(file) ?? []))]);
    const fork = live.find(([, held]) => responses.every(response => held.has(response)));
    if (fork) parents.set(sessionId, fork[0]);
  }
  return parents;
}

module.exports = { resolveAntigravityForkParents };
