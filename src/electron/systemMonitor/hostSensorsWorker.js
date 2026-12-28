// @ts-check
'use strict';

const { parentPort } = require('node:worker_threads');

// Keep native queries and their cleanup on the same dedicated thread.
function openSensors() {
  if (process.platform === 'darwin') return require('./appleSensors.mts').appleSensors();
  const { linuxSensors, windowsSensors } = require('./hostSensors.mts');
  return process.platform === 'win32' ? windowsSensors() : { read: linuxSensors, close() {} };
}

const sensors = openSensors();
parentPort?.on('message', message => {
  if (message === 'dispose') {
    sensors.close();
    return void process.exit();
  }
  try {
    parentPort?.postMessage(sensors.read());
  } catch (error) {
    sensors.close();
    // Apple subscriptions cannot be reused after closing. PDH reopens on read.
    if (process.platform === 'darwin') throw error;
    parentPort?.postMessage(null);
  }
});
