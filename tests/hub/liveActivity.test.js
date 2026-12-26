'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHub } = require('../../src/hub/server');

function tempDataFile() {
  return path.join(os.tmpdir(), `tm-live-activity-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
}

function activeDevice(client = 'codex') {
  return { deviceId: 'device', periods: { today: { totalTokens: 100, sessions: {
    [client + ':one']: { client, sessionId: 'one', totalTokens: 100, lastUsedAt: new Date().toISOString(), turnEnded: false }
  } } } };
}

test('Hub registers a Live Activity and pushes the latest state after ingest', async () => {
  const dataFile = tempDataFile();
  const pushes = [];
  const hub = createHub({
    dataFile,
    logger: { error() {}, warn() {} },
    apns: {
      enabled: true,
      async send(token, state) {
        pushes.push({ token, state });
        return { sent: true };
      }
    }
  });
  try {
    hub.registerLiveActivity({
      activityID: 'activity-1',
      token: 'b'.repeat(64)
    });
    hub.ingest(activeDevice());

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].token, 'b'.repeat(64));
    assert.equal(pushes[0].state.agents.running, 1);
    assert.equal(hub.unregisterLiveActivity('activity-1'), true);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

async function waitFor(predicate) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('timed out waiting for push');
}

function registration(activityID, token = 'a'.repeat(64)) {
  return { activityID, token };
}

test('Hub retires accepted session ends, retaining failures and same-token replacements', async () => {
  const dataFile = tempDataFile();
  const pushes = [];
  let replaced = false;
  const hub = createHub({ dataFile, apns: {
    enabled: true,
    async send(token, state) {
      pushes.push(state);
      if (token.startsWith('b') && !replaced) {
        replaced = true;
        hub.ingest(activeDevice());
        hub.registerLiveActivity({ ...registration('replacement', token), showSessionNames: true });
      }
      return { sent: !token.startsWith('c') };
    }
  } });
  try {
    hub.ingest({ deviceId: 'desk', updatedAt: new Date().toISOString() });
    for (const [id, letter] of [['ended', 'a'], ['replacement', 'b'], ['offline', 'c']]) {
      hub.registerLiveActivity({ ...registration(id, letter.repeat(64)) });
    }
    await waitFor(() => pushes.some(state => state.agents.running === 1));
    assert.equal(pushes[0].agents.running, 0);
    const saved = JSON.parse(fs.readFileSync(dataFile)).liveActivities;
    assert.equal(saved.ended, undefined);
    assert.ok(saved.offline);
    assert.ok(saved.replacement);
    assert.equal(saved.replacement.showSessionNames, true);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Hub title revocation also clears opted-in ActivityKit titles without a new ingest', async () => {
  const dataFile = tempDataFile();
  const pushes = [];
  const hub = createHub({ dataFile, syncSessionTitles: true, apns: {
    enabled: true,
    async send(_token, state) { pushes.push(state); return { sent: true }; }
  } });
  try {
    const { generation } = hub.setSyncTitlePolicy('desk', true);
    hub.ingest({ deviceId: 'desk', sessionTitleSyncGeneration: generation, periods: { today: {
      totalTokens: 10, sessions: {
        'codex:one': { client: 'codex', sessionId: 'one', totalTokens: 10, lastUsedAt: new Date().toISOString(), title: 'Active work' }
      }
    } } });
    hub.registerLiveActivity({ ...registration('names'), showSessionNames: true });
    await waitFor(() => pushes.length === 1);
    assert.equal(pushes[0].agents.rows[0].title, 'Active work');
    hub.setSyncTitlePolicy('desk', false);
    await waitFor(() => pushes.length === 2);
    assert.deepEqual(pushes[1].agents.rows, [{ client: 'codex', waiting: false }]);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Hub serializes pushes, coalesces latest state and preserves a replacement token', async () => {
  const dataFile = tempDataFile();
  const pushes = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const hub = createHub({ dataFile, logger: { warn() {} }, apns: {
    enabled: true,
    async send(token, state) {
      pushes.push({ token, state });
      return pushes.length === 1 ? pending : { sent: true };
    }
  } });
  try {
    hub.registerLiveActivity(registration('activity'));
    await waitFor(() => pushes.length === 1);
    hub.registerLiveActivity(registration('activity', 'b'.repeat(64)));
    hub.ingest(activeDevice());
    hub.ingest(activeDevice('claude'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(pushes.length, 1, 'no concurrent batches while APNs is pending');
    release({ invalid: true });
    await waitFor(() => pushes.length === 2);
    assert.equal(pushes[1].token, 'b'.repeat(64));
    assert.equal(pushes[1].state.agents.clients[0], 'claude');
    assert.equal(JSON.parse(fs.readFileSync(dataFile)).liveActivities.activity.token, 'b'.repeat(64));
  } finally {
    release({ sent: true });
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Hub stop cancels follow-up work from an in-flight push', async () => {
  const dataFile = tempDataFile();
  let pushes = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const hub = createHub({ dataFile, apns: {
    enabled: true,
    async send() { pushes += 1; return pending; }
  } });
  try {
    hub.registerLiveActivity(registration('activity'));
    await waitFor(() => pushes === 1);
    hub.ingest({ deviceId: 'device' });
    await hub.stop();
    release({ invalid: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(pushes, 1);
    assert.ok(JSON.parse(fs.readFileSync(dataFile)).liveActivities.activity, 'late results do not mutate stopped hub');
  } finally {
    release({ sent: true });
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('one failed target does not prevent invalid token cleanup for other targets', async () => {
  const dataFile = tempDataFile();
  let calls = 0;
  const hub = createHub({ dataFile, logger: { warn() {} }, apns: {
    enabled: true,
    async send(token) {
      calls += 1;
      if (token.startsWith('a')) throw new Error('offline');
      return { invalid: true };
    }
  } });
  try {
    hub.registerLiveActivity(registration('offline'));
    hub.registerLiveActivity(registration('invalid', 'b'.repeat(64)));
    await waitFor(() => calls === 2 && !JSON.parse(fs.readFileSync(dataFile)).liveActivities.invalid);
    assert.ok(JSON.parse(fs.readFileSync(dataFile)).liveActivities.offline);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('registration API enforces auth, validates JSON and never exposes tokens in stats', async () => {
  const dataFile = tempDataFile();
  const hub = createHub({ port: 0, host: '127.0.0.1', secret: 'secret', dataFile, apns: { enabled: false } });
  try {
    await hub.start();
    const url = `http://127.0.0.1:${hub.server.address().port}`;
    const headers = { authorization: 'Bearer secret', 'content-type': 'application/json' };
    assert.equal((await fetch(`${url}/api/live-activities/register`, { method: 'POST', body: '{}' })).status, 401);
    assert.equal((await fetch(`${url}/api/live-activities/register`, { method: 'POST', headers, body: '{' })).status, 400);
    const response = await fetch(`${url}/api/live-activities/register`, { method: 'POST', headers, body: JSON.stringify(registration('activity')) });
    assert.deepEqual(await response.json(), { ok: true, activityID: 'activity', pushEnabled: false });
    assert.equal((await (await fetch(`${url}/api/health`)).json()).liveActivityPushEnabled, false);
    const stats = await (await fetch(`${url}/api/stats`, { headers })).text();
    assert.ok(!stats.includes('a'.repeat(64)));
    assert.ok(!stats.includes('liveActivities'));
    const abort = new AbortController();
    const stream = await fetch(`${url}/api/stats/stream`, { headers, signal: abort.signal });
    const reader = stream.body.getReader();
    try {
      const frame = new TextDecoder().decode((await reader.read()).value);
      assert.match(frame, /event: snapshot/);
      assert.ok(!frame.includes('a'.repeat(64)));
      assert.ok(!frame.includes('liveActivities'));
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
    assert.equal((await fetch(`${url}/api/live-activities/activity`, { method: 'DELETE' })).status, 401);
    assert.equal((await fetch(`${url}/api/live-activities/%ZZ`, { method: 'DELETE', headers })).status, 400);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Hub coalesces bursts, skips clock changes and wakes for heartbeats until deletion or stop', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 });
  const dataFile = tempDataFile();
  const pushes = [];
  const hub = createHub({ dataFile, apns: {
    enabled: true,
    async send(token, state) { pushes.push({ token, state }); return { sent: true }; }
  } });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  try {
    hub.registerLiveActivity(registration('activity'));
    hub.ingest(activeDevice());
    t.mock.timers.tick(0);
    await flush();
    assert.equal(pushes.length, 1);
    t.mock.timers.tick(1000);
    hub.ingest(activeDevice());
    t.mock.timers.tick(0);
    await flush();
    assert.equal(pushes.length, 1);
    t.mock.timers.tick(239_000);
    await flush();
    assert.equal(pushes.length, 2, 'heartbeat without another upload');
    hub.ingest(activeDevice());
    hub.ingest(activeDevice('claude'));
    t.mock.timers.tick(0);
    await flush();
    assert.equal(pushes.length, 3);
    assert.equal(pushes[2].state.agents.clients[0], 'claude');

    hub.ingest(activeDevice());
    hub.unregisterLiveActivity('activity');
    t.mock.timers.tick(240_000);
    await flush();
    assert.equal(pushes.length, 3, 'deleted registrations are not sent from old timers');
    hub.registerLiveActivity(registration('activity'));
    await hub.stop();
    t.mock.timers.tick(240_000);
    await flush();
    assert.equal(pushes.length, 3, 'stop cancels queued work');
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('Hub reloads private registrations and retries a failed target after the next update', async () => {
  const dataFile = tempDataFile();
  const original = createHub({ dataFile, apns: { enabled: false } });
  original.registerLiveActivity(registration('activity'));
  await original.stop();
  let calls = 0;
  const hub = createHub({ dataFile, logger: { warn() {} }, apns: {
    enabled: true,
    async send() { calls += 1; if (calls === 1) throw new Error('offline'); return { sent: true }; }
  } });
  try {
    hub.ingest({ deviceId: 'device' });
    await waitFor(() => calls === 1);
    assert.ok(JSON.parse(fs.readFileSync(dataFile)).liveActivities.activity);
    hub.deleteDevice('device');
    await waitFor(() => calls === 2);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});


test('Hub restart restores Live Activity pushes and flushes batched usage on stop', async () => {
  const dataFile = tempDataFile();
  const pushes = [];
  const hub = createHub({ port: 0, host: '127.0.0.1', dataFile, persistIntervalMs: 60_000, apns: {
    enabled: true,
    async send(token, state) { pushes.push({ token, state }); return { sent: true }; }
  } });
  try {
    await hub.start();
    hub.ingest(activeDevice());
    hub.registerLiveActivity(registration('activity'));
    await waitFor(() => pushes.length === 1);
    hub.ingest(activeDevice());
    await hub.stop();
    assert.equal(JSON.parse(fs.readFileSync(dataFile)).devices.device.periods.today.totalTokens, 100);
    const stoppedPushCount = pushes.length;
    await hub.start();
    hub.ingest(activeDevice('claude'));
    await waitFor(() => pushes.length > stoppedPushCount);
    assert.equal(pushes.at(-1).state.agents.clients[0], 'claude');
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});


test('Node delta ingest advances upload revision and pushes the reconstructed session end', async () => {
  const dataFile = tempDataFile();
  const pushes = [];
  const hub = createHub({ port: 0, host: '127.0.0.1', secret: 'secret', dataFile,
    apns: { enabled: true, async send(_token, state) { pushes.push(state); return { sent: true }; } } });
  try {
    await hub.start();
    const url = `http://127.0.0.1:${hub.server.address().port}`;
    const headers = { authorization: 'Bearer secret', 'content-type': 'application/json', 'x-token-monitor-upload': '1', 'x-token-monitor-response': 'minimal' };
    const post = (route, payload) => fetch(url + route, { method: 'POST', headers, body: JSON.stringify(payload) });
    const full = await (await post('/api/ingest', activeDevice())).json();
    assert.ok(full.upload.revision);
    hub.registerLiveActivity(registration('delta-activity'));
    await waitFor(() => pushes.some(state => state.agents.running === 1));
    const delta = await post('/api/ingest/delta', { deviceId: 'device', baseRevision: full.upload.revision,
      patch: [{ op: 'replace', path: '/periods/today/sessions/codex:one/turnEnded', value: true }] });
    assert.equal(delta.status, 200);
    assert.notEqual((await delta.json()).upload.revision, full.upload.revision);
    await waitFor(() => pushes.some(state => state.agents.running === 0));
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});

test('restarted Hub pushes current persisted activity status without a new ingest or registration', async () => {
  const dataFile = tempDataFile();
  const initial = createHub({dataFile, port:0, apns:{enabled:false}});
  const pushes = [];
  const restarted = () => createHub({dataFile, port:0, apns:{enabled:true,
    async send(token, state) { pushes.push({token, state}); return {sent:true}; }}});
  let hub;
  try {
    initial.ingest(activeDevice());
    initial.registerLiveActivity(registration('saved'));
    await initial.stop();
    hub = restarted();
    await hub.start();
    await waitFor(() => pushes.length > 0);
    assert.equal(pushes[0].token, 'a'.repeat(64));
    assert.equal(pushes[0].state.agents.running, 1);
  } finally {
    await hub?.stop();
    fs.rmSync(dataFile, {force:true});
  }
});

test('Node starts once per active interval, survives restart and re-arms after ending', async () => {
  const dataFile = tempDataFile();
  const pushes = [];
  const startID = 'start-55555555-1111-4444-8888-111111111111';
  const start = { ...registration(startID) };
  const update = { ...registration('current', 'b'.repeat(64)), startID };
  const make = () => createHub({ dataFile, host: '127.0.0.1', port: 0, secret: 'secret', apns: {
    enabled: true,
    async send(token, state, id) { pushes.push({ token, state, id }); return { sent: true }; }
  } });
  let hub = make();
  const ingest = turnEnded => hub.ingest({ deviceId: 'desk', periods: { today: {
    totalTokens: 10, sessions: {
      'codex:one': { client: 'codex', sessionId: 'one', totalTokens: 10, lastUsedAt: new Date().toISOString(), turnEnded }
    }
  } } });
  try {
    await hub.start();
    const url = `http://127.0.0.1:${hub.server.address().port}/api/live-activities/register-start`;
    const options = { method: 'POST', body: JSON.stringify(start) };
    assert.equal((await fetch(url, options)).status, 401);
    const registered = await fetch(url, { ...options, headers: { authorization: 'Bearer secret' } });
    assert.equal(registered.status, 200);
    assert.equal((await registered.json()).pushEnabled, true);
    ingest(false);
    await waitFor(() => pushes.length === 1);
    assert.equal(pushes[0].id, startID);
    assert.equal(pushes[0].state.agents.running, 1);
    await hub.stop();
    hub = make();
    await hub.start();
    hub.registerLiveActivity({ ...start, token: 'c'.repeat(64) }, true);
    hub.registerLiveActivity(update);
    await waitFor(() => pushes.some(push => push.token === update.token));
    assert.equal(pushes.filter(push => push.id).length, 1);
    ingest(true);
    await waitFor(() => pushes.some(push => push.token === update.token && push.state.agents.running === 0));
    const saved = JSON.parse(fs.readFileSync(dataFile)).liveActivities;
    assert.equal(saved[startID].started, false);
    assert.equal(saved.current, undefined);
    ingest(false);
    await waitFor(() => pushes.filter(push => push.id).length === 2);
    assert.equal(pushes.at(-1).token, 'c'.repeat(64));
    assert.equal(hub.unregisterLiveActivity(startID), true);
  } finally {
    await hub.stop();
    fs.rmSync(dataFile, { force: true });
  }
});
