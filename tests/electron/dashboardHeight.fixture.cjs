'use strict';

// Run with node_modules/.bin/electron tests/electron/dashboardHeight.fixture.cjs
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const root = path.resolve(__dirname, '../../src/electron');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dashboard-height-')));
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  // Enough series to wrap the legend and grow the card when switching to bars.
  const perModel = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`Model ${i}`, { tokens: 100 }]));
  const daily = Array.from({ length: 30 }, (_, i) => ({
    date: new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), tokens: 1400, perModel
  })).reverse();
  for (const [channel, value] of Object.entries({
    'settings:get': { language: 'en', reduceMotion: 'off', dashboardStageView: '2d' },
    'stats:get': null, 'dashboard:getHistory': { daily, monthly: [] }, 'plugins:views': [],
    'app:getInfo': { platform: process.platform }, 'stream:status': {}, 'appearance:getNativeMaterial': {}
  })) ipcMain.handle(channel, () => value);

  const win = new BrowserWindow({
    width: 880, height: 800, frame: false, show: false,
    webPreferences: { preload: path.join(root, 'preload.js'), backgroundThrottling: false }
  });
  const ready = once(ipcMain, 'dashboard:ready');
  await win.loadFile(path.join(root, 'renderer/dashboard/dashboard.html'));
  await ready;
  const result = await win.webContents.executeJavaScript(`(async () => {
    const click = selector => document.querySelector(selector).click();
    click('#trendsTab');
    click('[data-stack=model]');
    click('[data-mode=kline]');
    await document.fonts.ready;
    const plot = document.querySelector('#dashChart');
    const card = plot.parentElement;
    const heightAnimation = () => card.getAnimations().find(a => a.effect.getKeyframes().some(k => k.height));
    heightAnimation()?.finish();
    const before = card.offsetHeight;
    click('[data-mode=bars]');
    const glide = heightAnimation();
    if (!glide) throw Error('Expected the legend to expand the Trends card');
    // Sample a real intermediate layout without racing the CI frame rate.
    glide.currentTime = glide.effect.getTiming().duration / 4;
    const during = card.offsetHeight;
    click('#rangeSelect [data-val="7"]');
    const sameClock = heightAnimation() === glide;
    await glide.finished;
    return {
      before, during, after: card.offsetHeight, sameClock,
      bars: plot.querySelectorAll('.bar-stack').length,
      svg: plot.querySelector('svg').viewBox.baseVal.height, plot: plot.clientHeight
    };
  })()`);
  console.log('Dashboard Trends', result);
  assert.ok(result.before < result.during && result.during < result.after);
  assert.equal(result.sameClock, true, 'changing range must preserve the running glide');
  assert.equal(result.bars, 7);
  assert.equal(result.svg, result.plot, 'the redrawn chart must fit the settled plot');
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
