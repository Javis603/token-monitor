'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ORIGIN, createService, day, device, load } = require('../helpers/leaderboard');

test('the upgrade authenticates without activating a pending key or forwarding its secret', async t => {
  const { default: worker } = await load('index.js');
  const service = await createService(t);
  const key = await service.token(1, 'Ann', device('a'));
  const upgrade = token => worker.fetch(new Request(ORIGIN + '/v1/session', {
    headers: { upgrade: 'websocket', authorization: 'Bearer ' + token, 'cf-connecting-ip': '192.0.2.4' }
  }), service.env);
  let forwarded;
  service.env.LIMITER = { limit: async () => ({ success: true }) };
  service.env.SESSIONS = { getByName: () => ({ fetch(url, init) { forwarded = new Request(url, init); return new Response(); } }) };
  assert.equal((await upgrade('bad-key')).status, 401);
  assert.equal(forwarded, undefined);
  assert.equal((await upgrade(key)).status, 200);
  assert.equal(forwarded.headers.has('authorization'), false);
  const { sha256 } = await load('http.js');
  assert.equal(forwarded.headers.get('x-key-hash'), await sha256(key));
  assert.equal(forwarded.headers.get('x-network'), await sha256('192.0.2.4'));
  assert.equal(forwarded.headers.has('cf-connecting-ip'), false);
  const spoofed = await worker.fetch(new Request(ORIGIN + '/v1/me', {
    headers: { 'x-key-hash': await sha256(key) }
  }), service.env);
  assert.equal(spoofed.status, 401);
  assert.ok((await service.db.prepare('SELECT choice FROM keys').first()).choice);
  service.env.LIMITER.limit = async () => ({ success: false });
  assert.equal((await upgrade(key)).status, 429);
});

test('a session uses the HTTP upload, ranking, revocation and rate-limit rules on each message', async t => {
  const { DesktopSessions } = await load('index.js');
  const service = await createService(t);
  const key = await service.join(1, 'Ann', device('a'));
  const session = new DesktopSessions({}, service.env);
  const { sha256 } = await load('http.js');
  const hash = await sha256(key);
  const network = await sha256('192.0.2.4');
  let seq = 0;
  const send = async (path, body) => {
    let reply;
    await session.webSocketMessage({
      readyState: 1, deserializeAttachment: () => ({ network, hash }),
      send(value) { reply = JSON.parse(value); }
    }, JSON.stringify({ seq: ++seq, path, body: JSON.stringify(body) }));
    assert.equal(reply.seq, seq);
    return { ...reply, data: JSON.parse(reply.text) };
  };
  const uploaded = await send('/v1/usage', {
    offset: 480, sources: [{ id: device('a'), days: [day('2026-12-23', { codex: 1000 }, { 'gpt-6.1-sol': 1000 })] }]
  });
  assert.equal(uploaded.data.changedDays, 1);
  await service.rebuild();
  const path = '/v1/board?period=month&around=1';
  const board = await send(path);
  assert.equal(board.status, 200);
  assert.equal(board.data.rows[0].rank, 1);
  assert.deepEqual(board.data, (await service.call('GET', path)).body);
  assert.equal((await send(path + '&refresh=1')).control, 'no-store');
  assert.equal((await send('/v1/me')).status, 200);
  await service.call('DELETE', '/v1/token', { key });
  assert.equal((await send('/v1/me')).status, 401);
  service.env.LIMITER = { limit: async ({ key }) => ({ success: key !== network }) };
  assert.equal((await send(path)).status, 429);
});

test('frames cannot call account mutations, arbitrary paths or inject headers', async () => {
  const { DesktopSessions } = await load('index.js');
  const session = new DesktopSessions({}, {});
  for (const [frame, expected] of [
    ['{', 1007], ['x'.repeat(512 * 1024 + 1), 1009],
    ...[{ path: '/v1/me', key: 'another' }, { path: '/v1/token' }, { path: '/v1/me', key: 'abc', body: '{}' }, { path: '/v1/usage' },
      { path: '//example.org' }, { path: '/v1/board/../me' }, { path: '/v1/me', key: 'a\nb' }
    ].map(message => [JSON.stringify({ seq: 1, ...message }), 1008])
  ]) {
    let code;
    await session.webSocketMessage({ close(value) { code = value; } }, frame);
    assert.equal(code, expected);
  }
});
