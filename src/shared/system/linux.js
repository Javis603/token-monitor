// @ts-check
'use strict';
const fs = require('node:fs');
/** @param {string} path */
function read(path) {
  try { return fs.readFileSync(path,'utf8').trim(); } catch { return ''; }
}
function linux() {
  const ticks = Number(require('koffi').load(null).func('long sysconf(int)')(2)); // _SC_CLK_TCK
  function counters() {
    const available = read('/proc/meminfo').match(/MemAvailable:\s+(\d+)/);
    const ram = available ? require('node:os').totalmem()-Number(available[1])*1024 : undefined;
    let rx=0, tx=0, found=false;
    for (const line of read('/proc/net/dev').split('\n').slice(2)) {
      const [name,data] = line.trim().split(':');
      if (!data || name === 'lo' || /^(veth|docker|br-|virbr)/.test(name)) continue;
      const values = data.trim().split(/\s+/);
      found = true;
      rx += +values[0]; tx += +values[8];
    }
    return found ? {ram,rx,tx} : {ram};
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
      const busy = value('gpu_busy_percent'), dedicated = value('mem_info_vram_used'), total = value('mem_info_vram_total');
      if (busy !== undefined || dedicated !== undefined) gpus.push({ id, busy, dedicated, total });
    }
    const busy = gpus.map(gpu => gpu.busy).filter(n => Number.isFinite(n)).map(Number);
    return { gpu:busy.length ? Math.max(...busy) : undefined, gpus:gpus.length ? gpus : undefined,
      read:disks ? readBytes : undefined, write:disks ? write : undefined };
  }
  function processes() {
    const rows = [];
    for (const id of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const base = '/proc/'+id;
      const stat = read(base+'/stat');
      const end = stat.lastIndexOf(')');
      if (end < 0) continue;
      const v = stat.slice(end+2).split(' ');
      const bytes = read(base+'/io');
      const rss = read(base+'/status').match(/VmRSS:\s+(\d+)/);
      rows.push({ pid:+id, ppid:+v[1], name:stat.slice(stat.indexOf('(')+1,end), start:+v[19],
        cpu:(+v[11]+ +v[12])*1000/ticks, ram:rss ? +rss[1]*1024 : undefined,
        read:Number(bytes.match(/^read_bytes: (\d+)/m)?.[1]), write:Number(bytes.match(/^write_bytes: (\d+)/m)?.[1]) });
    }
    return rows;
  }
  return { counters, processes, io };
}
module.exports = { linux };
