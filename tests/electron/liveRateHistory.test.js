'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const tokenRateApi = require('../../src/electron/renderer/tokenRatePresentation');
const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');
const { buildScopedOverview } = require('../../src/electron/renderer/dashboard/dashboardModel');
const { projectModelAliasStats } = require('../../src/electron/modelAliasPresentation');

function liveRateFixture(settings) {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf('const projectDesktopLiveRates ='), main.indexOf('// Only ranges without a matching local snapshot'));
  let now = 1000;
  let pending;
  const pushes = [];
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({
    createDesktopLiveRates: require('../../src/electron/liveRate/desktopLiveRates.mts').createDesktopLiveRates,
    settings, dashboardWindow: null, dashboardWindowReady: false,
    mode: 'local', hubModeGeneration: 0, process, Date: Clock,
    setTimeout(callback, delay) { pending = { callback, at: now + delay }; return pending; },
    clearTimeout() { pending = null; },
    electronPresentationStats(stats) { return projectModelAliasStats(stats, context.settings.modelAliases); },
    repaintDockSurfaces() { vm.runInContext('updateDesktopLiveRate(stats)', context); },
    sendMainWindowEvent(channel, reading, isCurrent) { pushes.push({ channel, reading, isCurrent }); }
  });
  const visibility = main.slice(main.indexOf('function dashboardStatsPushWanted()'), main.indexOf('function statsHistoryRevision('));
  vm.runInContext(visibility + source, context);
  return {
    context, pushes,
    setNow: time => { now = time; },
    tick: () => { now += 1000; },
    snapshot: () => vm.runInContext('desktopLiveRate', context),
    update(stats, accounting = true) {
      context.stats = stats;
      context.accounting = accounting;
      vm.runInContext('updateDesktopLiveRate(stats, { accounting })', context);
    },
    expire() { now = pending.at; pending.callback(); },
    expiration: () => pending?.at ?? null
  };
}

