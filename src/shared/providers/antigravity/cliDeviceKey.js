// @ts-check
'use strict';

const { hashKey } = require('../../hashKey');

/** @param {string} [deviceId] */
function cliDeviceKey(deviceId) {
  return deviceId ? hashKey('antigravity', 'agy-cli', deviceId) : '';
}

module.exports = { cliDeviceKey };
