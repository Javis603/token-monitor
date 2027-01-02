// @ts-check
/// <reference lib="es2024.promise" />
'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSampler,rate } = require('../../src/shared/system/sampler');
const { createReadings,reading } = require('../../src/shared/system/readings');
const storage = require('../../src/shared/system/storage');
const { createMonitor } = require('../../src/shared/system/monitor');

/** @typedef {ReturnType<typeof createSampler>} Sampler */
const data = {deviceId:'test',total:100,ram:33,cpu:0,gpu:null,rx:123,tx:23,read:0,write:1};
test('Linux network totals count each link once, including inside virtual-only guests', t => {
  const { networkTotals } = require('../../src/shared/system/linux');
  const devices = new Set(['/sys/class/net/eth0/device','/sys/class/net/eth1/device']);
  t.mock.method(fs,'existsSync', (/** @type {string} */ file) => devices.has(file));
  const counters = (/** @type {Record<string,number>} */ interfaces) => networkTotals('header\nheader\n' +
    Object.entries(interfaces).map(([name,n]) => ` ${name}: ${n} 0 0 0 0 0 0 0 ${n*2} 0 0 0 0 0 0 0`).join('\n'));
  assert.deepEqual(counters({eth0:10000000,wg0:9600000}), {rx:10000000,tx:20000000});
  assert.deepEqual(counters({eth0:3,eth1:5,bond0:8,'bond0.1':4,tailscale0:2}), {rx:8,tx:16});
  devices.clear();
  assert.deepEqual(counters({lo:1,eth0:5,tun0:3}), {rx:5,tx:10});
  assert.deepEqual(counters({wg0:2}), {rx:2,tx:4});
  assert.deepEqual(counters({lo:1,veth1:2}), {});
});

test('monitor deltas, unavailable hardware and reused PIDs', () => {
  let n=0;
  const sampler = createSampler({
    counters:()=>({rx:n*400,tx:0,ram:30}),
    io:()=>({read:n*80,write:0}),
    processes:()=>[{pid:3,start:n===2?999:1,cpu:200*n,ram:4,name:'app'}]
  });
  assert.equal(sampler.sample(1000).rx,null);
  assert.deepEqual(sampler.rank(1000).cpu,[]);
  n=1;
  const second = sampler.sample(3000);
  assert.equal(second.rx,200);
  assert.equal(second.gpu,null);
  assert.equal(second.read,40);
  assert.equal(sampler.rank(3000).cpu[0].value,10);
  n=2;
  assert.deepEqual(sampler.rank(6000).cpu,[]);
  assert.equal(rate(3,8,1000),null);
  assert.equal(rate(20,10,0),null);
});
test('macOS sampling and forced worker shutdown balance host port references', { skip: process.platform !== 'darwin' }, async () => {
  const ffi = require('koffi');
  const lib = ffi.load('/usr/lib/libSystem.B.dylib');
  const task = ffi.decode(lib.symbol('mach_task_self_', 'uint'), 'uint');
  const host = lib.func('uint mach_host_self()')();
  const getRefs = lib.func('int mach_port_get_refs(uint, uint, int, void*)');
  function count() {
    const refs = new Uint32Array(1);
    assert.equal(getRefs(task, host, 0, refs), 0); // MACH_PORT_RIGHT_SEND
    return refs[0];
  }
  try {
    const before = count();
    const sampler = createSampler(require('../../src/shared/system/mac').mac());
    sampler.sample(1000, false);
    sampler.sample(2000, false);
    sampler.close();
    sampler.close();
    assert.equal(count(), before);

    const { samplerClient } = require('../../src/electron/systemMonitor/samplerClient.mts');
    const client = samplerClient();
    try {
      const started = require('node:events').once(process, 'worker');
      await client.sample(undefined, false);
      const [worker] = await started;
      assert.equal(count(), before + 1);
      await worker.terminate(); // Skip the close message, as on a native timeout.
      assert.equal(count(), before);
    } finally { client.close(); }
  } finally {
    lib.func('int mach_port_deallocate(uint, uint)')(task, host);
  }
});

