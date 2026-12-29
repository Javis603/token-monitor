import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statfs } from 'node:fs/promises';
import osVersion from '../../shared/osVersion.js';
import { linuxAdapters, windowsAdapters, type Adapter } from './gpuAdapters.mts';

const run: osVersion.ReleaseCommand = promisify(execFile);

type Graphics = {
  machineModelName?: string;
  machineModelVersion?: string;
  gpuDevice?: { active?: boolean; deviceString?: string }[];
};

export function graphicsDetails(info: Graphics) {
  const device = info.gpuDevice?.find(item => item.active)?.deviceString?.trim();
  const metal = device?.match(/ANGLE Metal Renderer: (.+?), Version /);
  const directX = device?.match(/^ANGLE \([^,]+, (.+?) Direct3D/);
  const gpu = metal?.[1] || directX?.[1] || device;
  const model = info.machineModelName?.startsWith('Mac') && info.machineModelVersion
    ? info.machineModelName + info.machineModelVersion.replace('.', ',')
    : info.machineModelName;
  return { model, gpu };
}

// Keep the Dashboard's extra release details out of the shared hostOsInfo contract.
export async function systemRelease(platform = process.platform, command = run) {
  if (platform === 'win32') {
    const { name, version, edition, build, retry } = await osVersion.readWindowsOsInfo(command);
    const system = [name, edition && !name.endsWith(edition) ? edition : '', version].filter(Boolean).join(' ');
    return { system, build, retry };
  }
  if (platform === 'linux') {
    const { name, version, retry } = await osVersion.readLinuxOsInfo();
    return { system: [name, version].filter(Boolean).join(' '), kernel: 'Linux ' + os.release(), retry };
  }
  const { name, version } = osVersion.hostOsInfo();
  const system = [name, version].filter(Boolean).join(' ');
  if (platform !== 'darwin') return { system };
  try {
    const {stdout} = await command('/usr/sbin/sysctl', ['-n', 'kern.osversion'], {timeout: 2000});
    return { system, build: stdout.trim() || undefined };
  } catch {
    return { system, retry: true };
  }
}

async function adapters(platform = process.platform): Promise<Adapter[] | undefined> {
  try {
    if (platform === 'win32') return windowsAdapters();
    if (platform === 'linux') return await linuxAdapters();
  } catch { /* Electron's active GPU still names one adapter. */ }
}

// Native adapter queries, OS detection and CPU discovery run in the worker.
export async function hardware() {
  const cpus = os.cpus();
  const gpus = await adapters();
  return { gpus: gpus?.length ? gpus : undefined, cpu: cpus[0]?.model.trim(), threads: cpus.length,
    arch: os.machine(), memory: os.totalmem() };
}

// Read only on local Dashboard demand. Never attach these fields to Hub data.
export function deviceReader(app: Pick<Electron.App, 'getGPUInfo'>, sampler: {
  hardware: typeof hardware;
  release: () => ReturnType<typeof systemRelease>;
}) {
  async function details() {
    const info = await sampler.hardware();
    // Complete GPU info briefly wakes a sleeping discrete GPU on hybrid
    // laptops. It is only needed where the adapter list is unavailable.
    const graphics = info.gpus ? {} : await app.getGPUInfo('complete').catch(() => ({}));
    return { ...graphicsDetails(graphics as Graphics), ...info };
  }
  let fixed: ReturnType<typeof details> | undefined;
  let release: ReturnType<typeof systemRelease> | undefined;
  return async () => {
    fixed ??= details().catch(error => { fixed = undefined; throw error; });
    release ??= sampler.release().catch(error => { release = undefined; throw error; });
    const [info, {retry, ...osInfo}] = await Promise.all([fixed, release]);
    // A fallback is usable now. Retry only the OS lookup on the next Dashboard read.
    if (retry) release = undefined;
    const disk = await statfs(os.homedir()).catch(() => null);
    return {
      ...info, ...osInfo, uptime: os.uptime(),
      storage: disk && disk.blocks > 0 ? {
        total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize
      } : null
    };
  };
}
