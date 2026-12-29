'use strict';

const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const undici = require('undici');
const { createDesktopSession } = require('../../src/electron/leaderboard/session.mts');
const { createLeaderboardService } = require('../../src/electron/leaderboard/service.mts');
const { deviceSource } = require('../../src/electron/leaderboard/payload.mts');

const origin = 'https://example.test';
const key = 'app-key';
function connections(t, { open = true } = {}) {
  const original = undici.WebSocket;
  const sockets = [];
  undici.WebSocket = class {
    sent = [];
    readyState = 0;
    OPEN = 1;
    constructor(url, options) {
      this.url = url;
      this.headers = options.headers;
      sockets.push(this);
      if (open) queueMicrotask(() => { this.readyState = 1; this.onopen(); });
    }
    close() { this.readyState = 3; this.onclose(); }
    send(frame) { this.sent.push(frame); }
    reply(data) {
      this.onmessage({ data: JSON.stringify({ status: 200, text: '{}', ...data }) });
    }
  };
  t.after(() => { undici.WebSocket = original; });
  return sockets;
}

test('a stuck handshake falls back before sending, with no reconnect on the next upload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = connections(t, { open: false });
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const signal = new AbortController().signal;
  const attempt = session.request(key, 'usage {}', signal, () => true);
  await nextTurn();
  t.mock.timers.tick(2000);
  assert.equal(await attempt, undefined);
  assert.equal(sockets[0].sent.length, 0);
  assert.equal(await session.request(key, 'usage {}', signal, () => true), undefined);
  assert.equal(sockets.length, 1);
});

test('leaving out a device while the upload waits for routing cancels both transports', async t => {
  const sockets = connections(t);
  const route = Promise.withResolvers();
  const checking = Promise.withResolvers();
  let upload;
  const requests = [];
  const remote = deviceSource('remote');
  const usage = { tokens: 1200, messages: 1, cost: 1, outputTokens: 10, cacheReadTokens: 50, unclassifiedTokens: 0 };
  const app = createLeaderboardService({
    url: origin, credentials: { read: () => key }, localDeviceId: () => 'local',
    readState: () => ({ account: '2', source: deviceSource('local'), excluded: [], sent: {} }),
    loadDevices: async () => [{ deviceId: 'remote', historyAvailable: true, history: {
      daily: [{ date: '2026-12-22', perClient: { codex: usage }, perModel: { sample: usage } }]
    } }],
    setTimer(fn) { upload = fn; return 1; }, clearTimer() {}, writeState() {},
    socketDirect: () => { checking.resolve(); return route.promise; },
    fetch: async (url, init) => {
      requests.push([init.method, new URL(url).pathname]);
      return Response.json({ names: { sample: 'sample' }, leftOut: [remote], signedIn: [] });
    }
  });
  t.after(app.stop);
  app.start();
  const pending = upload();
  await checking.promise;
  await app.setDeviceIncluded(remote, false);
  route.resolve(true);
  await nextTurn();
  assert.deepEqual(sockets.flatMap(socket => socket.sent), []);
  await pending;
  assert.deepEqual(requests, [['GET', '/v1/model-names'], ['PATCH', '/v1/me']]);
});

test('cold account checks, large uploads, proxy routes and overlapping work use HTTP', async t => {
  const sockets = connections(t);
  let direct = false;
  const session = createDesktopSession(origin, async () => direct);
  t.after(session.disconnect);
  const request = body => session.request(key, body ? 'usage ' + body : 'me', new AbortController().signal, () => true);
  assert.equal(await request('{}'), undefined);
  direct = true;
  assert.equal(await request(), undefined);
  assert.equal(await request('x'.repeat(200000)), undefined);
  assert.equal(sockets.length, 0);

  const upload = request('{}');
  await nextTurn();
  const [socket] = sockets;
  assert.equal(socket.url, 'wss://example.test/v1/session');
  assert.equal(socket.headers.authorization, 'Bearer ' + key);
  assert.equal(await request(), undefined);
  assert.deepEqual(socket.sent, ['usage {}']);
  socket.reply({ status: 429, retry: '60' });
  const response = await upload;
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  const me = request();
  await nextTurn();
  assert.deepEqual(socket.sent, ['usage {}', 'me']);
  socket.reply();
  assert.equal((await me).status, 200);
  direct = false;
  assert.equal(await request(), undefined);
  assert.equal(socket.readyState, 3);
});

