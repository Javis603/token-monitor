'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { generation } = require('../helpers/antigravityGeneration');
const { normalizePeriod, applyPeriodDelta } = require('../../src/shared/usage');
const { createSessionUsageArchiveStore } = require('../../src/shared/usage/sessionUsageArchiveStore');
const { createUsageTransform } = require('../../src/shared/usage/usageTransform');

const parent = 'cd1e9005-f0a2-466e-a9c8-f8f4773e7701';
const fork = 'ad879005-f0a2-466e-a9c8-f8f4773e7702';
const key = id => 'antigravity:' + id;
const now = new Date(2026, 11, 24, 12);
const day = '2026-12-24';

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-antigravity-archive-'));
  const root = path.join(homeDir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(root, { recursive: true });
  const store = createSessionUsageArchiveStore({
    homeDir, databasePath: path.join(homeDir, 'archive.sqlite'), path: path.join(homeDir, 'legacy.json')
  });
  t.after(() => {
    store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  function write(id, responses) {
    const file = path.join(root, id + '.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
      const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
      responses.forEach(([response, input], i) => insert.run(i, generation(response, input)));
    } finally {
      db.close();
    }
    return file;
  }
  const { transform } = createUsageTransform({ store, getSettings: () => ({ clients: 'antigravity' }) });
  return { write, store, transform, root };
}

function period(id, totalTokens) {
  if (!id) return normalizePeriod({});
  const costUsd = totalTokens / 100;
  return normalizePeriod({
    totalTokens, costUsd, clients: { antigravity: totalTokens }, models: { gemini: totalTokens },
    sessions: { [key(id)]: { client: 'antigravity', sessionId: id, totalTokens, costUsd, models: { gemini: totalTokens } } }
  });
}

function scan(id, totalTokens, offsetMs = 0) {
  return {
    updatedAt: new Date(now.getTime() + offsetMs).toISOString(), sessionUsageArchiveFullScan: true,
    today: period(id, totalTokens), month: period(id, totalTokens), allTime: period(id, totalTokens),
    nativeRanges: { week: period(id, totalTokens) }, nativeRangeWindows: { week: { start: '2026-12-21', end: day } },
    periodWindows: { today: { key: day } }, dailySessionPeriods: { [day]: period(id, totalTokens) }
  };
}

function assertForkOnly(summary) {
  for (const row of [summary.today, summary.month, summary.allTime, summary.nativeRanges.week, summary.dailySessionPeriods[day]]) {
    assert.equal(row.totalTokens, 156);
    assert.equal(row.costUsd, 1.56);
    assert.deepEqual(Object.keys(row.sessions), [key(fork)]);
  }
}

test('a smaller Antigravity fork UUID takes over all parent responses, including after SQLite reload', t => {
  const { write, transform, store, root } = fixture(t);
  write(parent, [['original', 100]]);
  transform(scan(parent, 123));
  write(fork, [['original', 100], ['new', 10]]);
  assertForkOnly(transform(scan(fork, 156)));
  store.release();
  fs.rmSync(root, { recursive: true });
  assertForkOnly(transform(scan(), 'preview', { preview: true }));
  assertForkOnly(transform(scan()));
});

test('a delayed parent scan cannot undo a newer fork link across SQLite reloads', t => {
  const { write, transform, store } = fixture(t);
  write(parent, [['original', 100]]);
  transform(scan(parent, 123));
  write(fork, [['original', 100], ['new', 10]]);
  assertForkOnly(transform(scan(fork, 156, 2000)));
  store.release();

  const late = transform(scan(parent, 123, 1000));
  store.release();
  const saved = store.read(now).sessions[key(parent)];
  assert.equal(saved.supersededBy, key(fork));
  assert.equal(saved.forkLinkedAt, new Date(now.getTime() + 2000).toISOString());
  assert.equal(saved.capturedAt, now.toISOString());
  assertForkOnly(late);
  assertForkOnly(transform(scan(parent, 123, 2000)));
  assertForkOnly(transform(scan(undefined, undefined, 2500)));

  // A genuinely newer parent observation can still supersede the link.
  transform(scan(parent, 33, 3000));
  store.release();
  const returned = store.read(now).sessions[key(parent)];
  assert.equal(returned.supersededBy, undefined);
  assert.equal(returned.forkLinkedAt, undefined);
  assert.equal(returned.periods.allTime.totalTokens, 33);
});

test('an older fork of a fork keeps the newest link time when flattening the chain', t => {
  const { write, transform, store } = fixture(t);
  const next = '01879005-f0a2-466e-a9c8-f8f4773e7703';
  write(fork, [['original', 100], ['new', 10]]);
  transform(scan(fork, 156));
  write(parent, [['original', 100]]);
  transform(scan(parent, 123, 1000));
  transform(scan(fork, 156, 3000));
  write(next, [['original', 100], ['new', 10], ['latest', 10]]);
  assert.equal(transform(scan(next, 189, 2000)).allTime.totalTokens, 189);
  store.release();
  const saved = store.read(now).sessions[key(parent)];
  assert.equal(saved.supersededBy, key(next));
  assert.equal(saved.forkLinkedAt, new Date(now.getTime() + 3000).toISOString());
  assert.equal(transform(scan(parent, 123, 2500)).allTime.totalTokens, 189);
});

test('watch delta leaves a zero parent in broader periods but must not replay its Today', t => {
  const { write, transform } = fixture(t);
  write(parent, [['original', 100]]);
  const anchor = scan(parent, 123);
  transform(structuredClone(anchor));
  write(fork, [['original', 100], ['new', 10]]);
  const watch = scan(fork, 156);
  watch.sessionUsageArchiveFullScan = false;
  for (const name of ['month', 'allTime']) watch[name] = applyPeriodDelta(anchor[name], watch.today, anchor.today);
  const result = transform(watch);
  for (const row of [result.today, result.month, result.allTime, result.nativeRanges.week]) assert.equal(row.totalTokens, 156);
});

for (const [scenario, source, replacement] of [
  ['deleted parent', null, [['original', 100]]],
  ['different response IDs', [['other', 100]], [['original', 100]]],
  ['missing response ID', [['', 100]], [['', 100]]],
  ['partial overlap', [['original', 40], ['other', 37]], [['original', 40], ['new', 37]]],
  ['changed parent database', [['original', 10]], [['original', 10], ['new', 67]]]
]) {
  test('Antigravity archive retains the original observation for ' + scenario, t => {
    const { write, transform } = fixture(t);
    transform(scan(parent, 123));
    if (source) write(parent, source);
    write(fork, replacement);
    const visible = transform(scan(fork, 123));
    assert.equal(visible.today.totalTokens, 246);
    assert.equal(visible.allTime.totalTokens, 246);
  });
}

test('a fork of a fork covers both earlier archived identities', t => {
  const { write, transform } = fixture(t);
  const next = '01879005-f0a2-466e-a9c8-f8f4773e7703';
  write(parent, [['original', 100]]);
  transform(scan(parent, 123));
  write(fork, [['original', 100], ['new', 10]]);
  transform(scan(fork, 156));
  write(next, [['original', 100], ['new', 10], ['latest', 10]]);
  assert.equal(transform(scan(next, 189)).allTime.totalTokens, 189);
  assert.equal(transform(scan()).allTime.totalTokens, 189);
});

test('a cross-day watch transfers Today while the anchor still attributes yesterday to the parent', t => {
  const { write, transform, store } = fixture(t);
  write(parent, [['yesterday', 100], ['today', 10]]);
  const anchor = scan(parent, 33);
  anchor.month = period(parent, 156);
  anchor.allTime = period(parent, 156);
  transform(structuredClone(anchor));
  write(fork, [['yesterday', 100], ['today', 10], ['new', 10]]);
  const watch = scan(fork, 66);
  watch.sessionUsageArchiveFullScan = false;
  for (const name of ['month', 'allTime']) watch[name] = applyPeriodDelta(anchor[name], watch.today, anchor.today);
  const result = transform(watch);
  assert.equal(result.today.totalTokens, 66);
  assert.equal(result.month.totalTokens, 189);
  assert.equal(result.allTime.totalTokens, 189);
  store.release();
  const absent = transform(scan());
  assert.equal(absent.today.totalTokens, 66);
  assert.equal(absent.allTime.totalTokens, 189);
  const full = scan(fork, 66);
  full.month = period(fork, 189);
  full.allTime = period(fork, 189);
  assert.equal(transform(full).allTime.totalTokens, 189);
});
