import fs from 'node:fs';
import path from 'node:path';
import pdh from '../../shared/system/pdh.js';
import { windowsAdapterSensors, type AdapterSensors } from './gpuAdapters.mts';

export type HostSensors = {
  cpuTemp: number | null; cpuPower: number | null; cpuGHz: number | null;
  gpuTemp: number | null; gpus: (AdapterSensors & { power?: number })[];
};

function summary(cpu: Omit<HostSensors, 'gpuTemp' | 'gpus'>, gpus: HostSensors['gpus']): HostSensors {
  const temps = gpus.map(gpu => gpu.temp).filter((n): n is number => Number.isFinite(n));
  return { ...cpu, gpuTemp: temps.length ? Math.max(...temps) : null, gpus };
}

// Readable without elevation: RAPL package power from the Energy Meter
// counters (as System Informer reads it), the actual frequency Task Manager
// shows, and per-adapter GPU sensors. CPU die temperature needs a kernel
// driver, so Windows reports none.
export function windowsSensors() {
  let query: ReturnType<typeof pdh.pdhQuery> | undefined;
  return {
    read(): HostSensors {
      query ??= pdh.pdhQuery(['\\Energy Meter(*)\\Power', '\\Processor Information(_Total)\\% Processor Performance',
        '\\Processor Information(_Total)\\Processor Frequency']);
      const [energy, performance, frequency] = query.sample();
      let watts: number | null = null;
      for (const [name, milliwatts] of energy) {
        if (/^rapl_package\d+_pkg$/i.test(name)) watts = (watts ?? 0) + milliwatts / 1000;
      }
      const percent = performance.get('_Total'), mhz = frequency.get('_Total');
      return summary({
        cpuTemp: null, cpuPower: watts !== null && watts > 0 ? watts : null,
        cpuGHz: percent && mhz ? percent * mhz / 1e5 : null
      }, windowsAdapterSensors());
    },
    close() { query?.close(); query = undefined; }
  };
}

const text = (file: string) => { try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; } };
const list = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
const number = (file: string, scale: number) => {
  const value = text(file);
  return value && Number.isFinite(Number(value)) ? Number(value) / scale : undefined;
};

// hwmon and cpufreq are world-readable. RAPL energy is root-only since Linux
// 5.9.8, so CPU power is absent. A runtime-suspended GPU is not read, which
// would wake it.
export function linuxSensors(root = '/sys'): HostSensors {
  let cpuTemp: number | null = null;
  for (const entry of list(path.join(root, 'class/hwmon'))) {
    const dir = path.join(root, 'class/hwmon', entry);
    if (!/^(coretemp|k10temp|zenpower)$/.test(text(path.join(dir, 'name')))) continue;
    for (const file of list(dir).filter(file => /^temp\d+_input$/.test(file))) {
      // The package (Intel) or control temperature (AMD), not individual cores.
      if (!/^(Package id \d+|Tctl|Tdie)$/.test(text(path.join(dir, file.replace('_input', '_label'))))) continue;
      const celsius = number(path.join(dir, file), 1000);
      if (celsius !== undefined) cpuTemp = Math.max(cpuTemp ?? -Infinity, celsius);
    }
  }
  const cpus = path.join(root, 'devices/system/cpu');
  const clocks = list(cpus).filter(cpu => /^cpu\d+$/.test(cpu))
    .map(cpu => number(path.join(cpus, cpu, 'cpufreq/scaling_cur_freq'), 1e6))
    .filter((n): n is number => n !== undefined && n > 0);
  const gpus: HostSensors['gpus'] = [];
  for (const card of list(path.join(root, 'class/drm')).filter(card => /^card\d+$/.test(card))) {
    let device = path.join(root, 'class/drm', card, 'device');
    try { device = fs.realpathSync(device); } catch { continue; }
    const id = path.basename(device);
    if (text(path.join(device, 'power/runtime_status')) === 'suspended') {
      gpus.push({ id, asleep: true });
      continue;
    }
    const hwmon = list(path.join(device, 'hwmon'))[0];
    if (!hwmon) continue;
    const dir = path.join(device, 'hwmon', hwmon);
    const temp = number(path.join(dir, 'temp1_input'), 1000);
    const power = number(path.join(dir, 'power1_average'), 1e6) ?? number(path.join(dir, 'power1_input'), 1e6);
    const fan = number(path.join(dir, 'fan1_input'), 1), mhz = number(path.join(dir, 'freq1_input'), 1e6);
    if ([temp, power, fan, mhz].some(n => n !== undefined)) {
      gpus.push({ id, temp, power, fan: fan || undefined, mhz: mhz || undefined });
    }
  }
  return summary({
    cpuTemp, cpuPower: null,
    cpuGHz: clocks.length ? clocks.reduce((a, b) => a + b, 0) / clocks.length : null
  }, gpus);
}