test('sampler skips disk and GPU reads when the surface does not need them', () => {
  let ioReads = 0;
  const sampler = createSampler({
    counters:()=>({ram:30}),
    io:()=>{ ioReads++; return {read:10,write:20,gpu:30}; }
  });
  sampler.sample(1000,false);
  sampler.sample(3000,false);
  assert.equal(ioReads,0);
  sampler.sample(5000,true);
  assert.equal(ioReads,1);
});
test('CPU-only history leaves a gap between full readings without losing disk baselines',async t=>{
  let now=0, reads=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(Date,'now',()=>100000+now);
  const sampler=createSampler({counters:()=>({}),io:()=>{
    reads++;
    return {gpu:90,gpus:[{id:'a',busy:90}],read:now*2,write:now};
  }});
  const monitor=createMonitor(()=>({deviceId:'local',share:false}),fetch,()=>sampler);
  t.after(()=>monitor.close());
  await monitor.snapshot();
  now=2000;
  await monitor.snapshot();
  now=3000;
  assert.equal((await monitor.snapshot(false,false,0,false)).local?.read,2000);
  now=4000;
  await monitor.snapshot(false,false,0,false);
  now=5000;
  await monitor.snapshot(false,false,0,false);
  assert.equal(reads,2);
  now=6000;
  const {history,local}=await monitor.snapshot();
  assert.equal(history.length,6);
  for (const row of history.slice(3,5)) {
    assert.deepEqual([row.gpu,row.gpus,row.read,row.write],[null,undefined,null,null]);
  }
  assert.equal(reads,3);
  assert.ok(local);
  assert.deepEqual([local.gpu,local.read,local.write],[90,2000,1000]);
});
test('per-process GPU comes from OS rates or cumulative GPU time', () => {
  let n=0;
  const sampler = createSampler({
    counters:()=>({}),
    processes:()=>[{pid:3,start:1,gpuTime:n*4e8,name:'metal'},{pid:4,start:1,rates:{gpu:37},name:'pdh'},{pid:5,start:1,name:'none'}]
  });
  sampler.rank(1000);
  assert.equal(sampler.processList()[0].gpu,null); // No baseline yet.
  n=1;
  sampler.rank(3000);
  const [metal,pdh,none] = sampler.processList();
  assert.equal(metal.gpu,20); // 0.4 s of GPU time over 2 s.
  assert.equal(pdh.gpu,37);
  assert.equal(none.gpu,null);
  n=20;
  sampler.rank(4000);
  assert.equal(sampler.processList()[0].gpu,100); // Parallel queues cannot exceed the whole GPU.
});

