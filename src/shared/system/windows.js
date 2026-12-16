// @ts-check
'use strict';

const os = require('node:os');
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
  // new process, as on the other platforms. Elapsed Time dates a process to
  // within a second, which tells a same-named process on a reused PID apart.
  /** @type {Map<number, {name:string, start:number|undefined, born:number|undefined}>} */
  let starts = new Map();
  // When one of several same-named processes exits, PDH renumbers the
  // instances; a renumbered instance's first rate uses another process's base.
  /** @type {Map<string,number>} */
  let owners = new Map();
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
      /** @type {Map<string,{id:string,busy?:number,dedicated?:number,shared?:number}>} */
      const adapters = new Map();
      const adapter = (/** @type {string} */ key) => {
        const id = key.match(/^luid_(0x[0-9a-f]+_0x[0-9a-f]+)/i)?.[1].toLowerCase();
        if (!id) return;
        let found = adapters.get(id);
        if (!found) adapters.set(id, found = { id });
        return found;
      };
      for (const [engine,n] of engines) {
        const found = adapter(engine);
        if (found) found.busy = Math.min(100, Math.max(found.busy ?? 0, n));
      }
      for (const [key,n] of dedicated) { const found = adapter(key); if (found) found.dedicated = n; }
      for (const [key,n] of shared) { const found = adapter(key); if (found) found.shared = n; }
      const gpus = [...adapters.values()];
      // Memory counters alone leave utilization unknown, not idle.
      const busy = gpus.flatMap(gpu => gpu.busy === undefined ? [] : [gpu.busy]);
      return { rates: { rx:sum(rx), tx:sum(tx), read:sum(r), write:sum(w) },
        gpu:busy.length ? Math.max(...busy) : undefined, gpus };
    },
    processes() {
      ranking ??= pdhQuery(['ID Process','% Processor Time','Working Set - Private','IO Read Bytes/sec','IO Write Bytes/sec','Creating Process ID','Elapsed Time']
        .map(name => '\\Process(*)\\'+name));
      const [ids,cpu,ram,read,write,parents,elapsed] = ranking.sample();
      // Like Task Manager, a process's CPU is a share of every logical
      // processor, not only those this app's affinity allows.
      const processors = os.cpus().length || 1;
      const now = Date.now();
      /** @type {Map<number,number>} */
      const born = new Map();
      // Without GPU Engine counters per-process GPU is unknown, not zero.
      const gpuKnown = processGpu.size > 0;
      const previous = owners;
      owners = new Map(ids);
      const rows = [...ids].filter(([key,pid]) => pid > 0 && key !== '_Total').map(([key,pid]) => {
        const age = elapsed.get(key);
        if (age !== undefined) born.set(pid, now-age*1000);
        const moved = previous.has(key) && previous.get(key) !== pid, used = cpu.get(key);
        return { pid, ppid:parents.get(key), name:key.replace(/#\d+$/,''), ram:ram.get(key),
          rates:{ cpu:moved || used === undefined ? undefined : used/processors, gpu:gpuKnown ? processGpu.get(pid) ?? 0 : undefined,
            read:moved ? undefined : read.get(key), write:moved ? undefined : write.get(key) } };
      });
      const unknown = new Set(rows.filter(row => {
        const known = starts.get(row.pid), at = born.get(row.pid);
        return known?.name !== row.name || known.start === undefined ||
          (at !== undefined && known.born !== undefined && Math.abs(at-known.born) > 5000);
      }).map(row => row.pid));
      const created = unknown.size ? readWindowsProcessStarts([...unknown]) : new Map();
      /** @type {typeof starts} */
      const next = new Map();
      for (const row of rows) {
        const known = starts.get(row.pid);
        const fresh = unknown.has(row.pid) || !known;
        const start = fresh ? created.get(row.pid) : known.start;
        next.set(row.pid, { name:row.name, start, born:fresh ? born.get(row.pid) : known.born });
        if (start !== undefined) Object.assign(row, { start });
      }
      starts = next;
      return rows;
    },
    stopRanking() { ranking?.close(); ranking = undefined; starts = new Map(); owners = new Map(); },
    close() { meters.close(); ranking?.close(); }
  };
}
module.exports = { windows };
