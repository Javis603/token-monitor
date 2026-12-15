// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createSampler} = require('../../src/shared/system/sampler');
const {processTable} = require('../../src/electron/systemMonitor/processTable.mts');

test('Dashboard can search beyond the Dock ranking and groups helpers without exporting paths',()=>{
  const processes = Array.from({length:8},(_,i)=>({pid:i+10,name:'Tool '+i,start:100-i,ram:i+1}));
  const sampler=createSampler({counters:()=>({}),processes:()=>processes});
  assert.equal(sampler.rank(1000).ram.length,5);
  const rows=sampler.processList();
  assert.equal(rows.length,8);
  const bundle=()=>'/Users/private/Example.app';
  const table=processTable(rows,bundle);
  assert.equal(table.rows[0].app,'Example');
  assert.equal(JSON.stringify(table).includes('/Users/'),false);
  assert.deepEqual([...new Set(table.rows.map(r=>r.group))],[17]);
  assert.equal(processTable(rows.reverse(),bundle).rows[0].group,17);
  sampler.stopRanking();
  assert.deepEqual(sampler.processList(),[]);
});

test('process groups respect launchers and reject a reused parent PID',()=>{
  const sampler=createSampler({counters:()=>({}),processes:()=>[
    {pid:20,name:'explorer',start:1},{pid:21,name:'Editor',ppid:20,start:5},
    {pid:22,name:'Editor Helper',ppid:21,start:8},{pid:23,name:'Other',ppid:21,start:3}
  ]});
  sampler.rank();
  assert.deepEqual(processTable(sampler.processList(),()=>undefined).rows.map(r=>r.group),[20,21,21,23]);
});
