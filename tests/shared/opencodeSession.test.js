'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

const ocs = require('../../src/shared/providers/opencode/session');
const { applySessionMetadata } = require('../../src/shared/sessionMetadata');
const { pickRecentUsageActivity } = require('../../src/shared/trayText');
const { sessionActivityState } = require('../../src/shared/sessionLive');
const { withTransaction } = require('../helpers/sqliteFixture');

// The whole suite needs node:sqlite (Node >= 22.5 / Electron 42). Skip cleanly when absent.
const maybe = sqlite ? test : test.skip;

const tmpDirs = [];
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Build a synthetic opencode.db with a session, its messages, and their parts.
function makeDb({ session, messages = [], parts = [] }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-'));
  tmpDirs.push(tmp);
  const file = path.join(tmp, 'opencode.db');
  const db = new sqlite.DatabaseSync(file);
  withTransaction(db, () => {
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)');
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    db.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');

    db.prepare('INSERT INTO session (id, parent_id, title, time_created, time_updated) VALUES (?,?,?,?,?)')
      .run(session.id, session.parentId || null, session.title || '', session.created, session.updated);

    const insM = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)');
    for (const m of messages) {
      const data = m.role === 'assistant'
        // `finish` is OpenCode's turn-end signal; omitted means "not recorded",
        // which is the pre-v2 shape and must not read as a finished turn.
        ? JSON.stringify({
          role: 'assistant',
          modelID: m.model || 'big-pickle',
          providerID: 'opencode',
          cost: m.cost,
          tokens: m.tokens,
          time: { created: m.createdMs, ...(m.completedMs === undefined ? {} : { completed: m.completedMs }) },
          ...(m.finish === undefined ? {} : { finish: m.finish })
        })
        : JSON.stringify({ role: 'user', time: { created: m.createdMs } });
      insM.run(m.id, session.id, m.createdMs, m.createdMs, data);
    }

    const insP = db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)');
    let i = 0;
    for (const p of parts) {
      const data = p.type === 'tool'
        ? JSON.stringify({ type: 'tool', tool: p.tool, callID: 'c' + i })
        : JSON.stringify({ type: p.type, text: p.text });
      insP.run('p' + (i++), p.messageId, session.id, p.createdMs, p.createdMs, data);
    }
  });

  db.close();
  return file;
}

// Build the shape OpenCode 2.x writes: the session row lives in `session_v2` and
// every message in `session_message`, carrying its own content items. The legacy
// triple above stops receiving writes at the 2.x upgrade, so a session created
// after it has no `session`/`message`/`part` rows at all.
function makeCurrentDb({ session, messages = [], extraRows = [] }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-v2-'));
  tmpDirs.push(tmp);
  const file = path.join(tmp, 'opencode.db');
  const db = new sqlite.DatabaseSync(file);
  withTransaction(db, () => {
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)');
    db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)');
    db.prepare('INSERT INTO session_v2 (id, title, directory, time_created, time_updated) VALUES (?,?,?,?,?)')
      .run(session.id, session.title || '', session.directory || '', session.created, session.updated);

    const ins = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)');
    let seq = 0;
    for (const m of messages) {
      const data = m.role === 'assistant'
        ? JSON.stringify({
          time: { created: m.createdMs },
          agent: 'build',
          model: { id: m.model || 'big-pickle', providerID: 'opencode' },
          content: m.content || [],
          // An interrupted turn records neither, and the row still has to report.
          ...(m.cost === undefined ? {} : { cost: m.cost }),
          ...(m.tokens === undefined ? {} : { tokens: m.tokens }),
          ...(m.finish === undefined ? {} : { finish: m.finish })
        })
        : JSON.stringify({ time: { created: m.createdMs }, text: m.text || '' });
      ins.run(m.id, session.id, m.role, seq++, m.createdMs, m.createdMs, data);
    }
    for (const row of extraRows) ins.run(row.id, session.id, row.type, seq++, row.createdMs, row.createdMs, row.data);
  });

  db.close();
  return file;
}

// Token sample lifted from a real opencode.db row. The DB's stored total (9441) ADDS reasoning
// (16) on top of input+output+cache (9425). We total the tokscale way (9425, reasoning excluded)
// so the detail matches the session card.
const T0 = Date.UTC(2026, 5, 4, 10, 0, 0);

maybe('readSessionMeta reports a finished turn only when the newest assistant message stopped', () => {
  // `stop` is the model finishing its answer; `tool-calls` is a pause to run
  // tools, which is still mid-turn. Getting this backwards would mark every
  // working session as finished.
  const file = makeDb({
    session: { id: 'done', title: 'done', created: T0, updated: T0 + 1000 },
    messages: [
      { id: 'a1', role: 'assistant', createdMs: T0, finish: 'tool-calls', tokens: {}, cost: 0 },
      { id: 'a2', role: 'assistant', createdMs: T0 + 1000, finish: 'stop', tokens: {}, cost: 0 }
    ]
  });
  const meta = ocs.readSessionMeta(['done'], { dbPaths: [file], sqlite }).get('done');
  assert.equal(meta.turnEnded, true);

  const midTurn = makeDb({
    session: { id: 'mid', title: 'mid', created: T0, updated: T0 + 1000 },
    messages: [
      { id: 'b1', role: 'assistant', createdMs: T0, finish: 'stop', tokens: {}, cost: 0 },
      { id: 'b2', role: 'assistant', createdMs: T0 + 1000, finish: 'tool-calls', tokens: {}, cost: 0 }
    ]
  });
  const mid = ocs.readSessionMeta(['mid'], { dbPaths: [midTurn], sqlite }).get('mid');
  // The newer tool-calls message wins, so the turn is not over. Reported as an
  // explicit false rather than omitted: an omitted boundary cannot clear a
  // `true` that an earlier tick wrote.
  assert.equal(mid.turnEnded, false);

  // A transcript that never recorded a finish reports nothing, which leaves the
  // caller on its own time window rather than guessing either way.
  const silent = makeDb({
    session: { id: 'silent', title: 'silent', created: T0, updated: T0 },
    messages: [{ id: 'c1', role: 'assistant', createdMs: T0, tokens: {}, cost: 0 }]
  });
  assert.equal(ocs.readSessionMeta(['silent'], { dbPaths: [silent], sqlite }).get('silent').turnEnded, undefined);

  // A prompt accepted after the last completion starts the next turn, so the
  // previous `stop` no longer describes it. Reporting the stale completion here
  // marked a session that had just been prompted as finished.
  const trailing = makeDb({
    session: { id: 'trail', title: 'trail', created: T0, updated: T0 + 2000 },
    messages: [
      { id: 'd1', role: 'assistant', createdMs: T0, finish: 'stop', tokens: {}, cost: 0 },
      { id: 'd2', role: 'user', createdMs: T0 + 2000 }
    ]
  });
  // The newest row is the user's, so the previous completion is not the current
  // turn: an explicit false, which is what lets it clear an earlier true.
  assert.equal(ocs.readSessionMeta(['trail'], { dbPaths: [trailing], sqlite }).get('trail').turnEnded, false);
  // A tool-calls pause is still mid-turn, and only the newest row decides.
  const paused = makeDb({
    session: { id: 'pause', title: 'pause', created: T0, updated: T0 + 2000 },
    messages: [
      { id: 'e1', role: 'assistant', createdMs: T0, finish: 'tool-calls', tokens: {}, cost: 0 },
      { id: 'e2', role: 'assistant', createdMs: T0 + 1000, finish: 'stop', tokens: {}, cost: 0 }
    ]
  });
  assert.equal(ocs.readSessionMeta(['pause'], { dbPaths: [paused], sqlite }).get('pause').turnEnded, true);

  // Every reason other than a tool pause ends the turn. `length` is the output
  // budget running out and `content-filter` a refusal — OpenCode stops the loop
  // on both and waits for the next prompt, so treating them as "still
  // generating" held the running mark for the whole recency window.
  for (const finish of ['length', 'content-filter', 'error']) {
    const terminal = makeDb({
      session: { id: 'term', title: 'term', created: T0, updated: T0 + 1000 },
      messages: [{ id: 't1', role: 'assistant', createdMs: T0 + 1000, finish, tokens: {}, cost: 0 }]
    });
    assert.equal(
      ocs.readSessionMeta(['term'], { dbPaths: [terminal], sqlite }).get('term').turnEnded,
      true,
      `finish: '${finish}' ends the turn`
    );
  }
});

