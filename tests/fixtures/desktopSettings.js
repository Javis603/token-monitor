// @ts-check
'use strict';

const { createDefaultSettings } = require('../../src/electron/settings/defaults.mts');

// Use real fresh-install settings without inheriting the tester's credentials or device ID.
function desktopSettings(env = {}, platform = process.platform) {
  return createDefaultSettings({ env, platform, getDefaultDeviceId: () => 'fixture' });
}

module.exports = { desktopSettings };
