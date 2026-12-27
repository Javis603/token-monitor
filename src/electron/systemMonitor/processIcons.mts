import { linuxArtwork } from './linuxApps.mts';
import type { samplerClient } from './samplerClient.mts';

type IconKeys = ReturnType<typeof samplerClient>['iconKeys'];
type PlatformApps = { iconKeys: IconKeys; artwork(key: string): Promise<string> };

// The application a process belongs to: its bundle on macOS, its executable on
// Windows and its desktop entry on Linux. Icons load after the ranking returns.
export function processIcons(electron: typeof import('electron'), iconKeys: IconKeys) {
  const {app, nativeImage} = electron;
  return iconQueue({
    iconKeys,
    async artwork(key) {
      // Quick Look renders the bundle's own icon off the main thread;
      // app.getFileIcon returns generic artwork for application bundles.
      if (process.platform === 'darwin') {
        return (await nativeImage.createThumbnailFromPath(key,{width:64,height:64})).toDataURL();
      }
      if (process.platform === 'win32') return (await app.getFileIcon(key,{size:'large'})).toDataURL();
      return linuxArtwork(key);
    }
  });
}

export function iconQueue(apps: PlatformApps) {
  const icons = new Map<string, string>();
  let pending = new Set<string>();
  // clear() drops demand, but a scheduled or running loader still owns the queue.
  let loading = false;
  async function loadNext() {
    // A new queue can request the same key while its old artwork is in flight.
    const queue = pending;
    const key = queue.values().next().value;
    if (!key) {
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
    const keys = await apps.iconKeys(rows).catch(() => null);
    if (!keys || queue !== pending) return rows;
    return rows.map((row, i)=>{
      const icon = lookup(keys[i]);
      return icon === undefined ? row : {...row,icon};
    });
  }
  return { decorate, clear() { pending = new Set(); icons.clear(); } };
}