maybe('the reader still answers for every session after the turn-end query', () => {
  // A syntax error inside that one query is swallowed by the caller's catch and
  // reads as "this session has no metadata", so a regression here silently
  // blanks timestamps and titles for every OpenCode session rather than failing.
  const file = makeDb({
    session: { id: 's1', title: 'Keep me', created: T0, updated: T0 + 1000 },
    messages: [{ id: 'a1', role: 'assistant', createdMs: T0 + 1000, finish: 'stop', tokens: {}, cost: 0 }]
  });
  const meta = ocs.readSessionMeta(['s1'], { dbPaths: [file], sqlite }).get('s1');
  assert.equal(meta.title, 'Keep me');
  assert.equal(meta.startedAt, new Date(T0).toISOString());
  assert.equal(meta.lastUsedAt, new Date(T0 + 1000).toISOString());
  assert.equal(meta.turnEnded, true);
});
const T1 = Date.UTC(2026, 5, 4, 10, 0, 5);
const T2 = Date.UTC(2026, 5, 4, 10, 1, 0);
const T3 = Date.UTC(2026, 5, 4, 10, 1, 5);
const T4 = Date.UTC(2026, 5, 4, 10, 1, 9);

function fixture() {
  return makeDb({
    session: { id: 's1', title: 'Greeting', created: T0, updated: T2 },
    messages: [
      { id: 'm0', role: 'user', createdMs: T0 },
      { id: 'm1', role: 'assistant', createdMs: T1, cost: 0.5, tokens: { total: 9441, input: 9416, output: 9, reasoning: 16, cache: { read: 0, write: 0 } } },
      { id: 'm2', role: 'user', createdMs: T2 },
      { id: 'm3', role: 'assistant', createdMs: T3, cost: 0.25, tokens: { total: 100, input: 50, output: 30, reasoning: 5, cache: { read: 15, write: 0 } } },
      { id: 'm4', role: 'assistant', createdMs: T4, cost: 0.1, tokens: { total: 200, input: 120, output: 40, reasoning: 0, cache: { read: 40, write: 0 } } }
    ],
    parts: [
      { messageId: 'm0', type: 'text', text: 'Hello there', createdMs: T0 },
      { messageId: 'm1', type: 'text', text: 'Hi, reply text', createdMs: T1 },
      { messageId: 'm1', type: 'tool', tool: 'bash', createdMs: T1 },
      { messageId: 'm2', type: 'text', text: 'Do a search', createdMs: T2 },
      { messageId: 'm3', type: 'tool', tool: 'websearch', createdMs: T3 }
    ]
  });
}

maybe('readSessionMeta returns the latest actual message timestamp', () => {
  const file = fixture();
  const meta = ocs.readSessionMeta(['s1', 'missing'], { dbPaths: [file], sqlite });
  assert.strictEqual(meta.size, 1);
  assert.deepStrictEqual(meta.get('s1'), {
    startedAt: new Date(T0).toISOString(),
    lastUsedAt: new Date(T4).toISOString(),
    title: 'Greeting'
  });
});

maybe('readSessionMeta ignores a newer metadata timestamp without a new message', () => {
  const file = makeDb({
    session: { id: 'stale', title: 'Renamed', created: T0, updated: T4 + 60_000 },
    messages: [{ id: 'old-message', role: 'user', createdMs: T1 }]
  });

  const meta = ocs.readSessionMeta(['stale'], { dbPaths: [file], sqlite });

  assert.equal(meta.get('stale').lastUsedAt, new Date(T1).toISOString());
});

maybe('OpenCode metadata updates cannot steal recent activity from a newer real message', () => {
  const file = makeDb({
    session: { id: 'stale', title: 'Renamed', created: T0, updated: T4 + 60_000 },
    messages: [{ id: 'old-message', role: 'user', createdMs: T1 }]
  });
  const opencode = ocs.readSessionMeta(['stale'], { dbPaths: [file], sqlite }).get('stale');

  const activity = pickRecentUsageActivity({
    periods: {
      today: {
        sessions: {
          'opencode:stale': { client: 'opencode', sessionId: 'stale', ...opencode },
          'claude:active': { client: 'claude', lastUsedAt: new Date(T2).toISOString() }
        }
      }
    }
  });

  assert.equal(activity.provider, 'claude');
});

maybe('readSessionMeta falls back to session creation when no message exists', () => {
  const file = makeDb({
    session: { id: 'empty', title: 'Empty', created: T0, updated: T4 + 60_000 }
  });

  const meta = ocs.readSessionMeta(['empty'], { dbPaths: [file], sqlite });

  assert.equal(meta.get('empty').lastUsedAt, new Date(T0).toISOString());
});

maybe('readSessionMeta returns an empty map when sqlite is unavailable', () => {
  const file = fixture();
  const meta = ocs.readSessionMeta(['s1'], { dbPaths: [file], sqlite: null });
  assert.strictEqual(meta.size, 0);
});

maybe('readSessionMeta honors a custom OPENCODE_DB path', () => {
  const file = fixture();
  const meta = ocs.readSessionMeta(['s1'], {
    sqlite,
    env: { OPENCODE_DB: file, XDG_DATA_HOME: '/ignored' }
  });
  assert.equal(meta.get('s1').title, 'Greeting');
});

