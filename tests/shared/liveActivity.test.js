'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  buildLiveActivityContentState,
  liveActivityRefreshAt,
  normalizeLiveActivityRegistration
} = require('../../src/shared/liveActivity');

test('registration rejects unremovable IDs and truncated or non-byte tokens', () => {
  for (const activityID of ['a/b', 'x'.repeat(129), {}, '', ['valid']]) {
    assert.throws(() => normalizeLiveActivityRegistration({ activityID, token: 'a'.repeat(64) }), /invalid_live_activity_registration/);
  }
  for (const token of ['a'.repeat(4098), 'a'.repeat(33), ['a'.repeat(64)]]) {
    assert.throws(() => normalizeLiveActivityRegistration({ activityID: 'valid', token }), /invalid_live_activity_registration/);
  }
});

test('only explicit name consent crosses the registration boundary', () => {
  const registration = { activityID: 'activity', token: 'a'.repeat(64) };
  for (const value of [false, 1, 'true', undefined, true]) {
    assert.deepEqual(normalizeLiveActivityRegistration({ ...registration, showSessionNames: value,
      arbitrary: 'not retained', started: true }), { ...registration, showSessionNames: value === true });
  }
});

for (const [runtime, api] of [
  ['Node', require('../../src/shared/liveActivity')],
  ['Worker', require('../../worker/src/shared/liveActivity')]
]) {
  const now = Date.parse('2026-10-05T00:00:00Z');
  const appleSeconds = (iso) => Date.parse(iso) / 1000 - 978307200;

  test(`${runtime} session pushes group live work and send only opted-in display names`, () => {
    const at = seconds => new Date(now - seconds * 1000).toISOString();
    const stats = { updatedAt: at(0), periods: { today: { totalTokens: 8123, sessions: {
      'claude:head': { client: 'claude', sessionId: 'head', lastUsedAt: at(100), turnEnded: true,
        title: '  Work   item ', projectLabel: 'Top Project', projectId: 'secret-project' },
      'codex:child': { client: 'codex', sessionId: 'child', parentClient: 'claude', parentSessionId: 'head',
        lastUsedAt: at(1), title: 'Child', projectLabel: 'Child Project' },
      'claude:other': { client: 'claude', lastUsedAt: at(2), title: '/Users/owner/data', projectLabel: 'C:\\Users\\owner' },
      'codex:waiting': { client: 'codex', lastUsedAt: at(30), waitingForInput: true,
        firstUserMessage: 'Do not send', preview: 'Prompt', projectLabel: '  Another  project  ' },
      'codex:review': { client: 'codex', lastUsedAt: at(0), sessionKind: 'background-review' }
    } } } };
    const build = options => api.buildLiveActivityContentState(stats, options, now);
    const hidden = build({});
    assert.deepEqual(hidden, {
      updatedAt: appleSeconds(at(0)), sourceStale: false,
      agents: { running: 2, waiting: 1, clients: ['codex', 'claude'], rows: [
        { client: 'codex', waiting: true },
        { client: 'codex', waiting: false },
        { client: 'claude', waiting: false }
      ] }
    });
    assert.deepEqual(build({ showSessionNames: true }).agents.rows, [
      { client: 'codex', waiting: true, project: 'Another project' },
      { client: 'codex', waiting: false, title: 'Work item', project: 'Top Project' },
      { client: 'claude', waiting: false }
    ]);
    assert.equal(build({ showSessionNames: 'true' }).agents.rows[0].project, undefined);
  });

  test(`${runtime} session rows prefer the latest main continuation and the active member's client`, () => {
    const at = seconds => new Date(now - seconds * 1000).toISOString();
    const sessions = {
      'codex:a': { client: 'codex', t3ThreadId: 'thread', lastUsedAt: at(90), turnEnded: true, title: 'Old' },
      'codex:b': { client: 'codex', t3ThreadId: 'thread', lastUsedAt: at(30), waitingForInput: true, title: 'New' },
      'claude:child': { client: 'claude', lastUsedAt: at(0), parentClient: 'codex',
        parentSessionId: 'b', title: 'Child', projectLabel: 'Project' }
    };
    const state = api.buildLiveActivityContentState({ updatedAt: at(0), periods: { today: { sessions } } },
      { showSessionNames: true }, now);
    assert.deepEqual(state.agents, {
      running: 1, clients: ['claude'], rows: [{ client: 'claude', waiting: false, title: 'New', project: 'Project' }]
    });
  });

  test(`${runtime} session rows fit the byte budget without losing counts or splitting Unicode`, () => {
    const updatedAt = new Date(now).toISOString();
    const sessions = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [index, {
      client: '字'.repeat(64), lastUsedAt: updatedAt, title: 'x' + '🍎'.repeat(60), projectLabel: '測'.repeat(90)
    }]));
    const state = api.buildLiveActivityContentState({ updatedAt, periods: { today: { sessions } } },
      { showSessionNames: true }, now);
    assert.equal(state.agents.running, 8);
    assert.equal(state.agents.rows.length, 5);
    assert.deepEqual(state.agents.rows[0], {
      client: '字'.repeat(21), waiting: false, title: 'x' + '🍎'.repeat(23), project: '測'.repeat(16)
    });
    assert.deepEqual(state.agents.clients, ['字'.repeat(21)]);
    assert.ok(Buffer.byteLength(JSON.stringify(state)) <= api.MAX_CONTENT_STATE_BYTES);
    assert.ok(Buffer.byteLength(api.liveActivityPushBody(state, now / 1000)) <= 4096);
  });

  test(`${runtime} only a fresh, complete, empty sessions-only reading dismisses the activity`, () => {
    const updatedAt = new Date(now).toISOString();
    const push = (stats, options = {}) => {
      const state = api.buildLiveActivityContentState(stats, options, now);
      return JSON.parse(api.liveActivityPushBody(state, now / 1000)).aps;
    };
    const final = push({ updatedAt });
    assert.equal(final.event, 'end');
    assert.ok(final['dismissal-date'] < final.timestamp);
    assert.deepEqual(final['content-state'].agents, { running: 0, clients: [] });
    for (const stats of [
      {}, { devices: [{ stale: true, updatedAt }] },
      { updatedAt, sessionDetailsOmitted: { month: 1 } },
      { updatedAt, periods: { today: { sessions: {
        one: { client: 'codex', lastUsedAt: updatedAt, waitingForInput: true }
      } } } }
    ]) {
      const pending = push(stats);
      assert.equal(pending.event, 'update');
      assert.equal(pending['dismissal-date'], undefined);
    }
  });

  test(`${runtime} uses the newest valid device source, never the transport timestamp`, () => {
    const stats = {
      updatedAt: new Date(now).toISOString(),
      devices: [
        { updatedAt: '2026-10-01T00:00:00Z', stale: true },
        { updatedAt: '2026-10-03T00:00:00Z', stale: true },
        { updatedAt: '2099-01-01T00:00:00Z' },
        { updatedAt: 'invalid' }
      ]
    };
    const before = structuredClone(stats);
    const state = api.buildLiveActivityContentState(stats, {}, now);
    assert.equal(state.updatedAt, appleSeconds('2026-10-03T00:00:00Z'));
    assert.equal(state.sourceStale, true);
    assert.deepEqual(stats, before);
    assert.ok(api.liveActivityStaleDate(state, now / 1000) < now / 1000);
  });

  test(`${runtime} only falls back to stats time when devices are absent or empty`, () => {
    for (const devices of [undefined, []]) {
      const state = api.buildLiveActivityContentState({ updatedAt: new Date(now).toISOString(), devices }, {}, now);
      assert.equal(state.updatedAt, now / 1000 - 978307200);
      assert.equal(state.sourceStale, false);
    }
    for (const stats of [
      {}, { updatedAt: 'invalid' }, { updatedAt: '2099-01-01T00:00:00Z' },
      { updatedAt: new Date(now).toISOString(), devices: [{ updatedAt: 'invalid' }] },
      { updatedAt: new Date(now).toISOString(), devices: [{ updatedAt: '2099-01-01T00:00:00Z' }] }
    ]) {
      const state = api.buildLiveActivityContentState(stats, {}, now);
      assert.equal(state.sourceStale, true);
      assert.ok(api.liveActivityStaleDate(state, now / 1000) <= now / 1000);
    }
  });

  test(`${runtime} fifteen-minute age marks the source stale and sets stale-date`, () => {
    const stats = { updatedAt: '2026-10-04T23:40:00Z' }; // 20 minutes before now
    const state = api.buildLiveActivityContentState(stats, {}, now);
    assert.equal(state.sourceStale, true);
    const fresh = api.buildLiveActivityContentState(
      { updatedAt: '2026-10-04T23:55:00Z' }, {}, now
    );
    assert.equal(fresh.sourceStale, false);
    assert.equal(
      api.liveActivityStaleDate(fresh, now / 1000),
      Date.parse('2026-10-04T23:55:00Z') / 1000 + 900
    );
  });

  test(`${runtime} automatic activity keeps waiting distinct and prioritizes its client`, () => {
    const timestamp = new Date(now).toISOString();
    const stats = { periods: { today: { sessions: {
      running: { client: 'claude', lastUsedAt: timestamp, turnEnded: false },
      waiting: { client: 'codex', lastUsedAt: timestamp, waitingForInput: true }
    } } } };
    const state = api.buildLiveActivityContentState(stats, {}, now);
    assert.equal(state.agents.running, 1);
    assert.equal(state.agents.waiting, 1);
    assert.deepEqual(state.agents.clients, ['codex', 'claude']);
    assert.equal(api.buildLiveActivityContentState(stats, {}, now + 601000).agents.waiting, undefined);
  });

  test(`${runtime} all stale devices override a recent source without rewriting its date`, () => {
    const stats = { devices: [{ updatedAt: new Date(now).toISOString(), stale: true }] };
    const state = api.buildLiveActivityContentState(stats, {}, now);
    assert.equal(state.updatedAt, now / 1000 - 978307200);
    assert.equal(state.sourceStale, true);
    assert.equal(api.liveActivityStaleDate(state, now / 1000), now / 1000);
    stats.devices.push({ updatedAt: new Date(now).toISOString(), stale: false });
    assert.equal(api.buildLiveActivityContentState(stats, {}, now).sourceStale, false);
  });

  test(`${runtime} counts running sessions once and schedules the refresh at the earliest expiry`, () => {
    const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
    const stats = {
      periods: {
        today: { sessions: {
          'claude:a': { client: 'claude', lastUsedAt: at(1) },
          'codex:b': { client: 'codex', lastUsedAt: at(4) },
          'claude:c': { client: 'claude', lastUsedAt: at(2) },
          'claude:done': { client: 'claude', lastUsedAt: at(1), turnEnded: true },
          'cursor:old': { client: 'cursor', lastUsedAt: at(30) },
          'codex:gone': { client: 'codex', lastUsedAt: at(1), archived: true }
        } },
        month: { sessions: { 'claude:a': { client: 'claude', lastUsedAt: at(1) } } }
      }
    };
    const state = api.buildLiveActivityContentState(stats, {}, now);
    assert.equal(state.agents.running, 3);
    assert.deepEqual(state.agents.clients, ['claude', 'codex']);
    assert.equal(api.liveActivityRefreshAt(stats, now), now - 4 * 60_000 + 10 * 60_000 + 1);
    assert.equal(api.liveActivityRefreshAt({ periods: {} }, now), null);
  });
  test(`${runtime} provider lease expiry schedules both running and non-running fallback transitions`, () => {
    const now = Date.now();
    for (const state of ['running', 'waiting', 'idle']) {
      const lastUsedAt = new Date(now - (state === 'running' ? 20 * 60_000 : 1000)).toISOString();
      const stats = { periods: { today: { sessions: { one: { client: 'claude', lastUsedAt,
        liveActivity: { state, observedAt: new Date(now).toISOString() } } } } } };
      const before = api.buildLiveActivityContentState(stats, {}, now).agents.running;
      const after = api.buildLiveActivityContentState(stats, {}, now + 30_000).agents.running;
      assert.equal(before, state === 'running' ? 1 : 0);
      assert.equal(after, state === 'running' ? 0 : 1);
      assert.equal(api.liveActivityRefreshAt(stats, now), now + 30_000);
    }
  });
}

