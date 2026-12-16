// @ts-check
'use strict';

const { readWindowsProcessStarts } = require('../windowsProcessStarts');
const { pdhQuery } = require('./pdh');

function windows() {
  const meters = pdhQuery(['\\Network Interface(*)\\Bytes Received/sec','\\Network Interface(*)\\Bytes Sent/sec',
    '\\PhysicalDisk(_Total)\\Disk Read Bytes/sec','\\PhysicalDisk(_Total)\\Disk Write Bytes/sec',
    '\\GPU Engine(*)\\Utilization Percentage','\\GPU Adapter Memory(*)\\Dedicated Usage','\\GPU Adapter Memory(*)\\Shared Usage']);
  /** @type {ReturnType<typeof pdhQuery> | undefined} */
  let ranking;
  /** @type {Map<number,number>} */
  let processGpu = new Map();
  // PDH has no creation time. Read it once per process so a reused PID is a
  // new process, as on the other platforms.
  /** @type {Map<number, {name:string, start:number|undefined}>} */
  let starts = new Map();
  /** @param {Map<string,number>} map */
  const sum = map => map.size ? [...map.values()].reduce((a,b) => a+b,0) : undefined;
  return {
    counters() {
      const [rx,tx,r,w,g,dedicated,shared] = meters.sample();
      // Like Task Manager: sum each engine across processes; an adapter is as
      // busy as its busiest engine. Instances are keyed by the adapter's LUID.
      const engines = new Map();
      /** @type {Map<number,number>} */
      const byPid = new Map();
      for (const [key,n] of g) {
        const engine = key.replace(/^pid_\d+_/, '');
        engines.set(engine, (engines.get(engine) || 0)+n);
        // A process is as busy as its busiest engine, as in Task Manager.
        const pid = Number(key.match(/^pid_(\d+)_/)?.[1]);
        if (pid) byPid.set(pid, Math.min(100, Math.max(byPid.get(pid) || 0, n)));
      }
      processGpu = byPid;
      /** @type {Map<string,{id:string,busy:number,dedicated?:number,shared?:number}>} */
      const adapters = new Map();
      const adapter = (/** @type {string} */ key) => {
        const id = key.match(/^luid_(0x[0-9a-f]+_0x[0-9a-f]+)/i)?.[1].toLowerCase();
        if (!id) return;
        let found = adapters.get(id);
        if (!found) adapters.set(id, found = { id, busy:0 });
        return found;
      };
      for (const [engine,n] of engines) {
        const found = adapter(engine);
        if (found) found.busy = Math.min(100, Math.max(found.busy, n));
      }
      for (const [key,n] of dedicated) { const found = adapter(key); if (found) found.dedicated = n; }
      for (const [key,n] of shared) { const found = adapter(key); if (found) found.shared = n; }
      const gpus = [...adapters.values()];
      return { rates: { rx:sum(rx), tx:sum(tx), read:sum(r), write:sum(w) },
        gpu:gpus.length ? Math.max(...gpus.map(gpu => gpu.busy)) : undefined, gpus };
    },
    processes() {
      ranking ??= pdhQuery(['ID Process','% Processor Time','Working Set - Private','IO Read Bytes/sec','IO Write Bytes/sec','Creating Process ID']
        .map(name => '\\Process(*)\\'+name));
      const [ids,cpu,ram,read,write,parents] = ranking.sample();
      const rows = [...ids].filter(([key,pid]) => pid > 0 && key !== '_Total').map(([key,pid]) =>
        ({ pid, ppid:parents.get(key), name:key.replace(/#\d+$/,''), ram:ram.get(key), rates:{ cpu:cpu.get(key), gpu:processGpu.get(pid) ?? 0, read:read.get(key), write:write.get(key) } }));
      const unknown = rows.filter(row => starts.get(row.pid)?.name !== row.name).map(row => row.pid);
      const created = unknown.length ? readWindowsProcessStarts(unknown) : new Map();
      /** @type {typeof starts} */
      const next = new Map();
      for (const row of rows) {
        const known = starts.get(row.pid);
        const start = known?.name === row.name ? known.start : created.get(row.pid);
        next.set(row.pid, { name:row.name, start });
        if (start !== undefined) Object.assign(row, { start });
      }
      starts = next;
      return rows;
    },
    stopRanking() { ranking?.close(); ranking = undefined; starts = new Map(); },
    close() { meters.close(); ranking?.close(); }
  };
}
module.exports = { windows };
