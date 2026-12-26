import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { createSampler } from '../../shared/system/sampler.js';
import type { processTable } from './processTable.mts';
import type { HostSensors } from './hostSensors.mts';

type Sampler = ReturnType<typeof createSampler>;
type Call = { resolve(value: never): void; reject(error: Error): void; deadline: NodeJS.Timeout };

// Toggling monitoring creates a new client, but a native read can outlive
// terminate(). Only the old worker's exit permits a replacement in this process.
let stopping: Worker | undefined;

// The sampler, process table and host sensors run in samplerWorker.js. The
// worker starts on first use and ends on close or once no surface has read for
// idleMs, so a monitor that was shown and then hidden releases its memory. A
// crashed or stopped worker is replaced by the next call.
export function samplerClient({idleMs = 15000, onIdle = () => {}}: {idleMs?: number; onIdle?: () => void} = {}) {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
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
    const owned: Worker = worker = new Worker(path.join(import.meta.dirname, 'samplerWorker.js'));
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
    owned.on('exit', () => {
      if (stopping === owned) stopping = undefined;
      lost(Error('sampler worker exited'));
    });
    return owned;
  }
  function stop(error = Error('sampler closed')) {
    clearTimeout(idle);
    const owned = worker;
    worker = undefined;
    if (owned && waiting.size) stopping = owned;
    fail(error);
    if (!owned) return;
    // Terminating a thread skips its cleanup, so let the worker close its
    // Windows PDH queries first; terminate it if it does not exit.
    owned.postMessage({method: 'close'});
    setTimeout(() => void owned.terminate(), 2000).unref();
  }
  function rest() {
    if (waiting.size) idle = setTimeout(rest, idleMs).unref();
    else if (worker) { stop(); onIdle(); }
  }
  function call<T>(method: string, needIo?: boolean) {
    if (stopping) return Promise.reject<T>(Error('previous sampler still stopping'));
    clearTimeout(idle);
    idle = setTimeout(rest, idleMs).unref();
    return new Promise<T>((resolve, reject) => {
      const id = ++next;
      // The OS can refuse a thread; such a call is not left waiting.
      try { (worker ?? start()).postMessage({id, method, ...(needIo === undefined ? {} : {needIo})}); } catch (error) { return reject(error as Error); }
      // New requests reset the idle timer, but must not extend a pending read.
      const deadline = setTimeout(() => {
        stop(Error('sampler timed out'));
      }, 10000).unref();
      waiting.set(id, {resolve, reject, deadline});
    });
  }
  return {
    sample: (_now?: number, needIo = true) => call<ReturnType<Sampler['sample']>>('sample', needIo),
    rank: () => call<ReturnType<Sampler['rank']>>('rank'),
    table: () => call<ReturnType<typeof processTable>>('table').then(table => ({...table, revision: ++revision})),
    sensors: () => call<HostSensors | null>('sensors'),
    stopRanking() { worker?.postMessage({method: 'stopRanking'}); },
    close: stop
  };
}