for (const [runtime, modulePath] of [
  ['Node', '../../src/shared/liveActivity'], ['Worker', '../../worker/src/shared/liveActivity']
]) {
  test(`${runtime} activity counts match macOS conversation groups, not accounting records`, () => {
    const api = require(modulePath);
    const presentation = require('../../src/electron/renderer/edgeDock/presentation');
    const now = Date.now();
    const at = new Date(now - 1000).toISOString();
    const session = (id, extra = {}) => ({ client: 'codex', sessionId: id, totalTokens: 1,
      lastUsedAt: at, turnEnded: false, ...extra });
    const base = { 'codex:a': session('a'), 'codex:b': session('b'), 'codex:c': session('c'),
      'codex:child-a': session('child-a', { parentSessionId: 'a' }),
      'codex:child-b': session('child-b', { parentSessionId: 'b' }) };
    const conversation = '11111111-1111-4111-8111-111111111111';
    const cases = [
      ['five accounting records / three conversations', { today: { sessions: base } }, 3, 0],
      ['same T3 conversation', { today: { sessions: {
        'codex:a': session('a', { t3ThreadId: conversation }),
        'codex:b': session('b', { t3ThreadId: conversation }) } } }, 1, 0],
      ['native Codex continuation', { today: { sessions: {
        'codex:a': session('a', { nativeSessionId: conversation }),
        'codex:b': session('b', { nativeSessionId: conversation }) } } }, 1, 0],
      ['background reviews excluded', { today: { sessions: {
        'codex:a': session('a'), 'codex:review': session('review', { sessionKind: 'background-review' }) } } }, 1, 0],
      ['waiting child of running parent', { today: { sessions: {
        'codex:a': session('a'), 'codex:child': session('child', { parentSessionId: 'a', waitingForInput: true }) } } }, 1, 0],
      ['waiting parent and child', { today: { sessions: {
        'codex:a': session('a', { waitingForInput: true }),
        'codex:child': session('child', { parentSessionId: 'a', waitingForInput: true }) } } }, 0, 1],
      ['missing parent remains independent', { today: { sessions: {
        'codex:a': session('a'), 'codex:child': session('child', { parentSessionId: 'missing' }) } } }, 2, 0],
      ['month source retained, accounting duplicate counted once', {
        today: { sessions: { 'codex:a': session('a', { turnEnded: true }) } },
        month: { sessions: { 'codex:a': session('a') } } }, 1, 0],
      ['idle activity overlay', { today: { sessions: { 'codex:a': session('a') },
        sessionActivity: { 'codex:a': { state: 'idle', observedAt: at } } } }, 0, 0],
      ['zero-token accounted row', { today: { sessions: { 'codex:a': session('a', { totalTokens: 0 }) } } }, 1, 0],
      ['Grok Bot without explicit open turn', { today: { sessions: {
        'cursor:sand-subagent-a': { client: 'cursor', sessionId: 'sand-subagent-a', totalTokens: 1, lastUsedAt: at } } } }, 0, 0],
      ['Grok Bot group', { today: { sessions: {
        'cursor:sand-subagent-a': { client: 'cursor', sessionId: 'sand-subagent-a', totalTokens: 1, lastUsedAt: at, turnEnded: false },
        'cursor:sand-subagent-b': { client: 'cursor', sessionId: 'sand-subagent-b', totalTokens: 1, lastUsedAt: at, turnEnded: false } } } }, 1, 0]
    ];
    for (const [name, periods, expectedRunning, expectedWaiting] of cases) {
      const stats = { periods };
      const original = structuredClone(stats);
      const [cell] = presentation.buildEdgeDockCells(stats,
        { items: [{ type: 'stat', metric: presentation.SESSIONS_METRIC }] });
      const desktop = { running: presentation.runningSessionSummary(cell.sessions, now).count,
        waiting: presentation.waitingSessionSummary(cell.sessions, now).count };
      const pushed = api.buildLiveActivityContentState(stats, {}, now).agents;
      assert.deepEqual(desktop, { running: expectedRunning, waiting: expectedWaiting }, `${name}: desktop oracle`);
      assert.deepEqual({ running: pushed.running, waiting: pushed.waiting || 0 }, desktop, name);
      assert.deepEqual(stats, original, `${name}: no accounting mutation`);
    }
  });
}

