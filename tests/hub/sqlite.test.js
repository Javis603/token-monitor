'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { spawnSync } = require('node:child_process');
const { createHub } = require('../../src/hub/server');

function fixture(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-hub-sqlite-'));
  const dataFile = path.join(dir, 'devices.sqlite');
  const legacyFile = path.join(dir, 'devices.json');
  const hubs = new Set();
  context.after(async () => {
    for (const hub of hubs) await hub.stop();
    fs.rmSync(dir, { recursive: true });
  });
  function open(options = {}) {
    const hub = createHub({ port: 0, dataFile, legacyFile, ...options });
    hubs.add(hub);
    return hub;
  }
  return { dataFile, legacyFile, open };
}

test('SQLite imports a JSON Hub once and preserves history, settings and device removal across restarts', async context => {
  const { open, legacyFile, dataFile } = fixture(context);
  const old = open({ dataFile: legacyFile });
  old.ingest({ deviceId: 'a', today: { totalTokens: 7 }, history: { daily: [{ date: '2026-11-21', tokens: 7 }] } });
  old.ingest({ deviceId: '__proto__', today: { totalTokens: 4 } });
  const subscriptions = old.setSubscriptions([], '');
  const before = old.getDevices();
  await old.stop();
  const hub = open();
  assert.deepEqual(hub.getDevices(), JSON.parse(JSON.stringify(before)));
  assert.deepEqual(hub.getSubscriptions(), subscriptions);
  assert.ok(fs.existsSync(legacyFile + '.bak'));
  assert.equal(fs.existsSync(legacyFile), false);
  assert.equal(fs.readFileSync(dataFile).subarray(0, 15).toString(), 'SQLite format 3');
  hub.deleteDevice('a');
  await hub.stop();
  const reopened = open();
  assert.deepEqual(reopened.getDevices().map(device => device.deviceId), ['__proto__']);
});

test('invalid legacy data cannot silently become an empty database', context => {
  const { legacyFile, open } = fixture(context);
  for (const input of ['{', 'null', '{"version":9,"devices":{}}', '{"devices":[]}']) {
    fs.writeFileSync(legacyFile, input);
    assert.throws(() => open());
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), input);
  }
});

test('live ingests do not rewrite unchanged session detail or other devices', async context => {
  const { open, dataFile } = fixture(context);
  const hub = open();
  const sessions = Object.fromEntries(Array.from({ length: 1800 }, (_, index) =>
    ['codex:' + index, { client: 'codex', sessionId: String(index), totalTokens: 1 }]));
  hub.ingest({ deviceId: 'large', month: { totalTokens: 1800, sessions } });
  const db = new DatabaseSync(dataFile);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    sessions['codex:1'].totalTokens++;
    hub.ingest({ deviceId: 'large', month: { totalTokens: 1801, sessions } });
    hub.ingest({ deviceId: 'other', today: { totalTokens: 1 } });
    assert.ok(fs.statSync(dataFile + '-wal').size < 128 * 1024);
  } finally { db.close(); }
  await hub.stop();
  const reopened = open();
  assert.equal(reopened.getDevices()[0].periods.month.sessions['codex:1'].totalTokens, 2);
  assert.equal(reopened.getDevices()[0].periods.month.sessions['codex:1799'].totalTokens, 1);
});

test('failed SQLite commits leave live state and persisted rows at the previous version', async context => {
  const { open, dataFile } = fixture(context);
  const hub = open();
  hub.ingest({ deviceId: 'a', today: { totalTokens: 3 } });
  const db = new DatabaseSync(dataFile);
  try {
    db.exec('BEGIN IMMEDIATE');
    assert.throws(() => hub.ingest({ deviceId: 'a', today: { totalTokens: 9 } }), /locked/);
    assert.equal(hub.getDevices()[0].periods.today.totalTokens, 3);
    assert.throws(() => hub.deleteDevice('a'), /locked/);
    assert.equal(hub.getDevices().length, 1);
  } finally { db.close(); }
  await hub.stop();
  assert.equal(open().getDevices()[0].periods.today.totalTokens, 3);
});

