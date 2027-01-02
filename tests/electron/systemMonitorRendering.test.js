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
  scrollTop = 0;
  /** @type {(() => void)|undefined} */
  onclick;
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
  prepend(/** @type {Node} */ next) {
    this.insertBefore(next,this.firstChild);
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
  const {graph,sparkPlot}=context.window.createSystemCharts({
    el,t:(/** @type {string} */ key)=>key,fmt:String,svg:(/** @type {string} */ tag,/** @type {Record<string,string>} */ attrs)=>{
      const node=el(tag);
      for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
      return node;
    },moving,metrics:{cpu:['','cpu'],gpu:['','gpu'],net:['','rx','','','tx']},
    history:(/** @type {string} */ id)=>id==='local' ? [{at:0},{at:59000,cpu:5,gpu:25},row] : remote,
    state:{snapshot:{localDeviceId:'local'},minutes:1,paused:false}
  });
  return {fast:graph('cpu',row,true), slow:graph('gpu',row,true),graph,sparkPlot,row,peer,remote};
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
  panel.update({local,processes:[{pid:1,group:1,name:'App',app:'App',cpu:9}]});
  panel.view(local,1);
  assert.ok(first()===expanded,'reconciled ranking reuses the existing process row in place');
  assert.match(first().textContent,/9\.0%/,'new ranking values still update in place');
});

test('process table shows live column totals and full-column heatmap classes without rebuilding rows', ()=>{
  const context=vm.createContext({
    window:{SystemProcessHistory:require(path.join(renderer,'processHistory.js'))},
    document:{documentElement:{lang:'en'}},navigator:{platform:'MacIntel'}
  });
  vm.runInContext(source('processPanel.js'),context);
  const panel=context.window.createProcessPanel({
    el,button:(/** @type {string} */ cls,/** @type {string} */ text,/** @type {() => void} */ click)=>{const b=el('button',cls,text); b.onclick=click; return b;},
    processName:()=>el('span'),t:String,
    fmt:(/** @type {string} */ k,/** @type {number|null|undefined} */ n)=>n==null?'—':k==='cpu'||k==='gpu'?Math.round(n)+'%':String(n),
    label:String,
    metrics:{sysCpu:['','cpu','green'],sysGpu:['','gpu','blue'],sysRam:['','ram','purple'],sysDisk:['','read','orange']},
    icon:()=>el('svg'),readDevice:async()=>({gpu:'GPU',uptime:1}),
    focus:()=>el('div','detail'),selectMetric(){}
  });
  const local={at:1000,cpu:41,ram:12*2**30,total:32*2**30,read:5000,write:12000};
  const processes=[
    {pid:1,group:1,name:'Heavy',app:'Heavy',cpu:55,ram:5*2**30,read:60e6,write:15e6},
    {pid:2,group:2,name:'Idle',app:'Idle',cpu:1,ram:100*2**20,read:0,write:0}
  ];
  panel.update({local,processes});
  const root=panel.view(local,1);
  const totals=()=>Array.from(root.querySelectorAll('.sm-col-total'),node=>node.textContent);
  assert.deepEqual(totals(),['41%','38%','5000','12000']);
  const firstRow=root.querySelector('.sm-results').firstChild;
  const cells=firstRow.children.slice(1);
  assert.ok(cells[0].classList.contains('sm-heat-high'),'sorted CPU cell gets high heat');
  assert.ok(cells[1].classList.contains('sm-heat-high'),'non-sorted RAM cell gets high heat');
  assert.ok(cells[2].classList.contains('sm-heat-high'),'non-sorted disk read cell gets high heat');
  assert.ok(cells[3].classList.contains('sm-heat-med'),'non-sorted disk write cell gets medium heat');
  // Updating readings updates column totals in place without replacing process rows.
  panel.view({...local,at:2000,cpu:62,ram:16*2**30},1);
  assert.deepEqual(totals(),['62%','50%','5000','12000']);
  assert.equal(root.querySelector('.sm-results').firstChild,firstRow);
});

