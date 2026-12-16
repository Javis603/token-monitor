import { createRequire } from 'node:module';
import fs from 'node:fs';
import { windowsApps } from './windowsApps.mts';
import { linuxApps, iconFile } from './linuxApps.mts';

const require = createRequire(import.meta.url);

type Identity = { key: string; name?: string };

// The application a process belongs to: its bundle on macOS, its executable on
// Windows and its desktop entry on Linux. Icons load after the ranking returns.
function platformApps(electron: typeof import('electron')) {
  const {app, nativeImage} = electron;
  if (process.platform === 'darwin') {
    const pidPath = require('koffi').load('/usr/lib/libSystem.B.dylib').func('int proc_pidpath(int,void*,uint)');
    return {
      bundle(pid: number) {
        const buffer = Buffer.alloc(4096);
        if (pidPath(pid,buffer,buffer.length)<=0) return;
        // Helpers and renderers inherit the outer application's artwork.
        return buffer.toString().match(/^\/.+?\.app(?=\/)/i)?.[0];
      },
      identity(pid: number): Identity | undefined {
        const key = this.bundle(pid);
        return key ? {key} : undefined;
      },
      // Quick Look renders the bundle's own icon off the main thread;
      // app.getFileIcon returns generic artwork for application bundles.
      async artwork(key: string) {
        return (await nativeImage.createThumbnailFromPath(key,{width:64,height:64})).toDataURL();
      }
    };
  }
  if (process.platform === 'win32') {
    const windows = windowsApps();
    return {
      bundle: () => undefined,
      identity(pid: number): Identity | undefined {
        const key = windows.executable(pid);
        return key ? {key,name:windows.name(key)} : undefined;
      },
      async artwork(key: string) {
        return (await app.getFileIcon(key,{size:'large'})).toDataURL();
      }
    };
  }
  if (process.platform === 'linux') {
    const linux = linuxApps();
    const icons = new Map<string, string | undefined>();
    return {
      bundle: () => undefined,
      identity(pid: number, name?: string): Identity | undefined {
        const entry = linux.entry(pid,name);
        if (!entry) return;
        if (entry.icon) icons.set(entry.id,entry.icon);
        return {key:entry.id,name:entry.name};
      },
      async artwork(key: string) {
        const icon = icons.get(key);
        const file = icon && iconFile(icon);
        if (!file) return '';
        if (file.endsWith('.svg')) {
          if ((await fs.promises.stat(file)).size > 262144) return '';
          return 'data:image/svg+xml;base64,'+(await fs.promises.readFile(file)).toString('base64');
        }
        const image = nativeImage.createFromPath(file);
        return (image.getSize().width>64 ? image.resize({width:64,height:64,quality:'best'}) : image).toDataURL();
      }
    };
  }
}

export function processIcons(electron: typeof import('electron')) {
  const icons = new Map<string, string>();
  const pending = new Set<string>();
  let apps: ReturnType<typeof platformApps>;
  try { apps = platformApps(electron); } catch { /* Process identity is optional. */ }
  async function loadNext() {
    const key = pending.values().next().value;
    if (!key || !apps) return;
    try {
      const image = await apps.artwork(key);
      if (icons.size>=64) icons.delete(icons.keys().next().value || '');
      icons.set(key,image);
    } catch { /* Keep the renderer fallback if the app has disappeared. */ }
    finally {
      pending.delete(key);
      if (pending.size) setTimeout(loadNext, 34);
    }
  }
  function identity(pid: number, name?: string) {
    try { return apps?.identity(pid,name); } catch { return; }
  }
  // '' is a definitive miss, so the Dashboard moves on to other rows;
  // undefined means the artwork is still loading.
  function lookup(row: {pid:number; name?:string}) {
    const key = identity(row.pid,row.name)?.key;
    if (!key) return '';
    if (icons.has(key)) return icons.get(key) || '';
    if (!pending.has(key) && pending.size<12) {
      pending.add(key);
      if (pending.size===1) setImmediate(loadNext);
    }
  }
  function decorate<T extends {pid:number; name?:string}>(rows: T[]) {
    return rows.map(row=>{
      const icon = lookup(row);
      return icon === undefined ? row : {...row,icon};
    });
  }
  return {
    decorate,
    bundleFor: (pid: number) => { try { return apps?.bundle(pid); } catch { return; } },
    nameFor: (pid: number, name?: string) => identity(pid,name)?.name
  };
}
