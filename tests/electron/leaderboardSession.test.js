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
  const attempt = session.request(key, '{}', signal, () => true);
  await nextTurn();
  t.mock.timers.tick(2000);
  assert.equal(await attempt, undefined);
  assert.equal(sockets[0].sent.length, 0);
  assert.equal(await session.request(key, '{}', signal, () => true), undefined);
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

test('only a direct, small upload opens a socket and overlapping reads use HTTP', async t => {
  const sockets = connections(t);
  let direct = false;
  const session = createDesktopSession(origin, async () => direct);
  t.after(session.disconnect);
  const request = body => session.request(key, body, new AbortController().signal, () => true);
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
  const upload = session.request(key, '{}', new AbortController().signal, () => true);
  await nextTurn();
  sockets[0].reply();
  await upload;
  t.mock.timers.tick(45_000);
  assert.equal(ping.mock.callCount(), 1);
  t.mock.timers.tick(25 * 60_000);
  assert.equal(sockets[0].readyState, 1);
  t.mock.timers.tick(5 * 60_000);
  assert.equal(sockets[0].readyState, 3);
  assert.equal(sockets[0].sent.length, 1);
});

test('a lost upload reply is never replayed over HTTP', async t => {
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const upload = () => session.request(key, '{}', new AbortController().signal, () => true);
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
