import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { stopWorker } from './stopWorker.mts';
import { openMacHost } from '../../shared/system/mac.js';
import type { createSampler } from '../../shared/system/sampler.js';
import type { processTable } from './processTable.mts';
import type { ProcessIdentity } from './appNames.mts';
import type { hardware } from './device.mts';
import type { HostSensors } from './hostSensors.mts';

type Sampler = ReturnType<typeof createSampler>;
type Options = {
  needIo?: boolean;
  rows?: ProcessIdentity[];
  list?: ReturnType<Sampler['processList']>;
};
type Call = { resolve(value: never): void; reject(error: Error): void; deadline: NodeJS.Timeout };

const stoppingCounters = new Map<Worker, () => Promise<void>>();
const stoppingIdentity = new Map<Worker, () => Promise<void>>();

// The sampler, process table and host sensors run in samplerWorker.js. The
// worker starts on first use and ends on close or once no surface has read for
// idleMs, so a monitor that was shown and then hidden releases its memory. A
// crashed or stopped worker is replaced by the next call.
function workerClient(identityOnly: boolean, idleMs: number, onIdle?: () => void) {
  const stopping = identityOnly ? stoppingIdentity : stoppingCounters;
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let generation = 0;
  let next = 0;
  // A timed-out native lookup can still be running. Keep at most one
  // batch of each kind queued until it replies or the worker exits.
  const pendingMetadata = new Map<string, number>();
  const waiting = new Map<number, Call>();
  function fail(error: Error) {
    for (const call of waiting.values()) {
      clearTimeout(call.deadline);
      call.reject(error);
    }
    waiting.clear();
    pendingMetadata.clear();
  }
  function start() {
    let host: ReturnType<typeof openMacHost> | undefined;
    if (!identityOnly && process.platform === 'darwin') {
      try { host = openMacHost(); } catch { /* The worker can fall back to Node counters. */ }
    }
    let owned: Worker;
    try {
      owned = worker = new Worker(path.join(import.meta.dirname, 'samplerWorker.js'), {
        workerData: { identityOnly, macHost: host?.port ?? null }
      });
    } catch (error) {
      host?.close();
      throw error;
    }
    if (host) owned.once('exit', host.close);
    owned.unref();
    owned.on('message', ({id, result, error}: {id: number; result: never; error?: string}) => {
      for (const [method, current] of pendingMetadata) if (current === id) pendingMetadata.delete(method);
      const call = waiting.get(id);
      if (!call) return;
      clearTimeout(call.deadline);
      waiting.delete(id);
      if (error === undefined) call.resolve(result); else call.reject(Error(error));
    });
    const lost = (error: Error) => {
      if (worker !== owned) return;
      worker = undefined;
      fail(error);
    };
    owned.on('error', lost);
    owned.on('exit', () => lost(Error('sampler worker exited')));
    return owned;
  }
  function stop(error = Error('sampler closed')) {
    generation++;
    clearTimeout(idle);
    const owned = worker;
    worker = undefined;
    if (owned) stopWorker(owned, {method: 'close'}, stopping, waiting.size === 0);
    fail(error);
  }
  function rest() {
    if (waiting.size) idle = setTimeout(rest, idleMs).unref();
    else if (worker) { stop(); onIdle?.(); }
  }
  async function call<T>(method: string, options: Options = {}) {
    if (!worker && stopping.size) {
      const requested = generation;
      await Promise.all(Array.from(stopping.values(), wait => wait()));
      if (requested !== generation) throw Error('sampler closed');
      if (stopping.size) throw Error('previous sampler still stopping');
    }
    if (pendingMetadata.has(method)) throw Error('metadata busy');
    clearTimeout(idle);
    idle = setTimeout(rest, idleMs).unref();
    return new Promise<T>((resolve, reject) => {
      const id = ++next;
      // The OS can refuse a thread; such a call is not left waiting.
      try { (worker ?? start()).postMessage({id, method, ...options}); } catch (error) { return reject(error as Error); }
      // New requests reset the idle timer, but must not extend a pending read.
      // Missing artwork or a slow desktop index must not reset counter baselines.
      const metadata = identityOnly || method === 'iconKeys' || method === 'table' || method === 'hardware';
      if (metadata) pendingMetadata.set(method,id);
      const deadline = setTimeout(() => {
        if (!metadata) return stop(Error('sampler timed out'));
        waiting.delete(id);
        reject(Error(method + ' timed out'));
      }, method === 'iconKeys' ? 250 : 10000).unref();
      waiting.set(id, {resolve, reject, deadline});
    });
  }
  return { call, stop, stopRanking() { worker?.postMessage({method: 'stopRanking'}); } };
}

export function samplerClient({idleMs = 15000, onIdle}: {idleMs?: number; onIdle?: () => void} = {}) {
  const counters = workerClient(false, idleMs, onIdle);
  // Native process paths and executable version reads can block indefinitely.
  // Linux already uses async filesystem calls and can share the sampler.
  const identity = process.platform === 'darwin' || process.platform === 'win32'
    ? workerClient(true, idleMs) : counters;
  function stopIdentity() {
    if (identity !== counters) identity.stop();
  }
  // Table revisions span worker replacements, so a new worker's first table
  // cannot match the revision the Dashboard already holds.
  let revision = 0;
  async function table() {
    const list = identity === counters ? undefined : await counters.call<ReturnType<Sampler['processList']>>('processList');
    const result = await identity.call<Awaited<ReturnType<typeof processTable>>>('table', {list});
    return {...result, revision: ++revision};
  }
  return {
    sample: (_now?: number, needIo = true) => counters.call<ReturnType<Sampler['sample']>>('sample', {needIo}),
    iconKeys: (rows: ProcessIdentity[]) => identity.call<(string|undefined)[]>('iconKeys', {rows:rows.map(({pid,name,start})=>({pid,name,start}))}),
    rank: () => counters.call<ReturnType<Sampler['rank']>>('rank'),
    table,
    hardware: () => identity.call<Awaited<ReturnType<typeof hardware>>>('hardware'),
    // Windows PDH and driver sensor queries must not block counter sampling.
    sensors: () => identity.call<HostSensors | null>('sensors'),
    stopRanking() { counters.stopRanking(); stopIdentity(); },
    close() { counters.stop(); stopIdentity(); }
  };
}
