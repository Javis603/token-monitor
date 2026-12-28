// @ts-check
'use strict';

const { once } = require('node:events');

// Start observing before the first read. Linux shares one worker for counters
// and device discovery, so a test must await its exit before the next starts.
/** @param {import('node:test').TestContext} t */
async function observeSampler(t) {
  const [worker] = await once(process, 'worker');
  worker.ref();
  t.after(() => worker.unref());
  return { exited: once(worker, 'exit', { signal: AbortSignal.timeout(15000) }) };
}

module.exports = { observeSampler };
