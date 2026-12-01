// @ts-check
'use strict';

const DSH_SESSION_LOG_NAMES = new Set(['session.jsonl', 'session.jsonl.zstd']);
// Matches DSH's `session.v<N>.jsonl[.zstd]` naming (v3+) without pulling the
// transcript decoder or compression stack into watch-policy processes.
const DSH_SESSION_LOG_PATTERN = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/;

/** @param {string} [name] */
function isDshSessionLogName(name) {
  const value = String(name || '');
  return DSH_SESSION_LOG_NAMES.has(value) || DSH_SESSION_LOG_PATTERN.test(value);
}

module.exports = {
  DSH_SESSION_LOG_NAMES,
  DSH_SESSION_LOG_PATTERN,
  isDshSessionLogName
};