test('Windows process information keeps every PID with its own creation time and counters', () => {
  const { parseProcessInformation } = require('../../src/shared/system/windows');
  const entry = (/** @type {Record<string,number|bigint>} */ f, next = 0) => {
    const b = Buffer.alloc(256);
    b.writeUInt32LE(next, 0);
    b.writeBigUInt64LE(BigInt(f.ram), 8);
    b.writeBigInt64LE(BigInt(f.created), 32);
    b.writeBigInt64LE(BigInt(f.user), 40);
    b.writeBigInt64LE(BigInt(f.kernel), 48);
    b.writeUInt16LE(Number(f.nameLength), 56);
    b.writeBigUInt64LE(BigInt(f.pid), 80);
    b.writeBigUInt64LE(BigInt(f.ppid), 88);
    b.writeBigUInt64LE(BigInt(f.read), 232);
    b.writeBigUInt64LE(BigInt(f.write), 240);
    return b;
  };
  const created = 116444736000000000n + 17000000000000n * 10000n; // 17000000000000 ms after 1970
  const buffer = Buffer.concat([
    entry({ pid:0, ppid:0, ram:0, created:0, user:0, kernel:0, nameLength:0, read:0, write:0 }, 256),
    entry({ pid:4100, ppid:900, ram:5 << 20, created, user:20000, kernel:10000, nameLength:24, read:7, write:9 }, 256),
    entry({ pid:4104, ppid:4100, ram:1 << 20, created:created+10000n, user:0, kernel:0, nameLength:24, read:0, write:0 })
  ]);
  const names = new Map([[256, 'electron.exe'], [512, 'Electron.EXE']]);
  const rows = parseProcessInformation(buffer, offset => names.get(offset) || '');
  assert.deepEqual(rows, [
    { pid:4100, ppid:900, name:'electron', start:17000000000000, cpu:3, ram:5 << 20, read:7, write:9 },
    { pid:4104, ppid:4100, name:'Electron', start:17000000000001, cpu:0, ram:1 << 20, read:0, write:0 }
  ]);
});
test('repeated PDH instance names stay distinct per process', () => {
  const { instanceKeys } = require('../../src/shared/system/pdh');
  assert.deepEqual(instanceKeys(['svchost','electron','svchost','electron','svchost']),
    ['svchost','electron','svchost#1','electron#1','svchost#2']);
});
test('DRM fdinfo engines become per-process busy shares', () => {
  const { parseDrmFdinfo, engineBusy } = require('../../src/shared/system/linux');
  const info = parseDrmFdinfo(['pos:\t0','drm-driver:\ti915','drm-pdev:\t0000:00:02.0','drm-client-id:\t7',
    'drm-engine-render:\t1000000000 ns','drm-engine-video:\t0 ns','drm-engine-capacity-video:\t2'].join('\n'));
  assert.equal(info?.client,'0000:00:02.0/7');
  assert.deepEqual(Object.fromEntries(info?.engines ?? []),{render:{capacity:1,ns:1e9},video:{capacity:2,ns:0}});
  assert.equal(engineBusy({ns:1.5e9,capacity:1},{ns:1e9,capacity:1},1000),50);
  assert.equal(engineBusy({ns:1e9,capacity:2},{ns:0,capacity:2},1000),50);
  // Xe reports busy and total cycles instead of time.
  const xe = parseDrmFdinfo('drm-client-id: 3\ndrm-cycles-rcs: 300\ndrm-total-cycles-rcs: 1000\n');
  assert.equal(engineBusy({cycles:600,total:2000,capacity:1},xe?.engines.get('rcs'),2000),30);
  assert.equal(engineBusy({ns:5,capacity:1},undefined,1000),undefined);
  assert.equal(parseDrmFdinfo('pos: 0\nflags: 02\n'),undefined);
});

test('Linux distinguishes missing DRM counters from idle and shared clients', t => {
  const { linux } = require('../../src/shared/system/linux');
  t.mock.method(require('koffi'), 'load', () => ({ func: () => () => 100 }));
  const reader = linux();
  let cycles = 0;
  t.mock.method(fs, 'readdirSync', (/** @type {string} */ dir) => dir === '/proc' ? ['1','2','3','4'] : ['5']);
  t.mock.method(fs, 'readlinkSync', () => '/dev/dri/renderD128');
  t.mock.method(fs, 'readFileSync', (/** @type {string} */ file) => {
    if (file.endsWith('/stat')) return '1 (app) S 0';
    if (!file.includes('/fdinfo/')) return '';
    const pid = file.split('/')[2];
    if (pid === '1') return 'drm-client-id: 1';
    const client = pid === '4' ? 4 : 2;
    return 'drm-pdev: gpu0\ndrm-client-id: '+client+'\ndrm-cycles-render: '+(client===4?0:cycles)+'\ndrm-total-cycles-render: '+(cycles*2);
  });
  reader.processes();
  cycles = 10;
  assert.deepEqual(reader.processes().map(row => row.rates.gpu), [undefined,50,0,0]);
});

test('storage shares one 30-second deadline across live and storage-only reads',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const read=t.mock.method(fs.promises,'statfs',async()=>({blocks:100,bavail:32,bsize:1024}));
  assert.equal(storage.current(),null);
  assert.deepEqual(storage.poll(),{storage:null,refreshAfterMs:0});
  await new Promise(resolve=>setImmediate(resolve));
  const value=storage.current();
  assert.deepEqual(value,{total:102400,free:32768});
  now=29999;
  assert.deepEqual(storage.poll(),{storage:value,refreshAfterMs:1});
  assert.equal(read.mock.callCount(),1);
  now=30000;
  read.mock.mockImplementation(async()=>{throw Error('unavailable');});
  assert.equal(storage.current(),value);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(storage.poll(),{storage:null,refreshAfterMs:30000});
  assert.equal(read.mock.callCount(),2);
});

