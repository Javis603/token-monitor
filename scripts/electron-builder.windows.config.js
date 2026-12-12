'use strict';

const { build } = require('../package.json');
const { windowsUpdatePublicKey } = require('../src/electron/windowsUpdateManifest');

const key = process.env.WINDOWS_UPDATE_PUBLIC_KEY;
if (key) windowsUpdatePublicKey(key);

module.exports = {
  ...build,
  ...(key ? { extraMetadata: { ...build.extraMetadata, windowsUpdatePublicKey: key } } : {})
};
