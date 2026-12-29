'use strict';

const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const test = require('node:test');
const { createService, day, device, load } = require('../helpers/leaderboard');

test('a warm publication visits only pending sockets and a new room restores them after hibernation', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== 'cloudflare:workers') return next(specifier, context);
      return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' };
    }
  });
  t.after(() => hooks.deregister());
  const { RankingRoom } = await load('room.js');
  const service = await createService(t);
  const source = device('a');
  const key = await service.join(1, 'ann', source);
  const sent = [];
  const client = {
    readyState: 1,
    attachment: { ip: '192.0.2.1' },
    serializeAttachment(value) { this.attachment = value; },
    deserializeAttachment() { return this.attachment; },
    send(frame) { sent.push(JSON.parse(frame)); }
  };
  let idleReads = 0;
  const idle = { readyState: 1, deserializeAttachment() { idleReads++; return {}; } };
  const sockets = [...Array(9999).fill(idle), client];
  const ctx = { getWebSockets: () => sockets };
  const wake = () => Object.assign(new RankingRoom(), { ctx, env: service.env });
  let room = wake();
  async function upload(seq) {
    const tokens = 1000 * seq;
    const days = [day('2026-12-23', { codex: tokens }, { 'gpt-6.1-sol': tokens })];
    const body = JSON.stringify({ offset: 480, sources: [{ id: source, days }] });
    await room.webSocketMessage(client, JSON.stringify({ seq, key, body, notify: true }));
    assert.equal(sent.shift().data.changedDays, 1);
  }

  await room.publish();
  await upload(1);
  // A same-timestamp completion may have missed this scan.
  await room.publish();
  assert.deepEqual(sent, []);
  service.advance(60);
  await room.publish();
  assert.deepEqual(sent.splice(0), [{ published: 1 }]);
  assert.equal(idleReads, 9999, 'a warm room must skip idle desktops');

  await upload(2);
  room = wake();
  service.advance(60);
  await room.publish();
  await room.publish();
  assert.deepEqual(sent.splice(0), [{ published: 2 }]);
  assert.equal(idleReads, 2 * 9999);

  await upload(3);
  service.advance(60);
  client.readyState = 2;
  client.deserializeAttachment = () => assert.fail('read a closing socket');
  await room.publish();
  assert.deepEqual(sent, []);
});
