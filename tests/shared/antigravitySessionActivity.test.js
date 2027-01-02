'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const live = require('../../src/shared/sessionLive');
const { emptyPeriod } = require('../../src/shared/usage');
const { sessionActivityProvidersFor, refreshSessionActivity } = require('../../src/shared/sessionActivityRegistry');

const now = Date.parse('2026-12-30T12:00:00Z');
const iso = clock => new Date(clock).toISOString();
const uuid = digit => '00000000-0000-4000-8000-000000000000'.replace(/0$/, digit);
const keyOf = id => `antigravity:${id}`;
// lsof prints the inode, then the resolved POSIX path with non-ASCII letters escaped.
function lockOf(presence, id) {
  const file = path.join(presence, `${id}.lock`);
  fs.closeSync(fs.openSync(file, 'a'));
  return `i${fs.statSync(file).ino}\nn/home/zo\\xc3\\xab/.gemini/antigravity-cli/presence/${id}.lock`;
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-activity-'));
  const root = path.join(home, '.gemini', 'antigravity-cli');
  const presence = path.join(root, 'presence');
  fs.mkdirSync(presence, { recursive: true });
  const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  t.after(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT,
    status TEXT, not_fully_idle INTEGER, has_waiting_steps INTEGER)`);
  const insert = db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES (?, '', '', '[]', ?, ?, ?)");
  const put = (id, status, busy = 0, waiting = 0) => insert.run(id, status && `CASCADE_RUN_STATUS_${status}`, busy, waiting);
  const f = { home, presence, put, open: [], rawLines: '', probes: 0, t3: new Map() };
  // The shape of `lsof -Fin`: a process line, then a descriptor, an inode (sockets
  // have none) and a name line per open file.
  const readOpenFiles = async () => {
    f.probes += 1;
    return ['p4321', 'fcwd', 'i2', 'n/work', 'f9', 'n127.0.0.1:50000', ...f.open.flatMap(id => ['f13', lockOf(presence, id)]), f.rawLines].join('\n') + '\n';
  };
  f.refresh = (summary, clock = now, options = {}) => refreshSessionActivity(summary, sessionActivityProvidersFor(['antigravity']),
    { sessionMetadataDeps: { antigravityDeps: { readOpenFiles } } },
    { homeDir: home, env: {}, platform: 'darwin', now: clock, t3Activity: new Map([['antigravity', f.t3]]), ...options },
    { now: () => clock });
  return f;
}

function summaryOf(ids, extra = {}) {
  const lastUsedAt = iso(now - 3_600_000);
  return { today: { totalTokens: 7 * ids.length, sessions: Object.fromEntries(ids.map(id => [keyOf(id), {
    client: 'antigravity', sessionId: id, totalTokens: 7, lastUsedAt, ...extra
  }])) } };
}

const readingOf = (summary, id) => live.sessionWithActivity(summary.today, keyOf(id)).liveActivity;

test('open CLI conversations report their catalog state until the CLI closes them', async t => {
  const f = fixture(t);
  const [running, background, asking, idle, crashed] = ['1', '2', '3', '4', '5'].map(uuid);
  f.put(running, 'RUNNING', 1);
  f.put(background, 'IDLE', 1);
  f.put(asking, 'RUNNING', 1, 1);
  f.put(idle, 'IDLE');
  f.put(crashed, 'RUNNING', 1);
  f.open = [running, background, asking, idle];
  const started = await f.refresh(summaryOf([...f.open, crashed]));
  assert.deepEqual(f.open.map(id => readingOf(started, id)),
    ['running', 'running', 'waiting', 'idle'].map(state => ({ state, observedAt: iso(now) })));
  assert.equal(readingOf(started, crashed), undefined);

  const later = now + live.LIVE_ACTIVITY_TTL_MS + 1000;
  f.put(running, 'IDLE');
  f.open = [running];
  const next = await f.refresh(started, later);
  assert.deepEqual(readingOf(next, running), { state: 'idle', observedAt: iso(later) });
  for (const id of [background, asking, idle]) assert.deepEqual(readingOf(next, id), { state: 'unknown', observedAt: iso(later) });
  const renewed = await f.refresh(next, later + 60_000);
  assert.deepEqual(readingOf(renewed, running), { state: 'idle', observedAt: iso(later + 60_000) });
});

test('CLI and T3 Code readings share the adapter, and T3 prompts stay outside its scope', async t => {
  const f = fixture(t);
  const [both, t3Running, t3Waiting] = ['1', '2', '3'].map(uuid);
  f.put(both, 'IDLE');
  f.open = [both];
  const observedAt = iso(now);
  f.t3 = new Map([[both, { state: 'running', observedAt }], [t3Running, { state: 'running', observedAt }], [t3Waiting, { state: 'waiting', observedAt }]]);
  const active = await f.refresh(summaryOf([both, t3Running, t3Waiting]));
  assert.deepEqual([both, t3Running, t3Waiting].map(id => readingOf(active, id)?.state), ['running', 'running', undefined]);
  f.t3 = new Map([[both, { state: 'waiting', observedAt }]]);
  const waiting = await f.refresh(active, now + 1000);
  assert.deepEqual([both, t3Running].map(id => readingOf(waiting, id).state), ['idle', 'unknown']);
});

test('an open CLI conversation without a known state keeps its ordinary state', async t => {
  const f = fixture(t);
  const [older, elsewhere, archived] = ['1', '2', '3'].map(uuid);
  f.put(older, '');
  f.put(archived, 'IDLE');
  f.open = [older, elsewhere, archived];
  const summary = summaryOf([older, elsewhere]);
  assert.equal(await f.refresh(summary), summary);
  const archive = summaryOf([archived], { archived: true });
  assert.equal(await f.refresh(archive), archive);
  assert.equal(f.probes, 1);
});

test('a conversation open in another CLI home is not live here', async t => {
  const f = fixture(t);
  const [copied, foreign, own] = ['1', '2', '3'].map(uuid);
  f.put(copied, 'RUNNING', 1);
  f.put(own, 'IDLE');
  fs.writeFileSync(path.join(f.presence, `${copied}.lock`), '');
  const elsewhere = path.join(f.home, 'elsewhere');
  fs.mkdirSync(elsewhere);
  // Checking the last one fails, because its name is too long.
  f.rawLines = [...[copied, foreign].flatMap(id => ['f13', lockOf(elsewhere, id)]),
    'f13', 'i3', `n/home/me/.gemini/antigravity-cli/presence/${'x'.repeat(300)}.lock`].join('\n');
  f.open = [own];
  const active = await f.refresh(summaryOf([copied, foreign, own]));
  assert.deepEqual([copied, foreign, own].map(id => readingOf(active, id)?.state), [undefined, undefined, 'idle']);
});

test('an open CLI conversation is live when lsof has no inodes', async t => {
  const f = fixture(t);
  const id = uuid('1');
  f.put(id, 'RUNNING', 1);
  // On Linux, any NFS mount makes `lsof -b` leave out the inode line.
  f.rawLines = `f13\nn/home/me/.gemini/antigravity-cli/presence/${id}.lock`;
  assert.equal(readingOf(await f.refresh(summaryOf([id])), id)?.state, 'running');
});

test('a CLI turn shows as a local row until its first usage arrives', async t => {
  const f = fixture(t);
  const [running, asking, idle] = ['1', '2', '3'].map(uuid);
  f.put(running, 'RUNNING', 1);
  f.put(asking, 'RUNNING', 1, 1);
  f.put(idle, 'IDLE');
  f.open = [running, asking, idle];
  const empty = Object.fromEntries(['today', 'month', 'allTime'].map(name => [name, emptyPeriod()]));
  const active = await f.refresh(empty);
  assert.deepEqual(Object.keys(active.nativeSessions.today), [keyOf(running), keyOf(asking)]);
  assert.equal(active.nativeSessions.today[keyOf(running)].tokenDataUnavailable, true);
  assert.equal(active.nativeSessions.today[keyOf(running)].liveActivity.state, 'running');
  const used = await f.refresh({ ...active, ...summaryOf([running]) });
  assert.equal(used.nativeSessions.today[keyOf(running)], undefined);
  assert.equal(readingOf(used, running).state, 'running');
  f.open = [];
  assert.deepEqual((await f.refresh(active, now + 10_000)).nativeSessions.today, {});
});

test('the list of open files is reused for ten seconds while the catalog is unchanged', async t => {
  const f = fixture(t);
  const [first, second] = ['1', '2'].map(uuid);
  f.put(first, 'IDLE');
  f.open = [first];
  const summary = summaryOf([first, second]);
  for (const clock of [now, now + 4000, now + 9999]) {
    assert.deepEqual(readingOf(await f.refresh(summary, clock), first), { state: 'idle', observedAt: iso(clock) });
  }
  assert.equal(f.probes, 1);
  // A prompt writes to the catalog, so the conversation it opens shows at once.
  f.open = [first, second];
  f.put(second, 'RUNNING', 1);
  assert.equal(readingOf(await f.refresh(summary, now + 9999), second).state, 'running');
  assert.equal(f.probes, 2);
  f.open = [second];
  const closed = await f.refresh(summary, now + 19_999);
  assert.deepEqual([first, second].map(id => readingOf(closed, id)?.state), [undefined, 'running']);
  assert.equal(f.probes, 3);
});

test('open files are probed only where the CLI records its open conversations', async t => {
  const f = fixture(t);
  f.put(uuid('1'), 'RUNNING', 1);
  f.open = [uuid('1')];
  const summary = summaryOf(f.open);
  assert.equal(await f.refresh(summary, now, { platform: 'win32' }), summary);
  fs.rmdirSync(f.presence);
  assert.equal(await f.refresh(summary), summary);
  assert.equal(f.probes, 0);
});

test('the open-file probe is bounded and its failure leaves no reading', async t => {
  const f = fixture(t);
  const id = uuid('1');
  f.put(id, 'RUNNING', 1);
  const file = require.resolve('../../src/shared/providers/antigravity/sessionActivity');
  const saved = require.cache[file];
  t.after(() => { delete require.cache[file]; if (saved) require.cache[file] = saved; });
  let answer = [null, `p4321\nf13\n${lockOf(f.presence, id)}\n`];
  t.mock.method(childProcess, 'execFile', (command, args, options, done) => {
    assert.deepEqual([command, ...args], ['lsof', '-b', '-nP', '-w', '-c', 'agy', '-Fin']);
    assert.equal(options.timeout, 2000);
    done(...answer);
  });
  delete require.cache[file];
  const read = async clock => (await require(file).readActivity({}, { homeDir: f.home, env: {}, platform: 'linux', now: clock, t3Activity: new Map() })).readings;
  assert.deepEqual(await read(now), new Map([[id, { state: 'running', observedAt: iso(now) }]]));
  answer = [Object.assign(new Error('no such process'), { code: 1 }), ''];
  assert.equal((await read(now + 10_000)).size, 0);
});
