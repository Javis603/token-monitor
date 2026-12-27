// @ts-check
'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createSampler, platform } = require('../../shared/system/sampler');
const { processTable } = require('./processTable.mts');
const { appNames } = require('./appNames.mts');
const { hostSensorReader } = require('./sensors.mts');

// Keep native process and sensor calls off Electron's main thread. Linux
// metadata reads also yield here so a slow filesystem cannot block samples.
const sampler = createSampler(platform(workerData.macHost));
/** @type {ReturnType<typeof appNames> | undefined} */
let names;
/** @type {ReturnType<typeof hostSensorReader> | undefined} */
let sensors;
// A table describes this worker's own ranking. A replacement worker, or one
// told to stop ranking, has no process list yet, which is not an empty table.
let ranked = false;

/** @typedef {{id?: number, method: string, needIo?: boolean, rows?: {pid:number,name?:string}[]}} Request */
/** @param {Request} request */
async function run({method, needIo, rows}) {
  if (method === 'sample') return sampler.sample(undefined, needIo);
  if (method === 'rank') {
    const top = sampler.rank();
    ranked = true;
    return top;
  }
  if (method === 'sensors') return (sensors ??= hostSensorReader())();
  // Reuse the process table's desktop index for both Dashboard and Dock icons.
  if (method === 'iconKeys' && rows) {
    const apps = names ??= appNames();
    return Promise.all(rows.map(async row => {
      try { return await apps.icon?.(row.pid, row.name); } catch { return undefined; }
    }));
  }
  if (method === 'table') {
    if (!ranked) throw Error('no ranking');
    const apps = names ??= appNames();
    return processTable(sampler.processList(), pid => {
      try { return apps.bundle(pid); } catch { return undefined; }
    }, async (pid, name) => {
      try { return await apps.name(pid, name); } catch { return undefined; }
    });
  }
  throw Error('unknown sampler method ' + method);
}

// The caller can abandon a metadata read before the filesystem responds.
// Don't queue more batches behind a stalled lookup.
const pendingMetadata = new Set();
parentPort?.on('message', async (/** @type {Request} */ request) => {
  const {id, method} = request;
  if (method === 'close') {
    sampler.close();
    sensors?.close();
    return void process.exit();
  }
  if (method === 'stopRanking') {
    ranked = false;
    return void sampler.stopRanking();
  }
  if (pendingMetadata.has(method)) return parentPort?.postMessage({id, error: 'metadata busy'});
  if (method === 'table' || method === 'iconKeys') pendingMetadata.add(method);
  try {
    parentPort?.postMessage({ id, result: await run(request) });
  } catch (error) {
    parentPort?.postMessage({ id, error: String(error) });
  } finally {
    pendingMetadata.delete(method);
  }
});