test('sparkPlot drives local Fleet sparks on the shared low-fps clock and slides remote sparks only on new samples', t=>{
  let moving=true;
  const {sparkPlot}=chartTiles(t,()=>moving);
  const animate=t.mock.method(Node.prototype,'animate');

  const localHost=el('div','sm-kpi-plot');
  const localStage=sparkPlot(localHost,{
    traces:[{points:[{at:58000,value:20},{at:59000,value:40},{at:60000,value:60}]}],
    endAt:60000,max:100,local:true
  });
  assert.equal(animate.mock.callCount(),1,'local spark starts one paused compositor scroll');
  assert.equal(animate.mock.calls[0].result?.paused,true);
  const localTrace=localStage.querySelector('.sm-trace');
  t.mock.timers.tick(600);
  assert.ok(localTrace.times.length>0,'shared clock advances local spark');

  const remoteHost=el('div','sm-metric-plot');
  const remotePoints=[{at:40000,value:30},{at:50000,value:50}];
  const remoteStage=sparkPlot(remoteHost,{
    traces:[{points:remotePoints}],endAt:50000,max:100,local:false
  });
  assert.equal(animate.mock.callCount(),1,'initial remote spark renders settled without animation');

  // Repeating the same remote timestamp does zero work and spawns no animation.
  assert.equal(sparkPlot(remoteHost,{
    traces:[{points:remotePoints}],endAt:50000,fromAt:50000,max:100,local:false
  }),remoteStage);
  assert.equal(animate.mock.callCount(),1);

  // A new remote sample reuses the stage and runs one 400ms native slide.
  remotePoints.push({at:60000,value:75});
  assert.equal(sparkPlot(remoteHost,{
    traces:[{points:remotePoints}],endAt:60000,fromAt:50000,max:100,local:false
  }),remoteStage);
  assert.equal(animate.mock.callCount(),2);
  assert.equal(animate.mock.calls[1].result?.duration,400);
  assert.equal(animate.mock.calls[1].result?.paused,false);

  // Reduced motion disables further slides cleanly.
  moving=false;
  remotePoints.push({at:70000,value:80});
  sparkPlot(remoteHost,{
    traces:[{points:remotePoints}],endAt:70000,fromAt:60000,max:100,local:false
  });
  assert.equal(animate.mock.callCount(),2);
});

test('device info panel updates in place and preserves scrollTop across live process rankings and storage changes', async()=>{
  const context=vm.createContext({
    window:{SystemProcessHistory:require(path.join(renderer,'processHistory.js'))},
    document:{documentElement:{lang:'en'}},navigator:{platform:'MacIntel'}
  });
  vm.runInContext(source('processPanel.js'),context);
  let stateChanges=0;
  const panel=context.window.createProcessPanel({
    el,button:(/** @type {string} */ cls,/** @type {string} */ text,/** @type {() => void} */ click)=>{const b=el('button',cls,text); b.onclick=click; return b;},
    processName:()=>el('span'),t:String,fmt:String,label:String,
    metrics:{sysCpu:['','cpu','green'],sysGpu:['','gpu','blue'],sysRam:['','ram','purple'],sysDisk:['','read','orange']},
    icon:()=>el('svg'),readDevice:async()=>({system:'macOS',gpu:'GPU',uptime:3600}),
    focus:()=>{ const box=el('div','detail'); box.append(el('div','sm-title')); return box; },selectMetric(){},
    onStateChange(){stateChanges++;}
  });
  const local={at:1000,cpu:20,gpu:10,ram:8*2**30,total:16*2**30,storage:{total:500e9,free:80e9}};
  const processes=[{pid:1,group:1,name:'App',app:'App',cpu:5}];
  panel.update({local,processes});
  const root=panel.view(local,1);
  await new Promise(resolve=>setImmediate(resolve));

  const deviceCard=root.querySelector('.sm-device');
  assert.ok(deviceCard);
  deviceCard.scrollTop=140;

  // A new process ranking + CPU/storage reading updates device meters in place without resetting scrollTop.
  const nextLocal={...local,at:2000,cpu:48,storage:{total:500e9,free:50e9}};
  panel.update({local:nextLocal,processes:[{pid:1,group:1,name:'App',app:'App',cpu:22}],revision:2});
  panel.view(nextLocal,1);
  assert.equal(root.querySelector('.sm-device'),deviceCard,'device info card DOM node stays mounted across rankings');
  assert.equal(deviceCard.scrollTop,140,'scrollTop does not jump back to top');
  assert.equal(deviceCard.querySelector('.sm-storage .sm-spec-head').textContent,'storage90%');

  // Even when a structural change (storage disappearing) rebuilds the panel, scrollTop is restored.
  panel.view({...nextLocal,at:3000,storage:null},1);
  const rebuilt=root.querySelector('.sm-device');
  assert.notEqual(rebuilt,deviceCard);
  assert.equal(rebuilt.scrollTop,140,'scrollTop is preserved across structural device info rebuilds');

  // Expanding a metric and closing via close() or back button returns cleanly to device info.
  panel.select('sysCpu');
  panel.view({...nextLocal,at:4000,storage:null},1);
  assert.equal(panel.whole(),true);
  assert.equal(root.querySelector('.sm-device'),null);
  panel.close();
  assert.equal(panel.whole(),false);
  assert.ok(root.querySelector('.sm-device'));

  panel.select('sysCpu');
  panel.view({...nextLocal,at:5000,storage:null},1);
  const back=root.querySelector('.detail .sm-option');
  assert.ok(back);
  back.onclick();
  assert.equal(panel.whole(),false);
  assert.equal(stateChanges,1,'back button notifies parent to clear active tile state immediately');
});

