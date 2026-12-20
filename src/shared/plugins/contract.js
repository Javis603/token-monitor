'use strict';

// The plugin contract is deliberately a description of existing App-hosted
// operations and Hub compatibility values. It is not a registration protocol
// or a client for the Hub HTTP API.
const PLUGIN_API_MAJOR = 1;
const DATA_QUERY_VERSION = 1;
const DATA_QUERY_SCHEMA_VERSION = 1;
const DATA_RESOURCES = Object.freeze([
  'usage', 'models', 'tools', 'devices', 'sessions', 'projects', 'history',
  'limits', 'subscriptions', 'status', 'liveRate'
]);
const DATA_FAILURE_CODES = Object.freeze([
  'invalidFilter', 'invalidPeriod', 'unsupportedResource', 'unsupportedVersion',
  'invalidQuery', 'invalidSort', 'invalidPage', 'scopeUnavailable', 'denied',
  'snapshotExpired', 'invalidCursor', 'budgetExceeded', 'payloadTooLarge',
  'notCollected', 'temporarilyUnavailable', 'rateLimited'
]);
const PLUGIN_CONTEXT_METHODS = Object.freeze([
  'data.query', 'data.subscribe', 'settings.get', 'settings.update',
  'app.context', 'app.settings', 'app.updateSettings', 'notify'
]);
const HUB_SSE_VERSIONS = Object.freeze([2, 3, 4]);
const HUB_ROUTES = Object.freeze({
  health: '/api/health', stats: '/api/stats', statsStream: '/api/stats/stream',
  subscriptionsRead: '/api/subscriptions', subscriptionsWrite: '/api/v2/subscriptions',
  subscriptionsLegacyWrite: '/api/subscriptions'
});

module.exports = Object.freeze({
  PLUGIN_API_MAJOR,
  DATA_QUERY_VERSION,
  DATA_QUERY_SCHEMA_VERSION,
  DATA_RESOURCES,
  DATA_FAILURE_CODES,
  PLUGIN_CONTEXT_METHODS,
  HUB_PROTOCOL_VERSION: 1,
  HUB_BUILD_SCHEMA_VERSION: 1,
  HUB_SSE_VERSIONS,
  HUB_ROUTES,
  HUB_AUTH_HEADERS: Object.freeze(['authorization', 'x-token-monitor-secret']),
  HUB_LEGACY_SUBSCRIPTION_WRITE_STATUS: 426
});
