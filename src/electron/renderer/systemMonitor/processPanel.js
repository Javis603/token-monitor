// @ts-check
'use strict';

/**
 * @typedef {import('./charts').DeviceInfo} DeviceInfo
 * @typedef {import('./charts').SystemEl} SystemEl
 * @typedef {import('./charts').SystemSvg} SystemSvg
 * @typedef {import('./charts').SystemFormat} SystemFormat
 * @typedef {import('./charts').SystemReading} SystemReading
 * @typedef {import('./charts').SystemSnapshot} SystemSnapshot
 * @typedef {import('./charts').SystemChartTip} SystemChartTip
 * @typedef {import('./charts').SystemMetric} SystemMetric
 */

// Only the Dashboard loads this panel. The compact surfaces keep their
// two-row ranking and never retain a process list or its history.
/**
 * @param {{el:SystemEl, button:(cls:string, text:string, click:() => void) => HTMLButtonElement, svg:SystemSvg,
 *   t:(key:string) => string, fmt:SystemFormat, processName:(task:{pid:number, name:string, icon?:string}) => HTMLElement,
 *   focus:(row:SystemReading) => HTMLElement, selectMetric:(key:string) => void, onStateChange?:() => void,
 *   chartTip:SystemChartTip, icon:(key:string) => SVGElement, label:(key:string) => string,
 *   metrics:Record<string,SystemMetric>, readDevice:() => Promise<DeviceInfo|null>}} host
 */