test('an acknowledged SQLite upload survives abrupt process exit without stop or checkpoint', context => {
  const { dataFile, open } = fixture(context);
  const child = spawnSync(process.execPath, ['-e', `
    const { createHub } = require(process.argv[1]);
    const hub = createHub({ dataFile: process.argv[2] });
    hub.ingest({ deviceId: 'durable', today: { totalTokens: 17 } });
    process.exit(0);
  `, require.resolve('../../src/hub/server'), dataFile], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(open().getDevices()[0].periods.today.totalTokens, 17);
});

test('migration redacts the rollback copy, preserves active consent and never resurrects revoked titles', async context => {
  const { open, legacyFile } = fixture(context);
  const previous = open({ dataFile: legacyFile, syncSessionTitles: true });
  const policy = previous.setSyncTitlePolicy('one', true);
  previous.ingest({ deviceId: 'one', sessionTitleSyncGeneration: policy.generation,
    today: { sessions: { 'codex:a': { client: 'codex', sessionId: 'a', title: 'Sensitive session' } } } });
  await previous.stop();
  const hub = open({ syncSessionTitles: true, persistIntervalMs: 300000 });
  assert.doesNotMatch(fs.readFileSync(legacyFile + '.bak', 'utf8'), /Sensitive session/);
  assert.equal(hub.getDevices()[0].periods.today.sessions['codex:a'].title, 'Sensitive session');
  hub.ingest({ deviceId: 'two', today: { totalTokens: 3 } });
  hub.setSyncSettings('customPricing', { baseRevision: 0, value: [] });
  const reader = open({ syncSessionTitles: true });
  assert.equal(reader.getSyncSettings('customPricing').revision, 1);
  assert.equal(reader.getDevices().length, 2);
  await reader.stop();
  await hub.stop();
  await open().stop();
  const restored = open({ syncSessionTitles: true });
  assert.equal(restored.getDevices()[0].periods.today.sessions['codex:a'].title, undefined);
  assert.ok(restored.setSyncTitlePolicy('one', true).generation > policy.generation);
});

test('batching keeps the first pending deadline and stop drains a later batch', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const { open } = fixture(context);
  const hub = open({ persistIntervalMs: 60000 });
  hub.ingest({ deviceId: 'one', today: { totalTokens: 1 } });
  context.mock.timers.tick(59999);
  hub.ingest({ deviceId: 'one', today: { totalTokens: 3 } });
  assert.equal(hub.getStats().periods.today.totalTokens, 3);
  const before = open();
  assert.equal(before.getDevices().length, 0);
  await before.stop();
  context.mock.timers.tick(1);
  const after = open();
  assert.equal(after.getDevices()[0].periods.today.totalTokens, 3);
  await after.stop();
  hub.ingest({ deviceId: 'two', today: { totalTokens: 4 } });
  await hub.stop();
  assert.equal(open().getDevices().length, 2);
});

test('a stale second Hub cannot overwrite a newer committed revision', async context => {
  const { open } = fixture(context);
  const first = open();
  const second = open();
  first.ingest({ deviceId: 'one', today: { totalTokens: 12 } });
  assert.throws(() => second.setSubscriptions([], ''), /another connection/);
  assert.equal(second.getSubscriptions().updatedAt, '');
  await second.stop();
  await first.stop();
  assert.equal(open().getDevices()[0].periods.today.totalTokens, 12);
});

function readSqliteRevisionAndReceipt(dataFile, deviceId) {
  const db = new DatabaseSync(dataFile);
  try {
    const { revision } = db.prepare('SELECT revision FROM hub_metadata').get();
    const head = db.prepare('SELECT value FROM hub_records WHERE name=? AND part=?').get(
      JSON.stringify(['devices', deviceId]), '[]'
    );
    const today = db.prepare('SELECT value FROM hub_records WHERE name=? AND part=?').get(
      JSON.stringify(['devices', deviceId]), JSON.stringify(['periods', 'today'])
    );
    return {
      revision,
      device: head ? JSON.parse(head.value) : null,
      today: today ? JSON.parse(today.value) : null
    };
  } finally {
    db.close();
  }
}

