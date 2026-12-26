// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { collectionSchedule, normalizeCollectionPreferences } = require('../../src/electron/settings/collection.mts');

test('Smart uses ten minutes without replacing the saved Live backstop', () => {
  for (const interval of [300000, 900000, 1800000]) {
    const fixed = normalizeCollectionPreferences({ collectionMode: 'interval', collectionIntervalMs: String(interval) });
    assert.deepEqual(collectionSchedule(fixed), {
      intervalMs: interval, watchEnabled: false, watchTriggersCollection: false, intervalRequiresActivity: false
    });
    for (const patch of [
      { collectionMode: 'smart' },
      { collectionMode: 'smart', collectionIntervalMs: 600000 } // earlier renderer
    ]) {
      const smart = normalizeCollectionPreferences(patch, fixed);
      assert.equal(smart.collectionIntervalMs, interval);
      assert.deepEqual(collectionSchedule(smart), {
        intervalMs: 600000, watchEnabled: true, watchTriggersCollection: false, intervalRequiresActivity: true
      });
      const reloaded = normalizeCollectionPreferences(JSON.parse(JSON.stringify(smart)));
      const live = normalizeCollectionPreferences({ collectionMode: 'live' }, reloaded);
      assert.deepEqual(collectionSchedule(live), {
        intervalMs: interval, watchEnabled: true, watchTriggersCollection: true, intervalRequiresActivity: false
      });
    }
  }
});

test('malformed values use install defaults on load and retain current preferences on edit', () => {
  const fallback = { collectionMode: 'live', collectionIntervalMs: 300000 };
  const current = normalizeCollectionPreferences({ collectionMode: ' interval ', collectionIntervalMs: 1800000 });
  assert.deepEqual(current, { collectionMode: 'interval', collectionIntervalMs: 1800000 });
  for (const patch of [{}, { collectionMode: null }, { collectionMode: 'fixed', collectionIntervalMs: 600000 },
    { collectionMode: '', collectionIntervalMs: 'never' }, { collectionIntervalMs: null }]) {
    assert.deepEqual(normalizeCollectionPreferences(patch), fallback);
    assert.deepEqual(normalizeCollectionPreferences(patch, current), current);
  }
  assert.deepEqual(normalizeCollectionPreferences({ collectionIntervalMs: 900000 }, current),
    { collectionMode: 'interval', collectionIntervalMs: 900000 });
});

test('Live while visible keeps the Smart backstop and saved fixed interval', () => {
  const saved = normalizeCollectionPreferences({ collectionMode: 'visible', collectionIntervalMs: 900000 });
  assert.equal(saved.collectionMode, 'visible');
  assert.equal(saved.collectionIntervalMs, 900000);
  assert.deepEqual(collectionSchedule(saved), {
    intervalMs: 600000, watchEnabled: true, watchTriggersCollection: false,
    intervalRequiresActivity: true, visibilityAdaptive: true
  });
});
