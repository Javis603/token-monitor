'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

function activeDevice(client = 'codex') {
  return { deviceId: 'device', periods: { today: { totalTokens: 100, sessions: {
    [client + ':one']: { client, sessionId: 'one', totalTokens: 100, lastUsedAt: new Date().toISOString(), turnEnded: false }
  } } } };
}

test('Worker stores and removes authenticated ActivityKit registrations', async () => {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const entries = new Map();
  const storage = {
    async get(key) { return entries.get(key); },
    async list({ prefix }) {
      return new Map(Array.from(entries.entries()).filter(([key]) => key.startsWith(prefix)));
    },
    async put(key, value) { entries.set(key, value); },
    async delete(key) { entries.delete(key); }
  };
  const hub = new worker.HubDO({ storage }, { TOKEN_MONITOR_SECRET: 'secret' });
  const payload = {
    activityID: 'activity-1',
    token: 'c'.repeat(64)
  };
  const headers = {
    authorization: 'Bearer secret',
    'content-type': 'application/json'
  };

  const register = await hub.fetch(new Request(
    'https://example.com/api/live-activities/register',
    { method: 'POST', headers, body: JSON.stringify(payload) }
  ));
  assert.equal(register.status, 200);
  assert.deepEqual(await register.json(), {
    ok: true,
    activityID: 'activity-1',
    pushEnabled: false
  });
  assert.equal(entries.has('activity:activity-1'), true);

  const remove = await hub.fetch(new Request(
    'https://example.com/api/live-activities/activity-1',
    { method: 'DELETE', headers }
  ));
  assert.equal(remove.status, 200);
  assert.equal(entries.has('activity:activity-1'), false);
});

async function makeHub() {
  const { HubDO } = await import('../../worker/src/index.js');
  const entries = new Map();
  const kept = [];
  const state = {
    storage: {
      async get(key) { return structuredClone(entries.get(key)); },
      async put(key, value) { entries.set(key, structuredClone(value)); },
      async delete(key) { entries.delete(key); },
      async list({ prefix }) { return new Map([...entries].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])); }
    },
    async blockConcurrencyWhile(fn) { return fn(); },
    waitUntil(promise) { kept.push(promise); }
  };
  const hub = new HubDO(state, { TOKEN_MONITOR_SECRET: 'secret', PUBLIC_STATS_ENABLED: 'true' });
  await hub.ready;
  return { hub, entries, kept };
}

function registerInput(token = 'a'.repeat(64)) {
  return { activityID: 'activity', token };
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('timed out waiting for push');
}

function request(route, method = 'GET', payload) {
  return new Request(`https://hub.example${route}`, {
    method, headers: { authorization: 'Bearer secret', 'content-type': 'application/json', 'x-token-monitor-response': 'minimal' },
    ...(payload ? { body: JSON.stringify(payload) } : {})
  });
}

test('Worker holds coalesced push lifetime, serializes batches and preserves replaced tokens', async () => {
  const { hub, entries, kept } = await makeHub();
  const pushes = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  hub.apns = { enabled: true, async send(token, state) {
    pushes.push({ token, state });
    return pushes.length === 1 ? pending : { sent: true };
  } };
  try {
    await hub.registerLiveActivity(registerInput());
    await waitFor(() => pushes.length === 1);
    let settled = false;
    kept[0].then(() => { settled = true; });
    await hub.registerLiveActivity(registerInput('b'.repeat(64)));
    const response = await hub.fetch(request('/api/ingest', 'POST', activeDevice()));
    assert.equal(response.status, 200);
    await hub.fetch(request('/api/ingest', 'POST', activeDevice('claude')));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(pushes.length, 1);
    assert.equal(settled, false, 'waitUntil includes the actual send, not only its timer');
    release({ invalid: true });
    await waitFor(() => pushes.length === 2);
    await Promise.all(kept);
    assert.equal(pushes[1].state.agents.clients[0], 'claude');
    assert.equal(pushes[1].token, 'b'.repeat(64));
    assert.equal(entries.get('activity:activity').token, 'b'.repeat(64));
    await hub.fetch(request('/api/devices/device', 'DELETE'));
    await waitFor(() => pushes.length === 3);
    assert.equal(pushes[2].state.agents.running, 0);
  } finally {
    release({ sent: true });
    await Promise.all(kept);
  }
});

test('Worker isolates transport failures from invalid token cleanup', async (t) => {
  const { hub, entries } = await makeHub();
  await hub.registerLiveActivity(registerInput());
  await hub.registerLiveActivity({ ...registerInput('b'.repeat(64)), activityID: 'invalid' });
  t.mock.method(console, 'warn', () => {});
  hub.apns = { enabled: true, async send(token) {
    if (token.startsWith('a')) throw new Error('offline');
    return { invalid: true };
  } };
  await hub.pushLiveActivityStats(await hub.getStats());
  assert.ok(entries.has('activity:activity'));
  assert.ok(!entries.has('activity:invalid'));
});

