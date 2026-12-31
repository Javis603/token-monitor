'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { signEngine, widgetNativeSigningOptions } = require('../../scripts/sign-macos-with-widget');

test('macOS signs and verifies the exact nested engine and preserves that signature during app signing', async () => {
  const app = path.resolve('Token Monitor.app');
  const file = path.join(app, 'Contents', 'Resources', 'engine', 'tm-engine');
  const options = { app, identity: 'Developer ID Application: Example', keychain: 'signing.keychain', ignore: [/existing/] };
  const calls = [];
  await signEngine(options, false, (...args) => calls.push(args));
  assert.deepEqual(calls, [
    ['codesign', ['--force', '--sign', options.identity, '--options', 'runtime', '--timestamp', '--keychain', options.keychain, file]],
    ['codesign', ['--verify', '--strict', '--verbose=2', file]]
  ]);
  const { ignore } = widgetNativeSigningOptions(options);
  assert.equal(ignore[0], options.ignore[0]);
  assert.ok(ignore[1](file));
  assert.equal(ignore[1](file + '.other'), false);
  assert.equal(ignore[1](app), false);
  await signEngine({ app, identity: '-' }, true, (...args) => calls.push(args));
  assert.deepEqual(calls[2], ['codesign', ['--force', '--sign', '-', file]]);
  assert.deepEqual(calls[3], calls[1]);
});
