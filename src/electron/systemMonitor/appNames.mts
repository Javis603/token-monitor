import { createRequire } from 'node:module';
import { windowsApps } from './windowsApps.mts';
import { linuxApps } from './linuxApps.mts';

const require = createRequire(import.meta.url);

// Which application a process belongs to, without Electron so the sampler
// worker can group the process table: its .app bundle on macOS, its
// executable's description on Windows and its desktop entry on Linux.
export function appNames() {
  if (process.platform === 'darwin') {
    const pidPath = require('koffi').load('/usr/lib/libSystem.B.dylib').func('int proc_pidpath(int,void*,uint)');
    const buffer = Buffer.alloc(4096);
    function bundle(pid: number) {
      const length = pidPath(pid,buffer,buffer.length);
      // Helpers and renderers belong to the outer application bundle.
      return length > 0 ? buffer.toString('utf8',0,length).match(/^\/.+?\.app(?=\/)/i)?.[0] : undefined;
    }
    return {
      bundle, icon: bundle,
      name: (_pid: number, _name?: string): string | undefined => undefined
    };
  }
  if (process.platform === 'win32') {
    const windows = windowsApps();
    return {
      bundle: (_pid: number): string | undefined => undefined,
      icon: windows.executable,
      name(pid: number, _name?: string) {
        const file = windows.executable(pid);
        return file ? windows.name(file) : undefined;
      }
    };
  }
  if (process.platform === 'linux') {
    const linux = linuxApps();
    return {
      bundle: (_pid: number): string | undefined => undefined,
      name: (pid: number, name?: string) => linux.entry(pid,name).then(entry => entry?.name),
      icon: (pid: number, name?: string) => linux.entry(pid,name).then(entry => entry?.icon)
    };
  }
  return { bundle: (_pid: number): string | undefined => undefined, name: (_pid: number, _name?: string): string | undefined => undefined };
}
