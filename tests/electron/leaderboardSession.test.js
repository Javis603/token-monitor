'use strict';

const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const undici = require('undici');
const { createDesktopSession } = require('../../src/electron/leaderboard/session.mts');
const { createLeaderboardService } = require('../../src/electron/leaderboard/service.mts');
const { deviceSource } = require('../../src/electron/leaderboard/payload.mts');
const { leaderboardUrl, useDesktopSessions } = require('../../src/electron/leaderboard/index.mts');

const origin = 'https://example.test';
const path = '/v1/board?period=month&sort=tokens&offset=0';
const key = 'app-key';
function connections(t, { open = true } = {}) {
  const original = undici.WebSocket;
  const sockets = [];
  undici.WebSocket = class {
    sent = [];
    readyState = 0;
    constructor(url, options) {
      this.url = url;
      this.headers = options.headers;
      sockets.push(this);
      if (open) queueMicrotask(() => { this.readyState = 1; this.onopen(); });
    }
    close() { this.readyState = 3; this.onclose(); }
    send(frame) { this.sent.push(JSON.parse(frame)); }
    reply(index, data) {
      this.onmessage({ data: JSON.stringify({ seq: this.sent[index].seq, status: 200, text: '{}', ...data }) });
    }
  };
  t.after(() => { undici.WebSocket = original; });
  return sockets;
}

test('only the built-in service uses sessions by default and the override allows rollback', () => {
  assert.equal(useDesktopSessions(leaderboardUrl()), true);
  assert.equal(useDesktopSessions(leaderboardUrl(), '0'), false);
  assert.equal(useDesktopSessions(origin), false);
  assert.equal(useDesktopSessions(origin, '1'), true);
  assert.equal(useDesktopSessions('', '1'), false);
});

test('a stuck handshake falls back before sending, with no reconnect on the next read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = connections(t, { open: false });
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const signal = new AbortController().signal;
  const attempt = session.request({ path: '/v1/usage', body: '{}', key, signal });
  await nextTurn();
  t.mock.timers.tick(1000);
  assert.equal(await attempt, undefined);
  assert.equal(sockets[0].sent.length, 0);
  assert.equal(await session.request({ path, key, signal }), undefined);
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

test('large history bypasses the session and a silent socket releases the read for HTTP', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const signal = new AbortController().signal;
  assert.equal(await session.request({ path: '/v1/usage', key, body: 'x'.repeat(200000), signal }), undefined);
  assert.equal(sockets.length, 0);
  const pending = session.request({ path, key, signal });
  await nextTurn();
  t.mock.timers.tick(2000);
  assert.equal(await pending, undefined);
  assert.equal(sockets[0].readyState, 3);
});

test('concurrent requests on one connection match out of order and abort independently', async t => {
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const signal = new AbortController().signal;
  const dropped = new AbortController();
  const first = session.request({ path, key, signal });
  const second = session.request({ path: '/v1/me', key, signal });
  const cancelled = session.request({ path, key, signal: dropped.signal });
  await nextTurn();
  assert.equal(sockets.length, 1);
  const [socket] = sockets;
  assert.equal(socket.url, 'wss://example.test/v1/session');
  assert.equal(socket.headers.authorization, 'Bearer ' + key);
  assert.equal(socket.sent[0].key, undefined);
  assert.equal(socket.sent[1].key, undefined);
  dropped.abort();
  await assert.rejects(cancelled, /interrupted/);
  socket.reply(2);
  socket.reply(1, { status: 429, retry: '60' });
  assert.equal((await second).status, 429);
  assert.equal((await second).headers.get('retry-after'), '60');
  socket.reply(0, { text: '{"version":7}', control: 'max-age=12' });
  assert.equal((await first).headers.get('cache-control'), 'max-age=12');
  assert.deepEqual(await (await first).json(), { version: 7 });
});

test('the other window reuses one public page for at most five seconds from dispatch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const signal = new AbortController().signal;
  const read = (url = path) => session.request({ path: url, key, signal });
  const data = { text: '{"version":7}', control: 'public, max-age=10, stale-if-error=0' };
  const first = read();
  await nextTurn();
  const [socket] = sockets;
  t.mock.timers.tick(1500);
  socket.reply(0, data);
  await first;
  t.mock.timers.tick(1000);
  const repeat = read();
  await nextTurn();
  assert.equal(socket.sent.length, 1);
  const reused = await repeat;
  assert.equal(reused.headers.get('age'), '3');
  assert.deepEqual(await reused.json(), { version: 7 });
  t.mock.timers.tick(2500);
  const expired = read();
  await nextTurn();
  assert.equal(socket.sent.length, 2);
  socket.reply(1, data);
  await expired;
  const forced = read(path + '&refresh=1');
  await nextTurn();
  assert.equal(socket.sent.length, 3);
  socket.reply(2, { text: '{"version":8}' });
  await forced;
  const newer = read();
  await nextTurn();
  assert.equal(socket.sent.length, 4);
  session.invalidate();
  socket.reply(3, data);
  await newer;
  const afterWrite = read();
  await nextTurn();
  assert.equal(socket.sent.length, 5, 'a late reply cannot repopulate the cache after a write');
  socket.reply(4, { text: '{"version":9}' });
  assert.deepEqual(await (await afterWrite).json(), { version: 9 });
});