test('pending ACP observations reach authenticated devices and expire without increasing accounting totals', () => {
  const { syncPayload } = require('../../src/shared/syncPayload');
  const { aggregateDevices, mergeDeviceRecord } = require('../../src/shared/usage');
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  const summary = { deviceId: 'source', updatedAt: observedAt, today: { totalTokens: 0 },
    nativeSessions: { today: { 'antigravity:session': { sessionId: 'session', client: 'antigravity',
      native: true, tokenDataUnavailable: true, title: 'private', liveActivity: { state: 'running', observedAt } } } } };
  const wire = syncPayload(summary);
  assert.deepEqual(wire.pendingAntigravityActivity, { session: observedAt });
  assert.equal(wire.nativeSessions, undefined);
  const record = mergeDeviceRecord(null, wire);
  const stats = aggregateDevices([record], 60000, now);
  assert.equal(stats.periods.today.totalTokens, 0);
  assert.deepEqual(stats.periods.today.sessions && Object.keys(stats.periods.today.sessions), []);
  assert.equal(buildLiveActivityContentState(stats, {}, now).agents.running, 1);
  assert.equal(buildLiveActivityContentState(stats, {}, now + 30000).agents.running, 0);
  assert.equal(liveActivityRefreshAt(stats, now), now + 30000);
  assert.equal(mergeDeviceRecord(record, { ...summary, nativeSessions: undefined }).pendingAntigravityActivity, undefined);
});

