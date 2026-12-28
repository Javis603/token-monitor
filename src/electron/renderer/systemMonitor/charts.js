// @ts-check
'use strict';

// Shared by the System monitor views.
/**
 * A reading arrives over IPC or from the Hub; any measured field may be missing.
 * @typedef {{deviceId:string, at:number, total:number, ram:number, [field:string]:any}} SystemReading
 * @typedef {{pid:number, name:string, icon?:string, value:number}} SystemTask
 * @typedef {{local:SystemReading|null, localDeviceId:string, remote:SystemReading[], history:SystemReading[],
 *   top:Record<string,SystemTask[]>, sensors?:Record<string,any>|null, generation:number,
 *   failed:boolean, processes?:any[], revision?:number,
 *   icons?:{pid:number, name:string, start?:number, icon?:string}[]}} SystemSnapshot
 * Label, reading field, colour and icon path, then a rate's second field and
 * the captions of both directions.
 * @typedef {[label:string, field:string, color:string, path:string, second?:string, primary?:string, secondary?:string]} SystemMetric
 * @typedef {<K extends keyof HTMLElementTagNameMap>(tag:K, cls:string, text?:string|number|null) => HTMLElementTagNameMap[K]} SystemEl
 * @typedef {(tag:string, attrs?:Record<string,string|number|boolean>) => SVGElement} SystemSvg
 * @typedef {(key:string, n:number|null|undefined, short?:boolean) => string} SystemFormat
 * @typedef {(host:HTMLElement, key:string, describe:(pos:number) => string|undefined) => void} SystemChartTip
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
  /** @type {Set<{layer:HTMLElement, animations:Animation[], start:number, frame:number, interval:number, duration:number, rate:()=>number}>} */
  const driven = new Set();
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let ticking;
  function advance() {
    ticking = undefined;
    if (!moving()) { driven.clear(); return; }
    const now = performance.now();
    let interval = Infinity;
    for (const plot of driven) {
      if (!plot.layer.isConnected) { driven.delete(plot); continue; }
      if (!plot.interval) plot.interval=1000/plot.rate();
      const elapsed = now-plot.start;
      interval = Math.min(interval,plot.interval);
      // Skip missed frames when the renderer was busy, without drifting off the time axis.
      const frame = Math.floor(elapsed/plot.interval);
      if (frame===plot.frame && elapsed<plot.duration) continue;
      plot.frame = frame;
      for (const animation of plot.animations) animation.currentTime=Math.min(elapsed,plot.duration);
      if (elapsed>=plot.duration) driven.delete(plot);
    }
    if (driven.size) ticking = setTimeout(advance,Math.ceil(interval));
  }
  // The plot is replaced with each reading. Keep the cursor's horizontal
  // position so a stationary pointer still sees a readable tooltip.
  /** @type {{key:string, pos:number}|undefined} */
  let cursor;
  /** @type {SystemChartTip} */
  function chartTip(host,key,describe) {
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
    if (cursor?.key===key) update(cursor.pos);
  }
  /** @param {string} key @param {SystemReading} row @param {boolean} [mini] @param {Element|null} [owner] */
  function graph(key,row,mini=false,owner=null) {
    const [,field,color,,second] = metrics[key];
    const {snapshot,minutes,paused} = state;
    const wrap = el('div',mini?'sm-plot sm-mini':'sm-plot');
    const local = row.deviceId===snapshot?.localDeviceId;
    const range = minutes*60000;
    const gap = local?3500:18500;
    const age = Math.max(0,Date.now()-row.at);
    const duration = moving()?Math.max(0,gap-age):0;
    const delay = local && duration ? 1000 : 0;
    const end = row.at+(duration?age:0)-delay;
    const list = history(row.deviceId);
    // Expand the miniature timeline as real history arrives. Keep the labelled
    // detail chart on the requested time scale, including gaps.
    const available = end-(list[0]?.at ?? end);
    const spanAt = (/** @type {number} */ ms) => mini && local ? Math.min(range,Math.max(10000,available+ms)) : range;
    const span = spanAt(0);
    const first = list.findIndex(p=>p.at>=end-span);
    // Keep one offscreen neighbour so the departing segment is clipped, not dropped.
    const data = list.slice(Math.max(0,first-1));
    const max = field==='ram' ? row.total : second ? Math.max(1,...data.flatMap(p=>[p[field]||0,p[second]||0]))*1.15 : 100;
    const width = mini?105:560, height = mini?36:150;
    const attrs = {viewBox:'0 0 '+width+' '+height,preserveAspectRatio:'none'};
    const chart = svg('svg',attrs);
    const viewport = el('div','sm-viewport');
    const layer = el('div','sm-trace');
    const trace = svg('svg',attrs);
    /** @type {HTMLElement[]} */
    const lanes = [];
    layer.append(trace);
    viewport.append(layer);
    const x = (/** @type {SystemReading} */ p) => width-5-(end-p.at)*(width-10)/span;
    const y = (/** @type {number} */ n) => height-5-n/max*(height-10);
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
    if (!mini) {
      for (let i=0;i<=4;i++) chart.append(svg('path',{d:'M0 '+y(max*i/4)+'H'+width,
        stroke:'currentColor',opacity:0.13,'stroke-dasharray':'4 5'}));
      wrap.append(el('span','sm-max',fmt(field,max)));
    }
    for (const k of /** @type {string[]} */ ([field,second].filter(Boolean))) {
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
      for (const points of segments) {
        const d = 'M'+points.map(([a,b])=>a.toFixed(2)+' '+b.toFixed(2)).join('L');
        if (!second) trace.append(svg('path',{d:d+'V'+height+'H'+points[0][0]+'Z',fill:ink,opacity:0.09}));
        trace.append(svg('path',{d,stroke:ink,'stroke-linejoin':'round','stroke-linecap':'round',
          'stroke-width':mini?1.4:2,fill:'none','vector-effect':'non-scaling-stroke'}));
      }
      if (!live) continue;
      if (!delay) {
        // A round cap stays circular in CSS pixels even when the plot's X and Y
        // scales differ. Keep the endpoint in the same coordinates as the trace.
        trace.append(svg('path',{d:'M'+x(row)+' '+y(row[k])+'h0',
          stroke:ink,'stroke-linecap':'round','stroke-width':mini?4:7,'vector-effect':'non-scaling-stroke'}));
        continue;
      }
      // Animating an SVG child repaints its whole <svg> on the main thread
      // every step. A full-height HTML lane moved by a transform stays on the
      // compositor; translateY(%) resolves against the lane, i.e. the plot.
      const lane = el('div','sm-dot-lane');
      const marker = el('span','sm-dot');
      marker.style.cssText = 'left:'+((width-5)/width*100)+'%;top:'+(y(row[k])/height*100)+'%;background:'+ink+
        ';width:'+(mini?4:7)+'px;height:'+(mini?4:7)+'px';
      lane.append(marker);
      lanes.push(lane);
      const shiftY = (/** @type {number} */ units) => 'translateY('+(units/height*100)+'%)';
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
    const stage = el('div','sm-stage');
    stage.append(chart,viewport,...lanes);
    wrap.append(stage);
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
      const plot={layer,animations,start:performance.now(),frame:-1,interval:0,duration,rate};
      driven.add(plot);
      clearTimeout(ticking);
      ticking=setTimeout(advance);
    }
    if (!mini) {
      if (!owner) chartTip(wrap,key,pos=>{
        const at = end+Number(scroll?.currentTime || 0)-(width-5-pos*width)*span/(width-10);
        const near = data.reduce((a,b)=>Math.abs(b.at-at)<Math.abs(a.at-at)?b:a,row);
        if (Math.abs(near.at-at)>Math.max(1300*minutes,local?0:6500)) return;
        return new Date(near.at).toLocaleTimeString()+' · '+fmt(field,near[field])+(second?' / '+fmt(second,near[second]):'');
      });
      const axis = el('div','sm-axis');
      axis.append(el('span','',new Date(end-minutes*60000).toLocaleTimeString()),el('span','',paused?new Date(end).toLocaleTimeString():t('now')));
      wrap.append(axis);
    }
    return wrap;
  }
  return {graph, chartTip};
}
/** @type {any} */ (window).createSystemCharts = createSystemCharts;
