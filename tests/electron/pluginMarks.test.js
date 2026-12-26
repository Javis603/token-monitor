// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const catalog = require('../../src/shared/vendorPresentation');

test('plugin provider helpers use the native catalog and configured palette', () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/renderer/pluginUiKit'), 'utf8');
  const window = { TokenMonitorVendorPresentation: catalog };
  const kit = vm.runInNewContext(source + '\npluginUiKit', {window});
  const ui = kit.create({defaultView: window});
  assert.equal(ui.providerName(' OpenAI '), 'OpenAI');
  assert.equal(ui.providerName('claude'), 'Claude');
  assert.equal(ui.providerColor('GOOGLE'), catalog.VENDOR_PRESENTATION.find(entry => entry.id === 'gemini')?.color);
  Object.assign(window, {TokenMonitorUsageCharts: {providerColors: {gemini: '#123456'}}});
  assert.equal(ui.providerColor('google'), '#123456');
  for (const key of ['constructor', '__proto__', 'default', 'unknown', 'codex other']) {
    assert.equal(ui.providerColor(key), null);
    assert.equal(ui.providerName(key), null);
    assert.equal(ui.providerIcon(key), null);
  }
  const standalone = kit.create({});
  assert.equal(standalone.modelIcon('gpt-5'), null);
  assert.equal(standalone.providerColor('openai'), null);
});

test('plugins receive configured vendor colours before chart contrast adjustments', () => {
  const charts = require('../../src/electron/renderer/usageCharts');
  const { vendorPalette } = require('../../src/electron/renderer/themePresets');
  const source = fs.readFileSync(require.resolve('../../src/electron/renderer/pluginUiKit'), 'utf8');
  const window = { TokenMonitorVendorPresentation: catalog, TokenMonitorUsageCharts: charts };
  const ui = vm.runInNewContext(source + '\npluginUiKit', { window }).create({ defaultView: window });
  /** @type {Record<string, string>} */
  const brand = catalog.vendorColors();
  try {
    for (const bg of ['#121212', '#ffffff']) {
      charts.applyVendorPalette(vendorPalette(brand, {}, { bg }));
      assert.equal(ui.providerColor('x-ai'), brand.xai);
      assert.equal(ui.providerColor('moonshotai'), brand.moonshot);
      charts.applyVendorPalette(vendorPalette(brand, { xai: '#123456' }, { bg }));
      assert.equal(ui.providerColor('x-ai'), '#123456');
    }
  } finally {
    charts.applyVendorPalette({ colors: brand, resolveFallback: undefined });
  }
});
