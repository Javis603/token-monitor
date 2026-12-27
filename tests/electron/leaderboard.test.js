'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { deviceSource, markSent, planUpload } = require('../../src/electron/leaderboard/payload.mts');
const { resolveLeaderboardDevices } = require('../../src/electron/historySource');
const { createLeaderboardService } = require('../../src/electron/leaderboard/service.mts');
const { ORIGIN, createService, load } = require('../helpers/leaderboard');

const PARTS = { outputTokens: 10, cacheReadTokens: 50, unclassifiedTokens: 0 };
const historyDay = (date, tokens, model = 'gpt-6.1-sol') => ({
  date, tokens,
  perClient: { codex: { tokens, cost: 1, messages: 2, ...PARTS } },
  perModel: { [model]: { tokens, cost: 1, ...PARTS } }
});
const deviceHistory = (deviceId, ...daily) => ({ deviceId, displayName: `${deviceId} name`, historyAvailable: true, history: { daily } });

// The App's service talking to the real leaderboard code, with a scripted browser.
async function createApp(t, { devices, browser, prices = {}, key = '' } = {}) {
  // Noon on this computer, so 23 December is today in every time zone.
  const server = await createService(t, { now: new Date(2026, 11, 23, 12).toISOString() });
  const store = { key, state: null, devices, deviceId: 'laptop', requests: [], reads: [], lookups: [], finish: finishInBrowser };
  const timers = new Map();
  let nextTimer = 1;
  async function finishInBrowser(url, user = { id: 1, login: 'ann', name: 'Ann' }) {
    const path = url.slice(ORIGIN.length);
    const { cookie } = await server.signIn(path, user);
    store.confirm = (await server.call('GET', path, { headers: { cookie, 'accept-language': 'en' } })).text;
    const done = await server.call('POST', path, { headers: { cookie, origin: ORIGIN } });
    store.callback = done.headers.get('location');
    return get(store.callback);
  }
  const options = {
    url: ORIGIN,
    fetch: async (url, init) => {
      if (store.offline) throw new TypeError('fetch failed');
      if (init.body) store.requests.push({ path: url.slice(ORIGIN.length), body: JSON.parse(init.body) });
      if (init.method === 'GET') store.reads.push(url.slice(ORIGIN.length));
      const answer = await store.answer?.(url, { ...init, signal: undefined }) || await server.appFetch(url, { ...init, signal: undefined });
      if (store.lost && init.body) throw new TypeError('fetch failed');
      return answer;
    },
    openExternal: browser ? (url) => browser(url, store) : (url) => { store.page = finishInBrowser(url); },
    language: () => 'ja',
    credentials: {
      read: () => store.key,
      write: (key) => {
        if (store.failKey === 'before') throw new Error('locked');
        store.key = key;
        if (store.failKey === 'after') throw Object.assign(new Error('directory sync'), { atomicWriteCommitted: true });
      },
      remove: () => { if (store.locked) throw new Error('locked'); store.key = ''; }
    },
    readState: () => store.state,
    writeState: (state) => {
      if (store.failLaptopSave && state?.source === deviceSource('laptop')) throw new Error('disk full');
      store.keyAtFirstWrite ??= store.key;
      store.state = state && JSON.parse(JSON.stringify(state));
    },
    localDeviceId: () => store.deviceId,
    loadDevices: async () => { await store.reading?.(); return store.devices; },
    lookupPrice: async (model) => {
      store.lookups.push(model);
      if (!prices[model]) throw new Error('tokscale exited with code 1: Model not found');
      return prices[model];
    },
    random: () => 0,
    setTimer: (run, ms) => { timers.set(nextTimer, { run, ms }); return nextTimer++; },
    clearTimer: (id) => timers.delete(id)
  };
  let service = createLeaderboardService(options);
  t.after(() => service.stop());
  return {
    restart() {
      service.stop();
      service = createLeaderboardService(options);
      return service;
    },
    app: {
      ...service,
      // Unless the test supplies an earlier preview, the page shows the current devices.
      join: (choice) => service.join({
        offered: store.devices.filter(row => row.historyAvailable).map(({ deviceId }) => ({ source: deviceSource(deviceId), local: deviceId === store.deviceId })),
        ...choice
      })
    },
    server, store,
    waits: () => [...timers.values()].map(timer => timer.ms),
    // Runs the pending timer, as if its time had come, and waits for the upload.
    async runTimer() {
      const [[id, timer]] = timers;
      timers.delete(id);
      server.advance(timer.ms / 1000);
      await timer.run();
    },
    async board() {
      await server.rebuild();
      return (await server.call('GET', '/v1/board')).body.rows;
    }
  };
}

const get = (url) => new Promise((resolve, reject) => {
  http.get(url, (response) => {
    let text = '';
    response.on('data', (chunk) => { text += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, location: response.headers.location, text }));
  }).on('error', reject);
});

test('joining signs in through the browser and uploads exactly what the preview showed', async (t) => {
  const { app, store, runTimer, board } = await createApp(t, { devices: [
    deviceHistory('laptop', historyDay('2026-12-22', 1000), historyDay('2026-12-23', 200)),
    deviceHistory('desktop', historyDay('2026-12-23', 300))
  ] });
  const preview = await app.preview();
  assert.deepEqual(preview.map(row => [row.name, row.local, row.daily.length, row.tokens]), [['laptop name', true, 2, 1200], ['desktop name', false, 1, 300]]);
  assert.deepEqual(preview.map(row => row.cost), [2, 1]);
  const status = await app.join();
  assert.deepEqual([status.phase, status.login, (await store.page).location], ['joined', 'ann', `${ORIGIN}/joined?lang=ja`]);
  assert.match(store.confirm, /<html lang="ja">/, 'the browser page speaks the language of the App');
  assert.match(store.key, /^[a-f0-9]{64}$/);
  const exchange = store.requests.find(request => request.path === '/v1/token');
  assert.deepEqual(Object.keys(exchange.body).sort(), ['code', 'include', 'leaveOut', 'verifier']);
  assert.equal(JSON.stringify([store.state, status]).includes(store.key), false, 'the key stays in the credential store');
  await runTimer();
  assert.equal((await board())[0].tokens, preview.reduce((sum, row) => sum + row.tokens, 0));
  const { sources } = store.requests.find(request => request.path === '/v1/usage').body;
  for (const row of preview) {
    const sent = sources.find(source => source.id === row.source).days;
    assert.deepEqual(sent, [...row.daily].reverse(), 'every day is previewed, uploads send newest first');
  }
});

test('joining checks the devices shown in this window even after another window previews', async (t) => {
  const laptop = deviceHistory('laptop', historyDay('2026-12-23', 200));
  const desktop = deviceHistory('desktop', historyDay('2026-12-23', 300));
  const { app, store, waits, runTimer } = await createApp(t, { devices: [laptop] });
  const widget = await app.preview();
  store.devices.push(desktop);
  const dashboard = await app.preview();
  await assert.rejects(app.join({ offered: widget }), { code: 'devices_changed' });
  assert.equal(store.page, undefined, 'the browser stays closed');
  assert.deepEqual([app.status().phase, store.key, store.requests, waits()], ['out', '', [], []]);

  store.devices = [laptop, deviceHistory('replacement')];
  await assert.rejects(app.join({ offered: dashboard }), { code: 'devices_changed' }, 'same count, different devices');
  store.devices = [laptop];
  await assert.rejects(app.join({ offered: dashboard }), { code: 'devices_changed' }, 'one device disappeared');
  store.devices = [desktop, laptop];
  store.deviceId = 'desktop';
  await assert.rejects(app.join({ offered: dashboard }), { code: 'devices_changed' }, 'this computer changed its ID');
  store.deviceId = 'laptop';
  const result = await app.join({ offered: dashboard, excluded: [deviceSource('desktop')] });
  assert.equal(result.phase, 'joined', 'order does not matter');
  await runTimer();
  assert.deepEqual(store.requests.at(-1).body.sources.map(row => row.id), [deviceSource('laptop')]);
});

