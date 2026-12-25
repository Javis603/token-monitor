'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// Model the declared target host in this isolated worker without changing release metadata.
const app = require('../../package.json');
const checkoutVersion = app.version;
app.version = '0.110.0';
test.after(() => { app.version = checkoutVersion; });
const { packageDirectory, parsePackage } = require('../../src/electron/plugins/package');
const { createPluginCatalog } = require('../../src/electron/plugins/catalog');
const { createPluginManager } = require('../../src/electron/plugins/manager');
const { createManagedPlugins } = require('../../src/electron/plugins/managed');
const { buildDistribution } = require('../../scripts/official-plugin-distribution.cjs');
const officialSources = require('../../src/electron/plugins/officialSources');
const definition = officialSources[0];
const root = path.resolve(__dirname, '../..');
const source = path.join(root, 'plugins/model-intelligence');
function scratch(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-official-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }

test('the package rejects a 0.109.0 host and accepts a 0.110.0 host', t => {
  const output = path.join(scratch(t), 'build'), index = buildDistribution(output);
  const release = index.plugins.find(plugin => plugin.id === 'model-intelligence').versions[0];
  const bytes = fs.readFileSync(path.join(output, path.basename(new URL(release.url).pathname)));
  try {
    app.version = '0.109.0';
    assert.throws(() => parsePackage(bytes), /incompatible Token Monitor version/);
    app.version = '0.110.0';
    const pkg = parsePackage(bytes);
    assert.equal(pkg.rawManifest.engines.tokenMonitor, '>0.109.0');
  } finally { app.version = '0.110.0'; }
});

test('the generated official catalog installs the source-matching official package only after approval', async t => {
  const dir = scratch(t), output = path.join(dir, 'build'), index = buildDistribution(output);
  const release = index.plugins.find(plugin => plugin.id === 'model-intelligence').versions[0];
  const bytes = fs.readFileSync(path.join(output, path.basename(new URL(release.url).pathname)));
  let settings = { pluginsEnabled: true, pluginStates: {} };
  const userDir = path.join(dir, 'plugins'), dataDir = path.join(dir, 'data');
  const manager = createPluginManager({ userDir, dataDir, getSettings: () => settings, saveStates: pluginStates => { settings = { ...settings, pluginStates }; }, fork: () => assert.fail('install-only must not start a backend') });
  const managed = createManagedPlugins({ root: path.join(dir, 'managed'), userDir, dataDir, manager, getSettings: () => settings, saveSettings: patch => { settings = { ...settings, ...patch }; } });
  const catalog = createPluginCatalog({ root: path.join(dir, 'catalog'), manager, managed, officialSources,
    fetchImpl: async url => {
      assert.ok(url === definition.url || url === release.url);
      return new Response(url === definition.url ? JSON.stringify(index) : bytes);
    } });
  t.after(async () => { catalog.dispose(); managed.dispose(); await manager.dispose(); });
  managed.recover(); await manager.reload(); await catalog.discover();
  assert.equal(manager.list().plugins.length, 0, 'discovery does not install');
  const archive = parsePackage(bytes);
  assert.equal(archive.hash, packageDirectory(source).hash);
  assert.equal(archive.manifest.version, release.version);
  assert.equal(archive.manifest.identityIcon, 'data:image/png;base64,' + archive.files['assets/icon.png'].toString('base64'));
  for (const language of Object.keys(archive.rawManifest.name)) {
    const suffix = language === 'en' ? '' : '.' + language;
    assert.ok(archive.files['README' + suffix + '.md'].toString().includes(archive.rawManifest.name[language]));
    assert.ok(archive.files['CHANGELOG' + suffix + '.md'].toString().includes('## ' + release.version));
  }
  assert.deepEqual(archive.manifest.views.map(view => view.surfaces), [['dashboardPage']]);
  const entry = catalog.list().entries.find(entry => entry.id === 'model-intelligence');
  assert.deepEqual(entry.types, ['page']);
  assert.equal(entry.origin.kind, 'official'); assert.equal(entry.author, 'Javis603');
  assert.equal(entry.identityIcon, archive.manifest.identityIcon);
  const preview = await catalog.preview(definition.id, 'model-intelligence', release.version);
  assert.deepEqual(preview.types, ['page']);
  await managed.install(preview.token);
  assert.deepEqual(manager.list().plugins.find(p => p.id === 'model-intelligence').types, ['page']);
  assert.equal(manager.list().plugins.find(p => p.id === 'model-intelligence').status, 'disabled');
  assert.equal(manager.backendCount(), 0);
  manager.setEnabled('model-intelligence', true);
  assert.equal(manager.list().plugins.find(p => p.id === 'model-intelligence').status, 'active');
  assert.equal(manager.backendCount(), 0, 'a closed Dashboard page needs no background process');
  assert.equal(managed.describe('model-intelligence').origin.id, definition.id);
});

test('remote official details use localized plugin README instead of repository overview', async t => {
  const output = path.join(scratch(t), 'build'), index = buildDistribution(output), calls = [];
  let locale = 'en', file = 'README.md';
  const catalog = createPluginCatalog({ root: scratch(t), getLocale: () => locale, officialSources, manager: { list: () => ({ plugins: [] }) }, managed: { describe() {}, cancelSource() {} },
    fetchImpl: async url => {
      if (url === definition.url) return new Response(JSON.stringify(index));
      calls.push(String(url));
      assert.ok(String(url).endsWith(`/contents/plugins/model-intelligence/${file}`));
      return new Response(JSON.stringify({ type: 'file', path: `plugins/model-intelligence/${file}`, encoding: 'base64', content: fs.readFileSync(path.join(source, file)).toString('base64'),
        html_url: `https://github.com/Javis603/token-monitor/blob/main/plugins/model-intelligence/${file}`,
        download_url: `https://raw.githubusercontent.com/Javis603/token-monitor/main/plugins/model-intelligence/${file}` }));
    } });
  t.after(() => catalog.dispose());
  await catalog.discover(); assert.equal(calls.length, 0, 'discovery does not fetch README');
  const names = require('../../plugins/model-intelligence/manifest.json').name;
  const cases = Object.entries({...names, fr:names.en});
  for (const [language, title] of cases) {
    const filename = ['en','fr'].includes(language) ? 'README.md' : 'README.' + language + '.md';
    locale = language; file = filename;
    const details = await catalog.details(definition.id, 'model-intelligence');
    assert.ok(details.html.includes(title), `${language} README title`);

  }
  assert.equal(calls.length, cases.length);
});
