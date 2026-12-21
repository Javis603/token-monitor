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

const RECAP_RENDERER_FILES = ['model.js', 'kit.js', 'skyline.js', 'rings.js', 'scenes.js', 'chapters.js', 'view.js'];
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
    html.indexOf('<script src="recap/kit.js"></script>'),
    html.indexOf('<script src="recap/skyline.js"></script>'),
    html.indexOf('<script src="recap/rings.js"></script>'),
    html.indexOf('<script src="recap/scenes.js"></script>'),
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

test('dashboard.js feeds the recap controller all-time sessions, projects and device names', () => {
  const dash = read('src', 'electron', 'renderer', 'dashboard', 'dashboard.js');
  assert.match(dash, /els\.periodSelect[\s\S]*recap|recap[\s\S]*els\.periodSelect/);
  assert.match(dash, /needed:\s*\(\)\s*=>\s*\(state\.periodKey\s*===\s*'allTime'\s*\|\|\s*state\.tab\s*===\s*'recap'/);
  assert.match(dash, /function renderRecap\(\)[\s\S]*allTimeSessions\?\.ensure\?\.\(\)/);
  assert.match(dash, /function renderRecap\(\)[\s\S]*ensureSyncedSessionPages\?\.\('allTime'\)/);
  const updateBlock = dash.match(/recapController\.update\(\{[\s\S]*?\}\)/);
  assert.ok(updateBlock);
  assert.match(updateBlock[0], /sessions:\s*recapSessions[\s\S]*projects:\s*recapProjects[\s\S]*deviceNames[\s\S]*detailKey:/);
  assert.doesNotMatch(updateBlock[0], /snapshot\?\.id/);
});

test('the stage and the PNG export paint the poster with the same code', () => {
  const scenesJs = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'scenes.js');
  const viewJs = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'view.js');
  assert.match(scenesJs, /function sceneFinale[\s\S]*?drawPoster\(ctx, rect\.x, rect\.y, rect\.w, rect\.h, env\)/);
  assert.match(scenesJs, /function drawPoster[\s\S]*?drawSkyline\(ctx, env, \{\s*mode: 'finale'/);
  assert.match(scenesJs, /function renderPosterPng[\s\S]*?drawPoster\(ctx, 0, 0, w, h, env\)/);
  assert.match(viewJs, /function exportDataUrl[\s\S]*?renderPosterPng\(st\.ratio, sceneEnv\('finale'/);
  assert.match(viewJs, /content: st\.finaleContent/);
});

test('agent time headline is whole hours past ten hours and a compact duration below', () => {
  const { agentTimeHero } = require('../../src/electron/renderer/dashboard/recap/chapters');
  const fmtNum = (/** @type {number} */ v) => new Intl.NumberFormat('en-US').format(v);
  const fmtDur = (/** @type {number} */ ms) => {
    const total = Math.round(ms / 60000);
    return total >= 60 ? `${Math.floor(total / 60)}h ${total % 60}m` : `${total}m`;
  };
  assert.deepEqual(agentTimeHero((3354 * 60 + 16) * 60000, fmtNum, fmtDur), { hours: 3354, text: '3,354', wholeHours: true });
  assert.deepEqual(agentTimeHero((5 * 60 + 12) * 60000, fmtNum, fmtDur), { hours: 5, text: '5h 12m', wholeHours: false });
  assert.equal(agentTimeHero(42 * 60000, fmtNum, fmtDur).text, '42m');
  const recapCss = read('src', 'electron', 'renderer', 'dashboard', 'recap', 'recap.css');
  assert.match(recapCss, /\.recap-hero \{[^}]*white-space:\s*nowrap/);
});

test('headline counters and their graphics share one clock', () => {
  const scenes = require('../../src/electron/renderer/dashboard/recap/scenes');
  for (const id of ['prologue', 'agentTime', 'rhythm', 'bossFight']) {
    assert.equal(scenes.heroProgress(id, 0, false), 0, `${id} starts at zero`);
    assert.equal(scenes.heroProgress(id, 60_000, false), 1, `${id} settles at one`);
    assert.equal(scenes.heroProgress(id, 0, true), 1, `${id} is settled under reduced motion`);
    let prev = 0;
    for (let t = 0; t <= 3000; t += 100) {
      const p = scenes.heroProgress(id, t, false);
      assert.ok(p >= prev, `${id} never runs backwards`);
      prev = p;
    }
  }
  assert.equal(scenes.heroProgress('finale', 0, false), 1);

  const cells = ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'].map((date, i) => ({
    date, col: 0, row: i, inWindow: true, active: true, tokens: (i + 1) * 100, inStreak: false
  }));
  const snap = { cells, firstActiveDate: '2026-03-01', lastActiveDate: '2026-03-04', totalTokens: 1000 };
  assert.equal(scenes.cumulativeAt(snap, 0), 100);
  assert.equal(scenes.cumulativeAt(snap, 1), 1000);
  assert.equal(scenes.cumulativeAt(snap, 0.5), 450);
});

