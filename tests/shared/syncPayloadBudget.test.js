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

test('steady-state delta uploads avoid re-parsing the full body and survive in-flight mutations', async (t) => {
  const upload = createSyncPayloadUploader();
  const url = 'https://hub.invalid/api/ingest';
  const sessions = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [
    `codex:s-${i}`, { client: 'codex', sessionId: `s-${i}`, totalTokens: 100 + i }
  ]));
  const summary = {
    deviceId: 'delta-mem',
    today: { totalTokens: 12000, sessions: { ...sessions } },
    month: { totalTokens: 12000, sessions: { ...sessions } },
    allTime: { totalTokens: 12000 }
  };
  let rev = 0;
  /** @type {any} */
  let serverDoc = null;
  /** @param {string} target @param {{ body: string }} request */
  const hub = async (target, request) => {
    rev += 1;
    if (target.endsWith('/delta')) {
      const { patch } = JSON.parse(request.body);
      serverDoc = applyStatsPatch(serverDoc, patch);
    } else {
      serverDoc = JSON.parse(request.body);
    }
    // Mutate caller input while the delta request is in flight on tick 2.
    if (rev === 2) summary.today.sessions['codex:s-0'].totalTokens = 999;
    return Response.json({ ok: true, deviceId: 'delta-mem', upload: { version: 1, revision: `r${rev}` } });
  };

  await upload(hub, url, { summary });
  const parseSpy = t.mock.method(JSON, 'parse');
  summary.today.sessions['codex:s-0'] = { client: 'codex', sessionId: 's-0', totalTokens: 150 };
  await upload(hub, url, { summary });
  // Only the small delta envelope (plus mock hub JSON.parse) is parsed, never the full body.
  const fullBodyLen = serializeSyncPayload(summary).body.length;
  assert.equal(parseSpy.mock.calls.some(call => String(call.arguments[0]).length >= fullBodyLen / 2), false);
  assert.equal(serverDoc.today.sessions['codex:s-0'].totalTokens, 150);

  // Tick 3 must diff against the exact acknowledged tick-2 baseline (150 -> 999).
  await upload(hub, url, { summary });
  assert.equal(serverDoc.today.sessions['codex:s-0'].totalTokens, 999);
});

test('delta uploads with exotic toJSON values fall back cleanly to full wire parsing', async () => {
  const upload = createSyncPayloadUploader();
  const url = 'https://hub.invalid/api/ingest';
  /** @type {any} */
  let serverDoc = null;
  let rev = 0;
  /** @type {{ target: string, patch?: any[] }[]} */
  const requests = [];
  /** @param {string} target @param {{ body: string }} request */
  const hub = async (target, request) => {
    rev += 1;
    if (target.endsWith('/delta')) {
      const parsed = JSON.parse(request.body);
      requests.push({ target, patch: parsed.patch });
      serverDoc = applyStatsPatch(serverDoc, parsed.patch);
    } else {
      requests.push({ target });
      serverDoc = JSON.parse(request.body);
    }
    return Response.json({ ok: true, deviceId: 'exotic', upload: { version: 1, revision: `r${rev}` } });
  };
  const base = { deviceId: 'exotic', updatedAt: new Date('2026-10-31T10:00:00.000Z'), padding: 'x'.repeat(2048) };
  await upload(hub, url, { summary: base });
  const next = { ...base, updatedAt: new Date('2026-10-31T10:01:00.000Z') };
  await upload(hub, url, { summary: next });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].target.endsWith('/delta'), true);
  assert.deepEqual(requests[1].patch, [
    { op: 'replace', path: '/updatedAt', value: '2026-10-31T10:01:00.000Z' }
  ]);
  assert.equal(serverDoc.updatedAt, '2026-10-31T10:01:00.000Z');
});

test('legacy Hub responses without delta capability skip full-body JSON.parse', async (t) => {
  const upload = createSyncPayloadUploader();
  const url = 'https://hub.invalid/api/ingest';
  const summary = {
    deviceId: 'legacy-hub',
    updatedAt: '2026-10-31T10:00:00.000Z',
    today: { totalTokens: 100, sessions: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`codex:s-${i}`, { client: 'codex', sessionId: `s-${i}`, totalTokens: 10 + i }])) },
    history: { daily: [{ date: '2026-10-31', tokens: 100, cost: 0 }] }
  };
  const fullBodyLen = serializeSyncPayload(summary).body.length;
  const parseSpy = t.mock.method(JSON, 'parse');
  const legacyHub = async () => Response.json({ ok: true, deviceId: 'legacy-hub' });

  await upload(legacyHub, url, { summary });
  await upload(legacyHub, url, { summary: { ...summary, updatedAt: '2026-10-31T10:01:00.000Z' } });
  assert.equal(parseSpy.mock.calls.some(call => String(call.arguments[0]).length >= fullBodyLen / 2), false);
});

