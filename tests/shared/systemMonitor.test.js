'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSampler,rate } = require('../../src/shared/system/sampler');
const { createReadings,reading } = require('../../src/shared/system/readings');
const { createMonitor } = require('../../src/shared/system/monitor');

const data = {deviceId:'test',total:100,ram:33,cpu:0,gpu:null,rx:123,tx:23,read:0,write:1};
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
test('Hub bounds live data, clears stale samples and never retains process fields',()=>{
  const store = createReadings();
  assert.equal(store.put({...data,top:[{name:'private'}],at:-1},0),true);
  assert.deepEqual(store.list(40000),[{...data,ageMs:40000}]);
  assert.deepEqual(store.list(45000),[]);
  for (let i=0;i<150;i++) store.put({...data,deviceId:String(i)},0);
  assert.equal(store.list(100).length,128);
  for (const bad of [{cpu:101},{gpu:NaN},{ram:101},{total:0},{rx:-1},{deviceId:''},{deviceId:[]}]) {
    assert.equal(reading({...data,...bad}),null);
  }
});
test('several surfaces share a sample, rankings are on demand and publication requires consent',async()=>{
  let ranks=0, reads=0;
  const requests=[];
  const config={deviceId:data.deviceId,share:false,url:'https://example.invalid',secret:'test'};
  const monitor=createMonitor(()=>({...config}),async(url,options)=>{
    requests.push({url,...options}); return Response.json({ok:true});
  },()=>({sample(){reads++;return {...data,pid:42};},rank(){ranks++;return {};},stopRanking(){},close(){}}));
  monitor.configure();
  monitor.snapshot();monitor.snapshot();
  assert.equal(reads,1);
  assert.equal(ranks,0);
  monitor.snapshot(true);monitor.snapshot(true);
  assert.equal(ranks,1);
  assert.equal(requests.length,0);
  config.share=true;
  monitor.configure();
  assert.equal(requests.length,1);
  assert.deepEqual(JSON.parse(requests[0].body),data);
  assert.equal(requests[0].redirect,'error');
  monitor.close();
});
test('Node Hub isolates authenticated live readings from stats',async(t)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tm-test-system-'));
  const hub=require('../../src/hub/server').createHub({secret:'test',host:'127.0.0.1',port:0,dataFile:path.join(dir,'hub.json')});
  t.after(async()=>{await hub.stop();fs.rmSync(dir,{recursive:true,force:true});});
  await hub.start();
  const base='http://127.0.0.1:'+hub.server.address().port+'/api/';
  const headers={authorization:'Bearer test'};
  assert.equal((await fetch(base+'system')).status,401);
  const put=body=>fetch(base+'system',{headers,method:'PUT',body:JSON.stringify(body)});
  assert.equal((await put({})).status,400);
  assert.equal((await put({...data,extra:'x'.repeat(5000)})).status,413);
  assert.equal((await put({...data,name:'private'})).status,200);
  const result=await (await fetch(base+'system',{headers})).json();
  assert.deepEqual(reading(result.devices[0]),data);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.deepEqual(hub.getDevices(),[]);
});

test('a response from the previous Hub cannot populate the new device scope',async()=>{
  let url='https://first.invalid';
  let finish;
  const request=new Promise(resolve=>{finish=resolve;});
  const monitor=createMonitor(()=>({deviceId:'local',url,secret:'test',share:false}),
    async()=>request,()=>({sample:()=>data,close(){}}));
  const first=monitor.snapshot(false,true);
  url='https://second.invalid';
  const second=monitor.snapshot(false,true);
  assert.notEqual(first.generation,second.generation);
  finish(Response.json({devices:[{...data,ageMs:0}]}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(monitor.snapshot(false,true).remote,[]);
  monitor.close();
});
