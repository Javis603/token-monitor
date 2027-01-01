// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const renderer = path.join(__dirname, '../../src/electron/renderer');
const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const start = html.indexOf('<template id="settingsMarkup">');
const markup = html.slice(start, html.indexOf('</template>', start));
const body = app.slice(app.indexOf('function bindSettingsElements()'), app.indexOf('\n}\n', app.indexOf('function bindSettingsElements()')));

test('Settings elements are looked up only after the panel mounts', () => {
  assert.ok(start > 0);
  const ids = new Set([...markup.matchAll(/ id="([^"]+)"/g)].map(match => match[1]));
  const eager = app.slice(app.indexOf('const els = {'), app.indexOf('function bindSettingsElements()'));
  for (const [, id] of eager.matchAll(/getElementById\('([^']+)'\)/g)) assert.ok(!ids.has(id), `${id} is inside Settings`);
});

// An optional call on a missing element would drop its listener silently.
test('no statement that runs while the page loads touches a Settings element', () => {
  const keys = new Set([...body.matchAll(/^ {4}(\w+): /gm)].map(match => match[1]));
  assert.ok(keys.size > 200);
  for (const line of app.split('\n').filter(text => /^(?!(?:async )?function\b)\S/.test(text))) {
    for (const [, key] of line.matchAll(/\bels\.(\w+)/g)) assert.ok(!keys.has(key), line);
  }
});
