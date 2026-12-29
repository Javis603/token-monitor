// @ts-check
'use strict';
const fs = require('node:fs');
/** @param {string} path */
function read(path) {
  try { return fs.readFileSync(path,'utf8').trim(); } catch { return ''; }
}
/** @typedef {{ns?:number,cycles?:number,total?:number,capacity:number,at?:number}} Engine */
// DRM per-client usage (Documentation/gpu/drm-usage-stats.rst): busy time in
// nanoseconds, or busy and total cycles, for each engine class.
/** @param {string} text */
function parseDrmFdinfo(text) {
  /** @type {Map<string,Engine>} */
  const engines = new Map();
  let client = '', device = '';
  /** @param {string} name */
  const engine = name => { let e = engines.get(name); if (!e) engines.set(name, e = {capacity:1}); return e; };
  for (const line of text.split('\n')) {
    const match = line.match(/^(drm-[\w-]+):\s*(\S+)/);
    if (!match) continue;
    const [, key, value] = match;
    if (key === 'drm-client-id') client = value;
    else if (key === 'drm-pdev') device = value;
    else if (key.startsWith('drm-engine-capacity-')) engine(key.slice(20)).capacity = Number(value) || 1;
    else if (key.startsWith('drm-engine-')) engine(key.slice(11)).ns = Number(value);
    else if (key.startsWith('drm-total-cycles-')) engine(key.slice(17)).total = Number(value);
    else if (key.startsWith('drm-cycles-')) engine(key.slice(11)).cycles = Number(value);
  }
  return client && engines.size ? {client:device+'/'+client, device, engines} : undefined;
}
/** @param {Engine} now @param {Engine|undefined} before @param {number} ms */
function engineBusy(now, before, ms) {
  if (!before) return undefined;
  const share = now.cycles !== undefined && now.total !== undefined && before.cycles !== undefined && before.total !== undefined
    ? (now.total > before.total ? (now.cycles-before.cycles)/(now.total-before.total) : undefined)
    : now.ns !== undefined && before.ns !== undefined && ms > 0 ? (now.ns-before.ns)/(ms*1e6) : undefined;
  return share === undefined || share < 0 ? undefined : Math.min(100, 100*share/now.capacity);
}
// Count the underlying links, not both the links and the traffic carried
// over a VPN, VLAN or bond. Containers may expose only virtual interfaces.
/** @param {string} text */
function networkTotals(text) {
  const links = text.split('\n').slice(2).map(line => line.trim().split(':'))
    .filter(([name, data]) => data && name !== 'lo' && !/^(veth|docker|br-|virbr)/.test(name));
  if (!links.length) return {};
  const devices = links.length > 1 ? links.filter(([name]) => fs.existsSync('/sys/class/net/'+name+'/device')) : links;
  const base = devices.length ? devices : links.filter(([name]) => !/^(wg|tun|tap|tailscale|bond)\d+$|\.\d+$/.test(name));
  let rx = 0, tx = 0;
  for (const [,data] of base.length ? base : links) {
    const values = data.trim().split(/\s+/);
    rx += +values[0];
    tx += +values[8];
  }
  return {rx,tx};
}

