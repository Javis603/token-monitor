// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSyncPayloadUploader, serializeSyncPayload } = require('../../src/shared/syncPayload');
const { applyStatsPatch } = require('../../src/shared/hubDelta');

test('month fitting keeps the longest exact UTF-8 prefix across omission digit boundaries', () => {
  const sessions = Object.fromEntries(Array.from({ length: 112 }, (_, i) => [
    `鍵"\\\n${i}`, { totalTokens: 112 - i, title: '會話 🚀', extra: 'x'.repeat(80) }
  ]));
  const summary = { deviceId: 'test', month: { sessions } };
  const options = { syncSessionTitles: true };
  const { payload } = serializeSyncPayload(summary, options);
  const rows = Object.entries(payload.month.sessions);
  /** @param {number} count */
  const body = count => JSON.stringify({
    ...payload, month: { sessions: Object.fromEntries(rows.slice(0, count)) },
    ...(count < rows.length ? { sessionDetailsOmitted: { month: rows.length - count } } : {})
  });
  for (const count of [1, 12, 13, 102, 103, 111, 112]) {
    const maxBytes = Buffer.byteLength(body(count));
    assert.equal(serializeSyncPayload(summary, { ...options, maxBytes }).body, body(count));
    assert.equal(serializeSyncPayload(summary, { ...options, maxBytes: maxBytes - 1 }).body, body(count - 1));
  }
});

test('oversize fitting does not repeatedly encode every retained row', () => {
  let visits = 0;
  const sessions = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [
    String(i), { totalTokens: 512 - i, models: { toJSON() { visits++; return { test: 1 }; } } }
  ]));
  const result = serializeSyncPayload({ month: { sessions } }, { maxBytes: 16000 });
  assert.ok(result.bytes <= 16000 && result.payload.sessionDetailsOmitted.month > 0);
  assert.ok(visits <= 4 * 512, `encoded ${visits} rows`);
});

test('the next delta uses exactly the acknowledged body even when the input changes in flight', async () => {
  const upload = createSyncPayloadUploader();
  const summary = { deviceId: 'test', today: { clients: { codex: 10 } }, padding: 'x'.repeat(1024) };
  const url = 'https://hub.invalid/api/ingest';
  const baseline = serializeSyncPayload(summary).body;
  const ack = () => Response.json({ ok: true, deviceId: 'test', upload: { version: 1, revision: 'r1' } });
  await upload(async () => {
    summary.today.clients.codex = 11;
    return ack();
  }, url, { summary });
  /** @param {string} target @param {{body: string}} request */
  async function next(target, request) {
    assert.equal(target, url + '/delta');
    const applied = applyStatsPatch(JSON.parse(baseline), JSON.parse(request.body).patch);
    assert.deepEqual(applied, JSON.parse(serializeSyncPayload(summary).body));
    return ack();
  }
  await upload(next, url, { summary });
});