test('an exclusion survives joining while a previously previewed device is unavailable', async (t) => {
  const laptop = deviceHistory('laptop', historyDay('2026-12-23', 100));
  const desktop = deviceHistory('desktop', historyDay('2026-12-23', 200));
  const { app, store, server, board, runTimer } = await createApp(t, { devices: [laptop, desktop] });
  const offered = await app.preview();
  const excluded = [deviceSource('desktop')];
  store.devices = [laptop];
  await assert.rejects(app.join({ offered, excluded }), { code: 'devices_changed' });
  const current = await app.preview();
  for (const id of ['unseen', 'laptop']) {
    await assert.rejects(app.join({ offered: current, excluded: [deviceSource(id)] }), { code: 'devices_changed' });
  }
  assert.equal((await app.join({ offered: current, excluded })).phase, 'joined');
  assert.deepEqual(store.requests.find(req => req.path === '/v1/token').body.leaveOut, excluded);
  await runTimer();
  store.devices = [laptop, desktop, deviceHistory('new', historyDay('2026-12-23', 50))];
  server.advance(310);
  app.usageChanged();
  await runTimer();
  assert.deepEqual(store.requests.at(-1).body.sources.map(row => row.id), [deviceSource('new')]);
  assert.equal((await board())[0].tokens, 150);
});

test('cancelling the initial device read allows a retry before it finishes', async (t) => {
  const { app, store } = await createApp(t, { devices: [deviceHistory('laptop')] });
  const read = Promise.withResolvers();
  store.reading = () => read.promise;
  const first = app.join();
  app.cancelJoin();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.status().phase, 'out');
  const result = await first;
  assert.deepEqual([result.phase, result.error, store.page], ['out', '', undefined]);
  store.reading = null;
  assert.equal((await app.join()).phase, 'joined');
  read.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.status().phase, 'joined');
  assert.equal(store.requests.filter(req => req.path === '/v1/token').length, 1);
});

for (const reason of ['cancel', 'timeout']) {
  test(`${reason} interrupts the device read after the browser callback`, async (t) => {
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', ms => ms === 300_000 ? deadline.signal : timeout(ms));
    const checking = Promise.withResolvers();
    const read = Promise.withResolvers();
    const { app, store } = await createApp(t, {
      devices: [deviceHistory('laptop')],
      browser: (url, state) => {
        state.reading = () => { checking.resolve(); return read.promise; };
        state.page = state.finish(url);
      }
    });
    const joining = app.join();
    await checking.promise;
    if (reason === 'cancel') app.cancelJoin();
    else deadline.abort();
    try {
      const result = await Promise.race([joining, new Promise(resolve => setTimeout(resolve, 1000, null).unref())]);
      assert.ok(result, 'sign-in must finish while the read is still pending');
      assert.deepEqual([result.phase, result.error], ['out', reason === 'timeout' ? 'timeout' : '']);
      assert.equal((await store.page).location, `${ORIGIN}/login?lang=ja`);
    } finally {
      read.resolve();
      await joining;
    }
    assert.deepEqual([store.key, store.requests], ['', []]);
  });
}

test('a device arriving during GitHub sign-in stops the exchange before an upload key is issued', async (t) => {
  const { app, store, waits } = await createApp(t, {
    devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))],
    browser: (url, state) => {
      state.devices.push(deviceHistory('desktop', historyDay('2026-12-23', 300)));
      state.page = state.finish(url);
    }
  });
  await assert.rejects(app.join({ offered: await app.preview() }), { code: 'devices_changed' });
  assert.equal((await store.page).location, `${ORIGIN}/login?lang=ja`);
  assert.deepEqual([app.status().phase, store.key, store.requests, waits()], ['out', '', [], []]);
});

test('a ranking says when it was built, so the App can tell whether it holds the last upload', async (t) => {
  const { app, server } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 1000))] });
  await app.join();
  server.advance(60);
  await server.rebuild();
  const board = await app.board({ period: 'month', sort: 'tokens' });
  assert.ok(board.builtAt > app.status().lastUploadAt);
});

test('signed-out following includes the global headline and loads the selected account by id', async (t) => {
  const { app, server, store } = await createApp(t);
  const source = deviceSource('desktop');
  const key = await server.join(3, 'dev', source);
  const { day } = require('../helpers/leaderboard');
  await server.upload(key, [{ id: source, days: [day('2026-12-23', { codex: 100 }, { 'gpt-5': 100 })] }]);
  await server.rebuild();
  const board = await app.board({ period: 'month', sort: 'tokens', scope: 'following', following: [3] });
  assert.deepEqual([board.rows.length, board.people, board.tokens], [1, 1, 100]);
  assert.equal((await app.person(board.rows[0].id)).login, 'dev');
  assert.equal(store.reads.length, 2);
});

test('only a return refresh asks for an uncached ranking', async (t) => {
  const { app, store } = await createApp(t);
  const request = { period: 'month', sort: 'tokens' };
  await app.board(request);
  await app.board({ ...request, refresh: true });
  assert.deepEqual(store.reads.map(path => new URL(path, ORIGIN).searchParams.get('refresh')), [null, '1']);
});

test('a list older than the own place is read again from the same ranking', async (t) => {
  const { app, server, store, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 1000))] });
  await server.rebuild();
  const old = await (await server.appFetch(`${ORIGIN}/v1/board?period=month&sort=tokens&offset=0`, { method: 'GET' })).json();
  await app.join();
  await runTimer();
  server.advance(60);
  await server.rebuild();
  // The cache in front of the service still holds the list from before this person joined.
  store.answer = (url) => (url.endsWith('&offset=0') && !url.includes('refresh=1') ? Response.json(old) : null);
  store.reads = [];
  const board = await app.board({ period: 'month', sort: 'tokens' });
  assert.deepEqual([board.people, board.rows.map(row => row.login), board.near.map(row => row.login)], [1, ['ann'], ['ann']]);
  assert.equal(store.reads.length, 3);
  assert.ok(board.version > old.version);
  assert.match(store.reads.at(-1), /refresh=1/);
  store.answer = null;
  store.reads = [];
  await app.board({ period: 'month', sort: 'tokens' });
  assert.equal(store.reads.length, 2, 'nothing is read twice when both agree');
});

test('a day synced without token types says so, with the cost the App shows', async (t) => {
  const cost = { tokens: 1000, cost: 2.5 };
  const synced = { date: '2026-11-02', tokens: 1000, perClient: { codex: { ...cost, messages: 4 } }, perModel: { 'gpt-6.1-sol': cost } };
  const { app, server, runTimer } = await createApp(t, { devices: [deviceHistory('laptop'), deviceHistory('desktop', synced)] });
  const exact = (await app.preview())[1].daily[0];
  assert.deepEqual([exact.tools.codex, exact.models['gpt-6-1-sol']], [[1000, 0, 0, 0, 1000, 2_500_000, 4], [1000, 0, 0, 0, 1000, 2_500_000]]);
  synced.tokenComponentsAvailable = true;
  assert.deepEqual((await app.preview())[1].daily[0].tools.codex.slice(0, 5), [1000, 0, 0, 0, 0], 'a complete day has only input left');
  delete synced.tokenComponentsAvailable;
  await app.join();
  await runTimer();
  const { totals } = (await server.call('GET', '/v1/profiles/1')).body;
  assert.deepEqual([totals.input, totals.unclassified], [0, 1000]);
});

test('a synced device sends its all-time token types only when its days lack them', async (t) => {
  const row = { tokens: 1000, cost: 1 };
  const synced = { date: '2026-11-02', tokens: 1000, perClient: { codex: { ...row, messages: 4 } }, perModel: { 'gpt-6.1-sol': row } };
  const periods = { allTime: { totalTokens: 1000, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 30, unclassifiedTokens: 0 } };
  const devices = [{ ...deviceHistory('laptop', historyDay('2026-12-23', 100)), periods }, { ...deviceHistory('desktop', synced), periods }];
  const { app, store, server, runTimer } = await createApp(t, { devices });
  assert.deepEqual((await app.preview()).map(device => device.allTime), [undefined, [1000, 20, 900, 30, 0]]);
  await app.join();
  await runTimer();
  const sent = (/** @type {any[]} */ sources) => devices.map(({ deviceId }) => sources.find(({ id }) => id === deviceSource(deviceId))?.allTime);
  assert.deepEqual(sent(store.requests.find(request => request.path === '/v1/usage').body.sources), [undefined, [1000, 20, 900, 30, 0]]);
  const { totals } = (await server.call('GET', '/v1/profiles/1')).body;
  assert.deepEqual([totals.cacheRead, totals.unclassified], [50 + 900, 0]);
});