test('413 reduced retry diffs against the frozen pre-drain snapshot when caller mutates during drain', async () => {
  const upload = createSyncPayloadUploader();
  const url = 'https://hub.invalid/api/ingest';
  /** @type {any} */
  let serverDoc = null;
  let rev = 0;
  let sent413 = false;
  let retryTarget = '';
  /** @param {string} tag @param {number} count */
  const makeThroughput = (tag, count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [
    `model-${tag}-${i}`, { tokensPerSecond: 10 + i, sampleCount: 3 }
  ]));
  const sharedSessions = () => Object.fromEntries(Array.from({ length: 150 }, (_, i) => [
    `codex:s-${i}`, { client: 'codex', sessionId: `s-${i}`, totalTokens: 100 + i }
  ]));
  /** @param {string} tag @param {number} dailyTokens @param {number} modelCount */
  const makeSummary = (tag, dailyTokens, modelCount) => ({
    deviceId: 'retry-snap',
    updatedAt: `2026-10-31T10:00:0${tag === 'a' ? '0' : '1'}.000Z`,
    today: { totalTokens: 100, sessions: sharedSessions(), modelThroughput: makeThroughput(tag, modelCount) },
    history: {
      daily: [{ date: '2026-10-31', tokens: dailyTokens, cost: 0 }]
    }
  });

  // Establish a delta baseline first.
  const firstSummary = makeSummary('a', 100, 2);
  /** @param {string} target @param {{ body: string }} request */
  const initialHub = async (target, request) => {
    rev += 1;
    serverDoc = JSON.parse(request.body);
    return Response.json({ ok: true, deviceId: 'retry-snap', upload: { version: 1, revision: `r${rev}` } });
  };
  await upload(initialHub, url, { summary: firstSummary });

  // Second upload adds a large modelThroughput map (and updates history.daily[0]) so the
  // initial attempt's delta is larger than the full body and posts directly to /api/ingest
  // without clearing deltaBaseline. On 413, omitting modelThroughput makes the reduced
  // retry take /delta; mutating history.daily during drain must not leak into that delta.
  const secondSummary = makeSummary('b', 200, 600);
  /** @param {string} target @param {{ body: string }} request */
  const retryHub = async (target, request) => {
    if (!sent413) {
      sent413 = true;
      assert.equal(target.endsWith('/delta'), false);
      return /** @type {any} */ ({
        status: 413,
        ok: false,
        async arrayBuffer() {
          secondSummary.history.daily[0].tokens = 999999;
          return new ArrayBuffer(0);
        }
      });
    }
    retryTarget = target;
    rev += 1;
    if (target.endsWith('/delta')) serverDoc = applyStatsPatch(serverDoc, JSON.parse(request.body).patch);
    else serverDoc = JSON.parse(request.body);
    return Response.json({ ok: true, deviceId: 'retry-snap', upload: { version: 1, revision: `r${rev}` } });
  };

  await upload(retryHub, url, { summary: secondSummary });
  assert.equal(sent413, true);
  assert.equal(retryTarget.endsWith('/delta'), true);
  assert.equal(serverDoc.history.daily[0].tokens, 200);
});

test('legacy Hub history key reflects the pre-mutation serialized body, including 413 reduced retries', async (t) => {
  const upload = createSyncPayloadUploader();
  const url = 'https://hub.invalid/api/ingest';
  const summary = {
    deviceId: 'legacy-hist',
    updatedAt: '2026-10-31T10:00:00.000Z',
    today: { totalTokens: 100, sessions: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`codex:s-${i}`, { client: 'codex', sessionId: `s-${i}`, totalTokens: 10 + i }])) },
    history: { daily: [{ date: '2026-10-31', tokens: 100, cost: 0, inputTokens: 60, outputTokens: 40 }] }
  };
  const fullBodyLen = serializeSyncPayload(summary).body.length;
  const parseSpy = t.mock.method(JSON, 'parse');

  /** @type {string[]} */
  const bodies = [];
  let attempt = 0;
  /** @param {string} _target @param {{ body: string }} request */
  const legacyHub = async (_target, request) => {
    attempt += 1;
    bodies.push(request.body);
    // Attempt 1: mutate live history while full POST is in flight.
    if (attempt === 1) {
      summary.history.daily[0].tokens = 150;
      return Response.json({ ok: true, deviceId: 'legacy-hist' });
    }
    // Attempt 2: return 413 so postSyncPayload retries with tokenComponents stripped;
    // mutate live history during 413 drain as well.
    if (attempt === 2) {
      return /** @type {any} */ ({
        status: 413,
        ok: false,
        async arrayBuffer() {
          summary.history.daily[0].tokens = 250;
          return new ArrayBuffer(0);
        }
      });
    }
    return Response.json({ ok: true, deviceId: 'legacy-hist' });
  };

  // Upload 1 sends tokens=100; in-flight mutation changes caller to 150.
  await upload(legacyHub, url, { summary });
  // Upload 2 must NOT omit history (stored key is for 100, caller now has 150).
  // Attempt 2 returns 413; reduced retry (attempt 3) sends tokens=150 without tokenComponents.
  await upload(legacyHub, url, { summary: { ...summary, updatedAt: '2026-10-31T10:01:00.000Z' } });
  // Upload 3 has caller tokens=250 (and tokenComponents); must NOT omit history because
  // the acknowledged key came from the stripped 413 retry snapshot (tokens=150).
  await upload(legacyHub, url, { summary: { ...summary, updatedAt: '2026-10-31T10:02:00.000Z' } });

  // Zero full-body parses occurred across all legacy uploads & 413 retry.
  assert.equal(parseSpy.mock.calls.some(call => String(call.arguments[0]).length >= fullBodyLen / 2), false);
  assert.equal(bodies.length, 4);
  const sentOnUpload2 = JSON.parse(bodies[1]);
  const sentOnRetry = JSON.parse(bodies[2]);
  const sentOnUpload3 = JSON.parse(bodies[3]);
  assert.equal(sentOnUpload2.history.daily[0].tokens, 150);
  assert.equal(sentOnUpload2.history.daily[0].outputTokens, 40);
  assert.equal(sentOnRetry.history.daily[0].tokens, 150);
  assert.equal(sentOnRetry.history.daily[0].outputTokens, undefined);
  assert.equal(sentOnUpload3.history.daily[0].tokens, 250);
});
