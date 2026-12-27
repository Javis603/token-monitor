import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { stopWorker } from './stopWorker.mts';
import { openMacHost } from '../../shared/system/mac.js';
import type { createSampler } from '../../shared/system/sampler.js';
import type { processTable } from './processTable.mts';
import type { HostSensors } from './hostSensors.mts';

type Sampler = ReturnType<typeof createSampler>;
type Call = { resolve(value: never): void; reject(error: Error): void; deadline: NodeJS.Timeout };

const stopping = new Map<Worker, () => Promise<void>>();

// The sampler, process table and host sensors run in samplerWorker.js. The
// worker starts on first use and ends on close or once no surface has read for
// idleMs, so a monitor that was shown and then hidden releases its memory. A
// crashed or stopped worker is replaced by the next call.
export function samplerClient({idleMs = 15000, onIdle = () => {}}: {idleMs?: number; onIdle?: () => void} = {}) {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let generation = 0;
  let next = 0;
  // Table revisions span worker replacements, so a new worker's first table
  // cannot match the revision the Dashboard already holds.
  let revision = 0;
  const waiting = new Map<number, Call>();
  function fail(error: Error) {
    for (const call of waiting.values()) {
      clearTimeout(call.deadline);
      call.reject(error);
    }
    waiting.clear();
  }
  function start() {
    let host: ReturnType<typeof openMacHost> | undefined;
    if (process.platform === 'darwin') {
      try { host = openMacHost(); } catch { /* The worker can fall back to Node counters. */ }
    }
    let owned: Worker;
    try {
      owned = worker = new Worker(path.join(import.meta.dirname, 'samplerWorker.js'), {
        workerData: { macHost: host?.port ?? null }
      });
    } catch (error) {
      host?.close();
      throw error;
    }
    if (host) owned.once('exit', host.close);
    owned.unref();
    owned.on('message', ({id, result, error}: {id: number; result: never; error?: string}) => {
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
    else if (worker) { stop(); onIdle(); }
  }
  async function call<T>(method: string, options: {needIo?: boolean; rows?: {pid:number; name?:string}[]} = {}) {
    if (!worker && stopping.size) {
      const requested = generation;
      await Promise.all(Array.from(stopping.values(), wait => wait()));
      if (requested !== generation) throw Error('sampler closed');
      if (stopping.size) throw Error('previous sampler still stopping');
    }
    clearTimeout(idle);
    idle = setTimeout(rest, idleMs).unref();
    return new Promise<T>((resolve, reject) => {
      const id = ++next;
      // The OS can refuse a thread; such a call is not left waiting.
      try { (worker ?? start()).postMessage({id, method, ...options}); } catch (error) { return reject(error as Error); }
      // New requests reset the idle timer, but must not extend a pending read.
      // Missing artwork or a slow desktop index must not reset counter baselines.
      const metadata = method === 'iconKeys' || method === 'table';
      const deadline = setTimeout(() => {
        if (!metadata) return stop(Error('sampler timed out'));
        waiting.delete(id);
        reject(Error(method + ' timed out'));
      }, method === 'iconKeys' ? 250 : 10000).unref();
      waiting.set(id, {resolve, reject, deadline});
    });
  }
  return {
    sample: (_now?: number, needIo = true) => call<ReturnType<Sampler['sample']>>('sample', {needIo}),
    iconKeys: (rows: {pid:number; name?:string}[]) => call<(string|undefined)[]>('iconKeys', {rows:rows.map(({pid,name})=>({pid,name}))}),
    rank: () => call<ReturnType<Sampler['rank']>>('rank'),
    table: () => call<Awaited<ReturnType<typeof processTable>>>('table').then(table => ({...table, revision: ++revision})),
    sensors: () => call<HostSensors | null>('sensors'),
    stopRanking() { worker?.postMessage({method: 'stopRanking'}); },
    close: stop
  };
}