test('skyline frames the year inside its rect and finds the day under a point', () => {
  const sky = require('../../src/electron/renderer/dashboard/recap/skyline');
  const rect = { x: 100, y: 200, w: 900, h: 300 };
  for (const id of ['prologue', 'rhythm', 'bossFight', 'finale']) {
    for (const t of [0, 1200, 60_000]) {
      const cam = sky.poseFor(id, {}, t, false);
      const fit = sky.fitModel({ ...cam, zoom: 1 }, rect, 52);
      for (const x of [-26.6, 26.6]) {
        for (const z of [-4.1, 4.1]) {
          for (const y of [0, sky.H_MAX * 0.82]) {
            const u = sky.projectUnit(x, y, z, cam, 52);
            const px = fit.ox + u.x * fit.s;
            const py = fit.oy + u.y * fit.s;
            assert.ok(px >= rect.x - 0.5 && px <= rect.x + rect.w + 0.5, `${id}@${t} x in rect`);
            assert.ok(py >= rect.y - 0.5 && py <= rect.y + rect.h + 0.5, `${id}@${t} y in rect`);
          }
        }
      }
    }
    assert.deepEqual(sky.poseFor(id, {}, 0, true), sky.poseFor(id, {}, 90_000, true), `${id} holds still under reduced motion`);
  }
  // The streak chapter opens as the flat heatmap and tilts into the skyline.
  assert.ok(sky.poseFor('rhythm', {}, 0, false).pitch > 1.4);
  assert.ok(sky.poseFor('rhythm', {}, 60_000, false).pitch < 0.7);
  assert.equal(sky.extrudeProgress(0, false), 0);
  assert.equal(sky.extrudeProgress(60_000, false), 1);

  const quad = (/** @type {number} */ x) => [{ x, y: 0 }, { x: x + 10, y: 0 }, { x: x + 10, y: 10 }, { x, y: 10 }];
  const targets = [{ cell: { date: 'far' }, quads: [quad(0)] }, { cell: { date: 'near' }, quads: [quad(5)] }];
  assert.equal(sky.hitTest(targets, 7, 5).date, 'near');
  assert.equal(sky.hitTest(targets, 2, 5).date, 'far');
  assert.equal(sky.hitTest(targets, 40, 5), null);
  assert.deepEqual(sky.SKYLINE_CHAPTERS, ['prologue', 'rhythm', 'bossFight', 'finale']);
});

