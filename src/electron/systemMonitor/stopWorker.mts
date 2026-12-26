import type { Worker } from 'node:worker_threads';

// Native reads and cleanup can outlive terminate(). Keep the guard across
// monitor toggles, separately for the sampler and the Apple sensor worker.
export function stopWorker(worker: Worker, message: 'dispose' | {method: 'close'}, stopping: Map<Worker, () => Promise<void>>, waitForCleanup = false) {
  // A reader can wait for normal cleanup, but never beyond the grace period.
  // Only exit removes the worker, even if termination was requested.
  let deadline: NodeJS.Timeout;
  const grace = new Promise<void>(resolve => {
    deadline = setTimeout(() => {
      resolve();
      void worker.terminate();
    }, 2000).unref();
    worker.once('exit', () => {
      clearTimeout(deadline);
      stopping.delete(worker);
      resolve();
    });
  });
  stopping.set(worker, () => {
    if (!waitForCleanup) return Promise.resolve();
    // A pending restart needs a live handle until exit or the deadline.
    // Closing the monitor alone should not keep Node running.
    deadline.ref();
    return grace;
  });
  worker.postMessage(message);
}
