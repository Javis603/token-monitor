'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDesktopLiveRates } = require('../../src/electron/liveRate/desktopLiveRates.mts');

const defaults = {
  source: 'first', aliases: '', deviceId: 'a', hubMode: 'local', accounting: true,
  desktop: 'history', deviceOnly: false, dashboardEnabled: false
};

function periods(output, duration) {
  return { today: { timedTokens: output * 10, timedOutputTokens: output, timedDurationMs: duration } };
}

test('iCloud shares one fleet reading and keeps the stale local selection separate', () => {
  let now = 1000;
  const project = createDesktopLiveRates(() => now);
  const publish = (local, remote, deviceOnly = false) => project({
    ...defaults, hubMode: 'icloud', dashboardEnabled: true, desktop: 'sample', deviceOnly,
    stats: { devices: [
      { deviceId: 'a', stale: true, periods: periods(local, now) },
      { deviceId: 'b', periods: periods(remote, now) }
    ] }
  });
  publish(100, 200);
  now += 1000;
  const { desktop, dashboard } = publish(140, 260);
  assert.equal(desktop, dashboard.all);
  assert.equal(desktop.sample.speed, 60);
  assert.equal(desktop.history.length, 1, 'Dashboard needs history even for a sample-only dock');
  assert.equal(dashboard.devices.a.sample.speed, 40);
  const selected = publish(140, 260, true);
  assert.equal(selected.desktop, selected.dashboard.devices.a);
  assert.equal(selected.desktop.history.length, 1);
  assert.deepEqual(selected.dashboard.all, dashboard.all);
});

test('expiry follows epoch time through idle, cleared headline and last history point', () => {
  let now = 1_800_000_000_000;
  const project = createDesktopLiveRates(() => now);
  const stats = { periods: periods(140, 2000) };
  const repaint = () => project({ ...defaults, stats, accounting: false });
  project({ ...defaults, stats: { periods: periods(100, 1000) } });
  now += 1000;
  const sampledAt = now;
  const active = project({ ...defaults, stats });
  assert.equal(active.expiresAt, sampledAt + 8000);
  assert.deepEqual(active.desktop.history, [{ at: sampledAt, speed: 40, burn: 24000 }]);
  now = active.expiresAt;
  const idle = repaint();
  assert.equal(idle.desktop.sample.idle, true);
  assert.equal(idle.expiresAt, sampledAt + 180000);
  now = idle.expiresAt;
  const cleared = repaint();
  assert.equal(cleared.desktop.sample, null);
  assert.deepEqual(cleared.desktop.history, active.desktop.history);
  assert.equal(cleared.expiresAt, sampledAt + 300001);
  now = cleared.expiresAt;
  assert.deepEqual(repaint().desktop.history, []);
  assert.equal(repaint().expiresAt, null);
});

test('local live rate starts a fresh baseline when the device replaces the aggregate fallback', () => {
  let now = 1000;
  const project = createDesktopLiveRates(() => now);
  function publish(output, hasDevice = false) {
    const current = periods(output, now);
    const devices = hasDevice ? [{ deviceId: 'a', periods: current }] : [];
    return project({ ...defaults, stats: { periods: current, devices } }).desktop;
  }
  publish(100);
  now += 1000;
  const aggregate = publish(140);
  assert.equal(aggregate.sample.speed, 40);
  assert.equal(aggregate.history.length, 1);
  now += 1000;
  assert.deepEqual(publish(340, true), { sample: null, history: [] });
  now += 1000;
  assert.equal(publish(400, true).sample.speed, 60);
});

test('dropping demand disposes the baseline and cancelling history keeps only the sample', () => {
  let now = 1000;
  const project = createDesktopLiveRates(() => now);
  function publish(output, desktop = 'history') {
    return project({ ...defaults, desktop, stats: { periods: periods(output, now) } });
  }
  publish(100);
  now += 1000;
  const previous = publish(140);
  const sampleOnly = publish(140, 'sample');
  assert.deepEqual(sampleOnly.desktop.sample, previous.desktop.sample);
  assert.deepEqual(sampleOnly.desktop.history, []);
  assert.equal(publish(140, 'none').expiresAt, null);
  now += 1000;
  assert.deepEqual(publish(200).desktop, { sample: null, history: [] });
});

test('counter regression clears the chart before the next matched increment', () => {
  let now = 1000;
  const project = createDesktopLiveRates(() => now);
  function publish(output, duration) {
    now += 1000;
    return project({ ...defaults, stats: { periods: periods(output, duration) } });
  }
  publish(100, 1000);
  assert.equal(publish(140, 2000).desktop.history.length, 1);
  const reset = publish(5, 100);
  assert.deepEqual(reset.desktop, { sample: null, history: [] });
  assert.equal(reset.expiresAt, null);
  assert.equal(publish(25, 1100).desktop.sample.speed, 20);
});
