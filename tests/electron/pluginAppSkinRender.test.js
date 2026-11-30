'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const themePresetsApi = require('../../src/electron/renderer/themePresets');
const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(process.env.TM_APP_SOURCE || path.join(root, 'src/electron/renderer/app.js'), 'utf8');
function extract(name) {
  const match = source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`));
  assert.ok(match, name);
  return match[0];
}
function catalogHarness() {
  const calls = [], connectionRefreshes = [];
  const context = { state: {}, pluginLimitSettings: null, pluginPageDesigns: {}, isSettingsSurfaceVisible: () => true,
    preserveSettingsPanelScroll: fn => fn(), refreshPluginLimitCredentialStatuses: () => connectionRefreshes.push(context.state.pluginCatalog) };
  for (const name of ['renderLimits', 'renderLimitProviderCheckboxes', 'render', 'renderViewSwitcher', 'renderThemePresetChips', 'renderNotchPageChoices', 'renderViewPreferences', 'syncPluginLimitsDemand', 'deliverTrayProviderIcons', 'renderHomeIfVisible', 'renderFloatingBubbleContent', 'maybeUpdateBarsIcon']) context[name] = () => calls.push(name);
  vm.createContext(context);
  vm.runInContext(`let pluginCatalogKey = '', pluginLimitReadingsKey = ''; ${extract('applyPluginCatalog')}`, context);
  return { calls, connectionRefreshes, context, apply: context.applyPluginCatalog };
}
const catalog = () => ({ enabled: true, plugins: [{ id: 'test', name: 'Design', status: 'active', revision: 1,
  views: [{ ref: 'test/card', title: 'Card', surfaces: ['home', 'page'], placements: { page: true } }],
  skins: [{ id: 'blue', name: 'Blue', colors: { accent: '#123456' } }],
  webDocuments: [{ ref: 'test/models', title: 'Models', target: 'models', slot: 'replace', height: 240 }],
  runtime: { cpuPercent: 1, memoryMB: 12 }, logs: [] }] });
test('quota readings refresh Limits and settings without rebuilding catalog UI', () => {
  const h = catalogHarness(), first = catalog();
  first.limits = { modules: [{id:'plugin:test:quota'}], providers: [{provider:'plugin:test:quota',updatedAt:'2026-01-01'}] };
  h.context.state.breakdown = 'limits'; h.apply(first); h.calls.length = 0;
  const next = structuredClone(first); next.limits.providers[0].updatedAt = '2026-01-02';
  h.apply(next);
  assert.deepEqual(h.calls, ['renderLimits', 'renderHomeIfVisible', 'renderFloatingBubbleContent', 'maybeUpdateBarsIcon', 'renderLimitProviderCheckboxes']);
  assert.equal(h.context.state.pluginCatalog, next);
  h.calls.length = 0; h.apply(structuredClone(next)); assert.deepEqual(h.calls, []);
  h.context.state.breakdown = 'home'; next.limits.providers[0].updatedAt = '2026-01-03'; h.apply(next);
  assert.deepEqual(h.calls, ['renderHomeIfVisible', 'renderFloatingBubbleContent', 'maybeUpdateBarsIcon', 'renderLimitProviderCheckboxes']);
});
test('identical and metric-only catalogs update state without any app redraw', () => {
  const h = catalogHarness(); h.apply(catalog()); h.calls.length = 0;
  h.apply(catalog());
  const next = catalog(); next.plugins[0].runtime.cpuPercent = 90; next.plugins[0].logs.push('tick');
  h.apply(next);
  assert.equal(h.context.state.pluginCatalog, next);
  assert.deepEqual(h.calls, []);
  assert.equal(h.connectionRefreshes.length, 3, 'connection completion can refresh status without changing the catalog key');
  assert.equal(h.connectionRefreshes.at(-1), next);
});
for (const [label, mutate] of [
  ['code revision', p => p.revision++],
  ['plugin name', p => p.name = 'New name'],
  ['skin palette', p => p.skins[0].colors.accent = '#abcdef'],
  ['skin title', p => p.skins[0].name = 'New title'],
  ['skin tokens', p => p.skins[0].appearance = { font: 'mono' }],
  ['view placement', p => p.views[0].placements.page = false],
  ['plugin status', p => p.status = 'disabled']
]) test(`${label} refreshes the app once, then settles`, () => {
  const h = catalogHarness(); h.apply(catalog()); h.calls.length = 0;
  const next = catalog(); mutate(next.plugins[0]); h.apply(next);
  assert.equal(h.calls.filter(name => name === 'render').length, 1);
  h.calls.length = 0; h.apply(structuredClone(next)); assert.deepEqual(h.calls, []);
});
function preloadBridge() {
  let exposed;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/electron/preload.js'), 'utf8'), {
    require: id => { assert.equal(id, 'electron'); return { contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'tokenMonitor') exposed = api; } }, ipcRenderer: { on() {}, invoke() {} } }; },
    process: { platform: 'darwin', versions: {} }
  });
  return exposed.plugins;
}
function skinHarness(fail = false) {
  const saved = [], errors = [];
  const state = { settings: { themeColors: { chart: '#112233' }, vendorColors: { existing: '#445566' } } };
  const context = { state, themePresetsApi, activeThemeKey: 'themeColors', pluginBridge: preloadBridge(), queueAppearanceColorChange: write => write(),
    applyThemeColors() {}, applyVendorColorOverrides() {}, buildAppearanceColorControls() {}, renderSettingsSummaries() {},
    t: (_key, values) => values?.error || _key, setStatus: (...args) => errors.push(args),
    saveSettings: async patch => { if (fail) throw new Error('disk full'); saved.push(JSON.parse(JSON.stringify(patch))); Object.assign(state.settings, patch); } };
  assert.equal(context.pluginBridge.setAppearance, undefined);
  vm.createContext(context); vm.runInContext(extract('currentThemeOverrides') + '\n' + extract('applyPluginSkin'), context);
  return { context, saved, errors };
}
test('skin sends only canonical identity, never renderer-supplied palette or tokens', async () => {
  const h = skinHarness();
  await h.context.applyPluginSkin({ ref: 'author/mono', colors: { accent: '#abcdef' }, vendorColors: { custom: '#778899' }, appearance: { font: 'mono', density: 'compact' } });
  assert.deepEqual(h.saved, [{ pluginSkinRef: 'author/mono' }]);
});
test('plugin-details skin callback returns persistence failure to its owning panel', async () => {
  const h = skinHarness(true);
  const callback = source.match(/onApplySkin: ([^\n]*applyPluginSkin[^\n]*),/)[1];
  const result = vm.runInContext(`(${callback})({ref:'author/mono'})`, h.context);
  await assert.rejects(result, /disk full/);
  assert.deepEqual(h.errors, [], 'the panel owns feedback, not the global status');
});
test('Plugins settings waits for earlier appearance color writes before applying a skin', async () => {
  const h = skinHarness();
  let release;
  const earlierWrite = new Promise(resolve => { release = resolve; });
  h.context.queueAppearanceColorChange = write => earlierWrite.then(write);
  const callback = source.match(/onApplySkin: ([^\n]*applyPluginSkin[^\n]*),/)[1];
  const result = vm.runInContext(`(${callback})({ref:'author/mono'})`, h.context);
  assert.deepEqual(h.saved, []);
  release();
  await result;
  assert.deepEqual(h.saved, [{ pluginSkinRef: 'author/mono' }]);
});
test('real Appearance skin click handles rejection locally without an unhandled promise', () => {
  const entrypoint = source.match(/chip\.addEventListener\('click', ([^\n]*applyAppearancePluginSkin[^\n]*)\);/)[1];
  const script = `const vm = require('node:vm'), assert = require('node:assert/strict');
    const {Element} = require(${JSON.stringify(path.join(root, 'tests/helpers/notchPanel'))});
    const document = {createElement: tag => new Element(tag, document)};
    const container = document.createElement('div'), chip = document.createElement('button'); container.append(chip);
    const errors = [], ctx = {document, state:{settingsPushRevision:0}, chip, els:{themePresetChips:container}, skin:{ref:'author/mono'},
      window:{TokenMonitorPluginSettings:require(${JSON.stringify(path.join(root, 'src/electron/renderer/pluginSettings'))})},
      buildAppearanceColorControls() {}, renderSettingsSummaries() {}, queueAppearanceColorChange: write => write(),
      saveSettings: async () => { throw Error('disk full'); },
      t: (_key, values) => values?.error || _key, setStatus: (...args) => errors.push(args)
    };
    vm.createContext(ctx); vm.runInContext(${JSON.stringify(extract('applyPluginSkin') + '\n' + extract('applyAppearancePluginSkin') + '\n(')} + ${JSON.stringify(entrypoint)} + ')()', ctx);
    setImmediate(() => {
      assert.deepEqual(errors, []);
      const notice = container.querySelector('.plugin-action-error');
      assert.equal(notice.textContent, 'disk full'); assert.equal(notice.getAttribute('role'), 'alert');
      assert.equal(chip.getAttribute('aria-describedby'), notice.id);
      assert.equal(container.getAttribute('aria-busy'), 'false');
    });`;
  const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

for (const scenario of ['rollback rebuild', 'removed skin', 'changed skin', 'new settings', 'focus moved']) {
  test(`Appearance saveSettings failure with ${scenario}`, async () => {
    const { Element } = require('../helpers/notchPanel');
    const document = { createElement: tag => new Element(tag, document) };
    document.body = document.createElement('body'); document.activeElement = document.body;
    const container = document.createElement('div'); document.body.append(container);
    // Supply the small DOM operations used by the real preset renderer.
    container.appendChild = node => container.append(node);
    Object.defineProperty(container, 'innerHTML', { set() { container.replaceChildren(); document.activeElement = document.body; } });
    const skin = { ref: 'author/mono', name: 'Mono', colors: { accent: '#123456' } };
    const other = document.createElement('button'); document.body.append(other);
    const state = { settings: {}, settingsPushRevision: 0, pluginCatalog: { plugins: [{ status: 'active', name: 'Author', skins: [skin] }] } };
    let rebuilds = 0;
    const ctx = { document, state, els: { themePresetChips: container }, themePresetsApi, queueAppearanceColorChange: write => write(),
      pendingSettingsPatches: new Set(), appearancePreview: {}, syncContentForm: null,
      setSyncContentEditError() {}, console: { error() {} }, applyEffectiveCurrencyRates() {},
      preserveSettingsPanelScroll: fn => fn(), isSettingsSurfaceVisible: () => true,
      render() {}, restartTimer() {}, maybeUpdateBarsIcon() {}, renderSettingsSummaries() {},
      t: (_key, values) => values?.error || _key,
      window: { TokenMonitorPluginSettings: require('../../src/electron/renderer/pluginSettings'), tokenMonitor: {
        updateSettings: async () => { throw Error('disk full'); }, getSettings: async () => ({})
      } },
      syncSettingsForm() {
        rebuilds++;
        if (scenario === 'removed skin') state.pluginCatalog.plugins = [];
        if (scenario === 'changed skin') state.pluginCatalog.plugins[0].skins = [{ ...skin, colors: { accent: '#abcdef' } }];
        if (scenario === 'new settings') state.settingsPushRevision++;
        ctx.renderThemePresetChips();
        if (scenario === 'focus moved') other.focus();
      }
    };
    vm.createContext(ctx);
    vm.runInContext(['matchingThemePresetId', 'renderThemePresetChips', 'saveSettings', 'applyPluginSkin', 'applyAppearancePluginSkin'].map(extract).join('\n'), ctx);
    ctx.renderThemePresetChips();
    const original = container.querySelector('.theme-preset-chip-plugin'); original.focus();
    await ctx.applyAppearancePluginSkin(skin, original);
    assert.equal(rebuilds, 1); assert.equal(container.contains(original), false);
    const notice = container.querySelector('.plugin-action-error');
    const expected = ['rollback rebuild', 'focus moved'].includes(scenario);
    assert.equal(!!notice, expected);
    if (expected) {
      const replacement = container.querySelector('.theme-preset-chip-plugin');
      assert.equal(notice.textContent, 'disk full'); assert.equal(notice.getAttribute('role'), 'alert');
      assert.equal(replacement.getAttribute('aria-describedby'), notice.id);
      assert.equal(document.activeElement, scenario === 'focus moved' ? other : replacement);
    }
    assert.equal(container.getAttribute('aria-busy'), 'false');
  });
}

test('built-in themes and reset clear author tokens atomically; individual colors retain them', async () => {
  const h = skinHarness();
  vm.runInContext(['storedThemeColors', 'selectThemePreset', 'commitThemeColors'].map(extract).join('\n'), h.context);
  h.context.state.settings.pluginAuthorSkin = { ref: 'removed/skin', appearance: { font: 'mono' } };
  await h.context.selectThemePreset('default');
  assert.deepEqual(h.saved[0], { macGlassFollowSystem: false, themeBase: 'default', themeColors: {}, pluginSkinRef: null });
  await h.context.commitThemeColors({}, true);
  assert.deepEqual(h.saved[1], { themeColors: {}, pluginSkinRef: null });
  await h.context.commitThemeColors({ accent: '#123456' });
  assert.deepEqual(h.saved[2], { themeColors: { accent: '#123456' } });
  await h.context.selectThemePreset('system');
  assert.deepEqual(h.saved[3], { macGlassFollowSystem: true });
  for (const [preset, bg] of [['dark', '#121212'], ['light', '#ffffff']]) {
    await h.context.selectThemePreset(preset);
    assert.equal(h.saved.at(-1).macGlassFollowSystem, false);
    assert.deepEqual(h.saved.at(-1), { macGlassFollowSystem: false, themeBase: preset, themeColors: h.saved.at(-1).themeColors, pluginSkinRef: null });
    assert.equal(h.saved.at(-1).themeColors.bg, bg);
  }

});
test('a queued glass color edit targets its original scheme after macOS switches', async () => {
  const h = skinHarness();
  h.context.activeThemeKey = 'macGlassLightColors';
  const applied = [];
  h.context.applyThemeColors = colors => applied.push(colors);
  vm.runInContext(['themeBaseColors', 'storedThemeColors', 'commitThemeColors', 'saveThemeColor', 'resetThemeColor'].map(extract).join('\n'), h.context);
  await h.context.saveThemeColor('macGlassDarkColors', 'muted', '#ABBCCD');
  assert.deepEqual(h.saved[0], { macGlassDarkColors: { muted: '#abbccd' } });
  assert.equal(applied[0].bg, themePresetsApi.THEME_PRESETS.find(p => p.id === 'light').colors.bg);
  await h.context.resetThemeColor('macGlassDarkColors', 'muted');
  assert.deepEqual(h.saved[1], { macGlassDarkColors: {} });
  await h.context.commitThemeColors({}, true, 'macGlassLightColors');
  assert.deepEqual(h.saved[2], { macGlassLightColors: {} });
  assert.deepEqual(h.context.state.settings.themeColors, { chart: '#112233' });
});
test('theme color rows expose resets only for overrides in the current palette', async () => {
  const h = skinHarness();
  const { context } = h;
  const { state, themePresetsApi } = context;
  state.settings.macGlassLightColors = { text: '#123456' };
  state.settings.macGlassDarkColors = { muted: '#abcdef' };
  let colorRows;
  Object.assign(context, {
    els: {},
    renderAppearanceColorRows: (_container, _keys, rows) => { colorRows = rows; }
  });
  vm.runInContext(['themeBaseColors', 'storedThemeColors', 'renderThemeColorGrid', 'resetThemeColor', 'commitThemeColors'].map(extract).join('\n'), context);

  context.activeThemeKey = 'macGlassDarkColors';
  context.renderThemeColorGrid();
  assert.equal(colorRows.hasOverride('text'), false);
  assert.equal(colorRows.hasOverride('muted'), true);
  assert.equal(colorRows.colorFor('muted'), '#abcdef');
  const resetDarkColor = colorRows.reset;

  context.activeThemeKey = 'macGlassLightColors';
  context.renderThemeColorGrid();
  assert.equal(colorRows.hasOverride('text'), true);
  assert.equal(colorRows.hasOverride('muted'), false);
  assert.equal(colorRows.colorFor('muted'), themePresetsApi.themePalette({}, context.activeThemeKey).muted);
  await resetDarkColor('muted');
  assert.deepEqual(h.saved, [{ macGlassDarkColors: {} }]);
  assert.deepEqual(state.settings.macGlassLightColors, { text: '#123456' });

  context.activeThemeKey = 'themeColors';
  context.renderThemeColorGrid();
  assert.equal(colorRows.hasOverride('chart'), true);
  assert.equal(colorRows.hasOverride('text'), false);
});
test('a manual built-in theme shows resets only for edited colors and restores that theme', async () => {
  const h = skinHarness();
  const { context } = h;
  const { state, themePresetsApi } = context;
  const light = themePresetsApi.THEME_PRESETS.find(p => p.id === 'light').colors;
  let colorRows;
  Object.assign(context, { els: {}, activeThemeKey: 'themeColors', renderAppearanceColorRows: (_container, _keys, rows) => { colorRows = rows; } });
  vm.runInContext(['themeBaseColors', 'storedThemeColors', 'renderThemeColorGrid', 'resetThemeColor', 'commitThemeColors'].map(extract).join('\n'), context);
  Object.assign(state.settings, { macGlassFollowSystem: false, themeBase: 'light', themeColors: { ...light, accent: '#123456' } });
  context.renderThemeColorGrid();
  for (const key of themePresetsApi.INTERFACE_COLOR_KEYS) assert.equal(colorRows.hasOverride(key), key === 'accent', key);
  await colorRows.reset('accent');
  assert.deepEqual(themePresetsApi.mergeThemeColors(h.saved.at(-1).themeColors), light);
  context.renderThemeColorGrid();
  assert.equal(themePresetsApi.INTERFACE_COLOR_KEYS.some(key => colorRows.hasOverride(key)), false);
});
test('theme selection uses author identity and has no separate clear button', () => {
  const { Element } = require('../helpers/notchPanel');
  const document = { createElement: tag => new Element(tag, document) };
  const container = document.createElement('div'); container.appendChild = node => container.append(node);
  Object.defineProperty(container, 'innerHTML', { set() { container.replaceChildren(); } });
  const h = skinHarness();
  Object.assign(h.context, { document, els: { themePresetChips: container }, selectThemePreset() {} });
  h.context.state.settings.macGlassFollowSystem = false;
  h.context.state.settings.pluginAuthorSkin = { ref: 'author/mono' };
  h.context.state.pluginCatalog = { plugins: [{ status: 'active', name: 'Author', skins: [{ ref: 'author/mono', name: 'Mono', colors: {} }, { ref: 'other/mono', name: 'Other', colors: {} }] }] };
  vm.runInContext(extract('matchingThemePresetId') + '\n' + extract('renderThemePresetChips'), h.context);
  h.context.renderThemePresetChips();
  const buttons = container.querySelectorAll('button');
  assert.equal(buttons.length, themePresetsApi.THEME_PRESETS.length + 3);
  assert.equal(buttons[0].dataset.presetId, 'system');
  assert.equal(buttons.filter(b => b.classList.contains('active')).length, 1);
  assert.equal(JSON.parse(buttons.find(b => b.classList.contains('active')).dataset.pluginSkin).ref, 'author/mono');
  h.context.state.settings.macGlassFollowSystem = true;
  h.context.renderThemePresetChips();
  assert.deepEqual(container.querySelectorAll('button').filter(b => b.getAttribute('aria-pressed') === 'true')
    .map(b => b.dataset.presetId), ['system']);

});
test('a saved custom palette keeps a chip under Follow system, and a rebuild keeps chip focus', async () => {
  const { Element } = require('../helpers/notchPanel');
  const document = { activeElement: null, createElement: tag => new Element(tag, document) };
  const container = document.createElement('div'); container.appendChild = node => container.append(node);
  Object.defineProperty(container, 'innerHTML', { set() { container.replaceChildren(); } });
  const h = skinHarness();
  Object.assign(h.context, { document, els: { themePresetChips: container }, queueAppearanceColorChange: write => write() });
  vm.runInContext(['matchingThemePresetId', 'renderThemePresetChips', 'selectThemePreset'].map(extract).join('\n'), h.context);
  const ids = () => container.querySelectorAll('button').map(b => b.dataset.presetId);
  Object.assign(h.context.state.settings, { macGlassFollowSystem: true, themeColors: { bg: '#304050' } });
  h.context.renderThemePresetChips();
  assert.deepEqual(ids(), ['system', 'light', 'dark', 'default', 'custom']);
  const system = container.querySelectorAll('button')[0];
  system.focus();
  h.context.renderThemePresetChips();
  assert.equal(document.activeElement.dataset.presetId, 'system');
  assert.notEqual(document.activeElement, system);
  await h.context.selectThemePreset('custom');
  assert.deepEqual(h.saved.at(-1), { macGlassFollowSystem: false });
  h.context.state.settings.pluginAuthorSkin = { ref: 'author/tokens' };
  h.context.state.pluginCatalog = { plugins: [{ status: 'active', name: 'Author', skins: [{ ref: 'author/tokens', name: 'Tokens', colors: {} }] }] };
  h.context.renderThemePresetChips();
  assert.deepEqual(ids(), ['system', 'light', 'dark', 'default', undefined]);
  h.context.state.settings.macGlassFollowSystem = true;
  h.context.renderThemePresetChips();
  assert.deepEqual(ids(), ['system', 'light', 'dark', 'default', 'custom', undefined]);
  container.querySelectorAll('button')[4].focus();
  await h.context.selectThemePreset('custom');
  assert.deepEqual(h.saved.at(-1), { macGlassFollowSystem: false });
  h.context.renderThemePresetChips();
  assert.equal(JSON.parse(document.activeElement.dataset.pluginSkin).ref, 'author/tokens');
  h.context.state.settings.themeColors = {};
  h.context.state.pluginCatalog = null;
  h.context.renderThemePresetChips();
  assert.deepEqual(ids(), ['system', 'light', 'dark', 'default']);
});
