// @ts-check
'use strict';

// Mach send rights belong to the process. A desktop worker borrows its
// parent's port so even forced termination releases the right on exit.
function openMacHost() {
  const ffi = require('koffi');
  const lib = ffi.load('/usr/lib/libSystem.B.dylib');
  const task = ffi.decode(lib.symbol('mach_task_self_', 'uint'), 'uint');
  const deallocate = lib.func('int mach_port_deallocate(uint, uint)');
  let port = lib.func('uint mach_host_self()')();
  return { port, close() {
    if (port) deallocate(task, port);
    port = 0;
  } };
}

// 64-bit Darwin ABI. Keep native pointers inside synchronous calls and release
// each owned IOKit/CoreFoundation reference before returning to the caller.
/** @param {number} [borrowedHost] */
function mac(borrowedHost) {
  const ffi = require('koffi');
  const lib = ffi.load('/usr/lib/libSystem.B.dylib');
  const io = ffi.load('/System/Library/Frameworks/IOKit.framework/IOKit');
  const cf = ffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const sysctl = lib.func('int sysctl(int*, uint, void*, size_t*, void*, size_t)');
  const stats = lib.func('int host_statistics64(uint, int, void*, uint*)');
  const page = lib.func('int getpagesize()')();
  const list = lib.func('int proc_listallpids(void*, int)');
  const usage = lib.func('int proc_pid_rusage(int, int, void*)');
  const name = lib.func('int proc_name(int, void*, uint)');
  const timebase = new Uint32Array(2);
  lib.func('int mach_timebase_info(void*)')(timebase);
  const factor = timebase[0] / timebase[1] / 1e6;
  const matching = io.func('void* IOServiceMatching(const char*)');
  const services = io.func('int IOServiceGetMatchingServices(uint, void*, uint*)');
  const next = io.func('uint IOIteratorNext(uint)');
  const release = io.func('int IOObjectRelease(uint)');
  const property = io.func('void* IORegistryEntryCreateCFProperty(uint, void*, void*, uint)');
  const free = cf.func('void CFRelease(void*)');
  const key = cf.func('void* CFStringCreateWithCString(void*, const char*, uint)');
  const get = cf.func('void* CFDictionaryGetValue(void*, void*)');
  const type = cf.func('ulong CFGetTypeID(void*)');
  const dict = cf.func('ulong CFDictionaryGetTypeID()')();
  const numeric = cf.func('ulong CFNumberGetTypeID()')();
  const number = cf.func('bool CFNumberGetValue(void*, int, void*)');
  const childIterator = io.func('int IORegistryEntryGetChildIterator(uint, const char*, uint*)');
  const text = cf.func('bool CFStringGetCString(void*, void*, long, uint)');
  const length = cf.func('long CFArrayGetCount(void*)');
  const at = cf.func('void* CFArrayGetValueAtIndex(void*, long)');
  const stringType = cf.func('ulong CFStringGetTypeID()')();
  const arrayType = cf.func('ulong CFArrayGetTypeID()')();
  /** @param {string} kind @param {string} group @param {string[]} names */
  function values(kind, group, names) {
    const it = new Uint32Array(1);
    const match = matching(kind);
    if (!match || services(0, match, it)) return [];
    const keys = [group, ...names].map(s => key(null, s, 0x08000100));
    /** @type {number[]} */
    const totals = [];
    try {
      for (let id; (id = next(it[0]));) {
        const data = property(id, keys[0], null, 0);
        release(id);
        if (!data) continue;
        try {
          if (type(data) !== dict) continue;
          const row = names.map((_, i) => {
            const value = get(data, keys[i+1]);
            const out = new Float64Array(1);
            return value && type(value) === numeric && number(value, 13, out) ? out[0] : NaN;
          });
          if (row.every(Number.isFinite)) {
            for (const [i, n] of row.entries()) totals[i] = (totals[i] || 0) + n;
            if (kind === 'IOAccelerator') break;
          }
        } finally { free(data); }
      }
    } finally { keys.forEach(k => free(k)); release(it[0]); }
    return totals;
  }
  const mib = new Int32Array([4, 17, 0, 0, 6, 0]); // NET_RT_IFLIST2
  let buf = Buffer.alloc(65536);
  function counters() {
    const info = new Uint32Array(104);
    const count = new Uint32Array([info.length]);
    const ram = stats(host, 4, info, count) || count[0] < 36 ? undefined
      : (info[3] + info[32] + info[35] - info[22]) * page;
    // Reuse our host right. os.cpus() retains one per call on macOS with Node 24.24.
    count[0] = 4; // HOST_CPU_LOAD_INFO: user, system, idle, nice
    const ticks = stats(host, 3, info, count) || count[0] !== 4
      ? { busy: NaN, idle: NaN }
      : { busy: info[0] + info[1] + info[3], idle: info[2] };
    const size = new BigUint64Array([BigInt(buf.length)]);
    if (sysctl(mib, 6, buf, size, null, 0)) {
      if (buf.length < 1048576) buf = Buffer.alloc(buf.length * 2);
      return { ram, ticks };
    }
    let rx = 0, tx = 0;
    for (let i = 0; i + 4 <= Number(size[0]);) {
      const len = buf.readUInt16LE(i);
      if (!len || i + len > Number(size[0])) break;
      // if_msghdr2 followed by sockaddr_dl, only physical en* interfaces.
      if (buf[i+3] === 18 && len >= 170 && buf[i+165] >= 2 && buf.toString('ascii', i+168, i+170) === 'en') {
        rx += Number(buf.readBigUInt64LE(i+96));
        tx += Number(buf.readBigUInt64LE(i+104));
      }
      i += len;
    }
    return { ram, ticks, rx, tx };
  }
  // GPU time per process, as Activity Monitor and Stats read it: each Metal
  // client of an accelerator names its creating PID and accumulates GPU time.
  function gpuTimes() {
    /** @type {Map<number,number>} */
    const times = new Map();
    const it = new Uint32Array(1), clients = new Uint32Array(1);
    const match = matching('IOAccelerator');
    if (!match || services(0, match, it)) return times;
    const keys = ['IOUserClientCreator', 'AppUsage', 'accumulatedGPUTime'].map(s => key(null, s, 0x08000100));
    const label = Buffer.alloc(64), value = new Float64Array(1);
    try {
      for (let accelerator; (accelerator = next(it[0]));) {
        try {
          if (childIterator(accelerator, 'IOService', clients)) continue;
          try {
            for (let client; (client = next(clients[0]));) {
              try {
                const creator = property(client, keys[0], null, 0);
                if (!creator) continue;
                let pid = 0;
                try {
                  if (type(creator) === stringType && text(creator, label, label.length, 0x08000100)) {
                    pid = Number(label.toString('utf8', 0, label.indexOf(0)).match(/^pid (\d+),/)?.[1]);
                  }
                } finally { free(creator); }
                const usage = pid ? property(client, keys[1], null, 0) : null;
                if (!usage) continue;
                try {
                  if (type(usage) !== arrayType) continue;
                  for (let i = 0, n = length(usage); i < n; i++) {
                    const queue = at(usage, i);
                    const time = queue && type(queue) === dict ? get(queue, keys[2]) : null;
                    if (time && type(time) === numeric && number(time, 13, value)) times.set(pid, (times.get(pid) || 0) + value[0]);
                  }
                } finally { free(usage); }
              } finally { release(client); }
            }
          } finally { release(clients[0]); }
        } finally { release(accelerator); }
      }
    } finally { keys.forEach(k => free(k)); release(it[0]); }
    return times;
  }
  function processes() {
    // No Metal client at all means the registry is unreadable: GPU is unknown.
    const gpu = gpuTimes();
    const ids = new Int32Array(Math.max(256, list(null, 0)+256));
    const n = Math.min(list(ids, ids.byteLength), ids.length);
    const r = new BigUint64Array(20); // rusage_info_v2
    const rows = [];
    for (let i=0; i<n; i++) {
      const pid = ids[i];
      if (pid > 0 && !usage(pid, 2, r)) rows.push({ pid, start: Number(r[10]),
        cpu: Number(r[2]+r[3])*factor, gpuTime: gpu.size ? gpu.get(pid) ?? 0 : undefined, ram: Number(r[9]), read: Number(r[18]), write: Number(r[19]) });
    }
    return rows;
  }
  const owned = borrowedHost === undefined ? openMacHost() : undefined;
  const host = borrowedHost ?? owned?.port;
  return { counters, processes, close: owned?.close,
    /** @param {number} pid */
    label(pid) {
      const out = Buffer.alloc(256);
      return out.toString('utf8', 0, Math.max(0, name(pid, out, out.length)));
    },
    io() {
      const [gpu] = values('IOAccelerator', 'PerformanceStatistics', ['Device Utilization %']);
      const [read, write] = values('IOBlockStorageDriver', 'Statistics', ['Bytes (Read)', 'Bytes (Write)']);
      return { gpu, read, write };
    }
  };
}
module.exports = { mac, openMacHost };
