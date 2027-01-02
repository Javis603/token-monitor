'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const {
  appSignOptions,
  widgetNativeSigningOptions,
  extensionSignArgs,
  localCodesignWrapperScript,
  localElectronHelperEntitlements,
  localElectronHelperPaths,
  localElectronHelperSignArgs,
  localMainAppSignArgs
} = require('../../scripts/sign-macos-with-widget');

test('keeps release timestamp and hardened runtime signing defaults', () => {
  const options = { identity: 'Developer ID Application: Example', hardenedRuntime: true };

  assert.strictEqual(appSignOptions(options, false), options);
  assert.deepEqual(extensionSignArgs({
    identity: options.identity,
    entitlementsPath: '/tmp/widget.entitlements',
    keychain: '/tmp/test.keychain',
    localDevelopmentSigning: false
  }), [
    '--force', '--sign', options.identity,
    '--entitlements', '/tmp/widget.entitlements',
    '--options', 'runtime', '--timestamp',
    '--keychain', '/tmp/test.keychain'
  ]);
});

test('disables timestamp and hardened runtime only for local development signing', () => {
  const options = {
    identity: 'Apple Development: Example',
    hardenedRuntime: true,
    optionsForFile: () => ({ entitlements: '/tmp/inherit.entitlements' })
  };

  const localOptions = appSignOptions(options, true);
  assert.equal(localOptions.identity, options.identity);
  assert.equal(localOptions.hardenedRuntime, false);
  assert.equal(localOptions.timestamp, 'none');
  assert.equal(typeof localOptions.ignore, 'function');
  assert.equal(localOptions.ignore(path.join(
    path.sep,
    'tmp',
    'Electron Framework.framework',
    'Versions',
    'Current',
    'Resources',
    'locale.pak'
  )), true);
  assert.equal(localOptions.ignore(path.join(
    path.sep,
    'tmp',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Resources',
    'locale.pak'
  )), false);
  assert.deepEqual(localOptions.optionsForFile('/tmp/example'), {
    entitlements: '/tmp/inherit.entitlements',
    hardenedRuntime: false,
    timestamp: 'none'
  });
  assert.deepEqual(extensionSignArgs({
    identity: options.identity,
    entitlementsPath: '/tmp/widget.entitlements',
    localDevelopmentSigning: true
  }), [
    '--force', '--sign', options.identity,
    '--entitlements', '/tmp/widget.entitlements'
  ]);
  assert.equal(options.hardenedRuntime, true);
  assert.equal(options.timestamp, undefined);
});

test('provides synchronous reload-library entitlements in both signing modes', () => {
  const app = path.join(path.sep, 'tmp', 'Token Monitor.app');
  const contents = path.join(app, 'Contents');
  const library = path.join(contents, 'Frameworks', 'libTokenMonitorWidgetReload.dylib');
  const helper = path.join(contents, 'Resources', 'TokenMonitorWidgetReloader');
  const original = { entitlements: '/tmp/inherit.entitlements', hardenedRuntime: true };
  const options = { app, optionsForFile: () => original };

  const release = widgetNativeSigningOptions(appSignOptions(options, false));
  assert.deepEqual(release.optionsForFile(library), { ...original, entitlements: [] });
  assert.equal(release.optionsForFile(app), original);
  assert.match(release.optionsForFile(helper).entitlements, /TokenMonitorWidgetReloader\.entitlements$/);

  const local = widgetNativeSigningOptions(appSignOptions(options, true));
  assert.deepEqual(local.optionsForFile(library), {
    entitlements: [], hardenedRuntime: false, timestamp: 'none'
  });
  assert.deepEqual(local.optionsForFile(app), {
    ...original, hardenedRuntime: false, timestamp: 'none'
  });
});

test('local ad-hoc signing explicitly signs every Electron helper with preview entitlements', () => {
  const app = path.join(path.sep, 'tmp', 'Token Monitor.app');
  const helpers = localElectronHelperPaths(app);

  assert.deepEqual(helpers.map((helper) => path.basename(helper)), [
    'Token Monitor Helper.app',
    'Token Monitor Helper (GPU).app',
    'Token Monitor Helper (Plugin).app',
    'Token Monitor Helper (Renderer).app'
  ]);
  assert.deepEqual(localElectronHelperSignArgs({
    identity: '-',
    entitlements: '/tmp/local-helper.entitlements',
    helper: helpers[0]
  }), [
    '--force', '--sign', '-',
    '--entitlements', '/tmp/local-helper.entitlements',
    helpers[0]
  ]);
  const entitlements = localElectronHelperEntitlements();
  assert.match(entitlements, /com\.apple\.security\.cs\.allow-jit/);
  assert.match(entitlements, /com\.apple\.security\.cs\.allow-unsigned-executable-memory/);
  assert.match(entitlements, /com\.apple\.security\.cs\.disable-library-validation/);
});

test('local codesign wrapper disables timestamp and hardened runtime without changing release signing', () => {
  const wrapper = localCodesignWrapperScript();

  assert.match(wrapper, /--timestamp\|--timestamp=\*/);
  assert.match(wrapper, /filtered\+=\("--timestamp=none"\)/);
  assert.match(wrapper, /--options\) skip_runtime=true/);
  assert.match(wrapper, /--options=runtime\) continue/);
  assert.match(wrapper, /exec \/usr\/bin\/codesign/);
});

test('local main app re-sign keeps its entitlement without release-only flags', () => {
  assert.deepEqual(localMainAppSignArgs({
    identity: 'Apple Development: Example',
    entitlements: '/tmp/main.entitlements',
    keychain: '/tmp/test.keychain',
    app: '/tmp/Token Monitor Widget Dev.app'
  }), [
    '--force', '--sign', 'Apple Development: Example',
    '--entitlements', '/tmp/main.entitlements',
    '--keychain', '/tmp/test.keychain',
    '/tmp/Token Monitor Widget Dev.app'
  ]);
});
