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

test('Cursor desktop import has Windows-specific switch copy in every locale', () => {
  const keys = ['settings.cursor.keychain', 'settings.cursor.keychainNote', 'settings.cursor.keychainFailed'];
  for (const locale of Object.keys(MESSAGES)) {
    for (const key of keys) {
      const windows = MESSAGES[locale][`${key}@win32`];
      assert.ok(windows, `${locale} needs ${key}@win32`);
      assert.doesNotMatch(windows, /macOS|Keychain|鑰匙圈|钥匙串|키체인|キーチェーン|llavero|Chaves/i);
      assert.equal(translate(locale, key, {}, 'win32'), windows);
      assert.equal(translate(locale, key, {}, 'darwin'), MESSAGES[locale][key]);
      assert.notEqual(windows, MESSAGES[locale][key]);
    }
    assert.match(translate(locale, keys[1], {}, 'win32'), /Windows.*DPAPI/);
  }
  assert.equal(translate('en', keys[0], {}, 'darwin'), 'Use macOS Keychain');
  assert.equal(translate('en', keys[1], {}, 'darwin'), 'Detects the account signed in to the Cursor desktop app. macOS may ask for permission when that sign-in changes.');
  assert.equal(translate('en', keys[2], {}, 'darwin'), 'Could not update Keychain access. Try the switch again or add a browser cookie.');
});
