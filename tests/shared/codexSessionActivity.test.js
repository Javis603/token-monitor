'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const activity = require('../../src/shared/providers/codex/sessionActivity');
const live = require('../../src/shared/sessionLive');
const usage = require('../../src/shared/usage');
const { collectUsageOnce, startCollector } = require('../../src/shared/collector');
const presentation = require('../../src/electron/renderer/edgeDock/presentation');
const rows = require('../../src/electron/renderer/sessionRows');
const archive = require('../../src/shared/usage/sessionUsageArchive');
const { serializeSyncPayload } = require('../../src/shared/syncPayload');
const { withTransaction } = require('../helpers/sqliteFixture');

const now = Date.parse('2026-10-08T12:00:00Z');
const boot = now - 120_000;
const nativeId = '11111111-1111-4111-8111-111111111111';
const entry = (type, payload) => JSON.stringify({ type, payload });
const question = entry('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'question', arguments: 'private question' });
const started = entry('event_msg', { type: 'task_started' });
const answer = entry('response_item', { type: 'function_call_output', call_id: 'question', output: 'private answer' });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-activity-'));
  const codexRoot = path.join(home, '.codex', 'sessions');
  const dir = path.join(codexRoot, '2026', '10', '08');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-10-08T12-00-00-${nativeId}.jsonl`);
  const id = path.basename(file, '.jsonl');
  const write = (lines) => {
    fs.writeFileSync(file, [entry('session_meta', { id: nativeId }), ...lines].join('\n') + '\n');
    fs.utimesSync(file, new Date(now), new Date(now));
  };
  const t3Dir = path.join(home, '.t3', 'userdata');
  fs.mkdirSync(t3Dir, { recursive: true });
  const runtimeFile = path.join(t3Dir, 'server-runtime.json');
  fs.writeFileSync(runtimeFile, JSON.stringify({ version: 1, pid: 1234, startedAt: new Date(boot).toISOString() }));
  const db = new DatabaseSync(path.join(t3Dir, 'statev2.sqlite'));
  withTransaction(db, () => {
    db.exec(`
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT, updated_at TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, driver TEXT, provider TEXT, status TEXT, last_run_ordinal INTEGER, updated_at TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, provider_thread_id TEXT, ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT);
      CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, thread_id TEXT, provider_thread_id TEXT, run_id TEXT, status TEXT, completed_at TEXT);
      CREATE TABLE orchestration_v2_projection_runtime_requests (node_id TEXT, thread_id TEXT, status TEXT, resolved_at TEXT, kind TEXT, created_at TEXT, payload_json TEXT);
    `);
    db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, ?)').run('app', 'T3 title', new Date(now).toISOString());
    db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'provider', 'app', 'codex', 'custom-codex', 'active', 1, new Date(now).toISOString(), JSON.stringify({ nativeThreadRef: { nativeId } }));
    db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id, provider_thread_id, ordinal, status, requested_at) VALUES (?, ?, ?, ?, ?)').run('run', 'provider', 1, 'running', new Date(now - 5000).toISOString());
    db.prepare('INSERT INTO orchestration_v2_projection_nodes VALUES (?, ?, ?, ?, ?, NULL)').run('node', 'app', 'provider', 'run', 'waiting');
    db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, NULL, ?, ?, ?)').run(
      'node', 'app', 'pending', 'user_input', new Date(now - 1000).toISOString(), JSON.stringify({ responseCapability: { type: 'live' }, prompt: 'PRIVATE' }));
  });
  const catalog = new DatabaseSync(path.join(home, '.codex', 'state_5.sqlite'));
  withTransaction(catalog, () => {
    catalog.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, updated_at INTEGER, title TEXT)');
    catalog.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(nativeId, file, Math.floor(now / 1000), 'Native title');
  });
  t.after(() => { if (db.isOpen) db.close(); if (catalog.isOpen) catalog.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const options = { homeDir: home, env: {}, now, readProcessStarts: async () => new Map([[1234, boot - 1000]]) };
  const key = 'codex:' + id;
  const session = { client: 'codex', sessionId: id, totalTokens: 100, lastUsedAt: new Date(now).toISOString() };
  const summary = () => Object.fromEntries(['today', 'month', 'allTime'].map(name => [name, { sessions: { [key]: { ...session } } }]));
  return { home, db, catalog, file, id, key, write, options, summary, runtimeFile };
}

test('pre-token sessions carry effort from the existing activity transcript read', async t => {
  const f = fixture(t);
  f.write([started, entry('turn_context', { effort: 'xhigh' })]);
  const summary = { today: { sessions: {} }, month: { sessions: {} }, allTime: { sessions: {} } };
  const result = await activity.readSessionActivity(summary, f.options);
  assert.equal(result.sessions[f.key].reasoningEffort, 'xhigh');
  const next = activity.projectSessionActivity(summary, result, now);
  assert.equal(presentation.recentSessionRows({ periods: next, nativeSessions: next.nativeSessions })[0].reasoningEffort, 'xhigh');
});

test('resumed archived sessions agree on pre-token effort across Sessions and Dock', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture(t);
  for (const effort of ['low', null, undefined]) {
    f.write([started, ...(effort === undefined ? [] : [entry('turn_context', { effort })])]);
    const summary = f.summary();
    for (const name of ['today', 'month', 'allTime']) {
      Object.assign(summary[name].sessions[f.key], { archived: true, reasoningEffort: 'high', costUsd: 1,
        models: { saved: 100 }, lastUsedAt: new Date(now - 3600000).toISOString() });
    }
    const result = await activity.readSessionActivity(summary, { ...f.options, codexDeps: { cache: new Map() } });
    const next = activity.projectSessionActivity(summary, result, now);
    const [sessionRow] = rows.sessionRowsForPeriod(next.today, { nativeSessions: next.nativeSessions.today, now: new Date(now) });
    const [dockRow] = presentation.recentSessionRows({ periods: next, nativeSessions: next.nativeSessions });
    assert.equal(sessionRow.reasoningEffort, effort ?? null, `Sessions replaces archived high with ${effort}`);
    assert.equal(dockRow.reasoningEffort, effort ?? null);
    assert.equal(sessionRow.value, 100); assert.equal(sessionRow.cost, 1);
    assert.equal(dockRow.totalTokens, 100); assert.equal(dockRow.costUsd, 1);
    assert.equal(summary.today.sessions[f.key].reasoningEffort, 'high', 'native projection leaves accounting untouched');
  }
});

test('large Codex session metadata verifies T3 identity with bounded header reads', async t => {
  const f = fixture(t);
  const header = entry('session_meta', { instructions: 'x'.repeat(160_000), id: nativeId });
  fs.writeFileSync(f.file, [header, started, 'x'.repeat(2 * 1024 * 1024)].join('\n') + '\n');
  fs.utimesSync(f.file, new Date(now), new Date(now));
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
  const watched = new Set();
  let bytesRead = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (file === fs.realpathSync(f.file)) watched.add(fd);
    return fd;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    const bytes = read(fd, ...args);
    if (watched.has(fd)) bytesRead += bytes;
    return bytes;
  });
  t.mock.method(fs, 'closeSync', fd => { watched.delete(fd); return close(fd); });
  const result = await activity.readSessionActivity(f.summary(), f.options);
  assert.equal(result.readings.get(f.id)?.state, 'waiting');
  assert.ok(bytesRead < 256 * 1024, 'discovery stops after the header rather than loading the transcript body');
  fs.writeFileSync(f.file, [entry('session_meta', { instructions: 'x'.repeat(160_000), id: 'wrong-identity' }), started].join('\n') + '\n');
  fs.utimesSync(f.file, new Date(now), new Date(now));
  assert.equal((await activity.readSessionActivity(f.summary(), f.options)).readings.size, 0);
  bytesRead = 0;
  fs.writeFileSync(f.file, entry('session_meta', { instructions: 'x'.repeat(8 * 1024 * 1024), id: nativeId }) + '\n');
  fs.utimesSync(f.file, new Date(now), new Date(now));
  assert.equal((await activity.readSessionActivity(f.summary(), f.options)).readings.size, 0,
    'an incomplete over-limit header never invents an identity from the filename');
  assert.equal(bytesRead, 8 * 1024 * 1024, 'oversized headers retain the hard read ceiling');
});

test('native Codex activity requires a verified metadata header before admitting archived rows', async t => {
  t.mock.method(Date, 'now', () => now);
  const headers = [
    ['valid', entry('session_meta', { id: nativeId }), true],
    ['malformed', '{invalid-json}', false],
    ['incomplete', '{"type":"session_meta","payload":', false],
    ['missing metadata', entry('event_msg', { type: 'irrelevant' }), false],
    ['missing id', entry('session_meta', {}), false],
    ['empty id', entry('session_meta', { id: '' }), false],
    ['oversized', entry('session_meta', { id: nativeId, instructions: 'x'.repeat(8 * 1024 * 1024) }), false]
  ];
  for (const [label, header, verified] of headers) for (const expected of ['running', 'waiting']) {
    await t.test(`${label}/${expected}`, async t => {
      const f = fixture(t); fs.unlinkSync(f.runtimeFile);
      const original = f.summary();
      for (const name of ['today', 'month', 'allTime']) original[name] = {
        ...usage.emptyPeriod(), totalTokens: 100, costUsd: 1,
        sessions: { [f.key]: { ...original[name].sessions[f.key], costUsd: 1, turnEnded: true } }
      };
      const retained = archive.captureSessionUsageArchive({}, original, new Date(now));
      const summary = archive.applySessionUsageArchive(Object.fromEntries(['today', 'month', 'allTime']
        .map(name => [name, usage.emptyPeriod()])), retained, { now: new Date(now) });
      assert.equal(summary.today.sessions[f.key].archived, true);
      const before = JSON.stringify(summary);
      fs.writeFileSync(f.file, [header, started, ...(expected === 'waiting' ? [question] : [])].join('\n') + '\n');
      fs.utimesSync(f.file, new Date(now), new Date(now));
      const result = await activity.readSessionActivity(summary, f.options);
      assert.equal(Object.keys(result.sessions).length, verified ? 1 : 0);
      assert.equal(result.readings.size, verified ? 1 : 0);
      const next = activity.projectSessionActivity(summary, result, now) || summary;
      for (const name of ['today', 'month', 'allTime']) {
        const list = rows.sessionRowsForPeriod(next[name], { nativeSessions: next.nativeSessions?.[name], now: new Date(now) });
        assert.equal(list.length, 1);
        assert.equal(list[0].activityState, verified ? expected : 'idle');
        assert.equal(list[0].value, 100); assert.equal(list[0].cost, 1);
        assert.equal(next[name].sessions, summary[name].sessions);
        assert.equal(next[name].totalTokens, 100); assert.equal(next[name].costUsd, 1);
      }
      const display = { periods: next, nativeSessions: next.nativeSessions };
      const views = [presentation.recentSessionRows(display), ...presentation.buildEdgeDockCells(display, {
        items: [{ type: 'limit', provider: 'codex' }, { type: 'stat', metric: presentation.SESSIONS_METRIC }]
      }).map(cell => cell.sessions)];
      for (const view of views) {
        assert.equal(view.length, 1);
        assert.equal(live.sessionActivityState(view[0], now), verified ? expected : 'idle');
        assert.equal(presentation.waitingSessionSummary(view, now).count, verified && expected === 'waiting' ? 1 : 0);
      }
      assert.equal(JSON.stringify(summary), before);
      // The same gate also protects new pre-token sessions without usage rows.
      const empty = Object.fromEntries(['today', 'month', 'allTime'].map(name => [name, usage.emptyPeriod()]));
      assert.equal(Object.keys((await activity.readSessionActivity(empty, f.options)).sessions).length, verified ? 1 : 0);
    });
  }
});

test('resumed historical Codex question appears in Today before new usage without duplicating other periods', async t => {
  const f = fixture(t); fs.unlinkSync(f.runtimeFile); f.write([started, question]);
  const clock = new Date(2026, 9, 9, 0, 1).getTime();
  let displayClock = clock;
  t.mock.method(Date, 'now', () => displayClock);
  fs.utimesSync(f.file, new Date(clock), new Date(clock));
  const summary = f.summary(); summary.today = usage.emptyPeriod();
  for (const name of ['month', 'allTime']) Object.assign(summary[name].sessions[f.key], {
    turnEnded: true, lastUsedAt: new Date(clock - 86400_000).toISOString()
  });
  const options = { ...f.options, now: clock };
  const next = activity.projectSessionActivity(summary, await activity.readSessionActivity(summary, options), clock);
  const [row] = rows.sessionRowsForPeriod(next.today, { nativeSessions: next.nativeSessions.today, now: new Date(clock) });
  assert.equal(row.activityState, 'waiting');
  assert.equal(row.tokenDataUnavailable, true);
  assert.equal(next.today.totalTokens, 0);
  assert.equal(next.nativeSessions.month[f.key], undefined);
  assert.equal(next.nativeSessions.allTime[f.key], undefined);
  for (const name of ['month', 'allTime']) {
    assert.equal(next[name].sessions, summary[name].sessions, 'accounting maps remain shared');
    assert.equal(live.sessionActivityState(live.sessionWithActivity(next[name], f.key), clock), 'waiting');
    assert.equal(next[name].sessions[f.key].totalTokens, 100);
    assert.equal(summary[name].sessions[f.key].liveActivity, undefined);
  }

  const display = { periods: next, nativeSessions: next.nativeSessions };
  const homeRows = presentation.recentSessionRows(display, 5, { includeRunningBeyondCap: true });
  const dockCells = presentation.buildEdgeDockCells(display, { items: [
    { type: 'limit', provider: 'codex' }, { type: 'stat', metric: presentation.SESSIONS_METRIC }
  ] });
  for (const view of [homeRows, ...dockCells.map((cell) => cell.sessions)]) {
    assert.equal(view.length, 1);
    assert.equal(live.sessionActivityState(view[0], clock), 'waiting');
    assert.equal(view[0].totalTokens, 100);
    assert.equal(presentation.waitingSessionSummary(view, clock).count, 1);
  }
  const accounted = { ...next, today: summary.month };
  const replaced = activity.projectSessionActivity(accounted, await activity.readSessionActivity(accounted, options), clock + 1000);
  assert.equal(replaced.nativeSessions.today[f.key], undefined);
  assert.equal(rows.sessionRowsForPeriod(replaced.today, { nativeSessions: replaced.nativeSessions.today }).length, 1);
  let current = next;
  for (const [lines, expected, offset] of [
    [[started, question, answer], 'running', 2000],
    [[started, question, answer, entry('event_msg', { type: 'task_complete' })], 'idle', 4000]
  ]) {
    f.write(lines);
    const observedAt = clock + offset;
    fs.utimesSync(f.file, new Date(observedAt), new Date(observedAt));
    displayClock = observedAt;
    current = activity.projectSessionActivity(current,
      await activity.readSessionActivity(current, { ...options, now: observedAt }), observedAt);
    for (const name of ['month', 'allTime']) {
      assert.equal(live.sessionActivityState(live.sessionWithActivity(current[name], f.key), observedAt), expected);
      assert.equal(current[name].sessions, summary[name].sessions);
    }
    const views = presentation.recentSessionRows({ periods: current, nativeSessions: current.nativeSessions });
    assert.equal(views.length, 1);
    assert.equal(live.sessionActivityState(views[0], observedAt), expected);
    assert.equal(presentation.waitingSessionSummary(views, observedAt).count, 0);
  }
});

test('archived historical rows do not hide a resumed native question in Home or Dock', async t => {
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  for (const flag of ['archived', 'deleted', 'sourceDeleted']) {
    const f = fixture(t); fs.unlinkSync(f.runtimeFile); f.write([started, question]);
    const summary = f.summary(); summary.today = usage.emptyPeriod();
    for (const name of ['month', 'allTime']) Object.assign(summary[name].sessions[f.key], {
      [flag]: true, turnEnded: true, lastUsedAt: new Date(now - 86400_000).toISOString()
    });
    const next = activity.projectSessionActivity(summary, await activity.readSessionActivity(summary, f.options), clock);
    const views = display => [presentation.recentSessionRows(display),
      ...presentation.buildEdgeDockCells(display, { items: [
        { type: 'limit', provider: 'codex' }, { type: 'stat', metric: presentation.SESSIONS_METRIC }
      ] }).map(cell => cell.sessions)];
    for (const view of views({ periods: next, nativeSessions: next.nativeSessions })) {
      assert.equal(view.length, 1, flag);
      assert.equal(live.sessionActivityState(view[0], clock), 'waiting', flag);
      assert.equal(presentation.waitingSessionSummary(view, clock).count, 1);
    }
    assert.equal(next.month.sessions, summary.month.sessions);
    assert.equal(next.month.sessions[f.key][flag], true);
    assert.equal(next.month.sessions[f.key].totalTokens, 100);
    // The first new usage replaces the native row and also beats the archived
    // Month presentation row, without changing the retained historical values.
    const accounted = { ...next, today: { sessions: { [f.key]: {
      ...summary.month.sessions[f.key], [flag]: false, totalTokens: 10,
      turnEnded: false, waitingForInput: true, lastUsedAt: new Date(clock).toISOString()
    } } } };
    const replaced = activity.projectSessionActivity(accounted, await activity.readSessionActivity(accounted, f.options), clock);
    assert.equal(replaced.nativeSessions.today[f.key], undefined);
    for (const view of views({ periods: replaced, nativeSessions: replaced.nativeSessions })) {
      assert.equal(view.length, 1);
      assert.equal(live.sessionActivityState(view[0], clock), 'waiting');
      assert.equal(view[0].totalTokens, 10);
    }
  }
});

test('same-day archived Codex question survives discovery and Sessions dedup without changing usage', async t => {
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const projection = require('../../src/shared/sessionActivityProjection');
  for (const flag of ['archived', 'deleted', 'sourceDeleted']) {
    clock = now;
    const f = fixture(t); fs.unlinkSync(f.runtimeFile); f.write([started, question]);
    const original = f.summary();
    for (const name of ['today', 'month', 'allTime']) {
      original[name] = { ...usage.emptyPeriod(), totalTokens: 100, costUsd: 1,
        sessions: { [f.key]: { ...original[name].sessions[f.key], costUsd: 1, models: { test: 100 } } } };
    }
    const retained = archive.captureSessionUsageArchive({}, original, new Date(now));
    const summary = archive.applySessionUsageArchive(Object.fromEntries(['today', 'month', 'allTime']
      .map(name => [name, usage.emptyPeriod()])), retained, { now: new Date(now) });
    assert.equal(summary.today.sessions[f.key].archived, true);
    if (flag !== 'archived') for (const name of ['today', 'month', 'allTime']) {
      delete summary[name].sessions[f.key].archived; summary[name].sessions[f.key][flag] = true;
    }
    const before = JSON.stringify(summary);
    let current = summary;
    for (const [lines, expected, offset] of [
      [[started, question], 'waiting', 0], [[started, question, answer], 'running', 1000],
      [[started, question, answer, entry('event_msg', { type: 'task_complete' })], 'idle', 2000]
    ]) {
      clock = now + offset; f.write(lines); fs.utimesSync(f.file, new Date(clock), new Date(clock));
      const projected = activity.projectSessionActivity(current,
        await activity.readSessionActivity(current, { ...f.options, now: clock }), clock);
      current = projection.applyActivityPatch(current, projection.activityPatch(current, projected));
      for (const name of ['today', 'month', 'allTime']) {
        const list = rows.sessionRowsForPeriod(current[name], { nativeSessions: current.nativeSessions[name], now: new Date(clock) });
        assert.equal(list.length, 1, `${flag}/${name}`); assert.equal(list[0].activityState, expected);
        assert.equal(list[0].value, 100); assert.equal(list[0].cost, 1);
        assert.equal(current[name].sessions, summary[name].sessions);
        assert.equal(current[name].totalTokens, 100); assert.equal(current[name].costUsd, 1);
      }
      const display = { periods: current, nativeSessions: current.nativeSessions };
      const views = [presentation.recentSessionRows(display), ...presentation.buildEdgeDockCells(display, {
        items: [{ type: 'limit', provider: 'codex' }, { type: 'stat', metric: presentation.SESSIONS_METRIC }]
      }).map(cell => cell.sessions)];
      for (const view of views) {
        assert.equal(view.length, 1); assert.equal(live.sessionActivityState(view[0], clock), expected);
        assert.equal(presentation.waitingSessionSummary(view, clock).count, expected === 'waiting' ? 1 : 0);
      }
    }
    assert.equal(JSON.stringify(summary), before);
  }
});

test('completed resumed transcripts publish one idle observation without renewing its timestamp', async t => {
  t.mock.method(Date, 'now', () => now + 60_000);
  const f = fixture(t); fs.unlinkSync(f.runtimeFile); f.write([entry('event_msg', { type: 'task_complete' })]);
  let summary = f.summary(); summary.today = usage.emptyPeriod();
  const observations = [];
  for (const offset of [1000, 12000, 23000]) {
    const clock = now + offset;
    const next = activity.projectSessionActivity(summary,
      await activity.readSessionActivity(summary, { ...f.options, now: clock }), clock) || summary;
    observations.push(require('../../src/shared/sessionActivityProjection').activityPatch(summary, next).observations.length);
    assert.equal(live.sessionWithActivity(next.month, f.key).liveActivity.observedAt, new Date(now).toISOString());
    summary = next;
  }
  assert.deepEqual(observations, [1, 0, 0]);
});

test('historical multi-UUID rollout candidates require the actual header identity', async t => {
  t.mock.method(Date, 'now', () => now + 60_000);
  for (const order of ['native-first', 'native-last']) {
    const f = fixture(t);
    f.catalog.close();
    for (const name of fs.readdirSync(path.join(f.home, '.codex'))) {
      if (name.startsWith('state_5.sqlite')) fs.rmSync(path.join(f.home, '.codex', name));
    }
    const other = '22222222-2222-4222-8222-222222222222';
    const suffix = order === 'native-first' ? `${nativeId}-${other}` : `${other}-${nativeId}`;
    const id = `rollout-2026-10-01T12-00-00-${suffix}`, key = `codex:${id}`;
    const dir = path.join(f.home, '.codex', 'sessions', '2026', '10', '01');
    fs.mkdirSync(dir, { recursive: true }); fs.rmSync(f.file, { force: true });
    const file = path.join(dir, id + '.jsonl');
    const historicalTime = now - 7 * 86400_000;
    const write = (headerId, modifiedAt) => {
      fs.writeFileSync(file, [entry('session_meta', { id: headerId }), started].join('\n') + '\n');
      fs.utimesSync(file, new Date(modifiedAt), new Date(modifiedAt));
    };
    const row = { client: 'codex', sessionId: id, totalTokens: 100,
      turnEnded: true, lastUsedAt: new Date(historicalTime).toISOString() };
    const summary = { today: usage.emptyPeriod(), month: { sessions: { [key]: row } }, allTime: { sessions: { [key]: row } } };
    write(nativeId, historicalTime);
    const read = await activity.readSessionActivity(summary, f.options);
    const next = activity.projectSessionActivity(summary, read, now);
    assert.equal(live.sessionActivityState(live.sessionWithActivity(next.month, key), now), 'waiting', order);
    assert.equal(next.month.sessions, summary.month.sessions);
    assert.equal(next.month.sessions[key].totalTokens, 100);
    // Keep the changed header visible even if both writes receive the same ctime.
    write(other, historicalTime + 1000);
    assert.equal((await activity.readSessionActivity(summary, f.options)).readings.size, 0, 'a filename candidate is not proof');
  }
});

test('T3 terminal observations keep completion time, expire and yield to a resumed native Codex question', async t => {
  t.mock.method(Date, 'now', () => now + 60_000);
  const f = fixture(t); f.write([started]);
  fs.utimesSync(f.file, new Date(now - 2000), new Date(now - 2000));
  const completedAt = new Date(now - 1000).toISOString();
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ?").run(completedAt);
  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'");
  const first = await activity.readSessionActivity(f.summary(), f.options);
  assert.deepEqual(first.readings.get(f.id), { state: 'idle', observedAt: completedAt });
  const projected = activity.projectSessionActivity(f.summary(), first, now);
  assert.equal(live.sessionWithActivity(projected.month, f.key).liveActivity.observedAt, completedAt);
  const later = { ...f.options, now: now + 12_000 };
  const unchanged = await activity.readSessionActivity(projected, later);
  assert.equal(activity.projectSessionActivity(projected, unchanged, later.now), null,
    'rereading a terminal run cannot renew its observation');
  f.write([started, question]);
  fs.utimesSync(f.file, new Date(now + 2000), new Date(now + 2000));
  const withTodayUsage = f.summary();
  const nativeQuestion = activity.projectSessionActivity(withTodayUsage,
    await activity.readSessionActivity(withTodayUsage, later), later.now);
  assert.equal(live.sessionActivityState(live.sessionWithActivity(nativeQuestion.today, f.key), later.now), 'waiting',
    'a newer native question supersedes a terminal T3 run even when today has usage');
  const historical = f.summary(); historical.today = usage.emptyPeriod();
  const resumed = activity.projectSessionActivity(historical,
    await activity.readSessionActivity(historical, later), later.now);
  assert.equal(live.sessionActivityState(live.sessionWithActivity(resumed.month, f.key), later.now), 'waiting');
  assert.equal(live.sessionActivityState(resumed.nativeSessions.today[f.key], later.now), 'waiting');
  assert.equal((await activity.readT3Activity({ ...f.options, now: now + 31_000 })).size, 0);
  const cleared = activity.projectSessionActivity(projected,
    await activity.readSessionActivity(projected, { ...f.options, now: now + 31_000 }), now + 31_000);
  assert.equal(live.sessionWithActivity(cleared.month, f.key).liveActivity.state, 'unknown');
});

test('T3 terminal runs without a valid completion timestamp provide no current idle evidence', async t => {
  const f = fixture(t);
  f.db.exec("UPDATE orchestration_v2_projection_runs SET status = 'cancelled'");
  assert.equal((await activity.readT3Activity(f.options)).size, 0);
  for (const stamp of ['invalid', new Date(now + 1000).toISOString(), new Date(now - 30_000).toISOString()]) {
    f.db.prepare('UPDATE orchestration_v2_projection_runs SET completed_at = ?').run(stamp);
    assert.equal((await activity.readT3Activity(f.options)).size, 0);
  }
  f.db.exec('ALTER TABLE orchestration_v2_projection_runs DROP COLUMN completed_at');
  f.db.exec("UPDATE orchestration_v2_projection_runs SET status = 'running'");
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'waiting',
    'older stores still provide live pending requests');
});

test('T3 formal request kinds wait and resolution/cancellation/expiry clear without transcript writes', async t => {
  const f = fixture(t);
  for (const kind of ['command', 'file-read', 'file-change', 'permission', 'mcp-elicitation', 'user_input']) {
    f.db.prepare('UPDATE orchestration_v2_projection_runtime_requests SET kind = ?, status = ?').run(kind, 'pending');
    assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'waiting', kind);
  }
  for (const status of ['resolved', 'cancelled', 'expired']) {
    f.db.prepare('UPDATE orchestration_v2_projection_runtime_requests SET status = ?').run(status);
    assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'running', status);
  }
  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET kind = 'dynamic_tool_call', status = 'pending'");
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'running');
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ?").run(new Date(now).toISOString());
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'idle');
  assert.equal(JSON.stringify([...await activity.readT3Activity(f.options)]).includes('PRIVATE'), false);
});

test('T3 requests belong to the native provider, current run and server incarnation', async t => {
  const f = fixture(t);
  f.db.exec("UPDATE orchestration_v2_projection_nodes SET provider_thread_id = 'other'");
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'running');
  // T3 now writes NULL to the column and keeps the provider in the node's payload.
  f.db.exec('ALTER TABLE orchestration_v2_projection_nodes ADD COLUMN payload_json TEXT');
  for (const [provider, state] of [['provider', 'waiting'], ['other', 'running']]) {
    f.db.prepare('UPDATE orchestration_v2_projection_nodes SET provider_thread_id = NULL, payload_json = ?')
      .run(JSON.stringify({ providerThreadId: provider }));
    assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, state, `payload names ${provider}`);
  }
  f.db.exec("UPDATE orchestration_v2_projection_nodes SET provider_thread_id = 'provider', run_id = 'old-run'");
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'running');
  f.db.exec("UPDATE orchestration_v2_projection_nodes SET run_id = 'run'; UPDATE orchestration_v2_projection_runtime_requests SET created_at = '2020-01-01T00:00:00Z'");
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'running');
  for (const readProcessStarts of [async () => new Map(), async () => new Map([[1234, now]]), async () => { throw new Error('ps unavailable'); }]) {
    assert.equal((await activity.readT3Activity({ ...f.options, readProcessStarts })).size, 0);
  }
  assert.equal((await activity.readT3Activity({ ...f.options, scopedHome: true })).size, 0);
  f.db.exec("UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{'");
  assert.equal((await activity.readT3Activity(f.options)).size, 0);
});

test('T3 request evaluation is bounded before sorting a large set of recent runs', async t => {
  const f = fixture(t);
  const insertProvider = f.db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertRun = f.db.prepare('INSERT INTO orchestration_v2_projection_runs (run_id, provider_thread_id, ordinal, status, requested_at) VALUES (?, ?, ?, ?, ?)');
  f.db.exec('BEGIN');
  for (let i = 0; i < 600; i += 1) {
    const id = `recent-${i}`;
    insertProvider.run(id, 'app', 'codex', 'codex', 'active', 1, new Date(now - 600 + i).toISOString(), JSON.stringify({ nativeThreadRef: { nativeId: id } }));
    insertRun.run(`run-${i}`, id, 1, 'running', new Date(now - 1000).toISOString());
  }
  f.db.exec('COMMIT');
  let decodedIds = 0;
  const sqlite = { DatabaseSync: class extends DatabaseSync {
    constructor(...args) {
      super(...args);
      this.function('json_extract', (json, field) => {
        const value = JSON.parse(json);
        if (field === '$.nativeThreadRef.nativeId') { decodedIds += 1; return value.nativeThreadRef?.nativeId ?? null; }
        if (field === '$.responseCapability.type') return value.responseCapability?.type ?? null;
        throw new Error('Unexpected JSON field');
      });
    }
  } };
  const result = await activity.readT3Activity({ ...f.options, sqlite });
  assert.equal(result.size, 256);
  assert.equal(result.get(nativeId).state, 'waiting');
  assert.equal(result.has('recent-0'), false);
  assert.equal(decodedIds, 256); // dropped candidates never evaluate outer expressions
});

test('a missing T3 database with a leftover runtime marker never probes a process', async t => {
  const f = fixture(t);
  const file = path.join(f.home, '.t3', 'userdata', 'statev2.sqlite');
  f.db.close(); // Windows cannot rename a database while its handle is open.
  fs.renameSync(file, file + '.removed');
  let probes = 0;
  const result = await activity.readT3Activity({ ...f.options, readProcessStarts: async () => { probes += 1; return new Map(); } });
  assert.equal(result.size, 0);
  assert.equal(probes, 0);
});

test('without T3 evidence pre-token discovery skips known usage files and still finds a new question', async t => {
  const f = fixture(t); f.write([started, question]);
  fs.unlinkSync(f.runtimeFile);
  const fresh = path.join(path.dirname(f.file), 'rollout-2026-10-08T12-00-01-new-native.jsonl');
  fs.writeFileSync(fresh, entry('session_meta', { id: 'new-native' }) + '\n' + started + '\n' + question + '\n');
  fs.utimesSync(fresh, new Date(now), new Date(now));
  const open = fs.openSync;
  const knownFile = fs.realpathSync(f.file);
  let knownReads = 0;
  fs.openSync = (file, ...args) => { if (file === f.file || file === knownFile) knownReads += 1; return open(file, ...args); };
  let read;
  try { read = await activity.readSessionActivity(f.summary(), f.options); }
  finally { fs.openSync = open; }
  assert.equal(knownReads, 0);
  assert.equal(read.readings.size, 0);
  assert.equal(read.sessions[`codex:${path.basename(fresh, '.jsonl')}`].waitingForInput, true);
  assert.equal(read.sessions[f.key], undefined);
  assert.equal(require('../../src/shared/providers/codex/sessionContext').readCodexSessionState(f.file).waitingForInput, true);
});

test('T3 Antigravity ACP renews existing sessions beyond the usage window and clears on owner loss', async t => {
  const f = fixture(t);
  const { sessionActivityProvidersFor, refreshSessionActivity } = require('../../src/shared/sessionActivityRegistry');
  const { activityPatch } = require('../../src/shared/sessionActivityProjection');
  const { activityWatchSources } = require('../../src/shared/sessionActivityWatch');
  f.db.exec(`
    UPDATE orchestration_v2_projection_provider_threads SET driver = 'antigravity';
    UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved';
  `);
  const secondId = '22222222-2222-4222-8222-222222222222';
  f.db.prepare(`INSERT INTO orchestration_v2_projection_provider_threads
    SELECT 'zero-provider', thread_id, driver, provider, status, last_run_ordinal, updated_at, ?
    FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'provider'`)
    .run(JSON.stringify({ nativeThreadRef: { nativeId: secondId } }));
  f.db.exec(`INSERT INTO orchestration_v2_projection_runs
    SELECT 'zero-run', 'zero-provider', ordinal, status, requested_at, completed_at
    FROM orchestration_v2_projection_runs WHERE run_id = 'run'`);
  const providers = sessionActivityProvidersFor(['antigravity']);
  const key = 'antigravity:' + nativeId;
  const sessions = {
    [key]: { client: 'antigravity', sessionId: nativeId, totalTokens: 7, lastUsedAt: new Date(now - 3_600_000).toISOString() },
    ['antigravity:' + secondId]: { client: 'antigravity', sessionId: secondId, totalTokens: 0 },
    'antigravity:desktop': { client: 'antigravity', sessionId: 'desktop', totalTokens: 3 }
  };
  const updatedAt = new Date(now - 60_000).toISOString();
  const baseline = { updatedAt, today: { totalTokens: 10, sessions } };
  const refresh = (summary, clock) => refreshSessionActivity(summary, providers, {},
    { ...f.options, now: clock }, { now: () => clock });
  assert.equal(live.sessionActivityState(sessions[key], now), 'idle');
  assert.ok(activityWatchSources(['antigravity'], f.options).some(source =>
    source.target === path.join(path.dirname(f.runtimeFile), 'statev2.sqlite') && source.clients.includes('antigravity')));
  const started = await refresh(baseline, now);
  const later = now + 31_000;
  assert.equal(live.sessionActivityState(live.sessionWithActivity(started.today, key), later), 'idle');
  const renewed = await refresh(started, later);
  assert.equal(live.sessionActivityState(live.sessionWithActivity(renewed.today, key), later), 'running');
  assert.deepEqual(Object.keys(renewed.today.sessionActivity), [key]);
  assert.equal(renewed.today.sessions, sessions);
  assert.equal(renewed.updatedAt, updatedAt);
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ?")
    .run(new Date(later + 1000).toISOString());
  const finished = await refresh(renewed, later + 1000);
  assert.equal(live.sessionActivityState(live.sessionWithActivity(finished.today, key), later + 1000), 'idle');
  const runtime = fs.readFileSync(f.runtimeFile);
  fs.unlinkSync(f.runtimeFile);
  const exited = await refresh(renewed, later + 2000);
  assert.equal(live.sessionActivityState(live.sessionWithActivity(exited.today, key), later + 2000), 'idle');
  assert.deepEqual(activityPatch(renewed, exited).observations.map(row => row.liveActivity.state), ['unknown']);

  fs.writeFileSync(f.runtimeFile, runtime);
  const recent = { ...exited, today: { ...exited.today, sessions: {
    ...sessions, [key]: { ...sessions[key], lastUsedAt: new Date(later).toISOString(), turnEnded: false }
  } } };
  const recoveredAt = later + 3000;
  assert.equal(live.sessionActivityState(live.sessionWithActivity(recent.today, key), recoveredAt), 'running');
  const recovered = await refresh(recent, recoveredAt);
  assert.equal(live.sessionActivityState(live.sessionWithActivity(recovered.today, key), recoveredAt), 'idle');
  assert.equal(recovered.today.sessionActivity[key].observedAt, exited.today.sessionActivity[key].observedAt);
  assert.equal(await refresh(recovered, recoveredAt + 10_000), recovered);
  const expiry = later + 1000 + live.LIVE_ACTIVITY_TTL_MS;
  const crossingExpiry = await refreshSessionActivity(recent, providers, {},
    { ...f.options, now: expiry - 1 }, { now: () => expiry });
  assert.equal(crossingExpiry, recent);

  const rolledBackAt = later + 1500;
  const materialized = { ...recent, today: { ...recent.today, sessionActivity: undefined, sessions: {
    ...recent.today.sessions, [key]: { ...recent.today.sessions[key], liveActivity: exited.today.sessionActivity[key] }
  } } };
  const clock = t.mock.method(Date, 'now', () => rolledBackAt);
  try {
    const recoveredAfterRollback = await refresh(materialized, rolledBackAt);
    const row = live.sessionWithActivity(recoveredAfterRollback.today, key);
    assert.equal(row.liveActivity.state, 'idle');
    assert.equal(row.liveActivity.observedAt, new Date(later + 1000).toISOString());
  } finally {
    clock.mock.restore();
  }
});

test('T3 Antigravity ACP shows pre-token sessions locally and replaces them when usage arrives', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture(t);
  const { activityPatch, applyActivityPatch } = require('../../src/shared/sessionActivityProjection');
  const { sessionActivityProvidersFor, refreshSessionActivity } = require('../../src/shared/sessionActivityRegistry');
  f.db.exec("UPDATE orchestration_v2_projection_provider_threads SET driver = 'antigravity'");
  const key = 'antigravity:' + nativeId;
  const periods = ['today', 'month', 'allTime'];
  const providers = sessionActivityProvidersFor(['antigravity']);
  const refresh = (summary, clock, readClock = clock) => refreshSessionActivity(summary, providers, {},
    { ...f.options, now: readClock }, { now: () => clock });
  const baseline = Object.fromEntries(periods.map(name => [name, usage.emptyPeriod()]));
  baseline.updatedAt = new Date(now - 60_000).toISOString();
  const other = { client: 'reasonix', sessionId: 'reasonix-test' };
  baseline.nativeSessions = { today: { 'reasonix:reasonix-test': other } };
  assert.equal(await refresh(baseline, now), baseline, 'waiting is outside ACP live state support');

  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'");
  let anchor;
  const collected = await collectUsageOnce({
    clients: 'antigravity', deviceId: 'pre-token-acp', agentVersion: 'test',
    homeDir: f.home, env: {}, platform: 'darwin', allTimeSince: '2024-01-01',
    historyEnabled: false, limitsEnabled: false, projectsEnabled: false,
    anchorPersistenceEnabled: false, sessionMetadataDeps: { readProcessStarts: f.options.readProcessStarts },
    runTokscale: async () => ({ entries: [] }), onAnchorComputed: value => { anchor = value; }
  });
  assert.equal(collected.nativeSessions?.today[key]?.liveActivity.state, 'running');
  assert.equal(anchor.nativeSessions, undefined);
  const active = await refresh(baseline, now);
  assert.equal(active.updatedAt, baseline.updatedAt);
  for (const name of periods) {
    assert.equal(active[name], baseline[name]);
    assert.equal(active.nativeSessions?.[name][key]?.tokenDataUnavailable, true);
    assert.equal(anchor.windowsPeriods[name].sessions[key], undefined);
  }
  assert.equal(active.nativeSessions.today['reasonix:reasonix-test'], other);
  assert.equal(Object.hasOwn(serializeSyncPayload(active).payload, 'nativeSessions'), false);

  const patched = applyActivityPatch(baseline, activityPatch(baseline, active));
  assert.equal(patched.nativeSessions.today[key].liveActivity.state, 'running');
  assert.equal(patched.nativeSessions.today['reasonix:reasonix-test'], other);
  const [row] = rows.sessionRowsForPeriod(patched.today, {
    nativeSessions: { [key]: patched.nativeSessions.today[key] }, now: new Date(now)
  });
  assert.equal(row.activityState, 'running');
  assert.equal(row.tokenDataUnavailable, true);
  const recentRows = presentation.recentSessionRows({ periods: patched, nativeSessions: patched.nativeSessions });
  assert.equal(recentRows[0].key, key);
  const expiry = now + live.LIVE_ACTIVITY_TTL_MS;
  assert.equal(presentation.runningSessionSummary(recentRows, expiry - 1).count, 1);
  assert.equal(presentation.nextRunningExpiryAt(recentRows, now), expiry);
  assert.equal(presentation.runningSessionSummary(recentRows, expiry).count, 0);
  assert.equal(presentation.nextRunningExpiryAt(recentRows, expiry), 0);
  const rolledBack = await refresh(active, now - 1000);
  assert.equal(live.sessionActivityState(rolledBack.nativeSessions.today[key], now - 1000), 'running');
  assert.equal(await refresh(active, now + 1000), active);
  const renewed = await refresh(active, now + 10_000);
  assert.equal(renewed.nativeSessions.today[key].liveActivity.observedAt, new Date(now + 10_000).toISOString());
  assert.equal(renewed.nativeSessions.today[key].lastUsedAt, active.nativeSessions.today[key].lastUsedAt);
  assert.equal(live.sessionActivityState(active.nativeSessions.today[key], now + live.LIVE_ACTIVITY_TTL_MS), 'idle');
  const expired = await refresh(active, now + live.LIVE_ACTIVITY_TTL_MS, now);
  assert.equal(expired.nativeSessions.today[key], undefined);

  const withUsage = tokens => ({ ...active, ...Object.fromEntries(periods.map(name => [
    name, { totalTokens: tokens, sessions: { [key]: { client: 'antigravity', sessionId: nativeId,
      totalTokens: tokens, costUsd: 0.25, lastUsedAt: new Date(now).toISOString() } } }
  ])) });
  const [ordinaryZero] = presentation.recentSessionRows({ periods: withUsage(0) });
  assert.equal(ordinaryZero.key, key);
  assert.equal(ordinaryZero.costUsd, 0.25);
  assert.equal(ordinaryZero.tokenDataUnavailable, false);
  const zero = await refresh(withUsage(0), now + 1000);
  assert.equal(zero.today.sessionActivity, undefined);
  const [zeroRow] = presentation.recentSessionRows({ periods: zero, nativeSessions: zero.nativeSessions });
  assert.equal(zeroRow.tokenDataUnavailable, true);
  assert.equal(zeroRow.costUsd, 0.25);
  t.mock.timers.setTime(now + 1000);
  const used = await refresh(withUsage(7), now + 1000);
  assert.equal(used.nativeSessions.today[key], undefined);
  assert.equal(used.today.sessionActivity[key].state, 'running');
  const visible = rows.sessionRowsForPeriod(used.today, { nativeSessions: used.nativeSessions.today, now: new Date(now) });
  assert.deepEqual(visible.filter(row => row.client === 'antigravity').map(row => row.value), [7]);
  const [usedRow] = presentation.recentSessionRows({ periods: used, nativeSessions: used.nativeSessions });
  assert.equal(usedRow.totalTokens, 7);
  const [mixedRow] = presentation.recentSessionRows({
    periods: { today: used.today, month: zero.month }, nativeSessions: zero.nativeSessions
  });
  assert.equal(mixedRow.totalTokens, 7);
  assert.equal(mixedRow.tokenDataUnavailable, false);

  const archived = { ...used.today, sessions: { [key]: { ...used.today.sessions[key], archived: true } } };
  const resumedArchive = presentation.recentSessionRows({
    periods: { today: archived }, nativeSessions: active.nativeSessions
  });
  assert.equal(resumedArchive[0].totalTokens, 7);
  assert.equal(resumedArchive[0].costUsd, 0.25);
  assert.equal(resumedArchive[0].tokenDataUnavailable, false);
  assert.equal(presentation.runningSessionSummary(resumedArchive, expiry - 1).count, 1);
  assert.equal(presentation.runningSessionSummary(resumedArchive, expiry).count, 0);
  assert.equal(presentation.nextRunningExpiryAt(resumedArchive, expiry), 0);

  const doneAt = new Date(now + 2000).toISOString();
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ?").run(doneAt);
  const completed = await refresh(active, now + 2000);
  assert.equal(completed.nativeSessions.today[key], undefined);
  assert.equal(applyActivityPatch(patched, activityPatch(active, completed)).nativeSessions.today[key], undefined);
  f.db.exec("UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL");
  fs.unlinkSync(f.runtimeFile);
  const exited = await refresh(active, now + 3000);
  assert.equal(exited.nativeSessions.today[key], undefined);
});

test('unchanged Codex discovery reuses locations while T3 state and process validation stay fresh', async t => {
  const f = fixture(t); f.write([started]);
  let catalogReads = 0;
  let probes = 0;
  const catalogPath = path.join(f.home, '.codex', 'state_5.sqlite');
  const sqlite = { DatabaseSync: class extends DatabaseSync {
    constructor(file, options) { super(file, options); if (file === catalogPath) catalogReads += 1; }
  } };
  const options = { ...f.options, sqlite, readProcessStarts: async (...args) => { probes += 1; return f.options.readProcessStarts(...args); } };
  const summary = f.summary();
  assert.equal((await activity.readSessionActivity(summary, options)).readings.get(f.id).state, 'waiting');
  const cold = catalogReads;
  f.db.exec("UPDATE orchestration_v2_projection_threads SET title = 'Unrelated display change'");
  assert.equal((await activity.readSessionActivity(summary, { ...options, now: now + 1000 })).readings.get(f.id).state, 'waiting');
  assert.equal(catalogReads, cold);
  assert.equal(probes, 2);
  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'");
  assert.equal((await activity.readSessionActivity(summary, { ...options, now: now + 2000 })).readings.get(f.id).state, 'running');
  assert.ok(catalogReads > cold);
  const changed = catalogReads;
  await activity.readSessionActivity(summary, { ...options, now: now + 12_000 });
  assert.ok(catalogReads > changed); // timed reconciliation notices missed events
  fs.unlinkSync(f.runtimeFile);
  assert.equal((await activity.readSessionActivity(summary, { ...options, now: now + 13_000 })).readings.size, 0);
});

test('native file and catalog changes invalidate cached discovery before its reconciliation deadline', async t => {
  const f = fixture(t); f.write([started]);
  f.catalog.exec('PRAGMA journal_mode = WAL');
  const summary = f.summary();
  await activity.readSessionActivity(summary, f.options);
  const file = path.join(path.dirname(f.file), 'rollout-2026-10-08T12-00-02-new-question.jsonl');
  fs.writeFileSync(file, entry('session_meta', { id: 'new-question' }) + '\n' + started + '\n' + question + '\n');
  fs.utimesSync(file, new Date(now), new Date(now));
  const key = `codex:${path.basename(file, '.jsonl')}`;
  const found = await activity.readSessionActivity(summary, { ...f.options, now: now + 1000 });
  assert.equal(found.sessions[key].waitingForInput, true);
  fs.appendFileSync(file, answer + '\n' + entry('event_msg', { type: 'task_complete' }) + '\n');
  fs.utimesSync(file, new Date(now), new Date(now));
  assert.equal((await activity.readSessionActivity(summary, { ...f.options, now: now + 2000 })).sessions[key], undefined);
  const external = path.join(f.home, '.codex', 'sessions', '2025', '10', '01');
  fs.mkdirSync(external, { recursive: true });
  const old = path.join(external, 'rollout-2025-10-01T12-00-00-catalog-addition.jsonl');
  fs.writeFileSync(old, entry('session_meta', { id: 'catalog-addition' }) + '\n' + started + '\n' + question + '\n');
  fs.utimesSync(old, new Date(now), new Date(now));
  f.catalog.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('catalog-addition', old, Math.floor(now / 1000), 'New catalog row');
  const added = await activity.readSessionActivity(summary, { ...f.options, now: now + 3000 });
  assert.equal(added.sessions[`codex:${path.basename(old, '.jsonl')}`].waitingForInput, true);
});

test('live Codex observations normalize, merge by their clock and expire independently of transcript time', async t => {
  t.mock.method(Date, 'now', () => now + 60_000);
  const f = fixture(t); f.write([started]);
  const before = f.summary();
  const observed = await activity.readSessionActivity(before, f.options);
  const next = activity.projectSessionActivity(before, observed, now);
  assert.equal(before.today.sessions[f.key].liveActivity, undefined);
  assert.equal(next.today.sessions[f.key].totalTokens, 100);
  assert.equal(live.sessionActivityState(live.sessionWithActivity(next.today, f.key), now), 'waiting');
  const p = usage.normalizePeriod(next.today);
  assert.equal(p.sessions[f.key].liveActivity.state, 'waiting');
  const cleared = usage.normalizePeriod({ sessions: { [f.key]: { ...p.sessions[f.key], liveActivity: { state: 'idle', observedAt: new Date(now + 1000).toISOString() } } } });
  for (const parts of [[p, cleared], [cleared, p]]) assert.equal(usage.mergePeriods(...parts).sessions[f.key].liveActivity.state, 'idle');
  assert.equal(live.sessionActivityState({ ...p.sessions[f.key], turnEnded: true }, now + live.LIVE_ACTIVITY_TTL_MS), 'ended');
  const lost = activity.projectSessionActivity(next, { readings: new Map(), sessions: {} }, now + 1000);
  assert.equal(live.sessionWithActivity(lost.today, f.key).liveActivity.state, 'unknown');
  assert.equal(live.sessionActivityState(lost.today.sessions[f.key], now + 1000), 'running');
});

test('a no-token native question reaches local Sessions and Dock without accounting rows', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.runtimeFile); // Exercise the native transcript, independently of T3.
  f.write([started, question]);
  const empty = Object.fromEntries(['today', 'month', 'allTime'].map(name => [name, usage.emptyPeriod()]));
  const observed = await activity.readSessionActivity(empty, f.options);
  const next = activity.projectSessionActivity(empty, observed, now);
  assert.equal(Object.keys(next.today.sessions).length, 0);
  assert.equal(next.today.totalTokens, 0);
  const display = { periods: { month: next.month }, nativeSessions: next.nativeSessions };
  const saved = Date.now; Date.now = () => now;
  try {
    const [row] = rows.sessionRowsForPeriod(next.today, { nativeSessions: next.nativeSessions.today, now: new Date(now) });
    assert.equal(row.activityState, 'waiting');
    assert.equal(row.tokenDataUnavailable, true);
    assert.equal(presentation.waitingSessionSummary(presentation.recentSessionRows(display), now).count, 1);
  } finally { Date.now = saved; }
  f.write([started, question, answer, entry('event_msg', { type: 'task_complete' })]);
  const ended = activity.projectSessionActivity(next, await activity.readSessionActivity(next, f.options), now + 1000);
  assert.equal(Object.keys(ended.nativeSessions.today).length, 0);
});

test('date-folder discovery and its cache follow local midnight without a catalog', async t => {
  const prior = process.env.TZ;
  process.env.TZ = 'Asia/Hong_Kong';
  t.after(() => { if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior; });
  const f = fixture(t);
  const clock = new Date(2026, 9, 8, 23, 59, 58).getTime();
  const summary = Object.fromEntries(['today', 'month', 'allTime'].map(name => [name, usage.emptyPeriod()]));
  const options = { ...f.options, now: clock, sqlite: null, t3DbPaths: [] };
  assert.equal(Object.keys((await activity.readSessionActivity(summary, options)).sessions).length, 0);
  const dir = path.join(f.home, '.codex', 'sessions', '2026', '10', '09');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'rollout-2026-10-09T00-00-02-local-midnight';
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, entry('session_meta', { id: 'local-midnight' }) + '\n' + started + '\n' + question + '\n');
  fs.utimesSync(file, new Date(clock + 4000), new Date(clock + 4000));
  const observed = await activity.readSessionActivity(summary, { ...options, now: clock + 4000 });
  assert.equal(observed.sessions['codex:' + id].waitingForInput, true);
});

test('previous date-folder discovery uses calendar subtraction across daylight saving', async t => {
  const prior = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => { if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior; });
  const f = fixture(t);
  const clock = new Date(2026, 2, 9, 0, 1).getTime();
  const dir = path.join(f.home, '.codex', 'sessions', '2026', '03', '08');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'rollout-2026-03-08T23-59-00-previous-local-day';
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, entry('session_meta', { id: 'previous-local-day' }) + '\n' + started + '\n' + question + '\n');
  fs.utimesSync(file, new Date(clock - 120000), new Date(clock - 120000));
  const summary = Object.fromEntries(['today', 'month', 'allTime'].map(name => [name, usage.emptyPeriod()]));
  const observed = await activity.readSessionActivity(summary, { ...f.options, now: clock, sqlite: null, t3DbPaths: [] });
  assert.equal(observed.sessions['codex:' + id].waitingForInput, true);
});

test('no-token discovery respects root scope and freshness while admitting resumed archived sources', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.runtimeFile);
  f.write([started, question]);
  const empty = {};
  assert.equal(Object.keys((await activity.readSessionActivity(empty, f.options)).sessions).length, 1);
  assert.equal(Object.keys((await activity.readSessionActivity(empty, { ...f.options, now: now + live.RUNNING_WINDOW_MS + 1 })).sessions).length, 0);
  const archived = f.summary(); archived.today.sessions[f.key].archived = true;
  assert.equal(Object.keys((await activity.readSessionActivity(archived, f.options)).sessions).length, 1);
  if (process.platform === 'win32') return;
  const outside = path.join(f.home, 'outside.jsonl'); fs.writeFileSync(outside, started + '\n' + question);
  fs.unlinkSync(f.file); fs.symlinkSync(outside, f.file);
  assert.equal(Object.keys((await activity.readSessionActivity(empty, f.options)).sessions).length, 0);
});

test('native asynchronous ACK or shell escalation arguments never invent an unresolved UI request', async t => {
  const f = fixture(t); fs.unlinkSync(f.runtimeFile);
  f.write([started, entry('response_item', { type: 'function_call', name: 'request_user_input_async', call_id: 'async' }),
    entry('response_item', { type: 'function_call_output', call_id: 'async', output: '{"accepted":true}' }),
    entry('event_msg', { type: 'task_complete' })]);
  assert.equal(Object.keys((await activity.readSessionActivity({}, f.options)).sessions).length, 0);
  f.write([started, entry('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'shell', input: 'require_escalated' })]);
  const [session] = Object.values((await activity.readSessionActivity({}, f.options)).sessions);
  assert.equal(live.sessionActivityState(session, now), 'running');
});

test('collector discovers a native question before token_count and preserves exact scan anchors', async t => {
  const f = fixture(t); fs.unlinkSync(f.runtimeFile); f.write([started, question]);
  // Keep the file's local date folder and observation clock aligned in every TZ.
  const clock = new Date(2026, 9, 8, 12);
  t.mock.method(Date, 'now', () => clock.getTime());
  fs.utimesSync(f.file, clock, clock);
  let captured;
  const summary = await collectUsageOnce({ clients: 'codex', deviceId: 'zero', agentVersion: 'test',
    homeDir: f.home, env: {}, now: clock, projectsEnabled: false, limitsEnabled: false, historyEnabled: false,
    codexLocalUsageEnabled: false, anchorPersistenceEnabled: false,
    runTokscale: async () => ({ entries: [] }), onAnchorComputed: value => { captured = value; },
    collectWslUsage: async () => ({ bundle: { today: {}, month: {}, allTime: {} }, detected: [] }) });
  assert.equal(Object.keys(summary.nativeSessions.today).length, 1);
  for (const name of ['today', 'month', 'allTime']) {
    assert.equal(summary[name].totalTokens, 0);
    assert.equal(Object.keys(summary[name].sessions).length, 0);
    assert.equal(Object.keys(captured.windowsPeriods[name].sessions).length, 0);
  }
  const { payload } = serializeSyncPayload(summary);
  assert.equal(Object.hasOwn(payload, 'nativeSessions'), false);
  // Local presentation carries metadata; the wire never uploads it.
  assert.equal(payload.today.totalTokens, 0);
});

test('T3 polling updates waiting, response and terminal states without rescanning token usage', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: now + 60_000 });
  const f = fixture(t); f.write([started]);
  const updates = [];
  let scans = 0;
  let nextUpdate;
  const collector = startCollector({
    clients: 'codex', allTimeSince: '2024-01-01', deviceId: 'poll', agentVersion: 'test',
    historyEnabled: false, projectsEnabled: false, limitsEnabled: false, watchEnabled: false,
    intervalMs: 300_000, codexLocalUsageEnabled: false, anchorPersistenceEnabled: false,
    // Exercise database polling without waiting for the production cadence.
    sessionActivityTimers: {
      setTimeout: (fn, delay) => setTimeout(fn, Math.min(delay, 25)),
      clearTimeout
    },
    homeDir: f.home, env: {}, sessionMetadataDeps: { readProcessStarts: f.options.readProcessStarts },
    runTokscale: async () => { scans += 1; return { entries: [{ client: 'codex', sessionId: f.id, model: 'gpt-6-luna', input: 100, output: 0, cost: 0 }] }; },
    onUpdate: (summary, reason) => { updates.push({ summary, reason }); nextUpdate?.(); },
    onError: error => { throw error; }
  });
  t.after(async () => { collector.stop(); await collector.whenIdle(); });
  await collector.whenIdle();
  assert.equal(scans, 3);
  const first = updates[0].summary;
  assert.equal(first.today.sessions[f.key].liveActivity.state, 'waiting');
  let changed = new Promise(resolve => { nextUpdate = resolve; });
  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'");
  await changed;
  assert.equal(updates[1].reason, 'session-activity');
  assert.equal(updates[1].summary.today.sessions[f.key].liveActivity.state, 'running');
  assert.equal(scans, 3);
  changed = new Promise(resolve => { nextUpdate = resolve; });
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'cancelled', completed_at = ?").run(new Date(Date.now()).toISOString());
  await changed;
  for (const name of ['today', 'month', 'allTime']) {
    assert.equal(updates[2].summary[name].sessions[f.key].liveActivity.state, 'idle');
    assert.equal(updates[2].summary[name].totalTokens, first[name].totalTokens);
    assert.equal(first[name].sessions[f.key].liveActivity.state, 'waiting');
  }
  assert.equal(scans, 3);
});

test('local display deduplicates no-token activity once usage arrives and omits it from remote stats', async t => {
  const f = fixture(t); f.write([started, question]);
  const first = activity.projectSessionActivity({}, await activity.readSessionActivity({}, f.options), now);
  const known = f.summary(); known.nativeSessions = first.nativeSessions;
  const next = activity.projectSessionActivity(known, await activity.readSessionActivity(known, f.options), now + 1000);
  assert.equal(Object.keys(next.nativeSessions.today).length, 0);
  assert.equal(next.today.sessions[f.key].totalTokens, 100);
  const { attachLocalNativeViews, composeLocalOnlySummary } = require('../../src/electron/syncDisplayStats');
  const local = { deviceId: 'local', updatedAt: new Date(now).toISOString(), ...first, today: usage.emptyPeriod(), month: usage.emptyPeriod(), allTime: usage.emptyPeriod() };
  const stats = composeLocalOnlySummary(local, stats => attachLocalNativeViews(stats, local), { nowMs: now });
  assert.equal(stats.periods.today.totalTokens, 0);
  assert.equal(Object.keys(stats.nativeSessions.today).length, 1);
  assert.equal(Object.keys(attachLocalNativeViews({ nativeSessions: first.nativeSessions }, {}).nativeSessions || {}).length, 0);
  assert.equal(rows.sessionRowsForPeriod(known.today, { nativeSessions: first.nativeSessions.today, now: new Date(now) }).length, 1);
});

test('a late T3 message answer clears newer waiting through projection and patches without renewing idle', async t => {
  t.mock.method(Date, 'now', () => now + 60_000);
  const f = fixture(t); f.write([started]);
  f.db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ?")
    .run(new Date(now).toISOString());
  f.db.prepare('UPDATE orchestration_v2_projection_runtime_requests SET payload_json = ?')
    .run(JSON.stringify({ responseCapability: { type: 'message' } }));
  const baseline = f.summary();
  const waitingClock = now + 10_000;
  const projection = require('../../src/shared/sessionActivityProjection');
  const waiting = projection.materializeActivity(activity.projectSessionActivity(baseline,
    await activity.readSessionActivity(baseline, { ...f.options, now: waitingClock }), waitingClock));
  const receivedWaiting = projection.applyActivityPatch(baseline, projection.activityPatch(baseline, waiting));
  const resolvedClock = waitingClock + 1000;
  const resolvedAt = new Date(resolvedClock).toISOString();
  f.db.prepare("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved', resolved_at = ?").run(resolvedAt);
  const cleared = activity.projectSessionActivity(waiting,
    await activity.readSessionActivity(waiting, { ...f.options, now: resolvedClock }), resolvedClock);
  const patch = projection.activityPatch(waiting, cleared);
  assert.deepEqual(patch.observations, [{ client: 'codex', sessionId: f.id,
    liveActivity: { state: 'idle', observedAt: resolvedAt } }]);
  const received = projection.applyActivityPatch(receivedWaiting, patch);
  for (const [summary, accounting] of [[cleared, waiting], [received, baseline]]) for (const name of ['today', 'month', 'allTime']) {
    const row = live.sessionWithActivity(summary[name], f.key);
    assert.equal(live.sessionActivityState(row, resolvedClock), 'idle');
    assert.equal(row.liveActivity.observedAt, resolvedAt);
    assert.equal(summary[name].sessions, accounting[name].sessions);
  }
  const unchangedClock = resolvedClock + 12_000;
  assert.equal(activity.projectSessionActivity(cleared,
    await activity.readSessionActivity(cleared, { ...f.options, now: unchangedClock }), unchangedClock), null);
  assert.equal((await activity.readT3Activity({ ...f.options, now: resolvedClock + 31_000 })).size, 0);
  f.db.exec("UPDATE orchestration_v2_projection_nodes SET run_id = 'different-run'");
  assert.equal((await activity.readT3Activity({ ...f.options, now: resolvedClock })).get(nativeId).observedAt,
    new Date(now).toISOString(), 'an unrelated response cannot renew the current run');
});

test('T3 answerable message questions survive model completion until actually answered', async t => {
  const f = fixture(t);
  f.db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed'; UPDATE orchestration_v2_projection_provider_threads SET status = 'idle'");
  f.db.prepare('UPDATE orchestration_v2_projection_runs SET completed_at = ?').run(new Date(now).toISOString());
  f.db.prepare('UPDATE orchestration_v2_projection_runtime_requests SET payload_json = ?').run(JSON.stringify({ responseCapability: { type: 'message' } }));
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'waiting');
  assert.equal((await activity.readT3Activity({ ...f.options, now: now + 3600_000 })).get(nativeId).state, 'waiting',
    'an answerable message is current ownership evidence even after the completion lease expires');
  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'");
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'idle');
  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET status = 'pending'; UPDATE orchestration_v2_projection_runs SET status = 'cancelled'");
  assert.equal((await activity.readT3Activity(f.options)).get(nativeId).state, 'idle');
});


test('activity identity uses session_meta, not incidental UUIDs in rollout filenames', async t => {
  const f = fixture(t);
  const other = '22222222-2222-4222-8222-222222222222';
  fs.writeFileSync(f.file, [entry('session_meta', { id: other }), started].join('\n') + '\n');
  fs.utimesSync(f.file, new Date(now), new Date(now));
  const observed = await activity.readSessionActivity(f.summary(), f.options);
  assert.equal(observed.readings.size, 0);
  assert.equal(Object.values((await activity.readSessionActivity({}, f.options)).sessions)[0].liveActivity, undefined);
});

test('a catalog-confirmed historical activity candidate is verified by its header even when its basename hint differs', async t => {
  t.mock.method(Date, 'now', () => now + 60_000);
  const f = fixture(t); f.write([started]);
  const old = now - 86400_000;
  const differentFile = path.join(path.dirname(f.file), 'rollout-2026-10-08T12-00-00-external-label.jsonl');
  fs.renameSync(f.file, differentFile);
  fs.utimesSync(differentFile, new Date(old), new Date(old));
  f.catalog.prepare('UPDATE threads SET rollout_path = ?, updated_at = ?').run(differentFile, Math.floor(old / 1000));
  const id = path.basename(differentFile, '.jsonl');
  const summary = { allTime: { sessions: { [`codex:${id}`]: { client: 'codex', sessionId: id, totalTokens: 10 } } } };
  const read = await activity.readSessionActivity(summary, f.options);
  assert.equal(read.readings.get(id).state, 'waiting');
  assert.equal(read.sessions[`codex:${id}`].tokenDataUnavailable, true,
    'history-only identities can also supply a local Today presentation row');
  const next = activity.projectSessionActivity(summary, read, now);
  assert.equal(live.sessionWithActivity(next.allTime, `codex:${id}`).liveActivity.state, 'waiting');
  assert.equal(next.nativeSessions.today[`codex:${id}`].liveActivity.state, 'waiting');
  assert.equal(next.nativeSessions.allTime[`codex:${id}`], undefined);
  fs.writeFileSync(differentFile, entry('session_meta', { id: 'unrelated-native-session' }) + '\n' + started + '\n');
  fs.utimesSync(differentFile, new Date(old), new Date(old));
  assert.equal((await activity.readSessionActivity(summary, f.options)).readings.has(id), false);
});

test('activity discovery accepts a custom root when the default native root is absent', async t => {
  const f = fixture(t); f.write([started, question]);
  const custom = path.join(f.home, 'custom');
  fs.mkdirSync(custom);
  const target = path.join(custom, '2026', '10', '08');
  fs.mkdirSync(target, { recursive: true });
  fs.renameSync(f.file, path.join(target, path.basename(f.file)));
  fs.rmSync(path.join(f.home, '.codex', 'sessions'), { recursive: true });
  const options = { ...f.options, customScanPaths: { codex: [custom] } };
  const read = await activity.readSessionActivity({}, options);
  assert.equal(read.sessions[f.key].waitingForInput, true);
});

test('Kettu Codex pre-token discovery follows changed live roots and excludes archived sessions', async t => {
  const f = fixture(t);
  f.write([started, question]);
  const agent = path.join(f.home, '.kettu', 'agents', 'codex~one');
  const dir = path.join(agent, 'sessions', '2026', '10', '08');
  fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(f.file, path.join(dir, path.basename(f.file)));
  const summary = {};
  const read = () => activity.readSessionActivity(summary, f.options);
  assert.equal((await read()).sessions[f.key]?.waitingForInput, true);
  assert.deepEqual((await activity.readSessionActivity(summary, { ...f.options, scopedHome: true })).sessions, {});
  fs.renameSync(path.join(agent, 'sessions'), path.join(agent, 'archived_sessions'));
  assert.equal((await read()).sessions[f.key], undefined);
  const archived = path.join(agent, 'archived_sessions', '2026', '10', '08', path.basename(f.file));
  f.catalog.prepare('UPDATE threads SET rollout_path = ?').run(archived);
  const manual = await activity.readSessionActivity(summary, { ...f.options, customScanPaths: { codex: [agent] } });
  assert.equal(manual.sessions[f.key], undefined);
});

test('Codex activity prefers a completed primary rollout over a waiting Kettu copy regardless of catalog order', async t => {
  const f = fixture(t);
  const clock = new Date(2026, 9, 8, 12);
  const options = { ...f.options, now: clock.getTime(), t3DbPaths: [] };
  const copy = path.join(f.home, '.kettu', 'agents', 'codex~one', 'sessions', '2026', '10', '08', path.basename(f.file));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  f.write([started, question]);
  fs.copyFileSync(f.file, copy);
  fs.utimesSync(copy, clock, clock);
  f.write([started, question, answer, entry('event_msg', { type: 'task_complete' })]);
  fs.utimesSync(f.file, clock, clock);

  for (const catalogFile of [f.file, copy]) {
    f.catalog.prepare('UPDATE threads SET rollout_path = ?, updated_at = ?').run(catalogFile, Math.floor(clock.getTime() / 1000));
    const summary = f.summary();
    summary.today = usage.emptyPeriod();
    const result = await activity.readSessionActivity(summary, options);
    assert.equal(result.readings.get(f.id)?.state, 'idle');
    assert.equal(result.sessions[f.key], undefined);
  }
  fs.unlinkSync(f.file);
  assert.equal((await activity.readSessionActivity({}, options)).sessions[f.key]?.waitingForInput, true);
});

test('a historical rollout absent from the catalog is located on demand and clears its lease', async t => {
  t.mock.method(Date, 'now', () => now + 60_000);
  const f = fixture(t); f.write([started]);
  const dir = path.join(f.home, '.codex', 'sessions', '2025', '10', '01');
  fs.mkdirSync(dir, { recursive: true });
  const id = `rollout-2025-10-01T12-00-00-${nativeId}`;
  const file = path.join(dir, id + '.jsonl');
  fs.renameSync(f.file, file);
  fs.utimesSync(file, new Date('2025-10-01T12:00:00Z'), new Date('2025-10-01T12:00:00Z'));
  f.catalog.exec('DELETE FROM threads');
  const key = `codex:${id}`;
  const summary = { allTime: { sessions: { [key]: { client: 'codex', sessionId: id, totalTokens: 10 } } } };
  const read = await activity.readSessionActivity(summary, f.options);
  assert.equal(read.readings.get(id).state, 'waiting');
  assert.deepEqual(read.sessions, {});
  const waiting = activity.projectSessionActivity(summary, read, now);
  assert.equal(live.sessionWithActivity(waiting.allTime, key).liveActivity.state, 'waiting');
  f.db.exec("UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'");
  const running = activity.projectSessionActivity(waiting, await activity.readSessionActivity(waiting, f.options), now + 1000);
  assert.equal(live.sessionWithActivity(running.allTime, key).liveActivity.state, 'running');
  fs.unlinkSync(f.runtimeFile);
  const cleared = activity.projectSessionActivity(running, await activity.readSessionActivity(running, f.options), now + 2000);
  assert.equal(live.sessionWithActivity(cleared.allTime, key).liveActivity.state, 'unknown');
  assert.equal(cleared.allTime.sessions, summary.allTime.sessions);
  assert.equal(cleared.allTime.sessions[key].totalTokens, 10);
});

test('T3 driver observations share one server validation while retaining per-driver scope', async t => {
  const f = fixture(t); f.write([started]);
  let probes = 0;
  const results = await require('../../src/shared/t3/sessionActivity').readT3Activities({ ...f.options,
    readProcessStarts: async (...args) => { probes += 1; return f.options.readProcessStarts(...args); } });
  assert.equal(probes, 1);
  assert.equal(results.get('codex').get(nativeId).state, 'waiting');
  assert.equal(results.get('claudeAgent').size, 0);
});

test('native transcript timestamp changes alone are batched to metadata renewals', () => {
  const native = (time) => ({ client: 'codex', sessionId: 'no-token', native: true, totalTokens: 0,
    lastUsedAt: new Date(time).toISOString(), lastMessageAt: new Date(time).toISOString(), turnEnded: false });
  const first = activity.projectSessionActivity({}, { readings: new Map(), sessions: { 'codex:no-token': native(now) } }, now);
  assert.equal(activity.projectSessionActivity(first, { readings: new Map(), sessions: { 'codex:no-token': native(now + 3000) } }, now + 3000), null);
  const renewed = activity.projectSessionActivity(first, { readings: new Map(), sessions: { 'codex:no-token': native(now + 12000) } }, now + 12000);
  assert.equal(renewed.nativeSessions.today['codex:no-token'].lastUsedAt, new Date(now + 12000).toISOString());
});
