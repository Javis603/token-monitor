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
    const pending = session.request(key, 'usage {}', new AbortController().signal, () => true);
    await nextTurn();
    sockets.at(-1).reply();
    await pending;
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

test('two windows reuse the public page and pin only for their remaining lifetime', async t => {
  const reads = [];
  let now = 1_000_000;
  const { app } = fixture(t, {
    now: () => now,
    fetch: async url => {
      reads.push(url.slice(origin.length));
      // The first two responses arrive a second after dispatch.
      if (reads.length <= 2) now += 1000;
      return Response.json({ version: 5, builtAt: 998_000, rows: [{ id: 2 }] },
        { headers: { 'cache-control': 'public, max-age=30, stale-if-error=0', age: '25' } });
    }
  });
  const near = { ...query, scope: 'near' };
  await app.board(query);
  await app.board(near);
  assert.equal((await app.board(query)).cache.age, '27');
  assert.equal((await app.board(near)).cache.age, '26');
  assert.equal(reads.length, 2);
  now = 1_005_000;
  await app.board(query);
  await app.board(near);
  assert.deepEqual(reads, [firstPage, '/v1/board?period=month&sort=tokens&near=2', firstPage]);
  await app.board({ ...query, refresh: true });
  await app.board(near);
  assert.equal(reads.length, 5);
});

test('reopening a replay reuses only the same selection and metric while fresh', async t => {
  let now = 1_000_000, reads = 0;
  const { app } = fixture(t, {
    now: () => now,
    fetch: async () => {
      reads++;
      return Response.json({ version: 5, builtAt: now, rows: [] },
        { headers: { 'cache-control': 'public, max-age=30, stale-if-error=0', age: '25' } });
    }
  });
  const replay = { ...query, scope: 'replay', following: Array.from({ length: 50 }, (_, i) => i + 1) };
  for (let i = 0; i < 30; i++) await app.board(replay);
  assert.equal(reads, 1);
  now += 5000;
  await app.board(replay);
  assert.equal(reads, 2);
  await app.board({ ...replay, sort: 'cost' });
  await app.board({ ...replay, sort: 'cost', following: [2, 3] });
  assert.equal(reads, 4);
});

test('a new publication or the original build deadline supersedes a locally reusable page', async t => {
  let now = 1_000_000, version = 5, reads = 0;
  const { app } = fixture(t, {
    now: () => now,
    fetch: async () => {
      reads++;
      return Response.json({ version, builtAt: 942_000, rows: [] },
        { headers: { 'cache-control': 'public, max-age=60' } });
    }
  });
  await app.board(query);
  await app.board(query);
  assert.equal(reads, 1);
  version++;
  await app.board({ ...query, offset: 200 });
  assert.equal((await app.board(query)).version, 6);
  now += 2000;
  await app.board(query);
  assert.equal(reads, 4);
});

test('a plain page cannot supply a missing pin but a bundled page serves either window until sign-out', async t => {
  const reads = [];
  const { app } = fixture(t, {
    fetch: async url => {
      reads.push(url.slice(origin.length));
      const around = url.includes('&around=') ? { id: 2, version: 7, rows: [{ id: 2, rank: 80 }] } : undefined;
      return Response.json({ version: 7, builtAt: Date.now(), rows: [], around },
        { headers: { 'cache-control': 'public, max-age=30' } });
    }
  });
  assert.equal((await app.board(query)).around, undefined);
  const withRank = { ...query, includeRank: true };
  assert.equal((await app.board(withRank)).around.rows[0].rank, 80);
  await app.board(withRank);
  await app.board(query);
  assert.deepEqual(reads, [firstPage, firstPage + '&around=2']);
  await app.signOut();
  assert.equal((await app.board(query)).around, undefined);
  assert.deepEqual(reads.slice(2), ['/v1/token', firstPage]);
});

test('a response dispatched before a refresh cannot repopulate the page cache', async t => {
  const slow = Promise.withResolvers();
  let calls = 0;
  const response = () => Response.json({ version: 5, builtAt: Date.now(), rows: [] },
    { headers: { 'cache-control': 'public, max-age=30' } });
  const { app } = fixture(t, { fetch: () => ++calls === 1 ? slow.promise : response() });
  const first = app.board(query);
  await nextTurn();
  await app.board({ ...query, refresh: true });
  slow.resolve(response());
  await first;
  await app.board(query);
  assert.equal(calls, 3);
});

