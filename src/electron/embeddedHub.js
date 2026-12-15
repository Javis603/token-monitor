'use strict';

const { Worker } = require('node:worker_threads');
const path = require('node:path');

function createHub({ onFailure, dataFile: legacyFile, ...options }) {
  const worker = new Worker(require.resolve('./embeddedHubWorker'), {
    workerData: { ...options, dataFile: path.join(path.dirname(legacyFile), 'hub-devices.sqlite'), legacyFile }
  });
  const pending = new Map();
  const listeners = new Set();
  let sequence = 0;
  let failure;
  let started = false;
  let stopping;

  function fail(error) {
    if (failure) return;
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    if (started && !stopping) onFailure?.(error);
  }

  worker.once('error', fail);
  worker.once('exit', code => fail(new Error('Hub worker exited (' + code + ')')));
  worker.on('message', ({ id, result, error, stats, reason }) => {
    if (stats) {
      for (const listener of listeners) {
        try { listener(stats, reason); } catch (error) { console.error('[hub] stats listener failed:', error.message); }
      }
      return;
    }
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(Object.assign(new Error(error.message), error));
    else request.resolve(result);
  });

  function call(method, ...args) {
    if (failure || stopping) return Promise.reject(failure || new Error('Hub is stopping'));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      worker.postMessage({ id, method, args });
      pending.set(id, { resolve, reject });
    });
  }

  const methods = ['getStats', 'getDevices', 'getHistory', 'ingest', 'getSubscriptions', 'setSubscriptions',
    'getSyncContent', 'getSyncSettings', 'setSyncSettings', 'setSyncTitlePolicy', 'getProjectPages', 'readFixedRange'];
  return {
    ...Object.fromEntries(methods.map(method => [method, (...args) => call(method, ...args)])),
    async start() {
      try {
        const port = await call('start');
        if (failure) throw failure;
        started = true;
        return port;
      } catch (error) {
        await worker.terminate();
        throw error;
      }
    },
    onStats(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      listeners.clear();
      return stopping ||= call('stop').finally(() => worker.terminate());
    }
  };
}

module.exports = { createHub };
