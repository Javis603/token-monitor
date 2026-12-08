'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const rootDir = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(rootDir, ...p), 'utf8');
const { MESSAGES } = require('../../src/electron/renderer/i18n');

test('dashboard.html wires recap styles, tab, pane, and scripts without breaking existing script order', () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const cssOrder = [
    html.indexOf('<link rel="stylesheet" href="dashboard.css"'),
    html.indexOf('<link rel="stylesheet" href="recap.css"')
  ];
  assert.ok(cssOrder[0] >= 0 && cssOrder[1] > cssOrder[0]);
  assert.match(html, /id="recapTab"[^>]*data-tab="recap"[^>]*data-i18n="dashboard\.tab\.recap"/);
  assert.match(html, /<section id="recapPane" class="dash-pane dash-recap-pane hidden"><\/section>/);
  const scriptOrder = [
    html.indexOf('<script src="dashboardModel.js"></script>'),
    html.indexOf('<script src="recapModel.js"></script>'),
    html.indexOf('<script src="recapView.js"></script>'),
    html.indexOf('<script src="activitySkyline3d.js"></script>'),
    html.indexOf('<script src="dashboard.js"></script>')
  ];
  assert.ok(scriptOrder.every((idx, pos) => idx >= 0 && (pos === 0 || scriptOrder[pos - 1] < idx)));
});

test('recapView.js and recap.css comply with CSP and dashboard CSS policies', () => {
  const viewJs = read('src', 'electron', 'renderer', 'dashboard', 'recapView.js');
  const recapCss = read('src', 'electron', 'renderer', 'dashboard', 'recap.css');
  assert.doesNotMatch(viewJs, /\sstyle=/i);
  assert.doesNotMatch(recapCss, /\.hidden(?![-\w])\s*\{[^}]*\bdisplay\s*:/);
});

test('every bundled locale defines all dashboard.recap.* keys with matching placeholders', () => {
  const viewJs = read('src', 'electron', 'renderer', 'dashboard', 'recapView.js');
  const viewKeys = [...new Set([...viewJs.matchAll(/["'](dashboard\.recap\.[^"']+)["']/g)].map((m) => m[1]))];
  const keys = Object.keys(MESSAGES.en).filter((k) => k === 'dashboard.tab.recap' || k.startsWith('dashboard.recap.'));
  assert.ok(keys.length >= 120, `expected recap translation keys, saw ${keys.length}`);
  for (const viewKey of viewKeys) {
    assert.ok(keys.includes(viewKey), `en missing view key ${viewKey}`);
  }
  for (const enKey of keys) {
    if (enKey.startsWith('dashboard.recap.')) {
      assert.ok(viewKeys.includes(enKey), `unused recap translation key in en: ${enKey}`);
    }
  }
  const placeholderSig = (str) => [...String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const locale of Object.keys(MESSAGES)) {
    for (const key of keys) {
      assert.ok(typeof MESSAGES[locale][key] === 'string' && MESSAGES[locale][key].trim().length > 0, `${locale} missing ${key}`);
      assert.equal(
        placeholderSig(MESSAGES[locale][key]),
        placeholderSig(MESSAGES.en[key]),
        `${locale} placeholder mismatch for ${key}`
      );
      if (locale === 'ko') {
        assert.doesNotMatch(MESSAGES[locale][key], /\{(?:day|quietDay|topDay)\}요일/, `ko duplicate weekday suffix in ${key}`);
      }
      if (locale === 'zh-TW') {
        assert.doesNotMatch(MESSAGES[locale][key], /[喺嘅咗係唔嗰啲嚟]/, `zh-TW colloquial particle in ${key}`);
      }
    }
  }
});