test('Worker retires only the exact registration of an accepted session end', async () => {
  const { hub, entries } = await makeHub();
  for (const [activityID, letter] of [['ended', 'a'], ['replacement', 'b'], ['offline', 'c']]) {
    await hub.registerLiveActivity({ activityID, token: letter.repeat(64) });
  }
  const saved = await hub.listLiveActivities();
  const replacement = await hub.registerLiveActivity({ ...registerInput('b'.repeat(64)), activityID: 'replacement' });
  hub.apns = { enabled: true, async send(token) { return { sent: !token.startsWith('c') }; } };
  await hub.pushLiveActivityStats({ updatedAt: new Date().toISOString() }, saved);
  assert.equal(entries.has('activity:ended'), false);
  assert.ok(entries.has('activity:offline'));
  assert.deepEqual(entries.get('activity:replacement'), replacement);
});

test('Worker title revocation refreshes the activity even when no new data arrives', async () => {
  const { hub, kept } = await makeHub();
  hub.env.TOKEN_MONITOR_SYNC_SESSION_TITLES = '1';
  await hub.ensureTitlePrivacy();
  const { generation } = await hub.setSyncTitlePolicy('desk', true);
  const response = await hub.fetch(request('/api/ingest', 'POST', {
    deviceId: 'desk', sessionTitleSyncGeneration: generation, periods: { today: {
      totalTokens: 10, sessions: {
        'codex:one': { client: 'codex', sessionId: 'one', totalTokens: 10, lastUsedAt: new Date().toISOString(), title: 'Active work' }
      }
    } }
  }));
  assert.equal(response.status, 200);
  const pushes = [];
  hub.apns = { enabled: true, async send(_token, state) { pushes.push(state); return { sent: true }; } };
  await hub.registerLiveActivity({ ...registerInput(), showSessionNames: true });
  await Promise.all(kept);
  assert.equal(pushes[0].agents.rows[0].title, 'Active work');
  await hub.setSyncTitlePolicy('desk', false);
  await Promise.all(kept);
  assert.deepEqual(pushes[1].agents.rows, [{ client: 'codex', waiting: false }]);
});

test('Worker registration stays private and requires the configured secret', async () => {
  const { hub } = await makeHub();
  const anonymous = await hub.fetch(new Request('https://hub.example/api/live-activities/register', { method: 'POST', body: '{}' }));
  assert.equal(anonymous.status, 401);
  const invalid = await hub.fetch(request('/api/live-activities/register', 'POST', { ...registerInput(), activityID: 'bad/id' }));
  assert.equal(invalid.status, 400);
  await hub.registerLiveActivity(registerInput());
  for (const route of ['/api/stats', '/api/public/stats', '/api/devices', '/api/health']) {
    const text = await (await hub.fetch(request(route))).text();
    assert.ok(!text.includes('a'.repeat(64)), route);
    assert.ok(!text.includes('liveActivities'), route);
  }
  const badDelete = await hub.fetch(request('/api/live-activities/%ZZ', 'DELETE'));
  assert.equal(badDelete.status, 400);
  const abort = new AbortController();
  const stream = await hub.fetch(new Request('https://hub.example/api/stats/stream', {
    headers: { authorization: 'Bearer secret' }, signal: abort.signal
  }));
  const reader = stream.body.getReader();
  try {
    const frame = new TextDecoder().decode((await reader.read()).value);
    assert.match(frame, /event: snapshot/);
    assert.ok(!frame.includes('a'.repeat(64)));
    assert.ok(!frame.includes('activity:activity'));
  } finally {
    abort.abort();
    // Drain the writer's close after abort instead of cancelling its pending write.
    while (!(await reader.read()).done) { /* drain */ }
  }
});

test('Worker late invalid result preserves a same-token registration made in the same millisecond', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const { hub, entries, kept } = await makeHub();
  const original = await hub.registerLiveActivity(registerInput());
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  hub.apns = { enabled: true, async send() { calls += 1; return pending; } };
  const dispatch = hub.pushLiveActivityStats(await hub.getStats());
  try {
    await waitFor(() => calls === 1);
    const replacement = await hub.registerLiveActivity({
      ...registerInput(), showSessionNames: true
    });
    assert.notEqual(original.registrationID, replacement.registrationID);
    hub.apns.enabled = false;
    release({ invalid: true });
    await dispatch;
    await Promise.all(kept);
    assert.equal(entries.get('activity:activity')?.showSessionNames, true);
  } finally {
    hub.apns.enabled = false;
    release({ sent: true });
    await dispatch;
    await Promise.all(kept);
  }
});