test('the browser is told to start again when the service refuses the code', async (t) => {
  const { app, store } = await createApp(t, { devices: [deviceHistory('laptop')] });
  store.answer = (url) => (url.endsWith('/v1/token') ? Response.json({ error: 'expired' }, { status: 400 }) : null);
  const status = await app.join();
  assert.deepEqual([status.phase, status.error, (await store.page).location], ['out', 'rejected', `${ORIGIN}/login?lang=ja`]);
});

test('the browser page and the App promise the same things in every language', async () => {
  const [{ TEXT }, { MESSAGES }] = [await load('pages.js'), require('../../src/electron/renderer/i18n.js')];
  assert.deepEqual(Object.keys(TEXT).sort(), Object.keys(MESSAGES).sort());
  for (const [language, text] of Object.entries(TEXT)) {
    const app = MESSAGES[language];
    assert.deepEqual([text.sent, text.kept], [app['leaderboard.sentShort'], app['leaderboard.keptShort']], language);
  }
});

test('nothing that names a device, a project or a private model is sent', async (t) => {
  const day = { ...historyDay('2026-12-23', 100, 'acme/internal-llm'), projects: { secret: 1 } };
  day.perModel['my-company/gpt-5.5'] = { tokens: 50, ...PARTS, outputTokens: 0 };
  day.perClient.codex.tokens = 100;
  day.perClient['my-company-cli'] = { tokens: 50, cost: 1, messages: 1, ...PARTS, outputTokens: 0 };
  const { app, store, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', day)] });
  await app.join();
  await runTimer();
  const { body } = store.requests.find(request => request.path === '/v1/usage');
  assert.doesNotMatch(JSON.stringify(body), /laptop|acme|internal|company|secret|project/);
  assert.deepEqual(Object.keys(body.sources[0].days[0].models), ['gpt-5-5', 'other']);
});

test('an internal model name goes out as the public model only when that explains the cost, else as other', async (t) => {
  const pricing = { inputCostPerToken: 0.02, outputCostPerToken: 0.1, cacheReadInputTokenCost: 0.002 };
  const prices = {
    'gemini-4-neon-control': { matchedKey: 'google/gemini-4-neon', pricing },
    'acme-review': { matchedKey: 'openai/gpt-5.3-codex', pricing: { ...pricing, inputCostPerToken: 0.2 } },
    'acme-llm': { matchedKey: 'acme-llm', pricing }
  };
  // 40% input, 10% output and 50% cache reads come to 0.019 a token.
  const row = (tokens, cost = tokens * 0.019) => ({ tokens, cost, outputTokens: tokens / 10, cacheReadTokens: tokens / 2, unclassifiedTokens: 0 });
  const perModel = { 'gemini-4-neon': row(100), 'gemini-4-neon-control': row(200), 'acme-review': row(300), 'acme-llm': row(400), 'acme-bot': row(500), 'acme-free': row(600, 0) };
  const day = { date: '2026-12-23', perClient: { codex: { ...row(2100), messages: 1 } }, perModel };
  // A synced day without token types cannot check a price, so it follows what the full day showed.
  const synced = { date: '2026-11-02', perClient: { codex: { tokens: 50, cost: 9, messages: 1 } }, perModel: { 'gemini-4-neon-control': { tokens: 50, cost: 9 } } };
  const { app, store, runTimer } = await createApp(t, { prices, devices: [deviceHistory('laptop', synced, day)] });
  const { daily, modelNames } = (await app.preview())[0];
  assert.doesNotMatch(JSON.stringify({ daily, modelNames }), /acme|neon-control/);
  assert.deepEqual(Object.entries(daily[1].models).map(([key, row]) => [modelNames[key], row[0]]), [['gemini-4-neon', 300], ['other', 1800]]);
  await app.join();
  await runTimer();
  const { days } = store.requests.find(request => request.path === '/v1/usage').body.sources[0];
  assert.deepEqual(days.find(({ date }) => date === day.date).models, daily[1].models);
  assert.deepEqual(Object.keys(days.find(({ date }) => date === synced.date).models), ['gemini-4-neon']);
  assert.deepEqual(store.lookups, ['gemini-4-neon-control', 'acme-review', 'acme-llm', 'acme-bot'], 'once per unknown name with a cost');
});

test('joining requires this computer in the preview even when a peer is ready', async (t) => {
  const peer = deviceHistory('desktop', historyDay('2026-12-23', 300));
  const { app, store, board, runTimer } = await createApp(t, { devices: [peer] });
  assert.deepEqual(await app.preview(), []);
  await assert.rejects(app.join(), { code: 'devices_changed' });
  assert.deepEqual([store.page, store.key, store.requests], [undefined, '', []]);

  store.devices.push(deviceHistory('laptop', historyDay('2026-12-23', 1000)));
  const offered = await app.preview();
  assert.deepEqual(offered.map(row => row.tokens), [300, 1000]);
  await app.join({ offered });
  await runTimer();
  assert.equal((await board())[0].tokens, 1300);
});

test('a returning member can exclude a peer while local history loads without enabling uploads', async (t) => {
  const peer = deviceHistory('desktop', historyDay('2026-12-23', 300));
  const local = deviceHistory('laptop', historyDay('2026-12-23', 200));
  const { app, store, board, waits, runTimer, restart } = await createApp(t, { devices: [local, peer] });
  await app.join();
  await runTimer();
  await app.signOut();
  store.devices = [peer];
  const offered = await app.preview();
  assert.deepEqual(offered.map(row => row.source), [deviceSource('desktop')]);
  store.devices = [local, peer];
  await assert.rejects(app.join({ offered }), { code: 'devices_changed' });
  store.devices = [peer];
  const result = await app.join({ offered, excluded: [offered[0].source] });
  assert.equal(result.phase, 'joined');
  assert.equal(result.paused, true);
  assert.equal((await board())[0].tokens, 200);
  const restored = restart();
  restored.start();
  store.devices = [local, peer];
  restored.usageChanged();
  restored.setPaused(false);
  assert.deepEqual(waits(), [], 'local data has not been previewed');
  const read = Promise.withResolvers();
  store.reading = () => read.promise;
  const older = restored.preview();
  store.reading = null;
  await restored.preview();
  store.devices = [peer];
  read.resolve();
  await older;
  store.devices = [local, peer];
  restored.setPaused(false);
  assert.equal(waits().length, 1, 'a late peer-only preview cannot undo a local preview');
});

test('a peer-only preview cannot recover a different membership', async (t) => {
  let user = 1;
  const peer = deviceHistory('desktop');
  const { app, store, server } = await createApp(t, { devices: [deviceHistory('laptop'), peer],
    browser: (url, state) => { state.page = state.finish(url, { id: user, login: 'user' + user }); } });
  await app.join();
  await app.signOut();
  store.devices = [peer];
  user = 2;
  const result = await app.join({ offered: await app.preview() });
  assert.equal(result.phase, 'signed_out');
  assert.equal(result.error, 'rejected');
  assert.equal(store.key, '');
  assert.equal(store.state.source, deviceSource('laptop'));
  assert.equal(server.db.sqlite.prepare('SELECT count(*) AS n FROM accounts WHERE id = 2').get().n, 0);
  assert.equal(server.db.sqlite.prepare('SELECT count(*) AS n FROM keys WHERE account_id = 2').get().n, 0);
});

test('a stale Hub copy at startup cannot shrink local history and trigger review on recovery', async (t) => {
  const laptop = tokens => deviceHistory('laptop', historyDay('2026-12-01', tokens));
  const full = laptop(9e9);
  full.history.summary = { activeDaysComplete: true };
  const desktop = deviceHistory('desktop', historyDay('2026-12-23', 100));
  const hub = [laptop(1e9), desktop];
  const load = localDevice => resolveLeaderboardDevices({
    mode: 'sync', hubMode: 'client', hubUrl: 'https://hub.example', localDevice,
    fetchImpl: async () => ({ ok: true, json: async () => hub })
  }, 'laptop');
  const { app, store, runTimer } = await createApp(t, { devices: await load(full) });
  const uploads = () => store.requests.filter(request => request.path === '/v1/usage');
  await app.join();
  await runTimer();
  assert.equal(uploads().length, 1);

  // The Hub answers before this computer finishes scanning. A peer has new usage.
  desktop.history.daily[0] = historyDay('2026-12-23', 300);
  store.devices = await load(null);
  app.usageChanged();
  await runTimer();
  store.devices = await load(full);
  app.usageChanged();
  await runTimer();
  assert.deepEqual((await app.refreshAccount()).reasons, []);
  assert.deepEqual(uploads().slice(1).map(({ body }) => body.sources.map(row => row.id)), [[deviceSource('desktop')]]);

  // A real downward correction after a successful scan still replaces the day.
  full.history.daily[0] = historyDay('2026-12-01', 8e9);
  app.usageChanged();
  await runTimer();
  assert.equal(uploads().at(-1).body.sources[0].days[0].tools.codex[0], 8e9);
});

test('only changed days are sent, at the pace the service asks for', async (t) => {
  const today = historyDay('2026-12-23', 200);
  const { app, store, waits, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-22', 1000), today)] });
  await app.join();
  await runTimer();
  const uploads = () => store.requests.filter(request => request.path === '/v1/usage');
  assert.equal(uploads().length, 1);
  assert.deepEqual(waits(), [], 'idle until usage changes');

  app.usageChanged();
  assert.deepEqual(waits(), [300_000]);
  await runTimer();
  assert.equal(uploads().length, 1, 'unchanged usage is not sent');

  store.devices = [deviceHistory('laptop', historyDay('2026-12-22', 1000), historyDay('2026-12-23', 500))];
  app.usageChanged();
  await runTimer();
  assert.deepEqual(uploads()[1].body.sources[0].days.map(day => day.date), ['2026-12-23']);
});

test('opening the board uploads early, but never within a minute of the last upload', async (t) => {
  const { app, server, store, waits, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  await runTimer();
  store.devices = [deviceHistory('laptop', historyDay('2026-12-23', 500))];
  await app.uploadSoon();
  assert.deepEqual(waits(), [61_000]);
  server.advance(61);
  await app.uploadSoon();
  assert.equal(store.requests.filter(request => request.path === '/v1/usage').length, 2);

  // The service is busy and asks everyone for longer pauses.
  server.db.sqlite.exec("INSERT INTO meta VALUES ('interval', '4800')");
  store.devices = [deviceHistory('laptop', historyDay('2026-12-23', 600))];
  server.advance(300);
  await app.uploadSoon();
  store.devices = [deviceHistory('laptop', historyDay('2026-12-23', 700))];
  server.advance(300);
  await app.uploadSoon();
  assert.equal(store.requests.filter(request => request.path === '/v1/usage').length, 3);
});

test('a long history goes out in several requests, newest first', async (t) => {
  const start = Date.parse('2026-12-23');
  const days = Array.from({ length: 1200 }, (_, index) => historyDay(new Date(start - index * 86_400_000).toISOString().slice(0, 10), 100));
  const { app, store, waits, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', ...days.reverse())] });
  await app.join();
  await runTimer();
  assert.deepEqual(waits(), [61_000]);
  while (waits().length) await runTimer();
  const uploads = store.requests.filter(request => request.path === '/v1/usage').map(request => request.body.sources[0].days);
  assert.equal(uploads.flat().length, 1200);
  assert.ok(uploads.length > 1 && uploads.every(list => list.length <= 1000));
  assert.equal(uploads[0][0].date, '2026-12-23');
  assert.equal((await board()).length, 1);
});

test('a long history of heavy use in several requests is not held as a rewritten past', async (t) => {
  const start = Date.parse('2026-12-23');
  const days = Array.from({ length: 510 }, (_, index) => historyDay(new Date(start - index * 86_400_000).toISOString().slice(0, 10), 2e9)).reverse();
  const { app, store, waits, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', ...days), deviceHistory('desktop', ...days)] });
  await app.join();
  while (waits().length) await runTimer();
  assert.ok(store.requests.filter(request => request.path === '/v1/usage').length > 1);
  const { status, reasons } = await app.refreshAccount();
  assert.deepEqual(reasons.filter(reason => !reason.startsWith('total:')), [], status);
});

test('a very detailed history is split before the service finds it too long', () => {
  const perModel = Object.fromEntries(Array.from({ length: 200 }, (_, model) => [`model-with-a-long-name-${model}`, { tokens: 1_000_000, cost: 1.234567, outputTokens: 123_456, cacheReadTokens: 654_321, unclassifiedTokens: 0 }]));
  const history = (days) => Array.from({ length: days }, (_, index) => ({
    ...historyDay(new Date(Date.UTC(2026, 11, 23 - index)).toISOString().slice(0, 10), 2e8), perModel
  }));
  const laptop = [{ source: deviceSource('laptop'), days: history(300) }];
  // One month of many devices is too long by itself.
  const many = Array.from({ length: 15 }, (_, index) => ({ source: deviceSource(`device-${index}`), days: history(23) }));
  for (const [devices, days] of [[laptop, 300], [many, 345]]) {
    const parts = [];
    for (let sent = {}, plan = null; !plan || plan.remaining; sent = markSent(sent, plan.batch)) {
      plan = planUpload({ devices, sent, publicModel: String });
      parts.push(plan);
    }
    assert.ok(parts.length > 1 && parts.every(({ sources }) => JSON.stringify(sources).length < 4 * 1024 * 1024));
    assert.equal(parts.reduce((sum, { batch }) => sum + batch.length, 0), days);
  }
});

test('leaving a device out removes its days and keeps the rest', async (t) => {
  const { app, store, runTimer, board } = await createApp(t, { devices: [
    deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))
  ] });
  await app.join();
  await runTimer();
  assert.equal((await board())[0].tokens, 500);
  store.devices = store.devices.slice(0, 1);
  await app.setDeviceIncluded(deviceSource('desktop'), false);
  await runTimer();
  assert.equal((await board())[0].tokens, 200);
});

test('a new Device ID moves the days along, and another computer can still leave this one out', async (t) => {
  const laptop = (id, tokens) => deviceHistory(id, historyDay('2026-12-22', 1000), historyDay('2026-12-23', tokens));
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [laptop('laptop', 200)] });
  await app.join();
  await runTimer();
  const desktop = await server.join(1, 'ann', deviceSource('desktop'));

  store.requests = [];
  store.deviceId = 'studio';
  store.devices = [laptop('laptop', 210), laptop('studio', 250)];
  assert.deepEqual((await app.preview()).map(row => [row.source, row.local]), [[deviceSource('laptop'), false], [deviceSource('studio'), true]]);
  app.usageChanged();
  while (store.requests.length < 2) await runTimer();
  assert.deepEqual(store.requests.map(({ path, body }) => [path, body.source || body.sources.map(({ id, days }) => [id, days.map(day => day.date)])]), [
    ['/v1/me', deviceSource('studio')], ['/v1/usage', [[deviceSource('studio'), ['2026-12-23']]]]
  ], 'only what changed is sent, and nothing for the old name');
  assert.equal((await board())[0].tokens, 1250);

  app.setPaused(true);
  store.deviceId = 'office';
  await app.refreshAccount();
  await server.call('PATCH', '/v1/me', { key: desktop, body: { leaveOut: [deviceSource('office')] } });
  assert.equal((await board()).length, 0);
  assert.equal((await app.refreshAccount()).phase, 'signed_out');
});

test('a choice made while a new Device ID is sent stays', async (t) => {
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [
    deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))
  ] });
  await app.join({ excluded: [deviceSource('desktop')] });
  await runTimer();
  store.deviceId = 'studio';
  store.devices[0].deviceId = 'studio';
  store.answer = async (url, init) => {
    store.answer = null;
    const answer = await server.appFetch(url, init);
    await app.setDeviceIncluded(deviceSource('desktop'), true);
    return answer;
  };
  app.usageChanged();
  await runTimer();
  await runTimer();
  assert.equal((await board())[0].tokens, 500);
});

