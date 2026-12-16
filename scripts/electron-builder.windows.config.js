'use strict';

const { build } = require('../package.json');
const { windowsUpdatePublicKey } = require('../src/electron/windowsUpdateManifest');

const key = process.env.WINDOWS_UPDATE_PUBLIC_KEY;
if (key) windowsUpdatePublicKey(key);

const personal = process.env.TOKEN_MONITOR_PERSONAL_BUILD === '1';

module.exports = {
  ...build,
  ...(personal ? {
    directories: { ...build.directories, output: 'dist/personal' },
    appId: 'com.viniciussilvanos.tokenmonitor.personal',
    productName: 'Token Monitor Personal',
    nsis: { ...build.nsis, artifactName: 'Token-Monitor-Personal-Setup-${version}.${ext}' },
    portable: { ...build.portable, artifactName: 'Token-Monitor-Personal-${version}.${ext}' },
    extraMetadata: { ...build.extraMetadata, personalDistribution: true },
    publish: null
  } : {}),
  ...(key ? { extraMetadata: { ...build.extraMetadata, windowsUpdatePublicKey: key } } : {})
};