test('skyline towers settle without bouncing, then light runs through the city', () => {
  const sky = require('../../src/electron/renderer/dashboard/recap/skyline');
  // A step to a new height settles exactly on it with barely any overshoot.
  const tower = { h: 0, v: 0 };
  let top = 0;
  for (let ms = 0; ms < 2500; ms += 16) {
    sky.springStep(tower, 6, 16);
    top = Math.max(top, tower.h);
  }
  assert.ok(top >= 6 && top < 6.1, `overshoot ${top}`);
  assert.equal(tower.h, 6);
  assert.equal(tower.v, 0);
  // A long frame takes the same path as short ones.
  const slow = { h: 0, v: 0 };
  const fast = { h: 0, v: 0 };
  sky.springStep(slow, 6, 80);
  for (let i = 0; i < 5; i += 1) sky.springStep(fast, 6, 16);
  assert.ok(Math.abs(slow.h - fast.h) < 0.05);

  // The light waits for the scene to settle and fades in.
  assert.deepEqual(sky.shimmerAt('prologue', 1000, 20, 3), { strength: 0, wave: 0 });
  assert.equal(sky.shimmerAt('bossFight', 60_000, 20, 3).strength, 0);
  assert.ok(sky.shimmerAt('finale', 2300, 20, 3).strength > 0 && sky.shimmerAt('finale', 2300, 20, 3).strength < 1);
  assert.equal(sky.shimmerAt('finale', 4000, 20, 3).strength, 1);
  // It travels toward later weeks: the same point on the wave is further along a moment later.
  const t = 5000;
  const here = sky.shimmerAt('finale', t, 10, 2).wave;
  const later = sky.shimmerAt('finale', t + 350, 10 + (350 * 0.0038) / 0.35, 2).wave;
  assert.ok(Math.abs(here - later) < 1e-9);
  // Neighbouring weekday rows are out of step, so one week shows lit and unlit days at once.
  const column = [0, 1, 2, 3, 4, 5, 6].map((row) => sky.shimmerAt('finale', t, 10, row).wave);
  assert.ok(column.every((w) => w >= 0 && w <= 1));
  assert.ok(column.some((w) => w > 0.55) && column.some((w) => w < 0.55));
});

test('model lineup seats one ring per vendor beside the copy, sized by share', () => {
  const ringsApi = require('../../src/electron/renderer/dashboard/recap/rings');
  const ids = [
    ...Array.from({ length: 30 }, (_, i) => `gpt-${i}`),
    ...Array.from({ length: 20 }, (_, i) => `claude-${i}`),
    ...Array.from({ length: 12 }, (_, i) => `gemini-${i}`),
    'deepseek-chat', 'qwen-max', 'mystery-model'
  ];
  const modelCloud = ids.map((id, i) => ({ id, tokens: Math.round(1e9 / (i + 1) ** 1.4) }));
  for (const [W, H] of [[1136, 654], [860, 560]]) {
    const rings = ringsApi.buildRings({ modelCloud }, W, H);
    assert.deepEqual(rings.map((v) => v.id), ['codex', 'claude', 'gemini', 'deepseek', 'qwen', '']);
    assert.deepEqual(rings.map((v) => v.count), [30, 20, 12, 1, 1, 1]);
    assert.ok(Math.abs(rings.reduce((s, v) => s + v.share, 0) - 1) < 1e-9);
    for (let i = 0; i < rings.length; i += 1) {
      const a = rings[i];
      assert.ok(a.x - a.r >= W * 0.49 && a.x + a.r <= W && a.y - a.r >= H * 0.13 && a.y + a.r <= H, `ring ${a.id} sits beside the copy at ${W}x${H}`);
      if (i > 0) {
        assert.ok(a.r <= rings[i - 1].r + 1e-9);
        assert.ok(a.appearAt > rings[i - 1].appearAt, 'largest opens first');
      }
      for (let j = i + 1; j < rings.length; j += 1) {
        const b = rings[j];
        assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r, `rings ${a.id}/${b.id} overlap at ${W}x${H}`);
      }
      assert.deepEqual(ringsApi.ringProgress(a, 0), { grow: 0, label: 0 });
      assert.deepEqual(ringsApi.ringProgress(a, 60_000), { grow: 1, label: 1 });
    }
  }
  // Two dominant vendors still sit side by side without touching.
  const [big, second] = ringsApi.buildRings({ modelCloud: [{ id: 'gpt-x', tokens: 68 }, { id: 'claude-x', tokens: 20 }, { id: 'gemini-x', tokens: 3 }] }, 1136, 654);
  assert.ok(Math.hypot(big.x - second.x, big.y - second.y) >= big.r + second.r);
  assert.ok(second.x - second.r >= 1136 * 0.49 && second.x + second.r <= 1136);
  assert.ok(Math.abs((second.r / big.r) ** 2 - 20 / 68) < 1e-9, 'area follows share');
  assert.deepEqual(ringsApi.buildRings({ modelCloud: [] }, 1000, 600), []);
});

