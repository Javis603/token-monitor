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
  service.env.SESSIONS = { getByName(id, hints) {
    assert.equal(id, '1');
    assert.equal(hints.locationHint, 'apac');
    return { fetch(url, init) { forwarded = new Request(url, init); return new Response(); } };
  } };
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

test('a session uses the HTTP upload, account, revocation and rate-limit rules on each message', async t => {
  const { DesktopSessions } = await load('index.js');
  const service = await createService(t);
  const key = await service.join(1, 'Ann', device('a'));
  const session = new DesktopSessions({}, service.env);
  const { sha256 } = await load('http.js');
  const hash = await sha256(key);
  const network = await sha256('192.0.2.4');
  let closed;
  const send = async body => {
    let reply;
    await session.webSocketMessage({
      readyState: 1, deserializeAttachment: () => ({ network, hash }),
      close(code) { closed = code; },
      send(value) { reply = JSON.parse(value); }
    }, body ? 'usage ' + JSON.stringify(body) : 'me');
    return { ...reply, data: JSON.parse(reply.text) };
  };
  const uploaded = await send({
    offset: 480, sources: [{ id: device('a'), days: [day('2026-12-23', { codex: 1000 }, { 'gpt-6.1-sol': 1000 })] }]
  });
  assert.equal(uploaded.data.changedDays, 1);
  assert.deepEqual((await send()).data, (await service.call('GET', '/v1/me', { key })).body);
  service.env.LIMITER = { limit: async ({ key }) => ({ success: key !== network }) };
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.retry, '60');
  delete service.env.LIMITER;
  await service.call('DELETE', '/v1/token', { key });
  assert.equal((await send()).status, 401);
  assert.equal(closed, 1008);
});

test('socket frames cannot choose paths, change identity or modify account settings', async () => {
  const { DesktopSessions } = await load('index.js');
  const session = new DesktopSessions({}, {});
  for (const [frame, expected] of [
    [new Uint8Array(2), 1008], ['usage ' + 'x'.repeat(192 * 1024 + 1), 1009],
    ['me {}', 1008], ['/v1/board', 1008], ['DELETE /v1/token', 1008], ['{"key":"other"}', 1008]
  ]) {
    let code;
    await session.webSocketMessage({ close(value) { code = value; } }, frame);
    assert.equal(code, expected);
  }
});