test('private reads, no-store responses and a late reply cannot supply a shared board', async t => {
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const signal = new AbortController().signal;
  const send = (url = path) => session.request({ path: url, key, signal });
  const pending = send();
  const fresh = send(path + '&refresh=1');
  await nextTurn();
  const [socket] = sockets;
  const data = { text: '{"version":5}', control: 'public, max-age=60' };
  socket.reply(1, { text: '{"version":6}' });
  socket.reply(0, data);
  await Promise.all([pending, fresh]);
  for (const [index, url] of [path, path, '/v1/me', '/v1/me'].entries()) {
    const read = send(url);
    await nextTurn();
    assert.equal(socket.sent.length, 3 + index);
    socket.reply(index + 2, url === path ? { control: 'no-store' } : data);
    await read;
  }
});

test('lost replies allow read fallback but never replay a sent upload immediately', async t => {
  const sockets = connections(t);
  const session = createDesktopSession(origin, async () => true);
  t.after(session.disconnect);
  const signal = new AbortController().signal;
  const read = session.request({ path, key, signal });
  const write = session.request({ path: '/v1/usage', body: '{}', key, signal });
  await nextTurn();
  assert.equal(sockets[0].sent.length, 2);
  sockets[0].close();
  await assert.rejects(write, /interrupted/);
  assert.equal(await read, undefined);
  assert.equal(await session.request({ path, key, signal }), undefined);
  assert.equal(sockets.length, 1, 'back off before reconnecting');
});

test('the service keeps proxy, paused and signed-out traffic on HTTP and closes on a route change', async t => {
  const sockets = connections(t);
  const requests = [];
  let direct = false;
  const app = createLeaderboardService({
    url: origin, credentials: { read: () => key, remove() {} },
    readState: () => ({ account: '1', source: 'abc', excluded: [], sent: {}, paused: false }),
    writeState() {}, socketDirect: async () => direct,
    fetch: async (url, init) => {
      requests.push([init.method, new URL(url).pathname]);
      return Response.json({ rows: [] });
    }
  });
  t.after(app.stop);
  const board = () => app.board({ period: 'month', sort: 'tokens' });
  await board();
  assert.equal(sockets.length, 0);
  direct = true;
  const read = board();
  await nextTurn();
  assert.equal(sockets[0].sent[0].path, path + '&around=1');
  sockets[0].reply(0, { text: '{"rows":[{"rank":1}]}', control: 'public, max-age=60' });
  assert.equal((await read).rows[0].rank, 1);
  direct = false;
  await board();
  assert.equal(sockets[0].readyState, 3);
  direct = true;
  app.setPaused(true);
  await board();
  await app.signOut();
  await board();
  assert.equal(sockets.length, 1);
  assert.deepEqual(requests, [
    ['GET', '/v1/board'], ['GET', '/v1/board'], ['GET', '/v1/board'], ['DELETE', '/v1/token'], ['GET', '/v1/board']
  ]);
});

test('a failed bundled rank retries just the plain page, and a lost connection keeps the HTTP cache key', async t => {
  const sockets = connections(t);
  const fallback = [];
  const app = createLeaderboardService({
    url: origin, credentials: { read: () => key },
    readState: () => ({ account: '2', source: 'abc', excluded: [], sent: {} }),
    socketDirect: async () => true,
    fetch: async url => {
      fallback.push(url);
      return Response.json({ rows: [{ rank: 1 }] });
    }
  });
  t.after(app.stop);
  const read = app.board({ period: 'month', sort: 'tokens' });
  await nextTurn();
  const [socket] = sockets;
  assert.equal(socket.sent[0].path, path + '&around=2');
  socket.reply(0, { status: 500 });
  await nextTurn();
  assert.equal(socket.sent[1].path, path);
  socket.close();
  assert.equal((await read).rows[0].rank, 1);
  assert.deepEqual(fallback, [origin + path]);
});
