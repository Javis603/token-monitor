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
  const calls = [];
  const sync = require('node:vm').runInNewContext(main.slice(main.indexOf('let systemMonitor ='), main.indexOf('function pushSettingsToRenderer()')) + 'syncSystemBinding', {
    settings, dashboardWindow: null, fetchFromHub() {},
    require(id) {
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

test('desktop sharing consent applies only to the Hub and device shown by the control', async t => {
  const handlers = new Map();
  const app = new EventEmitter();
  const settings = {};
  const hub = { url: 'https://first.invalid', secret: 'fixture' };
  let deviceId = 'first-device';
  let persist = false;
  let saves = 0;
  let publications = 0;
  const pushes = [];
  const dock = {
    isDestroyed: () => false,
    getURL: () => pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/edgeDock/index.html')).href,
    send: (channel, payload) => pushes.push({ channel, payload })
  };
  const { syncBinding, close } = registerSystemMonitor({
    settings: () => settings,
    save: () => { saves++; return persist; },
    hub: () => hub,
    device: () => deviceId,
    transport: async () => { publications++; return Response.json({ watched: false }); }
  }, {
    app,
    ipcMain: { handle: (name, callback) => handlers.set(name, callback), removeHandler: name => handlers.delete(name) },
    webContents: { getAllWebContents: () => [dock] }
  });
  t.after(() => app.emit('will-quit'));
  const frame = {};
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () =>
    pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/index.html')).href } };
  const prefs = () => handlers.get('system:read')(event, { prefs: true });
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
  assert.equal(pushes.at(-1).payload.generation, deviceGeneration, 'an intervening read does not consume the change');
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
  assert.equal(pushes.at(-1).payload.generation, secretGeneration);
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

  for (const [url, warn] of [
    ['http://192.168.1.5:17321', true], ['http://127.example.org', true], ['http://[fd00::1]', true],
    ['https://second.invalid', false], ['http://localhost:17321', false], ['http://127.0.0.2', false],
    ['http://[::1]', false], ['http://[::ffff:127.0.0.1]', false]
  ]) {
    hub.url = url;
    syncBinding();
    assert.equal(pushes.at(-1).payload.insecureHub, warn, url);
    assert.equal((await prefs()).insecureHub, warn, url);
  }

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
    const sent = [];
    const transport = createProxyReadyFetch(async (url, init) => {
      sent.push(init.method);
      return Response.json({ devices: [] });
    }, () => { waiting.resolve(); return proxy.promise; });
    const monitor = createMonitor(() => config, transport, () => ({
      sample: () => ({ total: 100, ram: 50 }), close() {}
    }));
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
    proxy.resolve();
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

function dashboardFixture(t) {
  const handlers = new Map();
  const app = new EventEmitter();
  app.getGPUInfo = async () => ({});
  const { close } = registerSystemMonitor({
    settings: () => ({}), hub: () => ({url: null, secret: ''}), device: () => 'local'
  }, {
    app,
    ipcMain: { handle: (name, callback) => handlers.set(name, callback), removeHandler: name => handlers.delete(name) },
    webContents: { getAllWebContents: () => [] }
  });
  const frame = {};
  const url = pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/dashboard/dashboard.html')).href;
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () => url } };
  t.after(() => app.emit('will-quit'));
  return { close, read: (request = { deviceInfo: true }) => handlers.get('system:read')(event, request) };
}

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
  t.mock.method(Worker.prototype, 'postMessage', function (message, ...args) {
    if (message?.method === 'release') {
      return queueMicrotask(() => this.emit('message', { id: message.id, result: { system: 'Test OS' } }));
    }
    return post.call(this, message, ...args);
  });
  const { read, close } = dashboardFixture(t);
  const started = observeSampler(t);
  const first = await read();
  const { exited } = await started;
  const pending = read();
  close();
  const reply = await pending.finally(() => exited);
  assert.ok(first.memory > 0);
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
  t.mock.method(Worker.prototype, 'postMessage', function (message, ...args) {
    if (message === null) {
      sensor = this;
      return; // Leave the sensor request unanswered.
    }
    if (message?.method) otherWorkers.add(this);
    return post.call(this, message, ...args);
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