test('Hub bounds live data, clears stale samples and never retains process fields',()=>{
  const store = createReadings();
  assert.equal(store.put({...data,top:[{name:'private'}],at:-1},0),true);
  assert.deepEqual(store.list(40000),[{...data,ageMs:40000}]);
  assert.deepEqual(store.list(45000),[]);
  for (let i=0;i<150;i++) store.put({...data,deviceId:String(i)},0);
  assert.equal(store.list(100).length,128);
  // A fleet read marks the Hub as watched for 15 s.
  const viewed = createReadings();
  assert.equal(viewed.watched(100),false);
  viewed.list(1000);
  assert.equal(viewed.watched(15999),true);
  assert.equal(viewed.watched(16000),false);
  for (const storage of [{total:1,free:2},{total:1,free:-1},{total:0,free:0},{free:1},{total:1,free:'1'}]) {
    assert.equal(reading({...data,storage}),null);
  }
  for (const bad of [{cpu:101},{gpu:NaN},{ram:101},{total:0},{rx:-1},{deviceId:''},{deviceId:[]}]) {
    assert.equal(reading({...data,...bad}),null);
  }
  const validInfo = { system: ' macOS 27.3 ', arch: 'arm64', cpu: 'Apple M5', gpu: 'Apple M5 GPU', threads: 10, uptime: 1234.9 };
  assert.deepEqual(reading({...data, info: validInfo})?.info, {
    system: 'macOS 27.3', arch: 'arm64', cpu: 'Apple M5', gpu: 'Apple M5 GPU', threads: 10, uptime: 1234
  });
  assert.equal(reading({...data, info: {}})?.info, undefined);
  for (const info of ['bad', [], { cpu: 'line\nbreak' }, { threads: 0 }, { threads: 1.5 }, { uptime: -1 }, { arch: 'a'.repeat(33) }]) {
    assert.equal(reading({...data, info}), null);
  }
});
test('several surfaces share a sample, rankings are on demand and publication requires consent',async t=>{
  const capacity={total:500,free:0};
  const current=t.mock.method(storage,'current',()=>capacity);
  let ranks=0, reads=0;
  /** @type {RequestInit[]} */
  const requests=[];
  const config={deviceId:data.deviceId,share:false,url:'https://example.invalid',secret:'test'};
  const monitor=createMonitor(()=>({...config}),async(url,options)=>{
    requests.push({...options}); return Response.json({ok:true});
  },()=>({sample(){reads++;return {...data,pid:42};},rank(){ranks++;return {};},stopRanking(){},close(){}}));
  monitor.configure();
  await Promise.all([monitor.snapshot(),monitor.snapshot()]);
  assert.equal(reads,1);
  assert.equal(ranks,0);
  await Promise.all([monitor.snapshot(true),monitor.snapshot(true)]);
  assert.equal(ranks,1);
  assert.equal(requests.length,0);
  assert.equal(current.mock.callCount(),0);
  config.share=true;
  monitor.configure();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,1);
  assert.ok(typeof requests[0].body === 'string');
  assert.deepEqual(JSON.parse(requests[0].body),{...data,storage:capacity});
  assert.equal(requests[0].redirect,'error');
  monitor.close();
});
test('a full reader refreshes a cached compact sample and keeps I/O active across staggered polls',async t=>{
  let now=0, ioReads=0;
  /** @type {boolean[]} */
  const demand=[];
  t.mock.method(performance,'now',()=>now);
  const sampler=createSampler({counters:()=>({ram:30}),io:()=>({gpu:30,read:++ioReads*100,write:0})});
  const monitor=createMonitor(()=>({deviceId:'local',share:false}),fetch,
    ()=>({...sampler,sample(at,needIo=true){demand.push(needIo);return sampler.sample(at,needIo);}}));
  t.after(()=>monitor.close());
  assert.equal((await monitor.snapshot(false,false,0,false)).local?.gpu,null);
  for (let tick=0;tick<5;tick++) {
    now=tick*1000;
    await monitor.snapshot(false,false,0,false);
    now+=100;
    const {local}=await monitor.snapshot();
    assert.ok(local);
    assert.equal(local.gpu,30);
    if (tick>=2) assert.ok(local.read!=null && local.read>0);
  }
  assert.deepEqual(demand,[false,true,true,true,true,true]);
  now+=3000;
  await monitor.snapshot(false,false,0,false);
  assert.equal(demand.at(-1),false,'I/O stops once full readers stop polling');
});
test('concurrent full readers and publication upgrade an in-flight compact sample once',async t=>{
  t.mock.method(storage,'current',()=>null);
  const config={deviceId:data.deviceId,share:false,url:'https://example.invalid',secret:'test'};
  /** @type {boolean[]} */
  const demand=[];
  /** @type {unknown[]} */
  const published=[];
  /** @type {PromiseWithResolvers<ReturnType<Sampler['sample']>>} */
  const {promise:compact,resolve:finish}=Promise.withResolvers();
  const monitor=createMonitor(()=>({...config}),async(_url,options)=>{
    assert.ok(typeof options?.body === 'string');
    published.push(JSON.parse(options.body));
    return Response.json({ok:true});
  },()=>({sample(_at,needIo=true){
    demand.push(needIo);
    return needIo ? {...data,gpu:42} : compact;
  },rank(){return {};},stopRanking(){},close(){}}));
  t.after(()=>monitor.close());
  const first=monitor.snapshot(false,false,0,false);
  const full=Promise.all([monitor.snapshot(),monitor.snapshot()]);
  config.share=true;
  monitor.configure();
  assert.deepEqual(demand,[false]);
  finish(data);
  await first;
  assert.deepEqual((await full).map(result=>result.local?.gpu),[42,42]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(demand,[false,true]);
  assert.deepEqual(published,[{...data,gpu:42}]);
});
test('full readers share an in-flight full sample even when it takes longer than the poll interval',async t=>{
  let now=0, reads=0;
  t.mock.method(performance,'now',()=>now);
  /** @type {PromiseWithResolvers<ReturnType<Sampler['sample']>>} */
  const {promise:full,resolve:finish}=Promise.withResolvers();
  const monitor=createMonitor(()=>({deviceId:data.deviceId,share:false}),fetch,
    ()=>({sample(){reads++;return full;},rank(){return {};},stopRanking(){},close(){}}));
  t.after(()=>monitor.close());
  const pending=Promise.all([monitor.snapshot(),monitor.snapshot()]);
  now+=1000;
  finish(data);
  await pending;
  assert.equal(reads,1);
});
test('concurrent snapshots replace an in-flight sample from the previous scope',async t=>{
  let deviceId='old', reads=0;
  /** @type {PromiseWithResolvers<ReturnType<Sampler['sample']>>} */
  const {promise:previous,resolve:finish}=Promise.withResolvers();
  const monitor=createMonitor(()=>({deviceId,share:false}),fetch,
    ()=>({sample:()=>++reads===1 ? previous : {...data,cpu:42},rank(){return {};},stopRanking(){},close(){}}));
  t.after(()=>monitor.close());
  const old=assert.rejects(monitor.snapshot(),/unavailable/);
  deviceId='new';
  const current=Promise.all([monitor.snapshot(),monitor.snapshot()]);
  assert.equal(reads,1,'the old sampler call is still running');
  finish(data);
  await old;
  const [first,second]=await current;
  assert.equal(reads,2,'both current callers share one replacement');
  assert.ok(first.local);
  assert.equal(first.local.deviceId,'new');
  assert.equal(first.local.cpu,42);
  assert.deepEqual(first.history,[first.local]);
  assert.deepEqual(second,first);
});
test('changing sharing consent keeps local history, samples in flight and clears its own failure',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const config={deviceId:data.deviceId,share:true,url:'https://example.invalid',secret:'test'};
  let release=()=>{}, slow=false;
  const monitor=createMonitor(()=>({...config}),async()=>new Response('',{status:503}),
    ()=>({sample:()=>slow ? new Promise(resolve=>{release=()=>resolve({...data});}) : {...data},
      rank(){return {};},stopRanking(){},close(){}}));
  monitor.configure();
  for (let i=0;i<5;i++) await new Promise(resolve=>setImmediate(resolve));
  const before=await monitor.snapshot();
  assert.equal(before.failed,true,'the PUT failed');
  now+=1000; // The next snapshot takes a new sample.
  slow=true;
  const pending=monitor.snapshot();
  await new Promise(resolve=>setImmediate(resolve));
  config.share=false;
  monitor.configure(); // The monitor sees the change while the sample is in flight.
  release();
  const during=await pending;
  assert.equal(during.history.length,2,'a sample taken across the change is kept');
  const after=await monitor.snapshot();
  assert.equal(after.generation,before.generation);
  assert.equal(after.failed,false,'opting out clears the publication failure');
  monitor.close();
});
test('publication starts when a saved consent becomes active without a preference change',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const requests=[];
  const config={deviceId:data.deviceId,share:false,url:'https://example.invalid',secret:'test'};
  const monitor=createMonitor(()=>({...config}),async(url,options)=>{
    requests.push({...options}); return Response.json({ok:true});
  },()=>({sample(){return {...data};},rank(){return {};},stopRanking(){},close(){}}));
  monitor.configure();
  t.mock.timers.tick(10000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,0);
  config.share=true; // The Hub it consented to is reconnected.
  t.mock.timers.tick(10000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.length,1);
  monitor.close();
});
test('publication slows to every 30 s while the Hub reports no fleet reader',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let now=0;
  t.mock.method(performance,'now',()=>now);
  /** @type {boolean|undefined} */
  let watched;
  /** @type {string[]} */
  const requests=[];
  const config={deviceId:data.deviceId,share:true,url:'https://example.invalid',secret:'test'};
  const monitor=createMonitor(()=>({...config}),async(url,options)=>{
    assert.ok(options?.method);
    requests.push(options.method);
    return Response.json(watched===undefined?{ok:true}:{ok:true,watched});
  },()=>({sample(){return {...data};},rank(){return {};},stopRanking(){},close(){}}));
  const tick=async()=>{ now+=10000; t.mock.timers.tick(10000); for (let i=0;i<5;i++) await new Promise(resolve=>setImmediate(resolve)); };
  const puts=()=>requests.filter(method=>method==='PUT').length;
  watched=false;
  monitor.configure();
  for (let i=0;i<5;i++) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(puts(),1);
  for (let i=0;i<6;i++) await tick();
  assert.equal(puts(),3,'one reading every 30 s');
  watched=true;
  for (let i=0;i<3;i++) await tick();
  assert.equal(puts(),4,'the next reading learns of a reader');
  for (let i=0;i<3;i++) await tick();
  assert.equal(puts(),7,'one reading every 10 s');
  watched=undefined; // A Hub without the field keeps the 10 s cadence.
  for (let i=0;i<3;i++) await tick();
  assert.equal(puts(),10);
  monitor.close();
});
test('a failed sampler is replaced and a sample from the previous Hub is discarded',async()=>{
  let created=0, calls=0, url='https://first.invalid', release=()=>{};
  const monitor=createMonitor(()=>({deviceId:'local',url,secret:'test',share:false}),fetch,()=>{
    if (++created===1) return {sample(){throw Error('gone');},rank(){return {};},stopRanking(){},close(){}};
    return {sample:()=>++calls===1 ? new Promise(resolve=>{release=()=>resolve({...data,cpu:1});}) : {...data,cpu:2},
      rank(){return {};},stopRanking(){},close(){}};
  });
  await assert.rejects(monitor.snapshot(),/unavailable/);
  await new Promise(resolve=>setTimeout(resolve,900)); // Failures retry at the sampling interval.
  const pending=monitor.snapshot();
  await new Promise(resolve=>setImmediate(resolve));
  url='https://second.invalid';
  release();
  await pending;
  assert.equal(created,2);
  const {history}=await monitor.snapshot();
  assert.deepEqual(history.map(row=>row.cpu),[2]);
  monitor.close();
});
test('a failed reading is not reported as current and a ranking finished after stopRanking is dropped',async()=>{
  let fail=false;
  /** @type {PromiseWithResolvers<ReturnType<Sampler['rank']>>} */
  const {promise:ranking,resolve:finish}=Promise.withResolvers();
  const monitor=createMonitor(()=>({deviceId:'local',url:null,share:false}),fetch,
    ()=>({sample(){if (fail) throw Error('gone'); return {...data};},
      rank:()=>ranking,stopRanking(){},close(){}}));
  assert.ok((await monitor.snapshot()).local);
  fail=true;
  await new Promise(resolve=>setTimeout(resolve,900));
  await assert.rejects(monitor.snapshot(),/unavailable/);
  fail=false;
  await new Promise(resolve=>setTimeout(resolve,900));
  const ranked=monitor.snapshot(true);
  await new Promise(resolve=>setImmediate(resolve));
  monitor.stopRanking();
  finish({cpu:[{name:'late',pid:1,start:undefined,value:1}]});
  assert.deepEqual((await ranked).top,{});
  monitor.close();
});
test('Node Hub isolates authenticated live readings from stats',async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tm-test-system-'));
  const hub=require('../../src/hub/server').createHub({secret:'test',host:'127.0.0.1',port:0,dataFile:path.join(dir,'hub.json')});
  t.after(async()=>{await hub.stop();fs.rmSync(dir,{recursive:true,force:true});});
  await hub.start();
  const address=hub.server.address();
  assert.ok(address && typeof address!=='string');
  const base='http://127.0.0.1:'+address.port+'/api/';
  const headers={authorization:'Bearer test'};
  assert.equal((await fetch(base+'system')).status,401);
  const put=(/** @type {object} */ body)=>fetch(base+'system',{headers,method:'PUT',body:JSON.stringify(body)});
  assert.equal((await put({})).status,400);
  assert.equal((await put({...data,extra:'x'.repeat(5000)})).status,413);
  const capacity={total:1000,free:320};
  const first=await put({...data,name:'private',storage:{...capacity,path:'private'}});
  assert.equal(first.status,200);
  assert.deepEqual(await first.json(),{ok:true,watched:false});
  const result=await (await fetch(base+'system',{headers})).json();
  assert.deepEqual(reading(result.devices[0]),{...data,storage:capacity});
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.deepEqual(await (await put(data)).json(),{ok:true,watched:true});
  assert.deepEqual(hub.getDevices(),[]);
});

