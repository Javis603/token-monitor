// @ts-check
'use strict';

const { parentPort } = require('node:worker_threads');
const { createSampler } = require('../../shared/system/sampler');
const { processTable } = require('./processTable.mts');
const { appNames } = require('./appNames.mts');
const { hostSensorReader } = require('./sensors.mts');

// Readings, process enumeration, app names and host sensors are synchronous
// OS calls that take tens of milliseconds on Windows. Electron's main process
// routes every window's input and IPC, so they run here instead.
const sampler = createSampler();
/** @type {ReturnType<typeof appNames> | undefined} */
let names;
/** @type {ReturnType<typeof hostSensorReader> | undefined} */
let sensors;

/** @param {string} method */
function run(method) {
  if (method === 'sample') return sampler.sample();
  if (method === 'rank') return sampler.rank();
  if (method === 'sensors') return (sensors ??= hostSensorReader())();
  if (method === 'table') {
    const apps = names ??= appNames();
    // Naming is best effort; a process that exits mid-read keeps its own name.
    const attempt = (/** @type {() => string | undefined} */ read) => { try { return read(); } catch { return undefined; } };
    return processTable(sampler.processList(), pid => attempt(() => apps.bundle(pid)), (pid, name) => attempt(() => apps.name(pid, name)));
  }
  throw Error('unknown sampler method ' + method);
}

parentPort?.on('message', (/** @type {{id?: number, method: string}} */ { id, method }) => {
  if (method === 'stopRanking') return void sampler.stopRanking();
  try {
    parentPort?.postMessage({ id, result: run(method) });
  } catch (error) {
    parentPort?.postMessage({ id, error: String(error) });
  }
});
