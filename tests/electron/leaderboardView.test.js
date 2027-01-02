'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { connectLeaderboard, leaderboardSessionsEnabled, leaderboardUrl } = require('../../src/electron/leaderboard/index.mts');
const { createLeaderboardService } = require('../../src/electron/leaderboard/service.mts');
const domApi = require('../../src/electron/renderer/domReconcile');
const { boardFreshFrom, costFormatter, costSummary, createLeaderboardView, dailyMix, figureDays, mixOf, noticeKey, previewDay, rankLine, rankTrend, readBoardPage, sharingTotals, withNearby } = require('../../src/electron/renderer/leaderboardView');
const { translate } = require('../../src/electron/renderer/i18n');
const { Element } = require('../helpers/notchPanel');

test('desktop sessions default on only for the public service and respect explicit overrides', () => {
  const url = leaderboardUrl();
  assert.equal(leaderboardSessionsEnabled(url), true);
  assert.equal(leaderboardSessionsEnabled(url, '0'), false);
  assert.equal(leaderboardSessionsEnabled(url, '1'), true);
  assert.equal(leaderboardSessionsEnabled('https://board.example'), false);
  assert.equal(leaderboardSessionsEnabled('https://board.example', '1'), true);
});

test('the App uses the public service unless it is given another address or none', () => {
  assert.equal(leaderboardUrl(undefined), 'https://leaderboard.javis-ai.com');
  assert.equal(leaderboardUrl('https://board.example/path'), 'https://board.example');
  assert.equal(leaderboardUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  for (const value of ['', 'board.example', 'http://board.example', 'file:///tmp/x']) assert.equal(leaderboardUrl(value), '');
});

function connect(t, url, { fetchResponse, historyState = () => 'ready', push = () => {} } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-leaderboard-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  let handler;
  const requests = [];
  const opened = [];
  let visits = 0;
  const connection = connectLeaderboard({
    onOpened: () => { visits += 1; },
    url, userData, push, historyState, openExternal: async target => { opened.push(target); },
    fetch: async (target) => {
      requests.push(target);
      if (fetchResponse) return fetchResponse(target);
      throw new TypeError('fetch failed');
    },
    ipcMain: { handle: (_channel, run) => { handler = run; } },
    getCredentialStore: () => ({ readLeaderboardKey: () => '', writeLeaderboardKey() {} }),
    language: () => 'en', localDeviceId: () => 'laptop', isOwnPage: event => event.own,
    loadDevices: async () => [{ deviceId: 'laptop', historyAvailable: true, history: { daily: [] } }]
  });
  t.after(() => connection.stop());
  return { viewing: (sender, visible) => handler({ own: true, sender }, 'viewing', visible), call: (...args) => handler({ own: true }, ...args), fromElsewhere: (...args) => handler({}, ...args), connection, requests, opened, visits: () => visits };
}

test('without a service address the App makes no request and reports nothing to show', async (t) => {
  const { call, connection, requests } = connect(t, '');
  connection.usageChanged();
  assert.deepEqual(await call('status'), { ok: true, value: { available: false } });
  await call('join', {});
  assert.deepEqual(requests, []);
});

test('only opening an available leaderboard from an App page settles the invitation', async (t) => {
  const disabled = connect(t, '');
  await disabled.call('opened');
  assert.equal(disabled.connection.canInvite(), false);
  assert.equal(disabled.visits(), 0);
  const board = connect(t, 'https://board.example');
  assert.equal(board.connection.canInvite(), true);
  await board.call('status');
  await board.fromElsewhere('opened');
  assert.equal(board.visits(), 0);
  await board.call('opened');
  assert.equal(board.visits(), 1);
  assert.deepEqual(board.requests, []);
});

test('widget and Dashboard visibility listeners retire independently on hide, reload or crash', async t => {
  const { viewing } = connect(t, 'https://board.example');
  const widget = new EventEmitter();
  const dashboard = new EventEmitter();
  for (const event of ['did-navigate', 'render-process-gone', 'destroyed']) {
    await viewing(widget, true);
    await viewing(widget, true);
    await viewing(dashboard, true);
    assert.equal(widget.listenerCount(event), 1);
    await viewing(widget, false);
    assert.deepEqual(widget.eventNames(), []);
    assert.equal(dashboard.listenerCount(event), 1);
    dashboard.emit(event);
    assert.deepEqual(dashboard.eventNames(), []);
  }
});

test('the renderer channel runs only listed actions and passes on a code, not the error', async (t) => {
  const { call, fromElsewhere } = connect(t, 'https://board.example');
  assert.equal((await call('status')).value.phase, 'out');
  assert.deepEqual(await fromElsewhere('status'), { ok: false, code: 'unknown' }, 'only for the pages that show the leaderboard');
  assert.deepEqual(await call('constructor'), { ok: false, code: 'unknown' });
  assert.deepEqual(await call('preview'), { ok: false, code: 'unavailable' });
});

const pictureResponse = () => new Response('image', { headers: { 'content-type': 'image/png' } });

test('desktop windows share pending and recent GitHub pictures by numeric account', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const pending = Promise.withResolvers();
  const { call, requests } = connect(t, 'https://board.example', { fetchResponse: async () => {
    await pending.promise;
    return pictureResponse();
  } });
  await call('avatar', '7');
  const first = call('avatar', 7);
  const otherWindow = call('avatar', 7);
  assert.deepEqual(requests, ['https://avatars.githubusercontent.com/u/7?s=80&v=4']);
  pending.resolve();
  const picture = await first;
  assert.equal(picture.value, 'data:image/png;base64,aW1hZ2U=');
  assert.deepEqual(await otherWindow, picture);
  assert.deepEqual(await call('avatar', 7), picture);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(60 * 60_000);
  assert.deepEqual(await call('avatar', 7), picture);
  assert.equal(requests.length, 2);
});

test('an invalid picture or a failed download can be retried and the picture cache is bounded', async t => {
  let attempts = 0;
  const { call, requests } = connect(t, 'https://board.example', { fetchResponse: () => {
    if (++attempts === 1) throw new TypeError('offline');
    if (attempts === 2) return new Response('not an image');
    return pictureResponse();
  } });
  assert.deepEqual(await call('avatar', 1), { ok: false, code: 'unavailable' });
  assert.equal((await call('avatar', 1)).value, '');
  assert.match((await call('avatar', 1)).value, /^data:image\/png/);
  for (let id = 2; id <= 101; id++) await call('avatar', id);
  await call('avatar', 101);
  assert.equal(requests.length, 103);
  await call('avatar', 1);
  assert.equal(requests.length, 104);
});

test('desktop profiles use the numeric ID internally and only open valid GitHub logins externally', async (t) => {
  const { call, requests, opened } = connect(t, 'https://board.example');
  for (const id of [0, -1, 'ann', '3', 2 ** 53]) {
    await call('person', id);
  }
  for (const login of [3, null, ['ann'], '', '../settings', 'ann/repo', 'a?b', 'a#b', 'https://other.example']) {
    await call('openProfile', login);
  }
  await call('person', 3);
  await call('person', 3, true);
  await call('openProfile', '12345');
  await call('openProfile', 'New-name');
  assert.deepEqual(requests, ['https://board.example/v1/profiles/3', 'https://board.example/v1/profiles/3?refresh=1']);
  assert.deepEqual(opened, ['https://github.com/12345', 'https://github.com/New-name']);
});

test('personal rankings only show a trend recorded for the selected period', () => {
  const month = [['2026-12-22', 1], ['2026-12-23', 2]];
  const all = [['2026-12-22', 2], ['2026-12-23', 3]];
  const week = [['2026-12-22', 3], ['2026-12-23', 1]];
  const detail = { trend: { tokens: { week, month, all } } };
  assert.deepEqual(rankTrend(detail, 'tokens', 'day'), []);
  assert.deepEqual(rankTrend(detail, 'tokens', 'week'), week);
  assert.deepEqual(rankTrend({ trend: { tokens: { month, all } } }, 'tokens', 'week'), [], 'a service without weekly ranks');
  assert.deepEqual(rankTrend(detail, 'tokens', 'month'), month);
  assert.deepEqual(rankTrend(detail, 'tokens', 'all'), all);
});

test('shared days count once across all selected devices', () => {
  const device = (included, date, tokens) => ({
    included, tokens, cost: tokens / 10, modelNames: { other: 'other' },
    daily: [{ date, tools: { codex: [tokens, 0, 0, 0, 0, tokens * 100000] }, models: { other: [tokens, 0, 0, 0, 0, 0] } }]
  });
  const devices = [device(true, '2026-12-23', 5), device(true, '2026-12-23', 7), device(true, '2026-12-20', 100), device(false, '2026-12-24', 1000)];
  assert.deepEqual(sharingTotals(devices), { dates: ['2026-12-23', '2026-12-20'], tokens: 112, cost: 11.2 });
  const day = previewDay(devices, '2026-12-23');
  assert.deepEqual(day.tools, [{ name: 'codex', tokens: 12, cost: 1.2 }]);
  assert.deepEqual(day.models, [{ name: 'other', tokens: 12, cost: 0 }]);
  assert.deepEqual(previewDay(devices, '2026-12-24').sources, []);
  assert.deepEqual(previewDay(devices, '2026-12-20').sources[0].days, devices[2].daily);
  const mixed = device(true, '2026-12-23', 5);
  Object.assign(mixed.modelNames, { a: 'gpt-5.5', b: 'gpt-5.4' });
  Object.assign(mixed.daily[0].models, { a: [3, 0, 0, 0, 0, 0], b: [4, 0, 0, 0, 0, 0] });
  assert.deepEqual(previewDay([mixed], '2026-12-23').models.map(row => row.name), ['gpt-5.4', 'gpt-5.5', 'other']);
});

test('each standing has one message, and every message exists', () => {
  const cases = [
    [{ phase: 'out', error: '', status: 'ok' }, ''],
    [{ phase: 'joining', error: 'unavailable', status: 'ok' }, ''],
    [{ phase: 'out', error: 'timeout', status: 'ok' }, 'leaderboard.errorTimeout'],
    [{ phase: 'out', error: 'rejected', status: 'ok' }, 'leaderboard.errorRejected'],
    [{ phase: 'signed_out', error: '', status: 'ok' }, 'leaderboard.signedOut'],
    [{ phase: 'joined', error: '', status: 'review' }, 'leaderboard.underReview'],
    [{ phase: 'joined', error: '', status: 'hidden' }, 'leaderboard.hidden'],
    [{ phase: 'joined', error: 'unavailable', status: 'ok' }, 'leaderboard.errorUnavailable']
  ];
  for (const [status, key] of cases) {
    assert.equal(noticeKey(status), key);
    if (key) assert.notEqual(translate('zh-TW', key), key);
  }
});

test('only leaderboard summaries compact costs from 10,000 in the displayed currency', () => {
  let currency = 'USD';
  let units = 'western';
  const format = costFormatter(require('../../src/shared/currency'), () => currency, () => units, () => 'zh-TW');
  const summary = value => format(value, 'summary');
  assert.deepEqual([44.65, 6518, 9999, 10000, 39270, 1194332, 2e9].map(summary),
    ['$44.65', '$6,518', '$9,999', '$10K', '$39.27K', '$1.19M', '$2B']);
  assert.equal(format(1194332), '$1,194,332');
  units = 'localized';
  assert.equal(summary(1194332), '$119.43萬');
  currency = 'HKD';
  assert.equal(summary(1000), 'HK$7,800');
  assert.equal(summary(2000), 'HK$1.56萬');
});

test('abbreviated totals keep the full accessible label without a tooltip or tab stop', () => {
  const document = { createElement: tag => new Element(tag, document) };
  const format = costFormatter(require('../../src/shared/currency'), () => 'USD');
  const label = cost => translate('zh-TW', 'leaderboard.total', { tokens: '3T', cost });
  const total = costSummary(document, format, 1_194_332, label);
  assert.equal(total.textContent, '3T Token · $1.19M');
  assert.equal(total.getAttribute('tabindex'), undefined);
  assert.equal(total.getAttribute('data-focus'), undefined);
  assert.equal(total.getAttribute('aria-label'), '3T Token · $1,194,332');
  assert.equal(total.getAttribute('data-tip'), undefined);
  assert.equal(costSummary(document, format, 39_270).textContent, '$39.27K');
  assert.equal(costSummary(document, format, 6518), '$6,518');
});

test('costs keep cents only while they are small in the currency shown', () => {
  let currency = 'USD';
  const format = costFormatter(require('../../src/shared/currency'), () => currency);
  assert.deepEqual([3171.54, 100, 64.877, 0].map(format), ['$3,172', '$100', '$64.88', '$0.00']);
  currency = 'HKD';
  assert.match(format(64.877), /^HK\$\d{3}$/);
});

/** @type {(date: string, tokens: number, tools?: [string, number, number][]) => any[]} */
const personDay = (date, tokens, tools = [['codex', tokens, tokens / 100]]) => [date, tokens, tokens / 100, 3, tools, [['gpt', tokens, tokens / 100]], [1, 2, 3, 4, 5]];
const personPage = (values) => ({ id: 1, login: 'dev-1', name: '', joined: '2026-07', today: '2026-07-30', streak: { current: 0, longest: 0 }, peak: { date: '' }, days: [],
  periods: { tokens: {}, cost: {} }, trend: { tokens: { month: [], all: [] }, cost: { month: [], all: [] } }, mixes: {}, tools: [], models: [], totals: { tokens: 0 }, ...values });

test('a period and a picked day are made of the same parts', () => {
  const month = { totals: { tokens: 9 }, tools: [], models: [] };
  const detail = { totals: { tokens: 12 }, tools: [], models: [], mixes: { month }, days: [personDay('2026-07-30', 100)] };
  assert.equal(mixOf(detail, 'all'), detail);
  assert.equal(mixOf(detail, 'month'), month);
  assert.equal(mixOf(detail, 'day'), undefined, 'nothing used in this period');
  assert.deepEqual(mixOf(detail, 'month', '2026-07-30'), {
    totals: { tokens: 100, cost: 1, messages: 3, input: 1, output: 2, cacheRead: 3, cacheWrite: 4, unclassified: 5 },
    tools: [{ name: 'codex', tokens: 100, cost: 1 }], models: [{ name: 'gpt', tokens: 100, cost: 1 }]
  });
  assert.equal(mixOf(detail, 'month', '2026-07-29').totals.tokens, 0, 'a day without usage');
});

test('the daily chart covers thirty days and groups all but the largest names', () => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const rows = names.map((name, index) => [name, 60 - index * 10, index]);
  const chart = (used, metric = 'tokens') => dailyMix({
    today: '2026-07-30', tools: names.map(name => ({ name })),
    days: [personDay('2026-06-30', 999, [['old', 999, 1]]), personDay('2026-07-30', 210, used)]
  }, 'tools', metric, () => '#abc');
  const { days, names: shown, colors, most } = chart(rows);
  assert.deepEqual([days.length, days[0].date, days[0].total, days.at(-1).date, most], [30, '2026-07-01', 0, '2026-07-30', 210]);
  assert.deepEqual(shown, ['a', 'b', 'c', 'd', 'other']);
  assert.deepEqual(days.at(-1).parts, [['a', 60], ['b', 50], ['c', 40], ['d', 30], ['other', 30]]);
  assert.equal(new Set(['a', 'b', 'c', 'd'].map(name => colors.get(name))).size, 4, 'one brand, four shades');
  assert.deepEqual(chart(rows.slice(0, 5)).names, ['a', 'b', 'c', 'd', 'e'], 'a single name left over keeps its own');
  assert.deepEqual(chart(rows, 'cost').names, ['f', 'e', 'd', 'c', 'other']);
});

test('each figure below the calendar points at its own days', () => {
  const days = ['2026-07-20', '2026-07-21', '2026-07-22', '2026-07-29', '2026-07-30'].map((date, index) => personDay(date, index));
  const [all, current, longest, peak] = figureDays({ days, streak: { current: 2, longest: 3 }, peak: { date: '2026-07-30' } });
  assert.equal(all.length, 5);
  assert.deepEqual([current, longest, peak], [['2026-07-29', '2026-07-30'], ['2026-07-20', '2026-07-21', '2026-07-22'], ['2026-07-30']]);
  // The current run began before the calendar does, and the best day is older than it.
  assert.deepEqual(figureDays({ days, streak: { current: 400, longest: 400 }, peak: { date: '2025-01-01' } }).slice(1), [current, current, []]);
  assert.deepEqual(figureDays({ days, streak: { current: 0, longest: 90 }, peak: { date: '' } }).slice(1), [[], [], []]);
});

