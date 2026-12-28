// @ts-check
'use strict';

const { parentPort } = require('node:worker_threads');
const { linuxSensors, windowsSensors } = require('./hostSensors.mts');

// Driver and sysfs reads can block. Only this worker owns the PDH query.
const windows = process.platform === 'win32' ? windowsSensors() : null;
parentPort?.on('message', message => {
  if (message === 'dispose') {
    windows?.close();
    return void process.exit();
  }
  try {
    parentPort?.postMessage(windows ? windows.read() : linuxSensors());
  } catch {
    windows?.close();
    parentPort?.postMessage(null);
  }
});
