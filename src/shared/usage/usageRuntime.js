'use strict';

function createUsageRuntime(options = {}, deps = {}) {
  const start = typeof deps.startCollector === 'function'
    ? deps.startCollector
    : require('../collector').startCollector;
  return start(options);
}

module.exports = {
  createUsageRuntime
};
