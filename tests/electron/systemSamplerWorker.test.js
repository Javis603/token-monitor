// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { samplerClient } = require('../../src/electron/systemMonitor/samplerClient.mts');
const { sensorReader } = require('../../src/electron/systemMonitor/sensors.mts');

test('the sampler worker reads, ranks and groups processes off the calling thread', async () => {
  const client = samplerClient();
  const started = once(process, 'worker');
  /** @type {string[]} */
  const order = [];
  try {
    const first = await client.sample();
    const [worker] = await started;
    worker.once('exit', () => order.push('exit'));
    assert.ok(first.total > 0);
    await client.rank();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(typeof (await client.rank()).cpu, 'object');
    const table = await client.table();
    assert.ok(table.rows.length > 0);
    assert.ok(table.rows.every(row => Number.isInteger(row.group) && typeof row.app === 'string'));
  } finally {
    client.close();
  }
  // A closed client starts a new worker for the next call rather than hanging,
  // and that worker has no process table until it ranks.
  try {
    process.once('worker', () => order.push('start'));
    const cancelled = client.sample();
    client.close();
    await assert.rejects(cancelled, /sampler closed/);
    assert.ok((await client.sample()).total > 0);
    assert.deepEqual(order, ['exit', 'start']);
    await assert.rejects(client.table(), /no ranking/);
  } finally { client.close(); }
});

test('the sampler worker exits once nothing has read for the idle period', async () => {
  // Each read restarts the idle period when it is requested, so the checks
  // count from request starts, and the exit itself is awaited, not timed.
  const idleMs = 400;
  let idled = 0;
  /** @type {() => void} */
  let exited = () => {};
  const exit = new Promise(resolve => { exited = () => resolve(undefined); });
  const client = samplerClient({ idleMs, onIdle: () => { idled++; exited(); } });
  const until = (/** @type {number} */ at) => new Promise(resolve => setTimeout(resolve, Math.max(0, at - performance.now())));
  try {
    assert.ok((await client.sample()).total > 0); // includes worker startup
    let asked = performance.now();
    await client.sample();
    await until(asked + idleMs * 0.6);
    asked = performance.now();
    await client.sample();
    await until(asked + idleMs * 0.6);
    assert.equal(idled, 0, 'each read restarts the idle period');
    await exit;
    assert.equal(idled, 1);
    // The next read starts a fresh worker, which has no ranking yet.
    assert.ok((await client.sample()).total > 0);
    await assert.rejects(client.table(), /no ranking/);
  } finally { client.close(); }
});

test('a stalled sampler releases all readers even when another surface asks for data', async t => {
  const client = samplerClient();
  const replacement = samplerClient();
  try {
    // Keep startup and replacement on real timers. Only stall the two reads.
    const started = once(process, 'worker');
    await client.sample();
    const [worker] = await started;
    worker.ref();
    const exited = once(worker, 'exit');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = client.sample();
    t.mock.timers.tick(9000);
    const second = client.rank();
    t.mock.timers.tick(1000);
    await Promise.all([assert.rejects(first, /timed out/), assert.rejects(second, /timed out/)]);
    client.close();
    await assert.rejects(replacement.sample(), /still stopping/);
    await exited;
    t.mock.timers.reset();
    assert.ok((await replacement.sample()).total > 0);
  } finally { client.close(); replacement.close(); }
});

test('the sampler worker forwards the optional IO-read flag', async () => {
  const client = samplerClient();
  try {
    assert.ok((await client.sample(undefined, false)).total > 0);
  } finally { client.close(); }
});

test('a replacement waits for sampler cleanup that outlives the termination deadline', async t => {
  const client = samplerClient();
  const started = once(process, 'worker');
  try {
    await client.sample();
    const [worker] = await started;
    worker.ref();
    const exited = once(worker, 'exit');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    client.close();
    const reopening = client.sample();
    t.mock.timers.tick(2000);
    await assert.rejects(reopening, /still stopping/);
    await assert.rejects(client.sample(), /still stopping/);
    await exited;
    t.mock.timers.reset();
    assert.ok((await client.sample()).total > 0);
  } finally { client.close(); }
});

