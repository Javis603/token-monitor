'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
test('all desktop languages have complete Model Intelligence labels and navigation', () => {
  const { LANGUAGE_OPTIONS } = require('../../src/electron/renderer/i18n');
  const { labels } = require('../../plugins/model-intelligence/i18n.mjs');
  const manifest = require('../../plugins/model-intelligence/manifest.json');
  for (const { value } of LANGUAGE_OPTIONS) {
    if (value === 'auto') continue;
    assert.ok(manifest.name[value] && manifest.description[value]);
    assert.equal(manifest.views[0].title[value], manifest.name[value]);
    if (value !== 'en') assert.notEqual(labels(value), labels('en'));
    assert.deepEqual(Object.keys(labels(value)).sort(), Object.keys(labels('en')).sort());
    for (const text of Object.values(labels(value))) assert.ok(text.trim());
  }
});
