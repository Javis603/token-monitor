// @ts-check
'use strict';

const os = require('node:os');
const { pdhQuery } = require('./pdh');

const UNIX_EPOCH = 116444736000000000n; // FILETIME ticks (100 ns since 1601)

// SYSTEM_PROCESS_INFORMATION (x64 and arm64), as Task Manager, System
// Informer and psutil read every process in one call: unique PIDs, creation
// time, cumulative CPU time, private working set and I/O transfer counts.
/** @param {Buffer} buffer @param {(offset:number, length:number) => string} imageName */
function parseProcessInformation(buffer, imageName) {
  const rows = [];
  for (let offset = 0; offset + 256 <= buffer.length;) {
    const pid = Number(buffer.readBigUInt64LE(offset+80));
    if (pid) {
      const created = buffer.readBigInt64LE(offset+32);
      rows.push({
        pid, ppid:Number(buffer.readBigUInt64LE(offset+88)),
        name:imageName(offset, buffer.readUInt16LE(offset+56)).replace(/\.exe$/i, ''),
        start:created > UNIX_EPOCH ? Number((created-UNIX_EPOCH)/10000n) : undefined,
        cpu:Number(buffer.readBigInt64LE(offset+40)+buffer.readBigInt64LE(offset+48))/1e4, // ms
        ram:Number(buffer.readBigUInt64LE(offset+8)), // WorkingSetPrivateSize
        read:Number(buffer.readBigUInt64LE(offset+232)), write:Number(buffer.readBigUInt64LE(offset+240))
      });
    }
    const next = buffer.readUInt32LE(offset);
    if (!next) break;
    offset += next;
  }
  return rows;
}

function processInformation() {
  const ffi = require('koffi');
  const query = ffi.load('ntdll.dll').func('int32_t __stdcall NtQuerySystemInformation(int, void*, uint32_t, _Out_ uint32_t*)');
  let buffer = Buffer.alloc(1 << 20);
  /** @param {number} offset @param {number} length */
  const imageName = (offset, length) => {
    const text = length ? ffi.decode(buffer, offset+64, 'void *') : null;
    return text ? String(ffi.decode(text, 'char16_t', length/2)) : '';
  };
  return () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const needed = [0];
      const status = query(5, buffer, buffer.length, needed) >>> 0; // SystemProcessInformation
      if (status === 0) return parseProcessInformation(buffer, imageName);
      if (status !== 0xC0000004) throw Error('NtQuerySystemInformation failed: 0x'+status.toString(16));
      // STATUS_INFO_LENGTH_MISMATCH: processes started since the size was read.
      buffer = Buffer.alloc(Math.max(needed[0], buffer.length) + 65536);
    }
    throw Error('NtQuerySystemInformation kept growing');
  };
}

function windows() {
  const meters = pdhQuery(['\\Network Interface(*)\\Bytes Received/sec','\\Network Interface(*)\\Bytes Sent/sec',
    '\\PhysicalDisk(_Total)\\Disk Read Bytes/sec','\\PhysicalDisk(_Total)\\Disk Write Bytes/sec',
    '\\GPU Engine(*)\\Utilization Percentage','\\GPU Adapter Memory(*)\\Dedicated Usage','\\GPU Adapter Memory(*)\\Shared Usage']);
  // The System object counts every process and thread to answer any of its
  // counters, 7–20 ms a read. Pressure asks for the ready queue only while the
  // CPUs are busy, and it is read at most every 5 s, as often as the kernel
  // updates a Unix load average; pressure averages it over a minute.
  const queueQuery = pdhQuery(['\\System\\Processor Queue Length']);
  let queueAt = -Infinity;
  function queue() {
    const now = performance.now();
    if (now-queueAt < 5000) return undefined;
    queueAt = now;
    return sum(queueQuery.sample()[0]);
  }
  // Signalled when the memory manager reports low available memory, the
  // condition behind Windows' own low-memory warning.
  const kernel = require('koffi').load('kernel32.dll');
  const lowMemory = kernel.func('void* CreateMemoryResourceNotification(int)')(0);
  const queryLow = kernel.func('bool QueryMemoryResourceNotification(void*, _Out_ int*)');
  const closeHandle = kernel.func('bool CloseHandle(void*)');
  /** @type {ReturnType<typeof processInformation> | undefined} */
  let ranking;
  /** @type {Map<number,number>} */
  let processGpu = new Map();
  /** @param {Map<string,number>} map */
  const sum = map => map.size ? [...map.values()].reduce((a,b) => a+b,0) : undefined;
  return {
    counters() {
      const [rx,tx,r,w,g,dedicated,shared] = meters.sample();
      const low = [0];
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
        gpu:busy.length ? Math.max(...busy) : undefined, gpus,
        pressure: { queue, memoryLevel:lowMemory && queryLow(lowMemory, low) ? low[0] ? 2 : 0 : undefined } };
    },
    processes() {
      ranking ??= processInformation();
      // Like Task Manager, a process's CPU is a share of every logical
      // processor, not only those this app's affinity allows.
      const processors = os.cpus().length || 1;
      // Without GPU Engine counters per-process GPU is unknown, not zero.
      const gpuKnown = processGpu.size > 0;
      return ranking().map(row => ({ ...row, cpu:row.cpu/processors,
        rates:{ gpu:gpuKnown ? processGpu.get(row.pid) ?? 0 : undefined } }));
    },
    stopRanking() { ranking = undefined; },
    close() { meters.close(); queueQuery.close(); if (lowMemory) closeHandle(lowMemory); }
  };
}
module.exports = { windows, parseProcessInformation };