test('the footer and dock share a sample and history as surfaces and sources change', () => {
  const dockItems = [{ type: 'stat', metric: 'liveRate' }];
  const fixture = liveRateFixture({ edgeDockEnabled: true, edgeDockItems: dockItems, hubMode: 'local', deviceId: 'a' });
  const { context, pushes, snapshot, expire, setNow, tick } = fixture;
  const observe = (output, total, duration, { accounting = true, trackedClients } = {}) => {
    const counters = { timedOutputTokens: output, timedTokens: total, timedDurationMs: duration };
    const stats = { periods: { today: { ...counters, modelThroughput: { 'gpt-5.4': counters } } } };
    if (trackedClients) {
      stats.devices = [{ deviceId: context.settings.deviceId, trackedClients, periods: stats.periods }];
    }
    fixture.update(stats, accounting);
    return snapshot();
  };
  const cell = () => {
    const { sample, history } = snapshot();
    return buildEdgeDockCells({}, { items: dockItems, liveRate: sample, liveRateHistory: history })[0];
  };
  assert.equal(observe(100, 1000, 1000).sample, null);
  setNow(2000);
  assert.equal(observe(132, 2000, 2000).sample.speed, 32);
  assert.equal(fixture.expiration(), 2000 + 8000 + 20, 'the main timer and tracker use the same clock');
  assert.equal(pushes.length, 0, 'the dock can collect its chart while the footer is off');
  context.settings.showLiveTokenRate = true;
  observe(132, 2000, 2000);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].channel, 'liveRate:push');
  assert.equal(pushes[0].reading.sample.speed, cell().speed);
  assert.equal(pushes[0].reading.history, cell().rateHistory, 'the widget receives the same chart samples');
  observe(132, 2000, 2000);
  assert.equal(pushes.length, 1, 'unchanged counters do not republish');

  context.settings.edgeDockEnabled = false;
  setNow(3000);
  observe(164, 3000, 3000);
  assert.equal(snapshot().history.length, 2, 'the footer keeps its chart without the dock');
  const accepted = snapshot();
  observe(132, 2000, 2000, { accounting: false });
  assert.equal(snapshot(), accepted, 'an activity repaint cannot discard a newer manual reading');
  context.settings.modelAliases = { 'gpt-5.4': 'GPT' };
  observe(132, 2000, 2000, { accounting: false });
  assert.equal(snapshot(), accepted, 'an alias edit against older stats leaves the reading and chart intact');
  tick();
  const renamed = observe(196, 4000, 4000);
  assert.equal(renamed.sample.speed, 32);
  assert.equal(renamed.sample.devices[0]?.models[0]?.model, 'GPT', 'the next increment uses the new alias');
  assert.equal(renamed.history.length, 3, 'only the next accounting increment adds a history point');
  assert.equal(pushes[0].isCurrent(), false, 'old deferred updates expire when a new sample arrives');
  expire();
  assert.equal(snapshot().sample.idle, true);
  expire();
  assert.equal(snapshot().sample, null);
  assert.equal(snapshot().history.length, 3, 'headline expiry does not wipe the chart');
  expire();
  expire();
  expire();
  assert.equal(snapshot().history.length, 0);

  tick();
  observe(198, 4200, 4200);
  assert.equal(snapshot().history.length, 1);
  context.hubModeGeneration += 1;
  observe(200, 4500, 4500);
  assert.equal(snapshot().sample, null, 'a replacement source starts from a new baseline');
  context.settings.deviceId = 'b';
  observe(228, 5000, 5000);
  assert.equal(snapshot().sample, null);
  assert.equal(snapshot().history.length, 0, 'a device switch resets both cards');
  context.settings.clients = 'codex';
  observe(228, 5000, 5000, { trackedClients: ['codex'] });
  context.settings.clients = 'codex,claude';
  observe(228, 5000, 5000, { accounting: false, trackedClients: ['codex'] });
  tick();
  assert.equal(observe(428, 5500, 6000, { trackedClients: ['codex', 'claude'] }).sample, null,
    'client membership changes establish a new baseline even with existing usage');
  assert.equal(snapshot().history.length, 0);
  context.settings.showLiveTokenRate = false;
  context.settings.edgeDockEnabled = true;
  context.settings.edgeDockItems = [{ type: 'stat', metric: 'sessions', cellDetail: 'rate' }];
  tick();
  observe(460, 6500, 7000, { trackedClients: ['codex', 'claude'] });
  assert.equal(snapshot().sample.speed, 32);
  assert.equal(snapshot().history.length, 0, 'the sessions readout does not request a chart');
  context.settings.edgeDockItems = [];
  observe(460, 6500, 7000, { trackedClients: ['codex', 'claude'] });
  assert.equal(snapshot().sample, null);
  assert.equal(fixture.expiration(), null, 'the tracker stops when no surface needs it');
  tick();
  observe(492, 7500, 8000, { trackedClients: ['codex', 'claude'] });
  context.settings.showLiveTokenRate = true;
  observe(460, 6500, 7000, { accounting: false, trackedClients: ['codex', 'claude'] });
  tick();
  assert.equal(observe(532, 8500, 9000, { trackedClients: ['codex', 'claude'] }).sample?.speed, 40,
    'enabling the footer uses the last accepted counters as its baseline');
});

