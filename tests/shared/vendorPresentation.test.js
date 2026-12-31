'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  CLIENT_PRESENTATION,
  DEFAULT_VENDOR_COLOR,
  MARK_IDS,
  ROW_ICON_MASKS,
  VENDOR_IDS,
  VENDOR_LABELS,
  VENDOR_PRESENTATION,
  trayIconFile,
  vendorColors,
  widgetVendorPalette
} = require('../../src/shared/vendorPresentation');
const { rowIconMaskRules } = require('../../src/electron/renderer/rowIconMasks');

const iconsDir = path.join(__dirname, '..', '..', 'assets', 'icons');
// Six digits only: renderers such as displayColor and the Live Flow beams parse no shorthand.
const HEX = /^#[0-9a-fA-F]{6}$/;

test('each mark id appears once and names only safe characters', () => {
  // rowIconMasks.js writes ids and file stems into CSS unquoted.
  assert.equal(new Set(MARK_IDS).size, MARK_IDS.length, 'duplicate vendor entries');
  for (const entry of VENDOR_PRESENTATION) {
    for (const value of [entry.id, entry.icon, entry.mask, entry.trayIcon, entry.trayTemplateIcon].filter(Boolean)) {
      assert.match(value, /^[a-z0-9-]+$/, `${entry.id}: ${value}`);
    }
  }
});

test('every artwork file an entry names exists', () => {
  for (const entry of VENDOR_PRESENTATION) {
    for (const file of new Set([ROW_ICON_MASKS[entry.id], trayIconFile(entry.id), trayIconFile(entry.id, { template: true }), entry.icon || entry.id])) {
      assert.ok(fs.existsSync(path.join(iconsDir, `${file}.svg`)), `${entry.id} needs assets/icons/${file}.svg`);
    }
  }
});

test('every coloured vendor has a label, from the catalog or its own entry', () => {
  for (const id of VENDOR_IDS) {
    assert.ok(VENDOR_LABELS[id], `${id} needs a label: add it to the entry, or it is not a catalog client`);
  }
  assert.equal(VENDOR_LABELS.default, 'Default');
});

test('the widget fields say something the brand colour does not', () => {
  for (const entry of VENDOR_PRESENTATION) {
    if (entry.color) assert.match(entry.color, HEX, `${entry.id} color`);
    if (entry.widgetColor) {
      assert.match(entry.widgetColor, HEX, `${entry.id} widgetColor`);
      assert.notEqual(entry.widgetColor.toLowerCase(), entry.color?.toLowerCase(), `${entry.id}: drop a widgetColor equal to color`);
    }
    assert.ok(!(entry.widgetInk && entry.widgetColor), `${entry.id}: widgetInk and widgetColor contradict`);
  }
});

test('vendorColors hands out a fresh map with the default last', () => {
  const first = vendorColors();
  first.claude = '#123456';
  const second = vendorColors();
  assert.notEqual(second.claude, '#123456', 'overrides applied to one copy must not leak into the next');
  assert.deepEqual(Object.keys(second), [...VENDOR_IDS, 'default']);
  assert.equal(second.default, DEFAULT_VENDOR_COLOR);
});

test('the widget palette omits entries that restate the defaults', () => {
  const palette = widgetVendorPalette();
  assert.deepEqual(palette.default, { color: DEFAULT_VENDOR_COLOR });
  assert.equal(palette.newapi, undefined);
  assert.deepEqual(palette.grok, { ink: true });
  assert.deepEqual(palette.hermes, { color: '#d4af37', icon: 'hermes-agent' });
});

test('each mark is a mask, with a model override for distinct client artwork', () => {
  const rules = rowIconMaskRules('../../../assets/icons/').split('\n');
  assert.equal(rules.length, MARK_IDS.length + Object.keys(CLIENT_PRESENTATION).length);
  // Lists paint every mark in the text colour, Gemini CLI's gradient artwork included.
  assert.ok(rules.includes('.row-icon-gemini { -webkit-mask-image: url("../../../assets/icons/gemini-cli.svg"); mask-image: url("../../../assets/icons/gemini-cli.svg"); }'));
  assert.ok(rules.includes('.row-icon-gemini.model-icon { -webkit-mask-image: url("../../../assets/icons/gemini.svg"); mask-image: url("../../../assets/icons/gemini.svg"); }'));
  assert.ok(rules.every((rule) => !rule.includes('background')));
  assert.ok(rules.includes('.row-icon-grok { -webkit-mask-image: url("../../../assets/icons/xai.svg"); mask-image: url("../../../assets/icons/xai.svg"); }'));
});

