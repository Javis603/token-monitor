// @ts-check
/// <reference lib="es2024.promise" />
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { observeSampler } = require('../helpers/systemWorker');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { registerSystemMonitor } = require('../../src/electron/systemMonitor/register.mts');

test('the default desktop does not load the monitor and toggling it owns a single service', () => {
  const { createDefaultSettings } = require('../../src/electron/settings/defaults.mts');
  const settings = createDefaultSettings({ env: {}, platform: 'darwin', getDefaultDeviceId: () => 'local' });
  assert.equal(settings.systemMonitorEnabled, false);
  const main = require('node:fs').readFileSync(path.resolve(__dirname, '../../src/electron/main.js'), 'utf8');
  /** @type {string[]} */
  const calls = [];
  const sync = require('node:vm').runInNewContext(main.slice(main.indexOf('let systemMonitor ='), main.indexOf('function pushSettingsToRenderer()')) + 'syncSystemBinding', {
    settings, dashboardWindow: null, fetchFromHub() {},
    require(/** @type {string} */ id) {
      calls.push(id);
      return { registerSystemMonitor: () => ({ syncBinding: () => calls.push('sync'), close: () => calls.push('close') }) };
    }
  });
  sync();
  assert.deepEqual(calls, []);
  settings.systemMonitorEnabled = true;
  sync();
  sync();
  settings.systemMonitorEnabled = false;
  sync();
  sync();
  assert.deepEqual(calls, ['./systemMonitor/register.mts', 'electron', 'sync', 'close']);
});

// Keep the Electron test double at the IPC boundary.
function electronFixture() {
  const handlers = new Map();
  const app = Object.assign(new EventEmitter(), { getGPUInfo: async () => ({}) });
  /** @type {{channel:string,payload:{generation:number}|null}[]} */
  const pushes = [];
  const electron = /** @type {typeof import('electron')} */ (/** @type {unknown} */ ({
    app,
    ipcMain: {
      handle: (/** @type {string} */ name, /** @type {Function} */ callback) => handlers.set(name, callback),
      removeHandler: (/** @type {string} */ name) => handlers.delete(name)
    },
    webContents: { getAllWebContents: () => [{
      isDestroyed: () => false,
      getURL: () => pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/edgeDock/index.html')).href,
      send: (/** @type {string} */ channel, /** @type {typeof pushes[number]['payload']} */ payload) => pushes.push({channel,payload})
    }] }
  }));
  return { app, handlers, pushes, electron };
}

test('desktop sharing consent applies only to the Hub and device shown by the control', async t => {
  const { app, handlers, pushes, electron } = electronFixture();
  /** @type {{systemShareTarget?: string|null}} */
  const settings = {};
  /** @type {{url:string|null,secret:string}} */
  const hub = { url: 'https://first.invalid', secret: 'fixture' };
  let deviceId = 'first-device';
  let persist = false;
  let saves = 0;
  let publications = 0;
  const { syncBinding, close } = registerSystemMonitor({
    settings: () => settings,
    save: () => { saves++; return persist; },
    hub: () => hub,
    device: () => deviceId,
    transport: async () => { publications++; return Response.json({ watched: false }); }
  }, electron);
  t.after(() => app.emit('will-quit'));
  const frame = {};
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () =>
    pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/index.html')).href } };
  const prefs = () => handlers.get('system:read')(event, { prefs: true });
  /** @param {boolean} share @param {string|null} target */
  const setShare = (share, target) => handlers.get('system:set-share')(event, share, target);

  const original = await prefs();
  assert.equal(typeof original.shareTarget, 'string');
  assert.equal((await prefs()).generation, original.generation);
  hub.url = 'https://second.invalid';
  syncBinding();
  const hubGeneration = (await prefs()).generation;
  assert.deepEqual(pushes, [{ channel: 'system:prefs', payload: await prefs() }]);
  syncBinding();
  assert.equal(pushes.length, 1, 'ordinary settings publications do not refresh the Dock');
  assert.ok(hubGeneration > original.generation);
  const switchedHub = setShare(true, original.shareTarget);
  assert.equal(switchedHub.share, false);
  assert.notEqual(switchedHub.shareTarget, original.shareTarget);
  deviceId = 'second-device';
  const deviceGeneration = (await prefs()).generation;
  assert.ok(deviceGeneration > hubGeneration);
  syncBinding();
  assert.equal(pushes.at(-1)?.payload?.generation, deviceGeneration, 'an intervening read does not consume the change');
  const switchedDevice = setShare(true, switchedHub.shareTarget);
  assert.equal(switchedDevice.share, false);
  assert.notEqual(switchedDevice.shareTarget, switchedHub.shareTarget);
  assert.equal(saves, 0);

  assert.equal(setShare(true, switchedDevice.shareTarget).share, false, 'a failed save does not leave consent enabled');
  assert.equal((await prefs()).share, false);
  assert.equal(publications, 0);

  const started = observeSampler(t);
  const oldSnapshot = handlers.get('system:read')(event, { needIo: false });
  hub.secret = 'replacement-secret';
  await assert.rejects(oldSnapshot, /system binding changed/);
  syncBinding();

  const secretGeneration = (await prefs()).generation;
  assert.ok(secretGeneration > deviceGeneration);
  assert.equal(pushes.at(-1)?.payload?.generation, secretGeneration);
  persist = true;
  assert.equal(setShare(true, switchedDevice.shareTarget).share, true);
  assert.equal(settings.systemShareTarget, switchedDevice.shareTarget);
  assert.equal((await prefs()).generation, secretGeneration, 'consent alone keeps the same readings');

  const previousUrl = hub.url;
  hub.url = null;
  const disconnected = await prefs();
  assert.equal(disconnected.shareTarget, null);
  assert.equal(disconnected.share, false);
  assert.equal(disconnected.hasSavedApproval, true);
  const revoked = setShare(false, disconnected.shareTarget);
  assert.equal(revoked.share, false);
  assert.equal(revoked.hasSavedApproval, false);
  assert.equal(settings.systemShareTarget, null, 'revocation clears approval while no Hub is configured');

  hub.url = previousUrl;
  assert.equal((await prefs()).share, false, 'reconnecting does not resume revoked sharing');

  const { exited } = await started;
  close();
  await exited;
  assert.equal(handlers.size, 0);
  assert.equal(app.listenerCount('will-quit'), 0);
  assert.deepEqual(pushes.at(-1), { channel: 'system:prefs', payload: null });
});