test('Dashboard receives the existing desktop history and uses the shared reading for each device scope', () => {
  const dockItems = [{ type: 'stat', metric: 'liveRate' }];
  const settings = { edgeDockEnabled: true, edgeDockItems: dockItems, showLiveTokenRate: true, hubMode: 'client', deviceId: 'a' };
  const fixture = liveRateFixture(settings);
  const { context, pushes, snapshot, expire, setNow } = fixture;
  let dashboardReading;
  const openDashboard = () => {
    context.dashboardWindow = {
      isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
      webContents: {
        send(channel, payload) {
          assert.equal(channel, 'dashboard:liveRates');
          dashboardReading = payload;
        }
      }
    };
  };
  const device = (deviceId, output, elapsed) => ({
    deviceId, displayName: deviceId, periods: { today: {
      totalTokens: output * 10, timedTokens: output * 10, timedOutputTokens: output, timedDurationMs: elapsed
    } }
  });
  const stats = (a, b, elapsed) => ({
    localDeviceId: 'a',
    devices: [device('a', a, elapsed), device('b', b, elapsed)],
    periods: { today: { totalTokens: (a + b) * 10 } }
  });
  const checkSharedReading = reading => {
    const widget = pushes.at(-1).reading;
    const dock = buildEdgeDockCells({}, { items: dockItems, liveRate: snapshot().sample, liveRateHistory: snapshot().history })[0];
    assert.deepEqual(reading, widget);
    assert.deepEqual(reading.history, dock.rateHistory);
    assert.equal(reading.sample?.speed, dock.speed ?? undefined);
  };

  fixture.update(stats(100, 100, 1000));
  setNow(2000);
  fixture.update(stats(140, 160, 2000));
  openDashboard();
  fixture.update(stats(140, 160, 2000), false);
  assert.equal(dashboardReading, undefined, 'the renderer has not subscribed yet');
  context.dashboardWindowReady = true;
  vm.runInContext('sendDesktopLiveRatesToDashboard()', context);
  checkSharedReading(dashboardReading.all);
  assert.equal(dashboardReading.all.history.length, 1, 'opening Dashboard reuses an earlier desktop point');
  assert.equal(dashboardReading.devices.a.sample, null, 'newly requested device scope establishes its own baseline');

  const latest = stats(165, 235, 3000);
  setNow(3000);
  fixture.update(latest);
  checkSharedReading(dashboardReading.all);
  assert.equal(dashboardReading.all.sample.speed, 100);
  assert.equal(dashboardReading.devices.a.sample.speed, 25);
  assert.equal(dashboardReading.devices.b.sample.speed, 75);
  const velocity = selectedDeviceId => buildScopedOverview({
    stats: latest, desktopLiveRates: dashboardReading, selectedDeviceId, settings, nowMs: 3000
  }).velocity;
  assert.equal(velocity('all').points.length, 2);
  assert.equal(velocity('a').primaryValue, 25);
  assert.equal(velocity('a').points.length, 1);
  assert.equal(velocity('b').primaryValue, 75);

  settings.liveTokenRateScope = 'device';
  fixture.update(latest, false);
  checkSharedReading(dashboardReading.devices.a);
  assert.equal(velocity('all').primaryValue, 100, 'an explicit fleet view keeps the fleet reading');
  assert.equal(dashboardReading.devices.a.history.length, 1, 'scope switch reuses the shared device history');

  expire();
  checkSharedReading(dashboardReading.devices.a);
  assert.equal(dashboardReading.devices.a.sample.idle, true);
  assert.equal(dashboardReading.devices.a.history.length, 1);

  settings.showLiveTokenRate = false;
  settings.edgeDockEnabled = false;
  setNow(13_000);
  fixture.update(stats(215, 315, 4000));
  assert.equal(dashboardReading.all.sample.speed, 130, 'Dashboard can drive the shared publisher by itself');
  context.dashboardWindow = null;
  fixture.update(stats(215, 315, 4000), false);
  assert.equal(fixture.expiration(), null, 'closing the last dashboard drops rate demand');
});

test('a one-machine synced Dashboard reuses the existing This device reading', () => {
  const settings = { showLiveTokenRate: true, hubMode: 'client', deviceId: 'a', liveTokenRateScope: 'device' };
  const fixture = liveRateFixture(settings);
  const { context, snapshot, setNow } = fixture;
  function stats(output, duration) {
    const period = { totalTokens: output * 10, timedTokens: output * 10, timedOutputTokens: output, timedDurationMs: duration };
    return {
      localDeviceId: 'a',
      devices: [{ deviceId: 'a', periods: { today: period } }],
      periods: { today: period }
    };
  }
  fixture.update(stats(100, 1000));
  setNow(2000);
  const current = stats(140, 2000);
  fixture.update(current);
  let desktopLiveRates;
  context.dashboardWindow = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    webContents: { send(_channel, readings) { desktopLiveRates = readings; } }
  };
  context.dashboardWindowReady = true;
  fixture.update(current, false);
  assert.equal(desktopLiveRates.all.sample, null, 'the all-devices tracker had no prior demand');
  assert.equal(desktopLiveRates.devices.a.sample.speed, snapshot().sample.speed);
  const { fleet, velocity } = buildScopedOverview({ stats: current, desktopLiveRates, settings, nowMs: 2000 });
  assert.equal(fleet.isFleetMode, false);
  assert.equal(velocity.primaryValue, 40);
  assert.equal(velocity.points.length, 1);
});