function createProcessPanel({el,button,svg,t,fmt,processName,focus,selectMetric,onStateChange,chartTip,icon,label,metrics,readDevice}) {
  /** @typedef {'cpu'|'gpu'|'ram'|'read'|'write'} Field */
  /**
   * A process, or an application grouping its processes under its root's identity.
   * @typedef {Partial<Record<Field,number|null>> & {pid:number, name:string, start?:number, group?:number,
   *   app?:string, members?:Row[], root?:string}} Row
   */
  /** @typedef {{at:number, value:number}} Point */
  /** @typedef {import('../../systemMonitor/gpuAdapters.mts').Adapter} Adapter */
  /** @typedef {import('../../systemMonitor/hostSensors.mts').HostSensors['gpus'][number]} AdapterSensors */
  const {identity,fields,create}=/** @type {typeof window & {SystemProcessHistory:typeof import('./processHistory')}} */ (window).SystemProcessHistory;
  const history=create();
  /** @type {Record<Field,string>} */
  const colors={cpu:metrics.sysCpu[2],gpu:metrics.sysGpu[2],ram:metrics.sysRam[2],
    read:metrics.sysDisk[2],write:'var(--sm-secondary)'};
  // Windows reports per-process I/O, not disk activity, and Task Manager
  // shows process CPU as a share of the whole machine. Name both as it does.
  const windowsHost=/^Win/.test(navigator.platform);
  // A process's share stays readable below 10%, as in Task Manager.
  /** @param {string} f @param {number|null|undefined} n */
  const share=(f,n)=>(f==='cpu'||f==='gpu') && n!=null && n>0 && n<10 ? n.toFixed(1)+'%' : fmt(f,n);
  const caption=(/** @type {string} */ f)=>f==='cpu'?'CPU':f==='gpu'?'GPU':f==='ram'?'RAM':
    windowsHost?t(f==='read'?'ioRead':'ioWrite'):t(f);
  /** @param {Field} f @param {number|null|undefined} n @param {number|null|undefined} totalRam */
  function heatClass(f,n,totalRam) {
    if (n==null || !Number.isFinite(n) || n<=0) return ' sm-quiet';
    if (f==='cpu' || f==='gpu') return n>=50?' sm-heat-high':n>=15?' sm-heat-med':'';
    if (f==='ram') {
      if (totalRam && totalRam>0) {
        const ratio=n*100/totalRam;
        return ratio>=12?' sm-heat-high':ratio>=7?' sm-heat-med':'';
      }
      return n>=4*2**30?' sm-heat-high':n>=2*2**30?' sm-heat-med':'';
    }
    return n>=50e6?' sm-heat-high':n>=10e6?' sm-heat-med':n<50e3?' sm-quiet':'';
  }
  /** @param {Field} f @param {SystemReading} reading */
  function columnTotal(f,reading) {
    if (f==='ram') return reading.total && Number.isFinite(reading.ram) ? Math.round(100*reading.ram/reading.total)+'%' : '—';
    return fmt(f,reading[f]);
  }
  /** @param {SystemReading} reading */
  function updateHeaderTotals(reading) {
    for (const total of /** @type {NodeListOf<HTMLElement>} */ (header.querySelectorAll('.sm-col-total'))) {
      const f=/** @type {Field} */ (total.dataset.field);
      const next=columnTotal(f,reading);
      if (total.textContent!==next) total.textContent=next;
    }
  }
  // GPU appears only where the OS reports it per process.
  /** @type {Field[]} */
  let columns=fields.filter(f=>f!=='gpu');
  /** @type {Row[]} */
  let processes=[];
  /** @type {Row[]} */
  let apps=[];
  /** @type {number|undefined} */
  let revision;
  /** @type {number[]} */
  let requestedIcons=[];
  /** @type {Map<string,string>} */
  let icons=new Map();
  /** @type {Field} */
  let sort='cpu';
  /** @type {Field} */
  let metric='cpu';
  let grouped=true,selected='',child='',whole=false,query='',limit=12;
  /** @type {SystemReading|null} */
  let row=null;
  let minutes=1,dirty=true;
  /** @type {HTMLElement|null} */
  let container=null;
  const root=el('div','sm-workbench');
  const table=el('div','sm-card sm-table');
  const toolbar=el('div','sm-between');
  const count=el('small','sm-dim');
  const search=el('input','sm-find');
  search.type='search';
  const group=button('sm-option','',()=>{
    grouped=!grouped;
    selected=child='';
    limit=12;
    whole=false;
    render();
  });
  const title=el('b','');
  toolbar.append(title,count,search,group);
  const header=el('div','sm-columns');
  const list=el('div','sm-results');
  const frame=el('div','sm-list-frame');
  frame.append(list);
  table.append(toolbar,header,frame);
  root.append(table);
  search.oninput=()=>{ query=search.value.trim().toLowerCase();limit=12;list.scrollTop=0;render(); };
  function reset() {
    updateMeters=null;
    processes=[];apps=[];history.clear();icons.clear();requestedIcons=[];
    whole=false;sort=metric='cpu';
    selected=child=query=search.value='';revision=undefined;limit=12;dirty=true;
    list.replaceChildren();container?.remove();container=null;row=null;
  }
  /** @param {SystemSnapshot} next */
  function update(next) {
    // Power and clocks update in place. Rebuild only if the core labels change.
    if (next.sensors?.gpuCores!==sensors?.gpuCores || next.sensors?.fast!==sensors?.fast ||
        next.sensors?.efficient!==sensors?.efficient) dirty=true;
    sensors=next.sensors;
    if (next.processes && next.local) {
      revision=next.revision;
      processes=next.processes;
      /** @type {Map<number|undefined,Row[]>} */
      const groups=new Map();
      /** @type {Map<string,string>} */
      const retained=new Map();
      for (const task of processes) {
        const id=identity(task);
        if (icons.has(id)) retained.set(id,/** @type {string} */ (icons.get(id)));
        let members=groups.get(task.group);
        if (!members) groups.set(task.group,members=[]);
        members.push(task);
      }
      icons=retained;
      apps=[];
      for (const [pid,members] of groups) {
        const parent=members.find(r=>r.pid===pid) || members[0];
        // Icons arrive per process, so an application row uses its root's.
        /** @type {Row} */
        const app={pid:parent.pid,start:parent.start,name:/** @type {string} */ (parent.app),members,root:identity(parent)};
        for (const f of fields) {
          let sum=null;
          for (const task of members) {
            const value=task[f];
            if (value!=null && Number.isFinite(value)) sum=(sum??0)+value;
          }
          app[f]=sum;
        }
        apps.push(app);
      }
      for (const app of apps) if (app.gpu!=null && app.gpu>100) app.gpu=100;
      columns=fields.filter(f=>f!=='gpu' || processes.some(task=>task.gpu!=null));
      if (!columns.includes(sort)) sort=metric='cpu';
      history.record(next.local.at,processes,apps);
      dirty=true;
    }
    // An empty icon is a definitive miss; record it so requests move on.
    for (const task of next.icons || []) if (typeof task.icon==='string') {
      icons.set(identity(task),task.icon);
      dirty=true;
    }
  }
  /** @param {Field} field @returns {(a:Row, b:Row) => number} */
  function by(field) {
    return (a,b)=>(b[field]??-1)-(a[field]??-1) || a.pid-b.pid;
  }
  /** @param {Field} f */
  function setSort(f) {
    sort=metric=f;
    whole=false;
    list.scrollTop=0;
    render();
  }
  // Rendering replaces the controls; keyboard focus moves to the control
  // with the same role, process or field.
  /** @template {HTMLElement} T @param {T} node @param {string} key */
  const keyed=(node,key)=>{ node.dataset.focus=key; return node; };
  function render(detailOnly=false) {
    if (!row) return;
    const focused=root.contains(document.activeElement) ? /** @type {HTMLElement|null} */ (document.activeElement)?.dataset?.focus : undefined;
    if (detailOnly) showDetail(row);
    else paint(row);
    if (focused && !root.contains(document.activeElement)) {
      /** @type {HTMLElement|null} */ (root.querySelector('[data-focus="'+CSS.escape(focused)+'"]'))?.focus({preventScroll:true});
    }
  }
  /** @param {Node} node @param {string} text */
  function setText(node,text) {
    if (node.textContent!==text) node.textContent=text;
  }
  /** @param {HTMLElement} parent @param {HTMLElement[]} nextChildren */
  function placeNodes(parent,nextChildren) {
    const keep=new Set(nextChildren);
    for (const childNode of [...parent.children]) {
      if (!keep.has(/** @type {HTMLElement} */ (childNode))) childNode.remove();
    }
    nextChildren.forEach((childNode,index)=>{
      const before=parent.children[index] || null;
      if (before===childNode) return;
      if (childNode.parentNode===parent && typeof parent.moveBefore==='function') parent.moveBefore(childNode,before);
      else parent.insertBefore(childNode,before);
    });
  }
  /** @param {SystemReading} reading */
  function paint(reading) {
    dirty=false;
    title.textContent=t('processes');
    group.textContent=t('groupApps');
    search.placeholder=t('findProcess');
    search.ariaLabel=search.placeholder;
    const matches=(/** @type {Row} */ r)=>r.name.toLowerCase().includes(query) || String(r.pid).includes(query);
    const rows=(grouped?apps:processes).filter(r=>!query || matches(r) || r.members?.some(matches)).sort(by(sort));
    const active=rows.find(r=>identity(r)===selected);
    if (!active) selected=child='';
    count.textContent=String(rows.length);
    group.setAttribute('aria-pressed',String(grouped));
    group.classList.toggle('on',grouped);
    const headerKey=JSON.stringify([grouped,columns,sort,document.documentElement.lang]);
    if (header.dataset.headerKey!==headerKey) {
      header.dataset.headerKey=headerKey;
      header.replaceChildren(el('span','',grouped?t('applications'):t('processes')));
      table.classList.toggle('sm-gpu',columns.includes('gpu'));
      for (const f of columns) {
        const tab=keyed(button(f===sort?'sm-sorted':'','',()=>setSort(f)),'sort:'+f);
        const total=el('b','sm-col-total',columnTotal(f,reading));
        total.dataset.field=f;
        tab.append(total,el('span','',caption(f)+(f===sort?' ↓':'')));
        if (f==='cpu') tab.setAttribute('aria-description',windowsHost?t('cpuShare'):'1 CPU = 100%');
        if (windowsHost && (f==='read' || f==='write')) tab.setAttribute('aria-description',t('ioNote'));
        header.append(tab);
      }
    } else {
      updateHeaderTotals(reading);
    }
    table.style.setProperty('--rank',colors[sort]);
    const visible=rows.slice(0,limit);
    requestedIcons=visible.filter(r=>!icons.has(r.root ?? identity(r))).slice(0,12).map(r=>r.pid);
    const existingRows=new Map(
      /** @type {HTMLElement[]} */ ([...list.children]).filter(node=>node.dataset.key).map(node=>[node.dataset.key || '',node])
    );
    const colsKey=columns.join(',');
    /** @type {HTMLElement[]} */
    const items=[];
    for (const task of visible) {
      const id=identity(task);
      const rowKey=(grouped?'app:':'pid:')+id;
      const on=active===task && !whole;
      const iconUrl=icons.get(task.root ?? id) || '';
      const nameSig=JSON.stringify([task.name,iconUrl,task.members?.length || 0,grouped ? '' : task.pid]);
      let line=/** @type {HTMLButtonElement|undefined} */ (existingRows.get(rowKey));
      if (!line || line.dataset.cols!==colsKey) {
        line=keyed(button('sm-task sm-columns','',()=>{}),'row:'+id);
        line.dataset.key=rowKey;
        line.dataset.cols=colsKey;
        const name=processName({...task,icon:iconUrl || undefined});
        if (task.members && task.members.length>1) name.append(el('small','sm-dim','×'+task.members.length));
        if (!grouped) name.append(el('small','sm-dim',task.pid));
        name.dataset.sig=nameSig;
        line.append(name);
        for (const f of columns) {
          const cell=el('span','');
          cell.dataset.field=f;
          line.append(cell);
        }
      } else {
        const oldName=/** @type {HTMLElement|null} */ (line.children[0] || null);
        if (!oldName || oldName.dataset.sig!==nameSig) {
          const nextName=processName({...task,icon:iconUrl || undefined});
          if (task.members && task.members.length>1) nextName.append(el('small','sm-dim','×'+task.members.length));
          if (!grouped) nextName.append(el('small','sm-dim',task.pid));
          nextName.dataset.sig=nameSig;
          oldName?.replaceWith(nextName);
        }
      }
      line.onclick=()=>{
        selected=on?'':id; child='';whole=false;metric=sort;render();
      };
      line.setAttribute('aria-pressed',String(on));
      for (let i=0;i<columns.length;i++) {
        const f=columns[i];
        const cell=/** @type {HTMLElement} */ (line.children[i+1]);
        const cls=((f===sort?'sm-sorted':'')+heatClass(f,task[f],reading.total)).trim();
        if (cell.className!==cls) cell.className=cls;
        setText(cell,share(f,task[f]));
        if (f===sort) cell.style.setProperty('--load',(Number(rows[0][f])>0?100*Number(task[f])/Number(rows[0][f]):0)+'%');
        else cell.style.removeProperty('--load');
      }
      items.push(line);
    }
    if (!items.length) {
      const emptyKey='empty:'+(query?'noMatch':'waiting');
      const existingEmpty=existingRows.get(emptyKey);
      const node=existingEmpty || el('span','sm-dim',t(query?'noMatch':'waiting'));
      node.dataset.key=emptyKey;
      setText(node,t(query?'noMatch':'waiting'));
      items.push(node);
    }
    if (limit<rows.length) {
      const more=/** @type {HTMLButtonElement|undefined} */ (existingRows.get('more')) ||
        keyed(button('sm-option','+ '+t('more'),()=>{limit+=12;render();}),'more');
      more.dataset.key='more';
      setText(more,'+ '+t('more'));
      items.push(more);
    }
    placeNodes(list,items);
    showDetail(reading,active);
  }
  /** @param {SystemReading} reading */
  function deviceKey(reading) {
    const fallbackGpu=Boolean(device?.info && !device.info.gpus && !device.info.gpu && Number.isFinite(reading.gpu));
    return JSON.stringify([
      device ? (device.info ? device.at : 'none') : 'pending',
      Boolean(reading.storage),
      fallbackGpu,
      sensors?.gpuCores ?? null,
      sensors?.fast ?? null,
      sensors?.efficient ?? null,
      document.documentElement.lang
    ]);
  }
  function refreshDeviceInfo() {
    if (!device || Date.now()-device.at>=60000) {
      if (!pending) {
        pending=readDevice().catch(()=>null).then(info=>{
          pending=null;
          device={info,at:Date.now()};
          if (root.isConnected && !whole && !selected) render(true);
        });
      }
    }
  }
  /** @param {SystemReading} reading @param {Row} [active] */
  function showDetail(reading,active) {
    if (!whole && !active) {
      refreshDeviceInfo();
      const key=deviceKey(reading);
      if (container?.classList.contains('sm-device') && container.dataset.deviceKey===key) {
        updateMeters?.();
        return;
      }
    }
    if (!whole && active && container?.classList.contains('sm-inspector')) {
      const updated=inspect(active,reading,container);
      if (updated===container) return;
    }
    const prevScroll=container?.classList.contains('sm-device') ? container.scrollTop : 0;
    updateMeters=null;
    const next=whole?focus(reading):active?inspect(active,reading):devicePanel(reading);
    if (!whole && !active) next.dataset.deviceKey=deviceKey(reading);
    if (whole) {
      const back=keyed(button('sm-option','‹ '+t('deviceInfo'),()=>{
        whole=false;
        render(true);
        onStateChange?.();
      }),'back');
      next.querySelector('.sm-title')?.prepend(back);
    }
    if (container) container.replaceWith(next); else root.append(next);
    container=next;
    if (prevScroll && next.classList.contains('sm-device')) next.scrollTop=prevScroll;
  }
  /** @type {{info:DeviceInfo|null, at:number}|undefined} */
  let device;
  /** @type {Promise<void>|null|undefined} */
  let pending;
  /** @type {SystemSnapshot['sensors']} */
  let sensors;
  /** @type {(() => void)|null|undefined} */
  let updateMeters;
  /** @param {SystemReading} reading */
  function devicePanel(reading) {
    const panel=el('div','sm-card sm-device');
    const heading=el('div','sm-between');
    const name=el('div','sm-title');
    name.append(icon('sysFleet'),el('b','',t('deviceInfo')));
    heading.append(name);
    panel.append(heading);
    refreshDeviceInfo();
    if (!device?.info) {
      panel.append(el('span','sm-dim',t(device?'unavailable':'waiting')));
      return panel;
    }
    const {info,at}=device;
    if (info.model) heading.append(el('small','sm-dim',info.model));
    const system=el('div','sm-between sm-system');
    const release=[info.build && t('build')+' '+info.build,info.kernel,info.arch].filter(Boolean).join(' · ');
    system.append(el('b','',info.system),el('span','sm-dim',release));
    panel.append(system);
    /** @param {string} key @param {string} [model] */
    function meter(key,model='') {
      const storage=key==='sysStorage';
      const item=el('div',storage?'sm-spec sm-storage':'sm-spec');
      item.style.setProperty('--ink',storage?'var(--sm-storage)':metrics[key][2]);
      const head=el('div','sm-spec-head');
      const percent=el('b','');
      head.append(icon(key),el('b','',storage?t('storage'):label(key)),el('span','sm-dim',model),percent);
      const track=el('div','sm-track');
      const fill=el('div','');
      track.setAttribute('aria-hidden','true');
      track.append(fill);
      const caption=el('div','sm-between sm-dim');
      const left=el('span',''),right=el('span','');
      caption.append(left,right);
      item.append(head,track,caption);
      panel.append(item);
      return (/** @type {number|null|undefined} */ ratio,/** @type {string} */ detail,/** @type {string} */ remaining)=>{
        const valid=ratio!=null && Number.isFinite(ratio);
        const value=valid?Math.min(100,Math.max(0,ratio)):0;
        percent.textContent=valid?Math.round(value)+'%':'—';
        fill.style.width=value+'%';
        left.textContent=detail;
        right.textContent=remaining;
      };
    }
    /** @param {string} key @param {string|undefined} model @param {string} cores */
    function processor(key,model,cores) {
      const set=meter(key,model);
      const field=metrics[key][1];
      return ()=>{
        if (!row) return;
        const watts=field==='cpu'?sensors?.cpuPower:sensors?.gpuPower;
        const power=watts!=null && Number.isFinite(watts)?watts.toFixed(1)+' W':'';
        const idle=Number.isFinite(row[field])?t('idle')+' '+(100-Math.round(Number(row[field])))+'%':'';
        const clocks=field==='cpu' && sensors?.fastGHz && sensors.efficientGHz
          ? sensors.fast+' × '+sensors.fastGHz.toFixed(2)+' GHz · '+sensors.efficient+' × '+sensors.efficientGHz.toFixed(2)+' GHz'
          : field==='cpu' && sensors?.cpuGHz ? cores+' · '+sensors.cpuGHz.toFixed(2)+' GHz' : cores;
        set(row[field],[clocks,power].filter(Boolean).join(' · '),idle);
      };
    }
    const coreCount=(/** @type {number} */ n)=>n+' '+t('cores');
    const cores=sensors?.fast && sensors.efficient
      ? coreCount(sensors.fast+sensors.efficient)+' ('+sensors.fast+' + '+sensors.efficient+')'
      : t('threads')+' · '+info.threads;
    const cpu=processor('sysCpu',info.cpu,cores);
    // Windows and Linux list every adapter; Electron names only the one it renders with.
    const gpus=info.gpus?.map((/** @type {Adapter} */ adapter)=>{
      const set=meter('sysGpu',adapter.name);
      return ()=>{
        if (!row) return;
        const reading=row.gpus?.find((/** @type {{id:string}} */ g)=>g.id===adapter.id);
        // Integrated adapters reserve little or no VRAM and draw on shared
        // memory. Linux reports VRAM alone, so only guess where both exist.
        const dedicated=!(adapter.integrated ?? (reading?.shared!==undefined && !((adapter.memory ?? 0)>=512*2**20)));
        const used=dedicated?reading?.dedicated:reading?.shared;
        const total=dedicated ? (adapter.memory ?? reading?.total) : adapter.shared;
        const memory=Number.isFinite(used) && total!=null && total>0
          ? t(dedicated?'gpuMemory':'sharedGpuMemory')+' '+fmt('ram',used)+' / '+fmt('ram',total) : '';
        const idle=Number.isFinite(reading?.busy)?t('idle')+' '+(100-Math.round(Number(reading?.busy)))+'%':'';
        // A sleeping discrete GPU keeps a stale temperature, so say it sleeps.
        /** @type {AdapterSensors|undefined} */
        const sensor=sensors?.gpus?.find((/** @type {AdapterSensors} */ g)=>g.id===adapter.id);
        const readings=sensor?.asleep ? [t('asleep')] : [
          Number.isFinite(sensor?.temp) && Math.round(Number(sensor?.temp))+' °C',
          sensor?.mhz && Math.round(sensor.mhz)+' MHz',
          sensor?.fan && sensor.fan+' RPM',
          Number.isFinite(sensor?.power) && Number(sensor?.power).toFixed(1)+' W'];
        set(reading?.busy,[memory,...readings].filter(Boolean).join(' · '),idle);
      };
    });
    const gpu=gpus ? ()=>gpus.forEach(/** @param {() => void} update */ update=>update()) : info.gpu || Number.isFinite(reading.gpu)
      ? processor('sysGpu',info.gpu,sensors?.gpuCores?coreCount(sensors.gpuCores):'') : null;
    /** @param {string} key @param {(n:number) => string} format */
    function capacity(key,format) {
      const set=meter(key);
      return (/** @type {number} */ used,/** @type {number} */ total)=>{
        if (!Number.isFinite(used) || !(total>0)) return set(null,t('unavailable'),'');
        set(100*used/total,t('used')+' '+format(used)+' / '+format(total),
          t('free')+' '+format(Math.max(0,total-used)));
      };
    }
    const memory=capacity('sysRam',n=>fmt('ram',n));
    const disk=reading.storage ? capacity('sysStorage',n=>fmt('storage',n)) : null;
    const unit=(/** @type {number} */ value,/** @type {'day'|'hour'|'minute'} */ kind)=>
      new Intl.NumberFormat(document.documentElement.lang || undefined,{style:'unit',unit:kind}).format(value);
    const uptimeValue=el('b','');
    const footer=el('div','sm-between sm-dim');
    footer.append(el('span','',t('uptime')),uptimeValue);
    panel.append(footer);
    updateMeters=()=>{
      if (!row) return;
      cpu();
      gpu?.();
      memory(row.ram,row.total || info.memory);
      if (disk && row.storage) disk(row.storage.total-row.storage.free,row.storage.total);
      const minutesUp=Math.floor((info.uptime+(Date.now()-at)/1000)/60);
      const hours=Math.floor(minutesUp/60);
      const elapsed=[hours>=24 && unit(Math.floor(hours/24),'day'),hours%24 && unit(hours%24,'hour'),unit(minutesUp%60,'minute')];
      const nextUptime=elapsed.filter(Boolean).join(' ');
      if (uptimeValue.textContent!==nextUptime) uptimeValue.textContent=nextUptime;
    };
    updateMeters();
    return panel;
  }
  /** @param {Row} app @param {SystemReading} reading @param {HTMLElement|null} [existing] */
  function inspect(app,reading,existing=null) {
    const task=app?.members?.find(r=>identity(r)===child) || app;
    if (!columns.includes(metric)) metric='cpu';
    const taskId=identity(task);
    const appId=identity(app);
    const inspectKey=JSON.stringify([appId,taskId,Boolean(task.members),columns.join(','),document.documentElement.lang]);
    const reuse=Boolean(existing && existing.dataset.inspectKey===inspectKey);
    const panel=reuse && existing ? existing : el('div','sm-card sm-inspector');
    panel.dataset.inspectKey=inspectKey;
    panel.style.setProperty('--ink',colors[metric]);

    const iconUrl=icons.get(task.root ?? taskId) || '';
    const headCount=task!==app ? '' : (task.members ? t('processes')+' · '+task.members.length : 'PID '+task.pid);
    if (!reuse) {
      const head=el('div','sm-between sm-inspect-head');
      const nameNode=processName({...task,icon:iconUrl || undefined});
      nameNode.dataset.sig=task.name+'|'+iconUrl;
      head.append(nameNode);
      if (task!==app) head.append(keyed(button('sm-option','‹ '+app.name,()=>{child='';render();}),'parent'));
      else {
        head.append(el('small','sm-dim sm-inspect-count',headCount));
        const close=keyed(button('sm-option','×',()=>{selected=child='';render();}),'close');
        close.ariaLabel=t('deviceInfo');
        head.append(close);
      }
      const line=el('div','sm-between sm-inspect-line');
      const tabs=el('div','sm-range');
      for (const f of columns) tabs.append(keyed(button('sm-option'+(f===metric?' on':''),caption(f),()=>{metric=f;render();}),'metric:'+f));
      line.append(el('strong','sm-inspect-val',''),tabs);
      const stats=el('div','sm-between sm-dim sm-inspect-stats');
      stats.append(el('span','',t('avg')),el('b','sm-stat-avg',''),el('span','',t('peak')),el('b','sm-stat-peak',''));
      panel.append(head,line,el('div','sm-app-chart'),stats);
      if (task.members) {
        const titleRow=el('div','sm-between sm-dim sm-members-head');
        titleRow.append(el('b','',t('process')),el('span','sm-members-metric',''));
        panel.append(titleRow,el('div','sm-members'));
      } else {
        const summary=el('div','sm-inspect-data');
        for (const f of columns) {
          const cell=el('div','sm-dim',caption(f));
          const val=el('b','');
          val.dataset.field=f;
          cell.append(val);
          summary.append(cell);
        }
        panel.append(summary);
      }
    } else {
      const head=panel.querySelector('.sm-inspect-head');
      const oldName=/** @type {HTMLElement|null} */ (head?.children[0] || null);
      if (oldName && oldName.dataset.sig!==task.name+'|'+iconUrl) {
        const nextName=processName({...task,icon:iconUrl || undefined});
        nextName.dataset.sig=task.name+'|'+iconUrl;
        oldName.replaceWith(nextName);
      }
      const countNode=panel.querySelector('.sm-inspect-count');
      if (countNode) setText(countNode,headCount);
      for (const tab of /** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll('.sm-inspect-line .sm-option'))) {
        tab.classList.toggle('on',tab.dataset.focus==='metric:'+metric);
      }
    }

    setText(/** @type {Node} */ (panel.querySelector('.sm-inspect-val')),share(metric,task[metric]));
    const data=history.points(task,Boolean(task.members),metric,reading.at-minutes*60000);
    panel.querySelector('.sm-app-chart')?.replaceWith(chart(data,reading));
    const values=data.map(p=>p.value).filter(Number.isFinite);
    setText(/** @type {Node} */ (panel.querySelector('.sm-stat-avg')),share(metric,values.length?values.reduce((a,b)=>a+b,0)/values.length:null));
    setText(/** @type {Node} */ (panel.querySelector('.sm-stat-peak')),share(metric,values.length?Math.max(...values):null));

    if (task.members) {
      const metricLbl=panel.querySelector('.sm-members-metric');
      if (metricLbl) setText(metricLbl,caption(metric));
      const members=/** @type {HTMLElement} */ (panel.querySelector('.sm-members'));
      const existingMembers=new Map(
        /** @type {HTMLElement[]} */ ([...members.children]).filter(n=>n.dataset.key).map(n=>[n.dataset.key || '',n])
      );
      /** @type {HTMLElement[]} */
      const memberNodes=[];
      for (const r of [...task.members].sort(by(metric))) {
        const mId=identity(r);
        let item=/** @type {HTMLButtonElement|undefined} */ (existingMembers.get(mId));
        if (!item) {
          item=keyed(button('sm-member','',()=>{}),'member:'+mId);
          item.dataset.key=mId;
          item.append(el('span','sm-process-text',''),el('small','sm-dim',''),el('b',''));
        }
        item.onclick=()=>{child=mId;render();};
        setText(item.children[0],r.name);
        setText(item.children[1],'PID '+r.pid);
        setText(item.children[2],share(metric,r[metric]));
        memberNodes.push(item);
      }
      placeNodes(members,memberNodes);
    } else {
      const summary=panel.querySelector('.sm-inspect-data');
      for (const f of columns) {
        const cell=summary?.querySelector('[data-field="'+f+'"]');
        if (cell) setText(cell,share(f,task[f]));
      }
    }
    return panel;
  }
  /** @param {Point[]} points @param {SystemReading} reading */
  function chart(points,reading) {
    const box=el('div','sm-app-chart');
    box.dataset.count=String(points.length);
    const values=points.map(p=>p.value).filter(Number.isFinite);
    const low=Math.max(0,Math.min(...values)*0.95) || 0;
    const min=metric==='ram' && values.length ? low : 0;
    const max=Math.max(1,...values)*1.05;
    const end=points.at(-1)?.at ?? reading.at;
    const width=360,span=minutes*60000;
    const graph=svg('svg',{viewBox:'0 0 360 112',preserveAspectRatio:'none'});
    for (let y=6;y<=106;y+=25) graph.append(svg('path',{d:'M0 '+y+'H360',stroke:'currentColor',opacity:.12,'stroke-dasharray':'4 5'}));
    let d='';
    /** @type {Point|null|undefined} */
    let last;
    for (const p of points) {
      if (!Number.isFinite(p.value)) {last=null;continue;}
      const x=356-(end-p.at)/span*352,y=106-(p.value-min)/(max-min)*100;
      d+=(last && p.at-last.at<=5000?'L':'M')+x+' '+y+'h0';
      last=p;
    }
    if (d) graph.append(svg('path',{d,stroke:'var(--ink)',fill:'none','stroke-width':2,'stroke-linecap':'round','stroke-linejoin':'round','vector-effect':'non-scaling-stroke'}));
    const axis=el('div','sm-axis');
    axis.append(el('span','',new Date(end-span).toLocaleTimeString()),el('span','',new Date(end).toLocaleTimeString()));
    chartTip(box,'process-'+metric,x=>{
      const at=end-span*(356-width*x)/352;
      const p=points.reduce((near,point)=>!near || Math.abs(point.at-at)<Math.abs(near.at-at)?point:near,/** @type {Point|null} */ (null));
      if (p && Math.abs(p.at-at)<1700 && Number.isFinite(p.value)) return new Date(p.at).toLocaleTimeString()+' · '+share(metric,p.value);
    });
    if (min) box.append(el('small','sm-chart-scale',share(metric,min)+' – '+share(metric,max)));
    box.append(graph,axis);
    return box;
  }
  return {
    reset,update,
    request(){return {revision,icons:requestedIcons};},
    /** @param {string} key */
    select(key){selected=child='';whole=true;selectMetric(key);dirty=true;},
    close(){whole=false;if (row) render(true);},
    whole:()=>whole,
    /** @param {SystemReading} reading @param {number} range */
    view(reading,range){
      if (minutes!==range || row?.deviceId!==reading.deviceId) dirty=true;
      const structureChanged=Boolean(row?.storage)!==Boolean(reading.storage) ||
        Boolean(Number.isFinite(row?.gpu))!==Boolean(Number.isFinite(reading.gpu));
      row=reading;minutes=range;
      if (dirty || root.lang!==document.documentElement.lang) {root.lang=document.documentElement.lang; render();}
      else if (whole || (updateMeters && structureChanged)) { updateHeaderTotals(reading); render(true); }
      else { updateHeaderTotals(reading); updateMeters?.(); }
      return root;
    }
  };
}
Object.assign(window, {createProcessPanel});
