// @ts-check
'use strict';

const { hashKey } = require('../../hashKey');
const { cliDeviceKeyParts } = require('./corePolicy');

/** @param {string} [deviceId] */
function cliDeviceKey(deviceId) {
  return deviceId ? hashKey(...cliDeviceKeyParts(deviceId)) : '';
}

module.exports = { cliDeviceKey };
