import { createRequire } from 'node:module';
import { windowsApps } from './windowsApps.mts';
import { linuxApps } from './linuxApps.mts';

export type ProcessIdentity = { pid: number; name?: string; start?: number };

const require = createRequire(import.meta.url);

// Which application a process belongs to, without Electron so the sampler
// worker can group the process table: its .app bundle on macOS, its
// executable's description on Windows and its desktop entry on Linux.
export function appNames() {
  if (process.platform === 'darwin') {
    const lib = require('koffi').load('/usr/lib/libSystem.B.dylib');
    const usage = lib.func('int proc_pid_rusage(int, int, void*)');
    const stats = new BigUint64Array(20); // rusage_info_v2, as in mac.js
    const pidPath = lib.func('int proc_pidpath(int,void*,uint)');
    const buffer = Buffer.alloc(4096);
    function bundle({pid, start}: ProcessIdentity) {
      const length = pidPath(pid,buffer,buffer.length);
      // Helpers and renderers belong to the outer application bundle.
      const path = length > 0 ? buffer.toString('utf8',0,length).match(/^\/.+?\.app(?=\/)/i)?.[0] : undefined;
      // Check after reading the path, in case the PID now names another process.
      if (path && start !== undefined && (usage(pid, 2, stats) || Number(stats[10]) !== start)) return;
      return path;
    }
    return {
      bundle, icon: bundle,
      name: (): string | undefined => undefined
    };
  }
  if (process.platform === 'win32') {
    const windows = windowsApps();
    return {
      bundle: (): string | undefined => undefined,
      icon: windows.executable,
      name(row: ProcessIdentity) {
        const file = windows.executable(row);
        return file ? windows.name(file) : undefined;
      }
    };
  }
  if (process.platform === 'linux') {
    const linux = linuxApps();
    return {
      bundle: (): string | undefined => undefined,
      name: (row: ProcessIdentity) => linux.entry(row).then(entry => entry?.name),
      icon: (row: ProcessIdentity) => linux.entry(row).then(entry => entry?.icon)
    };
  }
  return { bundle: (): string | undefined => undefined, name: (): string | undefined => undefined };
}
