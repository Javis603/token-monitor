'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { signApp } = require('@electron/osx-sign');
const { appSignOptions, signEngine, widgetNativeSigningOptions } = require('../../scripts/sign-macos-with-widget');

test('macOS signs and verifies the exact nested engine before app signing', async () => {
  const app = path.resolve('Token Monitor.app');
  const file = path.join(app, 'Contents', 'Resources', 'engine', 'tm-engine');
  const options = { app, identity: 'Developer ID Application: Example', keychain: 'signing.keychain' };
  const calls = [];
  await signEngine(options, false, (...args) => calls.push(args));
  assert.deepEqual(calls, [
    ['codesign', ['--force', '--sign', options.identity, '--options', 'runtime', '--timestamp', '--keychain', options.keychain, file]],
    ['codesign', ['--verify', '--strict', '--verbose=2', file]]
  ]);
  await signEngine({ app, identity: '-' }, true, (...args) => calls.push(args));
  assert.deepEqual(calls[2], ['codesign', ['--force', '--sign', '-', file]]);
  assert.deepEqual(calls[3], calls[1]);
});

for (const local of [false, true]) {
  test(`osx-sign preserves engine and PlugIns exclusions during ${local ? 'local' : 'production'} signing`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-sign-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const app = path.join(root, 'Token Monitor.app');
    const contents = path.join(app, 'Contents');
    fs.mkdirSync(contents, { recursive: true });
    const engine = path.join(contents, 'Resources', 'engine', 'tm-engine');
    const plugins = path.join(contents, 'PlugIns');
    const profile = path.join(plugins, 'Widget.appex', 'Contents', 'embedded.provisionprofile');
    const versions = path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Versions');
    const alias = path.join(versions, 'Current', 'Electron Framework');
    const canonical = path.join(versions, 'A', 'Electron Framework');
    const sibling = engine + '.other';
    const options = widgetNativeSigningOptions(appSignOptions({
      app, identity: '-', identityValidation: false, platform: 'darwin',
      preAutoEntitlements: false, preEmbedProvisioningProfile: false,
      ignore: file => file.startsWith(plugins + path.sep),
      binaries: [engine, profile, alias, canonical, sibling]
    }, local));

    // Run the locked dependency's real option validation and file selection.
    // Only replace its subprocess boundary, so this runs on every CI platform.
    const signed = [];
    t.mock.method(require('@electron/osx-sign/dist/cjs/util'), 'execFileAsync', async (command, args) => {
      assert.equal(command, 'codesign');
      if (args[0] === '--sign') signed.push(args.at(-1));
    });
    await signApp(options);
    assert.deepEqual(signed.sort(), [app, canonical, sibling, ...(local ? [] : [alias])].sort());
    assert.equal(typeof options.ignore, 'function');
  });
}

test('native signing retains individual and mixed osx-sign ignore rules', () => {
  const app = path.resolve('Token Monitor.app');
  const engine = path.join(app, 'Contents', 'Resources', 'engine', 'tm-engine');
  for (const ignore of [undefined, null, /existing$/, 'existing$', [/other$/, 'existing$', file => file === 'third']]) {
    const options = widgetNativeSigningOptions({ app, ignore });
    assert.equal(typeof options.ignore, 'function');
    assert.equal(options.ignore(engine), true);
    assert.equal(options.ignore('existing'), ignore != null);
    assert.equal(options.ignore('other'), Array.isArray(ignore));
    assert.equal(options.ignore('third'), Array.isArray(ignore));
    assert.equal(options.ignore(app), false);
  }
});
