// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createSampler} = require('../../src/shared/system/sampler');
const {processTable} = require('../../src/electron/systemMonitor/processTable.mts');

test('Dashboard can search beyond the Dock ranking and groups helpers without exporting paths',async ()=>{
  let now=1000;
  const processes = () => Array.from({length:8},(_,i)=>({pid:i+10,name:'Tool '+i,start:100-i,ram:i+1,write:i*now}));
  const sampler=createSampler({counters:()=>({}),processes});
  sampler.rank(now);
  now+=1000;
  const top=sampler.rank(now);
  assert.deepEqual(Object.keys(top).sort(),['cpu','ram','read']);
  assert.deepEqual(top.ram.map(row=>row.pid),[17,16]);
  const rows=sampler.processList();
  assert.equal(rows.length,8);
  assert.equal(rows[1].write,1000);
  const bundle=()=>'/Users/private/Example.app';
  const table=await processTable(rows,bundle);
  assert.equal(table.rows[0].app,'Example');
  assert.equal(JSON.stringify(table).includes('/Users/'),false);
  assert.deepEqual([...new Set(table.rows.map(r=>r.group))],[17]);
  assert.equal((await processTable(rows.reverse(),bundle)).rows[0].group,17);
  sampler.stopRanking();
  assert.deepEqual(sampler.processList(),[]);
});

test('process groups respect launchers and reject a reused parent PID',async ()=>{
  const sampler=createSampler({counters:()=>({}),processes:()=>[
    {pid:20,name:'explorer',start:1},{pid:21,name:'Editor',ppid:20,start:5},
    {pid:22,name:'Editor Helper',ppid:21,start:8},{pid:23,name:'Other',ppid:21,start:3}
  ]});
  sampler.rank();
  assert.deepEqual((await processTable(sampler.processList(),()=>undefined)).rows.map(r=>r.group),[20,21,21,23]);
});

for (const shell of ['bash','fish','dash','ksh','csh','tcsh','nu']) {
  test(`programs launched by ${shell} keep separate groups with their own helpers`,async ()=>{
    const sampler=createSampler({counters:()=>({}),processes:()=>[
      {pid:10,name:'Terminal'},{pid:11,name:shell,ppid:10},
      {pid:12,name:'node',ppid:11},{pid:13,name:'python',ppid:11},
      {pid:14,name:'helper',ppid:12}
    ]});
    sampler.rank();
    const {rows}=await processTable(sampler.processList(),()=>undefined);
    assert.deepEqual(rows.slice(2).map(r=>[r.group,r.app]),[[12,'node'],[13,'python'],[12,'node']]);
  });
}

test('groups without a macOS bundle take the platform application name for their root',async ()=>{
  const sampler=createSampler({counters:()=>({}),processes:()=>[
    {pid:30,name:'chrome',start:1},{pid:31,name:'chrome',ppid:30,start:2},{pid:40,name:'tool',start:3}
  ]});
  sampler.rank();
  const names=new Map([[30,'Google Chrome']]);
  /** @type {number[]} */
  const lookups=[];
  const rows=(await processTable(sampler.processList(),()=>undefined,({pid})=>{
    lookups.push(pid);
    return names.get(pid);
  })).rows;
  assert.deepEqual(lookups,[30,40],'look up each application once per table');
  assert.deepEqual(rows.map(r=>[r.pid,r.group,r.app]),[[30,30,'Google Chrome'],[31,30,'Google Chrome'],[40,40,'tool']]);
});
