'use strict';

const assert = require('node:assert/strict');
const { setImmediate: settle } = require('node:timers/promises');
const test = require('node:test');
const undici = require('undici');
const { createChannel } = require('../../src/electron/leaderboard/channel.mts');

const { createLeaderboardService } = require('../../src/electron/leaderboard/service.mts');
const { deviceSource } = require('../../src/electron/leaderboard/payload.mts');

const upload = { key: 'desktop', body: '{}', notify: true, signal: new AbortController().signal };

function setup(t) {
  const state = { direct: true, connections: [], sent: [], notices: 0 };
  const original = undici.WebSocket;
  undici.WebSocket = class {
    static OPEN = 1;
    OPEN = 1;
    readyState = 1;
    constructor(url, { headers }) {
      assert.equal(url, 'wss://board.example/v1/socket');
      assert.equal(headers.authorization, 'Bearer desktop');
      state.connections.push(this);
      queueMicrotask(() => this.onopen());
    }
    send(data) {
      const frame = JSON.parse(data);
      state.sent.push(frame);
      if (state.ack) this.reply({ seq: frame.seq, status: 200, data: { changedDays: 1, leftOut: [], signedIn: [] } });
    }
    reply(data) { this.onmessage({ data: JSON.stringify(data) }); }
    close() { this.readyState = 3; this.onclose(); }
  };
  const channel = createChannel('https://board.example', {
    direct: async () => state.direct, reserveOpen: () => true, published: () => state.notices++
  });
  t.after(() => {
    channel.disconnect();
    undici.WebSocket = original;
  });
  return { channel, state };
}

for (const enabled of [false, true]) test(`only identical HTTP board reads queued before dispatch share one request (socket ${enabled})`, async () => {
  const reads = [];
  const first = Promise.withResolvers();
  let probes = 0;
  const app = createLeaderboardService({
    url: 'https://board.example', credentials: { read: () => 'desktop' }, readState: () => null,
    socketDirect: enabled ? async () => { probes++; return false; } : undefined,
    fetch: async url => {
      reads.push(url);
      if (reads.length === 1) return first.promise;
      return Response.json({ version: 2 });
    }
  });
  const query = { period: 'month', sort: 'tokens' };
  const widget = app.board(query), dashboard = app.board(query);
  await settle();
  assert.equal(reads.length, 1);
  const newer = await Promise.all([app.board(query), app.board({ ...query, refresh: true }),
    app.board({ ...query, offset: 200 }), app.person(1)]);
  assert.equal(reads.length, 5);
  assert.equal(probes, 0);
  assert.equal(newer[0].version, 2);
  first.resolve(Response.json({ version: 1 }));
  for (const page of [widget, dashboard]) assert.equal((await page).version, 1);
  app.stop();
});

test('a dispatched upload with a lost reply is not replayed over HTTP', async t => {
  const { channel, state } = setup(t);
  const write = channel.upload(upload);
  await settle();
  assert.equal(state.sent.length, 1);
  state.connections[0].close();
  await assert.rejects(write, /upload interrupted/);
  assert.equal(await channel.upload(upload), undefined);
  assert.equal(state.connections.length, 1);
});

test('uploads reuse the connection and only a changed visible upload accepts one notice', async t => {
  const { channel, state } = setup(t);
  for (const [seq, notify, changedDays] of [[1, false, 1], [2, true, 0], [3, true, 1]]) {
    const write = channel.upload({ ...upload, notify });
    await settle();
    assert.equal(state.connections.length, 1);
    const [socket] = state.connections;
    socket.reply({ seq, status: 200, data: { changedDays } });
    assert.equal((await write).status, 200);
    for (const published of [5, seq, seq]) socket.reply({ published });
    assert.equal(state.notices, seq === 3 ? 1 : 0);
  }
  channel.disconnect();
  const retry = channel.upload(upload);
  await settle();
  state.connections[1].reply({ seq: 4, status: 429, retry: '60', data: { error: 'too_often' } });
  assert.equal((await retry).headers.get('retry-after'), '60');
  state.connections[0].reply({ published: 3 });
  assert.equal(state.notices, 1);
});

test('proxied uploads and large backfills stay on the original transport', async t => {
  const { channel, state } = setup(t);
  state.direct = false;
  assert.equal(await channel.upload(upload), undefined);
  state.direct = true;
  assert.equal(await channel.upload({ ...upload, body: 'x'.repeat(200000) }), undefined);
  assert.equal(state.connections.length, 0);
});