test('protocol pings span background uploads and stop on a quiet device', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const ping = t.mock.method(undici, 'ping', () => {});
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const upload = session.request(key, 'usage {}', new AbortController().signal, () => true);
  await nextTurn();
  sockets[0].reply();
  await upload;
  t.mock.timers.tick(45_000);
  await nextTurn();
  assert.equal(ping.mock.callCount(), 1);
  t.mock.timers.tick(25 * 60_000);
  assert.equal(sockets[0].readyState, 1);
  t.mock.timers.tick(5 * 60_000);
  assert.equal(sockets[0].readyState, 3);
  assert.equal(sockets[0].sent.length, 1);
});

test('idle pings respect system route changes and ignore checks for a replaced socket', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const ping = t.mock.method(undici, 'ping', () => {});
  const sockets = connections(t);
  let route = async () => true;
  const session = createDesktopSession(origin, () => route());
  t.after(session.disconnect);
  async function open() {
    route = async () => true;
    await session.request(key, '/v1/board', new AbortController().signal, () => true);
    await nextTurn();
  }

  await open();
  const pending = Promise.withResolvers();
  route = () => pending.promise;
  t.mock.timers.tick(45_000);
  session.disconnect();
  await open();
  pending.resolve(false);
  await nextTurn();
  assert.equal(sockets[1].readyState, 1);

  route = async () => false;
  t.mock.timers.tick(45_000);
  await nextTurn();
  assert.equal(sockets[1].readyState, 3);
  await open();
  route = async () => { throw new Error('PAC unavailable'); };
  t.mock.timers.tick(45_000);
  await nextTurn();
  assert.equal(sockets[2].readyState, 3);
  assert.equal(ping.mock.callCount(), 0);
});

test('a lost upload reply is never replayed over HTTP', async t => {
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const upload = () => session.request(key, 'usage {}', new AbortController().signal, () => true);
  const pending = upload();
  await nextTurn();
  sockets[0].close();
  await assert.rejects(pending, /reply lost/);
  assert.equal(await upload(), undefined);
  assert.equal(sockets.length, 1);
});

function fixture(t, options = {}) {
  const sockets = connections(t);
  const usage = { tokens: 12, messages: 1, cost: 1, outputTokens: 10, cacheReadTokens: 0, unclassifiedTokens: 0 };
  let upload;
  const app = createLeaderboardService({
    url: origin, credentials: { read: () => key, remove() {} }, localDeviceId: () => 'local',
    readState: () => ({ account: '2', source: deviceSource('local'), excluded: [], sent: {} }),
    loadDevices: async () => [{ deviceId: 'local', historyAvailable: true, history: {
      daily: [{ date: '2026-12-22', perClient: { codex: usage }, perModel: { sample: usage } }]
    } }],
    setTimer(fn) { upload = fn; return 1; }, clearTimer() {}, writeState() {},
    socketDirect: async () => true,
    fetch: async () => Response.json({ names: { sample: 'sample' } }),
    ...options
  });
  t.after(app.stop);
  app.start();
  return { app, sockets, upload: () => upload() };
}

test('pausing with an upload in flight keeps it unconfirmed without an outage message', async t => {
  const { app, sockets, upload } = fixture(t);
  const pending = upload();
  await nextTurn();
  assert.match(sockets[0].sent[0], /^usage /);
  app.setPaused(true);
  await pending;
  assert.equal(sockets[0].readyState, 3);
  assert.equal(app.status().error, '');
  assert.equal(app.status().lastUploadAt, 0);
});

test('a slow public page cannot cancel an upload and stays readable after sign-out', async t => {
  const page = Promise.withResolvers();
  const { app, sockets, upload } = fixture(t, {
    fetch: async url => url.includes('/v1/board') ? page.promise : Response.json({ names: { sample: 'sample' } })
  });
  const pending = upload();
  await nextTurn();
  const reading = app.board({ period: 'month', sort: 'tokens' });
  await nextTurn();
  sockets[0].reply({ text: '{"leftOut":[],"signedIn":[]}' });
  await pending;
  assert.ok(app.status().lastUploadAt);
  const checking = app.refreshAccount();
  await nextTurn();
  sockets[0].reply({ status: 401, text: '{"error":"signed_out"}' });
  await checking;
  assert.equal(app.status().phase, 'signed_out');
  assert.equal(sockets[0].readyState, 3);
  page.resolve(Response.json({ rows: [{ rank: 1 }] }));
  assert.equal((await reading).rows[0].rank, 1);
});

