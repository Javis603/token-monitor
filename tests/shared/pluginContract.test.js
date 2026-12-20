'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const descriptor = require('../../docs/plugins/contract.json');
const contract = require('../../src/shared/plugins/contract');
const { API_MAJOR } = require('../../src/shared/plugins/manifest');
const businessData = require('../../src/shared/plugins/businessData');
const { createBusinessDataService } = require('../../src/electron/plugins/businessData');

test('the published plugin contract is the implementation contract', () => {
  assert.equal(descriptor.contractVersion, 1);
  assert.equal(descriptor.plugin.apiMajor, contract.PLUGIN_API_MAJOR);
  assert.deepEqual(descriptor.plugin.acceptedApiMajors, [contract.PLUGIN_API_MAJOR]);
  assert.deepEqual(descriptor.plugin.contextMethods, contract.PLUGIN_CONTEXT_METHODS);
  assert.equal(descriptor.plugin.data.version, contract.DATA_QUERY_VERSION);
  assert.equal(descriptor.plugin.data.schemaVersion, contract.DATA_QUERY_SCHEMA_VERSION);
  assert.deepEqual(descriptor.plugin.data.resources, contract.DATA_RESOURCES);
  assert.deepEqual(descriptor.plugin.data.failureAvailability, contract.DATA_FAILURE_CODES);
  assert.equal(API_MAJOR, contract.PLUGIN_API_MAJOR);
  assert.equal(businessData.VERSION, contract.DATA_QUERY_VERSION);
  assert.deepEqual(Object.keys(businessData.RESOURCES), contract.DATA_RESOURCES);
  assert.equal(descriptor.hub.protocolVersion, contract.HUB_PROTOCOL_VERSION);
  assert.equal(descriptor.hub.buildSchemaVersion, contract.HUB_BUILD_SCHEMA_VERSION);
  assert.deepEqual(descriptor.hub.routes, contract.HUB_ROUTES);
});

test('the published contract keeps the negative Hub/plugin boundary explicit', () => {
  assert.equal(descriptor.plugin.permissions.manifestNetworkPermission, false);
  assert.equal(descriptor.plugin.permissions.hubSecretProjection, false);
  assert.equal(descriptor.plugin.permissions.dataQueryStartsCollection, false);
  assert.equal(descriptor.hub.pluginRegistrationEndpoint, null);
  assert.equal(descriptor.hub.pluginDiscoveryEndpoint, null);
  assert.deepEqual(descriptor.hub.authHeaders, contract.HUB_AUTH_HEADERS);
  assert.deepEqual(descriptor.hub.sseVersions, contract.HUB_SSE_VERSIONS);
  assert.equal(descriptor.hub.legacySubscriptionWriteStatus, contract.HUB_LEGACY_SUBSCRIPTION_WRITE_STATUS);
});

test('data queries stay inside the captured snapshot and never expose Hub secrets', async () => {
  let historyLoads = 0;
  const service = createBusinessDataService({ loadHistory: async () => { historyLoads++; return { daily: [] }; } });
  try {
    service.publish({ periods: { today: { totalTokens: 7, hubSecret: 'do-not-project' } } });
    const result = await service.query({ version: 1, resource: 'usage', period: 'today' },
      { pluginId: 'contract-test', active: true, hubSecret: 'do-not-project' });
    assert.equal(result.version, 1);
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.rows[0].totalTokens, 7);
    assert.doesNotMatch(JSON.stringify(result), /do-not-project/);
    assert.equal(historyLoads, 0);
  } finally {
    service.dispose();
  }
});
