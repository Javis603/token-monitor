import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const directory = path.join(import.meta.dirname, '../../../native/macos/SystemMonitor');
const interval = 1000 / 30;

function loadPlot() {
  const lib = require('koffi').load(path.join(directory, 'hover.dylib'));
  return {
    start: lib.func('int startPlot(void*,const char*)'),
    set: lib.func('void setPlot(double,double,double,double,void*,int,void*,int)'),
    draw: lib.func('int drawPlot(float)'),
    hide: lib.func('void hidePlot()'),
  };
}

type Plot = {
  x:number; y:number; w:number; h:number; duration:number;
  lines:{points:number[][]; ink:string; area:boolean; live:boolean}[];
};

export function geometry(data: Plot) {
  const {x,y,w,h,lines,duration} = data;
  if (![x,y,w,h,duration].every(Number.isFinite) || Math.abs(x)>2048 || Math.abs(y)>2048 ||
      w<10 || w>1536 || h<4 || h>512 || duration<=0 || duration>3500 ||
      !Array.isArray(lines) || !lines.length || lines.length>32) return;
  const attrs = [], points = [];
  const left = w*5/560;
  for (const line of lines) {
    if (!Array.isArray(line?.points) || !line.points.length || line.points.length>128 ||
        typeof line.ink!=='string' || !/^#[0-9a-f]{6}$/i.test(line.ink)) return;
    const rgb = [1,3,5].map(i=>parseInt(line.ink.slice(i,i+2),16)/255);
    attrs.push(left,w-left,0,h,...rgb,(w-2*left)/60000,0,duration,line.points.length,
      Number(line.area===true),0,Number(line.live===true),points.length/2,0);
    for (const point of line.points) {
      if (!Array.isArray(point) || point.length!==2 || !point.every(Number.isFinite) ||
          Math.abs(point[0])>10000 || Math.abs(point[1])>10000) return;
      points.push(point[0]*w/560,point[1]*h/150);
    }
  }
  return {x,y,w,h,duration,attrs:new Float32Array(attrs),points:new Float32Array(points)};
}

export function registerHover(page: (url:string)=>string, {app, BrowserWindow, ipcMain}: typeof import('electron')) {
  const dock = path.join(import.meta.dirname,'../renderer','edgeDock','index.html');
  let plot: ReturnType<typeof loadPlot> | undefined;
  let owner: Electron.BrowserWindow | null = null;
  let timer: NodeJS.Timeout | undefined;
  let start = 0, end = 0, next = 0, unavailable = app.isPackaged || process.platform!=='darwin';
  function stop() {
    clearTimeout(timer);
    timer = undefined;
    plot?.hide();
  }
  function release() {
    stop();
    owner?.off('hide',stop);
    owner?.off('closed',release);
    owner = null;
  }
  function frame() {
    const now = performance.now();
    timer = undefined;
    if (!owner?.isVisible() || !plot) return stop();
    plot.draw(now-start);
    if (now>=end) return;
    next += interval;
    if (next<now) next = now+interval;
    timer = setTimeout(frame, Math.max(1,Math.round(next-performance.now())));
  }
  ipcMain.handle('system:hover', (event,data)=>{
    const url = event.sender.getURL();
    if (unavailable || event.senderFrame!==event.sender.mainFrame || page(url)!==dock ||
        new URL(url).searchParams.get('surface')!=='bubble') return false;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return false;
    const g = data && geometry(data);
    if (!g || !win.isVisible() || event.sender.getZoomFactor()!==1) {
      if (owner===win) stop();
      return false;
    }
    try {
      plot ??= loadPlot();
      if (owner!==win) {
        release();
        if (plot.start(win.getNativeWindowHandle().readBigUInt64LE(),path.join(directory,'lines.metal'))!==1) {
          unavailable = true;
          return false;
        }
        owner = win;
        win.on('hide',stop);
        win.once('closed',release);
      }
      plot.set(g.x,g.y,g.w,g.h,g.attrs,g.attrs.length/16,g.points,g.points.length/2);
      start = performance.now();
      end = start+g.duration;
      if (!timer) { next=start; frame(); }
      return true;
    } catch {
      unavailable = true;
      release();
      return false;
    }
  });
  app.once('will-quit',release);
}
