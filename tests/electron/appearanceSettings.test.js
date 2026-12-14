// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');
const {
  dockAppearancePreviewPatch, normalizeAppearancePatch, readAppearancePreferences
} = require('../../src/electron/settings/appearance.mts');

const defaults = Object.freeze(desktopSettings());

test('an absent follow-system preference respects legacy palettes and active plugin skins', () => {
  const custom = { ...defaults, themeColors: { accent: '#335577' } };
  const skin = { ...defaults, pluginAuthorSkin: { ref: 'demo/skin' } };
  assert.equal(readAppearancePreferences(defaults, undefined).macGlassFollowSystem, true);
  assert.equal(readAppearancePreferences(custom, undefined).macGlassFollowSystem, false);
  assert.equal(readAppearancePreferences(skin, undefined).macGlassFollowSystem, false);
  assert.equal(readAppearancePreferences(custom, true).macGlassFollowSystem, true);
  assert.equal(readAppearancePreferences(defaults, 'off').macGlassFollowSystem, false);
  assert.equal(readAppearancePreferences({ themeColors: { invalid: '#335577' } }, undefined).macGlassFollowSystem, true);
});

test('day and night colors are independent and an unrelated edit cannot reset a system preference', () => {
  const raw = {
    macGlassLightColors: Object.freeze({ text: '#AAbbCC', chart: 'invalid', unknown: '#333333' }),
    macGlassDarkColors: { bg: '#012345' }, themeBase: 'dark'
  };
  const loaded = readAppearancePreferences(raw, false);
  assert.deepEqual(loaded.macGlassLightColors, { text: '#aabbcc' });
  assert.deepEqual(loaded.macGlassDarkColors, { bg: '#012345' });
  const current = { ...defaults, ...loaded };
  const patch = normalizeAppearancePatch({ macGlassLightColors: null, themeBase: 'invalid' }, current);
  assert.deepEqual(patch.macGlassLightColors, {});
  assert.equal(patch.themeBase, 'default');
  assert.ok(!Object.hasOwn(patch, 'macGlassDarkColors'));
  assert.ok(!Object.hasOwn(patch, 'macGlassFollowSystem'));
  assert.deepEqual({ ...current, ...patch }.macGlassDarkColors, { bg: '#012345' });
  assert.equal({ ...current, ...patch }.macGlassFollowSystem, false);
});

test('legacy client colors migrate once without replacing current IDs or the Xiaomi vendor', () => {
  const vendorColors = Object.freeze({ kilocode: '#111111', kilo: '#222222', micode: '#333333', xiaomi: '#444444' });
  const expected = { kilo: '#222222', mimo: '#333333', xiaomi: '#444444' };
  const loaded = readAppearancePreferences({ vendorColors }, undefined);
  assert.deepEqual(loaded.vendorColors, expected);
  assert.deepEqual(normalizeAppearancePatch({ vendorColors }, defaults).vendorColors, expected);
  assert.deepEqual(readAppearancePreferences(loaded, true).vendorColors, expected);
  assert.deepEqual(normalizeAppearancePatch({ vendorColors: null }, defaults).vendorColors, {});
});

test('the dock preview ignores invalid opacity and blur and keeps the two tint defaults separate', () => {
  const input = Object.freeze({
    glassOpacity: '105', glassBlur: -8, macGlassTint: 0, macClearGlassTint: '42',
    macBackdrop: 'vibrancy', themeBase: 'light', secret: 'fixture', pluginAuthorSkin: { ref: 'demo/skin' }
  });
  const preview = dockAppearancePreviewPatch(input);
  assert.deepEqual(preview, { glassOpacity: 100, glassBlur: 0, macGlassTint: 0, macClearGlassTint: 42 });
  const commit = normalizeAppearancePatch(input, defaults);
  for (const key of /** @type {const} */ (['glassOpacity', 'glassBlur', 'macGlassTint', 'macClearGlassTint'])) {
    assert.equal(commit[key], preview[key]);
  }
  assert.ok(!Object.hasOwn(commit, 'secret'));
  assert.ok(!Object.hasOwn(commit, 'pluginAuthorSkin'));
  assert.deepEqual(dockAppearancePreviewPatch({ glassBlur: Infinity, glassOpacity: 'bad' }), {});
  assert.deepEqual(dockAppearancePreviewPatch({ macGlassTint: '', macClearGlassTint: '' }), { macGlassTint: 20, macClearGlassTint: 35 });
  assert.deepEqual(dockAppearancePreviewPatch(null), {});
});

test('editing typography preserves window material choices, explicit zero and false values for each platform', () => {
  for (const platform of /** @type {const} */ (['darwin', 'linux', 'win32'])) {
    const current = Object.freeze({
      ...desktopSettings({}, platform), systemGlass: false, glassBlur: 0, macBackdrop: 'liquid-glass-clear',
      windowsBackdrop: 'mica-alt', macClearGlassTint: 0, backgroundImageOpacity: 0, showToolIcons: false
    });
    const next = normalizeAppearancePatch({
      textSize: 'larger', displayFontFamily: '  Custom   Font ', interfaceFontFamily: 'invalid{}'
    }, current);
    assert.equal(next.textSize, 'larger');
    assert.equal(next.displayFontFamily, 'Custom Font');
    assert.equal(next.interfaceFontFamily, '');
    assert.equal(next.glassOpacity, platform === 'linux' ? 68 : 35);
    assert.equal(next.glassBlur, 0);
    assert.equal(next.macClearGlassTint, 0);
    assert.equal(next.backgroundImageOpacity, 0);
    assert.equal(next.macBackdrop, 'liquid-glass-clear');
    assert.equal(next.windowsBackdrop, 'mica-alt');
    assert.equal(next.systemGlass, false);
    assert.equal(next.showToolIcons, false);
  }
});

test('model labels, rate scope, units and motion settings survive a partial edit and reload', () => {
  const input = {
    modelAliases: { ' test-v1 ': ' model ', bad: 42 }, modelAliasGrouping: 'PREFIX',
    liveTokenRateScope: 'device', tokenRateMode: 'burn', compactTokenUnits: 'localized',
    detailTokensUseCompactUnits: '1', reduceMotion: 'on', tokenNumberAnimation: 'count'
  };
  const saved = readAppearancePreferences(input, true);
  const edited = normalizeAppearancePatch({ showLiveTokenRate: true }, { ...defaults, ...saved });
  const next = readAppearancePreferences({ ...defaults, ...saved, ...edited }, true);
  assert.deepEqual(next.modelAliases, { 'test-v1': 'model' });
  assert.equal(next.modelAliasGrouping, 'prefix');
  assert.equal(next.showLiveTokenRate, true);
  assert.equal(next.liveTokenRateScope, 'device');
  assert.equal(next.tokenRateMode, 'burn');
  assert.equal(next.compactTokenUnits, 'localized');
  assert.equal(next.detailTokensUseCompactUnits, true);
  assert.equal(next.reduceMotion, 'on');
  assert.equal(next.tokenNumberAnimation, 'count');
});