test('a proxy change or failed proxy check closes an existing direct connection', async t => {
  const { channel, state } = setup(t);
  state.ack = true;
  for (const failure of [false, new Error('proxy lookup failed')]) {
    state.direct = true;
    assert.ok((await channel.upload(upload)).ok);
    const socket = state.connections.at(-1);
    state.direct = failure && Promise.reject(failure);
    assert.equal(await channel.upload(upload), undefined);
    assert.equal(socket.readyState, 3);
  }
  assert.equal(state.sent.length, 2);
});

function desktop(t) {
  const { state } = setup(t);
  const source = deviceSource('local');
  state.ack = true;
  state.posts = 0;
  state.time = Date.UTC(2026, 11, 23, 12);
  state.member = { source, account: '1', excluded: [], sent: {}, lastUploadAt: 0 };
  let tokens = 1000;
  const start = () => {
    const service = createLeaderboardService({
      url: 'https://board.example', credentials: { read: () => 'desktop' },
      readState: () => structuredClone(state.member),
      writeState: next => { state.member = structuredClone(next); },
      socketDirect: async () => state.direct, now: () => state.time, random: () => 0,
      localDeviceId: () => 'local', loadDevices: async () => {
        if (state.loading) await state.loading;
        const usage = { tokens: tokens++, cost: 1, outputTokens: 10, cacheReadTokens: 50, unclassifiedTokens: 0 };
        const daily = [{ date: '2026-12-23', perClient: { codex: usage }, perModel: { 'gpt-5': usage } }];
        return [{ deviceId: 'local', historyAvailable: true, history: { daily } }];
      },
      fetch: async url => {
        if (url.endsWith('/v1/model-names')) return Response.json({ names: { 'gpt-5': 'GPT-5' } });
        assert.ok(url.endsWith('/v1/usage'));
        state.posts++;
        return Response.json({ changedDays: 1, leftOut: [], signedIn: [] });
      }
    });
    service.setViewing(true);
    t.after(() => service.stop());
    return service;
  };
  return { start, state };
}

test('stopping during collection does not turn a cancelled upload into a POST', async t => {
  const { start, state } = desktop(t);
  const app = start();
  const devices = Promise.withResolvers();
  state.loading = devices.promise;
  const checking = app.uploadSoon();
  await settle();
  app.stop();
  devices.resolve();
  await checking;
  assert.deepEqual([state.connections.length, state.posts, app.status().lastUploadAt], [0, 0, 0]);
});

test('cold opens survive restarts, warm sends are free and HTTP never waits for a refill', async t => {
  const { start, state } = desktop(t);
  const first = state.time;
  const refill = 12 * 3600_000;
  const send = async app => {
    await app.uploadSoon();
    assert.equal(app.status().error, '');
    assert.equal(app.status().lastUploadAt, state.time);
  };
  const app = start();
  await send(app);
  state.time += 300_000;
  app.disconnect();
  await send(app);
  state.time += 300_000;
  await send(app);
  assert.deepEqual([state.connections.length, state.sent.length, state.posts], [2, 3, 0]);
  app.stop();
  const restarted = start();
  state.time = first + refill - 61_000;
  await send(restarted);
  assert.deepEqual([state.connections.length, state.posts], [2, 1]);
  state.time += 61_000;
  await send(restarted);
  assert.deepEqual([state.connections.length, state.posts], [3, 1]);
  assert.equal(restarted.status().socketFullAt, undefined);
});

test('pausing during route resolution or a pending reply never replays over HTTP', async t => {
  const { start, state } = desktop(t);
  const app = start();
  const route = Promise.withResolvers();
  state.direct = route.promise;
  const checking = app.uploadSoon();
  await settle();
  app.setPaused(true);
  route.resolve(true);
  await checking;
  assert.equal(state.member.socketFullAt, undefined);
  assert.deepEqual([state.connections.length, state.posts, app.status().error], [0, 0, '']);
  state.ack = false;
  app.setPaused(false);
  const pending = app.uploadSoon();
  await settle();
  assert.equal(state.sent.length, 1);
  app.setPaused(true);
  await pending;
  assert.equal(state.connections[0].readyState, 3);
  assert.deepEqual([state.posts, app.status().lastUploadAt, app.status().error], [0, 0, '']);
  assert.equal(state.member.sent[state.member.source]['2026-12-23'], '?');
});
