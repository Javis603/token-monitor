// @ts-check
'use strict';

// Shared by the System monitor views.
/**
 * A reading arrives over IPC or from the Hub; any measured field may be missing.
 * @typedef {ReturnType<typeof import('../../../shared/system/sampler').createSampler>} Sampler
 * @typedef {ReturnType<Sampler['sample']> & {deviceId:string, at:number, storage?:ReturnType<typeof import('../../../shared/system/storage').current>}} SystemReading
 * @typedef {'cpu'|'ram'|'gpu'|'rx'|'tx'|'read'|'write'} SystemField
 * @typedef {Awaited<ReturnType<ReturnType<typeof import('../../systemMonitor/device.mts').deviceReader>>>} DeviceInfo
 * @typedef {Partial<ReturnType<typeof import('../../systemMonitor/appleSensors.mts').sensorValues> & import('../../systemMonitor/hostSensors.mts').HostSensors>} Sensors
 * @typedef {Awaited<ReturnType<typeof import('../../systemMonitor/processTable.mts').processTable>>['rows']} Processes
 * @typedef {{pid:number, name:string, icon?:string, value:number}} SystemTask
 * @typedef {{local:SystemReading|null, localDeviceId:string, remote:SystemReading[], history:SystemReading[],
 *   top:Record<string,SystemTask[]>, sensors?:Sensors|null, generation:number,
 *   failed:boolean, processes?:Processes, revision?:number, activeSessionsByDevice?:Record<string,number>,
 *   icons?:{pid:number, name:string, start?:number, icon?:string}[]}} SystemSnapshot
 * Label, reading field, colour and icon path, then a rate's second field and
 * the captions of both directions.
 * @typedef {[label:string, field:SystemField, color:string, path:string, second?:SystemField, primary?:string, secondary?:string]} SystemMetric
 * @typedef {<K extends keyof HTMLElementTagNameMap>(tag:K, cls:string, text?:string|number|null) => HTMLElementTagNameMap[K]} SystemEl
 * @typedef {(tag:string, attrs?:Record<string,string|number|boolean>) => SVGElement} SystemSvg
 * @typedef {(key:string, n:number|null|undefined, short?:boolean) => string} SystemFormat
 * @typedef {(host:HTMLElement, key:string, describe:(pos:number) => string|undefined, transition?:Animation|null) => void} SystemChartTip
 */

/**
 * @param {{el:SystemEl, svg:SystemSvg, t:(key:string) => string, fmt:SystemFormat,
 *   metrics:Record<string,SystemMetric>, moving:() => boolean, history:(id:string) => SystemReading[],
 *   state:{readonly snapshot:SystemSnapshot|undefined, readonly minutes:number, readonly paused:boolean}}} host
 */