test('the rank line puts the best rank on top and needs two points', () => {
  assert.equal(rankLine([4], 44, 16), '');
  assert.equal(rankLine([5, 1], 44, 16), 'M2,13.5C21.5,13.5 21.5,2.5 41,2.5');
  assert.match(rankLine([3, 3], 44, 16), /^M2,8C.* 41,8$/);
});

/** The page over a ranking of `people` places; those in `gone` left since it was built. `me` is this person's place. */
async function openBoard(t, { age = 0, people = 120, gone = [], me = 0, trend = [], devices = [], respond } = {}) {
  const document = Object.assign(new EventTarget(), { activeElement: null, hidden: false, defaultView: new EventTarget() });
  document.createElementNS = (_space, tag) => document.createElement(tag);
  document.createElement = tag => {
    const node = new Element(tag, document);
    node.getBoundingClientRect = () => {
      const top = (Number(node.dataset.pageOffset) || 0) * 44 - (node.dataset.pageOffset ? panel.querySelector('.leaderboard-list').scrollTop || 0 : 0);
      return { top, bottom: top + 400 };
    };
    node.matches = selector => selector === ':popover-open' && node.open;
    node.showPopover = () => { node.open = true; };
    node.hidePopover = () => { node.open = false; };
    // An attribute, as in a real page.
    Object.defineProperty(node, 'disabled', { get: () => node.getAttribute('disabled') !== undefined, set: on => { if (on) node.setAttribute('disabled', ''); else node.removeAttribute('disabled'); } });
    Object.defineProperty(node, 'innerHTML', { set(days) { node.append(...days.map(({ date, tokens }) => {
      const cell = document.createElement('rect');
      cell.setAttribute('class', 'heat');
      Object.assign(cell.dataset, { d: date, t: tokens });
      return cell;
    })); } });
    const append = node.append.bind(node);
    node.append = (...children) => append(...children.map(child => {
      if (typeof child !== 'string') return child;
      const text = new Element('#text', document);
      text.nodeValue = child;
      return text;
    }));
    return node;
  };
  const [panel, headline, tabs, shell] = ['main', 'header', 'nav', 'div'].map(document.createElement);
  const watched = [];
  global.IntersectionObserver = class {
    constructor(seen) { this.seen = seen; }
    observe() { watched.push(this); }
    disconnect() { watched.splice(0); }
  };
  t.after(() => { delete global.IntersectionObserver; });
  const settle = () => new Promise(resolve => { setImmediate(resolve); });
  const place = index => ({ id: index + 1, login: `dev-${index + 1}`, name: '', rank: index + 1, tokens: 1000 - index, cost: 1, trend, tools: [] });
  const page = { watched, pictures: [], respond, viewing: [], offsets: [], reads: [], saved: null, previews: 0, time: 1e6, language: 'en', document, panel, headline, tabs, settle,
    rows: () => panel.querySelector('.leaderboard-list').children.filter(node => node.classList.contains('leaderboard-row')),
    scrollTo(top) { panel.querySelector('.leaderboard-list').scrollTop = top; },
    async scrollOn() { page.scrollTo(500); watched[0].seen([{ isIntersecting: true }]); await settle(); } };
  const calls = {
    viewing: async visible => { page.viewing.push(visible); },
    status: async () => ({ available: true, phase: me ? 'joined' : 'out', id: me, login: `dev-${me}`, error: '', status: 'ok', excluded: [] }), opened: async () => {},
    avatar: async id => { page.pictures.push(id); return 'data:,'; },
    preview: async () => { page.previews += 1; return page.preview ? page.preview() : devices; },
    join: async (choice) => { page.joined = choice; return page.join ? page.join(choice) : calls.status(); },
    setPace: async seconds => { page.pace = seconds; return calls.status(); },
    refresh: () => page.refresh ? page.refresh() : calls.status(),
    openProfile: async login => { page.githubLogin = login; },
    person: async (id, refresh) => { page.personRefresh = refresh; page.requested = id; return page.person; },
    signOut: async () => { page.signedOut = true; return { ...await calls.status(), phase: 'signed_out' }; },
    async board(query) {
      const { offset, following, refresh, scope } = query;
      page.background = query.background === true;
      page.reads.push([scope, refresh]);
      page.offsets.push(offset);
      page.following = following;
      const start = scope === 'near' ? Math.max(0, me - 4) : offset;
      const end = Math.min(people, scope === 'near' ? me + 3 : offset + 50);
      const rows = Array.from({ length: end - start }, (_, index) => place(start + index)).filter(row => !gone.includes(row.rank));
      if (page.respond) return page.respond({ offset, refresh, rows, place, scope, query });
      return { version: 2, builtAt: page.time - age, rows, people, tokens: 1, cost: 1 };
    }
  };
  // The calendar arrives as markup, which these elements cannot read.
  const charts = { localDayKey: () => page.today || '2026-12-23', computeHeatmapIntensities: days => days, contribHeatmap: days => days, heatmapSvg: days => days, modelColor: () => '', modelVendorFor: () => '' };
  page.view = createLeaderboardView({
    document, isWindowVisible: () => !page.windowHidden, api: { scanFullUsage: () => page.scan(), leaderboard: (action, ...args) => calls[action](...args), onLeaderboardPush(run) { page.push = run; } }, storage: { getItem: () => page.saved, setItem: (_key, value) => { page.saved = value; } }, charts, counters: { animate() {}, cancel() {} }, domApi,
    els: { panel, headline, tabs, shell }, translate: (key, { value, rank } = {}) => `${page.language}:${key}${rank ? ` ${value} ${rank}` : ''}`, getLocale: () => page.language,
    formatTokens: value => `${value} short`, formatFullTokens: value => `${value} tokens`, formatCost: value => `$${value}`, toolColor: () => '', toolLabel: id => id, hasToolIcon: () => false, now: () => page.time
  });
  t.after(() => page.view.hide());
  page.view.show();
  await settle();
  return page;
}

test('only changes in actual leaderboard visibility reach the upload scheduler', async t => {
  const page = await openBoard(t);
  page.view.show();
  page.windowHidden = true;
  page.view.visibilityChanged();
  page.document.hidden = true;
  page.document.dispatchEvent(new Event('visibilitychange'));
  page.windowHidden = false;
  page.view.visibilityChanged();
  assert.deepEqual(page.viewing, [true, false]);
  page.document.hidden = false;
  page.document.dispatchEvent(new Event('visibilitychange'));
  page.view.hide();
  assert.deepEqual(page.viewing, [true, false, true, false]);
});

test('each ranking page loads all its pictures before scrolling and reuses the pinned picture', async t => {
  const page = await openBoard(t, { me: 80 });
  assert.equal(page.rows().length, 50);
  assert.ok(page.rows().every(row => row.querySelector('img')));
  assert.ok(page.panel.querySelector('.leaderboard-pin img'));
  assert.equal(page.pictures.length, 51);
  await page.scrollOn();
  assert.equal(page.rows().length, 100);
  assert.ok(page.rows().every(row => row.querySelector('img')));
  assert.deepEqual(page.pictures.toSorted((a, b) => a - b), Array.from({ length: 100 }, (_, i) => i + 1));
});

test('a longer list keeps its rows and pictures, and does not end where someone left', async (t) => {
  const page = await openBoard(t, { gone: [10, 60] });
  const [first] = page.rows();
  const picture = first.querySelector('img');
  assert.ok(picture);
  await page.scrollOn();
  await page.scrollOn();
  assert.deepEqual(page.offsets, [0, 50, 100]);
  assert.equal(page.rows().length, 118);
  assert.equal(page.rows()[0], first);
  assert.equal(first.querySelector('img'), picture);
  assert.equal(page.panel.querySelector('.leaderboard-more'), null);
});

test('a stale second page cannot drop the person who moved into 51st place', async (t) => {
  const page = await openBoard(t, { people: 51 });
  page.respond = ({ refresh, rows, place }) => ({
    version: refresh ? 2 : 1, builtAt: 1, people: 51, rows: refresh ? rows : [place(49)]
  });
  await page.scrollOn();
  assert.deepEqual(page.offsets, [0, 50, 50]);
  assert.equal(page.rows().length, 51);
  assert.match(page.rows().at(-1).textContent, /dev-51/);
});

test('a new publication replaces the visible block and next page together, without replaying earlier pages', async t => {
  const page = await openBoard(t, { people: 400 });
  for (let i = 1; i < 5; i++) await page.scrollOn();
  const pending = Promise.withResolvers();
  page.scrollTo(238 * 44);
  page.time += 61_000;
  page.respond = async ({ offset, rows }) => {
    if (offset === 200) await pending.promise;
    return { version: 3, rows: rows.filter(row => row.id !== 239), people: 399, builtAt: page.time };
  };
  page.watched[0].seen([{ isIntersecting: true }]);
  await page.settle();
  assert.match(page.rows()[238].textContent, /dev-239/);
  pending.resolve();
  await page.settle();
  assert.deepEqual(page.offsets.slice(5), [250, 200]);
  assert.match(page.rows()[238].textContent, /dev-240/);
  assert.match(page.rows().at(-1).textContent, /dev-300/);
  assert.equal(page.panel.querySelector('.leaderboard-list').scrollTop, 238 * 44);
});

test('a cold App list stays shared and only a previously off-page reader bundles the pin on return', async t => {
  for (const me of [10, 80]) {
    const pins = [];
    const page = await openBoard(t, { me, respond: ({ query, place, rows }) => {
      assert.equal(!!query.background, query.scope === 'near', 'only the off-page pin is a background read');
      if (query.scope === 'all') pins.push(query.includeRank);
      const around = query.includeRank ? { id: me, version: 2, rows: [place(me - 2), place(me - 1)] } : undefined;
      return { version: 2, builtAt: 1e6, people: 120, rows, around };
    } });
    assert.deepEqual(page.reads, me > 50 ? [['all', false], ['near', false]] : [['all', false]]);
    page.reads.length = 0;
    page.time += 61_000;
    page.document.defaultView.dispatchEvent(new Event('focus'));
    await page.settle();
    assert.deepEqual(pins, [false, me > 50]);
    assert.deepEqual(page.reads, [['all', false]]);
    assert.match(page.headline.textContent, new RegExp(`leaderboard.gap .* ${me - 1}$`));
    page.view.hide();
  }
});

test('a reader already in the visible block keeps its shared URL on refresh', async t => {
  const page = await openBoard(t, { me: 75, people: 200 });
  await page.scrollOn();
  page.scrollTo(65 * 44);
  page.time += 61_000;
  const reads = [];
  page.respond = ({ query, rows }) => {
    reads.push([query.scope, query.offset, query.includeRank]);
    return { version: 3, builtAt: page.time, rows, people: 200 };
  };
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  assert.deepEqual(reads, [['all', 50, false]]);
  assert.match(page.headline.textContent, /leaderboard.gap .* 74$/);
});

test('one deep refresh replaces the visible block and the off-page pin together', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 300, people: 400 });
  for (let i = 1; i < 5; i++) await page.scrollOn();
  page.scrollTo(220 * 44);
  page.reads.length = 0;
  page.respond = ({ query, place, rows }) => {
    assert.equal(query.offset, 200);
    assert.equal(query.includeRank, true);
    const mine = { ...place(299), login: 'updated' };
    return { version: 3, builtAt: page.time, rows, people: 400, around: { version: 3, id: 300, rows: [mine] } };
  };
  page.time += 300_000;
  t.mock.timers.tick(300_000);
  await page.settle();
  assert.deepEqual(page.reads, [['all', false]]);
  assert.match(page.panel.querySelector('.leaderboard-pin').textContent, /updated/);
  assert.match(page.rows()[200].textContent, /dev-201/);
});

test('a two-block refresh only bundles a rank missing from both visible blocks', async t => {
  for (const me of [51, 101, 125, 300]) {
    const page = await openBoard(t, { me, people: 400 });
    await page.scrollOn();
    await page.scrollOn();
    page.scrollTo(96 * 44);
    const requests = [];
    page.respond = ({ query, place }) => {
      requests.push([query.scope, query.offset, query.includeRank, query.limit]);
      const rows = Array.from({ length: query.limit }, (_, i) => place(query.offset + i));
      const around = query.includeRank ? { id: me, version: 3, rows: [place(me - 2), place(me - 1)] } : undefined;
      return { version: 3, people: 400, builtAt: page.time, rows, around, limit: query.limit };
    };
    await page.view.refresh();
    assert.deepEqual(requests, [['all', 50, me === 51 || me === 300, 100]]);
    assert.match(page.rows()[149].textContent, /dev-150/);
    assert.match(page.headline.textContent, new RegExp(`leaderboard.gap .* ${me - 1}$`));
    assert.equal(page.panel.querySelector('.leaderboard-list').scrollTop, 96 * 44);
    page.view.hide();
  }
});

test('returning across ranks 50 and 51 keeps the scroll position and fetches the off-page pin once', async t => {
  const page = await openBoard(t, { me: 306, people: 1000 });
  await page.scrollOn();
  page.scrollTo(46 * 44);
  const requests = [];
  page.respond = ({ query, place }) => {
    requests.push([query.scope, query.offset, query.limit, query.includeRank]);
    const rows = Array.from({ length: query.limit }, (_, i) => place(i));
    const around = { id: 306, version: 3, rows: [place(304), place(305)] };
    return { version: 3, builtAt: page.time, people: 1000, limit: query.limit, rows, around };
  };
  page.time += 61_000;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  assert.deepEqual(requests, [['all', 0, 100, true]]);
  assert.match(page.rows()[49].textContent, /dev-50/);
  assert.match(page.rows()[50].textContent, /dev-51/);
  assert.match(page.panel.querySelector('.leaderboard-pin').textContent, /dev-306/);
  assert.equal(page.panel.querySelector('.leaderboard-list').scrollTop, 46 * 44);
});

test('the off-page pin keeps its space without mixing publications while a missing block loads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { people: 400, me: 200 });
  await page.scrollOn();
  await page.scrollOn();
  page.scrollTo(110 * 44);
  const pending = Promise.withResolvers();
  page.respond = async ({ scope, rows }) => {
    if (scope === 'near') await pending.promise;
    return { version: 3, rows, people: 400, builtAt: page.time };
  };
  page.time += 300_000;
  t.mock.timers.tick(300_000);
  await page.settle();
  const pin = () => page.panel.querySelector('.leaderboard-pin');
  assert.ok(pin().querySelector('.is-ghost'));
  assert.doesNotMatch(page.headline.textContent, /leaderboard.gap|notRanked/);
  page.scrollTo(60 * 44);
  page.document.dispatchEvent(new Event('scroll'));
  t.mock.timers.tick(100);
  await page.settle();
  assert.equal(page.reads.filter(([scope]) => scope === 'near').length, 2, 'one per publication');
  assert.match(page.rows()[60].textContent, /dev-61/);
  assert.ok(pin().querySelector('.is-ghost'));
  pending.resolve();
  await page.settle();
  assert.match(pin().textContent, /dev-200/);
  assert.match(page.headline.textContent, /leaderboard.gap/);
});

test('a partial correction at depth leaves a reachable retry and recovers at the same offset', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { people: 400, me: 200 });
  await page.scrollOn();
  await page.scrollOn();
  page.scrollTo(96 * 44);
  page.respond = ({ scope, refresh, rows, offset }) => {
    if (refresh && offset === 100) throw new Error('offline');
    return { version: scope === 'near' || refresh ? 4 : 3, rows, people: 400, builtAt: page.time };
  };
  page.time += 300_000;
  t.mock.timers.tick(300_000);
  await page.settle();
  const retry = page.panel.querySelector('.leaderboard-retry');
  assert.ok(retry.classList.contains('is-sticky'));
  assert.equal(page.rows().filter(row => row.classList.contains('is-ghost')).length, 150);
  page.respond = ({ rows }) => ({ version: 4, rows, people: 400, builtAt: page.time });
  retry.fire('click');
  await page.settle();
  assert.match(page.rows()[74].textContent, /dev-75/);
  assert.equal(page.panel.querySelector('.leaderboard-retry'), null);
});

