import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { stopWorker } from './stopWorker.mts';
import type { HostSensors } from './hostSensors.mts';

export function sensorValues(values: Float64Array) {
  const [fast, efficient, gpu, cpuTemp, gpuTemp, cpuPower, gpuPower, fastGHz, efficientGHz] = values;
  return {
    fast: fast || null, efficient: efficient || null, gpuCores: gpu || null,
    fastGHz: fastGHz > 0 ? fastGHz : null, efficientGHz: efficientGHz > 0 ? efficientGHz : null,
    cpuTemp: Number.isFinite(cpuTemp) ? cpuTemp : null,
    gpuTemp: Number.isFinite(gpuTemp) ? gpuTemp : null,
    cpuPower: cpuPower > 0 ? cpuPower : null,
    gpuPower: Number.isFinite(gpuPower) ? gpuPower : null
  };
}

const stopping = new Map<Worker, () => Promise<void>>();

// Only the local Dashboard requests sensors. Poll from existing reads so
// switching tabs or pausing needs no timer or separate subscription loop. The
// worker exits when the Dashboard stops reading.
export function sensorReader() {
  const apple = process.platform === 'darwin' && process.arch === 'arm64';
  if (!apple && process.platform !== 'win32' && process.platform !== 'linux') {
    return Object.assign(() => null, { close() {} });
  }
  const script = apple ? 'appleSensorsWorker.js' : 'hostSensorsWorker.js';
  let sample: ReturnType<typeof sensorValues> | HostSensors | null = null;
  let started = -Infinity;
  let busy = false;
  let worker: Worker | null | undefined;
  let idle: NodeJS.Timeout | undefined;
  function stop() {
    if (worker) stopWorker(worker, 'dispose', stopping);
    worker = undefined;
    sample = null;
    busy = false;
    started = -Infinity;
  }
  const read = () => {
    if (!worker && stopping.size) return null;
    const now = performance.now();
    if (now - started > 10000) sample = null;
    if (worker !== null && !busy && now - started >= 2850) {
      busy = true;
      started = now;
      if (!worker) {
        let owned: Worker;
        try { owned = new Worker(path.join(import.meta.dirname, script)); } catch {
          busy = false; // The OS refused a thread; the next read tries again.
          return sample;
        }
        worker = owned;
        owned.unref();
        owned.on('message', (values: Float64Array | HostSensors | null) => {
          if (worker !== owned) return;
          sample = values instanceof Float64Array ? sensorValues(values) : values;
          if (values === null) started = performance.now() + 60000; // Back off after a native query failure.
          busy = false;
        });
        owned.once('error', () => {
          if (worker !== owned) return;
          worker = null; // The platform sensor interfaces are unavailable.
          sample = null;
        });
      }
      worker.postMessage(null);
    }
    clearTimeout(idle);
    if (worker) idle = setTimeout(stop, 15000).unref();
    return sample;
  };
  return Object.assign(read, { close() { clearTimeout(idle); stop(); } });
}