test('a choice made while an upload is prepared or sent counts for it', async (t) => {
  const laptop = (tokens) => deviceHistory('laptop', historyDay('2026-12-23', tokens));
  const desktop = deviceHistory('desktop', historyDay('2026-12-23', 300));
  const { app, server, store, waits, runTimer, board } = await createApp(t, { devices: [laptop(200), desktop] });
  await app.join();
  store.reading = async () => { store.reading = null; app.setPaused(true); };
  await runTimer();
  assert.equal((await board()).length, 0, 'paused');
  assert.deepEqual(waits(), []);

  store.reading = async () => { store.reading = null; await app.setDeviceIncluded(deviceSource('desktop'), false); };
  app.setPaused(false);
  await runTimer();
  await runTimer();
  assert.equal((await board())[0].tokens, 200, 'left out while the history was read');

  app.setPace(86_400);
  await app.setDeviceIncluded(deviceSource('desktop'), true);
  store.answer = async () => { store.answer = null; await app.setDeviceIncluded(deviceSource('desktop'), false); };
  await runTimer();
  assert.equal((await board())[0].tokens, 200, 'left out while it was sent');

  await app.setDeviceIncluded(deviceSource('desktop'), true);
  assert.deepEqual(waits(), [300_000], 'included again, which does not wait a day');
  await runTimer();
  assert.equal((await board())[0].tokens, 500);
  await app.setDeviceIncluded(deviceSource('desktop'), false);
  await app.setDeviceIncluded(deviceSource('desktop'), true);
  assert.equal((await board())[0].tokens, 200);
  await runTimer();
  assert.equal((await board())[0].tokens, 500, 'sent from the start, although nothing changed');

  desktop.history.daily[0] = historyDay('2026-12-23', 350);
  app.usageChanged();
  store.answer = async (url, init) => {
    if (!url.endsWith('/v1/usage')) return null;
    store.answer = null;
    const answer = await server.appFetch(url, init);
    for (const included of [false, true]) await app.setDeviceIncluded(deviceSource('desktop'), included);
    return answer;
  };
  await runTimer();
  await runTimer();
  assert.equal((await board())[0].tokens, 550, 'removed right after it was sent');
});

