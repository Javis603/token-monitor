'use strict';

// Only the Dashboard loads this panel. The compact surfaces keep their
// two-row ranking and never retain a process list or its history.
window.createProcessPanel = function({el,button,svg,t,fmt,processName,focus,selectMetric,chartTip,icon,label,metrics,readDevice}) {
  const {identity,fields,create}=window.SystemProcessHistory;
  const history=create();
  const colors={cpu:'#71dfbd',gpu:'#7fbaff',ram:'#b69afa',read:'#ffb072',write:'#ee91c9'};
  // Windows reports per-process I/O, not disk activity, and Task Manager
  // shows process CPU as a share of the whole machine. Name both as it does.
  const windowsHost=/^Win/.test(navigator.platform);
  // A process's share stays readable below 10%, as in Task Manager.
  const share=(f,n)=>(f==='cpu'||f==='gpu') && n>0 && n<10 ? n.toFixed(1)+'%' : fmt(f,n);
  const caption=f=>f==='cpu'?'CPU':f==='gpu'?'GPU':f==='ram'?'RAM':
    windowsHost?t(f==='read'?'ioRead':'ioWrite'):t(f);
  // GPU appears only where the OS reports it per process.
  let columns=fields.filter(f=>f!=='gpu');
  let processes=[],apps=[],revision,requestedIcons=[],icons=new Map();
  let grouped=true,sort='cpu',metric='cpu',selected='',child='',whole=false,query='',limit=12;
  let row,minutes,container,dirty=true;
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
  function update(next) {
    if (!selected && !whole && next.sensors?.gpuPower!==sensors?.gpuPower) dirty=true;
    sensors=next.sensors;
    if (next.processes) {
      revision=next.revision;
      processes=next.processes;
      const groups=new Map(),retained=new Map();
      for (const task of processes) {
        const id=identity(task);
        if (icons.has(id)) retained.set(id,icons.get(id));
        let members=groups.get(task.group);
        if (!members) groups.set(task.group,members=[]);
        members.push(task);
      }
      icons=retained;
      apps=[];
      for (const [pid,members] of groups) {
        const parent=members.find(r=>r.pid===pid) || members[0];
        // Icons arrive per process, so an application row uses its root's.
        const app={pid:parent.pid,start:parent.start,name:parent.app,members,root:identity(parent)};
        for (const f of fields) {
          let sum=null;
          for (const task of members) if (Number.isFinite(task[f])) sum=(sum??0)+task[f];
          app[f]=sum;
        }
        apps.push(app);
      }
      for (const app of apps) if (app.gpu>100) app.gpu=100;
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
  function by(field) {
    return (a,b)=>(b[field]??-1)-(a[field]??-1) || a.pid-b.pid;
  }
  function setSort(f) {
    sort=metric=f;
    whole=false;
    list.scrollTop=0;
    render();
  }
  // Rendering replaces the controls; keyboard focus moves to the control
  // with the same role, process or field.
  const keyed=(node,key)=>{ node.dataset.focus=key; return node; };
  function render() {
    if (!row) return;
    const focused=root.contains(document.activeElement) ? document.activeElement?.dataset?.focus : undefined;
    paint();
    if (focused && !root.contains(document.activeElement)) {
      root.querySelector('[data-focus="'+CSS.escape(focused)+'"]')?.focus({preventScroll:true});
    }
  }
  function paint() {
    dirty=false;
    title.textContent=t('processes');
    group.textContent=t('groupApps');
    search.placeholder=t('findProcess');
    search.ariaLabel=search.placeholder;
    const matches=r=>r.name.toLowerCase().includes(query) || String(r.pid).includes(query);
    const rows=(grouped?apps:processes).filter(r=>!query || matches(r) || r.members?.some(matches)).sort(by(sort));
    const active=rows.find(r=>identity(r)===selected);
    if (!active) selected=child='';
    count.textContent=String(rows.length);
    group.setAttribute('aria-pressed',String(grouped));
    group.classList.toggle('on',grouped);
    header.replaceChildren(el('span','',grouped?t('applications'):t('processes')));
    table.classList.toggle('sm-gpu',columns.includes('gpu'));
    for (const f of columns) {
      const tab=keyed(button(f===sort?'sm-sorted':'',caption(f)+(f===sort?' ↓':''),()=>setSort(f)),'sort:'+f);
      if (f==='cpu') tab.setAttribute('aria-description',windowsHost?t('cpuShare'):'1 CPU = 100%');
      if (windowsHost && (f==='read' || f==='write')) tab.setAttribute('aria-description',t('ioNote'));
      header.append(tab);
    }
    table.style.setProperty('--rank',colors[sort]);
    const visible=rows.slice(0,limit);
    requestedIcons=visible.filter(r=>!icons.has(r.root ?? identity(r))).slice(0,12).map(r=>r.pid);
    const items=[];
    for (const task of visible) {
      const id=identity(task);
      const line=keyed(button('sm-task sm-columns','',()=>{
        selected=on?'':id; child='';whole=false;metric=sort;render();
      }),'row:'+id);
      const on=active===task && !whole;
      line.setAttribute('aria-pressed',String(on));
      const name=processName({...task,icon:icons.get(task.root ?? id)});
      if (task.members?.length>1) name.append(el('small','sm-dim','×'+task.members.length));
      if (!grouped) name.append(el('small','sm-dim',task.pid));
      line.append(name);
      for (const f of columns) {
        const cell=el('span',f===sort?'sm-sorted':'',share(f,task[f]));
        if (f===sort) cell.style.setProperty('--load',(rows[0][f]>0?100*task[f]/rows[0][f]:0)+'%');
        line.append(cell);
      }
      items.push(line);
    }
    if (!items.length) items.push(el('span','sm-dim',t(query?'noMatch':'waiting')));
    if (limit<rows.length) items.push(keyed(button('sm-option','+ '+t('more'),()=>{limit+=12;render();}),'more'));
    const offset=list.scrollTop;
    list.replaceChildren(...items);
    list.scrollTop=offset;
    updateMeters=null;
    const next=whole?focus(row):active?inspect(active):devicePanel();
    if (whole) {
      const back=keyed(button('sm-option','‹ '+t('deviceInfo'),()=>{whole=false;render();}),'back');
      next.querySelector('.sm-title').prepend(back);
    }
    if (container) container.replaceWith(next); else root.append(next);
    container=next;
  }
  let device, pending, sensors, updateMeters;
  function devicePanel() {
    const panel=el('div','sm-card sm-device');
    const heading=el('div','sm-between');
    const name=el('div','sm-title');
    name.append(icon('sysFleet'),el('b','',t('deviceInfo')));
    heading.append(name);
    panel.append(heading);
    if (!device || Date.now()-device.at>=60000) {
      if (!pending) {
        pending=readDevice().catch(()=>null).then(info=>{
          pending=null;
          device={info,at:Date.now()};
          if (root.isConnected && !whole && !selected) render();
        });
      }
    }
    const info=device?.info;
    if (!info) {
      panel.append(el('span','sm-dim',t(device?'unavailable':'waiting')));
      return panel;
    }
    if (info.model) heading.append(el('small','sm-dim',info.model));
    const system=el('div','sm-between sm-system');
    const release=[info.build && t('build')+' '+info.build,info.kernel,info.arch].filter(Boolean).join(' · ');
    system.append(el('b','',info.system),el('span','sm-dim',release));
    panel.append(system);
    function meter(key,model='') {
      const item=el('div','sm-spec');
      item.style.setProperty('--ink',metrics[key][2]);
      const head=el('div','sm-spec-head');
      const percent=el('b','');
      head.append(icon(key),el('b','',label(key)),el('span','sm-dim',model),percent);
      const track=el('div','sm-track');
      const fill=el('div','');
      track.setAttribute('aria-hidden','true');
      track.append(fill);
      const caption=el('div','sm-between sm-dim');
      const left=el('span',''),right=el('span','');
      caption.append(left,right);
      item.append(head,track,caption);
      panel.append(item);
      return (ratio,detail,remaining)=>{
        const valid=Number.isFinite(ratio);
        const value=valid?Math.min(100,Math.max(0,ratio)):0;
        percent.textContent=valid?Math.round(value)+'%':'—';
        fill.style.width=value+'%';
        left.textContent=detail;
        right.textContent=remaining;
      };
    }
    function processor(key,model,cores) {
      const set=meter(key,model);
      const field=metrics[key][1];
      return ()=>{
        const watts=sensors?.[field+'Power'];
        const power=Number.isFinite(watts)?watts.toFixed(1)+' W':'';
        const idle=Number.isFinite(row[field])?t('idle')+' '+(100-Math.round(row[field]))+'%':'';
        const clocks=field==='cpu' && sensors?.fastGHz && sensors.efficientGHz
          ? sensors.fast+' × '+sensors.fastGHz.toFixed(2)+' GHz · '+sensors.efficient+' × '+sensors.efficientGHz.toFixed(2)+' GHz'
          : field==='cpu' && sensors?.cpuGHz ? cores+' · '+sensors.cpuGHz.toFixed(2)+' GHz' : cores;
        set(row[field],[clocks,power].filter(Boolean).join(' · '),idle);
      };
    }
    const coreCount=n=>n+' '+t('cores');
    const cores=sensors?.fast && sensors.efficient
      ? coreCount(sensors.fast+sensors.efficient)+' ('+sensors.fast+' + '+sensors.efficient+')'
      : t('threads')+' · '+info.threads;
    const cpu=processor('sysCpu',info.cpu,cores);
    // Windows and Linux list every adapter; Electron names only the one it renders with.
    const gpus=info.gpus?.map(adapter=>{
      const set=meter('sysGpu',adapter.name);
      return ()=>{
        const reading=row.gpus?.find(g=>g.id===adapter.id);
        // Integrated adapters reserve little or no VRAM and draw on shared
        // memory. Linux reports VRAM alone, so only guess where both exist.
        const dedicated=!(adapter.integrated ?? (reading?.shared!==undefined && !(adapter.memory>=512*2**20)));
        const used=dedicated?reading?.dedicated:reading?.shared;
        const total=dedicated?adapter.memory:adapter.shared ?? reading?.total;
        const memory=Number.isFinite(used) && total>0
          ? t(dedicated?'gpuMemory':'sharedGpuMemory')+' '+fmt('ram',used)+' / '+fmt('ram',total) : '';
        const idle=Number.isFinite(reading?.busy)?t('idle')+' '+(100-Math.round(reading.busy))+'%':'';
        // A sleeping discrete GPU keeps a stale temperature, so say it sleeps.
        const sensor=sensors?.gpus?.find(g=>g.id===adapter.id);
        const readings=sensor?.asleep ? [t('asleep')] : [
          Number.isFinite(sensor?.temp) && Math.round(sensor.temp)+' °C',
          sensor?.mhz && Math.round(sensor.mhz)+' MHz',
          sensor?.fan && sensor.fan+' RPM',
          Number.isFinite(sensor?.power) && sensor.power.toFixed(1)+' W'];
        set(reading?.busy,[memory,...readings].filter(Boolean).join(' · '),idle);
      };
    });
    const gpu=gpus ? ()=>gpus.forEach(update=>update()) : info.gpu || Number.isFinite(row.gpu)
      ? processor('sysGpu',info.gpu,sensors?.gpuCores?coreCount(sensors.gpuCores):'') : null;
    function capacity(key,format) {
      const set=meter(key);
      return (used,total)=>{
        if (!Number.isFinite(used) || !(total>0)) return set(null,t('unavailable'),'');
        set(100*used/total,t('used')+' '+format(used)+' / '+format(total),
          t('free')+' '+format(Math.max(0,total-used)));
      };
    }
    const memory=capacity('sysRam',n=>fmt('ram',n));
    if (info.storage) {
      const disk=capacity('sysDisk',n=>Number((n/1e9).toFixed(1))+' GB');
      disk(info.storage.total-info.storage.free,info.storage.total);
    }
    updateMeters=()=>{
      cpu();
      gpu?.();
      memory(row.ram,row.total || info.memory);
    };
    updateMeters();
    const minutesUp=Math.floor((info.uptime+(Date.now()-device.at)/1000)/60);
    const footer=el('div','sm-between sm-dim');
    const unit=(value,unit)=>new Intl.NumberFormat(document.documentElement.lang || undefined,{style:'unit',unit}).format(value);
    const hours=Math.floor(minutesUp/60);
    const elapsed=[hours>=24 && unit(Math.floor(hours/24),'day'),hours%24 && unit(hours%24,'hour'),unit(minutesUp%60,'minute')];
    footer.append(el('span','',t('uptime')),el('b','',elapsed.filter(Boolean).join(' ')));
    panel.append(footer);
    return panel;
  }
  function inspect(app) {
    const panel=el('div','sm-card sm-inspector');
    const task=app?.members?.find(r=>identity(r)===child) || app;
    const head=el('div','sm-between');
    head.append(processName({...task,icon:icons.get(task.root ?? identity(task))}));
    if (task!==app) head.append(keyed(button('sm-option','‹ '+app.name,()=>{child='';render();}),'parent'));
    else {
      head.append(el('small','sm-dim',task.members?t('processes')+' · '+task.members.length:'PID '+task.pid));
      const close=keyed(button('sm-option','×',()=>{selected=child='';render();}),'close');
      close.ariaLabel=t('deviceInfo');
      head.append(close);
    }
    const line=el('div','sm-between');
    const tabs=el('div','sm-range');
    if (!columns.includes(metric)) metric='cpu';
    for (const f of columns) tabs.append(keyed(button('sm-option '+(f===metric?'on':''),caption(f),()=>{metric=f;render();}),'metric:'+f));
    panel.style.setProperty('--ink',colors[metric]);
    line.append(el('strong','',share(metric,task[metric])),tabs);
    const data=history.points(task,Boolean(task.members),metric,row.at-minutes*60000);
    panel.append(head,line,chart(data));
    const values=data.map(p=>p.value).filter(Number.isFinite);
    const stats=el('div','sm-between sm-dim');
    stats.append(el('span','',t('avg')),el('b','',share(metric,values.length?values.reduce((a,b)=>a+b,0)/values.length:null)),
      el('span','',t('peak')),el('b','',share(metric,values.length?Math.max(...values):null)));
    panel.append(stats);
    if (task.members) {
      const title=el('div','sm-between sm-dim');
      title.append(el('b','',t('process')),el('span','',caption(metric)));
      const members=el('div','sm-members');
      for (const r of [...task.members].sort(by(metric))) {
        const item=keyed(button('sm-member','',()=>{child=identity(r);render();}),'member:'+identity(r));
        item.append(el('span','sm-process-text',r.name),el('small','sm-dim','PID '+r.pid),el('b','',share(metric,r[metric])));
        members.append(item);
      }
      panel.append(title,members);
      const offset=container?.querySelector('.sm-members')?.scrollTop;
      if (offset) queueMicrotask(()=>{members.scrollTop=offset;});
    } else {
      const summary=el('div','sm-inspect-data');
      for (const f of columns) {
        const cell=el('div','sm-dim',caption(f));
        cell.append(el('b','',share(f,task[f])));
        summary.append(cell);
      }
      panel.append(summary);
    }
    return panel;
  }
  function chart(points) {
    const box=el('div','sm-app-chart');
    box.dataset.count=String(points.length);
    const values=points.map(p=>p.value).filter(Number.isFinite);
    const low=Math.max(0,Math.min(...values)*0.95) || 0;
    const min=metric==='ram' && values.length ? low : 0;
    const max=Math.max(1,...values)*1.05;
    const end=points.at(-1)?.at ?? row.at;
    const width=360,span=minutes*60000;
    const graph=svg('svg',{viewBox:'0 0 360 112',preserveAspectRatio:'none'});
    for (let y=6;y<=106;y+=25) graph.append(svg('path',{d:'M0 '+y+'H360',stroke:'currentColor',opacity:.12,'stroke-dasharray':'4 5'}));
    let d='',last;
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
      const p=points.reduce((near,point)=>!near || Math.abs(point.at-at)<Math.abs(near.at-at)?point:near,null);
      if (p && Math.abs(p.at-at)<1700 && Number.isFinite(p.value)) return new Date(p.at).toLocaleTimeString()+' · '+share(metric,p.value);
    });
    if (min) box.append(el('small','sm-chart-scale',share(metric,min)+' – '+share(metric,max)));
    box.append(graph,axis);
    return box;
  }
  return {
    reset,update,
    request(){return {revision,icons:requestedIcons};},
    select(key){selected=child='';whole=true;selectMetric(key);dirty=true;},
    whole:()=>whole,
    view(reading,range){
      if (minutes!==range || row?.deviceId!==reading.deviceId) dirty=true;
      row=reading;minutes=range;
      if (dirty || whole || root.lang!==document.documentElement.lang) {root.lang=document.documentElement.lang; render();}
      else updateMeters?.();
      return root;
    }
  };
};
