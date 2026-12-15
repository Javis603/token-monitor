// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rootDir = path.join(__dirname, '..', '..');
/** @param {...string} p */
const read = (...p) => fs.readFileSync(path.join(rootDir, ...p), 'utf8');
const { MESSAGES } = require('../../src/electron/renderer/i18n');
const {
  MAX_RECAP_PNG_DATA_URL_LENGTH,
  sanitizeRecapFilename,
  registerDashboardRecapIpc
} = require('../../src/electron/dashboard/recapExportIpc.mts');

const RECAP_RENDERER_FILES = ['model.js', 'skyline.js', 'fx.js', 'chapters.js', 'view.js'];
const readRecapRendererSources = () =>
  RECAP_RENDERER_FILES.map((file) => read('src', 'electron', 'renderer', 'dashboard', 'recap', file)).join('\n');

test('dashboard.html wires recap styles, tab, pane, and scripts without breaking existing script order', () => {
  const html = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.html');
  const cssOrder = [
    html.indexOf('<link rel="stylesheet" href="dashboard.css"'),
    html.indexOf('<link rel="stylesheet" href="recap/recap.css"')
  ];
  assert.ok(cssOrder[0] >= 0 && cssOrder[1] > cssOrder[0]);
  assert.match(html, /id="recapTab"[^>]*data-tab="recap"[^>]*data-i18n="dashboard\.tab\.recap"/);
  assert.match(html, /<section id="recapPane" class="dash-pane dash-recap-pane hidden"><\/section>/);
  const scriptOrder = [
    html.indexOf('<script src="dashboardModel.js"></script>'),
    html.indexOf('<script src="recap/model.js"></script>'),
    html.indexOf('<script src="recap/skyline.js"></script>'),
    html.indexOf('<script src="recap/fx.js"></script>'),
    html.indexOf('<script src="recap/chapters.js"></script>'),
    html.indexOf('<script src="recap/view.js"></script>'),
    html.indexOf('<script src="activitySkyline3d.js"></script>'),
    html.indexOf('<script src="dashboard.js"></script>')
  ];
  assert.ok(scriptOrder.every((idx, pos) => idx >= 0 && (pos === 0 || scriptOrder[pos - 1] < idx)));
});

test('recap renderer modules and recap.css comply with CSP and dashboard CSS policies', () => {
  const recapSources = readRecapRendererSources();
  const recapCss = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'recap.css');
  assert.doesNotMatch(recapSources, /\sstyle=/i);
  assert.doesNotMatch(recapCss, /\.hidden(?![-\w])\s*\{[^}]*\bdisplay\s*:/);
});

test('every bundled locale defines all dashboard.recap.* keys with matching placeholders', () => {
  const recapSources = readRecapRendererSources();
  const viewKeys = [...new Set([...recapSources.matchAll(/["'](dashboard\.recap\.[^"']+)["']/g)].map((m) => m[1]))];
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
  /** @param {string} str */
  const placeholderSig = (str) => [...String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const locale of Object.keys(MESSAGES)) {
    const dict = /** @type {Record<string, string>} */ (/** @type {any} */ (MESSAGES)[locale]);
    const enDict = /** @type {Record<string, string>} */ (MESSAGES.en);
    for (const key of keys) {
      assert.ok(typeof dict[key] === 'string' && dict[key].trim().length > 0, `${locale} missing ${key}`);
      assert.equal(
        placeholderSig(dict[key]),
        placeholderSig(enDict[key]),
        `${locale} placeholder mismatch for ${key}`
      );
      if (locale === 'ko') {
        assert.doesNotMatch(dict[key], /\{(?:day|quietDay|topDay)\}요일/, `ko duplicate weekday suffix in ${key}`);
      }
      if (locale === 'zh-TW') {
        assert.doesNotMatch(dict[key], /[喺嘅咗係唔嗰啲嚟]/, `zh-TW colloquial particle in ${key}`);
      }
    }
  }
});

test('dashboard.js and recap renderer modules enforce Recap 3.0 contracts and pure stage layout', () => {
  const dash = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const skylineJs = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'skyline.js');
  const fxJs = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'fx.js');
  const chaptersJs = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'chapters.js');
  const viewJs = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js');
  const allRecapJs = `${skylineJs}\n${fxJs}\n${chaptersJs}\n${viewJs}`;
  const i18nJs = read('src', 'electron', 'renderer', 'i18n.js');

  assert.doesNotMatch(allRecapJs, /hideCost/);
  assert.doesNotMatch(i18nJs, /dashboard\.recap\.hideCost/);
  assert.match(viewJs, /data-role="fxCv"/);
  assert.match(skylineJs, /function drawBrandIconCanvas/);
  assert.match(fxJs, /function drawStageFx/);
  assert.match(chaptersJs, /function createBrandOrb/);
  assert.match(chaptersJs, /function buildIconBurstLayer/);
  assert.match(viewJs, /Number\.isFinite\(st\.cam\.yaw\)/);
  assert.doesNotMatch(allRecapJs, /snap\.peakAngle/);
  assert.match(viewJs, /rolling365/);
  assert.match(chaptersJs, /data-drum-val|dataset\.drumVal/);
  assert.match(chaptersJs, /function buildFinaleContent\(snap\)/);
  assert.match(chaptersJs, /function buildFinaleDom[\s\S]*buildFinaleContent\(snap\)/);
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
  assert.doesNotMatch(allRecapJs, /\(\s*st\.chap\s*\+\s*1\s*\)\s*%\s*6/);
});