test('a device left out on one computer stays out on the others', async (t) => {
  const [laptop, desktop] = [deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))];
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [laptop, desktop] });
  const tablet = await server.join(1, 'ann', deviceSource('tablet'));
  const choose = (choice) => server.call('PATCH', '/v1/me', { key: tablet, body: choice });
  const included = async () => (await app.preview()).map(row => row.included);
  const total = async () => { server.advance(300); app.usageChanged(); await runTimer(); return (await board())[0].tokens; };
  await app.join();
  assert.equal(await total(), 500);

  await choose({ leaveOut: [deviceSource('desktop')] });
  desktop.history.daily.push(historyDay('2026-12-22', 50));
  assert.equal(await total(), 200, 'this App has not heard of it yet');
  assert.deepEqual(await included(), [true, false], 'the answer to its upload said so');
  desktop.history.daily.push(historyDay('2026-12-21', 50));
  laptop.history.daily.push(historyDay('2026-12-22', 10));
  assert.equal(await total(), 210);
  assert.deepEqual(store.requests.at(-1).body.sources.map(({ id }) => id), [deviceSource('laptop')]);

  await choose({ include: [deviceSource('desktop')] });
  await app.refreshAccount();
  assert.equal(await total(), 610);

  await choose({ leaveOut: [deviceSource('desktop')] });
  await server.upload(await server.join(1, 'ann', deviceSource('desktop')), store.requests.at(-1).body.sources.filter(({ id }) => id === deviceSource('desktop')));
  assert.equal((await board())[0].tokens, 610, 'signing in on the device itself includes it again');
});

test('the answer to an upload does not undo a choice made while it was on its way', async (t) => {
  const { app, server, store, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))] });
  await app.join();
  store.answer = async (url, init) => {
    const answer = await server.appFetch(url, init);
    if (!url.endsWith('/v1/usage')) return answer;
    store.answer = null;
    await app.setDeviceIncluded(deviceSource('desktop'), false);
    return answer;
  };
  await runTimer();
  assert.deepEqual(store.state.excluded, [deviceSource('desktop')]);
});

test('a device exclusion on rejoining takes effect only after the App gets its key', async (t) => {
  const days = [historyDay('2026-12-22', 1000), historyDay('2026-12-23', 200)];
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', days[1]), deviceHistory('desktop', days[0])] });
  await app.join();
  await runTimer();
  server.db.sqlite.exec('DELETE FROM keys');
  await app.refreshAccount();
  store.lost = true;
  assert.equal((await app.join({ excluded: [deviceSource('desktop')] })).phase, 'signed_out');
  assert.equal((await board())[0].tokens, 1200);
  store.lost = false;
  server.advance(300);
  await app.join({ excluded: [deviceSource('desktop')] });
  await runTimer();
  assert.equal((await board())[0].tokens, 200);
});

test('a device left out while joining is not sent when the account cannot be read at first', async (t) => {
  const { app, store, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))] });
  store.answer = (url) => (url.endsWith('/v1/me') ? Response.json({}, { status: 503 }) : null);
  await app.join({ excluded: [deviceSource('desktop')] });
  await runTimer();
  assert.deepEqual(store.requests.at(-1).body.sources.map(({ id }) => id), [deviceSource('laptop')]);
  assert.equal((await board())[0].tokens, 200);
});

test('a choice about a device does not reach the account joined meanwhile', async (t) => {
  const { app, server, store } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))] });
  await app.join();
  store.answer = async (url, init) => {
    store.answer = null;
    const answer = await server.appFetch(url, init);
    await app.leave();
    await app.join();
    return answer;
  };
  await app.setDeviceIncluded(deviceSource('desktop'), false);
  assert.deepEqual(store.state.excluded, []);
});

test('a device left out after an upload whose answer got lost is still removed', async (t) => {
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [
    deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))
  ] });
  await app.join();
  store.lost = true;
  await runTimer();
  assert.equal(app.status().error, 'unavailable');
  assert.equal((await board())[0].tokens, 500);
  store.lost = false;
  await app.setDeviceIncluded(deviceSource('desktop'), false);
  server.advance(60);
  await runTimer();
  assert.equal((await board())[0].tokens, 200);
});

test('a day or device that goes missing locally is not withdrawn', () => {
  const first = planUpload({ devices: [{ source: 'a', days: [historyDay('2026-12-22', 100)] }], sent: {}, publicModel: String });
  assert.equal(first.batch.length, 1);
  const sent = { a: { '2026-12-22': first.batch[0].hash }, gone: { '2026-12-22': 'x' } };
  assert.equal(planUpload({ devices: [{ source: 'a', days: [] }], sent, publicModel: String }).batch.length, 0);
});

test('a device left out stays out when it was missing while signing in again', async (t) => {
  const [laptop, desktop] = [deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))];
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [laptop, desktop] });
  await app.join({ excluded: [deviceSource('desktop')] });
  await runTimer();
  server.advance(300);
  server.db.sqlite.exec('DELETE FROM keys');
  await app.refreshAccount();
  store.devices = [laptop];
  await app.preview();
  await app.join({ excluded: [] });
  store.devices = [laptop, desktop];
  await runTimer();
  assert.equal((await board())[0].tokens, 200);

  server.advance(300);
  server.db.sqlite.exec('DELETE FROM keys');
  await app.refreshAccount();
  await app.preview();
  await app.join({ excluded: [] });
  await runTimer();
  assert.equal((await board())[0].tokens, 500, 'chosen again');
});

test('signing in with a lost state file never pairs the old key with the new choices', async (t) => {
  const { app, store } = await createApp(t, { key: 'a'.repeat(64), devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  assert.equal(store.keyAtFirstWrite, '');
});

test('leaving out a device that signed in itself removes its usage and signs it out', async (t) => {
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [
    deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))
  ] });
  const desktop = await server.join(1, 'ann', deviceSource('desktop'));
  const own = (tokens) => planUpload({ sent: {}, publicModel: () => 'gpt-6-1-sol',
    devices: [{ source: deviceSource('desktop'), days: [historyDay('2026-12-21', 40), historyDay('2026-12-23', tokens)] }] }).sources;
  await server.upload(desktop, own(300));
  await app.join();
  await runTimer();
  assert.equal((await board())[0].tokens, 540);
  await app.setDeviceIncluded(deviceSource('desktop'), false);
  assert.equal((await board())[0].tokens, 200);
  assert.equal((await server.upload(desktop, own(350))).status, 401);
  store.offline = true;
  await assert.rejects(app.setDeviceIncluded(deviceSource('desktop'), false), 'not shown as left out when the service did not hear of it');
});