function createSystemCharts({el, svg, t, fmt, metrics, moving, history, state}) {
  // Translate only the trace, leaving the grid, labels and pointer coordinates
  // on a fixed time axis. A one-sample visual buffer reveals the newest segment
  // at the cursor while the numeric readout already shows the latest sample.
  // A running compositor animation produces a frame on every display refresh,
  // even with a steps() easing, yet a plot only moves a few pixels a second.
  // Keep each trace and its markers on the same clock. A fast marker in
  // one tile must not advance every other plot at the same rate.
  /** @type {Map<HTMLElement,{animations:Animation[], start:number, frame:number, interval:number, duration:number, rate:()=>number}>} */
  const driven = new Map();
  const slideMs = 400;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let ticking;
  function advance() {
    ticking = undefined;
    if (!moving()) { driven.clear(); return; }
    const now = performance.now();
    let interval = Infinity;
    for (const [layer,plot] of driven) {
      if (!layer.isConnected) { driven.delete(layer); continue; }
      if (!plot.interval) plot.interval=1000/plot.rate();
      const elapsed = now-plot.start;
      interval = Math.min(interval,plot.interval);
      // Skip missed frames when the renderer was busy, without drifting off the time axis.
      const frame = Math.floor(elapsed/plot.interval);
      if (frame===plot.frame && elapsed<plot.duration) continue;
      plot.frame = frame;
      for (const animation of plot.animations) animation.currentTime=Math.min(elapsed,plot.duration);
      if (elapsed>=plot.duration) driven.delete(layer);
    }
    if (driven.size) ticking = setTimeout(advance,Math.ceil(interval));
  }
  // The detail plot is replaced with each reading. Keep the cursor's horizontal
  // position so a stationary pointer still sees a readable tooltip.
  /** @type {{key:string, pos:number}|undefined} */
  let cursor;
  /** @type {SystemChartTip} */
  function chartTip(host,key,describe,transition) {
    const tip=el('span','sm-tip');
    host.append(tip);
    /** @param {number} pos */
    function update(pos) {
      const text=describe(pos);
      tip.hidden=!text;
      tip.textContent=text || '';
      tip.style.left=Math.max(25,Math.min(75,pos*100))+'%';
    }
    host.onpointermove=event=>{
      const bounds=host.getBoundingClientRect();
      cursor={key,pos:(event.clientX-bounds.left)/bounds.width};
      update(cursor.pos);
    };
    host.onpointerleave=()=>{cursor=undefined;tip.hidden=true;};
    const refresh = ()=>{ if (cursor?.key===key) update(cursor.pos); };
    refresh();
    if (transition) transition.onfinish=refresh;
  }
  /** @param {string} key @param {SystemReading} row @param {boolean} [mini] @param {Element|null} [owner] @param {number} [from] */
  function graph(key,row,mini=false,owner=null,from) {
    const [,field,color,,second] = metrics[key];
    const {snapshot,minutes,paused} = state;
    const existing = /** @type {HTMLElement|null|undefined} */ (mini ? owner?.querySelector('.sm-mini') : null);
    const wrap = existing || el('div',mini?'sm-plot sm-mini':'sm-plot');
    const local = row.deviceId===snapshot?.localDeviceId;
    const range = minutes*60000;
    const gap = local?3500:18500;
    const age = Math.max(0,Date.now()-row.at);
    const duration = local && moving()?Math.max(0,gap-age):0;
    const delay = duration ? 1000 : 0;
    // Remote time stops at the last observation, including between Hub polls.
    const end = paused || !local ? row.at : row.at+age-delay;
    const list = history(row.deviceId);
    const prior = list.at(-2);
    const slide = !local && prior && prior.at===from && row.at-prior.at<=gap && moving()
      ? row.at-prior.at : 0;
    // Expand local miniatures as history arrives. Detail charts keep the requested scale.
    const available = end-(list[0]?.at ?? end);
    const spanAt = (/** @type {number} */ ms) => mini && local ? Math.min(range,Math.max(10000,available+ms)) : range;
    const span = spanAt(0);
    // Keep one neighbour for clipping. The slide also needs the outgoing
    // window, but its peaks should not set the scale for the new reading.
    const windowFrom = (/** @type {number} */ start) => list.slice(Math.max(0,list.findIndex(p=>p.at>=start)-1));
    const settled = windowFrom(end-span);
    const data = slide ? windowFrom(end-span-slide) : settled;
    const max = field==='ram' ? row.total : second ? Math.max(1,...settled.flatMap(p=>[p[field]||0,p[second]||0]))*1.15 : 100;
    const width = mini?105:560, height = mini?36:150;
    const attrs = {viewBox:'0 0 '+width+' '+height,preserveAspectRatio:'none'};
    const stage = wrap.querySelector('.sm-stage') || el('div','sm-stage');
    const layer = /** @type {HTMLElement} */ (stage.querySelector('.sm-trace') || el('div','sm-trace'));
    const trace = layer.querySelector('svg') || svg('svg',attrs);
    if (existing) {
      // Retire the previous sample's motion, including finished fill-forwards effects.
      const previous=driven.get(layer)?.animations ?? stage.getAnimations({subtree:true});
      for (const animation of previous) animation.cancel();
      driven.delete(layer);
    } else {
      const viewport = el('div','sm-viewport');
      layer.append(trace);
      viewport.append(layer);
      stage.append(svg('svg',attrs),viewport);
    }
    const lanes = /** @type {HTMLElement[]} */ ([...stage.querySelectorAll('.sm-dot-lane')]);
    let laneCount=0, pathCount=0;
    /** @param {string} d @param {Record<string,string|number>} style */
    function path(d,style) {
      const node=trace.children[pathCount++];
      if (node) node.setAttribute('d',d);
      else trace.append(svg('path',{d,...style}));
    }
    const x = (/** @type {SystemReading} */ p) => width-5-(end-p.at)*(width-10)/span;
    const y = (/** @type {number|null} */ n) => height-5-Number(n)/max*(height-10);
    const shift = -(width-10)*duration/span;
    /** @param {number} ms */
    function motion(ms) {
      const next=spanAt(ms);
      const distance=-(width-10)*ms/next;
      return {offset:ms/duration,transform:'translateX('+distance/width*100+'%) scaleX('+(span/next)+')'};
    }
    /** @type {Animation|null} */
    let scroll=null;
    /** @type {Animation[]} */
    const animations=[];
    let verticalSpeed=0;
    if (duration>0) {
      layer.style.transformOrigin=(width-5)/width*100+'% 50%';
      const times=[0,duration];
      if (spanAt(duration)!==span) {
        for (const boundary of [10000-available,range-available]) {
          if (boundary>0 && boundary<duration) times.push(boundary);
        }
        times.sort((a,b)=>a-b);
      }
      scroll=layer.animate(times.map(motion),{duration,fill:'forwards'});
      animations.push(scroll);
    }
    // A short native transition reveals only the newly measured interval.
    // No frame clock runs between remote readings.
    const transition = slide ? layer.animate([
      {transform:'translateX('+(width-10)/width*100*slide/span+'%)'},
      {transform:'translateX(0)'}
    ],slideMs) : null;
    if (!mini) {
      const chart=stage.children[0];
      for (let i=0;i<=4;i++) chart.append(svg('path',{d:'M0 '+y(max*i/4)+'H'+width,
        stroke:'currentColor',opacity:0.13,'stroke-dasharray':'4 5'}));
      wrap.append(el('span','sm-max',fmt(field,max)));
    }
    for (const k of second ? [field,second] : [field]) {
      const ink = k===field?color:'var(--sm-secondary)';
      /** @type {[number,number][][]} */
      const segments = [];
      /** @type {SystemReading|null|undefined} */
      let last;
      for (const p of data) {
        if (!Number.isFinite(p[k])) { last=null; continue; }
        if (!last || p.at-last.at>gap) segments.push([]);
        segments[segments.length-1].push([x(p),y(p[k])]);
        last = p;
      }
      const live = Number.isFinite(row[k]);
      if (live && delay) segments.at(-1)?.push([width-5-shift,y(row[k])]);
      // One subpath per continuous segment keeps gaps without replacing nodes.
      const lines=segments.map(points=>'M'+points.map(([a,b])=>a.toFixed(2)+' '+b.toFixed(2)).join('L'));
      if (!second) path(lines.map((d,i)=>d+'V'+height+'H'+segments[i][0][0]+'Z').join(''),{fill:ink,opacity:0.09});
      path(lines.join(''),{stroke:ink,'stroke-linejoin':'round','stroke-linecap':'round',
        'stroke-width':mini?1.4:2,fill:'none','vector-effect':'non-scaling-stroke'});
      // A round cap stays circular in CSS pixels even with unequal X/Y scales.
      path(live && local && !delay?'M'+x(row)+' '+y(row[k])+'h0':'',
        {stroke:ink,'stroke-linecap':'round','stroke-width':mini?4:7,'vector-effect':'non-scaling-stroke'});
      if (!live || (local && !delay)) continue;
      // Animating an SVG child repaints its whole <svg> on the main thread
      // every step. A full-height HTML lane moved by a transform stays on the
      // compositor; translateY(%) resolves against the lane, i.e. the plot.
      const lane = lanes[laneCount++] || el('div','sm-dot-lane');
      const marker = /** @type {HTMLElement} */ (lane.querySelector('.sm-dot') || el('span','sm-dot'));
      marker.style.cssText = 'left:'+((width-5)/width*100)+'%;top:'+(y(row[k])/height*100)+'%;background:'+ink+
        ';width:'+(mini?4:7)+'px;height:'+(mini?4:7)+'px';
      if (!lane.parentNode) {
        lane.append(marker);
        stage.append(lane);
      }
      const shiftY = (/** @type {number} */ units) => 'translateY('+(units/height*100)+'%)';
      if (!local) {
        if (slide && prior && Number.isFinite(prior[k])) {
          lane.animate([{transform:shiftY(y(prior[k])-y(row[k]))},{transform:shiftY(0)}],slideMs);
        }
        continue;
      }
      const points = data.slice(-3);
      /** @type {Keyframe[]} */
      const frames = [];
      /** @type {number[]} */
      const shifts = [];
      for (let i=1;i<points.length;i++) {
        const a = points[i-1], b = points[i];
        if (!Number.isFinite(a[k]) || !Number.isFinite(b[k]) || b.at-a.at>gap) {
          frames.length=0;
          continue;
        }
        if (b.at<=end) continue;
        if (!frames.length) {
          const ratio = Math.max(0,(end-a.at)/(b.at-a.at));
          shifts.push(y(a[k])+(y(b[k])-y(a[k]))*ratio-y(row[k]));
          frames.push({transform:shiftY(shifts[shifts.length-1]),offset:0});
        }
        shifts.push(y(b[k])-y(row[k]));
        frames.push({transform:shiftY(shifts[shifts.length-1]),offset:(b.at-end)/(row.at-end)});
      }
      if (frames.length) {
        const travel = (Math.max(...shifts)-Math.min(...shifts))/height;
        if (travel>0) {
          verticalSpeed=Math.max(verticalSpeed,travel*1000/(row.at-end));
          animations.push(lane.animate(frames,{duration:row.at-end,fill:'forwards'}));
        }
      }
    }
    for (const lane of lanes.slice(laneCount)) lane.remove();
    if (!existing) wrap.append(stage);
    if (scroll) {
      for (const animation of animations) animation.pause();
      const speed=(width-10)/width*1000/span;
      // Measure after insertion. Miniatures are only 34 CSS pixels high;
      // reserve the higher device-pixel cadence for the expanded chart.
      const rate=()=>{
        const pixels=Math.max(speed*layer.clientWidth,verticalSpeed*layer.clientHeight);
        return mini ? Math.min(10,Math.max(2,Math.ceil(pixels))) :
          Math.min(30,Math.max(2,Math.ceil(pixels*devicePixelRatio)));
      };
      const plot={animations,start:performance.now(),frame:-1,interval:0,duration,rate};
      driven.set(layer,plot);
      clearTimeout(ticking);
      ticking=setTimeout(advance);
    }
    if (!mini) {
      if (!owner) chartTip(wrap,key,pos=>{
        const remaining = transition ? slide*(1-Number(transition.currentTime)/slideMs) : 0;
        const at = end-remaining+Number(scroll?.currentTime || 0)-(width-5-pos*width)*span/(width-10);
        const near = data.reduce((a,b)=>Math.abs(b.at-at)<Math.abs(a.at-at)?b:a,row);
        if (Math.abs(near.at-at)>Math.max(1300*minutes,local?0:6500)) return;
        return new Date(near.at).toLocaleTimeString()+' · '+fmt(field,near[field])+(second?' / '+fmt(second,near[second]):'');
      },transition);
      const axis = el('div','sm-axis');
      axis.append(el('span','',new Date(end-minutes*60000).toLocaleTimeString()),el('span','',paused || !local?new Date(end).toLocaleTimeString():t('now')));
      wrap.append(axis);
    }
    return wrap;
  }
  return {graph, chartTip};
}
Object.assign(window, {createSystemCharts});
