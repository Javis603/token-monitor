// @ts-check
'use strict';
const os = require('node:os');
/** @typedef {{rx?:number,tx?:number,read?:number,write?:number,cpu?:number,gpu?:number}} Counts */
/** @typedef {{id:string,busy?:number,dedicated?:number,shared?:number,total?:number}} Gpu */
/** @typedef {Counts & {ram?:number,gpus?:Gpu[],rates?:Counts,ticks?:{busy:number,idle:number}}} Raw */
/** @typedef {Raw & {pid:number,start?:number,ppid?:number,name?:string,gpuTime?:number}} Task */
/** @typedef {{counters:()=>Raw, io?:()=>Raw, processes?:()=>Task[],label?:(pid:number)=>string,close?:()=>void,stopRanking?:()=>void}} Source */
/** @param {number|undefined} n @param {number|undefined} before @param {number} ms */
function rate(n,before,ms) {
  return n != null && before != null && n >= before && ms > 0 ? (n-before)*1000/ms : null;
}
/** @param {number|null} [macHost] The agent owns its port. A worker with no borrowed port uses Node counters.
 * @returns {Source} */
function platform(macHost) {
  try {
    if (process.platform === 'darwin' && macHost !== null) return require('./mac').mac(macHost);
    if (process.platform === 'win32') return require('./windows').windows();
    if (process.platform === 'linux') return require('./linux').linux();
  } catch { /* CPU and memory are still available through Node. */ }
  return {counters:()=>({})};
}
/** @param {Source} source */
function createSampler(source = platform()) {
  const total = os.totalmem();
  let last = 0, lastIO = -Infinity, lastRank = 0;
  /** @type {Raw} */
  let previous = {};
  /** @type {Raw} */
  let disk = {};
  /** @type {Map<number,Task>} */
  let tasks = new Map();
  let busy = NaN, idle = NaN;
  /** @type {{gpu?:number,gpus?:Gpu[],read?:number|null,write?:number|null}} */
  let cachedIo = {};
  function sample(now = performance.now(), needIo = true) {
    const c = source.counters();
    const times = c.ticks ?? os.cpus().reduce((a,{times:t}) => {
      a.busy += t.user+t.sys+t.nice+t.irq;
      a.idle += t.idle;
      return a;
    },{busy:0,idle:0});
    const b = times.busy-busy, i = times.idle-idle;
    busy = times.busy; idle = times.idle;
    const cpu = b>=0 && i>=0 && b+i>0 ? 100*b/(b+i) : null;
    const ms = now-last;
    if (needIo && source.io && now-lastIO >= 1900) {
      const d = source.io();
      cachedIo = { gpu:d.gpu,gpus:d.gpus,read:rate(d.read,disk.read,now-lastIO),write:rate(d.write,disk.write,now-lastIO) };
      disk = d; lastIO = now;
    }
    // Compact polls leave gaps in history without discarding the disk baseline.
    const io = needIo ? cachedIo : {};
    const ram = c.ram ?? total-os.freemem();
    const row = { cpu, total, ram:Math.min(total,Math.max(0,ram)),
      rx:c.rates?.rx ?? rate(c.rx,previous.rx,ms), tx:c.rates?.tx ?? rate(c.tx,previous.tx,ms),
      gpu:c.gpu ?? io.gpu ?? null, ...(c.gpus || io.gpus ? {gpus:c.gpus || io.gpus} : {}), read:c.rates?.read ?? io.read ?? null, write:c.rates?.write ?? io.write ?? null };
    previous = c; last = now;
    return row;
  }
  /** @type {ReturnType<typeof measureTasks>} */
  let current = [];
  function measureTasks(now = performance.now()) {
    const next = new Map();
    const rows = (source.processes?.() || []).map(task => {
      const old = tasks.get(task.pid);
      const prev = old?.start === task.start ? old : undefined;
      next.set(task.pid,task);
      const cpu = rate(task.cpu,prev?.cpu,now-lastRank);
      // GPU time is cumulative nanoseconds where the OS has no rate.
      const gpu = rate(task.gpuTime,prev?.gpuTime,now-lastRank);
      return { pid:task.pid,ppid:task.ppid,start:task.start,name:task.name,ram:task.ram,cpu:task.rates?.cpu ?? (cpu == null ? null : cpu/10),
        gpu:task.rates?.gpu ?? (gpu == null ? null : Math.min(100,gpu/1e7)),
        read:task.rates?.read ?? rate(task.read,prev?.read,now-lastRank),
        write:task.rates?.write ?? rate(task.write,prev?.write,now-lastRank) };
    });
    tasks = next; lastRank = now;
    return rows;
  }
  function rank(now = performance.now()) {
    const rows = current = measureTasks(now);
    // Dock bubbles show two rows. The Dashboard sorts the full process list locally.
    return Object.fromEntries((/** @type {const} */ (['cpu','ram','read'])).map(key =>
      [key,rows.filter(r=>Number(r[key])>0).sort((a,b)=>Number(b[key])-Number(a[key])).slice(0,2)
        .map(r=>({name:r.name || source.label?.(r.pid) || String(r.pid),pid:r.pid,value:r[key]}))]));
  }
  function processList() {
    return current.map(r=>({...r,name:r.name || source.label?.(r.pid) || String(r.pid)}));
  }
  return {sample,rank,processList,stopRanking(){ current=[]; tasks.clear(); source.stopRanking?.(); },close(){source.close?.();}};
}
module.exports = {createSampler,platform,rate};
