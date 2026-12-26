// @ts-check
'use strict';

// Shared by the System monitor scripts, which load as classic scripts.
/**
 * A reading arrives over IPC or from the Hub; any measured field may be missing.
 * @typedef {{deviceId:string, at:number, total:number, ram:number, [field:string]:any}} SystemReading
 * @typedef {{pid:number, name:string, icon?:string, value:number}} SystemTask
 * @typedef {{local:SystemReading|null, localDeviceId:string, remote:SystemReading[], history:SystemReading[],
 *   top:Record<string,SystemTask[]>, sensors?:Record<string,any>|null, generation:number,
 *   failed:boolean, share:boolean, connected:boolean, shareTarget?:string|null, hasSavedApproval?:boolean, processes?:any[], revision?:number,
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
  // Hold the animations paused and advance them from one timer, about one
  // device pixel per step (2–30 Hz), so the compositor idles between steps.
  /** @type {Set<{animation:Animation, travel:number, axis:'x'|'y', start:number, hz:number}>} */
  const driven = new Set();
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let ticking;
  /** @param {Animation} animation @param {number} travel @param {'x'|'y'} axis */
  function drive(animation,travel,axis) {
    animation.pause();
    driven.add({animation,travel,axis,start:performance.now(),hz:0});
    if (!ticking) ticking = setTimeout(advance);
    return animation;
  }
  function advance() {
    ticking = undefined;
    const now = performance.now();
    let hz = 0;
    for (const item of driven) {
      const {animation} = item, target = /** @type {KeyframeEffect|null} */ (animation.effect)?.target;
      const duration = Number(animation.effect?.getTiming().duration);
      // A hidden or paused surface keeps its frame; the next reading redraws it.
      if (animation.playState==='idle' || !target?.isConnected || !moving()) { driven.delete(item); continue; }
      if (!item.hz) {
        const pixels = item.travel*(item.axis==='x'?target.clientWidth:target.clientHeight)*devicePixelRatio;
        item.hz = Math.min(30,Math.max(2,Math.ceil(pixels*1000/duration)));
      }
      if (now-item.start>=duration) {
        // Settle on the last frame; a paused animation would stay live.
        animation.finish();
        driven.delete(item);
        continue;
      }
      animation.currentTime = now-item.start;
      hz = Math.max(hz,item.hz);
    }
    if (driven.size) ticking = setTimeout(advance,1000/hz);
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
    if (duration>0) {
      layer.style.transformOrigin=(width-5)/width*100+'% 50%';
      const times=[0,duration];
      if (spanAt(duration)!==span) {
        for (const boundary of [10000-available,range-available]) {
          if (boundary>0 && boundary<duration) times.push(boundary);
        }
        times.sort((a,b)=>a-b);
      }
      scroll=drive(layer.animate(times.map(motion),{duration,fill:'forwards'}),(width-10)/width*duration/span,'x');
    }
    if (!mini) {
      for (let i=0;i<=4;i++) chart.append(svg('path',{d:'M0 '+y(max*i/4)+'H'+width,
        stroke:'currentColor',opacity:0.13,'stroke-dasharray':'4 5'}));
      wrap.append(el('span','sm-max',fmt(field,max)));
    }
    for (const k of /** @type {string[]} */ ([field,second].filter(Boolean))) {
      const ink = k===field?color:'#ee91c9';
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
        drive(lane.animate(frames,{duration:row.at-end,fill:'forwards'}),travel,'y');
      }
    }
    const stage = el('div','sm-stage');
    stage.append(chart,viewport,...lanes);
    wrap.append(stage);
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
