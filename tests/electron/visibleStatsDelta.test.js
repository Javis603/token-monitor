'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRendererSnapshots } = require('../../src/electron/statsPublisher');
const { applyStatsDelta, buildStatsDelta, fingerprintStats } = require('../../src/shared/statsDelta');

const root = path.join(__dirname, '../..');
const main = fs.readFileSync(path.join(root, 'src/electron/main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'src/electron/renderer/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'src/electron/renderer/index.html'), 'utf8');

test('reloading the main window drops the previous renderer baseline', () => {
  assert.match(main, /if \(widgetContents === mainWindow\?\.webContents\) \{\s*lastRendererStatsFingerprint = null/);
});

test('the renderer loads the delta decoder before its stats handler', () => {
  assert.match(html, /<script src="\.\.\/\.\.\/shared\/statsDelta\.js"><\/script>[\s\S]*<script src="app\.js"><\/script>/);
});

function excerpt(source, from, to) {
  const start = source.indexOf(from);
  return source.slice(start, source.indexOf(to, start + from.length));
}

function recoveryFixture() {
  const sent = [];
  const makeStats = total => ({ periods: { today: { sessions: { 'claude:s1': { total } } } } });
  const snapshots = createRendererSnapshots({ source: () => mainScope.hubModeGeneration });
  const sender = {
    send(channel, payload) {
      assert.equal(channel, 'stats:push');
      sent.push(payload);
    }
  };
  const effects = [];
  const noop = () => {};
  let getStats;
  const mainScope = {
    hubModeGeneration: 1,
    currentHubStatsIdentity: () => 'client|test-hub',
    mainWindow: { isDestroyed: () => false, webContents: sender },
    sendWhenRendererReady: require('../../src/electron/deferredWindowSend').sendWhenRendererReady,
    mainWindowStatsPushWanted: () => true, dashboardWindow: null, dashboardWindowReady: false,
    latestStats: null, latestStatsSource: null, lastRendererStatsFingerprint: null,
    statsPushSource: null, statsPushRevision: 0, manualStatsRevision: 0, edgeDockManualStats: null,
    settings: {}, injectLocalDeviceStatus: stats => stats,
    getSyncContentRuntime: () => ({ notifyStats: noop }), getAccountPresentationSync: () => ({ notifyStats: noop }),
    getLimitsHistoryStore: () => ({ record: () => effects.push('history') }), limitsHistoryController: null,
    migrateCodexAdditionalLimits: noop, syncCodexPresentationActiveAccount: noop,
    scheduleMacWidgetSnapshot: () => effects.push('widget'), leaderboard: null, pluginRuntime: { publishStats: () => effects.push('plugins') },
    updateEdgeDockCells: () => effects.push('dock'), updateTrayDisplay: () => effects.push('tray'),
    maybeAdoptSharedSubscriptionRevision: noop,
    mode: 'sync',
    rendererSnapshots: snapshots,
    ...require('../../src/electron/statsDelivery.mts'),
    electronPresentationStats: value => value,
    scheduleLimitPresentationExpiry: noop,
    fingerprintStats,
    ipcMain: { handle: (_name, handler) => { getStats = handler; } },
    fetchStats: () => assert.fail('recovery must not read the offline Hub')
  };
  vm.runInNewContext(
    excerpt(main, 'function latestStatsMatchCurrentSource(', '// Two options')
      + excerpt(main, 'function sendPush(', 'let rateCache')
      + excerpt(main, 'function sendMainWindowEvent(', 'async function refreshFromTray(')
      + excerpt(main, 'function sendStatsPresentationToRenderer(', 'function refreshLimitStatsPresentation(')
      + excerpt(main, "ipcMain.handle('stats:get',", "ipcMain.handle('devices:delete',"),
    mainScope
  );

  const publish = (total, full = false) => {
    mainScope.sendPush({ event: 'stats', data: { reason: full ? 'read' : 'local', stats: makeStats(total) } });
    return mainScope.lastRendererStatsFingerprint;
  };

  let receive;
  const replies = [];
  const rendererScope = {
    window: {
      TokenMonitorStatsDelta: { applyStatsDelta },
      tokenMonitor: {
        onStatsPush: handler => { receive = handler; },
        getStats: options => new Promise((resolve, reject) => {
          const result = getStats({ sender }, options);
          replies.push(() => result.then(resolve, reject));
        })
      }
    },
    state: { period: 'today', streamConnected: false, streamFailure: { reason: 'offline' } },
    allTimeSessions: { invalidate: noop, attach: value => value },
    sessionStatsForDisplay: value => value,
    observeLiveTokenRate: noop,
    observeDisplayLiveTokenRates: noop,
    applyCodexActiveAccountFromStats: noop,
    fixedPeriodRangesApi: { isDerived: () => false },
    statsWithNativeRangePeriods: value => value,
    replaceDerivedStats: next => { rendererScope.state.stats = next; },
    warmFixedPeriodHistory: noop,
    statsRenderScheduler: { request: noop },
    maybeUpdateBarsIcon: noop,
    restartTimer: noop
  };
  vm.runInNewContext(
    excerpt(renderer, 'async function refreshStats(options = {})', 'async function refreshStatusViewManually()')
      + excerpt(renderer, 'window.tokenMonitor.onStatsPush?.((payload) => {', 'function pickWorstProvider('),
    rendererScope
  );

  const deliverNext = () => receive(sent.shift());
  const deliver = () => { while (sent.length > 0) deliverNext(); };
  publish(1);
  deliver();
  publish(2);
  assert.ok(sent.shift().data.statsDelta, 'drop a real delta to desynchronize the renderer');
  effects.length = 0;

  return {
    mainScope, rendererScope, snapshots, sent, replies, deliver, deliverNext, publish, effects,
    read: target => getStats({ sender: target }, {}),
    recover: (eventSender = sender) => getStats({ sender: eventSender }, { deltaResync: true }),
    total: () => rendererScope.state.stats.periods.today.sessions['claude:s1'].total,
    evict() {
      for (const total of [5, 6, 7]) {
        const stats = makeStats(total);
        snapshots.stamp(stats, stats);
      }
    },
    async finishReply() {
      await replies.shift()();
      await new Promise(setImmediate);
    }
  };
}

test('an offline resync delivers the latest snapshot even if the cached base was evicted', async () => {
  const f = recoveryFixture();
  const latest = f.publish(3);
  f.evict();
  assert.equal(f.snapshots.get(latest.snapshot.id), null);
  f.deliver();
  await f.finishReply();
  assert.equal(f.total(), 3);
  assert.equal(f.rendererScope.state.streamConnected, false);
  assert.equal(f.rendererScope.state.streamFailure.reason, 'offline');
  assert.ok(f.snapshots.get(f.rendererScope.state.stats.snapshot.id));
});

test('a delta sent during resync applies and an older IPC reply cannot roll stats back', async () => {
  const f = recoveryFixture();
  f.publish(3);
  f.deliver();
  assert.equal(f.replies.length, 1);
  f.publish(4);
  assert.ok(f.sent.at(-1).data.statsDelta);
  f.deliver();
  await f.finishReply();
  assert.equal(f.total(), 4);
  assert.equal(f.replies.length, 0);
});

test('a newer full push survives a delayed resync reply', async () => {
  const f = recoveryFixture();
  f.publish(3);
  f.deliver();
  f.publish(4, true);
  f.deliver();
  assert.equal(f.total(), 4);
  await f.finishReply();
  assert.equal(f.total(), 4);
});

test('an old acknowledgement does not clear a newer recovery request', async () => {
  const f = recoveryFixture();
  f.publish(3);
  f.deliver();
  assert.equal(f.total(), 3);

  f.publish(4);
  f.sent.shift();
  f.publish(5);
  f.deliverNext();
  assert.equal(f.replies.length, 2);
  const newerRequest = f.rendererScope.state.statsDeltaResyncPending;
  assert.ok(newerRequest);
  await f.finishReply();
  assert.equal(f.rendererScope.state.statsDeltaResyncPending, newerRequest);

  f.deliver();
  await f.finishReply();
  assert.equal(f.total(), 5);
  assert.equal(f.rendererScope.state.statsDeltaResyncPending, null);
});

test('a resync cannot publish data from a different sender or Hub source', async () => {
  const f = recoveryFixture();
  await f.recover({});
  assert.equal(f.sent.length, 0);
  f.mainScope.hubModeGeneration += 1;
  await f.recover();
  assert.equal(f.sent.length, 0);
  f.mainScope.hubModeGeneration -= 1;
  f.mainScope.currentHubStatsIdentity = () => 'client|different-hub';
  await f.recover();
  assert.equal(f.sent.length, 0);
});

test('a missed alias presentation does not match the next delta base', () => {
  const snapshots = createRendererSnapshots({ source: () => 1 });
  const stats = { periods: {} };
  const projection = model => ({ periods: { today: { sessions: { 'claude:s1': { model } } } } });
  const before = projection('original');
  const after = projection('alias');
  const old = snapshots.stamp(stats, before, before);
  const missed = snapshots.stamp(stats, after, after);
  const next = snapshots.stamp({ periods: {} }, after, after);
  const { delta } = buildStatsDelta(fingerprintStats(missed), next);
  assert.equal(applyStatsDelta(old, delta), null);
  assert.equal(applyStatsDelta(missed, delta).periods.today.sessions['claude:s1'].model, 'alias');
});


test('a presentation refresh cannot stamp unpublished previous-Hub stats with a new source', () => {
  const f = recoveryFixture();
  f.mainScope.latestStats = { periods: { today: { totalTokens: 4 } } };
  f.mainScope.hubModeGeneration++;
  assert.equal(f.mainScope.sendStatsPresentationToRenderer({ force: true }), false);
  assert.equal(f.sent.length, 0);
  f.mainScope.latestStatsSource = {
    generation: f.mainScope.hubModeGeneration, identity: f.mainScope.currentHubStatsIdentity()
  };
  assert.equal(f.mainScope.sendStatsPresentationToRenderer({ force: true }), true);
  assert.equal(f.sent[0].data.stats.snapshot.source, f.mainScope.hubModeGeneration);
});

test('a failed send resets the widget baseline and presentation never repeats publication effects', () => {
  const f = recoveryFixture();
  const sender = f.mainScope.mainWindow.webContents;
  const send = sender.send;
  sender.send = () => { throw new Error('closed'); };
  f.publish(3);
  assert.equal(f.mainScope.lastRendererStatsFingerprint, null);
  sender.send = send;
  f.publish(4);
  assert.ok(f.sent[0].data.stats);
  assert.equal(f.sent[0].data.statsDelta, undefined);
  const publication = ['history', 'widget', 'plugins', 'dock', 'tray'];
  assert.deepEqual(f.effects.splice(0), [...publication, ...publication]);
  assert.equal(f.mainScope.sendStatsPresentationToRenderer(), true);
  assert.equal(f.sent[1].data.reason, 'presentation');
  assert.ok(f.sent[1].data.stats);
  assert.deepEqual(f.effects, []);
});

test('a stats read finishing after its window closes does not pin a new snapshot', async () => {
  const f = recoveryFixture();
  const sender = f.mainScope.mainWindow.webContents;
  let destroyed = false;
  sender.isDestroyed = () => destroyed;
  f.mainScope.fetchStats = async () => ({ periods: {} });
  const pending = f.read(sender);
  destroyed = true;
  f.mainScope.mainWindow = null;
  f.mainScope.mainWindowStatsPushWanted = () => false;
  f.snapshots.clear();
  f.snapshots.stamp = () => assert.fail('the closed window cannot use a new snapshot');
  assert.equal(await pending, null);
  assert.ok(f.effects.includes('dock'), 'the publication still feeds the Dock');
});

test('Dashboard reads retain device projects and do not change the widget delta base', async () => {
  const f = recoveryFixture();
  const dashboard = {};
  f.mainScope.dashboardWindow = { isDestroyed: () => false, webContents: dashboard };
  f.mainScope.mainWindowStatsPushWanted = () => false;
  const original = f.mainScope.lastRendererStatsFingerprint;
  const today = { sessions: { a: {} }, projects: { repo: {} } };
  const stats = { periods: { allTime: today }, devices: [{ periods: { today } }] };
  f.mainScope.fetchStats = async () => stats;
  const copy = await f.read(dashboard);
  assert.equal(copy.devices[0].periods.today.projects, today.projects);
  assert.equal(copy.devices[0].periods.today.sessions, undefined);
  assert.equal(copy.periods.allTime.sessions, undefined);
  assert.equal(f.mainScope.lastRendererStatsFingerprint, original);
  const widget = await f.read(f.mainScope.mainWindow.webContents);
  assert.equal(widget.devices[0].periods.today.projects, undefined);
  assert.deepEqual(widget.snapshot, copy.snapshot);
  assert.deepEqual(f.mainScope.lastRendererStatsFingerprint.snapshot, widget.snapshot);
  assert.equal(f.sent.length, 0);
});

test('a cold tray launch publishes its anchor without stamping a snapshot for an absent widget', () => {
  const f = recoveryFixture();
  f.mainScope.mainWindow = null;
  f.mainScope.mainWindowStatsPushWanted = () => false;
  f.mainScope.rendererSnapshots = { stamp: () => assert.fail('no renderer can read the seed') };
  const stats = { periods: {} };
  f.mainScope.sendPush({ event: 'stats', data: { reason: 'anchor', stats } }, { deferToRenderer: true, skipExport: true });
  assert.equal(f.mainScope.latestStats, stats);
  assert.ok(f.effects.includes('dock'));
  assert.ok(f.effects.includes('tray'));
  assert.equal(f.sent.length, 0);
});

test('a pending or failed cold-start seed is never the base of a live delta', () => {
  const f = recoveryFixture();
  const sender = f.mainScope.mainWindow.webContents;
  const send = sender.send;
  let finish;
  sender.isLoading = () => true;
  sender.once = (event, fn) => { assert.equal(event, 'did-finish-load'); finish = fn; };
  const seed = () => f.mainScope.sendPush({
    event: 'stats', data: { reason: 'anchor', stats: { periods: {} } }
  }, { deferToRenderer: true, skipExport: true });

  f.mainScope.lastRendererStatsFingerprint = null;
  seed();
  assert.equal(f.sent.length, 0);
  f.publish(3);
  assert.ok(f.sent[0].data.stats, 'the first live frame is full if it overtakes the seed');
  finish();
  assert.equal(f.sent.length, 1, 'the outdated seed stays dropped');

  sender.isLoading = () => false;
  sender.send = () => { throw new Error('closed'); };
  seed();
  sender.send = send;
  f.publish(4);
  assert.ok(f.sent[1].data.stats);
  seed();
  f.publish(5);
  assert.deepEqual(f.sent[3].data.statsDelta.baseSnapshot, f.sent[2].data.stats.snapshot);
});

test('a hidden widget still receives status and activity without advancing its delta base', () => {
  const f = recoveryFixture();
  f.mainScope.mainWindowStatsPushWanted = () => false;
  const previous = f.mainScope.lastRendererStatsFingerprint;
  f.publish(3);
  assert.equal(f.sent.length, 0);
  const status = { event: 'status', data: { connected: false } };
  const activity = { event: 'session-activity', data: { patch: {} } };
  f.mainScope.sendPush(status);
  f.mainScope.sendPush(activity);
  assert.deepEqual(f.sent, [status, activity]);
  assert.equal(f.mainScope.lastRendererStatsFingerprint, previous);
  assert.equal(f.mainScope.sendStatsPresentationToRenderer(), false);
  assert.equal(f.mainScope.sendStatsPresentationToRenderer({ force: true }), true);
  assert.ok(f.sent[2].data.stats);
});
