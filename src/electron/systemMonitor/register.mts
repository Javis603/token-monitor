import { sensorReader } from './sensors.mts';
import { deviceReader } from './device.mts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import storage from '../../shared/system/storage.js';
import monitor from '../../shared/system/monitor.js';
import { createHostInfo } from '../../shared/system/hostInfo.js';
import sessionLive from '../../shared/sessionLive.js';
import dashboardModel from '../renderer/dashboard/dashboardModel.js';
import { processIcons } from './processIcons.mts';
import { samplerClient } from './samplerClient.mts';

type ActivityStats = {
  mode?: string;
  localDeviceId?: string;
  devices?: { deviceId: string; stale?: boolean }[];
  periods?: { today?: object; month?: object };
};

type Host = {
  settings(): { systemShareTarget?: string | null; hubMode?: string; hubUrl?: string };
  save(): boolean;
  hub(): { url: string | null; secret: string };
  device(): string;
  transport: typeof fetch;
  fleetStats?(): ActivityStats | null;
};

export function registerSystemMonitor(deps: Host, electron: typeof import('electron')) {
  const {ipcMain,webContents,app} = electron;
  const root = path.join(import.meta.dirname,'../renderer');
  const dashboard = path.join(root,'dashboard','dashboard.html');
  const widget = path.join(root,'index.html');
  const dock = path.join(root,'edgeDock','index.html');
  // A sharing device must keep its worker, and so its CPU and rate baselines,
  // between unwatched publications; a cold sampler has no CPU reading.
  const sampler = samplerClient({idleMs: monitor.UNWATCHED_PUBLISH_MS+5000, onIdle: () => icons.clear()});
  const icons = processIcons(electron, sampler.iconKeys);
  const sensors = sensorReader();
  const readDeviceRaw = deviceReader(app, sampler);
  let cachedGpuName: string | undefined;
  let cachedSystemName: string | undefined;
  const readDevice = async () => {
    const info = await readDeviceRaw();
    const gpu = info?.gpus?.[0]?.name || info?.gpu;
    if (gpu) cachedGpuName = gpu;
    if (info?.system) cachedSystemName = info.system;
    return info;
  };
  const readShareInfo = createHostInfo({ gpu: () => cachedGpuName, system: () => cachedSystemName });
  const tables = new WeakMap<object,Awaited<ReturnType<typeof sampler.table>>>();
  const allowed = new Set([dashboard,widget,dock]);
  const activityCache = new WeakMap<ActivityStats, Map<string, { count: number; expiresAt: number }>>();
  function fleetActivity(localId: string, remoteIds: string[]) {
    const stats = deps.fleetStats?.();
    if (!stats) return {};
    let readings = activityCache.get(stats);
    if (!readings) {
      readings = new Map();
      activityCache.set(stats, readings);
    }
    const now = Date.now();
    const {hubMode,hubUrl} = deps.settings();
    const counts = new Map<string, number>();
    for (const id of [localId,...remoteIds]) {
      const device = stats.devices?.find(device => device.deviceId === id);
      if (device?.stale || (!device && !(id === localId && (stats.mode === 'local' || stats.localDeviceId === localId)))) continue;
      let reading = readings.get(id);
      if (!reading || reading.expiresAt <= now) {
        let filteredExpiry = Infinity;
        const rows = dashboardModel.buildSessionList({
          // Match the Dashboard's live view, where all-time session detail is loaded separately.
          stats: { ...stats, periods: { today:stats.periods?.today, month:stats.periods?.month } },
          selectedDeviceId:id, settings:{ deviceId:localId, hubMode, hubUrl }, nowMs:now,
          onFilteredActivityExpiry: expiresAt => { filteredExpiry = Math.min(filteredExpiry, expiresAt); }
        });
        const members = rows.flatMap(row => row.groupRows || [row]);
        const expiry = sessionLive.nextSessionStatusChangeAt(members.map(member => member.raw), now);
        reading = { count:rows.filter(row => row.isActive).length, expiresAt:Math.min(expiry || Infinity, filteredExpiry, now+30000) };
        readings.set(id, reading);
      }
      counts.set(id, reading.count);
    }
    return Object.fromEntries(counts);
  }
  function page(url: string) {
    try { return fileURLToPath(url); } catch { return ''; }
  }
  let target: {url: string; deviceId: string; hash: string} | undefined;
  function config() {
    const {url,secret} = deps.hub();
    const deviceId = deps.device();
    if (!secret || !url) target = undefined;
    else if (target?.url !== url || target.deviceId !== deviceId) {
      target = {url, deviceId, hash: createHash('sha256').update(JSON.stringify([url, deviceId])).digest('hex')};
    }
    const shareTarget = target?.hash ?? null;
    const savedTarget = deps.settings().systemShareTarget;
    return {url,secret,deviceId,shareTarget,hasSavedApproval:Boolean(savedTarget),share:shareTarget!==null && savedTarget===shareTarget};
  }
  const service = monitor.createMonitor(config,deps.transport,() => sampler,readShareInfo);
  service.configure();
  let publishedGeneration = service.currentGeneration();
  function prefs({share,shareTarget,hasSavedApproval} = config(), generation = service.currentGeneration()) {
    return {share,shareTarget,hasSavedApproval,generation};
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
    if (request?.storageOnly === true) return storage.poll();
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
      const localBase = request?.needStorage === true && snapshot.local
        ? {...snapshot.local, storage:storage.current()} : snapshot.local;
      const local = localBase && request?.fleet === true && source === dashboard
        ? {...localBase, info:readShareInfo()} : localBase;
      const activity = source === dock && request?.fleet === true && request.fleetActivity === true
        ? { activeSessionsByDevice:fleetActivity(snapshot.localDeviceId, snapshot.remote.map(row => row.deviceId)) } : {};
      return {...snapshot,local,...details,...activity};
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