test('a local restart stays idle through provisional usage and counts the first new turn', () => {
  const fixture = liveRateFixture({ showLiveTokenRate: true, hubMode: 'local', deviceId: 'a' });
  const { snapshot, pushes, tick } = fixture;
  function publish(totalTokens, output, timed, duration, pending = false) {
    const periods = { today: {
      totalTokens, timedOutputTokens: output, timedTokens: timed, timedDurationMs: duration
    } };
    fixture.update({
      nativeRangesPending: pending,
      devices: [{ deviceId: 'a', trackedClients: ['claude', 'codex'], periods }],
      periods
    });
  }

  publish(600, 0, 0, 0, true);
  tick();
  publish(600, 100, 350, 6000, true);
  assert.equal(snapshot().sample, null, 'first-scan preview must not replay the existing timed turns');
  tick();
  publish(600, 100, 350, 6000);
  assert.equal(snapshot().sample, null, 'the completed scan sets the baseline');
  assert.equal(snapshot().history.length, 0);
  assert.ok(pushes.every(({ reading }) => reading.sample === null));

  tick();
  publish(740, 140, 490, 8000);
  assert.equal(snapshot().sample.speed, 20);
  assert.equal(snapshot().sample.burn, 4200);
  assert.equal(snapshot().history.length, 1);
});

test('local client discovery keeps the selected remote Dashboard history', () => {
  const settings = { showLiveTokenRate: true, hubMode: 'client', deviceId: 'a' };
  const fixture = liveRateFixture(settings);
  const { context, tick } = fixture;
  let desktopLiveRates;
  context.dashboardWindow = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    webContents: { send(_channel, readings) { desktopLiveRates = readings; } }
  };
  context.dashboardWindowReady = true;
  function device(deviceId, output, duration) {
    const today = { timedTokens: output * 10, timedOutputTokens: output, timedDurationMs: duration };
    return { deviceId, periods: { today } };
  }
  const firstRemote = device('b', 100, 1000);
  fixture.update({ devices: [firstRemote] });
  tick();
  const remote = device('b', 160, 2000);
  fixture.update({ devices: [remote] });
  const previousRemote = desktopLiveRates.devices.b;
  assert.equal(previousRemote.sample.speed, 60);
  assert.equal(previousRemote.history.length, 1);

  tick();
  const local = { ...device('a', 140, 3000), trackedClients: ['codex'] };
  const stats = { localDeviceId: 'a', devices: [local, remote] };
  fixture.update(stats);
  assert.deepEqual(desktopLiveRates.devices.b, previousRemote);
  assert.equal(desktopLiveRates.all.sample, null, 'the fleet establishes a fresh baseline');
  const { velocity } = buildScopedOverview({ stats, desktopLiveRates, settings, selectedDeviceId: 'b', nowMs: 3000 });
  assert.equal(velocity.primaryValue, 60);
  assert.equal(velocity.points.length, 1);

  tick();
  fixture.update({ ...stats, devices: [local, device('b', 200, 3000)] });
  assert.equal(desktopLiveRates.devices.b.sample.speed, 40);
  assert.equal(desktopLiveRates.devices.b.history.length, 2);
});

test('a minimized or hidden Dashboard receives only the latest reading on return', () => {
  const fixture = liveRateFixture({ hubMode: 'local', deviceId: 'a' });
  const { context, tick } = fixture;
  const received = [];
  let minimized = false;
  let visible = true;
  context.dashboardWindow = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    webContents: { send(_channel, readings) { received.push(readings.all); } }
  };
  context.dashboardWindowReady = true;
  function publish(output, duration) {
    fixture.update({ periods: { today: {
      timedTokens: output * 10, timedOutputTokens: output, timedDurationMs: duration
    } } });
    tick();
  }
  publish(100, 1000);
  publish(130, 2000);
  const visibleCount = received.length;
  assert.equal(received.at(-1).sample.speed, 30);

  minimized = true;
  publish(170, 3000);
  publish(220, 4000);
  assert.equal(received.length, visibleCount, 'main keeps accepting stats without minimized window IPC');

  minimized = false;
  vm.runInContext('sendDesktopLiveRatesToDashboard(); sendDesktopLiveRatesToDashboard();', context);
  assert.equal(received.length, visibleCount + 1, 'show and restore can both fire for the same reading');
  assert.equal(received.at(-1).sample.speed, 50);
  assert.equal(received.at(-1).history.length, 3);

  visible = false;
  publish(280, 5000);
  assert.equal(received.length, visibleCount + 1);
  visible = true;
  vm.runInContext('sendDesktopLiveRatesToDashboard()', context);
  assert.equal(received.length, visibleCount + 2);
  assert.equal(received.at(-1).sample.speed, 60);
  assert.equal(received.at(-1).history.length, 4);
});

