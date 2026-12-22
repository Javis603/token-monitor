'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDefaultSettings, resettableSettingsDefaults } = require('../../src/electron/settings/defaults.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');

test('fresh desktop settings use the supplied platform, device and environment', () => {
  for (const [platform, opacity] of [['darwin', 35], ['win32', 35], ['linux', 68]]) {
    const settings = desktopSettings({}, platform);
    assert.equal(settings.glassOpacity, opacity);
    assert.equal(settings.deviceId, 'fixture');
    assert.equal(settings.hubMode, 'local');
    assert.equal(settings.hubHostPort, 17321);
    assert.equal(settings.hubHostSecret, '');
    assert.equal(settings.secret, '');
  }

  const settings = createDefaultSettings({
    env: {
      TOKEN_MONITOR_HUB_URL: 'https://hub.example.invalid',
      TOKEN_MONITOR_PORT: '99999',
      TOKEN_MONITOR_SECRET: 'fixture-secret',
      TOKEN_MONITOR_DEVICE_ID: 'configured',
      TOKEN_MONITOR_ALWAYS_ON_TOP: '0',
      TOKEN_MONITOR_CODEX_LOCAL_USAGE: '1',
      TOKEN_MONITOR_CURRENCY: 'HKD'
    },
    platform: 'darwin',
    getDefaultDeviceId: () => assert.fail('configured device IDs skip the hostname lookup')
  });
  assert.equal(settings.deviceId, 'configured');
  assert.equal(settings.hubMode, 'client');
  assert.equal(settings.hubUrl, 'https://hub.example.invalid');
  assert.equal(settings.hubHostPort, 65535);
  assert.equal(settings.hubHostSecret, 'fixture-secret');
  assert.equal(settings.secret, 'fixture-secret');
  assert.equal(settings.windowBehavior, 'normal');
  assert.equal(settings.codexDotsEnabled, true);
  assert.equal(settings.currency, 'HKD');
});

test('the default tray content is icon-only where the tray cannot show text', () => {
  for (const [platform, content] of [['darwin', 'tokens'], ['win32', 'icon'], ['linux', 'icon']]) {
    const defaults = desktopSettings({}, platform);
    assert.equal(defaults.trayContent, content);
    assert.equal(resettableSettingsDefaults(defaults).trayContent, content);
  }
});

test('empty client and provider selections stay empty without changing the display order', () => {
  const defaults = desktopSettings();
  const empty = desktopSettings({ TOKEN_MONITOR_CLIENTS: '', TOKEN_MONITOR_LIMIT_PROVIDERS: '' });
  assert.ok(defaults.clients);
  assert.ok(defaults.limitProviders);
  assert.equal(empty.clients, '');
  assert.equal(empty.limitProviders, '');
  assert.equal(empty.limitProviderOrder, defaults.limitProviders);
});

test('fresh desktop settings normalize collection and upload intervals independently', () => {
  const settings = desktopSettings({ TOKEN_MONITOR_HISTORY_INTERVAL_MS: '300000', TOKEN_MONITOR_SYNC_UPLOAD_INTERVAL_MS: '300000' });
  assert.equal(settings.historyIntervalMs, 300000);
  assert.equal(settings.syncUploadIntervalMs, 0);
  assert.equal(desktopSettings({ TOKEN_MONITOR_HISTORY_INTERVAL_MS: 'invalid' }).historyIntervalMs, 900000);
});

test('fresh installs and resets get independent mutable layouts and preferences', () => {
  const first = desktopSettings();
  const second = desktopSettings();
  first.trayCustomLayout.items.length = 0;
  first.notchBuiltinPages.length = 0;
  first.homeModuleCounts.tool = 99;
  assert.ok(first.floatingBubbleCustomLayout.items.length);
  assert.ok(first.notchCustomLayout.items.length);
  assert.ok(second.trayCustomLayout.items.length);
  assert.ok(second.notchBuiltinPages.length);
  assert.notEqual(second.homeModuleCounts.tool, 99);
  assert.deepEqual(desktopSettings(), second);
});
