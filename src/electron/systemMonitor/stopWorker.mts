import type { Worker } from 'node:worker_threads';

// Native reads and cleanup can outlive terminate(). Keep the guard across
// monitor toggles, separately for the sampler and the Apple sensor worker.
export function stopWorker(worker: Worker, message: 'dispose' | {method: 'close'}, stopping: Map<Worker, Promise<void>>, waitForCleanup = false) {
  // A reader can wait for normal cleanup, but never beyond the grace period.
  // Only exit removes the worker, even if termination was requested.
  const grace = new Promise<void>(resolve => {
    const deadline = setTimeout(() => {
      resolve();
      void worker.terminate();
    }, 2000).unref();
    worker.once('exit', () => {
      clearTimeout(deadline);
      stopping.delete(worker);
      resolve();
    });
  });
  stopping.set(worker, waitForCleanup ? grace : Promise.resolve());
  worker.postMessage(message);
}