maybe('readSessionMetaForHome discovers stable and channel databases inside that home', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-home-'));
  tmpDirs.push(home);
  const dataDir = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(dataDir, { recursive: true });
  for (const [filename, id] of [['opencode.db', 'stable'], ['opencode-beta.db', 'beta']]) {
    const db = new sqlite.DatabaseSync(path.join(dataDir, filename));
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER, time_updated INTEGER)');
    db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(id, id, T0, T1);
    db.close();
  }
  const meta = ocs.readSessionMetaForHome(['stable', 'beta'], home, {
    sqlite,
    env: { OPENCODE_DB: 'C:\\host\\opencode.db', XDG_DATA_HOME: 'C:\\host\\data' }
  });
  assert.deepEqual([...meta.keys()].sort(), ['beta', 'stable']);
});

maybe('readSessionEvents builds prompt/turn events in time order', () => {
  const file = fixture();
  const out = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite });
  assert.strictEqual(out.found, true);
  assert.deepStrictEqual(out.events.map((e) => e.kind), ['prompt', 'turn', 'prompt', 'turn', 'turn']);
  assert.strictEqual(out.events[0].text, 'Hello there');
  assert.strictEqual(out.events[2].text, 'Do a search');
  assert.deepStrictEqual(out.events[1].tools, ['bash']);
  assert.deepStrictEqual(out.events[3].tools, ['websearch']);
  assert.deepStrictEqual(out.events[4].tools, []);
  assert.strictEqual(out.events[1].timestamp, new Date(T1).toISOString());
});

maybe('readSessionEvents totals the tokscale way (reasoning excluded), matching the session card', () => {
  const file = fixture();
  const out = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite });
  const turn = out.events[1].tokens;
  assert.deepStrictEqual(turn, { input: 9416, output: 9, cacheRead: 0, cacheWrite: 0, reasoning: 16, total: 9425 });
  // reasoning is informational only; total excludes it (DB's stored total of 9441 would over-count):
  assert.strictEqual(turn.total, turn.input + turn.output + turn.cacheRead + turn.cacheWrite);
});

maybe('readSessionEvents carries real per-message cost and sums sessionCost', () => {
  const file = fixture();
  const out = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite });
  assert.strictEqual(out.events[1].cost, 0.5);
  assert.strictEqual(out.events[3].cost, 0.25);
  assert.strictEqual(out.events[4].cost, 0.1);
  assert.strictEqual(out.sessionCost, 0.85);
});

maybe('readSessionEvents returns found:false for an unknown session', () => {
  const file = fixture();
  const out = ocs.readSessionEvents('nope', { dbPaths: [file], sqlite });
  assert.deepStrictEqual(out, { found: false, events: [], sessionCost: 0 });
});

maybe('readSessionEvents returns found:false when sqlite is unavailable', () => {
  const file = fixture();
  const out = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite: null });
  assert.deepStrictEqual(out, { found: false, events: [], sessionCost: 0 });
});

// The same conversation written in the shape OpenCode 2.x uses. Reading only the
// frozen legacy triple reported every session created after that upgrade as
// "Transcript not found on this machine".
function currentFixture() {
  return makeCurrentDb({
    session: { id: 's1', title: 'Greeting', directory: 'D:/repo', created: T0, updated: T2 },
    messages: [
      { id: 'm0', role: 'user', createdMs: T0, text: 'Hello there' },
      {
        id: 'm1', role: 'assistant', createdMs: T1, cost: 0.5, finish: 'stop',
        tokens: { input: 9416, output: 9, reasoning: 16, cache: { read: 0, write: 0 } },
        content: [{ type: 'text', text: 'Hi, reply text' }, { type: 'tool', name: 'bash' }]
      },
      { id: 'm2', role: 'user', createdMs: T2, text: 'Do a search' },
      {
        id: 'm3', role: 'assistant', createdMs: T3, cost: 0.25, finish: 'stop',
        tokens: { input: 50, output: 30, reasoning: 5, cache: { read: 15, write: 0 } },
        content: [{ type: 'tool', name: 'websearch' }]
      },
      {
        id: 'm4', role: 'assistant', createdMs: T4, cost: 0.1, finish: 'stop',
        tokens: { input: 120, output: 40, reasoning: 0, cache: { read: 40, write: 0 } },
        content: []
      }
    ]
  });
}

maybe('readSessionEvents reads the current shape OpenCode 2.x writes', () => {
  const current = ocs.readSessionEvents('s1', { dbPaths: [currentFixture()], sqlite });
  const legacy = ocs.readSessionEvents('s1', { dbPaths: [fixture()], sqlite });
  assert.strictEqual(current.found, true);
  // Both shapes describe one conversation, so the neutral events must be
  // identical: same prompts, turns, tools, tokens and cost.
  assert.deepStrictEqual(current, legacy);
  assert.strictEqual(current.sessionCost, 0.85);
});

maybe('readSessionMeta reads the current shape OpenCode 2.x writes', () => {
  const meta = ocs.readSessionMeta(['s1', 'missing'], { dbPaths: [currentFixture()], sqlite });
  assert.strictEqual(meta.size, 1);
  assert.deepStrictEqual(meta.get('s1'), {
    startedAt: new Date(T0).toISOString(),
    lastUsedAt: new Date(T4).toISOString(),
    title: 'Greeting',
    projectPath: 'D:/repo',
    turnEnded: true
  });
});

maybe('the current tables answer when both shapes hold the same session', () => {
  // A database upgraded mid-session holds the early rows in the legacy triple and
  // everything after it in `session_message`. The current tables are the superset,
  // so they describe the session and the frozen triple must not win.
  const file = fixture();
  const db = new sqlite.DatabaseSync(file);
  db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)');
  db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)');
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?)').run('s1', 'Renamed', 'D:/repo', T0, T4);
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
    'later', 's1', 'user', 0, T4 + 1000, T4 + 1000,
    JSON.stringify({ time: { created: T4 + 1000 }, text: 'Second prompt' })
  );
  db.close();

  const out = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite });
  assert.deepStrictEqual(out.events.map((e) => e.text), ['Second prompt']);
  const meta = ocs.readSessionMeta(['s1'], { dbPaths: [file], sqlite }).get('s1');
  assert.strictEqual(meta.title, 'Renamed');
  assert.strictEqual(meta.lastUsedAt, new Date(T4 + 1000).toISOString());
});

maybe('the current shape reads its idle row as the turn boundary', () => {
  const stopped = makeCurrentDb({
    session: { id: 's1', title: 'Stopped', created: T0, updated: T2 },
    messages: [{ id: 'a1', role: 'assistant', createdMs: T1, finish: 'tool-calls', tokens: {}, cost: 0, content: [] }],
    extraRows: [{ id: 'i1', type: 'idle', createdMs: T2, data: JSON.stringify({ time: { created: T2 }, outcome: 'succeeded' }) }]
  });
  // The idle row lands after the paused assistant row, so the pause is over.
  assert.equal(ocs.readSessionMeta(['s1'], { dbPaths: [stopped], sqlite }).get('s1').turnEnded, true);

  const prompted = makeCurrentDb({
    session: { id: 's1', title: 'Prompted', created: T0, updated: T3 },
    messages: [{ id: 'a1', role: 'assistant', createdMs: T1, finish: 'stop', tokens: {}, cost: 0, content: [] }],
    extraRows: [
      { id: 'i1', type: 'idle', createdMs: T2, data: JSON.stringify({ time: { created: T2 }, outcome: 'succeeded' }) },
      { id: 'u1', type: 'user', createdMs: T3, data: JSON.stringify({ time: { created: T3 }, text: 'again' }) }
    ]
  });
  // A prompt accepted after the idle row starts the next turn, so it waits again.
  assert.equal(ocs.readSessionMeta(['s1'], { dbPaths: [prompted], sqlite }).get('s1').turnEnded, false);

  // A session with no idle row after its last assistant message still reports
  // the boundary that row itself states.
  const finished = makeCurrentDb({
    session: { id: 's1', title: 'Finished', created: T0, updated: T2 },
    messages: [{ id: 'a1', role: 'assistant', createdMs: T2, finish: 'stop', tokens: {}, cost: 0, content: [] }]
  });
  assert.equal(ocs.readSessionMeta(['s1'], { dbPaths: [finished], sqlite }).get('s1').turnEnded, true);
});

