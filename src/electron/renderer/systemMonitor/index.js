// @ts-check
'use strict';

(() => {
  /**
   * @typedef {import('./charts').SystemReading} SystemReading
   * @typedef {import('./charts').SystemSnapshot} SystemSnapshot
   * @typedef {import('./charts').SystemMetric} SystemMetric
   * @typedef {import('./charts').SystemField} SystemField
   * @typedef {import('./charts').SystemEl} SystemEl
   * @typedef {Parameters<typeof import('../liveRateCard').describe>[0]} LiveRateOptions
   * @typedef {NonNullable<LiveRateOptions['sample']>} LiveRateSample
   * @typedef {{generation:number, share?:boolean, shareTarget?:string|null, hasSavedApproval?:boolean}} Prefs
   * A device from the Dashboard's device list, with its live AI activity.
   * @typedef {{deviceId:string, name?:string, deviceKind?:string, platformLabel?:string, isLocal?:boolean,
   *   stale?:boolean, activeSessionCount?:number, liveTokPerSec?:number}} Machine
   */
  /** @type {any} */
  const host = window;
  /** @type {{
   *   systemRead(request:{prefs:true}): Promise<Prefs|null>,
   *   systemRead(request:{deviceInfo:true}): Promise<import('./charts').DeviceInfo|null>,
   *   systemRead(request:{storageOnly:true}): Promise<ReturnType<typeof import('../../../shared/system/storage').poll>|null>,
   *   systemRead(request:{rank:boolean,field?:string,needIo:boolean,needStorage:boolean,fleet:boolean,fleetActivity?:boolean,since?:number,revision?:number,icons?:number[]}): Promise<SystemSnapshot|null>,
   *   systemSetShare(value:boolean, expectedTarget:string|null): Promise<Prefs|null>,
   *   onSystemPrefs(listener:(prefs:Prefs|null) => void): void
   * }} */
  const api = host.tokenMonitorEdgeDock || host.tokenMonitor;
  const pane = document.getElementById('systemPane');
  /** @type {LiveRateOptions['t']} */
  const translate = (key, values) => host.TokenMonitorI18n.translate(document.documentElement.lang,key,values);
  /** @param {string} key */
  const t = key => translate('system.'+key);
  /** @type {typeof import('../liveRateCard')} */
  const rateCard = host.TokenMonitorLiveRateCard;
  // Phosphor Bold paths use a 256-unit viewBox. See icons/THIRD_PARTY_NOTICES.md.
  // The Dock ring also parses its hex color to build a translucent track.
  /** @param {string} light @param {string} dark */
  const ink = (light,dark) => pane ? 'light-dark('+light+', '+dark+')' : dark;
  /** @type {Record<string,SystemMetric>} */
  const metrics = {
    sysCpu:['CPU','cpu',ink('#147960','#71dfbd'),'M156 88h-56a12 12 0 0 0-12 12v56a12 12 0 0 0 12 12h56a12 12 0 0 0 12-12v-56a12 12 0 0 0-12-12m-12 56h-32v-32h32Zm88-4h-12v-24h12a12 12 0 0 0 0-24h-12V56a20 20 0 0 0-20-20h-36V24a12 12 0 0 0-24 0v12h-24V24a12 12 0 0 0-24 0v12H56a20 20 0 0 0-20 20v36H24a12 12 0 0 0 0 24h12v24H24a12 12 0 0 0 0 24h12v36a20 20 0 0 0 20 20h36v12a12 12 0 0 0 24 0v-12h24v12a12 12 0 0 0 24 0v-12h36a20 20 0 0 0 20-20v-36h12a12 12 0 0 0 0-24m-36 56H60V60h136Z'],
    sysRam:['memory','ram',ink('#7550b3','#b69afa'),'M232 52H24A20 20 0 0 0 4 72v128a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0v-12h24v12a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0v-12h20v12a12 12 0 0 0 24 0V72a20 20 0 0 0-20-20M28 76h200v88H28Zm92 64v-40a12 12 0 0 0-12-12H56a12 12 0 0 0-12 12v40a12 12 0 0 0 12 12h52a12 12 0 0 0 12-12m-24-12H68v-16h28Zm52 24h52a12 12 0 0 0 12-12v-40a12 12 0 0 0-12-12h-52a12 12 0 0 0-12 12v40a12 12 0 0 0 12 12m12-40h28v16h-28Z'],
    sysGpu:['GPU','gpu',ink('#2767ab','#7fbaff'),'M232 44H16A12 12 0 0 0 4 56v152a12 12 0 0 0 24 0v-12h16v12a12 12 0 0 0 24 0v-12h16v12a12 12 0 0 0 24 0v-12h16v12a12 12 0 0 0 24 0v-12h84a20 20 0 0 0 20-20V64a20 20 0 0 0-20-20m-4 128H28V68h200Zm-52-12a40 40 0 1 0-40-40a40 40 0 0 0 40 40m0-56a16 16 0 1 1-16 16a16 16 0 0 1 16-16m-96 56a40 40 0 1 0-40-40a40 40 0 0 0 40 40m0-56a16 16 0 1 1-16 16a16 16 0 0 1 16-16'],
    sysNet:['network','rx',ink('#006e87','#5cd4eb'),'M120.49 167.51a12 12 0 0 1 0 17l-32 32a12 12 0 0 1-17 0l-32-32a12 12 0 1 1 17-17L68 179V48a12 12 0 0 1 24 0v131l11.51-11.52a12 12 0 0 1 16.98.03m96-96l-32-32a12 12 0 0 0-17 0l-32 32a12 12 0 0 0 17 17L164 77v131a12 12 0 0 0 24 0V77l11.51 11.52a12 12 0 0 0 17-17Z','tx','down','up'],
    sysDisk:['diskIO','read',ink('#a04b0e','#ffb072'),'M224 60H32a20 20 0 0 0-20 20v96a20 20 0 0 0 20 20h192a20 20 0 0 0 20-20V80a20 20 0 0 0-20-20m-4 112H36V84h184Zm-56-44a16 16 0 1 1 16 16a16 16 0 0 1-16-16','write','read','write'],
  };
  const storageIcon = [ink('#95620c','#ebbf72'),'M208 36H48a20 20 0 0 0-20 20v144a20 20 0 0 0 20 20h160a20 20 0 0 0 20-20V56a20 20 0 0 0-20-20m-4 24v56H52V60ZM52 196v-56h152v56ZM160 88a16 16 0 1 1 16 16a16 16 0 0 1-16-16m32 80a16 16 0 1 1-16-16a16 16 0 0 1 16 16'];
  const fleetIcon = ['currentColor','M224 72h-12v-8a28 28 0 0 0-28-28H40a28 28 0 0 0-28 28v88a28 28 0 0 0 28 28h96v12a28 28 0 0 0 28 28h60a28 28 0 0 0 28-28v-92a28 28 0 0 0-28-28M40 156a4 4 0 0 1-4-4V64a4 4 0 0 1 4-4h144a4 4 0 0 1 4 4v8h-24a28 28 0 0 0-28 28v56Zm188 36a4 4 0 0 1-4 4h-60a4 4 0 0 1-4-4v-92a4 4 0 0 1 4-4h60a4 4 0 0 1 4 4Zm-104 16a12 12 0 0 1-12 12H88a12 12 0 0 1 0-24h24a12 12 0 0 1 12 12m88-84a12 12 0 0 1-12 12h-12a12 12 0 0 1 0-24h12a12 12 0 0 1 12 12']
  const keys = Object.keys(metrics);
  const label = (/** @type {string} */ key) => ['sysCpu','sysGpu'].includes(key) ? metrics[key][0] : t(key==='sysFleet'?'fleet':key==='sysStorage'?'storage':metrics[key][0]);
  /** @type {Map<string,SystemReading[]>} */
  const histories = new Map();
  /** @type {Set<HTMLElement>} */
  const meters = new Set();
  /** @type {SystemSnapshot|undefined} */
  let snapshot;
  // A storage-only Dock can receive newer capacity without a live snapshot.
  /** @type {SystemReading['storage']} */
  let meterStorage;
  let generation = 0;
  let active = false, session = 0;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  let waitingForStorage = false;
  let surfaceHidden = false, busy = false, enabled = false, paused = false;
  /** @type {Machine[]} */
  let machines = [];
  /** @type {Record<string,LiveRateSample|null>} */
  let rateSamples = {};
  let compactUnits = 'western';
  let scope = 'all', selected = '', detail = 'sysCpu', minutes = 1;
  /** @type {SystemEl} */
  const el = (tag,cls,text) => {
    const node = document.createElement(tag);
    node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  };
  /** @param {string} cls @param {string} text @param {() => void} click @param {string} [focusKey] */
  function button(cls,text,click,focusKey) {
    const node = el('button',cls,text);
    node.type = 'button';
    node.onclick = click;
    if (focusKey) node.dataset.focus=focusKey;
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
    const [color,d] = key==='sysFleet'?fleetIcon:key==='sysStorage'?storageIcon:[metrics[key][2],metrics[key][3]];
    const node = svg('svg',{viewBox:'0 0 256 256',width:18,height:18,'aria-hidden':true});
    node.append(svg('path',{d,fill:monochrome?'currentColor':color}));
    return node;
  }
  /** @param {string} key @param {number|null|undefined} n */
  function fmt(key,n,short=false) {
    if (n==null || !Number.isFinite(n)) return '—';
    if (key==='cpu'||key==='gpu') return Math.round(n)+'%';
    if (key==='storage') return Number((n/1e9).toFixed(1))+' GB';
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
    // A remote 15-minute slide starts at the previous reading and needs
    // one point before its left edge to draw the crossing segment.
    const local = row.deviceId===snapshot?.localDeviceId;
    const end = local ? row : list.at(-2) ?? row;
    while (list.length>900 || (list[local?0:1]?.at ?? Infinity)<end.at-900000) list.shift();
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
  /** @param {string} key @param {SystemReading} row @param {HTMLElement} [line] */
  function value(key,row,line=el('div','sm-value')) {
    const [,field,color,,second='',a='',b=''] = metrics[key];
    if (!line.firstChild) {
      if (second) line.append(el('small','',t(a)));
      line.append(el('strong',''));
      if (second) line.append(el('small','',t(b)),el('span',''));
      else if (field==='ram') line.append(el('small',''));
      line.style.setProperty('--ink',color);
    }
    setText(child(line,'strong'),fmt(field,row[field]));
    if (second) setText(child(line,'span'),fmt(second,row[second]));
    else if (field==='ram') setText(child(line,'small'),'/ '+fmt(field,row.total));
    return line;
  }
  /** @param {string} key @param {SystemReading} row */
  function stats(key,row) {
    const [,field,,,second='',a='',b=''] = metrics[key];
    const bar = el('div','sm-stats');
    const data = history(row.deviceId).filter(x=>row.at-x.at<=minutes*60000);
    /** @param {string} name @param {SystemField} k */
    function stat(name,k,peak=false) {
      const nums = data.map(p=>p[k]).filter(/** @returns {n is number} */ n=>Number.isFinite(n));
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
    if (row.deviceId!==snapshot?.localDeviceId && row.storage) {
      const item=el('div','sm-storage',t('storage'));
      const used=el('b','',fmt('cpu',storagePercent(row.storage))+' ');
      used.append(storageFree(row.storage.free));
      item.append(used);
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
  /** @type {string[]} */
  let fleetOrder = [];
  /** @type {SystemField|'storage'|'ai'|'default'} */
  let compare = 'default';
  const panel = pane && host.createProcessPanel({
    el, button, svg, t, fmt, processName, chartTip, icon, label, metrics,
    selectMetric:(/** @type {string} */ key)=>{ detail=key; },
    readDevice:()=>api.systemRead({deviceInfo:true}),
    focus:(/** @type {SystemReading} */ row)=>focus(detail,row)
  });
  const percentOf = (/** @type {string} */ key,/** @type {SystemReading} */ row) => key==='sysRam' ? row.ram/row.total*100 : row[metrics[key][1]];
  const clampPercent = (/** @type {number|null|undefined} */ n) => n!=null && Number.isFinite(n) ? Math.min(100,Math.max(0,n)) : 0;
  /** @param {string} key @param {number|null} percent */
  function usageBar(key,percent) {
    const rail=el('div','sm-track');
    const bar=el('div','');
    bar.style.width=clampPercent(percent)+'%';
    bar.style.background=key==='sysStorage'?'var(--sm-storage)':metrics[key][2];
    rail.append(bar);
    return rail;
  }
  const rankingFields = ['cpu','ram','read'];
  /** @param {string} key */
  function compactRanking(key) {
    const field=metrics[key][1];
    if (!snapshot || !rankingFields.includes(field)) return;
    const box=el('div','sm-rank');
    const entries=snapshot.top[field] || [];
    // Windows ranks processes by all I/O, including cached reads.
    if (/^Win/.test(navigator.platform) && field==='read') {
      const note=el('small','sm-dim',t('ioRead'));
      note.setAttribute('aria-description',t('ioNote'));
      box.append(note);
    }
    if (!entries.length) box.append(el('span','sm-dim',t('waiting')));
    for (const task of entries) {
      const line=el('div','sm-task');
      line.append(processName(task),usageBar(key,task.value/entries[0].value*100),el('span','',fmt(field,task.value)));
      box.append(line);
    }
    return box;
  }
  /** @param {string} id */
  function deviceName(id) {
    return machines.find(m=>m.deviceId===id)?.name || id;
  }
  function devices() {
    if (!snapshot) return [];
    return snapshot.local ? [snapshot.local,...snapshot.remote] : snapshot.remote;
  }
  /** @param {Iterable<string>} reportingIds @param {boolean} includeMachines */
  function fleetIds(reportingIds,includeMachines) {
    const known = new Set(snapshot ? [snapshot.localDeviceId,...reportingIds] : reportingIds);
    if (includeMachines) for (const machine of machines) known.add(machine.deviceId);
    return known;
  }
  /** @param {HTMLElement} activity @param {ReturnType<typeof rateCard.describe>} details */
  function sessionDisclosure(activity,details) {
    const disclosure=el('div','sm-sessions');
    const trigger=el('button','sm-session-trigger');
    trigger.type='button';
    trigger.dataset.focus='sessions';
    const panel=el('div','settings-help-popover sm-session-list');
    panel.setAttribute('popover','auto');
    panel.setAttribute('role','dialog');
    panel.setAttribute('aria-label',translate('dashboard.hero.liveRate'));
    panel.tabIndex=-1;
    panel.autofocus=true;
    trigger.popoverTargetElement=panel;
    trigger.setAttribute('aria-haspopup','dialog');
    const chevron=el('span','dash-device-trigger-chevron');
    chevron.setAttribute('aria-hidden','true');
    trigger.append(activity,chevron);
    const models=el('div','live-rate-models');
    for (const entry of details.entries) {
      if (Array.isArray(entry)) models.append(rateCard.modelRow(document,entry[0],entry[1]));
    }
    panel.append(models.childElementCount ? models : el('span','sm-dim',t(details.live?'unavailable':'waiting')));
    disclosure.append(trigger,panel);
    return disclosure;
  }
  /** @param {number} count */
  function sessionCount(count) {
    const sessions=el('span','sm-activity-reading sm-activity-count',count);
    const name=t('sessions')+' '+count;
    sessions.setAttribute('role','img');
    sessions.setAttribute('aria-label',name);
    return sessions;
  }
  /** @param {number|string} value */
  function tokenRate(value, idle=false) {
    const rate=el('span','sm-activity-reading sm-activity-rate'+(idle?' sm-activity-idle':''));
    rate.append(el('span','',value),el('small','',translate('edgeDock.rate.speedUnit')));
    return rate;
  }
  const usageKeys = ['sysCpu','sysRam','sysGpu'];
  const transferKeys = ['sysNet','sysDisk'];
  const fleetUsage = [...usageKeys,'sysStorage'];
  const fleetKeys = [...fleetUsage,...transferKeys];
  /** @param {number} free */
  function storageFree(free) {
    return el('small','sm-dim',translate('system.storageFree',{size:fmt('storage',free)}));
  }
  /** @param {SystemReading['storage']} storage */
  function storagePercent(storage) {
    return storage ? (storage.total-storage.free)*100/storage.total : null;
  }
  /** @param {string} key @param {SystemReading} row */
  function fleetPercent(key,row) {
    return key==='sysStorage' ? storagePercent(row.storage) : percentOf(key,row) ?? null;
  }
  /** @param {string} key @param {SystemReading} row */
  function usageReading(key,row,shareRamUnit=false) {
    const percent=fleetPercent(key,row);
    let detail=null;
    if (key==='sysRam') {
      const used=fmt('ram',row.ram), total=fmt('ram',row.total);
      const [amount,unit]=used.split(' ');
      const usedLabel=shareRamUnit && unit && total.endsWith(' '+unit) ? amount : used;
      detail=el('small','sm-dim',usedLabel+' / '+total);
    } else if (key==='sysStorage' && row.storage) detail=storageFree(row.storage.free);
    return {percent,detail};
  }
  /** @param {number} at */
  function updatedAgo(at) {
    const age=Math.max(0,Math.floor((Date.now()-at)/1000));
    return age ? translate('system.updatedAgo',{n:age}) : translate('settings.age.justNow');
  }
  /** @param {number} at */
  function staleReading(at) {
    const time = new Date(at).toLocaleString(document.documentElement.lang,{dateStyle:'short',timeStyle:'medium'});
    return translate('system.staleReading',{time});
  }
  function fleetSort() {
    const sort=el('div','sm-range sm-fleet-sort');
    sort.setAttribute('role','group');
    sort.setAttribute('aria-label',translate('leaderboard.sort'));
    for (const key of ['default',...fleetKeys,'ai']) {
      const field=key==='default' || key==='ai' ? key : key==='sysStorage' ? 'storage' : metrics[key][1];
      const active=field===compare;
      const caption=key==='default'?t('defaultOrder'):key==='ai'?'tok/s':label(key);
      const tab=button('sm-option'+(active?' on':''),caption+(active && field!=='default'?' ↓':''),()=>{
        compare=field;
        paint();
      },'compare:'+field);
      tab.setAttribute('aria-pressed',String(active));
      tab.disabled=paused;
      sort.append(tab);
    }
    return sort;
  }
  /** @param {SystemReading} row */
  function deviceReadings(row) {
    const grid=el('div','sm-peer-metrics');
    for (const key of fleetUsage) {
      const item=el('div','sm-peer-metric');
      const {percent,detail}=usageReading(key,row);
      const line=el('div','sm-peer-number');
      line.append(el('strong','',fmt('cpu',percent)));
      if (detail) line.append(detail);
      item.append(title(key),line,usageBar(key,percent));
      grid.append(item);
    }
    const transfers=el('div','sm-transfers');
    const samples=recent(row);
    for (const key of transferKeys) {
      const [,first,color,,second]=metrics[key];
      if (!second) continue;
      const group=el('div','sm-transfer-group');
      group.style.setProperty('--ink',color);
      const plot=el('div','sm-transfer-plot');
      const peak=samples.reduce((max,p)=>Math.max(max,p[first]??0,p[second]??0),1);
      for (const field of [first,second]) {
        const item=el('div','sm-transfer');
        item.dataset.field=field;
        const [amount,unit]=fmt(field,row[field]).split(' ');
        const rate=el('div','sm-transfer-rate');
        rate.append(el('b','',amount));
        if (unit) rate.append(el('small','',unit));
        item.append(el('div','sm-title',t('transfer.'+field)),rate);
        group.append(item);
        const trace=spark('sm-spark');
        paintSpark(trace,samples,p=>p[field]==null?null:p[field]*100/peak);
        plot.append(trace);
      }
      group.append(plot);
      transfers.append(group);
    }
    return [grid,transfers];
  }
  /** @param {string} id @param {SystemReading|undefined} row @param {Machine|undefined} machine @param {string} status */
  function peerCard(id,row,machine,status) {
    const card=button('sm-card sm-peer','',()=>{selected=id;paint();refresh();},'device:'+id);
    card.dataset.key=id;
    card.disabled=!row;
    const head=el('div','sm-peer-head');
    const mark=el('span','device-kind-icon device-kind-'+(machine?.deviceKind || 'desktop'));
    mark.setAttribute('aria-hidden','true');
    const identity=el('span','sm-peer-identity');
    identity.append(el('b','',deviceName(id)));
    if (machine?.platformLabel || status) {
      const meta=el('span','sm-dim sm-peer-meta');
      if (machine?.platformLabel) meta.append(el('span','sm-platform',machine.platformLabel));
      if (status) {
        if (machine?.platformLabel) meta.append(el('span','','·'));
        meta.append(el('span','sm-peer-status',status));
      }
      identity.append(meta);
    }
    head.append(mark,identity);
    const sessions=machine?.activeSessionCount, tokPerSec=machine?.liveTokPerSec;
    if (sessions && sessions>0) head.append(sessionCount(sessions));
    if (tokPerSec!=null && Number.isFinite(tokPerSec)) {
      const speed=Math.round(tokPerSec);
      head.append(tokenRate(speed,!speed));
    }
    card.append(head);
    if (row) card.append(...deviceReadings(row));
    return card;
  }
  /** @param {'dashboard'|'detailed'|'compact'} layout */
  function fleet(layout) {
    const dashboard=layout==='dashboard';
    const box = el('div','sm-fleet');
    const readings = new Map(devices().map(row=>[row.deviceId,row]));
    const known = fleetIds(readings.keys(),dashboard);
    /** @type {Iterable<string>} */
    let ids=known;
    if (dashboard) {
      // Keep the local-first order independent of the live ranking and Hub reply order.
      fleetOrder = [...fleetOrder.filter(id=>known.delete(id)),...known];
      ids=fleetOrder;
      const field=compare;
      if (field!=='default') {
        const score=(/** @type {string} */ id)=>{
          if (field==='ai') return machines.find(m=>m.deviceId===id)?.liveTokPerSec ?? -1;
          const r=readings.get(id);
          if (!r) return -2;
          if (field==='storage') return storagePercent(r.storage) ?? -1;
          if (field==='rx' || field==='read') {
            const other=field==='rx'?r.tx:r.write;
            return r[field]==null && other==null ? -1 : (r[field]??0)+(other??0);
          }
          return field==='ram'?r.ram/r.total:r[field] ?? -1;
        };
        ids=fleetOrder.toSorted((a,b)=>score(b)-score(a));
      }
    }
    for (const id of ids) {
      const row = readings.get(id);
      const local=id===snapshot?.localDeviceId;
      if (!dashboard) {
        box.append(dockPeer(id,row,local,layout));
        continue;
      }
      const machine = machines.find(m=>m.deviceId===id);
      const lastReading = !local && !row ? history(id).at(-1) : undefined;
      const status = row ? (local ? t('local') : '') : lastReading ? staleReading(lastReading.at) : t('unavailable');
      box.append(peerCard(id,row,machine,status));
    }
    return box;
  }
  /** @param {SystemReading} row */
  function fleetStrip(row) {
    const strip=el('div','sm-fleet-strip');
    for (const key of fleetKeys) {
      const usage=fleetUsage.includes(key);
      const field=usage ? 'cpu' : metrics[key][1];
      const caption=key==='sysStorage' ? t('used') : metrics[key]?.[5] ? t(metrics[key][5]) : '';
      const value=usage ? fleetPercent(key,row) : row[field];
      const item=el('div','sm-fleet-reading');
      item.setAttribute('role','img');
      item.setAttribute('aria-label',[label(key),caption,fmt(field,value)].filter(Boolean).join(' · '));
      item.append(icon(key),el('span','',fmt(field,value,true)));
      strip.append(item);
    }
    return strip;
  }
  /** @param {string} id @param {SystemReading|undefined} row @param {boolean} local @param {'detailed'|'compact'} layout */
  function dockPeer(id,row,local,layout) {
    const card=el('div','sm-peer sm-dock-peer');
    const name=deviceName(id);
    card.setAttribute('role','group');
    card.setAttribute('aria-label',name);
    if (!local && row) card.setAttribute('aria-description',updatedAgo(row.at));
    const head=el('div','sm-between');
    head.append(el('b','',name));
    if (local) head.append(el('small','sm-local-tag',t('local')));
    const activeCount=snapshot?.activeSessionsByDevice?.[id];
    if (typeof activeCount==='number') head.append(sessionCount(activeCount));
    card.append(head);
    if (!row) {
      card.append(el('span','sm-dim',t('unavailable')));
      return card;
    }
    card.append(layout==='compact' ? fleetStrip(row) : fleetReadings(row));
    return card;
  }
  /** @param {SystemReading} row */
  function fleetReadings(row) {
    const grid=el('div','sm-dock-metrics');
    for (const key of ['sysCpu','sysGpu','sysRam','sysStorage']) {
      const item=el('div','sm-dock-metric');
      const {percent,detail}=usageReading(key,row,true);
      const heading=title(key);
      heading.append(el('strong','',fmt('cpu',percent)));
      item.append(heading,usageBar(key,percent));
      if (detail) item.append(detail);
      grid.append(item);
    }
    const transfers=el('div','sm-dock-transfers');
    for (const key of transferKeys) {
      const [,first,,,second]=metrics[key];
      if (!second) continue;
      const item=el('div','sm-dock-transfer');
      item.append(title(key));
      const [forward,reverse]=key==='sysNet' ? ['↓','↑'] : ['→','←'];
      for (const [field,arrow] of /** @type {const} */ ([[first,forward],[second,reverse]])) {
        const value=fmt(field,row[field]);
        const rate=el('span','sm-dock-rate',arrow+' '+value);
        rate.setAttribute('role','img');
        rate.setAttribute('aria-label',t('transfer.'+field)+' '+value);
        item.append(rate);
      }
      transfers.append(item);
    }
    grid.append(transfers);
    return grid;
  }
  /** @param {string} key @param {SystemReading} row @param {HTMLButtonElement} [existing] @param {number} [from] */
  function tile(key,row,existing,from) {
    const active = detail===key && (panel.whole() || row.deviceId!==snapshot?.localDeviceId);
    const card = existing || button('sm-card sm-tile','',()=>{
      panel.select(key);
      paint();refresh();
    },'tile:'+key);
    const [,field,color,,other='',a='',b=''] = metrics[key];
    if (!existing) {
      card.dataset.key=key;
      card.style.setProperty('--ink',color);
      const heading=title(key);
      heading.append(el('small',''));
      card.append(heading,value(key,row));
    } else value(key,row,child(card,'.sm-value'));
    card.classList.toggle('on',active);
    card.setAttribute('aria-pressed',String(active));
    const sensors=snapshot && row.deviceId===snapshot.localDeviceId && snapshot.sensors;
    const temp=sensors ? (field==='cpu'?sensors.cpuTemp:field==='gpu'?sensors.gpuTemp:null) : null;
    const note=child(card,'.sm-title small');
    note.className=Number.isFinite(temp)?'sm-temp':'sm-dim';
    let text='';
    if (temp!=null && Number.isFinite(temp)) text=Math.round(temp)+' °C';
    else if (a && other) text=t(b)+' '+fmt(other,row[other]);
    else if (field==='ram' && row.total && Number.isFinite(row.ram)) text=Math.round(100*row.ram/row.total)+'%';
    setText(note,text);
    const plot=graph(key,row,true,card,from);
    if (!existing) card.append(plot);
    return card;
  }
  /** @param {string} key @param {SystemReading} row @param {Element|null} [owner] @param {number} [from] */
  function focus(key,row,owner=null,from) {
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
    box.append(graph(key,row,false,owner,from),stats(key,row));
    section.append(box);
    if (compact) {
      const rank = compactRanking(key);
      if (rank) section.append(rank);
    }
    return section;
  }
  /** @param {HTMLElement} header */
  function appendPauseControl(header) {
    const togglePause=button('icon-button sm-pause'+(paused?' is-paused':''),'',()=>{
      paused=!paused;
      paint();
      if (!snapshot) pane?.replaceChildren(el('p','sm-dim',t('waiting')));
      refresh();
    },'pause');
    const pauseLabel=t(paused?'resume':'pause');
    togglePause.setAttribute('aria-label',pauseLabel);
    const pauseTip=el('div','tm-ui tm-ui-tooltip',pauseLabel);
    pauseTip.id='systemPauseTip';
    pauseTip.popover='hint';
    pauseTip.setAttribute('role','tooltip');
    togglePause.setAttribute('interestfor',pauseTip.id);
    header.append(togglePause,pauseTip);
  }
  function dashboardView() {
    if (!pane || !snapshot || pane.querySelector(':active:is(button,input)')) return;
    const header = el('div','sm-toolbar');
    const body = el('div','sm-body');
    const name = el('div','sm-heading');
    const localId = snapshot.localDeviceId;
    const all = scope==='all' && (machines.some(m=>m.deviceId!==localId) || snapshot.remote.length>0 || Boolean(selected && selected!==localId));
    if (!all && scope==='all' && selected===localId) selected='';
    const id = scope!=='all'?scope:selected || (!all?localId:'');
    const current = devices().find(p=>p.deviceId===id);
    const remote = Boolean(id && id!==localId);
    // Use the recorded timestamp to avoid Hub age jitter between polls.
    // When a peer stops reporting, its buffered readings are still available for inspection.
    const row = remote ? history(id).at(-1) : current;
    const machine=machines.find(m=>m.deviceId===id) || (id===localId ? machines.find(m=>m.isLocal) : undefined);
    if (all && selected) {
      name.classList.add('sm-device-heading');
      const back=button('sm-option sm-back','',()=>{
        selected=''; panel.reset(); paint(); refresh();
      },'fleet');
      const arrow=el('span','back-home-icon');
      arrow.setAttribute('aria-hidden','true');
      back.append(arrow,el('span','',t('fleet')));

      const identity=el('span','sm-device-identity');
      const mark=el('span','device-kind-icon device-kind-'+(machine?.deviceKind || 'desktop'));
      mark.setAttribute('aria-hidden','true');
      identity.append(mark,el('b','',deviceName(id)));
      name.append(back,identity);
    } else if (!id) {
      const count=fleetIds(devices().map(m=>m.deviceId),true).size;
      name.append(el('small','sm-dim',translate('dashboard.fleet.machineCount',{count})));
    }
    if (row && !remote) name.append(el('span','dash-session-badge',t('local')));
    if (machine && !machine.stale) {
      const ai=el('span','sm-activity');
      const count=machine.activeSessionCount || 0;
      if (count>0) ai.append(sessionCount(count));
      const sample=Object.hasOwn(rateSamples,machine.deviceId) ? rateSamples[machine.deviceId] : null;
      const details=rateCard.describe({t:translate,locale:document.documentElement.lang,compactUnits,
        sample:sample?.idle ? null : sample,mode:'speed'});
      if (details.live) ai.append(tokenRate(details.value));
      if (count>0 || details.live) name.append(sessionDisclosure(ai,details));
    }
    header.append(name);
    if (!id) header.append(fleetSort());
    if (row) {
      const range = el('div','sm-range');
      for (const m of [1,5,15]) range.append(button('sm-option '+(m===minutes?'on':''),m+' min',()=>{minutes=m;paint();},'range:'+m));
      header.append(range);
    }
    appendPauseControl(header);
    if (!id && snapshot.failed) header.insertBefore(el('small','sm-dim',t('syncError')),header.lastChild);
    const shape = JSON.stringify([id,detail,minutes,paused,all,compare,document.documentElement.lang,
      row?.deviceId, !id && snapshot.failed]);
    const previous = pane.dataset.shape===shape ? pane.querySelector('.sm-body') : null;
    const oldNotice = previous?.querySelector('.sm-stale-reading');
    if (remote && row && !current) {
      const content = previous || body;
      const notice = oldNotice || el('p','sm-stale-reading');
      setText(notice,staleReading(row.at));
      if (!oldNotice) content.insertBefore(notice,content.firstChild);
    } else {
      oldNotice?.remove();
    }
    const from = remote && previous ? Number(previous.getAttribute('data-reading')) : undefined;
    if (!id) body.append(fleet('dashboard'));
    else if (!row) body.append(el('p','sm-dim',t('unavailable')));
    else if (row.at!==from) {
      if (remote) (previous || body).setAttribute('data-reading',String(row.at));
      if (previous) {
        for (const card of /** @type {NodeListOf<HTMLButtonElement>} */ (previous.querySelectorAll('.sm-tile'))) {
          tile(/** @type {string} */ (card.dataset.key),row,card,from);
        }
      } else {
        const grid = el('div','sm-grid sm-side');
        for (const k of keys) grid.append(tile(k,row));
        body.append(grid);
      }
      if (remote) body.append(focus(detail,row,null,from));
      else {
        const workbench=panel.view(row,minutes);
        if (!previous || !pane.contains(workbench)) body.append(workbench);
      }
    }
    if (!previous) {
      pane.dataset.shape = shape;
      pane.replaceChildren(header,body);
    } else {
      const oldName = pane.querySelector('.sm-heading');
      const oldIcon = oldName?.querySelector('.device-kind-icon');
      const nextIcon = name.querySelector('.device-kind-icon');
      if (oldIcon && nextIcon && oldIcon.className !== nextIcon.className) oldIcon.className = nextIcon.className;
      if (oldName?.textContent!==name.textContent) {
        const openSessions = oldName?.querySelector('.sm-session-list:popover-open');
        const nextSessions = name.querySelector('.sm-session-list');
        if (openSessions && nextSessions) {
          // Keep the popover mounted so a new sample cannot dismiss it.
          const activity = name.querySelector('.sm-activity');
          if (activity) oldName?.querySelector('.sm-activity')?.replaceWith(activity);
          if (openSessions.textContent!==nextSessions.textContent) openSessions.replaceChildren(...nextSessions.childNodes);
        } else {
          oldName?.replaceWith(name);
        }
      }
      if (id) {
        const focusPanel=body.querySelector('.sm-focus');
        if (focusPanel) previous.querySelector('.sm-focus')?.replaceWith(focusPanel);
        return;
      }
      // Keep the toolbar and card buttons mounted across samples. Pointer and
      // keyboard activation must survive a new reading during a press.
      const oldCards = /** @type {NodeListOf<HTMLButtonElement>} */ (previous.querySelectorAll('button.sm-card'));
      const nextCards = /** @type {NodeListOf<HTMLButtonElement>} */ (body.querySelectorAll('button.sm-card'));
      // Live rankings and membership changes can move cards.
      const order = (/** @type {NodeListOf<HTMLButtonElement>} */ cards)=>[...cards].map(card=>card.dataset.key).join('\n');
      if (order(oldCards)!==order(nextCards)) {
        previous.replaceWith(body);
        return;
      }
      nextCards.forEach((card,i)=>{
        const old = oldCards[i];
        old.onclick = card.onclick;
        old.className = card.className;
        old.disabled = card.disabled;
        old.replaceChildren(...card.childNodes);
      });
    }
  }
  // Home reuses its own rows and meters; only
  // the readings change each second, so the markup is built once and updated.
  /** @param {Node} node @param {string} text */
  function setText(node,text) {
    if (node.textContent!==text) node.textContent=text;
  }
  /** @param {ParentNode} node @param {string} selector */
  const child = (node,selector) => /** @type {HTMLElement} */ (node.querySelector(selector));
  // Anchor the minute to the last recorded sample, not the time of the Hub poll.
  /** @param {SystemReading} row */
  function recent(row) {
    const list=history(row.deviceId);
    const start=(list.at(-1)?.at ?? row.at)-60000;
    return list.slice(list.findLastIndex(p=>p.at<start)+1);
  }
  /** @param {string} cls */
  function spark(cls) {
    const node = svg('svg',{class:cls,viewBox:'0 0 60 100',preserveAspectRatio:'none','aria-hidden':true});
    node.append(svg('path',{class:'sm-spark-area'}),svg('path',{class:'sm-spark-line'}));
    return node;
  }
  /** @param {Element} node @param {SystemReading[]} samples @param {(p:SystemReading)=>number|null} value */
  function paintSpark(node,samples,value) {
    const end=samples.at(-1);
    if (!end) return;
    const gap=end.deviceId===snapshot?.localDeviceId?3000:18500;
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
    for (const point of samples) {
      const age = (end.at-point.at)/1000;
      const percent = value(point);
      if (!Number.isFinite(percent)) { flush(); continue; }
      if (last && point.at-last.at>gap) flush();
      const x = +(60-Math.max(0,age)).toFixed(2), y = +(100-clampPercent(percent)).toFixed(1);
      run.push([x,y]);
      last = point;
    }
    flush();
    const [areaNode,lineNode] = node.children;
    if (lineNode.getAttribute('d')!==line) { lineNode.setAttribute('d',line); areaNode.setAttribute('d',area); }
  }
  const usageValue = (/** @type {string} */ key,/** @type {SystemReading} */ row) => fmt(key==='sysRam' ? 'cpu' : metrics[key][1],percentOf(key,row));
  /** @param {ParentNode} node @param {SystemReading} row */
  function paintRates(node,row) {
    for (const value of /** @type {NodeListOf<HTMLElement>} */ (node.querySelectorAll('[data-field]'))) {
      const field = /** @type {SystemField|'used'|'free'} */ (value.dataset.field);
      setText(value,field==='used' ? fmt('cpu',storagePercent(row.storage)) :
        field==='free' ? fmt('storage',row.storage?.free) : fmt(field,row[field]));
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
    node.replaceChildren(stats);
    /** @param {string} field @param {string} name */
    function pair(field,name) {
      const item = el('span','sm-rate');
      const value = el('span','home-list-value');
      value.dataset.field = field;
      item.append(el('span','sm-rate-name',t(name)),value);
      return item;
    }
    for (const key of [...transferKeys,'sysStorage']) {
      const line = el('div','sm-home-rate');
      line.dataset.key = key;
      line.append(el('span','home-list-sub',label(key)));
      if (key==='sysStorage') line.append(pair('used','used'),pair('free','free'));
      else {
        const [,field,,,other='',a='',b=''] = metrics[key];
        line.append(pair(field,a),pair(other,b));
      }
      node.append(line);
    }
  }
  /** @param {HTMLElement} node @param {SystemReading} row */
  function paintHome(node,row) {
    // Labels are built once per language; the page can set it after a meter connects.
    if (!node.querySelector('.sm-home-stats') || node.dataset.lang!==document.documentElement.lang) {
      homeParts(node);
      node.dataset.lang=document.documentElement.lang;
    }
    const samples=recent(row);
    for (const stat of /** @type {NodeListOf<HTMLElement>} */ (node.querySelectorAll('.sm-home-stat'))) {
      const key = /** @type {string} */ (stat.dataset.key);
      setText(child(stat,'.sm-home-value'),usageValue(key,row));
      paintSpark(child(stat,'.sm-spark'),samples,p=>percentOf(key,p));
    }
    paintRates(node,row);
  }
  /** @param {HTMLElement} node */
  function paintMeter(node) {
    const key = /** @type {string} */ (node.dataset.key), mode = node.getAttribute('mode');
    const row = snapshot?.local;
    const storage = meterStorage;
    if (mode==='home') {
      if (row) paintHome(node,row);
      else node.replaceChildren(el('span','sm-dim',t('unavailable')));
      return;
    }
    if (mode==='bubble') {
      if (key==='sysFleet') {
        if (!snapshot) return node.replaceChildren(el('span','sm-dim',t('unavailable')));
        const scroll = node.querySelector('.sm-fleet')?.scrollTop ?? 0;
        const list = fleet(node.dataset.fleetLayout==='compact' ? 'compact' : 'detailed');
        node.replaceChildren(list);
        list.scrollTop = scroll;
      }
      else if (key==='sysStorage') {
        const head=title(key);
        if (!storage) return node.replaceChildren(head,el('span','sm-dim',t('unavailable')));
        const percent=storagePercent(storage);
        head.append(el('b','',fmt('cpu',percent)));
        const sizes=el('div','sm-between sm-dim');
        sizes.append(el('span','',t('used')+' '+fmt('storage',storage.total-storage.free)+' / '+fmt('storage',storage.total)),
          el('span','',t('free')+' '+fmt('storage',storage.free)));
        node.replaceChildren(head,usageBar(key,percent),sizes);
      }
      else if (row) node.replaceChildren(focus(key,row,node));
      else node.replaceChildren(title(key),el('span','sm-dim',t('unavailable')));
      return;
    }
    const value = /** @type {ChildNode} */ (node.lastChild);
    if (key==='sysFleet') {
      const count = snapshot ? String(devices().length) : '—';
      setText(value,count);
      node.ariaLabel = label(key)+' · '+count;
      return;
    }
    if (key==='sysStorage') {
      const percent=storagePercent(storage);
      node.ariaLabel=label(key)+' · '+t('used');
      setText(value,fmt('cpu',percent));
      paintRing(node,percent);
      return;
    }
    const [,field,,,,a] = metrics[key];
    const n = row?.[field];
    const fraction = row && n!=null ? (field==='ram'?n/row.total*100:a?n/Math.max(1,...history(row.deviceId).map(p=>p[field] ?? 0))*100:n) : null;
    node.ariaLabel = label(key)+(a?' · '+t(a):'');
    setText(value,fmt(field,n,true));
    paintRing(node,fraction);
  }
  /** @param {HTMLElement} node @param {number|null} fraction */
  function paintRing(node,fraction) {
    const arc = /** @type {SVGElement|null} */ (node.querySelector('.edge-dock-ring-fill'));
    if (arc) {
      const percent = clampPercent(fraction);
      node.dataset.ringRemaining = String(percent);
      arc.style.transition = moving() ? '' : 'none';
      arc.setAttribute('stroke-dashoffset',String(Number(arc.getAttribute('stroke-dasharray'))*(1-percent/100)));
    }
  }
  const shown = (/** @type {HTMLElement} */ node) => node.checkVisibility() && !node.closest('.shell.settings-open');
  function paint() {
    if (!snapshot) return;
    if (enabled && pane) {
      // A refresh can replace the heading, reorder Fleet cards or rebuild the entire view.
      const focused = pane.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
      dashboardView();
      if (focused && !pane.contains(document.activeElement)) {
        const key = focused.dataset.focus;
        const next = pane.contains(focused) ? focused : key &&
          [...pane.querySelectorAll('[data-focus]')].find(node=>node.getAttribute('data-focus')===key);
        if (next) /** @type {HTMLElement} */ (next).focus({preventScroll:true});
      }
    }
    for (const node of meters) if (shown(node)) paintMeter(node);
  }
  function clearSnapshot() {
    snapshot = undefined;
    meterStorage = undefined;
    for (const node of meters) paintMeter(node);
  }
  // Invalidate already painted readings on a binding push, even during a read.
  /** @param {number} next */
  function acceptGeneration(next) {
    if (next < generation) return false;
    if (next === generation) return true;
    generation = next;
    histories.clear();
    fleetOrder = [];
    compare = 'default';
    if (snapshot) {
      clearSnapshot();
      panel?.reset();
      selected = '';
      if (pane) {
        const header = el('div','sm-toolbar');
        header.append(el('span','sm-dim',t('waiting')));
        if (paused) appendPauseControl(header);
        pane.replaceChildren(header);
      }
    }
    return true;
  }
  async function refresh() {
    clearTimeout(timer);
    timer = undefined;
    waitingForStorage = false;
    if (!active || busy || document.hidden || surfaceHidden) return;
    const started = session;
    // A meter stays connected while its view is only CSS-hidden (Home behind
    // another view) or covered by Settings. It
    // creates no demand then, but is re-checked each second.
    const visible = [...meters].filter(shown);
    if ((!enabled || paused) && !visible.length) {
      if (meters.size) timer=setTimeout(refresh,1000);
      return;
    }
    busy = true;
    let delay = 1000;
    try {
      // A storage-only Dock needs neither live counters nor a Hub snapshot.
      if (!enabled && visible.every(n=>n.dataset.key==='sysStorage')) {
        const result = await api.systemRead({storageOnly:true});
        if (started!==session || !result) return;
        meterStorage = result.storage;
        for (const node of visible) paintMeter(node);
        // Keep checking hidden or newly attached live meters at their normal cadence.
        if (!enabled && meters.size===visible.length && visible.every(n=>meters.has(n))) {
          delay = Math.max(delay,result.refreshAfterMs);
        }
        return;
      }
      const bubble = visible.find(n=>n.getAttribute('mode')==='bubble');
      const metric = bubble?.dataset.key;
      const localId = snapshot?.localDeviceId;
      const local = (!selected || selected===localId) && (scope==='all'||scope===localId);
      const field = enabled ? 'cpu' : metric && metrics[metric]?.[1];
      const fleetView = enabled && scope==='all' && !selected &&
        (machines.some(m=>m.deviceId!==localId) || snapshot?.remote.length);
      const rank = !fleetView && local && rankingFields.includes(String(field));
      const fleetActivity = visible.some(n=>n.getAttribute('mode')==='bubble' && n.dataset.key==='sysFleet');
      const summaryVisible = fleetActivity || visible.some(n=>n.getAttribute('mode')==='home');
      // Network rates come from the basic counters on every platform.
      const needIo = enabled || summaryVisible || visible.some(n=>n.dataset.key==='sysGpu' || n.dataset.key==='sysDisk');
      /** @type {{revision?:number, icons?:number[]}} */
      const processRequest = enabled && rank ? panel.request() : {};
      const needStorage = (enabled && local) || summaryVisible || visible.some(n=>n.dataset.key==='sysStorage');
      const next = await api.systemRead({rank,field,needIo,needStorage,...processRequest,
        fleet:enabled||visible.some(n=>n.dataset.key==='sysFleet'),fleetActivity,since:snapshot?.local?.at});
      if (started === session && next && acceptGeneration(next.generation)) {
        if (enabled && rank && next.local) panel.update(next);
        snapshot=next;
        meterStorage=next.local?.storage;
        for (const row of next.history) record(row);
        if (next.local) record(next.local);
        for (const row of next.remote) record(row);
        for (const [id,list] of histories) if (list[list.length-1].at<Date.now()-900000) histories.delete(id);
        if (!paused) paint();
      }
    } catch {
      if (started !== session) return;
      if (meters.size) clearSnapshot();
      // A paused view keeps its toolbar, so Resume stays available.
      if (enabled && !paused) pane?.replaceChildren(el('p','sm-dim',t('unavailable')));
    } finally {
      if (started === session) {
        busy=false;
        waitingForStorage=delay>1000;
        timer=setTimeout(refresh,delay);
      }
    }
  }
  /** @type {HTMLInputElement|null} */
  let shareControl = null;
  /** @type {HTMLButtonElement|null} */
  let revokeShare = null;
  // Only the widget displays consent. Read once, then follow main's preference pushes.
  /** @type {Prefs} */
  let prefs = {generation};
  let savingShare = false;
  function syncControls() {
    if (!shareControl) return;
    shareControl.checked = Boolean(prefs.share);
    shareControl.disabled = savingShare || !prefs.shareTarget;
    if (revokeShare) {
      revokeShare.parentElement?.classList.toggle('hidden',!prefs.hasSavedApproval || Boolean(prefs.share));
      revokeShare.disabled = savingShare;
    }
  }
  /** @param {boolean} value */
  async function saveShare(value) {
    if (savingShare) return;
    const started = session;
    savingShare=true;
    if (shareControl) shareControl.disabled=true;
    if (revokeShare) revokeShare.disabled=true;
    try {
      const saved = await api.systemSetShare(value,prefs.shareTarget ?? null);
      if (started === session && saved && acceptGeneration(saved.generation)) prefs=saved;
    } catch { /* Restore the last persisted state below. */ }
    finally {
      if (started === session) { savingShare=false; syncControls(); }
    }
  }
  // The widget mounts Settings on first open, before or after this module loads.
  function bindShareControls() {
    const control = /** @type {HTMLInputElement|null} */ (document.getElementById('monitor-share'));
    if (!control || shareControl) return;
    shareControl = control;
    revokeShare = /** @type {HTMLButtonElement|null} */ (document.getElementById('monitor-share-revoke'));
    control.addEventListener('change',()=>void saveShare(control.checked));
    revokeShare?.addEventListener('click',()=>void saveShare(false));
    syncControls();
    if (active) readInitialPrefs();
  }
  bindShareControls();
  /** @param {Prefs|null} p */
  function preferences(p) {
    if (!p) return stop();
    if (!active || !acceptGeneration(p.generation)) return;
    prefs=p;
    syncControls();
    refresh();
  }
  class SystemMeter extends HTMLElement {
    connectedCallback() {
      if (this.closest('[aria-hidden="true"]')) {
        if (!this.childElementCount) paintMeter(this);
        return;
      }
      paintMeter(this);
      meters.add(this);
      if (!busy && (!timer || waitingForStorage || this.getAttribute('mode')==='bubble')) queueMicrotask(refresh);
    }
    disconnectedCallback() {
      meters.delete(this);
    }
  }
  function readInitialPrefs() {
    // Retry a transient IPC failure once. A push or a restart supersedes both reads.
    const initial = prefs;
    async function readPrefs(retry=true) {
      if (!active || prefs!==initial) return;
      try {
        const p = await api.systemRead({prefs:true});
        if (active && prefs===initial && p) preferences(p);
      } catch {
        if (retry && active && prefs===initial) setTimeout(()=>readPrefs(false),1000);
      }
    }
    void readPrefs();
  }
  function start() {
    if (active) return;
    active = true;
    if (shareControl) readInitialPrefs();
  }
  function stop() {
    if (!active) return;
    active = busy = enabled = paused = savingShare = false;
    session++;
    clearTimeout(timer);
    timer = undefined;
    histories.clear();
    fleetOrder = [];
    compare = 'default';
    clearSnapshot();
    panel?.reset();
    pane?.replaceChildren();
    pane?.classList.add('hidden');
    machines = [];
    rateSamples = {};
    selected = '';
    generation = 0;
    prefs = {generation};
    syncControls();
  }
  host.SystemMonitor = {label,icon,start,stop,bindShareControls,
    get active() { return active; },
    /** @param {string} key @param {string} [id] */
    focus(key,id) {
      scope='all';
      if (key==='sysStorage') panel.reset();
      else if (keys.includes(key)) panel.select(key);
      selected=key==='sysFleet'?'':id || snapshot?.localDeviceId || '';
      paused=false;
      if (enabled) { paint(); refresh(); }
    },
    /** @param {boolean} hidden */
    visibility(hidden) { surfaceHidden=hidden; syncVisibility(); },
    /** @param {string} mode @param {string} [key] @param {(percent:number, color:string, mark:HTMLElement) => Node} [ringNode] @param {'detailed'|'compact'} [fleetLayout] */
    meter(mode,key='sysCpu',ringNode,fleetLayout='compact') {
      const node = document.createElement('system-meter');
      node.setAttribute('mode',mode);
      node.dataset.domIsland = mode+'-'+key;
      node.dataset.key=key;
      if (mode==='bubble' && key==='sysFleet') {
        node.dataset.fleetLayout=fleetLayout;
        node.dataset.domIsland+='-'+fleetLayout;
      }
      if (mode==='rail' && key==='sysFleet') {
        node.append(icon(key,true),el('span','edge-dock-stat-value','—'));
      } else if (mode==='rail') {
        const mark = el('span','edge-dock-mark sm-rail-mark');
        mark.append(icon(key,true));
        node.append(/** @type {NonNullable<typeof ringNode>} */ (ringNode)(0,key==='sysStorage'?storageIcon[0]:metrics[key][2],mark),el('span','edge-dock-value','—'));
      }
      return node;
    },
    /** @param {boolean} on @param {string} id @param {Machine[]} list @param {Record<string,LiveRateSample|null>} [samples] @param {string} [units] */
    dashboard(on,id,list,samples={},units='western') {
      if (!active || !pane) return;
      pane.classList.toggle('hidden',!on);
      const changed = enabled!==on || scope!==id;
      if (scope!==id) selected='';
      if (scope!==id || (enabled && !on)) panel.reset();
      scope=id; machines=list; enabled=on; rateSamples=samples; compactUnits=units;
      if (!on) paused=false;
      if (changed) { if (enabled) paint(); refresh(); }
    }
  };
  customElements.define('system-meter',SystemMeter);
  reducedMotion.addEventListener('change',()=>{ if (enabled || meters.size) paint(); });
  function syncVisibility() {
    if (surfaceHidden || document.hidden) {
      for (const arc of /** @type {NodeListOf<SVGElement>} */ (document.querySelectorAll('system-meter[mode=rail] .edge-dock-ring-fill'))) arc.style.transition='none';
      for (const stage of document.querySelectorAll('.sm-stage')) {
        // Remote plots are retained between readings. Don't leave a slide half-finished.
        for (const animation of stage.getAnimations({subtree:true})) {
          if (animation.playState==='running') animation.finish();
        }
      }
    }
    refresh();
  }
  document.addEventListener('visibilitychange',syncVisibility);
  api.onSystemPrefs(preferences);
})();
