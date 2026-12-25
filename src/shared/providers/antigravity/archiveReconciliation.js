// @ts-check
'use strict';

const os = require('node:os');
const { openDb, resolveSqlite } = require('../../sqliteReadOnly');
const { discoverAntigravityAcpPaths } = require('./acpPaths');
const { MAX_RECORD_BYTES, SESSION_ID, parseGeneration, resolveConversationDbs } = require('./sessionDetail');

/** @typedef {{sessionId: string, totalTokens: number}} Observation */
/** @typedef {{total: number, responses: Map<string, number>}} Usage */

/**
 * Only gen_metadata is required. Never load step payloads or retain response IDs
 * in the archive. A partial read cannot prove that the whole session moved.
 * @param {string} file
 * @returns {Usage | null}
 */
function readUsage(file) {
  try {
    const db = openDb(file, resolveSqlite({}));
    try {
      /** @type {Map<string, number>} */
      const responses = new Map();
      let total = 0;
      const rows = db.prepare('SELECT CASE WHEN length(data) <= ? THEN data END AS data FROM gen_metadata ORDER BY idx');
      for (const { data } of rows.iterate(MAX_RECORD_BYTES)) {
        if (!(data instanceof Uint8Array)) return null;
        const generation = parseGeneration(data);
        if (!generation) continue;
        const { responseId, tokens } = generation;
        if (!responseId) return null;
        const previous = responses.get(responseId);
        if (previous !== undefined && previous !== tokens.total) return null;
        if (previous === undefined) total += tokens.total;
        responses.set(responseId, tokens.total);
      }
      return { total, responses };
    } finally {
      db.close();
    }
  } catch {
    // A deleted, locked or incompatible database leaves retention unchanged.
    return null;
  }
}

/** @param {string} [homeDir] */
function createAntigravityForkVerifier(homeDir) {
  const home = homeDir || os.homedir();
  const env = homeDir ? {} : process.env;
  const acpPaths = discoverAntigravityAcpPaths({ homeDir: home, env });
  /** @type {Map<string, Usage | null>} */
  const cache = new Map();
  /** @param {Observation} row @param {number} [carried] */
  function usage(row, carried = 0) {
    const id = row.sessionId;
    if (!cache.has(id)) {
      const files = resolveConversationDbs(id, home, env, acpPaths);
      cache.set(id, files.length === 1 ? readUsage(files[0]) : null);
    }
    const result = cache.get(id);
    return result?.total === row.totalTokens + carried ? result : null;
  }

  // The original watch already verified the shared responses. A later
  // report must account for the entire fork without the parent's carry.
  /** @param {Observation} fork */
  function isComplete(fork) {
    return usage(fork) !== null;
  }

  /**
   * Tokscale assigns a shared response to the first conversation in scan order.
   * A missing parent and a larger new session alone are not evidence of a fork.
   * @param {(Observation & {carried: number})[]} missing
   * @param {Observation[]} live
   */
  function resolveOwners(missing, live) {
    /** @type {Map<string, string>} */
    const owners = new Map();
    for (const parent of missing) {
      const original = usage(parent);
      if (!original) continue;
      candidates: for (const fork of live) {
        if (fork.sessionId >= parent.sessionId || fork.totalTokens + parent.carried < original.total) continue;
        const copy = usage(fork, parent.carried);
        if (!copy) continue;
        for (const [id, total] of original.responses) {
          if (copy.responses.get(id) !== total) continue candidates;
        }
        owners.set('antigravity:' + parent.sessionId, 'antigravity:' + fork.sessionId);
        break;
      }
    }
    return owners;
  }

  return { isComplete, resolveOwners };
}

/** @param {string} id @param {unknown} target */
function isAntigravityForkLink(id, target) {
  if (typeof target !== 'string' || !target.startsWith('antigravity:')) return false;
  const fork = target.slice('antigravity:'.length);
  return SESSION_ID.test(id) && SESSION_ID.test(fork) && fork < id;
}

module.exports = { createAntigravityForkVerifier, isAntigravityForkLink };
