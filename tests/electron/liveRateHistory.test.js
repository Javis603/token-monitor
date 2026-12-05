'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const tokenRateApi = require('../../src/electron/renderer/tokenRatePresentation');
const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');
const { projectModelAliasStats } = require('../../src/electron/modelAliasPresentation');

test('both speed cards share a sample and history as surfaces and sources change', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf('const DESKTOP_LIVE_RATE_ACTIVE_MS'), main.indexOf('// Only ranges without a matching local snapshot'));
  let now = 1000;
  let pending;
  const pushes = [];
  const dockItems = [{ type: 'stat', metric: 'liveRate' }];
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({
    tokenRateApi: { ...tokenRateApi, createLiveTokenRateHistory: () => tokenRateApi.createLiveTokenRateHistory({ now: Clock.now }) },
    settings: { edgeDockEnabled: true, edgeDockItems: dockItems, hubMode: 'local', deviceId: 'a' },
    mode: 'local', hubModeGeneration: 0, process, Date: Clock,
    setTimeout(callback, delay) { pending = { callback, at: now + delay }; return pending; },
    clearTimeout() { pending = null; },
    electronPresentationStats(stats) { return projectModelAliasStats(stats, context.settings.modelAliases); },
    repaintDockSurfaces() { vm.runInContext('updateDesktopLiveRate(stats)', context); },
    sendMainWindowEvent(channel, reading, isCurrent) { pushes.push({ channel, reading, isCurrent }); }
  });
  vm.runInContext(source, context);
  const snapshot = () => vm.runInContext('desktopLiveRate', context);
  const observe = (output, total, duration, { accounting = true, trackedClients } = {}) => {
    const counters = { timedOutputTokens: output, timedTokens: total, timedDurationMs: duration };
    context.stats = { periods: { today: { ...counters, modelThroughput: { 'gpt-5.4': counters } } } };
    if (trackedClients) {
      context.stats.devices = [{ deviceId: context.settings.deviceId, trackedClients, periods: context.stats.periods }];
    }
    context.accounting = accounting;
    vm.runInContext('updateDesktopLiveRate(stats, { accounting })', context);
    return snapshot();
  };
  const cell = () => {
    const { sample, history } = snapshot();
    return buildEdgeDockCells({}, { items: dockItems, liveRate: sample, liveRateHistory: history })[0];
  };
  const expire = () => { now = pending.at; pending.callback(); };

  assert.equal(observe(100, 1000, 1000).sample, null);
  now = 2000;
  assert.equal(observe(132, 2000, 2000).sample.speed, 32);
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
  now = 3000;
  observe(164, 3000, 3000);
  assert.equal(snapshot().history.length, 2, 'the footer keeps its chart without the dock');
  const accepted = snapshot();
  observe(132, 2000, 2000, { accounting: false });
  assert.equal(snapshot(), accepted, 'an activity repaint cannot discard a newer manual reading');
  context.settings.modelAliases = { 'gpt-5.4': 'GPT' };
  observe(132, 2000, 2000, { accounting: false });
  assert.equal(snapshot(), accepted, 'an alias edit against older stats leaves the reading and chart intact');
  now += 1000;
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

  now += 1000;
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
  now += 1000;
  assert.equal(observe(428, 5500, 6000, { trackedClients: ['codex', 'claude'] }).sample, null,
    'client membership changes establish a new baseline even with existing usage');
  assert.equal(snapshot().history.length, 0);
  context.settings.showLiveTokenRate = false;
  context.settings.edgeDockEnabled = true;
  context.settings.edgeDockItems = [{ type: 'stat', metric: 'sessions', cellDetail: 'rate' }];
  now += 1000;
  observe(460, 6500, 7000, { trackedClients: ['codex', 'claude'] });
  assert.equal(snapshot().sample.speed, 32);
  assert.equal(snapshot().history.length, 0, 'the sessions readout does not request a chart');
  context.settings.edgeDockItems = [];
  observe(460, 6500, 7000, { trackedClients: ['codex', 'claude'] });
  assert.equal(snapshot().sample, null);
  assert.equal(pending, null, 'the tracker stops when no surface needs it');
  now += 1000;
  observe(492, 7500, 8000, { trackedClients: ['codex', 'claude'] });
  context.settings.showLiveTokenRate = true;
  observe(460, 6500, 7000, { accounting: false, trackedClients: ['codex', 'claude'] });
  now += 1000;
  assert.equal(observe(532, 8500, 9000, { trackedClients: ['codex', 'claude'] }).sample?.speed, 40,
    'enabling the footer uses the last accepted counters as its baseline');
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
  assert.equal(Number(dots[0].attributes.cx), 144, 'the latest sample ends at the right edge');
  const paths = svg.children.filter(child => child.tag === 'path');
  assert.equal(paths.length, 2, 'a baseline and a single continuous plot');
  assert.equal((paths[1].attributes.d.match(/L/g) || []).length, 4, 'all five real observations form one line');
  const empty = render([], 'burn');
  assert.match(empty.attributes['aria-label'], /TPM/);
  assert.equal(empty.children.length, 1, 'an empty chart has only the baseline');
});