test('push uses complete daily session detail or marks activity unknown without changing accounting', async () => {
  const { aggregateDevices, normalizeDeviceRecord } = require('../../src/shared/usage');
  const { dailyRangeKeys, encodeFixedRangeSnapshot } = require('../../src/shared/fixedRangeSync');
  const { recoverActivityDevice } = require('../../src/shared/liveActivity');
  const observedAt = '2026-12-02T12:00:00Z';
  const now = Date.parse(observedAt);
  const day = '2026-12-02';
  const period = { totalTokens: 51, sessions: {
    'codex:work': {client: 'codex', sessionId: 'work', totalTokens: 51, lastUsedAt: observedAt}
  } };
  const device = normalizeDeviceRecord({
    deviceId: 'desk', updatedAt: observedAt, today: {totalTokens: 51}, month: {totalTokens: 51},
    sessionDetailsOmitted: { today: 1, month: 1 },
    periodWindows: { today: { key: day, endsAt: '2026-12-03T00:00:00Z' },
      month: { key: '2026-12', endsAt: '2027-01-01T00:00:00Z' } }
  });
  const dates = dailyRangeKeys({start: '2026-11-02', end: day});
  const snapshot = { ...encodeFixedRangeSnapshot({ dailySessionPeriods:
    Object.fromEntries(dates.map(key => [key, key === day ? period : {totalTokens: 0}])) },
  {maxPageBytes: 65536}), observedAt: device.updatedAt, revision: 'current' };
  const state = dev => buildLiveActivityContentState(aggregateDevices([dev], 60000, now), {}, now);
  const incomplete = state(device);
  assert.equal(incomplete.agents.incomplete, true);
  const recovered = await recoverActivityDevice(device, snapshot, i => snapshot.pages[i], now);
  assert.equal(state(recovered).agents.running, 1);
  assert.equal(state(recovered).agents.rows[0].client, 'codex');
  assert.equal(state(recovered).agents.incomplete, undefined);
  const stale = await recoverActivityDevice(device, {...snapshot, observedAt: 'stale'}, i => snapshot.pages[i], now);
  assert.equal(state(stale).agents.incomplete, true);
  const missing = await recoverActivityDevice(device, snapshot, () => undefined, now);
  assert.equal(state(missing).agents.incomplete, true);
});