test('only a fresh public ranking can be shared between windows', async t => {
  let reads = 0;
  let control;
  const { app } = fixture(t, {
    fetch: async () => {
      reads++;
      return Response.json({ version: 8, builtAt: Date.now(), rows: [] }, { headers: { 'cache-control': control } });
    }
  });
  for (control of ['no-store', 'private, max-age=60', 'public, max-age=0', 'public, max-age=60, no-store']) {
    await app.board(query);
    await app.board(query);
  }
  assert.equal(reads, 8);
});

async function afterUpload(t, fetch) {
  const { app, sockets, upload } = fixture(t, {
    fetch: (url, init) => url.endsWith('/v1/model-names') ? Response.json({ names: { sample: 'sample' } }) : fetch(url, init)
  });
  const pending = upload();
  await nextTurn();
  const [socket] = sockets;
  assert.match(socket.sent[0], /^usage /);
  socket.reply({ text: '{"leftOut":[],"signedIn":[]}' });
  await pending;
  assert.ok(app.status().lastUploadAt);
  return { app, socket };
}

test('browsing, even a scheduled check, does not open an idle upload socket', async t => {
  const { app, sockets } = fixture(t, {
    socketDirect: () => assert.fail('a cold read must not resolve a socket route'),
    fetch: async (url, init) => {
      assert.equal(init.headers.authorization, undefined);
      return Response.json({ version: 1, rows: [] });
    }
  });
  await app.board(query);
  await app.board({ ...query, background: true, offset: 200 });
  await app.person(2);
  await app.board({ ...query, scope: 'near' });
  assert.equal(sockets.length, 0);
});

test('account, profile and ranking clicks keep their normal HTTP paths while a background read is pending', async t => {
  const reads = [];
  const { app, socket } = await afterUpload(t, async (url, init) => {
    assert.equal(init.headers.authorization, url.endsWith('/v1/me') ? 'Bearer ' + key : undefined);
    reads.push(url.slice(origin.length));
    return Response.json({ version: 5, rows: [] }, { headers: { 'cache-control': 'public, max-age=7', age: '2' } });
  });
  const background = app.board({ ...query, offset: 200, background: true });
  await nextTurn();
  const [first, dashboard] = await Promise.all([app.board(query), app.board(query)]);
  assert.deepEqual(first, dashboard);
  assert.deepEqual(first.cache, { control: 'public, max-age=7', age: '2' });
  await app.board({ ...query, sort: 'cost', background: true });
  await app.person(2, true);
  await app.board({ ...query, offset: 250 });
  await app.board({ ...query, refresh: true, includeRank: true });
  await app.refreshAccount();
  assert.deepEqual(reads, [
    firstPage, firstPage.replace('tokens', 'cost'), '/v1/profiles/2?refresh=1',
    firstPage.replace('offset=0', 'offset=250'), '/v1/board?period=month&sort=tokens&refresh=1&offset=0&around=2', '/v1/me'
  ]);
  assert.deepEqual(socket.sent.slice(1), [firstPage.replace('offset=0', 'offset=200')]);
  socket.reply({ text: '{"version":5,"rows":[]}' });
  await background;
});

test('a newer page forces one uncached read only if the edge returns an older first page', async t => {
  const reads = [];
  const { app, sockets } = fixture(t, {
    fetch: async (url, init) => {
      reads.push(url.slice(origin.length));
      assert.equal(init.headers.authorization, undefined);
      return Response.json({ version: url.endsWith(firstPage) ? 129 : 130, rows: [] });
    }
  });
  assert.equal((await app.board(query)).version, 129);
  assert.equal((await app.board({ ...query, offset: 200, refresh: true })).version, 130);
  await nextTurn();
  const [home, dashboard] = await Promise.all([app.board(query), app.board(query)]);
  assert.equal(home.version, 130);
  assert.deepEqual(home, dashboard);
  assert.equal(sockets.length, 0);
  assert.deepEqual(reads.slice(2), [firstPage, firstPage + '&refresh=1']);
});