test('a viewport spanning two pages refreshes just those blocks, with no mixed versions', async t => {
  const page = await openBoard(t, { people: 400 });
  for (let i = 0; i < 4; i++) await page.scrollOn();
  page.scrollTo(44 * 196);
  page.respond = ({ rows, offset, refresh }) => ({ version: offset === 150 && !refresh ? 2 : 3, rows, people: 400, builtAt: page.time });
  page.time += 60_000;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  assert.deepEqual(page.offsets.slice(5), [150, 200, 150]);
  assert.equal(page.rows().filter(node => node.classList.contains('is-ghost')).length, 150);
  assert.equal(page.panel.querySelector('.leaderboard-list').scrollTop, 44 * 196);
});

test('a shorter ranking fills its new last page when the visible page disappears', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { people: 120 });
  await page.scrollOn();
  await page.scrollOn();
  page.scrollTo(105 * 44);
  page.respond = ({ rows }) => ({ version: 3, people: 50, builtAt: page.time, rows: rows.filter(row => row.rank <= 50) });
  await page.view.refresh();
  t.mock.timers.tick(100);
  await page.settle();
  assert.deepEqual(page.offsets, [0, 50, 100, 100, 0]);
  assert.equal(page.rows().length, 50);
  assert.match(page.rows()[49].textContent, /dev-50/);
});

test('a shorter Nearby correction fills only the last visible block', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { people: 120, me: 10 });
  await page.scrollOn();
  await page.scrollOn();
  page.scrollTo(105 * 44);
  page.respond = ({ rows, refresh, scope, offset }) => {
    const newer = refresh || scope === 'near' || offset === 50;
    const people = newer ? 75 : 120;
    return { version: newer ? 4 : 3, people, builtAt: page.time, rows: rows.filter(row => row.rank <= people) };
  };
  page.time += 300_000;
  t.mock.timers.tick(300_000);
  await page.settle();
  t.mock.timers.tick(100);
  await page.settle();
  assert.deepEqual(page.offsets.slice(3), [100, 0, 100, 50]);
  assert.equal(page.rows().length, 75);
  assert.match(page.rows()[74].textContent, /dev-75/);
  assert.ok(page.panel.querySelector('.leaderboard-pin'));
});

test('a partial viewport failure hides superseded rows and retries at the same position', async t => {
  const page = await openBoard(t, { people: 400 });
  await page.scrollOn();
  await page.scrollOn();
  page.scrollTo(96 * 44);
  page.respond = ({ offset, rows }) => {
    if (offset === 100) throw new Error('offline');
    return { version: 3, people: 400, rows, builtAt: page.time };
  };
  await page.view.refresh();
  assert.equal(page.rows().filter(row => row.classList.contains('is-ghost')).length, 150);
  assert.equal(page.panel.querySelector('.leaderboard-list').scrollTop, 96 * 44);
  page.respond = ({ rows }) => ({ version: 3, people: 400, rows, builtAt: page.time });
  page.panel.querySelector('.leaderboard-retry').fire('click');
  await page.settle();
  assert.deepEqual(page.offsets.slice(3), [50, 100, 50, 100]);
  assert.match(page.rows()[96].textContent, /dev-97/);
});

test('a late Nearby correction restores both visible blocks at the retained version without Retry', async t => {
  const rank = Promise.withResolvers();
  const page = await openBoard(t, { people: 400, me: 200, respond: async ({ scope, rows, refresh }) => {
    const delayed = scope === 'near' && !refresh;
    if (delayed) await rank.promise;
    return { version: delayed ? 3 : 2, rows, people: 400, builtAt: 1e6 };
  } });
  // Replace the original entry while its rank lookup is still pending.
  await page.view.refresh();
  await page.scrollOn();
  await page.scrollOn();
  page.scrollTo(96 * 44);
  page.respond = ({ offset, rows }) => {
    if (offset === 100) throw new Error('offline');
    return { version: 3, people: 400, rows, builtAt: page.time };
  };
  await page.view.refresh();
  assert.ok(page.panel.querySelector('.leaderboard-retry'));
  page.respond = ({ rows }) => ({ version: 3, people: 400, rows, builtAt: page.time });
  rank.resolve();
  await page.settle();
  assert.deepEqual(page.offsets.slice(6), [50, 100, 50, 100]);
  assert.match(page.rows()[96].textContent, /dev-97/);
  assert.match(page.rows()[100].textContent, /dev-101/);
  assert.equal(page.panel.querySelector('.leaderboard-retry'), null);
  assert.ok(page.panel.querySelector('.leaderboard-pin'));
});

test('a failed batch keeps the highest successful version even when the failure arrives first', async () => {
  const held = { version: 2, rows: [{ id: 1 }] };
  await assert.rejects(readBoardPage(held, { offsets: [0, 50] }, async (offset, refresh) => {
    if (!refresh) return { version: 1 };
    if (!offset) throw new Error('offline');
    await new Promise(resolve => setImmediate(resolve));
    return { version: 3 };
  }), /offline/);
  assert.equal(held.version, 3);
  assert.equal(held.rows, null);
});

for (const more of [false, true]) {
  test(`visible blocks align when publication advances during ${more ? 'prefetch' : 'retry'}`, async () => {
    const held = { version: 1, rows: [1], end: 150 };
    const reads = [];
    const { board } = await readBoardPage(held, { more, offsets: [50, 100] }, async (offset, refresh) => {
      reads.push([offset, refresh]);
      const version = refresh ? 3 : (more ? (offset === 100 ? 3 : 2) : offset / 50);
      return { version, rows: [{ rank: offset + 1, version }], people: 250 };
    });
    assert.equal(board.version, 3);
    assert.deepEqual([...board.pages.keys()].sort((a, b) => a - b), more ? [50, 100, 150] : [50, 100]);
    for (const block of board.pages.values()) assert.equal(block[0].version, 3);
    assert.deepEqual(reads.filter(([, forced]) => forced).map(([offset]) => offset).sort((a, b) => a - b),
      more ? [50, 150] : [50, 100]);
  });
}

test('a queued refresh failure cannot pin the previous publication’s rank', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 10 });
  const wait = Promise.withResolvers();
  page.respond = async ({ rows, refresh, place }) => {
    if (refresh) throw new Error('offline');
    await wait.promise;
    rows[9] = { ...place(90), rank: 10 };
    return { version: 3, people: 120, builtAt: page.time, rows };
  };
  page.time += 300000;
  t.mock.timers.tick(300000);
  await page.view.refresh();
  wait.resolve();
  await page.settle();
  assert.match(page.rows()[9].textContent, /dev-91/);
  assert.ok(!page.panel.querySelector('.leaderboard-pin'));
  assert.ok(page.headline.querySelector('.leaderboard-retry'));
});

test('both stale blocks in a viewport can retry once', async () => {
  const reads = [];
  const { board } = await readBoardPage({ version: 3 }, { offsets: [150, 200] }, async (offset, refresh) => {
    reads.push([offset, refresh]);
    return { version: refresh ? 3 : 2, rows: [{ rank: offset + 1 }], people: 300 };
  });
  assert.deepEqual(reads, [[150, false], [200, false], [150, true], [200, true]]);
  assert.deepEqual([...board.pages.keys()], [150, 200]);
});

test('a retry cannot restore rows invalidated while it was in flight', async () => {
  const held = { version: 3 };
  const pending = Promise.withResolvers();
  const reading = readBoardPage(held, { offsets: [0] }, async (_, refresh) =>
    refresh ? pending.promise : { version: 2 });
  await new Promise(resolve => setImmediate(resolve));
  held.version = 4;
  pending.resolve({ version: 3, rows: [{ id: 1 }], people: 1 });
  await assert.rejects(reading, /Older leaderboard version/);
});

test('a stale next page gets one retry at the same offset across publications', async () => {
  const reads = [];
  const held = { version: 3, rows: [1], end: 50 };
  const read = async (offset, refresh) => {
    reads.push([offset, refresh]);
    return { version: refresh ? 4 : 2, rows: [{ id: offset + 1 }], people: 100 };
  };
  const { board } = await readBoardPage(held, { more: true, offsets: [0] }, read);
  assert.equal(board.rows.at(-1).id, 51);
  assert.equal(board.rows[0].id, 1);
  assert.deepEqual(reads, [[50, false], [50, true], [0, true]]);
});

test('a list retry does not start a second correction when the rank is older', async t => {
  const page = await openBoard(t, { me: 80 });
  page.time += 60_000;
  page.respond = ({ scope, refresh, rows }) => ({
    version: scope === 'all' && refresh ? 3 : 1, rows, people: 120, builtAt: page.time
  });
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  assert.deepEqual(page.reads.slice(2), [['all', false], ['all', true], ['near', true]]);
  assert.equal(page.rows().length, 50);
  assert.ok(page.headline.querySelector('.leaderboard-retry'));
  assert.doesNotMatch(page.headline.textContent, /notRanked/);
});

test('following keeps the GitHub id, which stays the same when a login changes', async (t) => {
  const page = await openBoard(t);
  const press = async (selector) => { page.panel.querySelector(selector).fire('click'); await page.settle(); };
  for (const saved of ['[3]', '[]']) {
    page.rows()[2].fire('click');
    await page.settle();
    await press('.leaderboard-follow');
    assert.equal(page.saved, saved);
    await press('.back-home-button');
    page.time += 3_600_000;
    page.view.hide();
    page.view.show();
    await page.settle();
    assert.deepEqual(page.following, JSON.parse(saved));
  }
});

test('the profile request and follow button stay with the id on the selected row', async (t) => {
  const page = await openBoard(t);
  page.person = personPage({ id: 3, name: 'Alex', login: 'renamed', joined: '2026-12' });
  page.rows()[2].fire('click');
  await page.settle();
  assert.equal(page.requested, 3);
  assert.equal(page.pictures.filter(id => id === 3).length, 1, 'the profile reuses the row picture');
  assert.ok(page.panel.querySelector('.leaderboard-identity img'));
  assert.equal(page.panel.querySelector('.leaderboard-who').textContent, 'Alex@renamed');
  page.panel.querySelector('.leaderboard-github').fire('click');
  assert.equal(page.githubLogin, 'renamed');
  page.panel.querySelector('.leaderboard-follow').fire('click');
  assert.equal(page.saved, '[3]');
});

test('a mismatched profile response never replaces the selected account', async (t) => {
  const page = await openBoard(t);
  page.person = personPage({ id: 900, login: 'someone-else' });
  page.rows()[2].fire('click');
  await page.settle();
  assert.match(page.panel.textContent, /errorUnavailable/);
  assert.doesNotMatch(page.panel.textContent, /someone-else/);
  page.panel.querySelector('.leaderboard-follow').fire('click');
  assert.equal(page.saved, '[3]');
});

test('the follow limit still permits unfollowing and adding a replacement', async (t) => {
  const page = await openBoard(t);
  page.saved = JSON.stringify(Array.from({ length: 200 }, (_, i) => i + 2));
  const open = async id => {
    page.person = personPage({ id });
    page.rows()[id - 1].fire('click');
    await page.settle();
    return page.panel.querySelector('.leaderboard-follow');
  };
  const full = await open(1);
  assert.equal(full.disabled, true);
  assert.match(full.textContent, /followLimit/);
  page.panel.querySelector('.back-home-button').fire('click');
  const current = await open(2);
  assert.equal(current.disabled, false);
  current.fire('click');
  page.panel.querySelector('.back-home-button').fire('click');
  (await open(1)).fire('click');
  assert.equal(JSON.parse(page.saved).length, 200);
  assert.equal(JSON.parse(page.saved).at(-1), 1);
});

test('returning to a visible leaderboard refreshes once after a minute, without opening it again', async (t) => {
  const page = await openBoard(t);
  const focus = () => page.document.defaultView.dispatchEvent(new Event('focus'));
  const visibility = () => page.document.dispatchEvent(new Event('visibilitychange'));
  page.time += 59_999;
  focus();
  page.time++;
  page.document.hidden = true;
  visibility();
  focus();
  assert.deepEqual(page.offsets, [0]);
  page.document.hidden = false;
  visibility();
  focus();
  await page.settle();
  assert.deepEqual(page.offsets, [0, 0]);
  page.time += 60_000;
  focus();
  await page.settle();
  assert.deepEqual(page.offsets, [0, 0, 0]);
  page.view.openAccount();
  page.time += 60_000;
  focus();
  page.view.hide();
  visibility();
  await page.settle();
  assert.deepEqual(page.offsets, [0, 0, 0]);
});

test('missing, invalid or future build times cannot extend freshness beyond receipt', () => {
  for (const builtAt of [null, undefined, 0, -1, 1.5, '123', NaN, 100_001]) {
    assert.equal(boardFreshFrom({ builtAt }, 100_000), 100_000);
  }
  assert.equal(boardFreshFrom({ builtAt: 41_000 }, 100_000), 41_000);
});

test('a refreshed tool or model list keeps its five-minute lifetime and retries an overdue build after five seconds', () => {
  const lifetime = 5 * 60_000;
  const builtAt = 100_000;
  assert.equal(boardFreshFrom({ builtAt }, builtAt + lifetime - 1, lifetime), builtAt);
  const now = builtAt + lifetime;
  assert.equal(boardFreshFrom({ builtAt }, now, lifetime) + lifetime, now + 5_000);
});

test('a removal with unchanged build time cannot roll back a list or mix in an older rank', async () => {
  const board = { version: 3, builtAt: 10, rows: [], people: 80 };
  const older = { ...board, version: 2, rows: [{ id: 70, rank: 70 }] };
  const reads = [];
  const read = async force => { reads.push(force); return older; };
  await assert.rejects(readBoardPage(board, {}, (_, force) => read(force)), /Older leaderboard version/);
  assert.deepEqual(reads, [false, true]);
  reads.length = 0;
  const result = await withNearby(board, 70, assert.fail, read);
  assert.deepEqual(reads, [false, true]);
  assert.deepEqual(result.near, []);
  assert.equal(result.nearComplete, false);
});

test('a refresh older than the public page cannot bring a removed row back', async () => {
  const board = { version: 3, rows: [], people: 80 };
  const result = await withNearby(board, 70,
    async () => ({ ...board, version: 2, rows: [{ id: 1, rank: 1 }] }),
    async () => ({ ...board, version: 4, rows: [{ id: 70, rank: 69 }] }));
  assert.equal(result.version, 4);
  assert.equal(result.rows, null);
  assert.equal(result.failed, 'refresh');
  assert.deepEqual(result.near, []);
});

test('a failed correction hides the superseded page until a retry reaches the Nearby version', async t => {
  let attempts = 0;
  const page = await openBoard(t, { me: 80, respond: ({ rows, scope, refresh }) => {
    if (scope === 'near') return { version: 3, builtAt: 1e6, people: 119, rows };
    if (refresh && ++attempts === 1) throw new Error('offline');
    if (attempts < 3) return { version: 2, builtAt: 1e6, people: 120, rows };
    return { version: 3, builtAt: 1e6, people: 119, rows: rows.slice(1) };
  } });
  assert.deepEqual(page.reads, [['all', false], ['near', false], ['all', true]]);
  for (let i = 0; i < 2; i++) {
    assert.equal(page.rows().length, 0);
    assert.doesNotMatch(page.headline.textContent, /notRanked/);
    page.panel.querySelector('.leaderboard-retry').fire('click');
    await page.settle();
  }
  assert.equal(page.rows()[0].querySelector('.leaderboard-name').textContent, 'dev-2');
  assert.equal(page.panel.querySelector('.leaderboard-retry'), null);
  assert.ok(page.panel.querySelector('.leaderboard-pin'));
});

test('an unresolved rank can retry without requesting page two or claiming the reader is unranked', async (t) => {
  for (const mode of ['older', 'offline', 'unversioned']) {
    const page = await openBoard(t, { me: 80, respond: ({ rows, scope }) => {
      if (scope === 'near' && mode === 'offline') throw new Error('offline');
      if (scope === 'near' && mode === 'unversioned') return { rows: [] };
      return { version: scope === 'near' ? 1 : 2, builtAt: 1e6, rows, people: 120 };
    } });
    assert.doesNotMatch(page.headline.textContent, /notRanked/);
    page.respond = null;
    page.headline.querySelector('.leaderboard-retry').fire('click');
    await page.settle();
    assert.equal(page.reads.at(-1)[0], 'near');
    assert.ok(page.offsets.every(offset => offset === 0));
    assert.ok(page.panel.querySelector('.leaderboard-pin'));
  }
});

