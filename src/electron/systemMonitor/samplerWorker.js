// @ts-check
'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createSampler, platform } = require('../../shared/system/sampler');
const { processTable } = require('./processTable.mts');
const { appNames } = require('./appNames.mts');
const { hostSensorReader } = require('./sensors.mts');

// Keep native process and sensor calls off Electron's main thread. Linux
// metadata reads also yield here so a slow filesystem cannot block samples.
const sampler = workerData.identityOnly ? null : createSampler(platform(workerData.macHost));
/** @type {ReturnType<typeof appNames> | undefined} */
let names;
/** @type {ReturnType<typeof hostSensorReader> | undefined} */
let sensors;
/** @typedef {ReturnType<ReturnType<typeof createSampler>['processList']>} ProcessList */
/** @typedef {{id?: number, method: string, list?: ProcessList, needIo?: boolean, rows?: import('./appNames.mts').ProcessIdentity[]}} Request */
// A replacement sampler, or one told to stop ranking, has no process
// list yet. That is distinct from a successful but empty table.
let ranked = false;
function processList() {
  if (!sampler || !ranked) throw Error('no ranking');
  return sampler.processList();
}

/** @param {Request} request */
async function run({method, needIo, rows, list}) {
  if (sampler && method === 'sample') return sampler.sample(undefined, needIo);
  if (sampler && method === 'rank') {
    const top = sampler.rank();
    ranked = true;
    return top;
  }
  if (method === 'processList') return processList();
  if (method === 'hardware') return require('./device.mts').hardware();
  if (method === 'sensors') return (sensors ??= hostSensorReader())();
  // Reuse the process table's desktop index for both Dashboard and Dock icons.
  if (method === 'iconKeys' && rows) {
    const apps = names ??= appNames();
    return Promise.all(rows.map(async row => {
      try { return await apps.icon?.(row); } catch { return undefined; }
    }));
  }
  if (method === 'table') {
    const processes = list ?? processList();
    const apps = names ??= appNames();
    return processTable(processes, row => {
      try { return apps.bundle(row); } catch { return undefined; }
    }, async row => {
      try { return await apps.name(row); } catch { return undefined; }
    });
  }
  throw Error('unknown sampler method ' + method);
}

parentPort?.on('message', async (/** @type {Request} */ request) => {
  const {id, method} = request;
  if (method === 'close') {
    sampler?.close();
    sensors?.close();
    return void process.exit();
  }
  if (method === 'stopRanking') {
    ranked = false;
    return void sampler?.stopRanking();
  }
  try {
    parentPort?.postMessage({ id, result: await run(request) });
  } catch (error) {
    parentPort?.postMessage({ id, error: String(error) });
  }
});
