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
  assert.equal(forwarded.headers.get('x-account'), '');
  assert.equal(forwarded.headers.get('x-network'), await sha256('192.0.2.4'));
  assert.equal(forwarded.headers.has('cf-connecting-ip'), false);
  const spoofed = await worker.fetch(new Request(ORIGIN + '/v1/me', {
    headers: { 'x-key-hash': await sha256(key), 'x-account': '1' }
  }), service.env);
  assert.equal(spoofed.status, 401);
  assert.ok((await service.db.prepare('SELECT choice FROM keys').first()).choice);
  assert.equal((await service.call('GET', '/v1/me', { key })).status, 200);
  assert.equal((await upgrade(key)).status, 200);
  assert.equal(forwarded.headers.get('x-account'), '1');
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
      readyState: 1, deserializeAttachment: () => ({ network, hash, account_id: 1 }),
      close(code) { closed = code; },
      send(value) { reply = JSON.parse(value); }
    }, body ? 'usage ' + JSON.stringify(body) : 'me');
    return { ...reply, data: JSON.parse(reply.text) };
  };
  const body = {
    offset: 480, sources: [{ id: device('a'), days: [day('2026-12-23', { codex: 1000 }, { 'gpt-6.1-sol': 1000 })] }]
  };
  const before = service.db.roundTrips;
  const uploaded = await send(body);
  assert.equal(uploaded.data.changedDays, 1);
  assert.equal(service.db.roundTrips - before, 2, 'one validated read and one write');
  const me = await send();
  assert.equal(service.db.roundTrips - before, 3, 'account and current key are read together');
  assert.deepEqual(me.data, (await service.call('GET', '/v1/me', { key })).body);
  service.env.LIMITER = { limit: async ({ key }) => ({ success: key !== network }) };
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.retry, '60');
  delete service.env.LIMITER;
  await service.call('DELETE', '/v1/token', { key });
  assert.equal((await send()).status, 401);
  assert.equal(closed, 1008);
  const written = service.db.written.rows;
  assert.equal((await send(body)).status, 401);
  assert.equal(service.db.written.rows, written);
});

test('a socket without an active account still applies a pending choice on first private use', async t => {
  const { DesktopSessions } = await load('index.js');
  const { sha256 } = await load('http.js');
  const service = await createService(t);
  const key = await service.token(1, 'Ann', device('a'));
  const hash = await sha256(key);
  const session = new DesktopSessions({}, service.env);
  let reply;
  const socket = {
    readyState: 1, deserializeAttachment: () => ({ network: 'net', hash }),
    send(value) { reply = JSON.parse(value); }
  };
  await session.webSocketMessage(socket, 'me');
  assert.equal(reply.status, 200);
  assert.equal((await service.db.prepare('SELECT choice FROM keys').first()).choice, '');
  assert.deepEqual(JSON.parse(reply.text), (await service.call('GET', '/v1/me', { key })).body);
});

test('only ranking paths are allowed alongside private account checks and uploads', async () => {
  const { DesktopSessions } = await load('index.js');
  const session = new DesktopSessions({}, {});
  for (const [frame, expected] of [
    [new Uint8Array(2), 1008], ['usage ' + 'x'.repeat(192 * 1024 + 1), 1009],
    ['me {}', 1008], ['/v1/me', 1008], ['/v1/profiles/1/../../me', 1008], ['/v1/board/../me', 1008],
    ['/v1/board?x=' + 'x'.repeat(8192), 1009], ['//example.com/v1/board', 1008], ['/v1/token', 1008], ['DELETE /v1/token', 1008], ['{"key":"other"}', 1008]
  ]) {
    let code;
    await session.webSocketMessage({ close(value) { code = value; } }, frame);
    assert.equal(code, expected);
  }
});

test('ranking messages match the HTTP publications, cache policy, errors and network limit', async t => {
  const { DesktopSessions } = await load('index.js');
  const service = await createService(t);
  const key = await service.join(1, 'Ann', device('a'));
  await service.call('POST', '/v1/usage', { key, body: {
    offset: 480, sources: [{ id: device('a'), days: [day('2026-12-23', { codex: 1000 }, { 'gpt-6.1-sol': 1000 })] }]
  } });
  await service.rebuild();
  const session = new DesktopSessions({}, service.env);
  const read = async path => {
    let reply;
    await session.webSocketMessage({
      readyState: 1, deserializeAttachment: () => ({ network: 'net', hash: 'revoked' }),
      send(value) { reply = JSON.parse(value); }
    }, path);
    return reply;
  };
  for (const path of ['/v1/board?around=1', '/v1/board?near=2', '/v1/people?ids=1', '/v1/profiles/1?refresh=1']) {
    const http = await service.call('GET', path);
    const reply = await read(path);
    assert.equal(reply.status, path.includes('near=2') ? 404 : 200);
    assert.deepEqual(JSON.parse(reply.text), http.body);
    assert.equal(reply.control, http.headers.get('cache-control'));
  }
  service.env.LIMITER = { limit: async ({ key }) => ({ success: key !== 'net' }) };
  assert.equal((await read('/v1/board')).status, 429);
});