test('a failed rank lookup still allows pagination to recover the reader’s row', async (t) => {
  const page = await openBoard(t, { me: 80, respond: ({ rows, scope }) => {
    if (scope === 'near') throw new Error('offline');
    return { version: 2, builtAt: 1e6, rows, people: 120 };
  } });
  await page.scrollOn();
  assert.deepEqual(page.offsets, [0, 0, 50]);
  assert.equal(page.rows().length, 100);
  assert.ok(page.panel.querySelector('.leaderboard-pin'));
  assert.equal(page.headline.querySelector('.leaderboard-retry'), null);
});

test('a newer Nearby publication prevents a stale All cache hit after switching back', async t => {
  const page = await openBoard(t, { me: 10 });
  const select = async index => {
    page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
    await page.settle();
  };
  await select(1);
  page.respond = ({ rows, refresh, scope }) => ({
    version: refresh ? 3 : 2, builtAt: page.time, people: refresh ? 119 : 120,
    rows: refresh && scope === 'all' ? rows.slice(1) : rows
  });
  await page.view.refresh();
  await select(0);
  assert.match(page.rows()[0].textContent, /dev-2/);
  assert.deepEqual(page.reads.slice(-2), [['all', false], ['all', true]]);
});

test('Following and Nearby track removals even when the publication time stays fixed', async (t) => {
  const page = await openBoard(t, { me: 10 });
  const select = async index => {
    page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
    await page.settle();
  };
  let version = 3;
  page.respond = ({ rows, scope }) => ({
    rows: scope === 'following' ? [] : rows, people: 120, builtAt: 1e6, version
  });
  await select(2);
  assert.deepEqual(page.reads.slice(1), [['following', false], ['near', false]]);
  version++;
  await select(0);
  await page.view.refresh();
  const count = page.reads.length;
  await select(2);
  assert.deepEqual(page.reads.slice(count), [['following', false]]);
});

test('a failed All correction cannot leave an older Following list reusable', async t => {
  const rank = Promise.withResolvers();
  const page = await openBoard(t, { me: 80, respond: ({ scope, rows }) =>
    scope === 'near' ? rank.promise : { version: 2, rows, people: 120, builtAt: 1e6 } });
  const select = async index => {
    page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
    await page.settle();
  };
  page.respond = ({ scope, refresh, rows }) => {
    if (scope === 'all' && refresh) throw new Error('offline');
    return { version: refresh ? 3 : 2, rows: scope === 'following' && refresh ? rows.slice(1) : rows, people: 120, builtAt: page.time };
  };
  await select(2);
  assert.equal(page.rows()[0].querySelector('.leaderboard-name').textContent, 'dev-1');
  await select(0);
  rank.resolve({ version: 3, rows: [], people: 120, builtAt: page.time });
  await page.settle();
  assert.ok(page.panel.querySelector('.leaderboard-retry'));
  await select(2);
  assert.equal(page.rows()[0].querySelector('.leaderboard-name').textContent, 'dev-2');
  assert.deepEqual(page.reads.filter(([scope]) => scope === 'following').map(([, refresh]) => refresh), [false, false, true]);
});

test('Following checks a removal by publication version before showing the gap', async (t) => {
  const page = await openBoard(t, { me: 10 });
  page.respond = ({ scope, refresh, rows }) => scope === 'following'
    ? { version: refresh ? 4 : 3, builtAt: 1e6, people: refresh ? 119 : 120, rows: refresh ? [] : rows.slice(0, 1) }
    : { version: 4, builtAt: 1e6, people: 119, rows };
  page.panel.querySelector('.leaderboard-scopes').children[2].fire('click');
  await page.settle();
  assert.deepEqual(page.reads.slice(1), [['following', false], ['near', false], ['following', true]]);
  assert.equal(page.rows().length, 0);
  assert.match(page.headline.textContent, /gap/);
});

test('the first page supplies the headline and Nearby only fetches missing neighbours', async (t) => {
  for (const me of [1, 47, 48, 49, 50, 51]) {
    const page = await openBoard(t, { me });
    assert.deepEqual(page.reads, me > 50 ? [['all', false], ['near', false]] : [['all', false]]);
    assert.ok(page.panel.querySelector('.leaderboard-pin'));
    page.panel.querySelector('.leaderboard-scopes').children[1].fire('click');
    await page.settle();
    assert.equal(page.rows().length, me === 1 ? 4 : 7);
    assert.equal(page.reads.length, me > 47 ? 2 : 1);
  }
});

test('a newly ranked reader at the page edge replaces an unranked Nearby result', async (t) => {
  const page = await openBoard(t, { me: 50, respond: () => ({ rows: [] }) });
  const select = async index => {
    page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
    await page.settle();
  };
  await select(1);
  assert.equal(page.rows().length, 0);
  page.respond = null;
  await select(0);
  await page.view.refresh();
  await select(1);
  assert.equal(page.rows().length, 7);
});

test('a return shares the public URL, a manual refresh bypasses it', async (t) => {
  const page = await openBoard(t, { me: 52 });
  page.time += 60_000;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  await page.view.refresh();
  assert.deepEqual(page.reads, [['all', false], ['near', false], ['all', false], ['near', false], ['all', true], ['near', true]]);
});

test('refresh during a first-page read queues one uncached request even after a failure', async (t) => {
  for (const fail of [false, true]) {
    const pending = Promise.withResolvers();
    const page = await openBoard(t, { respond: async ({ refresh, rows }) => {
      if (!refresh) {
        await pending.promise;
        if (fail) throw new Error('offline');
      }
      return { version: refresh ? 3 : 2, builtAt: 1e6, people: 120, rows: refresh ? rows.slice(1) : rows };
    } });
    void page.view.refresh();
    void page.view.refresh();
    assert.equal(page.reads.length, 1);
    pending.resolve();
    await page.settle();
    assert.deepEqual(page.reads, [['all', false], ['all', true]]);
    assert.match(page.rows()[0].textContent, /dev-2/);
  }
});

test('a late Following response refreshes the visible All list and restores pagination', async t => {
  const page = await openBoard(t, { me: 10 });
  const pending = Promise.withResolvers();
  page.respond = async ({ scope, offset, rows }) => {
    if (scope === 'following') await pending.promise;
    return { version: 3, builtAt: page.time, people: 119, rows: scope === 'all' && !offset ? rows.slice(1) : rows };
  };
  const select = index => page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
  select(2);
  select(0);
  pending.resolve();
  await page.settle();
  assert.match(page.rows()[0].textContent, /dev-2/);
  await page.scrollOn();
  assert.equal(page.rows().length, 99);
});

test('a forced read overtaken by Following recovers only if its response is older', async t => {
  for (const responseVersion of [2, 3]) {
    const page = await openBoard(t, { me: 10 });
    const following = Promise.withResolvers();
    const pending = Promise.withResolvers();
    let refreshes = 0;
    page.respond = async ({ scope, rows, refresh }) => {
      if (scope === 'following') await following.promise;
      if (scope === 'all' && refresh && ++refreshes === 1) await pending.promise;
      const version = scope === 'all' && refreshes === 1 ? responseVersion : 3;
      return { version, rows: version === 3 ? rows.slice(1) : rows, people: 120, builtAt: page.time };
    };
    const select = index => page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
    select(2);
    select(0);
    const refreshing = page.view.refresh();
    following.resolve();
    await page.settle();
    assert.equal(page.rows().length, 0);
    pending.resolve();
    await refreshing;
    assert.equal(refreshes, responseVersion === 2 ? 2 : 1);
    assert.match(page.rows()[0].textContent, /dev-2/);
    assert.equal(page.panel.querySelector('.leaderboard-retry'), null);
  }
});

test('a late Following result keeps the manual refresh queued during All pagination', async t => {
  const page = await openBoard(t, { me: 10 });
  const following = Promise.withResolvers();
  const more = Promise.withResolvers();
  page.respond = async ({ scope, offset, refresh, rows }) => {
    if (scope === 'following') await following.promise;
    if (offset) await more.promise;
    return { version: refresh ? 4 : 3, builtAt: page.time, people: 120, rows: refresh ? rows.slice(1) : rows };
  };
  const select = index => page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
  select(2);
  select(0);
  await page.scrollOn();
  await page.view.refresh();
  following.resolve();
  await page.settle();
  assert.match(page.rows()[0].textContent, /dev-2/);
  more.resolve();
  await page.settle();
  assert.match(page.rows()[0].textContent, /dev-2/);
  assert.deepEqual(page.reads.filter(([scope]) => scope === 'all'), [['all', false], ['all', false], ['all', true]]);
});

test('a hidden window retires outdated rows but waits until visible to reload', async t => {
  const page = await openBoard(t, { me: 10 });
  const pending = Promise.withResolvers();
  page.respond = async ({ scope, rows }) => {
    if (scope === 'following') await pending.promise;
    return { version: 3, builtAt: page.time, people: 119, rows: rows.slice(1) };
  };
  const select = index => page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
  select(2);
  select(0);
  page.windowHidden = true;
  page.view.visibilityChanged();
  pending.resolve();
  await page.settle();
  assert.equal(page.reads.filter(([scope]) => scope === 'all').length, 1);
  page.windowHidden = false;
  page.view.visibilityChanged();
  assert.equal(page.rows().length, 0);
  await page.settle();
  assert.match(page.rows()[0].textContent, /dev-2/);
});

test('a queued Following refresh failure leaves All pagination usable after reopening', async (t) => {
  const page = await openBoard(t, { me: 10 });
  const pending = Promise.withResolvers();
  page.respond = async ({ scope, refresh, rows }) => {
    if (scope === 'following') {
      if (refresh) throw new Error('offline');
      await pending.promise;
    }
    return { version: 2, builtAt: 1e6, people: 120, rows: scope === 'following' ? [] : rows };
  };
  const select = index => page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
  select(2);
  void page.view.refresh();
  select(0);
  await page.scrollOn();
  pending.resolve();
  await page.settle();
  assert.deepEqual(page.reads.at(-1), ['following', true]);
  page.view.hide();
  page.view.show();
  await page.settle();
  assert.equal(page.rows().length, 100);
  assert.doesNotMatch(page.panel.textContent, /errorUnavailable/);
  assert.ok(page.panel.querySelector('.leaderboard-more'));
  await page.scrollOn();
  assert.equal(page.rows().length, 120);
  select(2);
  assert.match(page.panel.textContent, /errorUnavailable/);
  page.respond = null;
  const beforeRetry = page.reads.length;
  page.panel.querySelector('.leaderboard-retry').fire('click');
  await page.settle();
  assert.deepEqual(page.reads[beforeRetry], ['following', true]);
  assert.doesNotMatch(page.panel.textContent, /errorUnavailable/);
});

test('a retired Nearby refresh cannot turn a failed All rank into not ranked', async t => {
  const page = await openBoard(t, { me: 80 });
  const pending = Promise.withResolvers();
  const select = index => page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
  select(1);
  page.respond = () => pending.promise;
  const refreshing = page.view.refresh();
  select(0);
  page.respond = ({ scope, rows }) => {
    if (scope === 'near') throw new Error('offline');
    return { version: 3, builtAt: page.time, people: 120, rows };
  };
  await page.view.refresh();
  assert.ok(page.headline.querySelector('.leaderboard-retry'));
  pending.reject(new Error('offline'));
  await refreshing;
  assert.doesNotMatch(page.headline.textContent, /notRanked/);
  assert.ok(page.headline.querySelector('.leaderboard-retry'));
});

test('a late Nearby success repaints the failed rank after switching back to All', async (t) => {
  const pending = Promise.withResolvers();
  const page = await openBoard(t, { me: 80, respond: ({ scope, rows }) => {
    if (scope === 'near') throw new Error('offline');
    return { version: 2, builtAt: 1e6, people: 120, rows };
  } });
  page.respond = ({ rows }) => pending.promise.then(() => ({ version: 2, builtAt: 1e6, people: 120, rows }));
  const select = index => page.panel.querySelector('.leaderboard-scopes').children[index].fire('click');
  select(1);
  select(0);
  assert.ok(page.headline.querySelector('.leaderboard-retry'));
  pending.resolve();
  await page.settle();
  assert.equal(page.headline.querySelector('.leaderboard-retry'), null);
  assert.ok(page.panel.querySelector('.leaderboard-pin'));
  assert.match(page.headline.textContent, /gap/);
});

test('the public rows appear before a slow off-page rank and stay usable on failure', async (t) => {
  const pending = Promise.withResolvers();
  const page = await openBoard(t, { me: 80, respond: ({ rows, scope }) =>
    scope === 'near' ? pending.promise : { version: 2, builtAt: 1e6, rows, people: 120 } });
  assert.equal(page.rows().length, 50);
  assert.doesNotMatch(page.headline.textContent, /notRanked/);
  pending.reject(new Error('offline'));
  await page.settle();
  page.view.show();
  assert.equal(page.reads.length, 2);
  assert.equal(page.rows().length, 50);
  page.time += 5000;
  page.respond = null;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  assert.ok(page.panel.querySelector('.leaderboard-pin'));
});

test('a slow rank refresh cannot delay a removal or overwrite newly appended rows', async (t) => {
  const page = await openBoard(t, { me: 110 });
  const pending = Promise.withResolvers();
  page.respond = ({ scope, rows }) => scope === 'near' ? pending.promise
    : { version: 3, builtAt: 1e6, people: 120, rows: rows.filter(row => row.id !== 1) };
  const refreshing = page.view.refresh();
  await page.settle();
  assert.match(page.rows()[0].textContent, /dev-2/);
  await page.scrollOn();
  assert.equal(page.rows().length, 99);
  pending.resolve({ version: 3, rows: [] });
  await refreshing;
  assert.equal(page.rows().length, 99);
});

test('finding the reader on page two cannot preserve removed accounts from an older ranking', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const removed of [1, 64]) {
    const rank = Promise.withResolvers();
    const corrected = Promise.withResolvers();
    const page = await openBoard(t, { me: 80, respond: async ({ scope, rows, refresh }) => {
      if (scope === 'near') {
        await rank.promise;
        return { version: 3, builtAt: 1e6, people: 120, rows };
      }
      if (refresh) await corrected.promise;
      return { version: refresh ? 3 : 2, builtAt: 1e6, people: 120,
        rows: refresh ? rows.filter(row => row.id !== removed) : rows };
    } });
    await page.scrollOn();
    assert.equal(page.rows().length, 100);
    const logins = () => page.rows().map(row => row.querySelector('.leaderboard-name')?.textContent).filter(Boolean);
    assert.ok(logins().includes(`dev-${removed}`));
    rank.resolve();
    await page.settle();
    assert.equal(logins().length, 0);
    assert.equal(page.rows().length, 100);
    assert.doesNotMatch(page.headline.textContent, /notRanked/);
    t.mock.timers.tick(100);
    await page.settle();
    assert.deepEqual(page.offsets, [0, 0, 50, 0]);
    corrected.resolve();
    await page.settle();
    assert.equal(logins().length, removed === 1 ? 49 : 50);
    assert.ok(!logins().includes(`dev-${removed}`));
    if (removed === 64) {
      page.scrollTo(2400);
      page.document.dispatchEvent(new Event('scroll'));
      t.mock.timers.tick(100);
      await page.settle();
    }
    assert.ok(!logins().includes(`dev-${removed}`));
    assert.ok(logins().includes(`dev-${removed + 1}`));
    assert.ok(page.panel.querySelector('.leaderboard-pin'));
  }
});

