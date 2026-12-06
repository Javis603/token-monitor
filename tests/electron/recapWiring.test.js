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
        assert.doesNotMatch(MESSAGES[locale][key], /\{(?:day|quietDay)\}요일/, `ko duplicate weekday suffix in ${key}`);
      }
    }
  }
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
