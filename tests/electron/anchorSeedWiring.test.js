// @ts-check
'use strict';

// The cold-start seed has to reach the same places a collected record does. Two
// of them are easy to lose: the tray, which reads what sendPush sets and is the
// only visible surface in tray mode, and a renderer that has not finished
// loading, which silently drops anything sent to it. main.js cannot be required
// outside Electron, hence the source-level contract.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
/** @template T @param {T} value */
function identity(value) { return value; }

const main = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');

const localWindows = main.slice(main.indexOf('const LOCAL_USAGE_WINDOWS = '), main.indexOf(';\n', main.indexOf('const LOCAL_USAGE_WINDOWS = ')) + 2);

/** @param {string} signature */
function functionSource(signature) {
  const start = main.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found`);
  const end = main.indexOf('\nfunction ', start + signature.length);
  return main.slice(start, end === -1 ? main.length : end);
}

test('the anchor seed publishes through sendPush, not straight to the renderer', () => {
  const prime = functionSource('function primeLocalStatsFromAnchor(');
  assert.match(prime, /sendPush\(/);
  // Going direct would leave latestStats, the tray and the local status
  // injection on the empty state, which in tray mode is the whole UI.
  assert.doesNotMatch(prime, /sendMainWindowEvent\(/);
  // A republished snapshot must not spend the export interval the first live
  // scan of this run needs.
  assert.match(prime, /skipExport: true/);
  assert.match(prime, /deferToRenderer: true/);
});

// The read-only rule itself is covered in tests/shared/usageTransform.test.js;
// this pins that main hands the transform the real agent check and store.
test('anchor projection loads the local archive through the usage transform', () => {
  const start = main.indexOf('const usageTransform = createUsageTransform({');
  assert.ok(start >= 0, 'createUsageTransform call not found');
  const call = main.slice(start, main.indexOf('});', start));
  assert.match(call, /store: sessionUsageArchiveStore/);
  const prime = functionSource('function primeLocalStatsFromAnchor(');
  assert.match(prime, /usageTransform\.ensureLoaded\(\)/);
});

test('only the seed waits for the renderer, so the deferral cannot queue up', () => {
  // visibleStatsDelta.test.js exercises delivery, including an overtaken seed.
  assert.equal((main.match(/deferToRenderer: true/g) || []).length, 1, 'exactly one caller may defer');
});

test('the seed only runs on a cold start and never replaces the last collected device', () => {
  // Without this guard a settings change would replace lastCollectedDevice with
  // an anchor record carrying no limits, and the next runtime reads its initial limits from it.
  const prime = functionSource('function primeLocalStatsFromAnchor(');
  assert.match(prime, /if \(lastCollectedDevice\) return;/);
  assert.doesNotMatch(prime, /lastCollectedDevice =/);
});

test('first-scan previews are shown, over the seed when there is one, and never exported', () => {
  const publish = functionSource('function publishColdPreview(');
  // A collected record means the first scan has already finished.
  assert.match(publish, /if \(lastCollectedDevice\) return;/);
  assert.match(publish, /seedWithColdPreview\(anchorSeedDevice \|\| preview, preview\)/);
  assert.match(publish, /sendPush\(/);
  assert.match(publish, /skipExport: true/);

  const localCollector = functionSource('function startLocalCollector()');
  assert.match(localCollector, /onColdPreview: \(preview, meta\) => publishColdPreview\(/);
  // The first complete record retires the seed, so a later cold runtime (a
  // settings restart) cannot lay its previews over a stale snapshot.
  assert.match(localCollector, /onRecord: \(summary, meta\) => \{\n\s+anchorSeedDevice = null;/);
  assert.match(functionSource('function stopLocalCollector('), /anchorSeedDevice = null;/);
  assert.match(functionSource('function primeLocalStatsFromAnchor('), /anchorSeedDevice = visible;/);
});

test('a client removed during the first scan is archived from the seed, never a preview', () => {
  const update = functionSource('function updateArchivedClientUsage(');
  // A preview's unscanned windows would be archived as zero for that client.
  assert.match(update, /mode === 'local' && !lastCollectedDevice\s*\? anchorSeedDevice\s*:\s*localDeviceRecord\(\{ forClientArchive: settings\.sessionUsageArchiveEnabled !== false \}\)/);
  assert.match(update, /captureArchivedClientUsage\(archive, source, removedClients\)/);
});

test('untracking with only a Hub snapshot retries after the first complete scan', () => {
  const vm = require('node:vm');
  const deviceId = 'here';
  const context = {
    settings: { deviceId, clients: 'codex,claude', hubMode: 'client', sessionUsageArchiveEnabled: false },
    mode: 'sync',
    lastCollectedDevice: /** @type {{deviceId: string} | null} */ (null),
    localDeviceRecord: () => ({ deviceId, periods: { allTime: { sessions: {} } } })
  };
  /** @type {(clients: string, enabled: boolean) => void} */
  const validate = vm.runInNewContext(
    functionSource('function trackedClientSet(')
      + functionSource('function removedTrackedClients(')
      + functionSource('function assertClientArchiveCaptureReady(') + '\nassertClientArchiveCaptureReady',
    context
  );
  assert.throws(() => validate('codex', true), /tracking-scan-pending/);
  context.settings.sessionUsageArchiveEnabled = true;
  assert.doesNotThrow(() => validate('codex', false));
  assert.doesNotThrow(() => validate('codex,claude,gemini', true));
  context.lastCollectedDevice = { deviceId };
  assert.doesNotThrow(() => validate('codex', true));

  const apply = functionSource('function applySettingsPatch(');
  assert.ok(apply.indexOf('assertClientArchiveCaptureReady(normalizedPatch.clients, sessionUsageArchiveEnabled)') >= 0);
  assert.ok(apply.indexOf('const nextSettingsState = settings;') > apply.indexOf('assertClientArchiveCaptureReady(normalizedPatch.clients, sessionUsageArchiveEnabled)'));
});

test('a cold snapshot names the windows that neither the scan nor a seed has filled', () => {
  const vm = require('node:vm');
  const context = {
    isPeriodExpired: require('../../src/shared/usage').isPeriodExpired,
    aggregateDevices: () => ({ periods: {} }),
    withHistoryPreview: identity,
    attachLocalNativeRanges: identity
  };
  /** @type {(device: object) => {nativeRangesPending: boolean, pendingPeriods: string[]}} */
  const coldLocalStats = vm.runInNewContext(`${localWindows}\n${functionSource('function coldLocalStats(')}\ncoldLocalStats`, context);
  const todayOnly = coldLocalStats({ today: { totalTokens: 0 } });
  assert.equal(todayOnly.nativeRangesPending, true);
  assert.deepEqual([...todayOnly.pendingPeriods], ['month', 'allTime'], 'a landed zero is a reading, the rest are not');
  const seeded = coldLocalStats({ today: {}, month: {}, allTime: {} });
  assert.deepEqual([...seeded.pendingPeriods], []);
  // Aggregation drops a seed window that has since ended, so it is not a reading.
  const now = Date.now();
  const stale = coldLocalStats({ today: {}, month: {}, allTime: {},
    periodWindows: { today: { endsAt: new Date(now - 1000).toISOString() }, month: { endsAt: new Date(now + 86_400_000).toISOString() } } });
  assert.deepEqual([...stale.pendingPeriods], ['today']);
});

test('a local read before anything is collected or seeded reports every window as pending', async () => {
  const vm = require('node:vm');
  const start = main.indexOf('async function fetchStats(');
  const context = {
    mode: 'local', localStats: null, localDevice: /** @type {{today: object} | null} */ (null), settings: {}, hubModeGeneration: 0, sourceLifecycle: { pending: null },
    currentHubStatsIdentity: () => '', ownsUsageRuntime: () => false,
    aggregateDevices: () => ({ periods: { today: { totalTokens: 0 } } }),
    withHistoryPreview: identity
  };
  /** @type {() => Promise<{nativeRangesPending?: boolean, pendingPeriods?: string[]}>} */
  const fetchStats = vm.runInNewContext(`${localWindows}\n${main.slice(start, main.indexOf('\n}\n', start) + 2)}\nfetchStats`, context);
  const stats = await fetchStats();
  assert.equal(stats.nativeRangesPending, true);
  assert.ok(stats.pendingPeriods);
  assert.deepEqual([...stats.pendingPeriods], ['today', 'month', 'allTime']);
  context.localDevice = { today: {} };
  assert.equal((await fetchStats()).pendingPeriods, undefined, 'a device that exists is no longer the empty fallback');
});
