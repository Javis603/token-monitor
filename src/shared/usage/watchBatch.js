// @ts-check
'use strict';

// Empty target lists mean all clients. An event that cannot be attributed
// therefore stays pending until a scan covers every client.
function createWatchBatch() {
  /** @type {Set<string>} */
  const pending = new Set();
  let all = false;

  /** @param {string[]} clients */
  function record(clients) {
    if (!clients.length) all = true;
    else for (const client of clients) pending.add(client);
  }

  function hasActivity() {
    return all || pending.size > 0;
  }

  /** @param {string[]} [additional] */
  function targets(additional = []) {
    return all ? [] : [...new Set([...pending, ...additional])];
  }

  // Remove work at scan start so a later write to the same client survives.
  // Return whether this scan must restore work if it fails to publish.
  /** @param {string[]} clients */
  function claim(clients) {
    if (!clients.length) {
      const claimed = hasActivity();
      pending.clear();
      all = false;
      return claimed;
    }
    let claimed = false;
    for (const client of clients) {
      if (pending.delete(client)) claimed = true;
    }
    return claimed;
  }

  return { record, hasActivity, targets, claim };
}

module.exports = { createWatchBatch };
