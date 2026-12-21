'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { registerSystemMonitor } = require('../../src/electron/systemMonitor/register.mts');

test('desktop sharing consent applies only to the Hub and device shown by the control', async t => {
  const handlers = new Map();
  const app = new EventEmitter();
  const settings = {};
  const hub = { url: 'https://first.invalid', secret: 'fixture' };
  let deviceId = 'first-device';
  let persist = false;
  let saves = 0;
  let publications = 0;
  registerSystemMonitor({
    settings: () => settings,
    save: () => { saves++; return persist; },
    hub: () => hub,
    device: () => deviceId,
    transport: async () => { publications++; return Response.json({ watched: false }); }
  }, {
    app,
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    webContents: { getAllWebContents: () => [] }
  });
  t.after(() => app.emit('will-quit'));
  const frame = {};
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () =>
    pathToFileURL(path.resolve(__dirname, '../../src/electron/renderer/index.html')).href } };
  const prefs = () => handlers.get('system:read')(event, { prefs: true });
  const setShare = (share, target) => handlers.get('system:set-share')(event, share, target);

  const original = await prefs();
  assert.equal(typeof original.shareTarget, 'string');
  hub.url = 'https://second.invalid';
  const switchedHub = setShare(true, original.shareTarget);
  assert.equal(switchedHub.share, false);
  assert.notEqual(switchedHub.shareTarget, original.shareTarget);
  deviceId = 'second-device';
  const switchedDevice = setShare(true, switchedHub.shareTarget);
  assert.equal(switchedDevice.share, false);
  assert.notEqual(switchedDevice.shareTarget, switchedHub.shareTarget);
  assert.equal(saves, 0);

  assert.equal(setShare(true, switchedDevice.shareTarget).share, false, 'a failed save does not leave consent enabled');
  assert.equal((await prefs()).share, false);
  assert.equal(publications, 0);

  const oldSnapshot = handlers.get('system:read')(event, { needIo: false });
  hub.secret = 'replacement-secret';
  await assert.rejects(oldSnapshot, /system binding changed/);

  persist = true;
  assert.equal(setShare(true, switchedDevice.shareTarget).share, true);
  assert.equal(settings.systemShareTarget, switchedDevice.shareTarget);

  const previousUrl = hub.url;
  hub.url = null;
  const disconnected = await prefs();
  assert.equal(disconnected.connected, false);
  assert.equal(disconnected.share, false);
  assert.equal(disconnected.hasSavedApproval, true);
  const revoked = setShare(false, disconnected.shareTarget);
  assert.equal(revoked.share, false);
  assert.equal(revoked.hasSavedApproval, false);
  assert.equal(settings.systemShareTarget, null, 'revocation clears approval while no Hub is configured');
  hub.url = previousUrl;
  assert.equal((await prefs()).share, false, 'reconnecting does not resume revoked sharing');
});