test('joining without a device that signed in itself does the same', async (t) => {
  const [laptop, desktop, tablet] = [200, 300, 400].map((tokens, index) => deviceHistory(['laptop', 'desktop', 'tablet'][index], historyDay('2026-12-23', tokens)));
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [laptop, desktop, tablet] });
  const keys = {};
  for (const { deviceId, history } of [desktop, tablet]) {
    const source = deviceSource(deviceId);
    keys[deviceId] = await server.join(1, 'ann', source);
    await server.upload(keys[deviceId], planUpload({ devices: [{ source, days: history.daily }], sent: {}, publicModel: () => 'gpt-6-1-sol' }).sources);
  }
  assert.equal((await board())[0].tokens, 700);

  await app.preview();
  await app.join({ excluded: [deviceSource('desktop')] });
  assert.equal((await board())[0].tokens, 400, 'gone at once');
  await runTimer();
  assert.equal((await board())[0].tokens, 600);
  const status = async (key) => (await server.call('GET', '/v1/me', { key })).status;
  assert.deepEqual([await status(keys.desktop), await status(keys.tablet), await status(store.key)], [401, 200, 200]);
});

test('failures back off without losing usage, and a revoked key asks for a new sign-in', async (t) => {
  const { app, server, store, waits, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  store.offline = true;
  await runTimer();
  assert.deepEqual(waits(), [30_000]);
  await runTimer();
  assert.deepEqual(waits(), [60_000]);
  assert.equal(app.status().error, 'unavailable');
  store.offline = false;
  await runTimer();
  assert.equal(app.status().error, '');
  assert.equal((await board())[0].tokens, 200);

  server.db.sqlite.exec('DELETE FROM keys');
  store.devices = [deviceHistory('laptop', historyDay('2026-12-23', 400))];
  app.usageChanged();
  await runTimer();
  assert.deepEqual([app.status().phase, store.key, waits()], ['signed_out', '', []]);
  assert.equal((await app.join()).phase, 'joined');
});

test('reading the account again clears its own error, and an answer from before signing in again is dropped', async (t) => {
  const { app, server, store, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  await runTimer();
  store.offline = true;
  assert.equal((await app.refreshAccount()).error, 'unavailable');
  store.offline = false;
  assert.equal((await app.refreshAccount()).error, '');

  server.db.sqlite.exec('DELETE FROM keys');
  let answerLate;
  store.answer = () => { store.answer = null; return new Promise(resolve => { answerLate = () => resolve(new Response('{}', { status: 401 })); }); };
  const late = app.refreshAccount();
  await app.refreshAccount();
  await app.join();
  answerLate();
  await late;
  assert.deepEqual([app.status().phase, Boolean(store.key)], ['joined', true]);
});

test('signing out keeps the days and the choices, and a failed request keeps the App signed in', async (t) => {
  const { app, server, store, runTimer, waits, board } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-22', 1000), historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))] });
  await app.join({ excluded: [deviceSource('desktop')] });
  await runTimer();
  store.offline = true;
  await assert.rejects(app.signOut());
  assert.equal(app.status().phase, 'joined');
  store.offline = false;
  const status = await app.signOut();
  assert.deepEqual([status.phase, status.excluded, store.key, waits()], ['signed_out', [deviceSource('desktop')], '', []]);
  assert.equal(server.db.sqlite.prepare('SELECT count(*) AS n FROM keys').get().n, 0);
  assert.equal((await board())[0].tokens, 1200);

  server.advance(300);
  store.devices[0].history.daily[1] = historyDay('2026-12-23', 250);
  assert.equal((await app.join({ excluded: [deviceSource('desktop')] })).phase, 'joined');
  await runTimer();
  assert.equal((await board())[0].tokens, 1250);
});

test('signing out works when the key had already stopped working', async (t) => {
  const { app, server, store } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  server.db.sqlite.exec('DELETE FROM keys');
  assert.deepEqual([(await app.signOut()).phase, store.key], ['signed_out', '']);
});

test('signing out ends here too when the dead key cannot be removed', async (t) => {
  const { app, server, store } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  t.mock.method(console, 'error', () => {});
  store.locked = true;
  assert.equal((await app.signOut()).phase, 'signed_out');
  assert.equal(server.db.sqlite.prepare('SELECT count(*) AS n FROM keys').get().n, 0);
});

test('a synced device sends for itself while it is signed in, and through this App once it signs out', async (t) => {
  const [laptop, desktop] = [deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-22', 40), historyDay('2026-12-23', 300))];
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [laptop, desktop] });
  const uploads = () => store.requests.filter(request => request.path === '/v1/usage');
  const sent = () => uploads().at(-1).body.sources.map(({ id, days }) => [id, days.map(day => day.date)]);
  const changed = async (device, ...daily) => { device.history.daily.splice(-daily.length, daily.length, ...daily); server.advance(300); app.usageChanged(); await runTimer(); };
  await app.join();
  await runTimer();
  const own = await server.join(1, 'ann', deviceSource('desktop'));
  await changed(desktop, historyDay('2026-12-23', 350));
  assert.equal((await board())[0].tokens, 540, 'the App has not heard of it yet');
  await changed(desktop, historyDay('2026-12-23', 400));
  await changed(laptop, historyDay('2026-12-23', 210));
  assert.deepEqual([uploads().length, sent()], [3, [[deviceSource('laptop'), ['2026-12-23']]]], 'nothing is sent for it');

  await server.call('DELETE', '/v1/token', { key: own });
  await changed(desktop, historyDay('2026-12-23', 400));
  await runTimer();
  assert.deepEqual(sent(), [[deviceSource('desktop'), ['2026-12-23', '2026-12-22']]], 'from the start, as the service may hold other days by now');
  assert.equal((await board())[0].tokens, 650);
});

test('a relay keeps a signed-in device’s history when it resumes uploading for it', async (t) => {
  const desktop = deviceHistory('desktop', historyDay('2026-12-22', 40), historyDay('2026-12-23', 300));
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200)), desktop] });
  await app.join();
  await runTimer();
  const { sources } = store.requests.at(-1).body;
  server.db.sqlite.exec('DELETE FROM keys');
  await app.refreshAccount();
  const own = await server.join(1, 'ann', deviceSource('desktop'));
  await server.upload(own, sources.filter(({ id }) => id === deviceSource('desktop')));
  server.advance(300);
  await app.join();
  await runTimer();
  await server.call('DELETE', '/v1/token', { key: own });
  for (const tokens of [310, 320]) {
    desktop.history.daily[1] = historyDay('2026-12-23', tokens);
    server.advance(300);
    app.usageChanged();
    await runTimer();
  }
  await runTimer().catch(() => {});
  assert.equal((await board())[0].tokens, 200 + 40 + 320);
});

test('an answer to an upload says nothing about a device that signed in meanwhile', async (t) => {
  const { app, server, store, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))] });
  const source = deviceSource('desktop');
  await app.join();
  store.answer = async (url, init) => {
    if (!url.endsWith('/v1/usage')) return null;
    store.answer = null;
    const answer = await server.appFetch(url, init);
    await server.join(1, 'ann', source);
    await app.refreshAccount();
    return answer;
  };
  await runTimer();
  assert.ok(!/^[a-f0-9]{8}/.test(store.state.sent[source]?.['2026-12-23'] || ''), 'its day does not count as sent');
  await runTimer();
  assert.equal(store.state.sent[source], undefined);
});

test('leaving deletes the account, and a failed request keeps the App signed in', async (t) => {
  const { app, store, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  await runTimer();
  store.offline = true;
  await assert.rejects(app.leave());
  assert.equal(app.status().phase, 'joined');
  store.offline = false;
  assert.equal((await app.leave()).phase, 'out');
  assert.deepEqual([store.key, store.state, await board()], ['', null, []]);
});

test('a late answer about an earlier membership leaves the one joined meanwhile alone', async (t) => {
  const { app, server, store } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 200))] });
  await app.join();
  const meanwhile = (act) => {
    store.answer = async (url, init) => {
      store.answer = null;
      const answer = await server.appFetch(url, init);
      await act();
      return answer;
    };
  };
  const rejoin = async () => {
    assert.equal((await app.refreshAccount()).phase, 'signed_out');
    await app.join();
  };
  const joined = async (status) => {
    assert.deepEqual([status.phase, status.error, status.login], ['joined', '', 'ann']);
    assert.ok(store.key && store.state);
    assert.equal((await app.refreshAccount()).phase, 'joined', 'the service knows the key');
  };
  // Deleted, but the answer comes after the person signed in again.
  meanwhile(rejoin);
  await joined(await app.leave());
  // The same for a key that had stopped working.
  const { cookie } = await server.signIn('/account', { id: 1, login: 'ann', name: 'Ann' });
  await server.call('POST', '/account/sign-out', { headers: { cookie, origin: ORIGIN } });
  meanwhile(rejoin);
  await joined(await app.leave());
  meanwhile(async () => { await app.leave(); await app.join(); });
  assert.equal((await app.setShowLive(true)).showLive, false);
});