test('sparse rate charts form one consistent line with one endpoint', () => {
  const node = tag => ({ tag, attributes: {}, children: [], setAttribute(key, value) { this.attributes[key] = String(value); }, append(...children) { this.children.push(...children); } });
  const document = { createElementNS: (_, tag) => node(tag) };
  const render = (samples, mode) => {
    const { points } = tokenRateApi.liveTokenRateChart(samples, 100_000, mode);
    return tokenRateApi.liveTokenRateChartSvg(document, points, mode === 'burn' ? 'Recent TPM' : 'Recent tok/s');
  };
  const svg = render([
    { at: 1000, speed: 37, burn: 390200 },
    { at: 20_000, speed: 32, burn: 380000 },
    { at: 40_000, speed: 36, burn: 400000 },
    { at: 45_000, speed: 37, burn: 390200 },
    { at: 80_000, speed: 37, burn: 390200 }
  ], 'speed');
  assert.match(svg.attributes['aria-label'], /tok\/s/);
  const dots = svg.children.filter(child => child.tag === 'circle');
  assert.equal(dots.length, 1, 'isolated old readings must not become a scatter plot');
  assert.equal(dots[0].attributes.r, '2.3', 'the resting radius matches both ends of the pulse');
  assert.equal(Number(dots[0].attributes.cx), 144, 'the latest sample ends at the right edge');
  const paths = svg.children.filter(child => child.tag === 'path');
  assert.equal(paths.length, 2, 'a baseline and a single continuous plot');
  assert.equal((paths[1].attributes.d.match(/L/g) || []).length, 4, 'all five real observations form one line');
  const empty = render([], 'burn');
  assert.match(empty.attributes['aria-label'], /TPM/);
  assert.equal(empty.children.length, 1, 'an empty chart has only the baseline');
});

