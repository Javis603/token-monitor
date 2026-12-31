'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

const { readSessionDetail } = require('../../src/shared/sessionDetail');
const { resolveSessionDetailForPlatform } = require('../../src/shared/sessionDetailResolver');
const { exchangeRows } = require('../../src/electron/renderer/sessionDetail');
const { sessionRowDetailAvailable } = require('../../src/electron/renderer/sessionRows');

const sessionId = '91f29005-f0a2-466e-a9c8-f8f4773e7701';
const timestamp = '2026-12-06T16:05:00.000Z';
const user = 14;
const model = 15;

function varint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  while (remaining >= 128n) {
    bytes.push(Number((remaining & 127n) | 128n));
    remaining >>= 7n;
  }
  return Buffer.from([...bytes, Number(remaining)]);
}

function field(number, value) {
  if (typeof value === 'number') return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function message(...fields) {
  return Buffer.concat(fields.map(([number, value]) => field(number, value)));
}

function metadata(responseId, index) {
  return message(
    [1, message([1, Date.parse(timestamp) / 1000])],
    ...(responseId ? [[9, message([11, responseId])]] : []),
    ...(index === undefined ? [] : [[20, message([3, index])]])
  );
}

function generation(responseId, input, output = 15) {
  return message([1, message([4, message(
    [2, input], [3, output], [4, 2], [5, 6], [9, 5], [10, 10],
    ...(responseId ? [[11, responseId]] : [])
  )])]);
}

function userStep(text) {
  return message([19, message([2, text + '\nUnrelated runtime metadata'], [3, message([1, text])])]);
}

function modelStep(text) {
  return message([20, message([1, text], [8, text])]);
}

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-detail-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeDb(root, build) {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, sessionId + '.db');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
    `);
    build(db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)'), db.prepare('INSERT INTO gen_metadata VALUES (?, ?)'));
  } finally {
    db.close();
  }
  return file;
}

function sample(root, prompt = 'Test prompt') {
  return writeDb(root, (steps, generations) => {
    // The exact response ID wins even if generation order and step order disagree.
    generations.run(0, generation('first', 30));
    generations.run(1, generation('second', 60));
    generations.run(2, generation('first', 30));
    generations.run(3, generation('', 90));
    steps.run(0, user, metadata(), userStep(prompt));
    steps.run(1, model, metadata('second', 0), modelStep('First reply'));
    steps.run(2, model, metadata('first', 0), modelStep(''));
    steps.run(3, model, metadata('first', 2), modelStep('Repeated response text'));
    steps.run(4, model, metadata('', 3), modelStep('Second reply'));
    steps.run(5, model, metadata('missing', 1), modelStep('No token data'));
    generations.run(4, generation('tool-only', 20));
    steps.run(6, model, metadata('tool-only', 4), modelStep(''));
    steps.run(7, user, metadata(), userStep('Unanswered prompt'));
  });
}

test('SQLite Antigravity detail matches replies by response ID, falls back to an index and counts a generation once', (t) => {
  const home = tempHome(t);
  const env = {};
  sample(path.join(home, '.gemini', 'antigravity-cli', 'conversations'));
  const detail = readSessionDetail({ client: 'antigravity', sessionId, home, env, sessionCost: 1, period: 'allTime' });
  assert.equal(detail.found, true);
  assert.deepEqual(detail.exchanges.map(exchange => exchange.promptPreview), ['Test prompt']);
  const turns = detail.exchanges[0].turns;
  assert.deepEqual(turns.map(turn => [turn.replyText, turn.tokens.input, turn.tokensAvailable]), [
    ['First reply', 60, true], ['Repeated response text', 30, true],
    ['Second reply', 90, true], ['No token data', 0, false], [undefined, 20, true]
  ]);
  assert.deepEqual(turns[0].tokens, { input: 60, output: 15, cacheRead: 6, cacheWrite: 2, reasoning: 5, total: 83 });
  assert.equal(turns.at(-1).type, 'usage');
  assert.deepEqual(detail.totals, { totalTokens: 292, costUsd: 1, exchangeCount: 1, turnCount: 4 });
  const row = exchangeRows(detail).find(item => item.title === 'Test prompt');
  assert.equal(row.turns[0].replyText, 'First reply');
  assert.equal(row.turns[0].value, 83);
  assert.equal(sessionRowDetailAvailable({ client: 'antigravity' }), true);
});

test('Antigravity IDE and T3 ACP use the same detail reader and local date filter', (t) => {
  const home = tempHome(t);
  const date = new Date(timestamp);
  const localDay = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, '0')).join('-');
  for (const [dir, env, prompt] of [
    [path.join(home, '.gemini', 'antigravity-ide', 'conversations'), {}, 'From IDE'],
    [path.join(home, 'custom-gemini', 'antigravity-insiders', 'conversations'),
      { GEMINI_CLI_HOME: path.join(home, 'custom-gemini') }, 'From Insiders'],
    [path.join(home, 'custom-t3', 'userdata', 'providers', 'antigravity', 'profile', 'antigravity-acp', 'conversations'),
      { T3CODE_HOME: path.join(home, 'custom-t3') },
      '<user_request>\n[t3 info: The task "fixture-task:123" is attached to this prompt, and the user request follows.]\n\nFrom ACP\n</user_request>']
  ]) {
    const file = sample(dir, prompt);
    const args = { client: 'antigravity', sessionId, home, env };
    const detail = readSessionDetail({ ...args, period: `range:${localDay}:${localDay}` });
    assert.equal(detail.found, true);
    assert.match(detail.exchanges[0].promptPreview, /^From (IDE|Insiders|ACP)$/);
    assert.equal(detail.exchanges[0].turns[0].timestamp, timestamp);
    assert.deepEqual(readSessionDetail({ ...args, period: 'range:2026-01-01:2026-01-01' }).exchanges, []);
    fs.rmSync(file);
  }
});

test('Windows Antigravity fallback uses a scoped WSL home after a native miss', async (t) => {
  const home = tempHome(t);
  const scoped = path.join(home, 'wsl');
  sample(path.join(scoped, '.gemini', 'antigravity-cli', 'conversations'));
  const deps = {
    platform: 'win32',
    homedir: () => path.join(home, 'host'),
    env: { GEMINI_CLI_HOME: path.join(home, 'different-profile') },
    wslUsageHomes: () => [scoped]
  };
  assert.equal((await resolveSessionDetailForPlatform({ client: 'antigravity', sessionId }, deps)).found, true);
  assert.equal((await resolveSessionDetailForPlatform({ client: 'antigravity', sessionId: '../' + sessionId }, deps)).found, false);
});

test('metadata-less IDE databases match usage by scalar and packed native step links', (t) => {
  const home = tempHome(t);
  const root = path.join(home, '.gemini', 'antigravity-ide', 'conversations');
  fs.mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(path.join(root, sessionId + '.db'));
  try {
    db.exec(`
      CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
    `);
    const steps = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
    const generations = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    steps.run(0, user, userStep('Legacy prompt'));
    steps.run(1, model, modelStep('Scalar link'));
    steps.run(2, model, modelStep('Packed link'));
    generations.run(10, Buffer.concat([generation('scalar', 30), field(2, 1)]));
    generations.run(20, Buffer.concat([generation('packed', 60), field(2, varint(2))]));
  } finally {
    db.close();
  }
  const detail = readSessionDetail({ client: 'antigravity', sessionId, home, env: {}, period: 'allTime' });
  assert.equal(detail.exchanges[0].promptPreview, 'Legacy prompt');
  assert.deepEqual(detail.exchanges[0].turns.map(turn => [turn.replyText, turn.tokens.total]), [
    ['Scalar link', 53], ['Packed link', 83]
  ]);
});

test('an explicit generation timestamp takes precedence when filtering usage by local day', (t) => {
  const home = tempHome(t);
  const step = new Date(2026, 5, 28, 23, 59);
  const start = new Date(2026, 5, 29, 0, 1);
  const clock = value => message([1, value.getTime() / 1000]);
  const input = message([2, 30], [11, 'dated']);
  writeDb(path.join(home, '.gemini', 'antigravity-cli', 'conversations'), (steps, generations) => {
    steps.run(0, user, message([1, clock(step)]), userStep('Before midnight'));
    steps.run(1, model, message([1, clock(step)], [9, message([11, 'dated'])]), modelStep('After midnight'));
    generations.run(0, message([1, message([4, input], [9, message([4, clock(start)])])]));
  });
  const args = { client: 'antigravity', sessionId, home, env: {} };
  const before = readSessionDetail({ ...args, period: 'range:2026-06-28:2026-06-28' });
  assert.equal(before.totals.totalTokens, 0);
  assert.deepEqual(before.exchanges, []);
  const after = readSessionDetail({ ...args, period: 'range:2026-06-29:2026-06-29' });
  assert.equal(after.totals.totalTokens, 30);
  assert.equal(after.exchanges[0].turns[0].timestamp, start.toISOString());
});

test('Kettu Antigravity details ignore agent homes on scoped lookups', (t) => {
  const home = tempHome(t);
  sample(path.join(home, '.kettu', 'agents', 'antigravity~one', '.gemini', 'antigravity-cli', 'conversations'));
  const args = { client: 'antigravity', sessionId, home, env: {}, period: 'allTime' };
  assert.equal(readSessionDetail(args).totals.totalTokens, 292);
  assert.equal(readSessionDetail({ ...args, useEnvRoots: false }).found, false);
});

test('an Antigravity whole-profile alias does not expose unscanned Kettu databases', (t) => {
  const home = tempHome(t);
  const profile = path.join(home, '.kettu', 'agents', 'antigravity~one');
  sample(path.join(profile, 'stale'));
  const alias = path.join(home, 'alias');
  fs.symlinkSync(profile, alias, 'junction');
  const args = { client: 'antigravity', sessionId, home, env: {}, period: 'allTime', customScanPaths: { antigravity: [alias] } };
  assert.equal(readSessionDetail(args).found, false);
  sample(path.join(profile, '.gemini', 'antigravity-cli', 'conversations'));
  assert.equal(readSessionDetail(args).totals.totalTokens, 292);
});

test('Antigravity archive reconciliation matches a native parent to a live Kettu fork', (t) => {
  const { resolveAntigravityForkParents } = require('../../src/shared/providers/antigravity/archiveReconciliation');
  const homeDir = tempHome(t);
  const root = path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations');
  const parent = '91f29005-f0a2-466e-a9c8-f8f4773e7702';
  const file = writeDb(root, (_, generations) => generations.run(0, generation('shared', 30)));
  fs.renameSync(file, path.join(root, parent + '.db'));
  writeDb(path.join(homeDir, '.kettu', 'agents', 'antigravity~one', '.gemini', 'antigravity-cli', 'conversations'), (_, generations) => {
    generations.run(0, generation('shared', 30));
    generations.run(1, generation('unique', 60));
  });
  assert.equal(resolveAntigravityForkParents([parent], [sessionId], { homeDir, env: {} }).get(parent), sessionId);
});

test('Antigravity reads nested custom scan roots without using them for scoped homes', (t) => {
  const home = tempHome(t);
  const extra = path.join(home, 'extra');
  sample(path.join(extra, 'nested'), 'From an additional scan directory');
  const args = { client: 'antigravity', sessionId, home, env: {}, customScanPaths: { antigravity: [extra] }, period: 'allTime' };
  assert.equal(readSessionDetail(args).exchanges[0].promptPreview, 'From an additional scan directory');
  assert.equal(readSessionDetail({ ...args, useEnvRoots: false }).found, false);
});

test('Antigravity custom scan roots follow database file symlinks without traversing directory links', (t) => {
  const home = tempHome(t);
  const extra = path.join(home, 'extra');
  const outside = path.join(home, 'outside');
  sample(outside, 'From a linked database');
  fs.mkdirSync(extra);
  const link = path.join(extra, sessionId + '.db');
  const args = { client: 'antigravity', sessionId, home, env: {}, customScanPaths: { antigravity: [extra] }, period: 'allTime' };
  try {
    fs.symlinkSync(outside, link, 'dir');
    assert.equal(readSessionDetail(args).found, false);
    assert.equal(readSessionDetail(args).error, undefined);
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(outside, sessionId + '.db'), link, 'file');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows symlink privilege unavailable');
    throw error;
  }
  assert.equal(readSessionDetail(args).exchanges[0]?.promptPreview, 'From a linked database');
  assert.equal(readSessionDetail({ ...args, useEnvRoots: false }).found, false);
});

test('Antigravity reports an oversized prompt instead of attaching its reply to the previous prompt', (t) => {
  const home = tempHome(t);
  writeDb(path.join(home, '.gemini', 'antigravity-cli', 'conversations'), (steps, generations) => {
    steps.run(0, user, metadata(), userStep('First prompt'));
    steps.run(1, user, metadata(), Buffer.alloc(16 * 1024 * 1024 + 1));
    steps.run(2, model, metadata('reply', 0), modelStep('Reply to the oversized prompt'));
    generations.run(0, generation('reply', 30));
  });
  const detail = readSessionDetail({ client: 'antigravity', sessionId, home, env: {}, period: 'allTime' });
  assert.equal(detail.error, 'line-too-large');
  assert.deepEqual(detail.exchanges, []);
});

test('undated Antigravity generations use session creation time then database mtime for date filters', (t) => {
  const home = tempHome(t);
  const file = writeDb(path.join(home, '.gemini', 'antigravity-ide', 'conversations'), (steps, generations) => {
    steps.run(0, user, null, userStep('Undated prompt'));
    steps.run(1, model, null, modelStep('Undated reply'));
    generations.run(0, Buffer.concat([generation('undated', 30), field(2, 1)]));
  });
  const created = new Date(2026, 5, 20, 12);
  const modified = new Date(2026, 5, 29, 12);
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(message([2, message([1, created.getTime() / 1000])]));
  } finally {
    db.close();
  }
  fs.utimesSync(file, modified, modified);
  const args = { client: 'antigravity', sessionId, home, env: {} };
  const beforeMtime = readSessionDetail({ ...args, period: 'range:2026-06-20:2026-06-20' });
  assert.equal(beforeMtime.exchanges[0].turns[0].timestamp, created.toISOString());

  const withoutCreated = new DatabaseSync(file);
  try {
    withoutCreated.exec('DROP TABLE trajectory_metadata_blob');
  } finally {
    withoutCreated.close();
  }
  fs.utimesSync(file, modified, modified);
  const withMtime = readSessionDetail({ ...args, period: 'range:2026-06-29:2026-06-29' });
  assert.equal(withMtime.exchanges[0].turns[0].timestamp, modified.toISOString());
});

test('an undated Antigravity prompt is not assigned to the session creation day', (t) => {
  const home = tempHome(t);
  const created = new Date(2026, 5, 20, 12);
  const replied = new Date(2026, 5, 22, 12);
  const clock = value => message([1, value.getTime() / 1000]);
  const file = writeDb(path.join(home, '.gemini', 'antigravity-cli', 'conversations'), (steps, generations) => {
    steps.run(0, user, null, userStep('Later prompt'));
    steps.run(1, model, message([1, clock(replied)]), modelStep('Later reply'));
    generations.run(0, message([1, message([4, message([2, 30])])], [2, 1]));
  });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE trajectory_metadata_blob (data BLOB)');
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(message([2, clock(created)]));
  } finally {
    db.close();
  }

  const args = { client: 'antigravity', sessionId, home, env: {} };
  const creationDay = readSessionDetail({ ...args, period: 'range:2026-06-20:2026-06-20' });
  assert.equal(creationDay.found, true);
  assert.deepEqual(creationDay.exchanges, []);

  const replyDay = readSessionDetail({ ...args, period: 'range:2026-06-22:2026-06-22' });
  assert.equal(replyDay.exchanges[0].promptPreview, 'Later prompt');
  assert.equal(replyDay.exchanges[0].turns[0].replyText, 'Later reply');
  assert.equal(replyDay.totals.totalTokens, 30);
});
