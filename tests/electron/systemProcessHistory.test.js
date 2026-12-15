// @ts-check
'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { create } = require('../../src/electron/renderer/systemMonitor/processHistory.js');
const { registerSystemMonitor } = require('../../src/electron/systemMonitor/register.mts');
const { geometry } = require('../../src/electron/systemMonitor/hover.mts');

test('desktop system monitor registration and hover geometry load synchronously', () => {
  assert.equal(typeof registerSystemMonitor, 'function');
  const plot = { x: 0, y: 0, w: 280, h: 75, duration: 1000,
    lines: [{ ink: '#71dfbd', points: [[20, 10]], live: true, area: false }] };
  assert.deepEqual(Array.from(geometry(plot)?.points ?? []), [10, 5]);
  assert.equal(geometry({ ...plot, duration: -1 }), undefined);
});

const row = {pid:42, name:'Example', start:1, ram:100, cpu:0, read:null, write:23};
test('process history keeps app and PID series separate and drops reused or exited processes', () => {
  const h = create();
  h.record(3000,[row],[{...row,ram:340}]);
  assert.equal(h.points(row,true,'ram',0)[0].value,340);
  assert.equal(h.points(row,false,'ram',0)[0].value,100);
  assert.equal(h.points(row,false,'cpu',0)[0].value,0);
  assert.ok(Number.isNaN(h.points(row,false,'read',0)[0].value));
  const other = {...row,start:2};
  h.record(6000,[other],[]);
  assert.deepEqual(h.points(row,false,'ram',0),[]);
  assert.deepEqual(h.points(row,true,'ram',0),[]);
  h.clear();
  assert.deepEqual(h.points(other,false,'ram',0),[]);
});

test('bounded history wraps in timestamp order, even for a late arrival', () => {
  const h = create();
  for (let i=0;i<700;i++) h.record(i*3000,i<17?[]:[{...row,write:i}],[]);
  const points=h.points(row,false,'write',0);
  assert.equal(points.length,320);
  assert.equal(points[0].value,380);
  assert.ok(points.every(p=>p.at===p.value*3000));
  assert.equal(h.points(row,false,'write',698*3000).length,2);
});

test('chart tips use the Dashboard glass surface and readable foreground', () => {
  const { readFileSync } = require('node:fs');
  const { resolve } = require('node:path');
  const renderer = resolve(__dirname, '../../src/electron/renderer');
  const css = readFileSync(resolve(renderer, 'styles.css'), 'utf8');
  const tip = css.match(/\.sm-tip,[^{]*\.dash-tooltip\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(tip, /color:\s*var\(--text\)/);
  assert.match(tip, /rgba\(var\(--glass-rgb\)/);
  const local = readFileSync(resolve(renderer, 'systemMonitor/index.css'), 'utf8');
  assert.doesNotMatch(local, /\.sm-tip\s*\{[^}]*(?:background|color)\s*:/);
});
