// @ts-check
'use strict';

const { parentPort } = require('node:worker_threads');
const { appleSensors } = require('./appleSensors.mts');

// SMC and IOReport calls take roughly 15 ms per reading; keep them off the
// main process. A failure to load ends the worker and the readings stay absent.
const read = appleSensors();
parentPort?.on('message', message => {
  if (message === 'dispose') {
    read.dispose();
    process.exit();
  }
  const values = new Float64Array(9).fill(NaN);
  read(values);
  parentPort?.postMessage(values);
});
