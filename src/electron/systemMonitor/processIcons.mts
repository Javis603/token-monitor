import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function processIcons(app: Electron.App) {
  const icons = new Map<string, string>();
  const pending = new Set<string>();
  let pidPath: ((pid:number, buffer:Buffer, size:number)=>number) | undefined;
  let copyIcon: ((path:string, buffer:Buffer, size:number)=>number) | undefined;
  if (process.platform==='darwin') {
    try {
      pidPath = require('koffi').load('/usr/lib/libSystem.B.dylib').func('int proc_pidpath(int,void*,uint)');
      if (!app.isPackaged) {
        const lib = path.join(import.meta.dirname,'../../../native/macos/SystemMonitor/processIcons.dylib');
        copyIcon = require('koffi').load(lib).func('int copyMonitorIcon(const char*,void*,int)');
      }
    } catch { /* Native process information is optional. */ }
  }
  async function artwork(bundle: string) {
    if (copyIcon) {
      const png = Buffer.alloc(16384);
      const bytes = copyIcon(bundle,png,png.length);
      if (bytes>0) return 'data:image/png;base64,'+png.toString('base64',0,bytes);
    }
    const image = await app.getFileIcon(bundle,{size:'normal'});
    return image.isEmpty()?'':image.resize({width:32,height:32}).toDataURL();
  }
  // NSWorkspace draws synchronously on the main thread. Return the ranking
  // first and let input and hover animation run between uncached applications.
  async function loadNext() {
    const bundle = pending.values().next().value;
    if (!bundle) return;
    try {
      const image = await artwork(bundle);
      if (icons.size>=64) icons.delete(icons.keys().next().value || '');
      icons.set(bundle,image);
    } catch { /* Keep the renderer fallback if the app has disappeared. */ }
    finally {
      pending.delete(bundle);
      if (pending.size) setTimeout(loadNext, 34);
    }
  }
  function bundleFor(pid: number) {
    if (!pidPath) return;
    const buffer = Buffer.alloc(4096);
    if (pidPath(pid,buffer,buffer.length)<=0) return;
    // Helpers and renderers inherit the outer application's artwork.
    const bundle = buffer.toString().match(/^\/.+?\.app(?=\/)/i)?.[0];
    return bundle;
  }
  function lookup(pid: number) {
    const bundle = bundleFor(pid);
    if (!bundle) return;
    if (icons.has(bundle)) return icons.get(bundle);
    if (!pending.has(bundle) && pending.size<12) {
      pending.add(bundle);
      if (pending.size===1) setImmediate(loadNext);
    }
  }
  function decorate<T extends {pid:number}>(rows: T[]) {
    return rows.map(row=>{
      const icon = lookup(row.pid);
      return icon ? {...row,icon} : row;
    });
  }
  return {decorate,bundleFor};
}
