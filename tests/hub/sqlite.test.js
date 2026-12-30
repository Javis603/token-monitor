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

test('SQLite diff fingerprints skip unchanged large rows and persist edits and deletions accurately', async context => {
  const { open, dataFile } = fixture(context);
  const hub = open();
  const makeSession = (index, totalTokens) => ({
    client: 'codex',
    sessionId: `s-${index}`,
    totalTokens,
    models: Object.fromEntries(Array.from({ length: 12 }, (_, m) => [`model-${m}-long-name`, 1]))
  });
  const sessions = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`codex:s-${i}`, makeSession(i, 100)]));
  hub.ingest({ deviceId: 'hashed', month: { totalTokens: 20000, sessions } });

  const db = new DatabaseSync(dataFile);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    // Mutate one large session, remove another, and leave 198 untouched.
    const nextSessions = { ...sessions, 'codex:s-0': makeSession(0, 150) };
    delete nextSessions['codex:s-1'];
    hub.ingest({ deviceId: 'hashed', month: { totalTokens: 19950, sessions: nextSessions } });
    // Only the mutated/removed parts and period totals should hit the WAL.
    assert.ok(fs.statSync(dataFile + '-wal').size < 64 * 1024);
  } finally { db.close(); }

  await hub.stop();
  const reopened = open();
  const restored = reopened.getDevices()[0].periods.month.sessions;
  assert.equal(restored['codex:s-0'].totalTokens, 150);
  assert.equal(Object.hasOwn(restored, 'codex:s-1'), false);
  assert.equal(restored['codex:s-199'].totalTokens, 100);
});
