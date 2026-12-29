// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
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
const {
  VIDEO_PRESETS,
  resolveVideoPreset,
  resolveVideoFormat,
  sanitizeRecapVideoFilename,
  registerDashboardRecapVideoIpc
} = require('../../src/electron/dashboard/recapVideoExport.mts');
const { listVideoMimeTypes, pickVideoMimeType, prepareVideoSnapshot } = require('../../src/electron/renderer/dashboard/recap/view');

const RECAP_RENDERER_FILES = ['model.js', 'formations.js', 'engine.js', 'stage.js', 'story.js', 'card.js', 'view.js'];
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
    ...RECAP_RENDERER_FILES.map((file) => html.indexOf(`<script src="recap/${file}"></script>`)),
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
  assert.ok(keys.length >= 100, `expected recap translation keys, saw ${keys.length}`);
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

test('dashboard.js feeds the recap controller all-time sessions, device names and each year\'s return', () => {
  const dash = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  assert.match(dash, /els\.periodSelect[\s\S]*recap|recap[\s\S]*els\.periodSelect/);
  assert.match(dash, /needed:\s*\(\)\s*=>\s*\(state\.periodKey\s*===\s*'allTime'\s*\|\|\s*state\.tab\s*===\s*'recap'/);
  const body = dash.match(/function renderRecap\(\)[\s\S]*?\n\}/)?.[0] || '';
  assert.match(body, /allTimeSessions\?\.ensure\?\.\(\)/);
  assert.match(body, /ensureSyncedSessionPages\?\.\('allTime'\)/);
  // A shared device goes by the name its owner gave it.
  assert.match(body, /dev\?\.displayName \|\| dev\?\.deviceName/);
  // Subscriptions cover every device, so a single one has no return of its own.
  assert.match(body, /effectiveDeviceId === 'all' \? getDashboardSubscriptions\(\)\?\.getYearValues\(\)/);
  // Noted whenever history arrives, not only when the recap is opened.
  assert.match(dash, /state\.history = history;\n\s*if \(typeof noteRecapYears === 'function'\) noteRecapYears\(history\);/);
  assert.match(body, /yearNotes: storedRecapYearNotes\(\)\[recapNotesKey\(effectiveDeviceId\)\]/);
  // A row for every session ever takes longer than a frame, and usage arrives every few seconds.
  assert.match(body, /const recapSessions = \(\) => \(periodData\n\s*\? modelApi\.buildSessionList\(/, 'rows are built when the story is, not at every push');
  assert.match(body, /sessionWeight: window\.TokenMonitorRecapModel\.weighSessions\(recapStats, effectiveDeviceId, window\.TokenMonitorSessionLive\?\.isGrokBotSession\)/);
  assert.match(body, /recapController\.update\(\{[\s\S]*sessions: recapSessions[\s\S]*titlesKey:[\s\S]*sessionTitlesEnabled/);
  assert.match(body, /reduceMotion: prefersReducedMotion\n/, 'the preference is read when it is needed, not once');
});

test('each year sets its own payments against its own usage', () => {
  const vm = require('node:vm');
  const subscriptionApi = require('../../src/shared/subscriptionDisplay');
  /** @type {any} */
  const window = {
    TokenMonitorSubscriptionDisplay: { ...subscriptionApi, todayString: () => '2027-01-20' },
    TokenMonitorLimitProviders: { limitProviderForClient: (/** @type {string} */ client) => client }
  };
  vm.runInContext(read('src', 'electron', 'renderer', 'dashboard', 'subscriptionsView.js'), vm.createContext({ window }));
  const month = (/** @type {string} */ id, /** @type {number} */ cost) => ({ month: id, perClient: { codex: { cost } } });
  let startDate = '2026-11-01';
  /** @type {any} */
  let history = { monthly: [month('2026-10', 100), month('2026-11', 300), month('2026-12', 500), month('2027-01', 40)] };
  const currencyApi = require('../../src/shared/currency');
  const controller = window.TokenMonitorDashboardSubscriptions.createDashboardSubscriptionsController({
    getSettings: () => ({ subscriptions: [{ id: 'a', provider: 'codex', amountMinor: 2000, currency: 'USD', interval: 'month', intervalCount: 1, startDate }] }),
    getStats: () => ({ periods: { month: { clientCosts: { codex: 70 } } } }),
    getHistory: () => history,
    currencyApi
  });
  // Two payments in 2026 against November and December, one so far in 2027.
  const values = JSON.parse(JSON.stringify(controller.getYearValues()));
  assert.deepEqual(values, {
    2026: { multiple: 20, usageUsd: 800, paidUsd: 40 },
    2027: { multiple: 3.5, usageUsd: 70, paidUsd: 20 }
  });

  // November's first payment can only leave out the days before it that are known one by one.
  history = { ...history, dailyTotals: [{ date: '2026-11-04', tokens: 9 }, { date: '2026-11-20', tokens: 9 }], daily: [] };
  startDate = '2026-11-15';
  assert.equal(controller.getYearValues()['2026'], null);
  history.daily = [{ date: '2026-11-04', tokens: 9, perClient: { codex: { cost: 90 } } }];
  assert.equal(controller.getYearValues()['2026'].usageUsd, 710);
  history = null;
  assert.deepEqual(JSON.parse(JSON.stringify(controller.getYearValues())), { 2027: null }, 'no return until the history has arrived');
});

test('what a year noted stays with the place it came from', () => {
  const vm = require('node:vm');
  const dash = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const { noteYear } = require('../../src/electron/renderer/dashboard/recap/model');
  /** @type {Map<string, string>} */
  const kept = new Map();
  const context = vm.createContext({
    state: { settings: { hubMode: 'local' } }, window: { TokenMonitorRecapModel: { noteYear } },
    localStorage: { getItem: (/** @type {string} */ key) => kept.get(key) ?? null, setItem: (/** @type {string} */ key, /** @type {string} */ value) => kept.set(key, value) }
  });
  vm.runInContext(dash.slice(dash.indexOf('const RECAP_YEAR_NOTES_KEY'), dash.indexOf('function renderRecap()')), context);
  const year = (/** @type {number} */ maxConcurrentSessions) => ({ daily: [{ date: '2026-12-31', tokens: 5 }], summary: { activeDaysComplete: true, timeMetrics: { maxConcurrentSessions, longestContinuousMs: 1 } } });
  /** @param {any} settings @param {any} [history] */
  const read2026 = (settings, history) => {
    context.state.settings = settings;
    context.history = history;
    return vm.runInContext("if (history) noteRecapYears(history); storedRecapYearNotes()[recapNotesKey('all')]?.['2026']?.maxConcurrent", context);
  };
  assert.equal(read2026({ hubMode: 'local' }, { ...year(4), deviceHistories: [{ deviceId: 'mac', history: year(4) }] }), 4);
  assert.equal(read2026({ hubMode: 'client', hubUrl: 'https://a.example' }), undefined);
  assert.equal(read2026({ hubMode: 'client', hubUrl: 'https://a.example' }, year(9)), 9);
  assert.equal(read2026({ hubMode: 'client', hubUrl: 'https://b.example' }), undefined);
  assert.equal(read2026({ hubMode: 'local' }), 4);
  const mac = "storedRecapYearNotes()[recapNotesKey('mac')]?.['2026']?.maxConcurrent";
  assert.equal(vm.runInContext(mac, context), 4);
  context.state.settings = { hubMode: 'client', hubUrl: 'https://a.example' };
  assert.equal(vm.runInContext(mac, context), undefined, 'another hub may know another device by that id');
});

test('recap text follows the text size setting; only the window and the disc size the rest', () => {
  const css = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'recap.css');
  const fixed = [...css.matchAll(/^.*font(?:-size)?:[^;]*?(?<![\d.(])\d+(?:\.\d+)?px[^;]*;.*$/gm)].map((m) => m[0].trim())
    .filter((line) => !/var\(--ui-text-scale, 1\)|clamp\(|var\(--r, /.test(line));
  assert.deepEqual(fixed, ['.recap-title { font-size: 23px; }']);
  assert.match(read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js'), /lookKey: JSON\.stringify\(\[[^\n]*state\.settings\?\.textSize/);
});

test('a running cost is written out in full beside the running token count', () => {
  const vm = require('node:vm');
  const dash = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  const start = dash.indexOf('function formatRecapCostInFull(');
  const source = dash.slice(start, dash.indexOf('\n}\n', start) + 3);
  /** @param {string} currency */
  const format = (currency) => new vm.Script(`${source}; formatRecapCostInFull`).runInNewContext(vm.createContext({
    state: { currency }, currencyApi: require('../../src/shared/currency')
  }));
  assert.equal(format('USD')(164_108.4, 233_700), '$164,108');
  assert.equal(format('USD')(3.2, 233_700), '$3', 'cents would vanish halfway');
  assert.equal(format('USD')(3.2, 42), '$3.20');
  const view = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js');
  assert.match(view, /ui\.liveCost\.textContent = st\.fmt\.moneyInFull\(/);
});

test('playback keeps time when motion is turned off or on along the way', () => {
  const view = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js');
  const update = view.slice(view.indexOf('update(props) {'), view.indexOf('setActive(on) {'));
  // The timer reads the new preference, so it has to be taken up first.
  assert.match(update, /if \(st\.still === reduceMotion\(\)\) return;[\s\S]*?st\.still = !st\.still;[\s\S]*?if \(st\.still\) st\.beat = beats\(\)\.length - 1;[\s\S]*?keepTime\(\);/);
  assert.equal(update.match(/keepTime\(\)/g)?.length, 1);
  // Frames drawn for a moving pointer must not count the same seconds again.
  assert.match(view, /if \(!st\.playing \|\| !st\.still\) clockwork\(dt\);/);
  assert.match(view, /stage\.wake\(\);\s*keepTime\(\);/);
});

test('another source of usage starts the story over', () => {
  assert.match(read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js'), /sourceKey: state\.stats\?\.snapshot\?\.source \?\? null,/);
  assert.match(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js'), /const scope = !was \|\| \['sourceKey', /);
});

test('each visit tells the latest, also when only names have changed', () => {
  assert.match(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js'), /if \(scope \|\| st\.fromStart \|\| !st\.snap\.hasData \|\| !st\.active \|\| outgrown\(/);
});

test('a source without usage takes the last picture off the stage', () => {
  // The running count would otherwise ask an absent picture how far it has come.
  assert.match(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js'), /if \(!snap\.hasData\) \{\s*stage\.clear\(\);[\s\S]*?ui\.liveTitle = null;[\s\S]*?return;/);
  assert.match(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'recap.css'), /\.is-blank :is\(\.recap-canvas, \.recap-core, \.recap-hand\) \{ visibility: hidden; \}/);
});

test('the figure in the disc is scaled with the camera, never given a new font size', () => {
  // Every new size builds its own fonts: 360 MB of them over one ending.
  const view = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js');
  assert.deepEqual(view.match(/ui\.core\.style\.setProperty\([^)]*\)/g), ["ui.core.style.setProperty('--r', `${CORE_PX}px`)"]);
});

test('the recap loads in the page\'s script order with no module loader', () => {
  const vm = require('node:vm');
  /** @type {any} */
  const window = { TokenMonitorUsageCharts: require('../../src/electron/renderer/usageCharts') };
  const context = vm.createContext({ window });
  for (const file of RECAP_RENDERER_FILES) {
    vm.runInContext(read('src', 'electron', 'renderer', 'dashboard', 'recap', file), context, { filename: file });
  }
  assert.equal(typeof window.TokenMonitorRecapView.createRecapController, 'function');
  assert.equal(window.TokenMonitorRecapModel.buildRecapSnapshot({ daily: [{ date: '2026-06-01', tokens: 5 }] }, { todayKey: '2026-12-06' }).totalTokens, 5);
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
  const copied = [];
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
      clipboard: { async write(items) { copied.push(...items); } },
      ClipboardItem: /** @type {any} */ (class { constructor(/** @type {any} */ data) { this.data = data; } }),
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
  assert.deepEqual(copied.map((item) => Object.keys(item.data)), [['image/png']]);
  assert.equal(copied[0].data['image/png'].type, 'image/png');
  assert.equal(await copied[0].data['image/png'].text(), 'png-bytes');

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

test('recapVideoExport validates presets, formats, filenames, codec preference, and cost stripping', () => {
  assert.deepEqual(resolveVideoPreset('4:5'), { ratio: '4:5', ...VIDEO_PRESETS['4:5'] });
  assert.deepEqual(resolveVideoPreset('1:1'), { ratio: '1:1', ...VIDEO_PRESETS['1:1'] });
  assert.deepEqual(resolveVideoPreset('16:9'), { ratio: '16:9', ...VIDEO_PRESETS['16:9'] });
  assert.deepEqual(resolveVideoPreset('unknown'), { ratio: '16:9', ...VIDEO_PRESETS['16:9'] });

  assert.deepEqual(resolveVideoFormat('video/mp4;codecs=avc1.640028'), {
    mimeType: 'video/mp4;codecs=avc1.640028',
    ext: 'mp4',
    filterName: 'MP4 Video'
  });
  assert.deepEqual(resolveVideoFormat('video/webm;codecs=vp9'), {
    mimeType: 'video/webm;codecs=vp9',
    ext: 'webm',
    filterName: 'WebM Video'
  });
  assert.deepEqual(resolveVideoFormat('text/plain'), {
    mimeType: '',
    ext: 'mp4',
    filterName: 'MP4 Video'
  });

  assert.equal(sanitizeRecapVideoFilename('../../my video?.webm', 'mp4'), 'my-video-.mp4');
  assert.equal(sanitizeRecapVideoFilename('2026-recap', 'webm'), '2026-recap.webm');
  assert.equal(sanitizeRecapVideoFilename('..', 'mp4'), 'token-monitor-recap.mp4');
  assert.equal(sanitizeRecapVideoFilename('', 'mp4'), 'token-monitor-recap.mp4');

  assert.deepEqual(
    listVideoMimeTypes((t) => t === 'video/webm;codecs=vp9' || t === 'video/mp4;codecs=avc1.42E01E'),
    ['video/mp4;codecs=avc1.42E01E', 'video/webm;codecs=vp9']
  );
  assert.deepEqual(
    pickVideoMimeType((t) => t === 'video/webm;codecs=vp9' || t === 'video/mp4;codecs=avc1.42E01E'),
    { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' }
  );
  assert.deepEqual(
    pickVideoMimeType((t) => t === 'video/webm;codecs=vp9'),
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' }
  );
  assert.deepEqual(pickVideoMimeType(() => false), { mimeType: '', ext: 'mp4' });

  const sampleSnap = {
    hasData: true,
    rangeId: '2026',
    cost: { total: 123 },
    value: { multiple: 2, paidUsd: 10, usageUsd: 20 },
    chapterIds: ['open', 'year', 'value', 'finale']
  };
  assert.equal(prepareVideoSnapshot(sampleSnap, true), sampleSnap);
  assert.deepEqual(prepareVideoSnapshot(sampleSnap, false), {
    hasData: true,
    rangeId: '2026',
    cost: null,
    value: null,
    chapterIds: ['open', 'year', 'finale']
  });
  const unpricedWithValue = {
    hasData: true,
    rangeId: '2026',
    cost: null,
    value: { multiple: 2, paidUsd: 10, usageUsd: 20 },
    chapterIds: ['open', 'value', 'finale']
  };
  assert.deepEqual(prepareVideoSnapshot(unpricedWithValue, false), {
    hasData: true,
    rangeId: '2026',
    cost: null,
    value: null,
    chapterIds: ['open', 'finale']
  });
});

test('recapVideoExportIpc wires preload, main, offscreen page, save dialog, and cancellation cleanly', async () => {
  const main = read('src', 'electron', 'main.js');
  const preload = read('src', 'electron', 'preload.js');
  const videoHtml = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'videoExport.html');
  const videoJs = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'videoExport.js');
  assert.match(preload, /saveVideo:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('dashboard:saveVideo',\s*payload\)/);
  assert.match(preload, /cancelVideo:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('dashboard:cancelVideo'\)/);
  assert.match(preload, /onVideoProgress:\s*\(callback\)\s*=>/);
  assert.match(main, /require\('\.\/dashboard\/recapVideoExport\.mts'\)/);
  assert.match(main, /registerDashboardRecapVideoIpc\(ipcMain,/);
  assert.match(main, /recapVideoExporter\?\.cancelActive\(\)/);
  assert.match(videoHtml, /vendorPresentation\.js"><\/script>\s*<script src="\.\.\/\.\.\/rowIconMasks\.js"><\/script>/);
  assert.doesNotMatch(videoHtml, /\sstyle=/i);
  assert.doesNotMatch(videoJs, /\sstyle=/i);

  /** @type {Map<string, (event: any, arg?: any) => Promise<any>>} */
  const handlers = new Map();
  const dashMainFrame = {};
  /** @type {any[]} */
  const progressEvents = [];
  const dashWebContents = {
    mainFrame: dashMainFrame,
    send(/** @type {string} */ channel, /** @type {any} */ data) {
      if (channel === 'dashboard:videoProgress') progressEvents.push(data);
    }
  };
  /** @type {any} */
  let displayMediaHandler = null;
  /** @type {any} */
  let lastWindow = null;
  const currentWindow = () => /** @type {any} */ (lastWindow);
  /** @type {Array<any>} */
  const dialogCalls = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-recap-video-'));
  const listTempFiles = () => fs.readdirSync(tmpDir).filter((name) => name.startsWith('.token-monitor-recap-'));
  /** @type {((opts: any) => Promise<any>) | null} */
  let customDialog = null;
  let cancelDialog = false;
  let failDownloadsPathOnce = false;
  let nextTargetPath = path.join(tmpDir, 'out.webm');

  const controller = registerDashboardRecapVideoIpc(
    {
      handle(channel, listener) {
        handlers.set(channel, listener);
      }
    },
    {
      getDashboardWindow: () => ({ webContents: dashWebContents, isDestroyed: () => false }),
      dialog: {
        async showSaveDialog(_win, opts) {
          dialogCalls.push(opts);
          if (customDialog) {
            const fn = customDialog;
            customDialog = null;
            return fn(opts);
          }
          if (cancelDialog) return { canceled: true, filePath: '' };
          return { canceled: false, filePath: nextTargetPath };
        }
      },
      getDownloadsPath: () => {
        if (failDownloadsPathOnce) {
          failDownloadsPathOnce = false;
          throw new Error('downloads-unavailable');
        }
        return '/tmp/downloads';
      },
      getSession: () => ({
        setDisplayMediaRequestHandler(handler) {
          displayMediaHandler = handler;
        }
      }),
      createWindow(options) {
        const workerMainFrame = {};
        let destroyed = false;
        const win = {
          options,
          isDestroyed: () => destroyed,
          destroy() { destroyed = true; },
          setContentSize() {},
          on() {},
          async loadFile() {},
          webContents: {
            mainFrame: workerMainFrame,
            setFrameRate() {},
            setZoomFactor() {},
            setWindowOpenHandler() {},
            send() {},
            on() {}
          }
        };
        lastWindow = win;
        return /** @type {any} */ (win);
      },
      videoHtmlPath: '/fake/videoExport.html',
      videoPreloadPath: '/fake/recapVideoPreload.js'
    }
  );

  try {
    const saveVideo = handlers.get('dashboard:saveVideo');
    const cancelVideo = handlers.get('dashboard:cancelVideo');
    const getJob = handlers.get('recapVideo:getJob');
    const sendProgress = handlers.get('recapVideo:progress');
    const sendDone = handlers.get('recapVideo:done');
    assert.ok(saveVideo && cancelVideo && getJob && sendProgress && sendDone);

    const validPayload = {
      snap: { hasData: true, rangeId: '2026', chapterIds: ['open', 'year', 'finale'] },
      ratio: '4:5',
      light: false,
      hideNames: true,
      showCost: true,
      currency: 'EUR',
      currencyRates: { EUR: 2, BAD: -1, ignored: 'x' },
      mimeType: 'video/mp4;codecs=avc1.640028',
      defaultName: 'token-monitor-2026-4x5.mp4'
    };

    await assert.rejects(() => saveVideo({ sender: {}, senderFrame: dashMainFrame }, validPayload), /unauthorized-dashboard-sender/);
    await assert.rejects(() => saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, { snap: { hasData: false } }), /invalid-recap-video-payload/);

    // Happy path: record offscreen, release window, then open save dialog with exact final extension (.webm).
    const exportPromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const win1 = currentWindow();
    assert.ok(win1);
    assert.equal(win1.options.width, 1080);
    assert.equal(win1.options.height, 1350);
    assert.equal(typeof displayMediaHandler, 'function');

    // Display-media requests from any other frame are denied via Electron's documented callback(null).
    /** @type {any[]} */
    const deniedCalls = [];
    displayMediaHandler({ frame: {} }, (/** @type {any} */ streams) => deniedCalls.push(streams));
    assert.deepEqual(deniedCalls, [null]);

    // Concurrent export rejected immediately (synchronous ownership).
    await assert.rejects(() => saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload), /recap-video-in-progress/);

    // Unauthorized worker rejected.
    await assert.rejects(() => getJob({ sender: {}, senderFrame: win1.webContents.mainFrame }), /unauthorized-video-worker/);

    const workerEvent = { sender: win1.webContents, senderFrame: win1.webContents.mainFrame };
    const job = await getJob(workerEvent);
    assert.equal(job.ratio, '4:5');
    assert.equal(job.hideNames, true);
    assert.deepEqual(job.currencyRates, { EUR: 2 });

    await sendProgress(workerEvent, { id: job.id, progress: 0.5 });
    assert.ok(progressEvents.some((e) => e.active === true && e.progress === 0.5));

    assert.deepEqual(await sendDone(workerEvent, { id: job.id, ext: 'webm', data: new Uint8Array([1, 2, 3, 4, 5]) }), { ok: true });

    const doneRes = await exportPromise;
    assert.deepEqual(doneRes, { ok: true, canceled: false, filePath: nextTargetPath, ext: 'webm' });
    assert.equal(dialogCalls[0].defaultPath, path.join('/tmp/downloads', 'token-monitor-2026-4x5.webm'));
    assert.deepEqual(dialogCalls[0].filters, [{ name: 'WebM Video', extensions: ['webm'] }]);
    assert.deepEqual([...fs.readFileSync(nextTargetPath)], [1, 2, 3, 4, 5]);
    assert.deepEqual(listTempFiles(), []);
    if (process.platform !== 'win32') {
      const refPath = path.join(tmpDir, 'ref-umask.bin');
      fs.writeFileSync(refPath, Buffer.from([0]));
      assert.equal(fs.statSync(nextTargetPath).mode & 0o777, fs.statSync(refPath).mode & 0o777);
      fs.unlinkSync(refPath);
    }
    assert.equal(win1.isDestroyed(), true);
    assert.equal(displayMediaHandler, null);

    // Overwriting an existing file replaces it atomically, keeps normal permissions, and leaves no temp file.
    const overwritePromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const winOw = currentWindow();
    const jobOw = await getJob({ sender: winOw.webContents, senderFrame: winOw.webContents.mainFrame });
    assert.deepEqual(
      await sendDone({ sender: winOw.webContents, senderFrame: winOw.webContents.mainFrame }, { id: jobOw.id, ext: 'webm', data: new Uint8Array([6, 7, 8]) }),
      { ok: true }
    );
    assert.deepEqual(await overwritePromise, { ok: true, canceled: false, filePath: nextTargetPath, ext: 'webm' });
    assert.deepEqual([...fs.readFileSync(nextTargetPath)], [6, 7, 8]);
    assert.deepEqual(listTempFiles(), []);

    // Overwriting an existing private (0600) file preserves its restrictive mode on POSIX.
    if (process.platform !== 'win32') {
      const privatePath = path.join(tmpDir, 'private.mp4');
      fs.writeFileSync(privatePath, Buffer.from([0]), { mode: 0o600 });
      fs.chmodSync(privatePath, 0o600);
      nextTargetPath = privatePath;
      const privatePromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
      const winPriv = currentWindow();
      const jobPriv = await getJob({ sender: winPriv.webContents, senderFrame: winPriv.webContents.mainFrame });
      assert.deepEqual(
        await sendDone({ sender: winPriv.webContents, senderFrame: winPriv.webContents.mainFrame }, { id: jobPriv.id, ext: 'mp4', data: new Uint8Array([9, 8, 7]) }),
        { ok: true }
      );
      assert.deepEqual(await privatePromise, { ok: true, canceled: false, filePath: privatePath, ext: 'mp4' });
      assert.deepEqual([...fs.readFileSync(privatePath)], [9, 8, 7]);
      assert.equal(fs.statSync(privatePath).mode & 0o777, 0o600);
      assert.deepEqual(listTempFiles(), []);
      nextTargetPath = path.join(tmpDir, 'out.webm');
    }

    // Failed write (missing parent dir) and failed rename (target is a directory) reject cleanly and leave no temp file.
    nextTargetPath = path.join(tmpDir, 'missing-parent', 'nope.mp4');
    const writeFailPromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const winWf = currentWindow();
    const jobWf = await getJob({ sender: winWf.webContents, senderFrame: winWf.webContents.mainFrame });
    assert.deepEqual(
      await sendDone({ sender: winWf.webContents, senderFrame: winWf.webContents.mainFrame }, { id: jobWf.id, ext: 'mp4', data: new Uint8Array([2, 2]) }),
      { ok: false }
    );
    await assert.rejects(() => writeFailPromise, /recap-video-save-failed/);
    assert.deepEqual(listTempFiles(), []);

    const dirConflictPath = path.join(tmpDir, 'dir-conflict.mp4');
    fs.mkdirSync(dirConflictPath);
    nextTargetPath = dirConflictPath;
    const renameFailPromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const winRf = currentWindow();
    const jobRf = await getJob({ sender: winRf.webContents, senderFrame: winRf.webContents.mainFrame });
    assert.deepEqual(
      await sendDone({ sender: winRf.webContents, senderFrame: winRf.webContents.mainFrame }, { id: jobRf.id, ext: 'mp4', data: new Uint8Array([3, 3]) }),
      { ok: false }
    );
    await assert.rejects(() => renameFailPromise, /recap-video-save-failed/);
    assert.deepEqual(listTempFiles(), []);
    assert.deepEqual([...fs.readFileSync(path.join(tmpDir, 'out.webm'))], [6, 7, 8]);
    nextTargetPath = path.join(tmpDir, 'out.webm');

    // Canceling save dialog leaves disk untouched.
    cancelDialog = true;
    const cancelDialogPromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const win2 = currentWindow();
    const job2 = await getJob({ sender: win2.webContents, senderFrame: win2.webContents.mainFrame });
    await sendDone({ sender: win2.webContents, senderFrame: win2.webContents.mainFrame }, { id: job2.id, ext: 'mp4', data: new Uint8Array([9, 9]) });
    assert.deepEqual(await cancelDialogPromise, { ok: true, canceled: true });
    assert.deepEqual([...fs.readFileSync(nextTargetPath)], [6, 7, 8]);
    assert.deepEqual(listTempFiles(), []);
    cancelDialog = false;

    // Canceling via IPC while save dialog is open prevents writing even if the dialog later confirms.
    const midCancelPath = path.join(tmpDir, 'should-not-write.mp4');
    const midCancelPromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const win3 = currentWindow();
    const job3 = await getJob({ sender: win3.webContents, senderFrame: win3.webContents.mainFrame });
    /** @type {(res: any) => void} */
    let releaseDialog = () => {};
    customDialog = () => new Promise((resolve) => { releaseDialog = resolve; });
    const donePromise = sendDone({ sender: win3.webContents, senderFrame: win3.webContents.mainFrame }, { id: job3.id, ext: 'mp4', data: new Uint8Array([4, 4]) });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(await cancelVideo({ sender: dashWebContents, senderFrame: dashMainFrame }), { ok: true, canceled: true });
    releaseDialog({ canceled: false, filePath: midCancelPath });
    assert.deepEqual(await donePromise, { ok: false });
    assert.deepEqual(await midCancelPromise, { ok: true, canceled: true });
    assert.equal(fs.existsSync(midCancelPath), false);
    assert.deepEqual(listTempFiles(), []);

    // Failure in getDownloadsPath during finalization rejects cleanly and unlocks subsequent exports.
    failDownloadsPathOnce = true;
    const dlFailPromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const winDl = currentWindow();
    const jobDl = await getJob({ sender: winDl.webContents, senderFrame: winDl.webContents.mainFrame });
    assert.deepEqual(
      await sendDone({ sender: winDl.webContents, senderFrame: winDl.webContents.mainFrame }, { id: jobDl.id, ext: 'mp4', data: new Uint8Array([1]) }),
      { ok: false }
    );
    await assert.rejects(() => dlFailPromise, /recap-video-save-failed/);

    // Canceling mid-recording destroys the offscreen window immediately.
    const cancelRecPromise = saveVideo({ sender: dashWebContents, senderFrame: dashMainFrame }, validPayload);
    const win4 = currentWindow();
    assert.equal(win4.isDestroyed(), false);
    assert.deepEqual(await cancelVideo({ sender: dashWebContents, senderFrame: dashMainFrame }), { ok: true, canceled: true });
    assert.deepEqual(await cancelRecPromise, { ok: true, canceled: true });
    assert.equal(win4.isDestroyed(), true);
    assert.equal(displayMediaHandler, null);
  } finally {
    controller.cancelActive();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('videoExport resolves the formation worker from view.js, applies effective currency rates, and falls back when MP4 init fails', async () => {
  const vm = require('node:vm');
  // 1. Worker URL resolves beside view.js regardless of which HTML page loads it.
  const viewCtx = vm.createContext({
    URL,
    window: {
      TokenMonitorRecapModel: {},
      TokenMonitorRecapFormations: { DIAL: 1, DISC: 1, beatsOf: () => [], clamp: (/** @type {number} */ v) => v },
      TokenMonitorRecapStage: {},
      TokenMonitorRecapStory: {},
      TokenMonitorRecapCard: {}
    },
    document: { currentScript: { src: 'file:///app/dashboard/recap/view.js' } }
  });
  vm.runInContext(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js'), viewCtx, { filename: 'view.js' });
  assert.equal(viewCtx.window.TokenMonitorRecapView.FORMATION_WORKER_URL, 'file:///app/dashboard/recap/formationWorker.js');

  // 2. videoExport applies currencyRatesEffective and retries WebM when MP4 encoder fails to initialize.
  const currencyCtx = vm.createContext({ window: {} });
  vm.runInContext(read('src', 'shared', 'currency.js'), currencyCtx, { filename: 'currency.js' });
  const compactTokensCtx = vm.createContext({ window: {} });
  vm.runInContext(read('src', 'shared', 'compactTokens.js'), compactTokensCtx, { filename: 'compactTokens.js' });
  const compactMoneyCtx = vm.createContext({ window: { TokenMonitorCurrency: currencyCtx.window.TokenMonitorCurrency, TokenMonitorCompactTokens: compactTokensCtx.window.TokenMonitorCompactTokens } });
  vm.runInContext(read('src', 'shared', 'compactMoney.js'), compactMoneyCtx, { filename: 'compactMoney.js' });

  /** @type {string[]} */
  const triedMimeTypes = [];
  /** @type {any} */
  let doneCall = null;
  /** @type {any} */
  let failCall = null;
  let formattedCost = '';
  let recordFps = 0;
  /** @type {() => void} */
  let settleRun = () => {};
  const finished = new Promise((resolve) => { settleRun = () => resolve(undefined); });

  class FakeMediaRecorder {
    static isTypeSupported(/** @type {string} */ t) {
      return t === 'video/mp4;codecs=avc1.640028' || t === 'video/webm;codecs=vp9';
    }
    /** @param {any} _stream @param {{ mimeType: string }} opts */
    constructor(_stream, opts) {
      this.mimeType = opts.mimeType;
      this.state = 'inactive';
      /** @type {any} */
      this.ondataavailable = null;
      /** @type {any} */
      this.onstop = null;
      /** @type {any} */
      this.onerror = null;
      triedMimeTypes.push(this.mimeType);
    }
    start() {
      this.state = 'recording';
      if (this.mimeType.startsWith('video/mp4')) {
        // Simulate async encoder init failure that still emits a trailing chunk on stop().
        setImmediate(() => this.onerror?.(new Error('encoder init failed')));
      }
    }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      const bytes = this.mimeType.startsWith('video/mp4') ? [1, 1, 1] : [7, 8, 9];
      this.ondataavailable?.({ data: { size: bytes.length, arrayBuffer: async () => new Uint8Array(bytes).buffer } });
      this.onstop?.();
    }
  }

  /** @type {any} */
  const docEl = { dataset: {}, lang: '', style: { setProperty() {} } };
  const fakeWindow = {
    tokenMonitorRecapVideo: {
      async getJob() {
        return {
          id: 'job-1',
          snap: { hasData: true, endDate: '2026-12-28', chapterIds: ['finale'] },
          width: 1280,
          height: 720,
          fps: 30,
          bitrate: 6_000_000,
          light: false,
          hideNames: false,
          locale: 'en',
          currency: 'EUR',
          currencyRates: { EUR: 2 },
          compactTokenUnits: 'western',
          vendorColors: {},
          mimeType: 'video/mp4;codecs=avc1.640028'
        };
      },
      onCancel() {},
      async progress() { return { ok: true }; },
      async done(/** @type {string} */ id, /** @type {string} */ ext, /** @type {Uint8Array} */ data) { doneCall = { id, ext, bytes: [...data] }; settleRun(); return { ok: true }; },
      async fail(/** @type {string} */ id, /** @type {string} */ code) { failCall = { id, code }; settleRun(); return { ok: true }; }
    },
    TokenMonitorRecapView: {
      listVideoMimeTypes: viewCtx.window.TokenMonitorRecapView.listVideoMimeTypes,
      createRecapController(/** @type {any} */ deps) {
        formattedCost = deps.formatCost(100);
        recordFps = deps.record?.fps || 0;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timer = null;
        return {
          startRecordedSnapshot() {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => deps.record.onComplete(), 20);
          },
          setActive(/** @type {boolean} */ on) {
            if (!on && timer) { clearTimeout(timer); timer = null; }
          }
        };
      }
    },
    TokenMonitorI18n: { translate: (/** @type {string} */ _l, /** @type {string} */ k) => k },
    TokenMonitorCurrency: currencyCtx.window.TokenMonitorCurrency,
    TokenMonitorCompactTokens: compactTokensCtx.window.TokenMonitorCompactTokens,
    TokenMonitorCompactMoney: compactMoneyCtx.window.TokenMonitorCompactMoney
  };

  const exportCtx = vm.createContext({
    window: fakeWindow,
    document: { documentElement: docEl, getElementById: () => ({}), fonts: { ready: Promise.resolve() } },
    navigator: { mediaDevices: { getDisplayMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    MediaRecorder: FakeMediaRecorder,
    Uint8Array,
    performance: { now: () => 1000 },
    setTimeout,
    clearTimeout,
    setImmediate
  });
  vm.runInContext(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'videoExport.js'), exportCtx, { filename: 'videoExport.js' });
  await finished;

  assert.equal(failCall, null);
  assert.equal(docEl.dataset.reduceMotion, 'off');
  assert.equal(recordFps, 30);
  assert.deepEqual(triedMimeTypes, ['video/mp4;codecs=avc1.640028', 'video/webm;codecs=vp9']);
  assert.deepEqual(doneCall, { id: 'job-1', ext: 'webm', bytes: [7, 8, 9] });
  assert.equal(formattedCost, '€200', 'effective EUR rate (2.0) must be configured before formatting costs');

  // 3. Unexpected mid-recording stop fails instead of emitting a truncated successful export.
  /** @type {any} */
  let truncDone = null;
  /** @type {any} */
  let truncFail = null;
  /** @type {() => void} */
  let settleTrunc = () => {};
  const truncFinished = new Promise((resolve) => { settleTrunc = () => resolve(undefined); });

  class PrematureStopRecorder {
    static isTypeSupported(/** @type {string} */ t) {
      return t === 'video/webm;codecs=vp9';
    }
    /** @param {any} _stream @param {{ mimeType: string }} opts */
    constructor(_stream, opts) {
      this.mimeType = opts.mimeType;
      this.state = 'inactive';
      /** @type {any} */
      this.ondataavailable = null;
      /** @type {any} */
      this.onstop = null;
      /** @type {any} */
      this.onerror = null;
    }
    start() {
      this.state = 'recording';
      setImmediate(() => {
        this.ondataavailable?.({ data: { size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer } });
        this.state = 'inactive';
        this.onstop?.();
      });
    }
    stop() {
      this.state = 'inactive';
    }
  }

  const truncCtx = vm.createContext({
    window: {
      ...fakeWindow,
      tokenMonitorRecapVideo: {
        ...fakeWindow.tokenMonitorRecapVideo,
        async getJob() {
          return {
            ...(await fakeWindow.tokenMonitorRecapVideo.getJob()),
            id: 'job-trunc',
            mimeType: 'video/webm;codecs=vp9'
          };
        },
        async done(/** @type {string} */ id, /** @type {string} */ ext, /** @type {Uint8Array} */ data) { truncDone = { id, ext, bytes: [...data] }; settleTrunc(); return { ok: true }; },
        async fail(/** @type {string} */ id, /** @type {string} */ code) { truncFail = { id, code }; settleTrunc(); return { ok: true }; }
      }
    },
    document: { documentElement: docEl, getElementById: () => ({}), fonts: { ready: Promise.resolve() } },
    navigator: { mediaDevices: { getDisplayMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    MediaRecorder: PrematureStopRecorder,
    Uint8Array,
    performance: { now: () => 1000 },
    setTimeout,
    clearTimeout,
    setImmediate
  });
  vm.runInContext(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'videoExport.js'), truncCtx, { filename: 'videoExport.js' });
  await truncFinished;

  assert.equal(truncDone, null);
  assert.deepEqual(truncFail, { id: 'job-trunc', code: 'recap-video-stopped-unexpectedly' });

  // 4. Blob read rejection in concatChunks reports failure cleanly instead of hanging.
  /** @type {any} */
  let readFail = null;
  /** @type {() => void} */
  let settleReadFail = () => {};
  const readFailFinished = new Promise((resolve) => { settleReadFail = () => resolve(undefined); });

  class FailingBlobRecorder {
    static isTypeSupported(/** @type {string} */ t) {
      return t === 'video/webm;codecs=vp9';
    }
    /** @param {any} _stream @param {{ mimeType: string }} opts */
    constructor(_stream, opts) {
      this.mimeType = opts.mimeType;
      this.state = 'inactive';
      /** @type {any} */
      this.ondataavailable = null;
      /** @type {any} */
      this.onstop = null;
      /** @type {any} */
      this.onerror = null;
    }
    start() { this.state = 'recording'; }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      this.ondataavailable?.({ data: { size: 4, arrayBuffer: async () => { throw new Error('blob-read-boom'); } } });
      this.onstop?.();
    }
  }

  const readFailCtx = vm.createContext({
    window: {
      ...fakeWindow,
      tokenMonitorRecapVideo: {
        ...fakeWindow.tokenMonitorRecapVideo,
        async getJob() {
          return {
            ...(await fakeWindow.tokenMonitorRecapVideo.getJob()),
            id: 'job-blob-fail',
            mimeType: 'video/webm;codecs=vp9'
          };
        },
        async done() { return { ok: true }; },
        async fail(/** @type {string} */ id, /** @type {string} */ code) { readFail = { id, code }; settleReadFail(); return { ok: true }; }
      }
    },
    document: { documentElement: docEl, getElementById: () => ({}), fonts: { ready: Promise.resolve() } },
    navigator: { mediaDevices: { getDisplayMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
    MediaRecorder: FailingBlobRecorder,
    Uint8Array,
    performance: { now: () => 1000 },
    setTimeout,
    clearTimeout,
    setImmediate
  });
  vm.runInContext(read('src', 'electron', 'renderer', 'dashboard', 'recap', 'videoExport.js'), readFailCtx, { filename: 'videoExport.js' });
  await readFailFinished;

  assert.deepEqual(readFail, { id: 'job-blob-fail', code: 'recap-video-read-failed' });
});
