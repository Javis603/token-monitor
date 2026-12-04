'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { parseEnv } = require('node:util');
const { cloudflare } = require('../../worker/package.json');

test('Deploy to Cloudflare keeps the public stats field and defaults it to off', () => {
  const example = parseEnv(readFileSync(path.resolve(__dirname, '../../worker/.dev.vars.example'), 'utf8'));

  assert.equal(example.TOKEN_MONITOR_SECRET, '');
  assert.ok(Object.hasOwn(cloudflare.bindings, 'TOKEN_MONITOR_SECRET'));
  assert.equal(example.PUBLIC_STATS_ENABLED, '0');
  assert.ok(Object.hasOwn(cloudflare.bindings, 'PUBLIC_STATS_ENABLED'));
});
