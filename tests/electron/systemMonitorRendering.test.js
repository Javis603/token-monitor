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
  cancelled = 0;
  getAnimations() { return []; }
  /** @param {unknown} _frames @param {number|KeyframeAnimationOptions} duration */
  animate(_frames,duration) {
    const times = this.times;
    return {
      duration, paused: false,
      cancel:()=>{ this.cancelled++; },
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
  const peer={...row,deviceId:'peer',rx:90,tx:25};
  const remote=[peer];
  const {graph}=context.window.createSystemCharts({
    el,t:(/** @type {string} */ key)=>key,fmt:String,svg:(/** @type {string} */ tag,/** @type {Record<string,string>} */ attrs)=>{
      const node=el(tag);
      for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
      return node;
    },moving,metrics:{cpu:['','cpu'],gpu:['','gpu'],net:['','rx','','','tx']},
    history:(/** @type {string} */ id)=>id==='local' ? [{at:0},{at:59000,cpu:5,gpu:25},row] : remote,
    state:{snapshot:{localDeviceId:'local'},minutes:1}
  });
  return {fast:graph('cpu',row,true), slow:graph('gpu',row,true),graph,row,peer,remote};
}

test('remote plots end at the last reading and slide once for adjacent observations', t=>{
  let moving=true;
  const {graph,peer,remote}=chartTiles(t,()=>moving);
  const animate=t.mock.method(Node.prototype,'animate');
  t.mock.timers.tick(8000);
  const plot=graph('cpu',peer);
  assert.equal(plot.querySelector('.sm-axis').children[1].textContent,new Date(peer.at).toLocaleTimeString());
  const line=plot.querySelector('.sm-trace').querySelectorAll('path')[1];
  assert.match(line.getAttribute('d'),/^M555\.00 /);
  assert.equal(animate.mock.callCount(),0);
  const next={...peer,at:70000,cpu:25};
  remote.push(next);
  graph('cpu',next,false,null,peer.at);
  graph('cpu',next,true,null,peer.at);
  assert.equal(animate.mock.callCount(),4,'both traces and both markers slide');
  for (const call of animate.mock.calls) assert.equal(call.result?.duration,400);
  moving=false;
  graph('cpu',next,false,null,peer.at);
  moving=true;
  const late={...next,at:90000};
  remote.push(late);
  const gap=graph('cpu',late,false,null,next.at);
  assert.equal(animate.mock.callCount(),4,'reduced motion and missed readings never slide');
  assert.equal(gap.querySelector('.sm-trace').querySelectorAll('path')[1].getAttribute('d').split('M').length,3);
});

test('remote slides cover the previous left edge without rescaling rates to a departing peak', t=>{
  const {graph,peer,remote}=chartTiles(t);
  const animate=t.mock.method(Node.prototype,'animate');
  const next={...peer,at:88000};
  remote.length=0;
  for (let at=0;at<=70000;at+=10000) remote.push({...peer,at,rx:at===10000?900:90});
  remote.push(next);
  const plot=graph('net',next,false,null,70000);
  const path=plot.querySelector('.sm-trace').querySelector('path').getAttribute('d');
  const frames=/** @type {Keyframe[]} */ (animate.mock.calls[0].arguments[0]);
  const shift=parseFloat(String(frames[0].transform).split('(')[1])*560/100;
  assert.ok(parseFloat(path.slice(1))+shift<=5,'trace covers the left edge at the start of the slide');
  const settled=graph('net',next).querySelector('.sm-trace').querySelector('path').getAttribute('d');
  assert.ok(path.endsWith(settled.slice(1)),'settled coordinates stay unchanged');
});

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

test('tile refresh preserves paths across gaps and drops missing markers and old motion', t=>{
  const {fast,graph,row}=chartTiles(t);
  const card=el('button');
  card.append(fast);
  const trace=fast.querySelector('.sm-trace');
  const line=trace.querySelectorAll('path')[1];
  const start=line.getAttribute('d');
  t.mock.timers.tick(1000);
  const previous=trace.times.length;
  row.at+=1000;
  row.cpu=NaN;
  assert.equal(graph('cpu',row,true,card),fast);
  assert.equal(trace.cancelled,1);
  assert.equal(fast.querySelector('.sm-dot-lane'),null);
  assert.notEqual(line.getAttribute('d'),start);
  t.mock.timers.tick(1);
  assert.equal(trace.times.length,previous+1);
  row.at+=5000;
  row.cpu=40;
  t.mock.timers.tick(5000);
  graph('cpu',row,true,card);
  assert.equal(fast.querySelector('.sm-trace'),trace);
  assert.equal(trace.querySelectorAll('path')[1],line);
  assert.equal(line.getAttribute('d').split('M').length,3,'gap starts a new subpath');
  assert.ok(fast.querySelector('.sm-dot-lane'));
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
  const local={at:1000,cpu:20,gpu:10,storage:{total:500e9,free:80e9}},processes=[{pid:1,group:1,name:'App',app:'App',cpu:1}];
  panel.update({local,processes,sensors:{gpuPower:1}});
  const root=panel.view(local,1);
  await new Promise(resolve=>setImmediate(resolve));
  const first=()=>root.querySelector('.sm-results').firstChild;
  assert.equal(root.querySelector('.sm-storage .sm-spec-head').textContent,'storage84%');
  assert.equal(root.querySelector('.sm-table').style.getPropertyValue('--rank'),'green');
  const original=first();
  panel.view({...local,storage:{total:500e9,free:50e9}},1);
  assert.equal(root.querySelector('.sm-storage .sm-spec-head').textContent,'storage90%');
  panel.view({...local,storage:null},1);
  assert.equal(root.querySelector('.sm-storage'),null);
  panel.update({local,sensors:{gpuPower:2}});
  panel.view(local,1);
  assert.equal(root.querySelector('.sm-storage .sm-spec-head').textContent,'storage84%');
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
