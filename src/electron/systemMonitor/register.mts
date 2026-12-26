import { sensorReader } from './sensors.mts';
import { deviceReader } from './device.mts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import monitor from '../../shared/system/monitor.js';
import { processIcons } from './processIcons.mts';
import { samplerClient } from './samplerClient.mts';

type Host = {
  settings(): { systemShareTarget?: string | null };
  save(): boolean;
  hub(): { url: string | null; secret: string };
  device(): string;
  transport: typeof fetch;
};

export function registerSystemMonitor(deps: Host, electron: typeof import('electron')) {
  const {ipcMain,webContents,app} = electron;
  const root = path.join(import.meta.dirname,'../renderer');
  const dashboard = path.join(root,'dashboard','dashboard.html');
  const widget = path.join(root,'index.html');
  const icons = processIcons(electron);
  const {decorate} = icons;
  // A sharing device must keep its worker, and so its CPU and rate baselines,
  // between unwatched publications; a cold sampler has no CPU reading.
  const sampler = samplerClient({idleMs: monitor.UNWATCHED_PUBLISH_MS+5000, onIdle: icons.clear});
  // Apple sensors have their own worker; Windows and Linux read in the sampler's.
  const appleSensors = sensorReader();
  const sensors = () => process.platform === 'darwin' ? appleSensors() : sampler.sensors().catch(() => null);
  const readDevice = deviceReader(app);
  const tables = new WeakMap<object,Awaited<ReturnType<typeof sampler.table>>>();
  const allowed = new Set([dashboard,widget,path.join(root,'edgeDock','index.html')]);
  function page(url: string) {
    try { return fileURLToPath(url); } catch { return ''; }
  }
  const target = (url:string,id:string) => createHash('sha256').update(JSON.stringify([url,id])).digest('hex');
  function config() {
    const {url,secret} = deps.hub();
    const deviceId = deps.device();
    const shareTarget = secret && url ? target(url,deviceId) : null;
    const savedTarget = deps.settings().systemShareTarget;
    return {url,secret,deviceId,shareTarget,hasSavedApproval:Boolean(savedTarget),share:shareTarget!==null && savedTarget===shareTarget};
  }
  const service = monitor.createMonitor(config,deps.transport,() => sampler);
  service.configure();
  let publishedGeneration = service.currentGeneration();
  function prefs({share,shareTarget,hasSavedApproval} = config(), generation = service.currentGeneration()) {
    return {share,shareTarget,hasSavedApproval,connected:shareTarget!==null,generation};
  }
  function publishPrefs(generation: number) {
    const saved = prefs(config(),generation);
    publishedGeneration = generation;
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed() || !allowed.has(page(wc.getURL()))) continue;
      try { wc.send('system:prefs',saved); } catch { /* window closing */ }
    }
    return saved;
  }
  let rankTimeout: NodeJS.Timeout | undefined;
  const setShare = (event: Electron.IpcMainInvokeEvent, value: unknown, expectedTarget: unknown) => {
    const source = page(event.sender.getURL());
    if (source !== widget || typeof value !== 'boolean') return null;
    const current = config();
    // Grant consent only to the binding shown by the control. Revocation also
    // works while the approved binding is disconnected.
    if (value && (current.shareTarget===null || expectedTarget!==current.shareTarget)) return prefs(current);
    const settings = deps.settings();
    const previous = settings.systemShareTarget;
    settings.systemShareTarget = value ? current.shareTarget : null;
    if (!deps.save()) {
      settings.systemShareTarget = previous;
      return prefs(current);
    }
    service.configure();
    return publishPrefs(service.currentGeneration());
  };
  ipcMain.handle('system:set-share',(event,value,expectedTarget) => {
    if (event.senderFrame !== event.sender.mainFrame) return null;
    return setShare(event,value,expectedTarget);
  });
  ipcMain.handle('system:read',async (event,request) => {
    const source = page(event.sender.getURL());
    if (!allowed.has(source) || event.senderFrame !== event.sender.mainFrame) return null;
    if (request?.deviceInfo) return source === dashboard ? readDevice() : null;
    if (request?.prefs) return prefs();
    const requested = config();
    function currentPrefs() {
      const current = config();
      if (current.url!==requested.url || current.deviceId!==requested.deviceId || current.secret!==requested.secret) {
        throw Error('system binding changed');
      }
      return prefs(current,snapshot.generation);
    }
    const rank = request?.rank === true;
    if (rank) {
      clearTimeout(rankTimeout);
      rankTimeout = setTimeout(()=>service.stopRanking(),4000);
    }
    const needIo = request?.needIo !== false;
    const snapshot = await service.snapshot(rank,request?.fleet === true,Number(request?.since)||0,needIo);
    if (!snapshot.local) return {...snapshot,...currentPrefs()};
    const field = request?.field;
    if (rank && source===dashboard) {
      // A sampler ranking is shared for three seconds. Only the local Dashboard
      // needs names and group membership, and only once per new sample.
      // Without a current ranking, or when the table read fails, the Dashboard
      // keeps its rows and history rather than recording an empty sample.
      const ranked = Object.keys(snapshot.top).length > 0;
      let table = ranked ? tables.get(snapshot.top) : undefined;
      if (ranked && !table) {
        table = await sampler.table().catch(() => undefined);
        if (table) tables.set(snapshot.top,table);
      }
      const ids = new Set(Array.isArray(request.icons) ? request.icons.slice(0,12) : []);
      const icons = table ? decorate(table.rows.filter(r=>ids.has(r.pid))) : [];
      return {...snapshot,sensors:await sensors(),top:{},...currentPrefs(),icons,revision:table?.revision,
        processes:!table || request.revision===table.revision ? undefined : table.rows};
    }
    const top = rank && ['cpu','ram','read','write'].includes(field)
      ? {[field]:decorate((snapshot.top[field] || []).slice(0,2))} : {};
    return {...snapshot,top,...currentPrefs()};
  });
  app.once('will-quit',()=>{clearTimeout(rankTimeout);service.close();});
  // A paused Dashboard or a blocked Dock read may never get a replacement snapshot.
  return function syncSystemBinding() {
    const generation = service.currentGeneration();
    if (generation !== publishedGeneration) publishPrefs(generation);
  };
}