test('a mask url survives an install path with parentheses', () => {
  // A Windows install under `C:\Program Files (x86)` makes the base URL contain
  // a literal `(`: `new URL()` does not percent-encode parentheses. The url()
  // token has to be quoted, or the token ends at that `)`, the declaration is
  // invalid CSS and every vendor mark degrades to a solid currentColor square.
  const base = 'file:///C:/Program%20Files%20(x86)/Token%20Monitor/resources/app.asar/assets/icons/';
  const rules = rowIconMaskRules(base).split('\n');
  assert.equal(rules.length, MARK_IDS.length + Object.keys(CLIENT_PRESENTATION).length);
  assert.ok(
    rules.includes(`.row-icon-grok { -webkit-mask-image: url("${base}xai.svg"); mask-image: url("${base}xai.svg"); }`)
  );
  for (const rule of rules) {
    // Client artwork and its model override both keep quoted file URLs.
    if (rule.startsWith('.row-icon-gemini')) {
      assert.match(rule, /url\("[^"\n]+gemini(?:-cli)?\.svg"\)/);
      continue;
    }
    // Exactly the two quoted url() tokens, each containing no bare `)`.
    assert.match(rule, /^\.row-icon-[a-z0-9-]+ \{ -webkit-mask-image: url\("([^"\\]|\\.)*"\); mask-image: url\("([^"\\]|\\.)*"\); \}$/);
  }
});

test('a mask url escapes quotes and backslashes in the base', () => {
  // A POSIX install path can contain `"` or `\`; either would end the quoted
  // url() token early (and `\` escapes whatever follows it).
  const quoted = rowIconMaskRules('file:///tmp/a"b/assets/icons/').split('\n')[0];
  assert.equal((quoted.match(/[^\\]"/g) || []).length, 4, quoted);
  assert.ok(quoted.includes(String.raw`a\"b`), quoted);
  const slashed = rowIconMaskRules(String.raw`file:///tmp/a\b/assets/icons/`).split('\n')[0];
  assert.ok(slashed.includes(String.raw`a\\b`), slashed);
});


test('DeepRelay keeps its tile for colour tray artwork and the transparent mark for masked surfaces', () => {
  assert.equal(ROW_ICON_MASKS.deeprelay, 'deeprelay-mark');
  assert.equal(trayIconFile('deeprelay'), 'deeprelay');
  assert.equal(trayIconFile('deeprelay', { template: true }), 'deeprelay-mark');
  assert.deepEqual(widgetVendorPalette().deeprelay, { ink: true, icon: 'deeprelay-mark' });
});

test('Mistral Vibe uses the existing Mistral mark and brand colour', () => {
  const mistral = VENDOR_PRESENTATION.filter(({ id }) => id === 'mistral');
  assert.equal(mistral.length, 1);
  assert.equal(mistral[0].color.toLowerCase(), '#fa520f');
  assert.equal(ROW_ICON_MASKS.mistral, 'mistral');
  assert.equal(trayIconFile('mistral'), 'mistral');
});

test('ERNIE models use the Wenxin mark and brand colour', () => {
  const { modelColor, modelVendorFor } = require('../../src/electron/renderer/usageCharts');
  for (const model of [
    'ERNIE-4.5-300B-A47B',
    'ERNIE-X1-Turbo-32K',
    'ERNIE-Speed-8K',
    'baidu/ernie-5.5-flash-preview:free',
    ' ERNIE 5.0 '
  ]) {
    assert.equal(modelVendorFor(model), 'ernie', model);
    assert.equal(modelColor(model), '#167ADF', model);
  }
  assert.equal(modelVendorFor('baidu/deepseek-v3'), 'deepseek');
  assert.equal(modelVendorFor('qianfan-agent-speed-8k'), null);
  assert.equal(modelVendorFor('ernie-proxy/other-model'), null);
  assert.equal(modelVendorFor('erniest'), null);
  assert.equal(ROW_ICON_MASKS.ernie, 'ernie');
  assert.deepEqual(widgetVendorPalette().ernie, { color: '#167ADF' });
});


test('Gemini CLI keeps its own artwork and shares the Gemini vendor colour', () => {
  const charts = require('../../src/electron/renderer/usageCharts');
  const clients = charts.clientColors;
  const models = charts.modelColors;
  const original = { ...models };
  try {
    assert.equal(charts.modelVendorFor('gemini-3.1-pro-preview'), 'gemini');
    assert.equal(clients.gemini, '#4285f4');
    assert.equal(charts.modelColor('gemini-3.1-pro-preview'), '#4285f4');
    assert.equal(VENDOR_LABELS.gemini, 'Gemini');
    assert.equal(trayIconFile('gemini'), 'gemini-cli');
    assert.equal(VENDOR_IDS.includes('gemini-cli'), false);
    charts.applyVendorColors({ ...original, gemini: '#123456', codex: '#654321' });
    assert.equal(charts.modelColor('gemini-3.1-pro-preview'), '#123456');
    assert.equal(clients.gemini, '#123456');
    assert.equal(clients.codex, '#654321');
    assert.equal(charts.modelColor('gpt-5'), '#654321');
    assert.equal(charts.clientColors, clients, 'existing client readers retain the same map');
    assert.equal(charts.modelColors, models);
  } finally {
    charts.applyVendorColors(original);
  }
  assert.deepEqual(widgetVendorPalette().gemini, {
    color: '#4285f4', icon: 'gemini-cli', modelIcon: 'gemini'
  });
});

test('LongCat models use the LongCat mark and brand colour', () => {
  const { modelColor, modelVendorFor } = require('../../src/electron/renderer/usageCharts');
  for (const model of [
    'LongCat-2.6-Flash-Preview',
    'longcat-2.5',
    'LongCat-Flash-Chat',
    'meituan/longcat-2.6'
  ]) {
    assert.equal(modelVendorFor(model), 'longcat', model);
    assert.equal(modelColor(model), '#29E154', model);
  }
  assert.equal(ROW_ICON_MASKS.longcat, 'longcat');
  assert.deepEqual(widgetVendorPalette().longcat, { color: '#29E154' });
});