test('resumed pending Antigravity replaces archived presentation while preserving measured usage', () => {
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  const stats = { devices: [{pendingAntigravityActivity:{abc:observedAt}}], periods: {today:{
    totalTokens:155, sessions:{'antigravity:abc':{client:'antigravity',sessionId:'abc',totalTokens:155,
      archived:true,lastUsedAt:observedAt}}
  }}};
  const state = buildLiveActivityContentState(stats, {}, now);
  assert.equal(state.agents.running, 1);
  assert.equal(stats.periods.today.totalTokens, 155);
  assert.equal(buildLiveActivityContentState(stats, {}, now + 30000).agents.running, 0);
});

test('ActivityKit uses the newest valid observation across periods independently of the accounting row', () => {
  const now = Date.now();
  const at = delta => new Date(now + delta).toISOString();
  const key = 'codex:x';
  const complete = { client: 'codex', sessionId: 'x', lastUsedAt: at(-60000), turnEnded: true, totalTokens: 100 };
  const waiting = { state: 'waiting', observedAt: at(-1000) };
  const idle = { state: 'idle', observedAt: at(-3000) };
  const month = { sessions: { [key]: { ...complete, liveActivity: idle } } };
  const cases = [
    {month, today:{sessions:{[key]:{...complete, liveActivity:waiting}}}, expected:'waiting'},
    {month, today:{sessionActivity:{[key]:waiting}}, expected:'waiting'},
    {month:{sessions:{[key]:{...complete,liveActivity:waiting}}}, today:{sessionActivity:{[key]:idle}}, expected:'waiting'},
    {month, today:{sessions:{[key]:{...complete,archived:true,liveActivity:waiting}}}, expected:'idle'},
    {month, today:{sessionActivity:{[key]:{...waiting,observedAt:at(5000)}}}, expected:'idle'},
    {month:{sessions:{[key]:{...complete,liveActivity:{...idle,observedAt:waiting.observedAt}}}},
      today:{sessionActivity:{[key]:waiting}}, expected:'waiting'}
  ];
  for (const {month, today, expected} of cases) {
    const stats = { periods: {today, month} };
    const agents = buildLiveActivityContentState(stats, {}, now).agents;
    assert.equal(agents.waiting || 0, expected === 'waiting' ? 1 : 0);
    assert.equal(agents.running, 0);
    const lease = expected === 'waiting' ? waiting : idle;
    assert.equal(liveActivityRefreshAt(stats, now), Date.parse(lease.observedAt) + 30000);
  }
});