test('a plain public page failure makes just one HTTP request behind a proxy', async t => {
  let reads = 0;
  const { app, sockets } = fixture(t, {
    socketDirect: async () => false,
    fetch: async () => { reads++; return Response.json({ error: 'internal' }, { status: 500 }); }
  });
  await assert.rejects(app.board({ period: 'month', sort: 'tokens', offset: 200 }), { status: 500 });
  assert.equal(reads, 1);
  assert.equal(sockets.length, 0);
});

const query = { period: 'month', sort: 'tokens' };
const firstPage = '/v1/board?period=month&sort=tokens&offset=0';

test('a quick return uses shared HTTP until the first page expires, even with a warm session', async t => {
  const reads = [];
  let time = Date.now();
  const { app, sockets } = fixture(t, {
    now: () => time,
    fetch: async (url, init) => {
      assert.equal(init.headers.authorization, undefined);
      reads.push(url.slice(origin.length));
      time += 200;
      if (url.endsWith('/v1/profiles/2')) return Response.json({});
      return Response.json({ version: reads.length, rows: [] }, { headers: { 'cache-control': 'public, max-age=7', age: '2' } });
    }
  });
  const [first, dashboard] = await Promise.all([app.board(query), app.board(query)]);
  assert.equal(first.version, 1);
  assert.deepEqual(first, dashboard);
  assert.deepEqual(first.cache, { control: 'public, max-age=7', age: '2' });
  assert.equal(sockets.length, 0);

  await app.person(2);
  await nextTurn();
  const repeated = app.board(query);
  await nextTurn();
  assert.deepEqual(sockets[0].sent, []);
  assert.equal((await repeated).version, 3);
  assert.deepEqual(reads, [firstPage, '/v1/profiles/2', firstPage]);

  const other = app.board({ ...query, sort: 'cost' });
  await nextTurn();
  assert.equal(sockets[0].sent[0], firstPage.replace('tokens', 'cost') + '&around=2');
  sockets[0].reply();
  await other;

  time += 4800; // Two seconds of Age and 200 ms in transit already count.
  const expired = app.board(query);
  await nextTurn();
  assert.equal(sockets[0].sent[1], firstPage + '&around=2');
  sockets[0].reply();
  await expired;
});

test('a newer page cancels an unexpired first-page cache hint', async t => {
  const { app, sockets } = fixture(t, {
    fetch: async url => Response.json({ version: url.endsWith(firstPage) ? 129 : 130, rows: [] },
      { headers: { 'cache-control': 'public, max-age=60', age: '36' } })
  });
  assert.equal((await app.board(query)).version, 129);
  assert.equal((await app.board({ ...query, offset: 200, refresh: true })).version, 130);
  await nextTurn();
  const home = app.board(query);
  await nextTurn();
  assert.deepEqual(sockets[0].sent, [firstPage + '&around=2']);
  sockets[0].reply({ text: '{"version":130,"rows":[]}' });
  assert.equal((await home).version, 130);
});

test('an unranked reply retires the shared first page only for a newer publication', async t => {
  const { app, sockets } = fixture(t, {
    fetch: async url => url.endsWith(firstPage)
      ? Response.json({ version: 129, rows: [] }, { headers: { 'cache-control': 'public, max-age=60' } })
      : Response.json({ error: 'not_ranked', version: 129 }, { status: 404 })
  });
  const near = { ...query, scope: 'near', refresh: true };
  await app.board(query);
  assert.equal((await app.board(near)).version, 129);
  await nextTurn();
  const [socket] = sockets;
  const repeated = app.board(query);
  await nextTurn();
  assert.deepEqual(socket.sent, []);
  assert.equal((await repeated).version, 129);

  const updated = app.board(near);
  await nextTurn();
  socket.reply({ status: 404, text: '{"error":"not_ranked","version":130}' });
  assert.equal((await updated).version, 130);
  const home = app.board(query);
  await nextTurn();
  assert.equal(socket.sent[1], firstPage + '&around=2');
  socket.reply({ text: '{"version":130,"rows":[]}' });
  assert.equal((await home).version, 130);
});

