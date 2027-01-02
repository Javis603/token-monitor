'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..', '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const { LANGUAGE_OPTIONS } = require('../../src/electron/renderer/i18n');

function optionalRequire(id) {
  try {
    return require(id);
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

test('build.electronLanguages covers every app UI locale without redundant extras', () => {
  const configured = packageJson.build.electronLanguages;
  assert.ok(Array.isArray(configured) && configured.length > 0, 'build.electronLanguages must be configured');

  const appLocales = LANGUAGE_OPTIONS
    .map((option) => option.value)
    .filter((value) => value !== 'auto');

  for (const locale of appLocales) {
    assert.ok(configured.includes(locale), `electronLanguages must include UI locale "${locale}"`);
  }
  assert.deepEqual([...configured].sort(), [...appLocales].sort());
});

test('packaging config uses ULFO DMG format, targeted asarUnpack, and no @xhayper/discord-rpc dependency', () => {
  assert.equal(packageJson.build.dmg?.format, 'ULFO');
  assert.equal(packageJson.dependencies['@xhayper/discord-rpc'], undefined);

  const unpack = packageJson.build.asarUnpack;
  assert.ok(!unpack.some(pattern => pattern.includes('tokscale')));
  assert.ok(packageJson.build.extraResources.some(entry => entry.from === 'build/engine/${os}-${arch}' && entry.to === 'engine'));
  assert.ok(unpack.includes('node_modules/@koromix/koffi-*/**/*.node'));
  assert.ok(!unpack.includes('node_modules/koffi/**/*'), 'koffi JS/source directory should not be unpacked wholesale');
});

test('electron-builder config validates and filters packaged node_modules per platform', async (t) => {
  const configMod = optionalRequire('app-builder-lib/out/util/config/config');
  const fileMatcherMod = optionalRequire('app-builder-lib/out/fileMatcher');
  const copyHelperMod = optionalRequire('app-builder-lib/out/util/NodeModuleCopyHelper');
  const builderUtil = optionalRequire('builder-util');
  if (!configMod || !fileMatcherMod || !copyHelperMod || !builderUtil) {
    return t.skip('electron-builder is not installed');
  }

  await configMod.validateConfiguration(packageJson.build, new builderUtil.DebugLogger(false));
  await configMod.validateConfiguration(
    require('../../scripts/electron-builder.config.js'),
    new builderUtil.DebugLogger(false)
  );

  const { getNodeModuleFileMatcher, getMainFileMatchers, excludedExts } = fileMatcherMod;
  const { NodeModuleCopyHelper } = copyHelperMod;
  const nodeModuleExcludedExts = ['.o', '.obj'].concat(excludedExts.split(',').map((ext) => `.${ext}`));

  async function collectModuleFiles(platformKey, moduleName) {
    const modDir = path.join(ROOT, 'node_modules', moduleName);
    if (!fs.existsSync(modDir)) return null;
    const packager = {
      config: packageJson.build,
      appInfo: { type: 'commonjs' },
      debugLogger: { isEnabled: false },
      getWorkspaceRoot: async () => ROOT
    };
    const matcher = getNodeModuleFileMatcher(ROOT, ROOT, (s) => s, packageJson.build[platformKey] || {}, packager);
    const helper = new NodeModuleCopyHelper(matcher, packager);
    const collected = await helper.collectNodeModules({ name: moduleName, dir: modDir }, nodeModuleExcludedExts, path.join('node_modules', moduleName));
    return collected.map((abs) => path.relative(ROOT, abs).split(path.sep).join('/'));
  }

  // Shared source-map, type-definition, doc, and unused bundle exclusions.
  const markdownFiles = await collectModuleFiles('mac', 'markdown-it');
  assert.ok(markdownFiles.includes('node_modules/markdown-it/dist/markdown-it.cjs.js'));
  assert.equal(markdownFiles.some((f) => f.endsWith('.map') || f.endsWith('.d.cts') || f.endsWith('.d.mts') || f.includes('/browser/') || f.endsWith('/dist/markdown-it.mjs')), false);

  const yamlFiles = await collectModuleFiles('mac', 'js-yaml');
  assert.ok(yamlFiles.includes('node_modules/js-yaml/index.js'));
  assert.ok(yamlFiles.includes('node_modules/js-yaml/lib/loader.js'));
  assert.equal(yamlFiles.some((f) => f.startsWith('node_modules/js-yaml/dist/')), false);

  const undiciFiles = await collectModuleFiles('mac', 'undici');
  assert.ok(undiciFiles.includes('node_modules/undici/index.js'));
  assert.equal(undiciFiles.some((f) => f.startsWith('node_modules/undici/docs/')), false);

  // koffi keeps only its JS loader files across platforms (C++ sources/docs stripped).
  for (const platformKey of ['mac', 'win', 'linux']) {
    const koffiFiles = await collectModuleFiles(platformKey, 'koffi');
    assert.ok(koffiFiles.includes('node_modules/koffi/index.cjs'));
    assert.ok(koffiFiles.includes('node_modules/koffi/src/koffi/index.cjs'));
    assert.ok(koffiFiles.includes('node_modules/koffi/src/koffi/src/static.cjs'));
    assert.equal(koffiFiles.some((f) => f.includes('/lib/') || f.includes('/vendor/') || f.includes('/doc/') || f.includes('/abi/') || f.endsWith('.hh') || f.endsWith('.h')), false);
  }

  // App files matcher stays intact across platforms after electron-builder's
  // doMergeConfigs normalizes top-level `files` into a FileSet object: repo-only
  // directories (tests/, docs/, scripts/, worker/) must never leak into app.asar.
  const mergedConfig = configMod.doMergeConfigs([JSON.parse(JSON.stringify(packageJson.build))]);
  for (const platformKey of ['mac', 'win', 'linux']) {
    const platformPackager = {
      info: {
        config: mergedConfig,
        projectDir: ROOT,
        buildResourcesDir: 'build',
        isPrepackedAppAsar: false,
        debugLogger: { isEnabled: false }
      }
    };
    const matchers = getMainFileMatchers(ROOT, ROOT, (s) => s, mergedConfig[platformKey] || {}, platformPackager, path.join(ROOT, 'dist'), false);
    const filters = matchers.map((matcher) => matcher.createFilter());
    const includes = (rel) => {
      const abs = path.join(ROOT, rel);
      const stat = fs.statSync(abs);
      return filters.some((filter) => filter(abs, stat));
    };
    assert.equal(includes('package.json'), true, `${platformKey}: package.json`);
    assert.equal(includes('src/electron/discordIpcClient.js'), true, `${platformKey}: discordIpcClient.js`);
    assert.equal(includes('assets/icon.png'), true, `${platformKey}: assets/icon.png`);
    assert.equal(includes('assets/icon-win.png'), platformKey === 'win', `${platformKey}: assets/icon-win.png`);
    assert.equal(includes('tests/shared/packagingConfig.test.js'), false, `${platformKey}: tests/ must not be packaged`);
    assert.equal(includes('docs/architecture.md'), false, `${platformKey}: docs/ must not be packaged`);
    assert.equal(includes('scripts/macos-packaging.js'), false, `${platformKey}: scripts/ must not be packaged`);
    assert.equal(includes('worker/package.json'), false, `${platformKey}: worker/ must not be packaged`);
  }
});
