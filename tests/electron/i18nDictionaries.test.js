// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { LANGUAGE_OPTIONS, MESSAGES, translate } = require('../../src/electron/renderer/i18n');

// Inspect descriptors without triggering the first read of an unused language.
function loadedLocales() {
  return Object.entries(Object.getOwnPropertyDescriptors(MESSAGES))
    .filter(([, descriptor]) => 'value' in descriptor)
    .map(([locale]) => locale);
}

test('each surface builds only requested dictionaries and falls back to English on a miss', () => {
  const locales = LANGUAGE_OPTIONS.map(option => option.value).filter(value => value !== 'auto');
  assert.deepEqual(Object.keys(MESSAGES).sort(), locales.sort());
  assert.deepEqual(loadedLocales(), []);

  const key = 'settings.display.showTrayIcon';
  const text = translate('zh-HK', key, {}, 'darwin');
  assert.deepEqual(loadedLocales(), ['zh-TW']);
  const zh = MESSAGES['zh-TW'];
  assert.equal(text, zh[key + '@darwin']);
  assert.equal(translate('zh-TW', key, {}, 'linux'), zh[key]);
  assert.deepEqual(loadedLocales(), ['zh-TW']);

  const ja = MESSAGES.ja;
  assert.equal(translate('ja', key), ja[key]);
  assert.deepEqual(loadedLocales(), ['zh-TW', 'ja']);
  assert.equal(MESSAGES['zh-TW'], zh);

  const previous = zh[key];
  try {
    delete zh[key];
    const english = translate('zh-TW', key);
    assert.deepEqual(loadedLocales(), ['en', 'zh-TW', 'ja']);
    assert.equal(english, MESSAGES.en[key]);
  } finally {
    zh[key] = previous;
  }
  assert.equal(translate('zh-TW', key), previous);
  assert.equal(translate('ja', 'missing.translation'), 'missing.translation');
  assert.deepEqual(Object.keys(MESSAGES).sort(), locales);
});