for (const fails of [false, true]) {
  test(`a late refresh ${fails ? 'failure' : 'result'} leaves a corrected ranking usable`, async (t) => {
    const rank = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    let refreshes = 0;
    const page = await openBoard(t, { me: 80, respond: async ({ scope, refresh, rows }) => {
      if (scope === 'near') {
        await rank.promise;
        return { version: 4, builtAt: 1e6, people: 119, rows };
      }
      if (!refresh) return { version: 2, builtAt: 1e6, people: 120, rows };
      if (++refreshes === 1) {
        await delayed.promise;
        if (fails) throw new Error('offline');
        return { version: 3, builtAt: 1e6, people: 120, rows };
      }
      return { version: 4, builtAt: 1e6, people: 119, rows: rows.slice(1) };
    } });
    const refreshing = page.view.refresh();
    rank.resolve();
    await page.settle();
    assert.equal(page.rows()[0].querySelector('.leaderboard-name').textContent, 'dev-2');
    delayed.resolve();
    await refreshing;
    assert.doesNotMatch(page.panel.textContent, /errorUnavailable/);
    assert.ok(page.panel.querySelector('.leaderboard-more'));
    assert.equal(page.rows()[0].querySelector('.leaderboard-name').textContent, 'dev-2');
    assert.equal(refreshes, 2);
  });
}

test('a manual refresh corrects All once when Nearby sees a newer publication', async t => {
  const page = await openBoard(t, { me: 80 });
  const before = page.reads.length;
  let first = true;
  page.respond = ({ scope, rows }) => {
    if (first) {
      first = false;
      return { version: 3, builtAt: page.time, people: 120, rows };
    }
    return { version: 4, builtAt: page.time, people: 119, rows: scope === 'near' ? rows : rows.slice(1) };
  };
  await page.view.refresh();
  assert.deepEqual(page.reads.slice(before), [['all', true], ['near', true], ['all', true]]);
  assert.match(page.rows()[0].textContent, /dev-2/);
  assert.ok(page.panel.querySelector('.leaderboard-pin'));
  assert.equal(page.panel.querySelector('.leaderboard-retry'), null);
});

test('a successful Nearby correction clears a previous list error even if Retry fails later', async t => {
  const initialRank = Promise.withResolvers();
  const retry = Promise.withResolvers();
  let refreshes = 0;
  const page = await openBoard(t, { me: 80, respond: async ({ scope, refresh, rows, offset }) => {
    if (scope === 'near') {
      if (!refresh) await initialRank.promise;
      return { version: refresh ? 4 : 5, builtAt: 1e6, people: 119, rows };
    }
    if (refresh && ++refreshes === 2) throw new Error('correction failed');
    if (refresh && refreshes === 3) await retry.promise;
    if (refreshes < 2) return { version: 2 + refreshes, builtAt: 1e6, people: 120, rows };
    return { version: 5, builtAt: 1e6, people: 119, rows: offset ? rows : rows.slice(1) };
  } });
  await page.view.refresh();
  assert.equal(page.rows().length, 0);
  page.panel.querySelector('.leaderboard-retry').fire('click');
  initialRank.resolve();
  await page.settle();
  assert.match(page.rows()[0].textContent, /dev-2/);
  retry.reject(new Error('offline'));
  await page.settle();
  assert.ok(!page.panel.querySelector('.leaderboard-retry'));
  await page.scrollOn();
  assert.equal(page.rows().length, 99);
});

test('a failed correction cannot cache an empty neighbourhood as complete for the next publication', async t => {
  const initialRank = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let refreshes = 0;
  const page = await openBoard(t, { me: 80, respond: async ({ scope, refresh, rows }) => {
    if (scope === 'near' && !refresh) await initialRank.promise;
    if (scope === 'all' && refresh) {
      if (++refreshes === 2) await pending.promise;
      if (refreshes > 1) throw new Error('offline');
    }
    const version = refreshes === 0 ? 2 : refreshes === 1 ? 4 : 5;
    return { version, builtAt: 1e6, rows, people: 120 };
  } });
  await page.view.refresh();
  const refreshing = page.view.refresh();
  initialRank.resolve();
  await page.settle();
  assert.equal(page.rows().length, 0);
  pending.resolve();
  await refreshing;
  const before = page.reads.length;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  assert.deepEqual(page.reads.slice(before), [['all', false], ['near', false]]);
  assert.match(page.headline.textContent, /leaderboard.gap/);
});

test('a delayed removal supersedes an intermediate page but never a newer list', async (t) => {
  for (const replay of [3, 5]) {
    const rank = Promise.withResolvers();
    let corrected = false;
    const page = await openBoard(t, { me: 80, respond: async ({ scope, offset, refresh, rows }) => {
      const board = { builtAt: 1e6, people: 120, rows };
      if (scope === 'near') {
        await rank.promise;
        return { ...board, version: 4 };
      }
      if (refresh && corrected) return { ...board, version: 4, rows: rows.slice(1) };
      return { ...board, version: offset || refresh ? replay : 2 };
    } });
    await page.scrollOn();
    assert.equal(page.rows().length, 100);
    const first = () => page.rows()[0].querySelector('.leaderboard-name')?.textContent;
    assert.equal(first(), 'dev-1');
    corrected = true;
    const before = page.reads.length;
    rank.resolve();
    await page.settle();
    assert.equal(page.reads.length - before, replay === 3 ? 1 : 0);
    assert.equal(first(), replay === 3 ? 'dev-2' : 'dev-1');
    assert.equal(page.rows().length, replay === 3 ? 99 : 100);
    assert.equal(page.rows().filter(node => node.classList.contains('is-ghost')).length, replay === 3 ? 50 : 0);
    assert.ok(page.panel.querySelector('.leaderboard-pin'));
  }
});

test('an outstanding removal correction cannot restore a previous account’s rank', async (t) => {
  const correction = Promise.withResolvers();
  const page = await openBoard(t, { me: 80, respond: async ({ scope, refresh, rows }) => {
    if (refresh) await correction.promise;
    return { version: refresh || scope === 'near' ? 4 : 2, builtAt: 1e6, people: 120, rows };
  } });
  assert.deepEqual(page.reads.at(-1), ['all', true]);
  page.respond = null;
  page.push({ phase: 'signed_out', available: true, id: 0, status: 'ok', excluded: [] });
  await page.settle();
  page.push({ phase: 'joined', available: true, id: 10, status: 'ok', excluded: [] });
  await page.settle();
  correction.resolve();
  await page.settle();
  assert.equal(page.panel.querySelector('.leaderboard-pin')?.querySelector('.leaderboard-name').textContent, 'dev-10');
});

test('Nearby can refresh after its rank arrived during an All page request', async (t) => {
  const rank = Promise.withResolvers();
  const second = Promise.withResolvers();
  const page = await openBoard(t, { me: 110, respond: async ({ scope, offset, rows }) => {
    if (scope === 'near') await rank.promise;
    if (offset) await second.promise;
    return { version: 2, builtAt: 1e6, people: 120, rows };
  } });
  await page.scrollOn();
  rank.resolve();
  await page.settle();
  second.resolve();
  await page.settle();
  page.panel.querySelector('.leaderboard-scopes').children[1].fire('click');
  await page.settle();
  assert.equal(page.rows().length, 7);
  await page.view.refresh();
  assert.deepEqual(page.reads.at(-1), ['near', true]);
});

test('a visible first page checks every five minutes and stops on tray hide or leaving the board', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 2 });
  const tick = async ms => { page.time += ms; t.mock.timers.tick(ms); await page.settle(); };
  await tick(299_999);
  assert.equal(page.reads.length, 1);
  assert.equal(page.background, false);
  await tick(1);
  assert.equal(page.background, true);
  await tick(300_000);
  assert.deepEqual(page.reads, [['all', false], ['all', false], ['all', false]]);
  page.windowHidden = true;
  page.view.visibilityChanged();
  const upload = () => page.push({ available: true, phase: 'joined', id: 2, status: 'ok', lastUploadAt: page.time, excluded: [] });
  upload();
  await tick(600_000);
  assert.equal(page.reads.length, 3);
  page.windowHidden = false;
  page.view.visibilityChanged();
  await page.settle();
  assert.equal(page.reads.length, 4);
  assert.equal(page.background, false);
  page.view.hide();
  upload();
  await tick(600_000);
  assert.equal(page.reads.length, 4);
});

test('an upload just before the periodic check replaces it with a single post-publication read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 2 });
  const tick = async ms => { page.time += ms; t.mock.timers.tick(ms); await page.settle(); };
  await tick(290_000);
  page.push({ available: true, phase: 'joined', id: 2, status: 'ok', lastUploadAt: page.time, excluded: [] });
  await tick(14_999);
  assert.equal(page.reads.length, 1);
  await tick(1);
  assert.equal(page.background, true);
  assert.deepEqual(page.reads, [['all', false], ['all', false]]);
  await tick(299_999);
  assert.equal(page.reads.length, 2);
  await tick(1);
  assert.equal(page.reads.length, 3);
});

for (const depth of [5, 6]) {
  test(`idle page ${depth} refreshes in place with the reader's figures and fills gaps on return`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const page = await openBoard(t, { people: 400, me: 10 });
    for (let i = 1; i < depth; i++) await page.scrollOn();
    const offset = (depth - 1) * 50;
    page.scrollTo(offset * 44 + 100);
    page.respond = ({ rows }) => ({ version: 3, builtAt: page.time, people: 400,
      rows: rows.map(row => ({ ...row, tokens: 4321, cost: 42 })) });
    page.time += 300_000;
    t.mock.timers.tick(300_000);
    await page.settle();
    assert.deepEqual(page.offsets.slice(depth), [offset, 0]);
    assert.deepEqual(page.reads.slice(depth), [['all', false], ['near', false]]);
    assert.equal(page.rows().length, depth * 50);
    assert.match(page.panel.querySelector('.leaderboard-pin').textContent, /4321.*42/);
    assert.equal(page.panel.querySelector('.leaderboard-list').scrollTop, offset * 44 + 100);
    page.scrollTo(0);
    page.document.dispatchEvent(new Event('scroll'));
    t.mock.timers.tick(100);
    await page.settle();
    assert.deepEqual(page.offsets.slice(depth), [offset, 0, 0]);
    assert.match(page.rows()[0].textContent, /dev-1/);
  });
}

test('an upload waits for the next publication even for an existing rank and stops when hidden', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 2, age: 50_000 });
  const tick = async ms => { page.time += ms; t.mock.timers.tick(ms); await page.settle(); };
  const uploaded = () => page.push({ available: true, phase: 'joined', id: 2, status: 'ok', lastUploadAt: page.time, excluded: [] });
  uploaded();
  await tick(14_999);
  assert.equal(page.reads.length, 1);
  page.respond = ({ rows }) => ({ version: 3, builtAt: page.time, rows, people: 120 });
  await tick(1);
  assert.deepEqual(page.reads, [['all', false], ['all', false]]);
  page.document.hidden = true;
  await tick(70_000);
  uploaded();
  await tick(15_000);
  assert.equal(page.reads.length, 2);
});

test('a second upload just after publication keeps the first check and schedules its own', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 2, age: 1_000 });
  const tick = async ms => { page.time += ms; t.mock.timers.tick(ms); await page.settle(); };
  const upload = () => page.push({ available: true, phase: 'joined', id: 2, status: 'ok', lastUploadAt: page.time, excluded: [] });
  page.respond = ({ rows }) => ({ version: page.reads.length + 1, builtAt: page.time - 5_000, rows, people: 120 });
  upload();
  await tick(61_000);
  upload();
  await tick(2_999);
  assert.equal(page.reads.length, 1);
  await tick(1);
  assert.equal(page.reads.length, 2);
  await tick(59_999);
  assert.equal(page.reads.length, 2);
  await tick(1);
  assert.equal(page.reads.length, 3);
  await tick(60_000);
  assert.deepEqual(page.reads, [['all', false], ['all', false], ['all', false]]);
});

test('a cached ranking only has the remainder of its minute on return', async (t) => {
  const page = await openBoard(t, { age: 59_000 });
  const focus = () => page.document.defaultView.dispatchEvent(new Event('focus'));
  page.time += 999;
  focus();
  assert.deepEqual(page.offsets, [0]);
  page.time++;
  focus();
  await page.settle();
  assert.deepEqual(page.offsets, [0, 0]);
});

test('a slow manual read of the old publication does not consume the upload check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 2, age: 50_000 });
  const pending = Promise.withResolvers();
  const builtAt = page.time - 50_000;
  page.push({ available: true, phase: 'joined', id: 2, status: 'ok', lastUploadAt: page.time, excluded: [] });
  page.respond = async ({ refresh, rows }) => {
    if (refresh) await pending.promise;
    return { version: refresh ? 2 : 3, builtAt: refresh ? builtAt : page.time, rows, people: 120 };
  };
  const refreshing = page.view.refresh();
  const tick = async ms => { page.time += ms; t.mock.timers.tick(ms); await page.settle(); };
  await tick(16_000);
  pending.resolve();
  await refreshing;
  await tick(15_000);
  await tick(60_000);
  assert.deepEqual(page.reads, [['all', false], ['all', true], ['all', false]]);
});

for (const trigger of ['return', 'upload']) {
  test(`a ranking check on ${trigger} uses the cacheable URL without joining an earlier window's read`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const page = await openBoard(t, { me: 2, age: 50_000 });
    const tick = async ms => { page.time += ms; t.mock.timers.tick(ms); await page.settle(); };
    const pending = Promise.withResolvers();
    const urls = [];
    const service = createLeaderboardService({
      url: 'https://board.example', now: () => page.time, credentials: { read: () => null }, readState: () => null,
      fetch: async url => {
        urls.push(url);
        const builtAt = page.time;
        if (urls.length === 1) {
          await pending.promise;
          return Response.json({ version: 2, builtAt, people: 120 });
        }
        return Response.json({ version: 3, builtAt, people: 119 });
      }
    });
    if (trigger === 'upload') page.push({ available: true, phase: 'joined', id: 2, status: 'ok', lastUploadAt: page.time, excluded: [] });
    await tick(9_000);
    const first = service.board({ period: 'month', sort: 'tokens' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(urls.length, 1);
    // The Worker removes dev-1 and purges its cache while the first response is in flight.
    page.respond = async ({ rows, query }) => {
      const result = await service.board(query);
      return { ...result, rows: result.version === 3 ? rows.slice(1) : rows };
    };
    await tick(6_000);
    if (trigger === 'return') page.document.defaultView.dispatchEvent(new Event('focus'));
    await page.settle();
    assert.equal(urls.length, 2);
    assert.equal(urls[0], urls[1]);
    assert.doesNotMatch(urls[1], /refresh=1/);
    assert.match(page.rows()[0].textContent, /dev-2/);
    pending.resolve();
    await first;
    await tick(60_000);
    assert.equal(page.reads.length, 2);
    assert.match(page.rows()[0].textContent, /dev-2/);
  });
}

test('one upload only checks once even if publication is delayed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 1, age: 50_000 });
  const builtAt = page.time - 50_000;
  page.respond = ({ rows }) => ({ version: 2, rows, people: 120, builtAt });
  page.push({ available: true, phase: 'joined', id: 1, status: 'ok', lastUploadAt: page.time, excluded: [] });
  for (let i = 0; i < 10; i++) {
    page.time += 15_000;
    t.mock.timers.tick(15_000);
    await page.settle();
  }
  assert.deepEqual(page.reads, [['all', false], ['all', false]]);
});

test('a response expiring in transit is stale on return without an immediate cache bypass', async t => {
  const page = await openBoard(t);
  page.time += 60_000;
  page.respond = ({ rows }) => {
    const dispatchedAt = page.time;
    page.time += 1_100;
    return { version: 3, rows, people: 120, builtAt: dispatchedAt - 45_000,
      cache: { control: 'public, max-age=15', age: '14' } };
  };
  const focus = () => page.document.defaultView.dispatchEvent(new Event('focus'));
  focus();
  await page.settle();
  assert.deepEqual(page.reads, [['all', false], ['all', false]]);
  page.respond = ({ rows }) => ({ version: 4, rows: rows.slice(1), people: 119, builtAt: page.time });
  focus();
  await page.settle();
  assert.deepEqual(page.reads.slice(2), [['all', false]]);
  assert.match(page.rows()[0].textContent, /dev-2/);
});

