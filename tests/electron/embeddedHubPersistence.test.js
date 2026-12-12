'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createHub } = require('../../src/hub/server');
const { encodeFixedRangeSnapshot } = require('../../src/shared/fixedRangeSync');
const { createLimitsUploadBatcher } = require('../../src/shared/usage/limitsUploadBatcher');

const MAIN_PATH = path.join(__dirname, '..', '..', 'src', 'electron', 'main.js');
const MAIN_SOURCE = fs.readFileSync(MAIN_PATH, 'utf8');

function extractBlock(startMarker, endMarker) {
  const start = MAIN_SOURCE.indexOf(startMarker);
  assert.ok(start >= 0, `Missing marker: ${startMarker}`);
  const end = MAIN_SOURCE.indexOf(endMarker, start);
  assert.ok(end > start, `Missing end marker: ${endMarker}`);
  return MAIN_SOURCE.slice(start, end);
}

test('startEmbeddedHub enables batched disk persistence on the embedded Desktop Hub', async () => {
  const createdOptions = [];
  const sandbox = vm.createContext({
    settings: { hubMode: 'host', hubHostPort: 17321, hubHostSecret: 'test-secret', hubSyncSessionTitles: false },
    embeddedHub: null,
    embeddedHubError: null,
    console: { log() {} },
    normalizeHubPort: (value) => value,
    hubDataFile: () => '/tmp/unused-hub-devices.json',
    getHubInfo: () => ({ listening: Boolean(sandbox.embeddedHub) }),
    sendHubPush() {},
    createHub: (options) => {
      createdOptions.push(options);
      return { start: async () => {}, stop: async () => {} };
    }
  });
  vm.runInContext(extractBlock('async function startEmbeddedHub() {', '\nasync function stopEmbeddedHub()'), sandbox);
  await sandbox.startEmbeddedHub();
  assert.equal(createdOptions.length, 1);
  assert.ok(Number.isFinite(createdOptions[0].persistIntervalMs) && createdOptions[0].persistIntervalMs >= 1000,
    'embedded Desktop Hub must enable batched persistIntervalMs instead of synchronous 0');
});

test('startHostCollector coalesces deferred limits probe bursts and stops cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let capturedSink = null;
  const ingested = [];
  const sandbox = vm.createContext({
    Promise,
    Date,
    console: { log() {} },
    settings: { lastPostedDeviceId: 'dev-a' },
    embeddedHub: {
      hub: {
        ingest: (payload) => {
          ingested.push(payload);
          return { deviceId: payload.deviceId, history: {} };
        },
        deleteDevice() {},
        getProjectPages: () => null,
        acceptProjectPage: () => ({ status: 200, complete: true }),
        acceptFixedRange: () => ({ status: 200, complete: true }),
        restoreHistory() {}
      }
    },
    lastCollectedDevice: null,
    usageTransform: { transform: (s) => s, forget() {} },
    usageRuntimeReconciler: { setActiveKey() {} },
    stopSyncCollector() {},
    seedInitialLimitProviders() {},
    isExternalAgentActive: () => false,
    getSyncContentRuntime: () => ({
      status: () => ({ identity: 'id-1' }),
      prepareUpload: async () => ({ identity: 'id-1', signal: new AbortController().signal, syncSessionTitles: false })
    }),
    syncContentContext: () => ({ mode: 'host', url: 'http://127.0.0.1:17321', secret: 'sec', deviceId: 'dev-a' }),
    sameDestination: () => true,
    projectPageUpload: () => null,
    projectUploadPages: () => [],
    fixedRangeUploadPages: () => [],
    syncPayload: (summary) => summary,
    saveSettings() {},
    electronUsageConfig: (name, opts) => ({ name, ...opts }),
    electronDeviceEnvelope: () => ({}),
    electronLimitsConfig: () => ({}),
    electronLimitsDeps: () => ({}),
    createElectronUsageRuntime: () => ({}),
    publishLocalSessionActivity() {},
    recordDiagnosticEvent() {},
    usageConfigFingerprint: () => 'fp',
    drainPendingRuntimeActions() {},
    createLimitsUploadBatcher,
    createDeviceRuntime: (config) => {
      capturedSink = config.sink;
      return { stop() {} };
    }
  });
  vm.runInContext(extractBlock('function startHostCollector() {', '\nfunction stopHostStats()'), sandbox);
  sandbox.startHostCollector();
  assert.ok(capturedSink);

  // Six rapid limits updates with deferUpload=true must coalesce into one hub.ingest().
  for (let i = 1; i <= 6; i += 1) {
    void capturedSink.enqueue({ deviceId: 'dev-a', updatedAt: '2026-11-25T01:00:00.000Z', today: { totalTokens: 10 }, probe: i }, i, true);
  }
  await Promise.resolve();
  assert.equal(ingested.length, 0);

  t.mock.timers.tick(1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ingested.length, 1);
  assert.equal(ingested[0].probe, 6);

  // Immediate usage tick (deferUpload=false) ingests without waiting for limits quiet window.
  await capturedSink.enqueue({ deviceId: 'dev-a', updatedAt: '2026-11-25T01:01:00.000Z', today: { totalTokens: 25 } }, 7, false);
  assert.equal(ingested.length, 2);
  assert.equal(ingested[1].today.totalTokens, 25);

  // A pending deferred update cancelled by stop() must not ingest later.
  void capturedSink.enqueue({ deviceId: 'dev-a', updatedAt: '2026-11-25T01:01:00.000Z', today: { totalTokens: 25 }, probe: 8 }, 8, true);
  capturedSink.stop();
  t.mock.timers.tick(5000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ingested.length, 2);
});

