import os from 'node:os';
import { statfs } from 'node:fs/promises';
import osVersion from '../../shared/osVersion.js';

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

// Read only on local Dashboard demand. Never attach these fields to Hub data.
export function deviceReader(app: Electron.App) {
  async function hardware() {
    const cpus = os.cpus();
    const graphics = await app.getGPUInfo('complete').catch(() => ({}));
    // The product name, not os.version(), which is a kernel build string on Linux.
    const {name, version} = osVersion.hostOsInfo();
    const system = [name, version].filter(Boolean).join(' ');
    return {
      ...graphicsDetails(graphics as Graphics),
      cpu: cpus[0]?.model.trim(), threads: cpus.length,
      arch: os.machine(), system, memory: os.totalmem()
    };
  }
  let fixed: ReturnType<typeof hardware> | undefined;
  return async () => {
    fixed ??= hardware();
    const disk = await statfs(os.homedir()).catch(() => null);
    return {
      ...await fixed, uptime: os.uptime(),
      storage: disk && disk.blocks > 0 ? {
        total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize
      } : null
    };
  };
}
