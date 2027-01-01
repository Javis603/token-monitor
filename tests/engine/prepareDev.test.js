'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { prepareDev } = require('../../scripts/prepare-dev');

for (const platform of ['darwin', 'linux']) {
  test(`development startup only prepares the engine on ${platform}`, async () => {
    const ensureEngine = test.mock.fn(async () => {});
    const ensureWindowsDock = test.mock.fn();

    await prepareDev({ ensureEngine, ensureWindowsDock, platform });

    assert.equal(ensureEngine.mock.callCount(), 1);
    assert.equal(ensureWindowsDock.mock.callCount(), 0);
  });
}

test('development startup waits for the engine before preparing the Windows Dock helper', async () => {
  const calls = [];
  await prepareDev({
    platform: 'win32',
    ensureEngine: async () => {
      await Promise.resolve();
      calls.push('engine');
    },
    ensureWindowsDock: () => calls.push('dock')
  });
  assert.deepEqual(calls, ['engine', 'dock']);
});