test('reopening Apple sensors waits for the previous worker to exit', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64'
}, async t => {
  const first = sensorReader();
  const second = sensorReader();
  const started = once(process, 'worker');
  first();
  const [worker] = await started;
  worker.ref();
  // The native interfaces may be unavailable. Only thread lifetime matters here.
  const exited = new Promise(resolve => worker.once('exit', resolve));
  const restarts = t.mock.fn();
  process.on('worker', restarts);
  t.after(() => { process.off('worker', restarts); first.close(); second.close(); });
  first.close();
  assert.equal(second(), null);
  await exited;
  assert.equal(restarts.mock.callCount(), 0);
  second();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restarts.mock.callCount(), 1);
});

test('an icon deadline leaves numeric reads and the current ranking intact', async t => {
  const client = samplerClient();
  try {
    await client.sample();
    await client.rank();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const icons = client.iconKeys([{pid:process.pid}]);
    t.mock.timers.tick(100);
    const next = client.sample();
    // Advance past the icon deadline before the worker can reply.
    t.mock.timers.tick(9900);
    t.mock.timers.reset();
    await assert.rejects(icons, /timed out/);
    assert.ok((await next).total > 0);
    assert.ok((await client.table()).rows.length);
  } finally { client.close(); }
});

test('native identity work is lazy and independent of the numeric sampler', {
  skip: process.platform !== 'darwin' && process.platform !== 'win32'
}, async t => {
  const client = samplerClient();
  const started = t.mock.fn();
  process.on('worker', started);
  t.after(() => { process.off('worker', started); client.close(); });
  await client.sample();
  await client.rank();
  assert.equal(started.mock.callCount(), 1);
  const hardware = await client.hardware();
  assert.ok(hardware.memory > 0);
  const {rows} = await client.table();
  const self = rows.find(row => row.pid === process.pid);
  assert.ok(self && self.start !== undefined);
  const [key, reused] = await client.iconKeys([self, {...self, start:self.start - 1}]);
  if (process.platform === 'win32') assert.ok(key, 'the current executable is accessible');
  assert.equal(reused, undefined, 'a reused PID must not inherit the new executable');
  assert.equal(started.mock.callCount(), 2);
  const metadata = started.mock.calls[1].arguments[0];
  await metadata.terminate();
  assert.ok((await client.sample()).total > 0);
  assert.equal(started.mock.callCount(), 2, 'losing names did not restart counters');
  assert.ok((await client.table()).rows.length, 'the existing ranking is still usable');
  const replacement = started.mock.calls[2].arguments[0];
  replacement.ref();
  const exited = once(replacement, 'exit');
  client.stopRanking();
  await exited;
  assert.ok((await client.sample()).total > 0);
  assert.equal(started.mock.callCount(), 3, 'ending ranking releases only the identity worker');
});

test('a stalled native sensor read cannot stop the counter worker', {
  skip: process.platform !== 'darwin' && process.platform !== 'win32'
}, async t => {
  const client = samplerClient();
  const started = t.mock.fn();
  process.on('worker', started);
  t.after(() => { process.off('worker', started); client.close(); });
  await client.sample();
  await client.hardware();
  const metadata = started.mock.calls[1].arguments[0];
  const blocked = t.mock.method(metadata, 'postMessage', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sensors = client.sensors();
  t.mock.timers.tick(10000);
  t.mock.timers.reset();
  blocked.mock.restore();
  await assert.rejects(sensors, /timed out/);
  assert.equal(blocked.mock.calls[0]?.arguments[0].method, 'sensors');
  await assert.rejects(client.sensors(), /metadata busy/);
  assert.ok((await client.sample()).total > 0);
  assert.equal(started.mock.callCount(), 2, 'neither worker restarted');
});