test('rank, deeper pages and explicit refreshes still share an open session', async t => {
  const route = Promise.withResolvers();
  const { app, sockets } = fixture(t, {
    socketDirect: () => route.promise,
    fetch: async url => {
      assert.equal(url, origin + '/v1/profiles/2');
      return Response.json({});
    }
  });
  // Do not wait for proxy resolution or replay the cold read.
  await app.person(2);
  route.resolve(true);
  await nextTurn();
  const [socket] = sockets;
  assert.deepEqual(socket.sent, []);
  const rank = app.board({ ...query, includeRank: true });
  await nextTurn();
  assert.equal(socket.sent[0], firstPage + '&around=2');
  const result = { version: 5, rows: [], around: { id: 2, version: 5, rows: [{ rank: 60 }] } };
  socket.reply({ text: JSON.stringify(result), control: 'public, max-age=7' });
  const page = await rank;
  assert.equal(page.cache.control, 'public, max-age=7');
  assert.equal(page.around.rows[0].rank, 60);
  for (const [options, expected] of [
    [{ offset: 200 }, '/v1/board?period=month&sort=tokens&offset=200'],
    [{ refresh: true }, '/v1/board?period=month&sort=tokens&refresh=1&offset=0'],
    [{ limit: 100 }, firstPage + '&limit=100'],
    [{ scope: 'near' }, '/v1/board?period=month&sort=tokens&near=2'],
    [{ scope: 'following', following: [9, 2] }, '/v1/people?period=month&sort=tokens&ids=9%2C2']
  ]) {
    const read = app.board({ ...query, ...options });
    await nextTurn();
    assert.equal(socket.sent.at(-1), expected);
    socket.reply();
    await read;
  }
  const profile = app.person(9, true);
  await nextTurn();
  assert.equal(socket.sent.at(-1), '/v1/profiles/9?refresh=1');
  socket.reply();
  await profile;
  assert.equal(sockets.length, 1);
});

test('a timed out ranking falls back to the shared page while an independent upload completes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const posted = Promise.withResolvers();
  const requests = [];
  const { app, sockets, upload } = fixture(t, {
    fetch: async (url, init) => {
      requests.push(url.slice(origin.length));
      if (url.endsWith('/v1/usage')) return posted.promise;
      if (url.endsWith('/v1/model-names')) return Response.json({ names: { sample: 'sample' } });
      assert.equal(init.headers.authorization, undefined);
      return Response.json({ rows: [{ rank: 1 }] });
    }
  });
  await app.person(2);
  const page = app.board(query);
  await nextTurn();
  const pending = upload();
  await nextTurn();
  assert.deepEqual(sockets[0].sent, [firstPage + '&around=2']);
  t.mock.timers.tick(2000);
  assert.equal((await page).rows[0].rank, 1);
  posted.resolve(Response.json({ leftOut: [], signedIn: [] }));
  await pending;
  assert.ok(app.status().lastUploadAt);
  assert.deepEqual(requests, ['/v1/profiles/2', '/v1/model-names', '/v1/usage', firstPage]);
});

test('failed optional rank or logout during a socket read gets one plain HTTP page', async t => {
  const reads = [];
  const { app, sockets } = fixture(t, { fetch: async (url, init) => {
    if (init.method === 'DELETE' || url.endsWith('/v1/profiles/2')) return Response.json({});
    reads.push(url.slice(origin.length));
    assert.equal(init.headers.authorization, undefined);
    return Response.json({ rows: [{ rank: 1 }] });
  } });
  await app.person(2);
  const first = app.board(query);
  await nextTurn();
  sockets[0].reply({ status: 500 });
  assert.equal((await first).rows[0].rank, 1);
  const second = app.board(query);
  await nextTurn();
  assert.deepEqual(sockets[0].sent, [firstPage + '&around=2', firstPage + '&around=2']);
  await app.signOut();
  assert.equal((await second).rows[0].rank, 1);
  assert.deepEqual(reads, [firstPage, firstPage]);
});
