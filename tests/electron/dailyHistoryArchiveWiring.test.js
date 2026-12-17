'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const main = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');
const agent = fs.readFileSync(path.join(ROOT, 'src/agent/agent.js'), 'utf8');

function functionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `${signature} not found`);
  const end = source.indexOf('\nfunction ', start + signature.length);
  return source.slice(start, end === -1 ? source.length : end);
}

// Local / sync / host must every one of them take their usage options from
// electronUsageConfig, or a mode quietly stops honouring the settings below.
// Each keeps that exact object in a const and hands it to the shared runtime
// constructor: local shares it with the cold-start anchor check, while
// sync/host also register its structural fingerprint.
function assertEveryCollectorModeUsesUsageConfig() {
  for (const [name, label] of [
    ['startLocalCollector', 'collector'],
    ['startSyncCollector', 'sync-collector'],
    ['startHostCollector', 'host-collector']
  ]) {
    const collector = functionSource(main, `function ${name}()`);
    // Mode options such as the standalone collector's native ranges may follow the label.
    assert.match(collector, new RegExp(`const usageOptions = electronUsageConfig\\('${label}'(?:, \\{[^}]*\\})?\\);`));
    // The runtime carries the options object whole — the constructor takes it
    // and activation registers its fingerprint.
    assert.match(collector, /createDesktopDeviceRuntime\(usageOptions/);
    assert.match(collector, /activateDeviceRuntime\([^,]+, usageOptions\)/);
    // The local mode opts into the daily-session detail (the renderer entry
    // controls read it from the local snapshot); the wiring must not lose it.
    if (name === 'startLocalCollector') {
      // Daily-session detail on, native Week windows still on the locale's
      // week start (synced stays false in local mode).
      assert.match(collector, /electronUsageConfig\('collector', \{ localDailyDetail: true \}\)/);
    }
  }
}

test('local startup and live reconfiguration share one usage config shape', () => {
  // The daily flag feeds configFingerprint, so the reconfiguration path must
  // mirror the startup shape exactly — a drift drops dailySessionPeriods until
  // the next restart. The local shape also keeps the locale week start (the
  // renderer derives the native Week window from it), so synced stays off.
  const startLocal = functionSource(main, 'function startLocalCollector()');
  assert.match(startLocal, /electronUsageConfig\('collector', \{ localDailyDetail: true \}\)/);
  const modeFn = functionSource(main, 'function usageConfigForMode()');
  assert.match(modeFn, /mode === 'local'[\s\S]*?\{ localDailyDetail: true \}/,
    'local reconfiguration keeps the daily detail the startup enabled');
  assert.match(modeFn, /electronUsageConfig\(usageCollectorNameForMode\(\), \{ synced: true \}\)/,
    'hub-connected modes keep the sync semantics');
  // The local collector must not pick up the sync week start through the
  // flag it uses for the daily detail: a Sunday-start locale would lose the
  // native Week window (the renderer derives the week from the locale).
  const usageConfig = functionSource(main, 'function electronUsageConfig(');
  assert.match(usageConfig, /weekStartsOn: synced \? SYNC_WEEK_STARTS_ON : collectorWeekStartsOn\(\)/,
    'the locale week start stays gated on synced alone, never on the daily flag');
  assert.doesNotMatch(usageConfig, /weekStartsOn: [^?]*localDailyDetail/);
});

test('every Electron collector mode follows the retained-session setting for daily history', () => {
  assert.match(main, /function electronUsageConfig/);
  assert.match(main, /usageConfigFromSettings\(settings, \{/);
  assertEveryCollectorModeUsesUsageConfig();
});

test('every Electron collector mode yields daily-history writes to an external agent', () => {
  // The collector-lock takeover replaced the explicit write gate: the widget
  // claims the collector for itself, so an external agent holding the lock
  // keeps the widget from collecting — and writing — at all.
  assert.match(main, /claimCollector\('widget'\)/);
  assertEveryCollectorModeUsesUsageConfig();
});

test('clearing retained session usage also clears retained daily history', () => {
  assert.match(main, /sessionUsageArchiveStore\.clear\(\);\s*clearDailyHistoryArchive\(\);/);
});

test('the headless agent retains daily history without mutating storage in dry-run mode', () => {
  assert.match(agent, /dailyHistoryArchiveEnabled:\s*sessionUsageArchiveEnabled/);
  assert.match(agent, /dailyHistoryArchiveWriteEnabled:\s*!dryRun/);
});

test('a non-dry-run one-shot agent claims archive ownership before collecting', () => {
  const ownership = agent.indexOf('if (!dryRun) registerPidFile(');
  const oneShot = agent.indexOf('if (once) {');
  assert.ok(ownership >= 0);
  assert.ok(oneShot >= 0);
  assert.ok(ownership < oneShot);
});