function linux() {
  /** @type {Map<string,Engine>} */
  let clients = new Map();
  // Only the user's own processes expose their file descriptors. A process is
  // as busy as its busiest engine class; a shared client counts once.
  /** @param {string} node */
  function nodeDevice(node) {
    try { return fs.realpathSync('/sys/class/drm/'+require('node:path').basename(node)+'/device'); } catch { return node; }
  }
  /** @param {string[]} ids */
  function gpuUsage(ids) {
    const now = performance.now();
    /** @type {Map<string,Engine>} */
    const next = new Map();
    /** @type {Map<number,number>} */
    const usage = new Map();
    const seen = new Set();
    for (const id of ids) {
      let fds;
      try { fds = fs.readdirSync('/proc/'+id+'/fd'); } catch { continue; }
      /** @type {Map<string,number>} */
      const engines = new Map();
      let pending = false;
      for (const fd of fds) {
        let target;
        try { target = fs.readlinkSync('/proc/'+id+'/fd/'+fd); } catch { continue; }
        if (!target.startsWith('/dev/dri/')) continue;
        const info = parseDrmFdinfo(read('/proc/'+id+'/fdinfo/'+fd));
        if (!info) { pending = true; continue; }
        // A non-PCI adapter has no drm-pdev; its card and render nodes share
        // one sysfs device.
        const adapter = info.device || nodeDevice(target), client = info.device ? info.client : adapter+info.client;
        if (seen.has(client)) continue;
        seen.add(client);
        for (const [name, engine] of info.engines) {
          const key = client+'/'+name, before = clients.get(key);
          const busy = engineBusy(engine, before, now-(before?.at ?? now));
          // A counter may dip briefly (drm-usage-stats); keep the larger
          // baseline until it catches up rather than count work twice.
          next.set(key, before && busy === undefined ? before : {...engine, at:now});
          // Engines of the same class on different adapters stay separate.
          const engineKey = adapter+'/'+name;
          if (busy !== undefined) engines.set(engineKey, (engines.get(engineKey) || 0)+busy);
          else pending = true;
        }
      }
      // Missing counters and new clients without a baseline are not measured idle time.
      if (!pending || engines.size) usage.set(+id, Math.min(100, Math.max(0, ...engines.values())));
    }
    clients = next;
    // Without any DRM client exposing usage, per-process GPU is unknown.
    return seen.size ? usage : new Map();
  }

  const ticks = Number(require('koffi').load(null).func('long sysconf(int)')(2)); // _SC_CLK_TCK
  function counters() {
    const available = read('/proc/meminfo').match(/MemAvailable:\s+(\d+)/);
    const ram = available ? require('node:os').totalmem()-Number(available[1])*1024 : undefined;
    return {ram, ...networkTotals(read('/proc/net/dev'))};
  }
  function io() {
    let readBytes=0, write=0, disks=0;
    for (const line of read('/proc/diskstats').split('\n')) {
      const v = line.trim().split(/\s+/);
      if (!/^(?:[svh]d[a-z]+|nvme\d+n\d+|mmcblk\d+|xvd[a-z]+)$/.test(v[2])) continue;
      disks++;
      readBytes+=+v[5]*512; write+=+v[9]*512;
    }
    // Cards are keyed by PCI address. Busy and VRAM files exist only where the
    // driver exposes them (amdgpu, for example).
    const gpus = [];
    for (const card of (fs.existsSync('/sys/class/drm') ? fs.readdirSync('/sys/class/drm') : []).filter(s=>/^card\d+$/.test(s))) {
      const device = '/sys/class/drm/'+card+'/device/';
      const value = (/** @type {string} */ file) => { const text = read(device+file); return text ? Number(text) : undefined; };
      let id = card;
      try { id = require('node:path').basename(fs.realpathSync(device)); } catch { /* Virtual devices keep the card name. */ }
      // Some drivers resume a runtime-suspended GPU to answer these reads.
      if (read(device+'power/runtime_status') === 'suspended') { gpus.push({ id, busy:0 }); continue; }
      const busy = value('gpu_busy_percent'), dedicated = value('mem_info_vram_used'), total = value('mem_info_vram_total');
      if (busy !== undefined || dedicated !== undefined) gpus.push({ id, busy, dedicated, total });
    }
    const busy = gpus.map(gpu => gpu.busy).filter(n => Number.isFinite(n)).map(Number);
    return { gpu:busy.length ? Math.max(...busy) : undefined, gpus:gpus.length ? gpus : undefined,
      read:disks ? readBytes : undefined, write:disks ? write : undefined };
  }
  function processes() {
    const rows = [];
    const ids = fs.readdirSync('/proc').filter(id => /^\d+$/.test(id));
    const gpu = gpuUsage(ids);
    for (const id of ids) {
      const base = '/proc/'+id;
      const stat = read(base+'/stat');
      const end = stat.lastIndexOf(')');
      if (end < 0) continue;
      const v = stat.slice(end+2).split(' ');
      const bytes = read(base+'/io');
      const rss = read(base+'/status').match(/VmRSS:\s+(\d+)/);
      rows.push({ pid:+id, ppid:+v[1], name:stat.slice(stat.indexOf('(')+1,end), start:+v[19],
        cpu:(+v[11]+ +v[12])*1000/ticks, ram:rss ? +rss[1]*1024 : undefined, rates:{gpu:gpu.get(+id)},
        read:Number(bytes.match(/^read_bytes: (\d+)/m)?.[1]), write:Number(bytes.match(/^write_bytes: (\d+)/m)?.[1]) });
    }
    return rows;
  }
  // Ranking restarts from a fresh baseline, as the sampler's task rates do.
  return { counters, processes, io, stopRanking() { clients = new Map(); } };
}
module.exports = { linux, parseDrmFdinfo, engineBusy, networkTotals };
