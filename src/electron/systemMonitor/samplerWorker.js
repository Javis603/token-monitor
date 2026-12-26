// @ts-check
'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createSampler, platform } = require('../../shared/system/sampler');
const { processTable } = require('./processTable.mts');
const { appNames } = require('./appNames.mts');
const { hostSensorReader } = require('./sensors.mts');

// Readings, process enumeration, app names and host sensors are synchronous
// OS calls that take tens of milliseconds on Windows. Electron's main process
// routes every window's input and IPC, so they run here instead.
const sampler = createSampler(platform(workerData.macHost));
/** @type {ReturnType<typeof appNames> | undefined} */
let names;
/** @type {ReturnType<typeof hostSensorReader> | undefined} */
let sensors;
// A table describes this worker's own ranking. A replacement worker, or one
// told to stop ranking, has no process list yet, which is not an empty table.
let ranked = false;

/** @param {string} method @param {boolean | undefined} needIo */
function run(method, needIo) {
  if (method === 'sample') return sampler.sample(undefined, needIo);
  if (method === 'rank') {
    const top = sampler.rank();
    ranked = true;
    return top;
  }
  if (method === 'sensors') return (sensors ??= hostSensorReader())();
  if (method === 'table') {
    if (!ranked) throw Error('no ranking');
    const apps = names ??= appNames();
    // Naming is best effort; a process that exits mid-read keeps its own name.
    const attempt = (/** @type {() => string | undefined} */ read) => { try { return read(); } catch { return undefined; } };
    return processTable(sampler.processList(), pid => attempt(() => apps.bundle(pid)), (pid, name) => attempt(() => apps.name(pid, name)));
  }
  throw Error('unknown sampler method ' + method);
}

parentPort?.on('message', (/** @type {{id?: number, method: string, needIo?: boolean}} */ { id, method, needIo }) => {
  if (method === 'close') {
    sampler.close();
    sensors?.close();
    return void process.exit();
  }
  if (method === 'stopRanking') {
    ranked = false;
    return void sampler.stopRanking();
  }
  try {
    parentPort?.postMessage({ id, result: run(method, needIo) });
  } catch (error) {
    parentPort?.postMessage({ id, error: String(error) });
  }
});
