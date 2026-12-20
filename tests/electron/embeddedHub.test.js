'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHub } = require('../../src/electron/embeddedHub');

function host(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-embedded-hub-'));
  const dataFile = path.join(dir, 'hub-devices.json');
  const hubs = [];
  context.after(async () => {
    await Promise.allSettled(hubs.map(hub => hub.stop()));
    fs.rmSync(dir, { recursive: true });
  });
  function open() {
    const hub = createHub({ port: 0, deployment: 'app', dataFile, syncSessionTitles: true });
    hubs.push(hub);
    return hub;
  }
  return { open, dataFile };
}

test('embedded worker shares live HTTP, title consent, fixed ranges and persisted state with the app', async context => {
  const { open, dataFile } = host(context);
  fs.writeFileSync(dataFile, JSON.stringify({ version: 1, devices: {} }));
  const hub = open();
  const port = await hub.start();
  const events = [];
  const unsubscribe = hub.onStats((stats, reason) => events.push({ stats, reason }));
  const policy = await hub.setSyncTitlePolicy('local', true);
  const window = { start: '2026-11-19', end: '2026-11-25' };
  const period = { totalTokens: 7, sessions: {
    'codex:test': { client: 'codex', sessionId: 'test', totalTokens: 7, title: 'Visible title' }
  } };
  const summary = {
    deviceId: 'local', updatedAt: '2026-11-25T01:00:00.000Z',
    periodWindows: { today: { key: window.end, endsAt: '2026-11-26T00:00:00.000Z' }, timeZone: 'UTC' },
    today: period, month: period, allTime: period,
    nativeRanges: { last7: period }, nativeRangeWindows: { last7: window }
  };
  await hub.ingest({ summary, options: { syncSessionTitles: true, sessionTitleSyncGeneration: policy.generation } });
  assert.ok(events.some(event => event.reason === 'ingest'));
  const revision = (await hub.getStats()).fixedRangeRevisions.local;
  assert.ok(revision);
  assert.equal((await hub.readFixedRange('local', 'last7', window, revision)).sessions['codex:test'].title, 'Visible title');
  const result = await fetch('http://127.0.0.1:' + port + '/api/ingest', {
    method: 'POST', body: JSON.stringify({ deviceId: 'remote', today: { totalTokens: 3 } })
  });
  assert.equal(result.status, 200);
  assert.equal((await hub.getDevices()).length, 2);
  const current = await hub.setSubscriptions([], '');
  await assert.rejects(hub.setSubscriptions([], ''), error =>
    error.code === 'stale_write' && error.current.updatedAt === current.updatedAt);
  unsubscribe();
  await hub.stop();
  assert.ok(fs.existsSync(path.join(path.dirname(dataFile), 'hub-devices.sqlite')));
  const reopened = open();
  await reopened.start();
  assert.equal((await reopened.getStats()).fixedRangeRevisions.local, revision);
  assert.equal((await reopened.readFixedRange('local', 'last7', window, revision)).totalTokens, 7);
  await reopened.setSyncTitlePolicy('local', false);
  assert.equal(await reopened.readFixedRange('local', 'last7', window, revision), null);
  assert.equal((await reopened.getDevices())[0].periods.today.sessions['codex:test'].title, undefined);
});

test('embedded worker reports corrupt legacy data instead of starting a blank host', async context => {
  const { open, dataFile } = host(context);
  fs.writeFileSync(dataFile, '{');
  await assert.rejects(open().start(), /JSON/);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), '{');
});

test('embedded Hub serves Codex Ollama attribution after trimming lifetime sessions', async context => {
  const { createDeviceState } = require('../../src/shared/usage/deviceState');
  const { open } = host(context);
  const hub = open();
  const port = await hub.start();
  const period = {
    totalTokens: 120,
    clients: { codex: 120 },
    clientModels: { codex: { 'ollama-model': 45, 'other-model': 75 } },
    codexOllamaTokens: 45,
    codexOllamaModels: { 'ollama-model': 45 },
    sessions: {
      'codex:local': { client: 'codex', sessionId: 'local', totalTokens: 45, providers: { ollama: 45 } },
      'codex:other': { client: 'codex', sessionId: 'other', totalTokens: 75 }
    }
  };
  const summary = createDeviceState().updateUsage({
    deviceId: 'local', updatedAt: new Date().toISOString(), today: period, month: period, allTime: period
  });
  // Host Mode hands the embedded Hub the compact lifetime record.
  const { sessions: _sessions, ...allTime } = summary.allTime;
  await hub.ingest({ summary: { ...summary, allTime }, options: {} });
  const response = await fetch('http://127.0.0.1:' + port + '/api/stats');
  assert.equal(response.status, 200);
  const stats = await response.json();
  for (const range of ['today', 'month', 'allTime']) {
    assert.equal(stats.periods[range].codexOllamaTokens, 45);
    assert.deepEqual(stats.periods[range].codexOllamaModels, { 'ollama-model': 45 });
    assert.equal(stats.periods[range].clients.codex, 120);
    assert.equal(stats.periods[range].totalTokens, 120);
  }
  assert.deepEqual(stats.periods.allTime.sessions, {});
});