test('an unranked background reply prevents serving an older first page even if the retry is stale', async t => {
  const reads = [];
  const { app, socket } = await afterUpload(t, async url => {
    reads.push(url.slice(origin.length));
    return Response.json({ version: 129, rows: [] });
  });
  assert.equal((await app.board(query)).version, 129);
  const updated = app.board({ ...query, scope: 'near', refresh: true, background: true });
  await nextTurn();
  socket.reply({ status: 404, text: '{"error":"not_ranked","version":130}' });
  assert.equal((await updated).version, 130);
  await assert.rejects(app.board(query), /Older leaderboard version/);
  assert.deepEqual(reads, [firstPage, firstPage, firstPage + '&refresh=1']);
});

test('a visible board can reuse its upload connection for automatic updates', async t => {
  const { app, socket } = await afterUpload(t, () => assert.fail('unexpected HTTP request'));
  const rank = app.board({ ...query, background: true, includeRank: true });
  await nextTurn();
  assert.equal(socket.sent.at(-1), firstPage + '&around=2');
  const result = { version: 5, rows: [], around: { id: 2, version: 5, rows: [{ rank: 60 }] } };
  socket.reply({ text: JSON.stringify(result), control: 'public, max-age=7' });
  const page = await rank;
  assert.equal(page.cache.control, 'public, max-age=7');
  assert.equal(page.around.rows[0].rank, 60);
  for (const [options, expected] of [
    [{ offset: 200 }, '/v1/board?period=month&sort=tokens&offset=200'],
    [{ limit: 100 }, firstPage + '&limit=100'],
    [{ scope: 'near' }, '/v1/board?period=month&sort=tokens&near=2'],
    [{ scope: 'replay', following: [9, 2] }, '/v1/people?period=month&sort=tokens&ids=9%2C2&replay=1'],
    [{ scope: 'following', following: [9, 2] }, '/v1/people?period=month&sort=tokens&ids=9%2C2']
  ]) {
    const read = app.board({ ...query, ...options, background: true });
    await nextTurn();
    assert.equal(socket.sent.at(-1), expected);
    socket.reply();
    await read;
  }
});

test('a stalled automatic read falls back once and the next manual read uses HTTP immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads = [];
  const { app, socket } = await afterUpload(t, async (url, init) => {
    reads.push(url.slice(origin.length));
    assert.equal(init.headers.authorization, undefined);
    return Response.json({ rows: [{ rank: 201 }] });
  });
  const page = app.board({ ...query, background: true, offset: 200 });
  await nextTurn();
  assert.equal(socket.sent.length, 2);
  t.mock.timers.tick(2000);
  assert.equal((await page).rows[0].rank, 201);
  assert.equal(socket.readyState, 3);
  await app.board(query);
  assert.deepEqual(reads, [firstPage.replace('offset=0', 'offset=200'), firstPage]);
});

test('a failed automatic rank bundle retries the plain public page once over HTTP', async t => {
  const reads = [];
  const { app, socket } = await afterUpload(t, async (url, init) => {
    reads.push(url.slice(origin.length));
    assert.equal(init.headers.authorization, undefined);
    return Response.json({ rows: [{ rank: 1 }] });
  });
  const first = app.board({ ...query, background: true, includeRank: true });
  await nextTurn();
  assert.equal(socket.sent.at(-1), firstPage + '&around=2');
  socket.reply({ status: 500 });
  assert.equal((await first).rows[0].rank, 1);
  assert.deepEqual(reads, [firstPage]);
});

test('disconnecting during an automatic read lets it finish over anonymous HTTP', async t => {
  const reads = [];
  const { app, socket } = await afterUpload(t, async (url, init) => {
    assert.equal(init.headers.authorization, undefined);
    reads.push(url.slice(origin.length));
    return Response.json({ rows: [{ rank: 201 }] });
  });
  const page = app.board({ ...query, background: true, offset: 200 });
  await nextTurn();
  assert.equal(socket.sent.length, 2);
  app.disconnect();
  assert.equal((await page).rows[0].rank, 201);
  assert.deepEqual(reads, ['/v1/board?period=month&sort=tokens&offset=200']);
  assert.equal(socket.readyState, 3);
});