test('embedded Hub persistence batches bursts and flushes on stop without rewriting unchanged ranges', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-embedded-hub-perf-'));
  const dataFile = path.join(dir, 'hub-devices.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const hub = createHub({ port: 0, host: '127.0.0.1', dataFile, persistIntervalMs: 60_000 });
  const writes = [];
  const origWrite = fs.writeFileSync;
  const spy = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    writes.push(file);
    return origWrite(file, ...args);
  });

  try {
    const baseRecord = (deviceId, tokens) => ({
      deviceId,
      updatedAt: '2026-11-25T01:00:00.000Z',
      periodWindows: { today: { key: '2026-11-25', endsAt: '2026-11-26T00:00:00.000Z' }, timeZone: 'UTC' },
      today: { totalTokens: tokens },
      month: { totalTokens: tokens },
      allTime: { totalTokens: tokens },
      dailySessionPeriods: {
        '2026-11-24': { totalTokens: 5, clients: { claude: 5 }, sessions: { 'claude:d1': { client: 'claude', sessionId: 'd1', totalTokens: 5 } } },
        '2026-11-25': { totalTokens: tokens, clients: { claude: tokens }, sessions: { 'claude:d2': { client: 'claude', sessionId: 'd2', totalTokens: tokens } } }
      }
    });

    for (let i = 1; i <= 10; i += 1) {
      hub.ingest(baseRecord('host-mac', i * 10));
      hub.ingest(baseRecord('client-mac', i * 5));
    }
    const encoded = encodeFixedRangeSnapshot(baseRecord('host-mac', 100), { maxPageBytes: 512 * 1024 });
    for (let page = 0; page < encoded.pages.length; page += 1) {
      hub.acceptFixedRange('host-mac', {
        revision: '00000000-0000-0000-0000-000000000001',
        observedAt: '2026-11-25T01:00:00.000Z',
        page,
        rows: encoded.pages[page],
        ...(page === 0 ? { ranges: encoded.ranges, totalPages: encoded.pages.length } : {})
      });
    }
    assert.equal(writes.length, 0, 'burst uploads must not synchronously write before the batch deadline');

    t.mock.timers.tick(60_000);
    assert.equal(writes.filter((file) => file === `${dataFile}.tmp`).length, 1, 'burst writes hub-devices.json once');

    hub.ingest(baseRecord('host-mac', 110));
    await hub.stop();
    assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).devices['host-mac'].periods.today.totalTokens, 110);
  } finally {
    spy.mock.restore();
  }
});
