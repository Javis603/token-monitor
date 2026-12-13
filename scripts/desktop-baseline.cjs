'use strict';

// Opt-in workload for test-plugin-trusted-app.cjs. Each invocation gets a new
// Electron process and profile. Take two samples so the monitor itself has no
// repeating timer during the idle scenarios.
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');

function measureProcesses(before, after, platform) {
  assert.equal(before.length, after.length, 'process count changed during sample');
  return after.map(({ type, pid, creationTime, cpu, memory }) => {
    const start = before.find(row => row.pid === pid && row.creationTime === creationTime);
    assert.ok(start, 'process restarted during sample');
    const seconds = cpu.cumulativeCPUUsage - start.cpu.cumulativeCPUUsage;
    return {
      type,
      cpuSeconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
      cpuPercent: cpu.percentCPUUsage ?? null,
      wakeupsPerSecond: platform === 'win32' ? null : cpu.idleWakeupsPerSecond ?? null,
      workingSetMiB: Number.isFinite(memory?.workingSetSize) ? memory.workingSetSize / 1024 : null
    };
  });
}

function createBaseline(scenario) {
  const { app, nativeImage, screen, Tray } = require('electron');
  const { prepareTrayIconForPlatform, shouldUseTemplateTrayIcon } = require('../src/electron/tray');
  assert.ok(['visible', 'hidden', 'steady', 'changing'].includes(scenario), 'unknown desktop scenario');
  const seconds = Number(process.env.TM_BASELINE_SECONDS || 30);
  assert.ok(Number.isInteger(seconds) && seconds >= 5 && seconds <= 600, 'choose 5–600 seconds');
  const durationMs = seconds * 1000;
  const nativeTray = process.env.TM_BASELINE_TRAY === '1';
  if (nativeTray) assert.equal(process.platform, 'darwin', 'native tray replay is macOS only');
  let tray;
  let lastImage;
  let deliveries = 0;
  let imageChanges = 0;

  function onIcons(_event, icons) {
    const data = icons.liveTokenRate;
    if (!data) return true;
    deliveries++;
    if (data === lastImage) return true;
    if (nativeTray) {
      const image = prepareTrayIconForPlatform(nativeImage.createFromDataURL(data));
      image.setTemplateImage(shouldUseTemplateTrayIcon('liveTokenRate'));
      if (tray) tray.setImage(image);
      else tray = new Tray(image);
    }
    lastImage = data;
    imageChanges++;
    return true;
  }

  async function run(win, stats) {
    const visible = scenario === 'visible';
    if (visible) win.showInactive();
    win.webContents.send('window:visibility', visible);
    let pushes = 0;
    function publish() {
      const today = stats.periods.today;
      const output = scenario === 'changing' ? 10 + (pushes % 23) : 10;
      today.timedDurationMs += 500;
      today.timedOutputTokens += output;
      today.timedTokens += output;
      today.totalTokens += output;
      today.outputTokens += output;
      stats.updatedAt = new Date().toISOString();
      win.webContents.send('stats:push', { event: 'stats', data: { stats, reason: 'local' } });
      pushes++;
    }

    const timer = ['steady', 'changing'].includes(scenario) ? setInterval(publish, 500) : null;
    try {
      await wait(5000);
      assert.ok(lastImage, 'live-rate tray renderer did not initialize');
      const checkVisibility = async () => assert.equal(
        await win.webContents.executeJavaScript('isRendererWindowHidden()'), !visible, 'window visibility changed');
      await checkVisibility();
      const initialPushes = pushes;
      deliveries = imageChanges = 0;
      const before = app.getAppMetrics();
      const start = performance.now();
      await wait(durationMs);
      const elapsedMs = performance.now() - start;
      const processes = measureProcesses(before, app.getAppMetrics(), process.platform);
      const report = {
        scenario, nativeTray, elapsedMs, pushes: pushes - initialPushes, deliveries, imageChanges,
        platform: process.platform, arch: process.arch, electron: process.versions.electron,
        displays: screen.getAllDisplays().map(({ scaleFactor, displayFrequency }) => ({ scaleFactor, displayFrequency })),
        processes
      };
      clearInterval(timer);
      await checkVisibility();
      if (timer) assert.equal(await win.webContents.executeJavaScript('state.stats.periods.today.totalTokens'), stats.periods.today.totalTokens);
      if (scenario === 'changing') assert.ok(report.imageChanges, 'no live-rate image changes');
      return report;
    } finally {
      clearInterval(timer);
      tray?.destroy();
    }
  }
  return { durationMs, onIcons, run };
}

module.exports = { createBaseline, measureProcesses };
