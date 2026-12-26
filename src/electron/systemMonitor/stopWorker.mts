import type { Worker } from 'node:worker_threads';

// Native reads and cleanup can outlive terminate(). Keep the guard across
// monitor toggles, separately for the sampler and the Apple sensor worker.
export function stopWorker(worker: Worker, message: 'dispose' | {method: 'close'}, stopping: Set<Worker>, waitForExit = true) {
  if (waitForExit) stopping.add(worker);
  // Let native resources close normally. A clean sampler can restart right
  // away unless cleanup itself runs past the grace period.
  const deadline = setTimeout(() => {
    stopping.add(worker);
    void worker.terminate();
  }, 2000).unref();
  worker.once('exit', () => {
    clearTimeout(deadline);
    stopping.delete(worker);
  });
  worker.postMessage(message);
}
