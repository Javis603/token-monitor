import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { linuxSensors, windowsSensors, type HostSensors } from './hostSensors.mts';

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

// Only the local Dashboard requests sensors. Poll from existing reads so
// switching tabs or pausing needs no timer or separate subscription loop. The
// worker exits when the Dashboard stops reading.
export function sensorReader() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return Object.assign(() => null, { close() {} });
  let sample: ReturnType<typeof sensorValues> | null = null;
  let started = -Infinity;
  let busy = false;
  let worker: Worker | null | undefined;
  let idle: NodeJS.Timeout | undefined;
  function stop() {
    // Let the worker release its CoreFoundation objects; terminate if it hangs.
    const owned = worker;
    if (owned) {
      owned.postMessage('dispose');
      setTimeout(() => void owned.terminate(), 2000).unref();
    }
    worker = undefined;
    busy = false;
  }
  const read = () => {
    const now = performance.now();
    if (now - started > 10000) sample = null;
    if (worker !== null && !busy && now - started >= 2850) {
      busy = true;
      started = now;
      if (!worker) {
        let owned: Worker;
        try { owned = new Worker(path.join(import.meta.dirname, 'appleSensorsWorker.js')); } catch {
          busy = false; // The OS refused a thread; the next read tries again.
          return sample;
        }
        worker = owned;
        owned.unref();
        owned.on('message', (values: Float64Array) => {
          if (worker !== owned) return;
          sample = sensorValues(values);
          busy = false;
        });
        owned.once('error', () => {
          if (worker !== owned) return;
          worker = null; // The undocumented interfaces are unavailable on this system.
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

// Windows and Linux sensors are counter, D3DKMT and sysfs reads made by the
// sampler worker. Windows releases its PDH query when the Dashboard stops
// reading.
export function hostSensorReader() {
  const windows = process.platform === 'win32' ? windowsSensors() : null;
  let sample: HostSensors | null = null;
  let started = -Infinity;
  let idle: NodeJS.Timeout | undefined;
  const read = () => {
    const now = performance.now();
    if (now - started >= 2850) {
      started = now;
      try { sample = windows ? windows.read() : linuxSensors(); } catch {
        // Retry a failed PDH query after a minute.
        windows?.close();
        sample = null;
        started = now + 60000;
      }
    }
    clearTimeout(idle);
    if (windows) idle = setTimeout(() => { windows.close(); started = -Infinity; }, 15000).unref();
    return sample;
  };
  return Object.assign(read, { close() { clearTimeout(idle); windows?.close(); } });
}
