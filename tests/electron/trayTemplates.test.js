// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTrayTemplates } = require('../../src/electron/trayTemplates.mts');

/** @param {import('node:test').TestContext} t */
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tray-templates-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'icons.json');
  return { file, cache: createTrayTemplates(file, 'one', 20) };
}

function mark(value = 1, size = 20, template = true) {
  return {
    isTemplateImage: () => template,
    getSize: () => ({ width: size, height: size }),
    toBitmap: () => Buffer.alloc(size * size * 4, value)
  };
}

test('only built-in templates survive a relaunch with the same app and tray dimensions', t => {
  const { cache, file } = fixture(t);
  assert.deepEqual(cache.read(), {});
  cache.save({
    app: mark(), codex: mark(2), custom: mark(), 'plugin:fixture': mark(),
    limitsAllSessions: mark(), liveTokenRate: mark(), claude: mark(3, 20, false), cursor: mark(4, 40)
  });
  const saved = { app: mark().toBitmap().toString('base64'), codex: mark(2).toBitmap().toString('base64') };
  const next = createTrayTemplates(file, 'one', 20);
  assert.deepEqual(next.read(), saved);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).marks, saved);
  assert.deepEqual(createTrayTemplates(file, 'two', 20).read(), {});
  assert.deepEqual(createTrayTemplates(file, 'one', 16).read(), {});
  next.save({ app: mark() });
  assert.deepEqual(next.read(), saved, 'early app-only delivery keeps provider artwork');
  next.save({ app: mark(), claude: mark(3) });
  assert.deepEqual(next.read(), { app: saved.app, claude: mark(3).toBitmap().toString('base64') });
});

test('invalid or unwritable local templates leave the normal window launch available', t => {
  const { file, cache } = fixture(t);
  fs.writeFileSync(file, '{');
  assert.deepEqual(cache.read(), {});
  fs.writeFileSync(file, JSON.stringify({ version: 'one', size: 20, marks: {
    app: 'AA==', codex: mark(0).toBitmap().toString('base64'), custom: mark().toBitmap().toString('base64')
  } }));
  assert.deepEqual(cache.read(), {});
  const unavailable = createTrayTemplates(path.join(file, 'child'), 'one', 20);
  unavailable.save({ app: mark() });
  assert.deepEqual(unavailable.read(), {});
});