test('Worker schedules a heartbeat alarm, pushes changes immediately and skips retired targets', async t => {
  const { hub, kept } = await makeHub();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 });
  const pushes = [], alarms = [];
  hub.state.storage.setAlarm = async at => { alarms.push(at); };
  hub.apns = { enabled: true, async send(token, state) {
    pushes.push(state); return { sent: true };
  } };
  const ingest = client => hub.fetch(request('/api/ingest', 'POST', activeDevice(client)));
  const flush = async (ms = 0) => {
    t.mock.timers.tick(ms);
    await Promise.all(kept);
  };
  await hub.registerLiveActivity(registerInput());
  await ingest('codex');
  await flush();
  assert.equal(pushes.length, 1);
  assert.equal(alarms.at(-1), Date.now() + 240_000);
  t.mock.timers.tick(1000);
  await ingest('codex');
  await flush();
  assert.equal(pushes.length, 1);
  assert.equal(alarms.at(-1), Date.now() + 239_000);
  t.mock.timers.tick(239_000);
  const alarm = hub.alarm();
  await flush();
  await alarm;
  assert.equal(pushes.length, 2);
  await ingest('codex');
  await ingest('claude');
  await flush();
  assert.equal(pushes.length, 3);
  assert.equal(pushes[2].agents.clients[0], 'claude');
  await ingest('codex');
  await hub.fetch(request('/api/live-activities/activity', 'DELETE'));
  await flush();
  assert.equal(pushes.length, 3);
});

test('Worker delta ingest advances upload revision and pushes the reconstructed session end', async () => {
  const { hub, kept } = await makeHub();
  const pushes = [];
  hub.apns = { enabled: true, async send(_token, state) { pushes.push(state); return { sent: true }; } };
  try {
    const fullRequest = request('/api/ingest', 'POST', activeDevice());
    fullRequest.headers.set('x-token-monitor-upload', '1');
    const full = await (await hub.fetch(fullRequest)).json();
    assert.ok(full.upload.revision);
    await hub.registerLiveActivity(registerInput());
    await waitFor(() => pushes.some(state => state.agents.running === 1));
    const delta = await hub.fetch(request('/api/ingest/delta', 'POST', { deviceId: 'device', baseRevision: full.upload.revision,
      patch: [{ op: 'replace', path: '/periods/today/sessions/codex:one/turnEnded', value: true }] }));
    assert.equal(delta.status, 200);
    assert.notEqual((await delta.json()).upload.revision, full.upload.revision);
    await waitFor(() => pushes.some(state => state.agents.running === 0));
  } finally {
    hub.apns.enabled = false;
    await hub.fetch(request('/api/live-activities/activity', 'DELETE'));
    await Promise.all(kept);
  }
});

test('Worker skips device reads and expiry alarms when no activity can receive a push', async () => {
  const { hub, kept } = await makeHub();
  hub.apns = {enabled:true};
  let deviceReads = 0;
  let alarms = 0;
  hub.listDevices = async () => { deviceReads++; return []; };
  hub.state.storage.setAlarm = async () => { alarms++; };
  hub.state.storage.deleteAlarm = async () => { alarms++; };
  hub.scheduleLiveActivityPush();
  await Promise.all(kept);
  assert.equal(deviceReads, 0);
  assert.equal(alarms, 0);
});

test('Worker arms only authenticated start registrations, even when an update arrives first', async () => {
  const { hub, entries } = await makeHub();
  const startID = 'start-55555555-1111-4444-8888-111111111111';
  const start = { ...registerInput(), activityID: startID };
  const path = '/api/live-activities/register-start';
  assert.equal((await hub.fetch(new Request('https://hub.example' + path, { method: 'POST', body: JSON.stringify(start) }))).status, 401);
  assert.equal((await hub.fetch(request(path, 'POST', registerInput()))).status, 400);
  assert.equal((await hub.fetch(request(path, 'POST', start))).status, 200);
  const update = { ...start, activityID: 'current', token: 'b'.repeat(64), startID };
  await hub.registerLiveActivity(update);
  const updatedAt = new Date().toISOString();
  const active = { updatedAt, periods: { today: { sessions: {
    'codex:one': { client: 'codex', waitingForInput: true, lastUsedAt: updatedAt }
  } } } };
  const sends = [];
  hub.apns = { enabled: true, async send(token, state, id) {
    sends.push({ token, state, id });
    return { sent: true };
  } };
  await hub.pushLiveActivityStats(active);
  assert.deepEqual(sends.map(push => push.token), [update.token]);
  assert.equal(entries.get('activity:' + startID).started, true);
  await hub.unregisterLiveActivity('current');
  await hub.pushLiveActivityStats(active);
  assert.equal(sends.length, 1, 'dismissal does not reopen in the same session');
  await hub.pushLiveActivityStats({ updatedAt });
  await hub.pushLiveActivityStats(active);
  await hub.pushLiveActivityStats(active);
  assert.equal(sends.length, 2);
  assert.equal(sends.at(-1).id, startID);
  assert.equal(sends.at(-1).state.agents.waiting, 1);
  assert.equal((await hub.fetch(request('/api/live-activities/' + startID, 'DELETE'))).status, 200);
  assert.equal(entries.has('activity:' + startID), false);
});
