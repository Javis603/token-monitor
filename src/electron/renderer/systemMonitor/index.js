// @ts-check
'use strict';

(() => {
  /**
   * @typedef {import('./charts').SystemReading} SystemReading
   * @typedef {import('./charts').SystemSnapshot} SystemSnapshot
   * @typedef {import('./charts').SystemTask} SystemTask
   * @typedef {import('./charts').SystemMetric} SystemMetric
   * @typedef {import('./charts').SystemEl} SystemEl
   * @typedef {{share?:boolean, connected?:boolean, [key:string]:boolean|undefined}} Prefs
   * A device from the Dashboard's device list, with its live AI activity.
   * @typedef {{deviceId:string, name?:string, deviceKind?:string, platformLabel?:string, isLocal?:boolean,
   *   stale?:boolean, activeSessionCount?:number, liveTokPerSec?:number,
   *   liveSessions?:{project?:string, tool?:string, model?:string}[]}} Machine
   */
  /** @type {any} */
  const host = window;
  /** @type {{systemRead(request:object): Promise<any>, onSystemPrefs(listener:(prefs:Prefs) => void): void}} */
  const api = host.tokenMonitorEdgeDock || host.tokenMonitor;
  const pane = document.getElementById('systemPane');
  /** @param {string} key @returns {string} */
  const t = key => host.TokenMonitorI18n.translate(document.documentElement.lang,'system.'+key);
  // Phosphor Bold paths use a 256-unit viewBox. See icons/THIRD_PARTY_NOTICES.md.
  /** @type {Record<string,SystemMetric>} */
  const metrics = {
    sysCpu:['CPU','cpu','#71dfbd','M156 88h-56a12 12 0 0 0-12 12v56a12 12 0 0 0 12 12h56a12 12 0 0 0 12-12v-56a12 12 0 0 0-12-12m-12 56h-32v-32h32Zm88-4h-12v-24h12a12 12 0 0 0 0-24h-12V56a20 20 0 0 0-20-20h-36V24a12 12 0 0 0-24 0v12h-24V24a12 12 0 0 0-24 0v12H56a20 20 0 0 0-20 20v36H24a12 12 0 0 0 0 24h12v24H24a12 12 0 0 0 0 24h12v36a20 20 0 0 0 20 20h36v12a12 12 0 0 0 24 0v-12h24v12a12 12 0 0 0 24 0v-12h36a20 20 0 0 0 20-20v-36h12a12 12 0 0 0 0-24m-36 56H60V60h136Z'],
    sysRam:['memory','ram','#b69afa','M232 52H24A20 20 0 0 0 4 72v128a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0v-12h24v12a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0V72a20 20 0 0 0-20-20M28 76h200v88H28Zm92 64v-40a12 12 0 0 0-12-12H56a12 12 0 0 0-12 12v40a12 12 0 0 0 12 12h52a12 12 0 0 0 12-12m-24-12H68v-16h28Zm52 24h52a12 12 0 0 0 12-12v-40a12 12 0 0 0-12-12h-52a12 12 0 0 0-12 12v40a12 12 0 0 0 12 12m12-40h28v16h-28Z'],
    sysGpu:['GPU','gpu','#7fbaff','M232 44H16A12 12 0 0 0 4 56v152a12 12 0 0 0 24 0v-12h16v12a12 12 0 0 0 24 0v-12h16v12a12 12 0 0 0 24 0v-12h16v12a12 12 0 0 0 24 0v-12h84a20 20 0 0 0 20-20V64a20 20 0 0 0-20-20m-4 128H28V68h200Zm-52-12a40 40 0 1 0-40-40a40 40 0 0 0 40 40m0-56a16 16 0 1 1-16 16a16 16 0 0 1 16-16m-96 56a40 40 0 1 0-40-40a40 40 0 0 0 40 40m0-56a16 16 0 1 1-16 16a16 16 0 0 1 16-16'],
    sysNet:['network','rx','#5cd4eb','M120.49 167.51a12 12 0 0 1 0 17l-32 32a12 12 0 0 1-17 0l-32-32a12 12 0 1 1 17-17L68 179V48a12 12 0 0 1 24 0v131l11.51-11.52a12 12 0 0 1 16.98.03m96-96l-32-32a12 12 0 0 0-17 0l-32 32a12 12 0 0 0 17 17L164 77v131a12 12 0 0 0 24 0V77l11.51 11.52a12 12 0 0 0 17-17Z','tx','down','up'],
    sysDisk:['disk','read','#ffb072','M224 60H32a20 20 0 0 0-20 20v96a20 20 0 0 0 20 20h192a20 20 0 0 0 20-20V80a20 20 0 0 0-20-20m-4 112H36V84h184Zm-56-44a16 16 0 1 1 16 16a16 16 0 0 1-16-16','write','read','write'],
    sysFleet:['fleet','','#93dece','M224 72h-12v-8a28 28 0 0 0-28-28H40a28 28 0 0 0-28 28v88a28 28 0 0 0 28 28h96v12a28 28 0 0 0 28 28h60a28 28 0 0 0 28-28v-92a28 28 0 0 0-28-28M40 156a4 4 0 0 1-4-4V64a4 4 0 0 1 4-4h144a4 4 0 0 1 4 4v8h-24a28 28 0 0 0-28 28v56Zm188 36a4 4 0 0 1-4 4h-60a4 4 0 0 1-4-4v-92a4 4 0 0 1 4-4h60a4 4 0 0 1 4 4Zm-104 16a12 12 0 0 1-12 12H88a12 12 0 0 1 0-24h24a12 12 0 0 1 12 12m88-84a12 12 0 0 1-12 12h-12a12 12 0 0 1 0-24h12a12 12 0 0 1 12 12']
  };
  const keys = Object.keys(metrics).slice(0,5);
  const label = (/** @type {string} */ key) => ['sysCpu','sysGpu'].includes(key) ? metrics[key][0] : t(metrics[key][0]);
  /** @type {Map<string,SystemReading[]>} */
  const histories = new Map();
  /** @type {Set<HTMLElement>} */
  const meters = new Set();
  // Set by the first reading; nothing paints before it.
  /** @type {SystemSnapshot} */
  let snapshot;
  /** @type {Prefs} */
  let prefs = {};
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  let surfaceHidden = false, busy = false, enabled = false, paused = false;
  /** @type {Machine[]} */
  let machines = [];
  let scope = 'all', selected = '', detail = 'sysCpu', minutes = 1;
  /** @type {SystemEl} */
  const el = (tag,cls,text) => {
    const node = document.createElement(tag);
    node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  };
  /** @param {string} cls @param {string} text @param {() => void} click */
  function button(cls,text,click) {
    const node = el('button',cls,text);
    node.type = 'button';
    node.onclick = click;
    return node;
  }
  /** @param {string} tag @param {Record<string,string|number|boolean>} [attrs] */
  function svg(tag,attrs={}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg',tag);
    for (const [k,v] of Object.entries(attrs)) node.setAttribute(k,String(v));
    return node;
  }
  /** @param {string} key */
  function icon(key,monochrome=false) {
    const [, ,color,d] = metrics[key];
    const node = svg('svg',{viewBox:'0 0 256 256',width:18,height:18,'aria-hidden':true});
    node.append(svg('path',{d,fill:monochrome?'currentColor':color}));
    return node;
  }
  /** @param {string} key @param {number|null|undefined} n */
  function fmt(key,n,short=false) {
    if (n==null || !Number.isFinite(n)) return '—';
    if (key==='cpu'||key==='gpu') return Math.round(n)+'%';
    if (key==='ram') {
      const unit = n>=2**30 ? 3 : n>=2**20 ? 2 : n>=1024 ? 1 : 0;
      const amount = n/1024**unit;
      const digits = unit===3 ? (short?1:2) : 0;
      return Number(amount.toFixed(digits))+(short?['B','K','M','G'][unit]:[' B',' KiB',' MiB',' GiB'][unit]);
    }
    const power = Math.min(3,Math.max(0,Math.floor(Math.log10(n||1)/3)));
    const value = n/1000**power;
    return value.toFixed(value>=10||power===0?0:1)+(short?'':' ')+['B','K','M','G'][power]+(short?'':(power?'B/s':'/s'));
  }
  /** @type {Record<string,string>} */
  const pressureFields = {sysCpu:'cpuPressure',sysRam:'ramPressure'};
  // CPU and memory take the caution or alert colour when work on that machine
  // stalls, not when they are merely full. Devices that do not report a level
  // keep their usual colours.
  /** @param {HTMLElement} node @param {string} key @param {SystemReading|undefined} row */
  function pressure(node,key,row) {
    const level = row?.[pressureFields[key]];
    const name = level===2 ? 'severe' : level===1 ? 'elevated' : '';
    if ((node.dataset.pressure || '')===name) return;
    if (name) {
      node.dataset.pressure = name;
      node.setAttribute('aria-description',t(name==='severe' ? 'pressureSevere' : 'pressureElevated'));
    } else {
      delete node.dataset.pressure;
      node.removeAttribute('aria-description');
    }
  }
  /** @param {string} key */
  function title(key) {
    const node = el('div','sm-title');
    node.append(icon(key),el('span','',label(key)));
    return node;
  }
  const history = (/** @type {string} */ id) => histories.get(id) || [];
  /** @param {SystemReading} row */
  function record(row) {
    const list = history(row.deviceId);
    if (list.length && row.at-list[list.length-1].at < 500) return;
    list.push(row);
    while (list.length>900 || list[0].at<row.at-900000) list.shift();
    histories.set(row.deviceId,list);
  }
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  function moving() {
    return !paused && !document.hidden && !surfaceHidden &&
      !host.TokenMonitorMotionPreference.shouldReduceMotion(document.documentElement.dataset.reduceMotion,reducedMotion.matches);
  }
  const {graph,chartTip} = host.createSystemCharts({
    el,svg,t,fmt,metrics,moving,history,
    state: { get snapshot(){return snapshot;},get minutes(){return minutes;},get paused(){return paused;} }
  });
  /** @param {string} key @param {SystemReading} row */
  function value(key,row) {
    const [,field,color,,second='',a='',b=''] = metrics[key];
    const line = el('div','sm-value');
    if (second) line.append(el('small','',t(a)));
    line.append(el('strong','',fmt(field,row[field])));
    if (second) line.append(el('small','',t(b)),el('span','',fmt(second,row[second])));
    else if (field==='ram') line.append(el('small','','/ '+fmt(field,row.total)));
    line.style.setProperty('--ink',color);
    return line;
  }
  /** @param {string} key @param {SystemReading} row */
  function stats(key,row) {
    const [,field,,,second='',a='',b=''] = metrics[key];
    const bar = el('div','sm-stats');
    const data = history(row.deviceId).filter(x=>row.at-x.at<=minutes*60000);
    /** @param {string} name @param {string} k */
    function stat(name,k,peak=false) {
      const nums = data.map(p=>p[k]).filter(Number.isFinite);
      const n = nums.length ? (peak?Math.max(...nums):nums.reduce((a,b)=>a+b,0)/nums.length) : null;
      const item = el('div','',name);
      item.append(el('b','',fmt(k,n)));
      bar.append(item);
    }
    stat(t('avg')+(second?' · '+t(a):''),field);
    if (second) stat(t('avg')+' · '+t(b),second);
    else stat(t('peak'),field,true);
    if (field==='ram') {
      const item = el('div','',t('free'));
      item.append(el('b','',fmt('ram',row.total-row.ram)));
      bar.append(item);
    }
    return bar;
  }
  /** @param {{pid:number, name:string, icon?:string}} task */
  function processName(task) {
    const name = el('span','sm-process');
    let image;
    if (task.icon) {
      image = el('img','');
      image.alt = '';
      image.src = task.icon;
    } else {
      image = el('span','sm-process-fallback');
      image.setAttribute('aria-hidden','true');
      const client = task.name.toLowerCase().replace(/\.exe$/,'');
      if (['claude','codex','opencode','cursor','copilot','kiro','ollama'].includes(client)) {
        image.classList.add('sm-process-client','row-icon-'+client);
      } else {
        image.textContent = /^(node|python|bash|zsh|sh|tokscale|git|cargo|ruby|java|deno|bun)(\d|\.|$)/i.test(task.name)
          ? '›_' : Array.from(task.name)[0]?.toUpperCase();
      }
    }
    name.append(image,el('span','sm-process-text',task.name));
    name.ariaLabel = task.name+' · PID '+task.pid;
    return name;
  }
  let compare = 'cpu';
  const panel = pane && host.createProcessPanel({
    el, button, svg, t, fmt, processName, selectMetric, chartTip, icon, label, metrics,
    readDevice:()=>api.systemRead({deviceInfo:true}),
    focus:(/** @type {SystemReading} */ row)=>focus(detail,row)
  });
  /** @param {string} field @param {number} n @param {number} max */
  function usageBar(field,n,max) {
    const rail=el('div','sm-track');
    const bar=el('div','');
    bar.style.width=(max>0 && n>0?n/max*100:0)+'%';
    bar.style.background=metrics[field==='cpu'?'sysCpu':field==='ram'?'sysRam':'sysDisk'][2];
    rail.append(bar);
    return rail;
  }
  /** @param {string} key @param {SystemReading} row */
  function compactRanking(key,row) {
    const field=metrics[key][1];
    const box=el('div','sm-rank sm-rank-compact');
    if (row.deviceId!==snapshot.local.deviceId || !['cpu','ram','read','write'].includes(field)) return box;
    const entries=snapshot.top[field] || [];
    // Windows ranks processes by all I/O, including cached reads.
    if (/^Win/.test(navigator.platform) && (field==='read' || field==='write')) {
      const note=el('small','sm-dim',t(field==='read'?'ioRead':'ioWrite'));
      note.setAttribute('aria-description',t('ioNote'));
      box.append(note);
    }
    if (!entries.length) box.append(el('span','sm-dim',t('waiting')));
    for (const task of entries.slice(0,2)) {
      const line=el('div','sm-task');
      line.append(processName(task),usageBar(field,task.value,entries[0].value),el('span','',fmt(field,task.value)));
      box.append(line);
    }
    return box;
  }
  /** @param {string} id */
  function deviceName(id) {
    return machines.find(m=>m.deviceId===id)?.name || id;
  }
  function devices() {
    return [snapshot.local,...snapshot.remote];
  }
  function fleetSort() {
    const sort=el('div','sm-range sm-fleet-sort');
    for (const key of [...keys,'ai']) {
      const field=key==='ai'?'ai':metrics[key][1];
      const active=field===compare;
      const tab=button('sm-option'+(active?' on':''),(key==='ai'?'tok/s':label(key))+(active?' ↓':''),()=>{
        compare=field;
        paint();
      });
      tab.setAttribute('aria-pressed',String(active));
      sort.append(tab);
    }
    return sort;
  }
  /** @param {SystemReading} row */
  function deviceReadings(row) {
    const grid=el('div','sm-peer-metrics');
    for (const key of keys) {
      const [,field,ink,,other,primary='',secondary=''] = metrics[key];
      const item=el('div','sm-peer-metric');
      pressure(item,key,row);
      const n=row[field];
      item.append(title(key));
      if (other) {
        for (const [caption,value] of [[primary,n],[secondary,row[other]]]) {
          const line=el('div','sm-io');
          line.append(el('small','sm-dim',t(caption)),el('b','',fmt(field,value)));
          item.append(line);
        }
      } else {
        const ram=field==='ram';
        const percent=ram && row.total && Number.isFinite(n)?n/row.total*100:n;
        const line=el('div','sm-peer-number');
        line.append(el('strong','',fmt('cpu',percent)));
        if (ram) line.append(el('small','sm-dim',fmt(field,n)+' / '+fmt(field,row.total)));
        const track=el('div','sm-track');
        const bar=el('div','');
        bar.style.width=(percent || 0)+'%';
        bar.style.background=`var(--pressure, ${ink})`;
        track.append(bar);
        item.append(line,track);
      }
      grid.append(item);
    }
    return grid;
  }
  /** @param {string} id @param {SystemReading|undefined} row @param {Machine|undefined} machine @param {string} status */
  function peerCard(id,row,machine,status) {
    const card=button('sm-card sm-peer','',()=>{selected=id;paint();refresh();});
    card.dataset.key=id;
    card.disabled=!row;
    const head=el('div','sm-peer-head');
    const mark=el('span','device-kind-icon device-kind-'+(machine?.deviceKind || 'desktop'));
    mark.setAttribute('aria-hidden','true');
    head.append(mark,el('b','',deviceName(id)));
    if (machine?.platformLabel) head.append(el('span','sm-dim sm-platform',machine.platformLabel));
    head.append(el('small',row?'sm-online':'sm-dim',status));
    const sessions=machine?.activeSessionCount, tokPerSec=machine?.liveTokPerSec;
    if (sessions!=null && Number.isFinite(sessions)) {
      head.append(el('span','sm-dim sm-session-count',t('sessions')+' '+sessions));
    }
    if (tokPerSec!=null && Number.isFinite(tokPerSec)) {
      const rate=el('strong','sm-peer-rate',Math.round(tokPerSec));
      rate.append(el('small','sm-dim',' tok/s'));
      head.append(rate);
    }
    card.append(head);
    if (row) card.append(deviceReadings(row));
    return card;
  }
  /** @param {boolean} compact */
  function fleet(compact) {
    const box = el('div','sm-fleet');
    const readings = new Map(devices().map(row=>[row.deviceId,row]));
    const known = new Set(readings.keys());
    if (!compact) for (const m of machines) known.add(m.deviceId);
    const score=(/** @type {string} */ id)=>{
      const r=readings.get(id);
      if (!r) return -2;
      if (compare==='ai') return machines.find(m=>m.deviceId===id)?.liveTokPerSec ?? -1;
      return compare==='ram'?r.ram/r.total:r[compare] ?? -1;
    };
    const ids=[...known];
    if (!compact) {
      ids.sort((a,b)=>score(b)-score(a));
    }
    for (const id of ids) {
      const row = readings.get(id);
      const machine = machines.find(m=>m.deviceId===id);
      const status = !row?t('unavailable'):id===snapshot.local.deviceId?t('local'):Math.max(0,Math.floor((Date.now()-row.at)/1000))+' s';
      if (!compact) {
        box.append(peerCard(id,row,machine,status));
        continue;
      }
      const card=el('div','sm-peer');
      const head=el('div','sm-between');
      head.append(el('b','',deviceName(id)),el('small','sm-online',status));
      card.append(head,strip(row,true));
      box.append(card);
    }
    return box;
  }
  /** @param {SystemReading|undefined} row @param {boolean} small */
  function strip(row,small) {
    const line = el('div','sm-strip');
    for (const k of keys) {
      const [,field,,,,a] = metrics[k];
      const item = el('div','sm-item');
      item.ariaLabel = label(k)+(a?' · '+t(a):'');
      pressure(item,k,row);
      item.append(icon(k),el('span','',fmt(field,row?.[field],small)));
      line.append(item);
    }
    return line;
  }
  /** @param {string} key */
  function selectMetric(key) {
    detail=key;
  }
  /** @param {string} key @param {SystemReading} row */
  function tile(key,row) {
    const active = detail===key && (panel.whole() || row.deviceId!==snapshot.local.deviceId);
    const card = button('sm-card sm-tile'+(active?' on':''),'',()=>{
      panel.select(key);
      paint();refresh();
    });
    card.dataset.key=key;
    card.setAttribute('aria-pressed',String(active));
    pressure(card,key,row);
    card.style.setProperty('--ink',metrics[key][2]);
    const [,field,,,other='',a='',b=''] = metrics[key];
    const heading = title(key);
    const sensors=row.deviceId===snapshot.local.deviceId && snapshot.sensors;
    const temp=sensors && sensors[field+'Temp'];
    if (Number.isFinite(temp)) {
      heading.append(el('small','sm-temp',Math.round(temp)+' °C'));
    } else if (a) {
      heading.append(el('small','sm-dim',t(b)+' '+fmt(other,row[other])));
    } else if (field==='ram' && row.total && Number.isFinite(row.ram)) {
      heading.append(el('small','sm-dim',Math.round(100*row.ram/row.total)+'%'));
    }
    card.append(heading,value(key,row),graph(key,row,true));
    return card;
  }
  /** @param {string} key @param {SystemReading} row @param {Element|null} [owner] */
  function focus(key,row,owner=null) {
    const compact = Boolean(owner);
    const section = el('div','sm-focus');
    const box = el('div',compact?'sm-detail':'sm-detail sm-card');
    const heading=title(key);
    if (compact) box.append(heading,value(key,row));
    else {
      const [,,,,second,a='',b='']=metrics[key];
      if (second) {
        heading.style.setProperty('--ink',metrics[key][2]);
        heading.append(el('small','',t(a)),el('small','',t(b)));
      }
      box.append(heading);
    }
    box.append(graph(key,row,false,owner),stats(key,row));
    section.append(box);
    if (compact) {
      const rank = compactRanking(key,row);
      if (rank.childElementCount) section.append(rank);
    }
    return section;
  }
  function dashboardView() {
    if (!pane) return;
    const header = el('div','sm-toolbar');
    const body = el('div','sm-body');
    const name = el('div','sm-heading');
    const all = scope==='all' && (machines.some(m=>m.deviceId!==snapshot.local.deviceId) || devices().length>1 || Boolean(selected && selected!==snapshot.local.deviceId));
    if (!all && scope==='all' && selected===snapshot.local.deviceId) selected='';
    const id = scope!=='all'?scope:selected || (!all?snapshot.local.deviceId:'');
    const row = devices().find(p=>p.deviceId===id);
    if (all && selected) name.append(button('sm-option','‹ '+t('fleet'),()=>{
      selected=''; panel.reset(); paint(); refresh();
    }));
    name.append(icon('sysFleet'),el('b','',id?deviceName(id):t('fleet')));
    if (!id) name.append(el('small','sm-dim',devices().length+' / '+new Set([...machines,...devices()].map(m=>m.deviceId)).size+' '+t('reporting')));
    if (row) name.append(el('small','sm-dim',id===snapshot.local.deviceId?t('local'):new Date(row.at).toLocaleTimeString()));
    const machine=machines.find(m=>m.deviceId===id) || (id===snapshot.local.deviceId && machines.find(m=>m.isLocal));
    if (machine && !machine.stale) {
      const ai=el('div','sm-activity');
      const active=machine.liveSessions || [];
      if (active[0]?.project) ai.append(el('span','sm-process-text',active[0].project));
      if (Number.isFinite(machine.activeSessionCount)) ai.append(el('span','',t('sessions')+' '+machine.activeSessionCount));
      const tokPerSec=machine.liveTokPerSec;
      if (tokPerSec!=null && Number.isFinite(tokPerSec)) ai.append(el('b','',Math.round(tokPerSec)+' tok/s'));
      if (active.length) {
        const disclosure=el('details','sm-sessions');
        const summary=el('summary','');
        summary.append(ai);
        const panel=el('div','sm-session-list');
        for (const session of active) {
          const line=el('div','sm-session');
          line.append(el('b','sm-process-text',session.tool || 'AI'),el('span','sm-process-text',session.project || '—'),el('span','sm-dim sm-process-text',session.model));
          panel.append(line);
        }
        disclosure.append(summary,panel);
        disclosure.open=Boolean(pane.querySelector('.sm-sessions[open]'));
        name.append(disclosure);
      } else name.append(ai);
    }
    header.append(name);
    if (!id) header.append(fleetSort());
    if (row) {
      const range = el('div','sm-range');
      for (const m of [1,5,15]) range.append(button('sm-option '+(m===minutes?'on':''),m+' min',()=>{minutes=m;paint();}));
      header.append(range);
    }
    header.append(button('sm-option',paused?t('resume'):t('pause'),()=>{paused=!paused;paint();refresh();}));
    if (!id) body.append(fleet(false));
    else if (!row) body.append(el('p','sm-dim',t('unavailable')));
    else {
      const grid = el('div','sm-grid sm-side');
      for (const k of keys) grid.append(tile(k,row));
      body.append(grid);
      if (id!==snapshot.local.deviceId) body.append(focus(detail,row));
    }
    if (!id && snapshot.failed) header.insertBefore(el('small','sm-dim',t('syncError')),header.lastChild);
    if (pane.querySelector(':active:is(button,input,summary)')) return;
    const localPanel=row && id===snapshot.local.deviceId;
    const shape = JSON.stringify([id,detail,minutes,paused,all,compare,document.documentElement.lang,
      row?.deviceId, snapshot.failed]);
    if (localPanel) {
      const workbench=panel.view(row,minutes);
      if (pane.dataset.shape!==shape || !pane.contains(workbench)) body.append(workbench);
    }
    if (pane.dataset.shape !== shape || !pane.querySelector('.sm-body')) {
      pane.dataset.shape = shape;
      pane.replaceChildren(header,body);
    } else {
      const previous = pane.querySelector('.sm-body');
      if (!previous) { pane.replaceChildren(header,body); return; }
      const oldName = pane.querySelector('.sm-heading');
      if (oldName?.textContent!==name.textContent) oldName?.replaceWith(name);
      // Keep the toolbar and card buttons mounted across samples. Pointer and
      // keyboard activation must survive a new reading during a press.
      const oldCards = /** @type {NodeListOf<HTMLButtonElement>} */ (previous.querySelectorAll('button.sm-card'));
      const nextCards = /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll('button.sm-card'));
      // Fleet cards follow the live CPU ranking. A reorder rebuilds them and
      // keeps keyboard focus on the same device.
      const order = (/** @type {NodeListOf<HTMLButtonElement>} */ cards)=>[...cards].map(card=>card.dataset.key).join('\n');
      if (order(oldCards)!==order(nextCards)) {
        const focused = previous.contains(document.activeElement) ? /** @type {HTMLElement|null} */ (document.activeElement)?.dataset?.key : undefined;
        previous.replaceWith(body);
        if (focused) [...nextCards].find(card=>card.dataset.key===focused)?.focus();
        return;
      }
      nextCards.forEach((card,i)=>{
        const old = oldCards[i];
        old.onclick = card.onclick;
        old.className = card.className;
        const pressed = card.getAttribute('aria-pressed');
        if (pressed!==null) old.setAttribute('aria-pressed',pressed);
        old.disabled = card.disabled;
        old.replaceChildren(...card.childNodes);
      });
      const focusPanel=body.querySelector('.sm-focus');
      if (focusPanel) previous.querySelector('.sm-focus')?.replaceWith(focusPanel);
    }
  }
  // Home and the Notch page reuse their surface's own rows and meters; only
  // the readings change each second, so the markup is built once and updated.
  const usageKeys = ['sysCpu','sysRam','sysGpu'];
  const percentOf = (/** @type {string} */ key,/** @type {SystemReading} */ row) => key==='sysRam' ? row.ram/row.total*100 : row[metrics[key][1]];
  const clampPercent = (/** @type {number} */ n) => Number.isFinite(n) ? Math.min(100,Math.max(0,n)) : 0;
  /** @param {Node} node @param {string} text */
  function setText(node,text) {
    if (node.textContent!==text) node.textContent=text;
  }
  /** @param {ParentNode} node @param {string} selector */
  const child = (node,selector) => /** @type {HTMLElement} */ (node.querySelector(selector));
  // A last-minute trace on a fixed 0–100% scale; a sampling pause leaves a gap.
  /** @param {string} cls */
  function spark(cls) {
    const node = svg('svg',{class:cls,viewBox:'0 0 60 100',preserveAspectRatio:'none','aria-hidden':true});
    node.append(svg('path',{class:'sm-spark-area'}),svg('path',{class:'sm-spark-line'}));
    return node;
  }
  /** @param {Element} node @param {string} key @param {SystemReading} row */
  function paintSpark(node,key,row) {
    let line = '', area = '';
    /** @type {[number,number][]} */
    let run = [];
    const flush = () => {
      if (run.length>1) {
        line += run.map(([x,y],i)=>(i?'L':'M')+x+' '+y).join('');
        area += 'M'+run[0][0]+' 100'+run.map(([x,y])=>'L'+x+' '+y).join('')+'L'+run[run.length-1][0]+' 100Z';
      }
      run = [];
    };
    /** @type {SystemReading|undefined} */
    let last;
    for (const point of history(row.deviceId)) {
      const age = (row.at-point.at)/1000;
      const percent = percentOf(key,point);
      if (age>61) continue;
      if (!Number.isFinite(percent)) { flush(); continue; }
      if (last && point.at-last.at>3000) flush();
      const x = +(60-Math.max(0,age)).toFixed(2), y = +(100-clampPercent(percent)).toFixed(1);
      run.push([x,y]);
      last = point;
    }
    flush();
    const [areaNode,lineNode] = node.children;
    if (lineNode.getAttribute('d')!==line) { lineNode.setAttribute('d',line); areaNode.setAttribute('d',area); }
  }
  const usageValue = (/** @type {string} */ key,/** @type {SystemReading} */ row) => fmt(key==='sysRam' ? 'cpu' : metrics[key][1],percentOf(key,row));
  const memoryDetail = (/** @type {SystemReading} */ row) => Number.isFinite(row.ram) && row.total ? (row.ram/2**30).toFixed(1)+' / '+Math.round(row.total/2**30)+' GiB' : '';
  // Each rate row names both directions with the same words on every surface.
  /** @type {[string,[string,string][]][]} */
  const rateRows = [['sysNet',[['rx','down'],['tx','up']]],['sysDisk',[['read','read'],['write','write']]]];
  /** @param {string} cls @param {string} labelCls @param {string} valueCls */
  function rates(cls,labelCls,valueCls) {
    return rateRows.map(([key,pairs])=>{
      const line = el('div',cls);
      line.dataset.key = key;
      line.append(el('span',labelCls,label(key)));
      for (const [field,name] of pairs) {
        const pair = el('span','sm-rate');
        const value = el('span',valueCls);
        value.dataset.field = field;
        pair.append(el('span','sm-rate-name',t(name)),value);
        line.append(pair);
      }
      return line;
    });
  }
  /** @param {ParentNode} node @param {SystemReading} row */
  function paintRates(node,row) {
    for (const value of /** @type {NodeListOf<HTMLElement>} */ (node.querySelectorAll('[data-field]'))) {
      const field = /** @type {string} */ (value.dataset.field);
      setText(value,fmt(field,row[field]));
    }
  }
  /** @param {HTMLElement} node */
  function homeParts(node) {
    const stats = el('div','sm-home-stats');
    for (const key of usageKeys) {
      const stat = el('div','sm-home-stat');
      stat.dataset.key = key;
      stat.append(el('span','home-list-sub',label(key)),el('span','sm-home-value'),spark('sm-spark'));
      stats.append(stat);
    }
    node.replaceChildren(stats,...rates('sm-home-rate','home-list-sub','home-list-value'));
  }
  /** @param {HTMLElement} node @param {SystemReading} row */
  function paintHome(node,row) {
    // Labels are built once per language; the page can set it after a meter connects.
    if (!node.querySelector('.sm-home-stats') || node.dataset.lang!==document.documentElement.lang) {
      homeParts(node);
      node.dataset.lang=document.documentElement.lang;
    }
    for (const stat of /** @type {NodeListOf<HTMLElement>} */ (node.querySelectorAll('.sm-home-stat'))) {
      const key = /** @type {string} */ (stat.dataset.key);
      setText(child(stat,'.sm-home-value'),usageValue(key,row));
      pressure(stat,key,row);
      paintSpark(child(stat,'.sm-spark'),key,row);
    }
    paintRates(node,row);
  }
  // The Notch page follows the Limits page: three ruled columns, then a footer line.
  /** @param {HTMLElement} node */
  function pageParts(node) {
    const columns = el('div','notch-system-columns');
    for (const key of usageKeys) {
      const column = el('section','notch-system-column');
      column.dataset.key = key;
      column.setAttribute('aria-label',label(key));
      const head = el('div','notch-limit-head');
      head.append(mark(key),el('span','notch-limit-name',label(key)));
      const figure = el('div','notch-system-figure');
      const value = el('span','notch-limit-value notch-system-value');
      value.append(el('span','notch-system-number'),el('span','notch-limit-percent','%'));
      figure.append(value,el('span','notch-limit-reset notch-system-detail'));
      column.append(head,figure,spark('sm-spark notch-system-spark'));
      columns.append(column);
    }
    const foot = el('div','notch-fuel notch-system-foot');
    foot.append(...rates('notch-system-rate','notch-system-rate-label','notch-fuel-value'));
    node.replaceChildren(columns,foot);
  }
  /** @param {HTMLElement} node @param {SystemReading} row */
  function paintPage(node,row) {
    if (!node.querySelector('.notch-system-columns') || node.dataset.lang!==document.documentElement.lang) {
      pageParts(node);
      node.dataset.lang=document.documentElement.lang;
    }
    for (const column of /** @type {NodeListOf<HTMLElement>} */ (node.querySelectorAll('.notch-system-column'))) {
      const key = /** @type {string} */ (column.dataset.key), percent = percentOf(key,row);
      setText(child(column,'.notch-system-number'),Number.isFinite(percent) ? String(Math.round(percent)) : '—');
      setText(child(column,'.notch-system-detail'),key==='sysRam' ? memoryDetail(row) : '');
      pressure(column,key,row);
      paintSpark(child(column,'.notch-system-spark'),key,row);
    }
    paintRates(node,row);
  }
  /** @param {HTMLElement} node */
  function paintMeter(node) {
    const key = /** @type {string} */ (node.dataset.key), mode = node.getAttribute('mode');
    const row = snapshot.local;
    if (mode==='home') return paintHome(node,row);
    if (mode==='page') return paintPage(node,row);
    pressure(node,key,row);
    if (mode==='summary') {
      setText(node,usageValue(key,row));
      return;
    }
    if (mode==='bubble') {
      if (key==='sysFleet') node.replaceChildren(title(key),fleet(true));
      else node.replaceChildren(focus(key,row,node));
      return;
    }
    const value = /** @type {ChildNode} */ (node.lastChild);
    if (key==='sysFleet') {
      const count = String(devices().length);
      setText(value,count);
      node.ariaLabel = label(key)+' · '+count;
      return;
    }
    const [,field,,,,a] = metrics[key];
    const n = row[field];
    const fraction = field==='ram'?n/row.total*100:a?n/Math.max(1,...history(row.deviceId).map(p=>p[field]))*100:n;
    node.ariaLabel = label(key)+(a?' · '+t(a):'');
    const arc = /** @type {SVGElement|null} */ (node.querySelector('.edge-dock-ring-fill'));
    if (arc) {
      const percent = Math.min(100,Math.max(0,fraction||0));
      node.dataset.ringRemaining = String(percent);
      arc.style.transition = moving() ? '' : 'none';
      arc.setAttribute('stroke-dashoffset',String(Number(arc.getAttribute('stroke-dasharray'))*(1-percent/100)));
    }
    setText(value,fmt(field,n,true));
  }
  // Unselected Notch pages stay laid out at zero opacity.
  const shown = (/** @type {HTMLElement} */ node) => node.checkVisibility() && !node.closest('.shell.settings-open, .notch-page:not(.is-selected)');
  function paint() {
    if (!snapshot) return;
    if (enabled) dashboardView();
    for (const node of meters) if (shown(node)) paintMeter(node);
  }
  async function refresh() {
    clearTimeout(timer);
    timer = undefined;
    if (busy || document.hidden || surfaceHidden) return;
    // A meter stays connected while its view is only CSS-hidden (Home behind
    // another view, an unselected Notch page) or covered by Settings. It
    // creates no demand then, but is re-checked each second.
    const visible = [...meters].filter(shown);
    if ((!enabled || paused) && !visible.length) {
      if (meters.size) timer=setTimeout(refresh,1000);
      return;
    }
    busy = true;
    try {
      const bubble = visible.find(n=>n.getAttribute('mode')==='bubble');
      const metric = bubble?.dataset.key;
      const local = (!selected || selected===snapshot?.local.deviceId) && (scope==='all'||scope===snapshot?.local.deviceId);
      const field = enabled ? 'cpu' : metric && metrics[metric]?.[1];
      const fleetView = enabled && scope==='all' && !selected &&
        (machines.some(m=>m.deviceId!==snapshot?.local.deviceId) || snapshot?.remote.length);
      const rank = !fleetView && local && ['cpu','read','write','ram'].includes(String(field));
      /** @type {SystemSnapshot|null} */
      const next = await api.systemRead({rank,field,...(enabled && rank?panel.request():{}),fleet:enabled||visible.some(n=>n.dataset.key==='sysFleet'),since:snapshot?.local.at});
      if (next) {
        if (snapshot && next.generation!==snapshot.generation) {
          histories.clear();
          panel?.reset();
          selected='';
        }
        if (enabled && rank) panel.update(next);
        snapshot=next;
        prefs={share:next.share,connected:next.connected};
        for (const row of next.history) record(row);
        record(next.local);
        for (const row of next.remote) record(row);
        for (const [id,list] of histories) if (list[list.length-1].at<Date.now()-900000) histories.delete(id);
        if (!paused) paint();
      }
    } catch { if (enabled) pane?.replaceChildren(el('p','sm-dim',t('unavailable'))); }
    finally { busy=false; timer=setTimeout(refresh,1000); }
  }
  const controls = /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[data-monitor-pref]'));
  /** @param {Prefs} p */
  function syncControls(p) {
    for (const control of controls) {
      const key = /** @type {string} */ (control.dataset.monitorPref);
      control.checked = Boolean(p[key]);
      control.disabled = key==='share' && !p.connected;
    }
  }
  for (const control of controls) {
    control.addEventListener('change',async()=>{
      control.disabled = true;
      try {
        const saved = await api.systemRead({change:control.dataset.monitorPref,value:control.checked});
        if (saved) return syncControls(saved);
      } catch { /* Restore the last persisted state below. */ }
      syncControls(prefs);
    });
  }
  /** @param {Prefs|null} p */
  function preferences(p) {
    prefs=p||{};
    syncControls(prefs);
    refresh();
  }
  class SystemMeter extends HTMLElement {
    connectedCallback() {
      if (this.closest('.edge-dock-card[aria-hidden="true"]')) {
        if (snapshot) paintMeter(this);
        return;
      }
      meters.add(this);
      if (snapshot) paintMeter(this);
      if (!busy && (!timer || this.getAttribute('mode')==='bubble')) queueMicrotask(refresh);
    }
    disconnectedCallback() {
      meters.delete(this);
    }
  }
  // A monochrome metric mark for rows and summaries that sit beside text.
  /** @param {string} key */
  function mark(key) {
    const node = el('span','sm-mark');
    node.append(icon(key,true));
    return node;
  }
  /** @type {Record<string,string>} */
  const summaryKeys = {cpu:'sysCpu',ram:'sysRam',gpu:'sysGpu'};
  host.SystemMonitor = {label,icon,
    /** @param {string} metric */
    mark(metric) { return mark(summaryKeys[metric] || metric); },
    /** @param {string} key @param {string} [id] */
    focus(key,id) {
      scope='all';
      if (keys.includes(key)) panel.select(key);
      selected=key==='sysFleet'?'':id || snapshot?.local.deviceId || '';
      paused=false;
      if (enabled) { paint(); refresh(); }
    },
    syncControls() {
      if (controls.length) api.systemRead({prefs:true}).then(p=>{ if (p) { prefs=p; syncControls(p); } }).catch(()=>{});
    },
    /** @param {boolean} hidden */
    visibility(hidden) { surfaceHidden=hidden; syncVisibility(); },
    /** @param {string} mode @param {string} [key] @param {(percent:number, color:string, mark:HTMLElement) => Node} [ringNode] */
    meter(mode,key='sysCpu',ringNode) {
      key = summaryKeys[key] || key;
      const node = document.createElement('system-meter');
      node.setAttribute('mode',mode);
      node.dataset.domIsland = mode+'-'+key;
      node.dataset.key=key;
      if (mode==='rail' && key==='sysFleet') {
        node.append(icon(key,true),el('span','edge-dock-stat-value','—'));
      } else if (mode==='rail') {
        const mark = el('span','edge-dock-mark sm-rail-mark');
        mark.append(icon(key,true));
        node.append(/** @type {NonNullable<typeof ringNode>} */ (ringNode)(0,metrics[key][2],mark),el('span','edge-dock-value','—'));
      }
      return node;
    },
    /** @param {boolean} on @param {string} id @param {Machine[]} list */
    dashboard(on,id,list) {
      if (!pane) return;
      pane.classList.toggle('hidden',!on);
      const changed = enabled!==on || scope!==id;
      if (scope!==id) { selected=''; panel.reset(); }
      scope=id; machines=list; enabled=on;
      if (!on) paused=false;
      if (!on) panel.reset();
      if (changed) { if (enabled) paint(); refresh(); }
    }
  };
  customElements.define('system-meter',SystemMeter);
  reducedMotion.addEventListener('change',()=>{ if (enabled || meters.size) paint(); });
  function syncVisibility() {
    if (surfaceHidden || document.hidden) {
      for (const arc of /** @type {NodeListOf<SVGElement>} */ (document.querySelectorAll('system-meter[mode=rail] .edge-dock-ring-fill'))) arc.style.transition='none';
      for (const stage of document.querySelectorAll('.sm-stage')) {
        for (const animation of stage.getAnimations({subtree:true})) animation.pause();
      }
    }
    refresh();
  }
  if (pane) {
    document.addEventListener('click',event=>{
      if (!/** @type {Element} */ (event.target).closest('.sm-sessions')) pane.querySelector('.sm-sessions[open]')?.removeAttribute('open');
    });
    pane.addEventListener('keydown',event=>{
      if (event.key==='Escape') pane.querySelector('.sm-sessions[open]')?.removeAttribute('open');
    });
  }
  document.addEventListener('visibilitychange',syncVisibility);
  api.onSystemPrefs(preferences);
  api.systemRead({prefs:true}).then(preferences).catch(()=>{});
})();
