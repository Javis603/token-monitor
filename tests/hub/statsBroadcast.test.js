'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const usage = require('../../src/shared/usage');
const { fixedRangeUploadPages } = require('../../src/shared/fixedRangeClient');
const { projectPageUpload, projectUploadPages } = require('../../src/shared/projectPageClient');

const aggregateDevices = usage.aggregateDevices;
let aggregations = 0;
usage.aggregateDevices = (...args) => { aggregations++; return aggregateDevices(...args); };
const { createHub } = require('../../src/hub/server');
usage.aggregateDevices = aggregateDevices;

function open(context, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-stats-broadcast-'));
  const hub = createHub({ port: 0, host: '127.0.0.1', secret: 'fixture', dataFile: path.join(dir, 'hub.sqlite'), ...options });
  context.after(async () => {
    await hub.stop();
    fs.rmSync(dir, { recursive: true });
  });
  return hub;
}

function usageRecord(tokens = 7) {
  const window = { start: '2026-11-19', end: '2026-11-25' };
  const period = {
    totalTokens: tokens,
    sessions: { 'codex:one': { client: 'codex', sessionId: 'one', totalTokens: tokens } },
    projects: { app: { label: 'app', tokens } }
  };
  return {
    deviceId: 'local', updatedAt: new Date(Date.parse('2026-11-25T01:00:00.000Z') + tokens).toISOString(),
    periodWindows: { today: { key: window.end, endsAt: '2026-11-26T00:00:00.000Z' }, timeZone: 'UTC' },
    today: period, month: period, allTime: period,
    nativeRanges: { last7: period }, nativeRangeWindows: { last7: window }
  };
}

function publishRanges(hub, record) {
  for (const page of fixedRangeUploadPages(record)) assert.equal(hub.acceptFixedRange(record.deviceId, page).status, 200);
}

// The same three commits the desktop Host makes for one local usage update.
function publishUsage(hub, record) {
  const { nativeRanges: _ranges, nativeRangeWindows: _windows, ...payload } = record;
  const projects = projectPageUpload(record);
  hub.ingest({
    ...payload, allTime: { ...payload.allTime, projects: undefined },
    allTimeProjectsOmitted: true, allTimeProjectsRevision: projects.revision
  });
  for (const page of projectUploadPages(projects)) assert.equal(hub.acceptProjectPage(record.deviceId, page).status, 200);
  publishRanges(hub, record);
}

async function openStream(hub) {
  await hub.start();
  const response = await fetch(`http://127.0.0.1:${hub.server.address().port}/api/stats/stream`, {
    headers: { authorization: 'Bearer fixture' }
  });
  const reader = response.body.getReader();
  await reader.read();
  return reader;
}

test('one usage update aggregates stats once for listeners and streams', async context => {
  const hub = open(context);
  const reader = await openStream(hub);
  const events = [];
  const delivered = new Promise(resolve => hub.onStats((stats, reason) => {
    events.push({ stats, reason });
    resolve();
  }));
  aggregations = 0;
  publishUsage(hub, usageRecord());
  await delivered;
  const frame = new TextDecoder().decode((await reader.read()).value);
  await delay(150);
  assert.equal(aggregations, 1);
  assert.match(frame, /"reason":"ingest"/);
  assert.deepEqual(events.map(event => event.reason), ['ingest']);
  assert.ok(events[0].stats.fixedRangeRevisions.local);
  assert.ok(events[0].stats.allTimeProjectRevisions.local);
  await reader.cancel();
});

test('queued listener updates keep their reason and yield to immediate broadcasts', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const hub = open(context);
  const record = usageRecord();
  const events = [];
  hub.onStats((stats, reason) => events.push([reason, stats.periods.allTime.totalTokens]));
  hub.ingest(record);
  context.mock.timers.tick(99);
  assert.deepEqual(events, []);
  context.mock.timers.tick(1);
  publishRanges(hub, record);
  context.mock.timers.tick(100);
  publishRanges(hub, record);
  hub.ingest(usageRecord(9));
  context.mock.timers.tick(100);
  hub.ingest(usageRecord(11));
  hub.setSubscriptions([], '');
  context.mock.timers.tick(100);
  assert.deepEqual(events, [['ingest', 7], ['fixed-ranges', 7], ['ingest', 9], ['subscriptions', 11]]);
});

test('stop cancels a queued listener update', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const hub = open(context);
  let calls = 0;
  hub.onStats(() => calls++);
  hub.ingest(usageRecord());
  await hub.stop();
  context.mock.timers.tick(1000);
  assert.equal(calls, 0);
});

test('closing the last stream keeps an update queued for listeners', async context => {
  const hub = open(context, { broadcastDelayMs: 300 });
  const reader = await openStream(hub);
  const reasons = [];
  hub.onStats((_stats, reason) => reasons.push(reason));
  hub.ingest(usageRecord());
  await reader.cancel();
  await delay(450);
  assert.deepEqual(reasons, ['ingest']);
});