test('fleet can refresh and return remote readings during a local sampler failure',async t=>{
  let fail=false, now=0, gets=0;
  t.mock.method(performance,'now',()=>now);
  const monitor=createMonitor(()=>({deviceId:'local',url:'https://example.invalid',secret:'test',share:false}),
    async()=>{
      gets++;
      return Response.json({devices:[{...data,deviceId:'remote',ageMs:0}]});
    },()=>({sample(){
      if (fail) throw Error('local sampler unavailable');
      return data;
    },rank(){return {};},stopRanking(){},close(){}}));
  t.after(()=>monitor.close());
  assert.ok((await monitor.snapshot()).local);
  fail=true;
  now=1000;
  const failed=await monitor.snapshot(false,true);
  assert.equal(failed.local,null);
  assert.equal(failed.localDeviceId,'local');
  assert.equal(gets,1,'the remote request still starts');
  await new Promise(resolve=>setImmediate(resolve));
  const fleet=await monitor.snapshot(false,true);
  assert.equal(fleet.local,null);
  assert.deepEqual(fleet.remote.map(row=>row.deviceId),['remote']);
  await assert.rejects(monitor.snapshot(),/unavailable/);
});

test('requests to the previous Hub cannot block or overwrite the new Hub',async t=>{
  let url='https://first.invalid';
  const {promise:request,resolve:finish}=Promise.withResolvers();
  /** @type {string[]} */
  const methods=[];
  const monitor=createMonitor(()=>({deviceId:'local',url,secret:'test',share:true}),
    async(endpoint,options)=>{
      assert.ok(typeof endpoint==='string' && options?.method);
      if (endpoint.startsWith('https://first.invalid/')) await request;
      else methods.push(options.method);
      return Response.json({devices:[{...data,deviceId:new URL(endpoint).hostname,ageMs:0}]});
    },()=>({sample:()=>data,rank:()=>({}),stopRanking(){},close(){}}));
  t.after(()=>monitor.close());
  monitor.configure();
  const first=await monitor.snapshot(false,true);
  await new Promise(resolve=>setImmediate(resolve));
  url='https://second.invalid';
  monitor.configure();
  const second=await monitor.snapshot(false,true);
  assert.notEqual(first.generation,second.generation);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(methods.sort(),['GET','PUT']);
  finish(undefined);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual((await monitor.snapshot(false,true)).remote.map(row=>row.deviceId),['second.invalid']);
});
