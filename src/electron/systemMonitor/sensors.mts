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
  if (process.platform === 'win32' || process.platform === 'linux') return hostSensorReader();
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return () => null;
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
  return () => {
    const now = performance.now();
    if (now - started > 10000) sample = null;
    if (worker !== null && !busy && now - started >= 2850) {
      busy = true;
      started = now;
      if (!worker) {
        const owned: Worker = worker = new Worker(path.join(import.meta.dirname, 'appleSensorsWorker.js'));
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
}

// Windows and Linux sensors are a few counter and sysfs reads, cheap enough for
// the main process at the same cadence. Windows releases its PDH query when the
// Dashboard stops reading.
function hostSensorReader() {
  const windows = process.platform === 'win32' ? windowsSensors() : null;
  let sample: HostSensors | null = null;
  let started = -Infinity;
  let idle: NodeJS.Timeout | undefined;
  return () => {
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
}