test('an overdue removal appears without a second request and allows a retry after five seconds', async (t) => {
  const page = await openBoard(t);
  const builtAt = page.time;
  page.reads.length = 0;
  page.time += 90_000;
  page.respond = ({ rows }) => ({ version: 3, builtAt, rows: rows.slice(1), people: 119 });
  const focus = () => page.document.defaultView.dispatchEvent(new Event('focus'));
  focus();
  await page.settle();
  assert.match(page.rows()[0].textContent, /dev-2/);
  focus();
  await page.settle();
  assert.deepEqual(page.reads, [['all', false]]);
  page.time += 5_000;
  focus();
  await page.settle();
  assert.deepEqual(page.reads, [['all', false], ['all', false]]);
});

test('an expired long list rechecks the current block on focus', async t => {
  const page = await openBoard(t);
  await page.scrollOn();
  page.scrollTo(2400);
  page.time += 3_600_000;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  page.view.show();
  await page.settle();
  assert.equal(page.rows().length, 100);
  assert.deepEqual(page.offsets, [0, 50, 50]);
});

test('scrolling down during an expiry read keeps the validated pages', async (t) => {
  const page = await openBoard(t);
  await page.scrollOn();
  page.scrollTo(0);
  page.time += 60_000;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  page.scrollTo(500);
  await page.settle();
  assert.equal(page.rows().length, 100);
  assert.deepEqual(page.offsets, [0, 50, 0]);
  page.scrollTo(0);
  page.document.dispatchEvent(new Event('scroll'));
  await page.settle();
  assert.deepEqual(page.offsets, [0, 50, 0]);
  assert.equal(page.rows().length, 100);
});

test('a missed intersection during a return refresh can still load the next page', async (t) => {
  const page = await openBoard(t);
  await page.scrollOn();
  page.scrollTo(0);
  page.time += 60_000;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  const observer = page.watched[0];
  page.scrollTo(6000);
  observer.seen([{ isIntersecting: true }]);
  await page.settle();
  assert.notEqual(page.watched[0], observer, 'observe again even when the last row never left view');
  page.watched[0].seen([{ isIntersecting: true }]);
  await page.settle();
  assert.deepEqual(page.offsets, [0, 50, 0, 100]);
  assert.equal(page.rows().length, 120);
});

test('a background board completing after an upload cannot cancel the open profile check', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 1, age: 50_000 });
  const pending = Promise.withResolvers();
  page.respond = async ({ rows }) => {
    await pending.promise;
    return { version: 3, builtAt: page.time - 1000, people: 120, rows };
  };
  const background = page.view.refresh();
  page.person = personPage({ id: 1 });
  page.rows()[0].fire('click');
  await page.settle();
  assert.ok(!page.personRefresh);
  page.requested = null;
  page.push({ available: true, phase: 'joined', id: 1, status: 'ok', lastUploadAt: page.time, excluded: [] });
  page.time += 11000;
  t.mock.timers.tick(11000);
  pending.resolve();
  await background;
  page.time += 4000;
  t.mock.timers.tick(4000);
  await page.settle();
  assert.equal(page.requested, 1);
  assert.equal(page.personRefresh, true);
});

test('an upload updates the open personal profile at publication without reading the board', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 1, age: 50_000 });
  page.person = personPage({ id: 1 });
  page.rows()[0].fire('click');
  await page.settle();
  page.requested = null;
  page.push({ available: true, phase: 'joined', id: 1, status: 'ok', lastUploadAt: page.time, excluded: [] });
  page.time += 15_000;
  t.mock.timers.tick(15_000);
  await page.settle();
  assert.equal(page.requested, 1);
  assert.equal(page.personRefresh, true);
  assert.deepEqual(page.offsets, [0]);
});

test('manual profile refresh bypasses the cache while ordinary focus reuses the profile', async t => {
  const page = await openBoard(t, { me: 1 });
  page.person = personPage({ id: 1 });
  page.rows()[0].fire('click');
  await page.settle();
  assert.equal(page.personRefresh, false);
  page.requested = null;
  page.document.defaultView.dispatchEvent(new Event('focus'));
  assert.equal(page.requested, null);
  page.view.refresh();
  await page.settle();
  assert.equal(page.requested, 1);
  assert.equal(page.personRefresh, true);
});

test('an offline profile keeps its details and retries immediately when back online', async t => {
  const page = await openBoard(t);
  page.person = personPage({ name: 'Original' });
  page.rows()[0].fire('click');
  await page.settle();
  page.time += 60_000;
  page.person = Promise.reject({ code: 'unavailable' });
  page.document.defaultView.dispatchEvent(new Event('focus'));
  await page.settle();
  assert.match(page.panel.textContent, /Original/);
  assert.doesNotMatch(page.panel.textContent, /errorUnavailable/);
  page.person = personPage({ name: 'Updated' });
  page.document.defaultView.dispatchEvent(new Event('online'));
  await page.settle();
  assert.match(page.panel.textContent, /Updated/);
});

test('a missing profile no longer shows the old details or the original ranking row', async t => {
  const page = await openBoard(t);
  page.person = personPage({ name: 'Original' });
  page.rows()[0].fire('click');
  await page.settle();
  assert.match(page.panel.textContent, /Original/);
  page.person = Promise.reject({ code: 'not_found' });
  await page.view.refresh();
  assert.match(page.panel.textContent, /leaderboard.hidden/);
  assert.doesNotMatch(page.panel.textContent, /Original|dev-1/);
  assert.equal(page.panel.querySelector('.leaderboard-facts'), null);
  assert.ok(page.panel.querySelector('.back-home-button'));
});

test('a personal profile loading across the upload deadline refreshes once when free', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { me: 1, age: 50_000 });
  const pending = Promise.withResolvers();
  page.person = pending.promise;
  page.rows()[0].fire('click');
  assert.equal(page.requested, 1);
  page.requested = null;
  page.push({ available: true, phase: 'joined', id: 1, status: 'ok', lastUploadAt: page.time, excluded: [] });
  page.time += 15_000;
  t.mock.timers.tick(15_000);
  assert.equal(page.requested, null);
  page.person = personPage({ id: 1 });
  pending.resolve(page.person);
  await page.settle();
  assert.equal(page.requested, 1);
  assert.deepEqual(page.offsets, [0]);
});

test('an open profile refreshes instead of the board and closes at the same rank', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t);
  await page.scrollOn();
  page.scrollTo(2250);
  page.person = personPage({ id: 53, login: 'dev-53' });
  page.rows()[52].fire('click');
  await page.settle();
  page.requested = null;
  page.time += 300_000;
  t.mock.timers.tick(300_000);
  await page.settle();
  assert.equal(page.requested, 53);
  assert.deepEqual(page.offsets, [0, 50]);
  page.panel.querySelector('.back-home-button').fire('click');
  await page.settle();
  assert.deepEqual(page.offsets, [0, 50, 50]);
  assert.equal(page.panel.querySelector('.leaderboard-list').scrollTop, 2250);
});

test('a return to the top during pagination refreshes once after the page arrives', async (t) => {
  const page = await openBoard(t);
  await page.scrollOn();
  page.time += 60_000;
  page.watched[0].seen([{ isIntersecting: true }]);
  page.document.defaultView.dispatchEvent(new Event('focus'));
  page.scrollTo(0);
  page.document.dispatchEvent(new Event('scroll'));
  await page.settle();
  assert.deepEqual(page.offsets, [0, 50, 100, 0]);
  assert.equal(page.rows().length, 120);
});

test('the upload preview lets the person inspect any shared date without changing the choice', async (t) => {
  const day = (date, tokens) => ({ date, tools: { codex: [tokens, 0, 0, 0, 0, 1000000, 1] }, models: { model: [tokens, 0, 0, 0, 0, 1000000] } });
  const laptop = { source: 'laptop', name: 'Laptop', local: true, included: true, tokens: 1200, cost: 2,
    daily: [day('2025-12-23', 1000), day('2026-12-23', 200)], modelNames: { model: 'Public model' } };
  const desktop = { ...laptop, source: 'desktop', local: false, tokens: 450, daily: [day('2026-12-22', 150), day('2026-12-23', 300)],
    allTime: [450, 0, 0, 0, 0] };
  const page = await openBoard(t, { devices: [laptop, desktop] });
  page.view.openAccount();
  await page.settle();
  const click = selector => page.panel.querySelector(selector).fire('click');
  const sources = () => JSON.parse(page.panel.querySelector('.leaderboard-json').textContent).sources;
  const preview = () => page.panel.querySelector('.leaderboard-join-preview');
  const summary = () => page.panel.querySelector('.leaderboard-share-summary').textContent;
  assert.equal(page.panel.querySelectorAll('.settings-switch').length, 1, 'only the other device has a switch');
  assert.ok(preview()?.querySelector('.about-settings-github-mark'));
  assert.match(preview().textContent, /leaderboard\.yourName/);
  assert.equal(preview().querySelector('small').textContent, 'Dec 23, 2025 – Dec 23, 2026 · 3 days');
  assert.deepEqual(preview().querySelectorAll('time').map(node => node.getAttribute('datetime')), ['2025-12-23', '2026-12-23']);
  assert.match(preview().querySelector('.leaderboard-figures').textContent, /1650 short.*\$4/);
  assert.equal(page.panel.querySelector('.leaderboard-share-summary'), null);
  click('.leaderboard-more');
  assert.equal(preview(), null);
  assert.match(summary(), /3 days.*Dec 23, 2025 – Dec 23, 2026.*1650 short.*\$4/);
  const select = page.panel.querySelector('select');
  assert.ok(select, 'there is a date picker when sharing multiple days');
  assert.deepEqual(select.children.map(option => option.textContent), ['Dec 23, 2026', 'Dec 22, 2026', 'Dec 23, 2025']);
  assert.equal(select.value, '2026-12-23');
  assert.match(summary(), /1650 short/);
  assert.match(summary(), /2025/);
  assert.match(page.panel.querySelector('.leaderboard-sent-rows').textContent, /Public model500 short/);
  assert.deepEqual(sources().map(row => row.id), ['laptop', 'desktop']);
  select.value = '2026-12-22';
  select.fire('change');
  assert.deepEqual(sources(), [{ id: 'desktop', allTime: desktop.allTime, days: [desktop.daily[0]] }]);
  assert.match(page.panel.querySelector('.leaderboard-sent-rows').textContent, /codex150 short/);
  assert.match(summary(), /1650 short/);
  assert.equal(page.previews, 1);
  click('.back-home-button');
  const toggle = page.panel.querySelector('.settings-switch');
  toggle.checked = false;
  toggle.fire('change');
  assert.equal(page.panel.querySelector('.settings-switch'), toggle);
  assert.equal(toggle.checked, false);
  assert.match(preview().textContent, /2 days.*1200 short.*\$2/);
  click('.leaderboard-more');
  assert.match(summary(), /2 days.*1200 short.*\$2/);
  assert.deepEqual(page.panel.querySelector('select').children.map(option => option.textContent), ['Dec 23, 2026', 'Dec 23, 2025']);
  assert.deepEqual(sources(), [{ id: 'laptop', days: [laptop.daily[1]] }]);
  click('.back-home-button');
  click('.leaderboard-primary');
  assert.deepEqual(page.joined, { offered: [{ source: 'laptop', local: true }, { source: 'desktop', local: false }], excluded: ['desktop'] });
});

test('the management date picker and upload frequency keep separate change handlers in both directions', async (t) => {
  const daily = [12, 34].map((tokens, i) => ({ date: `2026-12-2${i + 2}`, tools: { codex: [tokens, 0, 0, 0, 0, 0, 1] }, models: {} }));
  const device = { source: 'laptop', name: 'Laptop', local: true, included: true, tokens: 46, cost: 0, daily, modelNames: {} };
  const page = await openBoard(t, { me: 1, devices: [device] });
  page.view.openAccount();
  await page.settle();
  const change = value => {
    const select = page.panel.querySelector('select');
    select.value = value;
    select.fire('change');
  };
  page.panel.querySelector('.leaderboard-more').fire('click');
  change('2026-12-22');
  await page.settle();
  assert.equal(page.pace, undefined);
  assert.match(page.panel.querySelector('.leaderboard-sent-rows').textContent, /codex12 short/);
  assert.deepEqual(JSON.parse(page.panel.querySelector('.leaderboard-json').textContent).sources[0].days, [daily[0]]);
  page.panel.querySelector('.back-home-button').fire('click');
  change('3600');
  assert.equal(page.pace, 3600);
});

test('device help stays in the heading and closes on leaving management', async (t) => {
  const page = await openBoard(t, { me: 1 });
  page.view.openAccount();
  await page.settle();
  const trigger = page.panel.querySelector('.leaderboard-section').querySelector('h3').querySelector('.settings-help-trigger');
  const note = page.panel.querySelector('.settings-help-popover');
  assert.equal(trigger.getAttribute('aria-describedby'), note.id);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.match(note.textContent, /leaderboard\.devicesNote/);
  trigger.getBoundingClientRect = () => ({ left: 70, top: 200, right: 88, bottom: 218, width: 18 });
  trigger.fire('click');
  assert.equal(note.open, true);
  page.view.render();
  assert.equal(page.panel.querySelector('.settings-help-trigger'), trigger);
  page.panel.querySelector('.leaderboard-more').fire('click');
  assert.equal(note.open, false);
});

test('signing in again shows the whole available history without a date switch', async (t) => {
  const day = { date: '2026-12-21', tools: { codex: [8, 0, 0, 0, 0, 0, 1] }, models: {} };
  const device = { source: 'laptop', name: 'Laptop', local: true, included: true, tokens: 8, cost: 1, daily: [day], modelNames: {} };
  const page = await openBoard(t, { devices: [device] });
  page.push({ phase: 'signed_out', error: '', status: 'ok', excluded: [] });
  page.view.openAccount();
  await page.settle();
  assert.equal(page.panel.querySelector('.settings-switch'), null);
  const preview = page.panel.querySelector('.leaderboard-join-preview');
  assert.equal(preview.querySelector('small').textContent, 'Dec 21 · 1 day');
  assert.match(preview.textContent, /8 short/);
  page.today = '2026-12-24';
  page.panel.querySelector('.leaderboard-more').fire('click');
  assert.equal(page.previews, 1);
  assert.match(page.panel.querySelector('.leaderboard-share-summary').textContent, /shareRange.*1 day.*Dec 21.*8 short/);
  assert.equal(page.panel.querySelector('select'), null);
  assert.match(page.panel.querySelector('.leaderboard-json').textContent, /2026-12-21/);
});

test('opening upload details during an account refresh uses the latest device choices', async (t) => {
  const page = await openBoard(t, { me: 1 });
  const refresh = Promise.withResolvers();
  page.refresh = () => refresh.promise;
  page.preview = () => ['laptop', 'desktop'].map((source, index) => ({
    source, local: !index, name: source, included: !index, tokens: 10, cost: 0, modelNames: {},
    daily: [{ date: '2026-12-23', tools: { codex: [10, 0, 0, 0, 0, 0, 1] }, models: {} }]
  }));
  page.view.openAccount();
  await page.settle();
  page.panel.querySelector('.leaderboard-more').fire('click');
  refresh.resolve({ phase: 'joined', id: 1, login: 'dev-1', error: '', status: 'ok', excluded: ['desktop'] });
  await page.settle();
  assert.match(page.panel.querySelector('.leaderboard-share-summary').textContent, /10 short/);
  assert.deepEqual(JSON.parse(page.panel.querySelector('.leaderboard-json').textContent).sources.map(row => row.id), ['laptop']);
});

test('the management preview drops a selected day when its device is left out', async (t) => {
  const yesterday = { date: '2026-12-22', tools: { codex: [15, 0, 0, 0, 0, 0, 1] }, models: {} };
  const desktop = { source: 'desktop', name: 'Desktop', local: false, included: true, tokens: 15, cost: 0,
    daily: [yesterday], modelNames: {} };
  const page = await openBoard(t, { me: 1, devices: [desktop] });
  page.view.openAccount();
  await page.settle();
  page.panel.querySelector('.leaderboard-more').fire('click');
  assert.match(page.panel.querySelector('.leaderboard-json').textContent, /2026-12-22/, 'the newest available day when today is missing');
  page.push({ available: true, phase: 'joined', id: 1, login: 'dev-1', error: '', status: 'ok', excluded: ['desktop'] });
  assert.match(page.panel.textContent, /leaderboard.noSharedDays/);
  assert.equal(page.panel.querySelector('.leaderboard-json'), null);
  assert.equal(page.panel.querySelector('.leaderboard-share-summary'), null);
});

