// @ts-check
'use strict';

// Read-only bridge for OMP's local rate-limit ledger. It reads only block
// metadata — never credential rows or secret material — and is used only when
// Alibaba's official CLI/Cookie sources are unavailable.

const os = require('node:os');
const path = require('node:path');
const { DatabaseSync: nodeDatabaseSync } = require('node:sqlite');

const ALIBABA_TOKEN_PLAN_PROVIDER_KEY = 'alibaba-token-plan';

/**
 * @typedef {object} OmpBlockReadOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} [dbPath]
 * @property {string} [homedir]
 * @property {number | (() => number)} [nowMs]
 * @property {number | (() => number)} [now]
 * @property {new (file: string, options?: object) => any} [DatabaseSync]
 */

function defaultOmpAgentDbPath(env = process.env, homedir = os.homedir()) {
  return env.TOKEN_MONITOR_OMP_AGENT_DB
    || path.join(homedir, '.omp', 'agent', 'agent.db');
}

/** @param {Record<string, any>} row */
function normalizeOmpBlock(row) {
  const blockedUntilMs = Number(row?.blocked_until_ms);
  if (!Number.isFinite(blockedUntilMs)) return null;
  return {
    credentialId: String(row?.credential_id || ''),
    providerKey: String(row?.provider_key || ''),
    blockScope: String(row?.block_scope || ''),
    blockedUntilMs,
    updatedAt: Number.isFinite(Number(row?.updated_at)) ? Number(row.updated_at) : null
  };
}

/** @param {number | (() => number) | undefined} input */
function nowMsFrom(input) {
  if (typeof input === 'function') return input();
  if (Number.isFinite(input)) return input;
  return Date.now();
}

/**
 * Return active Alibaba Token Plan blocks, furthest expiry first. Missing or
 * unreadable databases raise to the caller; the provider decides whether this
 * optional local source can be ignored.
 */
/** @param {OmpBlockReadOptions} [options] */
function readActiveAlibabaOmpBlocks(options = {}) {
  const env = options.env || process.env;
  const dbPath = options.dbPath || defaultOmpAgentDbPath(env, options.homedir || os.homedir());
  const nowMs = nowMsFrom(options.nowMs ?? options.now);
  const DatabaseSync = options.DatabaseSync || nodeDatabaseSync;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT credential_id, provider_key, block_scope, blocked_until_ms, updated_at
      FROM auth_credential_blocks
      WHERE (provider_key = ? OR provider_key LIKE ?)
        AND blocked_until_ms > ?
      ORDER BY blocked_until_ms DESC
    `).all(
      ALIBABA_TOKEN_PLAN_PROVIDER_KEY,
      `${ALIBABA_TOKEN_PLAN_PROVIDER_KEY}:%`,
      nowMs
    );
    return rows.map(normalizeOmpBlock).filter(Boolean);
  } finally {
    db.close();
  }
}

/** @param {OmpBlockReadOptions} [options] */
function latestActiveAlibabaOmpBlock(options = {}) {
  return readActiveAlibabaOmpBlocks(options)[0] || null;
}

module.exports = {
  ALIBABA_TOKEN_PLAN_PROVIDER_KEY,
  defaultOmpAgentDbPath,
  latestActiveAlibabaOmpBlock,
  readActiveAlibabaOmpBlocks
};