test('process rows and inspector members reorder with moveBefore without tearing down nodes', t=>{
  const context=vm.createContext({
    window:{SystemProcessHistory:require(path.join(renderer,'processHistory.js'))},
    document:{documentElement:{lang:'en'}},navigator:{platform:'MacIntel'}
  });
  vm.runInContext(source('processPanel.js'),context);
  const panel=context.window.createProcessPanel({
    el,button:(/** @type {string} */ cls,/** @type {string} */ text,/** @type {() => void} */ click)=>{const b=el('button',cls,text); b.onclick=click; return b;},
    svg:(/** @type {string} */ tag,/** @type {Record<string,string|number>} */ attrs)=>{const n=el(tag); for (const [k,v] of Object.entries(attrs||{})) n.setAttribute(k,v); return n;},
    processName:()=>el('span'),chartTip(){},t:String,fmt:String,label:String,
    metrics:{sysCpu:['','cpu','green'],sysGpu:['','gpu','blue'],sysRam:['','ram','purple'],sysDisk:['','read','orange']},
    icon:()=>el('svg'),readDevice:async()=>({system:'macOS',gpu:'GPU',uptime:3600}),
    focus:()=>el('div','detail'),selectMetric(){}
  });
  const local={at:1000,cpu:30,ram:8*2**30,total:16*2**30};
  const p1=[
    {pid:1,group:1,name:'Alpha',app:'Alpha',cpu:20},
    {pid:2,group:1,name:'Alpha Helper',app:'Alpha',cpu:5},
    {pid:3,group:3,name:'Beta',app:'Beta',cpu:10}
  ];
  panel.update({local,processes:p1,revision:1});
  const root=panel.view(local,1);
  const results=root.querySelector('.sm-results');
  const moveSpy=t.mock.method(results,'moveBefore');
  const [alphaRow,betaRow]=results.children;
  alphaRow.onclick();

  const inspector=root.querySelector('.sm-inspector');
  const members=inspector.querySelector('.sm-members');
  const memberMoveSpy=t.mock.method(members,'moveBefore');
  const [m1,m2]=members.children;
  members.scrollTop=64;

  // Swap both top-level process ranking and member process ranking.
  const p2=[
    {pid:1,group:1,name:'Alpha',app:'Alpha',cpu:4},
    {pid:2,group:1,name:'Alpha Helper',app:'Alpha',cpu:12},
    {pid:3,group:3,name:'Beta',app:'Beta',cpu:40}
  ];
  panel.update({local:{...local,at:2000},processes:p2,revision:2});
  panel.view({...local,at:2000},1);

  assert.equal(results.children[0],betaRow,'Beta row moved in place without rebuilding');
  assert.equal(results.children[1],alphaRow,'Alpha row kept same DOM node');
  assert.ok(moveSpy.mock.callCount()>=1,'process list uses moveBefore');
  assert.equal(root.querySelector('.sm-inspector'),inspector,'inspector container reused in place');
  assert.equal(members.children[0],m2,'member row reordered in place');
  assert.equal(members.children[1],m1,'member row kept same DOM node');
  assert.ok(memberMoveSpy.mock.callCount()>=1,'member list uses moveBefore');
  assert.equal(members.scrollTop,64,'member list scrollTop preserved');
});
