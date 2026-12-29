import { sensorReader } from './sensors.mts';
import { deviceReader } from './device.mts';
import path from 'node:path';
import { BlockList, isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import monitor from '../../shared/system/monitor.js';
import { processIcons } from './processIcons.mts';
import { samplerClient } from './samplerClient.mts';

// LAN and link-local addresses can bypass the proxy but still cross a network.
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
function insecureHttpHub(url: string) {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== 'http:') return false;
  const host = parsed.hostname.replace(/^\[|\]$|\.$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  const family = isIP(host);
  return !family || !loopback.check(host, family === 6 ? 'ipv6' : 'ipv4');
}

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
  // A sharing device must keep its worker, and so its CPU and rate baselines,
  // between unwatched publications; a cold sampler has no CPU reading.
  const sampler = samplerClient({idleMs: monitor.UNWATCHED_PUBLISH_MS+5000, onIdle: () => icons.clear()});
  const icons = processIcons(electron, sampler.iconKeys);
  const sensors = sensorReader();
  const readDevice = deviceReader(app, sampler);
  const tables = new WeakMap<object,Awaited<ReturnType<typeof sampler.table>>>();
  const allowed = new Set([dashboard,widget,path.join(root,'edgeDock','index.html')]);
  function page(url: string) {
    try { return fileURLToPath(url); } catch { return ''; }
  }
  let target: {url: string; deviceId: string; hash: string; insecureHub: boolean} | undefined;
  function config() {
    const {url,secret} = deps.hub();
    const deviceId = deps.device();
    if (!secret || !url) target = undefined;
    else if (target?.url !== url || target.deviceId !== deviceId) {
      target = {url, deviceId, insecureHub: insecureHttpHub(url), hash: createHash('sha256').update(JSON.stringify([url, deviceId])).digest('hex')};
    }
    const shareTarget = target?.hash ?? null;
    const savedTarget = deps.settings().systemShareTarget;
    return {url,secret,deviceId,shareTarget,hasSavedApproval:Boolean(savedTarget),share:shareTarget!==null && savedTarget===shareTarget};
  }
  const service = monitor.createMonitor(config,deps.transport,() => sampler);
  service.configure();
  let publishedGeneration = service.currentGeneration();
  function prefs({share,shareTarget,hasSavedApproval} = config(), generation = service.currentGeneration()) {
    return {share,shareTarget,hasSavedApproval,generation,insecureHub:target?.insecureHub ?? false};
  }
  function publishPrefs(generation: number) {
    const saved = prefs(config(),generation);
    publishedGeneration = generation;
    sendPrefs(saved);
    return saved;
  }
  function sendPrefs(saved: ReturnType<typeof prefs> | null) {
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed() || !allowed.has(page(wc.getURL()))) continue;
      try { wc.send('system:prefs',saved); } catch { /* window closing */ }
    }
  }
  let closed = false;
  let rankReads = 0;
  let rankTimeout: NodeJS.Timeout | undefined;
  ipcMain.handle('system:set-share',(event,value,expectedTarget) => {
    if (event.senderFrame !== event.sender.mainFrame || page(event.sender.getURL()) !== widget || typeof value !== 'boolean') return null;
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
  });
  ipcMain.handle('system:read',async (event,request) => {
    const source = page(event.sender.getURL());
    if (!allowed.has(source) || event.senderFrame !== event.sender.mainFrame) return null;
    if (request?.deviceInfo) {
      if (source !== dashboard) return null;
      const info = await readDevice();
      return closed ? null : info;
    }
    if (request?.prefs) return prefs();
    const rank = request?.rank === true;
    if (rank) {
      clearTimeout(rankTimeout);
      rankReads++;
    }
    try {
      const needIo = request?.needIo !== false;
      const snapshot = await service.snapshot(rank,request?.fleet === true,Number(request?.since)||0,needIo);
      if (closed) return null;
      let details;
      if (rank && snapshot.local && source===dashboard) {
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
        if (closed) return null;
        const ids = new Set(Array.isArray(request.icons) ? request.icons.slice(0,12) : []);
        details = {sensors:sensors(),top:{},revision:table?.revision,
          icons:table ? await icons.decorate(table.rows.filter(r=>ids.has(r.pid))) : [],
          processes:!table || request.revision===table.revision ? undefined : table.rows};
      } else {
        const field = request?.field;
        const top = rank && ['cpu','ram','read'].includes(field)
          ? {[field]:await icons.decorate(snapshot.top[field] || [])} : {};
        details = {top};
      }
      if (closed) return null;
      // Sampling, table and icon reads can outlive a change of Hub or device.
      if (snapshot.generation !== service.currentGeneration()) throw Error('system binding changed');
      return {...snapshot,...details,insecureHub:target?.insecureHub ?? false};
    } finally {
      // A slow Dashboard table can outlive a concurrent Dock read.
      if (rank && --rankReads === 0 && !closed) {
        rankTimeout = setTimeout(() => service.stopRanking(), 4000).unref();
      }
    }
  });
  function close() {
    closed = true;
    app.off('will-quit', close);
    ipcMain.removeHandler('system:read');
    ipcMain.removeHandler('system:set-share');
    clearTimeout(rankTimeout);
    service.close();
    sampler.close(); // Device-only reads can start a worker before the service samples.
    sensors.close();
    icons.clear();
    // Dock windows receive cells rather than the widget's settings pushes.
    sendPrefs(null);
  }
  app.once('will-quit', close);
  // A paused Dashboard or a blocked Dock read may never get a replacement snapshot.
  function syncSystemBinding() {
    const generation = service.currentGeneration();
    if (generation !== publishedGeneration) publishPrefs(generation);
  }
  return { syncBinding: syncSystemBinding, close };
}