test('poster formats keep their export sizes and fit the stage', () => {
  const scenes = require('../../src/electron/renderer/dashboard/recap/scenes');
  assert.deepEqual(scenes.posterSize('16:9'), { w: 2400, h: 1350 });
  assert.deepEqual(scenes.posterSize('1:1'), { w: 1800, h: 1800 });
  assert.deepEqual(scenes.posterSize('4:5'), { w: 1600, h: 2000 });
  for (const ratio of ['16:9', '1:1', '4:5']) {
    const size = scenes.posterSize(ratio);
    for (const [W, H] of [[1080, 620], [760, 480], [1600, 700]]) {
      const rect = scenes.posterRect(W, H, ratio);
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= W && rect.y + rect.h <= H, `${ratio} fits ${W}x${H}`);
      assert.ok(Math.abs(rect.w / rect.h - size.w / size.h) < 1e-6, `${ratio} keeps its aspect`);
    }
  }
});

test('canvas text helpers wrap CJK and Latin copy without orphaned punctuation', () => {
  const kit = require('../../src/electron/renderer/dashboard/recap/kit');
  /** @type {any} */
  const ctx = { measureText: (/** @type {string} */ str) => ({ width: [...str].length * 10 }) };
  assert.deepEqual(kit.wrapText(ctx, 'one two three four', 80, 3), ['one two', 'three', 'four']);
  assert.deepEqual(kit.wrapText(ctx, '一二三四五，六七八', 50, 3), ['一二三四五，', '六七八']);
  const clipped = kit.wrapText(ctx, 'alpha beta gamma delta epsilon', 60, 2);
  assert.equal(clipped.length, 2);
  assert.ok(clipped[1].endsWith('…'));
  assert.equal(kit.truncateText(ctx, 'abcdefghij', 60), 'abcde…');
  assert.equal(kit.truncateText(ctx, 'abc', 60), 'abc');
  assert.equal(kit.visibleVendorColor('#000000', { light: false }), '#dfe5ee');
  assert.equal(kit.visibleVendorColor('#49a3b0', { light: false }), '#49a3b0');
  assert.deepEqual(kit.shiftHue([255, 0, 0], 120), [0, 255, 0]);
  assert.ok(kit.emWidth('5,300,631') > kit.emWidth('530,063'));
  assert.equal(kit.emWidth('深夜夜貓型'), 5);
  assert.ok(Math.abs(kit.longestWordEm('Afternoon Sprinter') - kit.emWidth('Afternoon')) < 1e-9);
});

test('recap renderer submodules load cleanly in Node without browser globals', () => {
  const kit = require('../../src/electron/renderer/dashboard/recap/kit');
  const skyline = require('../../src/electron/renderer/dashboard/recap/skyline');
  const scenes = require('../../src/electron/renderer/dashboard/recap/scenes');
  const chapters = require('../../src/electron/renderer/dashboard/recap/chapters');
  const view = require('../../src/electron/renderer/dashboard/recap/view');
  assert.equal(typeof kit.chapterAccent, 'function');
  assert.equal(typeof skyline.drawSkyline, 'function');
  assert.equal(typeof scenes.drawScene, 'function');
  assert.equal(typeof scenes.renderPosterPng, 'function');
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
