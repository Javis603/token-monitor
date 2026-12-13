'use strict';

// Opt-in workload for test-plugin-trusted-app.cjs. Each invocation gets a new
// Electron process and profile. Sample only at interval boundaries so the
// monitor itself has no repeating timer during the idle scenarios.
const assert = require('node:assert/strict');
const timers = require('node:timers/promises');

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

function baselineOptions(scenario, env, platform) {
  assert.ok(['visible', 'hidden', 'steady', 'changing'].includes(scenario), 'unknown desktop scenario');
  const seconds = Number(env.TM_BASELINE_SECONDS || 30);
  assert.ok(Number.isInteger(seconds) && seconds >= 5 && seconds <= 600, 'choose 5–600 seconds');
  const intervalMs = Number(env.TM_BASELINE_INTERVAL_MS || 500);
  assert.ok(Number.isInteger(intervalMs) && intervalMs >= 500 && intervalMs <= 5000, 'choose a 500–5000 ms interval');
  const trayMode = env.TM_BASELINE_TRAY || '0';
  assert.ok(['0', 'prepare', '1'].includes(trayMode), 'choose tray mode 0, prepare or 1');
  if (trayMode !== '0') assert.equal(platform, 'darwin', 'native tray replay is macOS only');
  const recovery = Number(env.TM_BASELINE_RECOVERY_SECONDS || 0);
  assert.ok(Number.isInteger(recovery) && recovery >= 0 && recovery <= 1800, 'choose 0–1800 seconds of recovery');
  // Observe both the 8 s idle transition and the 3 min removal of the last reading.
  const checkpoints = [10, 60, 190, 600].filter(t => t < recovery);
  if (recovery) checkpoints.push(recovery);
  return { seconds, intervalMs, trayMode, checkpoints };
}

/**
 * @param {string} scenario
 * @param {{app: Pick<Electron.App, 'getAppMetrics'>, screen: Pick<Electron.Screen, 'getAllDisplays'>,
 *   nativeImage?: typeof Electron.nativeImage, Tray?: typeof Electron.Tray}} [electron]
 * @param {NodeJS.ProcessEnv} [env]
 */
function createBaseline(scenario, electron = require('electron'), env = process.env) {
  const { app, nativeImage, screen, Tray } = electron;
  const { prepareTrayIconForPlatform, shouldUseTemplateTrayIcon } = require('../src/electron/tray');
  const { seconds, intervalMs, trayMode, checkpoints } = baselineOptions(scenario, env, process.platform);
  const nativeTray = trayMode === '1';
  let tray;
  let lastImage;
  let confirmChange;
  let deliveries = 0;
  let imageChanges = 0;
  let decodeMs = 0;
  let prepareMs = 0;
  let setImageMs = 0;

  function onIcons(_event, icons) {
    const data = icons.liveTokenRate;
    if (!data) return true;
    deliveries++;
    if (data === lastImage) return true;
    if (trayMode !== '0') {
      const start = performance.now();
      const png = nativeImage.createFromDataURL(data);
      const decoded = performance.now();
      const image = prepareTrayIconForPlatform(png);
      image.setTemplateImage(shouldUseTemplateTrayIcon('liveTokenRate'));
      const prepared = performance.now();
      decodeMs += decoded - start;
      prepareMs += prepared - decoded;
      if (nativeTray) {
        if (tray) {
          tray.setImage(image);
          setImageMs += performance.now() - prepared;
        } else {
          tray = new Tray(image);
        }
      }
    }
    lastImage = data;
    imageChanges++;
    confirmChange?.();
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

    // Each report represents 500 ms of timed model work regardless of delivery cadence.
    const timer = ['steady', 'changing'].includes(scenario) ? setInterval(publish, intervalMs) : null;
    try {
      await timers.setTimeout(5000);
      assert.ok(lastImage, 'live-rate tray renderer did not initialize');
      const checkVisibility = async () => assert.equal(
        await win.webContents.executeJavaScript('isRendererWindowHidden()'), !visible, 'window visibility changed');
      await checkVisibility();
      let before = app.getAppMetrics();
      async function measure(ms) {
        const initialPushes = pushes;
        deliveries = imageChanges = decodeMs = prepareMs = setImageMs = 0;
        const start = performance.now();
        await timers.setTimeout(ms);
        const elapsedMs = performance.now() - start;
        const after = app.getAppMetrics();
        const processes = measureProcesses(before, after, process.platform);
        before = after;
        return { elapsedMs, pushes: pushes - initialPushes, deliveries, imageChanges,
          decodeMs, prepareMs, setImageMs, processes };
      }

      const active = await measure(seconds * 1000);
      clearInterval(timer);
      // The final push can land exactly on the sampling boundary. Allow its
      // asynchronous repaint (coalesced for up to 1 s) without extending the
      // active sample or delaying recovery until after the image arrives.
      const changed = scenario === 'changing' && !active.imageChanges
        ? new Promise(resolve => {
          const timeout = setTimeout(() => resolve(false), 2000);
          confirmChange = () => {
            clearTimeout(timeout);
            confirmChange = undefined;
            resolve(true);
          };
        })
        : true;
      const recovery = [];
      let previous = 0;
      for (const untilSeconds of checkpoints) {
        recovery.push({ untilSeconds, ...await measure((untilSeconds - previous) * 1000) });
        previous = untilSeconds;
      }
      await checkVisibility();
      if (timer) assert.equal(await win.webContents.executeJavaScript('state.stats.periods.today.totalTokens'), stats.periods.today.totalTokens);
      assert.ok(await changed, 'no live-rate image changes');
      return {
        scenario, nativeTray, trayMode, intervalMs, ...active, recovery,
        platform: process.platform, arch: process.arch, electron: process.versions.electron,
        displays: screen.getAllDisplays().map(({ scaleFactor, displayFrequency }) => ({ scaleFactor, displayFrequency }))
      };
    } finally {
      clearInterval(timer);
      tray?.destroy();
    }
  }
  return { durationMs: (seconds + (checkpoints.at(-1) || 0)) * 1000, onIcons, run };
}

module.exports = { baselineOptions, createBaseline, measureProcesses };
