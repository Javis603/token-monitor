// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPressure, psiAverage } = require('../../src/shared/system/pressure');
const { reading } = require('../../src/shared/system/readings');

test('memory follows the OS grade or Linux PSI, and leaves a level only well below it', () => {
  const next = createPressure(4);
  assert.equal(next({ memoryLevel: 1 }, 20).ramPressure, 1);
  assert.equal(next({ memoryLevel: 2 }, 20).ramPressure, 2);
  assert.equal(next({}, 20).ramPressure, null);
  const linux = createPressure(4);
  assert.equal(linux({ memorySome: 12, memoryFull: 0 }, 20).ramPressure, 1);
  assert.equal(linux({ memorySome: 5, memoryFull: 0 }, 20).ramPressure, 1, 'held above 40% of the threshold');
  assert.equal(linux({ memorySome: 3, memoryFull: 0 }, 20).ramPressure, 0);
  assert.equal(linux({ memorySome: 0, memoryFull: 11 }, 20).ramPressure, 2);
});

test('waiting work is CPU pressure only while the CPUs are nearly all busy', () => {
  const next = createPressure(4);
  assert.equal(next({ cpuSome: 30 }, 50).cpuPressure, 0, 'busy machine with idle headroom');
  assert.equal(next({ cpuSome: 30 }, 95).cpuPressure, 1);
  assert.equal(next({ cpuSome: 70 }, 95).cpuPressure, 2);
  assert.equal(next({ cpuSome: 70 }, 80).cpuPressure, 2, 'held until idle reaches 25%');
  assert.equal(next({ cpuSome: 70 }, 70).cpuPressure, 0);
  assert.equal(next({ cpuSome: 70 }, null).cpuPressure, null);
});

test('the Windows ready queue is read only while the CPUs are busy and averaged over a minute', () => {
  const next = createPressure(4);
  let reads = 0;
  const queue = (/** @type {number} */ n) => () => { reads++; return n; };
  assert.equal(next({ queue: queue(10) }, 50, 0).cpuPressure, 0);
  assert.equal(reads, 0, 'an idle machine pays nothing for the queue');
  assert.equal(next({ queue: queue(10) }, 99, 0).cpuPressure, 2, 'the first reading seeds the average');
  // One quiet second barely moves a one-minute average.
  assert.equal(next({ queue: queue(0) }, 99, 1000).cpuPressure, 2);
  assert.equal(next({ queue: () => undefined }, 99, 2000).cpuPressure, 2, 'no reading due keeps the average');
  assert.equal(next({ queue: queue(0) }, 99, 300000).cpuPressure, 0);
});

test('PSI averages are parsed per line and window', () => {
  const text = 'some avg10=1.50 avg60=27.25 avg300=3.00 total=1\nfull avg10=0.00 avg60=0.10 avg300=0.00 total=2';
  assert.equal(psiAverage(text, 'some', 'avg60'), 27.25);
  assert.equal(psiAverage(text, 'full', 'avg10'), 0);
  assert.equal(psiAverage('', 'some', 'avg10'), undefined);
});

test('Hub readings keep known pressure levels and drop others without rejecting the reading', () => {
  const base = { deviceId: 'a', total: 10, ram: 5 };
  assert.deepEqual(reading({ ...base, cpuPressure: 2, ramPressure: 0 }), { ...reading(base), cpuPressure: 2, ramPressure: 0 });
  assert.deepEqual(reading({ ...base, cpuPressure: 3, ramPressure: 'high' }), reading(base));
});