test('live rate card joins observed readings and holds the last point while waiting', async () => {
  const { render } = require('../../src/electron/renderer/liveRateCard');
  const node = () => ({
    ownerDocument: document, dataset: {}, classList: { toggle() {} },
    append() {}, replaceChildren() {}, setAttribute() {}
  });
  const document = { createElement: node, createElementNS: node };
  const animations = [];
  /** @type {Array<{ frames: Keyframe[], timing: number | KeyframeAnimationOptions, cancelled?: boolean }>} */
  const pulses = [];
  const svg = { querySelector: () => ({
    setAttribute() {},
    /** @param {Keyframe[]} frames @param {number | KeyframeAnimationOptions} timing */
    animate(frames, timing) {
      const animation = { frames, timing,
        cancel() { this.cancelled = true; } };
      if (frames[0].r) pulses.push(animation);
      else animations.push(animation);
      return animation;
    }
  }) };
  /** @param {Array<[at: number, speed: number]>} values
   * @param {boolean} [animate] @param {boolean} [live] @param {number} [age] */
  const draw = async (values, animate = true, live = true, age = 0) => {
    render(node(), {
      t: key => key, details: { mode: 'speed', live, entries: [] },
      history: values.map(([at, speed]) => ({ at, speed, burn: speed * 60 })),
      now: values.at(-1)[0] + age, resolve: () => svg, animate
    });
    await Promise.resolve();
  };
  const first = [[0, 10], [4000, 20], [8000, 10]];
  await draw(first);
  assert.equal(animations.length, 0, 'opening shows the latest observations immediately');
  await draw(first, true, false, 8000);
  assert.equal(animations.length, 0, 'the idle repaint does not extend the last reading');
  assert.equal(pulses.length, 0, 'opening and waiting stay still');
  const next = [...first, [12000, 20]];
  await draw(next);
  assert.equal(pulses.length, 1);
  assert.deepEqual(pulses[0].timing, { duration: 480, easing: 'ease-in-out' });
  assert.deepEqual(pulses[0].frames.map(frame => frame.r), ['2.3px', '3.55px', '2.3px']);
  const [line, dot] = animations;
  assert.equal(line.timing.duration, 500);
  assert.match(line.frames[0].d, /M124.80,34.00 .*144.00,34.00 C144.00,34.00 144.00,34.00 144.00,34.00/);
  assert.match(line.frames.at(-1).d, /M115.20,34.00 .*144.00,10.00/);
  assert.deepEqual(dot.frames, [{ cy: '34px' }, { cy: '10px' }]);
  await draw(next);
  assert.equal(animations.length, 2, 'a duplicate reading does not restart the transition');
  assert.equal(pulses.length, 1, 'duplicates do not restart the pulse');
  line.currentTime = 250;
  await draw([...next, [12250, 5]]);
  assert.ok(line.cancelled && dot.cancelled && pulses[0].cancelled);
  assert.equal(pulses.length, 2);
  assert.deepEqual(animations[3].frames, [{ cy: '22px' }, { cy: '46px' }]);
  await draw(first, false);
  assert.ok(animations[2].cancelled && animations[3].cancelled && pulses[1].cancelled);
  assert.equal(pulses.length, 2);
  assert.equal(animations.length, 4, 'reduced motion stays still');
  await draw(first, true, false, 38_000);
  assert.equal(animations.length, 4, 'waiting does not animate the history');
  await draw([...first, [46_000, 20]]);
  assert.match(animations[4].frames[0].d, /M124.80,34.00 .*144.00,34.00/);
  assert.match(animations[4].frames[1].d, /M33.60,34.00 .*52.80,34.00 C.*144.00,10.00/);
  assert.equal(pulses.length, 3);
  await draw([...first, [46_000, 20]], true, false);
  assert.ok(pulses[2].cancelled, 'idle cancels a pulse even when the plot is unchanged');
  assert.ok(animations[4].frames.every(frame => !frame.d.includes('H')), 'no horizontal hold across long gaps');
  await draw([[1000, 10], [151000, 15]], false);
  await draw([[1000, 10], [151000, 15], [301000, 20]]);
  assert.match(animations.at(-2).frames.at(-1).d, /M0.00,34.00 .* 72.00,22.00 .* 144.00,10.00/,
    'five minutes of samples still span the full chart');
  const series = Array.from({ length: 60 }, (_, i) => [500000 + i * 3000, 10]);
  await draw(series, false);
  await draw([...series, [680000, 10]]);
  assert.equal(pulses.length, 5, 'a new timestamp pulses even at the same speed');
  assert.match(animations.at(-2).frames[0].d, /M0.00,10.00 C.* 2.44,10.00 C/, 'retain the old left edge');
  assert.match(animations.at(-2).frames[1].d, /M0.00,10.00 C0.00,10.00 0.00,10.00 0.00,10.00 /,
    'the outgoing segment contracts into the new left edge');
});

test('interrupted live charts retain cubic controls, exit deadlines and the displayed playback position', () => {
  const { updatePlot } = require('../../src/electron/renderer/liveRateCard');
  const svg = {};
  const path = { setAttribute() {}, animate(frames) { return { frames, cancel() {} }; } };
  const initial = Array.from({ length: 60 }, (_, i) => ({ at: i * 3000, y: [40, 25][i] ?? 10 }));
  const draw = (points, age = 0, opening = false) => {
    const plot = { mode: 'speed', points };
    updatePlot(svg, plot, { now: points.at(-1).at + age, live: true, animate: true, opening, path, circle: path });
    return plot;
  };
  const append = (points, delta) => [...points.slice(1), { at: points.at(-1).at + delta, y: 20 }];
  const coords = frame => frame.d.match(/-?[\d.]+/g).map(Number);
  const first = draw(initial);
  assert.equal(first.line, undefined);
  const roll = draw(append(initial, 1000));
  roll.line.currentTime = 250;
  let plot = draw(append(roll.points, 250));
  const [a, b] = roll.line.frames.map(coords);
  const resumed = coords(plot.line.frames[0]);
  a.forEach((v, i) => assert.ok(Math.abs((v + b[i]) / 2 - resumed[i]) < 0.006,
    `coordinate ${i} must resume from the interpolated path`));
  for (let i = 0; i < 100; i++) {
    plot.line.currentTime = 250;
    plot = draw(append(plot.points, 250));
    assert.equal(plot.frames[0].vertices.length, 62, 'each exit finishes after its original 500 ms');
  }
  plot.line.currentTime = 750;
  const settled = draw(append(plot.points, 750));
  assert.equal(settled.frames[0].vertices.length, 61, 'completed exits stay retired after the transition');
  const fresh = draw(initial, 0, true);
  assert.equal(fresh.line, undefined);
  const delayed = draw(append(initial, 3000), 250);
  assert.equal(delayed.line.frames[0].offset, 0);
  assert.match(delayed.line.frames[0].d, / 2.44,25.00 C/);
  const opened = draw(initial, 250, true);
  assert.equal(opened.line, undefined);
  assert.equal(opened.frames[0].vertices.at(-1).x, 144);
});