test('start and update registration IDs occupy separate namespaces', () => {
  const api = require('../../src/shared/liveActivity');
  const start = { activityID: 'start-55555555-1111-4444-8888-111111111111', token: 'a'.repeat(64),
    started: true };
  const record = api.normalizeLiveActivityRegistration(start, true);
  assert.equal(record.started, false);
  for (const bad of [{ activityID: 'current' }, { startID: start.activityID }]) {
    assert.throws(() => api.normalizeLiveActivityRegistration({ ...start, ...bad }, true), /invalid_live_activity_registration/);
  }
  assert.throws(() => api.normalizeLiveActivityRegistration({ ...start, startID: ['invalid'] }), /invalid_live_activity_registration/);
  assert.throws(() => api.normalizeLiveActivityRegistration(start),
    /invalid_live_activity_registration/);
});

test('start claims ignore stale or incomplete frames, retry failures and protect token replacements', async () => {
  const { deliverLiveActivities, normalizeLiveActivityRegistration } = require('../../src/shared/liveActivity');
  const input = { activityID: 'start-55555555-1111-4444-8888-111111111111', token: 'a'.repeat(64) };
  const updatedAt = new Date().toISOString();
  const active = { updatedAt, periods: { today: { sessions: {
    one: { client: 'codex', lastUsedAt: updatedAt }
  } } } };
  const stale = { ...active, devices: [{ updatedAt, stale: true }] };
  const incomplete = { ...active, sessionDetailsOmitted: { today: 1 } };
  let current = normalizeLiveActivityRegistration(input, true);
  let calls = 0;
  const replacement = { ...current, token: 'b'.repeat(64) };
  const apns = { async send() {
    calls++;
    assert.equal(current.started, true);
    if (calls === 1) throw new Error('offline');
    if (calls === 2) return { sent: false, status: 503 };
    if (calls === 3) return { sent: true };
    if (calls === 4) current = replacement;
    return { invalid: true };
  } };
  const dispatch = stats => deliverLiveActivities(stats, [current], apns, (old, next) => {
    if (old !== current) return false;
    current = next;
    return true;
  }, () => {}, new Map());
  for (const frame of [stale, incomplete, { updatedAt }]) await dispatch(frame);
  assert.equal(calls, 0);
  for (let index = 0; index < 4; index++) await dispatch(active);
  assert.equal(calls, 3);
  await dispatch({ updatedAt, sessionDetailsOmitted: { month: 2 } });
  await dispatch({ devices: [{ updatedAt, stale: true }] });
  await dispatch(active);
  assert.equal(calls, 3);
  await dispatch({ updatedAt });
  await dispatch(active);
  assert.equal(current, replacement);
  await dispatch(active);
  assert.equal(current, null);
});