maybe('a current-shape transcript of non-exchange rows still reports found', () => {
  // Gating on message rows rather than on prompts keeps a session whose newest
  // word is a system/idle marker from reading as "no transcript at all".
  const file = makeCurrentDb({
    session: { id: 's1', title: 'Quiet', created: T0, updated: T1 },
    extraRows: [{ id: 'sys1', type: 'system', createdMs: T1, data: JSON.stringify({ time: { created: T1 } }) }]
  });
  const out = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite });
  assert.deepStrictEqual(out, { found: true, events: [], sessionCost: 0 });
});

maybe('an interrupted assistant turn keeps its row with zeroed usage', () => {
  const file = makeCurrentDb({
    session: { id: 's1', title: 'Aborted', created: T0, updated: T1 },
    messages: [{ id: 'a1', role: 'assistant', createdMs: T1, content: [{ type: 'text', text: 'partial answer' }] }]
  });
  const out = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite });
  assert.strictEqual(out.found, true);
  assert.deepStrictEqual(out.events[0].tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 });
  assert.strictEqual(out.events[0].cost, 0);
  assert.deepStrictEqual(out.events[0].tools, []);
  assert.strictEqual(out.sessionCost, 0);
});

maybe('current messages and their turn boundary follow seq rather than time or id', () => {
  for (const times of [[T1, T1, T1], [T3, T2, T1]]) {
    const file = makeCurrentDb({
      session: { id: 's1', created: T0, updated: T4 },
      messages: [
        { id: 'msg_z', role: 'user', createdMs: times[0], text: 'Keep this prompt' },
        { id: 'msg_a', role: 'assistant', createdMs: times[1], finish: 'tool-calls', tokens: { input: 10 }, cost: 1 }
      ],
      extraRows: [{ id: 'msg_b', type: 'idle', createdMs: times[2], data: JSON.stringify({ time: { created: times[2] }, outcome: 'succeeded' }) }]
    });
    const deps = { dbPaths: [file], sqlite };
    assert.deepEqual(ocs.readSessionEvents('s1', deps).events.map((event) => event.kind), ['prompt', 'turn']);
    assert.equal(ocs.readSessionMeta(['s1'], deps).get('s1').turnEnded, true);
  }
});

maybe('current settings rows preserve the last boundary and do not renew activity', () => {
  for (const type of ['model-switched', 'agent-switched', 'location-switched']) {
    const file = makeCurrentDb({
      session: { id: 's1', created: T0, updated: T4 },
      messages: [{ id: 'a', role: 'assistant', createdMs: T1, finish: 'stop' }],
      extraRows: [
        { id: 'idle', type: 'idle', createdMs: T2, data: JSON.stringify({ time: { created: T2 }, outcome: 'succeeded' }) },
        { id: 'setting', type, createdMs: T3, data: JSON.stringify({ time: { created: T3 } }) }
      ]
    });
    const deps = { dbPaths: [file], sqlite };
    const meta = () => ocs.readSessionMeta(['s1'], deps).get('s1');
    const ended = meta();
    assert.equal(ended.turnEnded, true, type);
    assert.equal(ended.lastUsedAt, new Date(T2).toISOString(), type);
    assert.equal(sessionActivityState({ client: 'opencode', ...ended }, T4), 'ended');
    assert.equal(sessionActivityState({ client: 'opencode', ...ended }, T2 + 600_001), 'idle');

    const db = new sqlite.DatabaseSync(file);
    const insert = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)');
    insert.run('prompt', 's1', 'user', 3, T4, T4, JSON.stringify({ time: { created: T4 }, text: 'Next' }));
    assert.equal(meta().turnEnded, false, 'a new prompt clears the old boundary');
    insert.run('idle2', 's1', 'idle', 4, T4 + 1, T4 + 1, JSON.stringify({ time: { created: T4 + 1 } }));
    insert.run('unfinished', 's1', 'assistant', 5, T4 + 2, T4 + 2, JSON.stringify({ time: { created: T4 + 2 }, content: [] }));
    assert.equal(meta().turnEnded, false, 'an in-flight assistant must not reuse the previous idle');
    db.close();
  }
});

maybe('current detail reads keep unused tool output, reasoning and answer text inside SQLite', () => {
  const unused = 'UNUSED_TRANSCRIPT_PAYLOAD_'.repeat(8192);
  const file = makeCurrentDb({
    session: { id: 's1', created: T0, updated: T4 },
    messages: [
      { id: 'user', role: 'user', createdMs: T0, text: 'Run checks' },
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `assistant-${index}`, role: 'assistant', createdMs: T1 + index,
        tokens: { input: 10 }, cost: 0.25,
        content: [
          null, 'not a content object',
          { type: 'text', text: unused },
          { type: 'reasoning', text: unused },
          { type: 'tool', name: 'shell', state: { status: 'completed', content: [{ type: 'text', text: unused }] } }
        ]
      }))
    ]
  });
  let transferredBytes = 0;
  class ObservedDatabase {
    constructor(...args) { this.db = new sqlite.DatabaseSync(...args); }
    exec(sql) { return this.db.exec(sql); }
    close() { this.db.close(); }
    prepare(sql) {
      const statement = this.db.prepare(sql);
      const observe = (row) => { transferredBytes += Buffer.byteLength(JSON.stringify(row)); return row; };
      return {
        all(...args) { return statement.all(...args).map(observe); },
        *iterate(...args) { for (const row of statement.iterate(...args)) yield observe(row); }
      };
    }
  }
  const result = ocs.readSessionEvents('s1', { dbPaths: [file], sqlite: { DatabaseSync: ObservedDatabase } });
  assert.equal(result.found, true);
  assert.equal(result.events[0].text, 'Run checks');
  assert.equal(result.events.length, 9);
  assert.equal(result.events.slice(1).reduce((sum, event) => sum + event.tokens.total, 0), 80);
  assert.equal(result.sessionCost, 2);
  assert.deepEqual(result.events[1].tools, ['shell']);
  assert.ok(transferredBytes < 32 * 1024, `unused payload crossed the SQLite boundary: ${transferredBytes} bytes`);
});