test('a completed scan refreshes a waiting join page once without signing in', async (t) => {
  const page = await openBoard(t, { devices: [] });
  let history = 'ready';
  const { connection, call, requests } = connect(t, 'https://board.example', {
    historyState: () => history, push: page.push
  });
  page.push((await call('status')).value);
  // A membership notification can be the first broadcast after a device rename.
  history = 'loading';
  await call('join', { offered: [] });
  page.view.openAccount();
  await page.settle();
  const primary = () => page.panel.querySelector('.leaderboard-primary');
  assert.equal(primary().disabled, true);
  assert.equal(primary().getAttribute('aria-busy'), 'true');
  assert.match(primary().textContent, /periodRange.loading/);
  assert.equal(page.previews, 1);
  page.preview = () => [{ source: 'laptop', local: true, name: 'Laptop', included: true, tokens: 0, cost: 0, daily: [], modelNames: {} }];
  history = 'ready';
  connection.usageChanged();
  connection.usageChanged();
  await page.settle();
  assert.equal(page.previews, 2);
  assert.deepEqual(requests, []);
  assert.equal(page.joined, undefined);
  assert.match(page.panel.textContent, /Laptop/);
  assert.equal(primary().disabled, false);
  assert.equal(primary().getAttribute('aria-busy'), undefined);
  primary().fire('click');
  await page.settle();
  assert.deepEqual(page.joined.offered, [{ source: 'laptop', local: true }]);
});

test('a ready notification during a slow preview is not lost on sign-in', async (t) => {
  const page = await openBoard(t);
  const first = Promise.withResolvers();
  const status = { phase: 'signed_out', excluded: [], error: '' };
  page.push({ ...status, history: 'loading' });
  page.preview = () => first.promise;
  page.view.openAccount();
  page.push({ ...status, history: 'ready' });
  page.preview = () => [{ source: 'laptop', local: true, name: 'Laptop', included: true, tokens: 0, cost: 0, daily: [], modelNames: {} }];
  first.resolve([]);
  await page.settle();
  assert.equal(page.previews, 2);
  assert.match(page.panel.querySelector('.leaderboard-primary').textContent, /signInAgain/);
  assert.equal(page.joined, undefined);
});

test('disabled history explains the setting, and a stalled scan offers retry without polling', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t);
  const status = { phase: 'out', excluded: [], error: '' };
  page.push({ ...status, history: 'disabled' });
  page.view.openAccount();
  await page.settle();
  assert.match(page.panel.textContent, /leaderboard.noHistory/);
  assert.equal(page.panel.querySelector('.leaderboard-primary').disabled, true);
  page.push({ ...status, history: 'loading' });
  await page.settle();
  assert.match(page.panel.textContent, /periodRange.loading/);
  page.panel.querySelector('.leaderboard-more').fire('click');
  assert.match(page.panel.textContent, /periodRange.loading/);
  page.panel.querySelector('.back-home-button').fire('click');
  t.mock.timers.tick(60_000);
  page.panel.querySelector('.leaderboard-more').fire('click');
  page.panel.querySelector('.back-home-button').fire('click');
  assert.match(page.panel.textContent, /leaderboard.retry/);
  assert.equal(page.previews, 2);
  page.view.hide();
  page.push({ ...status, history: 'ready' });
  assert.equal(page.previews, 2);
});

test('restarting collection invalidates an open join preview until local history returns', async t => {
  const local = { source: 'laptop', local: true, name: 'Laptop', included: true, tokens: 10, cost: 0, daily: [], modelNames: {} };
  const peer = { ...local, source: 'desktop', name: 'Desktop', local: false };
  const page = await openBoard(t, { devices: [local, peer] });
  const push = history => page.push({ phase: 'out', history, excluded: [], error: '' });
  push('ready');
  page.view.openAccount();
  await page.settle();
  const primary = () => page.panel.querySelector('.leaderboard-primary');
  const toggle = page.panel.querySelector('.settings-switch');
  toggle.checked = false;
  toggle.fire('change');
  page.preview = () => [];
  push('loading');
  assert.equal(primary().disabled, true);
  await page.settle();
  assert.doesNotMatch(page.panel.textContent, /Laptop/);
  page.preview = () => [{ ...local, name: 'New Laptop' }, { ...peer, included: true }];
  push('ready');
  await page.settle();
  assert.match(page.panel.textContent, /New Laptop/);
  assert.equal(page.panel.querySelector('.settings-switch').checked, false);
  assert.equal(primary().disabled, false);
  assert.equal(page.joined, undefined);
});

test('retry after a stalled scan refreshes the preview without signing in', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t, { devices: [] });
  page.push({ phase: 'out', history: 'loading', excluded: [], error: '' });
  page.view.openAccount();
  await page.settle();
  t.mock.timers.tick(60_000);
  const primary = () => page.panel.querySelector('.leaderboard-primary');
  assert.match(primary().textContent, /leaderboard.retry/);
  page.preview = () => [{ source: 'laptop', local: true, name: 'Laptop', included: true, tokens: 0, cost: 0, daily: [], modelNames: {} }];
  page.scan = async () => 'historyFailed';
  primary().fire('click');
  await page.settle();
  assert.match(primary().textContent, /leaderboard.retry/);
  assert.equal(page.previews, 1);
  const stalled = Promise.withResolvers();
  page.scan = t.mock.fn(() => stalled.promise);
  primary().fire('click');
  assert.equal(primary().disabled, true);
  t.mock.timers.tick(60_000);
  assert.match(primary().textContent, /leaderboard.retry/);
  assert.equal(primary().disabled, false);
  assert.equal(page.scan.mock.callCount(), 1);
  assert.equal(page.previews, 1);
  const scan = Promise.withResolvers();
  page.scan = () => scan.promise;
  primary().fire('click');
  stalled.resolve('historyFailed');
  await page.settle();
  assert.equal(primary().disabled, true);
  page.push({ phase: 'out', history: 'ready', excluded: [], error: '' });
  scan.resolve('done');
  await page.settle();
  assert.equal(page.previews, 2);
  assert.match(page.panel.textContent, /Laptop/);
  assert.equal(primary().disabled, false);
  assert.equal(page.joined, undefined);
});

test('reopening Join during Retry receives readiness even if the old scan rejects later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t);
  const scan = Promise.withResolvers();
  page.scan = () => scan.promise;
  const push = history => page.push({ phase: 'out', history, excluded: [], error: '' });
  push('loading');
  page.view.openAccount();
  await page.settle();
  t.mock.timers.tick(60_000);
  page.panel.querySelector('.leaderboard-primary').fire('click');
  page.panel.querySelector('.back-home-button').fire('click');
  page.view.openAccount();
  await page.settle();
  page.preview = () => [{ source: 'laptop', local: true, name: 'Laptop', included: true, tokens: 0, cost: 0, daily: [], modelNames: {} }];
  push('ready');
  await page.settle();
  const primary = () => page.panel.querySelector('.leaderboard-primary');
  assert.match(page.panel.textContent, /Laptop/);
  assert.equal(primary().disabled, false, 'the old scan is still pending');
  assert.equal(page.joined, undefined);
  const signIn = Promise.withResolvers();
  page.join = () => signIn.promise;
  primary().fire('click');
  assert.equal(primary().disabled, true);
  scan.reject(new Error('old scan failed'));
  await page.settle();
  assert.equal(primary().disabled, true, 'the old retry cannot release the new sign-in');
  assert.doesNotMatch(page.panel.textContent, /errorUnavailable/);
  signIn.resolve();
  await page.settle();
  assert.equal(primary().disabled, false);
});

test('a readiness change replaces a failed preview with the disabled history notice', async t => {
  const page = await openBoard(t);
  page.preview = async () => { throw new Error('offline'); };
  page.view.openAccount();
  await page.settle();
  assert.match(page.panel.textContent, /errorUnavailable/);
  page.preview = () => [];
  page.push({ phase: 'out', history: 'disabled', excluded: [], error: '' });
  await page.settle();
  assert.match(page.panel.textContent, /leaderboard.noHistory/);
});

test('cancelling sign-in retains retry after a history timeout during authorization', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = await openBoard(t);
  const push = (phase, history) => page.push({ phase, history, excluded: [], error: '' });
  push('out', 'ready');
  page.preview = () => [{ source: 'laptop', local: true, name: 'Laptop', included: true, tokens: 0, cost: 0, daily: [], modelNames: {} }];
  page.view.openAccount();
  await page.settle();
  push('joining', 'ready');
  page.preview = () => [];
  push('joining', 'loading');
  await page.settle();
  t.mock.timers.tick(60_000);
  push('out', 'loading');
  assert.match(page.panel.querySelector('.leaderboard-primary').textContent, /leaderboard.retry/);
});

test('joining waits for the devices the page shows, and a failed list is only read again', async (t) => {
  const device = (source, included = true) => ({ source, local: source === 'laptop', name: source, included, tokens: 0, cost: 0, daily: [], modelNames: {} });
  const page = await openBoard(t);
  const join = () => page.panel.querySelector('.leaderboard-primary');
  const answers = [];
  page.preview = () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); });
  page.view.openAccount();
  assert.equal(join().disabled, true, 'while the list is on its way');
  answers[0].reject(new Error('offline'));
  await page.settle();
  assert.deepEqual([join().disabled, join().textContent], [false, 'en:leaderboard.retry']);
  join().fire('click');
  answers[1].resolve([device('laptop'), device('desktop')]);
  await page.settle();
  assert.equal(page.joined, undefined, 'the list is new, so it is shown before anyone joins with it');

  page.panel.querySelector('.back-home-button').fire('click');
  page.view.openAccount();
  assert.equal(join().disabled, true, 'an earlier list may be out of date');
  page.panel.querySelector('.back-home-button').fire('click');
  page.view.openAccount();
  answers[3].resolve([device('laptop'), device('desktop')]);
  await page.settle();
  const [desktop] = page.panel.querySelectorAll('.settings-switch');
  desktop.checked = false;
  desktop.fire('change');
  answers[2].resolve([device('laptop'), device('desktop')]);
  await page.settle();
  page.panel.querySelector('.leaderboard-more').fire('click');
  page.panel.querySelector('.back-home-button').fire('click');
  join().fire('click');
  await page.settle();
  assert.deepEqual(page.joined, { offered: [{ source: 'laptop', local: true }, { source: 'desktop', local: false }], excluded: ['desktop'] }, 'neither a late answer nor a look at what is sent undoes a choice');
});

test('a changed device list refreshes the join preview and keeps switches until another explicit click', async (t) => {
  const device = (source, tokens, included = true) => ({
    source, name: source, local: source === 'laptop', included, tokens, cost: 0, modelNames: {},
    daily: [{ date: '2026-12-23', tools: { codex: [tokens, 0, 0, 0, 0, 0] }, models: {} }]
  });
  const page = await openBoard(t, { devices: [device('laptop', 10), device('desktop', 20), device('studio', 30, false)] });
  page.view.openAccount();
  await page.settle();
  for (const toggle of page.panel.querySelectorAll('.settings-switch')) {
    toggle.checked = !toggle.checked;
    toggle.fire('change');
  }
  const attempts = [];
  page.join = async choice => {
    attempts.push(choice);
    if (attempts.length === 1) throw Object.assign(new Error(), { code: 'devices_changed' });
  };
  page.preview = () => [device('studio', 30, false), device('desktop', 20), device('new', 50), device('laptop', 10)];
  const join = () => page.panel.querySelector('.leaderboard-primary').fire('click');
  join();
  await page.settle();
  assert.equal(attempts.length, 1);
  assert.equal(page.previews, 2);
  assert.match(page.panel.querySelector('.leaderboard-notice').textContent, /devicesChanged/);
  assert.match(page.panel.querySelector('.leaderboard-join-preview').textContent, /90 short/);
  assert.deepEqual(page.panel.querySelectorAll('.settings-switch').map(toggle => toggle.checked), [true, false, true]);
  const added = page.panel.querySelectorAll('.settings-switch')[2];
  added.checked = false;
  added.fire('change');
  join();
  await page.settle();
  assert.deepEqual(attempts[1].excluded, ['desktop', 'new']);
  assert.deepEqual(attempts[1].offered.map(row => row.source), ['studio', 'desktop', 'new', 'laptop']);
});

test('join choices follow a missing device until this preview is closed', async (t) => {
  const device = source => ({ source, name: source, local: source === 'laptop', included: true, tokens: 0, cost: 0, daily: [], modelNames: {} });
  const page = await openBoard(t);
  let sources = ['laptop', 'desktop'];
  page.preview = () => sources.map(device);
  page.join = () => Promise.reject({ code: 'devices_changed' });
  const refresh = async next => {
    sources = next;
    page.panel.querySelector('.leaderboard-primary').fire('click');
    await page.settle();
  };
  page.view.openAccount();
  await page.settle();
  const toggle = page.panel.querySelector('.settings-switch');
  toggle.checked = false;
  toggle.fire('change');
  await refresh(['laptop']);
  assert.equal(page.panel.querySelector('.settings-switch'), null);
  await refresh(['laptop', 'new', 'desktop']);
  assert.deepEqual(page.joined.offered, [{ source: 'laptop', local: true }]);
  assert.deepEqual(page.joined.excluded, ['desktop'], 'the submission while offline still excludes it');
  assert.deepEqual(page.panel.querySelectorAll('.settings-switch').map(node => node.checked), [true, false]);
  page.panel.querySelector('.back-home-button').fire('click');
  page.view.openAccount();
  await page.settle();
  assert.deepEqual(page.panel.querySelectorAll('.settings-switch').map(node => node.checked), [true, true]);
});

test('a failed join preview refresh keeps exclusions for the next device check', async (t) => {
  const desktop = { source: 'desktop', name: 'Desktop', local: false, included: true, tokens: 0, cost: 0, daily: [], modelNames: {} };
  const laptop = { ...desktop, source: 'laptop', name: 'Laptop', local: true };
  const page = await openBoard(t, { devices: [laptop, desktop] });
  page.view.openAccount();
  await page.settle();
  const toggle = page.panel.querySelector('.settings-switch');
  toggle.checked = false;
  toggle.fire('change');
  page.join = () => Promise.reject({ code: 'devices_changed' });
  page.preview = () => Promise.reject(new Error('offline'));
  page.panel.querySelector('.leaderboard-primary').fire('click');
  await page.settle();
  assert.match(page.panel.textContent, /leaderboard.errorUnavailable/);
  assert.equal(page.panel.querySelector('.settings-switch').checked, false);
  page.preview = () => [laptop, { ...desktop, included: true }, { ...desktop, source: 'new', included: true }];
  page.panel.querySelector('.leaderboard-primary').fire('click');
  await page.settle();
  assert.deepEqual(page.panel.querySelectorAll('.settings-switch').map(node => node.checked), [false, true]);
});

test('a device left out on another computer switches off while its page is open', async (t) => {
  const device = { source: 'desktop', local: false, name: 'Desktop', included: true, tokens: 0, cost: 0, daily: [], modelNames: {} };
  const page = await openBoard(t, { me: 1, devices: [device] });
  page.view.openAccount();
  await page.settle();
  const isOn = () => page.panel.querySelectorAll('.settings-switch').at(-1).checked;
  assert.equal(isOn(), true);
  page.push({ available: true, phase: 'joined', id: 1, login: 'dev-1', error: '', status: 'ok', excluded: ['desktop'] });
  assert.equal(isOn(), false);
});

test('signing out says what happens first, then goes back to the ranking', async (t) => {
  const page = await openBoard(t, { me: 1 });
  page.view.openAccount();
  await page.settle();
  page.panel.querySelector('.leaderboard-sign-out').fire('click');
  assert.equal(page.signedOut, undefined);
  const cancel = page.panel.querySelector('.leaderboard-retry');
  assert.deepEqual([page.panel.querySelector('.leaderboard-ending').textContent.includes('en:leaderboard.signOutNote'), page.panel.querySelector('.is-danger')], [true, null]);
  page.panel.querySelectorAll('.leaderboard-retry')[1].fire('click', { detail: 2 });
  assert.equal(page.signedOut, undefined, 'a double click does not answer the question');
  cancel.fire('click');
  assert.ok(page.panel.querySelector('.leaderboard-sign-out'));
  page.panel.querySelector('.leaderboard-sign-out').fire('click');
  page.panel.querySelectorAll('.leaderboard-retry')[1].fire('click');
  assert.deepEqual(page.panel.querySelectorAll('.leaderboard-retry').map(answer => answer.disabled), [true, true], 'one answer is enough');
  await page.settle();
  assert.deepEqual([page.signedOut, page.panel.dataset.page], [true, 'board']);
});

