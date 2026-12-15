// @ts-check
'use strict';

// 64-bit Darwin ABI. Keep native pointers inside synchronous calls and release
// each owned IOKit/CoreFoundation reference before returning to the caller.
function mac() {
  const ffi = require('koffi');
  const lib = ffi.load('/usr/lib/libSystem.B.dylib');
  const io = ffi.load('/System/Library/Frameworks/IOKit.framework/IOKit');
  const cf = ffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const sysctl = lib.func('int sysctl(int*, uint, void*, size_t*, void*, size_t)');
  const vm = lib.func('int host_statistics64(uint, int, void*, uint*)');
  const host = lib.func('uint mach_host_self()')();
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
    const ram = vm(host, 4, info, count) || count[0] < 36 ? undefined
      : (info[3] + info[32] + info[35] - info[22]) * page;
    const size = new BigUint64Array([BigInt(buf.length)]);
    if (sysctl(mib, 6, buf, size, null, 0)) {
      if (buf.length < 1048576) buf = Buffer.alloc(buf.length * 2);
      return { ram };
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
    return { ram, rx, tx };
  }
  function processes() {
    const ids = new Int32Array(Math.max(256, list(null, 0)+256));
    const n = Math.min(list(ids, ids.byteLength), ids.length);
    const r = new BigUint64Array(20); // rusage_info_v2
    const rows = [];
    for (let i=0; i<n; i++) {
      const pid = ids[i];
      if (pid > 0 && !usage(pid, 2, r)) rows.push({ pid, start: Number(r[10]),
        cpu: Number(r[2]+r[3])*factor, ram: Number(r[9]), read: Number(r[18]), write: Number(r[19]) });
    }
    return rows;
  }
  return { counters, processes,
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
module.exports = { mac };
