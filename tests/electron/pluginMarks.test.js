// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const catalog = require('../../src/shared/vendorPresentation');

test('plugin provider helpers use the native catalog and current chart palette', () => {
  const source = fs.readFileSync(require.resolve('../../src/electron/renderer/pluginUiKit'), 'utf8');
  const window = { TokenMonitorVendorPresentation: catalog };
  const kit = vm.runInNewContext(source + '\npluginUiKit', {window});
  const ui = kit.create({defaultView: window});
  assert.equal(ui.providerName(' OpenAI '), 'OpenAI');
  assert.equal(ui.providerName('claude'), 'Claude');
  assert.equal(ui.providerColor('GOOGLE'), catalog.VENDOR_PRESENTATION.find(entry => entry.id === 'gemini')?.color);
  Object.assign(window, {TokenMonitorUsageCharts: {modelColors: {gemini: '#123456'}}});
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