test('Dashboard keeps its gradient and halo aligned with the scrolling rate chart', () => {
  const { buildLiveVelocityModel } = require('../../src/electron/renderer/dashboard/dashboardModel');
  const js = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/dashboard/dashboard.js'), 'utf8');
  const nodes = new Map();
  const svg = { querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, {
      attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); },
      /** @param {Keyframe[]} frames @param {number | KeyframeAnimationOptions} timing */
      animate(frames, timing) {
        this.motion = { frames, timing, cancel() { this.cancelled = true; } };
        return this.motion;
      }
    });
    return nodes.get(selector);
  } };
  const state = { selectedDeviceId: 'all' };
  let reduced = false;
  const render = vm.runInNewContext(js.slice(js.indexOf('function renderVelocity('), js.indexOf('function formatQuotaWindowLabel(')) + 'renderVelocity', {
    window: { TokenMonitorLiveRateCard: require('../../src/electron/renderer/liveRateCard') },
    els: { velocity: {}, velocitySpark: { querySelector: () => svg } },
    state, t: k => k, prefersReducedMotion: () => reduced, Date: { now: () => 301000 }
  });
  /** @param {number[]} rates @param {boolean} [idle] */
  const draw = (rates, idle = false) => render({ velocity: buildLiveVelocityModel({
    now: 301000, sample: { speed: 20, burn: 1200, idle },
    rateSamples: rates.map((speed, i) => ({ at: 301000 - (rates.length - 1 - i) * 4000, speed, burn: speed * 60 }))
  }) });
  draw([10, 20]);
  const line = svg.querySelector('.dash-velocity-line');
  const area = svg.querySelector('.dash-velocity-area');
  const dot = svg.querySelector('.dash-velocity-endpoint');
  const halo = svg.querySelector('.dash-velocity-endpoint-halo');
  assert.equal(line.motion, undefined);
  assert.equal(dot.attrs['data-rate-motion'], 'live');
  draw([10, 20, 15]);
  assert.equal(area.motion.timing.duration, 500);
  line.motion.frames.forEach((frame, i) => {
    const fill = area.motion.frames[i];
    assert.equal(fill.offset, frame.offset);
    assert.equal(fill.easing, frame.easing);
    assert.ok(fill.d.startsWith(frame.d.slice(0, -2) + ' V59'));
  });
  assert.deepEqual(halo.motion.frames, dot.motion.frames);
  assert.equal(halo.attrs.opacity, '0.25');
  const original = line.motion;
  draw([10, 20, 15], true);
  assert.equal(dot.attrs['data-rate-motion'], 'idle');
  assert.equal(halo.attrs.opacity, '0');
  assert.equal(line.motion, original);
  state.selectedDeviceId = 'other';
  draw([20, 10]);
  assert.ok(original.cancelled);
  assert.equal(dot.attrs.cy, '34.00', 'device changes do not interpolate between sources');
  reduced = true;
  draw([10, 20]);
  assert.ok(area.motion.cancelled && halo.motion.cancelled);
  assert.equal(dot.attrs['data-rate-motion'], 'off');
  assert.match(line.attrs.d, /^M134\.40,34\.00 C/);
  draw([10]);
  assert.equal(area.attrs.d, '');
  assert.equal(line.attrs.d, '');
  assert.equal(dot.attrs.opacity, '1');
  draw([]);
  assert.equal(dot.attrs.opacity, '0');
  assert.equal(halo.attrs.opacity, '0');
});
