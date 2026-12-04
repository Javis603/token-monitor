'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { parseEnv } = require('node:util');
const { cloudflare } = require('../../worker/package.json');

test('Deploy to Cloudflare provides the public stats flag as a plain variable defaulting to off', () => {
  const example = parseEnv(readFileSync(path.resolve(__dirname, '../../worker/.dev.vars.example'), 'utf8'));
  const config = readFileSync(path.resolve(__dirname, '../../worker/wrangler.toml'), 'utf8');
  const vars = config.split(/^\[/m).find((section) => section.startsWith('vars]'));

  assert.equal(example.TOKEN_MONITOR_SECRET, '');
  assert.ok(Object.hasOwn(cloudflare.bindings, 'TOKEN_MONITOR_SECRET'));
  assert.match(vars, /^PUBLIC_STATS_ENABLED\s*=\s*"0"\s*$/m);
  assert.equal(Object.hasOwn(example, 'PUBLIC_STATS_ENABLED'), false);
  assert.ok(Object.hasOwn(cloudflare.bindings, 'PUBLIC_STATS_ENABLED'));
});
