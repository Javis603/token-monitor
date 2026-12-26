import { windowsApps } from './windowsApps.mts';
import { linuxApps, linuxArtwork } from './linuxApps.mts';
import { appNames } from './appNames.mts';

// The application a process belongs to: its bundle on macOS, its executable on
// Windows and its desktop entry on Linux. Icons load after the ranking returns.
function platformApps(electron: typeof import('electron')) {
  const {app, nativeImage} = electron;
  if (process.platform === 'darwin') {
    return {
      iconKey: appNames().bundle,
      // Quick Look renders the bundle's own icon off the main thread;
      // app.getFileIcon returns generic artwork for application bundles.
      async artwork(key: string) {
        return (await nativeImage.createThumbnailFromPath(key,{width:64,height:64})).toDataURL();
      }
    };
  }
  if (process.platform === 'win32') {
    return {
      iconKey: windowsApps().executable,
      async artwork(key: string) {
        return (await app.getFileIcon(key,{size:'large'})).toDataURL();
      }
    };
  }
  if (process.platform === 'linux') {
    const linux = linuxApps();
    return {
      iconKey: (pid: number, name?: string) => linux.entry(pid,name)?.icon,
      artwork: linuxArtwork
    };
  }
}

export function processIcons(electron: typeof import('electron')) {
  let apps: ReturnType<typeof platformApps>;
  try { apps = platformApps(electron); } catch { /* Process identity is optional. */ }
  return iconQueue(apps);
}

export function iconQueue(apps: ReturnType<typeof platformApps>) {
  const icons = new Map<string, string>();
  let pending = new Set<string>();
  // clear() drops demand, but a scheduled or running loader still owns the queue.
  let loading = false;
  async function loadNext() {
    // A new queue can request the same key while its old artwork is in flight.
    const queue = pending;
    const key = queue.values().next().value;
    if (!key || !apps) {
      loading = false;
      return;
    }
    try {
      const image = await apps.artwork(key);
      if (queue !== pending) return;
      if (icons.size>=64) icons.delete(icons.keys().next().value || '');
      icons.set(key,image);
    } catch { /* Keep the renderer fallback if the app has disappeared. */ }
    finally {
      queue.delete(key);
      if (pending.size) setTimeout(loadNext, 34);
      else loading = false;
    }
  }
  // '' is a definitive miss, so the Dashboard moves on to other rows;
  // undefined means the artwork is still loading.
  function lookup(row: {pid:number; name?:string}) {
    let key;
    try { key = apps?.iconKey(row.pid,row.name); } catch { return ''; }
    if (!key) return '';
    if (icons.has(key)) return icons.get(key) || '';
    if (!pending.has(key) && pending.size<12) {
      pending.add(key);
      if (!loading) {
        loading = true;
        setImmediate(loadNext);
      }
    }
  }
  function decorate<T extends {pid:number; name?:string}>(rows: T[]) {
    return rows.map(row=>{
      const icon = lookup(row);
      return icon === undefined ? row : {...row,icon};
    });
  }
  return { decorate, clear() { pending = new Set(); icons.clear(); } };
}