test('leaving with a key that stopped working does not claim the data is gone', async (t) => {
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 100))] });
  await app.join();
  await runTimer();
  const { cookie } = await server.signIn('/account', { id: 1, login: 'ann', name: 'Ann' });
  await server.call('POST', '/account/sign-out', { headers: { cookie, origin: ORIGIN } });
  const status = await app.leave();
  assert.deepEqual([status.phase, status.error, store.key], ['signed_out', 'signed_out', '']);
  assert.equal((await board()).length, 1);
});

test('a device whose clock is ahead does not stop the other days', async (t) => {
  const { app, runTimer, board } = await createApp(t, { devices: [
    deviceHistory('laptop', historyDay('2026-12-23', 100)), deviceHistory('desktop', historyDay('2026-12-23', 20), historyDay('2031-01-01', 3))
  ] });
  await app.join();
  await runTimer();
  assert.deepEqual([app.status().error, (await board())[0].tokens], ['', 120]);
});

test('sign-in ignores callbacks with another state and can be cancelled', async (t) => {
  const answers = [];
  const { app, store } = await createApp(t, { devices: [deviceHistory('laptop')], browser: async (url, state) => {
    const { searchParams } = new URL(url);
    state.port = searchParams.get('port');
    for (const path of ['//', '/callback?code=stolen&state=guess']) answers.push((await get(`http://127.0.0.1:${state.port}${path}`)).status);
    app.cancelJoin();
  } });
  const status = await app.join();
  assert.deepEqual([answers, status.phase, status.error, store.key], [[404, 404], 'out', '', '']);
  await assert.rejects(get(`http://127.0.0.1:${store.port}/callback`), 'the port is closed again');
});

test('a chosen pace holds uploads back, but not a device included again or missed usage', async (t) => {
  const laptop = (tokens) => deviceHistory('laptop', historyDay('2026-12-23', tokens));
  const desktop = deviceHistory('desktop', historyDay('2026-12-23', 100));
  const { app, server, store, waits, runTimer } = await createApp(t, { devices: [laptop(200), desktop] });
  await app.join();
  await runTimer();
  const uploads = () => store.requests.filter(request => request.path === '/v1/usage').length;
  assert.equal(app.setPace(5).every, 0, 'only the offered paces');
  assert.equal(app.setPace(21_600).every, 21_600);
  assert.deepEqual(waits(), [], 'no new usage, no upload');

  store.devices = [laptop(500), desktop];
  app.usageChanged();
  server.advance(3600);
  await app.uploadSoon();
  app.usageChanged();
  assert.deepEqual(waits(), [18_000_000], 'opening the board does not skip the pace');
  assert.equal(uploads(), 1);

  await app.setDeviceIncluded(deviceSource('desktop'), false);
  assert.deepEqual(waits(), [0]);
  await runTimer();
  assert.equal(uploads(), 2);

  // The computer slept past the time: the next change goes out at once.
  store.devices = [laptop(900), desktop];
  app.usageChanged();
  assert.deepEqual(waits(), [21_600_000]);
  server.advance(30_000);
  app.usageChanged();
  assert.deepEqual(waits(), [0]);
});

test('pausing stops uploads and resuming sends what changed meanwhile', async (t) => {
  const { app, store, waits, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 1000))] });
  await app.join();
  await runTimer();
  app.setPaused(true);
  store.devices = [deviceHistory('laptop', historyDay('2026-12-23', 3000))];
  app.usageChanged();
  assert.deepEqual(waits(), []);
  assert.equal(app.status().paused, true);
  const before = store.requests.length;
  app.setPaused(false);
  await runTimer();
  assert.equal(store.requests.length, before + 1);
});

test('signing in again sends everything again and withdraws what is no longer shared', async (t) => {
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [
    deviceHistory('laptop', historyDay('2026-11-02', 40), historyDay('2026-12-23', 200)), deviceHistory('desktop', historyDay('2026-12-23', 300))
  ] });
  const signedOut = async (sql) => { server.advance(300); server.db.sqlite.exec(sql); await app.refreshAccount(); };
  const total = async () => { await board(); return (await server.call('GET', '/v1/board?period=all')).body.rows[0]?.tokens; };
  await app.join();
  await runTimer();
  assert.equal(await total(), 540);

  await signedOut('DELETE FROM keys');
  await app.join({ excluded: [deviceSource('desktop')] });
  await runTimer();
  assert.equal(await total(), 240, 'the device left out');

  await signedOut('DELETE FROM usage; DELETE FROM accounts; DELETE FROM keys');
  await app.preview();
  await app.join();
  await runTimer();
  assert.equal(await total(), 540, 'an account that starts from nothing');
  assert.equal(store.requests.filter(request => request.path === '/v1/usage').length, 3);
});

test('joining with another GitHub account shares the full history shown for the device', async (t) => {
  const { app, server, store, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 100))],
    browser: (url, state) => { state.page = state.signIn(url); } });
  store.signIn = (url) => store.finish(url, { id: 1, login: 'ann', name: '' });
  await app.join();
  await runTimer();
  server.advance(10 * 86_400);
  store.devices = [deviceHistory('laptop', historyDay('2026-12-23', 100), historyDay('2027-01-02', 5))];
  server.db.sqlite.exec('DELETE FROM keys');
  await app.refreshAccount();
  store.signIn = (url) => store.finish(url, { id: 2, login: 'bob', name: '' });
  const [preview] = await app.preview();
  assert.equal(preview.tokens, 105);
  await app.join();
  await runTimer();
  assert.equal(app.status().login, 'bob');
  assert.deepEqual(store.requests.at(-1).body.sources[0].days, [...preview.daily].reverse());
});

test('signing in again includes older days that became available since the first upload', async (t) => {
  const { app, server, store, runTimer } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 1000))] });
  await app.join();
  server.db.sqlite.exec('DELETE FROM keys');
  await runTimer();
  assert.equal(app.status().phase, 'signed_out');
  server.advance(3 * 86_400);
  store.devices = [deviceHistory('laptop', historyDay('2026-12-22', 50), historyDay('2026-12-23', 1000), historyDay('2026-12-25', 30))];
  assert.equal((await app.preview())[0].tokens, 1080, 'the page shows the days that will be sent');
  await app.join();
  assert.equal(app.status().phase, 'joined');
  await runTimer();
  assert.deepEqual(store.requests.at(-1).body.sources[0].days.map(day => day.date).sort(), ['2026-12-22', '2026-12-23', '2026-12-25']);
});

test('rejoining can remove the former Device ID after iCloud finishes the handoff', async (t) => {
  const old = deviceHistory('laptop', historyDay('2026-12-23', 1000));
  const { app, store, server, runTimer, board } = await createApp(t, { devices: [old] });
  await app.join();
  await runTimer();
  await app.signOut();
  server.advance(900);
  store.deviceId = 'studio';
  const local = deviceHistory('studio', historyDay('2026-12-23', 1200));
  local.history.summary = { activeDaysComplete: true };
  store.devices = await resolveLeaderboardDevices({
    hubMode: 'icloud', icloudSync: { getDevices: () => [local] }, localDevice: local
  }, 'studio');
  const [preview] = await app.preview();
  assert.equal(preview.tokens, 1200);
  const removePrevious = deviceSource('laptop');
  store.lost = true;
  await app.join({ removePrevious });
  assert.equal((await board())[0].tokens, 1000, 'a lost token response cannot remove anything');
  store.lost = false;
  await app.join({ removePrevious });
  await runTimer();
  assert.equal((await board())[0].tokens, 1200, 'the former 1000 must not count again');
  assert.equal(preview.previousSource, removePrevious);
  assert.deepEqual(app.status().excluded, [removePrevious]);
  assert.equal((await app.preview())[0].previousSource, undefined);
});

