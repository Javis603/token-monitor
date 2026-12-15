import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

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
// switching tabs or pausing needs no timer or separate subscription loop.
export function sensorReader(app: Electron.App) {
  if (app.isPackaged || process.platform !== 'darwin' || process.arch !== 'arm64') return () => null;
  let sample: ReturnType<typeof sensorValues> | null = null;
  let started = -Infinity;
  let busy = false;
  let read: ((values: Float64Array, done: (error: unknown) => void) => void) | undefined;
  return () => {
    const now = performance.now();
    if (now - started > 10000) sample = null;
    if (!busy && now - started >= 2850) {
      busy = true;
      started = now;
      try {
        if (!read) {
          const lib = path.join(import.meta.dirname, '../../../native/macos/SystemMonitor/sensors.dylib');
          read = require('koffi').load(lib).func('void monitorSensorsV2(void*)').async;
        }
        const values = new Float64Array(9).fill(NaN);
        read!(values, error => {
          sample = error ? null : sensorValues(values);
          busy = false;
        });
      } catch {
        started = Infinity; // Optional native library is unavailable in this build.
        busy = false;
      }
    }
    return sample;
  };
}