test('only changed activity or a four-minute heartbeat pushes, independently per device', async t => {
  const api = require('../../src/shared/liveActivity');
  const sent = [], lastSent = new Map();
  let now = Date.parse('2026-12-25T09:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const regs = [false, true].map((showSessionNames, i) => api.normalizeLiveActivityRegistration({
    activityID: 'device-' + i, token: String(i).repeat(64), showSessionNames
  }));
  let title = 'One', waiting = false;
  const send = async (token, state, startID, priority) => {
    sent.push([token[0], state.agents.running, priority]);
    return { sent: true };
  };
  const dispatch = () => {
    const updatedAt = new Date(now).toISOString();
    return api.deliverLiveActivities({ updatedAt, periods: { today: { sessions: {
      one: { client: 'codex', title, lastUsedAt: updatedAt, waitingForInput: waiting }
    } } } }, regs, {send}, assert.fail, assert.fail, lastSent);
  };
  await dispatch();
  now += 1000;
  await dispatch();
  assert.equal(sent.length, 2);
  title = 'Two';
  await dispatch();
  assert.deepEqual(sent.slice(2), [['1', 1, 5]]);
  now += 1000;
  waiting = true;
  const next = await dispatch();
  assert.deepEqual(sent.slice(3), [['0', 0, 10], ['1', 0, 10]]);
  assert.equal(next, now + 240_000);
  now += 239_999;
  assert.equal(await dispatch(), next);
  assert.equal(sent.length, 5);
  now++;
  await dispatch();
  assert.deepEqual(sent.slice(5), [['0', 0, 5], ['1', 0, 5]]);
});

test('failed deliveries retry and an in-flight response cannot restore a removed activity', async () => {
  const { deliverLiveActivities } = require('../../src/shared/liveActivity');
  const lastSent = new Map();
  const registration = { activityID: 'phone', token: 'f'.repeat(64), showSessionNames: true };
  const updatedAt = new Date().toISOString();
  const stats = { updatedAt, periods: { today: { sessions: {
    one: { client: 'codex', title: 'Private', lastUsedAt: updatedAt }
  } } } };
  let attempts = 0;
  const apns = { async send() {
    attempts++;
    if (attempts === 1) return { sent: false };
    if (attempts === 2) lastSent.delete(registration.activityID);
    return { sent: true };
  } };
  const dispatch = () => deliverLiveActivities(stats, [registration], apns, assert.fail, assert.fail, lastSent);
  await dispatch();
  await dispatch();
  assert.equal(lastSent.size, 0);
  await dispatch();
  await dispatch();
  assert.equal(attempts, 3);
});
