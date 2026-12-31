'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { tokscaleCommand } = require('../../src/shared/collector');

test('Codex scan permits large compressed rollouts and respects explicit decode limits', () => {
  const key = 'TOKSCALE_CODEX_MAX_DECODED_BYTES';
  const original = process.env[key];
  try {
    delete process.env[key];
    assert.equal(tokscaleCommand().env[key], String(2 ** 31));
    assert.equal(process.env[key], undefined);
    process.env[key] = '67108864';
    assert.equal(tokscaleCommand().env[key], '67108864');
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});
