// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Element } = require('../helpers/notchPanel');

const renderer = path.resolve(__dirname, '../../src/electron/renderer/systemMonitor');
const source = (/** @type {string} */ file) => fs.readFileSync(path.join(renderer,file),'utf8');
class Node extends Element {
  isConnected = true;
  clientWidth = 180;
  clientHeight = 34;
  /** @type {number[]} */
  times = [];
  animate() {
    const times = this.times;
    return {
      paused: false,
      pause(){ this.paused=true; },
      set currentTime(/** @type {number} */ t){ times.push(t); }
    };
  }
  replaceWith(/** @type {Node} */ next) {
    this.parentNode.insertBefore(next,this);
    this.remove();
  }
}
function el(/** @type {string} */ tag, cls='', text='') {
  const node = new Node(tag,null);
  node.className=cls;
  node.textContent=text;
  return node;
}

/** @param {import('node:test').TestContext} t */
function chartTiles(t, moving=()=>true) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:60000});
  const context=vm.createContext({window:{},Date,performance:{now:Date.now},setTimeout,clearTimeout,devicePixelRatio:2});
  vm.runInContext(source('charts.js'),context);
  const row={at:60000,deviceId:'local',cpu:90,gpu:25};
  const {graph}=context.window.createSystemCharts({
    el,svg:()=>el('svg'),moving,metrics:{cpu:['','cpu'],gpu:['','gpu']},
    history:()=>[{at:0},{at:59000,cpu:5,gpu:25},row],
    state:{snapshot:{localDeviceId:'local'},minutes:1}
  });
  return {fast:graph('cpu',row,true), slow:graph('gpu',row,true)};
}

test('a fast marker stays with its trace without driving other tiles at its rate', t=>{
  let moving=true;
  const animate=t.mock.method(Node.prototype,'animate');
  const {fast,slow}=chartTiles(t,()=>moving);
  for (const {result} of animate.mock.calls) {
    assert.equal(result?.paused,true,'only the chart clock should advance animations');
  }
  const trace=fast.querySelector('.sm-trace').times;
  for(let i=0;i<95;i++) t.mock.timers.tick(10);
  assert.ok(trace.length>2);
  assert.deepEqual(fast.querySelector('.sm-dot-lane').times,trace);
  assert.ok(slow.querySelector('.sm-trace').times.length<trace.length);
  assert.equal(slow.querySelector('.sm-dot-lane').times.length,0);
  moving=false;
  const count=trace.length;
  t.mock.timers.tick(1000);
  assert.equal(trace.length,count);
});

test('detached plots stop immediately and connected plots finish once at the local deadline', t=>{
  const {fast,slow}=chartTiles(t);
  const detached=fast.querySelector('.sm-trace');
  const trace=slow.querySelector('.sm-trace').times;
  t.mock.timers.tick(500);
  assert.ok(detached.times.length>0 && trace.length>0);
  detached.isConnected=false;
  const count=detached.times.length;
  t.mock.timers.tick(3200);
  assert.equal(trace.at(-1),3500);
  const finished=trace.length;
  t.mock.timers.tick(1000);
  assert.equal(trace.length,finished);
  assert.equal(detached.times.length,count);
});

test('sensor and expanded chart updates preserve the process list until the next ranking', async()=>{
  const context=vm.createContext({
    window:{SystemProcessHistory:require(path.join(renderer,'processHistory.js'))},
    document:{documentElement:{lang:'en'}},navigator:{platform:'MacIntel'}
  });
  vm.runInContext(source('processPanel.js'),context);
  const panel=context.window.createProcessPanel({
    el,button:()=>el('button'),processName:()=>el('span'),t:String,fmt:String,label:String,
    metrics:{sysCpu:['','cpu','green'],sysGpu:['','gpu','blue'],sysRam:['','ram','purple'],sysDisk:['','read','orange']},
    icon:()=>el('svg'),readDevice:async()=>({gpu:'GPU',uptime:1}),
    focus:()=>el('div','detail'),selectMetric(){}
  });
  const local={at:1000,cpu:20,gpu:10},processes=[{pid:1,group:1,name:'App',app:'App',cpu:1}];
  panel.update({local,processes,sensors:{gpuPower:1}});
  const root=panel.view(local,1);
  await new Promise(resolve=>setImmediate(resolve));
  const first=()=>root.querySelector('.sm-results').firstChild;
  assert.equal(root.querySelector('.sm-table').style.getPropertyValue('--rank'),'green');
  const original=first();
  panel.update({local,sensors:{gpuPower:2}});
  panel.view(local,1);
  assert.match(root.textContent,/2\.0 W/);
  assert.ok(first()===original);
  panel.select('sysCpu');
  panel.view(local,1);
  const expanded=first(),detail=root.querySelector('.detail');
  panel.view({...local,at:2000},1);
  assert.ok(root.querySelector('.detail')!==detail);
  assert.ok(first()===expanded);
  panel.update({local,processes});
  panel.view(local,1);
  assert.ok(first()!==expanded);
});