test('dashboard.js and recapView.js enforce Recap 3.0 contracts and pure stage layout', () => {
  const dash = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const viewJs = read('src', 'electron', 'renderer', 'dashboard', 'recapView.js');
  const i18nJs = read('src', 'electron', 'renderer', 'i18n.js');

  assert.doesNotMatch(viewJs, /hideCost/);
  assert.doesNotMatch(i18nJs, /dashboard\.recap\.hideCost/);
  assert.match(viewJs, /data-role="fxCv"/);
  assert.match(viewJs, /function drawBrandIconCanvas/);
  assert.match(viewJs, /function drawStageFx/);
  assert.match(viewJs, /function createBrandOrb/);
  assert.match(viewJs, /function buildIconBurstLayer/);
  assert.match(viewJs, /Number\.isFinite\(st\.cam\.yaw\)/);
  assert.doesNotMatch(viewJs, /snap\.peakAngle/);
  assert.match(viewJs, /rolling365/);
  assert.match(viewJs, /data-drum-val/);
  assert.match(viewJs, /buildFinaleContent\(snap\)/);
  assert.match(viewJs, /function buildFinaleDom[\s\S]*buildFinaleContent\(snap\)/);
  assert.match(viewJs, /function exportDataUrl[\s\S]*buildFinaleContent\(snap\)/);

  const shellSlice = viewJs.slice(viewJs.indexOf('function buildDomShell'), viewJs.indexOf('function createRecapController'));
  const bottomIdx = shellSlice.indexOf('recap-bottom');
  assert.ok(bottomIdx > 0);
  const aboveBottom = shellSlice.slice(0, bottomIdx);
  assert.doesNotMatch(aboveBottom, /data-role="stBars"|data-act="pause"|data-act="prev"|data-act="next"|data-act="replay"/);

  assert.match(dash, /els\.periodSelect[\s\S]*recap|recap[\s\S]*els\.periodSelect/);
  assert.match(dash, /needed:\s*\(\)\s*=>\s*\(state\.periodKey\s*===\s*'allTime'\s*\|\|\s*state\.tab\s*===\s*'recap'/);
  assert.match(dash, /function renderRecap\(\)[\s\S]*allTimeSessions\?\.ensure\?\.\(\)/);
  assert.match(dash, /function renderRecap\(\)[\s\S]*ensureSyncedSessionPages\?\.\('allTime'\)/);
  const updateBlock = dash.match(/recapController\.update\(\{[\s\S]*?\}\)/);
  assert.ok(updateBlock);
  assert.match(updateBlock[0], /sessions:\s*recapSessions[\s\S]*projects:\s*recapProjects[\s\S]*deviceNames[\s\S]*detailKey:/);
  assert.doesNotMatch(updateBlock[0], /snapshot\?\.id/);
  assert.doesNotMatch(viewJs, /\(\s*st\.chap\s*\+\s*1\s*\)\s*%\s*6/);
});

test('main.js enforces sender, PNG, size, and filename validation for dashboard:copyImage and dashboard:saveImage', async () => {
  const main = read('src', 'electron', 'main.js');
  const preload = read('src', 'electron', 'preload.js');
  assert.match(preload, /copyImage:\s*\(dataUrl\)\s*=>\s*ipcRenderer\.invoke\('dashboard:copyImage',\s*dataUrl\)/);
  assert.match(preload, /saveImage:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('dashboard:saveImage',\s*payload\)/);

  const start = main.indexOf('  const decodeDashboardRecapPng = (event, dataUrl) => {');
  const end = main.indexOf("  ipcMain.handle('stats:fixedPeriod'", start);
  assert.ok(start >= 0 && end > start);

  const handlers = new Map();
  const mainFrame = {};
  const webContents = { mainFrame };
  const writtenFiles = [];
  const copiedImages = [];
  let savedDialogOptions = null;

  const ctx = {
    ipcMain: { handle: (name, cb) => handlers.set(name, cb) },
    dashboardWindow: { webContents, isDestroyed: () => false },
    nativeImage: {
      createFromDataURL(url) {
        if (url.includes('EMPTY')) return { isEmpty: () => true };
        return { isEmpty: () => false, toPNG: () => Buffer.from('png-bytes') };
      }
    },
    clipboard: { writeImage: (img) => copiedImages.push(img) },
    path,
    app: { getPath: (name) => path.join('/tmp', name) },
    dialog: {
      showSaveDialog: async (_win, opts) => {
        savedDialogOptions = opts;
        return { canceled: false, filePath: '/tmp/out.png' };
      }
    },
    fs: { promises: { writeFile: async (fp, buf) => writtenFiles.push([fp, buf.toString()]) } }
  };
  vm.runInNewContext(main.slice(start, end), ctx);

  const copyHandler = handlers.get('dashboard:copyImage');
  const saveHandler = handlers.get('dashboard:saveImage');
  await assert.rejects(() => copyHandler({ sender: {}, senderFrame: mainFrame }, 'data:image/png;base64,AAA'), /unauthorized-dashboard-sender/);
  await assert.rejects(() => copyHandler({ sender: webContents, senderFrame: mainFrame }, 'data:image/jpeg;base64,AAA'), /invalid-recap-png/);
  await assert.rejects(() => copyHandler({ sender: webContents, senderFrame: mainFrame }, 'data:image/png;base64,EMPTY'), /empty-recap-png/);

  const copyRes = await copyHandler({ sender: webContents, senderFrame: mainFrame }, 'data:image/png;base64,AAAA');
  assert.equal(copyRes.ok, true);
  assert.equal(copiedImages.length, 1);

  const saveRes = await saveHandler({ sender: webContents, senderFrame: mainFrame }, {
    dataUrl: 'data:image/png;base64,AAAA',
    defaultName: '../../evil name?.png'
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.canceled, false);
  assert.equal(savedDialogOptions.defaultPath, path.join('/tmp', 'downloads', 'evil-name-.png'));
  assert.deepEqual(writtenFiles, [['/tmp/out.png', 'png-bytes']]);
});