test('places give every token, and a line once there are two ranks to join', async (t) => {
  for (const [trend, lines] of [[[4], 0], [[4, 1], 1]]) {
    const [first] = (await openBoard(t, { trend })).rows();
    assert.equal(first.querySelector('.leaderboard-figures').textContent, '1000 tokens$1');
    assert.equal(first.querySelector('.leaderboard-trend').children.length, lines * 2);
  }
});

test('today leaves out the rank line, which only a longer period has', async (t) => {
  const page = await openBoard(t, { trend: [4, 1] });
  const list = () => page.panel.querySelector('.leaderboard-list');
  for (const [scope, lines] of [['day', 0], ['week', 1], ['all', 1], ['month', 1]]) {
    page.tabs.fire('click', { target: { closest: () => ({ dataset: { scope } }) } });
    await page.settle();
    const [first] = page.rows();
    assert.equal(first.querySelectorAll('.leaderboard-trend').length, lines, scope);
    assert.equal(page.panel.querySelectorAll('.leaderboard-replay').length, lines, scope);
    assert.deepEqual([first, list()].map(node => node.classList.contains('is-plain')), [!lines, !lines], scope);
  }
});

test('the widget offers every period the Dashboard does and marks the one shown', async (t) => {
  const renderer = path.join(__dirname, '../../src/electron/renderer');
  const read = file => fs.readFileSync(path.join(renderer, file), 'utf8');
  const scopesIn = (file, id) => [...read(file).split(`id="${id}"`)[1].split(/<\/(?:nav|div)>/)[0].matchAll(/data-scope="(\w+)"/g)].map(match => match[1]);
  const scopes = scopesIn('index.html', 'leaderboardScopeTabs');
  assert.deepEqual(scopes, ['day', 'yesterday', 'week', 'month', 'all']);
  assert.deepEqual(scopesIn('dashboard/dashboard.html', 'leaderboardPeriods'), scopes);
  assert.match(read('styles.css'), new RegExp(`\\.leaderboard-scope-tabs \\{ --period-count: ${scopes.length}; \\}`));
  const page = await openBoard(t);
  const buttons = scopes.map(scope => Object.assign(page.document.createElement('button'), { dataset: { scope } }));
  page.tabs.querySelectorAll = () => buttons;
  let index;
  page.tabs.style.setProperty = (name, value) => { if (name === '--period-index') index = value; };
  const periods = [];
  page.respond = ({ rows, query }) => { periods.push(query.period); return { version: 2, builtAt: page.time, rows, people: 1, tokens: 1, cost: 1 }; };
  for (const [position, scope] of scopes.entries()) {
    page.tabs.fire('click', { target: { closest: () => buttons[position] } });
    await page.settle();
    assert.equal(index, String(position), scope);
    assert.deepEqual(buttons.map(button => button.getAttribute('aria-pressed')), scopes.map(other => String(other === scope)));
  }
  assert.ok(periods.includes('week'));
});

test('the headline gives the distance to the place above, or below for first place', async (t) => {
  for (const [me, people, line] of [[1, 1, ''], [1, 3, 'en:leaderboard.lead 1 short 2'], [3, 3, 'en:leaderboard.gap 1 short 2']]) {
    const { headline } = await openBoard(t, { me, people });
    assert.deepEqual(headline.querySelector('.leaderboard-foot').children.map(node => node.textContent), line ? [line] : []);
  }
});

test('a person sees their own row below the list while the list does not show it', async (t) => {
  const page = await openBoard(t, { me: 3, people: 3 });
  const pin = () => page.panel.querySelector('.leaderboard-pin');
  assert.equal(pin().hidden, true);
  page.watched.at(-1).seen([{ isIntersecting: false }]);
  assert.equal(pin().hidden, false);
  assert.match(pin().textContent, /^3.*998 tokens\$1$/);
  page.language = 'ja';
  page.view.show();
  assert.equal(pin().hidden, false, 'a repaint keeps it');
  page.watched.at(-1).seen([{ isIntersecting: true }]);
  assert.equal(pin().hidden, true);
  assert.equal((await openBoard(t)).panel.querySelector('.leaderboard-pin'), null, 'nobody signed in');
  page.push({ available: true, phase: 'joined', id: 2, login: 'dev-3', error: '', status: 'ok', excluded: [] });
  await page.settle();
  assert.match(page.panel.querySelector('.is-me').textContent, /dev-2/, 'known by number, as someone else can take the old name');
});

test('the keyboard walks the calendar and picks a day like a click does', async (t) => {
  const page = await openBoard(t);
  const dates = Array.from({ length: 21 }, (_, index) => `2026-07-${index + 10}`);
  page.person = personPage({ days: dates.map((date, index) => personDay(date, index + 1)) });
  page.rows()[0].fire('click');
  await page.settle();
  const canvas = () => page.panel.querySelector('.leaderboard-heatmap');
  const days = () => canvas().querySelectorAll('.heat');
  const stops = () => days().filter(day => day.getAttribute('tabindex') === '0').map(day => day.dataset.d);
  const press = (key, options = {}) => canvas().fire('keydown', { key, target: page.document.activeElement, preventDefault() {}, ...options });
  const picked = () => page.panel.querySelector('.leaderboard-picked')?.textContent;
  assert.deepEqual(stops(), ['2026-07-30'], 'one stop, on the newest day');
  days().at(-1).focus();
  for (const [key, date] of [['ArrowRight', '30'], ['ArrowLeft', '23'], ['ArrowUp', '22'], ['Home', '10'], ['ArrowDown', '11']]) {
    press(key);
    assert.deepEqual([page.document.activeElement.dataset.d, stops()], [`2026-07-${date}`, [`2026-07-${date}`]], key);
  }
  press('Enter', { ctrlKey: true });
  assert.equal(picked(), undefined);
  press('Enter');
  assert.match(picked(), /2 tokens/);
  assert.deepEqual([stops(), days()[1].getAttribute('aria-pressed')], [['2026-07-11'], 'true'], 'the page around it was drawn again');
  press(' ');
  assert.equal(picked(), undefined);
});

test('another language or currency repaints an open page', async (t) => {
  const page = await openBoard(t);
  page.language = 'ja';
  page.view.show();
  assert.match(page.panel.textContent, /ja:leaderboard\.scope\.all/);
  assert.doesNotMatch(page.panel.textContent, /en:/);
});

test('rank replay aligns dates, preserves gaps and displays global ranks after a crossover', () => {
  const { timeline, amountAt } = require('../../src/electron/renderer/leaderboardReplay');
  const frames = timeline([
    { history: [['2026-12-01', 8, null, null], ['2026-12-03', 2, 210, 3]] },
    { history: [['2026-12-01', 3, 100, 0], ['2026-12-02', 5, 120, 1], ['2026-12-03', 9, 125, 2]] }
  ]);
  assert.deepEqual(frames, [
    { day: '2026-12-01', points: [{ rank: 8, slot: 1, tokens: null, cost: null }, { rank: 3, slot: 0, tokens: 100, cost: 0 }] },
    { day: '2026-12-02', points: [null, { rank: 5, slot: 0, tokens: 120, cost: 1 }] },
    { day: '2026-12-03', points: [{ rank: 2, slot: 0, tokens: 210, cost: 3 }, { rank: 9, slot: 1, tokens: 125, cost: 2 }] }
  ]);
  assert.equal(amountAt(null, 210, 0.5), null);
  assert.equal(amountAt(100, undefined, 0.5), 100);
  assert.equal(amountAt(0, 1, 0.5), 0.5);
  assert.equal(amountAt(120, 100, 0.5), 110);
  assert.deepEqual(timeline([]), []);
});

test('rank replay smooths narrow plots without skipping a selected day, a gap or the first known total', () => {
  const { timeline, replayStops } = require('../../src/electron/renderer/leaderboardReplay');
  const history = Array.from({ length: 14 }, (_, i) => [`2026-12-${i + 10}`, 1, i * 100, 0]);
  const frames = timeline([{ history }]);
  assert.deepEqual(replayStops(frames, 408, 0), [0, 1, 3, 5, 7, 9, 11, 13]);
  assert.deepEqual(replayStops(frames, 100, 6), [0, 1, 5, 6, 9, 13]);
  const dated = timeline([
    { history: history.filter((_, i) => i !== 3) },
    { history: history.map(([date, rank, tokens, cost], i) => i < 8 ? [date, rank, null, null] : [date, rank, tokens, cost]) }
  ]);
  assert.deepEqual(replayStops(dated, 100, 0), [0, 1, 2, 3, 4, 5, 7, 8, 9, 13]);
  const missing = timeline([{ history: history.filter((_, i) => i !== 4) }]);
  assert.deepEqual(replayStops(missing, 100, 0), [0, 3, 4, 8, 12]);
});

async function pausedReplay(t, compact = false, rows = [{ id: 1, history: [['2026-12-01', 2, 100, 1], ['2026-12-02', 1, 200, 2]] }]) {
  const pending = Promise.withResolvers();
  const frame = t.mock.fn(() => 1);
  const document = new EventTarget();
  const strokes = [];
  const pen = {
    setTransform() {}, clearRect() { strokes.length = 0; }, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
    stroke() { strokes.push(this.globalAlpha); }, arc() {}, fill() {}
  };
  document.createElement = tag => Object.assign(new Element(tag), {
    isConnected: true, clientWidth: 300, clientHeight: 108, getContext: () => pen, click() { this.onclick(); }
  });
  const window = { matchMedia: () => new EventTarget() };
  require('node:vm').runInNewContext(fs.readFileSync(require.resolve('../../src/electron/renderer/leaderboardReplay'), 'utf8'), {
    window, document, performance: { now: () => 0 }, requestAnimationFrame: frame, cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} }
  });
  const host = new Element();
  const player = window.TokenMonitorLeaderboardReplay.openReplay(host, rows.map(row => row.id), 'tokens', () => pending.promise,
    key => key, person => {
      const row = new Element();
      if (person.me) row.classList.add('is-me');
      const name = new Element();
      name.className = 'leaderboard-who';
      row.append(new Element(), name);
      row.firstElementChild = row.children[0];
      const figures = [new Element(), new Element()];
      row.querySelectorAll = selector => selector === '.lb-figure, .leaderboard-figure' ? figures : [];
      return row;
    }, String, String, { compact });
  player.pause();
  assert.ok(host.querySelector('.is-opening'));
  pending.resolve({ rows });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.querySelector('.is-opening'), null);
  t.after(() => player.close());
  return { host, frame, strokes, play: host.querySelector('.rank-ticks button') };
}

test('departing curves retain their resting stroke and personal glow after the label fades', async t => {
  const history = [['2026-12-01', 1], ['2026-12-02', 1]];
  const { play, frame, strokes } = await pausedReplay(t, false, [
    { id: 1, history }, { id: 2, me: true, history: [['2026-12-01', 2], ['2026-12-02', 2]] },
    { id: 3, history: [['2026-12-03', 1]] }
  ]);
  play.click();
  const tick = frame.mock.calls[0].arguments[0];
  tick(4550);
  const dimmed = strokes[0];
  const personal = strokes.slice(-2);
  tick(5200);
  assert.ok(dimmed > 0);
  assert.equal(dimmed, strokes[0]);
  assert.deepEqual(personal, strokes.slice(-2));
  assert.ok(personal.every(alpha => alpha > 0));
});

test('a replay fades people out and in at the same rank, while seeking shows only recorded rows', async t => {
  const { host, frame, play } = await pausedReplay(t, false, [
    { id: 1, history: [['2026-12-01', 2, 100, 1]] },
    { id: 2, history: [['2026-12-02', 2, 200, 2]] }
  ]);
  const [leaving, entering] = host.querySelectorAll('.rank-label');
  play.click();
  const tick = frame.mock.calls[0].arguments[0];
  tick(1300);
  assert.ok(Math.abs(Number(leaving.style.opacity) - .5) < .01);
  assert.equal(entering.hidden, true);
  tick(3900);
  assert.equal(leaving.hidden, true);
  assert.ok(Math.abs(Number(entering.style.opacity) - .5) < .01);
  play.click();
  assert.equal(leaving.style.opacity, '1');
  assert.equal(entering.hidden, true);
  const slider = host.querySelector('.rank-lines input');
  slider.value = '1';
  slider.oninput();
  assert.equal(leaving.hidden, true);
  assert.equal(entering.style.opacity, '1');
});

test('pausing a pending replay prevents autoplay but leaves Play available', async t => {
  const { host, frame, play } = await pausedReplay(t);
  assert.equal(frame.mock.callCount(), 0);
  const label = host.querySelector('.rank-label');
  assert.equal(label.children[1].className, 'leaderboard-who', 'no movement indicator after the rank');
  assert.equal(play.textContent, 'leaderboard.replayPlay');
  play.click();
  assert.equal(frame.mock.callCount(), 1);
  assert.equal(play.textContent, 'leaderboard.replayPause');
  assert.ok(play.classList.contains('is-playing'));
  play.click();
  assert.equal(play.textContent, 'leaderboard.replayPlay');
  assert.ok(!play.classList.contains('is-playing'));
  assert.equal(label.children[1].className, 'leaderboard-who');
});

test('the widget exposes one accessible timeline and either seek control pauses playback', async t => {
  const { host, play } = await pausedReplay(t, true);
  const bar = host.querySelector('.rank-ticks input');
  const plot = host.querySelector('.rank-lines input');
  assert.equal(plot.tabIndex, -1);
  assert.equal(plot.getAttribute('aria-hidden'), 'true');
  assert.equal(bar.getAttribute('aria-label'), 'leaderboard.replay');
  assert.equal(play.textContent, '');
  for (const input of [bar, plot]) {
    play.click();
    assert.equal(play.getAttribute('aria-label'), 'leaderboard.replayPause');
    assert.equal(bar.step, 'any');
    input.value = '1';
    input.oninput();
    assert.equal(bar.step, '1');
    assert.equal(play.getAttribute('aria-label'), 'leaderboard.replayPlay');
  }
});

test('rank trends replace the list in place and release playback on collapse or period change', async t => {
  const page = await openBoard(t, { trend: [3, 1] });
  const player = require('../../src/electron/renderer/leaderboardReplay');
  const close = t.mock.fn();
  const mount = t.mock.method(player, 'openReplay', (host, ids, sort, read, translate, makeRow, _tokens, _cost, { compact }) => {
    assert.equal(compact, true);
    const row = makeRow({ id: ids[0] });
    assert.ok(row.children[1].classList.contains('leaderboard-avatar'));
    assert.equal(host, page.panel.querySelector('.rank-host'));
    assert.deepEqual(ids, Array.from({ length: 50 }, (_, i) => i + 1));
    return { close, metric: sort, toggleMetric() { this.metric = 'cost'; } };
  });
  const toggle = () => page.panel.querySelector('.leaderboard-replay').fire('click');
  assert.equal(mount.mock.callCount(), 0);
  toggle();
  assert.equal(page.panel.querySelector('.leaderboard-list'), null);
  assert.equal(page.panel.querySelector('.leaderboard-replay').getAttribute('aria-expanded'), 'true');
  const order = page.panel.querySelector('.leaderboard-sort');
  order.fire('click');
  page.view.render();
  assert.equal(page.panel.querySelector('.leaderboard-sort'), order);
  assert.match(order.textContent, /sort.cost/);
  assert.equal(mount.mock.callCount(), 1);
  toggle();
  assert.equal(close.mock.callCount(), 1);
  assert.match(order.textContent, /sort.tokens/);
  assert.ok(page.rows().length);
  toggle();
  page.tabs.fire('click', { target: { closest: () => ({ dataset: { scope: 'day' } }) } });
  await page.settle();
  assert.equal(close.mock.callCount(), 2);
  assert.equal(page.panel.querySelector('.leaderboard-replay'), null);
  assert.ok(page.rows().length);
});
