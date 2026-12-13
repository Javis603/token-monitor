'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runtimeFixture } = require('../helpers/trustedPlugin');
const { normalizeDashboard } = require('../../src/shared/plugins/placements');
const { placementPatch } = require('../../src/electron/plugins/placementSettings');
const { pluginTypes } = require('../../src/electron/plugins/types');

const ref = 'trusted-fixture/panel', second = 'trusted-fixture/second';
async function setup(t) {
  const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dashboard-'));
  t.after(() => fs.rmSync(sourceDirectory, { recursive: true, force: true }));
  fs.cpSync(path.resolve(__dirname, '../fixtures/trusted-plugin'), sourceDirectory, { recursive: true });
  const file = path.join(sourceDirectory, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file));
  const surfaces = ['dashboard', 'dashboardPage'];
  manifest.views = [{ id: 'panel', surfaces, defaultSurfaces: surfaces },
    { id: 'second', surfaces, defaultSurfaces: ['dashboard'] },
    { id: 'native', targets: ['main.model.content'] }];
  fs.writeFileSync(file, JSON.stringify(manifest));
  const f = await runtimeFixture(t, { sourceDirectory });
  const preview = await f.invoke('plugins:import', 'directory');
  await f.invoke('plugins:install', preview.token, { trustInstall: true });
  return f;
}

test('Dashboard cards and pages are independent placements with retained width and ordering', async t => {
  const f = await setup(t);
  const cards = () => f.runtime.payload('dashboard').views;
  assert.deepEqual(Object.keys(cards()), [ref, second]);
  assert.deepEqual(Object.keys(f.runtime.payload('dashboardPage').views), [ref]);
  assert.deepEqual(pluginTypes({ views: [{ surfaces: ['dashboard', 'dashboardPage'] }] }), ['widget', 'page']);
  const action = (name) => f.handlers.get('plugins:dashboardLayout')(f.event(f.notch), 'dashboard', ref, name);
  assert.throws(() => f.invoke('plugins:dashboardLayout', 'dashboard', ref, 'width'), /Unknown Dashboard host/);
  assert.throws(() => action('delete'), /Unknown Dashboard action/);
  f.settings.pluginDashboard.dashboard.splice(1, 0, 'other/inactive');
  action('down');
  action('width');
  assert.deepEqual(f.settings.pluginDashboard.dashboard, [second, 'other/inactive', ref]);
  assert.equal(cards()[ref].wide, true);
  await f.invoke('plugins:setEnabled', { id: 'trusted-fixture', enabled: false });
  assert.deepEqual(cards(), {});
  await f.invoke('plugins:setEnabled', { id: 'trusted-fixture', enabled: true });
  assert.deepEqual(Object.keys(cards()), [second, ref]);
  assert.equal(cards()[ref].wide, true);
  await f.invoke('plugins:place', { ref, surface: 'dashboard', placed: false });
  assert.deepEqual(Object.keys(cards()), [second]);
  assert.deepEqual(Object.keys(f.runtime.payload('dashboardPage').views), [ref]);
  await f.invoke('plugins:uninstall', 'trusted-fixture', { keepPlacements: false });
  assert.deepEqual(f.settings.pluginDashboard, { dashboard: ['other/inactive'], dashboardPage: [], wide: [] });
});

test('Dashboard demand is limited to visible placements and released with its window', async t => {
  const f = await setup(t);
  const demand = (win, surface, refs) => f.events.get('plugins:demand')(f.event(win), { surface, refs });
  demand(f.main, 'dashboard', [ref]);
  demand(f.notch, 'dashboardPage', [second, 'trusted-fixture/native']);
  assert.equal(f.children.length, 0);
  demand(f.notch, 'dashboard', [ref]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.children.length, 1);
  f.notch.hide();
  f.runtime.refreshWindowVisibility(f.notch);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.children[0].exited, true);
  f.notch.show();
  f.runtime.refreshWindowVisibility(f.notch);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.children.length, 2);
  f.notch.destroy();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.children[1].exited, true);
});

test('persisted Dashboard refs are bounded, deduplicated and scoped to their own surface', () => {
  assert.deepEqual(normalizeDashboard({ dashboard: [ref, ref, 'invalid'], wide: [ref, second] }),
    { dashboard: [ref], dashboardPage: [], wide: [ref] });
  const dashboard = Array.from({ length: 32 }, (_, index) => 'other/page-' + index);
  assert.throws(() => placementPatch({ pluginDashboard: { dashboard } }, { surface: 'dashboard', ref, placed: true }), /page-full/);
});

test('Dashboard selection maps to the current plugin query identity without widening a missing scope', async t => {
  const f = await setup(t);
  const id = 'trusted-fixture';
  const device = (deviceId, totalTokens) => ({ deviceId, periods: { today: { totalTokens, models: { example: totalTokens } } } });
  f.runtime.publishStats({ devices: [device('one', 21), device('two', 42)] });
  const host = (method, args) => f.handlers.get('plugins:host')(f.event(f.notch), id, method, args);
  const filter = await host('dashboard.deviceFilter', 'two');
  assert.notEqual(filter.deviceId, 'two');
  const result = await host('data.query', { resource: 'models', period: 'today', filter });
  assert.deepEqual(result.rows.map(row => row.totalTokens), [42], JSON.stringify(result));
  assert.throws(() => host('dashboard.deviceFilter', 'missing'), /scopeUnavailable/);
  assert.throws(() => f.invoke('plugins:host', id, 'dashboard.deviceFilter', 'one'), /Unknown Dashboard host/);
});

test('Dashboard page order skips inactive slots and is independent of cards', async t => {
  const f = await setup(t);
  await f.invoke('plugins:place', { ref: second, surface: 'dashboardPage', placed: true });
  f.settings.pluginDashboard.dashboardPage.splice(1, 0, 'other/inactive');
  const move = action => f.handlers.get('plugins:dashboardLayout')(f.event(f.notch), 'dashboardPage', second, action);
  assert.throws(() => move('width'), /Unknown Dashboard action/);
  move('up');
  assert.deepEqual(f.settings.pluginDashboard.dashboardPage, [second, 'other/inactive', ref]);
  assert.deepEqual(Object.keys(f.runtime.payload('dashboardPage').views), [second, ref]);
  assert.deepEqual(Object.keys(f.runtime.payload('dashboard').views), [ref, second]);
});