for (const change of ['revoke', 'rebind', 'close']) {
  test(`a queued system upload cannot leave after ${change}`, async t => {
    const { createProxyReadyFetch } = require('../../src/electron/networkProxy');
    const { createMonitor } = require('../../src/shared/system/monitor');
    const config = { deviceId: 'local', url: 'https://hub.invalid', secret: 'fixture', share: true };
    const proxy = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    /** @type {string[]} */
    const sent = [];
    const transport = createProxyReadyFetch(async (/** @type {string} */ url, /** @type {{method:string}} */ init) => {
      sent.push(init.method);
      return Response.json({ devices: [] });
    }, () => { waiting.resolve(undefined); return proxy.promise; });
    const { createSampler } = require('../../src/shared/system/sampler');
    const monitor = createMonitor(() => config, transport, () => createSampler({ counters: () => ({ram:50}) }));
    t.after(() => monitor.close());
    monitor.configure();
    await waiting.promise;
    await monitor.snapshot(false, true); // A fleet GET shares the proxy wait.
    if (change === 'close') monitor.close();
    else if (change === 'rebind') {
      config.deviceId = 'other';
      monitor.currentGeneration();
    } else {
      config.share = false;
      monitor.configure();
    }
    proxy.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, change === 'revoke' ? ['GET'] : []);
    if (change === 'revoke') {
      assert.equal((await monitor.snapshot()).failed, false);
      config.share = true;
      monitor.configure();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(sent, ['GET', 'PUT']);
    }
  });
}

/** @param {import('node:test').TestContext} t */
function dashboardFixture(t) {
  const { app, handlers, electron } = electronFixture();
  const { close } = registerSystemMonitor({
    settings: () => ({}), hub: () => ({url: null, secret: ''}), device: () => 'local',
    save: () => false, transport: async () => assert.fail('unexpected network request')
  }, electron);
  const frame = {};
  const url = pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/dashboard/dashboard.html')).href;
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () => url } };
  t.after(() => app.emit('will-quit'));
  return { close, read: (/** @type {{deviceInfo?:boolean,rank?:boolean,storageOnly?:boolean}} */ request = { deviceInfo: true }) => handlers.get('system:read')(event, request) };
}

test('Fleet activity uses device-owned session rows and expires without another stats push', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 15, 12) });
  const { app, handlers, electron } = electronFixture();
  const frame = {};
  const dockUrl = pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/edgeDock/index.html')).href;
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () => dockUrl } };
  const lastUsedAt = new Date().toISOString();
  const stats = {
    localDeviceId: 'local',
    devices: ['local', 'peer'].map(deviceId => ({ deviceId, updatedAt: lastUsedAt })),
    periods: { today: { sessions: {
      'claude:peer': { client: 'claude', sessionId: 'peer', sourceDevice: { deviceId: 'peer' },
        lastUsedAt: new Date(Date.now() - 599500).toISOString() },
      'claude:ambiguous': { client: 'claude', sessionId: 'ambiguous', sourceDevice: { ambiguous: true }, lastUsedAt },
      'claude:unowned': { client: 'claude', sessionId: 'unowned', lastUsedAt }
    } } },
    nativeSessions: { today: { 'codex:local': { client: 'codex', sessionId: 'local', lastUsedAt, waitingForInput: true } } }
  };
  let statsReads = 0;
  registerSystemMonitor({
    settings: () => ({ hubMode: 'client' }), hub: () => ({ url: 'https://hub.invalid', secret: 'fixture' }), device: () => 'local',
    save: () => false,
    transport: async () => Response.json({ devices: ['peer', 'system-only'].map(deviceId => ({ deviceId, ageMs: 0, ram: 1, total: 4 })) }),
    fleetStats: () => { statsReads++; return stats; }
  }, electron);
  t.after(() => app.emit('will-quit'));
  const read = (fleetActivity = false) => handlers.get('system:read')(event, { fleet: true, needIo: false, fleetActivity });
  assert.equal((await read()).activeSessionsByDevice, undefined);
  assert.equal(statsReads, 0);
  assert.deepEqual((await read(true)).activeSessionsByDevice, { local: 1, peer: 1 });
  t.mock.timers.tick(501);
  assert.deepEqual((await read(true)).activeSessionsByDevice, { local: 1, peer: 0 });
});