for (const outcome of ['sign-out', 'revocation', 'refresh', 'keep']) {
  test(`former Device ID removal after the first account request fails: ${outcome}`, async (t) => {
    const old = deviceHistory('laptop', historyDay('2026-12-23', 1000));
    const { app, store, server, restart, runTimer, board } = await createApp(t, { devices: [old] });
    await app.join();
    await runTimer();
    await app.signOut();
    server.advance(900);
    store.deviceId = 'studio';
    store.devices = [deviceHistory('studio', historyDay('2026-12-23', 1200))];
    const removePrevious = deviceSource('laptop');
    store.answer = url => url.endsWith('/v1/me') ? new Response(null, { status: 503 }) : null;
    assert.equal((await app.join({ offered: await app.preview(), removePrevious })).phase, 'joined');
    assert.equal((await board())[0].tokens, 1000, 'the new key has not been used');
    store.answer = null;

    const resumed = restart();
    if (outcome === 'revocation') {
      server.db.sqlite.exec('DELETE FROM keys');
      assert.equal((await resumed.refreshAccount()).phase, 'signed_out');
    } else {
      if (outcome === 'refresh') await resumed.refreshAccount();
      await resumed.signOut();
    }
    server.advance(900);
    const restored = restart();
    const offered = await restored.preview();
    assert.equal(offered[0].previousSource, outcome === 'refresh' ? undefined : removePrevious);
    const retry = outcome === 'sign-out' || outcome === 'revocation';
    assert.equal((await restored.join({ offered, ...(retry ? { removePrevious } : {}) })).phase, 'joined');
    await runTimer();
    assert.equal((await board())[0].tokens, outcome === 'keep' ? 2200 : 1200);
    await restored.signOut();
    assert.equal((await restart().preview())[0].previousSource, undefined);
  });
}

test('a failed key save preserves the former Device ID across restart until removal succeeds', async (t) => {
  const old = deviceHistory('laptop', historyDay('2026-12-23', 1000));
  const { app, store, server, runTimer, board, restart } = await createApp(t, { devices: [old] });
  await app.join();
  await runTimer();
  await app.signOut();
  server.advance(900);
  store.deviceId = 'studio';
  store.devices = [deviceHistory('studio', historyDay('2026-12-23', 1200))];
  const removePrevious = deviceSource('laptop');
  store.failKey = 'before';
  store.failLaptopSave = true;
  assert.equal((await app.join({ offered: await app.preview(), removePrevious })).error, 'unavailable');
  assert.equal((await board())[0].tokens, 1000);
  store.failLaptopSave = false;
  const restored = restart();
  const offered = await restored.preview();
  assert.equal(offered[0].previousSource, removePrevious);
  server.advance(900);
  store.failKey = 'after';
  assert.equal((await restored.join({ offered, removePrevious })).phase, 'joined');
  assert.equal(store.state.source, deviceSource('studio'));
  assert.equal('beforeKey' in store.state, false);
  await runTimer();
  assert.equal((await board())[0].tokens, 1200);
});

for (const reason of ['sign-out', '401']) {
  test(`${reason} keeps the new membership when the first account refresh failed`, async (t) => {
    const { app, store, restart } = await createApp(t, { devices: [deviceHistory('laptop')] });
    store.answer = url => url.endsWith('/v1/me') ? new Response(null, { status: 503 }) : null;
    const joined = await app.join();
    assert.equal(joined.phase, 'joined');
    assert.equal(store.state.beforeKey, null);
    if (reason === 'sign-out') await app.signOut();
    else {
      store.answer = url => url.endsWith('/v1/me') ? new Response(null, { status: 401 }) : null;
      await app.refreshAccount();
    }
    assert.equal(store.key, '');
    const restored = restart().status();
    assert.deepEqual([restored.phase, restored.id], ['signed_out', joined.id]);
  });
}

test('a failed membership save keeps the revoked key until cleanup can retry', async (t) => {
  const { app, store, restart } = await createApp(t, { devices: [deviceHistory('laptop')] });
  store.answer = url => url.endsWith('/v1/me') ? new Response(null, { status: 503 }) : null;
  const joined = await app.join();
  t.mock.method(console, 'error', () => {});
  store.failLaptopSave = true;
  assert.equal((await app.signOut()).phase, 'signed_out');
  assert.ok(store.key);
  store.failLaptopSave = false;
  store.answer = null;
  assert.equal((await restart().refreshAccount()).phase, 'signed_out');
  assert.equal(store.key, '');
  assert.equal(restart().status().id, joined.id);
});

test('a revoked key left on disk cannot commit a failed replacement after restart', async (t) => {
  const { app, store, server, restart } = await createApp(t, { devices: [deviceHistory('laptop')] });
  await app.join();
  t.mock.method(console, 'error', () => {});
  store.locked = true;
  await app.signOut();
  assert.ok(store.key);
  server.advance(900);
  store.deviceId = 'studio';
  store.devices = [deviceHistory('studio')];
  const offered = await app.preview();
  const removePrevious = deviceSource('laptop');
  assert.equal((await app.join({ offered, removePrevious })).error, 'unavailable');
  assert.equal(store.state.source, removePrevious, 'no replacement while the old key is locked');
  store.locked = false;
  store.failKey = 'before';
  server.advance(900);
  assert.equal((await app.join({ offered, removePrevious })).error, 'unavailable');
  assert.equal(store.key, '');
  assert.equal((await restart().preview())[0].previousSource, removePrevious);
});

test('a saved key selects the new source on restart even before the first account refresh', async (t) => {
  const { app, store, restart } = await createApp(t, { devices: [deviceHistory('laptop')] });
  await app.join();
  await app.signOut();
  store.deviceId = 'studio';
  store.devices = [deviceHistory('studio')];
  store.answer = url => url.endsWith('/v1/me') ? new Response(null, { status: 503 }) : null;
  await app.join({ offered: await app.preview() });
  assert.equal(store.state.beforeKey.source, deviceSource('laptop'));
  assert.equal(JSON.stringify(store.state).includes(store.key), false);
  const restored = restart();
  store.answer = null;
  assert.equal((await restored.refreshAccount()).phase, 'joined');
  assert.equal(store.state.source, deviceSource('studio'));
  assert.equal('beforeKey' in store.state, false);
  assert.equal(store.requests.some(request => request.path === '/v1/me' && request.body.source), false);
});

test('rejoining keeps former usage by default and rejects a stale or unrelated removal', async (t) => {
  const old = deviceHistory('laptop', historyDay('2026-12-22', 1000));
  const { app, store, runTimer, board } = await createApp(t, { devices: [old] });
  await app.join();
  await runTimer();
  await app.signOut();
  const next = deviceHistory('studio', historyDay('2026-12-23', 200));
  store.deviceId = 'studio';
  store.devices = [next];
  const [{ previousSource }] = await app.preview();
  assert.equal(previousSource, deviceSource('laptop'));
  await assert.rejects(app.join({ removePrevious: deviceSource('desktop') }), { code: 'devices_changed' });
  store.devices = [next, old];
  assert.equal((await app.preview())[0].previousSource, undefined, 'use the ordinary peer switch while visible');
  await assert.rejects(app.join({ removePrevious: previousSource }), { code: 'devices_changed' });
  store.devices = [next];
  await assert.rejects(app.join({ excluded: [previousSource] }), { code: 'devices_changed' }, 'a missing former ID needs the scoped choice');
  await app.join();
  await runTimer();
  assert.equal((await board())[0].tokens, 1200);
  assert.deepEqual(app.status().excluded, []);
});

test('signing in with another account under a new Device ID leaves its other computers alone', async (t) => {
  const { app, server, store, runTimer, board } = await createApp(t, { devices: [deviceHistory('laptop', historyDay('2026-12-23', 100))],
    browser: (url, state) => { state.page = state.finish(url, state.who); } });
  store.who = { id: 1, login: 'ann', name: '' };
  await app.join();
  await runTimer();
  server.db.sqlite.exec('DELETE FROM usage; DELETE FROM accounts; DELETE FROM keys');
  await app.refreshAccount();
  const other = await server.join(2, 'bob', deviceSource('laptop'));
  await server.upload(other, planUpload({ devices: [{ source: deviceSource('laptop'), days: [historyDay('2026-12-22', 600)] }], sent: {}, publicModel: () => 'gpt-6-1-sol' }).sources);
  store.deviceId = 'studio';
  store.devices = [deviceHistory('studio', historyDay('2026-12-23', 300))];
  store.who = { id: 2, login: 'bob', name: '' };
  const [{ previousSource }] = await app.preview();
  assert.equal(previousSource, deviceSource('laptop'));
  await app.join({ removePrevious: previousSource });
  await runTimer();
  assert.deepEqual([(await board())[0].tokens, (await server.call('GET', '/v1/me', { key: other })).status], [900, 200]);
  assert.equal(app.status().id, 2);
});