test('recap renderer submodules load cleanly in Node without browser globals', () => {
  const skyline = require('../../src/electron/renderer/dashboard/recap/skyline');
  const fx = require('../../src/electron/renderer/dashboard/recap/fx');
  const chapters = require('../../src/electron/renderer/dashboard/recap/chapters');
  const view = require('../../src/electron/renderer/dashboard/recap/view');
  assert.equal(typeof skyline.drawSkyline, 'function');
  assert.equal(typeof skyline.renderFinalePng, 'function');
  assert.equal(typeof fx.drawStageFx, 'function');
  assert.equal(typeof chapters.createRecapChapterBuilder, 'function');
  assert.equal(typeof view.createRecapController, 'function');
});

test('recapExportIpc enforces sender, PNG, size, and filename validation for dashboard:copyImage and dashboard:saveImage', async () => {
  const main = read('src', 'electron', 'main.js');
  const preload = read('src', 'electron', 'preload.js');
  assert.match(preload, /copyImage:\s*\(dataUrl\)\s*=>\s*ipcRenderer\.invoke\('dashboard:copyImage',\s*dataUrl\)/);
  assert.match(preload, /saveImage:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('dashboard:saveImage',\s*payload\)/);
  assert.match(main, /require\('\.\/dashboard\/recapExportIpc\.mts'\)/);
  assert.match(main, /registerDashboardRecapIpc\(ipcMain,/);

  assert.equal(sanitizeRecapFilename('../../evil name?.png'), 'evil-name-.png');
  assert.equal(sanitizeRecapFilename('my-recap'), 'my-recap.png');
  assert.equal(sanitizeRecapFilename('..'), 'token-monitor-recap.png');
  assert.equal(sanitizeRecapFilename(''), 'token-monitor-recap.png');

  /** @type {Map<string, (event: any, arg?: any) => Promise<any>>} */
  const handlers = new Map();
  const mainFrame = {};
  const webContents = { mainFrame };
  /** @type {Array<[string, string]>} */
  const writtenFiles = [];
  /** @type {any[]} */
  const copiedImages = [];
  /** @type {any} */
  let savedDialogOptions = null;
  let cancelNextDialog = false;

  registerDashboardRecapIpc(
    {
      handle(channel, listener) {
        handlers.set(channel, listener);
      }
    },
    {
      getDashboardWindow: () => ({ webContents, isDestroyed: () => false }),
      nativeImage: {
        createFromDataURL(url) {
          if (url.includes('EMPTY')) return { isEmpty: () => true, toPNG: () => Buffer.alloc(0) };
          return { isEmpty: () => false, toPNG: () => Buffer.from('png-bytes') };
        }
      },
      clipboard: {
        writeImage(img) {
          copiedImages.push(img);
        }
      },
      dialog: {
        async showSaveDialog(_win, opts) {
          savedDialogOptions = opts;
          if (cancelNextDialog) return { canceled: true, filePath: '' };
          return { canceled: false, filePath: '/tmp/out.png' };
        }
      },
      getDownloadsPath: () => path.join('/tmp', 'downloads'),
      writeFile: async (fp, buf) => {
        writtenFiles.push([fp, buf.toString()]);
      }
    }
  );

  const copyHandler = handlers.get('dashboard:copyImage');
  const saveHandler = handlers.get('dashboard:saveImage');
  assert.ok(copyHandler && saveHandler);

  await assert.rejects(() => copyHandler({ sender: {}, senderFrame: mainFrame }, 'data:image/png;base64,AAA'), /unauthorized-dashboard-sender/);
  await assert.rejects(() => copyHandler({ sender: webContents, senderFrame: {} }, 'data:image/png;base64,AAA'), /unauthorized-dashboard-sender/);
  await assert.rejects(() => copyHandler({ sender: webContents, senderFrame: mainFrame }, 'data:image/jpeg;base64,AAA'), /invalid-recap-png/);
  await assert.rejects(
    () => copyHandler({ sender: webContents, senderFrame: mainFrame }, `data:image/png;base64,${'A'.repeat(MAX_RECAP_PNG_DATA_URL_LENGTH)}`),
    /invalid-recap-png/
  );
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

  cancelNextDialog = true;
  const canceledRes = await saveHandler({ sender: webContents, senderFrame: mainFrame }, {
    dataUrl: 'data:image/png;base64,AAAA',
    defaultName: '2026-recap'
  });
  assert.deepEqual(canceledRes, { ok: true, canceled: true });
  assert.equal(writtenFiles.length, 1);
});