test('Fleet activity counts a retained session as soon as its idle lease expires', async t => {
  const now = Date.UTC(2026, 11, 15, 0, 0, 20);
  t.mock.timers.enable({ apis: ['Date'], now });
  const { app, handlers, electron } = electronFixture();
  const frame = {};
  const dockUrl = pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/edgeDock/index.html')).href;
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () => dockUrl } };
  const stats = {
    localDeviceId: 'local',
    devices: [{ deviceId: 'local', updatedAt: new Date(now).toISOString() }],
    periods: { today: { sessions: {} }, month: { sessions: {
      'claude:retained': {
        client: 'claude', sessionId: 'retained', sourceDevice: { deviceId: 'local' },
        lastUsedAt: new Date(now - 40000).toISOString(),
        liveActivity: { state: 'idle', observedAt: new Date(now - 29500).toISOString() }
      }
    } } }
  };
  registerSystemMonitor({
    settings: () => ({ hubMode: 'local' }), hub: () => ({ url: null, secret: '' }), device: () => 'local',
    save: () => false, transport: async () => assert.fail('unexpected network request'), fleetStats: () => stats
  }, electron);
  t.after(() => app.emit('will-quit'));
  const read = () => handlers.get('system:read')(event, { fleet: true, needIo: false, fleetActivity: true });
  assert.deepEqual((await read()).activeSessionsByDevice, { local: 0 });
  t.mock.timers.tick(500);
  assert.deepEqual((await read()).activeSessionsByDevice, { local: 1 });
});

test('storage-only reads use the volume cache without starting a worker', async t => {
  const storage = require('../../src/shared/system/storage');
  const capacity = { total: 1000e9, free: 320e9 };
  const result = { storage: capacity, refreshAfterMs: 12000 };
  t.mock.method(storage, 'poll', () => result);
  const { read } = dashboardFixture(t);
  const onWorker = () => assert.fail('storage started a sampler');
  process.on('worker', onWorker);
  t.after(() => process.off('worker', onWorker));
  assert.deepEqual(await read({ storageOnly: true }), result);
});

test('disabling the monitor cancels a device-only read and stops its worker', async t => {
  const { read, close } = dashboardFixture(t);
  const started = observeSampler(t);
  const pending = read();
  const { exited } = await started;
  close();
  await Promise.all([assert.rejects(pending, /sampler closed/), exited]);
});

test('disabling the monitor suppresses a late device reply after discovery', async t => {
  // A missing OS release would trigger a fresh worker request instead of a cached read.
  const { Worker } = require('node:worker_threads');
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, 'postMessage', /** @this {import('node:worker_threads').Worker} @param {{method:string,id:number}|null} message */ function (message) {
    if (message?.method === 'release') {
      return queueMicrotask(() => this.emit('message', { id: message.id, result: { system: 'Test OS' } }));
    }
    return post.call(this, message);
  });
  const { read, close } = dashboardFixture(t);
  const started = observeSampler(t);
  const first = await read();
  const { exited } = await started;
  const pending = read();
  close();
  const reply = await pending.finally(() => exited);
  assert.ok(first.memory > 0);
  assert.ok(!('storage' in first));
  assert.equal(reply, null);
});

test('a stalled sensor read leaves Dashboard counters and process details available', {
  skip: process.platform === 'darwin' && process.arch !== 'arm64'
}, async t => {
  const { Worker } = require('node:worker_threads');
  const { read, close } = dashboardFixture(t);
  const post = Worker.prototype.postMessage;
  const otherWorkers = new Set();
  let sensor;
  t.mock.method(Worker.prototype, 'postMessage', /** @this {import('node:worker_threads').Worker} @param {{method:string,id:number}|null} message */ function (message) {
    if (message === null) {
      sensor = this;
      return; // Leave the sensor request unanswered.
    }
    if (message?.method) otherWorkers.add(this);
    return post.call(this, message);
  });
  const snapshot = await read({ rank: true });
  assert.ok(sensor && !otherWorkers.has(sensor), 'sensors have their own worker');
  assert.equal(snapshot.sensors, null);
  assert.ok(snapshot.local.total > 0);
  assert.ok(snapshot.processes.length > 0);
  assert.ok((await read()).memory > 0);
  assert.equal(otherWorkers.has(sensor), false);
  close();
});
