import { windowsApps } from './windowsApps.mts';
import { linuxArtwork } from './linuxApps.mts';
import { appNames } from './appNames.mts';
import type { samplerClient } from './samplerClient.mts';

type IconKeys = ReturnType<typeof samplerClient>['iconKeys'];
type PlatformApps = { iconKeys: IconKeys; artwork(key: string): Promise<string> };

function localKeys(lookup: (pid:number) => string | undefined): IconKeys {
  return async rows => rows.map(({pid}) => {
    try { return lookup(pid); } catch { return undefined; }
  });
}

// The application a process belongs to: its bundle on macOS, its executable on
// Windows and its desktop entry on Linux. Icons load after the ranking returns.
function platformApps(electron: typeof import('electron'), iconKeys: IconKeys): PlatformApps | undefined {
  const {app, nativeImage} = electron;
  if (process.platform === 'darwin') {
    return {
      iconKeys: localKeys(appNames().bundle),
      // Quick Look renders the bundle's own icon off the main thread;
      // app.getFileIcon returns generic artwork for application bundles.
      async artwork(key: string) {
        return (await nativeImage.createThumbnailFromPath(key,{width:64,height:64})).toDataURL();
      }
    };
  }
  if (process.platform === 'win32') {
    return {
      iconKeys: localKeys(windowsApps().executable),
      async artwork(key: string) {
        return (await app.getFileIcon(key,{size:'large'})).toDataURL();
      }
    };
  }
  if (process.platform === 'linux') {
    return { iconKeys, artwork: linuxArtwork };
  }
}

export function processIcons(electron: typeof import('electron'), iconKeys: IconKeys) {
  let apps: PlatformApps | undefined;
  try { apps = platformApps(electron, iconKeys); } catch { /* Process identity is optional. */ }
  return iconQueue(apps);
}

export function iconQueue(apps: PlatformApps | undefined) {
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
  function lookup(key: string | undefined) {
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
  async function decorate<T extends {pid:number; name?:string}>(rows: T[]) {
    if (!rows.length) return rows;
    const queue = pending;
    const keys = apps ? await apps.iconKeys(rows).catch(() => null) : [];
    if (!keys || queue !== pending) return rows;
    return rows.map((row, i)=>{
      const icon = lookup(keys[i]);
      return icon === undefined ? row : {...row,icon};
    });
  }
  return { decorate, clear() { pending = new Set(); icons.clear(); } };
}
