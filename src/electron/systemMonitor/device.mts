import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statfs } from 'node:fs/promises';
import osVersion from '../../shared/osVersion.js';
import { linuxAdapters, windowsAdapters, type Adapter } from './gpuAdapters.mts';

const run = promisify(execFile);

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

// What the OS's own About page shows: edition and build on Windows, the build
// on macOS, the kernel on Linux. hostOsInfo() is a shared contract, so its
// name and version are only extended here.
export async function systemRelease(platform = process.platform) {
  const {name, version} = osVersion.hostOsInfo();
  try {
    if (platform === 'win32') {
      const {stdout} = await run('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'], {timeout: 2000, windowsHide: true});
      return {system: [name, ...windowsRelease(stdout, name), version].filter(Boolean).join(' '),
        build: windowsBuild(stdout)};
    }
    if (platform === 'darwin') {
      const {stdout} = await run('/usr/sbin/sysctl', ['-n', 'kern.osversion'], {timeout: 2000});
      return {system: [name, version].filter(Boolean).join(' '), build: stdout.trim() || undefined};
    }
  } catch { /* Fall back to the product name alone. */ }
  return {system: [name, version].filter(Boolean).join(' '),
    kernel: platform === 'linux' ? 'Linux ' + os.release() : undefined};
}

function registry(output: string) {
  const values: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\S+)\s+REG_\w+\s+(.*?)\s*$/);
    if (match) values[match[1].toLowerCase()] = match[2];
  }
  return values;
}

// ProductName still says "Windows 10 Pro" on Windows 11; keep only the edition.
export function windowsRelease(output: string, name: string) {
  const edition = registry(output).productname?.replace(/^(Microsoft\s+)?Windows(\s+Server)?\s+[\d.]+\s*/i, '').trim();
  return edition && !name.endsWith(edition) ? [edition] : [];
}

export function windowsBuild(output: string) {
  const values = registry(output);
  const ubr = values.ubr ? Number.parseInt(values.ubr, 16) : NaN;
  return values.currentbuildnumber
    ? values.currentbuildnumber + (Number.isFinite(ubr) ? '.' + ubr : '')
    : undefined;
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
  const [release, gpus] = await Promise.all([systemRelease(), adapters()]);
  return { ...release, gpus: gpus?.length ? gpus : undefined, cpu: cpus[0]?.model.trim(), threads: cpus.length,
    arch: os.machine(), memory: os.totalmem() };
}

// Read only on local Dashboard demand. Never attach these fields to Hub data.
export function deviceReader(app: Electron.App, discover: typeof hardware) {
  async function details() {
    const info = await discover();
    // Complete GPU info briefly wakes a sleeping discrete GPU on hybrid
    // laptops. It is only needed where the adapter list is unavailable.
    const graphics = info.gpus ? {} : await app.getGPUInfo('complete').catch(() => ({}));
    return { ...graphicsDetails(graphics as Graphics), ...info };
  }
  let fixed: ReturnType<typeof details> | undefined;
  return async () => {
    fixed ??= details().catch(error => { fixed = undefined; throw error; });
    const info = await fixed;
    const disk = await statfs(os.homedir()).catch(() => null);
    return {
      ...info, uptime: os.uptime(),
      storage: disk && disk.blocks > 0 ? {
        total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize
      } : null
    };
  };
}
