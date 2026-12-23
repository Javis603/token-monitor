// @ts-check
'use strict';

// Each configured Gateway key is its own account view. A fresh observation
// of one key cannot clear the last reading for another key.
/** @param {{accountKey?: string, status?: string}} row */
function preserveStaleAccount(row) {
  return Boolean(row.accountKey && row.status !== 'notConfigured' && row.status !== 'disabled');
}

module.exports = { preserveStaleAccount };