maybe('a running manual compaction clears idle without treating other compactions as terminal', () => {
  for (const status of ['running', 'completed', 'failed']) {
    for (const ended of [false, true]) {
      const file = makeCurrentDb({
        session: { id: 's1', created: T0, updated: T4 },
        messages: [{ id: 'answer', role: 'assistant', createdMs: T1, finish: ended ? 'stop' : 'tool-calls' }],
        extraRows: [
          ...(ended ? [{ id: 'idle', type: 'idle', createdMs: T2, data: JSON.stringify({ time: { created: T2 }, outcome: 'succeeded' }) }] : []),
          // Manual /compact starts with no new user; even a reversed clock
          // cannot leave the previous idle latched when its status is running.
          { id: 'compact', type: 'compaction', createdMs: T0, data: JSON.stringify({ time: { created: T0 }, status, reason: 'manual', summary: '', recent: '' }) }
        ]
      });
      const deps = { dbPaths: [file], sqlite };
      const meta = () => ocs.readSessionMeta(['s1'], deps).get('s1');
      assert.equal(meta().turnEnded, status === 'running' ? false : ended, `${status}, previous ended=${ended}`);
      assert.equal(sessionActivityState({ client: 'opencode', ...meta() }, T4), status === 'running' || !ended ? 'running' : 'ended');
      if (status === 'running') {
        const db = new sqlite.DatabaseSync(file);
        db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run('idle-after-compact', 's1', 'idle', ended ? 3 : 2, T3, T3, JSON.stringify({ time: { created: T3 }, outcome: 'succeeded' }));
        db.close();
        assert.equal(meta().turnEnded, true, 'a subsequent actual idle still ends the run');
      }
    }
  }
});

