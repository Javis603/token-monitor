import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const fourcc = (text: string) => text.split('').reduce((value, char) => value * 256 + char.charCodeAt(0), 0) >>> 0;
const UTF8 = 0x08000100;

export function sensorValues(values: Float64Array) {
  const [fast, efficient, gpu, cpuTemp, gpuTemp, cpuPower, gpuPower, fastGHz, efficientGHz] = values;
  return {
    fast: fast || null, efficient: efficient || null, gpuCores: gpu || null,
    fastGHz: fastGHz > 0 ? fastGHz : null, efficientGHz: efficientGHz > 0 ? efficientGHz : null,
    cpuTemp: Number.isFinite(cpuTemp) ? cpuTemp : null,
    gpuTemp: Number.isFinite(gpuTemp) ? gpuTemp : null,
    cpuPower: cpuPower > 0 ? cpuPower : null,
    gpuPower: Number.isFinite(gpuPower) ? gpuPower : null
  };
}

// Apple Silicon temperature, power and frequency. These are undocumented Darwin
// interfaces (the same ones Stats and macmon read); every reading is optional.
// Only sensor keys are read. Owned CoreFoundation values are released here.
export function appleSensors() {
  const ffi = require('koffi');
  const system = ffi.load('/usr/lib/libSystem.B.dylib');
  const io = ffi.load('/System/Library/Frameworks/IOKit.framework/IOKit');
  const cf = ffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const report = ffi.load('/usr/lib/libIOReport.dylib');
  const sysctl = system.func('int sysctlbyname(const char*, void*, _Inout_ size_t*, void*, size_t)');
  const task = system.func('uint mach_task_self()')();
  const matching = io.func('void* IOServiceMatching(const char*)');
  const service = io.func('uint IOServiceGetMatchingService(uint, void*)');
  const openService = io.func('int IOServiceOpen(uint, uint, uint, _Out_ uint*)');
  const closeService = io.func('int IOServiceClose(uint)');
  const call = io.func('int IOConnectCallStructMethod(uint, uint, void*, size_t, void*, _Inout_ size_t*)');
  const releaseObject = io.func('int IOObjectRelease(uint)');
  const fromPath = io.func('uint IORegistryEntryFromPath(uint, const char*)');
  const property = io.func('void* IORegistryEntryCreateCFProperty(uint, void*, void*, uint)');
  const release = cf.func('void CFRelease(void*)');
  const string = cf.func('void* CFStringCreateWithCString(void*, const char*, uint)');
  const text = cf.func('bool CFStringGetCString(void*, _Out_ char*, long, uint)');
  const value = cf.func('void* CFDictionaryGetValue(void*, void*)');
  const mutable = cf.func('void* CFDictionaryCreateMutableCopy(void*, long, void*)');
  const count = cf.func('long CFArrayGetCount(void*)');
  const item = cf.func('void* CFArrayGetValueAtIndex(void*, long)');
  const number = cf.func('bool CFNumberGetValue(void*, int, _Out_ int*)');
  const dataLength = cf.func('long CFDataGetLength(void*)');
  const dataBytes = cf.func('void* CFDataGetBytePtr(void*)');
  const typeOf = cf.func('ulong CFGetTypeID(void*)');
  const dataType = cf.func('ulong CFDataGetTypeID()')();
  const numberType = cf.func('ulong CFNumberGetTypeID()')();
  const channelsInGroup = report.func('void* IOReportCopyChannelsInGroup(void*, void*, uint64_t, uint64_t, uint64_t)');
  const subscribe = report.func('void* IOReportCreateSubscription(void*, void*, _Out_ void**, uint64_t, void*)');
  const samples = report.func('void* IOReportCreateSamples(void*, void*, void*)');
  const delta = report.func('void* IOReportCreateSamplesDelta(void*, void*, void*)');
  const channelName = report.func('void* IOReportChannelGetChannelName(void*)');
  const unitLabel = report.func('void* IOReportChannelGetUnitLabel(void*)');
  const integer = report.func('int64_t IOReportSimpleGetIntegerValue(void*, int)');
  const stateCount = report.func('int IOReportStateGetCount(void*)');
  const stateName = report.func('void* IOReportStateGetNameForIndex(void*, int)');
  const residency = report.func('int64_t IOReportStateGetResidency(void*, int)');

  const keys = new Map<string, unknown>();
  const key = (name: string) => {
    if (!keys.has(name)) keys.set(name, string(null, name, UTF8));
    return keys.get(name);
  };
  const read = (ref: unknown) => {
    if (!ref) return '';
    const buffer = Buffer.alloc(128);
    return text(ref, buffer, buffer.length, UTF8) ? buffer.toString('utf8', 0, buffer.indexOf(0)) : '';
  };
  const sysctlInt = (name: string) => {
    const out = new Int32Array(1);
    return sysctl(name, out, [4], null, 0) ? 0 : out[0];
  };
  const sysctlText = (name: string) => {
    const out = Buffer.alloc(128);
    return sysctl(name, out, [out.length], null, 0) ? '' : out.toString('utf8', 0, Math.max(0, out.indexOf(0)));
  };

  function gpuCores() {
    const gpu = service(0, matching('IOAccelerator'));
    if (!gpu) return 0;
    const cores = property(gpu, key('gpu-core-count'), null, 0);
    releaseObject(gpu);
    if (!cores) return 0;
    try {
      const out = [0];
      return typeOf(cores) === numberType && number(cores, 3, out) ? out[0] : 0;
    } finally { release(cores); }
  }

  // AppleSMC's 80-byte request/reply structure (selector 2).
  const request = Buffer.alloc(80), reply = Buffer.alloc(80);
  function smc(port: number, fields: {key?: number; command: number; size?: number; index?: number}) {
    request.fill(0);
    request.writeUInt32LE(fields.key || 0, 0);
    request.writeUInt32LE(fields.size || 0, 28);
    request.writeUInt8(fields.command, 42);
    request.writeUInt32LE(fields.index || 0, 44);
    const size = [80];
    return call(port, 2, request, 80, reply, size) === 0 && size[0] === 80 && reply[40] === 0;
  }
  let temperatureKeys: number[] | undefined;
  function temperatures(out: Float64Array) {
    const smcService = service(0, matching('AppleSMC'));
    if (!smcService) return;
    const port = [0];
    const failed = openService(smcService, task, 0, port);
    releaseObject(smcService);
    if (failed) return;
    try {
      if (!temperatureKeys) {
        // A failed key count is retried on the next reading.
        if (!smc(port[0], {key:fourcc('#KEY'), command:5, size:4})) return;
        const keys: number[] = [];
        const total = Math.min(reply.readUInt32BE(48), 16384);
        for (let index = 0; index < total && keys.length < 256; index++) {
          if (!smc(port[0], {index, command:8})) continue;
          const found = reply.readUInt32LE(0);
          const prefix = String.fromCharCode(found >>> 24, (found >>> 16) & 255, (found >>> 8) & 255);
          if (prefix !== 'Tp0' && prefix !== 'Te0' && !prefix.startsWith('Tg')) continue;
          if (smc(port[0], {key:found, command:9}) && reply.readUInt32LE(32) === fourcc('flt ') && reply.readUInt32LE(28) === 4) {
            keys.push(found);
          }
        }
        temperatureKeys = keys;
      }
      const sum = [0, 0], samplesTaken = [0, 0];
      for (const found of temperatureKeys) {
        if (!smc(port[0], {key:found, command:5, size:4})) continue;
        const celsius = reply.readFloatLE(48);
        if (!(celsius > 10 && celsius < 130)) continue;
        const gpu = found >>> 24 === 84 && ((found >>> 16) & 255) === 103 ? 1 : 0; // 'Tg'
        sum[gpu] += celsius;
        samplesTaken[gpu]++;
      }
      for (const i of [0, 1]) if (samplesTaken[i]) out[3 + i] = sum[i] / samplesTaken[i];
    } finally { closeService(port[0]); }
  }

  type Subscription = { subscription: unknown; channels: unknown; previous?: unknown; last: number };
  function subscription(group: string, subgroup?: string): Subscription | undefined {
    const source = channelsInGroup(key(group), subgroup ? key(subgroup) : null, 0n, 0n, 0n);
    if (!source) return;
    const copy = mutable(null, 0, source);
    release(source);
    const channels = [null];
    const created = subscribe(null, copy, channels, 0n, null);
    release(copy);
    return created && channels[0] ? {subscription:created, channels:channels[0], last:0} : undefined;
  }
  // Yields each channel of the delta since the previous sample, then keeps the new one.
  function sample(source: Subscription, use: (channel: unknown, seconds: number) => void) {
    const current = samples(source.subscription, source.channels, null);
    if (!current) return;
    const now = performance.now() / 1000;
    const seconds = now - source.last;
    if (source.previous && seconds > 0.1 && seconds < 10) {
      const difference = delta(source.previous, current, null);
      if (difference) {
        try {
          const list = value(difference, key('IOReportChannels'));
          const total = list ? count(list) : 0;
          for (let i = 0; i < total; i++) use(item(list, i), seconds);
        } finally { release(difference); }
      }
    }
    if (source.previous) release(source.previous);
    source.previous = current;
    source.last = now;
  }

  let energy: Subscription | undefined | null;
  function power(out: Float64Array) {
    if (energy === undefined) energy = subscription('Energy Model') || null;
    if (!energy) return;
    sample(energy, (channel, seconds) => {
      const name = read(channelName(channel));
      const index = name === 'CPU Energy' ? 0 : name === 'GPU Energy' ? 1 : -1;
      if (index < 0) return;
      const unit = read(unitLabel(channel));
      const scale = unit === 'mJ' ? 1e-3 : unit === 'uJ' ? 1e-6 : unit === 'nJ' ? 1e-9 : 0;
      const joules = Number(integer(channel, 0));
      if (scale && joules >= 0 && (index !== 0 || joules > 0)) out[5 + index] = joules * scale / seconds;
    });
  }

  // M5 exposes the requested frequency (kHz) of each voltage state. Match the
  // state labels and table sizes before using them; IDLE contributes no time.
  let states: {tables: Uint32Array[]; source: Subscription} | undefined | null;
  function voltageTables() {
    if (sysctlText('machdep.cpu.brand_string') !== 'Apple M5') return null;
    const pmgr = fromPath(0, 'IODeviceTree:/arm-io/pmgr');
    if (!pmgr) return null;
    const tables: Uint32Array[] = [];
    try {
      for (const name of ['voltage-states5-sram', 'voltage-states1-sram']) {
        const data = property(pmgr, key(name), null, 0);
        if (!data) return null;
        try {
          if (typeOf(data) !== dataType) return null;
          const length = dataLength(data);
          tables.push(Uint32Array.from(ffi.decode(dataBytes(data), ffi.array('uint32_t', Math.floor(length / 4))) as number[]));
        } finally { release(data); }
      }
    } finally { releaseObject(pmgr); }
    const source = subscription('CPU Stats', 'CPU Core Performance States');
    return source ? {tables, source} : null;
  }
  function frequencies(out: Float64Array) {
    if (states === undefined) states = voltageTables();
    if (!states) return;
    const {tables} = states;
    const weighted = [0, 0], active = [0, 0];
    sample(states.source, channel => {
      const name = read(channelName(channel));
      const group = name.startsWith('PCPU') ? 0 : name.startsWith('ECPU') ? 1 : -1;
      if (group < 0) return;
      const n = stateCount(channel) - 1;
      if (n <= 0 || n > 64 || tables[group].length !== 2 * n) return;
      let sum = 0, ticks = 0;
      for (let i = 0; i < n; i++) {
        if (!read(stateName(channel, i + 1)).startsWith('V' + i + 'P')) { ticks = 0; break; }
        const time = Number(residency(channel, i + 1));
        if (time <= 0) continue;
        sum += time * tables[group][2 * i];
        ticks += time;
      }
      if (ticks > 0) { weighted[group] += sum; active[group] += ticks; }
    });
    for (const i of [0, 1]) if (active[i] > 0) out[7 + i] = weighted[i] / active[i] / 1e6;
  }

  let cores: number[] | undefined;
  // Fills [performance cores, efficiency cores, GPU cores, CPU °C, GPU °C,
  // CPU W, GPU W, performance GHz, efficiency GHz]; NaN marks an unavailable value.
  function readSensors() {
    const out = new Float64Array(9).fill(NaN);
    cores ??= [sysctlInt('hw.perflevel0.physicalcpu'), sysctlInt('hw.perflevel1.physicalcpu'), gpuCores()];
    out.set(cores, 0);
    temperatures(out);
    power(out);
    frequencies(out);
    return sensorValues(out);
  }
  // The worker ends with the Dashboard, but the process lives on.
  function close() {
    for (const source of [energy, states?.source]) {
      if (!source) continue;
      for (const owned of [source.previous, source.channels, source.subscription]) if (owned) release(owned);
    }
    for (const owned of keys.values()) if (owned) release(owned);
    keys.clear();
  }
  return { read: readSensors, close };
}