test('unchanged heartbeats skip redundant SQLite commits within heartbeatPersistMs and refresh after the window', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 12, 12, 0, 0) });
  const { open, dataFile } = fixture(context);
  const hub = open({ staleAfterMs: 600_000 });
  const basePayload = { deviceId: 'a', updatedAt: '2026-12-12T12:00:00.000Z', today: { totalTokens: 5 } };

  const initial = hub.ingest(basePayload);
  const initialRevision = readSqliteRevisionAndReceipt(dataFile, 'a').revision;
  assert.equal(initialRevision, 2);
  assert.equal(readSqliteRevisionAndReceipt(dataFile, 'a').device.receivedAt, initial.receivedAt);

  context.mock.timers.tick(60_000);
  const heartbeat1 = hub.ingest(basePayload);
  assert.equal(heartbeat1.receivedAt, '2026-12-12T12:01:00.000Z');
  assert.equal(hub.getDevices()[0].receivedAt, heartbeat1.receivedAt);
  assert.equal(hub.getStats().devices[0].receivedAt, heartbeat1.receivedAt);
  let persisted = readSqliteRevisionAndReceipt(dataFile, 'a');
  assert.equal(persisted.revision, initialRevision);
  assert.equal(persisted.device.receivedAt, initial.receivedAt);

  context.mock.timers.tick(10_000);
  const changed = hub.ingest({ ...basePayload, today: { totalTokens: 6 } });
  persisted = readSqliteRevisionAndReceipt(dataFile, 'a');
  assert.equal(persisted.revision, initialRevision + 1);
  assert.equal(persisted.today.totalTokens, 6);
  assert.equal(persisted.device.receivedAt, changed.receivedAt);

  context.mock.timers.tick(299_999);
  const heartbeat2 = hub.ingest({ ...basePayload, today: { totalTokens: 6 } });
  assert.equal(hub.getDevices()[0].receivedAt, heartbeat2.receivedAt);
  persisted = readSqliteRevisionAndReceipt(dataFile, 'a');
  assert.equal(persisted.revision, initialRevision + 1);
  assert.equal(persisted.device.receivedAt, changed.receivedAt);

  context.mock.timers.tick(1);
  const heartbeat3 = hub.ingest({ ...basePayload, today: { totalTokens: 6 } });
  persisted = readSqliteRevisionAndReceipt(dataFile, 'a');
  assert.equal(persisted.revision, initialRevision + 2);
  assert.equal(persisted.device.receivedAt, heartbeat3.receivedAt);

  context.mock.timers.tick(5_000);
  const heartbeat4 = hub.ingest({ ...basePayload, today: { totalTokens: 6 } });
  assert.equal(readSqliteRevisionAndReceipt(dataFile, 'a').revision, initialRevision + 2);

  await hub.stop();
  const reopened = open({ staleAfterMs: 600_000 });
  assert.equal(reopened.getDevices()[0].periods.today.totalTokens, 6);
  assert.equal(reopened.getDevices()[0].receivedAt, heartbeat4.receivedAt);
});

test('heartbeat deduplication preserves rollback when a subsequent changed write fails', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 12, 12, 0, 0) });
  const { open, dataFile } = fixture(context);
  const hub = open({ staleAfterMs: 600_000 });
  const basePayload = { deviceId: 'a', updatedAt: '2026-12-12T12:00:00.000Z', today: { totalTokens: 3 } };

  hub.ingest(basePayload);
  const initialRevision = readSqliteRevisionAndReceipt(dataFile, 'a').revision;
  context.mock.timers.tick(10_000);
  const heartbeat = hub.ingest(basePayload);
  assert.equal(readSqliteRevisionAndReceipt(dataFile, 'a').revision, initialRevision);

  const db = new DatabaseSync(dataFile);
  try {
    db.exec('BEGIN IMMEDIATE');
    context.mock.timers.tick(10_000);
    assert.throws(() => hub.ingest({ ...basePayload, today: { totalTokens: 9 } }), /locked/);
    assert.equal(hub.getDevices()[0].periods.today.totalTokens, 3);
    assert.equal(hub.getDevices()[0].receivedAt, heartbeat.receivedAt);
  } finally {
    db.close();
  }

  await hub.stop();
  const reopened = open({ staleAfterMs: 600_000 });
  assert.equal(reopened.getDevices()[0].periods.today.totalTokens, 3);
  assert.equal(reopened.getDevices()[0].receivedAt, heartbeat.receivedAt);
});