for (const missing of ['seq', 'time_created']) {
  maybe(`current detail falls back to legacy without ${missing} while metadata remains readable`, () => {
    const file = currentFixture();
    const db = new sqlite.DatabaseSync(file);
    db.exec(`ALTER TABLE session_message DROP COLUMN ${missing};
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
    db.prepare('INSERT INTO session VALUES (?,?,?)').run('s1', 'Legacy title', T0);
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('legacy-answer', 's1', T1, JSON.stringify({
      role: 'assistant', time: { created: T1 }, tokens: { input: 10 }, cost: 1, finish: 'stop'
    }));
    db.close();

    const deps = { dbPaths: [file], sqlite };
    const detail = ocs.readSessionEvents('s1', deps);
    assert.equal(detail.found, true);
    assert.equal(detail.sessionCost, 1);
    assert.equal(detail.events.length, 1);
    assert.equal(detail.events[0].tokens.total, 10);
    assert.equal(detail.events[0].timestamp, new Date(T1).toISOString());
    // Detail's stricter schema gate must not disable metadata's dynamic
    // timestamp/order fallback or replace current metadata with legacy values.
    assert.deepEqual(ocs.readSessionMeta(['s1'], deps).get('s1'), {
      startedAt: new Date(T0).toISOString(),
      lastUsedAt: new Date(T4).toISOString(),
      title: 'Greeting',
      projectPath: 'D:/repo',
      turnEnded: true
    });
  });
}

maybe('current metadata preserves session fields when message type is absent', () => {
  const file = currentFixture();
  const db = new sqlite.DatabaseSync(file);
  db.exec('ALTER TABLE session_message DROP COLUMN type');
  db.close();

  assert.deepEqual(ocs.readSessionMeta(['s1'], { dbPaths: [file], sqlite }).get('s1'), {
    startedAt: new Date(T0).toISOString(),
    lastUsedAt: new Date(T0).toISOString(),
    title: 'Greeting',
    projectPath: 'D:/repo'
  });
});

maybe('readSessionMeta caches unchanged DB stamps and returns isolated copies', () => {
  const file = currentFixture();
  const metaCache = new Map();
  let openCount = 0;
  class CountingDatabase extends sqlite.DatabaseSync {
    constructor(...args) {
      openCount += 1;
      super(...args);
    }
  }
  const deps = { dbPaths: [file], sqlite: { DatabaseSync: CountingDatabase }, metaCache };

  const first = ocs.readSessionMeta(['s1', 'missing'], deps);
  assert.equal(openCount, 1);
  assert.equal(first.get('s1').title, 'Greeting');

  // Mutating the returned map/object must not corrupt cached metadata.
  first.get('s1').title = 'Mutated';
  first.delete('s1');

  // Reordered, duplicate, and subset session IDs all hit the per-DB cache.
  const second = ocs.readSessionMeta(['missing', 's1', 's1'], deps);
  assert.equal(openCount, 1, 'cache hit must not reopen SQLite');
  assert.equal(second.get('s1').title, 'Greeting');

  // Anchored Today watch ticks query a subset of the allTime IDs; they must
  // reuse cached per-DB rows without reopening SQLite.
  const subset = ocs.readSessionMeta(['s1'], deps);
  assert.equal(openCount, 1, 'subset lookup must hit per-DB cache without reopening SQLite');
  assert.equal(subset.get('s1').title, 'Greeting');

  // Requesting an uncached ID queries SQLite for only the new ID and retains prior entries.
  const expanded = ocs.readSessionMeta(['s1', 'never-seen'], deps);
  assert.equal(openCount, 2, 'uncached ID queries SQLite once');
  assert.equal(expanded.get('s1').title, 'Greeting');
  assert.equal(expanded.has('never-seen'), false);
  ocs.readSessionMeta(['never-seen'], deps);
  assert.equal(openCount, 2, 'confirmed miss stays cached for the same DB stamp');
});

maybe('readSessionMeta invalidates cached metadata on main DB writes and WAL updates', () => {
  const file = currentFixture();
  const metaCache = new Map();
  let openCount = 0;
  class CountingDatabase extends sqlite.DatabaseSync {
    constructor(...args) {
      openCount += 1;
      super(...args);
    }
  }
  const deps = { dbPaths: [file], sqlite: { DatabaseSync: CountingDatabase }, metaCache };

  const initial = ocs.readSessionMeta(['s1'], deps).get('s1');
  assert.equal(openCount, 1);
  assert.equal(initial.turnEnded, true);

  // Main-DB write (DELETE journal mode): SQLite file change counter invalidates cache.
  const writer = new sqlite.DatabaseSync(file);
  writer.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
    'm5', 's1', 'user', 5, T4 + 1000, T4 + 1000,
    JSON.stringify({ time: { created: T4 + 1000 }, text: 'Follow up' })
  );
  writer.close();

  const afterMainWrite = ocs.readSessionMeta(['s1'], deps).get('s1');
  assert.equal(openCount, 2, 'main DB write must invalidate cache');
  assert.equal(afterMainWrite.turnEnded, false);
  assert.equal(afterMainWrite.lastUsedAt, new Date(T4 + 1000).toISOString());

  // Switch to WAL mode and keep a writer connection open so writes live in -wal.
  const walWriter = new sqlite.DatabaseSync(file);
  try {
    walWriter.exec('PRAGMA journal_mode = WAL');
    const afterWalEnable = ocs.readSessionMeta(['s1'], deps).get('s1');
    const opensAfterWalEnable = openCount;
    assert.equal(afterWalEnable.turnEnded, false);

    // Cached hit while WAL is unchanged.
    ocs.readSessionMeta(['s1'], deps);
    assert.equal(openCount, opensAfterWalEnable, 'unchanged WAL must hit cache');

    // Appending a frame to -wal must invalidate immediately.
    walWriter.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)').run(
      'm6', 's1', 'idle', 6, T4 + 2000, T4 + 2000,
      JSON.stringify({ time: { created: T4 + 2000 }, outcome: 'succeeded' })
    );
    const afterWalWrite = ocs.readSessionMeta(['s1'], deps).get('s1');
    assert.equal(openCount, opensAfterWalEnable + 1, 'WAL append must invalidate cache');
    assert.equal(afterWalWrite.turnEnded, true);
    assert.equal(afterWalWrite.lastUsedAt, new Date(T4 + 2000).toISOString());
    assert.equal(metaCache.size, 1, 'stamp updates replace the per-DB entry instead of accumulating dead snapshots');
  } finally {
    walWriter.close();
  }
});

maybe('readSessionMeta bounds its per-DB metadata cache to 64 databases', () => {
  const source = currentFixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cache-bound-'));
  try {
    const metaCache = new Map();
    const files = [];
    for (let i = 0; i < 70; i += 1) {
      const copy = path.join(dir, `opencode-${i}.db`);
      fs.copyFileSync(source, copy);
      files.push(copy);
      ocs.readSessionMeta(['s1'], { dbPaths: [copy], sqlite, metaCache });
    }
    assert.equal(metaCache.size, 64);
    assert.equal(metaCache.has(files[0]), false, 'oldest database entry must be evicted');
    assert.equal(metaCache.has(files[69]), true, 'newest database entry must remain cached');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

maybe('readSessionMeta does not cache partial or empty metadata after transient SQLite failures', () => {
  const file = currentFixture();
  // Add legacy v1 tables alongside v2 so a transient PRAGMA failure on session_v2
  // would previously fall through to the frozen v1 table and poison the cache.
  const seed = new sqlite.DatabaseSync(file);
  seed.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
    INSERT INTO session VALUES ('s1', 'Stale Legacy Title', '/legacy', ${T0});
  `);
  seed.close();

  const metaCache = new Map();
  let opens = 0;
  let failV2PragmaOnce = true;
  class FlakyDatabase extends sqlite.DatabaseSync {
    constructor(...args) {
      opens += 1;
      if (opens === 1) throw new Error('transient open failure');
      super(...args);
    }
    prepare(sql) {
      if (failV2PragmaOnce && sql.includes('PRAGMA table_info(session_v2)')) {
        failV2PragmaOnce = false;
        throw new Error('SQLITE_BUSY');
      }
      return super.prepare(sql);
    }
  }
  const deps = { dbPaths: [file], sqlite: { DatabaseSync: FlakyDatabase }, metaCache };
  const first = ocs.readSessionMeta(['s1'], deps);
  assert.equal(first.size, 0);
  assert.equal(metaCache.size, 0, 'transient open failure must not cache an empty result');

  const second = ocs.readSessionMeta(['s1'], deps);
  assert.equal(second.size, 0, 'transient v2 PRAGMA failure must not fall through to legacy schema');
  assert.equal(metaCache.size, 0, 'transient schema failure must not poison the cache');

  const third = ocs.readSessionMeta(['s1'], deps);
  assert.equal(opens, 3, 'healthy retry must reopen SQLite');
  assert.equal(third.get('s1').title, 'Greeting');
  assert.equal(metaCache.size, 1);
});

maybe('readSessionMeta uses indexed LIMIT 1 queries on OpenCode 2.x schemas with full parity', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-v2-idx-'));
  tmpDirs.push(tmp);
  const indexedFile = path.join(tmp, 'indexed.db');
  const unindexedFile = path.join(tmp, 'unindexed.db');

  const seed = (file, withIndexes) => {
    const db = new sqlite.DatabaseSync(file);
    withTransaction(db, () => {
      db.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      `);
      if (withIndexes) {
        db.exec(`
          CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
          CREATE INDEX session_message_session_time_created_id_idx ON session_message (session_id, time_created, id);
        `);
      }
      const insS = db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?)');
      const insM = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)');
      // 1) Ended session followed by settings switch + completed compaction + malformed trailing JSON.
      insS.run('s-ended', 'Ended', '/repo/a', T0, T4);
      insM.run('e1', 's-ended', 'user', 0, T1, T1, JSON.stringify({ time: { created: T1 }, text: 'hi' }));
      insM.run('e2', 's-ended', 'assistant', 1, T2, T2, JSON.stringify({ time: { created: T2 }, finish: 'stop' }));
      insM.run('e3', 's-ended', 'compaction', 2, T2 + 100, T2 + 100, JSON.stringify({ time: { created: T2 + 100 }, status: 'completed' }));
      insM.run('e4', 's-ended', 'model-switched', 3, T4, T4, JSON.stringify({ time: { created: T4 } }));
      insM.run('e5', 's-ended', 'assistant', 4, T2, T2, '{not-valid-json');
      // 2) Running compaction after idle with clock reversal across seq.
      insS.run('s-compact', 'Compacting', '/repo/b', T0, T4);
      insM.run('c1', 's-compact', 'assistant', 0, T3, T3, JSON.stringify({ time: { created: T3 }, finish: 'stop' }));
      insM.run('c2', 's-compact', 'idle', 1, T2, T2, JSON.stringify({ time: { created: T2 }, outcome: 'succeeded' }));
      insM.run('c3', 's-compact', 'compaction', 2, T1, T1, JSON.stringify({ time: { created: T1 }, status: 'running' }));
      // 3) In-flight assistant (no finish) after prior idle.
      insS.run('s-inflight', 'Running', '/repo/c', T0, T3);
      insM.run('f1', 's-inflight', 'idle', 0, T1, T1, JSON.stringify({ time: { created: T1 } }));
      insM.run('f2', 's-inflight', 'assistant', 1, T2, T2, JSON.stringify({ time: { created: T2 }, content: [] }));
      // 4) Session with no messages.
      insS.run('s-empty', 'Empty', '', T0, T4);
    });
    db.close();
  };

  seed(indexedFile, true);
  seed(unindexedFile, false);

  const ids = ['s-ended', 's-compact', 's-inflight', 's-empty', 's-missing'];
  const executedSql = [];
  class ObservingDatabase extends sqlite.DatabaseSync {
    prepare(sql) {
      executedSql.push(sql);
      return super.prepare(sql);
    }
  }

  const indexed = ocs.readSessionMeta(ids, { dbPaths: [indexedFile], sqlite: { DatabaseSync: ObservingDatabase }, cache: false });
  const unindexed = ocs.readSessionMeta(ids, { dbPaths: [unindexedFile], sqlite, cache: false });

  assert.deepEqual([...indexed.entries()], [...unindexed.entries()]);
  assert.equal(indexed.get('s-ended').turnEnded, true);
  assert.equal(indexed.get('s-ended').lastUsedAt, new Date(T2 + 100).toISOString());
  assert.equal(indexed.get('s-compact').turnEnded, false);
  assert.equal(indexed.get('s-compact').lastUsedAt, new Date(T3).toISOString());
  assert.equal(indexed.get('s-inflight').turnEnded, false);
  assert.equal(indexed.get('s-empty').lastUsedAt, new Date(T0).toISOString());
  assert.equal(executedSql.some((sql) => /\bROW_NUMBER\s*\(/i.test(sql)), false, 'indexed v2 schema must not scan with ROW_NUMBER()');
  assert.equal(executedSql.some((sql) => /\bMAX\s*\(/i.test(sql)), false, 'indexed v2 schema must not scan all rows with MAX()');

  // Absent-only requests must skip session_message queries completely.
  const absentSql = [];
  class AbsentDatabase extends sqlite.DatabaseSync {
    prepare(sql) {
      absentSql.push(sql);
      return super.prepare(sql);
    }
  }
  const absent = ocs.readSessionMeta(['not-in-db'], { dbPaths: [indexedFile], sqlite: { DatabaseSync: AbsentDatabase }, cache: false });
  assert.equal(absent.size, 0);
  assert.equal(absentSql.some((sql) => /FROM session_message/i.test(sql)), false);
});

maybe('readSessionMeta uses indexed LIMIT 1 queries on legacy OpenCode 1.x schemas with full parity', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-v1-idx-'));
  tmpDirs.push(tmp);
  const indexedFile = path.join(tmp, 'indexed.db');
  const unindexedFile = path.join(tmp, 'unindexed.db');

  const seed = (file, withIndex) => {
    const db = new sqlite.DatabaseSync(file);
    withTransaction(db, () => {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      `);
      if (withIndex) {
        db.exec('CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id)');
      }
      const insS = db.prepare('INSERT INTO session VALUES (?,?,?,?,?)');
      const insM = db.prepare('INSERT INTO message VALUES (?,?,?,?,?)');
      // Equal timestamps must tie-break by id DESC, and malformed tail JSON must be skipped.
      insS.run('s1', 'Legacy', '/legacy', T0, T4);
      insM.run('m_a', 's1', T2, T2, JSON.stringify({ role: 'assistant', time: { created: T2 }, finish: 'tool-calls' }));
      insM.run('m_z', 's1', T2, T2, JSON.stringify({ role: 'assistant', time: { created: T2 }, finish: 'stop' }));
      insM.run('m_zz', 's1', T2, T2, 'not-json');
      insS.run('s2', 'Waiting', '/legacy', T0, T3);
      insM.run('u1', 's2', T3, T3, JSON.stringify({ role: 'user', time: { created: T3 } }));
    });
    db.close();
  };

  seed(indexedFile, true);
  seed(unindexedFile, false);

  const executedSql = [];
  class ObservingDatabase extends sqlite.DatabaseSync {
    prepare(sql) {
      executedSql.push(sql);
      return super.prepare(sql);
    }
  }
  const indexed = ocs.readSessionMeta(['s1', 's2'], { dbPaths: [indexedFile], sqlite: { DatabaseSync: ObservingDatabase }, cache: false });
  const unindexed = ocs.readSessionMeta(['s1', 's2'], { dbPaths: [unindexedFile], sqlite, cache: false });
  assert.deepEqual([...indexed.entries()], [...unindexed.entries()]);
  assert.equal(indexed.get('s1').turnEnded, true);
  assert.equal(indexed.get('s2').turnEnded, false);
  assert.equal(executedSql.some((sql) => /\bROW_NUMBER\s*\(/i.test(sql)), false);
  assert.equal(executedSql.some((sql) => /\bMAX\s*\(/i.test(sql)), false);
});

maybe('readSessionMeta falls back when time_created is nullable or indexes are partial/mixed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-fallback-'));
  tmpDirs.push(tmp);
  const nullableFile = path.join(tmp, 'nullable.db');
  const db = new sqlite.DatabaseSync(nullableFile);
  withTransaction(db, () => {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL);
      CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
    `);
    db.prepare('INSERT INTO session VALUES (?,?,?)').run('s1', 'Nullable', T0);
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m1', 's1', T1, JSON.stringify({ role: 'user', time: { created: T1 } }));
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m2', 's1', null, JSON.stringify({ role: 'assistant', time: { created: T4 }, finish: 'stop' }));
  });
  db.close();

  const meta = ocs.readSessionMeta(['s1'], { dbPaths: [nullableFile], sqlite, cache: false }).get('s1');
  assert.equal(meta.lastUsedAt, new Date(T4).toISOString());
  assert.equal(meta.turnEnded, true);

  // Partial and mixed-direction indexes must not activate the LIMIT 1 fast path.
  const mixedFile = path.join(tmp, 'mixed.db');
  const mdb = new sqlite.DatabaseSync(mixedFile);
  withTransaction(mdb, () => {
    mdb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER NOT NULL);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX message_partial_idx ON message (session_id, time_created, id) WHERE time_created > 0;
      CREATE INDEX message_mixed_idx ON message (session_id, time_created DESC, id ASC);
    `);
    mdb.prepare('INSERT INTO session VALUES (?,?,?)').run('s1', 'Mixed', T0);
    mdb.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m_a', 's1', T2, JSON.stringify({ role: 'assistant', time: { created: T2 }, finish: 'tool-calls' }));
    mdb.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m_z', 's1', T2, JSON.stringify({ role: 'assistant', time: { created: T2 }, finish: 'stop' }));
  });
  mdb.close();

  const mixedSql = [];
  class MixedObserver extends sqlite.DatabaseSync {
    prepare(sql) {
      mixedSql.push(sql);
      return super.prepare(sql);
    }
  }
  const mixedMeta = ocs.readSessionMeta(['s1'], { dbPaths: [mixedFile], sqlite: { DatabaseSync: MixedObserver }, cache: false }).get('s1');
  assert.equal(mixedMeta.turnEnded, true);
  assert.equal(mixedMeta.lastUsedAt, new Date(T2).toISOString());
  assert.equal(mixedSql.some((sql) => /\bROW_NUMBER\s*\(/i.test(sql)), true, 'mixed-direction index must fall back for multi-column tie-breaking');

  // Non-BINARY index collations (e.g. COLLATE NOCASE) cannot satisfy BINARY equality/order lookups.
  const nocaseFile = path.join(tmp, 'nocase.db');
  const ndb = new sqlite.DatabaseSync(nocaseFile);
  withTransaction(ndb, () => {
    ndb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, time_created INTEGER NOT NULL);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX message_nocase_idx ON message (session_id COLLATE NOCASE, time_created, id);
    `);
    ndb.prepare('INSERT INTO session VALUES (?,?,?)').run('s1', 'NoCase', T0);
    ndb.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m1', 's1', T2, JSON.stringify({ role: 'assistant', time: { created: T2 }, finish: 'stop' }));
  });
  ndb.close();

  const nocaseSql = [];
  class NoCaseObserver extends sqlite.DatabaseSync {
    prepare(sql) {
      nocaseSql.push(sql);
      return super.prepare(sql);
    }
  }
  const nocaseMeta = ocs.readSessionMeta(['s1'], { dbPaths: [nocaseFile], sqlite: { DatabaseSync: NoCaseObserver }, cache: false }).get('s1');
  assert.equal(nocaseMeta.turnEnded, true);
  assert.equal(nocaseMeta.lastUsedAt, new Date(T2).toISOString());
  assert.equal(nocaseSql.some((sql) => /\bROW_NUMBER\s*\(/i.test(sql)), true, 'NOCASE index must fall back for turn boundary');
  assert.equal(nocaseSql.some((sql) => /\bMAX\s*\(/i.test(sql)), true, 'NOCASE index must fall back for lastMessageMs');
});

maybe('readSessionMeta reads parent_id across v2 and legacy schemas while ignoring empty, self, and missing columns', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-parent-'));
  tmpDirs.push(tmp);
  const v2File = path.join(tmp, 'opencode-v2.db');
  const db = new sqlite.DatabaseSync(v2File);
  withTransaction(db, () => {
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        fork_session_id TEXT,
        title TEXT,
        directory TEXT,
        time_created INTEGER,
        time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        type TEXT,
        seq INTEGER,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT
      );
    `);
    const ins = db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)');
    ins.run('ses_main', null, null, 'Main conversation', '/repo', T0, T1);
    ins.run('ses_sub', ' ses_main ', null, 'Explore (@explore subagent)', '/repo', T1, T2);
    ins.run('ses_nested', 'ses_sub', null, 'Nested (@plan subagent)', '/repo', T2, T3);
    ins.run('ses_self', 'ses_self', null, 'Self link', '/repo', T0, T1);
    ins.run('ses_blank', '   ', null, 'Blank parent', '/repo', T0, T1);
    ins.run('ses_fork', null, 'ses_main', 'Forked conversation', '/repo', T1, T2);
  });
  db.close();

  const metaCache = new Map();
  const v2Meta = ocs.readSessionMeta(
    ['ses_main', 'ses_sub', 'ses_nested', 'ses_self', 'ses_blank', 'ses_fork'],
    { dbPaths: [v2File], sqlite, metaCache }
  );
  assert.equal(v2Meta.get('ses_main').parentSessionId, undefined);
  assert.equal(v2Meta.get('ses_sub').parentSessionId, 'ses_main');
  assert.equal(v2Meta.get('ses_nested').parentSessionId, 'ses_sub');
  assert.equal(v2Meta.get('ses_self').parentSessionId, undefined);
  assert.equal(v2Meta.get('ses_blank').parentSessionId, undefined);
  assert.equal(v2Meta.get('ses_fork').parentSessionId, undefined);

  // Cached reads preserve parentSessionId and return isolated copies.
  v2Meta.get('ses_sub').parentSessionId = 'mutated';
  const cached = ocs.readSessionMeta(['ses_sub'], { dbPaths: [v2File], sqlite, metaCache });
  assert.equal(cached.get('ses_sub').parentSessionId, 'ses_main');

  // Legacy 1.x `session` table also exposes `parent_id`.
  const legacyChild = makeDb({
    session: { id: 'leg_sub', parentId: 'leg_main', title: 'Legacy child', created: T0, updated: T1 }
  });
  const legacySelf = makeDb({
    session: { id: 'leg_self', parentId: 'leg_self', title: 'Legacy self', created: T0, updated: T1 }
  });
  assert.equal(ocs.readSessionMeta(['leg_sub'], { dbPaths: [legacyChild], sqlite, cache: false }).get('leg_sub').parentSessionId, 'leg_main');
  assert.equal(ocs.readSessionMeta(['leg_self'], { dbPaths: [legacySelf], sqlite, cache: false }).get('leg_self').parentSessionId, undefined);

  // Databases without a `parent_id` column stay readable and omit parentSessionId.
  const withoutParentCol = makeCurrentDb({
    session: { id: 'no_col', title: 'Old schema', directory: '/repo', created: T0, updated: T1 }
  });
  const oldMeta = ocs.readSessionMeta(['no_col'], { dbPaths: [withoutParentCol], sqlite, cache: false }).get('no_col');
  assert.equal(oldMeta.title, 'Old schema');
  assert.equal(oldMeta.parentSessionId, undefined);
});

