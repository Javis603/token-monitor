// @ts-check
'use strict';

// English paths let PDH resolve localized counter names. The OS computes rates
// between collections. Wildcard instances are read together, never via a shell.
function windows() {
  const ffi = require('koffi');
  const pdh = ffi.load('pdh.dll');
  const open = pdh.func('int PdhOpenQueryW(void*, uintptr_t, _Out_ void**)');
  const add = pdh.func('int PdhAddEnglishCounterW(void*, const char16_t*, uintptr_t, _Out_ void**)');
  const collect = pdh.func('int PdhCollectQueryData(void*)');
  const read = pdh.func('int PdhGetFormattedCounterArrayW(void*, uint, uint*, uint*, void*)');
  const close = pdh.func('int PdhCloseQuery(void*)');
  const item = ffi.struct({ name:'str16', status:'uint32', value:'double' });
  /** @param {string[]} paths */
  function query(paths) {
    const q = [null];
    if (open(null, 0, q)) throw Error('PDH unavailable');
    const handles = paths.map(path => {
      const out = [null];
      return add(q[0], path, 0, out) ? null : out[0];
    });
    return {
      close: () => close(q[0]),
      sample() {
        const failed = collect(q[0]);
        return handles.map(handle => {
          /** @type {Map<string, number>} */
          const entries = new Map();
          if (failed || !handle) return entries;
          const size = new Uint32Array(1), count = new Uint32Array(1);
          const flags = 0x8200; // DOUBLE | NOCAP100
          read(handle, flags, size, count, null);
          if (!size[0] || size[0] > 16777216) return entries;
          const data = Buffer.alloc(size[0]);
          if (read(handle, flags, size, count, data)) return entries;
          for (let i=0; i<count[0]; i++) {
            const row = ffi.decode(data, i*ffi.sizeof(item), item);
            if (row.status <= 1 && Number.isFinite(row.value)) entries.set(row.name, row.value);
          }
          return entries;
        });
      }
    };
  }
  const meters = query(['\\Network Interface(*)\\Bytes Received/sec','\\Network Interface(*)\\Bytes Sent/sec',
    '\\PhysicalDisk(_Total)\\Disk Read Bytes/sec','\\PhysicalDisk(_Total)\\Disk Write Bytes/sec',
    '\\GPU Engine(*)\\Utilization Percentage']);
  /** @type {ReturnType<typeof query> | undefined} */
  let ranking;
  /** @param {Map<string,number>} map */
  const sum = map => map.size ? [...map.values()].reduce((a,b) => a+b,0) : undefined;
  return {
    counters() {
      const [rx,tx,r,w,g] = meters.sample();
      const engines = new Map();
      for (const [key,n] of g) {
        const engine = key.replace(/^pid_\d+_/, '');
        engines.set(engine, (engines.get(engine) || 0)+n);
      }
      return { rates: { rx:sum(rx), tx:sum(tx), read:sum(r), write:sum(w) },
        gpu:engines.size ? Math.min(100, Math.max(...engines.values())) : undefined };
    },
    processes() {
      ranking ??= query(['ID Process','% Processor Time','Working Set - Private','IO Read Bytes/sec','IO Write Bytes/sec','Creating Process ID']
        .map(name => '\\Process(*)\\'+name));
      const [ids,cpu,ram,read,write,parents] = ranking.sample();
      return [...ids].filter(([key,pid]) => pid > 0 && key !== '_Total').map(([name,pid]) =>
        ({ pid, ppid:parents.get(name), name:name.replace(/#\d+$/,''), ram:ram.get(name), rates:{ cpu:cpu.get(name), read:read.get(name), write:write.get(name) } }));
    },
    stopRanking() { ranking?.close(); ranking = undefined; },
    close() { meters.close(); ranking?.close(); }
  };
}
module.exports = { windows };
