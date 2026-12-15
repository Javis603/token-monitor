// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { sendSurfaceRender, surfaceReady } = require('../../src/electron/surfaceTranslations.mts');
const { MESSAGES } = require('../../src/electron/renderer/i18n');

function target() {
  /** @type {Array<{ channel: string, payload: unknown, translations?: string }>} */
  const paints = [];
  return {
    paints,
    /** @param {string} channel @param {unknown} payload @param {string} [translations] */
    send(channel, payload, translations) {
      paints.push({ channel, payload, translations });
    }
  };
}

test('the shared Dock page loads the translator without allocating the full catalog', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const root = path.join(__dirname, '../../src/electron/renderer');
  const page = fs.readFileSync(path.join(root, 'edgeDock/index.html'), 'utf8');
  const scripts = [...page.matchAll(/<script src="\.\.\/(i18n\w*\.js)"/g)].map(match => match[1]);
  const window = { TokenMonitorI18n: { MESSAGES: {} } };
  for (const file of scripts) vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), { window });
  assert.deepEqual(scripts, ['i18nCore.js']);
  assert.deepEqual(Object.keys(window.TokenMonitorI18n.MESSAGES), []);
});

test('each document gets its own language on first paint, changes and reloads only', () => {
  const dock = target(), notch = target();
  const auto = Object.freeze({ appearance: { language: 'auto' } });
  surfaceReady(dock, ['fr', 'zh-HK']);
  surfaceReady(notch, ['ja']);
  sendSurfaceRender(dock, 'edgeDock:render', auto);
  sendSurfaceRender(notch, 'topNotch:render', auto);
  assert.equal(dock.paints[0].payload, auto);
  assert.deepEqual(JSON.parse(dock.paints[0].translations || ''), ['zh-TW', MESSAGES['zh-TW']]);
  assert.deepEqual(JSON.parse(notch.paints[0].translations || ''), ['ja', MESSAGES.ja]);

  sendSurfaceRender(dock, 'edgeDock:render', { appearance: { language: 'zh-TW' } });
  sendSurfaceRender(notch, 'topNotch:render', auto);
  assert.equal(dock.paints[1].translations, undefined);
  assert.equal(notch.paints[1].translations, undefined);
  sendSurfaceRender(dock, 'edgeDock:render', { appearance: { language: 'ja', fontContext: { locale: 'es' } } });
  assert.deepEqual(JSON.parse(dock.paints[2].translations || ''), ['es', MESSAGES.es]);
  sendSurfaceRender(dock, 'edgeDock:render', auto);
  assert.deepEqual(JSON.parse(dock.paints[3].translations || ''), ['zh-TW', MESSAGES['zh-TW']]);

  surfaceReady(dock, ['zh-HK']);
  sendSurfaceRender(dock, 'edgeDock:render', auto);
  assert.equal(dock.paints[4].translations, dock.paints[0].translations);
});

test('a failed send does not consume the dictionary for the next successful paint', () => {
  const win = target();
  const send = win.send.bind(win);
  surfaceReady(win, ['en']);
  win.send = () => { throw new Error('closed'); };
  assert.throws(() => sendSurfaceRender(win, 'topNotch:render', {}), /closed/);
  win.send = send;
  sendSurfaceRender(win, 'topNotch:render', {});
  assert.deepEqual(JSON.parse(win.paints[0].translations || ''), ['en', MESSAGES.en]);
});