maybe('resolveSessionMetadata and applySessionMetadata forward OpenCode parentSessionId including parent-only rows', () => {
  // Parent-only metadata (empty timestamps, title, and project) still passes the write guard.
  const parentOnly = ocs.resolveSessionMetadata(new Set(['sub_only', 'self_only']), {
    deps: {
      readOpencodeMeta: () => new Map([
        ['sub_only', { startedAt: '', lastUsedAt: '', title: '', parentSessionId: ' ses_root ' }],
        ['self_only', { startedAt: '', lastUsedAt: '', title: '', parentSessionId: 'self_only' }]
      ])
    },
    home: os.tmpdir(),
    projectIdentity: () => ({}),
    resolveProjects: false
  });
  assert.equal(parentOnly.get('sub_only')?.parentSessionId, 'ses_root');
  assert.equal(parentOnly.has('self_only'), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocsess-apply-'));
  tmpDirs.push(tmp);
  const file = path.join(tmp, 'opencode.db');
  const db = new sqlite.DatabaseSync(file);
  withTransaction(db, () => {
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)');
    const ins = db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?)');
    ins.run('ses_main', null, 'Main task', '/repo', T0, T1);
    ins.run('ses_child', 'ses_main', 'Inspect code (@explore subagent)', '/repo', T1, T2);
    ins.run('ses_only_parent', 'ses_main', '', '', null, null);
  });
  db.close();

  const periods = {
    today: {
      sessions: {
        'opencode:ses_main': { client: 'opencode', sessionId: 'ses_main', totalTokens: 100 },
        'opencode:ses_child': { client: 'opencode', sessionId: 'ses_child', totalTokens: 40 },
        'opencode:ses_only_parent': { client: 'opencode', sessionId: 'ses_only_parent', totalTokens: 20 }
      }
    }
  };
  applySessionMetadata(periods, tmp, {
    opencodeDeps: { dbPaths: [file], sqlite, cache: false },
    resolveProjects: false,
    metadataCache: new Map(),
    resolvedSessionKeys: new Set(),
    attemptedSessionKeys: new Set()
  });

  assert.equal(periods.today.sessions['opencode:ses_main'].parentSessionId, undefined);
  assert.equal(periods.today.sessions['opencode:ses_child'].parentSessionId, 'ses_main');
  assert.equal(periods.today.sessions['opencode:ses_child'].title, 'Inspect code (@explore subagent)');
  assert.equal(periods.today.sessions['opencode:ses_only_parent'].parentSessionId, 'ses_main');
});
